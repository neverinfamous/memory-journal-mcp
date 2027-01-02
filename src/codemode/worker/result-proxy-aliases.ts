/**
 * Worker Result Proxy Alias & Stats Resolvers.
 * [BOUNDARY] Pure TypeScript, zero npm imports.
 */

import { createNullProtoRecord } from '../../utils/type-guards.js'

export type UnknownCallable = (...args: unknown[]) => unknown

export function isCallable(val: unknown): val is UnknownCallable {
    return typeof val === 'function'
}

export function isObjectOrFunction(val: unknown): val is object {
    return (typeof val === 'object' && val !== null) || typeof val === 'function'
}

const TOTAL_COLLECTION_KEYS: ReadonlySet<string> = new Set([
    'entries',
    'results',
    'projects',
    'items',
    'rows',
    'records',
    'commits',
    'runs',
])

export const RESULT_COLLECTION_KEYS: ReadonlySet<string> = new Set([
    'entries', 'results', 'projects', 'items', 'rows', 'tables',
    'flags', 'groups', 'users', 'capabilities', 'metrics', 'events', 'records',
    'logs', 'aliases', 'tags', 'issues', 'pullRequests', 'milestones', 'columns',
    'comments', 'files', 'errors', 'backups', 'deleted', 'updated', 'notFound',
    'history', 'relationships', 'members', 'data', 'nodes', 'edges', 'commits',
    'changelog', 'revisions', 'entryIds', 'deletedIds', 'list', 'dataArray', 'runs',
])

export const ITERATOR_COLLECTION_KEYS: ReadonlySet<string> = new Set([
    'entries', 'results', 'projects', 'items', 'issues', 'pullRequests',
    'milestones', 'columns', 'comments', 'files', 'errors', 'backups',
    'deleted', 'updated', 'notFound', 'history', 'relationships', 'members',
    'nodes', 'edges', 'commits', 'runs',
])

export const FAILED_ARRAY_METHODS: ReadonlySet<string> = new Set([
    'find', 'map', 'filter', 'reduce', 'reduceRight', 'forEach', 'some', 'every',
    'flatMap', 'includes', 'indexOf', 'lastIndexOf', 'findIndex', 'findLast', 'findLastIndex', 'join',
    'at', 'concat', 'flat', 'with', 'slice', 'toSorted', 'toReversed', 'sort', 'reverse',
])

export const SUCCESS_ARRAY_METHODS: ReadonlySet<string> = new Set([
    'find', 'map', 'filter', 'reduce', 'reduceRight', 'forEach', 'some', 'every',
    'flatMap', 'includes', 'indexOf', 'lastIndexOf', 'findIndex', 'findLast', 'findLastIndex', 'join',
    'at', 'concat', 'flat', 'with', 'slice', 'toSorted', 'toReversed',
    'keys', 'values', 'entries',
])

export const MUTATOR_ARRAY_METHODS: ReadonlySet<string> = new Set([
    'push', 'pop', 'shift', 'unshift', 'splice', 'copyWithin', 'fill',
])

export const ARRAY_SELF_ALIASES: ReadonlySet<string> = new Set([
    'projects', 'entries', 'results', 'items', 'data', 'rows',
    'relationships', 'members', 'tags', 'history', 'records', 'commits',
])

export const RESULT_LIST_ALIASES: ReadonlySet<string> = new Set([
    'data', 'items', 'entries', 'results', 'rows', 'dataArray', 'projects', 'list', 'records',
])

/** Secondary metadata arrays on single-item responses that must not trigger array-forwarding. */
export const NON_PRIMARY_ARRAY_KEYS: ReadonlySet<string> = new Set([
    'suggested_links',
    'audit_profile',
    'drifted_files',
    'cross_project_bridges',
    'cross_session_bridges',
    'shared_tags',
])

export interface ResultProxyMemo {
    primaryArr?: unknown[] | null
    projectsDictItems?: unknown[]
    dictItems?: unknown[]
    derivedAliases?: Map<string, unknown>
    boundMethods?: Map<PropertyKey, unknown>
}

export function getMemoProjectsDictItems(
    targetRecord: Record<string, unknown>,
    memo: ResultProxyMemo
): unknown[] | undefined {
    if ('projects' in targetRecord && isObject(targetRecord['projects'])) {
        memo.projectsDictItems ??= dictToItems(targetRecord['projects'])
        return memo.projectsDictItems
    }
    return undefined
}

export function getMemoDictItems(
    targetRecord: Record<string, unknown>,
    memo: ResultProxyMemo
): unknown[] | undefined {
    if (isDictLike(targetRecord)) {
        memo.dictItems ??= dictToItems(targetRecord)
        return memo.dictItems
    }
    return undefined
}

const isObject = (val: unknown): val is Record<string, unknown> =>
    typeof val === 'object' && val !== null && !Array.isArray(val)

const hasNumberId = (val: unknown): val is { id: number } =>
    isObject(val) && typeof val['id'] === 'number'

/**
 * Mutation-blocking proxy traps without `isExtensible`/`preventExtensions`/`defineProperty` overrides,
 * safe when `target` is already `Object.freeze()`d and callers invoke `Object.freeze(proxy)`
 * (which re-checks existing descriptors via `[[DefineOwnProperty]]`).
 */
export const READONLY_MUTATION_TRAPS = {
    set: (): boolean => false,
    deleteProperty: (): boolean => false,
    setPrototypeOf: (): boolean => false,
} as const

/**
 * Shared immutable proxy traps blocking extensibility changes, property mutations, and prototype changes
 * for extensible proxy targets.
 */
export const IMMUTABLE_PROXY_TRAPS = {
    isExtensible: (): boolean => true,
    preventExtensions: (): boolean => false,
    defineProperty: (): boolean => false,
    ...READONLY_MUTATION_TRAPS,
} as const

export type AliasMatch = { matched: true; value: unknown } | { matched: false }

export function resolvePaginationAndStatsProp(
    targetRecord: Record<string, unknown>,
    prop: string | symbol,
    receiver: unknown,
    findPrimaryArrayKey: (record: Record<string, unknown>, keys?: ReadonlySet<string>) => string | undefined
): AliasMatch {
    if (prop === 'hasMore') {
        if (
            'next_cursor' in targetRecord &&
            targetRecord['next_cursor'] !== null &&
            targetRecord['next_cursor'] !== undefined &&
            targetRecord['next_cursor'] !== ''
        ) {
            return { matched: true, value: true }
        }
        if ('entries' in targetRecord || 'results' in targetRecord || 'items' in targetRecord) {
            return { matched: true, value: false }
        }
    }
    if (
        (prop === 'statistics' || prop === 'stats') &&
        !('statistics' in targetRecord) &&
        !('stats' in targetRecord) &&
        ('totalEntries' in targetRecord || 'entriesByType' in targetRecord)
    ) {
        return { matched: true, value: receiver }
    }
    if (
        prop === 'total' ||
        prop === 'totalCount' ||
        prop === 'total_entries' ||
        prop === 'totalEntries'
    ) {
        if ('count' in targetRecord && typeof targetRecord['count'] === 'number') {
            return { matched: true, value: targetRecord['count'] }
        }
        if ('totalEntries' in targetRecord && typeof targetRecord['totalEntries'] === 'number') {
            return { matched: true, value: targetRecord['totalEntries'] }
        }
        if ('total' in targetRecord && typeof targetRecord['total'] === 'number') {
            return { matched: true, value: targetRecord['total'] }
        }
        const targetKey = findPrimaryArrayKey(targetRecord, TOTAL_COLLECTION_KEYS)
        if (targetKey !== undefined && Array.isArray(targetRecord[targetKey])) {
            return { matched: true, value: targetRecord[targetKey].length }
        }
        const changelogObj = targetRecord['changelog']
        if (isObject(changelogObj) && Array.isArray(changelogObj['commits'])) {
            return { matched: true, value: changelogObj['commits'].length }
        }
    }
    return { matched: false }
}

function resolveProjectAliasProp(
    targetRecord: Record<string, unknown>,
    prop: string | symbol,
    wrapResultFn: (val: unknown) => unknown
): AliasMatch {
    const projObj = targetRecord['project']
    if (!isObject(projObj)) return { matched: false }
    if (prop === 'project_number' && ('project_number' in projObj || 'id' in projObj)) {
        return { matched: true, value: projObj['project_number'] ?? projObj['id'] }
    }
    if ((prop === 'name' || prop === 'project_name') && 'name' in projObj) {
        return { matched: true, value: projObj['name'] }
    }
    if (typeof prop === 'string' && prop in projObj) {
        const val = projObj[prop]
        return {
            matched: true,
            value: val !== null && typeof val === 'object' ? wrapResultFn(val) : val,
        }
    }
    return { matched: false }
}

function resolveEntryAndChangelogAliasProp(
    targetRecord: Record<string, unknown>,
    prop: string | symbol,
    wrapResultFn: (val: unknown) => unknown
): AliasMatch {
    const entryObj = targetRecord['entry']
    if (isObject(entryObj)) {
        if ((prop === 'id' || prop === 'entryId') && 'id' in entryObj) {
            return { matched: true, value: entryObj['id'] }
        }
        if (prop === 'created_at' && 'timestamp' in entryObj) {
            return { matched: true, value: entryObj['timestamp'] }
        }
        if (typeof prop === 'string' && prop in entryObj) {
            const val = entryObj[prop]
            return {
                matched: true,
                value: val !== null && typeof val === 'object' ? wrapResultFn(val) : val,
            }
        }
    }

    const projMatch = resolveProjectAliasProp(targetRecord, prop, wrapResultFn)
    if (projMatch.matched) return projMatch

    const changelogObj = targetRecord['changelog']
    if (isObject(changelogObj)) {
        if (prop === 'tag' || prop === 'baseRef' || prop === 'latest_tag') {
            return { matched: true, value: changelogObj['latestTag'] }
        }
        if ((prop === 'count' || prop === 'unreleasedCount') && Array.isArray(changelogObj['commits'])) {
            return { matched: true, value: changelogObj['commits'].length }
        }
        if (typeof prop === 'string' && prop in changelogObj) {
            const val = changelogObj[prop]
            return {
                matched: true,
                value: val !== null && typeof val === 'object' ? wrapResultFn(val) : val,
            }
        }
    }
    return { matched: false }
}

function getMemoDerivedAlias(
    memo: ResultProxyMemo | undefined,
    key: string,
    compute: () => unknown
): unknown {
    if (memo === undefined) return compute()
    memo.derivedAliases ??= new Map<string, unknown>()
    if (memo.derivedAliases.has(key)) return memo.derivedAliases.get(key)
    const value = compute()
    memo.derivedAliases.set(key, value)
    return value
}

function resolveCollectionAndGraphAliasProp(
    targetRecord: Record<string, unknown>,
    prop: string | symbol,
    wrapResultFn: (val: unknown) => unknown,
    memo?: ResultProxyMemo
): AliasMatch {
    if (prop === 'entryIds' && 'entries' in targetRecord && Array.isArray(targetRecord['entries'])) {
        const entriesArr: unknown[] = targetRecord['entries']
        return {
            matched: true,
            value: getMemoDerivedAlias(memo, 'entryIds:entries', () =>
                wrapResultFn(entriesArr.filter(hasNumberId).map((e) => e.id))
            ),
        }
    }
    if (prop === 'entryIds' && 'updated' in targetRecord && Array.isArray(targetRecord['updated'])) {
        const updatedArr: unknown[] = targetRecord['updated']
        return {
            matched: true,
            value: getMemoDerivedAlias(memo, 'entryIds:updated', () =>
                wrapResultFn(updatedArr.filter(hasNumberId).map((e) => e.id))
            ),
        }
    }
    if (prop === 'deletedIds' && 'deleted' in targetRecord && Array.isArray(targetRecord['deleted'])) {
        return { matched: true, value: wrapResultFn(targetRecord['deleted']) }
    }
    if (prop === 'deletedCount' && 'count' in targetRecord && typeof targetRecord['count'] === 'number') {
        return { matched: true, value: targetRecord['count'] }
    }
    if (prop === 'revisions' && 'history' in targetRecord && Array.isArray(targetRecord['history'])) {
        const historyArr: unknown[] = targetRecord['history']
        return {
            matched: true,
            value: getMemoDerivedAlias(memo, 'revisions', () => {
                const revisions = historyArr.filter(isObject).map(
                    (h) =>
                        new Proxy(!Object.isExtensible(h) ? { ...h } : h, {
                            ...IMMUTABLE_PROXY_TRAPS,
                            has(t: Record<string, unknown>, p: string | symbol): boolean {
                                return p === 'revisionNumber' || p === 'contentSnapshot' || p in t
                            },
                            get(t: Record<string, unknown>, p: string | symbol): unknown {
                                if (p === 'revisionNumber') return t['revisionId']
                                if (p === 'contentSnapshot') return t['content']
                                const val: unknown = Reflect.get(t, p)
                                return val !== null && typeof val === 'object' ? wrapResultFn(val) : val
                            },
                        })
                )
                return wrapResultFn(revisions)
            }),
        }
    }
    if (prop === 'relationships' && 'edges' in targetRecord && Array.isArray(targetRecord['edges'])) {
        const edgesArr: unknown[] = targetRecord['edges']
        return {
            matched: true,
            value: getMemoDerivedAlias(memo, 'relationships', () => {
                const relationships = edgesArr.filter(isObject).map((edge) => ({
                    fromEntryId: edge['from'],
                    toEntryId: edge['to'],
                    sourceId: edge['from'],
                    targetId: edge['to'],
                    relationshipType: edge['type'],
                    relationType: edge['type'],
                    from: edge['from'],
                    to: edge['to'],
                    type: edge['type'],
                }))
                return wrapResultFn(relationships)
            }),
        }
    }
    return { matched: false }
}

export function resolveWrappedAliasProp(
    targetRecord: Record<string, unknown>,
    prop: string | symbol,
    wrapResultFn: (val: unknown) => unknown,
    memo?: ResultProxyMemo
): AliasMatch {
    const entryOrChangelog = resolveEntryAndChangelogAliasProp(targetRecord, prop, wrapResultFn)
    if (entryOrChangelog.matched) return entryOrChangelog
    return resolveCollectionAndGraphAliasProp(targetRecord, prop, wrapResultFn, memo)
}

const MAX_CONTEXT_FREEZE_DEPTH = 64

function deepFreezeContextValue(
    value: unknown,
    seen: WeakMap<object, unknown>,
    depth: number
): unknown {
    if (typeof value === 'function' || typeof value === 'symbol') return undefined
    if (value === null || typeof value !== 'object') return value
    if (depth > MAX_CONTEXT_FREEZE_DEPTH) return '[MaxDepthExceeded]'
    if (seen.has(value)) return seen.get(value)
    if (Array.isArray(value)) {
        const clone: unknown[] = []
        seen.set(value, clone)
        for (const item of value) clone.push(deepFreezeContextValue(item, seen, depth + 1))
        return Object.freeze(clone)
    }
    return deepFreezeContextRecord(value, seen, depth)
}

// [BOUNDARY] Host-injected __mj_* routing keys are stripped when cloning context so internal workspace/registry metadata cannot leak to sandboxed code.
const INTERNAL_MJ_CONTEXT_KEYS = new Set([
    '__mj_workspace_id',
    '__mj_project_number',
    '__mj_project_registry',
])

function deepFreezeContextRecord(
    value: object,
    seen: WeakMap<object, unknown>,
    depth: number
): Record<string, unknown> {
    if (depth > MAX_CONTEXT_FREEZE_DEPTH) return Object.freeze(createNullProtoRecord())
    const clone = createNullProtoRecord()
    seen.set(value, clone)
    for (const k of Object.keys(value)) {
        if (INTERNAL_MJ_CONTEXT_KEYS.has(k)) continue
        const raw: unknown = Reflect.get(value, k)
        if (typeof raw === 'function' || typeof raw === 'symbol') continue
        clone[k] = deepFreezeContextValue(raw, seen, depth + 1)
    }
    return Object.freeze(clone)
}

/** Deep-clone and freeze plain objects/arrays with cycle memoization so context bags cannot mutate across calls. */
export function deepFreezeContextClone(value: Record<string, unknown>): Record<string, unknown> {
    return deepFreezeContextRecord(value, new WeakMap<object, unknown>(), 0)
}

export function isDictLike(obj: Record<string, unknown>): boolean {
    if (Object.hasOwn(obj, 'error') || Object.hasOwn(obj, 'success')) return false
    for (const k of Object.keys(obj)) {
        if (!k.startsWith('_')) return true
    }
    return false
}

export function dictToItems(obj: Record<string, unknown>): unknown[] {
    const items: unknown[] = []
    for (const [key, item] of Object.entries(obj)) {
        if (key.startsWith('_')) continue
        if (isObject(item)) {
            const name = typeof item['name'] === 'string' && item['name'].length > 0 ? item['name'] : key
            const desc = typeof item['description'] === 'string' ? item['description'] : ''
            const projNum = item['project_number'] ?? item['projectNumber']
            const mapped: Record<string, unknown> = { ...item, name, description: desc }
            if (projNum !== undefined) {
                mapped['project_number'] = projNum
                mapped['projectNumber'] = projNum
            }
            items.push(mapped)
        } else {
            items.push({ name: key, description: '', value: item })
        }
    }
    return items
}

export const SEARCH_ELEMENT_METHODS: ReadonlySet<string> = new Set([
    'indexOf',
    'includes',
    'lastIndexOf',
])

/**
 * Bind an Array method to its backing array, unwrapping wrapped result proxies
 * for strict-equality element lookup methods (`indexOf`, `includes`, `lastIndexOf`).
 */
export function bindArrayMethod(
    arr: unknown[],
    prop: string,
    unwrapFn: (val: unknown) => unknown
): ((...args: unknown[]) => unknown) | undefined {
    const method: unknown = Reflect.get(arr, prop)
    if (!isCallable(method)) return undefined
    if (SEARCH_ELEMENT_METHODS.has(prop)) {
        return (...args: unknown[]): unknown => {
            if (args.length === 0) {
                return Reflect.apply(method, arr, args)
            }
            const unwrappedFirst = unwrapFn(args[0])
            return Reflect.apply(
                method,
                arr,
                args.length === 1 ? [unwrappedFirst] : [unwrappedFirst, ...args.slice(1)]
            )
        }
    }
    return (...args: unknown[]): unknown => Reflect.apply(method, arr, args)
}
