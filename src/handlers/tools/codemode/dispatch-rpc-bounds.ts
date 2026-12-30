/**
 * Monotonic nested RPC override scope-bound validation for Code Mode `secure-dispatcher.ts`.
 */

import type { ToolDefinition } from '../../../types/index.js'
import type { RpcExecutionOverrides } from '../../../codemode/rpc-context.js'
import { toSnakeCaseKey } from '../../../codemode/api/key-normalizer-postprocess.js'
import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import { pairStoredScope, uniqueWorkspaceForProject } from '../../../utils/write-scope.js'
import {
    checkRecordCwdAgainstRpcBounds,
    checkScopedRepoAndOwnerFields,
    checkToolSpecificRpcBounds,
    collectNestedContainerRecordsChecked,
    parsePrefixedProjectInt,
    resolveRegistryEntryProject,
    validationErrResult,
    workspacesConflict,
    type RegistryMap,
} from './dispatch-rpc-bounds-helpers.js'

const PINNED_PROJ_WS_SNAKE_KEYS = new Set([
    'workspace_id', 'target_workspace_id', 'workspace', 'repo', 'repo_name', 'repository',
])
const PINNED_WS_SNAKE_KEYS = new Set(['workspace_id', 'target_workspace_id', 'workspace'])
const PINNED_PROJ_NUM_SNAKE_KEYS = new Set(['project_number', 'project_id', 'target_project_number'])

function checkProjectNumAgainstPinnedWorkspace(
    num: number,
    fieldName: string,
    effectivePinnedWs: string,
    registry: RegistryMap
): Record<string, unknown> | undefined {
    if (!Number.isSafeInteger(num) || num <= 0) {
        return validationErrResult(
            `${fieldName} ${String(num)} conflicts with nested executeCode scope '${effectivePinnedWs}'.`
        )
    }
    try {
        pairStoredScope(effectivePinnedWs, num, registry)
        return undefined
    } catch (err) {
        return validationErrResult(err instanceof Error ? err.message : String(err))
    }
}

function checkRecordProjectAliasAgainstBounds(
    rawProject: unknown,
    fieldName: string,
    effectivePinnedWs: string | undefined,
    pinnedProj: number | undefined,
    registry: RegistryMap
): Record<string, unknown> | undefined {
    if (typeof rawProject === 'number') {
        if (!Number.isFinite(rawProject)) {
            return validationErrResult(
                `${fieldName} must be a finite number inside nested executeCode.`
            )
        }
        if (pinnedProj !== undefined && rawProject !== pinnedProj) {
            return validationErrResult(
                `${fieldName} ${String(rawProject)} conflicts with nested executeCode project_number ${String(pinnedProj)}.`
            )
        }
        if (effectivePinnedWs !== undefined && pinnedProj === undefined) {
            return checkProjectNumAgainstPinnedWorkspace(rawProject, fieldName, effectivePinnedWs, registry)
        }
        return undefined
    }
    if (typeof rawProject !== 'string') return undefined
    const trimmed = rawProject.trim()
    if (trimmed === '') return undefined
    if (trimmed === '*') {
        return effectivePinnedWs !== undefined
            ? validationErrResult(`${fieldName} '*' is not allowed inside nested executeCode scope '${effectivePinnedWs}'.`)
            : undefined
    }
    if (/^[+-]?\d+$/.test(trimmed) || /^[p#]-?\d+$/i.test(trimmed)) {
        const parsed = parsePrefixedProjectInt(trimmed)
        if (pinnedProj !== undefined && parsed !== pinnedProj) {
            return validationErrResult(
                `${fieldName} '${trimmed}' conflicts with nested executeCode project_number ${String(pinnedProj)}.`
            )
        }
        if (effectivePinnedWs !== undefined && pinnedProj === undefined) {
            if (parsed === undefined) {
                return validationErrResult(
                    `${fieldName} '${trimmed}' conflicts with nested executeCode scope '${effectivePinnedWs}'.`
                )
            }
            return checkProjectNumAgainstPinnedWorkspace(parsed, fieldName, effectivePinnedWs, registry)
        }
        return undefined
    }
    if (effectivePinnedWs !== undefined && workspacesConflict(trimmed, effectivePinnedWs, registry)) {
        return validationErrResult(
            `${fieldName} '${trimmed}' conflicts with nested executeCode scope '${effectivePinnedWs}'.`
        )
    }
    if (pinnedProj !== undefined) {
        if (trimmed.toLowerCase() === 'default' || resolveRegistryEntryProject(trimmed, registry).projectNumber !== pinnedProj) {
            return validationErrResult(
                `${fieldName} '${trimmed}' conflicts with nested executeCode project_number ${String(pinnedProj)}.`
            )
        }
    }
    return undefined
}

function checkSinglePinnedProjectNumValue(
    rawProj: unknown,
    fieldName: string,
    pinnedProj: number,
    registry: RegistryMap
): { resolved: number | undefined } | Record<string, unknown> {
    if (rawProj === null) {
        return validationErrResult(
            `${fieldName} cannot be cleared (null) inside nested executeCode pinned to project_number ${String(pinnedProj)}.`
        )
    }
    if (typeof rawProj === 'number') {
        if (!Number.isFinite(rawProj)) {
            return validationErrResult(`${fieldName} must be a finite number inside nested executeCode.`)
        }
        if (rawProj !== pinnedProj) {
            return validationErrResult(
                `${fieldName} ${String(rawProj)} conflicts with nested executeCode project_number ${String(pinnedProj)}.`
            )
        }
        return { resolved: rawProj }
    }
    if (typeof rawProj !== 'string') return { resolved: undefined }
    const trimmed = rawProj.trim()
    if (trimmed === '') return { resolved: undefined }
    const parsedInt = parsePrefixedProjectInt(trimmed)
    if (parsedInt !== undefined) {
        if (parsedInt !== pinnedProj) {
            return validationErrResult(
                `${fieldName} '${trimmed}' conflicts with nested executeCode project_number ${String(pinnedProj)}.`
            )
        }
        return { resolved: parsedInt }
    }
    const regProj =
        trimmed.toLowerCase() === 'default'
            ? undefined
            : resolveRegistryEntryProject(trimmed, registry).projectNumber
    if (regProj !== pinnedProj) {
        return validationErrResult(
            `${fieldName} '${trimmed}' conflicts with nested executeCode project_number ${String(pinnedProj)}.`
        )
    }
    return { resolved: regProj }
}

function checkPinnedWorkspaceProjectNumberField(
    rawProj: unknown,
    fieldName: string,
    effectivePinnedWs: string,
    registry: RegistryMap
): Record<string, unknown> | undefined {
    if (typeof rawProj === 'number') {
        if (!Number.isFinite(rawProj)) {
            return validationErrResult(`${fieldName} must be a finite number inside nested executeCode.`)
        }
        return checkProjectNumAgainstPinnedWorkspace(rawProj, fieldName, effectivePinnedWs, registry)
    }
    if (typeof rawProj !== 'string') return undefined
    const trimmed = rawProj.trim()
    if (trimmed === '') return undefined
    if (/^[+-]?\d+$/.test(trimmed) || /^[p#]-?\d+$/i.test(trimmed)) {
        const parsedInt = parsePrefixedProjectInt(trimmed)
        if (parsedInt === undefined) {
            return validationErrResult(
                `${fieldName} '${trimmed}' conflicts with nested executeCode scope '${effectivePinnedWs}'.`
            )
        }
        return checkProjectNumAgainstPinnedWorkspace(parsedInt, fieldName, effectivePinnedWs, registry)
    }
    if (trimmed === '*' || workspacesConflict(trimmed, effectivePinnedWs, registry)) {
        return validationErrResult(
            `${fieldName} '${trimmed}' conflicts with nested executeCode scope '${effectivePinnedWs}'.`
        )
    }
    return undefined
}

function checkPinnedWsFieldValue(
    rawWs: unknown,
    key: string,
    effectivePinnedWs: string,
    registry: RegistryMap
): Record<string, unknown> | undefined {
    if (typeof rawWs !== 'string') return undefined
    const trimmed = rawWs.trim()
    if (trimmed === '*') {
        return validationErrResult(`${key} '*' is not allowed inside nested executeCode scope '${effectivePinnedWs}'.`)
    }
    if (trimmed !== '' && workspacesConflict(trimmed, effectivePinnedWs, registry)) {
        return validationErrResult(`${key} '${trimmed}' conflicts with nested executeCode scope '${effectivePinnedWs}'.`)
    }
    return undefined
}

function checkPinnedProjWsFieldValue(
    raw: unknown,
    key: string,
    snake: string,
    pinnedProj: number,
    registry: RegistryMap
): Record<string, unknown> | undefined {
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim()
    if (trimmed === '') return undefined
    if (trimmed === '*') {
        return snake === 'target_workspace_id'
            ? validationErrResult(`${key} '*' is not allowed inside nested executeCode project_number ${String(pinnedProj)}.`)
            : undefined
    }
    if (trimmed.toLowerCase() === 'default') {
        return validationErrResult(`${key} '${trimmed}' conflicts with nested executeCode project_number ${String(pinnedProj)}.`)
    }
    const { projectNumber } = resolveRegistryEntryProject(trimmed, registry)
    if (projectNumber !== pinnedProj) {
        return validationErrResult(`${key} '${trimmed}' conflicts with nested executeCode project_number ${String(pinnedProj)}.`)
    }
    return undefined
}

interface PinnedProjScanState {
    matchedPinned: boolean
    matchedTargetPinned: boolean
    sawTargetWorkspace: boolean
    sawWildcardSourceWs: boolean
}

function checkPinnedProjBoundEntry(
    val: unknown,
    key: string,
    snake: string,
    pinnedProj: number,
    registry: RegistryMap,
    state: PinnedProjScanState
): Record<string, unknown> | undefined {
    if (PINNED_PROJ_WS_SNAKE_KEYS.has(snake)) {
        const err = checkPinnedProjWsFieldValue(val, key, snake, pinnedProj, registry)
        if (err !== undefined) return err
    }
    if (val === undefined) return undefined
    if (snake === 'target_workspace_id' && typeof val === 'string' && val.trim() !== '') {
        state.sawTargetWorkspace = true
    }
    if ((snake === 'workspace_id' || snake === 'workspace') && typeof val === 'string' && val.trim() === '*') {
        state.sawWildcardSourceWs = true
    }
    if (!PINNED_PROJ_NUM_SNAKE_KEYS.has(snake)) return undefined
    const checkRes = checkSinglePinnedProjectNumValue(val, key, pinnedProj, registry)
    if (!('resolved' in checkRes)) return checkRes
    if (checkRes.resolved === pinnedProj) {
        if (snake === 'target_project_number') state.matchedTargetPinned = true
        else state.matchedPinned = true
    }
    return undefined
}

function checkRecordAgainstRpcBounds(
    rec: Record<string, unknown>,
    effectivePinnedWs: string | undefined,
    pinnedProj: number | undefined,
    registry: RegistryMap,
    toolName?: string
): Record<string, unknown> | undefined {
    const state: PinnedProjScanState = {
        matchedPinned: false,
        matchedTargetPinned: false,
        sawTargetWorkspace: false,
        sawWildcardSourceWs: false,
    }
    if (effectivePinnedWs !== undefined || pinnedProj !== undefined) {
        for (const key in rec) {
            if (!Object.hasOwn(rec, key)) continue
            const val = rec[key]
            const snake = toSnakeCaseKey(key)
            if (effectivePinnedWs !== undefined && PINNED_WS_SNAKE_KEYS.has(snake)) {
                const err = checkPinnedWsFieldValue(val, key, effectivePinnedWs, registry)
                if (err !== undefined) return err
            }
            if (pinnedProj !== undefined) {
                const err = checkPinnedProjBoundEntry(val, key, snake, pinnedProj, registry, state)
                if (err !== undefined) return err
            } else if (effectivePinnedWs !== undefined && PINNED_PROJ_NUM_SNAKE_KEYS.has(snake)) {
                const wsProjErr = checkPinnedWorkspaceProjectNumberField(val, key, effectivePinnedWs, registry)
                if (wsProjErr !== undefined) return wsProjErr
            }
        }
    }
    if (effectivePinnedWs !== undefined) {
        const repoErr = checkScopedRepoAndOwnerFields(rec, effectivePinnedWs, registry)
        if (repoErr !== undefined) return repoErr
    }
    for (const projAliasKey of ['project', 'project_name', 'projectName'] as const) {
        const projAliasErr = checkRecordProjectAliasAgainstBounds(
            rec[projAliasKey], projAliasKey, effectivePinnedWs, pinnedProj, registry
        )
        if (projAliasErr !== undefined) return projAliasErr
    }
    const cwdErr = checkRecordCwdAgainstRpcBounds(rec['cwd'], effectivePinnedWs, pinnedProj, registry)
    if (cwdErr !== undefined) return cwdErr

    if (pinnedProj !== undefined) {
        if (
            (toolName === 'link_entries' || toolName === 'unlink_entries') &&
            state.sawTargetWorkspace &&
            !state.matchedTargetPinned
        ) {
            return validationErrResult(
                `target_workspace_id requires target_project_number ${String(pinnedProj)} inside nested executeCode.`
            )
        }
        if (state.sawWildcardSourceWs && !state.matchedPinned) {
            return validationErrResult(
                `workspace_id '*' requires project_number ${String(pinnedProj)} inside nested executeCode.`
            )
        }
    }
    return undefined
}

/** Resolves monotonic effective scope from outer session bounds plus nested RPC overrides. */
export function resolveEffectiveRpcScope(
    outer: { workspaceId: string | undefined; projectId: number | string | undefined; explicitWorkspace?: boolean | undefined; sessionId?: string | undefined },
    rpcOverrides: RpcExecutionOverrides | undefined,
    registry: RegistryMap
):
    | { effectiveWorkspaceId: string | undefined; effectiveProjectId: number | string | undefined; effectiveExplicitWorkspace: boolean | undefined; effectiveSessionId: string | undefined; effectiveUseSessionIdInCtx: string | undefined }
    | { errorResult: Record<string, unknown> } {
    const { workspaceId, projectId, explicitWorkspace, sessionId } = outer
    const outerCanNarrow = workspaceId === undefined || workspaceId === '*'
    const overrideWs = rpcOverrides?.workspaceId?.trim()
    const hasConcreteOverrideWs = overrideWs !== undefined && overrideWs !== '' && overrideWs !== '*'

    if (!outerCanNarrow && hasConcreteOverrideWs && workspaceId !== undefined && workspacesConflict(overrideWs, workspaceId, registry)) {
        return { errorResult: validationErrResult(`Nested executeCode workspace '${overrideWs}' conflicts with pinned outer workspace '${workspaceId}'.`) }
    }
    if (typeof projectId === 'number' && rpcOverrides?.projectNumber !== undefined && rpcOverrides.projectNumber !== projectId) {
        return { errorResult: validationErrResult(`Nested executeCode project_number ${String(rpcOverrides.projectNumber)} conflicts with pinned outer project_number ${String(projectId)}.`) }
    }

    const effectiveProjectId =
        projectId === undefined && rpcOverrides?.projectNumber !== undefined
            ? rpcOverrides.projectNumber
            : projectId
    const derivedOverrideWs =
        !hasConcreteOverrideWs &&
        outerCanNarrow &&
        typeof effectiveProjectId === 'number' &&
        rpcOverrides?.projectNumber !== undefined
            ? uniqueWorkspaceForProject(effectiveProjectId, registry)
            : undefined
    const effectiveWorkspaceId = outerCanNarrow && hasConcreteOverrideWs
        ? overrideWs
        : derivedOverrideWs ?? workspaceId
    if (
        typeof effectiveProjectId === 'number' &&
        typeof effectiveWorkspaceId === 'string' &&
        effectiveWorkspaceId !== '*' &&
        (rpcOverrides?.projectNumber !== undefined || hasConcreteOverrideWs)
    ) {
        try {
            pairStoredScope(effectiveWorkspaceId, effectiveProjectId, registry)
        } catch (err) {
            return { errorResult: validationErrResult(err instanceof Error ? err.message : String(err)) }
        }
    }
    const effectiveExplicitWorkspace = hasConcreteOverrideWs || effectiveWorkspaceId !== workspaceId ? true : explicitWorkspace
    const effectiveSessionId =
        rpcOverrides?.sessionId !== undefined && rpcOverrides.sessionId.trim() !== ''
            ? rpcOverrides.sessionId.trim()
            : sessionId
    return {
        effectiveWorkspaceId,
        effectiveProjectId,
        effectiveExplicitWorkspace,
        effectiveSessionId,
        effectiveUseSessionIdInCtx: effectiveSessionId,
    }
}

function isUnknownArray(value: unknown): value is unknown[] {
    return Array.isArray(value)
}

function promoteBatchAliasIfNeeded(
    paramsObj: Record<string, unknown>,
    canonicalKey: 'entries' | 'updates',
    aliasKeys: readonly ('items' | 'entries')[],
    promoteAlias: boolean
): unknown[] | undefined {
    const existing = paramsObj[canonicalKey]
    if (isUnknownArray(existing)) return existing
    if (existing !== undefined) return undefined
    for (const aliasKey of aliasKeys) {
        const candidate = paramsObj[aliasKey]
        if (isUnknownArray(candidate)) {
            if (promoteAlias) {
                paramsObj[canonicalKey] = candidate
                Reflect.deleteProperty(paramsObj, aliasKey)
            }
            return candidate
        }
    }
    return undefined
}

/** Resolve batch array items (or canonical key with alias promotion when explicit canonical key is undefined). */
export function resolveBatchItemsForBounds(
    toolName: string,
    paramsObj: Record<string, unknown>,
    promoteAlias = false
): { key: 'entries' | 'updates'; items: unknown[] } | undefined {
    if (toolName === 'batch_create_entries' || toolName === 'team_batch_create_entries') {
        const items = promoteBatchAliasIfNeeded(paramsObj, 'entries', ['items'], promoteAlias)
        return items !== undefined ? { key: 'entries', items } : undefined
    }
    if (toolName === 'batch_update_entries' || toolName === 'team_batch_update_entries') {
        const items = promoteBatchAliasIfNeeded(paramsObj, 'updates', ['items', 'entries'], promoteAlias)
        return items !== undefined ? { key: 'updates', items } : undefined
    }
    return undefined
}

/**
 * [BOUNDARY] Ensures nested `mj.executeCode` RPC overrides act as monotonic scope bounds that cannot be
 * widened by explicit tool or batch-item parameters.
 */
export function validateRpcOverrideBounds(
    tool: ToolDefinition,
    normalizedParams: unknown,
    rpcOverrides: RpcExecutionOverrides | undefined,
    registry: RegistryMap
): Record<string, unknown> | undefined {
    if (rpcOverrides === undefined || !isRecord(normalizedParams)) return undefined
    const rawWs = rpcOverrides.workspaceId?.trim()
    const pinnedWs = rawWs !== undefined && rawWs !== '' && rawWs !== '*' ? rawWs : undefined
    const pinnedProj = rpcOverrides.projectNumber
    if (pinnedWs === undefined && pinnedProj === undefined) return undefined

    const effectivePinnedWs =
        pinnedWs ?? (pinnedProj !== undefined ? uniqueWorkspaceForProject(pinnedProj, registry) : undefined)
    const rootToolErr = checkToolSpecificRpcBounds(tool.name, normalizedParams, effectivePinnedWs, pinnedProj, registry)
    if (rootToolErr !== undefined) return rootToolErr
    const rootRecErr = checkRecordAgainstRpcBounds(normalizedParams, effectivePinnedWs, pinnedProj, registry, tool.name)
    if (rootRecErr !== undefined) return rootRecErr
    const rootNested = collectNestedContainerRecordsChecked(normalizedParams)
    if (rootNested.overflowed) {
        return validationErrResult('Nested executeCode arguments exceed maximum container depth or count bounds.')
    }
    for (const candidate of rootNested.records) {
        const toolErr = checkToolSpecificRpcBounds(tool.name, candidate, effectivePinnedWs, pinnedProj, registry)
        if (toolErr !== undefined) return toolErr

        const recErr = checkRecordAgainstRpcBounds(candidate, effectivePinnedWs, pinnedProj, registry, tool.name)
        if (recErr !== undefined) return recErr
    }

    const resolvedBatch = resolveBatchItemsForBounds(tool.name, normalizedParams)
    if (resolvedBatch !== undefined) {
        for (const item of resolvedBatch.items) {
            if (!isRecord(item)) continue
            const itemErr = checkRecordAgainstRpcBounds(item, effectivePinnedWs, pinnedProj, registry, tool.name)
            if (itemErr !== undefined) return itemErr
            const itemNested = collectNestedContainerRecordsChecked(item)
            if (itemNested.overflowed) {
                return validationErrResult('Nested executeCode batch item exceeds maximum container depth or count bounds.')
            }
            for (const candidate of itemNested.records) {
                const nestedErr = checkRecordAgainstRpcBounds(candidate, effectivePinnedWs, pinnedProj, registry, tool.name)
                if (nestedErr !== undefined) return nestedErr
            }
        }
    }
    return undefined
}
