/**
 * Recursive camelCase -> snake_case normalization for MCP ingress tool arguments,
 * preserving colliding boolean/scope aliases for fail-closed downstream validation.
 */

import { classifyControlFlagAlias } from '../../../utils/use-test-db-key.js'
import { toSnakeCaseKey } from '../../../utils/snake-case-key.js'

export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
export const OPAQUE_ANY_DEPTH_KEYS = new Set(['auto_context', 'prompt'])

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sameSlotValue(a: unknown, b: unknown): boolean {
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

interface AliasConflictIndex {
    readonly slotValues: Map<string, { first: unknown; conflict: boolean }>
    readonly flagValues: Map<string, { first: unknown; conflict: boolean; count: number }>
    readonly hasOverpaddedFlag: boolean
}

function buildAliasConflictIndex(obj: Record<string, unknown>): AliasConflictIndex {
    const slotValues = new Map<string, { first: unknown; conflict: boolean }>()
    const flagValues = new Map<string, { first: unknown; conflict: boolean; count: number }>()
    let hasOverpaddedFlag = false
    for (const rk in obj) {
        if (!Object.hasOwn(obj, rk)) continue
        const rv = obj[rk]
        if (rv === undefined) continue
        const flagInfo = classifyControlFlagAlias(rk)
        if (flagInfo === 'overpadded') {
            hasOverpaddedFlag = true
        } else if (flagInfo !== 'none') {
            const entry = flagValues.get(flagInfo.kind)
            if (entry === undefined) {
                flagValues.set(flagInfo.kind, { first: rv, conflict: typeof rv !== 'boolean', count: 1 })
            } else {
                entry.count += 1
                if (typeof rv !== 'boolean' || typeof entry.first !== 'boolean' || entry.first !== rv) {
                    entry.conflict = true
                }
            }
        }
        const snake = toSnakeCaseKey(rk)
        if (ALIAS_CONFLICT_SLOTS.has(snake)) {
            const entry = slotValues.get(snake)
            if (entry === undefined) {
                slotValues.set(snake, { first: rv, conflict: false })
            } else if (!sameSlotValue(entry.first, rv)) {
                entry.conflict = true
            }
        }
    }
    return { slotValues, flagValues, hasOverpaddedFlag }
}

function isCanonicalControlFlag(
    k: string,
    v: unknown,
    flagInfo: ReturnType<typeof classifyControlFlagAlias>,
    conflictIndex: AliasConflictIndex
): boolean {
    if (flagInfo === 'none' || flagInfo === 'overpadded' || k !== flagInfo.canonical || typeof v !== 'boolean') {
        return false
    }
    if (conflictIndex.hasOverpaddedFlag) return false
    return (conflictIndex.flagValues.get(flagInfo.kind)?.count ?? 0) <= 1
}

function handleControlFlagKey(
    newObj: Record<string, unknown>,
    k: string,
    v: unknown,
    conflictIndex: AliasConflictIndex,
    flagInfo: ReturnType<typeof classifyControlFlagAlias>
): boolean {
    if (flagInfo === 'none') return false
    if (flagInfo === 'overpadded') {
        if (v !== undefined) newObj[k] = v
        return true
    }
    if (v === undefined) return false
    const hasConflict = conflictIndex.flagValues.get(flagInfo.kind)?.conflict === true
    if (hasConflict) {
        const { canonical, secondary } = flagInfo
        if (newObj[canonical] === undefined) newObj[canonical] = v
        else if (typeof v !== 'boolean' || newObj[canonical] !== v) newObj[secondary] = v
        return true
    }
    const snakeKey = toSnakeCaseKey(k)
    if (snakeKey.length > 64) {
        if (newObj[flagInfo.canonical] === undefined) newObj[flagInfo.canonical] = v
        return true
    }
    return false
}

const ALIAS_CONFLICT_SLOTS: ReadonlyMap<string, readonly [string, string]> = new Map([
    ['workspace_id', ['workspace_id', 'workspaceId']],
    ['workspace', ['workspace', 'Workspace']],
    ['project_number', ['project_number', 'projectNumber']],
    ['project_id', ['project_id', 'projectId']],
    ['target_workspace_id', ['target_workspace_id', 'targetWorkspaceId']],
    ['target_project_number', ['target_project_number', 'targetProjectNumber']],
    ['cross_workspace_only', ['cross_workspace_only', 'crossWorkspaceOnly']],
    ['sort_by', ['sort_by', 'sortBy']],
    ['max_count', ['max_count', 'maxCount']],
    ['tech_debt_audit', ['tech_debt_audit', 'techDebtAudit']],
    ['entry_id', ['entry_id', 'entryId']],
    ['entry_ids', ['entry_ids', 'entryIds']],
    ['id', ['id', 'Id']],
    ['ids', ['ids', 'Ids']],
    ['status_filter', ['status_filter', 'statusFilter']],
    ['query_id', ['query_id', 'queryId']],
    ['include_invalidated', ['include_invalidated', 'includeInvalidated']],
    ['include_downstream_impact', ['include_downstream_impact', 'includeDownstreamImpact']],
    ['max_content_bytes', ['max_content_bytes', 'maxContentBytes']],
    ['session_id', ['session_id', 'sessionId']],
    ['summary_only', ['summary_only', 'summaryOnly']],
    ['item_limit', ['item_limit', 'itemLimit']],
    ['item_id', ['item_id', 'itemId']],
    ['target_status', ['target_status', 'targetStatus']],
    ['issue_number', ['issue_number', 'issueNumber']],
    ['tool_filter', ['tool_filter', 'toolFilter']],
    ['filter', ['filter', 'Filter']],
    ['briefing_entries', ['briefing_entries', 'briefingEntries']],
    ['briefing_commits', ['briefing_commits', 'briefingCommits']],
    ['briefing_importance_threshold', ['briefing_importance_threshold', 'briefingImportanceThreshold']],
    ['briefing_insights', ['briefing_insights', 'briefingInsights']],
    ['briefing_summaries', ['briefing_summaries', 'briefingSummaries']],
    ['briefing_include_team', ['briefing_include_team', 'briefingIncludeTeam']],
    ['briefing_issues', ['briefing_issues', 'briefingIssues']],
    ['briefing_prs', ['briefing_prs', 'briefingPrs']],
    ['briefing_pr_count', ['briefing_pr_count', 'briefingPrCount']],
    ['briefing_pr_status', ['briefing_pr_status', 'briefingPrStatus']],
    ['briefing_milestones', ['briefing_milestones', 'briefingMilestones']],
    ['briefing_workflows', ['briefing_workflows', 'briefingWorkflows']],
    ['briefing_workflow_status', ['briefing_workflow_status', 'briefingWorkflowStatus']],
    ['briefing_copilot', ['briefing_copilot', 'briefingCopilot']],
    ['briefing_graph', ['briefing_graph', 'briefingGraph']],
    ['audit_kind', ['audit_kind', 'auditKind']],
    ['scope_paths', ['scope_paths', 'scopePaths']],
    ['head_sha', ['head_sha', 'headSha']],
    ['pass_count', ['pass_count', 'passCount']],
    ['open_counts', ['open_counts', 'openCounts']],
    ['fixed_counts', ['fixed_counts', 'fixedCounts']],
    ['model_id', ['model_id', 'modelId']],
    ['audited_at', ['audited_at', 'auditedAt']],
    ['auto_index', ['auto_index', 'autoIndex']],
    ['auto_version', ['auto_version', 'autoVersion']],
    ['include_archived', ['include_archived', 'includeArchived']],
    ['include_relationships', ['include_relationships', 'includeRelationships']],
    ['from_entry_id', ['from_entry_id', 'fromEntryId']],
    ['to_entry_id', ['to_entry_id', 'toEntryId']],
    ['relationship_type', ['relationship_type', 'relationshipType']],
    ['audit_profile', ['audit_profile', 'auditProfile']],
    ['audit_matchers', ['audit_matchers', 'auditMatchers']],
])

function preserveCamelSnakeAliasConflict(
    obj: Record<string, unknown>,
    newObj: Record<string, unknown>,
    k: string,
    snakeKey: string,
    v: unknown,
    depth: number,
    conflictIndex: AliasConflictIndex,
    isOpaque: boolean
): boolean {
    if (v === undefined) return false
    const slot = ALIAS_CONFLICT_SLOTS.get(snakeKey)
    if (slot === undefined) return false
    const [primary, secondary] = slot
    const hasConflict = conflictIndex.slotValues.get(snakeKey)?.conflict === true
    if (!hasConflict) return false
    const hasDefinedPrimary = Object.hasOwn(obj, primary) && obj[primary] !== undefined
    const normalizedVal = isOpaque ? v : deepCamelToSnake(v, depth + 1)
    if (k === primary) {
        newObj[primary] = normalizedVal
    } else if (!hasDefinedPrimary && newObj[primary] === undefined) {
        newObj[primary] = normalizedVal
    } else if (
        !(hasDefinedPrimary && sameSlotValue(v, obj[primary])) &&
        (newObj[secondary] === undefined || !sameSlotValue(v, newObj[primary]))
    ) {
        newObj[secondary] = normalizedVal
    }
    return true
}

function cloneCleanPrefix(
    obj: Record<string, unknown>,
    stopBeforeKey: string
): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const pk in obj) {
        if (pk === stopBeforeKey) break
        if (!Object.hasOwn(obj, pk) || FORBIDDEN_KEYS.has(pk)) continue
        out[pk] = obj[pk]
    }
    return out
}

function deepCamelToSnakeArray(arr: unknown[], depth: number): unknown[] {
    let outArr: unknown[] | undefined
    for (let i = 0; i < arr.length; i++) {
        const item: unknown = arr[i]
        const next = deepCamelToSnake(item, depth + 1)
        if (next !== item) {
            outArr ??= arr.slice()
            outArr[i] = next
        }
    }
    return outArr ?? arr
}

/**
 * [INVARIANT] Recursively normalize camelCase/PascalCase keys to snake_case while honoring
 * explicit `snake_case` precedence, undefined collisions, opaque bags, raw+snake `FORBIDDEN_KEYS`
 * stripping, `depth > 12` cap, and `depth <= 2` colliding-alias preservation for fail-closed Zod rejection.
 */
export function deepCamelToSnake(
    obj: unknown,
    depth = 0,
    opaqueTopLevelKeys?: ReadonlySet<string>
): unknown {
    if (depth > 12) return obj
    if (Array.isArray(obj)) return deepCamelToSnakeArray(obj, depth)
    if (!isPlainRecord(obj)) return obj

    let newObj: Record<string, unknown> | undefined
    let conflictIndex: AliasConflictIndex | undefined
    for (const k in obj) {
        if (!Object.hasOwn(obj, k)) continue
        const v = obj[k]
        if (FORBIDDEN_KEYS.has(k)) {
            newObj ??= cloneCleanPrefix(obj, k)
            continue
        }
        if (depth <= 2) {
            const flagInfo = classifyControlFlagAlias(k)
            if (flagInfo !== 'none') conflictIndex ??= buildAliasConflictIndex(obj)
            if (flagInfo !== 'none' && conflictIndex !== undefined && !isCanonicalControlFlag(k, v, flagInfo, conflictIndex)) {
                newObj ??= cloneCleanPrefix(obj, k)
                if (handleControlFlagKey(newObj, k, v, conflictIndex, flagInfo)) continue
            }
        }
        const snakeKey = toSnakeCaseKey(k)
        if (FORBIDDEN_KEYS.has(snakeKey)) {
            newObj ??= cloneCleanPrefix(obj, k)
            continue
        }
        const isOpaque =
            OPAQUE_ANY_DEPTH_KEYS.has(snakeKey) ||
            (depth === 0 && opaqueTopLevelKeys?.has(snakeKey) === true)
        if (depth <= 2 && k !== snakeKey && ALIAS_CONFLICT_SLOTS.has(snakeKey)) {
            newObj ??= cloneCleanPrefix(obj, k)
            conflictIndex ??= buildAliasConflictIndex(obj)
            if (preserveCamelSnakeAliasConflict(obj, newObj, k, snakeKey, v, depth, conflictIndex, isOpaque)) {
                continue
            }
        }
        if (k !== snakeKey && Object.hasOwn(obj, snakeKey) && obj[snakeKey] !== undefined) {
            newObj ??= cloneCleanPrefix(obj, k)
            continue
        }
        if (
            v === undefined &&
            newObj !== undefined &&
            Object.hasOwn(newObj, snakeKey) &&
            newObj[snakeKey] !== undefined
        ) {
            continue
        }
        if (
            k !== snakeKey &&
            v === undefined &&
            (Object.hasOwn(obj, snakeKey) || (newObj !== undefined && Object.hasOwn(newObj, snakeKey)))
        ) {
            newObj ??= cloneCleanPrefix(obj, k)
            continue
        }
        const nextVal = isOpaque ? v : deepCamelToSnake(v, depth + 1)
        if (k !== snakeKey || nextVal !== v) {
            newObj ??= cloneCleanPrefix(obj, k)
        }
        if (newObj !== undefined) {
            newObj[snakeKey] = nextVal
        }
    }
    return newObj ?? obj
}
