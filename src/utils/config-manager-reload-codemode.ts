/**
 * [INTENT] Provenance-aware hot-reload resolution for `codemodeInternalFullAccess` and `toolFilter`.
 */

import { BRIEFING_CONFIG_KEY_MAP } from './config-manager-baselines.js'
import type {
    BriefingConfigurableKey,
    DynamicConfig,
    UpdateConfigOptions,
} from './config-manager-helpers.js'
import { logger } from './logger.js'

export interface ConfigProvenanceState {
    toolFilterFromFile: boolean
    codemodeFromFile: boolean
    defaultWorkspaceIdFromFile: boolean
    defaultProjectNumberFromFile: boolean
    briefingKeysFromFile: Set<BriefingConfigurableKey>
}

export function applyMutatedProvenance(
    provenance: ConfigProvenanceState,
    prevConfig: DynamicConfig,
    newConfig: Partial<DynamicConfig>,
    nextConfig: DynamicConfig,
    options?: UpdateConfigOptions
): void {
    const mutated = options?.mutatedFields
    if (mutated !== undefined) {
        if (mutated.rawToolFilter === true) provenance.toolFilterFromFile = true
        if (mutated.codemodeInternalFullAccess === true) provenance.codemodeFromFile = true
        if (mutated.defaultWorkspaceId === true) provenance.defaultWorkspaceIdFromFile = true
        else if (mutated.defaultWorkspaceId === false) provenance.defaultWorkspaceIdFromFile = false
        if (mutated.defaultProjectNumber === true) provenance.defaultProjectNumberFromFile = true
        else if (mutated.defaultProjectNumber === false) provenance.defaultProjectNumberFromFile = false
        for (const key of mutated.briefingKeys ?? []) {
            provenance.briefingKeysFromFile.add(key)
        }
        return
    }
    if ('rawToolFilter' in newConfig) {
        provenance.toolFilterFromFile = true
    }
    if (
        'codemodeInternalFullAccess' in newConfig &&
        nextConfig.codemodeInternalFullAccess !== prevConfig.codemodeInternalFullAccess
    ) {
        provenance.codemodeFromFile = true
    }
    if ('briefingConfig' in newConfig) {
        for (const { target } of Object.values(BRIEFING_CONFIG_KEY_MAP)) {
            if (nextConfig.briefingConfig[target] !== prevConfig.briefingConfig[target]) {
                provenance.briefingKeysFromFile.add(target)
            }
        }
        if (
            nextConfig.briefingConfig.defaultWorkspaceId !==
            prevConfig.briefingConfig.defaultWorkspaceId
        ) {
            provenance.defaultWorkspaceIdFromFile = true
        }
        if (
            nextConfig.briefingConfig.defaultProjectNumber !==
            prevConfig.briefingConfig.defaultProjectNumber
        ) {
            provenance.defaultProjectNumberFromFile = true
        }
    }
}

export interface ReloadedCodemodeResult {
    nextCodemodeFromFile: boolean
    nextLastFileCodemode?: boolean | undefined
    nextCodemode?: boolean | undefined
    hasUpdate: boolean
}

export function resolveReloadedCodemode(
    parsed: Record<string, unknown>,
    currentCodemode: boolean | undefined,
    initialCodemodeFullAccess: boolean,
    codemodeBaseline: boolean | undefined,
    codemodeFromFile = true,
    lastFileCodemode?: boolean
): ReloadedCodemodeResult {
    const rawVal = parsed['codemodeInternalFullAccess']
    if ('codemodeInternalFullAccess' in parsed && rawVal !== null && rawVal !== undefined) {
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
        // [INVARIANT] Ignore unchanged file entries so unrelated config edits never overwrite in-memory updates.
        if (lastFileCodemode !== undefined && requested === lastFileCodemode) {
            return {
                nextCodemodeFromFile: codemodeFromFile,
                nextLastFileCodemode: requested,
                hasUpdate: false,
            }
        }
        // [INVARIANT] Hot-reload may downgrade `codemodeInternalFullAccess` to false (or restore
        // startup `true`), never escalate runtime access from false -> true.
        const allowed =
            (!requested || (requested && initialCodemodeFullAccess)) &&
            requested !== currentCodemode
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

export interface ReloadedToolFilterResult {
    nextToolFilterFromFile: boolean
    nextRawToolFilter?: string | undefined
    nextLastFileToolFilter: string | undefined
    hasUpdate: boolean
}

export function resolveReloadedToolFilter(
    parsed: Record<string, unknown>,
    currentRawToolFilter: string | undefined,
    cliEnvRawToolFilter: string | undefined,
    toolFilterFromFile: boolean,
    lastFileToolFilter?: string,
    hasLastFileTracking = false
): ReloadedToolFilterResult {
    if ('toolFilter' in parsed && parsed['toolFilter'] !== null && parsed['toolFilter'] !== undefined) {
        const rawFilter = parsed['toolFilter']
        const fileFilter =
            typeof rawFilter === 'string' && rawFilter.trim() !== '' ? rawFilter : undefined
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
        logger.warning('Ignoring invalid toolFilter in reloaded config file', {
            module: 'ConfigManager',
        })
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
