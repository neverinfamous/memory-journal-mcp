/**
 * Memory Journal MCP Server - Workflow Prompt Definitions
 *
 * Prompts: session-summary, team-session-summary, create-entry, create-team-entry,
 * update-entry, update-team-entry, project-setup
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
import { ICON_PROMPT } from '../../constants/icons.js'
import type { InternalPromptDef } from './index.js'
import type { BriefingConfig } from '../resources/shared.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    isForbiddenProjectKey,
    pairStoredScope,
    uniqueWorkspaceForProject,
} from '../../utils/write-scope.js'
import { ValidationError } from '../../types/errors.js'
import { parseCanonicalPositiveInt } from '../../utils/safe-positive-int.js'
import {
    sanitizeDisplayIdentifier,
    sanitizeErrorEchoToken,
} from '../resources/fencing-helpers.js'
import {
    findCanonicalRegistryKey,
    resolveEffectiveProjectRegistry,
} from '../../utils/workspace-resolver.js'
import { resolvePromptPriorWorkspace } from './adversarial-helpers.js'
import {
    WORKFLOW_WORKSPACE_ARGUMENTS,
    generateSummaryPrompt,
    generateEntryPrompt,
    generateUpdateEntryPrompt,
} from './workflow-helpers.js'
import { getWorkflowMaintenancePromptDefinitions } from './workflow-maintenance-prompts.js'

function validateWorkflowRegistryProject(
    rawWorkspace: string | undefined,
    numericProject: number,
    registry: NonNullable<Partial<BriefingConfig>['projectRegistry']>
): void {
    if (rawWorkspace !== undefined && rawWorkspace.length > 0) {
        const matchedWs = findCanonicalRegistryKey(rawWorkspace, registry)
        if (matchedWs === undefined && /^#?\d+$/.test(rawWorkspace)) {
            const digits = rawWorkspace.startsWith('#') ? rawWorkspace.slice(1) : rawWorkspace
            const rawWsNum = parseCanonicalPositiveInt(digits)
            if (rawWsNum === undefined) {
                throw new ValidationError(
                    `Invalid numeric workspace_id "${sanitizeDisplayIdentifier(rawWorkspace, 64)}".`
                )
            }
            if (rawWsNum !== numericProject) {
                throw new ValidationError(
                    `workspace_id "${sanitizeDisplayIdentifier(rawWorkspace, 64)}" conflicts with project_number ${String(numericProject)}.`
                )
            }
            const uniqueOwner = uniqueWorkspaceForProject(rawWsNum, registry)
            if (uniqueOwner !== undefined) {
                pairStoredScope(uniqueOwner, numericProject, registry)
                return
            }
        } else {
            pairStoredScope(matchedWs ?? rawWorkspace, numericProject, registry)
            return
        }
    }
    const projectOwners = Object.entries(registry)
        .filter(([, entry]) => entry.project_number === numericProject)
        .map(([key]) => key)
    if (projectOwners.length === 0) {
        throw new ValidationError(
            `project_number ${String(numericProject)} is not registered in projectRegistry.`
        )
    }
    if (projectOwners.length > 1) {
        throw new ValidationError(
            `project_number ${String(numericProject)} is shared by multiple workspaces (${projectOwners.map((owner) => sanitizeErrorEchoToken(owner, 64)).join(', ')}); pass workspace_id explicitly.`
        )
    }
}

function sanitizeWorkflowRawWorkspaceArg(rawWsInput: string | undefined): string | undefined {
    if (
        rawWsInput !== undefined &&
        (rawWsInput.length > 255 || PROJECT_KEY_CONTROL_CHAR_RE.test(rawWsInput))
    ) {
        throw new ValidationError('Invalid workspace_id: control characters or overlong identifier.')
    }
    const rawWorkspace = rawWsInput?.trim()
    if (rawWorkspace === '*') {
        throw new ValidationError(
            "workspace_id '*' is a read-only wildcard and cannot be used to target a workflow write prompt."
        )
    }
    if (
        rawWsInput !== undefined &&
        rawWorkspace !== undefined &&
        rawWorkspace !== '' &&
        isForbiddenProjectKey(rawWsInput)
    ) {
        throw new ValidationError(`Invalid workspace_id '${sanitizeDisplayIdentifier(rawWorkspace, 64)}'.`)
    }
    return rawWorkspace
}

function resolveWorkflowPromptScope(
    args: Record<string, string> | undefined,
    briefingConfig?: Partial<BriefingConfig>,
    runtime?: object | null
): {
    workspaceHint?: string
    projectNumber?: number
    explicitDefaultRequested: boolean
} {
    const rawWorkspace = sanitizeWorkflowRawWorkspaceArg(args?.['workspace_id'])
    const rawProject = args?.['project_number']?.trim()

    const registry =
        rawProject !== undefined || (rawWorkspace !== undefined && rawWorkspace.length > 0)
            ? resolveEffectiveProjectRegistry(
                  briefingConfig?.projectRegistry,
                  runtime,
                  briefingConfig?.allowedIoRoots
              )
            : undefined
    let numericProject: number | undefined
    if (rawProject !== undefined && rawProject.length > 0) {
        const projMatch = /^#?(\d+)$/.exec(rawProject)
        const parsedNum = projMatch?.[1] !== undefined ? parseCanonicalPositiveInt(projMatch[1]) : undefined
        if (parsedNum === undefined || !Number.isSafeInteger(parsedNum) || parsedNum <= 0) {
            throw new ValidationError(
                `Invalid project_number "${sanitizeDisplayIdentifier(rawProject, 64)}": must be a positive integer.`
            )
        }
        numericProject = parsedNum

        if (registry !== undefined && Object.keys(registry).length > 0) {
            validateWorkflowRegistryProject(rawWorkspace, numericProject, registry)
        }
    } else if (
        rawWorkspace !== undefined &&
        rawWorkspace.length > 0 &&
        registry !== undefined &&
        Object.keys(registry).length > 0 &&
        findCanonicalRegistryKey(rawWorkspace, registry) === undefined &&
        /^#?\d+$/.test(rawWorkspace)
    ) {
        const parsedWsNum = parseCanonicalPositiveInt(rawWorkspace)
        if (parsedWsNum === undefined) {
            throw new ValidationError(
                `Invalid numeric workspace_id "${sanitizeDisplayIdentifier(rawWorkspace, 64)}".`
            )
        }
        validateWorkflowRegistryProject(rawWorkspace, parsedWsNum, registry)
    }

    const hasWorkspace = rawWorkspace !== undefined && rawWorkspace.length > 0
    const scope: {
        workspaceHint?: string
        projectNumber?: number
        explicitDefaultRequested: boolean
    } = {
        explicitDefaultRequested: rawWorkspace?.toLowerCase() === 'default',
    }
    if (hasWorkspace) {
        scope.workspaceHint = rawWorkspace
    } else if (numericProject !== undefined) {
        // [INVARIANT] A numeric project resolves through the registry only; an unmatched number
        // resolves to `default` (without explicitDefaultRequested) instead of cwd/session.
        scope.workspaceHint = `#${String(numericProject)}`
    }
    if (numericProject !== undefined) {
        scope.projectNumber = numericProject
    }
    return scope
}

function buildScopedWorkflowPromptDef(
    name: string,
    description: string,
    target: 'personal' | 'team',
    generator: typeof generateSummaryPrompt
): InternalPromptDef {
    return {
        name,
        description,
        icons: [ICON_PROMPT],
        ...(target === 'team' ? { capabilities: { requiresTeamScope: true } } : {}),
        arguments: WORKFLOW_WORKSPACE_ARGUMENTS,
        handler: (
            args: Record<string, string> | undefined,
            db: IDatabaseAdapter,
            teamDb?: IDatabaseAdapter,
            _github?: unknown,
            briefingConfig?: Partial<BriefingConfig>,
            runtime?: object | null
        ) => {
            const scope = resolveWorkflowPromptScope(args, briefingConfig, runtime)
            const ws = resolvePromptPriorWorkspace(
                briefingConfig,
                scope.workspaceHint,
                undefined,
                runtime
            )
            return generator(
                db,
                teamDb,
                target,
                ws,
                briefingConfig,
                scope.projectNumber,
                scope.explicitDefaultRequested,
                runtime
            )
        },
    }
}

export function getWorkflowPromptDefinitions(): InternalPromptDef[] {
    return [
        buildScopedWorkflowPromptDef(
            'session-summary',
            'Create a formatted session summary entry',
            'personal',
            generateSummaryPrompt
        ),
        buildScopedWorkflowPromptDef(
            'team-session-summary',
            'Create a formatted team session summary entry',
            'team',
            generateSummaryPrompt
        ),
        buildScopedWorkflowPromptDef(
            'create-entry',
            'Create a structured mid-thread journal entry',
            'personal',
            generateEntryPrompt
        ),
        buildScopedWorkflowPromptDef(
            'create-team-entry',
            'Create a structured mid-thread team journal entry',
            'team',
            generateEntryPrompt
        ),
        buildScopedWorkflowPromptDef(
            'update-entry',
            'Safely update an existing mid-thread entry or session summary',
            'personal',
            generateUpdateEntryPrompt
        ),
        buildScopedWorkflowPromptDef(
            'update-team-entry',
            'Safely update an existing team entry or team session summary',
            'team',
            generateUpdateEntryPrompt
        ),
        ...getWorkflowMaintenancePromptDefinitions(),
    ]
}
