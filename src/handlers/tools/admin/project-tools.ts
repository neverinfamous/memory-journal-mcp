import type { ToolDefinition, ToolContext, ProjectRegistryEntry } from '../../../types/index.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import {
    RegisterProjectSchemaMcp, UpdateProjectSchemaMcp, DeleteProjectSchemaMcp, ProjectOutputSchema,
} from './schemas.js'
import {
    getProjectReadTools,
    projectInvalidNameError, projectInvalidPathError, projectNotFoundError, projectValidationError,
    validateOptionalAuditMatchers,
    validateOptionalAuditProfile, type RegistryKeyChange,
} from './project-read-tools.js'
import {
    isForbiddenProjectKey, isValidProjectPath,
} from '../../../utils/project-registry-guards.js'
import { findCanonicalRegistryKey } from '../../../utils/workspace-resolver.js'
import { ADMIN_DESTRUCTIVE, ADMIN_IDEMPOTENT, ADMIN_WRITE } from '../../../utils/annotations.js'
import {
    checkHiddenNetworkConflict, checkManagerHiddenNetworkConflict,
    coerceRegistryProjectNumber,
    invalidProjectNumber, invalidProjectPathSuggestion, mergeLiveAndDiskRegistry,
    omitRegistryEntries, shouldRedactNetworkProjectPaths,
    validateUpdateProjectInputs,
} from './project-registry-merge.js'
import {
    buildRegisteredProjectMutation,
    checkRegisterProjectConflicts,
    rejectForbiddenRawAuditMatcherKey,
} from './project-mutation-helpers.js'
import {
    loadConfig,
    resolveEffectiveProjectToolRoots,
    resolveMutatingProjectRegistries,
    saveConfig,
    type MutatingProjectRegistries,
} from './project-config-persistence.js'

function handleRegisterProject(
    params: unknown,
    context: ToolContext,
    allowedRoots?: string[]
): Record<string, unknown> {
    const badMatcherErr = rejectForbiddenRawAuditMatcherKey(params)
    if (badMatcherErr !== undefined) return badMatcherErr
    const parsed = RegisterProjectSchemaMcp.parse(params)
    const cleanName = parsed.name.trim()
    if (invalidProjectNumber(parsed.project_number)) {
        return projectValidationError(
            'project_number must be a positive integer',
            'Pass a positive integer for project_number.'
        )
    }
    if (isForbiddenProjectKey(parsed.name)) return projectInvalidNameError(parsed.name)
    const profileCheck = validateOptionalAuditProfile(parsed.audit_profile)
    if (profileCheck.error !== undefined) return profileCheck.error
    const matchersCheck = validateOptionalAuditMatchers(parsed.audit_matchers)
    if (matchersCheck.error !== undefined) return matchersCheck.error
    const effectiveRoots = resolveEffectiveProjectToolRoots(context, allowedRoots)
    if (!isValidProjectPath(parsed.absolute_path, effectiveRoots)) {
        return projectInvalidPathError(parsed.absolute_path, invalidProjectPathSuggestion(effectiveRoots))
    }

    const regs = resolveMutatingProjectRegistries(context)
    const coercedNum = coerceRegistryProjectNumber(parsed.project_number)
    const conflictErr = checkRegisterProjectConflicts(
        cleanName,
        coercedNum,
        regs.hiddenMerged,
        regs.hiddenDiskRegistry,
        regs.visibleMerged,
        regs.isNetwork,
        context
    )
    if (conflictErr !== undefined) return conflictErr

    const { projectRef, keyChange } = buildRegisteredProjectMutation({
        cleanName,
        absolutePath: parsed.absolute_path,
        coercedNum,
        auditProfile: profileCheck.profile,
        auditMatchers: matchersCheck.matchers,
        diskRegistry: regs.visibleDiskRegistry,
        mergedRegistry: regs.visibleMerged,
    })
    const existingEntry = regs.visibleMerged[cleanName]
    const removedNums = [resolveStoredProjectNumber(existingEntry), projectRef.project_number]
    const nextVisibleDisk = omitRegistryEntries(regs.visibleDiskRegistry, [cleanName], removedNums)
    nextVisibleDisk[cleanName] = projectRef
    const nextDiskRegistry = regs.isNetwork
        ? { ...nextVisibleDisk, ...regs.hiddenDiskRegistry }
        : nextVisibleDisk
    regs.diskConfig['projectRegistry'] = nextDiskRegistry
    const nextVisibleLive = omitRegistryEntries(regs.visibleLiveRegistry, [cleanName], removedNums)
    nextVisibleLive[cleanName] = projectRef
    saveConfig(
        regs.diskConfig,
        context,
        keyChange,
        mergeLiveAndDiskRegistry(nextVisibleLive, nextVisibleDisk)
    )

    const responseProject =
        shouldRedactNetworkProjectPaths(context.config?.runtime) && projectRef.path !== ''
            ? { ...projectRef, path: '<registered>' }
            : projectRef
    return {
        success: true,
        message: `Project '${cleanName}' registered successfully.`,
        project: { name: cleanName, ...responseProject },
    }
}

function resolveStoredProjectNumber(entry: ProjectRegistryEntry | undefined): number | undefined {
    if (entry === undefined) return undefined
    if (
        typeof entry.project_number === 'number' &&
        Number.isSafeInteger(entry.project_number) &&
        entry.project_number > 0
    ) {
        return entry.project_number
    }
    const rawId: unknown = Reflect.get(entry, 'id')
    if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0) {
        return rawId
    }
    return undefined
}

function buildUpdatedProjectEntry(
    existing: ProjectRegistryEntry | undefined,
    absolutePath: string | undefined,
    coercedUpdateNum: number | undefined,
    profileCheck: { profile?: string[]; clear?: boolean },
    matchersCheck: { matchers?: Record<string, string[]>; clear?: boolean }
): ProjectRegistryEntry {
    const baseEntry = (existing ?? { path: '' }) as ProjectRegistryEntry & { id?: number }
    const {
        audit_profile: existingProfile,
        audit_matchers: existingMatchers,
        ...rawBase
    } = baseEntry
    // Omit legacy `id` without `delete` (no V8 dictionary-mode transition) so renumbering never leaves a contradictory alias beside `project_number`.
    const baseWithoutMatchers: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(rawBase)) {
        if (key !== 'id' && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
            baseWithoutMatchers[key] = value
        }
    }
    const effectiveNum = coercedUpdateNum ?? resolveStoredProjectNumber(existing)
    return {
        ...baseWithoutMatchers,
        path: absolutePath ?? baseEntry.path,
        ...(effectiveNum !== undefined ? { project_number: effectiveNum } : {}),
        ...(profileCheck.clear === true
            ? {}
            : profileCheck.profile !== undefined
              ? { audit_profile: profileCheck.profile }
              : existingProfile !== undefined
                ? { audit_profile: existingProfile }
                : {}),
        ...(matchersCheck.clear === true
            ? {}
            : matchersCheck.matchers !== undefined
              ? { audit_matchers: matchersCheck.matchers }
              : existingMatchers !== undefined
                ? { audit_matchers: existingMatchers }
                : {}),
    }
}

function persistUpdatedProject(
    regs: MutatingProjectRegistries,
    targetName: string,
    resolvedName: string,
    previousProjNum: number | undefined,
    coercedUpdateNum: number | undefined,
    project: ProjectRegistryEntry,
    context: ToolContext
): void {
    const removedKeys = [resolvedName, targetName]
    const removedNums = [previousProjNum, coercedUpdateNum]
    const nextVisibleDisk = omitRegistryEntries(regs.visibleDiskRegistry, removedKeys, removedNums)
    nextVisibleDisk[targetName] = project
    regs.diskConfig['projectRegistry'] = regs.isNetwork
        ? { ...nextVisibleDisk, ...regs.hiddenDiskRegistry }
        : nextVisibleDisk

    const nextVisibleLive = omitRegistryEntries(regs.visibleLiveRegistry, removedKeys, removedNums)
    nextVisibleLive[targetName] = project
    const keyChange: RegistryKeyChange | undefined =
        targetName !== resolvedName || coercedUpdateNum !== undefined
            ? {
                  from: resolvedName,
                  to: targetName,
                  ...(typeof previousProjNum === 'number'
                      ? { previousProjectNumber: previousProjNum }
                      : {}),
                  ...(coercedUpdateNum !== undefined ? { projectNumber: coercedUpdateNum } : {}),
              }
            : undefined

    saveConfig(regs.diskConfig, context, keyChange, mergeLiveAndDiskRegistry(nextVisibleLive, nextVisibleDisk))
}

function handleUpdateProject(
    params: unknown,
    context: ToolContext,
    allowedRoots?: string[]
): Record<string, unknown> {
    const badMatcherErr = rejectForbiddenRawAuditMatcherKey(params)
    if (badMatcherErr !== undefined) return badMatcherErr
    const parsed = UpdateProjectSchemaMcp.parse(params)
    const profileCheck = validateOptionalAuditProfile(parsed.audit_profile)
    if (profileCheck.error !== undefined) return profileCheck.error
    const matchersCheck = validateOptionalAuditMatchers(parsed.audit_matchers)
    if (matchersCheck.error !== undefined) return matchersCheck.error
    const regs = resolveMutatingProjectRegistries(context)
    const effectiveRoots = resolveEffectiveProjectToolRoots(context, allowedRoots)
    const validation = validateUpdateProjectInputs(
        parsed,
        regs.visibleMerged,
        effectiveRoots,
        regs.visibleMerged
    )
    if (
        validation.error !== undefined ||
        validation.targetName === undefined ||
        validation.resolvedName === undefined
    ) {
        return validation.error ?? projectValidationError('Invalid update project input')
    }

    const { targetName, resolvedName, coercedUpdateNum } = validation
    const hiddenErr =
        checkManagerHiddenNetworkConflict(context.config?.runtime?.configManager, targetName, coercedUpdateNum, regs.isNetwork) ??
        checkHiddenNetworkConflict(targetName, coercedUpdateNum, regs.hiddenMerged, regs.isNetwork) ??
        checkHiddenNetworkConflict(targetName, coercedUpdateNum, regs.hiddenDiskRegistry, regs.isNetwork)
    if (hiddenErr !== undefined) return hiddenErr

    const existingForUpdate = regs.visibleMerged[resolvedName]
    const previousProjNum = resolveStoredProjectNumber(existingForUpdate)
    const project = buildUpdatedProjectEntry(
        regs.visibleMerged[resolvedName],
        parsed.absolute_path,
        coercedUpdateNum,
        profileCheck,
        matchersCheck
    )
    persistUpdatedProject(regs, targetName, resolvedName, previousProjNum, coercedUpdateNum, project, context)
    const responseProject =
        shouldRedactNetworkProjectPaths(context.config?.runtime) && project.path !== ''
            ? { ...project, path: '<registered>' }
            : project
    return {
        success: true,
        message: `Project '${targetName}' updated.`,
        project: { name: targetName, ...responseProject },
    }
}

function handleDeleteProject(params: unknown, context: ToolContext): Record<string, unknown> {
    const parsed = DeleteProjectSchemaMcp.parse(params)
    const cleanName = parsed.name.trim()
    if (isForbiddenProjectKey(parsed.name)) {
        return projectInvalidNameError(parsed.name)
    }
    const regs = resolveMutatingProjectRegistries(context)

    const resolvedName = Object.hasOwn(regs.visibleMerged, cleanName)
        ? cleanName
        : findCanonicalRegistryKey(cleanName, regs.visibleMerged)
    if (resolvedName === undefined || !regs.visibleMerged[resolvedName]) {
        return projectNotFoundError(parsed.name)
    }

    const existingForDelete = regs.visibleMerged[resolvedName]
    const previousProjNum = resolveStoredProjectNumber(existingForDelete)
    const nextVisibleDisk = omitRegistryEntries(
        regs.visibleDiskRegistry,
        [resolvedName],
        [previousProjNum]
    )
    regs.diskConfig['projectRegistry'] = regs.isNetwork
        ? { ...nextVisibleDisk, ...regs.hiddenDiskRegistry }
        : nextVisibleDisk
    const nextVisibleLive = omitRegistryEntries(
        regs.visibleLiveRegistry,
        [resolvedName],
        [previousProjNum]
    )
    saveConfig(
        regs.diskConfig,
        context,
        {
            from: resolvedName,
            ...(typeof previousProjNum === 'number'
                ? { previousProjectNumber: previousProjNum }
                : {}),
        },
        mergeLiveAndDiskRegistry(nextVisibleLive, nextVisibleDisk)
    )
    return { success: true, message: `Project '${resolvedName}' deleted.` }
}

export function getProjectTools(context: ToolContext): ToolDefinition[] {
    return [
        {
            name: 'register_project',
            title: 'Register Project',
            description: 'Register a new project in the global registry. This is required before the agent can switch context to this repository.',
            group: 'admin',
            inputSchema: RegisterProjectSchemaMcp,
            outputSchema: ProjectOutputSchema,
            annotations: ADMIN_IDEMPOTENT,
            handler: (params: unknown) => {
                try {
                    return Promise.resolve(handleRegisterProject(params, context))
                } catch (err) {
                    return Promise.resolve(formatHandlerError(err))
                }
            }
        },
        {
            name: 'update_project',
            title: 'Update Project',
            description: 'Update the details (path, number, or name) of an existing project in the registry.',
            group: 'admin',
            inputSchema: UpdateProjectSchemaMcp,
            outputSchema: ProjectOutputSchema,
            annotations: ADMIN_WRITE,
            handler: (params: unknown) => {
                try {
                    return Promise.resolve(handleUpdateProject(params, context))
                } catch (err) {
                    return Promise.resolve(formatHandlerError(err))
                }
            }
        },
        {
            name: 'delete_project',
            title: 'Delete Project',
            description:
                'Remove a project from the global registry. Returns success: false when the project is already absent.',
            group: 'admin',
            inputSchema: DeleteProjectSchemaMcp,
            outputSchema: ProjectOutputSchema,
            annotations: ADMIN_DESTRUCTIVE,
            handler: (params: unknown) => {
                try {
                    return Promise.resolve(handleDeleteProject(params, context))
                } catch (err) {
                    return Promise.resolve(formatHandlerError(err))
                }
            }
        },
        ...getProjectReadTools(context, { loadConfig: () => loadConfig(context), coerceRegistryProjectNumber }),
    ]
}
