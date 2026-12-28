/**
 * Fail-closed fallback resolver for unknown-tool `get_project` aliases.
 * [INTENT] Extracted from `call-interceptor-helpers.ts` to keep that module under
 * the 470-line watch threshold while enforcing parity with canonical `get_project`.
 * [INVARIANT] Rejects invalid raw `project_number`/`id`, conflicting numeric inputs,
 * unregistered non-numeric names paired with a `project_number`, and registered
 * entries whose `project_number` is absent when an explicit number is supplied.
 */

import type { ProjectRegistryEntry } from '../../../types/index.js'
import { isForbiddenProjectKey } from '../../../utils/project-registry-guards.js'
import {
    parseCanonicalPositiveInt,
    parsePositiveProjectNumber,
} from '../../../utils/safe-positive-int.js'
import { findCanonicalRegistryKey } from '../../../utils/workspace-registry-match.js'

const PROJECT_NAME_ARG_KEYS = ['name', 'project_name', 'project', 'repo', 'repo_name'] as const

function pickSingleProjectNameArg(toolArgs: Record<string, unknown>): string | undefined {
    for (const k of PROJECT_NAME_ARG_KEYS) {
        const v = toolArgs[k]
        if (typeof v === 'string') return v
    }
    return undefined
}

function projectValidationError(error: string): Record<string, unknown> {
    return {
        success: false,
        error,
        code: 'VALIDATION_ERROR',
        category: 'validation',
        recoverable: true,
    }
}

function projectNotFoundError(target: string): Record<string, unknown> {
    return {
        success: false,
        error: `🛠️ AUTONOMOUS HEALING: Project not found: '${target}'`,
        code: 'RESOURCE_NOT_FOUND',
        category: 'validation',
        recoverable: true,
    }
}

function formatResolvedProject(
    projectName: string,
    info: ProjectRegistryEntry,
    requestedTool: string
): Record<string, unknown> {
    return {
        success: true,
        project: {
            ...info,
            name: projectName,
            id: info.project_number,
            project_number: info.project_number,
        },
        _healing_note: `🛠️ AUTONOMOUS HEALING: '${requestedTool}' was called as an MCP tool. Returned registered project '${projectName}' from projectRegistry successfully.`,
    }
}

function formatInvalidNumericPreview(value: unknown): string {
    const maxLen = 64
    let preview: string
    if (typeof value === 'bigint') {
        preview = `${value.toString()}n`
    } else if (typeof value === 'string') {
        preview = value
    } else if (typeof value === 'number' || typeof value === 'boolean') {
        preview = String(value)
    } else {
        try {
            preview = JSON.stringify(value) ?? typeof value
        } catch {
            preview = typeof value
        }
    }
    return preview.length > maxLen ? `${preview.slice(0, maxLen)}…` : preview
}

function parseExplicitNumericArgs(
    toolArgs: Record<string, unknown>
): { numArg: number | undefined } | { error: Record<string, unknown> } {
    const rawProjectNumber = toolArgs['project_number']
    const rawId = toolArgs['id']
    let parsedProjectNumber: number | undefined
    if (rawProjectNumber !== undefined) {
        parsedProjectNumber = parsePositiveProjectNumber(rawProjectNumber)
        if (parsedProjectNumber === undefined) {
            return {
                error: projectValidationError(
                    `🛠️ AUTONOMOUS HEALING: Invalid project_number: '${formatInvalidNumericPreview(rawProjectNumber)}'.`
                ),
            }
        }
    }
    let parsedId: number | undefined
    if (rawId !== undefined) {
        parsedId = parsePositiveProjectNumber(rawId)
        if (parsedId === undefined) {
            return {
                error: projectValidationError(
                    `🛠️ AUTONOMOUS HEALING: Invalid id: '${formatInvalidNumericPreview(rawId)}'.`
                ),
            }
        }
    }
    if (parsedProjectNumber !== undefined && parsedId !== undefined && parsedProjectNumber !== parsedId) {
        return {
            error: projectValidationError(
                `🛠️ AUTONOMOUS HEALING: Conflicting project_number (${String(parsedProjectNumber)}) and id (${String(parsedId)}).`
            ),
        }
    }
    return { numArg: parsedProjectNumber ?? parsedId }
}

/**
 * Resolve a single registered project for fallback `get_project` alias calls with
 * fail-closed parity against canonical `get_project`.
 */
export function resolveSingleProjectFromRegistry(
    registry: Record<string, ProjectRegistryEntry | undefined> | undefined,
    toolArgs: Record<string, unknown>,
    requestedTool: string
): Record<string, unknown> {
    const reg = registry ?? {}
    const parsedNum = parseExplicitNumericArgs(toolArgs)
    if ('error' in parsedNum) return parsedNum.error
    const { numArg } = parsedNum
    const nameArg = pickSingleProjectNameArg(toolArgs)

    if (nameArg !== undefined) {
        if (isForbiddenProjectKey(nameArg)) {
            return projectValidationError(
                `🛠️ AUTONOMOUS HEALING: Invalid project name: '${nameArg}'.`
            )
        }
        const canonName = findCanonicalRegistryKey(nameArg, reg)
        if (canonName !== undefined && Object.hasOwn(reg, canonName) && reg[canonName] !== undefined) {
            const info = reg[canonName]
            if (numArg !== undefined && info.project_number !== numArg) {
                const actualLabel =
                    info.project_number !== undefined ? String(info.project_number) : 'unset'
                return projectValidationError(
                    `Project '${canonName}' has project_number ${actualLabel}, not ${String(numArg)}.`
                )
            }
            return formatResolvedProject(canonName, info, requestedTool)
        }
    }

    let numericTarget = numArg
    if (nameArg !== undefined) {
        const nameProjNum = parseCanonicalPositiveInt(nameArg)
        if (nameProjNum === undefined) {
            return projectNotFoundError(nameArg)
        }
        if (numArg !== undefined && nameProjNum !== numArg) {
            return projectValidationError(
                `🛠️ AUTONOMOUS HEALING: Conflicting project_number values '${nameArg}' and ${String(numArg)}.`
            )
        }
        numericTarget = numArg ?? nameProjNum
    }

    if (numericTarget !== undefined) {
        let firstMatchName: string | undefined
        let firstMatchData: ProjectRegistryEntry | undefined
        for (const pName in reg) {
            if (!Object.hasOwn(reg, pName)) continue
            const pData = reg[pName]
            if (pData?.project_number !== numericTarget) continue
            if (firstMatchName !== undefined) {
                return {
                    success: false,
                    error: `project_number ${String(numericTarget)} is registered to more than one workspace.`,
                    code: 'AMBIGUOUS_PROJECT_NUMBER',
                    category: 'validation',
                    recoverable: true,
                }
            }
            firstMatchName = pName
            firstMatchData = pData
        }
        if (firstMatchName !== undefined && firstMatchData !== undefined) {
            return formatResolvedProject(firstMatchName, firstMatchData, requestedTool)
        }
    }

    return projectNotFoundError(nameArg ?? String(numericTarget ?? ''))
}
