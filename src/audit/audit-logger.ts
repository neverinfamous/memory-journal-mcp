/**
 * memory-journal-mcp — Operational Telemetry Logger
 *
 * Async-buffered JSONL writer for operational telemetry. Appends one
 * JSON object per line to a configurable file path, or writes to
 * stderr for containerised deployments (`--audit-log stderr`).
 *
 * Architecture aligned with postgres-mcp's production-proven logger:
 *   - JSONL format: one JSON object per line
 *   - Async buffered: 50-entry high-water mark + 100ms auto-flush
 *   - Rotation: configurable max size, keep 5 historical archives (.1–.5)
 *   - Graceful close: flushes remaining entries and stops the timer
 *   - Backward chunked read: recent() reads backward in 64KB chunks (`AUDIT_SEARCH_CHUNK_BYTES`) until `count` entries are collected
 *   - stderr mode: `--audit-log stderr` routes to process.stderr
 *
 * Non-throwing by design: telemetry failures log to stderr but never
 * propagate to tool callers.
 */

import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { AuditConfig, AuditEntry, AuditSearchFilters } from './types.js'
import { logger } from '../utils/logger.js'
import { getRequestContext } from '../utils/request-context.js'
import { getErrnoCode } from '../utils/type-guards.js'
import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { sliceForLogScrub } from '../utils/sanitize-value-helpers.js'
import { serializeBoundedAuditEntry } from './audit-entry-serializer.js'
import { appendRegularFileNoFollow, rotateAuditLogFiles, searchAuditFileBackward } from './audit-file-helpers.js'
import { compileAuditSearchFilters } from './audit-filter-helpers.js'

// ============================================================================
// Constants
// ============================================================================

/** Maximum entries to buffer before forcing a flush */
const BUFFER_HIGH_WATER = 50

/** Auto-flush interval in milliseconds */
const FLUSH_INTERVAL_MS = 100

/** Default number of recent entries returned by `recent()` */
const DEFAULT_RECENT_COUNT = 50

/** Special logPath value that routes audit output to stderr */
const STDERR_SENTINEL = 'stderr'

/** Default number of archives to keep */
const MAX_ARCHIVES = 5

// ============================================================================
// AuditLogger Class
// ============================================================================

export class AuditLogger {
    readonly config: AuditConfig

    private buffer: string[] = []
    private bufferHead = 0
    private flushTimer: ReturnType<typeof setTimeout> | null = null
    private flushQueue: Promise<void> = Promise.resolve()
    private closed = false
    private flushError: Error | null = null
    private dirEnsured = false
    private readonly stderrMode: boolean
    private approxSizeBytes: number | null = null

    private _droppedCount = 0

    constructor(config: AuditConfig) {
        this.config = config
        this.stderrMode = config.logPath.toLowerCase() === STDERR_SENTINEL
    }

    private scheduleFlush(): void {
        if (this.flushTimer !== null || this.closed || !this.config.enabled) return
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null
            void this.flush()
        }, FLUSH_INTERVAL_MS)
        this.flushTimer.unref()
    }

    /**
     * Total number of events dropped due to memory limits or persistent I/O failure.
     */
    get droppedCount(): number {
        return this._droppedCount
    }

    /**
     * Whether audit logging is configured for write-only stderr output.
     */
    isStderrOnly(): boolean {
        return this.stderrMode
    }

    /**
     * Append an audit entry to the buffer.
     * Non-blocking — the entry is serialised and queued; the
     * actual file write happens on the next flush cycle.
     *
     * NOTE: This is a lossy operational telemetry mechanism, not a guaranteed immutable ledger.
     * Under extreme backpressure or persistent I/O failure, oldest entries will be dropped
     * to preserve memory and system stability.
     */
    log(entry: AuditEntry): void {
        if (this.closed || !this.config.enabled) return

        const serialized = serializeBoundedAuditEntry(entry)
        this.buffer.push(serialized)

        // Hard cap to prevent unbounded heap growth if flush loop hangs (O(1) amortized head-cursor drop).
        if (this.buffer.length - this.bufferHead > 5000) {
            this.bufferHead++
            if (this.bufferHead >= 512) {
                this.buffer = this.buffer.slice(this.bufferHead)
                this.bufferHead = 0
            }
            if (this._droppedCount === 0) {
                logger.warning(
                    'Telemetry buffer overflow. Dropping oldest entries. Note: This log is a lossy operational telemetry mechanism.',
                    { module: 'Audit' }
                )
            }
            this._droppedCount++
        }

        if (this.buffer.length - this.bufferHead >= BUFFER_HIGH_WATER) void this.flush()
        else this.scheduleFlush()
    }

    /** Log a denied access attempt. */
    logDenial(
        toolName: string,
        reason: string,
        context?: { user?: string | null; scopes?: string[]; category?: AuditEntry['category']; scope?: string; requestId?: string; sessionId?: string }
    ): void {
        const safeTool = sanitizeErrorForLogging(sliceForLogScrub(toolName)).replace(/[\r\n]+/g, ' ')
        const safeReason = sanitizeErrorForLogging(sliceForLogScrub(reason)).replace(/[\r\n]+/g, ' ')
        this.log({
            timestamp: new Date().toISOString(),
            requestId: context?.requestId ?? `denied-${Date.now().toString()}`,
            sessionId: context?.sessionId ?? getRequestContext()?.sessionId ?? undefined,
            tool: safeTool,
            category: context?.category ?? 'read',
            scope: context?.scope ?? '',
            user: context?.user ?? null,
            scopes: context?.scopes ?? [],
            durationMs: 0,
            success: false,
            error: `Access Denied: ${safeReason}`,
        })
    }

    /**
     * Flush the buffer to disk.
     * Safe to call concurrently — serialises via `this.flushQueue` Promise chain.
     */
    async flush(): Promise<void> {
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }
        if (this.buffer.length - this.bufferHead === 0) {
            await this.flushQueue
            return
        }

        this.flushQueue = this.flushQueue
            .then(async () => {
                if (this.buffer.length - this.bufferHead === 0) return

                // Rotate before writing if the log exceeds the configured size
                await this.rotateIfNeeded()

                // Swap the buffer so new entries can accumulate while we write
                const lines = this.bufferHead > 0 ? this.buffer.slice(this.bufferHead) : this.buffer
                this.buffer = []
                this.bufferHead = 0

                try {
                    const payload = lines.join('\n') + '\n'
                    if (this.stderrMode) {
                        // Stderr mode: write directly, no buffering to disk
                        process.stderr.write(payload)
                    } else {
                        await this.ensureDirectory()
                        await appendRegularFileNoFollow(this.config.logPath, payload)
                        if (this.approxSizeBytes !== null) {
                            this.approxSizeBytes += Buffer.byteLength(payload, 'utf-8')
                        }
                    }
                    // A successful write supersedes any earlier (retried) failure
                    this.flushError = null
                } catch (err) {
                    // Never throw from flush() — telemetry must not break tool execution.
                    // The failure is recorded so close() can surface it.
                    const message = err instanceof Error ? err.message : String(err)
                    logger.error(`Write failed: ${message}`, { module: 'Audit' })
                    this.flushError = err instanceof Error ? err : new Error(String(err))
                    // Re-queue the failed lines so they aren't lost
                    const pending =
                        this.bufferHead > 0 ? this.buffer.slice(this.bufferHead) : this.buffer
                    const combined = [...lines, ...pending]
                    this.bufferHead = 0
                    // Prevent infinite memory leak under permanent IO failure
                    if (combined.length > 5000) {
                        logger.error(
                            `Buffer overflow (${String(combined.length)} entries), dropping oldest entries`,
                            { module: 'Audit' }
                        )
                        const toDrop = combined.length - 5000
                        this.buffer = combined.slice(-5000)
                        this._droppedCount += toDrop
                    } else {
                        this.buffer = combined
                    }
                }
            })
            .catch((err: unknown) => {
                this.flushError = err instanceof Error ? err : new Error(String(err))
            })

        await this.flushQueue
    }

    /**
     * Gracefully close the logger — flush remaining entries and stop the timer.
     */
    async close(): Promise<void> {
        this.closed = true

        if (this.flushTimer) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }

        await this.flush()
        if (this.flushError !== null) {
            const flushError = this.flushError
            this.flushError = null
            throw flushError
        }
    }

    /**
     * Read the most recent audit entries from the log file.
     * Delegates to `searchAuditFileBackward`, reading backward in 64 KB chunks
     * (`AUDIT_SEARCH_CHUNK_BYTES`) until `count` entries are collected.
     * Used by the `memory://audit` resource.
     *
     * @param count Maximum number of entries to return (default 50)
     */
    async recent(count: number = DEFAULT_RECENT_COUNT): Promise<AuditEntry[]> {
        // Stderr mode has no file to read from
        if (this.stderrMode || count <= 0) return []

        // Force flush buffered entries to ensure the read includes up-to-the-millisecond events
        await this.flush()

        try {
            const results: AuditEntry[] = []
            const { skippedLines } = await searchAuditFileBackward(
                this.config.logPath,
                {},
                count,
                results
            )
            if (skippedLines > 0) {
                logger.debug(`Skipped ${String(skippedLines)} unparseable audit log line(s)`, {
                    module: 'Audit',
                    logPath: this.config.logPath,
                })
            }
            return results.reverse()
        } catch (err) {
            throw new Error(
                `Failed to read telemetry log: ${err instanceof Error ? err.message : String(err)}`,
                { cause: err }
            )
        }
    }

    /**
     * Search across the active log and all rotated archives.
     * Reads files backward from newest to oldest up to the configured limit.
     */
    async search(filters: AuditSearchFilters): Promise<AuditEntry[]> {
        if (this.stderrMode) return []

        await this.flush()

        const results: AuditEntry[] = []
        const limit = filters.limit ?? 100
        if (limit <= 0) return []

        const compiledFilters = compileAuditSearchFilters(filters)
        const files = [this.config.logPath]
        for (let i = 1; i <= MAX_ARCHIVES; i++) {
            files.push(`${this.config.logPath}.${String(i)}`)
        }

        const { skippedLines, limitReached } = await files.reduce<
            Promise<{ skippedLines: number; limitReached: boolean }>
        >(
            async (accPromise, file) => {
                const acc = await accPromise
                if (acc.limitReached) return acc
                const res = await searchAuditFileBackward(file, compiledFilters, limit, results)
                return {
                    skippedLines: acc.skippedLines + res.skippedLines,
                    limitReached: res.limitReached,
                }
            },
            Promise.resolve({ skippedLines: 0, limitReached: false })
        )
        if (limitReached) return results

        if (skippedLines > 0) {
            logger.debug(`Skipped ${String(skippedLines)} unparseable audit log line(s) during search`, { module: 'Audit' })
        }

        return results
    }

    // =========================================================================
    // Private helpers
    // =========================================================================

    /**
     * Ensure the parent directory of the log file exists.
     */
    private async ensureDirectory(): Promise<void> {
        if (this.dirEnsured) return
        try {
            await mkdir(dirname(this.config.logPath), { recursive: true, mode: 0o700 })
            this.dirEnsured = true
        } catch (err: unknown) {
            if (getErrnoCode(err) === 'EEXIST') {
                this.dirEnsured = true
                return
            }
            const message = err instanceof Error ? err.message : String(err)
            logger.error(`Failed to create audit directory: ${message}`, { module: 'Audit' })
            throw err
        }
    }

    /**
     * Rotate the log file if it exceeds the configured size limit.
     * Keeps up to 5 rotated files (`.1` through `.5`); older data is discarded.
     * Rotation failure is non-fatal — audit must not block tool execution.
     */
    private async rotateIfNeeded(): Promise<void> {
        if (this.stderrMode || !this.config.maxSizeBytes) return
        if (this.approxSizeBytes !== null && this.approxSizeBytes < this.config.maxSizeBytes) {
            return
        }
        const nextSize = await rotateAuditLogFiles(
            this.config.logPath,
            this.config.maxSizeBytes,
            MAX_ARCHIVES
        )
        if (nextSize !== null) {
            this.approxSizeBytes = nextSize
        }
    }
}
