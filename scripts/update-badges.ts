import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
    autoCommitDirtyBadgeFiles,
    buildCommitInvocation,
    type CommitInvocation,
    type ExecRunner,
} from './update-badges-commit.js'
import {
    COVERAGE_BADGE_RE,
    countE2eSpecFiles,
    E2E_BADGE_RE,
    getBadgeColor,
    isPartialPlaywrightRun,
    loadBadgeMetrics as loadBadgeMetricsFromRoot,
    type BadgeMetrics,
    type LoadBadgeMetricsOptions,
} from './update-badges-metrics.js'

export {
    buildCommitInvocation,
    countE2eSpecFiles,
    getBadgeColor,
    isPartialPlaywrightRun,
    type BadgeMetrics,
    type CommitInvocation,
    type ExecRunner,
    type LoadBadgeMetricsOptions,
}

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..')

const TARGET_DOC_FILES = ['README.md', 'DOCKER_README.md'] as const
const LICENSE_ANCHOR_RE = /(\[!\[License: MIT\]\([^)]+\)\]\([^)]+\))/
const CRLF_RE = /\r\n/g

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
    missingE2eAnchor: boolean
}

export interface UpdateBadgesOptions {
    rootDir?: string | undefined
    argv?: readonly string[] | undefined
    env?: NodeJS.ProcessEnv | undefined
    execFn?: ExecRunner | undefined
}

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
        if (arg === '--strict') strict = true
        else if (arg === '--no-commit') noCommit = true
        else if (arg === '--coverage-only') coverageOnly = true
        else if (arg === '--e2e-only') e2eOnly = true
        else if (arg === '--allow-partial') allowPartial = true
        else {
            return {
                ok: false,
                error: `Unknown argument "${sanitizeCliToken(arg)}". Supported flags: "--strict", "--no-commit", "--coverage-only", "--e2e-only", "--allow-partial".`,
            }
        }
    }

    return { ok: true, strict, noCommit, coverageOnly, e2eOnly, allowPartial }
}

function sanitizeCliToken(raw: string): string {
    // eslint-disable-next-line no-control-regex -- strip ANSI/C0/C1/line-separator control chars from CLI diagnostics
    return raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '').slice(0, 128)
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
    let missingE2eAnchor = false

    if (options.coverageBadge) {
        const covRes = applySingleBadge(updated, COVERAGE_BADGE_RE, options.coverageBadge)
        updated = covRes.content
        missingCoverageAnchor = covRes.missingAnchor
    }

    if (options.e2eBadge) {
        const e2eRes = applySingleBadge(updated, E2E_BADGE_RE, options.e2eBadge, options.coverageBadge)
        updated = e2eRes.content
        missingE2eAnchor = e2eRes.missingAnchor
    }

    return {
        content: updated,
        changed: updated !== originalNormalized,
        missingCoverageAnchor,
        missingE2eAnchor,
    }
}

export function loadBadgeMetrics(options: LoadBadgeMetricsOptions = {}): BadgeMetrics {
    return loadBadgeMetricsFromRoot(DEFAULT_ROOT_DIR, options)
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
    const isStrict =
        strictOverride ?? (Boolean(process.env['GITHUB_ACTIONS']) || process.argv.includes('--strict'))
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
        if (applied.missingE2eAnchor) {
            console.warn(`Could not find anchor to insert E2E badge in ${file}`)
            if (isStrict) {
                console.error(
                    `Strict mode active: could not find anchor to insert E2E badge in ${file}.`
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

    // [SIDE-EFFECT] updateBadgeTargetFile signals hard failures (symlink/strict-anchor/I/O errors) via process.exitCode = 1 rather than its boolean return value (which only reports whether the file changed).
    const prevExitCode = process.exitCode
    process.exitCode = 0
    const updatedFiles = TARGET_DOC_FILES.filter((file) =>
        updateBadgeTargetFile(file, metrics, rootDir, isStrict)
    )
    const targetUpdateFailed = process.exitCode !== 0
    if (targetUpdateFailed) return 1
    process.exitCode = prevExitCode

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
