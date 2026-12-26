/**
 * Repo Map Anchor Aggregation Queries
 *
 * [INTENT] Single indexed SQLite query summarizing `entry_anchors` per normalized
 * file path and rolled up to ancestor directories for `memory://repo-map/{+repo}`.
 */

import type { Database } from 'better-sqlite3'
import { effectiveWorkspace } from '../workspace-scope.js'

export interface RepoMapPathAnchorSummary {
    totalCount: number
    activeCount: number
    staleCount: number
    recentIds: number[]
}

export interface RepoMapAnchorSummary {
    byPath: Map<string, RepoMapPathAnchorSummary>
    totalActive: number
    totalStale: number
    distinctPaths: number
}

interface AnchorRow {
    anchor_path: string
    entry_id: number
    status: string
}

interface MutableBucket {
    seenEntries: Set<number>
    activeEntries: Set<number>
    staleEntries: Set<number>
    recentIds: number[]
}

const DEFAULT_ANCHOR_ROW_LIMIT = 500
const MAX_ANCHOR_ROW_LIMIT = 1000
const MAX_RECENT_IDS_PER_PATH = 3

const ANCHOR_DISALLOWED_CHAR_RE = /\p{Cc}|[^\S ]/u
const ANCHOR_LEADING_SPACES_RE = /^ +/
const ANCHOR_DRIVE_PREFIX_RE = /^[A-Za-z]:/
const ANCHOR_BACKSLASH_RE = /\\/g
const ANCHOR_TRAILING_DOT_SPACE_RE = /[. ]$/
const ANCHOR_LINE_SUFFIX_RE = /:L?\d+(?:[-:]L?\d+)?$/i
const WIN32_RESERVED_SEGMENT_RE =
    /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])(?:[ \t]*(?:\.[\s\S]*)?)?$/i

function trimPosixSlashes(value: string): string {
    const withoutDotSlash = value.startsWith('./') ? value.slice(2) : value
    let start = 0
    while (start < withoutDotSlash.length && withoutDotSlash.charCodeAt(start) === 0x2f) {
        start += 1
    }
    let end = withoutDotSlash.length
    while (end > start && withoutDotSlash.charCodeAt(end - 1) === 0x2f) {
        end -= 1
    }
    return withoutDotSlash.slice(start, end)
}

/**
 * Strip `#symbol` and `:line`/`:line-range` suffixes, normalize separators to POSIX `/`,
 * and reject control/non-ASCII-whitespace chars, traversal, UNC, Win32 drive/ADS (`:`), and reserved device segments.
 */
export function normalizeAnchorFilePath(raw: string): string | null {
    if (ANCHOR_DISALLOWED_CHAR_RE.test(raw)) return null
    const leadingTrimmed = raw.replace(ANCHOR_LEADING_SPACES_RE, '')
    if (leadingTrimmed === '') return null
    const hashIdx = leadingTrimmed.indexOf('#')
    const withoutSymbol = hashIdx === -1 ? leadingTrimmed : leadingTrimmed.slice(0, hashIdx)
    if (
        withoutSymbol === '' ||
        withoutSymbol.startsWith('//') ||
        withoutSymbol.startsWith('\\\\') ||
        ANCHOR_DRIVE_PREFIX_RE.test(withoutSymbol)
    ) {
        return null
    }
    const base = withoutSymbol.replace(ANCHOR_LINE_SUFFIX_RE, '')
    if (base === '' || base.includes(':')) return null
    const slashNormalized = base.replace(ANCHOR_BACKSLASH_RE, '/')
    if (slashNormalized.startsWith('//')) return null
    const posix = trimPosixSlashes(slashNormalized)
    if (posix === '') return null
    const segments = posix.split('/')
    for (const seg of segments) {
        if (
            seg === '' ||
            seg === '.' ||
            seg === '..' ||
            ANCHOR_TRAILING_DOT_SPACE_RE.test(seg) ||
            WIN32_RESERVED_SEGMENT_RE.test(seg)
        ) {
            return null
        }
    }
    return posix
}

function getOrCreateBucket(map: Map<string, MutableBucket>, key: string): MutableBucket {
    let bucket = map.get(key)
    if (bucket === undefined) {
        bucket = {
            seenEntries: new Set<number>(),
            activeEntries: new Set<number>(),
            staleEntries: new Set<number>(),
            recentIds: [],
        }
        map.set(key, bucket)
    }
    return bucket
}

function recordEntryOnPath(
    buckets: Map<string, MutableBucket>,
    pathKey: string,
    entryId: number,
    isStale: boolean
): void {
    const bucket = getOrCreateBucket(buckets, pathKey)
    if (isStale) {
        bucket.staleEntries.add(entryId)
    } else {
        bucket.activeEntries.add(entryId)
    }
    if (!bucket.seenEntries.has(entryId)) {
        bucket.seenEntries.add(entryId)
        if (bucket.recentIds.length < MAX_RECENT_IDS_PER_PATH) {
            bucket.recentIds.push(entryId)
        }
    }
}

function rollUpAncestors(
    buckets: Map<string, MutableBucket>,
    filePath: string,
    entryId: number,
    isStale: boolean
): void {
    let slashIdx = filePath.lastIndexOf('/')
    while (slashIdx > 0) {
        const dirPath = filePath.slice(0, slashIdx)
        recordEntryOnPath(buckets, dirPath, entryId, isStale)
        slashIdx = dirPath.lastIndexOf('/')
    }
}

/**
 * Query in-scope `entry_anchors` joined with live `memory_journal` rows,
 * returning per-file and rolled-up ancestor-directory anchor summaries.
 */
export function queryRepoMapAnchors(
    db: Database,
    workspaceId?: string,
    projectNumber?: number,
    limit = DEFAULT_ANCHOR_ROW_LIMIT
): RepoMapAnchorSummary {
    if (
        projectNumber !== undefined &&
        (!Number.isSafeInteger(projectNumber) || projectNumber <= 0)
    ) {
        return { byPath: new Map(), totalActive: 0, totalStale: 0, distinctPaths: 0 }
    }
    const safeLimit = Number.isFinite(limit)
        ? Math.min(Math.max(1, Math.floor(limit)), MAX_ANCHOR_ROW_LIMIT)
        : DEFAULT_ANCHOR_ROW_LIMIT
    const ws = effectiveWorkspace(workspaceId)
    const scopedWs = ws !== '*'
    const scopedProject = projectNumber !== undefined

    const wsClause = scopedWs ? ' AND m.workspace_id = ?' : ''
    const projClause = scopedProject ? ' AND m.project_number = ?' : ''
    const params: unknown[] = [
        ...(scopedWs ? [ws] : []),
        ...(scopedProject ? [projectNumber] : []),
        safeLimit,
    ]

    // [INVARIANT] Drive from memory_journal so scoped/unscoped recency indexes satisfy ORDER BY without TEMP B-TREE,
    // and exclude invalidated/unresolvable anchors via covering index idx_entry_anchors_entry_status_path.
    // Joined ea.* tie-breakers are intentionally omitted to avoid forcing USE TEMP B-TREE FOR ORDER BY.
    const rows = db
        .prepare<unknown[], AnchorRow>(
            `SELECT ea.anchor_path AS anchor_path,
                    ea.entry_id AS entry_id,
                    ea.status AS status
             FROM memory_journal m
             CROSS JOIN entry_anchors ea ON ea.entry_id = m.id
               AND ea.status NOT IN ('invalidated', 'unresolvable')
             WHERE m.deleted_at IS NULL AND m.is_archived = 0${wsClause}${projClause}
             ORDER BY m.timestamp DESC, m.id DESC
             LIMIT ?`
        )
        .all(...params)

    const buckets = new Map<string, MutableBucket>()
    const distinctFiles = new Set<string>()
    let totalActive = 0
    let totalStale = 0

    for (const row of rows) {
        if (row.status === 'invalidated' || row.status === 'unresolvable') continue
        const filePath = normalizeAnchorFilePath(row.anchor_path)
        if (filePath === null) continue
        const isStale = row.status === 'stale'
        if (isStale) totalStale += 1
        else totalActive += 1
        distinctFiles.add(filePath)
        recordEntryOnPath(buckets, filePath, row.entry_id, isStale)
        rollUpAncestors(buckets, filePath, row.entry_id, isStale)
    }

    const byPath = new Map<string, RepoMapPathAnchorSummary>()
    for (const [key, bucket] of buckets) {
        byPath.set(key, {
            totalCount: bucket.seenEntries.size,
            activeCount: bucket.activeEntries.size,
            staleCount: bucket.staleEntries.size,
            recentIds: bucket.recentIds,
        })
    }

    return {
        byPath,
        totalActive,
        totalStale,
        distinctPaths: distinctFiles.size,
    }
}
