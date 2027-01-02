import { ValidationError } from '../../../../types/errors.js'
import { isWinReservedDeviceName } from '../../../../utils/path-safety.js'

const CONTROL_CHARS_RE = /[\p{Cc}\u2028\u2029]/u
const ENCODED_TRAVERSAL_RE = /%(?:2f|5c|2e|00)/i
const ANCHOR_LINE_SUFFIX_RE = /(:L?\d+(?:[-:]L?\d+)?)$/i
const MAX_ANCHOR_PATH_LEN = 500

/**
 * Normalize and validate an `anchor_path` search filter fail-closed.
 * Rejects control chars, percent-encoded traversal/nulls, absolute/UNC/drive/ADS paths,
 * `..`/`.`/empty/Win32-reserved segments, and multiple `#` symbols, while allowing canonical
 * `:line`/`:line-range` suffixes (e.g. `path/to/file.ts:42`, `path/to/file.ts:L42-L58`).
 */
export function normalizeSearchAnchorPath(raw: string): string {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || trimmed.length > MAX_ANCHOR_PATH_LEN) {
        throw new ValidationError('anchor_path must be a non-empty relative path (1-500 chars).')
    }
    if (CONTROL_CHARS_RE.test(trimmed)) {
        throw new ValidationError('anchor_path must not contain control characters.')
    }
    if (ENCODED_TRAVERSAL_RE.test(trimmed)) {
        throw new ValidationError('anchor_path must not contain percent-encoded path separators or dots.')
    }
    if (trimmed.startsWith('/') || trimmed.startsWith('\\')) {
        throw new ValidationError('anchor_path must be a relative repository path without drive letters or schemes.')
    }

    let normalized = trimmed.replaceAll('\\', '/')
    if (normalized.startsWith('./')) {
        normalized = normalized.slice(2)
    }

    const hashParts = normalized.split('#')
    if (hashParts.length > 2) {
        throw new ValidationError('anchor_path may contain at most one #symbol suffix.')
    }

    const fileAndLine = hashParts[0] ?? ''
    const lineMatch = ANCHOR_LINE_SUFFIX_RE.exec(fileAndLine)
    const lineSuffix = lineMatch?.[1] ?? ''
    let filePart = lineSuffix !== '' ? fileAndLine.slice(0, -lineSuffix.length) : fileAndLine
    if (filePart.includes(':') || (hashParts[1]?.includes(':') ?? false)) {
        throw new ValidationError('anchor_path must be a relative repository path without drive letters or schemes.')
    }
    if (filePart.endsWith('/')) {
        filePart = filePart.slice(0, -1)
    }
    if (filePart.length === 0) {
        throw new ValidationError('anchor_path must include a non-empty file or directory path.')
    }

    const segments = filePart.split('/')
    for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..' || /[. ]$/.test(seg) || isWinReservedDeviceName(seg.trim())) {
            throw new ValidationError(`Invalid anchor_path segment: '${seg}'.`)
        }
    }

    const symbolPart = hashParts[1]
    if (symbolPart !== undefined) {
        const cleanSymbol = symbolPart.trim()
        if (cleanSymbol.length === 0 || cleanSymbol.includes('/') || cleanSymbol.includes('\\')) {
            throw new ValidationError('anchor_path #symbol suffix must be non-empty and contain no path separators.')
        }
        return `${filePart}${lineSuffix}#${cleanSymbol}`
    }

    return `${filePart}${lineSuffix}`
}

/**
 * Build a SARGable BINARY range predicate for `entry_anchors.anchor_path` (zero `LIKE`).
 * Exact match when `#symbol` or `:line` is present; exact file OR `#symbol` OR `:line` OR directory prefix otherwise.
 */
export function buildAnchorPathPredicate(
    normalizedAnchorPath: string,
    alias = 'ea'
): { sql: string; params: string[] } {
    const col = alias !== '' ? `${alias}.anchor_path` : 'anchor_path'
    if (normalizedAnchorPath.includes('#') || normalizedAnchorPath.includes(':')) {
        return { sql: `${col} = ?`, params: [normalizedAnchorPath] }
    }
    // ASCII order: '#' (35) < '$' (36), '/' (47) < '0' (48), ':' (58) < ';' (59)
    return {
        sql: `(${col} = ? OR (${col} >= ? AND ${col} < ?) OR (${col} >= ? AND ${col} < ?) OR (${col} >= ? AND ${col} < ?))`,
        params: [
            normalizedAnchorPath,
            `${normalizedAnchorPath}#`,
            `${normalizedAnchorPath}$`,
            `${normalizedAnchorPath}/`,
            `${normalizedAnchorPath}0`,
            `${normalizedAnchorPath}:`,
            `${normalizedAnchorPath};`,
        ],
    }
}

/** In-memory equivalent of `buildAnchorPathPredicate` for vector/hybrid post-filtering. */
export function matchesAnchorPath(anchorPath: string, normalizedFilter: string): boolean {
    if (normalizedFilter.includes('#') || normalizedFilter.includes(':')) {
        return anchorPath === normalizedFilter
    }
    return (
        anchorPath === normalizedFilter ||
        anchorPath.startsWith(`${normalizedFilter}#`) ||
        anchorPath.startsWith(`${normalizedFilter}/`) ||
        anchorPath.startsWith(`${normalizedFilter}:`)
    )
}

/** Build a materialized seed CTE for `anchor_path` queries (filter-only and materialized FTS outer). */
export function buildAnchorSeedCte(normalizedAnchorPath: string): {
    cteSql: string
    params: string[]
} {
    if (normalizedAnchorPath.includes('#') || normalizedAnchorPath.includes(':')) {
        return {
            cteSql: `anchor_hits AS MATERIALIZED (SELECT DISTINCT entry_id FROM entry_anchors WHERE anchor_path = ?)`,
            params: [normalizedAnchorPath],
        }
    }
    const pred = buildAnchorPathPredicate(normalizedAnchorPath, '')
    // [INVARIANT] Wrap UNION ALL in SELECT DISTINCT rather than bare UNION:
    // bare UNION forces SQLite to seek/sort each branch by entry_id, causing branch 3+ to flip to a full index scan post-ANALYZE.
    return {
        cteSql: `anchor_hits AS MATERIALIZED (SELECT DISTINCT entry_id FROM (SELECT entry_id FROM entry_anchors WHERE anchor_path = ? UNION ALL SELECT entry_id FROM entry_anchors WHERE anchor_path >= ? AND anchor_path < ? UNION ALL SELECT entry_id FROM entry_anchors WHERE anchor_path >= ? AND anchor_path < ? UNION ALL SELECT entry_id FROM entry_anchors WHERE anchor_path >= ? AND anchor_path < ?))`,
        params: pred.params,
    }
}

export interface StructuralFilterOptions {
    anchorPath?: string | undefined
    excludeInvalidatedAnchors?: boolean | undefined
    minTrustScore?: number | undefined
    validationStatus?: 'passed' | 'none' | 'failed' | undefined
    sessionId?: string | undefined
}

/**
 * Append structural SQL predicates onto `conditions`/`params`.
 * When `useAnchorSeedCte` is true, `anchorPath` is already satisfied by `anchor_hits`.
 */
export function appendStructuralFilterConditions(
    conditions: string[],
    params: unknown[],
    options: StructuralFilterOptions | undefined,
    useAnchorSeedCte = false
): void {
    if (!options) return

    if (!useAnchorSeedCte && options.anchorPath !== undefined && options.anchorPath.trim() !== '') {
        const normalized = normalizeSearchAnchorPath(options.anchorPath)
        const pred = buildAnchorPathPredicate(normalized, 'ea')
        conditions.push(
            `EXISTS (SELECT 1 FROM entry_anchors ea WHERE ea.entry_id = e.id AND ${pred.sql})`
        )
        params.push(...pred.params)
    }

    if (options.excludeInvalidatedAnchors === true) {
        conditions.push(
            `NOT EXISTS (SELECT 1 FROM entry_anchors ea WHERE ea.entry_id = e.id AND ea.status = 'invalidated')`
        )
    }

    if (
        options.minTrustScore !== undefined &&
        Number.isFinite(options.minTrustScore) &&
        options.minTrustScore >= 0 &&
        options.minTrustScore <= 1
    ) {
        conditions.push('COALESCE(e.trust_score, 0.5) >= ?')
        params.push(options.minTrustScore)
    }

    if (options.validationStatus === 'passed' || options.validationStatus === 'failed') {
        // [INVARIANT] Unwrapped column + explicit literal inequality lets SQLite prove partial-index eligibility for idx_memory_journal_ws_validation.
        conditions.push(`e.validation_status = ? AND e.validation_status != 'none'`)
        params.push(options.validationStatus)
    } else if (options.validationStatus === 'none') {
        conditions.push(`(e.validation_status = 'none' OR e.validation_status IS NULL)`)
    }

    if (options.sessionId !== undefined && options.sessionId.trim() !== '') {
        conditions.push('e.session_id = ?')
        params.push(options.sessionId.trim())
    }
}

export function selectSearchFromClause(
    useMaterializedFtsOuter: boolean,
    useFts: boolean,
    ftsTable: 'fts_content' | 'fts_trigram',
    needsImportance: boolean,
    hasWsCte: boolean,
    anchorSeedCteSql: string | undefined,
    tagSeedCteSql: string | undefined,
    joinClause: string
): string {
    if (useMaterializedFtsOuter) {
        return `FROM fts_hits e ${joinClause}`
    }
    if (useFts) return `FROM ${ftsTable} fts CROSS JOIN memory_journal e ON e.id = fts.rowid ${joinClause}`
    if (needsImportance && hasWsCte) {
        return `FROM ws_entries w CROSS JOIN memory_journal e ON e.id = w.id ${joinClause}`
    }
    if (anchorSeedCteSql !== undefined) {
        return `FROM anchor_hits ah CROSS JOIN memory_journal e ON e.id = ah.entry_id ${joinClause}`
    }
    if (tagSeedCteSql !== undefined) {
        return `FROM tag_hits th CROSS JOIN memory_journal e ON e.id = th.entry_id ${joinClause}`
    }
    return `FROM memory_journal e ${joinClause}`
}

export function resolveSearchOrderExpressions(
    sortBy: string | undefined,
    useFts: boolean,
    needsImportance: boolean,
    useMaterializedFtsOuter: boolean,
    useUnscopedEntityOrder: boolean
): { orderExpr: string; outerOrderExpr: string } {
    if (sortBy === 'blended' && useFts) {
        const rankExpr = useMaterializedFtsOuter ? 'e.fts_rank' : 'rank'
        const idCol = useMaterializedFtsOuter ? 'e.entry_id' : 'e.id'
        // [INVARIANT] SQLite FTS5 rank is negative BM25 (lower = stronger), so blended negates rank for DESC while plain FTS sorts ASC.
        return {
            orderExpr: `((-${rankExpr}) * (1.0 + 0.35 * importanceScore)) DESC, e.timestamp DESC, ${idCol} DESC`,
            outerOrderExpr: `((-top.fts_rank) * (1.0 + 0.35 * top.importanceScore)) DESC, e.timestamp DESC, e.id DESC`,
        }
    }
    if (needsImportance) {
        const idCol = useMaterializedFtsOuter ? 'e.entry_id' : 'e.id'
        return {
            orderExpr: `importanceScore DESC, e.timestamp DESC, ${idCol} DESC`,
            outerOrderExpr: `top.importanceScore DESC, e.timestamp DESC, e.id DESC`,
        }
    }
    if (useFts) {
        return {
            orderExpr: `fts.rank, e.timestamp DESC, e.id DESC`,
            outerOrderExpr: `top.fts_rank, e.timestamp DESC, e.id DESC`,
        }
    }
    if (useUnscopedEntityOrder) {
        // [INVARIANT] Unary `+` stops SQLite from preferring timestamp index over selective entity index on `*` queries.
        return {
            orderExpr: '+e.timestamp DESC, +e.id DESC',
            outerOrderExpr: 'e.timestamp DESC, e.id DESC',
        }
    }
    return { orderExpr: 'e.timestamp DESC, e.id DESC', outerOrderExpr: 'e.timestamp DESC, e.id DESC' }
}
