/**
 * Link/unlink parameter alias resolution and fail-closed camel/snake conflict guards
 * for Code Mode key normalization.
 */

import { sameScopeFieldValue } from '../normalizers/project-alias-helpers.js'

export const UPDATE_CONFIG_CONFLICT_SNAKE_KEYS = new Set([
    'tool_filter',
    'filter',
    'briefing_entries',
    'briefing_commits',
    'briefing_importance_threshold',
    'briefing_insights',
    'briefing_summaries',
    'briefing_include_team',
    'briefing_issues',
    'briefing_prs',
    'briefing_pr_count',
    'briefing_pr_status',
    'briefing_milestones',
    'briefing_workflows',
    'briefing_workflow_status',
    'briefing_copilot',
    'briefing_graph',
    'cross_workspace_only',
    'query_id',
    'entry_id',
    'entry_ids',
])

function sameConfigSlotValue(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
        const ai: unknown = a[i]
        const bi: unknown = b[i]
        if ((typeof ai === 'object' && ai !== null) || (typeof bi === 'object' && bi !== null)) {
            return false
        }
        if (!Object.is(ai, bi)) return false
    }
    return true
}

export function shouldPreserveConflictingCamelAlias(
    key: string,
    snakeKey: string,
    value: unknown,
    obj: Record<string, unknown>,
    result: Record<string, unknown>
): 'keep-camel' | 'skip-camel' | 'none' {
    if (key === snakeKey) return 'none'
    const scopeKind =
        snakeKey === 'project_id'
            ? 'project_number'
            : snakeKey === 'workspace'
              ? 'workspace_id'
              : snakeKey
    const isScopeSlot =
        scopeKind === 'workspace_id' ||
        scopeKind === 'project_number' ||
        scopeKind === 'target_workspace_id' ||
        scopeKind === 'target_project_number'
    const isConfigSlot = UPDATE_CONFIG_CONFLICT_SNAKE_KEYS.has(snakeKey)
    const hasSnakeInObj = Object.hasOwn(obj, snakeKey) && obj[snakeKey] !== undefined
    if (hasSnakeInObj) {
        if (value === undefined) return 'skip-camel'
        if (isScopeSlot && !sameScopeFieldValue(scopeKind, obj[snakeKey], value)) {
            return 'keep-camel'
        }
        if (isConfigSlot && !sameConfigSlotValue(obj[snakeKey], value)) {
            return 'keep-camel'
        }
        return 'skip-camel'
    }
    const existingResultVal =
        Object.hasOwn(result, snakeKey) && result[snakeKey] !== undefined
            ? result[snakeKey]
            : isScopeSlot && Object.hasOwn(result, scopeKind) && result[scopeKind] !== undefined
              ? result[scopeKind]
              : undefined
    if ((isScopeSlot || isConfigSlot) && existingResultVal !== undefined) {
        if (value === undefined) return 'skip-camel'
        if (isScopeSlot) {
            return !sameScopeFieldValue(scopeKind, existingResultVal, value) ? 'keep-camel' : 'skip-camel'
        }
        return !sameConfigSlotValue(existingResultVal, value) ? 'keep-camel' : 'skip-camel'
    }
    return 'none'
}

export const LINK_ALIAS_KEYS = new Set([
    'source',
    'source_id',
    'from_id',
    'target',
    'target_id',
    'to_id',
    'dest',
    'type',
    'rel',
    'notes',
    'message',
    'text',
])

export const UNLINK_ALIAS_KEYS = new Set([
    'source',
    'source_id',
    'from_id',
    'target',
    'target_id',
    'to_id',
    'dest',
    'type',
    'rel',
])

function hasDefinedKey(record: Record<string, unknown>, key: string): boolean {
    return Object.hasOwn(record, key) && record[key] !== undefined
}

export function resolveLinkOrUnlinkKey(
    snakeKey: string,
    obj: Record<string, unknown>,
    result: Record<string, unknown>,
    isLinkMethod: boolean
): string {
    if (
        (snakeKey === 'source' || snakeKey === 'source_id' || snakeKey === 'from_id') &&
        !hasDefinedKey(obj, 'from_entry_id') &&
        !hasDefinedKey(result, 'from_entry_id')
    ) {
        return 'from_entry_id'
    }
    if (
        (snakeKey === 'target' || snakeKey === 'target_id' || snakeKey === 'to_id' || snakeKey === 'dest') &&
        !hasDefinedKey(obj, 'to_entry_id') &&
        !hasDefinedKey(result, 'to_entry_id')
    ) {
        return 'to_entry_id'
    }
    if (
        (snakeKey === 'type' || snakeKey === 'rel') &&
        !hasDefinedKey(obj, 'relationship_type') &&
        !hasDefinedKey(result, 'relationship_type')
    ) {
        return 'relationship_type'
    }
    if (
        isLinkMethod &&
        (snakeKey === 'notes' || snakeKey === 'message' || snakeKey === 'text') &&
        !hasDefinedKey(obj, 'description') &&
        !hasDefinedKey(result, 'description')
    ) {
        return 'description'
    }
    return snakeKey
}
