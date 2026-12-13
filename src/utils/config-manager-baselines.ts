import { validateProjectRegistryObject } from '../cli/server-options-parsers.js'
import { MAX_BRIEFING_COUNT } from '../handlers/resources/briefing-config.js'
import { DEFAULT_BRIEFING_CONFIG } from '../handlers/resources/shared.js'
import { isForbiddenProjectKey } from './project-registry-guards.js'
import { parsePositiveProjectNumber } from './safe-positive-int.js'
import type {
    BriefingBaselineMap,
    BriefingConfigurableKey,
    BriefingValueKind,
    ConfigCliEnvBaseline,
    DynamicConfig,
    InitialBaselinesResult,
    LastFileScopeAndFilterValues,
} from './config-manager-helpers.js'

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

/** Parse canonical positive project numbers from config files (accepting both numeric `5` and `"5"` / `"p5"`). */
export function parseFileDefaultProjectNumber(raw: unknown): number | undefined {
    if (typeof raw === 'number') {
        return Number.isSafeInteger(raw) && raw > 0 ? raw : undefined
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!/^p?[1-9]\d*$/i.test(trimmed)) return undefined
        return parsePositiveProjectNumber(trimmed.replace(/^p/i, ''))
    }
    return undefined
}

/** Read raw default workspace entry from a config file (`defaultWorkspaceId` beats legacy `workspace`). */
export function readFileDefaultWorkspaceEntry(
    file: Record<string, unknown>
): { present: boolean; value: unknown } {
    if ('defaultWorkspaceId' in file && file['defaultWorkspaceId'] !== undefined && file['defaultWorkspaceId'] !== null) {
        return { present: true, value: file['defaultWorkspaceId'] }
    }
    if ('workspace' in file && file['workspace'] !== undefined && file['workspace'] !== null) {
        return { present: true, value: file['workspace'] }
    }
    return { present: false, value: undefined }
}

/** Read raw default project entry from a config file (`defaultProjectNumber` beats alias `defaultProject`). */
export function readFileDefaultProjectEntry(
    file: Record<string, unknown>
): { present: boolean; value: unknown } {
    if ('defaultProjectNumber' in file && file['defaultProjectNumber'] !== undefined && file['defaultProjectNumber'] !== null) {
        return { present: true, value: file['defaultProjectNumber'] }
    }
    if ('defaultProject' in file && file['defaultProject'] !== undefined && file['defaultProject'] !== null) {
        return { present: true, value: file['defaultProject'] }
    }
    return { present: false, value: undefined }
}

export function extractInitialFileNonBriefingValues(
    initialFile: Record<string, unknown> | null,
    _initialConfig: DynamicConfig,
    _cliEnvBaseline: ConfigCliEnvBaseline
): LastFileScopeAndFilterValues {
    if (initialFile === null) {
        return {
            toolFilter: undefined,
            codemodeInternalFullAccess: undefined,
            defaultWorkspaceId: undefined,
            defaultProjectNumber: undefined,
            projectRegistryJson: undefined,
            projectRegistryFromFile: false,
        }
    }
    const toolFilter =
        typeof initialFile['toolFilter'] === 'string' && initialFile['toolFilter'].trim() !== ''
            ? initialFile['toolFilter']
            : undefined
    const codemodeInternalFullAccess =
        typeof initialFile['codemodeInternalFullAccess'] === 'boolean'
            ? initialFile['codemodeInternalFullAccess']
            : undefined
    const wsEntry = readFileDefaultWorkspaceEntry(initialFile)
    const defaultWorkspaceId =
        typeof wsEntry.value === 'string' &&
        !isForbiddenProjectKey(wsEntry.value) &&
        wsEntry.value.trim() !== ''
            ? wsEntry.value.trim()
            : undefined
    const defaultProjectNumber = parseFileDefaultProjectNumber(
        readFileDefaultProjectEntry(initialFile).value
    )
    let projectRegistryJson: string | undefined
    if (
        'projectRegistry' in initialFile &&
        initialFile['projectRegistry'] !== undefined &&
        initialFile['projectRegistry'] !== null
    ) {
        try {
            const validated = validateProjectRegistryObject(initialFile['projectRegistry'])
            if (validated !== undefined) {
                projectRegistryJson = JSON.stringify(validated)
            }
        } catch {
            // Invalid startup file registry is already logged during seedInitialBriefingScopeFromFile
        }
    }
    const projectRegistryFromFile = projectRegistryJson !== undefined
    return {
        toolFilter,
        codemodeInternalFullAccess,
        defaultWorkspaceId,
        defaultProjectNumber,
        projectRegistryJson,
        projectRegistryFromFile,
    }
}

/** Look up a briefing config entry by primary file key (`briefingPrs`) before legacy aliases (`briefingPrCount`). */
export function readBriefingConfigEntry(
    obj: Record<string, unknown>,
    primaryKey: string,
    aliases?: readonly string[]
): { key: string; value: unknown } | undefined {
    if (Object.hasOwn(obj, primaryKey) && obj[primaryKey] !== undefined && obj[primaryKey] !== null) {
        return { key: primaryKey, value: obj[primaryKey] }
    }
    if (aliases !== undefined) {
        for (const alias of aliases) {
            if (Object.hasOwn(obj, alias) && obj[alias] !== undefined && obj[alias] !== null) {
                return { key: alias, value: obj[alias] }
            }
        }
    }
    return undefined
}

export type BriefingKeyMapping = Readonly<
    Record<
        string,
        {
            target: BriefingConfigurableKey
            kind: BriefingValueKind
            aliases?: readonly string[]
        }
    >
>

function buildDefaultBriefingBaseline(): BriefingBaselineMap {
    return {
        commitCount: DEFAULT_BRIEFING_CONFIG.commitCount ?? 3,
        entryCount: DEFAULT_BRIEFING_CONFIG.entryCount ?? 3,
        summaryCount: DEFAULT_BRIEFING_CONFIG.summaryCount ?? 1,
        includeTeam: DEFAULT_BRIEFING_CONFIG.includeTeam ?? false,
        issueCount: DEFAULT_BRIEFING_CONFIG.issueCount ?? 0,
        prCount: DEFAULT_BRIEFING_CONFIG.prCount ?? 0,
        prStatusBreakdown: DEFAULT_BRIEFING_CONFIG.prStatusBreakdown ?? false,
        milestoneCount: DEFAULT_BRIEFING_CONFIG.milestoneCount ?? 3,
        workflowCount: DEFAULT_BRIEFING_CONFIG.workflowCount ?? 0,
        workflowStatusBreakdown: DEFAULT_BRIEFING_CONFIG.workflowStatusBreakdown ?? false,
        copilotReviews: DEFAULT_BRIEFING_CONFIG.copilotReviews ?? false,
        briefingImportanceThreshold: DEFAULT_BRIEFING_CONFIG.briefingImportanceThreshold ?? 0.3,
        graphPivots: DEFAULT_BRIEFING_CONFIG.graphPivots ?? true,
        insights: DEFAULT_BRIEFING_CONFIG.insights ?? true,
    }
}

/** Collect initial briefing key baselines, file provenance, and initial valid file values. */
export function collectBriefingBaselines(
    initialConfig: DynamicConfig,
    initialFile: Record<string, unknown> | null,
    keyMap: BriefingKeyMapping,
    parseValue: (value: unknown, kind: BriefingValueKind) => number | boolean | undefined,
    explicitBriefingOverrides?: Partial<Record<BriefingConfigurableKey, number | boolean>>
): {
    initialBriefingBaseline: BriefingBaselineMap
    briefingKeysFromFile: Set<BriefingConfigurableKey>
    lastFileBriefingValues: Map<BriefingConfigurableKey, number | boolean>
} {
    const initialBriefingBaseline: BriefingBaselineMap = { ...buildDefaultBriefingBaseline() }
    const briefingKeysFromFile = new Set<BriefingConfigurableKey>()
    const lastFileBriefingValues = new Map<BriefingConfigurableKey, number | boolean>()

    for (const [fileKey, { target, kind, aliases }] of Object.entries(keyMap)) {
        const match =
            initialFile !== null
                ? readBriefingConfigEntry(initialFile, fileKey, aliases)
                : undefined
        const parsedFileVal = match !== undefined ? parseValue(match.value, kind) : undefined
        if (parsedFileVal !== undefined) {
            lastFileBriefingValues.set(target, parsedFileVal)
        }
        const explicitOverride = explicitBriefingOverrides?.[target]
        const curVal = initialConfig.briefingConfig[target]
        const fromFile =
            explicitOverride === undefined &&
            parsedFileVal !== undefined &&
            parsedFileVal === curVal
        if (fromFile) {
            briefingKeysFromFile.add(target)
        } else {
            const parsedOverride =
                explicitOverride !== undefined ? parseValue(explicitOverride, kind) : undefined
            const parsedCur = curVal !== undefined ? parseValue(curVal, kind) : undefined
            if (parsedOverride !== undefined) {
                initialBriefingBaseline[target] = parsedOverride
            } else if (parsedCur !== undefined) {
                initialBriefingBaseline[target] = parsedCur
            }
        }
    }

    return { initialBriefingBaseline, briefingKeysFromFile, lastFileBriefingValues }
}

/** Compute the CLI/env baseline when a startup config file was present. */
export function buildFileCliEnvBaseline(
    initialConfig: DynamicConfig,
    initialFile: Record<string, unknown>
): { cliEnvBaseline: ConfigCliEnvBaseline; toolFilterFromFile: boolean } {
    const fileToolFilter =
        typeof initialFile['toolFilter'] === 'string' && initialFile['toolFilter'].trim() !== ''
            ? initialFile['toolFilter']
            : undefined
    const toolFilterFromFile =
        fileToolFilter !== undefined && initialConfig.rawToolFilter === fileToolFilter
    const fileProjNum = parseFileDefaultProjectNumber(readFileDefaultProjectEntry(initialFile).value)
    const rawFileWs = readFileDefaultWorkspaceEntry(initialFile).value
    const fileWsId =
        typeof rawFileWs === 'string' && !isForbiddenProjectKey(rawFileWs)
            ? rawFileWs.trim()
            : undefined
    const wsCameFromFile =
        fileWsId !== undefined &&
        initialConfig.briefingConfig.defaultWorkspaceId?.trim().toLowerCase() ===
            fileWsId.toLowerCase()
    const fileRegistry =
        typeof initialFile['projectRegistry'] === 'object' &&
        initialFile['projectRegistry'] !== null &&
        !Array.isArray(initialFile['projectRegistry'])
            ? initialFile['projectRegistry']
            : undefined
    return {
        cliEnvBaseline: {
            ...(!toolFilterFromFile && initialConfig.rawToolFilter !== undefined
                ? { rawToolFilter: initialConfig.rawToolFilter }
                : {}),
            ...(initialConfig.briefingConfig.defaultProjectNumber !== undefined &&
            initialConfig.briefingConfig.defaultProjectNumber !== fileProjNum
                ? { defaultProjectNumber: initialConfig.briefingConfig.defaultProjectNumber }
                : {}),
            ...(initialConfig.briefingConfig.defaultWorkspaceId !== undefined && !wsCameFromFile
                ? { defaultWorkspaceId: initialConfig.briefingConfig.defaultWorkspaceId }
                : {}),
            ...(initialConfig.briefingConfig.projectRegistry !== undefined &&
            JSON.stringify(initialConfig.briefingConfig.projectRegistry) !==
                JSON.stringify(fileRegistry)
                ? { projectRegistry: initialConfig.briefingConfig.projectRegistry }
                : {}),
        },
        toolFilterFromFile,
    }
}

/** Build the CLI/env baseline when no startup config file existed. */
export function buildFallbackCliEnvBaseline(initialConfig: DynamicConfig): ConfigCliEnvBaseline {
    const rawDefWs = initialConfig.briefingConfig.defaultWorkspaceId
    const rawWs = rawDefWs?.trim()
    const validWs =
        rawDefWs !== undefined &&
        rawWs !== undefined &&
        rawWs !== '' &&
        !isForbiddenProjectKey(rawDefWs)
            ? rawWs
            : undefined
    return {
        ...(initialConfig.rawToolFilter !== undefined
            ? { rawToolFilter: initialConfig.rawToolFilter }
            : {}),
        ...(initialConfig.briefingConfig.defaultProjectNumber !== undefined
            ? { defaultProjectNumber: initialConfig.briefingConfig.defaultProjectNumber }
            : {}),
        ...(validWs !== undefined ? { defaultWorkspaceId: validWs } : {}),
        ...(initialConfig.briefingConfig.projectRegistry !== undefined
            ? { projectRegistry: initialConfig.briefingConfig.projectRegistry }
            : {}),
    }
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
