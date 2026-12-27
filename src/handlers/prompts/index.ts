/**
 * Memory Journal MCP Server - Prompt Handlers
 *
 * Barrel file composing prompt definitions from sub-modules.
 * Exports all MCP prompts for workflow guidance.
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type { McpIcon } from '../../types/index.js'
import { getWorkflowPromptDefinitions } from './workflow.js'
import { getAnalyticsPromptDefinitions } from './analytics.js'
import { getGitHubPromptDefinitions } from './github.js'
import { getGitPromptDefinitions } from './git.js'
import type { BriefingConfig } from '../resources/shared.js'
import type { GitHubIntegration } from '../../github/github-integration/index.js'

import { getAdversarialPromptDefinitions } from './adversarial.js'
import { getAuditOnboardingPromptDefinitions } from './onboard-audit.js'
import { getMaintainCodeMapPromptDefinitions } from './maintain-code-map.js'
import { getOptimizerPromptDefinitions } from './optimizer.js'
import { getLoadBriefingPromptDefinitions } from './load-briefing.js'
import { ResourceNotFoundError, ValidationError } from '../../types/errors.js'
import { enforceAccessBoundary } from '../../auth/validation.js'
import type { AuditLogger } from '../../audit/index.js'
import { isRecord } from '../../utils/type-guards.js'
import { sanitizeDisplayIdentifier } from '../resources/fencing-helpers.js'
import { sanitizeScopeConfigForNetwork } from '../../utils/workspace-resolver.js'

function isAuditLoggerLike(val: unknown): val is AuditLogger {
    return isRecord(val) && typeof val['logDenial'] === 'function'
}

export interface PromptMessage {
    role: string
    content: {
        type: string
        text: string
    }
}

export interface InternalPromptDef {
    name: string
    description: string
    arguments?: {
        name: string
        description: string
        required?: boolean
    }[]
    icons?: McpIcon[]
    capabilities?: {
        requiresTeamScope?: boolean
        requiresAdminScope?: boolean
        requiresAuditScope?: boolean
    }
    handler: (
        args: Record<string, string>,
        db: IDatabaseAdapter,
        teamDb?: IDatabaseAdapter,
        github?: GitHubIntegration,
        briefingConfig?: BriefingConfig,
        runtime?: object | null
    ) => { messages: PromptMessage[] } | Promise<{ messages: PromptMessage[] }>
}

let cachedAllPromptDefs: readonly InternalPromptDef[] | null = null
let cachedPromptMap: ReadonlyMap<string, InternalPromptDef> | null = null
let cachedPublicPrompts: readonly object[] | null = null

export function getPrompts(): object[] {
    cachedPublicPrompts ??= ensurePromptDefs().map((def) => ({
        name: def.name,
        description: def.description,
        ...(def.arguments !== undefined ? { arguments: def.arguments } : {}),
        ...(def.icons !== undefined ? { icons: def.icons } : {}),
        ...(def.capabilities !== undefined ? { capabilities: def.capabilities } : {}),
    }))
    return [...cachedPublicPrompts]
}

/**
 * [BOUNDARY] Central prompt-dispatch gate: 10,000-char own-property arg cap -> enforceAccessBoundary
 * -> sanitizeScopeConfigForNetwork -> permanently memoized cachedPromptMap lookup.
 */
export function getPrompt(
    name: string,
    args: Record<string, string>,
    db: IDatabaseAdapter,
    teamDb?: IDatabaseAdapter,
    github?: GitHubIntegration,
    briefingConfig?: BriefingConfig,
    runtime?: object | null
): Promise<{ messages: PromptMessage[] }> {
    if (args !== null && args !== undefined && typeof args === 'object') {
        for (const key in args) {
            if (!Object.hasOwn(args, key)) continue
            const val = args[key]
            if (typeof val === 'string' && val.length > 10_000) {
                throw new ValidationError(
                    `Prompt argument '${sanitizeDisplayIdentifier(key, 64)}' exceeds maximum length of 10000 characters`
                )
            }
        }
    }
    ensurePromptDefs()
    const prompt = cachedPromptMap?.get(name)

    if (!prompt) {
        throw new ResourceNotFoundError('Prompt', name)
    }

    const rawAuditLogger = isRecord(runtime) ? runtime['auditLogger'] : undefined
    const auditLogger = isAuditLoggerLike(rawAuditLogger) ? rawAuditLogger : undefined
    enforceAccessBoundary(name, 'prompt', prompt.capabilities, auditLogger)

    const safeBriefingConfig = sanitizeScopeConfigForNetwork(briefingConfig, runtime)
    return Promise.resolve().then(() =>
        prompt.handler(args, db, teamDb, github, safeBriefingConfig, runtime)
    )
}

function ensurePromptDefs(): readonly InternalPromptDef[] {
    if (cachedAllPromptDefs === null) {
        cachedAllPromptDefs = [
            ...getWorkflowPromptDefinitions(),
            ...getAnalyticsPromptDefinitions(),
            ...getGitHubPromptDefinitions(),
            ...getGitPromptDefinitions(),
            ...getAdversarialPromptDefinitions(),
            ...getAuditOnboardingPromptDefinitions(),
            ...getMaintainCodeMapPromptDefinitions(),
            ...getOptimizerPromptDefinitions(),
            ...getLoadBriefingPromptDefinitions(),
        ]
        cachedPromptMap = new Map(cachedAllPromptDefs.map((p) => [p.name, p]))
    }
    return cachedAllPromptDefs
}

export function getAllPromptDefinitions(): InternalPromptDef[] {
    return [...ensurePromptDefs()]
}
