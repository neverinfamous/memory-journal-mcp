import { validateProjectRegistryObject } from '../cli/server-options-parsers.js'
import type { BriefingConfig } from '../handlers/resources/shared.js'
import { logger } from './logger.js'
import { isForbiddenProjectKey } from './project-registry-guards.js'
import { activeProjectRegistry, pairStoredScope } from './write-scope.js'
import {
    BRIEFING_CONFIG_KEY_MAP,
    type BriefingConfigurableKey,
    type ConfigCliEnvBaseline,
    type DynamicConfig,
    type UpdateConfigOptions,
} from './config-manager-helpers.js'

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
        if (mutated.defaultProjectNumber === true) provenance.defaultProjectNumberFromFile = true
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

function parseReloadedProjectRegistry(
    parsed: Record<string, unknown>,
    bc: BriefingConfig,
    cliEnvBaseline: ConfigCliEnvBaseline
): { nextRegistry: BriefingConfig['projectRegistry'] | undefined; changed: boolean } {
    if (
        'projectRegistry' in parsed &&
        parsed['projectRegistry'] !== undefined &&
        parsed['projectRegistry'] !== null
    ) {
        try {
            const validated = validateProjectRegistryObject(parsed['projectRegistry'])
            if (
                validated !== undefined &&
                JSON.stringify(bc.projectRegistry) !== JSON.stringify(validated)
            ) {
                bc.projectRegistry = validated
                return { nextRegistry: validated, changed: true }
            }
        } catch (err: unknown) {
            logger.warning('Ignoring invalid projectRegistry in reloaded config file', {
                module: 'ConfigManager',
                error: err instanceof Error ? err.message : String(err),
            })
        }
        return { nextRegistry: bc.projectRegistry, changed: false }
    }
    if (JSON.stringify(bc.projectRegistry) !== JSON.stringify(cliEnvBaseline.projectRegistry)) {
        bc.projectRegistry = cliEnvBaseline.projectRegistry
        return { nextRegistry: bc.projectRegistry, changed: true }
    }
    return { nextRegistry: bc.projectRegistry, changed: false }
}

export interface ReloadedBriefingScopeResult {
    changed: boolean
    scopeAccepted: boolean
    defaultWorkspaceIdFromFile: boolean
    defaultProjectNumberFromFile: boolean
}

function extractFileScopeInputs(parsed: Record<string, unknown>): {
    rawProjNum: unknown
    hasFileProjNum: boolean
    trimmedWs: string
    hasFileWsId: boolean
} {
    const rawProjNum = parsed['defaultProjectNumber']
    const hasFileProjNum =
        'defaultProjectNumber' in parsed &&
        typeof rawProjNum === 'number' &&
        Number.isSafeInteger(rawProjNum) &&
        rawProjNum > 0
    if (
        'defaultProjectNumber' in parsed &&
        rawProjNum !== undefined &&
        rawProjNum !== null &&
        !hasFileProjNum
    ) {
        logger.warning('Ignoring invalid defaultProjectNumber in reloaded config file', {
            module: 'ConfigManager',
        })
    }

    const rawWsId = parsed['defaultWorkspaceId']
    const trimmedWs = typeof rawWsId === 'string' ? rawWsId.trim() : ''
    let hasFileWsId = false
    if ('defaultWorkspaceId' in parsed && rawWsId !== undefined && rawWsId !== null) {
        if (trimmedWs === '*') {
            logger.warning("Ignoring wildcard defaultWorkspaceId '*' in reloaded config file", {
                module: 'ConfigManager',
            })
        } else if (isForbiddenProjectKey(trimmedWs)) {
            logger.warning('Ignoring forbidden defaultWorkspaceId key in reloaded config file', {
                module: 'ConfigManager',
            })
        } else if (trimmedWs !== '') {
            hasFileWsId = true
        }
    }
    return { rawProjNum, hasFileProjNum, trimmedWs, hasFileWsId }
}

/**
 * Reload `defaultWorkspaceId`, `defaultProjectNumber`, and `projectRegistry` without
 * cross-workspace CLI/file bleed, validating against `pairStoredScope`.
 */
export function applyReloadedBriefingScope(
    parsed: Record<string, unknown>,
    bc: BriefingConfig,
    cliEnvBaseline: ConfigCliEnvBaseline
): ReloadedBriefingScopeResult {
    const prevRegistry = bc.projectRegistry
    const regOutcome = parseReloadedProjectRegistry(parsed, bc, cliEnvBaseline)
    let changed = regOutcome.changed
    const { rawProjNum, hasFileProjNum, trimmedWs, hasFileWsId } = extractFileScopeInputs(parsed)

    const candidateWs = hasFileWsId
        ? trimmedWs
        : !hasFileProjNum || cliEnvBaseline.defaultProjectNumber === rawProjNum
          ? cliEnvBaseline.defaultWorkspaceId
          : undefined
    const candidateProj =
        hasFileProjNum && typeof rawProjNum === 'number'
            ? rawProjNum
            : !hasFileWsId ||
                cliEnvBaseline.defaultWorkspaceId?.trim().toLowerCase() ===
                    trimmedWs.toLowerCase()
              ? cliEnvBaseline.defaultProjectNumber
              : undefined

    try {
        const paired = pairStoredScope(
            candidateWs,
            candidateProj,
            activeProjectRegistry(regOutcome.nextRegistry)
        )
        const nextWsId = paired.workspaceId
        const nextProjNum =
            typeof paired.projectNumber === 'number' ? paired.projectNumber : undefined
        if (bc.defaultProjectNumber !== nextProjNum) {
            bc.defaultProjectNumber = nextProjNum
            changed = true
        }
        if (bc.defaultWorkspaceId !== nextWsId) {
            bc.defaultWorkspaceId = nextWsId
            changed = true
        }
        return {
            changed,
            scopeAccepted: true,
            defaultWorkspaceIdFromFile: hasFileWsId,
            defaultProjectNumberFromFile: hasFileProjNum,
        }
    } catch (err: unknown) {
        bc.projectRegistry = prevRegistry
        logger.warning('Ignoring conflicting workspace/project scope in reloaded config file', {
            module: 'ConfigManager',
            error: err instanceof Error ? err.message : String(err),
        })
        return {
            changed: false,
            scopeAccepted: false,
            defaultWorkspaceIdFromFile: false,
            defaultProjectNumberFromFile: false,
        }
    }
}

export function resolveReloadedToolFilter(
    parsed: Record<string, unknown>,
    currentRawToolFilter: string | undefined,
    cliEnvRawToolFilter: string | undefined,
    toolFilterFromFile: boolean
): { nextToolFilterFromFile: boolean; nextRawToolFilter?: string | undefined; hasUpdate: boolean } {
    if ('toolFilter' in parsed) {
        const rawFilter = parsed['toolFilter']
        const fileFilter =
            typeof rawFilter === 'string' && rawFilter.trim() !== '' ? rawFilter : undefined
        if (fileFilter !== undefined) {
            return {
                nextToolFilterFromFile: true,
                hasUpdate: fileFilter !== currentRawToolFilter,
                ...(fileFilter !== currentRawToolFilter ? { nextRawToolFilter: fileFilter } : {}),
            }
        }
        if (toolFilterFromFile) {
            return {
                nextToolFilterFromFile: false,
                nextRawToolFilter: cliEnvRawToolFilter,
                hasUpdate: true,
            }
        }
        return { nextToolFilterFromFile: toolFilterFromFile, hasUpdate: false }
    }
    if (toolFilterFromFile) {
        return {
            nextToolFilterFromFile: false,
            nextRawToolFilter: cliEnvRawToolFilter,
            hasUpdate: true,
        }
    }
    return { nextToolFilterFromFile: toolFilterFromFile, hasUpdate: false }
}

export function resolveReloadedCodemode(
    parsed: Record<string, unknown>,
    currentCodemode: boolean | undefined,
    initialCodemodeFullAccess: boolean,
    codemodeBaseline: boolean | undefined
): { nextCodemodeFromFile: boolean; nextCodemode?: boolean | undefined; hasUpdate: boolean } {
    const rawVal = parsed['codemodeInternalFullAccess']
    if ('codemodeInternalFullAccess' in parsed && rawVal !== null && rawVal !== undefined) {
        const requested = typeof rawVal === 'boolean' ? rawVal : undefined
        const nextCodemodeFromFile = requested !== undefined
        // [INVARIANT] Hot-reload may downgrade `codemodeInternalFullAccess` to false (or restore
        // startup `true`), never escalate runtime access from false -> true.
        const allowed =
            (requested === false || (requested === true && initialCodemodeFullAccess)) &&
            requested !== currentCodemode
        return {
            nextCodemodeFromFile,
            hasUpdate: allowed,
            ...(allowed ? { nextCodemode: requested } : {}),
        }
    }
    const revert = currentCodemode !== codemodeBaseline
    return {
        nextCodemodeFromFile: false,
        hasUpdate: revert,
        ...(revert ? { nextCodemode: codemodeBaseline } : {}),
    }
}
