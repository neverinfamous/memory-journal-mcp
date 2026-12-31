/**
 * Worker `shimMj` Domain Builders — specialized sub-proxies and interceptors
 * (`adapters`, `entries`, `projects`, `db`, `system`, `search`, `append`, etc.)
 * used by `createShimMjProxy`.
 */

import { createNullProtoRecord } from '../../utils/type-guards.js'
import { parsePositiveProjectNumber } from '../../utils/safe-positive-int.js'
import { classifyUseTestDbKey } from '../../utils/use-test-db-key.js'
import { wrapResult } from '../worker-result-proxy.js'
import { wrapPromise } from '../proxy-helpers.js'
import { FORBIDDEN_PROXY_KEYS, SAFE_FN_PROPS } from '../proxy-namespaces.js'
import { IMMUTABLE_PROXY_TRAPS, isCallable } from './result-proxy-aliases.js'
import { createCallableShim } from './namespace-shims.js'
export {
    createAdaptersShim,
    createShimReadResourceHandler,
    createDbDomainProxy,
    createSystemDatabaseDomainProxy,
} from './mj-shim-db-domains.js'

function getGroupProp(target: Record<string, unknown>, group: string, prop: string): unknown {
    const g = target[group]
    return (typeof g === 'object' && g !== null) || typeof g === 'function'
        ? (Reflect.get(g, prop) as unknown)
        : undefined
}

const ENTRY_SEARCH_ALIASES = new Set([
    'find', 'query', 'queryEntries', 'query_entries', 'findEntries', 'find_entries', 'findByQuery',
])
const ENTRY_CREATE_ALIASES = new Set([
    'insert', 'append', 'newEntry', 'addEntry', 'add_entry', 'insertNew', 'write', 'save',
])
const ENTRY_GET_ALIASES = new Set([
    'fetch', 'read', 'getEntry', 'get_entry', 'fetchById', 'findById', 'getById',
])
const ENTRY_UPDATE_ALIASES = new Set([
    'edit', 'patch', 'modify', 'patchEntry', 'editEntry',
])
const ENTRY_DELETE_ALIASES = new Set([
    'remove', 'removeEntry', 'removeItem', 'deleteItem',
])
const ENTRY_LIST_ALIASES = new Set([
    'recent', 'all', 'getAll', 'listAll', 'fetchEntries',
])

export function createEntriesDomainProxy(target: Record<string, unknown>): unknown {
    const listFunc = getGroupProp(target, 'core', 'get_recent_entries') ?? getGroupProp(target, 'core', 'getRecentEntries')
    if (!isCallable(listFunc)) return undefined

    const callableEntries = function (this: unknown, ...args: unknown[]): unknown {
        return listFunc.apply(this, args)
    }

    const createFn = getGroupProp(target, 'core', 'create_entry') ?? getGroupProp(target, 'core', 'createEntry')
    const getFn = getGroupProp(target, 'core', 'get_entry_by_id') ?? getGroupProp(target, 'core', 'getEntryById')
    const updateFn =
        getGroupProp(target, 'admin', 'update_entry') ??
        getGroupProp(target, 'admin', 'updateEntry') ??
        getGroupProp(target, 'core', 'update_entry') ??
        getGroupProp(target, 'core', 'updateEntry')
    const deleteFn =
        getGroupProp(target, 'admin', 'delete_entry') ??
        getGroupProp(target, 'admin', 'deleteEntry') ??
        getGroupProp(target, 'core', 'delete_entry') ??
        getGroupProp(target, 'core', 'deleteEntry')
    const searchFn =
        getGroupProp(target, 'search', 'search_entries') ??
        getGroupProp(target, 'search', 'searchEntries') ??
        getGroupProp(target, 'core', 'search_entries') ??
        getGroupProp(target, 'core', 'searchEntries')

    Object.assign(callableEntries, {
        create: createFn, createEntry: createFn, create_entry: createFn, add: createFn, push: createFn,
        get: getFn, getEntryById: getFn, get_entry_by_id: getFn,
        update: updateFn, updateEntry: updateFn, update_entry: updateFn,
        delete: deleteFn, deleteEntry: deleteFn, delete_entry: deleteFn,
        search: searchFn, searchEntries: searchFn, search_entries: searchFn,
        list: listFunc, listEntries: listFunc, list_entries: listFunc,
        getRecent: listFunc, getRecentEntries: listFunc, get_recent_entries: listFunc,
    })

    return new Proxy(callableEntries, {
        get(targetFn, p, receiver): unknown {
            if (typeof p === 'symbol' || p === 'then' || FORBIDDEN_PROXY_KEYS.has(p)) return undefined
            if (Object.hasOwn(targetFn, p) || SAFE_FN_PROPS.has(p)) {
                return Reflect.get(targetFn, p, receiver) as unknown
            }
            // [INVARIANT] Exact aliases are checked before the fuzzy group-namespace fallback.
            if (ENTRY_SEARCH_ALIASES.has(p) && typeof searchFn === 'function') return searchFn
            if (ENTRY_CREATE_ALIASES.has(p) && typeof createFn === 'function') return createFn
            if (ENTRY_GET_ALIASES.has(p) && typeof getFn === 'function') return getFn
            if (ENTRY_UPDATE_ALIASES.has(p) && typeof updateFn === 'function') return updateFn
            if (ENTRY_DELETE_ALIASES.has(p) && typeof deleteFn === 'function') return deleteFn
            if (ENTRY_LIST_ALIASES.has(p)) return listFunc
            if (p === 'listDeletedEntries' || p === 'list_deleted_entries') {
                const listDeleted =
                    getGroupProp(target, 'search', 'list_deleted_entries') ??
                    getGroupProp(target, 'search', 'listDeletedEntries')
                if (typeof listDeleted === 'function') return listDeleted
                return () =>
                    Promise.resolve({
                        success: false,
                        error: 'listDeletedEntries is not available',
                        code: 'VALIDATION_ERROR',
                        category: 'validation',
                        recoverable: false,
                    })
            }
            const methodOnCore = getGroupProp(target, 'core', p) ?? getGroupProp(target, 'search', p) ?? getGroupProp(target, 'admin', p)
            if (typeof methodOnCore === 'function') return methodOnCore
            return undefined
        },
        ...IMMUTABLE_PROXY_TRAPS,
    })
}

export function createGetReadFindInterceptor(
    target: Record<string, unknown>,
    shimMj: Record<string, unknown>
): (...args: unknown[]) => unknown {
    const getFn = getGroupProp(target, 'core', 'get_entry_by_id') ?? getGroupProp(target, 'core', 'getEntryById')
    const searchFn = getGroupProp(target, 'search', 'search_entries') ?? getGroupProp(target, 'search', 'searchEntries')
    return (...args: unknown[]): unknown => {
        const [arg, ...rest] = args
        if (arg === undefined) return Promise.resolve(shimMj)
        if (typeof arg === 'number' || typeof arg === 'string') {
            const extraOpts = rest.length === 1 ? readAppendMetadata(rest[0]) : undefined
            const parsedId = parsePositiveProjectNumber(arg)
            if (parsedId !== undefined) {
                const payload = extraOpts !== undefined ? { ...extraOpts, entry_id: parsedId } : { entry_id: parsedId }
                return isCallable(getFn)
                    ? extraOpts !== undefined
                        ? getFn(payload)
                        : getFn(payload, ...rest)
                    : undefined
            }
            if (typeof arg === 'string') {
                const payload = extraOpts !== undefined ? { ...extraOpts, query: arg } : { query: arg }
                return isCallable(searchFn)
                    ? extraOpts !== undefined
                        ? searchFn(payload)
                        : searchFn(payload, ...rest)
                    : Promise.resolve({
                          success: false,
                          code: 'VALIDATION_ERROR',
                          category: 'validation',
                          recoverable: false,
                          error: 'Search function unavailable',
                      })
            }
        }
        if (arg !== null && typeof arg === 'object') {
            if (Reflect.get(arg, 'entry_id') !== undefined || Reflect.get(arg, 'id') !== undefined) {
                return isCallable(getFn) ? getFn(...args) : undefined
            }
            if (['query', 'tags', 'search', 'text', 'q'].some((k) => Reflect.get(arg, k) !== undefined)) {
                return isCallable(searchFn) ? searchFn(...args) : undefined
            }
        }
        return isCallable(getFn) ? getFn(...args) : undefined
    }
}

const disabledProjectTool = (tool: string) => (): Promise<unknown> =>
    wrapPromise(
        Promise.resolve(
            wrapResult({
                success: false,
                error: `Tool '${tool}' is not available in this sandbox.`,
                code: 'TOOL_DISABLED',
                category: 'authorization',
                recoverable: false,
                _healing_note: `🛠️ AUTONOMOUS HEALING: 'mj.projects.${tool}()' requires '${tool}' to be enabled in the active tool filter.`,
            })
        ),
        tool
    )

const PROJECT_LIST_PROPS = new Set([
    'list', 'listProjects', 'list_projects', 'getAll', 'all', 'getProjects', 'get_projects',
])

const DISABLED_PROJECT_PROP_MAP: Record<string, string> = createNullProtoRecord<string>({
    get: 'get_project',
    getProject: 'get_project',
    get_project: 'get_project',
    find: 'get_project',
    register: 'register_project',
    registerProject: 'register_project',
    register_project: 'register_project',
    update: 'update_project',
    updateProject: 'update_project',
    update_project: 'update_project',
    delete: 'delete_project',
    deleteProject: 'delete_project',
    delete_project: 'delete_project',
    remove: 'delete_project',
})

function resolveProjectDomainProp(
    p: string | symbol,
    target: Record<string, unknown>,
    shimMj: Record<string, unknown>,
    projectsFn: () => unknown
): unknown {
    if (typeof p === 'symbol' || p === 'then') return undefined
    const createFn =
        getGroupProp(target, 'core', 'create_entry') ?? getGroupProp(target, 'core', 'createEntry')
    if (p === 'entries') return Object.freeze({ create: createFn, add: createFn })
    const listProjectsFn =
        getGroupProp(target, 'admin', 'listProjects') ??
        getGroupProp(target, 'admin', 'list_projects') ??
        getGroupProp(target, 'core', 'listProjects') ??
        getGroupProp(target, 'core', 'list_projects')
    if (PROJECT_LIST_PROPS.has(p)) {
        return typeof listProjectsFn === 'function' ? listProjectsFn : projectsFn
    }
    const insightsFn =
        getGroupProp(target, 'analytics', 'get_cross_project_insights') ??
        getGroupProp(target, 'analytics', 'getCrossProjectInsights')
    if (p === 'insights' && typeof insightsFn === 'function') {
        return insightsFn
    }
    const baseProjectsProxy = target['projects']
    if (
        typeof baseProjectsProxy === 'function' ||
        (typeof baseProjectsProxy === 'object' && baseProjectsProxy !== null)
    ) {
        return Reflect.get(baseProjectsProxy, p) as unknown
    }
    const disabledName = DISABLED_PROJECT_PROP_MAP[p]
    return disabledName !== undefined ? disabledProjectTool(disabledName) : createCallableShim(shimMj)
}

export function createShimProjectsDomain(
    target: Record<string, unknown>,
    shimMj: Record<string, unknown>
): object {
    const projectsFn = function (this: unknown, ...args: unknown[]): unknown {
        const baseProjectsProxy = target['projects']
        if (isCallable(baseProjectsProxy)) {
            return baseProjectsProxy.apply(this, args)
        }
        const listProjectsFn =
            getGroupProp(target, 'admin', 'listProjects') ??
            getGroupProp(target, 'admin', 'list_projects') ??
            getGroupProp(target, 'core', 'listProjects') ??
            getGroupProp(target, 'core', 'list_projects')
        if (isCallable(listProjectsFn)) {
            return listProjectsFn.apply(this, args)
        }
        return disabledProjectTool('list_projects')()
    }

    return new Proxy(projectsFn, {
        apply(_t, thisArg, args: unknown[]): unknown {
            return projectsFn.apply(thisArg, args)
        },
        get(_t, p): unknown {
            return resolveProjectDomainProp(p, target, shimMj, projectsFn)
        },
        ...IMMUTABLE_PROXY_TRAPS,
    })
}

export function createSearchDomainProxy(target: Record<string, unknown>): unknown {
    const searchGroup = target['search']
    if ((typeof searchGroup !== 'object' || searchGroup === null) && typeof searchGroup !== 'function') {
        return undefined
    }
    const searchFunc = (Reflect.get(searchGroup, 'search_entries') as unknown) ?? (Reflect.get(searchGroup, 'searchEntries') as unknown)
    if (isCallable(searchFunc)) {
        // [INVARIANT] Arrow wrapper omits a non-configurable own `prototype` property so `has`/`ownKeys`/`getOwnPropertyDescriptor` can block `FORBIDDEN_PROXY_KEYS`.
        const callableSearch = (...args: unknown[]): unknown => searchFunc(...args)
        Object.assign(callableSearch, {
            search: searchFunc,
            query: searchFunc,
            queryEntries: searchFunc,
            query_entries: searchFunc,
            searchEntries: searchFunc,
            search_entries: searchFunc,
            find: searchFunc,
            findEntries: searchFunc,
            find_entries: searchFunc,
        })
        return new Proxy(callableSearch, {
            has: (targetFn, p): boolean => {
                if (typeof p === 'string' && FORBIDDEN_PROXY_KEYS.has(p)) return false
                return p in targetFn || p in searchGroup
            },
            ownKeys: (targetFn) =>
                Array.from(
                    new Set<string | symbol>([
                        ...Reflect.ownKeys(targetFn),
                        ...Reflect.ownKeys(searchGroup),
                    ])
                ).filter((k) => typeof k !== 'string' || !FORBIDDEN_PROXY_KEYS.has(k)),
            getOwnPropertyDescriptor(targetFn, p): PropertyDescriptor | undefined {
                if (typeof p === 'string' && FORBIDDEN_PROXY_KEYS.has(p)) return undefined
                const ownDesc = Reflect.getOwnPropertyDescriptor(targetFn, p)
                if (ownDesc !== undefined) return ownDesc
                const groupDesc = Reflect.getOwnPropertyDescriptor(searchGroup, p)
                return groupDesc !== undefined ? { ...groupDesc, configurable: true } : undefined
            },
            get(targetFn, p, receiver): unknown {
                if (typeof p === 'symbol' || p === 'then' || FORBIDDEN_PROXY_KEYS.has(p)) return undefined
                if (Object.hasOwn(targetFn, p) || SAFE_FN_PROPS.has(p)) {
                    return Reflect.get(targetFn, p, receiver) as unknown
                }
                return Reflect.get(searchGroup, p, receiver) as unknown
            },
            isExtensible: () => true,
            preventExtensions: () => false,
            set: () => false,
            defineProperty: () => false,
            deleteProperty: () => false,
            setPrototypeOf: () => false,
        })
    }
    return searchGroup
}

function readAppendMetadata(value: unknown): Record<string, unknown> | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    const record = createNullProtoRecord()
    for (const [key, entry] of Object.entries(value)) {
        if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') record[key] = entry
    }
    return record
}

const APPEND_META_FIELDS = [
    'entry_type',
    'entryType',
    'title',
    'session_id',
    'sessionId',
    'significance_type',
    'significanceType',
    'impact_score',
    'impactScore',
    'trust_score',
    'trustScore',
    'validation_status',
    'validationStatus',
    'auto_context',
    'autoContext',
    'is_personal',
    'isPersonal',
    'project_id', 'projectId', 'project', 'projectNumber',
    'project_name', 'projectName',
    'anchors',
    'relationships',
    'use_test_db',
    'useTestDb',
    'workspace',
    'workspaceId',
    'repo',
    'repo_name',
    'repoName',
    'repository',
    'share_with_team',
    'shareWithTeam',
    'auto_link',
    'autoLink',
    'auto_index', 'autoIndex',
] as const

function firstNonBlankString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
    for (const key of keys) {
        const val = record[key]
        if (typeof val === 'string' && val.trim() !== '') return val
    }
    return undefined
}

function firstValidProjectNumber(record: Record<string, unknown>): number | string | undefined {
    for (const key of ['project_number', 'projectNumber', 'project_id', 'projectId', 'project']) {
        const val = record[key]
        if (typeof val === 'number' && !Number.isNaN(val)) return val
        if (typeof val === 'string' && val.trim() !== '') return val
    }
    return undefined
}

// [INVARIANT] Preserve non-boolean or conflicting values on the alternate key (`useTestDb`/`use_test_db`) so downstream validation fails closed.
function mergeUseTestDbKey(target: Record<string, unknown>, val: unknown): void {
    const existingKey = Object.keys(target).find(
        (k) => classifyUseTestDbKey(k) === 'match' && target[k] !== undefined
    )
    if (existingKey === undefined) {
        target['use_test_db'] = val
    } else if (typeof val !== 'boolean' || target[existingKey] !== val) {
        target[existingKey === 'use_test_db' ? 'useTestDb' : 'use_test_db'] = val
    }
}

function mergeAppendMetadata(
    first: Record<string, unknown>,
    second: Record<string, unknown>
): Record<string, unknown> {
    const merged: Record<string, unknown> = { ...first }
    for (const [key, val] of Object.entries(second)) {
        if (val === undefined) continue
        if (classifyUseTestDbKey(key) === 'match') {
            mergeUseTestDbKey(merged, val)
            continue
        }
        merged[key] = val
    }
    return merged
}

export function createAppendInterceptor(
    target: Record<string, unknown>
): ((arg1: unknown, arg2?: unknown, arg3?: unknown) => unknown) | undefined {
    const createEntry = getGroupProp(target, 'core', 'createEntry')
    if (!isCallable(createEntry)) return undefined
    return (arg1: unknown, arg2?: unknown, arg3?: unknown): unknown => {
        const firstMeta = readAppendMetadata(arg1)
        if (firstMeta !== undefined) {
            const secondMeta = arg3 === undefined ? readAppendMetadata(arg2) : undefined
            return createEntry(secondMeta !== undefined ? mergeAppendMetadata(firstMeta, secondMeta) : arg1)
        }
        if (typeof arg1 === 'string' && arg2 === undefined && arg3 === undefined) return createEntry(arg1)
        if (typeof arg1 === 'string' && arg3 === undefined) {
            const twoArgMeta = readAppendMetadata(arg2)
            if (twoArgMeta !== undefined) return createEntry({ ...twoArgMeta, content: arg1 })
        }

        const tags = Array.isArray(arg1) ? arg1 : [typeof arg1 === 'string' ? arg1 : 'test']
        const content = typeof arg2 === 'string' ? arg2 : arg2 !== null && arg2 !== undefined ? JSON.stringify(arg2) : ''
        const metadata = readAppendMetadata(arg3)

        const typeVal = metadata?.['type']
        const type = typeof typeVal === 'string' && typeVal !== '' ? typeVal : 'test_entry'
        const payload: Record<string, unknown> = { type, tags, content }
        if (metadata !== undefined) {
            const wsId = firstNonBlankString(metadata, ['workspace_id', 'workspaceId', 'workspace'])
            if (wsId !== undefined) payload['workspace_id'] = wsId
            const projNum = firstValidProjectNumber(metadata)
            if (projNum !== undefined) payload['project_number'] = projNum
            for (const field of APPEND_META_FIELDS) {
                if (field === 'use_test_db' || field === 'useTestDb') continue
                const val = metadata[field]
                if (val === undefined || payload[field] !== undefined) continue
                if ((field === 'workspace' || field === 'workspaceId' || field === 'project' || field === 'projectNumber') && typeof val === 'string' && val.trim() === '') continue
                payload[field] = val
            }
            for (const [k, val] of Object.entries(metadata)) {
                if (val === undefined) continue
                const testDbKind = classifyUseTestDbKey(k)
                if (testDbKind === 'match') {
                    mergeUseTestDbKey(payload, val)
                } else if (testDbKind === 'overpadded') {
                    payload[k] = val
                }
            }
        }

        return createEntry(payload)
    }
}
