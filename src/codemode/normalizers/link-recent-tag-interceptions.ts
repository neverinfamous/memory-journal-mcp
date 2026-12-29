/**
 * Link, unlink, recent-entry, and tag-list interceptions for Code Mode normalization.
 * [INTENT] Remaps common relationship/pagination aliases and emits healing guidance on unsupported filter keys.
 * [INVARIANT] Respects `alreadyCloned` so callers never mutate input records in place.
 */

import { healIncludeArchivedField } from '../../handlers/tools/schemas/hallucination-healer-fields.js'
import { hasAnyKey, isRecord, remapKeys } from './shared-utils.js'
import {
    LINK_METHODS,
    RECENT_METHODS,
    TAG_LIST_METHODS,
    UNLINK_METHODS,
} from './domain-tool-method-sets.js'

function validationErr(error: string, suggestion: string): { error: Record<string, unknown> } {
    return { error: { success: false, error, code: 'VALIDATION_ERROR', category: 'validation', suggestion, recoverable: true } }
}

function coerceRecentCursorToOffset(obj: Record<string, unknown>): void {
    if (typeof obj['cursor'] !== 'string') return
    const trimmed = obj['cursor'].trim()
    if (!/^(?:0|[1-9]\d*)$/.test(trimmed)) return
    const parsed = Number(trimmed)
    if (!Number.isSafeInteger(parsed) || String(parsed) !== trimmed) return
    const existingOffset = obj['offset']
    if (existingOffset === undefined) {
        obj['offset'] = parsed
        Reflect.deleteProperty(obj, 'cursor')
        return
    }
    const offsetStr =
        typeof existingOffset === 'string' || typeof existingOffset === 'number'
            ? String(existingOffset).trim()
            : undefined
    if (offsetStr === trimmed) {
        Reflect.deleteProperty(obj, 'cursor')
    }
}

function handleRecentIncludeTeam(
    methodName: string,
    raw: Record<string, unknown>,
    alreadyCloned: boolean
): { obj?: Record<string, unknown>; error?: Record<string, unknown> } {
    const hasSnake = Object.hasOwn(raw, 'include_team')
    const hasCamel = Object.hasOwn(raw, 'includeTeam')
    if (!hasSnake && !hasCamel) return {}
    if (hasSnake && hasCamel && raw['include_team'] !== raw['includeTeam']) {
        return validationErr(
            `🛠️ AUTONOMOUS HEALING: Conflicting 'include_team' and 'includeTeam' values passed to ${methodName}.`,
            'Remove include_team/includeTeam; get_recent_entries is personal-only and team_get_recent is team-only.'
        )
    }
    const includeTeamVal = hasSnake ? raw['include_team'] : raw['includeTeam']
    const isTeamRecent = methodName === 'team_get_recent' || methodName === 'teamGetRecent'
    if (isTeamRecent && includeTeamVal !== true) {
        return validationErr(
            '🛠️ AUTONOMOUS HEALING: team_get_recent only returns team journal entries and does not support that include_team value.',
            'Use get_recent_entries for personal entries, or search_entries({ include_team: true }) to query both personal and team databases.'
        )
    }
    if (!isTeamRecent && includeTeamVal !== false) {
        return validationErr(
            '🛠️ AUTONOMOUS HEALING: get_recent_entries only returns personal journal entries and does not support include_team.',
            'Use team_get_recent for team entries, or search_entries({ include_team: true }) to query both personal and team databases.'
        )
    }
    const obj = alreadyCloned ? raw : { ...raw }
    if (hasSnake) Reflect.deleteProperty(obj, 'include_team')
    if (hasCamel) Reflect.deleteProperty(obj, 'includeTeam')
    return { obj }
}

export function applyEntryLinkRecentTagInterceptions(
    methodName: string,
    args: unknown[],
    alreadyCloned = false
): { args: unknown[] } | { error: Record<string, unknown> } {
    if (args.length !== 1 || !isRecord(args[0])) return { args }
    const raw = args[0]
    if (LINK_METHODS.has(methodName)) {
        if (hasAnyKey(raw, ['source', 'from', 'source_id', 'from_id', 'source_entry_id', 'target', 'to', 'target_id', 'to_id', 'target_entry_id', 'dest', 'type', 'rel', 'notes', 'message', 'text'])) {
            const obj = alreadyCloned ? raw : { ...raw }
            args[0] = obj
            remapKeys(obj, ['source', 'from', 'source_id', 'from_id', 'source_entry_id'], 'from_entry_id')
            remapKeys(obj, ['target', 'to', 'target_id', 'to_id', 'target_entry_id', 'dest'], 'to_entry_id')
            remapKeys(obj, ['type', 'rel'], 'relationship_type')
            remapKeys(obj, ['notes', 'message', 'text'], 'description')
        }
    } else if (UNLINK_METHODS.has(methodName)) {
        if (hasAnyKey(raw, ['source', 'from', 'source_id', 'from_id', 'source_entry_id', 'target', 'to', 'target_id', 'to_id', 'target_entry_id', 'dest', 'type', 'rel'])) {
            const obj = alreadyCloned ? raw : { ...raw }
            args[0] = obj
            remapKeys(obj, ['source', 'from', 'source_id', 'from_id', 'source_entry_id'], 'from_entry_id')
            remapKeys(obj, ['target', 'to', 'target_id', 'to_id', 'target_entry_id', 'dest'], 'to_entry_id')
            remapKeys(obj, ['type', 'rel'], 'relationship_type')
        }
    } else if (RECENT_METHODS.has(methodName)) {
        if (hasAnyKey(raw, ['q', 'query', 'search'])) {
            return validationErr(
                `${methodName} does not support search queries. It only returns the most recent entries.`,
                'To search for specific text, use team_search (or search_entries) instead.'
            )
        }
        if (hasAnyKey(raw, ['entry_type', 'entryType', 'tags', 'tag'])) {
            return validationErr(
                `🛠️ AUTONOMOUS HEALING: ${methodName} does not support entry_type or tags filtering. It only returns the most recent entries.`,
                'To filter by entry_type or tags, use search_entries (or team_search) instead.'
            )
        }
        const teamRes = handleRecentIncludeTeam(methodName, raw, alreadyCloned)
        if (teamRes.error !== undefined) return { error: teamRes.error }
        let obj = teamRes.obj
        if (obj !== undefined) args[0] = obj
        if (hasAnyKey(raw, ['include_archived', 'includeArchived', 'is_archived', 'isArchived', 'archived', 'cursor', 'keep'])) {
            obj ??= alreadyCloned ? raw : { ...raw }
            args[0] = obj
            healIncludeArchivedField(obj)
            coerceRecentCursorToOffset(obj)
            remapKeys(obj, ['keep'], 'limit')
        }
    } else if (TAG_LIST_METHODS.has(methodName)) {
        if (hasAnyKey(raw, ['q', 'query', 'search', 'path', 'mode', 'keep'])) {
            return validationErr(`${methodName} does not support search queries, path, mode, or keep. It returns all tags.`, 'Remove these parameters.')
        }
    }
    return { args }
}
