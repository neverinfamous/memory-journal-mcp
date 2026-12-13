/**
 * Builds the frozen sandbox `context` object (session scope, registry payload, result-size limits).
 */

import { globalSubscriptionManager } from '../../../server/subscription-manager.js'
import { logger } from '../../../utils/logger.js'
import { getRequestContext } from '../../../utils/request-context.js'
import {
    resolveEffectiveProjectRegistry,
    sanitizeScopeConfigForNetwork,
} from '../../../utils/workspace-resolver.js'
import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import {
    normalizeUserContextPayload,
    parseByteSizeValue,
    parseTopLevelStringContextPayload,
} from '../../../codemode/shared-context-parsers.js'
import type { ProjectRegistryEntry, ToolContext, ToolDefinition } from '../../../types/index.js'
import { ValidationError } from '../../../types/errors.js'
import { sanitizeRegistryPathsForEgress } from '../admin/project-registry-merge.js'
import { getNonEmptyString, type ExecuteCodeInput } from './natural-language-synthesizer.js'
import { firstNonBlankString } from './json-entry-scope.js'

const MUTATING_TOOL_NAMES = new Set([
    'create_entry', 'update_entry', 'delete_entry', 'restore_entry',
    'batch_create_entries', 'batch_update_entries', 'batch_delete_entries',
    'team_add_member', 'team_update_member_role', 'team_remove_member',
])

export function notifySubscriptionsIfMutated(
    tool: ToolDefinition,
    argsRecord: Record<string, unknown>,
    result: unknown,
    sessionContext: ToolContext
): void {
    if (!isRecord(result) || result['success'] !== true) return
    if (
        argsRecord['dry_run'] === true ||
        result['simulated'] === true ||
        result['dryRun'] === true ||
        result['dry_run'] === true
    ) {
        return
    }
    const isMutation =
        tool.annotations?.readOnlyHint === false ||
        MUTATING_TOOL_NAMES.has(tool.name) ||
        (tool.group === 'team' && tool.annotations?.readOnlyHint !== true)
    if (!isMutation) return

    const subMgr = sessionContext.config?.subscriptionManager ?? globalSubscriptionManager
    const logSubErr = (err: unknown): void => {
        logger.debug('Subscription notification failed', { error: err })
    }
    void subMgr.notifyResourceUpdated('memory://briefing').catch(logSubErr)
    void subMgr.notifyResourceUpdated('memory://recent').catch(logSubErr)

    const teamWriteSkipped =
        result['sharedWithTeam'] === false || typeof result['teamSkippedReason'] === 'string'
    const touchesTeamStore =
        tool.group === 'team' ||
        (!teamWriteSkipped &&
            (argsRecord['share_with_team'] === true ||
                argsRecord['target'] === 'team' ||
                argsRecord['target'] === 'both' ||
                result['sharedWithTeam'] === true ||
                (typeof result['sharedWithTeamCount'] === 'number' &&
                    result['sharedWithTeamCount'] > 0) ||
                (Array.isArray(argsRecord['entries']) &&
                    argsRecord['entries'].some(
                        (e) => isRecord(e) && e['share_with_team'] === true
                    ))))
    if (touchesTeamStore) {
        void subMgr.notifyResourceUpdated('memory://team/recent').catch(logSubErr)
        void subMgr.notifyResourceUpdated('memory://team/statistics').catch(logSubErr)
    }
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

/**
 * Builds the frozen sandbox `context` record, resolves `max_result_size`, and pins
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
            ? sanitizeRegistryPathsForEgress(rawEffReg, safeCfg?.runtime)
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
        projectRegistry: reg,
    }
}
