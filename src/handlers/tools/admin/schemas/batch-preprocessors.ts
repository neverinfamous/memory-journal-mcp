/**
 * Shared Zod preprocessors for batch create, update, and delete tool schemas.
 */

import { isRecord, isUnknownArray } from '../../../../utils/type-guards.js'
import { getRequestContext } from '../../../../utils/request-context.js'
import { parseCanonicalPositiveInt } from '../../../../utils/safe-positive-int.js'

const WORKSPACE_ALIAS_KEYS = ['workspace_id', 'workspaceId', 'workspace', 'repo'] as const
const ROOT_WORKSPACE_PROMOTE_KEYS = ['workspaceId', 'workspace', 'repo'] as const
const PROJECT_ALIAS_KEYS = [
    'project_number',
    'projectNumber',
    'project_name',
    'projectName',
    'project',
] as const
const ROOT_NUMERIC_PROJECT_KEYS = ['projectNumber', 'project_id', 'projectId'] as const
const ROOT_NAMED_PROJECT_KEYS = ['project_name', 'projectName', 'project'] as const

function firstDefinedEntry(
    obj: Record<string, unknown>,
    keys: readonly string[]
): { key: string; value: unknown } | undefined {
    for (const key of keys) {
        if (obj[key] !== undefined) return { key, value: obj[key] }
    }
    return undefined
}

function promoteStringWorkspaceAlias(obj: Record<string, unknown>, alias: string): void {
    const raw = obj[alias]
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (trimmed === '') return
    if (obj['workspace_id'] === undefined) {
        obj['workspace_id'] = trimmed
        Reflect.deleteProperty(obj, alias)
        return
    }
    if (
        typeof obj['workspace_id'] === 'string' &&
        obj['workspace_id'].trim().toLowerCase() === trimmed.toLowerCase()
    ) {
        Reflect.deleteProperty(obj, alias)
    }
}

function promoteProjectNumberAlias(obj: Record<string, unknown>, alias: string, value: unknown): void {
    if (value === undefined) return
    if (obj['project_number'] === undefined) {
        obj['project_number'] = value
        Reflect.deleteProperty(obj, alias)
        return
    }
    if (obj['project_number'] === value) {
        Reflect.deleteProperty(obj, alias)
    }
}

function normalizeRootBatchAliases(obj: Record<string, unknown>): void {
    for (const alias of ROOT_WORKSPACE_PROMOTE_KEYS) {
        promoteStringWorkspaceAlias(obj, alias)
    }
    for (const alias of ROOT_NUMERIC_PROJECT_KEYS) {
        if (obj[alias] !== undefined) promoteProjectNumberAlias(obj, alias, obj[alias])
    }
    for (const alias of ROOT_NAMED_PROJECT_KEYS) {
        const raw = obj[alias]
        if (typeof raw === 'number') {
            promoteProjectNumberAlias(obj, alias, raw)
            continue
        }
        if (typeof raw !== 'string') continue
        const trimmed = raw.trim()
        if (trimmed === '' || trimmed === '*') continue
        const parsedNum = /^p-?\d+$/i.test(trimmed)
            ? parseCanonicalPositiveInt(trimmed.replace(/^p-?/i, ''))
            : parseCanonicalPositiveInt(trimmed)
        if (parsedNum !== undefined) {
            promoteProjectNumberAlias(obj, alias, parsedNum)
        } else if (/^[+-]?[0-9]/.test(trimmed) || /^p-?\d/i.test(trimmed)) {
            promoteProjectNumberAlias(obj, alias, trimmed)
        } else {
            promoteStringWorkspaceAlias(obj, alias)
        }
    }
}

export function inheritRootBatchScope(
    itemObj: Record<string, unknown>,
    rootObj: Record<string, unknown>,
    inheritProject: boolean,
    inheritWorkspaceOnItemProject = false
): void {
    const rootWs = firstDefinedEntry(rootObj, WORKSPACE_ALIAS_KEYS)
    const rootProj = firstDefinedEntry(rootObj, PROJECT_ALIAS_KEYS)
    const itemWs = firstDefinedEntry(itemObj, WORKSPACE_ALIAS_KEYS)
    const itemTargetWs = firstDefinedEntry(itemObj, ['target_workspace_id', 'targetWorkspaceId'])
    const itemProj = firstDefinedEntry(itemObj, PROJECT_ALIAS_KEYS)
    const differsFromRoot = (entry: { value: unknown } | undefined): boolean =>
        entry !== undefined &&
        (rootWs === undefined ||
            (typeof entry.value === 'string' && typeof rootWs.value === 'string'
                ? entry.value.trim().toLowerCase() !== rootWs.value.trim().toLowerCase()
                : entry.value !== rootWs.value))
    const hasConcreteTargetWs =
        itemTargetWs !== undefined &&
        (typeof itemTargetWs.value !== 'string' || itemTargetWs.value.trim() !== '')
    const itemIsDefaultWs =
        itemWs !== undefined &&
        typeof itemWs.value === 'string' &&
        itemWs.value.trim().toLowerCase() === 'default'
    const namesOtherWorkspace =
        differsFromRoot(itemWs) || (hasConcreteTargetWs && differsFromRoot(itemTargetWs))
    if (
        inheritProject &&
        itemProj === undefined &&
        rootProj !== undefined &&
        !namesOtherWorkspace &&
        !itemIsDefaultWs
    ) {
        itemObj[rootProj.key] = rootProj.value
    }
    if (itemWs === undefined && (inheritWorkspaceOnItemProject || itemProj === undefined) && rootWs !== undefined) {
        itemObj[rootWs.key] = rootWs.value
    }
}

function hasRootBatchAliases(obj: Record<string, unknown>): boolean {
    for (const k of ROOT_WORKSPACE_PROMOTE_KEYS) {
        if (typeof obj[k] === 'string' && obj[k].trim() !== '') return true
    }
    for (const k of ROOT_NUMERIC_PROJECT_KEYS) {
        if (obj[k] !== undefined) return true
    }
    for (const k of ROOT_NAMED_PROJECT_KEYS) {
        const raw = obj[k]
        if (typeof raw === 'number') return true
        if (typeof raw === 'string' && raw.trim() !== '' && raw.trim() !== '*') return true
    }
    return false
}

function resolveBatchItemInheritance(
    itemObj: Record<string, unknown>,
    rootWs: { key: string; value: unknown } | undefined,
    rootProj: { key: string; value: unknown } | undefined,
    inheritProject: boolean,
    inheritWorkspaceOnItemProject = false
): Record<string, unknown> {
    const itemWs = firstDefinedEntry(itemObj, WORKSPACE_ALIAS_KEYS)
    const itemTargetWs = firstDefinedEntry(itemObj, ['target_workspace_id', 'targetWorkspaceId'])
    const itemProj = firstDefinedEntry(itemObj, PROJECT_ALIAS_KEYS)
    const differsFromRoot = (entry: { value: unknown } | undefined): boolean =>
        entry !== undefined &&
        (rootWs === undefined ||
            (typeof entry.value === 'string' && typeof rootWs.value === 'string'
                ? entry.value.trim().toLowerCase() !== rootWs.value.trim().toLowerCase()
                : entry.value !== rootWs.value))
    const hasConcreteTargetWs =
        itemTargetWs !== undefined &&
        (typeof itemTargetWs.value !== 'string' || itemTargetWs.value.trim() !== '')
    const itemIsDefaultWs =
        itemWs !== undefined &&
        typeof itemWs.value === 'string' &&
        itemWs.value.trim().toLowerCase() === 'default'
    const namesOtherWorkspace =
        differsFromRoot(itemWs) || (hasConcreteTargetWs && differsFromRoot(itemTargetWs))
    const shouldAddProj =
        inheritProject &&
        itemProj === undefined &&
        rootProj !== undefined &&
        !namesOtherWorkspace &&
        !itemIsDefaultWs
    const shouldAddWs =
        itemWs === undefined &&
        (inheritWorkspaceOnItemProject || itemProj === undefined) &&
        rootWs !== undefined
    if (!shouldAddProj && !shouldAddWs) return itemObj
    const cloned: Record<string, unknown> = { ...itemObj }
    if (shouldAddProj && rootProj !== undefined) {
        cloned[rootProj.key] = rootProj.value
    }
    if (shouldAddWs && rootWs !== undefined) {
        cloned[rootWs.key] = rootWs.value
    }
    return cloned
}

function extractValidEnvelopeSessionId(
    obj: Record<string, unknown>
): { key: 'session_id' | 'sessionId'; value: string } | undefined {
    for (const key of ['session_id', 'sessionId'] as const) {
        const raw = obj[key]
        if (typeof raw === 'string') {
            const trimmed = raw.trim()
            if (trimmed.length > 0 && trimmed.length <= 255) {
                return { key, value: trimmed }
            }
        }
    }
    return undefined
}

function applyEnvelopeSessionId(
    original: Record<string, unknown>,
    current: Record<string, unknown>,
    sessionValue: string
): Record<string, unknown> {
    if (current['session_id'] !== undefined || current['sessionId'] !== undefined) {
        return current
    }
    if (current === original) {
        return { ...original, session_id: sessionValue }
    }
    current['session_id'] = sessionValue
    return current
}

export function preprocessBatchCreateEntries(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (Array.isArray(val)) {
        return { entries: val as unknown[] }
    }
    if (!isRecord(val)) return val

    const needRootAlias = hasRootBatchAliases(val)
    const needEntriesAlias = val['entries'] === undefined && Array.isArray(val['items'])
    const envelopeSession = extractValidEnvelopeSessionId(val)
    const rawEntries = needEntriesAlias ? val['items'] : val['entries']
    let rootClone: Record<string, unknown> | undefined
    const getRoot = (): Record<string, unknown> => (rootClone ??= { ...val })

    if (needRootAlias) {
        normalizeRootBatchAliases(getRoot())
    }
    if (needEntriesAlias) {
        const obj = getRoot()
        obj['entries'] = obj['items']
        Reflect.deleteProperty(obj, 'items')
    }
    if (envelopeSession !== undefined) {
        Reflect.deleteProperty(getRoot(), envelopeSession.key)
    }
    const activeRoot = rootClone ?? val
    if (Array.isArray(rawEntries)) {
        const rootWs = firstDefinedEntry(activeRoot, WORKSPACE_ALIAS_KEYS)
        const rootProj = firstDefinedEntry(activeRoot, PROJECT_ALIAS_KEYS)
        let mapped: unknown[] | undefined
        for (let i = 0; i < rawEntries.length; i++) {
            const e: unknown = rawEntries[i]
            let updated: unknown = e
            if (isRecord(e)) {
                let nextItem = resolveBatchItemInheritance(e, rootWs, rootProj, true, true)
                if (envelopeSession !== undefined) {
                    nextItem = applyEnvelopeSessionId(e, nextItem, envelopeSession.value)
                }
                updated = nextItem
                if (updated !== e && mapped === undefined) {
                    mapped = rawEntries.slice(0, i)
                }
            }
            if (mapped !== undefined) {
                mapped.push(updated)
            }
        }
        if (mapped !== undefined || rootClone !== undefined) {
            const obj = getRoot()
            obj['entries'] = mapped ?? rawEntries
            return obj
        }
    }
    return rootClone ?? val
}

export function preprocessBatchUpdates(val: unknown, propagateRootProject = true): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!Array.isArray(val) && !isRecord(val)) {
        return val
    }
    let rootClone: Record<string, unknown> | undefined
    const getRoot = (): Record<string, unknown> =>
        (rootClone ??= Array.isArray(val) ? { updates: val as unknown[] } : { ...val })

    const srcObj: Record<string, unknown> | undefined = Array.isArray(val) ? undefined : val
    if (srcObj !== undefined) {
        if (hasRootBatchAliases(srcObj)) {
            normalizeRootBatchAliases(getRoot())
        }
        const envelopeSession = extractValidEnvelopeSessionId(srcObj)
        if (envelopeSession !== undefined) {
            // [INVARIANT] Strip caller thread `session_id` from batch update envelopes without
            // overwriting individual entries' historical `session_id` ownership.
            Reflect.deleteProperty(getRoot(), envelopeSession.key)
        }
        if (srcObj['updates'] === undefined && Array.isArray(srcObj['items'])) {
            const obj = getRoot()
            obj['updates'] = srcObj['items']
            Reflect.deleteProperty(obj, 'items')
        } else if (srcObj['updates'] === undefined && Array.isArray(srcObj['entries'])) {
            const obj = getRoot()
            obj['updates'] = srcObj['entries']
            Reflect.deleteProperty(obj, 'entries')
        }
    }
    const activeRoot = rootClone ?? (Array.isArray(val) ? getRoot() : val)
    const updatesArr = activeRoot['updates']
    if (Array.isArray(updatesArr)) {
        const rootWs = firstDefinedEntry(activeRoot, WORKSPACE_ALIAS_KEYS)
        const rootProj = firstDefinedEntry(activeRoot, PROJECT_ALIAS_KEYS)
        let newUpdates: unknown[] | undefined
        for (let i = 0; i < updatesArr.length; i++) {
            const u: unknown = updatesArr[i]
            let nextItem: unknown = u
            if (isRecord(u)) {
                const needsId = u['id'] !== undefined && u['entry_id'] === undefined
                let uObj = needsId ? { ...u, entry_id: u['id'] } : u
                if (needsId) Reflect.deleteProperty(uObj, 'id')
                const inherited = resolveBatchItemInheritance(
                    uObj,
                    rootWs,
                    rootProj,
                    propagateRootProject
                )
                if (inherited !== uObj) uObj = inherited
                if (uObj !== u && newUpdates === undefined) {
                    newUpdates = updatesArr.slice(0, i)
                }
                nextItem = uObj
            }
            if (newUpdates !== undefined) {
                newUpdates.push(nextItem)
            }
        }
        if (newUpdates !== undefined || rootClone !== undefined) {
            const obj = getRoot()
            obj['updates'] = newUpdates ?? updatesArr
            return obj
        }
    }
    return rootClone ?? val
}

function parseBatchIdItem(item: unknown): unknown {
    if (typeof item === 'string') {
        const cleaned = item.trim().replace(/^#/, '')
        if (/^[1-9]\d*$/.test(cleaned)) {
            const parsed = Number(cleaned)
            if (Number.isSafeInteger(parsed) && String(parsed) === cleaned) {
                return parsed
            }
        }
    }
    return item
}

export function preprocessBatchDeleteIds(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (isUnknownArray(val)) {
        return { entry_ids: val.map(parseBatchIdItem) }
    }
    if (!isRecord(val)) return val

    const needRootAlias = hasRootBatchAliases(val)
    let aliasFound: string | undefined
    if (val['entry_ids'] === undefined) {
        for (const aliasKey of ['entryIds', 'ids', 'entry_id', 'entryId', 'id', 'items', 'entries'] as const) {
            if (val[aliasKey] !== undefined) {
                aliasFound = aliasKey
                break
            }
        }
    }
    const rawIds = aliasFound !== undefined ? val[aliasFound] : val['entry_ids']
    let rootClone: Record<string, unknown> | undefined
    const getRoot = (): Record<string, unknown> => (rootClone ??= { ...val })

    if (needRootAlias) {
        normalizeRootBatchAliases(getRoot())
    }
    if (aliasFound !== undefined) {
        const obj = getRoot()
        obj['entry_ids'] = isUnknownArray(rawIds) ? rawIds : [rawIds]
        Reflect.deleteProperty(obj, aliasFound)
    }
    const currentIds = (rootClone ?? val)['entry_ids']
    if (isUnknownArray(currentIds)) {
        let nextIds: unknown[] | undefined
        for (let i = 0; i < currentIds.length; i++) {
            const item = currentIds[i]
            const parsed = parseBatchIdItem(item)
            if (parsed !== item) {
                nextIds ??= currentIds.slice(0, i)
                nextIds.push(parsed)
            } else if (nextIds !== undefined) {
                nextIds.push(item)
            }
        }
        if (nextIds !== undefined) {
            const obj = getRoot()
            obj['entry_ids'] = nextIds
        }
    }
    return rootClone ?? val
}
