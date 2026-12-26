/**
 * Entry and search argument interceptions for Code Mode normalization.
 * [INVARIANT] Preserves `deferTeamProjectCheck` ordering, enforces cross-project team flag-search restrictions,
 * and copies on write before delegating to `applyBatchAndMutationInterceptions`.
 */

import { healIncludeArchivedField } from '../../handlers/tools/schemas/hallucination-healer-fields.js'
import { isRecord, sanitizeValidationToken } from './shared-utils.js'
import {
    applyBatchAndMutationInterceptions,
    batchValidationError as validationError,
} from './batch-mutation-interceptions.js'

const SEARCH_METHODS = new Set([
    'search_entries', 'searchEntries', 'team_search', 'teamSearch',
    'search_by_date_range', 'searchByDateRange', 'team_search_by_date_range', 'teamSearchByDateRange',
    'semantic_search', 'semanticSearch', 'team_semantic_search', 'teamSemanticSearch',
    'cross_team_search', 'crossTeamSearch',
])

const EXACT_MATCH_SEARCH_METHODS = new Set([
    'search_entries', 'searchEntries', 'team_search', 'teamSearch',
    'search_by_date_range', 'searchByDateRange', 'team_search_by_date_range', 'teamSearchByDateRange',
    'cross_team_search', 'crossTeamSearch',
])

const SINGLE_ID_METHODS = new Set([
    'delete_entry', 'deleteEntry', 'restore_entry', 'restoreEntry',
    'get_entry_by_id', 'getEntryById', 'team_get_entry_by_id', 'teamGetEntryById',
    'get_entry_history', 'getEntryHistory', 'add_to_vector_index', 'addToVectorIndex',
    'team_add_to_vector_index', 'teamAddToVectorIndex', 'add_to_index', 'addToIndex',
    'update_entry', 'updateEntry', 'team_update_entry', 'teamUpdateEntry', 'edit', 'update',
    'team_delete_entry', 'teamDeleteEntry', 'delete', 'team_restore_entry', 'teamRestoreEntry',
    'restore', 'team_restore', 'teamRestore',
])

const DATE_RANGE_METHODS = new Set([
    'search_by_date_range', 'searchByDateRange', 'team_search_by_date_range', 'teamSearchByDateRange',
])
const VISUALIZE_RELATIONSHIPS_METHODS = new Set([
    'visualize_relationships', 'visualizeRelationships',
    'team_visualize_relationships', 'teamVisualizeRelationships',
])
const SEARCH_MODE_METHODS = new Set(['search_entries', 'searchEntries', 'team_search', 'teamSearch'])
const DATE_RANGE_FORBIDDEN_KEYS = ['q', 'query', 'text', 'message', 'description', 'keep', 'path'] as const
const SEARCH_QUERY_ALIAS_KEYS = ['q', 'text', 'message', 'description', 'path', 'keep'] as const
const UPDATE_ENTRY_METHODS: ReadonlySet<string> = new Set([
    'update_entry', 'updateEntry', 'team_update_entry', 'teamUpdateEntry',
])
const SINGLE_ID_ARRAY_KEYS = ['ids', 'entry_ids', 'entry_id', 'id'] as const
const SINGLE_ID_FORBIDDEN_KEYS = ['q', 'query', 'mode', 'search'] as const
const POSITIVE_INT_STR_RE = /^[1-9]\d*$/

function applySearchQueryInterception(
    methodName: string,
    obj: Record<string, unknown>
): { obj: Record<string, unknown> } | { error: Record<string, unknown> } {
    healIncludeArchivedField(obj)

    const isDateRange = DATE_RANGE_METHODS.has(methodName)
    if (isDateRange && DATE_RANGE_FORBIDDEN_KEYS.some((k) => obj[k] !== undefined)) {
        return validationError(
            `${methodName} does not support search queries. It only searches by date.`,
            'Use team_search (or search_entries) if you want to search by text, or remove the text/query parameters.'
        )
    }

    for (const alias of SEARCH_QUERY_ALIAS_KEYS) {
        if (obj[alias] !== undefined && obj['query'] === undefined) {
            obj['query'] = obj[alias]
            Reflect.deleteProperty(obj, alias)
        }
    }
    if (obj['start'] !== undefined && obj['start_date'] === undefined) {
        obj['start_date'] = obj['start']
        delete obj['start']
    }
    if (obj['end'] !== undefined && obj['end_date'] === undefined) {
        obj['end_date'] = obj['end']
        delete obj['end']
    }
    if (typeof obj['limit'] === 'string') {
        const trimmed = obj['limit'].trim()
        if (POSITIVE_INT_STR_RE.test(trimmed)) {
            const parsed = Number(trimmed)
            if (Number.isSafeInteger(parsed) && String(parsed) === trimmed) obj['limit'] = parsed
        }
    }
    if (
        (methodName === 'team_search' || methodName === 'teamSearch') &&
        (obj['mode'] === 'fts' || obj['mode'] === 'auto')
    ) {
        delete obj['mode']
    }
    if (!SEARCH_MODE_METHODS.has(methodName) && obj['mode'] !== undefined) {
        return validationError(
            `${methodName} does not support the 'mode' parameter.`,
            'Remove the mode parameter or use search_entries instead.'
        )
    }
    return { obj }
}

function applyExactMatchSearchInterception(
    methodName: string,
    obj: Record<string, unknown>,
    options?: { deferTeamProjectCheck?: boolean }
): { obj: Record<string, unknown> } | { error: Record<string, unknown> } {
    if (obj['exact_match'] !== undefined) {
        const isFuzzy = obj['exact_match'] === false
        obj['fuzzy_match'] = isFuzzy
        if (methodName !== 'cross_team_search' && methodName !== 'crossTeamSearch') obj['auto_correct'] = isFuzzy
        if (
            !(
                (methodName === 'search_entries' || methodName === 'searchEntries') &&
                obj['exact_match'] === true
            )
        ) {
            delete obj['exact_match']
        }
    } else {
        if ('exact_match' in obj) delete obj['exact_match']
        if (obj['fuzzy_match'] === true && obj['auto_correct'] === undefined) {
            if (methodName !== 'cross_team_search' && methodName !== 'crossTeamSearch') obj['auto_correct'] = true
        }
    }

    if (typeof obj['start_date'] === 'string' && (obj['end_date'] === undefined || obj['end_date'] === null || obj['end_date'] === '')) {
        obj['end_date'] = new Date().toISOString().split('T')[0]
    }
    if (
        DATE_RANGE_METHODS.has(methodName) &&
        typeof obj['end_date'] === 'string' &&
        obj['end_date'].trim() !== '' &&
        (obj['start_date'] === undefined || obj['start_date'] === null || obj['start_date'] === '')
    ) {
        obj['start_date'] = '1970-01-01'
    }

    const hasConcreteWorkspace =
        typeof obj['workspace_id'] === 'string' &&
        obj['workspace_id'].trim() !== '' &&
        obj['workspace_id'].trim() !== '*'
    if (
        options?.deferTeamProjectCheck !== true &&
        !hasConcreteWorkspace &&
        (methodName === 'team_search' || methodName === 'teamSearch' || methodName === 'team_search_by_date_range' || methodName === 'teamSearchByDateRange') &&
        obj['project_number'] == null
    ) {
        const tags = Array.isArray(obj['tags']) ? obj['tags'] : undefined
        const entryType = typeof obj['entry_type'] === 'string' ? obj['entry_type'] : undefined
        const isFlagSearch = Boolean(tags && tags.length > 0 && tags.every((t) => typeof t === 'string' && t.startsWith('flag:'))) || entryType === 'flag'
        if (!isFlagSearch) {
            const label =
                methodName === 'team_search_by_date_range' || methodName === 'teamSearchByDateRange'
                    ? 'Cross-project team date range searches'
                    : 'Cross-project team searches'
            return validationError(
                `${label} are only permitted for flags. Provide a project_number or filter by entry_type="flag" or flag:* tags.`,
                'Provide a project_number, or use tags starting with "flag:" or entry_type="flag"'
            )
        }
    }
    return { obj }
}

function checkTwoArgIdConflict(
    obj: Record<string, unknown>,
    positionalId: number,
    methodName: string
): { error: Record<string, unknown> } | undefined {
    for (const key of ['entry_id', 'entryId', 'id'] as const) {
        if (!Object.hasOwn(obj, key) || obj[key] === undefined) continue
        const val = obj[key]
        const numeric =
            typeof val === 'number'
                ? val
                : typeof val === 'string' && /^[1-9]\d*$/.test(val.trim())
                  ? Number(val.trim())
                  : NaN
        if (!Number.isSafeInteger(numeric) || numeric !== positionalId) {
            return validationError(
                `${methodName} received conflicting entry_id values (${String(positionalId)} vs ${typeof val === 'string' || typeof val === 'number' ? String(val) : typeof val}).`,
                'Remove the duplicate ID field from the second argument or ensure it matches the first argument.'
            )
        }
    }
    return undefined
}

function normalizeTwoArgUpdateEntry(
    methodName: string,
    args: unknown[]
): { args: unknown[] } | { error: Record<string, unknown> } {
    if (
        (methodName === 'update_entry' ||
            methodName === 'updateEntry' ||
            methodName === 'team_update_entry' ||
            methodName === 'teamUpdateEntry') &&
        args.length === 2 &&
        (typeof args[0] === 'number' || typeof args[0] === 'string') &&
        isRecord(args[1])
    ) {
        if (typeof args[0] === 'string') {
            const trimmed = args[0].trim()
            const digits = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
            if (!/^[1-9]\d*$/.test(digits)) {
                // eslint-disable-next-line no-control-regex -- strip C0/C1 control chars from echoed validation token
                const safeToken = args[0].replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 64)
                return validationError(
                    `${methodName} requires a numeric entry_id, but received a non-numeric string ('${safeToken}'). Journal entries use auto-incrementing integer IDs.`,
                    'Provide a positive integer ID.'
                )
            }
            const parsed = Number(digits)
            if (!Number.isSafeInteger(parsed) || String(parsed) !== digits) {
                // eslint-disable-next-line no-control-regex -- strip C0/C1 control chars from echoed validation token
                const safeToken = args[0].replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 64)
                return validationError(
                    `${methodName} received an out-of-range entry_id ('${safeToken}').`,
                    'Provide a safe positive integer ID.'
                )
            }
            const conflict = checkTwoArgIdConflict(args[1], parsed, methodName)
            if (conflict !== undefined) return conflict
            return { args: [{ ...args[1], entry_id: parsed }] }
        }
        if (Number.isSafeInteger(args[0]) && args[0] > 0) {
            const conflict = checkTwoArgIdConflict(args[1], args[0], methodName)
            if (conflict !== undefined) return conflict
            return { args: [{ ...args[1], entry_id: args[0] }] }
        }
        return validationError(
            `${methodName} requires a finite safe integer entry_id.`,
            'Provide a positive integer ID.'
        )
    }
    return { args }
}

function needsSearchQueryClone(methodName: string, obj: Record<string, unknown>): boolean {
    if (
        obj['is_archived'] !== undefined ||
        obj['isArchived'] !== undefined ||
        obj['archived'] !== undefined ||
        obj['includeArchived'] !== undefined ||
        obj['start'] !== undefined ||
        obj['end'] !== undefined ||
        typeof obj['limit'] === 'string'
    ) {
        return true
    }
    if ((methodName === 'team_search' || methodName === 'teamSearch') && (obj['mode'] === 'fts' || obj['mode'] === 'auto')) {
        return true
    }
    return SEARCH_QUERY_ALIAS_KEYS.some((k) => obj[k] !== undefined)
}

function needsExactMatchClone(obj: Record<string, unknown>): boolean {
    return (
        'exact_match' in obj ||
        (obj['fuzzy_match'] === true && obj['auto_correct'] === undefined) ||
        typeof obj['start_date'] === 'string' ||
        typeof obj['end_date'] === 'string'
    )
}

export function applyEntryAndSearchInterceptions(
    methodName: string,
    args: unknown[],
    options?: { deferTeamProjectCheck?: boolean; alreadyCloned?: boolean }
): { args: unknown[] } | { error: Record<string, unknown> } {
    let cloned = options?.alreadyCloned === true
    if (SEARCH_METHODS.has(methodName) && args.length === 1 && isRecord(args[0])) {
        const raw = args[0]
        const isDateRange = DATE_RANGE_METHODS.has(methodName)
        if (isDateRange && DATE_RANGE_FORBIDDEN_KEYS.some((k) => raw[k] !== undefined)) {
            return validationError(
                `${methodName} does not support search queries. It only searches by date.`,
                'Use team_search (or search_entries) if you want to search by text, or remove the text/query parameters.'
            )
        }
        if (isDateRange && raw['offset'] !== undefined) {
            return validationError(
                `🛠️ AUTONOMOUS HEALING: ${methodName} uses cursor pagination ('cursor'), not 'offset'.`,
                "Pass the 'next_cursor' value returned by the previous page as 'cursor' (or narrow 'start_date'/'end_date')."
            )
        }
        if (!SEARCH_MODE_METHODS.has(methodName) && raw['mode'] !== undefined) {
            return validationError(
                `${methodName} does not support the 'mode' parameter.`,
                'Remove the mode parameter or use search_entries instead.'
            )
        }
        if (cloned || needsSearchQueryClone(methodName, raw)) {
            const target = cloned ? raw : { ...raw }
            cloned = true
            const searchRes = applySearchQueryInterception(methodName, target)
            if ('error' in searchRes) return searchRes
            args[0] = searchRes.obj
        }
    }

    if (EXACT_MATCH_SEARCH_METHODS.has(methodName) && args.length === 1 && isRecord(args[0])) {
        const raw = args[0]
        if (cloned || needsExactMatchClone(raw)) {
            const target = cloned ? raw : { ...raw }
            cloned = true
            const exactRes = applyExactMatchSearchInterception(methodName, target, options)
            if ('error' in exactRes) return exactRes
            args[0] = exactRes.obj
        } else if (options?.deferTeamProjectCheck !== true) {
            const exactCheck = applyExactMatchSearchInterception(methodName, raw, options)
            if ('error' in exactCheck) return exactCheck
        }
    }

    if (VISUALIZE_RELATIONSHIPS_METHODS.has(methodName) && args.length === 1 && isRecord(args[0])) {
        const raw = args[0]
        if (
            typeof raw['format'] === 'string' &&
            raw['format'].length <= 32 &&
            raw['format'].trim().toLowerCase() === 'json'
        ) {
            const target = cloned ? raw : { ...raw }
            target['format'] = 'edges'
            args[0] = target
        }
        return { args }
    }

    if (SINGLE_ID_METHODS.has(methodName)) {
        const singleRes = applySingleIdInterception(methodName, args, cloned)
        if ('error' in singleRes) return singleRes
        args = singleRes.args
    }

    const twoArgRes = normalizeTwoArgUpdateEntry(methodName, args)
    if ('error' in twoArgRes) return twoArgRes

    return applyBatchAndMutationInterceptions(methodName, twoArgRes.args, cloned)
}

function interceptRecordSingleId(
    methodName: string,
    obj: Record<string, unknown>
): { error: Record<string, unknown> } | undefined {
    if (SINGLE_ID_ARRAY_KEYS.some((k) => Array.isArray(obj[k]))) {
        return validationError(
            `${methodName} only accepts a single entry_id. To process multiple entries, use the batch equivalent.`,
            'Use a batch method (e.g. batch_delete_entries) or pass { entry_id: number }'
        )
    }
    const isUpdateEntryMethod = UPDATE_ENTRY_METHODS.has(methodName)
    const hasExplicitId =
        obj['entry_id'] !== undefined || obj['entryId'] !== undefined || obj['id'] !== undefined
    const idVal =
        obj['entry_id'] ?? obj['entryId'] ?? obj['id'] ?? (isUpdateEntryMethod ? undefined : obj['path'] ?? obj['keep'])
    if (idVal === undefined) {
        if (
            (methodName === 'get_entry_by_id' || methodName === 'getEntryById') &&
            typeof obj['uri'] === 'string' &&
            obj['uri'].trim().startsWith('memory://')
        ) {
            return undefined
        }
        return validationError(`${methodName} requires an 'entry_id' parameter.`, 'Provide { entry_id: number, ... } as the argument')
    }
    if (!isUpdateEntryMethod && !hasExplicitId) {
        for (const k of ['path', 'keep']) {
            if (obj[k] !== undefined && obj['entry_id'] === undefined) {
                obj['entry_id'] = obj[k]
                Reflect.deleteProperty(obj, k)
            }
        }
    }
    if (SINGLE_ID_FORBIDDEN_KEYS.some((k) => obj[k] !== undefined) && !isUpdateEntryMethod) {
        return validationError(
            `${methodName} does not support q, query, search, or mode parameters. It operates on a single entry by entry_id.`,
            'Remove these parameters. Provide only the entry_id.'
        )
    }
    if (typeof idVal === 'string') {
        const trimmedId = idVal.trim()
        const parsedId = /^[1-9]\d*$/.test(trimmedId) ? Number(trimmedId) : Number.NaN
        if (!Number.isSafeInteger(parsedId) || String(parsedId) !== trimmedId) {
            return validationError(
                `${methodName} requires a numeric entry_id, but received a non-numeric or unsafe ID ('${sanitizeValidationToken(idVal)}'). Journal entries use auto-incrementing integer IDs.`,
                'Provide a canonical positive integer ID.'
            )
        }
    }
    return undefined
}

function interceptPrimitiveSingleId(
    methodName: string,
    raw: number | string
): { entry_id: number } | { error: Record<string, unknown> } {
    const strArg = typeof raw === 'string' ? raw.trim() : undefined
    const parsedArg =
        typeof raw === 'number'
            ? raw
            : strArg !== undefined && /^[1-9]\d*$/.test(strArg)
              ? Number(strArg)
              : Number.NaN
    if (
        Number.isSafeInteger(parsedArg) &&
        parsedArg > 0 &&
        (strArg === undefined || String(parsedArg) === strArg)
    ) {
        return { entry_id: parsedArg }
    }
    return validationError(
        `${methodName} requires a numeric entry_id, but received an invalid ID ('${sanitizeValidationToken(String(raw))}'). Journal entries use auto-incrementing integer IDs.`,
        'Provide a canonical positive integer ID.'
    )
}

function applySingleIdInterception(
    methodName: string,
    args: unknown[],
    alreadyCloned = false
): { args: unknown[] } | { error: Record<string, unknown> } {
    if (args.length === 0) {
        return validationError(`${methodName} requires an 'entry_id' parameter.`, 'Provide { entry_id: number } as the argument')
    }
    if (args.length !== 1) return { args }

    if (Array.isArray(args[0])) {
        return validationError(
            `${methodName} only accepts a single entry. To process multiple entries, use the batch equivalent (e.g., batch_delete_entries).`,
            'Use a batch method or pass a single object like { entry_id: number }'
        )
    }
    if (isRecord(args[0])) {
        const raw = args[0]
        const needsClone =
            alreadyCloned ||
            typeof raw['entry_id'] === 'string' ||
            typeof raw['entryId'] === 'string' ||
            typeof raw['id'] === 'string' ||
            (!UPDATE_ENTRY_METHODS.has(methodName) &&
                raw['entry_id'] === undefined &&
                raw['entryId'] === undefined &&
                raw['id'] === undefined &&
                (raw['path'] !== undefined || raw['keep'] !== undefined))
        const target = needsClone && !alreadyCloned ? { ...raw } : raw
        const recordErr = interceptRecordSingleId(methodName, target)
        if (recordErr !== undefined) return recordErr
        if (target !== raw) args[0] = target
    } else if (typeof args[0] === 'number' || typeof args[0] === 'string') {
        const coerced = interceptPrimitiveSingleId(methodName, args[0])
        if ('error' in coerced) return coerced
        args[0] = coerced
    }
    return { args }
}
