const TARGET_USE_TEST_DB = 'usetestdb'
const MAX_USE_TEST_DB_KEY_LEN = 64

/**
 * [INTENT] Single-pass zero-allocation classifier for `use_test_db` / `useTestDb` and underscore/case
 * aliases (`'match'` up to 64 chars, `'overpadded'` beyond 64 chars so callers fail closed).
 * Worker-thread safe (zero imports).
 */
export function classifyUseTestDbKey(key: string): 'match' | 'overpadded' | 'none' {
    if (key === 'use_test_db' || key === 'useTestDb') return 'match'
    if (key.length < 9) return 'none'
    const first = key.charCodeAt(0)
    if (first !== 117 && first !== 85 && first !== 95) return 'none' // 'u', 'U', '_'
    let ni = 0
    for (let i = 0; i < key.length; i++) {
        let code = key.charCodeAt(i)
        if (code === 0x5f) continue
        if (code >= 0x41 && code <= 0x5a) code += 32
        if (ni >= TARGET_USE_TEST_DB.length || code !== TARGET_USE_TEST_DB.charCodeAt(ni)) {
            return 'none'
        }
        ni++
    }
    if (ni !== TARGET_USE_TEST_DB.length) return 'none'
    return key.length <= MAX_USE_TEST_DB_KEY_LEN ? 'match' : 'overpadded'
}

export function isUseTestDbKey(key: string): boolean {
    return classifyUseTestDbKey(key) === 'match'
}
