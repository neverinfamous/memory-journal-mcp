import { validateProjectRegistryObject } from '../cli/server-options-parsers.js'
import type { ToolFilterConfig } from '../filtering/tool-filter.js'
import type { BriefingConfig } from '../handlers/resources/shared.js'
import { logger } from './logger.js'
import {
    filterRegistryForNetworkTransport,
    isForbiddenProjectKey,
    mergeLiveAndDiskRegistry,
    stripRemovedNetworkDefaultScope,
} from './project-registry-guards.js'
import { MAX_WORKSPACE_ID_LENGTH, PROJECT_KEY_CONTROL_CHAR_RE } from './workspace-registry-paths.js'
import { activeProjectRegistry, pairStoredScope } from './write-scope.js'
import {
    BRIEFING_CONFIG_KEY_MAP,
    buildInitialBaselines,
    parseBriefingConfigValue,
    parseFileDefaultProjectNumber,
    readBriefingConfigEntry,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
} from './config-manager-baselines.js'
export {
    applyReloadedBriefingScope,
    type ReloadedBriefingScopeResult,
} from './config-manager-reload.js'

export {
    BRIEFING_CONFIG_KEY_MAP,
    buildInitialBaselines,
    parseBriefingConfigValue,
    parseFileDefaultProjectNumber,
    readBriefingConfigEntry,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
}

export interface DynamicConfig {
    rawToolFilter: string | undefined
    toolFilterConfig: ToolFilterConfig | null
    briefingConfig: BriefingConfig
    codemodeInternalFullAccess?: boolean | undefined
}

export interface ConfigCliEnvBaseline {
    rawToolFilter?: string | undefined
    defaultProjectNumber?: number | undefined
    defaultWorkspaceId?: string | undefined
    projectRegistry?: BriefingConfig['projectRegistry'] | undefined
    briefingOverrides?: Partial<Record<BriefingConfigurableKey, number | boolean>> | undefined
    registryAllowedRoots?: readonly string[] | undefined
}

export type BriefingConfigurableKey =
    | 'commitCount'
    | 'entryCount'
    | 'summaryCount'
    | 'includeTeam'
    | 'issueCount'
    | 'prCount'
    | 'prStatusBreakdown'
    | 'milestoneCount'
    | 'workflowCount'
    | 'workflowStatusBreakdown'
    | 'copilotReviews'
    | 'briefingImportanceThreshold'
    | 'graphPivots'
    | 'insights'

export type BriefingValueKind = 'number' | 'boolean' | 'unit'

export type BriefingBaselineMap = Record<BriefingConfigurableKey, number | boolean>

export interface LastFileScopeAndFilterValues {
    toolFilter: string | undefined
    codemodeInternalFullAccess: boolean | undefined
    defaultWorkspaceId: string | undefined
    defaultProjectNumber: number | undefined
    projectRegistryJson: string | undefined
    projectRegistryFromFile: boolean
}

export interface InitialBaselinesResult {
    cliEnvBaseline: ConfigCliEnvBaseline
    toolFilterFromFile: boolean
    codemodeBaseline: boolean | undefined
    initialBriefingBaseline: BriefingBaselineMap
    briefingKeysFromFile: Set<BriefingConfigurableKey>
    lastFileBriefingValues: Map<BriefingConfigurableKey, number | boolean>
    lastFileNonBriefing: LastFileScopeAndFilterValues
    codemodeFromFile: boolean
    defaultWorkspaceIdFromFile: boolean
    defaultProjectNumberFromFile: boolean
}

export interface MutatedConfigFields {
    rawToolFilter?: boolean
    codemodeInternalFullAccess?: boolean
    defaultWorkspaceId?: boolean
    defaultProjectNumber?: boolean
    briefingKeys?: readonly BriefingConfigurableKey[]
}

export interface UpdateConfigOptions {
    mutatedFields?: MutatedConfigFields
    /** Preserve newly applied in-memory scope when disk scope persistence was intentionally skipped on network transport. */
    preserveInMemoryScope?: boolean
    /** Whether `project-tools` itself rewrote on-disk defaults via `applyDefaultsChange`. */
    syncedDiskDefaultsChanged?: boolean
    /**
     * Disk `projectRegistry` object written directly via `writeProjectRegistryFile` (e.g. `register_project`)
     * so `lastFileNonBriefing.projectRegistryJson` tracks the new on-disk state without clobbering CLI/env baselines on self-reload.
     */
    syncedDiskProjectRegistry?: unknown
    /**
     * Full `diskConfig` written directly via `writeProjectRegistryFile` so `lastFileNonBriefing`
     * scope defaults stay aligned with `applyDefaultsChange(diskConfig, change)` on `fs.watch` self-reload.
     */
    syncedDiskConfig?: Record<string, unknown>
}

function seedBriefingProjectRegistryFromFile(
    bc: BriefingConfig,
    initialFile: Record<string, unknown>,
    registryAllowedRoots: readonly string[] | undefined
): { changed: boolean; rawUnfilteredRegistry: BriefingConfig['projectRegistry'] } {
    let changed = false
    let rawUnfilteredRegistry = bc.projectRegistry
    if (registryAllowedRoots !== undefined && bc.projectRegistry !== undefined) {
        const filteredBc = filterRegistryForNetworkTransport(bc.projectRegistry, true, registryAllowedRoots)
        if (JSON.stringify(bc.projectRegistry) !== JSON.stringify(filteredBc)) {
            bc.projectRegistry = filteredBc
            changed = true
        }
    }
    if (
        'projectRegistry' in initialFile &&
        initialFile['projectRegistry'] !== undefined &&
        initialFile['projectRegistry'] !== null
    ) {
        try {
            const rawValidated = validateProjectRegistryObject(initialFile['projectRegistry'])
            if (rawValidated !== undefined) {
                rawUnfilteredRegistry =
                    rawUnfilteredRegistry !== undefined
                        ? mergeLiveAndDiskRegistry(rawUnfilteredRegistry, rawValidated)
                        : rawValidated
            }
            const validated =
                registryAllowedRoots !== undefined
                    ? filterRegistryForNetworkTransport(rawValidated, true, registryAllowedRoots)
                    : rawValidated
            if (validated !== undefined) {
                const nextReg =
                    bc.projectRegistry !== undefined
                        ? mergeLiveAndDiskRegistry(bc.projectRegistry, validated)
                        : validated
                if (JSON.stringify(bc.projectRegistry) !== JSON.stringify(nextReg)) {
                    bc.projectRegistry = nextReg
                    changed = true
                }
            }
        } catch (err: unknown) {
            logger.warning('Ignoring invalid projectRegistry in startup config file', {
                module: 'ConfigManager',
                error: err instanceof Error ? err.message : String(err),
            })
        }
    }
    return { changed, rawUnfilteredRegistry }
}

function applyFileScopeDefaultsToBriefing(
    bc: BriefingConfig,
    fileWs: string | undefined,
    fileProj: number | undefined,
    registry: ReturnType<typeof activeProjectRegistry>,
    cliForcedDefaultSentinel: boolean
): boolean {
    let changed = false
    if (bc.defaultWorkspaceId === undefined && fileWs !== undefined) {
        try {
            const paired = pairStoredScope(fileWs, bc.defaultProjectNumber, registry)
            if (paired.workspaceId !== undefined) bc.defaultWorkspaceId = paired.workspaceId
            if (bc.defaultProjectNumber === undefined && typeof paired.projectNumber === 'number') {
                bc.defaultProjectNumber = paired.projectNumber
            }
            changed = true
        } catch {
            // Leave file defaultWorkspaceId unseeded when it conflicts with CLI project_number.
        }
    }
    if (bc.defaultProjectNumber === undefined && fileProj !== undefined && !cliForcedDefaultSentinel) {
        try {
            const paired = pairStoredScope(bc.defaultWorkspaceId, fileProj, registry)
            if (typeof paired.projectNumber === 'number') {
                bc.defaultProjectNumber = paired.projectNumber
                if (bc.defaultWorkspaceId === undefined && paired.workspaceId !== undefined) {
                    bc.defaultWorkspaceId = paired.workspaceId
                }
                changed = true
            }
        } catch {
            // Leave file defaultProjectNumber unseeded when it conflicts with CLI workspace_id.
        }
    }
    return changed
}

/**
 * Seed omitted scope fields (`defaultWorkspaceId`, `defaultProjectNumber`, `projectRegistry`)
 * on `initialConfig.briefingConfig` from the startup config file when present and compatible.
 */
export function seedInitialBriefingScopeFromFile(
    initialConfig: DynamicConfig,
    initialFile: Record<string, unknown> | null,
    cliEnvBaseline?: ConfigCliEnvBaseline
): DynamicConfig {
    if (initialFile === null) {
        if (cliEnvBaseline?.registryAllowedRoots === undefined || initialConfig.briefingConfig.projectRegistry === undefined) {
            return initialConfig
        }
        const initBc = initialConfig.briefingConfig
        const filteredReg = filterRegistryForNetworkTransport(initBc.projectRegistry, true, cliEnvBaseline.registryAllowedRoots)
        const stripped = stripRemovedNetworkDefaultScope(initBc.projectRegistry, filteredReg, initBc.defaultWorkspaceId, initBc.defaultProjectNumber)
        return {
            ...initialConfig,
            briefingConfig: {
                ...initBc,
                projectRegistry: filteredReg,
                defaultWorkspaceId: stripped.defaultWorkspaceId,
                defaultProjectNumber: stripped.defaultProjectNumber,
            },
        }
    }
    const bc = { ...initialConfig.briefingConfig }
    const isNetwork = cliEnvBaseline?.registryAllowedRoots !== undefined
    const seededReg = seedBriefingProjectRegistryFromFile(bc, initialFile, cliEnvBaseline?.registryAllowedRoots)
    let changed = seededReg.changed
    if (isNetwork) {
        const strippedBc = stripRemovedNetworkDefaultScope(
            seededReg.rawUnfilteredRegistry, bc.projectRegistry, bc.defaultWorkspaceId, bc.defaultProjectNumber
        )
        if (strippedBc.defaultWorkspaceId !== bc.defaultWorkspaceId || strippedBc.defaultProjectNumber !== bc.defaultProjectNumber) {
            bc.defaultWorkspaceId = strippedBc.defaultWorkspaceId
            bc.defaultProjectNumber = strippedBc.defaultProjectNumber
            changed = true
        }
    }
    const rawFileWs = readFileDefaultWorkspaceEntry(initialFile).value
    const rawFileWsTrimmed = typeof rawFileWs === 'string' && !isForbiddenProjectKey(rawFileWs) ? rawFileWs.trim() : undefined
    const rawFileProj = parseFileDefaultProjectNumber(readFileDefaultProjectEntry(initialFile).value)
    const strippedFile = isNetwork
        ? stripRemovedNetworkDefaultScope(seededReg.rawUnfilteredRegistry, bc.projectRegistry, rawFileWsTrimmed, rawFileProj)
        : { defaultWorkspaceId: rawFileWsTrimmed, defaultProjectNumber: rawFileProj }
    const cliForcedDefaultSentinel =
        cliEnvBaseline?.defaultWorkspaceId?.trim().toLowerCase() === 'default' &&
        cliEnvBaseline.defaultProjectNumber === undefined
    if (
        applyFileScopeDefaultsToBriefing(
            bc, strippedFile.defaultWorkspaceId, strippedFile.defaultProjectNumber,
            activeProjectRegistry(bc.projectRegistry, isNetwork), cliForcedDefaultSentinel
        )
    ) {
        changed = true
    }
    return changed ? { ...initialConfig, briefingConfig: bc } : initialConfig
}

export function reloadBriefingConfigKeys(
    parsed: Record<string, unknown>,
    bc: BriefingConfig,
    initialBriefingBaseline: BriefingBaselineMap,
    briefingKeysFromFile?: Set<BriefingConfigurableKey>,
    lastFileBriefingValues?: Map<BriefingConfigurableKey, number | boolean>
): boolean {
    let bcChanged = false
    for (const [key, mapping] of Object.entries(BRIEFING_CONFIG_KEY_MAP)) {
        const match = readBriefingConfigEntry(parsed, key, mapping.aliases)
        if (match === undefined) {
            lastFileBriefingValues?.delete(mapping.target)
            if (briefingKeysFromFile === undefined || briefingKeysFromFile.has(mapping.target)) {
                briefingKeysFromFile?.delete(mapping.target)
                const baselineVal = initialBriefingBaseline[mapping.target]
                if (bc[mapping.target] !== baselineVal) {
                    Object.assign(bc, { [mapping.target]: baselineVal })
                    bcChanged = true
                }
            }
            continue
        }
        const parsedVal = parseBriefingConfigValue(match.value, mapping.kind)
        if (parsedVal === undefined) {
            logger.warning('Ignoring briefing config value with unexpected type or range', {
                module: 'ConfigManager',
                key: match.key,
                expected:
                    mapping.kind === 'number'
                        ? 'integer in [0, 100]'
                        : mapping.kind === 'unit'
                          ? 'number in [0, 1]'
                          : mapping.kind,
            })
            continue
        }
        const typedVal = parsedVal
        const prevFileVal = lastFileBriefingValues?.get(mapping.target)
        lastFileBriefingValues?.set(mapping.target, typedVal)
        // [INVARIANT] Editing an unrelated key in config.json must not clobber a startup CLI/env
        // or in-memory briefing override whose underlying file entry did not change.
        if (prevFileVal !== undefined && prevFileVal === typedVal) {
            continue
        }
        if (bc[mapping.target] !== typedVal) {
            Object.assign(bc, { [mapping.target]: typedVal })
            bcChanged = true
        }
        briefingKeysFromFile?.add(mapping.target)
    }
    return bcChanged
}

function sanitizeExistingNetworkBriefing(
    currentBc: BriefingConfig,
    cliEnvBaseline: ConfigCliEnvBaseline,
    roots: readonly string[]
): { bc: BriefingConfig; changed: boolean } {
    let changed = false
    let bc = currentBc
    if (currentBc.projectRegistry !== undefined) {
        const filteredCur = filterRegistryForNetworkTransport(currentBc.projectRegistry, true, roots)
        const strippedCur = stripRemovedNetworkDefaultScope(
            currentBc.projectRegistry,
            filteredCur,
            currentBc.defaultWorkspaceId,
            currentBc.defaultProjectNumber
        )
        if (
            JSON.stringify(currentBc.projectRegistry) !== JSON.stringify(filteredCur) ||
            currentBc.defaultWorkspaceId !== strippedCur.defaultWorkspaceId ||
            currentBc.defaultProjectNumber !== strippedCur.defaultProjectNumber
        ) {
            bc = {
                ...currentBc,
                projectRegistry: filteredCur,
                defaultWorkspaceId: strippedCur.defaultWorkspaceId,
                defaultProjectNumber: strippedCur.defaultProjectNumber,
            }
            changed = true
        }
    }
    if (cliEnvBaseline.projectRegistry !== undefined) {
        const filteredBase = filterRegistryForNetworkTransport(cliEnvBaseline.projectRegistry, true, roots)
        const strippedBase = stripRemovedNetworkDefaultScope(
            cliEnvBaseline.projectRegistry,
            filteredBase,
            cliEnvBaseline.defaultWorkspaceId,
            cliEnvBaseline.defaultProjectNumber
        )
        cliEnvBaseline.projectRegistry = filteredBase
        cliEnvBaseline.defaultWorkspaceId = strippedBase.defaultWorkspaceId
        cliEnvBaseline.defaultProjectNumber = strippedBase.defaultProjectNumber
    }
    return { bc, changed }
}

export function applySeedMissingScopeDefaults(
    currentBc: BriefingConfig,
    cliEnvBaseline: ConfigCliEnvBaseline,
    defaults: ConfigCliEnvBaseline,
    hasConfigFile = false
): BriefingConfig | undefined {
    if (defaults.registryAllowedRoots !== undefined) {
        cliEnvBaseline.registryAllowedRoots ??= defaults.registryAllowedRoots
    }
    const roots = cliEnvBaseline.registryAllowedRoots
    const existing =
        roots !== undefined
            ? sanitizeExistingNetworkBriefing(currentBc, cliEnvBaseline, roots)
            : { bc: currentBc, changed: false }
    if (hasConfigFile) return existing.changed ? existing.bc : undefined

    const baseBc = existing.bc
    const rawDefWs = defaults.defaultWorkspaceId
    const rawWs = rawDefWs?.trim()
    const validWs =
        rawDefWs !== undefined &&
        rawDefWs.length <= MAX_WORKSPACE_ID_LENGTH &&
        !PROJECT_KEY_CONTROL_CHAR_RE.test(rawDefWs) &&
        rawWs !== undefined &&
        rawWs !== '' &&
        !isForbiddenProjectKey(rawDefWs)
            ? rawWs
            : undefined
    const effectiveRegistry =
        roots !== undefined
            ? filterRegistryForNetworkTransport(defaults.projectRegistry, true, roots)
            : defaults.projectRegistry
    const strippedSeed =
        roots !== undefined
            ? stripRemovedNetworkDefaultScope(
                  defaults.projectRegistry,
                  effectiveRegistry,
                  validWs,
                  defaults.defaultProjectNumber
              )
            : { defaultWorkspaceId: validWs, defaultProjectNumber: defaults.defaultProjectNumber }
    const setProject =
        baseBc.defaultProjectNumber === undefined && strippedSeed.defaultProjectNumber !== undefined
    const setWorkspace =
        baseBc.defaultWorkspaceId === undefined && strippedSeed.defaultWorkspaceId !== undefined
    const setRegistry = baseBc.projectRegistry === undefined && effectiveRegistry !== undefined
    if (!setProject && !setWorkspace && !setRegistry) {
        return existing.changed ? baseBc : undefined
    }

    const bc = { ...baseBc }
    if (setProject) {
        bc.defaultProjectNumber = strippedSeed.defaultProjectNumber
        cliEnvBaseline.defaultProjectNumber ??= strippedSeed.defaultProjectNumber
    }
    if (setWorkspace) {
        bc.defaultWorkspaceId = strippedSeed.defaultWorkspaceId
        cliEnvBaseline.defaultWorkspaceId ??= strippedSeed.defaultWorkspaceId
    }
    if (setRegistry) {
        bc.projectRegistry = effectiveRegistry
        cliEnvBaseline.projectRegistry ??= effectiveRegistry
    }
    return bc
}

export function sanitizeBriefingConfigForUpdate(
    nextBcInput: BriefingConfig,
    cliEnvBaseline: ConfigCliEnvBaseline
): BriefingConfig {
    const roots = cliEnvBaseline.registryAllowedRoots
    const isNetwork = roots !== undefined
    const filteredReg = isNetwork
        ? filterRegistryForNetworkTransport(nextBcInput.projectRegistry, true, roots)
        : nextBcInput.projectRegistry
    const stripped = isNetwork
        ? stripRemovedNetworkDefaultScope(
              nextBcInput.projectRegistry,
              filteredReg,
              nextBcInput.defaultWorkspaceId,
              nextBcInput.defaultProjectNumber
          )
        : {
              defaultWorkspaceId: nextBcInput.defaultWorkspaceId,
              defaultProjectNumber: nextBcInput.defaultProjectNumber,
          }
    const registry = activeProjectRegistry(filteredReg, isNetwork)
    const paired = pairStoredScope(stripped.defaultWorkspaceId, stripped.defaultProjectNumber, registry)
    return {
        ...nextBcInput,
        projectRegistry: filteredReg,
        defaultWorkspaceId: paired.workspaceId,
        defaultProjectNumber: typeof paired.projectNumber === 'number' ? paired.projectNumber : undefined,
    }
}
