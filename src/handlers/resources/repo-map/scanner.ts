/**
 * Repo Map — Shared Containment Predicates, Secret Exclusions & Code-Map Parser
 *
 * [BOUNDARY] Shared containment predicates, secret-filename exclusions, and code-map
 * content parser used by `async-scanner.ts`, `file-reader.ts`, `git-files.ts`,
 * `query-options.ts`, and briefing helpers.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'

import { isWinReservedDeviceName } from '../../../utils/path-safety.js'
import type { CodeMapSummary } from './types.js'

const DISALLOWED_SUBPATH_CHAR_RE = /\p{Cc}|[^\S ]/u
const WIN_DRIVE_RE = /^[A-Za-z]:/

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

const OS_JUNK_FILE_NAMES = new Set(['.ds_store', 'thumbs.db'])
const SECRET_EXACT_NAMES = new Set([
    '.env',
    'secrets.env',
    '.dev.vars',
    'mcp_config.json',
    'cursor-mcp.json',
    'memory-journal.config.json',
    'memory-journal-config.json',
    'credentials.json',
    'oauth_creds.json',
    'google_accounts.json',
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

const SAFE_ENV_TEMPLATE_RE = /^(?:\.(?:env|dev\.vars)|secrets\.env)\.(?:example|sample|template)$/
const SAFE_SECRET_CONFIG_TEMPLATE_RE =
    /^(?:(?:mcp_config|cursor-mcp)[._-](?:example|sample|template)\.json|memory-journal[.-]config[._-](?:example|sample|template)\.(?:json|ya?ml))$/
const SECRET_CONFIG_FILE_RE =
    /^(?:(?:mcp_config|cursor-mcp)(?:[._-][^/\\]+)?\.json|memory-journal[.-]config(?:[._-][^/\\]+)?\.(?:json|ya?ml))$/
const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|tfvars)$/
const SECRET_KEY_PREFIX_RE = /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)\./
const CODE_MAP_UPDATED_RE = /Last updated:[ \t]*([^ \t\r\n][^\r\n]*)?/i
const CODE_MAP_H2_RE = /^##[ \t]+([^ \t\r\n][^\r\n]*)$/gm

export function trimTrailingSlashes(value: string): string {
    let end = value.length
    while (end > 0 && value.charCodeAt(end - 1) === 0x2f) {
        end -= 1
    }
    return end === value.length ? value : value.slice(0, end)
}

export function trimLeadingAndTrailingSlashes(value: string): string {
    let start = 0
    while (start < value.length && value.charCodeAt(start) === 0x2f) {
        start += 1
    }
    let end = value.length
    while (end > start && value.charCodeAt(end - 1) === 0x2f) {
        end -= 1
    }
    return start === 0 && end === value.length ? value : value.slice(start, end)
}

function trimTrailingDotsAndSpaces(value: string): string {
    let end = value.length
    while (end > 0) {
        const ch = value.charCodeAt(end - 1)
        if (ch !== 0x2e && ch !== 0x20) break
        end -= 1
    }
    return end === value.length ? value : value.slice(0, end)
}

function isAsciiDigits(value: string): boolean {
    if (value.length === 0) return false
    for (let i = 0; i < value.length; i += 1) {
        const ch = value.charCodeAt(i)
        if (ch < 0x30 || ch > 0x39) return false
    }
    return true
}

function isBackupToken(token: string): boolean {
    return token === 'bak' || token === 'backup'
}

function stripTrailingBackupTokens(value: string): string {
    let cur = trimTrailingDotsAndSpaces(value)
    while (cur.length > 0) {
        const lastDot = cur.lastIndexOf('.')
        if (lastDot <= 0) break
        const tail = cur.slice(lastDot + 1)
        if (isBackupToken(tail)) {
            cur = trimTrailingDotsAndSpaces(cur.slice(0, lastDot))
            continue
        }
        if (!isAsciiDigits(tail)) break
        const prefix = cur.slice(0, lastDot)
        const prevDot = prefix.lastIndexOf('.')
        if (prevDot <= 0 || !isBackupToken(prefix.slice(prevDot + 1))) break
        cur = trimTrailingDotsAndSpaces(prefix.slice(0, prevDot))
    }
    return cur
}

function normalizeSecretCandidateName(fileName: string): string {
    const stripped = stripTrailingBackupTokens(fileName.toLowerCase())
    const extDot = stripped.lastIndexOf('.')
    if (extDot <= 0 || extDot >= stripped.length - 1) return stripped
    const stem = stripped.slice(0, extDot)
    const strippedStem = stripTrailingBackupTokens(stem)
    if (strippedStem.length === 0 || strippedStem === stem) return stripped
    return `${strippedStem}${stripped.slice(extDot)}`
}

export function isOsJunkFileName(fileName: string): boolean {
    return OS_JUNK_FILE_NAMES.has(trimTrailingDotsAndSpaces(fileName.toLowerCase()))
}

export function isSecretFileName(fileName: string): boolean {
    const lower = normalizeSecretCandidateName(fileName)
    if (SAFE_ENV_TEMPLATE_RE.test(lower)) return false
    if (SAFE_SECRET_CONFIG_TEMPLATE_RE.test(lower)) return false
    if (SECRET_EXACT_NAMES.has(lower)) return true
    if (lower.startsWith('.env.') || lower.startsWith('.dev.vars.')) return true
    if (lower.startsWith('secrets.env.') || lower.endsWith('.secrets.env')) return true
    if (SECRET_CONFIG_FILE_RE.test(lower)) return true
    if (SECRET_EXT_RE.test(lower)) return true
    return SECRET_KEY_PREFIX_RE.test(lower)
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

export function validateRelativeSegments(
    rawSubpath: string | undefined
):
    | { kind: 'root' }
    | { kind: 'error'; error: string }
    | { kind: 'segments'; normalized: string; segments: string[] } {
    if (rawSubpath === undefined || rawSubpath === '') return { kind: 'root' }
    if (DISALLOWED_SUBPATH_CHAR_RE.test(rawSubpath)) {
        return { kind: 'error', error: 'Invalid path parameter: must be a relative repository subpath.' }
    }
    const trimmed = rawSubpath.replace(/^ +/, '')
    if (trimmed === '' || trimmed === '.' || trimmed === './') return { kind: 'root' }
    if (
        trimmed.startsWith('/') ||
        trimmed.startsWith('\\') ||
        WIN_DRIVE_RE.test(trimmed) ||
        trimmed.includes(':')
    ) {
        return { kind: 'error', error: 'Invalid path parameter: must be a relative repository subpath.' }
    }
    const normalized = trimTrailingSlashes(trimmed.replace(/\\/g, '/'))
    const segments = normalized.split('/')
    for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..') {
            return {
                kind: 'error',
                error: 'Invalid path parameter: traversal or empty path segment rejected.',
            }
        }
        if (/[. ]$/.test(seg) || isWinReservedDeviceName(seg)) {
            return {
                kind: 'error',
                error: 'Invalid path parameter: reserved device name or trailing dot/space segment rejected.',
            }
        }
    }
    if (hasRestrictedSegments(segments)) {
        return { kind: 'error', error: 'Requested subpath targets an ignored or restricted directory.' }
    }
    return { kind: 'segments', normalized, segments }
}

export async function verifyPrefixSegmentsAsync(
    startPath: string,
    segments: readonly string[]
): Promise<boolean> {
    let currentPath = startPath
    for (const seg of segments) {
        currentPath = path.join(currentPath, seg)
        // eslint-disable-next-line no-await-in-loop -- sequential prefix walk rejects symlinked/non-dir segments before descent
        const segStat = await fs.promises.lstat(currentPath)
        if (segStat.isSymbolicLink() || !segStat.isDirectory()) return false
    }
    return true
}

export async function verifyContainedUnrestrictedDirAsync(
    canonicalRoot: string,
    dirPath: string
): Promise<boolean> {
    if (!isPathContained(canonicalRoot, dirPath)) return false
    const relInput = path.relative(canonicalRoot, dirPath).replace(/\\/g, '/')
    if (relInput !== '') {
        const inputSegments = relInput.split('/')
        if (hasRestrictedSegments(inputSegments)) return false
        const allRegularDirs = await verifyPrefixSegmentsAsync(canonicalRoot, inputSegments)
        if (!allRegularDirs) return false
    }
    const realDir = await fs.promises.realpath(dirPath)
    if (!isPathContained(canonicalRoot, realDir)) return false
    const relReal = path.relative(canonicalRoot, realDir).replace(/\\/g, '/')
    return relReal === '' || !hasRestrictedSegments(relReal.split('/'))
}

export function isVerifiedDirContainedAsync(
    canonicalRoot: string,
    dirPath: string,
    verifiedDirs: Map<string, Promise<boolean>>
): Promise<boolean> {
    const cached = verifiedDirs.get(dirPath)
    if (cached !== undefined) return cached
    const check = verifyContainedUnrestrictedDirAsync(canonicalRoot, dirPath).catch(() => false)
    verifiedDirs.set(dirPath, check)
    return check
}

export function parseCodeMapSummaryContent(relPath: string, content: string): CodeMapSummary {
    const updatedMatch = CODE_MAP_UPDATED_RE.exec(content)
    const rawUpdated = updatedMatch?.[1]?.trim()
    const lastUpdated = rawUpdated !== undefined && rawUpdated !== '' ? rawUpdated : null
    const sections: string[] = []
    CODE_MAP_H2_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = CODE_MAP_H2_RE.exec(content)) !== null) {
        const heading = (match[1] ?? '').trim()
        if (heading !== '' && sections.length < 6) {
            sections.push(heading)
            if (sections.length >= 6) break
        }
    }
    return { relPath, lastUpdated, sections }
}
