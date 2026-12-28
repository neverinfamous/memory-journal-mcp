/**
 * [INTENT] Public type/parser facade and pure compatibility helpers for `ConfigManager`.
 * Delegates state construction and reload semantics to the pure 3-layer engine.
 */

import { DEFAULT_BRIEFING_CONFIG, type BriefingConfig } from '../handlers/resources/briefing-config.js'
import { logger } from './logger.js'
import {
    BRIEFING_CONFIG_KEY_MAP,
    buildDefaultBriefingBaseline,
    createInitialConfigState,
    parseBriefingConfigValue,
    parseFileDefaultProjectNumber,
    parseStructuralDiskRegistry,
    readBriefingConfigEntry,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
    sanitizeValidWorkspaceString,
    type BriefingBaselineMap,
    type BriefingConfigurableKey,
    type BriefingValueKind,
    type ConfigCliEnvBaseline,
    type DynamicConfig,
    type MutatedConfigFields,
    type UpdateConfigOptions,
} from './config-manager-layers.js'
import { deriveEffectiveConfig } from './config-manager-deriver.js'
import { reduceFileReload } from './config-manager-reducer.js'

export {
    BRIEFING_CONFIG_KEY_MAP,
    buildDefaultBriefingBaseline,
    parseBriefingConfigValue,
    parseFileDefaultProjectNumber,
    parseStructuralDiskRegistry,
    readBriefingConfigEntry,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
    sanitizeValidWorkspaceString,
    type BriefingBaselineMap,
    type BriefingConfigurableKey,
    type BriefingValueKind,
    type ConfigCliEnvBaseline,
    type DynamicConfig,
    type MutatedConfigFields,
    type UpdateConfigOptions,
}

export interface ReloadedCodemodeResult {
    nextCodemodeFromFile: boolean
    nextLastFileCodemode?: boolean | undefined
    nextCodemode?: boolean | undefined
    hasUpdate: boolean
}

export interface ReloadedToolFilterResult {
    nextToolFilterFromFile: boolean
    nextRawToolFilter?: string | undefined
    nextLastFileToolFilter: string | undefined
    hasUpdate: boolean
}

export interface ReloadedBriefingScopeResult {
    changed: boolean
    scopeAccepted: boolean
    defaultWorkspaceIdFromFile: boolean
    defaultProjectNumberFromFile: boolean
    nextLastFileDefaultWorkspaceId: string | undefined
    nextLastFileDefaultProjectNumber: number | undefined
    nextLastFileProjectRegistryJson: string | undefined
    nextProjectRegistryFromFile: boolean
}

/** Seed omitted startup briefing scope fields from `initialFile` via the pure 3-layer selector. */
export function seedInitialBriefingScopeFromFile(
    initialConfig: DynamicConfig,
    initialFile: Record<string, unknown> | null,
    cliEnvBaseline?: ConfigCliEnvBaseline
): DynamicConfig {
    const state = createInitialConfigState(initialConfig, initialFile, cliEnvBaseline)
    return deriveEffectiveConfig(state).dynamicConfig
}

/** Pure compatibility helper for `codemodeInternalFullAccess` reload semantics. */
export function resolveReloadedCodemode(
    parsed: Record<string, unknown>,
    currentCodemode: boolean | undefined,
    initialCodemodeFullAccess: boolean,
    codemodeBaseline: boolean | undefined,
    codemodeFromFile = true,
    lastFileCodemode?: boolean
): ReloadedCodemodeResult {
    const rawVal = parsed['codemodeInternalFullAccess']
    if (Object.hasOwn(parsed, 'codemodeInternalFullAccess') && rawVal !== null && rawVal !== undefined) {
        const requested = typeof rawVal === 'boolean' ? rawVal : undefined
        if (requested === undefined) {
            logger.warning('Ignoring invalid codemodeInternalFullAccess in reloaded config file', {
                module: 'ConfigManager',
            })
            return {
                nextCodemodeFromFile: codemodeFromFile,
                nextLastFileCodemode: lastFileCodemode,
                hasUpdate: false,
            }
        }
        if (lastFileCodemode !== undefined && requested === lastFileCodemode) {
            return {
                nextCodemodeFromFile: codemodeFromFile,
                nextLastFileCodemode: requested,
                hasUpdate: false,
            }
        }
        const allowed = (!requested || initialCodemodeFullAccess) && requested !== currentCodemode
        return {
            nextCodemodeFromFile: true,
            nextLastFileCodemode: requested,
            hasUpdate: allowed,
            ...(allowed ? { nextCodemode: requested } : {}),
        }
    }
    const revert = codemodeFromFile && currentCodemode !== codemodeBaseline
    return {
        nextCodemodeFromFile: false,
        nextLastFileCodemode: undefined,
        hasUpdate: revert,
        ...(revert ? { nextCodemode: codemodeBaseline } : {}),
    }
}

/** Pure compatibility helper for `toolFilter` reload semantics. */
export function resolveReloadedToolFilter(
    parsed: Record<string, unknown>,
    currentRawToolFilter: string | undefined,
    cliEnvRawToolFilter: string | undefined,
    toolFilterFromFile: boolean,
    lastFileToolFilter?: string,
    hasLastFileTracking = false
): ReloadedToolFilterResult {
    if (Object.hasOwn(parsed, 'toolFilter') && parsed['toolFilter'] !== null && parsed['toolFilter'] !== undefined) {
        const rawFilter = parsed['toolFilter']
        const fileFilter = typeof rawFilter === 'string' && rawFilter.trim() !== '' ? rawFilter : undefined
        if (fileFilter !== undefined) {
            if (hasLastFileTracking && fileFilter === lastFileToolFilter) {
                return {
                    nextToolFilterFromFile: toolFilterFromFile,
                    nextLastFileToolFilter: fileFilter,
                    hasUpdate: false,
                }
            }
            return {
                nextToolFilterFromFile: true,
                nextLastFileToolFilter: fileFilter,
                hasUpdate: fileFilter !== currentRawToolFilter,
                ...(fileFilter !== currentRawToolFilter ? { nextRawToolFilter: fileFilter } : {}),
            }
        }
        logger.warning('Ignoring invalid toolFilter in reloaded config file', { module: 'ConfigManager' })
        return {
            nextToolFilterFromFile: toolFilterFromFile,
            nextLastFileToolFilter: lastFileToolFilter,
            hasUpdate: false,
        }
    }
    if (toolFilterFromFile) {
        return {
            nextToolFilterFromFile: false,
            nextRawToolFilter: cliEnvRawToolFilter,
            nextLastFileToolFilter: undefined,
            hasUpdate: currentRawToolFilter !== cliEnvRawToolFilter,
        }
    }
    return {
        nextToolFilterFromFile: toolFilterFromFile,
        nextLastFileToolFilter: undefined,
        hasUpdate: false,
    }
}

/** Compatibility adapter delegating `applyReloadedBriefingScope` to `reduceFileReload`. */
export function applyReloadedBriefingScope(
    parsed: Record<string, unknown>,
    bc: BriefingConfig,
    cliEnvBaseline: ConfigCliEnvBaseline
): ReloadedBriefingScopeResult {
    const syntheticInitialFile: Record<string, unknown> = {
        ...(bc.defaultWorkspaceId !== undefined ? { defaultWorkspaceId: bc.defaultWorkspaceId } : {}),
        ...(bc.defaultProjectNumber !== undefined ? { defaultProjectNumber: bc.defaultProjectNumber } : {}),
        ...(bc.projectRegistry !== undefined ? { projectRegistry: bc.projectRegistry } : {}),
    }
    const state = createInitialConfigState(
        { rawToolFilter: undefined, toolFilterConfig: null, briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, ...bc } },
        syntheticInitialFile,
        cliEnvBaseline
    )
    const reloaded = reduceFileReload(state, parsed)
    const nextBc = deriveEffectiveConfig(reloaded.nextState).dynamicConfig.briefingConfig
    bc.projectRegistry = nextBc.projectRegistry
    bc.defaultWorkspaceId = nextBc.defaultWorkspaceId
    bc.defaultProjectNumber = nextBc.defaultProjectNumber
    return {
        changed: reloaded.changed,
        scopeAccepted: reloaded.scopeAccepted,
        defaultWorkspaceIdFromFile: reloaded.nextState.active.scope.ws.kind === 'disk',
        defaultProjectNumberFromFile: reloaded.nextState.active.scope.proj.kind === 'disk',
        nextLastFileDefaultWorkspaceId: reloaded.nextState.disk.rawScope.workspaceId,
        nextLastFileDefaultProjectNumber: reloaded.nextState.disk.rawScope.projectNumber,
        nextLastFileProjectRegistryJson:
            reloaded.nextState.disk.unfilteredProjectRegistry !== undefined
                ? JSON.stringify(reloaded.nextState.disk.unfilteredProjectRegistry)
                : undefined,
        nextProjectRegistryFromFile: reloaded.nextState.disk.unfilteredProjectRegistry !== undefined,
    }
}
