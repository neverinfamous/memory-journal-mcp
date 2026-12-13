/**
 * Link/unlink parameter alias resolution and fail-closed camel/snake conflict guards
 * for Code Mode key normalization.
 */

import { sameScopeFieldValue } from '../normalizers/project-alias-helpers.js'

export const UPDATE_CONFIG_CONFLICT_SNAKE_KEYS = new Set([
    'tool_filter',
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
])

export function shouldPreserveConflictingCamelAlias(
    key: string,
    snakeKey: string,
    value: unknown,
    obj: Record<string, unknown>,
    result: Record<string, unknown>
): 'keep-camel' | 'skip-camel' | 'none' {
    if (key === snakeKey) return 'none'
    const hasSnakeInObj = Object.hasOwn(obj, snakeKey) && obj[snakeKey] !== undefined
    if (hasSnakeInObj) {
        if (value === undefined) return 'skip-camel'
        const scopeKind = snakeKey === 'project_id' ? 'project_number' : snakeKey
        if (
            (scopeKind === 'workspace_id' || scopeKind === 'project_number') &&
            !sameScopeFieldValue(scopeKind, obj[snakeKey], value)
        ) {
            return 'keep-camel'
        }
        if (UPDATE_CONFIG_CONFLICT_SNAKE_KEYS.has(snakeKey) && !Object.is(obj[snakeKey], value)) {
            return 'keep-camel'
        }
        return 'skip-camel'
    }
    if (
        UPDATE_CONFIG_CONFLICT_SNAKE_KEYS.has(snakeKey) &&
        Object.hasOwn(result, snakeKey) &&
        result[snakeKey] !== undefined
    ) {
        return value !== undefined && !Object.is(result[snakeKey], value) ? 'keep-camel' : 'skip-camel'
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
