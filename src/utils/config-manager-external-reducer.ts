/**
 * [INTENT] Pure external disk-write and startup scope-seeding reducers for ConfigManager.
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
import { createNullProtoRecord, PROTOTYPE_POLLUTION_KEYS } from './type-guards.js'

function cloneAuditMatchers(
    matchers: ProjectRegistryEntry['audit_matchers']
): ProjectRegistryEntry['audit_matchers'] {
    if (matchers === undefined) return undefined
    const out = createNullProtoRecord<readonly string[]>()
    for (const key in matchers) {
        if (!Object.hasOwn(matchers, key) || PROTOTYPE_POLLUTION_KEYS.has(key)) continue
        const prefixes = matchers[key]
        if (prefixes !== undefined) out[key] = [...prefixes]
    }
    return out
}

export function cloneProjectRegistry(
    registry: Record<string, ProjectRegistryEntry> | undefined
): Record<string, ProjectRegistryEntry> | undefined {
    if (registry === undefined) return undefined
    const copy = createNullProtoRecord<ProjectRegistryEntry>()
    for (const key in registry) {
        if (!Object.hasOwn(registry, key) || PROTOTYPE_POLLUTION_KEYS.has(key)) continue
        const entry = registry[key]
        if (entry === undefined) continue
        const auditMatchers = cloneAuditMatchers(entry.audit_matchers)
        copy[key] = {
            ...entry,
            ...(entry.audit_profile !== undefined ? { audit_profile: [...entry.audit_profile] } : {}),
            ...(auditMatchers !== undefined ? { audit_matchers: auditMatchers } : {}),
        }
    }
    return copy
}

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
        const fromSlug = params.change.from.trim().toLowerCase().replace(/_/g, '-')
        for (const k of Object.keys(visibleCli)) {
            const kLower = k.trim().toLowerCase()
            if (kLower.replace(/_/g, '-') === fromSlug) {
                omittedKeys.add(kLower)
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
    const matchesWs =
        curWs?.trim().toLowerCase().replace(/_/g, '-') ===
        change.from.trim().toLowerCase().replace(/_/g, '-')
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
    const nextDiskReg =
        params.diskConfig !== undefined
            ? Object.hasOwn(params.diskConfig, 'projectRegistry')
                ? parseStructuralDiskRegistry(params.diskConfig['projectRegistry'])
                : undefined
            : state.disk.unfilteredProjectRegistry
    const { omittedKeys, omittedNums } = updateCliTombstones(state, params)
    let nextActiveScope = state.active.scope
    if (params.change !== undefined) {
        const prevBc = deriveEffectiveConfig(state).dynamicConfig.briefingConfig
        nextActiveScope = applyExternalScopeChange(
            state.active.scope,
            prevBc.defaultWorkspaceId,
            prevBc.defaultProjectNumber,
            params.change
        )
    }

    let nextDiskRawScope = state.disk.rawScope
    if (params.protectedDiskScope?.protected === true) {
        // [INVARIANT] Keep on-disk scope in rawScope for reload detection while reverting 'disk' active sources to 'baseline' so protected defaults stay inactive.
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
        if (params.diskDefaultsChanged === true) {
            nextDiskRawScope = { workspaceId: diskWs, projectNumber: diskProj }
        } else {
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
                    diskWs === afterBc.defaultWorkspaceId ? diskWs : state.disk.rawScope.workspaceId,
                projectNumber:
                    diskProj === afterBc.defaultProjectNumber
                        ? diskProj
                        : state.disk.rawScope.projectNumber,
            }
        }
    }

    return {
        cliEnv: state.cliEnv,
        disk: { ...state.disk, unfilteredProjectRegistry: nextDiskReg, rawScope: nextDiskRawScope },
        runtime: {
            ...state.runtime,
            runtimeVisibleRegistry:
                cloneProjectRegistry(params.visibleRegistry) ??
                createNullProtoRecord<ProjectRegistryEntry>(),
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
