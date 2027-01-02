/**
 * Canonical fast-path validator.
 * Skips cloning and downstream healers when an MCP direct payload is already canonical.
 */

import { isRecord } from '../../../utils/type-guards.js'
import { RELATIONSHIP_TYPES } from '../../../types/index.js'
import { MAX_TAG_LENGTH, TAG_CONTROL_CHAR_RE } from '../../../types/entities.js'
import { hasAccomplishedLikeHeader } from '../../../codemode/normalizers/shared-utils.js'
import { ENTRY_TYPES, SIGNIFICANCE_TYPES } from './constants-and-primitives.js'
import { RELATIONSHIP_TARGET_KEYS, RELATIONSHIP_TYPE_KEYS } from './entry-constants.js'
import { mapKnownEntryTypeAlias } from './hallucination-healer-search.js'

const ENTRY_TYPE_SET = new Set<string>(ENTRY_TYPES)
const SIGNIFICANCE_TYPE_SET = new Set<string>(SIGNIFICANCE_TYPES)
const RELATIONSHIP_TYPE_SET = new Set<string>(RELATIONSHIP_TYPES)
const ANCHOR_TYPE_SET = new Set<string>(['file', 'symbol', 'line_range', 'url', 'commit'])
const ANCHOR_STATUS_SET = new Set<string>(['pending', 'valid', 'stale', 'invalidated', 'unresolvable'])
const VALIDATION_STATUS_CANONICAL_SET = new Set(['none', 'passed', 'failed'])
const HAS_NON_WHITESPACE_RE = /\S/

const CANONICAL_AGENT_ENTRY_KEYS = new Set([
    'content',
    'entry_type',
    'tags',
    'workspace_id',
    'project_number',
    'significance_type',
    'session_id',
    'impact_score',
    'trust_score',
    'validation_status',
    'relationships',
    'anchors',
    'auto_context',
    'issue_number',
    'pr_number',
    'pr_status',
    'workflow_run_id',
    'workflow_name',
    'workflow_status',
    'issue_url',
    'pr_url',
    'is_personal',
    'share_with_team',
    'auto_link',
    'expected_version',
    'auto_version',
    'dry_run',
    'entry_id',
    'entry_ids',
    'permanent',
    'source_tag',
    'target_tag',
    'target_workspace_id',
    'use_test_db',
    'project_owner',
    'is_archived',
    'author',
    'auto_index',
])

const ANCHOR_ALIAS_KEYS_FOR_FAST_PATH = new Set([
    'anchorPath', 'path', 'file', 'file_path', 'filepath', 'filePath', 'value', 'target', 'uri', 'location',
    'anchorType', 'type', 'kind', 'symbol_name', 'symbolName', 'symbol', 'role',
])
const RELATIONSHIP_ALIAS_KEYS_FOR_FAST_PATH = new Set<string>([
    ...RELATIONSHIP_TARGET_KEYS,
    ...RELATIONSHIP_TYPE_KEYS,
    'rel',
].filter((k) => k !== 'to_entry_id' && k !== 'relationship_type'))

function isCanonicalAutoContextValue(ac: unknown): boolean {
    if (ac === undefined) return true
    if (typeof ac !== 'string') return false
    const trimmed = ac.trim()
    if (trimmed === '' || trimmed.includes("'")) return false
    const lower = trimmed.toLowerCase()
    if (lower === 'none' || /^\{\s*(?:"?commits"?\s*:\s*\[\s*\]\s*)?\}$/.test(trimmed)) return false
    if (
        trimmed.startsWith('{') &&
        (trimmed.includes('commit_sha') ||
            /"?shas"?\s*:/.test(trimmed) ||
            trimmed.includes('commitShas') ||
            /"?commits"?\s*:\s*"/.test(trimmed))
    ) {
        return false
    }
    return true
}

function isPlainRecordObject(val: unknown): val is Record<string, unknown> {
    if (!isRecord(val)) return false
    const proto: unknown = Object.getPrototypeOf(val)
    return proto === Object.prototype || proto === null
}

function isCanonicalAnchorList(anchors: unknown): boolean {
    if (anchors === undefined) return true
    if (!Array.isArray(anchors)) return false
    for (const item of anchors) {
        if (!isPlainRecordObject(item)) return false
        const anchorPath = item['anchor_path']
        const anchorType = item['anchor_type']
        const status = item['status']
        if (
            typeof anchorPath !== 'string' ||
            anchorPath === '' ||
            anchorPath.trim() !== anchorPath ||
            anchorPath.includes('\\')
        ) {
            return false
        }
        if (typeof anchorType !== 'string' || !ANCHOR_TYPE_SET.has(anchorType)) return false
        if (status !== undefined && (typeof status !== 'string' || !ANCHOR_STATUS_SET.has(status))) {
            return false
        }
        for (const k in item) {
            if (!Object.hasOwn(item, k)) continue
            if (
                k === '__proto__' ||
                k === 'constructor' ||
                k === 'prototype' ||
                ANCHOR_ALIAS_KEYS_FOR_FAST_PATH.has(k)
            ) {
                return false
            }
        }
    }
    return true
}

function isCanonicalRelationshipList(rels: unknown): boolean {
    if (rels === undefined) return true
    if (!Array.isArray(rels)) return false
    for (const item of rels) {
        if (!isPlainRecordObject(item)) return false
        const toId = item['to_entry_id']
        const relType = item['relationship_type']
        if (typeof toId !== 'number' || !Number.isSafeInteger(toId) || toId <= 0) return false
        if (typeof relType !== 'string' || !RELATIONSHIP_TYPE_SET.has(relType)) return false
        for (const k in item) {
            if (!Object.hasOwn(item, k)) continue
            if (
                k === '__proto__' ||
                k === 'constructor' ||
                k === 'prototype' ||
                RELATIONSHIP_ALIAS_KEYS_FOR_FAST_PATH.has(k)
            ) {
                return false
            }
        }
    }
    return true
}

function hasCleanTagList(tags: unknown): boolean {
    if (tags === undefined) return true
    if (!Array.isArray(tags)) return false
    for (const t of tags) {
        if (typeof t !== 'string' || t.length === 0 || t.length > MAX_TAG_LENGTH || TAG_CONTROL_CHAR_RE.test(t)) {
            return false
        }
        const trimmed = t.trim().toLowerCase()
        // [INTENT] Special tags and entry-type aliases bail out of fast path so healAgentHallucinations runs normalization/routing.
        if (
            trimmed !== t ||
            trimmed === 'session-summary' ||
            trimmed === 'commit_narrative' ||
            trimmed === 'commit narrative' ||
            mapKnownEntryTypeAlias(trimmed) !== undefined
        ) {
            return false
        }
    }
    return true
}

function hasValidPositiveIntArray(val: unknown): boolean {
    if (!Array.isArray(val) || val.length === 0) return false
    for (const id of val) {
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return false
    }
    return true
}

/** True when `obj` is already canonical and safe to bypass `healAgentHallucinations`. */
export function isCanonicalDirectAgentRecord(
    obj: Record<string, unknown>,
    hasRegistry: boolean
): boolean {
    const proto: unknown = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) return false
    for (const k in obj) {
        if (!Object.hasOwn(obj, k)) continue
        if (!CANONICAL_AGENT_ENTRY_KEYS.has(k)) return false
    }
    const rawEntryId = obj['entry_id']
    const hasEntryId = typeof rawEntryId === 'number' && Number.isSafeInteger(rawEntryId) && rawEntryId > 0
    if (rawEntryId !== undefined && !hasEntryId) return false
    const rawEntryIds = obj['entry_ids']
    const hasEntryIds = rawEntryIds !== undefined
    if (hasEntryIds && !hasValidPositiveIntArray(rawEntryIds)) return false
    if (obj['permanent'] !== undefined && typeof obj['permanent'] !== 'boolean') return false
    if (obj['auto_index'] !== undefined && typeof obj['auto_index'] !== 'boolean') return false
    const srcTag = obj['source_tag']
    const dstTag = obj['target_tag']
    if (srcTag !== undefined && (typeof srcTag !== 'string' || srcTag.trim() === '')) return false
    if (dstTag !== undefined && (typeof dstTag !== 'string' || dstTag.trim() === '')) return false
    const hasMergeTags = typeof srcTag === 'string' && typeof dstTag === 'string'
    const hasNonCreateId = hasEntryId || hasEntryIds || hasMergeTags

    const rawContent = obj['content']
    if (rawContent === undefined) {
        if (!hasNonCreateId || obj['anchors'] !== undefined) return false
    } else if (
        typeof rawContent !== 'string' ||
        !HAS_NON_WHITESPACE_RE.test(rawContent) ||
        hasAccomplishedLikeHeader(rawContent)
    ) {
        return false
    }

    const rawWs = obj['workspace_id']
    // [INVARIANT] Omitting workspace_id bypasses healing only for ID-scoped calls when project_number and MCP_WORKSPACE_ID are both unset so scope injection/reconciliation is never skipped.
    if (rawWs === undefined) {
        if (
            !(hasEntryId || hasEntryIds) ||
            obj['project_number'] !== undefined ||
            (process.env['MCP_WORKSPACE_ID'] !== undefined && process.env['MCP_WORKSPACE_ID'].trim() !== '')
        ) {
            return false
        }
    } else if (
        typeof rawWs !== 'string' ||
        rawWs.trim() === '' ||
        rawWs !== rawWs.trim() ||
        TAG_CONTROL_CHAR_RE.test(rawWs)
    ) {
        return false
    }
    const rawTargetWs = obj['target_workspace_id']
    if (
        rawTargetWs !== undefined &&
        (typeof rawTargetWs !== 'string' ||
            rawTargetWs.trim() === '' ||
            rawTargetWs !== rawTargetWs.trim() ||
            TAG_CONTROL_CHAR_RE.test(rawTargetWs))
    ) {
        return false
    }
    const pNum = obj['project_number']
    if (hasRegistry && rawWs !== undefined && typeof pNum !== 'number') return false
    if (pNum !== undefined && (typeof pNum !== 'number' || !Number.isSafeInteger(pNum) || pNum <= 0)) {
        return false
    }
    const et = obj['entry_type']
    if (et !== undefined && (typeof et !== 'string' || !ENTRY_TYPE_SET.has(et))) return false
    const st = obj['significance_type']
    if (st !== undefined && (typeof st !== 'string' || !SIGNIFICANCE_TYPE_SET.has(st))) return false
    const vs = obj['validation_status']
    if (vs !== undefined && (typeof vs !== 'string' || !VALIDATION_STATUS_CANONICAL_SET.has(vs))) return false
    if (typeof obj['impact_score'] === 'string' || typeof obj['trust_score'] === 'string') return false
    if (!isCanonicalAutoContextValue(obj['auto_context'])) return false
    if (!isCanonicalAnchorList(obj['anchors'])) return false
    if (!isCanonicalRelationshipList(obj['relationships'])) return false
    return hasCleanTagList(obj['tags'])
}
