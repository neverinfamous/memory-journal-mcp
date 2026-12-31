/**
 * Dummy Healing Tool Alias Catalog
 */

import { methodTokens } from '../../../../codemode/method-tokens.js'

export const ALIASED_EXECUTE_CODE_TOOL_NAMES: readonly string[] = [
    'mysql_execute_code',
    'mysqlExecuteCode',
    'execute_code',
    'executeCode',
    'mjExecuteCode',
    'mj_eval',
    'eval_code',
    'run_code',
    'exec_code',
    'code_execute',
]

export const DUMMY_DOTTED_TOOL_NAMES = [
    'mj.core.createEntry',
    'mj.core.create_entry',
    'mj.core.searchEntries',
    'mj.core.search_entries',
    'mj.core.getRecentEntries',
    'mj.core.get_recent_entries',
    'mj.core.getEntryById',
    'mj.core.get_entry_by_id',
    'mj.core.updateEntry',
    'mj.core.update_entry',
    'mj.core.deleteEntry',
    'mj.core.delete_entry',
    'mj.core.listProjects',
    'mj.core.list_projects',
    'mj.core.getProjects',
    'mj.core.get_projects',
    'mj.core.getProject',
    'mj.core.get_project',
    'mj.admin.listProjects',
    'mj.admin.list_projects',
    'mj.admin.getProjects',
    'mj.admin.get_projects',
    'mj.admin.getProject',
    'mj.admin.get_project',
    'mj.projects.listProjects',
    'mj.projects.list_projects',
    'mj.projects.list',
    'mj.projects',
]

export const DUMMY_PROMPT_TOOL_NAMES = [
    'load-briefing',
    'load_briefing',
    'loadBriefing',
    'briefing',
    'session-summary',
    'session_summary',
    'sessionSummary',
    'mj_session_summary',
    'team-session-summary',
    'team_session_summary',
    'prepare-standup',
    'prepare_standup',
    'prepare-retro',
    'prepare_retro',
    'weekly-digest',
    'weekly_digest',
]

export const DUMMY_RESOURCE_TOOL_NAMES = [
    'read_resource',
    'mj_read_resource',
    'memory_read_resource',
    'memoryReadResource',
    'memory_journal_read_resource',
    'readResource',
    'read-resource',
    'get_resource',
    'getResource',
    'get-resource',
    'memory_get_resource',
    'memoryGetResource',
    'mj_get_resource',
    'mjGetResource',
    'mjReadResource',
    'read_memory_resource',
]

export const DUMMY_LIST_RESOURCE_TOOL_NAMES = [
    'list_resources',
    'listResources',
    'list-resources',
    'mj_list_resources',
    'mjListResources',
    'memory_list_resources',
    'memoryListResources',
    'memory_journal_list_resources',
    'get_resources',
    'getResources',
    'get-resources',
    'memory_get_resources',
    'memoryGetResources',
]

export const DUMMY_LIST_PROMPT_TOOL_NAMES = [
    'list_prompts',
    'listPrompts',
    'list-prompts',
    'mj_list_prompts',
    'mjListPrompts',
    'memory_list_prompts',
    'memoryListPrompts',
    'memory_journal_list_prompts',
    'get_prompts',
    'getPrompts',
]

export const DUMMY_LIST_TOOL_NAMES = [
    'list_tools',
    'listTools',
    'list-tools',
    'mj_list_tools',
    'mjListTools',
    'memory_list_tools',
    'memoryListTools',
    'memory_journal_list_tools',
    'get_tools',
    'getTools',
]

export const DUMMY_GET_PROMPT_TOOL_NAMES = [
    'get_prompt',
    'getPrompt',
    'mj_get_prompt',
    'mjGetPrompt',
    'memory_get_prompt',
    'memoryGetPrompt',
    'memory_journal_get_prompt',
    'read_prompt',
    'readPrompt',
]

export const DUMMY_SQL_EXECUTION_TOOL_NAMES = [
    'sqlite_execute_code',
    'sqlite_execute_query',
    'sqlite_query',
    'execute_sql',
    'sql_query',
    'query_database',
    'execute_query',
    'execute_code',
    'exec_code',
    'run_code',
    'eval_code',
    'mj_execute_sql',
    'mj_sqlite_execute_code',
    'better_sqlite3',
    'better-sqlite3',
    'sqlite3',
    'child_process',
    'cp',
]

export const DUMMY_ENTRY_CREATION_TOOL_NAMES = [
    'add_journal_entry',
    'mj_add_journal_entry',
    'add_entry',
    'mj_add_entry',
    'insert_entry',
    'mj_insert_entry',
    'create_journal_entry',
    'mj_create_journal_entry',
    'log_entry',
    'mj_log_entry',
    'log_journal',
    'mj_log_journal',
    'save_entry',
    'mj_save_entry',
    'append_entry',
    'mj_append_entry',
    'add_journal',
    'mj_add_journal',
    'create_memory',
    'mj_create_memory',
    'write_entry',
    'mj_write_entry',
    'new_entry',
    'mj_new_entry',
    'record_entry',
    'mj_record_entry',
]

export const DUMMY_SERVER_INFO_TOOL_NAMES = [
    'server_info',
    'serverInfo',
    'server-info',
    'mj_server_info',
    'get_server_info',
    'getServerInfo',
    'server_health',
    'serverHealth',
    'server-health',
    'mj_server_health',
    'get_server_health',
    'getServerHealth',
    'health_check',
    'healthCheck',
    'health-check',
    'server_status',
    'serverStatus',
    'server-status',
    'status',
    'health',
]

export const DUMMY_PROJECT_TOOL_NAMES = [
    'projects',
    'list_projects',
    'listProjects',
    'list-projects',
    'get_projects',
    'getProjects',
    'get-projects',
    'mj_list_projects',
    'mjListProjects',
    'mj_get_projects',
    'mjGetProjects',
    'mj_admin_list_projects',
    'mj_admin_get_projects',
    'get_project',
    'getProject',
    'get-project',
    'mj_get_project',
    'mjGetProject',
    'mj_admin_get_project',
]

export const DUMMY_ADAPTER_TOOL_NAMES = [
    'list_adapters',
    'listAdapters',
    'list-adapters',
    'mj_list_adapters',
    'mjListAdapters',
    'get_adapters',
    'getAdapters',
    'get-adapters',
    'adapters',
]

export const DUMMY_GREP_SEARCH_TOOL_NAMES = [
    'grep_search',
    'grepSearch',
    'grep',
    'file_search',
    'fileSearch',
    'find_in_files',
    'findInFiles',
    'search_files',
    'searchFiles',
]

export const DUMMY_FILE_VIEW_TOOL_NAMES = [
    'view_file',
    'viewFile',
    'read_file',
    'readFile',
    'cat',
    'get_file',
    'getFile',
]

export const DUMMY_DIR_LIST_TOOL_NAMES = [
    'list_dir',
    'listDir',
    'read_dir',
    'readDir',
    'ls',
    'dir',
]

export const DUMMY_MJ_FUNC_TOOL_NAMES = [
    'mj_core_create_entry',
    'mj_core_search_entries',
    'mj_core_get_recent_entries',
    'mj_core_get_entry_by_id',
    'mj_core_update_entry',
    'mj_core_delete_entry',
    'mj_admin_get_project',
    'mj_admin_list_projects',
]

export const DUMMY_HEALING_TOOL_NAMES = new Set<string>([
    'create_entry',
    ...DUMMY_ENTRY_CREATION_TOOL_NAMES,
    'search_entries',
    'get_recent_entries',
    'get_entry_by_id',
    'update_entry',
    'delete_entry',
    ...DUMMY_RESOURCE_TOOL_NAMES,
    ...DUMMY_LIST_RESOURCE_TOOL_NAMES,
    ...DUMMY_PROMPT_TOOL_NAMES,
    ...DUMMY_LIST_PROMPT_TOOL_NAMES,
    ...DUMMY_LIST_TOOL_NAMES,
    ...DUMMY_GET_PROMPT_TOOL_NAMES,
    ...DUMMY_SQL_EXECUTION_TOOL_NAMES,
    ...DUMMY_SERVER_INFO_TOOL_NAMES,
    ...DUMMY_PROJECT_TOOL_NAMES,
    ...DUMMY_ADAPTER_TOOL_NAMES,
    ...DUMMY_GREP_SEARCH_TOOL_NAMES,
    ...DUMMY_FILE_VIEW_TOOL_NAMES,
    ...DUMMY_DIR_LIST_TOOL_NAMES,
    ...DUMMY_MJ_FUNC_TOOL_NAMES,
    ...DUMMY_DOTTED_TOOL_NAMES,
])

/** Namespace prefixes stripped before exact alias lookup (`mj.core.getProjects` -> `get_projects`). */
const PROJECT_ALIAS_PREFIX_TOKENS = new Set(['mj', 'core', 'admin', 'search'])

/**
 * [INVARIANT] Exact alias sets — no fuzzy token matching, so names like `delete_projects`,
 * `update_projects`, `get_cross_project_insights`, `get_project_kanban` are never misrouted.
 */
const GET_PROJECT_ALIASES = new Set([
    'get_project',
    'find_project',
    'project_get',
    'projects_get',
    'projects_get_project',
    'projects_find',
    'project_find',
])
const LIST_PROJECTS_ALIASES = new Set([
    'projects',
    'get_projects',
    'list_projects',
    'list_project',
    'find_projects',
    'all_projects',
    'get_all_projects',
    'list_all_projects',
    'projects_list',
    'projects_list_projects',
    'projects_get_projects',
    'projects_all',
])

// [BOUNDARY] Key precedence order is shared with extractUriFromArgs (mcp-fallbacks.ts) and extractPrimaryResourceFallbackUri (audit-filter-helpers.ts) for OAuth/scope parity.
export const DUMMY_URI_CANDIDATE_KEYS = [
    'uri', 'Uri', '_uri', 'resourceUri', 'resource_uri', 'resource', 'Resource',
    'url', 'Url', 'path', 'Path', 'name', 'Name',
    'target', 'Target', 'ServerName', 'server_name',
] as const

export function projectAliasTarget(name: string): 'get_project' | 'list_projects' | undefined {
    const tokens = methodTokens(name)
    let start = 0
    while (start < tokens.length - 1 && PROJECT_ALIAS_PREFIX_TOKENS.has(tokens[start] ?? '')) start++
    const key = tokens.slice(start).join('_')
    if (GET_PROJECT_ALIASES.has(key)) return 'get_project'
    if (LIST_PROJECTS_ALIASES.has(key)) return 'list_projects'
    return undefined
}
