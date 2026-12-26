/**
 * Domain tool argument interceptions for Code Mode normalization.
 * [INTENT] Chains staleness/repo, GitHub/backup, analytics, config, and entry-lookup normalizers in order.
 * [INVARIANT] Propagates the shared `alreadyCloned` copy-on-write flag so callers never mutate input records in place.
 */

import { healIncludeArchivedField } from '../../handlers/tools/schemas/hallucination-healer-fields.js'
import { unwrapAndNormalizeConfigLayers } from '../../handlers/tools/admin/update-configuration-preprocess.js'
import { normalizeProjectAliases } from './project-alias-helpers.js'
import { isRecord } from './shared-utils.js'
import { applyStalenessRepoInterception } from './staleness-repo-interceptions.js'
import { applyGithubAndBackupInterceptions } from './github-and-backup-interceptions.js'
import { applyAnalyticsInterceptions } from './analytics-interceptions.js'
import {
    ANALYTICS_METHODS,
    CONFIG_METHODS,
    EXPORT_ENTRY_METHODS,
    EXPORT_MD_METHODS,
    GET_ENTRY_BY_ID_METHODS,
    IMPORT_EXTERNAL_METHODS,
    IMPORT_MD_METHODS,
    IO_METHODS,
    LINK_METHODS,
    LIST_DELETED_METHODS,
    MERGE_TAG_METHODS,
    REBUILD_METHODS,
    RECENT_METHODS,
    TAG_LIST_METHODS,
    TEAM_ALIAS_METHODS,
    TEAM_MEMBER_METHODS,
    TEST_TOOL_METHODS,
    UNLINK_METHODS,
    VECTOR_STATS_METHODS,
} from './domain-tool-method-sets.js'

function validationErr(error: string, suggestion: string): { error: Record<string, unknown> } {
    return { error: { success: false, error, code: 'VALIDATION_ERROR', category: 'validation', suggestion, recoverable: true } }
}

function remapKeys(obj: Record<string, unknown>, fromKeys: string[], targetKey: string): void {
    for (const k of fromKeys) {
        if (obj[k] !== undefined && obj[targetKey] === undefined) {
            obj[targetKey] = obj[k]
            Reflect.deleteProperty(obj, k)
        }
    }
}

const CONTEXT_PARAM_KEYS = ['maxTokens', 'max_tokens', 'temperature', 'model', 'top_p', 'topP'] as const

function hasAnyKey(obj: Record<string, unknown>, keys: readonly string[]): boolean {
    return keys.some((k) => obj[k] !== undefined)
}

function applyConfigInterceptions(
    rawObj: Record<string, unknown>
): { obj: Record<string, unknown> } | { error: Record<string, unknown> } {
    let inputObj = rawObj
    if (isRecord(rawObj['config'])) {
        const nestedClone = { ...rawObj['config'] }
        const nestedProjErr = normalizeProjectAliases(nestedClone, false)
        if (nestedProjErr !== undefined) return nestedProjErr
        inputObj = { ...rawObj, config: nestedClone }
    }
    const obj = unwrapAndNormalizeConfigLayers(inputObj)

    if (
        obj['update_notes'] !== undefined ||
        obj['notes'] !== undefined ||
        (obj['text'] !== undefined && obj['tool_filter'] === undefined && obj['briefing'] === undefined)
    ) {
        return validationErr(
            'update_configuration is for changing server configuration (tool_filter, briefing). To create journal entries or update notes, use mj.core.createEntry({ ... }).',
            "Use mj.core.createEntry({ content: '...', project_number: 1 }) instead."
        )
    }

    const hasContextParam = CONTEXT_PARAM_KEYS.find((k) => k in obj)
    if (hasContextParam !== undefined) {
        return validationErr(
            `Unrecognized key: "${hasContextParam}". update_configuration is for configuring the memory-journal-mcp server and does not support changing LLM context parameters.`,
            `Remove '${hasContextParam}' from the payload. Only tool_filter and briefing preferences are supported.`
        )
    }
    return { obj }
}

export function applyDomainToolInterceptions(
    methodName: string,
    args: unknown[],
    options?: { alreadyCloned?: boolean }
): { args: unknown[] } | { error: Record<string, unknown> } {
    const alreadyCloned = options?.alreadyCloned === true
    const singleObj = args.length === 1 && isRecord(args[0]) ? args[0] : undefined

    if (singleObj !== undefined && CONFIG_METHODS.has(methodName)) {
        const configRes = applyConfigInterceptions(singleObj)
        if ('error' in configRes) return configRes
        args[0] = configRes.obj
    }

    if (singleObj !== undefined && IO_METHODS.has(methodName)) {
        const ioRes = applyIoInterceptions(methodName, singleObj, alreadyCloned)
        if ('error' in ioRes) return ioRes
        args[0] = ioRes.obj
    }

    if (singleObj !== undefined && VECTOR_STATS_METHODS.has(methodName)) {
        if (hasAnyKey(singleObj, ['q', 'query', 'search', 'text', 'message', 'description', 'path'])) {
            return validationErr(`${methodName} does not support search queries. It returns overall index statistics.`, 'Remove the search query parameter.')
        }
    }

    if (
        REBUILD_METHODS.has(methodName) &&
        args.length === 1 &&
        (typeof args[0] === 'boolean' || typeof args[0] === 'string' || typeof args[0] === 'number')
    ) {
        const personalRebuild = methodName === 'rebuild_vector_index' || methodName === 'rebuildVectorIndex'
        if (!personalRebuild || typeof args[0] !== 'number') {
            return validationErr(
                `${methodName} does not accept that positional value.`,
                personalRebuild
                    ? 'Pass a project number or an object with project_number.'
                    : 'Call team_rebuild_vector_index with no arguments.'
            )
        }
        args[0] = { project_number: args[0] }
    }

    if (singleObj !== undefined && LIST_DELETED_METHODS.has(methodName)) {
        if (hasAnyKey(singleObj, ['q', 'query', 'search', 'text', 'message', 'description', 'path', 'mode'])) {
            return validationErr(`${methodName} does not support search queries, path, or mode. It returns all deleted entries.`, 'Remove these parameters.')
        }
        if (hasAnyKey(singleObj, ['keep', 'project_id'])) {
            const obj = alreadyCloned ? singleObj : { ...singleObj }
            args[0] = obj
            remapKeys(obj, ['keep'], 'limit')
            if (obj['project_id'] !== undefined) {
                if (obj['project_number'] === undefined) {
                    obj['project_number'] = obj['project_id']
                    delete obj['project_id']
                } else if (obj['project_number'] === obj['project_id']) {
                    delete obj['project_id']
                }
            }
        }
    }

    if (singleObj !== undefined && ANALYTICS_METHODS.has(methodName)) {
        const analyticsRes = applyAnalyticsInterceptions(methodName, singleObj, alreadyCloned)
        if ('error' in analyticsRes) return analyticsRes
        args[0] = analyticsRes.obj
    }

    const stalenessErr = applyStalenessRepoInterception(methodName, args, alreadyCloned)
    if (stalenessErr !== undefined) return stalenessErr

    const ghBkRes = applyGithubAndBackupInterceptions(methodName, args, alreadyCloned)
    if ('error' in ghBkRes) return ghBkRes
    args = ghBkRes.args

    return applyMiscToolInterceptions(methodName, args, alreadyCloned)
}

function applyIoInterceptions(
    methodName: string,
    rawObj: Record<string, unknown>,
    alreadyCloned = false
): { obj: Record<string, unknown> } | { error: Record<string, unknown> } {
    const obj = alreadyCloned ? rawObj : { ...rawObj }
    remapKeys(obj, ['keep'], 'limit')

    if (hasAnyKey(obj, ['q', 'query', 'text', 'search', 'message', 'description'])) {
        return validationErr(
            `${methodName} does not support text search or content parameters. It only exports/imports data.`,
            'To search for specific text, use search_entries (or team_search). Otherwise, remove the search/content parameters.'
        )
    }

    if (obj['mode'] !== undefined) {
        return validationErr(`${methodName} does not support the 'mode' parameter.`, 'Remove the mode parameter.')
    }

    if (EXPORT_ENTRY_METHODS.has(methodName)) {
        if (hasAnyKey(obj, ['path', 'output_dir', 'file'])) {
            return validationErr(
                'export_entries returns the exported data directly and does not write to disk.',
                'Use export_markdown if you want to save files to a directory, or remove path/output_dir.'
            )
        }
    }

    const isExportMd = EXPORT_MD_METHODS.has(methodName)
    const isImportMd = IMPORT_MD_METHODS.has(methodName)
    const isExternal = IMPORT_EXTERNAL_METHODS.has(methodName)

    for (const key of ['path', 'file', 'filepath', 'dir', 'folder', 'target', 'target_dir', 'targetDir', 'source']) {
        if (obj[key] !== undefined) {
            let didMap = false
            if (isExportMd) {
                if (obj['output_dir'] === undefined) {
                    obj['output_dir'] = obj[key]
                    didMap = true
                }
            } else if ((isImportMd || isExternal) && !(key === 'source' && isExternal)) {
                if (obj['source_dir'] === undefined) {
                    obj['source_dir'] = obj[key]
                    didMap = true
                }
            }
            if (didMap) Reflect.deleteProperty(obj, key)
        }
    }

    if (isExternal) {
        if (obj['url'] !== undefined || obj['link'] !== undefined) {
            return validationErr(
                'import_external does not download from URLs. It imports from a local directory (source_dir).',
                'Provide a local directory path in source_dir.'
            )
        }
        remapKeys(obj, ['format', 'source'], 'source_format')
    }

    return { obj }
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

function applyEntryLinkRecentTagInterceptions(
    methodName: string,
    args: unknown[],
    alreadyCloned = false
): { args: unknown[] } | { error: Record<string, unknown> } {
    if (args.length !== 1 || !isRecord(args[0])) return { args }
    const raw = args[0]
    if (LINK_METHODS.has(methodName)) {
        if (hasAnyKey(raw, ['source', 'from', 'source_id', 'from_id', 'target', 'to', 'target_id', 'to_id', 'dest', 'type', 'rel', 'notes', 'message', 'text'])) {
            const obj = alreadyCloned ? raw : { ...raw }
            args[0] = obj
            remapKeys(obj, ['source', 'from', 'source_id', 'from_id'], 'from_entry_id')
            remapKeys(obj, ['target', 'to', 'target_id', 'to_id', 'dest'], 'to_entry_id')
            remapKeys(obj, ['type', 'rel'], 'relationship_type')
            remapKeys(obj, ['notes', 'message', 'text'], 'description')
        }
    } else if (UNLINK_METHODS.has(methodName)) {
        if (hasAnyKey(raw, ['source', 'from', 'source_id', 'from_id', 'target', 'to', 'target_id', 'to_id', 'dest', 'type', 'rel'])) {
            const obj = alreadyCloned ? raw : { ...raw }
            args[0] = obj
            remapKeys(obj, ['source', 'from', 'source_id', 'from_id'], 'from_entry_id')
            remapKeys(obj, ['target', 'to', 'target_id', 'to_id', 'dest'], 'to_entry_id')
            remapKeys(obj, ['type', 'rel'], 'relationship_type')
        }
    } else if (RECENT_METHODS.has(methodName)) {
        if (hasAnyKey(raw, ['q', 'query', 'search'])) {
            return validationErr(
                `${methodName} does not support search queries. It only returns the most recent entries.`,
                'To search for specific text, use team_search (or search_entries) instead.'
            )
        }
        if (hasAnyKey(raw, ['include_archived', 'includeArchived', 'is_archived', 'isArchived', 'archived', 'cursor', 'keep'])) {
            const obj = alreadyCloned ? raw : { ...raw }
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

function applyMergeTagInterception(
    raw: Record<string, unknown>,
    args: unknown[],
    alreadyCloned: boolean
): { error: Record<string, unknown> } | undefined {
    if (
        typeof raw['source_tag'] === 'string' &&
        raw['source_tag'].includes(',') &&
        !hasAnyKey(raw, ['source_tags', 'old_tag', 'from', 'new_tag', 'to'])
    ) {
        return validationErr(
            'merge_tags only accepts a single source_tag string, not a comma-separated list.',
            'Provide a single tag string for source_tag. To merge multiple tags, call this tool multiple times.'
        )
    }
    if (!hasAnyKey(raw, ['source_tags', 'old_tag', 'from', 'new_tag', 'to'])) return undefined
    const obj = alreadyCloned ? raw : { ...raw }
    args[0] = obj
    if (obj['source_tags'] !== undefined && obj['source_tag'] === undefined) {
        if (Array.isArray(obj['source_tags'])) {
            if (obj['source_tags'].length > 1) {
                return validationErr(
                    'merge_tags only accepts a single source_tag, not multiple source_tags.',
                    'Provide a single tag string for source_tag. To merge multiple tags, call this tool multiple times.'
                )
            }
            obj['source_tag'] = obj['source_tags'][0]
        } else {
            obj['source_tag'] = obj['source_tags']
        }
        delete obj['source_tags']
    }
    remapKeys(obj, ['old_tag', 'from'], 'source_tag')
    remapKeys(obj, ['new_tag', 'to'], 'target_tag')
    if (typeof obj['source_tag'] === 'string' && obj['source_tag'].includes(',')) {
        return validationErr(
            'merge_tags only accepts a single source_tag string, not a comma-separated list.',
            'Provide a single tag string for source_tag. To merge multiple tags, call this tool multiple times.'
        )
    }
    return undefined
}

function applyAuditMergeTestGetByIdInterceptions(
    methodName: string,
    args: unknown[],
    alreadyCloned = false
): { args: unknown[] } | { error: Record<string, unknown> } {
    if (args.length !== 1 || !isRecord(args[0])) return { args }
    const raw = args[0]
    if (TEST_TOOL_METHODS.has(methodName)) {
        if (hasAnyKey(raw, ['text', 'description', 'type'])) {
            const obj = alreadyCloned ? raw : { ...raw }
            args[0] = obj
            remapKeys(obj, ['text', 'description'], 'message')
            if (methodName === 'test_error_handling' || methodName === 'testErrorHandling') {
                remapKeys(obj, ['type'], 'error_type')
            }
        }
        return { args }
    }
    if (MERGE_TAG_METHODS.has(methodName)) {
        const mergeErr = applyMergeTagInterception(raw, args, alreadyCloned)
        return mergeErr ?? { args }
    }
    if (methodName === 'search_audit_log' || methodName === 'searchAuditLog') {
        if (hasAnyKey(raw, ['keep', 'tool', 'action', 'success', 'target_user']) || typeof raw['limit'] === 'string') {
            const obj = alreadyCloned ? raw : { ...raw }
            args[0] = obj
            remapKeys(obj, ['keep'], 'limit')
            remapKeys(obj, ['tool', 'action'], 'tool_name')
            remapKeys(obj, ['success'], 'status')
            remapKeys(obj, ['target_user'], 'user')
            if (typeof obj['limit'] === 'string') {
                const trimmed = obj['limit'].trim()
                const parsed = /^[1-9]\d*$/.test(trimmed) ? Number(trimmed) : NaN
                if (Number.isSafeInteger(parsed) && String(parsed) === trimmed) obj['limit'] = parsed
            }
        }
        return { args }
    }
    if (GET_ENTRY_BY_ID_METHODS.has(methodName) && raw['entry_id'] === undefined && raw['entryId'] === undefined && raw['id'] === undefined && typeof raw['uri'] === 'string') {
        const match = /^memory:\/\/(?:entries|entry)\/([1-9]\d*)$/i.exec(raw['uri'].trim())
        if (match?.[1] !== undefined) {
            const parsed = Number(match[1])
            if (Number.isSafeInteger(parsed) && String(parsed) === match[1]) {
                const obj = alreadyCloned ? raw : { ...raw }
                args[0] = obj
                obj['entry_id'] = parsed
                delete obj['uri']
            }
        }
    }
    return { args }
}

const ALIAS_SYNONYMS = ['text', 'message', 'description', 'name', 'from', 'source']
const CANONICAL_ALIAS_SYNONYMS = ['target', 'to', 'canonical', 'dest']
const SEARCH_ALIAS_SYNONYMS = ['q', 'query', 'search']

function aliasInterceptionValuesMatch(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true
    if (typeof a === 'string' && typeof b === 'string') return a.trim() === b.trim()
    return false
}

function remapAuthorAliasKeys(
    obj: Record<string, unknown>,
    fromKeys: readonly string[],
    targetKey: string
): void {
    for (const k of fromKeys) {
        if (obj[k] === undefined) continue
        if (obj[targetKey] === undefined) {
            obj[targetKey] = obj[k]
            Reflect.deleteProperty(obj, k)
            continue
        }
        if (aliasInterceptionValuesMatch(obj[targetKey], obj[k])) {
            Reflect.deleteProperty(obj, k)
        }
    }
}

function applyAuthorAliasInterception(methodName: string, obj: Record<string, unknown>): void {
    const isResolve = methodName === 'team_resolve_author' || methodName === 'teamResolveAuthor'
    const isRemove = methodName === 'team_remove_author_alias' || methodName === 'teamRemoveAuthorAlias'
    const isAdd = methodName === 'team_add_author_alias' || methodName === 'teamAddAuthorAlias'
    const searchTarget = isResolve ? 'author' : isRemove ? 'alias' : 'canonical_author'

    remapAuthorAliasKeys(obj, SEARCH_ALIAS_SYNONYMS, searchTarget)
    if (isResolve) {
        remapAuthorAliasKeys(obj, ALIAS_SYNONYMS, 'author')
        return
    }
    if (isRemove) {
        remapAuthorAliasKeys(obj, ALIAS_SYNONYMS, 'alias')
        return
    }
    if (isAdd) {
        remapAuthorAliasKeys(obj, ALIAS_SYNONYMS, 'alias')
    }
    remapAuthorAliasKeys(obj, CANONICAL_ALIAS_SYNONYMS, 'canonical_author')
    remapAuthorAliasKeys(obj, ['author'], 'canonical_author')
}

function applyTeamMemberAndAliasInterceptions(
    methodName: string,
    args: unknown[],
    alreadyCloned = false
): { args: unknown[] } {
    if (args.length !== 1 || !isRecord(args[0])) return { args }
    if (TEAM_MEMBER_METHODS.has(methodName)) {
        const obj = alreadyCloned ? args[0] : { ...args[0] }
        args[0] = obj
        remapKeys(
            obj,
            ['path', 'target', 'target_user', 'user', 'name', 'account', 'username', 'member'],
            'author'
        )
        remapKeys(obj, ['keep', 'mode', 'type', 'level', 'permission'], 'role')
    } else if (TEAM_ALIAS_METHODS.has(methodName)) {
        const obj = alreadyCloned ? args[0] : { ...args[0] }
        args[0] = obj
        applyAuthorAliasInterception(methodName, obj)
    }
    return { args }
}

function applyMiscToolInterceptions(
    methodName: string,
    args: unknown[],
    alreadyCloned = false
): { args: unknown[] } | { error: Record<string, unknown> } {
    const firstRes = applyEntryLinkRecentTagInterceptions(methodName, args, alreadyCloned)
    if ('error' in firstRes) return firstRes
    const secondRes = applyAuditMergeTestGetByIdInterceptions(methodName, firstRes.args, alreadyCloned)
    if ('error' in secondRes) return secondRes
    return applyTeamMemberAndAliasInterceptions(methodName, secondRes.args, alreadyCloned)
}
