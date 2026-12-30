/**
 * Worker Result Proxy — wraps API call results with smart proxy behavior.
 *
 * - Failed results throw on collection/iterator/length access and failed array method calls (preserving error metadata properties)
 * - Successful results auto-forward Array methods to nested array properties
 * - Pagination cursor detection injects `hasMore` convenience boolean
 */

import {
    ARRAY_SELF_ALIASES,
    FAILED_ARRAY_METHODS,
    IMMUTABLE_PROXY_TRAPS,
    ITERATOR_COLLECTION_KEYS,
    MUTATOR_ARRAY_METHODS,
    NON_PRIMARY_ARRAY_KEYS,
    RESULT_COLLECTION_KEYS,
    RESULT_LIST_ALIASES,
    SEARCH_ELEMENT_METHODS,
    SUCCESS_ARRAY_METHODS,
    type ResultProxyMemo,
    bindArrayMethod,
    getMemoDictItems,
    getMemoProjectsDictItems,
    isCallable,
    isDictLike,
    resolvePaginationAndStatsProp,
    resolveWrappedAliasProp,
} from './worker/result-proxy-aliases.js'

const DIGITS_RE = /^\d+$/

const isObject = (val: unknown): val is Record<string, unknown> =>
    typeof val === 'object' && val !== null && !Array.isArray(val)

function findPrimaryArrayKey(
    targetRecord: Record<string, unknown>,
    keysToCheck: ReadonlySet<string> = RESULT_COLLECTION_KEYS
): string | undefined {
    let soleArrayKey: string | undefined
    let arrayCount = 0
    for (const k of Object.keys(targetRecord)) {
        if (!Array.isArray(targetRecord[k])) continue
        if (keysToCheck.has(k)) return k
        if (NON_PRIMARY_ARRAY_KEYS.has(k)) continue
        soleArrayKey = k
        arrayCount++
    }
    return arrayCount === 1 ? soleArrayKey : undefined
}

type SortComparator = (a: unknown, b: unknown) => number

/**
 * [INTENT] Allow `.sort()` and `.reverse()` on read-only API result arrays via
 * shallow copy + wrapped return value so cached/immutable proxy targets stay unmutated.
 */
function createNonMutatingOrderMethod(
    arr: unknown[],
    method: 'sort' | 'reverse'
): (compareFn?: SortComparator) => unknown {
    if (method === 'reverse') {
        return () => wrapResult([...arr].reverse())
    }
    return (compareFn?: SortComparator) => {
        if (compareFn !== undefined && typeof compareFn !== 'function') {
            throw new TypeError('The comparison function must be either a function or undefined')
        }
        const copy = [...arr]
        if (compareFn !== undefined) {
            copy.sort(compareFn)
        } else {
            copy.sort()
        }
        return wrapResult(copy)
    }
}

function failedResultMessage(target: object): string {
    const errVal: unknown = Reflect.get(target, 'error')
    const baseMsg = typeof errVal === 'string' ? errVal : 'Operation failed'
    const suggestionVal: unknown = Reflect.get(target, 'suggestion')
    if (
        typeof suggestionVal === 'string' &&
        suggestionVal.trim().length > 0 &&
        !baseMsg.includes(suggestionVal)
    ) {
        return `${baseMsg} (${suggestionVal})`
    }
    return baseMsg
}

function createFailedResultProxy(result: object): object {
    return new Proxy(result, {
        ownKeys: (target) => Reflect.ownKeys(target),
        getOwnPropertyDescriptor: (target, prop) => Reflect.getOwnPropertyDescriptor(target, prop),
        ...IMMUTABLE_PROXY_TRAPS,
        get(target, prop): unknown {
            const errVal: unknown = Reflect.get(target, 'error')
            const codeVal: unknown = Reflect.get(target, 'code')
            if (prop === 'error' && typeof errVal === 'string' && typeof codeVal === 'string') {
                return `[${codeVal}] ${errVal}`
            }
            // [INVARIANT] Collection properties on failed results must throw before `prop in target`
            // so `{ success: false, entries: [] }` cannot read as an empty success.
            if (
                prop === Symbol.iterator ||
                prop === 'length' ||
                (typeof prop === 'string' && RESULT_COLLECTION_KEYS.has(prop))
            ) {
                throw new Error(failedResultMessage(target))
            }
            if (prop in target) return Reflect.get(target, prop) as unknown
            if (typeof prop === 'string' && DIGITS_RE.test(prop)) return undefined
            if (typeof prop === 'string' && FAILED_ARRAY_METHODS.has(prop)) {
                const message = failedResultMessage(target)
                return () => {
                    throw new Error(message)
                }
            }
            return undefined
        },
    })
}

function createArrayResultProxy(arr: unknown[]): object {
    const boundMethods = new Map<PropertyKey, unknown>()
    return new Proxy(arr, {
        ownKeys: (target) => Reflect.ownKeys(target),
        getOwnPropertyDescriptor: (target, prop) => Reflect.getOwnPropertyDescriptor(target, prop),
        ...IMMUTABLE_PROXY_TRAPS,
        get(target, prop, receiver): unknown {
            if (typeof prop === 'string' && MUTATOR_ARRAY_METHODS.has(prop)) {
                return () => {
                    throw new TypeError(
                        `🛠️ AUTONOMOUS HEALING: [VALIDATION_ERROR] CodeMode Proxy Error: Array mutator method '${prop}' is not allowed on API results. Modifying local arrays does not update the server state. You MUST use the appropriate API tool (e.g., mj.core.updateEntry, mj.admin.batchUpdateEntries) to persist changes.`
                    )
                }
            }
            if (prop === 'sort' || prop === 'reverse') {
                let orderFn = boundMethods.get(prop)
                if (orderFn === undefined) {
                    orderFn = createNonMutatingOrderMethod(target, prop)
                    boundMethods.set(prop, orderFn)
                }
                return orderFn
            }
            if (prop in target) {
                const val: unknown = Reflect.get(target, prop, receiver)
                if (isCallable(val)) {
                    let bound = boundMethods.get(prop)
                    if (bound === undefined) {
                        bound =
                            typeof prop === 'string' && SEARCH_ELEMENT_METHODS.has(prop)
                                ? (bindArrayMethod(target, prop, unwrapResultProxy) ?? val.bind(target))
                                : val.bind(target)
                        boundMethods.set(prop, bound)
                    }
                    return bound
                }
                return val !== null && typeof val === 'object' && !isInternalSlotBuiltin(val)
                    ? wrapResult(val)
                    : val
            }
            if (prop === 'success') return true
            if (typeof prop === 'string' && ARRAY_SELF_ALIASES.has(prop)) return receiver as unknown
            return undefined
        },
    })
}

type ArrayForwardMatch = { matched: true; value: unknown } | { matched: false }

function findPrimaryArray(
    targetRecord: Record<string, unknown>,
    keysToCheck: ReadonlySet<string> = RESULT_COLLECTION_KEYS
): unknown[] | undefined {
    const targetKey = findPrimaryArrayKey(targetRecord, keysToCheck)
    const candidate = targetKey !== undefined ? targetRecord[targetKey] : undefined
    if (Array.isArray(candidate)) {
        const arr: unknown[] = candidate
        return arr
    }
    const changelogObj = targetRecord['changelog']
    if (isObject(changelogObj) && Array.isArray(changelogObj['commits'])) {
        const commits: unknown[] = changelogObj['commits']
        return commits
    }
    return undefined
}

function getMemoPrimaryArray(
    targetRecord: Record<string, unknown>,
    memo: ResultProxyMemo
): unknown[] | undefined {
    if (memo.primaryArr === undefined) {
        memo.primaryArr = findPrimaryArray(targetRecord) ?? null
    }
    return memo.primaryArr ?? undefined
}

function resolveIteratorOrListAlias(
    targetRecord: Record<string, unknown>,
    prop: string | symbol,
    memo: ResultProxyMemo
): ArrayForwardMatch {
    if (prop === Symbol.iterator) {
        const arrToYield = findPrimaryArray(targetRecord, ITERATOR_COLLECTION_KEYS)
        if (arrToYield !== undefined) {
            return { matched: true, value: function* () { yield* arrToYield } }
        }
        if ('project' in targetRecord && isObject(targetRecord['project'])) {
            const proj = targetRecord['project']
            return { matched: true, value: function* () { yield proj } }
        }
        const projItems = getMemoProjectsDictItems(targetRecord, memo)
        if (projItems !== undefined) {
            return { matched: true, value: function* () { yield* projItems } }
        }
        const dictItems = getMemoDictItems(targetRecord, memo)
        if (dictItems !== undefined) {
            return { matched: true, value: function* () { yield* dictItems } }
        }
    }

    if (typeof prop === 'string' && RESULT_LIST_ALIASES.has(prop)) {
        const primaryArr = getMemoPrimaryArray(targetRecord, memo)
        if (primaryArr !== undefined) return { matched: true, value: wrapResult(primaryArr) }
        const projItems = getMemoProjectsDictItems(targetRecord, memo)
        if (projItems !== undefined) return { matched: true, value: wrapResult(projItems) }
        const dictItems = getMemoDictItems(targetRecord, memo)
        if (dictItems !== undefined) return { matched: true, value: wrapResult(dictItems) }
        if ('project' in targetRecord && isObject(targetRecord['project'])) {
            return { matched: true, value: wrapResult([targetRecord['project']]) }
        }
        if ('entry' in targetRecord && isObject(targetRecord['entry'])) {
            return { matched: true, value: wrapResult([targetRecord['entry']]) }
        }
    }
    return { matched: false }
}

function maybeWrapProxyValue(val: unknown): unknown {
    return val !== null && typeof val === 'object' ? wrapResult(val) : val
}

function resolveLengthOrIndexAccess(
    targetRecord: Record<string, unknown>,
    prop: string | symbol,
    memo: ResultProxyMemo
): ArrayForwardMatch {
    if (prop === 'length') {
        const primaryArr = getMemoPrimaryArray(targetRecord, memo)
        if (primaryArr !== undefined) {
            return { matched: true, value: primaryArr.length }
        }
        if ('project' in targetRecord && isObject(targetRecord['project'])) return { matched: true, value: 1 }
        if ('projects' in targetRecord && isObject(targetRecord['projects'])) {
            return { matched: true, value: Object.keys(targetRecord['projects']).length }
        }
        if (isDictLike(targetRecord)) return { matched: true, value: Object.keys(targetRecord).length }
    }

    if (typeof prop === 'string' && DIGITS_RE.test(prop)) {
        const idx = parseInt(prop, 10)
        if ('project' in targetRecord && isObject(targetRecord['project']) && idx === 0) {
            return { matched: true, value: maybeWrapProxyValue(targetRecord['project']) }
        }
        const primaryArr = getMemoPrimaryArray(targetRecord, memo)
        if (primaryArr !== undefined) {
            return { matched: true, value: maybeWrapProxyValue(primaryArr[idx]) }
        }
        const projItems = getMemoProjectsDictItems(targetRecord, memo)
        if (projItems !== undefined) {
            return { matched: true, value: maybeWrapProxyValue(projItems[idx]) }
        }
        const dictItems = getMemoDictItems(targetRecord, memo)
        if (dictItems !== undefined) {
            return { matched: true, value: maybeWrapProxyValue(dictItems[idx]) }
        }
    }
    return { matched: false }
}

function resolveForwardableArray(
    targetRecord: Record<string, unknown>,
    memo: ResultProxyMemo
): unknown[] | undefined {
    const primaryArr = getMemoPrimaryArray(targetRecord, memo)
    if (primaryArr !== undefined) return primaryArr
    if ('project' in targetRecord && isObject(targetRecord['project'])) {
        return [targetRecord['project']]
    }
    const projItems = getMemoProjectsDictItems(targetRecord, memo)
    if (projItems !== undefined) return projItems
    const dictItems = getMemoDictItems(targetRecord, memo)
    if (dictItems !== undefined) return dictItems
    return undefined
}

function resolveArrayMethodForwarding(
    targetRecord: Record<string, unknown>,
    prop: string | symbol,
    memo: ResultProxyMemo
): ArrayForwardMatch {
    if (
        prop === 'sort' ||
        prop === 'reverse' ||
        (typeof prop === 'string' && SUCCESS_ARRAY_METHODS.has(prop))
    ) {
        const arr = resolveForwardableArray(targetRecord, memo)
        if (arr !== undefined) {
            const cached = memo.boundMethods?.get(prop)
            if (cached !== undefined) return { matched: true, value: cached }
            if (prop === 'sort' || prop === 'reverse') {
                const orderFn = createNonMutatingOrderMethod(arr, prop)
                memo.boundMethods ??= new Map()
                memo.boundMethods.set(prop, orderFn)
                return { matched: true, value: orderFn }
            }
            const bound = bindArrayMethod(arr, prop, unwrapResultProxy)
            if (bound !== undefined) {
                memo.boundMethods ??= new Map()
                memo.boundMethods.set(prop, bound)
                return { matched: true, value: bound }
            }
        }
        const keys = Object.keys(targetRecord).join(', ') || 'none'
        throw new TypeError(
            `🛠️ AUTONOMOUS HEALING: CodeMode Non-Array Proxy Error: Attempted to call Array method '${prop}' on an Object. The returned result is not an Array, and no array properties could be automatically resolved. Check the available keys and access the correct array property. Keys available: ${keys}`
        )
    }

    if (typeof prop === 'string' && MUTATOR_ARRAY_METHODS.has(prop)) {
        return {
            matched: true,
            value: () => {
                throw new TypeError(
                    `🛠️ AUTONOMOUS HEALING: [VALIDATION_ERROR] CodeMode Proxy Error: Array mutator method '${prop}' is not allowed on API results. Modifying local arrays does not update the server state. You MUST use the appropriate API tool (e.g., mj.core.updateEntry, mj.admin.batchUpdateEntries) to persist changes.`
                )
            },
        }
    }
    return { matched: false }
}

function resolveArrayForwarding(
    targetRecord: Record<string, unknown>,
    prop: string | symbol,
    memo: ResultProxyMemo
): ArrayForwardMatch {
    const iterOrList = resolveIteratorOrListAlias(targetRecord, prop, memo)
    if (iterOrList.matched) return iterOrList
    const lenOrIdx = resolveLengthOrIndexAccess(targetRecord, prop, memo)
    if (lenOrIdx.matched) return lenOrIdx
    return resolveArrayMethodForwarding(targetRecord, prop, memo)
}

function isInternalSlotBuiltin(val: unknown): boolean {
    if (typeof val !== 'object' || val === null) return false
    const proto: unknown = Object.getPrototypeOf(val)
    if (proto === Object.prototype || proto === Array.prototype || proto === null) return false
    return (
        val instanceof Date ||
        val instanceof RegExp ||
        val instanceof Map ||
        val instanceof Set ||
        val instanceof URL ||
        val instanceof Error ||
        val instanceof ArrayBuffer ||
        ArrayBuffer.isView(val)
    )
}

function resolveWrappedObjectProp(
    target: object,
    prop: string | symbol,
    receiver: unknown,
    memo: ResultProxyMemo
): unknown {
    if (prop in target) {
        const val: unknown = Reflect.get(target, prop)
        return val !== null && typeof val === 'object' && !isInternalSlotBuiltin(val)
            ? wrapResult(val)
            : val
    }
    if (!isObject(target)) return undefined

    const paginationOrStats = resolvePaginationAndStatsProp(
        target,
        prop,
        receiver,
        findPrimaryArrayKey
    )
    if (paginationOrStats.matched) return paginationOrStats.value

    const aliasProp = resolveWrappedAliasProp(target, prop, wrapResult, memo)
    if (aliasProp.matched) return aliasProp.value

    if (prop === 'result') return receiver

    const arrayForwarded = resolveArrayForwarding(target, prop, memo)
    return arrayForwarded.matched ? arrayForwarded.value : undefined
}

const WRAPPED_RESULT_CACHE = new WeakMap<object, unknown>()
const RAW_TARGET_BY_PROXY = new WeakMap<object, object>()

function cacheProxyPair(target: object, proxy: object): object {
    WRAPPED_RESULT_CACHE.set(target, proxy)
    RAW_TARGET_BY_PROXY.set(proxy, target)
    return proxy
}

/** Unwrap a result Proxy created by `wrapResult` back to its plain target object. */
export function unwrapResultProxy(val: unknown): unknown {
    if (typeof val === 'object' && val !== null) {
        return RAW_TARGET_BY_PROXY.get(val) ?? val
    }
    return val
}

function cloneNonExtensibleTarget(result: object): object {
    if (Array.isArray(result)) {
        const arr: unknown[] = result
        return [...arr]
    }
    return { ...result }
}

/**
 * Wrap an API result with smart proxy behavior for improved DX.
 */
export function wrapResult(result: unknown): unknown {
    if (
        result === null ||
        result === undefined ||
        typeof result !== 'object' ||
        isInternalSlotBuiltin(result)
    ) {
        return result
    }
    if (RAW_TARGET_BY_PROXY.has(result)) {
        return result
    }
    const cached = WRAPPED_RESULT_CACHE.get(result)
    if (cached !== undefined) {
        return cached
    }

    // [INVARIANT] Shallow-clone frozen/sealed targets so ES Proxy `get` invariants do not throw TypeError on wrapped nested objects;
    // RAW_TARGET_BY_PROXY still maps back to the original `result`.
    const targetObj: object = !Object.isExtensible(result)
        ? cloneNonExtensibleTarget(result)
        : result

    if ('success' in targetObj && Reflect.get(targetObj, 'success') === false) {
        return cacheProxyPair(result, createFailedResultProxy(targetObj))
    }

    if (Array.isArray(targetObj)) {
        return cacheProxyPair(result, createArrayResultProxy(targetObj))
    }

    const memo: ResultProxyMemo = {}
    return cacheProxyPair(
        result,
        new Proxy(targetObj, {
            ownKeys: (target) => Reflect.ownKeys(target),
            getOwnPropertyDescriptor: (target, prop) => Reflect.getOwnPropertyDescriptor(target, prop),
            ...IMMUTABLE_PROXY_TRAPS,
            get: (target, prop, receiver): unknown => resolveWrappedObjectProp(target, prop, receiver, memo),
        })
    )
}
