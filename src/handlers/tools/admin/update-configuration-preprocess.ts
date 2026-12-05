import { sameScopeFieldValue } from '../../../codemode/normalizers/project-alias-helpers.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { isRecord } from '../../../utils/type-guards.js'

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
] as const

function normalizeConfigProjectNumber(obj: Record<string, unknown>): void {
    const raw = obj['project_number']
    if (typeof raw !== 'string') return
    const pMatch = /^(?:#|p-?)?([1-9]\d*)$/i.exec(raw.trim())
    if (pMatch?.[1] === undefined) return
    const parsed = Number(pMatch[1])
    if (Number.isSafeInteger(parsed)) {
        obj['project_number'] = parsed
    }
}

export function normalizeSingleConfigLayer(layer: Record<string, unknown>): Record<string, unknown> {
    const obj: Record<string, unknown> = { ...layer }
    for (const [camelKey, snakeKey] of UPDATE_CONFIG_CAMEL_KEY_MAP) {
        if (!Object.hasOwn(obj, camelKey)) continue
        if (obj[snakeKey] === undefined && obj[camelKey] !== undefined) {
            obj[snakeKey] = obj[camelKey]
        }
        Reflect.deleteProperty(obj, camelKey)
    }

    for (const [camelScope, snakeScope] of [
        ['workspaceId', 'workspace_id'],
        ['projectNumber', 'project_number'],
    ] as const) {
        if (!Object.hasOwn(obj, camelScope)) continue
        const camelVal = obj[camelScope]
        const snakeVal = obj[snakeScope]
        if (snakeVal === undefined) {
            if (camelVal !== undefined) obj[snakeScope] = camelVal
            Reflect.deleteProperty(obj, camelScope)
        } else if (camelVal === undefined || sameScopeFieldValue(snakeScope, snakeVal, camelVal)) {
            Reflect.deleteProperty(obj, camelScope)
        }
    }

    const hasLegacySnake = Object.hasOwn(obj, 'briefing_pr_count')
    const hasLegacyCamel = Object.hasOwn(obj, 'briefingPrCount')
    if (hasLegacySnake || hasLegacyCamel) {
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
 * nested `config` keys while intra-layer conflicts still fail closed.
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
    if (normalizedTop['tool_filter'] !== undefined && !Object.hasOwn(normalizedTop, 'filter')) {
        Reflect.deleteProperty(merged, 'filter')
    }
    if (normalizedTop['workspace_id'] !== undefined && !Object.hasOwn(normalizedTop, 'workspaceId')) {
        Reflect.deleteProperty(merged, 'workspaceId')
    }
    if (normalizedTop['project_number'] !== undefined && !Object.hasOwn(normalizedTop, 'projectNumber')) {
        Reflect.deleteProperty(merged, 'projectNumber')
    }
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
