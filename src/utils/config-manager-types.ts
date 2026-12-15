/**
 * [INTENT] Shared immutable 3-layer types, `BRIEFING_CONFIG_KEY_MAP`, and primitive
 * config-file parsers for `ConfigManager`.
 */

import type { ToolFilterConfig } from '../filtering/tool-filter.js'
import {
    DEFAULT_BRIEFING_CONFIG,
    MAX_BRIEFING_COUNT,
    type BriefingConfig,
} from '../handlers/resources/briefing-config.js'
import type { ProjectRegistryEntry } from '../types/index.js'
import { areAuditMatchersEqual, isForbiddenProjectKey } from './project-registry-guards.js'
import { parsePositiveProjectNumber } from './safe-positive-int.js'
import { MAX_WORKSPACE_ID_LENGTH, PROJECT_KEY_CONTROL_CHAR_RE } from './workspace-registry-paths.js'

export interface DynamicConfig {
    rawToolFilter: string | undefined
    toolFilterConfig?: ToolFilterConfig | null | undefined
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

export interface MutatedConfigFields {
    rawToolFilter?: boolean
    codemodeInternalFullAccess?: boolean
    defaultWorkspaceId?: boolean
    defaultProjectNumber?: boolean
    briefingKeys?: readonly BriefingConfigurableKey[]
}

export interface UpdateConfigOptions {
    mutatedFields?: MutatedConfigFields
    /** Preserve newly applied in-memory scope when disk scope persistence was intentionally skipped on network transport. */
    preserveInMemoryScope?: boolean
    /** Whether `project-tools` itself rewrote on-disk defaults via `applyDefaultsChange`. */
    syncedDiskDefaultsChanged?: boolean
    syncedDiskProjectRegistry?: unknown
    syncedDiskConfig?: Record<string, unknown>
}

export type StructuralRegistryEntry = ProjectRegistryEntry & {
    id?: number | undefined
    description?: string | undefined
}

export interface ScopePair {
    readonly workspaceId: string | undefined
    readonly projectNumber: number | undefined
}

export type FieldSource<T> =
    | { readonly kind: 'baseline' }
    | { readonly kind: 'disk' }
    | { readonly kind: 'cleared' }
    | { readonly kind: 'runtime'; readonly value: T }

export interface ScopeActiveSource {
    readonly ws: FieldSource<string | undefined>
    readonly proj: FieldSource<number | undefined>
}

export type BriefingSourceMap = Readonly<Record<BriefingConfigurableKey, FieldSource<number | boolean>>>

export interface CliEnvLayer {
    readonly rawToolFilter: string | undefined
    readonly codemodeInternalFullAccess: boolean | undefined
    readonly initialCodemodeFullAccess: boolean
    readonly briefingBaseline: Readonly<BriefingBaselineMap>
    readonly unfilteredScope: ScopePair
    readonly unfilteredProjectRegistry: Record<string, StructuralRegistryEntry> | undefined
    readonly registryAllowedRoots: readonly string[] | undefined
}

export interface DiskLayer {
    readonly present: boolean
    readonly toolFilter: string | undefined
    readonly codemodeInternalFullAccess: boolean | undefined
    readonly briefingValues: ReadonlyMap<BriefingConfigurableKey, number | boolean>
    readonly rawScope: ScopePair
    readonly unfilteredProjectRegistry: Record<string, StructuralRegistryEntry> | undefined
}

export interface RuntimeOverrideLayer {
    readonly runtimeVisibleRegistry: Record<string, StructuralRegistryEntry> | undefined
    readonly omittedVisibleCliKeys: ReadonlySet<string>
    readonly omittedVisibleCliNumbers: ReadonlySet<number>
    readonly baseBriefingExtras: Readonly<
        Pick<
            BriefingConfig,
            'rulesFilePath' | 'skillsDirPath' | 'workflowSummary' | 'allowedIoRoots' | 'instructionLevel'
        >
    >
    readonly toolFilterConfigOverride: ToolFilterConfig | null | undefined
}

export interface ActiveFieldSources {
    readonly toolFilter: FieldSource<string | undefined>
    readonly codemode: FieldSource<boolean | undefined>
    readonly briefing: BriefingSourceMap
    readonly scope: ScopeActiveSource
}

export interface ConfigState {
    readonly cliEnv: CliEnvLayer
    readonly disk: DiskLayer
    readonly runtime: RuntimeOverrideLayer
    readonly active: ActiveFieldSources
}

export interface ReloadWarning {
    readonly message: string
    readonly meta?: Record<string, unknown> | undefined
}

/** Config-file keys that map onto `BriefingConfig` fields, with expected value type and optional aliases. */
export const BRIEFING_CONFIG_KEY_MAP: Readonly<
    Record<string, { target: BriefingConfigurableKey; kind: BriefingValueKind; aliases?: readonly string[] }>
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

export function parseBriefingConfigValue(value: unknown, kind: BriefingValueKind): number | boolean | undefined {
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
        return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_BRIEFING_COUNT ? parsed : undefined
    }
    return undefined
}

export function parseFileDefaultProjectNumber(raw: unknown): number | undefined {
    if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? raw : undefined
    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!/^p?[1-9]\d*$/i.test(trimmed)) return undefined
        return parsePositiveProjectNumber(trimmed.replace(/^p/i, ''))
    }
    return undefined
}

export function readFileDefaultWorkspaceEntry(file: Record<string, unknown>): { present: boolean; value: unknown } {
    if (Object.hasOwn(file, 'defaultWorkspaceId') && file['defaultWorkspaceId'] !== undefined && file['defaultWorkspaceId'] !== null) {
        return { present: true, value: file['defaultWorkspaceId'] }
    }
    if (Object.hasOwn(file, 'workspace') && file['workspace'] !== undefined && file['workspace'] !== null) {
        return { present: true, value: file['workspace'] }
    }
    return { present: false, value: undefined }
}

export function readFileDefaultProjectEntry(file: Record<string, unknown>): { present: boolean; value: unknown } {
    if (Object.hasOwn(file, 'defaultProjectNumber') && file['defaultProjectNumber'] !== undefined && file['defaultProjectNumber'] !== null) {
        return { present: true, value: file['defaultProjectNumber'] }
    }
    if (Object.hasOwn(file, 'defaultProject') && file['defaultProject'] !== undefined && file['defaultProject'] !== null) {
        return { present: true, value: file['defaultProject'] }
    }
    return { present: false, value: undefined }
}

export function readBriefingConfigEntry(
    obj: Record<string, unknown>,
    primaryKey: string,
    aliases?: readonly string[]
): { key: string; value: unknown } | undefined {
    if (Object.hasOwn(obj, primaryKey) && obj[primaryKey] !== undefined && obj[primaryKey] !== null) {
        return { key: primaryKey, value: obj[primaryKey] }
    }
    for (const alias of aliases ?? []) {
        if (Object.hasOwn(obj, alias) && obj[alias] !== undefined && obj[alias] !== null) {
            return { key: alias, value: obj[alias] }
        }
    }
    return undefined
}

export function buildDefaultBriefingBaseline(): BriefingBaselineMap {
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

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function resolveStructuralEntryNum(entry: StructuralRegistryEntry): number | undefined {
    if (typeof entry.project_number === 'number') return entry.project_number
    return typeof entry.id === 'number' ? entry.id : undefined
}

function areStringArraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
    if (a === b) return true
    if (a === undefined || b === undefined) return false
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false
    }
    return true
}

/**
 * Deterministic structural comparison over own non-prototype keys (`path`, `project_number ?? id`,
 * `description`, `audit_profile`, `audit_matchers`) without `JSON.stringify` allocation or key-order sensitivity.
 */
export function areProjectRegistriesEqual(
    a: Readonly<Record<string, StructuralRegistryEntry>> | undefined,
    b: Readonly<Record<string, StructuralRegistryEntry>> | undefined
): boolean {
    if (a === b) return true
    if (a === undefined || b === undefined) return false
    let aCount = 0
    for (const k in a) {
        if (!Object.hasOwn(a, k) || PROTO_KEYS.has(k)) continue
        aCount++
        if (!Object.hasOwn(b, k)) return false
        const va = a[k]
        const vb = b[k]
        if (va === vb) continue
        if (va === undefined || vb === undefined) return false
        if (va.path !== vb.path) return false
        if (resolveStructuralEntryNum(va) !== resolveStructuralEntryNum(vb)) return false
        if (va.description !== vb.description) return false
        if (!areStringArraysEqual(va.audit_profile, vb.audit_profile)) return false
        if (!areAuditMatchersEqual(va.audit_matchers, vb.audit_matchers)) return false
    }
    let bCount = 0
    for (const k in b) {
        if (Object.hasOwn(b, k) && !PROTO_KEYS.has(k)) bCount++
    }
    return aCount === bCount
}

export function sanitizeValidWorkspaceString(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim()
    if (
        trimmed === '' ||
        trimmed === '*' ||
        raw.length > MAX_WORKSPACE_ID_LENGTH ||
        PROJECT_KEY_CONTROL_CHAR_RE.test(raw) ||
        isForbiddenProjectKey(raw)
    ) {
        return undefined
    }
    return trimmed
}
