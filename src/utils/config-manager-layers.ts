/**
 * [INTENT] Structural disk-registry parser (`parseStructuralDiskRegistry`) and
 * initial 3-layer `ConfigState` builder (`createInitialConfigState`) for `ConfigManager`.
 */

import type { BriefingConfig } from '../handlers/resources/briefing-config.js'
import {
    areProjectRegistriesEqual,
    BRIEFING_CONFIG_KEY_MAP,
    buildDefaultBriefingBaseline,
    parseBriefingConfigValue,
    parseFileDefaultProjectNumber,
    readBriefingConfigEntry,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
    sanitizeValidWorkspaceString,
    type BriefingBaselineMap,
    type BriefingConfigurableKey,
    type ConfigCliEnvBaseline,
    type ConfigState,
    type DiskLayer,
    type DynamicConfig,
    type FieldSource,
    type ScopeActiveSource,
    type ScopePair,
    type StructuralRegistryEntry,
} from './config-manager-types.js'
import {
    filterRegistryForNetworkTransport,
    isForbiddenProjectKey,
    mergeLiveAndDiskRegistry,
    parseAuditMatchersRecord,
    parseAuditProfileArray,
    stripRemovedNetworkDefaultScope,
} from './project-registry-guards.js'
import { createNullProtoRecord, isRecord, PROTOTYPE_POLLUTION_KEYS } from './type-guards.js'
import { activeProjectRegistry, pairStoredScope } from './write-scope.js'

export * from './config-manager-types.js'

const PROTO_KEYS = PROTOTYPE_POLLUTION_KEYS

/**
 * [INVARIANT] Structural disk-registry parser: promotes positive-int legacy `id -> project_number`,
 * preserves `description` and validated `audit_profile`/`audit_matchers`, enforces case-folded &
 * slug-normalized key and number uniqueness, and never calls `fs.lstatSync` on out-of-sandbox host paths.
 */
export function parseStructuralDiskRegistry(
    raw: unknown
): Record<string, StructuralRegistryEntry> | undefined {
    if (raw === undefined || raw === null || !isRecord(raw)) return undefined
    const out = createNullProtoRecord<StructuralRegistryEntry>()
    const seenLowerKeys = new Set<string>()
    const seenSlugKeys = new Set<string>()
    const seenNums = new Set<number>()
    for (const key in raw) {
        if (!Object.hasOwn(raw, key) || PROTO_KEYS.has(key)) continue
        const trimmedKey = key.trim()
        if (trimmedKey === '' || isForbiddenProjectKey(key)) continue
        const lowerKey = trimmedKey.toLowerCase()
        const slugKey = lowerKey.replace(/_/g, '-')
        if (seenLowerKeys.has(lowerKey) || seenSlugKeys.has(slugKey)) continue
        const val = raw[key]
        if (!isRecord(val)) continue
        const rawProj = val['project_number']
        const rawId = val['id']
        if (rawProj !== undefined && (typeof rawProj !== 'number' || !Number.isSafeInteger(rawProj) || rawProj <= 0)) {
            continue
        }
        if (rawId !== undefined && (typeof rawId !== 'number' || !Number.isSafeInteger(rawId) || rawId <= 0)) {
            continue
        }
        const projNum = typeof rawProj === 'number' ? rawProj : typeof rawId === 'number' ? rawId : undefined
        if (projNum !== undefined && seenNums.has(projNum)) continue
        if (val['path'] !== undefined && typeof val['path'] !== 'string') continue
        const auditProfile = parseAuditProfileArray(val['audit_profile'])
        const auditMatchers = parseAuditMatchersRecord(val['audit_matchers'])
        out[key] = {
            path: typeof val['path'] === 'string' ? val['path'] : '',
            ...(projNum !== undefined ? { project_number: projNum } : {}),
            ...(typeof rawId === 'number' ? { id: rawId } : {}),
            ...(typeof val['description'] === 'string' ? { description: val['description'] } : {}),
            ...(auditProfile !== undefined ? { audit_profile: auditProfile } : {}),
            ...(auditMatchers !== undefined ? { audit_matchers: auditMatchers } : {}),
        }
        seenLowerKeys.add(lowerKey)
        seenSlugKeys.add(slugKey)
        if (projNum !== undefined) seenNums.add(projNum)
    }
    return out
}

function buildInitialDiskLayer(initialFile: Record<string, unknown> | null): DiskLayer {
    if (initialFile === null) {
        return {
            present: false,
            toolFilter: undefined,
            codemodeInternalFullAccess: undefined,
            briefingValues: new Map(),
            rawScope: { workspaceId: undefined, projectNumber: undefined },
            unfilteredProjectRegistry: undefined,
        }
    }
    const briefingValues = new Map<BriefingConfigurableKey, number | boolean>()
    for (const [fileKey, { target, kind, aliases }] of Object.entries(BRIEFING_CONFIG_KEY_MAP)) {
        const match = readBriefingConfigEntry(initialFile, fileKey, aliases)
        const parsed = match !== undefined ? parseBriefingConfigValue(match.value, kind) : undefined
        if (parsed !== undefined) briefingValues.set(target, parsed)
    }
    const rawFilter = initialFile['toolFilter']
    const toolFilter = typeof rawFilter === 'string' && rawFilter.trim() !== '' ? rawFilter : undefined
    const codemodeInternalFullAccess =
        typeof initialFile['codemodeInternalFullAccess'] === 'boolean'
            ? initialFile['codemodeInternalFullAccess']
            : undefined
    return {
        present: true,
        toolFilter,
        codemodeInternalFullAccess,
        briefingValues,
        rawScope: {
            workspaceId: sanitizeValidWorkspaceString(readFileDefaultWorkspaceEntry(initialFile).value),
            projectNumber: parseFileDefaultProjectNumber(readFileDefaultProjectEntry(initialFile).value),
        },
        unfilteredProjectRegistry: parseStructuralDiskRegistry(initialFile['projectRegistry']),
    }
}

function computeInitialScopeSources(
    initialBc: BriefingConfig,
    cliScope: ScopePair,
    disk: DiskLayer,
    mergedUnfiltered: Record<string, StructuralRegistryEntry> | undefined,
    visibleReg: Record<string, StructuralRegistryEntry> | undefined,
    isNetwork: boolean
): ScopeActiveSource {
    const strippedDisk = isNetwork
        ? stripRemovedNetworkDefaultScope(
              mergedUnfiltered,
              visibleReg,
              disk.rawScope.workspaceId,
              disk.rawScope.projectNumber
          )
        : { defaultWorkspaceId: disk.rawScope.workspaceId, defaultProjectNumber: disk.rawScope.projectNumber }
    const cliForcedDefaultSentinel =
        cliScope.workspaceId?.trim().toLowerCase() === 'default' && cliScope.projectNumber === undefined
    const activeReg = activeProjectRegistry(visibleReg, isNetwork)

    let wsSource: FieldSource<string | undefined> = { kind: 'baseline' }
    let projSource: FieldSource<number | undefined> = cliForcedDefaultSentinel
        ? { kind: 'cleared' }
        : { kind: 'baseline' }
    const effWs = initialBc.defaultWorkspaceId
    const effProj = initialBc.defaultProjectNumber

    if (cliScope.workspaceId === undefined && strippedDisk.defaultWorkspaceId !== undefined) {
        try {
            pairStoredScope(strippedDisk.defaultWorkspaceId, cliScope.projectNumber ?? effProj, activeReg)
            if (effWs === undefined || effWs.trim().toLowerCase() === strippedDisk.defaultWorkspaceId.toLowerCase()) {
                wsSource = { kind: 'disk' }
            }
        } catch {
            // Incompatible file workspace stays unseeded against CLI project_number.
        }
    }
    if (
        cliScope.projectNumber === undefined &&
        !cliForcedDefaultSentinel &&
        strippedDisk.defaultProjectNumber !== undefined
    ) {
        try {
            const candidateWs = wsSource.kind === 'disk' ? strippedDisk.defaultWorkspaceId : (cliScope.workspaceId ?? effWs)
            pairStoredScope(candidateWs, strippedDisk.defaultProjectNumber, activeReg)
            if (effProj === undefined || effProj === strippedDisk.defaultProjectNumber) {
                projSource = { kind: 'disk' }
            }
        } catch {
            // Incompatible file project_number stays unseeded against CLI workspace_id.
        }
    }
    return { ws: wsSource, proj: projSource }
}

function buildInitialBriefingSources(
    initialConfig: DynamicConfig,
    disk: DiskLayer,
    overrides?: Partial<Record<BriefingConfigurableKey, number | boolean>>
): {
    briefingBaseline: BriefingBaselineMap
    briefingSources: Record<BriefingConfigurableKey, FieldSource<number | boolean>>
} {
    const briefingBaseline: BriefingBaselineMap = { ...buildDefaultBriefingBaseline() }
    const b: FieldSource<number | boolean> = { kind: 'baseline' }
    const briefingSources: Record<BriefingConfigurableKey, FieldSource<number | boolean>> = {
        commitCount: b,
        entryCount: b,
        summaryCount: b,
        includeTeam: b,
        issueCount: b,
        prCount: b,
        prStatusBreakdown: b,
        milestoneCount: b,
        workflowCount: b,
        workflowStatusBreakdown: b,
        copilotReviews: b,
        briefingImportanceThreshold: b,
        graphPivots: b,
        insights: b,
    }
    for (const { target, kind } of Object.values(BRIEFING_CONFIG_KEY_MAP)) {
        const fileVal = disk.briefingValues.get(target)
        const explicitVal = overrides?.[target]
        const curVal = initialConfig.briefingConfig[target]
        if (explicitVal === undefined && fileVal !== undefined && fileVal === curVal) {
            briefingSources[target] = { kind: 'disk' }
        } else {
            const parsedOverride = explicitVal !== undefined ? parseBriefingConfigValue(explicitVal, kind) : undefined
            const parsedCur = curVal !== undefined ? parseBriefingConfigValue(curVal, kind) : undefined
            if (parsedOverride !== undefined) briefingBaseline[target] = parsedOverride
            else if (parsedCur !== undefined) briefingBaseline[target] = parsedCur
        }
    }
    return { briefingBaseline, briefingSources }
}

function resolveInitialCliInputs(
    initialConfig: DynamicConfig,
    disk: DiskLayer,
    explicitCliEnvBaseline?: ConfigCliEnvBaseline
): {
    toolFilterFromFile: boolean
    cliRawToolFilter: string | undefined
    cliUnfilteredReg: Record<string, StructuralRegistryEntry> | undefined
    cliWs: string | undefined
    cliProj: number | undefined
} {
    const hasExplicitCliFields =
        explicitCliEnvBaseline !== undefined &&
        (Object.hasOwn(explicitCliEnvBaseline, 'rawToolFilter') ||
            Object.hasOwn(explicitCliEnvBaseline, 'defaultWorkspaceId') ||
            Object.hasOwn(explicitCliEnvBaseline, 'defaultProjectNumber') ||
            Object.hasOwn(explicitCliEnvBaseline, 'projectRegistry') ||
            Object.hasOwn(explicitCliEnvBaseline, 'briefingOverrides'))
    const toolFilterFromFile = hasExplicitCliFields
        ? explicitCliEnvBaseline.rawToolFilter === undefined &&
          disk.toolFilter !== undefined &&
          initialConfig.rawToolFilter === disk.toolFilter
        : disk.toolFilter !== undefined && initialConfig.rawToolFilter === disk.toolFilter
    const cliRawToolFilter = hasExplicitCliFields
        ? Object.hasOwn(explicitCliEnvBaseline, 'rawToolFilter')
            ? explicitCliEnvBaseline.rawToolFilter
            : toolFilterFromFile
              ? undefined
              : initialConfig.rawToolFilter
        : toolFilterFromFile
          ? undefined
          : initialConfig.rawToolFilter
    const roots = explicitCliEnvBaseline?.registryAllowedRoots
    const effectiveDiskReg =
        disk.unfilteredProjectRegistry !== undefined && roots !== undefined
            ? filterRegistryForNetworkTransport(disk.unfilteredProjectRegistry, true, roots)
            : disk.unfilteredProjectRegistry
    const cliUnfilteredReg: Record<string, StructuralRegistryEntry> | undefined = hasExplicitCliFields
        ? explicitCliEnvBaseline.projectRegistry
        : effectiveDiskReg !== undefined
          ? initialConfig.briefingConfig.projectRegistry !== undefined &&
            !areProjectRegistriesEqual(
                initialConfig.briefingConfig.projectRegistry,
                effectiveDiskReg
            )
              ? initialConfig.briefingConfig.projectRegistry
              : undefined
          : initialConfig.briefingConfig.projectRegistry
    const cliWs = hasExplicitCliFields
        ? sanitizeValidWorkspaceString(explicitCliEnvBaseline.defaultWorkspaceId)
        : disk.rawScope.workspaceId !== undefined &&
            initialConfig.briefingConfig.defaultWorkspaceId?.trim().toLowerCase() ===
                disk.rawScope.workspaceId.toLowerCase()
          ? undefined
          : sanitizeValidWorkspaceString(initialConfig.briefingConfig.defaultWorkspaceId)
    const cliProj = hasExplicitCliFields
        ? explicitCliEnvBaseline.defaultProjectNumber
        : disk.rawScope.projectNumber !== undefined &&
            initialConfig.briefingConfig.defaultProjectNumber === disk.rawScope.projectNumber
          ? undefined
          : initialConfig.briefingConfig.defaultProjectNumber
    return { toolFilterFromFile, cliRawToolFilter, cliUnfilteredReg, cliWs, cliProj }
}

/**
 * [INTENT] Partition CLI and disk registry entries in network-aware left-fold precedence order
 * (`(visibleCli > disk) > hiddenCli`) so out-of-sandbox CLI entries never shadow in-sandbox
 * disk entries while retaining non-colliding hidden CLI entries for conflict detection.
 */
export function mergeNetworkAwareCliAndDiskRegistry(
    cliReg: Record<string, StructuralRegistryEntry> | undefined,
    diskReg: Record<string, StructuralRegistryEntry> | undefined,
    isNetwork: boolean,
    roots: readonly string[] | undefined
): Record<string, StructuralRegistryEntry> | undefined {
    if (cliReg === undefined) return diskReg
    if (!isNetwork || diskReg === undefined) {
        return diskReg !== undefined ? mergeLiveAndDiskRegistry(cliReg, diskReg) : cliReg
    }
    const visibleCli = filterRegistryForNetworkTransport(cliReg, true, roots)
    const visibleKeys = new Set(Object.keys(visibleCli ?? {}).map((k) => k.trim().toLowerCase()))
    const hiddenCli = createNullProtoRecord<StructuralRegistryEntry>()
    let hasHidden = false
    for (const key in cliReg) {
        if (!Object.hasOwn(cliReg, key) || PROTO_KEYS.has(key) || isForbiddenProjectKey(key)) continue
        if (visibleKeys.has(key.trim().toLowerCase())) continue
        const val = cliReg[key]
        if (val !== undefined) {
            hiddenCli[key] = val
            hasHidden = true
        }
    }
    const visibleOverDisk =
        visibleCli !== undefined && visibleKeys.size > 0
            ? mergeLiveAndDiskRegistry(visibleCli, diskReg)
            : diskReg
    return hasHidden ? mergeLiveAndDiskRegistry(visibleOverDisk, hiddenCli) : visibleOverDisk
}

/** Build the initial immutable `ConfigState` from startup config, optional disk file, and CLI/env baselines. */
export function createInitialConfigState(
    initialConfig: DynamicConfig,
    initialFile: Record<string, unknown> | null,
    explicitCliEnvBaseline?: ConfigCliEnvBaseline,
    explicitBriefingOverrides?: Partial<Record<BriefingConfigurableKey, number | boolean>>
): ConfigState {
    const disk = buildInitialDiskLayer(initialFile)
    const roots = explicitCliEnvBaseline?.registryAllowedRoots
    const isNetwork = roots !== undefined
    const { briefingBaseline, briefingSources } = buildInitialBriefingSources(
        initialConfig,
        disk,
        explicitBriefingOverrides ?? explicitCliEnvBaseline?.briefingOverrides
    )
    const codemodeFromFile =
        disk.codemodeInternalFullAccess !== undefined &&
        disk.codemodeInternalFullAccess === initialConfig.codemodeInternalFullAccess
    // [INVARIANT] Force `codemodeBaseline` to `false` when the startup value matches disk so
    // later removing the key from disk reverts to `false` rather than retaining a disk-derived `true`.
    const codemodeBaseline = codemodeFromFile ? false : initialConfig.codemodeInternalFullAccess
    const { toolFilterFromFile, cliRawToolFilter, cliUnfilteredReg, cliWs, cliProj } =
        resolveInitialCliInputs(initialConfig, disk, explicitCliEnvBaseline)

    const mergedUnfiltered = mergeNetworkAwareCliAndDiskRegistry(
        cliUnfilteredReg,
        disk.unfilteredProjectRegistry,
        isNetwork,
        roots
    )
    const visibleReg = isNetwork
        ? filterRegistryForNetworkTransport(mergedUnfiltered, true, roots)
        : mergedUnfiltered
    const scope = computeInitialScopeSources(
        initialConfig.briefingConfig,
        { workspaceId: cliWs, projectNumber: cliProj },
        disk,
        mergedUnfiltered,
        visibleReg,
        isNetwork
    )
    const bc = initialConfig.briefingConfig
    return {
        cliEnv: {
            rawToolFilter: cliRawToolFilter,
            codemodeInternalFullAccess: codemodeBaseline,
            initialCodemodeFullAccess: Boolean(initialConfig.codemodeInternalFullAccess),
            briefingBaseline,
            unfilteredScope: { workspaceId: cliWs, projectNumber: cliProj },
            unfilteredProjectRegistry: cliUnfilteredReg,
            registryAllowedRoots: roots,
        },
        disk,
        runtime: {
            runtimeVisibleRegistry: undefined,
            omittedVisibleCliKeys: new Set(),
            omittedVisibleCliNumbers: new Set(),
            baseBriefingExtras: {
                ...(bc.rulesFilePath !== undefined ? { rulesFilePath: bc.rulesFilePath } : {}),
                ...(bc.skillsDirPath !== undefined ? { skillsDirPath: bc.skillsDirPath } : {}),
                ...(bc.workflowSummary !== undefined ? { workflowSummary: bc.workflowSummary } : {}),
                ...(bc.allowedIoRoots !== undefined ? { allowedIoRoots: bc.allowedIoRoots } : {}),
                ...(bc.instructionLevel !== undefined ? { instructionLevel: bc.instructionLevel } : {}),
            },
            toolFilterConfigOverride: initialConfig.toolFilterConfig,
        },
        active: {
            toolFilter: toolFilterFromFile ? { kind: 'disk' } : { kind: 'baseline' },
            codemode: codemodeFromFile ? { kind: 'disk' } : { kind: 'baseline' },
            briefing: briefingSources,
            scope,
        },
    }
}
