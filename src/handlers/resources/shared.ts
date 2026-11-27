/**
 * Memory Journal MCP Server - Resource Shared Types & Helpers
 *
 * Shared types, helpers, and utilities used by all resource group modules.
 */

import type { IDatabaseAdapter } from '../../database/core/interfaces.js'
export {
    safeDecodeUriSegment,
    fenceUntrustedInline,
    sliceUntrustedInline,
    getBaseUri,
} from './uri-and-fencing.js'
import type { VectorSearchManager } from '../../vector/vector-search-manager/index.js'
import type { ToolFilterConfig } from '../../filtering/tool-filter.js'
import type { McpIcon, ProjectRegistryEntry } from '../../types/index.js'
import type { GitHubIntegration } from '../../github/github-integration/index.js'
import type { ServerRuntime } from '../../utils/maintenance-lock.js'
import { injectTokenEstimate } from '../../observability/token-estimator.js'
import {
    findCanonicalRegistryKey,
    getActiveSessionProject,
    loadProjectRegistryFromConfig,
    resolveWorkspaceFromFilePath,
} from '../../utils/workspace-resolver.js'
import {
    isForbiddenProjectKey,
    sameWorkspaceScope,
    uniqueWorkspaceForProject,
    workspaceForProject,
} from '../../utils/write-scope.js'
import {
    resolveMissingRepoFallback,
    resolveTargetRepoGithub,
} from './github-repo-resolver.js'

// ============================================================================
// GitHub Resource Guard
// ============================================================================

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

/**
 * Resolve GitHub owner/repo or return a ResourceResult error.
 *
 * Encapsulates the three-step guard pattern used by all GitHub resource
 * handlers: check github integration → getRepoInfo → validate owner/repo.
 *
 * @param github - The default GitHub integration instance
 * @param config - The briefing configuration containing project registry
 * @param targetRepo - Optional target repository name to dynamically resolve
 * @returns Resolved repo info, or a ResourceResult error to return directly
 */
export async function resolveGitHubRepo(
    github: GitHubIntegration | null | undefined,
    config?: BriefingConfig,
    targetRepo?: string,
    runtime?: ServerRuntime
): Promise<GitHubRepoResolved | ResourceResult> {
    const lastModified = new Date().toISOString()

    let activeGithub = github
    let expectedOwner: string | undefined
    let registryKey: string | undefined
    const trimmedTarget = targetRepo?.trim()
    const normalizedTarget = trimmedTarget !== undefined && trimmedTarget !== '' ? trimmedTarget : undefined
    if (normalizedTarget !== undefined) {
        const target = resolveTargetRepoGithub(config, normalizedTarget, runtime, lastModified)
        if ('data' in target) return target
        activeGithub = target.github
        expectedOwner = target.expectedOwner
        registryKey = target.registryKey
    }

    if (!activeGithub) {
        const hasRegistry =
            config?.projectRegistry && Object.keys(config.projectRegistry).length > 0
        return {
            data: {
                error: 'GitHub integration not available',
                hint: hasRegistry
                    ? 'Set GITHUB_TOKEN, or assure the dynamic repo URI correctly matches a registered project.'
                    : 'Set GITHUB_TOKEN securely.',
            },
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
            data: {
                error: `Repository owner mismatch: expected '${expectedOwner}', got '${owner}'`,
            },
            annotations: { lastModified },
        }
    }

    if (!owner || !repo) {
        return resolveMissingRepoFallback(config, normalizedTarget, runtime, lastModified, repoInfo.branch)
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

/**
 * [INVARIANT] Resource-scoped wrapper around `resolveGitHubRepo` (H21):
 * when `targetRepo` is omitted in multi-project setups or when `defaultWorkspaceId: 'default'`
 * has no registered path, resolve via `resourceWorkspace(context)` instead of leaking
 * the server process CWD's `context.github`.
 */
export async function resolveScopedGitHubRepo(
    context: ResourceContext,
    targetRepo?: string
): Promise<GitHubRepoResolved | ResourceResult> {
    const lastModified = new Date().toISOString()
    const trimmedTarget = targetRepo?.trim()
    if (trimmedTarget !== undefined && trimmedTarget !== '') {
        return resolveGitHubRepo(context.github, context.briefingConfig, trimmedTarget, context.runtime)
    }
    const ws = resourceWorkspace(context)
    const reg = context.briefingConfig?.projectRegistry ?? loadProjectRegistryFromConfig()
    const hasRegistry = reg !== undefined && Object.keys(reg).length > 0
    const effectiveTarget = findCanonicalRegistryKey(ws, reg)

    if (effectiveTarget !== undefined) {
        const entryPath =
            reg !== undefined && Object.hasOwn(reg, effectiveTarget)
                ? reg[effectiveTarget]?.path
                : undefined
        if (entryPath !== undefined && entryPath.trim() !== '') {
            return resolveGitHubRepo(
                context.github,
                context.briefingConfig,
                effectiveTarget,
                context.runtime
            )
        }
        return {
            data: {
                error: 'GitHub integration not available',
                hint: `Workspace '${effectiveTarget}' does not have a registered repository path.`,
            },
            annotations: { lastModified },
        }
    }
    const configuredDefault =
        context.briefingConfig?.defaultWorkspaceId?.trim().toLowerCase() === 'default'
    if (hasRegistry || configuredDefault || (ws !== 'default' && ws !== '*')) {
        return {
            data: {
                error: 'GitHub integration not available',
                hint: `Workspace '${ws}' does not have a registered repository path.`,
            },
            annotations: { lastModified },
        }
    }
    return resolveGitHubRepo(context.github, context.briefingConfig, undefined, context.runtime)
}

/**
 * Type guard: returns true if the result is a ResourceResult error.
 */
export function isResourceError(
    result: GitHubRepoResolved | ResourceResult
): result is ResourceResult {
    return 'data' in result
}

/**
 * Configuration for the memory://briefing resource.
 * All values have sensible defaults — users opt-in via env vars or CLI flags.
 */
export interface BriefingConfig {
    /** Number of recent commits to include in git history (default: 3) */
    commitCount: number
    /** Number of recent journal entries to include (default: 3) */
    entryCount: number
    /** Number of recent session summaries to display (default: 1) */
    summaryCount?: number | undefined
    /** Include team DB entries in briefing preview (default: false) */
    includeTeam: boolean
    /** Number of open issues to list with titles; 0 = hide (default: 0) */
    issueCount: number
    /** Number of PRs to list with titles; 0 = hide unless prStatusBreakdown is true (default: 0) */
    prCount: number
    /** Show PR status breakdown (open/merged/closed) instead of simple count (default: false) */
    prStatusBreakdown: boolean
    /** Number of milestones to list in briefing; 0 = hide (default: 3) */
    milestoneCount?: number | undefined
    /** Path to the user's rules file (served via memory://rules) */
    rulesFilePath?: string | undefined
    /** Path to the user's skills directory (served via memory://skills) */
    skillsDirPath?: string | undefined
    /** Number of recent workflow runs to list; 0 = hide unless workflowStatusBreakdown is true (default: 0) */
    workflowCount: number
    /** Show workflow run status breakdown (passing/failing/pending) (default: false) */
    workflowStatusBreakdown: boolean
    /** Aggregate Copilot review state across recent PRs in briefing (default: false) */
    copilotReviews: boolean
    /** Workflow summary string for the memory://workflows resource (env: MEMORY_JOURNAL_WORKFLOW_SUMMARY) */
    workflowSummary?: string | undefined
    /** Default GitHub Project number for Kanban resources and issue tools (env: DEFAULT_PROJECT_NUMBER) */
    defaultProjectNumber?: number | undefined
    /** Default workspace ID for isolating journal entries */
    defaultWorkspaceId?: string | undefined
    /** Project registry mapping dynamic repo IDs to local paths and kanban boards */
    projectRegistry?: Record<string, ProjectRegistryEntry> | undefined

    /** Allowlisted directory roots for strict filesystem jailing of agent read access */
    allowedIoRoots?: string[] | undefined
    /** Minimum significance score for entries to be included in the briefing (default: 0.3) */
    briefingImportanceThreshold?: number | undefined
    /**
     * Graph & git pivots in the briefing (default: true): per-entry link degree (`↔N` / `⚪`),
     * commit→entry refs (`→#id`), recency-scoped active threads and 14-day unlinked rate.
     * Disable with `--no-briefing-graph`, `BRIEFING_GRAPH=false`, or config `briefingGraph: false`.
     */
    graphPivots?: boolean | undefined
    /**
     * Insights row (default: true): GitHub repo stats/traffic and the analytics digest.
     * `false` hides the row AND skips its GitHub API calls and digest query
     * (`--no-briefing-insights`, `BRIEFING_INSIGHTS=false`, config `briefingInsights: false`).
     */
    insights?: boolean | undefined
    /** Server instruction verbosity level forwarded to `memory://instructions`. */
    instructionLevel?: 'essential' | 'detailed' | 'full' | undefined
}

/** Default briefing configuration — preserves pre-existing behavior */
export const DEFAULT_BRIEFING_CONFIG: BriefingConfig = {
    commitCount: 3,
    entryCount: 3,
    summaryCount: 1,
    includeTeam: false,
    issueCount: 0,
    prCount: 0,
    prStatusBreakdown: false,
    milestoneCount: 3,
    workflowCount: 0,
    workflowStatusBreakdown: false,
    copilotReviews: false,
    briefingImportanceThreshold: 0.3,
    graphPivots: true,
    insights: true,
}

/**
 * Resolve the workspace a resource/prompt read should scope to.
 * Priority: configured non-`default` workspace > configured project number (unless the
 * configured workspace is `default`) > session workspace > session project > registered cwd
 * > `default`.
 * [INVARIANT] A configured `defaultWorkspaceId: 'default'` must not short-circuit session
 * context (H1); session is consulted before cwd.
 */
export function resourceWorkspace(context: {
    briefingConfig?: Partial<BriefingConfig> | undefined
    runtime?: ServerRuntime | object | null | undefined
}): string {
    const cfg = context.briefingConfig
    const registry = cfg?.projectRegistry ?? loadProjectRegistryFromConfig()
    const canonicalize = (raw: string): string =>
        findCanonicalRegistryKey(raw, registry) ?? raw
    const rawCfgId = cfg?.defaultWorkspaceId?.trim()
    const configuredDefault =
        rawCfgId !== undefined &&
        findCanonicalRegistryKey(rawCfgId, registry) === undefined &&
        rawCfgId.toLowerCase() === 'default'
    if (rawCfgId !== undefined && !isForbiddenProjectKey(rawCfgId) && !configuredDefault) {
        return canonicalize(rawCfgId)
    }
    // [INTENT] A configured `default` is never rewritten from the configured project or cwd,
    // but an active session still wins over it.
    const sessionCtx = getActiveSessionProject(context.runtime)
    const uniqueFor = (projNum: number | undefined): string | undefined =>
        projNum !== undefined && registry !== undefined
            ? uniqueWorkspaceForProject(projNum, registry)
            : undefined

    const byConfiguredProject = configuredDefault ? undefined : uniqueFor(cfg?.defaultProjectNumber)
    if (byConfiguredProject !== undefined) return byConfiguredProject
    const rawSessionWs = sessionCtx.workspaceId?.trim()
    if (rawSessionWs !== undefined && !isForbiddenProjectKey(rawSessionWs)) {
        const matchedSession = findCanonicalRegistryKey(rawSessionWs, registry)
        if (matchedSession !== undefined) return matchedSession
        return rawSessionWs.toLowerCase() === 'default'
            ? (uniqueFor(sessionCtx.projectNumber) ?? 'default')
            : rawSessionWs
    }
    const bySessionProject = uniqueFor(sessionCtx.projectNumber)
    if (bySessionProject !== undefined) return bySessionProject
    if (
        !configuredDefault &&
        registry !== undefined &&
        process.env['NODE_ENV'] !== 'test' &&
        process.env['VITEST'] !== 'true'
    ) {
        const byCwd = resolveWorkspaceFromFilePath(process.cwd(), { projectRegistry: registry })
        if (byCwd !== undefined && byCwd.workspaceId.toLowerCase() !== 'test') {
            return canonicalize(byCwd.workspaceId)
        }
    }
    return canonicalize('default')
}

function effectiveDefaultWorkspace(
    cfg: Partial<BriefingConfig> | undefined,
    registry: Record<string, ProjectRegistryEntry> | undefined
): string {
    const rawDefaultWs = cfg?.defaultWorkspaceId?.trim()
    const target =
        rawDefaultWs !== undefined && !isForbiddenProjectKey(rawDefaultWs)
            ? rawDefaultWs
            : 'default'
    return registry !== undefined ? (findCanonicalRegistryKey(target, registry) ?? target) : target
}

/**
 * Return `cfg.defaultProjectNumber` only when `canonicalWs` is the effective default
 * workspace (`cfg.defaultWorkspaceId`, or `'default'` when omitted) AND the project
 * number is not claimed by a different workspace in `registry`.
 */
export function resolveOwnedDefaultProjectNumber(
    cfg: Partial<BriefingConfig> | undefined,
    canonicalWs: string,
    registry: Record<string, ProjectRegistryEntry> | undefined
): number | undefined {
    const defaultProj = cfg?.defaultProjectNumber
    if (defaultProj === undefined) return undefined
    const effectiveDefaultWs = effectiveDefaultWorkspace(cfg, registry)
    if (!sameWorkspaceScope(effectiveDefaultWs, canonicalWs, registry)) {
        return undefined
    }
    try {
        const owner = workspaceForProject(defaultProj, registry)
        return owner === undefined || sameWorkspaceScope(owner, canonicalWs, registry)
            ? defaultProj
            : undefined
    } catch {
        return undefined
    }
}

/**
 * Resolve the positive `project_number` active for `wsId` so team and analytics
 * resources sharing a workspace key stay isolated by project.
 */
export function resourceProjectNumber(
    context: {
        briefingConfig?: Partial<BriefingConfig> | undefined
        runtime?: ServerRuntime | object | null | undefined
    },
    wsId: string
): number | undefined {
    const cfg = context.briefingConfig
    const registry = cfg?.projectRegistry ?? loadProjectRegistryFromConfig()
    const canonical =
        registry !== undefined ? (findCanonicalRegistryKey(wsId, registry) ?? wsId) : wsId
    const registryProject =
        registry !== undefined && Object.hasOwn(registry, canonical)
            ? registry[canonical]?.project_number
            : undefined
    if (registryProject !== undefined) return registryProject

    const ownedDefault = resolveOwnedDefaultProjectNumber(cfg, canonical, registry)
    if (ownedDefault !== undefined) return ownedDefault

    const sessionCtx = getActiveSessionProject(context.runtime)
    const sessionWs = sessionCtx.workspaceId?.trim()
    const canonicalSessionWs =
        sessionWs !== undefined && !isForbiddenProjectKey(sessionWs)
            ? registry !== undefined
                ? (findCanonicalRegistryKey(sessionWs, registry) ?? sessionWs)
                : sessionWs
            : undefined
    const defaultOwner =
        registry !== undefined ? (findCanonicalRegistryKey('default', registry) ?? 'default') : 'default'
    const sessionScopeWs = canonicalSessionWs ?? defaultOwner

    const matchesOwner = (projNum: number): boolean => {
        try {
            const owner = workspaceForProject(projNum, registry)
            return owner === undefined || sameWorkspaceScope(owner, canonical, registry)
        } catch {
            return false
        }
    }

    if (
        sessionCtx.projectNumber !== undefined &&
        sameWorkspaceScope(sessionScopeWs, canonical, registry) &&
        matchesOwner(sessionCtx.projectNumber)
    ) {
        return sessionCtx.projectNumber
    }
    return undefined
}

export interface ResourceContext {
    db: IDatabaseAdapter
    teamDb?: IDatabaseAdapter | undefined
    vectorManager?: VectorSearchManager | undefined
    filterConfig?: ToolFilterConfig | null | undefined
    github?: GitHubIntegration | null | undefined
    briefingConfig?: BriefingConfig | undefined
    runtime?: ServerRuntime | undefined
    resourceCount?: number | undefined
}

/**
 * Resource handler result with optional annotations for MCP 2025-11-25
 */
export interface ResourceResult {
    data: unknown
    annotations?: {
        lastModified?: string | undefined // ISO 8601 timestamp
    } | undefined
}

/**
 * Internal resource definition with db handler
 */
export interface InternalResourceDef {
    uri: string
    name: string
    title: string
    description: string
    mimeType: string
    icons?: McpIcon[] // MCP 2025-11-25 icons
    annotations?: {
        audience?: ('user' | 'assistant')[]
        priority?: number
        lastModified?: string
        autoRead?: boolean
        sessionInit?: boolean
        ttlMs?: number
        cacheScope?: 'session' | 'global' | 'none'
    }
    capabilities?: {
        requiresTeamScope?: boolean
        requiresAdminScope?: boolean
        requiresAuditScope?: boolean
    }
    handler: (uri: string, context: ResourceContext) => unknown
}

/**
 * Calculate milestone completion percentage from open/closed issue counts.
 * Shared helper to avoid duplicated logic across resource handlers.
 */
export function milestoneCompletionPct(openIssues: number, closedIssues: number): number {
    const total = openIssues + closedIssues
    return total > 0 ? Math.round((closedIssues / total) * 100) : 0
}

/**
 * Attach `_meta.tokenEstimate` to a JSON resource payload via `injectTokenEstimate`, populating
 * `serializedPayloadCache` in one pass so `createResourceReadHandler` avoids a second stringify.
 */
export function withResourceTokenMeta(payload: object): unknown {
    return injectTokenEstimate(payload)
}
