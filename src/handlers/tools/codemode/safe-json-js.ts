/**
 * [INTENT] Escape `<`, U+2028, and U+2029 beyond bare `JSON.stringify` when
 * interpolating untrusted data into synthesized JavaScript source strings.
 */
export function safeJsonForJs(value: unknown): string {
    const serialized = JSON.stringify(value) ?? 'undefined'
    return serialized
        .replace(/</g, '\\u003c')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029')
}
