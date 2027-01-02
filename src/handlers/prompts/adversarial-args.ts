/**
 * Memory Journal MCP Server - Adversarial Prompt Argument Schemas & Scope Validation
 */

import * as path from 'node:path'
import { z } from 'zod'
import { ValidationError } from '../../types/errors.js'
import {
    cwdMatchesRegistryPath,
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
} from '../../utils/workspace-resolver.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    activeProjectRegistry,
    exactRegistryKey,
    isForbiddenProjectKey,
    pairStoredScope,
    uniqueWorkspaceForProject,
    workspacesForProject,
} from '../../utils/write-scope.js'
import type { BriefingConfig } from '../resources/shared.js'
import { sanitizeDisplayIdentifier } from '../resources/fencing-helpers.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import { AUDIT_LANGUAGES, preprocessAuditLanguage } from './language-profiles/types.js'

export function formatPriorEntries(
    entries: { id: number; entryType: string; content: string; timestamp: string }[],
    maxCount: number
): string {
    if (entries.length === 0) return '_No prior entries found._'
    return entries
        .slice(0, maxCount)
        .map(
            (e) =>
                `- **#${String(e.id)}** (${e.entryType}, ${e.timestamp}): ${e.content.slice(0, 150)}${e.content.length > 150 ? '...' : ''}`
        )
        .join('\n')
}

export function buildCopilotStep(enabled: boolean, promptCmd: string): string {
    if (enabled) {
        return `Run \`${promptCmd}\` in NON-INTERACTIVE mode.\n   - You MUST wait for it to finish (it may take 10-20 seconds). If Copilot fails, alert the user immediately and note findings.`
    }
    return `**Optional (Skip by default)**: External Copilot CLI validation is opt-in (\`copilot: 'true'\`) and skipped unless explicitly requested by the user.`
}

export function sanitizeCopilotTarget(target: string): string {
    if (target === '{target}' || target === '{topic}') return target
    const cleaned = target
        .replace(/[^a-zA-Z0-9_./:\\#@ -]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    return cleaned !== '' ? cleaned : '{target}'
}

export function resolveRegistryMatchForTarget(
    registry: NonNullable<BriefingConfig['projectRegistry']>,
    cleanTarget: string
): string | undefined {
    const exactMatch = exactRegistryKey(cleanTarget, registry)
    if (exactMatch !== undefined) return exactMatch
    if (/^#?\d+$/.test(cleanTarget)) {
        const num = parseCanonicalPositiveInt(cleanTarget)
        const matchByNum = num !== undefined ? uniqueWorkspaceForProject(num, registry) : undefined
        if (matchByNum !== undefined) return matchByNum
    }
    const isWinAbs = /^[a-zA-Z]:[\\/]/.test(cleanTarget)
    const isAbsTarget = path.isAbsolute(cleanTarget) || isWinAbs
    const normalizedRel = cleanTarget.replace(/\\/g, '/')
    if (!isAbsTarget && !normalizedRel.startsWith('/') && normalizedRel.includes('/')) {
        const firstSeg = normalizedRel.split('/')[0]
        if (firstSeg !== undefined && firstSeg !== '') {
            const prefixMatch = exactRegistryKey(firstSeg, registry)
            if (prefixMatch !== undefined) return prefixMatch
        }
    }
    // [BOUNDARY] Only absolute targets are path-matched; a relative target would otherwise
    // resolve against the server's process.cwd(), not the caller's project.
    if (isAbsTarget) {
        const sortedEntries = Object.entries(registry).sort(
            ([, a], [, b]) => (b.path?.length ?? 0) - (a.path?.length ?? 0)
        )
        for (const [key, data] of sortedEntries) {
            if (
                data.path !== undefined &&
                data.path.trim() !== '' &&
                cwdMatchesRegistryPath(data.path, cleanTarget)
            ) {
                return key
            }
        }
    }
    return undefined
}

export function emptyToUndefined(val: unknown): unknown {
    return typeof val === 'string' && val.length <= 10_000 && val.trim() === '' ? undefined : val
}

// [BOUNDARY] Leave overlong (>255) or control-char whitespace strings uncollapsed so assertValidAdversarialWorkspaceArg rejects them fail-closed.
export function emptyWorkspaceToUndefined(val: unknown): unknown {
    return typeof val === 'string' &&
        val.length <= 255 &&
        !PROJECT_KEY_CONTROL_CHAR_RE.test(val) &&
        val.trim() === ''
        ? undefined
        : val
}

function preprocessDepth(val: unknown): unknown {
    if (typeof val !== 'string') return val
    if (val.length > 10_000) return val
    const trimmed = val.trim().toLowerCase()
    return trimmed === '' ? undefined : trimmed
}

function preprocessCopilot(val: unknown): unknown {
    if (typeof val === 'boolean') return val ? 'true' : 'false'
    if (typeof val !== 'string') return val
    if (val.length > 10_000) return val
    const trimmed = val.trim().toLowerCase()
    if (trimmed === '') return undefined
    if (trimmed === 'true' || trimmed === '1' || trimmed === 'yes') return 'true'
    if (trimmed === 'false' || trimmed === '0' || trimmed === 'no') return 'false'
    return val
}

export function preprocessProjectNumber(val: unknown): unknown {
    if (val === undefined) return undefined
    if (typeof val === 'number') return val
    if (typeof val !== 'string') return val
    if (val.length > 10_000) return val
    const trimmed = val.trim()
    if (trimmed === '') return undefined
    const parsed = parseCanonicalPositiveInt(trimmed)
    return parsed ?? val
}

export const planReviewArgsSchema = z.object({
    topic: z.preprocess(emptyToUndefined, z.string().max(10_000).optional()),
    depth: z.preprocess(preprocessDepth, z.enum(['light', 'standard', 'deep']).optional()),
    language: z.preprocess(preprocessAuditLanguage, z.enum(AUDIT_LANGUAGES).optional()),
    copilot: z.preprocess(preprocessCopilot, z.enum(['true', 'false']).optional()),
    workspace_id: z.preprocess(emptyWorkspaceToUndefined, z.string().max(10_000).optional()),
    project_number: z.preprocess(preprocessProjectNumber, z.number().int().positive().optional()),
}).strict()

export const auditArgsSchema = z.object({
    target: z.preprocess(emptyToUndefined, z.string().max(10_000).optional()),
    language: z.preprocess(preprocessAuditLanguage, z.enum(AUDIT_LANGUAGES).optional()),
    copilot: z.preprocess(preprocessCopilot, z.enum(['true', 'false']).optional()),
    workspace_id: z.preprocess(emptyWorkspaceToUndefined, z.string().max(10_000).optional()),
    project_number: z.preprocess(preprocessProjectNumber, z.number().int().positive().optional()),
}).strict()

export const auditArgsNoLanguageSchema = auditArgsSchema.omit({ language: true }).strict()

const LANGUAGE_ARGUMENT_DOC = {
    name: 'language',
    description:
        "Language profile ('auto' | 'typescript' | 'python' | 'powershell' | 'go' | 'rust' | 'polyglot'; aliases: ts/js, py, ps1/pwsh, golang, rs; default: 'auto')",
    required: false,
}

export const PLAN_REVIEW_ARGUMENTS = [
    { name: 'topic', description: 'Topic or feature to review', required: false },
    {
        name: 'depth',
        description: "Review depth profile ('light' | 'standard' | 'deep', default: 'deep')",
        required: false,
    },
    LANGUAGE_ARGUMENT_DOC,
    {
        name: 'copilot',
        description:
            "Opt-in to external GitHub Copilot CLI validation ('true' | 'false', default: 'false')",
        required: false,
    },
    {
        name: 'workspace_id',
        description:
            "Journal workspace of the planned project, used to load only that project's prior plans (default: resolved from topic/cwd/server config)",
        required: false,
    },
    {
        name: 'project_number',
        description:
            'GitHub/registry project number of the planned project, pair-validated with workspace_id',
        required: false,
    },
]

export const AUDIT_ARGUMENTS = [
    {
        name: 'target',
        description: 'Target file, directory, skill, or workflow to audit',
        required: false,
    },
    LANGUAGE_ARGUMENT_DOC,
    {
        name: 'copilot',
        description:
            "Opt-in to external GitHub Copilot CLI validation ('true' | 'false', default: 'false')",
        required: false,
    },
    {
        name: 'workspace_id',
        description:
            "Journal workspace of the audited project, used to load only that project's prior audits (default: resolved from target/cwd/project registry)",
        required: false,
    },
    {
        name: 'project_number',
        description:
            'GitHub/registry project number of the audited project, pair-validated with workspace_id',
        required: false,
    },
]

export const NON_LANGUAGE_AUDIT_ARGUMENTS = AUDIT_ARGUMENTS.filter(
    (arg) => arg.name !== 'language'
)

function parseOptionalNumericWorkspace(
    effectiveWs: string,
    registry: NonNullable<BriefingConfig['projectRegistry']>
): number | undefined {
    const trimmed = effectiveWs.trim()
    if (exactRegistryKey(trimmed, registry) !== undefined) return undefined
    if (!/^#?\d+$/.test(trimmed)) return undefined
    const parsed = parseCanonicalPositiveInt(trimmed)
    if (parsed !== undefined) return parsed
    // Reject non-canonical numeric tokens like #0 or #005 when registry has entries
    if (Object.keys(registry).length > 0) {
        throw new ValidationError(`Invalid numeric workspace_id '${effectiveWs}'.`)
    }
    return undefined
}

function assertTargetWorkspaceCompatibility(
    targetMatch: string,
    cleanTarget: string,
    effectiveWs: string | undefined,
    projectNumber: number | undefined,
    registry: NonNullable<BriefingConfig['projectRegistry']>
): void {
    if (effectiveWs !== undefined) {
        const numericWs = parseOptionalNumericWorkspace(effectiveWs, registry)
        const conflicts =
            numericWs !== undefined
                ? uniqueWorkspaceForProject(numericWs, registry)?.toLowerCase() !==
                  targetMatch.toLowerCase()
                : (exactRegistryKey(effectiveWs, registry) ?? effectiveWs).toLowerCase() !==
                      targetMatch.toLowerCase()
        if (conflicts) {
            throw new ValidationError(
                `workspace_id '${effectiveWs}' conflicts with target '${sanitizeDisplayIdentifier(cleanTarget, 120)}' (registered workspace '${targetMatch}').`
            )
        }
    }
    if (projectNumber !== undefined) {
        pairStoredScope(targetMatch, projectNumber, activeProjectRegistry(registry, true))
    }
}

function resolveUniqueProjectWorkspace(
    projectNumber: number,
    registry: NonNullable<BriefingConfig['projectRegistry']>
): string {
    const matched = uniqueWorkspaceForProject(projectNumber, registry)
    if (matched !== undefined) return matched
    const owners = workspacesForProject(projectNumber, registry)
    throw new ValidationError(
        owners.length > 1
            ? `project_number ${String(projectNumber)} is shared by multiple workspaces (${owners.join(', ')}); pass workspace_id explicitly.`
            : `project_number ${String(projectNumber)} is not registered in projectRegistry.`
    )
}

function assertValidAdversarialWorkspaceArg(workspaceId: string | undefined): string | undefined {
    if (workspaceId === undefined) return undefined
    if (workspaceId.length > 255 || PROJECT_KEY_CONTROL_CHAR_RE.test(workspaceId)) {
        throw new ValidationError('Invalid workspace_id: control characters or overlong identifier.')
    }
    const trimmedWs = workspaceId.trim()
    if (trimmedWs === '*') {
        throw new ValidationError("Wildcard workspace_id '*' is not valid for a single-target prompt.")
    }
    if (trimmedWs !== '' && isForbiddenProjectKey(workspaceId)) {
        throw new ValidationError(`Invalid workspace_id '${trimmedWs}'.`)
    }
    return trimmedWs !== '' ? trimmedWs : undefined
}

/**
 * Pair-validate `(workspace_id, project_number)` for adversarial prompts without rejecting
 * unmatched `workspace_id` values when `project_number` is omitted (preserving unmatched-workspace fallback tests).
 */
export function validateAdversarialPromptScope(
    workspaceId?: string,
    projectNumber?: number,
    briefingConfig?: Partial<BriefingConfig>,
    targetOrTopic?: string,
    runtime?: object | null
): { effectiveWorkspaceId?: string; projectNumber?: number } {
    const effectiveWs = assertValidAdversarialWorkspaceArg(workspaceId)
    const registry = resolveEffectiveProjectRegistry(
        briefingConfig?.projectRegistry,
        runtime,
        briefingConfig?.allowedIoRoots
    )
    const cleanTarget = targetOrTopic?.trim()
    const isPlaceholder = cleanTarget === '{target}' || cleanTarget === '{topic}'
    const targetMatch =
        cleanTarget !== undefined && cleanTarget !== '' && !isPlaceholder && registry !== undefined
            ? resolveRegistryMatchForTarget(registry, cleanTarget)
            : undefined
    if (targetMatch !== undefined && registry !== undefined && cleanTarget !== undefined) {
        assertTargetWorkspaceCompatibility(targetMatch, cleanTarget, effectiveWs, projectNumber, registry)
    }
    if (projectNumber === undefined) {
        if (effectiveWs !== undefined && registry !== undefined && Object.keys(registry).length > 0) {
            const numericWs = parseOptionalNumericWorkspace(effectiveWs, registry)
            if (numericWs !== undefined) {
                return { effectiveWorkspaceId: resolveUniqueProjectWorkspace(numericWs, registry) }
            }
        }
        return effectiveWs !== undefined ? { effectiveWorkspaceId: effectiveWs } : {}
    }
    if (registry === undefined || Object.keys(registry).length === 0) {
        return { ...(effectiveWs !== undefined ? { effectiveWorkspaceId: effectiveWs } : {}), projectNumber }
    }
    const numericWs = effectiveWs !== undefined ? parseOptionalNumericWorkspace(effectiveWs, registry) : undefined
    if (effectiveWs === undefined && targetMatch !== undefined) {
        return { effectiveWorkspaceId: targetMatch, projectNumber }
    }
    if (effectiveWs === undefined || numericWs !== undefined) {
        if (numericWs !== undefined && numericWs !== projectNumber) {
            throw new ValidationError(
                `Conflicting numeric workspace_id '${effectiveWs ?? ''}' and project_number ${String(projectNumber)}.`
            )
        }
        return { effectiveWorkspaceId: resolveUniqueProjectWorkspace(projectNumber, registry), projectNumber }
    }
    const canonical = exactRegistryKey(effectiveWs, registry) ?? effectiveWs
    pairStoredScope(canonical, projectNumber, activeProjectRegistry(registry, isEffectiveNetworkTransport(runtime)))
    return { effectiveWorkspaceId: canonical, projectNumber }
}
