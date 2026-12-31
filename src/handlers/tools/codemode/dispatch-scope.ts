/**
 * Pre-dispatch parameter scope resolution, alias coercion, and GitHub URL auto-enrichment for Code Mode.
 */

import type { ToolDefinition, ToolContext } from '../../../types/index.js'
import { ValidationError } from '../../../types/errors.js'
import { sameScopeFieldValue } from '../../../codemode/normalizers/project-alias-helpers.js'
import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import {
    isDefaultWorkspaceName,
    isUntaintedBlankString,
    MAX_WORKSPACE_ID_LENGTH,
    pairStoredScope,
    PROJECT_KEY_CONTROL_CHAR_RE,
} from '../../../utils/write-scope.js'
import { parseCanonicalPositiveInt } from '../../../utils/safe-positive-int.js'
import { resolveEffectiveProjectRegistry } from '../../../utils/workspace-resolver.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { sameWorkspaceScope } from '../../../utils/workspace-registry-match.js'
import { lookupRegistryEntry } from './session-context.js'
import {
    buildPostRbacSideEffects,
    prepareBatchDispatch,
} from './dispatch-batch-scope.js'
import { checkSchemaAcceptsKey } from './dispatch-schema-introspection.js'
import { autoPopulateGithubUrls } from './dispatch-github-urls.js'
import { deepCamelToSnake } from './dispatch-key-normalizer.js'
import { applyTargetWorkspaceScope } from './dispatch-target-scope.js'
import { consumeFreshNormalizedRecord } from '../../../codemode/api/key-normalizer.js'

export { checkSchemaAcceptsKey, deepCamelToSnake }

export interface DispatchParamContext {
    sessionContext: ToolContext
    projectId: number | string | undefined
    workspaceId: string | undefined
    explicitWorkspace?: boolean
    explicitProject?: boolean | undefined
    sessionId?: string | undefined
    rpcPinnedProject?: boolean | undefined
    deferSideEffects?: boolean | undefined
    defaultOrg?: string | undefined
    effectiveRegistry?: NonNullable<ToolContext['config']>['projectRegistry']
    agentHealingEnabled?: boolean | undefined
}

export { isDefaultWorkspaceName }

function invalidProjectNumberResult(raw: unknown): { errorResult: Record<string, unknown> } {
    return {
        errorResult: {
            success: false,
            error: `Invalid project_number: '${String(raw)}'. Code Mode failed to resolve this to a known numeric ID. You can pass the exact numeric ID (e.g. 14), the repo name (e.g. 'mysql-mcp'), or simply OMIT the project_number field entirely to let the system auto-inject the current workspace's ID.`,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            recoverable: true,
        },
    }
}

function coerceProjectNumberField(
    obj: Record<string, unknown>,
    registry: NonNullable<ToolContext['config']>['projectRegistry'],
    requirePositiveInt = false,
    agentHealingEnabled = true
): { errorResult: Record<string, unknown> } | undefined {
    const rawVal = obj['project_number']
    if (rawVal === undefined || rawVal === null) return undefined
    if (typeof rawVal === 'string') {
        if (!agentHealingEnabled) return invalidProjectNumberResult(rawVal)
        const regEntry = lookupRegistryEntry(registry, rawVal)
        if (regEntry?.project_number !== undefined) {
            obj['project_number'] = regEntry.project_number
        } else {
            const trimmed = rawVal.trim()
            const parsed = parseCanonicalPositiveInt(trimmed)
            if (parsed !== undefined && (!requirePositiveInt || parsed > 0)) {
                obj['project_number'] = parsed
            } else if (!requirePositiveInt && trimmed === '0') {
                obj['project_number'] = 0
            } else {
                return invalidProjectNumberResult(rawVal)
            }
        }
    }
    const val = obj['project_number']
    if (typeof val !== 'number' || !Number.isFinite(val)) {
        return invalidProjectNumberResult(val)
    }
    if (val !== 0 && !Number.isSafeInteger(val)) {
        return invalidProjectNumberResult(val)
    }
    if (requirePositiveInt && (!Number.isInteger(val) || val <= 0)) {
        return invalidProjectNumberResult(val)
    }
    return undefined
}

function coerceProjectNumberFieldStrict(
    obj: Record<string, unknown>,
    registry: NonNullable<ToolContext['config']>['projectRegistry'],
    requirePositiveInt = false
): { errorResult: Record<string, unknown> } | undefined {
    return coerceProjectNumberField(obj, registry, requirePositiveInt, false)
}

function normalizeWorkspaceStringField(
    paramsObj: Record<string, unknown>,
    agentHealingEnabled: boolean
): void {
    if (agentHealingEnabled) {
        for (const aliasKey of ['workspaceId', 'workspace'] as const) {
            const aliasVal = paramsObj[aliasKey]
            if (aliasVal === undefined) continue
            const curWs = paramsObj['workspace_id']
            const curBlank = isUntaintedBlankString(curWs)
            const aliasBlank = isUntaintedBlankString(aliasVal)
            const aliasTainted =
                typeof aliasVal === 'string' &&
                (aliasVal.length > MAX_WORKSPACE_ID_LENGTH || PROJECT_KEY_CONTROL_CHAR_RE.test(aliasVal))
            const aliasValidType =
                typeof aliasVal === 'string' || (typeof aliasVal === 'number' && Number.isFinite(aliasVal))
            if ((curWs === undefined || (curBlank && !aliasBlank)) && aliasValidType && !aliasTainted) {
                paramsObj['workspace_id'] =
                    typeof aliasVal === 'number' ? String(aliasVal) : aliasVal
                Reflect.deleteProperty(paramsObj, aliasKey)
            } else if (
                (curBlank && aliasBlank) ||
                (aliasValidType && !aliasTainted && sameScopeFieldValue('workspace_id', curWs, aliasVal))
            ) {
                Reflect.deleteProperty(paramsObj, aliasKey)
            }
        }
        if (typeof paramsObj['workspace_id'] === 'number' && Number.isFinite(paramsObj['workspace_id'])) {
            paramsObj['workspace_id'] = String(paramsObj['workspace_id'])
            return
        }
    }
    if (
        typeof paramsObj['workspace_id'] === 'string' &&
        paramsObj['workspace_id'].length <= MAX_WORKSPACE_ID_LENGTH &&
        !PROJECT_KEY_CONTROL_CHAR_RE.test(paramsObj['workspace_id'])
    ) {
        paramsObj['workspace_id'] = paramsObj['workspace_id'].trim()
    }
}

interface RootScopeFlags {
    callerPassedProjectOnly: boolean
    hasCrossWorkspaceTarget: boolean
    repoReg: ReturnType<typeof lookupRegistryEntry>
    repoTargetsForeignProject: boolean
}

const SESSION_INHERITANCE_EXCLUDED_TOOLS = new Set([
    'get_project',
    'register_project',
    'update_project',
    'delete_project',
    'list_projects',
    'update_configuration',
])

// [INVARIANT] Do not auto-inject top-level Code Mode `session_id` into tools where
// `session_id` acts as a narrow query filter (`search_entries`, `team_search`,
// `cross_team_search`, `check_entry_staleness`) or overwrites historical entry
// ownership (`update_entry`, `team_update_entry`), or as a defensive exclusion on
// audit-trust and search-feedback tools (`record_search_feedback`, `record_audit_run`,
// `get_audit_trust`, `list_audit_runs`, whose schemas do not accept `session_id`). Explicit inner `session_id` values remain
// honored, and request-context telemetry still carries `sessionId`.
const SKIP_AUTO_SESSION_ID_TOOLS = new Set<string>([
    'search_entries',
    'record_search_feedback',
    'team_search',
    'cross_team_search',
    'check_entry_staleness',
    'record_audit_run',
    'get_audit_trust',
    'list_audit_runs',
    'update_entry',
    'team_update_entry',
])

function resolveRootScopePairing(
    tool: ToolDefinition,
    paramsObj: Record<string, unknown>,
    reg: NonNullable<ToolContext['config']>['projectRegistry'],
    ctx: DispatchParamContext,
    aliasDerivedWs: boolean,
    agentHealingEnabled: boolean
): RootScopeFlags | { errorResult: Record<string, unknown> } {
    const { workspaceId, explicitWorkspace, projectId } = ctx
    const callerHasExplicitWs = paramsObj['workspace_id'] !== undefined && !aliasDerivedWs
    const callerPassedProjectOnly = paramsObj['project_number'] !== undefined && !callerHasExplicitWs

    if (
        SESSION_INHERITANCE_EXCLUDED_TOOLS.has(tool.name) &&
        (!callerHasExplicitWs || paramsObj['project_number'] === undefined)
    ) {
        return {
            callerPassedProjectOnly: false,
            hasCrossWorkspaceTarget: false,
            repoReg: undefined,
            repoTargetsForeignProject: false,
        }
    }

    if (
        aliasDerivedWs &&
        explicitWorkspace === true &&
        typeof workspaceId === 'string' &&
        workspaceId !== '*' &&
        typeof paramsObj['workspace_id'] === 'string' &&
        !sameWorkspaceScope(paramsObj['workspace_id'], workspaceId, reg)
    ) {
        throw new ValidationError(
            `Project alias resolved workspace '${paramsObj['workspace_id']}' does not match session workspace '${workspaceId}'.`
        )
    }

    const supplied = typeof paramsObj['project_number'] === 'number' ? paramsObj['project_number'] : undefined
    const targetScopeRes = applyTargetWorkspaceScope(
        tool,
        paramsObj,
        reg,
        workspaceId,
        supplied,
        projectId,
        ctx.rpcPinnedProject === true,
        agentHealingEnabled
    )
    if ('errorResult' in targetScopeRes) return targetScopeRes
    const { hasCrossWorkspaceTarget } = targetScopeRes

    const { repoReg, repoTargetsForeignProject } = resolveForeignRepoHint(paramsObj, ctx, reg)
    if (
        !callerHasExplicitWs &&
        callerPassedProjectOnly &&
        !repoTargetsForeignProject &&
        explicitWorkspace === true &&
        workspaceId !== undefined &&
        workspaceId !== '*'
    ) {
        if (!hasCrossWorkspaceTarget && supplied !== undefined) pairStoredScope(workspaceId, supplied, reg)
        if (checkSchemaAcceptsKey(tool.inputSchema, 'workspace_id')) paramsObj['workspace_id'] = workspaceId
    }

    if (
        !hasCrossWorkspaceTarget &&
        typeof paramsObj['workspace_id'] === 'string' &&
        paramsObj['workspace_id'] !== '' &&
        paramsObj['workspace_id'] !== '*' &&
        checkSchemaAcceptsKey(tool.inputSchema, 'project_number')
    ) {
        const wsReg = lookupRegistryEntry(reg, paramsObj['workspace_id'])
        if (supplied !== undefined) {
            pairStoredScope(paramsObj['workspace_id'], supplied, reg)
        } else if (!isDefaultWorkspaceName(paramsObj['workspace_id']) && wsReg?.project_number !== undefined) {
            paramsObj['project_number'] = wsReg.project_number
        }
    }

    return { callerPassedProjectOnly, hasCrossWorkspaceTarget, repoReg, repoTargetsForeignProject }
}

function repoMatchesSessionWs(
    hint: string,
    wsId: string,
    reg?: NonNullable<ToolContext['config']>['projectRegistry'],
    defaultOrg?: string
): boolean {
    const h = hint.toLowerCase()
    const w = wsId.toLowerCase()
    if (h === w) return true
    const slug = (s: string): boolean => s.includes('/') && !s.includes('\\') && !/^[a-z]:/i.test(s) && !s.startsWith('/')
    if (slug(h)) {
        if (w.includes('/')) return false
        const parts = h.split('/')
        if (parts.length !== 2) return false
        const owner = parts[0]
        const configuredOrg = defaultOrg?.trim().toLowerCase()
        if (configuredOrg !== undefined && configuredOrg !== '') {
            if (owner !== configuredOrg) return false
        } else {
            const regEntry = reg !== undefined ? lookupRegistryEntry(reg, wsId) : undefined
            const regSegments = regEntry?.path?.toLowerCase().replace(/\\/g, '/').split('/').filter(Boolean)
            const parentSegment = regSegments !== undefined && regSegments.length >= 2 ? regSegments[regSegments.length - 2] : undefined
            if (parentSegment === undefined || owner === undefined || parentSegment !== owner) {
                return false
            }
        }
    }
    return h.split(/[/\\]/).filter(Boolean).pop() === w.split(/[/\\]/).filter(Boolean).pop()
}

function resolveForeignRepoHint(
    paramsObj: Record<string, unknown>,
    ctx: DispatchParamContext,
    reg: NonNullable<ToolContext['config']>['projectRegistry']
): {
    callerRepoHint: string | undefined
    repoReg: ReturnType<typeof lookupRegistryEntry>
    repoTargetsForeignProject: boolean
} {
    const { projectId, workspaceId } = ctx
    const rawRepoHint = paramsObj['repo'] ?? paramsObj['repo_name'] ?? paramsObj['repository']
    const callerRepoHint =
        typeof rawRepoHint === 'string' && rawRepoHint.trim() !== ''
            ? rawRepoHint.trim()
            : undefined
    const repoReg = callerRepoHint !== undefined ? lookupRegistryEntry(reg, callerRepoHint) : undefined
    const repoTargetsForeignProject =
        callerRepoHint !== undefined &&
        ((repoReg?.project_number !== undefined &&
            typeof projectId === 'number' &&
            repoReg.project_number !== projectId) ||
            (typeof workspaceId === 'string' &&
                workspaceId !== '*' &&
                !repoMatchesSessionWs(
                    callerRepoHint,
                    workspaceId,
                    reg,
                    ctx.defaultOrg ?? ctx.sessionContext.config?.defaultOrg
                )))
    return { callerRepoHint, repoReg, repoTargetsForeignProject }
}

function applyRootSessionInheritance(
    tool: ToolDefinition,
    paramsObj: Record<string, unknown>,
    ctx: DispatchParamContext,
    flags: RootScopeFlags,
    reg: NonNullable<ToolContext['config']>['projectRegistry']
): void {
    if (SESSION_INHERITANCE_EXCLUDED_TOOLS.has(tool.name)) return
    const { projectId, workspaceId, explicitWorkspace } = ctx
    const callerWorkspaceId =
        typeof paramsObj['workspace_id'] === 'string' ? paramsObj['workspace_id'] : undefined
    const { repoReg, repoTargetsForeignProject } = flags
    if (
        repoTargetsForeignProject &&
        paramsObj['project_number'] === undefined &&
        repoReg?.project_number !== undefined &&
        checkSchemaAcceptsKey(tool.inputSchema, 'project_number')
    ) {
        paramsObj['project_number'] = repoReg.project_number
    }

    // [INVARIANT] Explicit `workspace_id: 'default'` inherits session projectId only when the session itself is explicit `'default'`.
    // Explicit `workspace_id: '*'` inherits session projectId only when a nested executeCode pinned `project_number` (`rpcPinnedProject === true`).
    const canInheritProjectOnCallerWs =
        callerWorkspaceId === undefined ||
        (callerWorkspaceId === '*'
            ? ctx.rpcPinnedProject === true
            : typeof workspaceId === 'string' &&
              sameWorkspaceScope(callerWorkspaceId, workspaceId, reg))
    if (
        !flags.hasCrossWorkspaceTarget &&
        !repoTargetsForeignProject &&
        paramsObj['project_number'] === undefined &&
        projectId !== undefined &&
        canInheritProjectOnCallerWs &&
        (!isDefaultWorkspaceName(callerWorkspaceId) ||
            (isDefaultWorkspaceName(workspaceId) && explicitWorkspace === true)) &&
        checkSchemaAcceptsKey(tool.inputSchema, 'project_number')
    ) {
        paramsObj['project_number'] = projectId
    }
    // [INVARIANT] Wildcard `'*'` only propagates automatically to read-only tools.
    const canInheritSessionWorkspace = workspaceId !== '*' || tool.annotations?.readOnlyHint === true
    if (
        !flags.callerPassedProjectOnly &&
        !repoTargetsForeignProject &&
        paramsObj['workspace_id'] === undefined &&
        workspaceId !== undefined &&
        canInheritSessionWorkspace &&
        (!isDefaultWorkspaceName(workspaceId) || explicitWorkspace === true) &&
        checkSchemaAcceptsKey(tool.inputSchema, 'workspace_id')
    ) {
        paramsObj['workspace_id'] = workspaceId
    }
    if (
        !SKIP_AUTO_SESSION_ID_TOOLS.has(tool.name) &&
        ctx.sessionId !== undefined &&
        ctx.sessionId !== '' &&
        paramsObj['session_id'] === undefined &&
        checkSchemaAcceptsKey(tool.inputSchema, 'session_id')
    ) {
        paramsObj['session_id'] = ctx.sessionId
    }
}

/**
 * [INVARIANT] Strips internal `_alias_derived_workspace` before strict Zod; skips shallow clone only when `consumeFreshNormalizedRecord` confirms ownership.
 * [BOUNDARY] Returns `postRbacCheck` unexecuted when `deferSideEffects` is true.
 */
export async function normalizeDispatchParams(
    tool: ToolDefinition,
    toolParams: unknown,
    ctx: DispatchParamContext
): Promise<
    | { params: unknown; postRbacCheck?: () => Promise<Record<string, unknown> | undefined> }
    | { errorResult: Record<string, unknown> }
> {
    const { sessionContext, projectId, workspaceId, explicitWorkspace } = ctx
    const agentHealingEnabled =
        ctx.agentHealingEnabled ??
        (sessionContext.config?.agentHealing !== false && getRequestContext()?.agentHealing !== false)
    const finalParams = agentHealingEnabled
        ? deepCamelToSnake(toolParams, 0, (key) => checkSchemaAcceptsKey(tool.inputSchema, key))
        : toolParams
    if (!isRecord(finalParams)) return { params: finalParams }

    const cfg = sessionContext.config
    const reg = ctx.effectiveRegistry ?? resolveEffectiveProjectRegistry(cfg?.projectRegistry, cfg?.runtime, cfg?.allowedIoRoots)
    const paramsObj = finalParams === toolParams && !consumeFreshNormalizedRecord(toolParams) ? { ...finalParams } : finalParams
    const aliasDerivedWs = paramsObj['_alias_derived_workspace'] === true
    if (Object.hasOwn(paramsObj, '_alias_derived_workspace')) delete paramsObj['_alias_derived_workspace']

    normalizeWorkspaceStringField(paramsObj, agentHealingEnabled)
    const requirePositiveInt = tool.annotations?.readOnlyHint !== true
    const topProjError = coerceProjectNumberField(paramsObj, reg, requirePositiveInt, agentHealingEnabled)
    if (topProjError !== undefined) return topProjError
    if (typeof paramsObj['target_workspace_id'] === 'string' && paramsObj['target_workspace_id'].trim() === '*') {
        return {
            errorResult: {
                success: false,
                error: "target_workspace_id cannot be '*'. Provide a concrete destination workspace.",
                code: 'VALIDATION_ERROR',
                category: 'validation',
                recoverable: true,
            },
        }
    }

    const flags = resolveRootScopePairing(tool, paramsObj, reg, ctx, aliasDerivedWs, agentHealingEnabled)
    if ('errorResult' in flags) return flags
    const parentWorkspaceId = paramsObj['workspace_id']
    const batchPrep = prepareBatchDispatch(tool, paramsObj, reg, {
        projectId,
        workspaceId,
        explicitWorkspace,
        ...(ctx.explicitProject !== undefined ? { explicitProject: ctx.explicitProject } : {}),
        ...(ctx.rpcPinnedProject !== undefined ? { rpcPinnedProject: ctx.rpcPinnedProject } : {}),
        sessionId: ctx.sessionId, sessionContext, agentHealingEnabled, isDefaultWorkspaceName,
        coerceProjectNumberField: agentHealingEnabled
            ? coerceProjectNumberField
            : coerceProjectNumberFieldStrict,
    })
    if ('errorResult' in batchPrep) return batchPrep
    if (batchPrep.batchArrayKey === undefined) {
        applyRootSessionInheritance(tool, paramsObj, ctx, flags, reg)
    }

    const postRbacCheck = buildPostRbacSideEffects({
        tool,
        paramsObj,
        hasCrossWorkspaceTarget: flags.hasCrossWorkspaceTarget,
        batchArrayKey: batchPrep.batchArrayKey,
        parentWorkspaceId,
        batchCtx: batchPrep.batchCtx,
        sessionContext,
        workspaceId,
        projectId,
        explicitProject: ctx.explicitProject,
        rpcPinnedProject: ctx.rpcPinnedProject,
        isDefaultWorkspaceName,
        acceptsGithubUrls:
            checkSchemaAcceptsKey(tool.inputSchema, 'issue_url') ||
            checkSchemaAcceptsKey(tool.inputSchema, 'pr_url'),
        autoPopulateGithubUrls,
    })
    if (ctx.deferSideEffects === true) {
        return { params: paramsObj, ...(postRbacCheck !== undefined ? { postRbacCheck } : {}) }
    }
    const postErr = postRbacCheck !== undefined ? await postRbacCheck() : undefined
    return postErr !== undefined ? { errorResult: postErr } : { params: paramsObj }
}
