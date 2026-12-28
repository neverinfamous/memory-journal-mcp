/**
 * Memory Journal MCP Server - Workflow Prompt Helpers
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import type { PromptMessage } from './index.js'
import { ConfigurationError } from '../../types/errors.js'
import type { BriefingConfig } from '../resources/shared.js'
import { sanitizeUntrustedInlineInner } from '../../utils/security-utils.js'
import { extractPreview } from '../resources/core/briefing/preview-helpers.js'
import {
    buildEntryTemplateText,
    buildSummaryPromptText,
    buildUpdateEntryPromptText,
    fetchTargetEntryContext,
} from './workflow-prompt-builders.js'
import {
    WORKFLOW_WORKSPACE_ARGUMENTS,
    assertTeamWorkflowProjectScope,
    buildCliAttributionFlags,
    buildExplicitAttributionArgs,
    enforceWorkflowTeamPromptRbac,
    getProjectRegistryHint,
    resolveWorkflowEffectiveProjectNumber,
    type PromptTeamRuntime,
} from './workflow-scope-helpers.js'

export {
    WORKFLOW_WORKSPACE_ARGUMENTS,
    buildCliAttributionFlags,
    buildExplicitAttributionArgs,
    getProjectRegistryHint,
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
