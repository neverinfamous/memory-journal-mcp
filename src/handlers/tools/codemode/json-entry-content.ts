/**
 * Content, title, entry type, and tag synthesis helpers for Code Mode JSON entry payloads.
 */

import { isRecord } from '../../../codemode/normalizers/shared-utils.js'
import {
    firstDefinedAlias,
    hasUseTestDbFlag,
    parseExpectedVersionValue,
    readProjectNumber,
    readWorkspaceId,
} from './json-entry-scope.js'

export interface PayloadSignals {
    hasContent: boolean
    hasNotes: boolean
    hasChanges: boolean
    hasTask: boolean
    hasTitle: boolean
    hasSummary: boolean
    hasDescription: boolean
    hasFindings: boolean
    hasDetails: boolean
    hasStatus: boolean
    hasType: boolean
    hasOp: boolean
}

function appendLabeledSection(sections: string[], value: unknown, present: boolean, label: string): void {
    if (!present) return
    if (Array.isArray(value)) {
        sections.push(`**${label}:**\n${value.map((item) => `- ${String(item)}`).join('\n')}`)
        return
    }
    sections.push(`**${label}:**\n${String(value).trim()}`)
}

export function collectEntryContent(
    target: Record<string, unknown>,
    signals: PayloadSignals,
    isUpdate = false
): string {
    const contentSections: string[] = []
    if (signals.hasContent) contentSections.push(String(target['content']).trim())
    if (signals.hasNotes) contentSections.push(String(target['notes']).trim())
    if (
        signals.hasSummary &&
        target['summary'] !== target['title'] &&
        target['summary'] !== target['task']
    ) {
        contentSections.push(String(target['summary']).trim())
    }
    if (signals.hasDescription) contentSections.push(String(target['description']).trim())
    if (signals.hasDetails) contentSections.push(String(target['details']).trim())
    appendLabeledSection(contentSections, target['changes'], signals.hasChanges, 'Changes')
    appendLabeledSection(contentSections, target['findings'], signals.hasFindings, 'Findings')
    if (signals.hasStatus) contentSections.push(`**Status:** ${String(target['status']).trim()}`)

    let finalContent = contentSections.filter(Boolean).join('\n\n')
    if (!isUpdate && finalContent === '' && (signals.hasTask || signals.hasTitle)) {
        finalContent = String(signals.hasTask ? target['task'] : target['title'])
    }
    return finalContent
}

export function resolveEntryTitle(target: Record<string, unknown>, signals: PayloadSignals): string {
    if (signals.hasTitle) return String(target['title']).trim()
    if (signals.hasTask) return String(target['task']).trim()
    return signals.hasSummary ? String(target['summary']).trim().slice(0, 80) : 'Journal Entry'
}

export function resolveEntryType(
    target: Record<string, unknown>,
    fallback?: Record<string, unknown>
): string {
    const rawType = firstDefinedAlias(target, fallback, ['entry_type', 'type', 'category'])
    if (typeof rawType !== 'string') return 'technical_note'
    const low = rawType.toLowerCase()
    return low === 'code' || low === 'coding' || low === 'technical' || low === 'task' ? 'technical_note' : low
}

function appendTagItems(tags: string[], rawTags: unknown): void {
    const items = Array.isArray(rawTags)
        ? rawTags.filter((t): t is string => typeof t === 'string')
        : typeof rawTags === 'string'
          ? rawTags.split(',')
          : []
    for (const rawItem of items) {
        const trimmedTag = rawItem.trim()
        if (trimmedTag.length > 0 && !tags.includes(trimmedTag)) tags.push(trimmedTag)
    }
}

export function collectEntryTags(
    target: Record<string, unknown>,
    fallback?: Record<string, unknown>
): string[] {
    const tags: string[] = []
    appendTagItems(tags, target['tags'])
    if (fallback !== undefined) appendTagItems(tags, fallback['tags'])
    const projRaw = target['project'] ?? fallback?.['project']
    if (typeof projRaw === 'string' && projRaw.trim().length > 0 && !tags.includes(projRaw.trim())) {
        tags.push(projRaw.trim())
    }
    return tags
}

const PROJECT_NUMBER_KEYS = ['project_number', 'projectNumber', 'project_id', 'projectId'] as const
const AUTO_CONTEXT_FIELDS = [
    'task', 'status', 'changes', 'notes', 'details',
    'action', 'component', 'pr_link', 'issue_link', 'validation_status',
] as const

export function collectAutoContext(target: Record<string, unknown>): Record<string, unknown> {
    const autoContext: Record<string, unknown> = {}
    for (const key of AUTO_CONTEXT_FIELDS) if (target[key] !== undefined) autoContext[key] = target[key]
    return autoContext
}

// [INVARIANT] `isUpdate` enables null clearing only for project_number/session_id/significance_type/auto_context; hasUseTestDbFlag fails closed on conflicts.
export function copyOptionalEntryFields(
    target: Record<string, unknown>,
    entryParams: Record<string, unknown>,
    fallback?: Record<string, unknown>,
    isUpdate = false
): void {
    const wsId = readWorkspaceId(target)
    if (wsId !== undefined) entryParams['workspace_id'] = wsId
    const projNum = readProjectNumber(target)
    if (projNum !== undefined) entryParams['project_number'] = projNum
    else if (isUpdate && firstDefinedAlias(target, undefined, PROJECT_NUMBER_KEYS) === null) entryParams['project_number'] = null
    for (const [outKey, aliases, nullableOnUpdate] of [
        ['target_workspace_id', ['target_workspace_id', 'targetWorkspaceId'], false],
        ['session_id', ['session_id', 'sessionId'], true],
        ['validation_status', ['validation_status', 'validationStatus'], false],
        ['significance_type', ['significance_type', 'significanceType'], true],
    ] as const) {
        const raw = firstDefinedAlias(target, fallback, aliases)
        if (raw === null && isUpdate && nullableOnUpdate) {
            entryParams[outKey] = null
        } else if (typeof raw === 'string') {
            entryParams[outKey] = raw
        }
    }
    for (const [outKey, aliases] of [
        ['impact_score', ['impact_score', 'impactScore', 'impact']],
        ['trust_score', ['trust_score', 'trustScore', 'trust']],
    ] as const) {
        const raw = firstDefinedAlias(target, fallback, aliases)
        if (typeof raw === 'number' && Number.isFinite(raw)) entryParams[outKey] = raw
    }
    for (const [outKey, aliases] of [
        ['is_personal', ['is_personal', 'isPersonal']],
        ['share_with_team', ['share_with_team', 'shareWithTeam']],
        ['is_archived', ['is_archived', 'isArchived']],
        ['auto_link', ['auto_link', 'autoLink']],
        ['auto_index', ['auto_index', 'autoIndex']],
    ] as const) {
        const raw = firstDefinedAlias(target, fallback, aliases)
        if (typeof raw === 'boolean') entryParams[outKey] = raw
    }
    if (hasUseTestDbFlag(target, fallback)) entryParams['use_test_db'] = true
    const rawExpectedVersion = firstDefinedAlias(target, fallback, ['expected_version', 'expectedVersion'])
    if (rawExpectedVersion !== undefined) {
        entryParams['expected_version'] = parseExpectedVersionValue(rawExpectedVersion)
    }
    if (entryParams['auto_context'] === undefined) {
        const rawAutoCtx = firstDefinedAlias(target, fallback, ['auto_context', 'autoContext'])
        if (rawAutoCtx === null && isUpdate) {
            entryParams['auto_context'] = null
        } else if ((typeof rawAutoCtx === 'string' && rawAutoCtx.trim() !== '') || isRecord(rawAutoCtx)) {
            entryParams['auto_context'] = rawAutoCtx
        }
    }
    for (const arrKey of ['relationships', 'anchors'] as const) {
        const raw = firstDefinedAlias(target, fallback, [arrKey])
        if (Array.isArray(raw)) entryParams[arrKey] = raw
    }
}
