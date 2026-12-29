/**
 * Sandbox bindings builder for JournalApi.
 */

import { sendProgress, type ProgressContext } from '../../utils/progress-utils.js'
import { getRequestContext } from '../../utils/request-context.js'
import type { GroupApiRecord } from './types.js'
import { JOURNAL_TABLES, getSchemaHelp, listJournalTables } from './schema-help.js'

export interface SandboxBindingsSource {
    readonly core: GroupApiRecord
    readonly search: GroupApiRecord
    readonly analytics: GroupApiRecord
    readonly relationships: GroupApiRecord
    readonly io: GroupApiRecord
    readonly admin: GroupApiRecord
    readonly github: GroupApiRecord
    readonly backup: GroupApiRecord
    readonly team: GroupApiRecord
    readonly git: GroupApiRecord
    readonly memory: GroupApiRecord
    getGroups(): string[]
    getGroupMethods(group: string): string[]
}

const FACTORY_SHIM_NAMES = [
    'getInstance', 'get_instance', 'createInstance', 'create_instance',
    'getClient', 'get_client', 'createClient', 'create_client',
    'initClient', 'init_client', 'getService', 'get_service',
    'createService', 'create_service', 'getJournal', 'get_journal',
    'createJournal', 'create_journal', 'loadJournal', 'load_journal',
    'loadMemory', 'load_memory', 'load', 'init', 'initialize',
    'connect', 'open', 'start',
]

const CREATE_ENTRY_ALIAS_NAMES = [
    'createEntry', 'addEntry', 'append', 'appendEntry', 'append_entry',
    'logJournal', 'log_journal', 'logEntry', 'log_entry',
    'insertJournal', 'insert_journal', 'insertEntry', 'insert_entry',
    'addJournal', 'add_journal', 'saveJournalEntry', 'save_journal_entry',
    'createJournalEntry', 'create_journal_entry', 'sqlite_journal_add_entry',
    'memory_journal_create', 'journal_create', 'create_entry',
]

/** Exact resource-URI match, ignoring only a trailing query string or fragment. */
function isResourceUri(uri: string, base: string): boolean {
    return uri === base || uri.startsWith(base + '?') || uri.startsWith(base + '#')
}

function createHandleReadResource(api: SandboxBindingsSource): (uri?: string) => unknown {
    return (uri?: string): unknown => {
        if (typeof uri === 'string') {
            if (isResourceUri(uri, 'memory://briefing') && typeof api.core['getBriefing'] === 'function') return api.core['getBriefing']()
            if ((isResourceUri(uri, 'memory://agent-id') || isResourceUri(uri, 'memory://config')) && typeof api.core['getConfig'] === 'function') {
                return api.core['getConfig']()
            }
            if (isResourceUri(uri, 'memory://recent') && typeof api.core['getRecentEntries'] === 'function') return api.core['getRecentEntries']()
            if (isResourceUri(uri, 'memory://statistics') && typeof api.analytics['getStatistics'] === 'function') return api.analytics['getStatistics']()
            if (isResourceUri(uri, 'memory://tags') && typeof api.core['listTags'] === 'function') return api.core['listTags']()
            if (isResourceUri(uri, 'memory://insights') && typeof api.analytics['getCrossProjectInsights'] === 'function') {
                return api.analytics['getCrossProjectInsights']()
            }
        }
        const suggestions: Record<string, string> = {
            'memory://recent': 'mj.core.getRecentEntries()',
            'memory://statistics': 'mj.analytics.getStatistics()',
            'memory://tags': 'mj.core.listTags()',
            'memory://significant': 'mj.search.searchEntries({ sort_by: "importance" })',
            'memory://insights': 'mj.analytics.getCrossProjectInsights()',
        }
        let hint = ''
        if (typeof uri === 'string') {
            const match = Object.entries(suggestions).find(([k]) => isResourceUri(uri, k))
            if (match !== undefined) hint = ` Try: ${match[1]}`
        }
        return Promise.reject(
            new Error(
                `Code Mode cannot directly read MCP resources (e.g., memory://briefing) using readResource().${hint} Use the appropriate mj.* tools to query data, or read the resource via standard MCP client requests outside of Code Mode.`
            )
        )
    }
}

function createSchemaCallable(): unknown {
    const usage =
        'Call mj.core.createEntry.schema() for parameter validation details, or mj.analytics.getStatistics() for database statistics.'
    const schemaHelpFn = (): Promise<unknown> => getSchemaHelp(usage)

    return Object.assign(schemaHelpFn, {
        help: schemaHelpFn,
        describe: schemaHelpFn,
        listTables: listJournalTables,
        describeTable: (tableName?: string): Promise<unknown> => {
            const table = typeof tableName === 'string' ? tableName.toLowerCase() : 'memory_journal'
            if (
                table === 'memory_journal' ||
                table === 'entries' ||
                table === 'journal' ||
                table === 'memory'
            ) {
                return schemaHelpFn()
            }
            return Promise.resolve({
                table,
                description: `Table '${table}' in Memory Journal SQLite database (tables: ${JOURNAL_TABLES.join(', ')}).`,
            })
        },
        getSchema: schemaHelpFn,
    })
}

function buildCoreNamespaceAndMethodBindings(
    api: SandboxBindingsSource,
    handleReadResource: (uri?: string) => unknown,
    schemaCallable: unknown
): Record<string, unknown> {
    return {
        core: api.core,
        search: api.search,
        analytics: api.analytics,
        relationships: api.relationships,
        io: api.io,
        export: api.io,
        admin: api.admin,
        github: api.github,
        backup: api.backup,
        team: api.team,
        git: api.git,
        gitApi: api.git,
        memory: api.memory,
        entries: api.core,
        schema: schemaCallable,
        getSchema: schemaCallable,
        get_schema: schemaCallable,

        getRecentEntries: api.core['getRecentEntries'],
        recent: api.core['getRecentEntries'],
        get_recent_entries: api.core['getRecentEntries'],
        searchEntries: api.search['searchEntries'],
        find: api.search['searchEntries'],
        listEntries: api.search['searchEntries'],
        memory_journal_search: api.search['searchEntries'],
        journal_search: api.search['searchEntries'],
        search_entries: api.search['searchEntries'],
        getStatistics: api.analytics['getStatistics'],
        serverInfo: api.analytics['getStatistics'],
        serverHealth: api.analytics['getStatistics'],
        getServerInfo: api.analytics['getStatistics'],
        getServerHealth: api.analytics['getStatistics'],
        listProjects: api.core['listProjects'],
        searchProjects: api.core['listProjects'],
        getProjects: api.core['listProjects'],
        getProject: api.core['getProject'],
        getBriefing: api.core['getBriefing'],
        getConfig: api.core['getConfig'],
        deleteEntry: api.admin['deleteEntry'],
        delete_entry: api.admin['deleteEntry'],
        updateEntry: api.admin['updateEntry'],
        update_entry: api.admin['updateEntry'],
        get_entry_by_id: api.core['getEntryById'],
        listTags: api.core['listTags'],
        markAnchorsStale: api.core['markAnchorsStale'],
        mark_anchors_stale: api.core['markAnchorsStale'],
        semanticSearch: api.search['semanticSearch'],
        linkEntries: api.relationships['linkEntries'],
        link_entries: api.relationships['linkEntries'],
        unlinkEntries: api.relationships['unlinkEntries'],
        unlink_entries: api.relationships['unlinkEntries'],
        mergeTags: api.admin['mergeTags'],
        exportEntries: api.io['exportEntries'],

        readResource: handleReadResource,
        read_resource: handleReadResource,
        memory_read_resource: handleReadResource,
        memoryReadResource: handleReadResource,
    }
}

const MAX_CODEMODE_PROGRESS_REPORTS = 100
const MAX_CODEMODE_PROGRESS_MESSAGE_CHARS = 500
const PROGRESS_CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/gu
const codemodeProgressCounts = new WeakMap<ProgressContext, number>()

/**
 * [BOUNDARY] Enforces a per-request flood cap (`MAX_CODEMODE_PROGRESS_REPORTS = 100`) and
 * finite non-negative numeric bounds on sandbox progress notifications.
 * [INVARIANT] Replaces control characters (`PROGRESS_CONTROL_CHAR_RE`) with spaces and truncates messages
 * to `MAX_CODEMODE_PROGRESS_MESSAGE_CHARS` before scanning so oversized strings are not regex-copied in full.
 */
export function createReportProgressBinding(
    progressCtx?: ProgressContext | (() => ProgressContext | undefined)
): (progress: unknown, total?: unknown, message?: unknown) => Promise<void> {
    return async (progress: unknown, total?: unknown, message?: unknown): Promise<void> => {
        if (typeof progress !== 'number' || !Number.isFinite(progress) || progress < 0) return
        const safeTotal =
            typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : undefined
        const safeMessage =
            typeof message === 'string'
                ? message.slice(0, MAX_CODEMODE_PROGRESS_MESSAGE_CHARS).replace(PROGRESS_CONTROL_CHAR_RE, ' ')
                : undefined
        const resolvedProgress =
            (typeof progressCtx === 'function' ? progressCtx() : progressCtx) ??
            getRequestContext()?.progress
        if (resolvedProgress?.progressToken === undefined) return
        const count = codemodeProgressCounts.get(resolvedProgress) ?? 0
        if (count >= MAX_CODEMODE_PROGRESS_REPORTS) return
        codemodeProgressCounts.set(resolvedProgress, count + 1)
        await sendProgress(resolvedProgress, progress, safeTotal, safeMessage)
    }
}

/**
 * [AGENT-HINT] Top-level non-canonical namespaces exposed here must stay synchronized with
 * `NON_CANONICAL_HELP_GROUPS` in `proxy-helpers.ts`.
 */
export function buildSandboxBindingsMap(
    api: SandboxBindingsSource,
    progressCtx?: ProgressContext | (() => ProgressContext | undefined)
): Record<string, unknown> {
    const handleReadResource = createHandleReadResource(api)
    const schemaCallable = createSchemaCallable()

    const bindings: Record<string, unknown> = {
        ...buildCoreNamespaceAndMethodBindings(api, handleReadResource, schemaCallable),

        Agent: {
            system: {
                exec: () =>
                    Promise.reject(
                        new Error(
                            "🛠️ AUTONOMOUS HEALING: Code Mode sandbox cannot execute shell commands via 'Agent.system.exec'. To execute terminal commands or scripts, call 'run_command' outside of Code Mode in the agent shell."
                        )
                    ),
            },
            exec: () =>
                Promise.reject(
                    new Error(
                        "🛠️ AUTONOMOUS HEALING: Code Mode sandbox cannot execute shell commands via 'Agent.exec'. To execute terminal commands or scripts, call 'run_command' outside of Code Mode in the agent shell."
                    )
                ),
        },

        setWorkspace: () =>
            Promise.reject(
                new Error(
                    'Workspace changes should be done via parameters (e.g., passing `workspace_id` to tool functions), not through imperative state like setWorkspace().'
                )
            ),

        help: (): Promise<{ groups: string[]; totalMethods: number; usage: string }> => {
            const groups = api.getGroups()
            let totalMethods = 0
            for (const group of groups) totalMethods += api.getGroupMethods(group).length
            return Promise.resolve({
                groups,
                totalMethods,
                usage: 'Use mj.<group>.help() for group details. Example: mj.core.help()',
            })
        },
        reportProgress: createReportProgressBinding(progressCtx),
    }

    for (const alias of CREATE_ENTRY_ALIAS_NAMES) bindings[alias] = api.core['createEntry']
    const selfShim = (): Record<string, unknown> => bindings
    for (const shim of FACTORY_SHIM_NAMES) bindings[shim] = selfShim

    return bindings
}
