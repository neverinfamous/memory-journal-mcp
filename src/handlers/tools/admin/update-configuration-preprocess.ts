import { sameScopeFieldValue } from '../../../codemode/normalizers/project-alias-helpers.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { isRecord } from '../../../utils/type-guards.js'
import {
    coerceBoolString,
    coerceFiniteNumberString,
    coerceIntString,
} from '../schemas/constants-and-primitives.js'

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

function sameConfigScopeValue(
    snakeScope: 'workspace_id' | 'project_number',
    snakeVal: unknown,
    aliasVal: unknown
): boolean {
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

export function normalizeSingleConfigLayer(layer: Record<string, unknown>): Record<string, unknown> {
    const obj: Record<string, unknown> = { ...layer }
    for (const [camelKey, snakeKey] of UPDATE_CONFIG_CAMEL_KEY_MAP) {
        if (!Object.hasOwn(obj, camelKey)) continue
        const camelVal = obj[camelKey]
        const snakeVal = obj[snakeKey]
        if (snakeVal === undefined) {
            if (camelVal !== undefined) obj[snakeKey] = camelVal
            Reflect.deleteProperty(obj, camelKey)
        } else if (
            camelVal === undefined ||
            sameNormalizedConfigAliasValue(snakeKey, snakeVal, camelVal)
        ) {
            Reflect.deleteProperty(obj, camelKey)
        }
    }

    for (const [aliasScope, snakeScope] of [
        ['workspaceId', 'workspace_id'],
        ['workspace', 'workspace_id'],
        ['projectNumber', 'project_number'],
        ['project_id', 'project_number'],
        ['projectId', 'project_number'],
    ] as const) {
        if (!Object.hasOwn(obj, aliasScope)) continue
        const aliasVal = obj[aliasScope]
        const snakeVal = obj[snakeScope]
        const snakeBlank = typeof snakeVal === 'string' && snakeVal.trim() === ''
        const aliasBlank = typeof aliasVal === 'string' && aliasVal.trim() === ''
        if (snakeVal === undefined || (snakeBlank && aliasVal !== undefined && !aliasBlank)) {
            if (aliasVal !== undefined) obj[snakeScope] = aliasVal
            Reflect.deleteProperty(obj, aliasScope)
        } else if (aliasVal === undefined || sameConfigScopeValue(snakeScope, snakeVal, aliasVal)) {
            Reflect.deleteProperty(obj, aliasScope)
        }
    }

    const hasLegacySnake = Object.hasOwn(obj, 'briefing_pr_count')
    const hasLegacyCamel = Object.hasOwn(obj, 'briefingPrCount')
    // [INVARIANT] Conflicting legacy spellings in one layer fail closed (both keys stay so `.strict()`
    // rejects); a legacy value alongside explicit `briefing_prs` still yields to `briefing_prs`,
    // matching CLI/startup precedence.
    const legacyConflict =
        hasLegacySnake &&
        hasLegacyCamel &&
        obj['briefing_pr_count'] !== undefined &&
        obj['briefingPrCount'] !== undefined &&
        !sameNormalizedConfigAliasValue('briefing_prs', obj['briefing_pr_count'], obj['briefingPrCount'])
    if ((hasLegacySnake || hasLegacyCamel) && !legacyConflict) {
        const legacyVal =
            obj['briefing_pr_count'] !== undefined
                ? obj['briefing_pr_count']
                : obj['briefingPrCount']
        if (obj['briefing_prs'] === undefined && legacyVal !== undefined) {
            obj['briefing_prs'] = legacyVal
        }
        if (hasLegacySnake) Reflect.deleteProperty(obj, 'briefing_pr_count')
        if (hasLegacyCamel) Reflect.deleteProperty(obj, 'briefingPrCount')
    }

    if (Object.hasOwn(obj, 'filter')) {
        if (obj['tool_filter'] === undefined) {
            obj['tool_filter'] = obj['filter']
            Reflect.deleteProperty(obj, 'filter')
        } else if (obj['filter'] === undefined || obj['tool_filter'] === obj['filter']) {
            Reflect.deleteProperty(obj, 'filter')
        }
    }

    if ('project_number' in obj) {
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
        if (v !== undefined) merged[k] = v
    }
    return merged
}

export function preprocessUpdateConfig(val: unknown): unknown {
    if (getRequestContext()?.agentHealing === false) return val
    if (!isRecord(val)) return val
    const obj = unwrapAndNormalizeConfigLayers(val)
    for (const key of UPDATE_CONFIG_NOISE_KEYS) {
        if (key in obj) {
            Reflect.deleteProperty(obj, key)
        }
    }
    return obj
}
