/**
 * Shared read-only `audit_runs` ledger integrity checks for `get_consolidation_plan` and `optimize_database`.
 *
 * [INVARIANT] Never emits `projectRegistry[ws].path` or local filesystem paths in output payloads.
 */

import type { Database } from 'better-sqlite3'
import type { RegistryEntry } from '../../utils/workspace-registry-match.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/security-utils.js'
import {
    BIG_FOUR_CORE_AUDIT_SET,
    KNOWN_DOMAIN_AUDIT_SET,
    resolveEffectiveAuditProfile,
} from '../../handlers/tools/audit-trust-paths.js'
import { isMissingTableError } from './schema-errors.js'

const MAX_LEDGER_ANOMALIES = 25

export interface AuditLedgerAnomaly {
    workspaceId: string
    projectNumber: number | null
    expectedProjectNumber: number | null
    auditKind: string
    runCount: number
    kind: 'rogue_slug' | 'scope_mismatch' | 'unregistered_workspace'
}

export interface AuditLedgerHealth {
    checked: boolean
    rogueSlugCount: number
    scopeMismatchCount: number
    openCriticalRunCount: number
    anomalies: AuditLedgerAnomaly[]
}

interface AuditLedgerAggRow {
    workspace_id: string
    project_number: number | null
    audit_kind: string
    cnt: number
    open_crit: number | null
}

function getAllowedKindsForWorkspace(
    ws: string,
    entry: RegistryEntry,
    cache: Map<string, Set<string>>
): Set<string> {
    let allowed = cache.get(ws)
    if (allowed !== undefined) return allowed
    const effectiveProfile = resolveEffectiveAuditProfile(entry.audit_profile)
    allowed = new Set<string>([
        ...BIG_FOUR_CORE_AUDIT_SET,
        ...KNOWN_DOMAIN_AUDIT_SET,
        ...effectiveProfile,
    ])
    cache.set(ws, allowed)
    return allowed
}

function accumulateLedgerRow(
    row: AuditLedgerAggRow,
    projectRegistry: Record<string, RegistryEntry | undefined>,
    allowedCache: Map<string, Set<string>>,
    totals: { rogueSlugCount: number; scopeMismatchCount: number },
    anomalies: AuditLedgerAnomaly[]
): void {
    const regEntry = Object.hasOwn(projectRegistry, row.workspace_id)
        ? projectRegistry[row.workspace_id]
        : undefined
    if (regEntry === undefined) {
        totals.scopeMismatchCount += row.cnt
        if (anomalies.length < MAX_LEDGER_ANOMALIES) {
            anomalies.push({
                workspaceId: fenceNonCanonicalRefOrKey(row.workspace_id),
                projectNumber: row.project_number,
                expectedProjectNumber: null,
                auditKind: fenceNonCanonicalRefOrKey(row.audit_kind),
                runCount: row.cnt,
                kind: 'unregistered_workspace',
            })
        }
        return
    }

    const expectedPn = typeof regEntry.project_number === 'number' ? regEntry.project_number : null
    if (expectedPn !== null && row.project_number !== null && row.project_number !== expectedPn) {
        totals.scopeMismatchCount += row.cnt
        if (anomalies.length < MAX_LEDGER_ANOMALIES) {
            anomalies.push({
                workspaceId: fenceNonCanonicalRefOrKey(row.workspace_id),
                projectNumber: row.project_number,
                expectedProjectNumber: expectedPn,
                auditKind: fenceNonCanonicalRefOrKey(row.audit_kind),
                runCount: row.cnt,
                kind: 'scope_mismatch',
            })
        }
    }

    const allowed = getAllowedKindsForWorkspace(row.workspace_id, regEntry, allowedCache)
    if (!allowed.has(row.audit_kind)) {
        totals.rogueSlugCount += row.cnt
        if (anomalies.length < MAX_LEDGER_ANOMALIES) {
            anomalies.push({
                workspaceId: fenceNonCanonicalRefOrKey(row.workspace_id),
                projectNumber: row.project_number,
                expectedProjectNumber: expectedPn,
                auditKind: fenceNonCanonicalRefOrKey(row.audit_kind),
                runCount: row.cnt,
                kind: 'rogue_slug',
            })
        }
    }
}

/**
 * [INTENT] Single-query SQL integrity check over `audit_runs` against `projectRegistry`.
 * Shared between `get_consolidation_plan` and `optimize_database` (advisory, Personal DB only).
 */
export function checkAuditLedgerAnomalies(
    db: Database,
    projectRegistry?: Record<string, RegistryEntry | undefined>,
    workspaceId = '*'
): AuditLedgerHealth {
    const trimmedWs = workspaceId.trim()
    const scoped = trimmedWs !== '' && trimmedWs !== '*'
    const whereSql = scoped ? 'WHERE workspace_id = ?' : ''
    try {
        const stmt = db.prepare<unknown[], AuditLedgerAggRow>(
            `SELECT workspace_id, project_number, audit_kind, COUNT(*) AS cnt,
                    SUM(CASE WHEN open_critical > 0 THEN 1 ELSE 0 END) AS open_crit
             FROM audit_runs
             ${whereSql}
             GROUP BY workspace_id, project_number, audit_kind
             ORDER BY workspace_id ASC, project_number ASC, audit_kind ASC`
        )
        const rows = scoped ? stmt.all(trimmedWs) : stmt.all()
        const hasRegistry = projectRegistry !== undefined && Object.keys(projectRegistry).length > 0
        const allowedCache = new Map<string, Set<string>>()
        const totals = { rogueSlugCount: 0, scopeMismatchCount: 0 }
        let openCriticalRunCount = 0
        const anomalies: AuditLedgerAnomaly[] = []

        for (const row of rows) {
            openCriticalRunCount += row.open_crit ?? 0
            if (hasRegistry) accumulateLedgerRow(row, projectRegistry, allowedCache, totals, anomalies)
        }

        return {
            checked: true,
            rogueSlugCount: totals.rogueSlugCount,
            scopeMismatchCount: totals.scopeMismatchCount,
            openCriticalRunCount,
            anomalies,
        }
    } catch (err: unknown) {
        if (isMissingTableError(err)) {
            return {
                checked: false,
                rogueSlugCount: 0,
                scopeMismatchCount: 0,
                openCriticalRunCount: 0,
                anomalies: [],
            }
        }
        throw err
    }
}
