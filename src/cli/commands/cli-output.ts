import { sanitizeErrorForLogging } from '../../utils/security-utils.js'
import { stripAnsiAndControlChars } from '../../utils/sanitize-value-helpers.js'

export { stripAnsiAndControlChars }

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
