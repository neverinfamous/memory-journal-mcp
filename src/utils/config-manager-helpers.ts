import { validateProjectRegistryObject } from '../cli/server-options-parsers.js'
import type { ToolFilterConfig } from '../filtering/tool-filter.js'
import type { BriefingConfig } from '../handlers/resources/shared.js'
import { MAX_BRIEFING_COUNT } from '../handlers/resources/briefing-config.js'
import { logger } from './logger.js'
import {
    filterRegistryForNetworkTransport,
    isForbiddenProjectKey,
    mergeLiveAndDiskRegistry,
} from './project-registry-guards.js'
import { activeProjectRegistry, pairStoredScope } from './write-scope.js'
import {
    buildFallbackCliEnvBaseline,
    buildFileCliEnvBaseline,
    collectBriefingBaselines,
    extractInitialFileNonBriefingValues,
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

/** Config-file keys that map onto `BriefingConfig` fields, with expected value type and optional aliases. */
export const BRIEFING_CONFIG_KEY_MAP: Readonly<
    Record<
        string,
        {
            target: BriefingConfigurableKey
            kind: BriefingValueKind
            aliases?: readonly string[]
        }
    >
> = {
    briefingCommits: { target: 'commitCount', kind: 'number' },
    briefingEntries: { target: 'entryCount', kind: 'number' },
    briefingSummaries: { target: 'summaryCount', kind: 'number' },
    briefingIncludeTeam: { target: 'includeTeam', kind: 'boolean' },
    briefingIssues: { target: 'issueCount', kind: 'number' },
    briefingPrs: { target: 'prCount', kind: 'number', aliases: ['briefingPrCount'] },
    briefingPrStatus: { target: 'prStatusBreakdown', kind: 'boolean' },
    briefingMilestones: { target: 'milestoneCount', kind: 'number' },
    briefingWorkflows: { target: 'workflowCount', kind: 'number' },
    briefingWorkflowStatus: { target: 'workflowStatusBreakdown', kind: 'boolean' },
    briefingCopilot: { target: 'copilotReviews', kind: 'boolean' },
    briefingImportanceThreshold: { target: 'briefingImportanceThreshold', kind: 'unit' },
    briefingGraph: { target: 'graphPivots', kind: 'boolean' },
    briefingInsights: { target: 'insights', kind: 'boolean' },
}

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

const INT_STR_RE = /^(?:0|[1-9]\d*)$/
const UNIT_FLOAT_STR_RE = /^(?:0|[1-9]\d*)(?:\.\d+)?$/

/**
 * Parse a briefing config value matching startup `ConfigResolver` / `parseImportanceThresholdOption`
 * semantics (accepting native types and canonical numeric/boolean strings while rejecting blanks/out-of-range).
 */
export function parseBriefingConfigValue(
    value: unknown,
    kind: BriefingValueKind
): number | boolean | undefined {
    if (kind === 'boolean') {
        if (typeof value === 'boolean') return value
        if (typeof value === 'string') {
            const norm = value.trim().toLowerCase()
            if (norm === 'true' || norm === '1') return true
            if (norm === 'false' || norm === '0') return false
        }
        return undefined
    }
    if (kind === 'unit') {
        if (typeof value === 'number') {
            return Number.isFinite(value) && value >= 0 && value <= 1 ? (Object.is(value, -0) ? 0 : value) : undefined
        }
        if (typeof value === 'string') {
            const raw = value.trim()
            if (raw === '' || !UNIT_FLOAT_STR_RE.test(raw)) return undefined
            const parsed = Number(raw)
            return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : undefined
        }
        return undefined
    }
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 0 && value <= MAX_BRIEFING_COUNT
            ? Object.is(value, -0)
                ? 0
                : value
            : undefined
    }
    if (typeof value === 'string') {
        const raw = value.trim()
        if (raw === '' || !INT_STR_RE.test(raw)) return undefined
        const parsed = Number(raw)
        return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_BRIEFING_COUNT
            ? parsed
            : undefined
    }
    return undefined
}

function seedBriefingProjectRegistryFromFile(
    bc: BriefingConfig,
    initialFile: Record<string, unknown>,
    registryAllowedRoots: readonly string[] | undefined
): boolean {
    let changed = false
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
        return {
            ...initialConfig,
            briefingConfig: {
                ...initialConfig.briefingConfig,
                projectRegistry: filterRegistryForNetworkTransport(
                    initialConfig.briefingConfig.projectRegistry,
                    true,
                    cliEnvBaseline.registryAllowedRoots
                ),
            },
        }
    }
    const bc = { ...initialConfig.briefingConfig }
    let changed = seedBriefingProjectRegistryFromFile(
        bc,
        initialFile,
        cliEnvBaseline?.registryAllowedRoots
    )

    const registry = activeProjectRegistry(bc.projectRegistry)
    const rawFileWs = readFileDefaultWorkspaceEntry(initialFile).value
    const fileWs =
        typeof rawFileWs === 'string' && !isForbiddenProjectKey(rawFileWs)
            ? rawFileWs.trim()
            : undefined
    const rawFileProj = readFileDefaultProjectEntry(initialFile).value
    const fileProj = parseFileDefaultProjectNumber(rawFileProj)

    if (bc.defaultWorkspaceId === undefined && fileWs !== undefined) {
        try {
            const paired = pairStoredScope(fileWs, bc.defaultProjectNumber, registry)
            if (paired.workspaceId !== undefined) {
                bc.defaultWorkspaceId = paired.workspaceId
            }
            if (bc.defaultProjectNumber === undefined && typeof paired.projectNumber === 'number') {
                bc.defaultProjectNumber = paired.projectNumber
            }
            changed = true
        } catch {
            // Leave file defaultWorkspaceId unseeded when it conflicts with CLI project_number.
        }
    }

    const cliForcedDefaultSentinel =
        cliEnvBaseline?.defaultWorkspaceId?.trim().toLowerCase() === 'default' &&
        cliEnvBaseline.defaultProjectNumber === undefined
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

    return changed ? { ...initialConfig, briefingConfig: bc } : initialConfig
}

export function buildInitialBaselines(
    initialConfig: DynamicConfig,
    initialFile: Record<string, unknown> | null,
    explicitCliEnvBaseline?: ConfigCliEnvBaseline,
    explicitBriefingOverrides?: Partial<Record<BriefingConfigurableKey, number | boolean>>
): InitialBaselinesResult {
    const { initialBriefingBaseline, briefingKeysFromFile, lastFileBriefingValues } =
        collectBriefingBaselines(
            initialConfig,
            initialFile,
            BRIEFING_CONFIG_KEY_MAP,
            parseBriefingConfigValue,
            explicitBriefingOverrides ?? explicitCliEnvBaseline?.briefingOverrides
        )

    const hasFileCodemode =
        initialFile !== null &&
        'codemodeInternalFullAccess' in initialFile &&
        typeof initialFile['codemodeInternalFullAccess'] === 'boolean'
    const codemodeFromFile =
        hasFileCodemode &&
        initialFile['codemodeInternalFullAccess'] === initialConfig.codemodeInternalFullAccess
    const codemodeBaseline = codemodeFromFile ? false : initialConfig.codemodeInternalFullAccess

    let cliEnvBaseline: ConfigCliEnvBaseline
    let toolFilterFromFile: boolean
    if (explicitCliEnvBaseline !== undefined) {
        cliEnvBaseline = { ...explicitCliEnvBaseline }
        toolFilterFromFile =
            explicitCliEnvBaseline.rawToolFilter === undefined &&
            initialConfig.rawToolFilter !== undefined
    } else if (initialFile !== null) {
        const fromFile = buildFileCliEnvBaseline(initialConfig, initialFile)
        cliEnvBaseline = fromFile.cliEnvBaseline
        toolFilterFromFile = fromFile.toolFilterFromFile
    } else {
        cliEnvBaseline = buildFallbackCliEnvBaseline(initialConfig)
        toolFilterFromFile = false
    }

    const rawInitWs = initialFile !== null ? readFileDefaultWorkspaceEntry(initialFile).value : undefined
    const fileWsId =
        typeof rawInitWs === 'string' && !isForbiddenProjectKey(rawInitWs)
            ? rawInitWs.trim()
            : undefined
    const defaultWorkspaceIdFromFile =
        fileWsId !== undefined &&
        cliEnvBaseline.defaultWorkspaceId === undefined &&
        initialConfig.briefingConfig.defaultWorkspaceId?.trim().toLowerCase() ===
            fileWsId.toLowerCase()

    const fileProjNum =
        initialFile !== null
            ? parseFileDefaultProjectNumber(readFileDefaultProjectEntry(initialFile).value)
            : undefined
    const defaultProjectNumberFromFile =
        fileProjNum !== undefined &&
        cliEnvBaseline.defaultProjectNumber === undefined &&
        initialConfig.briefingConfig.defaultProjectNumber === fileProjNum
    const lastFileNonBriefing = extractInitialFileNonBriefingValues(
        initialFile,
        initialConfig,
        cliEnvBaseline
    )

    return {
        cliEnvBaseline,
        toolFilterFromFile,
        codemodeBaseline,
        initialBriefingBaseline,
        briefingKeysFromFile,
        lastFileBriefingValues,
        lastFileNonBriefing,
        codemodeFromFile,
        defaultWorkspaceIdFromFile,
        defaultProjectNumberFromFile,
    }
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
