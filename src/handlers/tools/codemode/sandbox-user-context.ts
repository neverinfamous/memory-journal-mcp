/**
 * Builds the sandbox `context` object (session scope, registry payload, result-size limits).
 */

import { notifyMutationSubscribers } from '../../../server/mcp-server/tool-registration/register-tools-helpers.js'
import { getRequestContext } from '../../../utils/request-context.js'
import {
    resolveEffectiveProjectRegistry,
    sanitizeScopeConfigForNetwork,
} from '../../../utils/workspace-resolver.js'
import { deepFreezeProjectRegistry } from '../../../utils/project-registry-guards.js'
import { isRegistryDeeplyFrozen } from '../../../utils/workspace-registry-match.js'
import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import {
    normalizeUserContextPayload,
    parseByteSizeValue,
    parseTopLevelStringContextPayload,
} from '../../../codemode/shared-context-parsers.js'
import type { ProjectRegistryEntry, ToolContext, ToolDefinition } from '../../../types/index.js'
import { ValidationError } from '../../../types/errors.js'
import {
    sanitizeRegistryPathsForEgress,
    shouldRedactNetworkProjectPaths,
} from '../admin/project-registry-merge.js'
import { getNonEmptyString, type ExecuteCodeInput } from './natural-language-synthesizer.js'
import { firstNonBlankString } from './json-entry-scope.js'

export function notifySubscriptionsIfMutated(
    tool: ToolDefinition,
    argsRecord: Record<string, unknown>,
    result: unknown,
    sessionContext: ToolContext
): void {
    if (!isRecord(result) || result['success'] !== true) return
    const isMutation =
        tool.annotations?.readOnlyHint === false ||
        (tool.group === 'team' && tool.annotations?.readOnlyHint !== true)
    if (!isMutation) return

    notifyMutationSubscribers(
        tool.name,
        argsRecord,
        result,
        sessionContext.config?.subscriptionManager
    )
}

function applyReservedScopeKeys(
    userContext: Record<string, unknown>,
    pinnedWs: string | undefined,
    pinnedProject: number | undefined
): void {
    // [INVARIANT] Unconditionally overwrite or strip reserved __mj_* keys so untrusted
    // input.context payloads cannot spoof pinned scope or registry overrides.
    if (pinnedWs !== undefined) {
        userContext['__mj_workspace_id'] = pinnedWs
    } else if (Object.hasOwn(userContext, '__mj_workspace_id')) {
        delete userContext['__mj_workspace_id']
    }
    if (pinnedProject !== undefined) {
        userContext['__mj_project_number'] = pinnedProject
    } else if (Object.hasOwn(userContext, '__mj_project_number')) {
        delete userContext['__mj_project_number']
    }
    if (Object.hasOwn(userContext, '__mj_project_registry')) {
        delete userContext['__mj_project_registry']
    }
}

function resolveMaxResultSize(
    input: ExecuteCodeInput,
    userContext: Record<string, unknown>
): number | undefined {
    const directSize = parseByteSizeValue(
        input.max_result_size ?? input.maxResultSize ?? input.max_result_size_bytes ?? input.maxResultSizeBytes ??
        input['max_bytes'] ?? input['maxBytes'] ??
        userContext['max_result_size'] ?? userContext['maxResultSize'] ?? userContext['max_result_size_bytes'] ?? userContext['maxResultSizeBytes'] ??
        userContext['max_bytes'] ?? userContext['maxBytes']
    )
    const kbSize = parseByteSizeValue(
        input.max_result_size_kb ?? input.maxResultSizeKb ?? userContext['max_result_size_kb'] ?? userContext['maxResultSizeKb'],
        'kb'
    )
    return directSize ?? kbSize
}

const EGRESS_SANITIZED_REGISTRY_CACHE = new WeakMap<
    object,
    Record<string, ProjectRegistryEntry>
>()

// [INVARIANT] WeakMap cache is gated on isRegistryDeeplyFrozen and stores deep-frozen redacted copies so mutable registries cannot poison it.
function getCachedEgressSanitizedRegistry(
    rawEffReg: Record<string, ProjectRegistryEntry>,
    runtime: NonNullable<ToolContext['config']>['runtime']
): Record<string, ProjectRegistryEntry> {
    if (!shouldRedactNetworkProjectPaths(runtime)) {
        return rawEffReg
    }
    if (isRegistryDeeplyFrozen(rawEffReg)) {
        const cached = EGRESS_SANITIZED_REGISTRY_CACHE.get(rawEffReg)
        if (cached !== undefined) return cached
        const sanitized = deepFreezeProjectRegistry(sanitizeRegistryPathsForEgress(rawEffReg, runtime))
        EGRESS_SANITIZED_REGISTRY_CACHE.set(rawEffReg, sanitized)
        return sanitized
    }
    return sanitizeRegistryPathsForEgress(rawEffReg, runtime)
}

/**
 * Builds the sandbox `context` record, resolves `max_result_size`, and pins
 * reserved `__mj_*` scope keys from the validated top-level request context.
 */
export function buildSandboxUserContext(
    input: ExecuteCodeInput,
    sessionContext: ToolContext,
    projectId: number | string | undefined,
    numericProjectId: number | undefined,
    workspaceId: string | undefined
): {
    userContext: Record<string, unknown>
    requestedMaxResultSize: number | undefined
    pinnedWorkspace: string | undefined
    pinnedProject: number | undefined
    rawProjectRegistry: Record<string, ProjectRegistryEntry> | undefined
    projectRegistry: Record<string, ProjectRegistryEntry> | undefined
} {
    let userContext: Record<string, unknown>
    if (typeof input.context === 'string') {
        const parsedCtx = parseTopLevelStringContextPayload(input.context)
        if (!parsedCtx.ok) {
            throw new ValidationError(parsedCtx.error)
        }
        userContext = parsedCtx.value
    } else {
        userContext = normalizeUserContextPayload(input.context)
    }
    const safeCfg = sanitizeScopeConfigForNetwork(sessionContext.config, sessionContext.config?.runtime)
    const rawEffReg = resolveEffectiveProjectRegistry(
        safeCfg?.projectRegistry,
        safeCfg?.runtime,
        safeCfg?.allowedIoRoots
    )
    const reg =
        rawEffReg !== undefined
            ? getCachedEgressSanitizedRegistry(rawEffReg, safeCfg?.runtime)
            : undefined

    const resolvedProjectNumber =
        numericProjectId ?? (typeof projectId === 'number' ? projectId : undefined)
    const sessionFromUser = getNonEmptyString(userContext, {}, ['session_id', 'sessionId'])
    const resolvedSessionId =
        firstNonBlankString(input.session_id, input.sessionId) ??
        sessionFromUser ??
        getRequestContext()?.sessionId ??
        'session-default'
    const resolvedWorkspaceId = workspaceId ?? safeCfg?.defaultWorkspaceId

    if (resolvedProjectNumber !== undefined) {
        userContext['project_number'] ??= resolvedProjectNumber
        userContext['projectNumber'] ??= resolvedProjectNumber
        userContext['project_id'] ??= resolvedProjectNumber
        userContext['projectId'] ??= resolvedProjectNumber
    }
    userContext['session_id'] ??= resolvedSessionId
    userContext['sessionId'] ??= resolvedSessionId
    const pinnedWs =
        resolvedWorkspaceId !== undefined && resolvedWorkspaceId !== '' && resolvedWorkspaceId !== '*'
            ? resolvedWorkspaceId
            : undefined
    if (pinnedWs !== undefined) {
        userContext['workspace_id'] ??= pinnedWs
        userContext['workspaceId'] ??= pinnedWs
    }
    const pinnedProject =
        typeof resolvedProjectNumber === 'number' &&
        Number.isSafeInteger(resolvedProjectNumber) &&
        resolvedProjectNumber > 0
            ? resolvedProjectNumber
            : undefined

    applyReservedScopeKeys(userContext, pinnedWs, pinnedProject)
    const requestedMaxResultSize = resolveMaxResultSize(input, userContext)

    return {
        userContext,
        requestedMaxResultSize,
        pinnedWorkspace: pinnedWs,
        pinnedProject,
        rawProjectRegistry: rawEffReg,
        projectRegistry: reg,
    }
}
