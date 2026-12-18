import { sanitizeErrorForLogging } from '../../utils/security-utils.js'

// eslint-disable-next-line no-control-regex -- explicit ANSI/C0/C1 control-sequence stripping for terminal safety
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g
// eslint-disable-next-line no-control-regex -- explicit ANSI/C0/C1 control-sequence stripping for terminal safety
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
// eslint-disable-next-line no-control-regex -- explicit ANSI/C0/C1 control-sequence stripping for terminal safety
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g
// eslint-disable-next-line no-control-regex -- explicit ANSI/C0/C1 control-sequence stripping for terminal safety
const CONTROL_CHARS_PRESERVE_NL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g
// eslint-disable-next-line no-control-regex -- explicit ANSI/C0/C1 control-sequence stripping for terminal safety
const CONTROL_CHARS_ALL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g

/** Strip ANSI escape sequences, Unicode line separators, bare CR, and C0/C1 control characters from untrusted CLI text. */
export function stripAnsiAndControlChars(
    input: string,
    options?: { preserveNewlines?: boolean }
): string {
    const stripped = input
        .replace(ANSI_OSC_RE, '')
        .replace(ANSI_CSI_RE, '')
        .replace(ANSI_ESC_RE, '')
    if (options?.preserveNewlines === false) {
        return stripped.replace(CONTROL_CHARS_ALL_RE, '')
    }
    return stripped.replace(/\r\n/g, '\n').replace(CONTROL_CHARS_PRESERVE_NL_RE, '')
}

/** Wrap stderr label in red ANSI color only when stderr is a TTY and NO_COLOR is unset. */
export function colorizeStderrError(label: string): string {
    if (process.stderr.isTTY && !Object.hasOwn(process.env, 'NO_COLOR')) {
        return `\x1b[31m${label}\x1b[0m`
    }
    return label
}

/** Strip ANSI/C0/C1 control sequences and scrub sensitive tokens before printing to stderr. */
export function formatCliError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error)
    return sanitizeErrorForLogging(stripAnsiAndControlChars(raw, { preserveNewlines: true }))
}

/** Print a JSON payload, or a one-line summary when the caller passed `--no-json`. */
export function writeCliResult(value: unknown, json: boolean | undefined, plainText: string): void {
    if (json === false) {
        process.stdout.write(plainText.endsWith('\n') ? plainText : `${plainText}\n`)
        return
    }
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}
