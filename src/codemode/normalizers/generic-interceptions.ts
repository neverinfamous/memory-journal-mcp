import { POSITIONAL_PARAM_MAP } from '../constants/examples-and-params.js'
import { MemoryJournalMcpError } from '../../types/errors.js'
import { normalizeEntrySortByValue, healAnchorsField } from '../../handlers/tools/schemas/hallucination-healer-fields.js'
import { isRecord } from './shared-utils.js'
import {
    cleanSdkMetadataKeys,
    coerceNumericStringIds,
    extractMetadataContextAliases,
    normalizeExecuteCodeAliases,
    normalizeGenericFieldAliases,
    normalizeSearchGrepAliases,
    resolveCreateEntryProjectContext,
} from './generic-field-aliases.js'
import { synthesizeEntryMutationFields } from './entry-mutation-synthesis.js'
import { CONFIG_METHODS } from './domain-tool-method-sets.js'
import {
    isProjectRegistryMethodName,
    WORKSPACE_ONLY_NO_PROJECT_NUMBER_TOOLS,
} from './project-alias-helpers.js'
import { GITHUB_METHODS } from './github-and-backup-interceptions.js'
import {
    BATCH_CREATE_ENTRY_METHODS,
    CREATE_ENTRY_METHODS,
    EXECUTE_METHODS,
    IMPORT_EXTERNAL_METHODS,
    UPDATE_ENTRY_METHODS,
    isCleanCanonicalGenericRecord,
} from './generic-interceptions-fastpath.js'

const AUDIT_LOG_METHODS = new Set(['search_audit_log', 'searchAuditLog'])
const GIT_METHODS = new Set([
    'get_commit_history', 'getCommitHistory', 'search_commits', 'searchCommits',
    'get_release_info', 'getReleaseInfo', 'get_unreleased_commits', 'getUnreleasedCommits',
    'analyze_commit_patterns', 'analyzeCommitPatterns', 'check_entry_staleness', 'checkEntryStaleness',
    'record_audit_run', 'recordAuditRun', 'get_audit_trust', 'getAuditTrust', 'list_audit_runs', 'listAuditRuns',
])

const WORKSPACE_POSITIONAL_KEYS = new Set(['workspace_id', 'workspaceId'])

function toCamelMethod(methodName: string): string {
    return methodName.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase())
}

function firstPositionalKey(methodName: string): string | undefined {
    let mapped: string | string[] | undefined
    if (Object.hasOwn(POSITIONAL_PARAM_MAP, methodName)) {
        mapped = POSITIONAL_PARAM_MAP[methodName]
    } else {
        const camelMethod = toCamelMethod(methodName)
        if (Object.hasOwn(POSITIONAL_PARAM_MAP, camelMethod)) {
            mapped = POSITIONAL_PARAM_MAP[camelMethod]
        }
    }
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
    if (
        methodName === 'update_entry' ||
        methodName === 'updateEntry' ||
        methodName === 'team_update_entry' ||
        methodName === 'teamUpdateEntry'
    ) {
        return args
    }
    const firstKey = firstPositionalKey(methodName)
    const firstStr = args[0].trim()
    const mergedObj: Record<string, unknown> = { ...args[1] }
    if (firstKey !== undefined && !WORKSPACE_POSITIONAL_KEYS.has(firstKey)) {
        if (mergedObj[firstKey] === undefined) {
            mergedObj[firstKey] = firstStr
        } else {
            const existing = mergedObj[firstKey]
            const existingStr =
                typeof existing === 'string' || typeof existing === 'number'
                    ? String(existing).trim()
                    : undefined
            if (existingStr !== firstStr) {
                mergedObj[`positional_${firstKey}`] = firstStr
            }
        }
        return [mergedObj]
    }
    if (mergedObj['workspace_id'] === undefined && mergedObj['workspaceId'] === undefined) {
        mergedObj['workspace_id'] = firstStr
    } else if (mergedObj['title'] === undefined && mergedObj['content'] === undefined) {
        mergedObj['title'] = firstStr
    } else {
        const existingWs = mergedObj['workspace_id'] ?? mergedObj['workspaceId']
        const existingWsStr =
            typeof existingWs === 'string' || typeof existingWs === 'number'
                ? String(existingWs).trim()
                : undefined
        // [INTENT] Preserve conflicting positional vs. option workspace identifiers so downstream strict Zod validation fails closed.
        if (existingWsStr?.toLowerCase() !== firstStr.toLowerCase()) {
            mergedObj['positional_workspace_id'] = firstStr
        }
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
            for (const aliasKey of ['search', 'q', 'term', 'keyword'] as const) {
                const aliasVal = obj[aliasKey]
                if (aliasVal === undefined) continue
                if (typeof aliasVal === 'string') {
                    obj['query'] = aliasVal
                    Reflect.deleteProperty(obj, aliasKey)
                    break
                }
            }
        }
        if (typeof obj['query'] === 'string') {
            for (const aliasKey of ['search', 'q', 'term', 'keyword'] as const) {
                if (obj[aliasKey] === obj['query']) {
                    Reflect.deleteProperty(obj, aliasKey)
                }
            }
        }
        normalizeExecuteCodeAliases(obj)
    } else if (GIT_METHODS.has(methodName) || isProjectRegistryMethodName(methodName)) {
        if (obj['repo_name'] !== undefined && obj['repo'] === undefined) {
            obj['repo'] = obj['repo_name']
            delete obj['repo_name']
        }
    } else if (
        !WORKSPACE_ONLY_NO_PROJECT_NUMBER_TOOLS.has(methodName) &&
        obj['repo'] !== undefined &&
        obj['repo_name'] === undefined
    ) {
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
    if (!EXECUTE_METHODS.has(methodName) && obj['search'] !== undefined && obj['query'] === undefined) {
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

const GENERIC_CONTEXT_KEY_REMAPS = [
    ['item_type', 'type'],
    ['category', 'type'],
    ['metadata', 'context'],
] as const

// [INVARIANT] Keep order in lockstep with isCleanCanonicalGenericRecord fast path: metadata -> search/grep -> context -> numeric coercion -> field aliases -> project context -> post-generic fields.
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

    if (BATCH_CREATE_ENTRY_METHODS.has(methodName) && args.length === 1) {
        if (Array.isArray(args[0])) {
            args = [{ entries: args[0] }]
        } else if (isRecord(args[0]) && args[0]['entries'] === undefined && Array.isArray(args[0]['items'])) {
            const cloned = { ...args[0], entries: args[0]['items'] }
            Reflect.deleteProperty(cloned, 'items')
            args = [cloned]
        }
    }

    if (args.length !== 1 || !isRecord(args[0])) return { args }
    if (isCleanCanonicalGenericRecord(args[0], methodName)) return { args }
    const obj = { ...args[0] }
    args[0] = obj

    cleanSdkMetadataKeys(obj)
    normalizeSearchGrepAliases(methodName, obj)
    if (!EXECUTE_METHODS.has(methodName) && !CONFIG_METHODS.has(methodName)) {
        const allowWorkspaceHoist =
            !GIT_METHODS.has(methodName) &&
            !GITHUB_METHODS.has(methodName) &&
            !isProjectRegistryMethodName(methodName)
        extractMetadataContextAliases(
            obj,
            allowWorkspaceHoist,
            WORKSPACE_ONLY_NO_PROJECT_NUMBER_TOOLS.has(methodName)
        )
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
