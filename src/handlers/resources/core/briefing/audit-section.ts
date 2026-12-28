import * as fs from 'node:fs'
import * as path from 'node:path'
import type { IDatabaseAdapter } from '../../../../database/core/interfaces.js'
import { readFastGitHeadTokenAsync } from '../../../tools/audit-trust-git.js'
import {
    BASELINE_TRUST_SCORE,
    buildGitAncestrySnapshotAsync,
    evaluateDbOnlyAuditTrust,
    evaluateGitAuditTrust,
    resolveEffectiveAuditProfile,
} from '../../../tools/audit-trust-scoring.js'
import { BIG_FOUR_CORE_AUDITS } from '../../../tools/audit-trust-schemas.js'
import type { BriefingConfig } from '../../shared.js'
import { logger } from '../../../../utils/logger.js'
import { serializeAuditMatchersCacheKey } from '../../../../utils/project-registry-guards.js'
import { isPathContained } from '../../repo-map/scanner.js'
import { getRequestContext } from '../../../../utils/request-context.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
} from '../../../../utils/workspace-resolver.js'
import { resolveSafeLocalGitRootAsync } from '../../repo-map/git-files.js'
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
const NATIVE_ABS_PATH_RE = process.platform === 'win32' ? /^[A-Za-z]:[\\/]/ : /^\//
let cacheEpoch = 0
let assuranceCacheByDb = new WeakMap<object, Map<string, TtlEntry>>()
let assuranceInflightByDb = new WeakMap<object, Map<string, Promise<BriefingAuditAssurance>>>()

function getDbCacheMap(db: object): Map<string, TtlEntry> {
    let map = assuranceCacheByDb.get(db)
    if (map === undefined) {
        map = new Map<string, TtlEntry>()
        assuranceCacheByDb.set(db, map)
    }
    return map
}

function getDbInflightMap(db: object): Map<string, Promise<BriefingAuditAssurance>> {
    let map = assuranceInflightByDb.get(db)
    if (map === undefined) {
        map = new Map<string, Promise<BriefingAuditAssurance>>()
        assuranceInflightByDb.set(db, map)
    }
    return map
}

function normalizeRootKey(root: string | null | undefined): string {
    if (root === null || root === undefined || root === '') return 'no-root'
    const resolved = path.resolve(root)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function getCachedAssurance(db: object, key: string): BriefingAuditAssurance | undefined {
    const map = getDbCacheMap(db)
    const entry = map.get(key)
    if (entry === undefined) return undefined
    if (Date.now() > entry.expiresAt) {
        map.delete(key)
        return undefined
    }
    map.delete(key)
    map.set(key, entry)
    return entry.value
}

function setCachedAssurance(
    db: object,
    key: string,
    value: BriefingAuditAssurance
): BriefingAuditAssurance {
    const map = getDbCacheMap(db)
    const now = Date.now()
    map.delete(key)
    if (map.size >= ASSURANCE_CACHE_MAX) {
        for (const [k, v] of map) {
            if (now > v.expiresAt) map.delete(k)
        }
        while (map.size >= ASSURANCE_CACHE_MAX) {
            const oldest = map.keys().next()
            if (oldest.done === true) break
            map.delete(oldest.value)
        }
    }
    map.set(key, { value, expiresAt: now + ASSURANCE_CACHE_TTL_MS })
    return value
}

export function clearBriefingAssuranceCache(): void {
    cacheEpoch += 1
    assuranceCacheByDb = new WeakMap<object, Map<string, TtlEntry>>()
    assuranceInflightByDb = new WeakMap<object, Map<string, Promise<BriefingAuditAssurance>>>()
}

function resolveConfiguredAuditSettings(
    workspaceId: string,
    config?: BriefingConfig,
    registryOverride?: BriefingConfig['projectRegistry'],
    networkTransport?: boolean
): {
    configuredProfile: readonly string[] | undefined
    auditMatchers: Readonly<Record<string, readonly string[]>> | undefined
} {
    const reg = resolveEffectiveProjectRegistry(
        registryOverride ?? config?.projectRegistry,
        isEffectiveNetworkTransport(networkTransport === true ? { networkTransport: true } : undefined)
            ? { networkTransport: true }
            : undefined,
        config?.allowedIoRoots
    )
    if (reg === undefined) return { configuredProfile: undefined, auditMatchers: undefined }
    const canonical = findCanonicalRegistryKey(workspaceId, reg)
    if (canonical === undefined) return { configuredProfile: undefined, auditMatchers: undefined }
    return {
        configuredProfile: reg[canonical]?.audit_profile,
        auditMatchers: reg[canonical]?.audit_matchers,
    }
}

async function computeBriefingAuditAssuranceAsync(
    db: IDatabaseAdapter,
    ws: string,
    safeGitRoot: string | null,
    configuredProfile: readonly string[] | undefined,
    effectiveProfile: readonly string[],
    auditMatchers: Readonly<Record<string, readonly string[]>> | undefined
): Promise<{ assurance: BriefingAuditAssurance; gitProbeFailed: boolean }> {
    const runs = db.getRecentAuditRunsByKind?.(ws, 16) ?? []
    let snapshot: Awaited<ReturnType<typeof buildGitAncestrySnapshotAsync>> | null = null
    let gitProbeFailed = false
    if (safeGitRoot !== null) {
        try {
            snapshot = await buildGitAncestrySnapshotAsync(
                safeGitRoot,
                runs,
                undefined,
                undefined,
                path.dirname(safeGitRoot)
            )
        } catch (err: unknown) {
            gitProbeFailed = true
            logger.warning('Briefing Assurance git ancestry probe failed; degrading to db_only', {
                module: 'BRIEFING',
                operation: 'audit-assurance-git',
                workspaceId: ws,
                error: err instanceof Error ? err.message : String(err),
            })
            snapshot = null
        }
    }
    const evalRes =
        snapshot !== null
            ? evaluateGitAuditTrust({
                  runs,
                  snapshot,
                  ...(configuredProfile !== undefined ? { configuredProfile } : {}),
                  ...(auditMatchers !== undefined ? { auditMatchers } : {}),
              })
            : evaluateDbOnlyAuditTrust(runs, configuredProfile)

    const isKindActive = (k: string): boolean => {
        const row = evalRes.byAuditKind[k]
        if (row === undefined || row.matched_run_id === null) return false
        return evalRes.mode === 'db_only'
            ? row.outcome_weight > 0 && !row.critical_blocker
            : row.earned_score > 0
    }
    const coreActive = BIG_FOUR_CORE_AUDITS.filter(isKindActive).length
    const suppActive = effectiveProfile.filter(isKindActive).length

    return {
        assurance: {
            trustScore: evalRes.trustScore,
            coreActive,
            suppActive,
            suppTotal: effectiveProfile.length,
            driftedFilesCount: evalRes.driftedFilesCount,
            criticalBlocker: evalRes.criticalBlocker,
            mode: evalRes.mode,
        },
        gitProbeFailed,
    }
}

async function isNetworkRootWithinAllowedRootsAsync(
    repoRoot: string,
    allowedIoRoots: readonly string[] | undefined
): Promise<boolean> {
    if (allowedIoRoots === undefined || allowedIoRoots.length === 0) return false
    let realTarget: string
    try {
        realTarget = await fs.promises.realpath(repoRoot)
    } catch {
        return false
    }
    const settled = await Promise.allSettled(
        allowedIoRoots.filter((root) => root.length > 0).map((root) => fs.promises.realpath(root))
    )
    return settled.some(
        (res) => res.status === 'fulfilled' && isPathContained(res.value, realTarget)
    )
}

async function resolveEffectiveAssuranceRootAsync(
    repoRoot: string | null | undefined,
    networkTransport: boolean | undefined,
    allowedIoRoots: readonly string[] | undefined
): Promise<string | null> {
    if (repoRoot === null) return null
    const isNetwork = isEffectiveNetworkTransport(
        networkTransport === true ? { networkTransport: true } : undefined
    )
    if (repoRoot !== undefined && repoRoot !== '') {
        if (
            isNetwork &&
            (!NATIVE_ABS_PATH_RE.test(repoRoot) ||
                !(await isNetworkRootWithinAllowedRootsAsync(repoRoot, allowedIoRoots)))
        ) {
            return null
        }
        return repoRoot
    }
    if (isNetwork) {
        return null
    }
    return resolveProjectRootAsync().catch((err: unknown) => {
        logger.debug('Briefing Assurance project root resolution failed', {
            module: 'BRIEFING',
            operation: 'audit-assurance-root',
            error: err instanceof Error ? err.message : String(err),
        })
        return null
    })
}

async function resolveCachedOrComputeAssuranceAsync(params: {
    db: IDatabaseAdapter
    ws: string
    latestRunId: number
    configuredProfile: readonly string[] | undefined
    effectiveProfile: readonly string[]
    auditMatchers: Readonly<Record<string, readonly string[]>> | undefined
    repoRoot: string | null | undefined
    allowedIoRoots: readonly string[] | undefined
    headHashHint: string | undefined
    networkTransport: boolean | undefined
    signalStarted: () => void
}): Promise<BriefingAuditAssurance> {
    const effectiveRoot = await resolveEffectiveAssuranceRootAsync(
        params.repoRoot,
        params.networkTransport,
        params.allowedIoRoots
    )
    // [BOUNDARY] Gate git HEAD and ancestry subprocess probes behind canonical `.git` containment.
    const safeGitRoot =
        effectiveRoot !== null
            ? await resolveSafeLocalGitRootAsync(effectiveRoot, params.allowedIoRoots)
            : null
    const headToken =
        safeGitRoot !== null
            ? (await readFastGitHeadTokenAsync(safeGitRoot, path.dirname(safeGitRoot))) ||
              (params.headHashHint ?? '')
            : (params.headHashHint ?? '')
    const lane = getRequestContext()?.useTestDb === true ? 'test' : 'primary'
    const dbPathKey = params.db.getDbPath?.() ?? ''
    const matchersKey = serializeAuditMatchersCacheKey(params.auditMatchers)
    const cacheKey = `${lane}\0${dbPathKey}\0${normalizeRootKey(safeGitRoot)}\0${params.ws}\0${String(params.latestRunId)}\0${params.effectiveProfile.join(',')}\0${matchersKey}\0${headToken}`
    const cached = getCachedAssurance(params.db, cacheKey)
    if (cached !== undefined) {
        params.signalStarted()
        return cached
    }
    const inflightMap = getDbInflightMap(params.db)
    const inflight = inflightMap.get(cacheKey)
    if (inflight !== undefined) {
        params.signalStarted()
        return inflight
    }
    params.signalStarted()
    // [INVARIANT] Skip caching if clearBriefingAssuranceCache() bumps cacheEpoch in flight, the git probe degrades, or headToken is empty for a valid git root.
    const requestEpoch = cacheEpoch
    const loader = computeBriefingAuditAssuranceAsync(
        params.db,
        params.ws,
        safeGitRoot,
        params.configuredProfile,
        params.effectiveProfile,
        params.auditMatchers
    )
        .then((res) =>
            res.gitProbeFailed ||
            requestEpoch !== cacheEpoch ||
            (safeGitRoot !== null && headToken === '')
                ? res.assurance
                : setCachedAssurance(params.db, cacheKey, res.assurance)
        )
        .finally(() => {
            inflightMap.delete(cacheKey)
        })
    inflightMap.set(cacheKey, loader)
    return loader
}

export async function loadBriefingAuditAssuranceAsync(params: {
    db: IDatabaseAdapter | undefined
    workspaceId: string
    config?: BriefingConfig
    registry?: BriefingConfig['projectRegistry']
    repoRoot: string | null | undefined
    headHashHint?: string | undefined
    networkTransport?: boolean | undefined
    onFanOutStarted?: (() => void) | undefined
}): Promise<BriefingAuditAssurance | undefined> {
    const signalStarted = (): void => {
        params.onFanOutStarted?.()
    }
    const ws = params.workspaceId.trim()
    if (params.db === undefined || ws === '' || ws === '*') {
        signalStarted()
        return undefined
    }
    const db = params.db

    try {
        // [INVARIANT] When 0 audit runs exist, skip async FS/git probes after resolving configuredProfile for suppTotal.
        const latestRunId = db.getLatestAuditRunId?.(ws) ?? null
        const { configuredProfile, auditMatchers } = resolveConfiguredAuditSettings(
            ws,
            params.config,
            params.registry,
            params.networkTransport
        )
        const effectiveProfile = resolveEffectiveAuditProfile(configuredProfile)
        if (latestRunId === null) {
            signalStarted()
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
        return await resolveCachedOrComputeAssuranceAsync({
            db,
            ws,
            latestRunId,
            configuredProfile,
            effectiveProfile,
            auditMatchers,
            repoRoot: params.repoRoot,
            allowedIoRoots: params.config?.allowedIoRoots,
            headHashHint: params.headHashHint,
            networkTransport: params.networkTransport,
            signalStarted,
        })
    } catch (err: unknown) {
        signalStarted()
        logger.warning('Briefing Assurance section failed (degraded)', {
            module: 'BRIEFING',
            operation: 'audit-assurance',
            workspaceId: ws,
            error: err instanceof Error ? err.message : String(err),
        })
        return undefined
    }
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
