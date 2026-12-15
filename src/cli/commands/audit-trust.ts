/**
 * Lightweight standalone Audit Trust Probe (`dist/cli/commands/audit-trust.js`).
 *
 * [BOUNDARY] Loaded in-process via `import()` on Node.js (`commit.ts`) and via a bounded `5s`
 * `node .../dist/cli/commands/audit-trust.js --stdin-json` subprocess under Bun (since Bun cannot
 * load Node's native SQLCipher addon in-process). Zero ONNX, Commander, or MCP SDK imports.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { z } from 'zod'
import { fileURLToPath } from 'node:url'
import { DatabaseAdapter } from '../../database/sqlite-adapter/database-adapter.js'
import { normalizeAuditRepoPath } from '../../handlers/tools/audit-trust-paths.js'
import {
    BASELINE_TRUST_SCORE,
    buildGitAncestrySnapshotAsync,
    evaluateGitAuditTrust,
} from '../../handlers/tools/audit-trust-scoring.js'
import { readSafeRegularConfigTextSync } from '../../utils/config-file-safety.js'
import { logger } from '../../utils/logger.js'
import {
    parseAuditMatchersRecord,
    parseAuditProfileArray,
} from '../../utils/project-registry-guards.js'
import { readCachedConfigObject, resolveRegistryConfigPath } from '../../utils/registry-config-file.js'
import { createNullProtoRecord, isRecord } from '../../utils/type-guards.js'
import { findBestMatchingPathEntry, findCanonicalRegistryKey } from '../../utils/workspace-registry-match.js'
import { defaultDbPath } from '../default-paths.js'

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

const MAX_STDIN_JSON_BYTES = 262_144
const SQLITE_PLAIN_HEADER = Buffer.from('SQLite format 3\0', 'utf-8')

function isEncryptedSqliteFile(dbPath: string): boolean {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
    let fd: number
    try {
        fd = fs.openSync(dbPath, flags)
    } catch {
        return false
    }
    try {
        if (!fs.fstatSync(fd).isFile()) {
            return false
        }
        const header = Buffer.alloc(16)
        const bytesRead = fs.readSync(fd, header, 0, 16, 0)
        return bytesRead === 16 && !header.equals(SQLITE_PLAIN_HEADER)
    } catch {
        return false
    } finally {
        try {
            fs.closeSync(fd)
        } catch {
            // Best-effort descriptor cleanup
        }
    }
}

function readCipherKeyFromEnvFiles(candidates: readonly string[]): string | undefined {
    for (const filePath of candidates) {
        let loaded: ReturnType<typeof readSafeRegularConfigTextSync>
        try {
            loaded = readSafeRegularConfigTextSync(filePath)
        } catch {
            continue
        }
        if (loaded === undefined) continue
        const content = loaded.content.replace(/^\uFEFF/, '')
        for (const line of content.split('\n')) {
            const trimmed = line.trim()
            if (trimmed === '' || trimmed.startsWith('#')) continue
            const eqIdx = trimmed.indexOf('=')
            if (eqIdx <= 0) continue
            const key = trimmed.slice(0, eqIdx).trim()
            if (key !== 'MJ_DB_ENCRYPTION_KEY' && key !== 'DB_ENCRYPTION_KEY') {
                continue
            }
            const rawVal = trimmed.slice(eqIdx + 1).trim().replace(/^(["'])(.*)\1$/, '$2')
            if (rawVal !== '') return rawVal
        }
    }
    return undefined
}

/**
 * [BOUNDARY] When `dbPath` has an encrypted SQLCipher header and neither `MJ_DB_ENCRYPTION_KEY`
 * nor `DB_ENCRYPTION_KEY` is present in `process.env`, temporarily loads the cipher key from
 * `cwd`, `dirname(dbPath)/..`, or `~/.gemini/config` `.env`/`secrets.env` and restores `process.env`
 * on `finally`. Plaintext SQLite files (`"SQLite format 3\0"`) are never touched.
 */
export function withScopedSqlCipherEnv(dbPath: string, cwd: string): () => void {
    const existingMj = process.env['MJ_DB_ENCRYPTION_KEY']?.trim()
    const existingDb = process.env['DB_ENCRYPTION_KEY']?.trim()
    if ((existingMj !== undefined && existingMj !== '') || (existingDb !== undefined && existingDb !== '')) {
        return () => undefined
    }
    if (!isEncryptedSqliteFile(dbPath)) {
        return () => undefined
    }
    const dbDir = path.dirname(path.resolve(dbPath))
    const dbParentDir = path.dirname(dbDir)
    const home = os.homedir()
    const found = readCipherKeyFromEnvFiles([
        path.resolve(cwd, '.env'),
        path.resolve(cwd, 'secrets.env'),
        path.resolve(dbDir, 'secrets.env'),
        path.resolve(dbDir, '.env'),
        path.resolve(dbParentDir, 'secrets.env'),
        path.resolve(dbParentDir, '.env'),
        path.resolve(home, '.gemini', 'config', 'secrets.env'),
        path.resolve(home, '.gemini', 'config', '.env'),
    ])
    if (found === undefined) {
        return () => undefined
    }
    const hadMjKey = Object.hasOwn(process.env, 'MJ_DB_ENCRYPTION_KEY')
    const prevMjVal = process.env['MJ_DB_ENCRYPTION_KEY']
    process.env['MJ_DB_ENCRYPTION_KEY'] = found
    return () => {
        if (hadMjKey) {
            process.env['MJ_DB_ENCRYPTION_KEY'] = prevMjVal
        } else {
            Reflect.deleteProperty(process.env, 'MJ_DB_ENCRYPTION_KEY')
        }
    }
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

export function discoverDefaultConfigPath(cwd: string): string {
    const envCfg = process.env['MEMORY_JOURNAL_CONFIG']?.trim()
    if (envCfg !== undefined && envCfg !== '') return path.resolve(envCfg)
    const home = os.homedir()
    const candidates = [
        path.join(cwd, 'memory-journal.config.yaml'),
        path.join(cwd, 'memory-journal.config.yml'),
        path.join(cwd, 'memory-journal.config.json'),
        path.join(home, '.gemini', 'config', 'memory-journal.config.json'),
        path.join(home, '.gemini', 'config', 'memory-journal.config.yaml'),
        path.join(home, '.memory-journal', 'config.json'),
    ]
    for (const cand of candidates) {
        const stat = fs.lstatSync(cand, { throwIfNoEntry: false })
        if (stat !== undefined && !stat.isSymbolicLink() && stat.isFile()) return cand
    }
    return resolveRegistryConfigPath()
}

export function parseEnvProjectRegistry(): Record<string, unknown> | undefined {
    const raw = process.env['PROJECT_REGISTRY']?.trim()
    if (raw === undefined || raw === '' || raw.length > 5 * 1024 * 1024) return undefined
    try {
        const parsed: unknown = JSON.parse(raw)
        return isRecord(parsed) ? parsed : undefined
    } catch {
        return undefined
    }
}

interface NormalizedAuditRegistryEntry {
    path?: string
    project_number?: number
    audit_profile?: string[]
    audit_matchers?: Record<string, string[]>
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
    auditProfile: string[] | undefined
    auditMatchers: Record<string, string[]> | undefined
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

    const cleanReg = createNullProtoRecord<NormalizedAuditRegistryEntry>()
    for (const [k, v] of Object.entries(rawReg)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype' || !isRecord(v)) continue
        const prof = parseAuditProfileArray(v['audit_profile'])
        const matchers = parseAuditMatchersRecord(v['audit_matchers'])
        cleanReg[k] = {
            ...(typeof v['path'] === 'string' ? { path: v['path'] } : {}),
            ...(typeof v['project_number'] === 'number' ? { project_number: v['project_number'] } : {}),
            ...(prof !== undefined ? { audit_profile: prof } : {}),
            ...(matchers !== undefined ? { audit_matchers: matchers } : {}),
        }
    }
    const fromKey = (
        id: string
    ): {
        workspaceId: string
        auditProfile: string[] | undefined
        auditMatchers: Record<string, string[]> | undefined
    } => ({
        workspaceId: id,
        auditProfile: cleanReg[id]?.audit_profile,
        auditMatchers: cleanReg[id]?.audit_matchers,
    })
    if (workspaceId !== null) {
        const canon = findCanonicalRegistryKey(workspaceId, cleanReg)
        if (canon === undefined) return { workspaceId, auditProfile: undefined, auditMatchers: undefined }
        if (
            request.projectNumber !== undefined &&
            cleanReg[canon]?.project_number !== undefined &&
            cleanReg[canon].project_number !== request.projectNumber
        ) {
            return EMPTY_PROBE_WORKSPACE
        }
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

function resolveProbeDbAndWorkspace(request: StagedAuditTrustRequest): {
    dbPath: string | null
    workspaceId: string | null
    auditProfile: string[] | undefined
    auditMatchers: Record<string, string[]> | undefined
} {
    const hasExplicitConfig =
        request.configPath !== undefined && request.configPath.trim() !== ''
    const resolvedConfigFile = hasExplicitConfig
        ? path.resolve(request.configPath?.trim() ?? '')
        : discoverDefaultConfigPath(request.cwd)
    let configObj: Record<string, unknown> | undefined
    try {
        configObj = readCachedConfigObject(resolvedConfigFile)
    } catch {
        if (hasExplicitConfig) {
            return { dbPath: null, workspaceId: null, auditProfile: undefined, auditMatchers: undefined }
        }
        configObj = undefined
    }
    const envDb = process.env['DB_PATH']?.trim()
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
    const resolveCfgDb = (p: string): string =>
        path.isAbsolute(p) ? p : path.resolve(path.dirname(resolvedConfigFile), p)
    const candidateDb = hasExplicitConfig
        ? rawCfgDb !== undefined
            ? resolveCfgDb(rawCfgDb)
            : envDb !== undefined && envDb !== ''
              ? path.resolve(request.cwd, envDb)
              : path.resolve(request.cwd, defaultDbPath)
        : envDb !== undefined && envDb !== ''
          ? path.resolve(request.cwd, envDb)
          : rawCfgDb !== undefined
            ? resolveCfgDb(rawCfgDb)
            : path.resolve(request.cwd, defaultDbPath)
    const dbStat = fs.lstatSync(candidateDb, { throwIfNoEntry: false })
    const dbPath = dbStat !== undefined && !dbStat.isSymbolicLink() && dbStat.isFile() ? candidateDb : null

    const rawReg =
        (!hasExplicitConfig ? parseEnvProjectRegistry() : undefined) ??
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
                const snapshot = await buildGitAncestrySnapshotAsync(cwd, runs)
                const stagedPaths = safeNormalizeRelPaths(request.stagedPaths)
                const modifiedPaths = safeNormalizeRelPaths(request.modifiedPaths)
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
    } catch {
        return fallbackResult()
    } finally {
        logger.setLevel(prevLevel)
    }
}

export async function readBoundedStdin(): Promise<string> {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of process.stdin) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf-8')
        total += buf.length
        if (total > MAX_STDIN_JSON_BYTES) {
            throw new Error('stdin JSON payload exceeds 256KB cap')
        }
        chunks.push(buf)
    }
    return Buffer.concat(chunks).toString('utf-8')
}

const STDIN_AUDIT_TRUST_REQUEST_SCHEMA = z
    .object({
        cwd: z.string().trim().min(1).max(4096),
        workspaceId: z.string().max(255).optional(),
        projectNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
        configPath: z.string().max(4096).optional(),
        stagedPaths: z.array(z.string().max(4096)).max(5000).optional(),
        modifiedPaths: z.array(z.string().max(4096)).max(5000).optional(),
    })
    .strict()

async function runStdinJsonCli(): Promise<void> {
    try {
        const raw = await readBoundedStdin()
        const parsedJson: unknown = JSON.parse(raw)
        const validated = STDIN_AUDIT_TRUST_REQUEST_SCHEMA.safeParse(parsedJson)
        if (!validated.success) {
            process.stdout.write(`${JSON.stringify(fallbackResult())}\n`)
            return
        }
        const p = validated.data
        const res = await resolveStagedAuditTrustInProcess({
            cwd: p.cwd,
            ...(p.workspaceId !== undefined ? { workspaceId: p.workspaceId } : {}),
            ...(p.projectNumber !== undefined ? { projectNumber: p.projectNumber } : {}),
            ...(p.configPath !== undefined ? { configPath: p.configPath } : {}),
            ...(p.stagedPaths !== undefined ? { stagedPaths: p.stagedPaths } : {}),
            ...(p.modifiedPaths !== undefined ? { modifiedPaths: p.modifiedPaths } : {}),
        })
        process.stdout.write(`${JSON.stringify(res)}\n`)
    } catch {
        process.stdout.write(`${JSON.stringify(fallbackResult())}\n`)
    }
}

function directCliMode(): 'probe' | 'record' | null {
    const argv1 = process.argv[1]
    if (argv1 === undefined) return null
    const isRecordMode = process.argv.includes('--record-stdin-json')
    const isProbeMode = process.argv.includes('--stdin-json')
    if (!isRecordMode && !isProbeMode) return null
    try {
        const selfPath = path.resolve(fileURLToPath(import.meta.url))
        const targetPath = path.resolve(argv1)
        const same =
            process.platform === 'win32'
                ? selfPath.toLowerCase() === targetPath.toLowerCase()
                : selfPath === targetPath
        if (!same) return null
        return isRecordMode ? 'record' : 'probe'
    } catch {
        return null
    }
}

const cliMode = directCliMode()
if (cliMode === 'probe') {
    void runStdinJsonCli()
} else if (cliMode === 'record') {
    void import('./audit-trust-record.js').then((m) => m.runRecordStdinJsonCli())
}
