/**
 * [BOUNDARY] Central `--dump-config` handling for every CLI command.
 * Prints the effective configuration with secrets redacted, before any database is opened
 * or any mutation runs.
 */

import { sanitizeErrorForLogging } from '../utils/security-utils.js'
import { stripAnsiAndControlChars } from './commands/cli-output.js'

const SENSITIVE_KEY_FRAGMENTS = [
    'token',
    'secret',
    'issuer',
    'uri',
    'password',
    'passwd',
    'passphrase',
    'key',
    'auth',
    'webhook',
    'credential',
    'private',
    'cookie',
    'bearer',
    'dsn',
    'connectionstring',
] as const

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_CONFIG_CLONE_DEPTH = 32

const REDACTED_FLAG_VALUE_RE =
    /(?<![A-Za-z0-9_-])(--?(?:[a-z0-9]{1,32}[-_]){0,4}(?:token|secret|password|passwd|passphrase|key|auth|webhook|issuer|credential|private|cookie|bearer|dsn|connectionstring)(?:[-_][a-z0-9]{1,32}){0,4}(?:=|\s+))("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"']+)/gi

function isRecord(value: unknown): value is Record<string, unknown> {
    // [INVARIANT] Truthiness (not `!== null`) excludes `typeof null === 'object'`; CodeQL
    // js/comparison-between-incompatible-types flags the null comparison after Date narrowing upstream.
    return typeof value === 'object' && Boolean(value) && !Array.isArray(value)
}

function redactScalarString(value: string, keySensitive: boolean): string {
    if (keySensitive && value.length > 0) return '[REDACTED]'
    const cleaned = stripAnsiAndControlChars(value, { preserveNewlines: true })
    return sanitizeErrorForLogging(cleaned.replace(REDACTED_FLAG_VALUE_RE, '$1[REDACTED]'))
}

function cloneAndRedactValue(
    value: unknown,
    parentKeySensitive: boolean,
    depth: number,
    ancestors = new WeakSet()
): unknown {
    if (depth > MAX_CONFIG_CLONE_DEPTH) return '[TRUNCATED]'
    if (typeof value === 'string') return redactScalarString(value, parentKeySensitive)
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (typeof value === 'boolean' || value === null) return value
    if (typeof value === 'bigint') return value.toString()
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null
    if (Array.isArray(value)) {
        if (ancestors.has(value)) return '[Circular]'
        ancestors.add(value)
        try {
            return value.map((item) =>
                cloneAndRedactValue(item, parentKeySensitive, depth + 1, ancestors)
            )
        } finally {
            ancestors.delete(value)
        }
    }
    if (isRecord(value)) {
        if (ancestors.has(value)) return '[Circular]'
        ancestors.add(value)
        try {
            const out: Record<string, unknown> = {}
            Object.setPrototypeOf(out, null)
            for (const key of Object.keys(value)) {
                if (!Object.hasOwn(value, key) || FORBIDDEN_PROTO_KEYS.has(key)) continue
                const propVal = value[key]
                if (propVal === undefined || typeof propVal === 'function' || typeof propVal === 'symbol') {
                    continue
                }
                const strippedKey = stripAnsiAndControlChars(key, { preserveNewlines: false })
                const safeKey = sanitizeErrorForLogging(
                    strippedKey.replace(REDACTED_FLAG_VALUE_RE, '$1[REDACTED]')
                )
                if (safeKey.length === 0 || FORBIDDEN_PROTO_KEYS.has(safeKey)) continue
                const lowerKey = strippedKey.toLowerCase()
                const keySensitive =
                    parentKeySensitive || SENSITIVE_KEY_FRAGMENTS.some((f) => lowerKey.includes(f))
                out[safeKey] = cloneAndRedactValue(propVal, keySensitive, depth + 1, ancestors)
            }
            return out
        } finally {
            ancestors.delete(value)
        }
    }
    return undefined
}

/** Deep-copy `config` into null-prototype records and redact string values under sensitive-looking keys. */
export function redactConfig(config: unknown): unknown {
    return cloneAndRedactValue(config ?? {}, false, 0)
}

/**
 * Write the redacted configuration to stdout and exit/resolve once flushed.
 *
 * [INVARIANT] Throws synchronously if `process.stdout.write` invokes its callback synchronously
 * with an error or `opts.exit` throws synchronously (preserving sync CLI/test contracts);
 * otherwise returns a `Promise<void>` that resolves after `exit` returns or rejects on async failure.
 */
export function dumpConfigAndExit(
    config: unknown,
    opts?: { exit?: (code: number) => never }
): Promise<void> {
    const payload = JSON.stringify(redactConfig(config), null, 2) + '\n'
    const exitFn = opts?.exit ?? ((code: number) => process.exit(code))
    let syncErr: unknown = undefined
    let hasSyncErr = false
    let settleResolve: (() => void) | undefined
    let settleReject: ((err: unknown) => void) | undefined
    const done = new Promise<void>((resolve, reject) => {
        settleResolve = resolve
        settleReject = reject
    })
    let finished = false
    process.stdout.write(payload, (err) => {
        finished = true
        if (err) {
            hasSyncErr = true
            syncErr = err
            settleReject?.(err)
            return
        }
        try {
            exitFn(0)
            settleResolve?.()
        } catch (exitErr) {
            hasSyncErr = true
            syncErr = exitErr
            settleReject?.(exitErr)
        }
    })
    if (finished && hasSyncErr) {
        void done.catch(() => undefined)
        throw syncErr
    }
    return done
}
