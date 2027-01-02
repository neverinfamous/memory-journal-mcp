/**
 * Key normalization and camelCase-to-snake_case conversion for Code Mode API.
 */

import {
    ENTRY_TYPE_ALIASES,
    isDbSourceSelector,
    isRecord,
    PARAM_ALIASES,
    TAG_ALIASES,
} from '../normalizers/shared-utils.js'
import { classifyControlFlagAlias } from '../../utils/use-test-db-key.js'
import { hasMethodToken, methodTokens } from '../method-tokens.js'
import {
    coerceNumericValue,
    healArchitectureAndDecisionType,
    postProcessNormalizedKeys,
    preserveControlFlagAlias,
    STRING_ID_KEYS,
    toSnakeCaseKey,
    unwrapNestedEntryOrFilterRecord,
} from './key-normalizer-postprocess.js'
import {
    LINK_ALIAS_KEYS,
    resolveLinkOrUnlinkKey,
    shouldPreserveConflictingCamelAlias,
    UNLINK_ALIAS_KEYS,
    UPDATE_CONFIG_CONFLICT_SNAKE_KEYS,
} from './key-normalizer-link-keys.js'
export { toSnakeCaseKey, UPDATE_CONFIG_CONFLICT_SNAKE_KEYS }

const CONTENT_LIKE_KEYS = new Set(['message', 'msg', 'name', 'heading', 'subject', 'description', 'content', 'comment'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const GITHUB_METHOD_TOKENS = new Set(['github', 'issue', 'issues', 'pr', 'prs', 'milestone', 'milestones'])
const FRESH_NORMALIZED_RECORDS = new WeakSet()
const FAST_STRING_ID_KEYS = STRING_ID_KEYS
const FAST_BLOCKED_KEYS = new Set([
    'id',
    'type',
    'filename',
    'target_user',
    'entry',
    'filter',
    'tag',
    'commits',
    'anchor',
    'anchors',
    'file_anchors',
    'sort_by',
    'auto_context',
    'entries',
    'updates',
    'entry_ids',
    'relationships',
    'scope_path',
])
const ARCH_DECISION_LOWER = new Set([
    'architecture',
    'architecture_decision',
    'architecture-decision',
    'architectural_decision',
    'architectural-decision',
    'adr',
    'decision',
])

function isCleanTagArray(val: unknown, isPositiveTags: boolean): boolean {
    if (!Array.isArray(val)) return val === undefined
    for (const item of val as unknown[]) {
        if (typeof item !== 'string') continue
        const trimmedLower = item.trim().toLowerCase()
        if (
            (isPositiveTags && (trimmedLower === 'session-summary' || trimmedLower === 'commit-narrative')) ||
            Object.hasOwn(TAG_ALIASES, trimmedLower)
        ) {
            return false
        }
    }
    return true
}

// [INVARIANT] Fast path bypasses full normalization/post-processing; add any new alias or post-process rule to FAST_BLOCKED_KEYS.
function isCleanCanonicalSnakeRecord(
    obj: Record<string, unknown>,
    methodName: string | undefined
): boolean {
    const isLinkMethod = methodName !== undefined && hasMethodToken(methodName, 'link')
    const isUnlinkMethod = methodName !== undefined && hasMethodToken(methodName, 'unlink')
    const isGithubTool =
        methodName !== undefined && methodTokens(methodName).some((token) => GITHUB_METHOD_TOKENS.has(token))
    for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue
        if (
            FORBIDDEN_KEYS.has(key) ||
            HAS_UPPER_RE.test(key) ||
            FAST_BLOCKED_KEYS.has(key) ||
            Object.hasOwn(PARAM_ALIASES, key)
        ) {
            return false
        }
        if ((isLinkMethod && LINK_ALIAS_KEYS.has(key)) || (isUnlinkMethod && UNLINK_ALIAS_KEYS.has(key))) {
            return false
        }
        if (CONTENT_LIKE_KEYS.has(key) && (key !== 'content' || isGithubTool)) return false
        const val = obj[key]
        const flagInfo = classifyControlFlagAlias(key)
        if (
            flagInfo !== 'none' &&
            (flagInfo === 'overpadded' || key !== flagInfo.canonical || val === undefined)
        ) {
            return false
        }
        if (
            key === 'content' &&
            typeof val === 'string' &&
            val.includes('#') &&
            SESSION_ACCOMPLISHED_RE.test(val)
        ) {
            return false
        }
        if ((key === 'tags' || key === 'exclude_tags') && !isCleanTagArray(val, key === 'tags')) return false
        if (
            !FAST_STRING_ID_KEYS.has(key) &&
            (key.endsWith('_id') || key === 'project_number' || key === 'target_project_number') &&
            typeof val === 'string'
        ) {
            return false
        }
        if ((key.endsWith('_ids') || key === 'ids') && Array.isArray(val)) {
            for (const elem of val as unknown[]) {
                if (typeof elem === 'string') return false
            }
        }
        if (key === 'entry_type' && typeof val === 'string') {
            const lower = val.trim().toLowerCase()
            if (Object.hasOwn(ENTRY_TYPE_ALIASES, lower) || ARCH_DECISION_LOWER.has(lower)) return false
        }
    }
    return true
}

/** Mark a host-private record (e.g., MessagePort structured clone) so `dispatch-scope` skips cloning on identity fast-paths. */
export function markFreshNormalizedRecord(record: unknown): void {
    if (isRecord(record)) {
        FRESH_NORMALIZED_RECORDS.add(record)
    }
}

/** Returns true once when `record` was freshly created by `convertKeysToSnakeCase` or marked via `markFreshNormalizedRecord`. */
export function consumeFreshNormalizedRecord(record: unknown): boolean {
    return isRecord(record) && FRESH_NORMALIZED_RECORDS.delete(record)
}

/**
 * Convert camelCase object keys to snake_case and apply context-aware alias mapping.
 */
export function convertKeysToSnakeCase(obj: Record<string, unknown>, methodName?: string): Record<string, unknown> {
    if (isCleanCanonicalSnakeRecord(obj, methodName)) {
        return obj
    }
    if (isRecord(obj['entry'])) obj = unwrapNestedEntryOrFilterRecord(obj, 'entry')
    if (isRecord(obj['filter'])) obj = unwrapNestedEntryOrFilterRecord(obj, 'filter')

    const methodLower = methodName?.toLowerCase()
    const isLinkMethod = methodName !== undefined && hasMethodToken(methodName, 'link')
    const isUnlinkMethod = methodName !== undefined && hasMethodToken(methodName, 'unlink')
    const isGithubTool =
        methodName !== undefined && methodTokens(methodName).some((token) => GITHUB_METHOD_TOKENS.has(token))

    const ctx: KeyContext = { obj, result: {}, methodName, methodLower, isLinkMethod, isUnlinkMethod, isGithubTool }
    const result = ctx.result
    for (const [key, value] of Object.entries(obj)) {
        if (FORBIDDEN_KEYS.has(key)) continue
        const rawFlag = classifyControlFlagAlias(key)
        if (rawFlag === 'overpadded') {
            if (value !== undefined) result[key] = value
            continue
        }
        if (rawFlag !== 'none') {
            preserveControlFlagAlias(result, rawFlag, value)
            continue
        }
        let snakeKey = resolveBaseSnakeKey(key, ctx)

        snakeKey = resolveAliasedKey(snakeKey, value, ctx)
        snakeKey = resolveContentLikeKey(snakeKey, ctx)
        if (FORBIDDEN_KEYS.has(snakeKey)) continue

        const aliasedFlag = classifyControlFlagAlias(snakeKey)
        if (aliasedFlag !== 'none' && aliasedFlag !== 'overpadded') {
            preserveControlFlagAlias(result, aliasedFlag, value)
            continue
        }
        const conflictAction = shouldPreserveConflictingCamelAlias(key, snakeKey, value, obj, result)
        if (conflictAction === 'keep-camel') {
            result[key] = value
            continue
        }
        if (conflictAction === 'skip-camel') {
            continue
        }
        if (value === undefined && Object.hasOwn(result, snakeKey) && result[snakeKey] !== undefined) {
            continue
        }

        const coerced = coerceNumericValue(snakeKey, value, methodLower)
        if (coerced !== undefined) {
            result[snakeKey] = coerced.value
            continue
        }

        result[snakeKey] = value
    }

    postProcessNormalizedKeys(result, methodLower)
    healArchitectureAndDecisionType(obj, result)
    FRESH_NORMALIZED_RECORDS.add(result)
    return result
}

interface KeyContext {
    obj: Record<string, unknown>
    result: Record<string, unknown>
    methodName: string | undefined
    methodLower: string | undefined
    isLinkMethod: boolean
    isUnlinkMethod: boolean
    isGithubTool: boolean
}

function hasDefinedKey(record: Record<string, unknown>, key: string): boolean {
    return Object.hasOwn(record, key) && record[key] !== undefined
}

const HAS_UPPER_RE = /[A-Z]/
const SESSION_ACCOMPLISHED_RE = /(?:^|[\r\n])[ \t]*#{1,6}[ \t]+Accomplished\b/i

function isExactMethod(methodLower: string | undefined, names: readonly string[]): boolean {
    return methodLower !== undefined && names.includes(methodLower)
}

const EXPORT_MARKDOWN_METHODS = ['export_markdown', 'exportmarkdown', 'team_export_markdown', 'teamexportmarkdown']
const IMPORT_EXTERNAL_METHODS = ['import_external', 'importexternal', 'team_import_external', 'teamimportexternal']
const IMPORT_MARKDOWN_METHODS = ['import_markdown', 'importmarkdown', 'team_import_markdown', 'teamimportmarkdown']
const MERGE_TAG_METHODS_LOWER = ['merge_tags', 'mergetags', 'team_merge_tags', 'teammergetags']
const AUDIT_RUN_KIND_METHODS_LOWER = ['record_audit_run', 'recordauditrun', 'list_audit_runs', 'listauditruns']

/** camelCase → snake_case plus context-aware renames (id, link params, type, filename, target_user). */
function resolveBaseSnakeKey(key: string, ctx: KeyContext): string {
    const { obj, result, methodLower, isLinkMethod, isUnlinkMethod } = ctx
    let snakeKey = toSnakeCaseKey(key)

    if (snakeKey === 'id' && !hasDefinedKey(obj, 'entry_id') && !hasDefinedKey(obj, 'entryId')) {
        snakeKey = 'entry_id'
    } else if (isLinkMethod || isUnlinkMethod) {
        snakeKey = resolveLinkOrUnlinkKey(snakeKey, obj, result, isLinkMethod)
    } else if (snakeKey === 'type') {
        if (
            methodLower !== undefined &&
            (methodLower === 'export' ||
                methodLower === 'export_entries' ||
                methodLower === 'exportentries' ||
                methodLower === 'team_export_entries' ||
                methodLower === 'teamexportentries')
        ) {
            snakeKey = 'format'
        } else if (
            !hasDefinedKey(obj, 'entry_type') &&
            !hasDefinedKey(obj, 'flag_type') &&
            !hasDefinedKey(result, 'entry_type') &&
            !hasDefinedKey(result, 'flag_type')
        ) {
            snakeKey = 'entry_type'
        }
    } else if (
        snakeKey === 'filename' &&
        !hasDefinedKey(obj, 'source_dir') &&
        !hasDefinedKey(result, 'source_dir') &&
        (isExactMethod(methodLower, IMPORT_MARKDOWN_METHODS) ||
            isExactMethod(methodLower, IMPORT_EXTERNAL_METHODS))
    ) {
        if (hasDefinedKey(obj, 'project_number') || hasDefinedKey(obj, 'tags') || hasDefinedKey(obj, 'dry_run')) {
            snakeKey = 'source_dir'
        }
    } else if (
        snakeKey === 'target_user' &&
        !hasDefinedKey(obj, 'author') &&
        !hasDefinedKey(result, 'author')
    ) {
        if (hasDefinedKey(obj, 'role') || hasDefinedKey(result, 'role')) snakeKey = 'author'
    }
    return snakeKey
}

function entryAliasReplacement(value: unknown, methodName: string | undefined): string | undefined {
    if (isRecord(value)) return undefined
    if (typeof value !== 'string') return undefined
    const numeric = /^\d+$/.test(value.trim())
    const contentMethod =
        methodName !== undefined &&
        (hasMethodToken(methodName, 'create') ||
            hasMethodToken(methodName, 'add') ||
            hasMethodToken(methodName, 'insert') ||
            (hasMethodToken(methodName, 'log') && !hasMethodToken(methodName, 'audit')))
    if (!numeric || contentMethod) return 'content'
    return undefined
}

function pathAliasReplacement(methodLower: string | undefined): string | undefined {
    if (isExactMethod(methodLower, EXPORT_MARKDOWN_METHODS)) return 'output_dir'
    if (
        isExactMethod(methodLower, IMPORT_MARKDOWN_METHODS) ||
        isExactMethod(methodLower, IMPORT_EXTERNAL_METHODS)
    ) {
        // Sentinel telling resolveAliasedKey to keep PARAM_ALIASES['path'] ('source_dir').
        return 'keep'
    }
    return undefined
}

/** Applies PARAM_ALIASES unless a method/context-specific rule suppresses or redirects the alias. */
function resolveAliasedKey(startKey: string, value: unknown, ctx: KeyContext): string {
    const { obj, result, methodName, methodLower, isGithubTool } = ctx
    const alias = PARAM_ALIASES[startKey]
    if (alias === undefined || hasDefinedKey(obj, alias) || hasDefinedKey(result, alias)) return startKey

    if (startKey === 'entry') {
        if (isRecord(value)) return startKey
        return entryAliasReplacement(value, methodName) ?? alias
    }
    if (startKey === 'user' && (methodLower === 'search_audit_log' || methodLower === 'searchauditlog')) {
        return startKey
    }
    if (startKey === 'kind' && isExactMethod(methodLower, AUDIT_RUN_KIND_METHODS_LOWER)) {
        if (!hasDefinedKey(obj, 'audit_kind') && !hasDefinedKey(obj, 'auditKind') && !hasDefinedKey(result, 'audit_kind')) {
            return 'audit_kind'
        }
        return startKey
    }
    if ((startKey === 'title' || startKey === 'body' || startKey === 'comment') && isGithubTool) {
        return startKey
    }
    if (
        startKey === 'keep' &&
        !(methodName !== undefined && hasMethodToken(methodName, 'cleanup') && hasMethodToken(methodName, 'backups'))
    ) {
        return startKey
    }
    if (startKey === 'source') {
        if (isExactMethod(methodLower, IMPORT_EXTERNAL_METHODS)) return 'source_format'
        if (
            isExactMethod(methodLower, MERGE_TAG_METHODS_LOWER) ||
            (methodLower === undefined && !isDbSourceSelector(obj))
        ) {
            return alias
        }
        return startKey
    }
    if (startKey === 'target') {
        if (
            isExactMethod(methodLower, MERGE_TAG_METHODS_LOWER) ||
            (methodLower === undefined && value !== 'personal' && value !== 'team' && value !== 'both')
        ) {
            return alias
        }
        return startKey
    }
    if (startKey === 'path') {
        const pathKey = pathAliasReplacement(methodLower)
        if (pathKey === 'keep') return alias
        if (pathKey !== undefined) return pathKey
        return startKey
    }
    const isCreateEntry =
        methodName !== undefined &&
        hasMethodToken(methodName, 'create') &&
        (hasMethodToken(methodName, 'entry') || hasMethodToken(methodName, 'entries'))
    const isUpdateEntry =
        methodName !== undefined &&
        hasMethodToken(methodName, 'update') &&
        (hasMethodToken(methodName, 'entry') || hasMethodToken(methodName, 'entries'))
    if (startKey === 'title' && isUpdateEntry) {
        return startKey
    }
    const contentKeys = startKey === 'text' || startKey === 'body' || startKey === 'note' || startKey === 'title'
    if (contentKeys && methodName !== undefined && !(isGithubTool || isCreateEntry || isUpdateEntry)) {
        return startKey
    }
    return alias
}

/** Redirects content-like keys (message/name/description/...) to the right field per tool family. */
function resolveContentLikeKey(startKey: string, ctx: KeyContext): string {
    const { obj, result, methodName, isGithubTool } = ctx
    let snakeKey = startKey
    if (CONTENT_LIKE_KEYS.has(snakeKey)) {
        const isEntryOp =
            methodName !== undefined &&
            (hasMethodToken(methodName, 'entry') || hasMethodToken(methodName, 'entries')) &&
            !hasMethodToken(methodName, 'link')
        const isCreateEntry = isEntryOp && hasMethodToken(methodName, 'create')
        const isUpdateEntry = isEntryOp && hasMethodToken(methodName, 'update')
        if (isGithubTool) {
            if (snakeKey === 'name') {
                if (!hasDefinedKey(obj, 'title') && !hasDefinedKey(result, 'title')) snakeKey = 'title'
            } else if (
                snakeKey === 'description' &&
                methodName !== undefined &&
                (hasMethodToken(methodName, 'milestone') ||
                    hasMethodToken(methodName, 'milestones') ||
                    hasMethodToken(methodName, 'project'))
            ) {
                snakeKey = 'description'
            } else if (
                methodName !== undefined &&
                hasMethodToken(methodName, 'close') &&
                (snakeKey === 'message' || snakeKey === 'msg' || snakeKey === 'content')
            ) {
                if (!hasDefinedKey(obj, 'comment') && !hasDefinedKey(result, 'comment')) snakeKey = 'comment'
            } else if (!hasDefinedKey(obj, 'body') && !hasDefinedKey(result, 'body') && snakeKey !== 'comment') {
                snakeKey = 'body'
            }
        } else if (isUpdateEntry && (snakeKey === 'name' || snakeKey === 'heading' || snakeKey === 'subject')) {
            if (!hasDefinedKey(obj, 'title') && !hasDefinedKey(result, 'title')) snakeKey = 'title'
        } else if (isCreateEntry || isUpdateEntry) {
            // [INVARIANT] Only entry mutations redirect message/description/... into `content`; project,
            // milestone, member, or config mutations keep their own `name`/`description` keys.
            if (!hasDefinedKey(obj, 'content') && !hasDefinedKey(result, 'content')) {
                snakeKey = 'content'
            } else if (snakeKey === 'name' || snakeKey === 'heading' || snakeKey === 'subject') {
                snakeKey = 'title'
            }
        }
    }
    return snakeKey
}
