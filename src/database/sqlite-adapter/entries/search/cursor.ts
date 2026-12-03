import { Buffer } from 'buffer'
import { logger } from '../../../../utils/logger.js'

/** Allowed sort dimensions for search results */
export type SortBy = 'timestamp' | 'importance' | 'blended'

/** Search match strategy persisted across offset-paginated pages */
export type MatchStrategy = 'fts' | 'trigram' | 'fts_relaxed' | 'like'

const ALLOWED_MATCH_STRATEGIES: ReadonlySet<string> = new Set([
    'fts',
    'trigram',
    'fts_relaxed',
    'like',
])

export function isMatchStrategy(value: unknown): value is MatchStrategy {
    return typeof value === 'string' && ALLOWED_MATCH_STRATEGIES.has(value)
}

export type DecodedCursor =
    | { t: string; id: number }
    | { offset: number; degraded?: true; strategy?: MatchStrategy }

// ============================================================================
// Cursor Pagination Helpers
// ============================================================================

export function encodeCursor(payload: DecodedCursor): string {
    return Buffer.from(JSON.stringify(payload)).toString('base64')
}

export function decodeCursor(cursor: string): DecodedCursor | null {
    if (cursor.length > 512) return null
    try {
        const decoded = Buffer.from(cursor, 'base64').toString('utf8')
        const parsed: unknown = JSON.parse(decoded)
        if (typeof parsed !== 'object' || parsed === null) return null
        if (
            'offset' in parsed &&
            typeof parsed.offset === 'number' &&
            Number.isSafeInteger(parsed.offset) &&
            parsed.offset >= 0 &&
            parsed.offset <= Number.MAX_SAFE_INTEGER - 10000
        ) {
            const degraded = 'degraded' in parsed && parsed.degraded === true ? true : undefined
            const strategy =
                'strategy' in parsed && isMatchStrategy(parsed.strategy)
                    ? parsed.strategy
                    : undefined
            return {
                offset: parsed.offset,
                ...(degraded === true ? { degraded: true as const } : {}),
                ...(strategy !== undefined ? { strategy } : {}),
            }
        }
        if (
            't' in parsed &&
            'id' in parsed &&
            typeof parsed.t === 'string' &&
            parsed.t.trim() !== '' &&
            typeof parsed.id === 'number' &&
            Number.isSafeInteger(parsed.id) &&
            parsed.id > 0
        ) {
            return { t: parsed.t, id: parsed.id }
        }
        return null
    } catch (error) {
        logger.debug('Invalid pagination cursor', {
            module: 'cursor',
            error: error instanceof Error ? error.message : String(error),
        })
        return null
    }
}
