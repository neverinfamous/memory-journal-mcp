import type { Database } from 'better-sqlite3'
import {
    MemoryJournalMcpError,
    QueryError,
    ResourceNotFoundError,
    ValidationError,
} from '../../types/errors.js'
import { isForbiddenProjectKey } from '../../utils/project-registry-guards.js'
import { logger } from '../../utils/logger.js'
import { isRecord } from '../../utils/type-guards.js'
import { effectiveWorkspace } from '../workspace-scope.js'
import type {
    AuditFindingCounts,
    AuditRunOutcome,
    AuditRunRecord,
    AuditRunTier,
    GetLatestAuditRunsOptions,
    ListAuditRunsOptions,
    RecordAuditRunInput,
} from '../core/audit-runs-interfaces.js'
import type { IDatabaseConnection } from '../core/interfaces.js'
import { runImmediateWriteTx } from './row-helpers.js'
import { isMissingTableError } from './schema-errors.js'

const AUDIT_RUN_COLUMNS =
    'id, workspace_id, project_number, audit_kind, tier, scope_paths_json, head_sha, pass_count, outcome, open_critical, open_high, open_moderate, open_low, fixed_counts_json, entry_id, model, audited_at'

const MAX_AUDIT_MODEL_LENGTH = 128
const AUDIT_MODEL_CONTROL_RE = /[\p{Cc}\u2028\u2029]/u

function normalizeOptionalAuditModel(raw: string | null | undefined): string | null {
    if (raw === undefined || raw === null) return null
    if (typeof raw !== 'string') {
        throw new ValidationError('model must be a string when provided.')
    }
    if (AUDIT_MODEL_CONTROL_RE.test(raw)) {
        throw new ValidationError('model must not contain control characters or line separators.')
    }
    const trimmed = raw.trim()
    if (trimmed === '') {
        throw new ValidationError('model cannot be empty or whitespace when provided.')
    }
    if (trimmed.length > MAX_AUDIT_MODEL_LENGTH) {
        throw new ValidationError(`model exceeds maximum length of ${String(MAX_AUDIT_MODEL_LENGTH)} characters.`)
    }
    return trimmed
}

const AUDIT_RUN_COLUMNS_A = AUDIT_RUN_COLUMNS.split(', ').map((c) => `a.${c}`).join(', ')
const SAFE_SCOPE_ARRAY_SQL = (alias: string): string =>
    `CASE WHEN json_valid(${alias}.scope_paths_json) AND json_type(${alias}.scope_paths_json) = 'array' THEN ${alias}.scope_paths_json ELSE '[]' END`
const BATCH_LATEST_RUNS_SQL = `WITH top_ids AS MATERIALIZED (SELECT (SELECT r.id FROM audit_runs r WHERE r.workspace_id = w.value AND r.audit_kind = ? ORDER BY r.audited_at DESC, r.id DESC LIMIT 1) AS id FROM json_each(?) w) SELECT ${AUDIT_RUN_COLUMNS_A} FROM top_ids t CROSS JOIN audit_runs a ON a.id = t.id WHERE t.id IS NOT NULL ORDER BY a.workspace_id ASC`
const BATCH_FULL_SCOPE_SQL = `WITH top_ids AS MATERIALIZED (SELECT (SELECT r.id FROM audit_runs r WHERE r.workspace_id = w.value AND r.audit_kind = ? AND (r.scope_paths_json = '["*"]' OR EXISTS (SELECT 1 FROM json_each(${SAFE_SCOPE_ARRAY_SQL('r')}) je WHERE je.type = 'text' AND je.value = '*')) ORDER BY r.audited_at DESC, r.id DESC LIMIT 1) AS id FROM json_each(?) w) SELECT ${AUDIT_RUN_COLUMNS_A} FROM top_ids t CROSS JOIN audit_runs a ON a.id = t.id WHERE t.id IS NOT NULL ORDER BY a.workspace_id ASC`
const CUSTOM_FULL_SCOPE_CANDIDATES_SQL = `SELECT ${AUDIT_RUN_COLUMNS} FROM audit_runs WHERE audit_kind = ? AND workspace_id = ? ORDER BY audited_at DESC, id DESC LIMIT 200`

function rowCoversAllPrefixes(scopePaths: readonly string[], prefixes: readonly string[]): boolean {
    let hasWildcard = false
    const normalized: string[] = []
    for (const raw of scopePaths) {
        if (raw === '*') { hasWildcard = true; break }
        normalized.push(raw.replace(/\\/g, '/').replace(/\/+$/, ''))
    }
    if (hasWildcard) return true
    for (const req of prefixes) {
        if (!normalized.some((s) => s === req || (s !== '' && req.startsWith(`${s}/`)))) return false
    }
    return true
}

function parseOptionalPositiveInt(value: number | null | undefined, fieldName: string): number | null {
    if (value === undefined || value === null) return null
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        throw new ValidationError(`${fieldName} must be a positive safe integer`)
    }
    return value
}

function normalizeFindingCount(val: unknown): number {
    return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : 0
}

function normalizeCountsInput(raw?: Partial<AuditFindingCounts> | null, strict = false): AuditFindingCounts {
    const parse = (v: unknown, k: string): number => {
        if (strict && v !== undefined && !(typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) {
            throw new ValidationError(`open_counts.${k} must be a non-negative safe integer`)
        }
        return normalizeFindingCount(v)
    }
    return { critical: parse(raw?.critical, 'critical'), high: parse(raw?.high, 'high'), moderate: parse(raw?.moderate, 'moderate'), low: parse(raw?.low, 'low') }
}

function parseScopePathsJson(raw: unknown): string[] {
    if (typeof raw !== 'string' || raw === '') return []
    try {
        const parsed: unknown = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        return parsed.filter((item): item is string => typeof item === 'string' && item !== '')
    } catch (err: unknown) {
        logger.debug('Failed to parse audit_runs.scope_paths_json; returning empty list', {
            module: 'AuditRuns',
            error: err instanceof Error ? err.message : String(err),
        })
        return []
    }
}

function parseFixedCountsJson(raw: unknown): AuditFindingCounts | null {
    if (typeof raw !== 'string' || raw === '') return null
    try {
        const parsed: unknown = JSON.parse(raw)
        if (!isRecord(parsed)) return null
        return {
            critical: normalizeFindingCount(parsed['critical']),
            high: normalizeFindingCount(parsed['high']),
            moderate: normalizeFindingCount(parsed['moderate']),
            low: normalizeFindingCount(parsed['low']),
        }
    } catch (err: unknown) {
        logger.debug('Failed to parse audit_runs.fixed_counts_json; returning null', {
            module: 'AuditRuns',
            error: err instanceof Error ? err.message : String(err),
        })
        return null
    }
}

function mapRowToAuditRun(row: Record<string, unknown>): AuditRunRecord {
    const tierRaw = row['tier']
    const tier: AuditRunTier =
        tierRaw === 'core' || tierRaw === 'supplementary' || tierRaw === 'domain'
            ? tierRaw
            : 'supplementary'
    const outcomeRaw = row['outcome']
    const outcome: AuditRunOutcome =
        outcomeRaw === 'converged' || outcomeRaw === 'passed' || outcomeRaw === 'findings_open'
            ? outcomeRaw
            : 'findings_open'
    return {
        id: Number(row['id']),
        workspaceId: String(row['workspace_id']),
        projectNumber:
            typeof row['project_number'] === 'number' && Number.isSafeInteger(row['project_number'])
                ? row['project_number']
                : null,
        auditKind: String(row['audit_kind']),
        tier,
        scopePaths: parseScopePathsJson(row['scope_paths_json']),
        headSha: String(row['head_sha']),
        passCount: Number(row['pass_count']),
        outcome,
        openCounts: {
            critical: normalizeFindingCount(row['open_critical']),
            high: normalizeFindingCount(row['open_high']),
            moderate: normalizeFindingCount(row['open_moderate']),
            low: normalizeFindingCount(row['open_low']),
        },
        fixedCounts: parseFixedCountsJson(row['fixed_counts_json']),
        entryId:
            typeof row['entry_id'] === 'number' && Number.isSafeInteger(row['entry_id'])
                ? row['entry_id']
                : null,
        model:
            typeof row['model'] === 'string' && row['model'].trim() !== ''
                ? row['model']
                : null,
        auditedAt: String(row['audited_at']),
    }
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

    recordAuditRun(input: RecordAuditRunInput): AuditRunRecord {
        if (!Number.isSafeInteger(input.passCount) || input.passCount < 1) {
            throw new ValidationError('passCount must be a positive safe integer.')
        }
        if (isForbiddenProjectKey(input.workspaceId) || input.workspaceId.trim() === '' || input.workspaceId.trim() === '*') {
            throw new ValidationError('record_audit_run requires a concrete non-wildcard workspace_id.')
        }
        const workspaceId = input.workspaceId.trim()
        const nativeDb = this.requireNativeDb()
        const openCounts = normalizeCountsInput(input.openCounts, true)
        const fixedJson =
            input.fixedCounts !== undefined && input.fixedCounts !== null
                ? JSON.stringify(normalizeCountsInput(input.fixedCounts))
                : null
        const scopePathsJson = JSON.stringify([...input.scopePaths])
        const auditedAt =
            typeof input.auditedAt === 'string' && input.auditedAt.trim() !== ''
                ? input.auditedAt.trim()
                : new Date().toISOString()
        const hasOpenFindings =
            openCounts.critical > 0 || openCounts.high > 0 || openCounts.moderate > 0 || openCounts.low > 0
        if (input.headSha.trim() === '' || input.auditKind.trim() === '') {
            throw new ValidationError('head_sha and audit_kind must be non-empty strings')
        }
        if (input.outcome !== 'findings_open' && hasOpenFindings) {
            throw new ValidationError(`outcome '${input.outcome}' cannot have open findings; use 'findings_open'`)
        }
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
                        input.auditKind.trim(),
                        input.tier,
                        scopePathsJson,
                        input.headSha.trim(),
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

    // [BOUNDARY] Fails soft (returns null -> empty page) on invalid limit/offset/projectNumber; recordAuditRun throws ValidationError.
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
        if (options?.model !== undefined && options.model.trim() !== '') {
            conds.push('model = ?')
            params.push(options.model.trim())
        }
        if (options?.since !== undefined && options.since.trim() !== '') {
            conds.push('audited_at >= ?')
            params.push(options.since.trim())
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
                    const matched = customStmt
                        .all(auditKind, ws)
                        .map(mapRowToAuditRun)
                        .find((mapped) => rowCoversAllPrefixes(mapped.scopePaths, prefixes))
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
