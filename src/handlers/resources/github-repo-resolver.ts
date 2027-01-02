/**
 * Target repository and fallback project resolution for GitHub resources.
 */

import type { GitHubIntegration } from '../../github/github-integration/index.js'
import { getGitHubIntegration } from '../../github/github-integration/index.js'
import type { ServerRuntime } from '../../utils/maintenance-lock.js'
import { fenceNonCanonicalRefOrKey } from '../../utils/security-utils.js'
import {
    findCanonicalRegistryKey,
    isEffectiveNetworkTransport,
    resolveEffectiveProjectRegistry,
} from '../../utils/workspace-resolver.js'
import {
    PROJECT_KEY_CONTROL_CHAR_RE,
    isForbiddenProjectKey,
} from '../../utils/project-registry-guards.js'
import { injectTokenEstimate } from '../../observability/token-estimator.js'
import { sanitizeDisplayIdentifier } from './fencing-helpers.js'
import type { BriefingConfig, ResourceResult } from './shared.js'

/** Successful result from resolveGitHubRepo */
export interface GitHubRepoResolved {
    owner: string
    repo: string
    branch: string | null
    lastModified: string
    /** Narrowed non-null reference — safe to use without `!` after guard */
    github: GitHubIntegration
    /** Canonical project registry key when resolved through PROJECT_REGISTRY */
    registryKey?: string
}

export function isResourceError(
    result: GitHubRepoResolved | ResourceResult
): result is ResourceResult {
    return 'data' in result
}

export interface ResolvedTargetGithub {
    github: GitHubIntegration
    expectedOwner?: string
    registryKey?: string
}

/** Resolve the GitHub integration for an explicit `rawTargetRepo`, or a ResourceResult error. */
export function resolveTargetRepoGithub(
    config: BriefingConfig | undefined,
    rawTargetRepo: string,
    runtime: ServerRuntime | undefined,
    lastModified: string
): ResolvedTargetGithub | ResourceResult {
    const targetRepo = rawTargetRepo.trim()
    const cleanSlug = targetRepo.startsWith('@') ? targetRepo.slice(1) : targetRepo
    const slugSegments = cleanSlug.split('/')
    if (
        rawTargetRepo.length > 255 ||
        PROJECT_KEY_CONTROL_CHAR_RE.test(rawTargetRepo) ||
        isForbiddenProjectKey(rawTargetRepo) ||
        !/^@?[a-zA-Z0-9_.-]+(\/[a-zA-Z0-9_.-]+)?$/.test(targetRepo) ||
        slugSegments.some((segment) => segment === '.' || segment === '..')
    ) {
        return {
            data: injectTokenEstimate({ error: 'Invalid repository name format' }),
            annotations: { lastModified },
        }
    }
    const registry = resolveEffectiveProjectRegistry(
        config?.projectRegistry,
        runtime,
        config?.allowedIoRoots
    )

    let expectedOwner: string | undefined
    let registryKey: string | undefined = findCanonicalRegistryKey(targetRepo, registry)
    if (registryKey === undefined) {
        const parts = targetRepo.split('/')
        const ownerPart = parts[0]
        const repoPart = parts[1]
        if (
            parts.length === 2 &&
            ownerPart !== undefined &&
            !ownerPart.startsWith('@') &&
            repoPart !== undefined
        ) {
            const matchedRepo = findCanonicalRegistryKey(repoPart, registry)
            if (matchedRepo !== undefined) {
                registryKey = matchedRepo
                expectedOwner = ownerPart
            }
        }
    }

    if (registry !== undefined && registryKey !== undefined && Object.hasOwn(registry, registryKey)) {
        const entry = registry[registryKey]
        if (entry && typeof entry.path === 'string' && entry.path.trim() !== '') {
            const github = getGitHubIntegration(entry.path, runtime)
            return {
                github,
                registryKey,
                ...(expectedOwner !== undefined ? { expectedOwner } : {}),
            }
        }
        return {
            data: injectTokenEstimate({
                error: 'GitHub integration not available',
                hint: `Workspace '${fenceNonCanonicalRefOrKey(registryKey)}' has no local repository path configured.`,
            }),
            annotations: { lastModified },
        }
    }
    if (targetRepo.trim().toLowerCase() === 'default') {
        return {
            data: injectTokenEstimate({ error: 'GitHub integration not available' }),
            annotations: { lastModified },
        }
    }
    return {
        data: injectTokenEstimate({
            error: `Repository not found in registry: ${sanitizeDisplayIdentifier(targetRepo, 64)}`,
        }),
        annotations: { lastModified },
    }
}

/** Fall back to the first registered project that is a valid git repo (default project first). */
export async function resolveFallbackRegistryRepo(
    config: BriefingConfig | undefined,
    runtime: ServerRuntime | undefined,
    lastModified: string
): Promise<GitHubRepoResolved | undefined> {
    const registry = resolveEffectiveProjectRegistry(
        config?.projectRegistry,
        runtime,
        config?.allowedIoRoots
    )
    if (!registry) return undefined
    let fallbackKeys = Object.keys(registry)

    if (config?.defaultProjectNumber !== undefined) {
        const defaultKey = fallbackKeys.find(
            (key) => registry[key]?.project_number === config.defaultProjectNumber
        )
        if (defaultKey) {
            fallbackKeys = [defaultKey, ...fallbackKeys.filter((k) => k !== defaultKey)]
        }
    }

    const candidates: { key: string; path: string }[] = []
    for (const key of fallbackKeys) {
        const project = registry[key]
        if (project && typeof project.path === 'string' && project.path.trim() !== '') {
            candidates.push({ key, path: project.path })
        }
    }

    for (let offset = 0; offset < candidates.length; offset += 4) {
        const batch = candidates.slice(offset, offset + 4)
        // eslint-disable-next-line no-await-in-loop -- bounded concurrent fallback probing preserves registry priority order
        const settled = await Promise.allSettled(
            batch.map(async (item): Promise<GitHubRepoResolved | undefined> => {
                const fallbackGithub = getGitHubIntegration(item.path, runtime)
                const fallbackRepoInfo = await fallbackGithub.getRepoInfo()
                if (fallbackRepoInfo.owner && fallbackRepoInfo.repo) {
                    return {
                        owner: fallbackRepoInfo.owner,
                        repo: fallbackRepoInfo.repo,
                        branch: fallbackRepoInfo.branch ?? null,
                        lastModified,
                        github: fallbackGithub,
                        registryKey: item.key,
                    }
                }
                return undefined
            })
        )
        for (const outcome of settled) {
            if (outcome.status === 'fulfilled' && outcome.value !== undefined) {
                return outcome.value
            }
        }
    }

    return undefined
}

/** Resolve fallback registry repo or build a structured detection error when owner/repo are missing. */
export async function resolveMissingRepoFallback(
    config: BriefingConfig | undefined,
    targetRepo: string | undefined,
    runtime: ServerRuntime | undefined,
    lastModified: string,
    branch: string | null | undefined
): Promise<GitHubRepoResolved | ResourceResult> {
    const registry = resolveEffectiveProjectRegistry(
        config?.projectRegistry,
        runtime,
        config?.allowedIoRoots
    )
    const hasRegistry = registry !== undefined && Object.keys(registry).length > 0

    if ((targetRepo === undefined || targetRepo.trim() === '') && hasRegistry) {
        const fallback = await resolveFallbackRegistryRepo(config, runtime, lastModified)
        if (fallback) return fallback
    }

    return {
        data: injectTokenEstimate({
            error: 'Could not detect repository',
            hint: hasRegistry
                ? 'Use a repository-specific URI suffix (e.g., memory://github/status/{repo}) for multi-project setups, or ensure the fallback project is a valid git repository.'
                : 'Run the MCP server from a valid git repository or configure PROJECT_REGISTRY.',
            ...(branch ? { branch: fenceNonCanonicalRefOrKey(branch) } : {}),
        }),
        annotations: { lastModified },
    }
}

/**
 * Resolve GitHub owner/repo or return a ResourceResult error.
 *
 * Encapsulates the three-step guard pattern used by all GitHub resource
 * handlers: check github integration → getRepoInfo → validate owner/repo.
 */
export async function resolveGitHubRepo(
    github: GitHubIntegration | null | undefined,
    config?: BriefingConfig,
    targetRepo?: string,
    runtime?: ServerRuntime
): Promise<GitHubRepoResolved | ResourceResult> {
    const lastModified = new Date().toISOString()

    const trimmedTarget = targetRepo?.trim()
    const hasExplicitTarget =
        targetRepo !== undefined && trimmedTarget !== undefined && trimmedTarget !== ''
    // [BOUNDARY] Suppress default github when effective network transport is active (`isEffectiveNetworkTransport(runtime)`) and targetRepo is omitted to prevent host-CWD repo leakage over HTTP.
    let activeGithub =
        !hasExplicitTarget && isEffectiveNetworkTransport(runtime) ? undefined : github
    let expectedOwner: string | undefined
    let registryKey: string | undefined
    if (hasExplicitTarget) {
        const target = resolveTargetRepoGithub(config, targetRepo, runtime, lastModified)
        if ('data' in target) return target
        activeGithub = target.github
        expectedOwner = target.expectedOwner
        registryKey = target.registryKey
    }

    if (!activeGithub) {
        const effRegistry = resolveEffectiveProjectRegistry(
            config?.projectRegistry,
            runtime,
            config?.allowedIoRoots
        )
        const hasRegistry = effRegistry !== undefined && Object.keys(effRegistry).length > 0
        return {
            data: injectTokenEstimate({
                error: 'GitHub integration not available',
                hint: hasRegistry
                    ? 'Set GITHUB_TOKEN, or ensure the dynamic repo URI correctly matches a registered project.'
                    : 'Set GITHUB_TOKEN securely.',
            }),
            annotations: { lastModified },
        }
    }

    const repoInfo = await activeGithub.getRepoInfo()
    const owner = repoInfo.owner
    const repo = repoInfo.repo

    if (
        expectedOwner !== undefined &&
        owner !== null &&
        owner !== '' &&
        owner.toLowerCase() !== expectedOwner.toLowerCase()
    ) {
        return {
            data: injectTokenEstimate({
                error: `Repository owner mismatch: expected '${fenceNonCanonicalRefOrKey(expectedOwner)}', got '${fenceNonCanonicalRefOrKey(owner)}'`,
            }),
            annotations: { lastModified },
        }
    }

    if (!owner || !repo) {
        return resolveMissingRepoFallback(
            config,
            hasExplicitTarget ? targetRepo : undefined,
            runtime,
            lastModified,
            repoInfo.branch
        )
    }

    return {
        owner,
        repo,
        branch: repoInfo.branch ?? null,
        lastModified,
        github: activeGithub,
        ...(registryKey !== undefined ? { registryKey } : {}),
    }
}
