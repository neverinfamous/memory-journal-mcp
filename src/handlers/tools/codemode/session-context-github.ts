/**
 * GitHub integration injection and derived-context helpers for Code Mode session scoping.
 * [INTENT] Keeps `session-context.ts` cohesive and well below the 500-line ceiling without changing runtime semantics.
 * [BOUNDARY] Host-only utility (never imported by `src/codemode/worker/**`).
 */

import type { ToolContext } from '../../../types/index.js'
import { getGitHubIntegration } from '../../../github/github-integration/index.js'
import {
    cwdMatchesRegistryPath,
    isEffectiveNetworkTransport,
} from '../../../utils/workspace-resolver.js'
import { sanitizeErrorForLogging } from '../../../utils/security-utils.js'
import { lookupRegistryEntry } from './session-context-cwd.js'

type ProjectRegistry = NonNullable<ToolContext['config']>['projectRegistry']

export function githubInjectError(error: string): { errorResponse: Record<string, unknown> } {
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

const DERIVED_GITHUB_CONTEXTS = new WeakMap<ToolContext, WeakMap<object, ToolContext>>()

function withInjectedGithubContext(
    context: ToolContext,
    injectedGithub: NonNullable<ToolContext['github']>
): ToolContext {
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
        descriptors.github = {
            value: injectedGithub,
            enumerable: true,
            writable: true,
            configurable: true,
        }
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

export async function injectRepoGithub(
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

export function injectProjectGithub(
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
