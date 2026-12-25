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
import { parseArgs } from 'node:util'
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
    PROJECT_KEY_CONTROL_CHAR_RE,
} from '../../utils/project-registry-guards.js'
import { readCachedConfigObject } from '../../utils/registry-config-file.js'
import { isRecord } from '../../utils/type-guards.js'
import { findBestMatchingPathEntry, findCanonicalRegistryKey } from '../../utils/workspace-registry-match.js'
import { defaultDbPath } from '../default-paths.js'
import {
    MAX_CLI_PATH_LENGTH,
    discoverDefaultConfigPath,
    hasSymlinkAncestorSync,
    isSafeCliPath,
    normalizeAuditProjectRegistry,
    parseEnvProjectRegistry,
    readBoundedStdin,
    withScopedSqlCipherEnv,
} from './audit-trust-env.js'
import {
    fallbackAuditTrustResult as fallbackResult,
    parseStdinAuditTrustRequest,
    type StagedAuditTrustRequest,
    type StagedAuditTrustResult,
} from './audit-trust-stdin.js'
import { formatCliError, stripAnsiAndControlChars } from './cli-output.js'

export { withScopedSqlCipherEnv } from './audit-trust-env.js'
export {
    parseStdinAuditTrustRequest,
    type StagedAuditTrustRequest,
    type StagedAuditTrustResult,
} from './audit-trust-stdin.js'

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
    if (request.workspaceId !== undefined && isForbiddenProjectKey(request.workspaceId)) {
        return EMPTY_PROBE_WORKSPACE
    }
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

const EMPTY_PROBE_LOCATION = {
    dbPath: null,
    workspaceId: null,
    auditProfile: undefined,
    auditMatchers: undefined,
} as const

function isSafeRawProbePath(value: string): boolean {
    return value.length <= MAX_CLI_PATH_LENGTH && !PROJECT_KEY_CONTROL_CHAR_RE.test(value)
}

function resolveProbeCandidateDb(
    configObj: Record<string, unknown> | undefined,
    env: NodeJS.ProcessEnv,
    hasExplicitConfig: boolean
): { ok: true; rawCandidateDb: string; fromConfig: boolean } | { ok: false } {
    let rawCfgDb: string | undefined
    for (const key of ['db', 'database', 'dbPath'] as const) {
        const val = configObj?.[key]
        if (typeof val !== 'string') continue
        if (!isSafeRawProbePath(val)) return { ok: false }
        const trimmed = val.trim()
        if (trimmed !== '') {
            if (!isSafeCliPath(val)) return { ok: false }
            rawCfgDb = trimmed
            break
        }
    }
    if (hasExplicitConfig && rawCfgDb !== undefined) {
        return { ok: true, rawCandidateDb: rawCfgDb, fromConfig: true }
    }
    const rawEnvDb = env['DB_PATH']
    if (rawEnvDb !== undefined && !isSafeRawProbePath(rawEnvDb)) return { ok: false }
    const envDb = rawEnvDb?.trim()
    if (rawEnvDb !== undefined && envDb !== undefined && envDb !== '' && !isSafeCliPath(rawEnvDb)) {
        return { ok: false }
    }
    const nonEmptyEnvDb = envDb !== undefined && envDb !== '' ? envDb : undefined
    if (rawCfgDb !== undefined && nonEmptyEnvDb === undefined) {
        return { ok: true, rawCandidateDb: rawCfgDb, fromConfig: true }
    }
    return { ok: true, rawCandidateDb: nonEmptyEnvDb ?? defaultDbPath, fromConfig: false }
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
    if (!isSafeRawProbePath(request.cwd) || !isSafeCliPath(request.cwd)) {
        return EMPTY_PROBE_LOCATION
    }
    if (
        request.configPath !== undefined &&
        (!isSafeRawProbePath(request.configPath) || !isSafeCliPath(request.configPath))
    ) {
        return EMPTY_PROBE_LOCATION
    }
    const rawConfigPath = request.configPath?.trim()
    if (rawConfigPath === '') return EMPTY_PROBE_LOCATION
    const hasExplicitConfig = rawConfigPath !== undefined
    let resolvedConfigFile: string
    try {
        resolvedConfigFile = hasExplicitConfig
            ? path.resolve(request.cwd, rawConfigPath)
            : discoverDefaultConfigPath(request.cwd, env)
    } catch {
        return EMPTY_PROBE_LOCATION
    }
    if (!isSafeCliPath(resolvedConfigFile) || hasSymlinkAncestorSync(resolvedConfigFile)) {
        return EMPTY_PROBE_LOCATION
    }
    let configObj: Record<string, unknown> | undefined
    try {
        configObj = readCachedConfigObject(resolvedConfigFile)
    } catch {
        return EMPTY_PROBE_LOCATION
    }
    // [INVARIANT] readCachedConfigObject returns undefined on ENOENT; fail closed for explicit configs.
    if (hasExplicitConfig && configObj === undefined) return EMPTY_PROBE_LOCATION
    const dbChoice = resolveProbeCandidateDb(configObj, env, hasExplicitConfig)
    if (!dbChoice.ok) return EMPTY_PROBE_LOCATION
    const { rawCandidateDb, fromConfig } = dbChoice
    if (!isSafeCliPath(rawCandidateDb)) return EMPTY_PROBE_LOCATION
    const resolveCfgDb = (p: string): string =>
        path.isAbsolute(p) ? p : path.resolve(path.dirname(resolvedConfigFile), p)
    const candidateDb = fromConfig
        ? resolveCfgDb(rawCandidateDb)
        : path.resolve(request.cwd, rawCandidateDb)
    if (!isSafeCliPath(candidateDb) || hasSymlinkAncestorSync(candidateDb)) {
        return EMPTY_PROBE_LOCATION
    }
    const dbStat = fs.lstatSync(candidateDb, { throwIfNoEntry: false })
    const dbPath = dbStat !== undefined && !dbStat.isSymbolicLink() && dbStat.isFile() ? candidateDb : null
    if (dbPath === null) return EMPTY_PROBE_LOCATION

    const rawReg =
        (!hasExplicitConfig ? parseEnvProjectRegistry(env) : undefined) ??
        (isRecord(configObj?.['projectRegistry']) ? configObj['projectRegistry'] : undefined)
    const { workspaceId, auditProfile, auditMatchers } = resolveProbeWorkspaceFromRegistry(request, rawReg)
    return { dbPath, workspaceId, auditProfile, auditMatchers }
}

export async function resolveStagedAuditTrustInProcess(
    request: StagedAuditTrustRequest,
    env: NodeJS.ProcessEnv = process.env
): Promise<StagedAuditTrustResult> {
    const prevLevel = logger.getLevel()
    logger.setLevel('error')
    try {
        if (!isSafeRawProbePath(request.cwd) || !isSafeCliPath(request.cwd) || request.cwd.trim() === '') {
            return fallbackResult()
        }
        const cwd = path.resolve(request.cwd)
        const { dbPath, workspaceId, auditProfile, auditMatchers } = resolveProbeDbAndWorkspace(
            { ...request, cwd },
            env
        )
        if (dbPath === null || workspaceId === null || workspaceId === '' || workspaceId === '*') {
            return fallbackResult()
        }
        const restoreCipherEnv = withScopedSqlCipherEnv(dbPath, cwd, env)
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
                    stagedPaths.length > 0 ? stagedPaths : undefined,
                    path.dirname(safeGitRoot)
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
    } catch (err: unknown) {
        const safeMsg = stripAnsiAndControlChars(formatCliError(err), { preserveNewlines: false })
        process.stderr.write(`audit-trust stdin error: ${safeMsg}\n`)
        process.stdout.write(`${JSON.stringify(fallbackResult())}\n`)
    }
}

function writeDirectCliValidationError(error: string): null {
    process.stderr.write(
        `${JSON.stringify({
            success: false,
            error,
            code: 'VALIDATION_ERROR',
        })}\n`
    )
    process.exitCode = 1
    return null
}

// [INVARIANT] Sibling handlers (audit-trust-record.ts, audit-trust-query.ts, audit-trust-stdin.ts) must not statically import this module or tsup hoists directCliMode() into a shared chunk, breaking import.meta.url === argv[1].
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
    let parsed: ReturnType<typeof parseArgs<{
        options: {
            'stdin-json': { type: 'boolean' }
            'record-stdin-json': { type: 'boolean' }
            'query-runs-stdin-json': { type: 'boolean' }
            help: { type: 'boolean'; short: 'h' }
        }
        strict: true
        allowPositionals: true
    }>>
    try {
        parsed = parseArgs({
            args,
            options: {
                'stdin-json': { type: 'boolean' },
                'record-stdin-json': { type: 'boolean' },
                'query-runs-stdin-json': { type: 'boolean' },
                help: { type: 'boolean', short: 'h' },
            },
            strict: true,
            allowPositionals: true,
        })
    } catch {
        return writeDirectCliValidationError('Unknown argument passed to audit-trust CLI.')
    }
    if (parsed.values.help === true) {
        process.stdout.write(
            'Usage: audit-trust <--stdin-json | --record-stdin-json | --query-runs-stdin-json>\n' +
                'Resolve staged audit trust, record an audit run, or query latest audit_runs via stdin JSON.\n'
        )
        return null
    }
    if (parsed.positionals.length > 0) {
        return writeDirectCliValidationError(
            'Unexpected positional argument passed to audit-trust CLI.'
        )
    }

    const modeFlags: ('probe' | 'record' | 'query')[] = []
    if (parsed.values['record-stdin-json'] === true) modeFlags.push('record')
    if (parsed.values['query-runs-stdin-json'] === true) modeFlags.push('query')
    if (parsed.values['stdin-json'] === true) modeFlags.push('probe')

    if (modeFlags.length !== 1) {
        return writeDirectCliValidationError(
            'Expected exactly one mode flag (--stdin-json, --record-stdin-json, or --query-runs-stdin-json).'
        )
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
