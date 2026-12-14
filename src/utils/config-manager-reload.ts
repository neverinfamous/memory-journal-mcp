import { validateProjectRegistryObject } from '../cli/server-options-parsers.js'
import type { BriefingConfig } from '../handlers/resources/shared.js'
import { logger } from './logger.js'
import {
    filterRegistryForNetworkTransport,
    isForbiddenProjectKey,
    mergeLiveAndDiskRegistry,
    stripRemovedNetworkDefaultScope,
} from './project-registry-guards.js'
import { activeProjectRegistry, pairStoredScope } from './write-scope.js'
import {
    parseFileDefaultProjectNumber,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
    type ConfigCliEnvBaseline,
    type LastFileScopeAndFilterValues,
} from './config-manager-helpers.js'
import {
    applyMutatedProvenance,
    type ConfigProvenanceState,
} from './config-manager-reload-codemode.js'

export { applyMutatedProvenance, type ConfigProvenanceState }

function applyValidatedReloadRegistry(
    rawValidated: NonNullable<BriefingConfig['projectRegistry']>,
    bc: BriefingConfig,
    cliEnvBaseline: ConfigCliEnvBaseline,
    prevRegJson: string | undefined,
    prevRegFromFile: boolean
): {
    nextRegistry: BriefingConfig['projectRegistry'] | undefined
    rawUnfilteredRegistry: BriefingConfig['projectRegistry'] | undefined
    changed: boolean
    nextRegistryJson: string | undefined
    nextRegistryFromFile: boolean
} {
    const rawUnfilteredRegistry =
        cliEnvBaseline.projectRegistry !== undefined
            ? mergeLiveAndDiskRegistry(cliEnvBaseline.projectRegistry, rawValidated)
            : rawValidated
    const validatedJson = JSON.stringify(rawValidated)
    if (validatedJson === prevRegJson) {
        return {
            nextRegistry: bc.projectRegistry,
            rawUnfilteredRegistry,
            changed: false,
            nextRegistryJson: validatedJson,
            nextRegistryFromFile: prevRegFromFile,
        }
    }
    const allowedRoots = cliEnvBaseline.registryAllowedRoots
    const validated =
        allowedRoots !== undefined
            ? (filterRegistryForNetworkTransport(rawValidated, true, allowedRoots) ?? {})
            : rawValidated
    const baseReg =
        allowedRoots !== undefined
            ? filterRegistryForNetworkTransport(cliEnvBaseline.projectRegistry, true, allowedRoots)
            : cliEnvBaseline.projectRegistry
    const effectiveValidated =
        baseReg !== undefined ? mergeLiveAndDiskRegistry(baseReg, validated) : validated
    const changed = JSON.stringify(bc.projectRegistry) !== JSON.stringify(effectiveValidated)
    if (changed) bc.projectRegistry = effectiveValidated
    return {
        nextRegistry: bc.projectRegistry,
        rawUnfilteredRegistry,
        changed,
        nextRegistryJson: validatedJson,
        nextRegistryFromFile: true,
    }
}

function parseReloadedProjectRegistry(
    parsed: Record<string, unknown>,
    bc: BriefingConfig,
    cliEnvBaseline: ConfigCliEnvBaseline,
    lastFile: LastFileScopeAndFilterValues | undefined
): {
    nextRegistry: BriefingConfig['projectRegistry'] | undefined
    rawUnfilteredRegistry: BriefingConfig['projectRegistry'] | undefined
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
            const rawValidated = validateProjectRegistryObject(parsed['projectRegistry'])
            if (rawValidated === undefined) {
                return {
                    nextRegistry: bc.projectRegistry,
                    rawUnfilteredRegistry: cliEnvBaseline.projectRegistry,
                    changed: false,
                    nextRegistryJson: prevRegJson,
                    nextRegistryFromFile: prevRegFromFile,
                }
            }
            return applyValidatedReloadRegistry(
                rawValidated,
                bc,
                cliEnvBaseline,
                prevRegJson,
                prevRegFromFile
            )
        } catch (err: unknown) {
            logger.warning('Ignoring invalid projectRegistry in reloaded config file', {
                module: 'ConfigManager',
                error: err instanceof Error ? err.message : String(err),
            })
        }
        return {
            nextRegistry: bc.projectRegistry,
            rawUnfilteredRegistry: cliEnvBaseline.projectRegistry,
            changed: false,
            nextRegistryJson: prevRegJson,
            nextRegistryFromFile: prevRegFromFile,
        }
    }
    const fallbackBase =
        cliEnvBaseline.registryAllowedRoots !== undefined
            ? filterRegistryForNetworkTransport(
                  cliEnvBaseline.projectRegistry,
                  true,
                  cliEnvBaseline.registryAllowedRoots
              )
            : cliEnvBaseline.projectRegistry
    if (prevRegFromFile && JSON.stringify(bc.projectRegistry) !== JSON.stringify(fallbackBase)) {
        bc.projectRegistry = fallbackBase
        return {
            nextRegistry: bc.projectRegistry,
            rawUnfilteredRegistry: cliEnvBaseline.projectRegistry,
            changed: true,
            nextRegistryJson: undefined,
            nextRegistryFromFile: false,
        }
    }
    return {
        nextRegistry: bc.projectRegistry,
        rawUnfilteredRegistry: cliEnvBaseline.projectRegistry,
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
    const projEntry = readFileDefaultProjectEntry(parsed)
    const rawProjNum = projEntry.value
    const parsedProjNum = parseFileDefaultProjectNumber(rawProjNum)
    let projState: 'valid' | 'absent' | 'invalid' = 'absent'
    if (projEntry.present) {
        if (parsedProjNum !== undefined) {
            projState = 'valid'
        } else {
            projState = 'invalid'
            logger.warning('Ignoring invalid defaultProjectNumber in reloaded config file', {
                module: 'ConfigManager',
            })
        }
    }

    const wsEntry = readFileDefaultWorkspaceEntry(parsed)
    const rawWsId = wsEntry.value
    const trimmedWs = typeof rawWsId === 'string' ? rawWsId.trim() : ''
    let wsState: 'valid' | 'absent' | 'invalid' = 'absent'
    if (wsEntry.present) {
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
        } else if (
            rawWsId.length > 255 ||
            /[\p{Cc}\u2028\u2029]/u.test(rawWsId) ||
            (trimmedWs !== '' && isForbiddenProjectKey(rawWsId))
        ) {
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
                candidateWs === undefined && wsState === 'absent'
                    ? cliEnvBaseline.defaultProjectNumber
                    : candidateWs !== undefined &&
                        cliEnvBaseline.defaultWorkspaceId?.trim().toLowerCase() === candidateWs.toLowerCase()
                      ? cliEnvBaseline.defaultProjectNumber
                      : undefined
        }
    }
    if (projActivelyChanged && !wsActivelyChanged && wsState === 'absent') {
        if (candidateProj === undefined || bc.defaultProjectNumber !== candidateProj) {
            candidateWs =
                candidateProj === undefined && projState === 'absent'
                    ? cliEnvBaseline.defaultWorkspaceId
                    : candidateProj !== undefined && cliEnvBaseline.defaultProjectNumber === candidateProj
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

function preStripNetworkReloadFileInputs(
    rawFileInputs: ReturnType<typeof extractFileScopeInputs>,
    isNetwork: boolean,
    rawUnfilteredRegistry: BriefingConfig['projectRegistry'] | undefined,
    nextRegistry: BriefingConfig['projectRegistry'] | undefined,
    lastFile: LastFileScopeAndFilterValues | undefined
): {
    effectiveFileInputs: ReturnType<typeof extractFileScopeInputs>
    rawLastWs: string | undefined
    rawLastProj: number | undefined
} {
    const rawLastWs =
        rawFileInputs.wsState === 'valid'
            ? rawFileInputs.trimmedWs
            : rawFileInputs.wsState === 'invalid'
              ? lastFile?.defaultWorkspaceId
              : undefined
    const rawLastProj =
        rawFileInputs.projState === 'valid'
            ? rawFileInputs.parsedProjNum
            : rawFileInputs.projState === 'invalid'
              ? lastFile?.defaultProjectNumber
              : undefined
    if (!isNetwork) return { effectiveFileInputs: rawFileInputs, rawLastWs, rawLastProj }
    const preStripped = stripRemovedNetworkDefaultScope(
        rawUnfilteredRegistry,
        nextRegistry,
        rawFileInputs.wsState === 'valid' ? rawFileInputs.trimmedWs : undefined,
        rawFileInputs.projState === 'valid' ? rawFileInputs.parsedProjNum : undefined
    )
    return {
        rawLastWs,
        rawLastProj,
        effectiveFileInputs: {
            ...rawFileInputs,
            ...(rawFileInputs.wsState === 'valid' && preStripped.defaultWorkspaceId === undefined
                ? { wsState: 'absent' as const, trimmedWs: '' }
                : {}),
            ...(rawFileInputs.projState === 'valid' && preStripped.defaultProjectNumber === undefined
                ? { projState: 'absent' as const, parsedProjNum: undefined }
                : {}),
        },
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
    const isNetwork = cliEnvBaseline.registryAllowedRoots !== undefined
    const { effectiveFileInputs, rawLastWs, rawLastProj } = preStripNetworkReloadFileInputs(
        extractFileScopeInputs(parsed),
        isNetwork,
        regOutcome.rawUnfilteredRegistry,
        regOutcome.nextRegistry,
        lastFile
    )
    const { candidateWs, candidateProj, nextWsFromFile, nextProjFromFile } =
        resolveReloadedScopeCandidates(
            effectiveFileInputs, bc, cliEnvBaseline, wsFromFile, projFromFile, regOutcome.changed, lastFile
        )

    try {
        const stripped = isNetwork
            ? stripRemovedNetworkDefaultScope(regOutcome.rawUnfilteredRegistry, regOutcome.nextRegistry, candidateWs, candidateProj)
            : { defaultWorkspaceId: candidateWs, defaultProjectNumber: candidateProj }
        const effectiveWsFromFile =
            isNetwork && candidateWs !== undefined && stripped.defaultWorkspaceId === undefined
                ? false
                : nextWsFromFile
        const effectiveProjFromFile =
            isNetwork && candidateProj !== undefined && stripped.defaultProjectNumber === undefined
                ? false
                : nextProjFromFile
        const paired = pairStoredScope(
            stripped.defaultWorkspaceId,
            stripped.defaultProjectNumber,
            activeProjectRegistry(regOutcome.nextRegistry, isNetwork)
        )
        const nextWsId = paired.workspaceId
        const nextProjNum = typeof paired.projectNumber === 'number' ? paired.projectNumber : undefined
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
            defaultWorkspaceIdFromFile: effectiveWsFromFile,
            defaultProjectNumberFromFile: effectiveProjFromFile,
            nextLastFileDefaultWorkspaceId: rawLastWs,
            nextLastFileDefaultProjectNumber: rawLastProj,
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

export {
    resolveReloadedCodemode,
    resolveReloadedToolFilter,
    type ReloadedCodemodeResult,
    type ReloadedToolFilterResult,
} from './config-manager-reload-codemode.js'
