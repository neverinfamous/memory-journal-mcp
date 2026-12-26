/**
 * Shared cross-realm Error/Date inspection and safe `toJSON()` resolution
 * for host-side error, log, and audit sanitizers.
 *
 * [BOUNDARY] Host-only utility (never imported by `src/codemode/worker/**`).
 */

import { types as utilTypes } from 'node:util'

export const MAX_LOG_SCRUB_RAW_CHARS = 4096
export const MAX_LOG_SCRUB_LOOKAHEAD_CHARS = 1024
export const MAX_LOG_SCRUB_ARRAY_ITEMS = 50
export const MAX_LOG_SCRUB_OBJECT_KEYS = 50
export const MAX_LOG_SCRUB_TOTAL_NODES = 250

export interface ScrubBudget {
    count: number
}

export function sliceForLogScrub(raw: string): string {
    return raw.length > MAX_LOG_SCRUB_RAW_CHARS ? raw.slice(0, MAX_LOG_SCRUB_RAW_CHARS) : raw
}

/**
 * Redact secrets with a bounded lookahead margin past `maxOut` so credentials straddling
 * the truncation boundary are redacted before slicing to `maxOut`.
 */
export function scrubBoundedLogString(
    raw: string,
    sanitize: (input: string) => string,
    maxOut = MAX_LOG_SCRUB_RAW_CHARS
): string {
    const rawCap = maxOut + MAX_LOG_SCRUB_LOOKAHEAD_CHARS
    const bounded = raw.length > rawCap ? raw.slice(0, rawCap) : raw
    const scrubbed = sanitize(bounded)
    return scrubbed.length > maxOut ? scrubbed.slice(0, maxOut) : scrubbed
}

// eslint-disable-next-line no-control-regex -- explicit ANSI/C0/C1 control-sequence stripping for terminal/log safety
const ANSI_CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex -- explicit ANSI/C0/C1 control-sequence stripping for terminal/log safety
const ANSI_OSC_RE = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\x9d]*(?:\x07|\x1b\\|\x9c)/g
const ANSI_STRING_SEQ_RE =
    // eslint-disable-next-line no-control-regex -- explicit ANSI/C0/C1 control-sequence stripping for terminal/log safety
    /(?:\x1b[PX^_]|\x90|\x98|\x9e|\x9f)[^\x1b\x90\x98\x9c\x9e\x9f]*(?:\x1b\\|\x9c)/g
// eslint-disable-next-line no-control-regex -- explicit ANSI/C0/C1 control-sequence stripping for terminal/log safety
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g
// eslint-disable-next-line no-control-regex -- explicit ANSI/C0/C1 control-sequence stripping for terminal/log safety
const CONTROL_CHARS_PRESERVE_NL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g
// eslint-disable-next-line no-control-regex -- explicit ANSI/C0/C1 control-sequence stripping for terminal/log safety
const CONTROL_CHARS_ALL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g

/** Strip ANSI escape sequences, Unicode line separators, bare CR, and C0/C1 control characters from untrusted text. */
export function stripAnsiAndControlChars(
    input: string,
    options?: { preserveNewlines?: boolean }
): string {
    const stripped = input
        .replace(ANSI_OSC_RE, '')
        .replace(ANSI_STRING_SEQ_RE, '')
        .replace(ANSI_CSI_RE, '')
        .replace(ANSI_ESC_RE, '')
    if (options?.preserveNewlines === false) {
        return stripped.replace(CONTROL_CHARS_ALL_RE, '')
    }
    return stripped.replace(/\r\n/g, '\n').replace(CONTROL_CHARS_PRESERVE_NL_RE, '')
}

export function isCrossRealmError(value: unknown): value is Error {
    if (typeof value !== 'object' || value === null) return false
    return Error.isError(value) || value instanceof Error
}

export function isCrossRealmDate(value: unknown): value is Date {
    return utilTypes.isDate(value)
}

export function tryResolveToJson(
    value: object
): { resolved: true; value: unknown } | { resolved: false } {
    if (isCrossRealmDate(value) || value instanceof URL) {
        return { resolved: false }
    }
    let toJsonFn: unknown
    try {
        toJsonFn = Reflect.get(value, 'toJSON')
    } catch {
        return { resolved: true, value: '[Unserializable]' }
    }
    if (typeof toJsonFn !== 'function') {
        return { resolved: false }
    }
    try {
        const res: unknown = Reflect.apply(toJsonFn, value, [])
        if (res === value) return { resolved: false }
        return { resolved: true, value: res }
    } catch {
        return { resolved: true, value: '[Unserializable]' }
    }
}

/** Redacts embedded password and non-allowlisted username userinfo on any URL scheme without mutating caller URLs. */
export function redactUrlPassword(url: URL): string {
    const needsPass = url.password !== '' && url.password !== 'REDACTED'
    const isAllowedGitUser =
        url.username === 'git' && (url.protocol === 'ssh:' || url.protocol === 'sftp:') && url.password === ''
    const needsUser = url.username !== '' && url.username !== 'REDACTED' && !isAllowedGitUser
    if (!needsPass && !needsUser) return url.href
    try {
        const clone = new URL(url.href)
        if (needsPass) clone.password = 'REDACTED'
        if (needsUser) clone.username = 'REDACTED'
        return clone.href
    } catch {
        return '[REDACTED_URL]'
    }
}
