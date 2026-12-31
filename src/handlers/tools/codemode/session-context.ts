import type { ToolContext } from '../../../types/index.js'
import { getGitHubIntegration } from '../../../github/github-integration/index.js'
import {
    cwdMatchesRegistryPath,
    findCanonicalRegistryKey,
    getActiveSessionProject,
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
    resolveProjectContext,
    sanitizeScopeConfigForNetwork,
} from '../../../utils/workspace-resolver.js'
import { lookupRegistryEntry, resolveCwdRegistryProjectNumber } from './session-context-cwd.js'

export { lookupRegistryEntry }
import { parseCanonicalPositiveInt } from '../../../utils/safe-positive-int.js'
import { sanitizeErrorForLogging } from '../../../utils/security-utils.js'
import { ValidationError } from '../../../types/errors.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { activeProjectRegistry, pairStoredScope } from '../../../utils/write-scope.js'
import { resolveTopLevelScopeAliases, type TopLevelScopeAliases } from './session-alias-conflicts.js'
import type { ExecuteCodeInput } from './payload-synthesizer.js'

type ProjectRegistry = NonNullable<ToolContext['config']>['projectRegistry']

function githubInjectError(error: string): { errorResponse: Record<string, unknown> } {
    return {
        errorResponse: {
            success: false,
            error,
            code: 'VALIDATION_ERROR',
            category: 'validation',
            recoverable: true,
            project_id: undefined,
            executionTimeMs: 0,
        },
    }
}

function resolveSessionProjectId(
    context: ToolContext,
    aliases: TopLevelScopeAliases,
    effectiveRegistry: ProjectRegistry
): number | string | undefined {
    const rawWorkspace = aliases.workspaceInput
    const rawProjInput = aliases.projectInput
    let projectId: number | string | undefined = rawProjInput
    if ((projectId === undefined || projectId === null) && rawWorkspace !== undefined) {
        const wsEntry = lookupRegistryEntry(effectiveRegistry, rawWorkspace)
        if (wsEntry?.project_number !== undefined) projectId = wsEntry.project_number
    }
    const rawRepo = aliases.repoInput
    if ((projectId === undefined || projectId === null) && rawRepo !== undefined) {
        const repoEntry = lookupRegistryEntry(effectiveRegistry, rawRepo)
        if (repoEntry?.project_number !== undefined) projectId = repoEntry.project_number
    }
    const callerExplicitWorkspaceOrRepo = rawWorkspace !== undefined || rawRepo !== undefined
    if (!callerExplicitWorkspaceOrRepo) {
        projectId ??= projectIdFromDefaults(context, effectiveRegistry)
    }
    if (typeof projectId === 'string') {
        const entry = lookupRegistryEntry(effectiveRegistry, projectId)
        if (entry?.project_number !== undefined) projectId = entry.project_number
    }
    if (typeof projectId === 'string') {
        const parsed = parseCanonicalPositiveInt(projectId)
        if (parsed !== undefined) projectId = parsed
    }
    return projectId
}

function projectIdFromDefaults(
    context: ToolContext,
    effectiveRegistry: ProjectRegistry
): number | undefined {
    const rawDefaultWs = context.config?.defaultWorkspaceId?.trim()
    if (rawDefaultWs !== undefined && rawDefaultWs !== '' && rawDefaultWs !== '*') {
        if (rawDefaultWs.toLowerCase() === 'default') {
            return lookupRegistryEntry(effectiveRegistry, 'default')?.project_number
        }
        return (
            lookupRegistryEntry(effectiveRegistry, rawDefaultWs)?.project_number ??
            context.config?.defaultProjectNumber
        )
    }
    if (context.config?.defaultProjectNumber !== undefined) {
        return context.config.defaultProjectNumber
    }
    if (effectiveRegistry === undefined || isEffectiveNetworkTransport(context.config?.runtime)) return undefined
    return resolveCwdRegistryProjectNumber(effectiveRegistry)
}

const DERIVED_GITHUB_CONTEXTS = new WeakMap<ToolContext, WeakMap<object, ToolContext>>()

function withInjectedGithubContext(context: ToolContext, injectedGithub: NonNullable<ToolContext['github']>): ToolContext {
    if (context.github === injectedGithub) return context
    let byGithub = DERIVED_GITHUB_CONTEXTS.get(context)
    if (byGithub === undefined) {
        byGithub = new WeakMap<object, ToolContext>()
        DERIVED_GITHUB_CONTEXTS.set(context, byGithub)
    }
    let derived = byGithub.get(injectedGithub)
    if (derived === undefined) {
        // [INVARIANT] Preserve dynamic `progress` and `auth` AsyncLocalStorage getters from
        // `createCachedToolContext`; object spread would freeze stale values onto cached context.
        const descriptors = Object.getOwnPropertyDescriptors(context)
        descriptors.github = { value: injectedGithub, enumerable: true, writable: true, configurable: true }
        const baseTarget: ToolContext = {
            db: context.db,
            vectorManager: undefined,
            github: injectedGithub,
        }
        derived = Object.defineProperties(baseTarget, descriptors)
        byGithub.set(injectedGithub, derived)
    }
    return derived
}

const DERIVED_NETWORK_CONTEXTS = new WeakMap<
    ToolContext,
    WeakMap<NonNullable<ToolContext['config']>, ToolContext>
>()

function withSanitizedNetworkConfig(
    rawContext: ToolContext,
    cleanCfg: NonNullable<ToolContext['config']> | undefined
): ToolContext {
    if (cleanCfg === undefined || cleanCfg === rawContext.config) return rawContext
    let byCfg = DERIVED_NETWORK_CONTEXTS.get(rawContext)
    if (byCfg === undefined) {
        byCfg = new WeakMap<NonNullable<ToolContext['config']>, ToolContext>()
        DERIVED_NETWORK_CONTEXTS.set(rawContext, byCfg)
    }
    let derived = byCfg.get(cleanCfg)
    if (derived === undefined) {
        const descriptors = Object.getOwnPropertyDescriptors(rawContext)
        descriptors.config = { value: cleanCfg, enumerable: true, writable: true, configurable: true }
        const baseTarget: ToolContext = {
            db: rawContext.db,
            vectorManager: rawContext.vectorManager,
            ...(rawContext.github !== undefined ? { github: rawContext.github } : {}),
            config: cleanCfg,
        }
        derived = Object.defineProperties(baseTarget, descriptors)
        byCfg.set(cleanCfg, derived)
    }
    return derived
}

async function injectRepoGithub(
    context: ToolContext,
    repo: string | undefined,
    effectiveRegistry: ProjectRegistry
): Promise<ToolContext | { errorResponse: Record<string, unknown> }> {
    if (repo === undefined || repo === '') return context
    const registryEntry = lookupRegistryEntry(effectiveRegistry, repo)
    const isSameAsCwd =
        !isEffectiveNetworkTransport(context.config?.runtime) &&
        registryEntry?.path !== undefined &&
        registryEntry.path !== '' &&
        cwdMatchesRegistryPath(registryEntry.path, process.cwd())
    if (context.config?.codemodeInternalFullAccess !== true && !isSameAsCwd) {
        return githubInjectError('Repo switching is restricted to internal administrative access.')
    }
    if (registryEntry?.path === undefined || registryEntry.path === '') return context
    if (isSameAsCwd && context.github !== undefined) return context
    try {
        const injectedGithub = getGitHubIntegration(
            registryEntry.path,
            context.config?.runtime,
            process.env['GITHUB_TOKEN']
        )
        await injectedGithub.getRepoInfo()
        return withInjectedGithubContext(context, injectedGithub)
    } catch (error) {
        return githubInjectError(
            sanitizeErrorForLogging(
                `Failed to initialize injected repository '${repo}': ${error instanceof Error ? error.message : String(error)}`
            )
        )
    }
}

function injectProjectGithub(
    sessionContext: ToolContext,
    projectId: number | string | undefined,
    effectiveRegistry: ProjectRegistry,
    fullAccess: boolean,
    workspaceId?: string
): ToolContext | { errorResponse: Record<string, unknown> } {
    if (effectiveRegistry === undefined) return sessionContext
    const concreteWs =
        workspaceId !== undefined &&
        workspaceId !== '' &&
        workspaceId !== '*' &&
        workspaceId.toLowerCase() !== 'default'
            ? workspaceId
            : undefined
    let registryEntry =
        concreteWs !== undefined ? lookupRegistryEntry(effectiveRegistry, concreteWs) : undefined
    if (registryEntry === undefined && projectId !== undefined && concreteWs === undefined) {
        const matches = Object.values(effectiveRegistry).filter(
            (entry) => entry.project_number === projectId
        )
        if (matches.length === 1) {
            registryEntry = matches[0]
        }
    }
    if (registryEntry?.path === undefined || registryEntry.path === '') return sessionContext
    const isSameAsCwd =
        !isEffectiveNetworkTransport(sessionContext.config?.runtime) &&
        cwdMatchesRegistryPath(registryEntry.path, process.cwd())
    if (!fullAccess && !isSameAsCwd) return sessionContext
    // [INTENT] Keep the context identity when the CWD GitHub integration already applies, so the
    // per-context tool cache in singleton-state is not thrashed on every execution.
    if (isSameAsCwd && sessionContext.github !== undefined) return sessionContext
    try {
        const injectedGithub = getGitHubIntegration(
            registryEntry.path,
            sessionContext.config?.runtime,
            process.env['GITHUB_TOKEN']
        )
        return withInjectedGithubContext(sessionContext, injectedGithub)
    } catch (error) {
        return githubInjectError(
            sanitizeErrorForLogging(
                `Failed to initialize GitHub context for project ${String(projectId)}: ${error instanceof Error ? error.message : String(error)}`
            )
        )
    }
}

interface ValidatedSessionInput {
    rawWsTrimmed: string | undefined
    rawRepoTrimmed: string | undefined
    hasExplicitRepo: boolean
    hasExplicitConcreteWs: boolean
    explicitWorkspace: boolean
    repoLeaf: string | undefined
    repoRegistryKey: string | undefined
}

function validateExplicitRepoAndWorkspaceInput(
    aliases: TopLevelScopeAliases,
    effectiveRegistry: ProjectRegistry
): ValidatedSessionInput | { errorResponse: Record<string, unknown> } {
    const rawWsTrimmed = aliases.workspaceInput
    const rawRepoTrimmed = aliases.repoInput
    const hasExplicitRepo = rawRepoTrimmed !== undefined && rawRepoTrimmed !== ''
    const hasExplicitConcreteWs =
        rawWsTrimmed !== undefined && rawWsTrimmed !== '' && rawWsTrimmed !== '*'
    const explicitWorkspace = hasExplicitConcreteWs || hasExplicitRepo

    let repoRegistryKey: string | undefined
    const repoLeaf =
        hasExplicitRepo && /[/\\]/.test(rawRepoTrimmed)
            ? (rawRepoTrimmed.split(/[/\\]/).filter(Boolean).pop()?.trim() ?? rawRepoTrimmed)
            : rawRepoTrimmed
    if (hasExplicitRepo && effectiveRegistry !== undefined) {
        repoRegistryKey =
            findCanonicalRegistryKey(rawRepoTrimmed, effectiveRegistry) ??
            (repoLeaf !== undefined && repoLeaf !== ''
                ? findCanonicalRegistryKey(repoLeaf, effectiveRegistry)
                : undefined)
    }

    if (hasExplicitConcreteWs && hasExplicitRepo) {
        if (repoRegistryKey !== undefined && effectiveRegistry !== undefined) {
            const wsKey = findCanonicalRegistryKey(rawWsTrimmed, effectiveRegistry)
            if (
                rawWsTrimmed.toLowerCase() === 'default' ||
                (wsKey ?? rawWsTrimmed).toLowerCase() !== repoRegistryKey.toLowerCase()
            ) {
                return githubInjectError(
                    `workspace_id '${rawWsTrimmed}' conflicts with repo '${rawRepoTrimmed}' (registered workspace '${repoRegistryKey}').`
                )
            }
        } else if (
            rawWsTrimmed.toLowerCase() === 'default' ||
            (repoLeaf !== undefined &&
                repoLeaf !== '' &&
                rawWsTrimmed.toLowerCase() !== repoLeaf.toLowerCase())
        ) {
            return githubInjectError(
                `workspace_id '${rawWsTrimmed}' conflicts with repo '${rawRepoTrimmed}'.`
            )
        }
    }

    if (
        hasExplicitRepo &&
        effectiveRegistry !== undefined &&
        Object.keys(effectiveRegistry).length > 0 &&
        repoRegistryKey === undefined
    ) {
        return githubInjectError(
            `Repository '${rawRepoTrimmed}' is not registered in projectRegistry.`
        )
    }

    return {
        rawWsTrimmed,
        rawRepoTrimmed,
        hasExplicitRepo,
        hasExplicitConcreteWs,
        explicitWorkspace,
        repoLeaf,
        repoRegistryKey,
    }
}

// [INVARIANT] Clears fallbackConfiguredWs when defaultWorkspaceId is 'default' and session projectNumber is owned by a named workspace so pairStoredScope resolves cleanly.
function resolveConfiguredOrSessionFallback(
    context: ToolContext,
    rawProjectInput: unknown,
    explicitWorkspace: boolean,
    isWildcardWorkspace: boolean,
    numericProjectId: number | undefined,
    effectiveRegistry: ProjectRegistry
): { fallbackConfiguredWs: string | undefined; effectiveProjectInput: number | undefined } {
    const configuredDefaultWsRaw = context.config?.defaultWorkspaceId?.trim()
    const configuredDefaultWs =
        configuredDefaultWsRaw !== undefined && configuredDefaultWsRaw !== '' && configuredDefaultWsRaw !== '*'
            ? configuredDefaultWsRaw
            : undefined
    const sessionCtx = getActiveSessionProject(context.config?.runtime)
    const sessionWs =
        sessionCtx.workspaceId !== undefined &&
        sessionCtx.workspaceId.trim() !== '' &&
        sessionCtx.workspaceId.trim() !== '*'
            ? sessionCtx.workspaceId.trim()
            : undefined
    const hasActiveSessionScope = sessionWs !== undefined || sessionCtx.projectNumber !== undefined
    const isSessionDefaultOrOmitted = sessionWs === undefined || sessionWs.toLowerCase() === 'default'
    const claimedByRegisteredWs =
        sessionCtx.projectNumber !== undefined &&
        effectiveRegistry !== undefined &&
        Object.entries(effectiveRegistry).some(
            ([k, v]) => k.toLowerCase() !== 'default' && v.project_number === sessionCtx.projectNumber
        )
    const useSessionDefaultScope =
        rawProjectInput === undefined &&
        !explicitWorkspace &&
        !isWildcardWorkspace &&
        configuredDefaultWs?.toLowerCase() === 'default' &&
        isSessionDefaultOrOmitted &&
        sessionCtx.projectNumber !== undefined
    let fallbackConfiguredWs: string | undefined
    if (rawProjectInput === undefined && configuredDefaultWs !== undefined) {
        if (useSessionDefaultScope && claimedByRegisteredWs) {
            fallbackConfiguredWs = undefined
        } else if (configuredDefaultWs.toLowerCase() === 'default' && hasActiveSessionScope) {
            fallbackConfiguredWs = sessionWs
        } else {
            fallbackConfiguredWs = configuredDefaultWs
        }
    }
    const effectiveProjectInput =
        numericProjectId ??
        (rawProjectInput === undefined &&
        !explicitWorkspace &&
        !isWildcardWorkspace &&
        configuredDefaultWs?.toLowerCase() === 'default' &&
        (isSessionDefaultOrOmitted || (hasActiveSessionScope && !claimedByRegisteredWs))
            ? sessionCtx.projectNumber
            : undefined)
    return { fallbackConfiguredWs, effectiveProjectInput }
}

function resolveSessionWorkspaceAndProjectPair(
    context: ToolContext,
    aliases: TopLevelScopeAliases,
    effectiveRegistry: ProjectRegistry,
    validated: ValidatedSessionInput
):
    | {
          projectId: number | string | undefined
          numericProjectId: number | undefined
          workspaceId: string
          explicitProject: boolean
      }
    | { errorResponse: Record<string, unknown> } {
    const rawWorkspaceInput = aliases.workspaceInput
    const rawProjectInput = aliases.projectInput
    const explicitProject = rawProjectInput !== undefined
    const explicitDefaultWithoutProject =
        validated.rawWsTrimmed?.toLowerCase() === 'default' && rawProjectInput === undefined
    let projectId = explicitDefaultWithoutProject
        ? undefined
        : resolveSessionProjectId(context, aliases, effectiveRegistry)
    if (
        rawProjectInput !== undefined &&
        (typeof projectId !== 'number' || !Number.isSafeInteger(projectId) || projectId <= 0)
    ) {
        return githubInjectError(
            `Invalid project_number '${String(rawProjectInput)}'. Expected a positive integer or registered project name.`
        )
    }

    const isWildcardWorkspace = validated.rawWsTrimmed === '*'
    let numericProjectId = typeof projectId === 'number' ? projectId : undefined
    // [INVARIANT] Session scope is never guessed from keywords inside the submitted code.
    const fallbackRepoWs =
        validated.repoRegistryKey ??
        (validated.repoLeaf !== undefined && validated.repoLeaf !== '' ? validated.repoLeaf : undefined)
    const { fallbackConfiguredWs, effectiveProjectInput } = resolveConfiguredOrSessionFallback(
        context,
        rawProjectInput,
        validated.explicitWorkspace,
        isWildcardWorkspace,
        numericProjectId,
        effectiveRegistry
    )

    try {
        const resolvedContext = resolveProjectContext(
            {
                workspace_id: rawWorkspaceInput ?? (!validated.hasExplicitConcreteWs ? (fallbackRepoWs ?? fallbackConfiguredWs) : undefined),
                project_number: effectiveProjectInput,
            },
            context.config
        )
        const workspaceId = isWildcardWorkspace ? '*' : resolvedContext.workspaceId
        if (numericProjectId !== undefined && workspaceId !== '*') {
            pairStoredScope(workspaceId, numericProjectId, activeProjectRegistry(effectiveRegistry, isEffectiveNetworkTransport(context.config?.runtime)))
        } else if (!isWildcardWorkspace && !explicitDefaultWithoutProject && resolvedContext.projectNumber !== undefined) {
            numericProjectId = resolvedContext.projectNumber
            projectId = resolvedContext.projectNumber
        }
        return { projectId, numericProjectId, workspaceId, explicitProject }
    } catch (err) {
        if (err instanceof ValidationError) {
            const msg = context.config?.agentHealing !== false && getRequestContext()?.agentHealing !== false && !err.message.startsWith('🛠️ AUTONOMOUS HEALING:')
                ? `🛠️ AUTONOMOUS HEALING: ${err.message}` : err.message
            throw new ValidationError(msg, { ...err.details, suggestion: "Align workspace_id with project_number, or for cross-workspace moves pass workspace_id: '*' and omit top-level project_number (pass target_workspace_id on the inner updateEntry call)." })
        }
        throw err
    }
}

export async function resolveCodeModeSessionContext(
    rawContext: ToolContext,
    input: ExecuteCodeInput
): Promise<
    | {
          sessionContext: ToolContext
          projectId: number | string | undefined
          numericProjectId: number | undefined
          workspaceId: string | undefined
          explicitWorkspace: boolean
          explicitProject: boolean
      }
    | { errorResponse: Record<string, unknown> }
> {
    const cleanCfg = sanitizeScopeConfigForNetwork(rawContext.config, rawContext.config?.runtime)
    const context = withSanitizedNetworkConfig(rawContext, cleanCfg)
    const effectiveRegistry = resolveEffectiveProjectRegistry(
        context.config?.projectRegistry,
        context.config?.runtime,
        context.config?.allowedIoRoots
    )
    const aliases = resolveTopLevelScopeAliases(input, effectiveRegistry)
    if ('errorResponse' in aliases) return aliases
    const validated = validateExplicitRepoAndWorkspaceInput(aliases, effectiveRegistry)
    if ('errorResponse' in validated) return validated

    const scoped = resolveSessionWorkspaceAndProjectPair(context, aliases, effectiveRegistry, validated)
    if ('errorResponse' in scoped) return scoped

    const repoContext = await injectRepoGithub(
        context,
        aliases.repoInput,
        effectiveRegistry
    )
    if ('errorResponse' in repoContext) return repoContext
    const sessionContext = validated.hasExplicitRepo
        ? repoContext
        : injectProjectGithub(
              repoContext,
              scoped.projectId,
              effectiveRegistry,
              context.config?.codemodeInternalFullAccess === true,
              scoped.workspaceId
          )
    if ('errorResponse' in sessionContext) return sessionContext
    return {
        sessionContext,
        projectId: scoped.projectId,
        numericProjectId: scoped.numericProjectId,
        workspaceId: scoped.workspaceId,
        explicitWorkspace: validated.explicitWorkspace,
        explicitProject: scoped.explicitProject,
    }
}
