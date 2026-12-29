/**
 * Shared parameter normalization utilities, alias maps, and content healers.
 */

import { createNullProtoRecord, isRecord } from '../../utils/type-guards.js'
import { normalizeRelaxedJsonString } from './relaxed-json.js'
import {
    checkJsonStringStructuralBounds,
    MAX_CONTEXT_JSON_DEPTH,
    MAX_CONTEXT_JSON_ELEMENTS,
} from '../shared-context-parsers.js'

export { isRecord }

type NormalizerDebugLogger = (message: string, context?: Record<string, unknown>) => void
let normalizerDebugLogger: NormalizerDebugLogger | undefined

/**
 * Register a host-side debug logger for normalizer parse warnings.
 * [BOUNDARY] Avoids pulling `logger.ts` / `security-utils.ts` into Code Mode worker bundles.
 */
export function setNormalizerDebugLogger(fn: NormalizerDebugLogger | undefined): void {
    normalizerDebugLogger = fn
}

export function logNormalizerDebug(message: string, context?: Record<string, unknown>): void {
    normalizerDebugLogger?.(message, context)
}

export function sanitizeValidationToken(raw: string, maxLen = 64): string {
    if (maxLen <= 0) return ''
    let out = ''
    for (let i = 0; i < raw.length && out.length < maxLen; i++) {
        const code = raw.charCodeAt(i)
        if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
            continue
        }
        out += raw.charAt(i)
    }
    return out
}

export function safeString(val: unknown): string {
    if (typeof val === 'string') return val
    if (typeof val === 'number' || typeof val === 'boolean') return String(val)
    if (typeof val === 'object' && val !== null) {
        try {
            return JSON.stringify(val, null, 2)
        } catch {
            return ''
        }
    }
    return ''
}

/**
 * Known parameter alias map for common agent hallucinations.
 * Maps hallucinated parameter names to their canonical equivalents.
 * Only applied when the canonical name is not already present.
 */
export const PARAM_ALIASES: Record<string, string> = createNullProtoRecord<string>({
    text: 'content',
    body: 'content',
    note: 'content',
    title: 'content',
    entry: 'entry_id',
    q: 'query',
    issue: 'issue_number',
    pr: 'pr_number',
    pr_id: 'pr_number',
    project: 'project_number',
    project_id: 'project_number',
    project_name: 'project_number',
    projectName: 'project_number',
    proj: 'project_number',
    milestone_id: 'milestone_number',
    issue_id: 'issue_number',
    pull_request_id: 'pr_number',
    pull_number: 'pr_number',
    user: 'target_user',
    assignee: 'target_user',
    repo_name: 'repo',
    version: 'expected_version',
    search: 'query',
    term: 'query',
    keyword: 'query',
    source: 'source_tag',
    target: 'target_tag',
    from: 'from_entry_id',
    to: 'to_entry_id',
    kind: 'entry_type',
    format_type: 'format',
    comment: 'resolution',
    resolution_comment: 'resolution',
    severity: 'flag_type',
    sort: 'sort_by',
    order_by: 'sort_by',
    order: 'sort_by',
    keep: 'keep_count',
    path: 'source_dir',
    impactScore: 'impact_score',
    trustScore: 'trust_score',
    validationStatus: 'validation_status',
})

/**
 * Common hallucinated entry types -> canonical types.
 * [INVARIANT] Single source of truth for Code Mode entry-type aliasing (`key-normalizer`,
 * `key-normalizer-postprocess`, `entry-mutation-synthesis`, and `generic-interceptions-fastpath`).
 */
export const ENTRY_TYPE_ALIASES: Record<string, string> = createNullProtoRecord<string>({
    'session-summary': 'retrospective',
    'session_summary': 'retrospective',
    'team-session-summary': 'retrospective',
    'team_session_summary': 'retrospective',
    'team session summary': 'retrospective',
    'summary': 'retrospective',
    'bug': 'bug_fix',
    'bugfix': 'bug_fix',
    'bug-fix': 'bug_fix',
    'hotfix': 'bug_fix',
    'defect': 'bug_fix',
    'feature': 'feature_implementation',
    'meeting': 'meeting_notes',
    'note': 'technical_note',
    'technical-note': 'technical_note',
    'technical': 'technical_note',
    'documentation': 'technical_note',
    'chore': 'technical_note',
    'refactor': 'technical_note',
    'fix': 'technical_note',
    'reflection': 'personal_reflection',
    'decision': 'project_decision',
    'review': 'code_review',
    'code': 'technical_note',
    'coding': 'technical_note',
    'progress': 'development_note',
    'status': 'development_note',
    'development': 'development_note',
    'update': 'development_note',
    'test': 'system_integration_test',
    'testing': 'system_integration_test',
    'task': 'technical_note',
})

export { TAG_ALIASES } from '../../types/entities.js'

const DEDUP_ACCOMPLISHED_RE = /^#+\s+Accomplished/gim
const DEDUP_UNFINISHED_RE = /^#+\s+Unfinished \/ Blocked/gim
const DEDUP_CONTEXT_RE = /^#+\s+Context for Next Session/gim
const DEDUP_COMMITS_RE = /^#+\s+Commits/gim
const HAS_ACCOMPLISHED_HEADING_RE = /^#+\s+Accomplished/im
const HAS_UNFINISHED_HEADING_RE = /^#+\s+Unfinished \/ Blocked/im
const HAS_CONTEXT_HEADING_RE = /^#+\s+Context for Next Session/im
const HAS_COMMITS_HEADING_RE = /^#+\s+Commits/im

const CANONICAL_LEVEL_ONLY_MAP = new Map<string, string>([
    ['accomplished', '## Accomplished'],
    ['unfinished / blocked', '## Unfinished / Blocked'],
    ['context for next session', '## Context for Next Session'],
    ['commits', '## Commits'],
])
const LEVEL_ONLY_HEADING_RE =
    /^(#|#{3,})\s+(Accomplished|Unfinished \/ Blocked|Context for Next Session|Commits)\s*$/gim

const SYNONYM_AND_LEVEL_MAP = new Map<string, string>([
    ['accomplished', '## Accomplished'],
    ['accomplishments', '## Accomplished'],
    ['completed', '## Accomplished'],
    ['done', '## Accomplished'],
    ['what i did', '## Accomplished'],
    ['what we did', '## Accomplished'],
    ['unfinished / blocked', '## Unfinished / Blocked'],
    ['unfinished', '## Unfinished / Blocked'],
    ['blockers', '## Unfinished / Blocked'],
    ['blocked', '## Unfinished / Blocked'],
    ['context for next session', '## Context for Next Session'],
    ['next session', '## Context for Next Session'],
    ['context', '## Context for Next Session'],
    ['next steps', '## Context for Next Session'],
    ['commits', '## Commits'],
    ['commit history', '## Commits'],
    ['git commits', '## Commits'],
])
const SYNONYM_AND_LEVEL_HEADING_RE =
    /^(#+)\s+(Accomplishments|Completed|Done|What I did|What we did|Accomplished|Blockers|Unfinished(?:\s*\/\s*)?Blocked|Blocked|Next Session|Context for Next Session|Context|Next steps|Commit History|Git Commits|Commits)\s*$/gim

const ANY_COLLAPSE_NONE_RE =
    /(?:^#+[ \t]+(?:Accomplished|Unfinished \/ Blocked|Context for Next Session|Commits)[ \t]*\r?\n-[ \t]*(?:None\.?[ \t]*)?(?:\r?\n|$)){2,}/im
const ACCOMPLISHED_LIKE_HEADER_RE =
    /^#+\s+(?:Accomplished|Accomplishments|Completed|Done|What I did|What we did)\b/im

/** True when markdown content includes a canonical or synonym Accomplished H1+ heading. */
export function hasAccomplishedLikeHeader(content: string): boolean {
    return ACCOMPLISHED_LIKE_HEADER_RE.test(content)
}

const COLLAPSE_ACCOMPLISHED_RE = /(?:^#+[ \t]+Accomplished[ \t]*\r?\n-[ \t]*(?:None\.?[ \t]*)?(?:\r?\n|$)){2,}/gim
const COLLAPSE_UNFINISHED_RE = /(?:^#+[ \t]+Unfinished \/ Blocked[ \t]*\r?\n-[ \t]*(?:None\.?[ \t]*)?(?:\r?\n|$)){2,}/gim
const COLLAPSE_CONTEXT_RE = /(?:^#+[ \t]+Context for Next Session[ \t]*\r?\n-[ \t]*(?:None\.?[ \t]*)?(?:\r?\n|$)){2,}/gim
const COLLAPSE_COMMITS_RE = /(?:^#+[ \t]+Commits[ \t]*\r?\n-[ \t]*(?:None\.?[ \t]*)?(?:\r?\n|$)){2,}/gim

const REQUIRED_PERIOD_HEADERS: readonly { header: string; testRe: RegExp }[] = [
    { header: '## Accomplished', testRe: /#+\s+Accomplished/i },
    { header: '## Unfinished / Blocked', testRe: /#+\s+Unfinished\s*\/\s*Blocked/i },
    { header: '## Context for Next Session', testRe: /#+\s+Context\s*for\s*Next\s*Session/i },
    { header: '## Commits', testRe: /#+\s+Commits/i },
]

function deduplicateSectionHeader(str: string, headerRe: RegExp): string {
    let count = 0
    headerRe.lastIndex = 0
    return str.replace(headerRe, (match) => {
        count++
        return count === 1 ? match : ''
    })
}

function normalizeSessionHeadings(str: string, normalizeSynonyms: boolean): string {
    const regex = normalizeSynonyms ? SYNONYM_AND_LEVEL_HEADING_RE : LEVEL_ONLY_HEADING_RE
    regex.lastIndex = 0
    return str.replace(regex, (full: string, hashes: string, headingText: string) => {
        const key = headingText.trim().toLowerCase().replace(/\s*\/\s*/, ' / ')
        const canonical = normalizeSynonyms
            ? (SYNONYM_AND_LEVEL_MAP.get(key) ?? CANONICAL_LEVEL_ONLY_MAP.get(key))
            : CANONICAL_LEVEL_ONLY_MAP.get(key)
        if (canonical === undefined) return full
        return hashes === '##' && full === canonical ? full : canonical
    })
}

function hasCanonicalSectionSingle(str: string, header: string): boolean {
    const first = str.indexOf(header)
    return first !== -1 && !str.includes(header, first + header.length)
}

/**
 * Heal mangled, duplicate, or missing section headers in session summary content.
 */
export function healSessionSummaryContent(
    content: string,
    options?: { normalizeSynonyms?: boolean; usePeriodOnNone?: boolean }
): string {
    const normalizeSynonyms = options?.normalizeSynonyms !== false
    let healed = normalizeSessionHeadings(content, normalizeSynonyms)

    const hasAllFourSingle =
        hasCanonicalSectionSingle(healed, '## Accomplished') &&
        hasCanonicalSectionSingle(healed, '## Unfinished / Blocked') &&
        hasCanonicalSectionSingle(healed, '## Context for Next Session') &&
        hasCanonicalSectionSingle(healed, '## Commits')

    if (hasAllFourSingle && !ANY_COLLAPSE_NONE_RE.test(healed)) {
        const trimmed = healed.trim()
        if (
            HAS_ACCOMPLISHED_HEADING_RE.test(trimmed) &&
            HAS_UNFINISHED_HEADING_RE.test(trimmed) &&
            HAS_CONTEXT_HEADING_RE.test(trimmed) &&
            HAS_COMMITS_HEADING_RE.test(trimmed)
        ) {
            return trimmed
        }
    }

    if (ANY_COLLAPSE_NONE_RE.test(healed)) {
        healed = healed.replace(COLLAPSE_ACCOMPLISHED_RE, '## Accomplished\n- None.\n')
        healed = healed.replace(COLLAPSE_UNFINISHED_RE, '## Unfinished / Blocked\n- None.\n')
        healed = healed.replace(COLLAPSE_CONTEXT_RE, '## Context for Next Session\n- None.\n')
        healed = healed.replace(COLLAPSE_COMMITS_RE, '## Commits\n- None.\n')
    }

    healed = deduplicateSectionHeader(healed, DEDUP_ACCOMPLISHED_RE)
    healed = deduplicateSectionHeader(healed, DEDUP_UNFINISHED_RE)
    healed = deduplicateSectionHeader(healed, DEDUP_CONTEXT_RE)
    healed = deduplicateSectionHeader(healed, DEDUP_COMMITS_RE)

    if (options?.usePeriodOnNone === true) {
        for (const { header, testRe } of REQUIRED_PERIOD_HEADERS) {
            if (!testRe.test(healed)) {
                healed += `\n\n${header}\n- None.`
            }
        }
    } else {
        if (!/#+\s+Accomplished/i.test(healed)) healed += '\n\n## Accomplished\n- \n'
        if (!/#+\s+Unfinished \/ Blocked/i.test(healed)) healed += '\n\n## Unfinished / Blocked\n- None\n'
        if (!/#+\s+Context for Next Session/i.test(healed)) healed += '\n\n## Context for Next Session\n- \n'
        if (!/#+\s+Commits/i.test(healed)) healed += '\n\n## Commits\n- None\n'
    }

    return healed.trim()
}

function parseBoundedAutoContextString(trimmed: string): unknown {
    const bounds = checkJsonStringStructuralBounds(
        trimmed,
        MAX_CONTEXT_JSON_DEPTH,
        MAX_CONTEXT_JSON_ELEMENTS
    )
    if (bounds.overDepth || bounds.overElements) {
        logNormalizerDebug('Skipped auto_context JSON exceeding structural bounds', {
            module: 'CodeMode',
            reason: bounds.overDepth ? 'exceeds max depth' : 'exceeds max elements',
        })
        return undefined
    }
    try {
        return JSON.parse(trimmed) as unknown
    } catch {
        const normalized = normalizeRelaxedJsonString(trimmed, false)
        const normBounds = checkJsonStringStructuralBounds(
            normalized,
            MAX_CONTEXT_JSON_DEPTH,
            MAX_CONTEXT_JSON_ELEMENTS
        )
        if (normBounds.overDepth || normBounds.overElements) return undefined
        return JSON.parse(normalized) as unknown
    }
}

/**
 * Heal auto_context 'commits' hallucination (e.g. passing a string instead of an array, or using 'commit_shas').
 */
export function healAutoContext(result: Record<string, unknown>): void {
    if (!('auto_context' in result)) return
    const ac = result['auto_context']
    if (typeof ac === 'string') {
        const trimmed = ac.trim()
        if (!trimmed.startsWith('{')) return
        try {
            const parsed = parseBoundedAutoContextString(trimmed)
            if (!isRecord(parsed)) return
            let changed = false

            for (const alias of ['commit_shas', 'shas', 'commit_sha', 'commitShas']) {
                if (!Object.hasOwn(parsed, alias)) continue
                if (parsed['commits'] === undefined && parsed[alias] !== undefined) {
                    parsed['commits'] = parsed[alias]
                    Reflect.deleteProperty(parsed, alias)
                    changed = true
                } else if (parsed['commits'] === undefined || parsed[alias] === undefined) {
                    Reflect.deleteProperty(parsed, alias)
                    changed = true
                }
            }

            if ('commits' in parsed && typeof parsed['commits'] === 'string') {
                parsed['commits'] = [parsed['commits']]
                changed = true
            }

            if (changed) {
                result['auto_context'] = JSON.stringify(parsed)
            }
        } catch (error) {
            logNormalizerDebug('Failed to parse auto_context JSON during normalization', {
                module: 'CodeMode',
                error: error instanceof Error ? error.message : String(error),
            })
        }
    } else if (isRecord(ac)) {
        let nextAc: Record<string, unknown> | undefined
        for (const alias of ['commit_shas', 'shas', 'commit_sha', 'commitShas']) {
            if (!Object.hasOwn(ac, alias)) continue
            const cur = nextAc ?? ac
            if (cur['commits'] === undefined && cur[alias] !== undefined) {
                nextAc ??= { ...ac }
                nextAc['commits'] = nextAc[alias]
                Reflect.deleteProperty(nextAc, alias)
            } else if (cur['commits'] === undefined || cur[alias] === undefined) {
                nextAc ??= { ...ac }
                Reflect.deleteProperty(nextAc, alias)
            }
        }
        const curCommits = (nextAc ?? ac)['commits']
        if (typeof curCommits === 'string') {
            nextAc ??= { ...ac }
            nextAc['commits'] = [curCommits]
        }
        if (nextAc !== undefined) {
            result['auto_context'] = nextAc
        }
    }
}

const DB_SOURCE_SELECTOR_RE = /^(?:personal|team)$/i
const DB_SOURCE_DISCRIMINATOR_KEYS = ['action', 'operation', 'op', 'tool', 'method', 'function'] as const

/** True when `source` specifies a store (`'personal'` | `'team'`) alongside an entry ID or discriminator. */
export function isDbSourceSelector(
    obj: Record<string, unknown>,
    hasDiscriminator?: boolean
): boolean {
    if (typeof obj['source'] !== 'string' || !DB_SOURCE_SELECTOR_RE.test(obj['source'].trim())) {
        return false
    }
    if (
        obj['entry_id'] !== undefined ||
        obj['entryId'] !== undefined ||
        obj['id'] !== undefined ||
        obj['entry_ids'] !== undefined ||
        obj['entryIds'] !== undefined ||
        obj['ids'] !== undefined
    ) {
        return true
    }
    if (hasDiscriminator !== undefined) return hasDiscriminator
    return DB_SOURCE_DISCRIMINATOR_KEYS.some((k) => obj[k] !== undefined)
}

/** Move the first defined alias key value onto `targetKey` when absent and delete the alias key. */
export function remapKeys(
    obj: Record<string, unknown>,
    fromKeys: readonly string[],
    targetKey: string
): void {
    for (const k of fromKeys) {
        if (obj[k] !== undefined && obj[targetKey] === undefined) {
            obj[targetKey] = obj[k]
            Reflect.deleteProperty(obj, k)
        }
    }
}

/** Return true when any key in `keys` is defined on `obj`. */
export function hasAnyKey(obj: Record<string, unknown>, keys: readonly string[]): boolean {
    return keys.some((k) => obj[k] !== undefined)
}
