/**
 * Canonical fast-path validator extracted from `hallucination-healer.ts`.
 * Skips cloning and downstream healers when an MCP direct payload is already canonical.
 */

import { isRecord } from '../../../utils/type-guards.js'
import { RELATIONSHIP_TYPES } from '../../../types/index.js'
import { MAX_TAG_LENGTH, TAG_CONTROL_CHAR_RE } from '../../../types/entities.js'
import { hasAccomplishedLikeHeader } from '../../../codemode/normalizers/shared-utils.js'
import { ENTRY_TYPES, SIGNIFICANCE_TYPES } from './constants-and-primitives.js'
import { mapKnownEntryTypeAlias } from './hallucination-healer-search.js'

const ENTRY_TYPE_SET = new Set<string>(ENTRY_TYPES)
const SIGNIFICANCE_TYPE_SET = new Set<string>(SIGNIFICANCE_TYPES)
const RELATIONSHIP_TYPE_SET = new Set<string>(RELATIONSHIP_TYPES)
const ANCHOR_TYPE_SET = new Set<string>(['file', 'symbol', 'line_range', 'url', 'commit'])
const ANCHOR_STATUS_SET = new Set<string>(['pending', 'valid', 'stale', 'invalidated', 'unresolvable'])
const VALIDATION_STATUS_CANONICAL_SET = new Set(['none', 'passed', 'failed'])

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
    'target_workspace_id',
    'use_test_db',
    'project_owner',
    'is_archived',
    'author',
])

const ANCHOR_ALIAS_KEYS_FOR_FAST_PATH = new Set([
    'anchorPath', 'path', 'file', 'file_path', 'filepath', 'filePath', 'value', 'target', 'uri', 'location',
    'anchorType', 'type',
])
const RELATIONSHIP_ALIAS_KEYS_FOR_FAST_PATH = new Set([
    'targetId', 'target_id', 'entry_id', 'entryId', 'toId', 'to', 'id',
    'relationType', 'relation_type', 'type', 'rel',
])

function isCanonicalAutoContextValue(ac: unknown): boolean {
    if (ac === undefined) return true
    if (typeof ac !== 'string') return false
    const trimmed = ac.trim()
    if (trimmed === '' || trimmed.includes("'")) return false
    const lower = trimmed.toLowerCase()
    if (lower === 'none' || /^\{\s*(?:"commits"\s*:\s*\[\s*\]\s*)?\}$/.test(trimmed)) return false
    if (
        trimmed.startsWith('{') &&
        (trimmed.includes('commit_sha') || trimmed.includes('"shas"') || trimmed.includes('commitShas') || /"commits"\s*:\s*"/.test(trimmed))
    ) {
        return false
    }
    return true
}

function isCanonicalAnchorList(anchors: unknown): boolean {
    if (anchors === undefined) return true
    if (!Array.isArray(anchors)) return false
    for (const item of anchors) {
        if (!isRecord(item)) return false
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
            if (Object.hasOwn(item, k) && ANCHOR_ALIAS_KEYS_FOR_FAST_PATH.has(k)) return false
        }
    }
    return true
}

function isCanonicalRelationshipList(rels: unknown): boolean {
    if (rels === undefined) return true
    if (!Array.isArray(rels)) return false
    for (const item of rels) {
        if (!isRecord(item)) return false
        const toId = item['to_entry_id']
        const relType = item['relationship_type']
        if (typeof toId !== 'number' || !Number.isSafeInteger(toId) || toId <= 0) return false
        if (typeof relType !== 'string' || !RELATIONSHIP_TYPE_SET.has(relType)) return false
        for (const k in item) {
            if (Object.hasOwn(item, k) && RELATIONSHIP_ALIAS_KEYS_FOR_FAST_PATH.has(k)) return false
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
        if (trimmed !== t || trimmed === 'session-summary' || mapKnownEntryTypeAlias(trimmed) !== undefined) {
            return false
        }
    }
    return true
}

/** True when `obj` is already canonical and safe to bypass `healAgentHallucinations`. */
export function isCanonicalDirectAgentRecord(
    obj: Record<string, unknown>,
    hasRegistry: boolean
): boolean {
    for (const k in obj) {
        if (!Object.hasOwn(obj, k)) continue
        if (!CANONICAL_AGENT_ENTRY_KEYS.has(k)) return false
    }
    if (typeof obj['content'] !== 'string' || obj['content'].trim() === '' || hasAccomplishedLikeHeader(obj['content'])) {
        return false
    }
    const rawWs = obj['workspace_id']
    const hasEntryId =
        typeof obj['entry_id'] === 'number' && Number.isSafeInteger(obj['entry_id']) && obj['entry_id'] > 0
    if (rawWs === undefined) {
        if (
            !hasEntryId ||
            obj['project_number'] !== undefined ||
            (process.env['MCP_WORKSPACE_ID'] !== undefined && process.env['MCP_WORKSPACE_ID'].trim() !== '')
        ) {
            return false
        }
    } else if (typeof rawWs !== 'string' || rawWs.trim() === '') {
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
