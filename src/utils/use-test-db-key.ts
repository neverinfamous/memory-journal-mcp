const MAX_CONTROL_FLAG_KEY_LEN = 64

export interface ControlFlagAliasInfo {
    kind: 'readonly' | 'dryrun' | 'usetestdb'
    canonical: 'readonly' | 'dry_run' | 'use_test_db'
    secondary: 'read_only' | 'dryRun' | 'useTestDb'
}

const CONTROL_FLAG_TARGETS: readonly ControlFlagAliasInfo[] = [
    { kind: 'readonly', canonical: 'readonly', secondary: 'read_only' },
    { kind: 'dryrun', canonical: 'dry_run', secondary: 'dryRun' },
    { kind: 'usetestdb', canonical: 'use_test_db', secondary: 'useTestDb' },
]

function matchTargetIgnoringUnderscores(key: string, target: string): boolean {
    let ni = 0
    for (let i = 0; i < key.length; i++) {
        let code = key.charCodeAt(i)
        if (code === 0x5f) continue
        if (code >= 0x41 && code <= 0x5a) code += 32
        if (ni >= target.length || code !== target.charCodeAt(ni)) return false
        ni++
    }
    return ni === target.length
}

/**
 * [INTENT] Single-pass zero-allocation classifier for `readonly`, `dry_run`, and `use_test_db`
 * aliases (`ControlFlagAliasInfo` up to 64 chars, `'overpadded'` beyond 64 chars so callers fail closed).
 * Worker-thread safe (zero imports).
 */
export function classifyControlFlagAlias(key: string): ControlFlagAliasInfo | 'overpadded' | 'none' {
    if (key.length < 6) return 'none'
    const first = key.charCodeAt(0)
    const lower = first | 32
    if (first !== 0x5f && lower !== 0x72 && lower !== 0x64 && lower !== 0x75) return 'none'
    for (const info of CONTROL_FLAG_TARGETS) {
        if (matchTargetIgnoringUnderscores(key, info.kind)) {
            return key.length <= MAX_CONTROL_FLAG_KEY_LEN ? info : 'overpadded'
        }
    }
    return 'none'
}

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
    if (!matchTargetIgnoringUnderscores(key, 'usetestdb')) return 'none'
    return key.length <= MAX_CONTROL_FLAG_KEY_LEN ? 'match' : 'overpadded'
}

export function isUseTestDbKey(key: string): boolean {
    return classifyUseTestDbKey(key) === 'match'
}
