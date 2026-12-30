/**
 * memory-journal-mcp — OAuth Scopes
 *
 * Scope definitions and enforcement utilities for
 * granular access control.
 *
 * Scope Hierarchy:  full ⊃ admin ⊃ {write ⊃ read, team, audit}
 *
 * Note: memory-journal-mcp uses only base scopes (no wildcard patterns).
 */

import type { ToolGroup } from '../types/index.js'
import { logger } from '../utils/logger.js'

/**
 * Standard OAuth scopes for memory-journal-mcp
 */
export const SCOPES = {
    /** Read-only access */
    READ: 'read',
    /** Read and write access */
    WRITE: 'write',
    /** Administrative access */
    ADMIN: 'admin',
    /** Unrestricted access to all operations */
    FULL: 'full',
    /** Team operations access */
    TEAM: 'team',
    /** Audit log access */
    AUDIT: 'audit',
} as const

export type StandardScope = (typeof SCOPES)[keyof typeof SCOPES]

/**
 * Base scopes supported by the server
 */
export const BASE_SCOPES = ['read', 'write', 'admin', 'full', 'team', 'audit'] as const
const BASE_SCOPE_SET = new Set<string>(BASE_SCOPES)

/**
 * All supported scope patterns for metadata
 */
export const SUPPORTED_SCOPES = ['read', 'write', 'admin', 'full', 'team', 'audit'] as const

/**
 * Declarative mapping from tool group to required minimum scope.
 * Single source of truth — all other scope-group arrays derive from this.
 */
export const TOOL_GROUP_SCOPES: Record<ToolGroup, StandardScope> = {
    core: SCOPES.READ,
    search: SCOPES.READ,
    analytics: SCOPES.READ,
    relationships: SCOPES.READ,
    io: SCOPES.READ,
    admin: SCOPES.ADMIN,
    github: SCOPES.WRITE,
    git: SCOPES.READ,
    backup: SCOPES.ADMIN,
    // [BOUNDARY] Team tools require the dedicated `team` scope, not generic `write`.
    // This aligns tool-level enforcement with the resource-level boundary at memory://team/*.
    // Tokens with `admin` or `full` scope still implicitly include `team` via hasScope().
    team: SCOPES.TEAM,
    codemode: SCOPES.ADMIN,
}

/**
 * Per-tool scope entries that override group defaults, pin group-matching tools
 * explicitly (e.g., `team_import_markdown`, `cross_team_search`, `mj_execute_code`),
 * or cover synthetic/alias fallbacks.
 */
export const TOOL_SCOPE_OVERRIDES: Record<string, StandardScope> = {
    import_markdown: SCOPES.WRITE,
    import_external: SCOPES.WRITE,
    mark_anchors_stale: SCOPES.WRITE,
    check_entry_staleness: SCOPES.WRITE,
    record_audit_run: SCOPES.WRITE,
    search_audit_log: SCOPES.AUDIT,
    team_import_markdown: SCOPES.TEAM,
    team_add_member: SCOPES.ADMIN,
    team_remove_member: SCOPES.ADMIN,
    team_update_member_role: SCOPES.ADMIN,
    team_backup: SCOPES.ADMIN,
    team_list_backups: SCOPES.ADMIN,
    team_merge_tags: SCOPES.ADMIN,
    team_rebuild_vector_index: SCOPES.ADMIN,
    team_export_markdown: SCOPES.ADMIN,
    team_add_author_alias: SCOPES.ADMIN,
    team_remove_author_alias: SCOPES.ADMIN,
    team_list_author_aliases: SCOPES.ADMIN,
    team_resolve_author: SCOPES.ADMIN,
    team_consolidate_authors: SCOPES.ADMIN,
    mj_execute_code: SCOPES.ADMIN,
    create_entry: SCOPES.WRITE,
    create_entry_minimal: SCOPES.WRITE,
    link_entries: SCOPES.WRITE,
    unlink_entries: SCOPES.WRITE,
    export_markdown: SCOPES.WRITE,
    record_search_feedback: SCOPES.WRITE,
    cross_team_search: SCOPES.TEAM,

    // Synthetic & healing fallback tools
    read_resource: SCOPES.READ,
    mj_read_resource: SCOPES.READ,
    memory_read_resource: SCOPES.READ,
    'load-briefing': SCOPES.READ,
    mj_session_summary: SCOPES.READ,

    // Dotted Code Mode tools
    'mj.core.createEntry': SCOPES.WRITE,
    'mj.core.create_entry': SCOPES.WRITE,
    'mj.core.recordSearchFeedback': SCOPES.WRITE,
    'mj.core.record_search_feedback': SCOPES.WRITE,
    'mj.search.recordSearchFeedback': SCOPES.WRITE,
    'mj.search.record_search_feedback': SCOPES.WRITE,
    'mj.search.feedback': SCOPES.WRITE,
    'mj.search.searchFeedback': SCOPES.WRITE,
    'mj.search.search_feedback': SCOPES.WRITE,
    'mj.search.rateSearch': SCOPES.WRITE,
    'mj.search.rate_search': SCOPES.WRITE,
    'mj.core.searchEntries': SCOPES.READ,
    'mj.core.search_entries': SCOPES.READ,
    'mj.core.getRecentEntries': SCOPES.READ,
    'mj.core.get_recent_entries': SCOPES.READ,
    'mj.core.getEntryById': SCOPES.READ,
    'mj.core.get_entry_by_id': SCOPES.READ,
    'mj.core.updateEntry': SCOPES.ADMIN,
    'mj.core.update_entry': SCOPES.ADMIN,
    'mj.core.deleteEntry': SCOPES.ADMIN,
    'mj.core.delete_entry': SCOPES.ADMIN,
    'mj.core.listProjects': SCOPES.READ,
    'mj.core.list_projects': SCOPES.READ,
    'mj.core.getProject': SCOPES.READ,
    'mj.core.get_project': SCOPES.READ,
    'mj.core.getProjects': SCOPES.READ,
    'mj.core.get_projects': SCOPES.READ,
    'mj.admin.getProject': SCOPES.READ,
    'mj.admin.get_project': SCOPES.READ,
    'mj.admin.getProjects': SCOPES.READ,
    'mj.admin.get_projects': SCOPES.READ,
    'mj.admin.listProjects': SCOPES.READ,
    'mj.admin.list_projects': SCOPES.READ,
    'mj.projects': SCOPES.READ,
    'mj.projects.list': SCOPES.READ,
    'mj.projects.listProjects': SCOPES.READ,
    'mj.projects.list_projects': SCOPES.READ,
    'mj.projects.getProject': SCOPES.READ,
    'mj.projects.get_project': SCOPES.READ,
    'mj.projects.getProjects': SCOPES.READ,
    'mj.projects.get_projects': SCOPES.READ,

    // Prefixed Code Mode fallback tools
    mj_core_create_entry: SCOPES.WRITE,
    mj_core_record_search_feedback: SCOPES.WRITE,
    mj_search_record_search_feedback: SCOPES.WRITE,
    mj_search_feedback: SCOPES.WRITE,
    mj_search_search_feedback: SCOPES.WRITE,
    mj_search_rate_search: SCOPES.WRITE,
    mj_core_search_entries: SCOPES.READ,
    mj_core_get_recent_entries: SCOPES.READ,
    mj_core_get_entry_by_id: SCOPES.READ,
    mj_core_get_project: SCOPES.READ,
    mj_core_list_projects: SCOPES.READ,
    mj_core_get_projects: SCOPES.READ,
    mj_admin_get_project: SCOPES.READ,
    mj_admin_get_projects: SCOPES.READ,
    mj_admin_list_projects: SCOPES.READ,
    
    // Project tool fallbacks
    list_projects: SCOPES.READ,
    listProjects: SCOPES.READ,
    get_projects: SCOPES.READ,
    getProjects: SCOPES.READ,
    get_project: SCOPES.READ,
    getProject: SCOPES.READ,
}

export function isToolGroup(key: string): key is ToolGroup {
    return Object.hasOwn(TOOL_GROUP_SCOPES, key)
}

// Derived arrays for backward compatibility
const groupsForScope = (maxScope: StandardScope): ToolGroup[] => {
    const hierarchy: Record<StandardScope, number> = {
        read: 0,
        write: 1,
        team: 1.5,
        audit: 1.5,
        admin: 2,
        full: 3,
    }
    const maxLevel = hierarchy[maxScope]
    const result: ToolGroup[] = []
    for (const [group, scope] of Object.entries(TOOL_GROUP_SCOPES)) {
        if (isToolGroup(group) && hierarchy[scope] <= maxLevel) {
            result.push(group)
        }
    }
    return result
}

/**
 * Tool groups whose default scope is `read` (mutating tools inside them are elevated via `TOOL_SCOPE_OVERRIDES`).
 */
export const READ_SCOPE_GROUPS: ToolGroup[] = groupsForScope(SCOPES.READ)

/**
 * Tool groups accessible with write scope (read + write operations)
 */
export const WRITE_SCOPE_GROUPS: ToolGroup[] = groupsForScope(SCOPES.WRITE)

/**
 * Tool groups accessible with admin scope (all operations)
 */
export const ADMIN_SCOPE_GROUPS: ToolGroup[] = groupsForScope(SCOPES.ADMIN)

/**
 * Parse a scope string (space-delimited) into an array
 */
export function parseScopes(scopeString: string): string[] {
    return scopeString.split(/\s+/).filter((s) => s.length > 0)
}

/**
 * Resolve configured bearer/metrics auth scopes from `MCP_AUTH_SCOPES` (comma/whitespace-delimited),
 * defaulting to `['read']` when unset or when any invalid scope is present.
 */
export function resolveEnvAuthScopes(
    envScopes: string | undefined = process.env['MCP_AUTH_SCOPES']
): string[] {
    const parsed = envScopes ? envScopes.split(/[\s,]+/).filter(Boolean) : []
    if (parsed.length === 0) return [SCOPES.READ]
    const invalidScopes = parsed.filter((s) => !isValidScope(s))
    if (invalidScopes.length > 0) {
        logger.warning(
            `Invalid MCP_AUTH_SCOPES detected: ${invalidScopes.join(', ')}. Falling back to safe defaults.`,
            { module: 'Auth' }
        )
        return [SCOPES.READ]
    }
    return parsed
}

/**
 * Check if a scope is valid (matches known scopes)
 */
export function isValidScope(scope: string): boolean {
    return BASE_SCOPE_SET.has(scope)
}

/**
 * Check if granted scopes include the required scope.
 * Respects the scope hierarchy: full ⊃ admin ⊃ {write ⊃ read, team, audit}
 */
export function hasScope(grantedScopes: string[], requiredScope: string): boolean {
    if (grantedScopes.includes(SCOPES.FULL)) {
        return true
    }

    if (grantedScopes.includes(requiredScope)) {
        return true
    }

    // Admin scope includes write, read, team, and audit
    if (
        requiredScope === SCOPES.READ ||
        requiredScope === SCOPES.WRITE ||
        requiredScope === SCOPES.TEAM ||
        requiredScope === SCOPES.AUDIT
    ) {
        if (grantedScopes.includes(SCOPES.ADMIN)) {
            return true
        }
    }

    if (requiredScope === SCOPES.READ) {
        if (grantedScopes.includes(SCOPES.WRITE)) {
            return true
        }
    }

    return false
}

/**
 * Check if granted scopes include any of the required scopes
 */
export function hasAnyScope(grantedScopes: string[], requiredScopes: string[]): boolean {
    return requiredScopes.some((scope) => hasScope(grantedScopes, scope))
}

/**
 * Check if scopes include admin access
 */
export function hasAdminScope(scopes: string[]): boolean {
    return scopes.includes('admin') || scopes.includes('full')
}

/**
 * Check if scopes include write access
 */
export function hasWriteScope(scopes: string[]): boolean {
    return scopes.includes('write') || hasAdminScope(scopes)
}

/**
 * Check if scopes include read access
 */
export function hasReadScope(scopes: string[]): boolean {
    return scopes.includes('read') || hasWriteScope(scopes)
}

/**
 * Get tool groups accessible with given scopes.
 * [AGENT-HINT] `SCOPES.TEAM` is added explicitly while `SCOPES.AUDIT` is omitted (there is no `audit` tool group; `search_audit_log` lives in `TOOL_GROUPS.admin` and is downgraded to `SCOPES.AUDIT` via `TOOL_SCOPE_OVERRIDES`).
 */
export function getAccessibleToolGroups(scopes: string[]): ToolGroup[] {
    if (hasAdminScope(scopes)) {
        return [...ADMIN_SCOPE_GROUPS]
    }
    const groups = scopes.includes(SCOPES.WRITE)
        ? [...WRITE_SCOPE_GROUPS]
        : scopes.includes(SCOPES.READ)
          ? [...READ_SCOPE_GROUPS]
          : []
    if (scopes.includes(SCOPES.TEAM) && !groups.includes('team')) {
        groups.push('team')
    }
    return groups
}
