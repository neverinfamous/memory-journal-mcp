import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

export const COVERAGE_BADGE_RE =
    /!\[Coverage\]\(https:\/\/img\.shields\.io\/badge\/Coverage-[0-9.]+[^)]*\.svg\)/g
export const E2E_BADGE_RE = /!\[E2E\]\(https:\/\/img\.shields\.io\/badge\/E2E-[^)]+\)/g
const SPEC_FILE_EXT_RE = /\.(spec|test)\.(?:[cm]?[jt]sx?)$/i
const REGEX_LITERAL_RE = /^\/(.+)\/([a-z]*)$/
const MAX_BADGE_JSON_BYTES = 5 * 1024 * 1024

export interface LoadBadgeMetricsOptions {
    rootDir?: string | undefined
    argv?: readonly string[] | undefined
    env?: NodeJS.ProcessEnv | undefined
}

export interface BadgeMetrics {
    linesPct: number
    coverageColor: string
    hasCoverage: boolean
    e2ePassing: number
    e2eSkipped: number
    hasE2e: boolean
    covRegex: RegExp
    newCovBadge: string
    e2eRegex: RegExp
    newE2eBadge: string
}

const CoverageSummarySchema = z.object({
    total: z.object({
        lines: z.object({
            pct: z.number().min(0).max(100),
        }),
    }),
})

const PlaywrightProjectSchema = z.object({
    testIgnore: z.array(z.string()).optional(),
})

const PlaywrightResultsSchema = z.object({
    suites: z.array(z.unknown()).optional(),
    config: z
        .object({
            projects: z.array(PlaywrightProjectSchema).optional(),
            filteredProjects: z.array(z.unknown()).optional(),
            shard: z.unknown().nullable().optional(),
            grepInvert: z.unknown().nullable().optional(),
            grep: z.unknown().optional(),
        })
        .optional(),
    stats: z.object({
        expected: z.number().int().nonnegative().optional().default(0),
        skipped: z.number().int().nonnegative().optional().default(0),
    }),
})

export function getBadgeColor(percentage: number): string {
    if (percentage >= 95) return 'brightgreen'
    if (percentage >= 85) return 'green'
    if (percentage >= 75) return 'yellowgreen'
    if (percentage >= 65) return 'yellow'
    if (percentage >= 50) return 'orange'
    return 'red'
}

const MAX_TEST_IGNORE_REGEX_LEN = 256
const NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*{]/

function compileTestIgnoreMatcher(pattern: string): (relPosixPath: string) => boolean {
    const literalMatch = REGEX_LITERAL_RE.exec(pattern)
    if (literalMatch !== null) {
        const body = literalMatch[1] ?? ''
        const flags = (literalMatch[2] ?? '').replace(/[gy]/g, '')
        if (body.length > MAX_TEST_IGNORE_REGEX_LEN || NESTED_QUANTIFIER_RE.test(body)) {
            return () => false
        }
        try {
            const re = new RegExp(body, flags)
            return (relPosixPath: string) => re.test(relPosixPath)
        } catch {
            return () => false
        }
    }
    return (relPosixPath: string) =>
        relPosixPath === pattern || relPosixPath.endsWith(`/${pattern}`)
}

export function countE2eSpecFiles(
    e2eDir: string,
    projects?: readonly { testIgnore?: readonly string[] | undefined }[]
): number {
    const rootStat = fs.lstatSync(e2eDir, { throwIfNoEntry: false })
    if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return 0

    const relPaths: string[] = []
    const stack: string[] = [e2eDir]
    while (stack.length > 0) {
        const current = stack.pop()
        if (current === undefined) continue
        const entries = fs.readdirSync(current, { withFileTypes: true })
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue
            const fullPath = path.join(current, entry.name)
            if (entry.isDirectory()) {
                stack.push(fullPath)
            } else if (entry.isFile() && SPEC_FILE_EXT_RE.test(entry.name)) {
                relPaths.push(path.relative(e2eDir, fullPath).replaceAll('\\', '/'))
            }
        }
    }

    if (projects === undefined || projects.length === 0) {
        return relPaths.length
    }

    const projectMatchers = projects.map((proj) =>
        (proj.testIgnore ?? []).map((pat) => compileTestIgnoreMatcher(pat))
    )
    return relPaths.filter((relPath) =>
        projectMatchers.some((matchers) => !matchers.some((fn) => fn(relPath)))
    ).length
}

function hasActivePlaywrightFilter(
    config:
        | {
              projects?: readonly { testIgnore?: readonly string[] | undefined }[] | undefined
              filteredProjects?: readonly unknown[] | undefined
              shard?: unknown
              grepInvert?: unknown
              grep?: unknown
          }
        | undefined
): boolean {
    if (config === undefined) return false
    if (config.shard != null || config.grepInvert != null) return true
    if (typeof config.grep === 'string' && config.grep.length > 0) return true
    if (
        typeof config.grep === 'object' &&
        config.grep !== null &&
        !Array.isArray(config.grep) &&
        Object.keys(config.grep).length > 0
    ) {
        return true
    }
    return (
        config.projects !== undefined &&
        config.filteredProjects !== undefined &&
        config.filteredProjects.length < config.projects.length
    )
}

// [INVARIANT] Block sharded, filtered, or incomplete Playwright runs from overwriting E2E badges unless --allow-partial is passed.
export function isPartialPlaywrightRun(
    pw: {
        suites?: readonly unknown[] | undefined
        config?:
            | {
                  projects?: readonly { testIgnore?: readonly string[] | undefined }[] | undefined
                  filteredProjects?: readonly unknown[] | undefined
                  shard?: unknown
                  grepInvert?: unknown
                  grep?: unknown
              }
            | undefined
    },
    rootDir: string,
    argv: readonly string[] = process.argv,
    totalSpecsOverride?: number
): boolean {
    if (argv.includes('--allow-partial')) return false
    if (pw.suites === undefined) return false
    if (hasActivePlaywrightFilter(pw.config)) return true
    const totalSpecs =
        totalSpecsOverride ??
        countE2eSpecFiles(path.join(rootDir, 'tests', 'e2e'), pw.config?.projects)
    return totalSpecs > 0 && pw.suites.length < totalSpecs
}

function readOptionalJsonFile(filePath: string): string | null {
    const lst = fs.lstatSync(filePath, { throwIfNoEntry: false, bigint: true })
    if (lst === undefined) return null
    if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error(`Refusing to read symlink or non-regular JSON file: ${filePath}`)
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    let fd: number
    try {
        fd = fs.openSync(filePath, flags)
    } catch (err: unknown) {
        const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
        if (code === 'ENOENT') return null
        throw err
    }
    try {
        const st = fs.fstatSync(fd, { bigint: true })
        if (!st.isFile() || st.dev !== lst.dev || st.ino !== lst.ino) {
            throw new Error(`Refusing to read symlink or non-regular JSON file: ${filePath}`)
        }
        if (st.size > BigInt(MAX_BADGE_JSON_BYTES)) {
            throw new Error(`Refusing to read oversized JSON file (${String(st.size)} bytes): ${filePath}`)
        }
        const buf = Buffer.alloc(Number(st.size) + 1)
        let offset = 0
        while (offset < buf.length) {
            const bytesRead = fs.readSync(fd, buf, offset, buf.length - offset, null)
            if (bytesRead === 0) break
            offset += bytesRead
        }
        if (offset > MAX_BADGE_JSON_BYTES) {
            throw new Error(`Refusing to read oversized JSON file (>${String(MAX_BADGE_JSON_BYTES)} bytes): ${filePath}`)
        }
        const raw = buf.subarray(0, offset).toString('utf-8')
        return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    } finally {
        fs.closeSync(fd)
    }
}

export function loadBadgeMetrics(
    defaultRootDir: string,
    options: LoadBadgeMetricsOptions = {}
): BadgeMetrics {
    const rootDir = options.rootDir ?? defaultRootDir
    const argv = options.argv ?? process.argv
    const env = options.env ?? process.env
    const coverageOnly = argv.includes('--coverage-only')
    const e2eOnly = argv.includes('--e2e-only')
    const includeCoverage = !e2eOnly || coverageOnly
    const includeE2e = !coverageOnly || e2eOnly

    const summaryPath = path.join(rootDir, '.test-output', 'coverage', 'coverage-summary.json')
    const playwrightPath = path.join(rootDir, '.test-output', 'playwright-results.json')

    let linesPct = 0
    let coverageColor = 'red'
    let hasCoverage = false
    if (includeCoverage) {
        const rawSummary = readOptionalJsonFile(summaryPath)
        if (rawSummary !== null) {
            const summary = CoverageSummarySchema.parse(JSON.parse(rawSummary))
            linesPct = summary.total.lines.pct
            coverageColor = getBadgeColor(linesPct)
            hasCoverage = true
            console.log(`Coverage summary: ${String(linesPct)}% (${coverageColor})`)
        } else {
            console.warn(`Coverage summary not found at ${summaryPath}`)
        }
    }

    let e2ePassing = 0
    let e2eSkipped = 0
    let hasE2e = false
    if (includeE2e) {
        const rawPw = readOptionalJsonFile(playwrightPath)
        if (rawPw !== null) {
            const pw = PlaywrightResultsSchema.parse(JSON.parse(rawPw))
            const totalSpecs =
                !argv.includes('--allow-partial') && pw.suites !== undefined
                    ? countE2eSpecFiles(path.join(rootDir, 'tests', 'e2e'), pw.config?.projects)
                    : 0
            if (isPartialPlaywrightRun(pw, rootDir, argv, totalSpecs)) {
                const executedSpecs = pw.suites?.length ?? 0
                console.warn(
                    `Skipping E2E badge update: partial Playwright run (${String(executedSpecs)}/${String(totalSpecs)} specs). Pass --allow-partial to override.`
                )
            } else {
                e2ePassing = pw.stats.expected
                e2eSkipped = pw.stats.skipped
                hasE2e = true
                console.log(
                    `Playwright E2E summary: ${String(e2ePassing)} passing, ${String(e2eSkipped)} skipped`
                )
            }
        } else {
            console.warn(`Playwright results not found at ${playwrightPath}`)
        }
    }

    if (!hasCoverage && !hasE2e && (Boolean(env['GITHUB_ACTIONS']) || argv.includes('--strict'))) {
        throw new Error(
            'Strict mode active: Failing because neither coverage nor E2E results were found.'
        )
    }

    return {
        linesPct,
        coverageColor,
        hasCoverage,
        e2ePassing,
        e2eSkipped,
        hasE2e,
        covRegex: COVERAGE_BADGE_RE,
        newCovBadge: `![Coverage](https://img.shields.io/badge/Coverage-${String(linesPct)}%25-${coverageColor}.svg)`,
        e2eRegex: E2E_BADGE_RE,
        newE2eBadge: `![E2E](https://img.shields.io/badge/E2E-${String(e2ePassing)}%20passing%20%C2%B7%20${String(e2eSkipped)}%20skipped-blue.svg)`,
    }
}
