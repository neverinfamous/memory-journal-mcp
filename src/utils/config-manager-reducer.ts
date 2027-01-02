/**
 * [INTENT] Pure file hot-reload reducer (`reduceFileReload`) over immutable `ConfigState`.
 */

import {
    BRIEFING_CONFIG_KEY_MAP,
    parseBriefingConfigValue,
    parseFileDefaultProjectNumber,
    parseStructuralDiskRegistry,
    readBriefingConfigEntry,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
    type BriefingConfigurableKey,
    type ConfigState,
    type DiskLayer,
    type FieldSource,
    type ReloadWarning,
    type ScopeActiveSource,
    type StructuralRegistryEntry,
} from './config-manager-layers.js'
import { areProjectRegistriesEqual, deriveEffectiveConfig } from './config-manager-deriver.js'
import { isForbiddenProjectKey, stripRemovedNetworkDefaultScope } from './project-registry-guards.js'
import { isRecord } from './type-guards.js'
import { MAX_WORKSPACE_ID_LENGTH, PROJECT_KEY_CONTROL_CHAR_RE } from './workspace-registry-paths.js'
import { activeProjectRegistry, pairStoredScope } from './write-scope.js'

export interface FileReloadResult {
    readonly nextState: ConfigState
    readonly changed: boolean
    readonly scopeAccepted: boolean
    readonly warnings: readonly ReloadWarning[]
}

function reduceReloadToolFilter(
    state: ConfigState,
    parsed: Record<string, unknown>,
    warnings: ReloadWarning[]
): { diskVal: string | undefined; active: FieldSource<string | undefined>; changed: boolean } {
    if (Object.hasOwn(parsed, 'toolFilter') && parsed['toolFilter'] !== null && parsed['toolFilter'] !== undefined) {
        const raw = parsed['toolFilter']
        if (typeof raw !== 'string' || raw.trim() === '') {
            warnings.push({ message: 'Ignoring invalid toolFilter in reloaded config file' })
            return { diskVal: state.disk.toolFilter, active: state.active.toolFilter, changed: false }
        }
        if (raw === state.disk.toolFilter) {
            return { diskVal: raw, active: state.active.toolFilter, changed: false }
        }
        return { diskVal: raw, active: { kind: 'disk' }, changed: true }
    }
    if (state.active.toolFilter.kind === 'disk') {
        return { diskVal: undefined, active: { kind: 'baseline' }, changed: true }
    }
    return { diskVal: undefined, active: state.active.toolFilter, changed: false }
}

function reduceReloadCodemode(
    state: ConfigState,
    parsed: Record<string, unknown>,
    warnings: ReloadWarning[]
): { diskVal: boolean | undefined; active: FieldSource<boolean | undefined>; changed: boolean } {
    if (
        Object.hasOwn(parsed, 'codemodeInternalFullAccess') &&
        parsed['codemodeInternalFullAccess'] !== null &&
        parsed['codemodeInternalFullAccess'] !== undefined
    ) {
        const raw = parsed['codemodeInternalFullAccess']
        if (typeof raw !== 'boolean') {
            warnings.push({ message: 'Ignoring invalid codemodeInternalFullAccess in reloaded config file' })
            return {
                diskVal: state.disk.codemodeInternalFullAccess,
                active: state.active.codemode,
                changed: false,
            }
        }
        if (
            state.disk.codemodeInternalFullAccess !== undefined &&
            raw === state.disk.codemodeInternalFullAccess
        ) {
            return { diskVal: raw, active: state.active.codemode, changed: false }
        }
        // [INVARIANT] Hot-reload may downgrade `codemodeInternalFullAccess` to false (or restore startup `true`), never escalate false -> true.
        const allowed = !raw || state.cliEnv.initialCodemodeFullAccess
        if (!allowed) {
            warnings.push({
                message: 'Ignoring codemodeInternalFullAccess escalation (false -> true) in reloaded config file',
            })
        }
        return {
            diskVal: allowed ? raw : state.disk.codemodeInternalFullAccess,
            active: allowed ? { kind: 'disk' } : state.active.codemode,
            changed: allowed,
        }
    }
    if (state.active.codemode.kind === 'disk') {
        return { diskVal: undefined, active: { kind: 'baseline' }, changed: true }
    }
    return { diskVal: undefined, active: state.active.codemode, changed: false }
}

function reduceReloadBriefing(
    state: ConfigState,
    parsed: Record<string, unknown>,
    warnings: ReloadWarning[]
): {
    diskValues: Map<BriefingConfigurableKey, number | boolean>
    active: Record<BriefingConfigurableKey, FieldSource<number | boolean>>
    changed: boolean
} {
    const diskValues = new Map(state.disk.briefingValues)
    const active = { ...state.active.briefing }
    let changed = false
    for (const [fileKey, mapping] of Object.entries(BRIEFING_CONFIG_KEY_MAP)) {
        const match = readBriefingConfigEntry(parsed, fileKey, mapping.aliases)
        if (match === undefined) {
            diskValues.delete(mapping.target)
            if (active[mapping.target].kind === 'disk') {
                active[mapping.target] = { kind: 'baseline' }
                changed = true
            }
            continue
        }
        const parsedVal = parseBriefingConfigValue(match.value, mapping.kind)
        if (parsedVal === undefined) {
            warnings.push({
                message: 'Ignoring briefing config value with unexpected type or range',
                meta: { key: match.key },
            })
            continue
        }
        const prevDiskVal = state.disk.briefingValues.get(mapping.target)
        diskValues.set(mapping.target, parsedVal)
        if (prevDiskVal !== undefined && prevDiskVal === parsedVal) continue
        active[mapping.target] = { kind: 'disk' }
        changed = true
    }
    return { diskValues, active, changed }
}

interface ParsedScopeInputs {
    wsState: 'valid' | 'absent' | 'invalid'
    wsVal: string | undefined
    projState: 'valid' | 'absent' | 'invalid'
    projVal: number | undefined
}

function parseReloadedScopeInputs(
    parsed: Record<string, unknown>,
    warnings: ReloadWarning[]
): ParsedScopeInputs {
    const projEntry = readFileDefaultProjectEntry(parsed)
    const projVal = parseFileDefaultProjectNumber(projEntry.value)
    let projState: 'valid' | 'absent' | 'invalid' = 'absent'
    if (projEntry.present) {
        if (projVal !== undefined) projState = 'valid'
        else {
            projState = 'invalid'
            warnings.push({ message: 'Ignoring invalid defaultProjectNumber in reloaded config file' })
        }
    }
    const wsEntry = readFileDefaultWorkspaceEntry(parsed)
    let wsState: 'valid' | 'absent' | 'invalid' = 'absent'
    let wsVal: string | undefined
    if (wsEntry.present) {
        const raw = wsEntry.value
        const trimmed = typeof raw === 'string' ? raw.trim() : ''
        if (
            typeof raw !== 'string' ||
            trimmed === '*' ||
            raw.length > MAX_WORKSPACE_ID_LENGTH ||
            PROJECT_KEY_CONTROL_CHAR_RE.test(raw) ||
            (trimmed !== '' && isForbiddenProjectKey(raw))
        ) {
            wsState = 'invalid'
            warnings.push({ message: 'Ignoring invalid defaultWorkspaceId in reloaded config file' })
        } else if (trimmed !== '') {
            wsState = 'valid'
            wsVal = trimmed
        }
    }
    return { wsState, wsVal, projState, projVal }
}

// [INVARIANT] Changing one scope side on disk sets `{ kind: 'cleared' }` on the opposite omitted
// side when it does not match the CLI/env baseline, preventing incompatible CLI half-scopes from bleeding into disk reloads.
function reconcileReloadedScopeSources(
    state: ConfigState,
    effWsState: 'valid' | 'absent' | 'invalid',
    effProjState: 'valid' | 'absent' | 'invalid',
    strippedWs: string | undefined,
    strippedProj: number | undefined
): ScopeActiveSource {
    const wsFileChanged = effWsState === 'valid' && strippedWs !== state.disk.rawScope.workspaceId
    const projFileChanged = effProjState === 'valid' && strippedProj !== state.disk.rawScope.projectNumber

    let nextWs: FieldSource<string | undefined> = state.active.scope.ws
    let wsActivelyChanged = false
    if (wsFileChanged) {
        nextWs = { kind: 'disk' }
        wsActivelyChanged = true
    } else if (effWsState === 'absent' && state.active.scope.ws.kind === 'disk') {
        nextWs = { kind: 'baseline' }
        wsActivelyChanged = true
    }

    let nextProj: FieldSource<number | undefined> = state.active.scope.proj
    let projActivelyChanged = false
    if (projFileChanged) {
        nextProj = { kind: 'disk' }
        projActivelyChanged = true
    } else if (effProjState === 'absent' && state.active.scope.proj.kind === 'disk') {
        nextProj = { kind: 'baseline' }
        projActivelyChanged = true
    }

    if (wsActivelyChanged && !projActivelyChanged && effProjState === 'absent') {
        if (effWsState === 'absent') {
            if (nextProj.kind === 'cleared') nextProj = { kind: 'baseline' }
        } else if (strippedWs !== undefined) {
            const matchesCliWs =
                state.cliEnv.unfilteredScope.workspaceId?.trim().toLowerCase() === strippedWs.toLowerCase()
            nextProj = matchesCliWs ? { kind: 'baseline' } : { kind: 'cleared' }
        }
    }
    if (projActivelyChanged && !wsActivelyChanged && effWsState === 'absent') {
        if (effProjState === 'absent') {
            if (nextWs.kind === 'cleared') nextWs = { kind: 'baseline' }
        } else if (strippedProj !== undefined) {
            const matchesCliProj = state.cliEnv.unfilteredScope.projectNumber === strippedProj
            nextWs = matchesCliProj ? { kind: 'baseline' } : { kind: 'cleared' }
        }
    }
    if (projActivelyChanged && effProjState === 'absent' && effWsState === 'valid' && nextWs.kind === 'disk' && strippedWs !== undefined) {
        const matchesCliWs =
            state.cliEnv.unfilteredScope.workspaceId?.trim().toLowerCase() === strippedWs.toLowerCase()
        nextProj = matchesCliWs ? { kind: 'baseline' } : { kind: 'cleared' }
    }
    if (wsActivelyChanged && effWsState === 'absent' && effProjState === 'valid' && nextProj.kind === 'disk' && strippedProj !== undefined) {
        const matchesCliProj = state.cliEnv.unfilteredScope.projectNumber === strippedProj
        nextWs = matchesCliProj ? { kind: 'baseline' } : { kind: 'cleared' }
    }
    if (effWsState === 'absent' && effProjState === 'absent') {
        if (nextWs.kind === 'cleared') nextWs = { kind: 'baseline' }
        if (nextProj.kind === 'cleared') nextProj = { kind: 'baseline' }
    }
    return { ws: nextWs, proj: nextProj }
}

function parseReloadedDiskRegistry(
    state: ConfigState,
    parsed: Record<string, unknown>,
    warnings: ReloadWarning[]
): { nextDiskReg: Record<string, StructuralRegistryEntry> | undefined; regChanged: boolean } {
    if (Object.hasOwn(parsed, 'projectRegistry') && parsed['projectRegistry'] !== undefined && parsed['projectRegistry'] !== null) {
        if (isRecord(parsed['projectRegistry'])) {
            const parsedReg = parseStructuralDiskRegistry(parsed['projectRegistry'])
            if (!areProjectRegistriesEqual(parsedReg, state.disk.unfilteredProjectRegistry)) {
                return { nextDiskReg: parsedReg, regChanged: true }
            }
            return { nextDiskReg: state.disk.unfilteredProjectRegistry, regChanged: false }
        }
        warnings.push({ message: 'Ignoring invalid projectRegistry in reloaded config file' })
        return { nextDiskReg: state.disk.unfilteredProjectRegistry, regChanged: false }
    }
    if (state.disk.unfilteredProjectRegistry !== undefined) {
        return { nextDiskReg: undefined, regChanged: true }
    }
    return { nextDiskReg: state.disk.unfilteredProjectRegistry, regChanged: false }
}

function isSameFieldSource(
    a: ScopeActiveSource['ws'] | ScopeActiveSource['proj'],
    b: ScopeActiveSource['ws'] | ScopeActiveSource['proj']
): boolean {
    if (a.kind !== b.kind) return false
    return a.kind !== 'runtime' || b.kind !== 'runtime' || a.value === b.value
}

function validateReloadedCandidateScope(
    state: ConfigState,
    probeState: ConfigState,
    activeScope: ScopeActiveSource,
    isNetwork: boolean,
    warnings: ReloadWarning[],
    precomputedProbeDerived?: ReturnType<typeof deriveEffectiveConfig>
): { accepted: boolean; scopeChanged: boolean } {
    const isSameScope =
        precomputedProbeDerived !== undefined &&
        isSameFieldSource(activeScope.ws, probeState.active.scope.ws) &&
        isSameFieldSource(activeScope.proj, probeState.active.scope.proj)
    const candidateDerived = isSameScope
        ? precomputedProbeDerived
        : deriveEffectiveConfig(
              {
                  ...probeState,
                  active: { ...state.active, scope: activeScope },
              },
              { suppressScopeWarning: true }
          )
    try {
        pairStoredScope(
            candidateDerived.dynamicConfig.briefingConfig.defaultWorkspaceId,
            candidateDerived.dynamicConfig.briefingConfig.defaultProjectNumber,
            activeProjectRegistry(candidateDerived.visibleProjectRegistry, isNetwork)
        )
    } catch (err: unknown) {
        warnings.push({
            message: 'Ignoring conflicting workspace/project scope in reloaded config file',
            meta: { error: err instanceof Error ? err.message : String(err) },
        })
        return { accepted: false, scopeChanged: false }
    }
    const prevDerived = deriveEffectiveConfig(state)
    const scopeChanged =
        candidateDerived.dynamicConfig.briefingConfig.defaultWorkspaceId !==
            prevDerived.dynamicConfig.briefingConfig.defaultWorkspaceId ||
        candidateDerived.dynamicConfig.briefingConfig.defaultProjectNumber !==
            prevDerived.dynamicConfig.briefingConfig.defaultProjectNumber
    return { accepted: true, scopeChanged }
}

function resolveReloadedScopeState(
    state: ConfigState,
    inputs: ReturnType<typeof parseReloadedScopeInputs>,
    nextDiskReg: Record<string, StructuralRegistryEntry> | undefined,
    rawLastWs: string | undefined,
    rawLastProj: number | undefined,
    regChanged: boolean
): {
    probeState: ConfigState
    probeDerived: ReturnType<typeof deriveEffectiveConfig>
    activeScope: ScopeActiveSource
} {
    const isNetwork = state.cliEnv.registryAllowedRoots !== undefined
    const probeState: ConfigState = {
        ...state,
        disk: {
            ...state.disk,
            unfilteredProjectRegistry: nextDiskReg,
            rawScope: { workspaceId: rawLastWs, projectNumber: rawLastProj },
        },
        runtime: regChanged ? { ...state.runtime, runtimeVisibleRegistry: undefined } : state.runtime,
    }
    const probeDerived = deriveEffectiveConfig(probeState, { suppressScopeWarning: true })
    const strippedFile = isNetwork
        ? stripRemovedNetworkDefaultScope(
              probeDerived.unfilteredMergedRegistry,
              probeDerived.visibleProjectRegistry,
              inputs.wsVal,
              inputs.projVal
          )
        : { defaultWorkspaceId: inputs.wsVal, defaultProjectNumber: inputs.projVal }
    const effWsState =
        inputs.wsState === 'valid' && strippedFile.defaultWorkspaceId === undefined ? 'absent' : inputs.wsState
    const effProjState =
        inputs.projState === 'valid' && strippedFile.defaultProjectNumber === undefined
            ? 'absent'
            : inputs.projState
    return {
        probeState,
        probeDerived,
        activeScope: reconcileReloadedScopeSources(
            state,
            effWsState,
            effProjState,
            strippedFile.defaultWorkspaceId,
            strippedFile.defaultProjectNumber
        ),
    }
}

function reduceReloadScopeAndRegistry(
    state: ConfigState,
    parsed: Record<string, unknown>,
    warnings: ReloadWarning[]
): {
    diskRegistry: Record<string, StructuralRegistryEntry> | undefined
    diskRawScope: DiskLayer['rawScope']
    activeScope: ScopeActiveSource
    changed: boolean
    regChanged: boolean
    scopeAccepted: boolean
} {
    const { nextDiskReg, regChanged } = parseReloadedDiskRegistry(state, parsed, warnings)
    const inputs = parseReloadedScopeInputs(parsed, warnings)
    const rawLastWs =
        inputs.wsState === 'valid'
            ? inputs.wsVal
            : inputs.wsState === 'invalid'
              ? state.disk.rawScope.workspaceId
              : undefined
    const rawLastProj =
        inputs.projState === 'valid'
            ? inputs.projVal
            : inputs.projState === 'invalid'
              ? state.disk.rawScope.projectNumber
              : undefined
    const isNetwork = state.cliEnv.registryAllowedRoots !== undefined
    const { probeState, probeDerived, activeScope } = resolveReloadedScopeState(
        state,
        inputs,
        nextDiskReg,
        rawLastWs,
        rawLastProj,
        regChanged
    )
    const validated = validateReloadedCandidateScope(
        state,
        probeState,
        activeScope,
        isNetwork,
        warnings,
        probeDerived
    )
    if (!validated.accepted) {
        return {
            diskRegistry: state.disk.unfilteredProjectRegistry,
            diskRawScope: state.disk.rawScope,
            activeScope: state.active.scope,
            changed: false,
            regChanged: false,
            scopeAccepted: false,
        }
    }
    return {
        diskRegistry: nextDiskReg,
        diskRawScope: { workspaceId: rawLastWs, projectNumber: rawLastProj },
        activeScope,
        changed: regChanged || validated.scopeChanged,
        regChanged,
        scopeAccepted: true,
    }
}

/** Pure hot-reload transition reducer over an immutable `ConfigState`. */
export function reduceFileReload(state: ConfigState, parsedFile: Record<string, unknown>): FileReloadResult {
    const warnings: ReloadWarning[] = []
    const filterRes = reduceReloadToolFilter(state, parsedFile, warnings)
    const codemodeRes = reduceReloadCodemode(state, parsedFile, warnings)
    const briefingRes = reduceReloadBriefing(state, parsedFile, warnings)
    const scopeRes = reduceReloadScopeAndRegistry(state, parsedFile, warnings)

    const nextState: ConfigState = {
        cliEnv: state.cliEnv,
        disk: {
            present: true,
            toolFilter: filterRes.diskVal,
            codemodeInternalFullAccess: codemodeRes.diskVal,
            briefingValues: briefingRes.diskValues,
            rawScope: scopeRes.diskRawScope,
            unfilteredProjectRegistry: scopeRes.diskRegistry,
        },
        runtime: scopeRes.regChanged
            ? { ...state.runtime, runtimeVisibleRegistry: undefined }
            : state.runtime,
        active: {
            toolFilter: filterRes.active,
            codemode: codemodeRes.active,
            briefing: briefingRes.active,
            scope: scopeRes.activeScope,
        },
    }
    return {
        nextState,
        changed: filterRes.changed || codemodeRes.changed || briefingRes.changed || scopeRes.changed,
        scopeAccepted: scopeRes.scopeAccepted,
        warnings,
    }
}
