import { toSnakeCaseKey } from '../../../codemode/api/key-normalizer.js'
import { sameScopeFieldValue } from '../../../codemode/normalizers/project-alias-helpers.js'
import { ValidationError } from '../../../types/errors.js'
import type { ToolHandlerConfig } from '../../../types/index.js'
import { ConfigManager } from '../../../utils/config-manager.js'
import {
    parseFileDefaultProjectNumber,
    readFileDefaultProjectEntry,
    readFileDefaultWorkspaceEntry,
} from '../../../utils/config-manager-helpers.js'
import {
    findSlugEquivalentKeyConflict,
    hasHiddenProjectNumberConflict,
    isForbiddenProjectKey,
    stripRemovedNetworkDefaultScope,
} from '../../../utils/project-registry-guards.js'
import {
    readProjectRegistryFile,
    resolveRegistryConfigPath,
} from '../../../utils/registry-config-file.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { isRecord } from '../../../utils/type-guards.js'
import {
    activeProjectRegistry,
    isUntaintedBlankString,
    MAX_WORKSPACE_ID_LENGTH,
    pairStoredScope,
    PROJECT_KEY_CONTROL_CHAR_RE,
} from '../../../utils/write-scope.js'
import {
    coerceBoolString,
    coerceFiniteNumberString,
    coerceIntString,
} from '../schemas/constants-and-primitives.js'
import { readRegistryObject } from './project-read-tools.js'
import {
    filterValidDiskRegistry,
    omitRegistryEntries,
} from './project-registry-merge.js'

const BRIEFING_BOOLEAN_SNAKE_KEYS = new Set([
    'briefing_insights',
    'briefing_include_team',
    'briefing_pr_status',
    'briefing_workflow_status',
    'briefing_copilot',
    'briefing_graph',
])

function sameNormalizedConfigAliasValue(
    snakeKey: string,
    snakeVal: unknown,
    camelVal: unknown
): boolean {
    if (Object.is(snakeVal, camelVal)) return true
    if (snakeKey === 'tool_filter') {
        return typeof snakeVal === 'string' && typeof camelVal === 'string' && snakeVal.trim() === camelVal.trim()
    }
    if (snakeKey === 'briefing_importance_threshold') {
        return Object.is(coerceFiniteNumberString(snakeVal), coerceFiniteNumberString(camelVal))
    }
    if (BRIEFING_BOOLEAN_SNAKE_KEYS.has(snakeKey)) {
        return Object.is(coerceBoolString(snakeVal), coerceBoolString(camelVal))
    }
    return Object.is(coerceIntString(snakeVal), coerceIntString(camelVal))
}

const UPDATE_CONFIG_CAMEL_KEY_MAP: readonly (readonly [string, string])[] = [
    ['toolFilter', 'tool_filter'],
    ['briefingEntries', 'briefing_entries'],
    ['briefingCommits', 'briefing_commits'],
    ['briefingImportanceThreshold', 'briefing_importance_threshold'],
    ['briefingInsights', 'briefing_insights'],
    ['briefingSummaries', 'briefing_summaries'],
    ['briefingIncludeTeam', 'briefing_include_team'],
    ['briefingIssues', 'briefing_issues'],
    ['briefingPrs', 'briefing_prs'],
    ['briefingPrStatus', 'briefing_pr_status'],
    ['briefingMilestones', 'briefing_milestones'],
    ['briefingWorkflows', 'briefing_workflows'],
    ['briefingWorkflowStatus', 'briefing_workflow_status'],
    ['briefingCopilot', 'briefing_copilot'],
    ['briefingGraph', 'briefing_graph'],
]

const UPDATE_CONFIG_NOISE_KEYS = [
    'mcp_servers',
    'mcpServers',
    'servers',
    'session_id',
    'update_notes',
    'notes',
    'title',
    'content',
    'tags',
    'description',
    'target',
    'scope',
    'action',
    'mode',
    'type',
    'name',
    'target_user',
    'params',
    'input',
    'args',
    'entry_type',
    'entryType',
    'category',
    'metadata',
    'context',
] as const

function parseConfigProjectNumberString(raw: string): number | undefined {
    const pMatch = /^(?:#|p-?)?([1-9]\d*)$/i.exec(raw.trim())
    if (pMatch?.[1] === undefined) return undefined
    const parsed = Number(pMatch[1])
    return Number.isSafeInteger(parsed) ? parsed : undefined
}

function normalizeConfigProjectNumber(obj: Record<string, unknown>): void {
    const raw = obj['project_number']
    if (typeof raw !== 'string') return
    const parsed = parseConfigProjectNumberString(raw)
    if (parsed !== undefined) {
        obj['project_number'] = parsed
    }
}

function isTaintedWorkspaceString(val: unknown): boolean {
    return (
        typeof val === 'string' &&
        (val.length > MAX_WORKSPACE_ID_LENGTH || PROJECT_KEY_CONTROL_CHAR_RE.test(val))
    )
}

function sameConfigScopeValue(
    snakeScope: 'workspace_id' | 'project_number',
    snakeVal: unknown,
    aliasVal: unknown
): boolean {
    if (
        snakeScope === 'workspace_id' &&
        (isTaintedWorkspaceString(snakeVal) || isTaintedWorkspaceString(aliasVal))
    ) {
        return false
    }
    if (sameScopeFieldValue(snakeScope, snakeVal, aliasVal)) return true
    if (snakeScope !== 'project_number') return false
    const leftNum =
        typeof snakeVal === 'number'
            ? snakeVal
            : typeof snakeVal === 'string'
              ? parseConfigProjectNumberString(snakeVal)
              : undefined
    const rightNum =
        typeof aliasVal === 'number'
            ? aliasVal
            : typeof aliasVal === 'string'
              ? parseConfigProjectNumberString(aliasVal)
              : undefined
    return leftNum !== undefined && leftNum === rightNum
}

const UPDATE_CONFIG_SNAKE_TARGETS = new Set(UPDATE_CONFIG_CAMEL_KEY_MAP.map(([, snakeKey]) => snakeKey))

// [INVARIANT] Conflicting aliases stamp `'__conflicting_config_alias__'` so downstream `.strict()` Zod schemas fail closed.
function reconcileDynamicConfigKeyAliases(obj: Record<string, unknown>): void {
    const legacyPrKeys: string[] = []
    for (const k of Object.keys(obj)) {
        const snakeKey = toSnakeCaseKey(k)
        if (snakeKey === 'briefing_pr_count') {
            legacyPrKeys.push(k)
            continue
        }
        const configTarget =
            snakeKey === 'filter'
                ? 'tool_filter'
                : UPDATE_CONFIG_SNAKE_TARGETS.has(snakeKey)
                  ? snakeKey
                  : undefined
        if (configTarget !== undefined && k !== configTarget) {
            const aliasVal = obj[k]
            const snakeVal = obj[configTarget]
            if (snakeVal === undefined) {
                if (aliasVal !== undefined) obj[configTarget] = aliasVal
                Reflect.deleteProperty(obj, k)
            } else if (aliasVal === undefined || sameNormalizedConfigAliasValue(configTarget, snakeVal, aliasVal)) {
                Reflect.deleteProperty(obj, k)
            } else {
                obj['__conflicting_config_alias__'] = k
            }
            continue
        }
        const snakeScope =
            snakeKey === 'workspace_id' || snakeKey === 'workspace'
                ? 'workspace_id'
                : snakeKey === 'project_number' || snakeKey === 'project_id'
                  ? 'project_number'
                  : undefined
        if (snakeScope !== undefined && k !== snakeScope) {
            const aliasVal = obj[k]
            const snakeVal = obj[snakeScope]
            const snakeBlank = isUntaintedBlankString(snakeVal)
            const aliasBlank = isUntaintedBlankString(aliasVal)
            const aliasTainted = snakeScope === 'workspace_id' && isTaintedWorkspaceString(aliasVal)
            if (snakeVal === undefined || (snakeBlank && aliasVal !== undefined && !aliasBlank && !aliasTainted)) {
                if (aliasVal !== undefined) obj[snakeScope] = aliasVal
                Reflect.deleteProperty(obj, k)
            } else if (aliasVal === undefined || sameConfigScopeValue(snakeScope, snakeVal, aliasVal)) {
                Reflect.deleteProperty(obj, k)
            } else {
                obj['__conflicting_config_alias__'] = k
            }
        }
    }
    if (legacyPrKeys.length === 0) return
    const definedLegacyVals = legacyPrKeys.map((k) => obj[k]).filter((v) => v !== undefined)
    const firstLegacy = definedLegacyVals[0]
    const legacyConflict =
        firstLegacy !== undefined &&
        definedLegacyVals.some((v) => !sameNormalizedConfigAliasValue('briefing_prs', firstLegacy, v))
    const prsConflict =
        obj['briefing_prs'] !== undefined &&
        firstLegacy !== undefined &&
        !sameNormalizedConfigAliasValue('briefing_prs', obj['briefing_prs'], firstLegacy)
    if (!legacyConflict && !prsConflict) {
        if (obj['briefing_prs'] === undefined && firstLegacy !== undefined) {
            obj['briefing_prs'] = firstLegacy
        }
        for (const k of legacyPrKeys) Reflect.deleteProperty(obj, k)
    } else {
        obj['__conflicting_config_alias__'] = legacyPrKeys[0]
    }
}

export function normalizeSingleConfigLayer(layer: Record<string, unknown>): Record<string, unknown> {
    const obj: Record<string, unknown> = { ...layer }
    reconcileDynamicConfigKeyAliases(obj)

    if (Object.hasOwn(obj, 'project_number')) {
        normalizeConfigProjectNumber(obj)
    }
    return obj
}

/**
 * Unwraps nested `config: { ... }` by normalizing the nested layer and top-level layer
 * independently first so explicit top-level keys (in any alias spelling) always win over
 * nested `config` keys while intra-layer conflicts inside either layer remain intact and fail closed.
 */
export function unwrapAndNormalizeConfigLayers(rawObj: Record<string, unknown>): Record<string, unknown> {
    if (!isRecord(rawObj['config'])) {
        return normalizeSingleConfigLayer(rawObj)
    }
    const topWithoutConfig: Record<string, unknown> = { ...rawObj }
    Reflect.deleteProperty(topWithoutConfig, 'config')
    const normalizedNested = normalizeSingleConfigLayer(rawObj['config'])
    const normalizedTop = normalizeSingleConfigLayer(topWithoutConfig)

    const merged: Record<string, unknown> = { ...normalizedNested }
    for (const [k, v] of Object.entries(normalizedTop)) {
        if (v !== undefined) {
            Object.defineProperty(merged, k, {
                value: v,
                enumerable: true,
                writable: true,
                configurable: true,
            })
        }
    }
    return merged
}

export function preprocessUpdateConfig(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    const obj = unwrapAndNormalizeConfigLayers(val)
    for (const key of UPDATE_CONFIG_NOISE_KEYS) {
        if (Object.hasOwn(obj, key)) {
            Reflect.deleteProperty(obj, key)
        }
    }
    return obj
}

export function assertNoHiddenScopeCollision(
    hiddenRegistry: ToolHandlerConfig['projectRegistry'],
    workspaceId: string | undefined,
    projectNumber: number | null | undefined
): void {
    if (hiddenRegistry === undefined) return
    if (
        workspaceId !== undefined &&
        (Object.hasOwn(hiddenRegistry, workspaceId) ||
            findSlugEquivalentKeyConflict(hiddenRegistry, workspaceId) !== undefined)
    ) {
        throw new ValidationError('workspace_id conflicts with a restricted host project entry.')
    }
    if (
        typeof projectNumber === 'number' &&
        hasHiddenProjectNumberConflict(hiddenRegistry, projectNumber)
    ) {
        throw new ValidationError(
            `project_number ${String(projectNumber)} is already assigned to a restricted host project.`
        )
    }
}

function pairNetworkDiskScopeOrRedact(
    workspaceId: string | undefined,
    projectNumber: number | null | undefined,
    visibleDiskReg: Record<string, ToolHandlerConfig['projectRegistry'] extends Record<string, infer V> | undefined ? V : never>,
    structuralDiskReg: Record<string, ToolHandlerConfig['projectRegistry'] extends Record<string, infer V> | undefined ? V : never>
): void {
    const pairedProjNum = typeof projectNumber === 'number' ? projectNumber : undefined
    pairStoredScope(workspaceId, pairedProjNum, activeProjectRegistry(visibleDiskReg, false))
    try {
        pairStoredScope(
            workspaceId,
            pairedProjNum,
            activeProjectRegistry(structuralDiskReg, false)
        )
    } catch (err) {
        if (err instanceof ValidationError) {
            throw new ValidationError(
                'workspace_id or project_number conflicts with a restricted host project entry.'
            )
        }
        throw err
    }
}

// [BOUNDARY] Direct collisions with restricted host projects throw ValidationError; returning false keeps the override in memory without disk writes.
export function validateNetworkDiskScopePersistence(
    configManager: unknown,
    config: ToolHandlerConfig,
    paired: { workspaceId?: string | undefined; projectNumber?: number | null | undefined }
): boolean {
    if (configManager instanceof ConfigManager) {
        const mgrConflict = configManager.findHiddenNetworkScopeConflict(
            paired.workspaceId,
            paired.projectNumber
        )
        if (mgrConflict !== undefined) {
            if (mgrConflict.kind === 'workspace_id') {
                throw new ValidationError('workspace_id conflicts with a restricted host project entry.')
            }
            throw new ValidationError(
                `project_number ${String(mgrConflict.projectNumber ?? paired.projectNumber)} is already assigned to a restricted host project.`
            )
        }
    }

    const fromMgr =
        configManager instanceof ConfigManager ? configManager.getConfigFilePath() : undefined
    const hasEnvCfg = (process.env['MEMORY_JOURNAL_CONFIG']?.trim() ?? '') !== ''
    const cfgPath =
        fromMgr !== undefined && fromMgr.trim() !== ''
            ? fromMgr
            : hasEnvCfg
              ? resolveRegistryConfigPath(undefined)
              : undefined
    if (cfgPath === undefined || cfgPath.trim() === '') return false
    const diskConfig = readProjectRegistryFile(cfgPath).config
    const rawDiskReg = readRegistryObject(diskConfig['projectRegistry'])
    const structuralDiskReg = filterValidDiskRegistry(rawDiskReg, undefined, true) ?? {}
    const visibleDiskReg = filterValidDiskRegistry(structuralDiskReg, config.allowedIoRoots ?? []) ?? {}
    const hiddenDiskReg = omitRegistryEntries(structuralDiskReg, Object.keys(visibleDiskReg), [], true)
    assertNoHiddenScopeCollision(hiddenDiskReg, paired.workspaceId, paired.projectNumber)
    const wsEntry = readFileDefaultWorkspaceEntry(diskConfig)
    const diskDefaultWs =
        typeof wsEntry.value === 'string' &&
        !isForbiddenProjectKey(wsEntry.value) &&
        wsEntry.value.trim() !== ''
            ? wsEntry.value.trim()
            : undefined
    const diskDefaultProj = parseFileDefaultProjectNumber(
        readFileDefaultProjectEntry(diskConfig).value
    )
    if (
        configManager instanceof ConfigManager &&
        configManager.findHiddenNetworkScopeConflict(diskDefaultWs, diskDefaultProj) !== undefined
    ) {
        return false
    }
    const strippedDisk = stripRemovedNetworkDefaultScope(
        structuralDiskReg,
        visibleDiskReg,
        diskDefaultWs,
        diskDefaultProj
    )
    if (
        strippedDisk.defaultWorkspaceId !== diskDefaultWs ||
        strippedDisk.defaultProjectNumber !== diskDefaultProj
    ) {
        return false
    }
    pairNetworkDiskScopeOrRedact(
        paired.workspaceId,
        paired.projectNumber,
        visibleDiskReg,
        structuralDiskReg
    )
    return true
}
