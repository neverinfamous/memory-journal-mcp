import { POSITIONAL_PARAM_MAP } from '../constants/examples-and-params.js'
import { MemoryJournalMcpError } from '../../types/errors.js'
import { normalizeEntrySortByValue, healAnchorsField } from '../../handlers/tools/schemas/hallucination-healer-fields.js'
import { isRecord, ENTRY_TYPE_ALIASES } from './shared-utils.js'
import {
    cleanSdkMetadataKeys,
    coerceNumericStringIds,
    extractMetadataContextAliases,
    getActiveProjectRegistry,
    normalizeExecuteCodeAliases,
    normalizeGenericFieldAliases,
    normalizeSearchGrepAliases,
    resolveCreateEntryProjectContext,
} from './generic-field-aliases.js'
import { synthesizeEntryMutationFields } from './entry-mutation-synthesis.js'
import { DUMMY_SQL_EXECUTION_TOOL_NAMES } from '../../handlers/tools/core/dummy-healing/alias-catalog.js'
import { CONFIG_METHODS } from './domain-tool-method-sets.js'
import { PROJECT_REGISTRY_METHOD_NAMES } from './project-alias-helpers.js'

const EXECUTE_METHODS = new Set([
    'execute', 'execute_code', 'executeCode', 'mj_execute_code', 'mjExecuteCode', 'mysql_execute_code', 'mysqlExecuteCode',
    ...DUMMY_SQL_EXECUTION_TOOL_NAMES,
])
const AUDIT_LOG_METHODS = new Set(['search_audit_log', 'searchAuditLog'])
const GIT_METHODS = new Set([
    'get_commit_history', 'getCommitHistory', 'search_commits', 'searchCommits',
    'get_release_info', 'getReleaseInfo', 'get_unreleased_commits', 'getUnreleasedCommits',
    'analyze_commit_patterns', 'analyzeCommitPatterns', 'check_entry_staleness', 'checkEntryStaleness',
])

const CREATE_ENTRY_METHODS = new Set([
    'create_entry', 'createEntry', 'create_entry_minimal', 'createEntryMinimal', 'team_create_entry', 'teamCreateEntry',
])
const BATCH_CREATE_ENTRY_METHODS = new Set([
    'batch_create_entries', 'batchCreateEntries', 'team_batch_create_entries', 'teamBatchCreateEntries',
])

const WORKSPACE_POSITIONAL_KEYS = new Set(['workspace_id', 'workspaceId'])

function toCamelMethod(methodName: string): string {
    return methodName.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase())
}

function firstPositionalKey(methodName: string): string | undefined {
    const mapped = POSITIONAL_PARAM_MAP[methodName] ?? POSITIONAL_PARAM_MAP[toCamelMethod(methodName)]
    if (typeof mapped === 'string') return mapped
    if (Array.isArray(mapped)) return mapped[0]
    return undefined
}

/**
 * Merge `(positional, options)`.
 * A leading string becomes workspace_id only when the method does not document
 * a different first argument (searchEntries keeps `query`, getRecentEntries keeps `limit`).
 */
function mergePositionalStringAndOptions(methodName: string, args: unknown[]): unknown[] {
    if (args.length !== 2 || typeof args[0] !== 'string' || !isRecord(args[1])) return args
    const firstKey = firstPositionalKey(methodName)
    const firstStr = args[0].trim()
    const mergedObj: Record<string, unknown> = { ...args[1] }
    if (firstKey !== undefined && !WORKSPACE_POSITIONAL_KEYS.has(firstKey)) {
        if (mergedObj[firstKey] === undefined) mergedObj[firstKey] = firstStr
        return [mergedObj]
    }
    if (mergedObj['workspace_id'] === undefined && mergedObj['workspaceId'] === undefined) {
        mergedObj['workspace_id'] = firstStr
    } else if (mergedObj['title'] === undefined && mergedObj['content'] === undefined) {
        mergedObj['title'] = firstStr
    }
    return [mergedObj]
}

function normalizeSingleBatchCreateItem(
    rawItem: unknown,
    topWs: unknown,
    topProj: unknown
): { item: unknown } | { error: Record<string, unknown> } {
    if (!isRecord(rawItem)) return { item: rawItem }
    const item: Record<string, unknown> = { ...rawItem }
    if (Object.hasOwn(item, '_alias_derived_workspace')) {
        Reflect.deleteProperty(item, '_alias_derived_workspace')
    }
    extractMetadataContextAliases(item)
    const itemError = coerceNumericStringIds(item, 'create_entry')
    if (itemError !== undefined) return itemError
    const itemAliasError = normalizeGenericFieldAliases(item, 'create_entry')
    if (itemAliasError !== undefined) return itemAliasError

    const rawItemWs = item['workspace_id'] ?? item['workspaceId']
    const itemWs = typeof rawItemWs === 'string' ? rawItemWs.trim() : undefined
    const rawItemRepo = item['repo'] ?? item['repo_name'] ?? item['repoName'] ?? item['repository']
    const itemRepoRaw = typeof rawItemRepo === 'string' ? rawItemRepo.trim() : undefined
    const itemRepo =
        itemRepoRaw !== undefined && itemRepoRaw !== ''
            ? (itemRepoRaw.split(/[/\\]/).filter(Boolean).pop() ?? itemRepoRaw)
            : undefined
    const itemHasExplicitProj =
        item['project_number'] !== undefined ||
        item['projectNumber'] !== undefined ||
        item['project_id'] !== undefined ||
        item['projectId'] !== undefined
    const itemIsDefaultWs = itemWs?.toLowerCase() === 'default'
    const topIsDefaultWs = typeof topWs === 'string' && topWs.trim().toLowerCase() === 'default'
    const itemNamesSameOrNoWs =
        (rawItemWs === undefined ||
            (itemWs !== undefined &&
                itemWs !== '' &&
                typeof topWs === 'string' &&
                itemWs.toLowerCase() === topWs.trim().toLowerCase())) &&
        (itemRepo === undefined ||
            itemRepo === '' ||
            (typeof topWs === 'string' && itemRepo.toLowerCase() === topWs.trim().toLowerCase()))
    if (
        rawItemWs === undefined &&
        (itemRepo === undefined || itemRepo === '') &&
        !itemHasExplicitProj &&
        topWs !== undefined
    ) {
        item['workspace_id'] = topWs
    }
    if (
        !itemHasExplicitProj &&
        topProj !== undefined &&
        !itemIsDefaultWs &&
        !(topIsDefaultWs && rawItemWs === undefined) &&
        itemNamesSameOrNoWs
    ) {
        item['project_number'] = topProj
    }
    const projCtxError = tryResolveCreateEntryProjectContext(item)
    if (projCtxError !== undefined) return projCtxError
    synthesizeEntryMutationFields(item)
    healAnchorsField(item)
    return { item }
}

function tryResolveCreateEntryProjectContext(
    obj: Record<string, unknown>
): { error: Record<string, unknown> } | undefined {
    try {
        resolveCreateEntryProjectContext(obj)
        return undefined
    } catch (err: unknown) {
        if (err instanceof MemoryJournalMcpError) {
            const resp = err.toResponse()
            return {
                error: {
                    success: resp.success,
                    error: resp.error,
                    code: resp.code,
                    category: resp.category,
                    ...(resp.suggestion !== undefined ? { suggestion: resp.suggestion } : {}),
                    recoverable: resp.recoverable,
                    ...(resp.details !== undefined ? { details: resp.details } : {}),
                },
            }
        }
        throw err
    }
}

function normalizeBatchCreateItems(
    obj: Record<string, unknown>
): { error: Record<string, unknown> } | undefined {
    if (!Array.isArray(obj['entries'])) return undefined
    const topWs = obj['workspace_id'] ?? obj['workspaceId']
    const topProj = obj['project_number'] ?? obj['projectNumber']
    const normalizedEntries: unknown[] = []
    for (const rawItem of obj['entries']) {
        const res = normalizeSingleBatchCreateItem(rawItem, topWs, topProj)
        if ('error' in res) return res
        normalizedEntries.push(res.item)
    }
    obj['entries'] = normalizedEntries
    return undefined
}

function normalizePostGenericFields(methodName: string, obj: Record<string, unknown>): void {
    if (typeof obj['sort_by'] === 'string') {
        const lowerSort = obj['sort_by'].toLowerCase()
        if (lowerSort.endsWith('_asc')) {
            obj['sort_by'] = obj['sort_by'].replace(/_asc$/i, '')
            obj['sort_order'] ??= 'asc'
        } else if (lowerSort.endsWith('_desc')) {
            obj['sort_by'] = obj['sort_by'].replace(/_desc$/i, '')
            obj['sort_order'] ??= 'desc'
        }
        if (!GIT_METHODS.has(methodName)) {
            const mappedSort = normalizeEntrySortByValue(obj['sort_by'])
            if (mappedSort !== undefined) obj['sort_by'] = mappedSort
        }
    }

    if (EXECUTE_METHODS.has(methodName)) {
        if (obj['query'] === undefined) {
            const qAlias = obj['search'] ?? obj['q'] ?? obj['term'] ?? obj['keyword']
            if (typeof qAlias === 'string') {
                obj['query'] = qAlias
                delete obj['search']
                delete obj['q']
                delete obj['term']
                delete obj['keyword']
            }
        }
        normalizeExecuteCodeAliases(obj)
    } else if (GIT_METHODS.has(methodName)) {
        if (obj['repo_name'] !== undefined && obj['repo'] === undefined) {
            obj['repo'] = obj['repo_name']
            delete obj['repo_name']
        }
    } else if (obj['repo'] !== undefined && obj['repo_name'] === undefined) {
        obj['repo_name'] = obj['repo']
        delete obj['repo']
    }

    for (const [src, dst] of GENERIC_CONTEXT_KEY_REMAPS) {
        if (src === 'category' && AUDIT_LOG_METHODS.has(methodName)) continue
        if (src === 'metadata' && CONFIG_METHODS.has(methodName)) continue
        if (obj[src] !== undefined && obj[dst] === undefined) {
            obj[dst] = obj[src]
            Reflect.deleteProperty(obj, src)
        }
    }

    if (CREATE_ENTRY_METHODS.has(methodName)) {
        synthesizeEntryMutationFields(obj, false)
    } else if (UPDATE_ENTRY_METHODS.has(methodName)) {
        synthesizeEntryMutationFields(obj, true)
    }
    if (obj['search'] !== undefined && obj['query'] === undefined) {
        obj['query'] = obj['search']
        delete obj['search']
    }
    if (
        IMPORT_EXTERNAL_METHODS.has(methodName) &&
        obj['source_dir'] === undefined &&
        obj['filename'] !== undefined
    ) {
        obj['source_dir'] = obj['filename']
        delete obj['filename']
    }
}

const GITHUB_METHOD_RE = /(?:github|kanban|copilot|repo_insights|repoInsights)/i

const GENERIC_CONTEXT_KEY_REMAPS = [
    ['item_type', 'type'],
    ['category', 'type'],
    ['metadata', 'context'],
] as const

const IMPORT_EXTERNAL_METHODS: ReadonlySet<string> = new Set([
    'import_external',
    'importExternal',
    'team_import_external',
    'teamImportExternal',
])

const UPDATE_ENTRY_METHODS: ReadonlySet<string> = new Set([
    'update_entry',
    'updateEntry',
    'team_update_entry',
    'teamUpdateEntry',
])

const NON_CANONICAL_GENERIC_KEYS: ReadonlySet<string> = new Set([
    'workspace',
    'project',
    'project_id',
    'project_name',
    'context',
    'metadata',
    'q',
    'pattern',
    'search',
    'term',
    'keyword',
    'type',
    'item_type',
    'category',
    'body',
    'text',
    'id',
    'ids',
    'repo',
    'repo_name',
    'repoName',
    'repository',
    'filename',
    'sort',
    'order',
    'order_by',
    'archived',
    'is_archived',
    'tag',
    'cursor',
    'confidence',
    'trust',
    'impact',
    'validation',
    'severity',
    'msg',
    'user',
])

const NUMERIC_COERCE_KEYS: ReadonlySet<string> = new Set([
    'entry_id',
    'from_entry_id',
    'to_entry_id',
    'project_number',
    'issue_number',
    'issue_id',
    'pr_number',
    'pr_id',
    'pull_number',
    'pull_request_id',
    'milestone_number',
    'milestone_id',
    'offset',
    'limit',
])

function isUpperAsciiKey(key: string): boolean {
    for (let i = 0; i < key.length; i++) {
        const c = key.charCodeAt(i)
        if (c >= 65 && c <= 90) return true
    }
    return false
}

const GENERIC_STRING_ID_KEYS: ReadonlySet<string> = new Set([
    'workspace_id',
    'target_workspace_id',
    'session_id',
    'item_id',
    'node_id',
    'client_id',
])

const EXECUTE_NON_CANONICAL_KEYS: ReadonlySet<string> = new Set([
    ...NON_CANONICAL_GENERIC_KEYS,
    'read_only',
    'repo_name',
    'repository',
])

const CREATE_UPDATE_SYNTHESIS_KEYS: ReadonlySet<string> = new Set([
    'heading', 'subject', 'name', 'description', 'details', 'summary', 'notes', 'text', 'message',
    'context', 'focus', 'goal', 'objective', 'resolution', 'fix', 'solution', 'result',
    'artifacts', 'files', 'changes', 'modified_files', 'findings', 'results', 'key_findings', 'discoveries',
])

function isValidSortByValue(sortBy: unknown): boolean {
    return typeof sortBy !== 'string' || sortBy === 'timestamp' || sortBy === 'importance' || sortBy === 'blended'
}

function isValidValidationStatusField(val: unknown): boolean {
    return val === undefined || val === null || val === 'none' || val === 'passed' || val === 'failed'
}

function isValidGenericKey(
    key: string,
    val: unknown,
    disallowedKeys: ReadonlySet<string>
): boolean {
    if (key.charCodeAt(0) === 95 && key !== '_journal') return false
    if (isUpperAsciiKey(key) || disallowedKeys.has(key)) return false
    if (
        typeof val === 'string' &&
        (NUMERIC_COERCE_KEYS.has(key) || (!GENERIC_STRING_ID_KEYS.has(key) && key.endsWith('_id')))
    ) {
        return false
    }
    return true
}

function isCleanCanonicalExecuteRecord(obj: Record<string, unknown>): boolean {
    if (typeof obj['code'] !== 'string') return false
    for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue
        if (key === 'context') continue
        if (!isValidGenericKey(key, obj[key], EXECUTE_NON_CANONICAL_KEYS)) return false
    }
    return isValidSortByValue(obj['sort_by']) && isValidValidationStatusField(obj['validation_status'])
}

function hasCanonicalEntryTypeField(obj: Record<string, unknown>): boolean {
    const et = obj['entry_type']
    return typeof et !== 'string' || !Object.hasOwn(ENTRY_TYPE_ALIASES, et.toLowerCase().trim())
}

function isCleanCreateWorkspaceScope(obj: Record<string, unknown>): boolean {
    const rawWs = obj['workspace_id']
    if (rawWs === undefined) return true
    if (typeof rawWs !== 'string') return false
    const wsTrim = rawWs.trim()
    if (wsTrim === '' || wsTrim === '*') return true
    if (wsTrim.toLowerCase() === 'default') return obj['project_number'] === undefined
    const proj = obj['project_number']
    const reg = getActiveProjectRegistry()
    return (
        reg !== undefined &&
        typeof proj === 'number' &&
        Number.isSafeInteger(proj) &&
        proj > 0 &&
        reg[wsTrim]?.project_number === proj
    )
}

function isCleanCanonicalMutationRecord(obj: Record<string, unknown>, isUpdate: boolean): boolean {
    if (!isUpdate) {
        if (
            typeof obj['content'] !== 'string' ||
            Object.hasOwn(obj, 'title') ||
            Object.hasOwn(obj, 'anchors') ||
            !isCleanCreateWorkspaceScope(obj)
        ) {
            return false
        }
    }
    if (typeof obj['content'] === 'string' && obj['content'].includes('\\')) return false
    if (!hasCanonicalEntryTypeField(obj)) return false
    for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue
        if (CREATE_UPDATE_SYNTHESIS_KEYS.has(key) || !isValidGenericKey(key, obj[key], NON_CANONICAL_GENERIC_KEYS)) {
            return false
        }
    }
    return isValidSortByValue(obj['sort_by']) && isValidValidationStatusField(obj['validation_status'])
}

function isCleanCanonicalGenericRecord(
    obj: Record<string, unknown>,
    methodName: string
): boolean {
    if (EXECUTE_METHODS.has(methodName)) return isCleanCanonicalExecuteRecord(obj)
    if (CREATE_ENTRY_METHODS.has(methodName)) return isCleanCanonicalMutationRecord(obj, false)
    if (UPDATE_ENTRY_METHODS.has(methodName)) return isCleanCanonicalMutationRecord(obj, true)
    if (BATCH_CREATE_ENTRY_METHODS.has(methodName) || IMPORT_EXTERNAL_METHODS.has(methodName)) {
        return false
    }
    for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue
        if (!isValidGenericKey(key, obj[key], NON_CANONICAL_GENERIC_KEYS)) return false
    }
    return isValidSortByValue(obj['sort_by']) && isValidValidationStatusField(obj['validation_status'])
}

export function applyGenericInterceptions(
    methodName: string,
    args: unknown[]
): { args: unknown[] } | { error: Record<string, unknown> } {
    if (EXECUTE_METHODS.has(methodName) && args.length === 1 && typeof args[0] === 'string') {
        args = [{ code: args[0] }]
    }
    if (CREATE_ENTRY_METHODS.has(methodName) && args.length === 1 && typeof args[0] === 'string') {
        args = [{ content: args[0] }]
    }

    args = mergePositionalStringAndOptions(methodName, args)

    if (args.length !== 1 || !isRecord(args[0])) return { args }
    if (isCleanCanonicalGenericRecord(args[0], methodName)) return { args }
    const obj = { ...args[0] }
    args[0] = obj

    cleanSdkMetadataKeys(obj)
    normalizeSearchGrepAliases(methodName, obj)
    if (!EXECUTE_METHODS.has(methodName) && !CONFIG_METHODS.has(methodName)) {
        const allowWorkspaceHoist =
            !GIT_METHODS.has(methodName) &&
            !GITHUB_METHOD_RE.test(methodName) &&
            !PROJECT_REGISTRY_METHOD_NAMES.has(methodName)
        extractMetadataContextAliases(obj, allowWorkspaceHoist)
    }

    const idError = coerceNumericStringIds(obj, methodName)
    if (idError !== undefined) return idError
    const aliasError = normalizeGenericFieldAliases(obj, methodName)
    if (aliasError !== undefined) return aliasError

    if (CREATE_ENTRY_METHODS.has(methodName)) {
        const projCtxError = tryResolveCreateEntryProjectContext(obj)
        if (projCtxError !== undefined) return projCtxError
        healAnchorsField(obj)
    } else if (BATCH_CREATE_ENTRY_METHODS.has(methodName)) {
        const projCtxError = tryResolveCreateEntryProjectContext(obj)
        if (projCtxError !== undefined) return projCtxError
        const batchError = normalizeBatchCreateItems(obj)
        if (batchError !== undefined) return batchError
    }

    normalizePostGenericFields(methodName, obj)
    return { args }
}
