import { ValidationError } from '../../../../types/errors.js'

const CONTROL_CHARS_RE = /[\p{Cc}\u2028\u2029]/u
const ENCODED_TRAVERSAL_RE = /%(?:2f|5c|2e|00)/i
const WIN32_RESERVED_SEGMENT_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i
const MAX_ANCHOR_PATH_LEN = 500

/**
 * Normalize and validate an `anchor_path` search filter fail-closed.
 * Rejects control chars, percent-encoded traversal/nulls, absolute/UNC/drive/ADS paths,
 * `..`/`.`/empty/Win32-reserved segments, and multiple `#` symbols.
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
    if (trimmed.startsWith('/') || trimmed.startsWith('\\') || trimmed.includes(':')) {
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

    let filePart = hashParts[0] ?? ''
    if (filePart.endsWith('/')) {
        filePart = filePart.slice(0, -1)
    }
    if (filePart.length === 0) {
        throw new ValidationError('anchor_path must include a non-empty file or directory path.')
    }

    const segments = filePart.split('/')
    for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..' || WIN32_RESERVED_SEGMENT_RE.test(seg)) {
            throw new ValidationError(`Invalid anchor_path segment: '${seg}'.`)
        }
    }

    const symbolPart = hashParts[1]
    if (symbolPart !== undefined) {
        const cleanSymbol = symbolPart.trim()
        if (cleanSymbol.length === 0 || cleanSymbol.includes('/') || cleanSymbol.includes('\\')) {
            throw new ValidationError('anchor_path #symbol suffix must be non-empty and contain no path separators.')
        }
        return `${filePart}#${cleanSymbol}`
    }

    return filePart
}

/**
 * Build a SARGable BINARY range predicate for `entry_anchors.anchor_path` (zero `LIKE`).
 * Exact match when `#symbol` is present; exact file OR `#symbol` OR directory prefix otherwise.
 */
export function buildAnchorPathPredicate(
    normalizedAnchorPath: string,
    alias = 'ea'
): { sql: string; params: string[] } {
    const col = alias !== '' ? `${alias}.anchor_path` : 'anchor_path'
    if (normalizedAnchorPath.includes('#')) {
        return { sql: `${col} = ?`, params: [normalizedAnchorPath] }
    }
    // ASCII order: '#' (35) < '$' (36), '/' (47) < '0' (48)
    return {
        sql: `(${col} = ? OR (${col} >= ? AND ${col} < ?) OR (${col} >= ? AND ${col} < ?))`,
        params: [
            normalizedAnchorPath,
            `${normalizedAnchorPath}#`,
            `${normalizedAnchorPath}$`,
            `${normalizedAnchorPath}/`,
            `${normalizedAnchorPath}0`,
        ],
    }
}

/** In-memory equivalent of `buildAnchorPathPredicate` for vector/hybrid post-filtering. */
export function matchesAnchorPath(anchorPath: string, normalizedFilter: string): boolean {
    if (normalizedFilter.includes('#')) {
        return anchorPath === normalizedFilter
    }
    return (
        anchorPath === normalizedFilter ||
        anchorPath.startsWith(`${normalizedFilter}#`) ||
        anchorPath.startsWith(`${normalizedFilter}/`)
    )
}

/** Build a materialized seed CTE for filter-only (`!useFts`) `anchor_path` queries. */
export function buildAnchorSeedCte(normalizedAnchorPath: string): {
    cteSql: string
    params: string[]
} {
    const pred = buildAnchorPathPredicate(normalizedAnchorPath, '')
    return {
        cteSql: `anchor_hits AS MATERIALIZED (SELECT DISTINCT entry_id FROM entry_anchors WHERE ${pred.sql})`,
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
 * Append Phase 2 structural SQL predicates onto `conditions`/`params`.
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

    if (
        options.validationStatus === 'passed' ||
        options.validationStatus === 'none' ||
        options.validationStatus === 'failed'
    ) {
        conditions.push(`COALESCE(e.validation_status, 'none') = ?`)
        params.push(options.validationStatus)
    }

    if (options.sessionId !== undefined && options.sessionId.trim() !== '') {
        conditions.push('e.session_id = ?')
        params.push(options.sessionId.trim())
    }
}
