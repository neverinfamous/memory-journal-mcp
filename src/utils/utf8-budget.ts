/**
 * Zero-allocation UTF-8 byte counting and code-point-safe byte truncation helpers.
 *
 * Used by search payload enrichment (`max_content_bytes`) so multi-byte CJK, emoji,
 * and combining sequences stay strictly within caller byte/token budgets without
 * splitting UTF-16 surrogate pairs or allocating intermediate `Buffer` instances.
 */

function isSurrogatePairAt(value: string, index: number, codeUnit: number, len: number): boolean {
    if (codeUnit < 0xd800 || codeUnit > 0xdbff || index + 1 >= len) return false
    const low = value.charCodeAt(index + 1)
    return low >= 0xdc00 && low <= 0xdfff
}

/**
 * Compute exact UTF-8 byte length of `value` in a single pass with zero heap allocations.
 * Unpaired UTF-16 surrogates count as 3 bytes (matching UTF-8 `U+FFFD` replacement).
 */
export function utf8ByteLength(value: string): number {
    let bytes = 0
    const len = value.length
    for (let i = 0; i < len; i++) {
        const c = value.charCodeAt(i)
        if (c <= 0x7f) {
            bytes += 1
        } else if (c <= 0x7ff) {
            bytes += 2
        } else if (isSurrogatePairAt(value, i, c, len)) {
            bytes += 4
            i += 1
        } else {
            bytes += 3
        }
    }
    return bytes
}

/**
 * Truncate `value` to at most `maxBytes` UTF-8 bytes without splitting surrogate pairs
 * or multi-byte characters, using an O(1) upper-bound fast path (`value.length * 3 <= maxBytes`)
 * and zero `Buffer` allocations.
 */
export function truncateUtf8BytesSafe(value: string, maxBytes: number): string {
    if (Number.isNaN(maxBytes) || maxBytes <= 0 || value.length === 0) return ''
    if (value.length * 3 <= maxBytes) return value

    let usedBytes = 0
    const len = value.length
    let i = 0
    while (i < len) {
        const c = value.charCodeAt(i)
        let charBytes: number
        let step = 1
        if (c <= 0x7f) {
            charBytes = 1
        } else if (c <= 0x7ff) {
            charBytes = 2
        } else if (isSurrogatePairAt(value, i, c, len)) {
            charBytes = 4
            step = 2
        } else {
            charBytes = 3
        }
        if (usedBytes + charBytes > maxBytes) {
            return value.slice(0, i)
        }
        usedBytes += charBytes
        i += step
    }
    return value
}
