/**
 * [INTENT] O(1) fast-path check for `use_test_db` / `useTestDb` and underscore/case aliases.
 * Worker-thread safe (zero imports).
 */
export function isUseTestDbKey(key: string): boolean {
    if (key === 'use_test_db' || key === 'useTestDb') return true
    if (key.length < 9) return false
    const first = key.charCodeAt(0)
    if (first !== 117 && first !== 85 && first !== 95) return false // 'u', 'U', '_'
    return key.replace(/_/g, '').toLowerCase() === 'usetestdb'
}
