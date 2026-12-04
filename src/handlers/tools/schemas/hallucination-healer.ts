/**
 * Shared Preprocessor to Heal Common LLM Hallucinations in Payloads Before Zod Validation
 */

import {
    healTitleAndAutoContext,
    healRelationshipFields,
    healAnchorsField,
    healSortByField,
    healSessionSummaryPayload,
    isUpdatePayload,
} from './hallucination-healer-fields.js'
import {
    normalizeProjectFields,
    inferWorkspaceAndProject,
    healValidationAndScoreFields,
} from './hallucination-healer-scope.js'
import {
    ENTRY_TYPES,
    MAX_CONTENT_LENGTH,
    SIGNIFICANCE_TYPES,
    coerceSignificanceAlias,
    KEY_ALIAS_MAP,
    CONTENT_ALIASES,
} from './constants-and-primitives.js'
import { parsePositiveProjectNumber } from '../../../utils/safe-positive-int.js'
import { isRecord } from '../../../utils/type-guards.js'
import { MAX_TAG_LENGTH, TAG_CONTROL_CHAR_RE } from '../../../types/entities.js'
import {
    normalizeTagsField,
    mapKnownEntryTypeAlias,
    unpackFilterContainers,
    coerceEntryIdField,
    parseHealedEntryIdString,
    healSearchPayload,
} from './hallucination-healer-search.js'
import {
    aliasValuesEquivalent,
    appendHealedTag,
    healMetadataAndContextFields,
    toStr,
} from './hallucination-healer-metadata.js'
import { logger } from '../../../utils/logger.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { getActiveProjectRegistry } from '../../../codemode/worker/registry-state.js'
import {
    hasAccomplishedLikeHeader,
    healSessionSummaryContent,
    setNormalizerDebugLogger,
} from '../../../codemode/normalizers/shared-utils.js'

setNormalizerDebugLogger((message, context) => {
    logger.debug(message, context)
})

export { healSearchPayload }

const ENTRY_TYPE_SET = new Set<string>(ENTRY_TYPES)
const SIGNIFICANCE_TYPE_SET = new Set<string>(SIGNIFICANCE_TYPES)

function healEntryTypeField(obj: Record<string, unknown>): boolean {
    if (!('entry_type' in obj) || typeof obj['entry_type'] !== 'string') return false
    const rawEntryType = obj['entry_type']
    if (ENTRY_TYPE_SET.has(rawEntryType)) return false
    const etLower = rawEntryType.toLowerCase()
    const mapped = mapKnownEntryTypeAlias(etLower)
    if (mapped !== undefined) {
        obj['entry_type'] = mapped.entryType
        if (mapped.tag !== undefined) appendHealedTag(obj, mapped.tag)
        if (
            mapped.significanceType !== undefined &&
            (obj['significance_type'] === undefined ||
                obj['significance_type'] === null ||
                obj['significance_type'] === '')
        ) {
            obj['significance_type'] = mapped.significanceType
        }
        return true
    }
    if (TAG_CONTROL_CHAR_RE.test(rawEntryType)) return false
    const cleanedTag = etLower.replace(/^[^a-z0-9]+/, '').replace(/_/g, '-').slice(0, MAX_TAG_LENGTH)
    if (cleanedTag.length > 0) appendHealedTag(obj, cleanedTag)
    obj['entry_type'] = 'other'
    return true
}

function healSignificanceTypeField(obj: Record<string, unknown>): boolean {
    if (!('significance_type' in obj)) return false
    let modified = false
    if (obj['significance_type'] === null && !isUpdatePayload(obj)) {
        Reflect.deleteProperty(obj, 'significance_type')
        modified = true
    }
    const originalSigType = obj['significance_type']
    coerceSignificanceAlias(obj)
    if (typeof obj['significance_type'] === 'string') {
        const sig = obj['significance_type']
        if (!SIGNIFICANCE_TYPE_SET.has(sig) && !TAG_CONTROL_CHAR_RE.test(sig)) {
            const badSig = sig.toLowerCase().trim()
            if (badSig.length > 0) {
                appendHealedTag(obj, `significance:${badSig}`.slice(0, MAX_TAG_LENGTH))
            }
            delete obj['significance_type']
        }
    }
    return modified || originalSigType !== obj['significance_type']
}

function healTagsAndEntryType(obj: Record<string, unknown>): boolean {
    const tagModified = normalizeTagsField(obj)
    const entryTypeModified = healEntryTypeField(obj)
    const sigModified = healSignificanceTypeField(obj)
    return tagModified || entryTypeModified || sigModified
}

function healWorkspaceAndProjectContext(obj: Record<string, unknown>): boolean {
    const normalized = normalizeProjectFields(obj)

    // Only infer workspace/project from environment/cwd for entry creation payloads;
    // exclude ID-based mutations/reads and search queries from automatic CWD/keyword injection.
    const isSearchOrIdTarget =
        'entry_id' in obj ||
        'entryId' in obj ||
        'query' in obj ||
        'start_date' in obj ||
        'end_date' in obj ||
        obj['workspace_id'] === '*' ||
        obj['workspaceId'] === '*'
    const isEntryMutation =
        !isSearchOrIdTarget &&
        ('content' in obj || 'entry_type' in obj || 'title' in obj || 'entry' in obj)
    if (!isEntryMutation) {
        return normalized
    }

    const inferred = inferWorkspaceAndProject(obj)
    return normalized || inferred
}

function healNestedContainersAndEntryIds(obj: Record<string, unknown>): boolean {
    let modified = false

    const rawNestedEntry = obj['entry']
    if (isRecord(rawNestedEntry)) {
        const nested = rawNestedEntry
        Reflect.deleteProperty(obj, 'entry')
        for (const [k, v] of Object.entries(nested)) {
            if (obj[k] === undefined && v !== undefined) obj[k] = v
        }
        modified = true
    }

    if (unpackFilterContainers(obj)) modified = true

    if ('entry' in obj) {
        const entryVal = obj['entry']
        if (
            typeof entryVal === 'number' ||
            (typeof entryVal === 'string' &&
                /^\d+$/.test(entryVal.trim()) &&
                !('tags' in obj) &&
                !('entry_type' in obj) &&
                !('title' in obj))
        ) {
            if (obj['entry_id'] === undefined) {
                const parsed = parsePositiveProjectNumber(typeof entryVal === 'string' ? entryVal.trim() : entryVal)
                if (parsed !== undefined) {
                    obj['entry_id'] = parsed
                    modified = true
                    Reflect.deleteProperty(obj, 'entry')
                }
            } else {
                Reflect.deleteProperty(obj, 'entry')
            }
        }
    }

    if (coerceEntryIdField(obj)) modified = true
    if ('entry_ids' in obj && Array.isArray(obj['entry_ids'])) {
        let idsChanged = false
        const healedIds = obj['entry_ids'].map((id: unknown) => {
            if (typeof id === 'string') {
                const parsed = parseHealedEntryIdString(id)
                if (parsed !== undefined) {
                    idsChanged = true
                    return parsed
                }
            }
            return id
        })
        if (idsChanged) {
            obj['entry_ids'] = healedIds
            modified = true
        }
    }

    return modified
}

function synthesizeFallbackAnchorContent(obj: Record<string, unknown>): boolean {
    if (isUpdatePayload(obj) || 'query' in obj) return false
    const currentContent = toStr(obj['content']).trim()
    if (currentContent !== '') return false
    if (!Array.isArray(obj['anchors']) || obj['anchors'].length === 0) return false

    const paths = obj['anchors']
        .map((a) => {
            if (typeof a === 'string') return a.trim()
            if (isRecord(a) && 'anchor_path' in a) {
                const p = a['anchor_path']
                return typeof p === 'string' ? p.trim() : ''
            }
            return ''
        })
        .filter((p) => p !== '')
    if (paths.length === 0) return false

    const entryType =
        typeof obj['entry_type'] === 'string' && obj['entry_type'].trim() !== ''
            ? obj['entry_type'].trim()
            : 'technical_note'
    const tagList = Array.isArray(obj['tags'])
        ? obj['tags'].filter((t): t is string => typeof t === 'string' && t.trim() !== '')
        : []
    const heading =
        tagList.length > 0 ? `# ${entryType} (${tagList.join(', ')})` : `# ${entryType}`
    const bullets = paths.map((p) => `- \`${p}\``).join('\n')
    obj['content'] = `${heading}\n\n## Anchored Files\n${bullets}`
    return true
}

const CONTENT_ALIASES_SET = new Set<string>(CONTENT_ALIASES)

function remapAgentKeyAliases(obj: Record<string, unknown>): boolean {
    let modified = false
    for (const badKey in obj) {
        if (!Object.hasOwn(obj, badKey) || !Object.hasOwn(KEY_ALIAS_MAP, badKey)) continue
        const goodKey = KEY_ALIAS_MAP[badKey]
        if (goodKey === undefined) continue
        if (
            goodKey in obj &&
            obj[goodKey] !== undefined &&
            obj[badKey] !== undefined &&
            !aliasValuesEquivalent(obj[goodKey], obj[badKey])
        ) {
            continue
        }
        if (obj[goodKey] === undefined && obj[badKey] !== undefined) obj[goodKey] = obj[badKey]
        Reflect.deleteProperty(obj, badKey)
        modified = true
    }
    return modified
}

/**
 * Shared preprocessor to heal common LLM hallucinations in payloads before Zod validation.
 */
const NO_AGENT_REGISTRY = Symbol('no-agent-registry')
const UNMODIFIED_AGENT_HEAL_CACHE = new WeakMap<object, unknown>()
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
])

function hasCleanTagList(tags: unknown): boolean {
    if (tags === undefined) return true
    if (!Array.isArray(tags)) return false
    for (const t of tags) {
        if (typeof t !== 'string' || t.length === 0 || t.length > MAX_TAG_LENGTH || TAG_CONTROL_CHAR_RE.test(t)) {
            return false
        }
        const trimmed = t.trim().toLowerCase()
        if (trimmed !== t || mapKnownEntryTypeAlias(trimmed) !== undefined) return false
    }
    return true
}

function isCanonicalDirectAgentRecord(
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
    if (obj['workspace_id'] === undefined || typeof obj['workspace_id'] !== 'string' || obj['workspace_id'].trim() === '') {
        return false
    }
    if (hasRegistry && typeof obj['project_number'] !== 'number') return false
    const pNum = obj['project_number']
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
    if (obj['relationships'] !== undefined || obj['anchors'] !== undefined || obj['auto_context'] !== undefined) {
        return false
    }
    return hasCleanTagList(obj['tags'])
}

export function healAgentHallucinations(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val

    const rawReg = getActiveProjectRegistry()
    const regKey = rawReg ?? NO_AGENT_REGISTRY
    if (UNMODIFIED_AGENT_HEAL_CACHE.get(val) === regKey) return val
    if (isCanonicalDirectAgentRecord(val, rawReg !== undefined)) {
        UNMODIFIED_AGENT_HEAL_CACHE.set(val, regKey)
        return val
    }

    const obj: Record<string, unknown> = { ...val }
    let modified = false

    if (remapAgentKeyAliases(obj)) modified = true
    if (healNestedContainersAndEntryIds(obj)) {
        modified = true
        // Re-run alias normalization after unwrapping `entry` / `filters` containers.
        remapAgentKeyAliases(obj)
    }
    if (healValidationAndScoreFields(obj)) modified = true

    let hasContentAlias = false
    for (const k in obj) {
        if (Object.hasOwn(obj, k) && CONTENT_ALIASES_SET.has(k)) {
            hasContentAlias = true
            break
        }
    }
    if (hasContentAlias) {
        for (const key of CONTENT_ALIASES) {
            if (!(key in obj)) continue
            if (obj['content'] === undefined && obj[key] !== undefined) {
                obj['content'] = obj[key]
                Reflect.deleteProperty(obj, key)
                modified = true
                continue
            }
            if (obj[key] === undefined || aliasValuesEquivalent(obj['content'], obj[key])) {
                Reflect.deleteProperty(obj, key)
                modified = true
            }
        }
    }

    if (healTitleAndAutoContext(obj)) modified = true
    if (healRelationshipFields(obj)) modified = true
    if (healAnchorsField(obj)) modified = true
    if (healSortByField(obj)) modified = true
    if (healMetadataAndContextFields(obj)) modified = true
    if (healTagsAndEntryType(obj)) modified = true
    if (synthesizeFallbackAnchorContent(obj)) modified = true
    if (healSessionSummaryPayload(obj)) modified = true
    if (healWorkspaceAndProjectContext(obj)) modified = true

    if (!modified) {
        UNMODIFIED_AGENT_HEAL_CACHE.set(val, regKey)
        return val
    }
    return obj
}

/** True when an update omitted `tags` yet carries an Accomplished-like section heading. */
export function shouldLookupEntryForSessionSummaryHealing(
    content: string | undefined,
    inputTags: readonly string[] | undefined,
    inputEntryType: string | undefined
): boolean {
    if (content === undefined || inputTags !== undefined) return false
    if (inputEntryType !== undefined && inputEntryType !== 'retrospective') return false
    if (getRequestContext()?.agentHealing === false) return false
    return hasAccomplishedLikeHeader(content)
}

/** Heal session-summary headers on updates whose target entry is an active session-summary. */
export function healExistingSessionSummaryUpdateContent(params: {
    content: string | undefined
    existingTags?: readonly string[] | undefined
    inputTags?: readonly string[] | undefined
    inputEntryType?: string | undefined
}): string | undefined {
    const { content, existingTags, inputTags, inputEntryType } = params
    if (content === undefined) return undefined
    if (getRequestContext()?.agentHealing === false) return content
    if (inputEntryType !== undefined && inputEntryType !== 'retrospective') return content
    const effectiveTags = inputTags ?? existingTags
    if (!Array.isArray(effectiveTags) || !effectiveTags.includes('session-summary')) {
        return content
    }
    if (
        effectiveTags.includes('semantic-summary') ||
        effectiveTags.includes('cms-02-nrem-consolidation')
    ) {
        return content
    }
    if (!hasAccomplishedLikeHeader(content)) return content
    const healed = healSessionSummaryContent(content, {
        normalizeSynonyms: true,
        usePeriodOnNone: false,
    })
    return healed.length <= MAX_CONTENT_LENGTH ? healed : content
}
