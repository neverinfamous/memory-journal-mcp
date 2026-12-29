/**
 * [BOUNDARY] Validates and normalizes `audit_profile` and `audit_matchers` registry entries,
 * failing closed (`undefined`) on prototype keys, Big Four core slugs, wildcards, or traversal paths.
 */
import {
    BIG_FOUR_CORE_AUDIT_SET,
    normalizeAuditRepoPath,
} from '../handlers/tools/audit-trust-paths.js'
import { createNullProtoRecord, isRecord, PROTOTYPE_POLLUTION_KEYS } from './type-guards.js'
import { isForbiddenProjectKey } from './workspace-registry-match.js'

/** Canonical audit slug format (`1..32` items per project `audit_profile`). */
export const AUDIT_PROFILE_SLUG_RE = /^[a-z][a-z0-9-]{1,63}$/
export const MAX_AUDIT_PROFILE_ITEMS = 32
export const MAX_AUDIT_MATCHER_KEYS = 32
export const MAX_AUDIT_MATCHER_PREFIXES = 32

/**
 * Validate and deduplicate a candidate `audit_profile` array (`1..32` lowercase slugs).
 * Returns the deduplicated array on valid input, or `undefined` when invalid.
 */
export function parseAuditProfileArray(raw: unknown): string[] | undefined {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_AUDIT_PROFILE_ITEMS) {
        return undefined
    }
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const item of raw) {
        if (typeof item !== 'string' || isForbiddenProjectKey(item) || !AUDIT_PROFILE_SLUG_RE.test(item)) {
            return undefined
        }
        if (!seen.has(item)) {
            seen.add(item)
            deduped.push(item)
        }
    }
    return deduped.length > 0 ? deduped : undefined
}

/**
 * Validate and normalize a candidate `audit_matchers` map (`1..32` non-core audit slugs,
 * each mapped to `1..32` normalized repo-relative POSIX path prefixes).
 * Rejects prototype keys, Big Four core audit slugs (which use per-run `scope_paths`),
 * wildcards (`*`), absolute/UNC/backslash/traversal paths, and control characters.
 */
export function parseAuditMatchersRecord(raw: unknown): Record<string, string[]> | undefined {
    if (!isRecord(raw)) return undefined
    const keys = Object.keys(raw)
    if (keys.length === 0 || keys.length > MAX_AUDIT_MATCHER_KEYS) return undefined
    const out = createNullProtoRecord<string[]>()
    for (const key of keys) {
        if (
            isForbiddenProjectKey(key) ||
            !AUDIT_PROFILE_SLUG_RE.test(key) ||
            BIG_FOUR_CORE_AUDIT_SET.has(key)
        ) {
            return undefined
        }
        const rawPrefixes = raw[key]
        if (
            !Array.isArray(rawPrefixes) ||
            rawPrefixes.length === 0 ||
            rawPrefixes.length > MAX_AUDIT_MATCHER_PREFIXES
        ) {
            return undefined
        }
        const deduped: string[] = []
        const seen = new Set<string>()
        for (const item of rawPrefixes) {
            if (typeof item !== 'string') return undefined
            let norm: string
            try {
                norm = normalizeAuditRepoPath(item, false)
            } catch {
                return undefined
            }
            if (!seen.has(norm)) {
                seen.add(norm)
                deduped.push(norm)
            }
        }
        if (deduped.length === 0) return undefined
        out[key] = deduped
    }
    return out
}

const MATCHER_PROTO_KEYS = PROTOTYPE_POLLUTION_KEYS

/** Key-order-insensitive structural equality (prefix arrays compared positionally) for `ProjectRegistryEntry.audit_matchers`. */
export function areAuditMatchersEqual(
    a: Readonly<Record<string, readonly string[]>> | undefined,
    b: Readonly<Record<string, readonly string[]>> | undefined
): boolean {
    if (a === b) return true
    if (a === undefined || b === undefined) return false
    let aCount = 0
    for (const k in a) {
        if (!Object.hasOwn(a, k) || MATCHER_PROTO_KEYS.has(k)) continue
        aCount++
        if (!Object.hasOwn(b, k)) return false
        const va = a[k]
        const vb = b[k]
        if (va === vb) continue
        if (va === undefined || vb?.length !== va.length) return false
        for (let i = 0; i < va.length; i++) {
            if (va[i] !== vb[i]) return false
        }
    }
    let bCount = 0
    for (const k in b) {
        if (Object.hasOwn(b, k) && !MATCHER_PROTO_KEYS.has(k)) bCount++
    }
    return aCount === bCount
}

/** Deterministic sorted fingerprint for briefing `ASSURANCE_CACHE` keys. */
export function serializeAuditMatchersCacheKey(
    matchers: Readonly<Record<string, readonly string[]>> | undefined
): string {
    if (matchers === undefined) return ''
    const keys = Object.keys(matchers)
        .filter((k) => !MATCHER_PROTO_KEYS.has(k))
        .sort()
    if (keys.length === 0) return ''
    return JSON.stringify(keys.map((k) => [k, matchers[k] ?? []]))
}
