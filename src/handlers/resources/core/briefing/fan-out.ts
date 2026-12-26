/**
 * Briefing — Async Fan-Out Gate & Section Settlement
 *
 * Coordinates the overlap between async GitHub/system fan-out (REST, `git`, fs probes) and the
 * synchronous SQLite journal queries in `buildBriefingData`, and settles the async sections with
 * structured degradation instead of failing the whole briefing.
 */

import { isFilterEffectivelyReadOnly } from '../../../../filtering/tool-filter.js'
import { logger } from '../../../../utils/logger.js'
import { isEffectiveNetworkTransport } from '../../../../utils/workspace-resolver.js'
import type { DEFAULT_BRIEFING_CONFIG, ResourceContext } from '../../shared.js'
import { loadBriefingAuditAssuranceAsync, type BriefingAuditAssurance } from './audit-section.js'
import { buildGitHubSection } from './github-section.js'
import { buildBriefingSystemSummary, type SystemContext } from './system-section.js'

/**
 * [INVARIANT] Upper bound on how long sync SQLite work waits for cold-cache repo resolution
 * (`getRepoInfo()` git subprocesses, project-root fs walk) to start REST/`git` fan-out.
 * Warm caches signal within one macrotask, so the steady-state cost is ~0 ms.
 */
export const FAN_OUT_WARMUP_CAP_MS = 25

/** Yield one macrotask so already-resolved async sections can start REST/git fan-out. */
export function yieldForAsyncFanOut(): Promise<void> {
    return new Promise<void>((resolve) => {
        setImmediate(resolve)
    })
}

export interface FanOutGate {
    /** Called by `buildGitHubSection` once REST/`git` fan-out has started (idempotent). */
    readonly githubStarted: () => void
    /** Called by `buildBriefingSystemSummary` once `git log`/fs probes have started (idempotent). */
    readonly systemStarted: () => void
    /** Called by `loadBriefingAuditAssuranceAsync` once `git`/cache probes have started (idempotent). */
    readonly auditStarted: () => void
    /** Resolve when tracked sections signalled or the cap elapsed, whichever comes first. */
    readonly wait: () => Promise<void>
}

/**
 * Create a bounded gate so cold-cache repo resolution can start its subprocesses before the
 * synchronous SQLite block monopolizes the event loop.
 */
export function createFanOutGate(
    capMs: number = FAN_OUT_WARMUP_CAP_MS,
    options?: { trackAudit?: boolean }
): FanOutGate {
    let resolveGithub: () => void = () => undefined
    let resolveSystem: () => void = () => undefined
    let resolveAudit: () => void = () => undefined
    const githubReady = new Promise<void>((resolve) => {
        resolveGithub = resolve
    })
    const systemReady = new Promise<void>((resolve) => {
        resolveSystem = resolve
    })
    const auditReady = new Promise<void>((resolve) => {
        resolveAudit = resolve
    })
    const tracked =
        options?.trackAudit === true
            ? [githubReady, systemReady, auditReady]
            : [githubReady, systemReady]
    const wait = async (): Promise<void> => {
        await yieldForAsyncFanOut()
        let timer: NodeJS.Timeout | undefined
        const capped = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, capMs)
            timer.unref()
        })
        try {
            await Promise.race([Promise.all(tracked).then(() => undefined), capped])
        } finally {
            // [SIDE-EFFECT] Always clear the cap timer so warm-cache reads leave no pending handles.
            if (timer !== undefined) clearTimeout(timer)
        }
    }
    return {
        githubStarted: () => {
            resolveGithub()
        },
        systemStarted: () => {
            resolveSystem()
        },
        auditStarted: () => {
            resolveAudit()
        },
        wait,
    }
}

export function buildFallbackSystemContext(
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

export function settleBriefingGitHubSection(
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

export function settleBriefingSystemSection(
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

export function settleBriefingAuditSection(
    auditSettled: PromiseSettledResult<BriefingAuditAssurance | undefined>
): BriefingAuditAssurance | undefined {
    if (auditSettled.status === 'fulfilled') return auditSettled.value
    logger.warning('Briefing Assurance section failed (degraded)', {
        module: 'BRIEFING',
        operation: 'audit-assurance',
        error:
            auditSettled.reason instanceof Error
                ? auditSettled.reason.message
                : String(auditSettled.reason),
    })
    return undefined
}

async function reloadAssuranceForResolvedWorkspaceAsync(params: {
    context: ResourceContext
    config: typeof DEFAULT_BRIEFING_CONFIG
    registry?: typeof DEFAULT_BRIEFING_CONFIG.projectRegistry
    resolvedWorkspaceId: string
    systemRepoPath: string | null | undefined
    system: SystemContext
}): Promise<BriefingAuditAssurance | undefined> {
    const [settled] = await Promise.allSettled([
        loadBriefingAuditAssuranceAsync({
            db: params.context.db,
            workspaceId: params.resolvedWorkspaceId,
            config: params.config,
            ...(params.registry !== undefined ? { registry: params.registry } : {}),
            repoRoot: params.systemRepoPath,
            headHashHint: params.system.gitHistory?.commits[0]?.hash,
            networkTransport: isEffectiveNetworkTransport(params.context.runtime),
        }),
    ])
    return settleBriefingAuditSection(settled)
}

/**
 * [INTENT] Overlap async GitHub/system/audit probes with synchronous SQLite journal queries,
 * ensuring cold-cache subprocesses start before synchronous SQLite monopolizes the event loop
 * and settling each section independently so an Assurance error never wipes SystemContext.
 */
export async function runBriefingFanOutAsync<TSync extends { resolvedWorkspaceId: string }>(params: {
    context: ResourceContext
    config: typeof DEFAULT_BRIEFING_CONFIG
    registry?: typeof DEFAULT_BRIEFING_CONFIG.projectRegistry
    activeGithub: ResourceContext['github']
    activeRepoPath: string | undefined
    activeWorkspaceId: string | undefined
    systemRepoPath: string | null | undefined
    journalWorkspaceId: string
    runSyncWork: () => TSync
}): Promise<{
    sync: TSync
    github: Awaited<ReturnType<typeof buildGitHubSection>>
    system: SystemContext
    auditAssurance: BriefingAuditAssurance | undefined
}> {
    const {
        context,
        config,
        registry,
        activeGithub,
        activeRepoPath,
        activeWorkspaceId,
        systemRepoPath,
        journalWorkspaceId,
        runSyncWork,
    } = params
    const gate = createFanOutGate(FAN_OUT_WARMUP_CAP_MS, { trackAudit: true })
    const githubPromise = buildGitHubSection(
        activeGithub,
        config,
        activeRepoPath !== undefined ? activeWorkspaceId : undefined,
        activeGithub !== undefined ? context.runtime : undefined,
        gate.githubStarted
    )
    const systemPromise = buildBriefingSystemSummary(
        config,
        context.filterConfig,
        systemRepoPath,
        context.resourceCount,
        journalWorkspaceId,
        { lite: true, onFanOutStarted: gate.systemStarted, runtime: context.runtime }
    )
    const auditPromise = loadBriefingAuditAssuranceAsync({
        db: context.db,
        workspaceId: journalWorkspaceId,
        config,
        ...(registry !== undefined ? { registry } : {}),
        repoRoot: systemRepoPath,
        networkTransport: isEffectiveNetworkTransport(context.runtime),
        onFanOutStarted: gate.auditStarted,
    })
    const settledPromise = Promise.allSettled([githubPromise, systemPromise, auditPromise])
    await gate.wait()
    const sync = runSyncWork()
    const [githubSettled, systemSettled, auditSettled] = await settledPromise
    const github = settleBriefingGitHubSection(githubSettled)
    const system = settleBriefingSystemSection(
        systemSettled,
        config,
        journalWorkspaceId,
        context.filterConfig
    )
    const auditAssurance =
        sync.resolvedWorkspaceId === journalWorkspaceId
            ? settleBriefingAuditSection(auditSettled)
            : await reloadAssuranceForResolvedWorkspaceAsync({
                  context,
                  config,
                  ...(registry !== undefined ? { registry } : {}),
                  resolvedWorkspaceId: sync.resolvedWorkspaceId,
                  systemRepoPath,
                  system,
              })
    return { sync, github, system, auditAssurance }
}
