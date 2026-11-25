import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import {
    autoCommitDirtyBadgeFiles,
    buildCommitInvocation,
    type CommitInvocation,
    type ExecRunner,
} from './update-badges-commit.js'

export { buildCommitInvocation, type CommitInvocation, type ExecRunner }

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..')

const TARGET_DOC_FILES = ['README.md', 'DOCKER_README.md'] as const
const LICENSE_ANCHOR_RE = /(\[!\[License: MIT\]\([^)]+\)\]\([^)]+\))/
const SPEC_FILE_EXT_RE = /\.(spec|test)\.(?:[cm]?[jt]sx?)$/i
const COVERAGE_BADGE_RE =
    /!\[Coverage\]\(https:\/\/img\.shields\.io\/badge\/Coverage-[0-9.]+[^)]*\.svg\)/g
const E2E_BADGE_RE = /!\[E2E\]\(https:\/\/img\.shields\.io\/badge\/E2E-[^)]+\)/g
const CRLF_RE = /\r\n/g
const MAX_BADGE_JSON_BYTES = 5 * 1024 * 1024

export type ParsedBadgeArgs =
    | {
          ok: true
          strict: boolean
          noCommit: boolean
          coverageOnly: boolean
          e2eOnly: boolean
          allowPartial: boolean
      }
    | { ok: false; error: string }

export interface BadgeApplyOptions {
    coverageBadge?: string | undefined
    e2eBadge?: string | undefined
}

export interface BadgeApplyResult {
    content: string
    changed: boolean
    missingCoverageAnchor: boolean
}

export interface UpdateBadgesOptions {
    rootDir?: string | undefined
    argv?: readonly string[] | undefined
    env?: NodeJS.ProcessEnv | undefined
    execFn?: ExecRunner | undefined
}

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
            pct: z.number().finite().min(0).max(100),
        }),
    }),
})

const PlaywrightResultsSchema = z.object({
    suites: z.array(z.unknown()).optional(),
    stats: z.object({
        expected: z.number().int().nonnegative().optional().default(0),
        skipped: z.number().int().nonnegative().optional().default(0),
    }),
})

export function parseCliArgs(argv: readonly string[]): ParsedBadgeArgs {
    let strict = false
    let noCommit = false
    let coverageOnly = false
    let e2eOnly = false
    let allowPartial = false

    for (const arg of argv) {
        if (arg.trim() === '') {
            return {
                ok: false,
                error: 'Blank argument is not allowed. Supported flags: "--strict", "--no-commit", "--coverage-only", "--e2e-only", "--allow-partial".',
            }
        }
        if (arg === '--strict') {
            strict = true
        } else if (arg === '--no-commit') {
            noCommit = true
        } else if (arg === '--coverage-only') {
            coverageOnly = true
        } else if (arg === '--e2e-only') {
            e2eOnly = true
        } else if (arg === '--allow-partial') {
            allowPartial = true
        } else {
            return {
                ok: false,
                error: `Unknown argument "${arg}". Supported flags: "--strict", "--no-commit", "--coverage-only", "--e2e-only", "--allow-partial".`,
            }
        }
    }

    return { ok: true, strict, noCommit, coverageOnly, e2eOnly, allowPartial }
}

export function getBadgeColor(percentage: number): string {
    if (percentage >= 95) return 'brightgreen'
    if (percentage >= 85) return 'green'
    if (percentage >= 75) return 'yellowgreen'
    if (percentage >= 65) return 'yellow'
    if (percentage >= 50) return 'orange'
    return 'red'
}

function replaceAllRegexSinglePass(
    content: string,
    re: RegExp,
    replacement: string
): { content: string; matched: boolean; changed: boolean } {
    re.lastIndex = 0
    let matched = false
    let out = ''
    let lastPos = 0
    let match = re.exec(content)
    while (match !== null) {
        matched = true
        if (match[0] !== replacement) {
            out += content.slice(lastPos, match.index) + replacement
            lastPos = match.index + match[0].length
        }
        if (match[0].length === 0) re.lastIndex += 1
        match = re.exec(content)
    }
    if (lastPos === 0) return { content, matched, changed: false }
    return { content: out + content.slice(lastPos), matched, changed: true }
}

function insertAfterIndex(content: string, insertAt: number, badge: string): string {
    return `${content.slice(0, insertAt)} ${badge}${content.slice(insertAt)}`
}

function applySingleBadge(
    content: string,
    re: RegExp,
    badge: string,
    afterBadge?: string
): { content: string; missingAnchor: boolean } {
    const existing = replaceAllRegexSinglePass(content, re, badge)
    if (existing.matched) return { content: existing.content, missingAnchor: false }
    if (afterBadge !== undefined && afterBadge.length > 0) {
        const idx = content.indexOf(afterBadge)
        if (idx !== -1) {
            return {
                content: insertAfterIndex(content, idx + afterBadge.length, badge),
                missingAnchor: false,
            }
        }
    }
    const anchorMatch = LICENSE_ANCHOR_RE.exec(content)
    if (anchorMatch !== null) {
        return {
            content: insertAfterIndex(content, anchorMatch.index + anchorMatch[0].length, badge),
            missingAnchor: false,
        }
    }
    return { content, missingAnchor: true }
}

export function applyBadgesToContent(
    rawContent: string,
    options: BadgeApplyOptions
): BadgeApplyResult {
    const originalNormalized = rawContent.includes('\r') ? rawContent.replace(CRLF_RE, '\n') : rawContent
    let updated = originalNormalized
    let missingCoverageAnchor = false

    if (options.coverageBadge) {
        const covRes = applySingleBadge(updated, COVERAGE_BADGE_RE, options.coverageBadge)
        updated = covRes.content
        missingCoverageAnchor = covRes.missingAnchor
    }

    if (options.e2eBadge) {
        updated = applySingleBadge(updated, E2E_BADGE_RE, options.e2eBadge, options.coverageBadge).content
    }

    return {
        content: updated,
        changed: updated !== originalNormalized,
        missingCoverageAnchor,
    }
}

export function countE2eSpecFiles(e2eDir: string): number {
    const rootStat = fs.lstatSync(e2eDir, { throwIfNoEntry: false })
    if (rootStat === undefined || !rootStat.isDirectory()) return 0
    let count = 0
    const stack: string[] = [e2eDir]
    while (stack.length > 0) {
        const current = stack.pop()
        if (current === undefined) continue
        const entries = fs.readdirSync(current, { withFileTypes: true })
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue
            if (entry.isDirectory()) {
                stack.push(path.join(current, entry.name))
            } else if (entry.isFile() && SPEC_FILE_EXT_RE.test(entry.name)) {
                count += 1
            }
        }
    }
    return count
}

export function isPartialPlaywrightRun(
    pw: { suites?: readonly unknown[] | undefined },
    rootDir: string,
    argv: readonly string[] = process.argv,
    totalSpecsOverride?: number
): boolean {
    if (argv.includes('--allow-partial')) return false
    if (pw.suites === undefined) return false
    const totalSpecs = totalSpecsOverride ?? countE2eSpecFiles(path.join(rootDir, 'tests', 'e2e'))
    return totalSpecs > 0 && pw.suites.length < totalSpecs
}

function readOptionalJsonFile(filePath: string): string | null {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (st === undefined) return null
    if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Refusing to read symlink or non-regular JSON file: ${filePath}`)
    }
    if (st.size > MAX_BADGE_JSON_BYTES) {
        throw new Error(`Refusing to read oversized JSON file (${String(st.size)} bytes): ${filePath}`)
    }
    try {
        const raw = fs.readFileSync(filePath, 'utf-8')
        return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    } catch (err: unknown) {
        const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
        if (code === 'ENOENT') return null
        throw err
    }
}

export function loadBadgeMetrics(options: LoadBadgeMetricsOptions = {}): BadgeMetrics {
    const rootDir = options.rootDir ?? DEFAULT_ROOT_DIR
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
                    ? countE2eSpecFiles(path.join(rootDir, 'tests', 'e2e'))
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

export function updateBadgeTargetFile(
    file: string,
    metrics: BadgeMetrics,
    rootDir: string = DEFAULT_ROOT_DIR,
    strictOverride?: boolean
): boolean {
    const filePath = path.join(rootDir, file)
    const fileStat = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (fileStat === undefined) {
        console.warn(`Skipped updating ${file}: File not found.`)
        return false
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        console.error(`Failed updating ${file}: target is a symlink or non-regular file.`)
        process.exitCode = 1
        return false
    }
    if (!metrics.hasCoverage && !metrics.hasE2e) {
        console.log(`Badges in ${file} are already up-to-date.`)
        return false
    }
    const isStrict = strictOverride ?? (Boolean(process.env['GITHUB_ACTIONS']) || process.argv.includes('--strict'))
    try {
        const rawContent = fs.readFileSync(filePath, 'utf-8')
        const applied = applyBadgesToContent(rawContent, {
            coverageBadge: metrics.hasCoverage ? metrics.newCovBadge : undefined,
            e2eBadge: metrics.hasE2e ? metrics.newE2eBadge : undefined,
        })
        if (applied.missingCoverageAnchor) {
            console.warn(`Could not find anchor to insert coverage badge in ${file}`)
            if (isStrict) {
                console.error(
                    `Strict mode active: could not find anchor to insert coverage badge in ${file}.`
                )
                process.exitCode = 1
                return false
            }
        }
        if (!applied.changed) {
            console.log(`Badges in ${file} are already up-to-date.`)
            return false
        }
        fs.writeFileSync(filePath, applied.content, 'utf-8')
        console.log(`Updated badges in ${file}`)
        return true
    } catch (err: unknown) {
        const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined
        if (code === 'ENOENT') {
            console.warn(`Skipped updating ${file}: File not found.`)
        } else {
            console.error(
                `Failed updating ${file}: ${err instanceof Error ? err.message : String(err)}`
            )
            process.exitCode = 1
        }
        return false
    }
}

export function updateBadges(options: UpdateBadgesOptions = {}): number {
    const rootDir = options.rootDir ?? DEFAULT_ROOT_DIR
    const argv = options.argv ?? process.argv.slice(2)
    const env = options.env ?? process.env
    const parsed = parseCliArgs(argv)
    if (!parsed.ok) {
        console.error(`❌ ${parsed.error}`)
        process.exitCode = 1
        return 1
    }

    const isStrict = Boolean(env['GITHUB_ACTIONS']) || parsed.strict
    let metrics: BadgeMetrics
    try {
        metrics = loadBadgeMetrics({ rootDir, argv, env })
    } catch (err: unknown) {
        console.error(err instanceof Error ? err.message : String(err))
        process.exitCode = 1
        return 1
    }

    const updatedFiles = TARGET_DOC_FILES.filter((file) =>
        updateBadgeTargetFile(file, metrics, rootDir, isStrict)
    )
    if (process.exitCode !== undefined && process.exitCode !== 0) return 1

    if (!parsed.noCommit) {
        const committed = autoCommitDirtyBadgeFiles(
            TARGET_DOC_FILES,
            updatedFiles,
            rootDir,
            env,
            options.execFn
        )
        if (!committed) {
            process.exitCode = 1
            return 1
        }
    }
    return 0
}

function isMainModule(): boolean {
    const entry = process.argv[1]
    if (entry === undefined || entry.length === 0) return false
    const norm = (p: string): string =>
        process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)
    return norm(entry) === norm(__filename)
}

if (isMainModule()) {
    process.exitCode = updateBadges()
}
