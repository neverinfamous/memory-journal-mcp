/**
 * Briefing System Section — Types and Pure Markdown Parsers
 */

export interface GitHistorySummary {
    stats?: {
        total: number
        highImpact: number
        lowImpact: number
        avgConfidence: number
    }
    commits: {
        hash: string
        type?: string
        size?: string
        significance?: number | string
        confidence?: number | string
        isBreaking?: boolean
        message: string
        associatedIssues?: string[]
    }[]
}

export interface TestHealth {
    unitTests: number
    e2eTests: number
    coverage: number
}

export interface SystemContext {
    version: string
    toolCount: number
    resourceCount: number
    promptCount: number
    localTime: string
    gitHistory: GitHistorySummary | null
    testHealth: TestHealth | null
    /** Compact filter summary, e.g. "codemode (1/70)", or null when all tools exposed */
    filterSummary: string | null
    /** Whether the active tool filter permits zero mutating operations */
    isReadonly: boolean
    /** Count of ALLOWED_IO_ROOTS entries */
    ioRootCount: number
    /** Whether a standard code-map.md candidate exists under the project root */
    hasCodeMap: boolean
    /** Relative POSIX path to detected code-map.md, if any */
    codeMapPath: string | null
    /** Whether a local repository root was resolved for this workspace */
    hasLocalRepo: boolean
    /** Days elapsed since the last tagged release in CHANGELOG.md */
    lastReleaseDaysAgo: number | null
    /** Status of the local lint/tsc check, if available */
    localCheck: boolean | null
    /** The active workspace ID if configured */
    workspaceId?: string | undefined
}

export const UNIT_TESTS_BADGE_RE = /(?<!E2E[_ ]|E2E%20|E2E)Tests-(\d+)[_ %]*(passed|%20passed)/i
export const E2E_TESTS_BADGE_RE = /E2E(?:(?:[_ ]|%20)*Tests)?-(\d+)[_ %]*(?:passed|passing|%20passed|%20passing)/i
const COVERAGE_BADGE_RE = /Coverage-(\d+(?:\.\d+)?)%25/i
const LAST_RELEASE_DATE_RE = /^## \[[\d.]+\].*?-\s*(\d{4}-\d{2}-\d{2})/m

export function parseSafeBadgeInt(raw: string | undefined): number {
    if (!raw) return 0
    const parsed = parseInt(raw, 10)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

/**
 * Parse README.md badge lines for test counts and coverage.
 *
 * Looks for shields.io badge patterns:
 * - `Tests-(\d+)_passed` or `Tests-(\d+)%20passed`
 * - `E2E_Tests-(\d+)_passed`, `E2E%20Tests-(\d+)_passed`, or `E2E-(\d+)%20passing`
 * - `Coverage-(\d+(?:\.\d+)?)%25`
 */
export function parseTestHealth(content: string): TestHealth | null {
    const unitMatch = UNIT_TESTS_BADGE_RE.exec(content)
    const e2eMatch = E2E_TESTS_BADGE_RE.exec(content)
    const coverageMatch = COVERAGE_BADGE_RE.exec(content)

    if (!unitMatch?.[1] && !e2eMatch?.[1] && !coverageMatch?.[1]) return null

    const parsedCov = coverageMatch?.[1] ? parseFloat(coverageMatch[1]) : 0
    return {
        unitTests: parseSafeBadgeInt(unitMatch?.[1]),
        e2eTests: parseSafeBadgeInt(e2eMatch?.[1]),
        coverage: Number.isFinite(parsedCov) ? parsedCov : 0,
    }
}

export function parseLastReleaseAge(content: string): number | null {
    const match = LAST_RELEASE_DATE_RE.exec(content)
    if (!match?.[1]) return null
    const releaseDate = new Date(match[1] + 'T00:00:00Z')
    const elapsed = Date.now() - releaseDate.getTime()
    if (!Number.isFinite(elapsed)) return null
    return Math.max(0, Math.floor(elapsed / 86_400_000))
}
