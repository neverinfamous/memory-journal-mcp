/**
 * memory-journal-mcp — Tool Scope Map
 *
 * Builds a reverse lookup from tool name to required OAuth scope
 * by inverting TOOL_GROUPS × TOOL_GROUP_SCOPES. Computed once at
 * module load for O(1) per-call lookup.
 */

import { TOOL_GROUPS } from '../filtering/tool-constants.js'
import { isToolGroup, SCOPES, TOOL_GROUP_SCOPES, TOOL_SCOPE_OVERRIDES } from './scopes.js'
import type { StandardScope } from './scopes.js'
import { hasMethodToken } from '../codemode/method-tokens.js'
import {
    DUMMY_HEALING_TOOL_NAMES,
    DUMMY_SQL_EXECUTION_TOOL_NAMES,
    DUMMY_ENTRY_CREATION_TOOL_NAMES,
    DUMMY_FILE_VIEW_TOOL_NAMES,
    DUMMY_DIR_LIST_TOOL_NAMES,
    DUMMY_GREP_SEARCH_TOOL_NAMES,
    projectAliasTarget,
} from '../handlers/tools/core/dummy-healing/alias-catalog.js'

const DUMMY_SQL_EXEC_SET = new Set<string>(DUMMY_SQL_EXECUTION_TOOL_NAMES)
const DUMMY_ENTRY_CREATE_SET = new Set<string>(DUMMY_ENTRY_CREATION_TOOL_NAMES)
export const DUMMY_FS_TOOL_SET = new Set<string>([
    ...DUMMY_FILE_VIEW_TOOL_NAMES,
    ...DUMMY_DIR_LIST_TOOL_NAMES,
    ...DUMMY_GREP_SEARCH_TOOL_NAMES,
])

/**
 * Map from tool name to required minimum scope.
 * Built by inverting TOOL_GROUPS (group → tools[]) and
 * TOOL_GROUP_SCOPES (group → scope), then applying TOOL_SCOPE_OVERRIDES.
 */
const toolScopeMap = new Map<string, StandardScope>()

for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
    if (!isToolGroup(group)) continue
    const scope = TOOL_GROUP_SCOPES[group]
    for (const toolName of tools) {
        toolScopeMap.set(toolName, scope)
    }
}

for (const [toolName, scope] of Object.entries(TOOL_SCOPE_OVERRIDES)) {
    toolScopeMap.set(toolName, scope)
}

const CORE_ADMIN_VERBS = ['delete', 'update', 'merge', 'restore', 'remove', 'prune', 'archive', 'rebuild']
const CORE_WRITE_VERBS = ['create', 'add', 'link', 'import', 'register']
const CORE_READ_VERBS = [
    'get',
    'list',
    'search',
    'count',
    'read',
    'help',
    'recent',
    'exists',
    'status',
    'health',
    'describe',
    'visualize',
    'stats',
    'statistics',
    'find',
]
const CORE_MUTATING_LEADING_VERBS = [
    'set',
    'mark',
    'toggle',
    'sync',
    'reset',
    'clear',
    'write',
    'save',
    'put',
    'patch',
    'move',
    'rename',
    'share',
    'close',
    'apply',
    'execute',
    'run',
    'send',
    'upsert',
    'insert',
    'drop',
    'purge',
    'record',
    'rate',
]

/** Leading verb of a dotted/underscored Code Mode method (e.g. `mj.core.setStatus` -> `set`). */
function leadingMethodVerb(toolName: string): string {
    const method = toolName.replace(/^mj[._]core[._]/, '')
    const match = /^[A-Za-z][a-z]*/.exec(method.replace(/^_+/, ''))
    return match !== null ? match[0].toLowerCase() : ''
}

function scopeForCoreMethod(toolName: string): StandardScope {
    if (CORE_ADMIN_VERBS.some((verb) => hasMethodToken(toolName, verb))) return SCOPES.ADMIN
    if (CORE_WRITE_VERBS.some((verb) => hasMethodToken(toolName, verb))) return SCOPES.WRITE
    // [INVARIANT] An incidental read token (e.g. `setStatus`, `markStale`) must not downgrade a
    // method whose leading verb mutates state to READ.
    if (CORE_MUTATING_LEADING_VERBS.includes(leadingMethodVerb(toolName))) return SCOPES.ADMIN
    if (CORE_READ_VERBS.some((verb) => hasMethodToken(toolName, verb))) return SCOPES.READ
    return SCOPES.ADMIN
}

const ASCII_PERCENT_ESCAPE_RE = /%([0-7][0-9A-Fa-f])/g
const PROMPT_MJ_PREFIX_RE = /^mj[_-]/i
const PROMPT_CAMEL_BOUNDARY_RE = /([a-z])([A-Z])/g
const PROMPT_UNDERSCORE_RE = /_/g

function safeDecodeUriPart(raw: string): string {
    try {
        return decodeURIComponent(raw)
    } catch {
        // [BOUNDARY] When malformed multi-byte `%FF` escapes appear alongside valid ASCII `%74`/`%2F`
        // escapes, still decode valid 7-bit ASCII escapes so restricted `/team` or `/audit` prefixes cannot be masked.
        return raw.replace(ASCII_PERCENT_ESCAPE_RE, (_m, hex: string) =>
            String.fromCharCode(Number.parseInt(hex, 16))
        )
    }
}

/** Canonicalize a `memory://` URI (strip WHATWG URL-ignored `[\t\r\n]`, trim, lowercase scheme/host, decode percent escapes, collapse dot segments, strip fragment). */
export function canonicalizeMemoryResourceUri(rawUri: string): string {
    const trimmed = rawUri.replace(/[\t\r\n]+/g, '').trim().replace(/#.*$/, '')
    if (!/^memory:\/\//i.test(trimmed)) return trimmed
    try {
        const parsed = new URL(trimmed)
        const decodedPath = safeDecodeUriPart(parsed.pathname)
        const decodedHost = safeDecodeUriPart(parsed.hostname)
        const normalizedHost = decodedHost.toLowerCase()
        const normalizedSegments: string[] = []
        for (const seg of decodedPath.split('/')) {
            if (seg === '' || seg === '.') continue
            if (seg === '..') {
                normalizedSegments.pop()
                continue
            }
            normalizedSegments.push(seg)
        }
        const pathSuffix =
            normalizedSegments.length > 0 ? `/${normalizedSegments.join('/')}` : ''
        return `memory://${normalizedHost}${pathSuffix}${parsed.search}`
    } catch {
        return trimmed.toLowerCase()
    }
}

export function normalizePromptAliasForScope(name: string): string {
    return name
        .trim()
        .replace(PROMPT_MJ_PREFIX_RE, '')
        .replace(PROMPT_CAMEL_BOUNDARY_RE, '$1-$2')
        .replace(PROMPT_UNDERSCORE_RE, '-')
        .toLowerCase()
}

export function isTeamResourceUri(normalizedTarget: string): boolean {
    const lowerTarget = normalizedTarget.toLowerCase()
    return (
        lowerTarget === 'memory://team' ||
        lowerTarget.startsWith('memory://team/') ||
        lowerTarget.startsWith('memory://team?') ||
        lowerTarget === 'memory://insights/team-collaboration' ||
        lowerTarget.startsWith('memory://insights/team-collaboration/') ||
        lowerTarget.startsWith('memory://insights/team-collaboration?')
    )
}

export function isAuditResourceUri(normalizedTarget: string): boolean {
    const lowerTarget = normalizedTarget.toLowerCase()
    return (
        lowerTarget === 'memory://audit' ||
        lowerTarget.startsWith('memory://audit/') ||
        lowerTarget.startsWith('memory://audit?') ||
        lowerTarget === 'memory://metrics/users' ||
        lowerTarget.startsWith('memory://metrics/users/') ||
        lowerTarget.startsWith('memory://metrics/users?')
    )
}

/** Canonicalize a raw `memory://` URI and resolve its required StandardScope (`team`, `audit`, or `read` default). */
function scopeForResourceUri(uri: string): StandardScope {
    const baseUri = canonicalizeMemoryResourceUri(uri)
    if (isTeamResourceUri(baseUri)) {
        return SCOPES.TEAM
    }
    if (isAuditResourceUri(baseUri)) {
        return SCOPES.AUDIT
    }
    return SCOPES.READ
}

// [INVARIANT] READ/TEAM/ADMIN prompt sets must stay in parity with registered prompt
// capabilities (`requiresTeamScope` / `requiresAdminScope`) in `src/handlers/prompts/`;
// any unmapped prompt fails closed in `getRequiredScope`.
export const READ_PROMPT_NAMES = new Set([
    'load-briefing',
    'briefing',
    'session-summary',
    'create-entry',
    'update-entry',
    'prepare-standup',
    'prepare-retro',
    'weekly-digest',
    'goal-tracker',
    'commit',
    'quickcommit',
    'issue-commander',
    'pr-commander',
    'actions-failure-digest',
    'project-status-summary',
    'project-milestone-tracker',
    'pr-summary',
    'code-review-prep',
    'pr-retrospective',
    'adversarial-plan-review',
    'adversarial-audit-code-quality',
    'adversarial-audit-comments',
    'adversarial-audit-security',
    'adversarial-audit-performance',
    'adversarial-audit-seo',
    'adversarial-audit-skill',
    'adversarial-build-skill',
    'maintain-code-map',
])

export const TEAM_PROMPT_NAMES = new Set([
    'team-session-summary',
    'create-team-entry',
    'update-team-entry',
    'team_session_summary',
    'mj_team_session_summary',
    'mj_create_team_entry',
    'mj_update_team_entry',
])

export const ADMIN_PROMPT_NAMES = new Set([
    'project-setup',
    'optimize-journal',
    'cms-rem-supervisor',
    'onboard-audit',
    'project_setup',
    'optimize_journal',
    'cms_rem_supervisor',
    'onboard_audit',
])

export const ALL_KNOWN_PROMPT_NAMES = new Set([
    ...READ_PROMPT_NAMES,
    ...TEAM_PROMPT_NAMES,
    ...ADMIN_PROMPT_NAMES,
])

export function getRequiredScope(toolName: string): StandardScope {
    const trimmedName = toolName.trim()
    const scope = toolScopeMap.get(trimmedName)
    if (scope) {
        return scope
    }

    // [INVARIANT] Keep toolScopeMap ahead of prefix fallbacks (TOOL_SCOPE_OVERRIDES) and DUMMY_SQL_EXEC_SET/DUMMY_FS_TOOL_SET/DUMMY_ENTRY_CREATE_SET/prompt sets ahead of DUMMY_HEALING_TOOL_NAMES (superset containing higher-privilege dummy names).
    if (trimmedName.startsWith('mj.admin.') || trimmedName.startsWith('mj_admin_')) {
        return SCOPES.ADMIN
    }
    if (trimmedName.startsWith('mj.core.') || trimmedName.startsWith('mj_core_')) {
        return scopeForCoreMethod(trimmedName)
    }
    if (DUMMY_SQL_EXEC_SET.has(trimmedName) || DUMMY_FS_TOOL_SET.has(trimmedName)) {
        return SCOPES.ADMIN
    }
    if (DUMMY_ENTRY_CREATE_SET.has(trimmedName)) {
        return SCOPES.WRITE
    }
    if (/^memory:\/\//i.test(trimmedName)) {
        return scopeForResourceUri(trimmedName)
    }
    if (TEAM_PROMPT_NAMES.has(trimmedName)) return SCOPES.TEAM
    if (ADMIN_PROMPT_NAMES.has(trimmedName)) return SCOPES.ADMIN
    if (READ_PROMPT_NAMES.has(trimmedName)) return SCOPES.READ
    const normalizedPrompt = normalizePromptAliasForScope(trimmedName)
    if (TEAM_PROMPT_NAMES.has(normalizedPrompt)) return SCOPES.TEAM
    if (ADMIN_PROMPT_NAMES.has(normalizedPrompt)) return SCOPES.ADMIN
    if (READ_PROMPT_NAMES.has(normalizedPrompt)) return SCOPES.READ
    if (
        DUMMY_HEALING_TOOL_NAMES.has(trimmedName) ||
        projectAliasTarget(trimmedName) !== undefined
    ) {
        return SCOPES.READ
    }

    throw new Error(
        `CRITICAL SECURITY FAILURE: Tool '${toolName}' is missing from scope mapping`
    )
}

/**
 * Get the full tool-to-scope map (for testing/debugging).
 */
export function getToolScopeMap(): ReadonlyMap<string, StandardScope> {
    return toolScopeMap
}
