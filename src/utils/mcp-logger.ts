/**
 * Memory Journal MCP Server - MCP Protocol Logger
 *
 * Logging that sends structured messages via MCP notifications/message
 * when connected and always logs to stderr for local debugging.
 * Follows RFC 5424 severity levels as per MCP spec.
 */

import { type McpServer } from '@modelcontextprotocol/server'
import { sanitizeErrorForLogging, SENSITIVE_KEY_RE } from './security-utils.js'
import {
    isCrossRealmDate,
    isCrossRealmError,
    MAX_LOG_SCRUB_ARRAY_ITEMS,
    MAX_LOG_SCRUB_OBJECT_KEYS,
    MAX_LOG_SCRUB_TOTAL_NODES,
    type ScrubBudget,
    sliceForLogScrub,
    stripAnsiAndControlChars,
    tryResolveToJson,
} from './sanitize-value-helpers.js'
import { onLogLevelChange } from './logger.js'
import { createNullProtoRecord, isRecord } from './type-guards.js'

/**
 * Narrow interface for MCP protocol log notification dispatch.
 * Decouples McpLogger from the SDK's SEP-2577 deprecation annotation on McpServer
 * while maintaining backward-compatible notifications/message support.
 */
export interface McpLoggingReceiver {
    sendLoggingMessage(params: {
        level: McpLogLevel
        logger?: string
        data: unknown
    }): Promise<void> | void
}

/**
 * MCP log levels per RFC 5424
 */
export type McpLogLevel =
    | 'debug'
    | 'info'
    | 'notice'
    | 'warning'
    | 'error'
    | 'critical'
    | 'alert'
    | 'emergency'

const LOG_LEVEL_PRIORITY: Record<McpLogLevel, number> = {
    emergency: 0,
    alert: 1,
    critical: 2,
    error: 3,
    warning: 4,
    notice: 5,
    info: 6,
    debug: 7,
}

interface LogData {
    message: string
    module?: string
    operation?: string
    [key: string]: unknown
}

const VALID_MCP_LOG_LEVELS: readonly McpLogLevel[] = [
    'emergency',
    'alert',
    'critical',
    'error',
    'warning',
    'notice',
    'info',
    'debug',
]

function resolveInitialMcpLogLevel(): McpLogLevel {
    const raw = process.env['LOG_LEVEL']?.trim().toLowerCase()
    if (raw === 'warn') return 'warning'
    return VALID_MCP_LOG_LEVELS.find((lvl) => lvl === raw) ?? 'info'
}

/**
 * MCP Protocol Logger
 *
 * Sends structured log messages via MCP notifications/message when connected
 * and always logs to stderr for local debugging.
 */
export class McpLogger {
    private server: McpLoggingReceiver | null = null
    private minLevel: McpLogLevel = resolveInitialMcpLogLevel()

    /**
     * Connect to MCP server for protocol logging
     */
    setServer(server: McpServer | McpLoggingReceiver): void {
        this.server = server
    }

    /**
     * Set minimum log level (from logging/setLevel request)
     */
    setLevel(level: McpLogLevel): void {
        if (Object.hasOwn(LOG_LEVEL_PRIORITY, level)) {
            this.minLevel = level
        }
    }

    /**
     * Get current minimum log level
     */
    getLevel(): McpLogLevel {
        return this.minLevel
    }

    /**
     * Check if a level should be logged
     */
    private shouldLog(level: McpLogLevel): boolean {
        return LOG_LEVEL_PRIORITY[level] <= LOG_LEVEL_PRIORITY[this.minLevel]
    }

    private sanitizeValue(
        value: unknown,
        depth = 0,
        seen = new WeakSet(),
        budget: ScrubBudget = { count: 0 }
    ): unknown {
        if (isCrossRealmError(value)) {
            return stripAnsiAndControlChars(
                sanitizeErrorForLogging(sliceForLogScrub(`${value.name}: ${value.message}`)).replace(
                    /[\r\n]+/g,
                    ' '
                ),
                { preserveNewlines: false }
            )
        }
        if (typeof value === 'string') {
            return stripAnsiAndControlChars(
                sanitizeErrorForLogging(sliceForLogScrub(value)).replace(/[\r\n]+/g, ' '),
                { preserveNewlines: false }
            )
        }
        if (typeof value === 'bigint') {
            return value.toString()
        }
        if (isCrossRealmDate(value)) {
            return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString()
        }
        if (value instanceof URL) {
            return stripAnsiAndControlChars(
                sanitizeErrorForLogging(sliceForLogScrub(value.toString())).replace(/[\r\n]+/g, ' '),
                { preserveNewlines: false }
            )
        }
        if (typeof value === 'function') {
            return '[Function]'
        }
        if (value === null || typeof value !== 'object') {
            return value
        }
        if (seen.has(value)) {
            return '[Circular]'
        }
        if (depth >= 6 || budget.count >= MAX_LOG_SCRUB_TOTAL_NODES) {
            return '[Truncated]'
        }
        budget.count++
        seen.add(value)
        try {
            if (Array.isArray(value)) {
                const out = value
                    .slice(0, MAX_LOG_SCRUB_ARRAY_ITEMS)
                    .map((item) => this.sanitizeValue(item, depth + 1, seen, budget))
                if (value.length > MAX_LOG_SCRUB_ARRAY_ITEMS) {
                    out.push(`...[+${String(value.length - MAX_LOG_SCRUB_ARRAY_ITEMS)} more]`)
                }
                return out
            }
            const jsonRes = tryResolveToJson(value)
            if (jsonRes.resolved) {
                return this.sanitizeValue(jsonRes.value, depth + 1, seen, budget)
            }
            if (!isRecord(value)) {
                return '[Unserializable]'
            }
            return this.sanitizePlainRecord(value, depth, seen, budget)
        } finally {
            seen.delete(value)
        }
    }

    private sanitizePlainRecord(
        record: Record<string, unknown>,
        depth = 0,
        seen = new WeakSet(),
        budget: ScrubBudget = { count: 0 },
        skipRootMessage = false
    ): Record<string, unknown> {
        const sanitized = createNullProtoRecord()
        let count = 0
        let extra = 0
        for (const k in record) {
            if (!Object.hasOwn(record, k)) continue
            const v = record[k]
            if (
                (skipRootMessage && k === 'message') ||
                k === '__proto__' ||
                k === 'constructor' ||
                k === 'prototype' ||
                k === 'toJSON' ||
                typeof v === 'function'
            ) {
                continue
            }
            if (count >= MAX_LOG_SCRUB_OBJECT_KEYS) {
                extra++
                continue
            }
            count++
            const safeKey = stripAnsiAndControlChars(
                sanitizeErrorForLogging(sliceForLogScrub(k)).replace(/[\r\n]+/g, ' '),
                { preserveNewlines: false }
            )
            sanitized[safeKey] =
                (SENSITIVE_KEY_RE.test(k) || (safeKey !== k && SENSITIVE_KEY_RE.test(safeKey))) &&
                v !== undefined &&
                v !== null &&
                v !== ''
                    ? '[REDACTED]'
                    : this.sanitizeValue(v, depth + 1, seen, budget)
        }
        if (extra > 0) {
            sanitized['_truncatedKeys'] = extra
        }
        return sanitized
    }

    private sanitizeData(data: LogData): Record<string, unknown> {
        const cleanedMessage =
            typeof data.message === 'string'
                ? stripAnsiAndControlChars(
                      sanitizeErrorForLogging(sliceForLogScrub(data.message)).replace(/[\r\n]+/g, ' '),
                      { preserveNewlines: false }
                  )
                : ''
        const rootSeen = new WeakSet()
        rootSeen.add(data)
        try {
            const sanitized = this.sanitizePlainRecord(data, 0, rootSeen, { count: 0 }, true)
            sanitized['message'] = cleanedMessage
            return sanitized
        } finally {
            rootSeen.delete(data)
        }
    }

    /**
     * Format message for stderr fallback
     */
    private formatSanitizedForStderr(
        level: McpLogLevel,
        safeLogger: string,
        sanitized: Record<string, unknown>
    ): string {
        const timestamp = new Date().toISOString()
        const levelUpper = level.toUpperCase().padEnd(9)
        const module = safeLogger ? `[${safeLogger}]` : ''
        const msg = typeof sanitized['message'] === 'string' ? sanitized['message'] : ''

        let formatted = `[${timestamp}] [${levelUpper}] ${module} ${msg}`

        let extras: Record<string, unknown> | undefined
        for (const key in sanitized) {
            if (!Object.hasOwn(sanitized, key) || key === 'message' || key === 'module') continue
            extras ??= createNullProtoRecord()
            extras[key] = sanitized[key]
        }

        if (extras !== undefined) {
            try {
                formatted += ` ${JSON.stringify(extras)}`
            } catch {
                formatted += ' {"_serializationError":"unserializable log context"}'
            }
        }

        return formatted
    }

    /** Send log message via MCP protocol (when connected) and write to stderr. */
    log(level: McpLogLevel, loggerName: string, data: LogData): void {
        if (!this.shouldLog(level)) return

        const sanitized = this.sanitizeData(data)
        const safeLogger = stripAnsiAndControlChars(
            sanitizeErrorForLogging(sliceForLogScrub(loggerName)).replace(/[\r\n]+/g, ' '),
            { preserveNewlines: false }
        )

        // Send via MCP protocol if server connected
        if (this.server) {
            try {
                void Promise.resolve(
                    this.server.sendLoggingMessage({
                        level,
                        logger: safeLogger,
                        data: sanitized,
                    })
                ).catch(() => {
                    // Best-effort MCP notification; stderr is written unconditionally below
                })
            } catch {
                // Best-effort MCP notification; stderr is written unconditionally below
            }
        }

        // Always also log to stderr for local debugging
        console.error(this.formatSanitizedForStderr(level, safeLogger, sanitized))
    }

    // Convenience methods
    debug(loggerName: string, message: string, context?: Record<string, unknown>): void {
        if (!this.shouldLog('debug')) return
        this.log('debug', loggerName, { ...context, message })
    }

    info(loggerName: string, message: string, context?: Record<string, unknown>): void {
        if (!this.shouldLog('info')) return
        this.log('info', loggerName, { ...context, message })
    }

    notice(loggerName: string, message: string, context?: Record<string, unknown>): void {
        if (!this.shouldLog('notice')) return
        this.log('notice', loggerName, { ...context, message })
    }

    warning(loggerName: string, message: string, context?: Record<string, unknown>): void {
        if (!this.shouldLog('warning')) return
        this.log('warning', loggerName, { ...context, message })
    }

    error(loggerName: string, message: string, context?: Record<string, unknown>): void {
        if (!this.shouldLog('error')) return
        this.log('error', loggerName, { ...context, message })
    }

    critical(loggerName: string, message: string, context?: Record<string, unknown>): void {
        if (!this.shouldLog('critical')) return
        this.log('critical', loggerName, { ...context, message })
    }
}

// Singleton instance
export const mcpLogger = new McpLogger()
onLogLevelChange((level) => {
    mcpLogger.setLevel(level)
})
