/**
 * Pure, worker-safe single-pass camelCase/PascalCase/UPPER_SNAKE -> snake_case key converter.
 * [INVARIANT] Zero regex backtracking (strict O(N) char-code scan) and bounded cache
 * (keys longer than 128 chars are never retained in SNAKE_KEY_CACHE).
 */

const MAX_SNAKE_KEY_CACHE = 512
const MAX_CACHED_SNAKE_KEY_LEN = 128
const SNAKE_KEY_CACHE = new Map<string, string>()

function isAsciiUpper(c: number): boolean {
    return c >= 65 && c <= 90
}

function isAsciiLower(c: number): boolean {
    return c >= 97 && c <= 122
}

function isAsciiDigit(c: number): boolean {
    return c >= 48 && c <= 57
}

/** Convert camelCase/PascalCase/UPPER_SNAKE object keys to snake_case in O(N) time. */
export function toSnakeCaseKey(key: string): string {
    const len = key.length
    let firstUpper = -1
    for (let i = 0; i < len; i++) {
        if (isAsciiUpper(key.charCodeAt(i))) {
            firstUpper = i
            break
        }
    }
    if (firstUpper === -1) return key

    const canCache = len <= MAX_CACHED_SNAKE_KEY_LEN
    if (canCache) {
        const cached = SNAKE_KEY_CACHE.get(key)
        if (cached !== undefined) return cached
    }

    let out = ''
    let runStart = 0
    for (let i = firstUpper; i < len; i++) {
        const c = key.charCodeAt(i)
        if (isAsciiUpper(c)) {
            if (i > runStart) out += key.slice(runStart, i)
            if (i > 0) {
                const prev = key.charCodeAt(i - 1)
                const next = i + 1 < len ? key.charCodeAt(i + 1) : 0
                if (
                    isAsciiLower(prev) ||
                    isAsciiDigit(prev) ||
                    (isAsciiUpper(prev) && isAsciiLower(next))
                ) {
                    out += '_'
                }
            }
            out += String.fromCharCode(c + 32)
            runStart = i + 1
        }
    }
    if (runStart < len) out += key.slice(runStart)

    if (canCache && SNAKE_KEY_CACHE.size < MAX_SNAKE_KEY_CACHE) {
        SNAKE_KEY_CACHE.set(key, out)
    }
    return out
}
