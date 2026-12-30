import { classifyControlFlagAlias } from '../../utils/use-test-db-key.js'
import { ENTRY_TYPE_ALIASES } from './shared-utils.js'
import { FILE_GREP_SEARCH_METHODS, getActiveProjectRegistry } from './generic-field-aliases.js'
import { DUMMY_SQL_EXECUTION_TOOL_NAMES } from '../../handlers/tools/core/dummy-healing/alias-catalog.js'

export const EXECUTE_METHODS = new Set([
    'execute', 'execute_code', 'executeCode', 'mj_execute_code', 'mjExecuteCode', 'mysql_execute_code', 'mysqlExecuteCode',
    ...DUMMY_SQL_EXECUTION_TOOL_NAMES,
])
export const CREATE_ENTRY_METHODS = new Set([
    'create_entry', 'createEntry', 'create_entry_minimal', 'createEntryMinimal', 'team_create_entry', 'teamCreateEntry',
])
export const BATCH_CREATE_ENTRY_METHODS = new Set([
    'batch_create_entries', 'batchCreateEntries', 'team_batch_create_entries', 'teamBatchCreateEntries',
])
export const IMPORT_EXTERNAL_METHODS: ReadonlySet<string> = new Set([
    'import_external', 'importExternal', 'team_import_external', 'teamImportExternal',
])
export const UPDATE_ENTRY_METHODS: ReadonlySet<string> = new Set([
    'update_entry', 'updateEntry', 'team_update_entry', 'teamUpdateEntry',
])

const NON_CANONICAL_GENERIC_KEYS: ReadonlySet<string> = new Set([
    'workspace', 'project', 'project_id', 'project_name', 'context', 'metadata', 'q', 'pattern',
    'search', 'term', 'keyword', 'type', 'item_type', 'category', 'body', 'text', 'id', 'ids',
    'repo', 'repo_name', 'repository', 'filename', 'sort', 'order', 'order_by',
    'archived', 'is_archived', 'tag', 'cursor', 'confidence', 'trust', 'impact', 'validation',
    'severity', 'msg', 'user', 'include_relations', 'anchor', 'file_anchors',
])

const NUMERIC_COERCE_KEYS: ReadonlySet<string> = new Set([
    'entry_id', 'from_entry_id', 'to_entry_id', 'project_number', 'target_project_number', 'issue_number', 'issue_id',
    'pr_number', 'pr_id', 'pull_number', 'pull_request_id', 'milestone_number', 'milestone_id',
    'offset', 'limit', 'pass_count',
])

function isUpperAsciiKey(key: string): boolean {
    for (let i = 0; i < key.length; i++) {
        const c = key.charCodeAt(i)
        if (c >= 65 && c <= 90) return true
    }
    return false
}

const GENERIC_STRING_ID_KEYS: ReadonlySet<string> = new Set([
    'workspace_id', 'target_workspace_id', 'session_id', 'item_id', 'node_id', 'client_id',
])

const EXECUTE_NON_CANONICAL_KEYS: ReadonlySet<string> = new Set([
    ...NON_CANONICAL_GENERIC_KEYS, 'read_only',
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

const WORKSPACE_CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/u

function isValidGenericKey(key: string, val: unknown, disallowedKeys: ReadonlySet<string>): boolean {
    if (key.charCodeAt(0) === 95 && key !== '_journal') return false
    if (key === 'constructor' || key === 'prototype') return false
    if (isUpperAsciiKey(key) || disallowedKeys.has(key)) return false
    const flagInfo = classifyControlFlagAlias(key)
    if (flagInfo !== 'none' && (flagInfo === 'overpadded' || key !== flagInfo.canonical)) {
        return false
    }
    if ((key === 'workspace_id' || key === 'target_workspace_id') && val !== undefined) {
        if (
            typeof val !== 'string' ||
            val.length > 255 ||
            val !== val.trim() ||
            WORKSPACE_CONTROL_CHAR_RE.test(val) ||
            (key === 'target_workspace_id' && val === '')
        ) {
            return false
        }
    }
    if (key === 'entry_type' && typeof val === 'string') {
        const etNorm = val.toLowerCase().trim()
        if (val !== etNorm || Object.hasOwn(ENTRY_TYPE_ALIASES, etNorm)) return false
    }
    if (typeof val === 'string' && (NUMERIC_COERCE_KEYS.has(key) || (!GENERIC_STRING_ID_KEYS.has(key) && key.endsWith('_id')))) {
        return false
    }
    return true
}

function isCleanCanonicalExecuteRecord(obj: Record<string, unknown>): boolean {
    if (typeof obj['code'] !== 'string') return false
    for (const key in obj) {
        if (!Object.hasOwn(obj, key) || key === 'context') continue
        if (!isValidGenericKey(key, obj[key], EXECUTE_NON_CANONICAL_KEYS)) return false
    }
    return isValidSortByValue(obj['sort_by']) && isValidValidationStatusField(obj['validation_status'])
}

function isCleanCreateWorkspaceScope(obj: Record<string, unknown>): boolean {
    const rawWs = obj['workspace_id']
    if (rawWs === undefined) {
        return (
            obj['project_number'] === undefined &&
            (process.env['MCP_WORKSPACE_ID'] === undefined ||
                process.env['MCP_WORKSPACE_ID'].trim() === '')
        )
    }
    if (typeof rawWs !== 'string' || rawWs !== rawWs.trim()) return false
    const wsTrim = rawWs
    if (wsTrim === '' || wsTrim === '*') return true
    if (wsTrim.toLowerCase() === 'default') return obj['project_number'] === undefined
    const proj = obj['project_number']
    const reg = getActiveProjectRegistry()
    return (
        reg !== undefined &&
        typeof proj === 'number' &&
        Number.isSafeInteger(proj) &&
        proj > 0 &&
        Object.hasOwn(reg, wsTrim) &&
        reg[wsTrim]?.project_number === proj
    )
}

function isCleanCanonicalMutationRecord(obj: Record<string, unknown>, isUpdate: boolean): boolean {
    if (!isUpdate && (typeof obj['content'] !== 'string' || Object.hasOwn(obj, 'title') || Object.hasOwn(obj, 'anchors') || !isCleanCreateWorkspaceScope(obj))) {
        return false
    }
    if (typeof obj['content'] === 'string' && obj['content'].includes('\\')) return false
    for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue
        if (CREATE_UPDATE_SYNTHESIS_KEYS.has(key) || !isValidGenericKey(key, obj[key], NON_CANONICAL_GENERIC_KEYS)) return false
    }
    return isValidSortByValue(obj['sort_by']) && isValidValidationStatusField(obj['validation_status'])
}

// [INVARIANT] Conservatively return false whenever slow-path alias rewrites, scope pairing, anchor container aliases (`anchor`/`file_anchors`), create-entry `anchors` healing, or validation errors apply (`update_entry` allows canonical `anchors`).
export function isCleanCanonicalGenericRecord(obj: Record<string, unknown>, methodName: string): boolean {
    const proto: unknown = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) return false
    if (EXECUTE_METHODS.has(methodName)) return isCleanCanonicalExecuteRecord(obj)
    if (CREATE_ENTRY_METHODS.has(methodName)) return isCleanCanonicalMutationRecord(obj, false)
    if (UPDATE_ENTRY_METHODS.has(methodName)) return isCleanCanonicalMutationRecord(obj, true)
    if (
        BATCH_CREATE_ENTRY_METHODS.has(methodName) ||
        IMPORT_EXTERNAL_METHODS.has(methodName) ||
        FILE_GREP_SEARCH_METHODS.has(methodName)
    ) {
        return false
    }
    for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue
        if (!isValidGenericKey(key, obj[key], NON_CANONICAL_GENERIC_KEYS)) return false
    }
    return isValidSortByValue(obj['sort_by']) && isValidValidationStatusField(obj['validation_status'])
}
