import type { ToolDefinition, ToolContext, ProjectRegistryEntry } from '../../../types/index.js'
import { ConfigManager } from '../../../utils/config-manager.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import {
    RegisterProjectSchemaMcp, UpdateProjectSchemaMcp, DeleteProjectSchemaMcp, ProjectOutputSchema,
    findForbiddenRawAuditMatcherKey,
} from './schemas.js'
import {
    applyDefaultsChange, getProjectReadTools, hasExplicitRegistryConfigFile, projectConflictError,
    projectInvalidNameError, projectInvalidPathError, projectNotFoundError, projectValidationError,
    readLiveProjectRegistry, readRegistryObject, syncManagerRegistry, validateOptionalAuditMatchers,
    validateOptionalAuditProfile, type RegistryKeyChange, type RegistryMap,
} from './project-read-tools.js'
import {
    findCaseInsensitiveKeyConflict, findProjectNumberConflict, isForbiddenProjectKey, isValidProjectPath,
} from '../../../utils/project-registry-guards.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
} from '../../../utils/workspace-resolver.js'
import {
    readProjectRegistryFile, resolveRegistryConfigPath, writeProjectRegistryFile,
} from '../../../utils/registry-config-file.js'
import { clearBriefingAssuranceCache } from '../../resources/core/briefing/audit-section.js'
import { ADMIN_DESTRUCTIVE, ADMIN_IDEMPOTENT, ADMIN_WRITE } from '../../../utils/annotations.js'
import {
    assertValidProjectedScope, checkHiddenNetworkConflict, checkManagerHiddenNetworkConflict,
    coerceRegistryProjectNumber, filterValidDiskRegistry, invalidProjectNumber,
    invalidProjectPathSuggestion, mergeLiveAndDiskRegistry, omitRegistryEntries,
    syncActiveSessionAfterRegistryChange, syncContextScopeFromConfigManager,
    validateUpdateProjectInputs,
} from './project-registry-merge.js'

function getRegistryConfigPath(context?: ToolContext): string | undefined {
    if (isEffectiveNetworkTransport(context?.config?.runtime) && !hasExplicitRegistryConfigFile(context)) {
        return undefined
    }
    const configManager = context?.config?.runtime?.configManager
    const fromManager = configManager instanceof ConfigManager ? configManager.getConfigFilePath() : undefined
    return resolveRegistryConfigPath(fromManager)
}

function loadConfig(context?: ToolContext): Record<string, unknown> {
    if (context?.config?.runtime?.configManager instanceof ConfigManager) {
        context.config.runtime.configManager.flushPendingReload()
    }
    const configPath = getRegistryConfigPath(context)
    return configPath === undefined ? { projectRegistry: {} } : readProjectRegistryFile(configPath).config
}

function resolveEffectiveProjectToolRoots(context: ToolContext, allowedRoots?: string[]): string[] | undefined {
    const merged = allowedRoots ?? context.config?.allowedIoRoots
    return isEffectiveNetworkTransport(context.config?.runtime) ? (merged ?? []) : merged
}

/**
 * [INTENT] Persist ONLY disk registry entries to disk and propagate the merged live+disk
 * registry through in-process config (ToolContext + ConfigManager) without dumping CLI/env baselines.
 */
function saveConfig(
    diskConfig: Record<string, unknown>,
    context?: ToolContext,
    change?: RegistryKeyChange,
    inMemoryRegistry?: RegistryMap
): void {
    const diskDefaultsChanged = change !== undefined ? applyDefaultsChange(diskConfig, change) : false
    const inMemoryAllowedRoots = isEffectiveNetworkTransport(context?.config?.runtime)
        ? (context?.config?.allowedIoRoots ?? [])
        : undefined
    const effectiveRegistry =
        inMemoryRegistry !== undefined
            ? filterValidDiskRegistry(inMemoryRegistry, inMemoryAllowedRoots)
            : filterValidDiskRegistry(
                  readRegistryObject(diskConfig['projectRegistry']),
                  inMemoryAllowedRoots
              )
    if (effectiveRegistry !== undefined) {
        assertValidProjectedScope(context, effectiveRegistry, change, diskConfig)
    }
    const configPath = getRegistryConfigPath(context)
    if (configPath !== undefined) {
        writeProjectRegistryFile(configPath, diskConfig)
    }
    clearBriefingAssuranceCache()
    if (context?.config === undefined || effectiveRegistry === undefined) return
    context.config.projectRegistry = effectiveRegistry
    applyDefaultsChange(context.config, change)
    if (context.config.briefingConfig !== undefined) {
        context.config.briefingConfig.projectRegistry = effectiveRegistry
        applyDefaultsChange(context.config.briefingConfig, change)
    }
    const runtime = context.config.runtime
    syncActiveSessionAfterRegistryChange(runtime, change)
    syncManagerRegistry(
        runtime?.configManager,
        effectiveRegistry,
        change,
        diskConfig,
        diskDefaultsChanged
    )
    syncContextScopeFromConfigManager(context.config, runtime?.configManager)
}

function buildRegisteredProjectMutation(params: {
    cleanName: string
    absolutePath: string
    coercedNum: number | undefined
    auditProfile: string[] | undefined
    auditMatchers: Record<string, string[]> | undefined
    diskRegistry: RegistryMap
    mergedRegistry: RegistryMap
}): { projectRef: ProjectRegistryEntry; keyChange: RegistryKeyChange | undefined } {
    const { cleanName, absolutePath, coercedNum, auditProfile, auditMatchers, diskRegistry, mergedRegistry } = params
    const existing = Object.hasOwn(mergedRegistry, cleanName)
        ? mergedRegistry[cleanName]
        : Object.hasOwn(diskRegistry, cleanName)
          ? diskRegistry[cleanName]
          : undefined
    const previousProjNum = existing?.project_number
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
    const projectRef: ProjectRegistryEntry = {
        ...(existing ?? { path: absolutePath }),
        path: absolutePath,
        ...(coercedNum !== undefined ? { project_number: coercedNum } : {}),
        ...(auditProfile !== undefined ? { audit_profile: auditProfile } : {}),
        ...(auditMatchers !== undefined ? { audit_matchers: auditMatchers } : {}),
    }
    return { projectRef, keyChange }
}

// [BOUNDARY] Network transport partitions out-of-root registry entries into hidden* maps so callers cannot discover or wipe them while keeping collision checks.
function resolveMutatingProjectRegistries(context: ToolContext): {
    diskConfig: Record<string, unknown>
    visibleDiskRegistry: RegistryMap
    hiddenDiskRegistry: RegistryMap
    visibleLiveRegistry: RegistryMap
    hiddenLiveRegistry: RegistryMap
    visibleMerged: RegistryMap
    hiddenMerged: RegistryMap
    isNetwork: boolean
} {
    const diskConfig = loadConfig(context)
    const rawDiskReg = readRegistryObject(diskConfig['projectRegistry'])
    const isNetwork = isEffectiveNetworkTransport(context.config?.runtime)
    const diskRegistry: RegistryMap = filterValidDiskRegistry(rawDiskReg, undefined, isNetwork) ?? {}
    const visibleDiskRegistry: RegistryMap = isNetwork
        ? (filterValidDiskRegistry(diskRegistry, context.config?.allowedIoRoots ?? []) ?? {})
        : diskRegistry
    const hiddenDiskRegistry: RegistryMap =
        isNetwork && rawDiskReg !== undefined
            ? omitRegistryEntries(rawDiskReg, Object.keys(visibleDiskRegistry))
            : {}
    const rawLiveRegistry = readLiveProjectRegistry(context)
    const visibleLiveRegistry: RegistryMap = isNetwork
        ? (filterValidDiskRegistry(rawLiveRegistry, context.config?.allowedIoRoots ?? []) ?? {})
        : rawLiveRegistry
    const hiddenLiveRegistry: RegistryMap = isNetwork
        ? omitRegistryEntries(rawLiveRegistry, Object.keys(visibleLiveRegistry))
        : {}
    return {
        diskConfig,
        visibleDiskRegistry,
        hiddenDiskRegistry,
        visibleLiveRegistry,
        hiddenLiveRegistry,
        visibleMerged: mergeLiveAndDiskRegistry(visibleLiveRegistry, visibleDiskRegistry),
        hiddenMerged: mergeLiveAndDiskRegistry(hiddenLiveRegistry, hiddenDiskRegistry),
        isNetwork,
    }
}

function rejectForbiddenRawAuditMatcherKey(params: unknown): Record<string, unknown> | undefined {
    const badMatcherKey = findForbiddenRawAuditMatcherKey(params)
    if (badMatcherKey === undefined) return undefined
    return projectValidationError(
        `Invalid audit_matchers: forbidden key '${badMatcherKey}'.`,
        'Use lowercase audit_profile slugs matching /^[a-z][a-z0-9-]{1,63}$/.'
    )
}

function checkRegisterProjectConflicts(
    cleanName: string,
    coercedNum: number | undefined,
    regs: ReturnType<typeof resolveMutatingProjectRegistries>,
    context: ToolContext
): Record<string, unknown> | undefined {
    const keyConflict = findCaseInsensitiveKeyConflict(regs.visibleMerged, cleanName, cleanName)
    if (keyConflict !== undefined) {
        return projectConflictError(`Project '${keyConflict}' already exists (conflicts with '${cleanName}').`)
    }
    if (coercedNum !== undefined) {
        const numConflict = findProjectNumberConflict(regs.visibleMerged, coercedNum, [cleanName])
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
            regs.isNetwork
        ) ??
        checkHiddenNetworkConflict(cleanName, coercedNum, regs.hiddenMerged, regs.isNetwork) ??
        checkHiddenNetworkConflict(cleanName, coercedNum, regs.hiddenDiskRegistry, regs.isNetwork)
    )
}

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
    const conflictErr = checkRegisterProjectConflicts(cleanName, coercedNum, regs, context)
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
    const removedNums = [regs.visibleMerged[cleanName]?.project_number, projectRef.project_number]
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

    return {
        success: true,
        message: `Project '${cleanName}' registered successfully.`,
        project: { name: cleanName, ...projectRef },
    }
}

function buildUpdatedProjectEntry(
    existing: ProjectRegistryEntry | undefined,
    absolutePath: string | undefined,
    coercedUpdateNum: number | undefined,
    auditProfile: string[] | undefined,
    matchersCheck: { matchers?: Record<string, string[]>; clear?: boolean }
): ProjectRegistryEntry {
    const baseEntry = existing ?? { path: '' }
    const { audit_matchers: existingMatchers, ...baseWithoutMatchers } = baseEntry
    return {
        ...baseWithoutMatchers,
        ...(absolutePath !== undefined ? { path: absolutePath } : {}),
        ...(coercedUpdateNum !== undefined ? { project_number: coercedUpdateNum } : {}),
        ...(auditProfile !== undefined ? { audit_profile: auditProfile } : {}),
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
    regs: ReturnType<typeof resolveMutatingProjectRegistries>,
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

    const previousProjNum = regs.visibleMerged[resolvedName]?.project_number
    const project = buildUpdatedProjectEntry(
        regs.visibleMerged[resolvedName],
        parsed.absolute_path,
        coercedUpdateNum,
        profileCheck.profile,
        matchersCheck
    )
    persistUpdatedProject(regs, targetName, resolvedName, previousProjNum, coercedUpdateNum, project, context)
    return {
        success: true,
        message: `Project '${targetName}' updated.`,
        project: { name: targetName, ...project },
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

    const previousProjNum = regs.visibleMerged[resolvedName]?.project_number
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
    const allowedRoots = resolveEffectiveProjectToolRoots(context)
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
                    return Promise.resolve(handleRegisterProject(params, context, allowedRoots))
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
                    return Promise.resolve(handleUpdateProject(params, context, allowedRoots))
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
