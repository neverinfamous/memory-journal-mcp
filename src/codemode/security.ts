/**
 * memory-journal-mcp - Code Mode Security
 *
 * Security validation for sandboxed code execution.
 * Enforces code length limits, blocked patterns, rate limiting,
 * and result size caps.
 */

import { DEFAULT_SECURITY_CONFIG, type SecurityConfig, type ValidationResult } from './types.js'
import * as v8 from 'node:v8'
import { stripCommentsAndStrings } from './security-stripper.js'
import { MAX_ESTIMATE_DEPTH, estimateSerializedByteBounds } from './serialized-byte-bounds.js'

export { stripCommentsAndStrings }

interface RateLimitEntry {
    count: number
    resetTime: number
}

const RATE_LIMIT_WINDOW_MS = 60_000
// [INVARIANT]: validateSandboxCode() skips DEFAULT_SECURITY_CONFIG.blockedPatterns unless this
// fast-path regex matches; keep in sync with src/codemode/types.ts.
const DEFAULT_BLOCKED_FAST_RE =
    /\b(?:require|import|process|global|globalThis|eval|Function|__proto__|constructor|getPrototypeOf|setPrototypeOf|defineProperty|defineProperties|__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__|Reflect|Symbol|Proxy|with|child_process|fs|net|http|https)\b/i

const MAX_VALIDATE_CODE_CACHE = 256
const MAX_VALIDATE_CACHE_CODE_LEN = 16_384
const CACHED_DEFAULT_SECURITY_CONFIG = DEFAULT_SECURITY_CONFIG
const DEFAULT_MAX_CODE_LENGTH = CACHED_DEFAULT_SECURITY_CONFIG.maxCodeLength
const DEFAULT_BLOCKED_PATTERNS = CACHED_DEFAULT_SECURITY_CONFIG.blockedPatterns
const VALIDATE_CODE_CACHE = new Map<string, ValidationResult>()

/**
 * Timer-free code validation against Code Mode security policies (allocates no rate-limit timers; caches default-config results in a bounded LRU map).
 * @param healingEnabled - When `true` (default), prefixes blocked-pattern errors with `🛠️ AUTONOMOUS HEALING: `.
 */
export function validateSandboxCode(
    code: string,
    config?: SecurityConfig,
    healingEnabled = true
): ValidationResult {
    const resolvedConfig = config ?? CACHED_DEFAULT_SECURITY_CONFIG
    const formatErrors = (rawErrors: readonly string[]): string[] =>
        healingEnabled
            ? rawErrors.map((e) => (e.startsWith('Code contains blocked pattern:') ? `🛠️ AUTONOMOUS HEALING: ${e}` : e))
            : [...rawErrors]
    const useCache =
        (config === undefined ||
            (resolvedConfig.maxCodeLength === DEFAULT_MAX_CODE_LENGTH &&
                resolvedConfig.blockedPatterns === DEFAULT_BLOCKED_PATTERNS)) &&
        code.length <= MAX_VALIDATE_CACHE_CODE_LEN
    if (useCache) {
        const cached = VALIDATE_CODE_CACHE.get(code)
        if (cached !== undefined) {
            VALIDATE_CODE_CACHE.delete(code)
            VALIDATE_CODE_CACHE.set(code, cached)
            return {
                valid: cached.valid,
                errors: formatErrors(cached.errors),
                ...(cached.strippedCode !== undefined ? { strippedCode: cached.strippedCode } : {}),
            }
        }
    }

    if (
        code.length * 3 > resolvedConfig.maxCodeLength &&
        Buffer.byteLength(code, 'utf-8') > resolvedConfig.maxCodeLength
    ) {
        return {
            valid: false,
            errors: [`Code exceeds maximum length of ${String(resolvedConfig.maxCodeLength)} bytes`],
        }
    }

    if (code.trim().length === 0) {
        return {
            valid: false,
            errors: ['Code cannot be empty'],
        }
    }

    const errors: string[] = []
    const strippedCode = stripCommentsAndStrings(code)

    if (
        resolvedConfig.blockedPatterns !== DEFAULT_BLOCKED_PATTERNS ||
        DEFAULT_BLOCKED_FAST_RE.test(strippedCode)
    ) {
        for (const pattern of resolvedConfig.blockedPatterns) {
            if (pattern.test(strippedCode)) {
                let hint = ''
                if (pattern.source.includes('require') || pattern.source.includes('import')) {
                    hint = ' Dynamic require() and ES module import statements are disabled in sandboxed Code Mode. To manage journal entries or settings, use mj.* tools directly (e.g., `await mj.core.createEntry({ content: "..." })` or `await mj.search.searchEntries({ query: "..." })`).'
                } else if (pattern.source.includes('fs')) {
                    hint = ' Node.js filesystem access is disabled in sandboxed Code Mode. To query database metrics, health, or journal entries, use `await mj.analytics.getStatistics()` or `await mj.core.getRecentEntries()`. File existence and stat queries on database paths are auto-healed in Code Mode.'
                } else if (pattern.source.includes('process')) {
                    hint = ' Process access is disabled in sandboxed Code Mode.'
                }
                errors.push(`Code contains blocked pattern: ${pattern.source}.${hint}`)
            }
        }
    }

    if (useCache) {
        if (VALIDATE_CODE_CACHE.size >= MAX_VALIDATE_CODE_CACHE) {
            const oldestKey = VALIDATE_CODE_CACHE.keys().next().value
            if (oldestKey !== undefined) VALIDATE_CODE_CACHE.delete(oldestKey)
        }
        VALIDATE_CODE_CACHE.set(code, {
            valid: errors.length === 0,
            errors: [...errors],
            strippedCode,
        })
    }
    return {
        valid: errors.length === 0,
        errors: formatErrors(errors),
        strippedCode,
    }
}

const MAX_CODEMODE_RATE_LIMIT_ENTRIES = 10_000

/**
 * Validates user-submitted code against security policies before execution.
 */
export class CodeModeSecurityManager {
    private readonly config: SecurityConfig
    private readonly rateLimits = new Map<string, RateLimitEntry>()
    private readonly cleanupInterval: NodeJS.Timeout

    constructor(config?: Partial<SecurityConfig>) {
        this.config = { ...DEFAULT_SECURITY_CONFIG, ...config }
        // Periodically drop expired rate limit entries to prevent memory leaks
        this.cleanupInterval = setInterval(() => {
            this.cleanupRateLimits()
        }, RATE_LIMIT_WINDOW_MS)
        this.cleanupInterval.unref()
    }

    /**
     * Stop the cleanup interval to prevent memory leaks when this manager is evicted.
     */
    dispose(): void {
        clearInterval(this.cleanupInterval)
    }

    /**
     * Validate code against all security policies.
     * Returns a ValidationResult with any violations found.
     * @param healingEnabled - When `true` (default), prefixes blocked-pattern errors with `🛠️ AUTONOMOUS HEALING: `.
     */
    validateCode(code: string, healingEnabled = true): ValidationResult {
        return validateSandboxCode(code, this.config, healingEnabled)
    }

    /**
     * Check if a client has exceeded the rate limit.
     * Returns true if the execution is allowed.
     */
    checkRateLimit(clientId: string): boolean {
        const now = Date.now()
        const windowMs = RATE_LIMIT_WINDOW_MS
        const entry = this.rateLimits.get(clientId)

        if (!entry || now > entry.resetTime || entry.resetTime - now > windowMs) {
            if (entry) {
                this.rateLimits.delete(clientId)
            } else if (this.rateLimits.size >= MAX_CODEMODE_RATE_LIMIT_ENTRIES) {
                this.cleanupRateLimits()
                if (this.rateLimits.size >= MAX_CODEMODE_RATE_LIMIT_ENTRIES) {
                    const oldestKey = this.rateLimits.keys().next().value
                    if (oldestKey !== undefined) {
                        this.rateLimits.delete(oldestKey)
                    }
                }
            }
            this.rateLimits.set(clientId, {
                count: 1,
                resetTime: now + windowMs,
            })
            return true
        }

        // Refresh LRU recency in O(1)
        this.rateLimits.delete(clientId)
        this.rateLimits.set(clientId, entry)

        if (entry.count >= this.config.maxExecutionsPerMinute) {
            return false
        }

        entry.count++
        return true
    }

    /**
     * Clean up expired rate limit entries.
     * Should be called periodically to prevent memory leaks.
     */
    cleanupRateLimits(): void {
        const now = Date.now()
        for (const [clientId, entry] of this.rateLimits) {
            if (now > entry.resetTime || entry.resetTime - now > RATE_LIMIT_WINDOW_MS) {
                this.rateLimits.delete(clientId)
            }
        }
    }

    private formatResultSizeError(actualBytes: number, healingEnabled = true): string {
        const actualKb = Math.ceil(actualBytes / 1024)
        const limitKb = Math.ceil(this.config.maxResultSize / 1024)
        const prefix = healingEnabled ? '🛠️ AUTONOMOUS HEALING: ' : ''
        return (
            `${prefix}Result exceeds maximum size of ${String(limitKb)} KB (${String(actualKb)} KB returned). ` +
            `Extract specific fields or aggregate data before returning, or pass max_result_size in mj_execute_code parameters. ` +
            `Example: instead of \`return await mj.github.getKanbanBoard(5)\`, use ` +
            `\`const b = await mj.github.getKanbanBoard(5); return { columns: b.columns?.length ?? 0, totalItems: b.totalItems }\``
        )
    }

    private checkPreSerializedBounds(
        result: unknown,
        healingEnabled = true
    ): {
        error?: string
        bounds?: ReturnType<typeof estimateSerializedByteBounds>
    } {
        const preBounds = estimateSerializedByteBounds(
            result,
            this.config.maxResultSize + 1,
            new Set(),
            0,
            { count: 0, max: 25_000 }
        )
        if (preBounds.overDepth === true) {
            return {
                error: `Result exceeds maximum nesting depth of ${String(MAX_ESTIMATE_DEPTH)}. Flatten the returned object.`,
            }
        }
        if (preBounds.overElements === true) {
            const prefix = healingEnabled ? '🛠️ AUTONOMOUS HEALING: ' : ''
            return {
                error:
                    `${prefix}Result exceeds maximum structural element count (25,000 elements). ` +
                    'Aggregate, flatten, or slice data before returning (raising max_result_size will not lift the element cap).',
            }
        }
        if (preBounds.lowerBytes > this.config.maxResultSize) {
            const approxBytes = Math.max(preBounds.lowerBytes, this.config.maxResultSize + 1)
            return {
                error: this.formatResultSizeError(approxBytes, healingEnabled),
            }
        }
        return { bounds: preBounds }
    }

    /**
     * Validate that a result does not exceed size limits.
     */
    validateResultSize(result: unknown, healingEnabled = true): ValidationResult {
        const errors: string[] = []

        // Pre-flight checks to prevent OOM / V8 crashes on massive explicit arrays/strings
        if (typeof result === 'string' && result.length > this.config.maxResultSize) {
            const limitKb = Math.ceil(this.config.maxResultSize / 1024)
            errors.push(
                `Result string exceeds maximum approximate size of ${String(limitKb)} KB. Extract specific fields or aggregate data.`
            )
            return { valid: false, errors }
        }

        if (Array.isArray(result) && result.length > 1000) {
            errors.push(
                `Result array exceeds maximum length of 1000 elements (${String(result.length)} returned). Aggregate data or reduce limit before returning.`
            )
            return { valid: false, errors }
        }

        try {
            // Enforce serialized depth/byte bound BEFORE v8.serialize so DAG-shared objects or
            // oversized typed arrays cannot bypass maxResultSize or allocate huge buffers first.
            const preCheck = this.checkPreSerializedBounds(result, healingEnabled)
            if (preCheck.error !== undefined) {
                errors.push(preCheck.error)
                return { valid: false, errors }
            }
            // Use v8.serialize for high-performance memory footprint calculation
            // without triggering V8 cross-thread string allocation limits.
            let actualBytes = 0
            try {
                actualBytes = v8.serialize(result).length
            } catch {
                // Fallback to safe JSON serialization if v8 encounters uncloneable values (e.g. functions, symbols, proxies).
                const ancestors: object[] = []
                actualBytes = Buffer.byteLength(
                    JSON.stringify(result, function (this: unknown, _key: string, value: unknown): unknown {
                        if (typeof value === 'bigint') return value.toString()
                        if (typeof value === 'object' && value !== null) {
                            const holderIdx =
                                typeof this === 'object' && this !== null ? ancestors.lastIndexOf(this) : -1
                            if (holderIdx !== -1) ancestors.length = holderIdx + 1
                            else if (ancestors.length > 0) ancestors.length = 0
                            if (ancestors.includes(value)) return '[Circular]'
                            ancestors.push(value)
                        }
                        return value
                    }) || '',
                    'utf-8'
                )
            }

            if (actualBytes > this.config.maxResultSize) {
                errors.push(this.formatResultSizeError(actualBytes, healingEnabled))
            }
        } catch (error) {
            if (error instanceof RangeError || String(error).includes('Invalid string length')) {
                errors.push(
                    `Result exceeds V8 string length allocation limits (> ~${String(this.config.maxResultSize)} bytes)`
                )
            } else {
                errors.push('Result could not be serialized to JSON')
            }
        }
        return {
            valid: errors.length === 0,
            errors,
        }
    }

    /** Get the current security configuration */
    getConfig(): Readonly<SecurityConfig> {
        return this.config
    }
}
