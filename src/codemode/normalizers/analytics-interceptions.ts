/**
 * Analytics Tool Argument Interceptions & Synonym Healing
 *
 * [BOUNDARY] Host-side analytics argument normalizer imported by `domain-tool-interceptions.ts`; keep dependency-light and side-effect-free.
 */

import {
    CROSS_PROJECT_METHOD_NAMES,
    STATISTICS_METHOD_NAMES,
} from './domain-tool-method-sets.js'

const ANALYTICS_FORBIDDEN_KEYS = [
    'q',
    'query',
    'search',
    'text',
    'message',
    'description',
    'path',
    'keep',
    'mode',
] as const

const STATISTICS_HINT_KEYS = ['time', 'timeframe', 'period'] as const

const STATISTICS_GROUP_BY_SYNONYMS: Readonly<Record<string, 'day' | 'week' | 'month'>> = {
    day: 'day',
    week: 'week',
    month: 'month',
    daily: 'day',
    weekly: 'week',
    monthly: 'month',
    all: 'month',
    // entriesByType is always included in get_statistics output; heal common dimension hallucination
    type: 'week',
    entry_type: 'week',
    entrytype: 'week',
}

function analyticsValidationErr(
    error: string,
    suggestion: string
): { error: Record<string, unknown> } {
    return {
        error: {
            success: false,
            error,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            suggestion,
            recoverable: true,
        },
    }
}

/** Resolve canonical `group_by` values and documented synonyms while preserving invalid strings. */
function resolveStatisticsGroupByToken(raw: string): string {
    const trimmed = raw.trim()
    const lower = trimmed.toLowerCase()
    if (Object.hasOwn(STATISTICS_GROUP_BY_SYNONYMS, lower)) {
        return STATISTICS_GROUP_BY_SYNONYMS[lower] ?? trimmed
    }
    return trimmed
}

function collectAgreedHintGroupBy(
    rawObj: Record<string, unknown>
): { hasHints: false } | { hasHints: true; targetGroupBy: string } | { preserveForStrictError: true } {
    const resolvedHints: string[] = []
    for (const hintKey of STATISTICS_HINT_KEYS) {
        const hintVal = rawObj[hintKey]
        if (hintVal === undefined) continue
        if (typeof hintVal !== 'string' || hintVal.trim() === '') {
            return { preserveForStrictError: true }
        }
        resolvedHints.push(resolveStatisticsGroupByToken(hintVal))
    }
    const targetGroupBy = resolvedHints[0]
    if (targetGroupBy === undefined) {
        return { hasHints: false }
    }
    if (resolvedHints.some((val) => val !== targetGroupBy)) {
        return { preserveForStrictError: true }
    }
    return { hasHints: true, targetGroupBy }
}

/**
 * Normalize `get_statistics`, `team_get_statistics`, and `get_cross_project_insights` inputs
 * while preserving conflicting, blank, non-string, or unrecognized hint values so strict
 * handler schemas fail closed with `VALIDATION_ERROR`.
 */
export function applyAnalyticsInterceptions(
    methodName: string,
    rawObj: Record<string, unknown>,
    alreadyCloned = false
): { obj: Record<string, unknown> } | { error: Record<string, unknown> } {
    if (ANALYTICS_FORBIDDEN_KEYS.some((k) => rawObj[k] !== undefined)) {
        return analyticsValidationErr(
            `${methodName} does not support search queries, content parameters, or modes. It returns analytical data.`,
            'Remove these parameters. Use search_entries or team_search if you want to find specific content.'
        )
    }

    if (CROSS_PROJECT_METHOD_NAMES.has(methodName) && rawObj['limit'] !== undefined) {
        return analyticsValidationErr(
            'get_cross_project_insights does not accept a limit parameter. It analyzes all projects.',
            'Remove the limit parameter.'
        )
    }

    if (!STATISTICS_METHOD_NAMES.has(methodName)) {
        return { obj: rawObj }
    }

    const hintResolution = collectAgreedHintGroupBy(rawObj)
    if ('preserveForStrictError' in hintResolution) {
        return { obj: rawObj }
    }

    const existingGroupBy = rawObj['group_by']
    if (hintResolution.hasHints) {
        if (existingGroupBy !== undefined) {
            if (typeof existingGroupBy !== 'string') {
                return { obj: rawObj }
            }
            if (resolveStatisticsGroupByToken(existingGroupBy) !== hintResolution.targetGroupBy) {
                return { obj: rawObj }
            }
        }
        const obj = alreadyCloned ? rawObj : { ...rawObj }
        delete obj['time']
        delete obj['timeframe']
        delete obj['period']
        obj['group_by'] = hintResolution.targetGroupBy
        return { obj }
    }

    if (typeof existingGroupBy === 'string') {
        const mapped = resolveStatisticsGroupByToken(existingGroupBy)
        if (mapped !== existingGroupBy) {
            const obj = alreadyCloned ? rawObj : { ...rawObj }
            obj['group_by'] = mapped
            return { obj }
        }
    }

    return { obj: rawObj }
}
