/** [INTENT] SQLite persistence and indexed query adapter for the `audit_runs` ledger (Migrations 036–038, 040). */
import type { Database } from 'better-sqlite3'
import {
    MemoryJournalMcpError,
    QueryError,
    ResourceNotFoundError,
    ValidationError,
} from '../../types/errors.js'
import { AUDIT_PROFILE_SLUG_RE } from '../../utils/audit-profile-guards.js'
import { isForbiddenProjectKey } from '../../utils/project-registry-guards.js'
import {
    BIG_FOUR_CORE_AUDIT_SET,
    KNOWN_DOMAIN_AUDIT_SET,
} from '../../handlers/tools/audit-trust-weights.js'
import {
    assertMonotonicOutcomeCounts,
    normalizeScopePathsList,
} from '../../handlers/tools/audit-trust-paths.js'
import {
    mapRowToAuditRun,
    normalizeCountsInput,
    normalizeOptionalAuditModel,
    parseOptionalPositiveInt,
    rowCoversAllPrefixes,
} from './audit-runs-helpers.js'
import { effectiveWorkspace } from '../workspace-scope.js'
import type {
    AuditRunRecord,
    GetLatestAuditRunsOptions,
    ListAuditRunsOptions,
    RecordAuditRunInput,
} from '../core/audit-runs-interfaces.js'
import type { IDatabaseConnection } from '../core/interfaces.js'
import { runImmediateWriteTx } from './row-helpers.js'
import { isMissingTableError } from './schema-errors.js'

const VALID_AUDIT_TIERS: ReadonlySet<string> = new Set(['core', 'supplementary', 'domain'])
const VALID_AUDIT_OUTCOMES: ReadonlySet<string> = new Set([
    'converged',
    'passed',
    'findings_open',
])

const AUDIT_RUN_COLUMNS =
    'id, workspace_id, project_number, audit_kind, tier, scope_paths_json, head_sha, pass_count, outcome, open_critical, open_high, open_moderate, open_low, fixed_counts_json, entry_id, model, audited_at'

const AUDIT_RUN_COLUMNS_A = AUDIT_RUN_COLUMNS.split(', ').map((c) => `a.${c}`).join(', ')
// [INVARIANT] Guard json_each against malformed scope_paths_json rows via nested CASE so json_type never evaluates invalid JSON across planner versions.
const SAFE_SCOPE_ARRAY_SQL = (alias: string): string =>
    `CASE WHEN json_valid(${alias}.scope_paths_json) THEN CASE WHEN json_type(${alias}.scope_paths_json) = 'array' THEN ${alias}.scope_paths_json ELSE '[]' END ELSE '[]' END`
const BATCH_LATEST_RUNS_SQL = `WITH top_ids AS MATERIALIZED (SELECT (SELECT r.id FROM audit_runs r WHERE r.workspace_id = w.value AND r.audit_kind = ? ORDER BY r.audited_at DESC, r.id DESC LIMIT 1) AS id FROM json_each(?) w) SELECT ${AUDIT_RUN_COLUMNS_A} FROM top_ids t CROSS JOIN audit_runs a ON a.id = t.id WHERE t.id IS NOT NULL ORDER BY a.workspace_id ASC`
const BATCH_FULL_SCOPE_SQL = `WITH top_ids AS MATERIALIZED (SELECT (SELECT r.id FROM audit_runs r WHERE r.workspace_id = w.value AND r.audit_kind = ? AND (r.scope_paths_json = '["*"]' OR EXISTS (SELECT 1 FROM json_each(${SAFE_SCOPE_ARRAY_SQL('r')}) je WHERE je.type = 'text' AND je.value = '*')) ORDER BY r.audited_at DESC, r.id DESC LIMIT 1) AS id FROM json_each(?) w) SELECT ${AUDIT_RUN_COLUMNS_A} FROM top_ids t CROSS JOIN audit_runs a ON a.id = t.id WHERE t.id IS NOT NULL ORDER BY a.workspace_id ASC`
// [BOUNDARY] Scans the 200 most recent runs per (audit_kind, workspace_id) for custom prefix-covering matches.
const CUSTOM_FULL_SCOPE_CANDIDATES_SQL = `SELECT ${AUDIT_RUN_COLUMNS} FROM audit_runs WHERE audit_kind = ? AND workspace_id = ? ORDER BY audited_at DESC, id DESC LIMIT 200`

const ISO_UTC_OR_OFFSET_RE =
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2}))?$/

export function parseCanonicalUtcIso(raw: string): string | null {
    const match = ISO_UTC_OR_OFFSET_RE.exec(raw)
    if (match === null) return null
    const y = Number(match[1])
    const m = Number(match[2])
    const d = Number(match[3])
    const cal = new Date(Date.UTC(y, m - 1, d))
    if (cal.getUTCFullYear() !== y || cal.getUTCMonth() + 1 !== m || cal.getUTCDate() !== d) {
        return null
    }
    if (match[4] !== undefined && match[5] !== undefined) {
        const hh = Number(match[4])
        const mm = Number(match[5])
        const ss = match[6] !== undefined ? Number(match[6]) : 0
        if (hh > 23 || mm > 59 || ss > 59) return null
    }
    const parsedMs = Date.parse(raw)
    if (!Number.isFinite(parsedMs)) return null
    return new Date(parsedMs).toISOString()
}

function findFirstCoveringRun(
    rows: IterableIterator<Record<string, unknown>>,
    prefixes: readonly string[]
): AuditRunRecord | undefined {
    for (const row of rows) {
        const mapped = mapRowToAuditRun(row)
        if (rowCoversAllPrefixes(mapped.scopePaths, prefixes)) return mapped
    }
    return undefined
}

export class AuditRunsManager {
    private readonly db: IDatabaseConnection

    constructor(db: IDatabaseConnection) {
        this.db = db
    }

    private requireNativeDb(): Database {
        const nativeDb = this.db.getNativeDb?.()
        if (nativeDb === undefined) {
            throw new QueryError('Native SQLite connection is required for audit_runs operations')
        }
        return nativeDb
    }

    private assertActiveSameWorkspaceEntry(
        nativeDb: Database,
        entryId: number,
        workspaceId: string
    ): void {
        const owned = nativeDb
            .prepare<[number, string], { ok: number }>(
                `SELECT 1 AS ok
                 FROM memory_journal
                 WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL
                 LIMIT 1`
            )
            .get(entryId, workspaceId)
        if (owned === undefined) {
            throw new ResourceNotFoundError(
                'JournalEntry',
                String(entryId),
                'Pass an active entry_id belonging to this workspace_id, or omit entry_id when recording a cross-repo audit whose milestone lives in another workspace.'
            )
        }
    }

    private validateRecordAuditRunFields(input: RecordAuditRunInput): {
        workspaceId: string
        auditKind: string
        trimmedHeadSha: string
        scopePathsJson: string
        auditedAt: string
    } {
        if (!Number.isSafeInteger(input.passCount) || input.passCount < 1) {
            throw new ValidationError('passCount must be a positive safe integer.')
        }
        if (isForbiddenProjectKey(input.workspaceId) || input.workspaceId.trim() === '' || input.workspaceId.trim() === '*') {
            throw new ValidationError('record_audit_run requires a concrete non-wildcard workspace_id.')
        }
        const trimmedHeadSha = input.headSha.trim()
        if (!/^[0-9a-f]{7,40}$/i.test(trimmedHeadSha)) {
            throw new ValidationError('head_sha must be a 7-40 character hexadecimal commit SHA.')
        }
        const trimmedAuditKind = input.auditKind.trim()
        if (
            trimmedAuditKind === '' ||
            isForbiddenProjectKey(trimmedAuditKind) ||
            !AUDIT_PROFILE_SLUG_RE.test(trimmedAuditKind)
        ) {
            throw new ValidationError(
                'audit_kind must be a valid canonical slug (lowercase alphanumeric/hyphens).'
            )
        }
        if (!VALID_AUDIT_TIERS.has(input.tier)) {
            throw new ValidationError('tier must be one of core, supplementary, or domain.')
        }
        const expectedTier = BIG_FOUR_CORE_AUDIT_SET.has(trimmedAuditKind)
            ? 'core'
            : KNOWN_DOMAIN_AUDIT_SET.has(trimmedAuditKind)
              ? 'domain'
              : 'supplementary'
        if (input.tier !== expectedTier) {
            throw new ValidationError(
                `tier "${input.tier}" does not match expected tier "${expectedTier}" for audit_kind "${trimmedAuditKind}".`
            )
        }
        if (!VALID_AUDIT_OUTCOMES.has(input.outcome)) {
            throw new ValidationError(
                'outcome must be one of converged, passed, or findings_open.'
            )
        }
        const normalizedScopePaths = normalizeScopePathsList(input.scopePaths)
        let normalizedAuditedAt: string | null
        if (input.auditedAt === undefined) {
            normalizedAuditedAt = new Date().toISOString()
        } else {
            const rawAuditedAt = typeof input.auditedAt === 'string' ? input.auditedAt.trim() : ''
            normalizedAuditedAt = rawAuditedAt !== '' ? parseCanonicalUtcIso(rawAuditedAt) : null
        }
        if (normalizedAuditedAt === null) {
            throw new ValidationError('audited_at must be a valid ISO-8601 timestamp.')
        }
        return {
            workspaceId: input.workspaceId.trim(),
            auditKind: trimmedAuditKind,
            trimmedHeadSha,
            scopePathsJson: JSON.stringify(normalizedScopePaths),
            auditedAt: normalizedAuditedAt,
        }
    }

    recordAuditRun(input: RecordAuditRunInput): AuditRunRecord {
        const { workspaceId, auditKind, trimmedHeadSha, scopePathsJson, auditedAt } =
            this.validateRecordAuditRunFields(input)
        const nativeDb = this.requireNativeDb()
        const openCounts = normalizeCountsInput(input.openCounts, true, 'open_counts')
        const fixedJson =
            input.fixedCounts !== undefined && input.fixedCounts !== null
                ? JSON.stringify(normalizeCountsInput(input.fixedCounts, true, 'fixed_counts'))
                : null
        assertMonotonicOutcomeCounts(input.outcome, input.passCount, openCounts)
        const projectNumber = parseOptionalPositiveInt(input.projectNumber, 'project_number')
        const entryId = parseOptionalPositiveInt(input.entryId, 'entry_id')
        const model = normalizeOptionalAuditModel(input.model)

        try {
            const row = runImmediateWriteTx(nativeDb, () => {
                if (entryId !== null) {
                    this.assertActiveSameWorkspaceEntry(nativeDb, entryId, workspaceId)
                }
                return nativeDb
                    .prepare<unknown[], Record<string, unknown>>(
                        `INSERT INTO audit_runs (
                            workspace_id, project_number, audit_kind, tier, scope_paths_json,
                            head_sha, pass_count, outcome,
                            open_critical, open_high, open_moderate, open_low,
                            fixed_counts_json, entry_id, model, audited_at
                         )
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                         RETURNING ${AUDIT_RUN_COLUMNS}`
                    )
                    .get(
                        workspaceId,
                        projectNumber,
                        auditKind,
                        input.tier,
                        scopePathsJson,
                        trimmedHeadSha.toLowerCase(),
                        input.passCount,
                        input.outcome,
                        openCounts.critical,
                        openCounts.high,
                        openCounts.moderate,
                        openCounts.low,
                        fixedJson,
                        entryId,
                        model,
                        auditedAt
                    )
            })
            if (row === undefined) throw new QueryError('Failed to insert audit_runs record')
            this.db.scheduleSave()
            return mapRowToAuditRun(row)
        } catch (error) {
            if (error instanceof MemoryJournalMcpError) throw error
            if (error instanceof Error) {
                throw new QueryError(`Failed to record audit run: ${error.message}`)
            }
            throw error
        }
    }

    getLatestAuditRunId(workspaceId: string): number | null {
        const trimmed = workspaceId.trim()
        if (trimmed === '' || trimmed === '*') return null
        const nativeDb = this.db.getNativeDb?.()
        if (nativeDb === undefined) return null
        try {
            const row = nativeDb
                .prepare<[string], { id: number | null }>(
                    `SELECT MAX(id) AS id
                     FROM audit_runs
                     WHERE workspace_id = ?`
                )
                .get(trimmed)
            return typeof row?.id === 'number' && Number.isSafeInteger(row.id) ? row.id : null
        } catch (error) {
            if (isMissingTableError(error)) return null
            if (error instanceof Error) {
                throw new QueryError(`Failed to query latest audit run ID: ${error.message}`)
            }
            throw error
        }
    }

    getRecentAuditRunsByKind(workspaceId: string, perKindLimit = 16): AuditRunRecord[] {
        const trimmed = workspaceId.trim()
        if (trimmed === '' || trimmed === '*') return []
        if (!Number.isSafeInteger(perKindLimit) || perKindLimit <= 0) return []
        const safeLimit = Math.min(perKindLimit, 100)
        const nativeDb = this.db.getNativeDb?.()
        if (nativeDb === undefined) return []
        try {
            // [INVARIANT] `top_ids AS MATERIALIZED` + `CROSS JOIN` + explicit outer `ORDER BY` prevents SQLite CTE flattening/ordering drift.
            const rows = nativeDb
                .prepare<[string, number], Record<string, unknown>>(
                    `WITH top_ids AS MATERIALIZED (
                         SELECT id, audit_kind, audited_at
                         FROM (
                             SELECT id, audit_kind, audited_at,
                                    ROW_NUMBER() OVER (
                                        PARTITION BY audit_kind
                                        ORDER BY audited_at DESC, id DESC
                                    ) AS rn
                             FROM audit_runs
                             WHERE workspace_id = ?
                         )
                         WHERE rn <= ?
                     )
                     SELECT ${AUDIT_RUN_COLUMNS_A}
                     FROM top_ids t
                     CROSS JOIN audit_runs a ON a.id = t.id
                     ORDER BY a.audit_kind ASC, a.audited_at DESC, a.id DESC`
                )
                .all(trimmed, safeLimit)
            return rows.map(mapRowToAuditRun)
        } catch (error) {
            if (isMissingTableError(error)) return []
            if (error instanceof Error) {
                throw new QueryError(`Failed to query recent audit runs by kind: ${error.message}`)
            }
            throw error
        }
    }

    // [BOUNDARY] Fails soft (returns null -> empty page) on invalid limit/offset/projectNumber/headSha/since; recordAuditRun throws ValidationError.
    private buildListQuery(
        options?: ListAuditRunsOptions
    ): { limit: number; offset: number; whereSql: string; params: unknown[] } | null {
        const scopeId = effectiveWorkspace(options?.workspaceId)
        if (
            options?.limit !== undefined &&
            (!Number.isSafeInteger(options.limit) || options.limit <= 0)
        ) {
            return null
        }
        const limit = options?.limit !== undefined ? Math.min(options.limit, 500) : 50
        if (
            options?.offset !== undefined &&
            (!Number.isSafeInteger(options.offset) || options.offset < 0)
        ) {
            return null
        }
        const offset = options?.offset ?? 0
        const conds: string[] = []
        const params: unknown[] = []
        if (scopeId !== '*') {
            conds.push('workspace_id = ?')
            params.push(scopeId)
        }
        if (options?.projectNumber !== undefined) {
            if (!Number.isSafeInteger(options.projectNumber) || options.projectNumber <= 0) {
                return null
            }
            conds.push('project_number = ?')
            params.push(options.projectNumber)
        }
        if (options?.auditKind !== undefined && options.auditKind.trim() !== '') {
            conds.push('audit_kind = ?')
            params.push(options.auditKind.trim())
        }
        if (options?.tier !== undefined) {
            conds.push('tier = ?')
            params.push(options.tier)
        }
        if (options?.outcome !== undefined) {
            conds.push('outcome = ?')
            params.push(options.outcome)
        }
        if (options?.headSha !== undefined && options.headSha.trim() !== '') {
            const sha = options.headSha.trim().toLowerCase()
            if (!/^[0-9a-f]{7,40}$/.test(sha)) {
                return null
            }
            if (sha.length === 40) {
                conds.push('head_sha = ?')
                params.push(sha)
            } else {
                conds.push('head_sha GLOB ?')
                params.push(`${sha}*`)
            }
        }
        if (options?.model !== undefined && options.model.trim() !== '') {
            conds.push('model = ?')
            params.push(options.model.trim())
        }
        if (options?.since !== undefined && options.since.trim() !== '') {
            const sinceIso = parseCanonicalUtcIso(options.since.trim())
            if (sinceIso === null) return null
            conds.push('audited_at >= ?')
            params.push(sinceIso)
        }
        const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : ''
        return { limit, offset, whereSql, params }
    }

    listAuditRuns(options?: ListAuditRunsOptions): { runs: AuditRunRecord[]; total: number } {
        const nativeDb = this.db.getNativeDb?.()
        if (nativeDb === undefined) return { runs: [], total: 0 }
        const query = this.buildListQuery(options)
        if (query === null) return { runs: [], total: 0 }
        const { limit, offset, whereSql, params } = query
        try {
            const countRow = nativeDb
                .prepare<unknown[], { cnt: number }>(
                    `SELECT COUNT(*) AS cnt FROM audit_runs ${whereSql}`
                )
                .get(...params)
            const total = typeof countRow?.cnt === 'number' ? countRow.cnt : 0
            if (total === 0 || offset >= total) {
                return { runs: [], total }
            }
            const rows = nativeDb
                .prepare<unknown[], Record<string, unknown>>(
                    `SELECT ${AUDIT_RUN_COLUMNS}
                     FROM audit_runs
                     ${whereSql}
                     ORDER BY audited_at DESC, id DESC
                     LIMIT ? OFFSET ?`
                )
                .all(...params, limit, offset)
            return {
                runs: rows.map(mapRowToAuditRun),
                total,
            }
        } catch (error) {
            if (isMissingTableError(error)) return { runs: [], total: 0 }
            if (error instanceof Error) {
                throw new QueryError(`Failed to list audit runs: ${error.message}`)
            }
            throw error
        }
    }

    getLatestAuditRunsByWorkspaces(
        auditKind: string,
        workspaces: readonly string[],
        options?: GetLatestAuditRunsOptions
    ): Map<string, AuditRunRecord> {
        const out = new Map<string, AuditRunRecord>()
        if (workspaces.length === 0) return out
        const nativeDb = this.db.getNativeDb?.()
        if (nativeDb === undefined) return out
        const unique = Array.from(new Set(workspaces))
        const fullScopeOnly = options?.fullScopeOnly === true
        const customScopes = fullScopeOnly ? options.workspaceFullScopes : undefined
        const batchWorkspaces: string[] = []
        const customWorkspaces: { ws: string; prefixes: readonly string[] }[] = []
        for (const ws of unique) {
            const rawPrefixes = customScopes?.get(ws)
            const normPrefixes = rawPrefixes
                ?.map((p) => p.replace(/\\/g, '/').replace(/\/+$/, ''))
                .filter((p) => p.length > 0)
            if (normPrefixes !== undefined && normPrefixes.length > 0) {
                customWorkspaces.push({ ws, prefixes: normPrefixes })
            } else {
                batchWorkspaces.push(ws)
            }
        }
        try {
            if (batchWorkspaces.length > 0) {
                const batchSql = fullScopeOnly ? BATCH_FULL_SCOPE_SQL : BATCH_LATEST_RUNS_SQL
                for (const row of nativeDb.prepare<[string, string], Record<string, unknown>>(batchSql).all(auditKind, JSON.stringify(batchWorkspaces))) {
                    const mapped = mapRowToAuditRun(row)
                    out.set(mapped.workspaceId, mapped)
                }
            }
            if (customWorkspaces.length > 0) {
                const customStmt = nativeDb.prepare<[string, string], Record<string, unknown>>(CUSTOM_FULL_SCOPE_CANDIDATES_SQL)
                for (const { ws, prefixes } of customWorkspaces) {
                    const matched = findFirstCoveringRun(customStmt.iterate(auditKind, ws), prefixes)
                    if (matched !== undefined) out.set(matched.workspaceId, matched)
                }
            }
            return out
        } catch (error) {
            if (isMissingTableError(error)) return out
            if (error instanceof Error) {
                throw new QueryError(`Failed to query latest audit runs: ${error.message}`)
            }
            throw error
        }
    }
}
