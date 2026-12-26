/**
 * [INTENT] Canonical Big Four / domain audit constants, POSIX repo-path normalizers, alias promoters,
 * and monotonic outcome/tier guards for audit-driven trust.
 * [INVARIANT] Must remain a Zod-free leaf module so lightweight CLI entrypoints (`audit-trust.ts`) and
 * shared guards (`audit-profile-guards.ts`, prompt definitions) avoid heavy Zod startup imports and cycles.
 */
import type {
    AuditFindingCounts,
    AuditRunOutcome,
    AuditRunTier,
} from '../../database/core/audit-runs-interfaces.js'
import { ValidationError } from '../../types/errors.js'
import { findCanonicalRegistryKey, type RegistryEntry } from '../../utils/workspace-registry-match.js'
import { parseCanonicalNonNegativeInt } from '../../utils/safe-positive-int.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'

import {
    AUTOMATED_TEST_AUDIT,
    BASELINE_TRUST_SCORE,
    BIG_FOUR_CORE_AUDITS,
    BIG_FOUR_CORE_AUDIT_SET,
    CORE_AUDIT_EACH_WEIGHT,
    CORE_AUDIT_TOTAL_WEIGHT,
    CORE_AUDIT_WITH_RUNTIME_EACH_WEIGHT,
    CORE_AUDIT_WITH_RUNTIME_TOTAL_WEIGHT,
    DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE,
    KNOWN_DOMAIN_AUDIT_SET,
    RUNTIME_DYNAMIC_TEST_AUDIT,
    RUNTIME_TEST_WEIGHT,
    SUPPLEMENTARY_TOTAL_WEIGHT,
    SUPPLEMENTARY_WITH_RUNTIME_TOTAL_WEIGHT,
    resolveAuditWeightAllocation,
    type AuditWeightAllocation,
} from './audit-trust-weights.js'

export {
    AUTOMATED_TEST_AUDIT,
    BASELINE_TRUST_SCORE,
    BIG_FOUR_CORE_AUDITS,
    BIG_FOUR_CORE_AUDIT_SET,
    CORE_AUDIT_EACH_WEIGHT,
    CORE_AUDIT_TOTAL_WEIGHT,
    CORE_AUDIT_WITH_RUNTIME_EACH_WEIGHT,
    CORE_AUDIT_WITH_RUNTIME_TOTAL_WEIGHT,
    DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE,
    KNOWN_DOMAIN_AUDIT_SET,
    RUNTIME_DYNAMIC_TEST_AUDIT,
    RUNTIME_TEST_WEIGHT,
    SUPPLEMENTARY_TOTAL_WEIGHT,
    SUPPLEMENTARY_WITH_RUNTIME_TOTAL_WEIGHT,
    resolveAuditWeightAllocation,
    type AuditWeightAllocation,
}
export const MAX_SCOPE_PATHS = 200
export const MAX_QUERY_PATHS = 500
export const MAX_AUDIT_PATH_BYTES = 512

const CONTROL_OR_LINE_SEP_RE = /[\p{Cc}\u2028\u2029]/u
const ENCODED_TRAVERSAL_RE = /%(?:2f|5c|2e|00)/i

/**
 * Validate and normalize a repo-relative POSIX path for `scope_paths` or `get_audit_trust.paths`.
 * Rejects empty strings, control chars, Win32 UNC (`//`, `\\`), leading `/`, backslashes,
 * drive letters/ADS colons, URL-encoded traversal, and `.` / `..` segments.
 */
export function normalizeAuditRepoPath(raw: string, allowWildcard = false): string {
    if (Buffer.byteLength(raw, 'utf-8') > MAX_AUDIT_PATH_BYTES) {
        throw new ValidationError(
            `Audit path exceeds maximum length of ${String(MAX_AUDIT_PATH_BYTES)} bytes.`
        )
    }
    if (CONTROL_OR_LINE_SEP_RE.test(raw)) {
        throw new ValidationError('Audit path must not contain control characters.')
    }
    const trimmed = raw.trim()
    if (trimmed === '') {
        throw new ValidationError('Audit path cannot be empty or whitespace.')
    }
    if (trimmed === '*') {
        if (!allowWildcard) {
            throw new ValidationError(
                "Wildcard '*' is not allowed in get_audit_trust paths; omit 'paths' for repository-wide evaluation."
            )
        }
        return '*'
    }
    if (
        trimmed.startsWith('/') ||
        trimmed.includes('\\') ||
        trimmed.includes(':') ||
        ENCODED_TRAVERSAL_RE.test(trimmed)
    ) {
        throw new ValidationError(
            `Invalid audit path '${trimmed}': expected a normalized repo-relative POSIX path without leading slashes, backslashes, drive/ADS colons, or UNC prefixes.`
        )
    }
    const stripped = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed
    if (stripped === '*') {
        throw new ValidationError(
            "Invalid audit path '*/': pass '*' alone for repository-wide scope or omit 'paths'."
        )
    }
    if (stripped === '' || stripped.includes('//')) {
        throw new ValidationError(`Invalid audit path '${trimmed}': empty path segments are not allowed.`)
    }
    for (const seg of stripped.split('/')) {
        if (seg === '' || seg === '.' || seg === '..') {
            throw new ValidationError(
                `Invalid audit path '${trimmed}': relative '.' or '..' segments are not allowed.`
            )
        }
    }
    return stripped
}

export function normalizeScopePathsList(rawPaths: readonly string[] | undefined): string[] {
    if (rawPaths === undefined) return ['*']
    if (rawPaths.length === 0 || rawPaths.length > MAX_SCOPE_PATHS) {
        throw new ValidationError(
            `scope_paths must contain between 1 and ${String(MAX_SCOPE_PATHS)} paths.`
        )
    }
    const deduped: string[] = []
    const seen = new Set<string>()
    let hasWildcard = false
    for (const raw of rawPaths) {
        const norm = normalizeAuditRepoPath(raw, true)
        if (norm === '*') {
            hasWildcard = true
            continue
        }
        if (!seen.has(norm)) {
            seen.add(norm)
            deduped.push(norm)
        }
    }
    return hasWildcard ? ['*'] : deduped
}

export function normalizeQueryPathsList(rawPaths: readonly string[] | undefined): string[] | undefined {
    if (rawPaths === undefined) return undefined
    if (rawPaths.length === 0 || rawPaths.length > MAX_QUERY_PATHS) {
        throw new ValidationError(
            `paths must contain between 1 and ${String(MAX_QUERY_PATHS)} repo-relative paths.`
        )
    }
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const raw of rawPaths) {
        const norm = normalizeAuditRepoPath(raw, false)
        if (!seen.has(norm)) {
            seen.add(norm)
            deduped.push(norm)
        }
    }
    return deduped
}

// [BOUNDARY] Own-property alias promotion; throws ValidationError on conflicting values and fails closed on non-serializable inputs.
export function promoteAliasField(
    raw: Record<string, unknown>,
    out: Record<string, unknown>,
    snake: string,
    camel: string,
    sameFn?: (a: unknown, b: unknown) => boolean,
    omittedKeys?: Set<string>
): void {
    const a = Object.hasOwn(out, snake) && out[snake] !== undefined
        ? out[snake]
        : Object.hasOwn(raw, snake)
          ? raw[snake]
          : undefined
    const b = Object.hasOwn(raw, camel) ? raw[camel] : undefined
    if (a !== undefined && b !== undefined) {
        let equal: boolean
        if (sameFn !== undefined) {
            equal = sameFn(a, b)
        } else {
            try {
                equal = JSON.stringify(a) === JSON.stringify(b)
            } catch {
                equal = false
            }
        }
        if (!equal) {
            throw new ValidationError(`Conflicting values provided for '${snake}' and '${camel}'.`)
        }
        if (omittedKeys !== undefined) omittedKeys.add(camel)
        else Reflect.deleteProperty(out, camel)
        return
    }
    if (a === undefined && b !== undefined) {
        out[snake] = b
        if (omittedKeys !== undefined) omittedKeys.add(camel)
        else Reflect.deleteProperty(out, camel)
        return
    }
    if (Object.hasOwn(raw, camel) && b === undefined) {
        if (omittedKeys !== undefined) omittedKeys.add(camel)
        else Reflect.deleteProperty(out, camel)
    }
}

export function omitPromotedAliasKeys(
    source: Record<string, unknown>,
    omittedKeys: ReadonlySet<string>
): Record<string, unknown> {
    if (omittedKeys.size === 0) return source
    const clean = createNullProtoRecord()
    for (const [k, v] of Object.entries(source)) {
        if (!omittedKeys.has(k)) clean[k] = v
    }
    return clean
}

function toCanonicalNonNegCount(val: unknown): number | undefined {
    if (typeof val === 'number') {
        return Number.isSafeInteger(val) && val >= 0 ? val : undefined
    }
    if (typeof val === 'string') {
        return parseCanonicalNonNegativeInt(val)
    }
    return undefined
}

function sameNonNegCount(a: unknown, b: unknown): boolean {
    const pa = toCanonicalNonNegCount(a)
    const pb = toCanonicalNonNegCount(b)
    return pa !== undefined && pb !== undefined && pa === pb
}

// [INTENT] Promote 'medium' -> 'moderate' in finding counts; when both keys are present, fail closed via
// sameNonNegCount on conflicting or non-integer values (single-key integer bounds are enforced by FindingCountsStrictSchema).
export function normalizeFindingCountsAliases(raw: Record<string, unknown>): Record<string, unknown> {
    if (!Object.hasOwn(raw, 'medium')) return raw
    const out: Record<string, unknown> = { ...raw }
    const omitted = new Set<string>()
    promoteAliasField(raw, out, 'moderate', 'medium', sameNonNegCount, omitted)
    return omitPromotedAliasKeys(out, omitted)
}

/**
 * [INVARIANT] Single SSoT for resolving a workspace's effective non-core audit profile.
 * Shared by both read (`getAuditTrust`) and write (`assertAllowedAuditKind`) paths so
 * `DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE` is always permitted when `audit_profile` is omitted or empty.
 */
export function resolveEffectiveAuditProfile(configured?: readonly string[]): string[] {
    const filtered: string[] = []
    const seen = new Set<string>()
    for (const slug of configured ?? []) {
        if (!BIG_FOUR_CORE_AUDIT_SET.has(slug) && !seen.has(slug)) {
            seen.add(slug)
            filtered.push(slug)
        }
    }
    return filtered.length > 0 ? filtered : [...DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE]
}

/**
 * [INVARIANT] Prevents rogue/typo `audit_kind` slugs (e.g., `observability` instead of
 * `observability-audit`) from polluting `audit_runs` as unattributed `supplementary` rows.
 * Allows Big Four core audits, built-in `KNOWN_DOMAIN_AUDIT_SET` slugs, and any slug
 * present in `resolveEffectiveAuditProfile(projectRegistry[ws].audit_profile)`.
 */
export function assertAllowedAuditKind(
    auditKind: string,
    workspaceId: string,
    registry?: Record<string, RegistryEntry | undefined>
): void {
    if (BIG_FOUR_CORE_AUDIT_SET.has(auditKind) || KNOWN_DOMAIN_AUDIT_SET.has(auditKind)) return
    const canonicalWsKey =
        registry !== undefined ? findCanonicalRegistryKey(workspaceId, registry) : undefined
    const effectiveWs = canonicalWsKey ?? workspaceId
    const auditProfile =
        canonicalWsKey !== undefined ? registry?.[canonicalWsKey]?.audit_profile : undefined
    const effectiveProfile = resolveEffectiveAuditProfile(auditProfile)
    const profileSet = new Set(effectiveProfile)
    if (profileSet.has(auditKind)) return
    const withAuditSuffix = `${auditKind}-audit`
    const withoutAuditSuffix = auditKind.endsWith('-audit') ? auditKind.slice(0, -6) : ''
    const suggestion =
        KNOWN_DOMAIN_AUDIT_SET.has(withAuditSuffix) || profileSet.has(withAuditSuffix)
            ? ` Did you mean '${withAuditSuffix}'?`
            : BIG_FOUR_CORE_AUDIT_SET.has(withoutAuditSuffix)
              ? ` Did you mean '${withoutAuditSuffix}'?`
              : ''
    const configured = ` Effective audit_profile for '${effectiveWs}': [${effectiveProfile.join(', ')}].`
    throw new ValidationError(
        `Unrecognized audit_kind '${auditKind}' for workspace '${effectiveWs}'.${suggestion}${configured} Use a Big Four slug (${BIG_FOUR_CORE_AUDITS.join(', ')}), a built-in domain audit, or register custom slugs in projectRegistry.audit_profile via update_project / onboard-audit.`
    )
}

export function inferAndValidateTier(auditKind: string, explicitTier?: AuditRunTier): AuditRunTier {
    const isCore = BIG_FOUR_CORE_AUDIT_SET.has(auditKind)
    if (explicitTier === undefined) {
        if (isCore) return 'core'
        return KNOWN_DOMAIN_AUDIT_SET.has(auditKind) ? 'domain' : 'supplementary'
    }
    if (isCore && explicitTier !== 'core') {
        throw new ValidationError(
            `Big Four audit '${auditKind}' must use tier 'core' (received '${explicitTier}').`
        )
    }
    if (!isCore && explicitTier === 'core') {
        throw new ValidationError(
            `Non-core audit '${auditKind}' cannot use tier 'core'; use 'supplementary' or 'domain'.`
        )
    }
    return explicitTier
}

export function assertMonotonicOutcomeCounts(
    outcome: AuditRunOutcome,
    passCount: number,
    open: AuditFindingCounts
): void {
    if (!Number.isSafeInteger(passCount) || passCount < 1) {
        throw new ValidationError('pass_count must be a positive safe integer.')
    }
    for (const [k, v] of [
        ['critical', open.critical],
        ['high', open.high],
        ['moderate', open.moderate],
        ['low', open.low],
    ] as const) {
        if (!Number.isSafeInteger(v) || v < 0) {
            throw new ValidationError(`open_counts.${k} must be a non-negative safe integer.`)
        }
    }
    const totalOpen = open.critical + open.high + open.moderate + open.low
    if (outcome === 'converged') {
        if (passCount < 2) {
            throw new ValidationError(
                "Outcome 'converged' requires pass_count >= 2 (use outcome: 'passed' for a single clean pass)."
            )
        }
        if (totalOpen !== 0) {
            throw new ValidationError(
                "Outcome 'converged' requires 0 open findings (including low); use 'findings_open' when open findings remain."
            )
        }
        return
    }
    if (outcome === 'passed') {
        if (totalOpen !== 0) {
            throw new ValidationError(
                "Outcome 'passed' requires 0 open findings (including low); use 'findings_open' when open findings remain."
            )
        }
        return
    }
    if (totalOpen < 1) {
        throw new ValidationError(
            "Outcome 'findings_open' requires at least 1 open finding in open_counts."
        )
    }
}

function scanDirectorySegments(
    filePath: string,
    prefixSet: ReadonlySet<string>,
    matched: Set<string>,
    hitPrefixes: Set<string>
): void {
    let idx = filePath.indexOf('/')
    while (idx !== -1) {
        const seg = filePath.slice(0, idx)
        if (prefixSet.has(seg)) {
            matched.add(filePath)
            hitPrefixes.add(seg)
        }
        idx = filePath.indexOf('/', idx + 1)
    }
}

// [INVARIANT] Unmatched directory prefixes are retained literally in `matched` so queried
// paths absent from `HEAD` still evaluate against ancestry runs.
export function matchDirectoryPrefixes(
    headTree: ReadonlySet<string>,
    prefixSet: ReadonlySet<string>,
    matched: Set<string>
): void {
    if (prefixSet.size === 1) {
        const single = prefixSet.values().next().value
        if (single === undefined) return
        const dirPrefix = `${single}/`
        let hit = false
        for (const tf of headTree) {
            if (tf.startsWith(dirPrefix)) {
                matched.add(tf)
                hit = true
            }
        }
        if (!hit) matched.add(single)
        return
    }
    const hitPrefixes = new Set<string>()
    for (const tf of headTree) {
        scanDirectorySegments(tf, prefixSet, matched, hitPrefixes)
    }
    for (const qp of prefixSet) {
        if (!hitPrefixes.has(qp)) matched.add(qp)
    }
}
