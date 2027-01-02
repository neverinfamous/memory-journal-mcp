/**
 * Pure mutation-building and conflict-check helpers for `project-tools.ts`.
 * [INTENT] Centralizes registered-project mutation construction, conflict checks,
 * and raw `audit_matchers` forbidden-key validation for `project-tools.ts`.
 */
import type { ProjectRegistryEntry, ToolContext } from '../../../types/index.js'
import {
    findProjectNumberConflict,
    findSlugEquivalentKeyConflict,
} from '../../../utils/project-registry-guards.js'
import { findForbiddenRawAuditMatcherKey } from './schemas.js'
import {
    projectConflictError,
    projectValidationError,
    type RegistryKeyChange,
    type RegistryMap,
} from './project-read-tools.js'
import {
    checkHiddenNetworkConflict,
    checkManagerHiddenNetworkConflict,
} from './project-registry-merge.js'

export function buildRegisteredProjectMutation(params: {
    cleanName: string
    absolutePath: string
    coercedNum: number | undefined
    auditProfile: string[] | undefined
    auditMatchers: Record<string, string[]> | undefined
    diskRegistry: RegistryMap
    mergedRegistry: RegistryMap
}): { projectRef: ProjectRegistryEntry; keyChange: RegistryKeyChange | undefined } {
    const {
        cleanName,
        absolutePath,
        coercedNum,
        auditProfile,
        auditMatchers,
        diskRegistry,
        mergedRegistry,
    } = params
    const existing = Object.hasOwn(mergedRegistry, cleanName)
        ? mergedRegistry[cleanName]
        : Object.hasOwn(diskRegistry, cleanName)
          ? diskRegistry[cleanName]
          : undefined
    const existingTyped = existing as (ProjectRegistryEntry & { id?: number }) | undefined
    const rawProjNum = existingTyped?.project_number ?? existingTyped?.id
    const previousProjNum =
        typeof rawProjNum === 'number' && Number.isSafeInteger(rawProjNum) && rawProjNum > 0
            ? rawProjNum
            : undefined
    const keyChange: RegistryKeyChange | undefined =
        existing !== undefined && coercedNum !== undefined && coercedNum !== previousProjNum
            ? {
                  from: cleanName,
                  to: cleanName,
                  ...(typeof previousProjNum === 'number'
                      ? { previousProjectNumber: previousProjNum }
                      : {}),
                  projectNumber: coercedNum,
              }
            : undefined
    const existingBase: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(existingTyped ?? { path: absolutePath })) {
        if (key !== 'id' && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
            existingBase[key] = value
        }
    }
    const effectiveNum = coercedNum ?? previousProjNum
    const projectRef: ProjectRegistryEntry = {
        ...existingBase,
        path: absolutePath,
        ...(effectiveNum !== undefined ? { project_number: effectiveNum } : {}),
        ...(auditProfile !== undefined ? { audit_profile: auditProfile } : {}),
        ...(auditMatchers !== undefined ? { audit_matchers: auditMatchers } : {}),
    }
    return { projectRef, keyChange }
}

export function rejectForbiddenRawAuditMatcherKey(
    params: unknown
): Record<string, unknown> | undefined {
    const badMatcherKey = findForbiddenRawAuditMatcherKey(params)
    if (badMatcherKey === undefined) return undefined
    return projectValidationError(
        `Invalid audit_matchers: forbidden key '${badMatcherKey}'.`,
        'Use lowercase audit_profile slugs matching /^[a-z][a-z0-9-]{1,63}$/.'
    )
}

export function checkRegisterProjectConflicts(
    cleanName: string,
    coercedNum: number | undefined,
    hiddenMerged: RegistryMap,
    hiddenDiskRegistry: RegistryMap,
    visibleMerged: RegistryMap,
    isNetwork: boolean,
    context: ToolContext
): Record<string, unknown> | undefined {
    const keyConflict = findSlugEquivalentKeyConflict(visibleMerged, cleanName, cleanName)
    if (keyConflict !== undefined) {
        return projectConflictError(
            `Project '${keyConflict}' already exists (conflicts with '${cleanName}').`
        )
    }
    if (coercedNum !== undefined) {
        const numConflict = findProjectNumberConflict(visibleMerged, coercedNum, [cleanName])
        if (numConflict !== undefined) {
            return projectConflictError(
                `Project number ${String(coercedNum)} is already assigned to project '${numConflict}'.`
            )
        }
    }
    return (
        checkManagerHiddenNetworkConflict(
            context.config?.runtime?.configManager,
            cleanName,
            coercedNum,
            isNetwork
        ) ??
        checkHiddenNetworkConflict(cleanName, coercedNum, hiddenMerged, isNetwork) ??
        checkHiddenNetworkConflict(cleanName, coercedNum, hiddenDiskRegistry, isNetwork)
    )
}
