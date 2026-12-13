import type { ToolDefinition, ToolContext, ProjectRegistryEntry } from '../../../types/index.js'
import { ConfigManager } from '../../../utils/config-manager.js'
import { formatHandlerError } from '../../../utils/error-helpers.js'
import {
    RegisterProjectSchemaMcp,
    UpdateProjectSchemaMcp,
    DeleteProjectSchemaMcp,
    ProjectOutputSchema,
} from './schemas.js'
import {
    applyDefaultsChange,
    getProjectReadTools,
    projectConflictError,
    projectInvalidNameError,
    projectInvalidPathError,
    projectNotFoundError,
    projectValidationError,
    readLiveProjectRegistry,
    readRegistryObject,
    syncManagerRegistry,
    validateOptionalAuditProfile,
    type RegistryKeyChange,
    type RegistryMap,
} from './project-read-tools.js'
import {
    findCaseInsensitiveKeyConflict,
    findProjectNumberConflict,
    isForbiddenProjectKey,
    isValidProjectPath,
} from '../../../utils/project-registry-guards.js'
import { findCanonicalRegistryKey } from '../../../utils/workspace-resolver.js'
import {
    readProjectRegistryFile,
    resolveRegistryConfigPath,
    writeProjectRegistryFile,
} from '../../../utils/registry-config-file.js'
import { clearBriefingAssuranceCache } from '../../resources/core/briefing/audit-section.js'
import {
    assertValidProjectedScope,
    coerceRegistryProjectNumber,
    filterValidDiskRegistry,
    invalidProjectNumber,
    invalidProjectPathSuggestion,
    mergeLiveAndDiskRegistry,
    omitRegistryEntries,
    syncActiveSessionAfterRegistryChange,
    validateUpdateProjectInputs,
} from './project-registry-merge.js'

function getRegistryConfigPath(context?: ToolContext): string {
    const configManager = context?.config?.runtime?.configManager
    const fromManager =
        configManager instanceof ConfigManager ? configManager.getConfigFilePath() : undefined
    return resolveRegistryConfigPath(fromManager)
}

function loadConfig(context?: ToolContext): Record<string, unknown> {
    return readProjectRegistryFile(getRegistryConfigPath(context)).config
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
    if (change !== undefined) {
        applyDefaultsChange(diskConfig, change)
    }
    const inMemoryAllowedRoots =
        context?.config?.runtime?.networkTransport === true
            ? (context.config.allowedIoRoots ?? [])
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
    writeProjectRegistryFile(getRegistryConfigPath(context), diskConfig)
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
        diskConfig['projectRegistry'],
        diskConfig
    )
}

function buildRegisteredProjectMutation(params: {
    cleanName: string
    absolutePath: string
    coercedNum: number | undefined
    auditProfile: string[] | undefined
    diskRegistry: RegistryMap
    mergedRegistry: RegistryMap
}): { projectRef: ProjectRegistryEntry; keyChange: RegistryKeyChange | undefined } {
    const { cleanName, absolutePath, coercedNum, auditProfile, diskRegistry, mergedRegistry } = params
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
    }
    return { projectRef, keyChange }
}

function resolveMutatingProjectRegistries(context: ToolContext): {
    diskConfig: Record<string, unknown>
    diskRegistry: RegistryMap
    liveRegistry: RegistryMap
    visibleMerged: RegistryMap
    fullMerged: RegistryMap
    isNetwork: boolean
} {
    const diskConfig = loadConfig(context)
    const rawDiskReg = readRegistryObject(diskConfig['projectRegistry'])
    const diskRegistry: RegistryMap = filterValidDiskRegistry(rawDiskReg) ?? {}
    const isNetwork = context.config?.runtime?.networkTransport === true
    const visibleDiskRegistry: RegistryMap = isNetwork
        ? (filterValidDiskRegistry(rawDiskReg, context.config?.allowedIoRoots ?? []) ?? {})
        : diskRegistry
    const rawLiveRegistry = readLiveProjectRegistry(context)
    const visibleLiveRegistry: RegistryMap = isNetwork
        ? (filterValidDiskRegistry(rawLiveRegistry, context.config?.allowedIoRoots ?? []) ?? {})
        : rawLiveRegistry
    return {
        diskConfig,
        diskRegistry,
        liveRegistry: rawLiveRegistry,
        visibleMerged: mergeLiveAndDiskRegistry(visibleLiveRegistry, visibleDiskRegistry),
        fullMerged: mergeLiveAndDiskRegistry(rawLiveRegistry, diskRegistry),
        isNetwork,
    }
}

function findHiddenNetworkDiskConflict(
    cleanName: string,
    diskRegistry: RegistryMap,
    visibleMerged: RegistryMap,
    isNetwork: boolean
): string | undefined {
    if (!isNetwork) return undefined
    const hiddenKey = Object.hasOwn(diskRegistry, cleanName)
        ? cleanName
        : findCanonicalRegistryKey(cleanName, diskRegistry)
    return hiddenKey !== undefined &&
        !Object.hasOwn(visibleMerged, hiddenKey) &&
        findCanonicalRegistryKey(cleanName, visibleMerged) === undefined
        ? hiddenKey
        : undefined
}

function handleRegisterProject(
    params: unknown,
    context: ToolContext,
    allowedRoots?: string[]
): Record<string, unknown> {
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
    if (!isValidProjectPath(parsed.absolute_path, allowedRoots)) {
        return projectInvalidPathError(parsed.absolute_path, invalidProjectPathSuggestion(allowedRoots))
    }

    const { diskConfig, diskRegistry, liveRegistry, visibleMerged, fullMerged, isNetwork } =
        resolveMutatingProjectRegistries(context)
    const hiddenKey = findHiddenNetworkDiskConflict(cleanName, fullMerged, visibleMerged, isNetwork)
    if (hiddenKey !== undefined) {
        return projectConflictError(`Project '${hiddenKey}' already exists (conflicts with '${cleanName}').`)
    }

    const keyConflict = findCaseInsensitiveKeyConflict(fullMerged, cleanName, cleanName)
    if (keyConflict !== undefined) {
        return projectConflictError(
            `Project '${keyConflict}' already exists (conflicts with '${cleanName}').`
        )
    }

    const coercedNum = coerceRegistryProjectNumber(parsed.project_number)
    if (coercedNum !== undefined) {
        const numConflict = findProjectNumberConflict(fullMerged, coercedNum, [cleanName])
        if (numConflict !== undefined) {
            return projectConflictError(
                `Project number ${String(coercedNum)} is already assigned to project '${numConflict}'.`
            )
        }
    }

    const { projectRef, keyChange } = buildRegisteredProjectMutation({
        cleanName,
        absolutePath: parsed.absolute_path,
        coercedNum,
        auditProfile: profileCheck.profile,
        diskRegistry,
        mergedRegistry: fullMerged,
    })
    const removedNums = [fullMerged[cleanName]?.project_number, projectRef.project_number]
    const nextDiskRegistry = omitRegistryEntries(diskRegistry, [cleanName], removedNums)
    nextDiskRegistry[cleanName] = projectRef
    diskConfig['projectRegistry'] = nextDiskRegistry
    const nextLiveRegistry = omitRegistryEntries(liveRegistry, [cleanName], removedNums)
    nextLiveRegistry[cleanName] = projectRef
    saveConfig(
        diskConfig,
        context,
        keyChange,
        mergeLiveAndDiskRegistry(nextLiveRegistry, nextDiskRegistry)
    )

    return {
        success: true,
        message: `Project '${cleanName}' registered successfully.`,
        project: { name: cleanName, ...projectRef },
    }
}

function handleUpdateProject(
    params: unknown,
    context: ToolContext,
    allowedRoots?: string[]
): Record<string, unknown> {
    const parsed = UpdateProjectSchemaMcp.parse(params)
    const { diskConfig, diskRegistry, liveRegistry, visibleMerged, fullMerged } =
        resolveMutatingProjectRegistries(context)

    const profileCheck = validateOptionalAuditProfile(parsed.audit_profile)
    if (profileCheck.error !== undefined) return profileCheck.error
    const validation = validateUpdateProjectInputs(
        parsed,
        visibleMerged,
        allowedRoots,
        fullMerged
    )
    if (
        validation.error !== undefined ||
        validation.targetName === undefined ||
        validation.resolvedName === undefined
    ) {
        return validation.error ?? projectValidationError('Invalid update project input')
    }

    const { targetName, resolvedName, coercedUpdateNum } = validation
    const previousProjNum = visibleMerged[resolvedName]?.project_number
    const project: ProjectRegistryEntry = {
        ...(visibleMerged[resolvedName] ?? { path: '' }),
        ...(parsed.absolute_path !== undefined ? { path: parsed.absolute_path } : {}),
        ...(coercedUpdateNum !== undefined ? { project_number: coercedUpdateNum } : {}),
        ...(profileCheck.profile !== undefined ? { audit_profile: profileCheck.profile } : {}),
    }

    const removedUpdateKeys = [resolvedName, targetName]
    const removedUpdateNums = [previousProjNum, coercedUpdateNum]
    const nextDiskRegistry = omitRegistryEntries(
        diskRegistry,
        removedUpdateKeys,
        removedUpdateNums
    )
    nextDiskRegistry[targetName] = project
    diskConfig['projectRegistry'] = nextDiskRegistry

    const nextLiveRegistry = omitRegistryEntries(
        liveRegistry,
        removedUpdateKeys,
        removedUpdateNums
    )
    nextLiveRegistry[targetName] = project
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

    saveConfig(
        diskConfig,
        context,
        keyChange,
        mergeLiveAndDiskRegistry(nextLiveRegistry, nextDiskRegistry)
    )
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
    const { diskConfig, diskRegistry, liveRegistry, visibleMerged } =
        resolveMutatingProjectRegistries(context)

    const resolvedName = Object.hasOwn(visibleMerged, cleanName)
        ? cleanName
        : findCanonicalRegistryKey(cleanName, visibleMerged)
    if (resolvedName === undefined || !visibleMerged[resolvedName]) {
        return projectNotFoundError(parsed.name)
    }

    const previousProjNum = visibleMerged[resolvedName]?.project_number
    const nextDiskRegistry = omitRegistryEntries(diskRegistry, [resolvedName], [previousProjNum])
    diskConfig['projectRegistry'] = nextDiskRegistry
    const nextLiveRegistry = omitRegistryEntries(liveRegistry, [resolvedName], [previousProjNum])
    saveConfig(
        diskConfig,
        context,
        {
            from: resolvedName,
            ...(typeof previousProjNum === 'number'
                ? { previousProjectNumber: previousProjNum }
                : {}),
        },
        mergeLiveAndDiskRegistry(nextLiveRegistry, nextDiskRegistry)
    )
    return { success: true, message: `Project '${resolvedName}' deleted.` }
}

export function getProjectTools(context: ToolContext): ToolDefinition[] {
    const allowedRoots = context.config?.allowedIoRoots
    return [
        {
            name: 'register_project',
            title: 'Register Project',
            description: 'Register a new project in the global registry. This is required before the agent can switch context to this repository.',
            group: 'admin',
            inputSchema: RegisterProjectSchemaMcp,
            outputSchema: ProjectOutputSchema,
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            },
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
            annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
            },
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
            annotations: {
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: false,
                openWorldHint: false,
            },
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
