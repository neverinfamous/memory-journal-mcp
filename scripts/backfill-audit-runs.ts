/**
 * Dry-run-by-default backfill utility for `audit_runs` (`scripts/backfill-audit-runs.ts`).
 *
 * [INTENT] Scans historical `project_decision` entries tagged with `*-audit` and `convergence`
 * that carry commit SHAs, verifies each SHA against the registered local git repository, and
 * prints reviewable `record_audit_run` payloads (persisting idempotently only when `--apply` is set).
 */

import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
    hasSymlinkAncestorSync,
    isSafeCliPath,
    withScopedSqlCipherEnv,
} from '../src/cli/commands/audit-trust-env.js'
import { isForbiddenProjectKey, isValidProjectPath } from '../src/utils/project-registry-guards.js'
import { formatCliError, stripAnsiAndControlChars } from '../src/cli/commands/cli-output.js'
import { defaultDbPath } from '../src/cli/default-paths.js'
import { DatabaseAdapter } from '../src/database/sqlite-adapter/database-adapter.js'
import {
    BIG_FOUR_CORE_AUDIT_SET,
    KNOWN_DOMAIN_AUDIT_SET,
    inferAndValidateTier,
} from '../src/handlers/tools/audit-trust-paths.js'
import { getSanitizedGitEnv } from '../src/handlers/tools/git-workdir.js'
import { readCachedConfigObject, resolveRegistryConfigPath } from '../src/utils/registry-config-file.js'
import { parseCanonicalPositiveInt } from '../src/utils/safe-positive-int.js'
import { isRecord } from '../src/utils/type-guards.js'

interface CliOptions {
    apply: boolean
    json: boolean
    help: boolean
    configPath?: string | undefined
    dbPath?: string | undefined
    workspaceId?: string | undefined
    limit: number
}

interface CandidateBackfillRun {
    entryId: number
    workspaceId: string
    projectNumber?: number | undefined
    auditKind: string
    tier: 'core' | 'supplementary' | 'domain'
    scopePaths: string[]
    headSha: string
    passCount: number
    outcome: 'converged'
    auditedAt: string
}

const COMMIT_SHA_TOKEN_RE = /\b([0-9a-f]{7,40})\b/i

function parseCliArgs(rawArgv: readonly string[]): CliOptions {
    const parsed = parseArgs({
        args: [...rawArgv],
        options: {
            apply: { type: 'boolean', default: false },
            json: { type: 'boolean', default: false },
            help: { type: 'boolean', short: 'h', default: false },
            config: { type: 'string' },
            db: { type: 'string' },
            workspace: { type: 'string' },
            limit: { type: 'string' },
        },
        strict: true,
        allowPositionals: false,
    })
    const v = parsed.values
    if (v.config !== undefined && v.config.trim() === '') throw new Error('Flag --config cannot be empty.')
    if (v.db !== undefined && v.db.trim() === '') throw new Error('Flag --db cannot be empty.')
    if (v.workspace !== undefined && v.workspace.trim() === '') throw new Error('Flag --workspace cannot be empty.')
    let limit = 500
    if (v.limit !== undefined) {
        const parsedLimit = parseCanonicalPositiveInt(v.limit)
        if (parsedLimit === undefined || parsedLimit > 5000) throw new Error('Flag --limit must be a positive integer between 1 and 5000.')
        limit = parsedLimit
    }
    const resolveSafe = (raw: string, flag: string): string => {
        const trimmed = raw.trim()
        if (!isSafeCliPath(trimmed)) throw new Error(`Unsafe ${flag} path rejected.`)
        return path.resolve(trimmed)
    }
    return {
        apply: v.apply, json: v.json, help: v.help,
        ...(v.config !== undefined ? { configPath: resolveSafe(v.config, '--config') } : {}),
        ...(v.db !== undefined ? { dbPath: resolveSafe(v.db, '--db') } : {}),
        ...(v.workspace !== undefined ? { workspaceId: v.workspace.trim() } : {}),
        limit,
    }
}

const AUDIT_KIND_SLUG_RE = /^[a-z][a-z0-9-]{1,63}$/
const HEX_SHA_7_40_RE = /^[0-9a-f]{7,40}$/i
const COMMIT_PREFIX_SHA_RE = /(?:commit|head|sha)[:\s]+`?([0-9a-f]{7,40})`?/i
const HEX_SHA_40_RE = /^[0-9a-f]{40}$/

function mapTagToAuditKind(tag: string): string | null {
    const lower = tag.trim().toLowerCase()
    if (!lower.endsWith('-audit')) return null
    const stripped = lower.slice(0, -'-audit'.length)
    if (BIG_FOUR_CORE_AUDIT_SET.has(stripped)) {
        return stripped
    }
    if (KNOWN_DOMAIN_AUDIT_SET.has(lower) || lower === 'doc-audit') {
        return lower
    }
    return AUDIT_KIND_SLUG_RE.test(lower) ? lower : null
}

function extractCandidateSha(autoContextRaw: unknown, content: string): string | null {
    const parsedObj: unknown =
        typeof autoContextRaw === 'string' && autoContextRaw.trim() !== ''
            ? (() => {
                  try {
                      return JSON.parse(autoContextRaw)
                  } catch {
                      return null
                  }
              })()
            : autoContextRaw
    if (isRecord(parsedObj) && Array.isArray(parsedObj['commits'])) {
        for (const item of parsedObj['commits']) {
            if (typeof item === 'string' && HEX_SHA_7_40_RE.test(item.trim())) {
                return item.trim()
            }
        }
    }
    const commitMatch = COMMIT_PREFIX_SHA_RE.exec(content)
    if (commitMatch?.[1] !== undefined) return commitMatch[1]
    const fallback = COMMIT_SHA_TOKEN_RE.exec(content)
    return fallback?.[1] ?? null
}

function loadConfigAndRegistry(explicitConfig?: string): { dbPath: string; repoPaths: Map<string, string> } { // [INVARIANT] dbPath: explicitConfig > DB_PATH > default config > defaultDbPath; skips symlink/invalid registry paths.
    const cfgFile = explicitConfig ?? resolveRegistryConfigPath()
    if (!isSafeCliPath(cfgFile) || hasSymlinkAncestorSync(cfgFile)) throw new Error(`Unsafe config path: ${cfgFile}`)
    let cfgObj: Record<string, unknown> | undefined
    try { cfgObj = readCachedConfigObject(cfgFile) } catch (err: unknown) {
        const code = isRecord(err) && typeof err['code'] === 'string' ? err['code'] : undefined
        if (explicitConfig !== undefined || code !== 'ENOENT') throw err
    }
    if (explicitConfig !== undefined && cfgObj === undefined) throw new Error(`Config file not found: ${cfgFile}`) // [INVARIANT] ENOENT returns undefined
    const pickStr = (k: string): string | undefined =>
        typeof cfgObj?.[k] === 'string' && cfgObj[k].trim() !== '' ? cfgObj[k].trim() : undefined
    const rawCfgDb = pickStr('db') ?? pickStr('database') ?? pickStr('dbPath')
    const envDb = process.env['DB_PATH']?.trim()
    const baseCfg = explicitConfig !== undefined && rawCfgDb !== undefined ? rawCfgDb : undefined
    const rawDbSel = baseCfg ?? (envDb !== undefined && envDb !== '' ? envDb : rawCfgDb)
    if (rawDbSel !== undefined && !isSafeCliPath(rawDbSel)) throw new Error('Unsafe database path rejected.')
    const resolvedDb = baseCfg !== undefined ? path.resolve(path.dirname(cfgFile), baseCfg)
        : envDb !== undefined && envDb !== '' ? path.resolve(envDb)
        : rawCfgDb !== undefined ? path.resolve(path.dirname(cfgFile), rawCfgDb) : path.resolve(defaultDbPath)
    const repoPaths = new Map<string, string>()
    const ancestorCache = new Map<string, boolean>()
    const rawReg = isRecord(cfgObj?.['projectRegistry']) ? cfgObj['projectRegistry'] : undefined
    if (rawReg !== undefined) {
        for (const [ws, val] of Object.entries(rawReg)) {
            if (isForbiddenProjectKey(ws) || !isRecord(val) || typeof val['path'] !== 'string') continue
            const p = val['path'].trim()
            if (p === '' || !isSafeCliPath(p)) continue
            const resolved = path.resolve(path.dirname(cfgFile), p)
            if (!isValidProjectPath(resolved) || hasSymlinkAncestorSync(resolved, ancestorCache)) continue
            const repoStat = fs.lstatSync(resolved, { throwIfNoEntry: false })
            if (repoStat !== undefined && !repoStat.isSymbolicLink() && repoStat.isDirectory()) {
                repoPaths.set(ws, resolved)
            }
        }
    }
    return { dbPath: resolvedDb, repoPaths }
}

function createExistingWorkspaceLookup(
    adapter: DatabaseAdapter
): (ws: string) => { keys: Set<string>; entryIds: Set<number> } {
    const existingByWorkspace = new Map<string, { keys: Set<string>; entryIds: Set<number> }>()
    return (ws: string) => {
        const cached = existingByWorkspace.get(ws)
        if (cached !== undefined) return cached
        const keys = new Set<string>()
        const entryIds = new Set<number>()
        let offset = 0
        for (;;) {
            const { runs, total } = adapter.listAuditRuns({ workspaceId: ws, limit: 500, offset })
            for (const r of runs) {
                keys.add(`${r.auditKind}\0${r.headSha}`)
                if (r.entryId !== null) entryIds.add(r.entryId)
            }
            offset += runs.length
            if (runs.length === 0 || offset >= total) break
        }
        const built = { keys, entryIds }
        existingByWorkspace.set(ws, built)
        return built
    }
}

const BATCH_SHA_RE = /^[0-9a-f]{7,40}$/i

// [SIDE-EFFECT] Spawns `git --no-optional-locks cat-file --batch-check` (15s timeout, 4 MiB cap).
// [BOUNDARY] Fails closed by mapping invalid or unverified SHAs to null.
async function batchVerifyRepoShasAsync(
    repoRoot: string,
    items: readonly { key: string; rawSha: string }[]
): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>()
    const validItems = items.filter((item) => BATCH_SHA_RE.test(item.rawSha) || (out.set(item.key, null), false))
    if (validItems.length === 0) return out
    return await new Promise<Map<string, string | null>>((resolve) => {
        const failAll = () => {
            for (const item of validItems) out.set(item.key, null)
            resolve(out)
        }
        const child = spawn(
            'git',
            ['--no-optional-locks', 'cat-file', '--batch-check=%(objecttype) %(objectname)'],
            { cwd: repoRoot, env: getSanitizedGitEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
        )
        const chunks: Buffer[] = []
        let settled = false
        let stdoutBytes = 0
        const maxStdoutBytes = 4 * 1024 * 1024
        const timer = setTimeout(() => abort(true), 15_000)
        timer.unref()
        const abort = (killChild: boolean): void => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (killChild) child.kill()
            failAll()
        }
        child.stdout.on('data', (chunk: Buffer) => {
            if (settled) return
            stdoutBytes += chunk.length
            if (stdoutBytes > maxStdoutBytes) abort(true)
            else chunks.push(chunk)
        })
        child.on('error', () => abort(false))
        child.stdin.on('error', () => abort(true))
        child.on('close', (code) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (code !== 0) return failAll()
            const lines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/)
            for (let i = 0; i < validItems.length; i++) {
                const item = validItems[i]
                if (item === undefined) continue
                const line = lines[i]?.trim() ?? ''
                const sha = line.startsWith('commit ') ? line.slice(7).trim().toLowerCase() : ''
                out.set(item.key, HEX_SHA_40_RE.test(sha) ? sha : null)
            }
            resolve(out)
        })
        child.stdin.end(validItems.map((item) => `${item.rawSha}^{commit}\n`).join(''))
    })
}

async function resolveUniqueCommitShasAsync(
    pairs: readonly { key: string; repoRoot: string; rawSha: string }[]
): Promise<Map<string, string | null>> {
    const resolved = new Map<string, string | null>()
    if (pairs.length === 0) return resolved
    const byRepo = new Map<string, Array<{ key: string; rawSha: string }>>()
    for (const p of pairs) {
        const list = byRepo.get(p.repoRoot)
        if (list !== undefined) list.push({ key: p.key, rawSha: p.rawSha })
        else byRepo.set(p.repoRoot, [{ key: p.key, rawSha: p.rawSha }])
    }
    const repoEntries = Array.from(byRepo.entries())
    const chunkSize = 4
    for (let i = 0; i < repoEntries.length; i += chunkSize) {
        const chunk = repoEntries.slice(i, i + chunkSize)
        const settled = await Promise.allSettled(
            chunk.map(([repoRoot, items]) => batchVerifyRepoShasAsync(repoRoot, items))
        )
        for (const outcome of settled) {
            if (outcome.status !== 'fulfilled') continue
            for (const [k, v] of outcome.value) resolved.set(k, v)
        }
    }
    return resolved
}

interface PendingBackfillEntry {
    entry: ReturnType<DatabaseAdapter['searchByDateRange']>['entries'][number]
    ws: string
    mappedKinds: string[]
    rawSha: string
    key: string
}

function collectPendingBackfillEntries(
    entries: ReturnType<DatabaseAdapter['searchByDateRange']>['entries'],
    validRepoRoots: ReadonlyMap<string, string>,
    getExisting: (ws: string) => { keys: Set<string>; entryIds: Set<number> }
): {
    pending: PendingBackfillEntry[]
    uniqueShaPairs: Map<string, { key: string; repoRoot: string; rawSha: string }>
    skipped: Array<{ entryId: number; reason: string }>
} {
    const pending: PendingBackfillEntry[] = []
    const uniqueShaPairs = new Map<string, { key: string; repoRoot: string; rawSha: string }>()
    const skipped: Array<{ entryId: number; reason: string }> = []
    for (const entry of entries) {
        const mappedKinds: string[] = []
        for (const t of entry.tags) {
            const mapped = mapTagToAuditKind(t)
            if (mapped !== null && !mappedKinds.includes(mapped)) mappedKinds.push(mapped)
        }
        if (mappedKinds.length === 0) continue
        const ws = (entry.workspaceId ?? '').trim()
        if (ws === '' || ws === '*' || ws.toLowerCase() === 'default') {
            skipped.push({ entryId: entry.id, reason: `Non-concrete workspace '${ws || 'default'}'` })
            continue
        }
        const repoRoot = validRepoRoots.get(ws)
        if (repoRoot === undefined) {
            skipped.push({ entryId: entry.id, reason: `No local repo path registered for '${ws}'` })
            continue
        }
        if (getExisting(ws).entryIds.has(entry.id)) {
            skipped.push({ entryId: entry.id, reason: 'Already recorded (entry_id)' })
            continue
        }
        const rawSha = extractCandidateSha(entry.autoContext ?? null, entry.content)
        if (rawSha === null) {
            skipped.push({ entryId: entry.id, reason: 'No commit SHA found in auto_context or content' })
            continue
        }
        const key = `${repoRoot}\0${rawSha.toLowerCase()}`
        if (!uniqueShaPairs.has(key)) uniqueShaPairs.set(key, { key, repoRoot, rawSha })
        pending.push({ entry, ws, mappedKinds, rawSha, key })
    }
    return { pending, uniqueShaPairs, skipped }
}

async function collectCandidates(
    adapter: DatabaseAdapter,
    repoPaths: ReadonlyMap<string, string>,
    options: CliOptions
): Promise<{ candidates: CandidateBackfillRun[]; skipped: Array<{ entryId: number; reason: string }> }> {
    const { entries } = adapter.searchByDateRange('1970-01-01', '2999-12-31', {
        entryType: 'project_decision',
        tags: ['convergence'],
        limit: options.limit,
        ...(options.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
    })
    const getExisting = createExistingWorkspaceLookup(adapter)
    const validRepoRoots = new Map<string, string>()
    const repoEntries = Array.from(repoPaths.entries())
    const accessResults = await Promise.allSettled(
        repoEntries.map(async ([, repoRoot]) => {
            await fs.promises.access(repoRoot)
        })
    )
    for (let i = 0; i < repoEntries.length; i++) {
        const pair = repoEntries[i]
        const outcome = accessResults[i]
        if (pair !== undefined && outcome?.status === 'fulfilled') {
            validRepoRoots.set(pair[0], pair[1])
        }
    }

    const { pending, uniqueShaPairs, skipped } = collectPendingBackfillEntries(
        entries,
        validRepoRoots,
        getExisting
    )
    const candidates: CandidateBackfillRun[] = []
    const verifiedMap = await resolveUniqueCommitShasAsync(Array.from(uniqueShaPairs.values()))
    for (const item of pending) {
        const verifiedSha = verifiedMap.get(item.key) ?? null
        if (verifiedSha === null) {
            skipped.push({ entryId: item.entry.id, reason: `Unresolvable commit SHA '${item.rawSha}'` })
            continue
        }
        const existing = getExisting(item.ws)
        for (const auditKind of item.mappedKinds) {
            if (existing.entryIds.has(item.entry.id) || existing.keys.has(`${auditKind}\0${verifiedSha}`)) {
                skipped.push({
                    entryId: item.entry.id,
                    reason: `Already recorded (${auditKind} @ ${verifiedSha.slice(0, 8)})`,
                })
                continue
            }
            existing.keys.add(`${auditKind}\0${verifiedSha}`)
            candidates.push({
                entryId: item.entry.id,
                workspaceId: item.ws,
                ...(typeof item.entry.projectNumber === 'number'
                    ? { projectNumber: item.entry.projectNumber }
                    : {}),
                auditKind,
                tier: inferAndValidateTier(auditKind, undefined),
                scopePaths: ['*'],
                headSha: verifiedSha,
                passCount: /\b3\/3\b/.test(item.entry.content) ? 3 : 2,
                outcome: 'converged',
                auditedAt: item.entry.timestamp,
            })
        }
    }
    return { candidates, skipped }
}

export async function runBackfillCli(rawArgv = process.argv.slice(2)): Promise<void> {
    const options = parseCliArgs(rawArgv)
    if (options.help) {
        process.stdout.write(
            'Usage: tsx scripts/backfill-audit-runs.ts [--apply] [--json] [--workspace <id>] [--config <path>] [--db <path>] [--limit <1..5000>]\n'
        )
        return
    }
    const { dbPath: cfgDbPath, repoPaths } = loadConfigAndRegistry(options.configPath)
    const dbPath = options.dbPath ?? cfgDbPath
    if (!isSafeCliPath(dbPath) || hasSymlinkAncestorSync(dbPath)) throw new Error(`Unsafe database path: ${dbPath}`)
    const stat = await fs.promises.lstat(dbPath).catch((err: unknown) => {
        const code = isRecord(err) && typeof err['code'] === 'string' ? err['code'] : undefined
        if (code === 'ENOENT') return null
        throw err
    })
    if (stat === null) throw new Error(`Database file does not exist: ${dbPath}`)
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`Database path must be a regular non-symlink file: ${dbPath}`)
    const restoreCipherEnv = withScopedSqlCipherEnv(dbPath, process.cwd())
    let adapter: DatabaseAdapter | undefined
    try {
        adapter = new DatabaseAdapter(dbPath)
        await adapter.initialize()
    } catch (err: unknown) {
        adapter?.close()
        throw err
    } finally {
        restoreCipherEnv()
    }
    try {
        const { candidates, skipped } = await collectCandidates(adapter, repoPaths, options)
        const insertedIds: number[] = []
        if (options.apply) {
            adapter.executeInTransaction(() => {
                for (const c of candidates) {
                    const rec = adapter.recordAuditRun({
                        workspaceId: c.workspaceId,
                        ...(c.projectNumber !== undefined ? { projectNumber: c.projectNumber } : {}),
                        auditKind: c.auditKind,
                        tier: c.tier,
                        scopePaths: c.scopePaths,
                        headSha: c.headSha,
                        passCount: c.passCount,
                        outcome: c.outcome,
                        entryId: c.entryId,
                        auditedAt: c.auditedAt,
                    })
                    insertedIds.push(rec.id)
                }
            })
        }
        const summary = {
            mode: options.apply ? 'applied' : 'dry-run',
            candidateCount: candidates.length,
            insertedCount: insertedIds.length,
            skippedCount: skipped.length,
            candidates,
            skipped,
        }
        if (options.json) {
            process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
        } else {
            process.stdout.write(
                `[${summary.mode}] candidates=${String(candidates.length)} inserted=${String(insertedIds.length)} skipped=${String(skipped.length)}\n`
            )
            for (const c of candidates) {
                process.stdout.write(
                    `  - entry=#${String(c.entryId)} ws=${stripAnsiAndControlChars(c.workspaceId, { preserveNewlines: false })} kind=${c.auditKind} (${c.tier}) sha=${c.headSha.slice(0, 8)} at=${stripAnsiAndControlChars(c.auditedAt, { preserveNewlines: false })}\n`
                )
            }
        }
    } finally {
        adapter.close()
    }
}

const isMain =
    process.argv[1] !== undefined &&
    (process.platform === 'win32'
        ? path.resolve(process.argv[1]).toLowerCase() ===
          path.resolve(fileURLToPath(import.meta.url)).toLowerCase()
        : path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)))

if (isMain) {
    runBackfillCli().catch((err: unknown) => {
        process.stderr.write(`${formatCliError(err)}\n`)
        process.exitCode = 1
    })
}
