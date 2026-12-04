/**
 * Recursive camelCase -> snake_case normalization for MCP ingress tool arguments,
 * preserving colliding boolean/scope aliases for fail-closed downstream validation.
 */

export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const UPPERCASE_RE = /[A-Z]/
export const OPAQUE_ANY_DEPTH_KEYS = new Set(['auto_context', 'prompt'])

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toSnakeKey(key: string): string {
    if (!UPPERCASE_RE.test(key)) return key
    return key
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .toLowerCase()
}

function needsSnakeCaseNormalization(
    value: unknown,
    depth: number,
    opaqueTopLevelKeys?: ReadonlySet<string>
): boolean {
    if (depth > 12) return false
    if (Array.isArray(value)) {
        return value.some((item) => needsSnakeCaseNormalization(item, depth + 1))
    }
    if (!isPlainRecord(value)) return false
    for (const k in value) {
        if (!Object.hasOwn(value, k)) continue
        if (FORBIDDEN_KEYS.has(k)) return true
        if (UPPERCASE_RE.test(k)) return true
        if (
            OPAQUE_ANY_DEPTH_KEYS.has(k) ||
            (depth === 0 && opaqueTopLevelKeys?.has(k) === true)
        ) {
            continue
        }
        if (needsSnakeCaseNormalization(value[k], depth + 1)) return true
    }
    return false
}

const BOOLEAN_CONFLICT_SLOTS = new Map<string, readonly [string, string]>([
    ['readonly', ['readonly', 'read_only']],
    ['dryrun', ['dry_run', 'dryRun']],
    ['usetestdb', ['use_test_db', 'useTestDb']],
])

function isBooleanConflictCandidateKey(key: string): boolean {
    if (key.length < 6) return false
    const c = key.charCodeAt(0)
    return c === 114 || c === 100 || c === 117 || c === 82 || c === 68 || c === 85 || c === 95
}

function preserveBooleanFlagAliasConflict(
    obj: Record<string, unknown>,
    newObj: Record<string, unknown>,
    k: string,
    snakeKey: string,
    v: unknown
): boolean {
    if (v === undefined || !isBooleanConflictCandidateKey(snakeKey)) return false
    const norm = snakeKey.includes('_') ? snakeKey.replace(/_/g, '') : snakeKey
    const slot = BOOLEAN_CONFLICT_SLOTS.get(norm)
    if (slot === undefined) return false
    let hasConflict = false
    for (const rk in obj) {
        if (!Object.hasOwn(obj, rk) || rk === k || !isBooleanConflictCandidateKey(rk)) continue
        if (rk.replace(/_/g, '').toLowerCase() !== norm) continue
        const rv = obj[rk]
        if (rv !== undefined && (typeof v !== 'boolean' || typeof rv !== 'boolean' || rv !== v)) {
            hasConflict = true
            break
        }
    }
    if (!hasConflict) return false
    const [primary, secondary] = slot
    if (newObj[primary] === undefined) newObj[primary] = v
    else if (typeof v !== 'boolean' || newObj[primary] !== v) newObj[secondary] = v
    return true
}

const ALIAS_CONFLICT_SLOTS: ReadonlyMap<string, readonly [string, string]> = new Map([
    ['workspace_id', ['workspace_id', 'workspaceId']],
    ['project_number', ['project_number', 'projectNumber']],
    ['sort_by', ['sort_by', 'sortBy']],
    ['max_count', ['max_count', 'maxCount']],
    ['tech_debt_audit', ['tech_debt_audit', 'techDebtAudit']],
    ['entry_id', ['entry_id', 'entryId']],
    ['include_invalidated', ['include_invalidated', 'includeInvalidated']],
    ['session_id', ['session_id', 'sessionId']],
    ['summary_only', ['summary_only', 'summaryOnly']],
    ['item_limit', ['item_limit', 'itemLimit']],
])

function preserveCamelSnakeAliasConflict(
    obj: Record<string, unknown>,
    newObj: Record<string, unknown>,
    k: string,
    snakeKey: string,
    v: unknown,
    depth: number
): boolean {
    if (v === undefined) return false
    const slot = ALIAS_CONFLICT_SLOTS.get(snakeKey)
    if (slot === undefined) return false
    const [primary, secondary] = slot
    let hasConflict = false
    const targetLen = snakeKey.length
    for (const rk in obj) {
        if (!Object.hasOwn(obj, rk) || rk === k) continue
        if (rk.length < targetLen - 4 || rk.length > targetLen + 4) continue
        const rv = obj[rk]
        if (rv === undefined || Object.is(rv, v)) continue
        if (toSnakeKey(rk) === snakeKey) {
            hasConflict = true
            break
        }
    }
    if (!hasConflict) return false
    const hasDefinedPrimary = Object.hasOwn(obj, primary) && obj[primary] !== undefined
    const normalizedVal = deepCamelToSnake(v, depth + 1)
    if (k === primary) {
        newObj[primary] = normalizedVal
    } else if (!hasDefinedPrimary && newObj[primary] === undefined) {
        newObj[primary] = normalizedVal
    } else if (
        !(hasDefinedPrimary && Object.is(v, obj[primary])) &&
        (newObj[secondary] === undefined || !Object.is(v, newObj[primary]))
    ) {
        newObj[secondary] = normalizedVal
    }
    return true
}

/**
 * Recursively normalize camelCase/PascalCase object keys to snake_case while honoring
 * explicit `snake_case` precedence, undefined collisions, and opaque bag fields.
 */
export function deepCamelToSnake(
    obj: unknown,
    depth = 0,
    opaqueTopLevelKeys?: ReadonlySet<string>
): unknown {
    if (depth > 12) return obj
    if (Array.isArray(obj)) {
        if (depth === 0 && !needsSnakeCaseNormalization(obj, 0, opaqueTopLevelKeys)) return obj
        return obj.map((item) => deepCamelToSnake(item, depth + 1))
    }
    if (!isPlainRecord(obj)) return obj
    if (depth === 0 && !needsSnakeCaseNormalization(obj, 0, opaqueTopLevelKeys)) return obj

    const newObj: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj)) {
        if (FORBIDDEN_KEYS.has(k)) continue
        const snakeKey = toSnakeKey(k)
        if (FORBIDDEN_KEYS.has(snakeKey)) continue
        if (depth <= 2 && preserveBooleanFlagAliasConflict(obj, newObj, k, snakeKey, v)) {
            continue
        }
        if (depth <= 2 && preserveCamelSnakeAliasConflict(obj, newObj, k, snakeKey, v, depth)) {
            continue
        }
        if (k !== snakeKey && Object.hasOwn(obj, snakeKey) && obj[snakeKey] !== undefined) {
            continue
        }
        if (v === undefined && Object.hasOwn(newObj, snakeKey) && newObj[snakeKey] !== undefined) {
            continue
        }
        if (
            k !== snakeKey &&
            v === undefined &&
            (Object.hasOwn(obj, snakeKey) || Object.hasOwn(newObj, snakeKey))
        ) {
            continue
        }
        if (
            OPAQUE_ANY_DEPTH_KEYS.has(snakeKey) ||
            (depth === 0 && opaqueTopLevelKeys?.has(snakeKey) === true)
        ) {
            newObj[snakeKey] = v
            continue
        }
        newObj[snakeKey] = deepCamelToSnake(v, depth + 1)
    }
    return newObj
}
