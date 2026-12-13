import * as fsPromises from 'node:fs/promises'
import * as path from 'node:path'
import type { IDatabaseAdapter } from '../../../../database/core/interfaces.js'
import {
    BASELINE_TRUST_SCORE,
    buildGitAncestrySnapshotAsync,
    evaluateDbOnlyAuditTrust,
    evaluateGitAuditTrust,
    resolveEffectiveAuditProfile,
} from '../../../tools/audit-trust-scoring.js'
import { BIG_FOUR_CORE_AUDITS } from '../../../tools/audit-trust-schemas.js'
import type { BriefingConfig } from '../../shared.js'
import { findCanonicalRegistryKey, loadProjectRegistryFromConfig } from '../../../../utils/workspace-resolver.js'
import { resolveProjectRootAsync } from './system-section-helpers.js'

export interface BriefingAuditAssurance {
    trustScore: number
    coreActive: number
    suppActive: number
    suppTotal: number
    driftedFilesCount: number
    criticalBlocker: boolean
    mode: 'baseline' | 'git' | 'db_only'
}

interface TtlEntry {
    value: BriefingAuditAssurance
    expiresAt: number
}

const ASSURANCE_CACHE_TTL_MS = 60_000
const ASSURANCE_CACHE_MAX = 32
const assuranceCache = new Map<string, TtlEntry>()
const assuranceInflight = new Map<string, Promise<BriefingAuditAssurance>>()

function normalizeRootKey(root: string | null | undefined): string {
    if (root === null || root === undefined || root === '') return 'no-root'
    const resolved = path.resolve(root)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function hasGitDirAsync(root: string | null | undefined): Promise<boolean> {
    if (root === null || root === undefined || root.trim() === '') return false
    return fsPromises.access(path.join(root, '.git')).then(
        () => true,
        () => false
    )
}

function getCachedAssurance(key: string): BriefingAuditAssurance | undefined {
    const entry = assuranceCache.get(key)
    if (entry === undefined) return undefined
    if (Date.now() > entry.expiresAt) {
        assuranceCache.delete(key)
        return undefined
    }
    assuranceCache.delete(key)
    assuranceCache.set(key, entry)
    return entry.value
}

function setCachedAssurance(key: string, value: BriefingAuditAssurance): BriefingAuditAssurance {
    const now = Date.now()
    assuranceCache.delete(key)
    if (assuranceCache.size >= ASSURANCE_CACHE_MAX) {
        for (const [k, v] of assuranceCache) {
            if (now > v.expiresAt) assuranceCache.delete(k)
        }
        while (assuranceCache.size >= ASSURANCE_CACHE_MAX) {
            const oldest = assuranceCache.keys().next()
            if (oldest.done === true) break
            assuranceCache.delete(oldest.value)
        }
    }
    assuranceCache.set(key, { value, expiresAt: now + ASSURANCE_CACHE_TTL_MS })
    return value
}

export function clearBriefingAssuranceCache(): void {
    assuranceCache.clear()
    assuranceInflight.clear()
}

function resolveConfiguredAuditProfile(
    workspaceId: string,
    config?: BriefingConfig
): readonly string[] | undefined {
    const reg = config?.projectRegistry ?? loadProjectRegistryFromConfig()
    if (reg === undefined) return undefined
    const canonical = findCanonicalRegistryKey(workspaceId, reg)
    return canonical !== undefined ? reg[canonical]?.audit_profile : undefined
}

async function computeBriefingAuditAssuranceAsync(
    db: IDatabaseAdapter,
    ws: string,
    effectiveRoot: string | null,
    configuredProfile: readonly string[] | undefined,
    effectiveProfile: readonly string[]
): Promise<BriefingAuditAssurance> {
    const runs = db.getRecentAuditRunsByKind?.(ws, 16) ?? []
    const canUseGit = effectiveRoot !== null && (await hasGitDirAsync(effectiveRoot))
    const evalRes = canUseGit
        ? evaluateGitAuditTrust({
              runs,
              snapshot: await buildGitAncestrySnapshotAsync(effectiveRoot, runs),
              ...(configuredProfile !== undefined ? { configuredProfile } : {}),
          })
        : evaluateDbOnlyAuditTrust(runs, configuredProfile)

    const coreActive = BIG_FOUR_CORE_AUDITS.filter((k) => {
        const row = evalRes.byAuditKind[k]
        return row !== undefined && row.matched_run_id !== null && (evalRes.mode === 'db_only' || row.earned_score > 0)
    }).length
    const suppActive = effectiveProfile.filter((k) => {
        const row = evalRes.byAuditKind[k]
        return row !== undefined && row.matched_run_id !== null && (evalRes.mode === 'db_only' || row.earned_score > 0)
    }).length

    return {
        trustScore: evalRes.trustScore,
        coreActive,
        suppActive,
        suppTotal: effectiveProfile.length,
        driftedFilesCount: evalRes.driftedFilesCount,
        criticalBlocker: evalRes.criticalBlocker,
        mode: evalRes.mode,
    }
}

export async function loadBriefingAuditAssuranceAsync(params: {
    db: IDatabaseAdapter | undefined
    workspaceId: string
    config?: BriefingConfig
    repoRoot: string | null | undefined
    headHashHint?: string | undefined
    networkTransport?: boolean | undefined
}): Promise<BriefingAuditAssurance | undefined> {
    if (params.db === undefined) return undefined
    const db = params.db
    const ws = params.workspaceId.trim()
    if (ws === '' || ws === '*') return undefined
    const configuredProfile = resolveConfiguredAuditProfile(ws, params.config)
    const effectiveProfile = resolveEffectiveAuditProfile(configuredProfile)

    // [INVARIANT] O(1) synchronous SQLite fast-path: zero Git subprocesses when 0 audit runs exist.
    const latestRunId = db.getLatestAuditRunId?.(ws) ?? null
    if (latestRunId === null) {
        return {
            trustScore: BASELINE_TRUST_SCORE,
            coreActive: 0,
            suppActive: 0,
            suppTotal: effectiveProfile.length,
            driftedFilesCount: 0,
            criticalBlocker: false,
            mode: 'baseline',
        }
    }

    const effectiveRoot =
        params.repoRoot === null
            ? null
            : params.repoRoot !== undefined && params.repoRoot !== ''
              ? params.repoRoot
              : params.networkTransport === true
                ? null
                : await resolveProjectRootAsync().catch(() => null)
    const cacheKey = `${normalizeRootKey(effectiveRoot)}\0${ws}\0${String(latestRunId)}\0${params.headHashHint ?? ''}`
    const cached = getCachedAssurance(cacheKey)
    if (cached !== undefined) return cached

    const inflight = assuranceInflight.get(cacheKey)
    if (inflight !== undefined) return inflight

    const loader = computeBriefingAuditAssuranceAsync(
        db,
        ws,
        effectiveRoot,
        configuredProfile,
        effectiveProfile
    )
        .then((res) => setCachedAssurance(cacheKey, res))
        .finally(() => {
            assuranceInflight.delete(cacheKey)
        })

    assuranceInflight.set(cacheKey, loader)
    return loader
}

export function formatBriefingAssuranceLine(assurance: BriefingAuditAssurance | undefined): string {
    if (assurance === undefined) return ''
    const scoreStr = assurance.trustScore.toFixed(2)
    const parts: string[] = []
    if (assurance.criticalBlocker) parts.push('🚨 Critical open')
    else if (assurance.mode === 'baseline') parts.push('baseline')
    else if (assurance.mode === 'db_only') parts.push('DB-only')
    parts.push(`${String(assurance.coreActive)}/4 Big4`)
    parts.push(`${String(assurance.suppActive)}/${String(assurance.suppTotal)} Supp`)
    if (assurance.driftedFilesCount > 0) {
        parts.push(
            `${String(assurance.driftedFilesCount)} drifted file${assurance.driftedFilesCount === 1 ? '' : 's'}`
        )
    }
    return `${scoreStr} (${parts.join(' · ')})`
}
