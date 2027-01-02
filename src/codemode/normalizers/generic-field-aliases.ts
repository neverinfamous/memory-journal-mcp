import { hasMethodToken } from '../method-tokens.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { isRecord, sanitizeValidationToken } from './shared-utils.js'
import { cleanSdkMetadataKeys } from './sdk-metadata-cleaner.js'

export { cleanSdkMetadataKeys }
import {
    isProjectRegistryMethodName,
    aliasValidationError,
    applyProjectNameAlias,
    normalizeProjectAliases,
    WORKSPACE_ONLY_NO_PROJECT_NUMBER_TOOLS,
} from './project-alias-helpers.js'

export {
    getActiveProjectRegistry,
    readProjectRegistryPayload,
    resolveCreateEntryProjectContext,
    resolveEffectiveProjectRegistry,
    setActiveProjectRegistry,
    setFallbackProjectRegistryLoader,
    setScopedProjectRegistryReader,
} from './project-alias-helpers.js'

import {
    AUDIT_LOG_USER_METHODS,
    GIT_SORT_BY_METHODS,
    NUMERIC_ID_KEY_SET,
    SCORE_ALIASES,
    SIMPLE_FIELD_ALIASES,
    VALIDATION_FAILED_SET,
    VALIDATION_NONE_SET,
    VALIDATION_PASSED_SET,
} from './generic-field-alias-tables.js'

export const FILE_GREP_SEARCH_METHODS = new Set([
    'grep_search', 'grepSearch', 'grep', 'file_search', 'fileSearch', 'find_in_files', 'findInFiles', 'search_files', 'searchFiles',
])
const NON_QUERY_SEARCH_METHODS = new Set([
    'search_by_date_range', 'searchByDateRange', 'team_search_by_date_range', 'teamSearchByDateRange', 'search_audit_log', 'searchAuditLog',
    'record_search_feedback', 'recordSearchFeedback', 'searchFeedback', 'search_feedback', 'rateSearch', 'rate_search',
])
const SEARCH_QUERY_ALIAS_KEYS = ['Query', 'pattern', 'text', 'search', 'q'] as const

export function normalizeSearchGrepAliases(methodName: string, obj: Record<string, unknown>): void {
    const isSearchOrGrepOrFind =
        hasMethodToken(methodName, 'search') ||
        hasMethodToken(methodName, 'grep') ||
        hasMethodToken(methodName, 'find')
    if (!isSearchOrGrepOrFind) return

    if (obj['query'] === undefined && !NON_QUERY_SEARCH_METHODS.has(methodName)) {
        for (const key of SEARCH_QUERY_ALIAS_KEYS) {
            const candidate = obj[key]
            if (typeof candidate === 'string') {
                obj['query'] = candidate
                // [INVARIANT] Delete the promoted alias so strict Zod schemas (e.g. SearchEntriesSchema)
                // do not reject the residual key as unrecognized.
                Reflect.deleteProperty(obj, key)
                break
            }
        }
    }

    if (!FILE_GREP_SEARCH_METHODS.has(methodName)) return

    if (obj['search_path'] === undefined) {
        const p = obj['searchPath'] ?? obj['SearchPath'] ?? obj['path'] ?? obj['Path'] ?? obj['dir'] ?? obj['directory'] ?? obj['cwd']
        if (typeof p === 'string') obj['search_path'] = p
    }
    if (obj['file_pattern'] === undefined) {
        const fp = obj['filePattern'] ?? obj['FilePattern'] ?? obj['include']
        if (typeof fp === 'string') obj['file_pattern'] = fp
    }
    if (obj['case_insensitive'] === undefined) {
        const ci = obj['caseInsensitive'] ?? obj['CaseInsensitive'] ?? obj['ignore_case'] ?? obj['ignoreCase']
        if (typeof ci === 'boolean') obj['case_insensitive'] = ci
    }
    if (obj['is_regex'] === undefined) {
        const ir = obj['isRegex'] ?? obj['IsRegex'] ?? obj['regex']
        if (typeof ir === 'boolean') obj['is_regex'] = ir
    }
    if (obj['match_per_line'] === undefined) {
        const mpl = obj['matchPerLine'] ?? obj['MatchPerLine']
        if (typeof mpl === 'boolean') obj['match_per_line'] = mpl
    }
}

function firstDefined(record: Record<string, unknown> | undefined, keys: readonly string[]): unknown {
    if (record === undefined) return undefined
    for (const key of keys) {
        if (record[key] !== undefined) return record[key]
    }
    return undefined
}

export function extractMetadataContextAliases(
    obj: Record<string, unknown>,
    allowWorkspaceHoist = true,
    skipProjectNumberInjection = false
): void {
    const metadata = isRecord(obj['metadata']) ? obj['metadata'] : undefined
    const context = isRecord(obj['context']) ? obj['context'] : undefined
    if (metadata === undefined && context === undefined) return
    const hasTopProjectAlias =
        obj['project'] !== undefined || obj['project_name'] !== undefined || obj['projectName'] !== undefined
    if (
        !skipProjectNumberInjection &&
        obj['project_number'] === undefined &&
        obj['projectNumber'] === undefined &&
        obj['project_id'] === undefined &&
        obj['projectId'] === undefined &&
        !hasTopProjectAlias
    ) {
        const hoistedProj =
            firstDefined(metadata, ['project_number', 'projectNumber']) ??
            firstDefined(context, ['project_number', 'projectNumber'])
        if (hoistedProj !== undefined) obj['project_number'] = hoistedProj
    }
    if (obj['session_id'] === undefined && obj['sessionId'] === undefined) {
        const hoistedSess =
            firstDefined(metadata, ['session_id', 'sessionId']) ??
            firstDefined(context, ['session_id', 'sessionId'])
        if (hoistedSess !== undefined) obj['session_id'] = hoistedSess
    }
    if (
        obj['type'] === undefined &&
        obj['entry_type'] === undefined &&
        obj['entryType'] === undefined &&
        obj['category'] === undefined
    ) {
        const hoistedType =
            firstDefined(metadata, ['type', 'entry_type', 'category']) ??
            firstDefined(context, ['type', 'entry_type', 'category'])
        if (hoistedType !== undefined) obj['type'] = hoistedType
    }
    if (obj['tags'] === undefined) {
        const hoistedTags = firstDefined(metadata, ['tags']) ?? firstDefined(context, ['tags'])
        if (hoistedTags !== undefined) obj['tags'] = hoistedTags
    }
    const hasTopWorkspaceAlias =
        obj['workspace_id'] !== undefined ||
        obj['workspaceId'] !== undefined ||
        obj['workspace'] !== undefined ||
        hasTopProjectAlias
    if (allowWorkspaceHoist && !hasTopWorkspaceAlias) {
        const hoistedWs =
            firstDefined(metadata, ['workspace_id', 'workspaceId']) ??
            firstDefined(context, ['workspace_id', 'workspaceId'])
        if (hoistedWs !== undefined) {
            obj['workspace_id'] = hoistedWs
            // [SIDE-EFFECT] Sentinel consumed by dispatch-scope/dispatch-batch-scope; boundary cleaners must strip it before strict Zod.
            obj['_alias_derived_workspace'] = true
        }
    }
}

function coerceNonProjectNumericField(
    obj: Record<string, unknown>,
    key: string,
    strVal: string
): void {
    if (!/^(?:0|[1-9]\d*)$/.test(strVal)) return
    const parsed = Number(strVal)
    if (
        Number.isSafeInteger(parsed) &&
        String(parsed) === strVal &&
        (key === 'offset' || parsed > 0)
    ) {
        obj[key] = parsed
    }
}

export const READ_ONLY_PROJECT_FILTER_METHODS = new Set([
    'get_recent_entries', 'getRecentEntries',
    'search_entries', 'searchEntries',
    'search_by_date_range', 'searchByDateRange',
    'semantic_search', 'semanticSearch',
    'hybrid_search', 'hybridSearch',
    'get_statistics', 'getStatistics',
    'list_deleted_entries', 'listDeletedEntries',
    'get_audit_log', 'getAuditLog',
    'search_audit_log', 'searchAuditLog',
    'get_cross_project_insights', 'getCrossProjectInsights',
    'team_get_recent', 'teamGetRecent',
    'team_search', 'teamSearch',
    'team_search_by_date_range', 'teamSearchByDateRange',
    'team_semantic_search', 'teamSemanticSearch',
    'team_list_deleted_entries', 'teamListDeletedEntries',
    'cross_team_search', 'crossTeamSearch',
    'team_get_statistics', 'teamGetStatistics',
    'team_get_cross_project_insights', 'teamGetCrossProjectInsights',
    'team_get_collaboration_matrix', 'teamGetCollaborationMatrix',
])

export function coerceNumericStringIds(
    obj: Record<string, unknown>,
    methodName?: string
): { error: Record<string, unknown> } | undefined {
    for (const key in obj) {
        if (!Object.hasOwn(obj, key) || !NUMERIC_ID_KEY_SET.has(key)) continue
        const val = obj[key]
        if (typeof val !== 'string') continue
        const strVal = val.trim()
        if (strVal === '') continue
        const isTargetProjKey = key === 'target_project_number' || key === 'targetProjectNumber'
        if (key === 'project_number' || key === 'projectNumber' || isTargetProjKey) {
            if (
                !isTargetProjKey &&
                strVal === '0' &&
                methodName !== undefined &&
                READ_ONLY_PROJECT_FILTER_METHODS.has(methodName)
            ) {
                obj[key] = 0
                continue
            }
            const canonical = parseCanonicalPositiveInt(strVal)
            if (canonical !== undefined) {
                obj[key] = canonical
                continue
            }
        }
        const isProjectNumKey =
            key === 'project_number' ||
            key === 'projectNumber' ||
            key === 'project_id' ||
            key === 'projectId' ||
            isTargetProjKey
        const isUpdateConfig =
            methodName === 'update_configuration' || methodName === 'updateConfiguration'
        if (/^-?\d+$/.test(strVal)) {
            if (key === 'project_number' || key === 'projectNumber' || isTargetProjKey) {
                return aliasValidationError(
                    `${isTargetProjKey ? 'target_project_number' : 'project_number'} '${strVal}' is not a canonical positive integer`,
                )
            }
            coerceNonProjectNumericField(obj, key, strVal)
        } else if (
            isProjectNumKey &&
            (isUpdateConfig ? /^(?:#|p-?)\d+$/i.test(strVal) : /^p-?\d+$/i.test(strVal))
        ) {
            const parsed = parseCanonicalPositiveInt(strVal.replace(/^(?:#|p-?)/i, ''))
            if (parsed === undefined) {
                return aliasValidationError(
                    `${isTargetProjKey ? 'target_project_number' : 'project_number'} '${sanitizeValidationToken(strVal)}' is not a canonical positive integer`,
                )
            }
            obj[key] = parsed
        } else if (key === 'project_number' || key === 'projectNumber') {
            if (methodName !== undefined && isProjectRegistryMethodName(methodName)) {
                return aliasValidationError(
                    `project_number '${sanitizeValidationToken(strVal)}' is not a canonical positive integer`,
                )
            }
            // [INVARIANT] Temporarily delete obj[key] so applyProjectNameAlias does not treat the raw string as a conflicting project_number; restore on failure.
            const preserved = obj[key]
            Reflect.deleteProperty(obj, key)
            const aliasRes = applyProjectNameAlias(
                strVal,
                obj,
                methodName !== undefined && WORKSPACE_ONLY_NO_PROJECT_NUMBER_TOOLS.has(methodName)
            )
            if (aliasRes !== 'applied') {
                obj[key] = preserved
                return aliasValidationError(
                    typeof aliasRes === 'object'
                        ? aliasRes.conflict
                        : `project_number '${sanitizeValidationToken(strVal)}' is not a number and does not match a registered project`,
                )
            }
        }
    }
    return undefined
}

export function normalizeGenericFieldAliases(
    obj: Record<string, unknown>,
    methodName?: string
): { error: Record<string, unknown> } | undefined {
    renameSimpleFieldAliases(obj, methodName)
    renameScoreAliases(obj)
    normalizeValidationStatusAlias(obj)
    const hasProjectAliasKey =
        obj['project_name'] !== undefined ||
        obj['projectName'] !== undefined ||
        obj['project'] !== undefined
    return normalizeProjectAliases(
        obj,
        hasProjectAliasKey && (methodName === undefined || !isProjectRegistryMethodName(methodName)),
        methodName !== undefined && WORKSPACE_ONLY_NO_PROJECT_NUMBER_TOOLS.has(methodName)
    )
}

const SIMPLE_ALIAS_KEYS: ReadonlySet<string> = new Set(SIMPLE_FIELD_ALIASES.map(([src]) => src))
const SCORE_ALIAS_KEYS: ReadonlySet<string> = new Set(SCORE_ALIASES.map(([src]) => src))

function hasAnyKey(obj: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
    for (const k in obj) {
        if (Object.hasOwn(obj, k) && keys.has(k)) return true
    }
    return false
}

// [INVARIANT] Preserve conflicting alias keys (obj[dst] !== obj[src]) so downstream .strict() Zod schemas fail closed (same contract in renameScoreAliases, comparing against normalizedScore).
function renameSimpleFieldAliases(obj: Record<string, unknown>, methodName?: string): void {
    if (!hasAnyKey(obj, SIMPLE_ALIAS_KEYS)) return
    const isAuditLog = methodName !== undefined && AUDIT_LOG_USER_METHODS.has(methodName)
    const isGitSort = methodName !== undefined && GIT_SORT_BY_METHODS.has(methodName)
    for (const [src, dst] of SIMPLE_FIELD_ALIASES) {
        if (src === 'user' && isAuditLog) continue
        if (dst === 'sort_by' && isGitSort) continue
        if (obj[src] !== undefined) {
            if (obj[dst] === undefined) {
                obj[dst] = obj[src]
                Reflect.deleteProperty(obj, src)
            } else if (obj[dst] === obj[src]) {
                Reflect.deleteProperty(obj, src)
            }
        }
    }
}

function renameScoreAliases(obj: Record<string, unknown>): void {
    if (!hasAnyKey(obj, SCORE_ALIAS_KEYS)) return
    for (const [aliasKey, targetKey] of SCORE_ALIASES) {
        if (obj[aliasKey] !== undefined) {
            const rawScore = obj[aliasKey]
            const normalizedScore =
                typeof rawScore === 'string' && /^\d+(?:\.\d+)?$/.test(rawScore.trim())
                    ? Number(rawScore.trim())
                    : rawScore
            if (obj[targetKey] === undefined) {
                obj[targetKey] = normalizedScore
                Reflect.deleteProperty(obj, aliasKey)
            } else if (obj[targetKey] === normalizedScore) {
                Reflect.deleteProperty(obj, aliasKey)
            }
        }
    }
}

function normalizeValidationStatusAlias(obj: Record<string, unknown>): void {
    if (obj['validation_status'] !== undefined && obj['validation_status'] !== null) {
        const vs = typeof obj['validation_status'] === 'string' ? obj['validation_status'].trim().toLowerCase() : obj['validation_status']
        if (vs === true || (typeof vs === 'string' && VALIDATION_PASSED_SET.has(vs))) {
            obj['validation_status'] = 'passed'
        } else if (vs === false || (typeof vs === 'string' && VALIDATION_FAILED_SET.has(vs))) {
            obj['validation_status'] = 'failed'
        } else if (typeof vs === 'string' && VALIDATION_NONE_SET.has(vs)) {
            obj['validation_status'] = 'none'
        }
    }
}

export { normalizeExecuteCodeAliases } from './execute-code-aliases.js'
