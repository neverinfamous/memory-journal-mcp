/**
 * Post-processing helpers for key normalization.
 * Worker-thread safe (no host DB, config-file, or external npm imports).
 */

import { isRecord, TAG_ALIASES, ENTRY_TYPE_ALIASES, healSessionSummaryContent, healAutoContext } from '../normalizers/shared-utils.js'
import { healAnchorsField, healSortByField } from '../../handlers/tools/schemas/hallucination-healer-fields.js'
import { RELATIONSHIP_TARGET_KEYS, RELATIONSHIP_TYPE_KEYS, pickRecordField } from '../../handlers/tools/schemas/entry-constants.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { createNullProtoRecord } from '../../utils/type-guards.js'
import { READ_ONLY_PROJECT_FILTER_METHODS } from '../normalizers/generic-field-aliases.js'
import { toSnakeCaseKey } from '../../utils/snake-case-key.js'
import {
    flattenFilterObject,
    preserveControlFlagAlias,
    unwrapNestedEntryOrFilterRecord,
} from './key-normalizer-link-keys.js'
export { preserveControlFlagAlias, toSnakeCaseKey, unwrapNestedEntryOrFilterRecord }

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

const SESSION_SUMMARY_UPDATE_METHODS = new Set([
    'update_entry', 'updateentry', 'team_update_entry', 'teamupdateentry',
])
const CONSOLIDATION_SUMMARY_TAGS = new Set([
    'semantic-summary', 'cms-02-nrem-consolidation',
])

function healSessionAndCommitMetadata(
    result: Record<string, unknown>,
    methodLower?: string
): void {
    let tagsArray: unknown[] | undefined = Array.isArray(result['tags']) ? result['tags'] : undefined
    let isConsolidation = false
    if (tagsArray !== undefined) {
        for (const t of tagsArray) {
            if (typeof t === 'string' && CONSOLIDATION_SUMMARY_TAGS.has(t)) {
                isConsolidation = true
                break
            }
        }
    }
    const isUpdate =
        'entry_id' in result ||
        (methodLower !== undefined && SESSION_SUMMARY_UPDATE_METHODS.has(methodLower))

    if (!isConsolidation && !isUpdate && 'content' in result && typeof result['content'] === 'string') {
        const c = result['content']
        if (
            c.includes('#') &&
            SESSION_ACCOMPLISHED_RE.test(c) &&
            SESSION_UNFINISHED_RE.test(c)
        ) {
            if (result['entry_type'] === undefined) result['entry_type'] = 'retrospective'
            if (tagsArray === undefined) {
                const rawTags = result['tags']
                tagsArray = rawTags !== undefined && rawTags !== null ? [rawTags] : []
                result['tags'] = tagsArray
            }
            if (!tagsArray.includes('session-summary')) {
                tagsArray = [...tagsArray, 'session-summary']
                result['tags'] = tagsArray
            }
        }
    }

    if (
        !isConsolidation &&
        tagsArray?.includes('session-summary') === true &&
        'content' in result &&
        typeof result['content'] === 'string' &&
        result['content'].trim() !== '' &&
        (!isUpdate || SESSION_ACCOMPLISHED_RE.test(result['content']))
    ) {
        result['content'] = healSessionSummaryContent(result['content'], {
            normalizeSynonyms: false,
            usePeriodOnNone: true,
        })
    }

    if (
        tagsArray?.includes('commit-narrative') === true &&
        result['auto_context'] === undefined &&
        'content' in result &&
        typeof result['content'] === 'string'
    ) {
        const match = COMMIT_SHA_RE.exec(result['content'])
        if (match?.[1] !== undefined) result['auto_context'] = JSON.stringify({ commits: [match[1]] })
    }

    healAutoContext(result)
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

// [INVARIANT] `mark_anchors_stale` uses `updates: [{ id, status }]` with `.strict()`
// anchor-item validation; never inject journal-entry `workspace_id`/`project_number` keys into it.
const SKIP_BATCH_SCOPE_PROPAGATION_METHODS = new Set<string>(['markanchorsstale', 'mark_anchors_stale'])

function mergeCommitsIntoAutoContextString(
    existingAutoContext: string,
    commits: unknown[]
): string | undefined {
    if (existingAutoContext.length > 65_536) return undefined
    let parsed: unknown
    try {
        parsed = JSON.parse(existingAutoContext) as unknown
    } catch {
        // Leave `commits` intact so strict Zod fails closed instead of silently dropping it.
        return undefined
    }
    if (!isRecord(parsed)) return undefined
    const merged = createNullProtoRecord()
    for (const key in parsed) {
        if (!Object.hasOwn(parsed, key) || FORBIDDEN_DYNAMIC_KEYS.has(key)) continue
        merged[key] = parsed[key]
    }
    merged['commits'] = commits
    return JSON.stringify(merged)
}

function mergeCommitsIntoAutoContext(result: Record<string, unknown>): void {
    const commits = result['commits']
    if (!('commits' in result) || !Array.isArray(commits)) return
    const existingAutoContext = result['auto_context']
    if (existingAutoContext === undefined || existingAutoContext === null) {
        result['auto_context'] = JSON.stringify({ commits })
        delete result['commits']
        return
    }
    if (isRecord(existingAutoContext)) {
        result['auto_context'] = { ...existingAutoContext, commits }
        delete result['commits']
        return
    }
    if (typeof existingAutoContext === 'string') {
        const merged = mergeCommitsIntoAutoContextString(existingAutoContext, commits)
        if (merged !== undefined) {
            result['auto_context'] = merged
            delete result['commits']
        }
    }
}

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

    mergeCommitsIntoAutoContext(result)

    if (methodLower === undefined || !SKIP_BATCH_SCOPE_PROPAGATION_METHODS.has(methodLower)) {
        propagateBatchProjectNumber(result)
    }
    healSessionAndCommitMetadata(result, methodLower)
}
