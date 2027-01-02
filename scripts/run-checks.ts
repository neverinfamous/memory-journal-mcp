import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
    closeSync,
    constants as fsConstants,
    type Dirent,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type CheckTarget = 'lint' | 'typecheck' | undefined

export type ParsedCliArgs =
    | { ok: true; target: CheckTarget; noCache: boolean }
    | { ok: false; error: string }

export interface HealthStatus {
    lintOk: boolean
    typecheckOk: boolean
    codeMapOk?: boolean
    unassignedOk?: boolean
}

export interface FileLengthResult {
    ok: boolean
    scanned: number
    warnings: { path: string; lines: number }[]
    violations: { path: string; lines: number }[]
}

export const IGNORE_DIR_REGEX =
    /(?:^|[/\\])(\.git|vendor|third_party|node_modules|dist|coverage|build|\.next|out|\.wrangler|\.turbo|\.output|\.svelte-kit|\.test-output)(?:[/\\]|$)/

const SKIP_DIRS = new Set([
    '.git',
    'vendor',
    'third_party',
    'node_modules',
    'dist',
    'coverage',
    'build',
    '.next',
    'out',
    '.wrangler',
    '.turbo',
    '.output',
    '.svelte-kit',
    '.test-output',
])

const WALK_TARGETS: readonly { dir: string; includeMarkdown: boolean; isSrc: boolean }[] = [
    { dir: 'src', includeMarkdown: false, isSrc: true },
    { dir: 'scripts', includeMarkdown: false, isSrc: false },
    { dir: join('test-server', 'scripts'), includeMarkdown: false, isSrc: false },
    { dir: 'tests', includeMarkdown: false, isSrc: false },
    { dir: join('skills', 'memory-journal-mcp'), includeMarkdown: true, isSrc: false },
    { dir: join('skills', 'opentelemetry'), includeMarkdown: true, isSrc: false },
]

const CODE_EXT_RE = /\.(ts|tsx|js|mjs|cjs)$/
const MD_EXT_RE = /\.md$/
const EXCLUDED_TEST_RE = /\.(test|spec|bench)\./
const DTS_EXT_RE = /\.d\.ts$/
const LINTABLE_SKILL_RE = /\.(?:ts|mjs)$/
const PATH_STARTS_WITH_RE =
    /(?:realpathSync|path\.resolve)\([^)]*\)(?:(?!path\.relative)[\s\S]){0,120}\.startsWith\((?!['"]\.\.['"])/
const BUF_STARTS_WITH = Buffer.from('.startsWith(')
const BUF_REALPATH = Buffer.from('realpathSync')
const BUF_PATH_RESOLVE = Buffer.from('path.resolve')
const MAX_SOURCE_SCAN_BYTES = 4 * 1024 * 1024
const MAX_HEALTH_STATUS_BYTES = 64 * 1024

function readRegularBufferNoFollow(filePath: string, maxBytes: number): Buffer | null {
    const preStat = lstatSync(filePath, { throwIfNoEntry: false, bigint: true })
    if (preStat === undefined) return null
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
        throw new Error(`Refusing symlink or non-regular file: ${filePath}`)
    }
    const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
    const fd = openSync(filePath, fsConstants.O_RDONLY | noFollow)
    try {
        const openedStat = fstatSync(fd, { bigint: true })
        if (
            !openedStat.isFile() ||
            openedStat.dev !== preStat.dev ||
            openedStat.ino !== preStat.ino
        ) {
            throw new Error(`File changed during open: ${filePath}`)
        }
        if (openedStat.size > BigInt(maxBytes)) {
            throw new Error(`File exceeds ${String(maxBytes)}-byte safety cap: ${filePath}`)
        }
        const sizeNum = Number(openedStat.size)
        const buf = Buffer.allocUnsafe(sizeNum)
        let offset = 0
        while (offset < sizeNum) {
            const read = readSync(fd, buf, offset, sizeNum - offset, offset)
            if (read === 0) break
            offset += read
        }
        return buf.subarray(0, offset)
    } finally {
        closeSync(fd)
    }
}

function writeHealthStatusAtomically(filePath: string, content: string): void {
    const dirPath = dirname(filePath)
    const dirStat = lstatSync(dirPath, { throwIfNoEntry: false })
    if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new Error(`Refusing symlink or non-directory parent: ${dirPath}`)
    }
    const targetStat = lstatSync(filePath, { throwIfNoEntry: false })
    if (targetStat !== undefined && (targetStat.isSymbolicLink() || !targetStat.isFile())) {
        throw new Error(`Refusing symlink or non-regular health status file: ${filePath}`)
    }
    const tmpPath = `${filePath}.tmp.${String(process.pid)}.${randomBytes(6).toString('hex')}`
    const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
    const fd = openSync(
        tmpPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
        0o600
    )
    try {
        try {
            writeFileSync(fd, content, 'utf-8')
        } finally {
            closeSync(fd)
        }
        renameSync(tmpPath, filePath)
    } catch (err: unknown) {
        try {
            unlinkSync(tmpPath)
        } catch {
            // Best-effort temp cleanup before rethrowing original error.
        }
        throw err
    }
}

function sanitizeCliToken(raw: string): string {
    // eslint-disable-next-line no-control-regex -- strip ANSI/C0/C1/line-separator control chars from CLI diagnostics
    return raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '').slice(0, 128)
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
    let target: CheckTarget
    let noCache = false

    for (const arg of argv) {
        if (arg.trim() === '') {
            return {
                ok: false,
                error: 'Blank argument is not allowed. Expected "lint", "typecheck", or "--no-cache".',
            }
        }
        if (arg === '--no-cache') {
            noCache = true
            continue
        }
        if (arg.startsWith('-')) {
            return { ok: false, error: `Unknown flag: ${sanitizeCliToken(arg)}` }
        }
        if (arg !== 'lint' && arg !== 'typecheck') {
            return {
                ok: false,
                error: `Unknown check target "${sanitizeCliToken(arg)}". Expected "lint" or "typecheck".`,
            }
        }
        if (target !== undefined) {
            return { ok: false, error: `Duplicate check target "${sanitizeCliToken(arg)}".` }
        }
        target = arg
    }

    if (noCache && target === 'typecheck') {
        return { ok: false, error: '--no-cache is only supported for "lint" or full runs.' }
    }

    return { ok: true, target, noCache }
}

function isEnoent(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function runNodeBin(binSegments: readonly string[], args: readonly string[]): boolean {
    const binPath = resolve(process.cwd(), ...binSegments)
    const result = spawnSync(process.execPath, [binPath, ...args], {
        stdio: 'inherit',
        shell: false,
        windowsHide: true,
    })
    if (result.error) {
        console.error(`Failed to execute ${binPath}: ${result.error.message}`)
        return false
    }
    return result.status === 0
}

export function countBufferLines(buf: Buffer): number {
    if (buf.length === 0) return 0
    let newlines = 0
    let pos = buf.indexOf(0x0a, 0)
    while (pos !== -1) {
        newlines++
        pos = buf.indexOf(0x0a, pos + 1)
    }
    return buf[buf.length - 1] === 0x0a ? newlines : newlines + 1
}

function isAuditedFile(name: string, includeMarkdown: boolean): boolean {
    const isCode = CODE_EXT_RE.test(name)
    const isSkillDoc = includeMarkdown && MD_EXT_RE.test(name)
    if (!isCode && !isSkillDoc) return false
    return !EXCLUDED_TEST_RE.test(name) && !DTS_EXT_RE.test(name)
}

// [INTENT] Enforce the 500-line source limit on non-test code/skill Markdown and emit a src/-only .startsWith() path-boundary advisory.
export function checkFileLengths(rootDir = process.cwd()): FileLengthResult {
    const warnings: { path: string; lines: number }[] = []
    const violations: { path: string; lines: number }[] = []
    let scanned = 0

    const walk = (dir: string, includeMarkdown: boolean, isSrcDir: boolean): void => {
        const dirStat = lstatSync(dir, { throwIfNoEntry: false })
        if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return
        let entries: Dirent[]
        try {
            entries = readdirSync(dir, { withFileTypes: true })
        } catch (error: unknown) {
            if (isEnoent(error)) return
            throw error
        }

        for (const entry of entries) {
            if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue
            const fullPath = join(dir, entry.name)
            if (entry.isDirectory()) {
                walk(fullPath, includeMarkdown, isSrcDir)
                continue
            }
            if (!entry.isFile() || !isAuditedFile(entry.name, includeMarkdown)) continue

            scanned++
            const buf = readRegularBufferNoFollow(fullPath, MAX_SOURCE_SCAN_BYTES)
            if (buf === null) continue
            const lines = countBufferLines(buf)
            if (lines > 500) {
                violations.push({ path: fullPath, lines })
            } else if (lines >= 451) {
                warnings.push({ path: fullPath, lines })
            }
            if (
                isSrcDir &&
                buf.includes(BUF_STARTS_WITH) &&
                (buf.includes(BUF_REALPATH) || buf.includes(BUF_PATH_RESOLVE)) &&
                PATH_STARTS_WITH_RE.test(buf.toString('utf-8'))
            ) {
                console.warn(
                    `⚠️  Path boundary warning: prefer path.relative() over .startsWith() after path.resolve/realpathSync in ${fullPath}`
                )
            }
        }
    }

    for (const { dir, includeMarkdown, isSrc } of WALK_TARGETS) {
        walk(join(rootDir, dir), includeMarkdown, isSrc)
    }

    if (warnings.length > 0) {
        console.log(
            `ℹ️  Advisory: ${String(warnings.length)} file(s) approaching 500-line ceiling (451–500 lines).`
        )
    }

    for (const v of [...violations].sort((a, b) => b.lines - a.lines)) {
        console.error(`❌ File exceeds 500-line ceiling (${String(v.lines)} lines): ${v.path}`)
    }

    return { ok: violations.length === 0, scanned, warnings, violations }
}

function hasLintableSkillFiles(dir = 'skills'): boolean {
    let entries: Dirent[]
    try {
        entries = readdirSync(dir, { withFileTypes: true })
    } catch (error: unknown) {
        if (isEnoent(error)) return false
        throw error
    }
    for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue
        const fullPath = join(dir, entry.name)
        if (entry.isDirectory()) {
            if (hasLintableSkillFiles(fullPath)) return true
        } else if (
            entry.isFile() &&
            LINTABLE_SKILL_RE.test(entry.name) &&
            !DTS_EXT_RE.test(entry.name)
        ) {
            return true
        }
    }
    return false
}

// [BOUNDARY] ENOENT defaults all gates to true (partial-run support); read/parse/schema errors fail closed to false; optional codeMapOk/unassignedOk default to true only when omitted.
export function loadHealthStatus(filePath: string): HealthStatus {
    const defaults: HealthStatus = { lintOk: true, typecheckOk: true, codeMapOk: true, unassignedOk: true }
    const failClosed: HealthStatus = { lintOk: false, typecheckOk: false, codeMapOk: false, unassignedOk: false }
    let rawBuf: Buffer | null
    try {
        rawBuf = readRegularBufferNoFollow(filePath, MAX_HEALTH_STATUS_BYTES)
    } catch (error: unknown) {
        if (isEnoent(error)) return defaults
        const msg = error instanceof Error ? error.message : String(error)
        console.warn(`⚠️  Failed to read ${filePath}: ${msg}`)
        return failClosed
    }
    if (rawBuf === null) return defaults

    try {
        const parsed: unknown = JSON.parse(rawBuf.toString('utf-8'))
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            console.warn(`⚠️  Ignoring non-object health status in ${filePath}`)
            return failClosed
        }
        const readGateBool = (
            key: 'lintOk' | 'typecheckOk' | 'codeMapOk' | 'unassignedOk',
            required: boolean
        ): boolean => {
            const desc = Object.getOwnPropertyDescriptor(parsed, key)
            if (desc === undefined) {
                if (required) {
                    console.warn(`⚠️  Missing required "${key}" in ${filePath}; failing closed`)
                    return false
                }
                return true
            }
            if (typeof desc.value !== 'boolean') {
                console.warn(`⚠️  Non-boolean "${key}" in ${filePath}; failing closed`)
                return false
            }
            return desc.value
        }
        return {
            lintOk: readGateBool('lintOk', true),
            typecheckOk: readGateBool('typecheckOk', true),
            codeMapOk: readGateBool('codeMapOk', false),
            unassignedOk: readGateBool('unassignedOk', false),
        }
    } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error)
        console.warn(`⚠️  Failed to parse ${filePath}: ${msg}`)
        return failClosed
    }
}

function runFullSuiteFollowupChecks(): { codeMapOk: boolean; unassignedOk: boolean } {
    console.log('Running code-map generation...')
    const codeMapOk = runNodeBin(['scripts', 'update-code-map.ts'], [])
    console.log('Running workspace isolation check...')
    const unassignedOk = runNodeBin(
        ['node_modules', 'tsx', 'dist', 'cli.mjs'],
        ['scripts/check-unassigned-entries.ts']
    )
    return { codeMapOk, unassignedOk }
}

function runLintGate(noCache: boolean): boolean {
    console.log('Running lint...')
    const lintDirs = [
        'src/',
        'tests/',
        'scripts/',
        'test-server/scripts/',
        ...(hasLintableSkillFiles() ? ['skills/'] : []),
    ]
    const eslintArgs = noCache
        ? ['--concurrency', 'auto', '--no-cache', ...lintDirs]
        : ['--concurrency', 'auto', '--cache', '--cache-location', 'node_modules/.cache/eslintcache', ...lintDirs]
    const passed = runNodeBin(['node_modules', 'eslint', 'bin', 'eslint.js'], eslintArgs)
    console.log('Checking file lengths (<= 500 lines)...')
    const lengthResult = checkFileLengths()
    return passed && lengthResult.ok
}

function runTypecheckGate(): boolean {
    console.log('Running typecheck...')
    return (
        runNodeBin(['node_modules', '@typescript', 'native-preview', 'lib', 'tsgo.js'], ['--noEmit']) &&
        runNodeBin(['node_modules', '@typescript', 'native-preview', 'lib', 'tsgo.js'], ['-p', 'tsconfig.scripts.json', '--noEmit']) &&
        runNodeBin(['node_modules', '@typescript', 'native-preview', 'lib', 'tsgo.js'], ['-p', 'tsconfig.bench.json', '--noEmit'])
    )
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
    const parsed = parseCliArgs(argv)
    if (!parsed.ok) {
        console.error(`❌ ${parsed.error}`)
        return 1
    }

    const testOutputDir = join(process.cwd(), '.test-output')
    const healthStatusFile = join(testOutputDir, 'health-status.json')
    const existing = loadHealthStatus(healthStatusFile)
    let lintOk = existing.lintOk
    let typecheckOk = existing.typecheckOk
    let codeMapOk = existing.codeMapOk ?? true
    let unassignedOk = existing.unassignedOk ?? true
    let success = true

    mkdirSync(testOutputDir, { recursive: true })

    if (!parsed.target || parsed.target === 'lint') {
        lintOk = runLintGate(parsed.noCache)
        if (!lintOk) success = false
    }

    if (!parsed.target || parsed.target === 'typecheck') {
        typecheckOk = runTypecheckGate()
        if (!typecheckOk) success = false
    }

    if (!parsed.target) {
        const followup = runFullSuiteFollowupChecks()
        codeMapOk = followup.codeMapOk
        unassignedOk = followup.unassignedOk
        if (!codeMapOk || !unassignedOk) success = false
    }

    // [INVARIANT] `ok` reflects every tracked gate, so a partial run cannot mask a previously failed gate.
    const overallOk = success && lintOk && typecheckOk && codeMapOk && unassignedOk
    console.log(success ? 'Checks passed!' : 'Checks failed!')
    writeHealthStatusAtomically(
        healthStatusFile,
        JSON.stringify(
            { ok: overallOk, lintOk, typecheckOk, codeMapOk, unassignedOk, timestamp: Date.now() },
            null,
            2
        )
    )

    return success ? 0 : 1
}

const normPath = (p: string): string =>
    process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p)
const isEntrypoint =
    process.argv[1] !== undefined &&
    normPath(process.argv[1]) === normPath(fileURLToPath(import.meta.url))

if (isEntrypoint) {
    process.exitCode = main()
}
