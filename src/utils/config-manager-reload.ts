import { validateProjectRegistryObject } from '../cli/server-options-parsers.js'
import type { BriefingConfig } from '../handlers/resources/shared.js'
import { logger } from './logger.js'
import { isForbiddenProjectKey } from './project-registry-guards.js'
import { activeProjectRegistry, pairStoredScope } from './write-scope.js'
import {
    BRIEFING_CONFIG_KEY_MAP,
    parseFileDefaultProjectNumber,
    type BriefingConfigurableKey,
    type ConfigCliEnvBaseline,
    type DynamicConfig,
    type LastFileScopeAndFilterValues,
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
    cliEnvBaseline: ConfigCliEnvBaseline,
    lastFile: LastFileScopeAndFilterValues | undefined
): {
    nextRegistry: BriefingConfig['projectRegistry'] | undefined
    changed: boolean
    nextRegistryJson: string | undefined
    nextRegistryFromFile: boolean
} {
    const prevRegJson = lastFile?.projectRegistryJson
    const prevRegFromFile = lastFile?.projectRegistryFromFile ?? true
    if (
        'projectRegistry' in parsed &&
        parsed['projectRegistry'] !== undefined &&
        parsed['projectRegistry'] !== null
    ) {
        try {
            const validated = validateProjectRegistryObject(parsed['projectRegistry'])
            if (validated === undefined) {
                return {
                    nextRegistry: bc.projectRegistry,
                    changed: false,
                    nextRegistryJson: prevRegJson,
                    nextRegistryFromFile: prevRegFromFile,
                }
            }
            const validatedJson = JSON.stringify(validated)
            if (validatedJson === prevRegJson) {
                return {
                    nextRegistry: bc.projectRegistry,
                    changed: false,
                    nextRegistryJson: validatedJson,
                    nextRegistryFromFile: prevRegFromFile,
                }
            }
            const changed = JSON.stringify(bc.projectRegistry) !== validatedJson
            if (changed) bc.projectRegistry = validated
            return {
                nextRegistry: bc.projectRegistry,
                changed,
                nextRegistryJson: validatedJson,
                nextRegistryFromFile: true,
            }
        } catch (err: unknown) {
            logger.warning('Ignoring invalid projectRegistry in reloaded config file', {
                module: 'ConfigManager',
                error: err instanceof Error ? err.message : String(err),
            })
        }
        return {
            nextRegistry: bc.projectRegistry,
            changed: false,
            nextRegistryJson: prevRegJson,
            nextRegistryFromFile: prevRegFromFile,
        }
    }
    if (prevRegFromFile && JSON.stringify(bc.projectRegistry) !== JSON.stringify(cliEnvBaseline.projectRegistry)) {
        bc.projectRegistry = cliEnvBaseline.projectRegistry
        return {
            nextRegistry: bc.projectRegistry,
            changed: true,
            nextRegistryJson: undefined,
            nextRegistryFromFile: false,
        }
    }
    return {
        nextRegistry: bc.projectRegistry,
        changed: false,
        nextRegistryJson: undefined,
        nextRegistryFromFile: false,
    }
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

function extractFileScopeInputs(parsed: Record<string, unknown>): {
    parsedProjNum: number | undefined
    projState: 'valid' | 'absent' | 'invalid'
    trimmedWs: string
    wsState: 'valid' | 'absent' | 'invalid'
} {
    const rawProjNum = parsed['defaultProjectNumber']
    const parsedProjNum = parseFileDefaultProjectNumber(rawProjNum)
    let projState: 'valid' | 'absent' | 'invalid' = 'absent'
    if ('defaultProjectNumber' in parsed && rawProjNum !== undefined && rawProjNum !== null) {
        if (parsedProjNum !== undefined) {
            projState = 'valid'
        } else {
            projState = 'invalid'
            logger.warning('Ignoring invalid defaultProjectNumber in reloaded config file', {
                module: 'ConfigManager',
            })
        }
    }

    const rawWsId = parsed['defaultWorkspaceId']
    const trimmedWs = typeof rawWsId === 'string' ? rawWsId.trim() : ''
    let wsState: 'valid' | 'absent' | 'invalid' = 'absent'
    if ('defaultWorkspaceId' in parsed && rawWsId !== undefined && rawWsId !== null) {
        if (typeof rawWsId !== 'string') {
            wsState = 'invalid'
            logger.warning('Ignoring non-string defaultWorkspaceId in reloaded config file', {
                module: 'ConfigManager',
            })
        } else if (trimmedWs === '*') {
            wsState = 'invalid'
            logger.warning("Ignoring wildcard defaultWorkspaceId '*' in reloaded config file", {
                module: 'ConfigManager',
            })
        } else if (trimmedWs !== '' && isForbiddenProjectKey(trimmedWs)) {
            wsState = 'invalid'
            logger.warning('Ignoring forbidden defaultWorkspaceId key in reloaded config file', {
                module: 'ConfigManager',
            })
        } else if (trimmedWs !== '') {
            wsState = 'valid'
        }
    }
    return { parsedProjNum, projState, trimmedWs, wsState }
}

function reconcileCrossScopeBleed(params: {
    candidateWs: string | undefined
    candidateProj: number | undefined
    wsActivelyChanged: boolean
    projActivelyChanged: boolean
    wsState: 'valid' | 'absent' | 'invalid'
    projState: 'valid' | 'absent' | 'invalid'
    projFromFile: boolean
    regChanged: boolean
    bc: BriefingConfig
    cliEnvBaseline: ConfigCliEnvBaseline
}): { candidateWs: string | undefined; candidateProj: number | undefined } {
    let { candidateWs, candidateProj } = params
    const { wsActivelyChanged, projActivelyChanged, wsState, projState, projFromFile, regChanged, bc, cliEnvBaseline } = params
    if (wsActivelyChanged && !projActivelyChanged && projState === 'absent') {
        if (candidateWs === undefined || bc.defaultWorkspaceId?.trim().toLowerCase() !== candidateWs.toLowerCase()) {
            candidateProj =
                candidateWs !== undefined && cliEnvBaseline.defaultWorkspaceId?.trim().toLowerCase() === candidateWs.toLowerCase()
                    ? cliEnvBaseline.defaultProjectNumber
                    : undefined
        }
    }
    if (projActivelyChanged && !wsActivelyChanged && wsState === 'absent') {
        if (candidateProj === undefined || bc.defaultProjectNumber !== candidateProj) {
            candidateWs =
                candidateProj !== undefined && cliEnvBaseline.defaultProjectNumber === candidateProj
                    ? cliEnvBaseline.defaultWorkspaceId
                    : undefined
        }
    }
    if (regChanged && !projActivelyChanged && projState === 'absent' && !projFromFile && cliEnvBaseline.defaultProjectNumber === undefined) {
        candidateProj = undefined
    }
    return { candidateWs, candidateProj }
}

function resolveReloadedScopeCandidates(
    inputs: ReturnType<typeof extractFileScopeInputs>,
    bc: BriefingConfig,
    cliEnvBaseline: ConfigCliEnvBaseline,
    wsFromFile: boolean,
    projFromFile: boolean,
    regChanged: boolean,
    lastFile: LastFileScopeAndFilterValues | undefined
): {
    candidateWs: string | undefined
    candidateProj: number | undefined
    nextWsFromFile: boolean
    nextProjFromFile: boolean
    nextLastFileWs: string | undefined
    nextLastFileProj: number | undefined
} {
    const { parsedProjNum, projState, trimmedWs, wsState } = inputs
    const wsFileChanged = wsState === 'valid' && trimmedWs !== lastFile?.defaultWorkspaceId
    const projFileChanged =
        projState === 'valid' && parsedProjNum !== undefined && parsedProjNum !== lastFile?.defaultProjectNumber

    let rawCandidateWs = bc.defaultWorkspaceId
    let nextWsFromFile = wsFromFile
    let wsActivelyChanged = false
    if (wsState === 'valid' && wsFileChanged) {
        rawCandidateWs = trimmedWs
        nextWsFromFile = true
        wsActivelyChanged = true
    } else if (wsState === 'absent') {
        if (wsFromFile) {
            rawCandidateWs = cliEnvBaseline.defaultWorkspaceId
            wsActivelyChanged = true
        }
        nextWsFromFile = false
    }

    let rawCandidateProj = bc.defaultProjectNumber
    let nextProjFromFile = projFromFile
    let projActivelyChanged = false
    if (projState === 'valid' && parsedProjNum !== undefined && projFileChanged) {
        rawCandidateProj = parsedProjNum
        nextProjFromFile = true
        projActivelyChanged = true
    } else if (projState === 'absent') {
        if (projFromFile) {
            rawCandidateProj = cliEnvBaseline.defaultProjectNumber
            projActivelyChanged = true
        }
        nextProjFromFile = false
    }

    const { candidateWs, candidateProj } = reconcileCrossScopeBleed({
        candidateWs: rawCandidateWs,
        candidateProj: rawCandidateProj,
        wsActivelyChanged,
        projActivelyChanged,
        wsState,
        projState,
        projFromFile,
        regChanged,
        bc,
        cliEnvBaseline,
    })

    return {
        candidateWs,
        candidateProj,
        nextWsFromFile,
        nextProjFromFile,
        nextLastFileWs: wsState === 'valid' ? trimmedWs : wsState === 'invalid' ? lastFile?.defaultWorkspaceId : undefined,
        nextLastFileProj: projState === 'valid' ? parsedProjNum : projState === 'invalid' ? lastFile?.defaultProjectNumber : undefined,
    }
}

/**
 * Reload `defaultWorkspaceId`, `defaultProjectNumber`, and `projectRegistry` without
 * cross-workspace CLI/file bleed or clobbering CLI/env/in-memory overrides when file keys are unchanged.
 */
export function applyReloadedBriefingScope(
    parsed: Record<string, unknown>,
    bc: BriefingConfig,
    cliEnvBaseline: ConfigCliEnvBaseline,
    provenance?: Pick<ConfigProvenanceState, 'defaultWorkspaceIdFromFile' | 'defaultProjectNumberFromFile'>,
    lastFile?: LastFileScopeAndFilterValues
): ReloadedBriefingScopeResult {
    const prevRegistry = bc.projectRegistry
    const wsFromFile = provenance?.defaultWorkspaceIdFromFile ?? true
    const projFromFile = provenance?.defaultProjectNumberFromFile ?? true
    const regOutcome = parseReloadedProjectRegistry(parsed, bc, cliEnvBaseline, lastFile)
    let changed = regOutcome.changed
    const {
        candidateWs,
        candidateProj,
        nextWsFromFile,
        nextProjFromFile,
        nextLastFileWs,
        nextLastFileProj,
    } = resolveReloadedScopeCandidates(
        extractFileScopeInputs(parsed),
        bc,
        cliEnvBaseline,
        wsFromFile,
        projFromFile,
        regOutcome.changed,
        lastFile
    )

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
            defaultWorkspaceIdFromFile: nextWsFromFile,
            defaultProjectNumberFromFile: nextProjFromFile,
            nextLastFileDefaultWorkspaceId: nextLastFileWs,
            nextLastFileDefaultProjectNumber: nextLastFileProj,
            nextLastFileProjectRegistryJson: regOutcome.nextRegistryJson,
            nextProjectRegistryFromFile: regOutcome.nextRegistryFromFile,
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
            defaultWorkspaceIdFromFile: wsFromFile,
            defaultProjectNumberFromFile: projFromFile,
            nextLastFileDefaultWorkspaceId: lastFile?.defaultWorkspaceId,
            nextLastFileDefaultProjectNumber: lastFile?.defaultProjectNumber,
            nextLastFileProjectRegistryJson: lastFile?.projectRegistryJson,
            nextProjectRegistryFromFile: lastFile?.projectRegistryFromFile ?? false,
        }
    }
}

export function resolveReloadedToolFilter(
    parsed: Record<string, unknown>,
    currentRawToolFilter: string | undefined,
    cliEnvRawToolFilter: string | undefined,
    toolFilterFromFile: boolean,
    lastFileToolFilter?: string,
    hasLastFileTracking = false
): {
    nextToolFilterFromFile: boolean
    nextRawToolFilter?: string | undefined
    nextLastFileToolFilter: string | undefined
    hasUpdate: boolean
} {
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
