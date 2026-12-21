/**
 * Post-processing helpers for key normalization.
 * Worker-thread safe (no host DB, config-file, or external npm imports).
 */

import { isRecord, TAG_ALIASES, ENTRY_TYPE_ALIASES, healSessionSummaryContent, healAutoContext } from '../normalizers/shared-utils.js'
import { healAnchorsField, healSortByField } from '../../handlers/tools/schemas/hallucination-healer-fields.js'
import { RELATIONSHIP_TARGET_KEYS, RELATIONSHIP_TYPE_KEYS, pickRecordField } from '../../handlers/tools/schemas/entry-constants.js'
import { classifyControlFlagAlias, type ControlFlagAliasInfo } from '../../utils/use-test-db-key.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { READ_ONLY_PROJECT_FILTER_METHODS } from '../normalizers/generic-field-aliases.js'
import { toSnakeCaseKey } from '../../utils/snake-case-key.js'
export { toSnakeCaseKey }

const READ_ONLY_PROJECT_FILTER_METHODS_LOWER = new Set(
    Array.from(READ_ONLY_PROJECT_FILTER_METHODS, (m) => m.toLowerCase())
)

const SESSION_ACCOMPLISHED_RE = /(?:^|[\r\n])[ \t]*#{1,6}[ \t]+Accomplished\b/i
const SESSION_UNFINISHED_RE = /(?:^|[\r\n])[ \t]*#{1,6}[ \t]+Unfinished[ \t]*\/[ \t]*Blocked\b/i
const COMMIT_SHA_RE = /commit\s+([a-f0-9]{7,40})/i

const FORBIDDEN_DYNAMIC_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export const STRING_ID_KEYS: ReadonlySet<string> = new Set([
    'workspace_id', 'target_workspace_id', 'session_id', 'query_id', 'item_id', 'node_id', 'client_id', 'model_id',
])
const ARCH_DECISION_SET = new Set([
    'architecture', 'architecture_decision', 'architecture-decision',
    'architectural_decision', 'architectural-decision', 'adr',
])

const GIT_COMMIT_METHODS = new Set([
    'get_commit_history', 'getcommithistory', 'search_commits', 'searchcommits',
])

function parseCoercedNumericString(raw: string, allowZero: boolean): number | undefined {
    return allowZero && raw.trim() === '0' ? 0 : parseCanonicalPositiveInt(raw)
}

/** Coerce numeric string IDs/project numbers and normalize entry_type aliases. */
export function coerceNumericValue(
    snakeKey: string,
    value: unknown,
    methodLower?: string
): { value: unknown } | undefined {
    if (
        !STRING_ID_KEYS.has(snakeKey) &&
        (snakeKey.endsWith('_id') || snakeKey === 'id' || snakeKey === 'project_number' || snakeKey === 'target_project_number') &&
        typeof value === 'string'
    ) {
        const allowZero =
            snakeKey === 'project_number' &&
            (methodLower === undefined || READ_ONLY_PROJECT_FILTER_METHODS_LOWER.has(methodLower))
        const num = parseCoercedNumericString(value, allowZero)
        if (num !== undefined) {
            return { value: num }
        }
    }
    if ((snakeKey.endsWith('_ids') || snakeKey === 'ids') && Array.isArray(value)) {
        let cloned: unknown[] | undefined
        for (let i = 0; i < value.length; i++) {
            const v: unknown = value[i]
            if (typeof v === 'string') {
                const parsed = parseCanonicalPositiveInt(v)
                if (parsed !== undefined) {
                    cloned ??= value.slice()
                    cloned[i] = parsed
                }
            }
        }
        return cloned !== undefined ? { value: cloned } : undefined
    }
    if (snakeKey === 'entry_type' && typeof value === 'string') {
        const mapped = ENTRY_TYPE_ALIASES[value.trim().toLowerCase()]
        if (mapped !== undefined) return { value: mapped }
    }
    return undefined
}

const ITEM_WS_SNAKE_KEYS: ReadonlySet<string> = new Set(['workspace_id', 'workspace'])
const ITEM_TARGET_WS_SNAKE_KEYS: ReadonlySet<string> = new Set(['target_workspace_id'])
const ITEM_REPO_SNAKE_KEYS: ReadonlySet<string> = new Set(['repo', 'repo_name', 'repository'])
const ITEM_PROJ_SNAKE_KEYS: ReadonlySet<string> = new Set([
    'project_number', 'project_id', 'project', 'project_name',
])

function isOtherWorkspace(val: string | undefined, wsLower: string | undefined): boolean {
    return val !== undefined && val !== '' && (wsLower === undefined || val.toLowerCase() !== wsLower)
}

function scanBatchItemScope(item: Record<string, unknown>): {
    hasWsKey: boolean
    hasProjKey: boolean
    itemWs: string | undefined
    itemTargetWs: string | undefined
    itemRepo: string | undefined
} {
    let hasWsKey = false
    let hasProjKey = false
    let itemWs: string | undefined
    let itemTargetWs: string | undefined
    let itemRepoRaw: string | undefined
    for (const k in item) {
        if (!Object.hasOwn(item, k)) continue
        const v = item[k]
        if (v === undefined) continue
        const sk = toSnakeCaseKey(k)
        if (ITEM_WS_SNAKE_KEYS.has(sk)) {
            hasWsKey = true
            if (itemWs === undefined && typeof v === 'string') itemWs = v.trim()
        }
        if (ITEM_PROJ_SNAKE_KEYS.has(sk)) hasProjKey = true
        if (itemTargetWs === undefined && ITEM_TARGET_WS_SNAKE_KEYS.has(sk) && typeof v === 'string') {
            itemTargetWs = v.trim()
        }
        if (itemRepoRaw === undefined && ITEM_REPO_SNAKE_KEYS.has(sk) && typeof v === 'string') {
            itemRepoRaw = v.trim()
        }
    }
    const itemRepo = itemRepoRaw !== undefined && itemRepoRaw !== '' ? itemRepoRaw : undefined
    return { hasWsKey, hasProjKey, itemWs, itemTargetWs, itemRepo }
}

const BATCH_PROPAGATION_KEYS = ['entries', 'updates', 'entry_ids'] as const

function propagateBatchProjectNumber(result: Record<string, unknown>): void {
    const pn = typeof result['project_number'] === 'number' ? result['project_number'] : undefined
    const ws = typeof result['workspace_id'] === 'string' ? result['workspace_id'].trim() : undefined
    if (pn === undefined && ws === undefined) return
    const wsLower = ws !== undefined && ws !== '' ? ws.toLowerCase() : undefined
    for (const key of BATCH_PROPAGATION_KEYS) {
        const list = result[key]
        if (!Array.isArray(list)) continue
        let clonedList: unknown[] | undefined
        for (let i = 0; i < list.length; i++) {
            const item: unknown = list[i]
            if (!isRecord(item)) continue
            const { hasWsKey, hasProjKey, itemWs, itemTargetWs, itemRepo } = scanBatchItemScope(item)
            // [INVARIANT] Never pair the batch root project_number with an item naming another workspace.
            const namesOtherWs =
                isOtherWorkspace(itemWs, wsLower) ||
                isOtherWorkspace(itemTargetWs, wsLower) ||
                isOtherWorkspace(itemRepo, wsLower)
            const injectPn = pn !== undefined && !hasProjKey && !namesOtherWs
            const injectWs = wsLower !== undefined && !hasWsKey && itemRepo === undefined
            if (injectPn || injectWs) {
                const nextItem: Record<string, unknown> = { ...item }
                if (injectPn) nextItem['project_number'] = pn
                if (injectWs) nextItem['workspace_id'] = ws
                clonedList ??= list.slice()
                clonedList[i] = nextItem
            }
        }
        if (clonedList !== undefined) result[key] = clonedList
    }
}

function parseCanonicalIdString(val: unknown): number | undefined {
    if (typeof val !== 'string') return undefined
    const trimmed = val.trim()
    if (!/^[1-9]\d*$/.test(trimmed)) return undefined
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) && String(parsed) === trimmed ? parsed : undefined
}

const REL_TARGET_ALIAS_SET: ReadonlySet<string> = new Set(RELATIONSHIP_TARGET_KEYS.filter((k) => k !== 'targetId'))
const REL_TYPE_ALIAS_SET: ReadonlySet<string> = new Set(RELATIONSHIP_TYPE_KEYS.filter((k) => k !== 'relationType'))
const REL_STRIP_ALIAS_SET: ReadonlySet<string> = new Set([...REL_TARGET_ALIAS_SET, ...REL_TYPE_ALIAS_SET])

function hasAnyOwnKeyInSet(rec: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
    for (const k in rec) if (Object.hasOwn(rec, k) && keys.has(k)) return true
    return false
}

function normalizeRelationshipItemRecord(rel: unknown): unknown {
    if (!isRecord(rel)) return rel
    if (typeof rel['targetId'] === 'number' && !hasAnyOwnKeyInSet(rel, REL_STRIP_ALIAS_SET)) return rel
    const rawTarget = rel['targetId'] !== undefined ? rel['targetId'] : pickRecordField(rel, RELATIONSHIP_TARGET_KEYS)
    const normalizedTarget = rawTarget !== undefined ? (parseCanonicalIdString(rawTarget) ?? rawTarget) : undefined
    const rawType = rel['relationType'] !== undefined ? rel['relationType'] : pickRecordField(rel, RELATIONSHIP_TYPE_KEYS)
    const healedRel: Record<string, unknown> = {}
    for (const k in rel) {
        if (!Object.hasOwn(rel, k) || FORBIDDEN_DYNAMIC_KEYS.has(k)) continue
        if (REL_TARGET_ALIAS_SET.has(k) && (parseCanonicalIdString(rel[k]) ?? rel[k]) === normalizedTarget) continue
        if (REL_TYPE_ALIAS_SET.has(k) && rel[k] === rawType) continue
        healedRel[k] = rel[k]
    }
    if (normalizedTarget !== undefined && (healedRel['targetId'] === undefined || typeof healedRel['targetId'] === 'string')) {
        healedRel['targetId'] = normalizedTarget
    }
    if (rawType !== undefined && healedRel['relationType'] === undefined) healedRel['relationType'] = rawType
    return healedRel
}

function normalizeTagArrayCow(raw: unknown[]): unknown[] {
    let out: unknown[] | undefined
    for (let i = 0; i < raw.length; i++) {
        const item = raw[i]
        const mapped = typeof item === 'string' ? TAG_ALIASES[item.trim().toLowerCase()] : undefined
        if (mapped !== undefined && mapped !== item) {
            out ??= raw.slice()
            out[i] = mapped
        }
    }
    return out ?? raw
}

function normalizeRelationshipsCow(raw: unknown[]): unknown[] {
    let out: unknown[] | undefined
    for (let i = 0; i < raw.length; i++) {
        const item = raw[i]
        const normalized = normalizeRelationshipItemRecord(item)
        if (normalized !== item) {
            out ??= raw.slice()
            out[i] = normalized
        }
    }
    return out ?? raw
}

function healSessionAndCommitMetadata(result: Record<string, unknown>): void {
    if ('content' in result && typeof result['content'] === 'string') {
        const c = result['content']
        if (
            c.includes('Accomplished') &&
            SESSION_ACCOMPLISHED_RE.test(c) &&
            SESSION_UNFINISHED_RE.test(c)
        ) {
            if (result['entry_type'] === undefined) result['entry_type'] = 'retrospective'
            let tags = result['tags']
            if (!Array.isArray(tags)) {
                tags = tags !== undefined && tags !== null ? [tags] : []
                result['tags'] = tags
            }
            if (Array.isArray(tags)) {
                const tagArr: unknown[] = tags
                if (!tagArr.includes('session-summary')) {
                    result['tags'] = [...tagArr, 'session-summary']
                }
            }
        }
    }

    if (
        'tags' in result &&
        Array.isArray(result['tags']) &&
        result['tags'].includes('session-summary') &&
        'content' in result &&
        typeof result['content'] === 'string' &&
        result['content'].trim() !== ''
    ) {
        result['content'] = healSessionSummaryContent(result['content'], {
            normalizeSynonyms: false,
            usePeriodOnNone: true,
        })
    }

    if (
        'tags' in result &&
        Array.isArray(result['tags']) &&
        result['tags'].includes('commit-narrative') &&
        result['auto_context'] === undefined &&
        'content' in result &&
        typeof result['content'] === 'string'
    ) {
        const match = COMMIT_SHA_RE.exec(result['content'])
        if (match?.[1] !== undefined) result['auto_context'] = JSON.stringify({ commits: [match[1]] })
    }

    healAutoContext(result)
}

const USE_TEST_DB_FLAG_INFO: ControlFlagAliasInfo = {
    kind: 'usetestdb',
    canonical: 'use_test_db',
    secondary: 'useTestDb',
}

/**
 * Preserve non-boolean or conflicting control-flag (`readonly`, `dry_run`, `use_test_db`)
 * alias values across merges/unwraps so downstream validation fails closed.
 */
export function preserveControlFlagAlias(
    result: Record<string, unknown>,
    flagInfo: ControlFlagAliasInfo,
    value: unknown
): boolean {
    if (value === undefined) return true
    const { canonical, secondary } = flagInfo
    const existing = result[canonical]
    if (existing === undefined) {
        result[canonical] = value
        return true
    }
    const canRecordConflict =
        result[secondary] === undefined ||
        (typeof existing === 'boolean' && result[secondary] === existing)
    if (
        canRecordConflict &&
        (typeof existing !== 'boolean' || typeof value !== 'boolean' || existing !== value)
    ) {
        result[secondary] = value
    }
    return true
}

export function preserveUseTestDbAlias(result: Record<string, unknown>, value: unknown): boolean {
    return preserveControlFlagAlias(result, USE_TEST_DB_FLAG_INFO, value)
}

export function healArchitectureAndDecisionType(
    rawObj: Record<string, unknown>,
    result: Record<string, unknown>
): void {
    if (!('entry_type' in result)) return
    const rawEntryType =
        rawObj['entry_type'] ?? rawObj['entryType'] ?? rawObj['type'] ?? rawObj['kind']
    const etLower = typeof rawEntryType === 'string' ? rawEntryType.trim().toLowerCase() : ''
    const isMutation =
        'content' in result || 'title' in result || 'content' in rawObj || 'title' in rawObj
    const hasExplicitSig =
        result['significance_type'] !== undefined ||
        rawObj['significance'] !== undefined ||
        rawObj['significanceType'] !== undefined ||
        rawObj['significance_type'] !== undefined
    if (ARCH_DECISION_SET.has(etLower)) {
        result['entry_type'] = 'project_decision'
        if (isMutation && !hasExplicitSig) result['significance_type'] = 'architecture'
    } else if (etLower === 'decision' && isMutation && !hasExplicitSig) {
        result['significance_type'] = 'decision'
    }
}

function flattenFilterObject(result: Record<string, unknown>): void {
    if (!Object.hasOwn(result, 'filter') || !isRecord(result['filter'])) return
    const filterObj = result['filter']
    for (const k in filterObj) {
        if (!Object.hasOwn(filterObj, k) || FORBIDDEN_DYNAMIC_KEYS.has(k)) continue
        const v = filterObj[k]
        const rawFlag = classifyControlFlagAlias(k)
        if (rawFlag === 'overpadded') {
            if (v !== undefined) result[k] = v
            continue
        }
        if (rawFlag !== 'none') {
            preserveControlFlagAlias(result, rawFlag, v)
            continue
        }
        let snakeK = toSnakeCaseKey(k)
        if (snakeK === 'id' && filterObj['entry_id'] === undefined && filterObj['entryId'] === undefined) {
            snakeK = 'entry_id'
        }
        if (
            (snakeK === 'project' || snakeK === 'project_id' || snakeK === 'proj') &&
            filterObj['project_number'] === undefined &&
            filterObj['projectNumber'] === undefined &&
            result['project_number'] === undefined
        ) {
            snakeK = 'project_number'
        }
        if (FORBIDDEN_DYNAMIC_KEYS.has(snakeK)) continue
        if (k !== snakeK && Object.hasOwn(filterObj, snakeK) && filterObj[snakeK] !== undefined) {
            continue
        }
        if (!Object.hasOwn(result, snakeK) || (result[snakeK] === undefined && v !== undefined)) {
            result[snakeK] = v
        } else if (
            k !== snakeK &&
            v !== undefined &&
            result[snakeK] !== v &&
            !FORBIDDEN_DYNAMIC_KEYS.has(k)
        ) {
            result[k] = v
        }
    }
    delete result['filter']
}

// [INVARIANT] `mark_anchors_stale` uses `updates: [{ id, status }]` with `.strict()`
// anchor-item validation; never inject journal-entry `workspace_id`/`project_number` keys into it.
const SKIP_BATCH_SCOPE_PROPAGATION_METHODS = new Set<string>(['markanchorsstale', 'mark_anchors_stale'])

/** Apply post-conversion normalization for anchors, tags, relationships, commits, and filters. */
export function postProcessNormalizedKeys(result: Record<string, unknown>, methodLower?: string): void {
    flattenFilterObject(result)
    healAnchorsField(result)
    if (methodLower === undefined || !GIT_COMMIT_METHODS.has(methodLower)) {
        healSortByField(result)
    }
    if (
        (methodLower === 'getaudittrust' || methodLower === 'get_audit_trust') &&
        result['path'] !== undefined &&
        result['paths'] === undefined
    ) {
        const pVal = result['path']
        result['paths'] = Array.isArray(pVal) ? pVal : [pVal]
        delete result['path']
    }
    if (
        (methodLower === 'recordauditrun' || methodLower === 'record_audit_run') &&
        result['scope_path'] !== undefined &&
        result['scope_paths'] === undefined
    ) {
        const spVal = result['scope_path']
        result['scope_paths'] = Array.isArray(spVal) ? spVal : [spVal]
        delete result['scope_path']
    }
    if (
        result['tag'] !== undefined &&
        result['tags'] === undefined &&
        methodLower !== 'teamvisualizerelationships' &&
        methodLower !== 'team_visualize_relationships'
    ) {
        const tagVal = result['tag']
        result['tags'] = Array.isArray(tagVal) ? tagVal : [tagVal]
        delete result['tag']
    }

    if ('tags' in result && Array.isArray(result['tags'])) {
        const nextTags = normalizeTagArrayCow(result['tags'])
        if (nextTags !== result['tags']) result['tags'] = nextTags
    }
    if ('exclude_tags' in result && Array.isArray(result['exclude_tags'])) {
        const nextExcluded = normalizeTagArrayCow(result['exclude_tags'])
        if (nextExcluded !== result['exclude_tags']) result['exclude_tags'] = nextExcluded
    }

    if ('relationships' in result && Array.isArray(result['relationships'])) {
        const nextRels = normalizeRelationshipsCow(result['relationships'])
        if (nextRels !== result['relationships']) result['relationships'] = nextRels
    }

    if ('commits' in result && Array.isArray(result['commits'])) {
        const existingAutoContext = result['auto_context']
        if (existingAutoContext === undefined || existingAutoContext === null) {
            result['auto_context'] = JSON.stringify({ commits: result['commits'] })
        } else if (isRecord(existingAutoContext)) {
            result['auto_context'] = { ...existingAutoContext, commits: result['commits'] }
        }
        delete result['commits']
    }

    if (methodLower === undefined || !SKIP_BATCH_SCOPE_PROPAGATION_METHODS.has(methodLower)) {
        propagateBatchProjectNumber(result)
    }
    healSessionAndCommitMetadata(result)
}

export function unwrapNestedEntryOrFilterRecord(
    container: Record<string, unknown>,
    containerKey: 'entry' | 'filter'
): Record<string, unknown> {
    const nested = container[containerKey]
    if (!isRecord(nested)) return container
    const cloned: Record<string, unknown> = {}
    const outerSnakeKeys = new Set<string>()
    for (const existingKey in container) {
        if (
            !Object.hasOwn(container, existingKey) ||
            existingKey === containerKey ||
            FORBIDDEN_DYNAMIC_KEYS.has(existingKey)
        ) {
            continue
        }
        const existingVal = container[existingKey]
        cloned[existingKey] = existingVal
        if (existingVal !== undefined) outerSnakeKeys.add(toSnakeCaseKey(existingKey))
    }
    for (const k in nested) {
        if (!Object.hasOwn(nested, k) || FORBIDDEN_DYNAMIC_KEYS.has(k)) continue
        const v = nested[k]
        if (v === undefined) continue
        const rawFlag = classifyControlFlagAlias(k)
        if (rawFlag === 'overpadded') {
            cloned[k] = v
            continue
        }
        if (rawFlag !== 'none') {
            preserveControlFlagAlias(cloned, rawFlag, v)
            continue
        }
        const snakeK = toSnakeCaseKey(k)
        if (outerSnakeKeys.has(snakeK)) continue
        if (k !== snakeK && Object.hasOwn(nested, snakeK) && nested[snakeK] !== undefined) continue
        if (!Object.hasOwn(cloned, k) || cloned[k] === undefined) cloned[k] = v
    }
    return cloned
}
