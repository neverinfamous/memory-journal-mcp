/**
 * Briefing Resource — Barrel
 *
 * Composes the sub-modules (GitHub, context, user message) into the
 * single `briefingResource` definition exported for MCP registration.
 */

import { ICON_BRIEFING } from '../../../../constants/icons.js'
import {
    withPriority,
    withSessionInit,
    withAutoRead,
    withCacheHints,
    ASSISTANT_FOCUSED,
} from '../../../../utils/resource-annotations.js'
import {
    DEFAULT_BRIEFING_CONFIG,
    getBaseUri,
    safeDecodeUriSegment,
} from '../../shared.js'
import { sanitizeDisplayIdentifier } from '../../fencing-helpers.js'
import { isFilterEffectivelyReadOnly } from '../../../../filtering/tool-filter.js'
import { logger } from '../../../../utils/logger.js'
import type { InternalResourceDef, ResourceContext, ResourceResult } from '../../shared.js'
import { buildGitHubSection } from './github-section.js'
import {
    safeBuildJournalContext,
    buildTeamContext,
    buildGraphContext,
    type JournalContext,
} from './context-section.js'
import { formatUserMessage } from './user-message.js'
import { buildInsightsSection } from './insights-section.js'
import { buildBriefingSystemSummary, type SystemContext } from './system-section.js'
import {
    buildGraphPivots,
    degreeSuffix,
    resolveBriefingToolNaming,
    resolveToolHintName,
} from './graph-pivots-section.js'
import { canAccessTeamSilently, isTeamFilterAllowed } from '../../../tools/search/helpers.js'
import { resolveBriefingScope } from './scope-resolver.js'

function parsePinSessionOption(uri: string): boolean {
    const hashIdx = uri.indexOf('#')
    const withoutHash = hashIdx === -1 ? uri : uri.slice(0, hashIdx)
    const queryIdx = withoutHash.indexOf('?')
    if (queryIdx === -1) return true
    return new URLSearchParams(withoutHash.slice(queryIdx + 1)).get('pin_session')?.trim().toLowerCase() !== 'false'
}

export const briefingResource: InternalResourceDef = {
    uri: 'memory://briefing',
    name: 'Initial Briefing',
    title: 'Session Initialization Context',
    description:
        'AUTO-READ AT SESSION START: Returns the exact markdown string to display to the user for the briefing.',
    mimeType: 'text/markdown',
    icons: [ICON_BRIEFING],
    annotations: withCacheHints(0, 'none', withAutoRead(withSessionInit(withPriority(1.0, ASSISTANT_FOCUSED)))),
    handler: async (uri: string, context: ResourceContext) => {
        return buildBriefingData(context, undefined, { pinSession: parsePinSessionOption(uri) })
    },
}

export const dynamicBriefingResource: InternalResourceDef = {
    uri: 'memory://briefing/{+repo}',
    name: 'Dynamic Briefing',
    title: 'Project-Specific Session Context',
    description:
        'Project-specific briefing context for AI agents. Same as memory://briefing but targets a specific repository name from the registered workspaces.',
    mimeType: 'text/markdown',
    icons: [ICON_BRIEFING],
    annotations: withCacheHints(0, 'none', withPriority(0.9, ASSISTANT_FOCUSED)),
    handler: async (uri: string, context: ResourceContext) => {
        const pinSession = parsePinSessionOption(uri)
        const match = /^memory:\/\/briefing\/(.+)$/.exec(getBaseUri(uri))
        const repoName = match?.[1] ? safeDecodeUriSegment(match[1]) : undefined
        return buildBriefingData(context, repoName, { pinSession })
    },
}

function buildFallbackSystemContext(
    config: typeof DEFAULT_BRIEFING_CONFIG,
    workspaceId: string,
    filterConfig?: ResourceContext['filterConfig']
): SystemContext {
    return {
        version: '',
        toolCount: 0,
        resourceCount: 0,
        promptCount: 0,
        localTime: '',
        gitHistory: null,
        testHealth: null,
        filterSummary: null,
        isReadonly: filterConfig ? isFilterEffectivelyReadOnly(filterConfig) : false,
        ioRootCount: config.allowedIoRoots?.length ?? 0,
        hasCodeMap: false,
        codeMapPath: null,
        hasLocalRepo: false,
        lastReleaseDaysAgo: null,
        localCheck: null,
        workspaceId,
    }
}

function buildBriefingToolHints(filterConfig: ResourceContext['filterConfig']): {
    expand: string
    link: string
    summary: string
    team: string
} {
    const canLink =
        !filterConfig ||
        (!isFilterEffectivelyReadOnly(filterConfig) &&
            resolveToolHintName(filterConfig, 'link_entries', 'mj.relationships.linkEntries') !== '')
    return {
        expand: resolveToolHintName(
            filterConfig,
            'visualize_relationships',
            'mj.relationships.visualizeRelationships({ entry_id, depth: 2 })'
        ),
        link: canLink
            ? resolveToolHintName(filterConfig, 'link_entries', 'mj.relationships.linkEntries')
            : '',
        summary: resolveToolHintName(filterConfig, 'get_entry_by_id', 'mj.core.getEntryById'),
        team: resolveToolHintName(filterConfig, 'team_get_entry_by_id', 'mj.team.teamGetEntryById'),
    }
}

function resolveGithubApiConfigured(
    activeGithub: ResourceContext['github'],
    contextGithub: ResourceContext['github']
): boolean {
    if (activeGithub !== undefined && activeGithub !== null) {
        return typeof activeGithub.isApiAvailable === 'function'
            ? activeGithub.isApiAvailable()
            : true
    }
    if (contextGithub !== undefined && contextGithub !== null) {
        return typeof contextGithub.isApiAvailable === 'function'
            ? contextGithub.isApiAvailable()
            : true
    }
    return true
}

function hasBriefingJournalData(journal: JournalContext): boolean {
    return (
        journal.totalEntries > 0 ||
        journal.latestEntries.length > 0 ||
        (journal.sessionSummaries?.length ?? 0) > 0
    )
}

function buildBriefingGraphSection(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    journal: JournalContext,
    github: Awaited<ReturnType<typeof buildGitHubSection>>,
    system: SystemContext
): {
    graphPivots: ReturnType<typeof buildGraphPivots>
    graphStats: ReturnType<typeof buildGraphContext>
} {
    if (!hasBriefingJournalData(journal)) return { graphPivots: undefined, graphStats: undefined }
    const localGit = github?.localGitStatus
    const healthyDirtyPaths =
        localGit && !localGit.error && localGit.degraded !== true && !localGit.isClean
            ? localGit.dirtyPaths
            : undefined
    const graphPivots =
        config.graphPivots !== false
            ? buildGraphPivots(
                  context,
                  journal.workspaceId,
                  [
                      ...journal.latestEntries.map((e) => e.id),
                      ...(journal.sessionSummaries ?? []).map((s) => s.id),
                  ],
                  system.gitHistory?.commits.map((c) => c.hash) ?? [],
                  undefined,
                  healthyDirtyPaths
              )
            : undefined
    const graphStats = buildGraphContext(context, journal.workspaceId, journal.totalEntries, {
        includeHubs: graphPivots === undefined || graphPivots.activeThreads.length === 0,
        includeOrphanRatio: graphPivots === undefined,
    })
    return { graphPivots, graphStats }
}

interface StaleVectorUpgradeNotice {
    scope: 'personal' | 'team' | 'both'
    itemCount: number
    personalToolHint?: string | undefined
    teamToolHint?: string | undefined
}

function collectStaleVectorUpgradeNotice(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    workspaceId: string
): StaleVectorUpgradeNotice | undefined {
    const readStaleCount = (vm: ResourceContext['vectorManager'], label: string): number => {
        if (vm === undefined || vm === null) return 0
        try {
            const stats = vm.getStats()
            if (!stats.formatVersionStale || stats.rebuildInProgress) return 0
            return stats.itemCount !== null && stats.itemCount > 0 ? stats.itemCount : 0
        } catch (error: unknown) {
            logger.debug('Skipping stale vector briefing notice after stats read error', {
                module: 'BRIEFING',
                target: label,
                error: error instanceof Error ? error.message : String(error),
            })
            return 0
        }
    }
    const personalCount = readStaleCount(context.vectorManager, 'personal')
    const teamAllowed =
        context.teamDb !== undefined &&
        isTeamFilterAllowed('team_get_vector_index_stats', { filterConfig: context.filterConfig }) &&
        canAccessTeamSilently(
            'search_entries',
            {
                teamDb: context.teamDb,
                config: {
                    ...(config.defaultWorkspaceId !== undefined ? { defaultWorkspaceId: config.defaultWorkspaceId } : {}),
                    ...(config.defaultProjectNumber !== undefined ? { defaultProjectNumber: config.defaultProjectNumber } : {}),
                    ...(config.projectRegistry !== undefined ? { projectRegistry: config.projectRegistry } : {}),
                    teamDefaultRole: context.runtime?.teamDefaultRole ?? 'denied',
                    ...(context.filterConfig !== undefined ? { filterConfig: context.filterConfig } : {}),
                },
            },
            workspaceId
        )
    const teamCount = teamAllowed ? readStaleCount(context.teamVectorManager, 'team') : 0
    if (personalCount === 0 && teamCount === 0) return undefined
    const scope =
        personalCount > 0 && teamCount > 0
            ? 'both'
            : personalCount > 0
              ? 'personal'
              : 'team'
    const personalToolHint = resolveToolHintName(
        context.filterConfig,
        'rebuild_vector_index',
        'mj.admin.rebuildVectorIndex'
    )
    const teamToolHint = resolveToolHintName(
        context.filterConfig,
        'team_rebuild_vector_index',
        'mj.team.teamRebuildVectorIndex'
    )
    return {
        scope,
        itemCount: personalCount + teamCount,
        ...(personalToolHint !== '' ? { personalToolHint } : {}),
        ...(teamToolHint !== '' ? { teamToolHint } : {}),
    }
}

function renderBriefingUserMessage(params: {
    context: ResourceContext
    config: typeof DEFAULT_BRIEFING_CONFIG
    activeGithub: ResourceContext['github']
    journal: JournalContext
    github: Awaited<ReturnType<typeof buildGitHubSection>>
    system: SystemContext
    team: ReturnType<typeof buildTeamContext>
    insights: ReturnType<typeof buildInsightsSection>
}): string {
    const { context, config, activeGithub, journal, github, system, team, insights } = params
    const { graphPivots, graphStats } = buildBriefingGraphSection(
        context,
        config,
        journal,
        github,
        system
    )
    const toolNaming = resolveBriefingToolNaming(context.filterConfig)
    const toolHints = buildBriefingToolHints(context.filterConfig)
    const latestPreviews = journal.latestEntries.map(
        (e) => `#${e.id} (${e.type})${degreeSuffix(graphPivots, e.id)}: ${e.preview}`
    )
    const teamLatestPreviews =
        config.includeTeam && team?.teamLatestEntries && team.teamLatestEntries.length > 0
            ? team.teamLatestEntries.map((e) => `#${e.id} (${e.type}): ${e.preview}`)
            : undefined
    const summaryPreviews = journal.sessionSummaries
        ? journal.sessionSummaries.map(
              (s) => `#${s.id} (${s.type})${degreeSuffix(graphPivots, s.id)}: ${s.preview}`
          )
        : null
    const githubConfigured = resolveGithubApiConfigured(activeGithub, context.github)
    const ciSuppressed = github !== null ? github.ciSuppressed === true : true
    const vectorUpgradeNotice = collectStaleVectorUpgradeNotice(
        context,
        config,
        journal.workspaceId ?? system.workspaceId ?? config.defaultWorkspaceId ?? 'default'
    )

    return formatUserMessage({
        repoName: github?.repo ?? 'local',
        branchName: github?.branch ?? 'unknown',
        ciStatus: github?.ci ?? 'unknown',
        ...(ciSuppressed ? { ciSuppressed: true } : {}),
        ...(config.entryCount <= 0 ? { entriesSuppressed: true } : {}),
        totalEntries: journal.totalEntries,
        latestPreviews,
        ...(teamLatestPreviews !== undefined ? { teamLatestPreviews } : {}),
        summaryPreviews,
        github,
        ...(config.includeTeam && team?.teamInfo.totalEntries !== undefined
            ? { teamTotalEntries: team.teamInfo.totalEntries }
            : {}),
        analyticsInsights: insights ?? undefined,
        graphSummary: graphStats,
        ...(graphPivots !== undefined ? { graphPivots } : {}),
        toolNaming,
        toolHints,
        gitHistory: system.gitHistory ?? undefined,
        isReadonly: system.isReadonly,
        includeTeam: config.includeTeam,
        teamConfigured: !!context.teamDb,
        githubConfigured,
        ioRootCount: system.ioRootCount,
        hasLocalRepo: system.hasLocalRepo,
        ...(system.codeMapPath !== null ? { codeMapPath: system.codeMapPath } : {}),
        workspaceId: journal.workspaceId ?? system.workspaceId,
        deprecationWarnings: context.runtime?.metrics?.getDeprecationWarnings() ?? [],
        ...(vectorUpgradeNotice !== undefined ? { vectorUpgradeNotice } : {}),
    })
}

function buildUnresolvedRepoBriefing(context: ResourceContext, unresolvedRepo: string): ResourceResult {
    const safeRepo = sanitizeDisplayIdentifier(unresolvedRepo)
    const listHint = resolveToolHintName(
        context.filterConfig,
        'list_projects',
        'mj.admin.listProjects'
    )
    return {
        data: `# Briefing · ${safeRepo}\n\nWorkspace \`${safeRepo}\` is not a registered project in \`projectRegistry\`. Use \`${listHint}\` (or the project registry) to find a registered repository name, or read \`memory://briefing/default\`.`,
        annotations: {
            lastModified: new Date().toISOString(),
        },
    }
}

function settleBriefingGitHubSection(
    githubSettled: PromiseSettledResult<Awaited<ReturnType<typeof buildGitHubSection>>>
): Awaited<ReturnType<typeof buildGitHubSection>> {
    if (githubSettled.status === 'fulfilled') return githubSettled.value
    logger.warning('Briefing GitHub section failed (degraded)', {
        module: 'BRIEFING',
        operation: 'github-section',
        error:
            githubSettled.reason instanceof Error
                ? githubSettled.reason.message
                : String(githubSettled.reason),
    })
    return null
}

function settleBriefingSystemSection(
    systemSettled: PromiseSettledResult<SystemContext>,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    journalWorkspaceId: string,
    filterConfig?: ResourceContext['filterConfig']
): SystemContext {
    if (systemSettled.status === 'fulfilled') return systemSettled.value
    logger.warning('Briefing system section failed (degraded)', {
        module: 'BRIEFING',
        operation: 'system-section',
        error:
            systemSettled.reason instanceof Error
                ? systemSettled.reason.message
                : String(systemSettled.reason),
    })
    return buildFallbackSystemContext(config, journalWorkspaceId, filterConfig)
}

function resolveSystemRepoPath(
    context: ResourceContext,
    config: typeof DEFAULT_BRIEFING_CONFIG,
    hasRegistry: boolean,
    activeRepoPath: string | undefined,
    activeWorkspaceId: string | undefined,
    targetRepo: string | undefined
): string | null | undefined {
    const hasExplicitTarget = targetRepo !== undefined && targetRepo.trim() !== ''
    // [BOUNDARY] Over HTTP/stateless transports the server's working directory belongs to the host, so
    // local git/CHANGELOG/code-map/health probes only run for registry-configured repo paths.
    const suppressSystemCwd =
        hasExplicitTarget ||
        context.runtime?.networkTransport === true ||
        (activeWorkspaceId !== undefined &&
            activeWorkspaceId !== '*' &&
            activeRepoPath === undefined &&
            (activeWorkspaceId !== 'default' ||
                hasRegistry ||
                config.defaultWorkspaceId?.trim().toLowerCase() === 'default'))
    return activeRepoPath ?? (suppressSystemCwd ? null : undefined)
}

export async function buildBriefingData(
    context: ResourceContext,
    targetRepo?: string,
    options?: { pinSession?: boolean }
): Promise<ResourceResult> {
    const config = { ...DEFAULT_BRIEFING_CONFIG, ...context.briefingConfig }
    const { hasRegistry, activeGithub, activeRepoPath, activeWorkspaceId, activeProjectNumber, unresolvedRepo } =
        resolveBriefingScope(context, config, targetRepo, options)

    if (unresolvedRepo !== undefined) {
        return buildUnresolvedRepoBriefing(context, unresolvedRepo)
    }

    const journalWorkspaceId = activeWorkspaceId || config.defaultWorkspaceId?.trim() || 'default'
    const systemRepoPath = resolveSystemRepoPath(
        context,
        config,
        hasRegistry,
        activeRepoPath,
        activeWorkspaceId,
        targetRepo
    )

    // [INTENT] Start network/git work first so the synchronous SQLite journal queries overlap it.
    const settledPromise = Promise.allSettled([
        buildGitHubSection(
            activeGithub,
            config,
            activeRepoPath !== undefined ? activeWorkspaceId : undefined,
            ...(activeGithub !== undefined && context.runtime !== undefined ? [context.runtime] : [])
        ),
        buildBriefingSystemSummary(
            config,
            context.filterConfig,
            systemRepoPath,
            context.resourceCount,
            journalWorkspaceId,
            { lite: true }
        ),
    ])
    const journal = safeBuildJournalContext(context, config, activeProjectNumber, activeWorkspaceId)
    const team = config.includeTeam
        ? buildTeamContext(
              context,
              config,
              activeProjectNumber,
              activeWorkspaceId,
              journal.mirrorCandidates
          )
        : undefined
    const insights =
        config.insights !== false && hasBriefingJournalData(journal)
            ? buildInsightsSection(context, activeWorkspaceId, { includeTopImportance: false })
            : null
    const [githubSettled, systemSettled] = await settledPromise
    const github = settleBriefingGitHubSection(githubSettled)
    const system = settleBriefingSystemSection(
        systemSettled,
        config,
        journalWorkspaceId,
        context.filterConfig
    )
    const userMessage = renderBriefingUserMessage({
        context,
        config,
        activeGithub,
        journal,
        github,
        system,
        team,
        insights,
    })

    return {
        data: userMessage,
        annotations: { lastModified: journal.lastModified },
    }
}
