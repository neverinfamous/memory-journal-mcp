/**
 * Repo Map — Bounded Filesystem Scanner & Code-Map Detector
 *
 * [BOUNDARY] Strictly enforces realpath containment, non-symlink traversal,
 * secret-filename exclusion, and entry caps before returning any metadata.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

import {
    CODE_MAP_CANDIDATES,
    MAX_WALK_ENTRIES,
    type CodeMapSummary,
    type RepoMapNode,
} from './types.js'

export const NAME_COLLATOR = new Intl.Collator('en')

export const IGNORED_DIR_NAMES = new Set([
    '.git',
    'node_modules',
    'dist',
    'build',
    'coverage',
    '.next',
    '.nuxt',
    '.turbo',
    '.cache',
    '.svelte-kit',
    '.output',
    '.vite',
    'playwright-report',
    'test-results',
    '.test-output',
    '.wrangler',
    'logs',
    'tmp',
    'snapshots',
    'backups',
    '__pycache__',
    '.venv',
    'venv',
    'target',
    'vendor',
    '.idea',
    '.vscode',
    'out',
    '.ssh',
    '.aws',
    '.gnupg',
    '.kube',
    '.docker',
    '.azure',
    '.terraform',
])

const SECRET_EXACT_NAMES = new Set([
    '.env',
    'secrets.env',
    '.dev.vars',
    'mcp_config.json',
    'memory-journal.config.json',
    'credentials.json',
    '.npmrc',
    '.netrc',
    '.pypirc',
    '.git-credentials',
    '.pgpass',
    'terraform.tfstate',
    'terraform.tfstate.backup',
    'id_rsa',
    'id_ed25519',
    'id_ecdsa',
    'id_dsa',
])

const SAFE_ENV_TEMPLATE_RE = /^\.(?:env|dev\.vars)\.(?:example|sample|template)$/i
const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|tfvars)$/i
const SECRET_KEY_PREFIX_RE = /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)\./i
const CONTROL_CHAR_RE = /\p{Cc}/u
const WIN_DRIVE_RE = /^[A-Za-z]:/
const CODE_MAP_UPDATED_RE = /Last updated:\s*([^\r\n]+)/i
const CODE_MAP_H2_RE = /^##\s+(.+)$/gm

export function isSecretFileName(fileName: string): boolean {
    const lower = fileName.toLowerCase()
    if (SAFE_ENV_TEMPLATE_RE.test(lower)) return false
    if (SECRET_EXACT_NAMES.has(lower)) return true
    if (lower.startsWith('.env.') || lower.startsWith('.dev.vars.')) return true
    if (lower.endsWith('.secrets.env')) return true
    if (SECRET_EXT_RE.test(lower)) return true
    if (SECRET_KEY_PREFIX_RE.test(lower)) return true
    return false
}

export function isIgnoredRelPath(relPosix: string): boolean {
    const lower = relPosix.toLowerCase()
    return lower === '.agents/scratch' || lower.endsWith('/.agents/scratch')
}

export function isPathContained(canonicalRoot: string, candidatePath: string): boolean {
    const rootCmp = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot
    const candCmp = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath
    if (candCmp === rootCmp) return true
    const prefix = rootCmp.endsWith(path.sep) ? rootCmp : `${rootCmp}${path.sep}`
    return candCmp.startsWith(prefix)
}

export function hasRestrictedSegments(segments: readonly string[]): boolean {
    let accPrefix = ''
    for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..') return true
        accPrefix = accPrefix === '' ? seg : `${accPrefix}/${seg}`
        if (IGNORED_DIR_NAMES.has(seg.toLowerCase()) || isIgnoredRelPath(accPrefix)) {
            return true
        }
    }
    return false
}

export function resolveSafeSubpath(
    canonicalRoot: string,
    rawSubpath: string | undefined
): { ok: true; targetDir: string; relPosix: string } | { ok: false; error: string } {
    if (rawSubpath === undefined || rawSubpath === '') {
        return { ok: true, targetDir: canonicalRoot, relPosix: '' }
    }
    const trimmed = rawSubpath.trim()
    if (trimmed === '' || trimmed === '.' || trimmed === './') {
        return { ok: true, targetDir: canonicalRoot, relPosix: '' }
    }
    if (
        CONTROL_CHAR_RE.test(trimmed) ||
        trimmed.startsWith('/') ||
        trimmed.startsWith('\\') ||
        WIN_DRIVE_RE.test(trimmed) ||
        trimmed.includes(':')
    ) {
        return { ok: false, error: 'Invalid path parameter: must be a relative repository subpath.' }
    }
    const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/g, '')
    const segments = normalized.split('/')
    for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..') {
            return { ok: false, error: 'Invalid path parameter: traversal or empty path segment rejected.' }
        }
    }
    if (hasRestrictedSegments(segments)) {
        return { ok: false, error: 'Requested subpath targets an ignored or restricted directory.' }
    }
    const candidate = path.resolve(canonicalRoot, ...segments)
    try {
        // Walk each prefix segment with lstatSync so intra-repo symlinks cannot bridge into ignored dirs.
        let currentPath = canonicalRoot
        for (const seg of segments) {
            currentPath = path.join(currentPath, seg)
            const segStat = fs.lstatSync(currentPath)
            if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
                return { ok: false, error: 'Requested subpath is not a regular directory.' }
            }
        }
        const realCandidate = fs.realpathSync.native(candidate)
        if (!isPathContained(canonicalRoot, realCandidate)) {
            return { ok: false, error: 'Requested subpath escapes repository root.' }
        }
        const resolvedRel = path.relative(canonicalRoot, realCandidate).replace(/\\/g, '/')
        if (resolvedRel !== '' && hasRestrictedSegments(resolvedRel.split('/'))) {
            return { ok: false, error: 'Requested subpath targets an ignored or restricted directory.' }
        }
        return { ok: true, targetDir: realCandidate, relPosix: resolvedRel !== '' ? resolvedRel : segments.join('/') }
    } catch {
        return { ok: false, error: `Requested subpath '${normalized}' does not exist.` }
    }
}

/**
 * Safely read at most `maxBytes` from a non-symlink regular file contained within `canonicalRoot`.
 */
export function readSmallRegularFileSync(
    canonicalRoot: string,
    filePath: string,
    maxBytes: number
): string | null {
    try {
        const lstat = fs.lstatSync(filePath)
        if (lstat.isSymbolicLink() || !lstat.isFile()) return null
        const realFile = fs.realpathSync.native(filePath)
        if (!isPathContained(canonicalRoot, realFile)) return null
        const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0
        const fd = fs.openSync(realFile, fs.constants.O_RDONLY | noFollow)
        try {
            const stat = fs.fstatSync(fd)
            if (!stat.isFile()) return null
            const readLen = Math.min(stat.size, maxBytes)
            if (readLen <= 0) return ''
            const buf = Buffer.alloc(readLen)
            const bytesRead = fs.readSync(fd, buf, 0, readLen, 0)
            return buf.toString('utf8', 0, bytesRead)
        } finally {
            fs.closeSync(fd)
        }
    } catch {
        return null
    }
}

export function parseCodeMapSummaryContent(relPath: string, content: string): CodeMapSummary {
    const updatedMatch = CODE_MAP_UPDATED_RE.exec(content)
    const lastUpdated = updatedMatch?.[1]?.trim() ?? null
    const sections: string[] = []
    CODE_MAP_H2_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = CODE_MAP_H2_RE.exec(content)) !== null) {
        const heading = (match[1] ?? '').trim()
        if (heading !== '' && sections.length < 6) {
            sections.push(heading)
        }
    }
    return { relPath, lastUpdated, sections }
}

function verifyPrefixSegmentsSync(startPath: string, segments: readonly string[]): boolean {
    let currentPath = startPath
    for (const seg of segments) {
        currentPath = path.join(currentPath, seg)
        try {
            const segStat = fs.lstatSync(currentPath)
            if (segStat.isSymbolicLink() || !segStat.isDirectory()) return false
        } catch {
            return false
        }
    }
    return true
}

export function detectCodeMapSummary(canonicalRoot: string): CodeMapSummary | null {
    for (const relPath of CODE_MAP_CANDIDATES) {
        const segments = relPath.split('/')
        if (segments.length > 1 && !verifyPrefixSegmentsSync(canonicalRoot, segments.slice(0, -1))) {
            continue
        }
        const fullPath = path.join(canonicalRoot, ...segments)
        const content = readSmallRegularFileSync(canonicalRoot, fullPath, 65_536)
        if (content === null) continue
        return parseCodeMapSummaryContent(relPath, content)
    }
    return null
}

interface WalkBudget {
    visited: number
    truncated: boolean
}

function countFilesRecursive(
    dirPath: string,
    relPrefix: string,
    budget: WalkBudget
): number {
    if (budget.visited >= MAX_WALK_ENTRIES) {
        budget.truncated = true
        return 0
    }
    let entries: fs.Dirent[]
    try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true })
    } catch {
        return 0
    }
    let count = 0
    for (const entry of entries) {
        if (budget.visited >= MAX_WALK_ENTRIES) {
            budget.truncated = true
            break
        }
        budget.visited += 1
        if (entry.isSymbolicLink()) continue
        const relPath = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`
        if (entry.isDirectory()) {
            if (IGNORED_DIR_NAMES.has(entry.name.toLowerCase()) || isIgnoredRelPath(relPath)) continue
            count += countFilesRecursive(path.join(dirPath, entry.name), relPath, budget)
        } else if (entry.isFile()) {
            if (isSecretFileName(entry.name)) continue
            count += 1
        }
    }
    return count
}

function walkDirectoryLevel(
    dirPath: string,
    relPrefix: string,
    currentDepth: number,
    maxDepth: number,
    budget: WalkBudget
): { nodes: RepoMapNode[]; fileCount: number } {
    if (budget.visited >= MAX_WALK_ENTRIES) {
        budget.truncated = true
        return { nodes: [], fileCount: 0 }
    }
    let entries: fs.Dirent[]
    try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true })
    } catch {
        return { nodes: [], fileCount: 0 }
    }
    entries.sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1
        const bDir = b.isDirectory() ? 0 : 1
        if (aDir !== bDir) return aDir - bDir
        return NAME_COLLATOR.compare(a.name, b.name)
    })

    const nodes: RepoMapNode[] = []
    let totalFiles = 0

    for (const entry of entries) {
        if (budget.visited >= MAX_WALK_ENTRIES) {
            budget.truncated = true
            break
        }
        budget.visited += 1
        if (entry.isSymbolicLink()) continue
        const relPath = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`
        if (entry.isDirectory()) {
            if (IGNORED_DIR_NAMES.has(entry.name.toLowerCase()) || isIgnoredRelPath(relPath)) continue
            const childPath = path.join(dirPath, entry.name)
            if (currentDepth < maxDepth) {
                const sub = walkDirectoryLevel(childPath, relPath, currentDepth + 1, maxDepth, budget)
                totalFiles += sub.fileCount
                nodes.push({
                    name: entry.name,
                    relPath,
                    isDirectory: true,
                    fileCount: sub.fileCount,
                    children: sub.nodes,
                    label: null,
                    labelSource: null,
                })
            } else {
                const fileCount = countFilesRecursive(childPath, relPath, budget)
                totalFiles += fileCount
                nodes.push({
                    name: entry.name,
                    relPath,
                    isDirectory: true,
                    fileCount,
                    children: [],
                    label: null,
                    labelSource: null,
                })
            }
        } else if (entry.isFile()) {
            if (isSecretFileName(entry.name)) continue
            totalFiles += 1
            nodes.push({
                name: entry.name,
                relPath,
                isDirectory: false,
                fileCount: 1,
                children: [],
                label: null,
                labelSource: null,
            })
        }
    }

    return { nodes, fileCount: totalFiles }
}

/**
 * [BOUNDARY] Re-verify immediately before walking that `targetDir` is still a real (non-symlink)
 * directory contained in `canonicalRoot`, narrowing the check-then-use window after
 * `resolveSafeSubpath` (a directory swapped for a symlink in between is rejected).
 */
export function isStillContainedDirectory(canonicalRoot: string, targetDir: string): boolean {
    try {
        if (fs.lstatSync(targetDir).isSymbolicLink()) return false
        return isPathContained(canonicalRoot, fs.realpathSync.native(targetDir))
    } catch {
        return false
    }
}

export function scanRepositoryTree(
    targetDir: string,
    relSubpath: string,
    maxDepth: number,
    canonicalRoot?: string
): { nodes: RepoMapNode[]; totalFiles: number; walkTruncated: boolean } {
    if (canonicalRoot !== undefined && !isStillContainedDirectory(canonicalRoot, targetDir)) {
        return { nodes: [], totalFiles: 0, walkTruncated: true }
    }
    const budget: WalkBudget = { visited: 0, truncated: false }
    const result = walkDirectoryLevel(targetDir, relSubpath, 1, maxDepth, budget)
    return {
        nodes: result.nodes,
        totalFiles: result.fileCount,
        walkTruncated: budget.truncated,
    }
}
