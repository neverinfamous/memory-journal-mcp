import { classifyControlFlagAlias } from '../../utils/use-test-db-key.js'
import { isDbSourceSelector, isRecord } from './shared-utils.js'

const EXPLICIT_CODE_ALIAS_KEYS = [
    'script',
    'js',
    'javascript',
    'command',
    'executionCode',
    'execution_code',
    'eval',
    'source',
    'code_snippet',
    'raw_code',
    'statement',
    'statements',
    'codeBlock',
    'code_block',
    'script_content',
    'js_code',
    'code_string',
] as const

export const NON_CODE_METADATA_KEYS = new Set([
    'repo',
    'repo_name',
    'repoName',
    'repository',
    'workspace_id',
    'workspaceId',
    'workspace',
    'target_workspace_id',
    'targetWorkspaceId',
    'entry_id',
    'entryId',
    'id',
    'entry_ids',
    'entryIds',
    'ids',
    'query_id',
    'queryId',
    'useful',
    'reset',
    'reason',
    'project_number',
    'projectNumber',
    'project_id',
    'projectId',
    'project_name',
    'projectName',
    'project',
    'expected_version',
    'auto_version',
    'autoVersion',
    'query',
    'search',
    'q',
    'term',
    'keyword',
    'category',
    'topic',
    'mode',
    'limit',
    'offset',
    'context',
    'session_id',
    'sessionId',
    'timeout',
    'timeout_ms',
    'timeoutMs',
    'max_bytes',
    'maxBytes',
    'max_result_size',
    'maxResultSize',
    'max_result_size_bytes',
    'maxResultSizeBytes',
    'max_result_size_kb',
    'maxResultSizeKb',
    'readonly',
    'readOnly',
    'read_only',
    'dry_run',
    'dryRun',
    'use_test_db',
    'useTestDb',
    'owner',
    'cwd',
    'branch',
    'group_name',
    'groupName',
    'entry_type',
    'entryType',
    'type',
    'significance_type',
    'significanceType',
    'validation_status',
    'validationStatus',
    'validation',
    'title',
    'tags',
    'author',
    'is_personal',
    'isPersonal',
    'share_with_team',
    'shareWithTeam',
    'share_team',
    'shareTeam',
    'team',
    'expectedVersion',
    'auto_context',
    'autoContext',
    'impact_score',
    'impactScore',
    'impact',
    'trust_score',
    'trustScore',
    'trust',
    'relationships',
    'anchors',
    'learned_context',
    'learnedContext',
    'lesson',
    'learning',
    'insight',
    'knowledge',
    'rule',
    'takeaway',
    'finding',
    'discovery',
    'operation',
    'op',
    'action',
    'task',
    'tool',
    'method',
    'function',
])

const ENTRY_CONTENT_ALIAS_KEYS = [
    'learned_context',
    'learnedContext',
    'lesson',
    'insight',
    'knowledge',
] as const

const DISCRIMINATOR_KEYS = ['action', 'operation', 'op', 'tool', 'method', 'function'] as const
const NON_ACTION_DISCRIMINATORS = ['operation', 'op', 'tool', 'method', 'function'] as const

const WHITESPACE_RE = /\s/
const CODE_PUNCT_RE = /[(.=[\];{}`'"]/

function findFallbackCodeString(obj: Record<string, unknown>): string | undefined {
    for (const [k, v] of Object.entries(obj)) {
        if (typeof v !== 'string' || NON_CODE_METADATA_KEYS.has(k)) continue
        const trimmed = v.trim()
        if (trimmed.length > 0 && (WHITESPACE_RE.test(trimmed) || CODE_PUNCT_RE.test(trimmed))) {
            return v
        }
    }
    return undefined
}

function deleteRepoAlias(
    obj: Record<string, unknown>,
    key: 'repo_name' | 'repoName' | 'repository'
): void {
    if (key === 'repo_name') delete obj['repo_name']
    else if (key === 'repoName') delete obj['repoName']
    else delete obj['repository']
}

// [INVARIANT] `undefined` aliases are skipped; the first defined alias promotes into `readonly` when
// unset, matching aliases are deleted, and conflicting non-`readOnly`/non-`read_only` aliases spill
// into `readOnly` (when unset or equal to `readonly`) before deletion so downstream validation fails closed.
function normalizeReadonlyAliases(obj: Record<string, unknown>): void {
    let toProcess: string[] | undefined
    for (const k in obj) {
        if (!Object.hasOwn(obj, k) || k === 'readonly' || k.length > 64) continue
        const flagInfo = classifyControlFlagAlias(k)
        if (flagInfo === 'none' || flagInfo === 'overpadded' || flagInfo.kind !== 'readonly') continue
        toProcess ??= []
        toProcess.push(k)
    }
    if (toProcess === undefined) return
    for (const k of toProcess) {
        const val = obj[k]
        if (val === undefined) continue
        if (obj['readonly'] === undefined) {
            obj['readonly'] = val
            Reflect.deleteProperty(obj, k)
        } else if (Object.is(obj['readonly'], val)) {
            Reflect.deleteProperty(obj, k)
        } else if (k !== 'readOnly' && k !== 'read_only') {
            if (obj['readOnly'] === undefined || obj['readOnly'] === obj['readonly']) {
                obj['readOnly'] = val
            }
            Reflect.deleteProperty(obj, k)
        }
    }
}

const NON_DISCRIMINATOR_CODE_ALIAS_KEYS = [
    'script', 'js', 'javascript', 'command', 'executionCode', 'execution_code', 'content',
    'eval', 'source', 'body', 'expression', 'fn', 'exec',
    'code_snippet', 'raw_code', 'statement', 'statements', 'codeBlock',
    'code_block', 'script_content', 'js_code', 'code_string',
    'instruction', 'instructions', 'input', 'payload', 'text',
] as const

function findFirstNonEmptyCodeAlias(
    obj: Record<string, unknown>,
    keys: readonly string[],
    sourceIsSelector: boolean
): string | undefined {
    for (const key of keys) {
        if (key === 'source' && sourceIsSelector) continue
        const val = obj[key]
        if (typeof val === 'string' && val.length > 0) return val
    }
    return undefined
}

/** Stringify a structured payload into `code` without duplicating `context` (5 MiB budget vs 50 KiB `code` cap). */
function stringifyStructuredCodePayload(obj: Record<string, unknown>): string | undefined {
    try {
        if (!Object.hasOwn(obj, 'context')) return JSON.stringify(obj)
        const pairs: string[] = []
        for (const [k, v] of Object.entries(obj)) {
            if (k === 'context') continue
            const serialized = JSON.stringify(v)
            if (serialized !== undefined) pairs.push(`${JSON.stringify(k)}:${serialized}`)
        }
        return `{${pairs.join(',')}}`
    } catch {
        return undefined
    }
}

/**
 * Normalizes alternative Code Mode execution payload aliases into `code` while
 * preserving read-only `query` calls and non-code metadata parameters.
 */
export function normalizeExecuteCodeAliases(obj: Record<string, unknown>): void {
    for (const k of ['repo_name', 'repoName', 'repository'] as const) {
        const val = obj[k]
        if (val === undefined) continue
        const cur = obj['repo']
        if (cur === undefined || (typeof cur === 'string' && cur.trim() === '' && typeof val === 'string' && val.trim() !== '')) {
            obj['repo'] = val
            deleteRepoAlias(obj, k)
        } else if (Object.is(cur, val) || (typeof cur === 'string' && typeof val === 'string' && cur.trim() === val.trim())) {
            deleteRepoAlias(obj, k)
        }
    }
    normalizeReadonlyAliases(obj)
    if (obj['code'] !== undefined) return

    const hasDiscriminator = DISCRIMINATOR_KEYS.some((k) => obj[k] !== undefined)
    const sourceIsSelector = isDbSourceSelector(obj, hasDiscriminator)
    if (!hasDiscriminator && typeof obj['query'] === 'string' && obj['query'].trim().length > 0) {
        if (findFirstNonEmptyCodeAlias(obj, EXPLICIT_CODE_ALIAS_KEYS, sourceIsSelector) === undefined) {
            return
        }
    }

    if (hasDiscriminator) {
        const explicitCodeAlias = findFirstNonEmptyCodeAlias(obj, EXPLICIT_CODE_ALIAS_KEYS, sourceIsSelector)
        if (explicitCodeAlias !== undefined) {
            obj['code'] = explicitCodeAlias
            return
        }
        const hasNonActionDiscriminator = NON_ACTION_DISCRIMINATORS.some((k) => obj[k] !== undefined)
        if (obj['action'] !== undefined && !hasNonActionDiscriminator) {
            const serialized = stringifyStructuredCodePayload(obj)
            if (serialized !== undefined) obj['code'] = serialized
        }
        return
    }

    const codeAlias = findFirstNonEmptyCodeAlias(obj, NON_DISCRIMINATOR_CODE_ALIAS_KEYS, sourceIsSelector)
    if (codeAlias !== undefined) obj['code'] = codeAlias
    else {
        const entryContentAlias = ENTRY_CONTENT_ALIAS_KEYS.map((key) => obj[key]).find(
            (val): val is string => typeof val === 'string' && val.trim().length > 0
        )
        if (entryContentAlias !== undefined) {
            if (obj['content'] === undefined) obj['content'] = entryContentAlias
            return
        }
        if (isRecord(obj['payload']) || isRecord(obj['entry']) || isRecord(obj['input'])) {
            const serialized = stringifyStructuredCodePayload(obj)
            if (serialized !== undefined) obj['code'] = serialized
        } else if (obj['task'] !== undefined || obj['notes'] !== undefined || obj['changes'] !== undefined) {
            const serialized = stringifyStructuredCodePayload(obj)
            if (serialized !== undefined) obj['code'] = serialized
        } else {
            const fallbackCode = findFallbackCodeString(obj)
            if (fallbackCode !== undefined) obj['code'] = fallbackCode
        }
    }
}
