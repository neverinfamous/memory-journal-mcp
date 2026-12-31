import {
    classifyControlFlagAlias,
    classifyUseTestDbKey,
} from '../../utils/use-test-db-key.js'
import {
    isRecord,
    healSessionSummaryContent,
    hasAccomplishedLikeHeader,
    sanitizeValidationToken,
} from './shared-utils.js'

const CREATE_METHODS = new Set([
    'create_entry', 'createEntry', 'team_create_entry', 'teamCreateEntry',
    'add_entry', 'addEntry', 'mj_add_entry', 'mjAddEntry',
    'create_journal_entry', 'createJournalEntry', 'insert_entry', 'insertEntry',
])

const SESSION_SUMMARY_METHODS = new Set([
    'create_entry', 'createEntry', 'team_create_entry', 'teamCreateEntry',
    'update_entry', 'updateEntry', 'team_update_entry', 'teamUpdateEntry',
])

export function batchValidationError(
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

function parseNumericBatchId(val: unknown): number | undefined {
    if (typeof val === 'number') {
        return Number.isSafeInteger(val) && val > 0 ? val : undefined
    }
    if (typeof val === 'string') {
        const trimmed = val.trim().replace(/^#/, '')
        if (/^[1-9]\d*$/.test(trimmed)) {
            const parsed = Number(trimmed)
            if (Number.isSafeInteger(parsed) && parsed > 0 && String(parsed) === trimmed) {
                return parsed
            }
        }
    }
    return undefined
}

const BATCH_CREATE_METHODS: ReadonlySet<string> = new Set([
    'batch_create_entries', 'batchCreateEntries', 'team_batch_create_entries', 'teamBatchCreateEntries',
])
const BATCH_UPDATE_METHODS: ReadonlySet<string> = new Set([
    'batch_update_entries', 'batchUpdateEntries', 'team_batch_update_entries', 'teamBatchUpdateEntries',
])
const BATCH_DELETE_METHODS: ReadonlySet<string> = new Set([
    'batch_delete_entries', 'batchDeleteEntries', 'team_batch_delete_entries', 'teamBatchDeleteEntries',
])
const UPDATE_ENTRY_METHODS: ReadonlySet<string> = new Set([
    'update_entry', 'updateEntry', 'team_update_entry', 'teamUpdateEntry',
])
const DELETE_ENTRY_METHODS: ReadonlySet<string> = new Set([
    'delete_entry', 'deleteEntry', 'team_delete_entry', 'teamDeleteEntry',
])
const BATCH_DELETE_ID_ALIASES = ['entryIds', 'ids', 'entry_id', 'entryId', 'id', 'items', 'entries'] as const
const UPDATE_CONTENT_ALIASES = ['text', 'message', 'description'] as const
const UPDATE_FORBIDDEN_KEYS = ['q', 'query', 'path', 'mode', 'search'] as const
const CREATE_CONTENT_ALIASES = [
    'entry', 'text', 'message', 'description', 'body', 'instructions', 'details',
    'notes', 'summary', 'markdown', 'post', 'journal_entry', 'journalEntry', 'entry_text', 'entryText',
] as const
const CREATE_FORBIDDEN_KEYS = ['q', 'query', 'path', 'mode', 'keep', 'search'] as const

function normalizeBatchCreateAndUpdateArgs(
    methodName: string,
    args: unknown[],
    alreadyCloned: boolean
): { error: Record<string, unknown> } | undefined {
    if (BATCH_CREATE_METHODS.has(methodName) && args.length === 1) {
        if (Array.isArray(args[0])) args[0] = { entries: args[0] }
        else if (isRecord(args[0]) && args[0]['entries'] === undefined) {
            if (!Array.isArray(args[0]['items'])) {
                return batchValidationError(`${methodName} requires an 'entries' array.`, 'Provide { entries: [...] } as the argument')
            }
            const obj = alreadyCloned ? args[0] : { ...args[0] }
            obj['entries'] = obj['items']
            Reflect.deleteProperty(obj, 'items')
            args[0] = obj
        }
    }

    if (BATCH_UPDATE_METHODS.has(methodName) && args.length === 1) {
        if (Array.isArray(args[0])) args[0] = { updates: args[0] }
        else if (isRecord(args[0]) && args[0]['updates'] === undefined) {
            const aliasKey = Array.isArray(args[0]['items'])
                ? 'items'
                : Array.isArray(args[0]['entries'])
                  ? 'entries'
                  : undefined
            if (aliasKey === undefined) {
                return batchValidationError(`${methodName} requires an 'updates' array.`, 'Provide { updates: [...] } as the argument')
            }
            const obj = alreadyCloned ? args[0] : { ...args[0] }
            obj['updates'] = obj[aliasKey]
            Reflect.deleteProperty(obj, aliasKey)
            args[0] = obj
        }
    }
    return undefined
}

const MAX_BATCH_DELETE_STRING_TOKENS = 1000

function normalizeBatchDeleteArgs(
    methodName: string,
    args: unknown[],
    alreadyCloned: boolean
): { args: unknown[] } | { error: Record<string, unknown> } {
    if (!BATCH_DELETE_METHODS.has(methodName)) {
        return { args }
    }
    const multiCoerced = args.length > 1 ? args.map(parseNumericBatchId) : []
    if (args.length === 1 && typeof args[0] === 'string') {
        const rawParts = args[0].split(',', MAX_BATCH_DELETE_STRING_TOKENS + 2)
        if (rawParts.length > MAX_BATCH_DELETE_STRING_TOKENS) {
            return batchValidationError(
                `${methodName} exceeds maximum comma-separated ID count (${String(MAX_BATCH_DELETE_STRING_TOKENS)}).`,
                'Provide an array of positive integer entry IDs within the batch limit.'
            )
        }
        const tokens = rawParts
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        const validIds = tokens
            .map(parseNumericBatchId)
            .filter((n): n is number => n !== undefined)
        if (tokens.length === 0 || validIds.length !== tokens.length) {
            return batchValidationError(
                `${methodName} expects positive integer entry IDs, but received invalid value ('${sanitizeValidationToken(args[0])}').`,
                'Provide comma-separated positive integer IDs (e.g., "1, 2, 3") or { entry_ids: [1, 2, 3] }.'
            )
        }
        args[0] = { entry_ids: validIds }
    } else if (args.length === 1 && Array.isArray(args[0])) {
        const coerced = args[0].map(parseNumericBatchId)
        const validIds = coerced.filter((n): n is number => n !== undefined)
        if (validIds.length !== coerced.length) {
            return batchValidationError(
                'batch_delete_entries expects an array of numeric IDs, but received non-numeric values.',
                'Ensure all IDs in the array are numbers or numeric strings.'
            )
        }
        args[0] = { entry_ids: validIds }
    } else if (args.length > 1 && multiCoerced.every((n): n is number => n !== undefined)) {
        args = [{ entry_ids: multiCoerced }]
    } else if (args.length === 1 && isRecord(args[0])) {
        const obj = alreadyCloned ? args[0] : { ...args[0] }
        if (obj['entry_ids'] === undefined) {
            const aliasKey = BATCH_DELETE_ID_ALIASES.find((k) => obj[k] !== undefined)
            if (aliasKey === undefined) {
                return batchValidationError(`${methodName} requires an 'entry_ids' array.`, 'Provide { entry_ids: [...] } as the argument')
            }
            const raw = obj[aliasKey]
            obj['entry_ids'] = Array.isArray(raw) ? raw : [raw]
            for (const k of BATCH_DELETE_ID_ALIASES) {
                if (k === aliasKey || obj[k] === undefined) Reflect.deleteProperty(obj, k)
            }
        }
        if (Array.isArray(obj['entry_ids'])) {
            obj['entry_ids'] = (obj['entry_ids'] as unknown[]).map(
                (item: unknown): unknown => parseNumericBatchId(item) ?? item
            )
        }
        args[0] = obj
    }
    return { args }
}

function normalizeUpdateAndDeleteEntryArgs(
    methodName: string,
    args: unknown[],
    alreadyCloned: boolean
): { error: Record<string, unknown> } | { cloned: boolean } {
    if (UPDATE_ENTRY_METHODS.has(methodName) && args.length === 1 && isRecord(args[0])) {
        const raw = args[0]
        if (UPDATE_FORBIDDEN_KEYS.some((k) => raw[k] !== undefined)) {
            return batchValidationError(
                `${methodName} does not support q, query, search, path, or mode parameters.`,
                'Remove these parameters. Use entry_id and content to update the entry.'
            )
        }
        const needsClone =
            alreadyCloned ||
            raw['version'] !== undefined ||
            raw['keep'] !== undefined ||
            UPDATE_CONTENT_ALIASES.some((a) => raw[a] !== undefined)
        if (!needsClone) return { cloned: false }
        const obj = alreadyCloned ? raw : { ...raw }
        args[0] = obj
        if (obj['version'] !== undefined && obj['expected_version'] === undefined) {
            obj['expected_version'] = obj['version']
            delete obj['version']
        }
        if (typeof obj['keep'] === 'boolean' && obj['is_archived'] === undefined) {
            obj['is_archived'] = !obj['keep']
            delete obj['keep']
        }
        for (const alias of UPDATE_CONTENT_ALIASES) {
            if (obj[alias] !== undefined && obj['content'] === undefined) {
                obj['content'] = obj[alias]
                Reflect.deleteProperty(obj, alias)
            }
        }
        return { cloned: true }
    }

    if (DELETE_ENTRY_METHODS.has(methodName) && args.length === 1 && isRecord(args[0])) {
        const raw = args[0]
        if (!alreadyCloned && (raw['version'] === undefined || raw['expected_version'] !== undefined)) {
            return { cloned: false }
        }
        const obj = alreadyCloned ? raw : { ...raw }
        args[0] = obj
        if (obj['version'] !== undefined && obj['expected_version'] === undefined) {
            obj['expected_version'] = obj['version']
            delete obj['version']
        }
        return { cloned: true }
    }
    return { cloned: alreadyCloned }
}

// [INVARIANT] Spills conflicting use_test_db/control/duplicate keys to useTestDb/entry_<k> so strict validation fails closed; skips prototype keys.
function unwrapNestedEntryObject(obj: Record<string, unknown>): void {
    if (!isRecord(obj['entry'])) return
    const nested = obj['entry']
    delete obj['entry']
    for (const [k, v] of Object.entries(nested)) {
        if (v === undefined) continue
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        const testDbKind = classifyUseTestDbKey(k)
        if (testDbKind === 'overpadded') {
            obj[k] = v
            continue
        }
        if (testDbKind === 'match') {
            const existingKey = Object.keys(obj).find(
                (ok) => classifyUseTestDbKey(ok) === 'match' && obj[ok] !== undefined
            )
            if (existingKey === undefined) {
                obj['use_test_db'] = v
            } else if (typeof v !== 'boolean' || obj[existingKey] !== v) {
                obj[existingKey === 'use_test_db' ? 'useTestDb' : 'use_test_db'] = v
            }
            continue
        }
        const controlKind = classifyControlFlagAlias(k)
        if (controlKind === 'overpadded') {
            obj[k] = v
            continue
        }
        if (controlKind !== 'none') {
            const canonical = controlKind.canonical
            if (obj[canonical] === undefined) {
                obj[canonical] = v
            } else if (obj[canonical] !== v) {
                obj[`entry_${k}`] = v
            }
            continue
        }
        if (obj[k] === undefined) {
            obj[k] = v
        } else if (obj[k] !== v && !Object.hasOwn(obj, `entry_${k}`)) {
            obj[`entry_${k}`] = v
        }
    }
}

function normalizeCreateArgs(
    methodName: string,
    args: unknown[],
    cloned: boolean
): { error: Record<string, unknown> } | { cloned: boolean } {
    if (!CREATE_METHODS.has(methodName) || args.length !== 1 || !isRecord(args[0])) {
        return { cloned }
    }
    const raw = args[0]
    if (CREATE_FORBIDDEN_KEYS.some((k) => raw[k] !== undefined)) {
        return batchValidationError(
            `${methodName} does not support q, query, search, path, mode, or keep parameters. It creates a new journal entry.`,
            'Remove these parameters. Ensure you are providing the "content" of the entry.'
        )
    }
    if (
        raw['auto_context'] !== undefined &&
        typeof raw['auto_context'] !== 'string' &&
        (typeof raw['auto_context'] !== 'object' || raw['auto_context'] === null)
    ) {
        return batchValidationError(
            `${methodName}: auto_context must be a JSON string or plain object (received ${typeof raw['auto_context']}).`,
            'Pass auto_context as a JSON string, e.g. JSON.stringify({ commits: ["<sha>"] }), or as a plain object like { commits: ["<sha>"] }.'
        )
    }
    const needsClone =
        cloned ||
        isRecord(raw['entry']) ||
        CREATE_CONTENT_ALIASES.some((k) => raw[k] !== undefined) ||
        (raw['auto_context'] !== undefined && typeof raw['auto_context'] !== 'string')
    if (!needsClone) return { cloned: false }

    const obj = cloned ? raw : { ...raw }
    args[0] = obj
    unwrapNestedEntryObject(obj)
    for (const aliasKey of CREATE_CONTENT_ALIASES) {
        if (obj[aliasKey] !== undefined) {
            if (obj['content'] === undefined && typeof obj[aliasKey] === 'string') {
                obj['content'] = obj[aliasKey]
                Reflect.deleteProperty(obj, aliasKey)
            } else if (obj['content'] === obj[aliasKey]) {
                Reflect.deleteProperty(obj, aliasKey)
            }
        }
    }
    if (obj['auto_context'] !== undefined && typeof obj['auto_context'] === 'object' && obj['auto_context'] !== null) {
        try {
            obj['auto_context'] = JSON.stringify(obj['auto_context'])
        } catch {
            return batchValidationError(
                `${methodName}: auto_context could not be serialized to JSON. Ensure it is a plain object (e.g. { commits: ['<sha>'] }) or a valid JSON string.`,
                'Pass auto_context as either a JSON string (e.g. JSON.stringify({ commits: [sha] })) or a plain serializable object.'
            )
        }
    }
    return { cloned: true }
}

// [INVARIANT] Semantic compaction tags strip `session-summary` and bypass `healSessionSummaryContent`;
// `update_entry` also skips heading healing when markdown headings lack an Accomplished-like section.
function normalizeCreateAndSummaryArgs(
    methodName: string,
    args: unknown[],
    alreadyCloned: boolean
): { error: Record<string, unknown> } | undefined {
    const createRes = normalizeCreateArgs(methodName, args, alreadyCloned)
    if ('error' in createRes) return createRes
    const cloned = createRes.cloned

    if (SESSION_SUMMARY_METHODS.has(methodName) && args.length === 1 && isRecord(args[0])) {
        const raw = args[0]
        const tags = Array.isArray(raw['tags']) ? raw['tags'] : undefined
        const entryType = typeof raw['entry_type'] === 'string' ? raw['entry_type'] : undefined
        const isSemanticCompaction =
            tags?.includes('semantic-summary') === true ||
            tags?.includes('cms-02-nrem-consolidation') === true
        const stripSummaryTag = tags?.includes('session-summary') === true && isSemanticCompaction
        const effectiveTags = stripSummaryTag ? tags.filter((t) => t !== 'session-summary') : tags
        const content = raw['content']
        const isUpdateWithOnlyNonAccomplishedHeaders =
            UPDATE_ENTRY_METHODS.has(methodName) &&
            typeof content === 'string' &&
            /^#+\s+/m.test(content) &&
            !hasAccomplishedLikeHeader(content)
        const shouldNormalize =
            typeof content === 'string' &&
            content.trim() !== '' &&
            !isSemanticCompaction &&
            !isUpdateWithOnlyNonAccomplishedHeaders &&
            (effectiveTags?.includes('session-summary') === true || entryType === 'retrospective')
        if (!stripSummaryTag && !shouldNormalize) return undefined
        const obj = cloned ? raw : { ...raw }
        args[0] = obj
        if (stripSummaryTag) obj['tags'] = effectiveTags
        if (shouldNormalize) {
            obj['content'] = healSessionSummaryContent(content, { normalizeSynonyms: true, usePeriodOnNone: false })
        }
    }
    return undefined
}

// [INVARIANT] Run normalizeUpdateAndDeleteEntryArgs before normalizeCreateAndSummaryArgs (propagating cloned) so promoted update content aliases feed session-summary healing without mutating caller inputs.
export function applyBatchAndMutationInterceptions(
    methodName: string,
    args: unknown[],
    alreadyCloned = false
): { args: unknown[] } | { error: Record<string, unknown> } {
    const batchCreateUpdateErr = normalizeBatchCreateAndUpdateArgs(methodName, args, alreadyCloned)
    if (batchCreateUpdateErr !== undefined) return batchCreateUpdateErr

    const deleteResult = normalizeBatchDeleteArgs(methodName, args, alreadyCloned)
    if ('error' in deleteResult) return deleteResult
    args = deleteResult.args

    const updateDeleteRes = normalizeUpdateAndDeleteEntryArgs(methodName, args, alreadyCloned)
    if ('error' in updateDeleteRes) return updateDeleteRes

    const createSummaryErr = normalizeCreateAndSummaryArgs(methodName, args, updateDeleteRes.cloned)
    if (createSummaryErr !== undefined) return createSummaryErr

    return { args }
}
