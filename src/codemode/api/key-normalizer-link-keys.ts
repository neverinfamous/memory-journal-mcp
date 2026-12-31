/**
 * Link/unlink parameter alias resolution and fail-closed camel/snake conflict guards
 * for Code Mode key normalization.
 */

import { sameScopeFieldValue } from '../normalizers/project-alias-helpers.js'
import { isRecord } from '../normalizers/shared-utils.js'
import { classifyControlFlagAlias, type ControlFlagAliasInfo } from '../../utils/use-test-db-key.js'
import { toSnakeCaseKey } from '../../utils/snake-case-key.js'

const FORBIDDEN_DYNAMIC_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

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

// [INVARIANT] Tri-state: 'keep-camel' preserves conflicting defined camel aliases for strict Zod fail-closed checks; 'skip-camel' drops matching/undefined aliases; 'none' falls through. Maps project_id -> project_number and workspace -> workspace_id.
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
    const objExistingVal =
        Object.hasOwn(obj, snakeKey) && obj[snakeKey] !== undefined
            ? obj[snakeKey]
            : isScopeSlot && Object.hasOwn(obj, scopeKind) && obj[scopeKind] !== undefined
              ? obj[scopeKind]
              : undefined
    if (objExistingVal !== undefined) {
        if (value === undefined) return 'skip-camel'
        if (isScopeSlot) {
            return !sameScopeFieldValue(scopeKind, objExistingVal, value) ? 'keep-camel' : 'skip-camel'
        }
        return !sameConfigSlotValue(objExistingVal, value) ? 'keep-camel' : 'skip-camel'
    }
    const existingResultVal =
        Object.hasOwn(result, snakeKey) && result[snakeKey] !== undefined
            ? result[snakeKey]
            : isScopeSlot && Object.hasOwn(result, scopeKind) && result[scopeKind] !== undefined
              ? result[scopeKind]
              : undefined
    if (existingResultVal !== undefined) {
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

/**
 * Preserve non-boolean or conflicting control-flag (`readonly`, `dry_run`, `use_test_db`)
 * alias values across merges/unwraps so downstream validation fails closed.
 */
export function preserveControlFlagAlias(
    result: Record<string, unknown>,
    flagInfo: ControlFlagAliasInfo,
    value: unknown
): boolean {
    if (value === undefined) return true
    const { canonical, secondary } = flagInfo
    const existing = result[canonical]
    if (existing === undefined) {
        result[canonical] = value
        return true
    }
    const canRecordConflict =
        result[secondary] === undefined ||
        (typeof existing === 'boolean' && result[secondary] === existing)
    if (
        canRecordConflict &&
        (typeof existing !== 'boolean' || typeof value !== 'boolean' || existing !== value)
    ) {
        result[secondary] = value
    }
    return true
}

// [INVARIANT] Spill conflicting values to filter_${snakeK} (or raw camel key) instead of overwriting result[snakeK] so strict Zod fails closed.
function recordFilterEntry(
    result: Record<string, unknown>,
    rawKey: string,
    snakeK: string,
    value: unknown
): void {
    if (!Object.hasOwn(result, snakeK) || (result[snakeK] === undefined && value !== undefined)) {
        result[snakeK] = value
        return
    }
    if (value === undefined || result[snakeK] === value) return
    if (rawKey !== snakeK && !FORBIDDEN_DYNAMIC_KEYS.has(rawKey)) {
        result[rawKey] = value
    } else {
        const conflictKey = `filter_${snakeK}`
        if (!FORBIDDEN_DYNAMIC_KEYS.has(conflictKey)) {
            result[conflictKey] = value
        }
    }
}

export function flattenFilterObject(result: Record<string, unknown>): void {
    if (!Object.hasOwn(result, 'filter') || !isRecord(result['filter'])) return
    const filterObj = result['filter']
    for (const k in filterObj) {
        if (!Object.hasOwn(filterObj, k) || FORBIDDEN_DYNAMIC_KEYS.has(k)) continue
        const v = filterObj[k]
        const rawFlag = classifyControlFlagAlias(k)
        if (rawFlag === 'overpadded') {
            if (v !== undefined) result[k] = v
            continue
        }
        if (rawFlag !== 'none') {
            preserveControlFlagAlias(result, rawFlag, v)
            continue
        }
        let snakeK = toSnakeCaseKey(k)
        if (
            snakeK === 'id' &&
            filterObj['entry_id'] === undefined &&
            filterObj['entryId'] === undefined &&
            result['entry_id'] === undefined
        ) {
            snakeK = 'entry_id'
        }
        if (
            (snakeK === 'project' || snakeK === 'project_id' || snakeK === 'proj') &&
            filterObj['project_number'] === undefined &&
            filterObj['projectNumber'] === undefined &&
            result['project_number'] === undefined
        ) {
            snakeK = 'project_number'
        }
        if (FORBIDDEN_DYNAMIC_KEYS.has(snakeK)) continue
        if (k !== snakeK && Object.hasOwn(filterObj, snakeK) && filterObj[snakeK] !== undefined) {
            const siblingVal = filterObj[snakeK]
            if (v === undefined || siblingVal === v) continue
            result[k] = v
            continue
        }
        recordFilterEntry(result, k, snakeK, v)
    }
    delete result['filter']
}

// [INVARIANT] Clones without mutating container and spills outer-vs-nested conflicts to ${containerKey}_${k} so strict Zod fails closed.
export function unwrapNestedEntryOrFilterRecord(
    container: Record<string, unknown>,
    containerKey: 'entry' | 'filter'
): Record<string, unknown> {
    const nested = container[containerKey]
    if (!isRecord(nested)) return container
    const cloned: Record<string, unknown> = {}
    const outerSnakeVals = new Map<string, unknown>()
    for (const existingKey in container) {
        if (
            !Object.hasOwn(container, existingKey) ||
            existingKey === containerKey ||
            FORBIDDEN_DYNAMIC_KEYS.has(existingKey)
        ) {
            continue
        }
        const existingVal = container[existingKey]
        cloned[existingKey] = existingVal
        if (existingVal !== undefined) outerSnakeVals.set(toSnakeCaseKey(existingKey), existingVal)
    }
    for (const k in nested) {
        if (!Object.hasOwn(nested, k) || FORBIDDEN_DYNAMIC_KEYS.has(k)) continue
        const v = nested[k]
        if (v === undefined) continue
        const rawFlag = classifyControlFlagAlias(k)
        if (rawFlag === 'overpadded') {
            cloned[k] = v
            continue
        }
        if (rawFlag !== 'none') {
            preserveControlFlagAlias(cloned, rawFlag, v)
            continue
        }
        const snakeK = toSnakeCaseKey(k)
        if (outerSnakeVals.has(snakeK)) {
            if (outerSnakeVals.get(snakeK) !== v) {
                const targetKey = `${containerKey}_${k}`
                if (!FORBIDDEN_DYNAMIC_KEYS.has(targetKey)) cloned[targetKey] = v
            }
            continue
        }
        if (k !== snakeK && Object.hasOwn(nested, snakeK) && nested[snakeK] !== undefined) {
            if (nested[snakeK] !== v) cloned[k] = v
            continue
        }
        if (!Object.hasOwn(cloned, k) || cloned[k] === undefined) cloned[k] = v
    }
    return cloned
}
