/**
 * Prompt audit scope attribution helpers (with re-exports for Code Mode scope extraction).
 */

import { ALL_KNOWN_PROMPT_NAMES, normalizePromptAliasForScope } from '../auth/scope-map.js'
import { getToolGroup } from '../filtering/tool-filter.js'
import { resolveRegistryMatchForTarget } from '../handlers/prompts/adversarial-args.js'
import {
    DUMMY_GET_PROMPT_TOOL_NAMES,
    DUMMY_PROMPT_TOOL_NAMES,
} from '../handlers/tools/core/dummy-healing/alias-catalog.js'
import type { ProjectRegistryEntry } from '../types/index.js'
import { exactRegistryKey, uniqueWorkspaceForProject } from '../utils/workspace-registry-match.js'
import { parsePositiveProjectNumber } from '../utils/safe-positive-int.js'
import { createNullProtoRecord, isRecord } from '../utils/type-guards.js'
import { resolveEffectiveProjectRegistry } from '../utils/workspace-resolver.js'
import {
    classifyAuditWorkspaceString,
    extractRawProjectArgClass,
    extractRawWorkspaceArgClass,
} from './audit-batch-scope.js'
import {
    CONFLICT_SCOPE, extractExecuteCodeAuditScope, isExecuteCodeAuditToolName,
    type RawExtractedAuditScope,
} from './audit-codemode-scope.js'
export { CONFLICT_SCOPE, extractExecuteCodeAuditScope, isExecuteCodeAuditToolName, type RawExtractedAuditScope }

const GET_PROMPT_TOOL_SET = new Set<string>(DUMMY_GET_PROMPT_TOOL_NAMES)
const DIRECT_PROMPT_TOOL_SET = new Set<string>([...DUMMY_PROMPT_TOOL_NAMES, ...ALL_KNOWN_PROMPT_NAMES])
const COLLIDING_CRUD_TOOL_NAMES = new Set<string>([
    'create_entry', 'createEntry', 'mj_create_entry', 'mjCreateEntry',
    'update_entry', 'updateEntry', 'mj_update_entry', 'mjUpdateEntry',
])
export const PROMPT_NAME_ARG_KEYS = ['name', 'Name', 'prompt', 'prompt_name', 'promptName'] as const

/** [INVARIANT] Retains conflicting alias keys so strict Zod validation fails closed. */
export function promoteGetPromptArgAliases(raw: Record<string, unknown>): Record<string, unknown> {
    const promoteName = raw['Name'] !== undefined && raw['name'] === undefined
    const promotePromptName = raw['promptName'] !== undefined && raw['prompt_name'] === undefined
    if (!promoteName && !promotePromptName) return raw
    const copy: Record<string, unknown> = { ...raw }
    if (promoteName) {
        copy['name'] = raw['Name']
        Reflect.deleteProperty(copy, 'Name')
    }
    if (promotePromptName) {
        copy['prompt_name'] = raw['promptName']
        Reflect.deleteProperty(copy, 'promptName')
    }
    return copy
}
const WORKFLOW_PROMPT_NAMES = new Set([
    'load-briefing',
    'create-entry',
    'update-entry',
    'session-summary',
    'create-team-entry',
    'update-team-entry',
    'team-session-summary',
])

export function isPromptDispatchToolName(toolName: string): boolean {
    if (GET_PROMPT_TOOL_SET.has(toolName) || DIRECT_PROMPT_TOOL_SET.has(toolName)) return true
    if (COLLIDING_CRUD_TOOL_NAMES.has(toolName) || getToolGroup(toolName) !== undefined) return false
    return ALL_KNOWN_PROMPT_NAMES.has(normalizePromptAliasForScope(toolName))
}

export function resolvePromptDispatchTargetName(toolName: string, args: unknown): string {
    if (!GET_PROMPT_TOOL_SET.has(toolName)) return toolName
    if (isRecord(args)) {
        for (const k of PROMPT_NAME_ARG_KEYS) {
            const raw = args[k]
            if (typeof raw === 'string' && raw.trim() !== '') return raw.trim()
        }
        if (Object.keys(args).length > 0) return toolName
    }
    return 'load-briefing'
}

export type PromptAuditDispatchMode = 'prompts_get' | 'get_prompt_tool' | 'direct_prompt_tool'

const GET_PROMPT_ENVELOPE_EXCLUDE = new Set<string>([...PROMPT_NAME_ARG_KEYS, 'arguments'])

export function isGetPromptToolName(toolName: string): boolean {
    return GET_PROMPT_TOOL_SET.has(toolName)
}

function hasPromptScopeDecoyKeys(obj: Record<string, unknown>): boolean {
    if (
        extractRawWorkspaceArgClass(obj, true).kind !== 'absent' ||
        extractRawProjectArgClass(obj, true).kind !== 'absent'
    ) {
        return true
    }
    for (const k of ['project', 'projects', 'target', 'topic', 'repo'] as const) {
        if (obj[k] !== undefined) return true
    }
    return false
}

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function stripGetPromptEnvelopeKeys(obj: Record<string, unknown>): Record<string, unknown> {
    const out = createNullProtoRecord()
    for (const [k, v] of Object.entries(obj)) {
        if (!GET_PROMPT_ENVELOPE_EXCLUDE.has(k) && !PROTO_KEYS.has(k)) out[k] = v
    }
    return out
}

// [BOUNDARY] Enforces mutual decoy-key anti-smuggling between outer envelope and `arguments` across dispatch modes, returning 'conflict' when decoy scope keys appear in the non-authoritative container; stripGetPromptEnvelopeKeys copies into a null-prototype record excluding PROTO_KEYS.
function resolvePromptExecutionArgs(
    rawArgs: unknown,
    mode: PromptAuditDispatchMode
): Record<string, unknown> | 'conflict' {
    if (!isRecord(rawArgs)) return {}
    if (mode === 'get_prompt_tool') {
        const outerStripped = stripGetPromptEnvelopeKeys(rawArgs)
        if (!isRecord(rawArgs['arguments'])) return outerStripped
        if (hasPromptScopeDecoyKeys(outerStripped)) return 'conflict'
        return stripGetPromptEnvelopeKeys(rawArgs['arguments'])
    }
    if (isRecord(rawArgs['arguments']) && hasPromptScopeDecoyKeys(rawArgs['arguments'])) {
        return 'conflict'
    }
    return rawArgs
}

/** Pick the first non-blank direct `load-briefing` fallback project candidate (`project`, `name`, `target`, `repo`, `workspace`). */
function resolveLoadBriefingDirectFallback(effectiveArgs: Record<string, unknown>): {
    candidate: string | undefined
    invalidNumeric: boolean
} {
    for (const k of ['project', 'name', 'target', 'repo', 'workspace'] as const) {
        const val = effectiveArgs[k]
        if (typeof val === 'string' && val.trim() !== '') {
            if (k === 'name') {
                const normName = normalizePromptAliasForScope(val)
                if (normName === 'load-briefing' || normName === 'briefing') continue
            }
            return { candidate: val, invalidNumeric: false }
        }
        if (typeof val === 'number') {
            if (!Number.isSafeInteger(val)) return { candidate: undefined, invalidNumeric: true }
            return { candidate: String(val), invalidNumeric: false }
        }
        if (typeof val === 'boolean') return { candidate: String(val), invalidNumeric: false }
    }
    return { candidate: undefined, invalidNumeric: false }
}

export function pickLoadBriefingDirectFallbackProject(
    effectiveArgs: Record<string, unknown>
): string | undefined {
    return resolveLoadBriefingDirectFallback(effectiveArgs).candidate
}

function resolveLoadBriefingProjectsCandidate(
    effectiveArgs: Record<string, unknown>,
    mode: PromptAuditDispatchMode
): { candidate: string | undefined; hadBlankExplicitProjects: boolean; invalidNumeric: boolean } {
    const rawProjects = effectiveArgs['projects']
    if (typeof rawProjects === 'number' && !Number.isSafeInteger(rawProjects)) {
        return { candidate: undefined, hadBlankExplicitProjects: true, invalidNumeric: true }
    }
    const projectsStr =
        typeof rawProjects === 'string'
            ? rawProjects
            : typeof rawProjects === 'number' || typeof rawProjects === 'boolean'
              ? String(rawProjects)
              : undefined
    if (projectsStr !== undefined && projectsStr !== '') {
        return {
            candidate: projectsStr,
            hadBlankExplicitProjects: projectsStr.split(',').every((t) => t.trim() === ''),
            invalidNumeric: false,
        }
    }
    if (mode !== 'direct_prompt_tool') {
        return { candidate: undefined, hadBlankExplicitProjects: false, invalidNumeric: false }
    }
    const fb = resolveLoadBriefingDirectFallback(effectiveArgs)
    return {
        candidate: fb.candidate,
        hadBlankExplicitProjects: fb.invalidNumeric,
        invalidNumeric: fb.invalidNumeric,
    }
}
function extractLoadBriefingProjectsScope(
    projectsRaw: string,
    reg: Record<string, ProjectRegistryEntry> | undefined
): RawExtractedAuditScope | undefined {
    const tokens = projectsRaw
        .split(',')
        .map((t) => t.trim())
        .filter((t) => t !== '')
    if (tokens.length === 0) return undefined
    if (tokens.length > 1) return { explicitWildcardWorkspace: false, suppressSessionFallback: true }
    const single = tokens[0]
    if (single === undefined) return undefined
    if (single === '*') return { explicitWildcardWorkspace: true, suppressSessionFallback: true }
    const matchedKey = exactRegistryKey(single, reg)
    if (matchedKey !== undefined) {
        const proj = reg?.[matchedKey]?.project_number
        return {
            workspaceId: matchedKey,
            ...(proj !== undefined ? { projectNumber: proj } : {}),
            explicitWildcardWorkspace: false,
            suppressSessionFallback: true,
        }
    }
    if (/^#?[+-]?\d+$/.test(single)) {
        const num = parsePositiveProjectNumber(single)
        if (num === undefined) {
            return CONFLICT_SCOPE
        }
        const ws = uniqueWorkspaceForProject(num, reg)
        return {
            ...(ws !== undefined ? { workspaceId: ws } : {}),
            projectNumber: num,
            explicitWildcardWorkspace: false,
            suppressSessionFallback: true,
        }
    }
    const cls = classifyAuditWorkspaceString(single)
    if (cls === 'invalid' || cls === 'blank') return CONFLICT_SCOPE
    if (cls === 'wildcard') return { explicitWildcardWorkspace: true, suppressSessionFallback: true }
    return {
        workspaceId: cls.workspaceId,
        explicitWildcardWorkspace: false,
        suppressSessionFallback: true,
    }
}

function applyAdversarialTargetOrTopicScope(
    effectiveName: string,
    merged: Record<string, unknown>,
    reg: Record<string, ProjectRegistryEntry> | undefined,
    state: {
        workspaceId: string | undefined
        projectNumber: number | undefined
        explicitWildcard: boolean
        suppress: boolean
    }
): RawExtractedAuditScope | undefined {
    const isPlan = effectiveName === 'adversarial-plan-review'
    const isAudit =
        effectiveName.startsWith('adversarial-audit-') ||
        effectiveName === 'adversarial-build-skill'
    if (!isPlan && !isAudit) return undefined
    const argKey = isPlan ? 'topic' : 'target'
    const placeholder = isPlan ? '{topic}' : '{target}'
    const rawVal = typeof merged[argKey] === 'string' ? merged[argKey].trim() : ''
    if (rawVal === '' || rawVal === placeholder) return undefined
    const matched = reg !== undefined ? resolveRegistryMatchForTarget(reg, rawVal) : undefined
    if (matched !== undefined) {
        const matchedNum = reg?.[matched]?.project_number
        if (
            (state.workspaceId !== undefined &&
                state.workspaceId.toLowerCase() !== matched.toLowerCase()) ||
            (state.projectNumber !== undefined &&
                matchedNum !== undefined &&
                state.projectNumber !== matchedNum)
        ) {
            return CONFLICT_SCOPE
        }
        state.workspaceId ??= matched
        state.projectNumber ??= matchedNum
        state.suppress = true
        return undefined
    }
    if (
        isAudit &&
        state.workspaceId === undefined &&
        state.projectNumber === undefined &&
        !state.explicitWildcard
    ) {
        state.suppress = true
    }
    return undefined
}

function pairOptimizeJournalByRegistryKey(
    matchedKey: string,
    reg: Record<string, ProjectRegistryEntry> | undefined,
    decoyWs: ReturnType<typeof extractRawWorkspaceArgClass>,
    decoyProj: ReturnType<typeof extractRawProjectArgClass>
): RawExtractedAuditScope {
    const regNum = reg?.[matchedKey]?.project_number
    if (
        (decoyWs.kind !== 'absent' &&
            (decoyWs.kind !== 'valid' ||
                (exactRegistryKey(decoyWs.workspaceId, reg) ?? decoyWs.workspaceId).toLowerCase() !==
                    matchedKey.toLowerCase())) ||
        (decoyProj.kind !== 'absent' &&
            (decoyProj.kind !== 'valid' || (regNum !== undefined && decoyProj.projectNumber !== regNum)))
    ) {
        return CONFLICT_SCOPE
    }
    return {
        workspaceId: matchedKey,
        ...(regNum !== undefined ? { projectNumber: regNum } : {}),
        explicitWildcardWorkspace: false,
        suppressSessionFallback: true,
    }
}

function extractOptimizeJournalAuditScope(
    merged: Record<string, unknown>,
    reg: Record<string, ProjectRegistryEntry> | undefined
): RawExtractedAuditScope {
    const rawProject = merged['project']
    const decoyWs = extractRawWorkspaceArgClass(merged, true)
    const decoyProj = extractRawProjectArgClass(merged, true)
    if (
        rawProject === undefined ||
        rawProject === null ||
        (typeof rawProject === 'string' && rawProject.trim() === '')
    ) {
        if (decoyWs.kind !== 'absent' || decoyProj.kind !== 'absent') return CONFLICT_SCOPE
        return { explicitWildcardWorkspace: true, suppressSessionFallback: true }
    }
    if (
        (typeof rawProject !== 'string' && typeof rawProject !== 'number') ||
        (typeof rawProject === 'number' && !Number.isSafeInteger(rawProject))
    )
        return CONFLICT_SCOPE
    const trimmed = String(rawProject).trim()
    const matchedKey = exactRegistryKey(trimmed, reg)
    if (matchedKey !== undefined) {
        return pairOptimizeJournalByRegistryKey(matchedKey, reg, decoyWs, decoyProj)
    }
    if (/^#?[+-]?\d+$/.test(trimmed)) {
        const num = parsePositiveProjectNumber(trimmed)
        if (num === undefined) return CONFLICT_SCOPE
        const ws = uniqueWorkspaceForProject(num, reg)
        if (
            (decoyWs.kind !== 'absent' &&
                (decoyWs.kind !== 'valid' ||
                    (exactRegistryKey(decoyWs.workspaceId, reg) ?? decoyWs.workspaceId).toLowerCase() !==
                        ws?.toLowerCase())) ||
            (decoyProj.kind !== 'absent' &&
                (decoyProj.kind !== 'valid' || decoyProj.projectNumber !== num))
        ) {
            return CONFLICT_SCOPE
        }
        return {
            ...(ws !== undefined ? { workspaceId: ws } : {}),
            projectNumber: num,
            explicitWildcardWorkspace: false,
            suppressSessionFallback: true,
        }
    }
    const cls = classifyAuditWorkspaceString(trimmed)
    if (cls === 'invalid' || cls === 'blank') return CONFLICT_SCOPE
    if (cls === 'wildcard') {
        if ((decoyWs.kind !== 'absent' && decoyWs.kind !== 'wildcard') || decoyProj.kind !== 'absent') {
            return CONFLICT_SCOPE
        }
        return { explicitWildcardWorkspace: true, suppressSessionFallback: true }
    }
    if (
        (decoyWs.kind !== 'absent' &&
            (decoyWs.kind !== 'valid' || decoyWs.workspaceId.toLowerCase() !== cls.workspaceId.toLowerCase())) ||
        decoyProj.kind !== 'absent'
    ) {
        return CONFLICT_SCOPE
    }
    return {
        workspaceId: cls.workspaceId,
        explicitWildcardWorkspace: false,
        suppressSessionFallback: true,
    }
}

function applyPromptRegistryPairing(
    effectiveName: string,
    reg: Record<string, ProjectRegistryEntry> | undefined,
    state: {
        workspaceId: string | undefined
        projectNumber: number | undefined
        explicitWildcard: boolean
        suppress: boolean
    }
): RawExtractedAuditScope | undefined {
    if (state.workspaceId !== undefined) {
        const matchedKey = exactRegistryKey(state.workspaceId, reg)
        if (matchedKey !== undefined) {
            const regNum = reg?.[matchedKey]?.project_number
            if (state.projectNumber !== undefined && regNum !== undefined && state.projectNumber !== regNum) {
                return CONFLICT_SCOPE
            }
            state.workspaceId = matchedKey
            state.projectNumber ??= regNum
        } else if (/^#?[+-]?\d+$/.test(state.workspaceId)) {
            const num = parsePositiveProjectNumber(state.workspaceId)
            if (num === undefined || (state.projectNumber !== undefined && state.projectNumber !== num)) {
                return CONFLICT_SCOPE
            }
            state.projectNumber = num
            state.workspaceId = uniqueWorkspaceForProject(num, reg)
            state.suppress = true
        }
    }
    if (state.workspaceId === undefined && state.projectNumber !== undefined && !state.suppress) {
        const matchedWs = uniqueWorkspaceForProject(state.projectNumber, reg)
        if (matchedWs !== undefined) {
            state.workspaceId = matchedWs
            state.suppress = true
        } else if (WORKFLOW_PROMPT_NAMES.has(effectiveName)) {
            state.suppress = true
        }
    }
    return undefined
}

export function extractRawPromptAuditScope(
    promptName: string,
    rawArgs: unknown,
    runtime?: object | null,
    mode: PromptAuditDispatchMode = 'prompts_get'
): RawExtractedAuditScope {
    const canonical = normalizePromptAliasForScope(promptName)
    const effectiveName = canonical === 'briefing' ? 'load-briefing' : canonical
    if (effectiveName === 'cms-rem-supervisor' || effectiveName === 'project-setup') {
        return { explicitWildcardWorkspace: true, suppressSessionFallback: true }
    }
    const merged = resolvePromptExecutionArgs(rawArgs, mode)
    if (merged === 'conflict') return CONFLICT_SCOPE
    const reg = resolveEffectiveProjectRegistry(undefined, runtime)
    if (effectiveName === 'optimize-journal') {
        return extractOptimizeJournalAuditScope(merged, reg)
    }
    if (effectiveName === 'load-briefing') {
        const {
            candidate: projectsRaw,
            hadBlankExplicitProjects,
            invalidNumeric,
        } = resolveLoadBriefingProjectsCandidate(merged, mode)
        if (invalidNumeric) return CONFLICT_SCOPE
        if (projectsRaw !== undefined) {
            const projectsScope = extractLoadBriefingProjectsScope(projectsRaw, reg)
            if (projectsScope !== undefined) return projectsScope
        }
        const hasDecoyScope =
            hadBlankExplicitProjects ||
            extractRawWorkspaceArgClass(merged, true).kind !== 'absent' ||
            extractRawProjectArgClass(merged, true).kind !== 'absent' ||
            (mode !== 'direct_prompt_tool' &&
                (merged['project'] !== undefined ||
                    merged['target'] !== undefined ||
                    merged['repo'] !== undefined))
        return { explicitWildcardWorkspace: false, suppressSessionFallback: hasDecoyScope }
    }
    const wsClass = extractRawWorkspaceArgClass(merged, true)
    const projClass = extractRawProjectArgClass(merged, true)
    const state = {
        workspaceId: wsClass.kind === 'valid' ? wsClass.workspaceId : undefined,
        projectNumber: projClass.kind === 'valid' ? projClass.projectNumber : undefined,
        explicitWildcard: wsClass.kind === 'wildcard',
        suppress:
            wsClass.kind === 'blank' ||
            wsClass.kind === 'invalid' ||
            projClass.kind === 'invalid' ||
            (wsClass.kind === 'valid' && wsClass.overlong === true),
    }
    const pairOut = applyPromptRegistryPairing(effectiveName, reg, state)
    if (pairOut !== undefined) return pairOut
    const advConflict = applyAdversarialTargetOrTopicScope(effectiveName, merged, reg, state)
    if (advConflict !== undefined) return advConflict
    return {
        ...(state.workspaceId !== undefined ? { workspaceId: state.workspaceId } : {}),
        ...(state.projectNumber !== undefined ? { projectNumber: state.projectNumber } : {}),
        explicitWildcardWorkspace: state.explicitWildcard,
        suppressSessionFallback: state.suppress,
    }
}
