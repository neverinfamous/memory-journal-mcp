import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { ICON_BRIEFING } from '../../../constants/icons.js'
import { logger } from '../../../utils/logger.js'
import { ASSISTANT_FOCUSED, withCacheHints, withPriority } from '../../../utils/resource-annotations.js'
import { hasUncOrWinDevicePrefix } from '../../../utils/path-safety.js'
import {
    assertSafeDirectoryPath,
    assertSafeDirectoryPathAsync,
    assertSafeFilePath,
    assertSafeFilePathAsync,
    fenceNonCanonicalRefOrKey,
} from '../../../utils/security-utils.js'
import type { InternalResourceDef, ResourceContext, ResourceResult } from '../shared.js'
import { sliceUntrustedInline, withResourceTokenMeta } from '../shared.js'
import { extractPreview } from './briefing/preview-helpers.js'

const SKILL_EXCERPT_LENGTH = 160

/** Linearly strip HTML comments (`<!-- ... -->`) without regex backtracking. */
function stripHtmlComments(text: string): string {
    let out = ''
    let cursor = 0
    while (cursor < text.length) {
        const start = text.indexOf('<!--', cursor)
        if (start === -1) {
            out += text.slice(cursor)
            break
        }
        out += text.slice(cursor, start)
        const end = text.indexOf('-->', start + 4)
        if (end === -1) break
        cursor = end + 3
    }
    return out
}

export const READ_NOFOLLOW_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)

/** Return true if `currentPath` or any ancestor up to `root` is a symbolic link. */
async function hasSymlinkAncestorAsync(currentPath: string, root: string): Promise<boolean> {
    let current = currentPath
    for (;;) {
        // eslint-disable-next-line no-await-in-loop -- sequential ancestor walk short-circuits on first symlink
        const st = await fs.promises.lstat(current).catch(() => null)
        if (st?.isSymbolicLink() === true) return true
        if (current === root) return false
        const parent = path.dirname(current)
        if (parent === current) return false
        current = parent
    }
}

/**
 * [BOUNDARY] Reject symlinked operator paths (or any symlinked ancestor directory) unless
 * their resolved target stays within explicitly configured `allowedRoots`.
 */
export async function assertOperatorPathNotSymlinkEscapeAsync(
    targetPath: string,
    allowedRoots: readonly string[],
    isDirectory: boolean
): Promise<void> {
    if (hasUncOrWinDevicePrefix(targetPath, allowedRoots)) {
        throw new Error('UNC or Win32 device path is not permitted outside configured allowed roots')
    }
    const resolved = path.resolve(targetPath)
    const root = path.parse(resolved).root
    const hasSymlink = await hasSymlinkAncestorAsync(resolved, root)
    if (!hasSymlink) return
    if (allowedRoots.length === 0) {
        throw new Error('Symlinked target or ancestor directory is not permitted')
    }
    if (isDirectory) {
        await assertSafeDirectoryPathAsync(targetPath, [...allowedRoots])
    } else {
        await assertSafeFilePathAsync(targetPath, [...allowedRoots])
    }
}

export function assertOperatorPathNotSymlinkEscape(
    targetPath: string,
    allowedRoots: readonly string[],
    isDirectory: boolean
): void {
    if (hasUncOrWinDevicePrefix(targetPath, allowedRoots)) {
        throw new Error('UNC or Win32 device path is not permitted outside configured allowed roots')
    }
    const resolved = path.resolve(targetPath)
    const root = path.parse(resolved).root
    let current = resolved
    let hasSymlink = false
    for (;;) {
        const st = fs.lstatSync(current, { throwIfNoEntry: false })
        if (st?.isSymbolicLink() === true) {
            hasSymlink = true
            break
        }
        if (current === root) break
        const parent = path.dirname(current)
        if (parent === current) break
        current = parent
    }
    if (!hasSymlink) return
    if (allowedRoots.length === 0) {
        throw new Error('Symlinked target or ancestor directory is not permitted')
    }
    if (isDirectory) {
        assertSafeDirectoryPath(targetPath, [...allowedRoots])
    } else {
        assertSafeFilePath(targetPath, [...allowedRoots])
    }
}

interface CachedSkillEntry {
    skills: { name: string; path: string; excerpt: string; source: string }[]
    timestamp: number
}
const cachedSkillsMap = new Map<string, CachedSkillEntry>()
const SKILLS_CACHE_TTL_MS = 5 * 60 * 1000
const SKILLS_CACHE_MAX = 100

function setCachedSkillsEntry(key: string, entry: CachedSkillEntry): void {
    const now = entry.timestamp
    cachedSkillsMap.delete(key)
    if (cachedSkillsMap.size >= SKILLS_CACHE_MAX) {
        for (const [k, v] of cachedSkillsMap) {
            if (now - v.timestamp >= SKILLS_CACHE_TTL_MS) cachedSkillsMap.delete(k)
        }
        while (cachedSkillsMap.size >= SKILLS_CACHE_MAX) {
            const oldestKey = cachedSkillsMap.keys().next().value
            if (oldestKey === undefined) break
            cachedSkillsMap.delete(oldestKey)
        }
    }
    cachedSkillsMap.set(key, entry)
}
const SKILLS_READ_CONCURRENCY = 16
let cachedShippedSkillsDir: string | null | undefined

/** Resolve the package's own skills/ directory (ships with npm package). */
async function getShippedSkillsDirAsync(): Promise<string | undefined> {
    if (cachedShippedSkillsDir !== undefined) {
        return cachedShippedSkillsDir ?? undefined
    }
    try {
        const thisFile = fileURLToPath(import.meta.url)
        let dir = path.dirname(thisFile)
        for (;;) {
            // eslint-disable-next-line no-await-in-loop -- sequential ancestor walk terminates at nearest package.json
            const hasPkg = await fs.promises.access(path.join(dir, 'package.json')).then(
                () => true,
                () => false
            )
            if (hasPkg) {
                const shipped = path.join(dir, 'skills')
                // eslint-disable-next-line no-await-in-loop -- terminal probe inside ancestor walk; returns immediately
                const hasShipped = await fs.promises.access(shipped).then(
                    () => true,
                    () => false
                )
                cachedShippedSkillsDir = hasShipped ? shipped : null
                return cachedShippedSkillsDir ?? undefined
            }
            const parent = path.dirname(dir)
            if (parent === dir) break
            dir = parent
        }
        cachedShippedSkillsDir = null
        return undefined
    } catch {
        cachedShippedSkillsDir = null
        return undefined
    }
}

async function readSingleSkillEntry(
    dir: string,
    skillName: string,
    source: string
): Promise<{ name: string; path: string; excerpt: string; source: string } | null> {
    const skillMdPath = path.join(dir, skillName, 'SKILL.md')
    try {
        await assertSafeFilePathAsync(skillMdPath, [dir])
        const handle = await fs.promises.open(skillMdPath, READ_NOFOLLOW_FLAGS)
        let content: string
        try {
            const stats = await handle.stat()
            if (!stats.isFile() || stats.size > 1024 * 1024) return null
            const bytesToRead = Math.min(stats.size, 8192)
            if (bytesToRead === 0) {
                content = ''
            } else {
                const buf = Buffer.allocUnsafe(bytesToRead)
                const { bytesRead } = await handle.read(buf, 0, bytesToRead, 0)
                content = buf.toString('utf8', 0, bytesRead)
            }
        } finally {
            await Promise.resolve(handle.close()).catch(() => undefined)
        }
        const bodyContent = stripHtmlComments(content)
        // [INVARIANT] Route skill excerpts through `extractPreview` (`skipHeadings: true`) so YAML
        // frontmatter, GFM alert headers (`> [!NOTE]`), inline link URLs, fenced blocks, HRs, and
        // unclosed backticks never leak raw. Store raw unfenced preview in the cross-request TTL
        // cache and fence per request in `buildSkillsPayloadResult()`.
        const preview = extractPreview(bodyContent, SKILL_EXCERPT_LENGTH, {
            firstLineOnly: true,
            skipHeadings: true,
        })
        return { name: skillName, path: skillMdPath, excerpt: preview, source }
    } catch (err) {
        logger.debug('Skipped unreadable skill entry', {
            module: 'UtilitiesResource',
            skillName,
            error: err instanceof Error ? err.message : String(err),
        })
        return null
    }
}

const SKILL_NAME_COLLATOR = new Intl.Collator('en')
const MAX_SKILLS_DIR_ENTRIES = 10_000

async function scanSkillsDir(
    dir: string,
    source: string
): Promise<{ name: string; path: string; excerpt: string; source: string }[]> {
    let entries: fs.Dirent[]
    try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
        return []
    }
    if (entries.length > MAX_SKILLS_DIR_ENTRIES) {
        logger.warning('Skills directory exceeds entry cap; truncating scan', {
            module: 'UtilitiesResource',
            count: entries.length,
            limit: MAX_SKILLS_DIR_ENTRIES,
        })
        entries = entries.slice(0, MAX_SKILLS_DIR_ENTRIES)
    }
    const dirNames = entries.filter((e) => e.isDirectory()).map((e) => e.name)
    const skills: { name: string; path: string; excerpt: string; source: string }[] = []

    const chunks: string[][] = []
    for (let i = 0; i < dirNames.length; i += SKILLS_READ_CONCURRENCY) {
        chunks.push(dirNames.slice(i, i + SKILLS_READ_CONCURRENCY))
    }
    await chunks.reduce<Promise<void>>(
        (chain, chunk) =>
            chain.then(async () => {
                const settled = await Promise.allSettled(
                    chunk.map((skillName) => readSingleSkillEntry(dir, skillName, source))
                )
                for (const outcome of settled) {
                    if (outcome.status === 'fulfilled' && outcome.value !== null) {
                        skills.push(outcome.value)
                    }
                }
            }),
        Promise.resolve()
    )
    return skills
}

async function validateUserSkillsDir(
    userSkillsDir: string,
    allowedIoRoots: string[],
    enforceAllowedRoots = false
): Promise<void> {
    try {
        const safeRoots = enforceAllowedRoots
            ? [...allowedIoRoots]
            : hasUncOrWinDevicePrefix(userSkillsDir, allowedIoRoots)
              ? [...allowedIoRoots]
              : [...allowedIoRoots, userSkillsDir]
        await assertSafeDirectoryPathAsync(userSkillsDir, safeRoots)
        await assertOperatorPathNotSymlinkEscapeAsync(userSkillsDir, allowedIoRoots, true)
    } catch (err) {
        logger.warning('Configured SKILLS_DIR_PATH failed validation', {
            module: 'UtilitiesResource',
            error: err instanceof Error ? err.message : String(err),
        })
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Configured SKILLS_DIR_PATH failed path safety validation.'
        )
    }
    const stat = await fs.promises.stat(userSkillsDir).catch(() => null)
    if (stat?.isDirectory() !== true) {
        logger.warning('Configured SKILLS_DIR_PATH does not exist', {
            module: 'UtilitiesResource',
        })
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Configured SKILLS_DIR_PATH does not exist.'
        )
    }
}

function buildSkillsPayloadResult(
    skills: { name: string; path: string; excerpt: string; source: string }[]
): ResourceResult {
    const payloadData = {
        configured: true,
        // Prevent path disclosure of host directories; fence non-canonical directory names.
        skills: skills.map((s) => ({
            name: fenceNonCanonicalRefOrKey(s.name),
            excerpt:
                s.excerpt !== '' ? sliceUntrustedInline(s.excerpt, SKILL_EXCERPT_LENGTH + 1) : '',
            source: s.source,
        })),
        count: skills.length,
    }
    return {
        data: withResourceTokenMeta(payloadData),
    }
}

async function handleSkillsResource(
    _uri: string,
    context: ResourceContext
): Promise<ResourceResult> {
    const rawUserSkillsDir = context.briefingConfig?.skillsDirPath ?? process.env['SKILLS_DIR_PATH']
    const trimmedUserSkillsDir = rawUserSkillsDir?.trim()
    const userSkillsDir = trimmedUserSkillsDir !== '' ? trimmedUserSkillsDir : undefined
    const shippedSkillsDir = await getShippedSkillsDirAsync()
    const hasAnySource = !!userSkillsDir || !!shippedSkillsDir

    if (userSkillsDir) {
        await validateUserSkillsDir(
            userSkillsDir,
            context.briefingConfig?.allowedIoRoots ?? [],
            context.runtime?.networkTransport === true
        )
    }
    if (!hasAnySource) {
        throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'No skills available. Set SKILLS_DIR_PATH to index user skills.'
        )
    }

    try {
        const currentDirs = `${userSkillsDir ?? ''}|${shippedSkillsDir ?? ''}`
        const cached = cachedSkillsMap.get(currentDirs)
        if (cached && Date.now() - cached.timestamp < SKILLS_CACHE_TTL_MS) {
            cachedSkillsMap.delete(currentDirs)
            cachedSkillsMap.set(currentDirs, cached)
            return buildSkillsPayloadResult(cached.skills)
        }
        const skillMap = new Map<
            string,
            { name: string; path: string; excerpt: string; source: string }
        >()
        const [shippedSkills, userSkills] = await Promise.all([
            shippedSkillsDir ? scanSkillsDir(shippedSkillsDir, 'shipped') : Promise.resolve([]),
            userSkillsDir ? scanSkillsDir(userSkillsDir, 'user') : Promise.resolve([]),
        ])
        for (const skill of shippedSkills) skillMap.set(skill.name, skill)
        for (const skill of userSkills) skillMap.set(skill.name, skill)
        const skills = [...skillMap.values()].sort((a, b) =>
            SKILL_NAME_COLLATOR.compare(a.name, b.name)
        )
        setCachedSkillsEntry(currentDirs, { skills, timestamp: Date.now() })
        return buildSkillsPayloadResult(skills)
    } catch (err) {
        logger.warning('Could not scan skills directory', {
            module: 'UtilitiesResource',
            error: err instanceof Error ? err.message : String(err),
        })
        throw new ProtocolError(ProtocolErrorCode.InternalError, 'Could not scan skills directory')
    }
}

export const skillsResource: InternalResourceDef = {
    uri: 'memory://skills',
    name: 'Skills',
    title: 'Agent Skills Index',
    description: 'Index of available agent skills (shipped + user-configured via SKILLS_DIR_PATH)',
    mimeType: 'application/json',
    icons: [ICON_BRIEFING],
    annotations: withCacheHints(0, 'none', withPriority(0.6, ASSISTANT_FOCUSED)),
    handler: handleSkillsResource,
}
