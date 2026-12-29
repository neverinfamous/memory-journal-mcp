import { SENSITIVE_KEY_RE, sanitizeErrorForLogging } from '../utils/security-utils.js'
import { createNullProtoRecord, isRecord } from '../utils/type-guards.js'
import { logger } from '../utils/logger.js'
import { estimatePayloadTokens, estimateTokens } from '../observability/token-estimator.js'
import {
    isCrossRealmDate,
    isCrossRealmError,
    redactUrlPassword,
    scrubBoundedLogString,
    tryResolveToJson,
} from '../utils/sanitize-value-helpers.js'

export { redactUrlPassword }

const MAX_SCRUB_DEPTH = 6
const MAX_AUDIT_ARRAY_ITEMS = 50
const MAX_AUDIT_OBJECT_KEYS = 50
const MAX_AUDIT_TOTAL_NODES = 250
const MAX_AUDIT_RAW_SCRUB_CHARS = 4096

const MAX_CLI_FLAG_NAME_LENGTH = 128
const SENSITIVE_CLI_FLAG_NAME_RE =
    /^--(?:[a-z0-9_-]+[-_])?(?:auth[-_]?token|token|secret|password|passwd|passphrase|authorization|auth[-_]?header|api[-_]?key|apikey|webhook[-_]?(?:auth|url)|encryption[-_]?key|private[-_]?key|credential|cookie|bearer|key)$/i

function matchesSensitiveFlagName(flagName: string): boolean {
    return flagName.length > 0 && flagName.length <= MAX_CLI_FLAG_NAME_LENGTH && SENSITIVE_CLI_FLAG_NAME_RE.test(flagName)
}

/** Returns true when `token` is a standalone sensitive CLI flag whose next element is a secret value. */
export function isSensitiveCliFlagToken(token: unknown): boolean {
    return (
        typeof token === 'string' &&
        token.length > 0 &&
        token.length <= MAX_CLI_FLAG_NAME_LENGTH &&
        !token.includes('=') &&
        matchesSensitiveFlagName(token)
    )
}

/**
 * Scrubs an array of audit args: redacts all inline `flag=value` strings (single-line and multiline)
 * whose name matches a sensitive CLI flag, preserves `redactNext` across consecutive standalone
 * sensitive flags (resetting on inline `flag=value`, non-flag values, or getter throws), and
 * appends `...[+N more]` when truncated at `maxItems`.
 */
export function scrubCliArgArray(
    items: readonly unknown[],
    maxItems: number,
    scrubItem: (el: unknown) => unknown
): unknown[] {
    const limit = Math.min(items.length, maxItems)
    const out: unknown[] = []
    let redactNext = false
    for (let i = 0; i < limit; i++) {
        let el: unknown
        try {
            el = items[i]
        } catch {
            out.push(redactNext ? '[REDACTED]' : '[Unserializable]')
            redactNext = false
            continue
        }
        const eqIdx = typeof el === 'string' ? el.indexOf('=') : -1
        if (
            typeof el === 'string' &&
            eqIdx !== -1 &&
            eqIdx <= MAX_CLI_FLAG_NAME_LENGTH &&
            matchesSensitiveFlagName(el.slice(0, eqIdx))
        ) {
            out.push(`${el.slice(0, eqIdx + 1)}[REDACTED]`)
            redactNext = false
            continue
        }
        const isStandaloneSensitiveFlag =
            typeof el === 'string' && eqIdx === -1 && matchesSensitiveFlagName(el)
        if (redactNext) {
            if (isStandaloneSensitiveFlag) {
                out.push(scrubItem(el))
                continue
            }
            out.push('[REDACTED]')
            redactNext = false
            continue
        }
        out.push(scrubItem(el))
        redactNext = isStandaloneSensitiveFlag
    }
    if (items.length > maxItems) {
        out.push(`...[+${String(items.length - maxItems)} more]`)
    }
    return out
}

function scrubAndTruncateAuditString(raw: string, maxChars: number): string {
    const bounded = raw.length > MAX_AUDIT_RAW_SCRUB_CHARS ? raw.slice(0, MAX_AUDIT_RAW_SCRUB_CHARS) : raw
    const clean = sanitizeErrorForLogging(bounded)
    return clean.length > maxChars || raw.length > maxChars
        ? `${clean.slice(0, maxChars)}...[truncated]`
        : clean
}

export interface AuditNodeScrubOptions {
    formatString: (raw: string) => string
    formatKey: (raw: string) => string
    maxArrayItems: number
    maxObjectKeys: number
    maxTotalNodes: number
    maxDepth: number
}

const DEFAULT_ARG_SCRUB_OPTIONS: AuditNodeScrubOptions = {
    formatString: (raw) => scrubAndTruncateAuditString(raw, 2048),
    formatKey: (raw) => scrubAndTruncateAuditString(raw, 256),
    maxArrayItems: MAX_AUDIT_ARRAY_ITEMS,
    maxObjectKeys: MAX_AUDIT_OBJECT_KEYS,
    maxTotalNodes: MAX_AUDIT_TOTAL_NODES,
    maxDepth: MAX_SCRUB_DEPTH,
}

function scrubAuditObject(
    val: object,
    depth: number,
    seen: WeakSet<object>,
    budget: { count: number },
    options: AuditNodeScrubOptions = DEFAULT_ARG_SCRUB_OPTIONS
): Record<string, unknown> {
    const out = createNullProtoRecord()
    if (!isRecord(val)) return out
    let processed = 0
    let totalOwnKeys = 0
    for (const k in val) {
        if (!Object.hasOwn(val, k)) continue
        totalOwnKeys++
        if (processed >= options.maxObjectKeys) continue
        processed++
        if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k === 'toJSON') {
            continue
        }
        let v: unknown
        let threw = false
        try {
            v = val[k]
        } catch {
            v = '[Unserializable]'
            threw = true
        }
        if (!threw && typeof v === 'function') {
            continue
        }
        const safeKey = options.formatKey(k)
        out[safeKey] =
            SENSITIVE_KEY_RE.test(k) || (safeKey !== k && SENSITIVE_KEY_RE.test(safeKey))
                ? '[REDACTED]'
                : threw
                  ? '[Unserializable]'
                  : scrubAuditNode(v, depth + 1, seen, budget, options)
    }
    if (totalOwnKeys > options.maxObjectKeys) {
        out['_truncatedKeys'] = totalOwnKeys - options.maxObjectKeys
    }
    return out
}

function scrubAuditMap(
    val: ReadonlyMap<unknown, unknown>,
    depth: number,
    seen: WeakSet<object>,
    budget: { count: number },
    options: AuditNodeScrubOptions
): Record<string, unknown> {
    const entries = createNullProtoRecord()
    let count = 0
    for (const [mk, mv] of val.entries()) {
        if (count++ >= options.maxObjectKeys || budget.count >= options.maxTotalNodes) {
            entries['_truncatedKeys'] = Math.max(0, val.size - (count - 1))
            break
        }
        let rawKey: string
        if (typeof mk === 'symbol') {
            rawKey = mk.description !== undefined ? `Symbol(${mk.description})` : 'Symbol()'
        } else {
            try {
                rawKey = String(mk)
            } catch {
                rawKey = '[UnserializableKey]'
            }
        }
        if (
            rawKey === 'toJSON' ||
            rawKey === '__proto__' ||
            rawKey === 'constructor' ||
            rawKey === 'prototype' ||
            typeof mv === 'function'
        ) {
            continue
        }
        const keyStr = options.formatKey(rawKey)
        entries[keyStr] =
            SENSITIVE_KEY_RE.test(rawKey) || (keyStr !== rawKey && SENSITIVE_KEY_RE.test(keyStr))
                ? '[REDACTED]'
                : scrubAuditNode(mv, depth + 1, seen, budget, options)
    }
    return entries
}

/**
 * [BOUNDARY] Tracks active ancestors via `seen` (`[Circular]`), caps depth/node budgets
 * (`[Truncated]`), invokes `toJSON()` before object traversal, and checks raw + formatted keys against `SENSITIVE_KEY_RE`.
 */
export function scrubAuditNode(
    val: unknown,
    depth: number,
    seen: WeakSet<object>,
    budget: { count: number },
    options: AuditNodeScrubOptions
): unknown {
    if (typeof val === 'string') {
        return options.formatString(val)
    }
    if (typeof val === 'function') return '[Function]'
    if (typeof val === 'bigint') return options.formatString(val.toString())
    if (val === null || typeof val !== 'object') return val
    if (seen.has(val)) return '[Circular]'
    if (depth >= options.maxDepth || budget.count >= options.maxTotalNodes) return '[Truncated]'
    budget.count++

    if (ArrayBuffer.isView(val)) return `[Binary: ${String(val.byteLength)} bytes]`
    if (isCrossRealmDate(val)) return Number.isNaN(val.getTime()) ? 'Invalid Date' : val.toISOString()
    if (val instanceof URL) return options.formatString(redactUrlPassword(val))
    if (isCrossRealmError(val)) {
        try {
            return options.formatString(`${val.name}: ${val.message}`)
        } catch {
            return '[Unserializable]'
        }
    }

    seen.add(val)
    try {
        if (val instanceof Set) {
            const out: unknown[] = []
            let count = 0
            for (const item of val.values()) {
                if (count >= options.maxArrayItems) break
                out.push(scrubAuditNode(item, depth + 1, seen, budget, options))
                count++
            }
            if (val.size > options.maxArrayItems) {
                out.push(`...[+${String(val.size - options.maxArrayItems)} more]`)
            }
            return out
        }
        if (val instanceof Map) {
            return scrubAuditMap(val, depth, seen, budget, options)
        }
        if (Array.isArray(val)) {
            return scrubCliArgArray(val, options.maxArrayItems, (el) =>
                scrubAuditNode(el, depth + 1, seen, budget, options)
            )
        }
        const jsonRes = tryResolveToJson(val)
        if (jsonRes.resolved) {
            return scrubAuditNode(jsonRes.value, depth + 1, seen, budget, options)
        }
        return scrubAuditObject(val, depth, seen, budget, options)
    } finally {
        seen.delete(val)
    }
}

export function scrubAuditArgValue(
    val: unknown,
    depth: number,
    seen: WeakSet<object>,
    budget: { count: number }
): unknown {
    return scrubAuditNode(val, depth, seen, budget, DEFAULT_ARG_SCRUB_OPTIONS)
}

export function scrubAuditArgs(args: unknown): Record<string, unknown> | undefined {
    if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
    const seen = new WeakSet([args])
    const budget = { count: 1 }
    try {
        const jsonRes = tryResolveToJson(args)
        if (jsonRes.resolved) {
            const resolved = scrubAuditArgValue(jsonRes.value, 1, seen, budget)
            if (isRecord(resolved)) {
                return resolved
            }
            const wrapped = createNullProtoRecord()
            wrapped['value'] = resolved
            return wrapped
        }
        return scrubAuditObject(args, 0, seen, budget)
    } finally {
        seen.delete(args)
    }
}

function extractRecordText(val: unknown): string | undefined {
    return isRecord(val) && typeof val['text'] === 'string' ? val['text'] : undefined
}

function estimateEnvelopeTextTokens(result: unknown): number | undefined {
    if (!isRecord(result)) return undefined
    const contents = result['contents']
    if (Array.isArray(contents)) {
        let total = 0
        for (const item of contents) {
            const itemVal: unknown = item
            const text = extractRecordText(itemVal)
            if (text === undefined) return undefined
            total += estimateTokens(text, 'json')
        }
        return total
    }
    const messages = result['messages']
    if (Array.isArray(messages)) {
        let total = 0
        for (const msg of messages) {
            const msgVal: unknown = msg
            const content = isRecord(msgVal) ? msgVal['content'] : undefined
            const text = extractRecordText(content)
            if (text === undefined) return undefined
            total += estimateTokens(text, 'prose')
        }
        return total
    }
    return undefined
}

/** Estimate token count for resource/prompt operation audit records, avoiding full JSON stringification on envelopes. */
export function estimateOperationResultTokens(result: unknown, name: string): number | undefined {
    if (typeof result === 'object' && result !== null) {
        try {
            const fastTokens = estimateEnvelopeTextTokens(result)
            if (fastTokens !== undefined) return fastTokens
            return estimatePayloadTokens(result)
        } catch (serializeError) {
            let errorMessage: string
            try {
                errorMessage =
                    serializeError instanceof Error ? serializeError.message : String(serializeError)
            } catch {
                errorMessage = '[Unserializable error]'
            }
            logger.debug('Token estimate skipped: result is not serializable', {
                module: 'Audit',
                tool: scrubBoundedLogString(name, sanitizeErrorForLogging).replace(/[\r\n]+/g, ' '),
                error: scrubBoundedLogString(errorMessage, sanitizeErrorForLogging),
            })
            return undefined
        }
    }
    return typeof result === 'string' ? estimateTokens(result, 'prose') : undefined
}
