/**
 * Pure validation, normalization, and row-mapping helpers for `audit_runs`.
 */

import { ValidationError } from '../../types/errors.js'
import { logger } from '../../utils/logger.js'
import { isRecord } from '../../utils/type-guards.js'
import type {
    AuditFindingCounts,
    AuditRunOutcome,
    AuditRunRecord,
    AuditRunTier,
} from '../core/audit-runs-interfaces.js'

const MAX_AUDIT_MODEL_LENGTH = 128
const AUDIT_MODEL_CONTROL_RE = /[\p{Cc}\u2028\u2029]/u

export function normalizeOptionalAuditModel(raw: string | null | undefined): string | null {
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

/** [BOUNDARY] `prefixes` must be pre-normalized (forward slashes, no trailing `/`); `scopePaths` are normalized internally. */
export function rowCoversAllPrefixes(scopePaths: readonly string[], prefixes: readonly string[]): boolean {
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

export function parseOptionalPositiveInt(value: number | null | undefined, fieldName: string): number | null {
    if (value === undefined || value === null) return null
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        throw new ValidationError(`${fieldName} must be a positive safe integer`)
    }
    return value
}

export function normalizeFindingCount(val: unknown): number {
    return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : 0
}

export function normalizeCountsInput(
    raw?: Partial<AuditFindingCounts> | null,
    strict = false,
    fieldName = 'open_counts'
): AuditFindingCounts {
    const parse = (v: unknown, k: string): number => {
        if (strict && v !== undefined && !(typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)) {
            throw new ValidationError(`${fieldName}.${k} must be a non-negative safe integer`)
        }
        return normalizeFindingCount(v)
    }
    return {
        critical: parse(raw?.critical, 'critical'),
        high: parse(raw?.high, 'high'),
        moderate: parse(raw?.moderate, 'moderate'),
        low: parse(raw?.low, 'low'),
    }
}

export function parseScopePathsJson(raw: unknown): string[] {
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

export function parseFixedCountsJson(raw: unknown): AuditFindingCounts | null {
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

export function mapRowToAuditRun(row: Record<string, unknown>): AuditRunRecord {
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
