/**
 * Briefing Resource — Barrel
 *
 * Composes the sub-modules (GitHub, context, user message) into
 * `briefingResource` and `dynamicBriefingResource` exported for MCP registration.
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
    parsePinSessionOption,
    safeDecodeUriSegment,
} from '../../shared.js'
import { isFilterEffectivelyReadOnly } from '../../../../filtering/tool-filter.js'
import type { BriefingConfig, InternalResourceDef, ResourceContext, ResourceResult } from '../../shared.js'
import { buildGitHubSection } from './github-section.js'
import {
    safeBuildJournalContext,
    buildTeamContext,
    buildGraphContext,
    type JournalContext,
} from './context-section.js'
import { formatUserMessage } from './user-message.js'
import { relativeAge } from './user-message-sections.js'
import { buildInsightsSection } from './insights-section.js'
import { buildBriefingSystemSummary, type SystemContext } from './system-section.js'
import {
    buildGraphPivots,
    degreeSuffix,
    resolveBriefingToolNaming,
    resolveToolHintName,
} from './graph-pivots-section.js'
import {
    buildUnresolvedRepoBriefing,
    resolveBriefingScope,
    resolveSystemRepoPath,
} from './scope-resolver.js'
import { collectStaleVectorUpgradeNotice } from './vector-notice.js'
import { loadBriefingAuditAssuranceAsync, type BriefingAuditAssurance } from './audit-section.js'
import { resolveHintCodemodeAccess } from '../instructions.js'
import {
    createFanOutGate,
    settleBriefingGitHubSection,
    settleBriefingSystemSection,
} from './fan-out.js'

export { yieldForAsyncFanOut } from './fan-out.js'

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

function buildBriefingToolHints(
    filterConfig: ResourceContext['filterConfig'],
    codemodeFullAccess: boolean
): {
    expand: string
    link: string
    summary: string
    team: string
} {
    const resolvedLink = resolveToolHintName(
        filterConfig,
        'link_entries',
        'mj.relationships.linkEntries',
        'link_entries',
        codemodeFullAccess
    )
    const canLink =
        !filterConfig || (!isFilterEffectivelyReadOnly(filterConfig) && resolvedLink !== '')
    return {
        expand: resolveToolHintName(
            filterConfig,
            'visualize_relationships',
            'mj.relationships.visualizeRelationships({ entry_id, depth: 2 })',
            'visualize_relationships',
            codemodeFullAccess
        ),
        link: canLink ? resolvedLink : '',
        summary: resolveToolHintName(
            filterConfig,
            'get_entry_by_id',
            'mj.core.getEntryById',
            'get_entry_by_id',
            codemodeFullAccess
        ),
        team: resolveToolHintName(
            filterConfig,
            'team_get_entry_by_id',
            'mj.team.teamGetEntryById',
            'team_get_entry_by_id',
            codemodeFullAccess
        ),
    }
}

function hasEnabledGithubFeatures(config: typeof DEFAULT_BRIEFING_CONFIG): boolean {
    return (
        config.issueCount > 0 ||
        config.prCount > 0 ||
        config.prStatusBreakdown ||
        (config.milestoneCount ?? 3) > 0 ||
        config.workflowCount > 0 ||
        config.workflowStatusBreakdown ||
        config.copilotReviews ||
        config.insights !== false
    )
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
    const shownUnfencedTexts: string[] = []
    for (const e of journal.latestEntries) {
        if (typeof e.rawDedupText === 'string' && e.rawDedupText.length > 0) {
            shownUnfencedTexts.push(e.rawDedupText)
        }
    }
    for (const s of journal.sessionSummaries ?? []) {
        if (typeof s.rawDedupText === 'string' && s.rawDedupText.length > 0) {
            shownUnfencedTexts.push(s.rawDedupText)
        }
    }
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
                  healthyDirtyPaths,
                  shownUnfencedTexts
              )
            : undefined
    const graphStats = buildGraphContext(
        context,
        journal.workspaceId,
        journal.projectScoped === true ? undefined : journal.totalEntries,
        {
            includeHubs: graphPivots === undefined || graphPivots.activeThreads.length === 0,
            includeOrphanRatio: graphPivots === undefined,
        }
    )
    return { graphPivots, graphStats }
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
    auditAssurance?: BriefingAuditAssurance | undefined
}): string {
    const { context, config, activeGithub, journal, github, system, team, insights, auditAssurance } = params
    const { graphPivots, graphStats } = buildBriefingGraphSection(context, config, journal, github, system)
    const toolNaming = resolveBriefingToolNaming(context.filterConfig)
    const toolHints = buildBriefingToolHints(context.filterConfig, resolveHintCodemodeAccess(context))
    const latestPreviews = journal.latestEntries.map(
        (e) => `#${String(e.id)} (${e.type})${degreeSuffix(graphPivots, e.id)}: ${e.preview}`
    )
    const teamLatestPreviews =
        config.includeTeam && team?.teamLatestEntries && team.teamLatestEntries.length > 0
            ? team.teamLatestEntries.map((e) => `#${String(e.id)} (${e.type}): ${e.preview}`)
            : undefined
    const summaryPreviews = journal.sessionSummaries
        ? journal.sessionSummaries.map((s) => {
              const age = s.timestamp ? relativeAge(s.timestamp) : null
              const staleDays = age?.endsWith('d ago') ? Number.parseInt(age, 10) : 0
              const ageSuffix = Number.isFinite(staleDays) && staleDays >= 2 && age ? ` · ${age}` : ''
              return `#${String(s.id)} (${s.type})${degreeSuffix(graphPivots, s.id)}${ageSuffix}: ${s.preview}`
          })
        : null
    const githubConfigured = resolveGithubApiConfigured(activeGithub, context.github)
    const ciSuppressed = github !== null ? github.ciSuppressed === true : true
    const vectorUpgradeNotice = collectStaleVectorUpgradeNotice(
        context,
        config,
        journal.workspaceId ?? system.workspaceId ?? config.defaultWorkspaceId ?? 'default',
        team !== undefined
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
        githubFeaturesEnabled: hasEnabledGithubFeatures(config),
        ioRootCount: system.ioRootCount,
        hasLocalRepo: system.hasLocalRepo,
        ...(system.codeMapPath !== null ? { codeMapPath: system.codeMapPath } : {}),
        workspaceId: journal.workspaceId ?? system.workspaceId,
        deprecationWarnings: context.runtime?.metrics?.getDeprecationWarnings() ?? [],
        ...(vectorUpgradeNotice !== undefined ? { vectorUpgradeNotice } : {}),
        ...(auditAssurance !== undefined ? { auditAssurance } : {}),
    })
}

function buildBriefingSyncSections(
    context: ResourceContext,
    config: BriefingConfig,
    activeProjectNumber: number | undefined,
    activeWorkspaceId: string | undefined
): {
    journal: JournalContext
    team: ReturnType<typeof buildTeamContext> | undefined
    insights: ReturnType<typeof buildInsightsSection> | null
} {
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
    return { journal, team, insights }
}

async function buildSystemAndAuditAsync(
    context: ResourceContext,
    config: BriefingConfig,
    systemRepoPath: string | null | undefined,
    journalWorkspaceId: string,
    onFanOutStarted: () => void
): Promise<{
    system: ReturnType<typeof settleBriefingSystemSection>
    auditAssurance: Awaited<ReturnType<typeof loadBriefingAuditAssuranceAsync>>
}> {
    let system: ReturnType<typeof settleBriefingSystemSection>
    try {
        const rawSystem = await buildBriefingSystemSummary(
            config,
            context.filterConfig,
            systemRepoPath,
            context.resourceCount,
            journalWorkspaceId,
            { lite: true, onFanOutStarted }
        )
        system = settleBriefingSystemSection(
            { status: 'fulfilled', value: rawSystem },
            config,
            journalWorkspaceId,
            context.filterConfig
        )
    } catch (reason: unknown) {
        system = settleBriefingSystemSection(
            { status: 'rejected', reason },
            config,
            journalWorkspaceId,
            context.filterConfig
        )
    }
    const auditAssurance = await loadBriefingAuditAssuranceAsync({
        db: context.db,
        workspaceId: journalWorkspaceId,
        config,
        repoRoot: systemRepoPath,
        headHashHint: system.gitHistory?.commits[0]?.hash,
        networkTransport: context.runtime?.networkTransport,
    })
    return { system, auditAssurance }
}

async function buildBriefingData(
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

    const trimmedDefaultWs = config.defaultWorkspaceId?.trim() ?? ''
    const journalWorkspaceId =
        activeWorkspaceId ?? (trimmedDefaultWs.length > 0 ? trimmedDefaultWs : 'default')
    const systemRepoPath = resolveSystemRepoPath(
        context,
        config,
        hasRegistry,
        activeRepoPath,
        activeWorkspaceId,
        targetRepo
    )

    // [INTENT] Start network/git + audit-assurance work first so synchronous SQLite queries overlap it;
    // the bounded gate lets cold-cache repo resolution spawn its subprocesses before SQLite blocks.
    const gate = createFanOutGate()
    const githubPromise = buildGitHubSection(
        activeGithub,
        config,
        activeRepoPath !== undefined ? activeWorkspaceId : undefined,
        activeGithub !== undefined ? context.runtime : undefined,
        gate.githubStarted
    )
    const systemAndAuditPromise = buildSystemAndAuditAsync(
        context,
        config,
        systemRepoPath,
        journalWorkspaceId,
        gate.systemStarted
    )
    const settledPromise = Promise.allSettled([githubPromise, systemAndAuditPromise])
    await gate.wait()
    const { journal, team, insights } = buildBriefingSyncSections(
        context,
        config,
        activeProjectNumber,
        activeWorkspaceId
    )
    const [githubSettled, sysAuditSettled] = await settledPromise
    const github = settleBriefingGitHubSection(githubSettled)
    const system =
        sysAuditSettled.status === 'fulfilled'
            ? sysAuditSettled.value.system
            : settleBriefingSystemSection(sysAuditSettled, config, journalWorkspaceId, context.filterConfig)
    const resolvedWs = journal.workspaceId ?? journalWorkspaceId
    const auditAssurance =
        sysAuditSettled.status === 'fulfilled' && resolvedWs === journalWorkspaceId
            ? sysAuditSettled.value.auditAssurance
            : await loadBriefingAuditAssuranceAsync({
                  db: context.db,
                  workspaceId: resolvedWs,
                  config,
                  repoRoot: systemRepoPath,
                  headHashHint: system.gitHistory?.commits[0]?.hash,
                  networkTransport: context.runtime?.networkTransport,
              })
    const userMessage = renderBriefingUserMessage({
        context,
        config,
        activeGithub,
        journal,
        github,
        system,
        team,
        insights,
        auditAssurance,
    })

    return {
        data: userMessage,
        annotations: { lastModified: journal.lastModified },
    }
}
