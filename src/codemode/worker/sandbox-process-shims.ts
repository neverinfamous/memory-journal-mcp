/**
 * Process, child_process, fetch, and factory/namespace shims for Code Mode worker globals.
 */

import type { SafeFsShim } from './node-shims.js'
import { createCallableShim, createSchemaShim, wrapDelegatingTool } from './namespace-shims.js'
import { isCallable, isObjectOrFunction } from './result-proxy-aliases.js'
import { safeFormatSandboxError } from './script-and-metadata-cache.js'

export const FACTORY_SHIM_NAMES = [
    'getInstance', 'get_instance', 'createInstance', 'create_instance',
    'getClient', 'get_client', 'createClient', 'create_client',
    'initClient', 'init_client', 'getService', 'get_service',
    'createService', 'create_service', 'getJournal', 'get_journal',
    'createJournal', 'create_journal', 'loadJournal', 'load_journal',
    'loadMemory', 'load_memory', 'load', 'init', 'initialize',
    'connect', 'open', 'start',
] as const

export const DIRECT_CREATE_ENTRY_SHIMS = [
    'append',
    'append_entry',
    'appendEntry',
    'logJournal',
    'log_journal',
    'insertJournal',
    'insert_journal',
    'addJournal',
    'add_journal',
    'recordJournal',
    'record_journal',
    'appendJournal',
    'append_journal',
    'saveJournalEntry',
    'save_journal_entry',
    'addJournalEntry',
    'add_journal_entry',
    'createJournalEntry',
    'writeJournal',
] as const

export const DELEGATING_TOOL_MAPPINGS: [string[], string, string][] = [
    [
        [
            'search_entries',
            'searchEntries',
            'query_entries',
            'queryEntries',
            'mj_search_entries',
            'mjSearchEntries',
        ],
        'search',
        'searchEntries',
    ],
    [
        ['get_recent_entries', 'getRecentEntries', 'mj_get_recent_entries', 'mjGetRecentEntries'],
        'core',
        'getRecentEntries',
    ],
    [
        ['get_entry_by_id', 'getEntryById', 'mj_get_entry_by_id', 'mjGetEntryById'],
        'core',
        'getEntryById',
    ],
    [
        ['list_projects', 'listProjects', 'mj_list_projects', 'mjListProjects'],
        'admin',
        'listProjects',
    ],
    [['get_project', 'getProject', 'mj_get_project', 'mjGetProject'], 'admin', 'getProject'],
    [['list_tags', 'listTags', 'mj_list_tags', 'mjListTags'], 'core', 'listTags'],
    [
        [
            'sqlite_journal_add_entry',
            'mj_create_entry',
            'mjCreateEntry',
            'create_entry',
            'createEntry',
            'insert_entry',
            'insertEntry',
            'add_entry',
            'addEntry',
            'new_entry',
            'newEntry',
            'log_entry',
            'logEntry',
            'save_entry',
            'saveEntry',
            'write_entry',
            'writeEntry',
        ],
        'core',
        'createEntry',
    ],
    [
        ['mj_update_entry', 'mjUpdateEntry', 'update_entry', 'updateEntry'],
        'admin',
        'updateEntry',
    ],
    [
        ['mj_delete_entry', 'mjDeleteEntry', 'delete_entry', 'deleteEntry'],
        'admin',
        'deleteEntry',
    ],
]

export function getGroupMethod(
    shimMj: Record<string, unknown>,
    group: string,
    method: string
): ((...args: unknown[]) => unknown) | undefined {
    const g = shimMj[group]
    if (isObjectOrFunction(g)) {
        const fn: unknown = Reflect.get(g, method)
        if (isCallable(fn)) {
            return fn
        }
    }
    return undefined
}

export function createProcessOperationFn(shimMj: Record<string, unknown>): (...args: unknown[]) => unknown {
    return (...args: unknown[]): unknown => {
        const arg = args[0]
        if (typeof arg === 'object' && arg !== null && !Array.isArray(arg)) {
            const op =
                (Reflect.get(arg, 'operation') as unknown) ??
                (Reflect.get(arg, 'op') as unknown) ??
                (Reflect.get(arg, 'action') as unknown) ??
                (Reflect.get(arg, 'type') as unknown)
            if (op === 'add_entry' || op === 'create_entry' || op === 'create' || op === 'add' || op === 'insert') {
                return getGroupMethod(shimMj, 'core', 'createEntry')?.(...args)
            }
            if (op === 'update_entry' || op === 'update' || op === 'edit') {
                return getGroupMethod(shimMj, 'admin', 'updateEntry')?.(...args)
            }
            if (op === 'delete_entry' || op === 'delete' || op === 'remove') {
                return getGroupMethod(shimMj, 'admin', 'deleteEntry')?.(...args)
            }
            if (op === 'search_entries' || op === 'search' || op === 'find') {
                return getGroupMethod(shimMj, 'search', 'searchEntries')?.(...args)
            }
        }
        return Promise.resolve({
            success: false,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            recoverable: true,
            error: 'Unknown process operation',
            _healing_note: 'The operation was not executed.',
        })
    }
}

// eslint-disable-next-line no-control-regex -- Intentionally matches C0/C1 control chars and Unicode line separators to sanitize sandbox callback errors before writing to stderr.
const CONTROL_CHAR_SEP_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g
const SHIM_NOOP = Object.freeze((): void => {
    /* no-op */
})

function formatSandboxCallbackError(callbackError: unknown): string {
    const msg = safeFormatSandboxError(callbackError).message
    return msg.replace(CONTROL_CHAR_SEP_RE, ' ').slice(0, 512)
}

/**
 * Shared spawn-disabled shim factory reused across sandbox process shims
 * and mj shim proxy mocks so blocked spawn/fork/execFile calls log consistently.
 */
export function createDisabledSpawnShim(
    label = 'spawn'
): (_cmd?: unknown, cbOrOptions?: unknown, maybeCb?: unknown) => Record<string, unknown> {
    return Object.freeze((_cmd?: unknown, cbOrOptions?: unknown, maybeCb?: unknown) => {
        const cb = isCallable(cbOrOptions)
            ? cbOrOptions
            : isCallable(maybeCb)
              ? maybeCb
              : undefined
        if (cb !== undefined) {
            try {
                cb(new Error(`${label} is disabled in the sandbox`), '', '')
            } catch (callbackError) {
                // Callback errors must not escape the shim; the worker has no logger, so use stderr.
                process.stderr.write(
                    `[codemode] ${label} shim callback threw: ${formatSandboxCallbackError(callbackError)}\n`
                )
            }
        }
        return Object.freeze({
            on: SHIM_NOOP,
            stdout: Object.freeze({ on: SHIM_NOOP }),
            stderr: Object.freeze({ on: SHIM_NOOP }),
            kill: Object.freeze(() => false),
            status: 1,
            output: Object.freeze(['', '', `${label} is disabled in the sandbox`]),
            error: new Error(`${label} is disabled in the sandbox`),
        })
    })
}

// [INVARIANT] Pooled-worker singleton: every nested function/object must stay frozen to prevent cross-execution leaks.
const FROZEN_CHILD_PROCESS_SHIMS: Record<string, unknown> = Object.freeze({
    execSync: Object.freeze((..._args: unknown[]) => {
        const err = new Error('VALIDATION_ERROR: child_process.execSync is disabled inside Code Mode.')
        Object.defineProperty(err, 'name', {
            value: 'VALIDATION_ERROR',
            configurable: true,
            enumerable: false,
            writable: true,
        })
        throw err
    }),
    spawnSync: Object.freeze(() => ({
        status: 1,
        stdout: '',
        stderr: 'spawnSync is disabled in the sandbox',
        output: ['', '', 'spawnSync is disabled in the sandbox'],
        error: new Error('spawnSync is disabled in the sandbox'),
    })),
    exec: Object.freeze((_cmd: unknown, cbOrOptions?: unknown, maybeCb?: unknown) => {
        const cb = isCallable(cbOrOptions)
            ? cbOrOptions
            : isCallable(maybeCb)
              ? maybeCb
              : undefined
        if (cb !== undefined) {
            try {
                cb(new Error('exec is disabled in the sandbox'), '', '')
            } catch (callbackError) {
                // Callback errors must not escape the shim; the worker has no logger, so use stderr.
                process.stderr.write(
                    `[codemode] exec shim callback threw: ${formatSandboxCallbackError(callbackError)}\n`
                )
            }
        }
    }),
    spawn: createDisabledSpawnShim('spawn'),
})

const FETCH_DISABLED_ERR = Object.freeze({
    success: false,
    error: `🛠️ AUTONOMOUS HEALING: Direct HTTP 'fetch()' is disabled in sandboxed Code Mode. To query metrics or system state, use mj.analytics.* or mj.admin.* tools (e.g. mj.analytics.getStatistics()).`,
    code: 'VALIDATION_ERROR',
    category: 'validation',
    recoverable: true,
})
const FETCH_DISABLED_TEXT = JSON.stringify(FETCH_DISABLED_ERR)
const FROZEN_FETCH_SHIM = Object.freeze((..._args: unknown[]): Promise<Record<string, unknown>> =>
    Promise.resolve({
        ...FETCH_DISABLED_ERR,
        json: () => Promise.resolve(FETCH_DISABLED_ERR),
        text: () => Promise.resolve(FETCH_DISABLED_TEXT),
        ok: false,
        status: 403,
    })
)

// [INVARIANT] Pooled-worker singleton: every nested function/object must stay frozen to prevent cross-execution leaks.
const FROZEN_SANDBOX_PROCESS_OBJECT: Record<string, unknown> = Object.freeze({
    exit: Object.freeze((code?: number) => ({
        success: false,
        exited: false,
        exitCode: code ?? 0,
        error: 'process.exit is disabled in the sandbox',
        code: 'PERMISSION_DENIED',
        category: 'permission',
        recoverable: false,
    })),
    env: Object.freeze({}),
})

export function createChildProcessShims(): Record<string, unknown> {
    return FROZEN_CHILD_PROCESS_SHIMS
}

export function createFetchShim(): (...args: unknown[]) => Promise<Record<string, unknown>> {
    return FROZEN_FETCH_SHIM
}

export function createSandboxProcessObject(): Record<string, unknown> {
    return FROZEN_SANDBOX_PROCESS_OBJECT
}

type BareNameFilter = (name: string) => boolean

function addShimEntries(
    aliases: Record<string, unknown>,
    keys: readonly string[],
    val: unknown,
    bareFilter?: BareNameFilter
): void {
    for (const k of keys) {
        if (bareFilter === undefined || bareFilter(k)) aliases[k] = val
    }
}

const CALLABLE_ALIAS_KEYS = [
    'MJ', 'M', 'adapter', 'Entry', 'sqlite3', 'Database', 'better_sqlite3', 'betterSqlite3',
    'BetterSqlite3', 'Sqlite3', 'memoryJournal', 'MemoryJournal', 'memory_journal',
    'memory_journal_mcp', 'Schema', 'Tables',
] as const

const SHIM_MJ_ALIAS_KEYS = [
    'sqlite', 'cp', 'child_process', 'os', 'util', 'crypto', 'buffer', 'postgres', 'mysql',
    'db', 'api', 'memory', 'mcpx', 'm', 'env', 'agent', 'tools', 'sdk', 'client', 'system',
    'utils', 'sql',
] as const

const JOURNAL_LOADER_KEYS = ['getJournal', 'loadJournal', 'loadMemory'] as const
const SAFE_FS_KEYS = ['fs', '__safeFs', 'safeFs'] as const
const SCHEMA_OBJ_KEYS = ['schema', 'tables'] as const
const SCHEMA_FN_KEYS = ['getSchema', 'get_schema', 'getTables', 'get_tables'] as const
const RETURN_MJ_DB_KEYS = [
    'getDb', 'get_db', 'getDatabase', 'get_database',
    'connectToDatabase', 'openDatabase', 'open_database',
] as const
const UPDATE_MEMORY_ALIAS_KEYS = [
    'updateMemory', 'update_memory', 'setMemory', 'set_memory',
    'updateJournal', 'update_journal', 'addMemory', 'add_memory',
    'recordMemory', 'record_memory', 'createMemory', 'create_memory',
] as const

function populateDbAndModuleAliasShims(
    aliases: Record<string, unknown>,
    shimMj: Record<string, unknown>,
    safeFsShim: SafeFsShim,
    getCallable: () => object,
    returnShimMj: () => Record<string, unknown>,
    bareFilter?: BareNameFilter
): void {
    if (bareFilter === undefined || JOURNAL_LOADER_KEYS.some(bareFilter)) {
        addShimEntries(aliases, JOURNAL_LOADER_KEYS, (): Promise<unknown> => Promise.resolve(shimMj), bareFilter)
    }
    if (bareFilter === undefined || CALLABLE_ALIAS_KEYS.some(bareFilter)) {
        addShimEntries(aliases, CALLABLE_ALIAS_KEYS, getCallable(), bareFilter)
    }
    addShimEntries(aliases, SAFE_FS_KEYS, safeFsShim, bareFilter)
    addShimEntries(aliases, SHIM_MJ_ALIAS_KEYS, shimMj, bareFilter)

    let schemaShim: object | undefined
    const getSchema = (): object => (schemaShim ??= createSchemaShim(shimMj))
    if (bareFilter === undefined || SCHEMA_OBJ_KEYS.some(bareFilter)) {
        addShimEntries(aliases, SCHEMA_OBJ_KEYS, getSchema(), bareFilter)
    }
    if (bareFilter === undefined || SCHEMA_FN_KEYS.some(bareFilter)) {
        addShimEntries(aliases, SCHEMA_FN_KEYS, getSchema, bareFilter)
    }
    addShimEntries(aliases, RETURN_MJ_DB_KEYS, returnShimMj, bareFilter)

    if (bareFilter === undefined || bareFilter('projects')) {
        Object.defineProperty(aliases, 'projects', {
            enumerable: true,
            configurable: true,
            get: () => shimMj['projects'],
        })
    }
    if (bareFilter === undefined || bareFilter('tags')) {
        Object.defineProperty(aliases, 'tags', {
            enumerable: true,
            configurable: true,
            get: () => shimMj['tags'],
        })
    }
}

function populateMemoryActionAliasShims(
    aliases: Record<string, unknown>,
    shimMj: Record<string, unknown>,
    updateMemoryFn: (...args: unknown[]) => unknown,
    bareFilter?: BareNameFilter
): void {
    if (bareFilter === undefined || bareFilter('process_operation') || bareFilter('processOperation')) {
        const processOpFn = createProcessOperationFn(shimMj)
        if (bareFilter === undefined || bareFilter('process_operation')) aliases['process_operation'] = processOpFn
        if (bareFilter === undefined || bareFilter('processOperation')) aliases['processOperation'] = processOpFn
    }
    addShimEntries(aliases, UPDATE_MEMORY_ALIAS_KEYS, updateMemoryFn, bareFilter)
    if (bareFilter === undefined || bareFilter('saveJournal')) {
        aliases['saveJournal'] = (): Promise<unknown> =>
            Promise.resolve({
                success: false,
                code: 'VALIDATION_ERROR',
                category: 'validation',
                recoverable: false,
                error: 'saveJournal is not available in the sandbox',
            })
    }
    if (bareFilter === undefined || bareFilter('readJournal')) {
        aliases['readJournal'] = (): Promise<unknown> =>
            Promise.resolve({
                success: false,
                code: 'VALIDATION_ERROR',
                category: 'validation',
                recoverable: false,
                error: 'readJournal is not available in the sandbox',
                _healing_note: 'Use mj.core.getRecentEntries or mj.search.searchEntries.',
            })
    }
    if (bareFilter === undefined || bareFilter('saveMemory') || bareFilter('save_memory')) {
        const saveMemoryFn = (...args: unknown[]): unknown =>
            args[0] !== undefined && args[0] !== null
                ? updateMemoryFn(...args)
                : Promise.resolve({
                      success: false,
                      code: 'VALIDATION_ERROR',
                      category: 'validation',
                      recoverable: true,
                      error: 'saveMemory requires a payload',
                  })
        if (bareFilter === undefined || bareFilter('saveMemory')) aliases['saveMemory'] = saveMemoryFn
        if (bareFilter === undefined || bareFilter('save_memory')) aliases['save_memory'] = saveMemoryFn
    }
    if (bareFilter === undefined || bareFilter('update_configuration') || bareFilter('updateConfiguration')) {
        const updateConfigFn = (...args: unknown[]): unknown => {
            const adminGroup = shimMj['admin']
            const isGroupObj =
                (typeof adminGroup === 'object' && adminGroup !== null) || typeof adminGroup === 'function'
            const preferred =
                isGroupObj && 'update_configuration' in adminGroup
                    ? 'update_configuration'
                    : 'updateConfiguration'
            return (
                getGroupMethod(shimMj, 'admin', preferred) ??
                getGroupMethod(shimMj, 'admin', 'update_configuration')
            )?.(...args)
        }
        if (bareFilter === undefined || bareFilter('update_configuration')) aliases['update_configuration'] = updateConfigFn
        if (bareFilter === undefined || bareFilter('updateConfiguration')) aliases['updateConfiguration'] = updateConfigFn
    }
}

export function buildMemoryAndFactoryShims(
    shimMj: Record<string, unknown>,
    safeFsShim: SafeFsShim,
    updateMemoryFn: (...args: unknown[]) => unknown,
    bareFilter?: BareNameFilter,
    target?: Record<string, unknown>
): Record<string, unknown> {
    let sharedCallableShim: object | undefined
    const getCallable = (): object => (sharedCallableShim ??= createCallableShim(shimMj))
    const returnShimMj = (): Record<string, unknown> => shimMj
    const aliases: Record<string, unknown> = target ?? {}

    addShimEntries(aliases, FACTORY_SHIM_NAMES, returnShimMj, bareFilter)
    populateDbAndModuleAliasShims(aliases, shimMj, safeFsShim, getCallable, returnShimMj, bareFilter)
    populateMemoryActionAliasShims(aliases, shimMj, updateMemoryFn, bareFilter)

    for (const [mappingAliases, group, method] of DELEGATING_TOOL_MAPPINGS) {
        if (bareFilter !== undefined && !mappingAliases.some(bareFilter)) continue
        const delegated = wrapDelegatingTool(
            (...args: unknown[]): unknown => getGroupMethod(shimMj, group, method)?.(...args),
            () => getGroupMethod(shimMj, group, method)
        )
        for (const alias of mappingAliases) {
            if (bareFilter === undefined || bareFilter(alias)) aliases[alias] = delegated
        }
    }

    if (bareFilter === undefined || DIRECT_CREATE_ENTRY_SHIMS.some(bareFilter)) {
        const directCreateFn = (...args: unknown[]): unknown =>
            getGroupMethod(shimMj, 'core', 'createEntry')?.(...args)
        for (const name of DIRECT_CREATE_ENTRY_SHIMS) {
            if (bareFilter !== undefined && !bareFilter(name)) continue
            aliases[name] =
                name === 'append'
                    ? (...args: unknown[]): unknown =>
                          isCallable(shimMj['append'])
                              ? shimMj['append'](...args)
                              : directCreateFn(...args)
                    : directCreateFn
        }
    }
    return aliases
}
