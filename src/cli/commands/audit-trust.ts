/**
 * Lightweight standalone Audit Trust Probe (`dist/cli/commands/audit-trust.js`).
 *
 * [BOUNDARY] Loaded in-process via `import()` on Node.js (`commit.ts`) and via a bounded `15s`
 * `node .../dist/cli/commands/audit-trust.js --stdin-json` subprocess under Bun (since Bun cannot
 * load Node's native SQLCipher addon in-process). Zero ONNX, Commander, or MCP SDK imports.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseAdapter } from '../../database/sqlite-adapter/database-adapter.js'
import { normalizeAuditRepoPath } from '../../handlers/tools/audit-trust-paths.js'
import { resolveSafeLocalGitRootAsync } from '../../handlers/resources/repo-map/git-files.js'
import {
    BASELINE_TRUST_SCORE,
    buildGitAncestrySnapshotAsync,
    evaluateGitAuditTrust,
} from '../../handlers/tools/audit-trust-scoring.js'
import { logger } from '../../utils/logger.js'
import {
    findProjectNumberConflict,
    isForbiddenProjectKey,
} from '../../utils/project-registry-guards.js'
import { readCachedConfigObject } from '../../utils/registry-config-file.js'
import { isRecord } from '../../utils/type-guards.js'
import { findBestMatchingPathEntry, findCanonicalRegistryKey } from '../../utils/workspace-registry-match.js'
import { defaultDbPath } from '../default-paths.js'
import {
    discoverDefaultConfigPath,
    hasSymlinkAncestorSync,
    isSafeCliPath,
    normalizeAuditProjectRegistry,
    parseEnvProjectRegistry,
    readBoundedStdin,
    withScopedSqlCipherEnv,
} from './audit-trust-env.js'
import { formatCliError } from './cli-output.js'

export { withScopedSqlCipherEnv } from './audit-trust-env.js'

export interface StagedAuditTrustRequest {
    cwd: string
    workspaceId?: string | undefined
    projectNumber?: number | undefined
    configPath?: string | undefined
    stagedPaths?: readonly string[] | undefined
    modifiedPaths?: readonly string[] | undefined
}

export interface StagedAuditTrustResult {
    trustScore: number
    baselineScore: number
    criticalBlocker: boolean
    mode: 'git' | 'fast_baseline' | 'fallback'
}

function fallbackResult(): StagedAuditTrustResult {
    return {
        trustScore: BASELINE_TRUST_SCORE,
        baselineScore: BASELINE_TRUST_SCORE,
        criticalBlocker: false,
        mode: 'fallback',
    }
}

function safeNormalizeRelPaths(paths: readonly string[] | undefined): string[] {
    if (paths === undefined || paths.length === 0) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const raw of paths) {
        try {
            const norm = normalizeAuditRepoPath(raw.replace(/\\/g, '/'), false)
            if (!seen.has(norm)) {
                seen.add(norm)
                out.push(norm)
            }
        } catch {
            // Skip non-repo-relative paths cleanly
        }
    }
    return out
}

const EMPTY_PROBE_WORKSPACE = {
    workspaceId: null,
    auditProfile: undefined,
    auditMatchers: undefined,
} as const

function resolveProbeWorkspaceFromRegistry(
    request: StagedAuditTrustRequest,
    rawReg: Record<string, unknown> | undefined
): {
    workspaceId: string | null
    auditProfile: readonly string[] | undefined
    auditMatchers: Readonly<Record<string, readonly string[]>> | undefined
} {
    const trimmedWorkspaceId = request.workspaceId?.trim()
    const workspaceId =
        trimmedWorkspaceId !== undefined && trimmedWorkspaceId !== '' ? trimmedWorkspaceId : null
    if (
        request.projectNumber !== undefined &&
        (!Number.isSafeInteger(request.projectNumber) || request.projectNumber <= 0)
    ) {
        return EMPTY_PROBE_WORKSPACE
    }
    if (rawReg === undefined) return { workspaceId, auditProfile: undefined, auditMatchers: undefined }

    const cleanReg = normalizeAuditProjectRegistry(rawReg) ?? {}
    const fromKey = (
        id: string
    ): {
        workspaceId: string
        auditProfile: readonly string[] | undefined
        auditMatchers: Readonly<Record<string, readonly string[]>> | undefined
    } => ({
        workspaceId: id,
        auditProfile: cleanReg[id]?.audit_profile,
        auditMatchers: cleanReg[id]?.audit_matchers,
    })
    if (workspaceId !== null) {
        const canon = findCanonicalRegistryKey(workspaceId, cleanReg)
        if (request.projectNumber !== undefined) {
            if (
                canon !== undefined &&
                cleanReg[canon]?.project_number !== undefined &&
                cleanReg[canon].project_number !== request.projectNumber
            ) {
                return EMPTY_PROBE_WORKSPACE
            }
            if (
                findProjectNumberConflict(
                    cleanReg,
                    request.projectNumber,
                    canon !== undefined ? [canon] : []
                ) !== undefined
            ) {
                return EMPTY_PROBE_WORKSPACE
            }
        }
        if (canon === undefined) return { workspaceId, auditProfile: undefined, auditMatchers: undefined }
        return fromKey(canon)
    }
    if (request.projectNumber !== undefined) {
        const matches = Object.entries(cleanReg)
            .filter(([, entry]) => entry.project_number === request.projectNumber)
            .map(([k]) => k)
        return matches.length === 1 && matches[0] !== undefined ? fromKey(matches[0]) : EMPTY_PROBE_WORKSPACE
    }
    const matched = findBestMatchingPathEntry(request.cwd, cleanReg)
    return matched !== undefined ? fromKey(matched.workspaceId) : EMPTY_PROBE_WORKSPACE
}

function resolveProbeDbAndWorkspace(
    request: StagedAuditTrustRequest,
    env: NodeJS.ProcessEnv = process.env
): {
    dbPath: string | null
    workspaceId: string | null
    auditProfile: readonly string[] | undefined
    auditMatchers: Readonly<Record<string, readonly string[]>> | undefined
} {
    if (!isSafeCliPath(request.cwd)) {
        return { dbPath: null, workspaceId: null, auditProfile: undefined, auditMatchers: undefined }
    }
    const rawConfigPath = request.configPath?.trim()
    if (rawConfigPath === '') {
        return { dbPath: null, workspaceId: null, auditProfile: undefined, auditMatchers: undefined }
    }
    const hasExplicitConfig = rawConfigPath !== undefined
    if (hasExplicitConfig && !isSafeCliPath(rawConfigPath)) {
        return { dbPath: null, workspaceId: null, auditProfile: undefined, auditMatchers: undefined }
    }
    const resolvedConfigFile = hasExplicitConfig
        ? path.resolve(request.cwd, rawConfigPath)
        : discoverDefaultConfigPath(request.cwd, env)
    if (!isSafeCliPath(resolvedConfigFile) || hasSymlinkAncestorSync(resolvedConfigFile)) {
        return { dbPath: null, workspaceId: null, auditProfile: undefined, auditMatchers: undefined }
    }
    let configObj: Record<string, unknown> | undefined
    try {
        configObj = readCachedConfigObject(resolvedConfigFile)
    } catch {
        return { dbPath: null, workspaceId: null, auditProfile: undefined, auditMatchers: undefined }
    }
    // [INVARIANT] readCachedConfigObject returns undefined on ENOENT; fail closed for explicit configs.
    if (hasExplicitConfig && configObj === undefined) {
        return { dbPath: null, workspaceId: null, auditProfile: undefined, auditMatchers: undefined }
    }
    const envDb = env['DB_PATH']?.trim()
    const rawCfgDb =
        (typeof configObj?.['db'] === 'string' && configObj['db'].trim() !== ''
            ? configObj['db'].trim()
            : undefined) ??
        (typeof configObj?.['database'] === 'string' && configObj['database'].trim() !== ''
            ? configObj['database'].trim()
            : undefined) ??
        (typeof configObj?.['dbPath'] === 'string' && configObj['dbPath'].trim() !== ''
            ? configObj['dbPath'].trim()
            : undefined)
    const nonEmptyEnvDb = envDb !== undefined && envDb !== '' ? envDb : undefined
    const fromConfig =
        rawCfgDb !== undefined && (hasExplicitConfig || nonEmptyEnvDb === undefined)
    const rawCandidateDb = fromConfig
        ? rawCfgDb
        : (nonEmptyEnvDb ?? defaultDbPath)
    if (!isSafeCliPath(rawCandidateDb)) {
        return { dbPath: null, workspaceId: null, auditProfile: undefined, auditMatchers: undefined }
    }
    const resolveCfgDb = (p: string): string =>
        path.isAbsolute(p) ? p : path.resolve(path.dirname(resolvedConfigFile), p)
    const candidateDb = fromConfig
        ? resolveCfgDb(rawCandidateDb)
        : path.resolve(request.cwd, rawCandidateDb)
    if (!isSafeCliPath(candidateDb) || hasSymlinkAncestorSync(candidateDb)) {
        return { dbPath: null, workspaceId: null, auditProfile: undefined, auditMatchers: undefined }
    }
    const dbStat = fs.lstatSync(candidateDb, { throwIfNoEntry: false })
    const dbPath = dbStat !== undefined && !dbStat.isSymbolicLink() && dbStat.isFile() ? candidateDb : null
    if (dbPath === null) {
        return { dbPath: null, workspaceId: null, auditProfile: undefined, auditMatchers: undefined }
    }

    const rawReg =
        (!hasExplicitConfig ? parseEnvProjectRegistry(env) : undefined) ??
        (isRecord(configObj?.['projectRegistry']) ? configObj['projectRegistry'] : undefined)
    const { workspaceId, auditProfile, auditMatchers } = resolveProbeWorkspaceFromRegistry(request, rawReg)
    return { dbPath, workspaceId, auditProfile, auditMatchers }
}

export async function resolveStagedAuditTrustInProcess(
    request: StagedAuditTrustRequest
): Promise<StagedAuditTrustResult> {
    const prevLevel = logger.getLevel()
    logger.setLevel('error')
    try {
        if (request.cwd.trim() === '' || !isSafeCliPath(request.cwd)) return fallbackResult()
        const cwd = path.resolve(request.cwd)
        const { dbPath, workspaceId, auditProfile, auditMatchers } = resolveProbeDbAndWorkspace({ ...request, cwd })
        if (dbPath === null || workspaceId === null || workspaceId === '' || workspaceId === '*') {
            return fallbackResult()
        }
        const restoreCipherEnv = withScopedSqlCipherEnv(dbPath, cwd)
        try {
            const db = new DatabaseAdapter(dbPath)
            try {
                try {
                    await db.initialize()
                } finally {
                    restoreCipherEnv()
                }
                const latestId = db.getLatestAuditRunId(workspaceId)
                if (latestId === null) {
                    return {
                        trustScore: BASELINE_TRUST_SCORE,
                        baselineScore: BASELINE_TRUST_SCORE,
                        criticalBlocker: false,
                        mode: 'fast_baseline',
                    }
                }
                const runs = db.getRecentAuditRunsByKind(workspaceId, 16)
                const stagedPaths = safeNormalizeRelPaths(request.stagedPaths)
                const modifiedPaths = safeNormalizeRelPaths(request.modifiedPaths)
                const safeGitRoot = await resolveSafeLocalGitRootAsync(cwd)
                if (safeGitRoot === null) return fallbackResult()
                const snapshot = await buildGitAncestrySnapshotAsync(
                    safeGitRoot,
                    runs,
                    undefined,
                    stagedPaths.length > 0 ? stagedPaths : undefined
                )
                const evalRes = evaluateGitAuditTrust({
                    runs,
                    snapshot,
                    ...(auditProfile !== undefined ? { configuredProfile: auditProfile } : {}),
                    ...(auditMatchers !== undefined ? { auditMatchers } : {}),
                    ...(stagedPaths.length > 0 ? { queryPaths: stagedPaths } : {}),
                    ...(modifiedPaths.length > 0 ? { pendingModifiedPaths: modifiedPaths } : {}),
                })
                return {
                    trustScore: evalRes.trustScore,
                    baselineScore: evalRes.baselineScore,
                    criticalBlocker: evalRes.criticalBlocker,
                    mode: 'git',
                }
            } finally {
                db.close()
            }
        } finally {
            restoreCipherEnv()
        }
    } catch (err: unknown) {
        logger.error(
            `[audit-trust] Probe failed; falling back to baseline trust: ${formatCliError(err)}`
        )
        return fallbackResult()
    } finally {
        logger.setLevel(prevLevel)
    }
}

const STDIN_ALLOWED_KEYS = new Set([
    'cwd',
    'workspaceId',
    'projectNumber',
    'configPath',
    'stagedPaths',
    'modifiedPaths',
])

function isBoundedStringArray(val: unknown): val is string[] {
    if (!Array.isArray(val) || val.length > 5000) return false
    for (const item of val) {
        if (typeof item !== 'string' || item.length > 4096) return false
    }
    return true
}

export function parseStdinAuditTrustRequest(raw: unknown): StagedAuditTrustRequest | null {
    if (!isRecord(raw)) return null
    for (const key of Object.keys(raw)) {
        if (!STDIN_ALLOWED_KEYS.has(key)) return null
    }
    if (typeof raw['cwd'] !== 'string') return null
    const cwd = raw['cwd'].trim()
    if (cwd.length === 0 || cwd.length > 4096) return null
    const out: StagedAuditTrustRequest = { cwd }
    if (raw['workspaceId'] !== undefined) {
        if (
            typeof raw['workspaceId'] !== 'string' ||
            raw['workspaceId'].length > 255 ||
            isForbiddenProjectKey(raw['workspaceId']) ||
            raw['workspaceId'].trim() === '*'
        ) {
            return null
        }
        out.workspaceId = raw['workspaceId']
    }
    if (raw['projectNumber'] !== undefined) {
        const num = raw['projectNumber']
        if (typeof num !== 'number' || !Number.isSafeInteger(num) || num <= 0) return null
        out.projectNumber = num
    }
    if (raw['configPath'] !== undefined) {
        if (
            typeof raw['configPath'] !== 'string' ||
            raw['configPath'].trim() === '' ||
            raw['configPath'].length > 4096
        ) {
            return null
        }
        out.configPath = raw['configPath']
    }
    if (raw['stagedPaths'] !== undefined) {
        if (!isBoundedStringArray(raw['stagedPaths'])) return null
        out.stagedPaths = raw['stagedPaths']
    }
    if (raw['modifiedPaths'] !== undefined) {
        if (!isBoundedStringArray(raw['modifiedPaths'])) return null
        out.modifiedPaths = raw['modifiedPaths']
    }
    return out
}

async function runStdinJsonCli(): Promise<void> {
    try {
        const raw = await readBoundedStdin()
        const parsedJson: unknown = JSON.parse(raw)
        const validated = parseStdinAuditTrustRequest(parsedJson)
        if (validated === null) {
            process.stdout.write(`${JSON.stringify(fallbackResult())}\n`)
            return
        }
        const res = await resolveStagedAuditTrustInProcess(validated)
        process.stdout.write(`${JSON.stringify(res)}\n`)
    } catch {
        process.stdout.write(`${JSON.stringify(fallbackResult())}\n`)
    }
}

// [INVARIANT] Sibling handlers (audit-trust-record.ts, audit-trust-query.ts) must not statically import this module or tsup hoists directCliMode() into a shared chunk, breaking import.meta.url === argv[1].
function directCliMode(): 'probe' | 'record' | 'query' | null {
    const argv1 = process.argv[1]
    if (argv1 === undefined) return null
    try {
        const selfPath = path.resolve(fileURLToPath(import.meta.url))
        const targetPath = path.resolve(argv1)
        const same =
            process.platform === 'win32'
                ? selfPath.toLowerCase() === targetPath.toLowerCase()
                : selfPath === targetPath
        if (!same) return null
    } catch {
        return null
    }
    const args = process.argv.slice(2)

    const modeFlags: ('probe' | 'record' | 'query')[] = []
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        if (arg === '--') {
            if (i < args.length - 1) {
                process.stderr.write(
                    `${JSON.stringify({
                        success: false,
                        error: 'Unexpected positional argument passed after -- to audit-trust CLI.',
                        code: 'VALIDATION_ERROR',
                    })}\n`
                )
                process.exitCode = 1
                return null
            }
            break
        }
        if (arg === '--record-stdin-json') {
            modeFlags.push('record')
        } else if (arg === '--query-runs-stdin-json') {
            modeFlags.push('query')
        } else if (arg === '--stdin-json') {
            modeFlags.push('probe')
        } else {
            process.stderr.write(
                `${JSON.stringify({
                    success: false,
                    error: 'Unknown argument passed to audit-trust CLI.',
                    code: 'VALIDATION_ERROR',
                })}\n`
            )
            process.exitCode = 1
            return null
        }
    }
    if (modeFlags.length !== 1) {
        process.stderr.write(
            `${JSON.stringify({
                success: false,
                error: 'Expected exactly one mode flag (--stdin-json, --record-stdin-json, or --query-runs-stdin-json).',
                code: 'VALIDATION_ERROR',
            })}\n`
        )
        process.exitCode = 1
        return null
    }
    return modeFlags[0] ?? null
}

const cliMode = directCliMode()
if (cliMode === 'probe') {
    void runStdinJsonCli()
} else if (cliMode === 'record') {
    void import('./audit-trust-record.js')
        .then((m) => m.runRecordStdinJsonCli())
        .catch(() => {
            process.stdout.write(
                `${JSON.stringify({
                    success: false,
                    error: 'Failed to load audit-trust-record CLI handler',
                    code: 'INTERNAL_ERROR',
                })}\n`
            )
            process.exitCode = 1
        })
} else if (cliMode === 'query') {
    void import('./audit-trust-query.js')
        .then((m) => m.runQueryRunsStdinJsonCli())
        .catch(() => {
            process.stdout.write(
                `${JSON.stringify({
                    success: false,
                    error: 'Failed to load audit-trust-query CLI handler',
                    code: 'INTERNAL_ERROR',
                })}\n`
            )
            process.exitCode = 1
        })
}
