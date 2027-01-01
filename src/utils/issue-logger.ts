import * as fs from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SENSITIVE_KEY_RE, sanitizeErrorForLogging } from './security-utils.js'
import { redactUrlPassword } from '../audit/audit-arg-scrubber.js'
import { isCrossRealmDate, isCrossRealmError, stripAnsiAndControlChars, tryResolveToJson } from './sanitize-value-helpers.js'
import { createNullProtoRecord, getErrnoCode, isRecord } from './type-guards.js'
import { getRequestContext } from './request-context.js'

const SENSITIVE_CLI_FLAG_RE =
    /^--(?:[a-z0-9_-]+[-_])?(?:auth[-_]?token|authorization|auth[-_]?header|bearer|token|client[-_]?secret|secret|password|passwd|passphrase|api[-_]?key|apikey|webhook[-_]?auth|webhook[-_]?url|encryption[-_]?key|private[-_]?key|credential|cookie|key)(?:=(.*))?$/i

const MAX_ISSUE_STRING_LENGTH = 500
const MAX_ISSUE_RAW_SCRUB_CHARS = 1024
const MAX_ISSUE_COLLECTION_ITEMS = 50
const MAX_ISSUE_TOTAL_NODES = 250
const MAX_ISSUE_LINE_BYTES = 32_768
const MAX_ISSUE_LOG_BYTES = 10 * 1024 * 1024
const MAX_ISSUE_ARCHIVES = 3

function scrubAndTruncateIssueString(val: string, maxLen = MAX_ISSUE_STRING_LENGTH): string {
    const rawCap = Math.max(MAX_ISSUE_RAW_SCRUB_CHARS, maxLen) + 1024
    const bounded = val.length > rawCap ? val.slice(0, rawCap) : val
    const clean = stripAnsiAndControlChars(sanitizeErrorForLogging(bounded), {
        preserveNewlines: false,
    })
    return clean.length > maxLen || val.length > maxLen ? `${clean.slice(0, maxLen)}...[truncated]` : clean
}

function sanitizeCliArgList(
    args: unknown[],
    depth: number,
    seen: WeakSet<WeakKey>,
    budget: { count: number }
): unknown[] {
    const out: unknown[] = []
    let redactNext = false
    const limit = Math.min(args.length, MAX_ISSUE_COLLECTION_ITEMS)
    for (let i = 0; i < limit; i++) {
        const item = args[i]
        if (redactNext) {
            if (typeof item === 'string' && SENSITIVE_CLI_FLAG_RE.exec(item) !== null) {
                const eqIdx = item.indexOf('=')
                if (eqIdx !== -1) {
                    out.push(`${item.slice(0, eqIdx + 1)}[REDACTED]`)
                    redactNext = false
                } else {
                    out.push(item)
                    redactNext = true
                }
                continue
            }
            out.push('[REDACTED]')
            redactNext = false
            continue
        }
        if (typeof item === 'string') {
            const flagMatch = SENSITIVE_CLI_FLAG_RE.exec(item)
            if (flagMatch !== null) {
                const eqIdx = item.indexOf('=')
                if (eqIdx !== -1) {
                    out.push(`${item.slice(0, eqIdx + 1)}[REDACTED]`)
                } else {
                    out.push(item)
                    redactNext = true
                }
                continue
            }
            out.push(scrubAndTruncateIssueString(item))
            continue
        }
        out.push(sanitizeIssueInput(item, depth + 1, seen, budget))
    }
    if (args.length > MAX_ISSUE_COLLECTION_ITEMS) {
        out.push(`...[+${String(args.length - MAX_ISSUE_COLLECTION_ITEMS)} more]`)
    }
    return out
}

export function sanitizeIssueInput(
    value: unknown,
    depth = 0,
    seen = new WeakSet(),
    budget: { count: number } = { count: 0 }
): unknown {
    if (value === null || value === undefined) return value
    if (depth > 8 || budget.count >= MAX_ISSUE_TOTAL_NODES) return '[Truncated]'
    if (typeof value === 'string') return scrubAndTruncateIssueString(value)
    if (typeof value === 'function') return '[Function]'
    if (typeof value === 'bigint') return value.toString()
    if (typeof value !== 'object') return value
    if (isCrossRealmDate(value)) {
        return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
    }
    if (value instanceof URL) return scrubAndTruncateIssueString(redactUrlPassword(value))
    if (isCrossRealmError(value)) return scrubAndTruncateIssueString(`${value.name}: ${value.message}`)
    if (seen.has(value)) return '[Circular]'
    budget.count++
    seen.add(value)
    try {
        if (Array.isArray(value)) {
            return sanitizeCliArgList(value, depth, seen, budget)
        }
        const jsonRes = tryResolveToJson(value)
        if (jsonRes.resolved) {
            return sanitizeIssueInput(jsonRes.value, depth + 1, seen, budget)
        }
        if (!isRecord(value)) return '[Unserializable]'
        const clean = createNullProtoRecord()
        let count = 0
        let extra = 0
        for (const k in value) {
            if (!Object.hasOwn(value, k)) continue
            const v = value[k]
            if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k === 'toJSON' || typeof v === 'function') continue
            if (count >= MAX_ISSUE_COLLECTION_ITEMS) {
                extra++
                continue
            }
            count++
            const safeKey = scrubAndTruncateIssueString(k, 256)
            if (SENSITIVE_KEY_RE.test(k) || (safeKey !== k && SENSITIVE_KEY_RE.test(safeKey))) {
                clean[safeKey] = '[REDACTED]'
            } else {
                clean[safeKey] = sanitizeIssueInput(v, depth + 1, seen, budget)
            }
        }
        if (extra > 0) {
            clean['_truncatedKeys'] = extra
        }
        return clean
    } finally {
        seen.delete(value)
    }
}

export interface AgentIssue {
    timestamp: string
    level: 'error' | 'warn' | 'info'
    source: 'CLI' | 'MCP'
    action: string
    input: unknown
    error: string
}

const loggedErrorObjects = new WeakSet()
const MAX_PENDING_ISSUE_LINES = 1000
let cachedLogsDir: string | null = null
let logsDirEnsured = false
let pendingLines: string[] = []
let pendingLinesHead = 0
let flushScheduled = false
let activeFlush: Promise<void> = Promise.resolve()

function resolveLogsDir(): string {
    if (cachedLogsDir !== null) {
        return cachedLogsDir
    }
    const __filename = fileURLToPath(import.meta.url)
    let rootDir = path.dirname(__filename)
    while (!fs.existsSync(path.join(rootDir, 'package.json')) && rootDir !== path.parse(rootDir).root) {
        rootDir = path.dirname(rootDir)
    }
    cachedLogsDir = path.join(rootDir, 'logs')
    return cachedLogsDir
}

async function isUnsafeIssueFile(targetPath: string): Promise<boolean> {
    try {
        const info = await fsPromises.lstat(targetPath)
        return info.isSymbolicLink() || !info.isFile()
    } catch (err: unknown) {
        return getErrnoCode(err) !== 'ENOENT'
    }
}

async function rotateArchivePair(logFile: string, index: number): Promise<boolean> {
    const oldArchive = `${logFile}.${String(index)}`
    const newArchive = `${logFile}.${String(index + 1)}`
    if ((await isUnsafeIssueFile(oldArchive)) || (await isUnsafeIssueFile(newArchive))) {
        return false
    }
    try {
        await fsPromises.rename(oldArchive, newArchive)
        return true
    } catch (renameErr: unknown) {
        return getErrnoCode(renameErr) === 'ENOENT'
    }
}

async function rotateIssueLogIfNeeded(logFile: string): Promise<boolean> {
    try {
        const info = await fsPromises.lstat(logFile)
        if (info.isSymbolicLink() || !info.isFile()) return false
        if (info.size < MAX_ISSUE_LOG_BYTES) return true
        const archiveIndices = Array.from(
            { length: Math.max(0, MAX_ISSUE_ARCHIVES - 1) },
            (_, offset) => MAX_ISSUE_ARCHIVES - 1 - offset
        )
        const rotatedAll = await archiveIndices.reduce<Promise<boolean>>(
            async (okPromise, idx) => ((await okPromise) ? rotateArchivePair(logFile, idx) : false),
            Promise.resolve(true)
        )
        if (!rotatedAll) return false
        const firstArchive = `${logFile}.1`
        if (await isUnsafeIssueFile(firstArchive)) return false
        await fsPromises.rename(logFile, firstArchive)
        return true
    } catch (err: unknown) {
        return getErrnoCode(err) === 'ENOENT'
    }
}

async function openIssueLogForAppend(
    logFile: string
): Promise<{ fh: fsPromises.FileHandle; stat?: fs.BigIntStats } | undefined> {
    const useWin32StatPair = (fs.constants.O_NOFOLLOW ?? 0) === 0
    if (!useWin32StatPair) {
        const noFollowNonBlock = (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
        try {
            const fh = await fsPromises.open(
                logFile,
                fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | noFollowNonBlock,
                0o600
            )
            return { fh }
        } catch (err: unknown) {
            const errCode = getErrnoCode(err)
            if (errCode === 'ELOOP' || errCode === 'ENXIO') return undefined
            throw err
        }
    }
    try {
        const fh = await fsPromises.open(
            logFile,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            0o600
        )
        return { fh }
    } catch (err: unknown) {
        const errCode = getErrnoCode(err)
        if (errCode === 'ELOOP' || errCode === 'ENXIO') return undefined
        if (errCode !== 'EEXIST') throw err
        // Open existing file first, then verify via fstat + post-open lstat dev/ino match.
        const fh = await fsPromises.open(
            logFile,
            fs.constants.O_WRONLY | fs.constants.O_APPEND,
            0o600
        )
        try {
            const fhStat = await fh.stat({ bigint: true })
            const postLstat = await fsPromises.lstat(logFile, { bigint: true })
            if (
                !fhStat.isFile() ||
                postLstat.isSymbolicLink() ||
                !postLstat.isFile() ||
                postLstat.dev !== fhStat.dev ||
                postLstat.ino !== fhStat.ino
            ) {
                await fh.close().catch(() => undefined)
                return undefined
            }
            return { fh, stat: fhStat }
        } catch (verifyErr: unknown) {
            await fh.close().catch(() => undefined)
            throw verifyErr
        }
    }
}

async function drainIssueQueue(): Promise<void> {
    if (pendingLines.length - pendingLinesHead === 0) return
    const batch =
        pendingLinesHead > 0
            ? pendingLines.slice(pendingLinesHead).join('')
            : pendingLines.join('')
    pendingLines = []
    pendingLinesHead = 0
    try {
        const logsDir = resolveLogsDir()
        if (!logsDirEnsured) {
            await fsPromises.mkdir(logsDir, { recursive: true, mode: 0o700 })
            logsDirEnsured = true
        }
        const logFile = path.join(logsDir, 'agent-issues.jsonl')
        if (!(await rotateIssueLogIfNeeded(logFile))) return
        const opened = await openIssueLogForAppend(logFile)
        if (opened === undefined) return
        const { fh } = opened
        try {
            const fhStat = opened.stat ?? (await fh.stat({ bigint: true }))
            if (!fhStat.isFile()) return
            if (process.platform !== 'win32' && (Number(fhStat.mode) & 0o777) !== 0o600) {
                await fh.chmod(0o600).catch(() => undefined)
            }
            await fh.writeFile(batch, 'utf8')
        } finally {
            await fh.close().catch(() => undefined)
        }
    } catch (e) {
        if (getErrnoCode(e) === 'ENOENT') {
            logsDirEnsured = false
        }
        // Log sanitized error to stderr rather than rethrowing so logging failures do not crash the process.
        const safeErr = stripAnsiAndControlChars(
            sanitizeErrorForLogging(e instanceof Error ? e.message : String(e)),
            { preserveNewlines: false }
        )
        console.error('Failed to write to agent-issues.jsonl:', safeErr)
    }
}

function scheduleFlush(): void {
    if (flushScheduled) return
    flushScheduled = true
    queueMicrotask(() => {
        flushScheduled = false
        activeFlush = activeFlush.then(() => drainIssueQueue())
    })
}

export async function flushAgentIssues(): Promise<void> {
    activeFlush = activeFlush.then(() => drainIssueQueue())
    await activeFlush
}

function hasOwnTrueFlag(obj: Record<string, unknown>, key: string): boolean {
    const desc = Object.getOwnPropertyDescriptor(obj, key)
    return desc !== undefined && 'value' in desc && desc.value === true
}

function isTestDbIssueInput(input: unknown): boolean {
    if (!isRecord(input)) return false
    try {
        return hasOwnTrueFlag(input, 'use_test_db') || hasOwnTrueFlag(input, 'useTestDb')
    } catch {
        return false
    }
}

// [SIDE-EFFECT] Fire-and-forget microtask write/rotation to logs/agent-issues.jsonl (10 MB x 3, 1000-line drop cap); suppressed in test env and use_test_db. Call flushAgentIssues() on teardown.
export function logAgentIssue(
    issue: Omit<AgentIssue, 'timestamp' | 'level'>,
    dedupError?: unknown
): void {
    if (
        process.env['NODE_ENV'] === 'test' ||
        process.env['VITEST'] !== undefined ||
        process.env['VITEST_WORKER_ID'] !== undefined ||
        process.env['PLAYWRIGHT_TEST'] !== undefined ||
        process.env['E2E_TEST'] === 'true' ||
        process.env['DISABLE_ISSUE_LOGGING'] === 'true' ||
        getRequestContext()?.useTestDb === true ||
        isTestDbIssueInput(issue.input)
    ) {
        return
    }
    if (dedupError !== null && typeof dedupError === 'object') {
        if (loggedErrorObjects.has(dedupError)) return
        loggedErrorObjects.add(dedupError)
    }

    const fullIssue: AgentIssue = {
        timestamp: new Date().toISOString(),
        level: 'error',
        source: issue.source,
        action: scrubAndTruncateIssueString(issue.action, 256),
        input: sanitizeIssueInput(issue.input),
        error: scrubAndTruncateIssueString(issue.error, 2048),
    }

    if (pendingLines.length - pendingLinesHead >= MAX_PENDING_ISSUE_LINES) {
        pendingLinesHead++
        if (pendingLinesHead >= 128) {
            pendingLines = pendingLines.slice(pendingLinesHead)
            pendingLinesHead = 0
        }
    }
    let serialized: string
    try {
        serialized = JSON.stringify(fullIssue)
    } catch {
        try {
            serialized = JSON.stringify(fullIssue, (_key: string, val: unknown) =>
                typeof val === 'bigint' ? val.toString() : val
            )
        } catch {
            serialized = JSON.stringify({
                timestamp: fullIssue.timestamp,
                level: fullIssue.level,
                source: fullIssue.source,
                action: fullIssue.action,
                input: '[Unserializable]',
                error: fullIssue.error,
            })
        }
    }
    if (
        serialized.length * 3 > MAX_ISSUE_LINE_BYTES &&
        Buffer.byteLength(serialized, 'utf8') > MAX_ISSUE_LINE_BYTES
    ) {
        serialized = JSON.stringify({
            timestamp: fullIssue.timestamp,
            level: fullIssue.level,
            source: fullIssue.source,
            action: fullIssue.action,
            input: '[Truncated]',
            error: fullIssue.error.slice(0, 1024),
        })
    }
    pendingLines.push(serialized + '\n')
    scheduleFlush()
}
