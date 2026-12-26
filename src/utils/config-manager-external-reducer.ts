/**
 * [INTENT] Pure external disk-write and startup scope-seeding reducers extracted from
 * `config-manager-update-reducer.ts` to keep both modules well below the 500-line ceiling.
 */

import type { ProjectRegistryEntry } from '../types/index.js'
import {
    parseFileDefaultProjectNumber,
    parseStructuralDiskRegistry,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
    sanitizeValidWorkspaceString,
    type ConfigCliEnvBaseline,
    type ConfigState,
    type ScopeActiveSource,
} from './config-manager-layers.js'
import { deriveEffectiveConfig } from './config-manager-deriver.js'
import { filterRegistryForNetworkTransport } from './project-registry-guards.js'

export interface ProtectedNetworkDiskScopeInfo {
    protected: boolean
    diskWs: string | undefined
    diskProj: number | undefined
}

export interface ExternalRegistryKeyChange {
    from: string
    to?: string | undefined
    previousProjectNumber?: number | undefined
    projectNumber?: number | null | undefined
}

export interface ExternalDiskWriteParams {
    diskConfig?: Record<string, unknown> | undefined
    visibleRegistry: Record<string, ProjectRegistryEntry>
    change?: ExternalRegistryKeyChange | undefined
    diskDefaultsChanged?: boolean | undefined
    protectedDiskScope?: ProtectedNetworkDiskScopeInfo | undefined
}

function updateCliTombstones(
    state: ConfigState,
    params: ExternalDiskWriteParams
): { omittedKeys: Set<string>; omittedNums: Set<number> } {
    const omittedKeys = new Set(state.runtime.omittedVisibleCliKeys)
    const omittedNums = new Set(state.runtime.omittedVisibleCliNumbers)
    const isNetwork = state.cliEnv.registryAllowedRoots !== undefined
    if (params.change !== undefined && state.cliEnv.unfilteredProjectRegistry !== undefined) {
        const visibleCli = isNetwork
            ? (filterRegistryForNetworkTransport(
                  state.cliEnv.unfilteredProjectRegistry,
                  true,
                  state.cliEnv.registryAllowedRoots
              ) ?? {})
            : state.cliEnv.unfilteredProjectRegistry
        const fromLower = params.change.from.trim().toLowerCase()
        for (const k of Object.keys(visibleCli)) {
            if (k.trim().toLowerCase() === fromLower) {
                omittedKeys.add(fromLower)
                const num = visibleCli[k]?.project_number ?? state.cliEnv.unfilteredProjectRegistry[k]?.id
                if (typeof num === 'number') omittedNums.add(num)
            }
        }
    }
    return { omittedKeys, omittedNums }
}

function applyExternalScopeChange(
    curScope: ScopeActiveSource,
    curWs: string | undefined,
    curProj: number | undefined,
    change: ExternalRegistryKeyChange | undefined
): ScopeActiveSource {
    if (change === undefined) return curScope
    const matchesWs = curWs?.trim().toLowerCase() === change.from.trim().toLowerCase()
    const matchesProj = change.previousProjectNumber !== undefined && curProj === change.previousProjectNumber
    if (!matchesWs && !matchesProj) return curScope
    if (change.to !== undefined) {
        const updatedWs = matchesWs ? change.to : curWs
        const updatedProj =
            typeof change.projectNumber === 'number'
                ? change.projectNumber
                : change.projectNumber === null
                  ? undefined
                  : curProj
        return {
            ws: { kind: 'runtime', value: updatedWs },
            proj: { kind: 'runtime', value: updatedProj },
        }
    }
    return {
        ws: { kind: 'runtime', value: matchesWs ? undefined : curWs },
        proj: { kind: 'runtime', value: undefined },
    }
}

/** Pure reducer for external `project-tools` / Code Mode `config.json` registry writes. */
export function reduceExternalDiskWrite(state: ConfigState, params: ExternalDiskWriteParams): ConfigState {
    const prevBc = deriveEffectiveConfig(state).dynamicConfig.briefingConfig
    const nextDiskReg =
        params.diskConfig !== undefined
            ? Object.hasOwn(params.diskConfig, 'projectRegistry')
                ? parseStructuralDiskRegistry(params.diskConfig['projectRegistry'])
                : undefined
            : state.disk.unfilteredProjectRegistry
    const { omittedKeys, omittedNums } = updateCliTombstones(state, params)
    let nextActiveScope = applyExternalScopeChange(
        state.active.scope,
        prevBc.defaultWorkspaceId,
        prevBc.defaultProjectNumber,
        params.change
    )

    let nextDiskRawScope = state.disk.rawScope
    if (params.protectedDiskScope?.protected === true) {
        nextDiskRawScope = {
            workspaceId: params.protectedDiskScope.diskWs,
            projectNumber: params.protectedDiskScope.diskProj,
        }
        nextActiveScope = {
            ws: nextActiveScope.ws.kind === 'disk' ? { kind: 'baseline' } : nextActiveScope.ws,
            proj: nextActiveScope.proj.kind === 'disk' ? { kind: 'baseline' } : nextActiveScope.proj,
        }
    } else if (params.diskConfig !== undefined) {
        const diskWs = sanitizeValidWorkspaceString(readFileDefaultWorkspaceEntry(params.diskConfig).value)
        const diskProj = parseFileDefaultProjectNumber(readFileDefaultProjectEntry(params.diskConfig).value)
        const afterBc = deriveEffectiveConfig({
            ...state,
            disk: { ...state.disk, unfilteredProjectRegistry: nextDiskReg },
            runtime: {
                ...state.runtime,
                runtimeVisibleRegistry: params.visibleRegistry,
                omittedVisibleCliKeys: omittedKeys,
                omittedVisibleCliNumbers: omittedNums,
            },
            active: { ...state.active, scope: nextActiveScope },
        }).dynamicConfig.briefingConfig
        // [INVARIANT] Advance diskLayer.rawScope only on self-caused defaults change or exact match with
        // effective memory so unreloaded external disk edits still trigger reloadFromFile().
        nextDiskRawScope = {
            workspaceId:
                params.diskDefaultsChanged === true || diskWs === afterBc.defaultWorkspaceId
                    ? diskWs
                    : state.disk.rawScope.workspaceId,
            projectNumber:
                params.diskDefaultsChanged === true || diskProj === afterBc.defaultProjectNumber
                    ? diskProj
                    : state.disk.rawScope.projectNumber,
        }
    }

    return {
        cliEnv: state.cliEnv,
        disk: { ...state.disk, unfilteredProjectRegistry: nextDiskReg, rawScope: nextDiskRawScope },
        runtime: {
            ...state.runtime,
            runtimeVisibleRegistry: params.visibleRegistry,
            omittedVisibleCliKeys: omittedKeys,
            omittedVisibleCliNumbers: omittedNums,
        },
        active: { ...state.active, scope: nextActiveScope },
    }
}

/** Pure reducer for `ConfigManager.seedMissingScopeDefaults(...)`. */
export function reduceSeedMissingScopeDefaults(
    state: ConfigState,
    defaults: ConfigCliEnvBaseline,
    hasConfigFile: boolean
): { nextState: ConfigState; changed: boolean } {
    const nextRoots = state.cliEnv.registryAllowedRoots ?? defaults.registryAllowedRoots
    const rootsChanged = nextRoots !== state.cliEnv.registryAllowedRoots
    if (hasConfigFile) {
        if (!rootsChanged) return { nextState: state, changed: false }
        return {
            nextState: { ...state, cliEnv: { ...state.cliEnv, registryAllowedRoots: nextRoots } },
            changed: true,
        }
    }
    const validWs = sanitizeValidWorkspaceString(defaults.defaultWorkspaceId)
    const nextCliWs = state.cliEnv.unfilteredScope.workspaceId ?? validWs
    const nextCliProj = state.cliEnv.unfilteredScope.projectNumber ?? defaults.defaultProjectNumber
    const nextCliReg = state.cliEnv.unfilteredProjectRegistry ?? defaults.projectRegistry
    const changed =
        rootsChanged ||
        nextCliWs !== state.cliEnv.unfilteredScope.workspaceId ||
        nextCliProj !== state.cliEnv.unfilteredScope.projectNumber ||
        nextCliReg !== state.cliEnv.unfilteredProjectRegistry
    if (!changed) return { nextState: state, changed: false }
    return {
        nextState: {
            ...state,
            cliEnv: {
                ...state.cliEnv,
                registryAllowedRoots: nextRoots,
                unfilteredScope: { workspaceId: nextCliWs, projectNumber: nextCliProj },
                unfilteredProjectRegistry: nextCliReg,
            },
        },
        changed: true,
    }
}
