/**
 * Destination `target_workspace_id` / `target_project_number` validation and pairing
 * for Code Mode dispatch (`update_entry` cross-workspace moves vs `link_entries`/`unlink_entries` bridges).
 */

import type { ToolContext, ToolDefinition } from '../../../types/index.js'
import { parseCanonicalPositiveInt } from '../../../utils/safe-positive-int.js'
import { sameWorkspaceScope } from '../../../utils/workspace-registry-match.js'
import {
    isDefaultWorkspaceName,
    MAX_WORKSPACE_ID_LENGTH,
    pairStoredScope,
    PROJECT_KEY_CONTROL_CHAR_RE,
} from '../../../utils/write-scope.js'
import { checkSchemaAcceptsKey } from './dispatch-schema-introspection.js'
import { lookupRegistryEntry } from './session-context.js'

const isDefaultWorkspace = isDefaultWorkspaceName

function invalidTargetProjectResult(raw: unknown): { errorResult: Record<string, unknown> } {
    return {
        errorResult: {
            success: false,
            error: `Invalid target_project_number: '${String(raw)}'. Expected a positive integer or registered repository name.`,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            recoverable: true,
        },
    }
}

export function coerceTargetProjectNumberField(
    paramsObj: Record<string, unknown>,
    registry: NonNullable<ToolContext['config']>['projectRegistry'],
    agentHealingEnabled = true
): { targetProjectNumber?: number } | { errorResult: Record<string, unknown> } {
    const rawVal = paramsObj['target_project_number']
    if (rawVal === undefined) return {}
    if (rawVal === null) return invalidTargetProjectResult(rawVal)
    if (typeof rawVal === 'string') {
        if (!agentHealingEnabled) return invalidTargetProjectResult(rawVal)
        const regEntry = lookupRegistryEntry(registry, rawVal)
        if (regEntry?.project_number !== undefined) {
            paramsObj['target_project_number'] = regEntry.project_number
        } else {
            const parsed = parseCanonicalPositiveInt(rawVal.trim())
            if (parsed !== undefined && parsed > 0) {
                paramsObj['target_project_number'] = parsed
            } else {
                return invalidTargetProjectResult(rawVal)
            }
        }
    }
    const val = paramsObj['target_project_number']
    if (typeof val !== 'number' || !Number.isSafeInteger(val) || val <= 0) {
        return invalidTargetProjectResult(val)
    }
    return { targetProjectNumber: val }
}

const TARGET_WORKSPACE_TOOLS = new Set<string>(['update_entry', 'link_entries', 'unlink_entries'])

function normalizeTargetWorkspaceString(
    paramsObj: Record<string, unknown>
): { callerTargetWs?: string } | { errorResult: Record<string, unknown> } {
    const rawTargetWs = paramsObj['target_workspace_id']
    if (typeof rawTargetWs !== 'string') return {}
    const trimmed = rawTargetWs.trim()
    if (trimmed === '') {
        return {
            errorResult: {
                success: false,
                error: 'target_workspace_id cannot be empty or whitespace.',
                code: 'VALIDATION_ERROR',
                category: 'validation',
                recoverable: true,
            },
        }
    }
    if (trimmed === '*') {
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
    if (
        rawTargetWs.length <= MAX_WORKSPACE_ID_LENGTH &&
        !PROJECT_KEY_CONTROL_CHAR_RE.test(rawTargetWs)
    ) {
        paramsObj['target_workspace_id'] = trimmed
    }
    return { callerTargetWs: trimmed }
}

export function applyTargetWorkspaceScope(
    tool: ToolDefinition,
    paramsObj: Record<string, unknown>,
    reg: NonNullable<ToolContext['config']>['projectRegistry'],
    workspaceId: string | undefined,
    supplied: number | undefined,
    sessionProjectId: number | string | undefined,
    rpcPinnedProject = false,
    agentHealingEnabled = true
): { hasCrossWorkspaceTarget: boolean } | { errorResult: Record<string, unknown> } {
    if (!TARGET_WORKSPACE_TOOLS.has(tool.name)) {
        return { hasCrossWorkspaceTarget: false }
    }
    const normalizedWs = normalizeTargetWorkspaceString(paramsObj)
    if ('errorResult' in normalizedWs) return normalizedWs
    const { callerTargetWs } = normalizedWs

    // [INVARIANT] Only `update_entry` pairs explicit `project_number` with `target_workspace_id` (skipping auto-inject on wildcard '*' moves or sessions with a numeric `projectId`).
    // `link_entries` and `unlink_entries` keep `project_number` bound to source `workspace_id`
    // and pair `target_project_number` independently against `target_workspace_id`.
    if (tool.name === 'link_entries' || tool.name === 'unlink_entries') {
        const coercedTargetProj = coerceTargetProjectNumberField(paramsObj, reg, agentHealingEnabled)
        if ('errorResult' in coercedTargetProj) return coercedTargetProj
        let effectiveTargetProj = coercedTargetProj.targetProjectNumber
        if (
            effectiveTargetProj === undefined &&
            callerTargetWs !== undefined &&
            rpcPinnedProject &&
            typeof sessionProjectId === 'number'
        ) {
            paramsObj['target_project_number'] = sessionProjectId
            effectiveTargetProj = sessionProjectId
        }
        if (effectiveTargetProj !== undefined) {
            if (callerTargetWs === undefined) {
                return {
                    errorResult: {
                        success: false,
                        error: 'target_project_number requires an explicit target_workspace_id.',
                        code: 'VALIDATION_ERROR',
                        category: 'validation',
                        recoverable: true,
                    },
                }
            }
            pairStoredScope(callerTargetWs, effectiveTargetProj, reg)
        }
        // [INVARIANT] Return false so dispatch-scope still pairs/inherits top-level project_number against source workspace_id.
        return { hasCrossWorkspaceTarget: false }
    }

    const effectiveSourceWs =
        typeof paramsObj['workspace_id'] === 'string' ? paramsObj['workspace_id'] : workspaceId
    const hasCrossWorkspaceTarget =
        callerTargetWs !== undefined &&
        (typeof effectiveSourceWs !== 'string' ||
            effectiveSourceWs === '*' ||
            !sameWorkspaceScope(callerTargetWs, effectiveSourceWs, reg))

    if (callerTargetWs !== undefined) {
        // [INVARIANT] Do not auto-inject destination project_number on wildcard '*' moves or sessions with a numeric `projectId` (`typeof sessionProjectId === 'number'`):
        // update_entry treats top-level project_number as a source-entry ownership filter before migration.
        const isWildcardMoveSource = paramsObj['workspace_id'] === '*' || workspaceId === '*'
        if (supplied !== undefined) {
            pairStoredScope(callerTargetWs, supplied, reg)
        } else if (
            !isWildcardMoveSource &&
            typeof sessionProjectId !== 'number' &&
            !isDefaultWorkspace(callerTargetWs) &&
            checkSchemaAcceptsKey(tool.inputSchema, 'project_number')
        ) {
            const targetReg = lookupRegistryEntry(reg, callerTargetWs)
            if (targetReg?.project_number !== undefined) {
                paramsObj['project_number'] = targetReg.project_number
            }
        }
    }
    return { hasCrossWorkspaceTarget }
}
