import type { Statement } from 'better-sqlite3'
import type {
    EntryFeedbackDetail,
    FeedbackSummary,
    RecordEntryFeedbackInput,
    RecordEntryFeedbackResult,
} from '../../../types/index.js'
import { ResourceNotFoundError, ValidationError } from '../../../types/errors.js'
import { activeProjectRegistry, exactRegistryKey } from '../../../utils/write-scope.js'
import {
    effectiveWorkspace,
    normalizeDateRangeEnd,
    normalizeDateRangeStart,
} from '../../workspace-scope.js'
import {
    bucketInParams,
    runImmediateWriteTx,
    SCOPED_IN_PARAM_BUCKETS,
} from '../row-helpers.js'
import type { EntriesSharedContext } from './shared.js'

const MAX_FEEDBACK_COUNTER = 1_000_000
const MAX_FEEDBACK_BATCH_IDS = 50
const FEEDBACK_MAX_SHIFT = 0.15
const FEEDBACK_SMOOTHING_K = 3.0
const QUERY_ID_HEX_RE = /^[a-f0-9]{16}$/

export const EMPTY_FEEDBACK_SUMMARY: FeedbackSummary = Object.freeze({
    ratedEntries: 0,
    totalUseful: 0,
    totalNotUseful: 0,
    netPositiveEntries: 0,
    netNegativeEntries: 0,
})

function round2(n: number): number {
    return Math.round(n * 100) / 100
}

/**
 * [INTENT] Compute a smooth, bounded importance multiplier in `(0.85, 1.15)` (`1.0` at `net === 0`)
 * from cumulative recall usefulness ratings (`net = usefulCount - notUsefulCount`).
 */
export function computeFeedbackMultiplier(usefulCount: number, notUsefulCount: number): number {
    const net = usefulCount - notUsefulCount
    if (net === 0) return 1.0
    return 1.0 + FEEDBACK_MAX_SHIFT * (net / (Math.abs(net) + FEEDBACK_SMOOTHING_K))
}

/**
 * [INVARIANT] Exact SQL mirror of `computeFeedbackMultiplier` so SQLite `ORDER BY importanceScore`
 * and `WHERE importance_score < ?` evaluate the identical floating-point multiplier before `ROUND(..., 2)`.
 */
export function buildFeedbackMultiplierSql(alias: 'ef' = 'ef'): string {
    if (alias !== 'ef') {
        throw new ValidationError(`Disallowed feedback table alias: ${String(alias)}`)
    }
    const netExpr = `(COALESCE(${alias}.useful_count, 0) - COALESCE(${alias}.not_useful_count, 0))`
    return `(1.0 + ${String(FEEDBACK_MAX_SHIFT)} * (${netExpr} * 1.0 / (ABS(${netExpr}) + (${String(FEEDBACK_SMOOTHING_K)} * 1.0))))`
}

function deduplicateValidatedFeedbackIds(entryIds: readonly number[]): number[] {
    const unique: number[] = []
    const seen = new Set<number>()
    for (const id of entryIds) {
        if (!Number.isSafeInteger(id) || id <= 0) {
            throw new ValidationError('entry_ids must contain only positive safe integers.')
        }
        if (!seen.has(id)) {
            seen.add(id)
            unique.push(id)
        }
    }
    if (unique.length === 0 || unique.length > MAX_FEEDBACK_BATCH_IDS) {
        throw new ValidationError(
            `entry_ids must contain between 1 and ${String(MAX_FEEDBACK_BATCH_IDS)} entry IDs.`
        )
    }
    return unique
}

interface VerifiedEntryScopeRow {
    id: number
    workspace_id: string
}

interface FeedbackRow {
    entry_id: number
    useful_count: number
    not_useful_count: number
    last_query_id: string | null
    last_feedback_at: string
}

function mapFeedbackRow(row: FeedbackRow, includeEntryId: boolean): EntryFeedbackDetail {
    const netScore = row.useful_count - row.not_useful_count
    const multiplier = round2(computeFeedbackMultiplier(row.useful_count, row.not_useful_count))
    const safeQueryId =
        row.last_query_id !== null && QUERY_ID_HEX_RE.test(row.last_query_id)
            ? row.last_query_id
            : null
    return {
        ...(includeEntryId ? { entryId: row.entry_id } : {}),
        usefulCount: row.useful_count,
        notUsefulCount: row.not_useful_count,
        netScore,
        multiplier,
        lastQueryId: safeQueryId,
        lastFeedbackAt: row.last_feedback_at,
    }
}

/**
 * Hydrate an `EntryFeedbackDetail` directly from `calculateImportance`'s `LEFT JOIN entry_feedback` row
 * so `get_entry_by_id` avoids a second SQLite query when `fb_entry_id` is NULL or present.
 */
export function hydrateFeedbackDetailFromRow(
    row: Record<string, unknown>
): EntryFeedbackDetail | null {
    if (typeof row['fb_entry_id'] !== 'number') return null
    const useful = typeof row['useful_count'] === 'number' ? row['useful_count'] : 0
    const notUseful = typeof row['not_useful_count'] === 'number' ? row['not_useful_count'] : 0
    return mapFeedbackRow(
        {
            entry_id: row['fb_entry_id'],
            useful_count: useful,
            not_useful_count: notUseful,
            last_query_id: typeof row['fb_last_query_id'] === 'string' ? row['fb_last_query_id'] : null,
            last_feedback_at: typeof row['fb_last_feedback_at'] === 'string' ? row['fb_last_feedback_at'] : '',
        },
        false
    )
}

function verifyActiveEntryScopes(
    db: EntriesSharedContext['db'],
    uniqueIds: readonly number[],
    targetWorkspace: string,
    collateSql: string,
    projectNumber: number | undefined
): Map<number, string> {
    const hasProject = projectNumber !== undefined
    const verifiedWorkspaceById = new Map<number, string>()
    for (const { placeholders, params } of bucketInParams(uniqueIds, SCOPED_IN_PARAM_BUCKETS)) {
        const sql = `
            SELECT id, workspace_id
            FROM memory_journal
            WHERE deleted_at IS NULL
              AND workspace_id = ?${collateSql}
              ${hasProject ? 'AND project_number = ?' : ''}
              AND id IN (${placeholders})
        `
        const queryParams: unknown[] = hasProject
            ? [targetWorkspace, projectNumber, ...params]
            : [targetWorkspace, ...params]
        const rows = db.prepare<unknown[], VerifiedEntryScopeRow>(sql).all(...queryParams)
        for (const row of rows) {
            verifiedWorkspaceById.set(row.id, row.workspace_id)
        }
    }

    if (verifiedWorkspaceById.size !== uniqueIds.length) {
        const missingIds = uniqueIds.filter((id) => !verifiedWorkspaceById.has(id))
        const label = missingIds.map((id) => `#${String(id)}`).join(', ')
        throw new ResourceNotFoundError(
            'Journal entry',
            label,
            `Verify entry IDs (${label}) exist and belong to workspace '${targetWorkspace}'${hasProject ? ` (project_number ${String(projectNumber)})` : ''}.`
        )
    }
    return verifiedWorkspaceById
}

function resetVerifiedFeedbackRows(
    db: EntriesSharedContext['db'],
    uniqueIds: readonly number[]
): RecordEntryFeedbackResult {
    let resetCount = 0
    for (const { placeholders, params } of bucketInParams(uniqueIds, SCOPED_IN_PARAM_BUCKETS)) {
        const delRes = db
            .prepare(`DELETE FROM entry_feedback WHERE entry_id IN (${placeholders})`)
            .run(...params)
        resetCount += delRes.changes
    }
    return {
        action: 'reset',
        recordedCount: 0,
        resetCount,
        entries: uniqueIds.map((id) => ({
            entryId: id,
            usefulCount: 0,
            notUsefulCount: 0,
            netScore: 0,
            multiplier: 1.0,
        })),
    }
}

function upsertVerifiedFeedbackRows(
    db: EntriesSharedContext['db'],
    uniqueIds: readonly number[],
    verifiedWorkspaceById: ReadonlyMap<number, string>,
    targetWorkspace: string,
    useful: boolean,
    queryId: string | undefined
): RecordEntryFeedbackResult {
    const usefulDelta = useful ? 1 : 0
    const notUsefulDelta = useful ? 0 : 1
    const nowIso = new Date().toISOString()
    const queryIdParam = queryId ?? null
    const upsertStmt = db.prepare<unknown[], FeedbackRow>(`
        INSERT INTO entry_feedback (
            entry_id, workspace_id, useful_count, not_useful_count, last_query_id, last_feedback_at
        )
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(entry_id) DO UPDATE SET
            workspace_id = excluded.workspace_id,
            useful_count = MIN(${String(MAX_FEEDBACK_COUNTER)}, entry_feedback.useful_count + excluded.useful_count),
            not_useful_count = MIN(${String(MAX_FEEDBACK_COUNTER)}, entry_feedback.not_useful_count + excluded.not_useful_count),
            last_query_id = COALESCE(excluded.last_query_id, entry_feedback.last_query_id),
            last_feedback_at = excluded.last_feedback_at
        RETURNING entry_id, useful_count, not_useful_count, last_query_id, last_feedback_at
    `)

    const entries: EntryFeedbackDetail[] = []
    for (const id of uniqueIds) {
        const storedWs = verifiedWorkspaceById.get(id) ?? targetWorkspace
        const row = upsertStmt.get(id, storedWs, usefulDelta, notUsefulDelta, queryIdParam, nowIso)
        if (row !== undefined) {
            entries.push(mapFeedbackRow(row, true))
        }
    }
    return {
        action: 'recorded',
        recordedCount: entries.length,
        resetCount: 0,
        entries,
    }
}

/**
 * [SIDE-EFFECT] Atomically verifies active workspace/project ownership for every ID in `entryIds`
 * inside a `BEGIN IMMEDIATE` transaction and either upserts (`useful: boolean`) or resets (`reset: true`)
 * `entry_feedback` rows, failing closed (`0` mutations) if any ID is missing or out of scope.
 */
export function recordEntryFeedback(
    context: EntriesSharedContext,
    input: RecordEntryFeedbackInput
): RecordEntryFeedbackResult {
    const { db } = context
    const uniqueIds = deduplicateValidatedFeedbackIds(input.entryIds)
    const rawWs = effectiveWorkspace(input.workspaceId)
    if (rawWs === '*' || rawWs.trim() === '') {
        throw new ValidationError(
            "record_search_feedback requires a concrete workspace_id ('*' is not permitted)."
        )
    }
    if (
        input.projectNumber !== undefined &&
        (!Number.isSafeInteger(input.projectNumber) || input.projectNumber <= 0)
    ) {
        throw new ValidationError('project_number must be a positive safe integer.')
    }
    const isReset = input.reset === true
    if (isReset && input.useful !== undefined) {
        throw new ValidationError("Cannot combine 'reset: true' with 'useful'.")
    }
    if (!isReset && typeof input.useful !== 'boolean') {
        throw new ValidationError("Either boolean 'useful' or 'reset: true' must be provided.")
    }
    if (input.queryId !== undefined && !QUERY_ID_HEX_RE.test(input.queryId)) {
        throw new ValidationError('query_id must be a 16-character lowercase hex string.')
    }

    const registry = activeProjectRegistry(context.config?.projectRegistry, context.config)
    const canonicalCaller = exactRegistryKey(rawWs, registry)
    const targetWorkspace = canonicalCaller ?? rawWs
    const collateSql = canonicalCaller !== undefined ? ' COLLATE NOCASE' : ''

    return runImmediateWriteTx(db, () => {
        const verifiedWorkspaceById = verifyActiveEntryScopes(
            db,
            uniqueIds,
            targetWorkspace,
            collateSql,
            input.projectNumber
        )
        if (isReset) {
            return resetVerifiedFeedbackRows(db, uniqueIds)
        }
        return upsertVerifiedFeedbackRows(
            db,
            uniqueIds,
            verifiedWorkspaceById,
            targetWorkspace,
            input.useful === true,
            input.queryId
        )
    })
}

/**
 * Read single-entry recall feedback state when an active entry and feedback row exist in scope.
 */
export function getEntryFeedback(
    context: EntriesSharedContext,
    entryId: number,
    workspaceId = 'default'
): EntryFeedbackDetail | null {
    if (!Number.isSafeInteger(entryId) || entryId <= 0) return null
    const { db } = context
    const rawWs = effectiveWorkspace(workspaceId)
    const scoped = rawWs !== '*'
    const registry = activeProjectRegistry(context.config?.projectRegistry, context.config)
    const canonicalWs = scoped ? exactRegistryKey(rawWs, registry) : undefined
    const targetWs = canonicalWs ?? rawWs
    const collateSql = canonicalWs !== undefined ? ' COLLATE NOCASE' : ''

    const sql = `
        SELECT ef.entry_id, ef.useful_count, ef.not_useful_count, ef.last_query_id, ef.last_feedback_at
        FROM entry_feedback ef
        CROSS JOIN memory_journal m ON m.id = ef.entry_id
        WHERE ef.entry_id = ?
          AND m.deleted_at IS NULL
          ${scoped ? `AND m.workspace_id = ?${collateSql}` : ''}
    `
    const row = scoped
        ? db.prepare<unknown[], FeedbackRow>(sql).get(entryId, targetWs)
        : db.prepare<unknown[], FeedbackRow>(sql).get(entryId)
    return row !== undefined ? mapFeedbackRow(row, false) : null
}

interface FeedbackStatsRow {
    entry_id: number
    useful_count: number
    not_useful_count: number
}

const feedbackStatsStmtCache = new WeakMap<
    EntriesSharedContext['db'],
    Map<number, Statement<unknown[], FeedbackStatsRow>>
>()

/**
 * Batched `entry_feedback` loader used by `loadImportanceStats`.
 */
export function loadFeedbackStatsChunk(
    db: EntriesSharedContext['db'],
    marks: string,
    bucket: readonly number[],
    onRow: (entryId: number, usefulCount: number, notUsefulCount: number) => void
): void {
    let byLen = feedbackStatsStmtCache.get(db)
    if (byLen === undefined) {
        byLen = new Map()
        feedbackStatsStmtCache.set(db, byLen)
    }
    let stmt = byLen.get(bucket.length)
    if (stmt === undefined) {
        stmt = db.prepare<unknown[], FeedbackStatsRow>(
            `SELECT entry_id, useful_count, not_useful_count FROM entry_feedback WHERE entry_id IN (${marks})`
        )
        byLen.set(bucket.length, stmt)
    }
    const rows = stmt.all(...bucket)
    for (const row of rows) {
        onRow(row.entry_id, row.useful_count, row.not_useful_count)
    }
}

/**
 * Workspace/project/date-scoped recall feedback aggregate for `get_statistics` / `team_get_statistics`.
 * [INVARIANT] Filters `ef.workspace_id = ?` on `CROSS JOIN memory_journal m` when scoped so SQLite
 * probes `idx_entry_feedback_ws` -> `INTEGER PRIMARY KEY` with zero full-table scans.
 */
export function getFeedbackSummary(
    db: EntriesSharedContext['db'],
    scopeId: string,
    startDate?: string,
    endDate?: string,
    projectNumber?: number
): FeedbackSummary {
    if (projectNumber !== undefined && (!Number.isSafeInteger(projectNumber) || projectNumber <= 0)) {
        return { ...EMPTY_FEEDBACK_SUMMARY }
    }
    const conds: string[] = []
    const params: unknown[] = []
    if (scopeId !== '*') {
        conds.push('ef.workspace_id = ?', 'm.workspace_id = ?')
        params.push(scopeId, scopeId)
    }
    conds.push('m.deleted_at IS NULL')
    if (projectNumber !== undefined) {
        conds.push('m.project_number = ?')
        params.push(projectNumber)
    }
    if (startDate !== undefined && startDate !== '') {
        conds.push('m.timestamp >= ?')
        params.push(normalizeDateRangeStart(startDate))
    }
    if (endDate !== undefined && endDate !== '') {
        conds.push('m.timestamp <= ?')
        params.push(normalizeDateRangeEnd(endDate))
    }

    const row = db
        .prepare<
            unknown[],
            {
                rated_entries: number
                total_useful: number
                total_not_useful: number
                net_positive: number
                net_negative: number
            }
        >(
            `SELECT
                COUNT(*) AS rated_entries,
                COALESCE(SUM(ef.useful_count), 0) AS total_useful,
                COALESCE(SUM(ef.not_useful_count), 0) AS total_not_useful,
                COALESCE(SUM(CASE WHEN ef.useful_count > ef.not_useful_count THEN 1 ELSE 0 END), 0) AS net_positive,
                COALESCE(SUM(CASE WHEN ef.not_useful_count > ef.useful_count THEN 1 ELSE 0 END), 0) AS net_negative
             FROM entry_feedback ef
             CROSS JOIN memory_journal m ON m.id = ef.entry_id
             WHERE ${conds.join(' AND ')}`
        )
        .get(...params)

    if (row === undefined) {
        return { ...EMPTY_FEEDBACK_SUMMARY }
    }
    return {
        ratedEntries: row.rated_entries,
        totalUseful: row.total_useful,
        totalNotUseful: row.total_not_useful,
        netPositiveEntries: row.net_positive,
        netNegativeEntries: row.net_negative,
    }
}
