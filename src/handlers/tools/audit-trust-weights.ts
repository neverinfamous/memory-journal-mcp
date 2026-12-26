/**
 * [INTENT] Canonical Big Four / domain audit constants and 4-mode deterministic weight allocation.
 * [INVARIANT] Must remain a zero-import leaf module so lightweight CLI entrypoints and shared guards
 * avoid circular dependencies and heavy startup imports.
 */

export const BIG_FOUR_CORE_AUDITS = [
    'code-quality',
    'comments',
    'performance',
    'security',
] as const

export const BIG_FOUR_CORE_AUDIT_SET: ReadonlySet<string> = new Set(BIG_FOUR_CORE_AUDITS)

export const RUNTIME_DYNAMIC_TEST_AUDIT = 'dynamic-test'
export const AUTOMATED_TEST_AUDIT = 'test-audit'

export const KNOWN_DOMAIN_AUDIT_SET: ReadonlySet<string> = new Set([
    'briefing-audit',
    'repo-map-audit',
    'prompt-resource-audit',
    'dynamic-audit',
    RUNTIME_DYNAMIC_TEST_AUDIT,
    AUTOMATED_TEST_AUDIT,
    'fuzz-test',
    'observability-audit',
    'cli-audit',
    'audit-trust-audit',
])

export const DEFAULT_SUPPLEMENTARY_AUDIT_PROFILE = ['doc-audit'] as const
export const BASELINE_TRUST_SCORE = 0.25
export const CORE_AUDIT_TOTAL_WEIGHT = 0.55
export const CORE_AUDIT_EACH_WEIGHT = CORE_AUDIT_TOTAL_WEIGHT / 4
export const SUPPLEMENTARY_TOTAL_WEIGHT = 0.2
export const CORE_AUDIT_WITH_RUNTIME_TOTAL_WEIGHT = 0.4
export const CORE_AUDIT_WITH_RUNTIME_EACH_WEIGHT = CORE_AUDIT_WITH_RUNTIME_TOTAL_WEIGHT / 4
export const RUNTIME_TEST_WEIGHT = 0.2
export const SUPPLEMENTARY_WITH_RUNTIME_TOTAL_WEIGHT = 0.15

export interface AuditWeightAllocation {
    hasRuntimeTestSlot: boolean
    hasTestAuditSlot: boolean
    coreTotal: number
    coreEach: number
    runtimeWeight: number
    testAuditWeight: number
    otherSuppTotal: number
    otherSuppEach: number
    weightForProfileSlug: (slug: string) => number
}

function buildWeightAlloc(
    hasRuntimeTestSlot: boolean,
    hasTestAuditSlot: boolean,
    coreTotal: number,
    runtimeWeight: number,
    testAuditWeight: number,
    otherSuppTotal: number,
    otherCount: number,
    profileSet: ReadonlySet<string>
): AuditWeightAllocation {
    const otherSuppEach = otherCount > 0 ? otherSuppTotal / otherCount : 0
    return {
        hasRuntimeTestSlot,
        hasTestAuditSlot,
        coreTotal,
        coreEach: coreTotal / 4,
        runtimeWeight,
        testAuditWeight,
        otherSuppTotal,
        otherSuppEach,
        weightForProfileSlug: (slug: string) => {
            if (!profileSet.has(slug)) return 0
            if (hasRuntimeTestSlot && slug === RUNTIME_DYNAMIC_TEST_AUDIT) return runtimeWeight
            if (hasTestAuditSlot && slug === AUTOMATED_TEST_AUDIT) return testAuditWeight
            return otherSuppEach
        },
    }
}

/**
 * Resolve deterministic trust weights from the effective `audit_profile`.
 * Preserves `dynamic-test > coreEach > test-audit > otherSuppEach` across Modes 3–4 and larger
 * cardinalities while keeping Modes 1 & 2 backward-compatible (Mode 1 `N=1`: `0.20 > 0.1375`,
 * Mode 2 `N=2`: `0.15 > 0.10` intentionally invert `otherSuppEach > coreEach`):
 * - Mode 1 (`!dyn && !test`): `0.25 + 0.55 Big4 + 0.20 / N`
 * - Mode 2 (`dyn && !test`): `0.25 + 0.40 Big4 + 0.20 dynamic-test + 0.15 / (N-1)` (`0.35` if `N=1`)
 * - Mode 3 (`!dyn && test`): `0.25 + 0.52 Big4 + 0.12 test-audit + 0.11 / (N-1)` (`0.61 + 0.14` if `N=1`)
 * - Mode 4 (`dyn && test`): `0.25 + 0.40 Big4 + 0.18 dynamic-test + 0.09 test-audit + 0.08 / (N-2)` (`0.44 + 0.22 + 0.09` if `N=2`)
 */
export function resolveAuditWeightAllocation(profile: readonly string[]): AuditWeightAllocation {
    const profileSet = new Set(profile)
    const hasDyn = profileSet.has(RUNTIME_DYNAMIC_TEST_AUDIT)
    const hasTest = profileSet.has(AUTOMATED_TEST_AUDIT)
    if (!hasDyn && !hasTest) {
        // [INVARIANT] Mode 1 preserves backward-compatible 0.20/N supplementary allocation (0 when N === 0).
        const n = profileSet.size
        return buildWeightAlloc(false, false, CORE_AUDIT_TOTAL_WEIGHT, 0, 0, n > 0 ? SUPPLEMENTARY_TOTAL_WEIGHT : 0, n, profileSet)
    }
    if (hasDyn && !hasTest) {
        // [INVARIANT] Mode 2 preserves backward-compatible 0.15/(N-1) supplementary allocation (0.35 runtime when N === 1).
        const other = profileSet.size - 1
        const rt = other > 0 ? RUNTIME_TEST_WEIGHT : RUNTIME_TEST_WEIGHT + SUPPLEMENTARY_WITH_RUNTIME_TOTAL_WEIGHT
        return buildWeightAlloc(true, false, CORE_AUDIT_WITH_RUNTIME_TOTAL_WEIGHT, rt, 0, other > 0 ? SUPPLEMENTARY_WITH_RUNTIME_TOTAL_WEIGHT : 0, other, profileSet)
    }
    if (!hasDyn && hasTest) {
        const other = profileSet.size - 1
        return buildWeightAlloc(false, true, other > 0 ? 0.52 : 0.61, 0, other > 0 ? 0.12 : 0.14, other > 0 ? 0.11 : 0, other, profileSet)
    }
    const other = profileSet.size - 2
    return buildWeightAlloc(true, true, other > 0 ? CORE_AUDIT_WITH_RUNTIME_TOTAL_WEIGHT : 0.44, other > 0 ? 0.18 : 0.22, 0.09, other > 0 ? 0.08 : 0, other, profileSet)
}
