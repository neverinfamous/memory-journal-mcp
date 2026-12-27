/**
 * Memory Journal MCP Server - Workflow Prompt Helpers
 */

import type { IDatabaseAdapter, TeamRole } from '../../database/core/interfaces.js'
import type { PromptMessage } from './index.js'
import { ConfigurationError, ValidationError } from '../../types/errors.js'
import { logger } from '../../utils/logger.js'
import {
    resolveEffectiveProjectRegistry,
    sanitizeScopeConfigForNetwork,
} from '../../utils/workspace-resolver.js'
import {
    exactRegistryKey,
    sameWorkspaceScope,
    workspacesForProject,
} from '../../utils/write-scope.js'
import {
    resolveOwnedDefaultProjectNumber,
    resourceProjectNumber,
    type BriefingConfig,
} from '../resources/shared.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/untrusted-fencing.js'
import { sanitizeUntrustedInlineInner } from '../../utils/security-utils.js'
import { extractPreview } from '../resources/core/briefing/preview-helpers.js'
import { enforceTeamRbac, getCallerIdentity } from '../tools/team/rbac.js'
import {
    buildEntryTemplateText,
    buildSummaryPromptText,
    buildUpdateEntryPromptText,
    fetchTargetEntryContext,
} from './workflow-prompt-builders.js'
import { ServerRuntime } from '../../utils/maintenance-lock.js'

interface PromptTeamRuntime {
    teamDefaultRole?: TeamRole | 'denied'
    networkTransport?: boolean | undefined
}

// [BOUNDARY] Fail-closed team RBAC gate (no-ops only when teamDb?.isTeamRbacActive?.() !== true; defaults teamDefaultRole to 'denied').
function enforceWorkflowTeamPromptRbac(
    teamDb: IDatabaseAdapter | undefined,
    requiredRole: TeamRole,
    workspaceId: string,
    briefingConfig?: Partial<BriefingConfig>,
    runtime?: PromptTeamRuntime | null
): void {
    if (teamDb?.isTeamRbacActive?.() !== true) return
    const safeConfig = sanitizeScopeConfigForNetwork(briefingConfig, runtime)
    const effReg = resolveEffectiveProjectRegistry(
        safeConfig?.projectRegistry,
        runtime,
        safeConfig?.allowedIoRoots
    )
    enforceTeamRbac(
        {
            db: teamDb,
            teamDb,
            config: {
                ...(safeConfig?.defaultWorkspaceId !== undefined
                    ? { defaultWorkspaceId: safeConfig.defaultWorkspaceId }
                    : {}),
                ...(safeConfig?.defaultProjectNumber !== undefined
                    ? { defaultProjectNumber: safeConfig.defaultProjectNumber }
                    : {}),
                ...(effReg !== undefined ? { projectRegistry: effReg } : {}),
                ...(safeConfig?.allowedIoRoots !== undefined
                    ? { allowedIoRoots: safeConfig.allowedIoRoots }
                    : {}),
                ...(runtime instanceof ServerRuntime ? { runtime } : {}),
                teamDefaultRole: runtime?.teamDefaultRole ?? 'denied',
            },
        },
        getCallerIdentity(),
        requiredRole,
        workspaceId
    )
}

export const WORKFLOW_WORKSPACE_ARGUMENTS = [
    {
        name: 'workspace_id',
        description:
            'Optional target project workspace ID or name (default: resolved from active session/CWD/server config)',
        required: false,
    },
    {
        name: 'project_number',
        description:
            'Optional target GitHub project number (default: resolved from active session/CWD/server config)',
        required: false,
    },
]

export function getProjectRegistryHint(
    briefingConfig?: Partial<BriefingConfig>,
    runtime?: PromptTeamRuntime | null
): string {
    try {
        const registry = resolveEffectiveProjectRegistry(
            briefingConfig?.projectRegistry,
            runtime,
            briefingConfig?.allowedIoRoots
        )
        if (registry !== undefined) {
            const projects = Object.entries(registry)
                .map(([name, data]) => {
                    const safeName = fenceNonCanonicalRefOrKey(name)
                    return data.project_number !== undefined
                        ? `${safeName} (${String(data.project_number)})`
                        : safeName
                })
                .join(', ')
            if (projects) {
                return `\n**Projects:** ${projects} (Use these IDs instead of memory://agent-context/{repo} if applicable)\n`
            }
        }
    } catch (err) {
        logger.debug('Project registry hint unavailable', {
            module: 'workflow-prompts',
            error: String(err),
        })
    }
    return ''
}

function resolveExplicitAttributionPair(
    workspaceId: string,
    briefingConfig?: Partial<BriefingConfig>,
    explicitProjectNumber?: number,
    explicitDefaultRequested = false,
    runtime?: PromptTeamRuntime | null
): { workspaceId?: string; projectNumber?: number } {
    const registry = resolveEffectiveProjectRegistry(
        briefingConfig?.projectRegistry,
        runtime,
        briefingConfig?.allowedIoRoots
    )
    const canonicalWsMatch = exactRegistryKey(workspaceId, registry)
    const isImplicitDefault =
        workspaceId === '' ||
        (canonicalWsMatch === undefined &&
            workspaceId.toLowerCase() === 'default' &&
            !explicitDefaultRequested)
    if (explicitProjectNumber === undefined) {
        if (isImplicitDefault) return {}
        const canonicalWs = exactRegistryKey(workspaceId, registry) ?? workspaceId
        const registryNumber =
            registry !== undefined && Object.hasOwn(registry, canonicalWs)
                ? registry[canonicalWs]?.project_number
                : undefined
        return registryNumber !== undefined
            ? { workspaceId: canonicalWs, projectNumber: registryNumber }
            : { workspaceId: canonicalWs }
    }
    if (!Number.isFinite(explicitProjectNumber)) {
        throw new ValidationError(
            `project_number ${String(explicitProjectNumber)} is not a finite number.`,
            { projectNumber: explicitProjectNumber }
        )
    }
    const owners = workspacesForProject(explicitProjectNumber, registry)
    if (isImplicitDefault) {
        if (owners.length > 1) {
            throw new ValidationError(
                `project_number ${String(explicitProjectNumber)} is registered to more than one workspace.`,
                { projectNumber: explicitProjectNumber }
            )
        }
        const owner = owners[0]
        return owner !== undefined
            ? { workspaceId: owner, projectNumber: explicitProjectNumber }
            : { projectNumber: explicitProjectNumber }
    }
    const canonicalWs = exactRegistryKey(workspaceId, registry) ?? workspaceId
    if (
        owners.length > 0 &&
        !owners.some((owner) => sameWorkspaceScope(owner, canonicalWs, registry))
    ) {
        throw new ValidationError(
            `project_number ${String(explicitProjectNumber)} belongs to workspace '${owners[0] ?? ''}', not '${canonicalWs}'.`,
            { workspaceId: canonicalWs, projectNumber: explicitProjectNumber }
        )
    }
    const registryNumber =
        registry !== undefined && Object.hasOwn(registry, canonicalWs)
            ? registry[canonicalWs]?.project_number
            : undefined
    if (registryNumber !== undefined && explicitProjectNumber !== registryNumber) {
        throw new ValidationError(
            `workspace '${canonicalWs}' uses project_number ${String(registryNumber)}, not ${String(explicitProjectNumber)}.`,
            { workspaceId: canonicalWs, projectNumber: explicitProjectNumber }
        )
    }
    return { workspaceId: canonicalWs, projectNumber: explicitProjectNumber }
}

export function buildExplicitAttributionArgs(
    workspaceId: string,
    briefingConfig?: Partial<BriefingConfig>,
    explicitProjectNumber?: number,
    explicitDefaultRequested = false,
    runtime?: PromptTeamRuntime | null
): string {
    const pair = resolveExplicitAttributionPair(
        workspaceId,
        briefingConfig,
        explicitProjectNumber,
        explicitDefaultRequested,
        runtime
    )
    const parts: string[] = []
    if (pair.workspaceId !== undefined) {
        parts.push(`workspace_id: ${JSON.stringify(fenceNonCanonicalRefOrKey(pair.workspaceId))}`)
    }
    if (pair.projectNumber !== undefined) {
        parts.push(`project_number: ${String(pair.projectNumber)}`)
    }
    return parts.length > 0 ? `, ${parts.join(', ')}` : ''
}

const SAFE_CLI_WORKSPACE_RE = /^[A-Za-z0-9._\-/@]+$/

export function buildCliAttributionFlags(
    workspaceId: string,
    briefingConfig?: Partial<BriefingConfig>,
    explicitProjectNumber?: number,
    explicitDefaultRequested = false,
    runtime?: PromptTeamRuntime | null
): string {
    const pair = resolveExplicitAttributionPair(
        workspaceId,
        briefingConfig,
        explicitProjectNumber,
        explicitDefaultRequested,
        runtime
    )
    const parts: string[] = []
    if (pair.workspaceId !== undefined) {
        // [INVARIANT] Fail closed to empty attribution flags when workspaceId fails SAFE_CLI_WORKSPACE_RE (all-or-nothing; tested by briefing-audit-regressions.test.ts).
        if (!SAFE_CLI_WORKSPACE_RE.test(pair.workspaceId)) {
            return ''
        }
        parts.push(`--workspace ${JSON.stringify(pair.workspaceId)}`)
    }
    if (pair.projectNumber !== undefined) {
        parts.push(`--project-number ${String(pair.projectNumber)}`)
    }
    return parts.length > 0 ? `${parts.join(' ')} ` : ''
}

function resolveWorkflowEffectiveProjectNumber(
    workspaceId: string,
    briefingConfig?: Partial<BriefingConfig>,
    explicitProjectNumber?: number,
    explicitDefaultRequested = false,
    runtime?: PromptTeamRuntime | null
): number | undefined {
    if (explicitProjectNumber !== undefined) return explicitProjectNumber
    const safeConfig = sanitizeScopeConfigForNetwork(briefingConfig, runtime)
    const registry = resolveEffectiveProjectRegistry(
        safeConfig?.projectRegistry,
        runtime,
        safeConfig?.allowedIoRoots
    )
    const canonical = exactRegistryKey(workspaceId, registry)
    if (
        canonical !== undefined &&
        registry !== undefined &&
        Object.hasOwn(registry, canonical) &&
        registry[canonical]?.project_number !== undefined
    ) {
        return registry[canonical].project_number
    }
    if (
        explicitDefaultRequested &&
        canonical === undefined &&
        workspaceId.toLowerCase() === 'default'
    ) {
        return undefined
    }
    const targetWs = canonical ?? workspaceId
    const ownedDefault = resolveOwnedDefaultProjectNumber(safeConfig, targetWs, registry)
    if (ownedDefault !== undefined) return ownedDefault
    return resourceProjectNumber(
        {
            ...(safeConfig !== undefined ? { briefingConfig: safeConfig } : {}),
            ...(runtime !== undefined ? { runtime } : {}),
        },
        targetWs
    )
}

function assertTeamWorkflowProjectScope(
    workspaceId: string,
    effectiveProjectNumber: number | undefined,
    explicitDefaultRequested: boolean,
    briefingConfig?: Partial<BriefingConfig>,
    runtime?: PromptTeamRuntime | null
): void {
    if (effectiveProjectNumber !== undefined) return
    const safeConfig = sanitizeScopeConfigForNetwork(briefingConfig, runtime)
    const registry = resolveEffectiveProjectRegistry(
        safeConfig?.projectRegistry,
        runtime,
        safeConfig?.allowedIoRoots
    )
    const hasRegistry = registry !== undefined && Object.keys(registry).length > 0
    if (
        explicitDefaultRequested ||
        workspaceId.toLowerCase() !== 'default' ||
        hasRegistry ||
        safeConfig?.defaultProjectNumber !== undefined
    ) {
        throw new ValidationError(
            'Missing project_number for team workflow prompt on shared or unregistered workspace. Pass project_number or target a registered workspace.'
        )
    }
}

export function generateSummaryPrompt(
    db: IDatabaseAdapter,
    teamDb: IDatabaseAdapter | undefined,
    target: 'personal' | 'team',
    workspaceId = 'default',
    briefingConfig?: Partial<BriefingConfig>,
    projectNumber?: number,
    explicitDefaultRequested = false,
    runtime?: PromptTeamRuntime | null
): { messages: PromptMessage[] } {
    const effectiveProjectNumber = resolveWorkflowEffectiveProjectNumber(
        workspaceId,
        briefingConfig,
        projectNumber,
        explicitDefaultRequested,
        runtime
    )
    if (target === 'team') {
        if (!teamDb) {
            throw new ConfigurationError('Team database not configured')
        }
        enforceWorkflowTeamPromptRbac(teamDb, 'member', workspaceId, briefingConfig, runtime)
        assertTeamWorkflowProjectScope(
            workspaceId,
            effectiveProjectNumber,
            explicitDefaultRequested,
            briefingConfig,
            runtime
        )
    }

    const targetDb = target === 'team' && teamDb ? teamDb : db
    const { entries: recent } = targetDb.getRecentEntries(
        5,
        undefined,
        'timestamp',
        undefined,
        false,
        workspaceId,
        effectiveProjectNumber
    )

    const entrySummary =
        recent.length > 0
            ? recent
                  .map(
                      (e) =>
                          `- #${String(e.id)} (${e.entryType}) ${sanitizeUntrustedInlineInner(extractPreview(e.content, 80))}`
                  )
                  .join('\n')
            : '- No entries yet'
    const registryHint = getProjectRegistryHint(briefingConfig, runtime)
    const attributionArgs = buildExplicitAttributionArgs(workspaceId, briefingConfig, effectiveProjectNumber, explicitDefaultRequested, runtime)
    const cliFlags = buildCliAttributionFlags(workspaceId, briefingConfig, effectiveProjectNumber, explicitDefaultRequested, runtime)

    return {
        messages: [
            {
                role: 'user',
                content: {
                    type: 'text',
                    text: buildSummaryPromptText({ target, registryHint, entrySummary, attributionArgs, cliFlags }),
                },
            },
        ],
    }
}

export function generateEntryPrompt(
    _db: IDatabaseAdapter,
    teamDb: IDatabaseAdapter | undefined,
    target: 'personal' | 'team',
    workspaceId = 'default',
    briefingConfig?: Partial<BriefingConfig>,
    projectNumber?: number,
    explicitDefaultRequested = false,
    runtime?: PromptTeamRuntime | null
): { messages: PromptMessage[] } {
    const effectiveProjectNumber = resolveWorkflowEffectiveProjectNumber(
        workspaceId, briefingConfig, projectNumber, explicitDefaultRequested, runtime
    )
    if (target === 'team') {
        if (!teamDb) throw new ConfigurationError('Team database not configured')
        enforceWorkflowTeamPromptRbac(teamDb, 'member', workspaceId, briefingConfig, runtime)
        assertTeamWorkflowProjectScope(workspaceId, effectiveProjectNumber, explicitDefaultRequested, briefingConfig, runtime)
    }
    const registryHint = getProjectRegistryHint(briefingConfig, runtime)
    const attributionArgs = buildExplicitAttributionArgs(
        workspaceId, briefingConfig, effectiveProjectNumber, explicitDefaultRequested, runtime
    )
    const cliFlags = buildCliAttributionFlags(
        workspaceId, briefingConfig, effectiveProjectNumber, explicitDefaultRequested, runtime
    )
    return {
        messages: [{ role: 'user', content: { type: 'text', text: buildEntryTemplateText(target, registryHint, attributionArgs, cliFlags) } }],
    }
}

export function generateUpdateEntryPrompt(
    db: IDatabaseAdapter,
    teamDb: IDatabaseAdapter | undefined,
    target: 'personal' | 'team',
    workspaceId = 'default',
    briefingConfig?: Partial<BriefingConfig>,
    projectNumber?: number,
    explicitDefaultRequested = false,
    runtime?: PromptTeamRuntime | null
): { messages: PromptMessage[] } {
    const effectiveProjectNumber = resolveWorkflowEffectiveProjectNumber(
        workspaceId, briefingConfig, projectNumber, explicitDefaultRequested, runtime
    )
    if (target === 'team') {
        if (!teamDb) throw new ConfigurationError('Team database not configured')
        enforceWorkflowTeamPromptRbac(teamDb, 'member', workspaceId, briefingConfig, runtime)
        assertTeamWorkflowProjectScope(workspaceId, effectiveProjectNumber, explicitDefaultRequested, briefingConfig, runtime)
    }
    const targetDb = target === 'team' && teamDb ? teamDb : db
    const entryContext = fetchTargetEntryContext(targetDb, workspaceId, effectiveProjectNumber)
    const registryHint = getProjectRegistryHint(briefingConfig, runtime)
    const attributionArgs = buildExplicitAttributionArgs(
        workspaceId, briefingConfig, effectiveProjectNumber, explicitDefaultRequested, runtime
    )
    const cliFlags = buildCliAttributionFlags(
        workspaceId, briefingConfig, effectiveProjectNumber, explicitDefaultRequested, runtime
    )
    const updateApiCall = target === 'team' ? 'mj.team.teamUpdateEntry' : 'mj.admin.updateEntry'
    return {
        messages: [
            {
                role: 'user',
                content: {
                    type: 'text',
                    text: buildUpdateEntryPromptText({ target, entryContext, registryHint, updateApiCall, attributionArgs, cliFlags }),
                },
            },
        ],
    }
}
