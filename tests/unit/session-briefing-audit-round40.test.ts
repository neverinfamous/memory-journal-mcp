import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createFastGitRepo, runFastGit } from '../helpers/git-test-repo.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import { buildServerOptions } from '../../src/cli/server-options-builder.js'
import {
    resolveUnconflictedDefaultProject,
    resolveUnconflictedDefaultWorkspace,
    validateProjectRegistryObject,
} from '../../src/cli/server-options-parsers.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { CORE_HELP } from '../../src/constants/instructions/core.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    buildAnchoredEntriesForPathsSql,
    buildStaleAnchorSummarySql,
} from '../../src/database/sqlite-adapter/graph-pivots-signals.js'
import { queryActiveThreads, queryRecentNeighborhood } from '../../src/database/sqlite-adapter/graph-pivots.js'
import { getGitPromptDefinitions } from '../../src/handlers/prompts/git.js'
import { getLoadBriefingPromptDefinitions } from '../../src/handlers/prompts/load-briefing.js'
import { buildSummaryPromptText } from '../../src/handlers/prompts/workflow-prompt-builders.js'
import { DEFAULT_BRIEFING_CONFIG, type BriefingConfig } from '../../src/handlers/resources/briefing-config.js'
import { selectActiveThreads, normalizeActiveThreadDedupKey } from '../../src/handlers/resources/core/briefing/active-thread-selection.js'
import { selectLatestBriefingEntries } from '../../src/handlers/resources/core/briefing/context-section.js'
import { assertValidCliProjectedFileScope } from '../../src/cli/commands/project-config-helper.js'
import {
    clearBriefingAssuranceCache,
    loadBriefingAuditAssuranceAsync,
} from '../../src/handlers/resources/core/briefing/audit-section.js'
import { parseGitCommitLines } from '../../src/handlers/resources/core/briefing/system-section-helpers.js'
import { fenceUntrustedList, sliceUntrustedInline } from '../../src/handlers/resources/fencing-helpers.js'
import { readResource, validateResourceSubscription } from '../../src/handlers/resources/index.js'
import { getWorkflowPromptDefinitions } from '../../src/handlers/prompts/workflow.js'
import { resolveActiveBriefingConfig } from '../../src/server/mcp-server/tool-registration/register-tools-helpers.js'
import { hasInvalidRepoPathSegments } from '../../src/utils/workspace-registry-paths.js'
import { hasRawUriTraversalSegments } from '../../src/audit/audit-line-parser.js'
import { getProjectTools } from '../../src/handlers/tools/admin/project-tools.js'
import * as auditGitMod from '../../src/handlers/tools/audit-trust-git.js'
import { isDomainRelevantTouch } from '../../src/handlers/tools/audit-trust-domain-matchers.js'
import { evaluateDbOnlyAuditTrust, evaluateGitAuditTrust } from '../../src/handlers/tools/audit-trust-scoring.js'
import { getFsFallbackToolDefinitions } from '../../src/handlers/tools/core/dummy-healing/fs-fallbacks.js'
import { resolveGitWorkingDirAsync } from '../../src/handlers/tools/git-workdir-async.js'
import { resolveGitWorkingDir } from '../../src/handlers/tools/git-workdir.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { getAuditResourceDef } from '../../src/audit/audit-resource.js'
import { AuditLogger } from '../../src/audit/audit-logger.js'
import { GitHubIntegration } from '../../src/github/github-integration/index.js'
import { getIoTools } from '../../src/handlers/tools/io/tools.js'
import { resolveDefaultProjectNumberOption } from '../../src/cli/server-options-scope.js'
import { syncCliTopLevelDefaults } from '../../src/cli/commands/project-config-helper.js'
import {
    clearBriefingVectorNoticeCache,
    collectStaleVectorUpgradeNotice,
} from '../../src/handlers/resources/core/briefing/vector-notice.js'
import { healIncomingToolCallParams } from '../../src/server/mcp-server/tool-registration/call-arg-normalizer.js'
import { deepCamelToSnake as deepDispatchCamelToSnake } from '../../src/handlers/tools/codemode/dispatch-key-normalizer.js'
import { convertKeysToSnakeCase } from '../../src/codemode/api/key-normalizer.js'
import {
    handleUpdateConfiguration,
    updateConfigurationSchema,
} from '../../src/handlers/tools/admin/update_configuration.js'
import { mapResourceReadError } from '../../src/server/mcp-server/tool-registration/resource-read-errors.js'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { extractAuditScopeFromUri } from '../../src/audit/audit-query-helpers.js'
import { resolveToolCallAuditScope } from '../../src/audit/audit-file-helpers.js'
import { auditOperation } from '../../src/audit/interceptor.js'
import {
    clearActiveSessionProject,
    getActiveSessionProject,
    setActiveSessionProject,
} from '../../src/utils/workspace-resolver-session.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { applyDomainToolInterceptions } from '../../src/codemode/normalizers/domain-tool-interceptions.js'
import { normalizeDispatchParams } from '../../src/handlers/tools/codemode/dispatch-scope.js'
import { getAuditTrustTools } from '../../src/handlers/tools/audit-trust.js'
import { buildGraphPivots } from '../../src/handlers/resources/core/briefing/graph-pivots-section.js'
import {
    extractAuditScopeFromArgs,
    extractAuditScopeFromPromptArgs,
} from '../../src/audit/audit-query-helpers.js'
import { loadAndValidateProjectRegistry } from '../../src/cli/commands/project-config-helper.js'
import {
    resolveAutoPruneScope,
    resolveEffectiveProjectRegistry,
    resolveProjectContext,
    resolveWorkspaceFromFilePath,
    sanitizeScopeConfigForNetwork,
} from '../../src/utils/workspace-resolver.js'
import { checkRegistryConflicts, syncDiskTopLevelDefaultsAndValidate } from '../../src/codemode/api/types.js'
import { parseStdinAuditTrustRequest } from '../../src/cli/commands/audit-trust-stdin.js'
import { buildGraphNeighborhoodMarkdown } from '../../src/handlers/resources/graph-neighborhood.js'
import { extractExecuteCodeAuditScope } from '../../src/audit/audit-codemode-scope.js'
import { isDummyToolAllowedByFilter } from '../../src/handlers/tools/dummy-filter-helpers.js'
import { parseToolFilter } from '../../src/filtering/tool-filter.js'
import { GetProjectSchemaMcp } from '../../src/handlers/tools/admin/schemas.js'
import { resolveSingleProjectFromRegistry } from '../../src/server/mcp-server/tool-registration/call-interceptor-helpers.js'
import { wrapToolHandlerWithInterceptors } from '../../src/handlers/tools/arg-interceptions.js'
import { createAuditInterceptor } from '../../src/audit/interceptor.js'
import { activeProjectRegistry as activeWriteRegistry } from '../../src/utils/write-scope.js'
import { canonicalizeMemoryResourceUri, getRequiredScope } from '../../src/auth/scope-map.js'
import { resolveKnownFallbackAuditName } from '../../src/server/mcp-server/tool-registration/fallback-interceptors.js'
import { getBaseUri } from '../../src/handlers/resources/fencing-helpers.js'
import { enrichEntryParamsAndBatch } from '../../src/codemode/api/cross-group-aliases.js'
import { stripRemovedNetworkDefaultScope } from '../../src/utils/project-registry-guards.js'
import {
    createDeleteProjectFn,
    createListProjectsFn,
    createRegisterProjectFn,
    createUpdateProjectFn,
} from '../../src/codemode/api/project-registry-ops.js'
import { attachResourceQueryHandler } from '../../src/server/resource-query-registration.js'
import { extractSensitiveTargetFromArgs } from '../../src/audit/audit-filter-helpers.js'
import { attachCallToolInterceptor } from '../../src/server/mcp-server/tool-registration/call-interceptor.js'
import { formatToolFailure } from '../../src/server/mcp-server/tool-registration/resource-read-errors.js'
import { applyToolHealingArgs, enforcePreHealingToolGuards } from '../../src/handlers/tools/call-guards.js'
import { callTool, getTools } from '../../src/handlers/tools/index.js'
import { getPrompts } from '../../src/handlers/prompts/index.js'
import { toPromptDefinitions } from '../../src/server/definition-parsers.js'
import { PermissionError } from '../../src/types/errors.js'
import * as issueLoggerMod from '../../src/utils/issue-logger.js'
import { MetricsAccumulator } from '../../src/observability/index.js'

function gitExec(cwd: string, args: string[]): string {
    return runFastGit(cwd, args)
}

describe('Session Briefing Audit — Round 40 Regression Suite', () => {
    let tmpDir: string
    let db: DatabaseAdapter

    beforeEach(async () => {
        clearBriefingAssuranceCache()
        tmpDir = path.join(os.tmpdir(), `mj-briefing-r40-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
    })

    afterEach(() => {
        vi.restoreAllMocks()
        clearBriefingAssuranceCache()
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    })

    it('P1-1 & P2-L1: isolates Assurance git/DB errors from SystemContext and excludes critical_blocker runs in db_only active counts', async () => {
        const repoDir = path.join(tmpDir, 'repo-fault')
        const [sha = ''] = createFastGitRepo(repoDir, [
            {
                message: 'feat: init',
                files: {
                    'test-server/code-map.md': '# Code Map\n',
                    'a.ts': 'export const a = 1\n',
                },
            },
        ])

        db.recordAuditRun({
            workspaceId: 'repo-fault',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: sha,
            passCount: 1,
            outcome: 'findings_open',
            openCounts: { critical: 1, high: 0, moderate: 0, low: 0 },
        })
        db.recordAuditRun({
            workspaceId: 'repo-fault',
            projectNumber: 5,
            auditKind: 'code-quality',
            tier: 'core',
            scopePaths: ['*'],
            headSha: sha,
            passCount: 2,
            outcome: 'converged',
        })

        vi.spyOn(auditGitMod, 'buildGitAncestrySnapshotAsync').mockRejectedValue(
            new Error('simulated git ancestry failure')
        )

        const briefingConfig: BriefingConfig = {
            ...DEFAULT_BRIEFING_CONFIG,
            allowedIoRoots: [tmpDir],
            commitCount: 3,
            projectRegistry: {
                'repo-fault': { path: repoDir, project_number: 5, audit_profile: ['doc-audit'] },
            },
        }
        const res = await readResource(
            'memory://briefing/repo-fault',
            db,
            undefined,
            undefined,
            undefined,
            undefined,
            briefingConfig,
            new ServerRuntime()
        )
        const md = String(res.data)
        // SystemContext (codeMapPath) must survive even when buildGitAncestrySnapshotAsync rejects!
        expect(md).toContain('Code map: `test-server/code-map.md`')
        // P2-L1: critical_blocker security run has outcome_weight 0, so only code-quality counts active (1/4 Big4)
        expect(md).toContain('| **Assurance** | 0.00 (🚨 Critical open · 1/4 Big4 · 0/1 Supp) |')

        // DB failure inside getLatestAuditRunId also degrades cleanly without failing memory://briefing
        vi.spyOn(db, 'getLatestAuditRunId').mockImplementation(() => {
            throw new Error('simulated sqlite error')
        })
        const degraded = await loadBriefingAuditAssuranceAsync({
            db,
            workspaceId: 'repo-fault',
            repoRoot: repoDir,
        })
        expect(degraded).toBeUndefined()
    })

    it('P1-2 & P2-L2: preserves CLI/env projectRegistry baselines across register_project reload and short-circuits defaultProject before invalid file key', async () => {
        const cfgPath = path.join(tmpDir, 'mj-config.json')
        const diskRepoDir = path.join(tmpDir, 'disk-repo')
        const cliRepoDir = path.join(tmpDir, 'cli-repo')
        const newRepoDir = path.join(tmpDir, 'new-repo')
        for (const d of [diskRepoDir, cliRepoDir, newRepoDir]) fs.mkdirSync(d, { recursive: true })

        const diskReg = { 'disk-repo': { path: diskRepoDir, project_number: 1 } }
        const cliReg = {
            'disk-repo': { path: diskRepoDir, project_number: 1 },
            'cli-repo': { path: cliRepoDir, project_number: 2 },
        }
        fs.writeFileSync(cfgPath, JSON.stringify({ projectRegistry: diskReg }), 'utf-8')

        const mgr = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, projectRegistry: cliReg },
            },
            cfgPath,
            { projectRegistry: cliReg }
        )
        try {
            const runtime = new ServerRuntime()
            runtime.configManager = mgr
            const regTool = getProjectTools({
                db,
                config: {
                    allowedIoRoots: [tmpDir],
                    projectRegistry: cliReg,
                    briefingConfig: mgr.getConfig().briefingConfig,
                    runtime,
                },
            }).find((t) => t.name === 'register_project')!

            const regRes = (await regTool.handler({
                name: 'new-repo',
                absolute_path: newRepoDir,
                project_number: 3,
            })) as { success: boolean }
            expect(regRes.success).toBe(true)

            // Trigger self-reload immediately (simulating the 500ms fs.watch callback)
            Reflect.apply(Reflect.get(mgr, 'reloadFromFile'), mgr, [])
            const liveReg = mgr.getConfig().briefingConfig.projectRegistry ?? {}
            expect(Object.keys(liveReg).sort()).toEqual(['cli-repo', 'disk-repo', 'new-repo'])
        } finally {
            mgr.close()
        }

        // P2-L2: CLI --default-project overrides malformed file defaultProjectNumber without recording config errors
        const malformedCfgPath = path.join(tmpDir, 'malformed-proj.json')
        fs.writeFileSync(
            malformedCfgPath,
            JSON.stringify({ defaultProjectNumber: { invalid: true } }),
            'utf-8'
        )
        const resolver = new ConfigResolver(
            { name: () => 'serve', getOptionValueSource: () => 'cli' },
            { defaultProject: '5' },
            malformedCfgPath
        )
        const errors: Error[] = []
        const resolvedNum = resolveDefaultProjectNumberOption(resolver, (fn, fallback) => {
            try {
                return fn()
            } catch (e) {
                errors.push(e instanceof Error ? e : new Error(String(e)))
                return fallback
            }
        })
        expect(resolvedNum).toBe(5)
        expect(errors).toHaveLength(0)
    })

    it('P1-3, P2-M1 & P2-M4: scores merge-commit HEADs, falls back past off-branch runs, canonicalizes short SHAs, and invalidates assuranceCache on new commits under commitCount=0', async () => {
        const repoDir = path.join(tmpDir, 'merge-repo')
        fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true })
        gitExec(repoDir, ['init', '--quiet', '-b', 'main'])
        fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const x = 1\n')
        gitExec(repoDir, ['add', '.'])
        gitExec(repoDir, ['commit', '--quiet', '--no-verify', '-m', 'feat: base'])
        const baseSha = gitExec(repoDir, ['rev-parse', 'HEAD'])

        gitExec(repoDir, ['checkout', '--quiet', '-b', 'feature'])
        fs.writeFileSync(path.join(repoDir, 'src', 'feature.ts'), 'export const f = 2\n')
        gitExec(repoDir, ['add', '.'])
        gitExec(repoDir, ['commit', '--quiet', '--no-verify', '-m', 'feat: branch'])

        gitExec(repoDir, ['checkout', '--quiet', 'main'])
        fs.writeFileSync(path.join(repoDir, 'README.md'), '# Main\n')
        gitExec(repoDir, ['add', '.'])
        gitExec(repoDir, ['commit', '--quiet', '--no-verify', '-m', 'docs: main'])
        gitExec(repoDir, ['merge', '--quiet', '--no-ff', 'feature', '-m', 'Merge branch feature'])
        const mergeSha = gitExec(repoDir, ['rev-parse', 'HEAD'])

        // Record short-SHA converged run at merge HEAD + an off-branch non-ancestor run with higher ID
        const ancestorRun = db.recordAuditRun({
            workspaceId: 'merge-repo',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: mergeSha.slice(0, 8),
            passCount: 2,
            outcome: 'converged',
        })
        const offBranchRun = db.recordAuditRun({
            workspaceId: 'merge-repo',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: 'a'.repeat(40),
            passCount: 2,
            outcome: 'converged',
        })

        const snapshot = await auditGitMod.buildGitAncestrySnapshotAsync(repoDir, [
            offBranchRun,
            ancestorRun,
        ])
        expect(snapshot.headSha).toBe(mergeSha)
        // P2-M4: treeBySha stores canonical 40-char mergeSha even though ancestorRun.headSha was 8 chars
        expect(snapshot.treeBySha.has(mergeSha)).toBe(true)

        const evaluated = evaluateGitAuditTrust({
            runs: [offBranchRun, ancestorRun],
            snapshot,
        })
        expect(evaluated.coreScore).toBeGreaterThan(0.13)
        expect(evaluated.driftedFilesCount).toBe(0)
        expect(baseSha).not.toBe(mergeSha)

        // P2-M1: even with headHashHint='' (commitCount: 0), a new semantic commit rotates assuranceCache via HEAD token
        const beforeCommit = await loadBriefingAuditAssuranceAsync({
            db,
            workspaceId: 'merge-repo',
            repoRoot: repoDir,
            headHashHint: '',
        })
        expect(beforeCommit?.driftedFilesCount).toBe(0)

        fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const x = 99\n')
        gitExec(repoDir, ['add', '.'])
        gitExec(repoDir, ['commit', '-m', 'fix: post-audit edit'])

        const afterCommit = await loadBriefingAuditAssuranceAsync({
            db,
            workspaceId: 'merge-repo',
            repoRoot: repoDir,
            headHashHint: '',
        })
        expect(afterCommit?.driftedFilesCount).toBeGreaterThan(0)
    }, 60_000)

    it('P1-4 & P2-M2: enforces networkTransport path redaction on memory://health & load-briefing, gates teamDatabase on SCOPES.TEAM, and blocks relative git/fs paths', async () => {
        const homeFakeDb = 'C:/Users/testuser/Desktop/memory-journal-mcp/data/mj.db'
        const homeFakeBackup = 'C:/Users/testuser/Desktop/memory-journal-mcp/data/backups'
        vi.spyOn(db, 'getHealthStatus').mockReturnValue({
            database: {
                path: homeFakeDb,
                sizeBytes: 1024,
                entryCount: 1,
                deletedEntryCount: 0,
                relationshipCount: 0,
                tagCount: 0,
            },
            backups: { directory: homeFakeBackup, count: 0, lastBackup: null },
        })
        const teamDb = new DatabaseAdapter(':memory:')
        await teamDb.initialize()
        try {
            const netRuntime = new ServerRuntime()
            netRuntime.networkTransport = true

            const healthReadOnly = await runWithAuthContext(
                { authenticated: true, scopes: ['read'], claims: { sub: 'u1', scopes: ['read'] } },
                () =>
                    readResource(
                        'memory://health',
                        db,
                        undefined,
                        undefined,
                        undefined,
                        teamDb,
                        DEFAULT_BRIEFING_CONFIG,
                        netRuntime
                    )
            )
            const healthJson = JSON.stringify(healthReadOnly.data)
            expect(healthJson).not.toContain('testuser')
            expect(healthJson).toContain('"path":"mj.db"')
            expect(healthJson).toContain('"teamDatabase":{"configured":true}')

            const loadPrompt = getLoadBriefingPromptDefinitions()[0]!
            const promptRes = loadPrompt.handler(
                {},
                db,
                undefined,
                undefined,
                {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: {
                        'demo-repo': { path: 'C:/Users/testuser/Desktop/demo-repo', project_number: 5 },
                    },
                },
                netRuntime
            )
            const promptText = (promptRes.messages[0]?.content as { text: string }).text
            expect(promptText).not.toContain('testuser')
            expect(promptText).toContain('<registered>')

            // P2-M2: relative cwd / repo / list_dir paths rejected on networkTransport
            const netCfg = {
                allowedIoRoots: [process.cwd()],
                projectRegistry: { self: { path: process.cwd(), project_number: 5 } },
                runtime: netRuntime,
            }
            expect(() => resolveGitWorkingDir({ cwd: '.' }, netCfg)).toThrow(/Relative cwd/)
            await expect(resolveGitWorkingDirAsync({ repo: './' }, netCfg)).rejects.toThrow(
                /Relative repo/
            )
            const listDir = getFsFallbackToolDefinitions({ db, config: netCfg }).find(
                (t) => t.name === 'list_dir'
            )!
            const listRes = (await listDir.handler({ dir_path: '.' })) as {
                success: boolean
                code: string
            }
            expect(listRes.success).toBe(false)
            expect(listRes.code).toBe('VALIDATION_ERROR')
        } finally {
            teamDb.close()
        }
    })

    it('P2-M5, P2-M6 & SP2: excludes superseded decisions from stale/dirty anchors with indexed EQP, prioritizes non-narrative edges in memory://graph, and demotes evolved hubs', () => {
        const nativeDb = (
            db as unknown as {
                connection: { getNativeDb: () => Parameters<typeof queryRecentNeighborhood>[0] }
            }
        ).connection.getNativeDb()

        const oldDec = db.createEntry({
            content: 'Old decision',
            entryType: 'project_decision',
            workspaceId: 'ws-piv',
            projectNumber: 5,
            anchors: [{ anchorPath: 'src/core.ts', anchorType: 'file', status: 'stale' }],
        })
        const newDec = db.createEntry({
            content: 'New superseding decision',
            entryType: 'project_decision',
            workspaceId: 'ws-piv',
            projectNumber: 5,
            anchors: [{ anchorPath: 'src/core.ts', anchorType: 'file', status: 'valid' }],
        })
        db.linkEntries(newDec.id, oldDec.id, 'evolves_from', undefined, 'ws-piv')

        expect(db.getStaleAnchorSummary(5, 'ws-piv').totalStaleEntries).toBe(0)
        expect(db.getAnchoredEntriesForPaths(['src/core.ts'], 5, 'ws-piv')).toEqual([newDec.id])

        // Verify EXPLAIN QUERY PLAN uses index lookups (no SCAN memory_journal)
        const stalePlan = nativeDb
            .prepare(`EXPLAIN QUERY PLAN ${buildStaleAnchorSummarySql(true)}`)
            .all('ws-piv', '2026-01-01', '2026-01-01T00:00:00Z', 5) as { detail: string }[]
        expect(stalePlan.map((r) => r.detail).join(' | ')).not.toContain('SCAN m ')
        const dirtyPlan = nativeDb
            .prepare(`EXPLAIN QUERY PLAN ${buildAnchoredEntriesForPathsSql(true)}`)
            .all('["src/core.ts"]', 'ws-piv', 5) as { detail: string }[]
        expect(dirtyPlan.map((r) => r.detail).join(' | ')).not.toContain('SCAN m ')

        // P2-M5: commit-narrative resolved edge is Tier 2 behind non-narrative evolves_from (Tier 1)
        const cnA = db.createEntry({
            content: 'cn a',
            tags: ['commit-narrative'],
            workspaceId: 'ws-piv',
            projectNumber: 5,
        })
        const cnB = db.createEntry({
            content: 'cn b',
            tags: ['commit-narrative'],
            workspaceId: 'ws-piv',
            projectNumber: 5,
        })
        db.linkEntries(cnA.id, cnB.id, 'resolved', undefined, 'ws-piv')
        const hood = queryRecentNeighborhood(
            nativeDb,
            new Date(Date.now() - 86_400_000).toISOString(),
            10,
            'ws-piv'
        )
        expect(hood.edges[0]).toMatchObject({ from: newDec.id, to: oldDec.id, type: 'evolves_from' })

        // SP2: hub superseded by live evolves_from successor carries superseded: true and demotes behind un-superseded hub
        const peer1 = db.createEntry({ content: 'Peer 1', workspaceId: 'ws-piv', projectNumber: 5 })
        const peer2 = db.createEntry({ content: 'Peer 2', workspaceId: 'ws-piv', projectNumber: 5 })
        db.linkEntries(peer1.id, oldDec.id, 'references', undefined, 'ws-piv')
        db.linkEntries(peer1.id, newDec.id, 'references', undefined, 'ws-piv')
        db.linkEntries(peer2.id, newDec.id, 'references', undefined, 'ws-piv')
        const rawThreads = queryActiveThreads(
            nativeDb,
            new Date(Date.now() - 86_400_000).toISOString(),
            10,
            'ws-piv'
        )
        const oldRow = rawThreads.find((r) => r.entryId === oldDec.id)
        expect(oldRow?.superseded).toBe(true)
        const picked = selectActiveThreads(rawThreads, new Set())
        expect(picked[0]?.entryId).toBe(newDec.id)
    })

    it('P2-M7, P2-M8, P2-M9, P2-M10, P2-M11 & P2-L3: fences ¦/backticks, filters badge commits before Velocity, rejects %20/{+repo} & invalid query keys, and aligns scoring docs', async () => {
        // P2-M7: literal '¦' inside item cannot spoof UNTRUSTED_LIST_SEPARATOR (' ¦ '), and unclosed backticks neutralize
        const listFenced = fenceUntrustedList(['first ¦ spoofed', 'second'])
        expect(listFenced.split(' ¦ ')).toHaveLength(2)
        const slicedTick = sliceUntrustedInline('Title with `unclosed span', 18, '…')
        expect(slicedTick).not.toContain('`')

        // P2-M8: badge commit at HEAD is excluded from Velocity (N) tally
        const parsedGit = parseGitCommitLines(
            [
                '53f3628\u001fchore(docs): update test badges\u001f0.1',
                'e9c88dc\u001ffix(core): real high-impact fix\u001f0.8',
                '6c7b6cb\u001fchore: minor cleanup\u001f0.2',
            ].join('\n'),
            2,
            false
        )
        expect(parsedGit.commits).toHaveLength(2)
        expect(parsedGit.stats.total).toBe(2)
        expect(parsedGit.stats.highImpact).toBe(1)
        expect(parsedGit.stats.lowImpact).toBe(1)

        // P2-M9 & P2-M10: blank %20 {+repo} and unknown companion query params fail closed with InvalidParams
        for (const badUri of [
            'memory://briefing/%20',
            'memory://graph/%20',
            'memory://agent-context/%20',
            'memory://actions/recent/%20',
            'memory://staleness?workspace_id=foo',
            'memory://staleness/5?workspace_id=foo',
            'memory://rules?repo=bar',
            'memory://workflows?foo=1',
            'memory://skills?foo=1',
            'memory://instructions?level=full',
            'memory://health?verbose=true',
        ]) {
            await expect(readResource(badUri, db)).rejects.toThrow()
        }
        const blankSess = await readResource('memory://agent-context?session_id=%20', db)
        expect(String(blankSess.data)).toContain('Session Entries: invalid session_id')

        // P2-M11: scoring-contract parity across CORE_HELP and git/workflow prompts
        expect(CORE_HELP).toContain('0.25')
        const commitPrompt = getGitPromptDefinitions().find((p) => p.name === 'commit')!
        const commitMsg = (commitPrompt.handler({}, db).messages[0]?.content as { text: string }).text
        expect(commitMsg).toContain('[--confidence <0.0-1.0>]')
        expect(commitMsg).not.toContain('--confidence <0.0-1.0>` **(Required)**')
        const wfMsg = buildSummaryPromptText({
            target: 'personal',
            registryHint: '',
            entrySummary: 'none',
            attributionArgs: '',
            cliFlags: '',
        })
        expect(wfMsg).toContain('0.25')

        // P2-L3: expanded DOMAIN_PATH_MATCHERS['briefing-audit'] covers graph-pivots-signals & config-manager
        expect(
            isDomainRelevantTouch(
                'briefing-audit',
                ['*'],
                'src/database/sqlite-adapter/graph-pivots-signals.ts',
                false
            )
        ).toBe(true)
        expect(
            isDomainRelevantTouch('briefing-audit', ['*'], 'src/utils/config-manager-reload.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch(
                'briefing-audit',
                ['*'],
                'src/handlers/resources/core/briefing/audit-section.ts',
                false
            )
        ).toBe(true)
        expect(
            isDomainRelevantTouch('audit-trust-audit', ['*'], 'src/database/sqlite-adapter/audit-runs.ts', false)
        ).toBe(true)
        expect(
            isDomainRelevantTouch('briefing-audit', ['*'], 'src/database/sqlite-adapter/audit-runs.ts', false)
        ).toBe(false)
    })

    it('Pass 2 A/B/C/D: preserves simple-git allowEnvironment, live>disk projectRegistry precedence, scoped audit-trust rename/new-file math, noise-proof supersession, and networkTransport IO/audit/resource guards', async () => {
        // 1. simple-git v4.3+ allowEnvironment: ['GIT_OPTIONAL_LOCKS'] works even with ambient GIT_DIR
        const repoDir = path.join(tmpDir, 'repo-p2')
        const [sha0 = ''] = createFastGitRepo(repoDir, [
            { message: 'feat: init', files: { 'a.ts': 'export const a = 1\n' } },
        ])
        gitExec(repoDir, ['remote', 'add', 'origin', 'https://github.com/octocat/hello-world.git'])

        const prevGitDir = process.env['GIT_DIR']
        process.env['GIT_DIR'] = path.join(repoDir, 'nonexistent-git-dir')
        try {
            const gh = new GitHubIntegration(repoDir)
            const info = await gh.getRepoInfo()
            expect(info.owner).toBe('octocat')
            expect(info.repo).toBe('hello-world')
            expect(info.branch).toBe('main')
            const localStatus = await gh.getLocalGitStatus({ includeResolvedIssues: false })
            expect(localStatus.error).toBeUndefined()
            expect(localStatus.isClean).toBe(true)
        } finally {
            if (prevGitDir === undefined) delete process.env['GIT_DIR']
            else process.env['GIT_DIR'] = prevGitDir
        }

        // 2. Scoped audit run does NOT grant supplementary credit or hide drift on unaudited new files, and rename walkback blocks moved critical files
        const fullSec = db.recordAuditRun({
            workspaceId: 'p2-repo',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['src/auth'],
            headSha: sha0,
            passCount: 1,
            outcome: 'findings_open',
            openCounts: { critical: 1 },
        })
        const fullDoc = db.recordAuditRun({
            workspaceId: 'p2-repo',
            projectNumber: 5,
            auditKind: 'doc-audit',
            tier: 'supplementary',
            scopePaths: ['*'],
            headSha: sha0,
            passCount: 2,
            outcome: 'converged',
        })
        const snapRename = {
            headSha: 'b'.repeat(40),
            commits: [
                {
                    sha: 'b'.repeat(40),
                    subject: 'refactor: move auth and add unreviewed',
                    nonSemantic: false,
                    files: [
                        { file: 'src/legacy/vuln.ts', oldFile: 'src/auth/vuln.ts' },
                        { file: 'src/payments/unreviewed.ts' },
                    ],
                    isFilesTruncated: false,
                },
                {
                    sha: sha0,
                    subject: 'feat: init',
                    nonSemantic: false,
                    files: [],
                    isFilesTruncated: false,
                },
            ],
            headTreeFiles: new Set(['src/legacy/vuln.ts', 'src/payments/unreviewed.ts']),
            treeBySha: new Map([
                ['b'.repeat(40), new Set(['src/legacy/vuln.ts', 'src/payments/unreviewed.ts'])],
                [sha0, new Set(['src/auth/vuln.ts'])],
            ]),
        }
        const scopedAtHead = db.recordAuditRun({
            workspaceId: 'p2-repo',
            projectNumber: 5,
            auditKind: 'code-quality',
            tier: 'core',
            scopePaths: ['src/legacy'],
            headSha: 'b'.repeat(40),
            passCount: 2,
            outcome: 'converged',
        })
        const unreviewedTrust = evaluateGitAuditTrust({
            runs: [scopedAtHead, fullDoc, fullSec],
            snapshot: snapRename,
            queryPaths: ['src/payments/unreviewed.ts'],
            includeFileScores: true,
        })
        expect(unreviewedTrust.criticalBlocker).toBe(false)
        expect(unreviewedTrust.supplementaryScore).toBe(0)
        expect(unreviewedTrust.trustScore).toBe(0.25)
        expect(unreviewedTrust.driftedFiles).toContain('src/payments/unreviewed.ts')
        expect(unreviewedTrust.byAuditKind['code-quality']?.matched_run_id).toBeNull()

        const movedVulnTrust = evaluateGitAuditTrust({
            runs: [scopedAtHead, fullDoc, fullSec],
            snapshot: snapRename,
            queryPaths: ['src/legacy/vuln.ts'],
        })
        expect(movedVulnTrust.criticalBlocker).toBe(true)
        expect(movedVulnTrust.trustScore).toBe(0.0)

        // 3. commit-narrative & session-summary evolves_from links do NOT suppress stale/dirty/conflict decisions, and invalidated anchors hide from Dirty · touches
        const dec1 = db.createEntry({
            content: 'Active decision 1',
            entryType: 'project_decision',
            workspaceId: 'ws-noise',
            projectNumber: 5,
            anchors: [
                { anchorPath: 'src/x.ts', anchorType: 'file', status: 'stale' },
                { anchorPath: 'src/dead.ts#old', anchorType: 'symbol', status: 'invalidated' },
                { anchorPath: 'src/conflict.ts', anchorType: 'file', status: 'valid' },
            ],
        })
        const dec2 = db.createEntry({
            content: 'Conflicting decision 2',
            entryType: 'project_decision',
            workspaceId: 'ws-noise',
            projectNumber: 5,
            anchors: [{ anchorPath: 'src/conflict.ts', anchorType: 'file', status: 'valid' }],
        })
        const cn = db.createEntry({
            content: 'Commit narrative auto-link',
            tags: ['commit-narrative'],
            workspaceId: 'ws-noise',
            projectNumber: 5,
        })
        const ss = db.createEntry({
            content: '## Accomplished\nx\n## Unfinished / Blocked\nx\n## Context for Next Session\nx\n## Commits\nx',
            entryType: 'retrospective',
            tags: ['session-summary'],
            workspaceId: 'ws-noise',
            projectNumber: 5,
        })
        db.linkEntries(cn.id, dec1.id, 'evolves_from', undefined, 'ws-noise')
        db.linkEntries(ss.id, dec1.id, 'evolves_from', undefined, 'ws-noise')

        expect(db.getStaleAnchorSummary(5, 'ws-noise').entryIds).toContain(dec1.id)
        expect(db.getAnchoredEntriesForPaths(['src/x.ts'], 5, 'ws-noise')).toContain(dec1.id)
        expect(db.getAnchoredEntriesForPaths(['src/dead.ts'], 5, 'ws-noise')).toEqual([])
        expect(db.getDecisionConflicts(5, 'ws-noise')).toEqual([
            expect.objectContaining({ newerEntryId: dec2.id, olderEntryId: dec1.id }),
        ])

        // 4. list_projects redacts paths on networkTransport, export_markdown rejects relative output_dir, and resources reject %20 / unknown query params
        const netRuntime = new ServerRuntime()
        netRuntime.networkTransport = true
        const projCtx = {
            db,
            config: {
                allowedIoRoots: [repoDir],
                projectRegistry: {
                    'demo-repo': { path: repoDir, project_number: 5 },
                },
                runtime: netRuntime,
            },
        }
        const listProjectsTool = getProjectTools(projCtx).find((t) => t.name === 'list_projects')!
        const listedRes = (await listProjectsTool.handler({})) as {
            projects: Record<string, { path: string }>
        }
        expect(listedRes.projects['demo-repo']?.path).toBe('<registered>')

        const exportMdTool = getIoTools(projCtx).find((t) => t.name === 'export_markdown')!
        const relExport = (await exportMdTool.handler({
            output_dir: './exports',
            workspace_id: 'demo-repo',
            project_number: 5,
        })) as { success: boolean; code: string }
        expect(relExport.success).toBe(false)
        expect(relExport.code).toBe('VALIDATION_ERROR')

        if (process.platform === 'win32') {
            expect(() => resolveGitWorkingDir({ cwd: '/root-relative' }, projCtx.config)).toThrow(
                /Relative cwd/
            )
        }

        for (const badUri of [
            'memory://github/status/%20',
            'memory://github/milestones/%20',
            'memory://milestones/%20/1',
            'memory://kanban/%20/5',
            'memory://recent?foo=1',
            'memory://significant?foo=1',
            'memory://team/recent?foo=1',
            'memory://insights/digest?foo=1',
            'memory://metrics/summary?foo=1',
            'memory://tools/available?foo=1',
            'memory://projects/5/timeline?foo=1',
        ]) {
            await expect(readResource(badUri, db)).rejects.toThrow()
        }

        // memory://audit collapses logPath to basename on non-admin networkTransport
        const auditDir = path.join(tmpDir, 'audit-p2')
        fs.mkdirSync(auditDir, { recursive: true })
        const auditLogFile = path.join(auditDir, 'secret-audit.jsonl')
        const loggerInst = new AuditLogger({
            logPath: auditLogFile,
            redact: false,
            auditReads: false,
            maxSizeBytes: 1024 * 1024,
        })
        const auditDef = getAuditResourceDef(() => loggerInst)
        const auditRes = await runWithAuthContext(
            { authenticated: true, scopes: ['audit'], claims: { sub: 'auditor', scopes: ['audit'] } },
            () => Promise.resolve(auditDef.handler('memory://audit', { db, runtime: netRuntime }))
        )
        expect(String(auditRes.data)).toContain('audit_log: secret-audit.jsonl')
        expect(String(auditRes.data)).not.toContain(path.dirname(auditLogFile))
        await loggerInst.close()

        // 5. Idempotent register_project & delete_project honor liveRegistry precedence over stale shadowed diskRegistry entries
        const shadowCfgPath = path.join(tmpDir, 'shadow-mj.json')
        const liveDirA = path.join(tmpDir, 'live-a')
        const liveDirB = path.join(tmpDir, 'live-b')
        const staleDir = path.join(tmpDir, 'stale-disk')
        for (const d of [liveDirA, liveDirB, staleDir]) fs.mkdirSync(d, { recursive: true })
        fs.writeFileSync(
            shadowCfgPath,
            JSON.stringify({
                projectRegistry: {
                    alpha: { path: staleDir, project_number: 77 },
                    'zombie-disk': { path: staleDir, project_number: 10 },
                },
            }),
            'utf-8'
        )
        const liveShadowReg = {
            alpha: {
                path: liveDirA,
                project_number: 10,
                audit_profile: ['briefing-audit'],
            },
        }
        const shadowRuntime = new ServerRuntime()
        const shadowMgr = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: liveShadowReg,
                },
            },
            shadowCfgPath,
            { projectRegistry: liveShadowReg }
        )
        try {
            shadowRuntime.configManager = shadowMgr
            const shadowCtx = {
                db,
                config: {
                    allowedIoRoots: [tmpDir],
                    projectRegistry: { ...liveShadowReg },
                    runtime: shadowRuntime,
                },
            }
            const shadowTools = getProjectTools(shadowCtx)
            const regTool = shadowTools.find((t) => t.name === 'register_project')!
            const delTool = shadowTools.find((t) => t.name === 'delete_project')!
            const regIdemp = (await regTool.handler({
                name: 'alpha',
                absolute_path: liveDirB,
            })) as {
                success: boolean
                project: { project_number?: number; audit_profile?: string[]; path: string }
            }
            expect(regIdemp.success).toBe(true)
            expect(regIdemp.project.project_number).toBe(10)
            expect(regIdemp.project.audit_profile).toEqual(['briefing-audit'])

            const delRes = (await delTool.handler({ name: ' alpha ' })) as { success: boolean }
            expect(delRes.success).toBe(true)
            expect(shadowCtx.config.projectRegistry['zombie-disk']).toBeUndefined()
        } finally {
            shadowMgr.close()
        }
    })

    it('Pass 4 A/B/D: clears superseded critical blockers on new files, demotes resolved causal edges in memory://graph, enforces defaultProjectNumber>defaultProject & cleared-key provenance, and filters invalid disk registry paths', async () => {
        // 1. B-2 & B-3: Newer critical=0 run clears older critical=1 run on brand-new files & empty-target summaries, while scoped clean run leaves outside paths blocked
        const oldCrit = db.recordAuditRun({
            workspaceId: 'p4-repo',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: '1'.repeat(40),
            passCount: 1,
            outcome: 'findings_open',
            openCounts: { critical: 1 },
        })
        const fullClean = db.recordAuditRun({
            workspaceId: 'p4-repo',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: '2'.repeat(40),
            passCount: 2,
            outcome: 'converged',
            openCounts: { critical: 0 },
        })
        const snapNewFile = {
            headSha: '3'.repeat(40),
            commits: [
                {
                    sha: '3'.repeat(40),
                    subject: 'feat: add brand new file',
                    nonSemantic: false,
                    files: [{ file: 'src/brand-new.ts' }],
                    isFilesTruncated: false,
                },
                {
                    sha: '2'.repeat(40),
                    subject: 'fix: resolve security findings',
                    nonSemantic: false,
                    files: [{ file: 'src/core.ts' }],
                    isFilesTruncated: false,
                },
                {
                    sha: '1'.repeat(40),
                    subject: 'feat: initial',
                    nonSemantic: false,
                    files: [{ file: 'src/core.ts' }],
                    isFilesTruncated: false,
                },
            ],
            headTreeFiles: new Set(['src/core.ts', 'src/brand-new.ts']),
            treeBySha: new Map([
                ['3'.repeat(40), new Set(['src/core.ts', 'src/brand-new.ts'])],
                ['2'.repeat(40), new Set(['src/core.ts'])],
                ['1'.repeat(40), new Set(['src/core.ts'])],
            ]),
        }
        const clearedEval = evaluateGitAuditTrust({
            runs: [fullClean, oldCrit],
            snapshot: snapNewFile,
        })
        expect(clearedEval.criticalBlocker).toBe(false)
        expect(clearedEval.byAuditKind['security']?.critical_blocker).toBe(false)
        expect(clearedEval.trustScore).toBeGreaterThan(0.25)

        // Empty-tree commit with un-superseded critical run sets top-level criticalBlocker = true
        const emptySnap = {
            headSha: '4'.repeat(40),
            commits: [
                {
                    sha: '4'.repeat(40),
                    subject: 'chore: empty tree',
                    nonSemantic: true,
                    files: [],
                    isFilesTruncated: false,
                },
            ],
            headTreeFiles: new Set<string>(),
            treeBySha: new Map([['4'.repeat(40), new Set<string>()]]),
        }
        const emptyCritEval = evaluateGitAuditTrust({ runs: [oldCrit], snapshot: emptySnap })
        expect(emptyCritEval.criticalBlocker).toBe(true)
        expect(emptyCritEval.trustScore).toBe(0)

        // 2. D-1: Closed blocked_by/caused edges demote from Tier 0 to Tier 1 behind open causal edges in queryRecentNeighborhood
        const nativeDb = (
            db as unknown as {
                connection: { getNativeDb: () => Parameters<typeof queryRecentNeighborhood>[0] }
            }
        ).connection.getNativeDb()
        const closedA = db.createEntry({ content: 'closed blocked', workspaceId: 'ws-d1', projectNumber: 5 })
        const closedB = db.createEntry({ content: 'closed blocker', workspaceId: 'ws-d1', projectNumber: 5 })
        const resolverEntry = db.createEntry({ content: 'fix blocker', workspaceId: 'ws-d1', projectNumber: 5 })
        const openA = db.createEntry({ content: 'open blocked', workspaceId: 'ws-d1', projectNumber: 5 })
        const openB = db.createEntry({ content: 'open blocker', workspaceId: 'ws-d1', projectNumber: 5 })
        // Create open edge FIRST (lower relationship id), then closed edge + resolution (higher relationship ids)
        db.linkEntries(openA.id, openB.id, 'blocked_by', undefined, 'ws-d1')
        db.linkEntries(closedA.id, closedB.id, 'blocked_by', undefined, 'ws-d1')
        db.linkEntries(resolverEntry.id, closedB.id, 'resolved', undefined, 'ws-d1')
        const d1Hood = queryRecentNeighborhood(
            nativeDb,
            new Date(Date.now() - 86_400_000).toISOString(),
            10,
            'ws-d1'
        )
        expect(d1Hood.edges[0]).toMatchObject({ from: openA.id, to: openB.id, type: 'blocked_by' })

        // 3. A-1 & A-2 & A-4: defaultProjectNumber beats defaultProject in config file, persisted clears reset *FromFile provenance, and external reload preserves cliEnvBaseline.projectRegistry
        const p4CfgPath = path.join(tmpDir, 'p4-config.json')
        const dirA = path.join(tmpDir, 'repo-a')
        const dirB = path.join(tmpDir, 'repo-b')
        const dirCli = path.join(tmpDir, 'repo-cli')
        for (const d of [dirA, dirB, dirCli]) fs.mkdirSync(d, { recursive: true })
        fs.writeFileSync(
            p4CfgPath,
            JSON.stringify({
                defaultProject: 7,
                defaultProjectNumber: 8,
                briefingEntries: 3,
                projectRegistry: {
                    'repo-a': { path: dirA, project_number: 7 },
                    'repo-b': { path: dirB },
                },
            }),
            'utf-8'
        )
        const savedDefProjEnv = process.env['DEFAULT_PROJECT_NUMBER']
        delete process.env['DEFAULT_PROJECT_NUMBER']
        try {
            const p4Resolver = new ConfigResolver(
                { name: () => 'serve', getOptionValueSource: () => undefined },
                {},
                p4CfgPath
            )
            const resolvedProj = resolveDefaultProjectNumberOption(p4Resolver, (fn) => fn())
            expect(resolvedProj).toBe(8)
        } finally {
            if (savedDefProjEnv !== undefined) process.env['DEFAULT_PROJECT_NUMBER'] = savedDefProjEnv
        }

        const cliOnlyReg = { 'repo-cli': { path: dirCli, project_number: 50 } }
        const p4Mgr = new ConfigManager(
            {
                rawToolFilter: 'codemode',
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'repo-a',
                    defaultProjectNumber: 7,
                    projectRegistry: cliOnlyReg,
                },
            },
            p4CfgPath,
            {
                rawToolFilter: 'codemode',
                defaultWorkspaceId: 'repo-a',
                defaultProjectNumber: 7,
                projectRegistry: cliOnlyReg,
            }
        )
        try {
            // Seeded registry merges cliOnlyReg + file registry
            expect(Object.keys(p4Mgr.getConfig().briefingConfig.projectRegistry ?? {}).sort()).toEqual([
                'repo-a',
                'repo-b',
                'repo-cli',
            ])
            // Clear toolFilter & switch to unnumbered repo-b with persist=true
            p4Mgr.updateConfig(
                {
                    rawToolFilter: '',
                    briefingConfig: {
                        ...p4Mgr.getConfig().briefingConfig,
                        defaultWorkspaceId: 'repo-b',
                        defaultProjectNumber: undefined,
                    },
                },
                true,
                {
                    mutatedFields: {
                        rawToolFilter: true,
                        defaultWorkspaceId: true,
                        defaultProjectNumber: true,
                    },
                }
            )
            const writtenRaw = JSON.parse(fs.readFileSync(p4CfgPath, 'utf-8')) as Record<string, unknown>
            expect(writtenRaw['defaultProject']).toBeUndefined()
            expect(writtenRaw['toolFilter']).toBeUndefined()

            // Unrelated external config.json edit must NOT revert rawToolFilter to 'codemode', re-attach project #7, or drop repo-cli
            writtenRaw['briefingEntries'] = 6
            fs.writeFileSync(p4CfgPath, JSON.stringify(writtenRaw), 'utf-8')
            ;(p4Mgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
            expect(p4Mgr.getConfig().rawToolFilter ?? '').toBe('')
            expect(p4Mgr.getConfig().briefingConfig.defaultWorkspaceId).toBe('repo-b')
            expect(p4Mgr.getConfig().briefingConfig.defaultProjectNumber).toBeUndefined()
            expect(p4Mgr.getConfig().briefingConfig.projectRegistry?.['repo-cli']).toBeDefined()
        } finally {
            p4Mgr.close()
        }

        // 4. A-3: Invalid relative/outside-root disk registry entries are filtered out and rejected by scope-resolver
        const badDiskCfg = path.join(tmpDir, 'bad-disk.json')
        const allowedSub = path.join(tmpDir, 'allowed-sub')
        const validSub = path.join(allowedSub, 'valid-proj')
        const outsideSub = path.join(tmpDir, 'outside-proj')
        for (const d of [validSub, outsideSub]) fs.mkdirSync(d, { recursive: true })
        fs.writeFileSync(
            badDiskCfg,
            JSON.stringify({
                projectRegistry: {
                    'cwd-escape': { path: '.', project_number: 91 },
                    'outside-escape': { path: outsideSub, project_number: 92 },
                },
            }),
            'utf-8'
        )
        const badRuntime = new ServerRuntime()
        badRuntime.networkTransport = true
        const badMgr = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            },
            badDiskCfg
        )
        try {
            badRuntime.configManager = badMgr
            const badCtx = {
                db,
                config: {
                    allowedIoRoots: [allowedSub],
                    projectRegistry: {},
                    runtime: badRuntime,
                },
            }
            const regValid = await getProjectTools(badCtx)
                .find((t) => t.name === 'register_project')!
                .handler({ name: 'valid-proj', absolute_path: validSub, project_number: 93 })
            expect((regValid as { success: boolean }).success).toBe(true)
            expect(badCtx.config.projectRegistry['cwd-escape']).toBeUndefined()
            expect(badCtx.config.projectRegistry['outside-escape']).toBeUndefined()
        } finally {
            badMgr.close()
        }
    })

    it('Pass 5 A/B: preserves supplementary/db_only critical blockers past narrow clean runs, preserves wildcard unlinkedIds across cross-workspace links, and syncs disk scope defaults on update_project', async () => {
        // 1. Narrow in-ancestry supplementary clean run (docs/a.md) must NOT mask un-superseded critical blocker (*) on docs/b.md or db_only
        const suppCrit = db.recordAuditRun({
            workspaceId: 'p5-repo',
            projectNumber: 5,
            auditKind: 'doc-audit',
            tier: 'supplementary',
            scopePaths: ['*'],
            headSha: '1'.repeat(40),
            passCount: 1,
            outcome: 'findings_open',
            openCounts: { critical: 1 },
        })
        const suppNarrowClean = db.recordAuditRun({
            workspaceId: 'p5-repo',
            projectNumber: 5,
            auditKind: 'doc-audit',
            tier: 'supplementary',
            scopePaths: ['docs/a.md'],
            headSha: '2'.repeat(40),
            passCount: 2,
            outcome: 'converged',
            openCounts: { critical: 0 },
        })
        const p5Snap = {
            headSha: '2'.repeat(40),
            commits: [
                {
                    sha: '2'.repeat(40),
                    subject: 'docs: fix a.md',
                    nonSemantic: true,
                    files: [{ file: 'docs/a.md' }],
                    isFilesTruncated: false,
                },
                {
                    sha: '1'.repeat(40),
                    subject: 'docs: init',
                    nonSemantic: true,
                    files: [{ file: 'docs/a.md' }, { file: 'docs/b.md' }],
                    isFilesTruncated: false,
                },
            ],
            headTreeFiles: new Set(['docs/a.md', 'docs/b.md']),
            treeBySha: new Map([
                ['2'.repeat(40), new Set(['docs/a.md', 'docs/b.md'])],
                ['1'.repeat(40), new Set(['docs/a.md', 'docs/b.md'])],
            ]),
        }
        const gitSuppEval = evaluateGitAuditTrust({
            runs: [suppNarrowClean, suppCrit],
            snapshot: p5Snap,
            configuredProfile: ['doc-audit'],
        })
        expect(gitSuppEval.criticalBlocker).toBe(true)
        expect(gitSuppEval.trustScore).toBe(0)

        const dbOnlyEval = evaluateDbOnlyAuditTrust([suppNarrowClean, suppCrit], ['doc-audit'])
        expect(dbOnlyEval.criticalBlocker).toBe(true)
        expect(dbOnlyEval.trustScore).toBe(0)

        // 2. Wildcard '*' queryRecentNeighborhood keeps an entry with only a cross-workspace link in unlinkedIds
        const nativeDb = (
            db as unknown as {
                connection: { getNativeDb: () => Parameters<typeof queryRecentNeighborhood>[0] }
            }
        ).connection.getNativeDb()
        const ws1Entry = db.createEntry({ content: 'ws1 iso', workspaceId: 'ws-iso-1', projectNumber: 5 })
        const ws2Entry = db.createEntry({ content: 'ws2 iso', workspaceId: 'ws-iso-2', projectNumber: 6 })
        nativeDb
            .prepare('INSERT INTO relationships (from_entry_id, to_entry_id, relationship_type) VALUES (?, ?, ?)')
            .run(ws1Entry.id, ws2Entry.id, 'references')
        const wildHood = queryRecentNeighborhood(
            nativeDb,
            new Date(Date.now() - 86_400_000).toISOString(),
            10,
            '*'
        )
        expect(wildHood.unlinkedIds).toContain(ws1Entry.id)

        // 3. Whitespace DEFAULT_PROJECT_NUMBER='   ' does not mask config.json defaultProjectNumber
        const wsEnvCfg = path.join(tmpDir, 'ws-env.json')
        fs.writeFileSync(wsEnvCfg, JSON.stringify({ defaultProjectNumber: 5, defaultProject: 9 }), 'utf-8')
        const prevProjEnv = process.env['DEFAULT_PROJECT_NUMBER']
        process.env['DEFAULT_PROJECT_NUMBER'] = '   '
        try {
            const r = new ConfigResolver(
                { name: () => 'serve', getOptionValueSource: () => undefined },
                {},
                wsEnvCfg
            )
            expect(resolveDefaultProjectNumberOption(r, (fn) => fn())).toBe(5)
        } finally {
            if (prevProjEnv === undefined) delete process.env['DEFAULT_PROJECT_NUMBER']
            else process.env['DEFAULT_PROJECT_NUMBER'] = prevProjEnv
        }

        // 4. update_project renaming a disk-default workspace does not clobber CLI defaultWorkspaceId on self-reload
        const syncCfg = path.join(tmpDir, 'sync-scope.json')
        const alphaDir = path.join(tmpDir, 'alpha-p5')
        const cliWsDir = path.join(tmpDir, 'cli-ws-p5')
        for (const d of [alphaDir, cliWsDir]) fs.mkdirSync(d, { recursive: true })
        fs.writeFileSync(
            syncCfg,
            JSON.stringify({
                defaultWorkspaceId: 'alpha',
                defaultProjectNumber: '7',
                projectRegistry: {
                    alpha: { path: alphaDir, project_number: 7 },
                    'cli-ws': { path: cliWsDir, project_number: 10 },
                },
            }),
            'utf-8'
        )
        const syncReg = {
            alpha: { path: alphaDir, project_number: 7 },
            'cli-ws': { path: cliWsDir, project_number: 10 },
        }
        const syncRuntime = new ServerRuntime()
        const syncMgr = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'cli-ws',
                    defaultProjectNumber: 10,
                    projectRegistry: syncReg,
                },
            },
            syncCfg,
            { defaultWorkspaceId: 'cli-ws', defaultProjectNumber: 10 }
        )
        try {
            syncRuntime.configManager = syncMgr
            const syncCtx = {
                db,
                config: {
                    allowedIoRoots: [tmpDir],
                    defaultWorkspaceId: 'cli-ws',
                    defaultProjectNumber: 10,
                    projectRegistry: { ...syncReg },
                    runtime: syncRuntime,
                },
            }
            const updTool = getProjectTools(syncCtx).find((t) => t.name === 'update_project')!
            const updRes = await updTool.handler({ name: 'alpha', new_name: 'alpha-v2' })
            expect((updRes as { success: boolean }).success).toBe(true)
            ;(syncMgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
            expect(syncMgr.getConfig().briefingConfig.defaultWorkspaceId).toBe('cli-ws')
            expect(syncMgr.getConfig().briefingConfig.defaultProjectNumber).toBe(10)
        } finally {
            syncMgr.close()
        }
    })

    it('Pass 6 A/B/D: layers supplementary candidates across renames/narrow scopes, preserves stdio sibling projects under allowedIoRoots=[], and preserves CLI scope baselines on complementary file key deletion', async () => {
        // 1. B-1: Renamed file clears scoped supplementary critical blocker, and narrow clean supplementary run falls through to older [*] run for other files
        const suppOldCrit = db.recordAuditRun({
            workspaceId: 'p6-repo',
            projectNumber: 5,
            auditKind: 'doc-audit',
            tier: 'supplementary',
            scopePaths: ['docs/old.md'],
            headSha: '1'.repeat(40),
            passCount: 1,
            outcome: 'findings_open',
            openCounts: { critical: 1 },
        })
        const suppFullClean = db.recordAuditRun({
            workspaceId: 'p6-repo',
            projectNumber: 5,
            auditKind: 'doc-audit',
            tier: 'supplementary',
            scopePaths: ['*'],
            headSha: '2'.repeat(40),
            passCount: 2,
            outcome: 'converged',
            openCounts: { critical: 0 },
        })
        const suppNarrowNew = db.recordAuditRun({
            workspaceId: 'p6-repo',
            projectNumber: 5,
            auditKind: 'doc-audit',
            tier: 'supplementary',
            scopePaths: ['docs/new.md'],
            headSha: '3'.repeat(40),
            passCount: 2,
            outcome: 'converged',
            openCounts: { critical: 0 },
        })
        const p6Snap = {
            headSha: '3'.repeat(40),
            commits: [
                {
                    sha: '3'.repeat(40),
                    subject: 'docs: polish new.md',
                    nonSemantic: true,
                    files: [{ file: 'docs/new.md' }],
                    isFilesTruncated: false,
                },
                {
                    sha: '2'.repeat(40),
                    subject: 'docs: rename old to new',
                    nonSemantic: true,
                    files: [{ file: 'docs/new.md', oldFile: 'docs/old.md' }],
                    isFilesTruncated: false,
                },
                {
                    sha: '1'.repeat(40),
                    subject: 'docs: init',
                    nonSemantic: true,
                    files: [{ file: 'docs/old.md' }, { file: 'docs/keep.md' }],
                    isFilesTruncated: false,
                },
            ],
            headTreeFiles: new Set(['docs/new.md', 'docs/keep.md']),
            treeBySha: new Map([
                ['3'.repeat(40), new Set(['docs/new.md', 'docs/keep.md'])],
                ['2'.repeat(40), new Set(['docs/new.md', 'docs/keep.md'])],
                ['1'.repeat(40), new Set(['docs/old.md', 'docs/keep.md'])],
            ]),
        }
        const layeredSupp = evaluateGitAuditTrust({
            runs: [suppNarrowNew, suppFullClean, suppOldCrit],
            snapshot: p6Snap,
            configuredProfile: ['doc-audit'],
        })
        expect(layeredSupp.criticalBlocker).toBe(false)
        // docs/new.md earns 0.20 (0 commits since sha3) and docs/keep.md falls through to suppFullClean earning 0.15 (1 doc commit since sha2): (0.20 + 0.15) / 2 = 0.175
        expect(layeredSupp.supplementaryScore).toBe(0.175)
        expect(layeredSupp.byAuditKind['doc-audit']?.earned_score).toBe(0.175)

        // 2. A-1: stdio delete_project with allowedIoRoots: [] preserves sibling projects on config.json
        const stdioCfg = path.join(tmpDir, 'stdio-empty-roots.json')
        const sibA = path.join(tmpDir, 'sib-a')
        const sibB = path.join(tmpDir, 'sib-b')
        for (const d of [sibA, sibB]) fs.mkdirSync(d, { recursive: true })
        const initialSibReg = {
            'proj-a': { path: sibA, project_number: 1 },
            'proj-b': { path: sibB, project_number: 2 },
        }
        fs.writeFileSync(stdioCfg, JSON.stringify({ projectRegistry: initialSibReg }), 'utf-8')
        const stdioRuntime = new ServerRuntime()
        stdioRuntime.networkTransport = false
        const stdioMgr = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, projectRegistry: { ...initialSibReg } },
            },
            stdioCfg
        )
        try {
            stdioRuntime.configManager = stdioMgr
            const stdioCtx = {
                db,
                config: {
                    allowedIoRoots: [] as string[],
                    projectRegistry: { ...initialSibReg },
                    runtime: stdioRuntime,
                },
            }
            const delProjTool = getProjectTools(stdioCtx).find((t) => t.name === 'delete_project')!
            const delA = await delProjTool.handler({ name: 'proj-a' })
            expect((delA as { success: boolean }).success).toBe(true)
            const persistedAfterDel = JSON.parse(fs.readFileSync(stdioCfg, 'utf-8')) as {
                projectRegistry: Record<string, { path: string }>
            }
            expect(persistedAfterDel.projectRegistry['proj-b']?.path).toBe(sibB)
            expect(stdioCtx.config.projectRegistry['proj-b']?.path).toBe(sibB)
        } finally {
            stdioMgr.close()
        }

        // 3. A-3 & A-4: Deleting complementary file workspace override preserves CLI/Env defaultProjectNumber baseline, and CLI workspace='default' does not resurrect file defaultProjectNumber
        const bleedCfg = path.join(tmpDir, 'bleed-p6.json')
        fs.writeFileSync(
            bleedCfg,
            JSON.stringify({ defaultWorkspaceId: 'file-ws', defaultProjectNumber: 42 }),
            'utf-8'
        )
        const sentinelMgr = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, defaultWorkspaceId: 'default' },
            },
            bleedCfg,
            { defaultWorkspaceId: 'default' }
        )
        try {
            expect(sentinelMgr.getConfig().briefingConfig.defaultProjectNumber).toBeUndefined()
        } finally {
            sentinelMgr.close()
        }

        fs.writeFileSync(bleedCfg, JSON.stringify({ defaultWorkspaceId: 'file-ws' }), 'utf-8')
        const bleedMgr = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'file-ws',
                    defaultProjectNumber: 5,
                },
            },
            bleedCfg,
            { defaultProjectNumber: 5 }
        )
        try {
            fs.writeFileSync(bleedCfg, JSON.stringify({}), 'utf-8')
            ;(bleedMgr as unknown as { reloadFromFile: () => void }).reloadFromFile()
            expect(bleedMgr.getConfig().briefingConfig.defaultWorkspaceId).toBeUndefined()
            expect(bleedMgr.getConfig().briefingConfig.defaultProjectNumber).toBe(5)
        } finally {
            bleedMgr.close()
        }
    })

    it('Pass 7 A/B/D: clears unnumbered registry scope collisions, short-circuits shadowed dbPath, isolates :memory: test-db assurance lane, and rejects leading-newline session_id', async () => {
        // 1. A-1: Unnumbered registered project clears colliding lower-precedence defaultProjectNumber / defaultWorkspaceId
        const regUnnum = {
            alpha: { path: path.join(tmpDir, 'alpha-u') },
            beta: { path: path.join(tmpDir, 'beta-u'), project_number: 2 },
        }
        expect(resolveUnconflictedDefaultProject('alpha', 2, regUnnum, true, false)).toBeUndefined()
        expect(resolveUnconflictedDefaultWorkspace('alpha', 2, regUnnum, false, true)).toBeUndefined()

        // 2. A-2 & A-4: CLI --db short-circuits blank config.json dbPath, and CLI projectRegistry merges with config.json projectRegistry
        const p7Cfg = path.join(tmpDir, 'p7-cli.json')
        const p7Alpha = path.join(tmpDir, 'p7-alpha')
        const p7Beta = path.join(tmpDir, 'p7-beta')
        for (const d of [p7Alpha, p7Beta]) fs.mkdirSync(d, { recursive: true })
        fs.writeFileSync(
            p7Cfg,
            JSON.stringify({
                dbPath: '',
                testDbPath: '',
                projectRegistry: { beta: { path: p7Beta, project_number: 2 } },
            }),
            'utf-8'
        )
        const p7Cmd = {
            name: () => 'serve',
            getOptionValueSource: (k: string) =>
                k === 'db' || k === 'testDb' || k === 'projectRegistry' ? 'cli' : undefined,
        }
        const p7Opts = {
            db: ':memory:',
            testDb: ':memory:',
            projectRegistry: JSON.stringify({ alpha: { path: p7Alpha, project_number: 1 } }),
            dumpConfig: true,
        }
        const p7Resolver = new ConfigResolver(p7Cmd, p7Opts, p7Cfg)
        const p7Errors: string[] = []
        const built = buildServerOptions(p7Resolver, p7Opts, p7Cmd, p7Errors)
        expect(p7Errors).toEqual([])
        expect(Object.keys(built.serverOptions.projectRegistry ?? {}).sort()).toEqual(['alpha', 'beta'])

        // 3. B-2: Assurance cache isolates primary vs test lane even when both adapters share proxy identity and ':memory:' getDbPath()
        const memTestDb = new DatabaseAdapter(':memory:')
        await memTestDb.initialize()
        try {
            db.recordAuditRun({
                workspaceId: 'lane-ws',
                projectNumber: 5,
                auditKind: 'security',
                tier: 'core',
                scopePaths: ['*'],
                headSha: 'a'.repeat(40),
                passCount: 2,
                outcome: 'converged',
            })
            memTestDb.recordAuditRun({
                workspaceId: 'lane-ws',
                projectNumber: 5,
                auditKind: 'security',
                tier: 'core',
                scopePaths: ['*'],
                headSha: 'a'.repeat(40),
                passCount: 1,
                outcome: 'findings_open',
                openCounts: { critical: 1 },
            })
            const laneProxy = new Proxy(db, {
                get(_target, prop, receiver) {
                    const active = requestContextStorage.getStore()?.useTestDb === true ? memTestDb : db
                    const val: unknown = Reflect.get(active, prop, receiver)
                    return typeof val === 'function' ? val.bind(active) : val
                },
            })
            const testAssurance = await requestContextStorage.run({ useTestDb: true }, () =>
                loadBriefingAuditAssuranceAsync({
                    db: laneProxy,
                    workspaceId: 'lane-ws',
                    repoRoot: null,
                })
            )
            const primaryAssurance = await loadBriefingAuditAssuranceAsync({
                db: laneProxy,
                workspaceId: 'lane-ws',
                repoRoot: null,
            })
            expect(testAssurance?.criticalBlocker).toBe(true)
            expect(primaryAssurance?.criticalBlocker).toBe(false)
        } finally {
            memTestDb.close()
        }

        // 4. D-1 & D-2: Leading newline in session_id fails before .trim(), and template query error uses static template label
        const leadNl = await readResource('memory://agent-context/default?session_id=%0Aconv-123', db)
        expect(String(leadNl.data)).toContain('Session Entries: invalid session_id')
        await expect(
            readResource('memory://projects/foo%0AFAKE/timeline?bad=1', db)
        ).rejects.toThrow('memory://projects/{number}/timeline')

        // 5. Pass 8 B-1 & B-2: byAuditKind surfaces un-superseded critical run ID/outcome=0 past narrow clean run, and supplementary decay counts oldFile renames out of domain
        const p8Crit = db.recordAuditRun({
            workspaceId: 'p8-repo',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: '2'.repeat(40),
            passCount: 1,
            outcome: 'findings_open',
            openCounts: { critical: 1 },
        })
        const p8NarrowClean = db.recordAuditRun({
            workspaceId: 'p8-repo',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['src/a.ts'],
            headSha: '2'.repeat(40),
            passCount: 2,
            outcome: 'converged',
            openCounts: { critical: 0 },
        })
        const p8RepoMapRun = db.recordAuditRun({
            workspaceId: 'p8-repo',
            projectNumber: 5,
            auditKind: 'repo-map-audit',
            tier: 'domain',
            scopePaths: ['*'],
            headSha: '1'.repeat(40),
            passCount: 2,
            outcome: 'converged',
        })
        const p8Snap = {
            headSha: '2'.repeat(40),
            commits: [
                {
                    sha: '2'.repeat(40),
                    subject: 'refactor: move repo-map helper out of domain',
                    nonSemantic: false,
                    files: [
                        {
                            file: 'src/utils/moved-helper.ts',
                            oldFile: 'src/handlers/resources/repo-map/helper.ts',
                        },
                    ],
                    isFilesTruncated: false,
                },
                {
                    sha: '1'.repeat(40),
                    subject: 'feat: base',
                    nonSemantic: false,
                    files: [{ file: 'src/a.ts' }, { file: 'src/b.ts' }],
                    isFilesTruncated: false,
                },
            ],
            headTreeFiles: new Set(['src/a.ts', 'src/b.ts', 'src/utils/moved-helper.ts']),
            treeBySha: new Map([
                ['2'.repeat(40), new Set(['src/a.ts', 'src/b.ts', 'src/utils/moved-helper.ts'])],
                ['1'.repeat(40), new Set(['src/a.ts', 'src/b.ts', 'src/handlers/resources/repo-map/helper.ts'])],
            ]),
        }
        const p8Eval = evaluateGitAuditTrust({
            runs: [p8NarrowClean, p8Crit, p8RepoMapRun],
            snapshot: p8Snap,
            configuredProfile: ['repo-map-audit'],
        })
        expect(p8Eval.byAuditKind['security']).toMatchObject({
            matched_run_id: p8Crit.id,
            outcome: 'findings_open',
            outcome_weight: 0,
            critical_blocker: true,
        })
        expect(p8Eval.byAuditKind['repo-map-audit']?.commits_since).toBe(1)
    })

    it('Pass 9 A/D: isolates vector-notice cache by useTestDb+dbPath, preserves update_configuration camel/snake conflicts, syncs CLI project aliases, and hardens audit/help/kanban URI errors', async () => {
        // 1. A-1: vector-notice cache isolates primary vs useTestDb lanes across shared proxy and clears via clearBriefingVectorNoticeCache
        clearBriefingVectorNoticeCache()
        let statsCalls = 0
        const sharedProxyVm = {
            isFormatVersionStale: () => true,
            getStats: () => {
                statsCalls++
                const isTest = requestContextStorage.getStore()?.useTestDb === true
                return {
                    formatVersionStale: true,
                    rebuildInProgress: false,
                    itemCount: isTest ? 12 : 500,
                }
            },
        }
        const primaryNotice = collectStaleVectorUpgradeNotice(
            {
                db,
                vectorManager: sharedProxyVm as never,
            } as never,
            DEFAULT_BRIEFING_CONFIG,
            'p9-ws'
        )
        expect(primaryNotice?.itemCount).toBe(500)
        const testNotice = requestContextStorage.run({ useTestDb: true }, () =>
            collectStaleVectorUpgradeNotice(
                {
                    db,
                    vectorManager: sharedProxyVm as never,
                } as never,
                DEFAULT_BRIEFING_CONFIG,
                'p9-ws'
            )
        )
        expect(testNotice?.itemCount).toBe(12)
        expect(statsCalls).toBe(2)
        clearBriefingVectorNoticeCache()
        collectStaleVectorUpgradeNotice(
            { db, vectorManager: sharedProxyVm as never } as never,
            DEFAULT_BRIEFING_CONFIG,
            'p9-ws'
        )
        expect(statsCalls).toBe(3)

        // 2. A-2: pre-schema normalizers preserve conflicting update_configuration camel/snake aliases while allowing coerced-equal pairs
        const conflictMcpParams = {
            name: 'update_configuration',
            arguments: { briefing_pr_count: 5, briefingPrCount: 2 },
        }
        healIncomingToolCallParams(conflictMcpParams as never, {} as never, DEFAULT_BRIEFING_CONFIG)
        expect(updateConfigurationSchema.safeParse(conflictMcpParams.arguments).success).toBe(false)

        const nestedConflictParams = {
            name: 'update_configuration',
            arguments: { config: { briefing_commits: 2, briefingCommits: 9 } },
        }
        healIncomingToolCallParams(nestedConflictParams as never, {} as never, DEFAULT_BRIEFING_CONFIG)
        expect(updateConfigurationSchema.safeParse(nestedConflictParams.arguments).success).toBe(false)

        const dispatchConflict = deepDispatchCamelToSnake({ briefing_commits: 2, briefingCommits: 9 })
        expect(updateConfigurationSchema.safeParse(dispatchConflict).success).toBe(false)

        const coercedEqualParams = {
            name: 'update_configuration',
            arguments: { briefing_pr_count: 4, briefingPrCount: '4' },
        }
        healIncomingToolCallParams(coercedEqualParams as never, {} as never, DEFAULT_BRIEFING_CONFIG)
        const parsedCoerced = updateConfigurationSchema.parse(coercedEqualParams.arguments)
        expect(parsedCoerced.briefing_prs).toBe(4)

        // 3. A-3: syncCliTopLevelDefaults clears legacy workspace/defaultProject aliases and string defaultProjectNumber
        const cliCfg: Record<string, unknown> = {
            workspace: '  proj-a  ',
            defaultProject: 5,
            defaultProjectNumber: '5',
        }
        syncCliTopLevelDefaults(cliCfg, 'proj-a', undefined, 5)
        expect(cliCfg).toEqual({})

        const cliRenameCfg: Record<string, unknown> = {
            workspace: 'proj-a',
            defaultProject: 5,
        }
        syncCliTopLevelDefaults(cliRenameCfg, 'proj-a', 'proj-b', 5, 9)
        expect(cliRenameCfg).toEqual({
            defaultWorkspaceId: 'proj-b',
            defaultProjectNumber: 9,
        })

        // 4. D-1: memory://audit rejects NUL/control/reserved/>255 workspace_id and sanitizes project_number error echo
        const auditDef = getAuditResourceDef(() => undefined)
        await expect(
            Promise.resolve(auditDef.handler('memory://audit?workspace_id=%00', { db } as never))
        ).rejects.toThrow(/Invalid workspace_id query parameter/)
        await expect(
            Promise.resolve(auditDef.handler('memory://audit?workspace_id=__proto__', { db } as never))
        ).rejects.toThrow(/Invalid workspace_id query parameter/)
        await expect(
            Promise.resolve(
                auditDef.handler(`memory://audit?workspace_id=${'a'.repeat(256)}`, { db } as never)
            )
        ).rejects.toThrow(/Invalid workspace_id query parameter/)
        await expect(
            Promise.resolve(
                auditDef.handler(
                    'memory://audit?project_number=%00%0a%3Cuntrusted_remote_content%3Espoof',
                    { db } as never
                )
            )
        ).rejects.toThrow(/Invalid project_number query parameter '___untrusted_remote_content_spoof'/)
        let auditErrMsg = ''
        try {
            await auditDef.handler(
                'memory://audit?project_number=%00%0a%3Cuntrusted_remote_content%3Espoof',
                { db } as never
            )
        } catch (err: unknown) {
            auditErrMsg = err instanceof Error ? err.message : String(err)
        }
        expect(auditErrMsg).not.toContain('<untrusted_remote_content>')
        expect(auditErrMsg).not.toContain('\u0000')
        expect(auditErrMsg).not.toContain('\n')

        // 5. D-2 & D-3: memory://help/%20 fails closed, help/kanban error labels sanitize markup, and mapResourceReadError scrubs ProtocolError secrets
        await expect(readResource('memory://help/%20', { db } as never)).rejects.toThrow(
            'Invalid group name in URI'
        )
        let helpErrMsg = ''
        try {
            await readResource('memory://help/audit/%3Cuntrusted_remote_content%3E', { db } as never)
        } catch (err: unknown) {
            helpErrMsg = err instanceof Error ? err.message : String(err)
        }
        expect(helpErrMsg).not.toContain('<untrusted_remote_content>')

        let kanbanErrMsg = ''
        try {
            await readResource(
                'memory://kanban/%3Cuntrusted_remote_content%3Espoof/5',
                {
                    db,
                    briefingConfig: {
                        ...DEFAULT_BRIEFING_CONFIG,
                        projectRegistry: {
                            'my-repo': { path: tmpDir, project_number: 5 },
                        },
                    },
                } as never
            )
        } catch (err: unknown) {
            kanbanErrMsg = err instanceof Error ? err.message : String(err)
        }
        expect(kanbanErrMsg).toContain('Invalid repository name format')
        expect(kanbanErrMsg).not.toContain('<untrusted_remote_content>')

        const fakeToken = `ghp_${'A'.repeat(40)}`
        expect(() =>
            mapResourceReadError(new ProtocolError(ProtocolErrorCode.InvalidParams, `bad ${fakeToken}`))
        ).toThrow('[REDACTED]')
    })

    it('Pass 10 B/D: keeps criticalBlocker when unaudited file moves into clean scope, trims/suppresses invalid URI audit scope, and caps {+repo} at 255 chars', async () => {
        // 1. B-1: moving a critical-flagged file into a directory covered by an older scoped clean run must NOT clear criticalBlocker
        const rCrit = db.recordAuditRun({
            workspaceId: 'p10-repo',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['src/legacy/vuln.ts'],
            headSha: '1'.repeat(40),
            passCount: 1,
            outcome: 'findings_open',
            openCounts: { critical: 1 },
        })
        const rCleanScoped = db.recordAuditRun({
            workspaceId: 'p10-repo',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['src/auth'],
            headSha: '2'.repeat(40),
            passCount: 2,
            outcome: 'converged',
            openCounts: { critical: 0 },
        })
        const moveIntoCleanSnap = {
            headSha: '3'.repeat(40),
            commits: [
                {
                    sha: '3'.repeat(40),
                    subject: 'refactor: move vuln into auth dir without re-auditing',
                    nonSemantic: false,
                    files: [{ file: 'src/auth/vuln.ts', oldFile: 'src/legacy/vuln.ts' }],
                    isFilesTruncated: false,
                },
                {
                    sha: '2'.repeat(40),
                    subject: 'chore: audit auth',
                    nonSemantic: true,
                    files: [{ file: 'src/auth/login.ts' }],
                    isFilesTruncated: false,
                },
                {
                    sha: '1'.repeat(40),
                    subject: 'feat: base',
                    nonSemantic: false,
                    files: [{ file: 'src/auth/login.ts' }, { file: 'src/legacy/vuln.ts' }],
                    isFilesTruncated: false,
                },
            ],
            headTreeFiles: new Set(['src/auth/login.ts', 'src/auth/vuln.ts']),
            treeBySha: new Map([
                ['3'.repeat(40), new Set(['src/auth/login.ts', 'src/auth/vuln.ts'])],
                ['2'.repeat(40), new Set(['src/auth/login.ts', 'src/legacy/vuln.ts'])],
                ['1'.repeat(40), new Set(['src/auth/login.ts', 'src/legacy/vuln.ts'])],
            ]),
        }
        const p10Eval = evaluateGitAuditTrust({
            runs: [rCleanScoped, rCrit],
            snapshot: moveIntoCleanSnap,
        })
        expect(p10Eval.criticalBlocker).toBe(true)
        expect(p10Eval.trustScore).toBe(0)
        expect(p10Eval.byAuditKind['security']).toMatchObject({
            matched_run_id: rCrit.id,
            critical_blocker: true,
            outcome_weight: 0,
        })

        // 2. D-1: suppresses session fallback on blank/invalid ?project_number= and invalid/blank workspace_id, and trims path repo across auditOperation & resolveToolCallAuditScope
        const reqCtx = { ephemeralSessionProject: { workspaceId: 'Repo-A', projectNumber: 5 } } as never
        expect(extractAuditScopeFromUri('memory://briefing/repo-a?project_number=', reqCtx)).toEqual({
            workspaceId: 'repo-a',
        })
        expect(extractAuditScopeFromUri('memory://briefing/%20repo-a%20', reqCtx)).toEqual({
            workspaceId: 'repo-a',
            projectNumber: 5,
        })
        expect(extractAuditScopeFromUri('memory://briefing/__proto__', reqCtx)).toEqual({})
        expect(
            resolveToolCallAuditScope(
                'read_resource',
                { uri: 'memory://audit?workspace_id=__proto__' },
                true,
                undefined,
                reqCtx
            )
        ).toEqual({})
        const auditEntries: Record<string, unknown>[] = []
        await requestContextStorage.run(
            { ephemeralSessionProject: { workspaceId: 'Repo-A', projectNumber: 5 } },
            () =>
                auditOperation(
                    {
                        config: { enabled: true, auditReads: true },
                        log: (e: Record<string, unknown>) => auditEntries.push(e),
                    } as never,
                    'resource',
                    'memory://audit?workspace_id=%00',
                    () => Promise.resolve('ok')
                )
        )
        expect(auditEntries[0]?.['workspaceId']).toBeUndefined()
        expect(auditEntries[0]?.['projectNumber']).toBeUndefined()

        // 3. D-2: >255-char {+repo} rejected across briefing/agent-context/graph/repo-map and never pinned; 200-char workspace renders untruncated in agent-context
        clearActiveSessionProject()
        const overlong = 'w'.repeat(256)
        for (const prefix of ['briefing', 'agent-context', 'graph', 'repo-map']) {
            await expect(readResource(`memory://${prefix}/${overlong}`, { db } as never)).rejects.toThrow(
                /255 characters/
            )
        }
        const p10Rt = {}
        setActiveSessionProject(overlong, 5, p10Rt)
        expect(getActiveSessionProject(p10Rt).workspaceId).toBeUndefined()

        const valid200 = 'v'.repeat(200)
        const ac200 = await readResource(
            `memory://agent-context/${valid200}?pin_session=false`,
            db,
            undefined,
            undefined,
            undefined,
            undefined,
            { ...DEFAULT_BRIEFING_CONFIG, projectRegistry: {} }
        )
        expect(String((ac200 as { data: unknown }).data)).toContain(`Workspace ID: ${valid200}`)
    })

    it('Pass 11 A/B/D: keeps superseded scoped critical runs cleared on renamed-in files & truncated commits, preserves Code Mode scope alias conflicts, enforces <=255 registry keys, and hardens URI path audit scope', async () => {
        // 1. B-1: moving a clean file into an already-cleared directory or committing >500 truncated files must NOT resurrect superseded scoped critical runs
        const rCritAuth = db.recordAuditRun({
            workspaceId: 'p11-repo',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['src/auth'],
            headSha: '1'.repeat(40),
            passCount: 1,
            outcome: 'findings_open',
            openCounts: { critical: 1 },
        })
        const rFixAuth = db.recordAuditRun({
            workspaceId: 'p11-repo',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['src/auth'],
            headSha: '2'.repeat(40),
            passCount: 2,
            outcome: 'converged',
            openCounts: { critical: 0 },
        })
        const rCritDoc = db.recordAuditRun({
            workspaceId: 'p11-repo',
            projectNumber: 5,
            auditKind: 'doc-audit',
            tier: 'supplementary',
            scopePaths: ['docs'],
            headSha: '1'.repeat(40),
            passCount: 1,
            outcome: 'findings_open',
            openCounts: { critical: 1 },
        })
        const rFixDoc = db.recordAuditRun({
            workspaceId: 'p11-repo',
            projectNumber: 5,
            auditKind: 'doc-audit',
            tier: 'supplementary',
            scopePaths: ['docs'],
            headSha: '2'.repeat(40),
            passCount: 2,
            outcome: 'converged',
            openCounts: { critical: 0 },
        })
        const moveCleanSnap = {
            headSha: '3'.repeat(40),
            commits: [
                {
                    sha: '3'.repeat(40),
                    subject: 'refactor: move clean helper into auth',
                    nonSemantic: false,
                    files: [{ file: 'src/auth/helper.ts', oldFile: 'src/utils/helper.ts' }],
                    isFilesTruncated: false,
                },
                {
                    sha: '2'.repeat(40),
                    subject: 'fix: resolve auth & doc findings',
                    nonSemantic: false,
                    files: [{ file: 'src/auth/login.ts' }, { file: 'docs/guide.md' }],
                    isFilesTruncated: false,
                },
                {
                    sha: '1'.repeat(40),
                    subject: 'feat: base',
                    nonSemantic: false,
                    files: [
                        { file: 'src/auth/login.ts' },
                        { file: 'src/utils/helper.ts' },
                        { file: 'docs/guide.md' },
                    ],
                    isFilesTruncated: false,
                },
            ],
            headTreeFiles: new Set(['src/auth/login.ts', 'src/auth/helper.ts', 'docs/guide.md']),
            treeBySha: new Map([
                ['3'.repeat(40), new Set(['src/auth/login.ts', 'src/auth/helper.ts', 'docs/guide.md'])],
                ['2'.repeat(40), new Set(['src/auth/login.ts', 'src/utils/helper.ts', 'docs/guide.md'])],
                ['1'.repeat(40), new Set(['src/auth/login.ts', 'src/utils/helper.ts', 'docs/guide.md'])],
            ]),
        }
        const p11RenameEval = evaluateGitAuditTrust({
            runs: [rFixAuth, rCritAuth, rFixDoc, rCritDoc],
            snapshot: moveCleanSnap,
            configuredProfile: ['doc-audit'],
        })
        expect(p11RenameEval.criticalBlocker).toBe(false)
        expect(p11RenameEval.trustScore).toBeGreaterThan(0.25)

        const truncatedSnap = {
            ...moveCleanSnap,
            commits: [
                {
                    sha: '3'.repeat(40),
                    subject: 'chore: bulk commit >500 files',
                    nonSemantic: false,
                    files: [{ file: 'src/auth/login.ts' }],
                    isFilesTruncated: true,
                },
                ...moveCleanSnap.commits.slice(1),
            ],
            headTreeFiles: new Set(['src/auth/login.ts', 'src/utils/helper.ts', 'docs/guide.md']),
        }
        const p11TruncEval = evaluateGitAuditTrust({
            runs: [rFixAuth, rCritAuth, rFixDoc, rCritDoc],
            snapshot: truncatedSnap,
            configuredProfile: ['doc-audit'],
        })
        expect(p11TruncEval.criticalBlocker).toBe(false)

        // 2. A-1 & A-2: Code Mode scope alias conflicts fail closed while coerced-equal filter/BriefingPrs pairs succeed
        const nestedScopeConflict = deepDispatchCamelToSnake({
            config: { WorkspaceId: 'ws-a', workspaceId: 'ws-b' },
        })
        expect(updateConfigurationSchema.safeParse(nestedScopeConflict).success).toBe(false)

        const topProjConflict = convertKeysToSnakeCase(
            { projectId: 3, projectNumber: 5 },
            'updateConfiguration'
        )
        expect(updateConfigurationSchema.safeParse(topProjConflict).success).toBe(false)

        expect(
            updateConfigurationSchema.parse({ tool_filter: 'full', filter: ' full ' }).tool_filter
        ).toBe('full')
        const pascalCoerced = convertKeysToSnakeCase(
            { briefing_prs: 5, BriefingPrs: '5' },
            'updateConfiguration'
        )
        expect(updateConfigurationSchema.parse(pascalCoerced).briefing_prs).toBe(5)

        // 3. A-3, D-1 & D-2: >255 registry keys rejected; pre-trim agent-context/default & setActiveSessionProject guard
        expect(() =>
            validateProjectRegistryObject({ ['w'.repeat(256)]: { path: tmpDir, project_number: 7 } })
        ).toThrow()

        await expect(
            readResource(`memory://agent-context/${'%20'.repeat(250)}default`, { db } as never)
        ).rejects.toThrow(/255 characters/)

        const p11Rt = {}
        setActiveSessionProject('repo-valid', 5, p11Rt)
        setActiveSessionProject('   ', 9, p11Rt)
        setActiveSessionProject('\nrepo-bad', 9, p11Rt)
        setActiveSessionProject('   ' + 'w'.repeat(254), 9, p11Rt)
        expect(getActiveSessionProject(p11Rt)).toEqual({ workspaceId: 'repo-valid', projectNumber: 5 })

        // 4. D-3 & D-4: %20, malformed %XX, and /0 URI path slots suppress active-session & query overrides in audit scope
        const reqCtx = { ephemeralSessionProject: { workspaceId: 'Repo-A', projectNumber: 5 } } as never
        expect(extractAuditScopeFromUri('memory://briefing/%20', reqCtx)).toEqual({})
        expect(extractAuditScopeFromUri('memory://briefing/%20?workspace_id=spoof', reqCtx)).toEqual({})
        expect(extractAuditScopeFromUri('memory://briefing/%E0%A4%A', reqCtx)).toEqual({})
        expect(extractAuditScopeFromUri('memory://projects/0/timeline', reqCtx)).toEqual({})
        expect(extractAuditScopeFromUri('memory://projects/0/timeline?project_number=9', reqCtx)).toEqual({})
        expect(extractAuditScopeFromUri('memory://staleness/0', reqCtx)).toEqual({})
        expect(extractAuditScopeFromUri('memory://kanban/repo-a/0', reqCtx)).toEqual({
            workspaceId: 'repo-a',
        })
    })

    it('Pass 12 A/B/D: preserves sub-threshold primary rows over backfilled commits/summaries, masks digits in workspace dedup keys, hardens Workspace/Filter/#N/disk-scope parity, and tightens staleness/kanban/audit URI edges', async () => {
        // 1. B-1 & B-2: selectLatestBriefingEntries never evicts sub-threshold primary rows when backfilled commits or overflow summaries exceed threshold; normalizeActiveThreadDedupKey strips digit-containing workspace provenance
        const subDecision = db.createEntry({
            content: 'Sub-threshold architecture decision',
            entryType: 'project_decision',
            workspaceId: 'app-v2',
            projectNumber: 5,
            impactScore: 0.3,
            trustScore: 0.25,
        })
        const highSummary = db.createEntry({
            content: '## Accomplished\nx\n## Unfinished / Blocked\ny\n## Context for Next Session\nz\n## Commits\nw',
            entryType: 'retrospective',
            tags: ['session-summary'],
            workspaceId: 'app-v2',
            projectNumber: 5,
            impactScore: 0.9,
            trustScore: 0.9,
        })
        const highCommit = db.createEntry({
            content: 'fix: commit narrative',
            tags: ['commit-narrative'],
            workspaceId: 'app-v2',
            projectNumber: 5,
            impactScore: 0.9,
            trustScore: 0.9,
        })
        const selected = selectLatestBriefingEntries(
            [subDecision, highSummary, highCommit],
            new Set<number>(),
            (entries) => entries.filter((e) => e.id !== subDecision.id),
            3,
            true,
            true
        )
        expect(selected.map((e) => e.id)).toEqual([subDecision.id, highSummary.id, highCommit.id])

        expect(
            normalizeActiveThreadDedupKey(
                '## Pass 126 Code-Quality Audit Remediation (`app-v2`, commit `429ecef`)',
                'app-v2'
            )
        ).toBe(
            normalizeActiveThreadDedupKey(
                '# Pass 128 Code-Quality Audit Remediation (`191eafa`)',
                'app-v2'
            )
        )

        // 2. A-1, A-2 & A-3: Workspace/Filter/ProjectId conflicts fail closed, coerced-equal Workspace/Filter/#N/pN succeed, and projected file/disk scope conflicts fail closed
        const wsConflict = { name: 'update_configuration', arguments: { workspace: 'ws-a', Workspace: 'ws-b' } }
        healIncomingToolCallParams(wsConflict as never, {} as never, DEFAULT_BRIEFING_CONFIG)
        expect(updateConfigurationSchema.safeParse(wsConflict.arguments).success).toBe(false)

        const filterConflict = { name: 'update_configuration', arguments: { filter: 'starter', Filter: 'full' } }
        healIncomingToolCallParams(filterConflict as never, {} as never, DEFAULT_BRIEFING_CONFIG)
        expect(updateConfigurationSchema.safeParse(filterConflict.arguments).success).toBe(false)

        expect(
            deepDispatchCamelToSnake({ ProjectId: 3, projectId: 5 })
        ).toMatchObject({ project_id: 3, projectId: 5 })

        expect(updateConfigurationSchema.parse({ Workspace: 'ws-a', Filter: 'full' })).toMatchObject({
            workspace_id: 'ws-a',
            tool_filter: 'full',
        })
        const hashEqual = {
            name: 'update_configuration',
            arguments: { project_number: 5, projectId: '#5' },
        }
        expect(
            healIncomingToolCallParams(hashEqual as never, {} as never, DEFAULT_BRIEFING_CONFIG)
        ).toBeUndefined()
        expect(updateConfigurationSchema.parse(hashEqual.arguments).project_number).toBe(5)

        expect(() =>
            assertValidCliProjectedFileScope(
                { defaultWorkspaceId: 'repo-a', defaultProjectNumber: 5 },
                {
                    'repo-a': { path: tmpDir },
                    'repo-b': { path: tmpDir, project_number: 5 },
                }
            )
        ).toThrow(/belongs to workspace 'repo-b'/)

        const diskScopeCfg = path.join(tmpDir, 'p12-disk-scope.json')
        const diskDir = path.join(tmpDir, 'p12-disk')
        const cliDir = path.join(tmpDir, 'p12-cli')
        const newDir = path.join(tmpDir, 'p12-new')
        for (const d of [diskDir, cliDir, newDir]) fs.mkdirSync(d, { recursive: true })
        fs.writeFileSync(
            diskScopeCfg,
            JSON.stringify({
                defaultWorkspaceId: 'disk-ws',
                defaultProjectNumber: 5,
                projectRegistry: {
                    'disk-ws': { path: diskDir },
                    'cli-ws': { path: cliDir, project_number: 2 },
                },
            }),
            'utf-8'
        )
        const p12Mgr = new ConfigManager(
            {
                toolFilter: 'full',
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'cli-ws',
                    defaultProjectNumber: 2,
                    projectRegistry: {
                        'disk-ws': { path: diskDir },
                        'cli-ws': { path: cliDir, project_number: 2 },
                    },
                },
            },
            diskScopeCfg,
            { defaultWorkspaceId: 'cli-ws', defaultProjectNumber: 2 }
        )
        try {
            const p12Rt = new ServerRuntime()
            p12Rt.configManager = p12Mgr
            const p12ToolCtx = {
                db,
                config: {
                    defaultWorkspaceId: 'cli-ws',
                    defaultProjectNumber: 2,
                    projectRegistry: p12Mgr.getConfig().briefingConfig.projectRegistry,
                    runtime: p12Rt,
                },
            } as never
            const regTool = getProjectTools(p12ToolCtx).find((t) => t.name === 'register_project')
            const regRes = (await regTool?.handler(
                { name: 'new-repo', absolute_path: newDir, project_number: 5 },
                p12ToolCtx
            )) as { success?: boolean }
            expect(regRes.success).toBe(false)
        } finally {
            p12Mgr.close()
        }

        // 3. D-2 & D-3: staleness/%205 fails closed, double/trailing slashes suppress session fallback, and kanban 64+ char unregistered repo fails pairStoredScope
        await expect(readResource('memory://staleness/%205', { db } as never)).rejects.toThrow(
            'Project number must be a valid integer'
        )
        const reqCtx = { ephemeralSessionProject: { workspaceId: 'Repo-A', projectNumber: 5 } } as never
        expect(extractAuditScopeFromUri('memory://briefing//', reqCtx)).toEqual({})
        expect(extractAuditScopeFromUri('memory://kanban//5', reqCtx)).toEqual({})
        expect(extractAuditScopeFromUri('memory://staleness/5/', reqCtx)).toEqual({})

        const k64 = 'k'.repeat(64)
        await expect(
            readResource(
                `memory://kanban/${k64}extra/5`,
                db,
                undefined,
                undefined,
                undefined,
                undefined,
                {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: {
                        [k64]: { path: tmpDir, project_number: 5 },
                    },
                }
            )
        ).rejects.toThrow(/belongs to workspace/)
        await expect(
            readResource(`memory://github/status/${'g'.repeat(256)}`, { db } as never)
        ).rejects.toThrow(/255 characters/)
    })

    it('Pass 13 A/B/D: rejects nested config intra-layer conflicts, blank dispatch workspace_id, out-of-sandbox HTTP update/delete, non-ancestor/older critical clearing, maintenance eviction of sub-threshold primary rows, and trailing-slash/blank audit URIs', async () => {
        // 1. A-1: nested config intra-layer conflict fails closed even when top-level overrides the snake key across double normalization
        const interceptedNested = applyDomainToolInterceptions('update_configuration', [
            { briefing_commits: 9, config: { briefing_commits: 2, briefingCommits: 9 } },
        ])
        expect('obj' in interceptedNested || 'args' in interceptedNested).toBe(true)
        const interceptedArg =
            'args' in interceptedNested ? interceptedNested.args[0] : undefined
        expect(updateConfigurationSchema.safeParse(interceptedArg).success).toBe(false)

        // 2. A-2 & A-5: loadAndValidateProjectRegistry rejects relative path even when key count matches, and untrimmed control/overlong project names fail closed
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`EXIT:${String(code)}`)
        }) as never)
        const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        try {
            expect(() =>
                loadAndValidateProjectRegistry({
                    projectRegistry: { badrel: { path: 'relative/not/allowed', project_number: 7 } },
                })
            ).toThrow('EXIT:1')
        } finally {
            exitSpy.mockRestore()
            stderrSpy.mockRestore()
        }

        // 3. A-3 & A-4: normalizeDispatchParams preserves blank workspace_id='', and HTTP update_project/delete_project cannot mutate or delete out-of-sandbox disk entries
        const fakeUpdateCfgTool = {
            name: 'update_configuration',
            inputSchema: updateConfigurationSchema,
            annotations: { readOnlyHint: false },
        } as never
        const dispRes = await normalizeDispatchParams(
            fakeUpdateCfgTool,
            { workspace_id: '   ', briefing_commits: 4 },
            {
                sessionContext: { db, config: {} } as never,
                projectId: 5,
                workspaceId: 'session-ws',
                explicitWorkspace: true,
            }
        )
        expect('params' in dispRes && (dispRes.params as Record<string, unknown>)['workspace_id']).toBe('')

        const allowedDir = path.join(tmpDir, 'p13-allowed')
        const outsideDir = path.join(tmpDir, 'p13-outside')
        for (const d of [allowedDir, outsideDir]) fs.mkdirSync(d, { recursive: true })
        const p13CfgPath = path.join(tmpDir, 'p13-http-reg.json')
        fs.writeFileSync(
            p13CfgPath,
            JSON.stringify({
                projectRegistry: {
                    'in-sandbox': { path: allowedDir, project_number: 11 },
                    'host-secret': { path: outsideDir, project_number: 12 },
                },
            }),
            'utf-8'
        )
        const p13Rt = new ServerRuntime()
        p13Rt.networkTransport = true
        const p13Mgr = new ConfigManager(
            {
                toolFilter: 'full',
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: {
                        'in-sandbox': { path: allowedDir, project_number: 11 },
                    },
                },
            },
            p13CfgPath
        )
        try {
            p13Rt.configManager = p13Mgr
            expect(() =>
                handleUpdateConfiguration(
                    updateConfigurationSchema.parse('params' in dispRes ? dispRes.params : {}),
                    { runtime: p13Rt }
                )
            ).toThrow('workspace_id cannot be empty.')
            const httpCtx = {
                db,
                config: {
                    allowedIoRoots: [allowedDir],
                    projectRegistry: { 'in-sandbox': { path: allowedDir, project_number: 11 } },
                    runtime: p13Rt,
                },
            } as never
            const projTools = getProjectTools(httpCtx)
            const updTool = projTools.find((t) => t.name === 'update_project')!
            const delTool = projTools.find((t) => t.name === 'delete_project')!
            const regTool = projTools.find((t) => t.name === 'register_project')!

            const updHidden = (await updTool.handler({
                name: 'host-secret',
                project_number: 99,
            })) as { success: boolean; error?: string }
            expect(updHidden.success).toBe(false)
            expect(updHidden.error ?? '').not.toContain(outsideDir)

            const delHidden = (await delTool.handler({ name: 'host-secret' })) as {
                success: boolean
            }
            expect(delHidden.success).toBe(false)

            const padCtrl = (await regTool.handler({
                name: 'valid-name\n',
                absolute_path: allowedDir,
            })) as { success: boolean }
            expect(padCtrl.success).toBe(false)
        } finally {
            p13Mgr.close()
        }

        // 4. B-1 & B-2: off-branch or backfilled older-ancestor critical=0 runs never clear active on-branch critical>0 runs, and registered non-git path degrades to db_only on stdio
        const shaHead = 'c'.repeat(40)
        const shaMid = 'b'.repeat(40)
        const shaOld = 'a'.repeat(40)
        const shaOffBranch = 'f'.repeat(40)
        const snapB1 = {
            headSha: shaHead,
            commits: [
                { sha: shaHead, subject: 'feat: head', nonSemantic: false, files: [{ file: 'src/a.ts' }], isFilesTruncated: false },
                { sha: shaMid, subject: 'feat: mid', nonSemantic: false, files: [{ file: 'src/a.ts' }], isFilesTruncated: false },
                { sha: shaOld, subject: 'feat: old', nonSemantic: false, files: [{ file: 'src/a.ts' }], isFilesTruncated: false },
            ],
            headTreeFiles: new Set(['src/a.ts']),
            treeBySha: new Map([
                [shaHead, new Set(['src/a.ts'])],
                [shaMid, new Set(['src/a.ts'])],
                [shaOld, new Set(['src/a.ts'])],
            ]),
        }
        const critOnMid = db.recordAuditRun({
            workspaceId: 'p13-git',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: shaMid,
            passCount: 1,
            outcome: 'findings_open',
            openCounts: { critical: 1 },
        })
        const cleanOffBranch = db.recordAuditRun({
            workspaceId: 'p13-git',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: shaOffBranch,
            passCount: 2,
            outcome: 'converged',
            openCounts: { critical: 0 },
        })
        const cleanBackfilledOld = db.recordAuditRun({
            workspaceId: 'p13-git',
            projectNumber: 5,
            auditKind: 'security',
            tier: 'core',
            scopePaths: ['*'],
            headSha: shaOld,
            passCount: 2,
            outcome: 'converged',
            openCounts: { critical: 0 },
        })
        const evalBlocked = evaluateGitAuditTrust({
            runs: [cleanBackfilledOld, cleanOffBranch, critOnMid],
            snapshot: snapB1,
        })
        expect(evalBlocked.criticalBlocker).toBe(true)
        expect(evalBlocked.trustScore).toBe(0)
        expect(evalBlocked.byAuditKind['security']?.critical_blocker).toBe(true)
        expect(evalBlocked.byAuditKind['security']?.matched_run_id).toBe(critOnMid.id)

        const nonGitRegDir = path.join(tmpDir, 'p13-nongit-reg')
        fs.mkdirSync(nonGitRegDir, { recursive: true })
        const trustTool = getAuditTrustTools({
            db,
            config: {
                projectRegistry: {
                    'p13-nongit': { path: nonGitRegDir, project_number: 88 },
                },
            },
        } as never).find((t) => t.name === 'get_audit_trust')!
        const trustRes = (await trustTool.handler({ workspace_id: 'p13-nongit' })) as {
            success: boolean
            mode?: string
        }
        expect(trustRes.success).toBe(true)
        expect(trustRes.mode).toBe('db_only')

        // 5. B-3 & B-4: above-threshold maintenance never evicts sub-threshold primary rows, and buildGraphPivots forwards explicit synthetic `now`
        const subPrimary = db.createEntry({
            content: 'Sub-threshold primary architecture decision',
            entryType: 'project_decision',
            workspaceId: 'p13-tier',
            impactScore: 0.2,
        })
        const highMaint = db.createEntry({
            content: 'High-importance maintenance sweep',
            entryType: 'maintenance',
            tags: ['cms-sweep'],
            workspaceId: 'p13-tier',
            impactScore: 0.95,
        })
        const tierSelected = selectLatestBriefingEntries(
            [highMaint, subPrimary],
            new Set(),
            (items) => items.filter((e) => e.id === highMaint.id),
            5,
            true,
            true
        )
        expect(tierSelected.map((e) => e.id)).toEqual([subPrimary.id, highMaint.id])

        const activeSpy = vi.fn().mockReturnValue([])
        const staleSpy = vi.fn().mockReturnValue({ totalStaleEntries: 0, entryIds: [] })
        const syntheticNow = Date.parse('2026-06-15T12:00:00.000Z')
        buildGraphPivots(
            {
                db: {
                    getRelationshipDegrees: () => new Map(),
                    getActiveThreads: activeSpy,
                    getRecentLinkageStats: () => ({ recentEntries: 1, unlinkedEntries: 0 }),
                    getStaleAnchorSummary: staleSpy,
                },
            } as never,
            'p13-clock',
            [],
            [],
            syntheticNow
        )
        expect(activeSpy).toHaveBeenCalledWith(
            expect.any(String),
            expect.any(Number),
            'p13-clock',
            '2026-06-15T12:00:00.000Z'
        )
        expect(staleSpy).toHaveBeenCalledWith(expect.any(Number), 'p13-clock', syntheticNow)

        // 6. D-1, D-2, D-3: trailing-slash/empty-segment URIs reject & suppress session fallback, and blank/invalid workspace_id args suppress session fallback
        for (const badRepoUri of [
            'memory://briefing//',
            'memory://briefing/org//repo',
            'memory://agent-context//',
            'memory://graph/repo/',
            'memory://repo-map//repo',
        ]) {
            await expect(readResource(badRepoUri, db)).rejects.toThrow()
        }
        const reqCtx = { ephemeralSessionProject: { workspaceId: 'Repo-A', projectNumber: 5 } } as never
        for (const badAuditUri of [
            'memory://briefing/',
            'memory://github/status/',
            'memory://actions/recent/',
            'memory://kanban/5/',
            'memory://milestones/0',
            'memory://commits/',
        ]) {
            expect(extractAuditScopeFromUri(badAuditUri, reqCtx)).toEqual({})
        }
        expect(extractAuditScopeFromArgs({ workspace_id: '   ' }, reqCtx)).toEqual({})
        expect(extractAuditScopeFromArgs({ workspace_id: '__proto__' }, reqCtx)).toEqual({})
        expect(
            resolveToolCallAuditScope(
                'read_resource',
                { uri: 'memory://audit', workspace_id: '   ' },
                reqCtx
            )
        ).toEqual({})
    })

    it('Pass 14 A/B/D: isolates HTTP startup/reload/git/disk-registry from out-of-sandbox paths, rejects untrimmed control-char scope aliases, tiers Latest: under commitCount=0, hydrates missing team mirror origins, and blocks batch/duplicate-URI audit scope chimeras', async () => {
        // 1. A-1 & A-2: ConfigManager registryAllowedRoots + resolveGitWorkingDir filter out-of-sandbox entries on HTTP, and HTTP project tools preserve hidden disk entries without leaking host names
        const allowedDir = path.join(tmpDir, 'p14-allowed')
        const outsideDir = path.join(tmpDir, 'p14-outside')
        for (const d of [allowedDir, outsideDir]) fs.mkdirSync(d, { recursive: true })
        const p14CfgPath = path.join(tmpDir, 'p14-http.json')
        fs.writeFileSync(
            p14CfgPath,
            JSON.stringify({
                projectRegistry: {
                    'sandbox-repo': { path: allowedDir, project_number: 21 },
                    'host-private': { path: outsideDir, project_number: 22 },
                },
            }),
            'utf-8'
        )
        const p14Rt = new ServerRuntime()
        p14Rt.networkTransport = true
        const p14Mgr = new ConfigManager(
            {
                toolFilter: 'full',
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            },
            p14CfgPath,
            { registryAllowedRoots: [allowedDir] }
        )
        try {
            p14Rt.configManager = p14Mgr
            expect(Object.keys(p14Mgr.getConfig().briefingConfig.projectRegistry ?? {})).toEqual([
                'sandbox-repo',
            ])
            expect(() =>
                resolveGitWorkingDir(
                    { workspace_id: 'host-private' },
                    {
                        projectRegistry: {
                            'sandbox-repo': { path: allowedDir, project_number: 21 },
                            'host-private': { path: outsideDir, project_number: 22 },
                        },
                        allowedIoRoots: [allowedDir],
                        runtime: p14Rt,
                    }
                )
            ).toThrow(/sandbox-repo/)

            const httpCtx = {
                db,
                config: {
                    allowedIoRoots: [allowedDir],
                    projectRegistry: p14Mgr.getConfig().briefingConfig.projectRegistry,
                    runtime: p14Rt,
                },
            } as never
            const projTools = getProjectTools(httpCtx)
            const regTool = projTools.find((t) => t.name === 'register_project')!
            const delTool = projTools.find((t) => t.name === 'delete_project')!

            const probeNum = (await regTool.handler({
                name: 'probe-repo',
                absolute_path: allowedDir,
                project_number: 22,
            })) as { success: boolean; error?: string }
            expect(probeNum.success).toBe(false)
            expect(probeNum.error ?? '').not.toContain('host-private')

            const delSandbox = (await delTool.handler({ name: 'sandbox-repo' })) as {
                success: boolean
            }
            expect(delSandbox.success).toBe(true)
            const onDiskAfter = JSON.parse(fs.readFileSync(p14CfgPath, 'utf-8')) as {
                projectRegistry: Record<string, { path: string; project_number?: number }>
            }
            expect(onDiskAfter.projectRegistry['host-private']).toEqual({
                path: outsideDir,
                project_number: 22,
            })
        } finally {
            p14Mgr.close()
        }

        // 2. A-3: normalizeDispatchParams & updateConfigurationSchema preserve untrimmed control-char/overlong workspace_id and reject '\n' paired with workspaceId
        const fakeUpdateCfgTool = {
            name: 'update_configuration',
            inputSchema: updateConfigurationSchema,
            annotations: { readOnlyHint: false },
        } as never
        const dispTainted = await normalizeDispatchParams(
            fakeUpdateCfgTool,
            { workspace_id: 'valid-repo\n', briefing_commits: 3 },
            {
                sessionContext: { db, config: {} } as never,
                projectId: 5,
                workspaceId: 'session-ws',
                explicitWorkspace: true,
            }
        )
        expect(
            'params' in dispTainted &&
                (dispTainted.params as Record<string, unknown>)['workspace_id']
        ).toBe('valid-repo\n')
        expect(
            updateConfigurationSchema.safeParse({
                workspace_id: '\n',
                workspaceId: 'valid-ws',
                briefing_commits: 2,
            }).success
        ).toBe(false)

        // 3. B-1 & B-2: selectLatestBriefingEntries preserves primary tiering & dedup when preferNonCommit=false (commitCount=0), and buildTeamContext deduplicates mirrored commit-narrative rows
        const p14Dec = db.createEntry({
            content: 'Primary decision under commitCount=0',
            entryType: 'project_decision',
            workspaceId: 'p14-b1',
        })
        const p14Maint1 = db.createEntry({
            content: 'Maint old',
            entryType: 'maintenance',
            tags: ['CMS-08', 'repo-maps'],
            workspaceId: 'p14-b1',
        })
        const p14Maint2 = db.createEntry({
            content: 'Maint new',
            entryType: 'maintenance',
            tags: ['repo-maps', 'cms-08'],
            workspaceId: 'p14-b1',
        })
        const p14Test = db.createEntry({
            content: 'Test entry',
            entryType: 'test_entry',
            workspaceId: 'p14-b1',
        })
        const b1Selected = selectLatestBriefingEntries(
            [p14Test, p14Maint2, p14Maint1, p14Dec],
            new Set(),
            (items) => items.filter((e) => e.id === p14Maint2.id),
            4,
            false,
            true
        )
        expect(b1Selected.map((e) => e.id)).toEqual([p14Dec.id, p14Maint2.id])

        const teamPath = path.join(tmpDir, 'p14-team.db')
        const p14TeamDb = new DatabaseAdapter(teamPath)
        await p14TeamDb.initialize()
        try {
            const nowIso = new Date().toISOString()
            const mirroredPersonal = db.createEntry({
                content: 'Mirrored commit narrative entry',
                entryType: 'technical_note',
                tags: ['commit-narrative'],
                workspaceId: 'p14-mirror',
                projectNumber: 5,
                timestamp: nowIso,
            })
            for (let i = 0; i < 4; i++) {
                db.createEntry({
                    content: `Newer personal decision ${String(i)}`,
                    entryType: 'project_decision',
                    workspaceId: 'p14-mirror',
                    projectNumber: 5,
                })
            }
            p14TeamDb.createEntry({
                content: 'Mirrored commit narrative entry',
                entryType: 'technical_note',
                tags: ['commit-narrative'],
                workspaceId: 'p14-mirror',
                projectNumber: 5,
                timestamp: nowIso,
                originPersonalId: mirroredPersonal.id,
            })
            const p14RtTeam = new ServerRuntime()
            p14RtTeam.teamDefaultRole = 'admin'
            const briefingText = String(
                (
                    await readResource(
                        'memory://briefing/p14-mirror?pin_session=false',
                        db,
                        undefined,
                        undefined,
                        undefined,
                        p14TeamDb,
                        {
                            ...DEFAULT_BRIEFING_CONFIG,
                            entryCount: 3,
                            commitCount: 3,
                            includeTeam: true,
                            projectRegistry: {
                                'p14-mirror': { path: tmpDir, project_number: 5 },
                            },
                        },
                        p14RtTeam
                    )
                )
            )
            expect(briefingText).not.toContain('Mirrored commit narrative entry')
        } finally {
            p14TeamDb.close()
        }

        // 4. D-1, D-2, D-3: partial/cross-tenant batch chimeras, conflicting scope aliases, and duplicate URI query keys suppress session fallback
        const reqCtx = { ephemeralSessionProject: { workspaceId: 'repo-a', projectNumber: 5 } } as never
        expect(
            extractAuditScopeFromArgs(
                {
                    updates: [
                        { entry_id: 1, workspace_id: 'repo-b', project_number: 7 },
                        { entry_id: 2, content: 'b' },
                    ],
                },
                reqCtx
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromArgs(
                {
                    workspace_id: 'repo-a',
                    entries: [{ content: 'x', workspace_id: 'repo-b', project_number: 7 }],
                },
                reqCtx
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromArgs(
                { workspace_id: 'repo-a', workspaceId: 'repo-b' },
                reqCtx
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromArgs(
                { project_number: 5, projectNumber: 9 },
                reqCtx
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromUri(
                'memory://audit?workspace_id=repo-a&workspace_id=repo-b',
                reqCtx
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromUri(
                'memory://audit?project_number=5&project_number=abc',
                reqCtx
            )
        ).toEqual({})
    })

    it('Pass 15 A-1..A-4 & D-1..D-4: enforces HTTP allowedIoRoots default-scope stripping, transactional JournalApi registry ops, untrimmed forbidden/control-char checks, numeric workspace alias conflicts, dot-segment/chimera audit guards, and SDK resource-read error scrubbing', async () => {
        const sandboxRoot = path.join(tmpDir, 'p15-sandbox')
        const sandboxRepo = path.join(sandboxRoot, 'app')
        const hostSecretDir = path.join(tmpDir, 'p15-host-secret')
        fs.mkdirSync(sandboxRepo, { recursive: true })
        fs.mkdirSync(hostSecretDir, { recursive: true })

        // 1. A-1: resolveEffectiveProjectRegistry & stripRemovedNetworkDefaultScope strip out-of-sandbox entries and their defaultWorkspaceId / defaultProjectNumber on HTTP
        const p15NetRt = new ServerRuntime()
        p15NetRt.networkTransport = true
        const rawMixedReg = {
            'host-secret': { path: hostSecretDir, project_number: 99, audit_profile: ['security'] },
            'sandbox-app': { path: sandboxRepo, project_number: 7, audit_profile: ['sqlite'] },
        }
        const effReg = resolveEffectiveProjectRegistry(rawMixedReg, p15NetRt, [sandboxRoot])
        expect(Object.keys(effReg ?? {})).toEqual(['sandbox-app'])
        expect(resolveEffectiveProjectRegistry(undefined, p15NetRt, [sandboxRoot])).toBeUndefined()
        expect(
            stripRemovedNetworkDefaultScope(rawMixedReg, effReg, 'host-secret', 99)
        ).toEqual({ defaultWorkspaceId: undefined, defaultProjectNumber: undefined })
        expect(
            stripRemovedNetworkDefaultScope(rawMixedReg, effReg, 'sandbox-app', 7)
        ).toEqual({ defaultWorkspaceId: 'sandbox-app', defaultProjectNumber: 7 })

        const p15HttpCfgPath = path.join(tmpDir, 'p15-http-cfg.json')
        fs.writeFileSync(
            p15HttpCfgPath,
            JSON.stringify({
                defaultWorkspaceId: 'host-secret',
                defaultProjectNumber: 99,
                projectRegistry: rawMixedReg,
            }),
            'utf-8'
        )
        const p15HttpMgr = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            },
            p15HttpCfgPath,
            { registryAllowedRoots: [sandboxRoot] }
        )
        try {
            const loadedBc = p15HttpMgr.getConfig().briefingConfig
            expect(Object.keys(loadedBc.projectRegistry ?? {})).toEqual(['sandbox-app'])
            expect(loadedBc.defaultWorkspaceId).toBeUndefined()
            expect(loadedBc.defaultProjectNumber).toBeUndefined()
        } finally {
            p15HttpMgr.close()
        }

        // 2. A-2: JournalApi fallback registry ops preserve hidden disk entries, sync top-level defaults, and abort before disk write when pre-save scope validation fails
        const p15OpsPath = path.join(tmpDir, 'p15-ops-cfg.json')
        fs.writeFileSync(
            p15OpsPath,
            JSON.stringify({
                defaultWorkspaceId: 'sandbox-app',
                defaultProjectNumber: 7,
                projectRegistry: rawMixedReg,
            }),
            'utf-8'
        )
        let vetoSave = true
        const opsCfg = {
            getConfigFilePath: () => p15OpsPath,
            allowedIoRoots: [sandboxRoot],
            networkTransport: true,
            validateBeforeSave: () => {
                if (vetoSave) {
                    throw new Error('In-memory CLI scope conflict')
                }
            },
        }
        const regFn = createRegisterProjectFn({}, [sandboxRoot], opsCfg)
        const updFn = createUpdateProjectFn([sandboxRoot], opsCfg)
        const delFn = createDeleteProjectFn(opsCfg)

        const blockedReg = await regFn('new-sandbox', sandboxRepo, 8)
        expect(blockedReg.success).toBe(false)
        const diskUnchanged = JSON.parse(fs.readFileSync(p15OpsPath, 'utf-8')) as Record<string, unknown>
        expect(
            Object.keys((diskUnchanged['projectRegistry'] as Record<string, unknown>) ?? {}).sort()
        ).toEqual(['host-secret', 'sandbox-app'])

        vetoSave = false
        const hiddenConflict = await regFn('probe', sandboxRepo, 99)
        expect(hiddenConflict.success).toBe(false)
        expect(hiddenConflict.error ?? '').not.toContain('host-secret')

        const renamed = await updFn('sandbox-app', 'sandbox-renamed', undefined, 17)
        expect(renamed.success).toBe(true)
        const diskRenamed = JSON.parse(fs.readFileSync(p15OpsPath, 'utf-8')) as Record<string, unknown>
        expect(diskRenamed['defaultWorkspaceId']).toBe('sandbox-renamed')
        expect(diskRenamed['defaultProjectNumber']).toBe(17)
        expect((diskRenamed['projectRegistry'] as Record<string, unknown>)['host-secret']).toBeDefined()

        const deleted = await delFn('sandbox-renamed')
        expect(deleted.success).toBe(true)
        const diskDeleted = JSON.parse(fs.readFileSync(p15OpsPath, 'utf-8')) as Record<string, unknown>
        expect(diskDeleted['defaultWorkspaceId']).toBeUndefined()
        expect(diskDeleted['defaultProjectNumber']).toBeUndefined()
        expect((diskDeleted['projectRegistry'] as Record<string, unknown>)['host-secret']).toBeDefined()

        // 3. A-3 & A-4: untrimmed control-char git targets rejected, and numeric workspace_id conflicts with workspaceId/workspace
        expect(() => resolveGitWorkingDir({ repo: 'valid-repo\n' })).toThrow()
        const numConflict = applyArgInterceptions('create_entry', [
            {
                workspace_id: 123,
                workspaceId: 'alpha',
                content: 'test',
            },
        ])
        expect('error' in numConflict).toBe(true)
        const numAgree = applyArgInterceptions('create_entry', [
            {
                workspace_id: 123,
                workspaceId: '123',
                content: 'test',
            },
        ])
        expect('args' in numAgree).toBe(true)
        const agreedObj = ('args' in numAgree ? numAgree.args[0] : {}) as Record<string, unknown>
        expect(agreedObj['workspace_id']).toBe('123')
        expect(agreedObj['workspaceId']).toBeUndefined()

        // 4. D-1, D-2, D-3, D-4: oversized/conflicting batch decoy suppression, raw URI dot-segments, duplicate project_number path suppression, cross-tenant URI+arg chimera guard, and SDK resource-read error scrubbing
        const reqCtx = { ephemeralSessionProject: { workspaceId: 'sess-ws', projectNumber: 30 } } as never
        expect(
            extractAuditScopeFromArgs(
                {
                    workspace_id: 'decoy-ws',
                    project_number: 42,
                    entries: Array.from({ length: 101 }, (_, idx) => ({
                        workspace_id: idx === 100 ? 'target-ws' : 'decoy-ws',
                        content: 'x',
                    })),
                },
                reqCtx
            )
        ).toEqual({})
        expect(extractAuditScopeFromUri('memory://briefing/./victim', reqCtx)).toEqual({})
        expect(extractAuditScopeFromUri('memory://briefing/a/../victim', reqCtx)).toEqual({})
        expect(extractAuditScopeFromUri('memory://kanban/evil/../5', reqCtx)).toEqual({})
        expect(extractAuditScopeFromUri('memory://staleness/%2e/5', reqCtx)).toEqual({})
        expect(
            extractAuditScopeFromUri(
                'memory://kanban/5?project_number=1&project_number=2',
                reqCtx
            )
        ).toEqual({})
        expect(
            resolveToolCallAuditScope(
                'read_resource',
                { uri: 'memory://kanban/99', workspace_id: 'attacker-ws' },
                true,
                undefined,
                reqCtx
            )
        ).toEqual({ workspaceId: 'attacker-ws' })
        expect(
            resolveToolCallAuditScope(
                'read_resource',
                { uri: 'memory://briefing/victim-ws', project_number: 999 },
                true,
                undefined,
                reqCtx
            )
        ).toEqual({ projectNumber: 999 })

        const handlers = new Map<string, (req: unknown, extra: unknown) => Promise<unknown>>()
        handlers.set('resources/read', async () => {
            throw new ProtocolError(
                ProtocolErrorCode.ResourceNotFound,
                'Resource memory://briefing/Bearer secret-token-xyz123456 not found'
            )
        })
        const fakeMcpServer = { server: { _requestHandlers: handlers } } as never
        attachResourceQueryHandler(fakeMcpServer)
        const wrappedRead = handlers.get('resources/read')!
        await expect(
            wrappedRead({ params: { uri: 'memory://briefing/test?pin_session=false' } }, {})
        ).rejects.toSatisfy((err: unknown) => {
            return (
                err instanceof ProtocolError &&
                !err.message.includes('secret-token-xyz123456')
            )
        })
    })

    it('enforces Pass 16 HTTP registry isolation, atomic update_configuration rollback, raw URI traversal rejection, and batch alias/decoy audit attribution', async () => {
        const sandboxRoot = path.join(tmpDir, 'p16-sandbox')
        const sandboxRepo = path.join(sandboxRoot, 'sandbox-app')
        const hostSecret = path.join(tmpDir, 'p16-host-secret')
        fs.mkdirSync(sandboxRepo, { recursive: true })
        fs.mkdirSync(hostSecret, { recursive: true })

        const p16CfgPath = path.join(tmpDir, 'p16-config.json')
        fs.writeFileSync(
            p16CfgPath,
            JSON.stringify({
                projectRegistry: {
                    'host-secret': { path: hostSecret, project_number: 99 },
                    'sandbox-app': { path: sandboxRepo, project_number: 17 },
                },
            }),
            'utf-8'
        )
        const prevCfgEnv = process.env['MEMORY_JOURNAL_MCP_CONFIG']
        process.env['MEMORY_JOURNAL_MCP_CONFIG'] = p16CfgPath

        try {
        // 1. A1, A3, A5: HTTP runtime suppresses out-of-sandbox registry entries across prompts, resources, and resolveActiveBriefingConfig
        const httpRuntime = new ServerRuntime()
        httpRuntime.networkTransport = true
        const wfPrompts = getWorkflowPromptDefinitions()
        const prepareSummary = wfPrompts.find((p) => p.name === 'session-summary')!
        const summaryRes = await Promise.resolve(
            prepareSummary.handler(
                { workspace_id: 'sandbox-app' },
                db,
                undefined,
                undefined,
                {
                    ...DEFAULT_BRIEFING_CONFIG,
                    allowedIoRoots: [sandboxRoot],
                    projectRegistry: {
                        'host-secret': { path: hostSecret, project_number: 99 },
                        'sandbox-app': { path: sandboxRepo, project_number: 17 },
                    },
                },
                httpRuntime
            )
        )
        const summaryText = JSON.stringify(summaryRes)
        expect(summaryText).toContain('sandbox-app')
        expect(summaryText).not.toContain('host-secret')

        expect(() =>
            prepareSummary.handler(
                { workspace_id: ' __proto__ ' },
                db,
                undefined,
                undefined,
                undefined,
                httpRuntime
            )
        ).toThrow()

        const resolvedHttpBriefing = resolveActiveBriefingConfig(
            {
                ...DEFAULT_BRIEFING_CONFIG,
                defaultWorkspaceId: 'host-secret',
                projectRegistry: {
                    'host-secret': { path: hostSecret, project_number: 99 },
                },
            },
            [sandboxRoot],
            undefined,
            true
        )
        expect(resolvedHttpBriefing.defaultProjectNumber).toBeUndefined()

        // 2. A2 & A6: ConfigManager.updateConfig respects HTTP registryAllowedRoots and update_configuration defers live scope commit on throw
        const httpCm = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: {
                        'sandbox-app': { path: sandboxRepo, project_number: 17 },
                    },
                },
            },
            undefined,
            { registryAllowedRoots: [sandboxRoot] }
        )
        httpCm.updateConfig({
            briefingConfig: {
                ...httpCm.getConfig().briefingConfig,
                defaultWorkspaceId: 'host-secret',
            },
        })
        expect(httpCm.getConfig().briefingConfig.defaultProjectNumber).toBeUndefined()

        const throwingRuntime = new ServerRuntime()
        throwingRuntime.configManager = {
            getConfig: () => ({
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'sandbox-app',
                    defaultProjectNumber: 17,
                    projectRegistry: {
                        'sandbox-app': { path: sandboxRepo, project_number: 17 },
                    },
                },
            }),
            getConfigFilePath: () => undefined,
            updateConfig: () => {
                throw new Error('simulated updateConfig failure')
            },
        }
        const throwingConfig: Record<string, unknown> = {
            runtime: throwingRuntime,
            defaultWorkspaceId: 'sandbox-app',
            defaultProjectNumber: 17,
            briefingConfig: {
                ...DEFAULT_BRIEFING_CONFIG,
                defaultWorkspaceId: 'sandbox-app',
                defaultProjectNumber: 17,
                projectRegistry: {
                    'sandbox-app': { path: sandboxRepo, project_number: 17 },
                },
            },
        }
        expect(() =>
            handleUpdateConfiguration(
                updateConfigurationSchema.parse({ workspace_id: 'other-ws' }),
                throwingConfig as never
            )
        ).toThrow('simulated updateConfig failure')
        expect(throwingConfig['defaultWorkspaceId']).toBe('sandbox-app')
        expect(throwingConfig['defaultProjectNumber']).toBe(17)

        // 3. D-1 & D-2: Raw URI dot-segments & backslashes rejected pre-URL while valid owner%2Frepo succeeds; out-of-sandbox explicit repo-map fails pre-SQLite
        expect(hasInvalidRepoPathSegments('foo\\bar')).toBe(true)
        expect(hasRawUriTraversalSegments('memory://team/../briefing')).toBe(true)
        expect(hasRawUriTraversalSegments('memory://team%2f..%2fbriefing')).toBe(true)
        expect(hasRawUriTraversalSegments('memory://briefing/evil%2f..%2fowner')).toBe(true)
        expect(hasRawUriTraversalSegments('memory://briefing/%2fleading')).toBe(true)
        expect(hasRawUriTraversalSegments('memory://briefing/owner%2Frepo')).toBe(false)
        expect(hasRawUriTraversalSegments('memory://kanban/owner%2Frepo/5')).toBe(false)

        await expect(
            readResource(
                'memory://team/../briefing',
                db,
                undefined,
                null,
                null,
                undefined,
                DEFAULT_BRIEFING_CONFIG,
                httpRuntime
            )
        ).rejects.toSatisfy((e: unknown) => e instanceof ProtocolError && e.code === ProtocolErrorCode.InvalidParams)

        expect(() =>
            validateResourceSubscription('memory://briefing/../team/recent', httpRuntime)
        ).toThrow(ProtocolError)
        expect(() =>
            validateResourceSubscription('memory://briefing/foo\\bar', httpRuntime)
        ).toThrow(ProtocolError)
        expect(() =>
            validateResourceSubscription('memory://help?foo=1', httpRuntime)
        ).toThrow(ProtocolError)

        let dbTouched = false
        const trapDb = new Proxy(
            {},
            {
                get: () => () => {
                    dbTouched = true
                    throw new Error('SQLite must not be queried before path validation')
                },
            }
        )
        await expect(
            readResource(
                'memory://repo-map/host-secret?depth=1&include_git=false',
                trapDb as never,
                undefined,
                null,
                null,
                undefined,
                {
                    ...DEFAULT_BRIEFING_CONFIG,
                    allowedIoRoots: [sandboxRoot],
                    projectRegistry: {
                        'host-secret': { path: hostSecret, project_number: 99 },
                    },
                },
                httpRuntime
            )
        ).rejects.toThrow(/failed path safety validation/)
        expect(dbTouched).toBe(false)

        // 4. D-3 & D-4: Batch container ambiguity, polymorphic item aliases, wildcard/invalid decoy suppression, cross-workspace target_workspace_id, and URI/arg overlong & blank workspace suppression
        const reqCtx = { ephemeralSessionProject: { workspaceId: 'sess-ws', projectNumber: 30 } } as never
        expect(
            extractAuditScopeFromArgs(
                {
                    entries: [{ workspace_id: 'ws-a', content: '1' }],
                    updates: [{ entry_id: 1, workspace_id: 'ws-b', content: '2' }],
                },
                reqCtx
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromArgs(
                { items: 'malformed-not-array', workspace_id: 'decoy-ws', project_number: 42 },
                reqCtx
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromArgs(
                { entries: [1, 2] },
                reqCtx
            )
        ).toEqual({ workspaceId: 'sess-ws', projectNumber: 30 })
        expect(
            extractAuditScopeFromArgs(
                { entries: [{ repo: 'alias-ws', project: 19, content: 'x' }] },
                reqCtx
            )
        ).toEqual({ workspaceId: 'alias-ws', projectNumber: 19 })
        expect(
            extractAuditScopeFromArgs(
                { owner: 'octocat', repo: 'hello-world', workspace_id: 'my-app', project_number: 8 },
                reqCtx
            )
        ).toEqual({ workspaceId: 'my-app', projectNumber: 8 })
        expect(
            extractAuditScopeFromArgs(
                { entry_id: 1, workspace_id: 'src-ws', target_workspace_id: 'dest-ws' },
                reqCtx
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromArgs(
                {
                    workspace_id: '*',
                    project_number: 42,
                    entries: [{ workspace_id: 'real-ws', project_number: 9, content: 'x' }],
                },
                reqCtx
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromArgs(
                {
                    workspace_id: 'decoy-ws',
                    project_number: 0,
                    entries: [{ workspace_id: 'real-ws', content: 'x' }],
                },
                reqCtx
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromArgs(
                {
                    workspace_id: '',
                    project_number: 42,
                    entries: [{ project_number: 9, content: 'x' }],
                },
                reqCtx
            )
        ).toEqual({})
        expect(
            resolveToolCallAuditScope(
                'read_resource',
                {
                    uri: `memory://team/entries?workspace_id=${'a'.repeat(255)}&project_number=99`,
                    workspace_id: 'a'.repeat(256),
                },
                true,
                undefined,
                reqCtx
            )
        ).toEqual({ workspaceId: 'a'.repeat(255) })

        const p16AuditLogPath = path.join(tmpDir, 'p16-audit.jsonl')
        const p16AuditLogger = new AuditLogger({
            enabled: true,
            logPath: p16AuditLogPath,
            redact: false,
            auditReads: true,
            maxSizeBytes: 0,
        })
        await requestContextStorage.run(
            { ephemeralSessionProject: { workspaceId: 'sess-ws', projectNumber: 30 } },
            () =>
                auditOperation(
                    p16AuditLogger,
                    'resource',
                    'memory://team/entries?workspace_id=',
                    () => 'ok',
                    {
                        resourceUri: 'memory://team/entries?workspace_id=',
                        projectNumber: 30,
                    }
                )
        )
        await p16AuditLogger.close()
        const loggedLine = JSON.parse(fs.readFileSync(p16AuditLogPath, 'utf-8').trim()) as Record<string, unknown>
        expect(loggedLine['projectNumber']).toBe(30)
        expect(loggedLine['workspaceId']).toBeUndefined()
        } finally {
            if (prevCfgEnv === undefined) {
                delete process.env['MEMORY_JOURNAL_MCP_CONFIG']
            } else {
                process.env['MEMORY_JOURNAL_MCP_CONFIG'] = prevCfgEnv
            }
        }
    })

    it('enforces Pass 17 HTTP activeProjectRegistry/DatabaseAdapter/seed isolation, WHATWG tab-smuggled URI rejection, subscription numeric/query parity, 101..500 mark_anchors_stale scope, and project-tool audit attribution', async () => {
        const sandboxRoot = path.join(tmpDir, 'p17-sandbox')
        const sandboxRepo = path.join(sandboxRoot, 'sandbox-app')
        const hostSecret = path.join(tmpDir, 'p17-host-secret')
        fs.mkdirSync(sandboxRepo, { recursive: true })
        fs.mkdirSync(hostSecret, { recursive: true })

        const httpRuntime = new ServerRuntime()
        httpRuntime.networkTransport = true
        const mixedReg = {
            'host-secret': { path: hostSecret, project_number: 7 },
            'sandbox-app': { path: sandboxRepo, project_number: 17 },
        }

        // 1. A-1, A-2, A-3 & D-2: activeProjectRegistry(reg, cfg), resolveWorkspaceFromFilePath, enrichEntryParamsAndBatch, DatabaseAdapter, and ConfigManager.seedMissingScopeDefaults/updateConfig strip out-of-sandbox scope on HTTP
        expect(
            Object.keys(activeWriteRegistry(mixedReg, { runtime: httpRuntime, allowedIoRoots: [sandboxRoot] }) ?? {})
        ).toEqual(['sandbox-app'])
        expect(
            resolveWorkspaceFromFilePath(hostSecret, {
                runtime: httpRuntime,
                allowedIoRoots: [sandboxRoot],
                projectRegistry: mixedReg,
            })
        ).toBeUndefined()

        const cmEntry: Record<string, unknown> = { content: 'x', workspace_id: 'probe', project_number: 7 }
        expect(() => enrichEntryParamsAndBatch(cmEntry, () => undefined)).not.toThrow()

        const httpDb = new DatabaseAdapter(':memory:', {
            runtime: httpRuntime,
            allowedIoRoots: [sandboxRoot],
            projectRegistry: mixedReg,
            defaultWorkspaceId: 'host-secret',
            defaultProjectNumber: 7,
        })
        await httpDb.initialize()
        try {
            const created = httpDb.createEntry({
                content: 'http isolated write',
                workspaceId: 'probe',
                projectNumber: 7,
            })
            expect(created.workspaceId).toBe('probe')
            expect(created.projectNumber).toBe(7)
        } finally {
            httpDb.close()
        }

        const seededHttpCm = new ConfigManager({
            rawToolFilter: undefined,
            toolFilterConfig: null,
            briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
        })
        seededHttpCm.seedMissingScopeDefaults({
            projectRegistry: mixedReg,
            defaultWorkspaceId: 'host-secret',
            defaultProjectNumber: 7,
            registryAllowedRoots: [sandboxRoot],
        })
        expect(Object.keys(seededHttpCm.getConfig().briefingConfig.projectRegistry ?? {})).toEqual(['sandbox-app'])
        expect(seededHttpCm.getConfig().briefingConfig.defaultWorkspaceId).toBeUndefined()
        expect(seededHttpCm.getConfig().briefingConfig.defaultProjectNumber).toBeUndefined()

        seededHttpCm.updateConfig({
            briefingConfig: {
                ...seededHttpCm.getConfig().briefingConfig,
                projectRegistry: mixedReg,
                defaultWorkspaceId: 'host-secret',
                defaultProjectNumber: 7,
            },
        })
        expect(Object.keys(seededHttpCm.getConfig().briefingConfig.projectRegistry ?? {})).toEqual(['sandbox-app'])
        expect(seededHttpCm.getConfig().briefingConfig.defaultWorkspaceId).toBeUndefined()
        expect(seededHttpCm.getConfig().briefingConfig.defaultProjectNumber).toBeUndefined()

        // 2. D-1 & D-3: WHATWG [\t\r\n] smuggled URIs rejected & canonicalized, and validateResourceSubscription enforces numeric params, memory://tools, and query allowlists
        expect(hasRawUriTraversalSegments('memory://briefing/attacker/.\t./victim?pin_session=false')).toBe(true)
        expect(hasRawUriTraversalSegments('memory://team%\t2fbriefing?x=1')).toBe(true)
        expect(hasRawUriTraversalSegments('mem\tory://briefing/attacker/../victim')).toBe(true)
        expect(getBaseUri('mem\tory://team/recent?foo=1')).toBe('memory://team/recent')
        expect(canonicalizeMemoryResourceUri('mem\tory://team/recent')).toBe('memory://team/recent')

        expect(() => validateResourceSubscription('memory://staleness/0', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://kanban/abc', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://kanban/owner/repo/not-a-number', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://projects/foo/timeline', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://tools?foo=1', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://recent?bad=1', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://briefing?pin_session=false', httpRuntime)).not.toThrow()

        // 3. D-4 & D-5: 101..500 mark_anchors_stale preserves explicit top-level scope (501+ suppressed), and register/update/delete_project attributes to name instead of active session
        const reqCtx = { ephemeralSessionProject: { workspaceId: 'repo-a', projectNumber: 5 } } as never
        expect(
            extractAuditScopeFromArgs(
                {
                    workspace_id: 'my-repo',
                    project_number: 12,
                    updates: Array.from({ length: 200 }, (_, i) => ({ id: i + 1, status: 'stale' })),
                },
                reqCtx
            )
        ).toEqual({ workspaceId: 'my-repo', projectNumber: 12 })
        expect(
            extractAuditScopeFromArgs(
                {
                    workspace_id: 'my-repo',
                    project_number: 12,
                    updates: Array.from({ length: 501 }, (_, i) => ({ id: i + 1, status: 'stale' })),
                },
                reqCtx
            )
        ).toEqual({})
        expect(
            resolveToolCallAuditScope('delete_project', { name: 'repo-b' }, false, undefined, reqCtx)
        ).toEqual({ workspaceId: 'repo-b' })
        expect(
            resolveToolCallAuditScope(
                'register_project',
                { name: 'repo-b', absolute_path: sandboxRepo, project_number: 19 },
                false,
                undefined,
                reqCtx
            )
        ).toEqual({ workspaceId: 'repo-b', projectNumber: 19 })
        expect(
            resolveToolCallAuditScope(
                'update_project',
                { name: 'repo-b', new_name: 'repo-c' },
                false,
                undefined,
                reqCtx
            )
        ).toEqual({})
    })

    it('enforces Pass 18 HTTP interceptor/resource/prompt/CodeMode scope stripping, path-less activeProjectRegistry parity, get_project alias/hijack immunity, prompt scope extraction, and audit/numeric subscription guards', async () => {
        const sandboxRoot = path.join(tmpDir, 'p18-sandbox')
        const sandboxRepo = path.join(sandboxRoot, 'sandbox-app')
        const hostSecret = path.join(tmpDir, 'p18-host-secret')
        fs.mkdirSync(sandboxRepo, { recursive: true })
        fs.mkdirSync(hostSecret, { recursive: true })

        const httpRuntime = new ServerRuntime()
        httpRuntime.networkTransport = true
        const mixedWithPathless = {
            'host-secret': { path: hostSecret, project_number: 99 },
            'sandbox-app': { path: sandboxRepo, project_number: 17 },
            'cloud-app': { path: '', project_number: 12 },
        }

        // 1. A-1, A-2 & A-3: wrapToolHandlerWithInterceptors preserves filtered RequestContext & injectProjectNames, resolveProjectContext/readResource strip removed HTTP default scope, and activeProjectRegistry retains path-less entries
        expect(
            Object.keys(activeWriteRegistry(mixedWithPathless, { runtime: httpRuntime, allowedIoRoots: [sandboxRoot] }) ?? {}).sort()
        ).toEqual(['cloud-app', 'sandbox-app'])

        let capturedReqRegKeys: string[] = []
        const wrapped = wrapToolHandlerWithInterceptors(
            'get_recent_entries',
            () => {
                const store = requestContextStorage.getStore()
                capturedReqRegKeys = Object.keys(store?.projectRegistry ?? {}).sort()
                return { entries: [{ id: 1, projectNumber: 99 }, { id: 2, projectNumber: 17 }] }
            },
            {
                runtime: httpRuntime,
                allowedIoRoots: [sandboxRoot],
                projectRegistry: mixedWithPathless,
            }
        )
        const outPayload = (await wrapped({})) as { entries: Record<string, unknown>[] }
        expect(capturedReqRegKeys).toEqual(['cloud-app', 'sandbox-app'])
        expect(outPayload.entries[0]?.['projectName']).toBeUndefined()
        expect(outPayload.entries[1]?.['projectName']).toBe('sandbox-app')

        const resolvedHttpCtx = resolveProjectContext(
            {},
            {
                runtime: httpRuntime,
                allowedIoRoots: [sandboxRoot],
                projectRegistry: mixedWithPathless,
                defaultWorkspaceId: 'host-secret',
                defaultProjectNumber: 99,
            }
        )
        expect(resolvedHttpCtx.workspaceId).toBe('default')
        expect(resolvedHttpCtx.projectNumber).toBeUndefined()

        const unresAgentCtx = await readResource(
            'memory://agent-context/host-secret?pin_session=false',
            db,
            undefined,
            null,
            null,
            undefined,
            {
                ...DEFAULT_BRIEFING_CONFIG,
                allowedIoRoots: [sandboxRoot],
                projectRegistry: mixedWithPathless,
                defaultWorkspaceId: 'host-secret',
                defaultProjectNumber: 99,
            },
            httpRuntime
        )
        expect(String(unresAgentCtx.data)).toContain('unresolved')

        // 2. D-1 & D-2: Dotted/aliased get_project & pre-Zod aliases resist sensitive-URI hijacking and active-session bleed; optimize-journal, load-briefing, and get_prompt extract prompt scope accurately
        const reqCtx = { ephemeralSessionProject: { workspaceId: 'tenant-a', projectNumber: 5 } } as never
        expect(
            resolveToolCallAuditScope('mj.admin.getProject', { name: 'repo-b' }, true, undefined, reqCtx)
        ).toEqual({ workspaceId: 'repo-b' })
        expect(
            resolveToolCallAuditScope('get_project', { project_name: 'repo-b' }, false, undefined, reqCtx)
        ).toEqual({ workspaceId: 'repo-b' })
        expect(
            resolveToolCallAuditScope('register_project', { absolute_path: sandboxRepo, project_number: 5 }, false, undefined, reqCtx)
        ).toEqual({ projectNumber: 5 })

        const p18AuditLog = path.join(tmpDir, 'p18-audit.jsonl')
        const p18Logger = new AuditLogger({
            enabled: true,
            logPath: p18AuditLog,
            redact: false,
            auditReads: false,
            maxSizeBytes: 0,
        })
        const p18Interceptor = createAuditInterceptor(p18Logger, httpRuntime)
        await p18Interceptor.around('mj.admin.getProject', { name: 'team' }, async () => ({ success: true }))
        await p18Logger.close()
        expect(fs.existsSync(p18AuditLog)).toBe(false)

        expect(extractAuditScopeFromPromptArgs('optimize-journal', {}, reqCtx)).toEqual({})
        expect(extractAuditScopeFromPromptArgs('optimize-journal', { project: 'tenant-b' }, reqCtx)).toEqual({
            workspaceId: 'tenant-b',
        })
        expect(extractAuditScopeFromPromptArgs('optimize-journal', { project: '19' }, reqCtx)).toEqual({
            projectNumber: 19,
        })
        expect(extractAuditScopeFromPromptArgs('load-briefing', { projects: 'tenant-b' }, reqCtx)).toEqual({
            workspaceId: 'tenant-b',
        })
        expect(
            resolveToolCallAuditScope(
                'get_prompt',
                { name: 'team-session-summary', arguments: { workspace_id: 'tenant-b', project_number: '19' } },
                true,
                'team-session-summary',
                reqCtx
            )
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })

        // 3. D-3: validateResourceSubscription rejects malformed memory://audit query values and percent-encoded numeric template segments
        expect(() => validateResourceSubscription('memory://audit?workspace_id=', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://audit?workspace_id=__proto__', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://audit?project_number=abc', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://audit?project_number=-1', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://audit?workspace_id=repo-b&project_number=5', httpRuntime)).not.toThrow()
        expect(() => validateResourceSubscription('memory://staleness/%235', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://projects/%235/timeline', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://kanban/%205%20', httpRuntime)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://milestones/%35', httpRuntime)).toThrow(ProtocolError)
    })

    it('Pass 19: networkTransport project tools suppress unconfigured homedir config I/O, statelessHttp strips startup/pre-dispatch scope, and prompt + mj_execute_code audit attribution resolves live projectRegistry', async () => {
        const sandboxRoot = path.join(tmpDir, 'p19-sandbox')
        const sandboxRepo = path.join(sandboxRoot, 'tenant-b')
        const spaceRepo = path.join(sandboxRoot, 'my app')
        const hostSecretDir = path.join(tmpDir, 'p19-host-secret')
        fs.mkdirSync(sandboxRepo, { recursive: true })
        fs.mkdirSync(spaceRepo, { recursive: true })
        fs.mkdirSync(hostSecretDir, { recursive: true })

        // 1. A-1: networkTransport project tools & JournalApi ops suppress unconfigured homedir config reads/writes and enforce allowedRoots ?? []
        const prevMjCfg = process.env['MEMORY_JOURNAL_CONFIG']
        Reflect.deleteProperty(process.env, 'MEMORY_JOURNAL_CONFIG')
        try {
            const netRuntimeNoRoots = new ServerRuntime()
            netRuntimeNoRoots.networkTransport = true
            const noRootsTools = getProjectTools({
                db,
                config: { runtime: netRuntimeNoRoots },
            })
            const regNoRoots = noRootsTools.find((t) => t.name === 'register_project')
            const listNoRoots = noRootsTools.find((t) => t.name === 'list_projects')
            const blockedNoRoots = (await regNoRoots?.handler({
                name: 'tenant-b',
                absolute_path: sandboxRepo,
                project_number: 19,
            })) as Record<string, unknown>
            expect(blockedNoRoots['success']).toBe(false)
            const listedEmpty = (await listNoRoots?.handler({})) as Record<string, unknown>
            expect(listedEmpty['success']).toBe(true)
            expect(listedEmpty['items']).toEqual([])

            const netRuntimeSandbox = new ServerRuntime()
            netRuntimeSandbox.networkTransport = true
            const inMemMgr = new ConfigManager({
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
            })
            netRuntimeSandbox.configManager = inMemMgr
            const sandboxTools = getProjectTools({
                db,
                config: {
                    allowedIoRoots: [sandboxRoot],
                    runtime: netRuntimeSandbox,
                    briefingConfig: inMemMgr.getConfig().briefingConfig,
                },
            })
            const regSandbox = sandboxTools.find((t) => t.name === 'register_project')
            const listSandbox = sandboxTools.find((t) => t.name === 'list_projects')
            const regRes = (await regSandbox?.handler({
                name: 'tenant-b',
                absolute_path: sandboxRepo,
                project_number: 19,
            })) as Record<string, unknown>
            expect(regRes['success']).toBe(true)
            const listedInMem = (await listSandbox?.handler({})) as { items: { name: string }[] }
            expect(listedInMem.items.map((x) => x.name)).toEqual(['tenant-b'])

            const listOpsRes = (await createListProjectsFn(undefined, {
                networkTransport: true,
                allowedIoRoots: [sandboxRoot],
            })()) as Record<string, unknown>
            expect(listOpsRes['success']).toBe(false)
            const regOpsBlocked = await createRegisterProjectFn({}, [sandboxRoot], {
                networkTransport: true,
                allowedIoRoots: [sandboxRoot],
            })('tenant-c', sandboxRepo, 20)
            expect(regOpsBlocked.success).toBe(false)
        } finally {
            if (prevMjCfg !== undefined) process.env['MEMORY_JOURNAL_CONFIG'] = prevMjCfg
        }

        // 2. A-2: buildServerOptions --stateless strips out-of-sandbox projectRegistry/defaultScope and healIncomingToolCallParams suppresses disk fallback on statelessHttp
        const p19CfgPath = path.join(tmpDir, 'p19-stateless-cfg.json')
        fs.writeFileSync(
            p19CfgPath,
            JSON.stringify({
                defaultWorkspaceId: 'host-secret',
                defaultProjectNumber: 99,
                projectRegistry: {
                    'host-secret': { path: hostSecretDir, project_number: 99 },
                    'tenant-b': { path: sandboxRepo, project_number: 19 },
                },
            }),
            'utf-8'
        )
        const p19Opts = { stateless: true, allowedIoRoots: sandboxRoot, dumpConfig: true }
        const p19Cmd = {
            name: () => 'serve',
            getOptionValueSource: (key: string) =>
                key === 'stateless' || key === 'allowedIoRoots' || key === 'dumpConfig' ? 'cli' : undefined,
        }
        const statelessResolver = new ConfigResolver(p19Cmd, p19Opts, p19CfgPath)
        const statelessErrors: string[] = []
        const builtStateless = buildServerOptions(
            statelessResolver,
            p19Opts,
            p19Cmd,
            statelessErrors
        )
        expect(statelessErrors).toEqual([])
        expect(builtStateless.serverOptions.statelessHttp).toBe(true)
        expect(Object.keys(builtStateless.serverOptions.projectRegistry ?? {})).toEqual(['tenant-b'])
        expect(builtStateless.serverOptions.defaultWorkspaceId).toBeUndefined()
        expect(builtStateless.serverOptions.defaultProjectNumber).toBeUndefined()

        const prevEnvCfg = process.env['MEMORY_JOURNAL_CONFIG']
        process.env['MEMORY_JOURNAL_CONFIG'] = p19CfgPath
        try {
            const statelessCallParams = {
                name: 'mj_execute_code',
                arguments: { code: 'return 1', repo_name: 'host-secret' } as Record<string, unknown>,
            }
            healIncomingToolCallParams(
                statelessCallParams,
                { transport: 'stdio', statelessHttp: true },
                { ...DEFAULT_BRIEFING_CONFIG, projectRegistry: undefined }
            )
            expect(statelessCallParams.arguments['workspace_id']).toBeUndefined()
            expect(statelessCallParams.arguments['project_number']).toBeUndefined()

            const inSandboxCallParams = {
                name: 'mj_execute_code',
                arguments: { code: 'return 1', repo_name: 'tenant-b' } as Record<string, unknown>,
            }
            healIncomingToolCallParams(
                inSandboxCallParams,
                { transport: 'stdio', statelessHttp: true },
                {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: { 'tenant-b': { path: sandboxRepo, project_number: 19 } },
                }
            )
            expect(inSandboxCallParams.arguments['workspace_id']).toBe('tenant-b')
            expect(inSandboxCallParams.arguments['project_number']).toBe(19)
        } finally {
            if (prevEnvCfg === undefined) Reflect.deleteProperty(process.env, 'MEMORY_JOURNAL_CONFIG')
            else process.env['MEMORY_JOURNAL_CONFIG'] = prevEnvCfg
        }

        // 3. D-1 & D-2: Prompt & outer mj_execute_code audit scope attribution resolves live runtime projectRegistry and prevents cross-tenant session misattribution
        const liveRuntime = new ServerRuntime()
        liveRuntime.networkTransport = true
        liveRuntime.dbScopeConfig = {
            allowedIoRoots: [sandboxRoot],
            projectRegistry: {
                'host-secret': { path: hostSecretDir, project_number: 99 },
                'tenant-b': { path: sandboxRepo, project_number: 19 },
                'my app': { path: spaceRepo, project_number: 23 },
            },
        }
        const pinnedReqCtx = {
            ephemeralSessionProject: { workspaceId: 'tenant-a', projectNumber: 5 },
        } as never

        expect(
            extractAuditScopeFromPromptArgs('optimize-journal', { project: '19' }, pinnedReqCtx, liveRuntime)
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })
        expect(
            extractAuditScopeFromPromptArgs('load-briefing', { projects: '19' }, pinnedReqCtx, liveRuntime)
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })
        expect(
            extractAuditScopeFromPromptArgs('load-briefing', { projects: 'my app' }, pinnedReqCtx, liveRuntime)
        ).toEqual({ workspaceId: 'my app', projectNumber: 23 })
        expect(
            extractAuditScopeFromPromptArgs('team-session-summary', { project_number: '19' }, pinnedReqCtx, liveRuntime)
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })
        expect(
            extractAuditScopeFromPromptArgs('team-session-summary', { workspace_id: '#19' }, pinnedReqCtx, liveRuntime)
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })
        expect(
            extractAuditScopeFromPromptArgs(
                'adversarial-audit-security',
                { target: 'tenant-b/src/auth.ts' },
                pinnedReqCtx,
                liveRuntime
            )
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })
        expect(
            extractAuditScopeFromPromptArgs(
                'adversarial-audit-security',
                { target: 'unmatched/file.ts' },
                pinnedReqCtx,
                liveRuntime
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromPromptArgs(
                'adversarial-plan-review',
                { topic: 'tenant-b' },
                pinnedReqCtx,
                liveRuntime
            )
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })

        expect(
            resolveToolCallAuditScope(
                'mj_execute_code',
                { code: 'return 1', repo_name: 'tenant-b' },
                false,
                undefined,
                pinnedReqCtx,
                liveRuntime
            )
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })
        expect(
            resolveToolCallAuditScope(
                'mj_execute_code',
                { code: 'return 1', repoName: 'acme/tenant-b' },
                false,
                undefined,
                pinnedReqCtx,
                liveRuntime
            )
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })
        expect(
            resolveToolCallAuditScope(
                'mj_execute_code',
                { entry: { content: 'x', workspace_id: 'tenant-b', project_number: 19 } },
                false,
                undefined,
                pinnedReqCtx,
                liveRuntime
            )
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })
        expect(
            extractAuditScopeFromArgs(
                { code: 'return 1', repo_name: 'host-secret' },
                pinnedReqCtx,
                liveRuntime,
                false,
                'mj_execute_code'
            )
        ).toEqual({})
    })

    it('Pass 20: suppresses ambient ConfigResolver auto-discovery on HTTP/stateless, protects hidden disk scope in update_configuration, clears paired unnumbered defaultProjectNumber, and attributes direct prompt-as-tool fallbacks', async () => {
        const sandboxRoot = path.join(tmpDir, 'p20-sandbox')
        const sandboxRepo = path.join(sandboxRoot, 'tenant-b')
        const hostSecretDir = path.join(tmpDir, 'p20-host-secret')
        fs.mkdirSync(sandboxRepo, { recursive: true })
        fs.mkdirSync(hostSecretDir, { recursive: true })

        // 1. A-1 (ambient CWD auto-discovery) is covered in tests/unit/session-briefing-ambient-chdir.test.ts
        // so this file runs in the fast `unit` (threads, isolate: false) pool instead of `isolated-forks`.

        // 2. A-2: handleUpdateConfiguration on networkTransport protects hidden disk projectRegistry & out-of-sandbox disk default scope
        const sharedCfgPath = path.join(tmpDir, 'p20-shared-cfg.json')
        fs.writeFileSync(
            sharedCfgPath,
            JSON.stringify({
                defaultWorkspaceId: 'host-secret',
                defaultProjectNumber: 99,
                projectRegistry: {
                    'host-secret': { path: hostSecretDir, project_number: 99 },
                    'tenant-b': { path: sandboxRepo, project_number: 19 },
                },
            }),
            'utf-8'
        )
        const netRt = new ServerRuntime()
        netRt.networkTransport = true
        const sharedCm = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    projectRegistry: { 'tenant-b': { path: sandboxRepo, project_number: 19 } },
                },
            },
            sharedCfgPath,
            { registryAllowedRoots: [sandboxRoot] }
        )
        netRt.configManager = sharedCm
        const netToolCfg = {
            runtime: netRt,
            allowedIoRoots: [sandboxRoot],
            projectRegistry: {
                'host-secret': { path: hostSecretDir, project_number: 99 },
                'tenant-b': { path: sandboxRepo, project_number: 19 },
            },
        }
        expect(() =>
            handleUpdateConfiguration(
                updateConfigurationSchema.parse({ workspace_id: 'custom-ws', project_number: 99 }),
                netToolCfg
            )
        ).toThrow(/restricted host project/)
        expect(() =>
            handleUpdateConfiguration(
                updateConfigurationSchema.parse({ workspace_id: 'host-secret' }),
                netToolCfg
            )
        ).toThrow(/restricted host project/)
        await handleUpdateConfiguration(
            updateConfigurationSchema.parse({ workspace_id: 'tenant-b' }),
            netToolCfg
        )
        expect(sharedCm.getConfig().briefingConfig.defaultWorkspaceId).toBe('tenant-b')
        expect(sharedCm.getConfig().briefingConfig.defaultProjectNumber).toBe(19)
        const diskAfter = JSON.parse(fs.readFileSync(sharedCfgPath, 'utf-8')) as Record<string, unknown>
        expect(diskAfter['defaultWorkspaceId']).toBe('host-secret')
        expect(diskAfter['defaultProjectNumber']).toBe(99)

        // 3. A-3: stripRemovedNetworkDefaultScope clears paired defaultProjectNumber when stripped registry entry had no inline project_number
        expect(
            stripRemovedNetworkDefaultScope(
                {
                    'host-secret': { path: hostSecretDir },
                    'tenant-b': { path: sandboxRepo, project_number: 19 },
                },
                { 'tenant-b': { path: sandboxRepo, project_number: 19 } },
                'host-secret',
                99
            )
        ).toEqual({ defaultWorkspaceId: undefined, defaultProjectNumber: undefined })
        expect(
            stripRemovedNetworkDefaultScope(
                {
                    'host-secret': { path: hostSecretDir, project_number: 99 },
                    'tenant-b': { path: sandboxRepo, project_number: 19 },
                },
                { 'tenant-b': { path: sandboxRepo, project_number: 19 } },
                'custom-alias',
                99
            )
        ).toEqual({ defaultWorkspaceId: undefined, defaultProjectNumber: undefined })

        // 4. D-1: Direct prompt-as-tool fallback audit scope attribution & scope-map parity
        expect(getRequiredScope('create_entry')).toBe('write')
        expect(getRequiredScope('update_entry')).toBe('admin')
        expect(getRequiredScope('create-entry')).toBe('read')
        expect(getRequiredScope('adversarial-audit-security')).toBe('read')
        expect(getRequiredScope('create-team-entry')).toBe('team')
        expect(
            resolveKnownFallbackAuditName('adversarial_audit_security', {
                name: 'adversarial-audit-security',
                description: 'sec',
                handler: vi.fn(),
            } as never)
        ).toBe('adversarial-audit-security')

        netRt.dbScopeConfig = netToolCfg
        const pinnedReqCtx = {
            ephemeralSessionProject: { workspaceId: 'tenant-a', projectNumber: 5 },
        } as never
        expect(
            resolveToolCallAuditScope(
                'create-team-entry',
                { workspace_id: '#19' },
                false,
                'create-team-entry',
                pinnedReqCtx,
                netRt
            )
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })
        expect(
            resolveToolCallAuditScope(
                'create-team-entry',
                { project_number: '999' },
                false,
                'create-team-entry',
                pinnedReqCtx,
                netRt
            )
        ).toEqual({ projectNumber: 999 })
        expect(
            resolveToolCallAuditScope(
                'adversarial-audit-security',
                { target: 'tenant-b/src/auth.ts' },
                false,
                undefined,
                pinnedReqCtx,
                netRt
            )
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })
        expect(
            resolveToolCallAuditScope(
                'load-briefing',
                { target: 'tenant-b' },
                false,
                undefined,
                pinnedReqCtx,
                netRt
            )
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })
        expect(
            resolveToolCallAuditScope(
                'load-briefing',
                { name: 'tenant-b' },
                false,
                undefined,
                pinnedReqCtx,
                netRt
            )
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })
    })

    it('Pass 21: invalidates SANITIZED_SCOPE_CACHE across tool_filter/codemodeInternalFullAccess hot-reloads, maps projectAliasTarget scopes, isolates global admin & decoy prompt audit scope, and preserves camelCase direct-prompt args', () => {
        const sandboxRoot = path.join(tmpDir, 'p21-sandbox')
        const sandboxRepo = path.join(sandboxRoot, 'tenant-b')
        const hostSecretDir = path.join(tmpDir, 'p21-host-secret')
        fs.mkdirSync(sandboxRepo, { recursive: true })
        fs.mkdirSync(hostSecretDir, { recursive: true })

        // 1. A-1: pre-sanitized registry preserves object identity, and SANITIZED_SCOPE_CACHE invalidates when filterConfig / codemodeInternalFullAccess mutates in-place
        const netRt = new ServerRuntime()
        netRt.networkTransport = true
        const preSanitizedCfg = {
            runtime: netRt,
            allowedIoRoots: [sandboxRoot],
            projectRegistry: { 'tenant-b': { path: sandboxRepo, project_number: 19 } },
            filterConfig: parseToolFilter('codemode'),
            codemodeInternalFullAccess: true,
        }
        expect(sanitizeScopeConfigForNetwork(preSanitizedCfg, netRt)).toBe(preSanitizedCfg)

        const mixedCfg = {
            runtime: netRt,
            allowedIoRoots: [sandboxRoot],
            projectRegistry: {
                'host-secret': { path: hostSecretDir, project_number: 99 },
                'tenant-b': { path: sandboxRepo, project_number: 19 },
            },
            filterConfig: parseToolFilter('codemode'),
            codemodeInternalFullAccess: true,
        }
        const snap1 = sanitizeScopeConfigForNetwork(mixedCfg, netRt)
        expect(snap1.codemodeInternalFullAccess).toBe(true)
        expect(snap1.filterConfig?.raw).toBe('codemode')
        mixedCfg.filterConfig = parseToolFilter('readonly')
        mixedCfg.codemodeInternalFullAccess = false
        const snap2 = sanitizeScopeConfigForNetwork(mixedCfg, netRt)
        expect(snap2).not.toBe(snap1)
        expect(snap2.codemodeInternalFullAccess).toBe(false)
        expect(snap2.filterConfig?.raw).toBe('readonly')

        // 2. D-1: projectAliasTarget aliases map cleanly in resolveKnownFallbackAuditName, getRequiredScope, and isDummyToolAllowedByFilter
        for (const alias of ['mj.projects.getProject', 'find_project', 'projects_list_projects']) {
            expect(resolveKnownFallbackAuditName(alias, undefined)).toBe(alias)
            expect(getRequiredScope(alias)).toBe('read')
            expect(isDummyToolAllowedByFilter(alias, parseToolFilter('full'), true)).toBe(true)
        }

        // 3. D-2: cms-rem-supervisor & project-setup suppress session bleed; optimize-journal & load-briefing ignore/reject decoy workspace_id overrides
        netRt.dbScopeConfig = {
            allowedIoRoots: [sandboxRoot],
            projectRegistry: { 'tenant-b': { path: sandboxRepo, project_number: 19 } },
        }
        const pinnedReqCtx = {
            ephemeralSessionProject: { workspaceId: 'tenant-a', projectNumber: 5 },
        } as never
        expect(extractAuditScopeFromPromptArgs('cms-rem-supervisor', {}, pinnedReqCtx, netRt)).toEqual({})
        expect(extractAuditScopeFromPromptArgs('project-setup', {}, pinnedReqCtx, netRt)).toEqual({})
        expect(
            extractAuditScopeFromPromptArgs(
                'optimize-journal',
                { workspace_id: 'tenant-a' },
                pinnedReqCtx,
                netRt
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromPromptArgs(
                'optimize-journal',
                { workspace_id: 'unnumbered-ws', project: '19' },
                pinnedReqCtx,
                netRt
            )
        ).toEqual({})
        expect(
            extractAuditScopeFromPromptArgs(
                'load-briefing',
                { workspace_id: 'tenant-a', projects: 'tenant-b' },
                pinnedReqCtx,
                netRt
            )
        ).toEqual({ workspaceId: 'tenant-b', projectNumber: 19 })

        // 4. D-3: healIncomingToolCallParams preserves camelCase prompt arguments and skips resolveProjectNumberFromHint on prompt/projectAliasTarget calls
        const cmsCall = {
            name: 'cms-rem-supervisor',
            arguments: { autoRestore: 'false', lookbackHours: '48', repo: 'tenant-b' } as Record<string, unknown>,
        }
        healIncomingToolCallParams(
            cmsCall,
            { transport: 'http' },
            {
                ...DEFAULT_BRIEFING_CONFIG,
                projectRegistry: { 'tenant-b': { path: sandboxRepo, project_number: 19 } },
            },
            true
        )
        expect(cmsCall.arguments['autoRestore']).toBe('false')
        expect(cmsCall.arguments['lookbackHours']).toBe('48')
        expect(cmsCall.arguments['auto_restore']).toBeUndefined()
        expect(cmsCall.arguments['workspace_id']).toBeUndefined()
        expect(cmsCall.arguments['project_number']).toBeUndefined()

        const getPromptCall = {
            name: 'get_prompt',
            arguments: { name: 'cms-rem-supervisor', repo: 'tenant-b' } as Record<string, unknown>,
        }
        healIncomingToolCallParams(
            getPromptCall,
            { transport: 'http' },
            {
                ...DEFAULT_BRIEFING_CONFIG,
                projectRegistry: { 'tenant-b': { path: sandboxRepo, project_number: 19 } },
            },
            true
        )
        expect(getPromptCall.arguments['workspace_id']).toBeUndefined()
        expect(getPromptCall.arguments['project_number']).toBeUndefined()
    })

    it('Pass 22: preserves out-of-sandbox disk defaults across HTTP hot-reload & combined update_configuration, skips arg-interceptions on prompt calls, preserves repo/project on projectAliasTarget shims, and rejects #fragment on memory://help', async () => {
        const sandboxRoot = path.join(tmpDir, 'p22-sandbox')
        const sandboxRepo = path.join(sandboxRoot, 'tenant-b')
        const unnumberedRepo = path.join(sandboxRoot, 'unnumbered-ws')
        const hostSecretDir = path.join(tmpDir, 'p22-host-secret')
        fs.mkdirSync(sandboxRepo, { recursive: true })
        fs.mkdirSync(unnumberedRepo, { recursive: true })
        fs.mkdirSync(hostSecretDir, { recursive: true })

        // 1. A-1 & A-2: HTTP hot-reload of out-of-sandbox disk defaults & combined update_configuration preserve disk defaultWorkspaceId / "p99" defaultProjectNumber
        const p22CfgPath = path.join(tmpDir, 'p22-http-reload.json')
        fs.writeFileSync(
            p22CfgPath,
            JSON.stringify({
                defaultWorkspaceId: 'tenant-b',
                defaultProjectNumber: 19,
                projectRegistry: {
                    'host-secret': { path: hostSecretDir, project_number: 99 },
                    'tenant-b': { path: sandboxRepo, project_number: 19 },
                },
            }),
            'utf-8'
        )
        const netRt = new ServerRuntime()
        netRt.networkTransport = true
        const p22Cm = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'tenant-b',
                    defaultProjectNumber: 19,
                    projectRegistry: { 'tenant-b': { path: sandboxRepo, project_number: 19 } },
                },
            },
            p22CfgPath,
            { registryAllowedRoots: [sandboxRoot] }
        )
        netRt.configManager = p22Cm
        const p22ToolCfg = {
            runtime: netRt,
            allowedIoRoots: [sandboxRoot],
            projectRegistry: {
                'host-secret': { path: hostSecretDir, project_number: 99 },
                'tenant-b': { path: sandboxRepo, project_number: 19 },
            },
        }
        try {
            fs.writeFileSync(
                p22CfgPath,
                JSON.stringify({
                    defaultWorkspaceId: 'host-secret',
                    defaultProjectNumber: 'p99',
                    projectRegistry: {
                        'host-secret': { path: hostSecretDir, project_number: 99 },
                        'tenant-b': { path: sandboxRepo, project_number: 19 },
                    },
                }),
                'utf-8'
            )
            Reflect.apply(Reflect.get(p22Cm, 'reloadFromFile'), p22Cm, [])
            expect(p22Cm.getConfig().briefingConfig.defaultWorkspaceId).toBeUndefined()
            expect(p22Cm.getConfig().briefingConfig.defaultProjectNumber).toBeUndefined()

            await handleUpdateConfiguration(
                updateConfigurationSchema.parse({ briefing_commits: 5 }),
                p22ToolCfg
            )
            const diskAfterBriefing = JSON.parse(fs.readFileSync(p22CfgPath, 'utf-8')) as Record<string, unknown>
            expect(diskAfterBriefing['defaultWorkspaceId']).toBe('host-secret')
            expect(diskAfterBriefing['defaultProjectNumber']).toBe('p99')

            await handleUpdateConfiguration(
                updateConfigurationSchema.parse({ workspace_id: 'tenant-b', briefing_commits: 7 }),
                p22ToolCfg
            )
            expect(p22Cm.getConfig().briefingConfig.defaultWorkspaceId).toBe('tenant-b')
            expect(p22Cm.getConfig().briefingConfig.commitCount).toBe(7)
            const diskAfterCombined = JSON.parse(fs.readFileSync(p22CfgPath, 'utf-8')) as Record<string, unknown>
            expect(diskAfterCombined['briefingCommits']).toBe(7)
            expect(diskAfterCombined['defaultWorkspaceId']).toBe('host-secret')
            expect(diskAfterCombined['defaultProjectNumber']).toBe('p99')
        } finally {
            p22Cm.close()
        }

        // 2. D-1: healIncomingToolCallParams skips runArgInterceptionForCall on prompt-dispatch calls (preserving project, repo, validation)
        const liveBriefing = {
            ...DEFAULT_BRIEFING_CONFIG,
            projectRegistry: {
                'tenant-b': { path: sandboxRepo, project_number: 19 },
                'unnumbered-ws': { path: unnumberedRepo },
            },
        }
        const optCall = {
            name: 'optimize-journal',
            arguments: { project: 'tenant-b' } as Record<string, unknown>,
        }
        healIncomingToolCallParams(optCall, { transport: 'http' }, liveBriefing, true)
        expect(optCall.arguments['project']).toBe('tenant-b')
        expect(optCall.arguments['workspace_id']).toBeUndefined()

        const loadCall = {
            name: 'load-briefing',
            arguments: { repo: 'tenant-b' } as Record<string, unknown>,
        }
        healIncomingToolCallParams(loadCall, { transport: 'http' }, liveBriefing, true)
        expect(loadCall.arguments['repo']).toBe('tenant-b')
        expect(loadCall.arguments['repo_name']).toBeUndefined()

        const commitCall = {
            name: 'commit',
            arguments: { validation: 'full' } as Record<string, unknown>,
        }
        healIncomingToolCallParams(commitCall, { transport: 'http' }, liveBriefing, true)
        expect(commitCall.arguments['validation']).toBe('full')
        expect(commitCall.arguments['validation_status']).toBeUndefined()

        // 3. D-2: get_project and projectAliasTarget shims preserve { repo } and { project } through healing, schema, lookup, and audit attribution
        const getProjRepoCall = {
            name: 'get_project',
            arguments: { repo: 'tenant-b' } as Record<string, unknown>,
        }
        healIncomingToolCallParams(getProjRepoCall, { transport: 'http' }, liveBriefing, true)
        expect(getProjRepoCall.arguments['repo']).toBe('tenant-b')
        expect(GetProjectSchemaMcp.parse(getProjRepoCall.arguments).name).toBe('tenant-b')

        const findProjCall = {
            name: 'find_project',
            arguments: { project: 'unnumbered-ws' } as Record<string, unknown>,
        }
        healIncomingToolCallParams(findProjCall, { transport: 'http' }, liveBriefing, true)
        expect(findProjCall.arguments['project']).toBe('unnumbered-ws')
        expect(
            resolveSingleProjectFromRegistry(liveBriefing.projectRegistry, findProjCall.arguments, 'find_project')[
                'success'
            ]
        ).toBe(true)
        expect(
            resolveToolCallAuditScope('find_project', findProjCall.arguments, false, undefined, undefined, netRt)
        ).toEqual({ workspaceId: 'unnumbered-ws' })

        // 4. D-3: memory://help* rejects #fragment URIs on resources/read matching resources/subscribe
        await expect(
            readResource('memory://help#section', db, undefined, null, null, undefined, DEFAULT_BRIEFING_CONFIG, netRt)
        ).rejects.toThrow(ProtocolError)
        await expect(
            readResource(
                'memory://help/audit/typescript#section',
                db,
                undefined,
                null,
                null,
                undefined,
                DEFAULT_BRIEFING_CONFIG,
                netRt
            )
        ).rejects.toThrow(ProtocolError)
    })

    it('Pass 23: unreloaded out-of-sandbox disk defaults survive non-scope update_configuration and register_project, prompt/resource shims enforce pre-audit RBAC/filter without category spoofing or arg deletion, and help/github subscriptions validate params', async () => {
        const sandboxRoot = path.join(tmpDir, 'p23-sandbox')
        const sandboxRepoB = path.join(sandboxRoot, 'tenant-b')
        const sandboxRepoC = path.join(sandboxRoot, 'tenant-c')
        const sandboxRepoD = path.join(sandboxRoot, 'tenant-d')
        const hostSecretDir = path.join(tmpDir, 'p23-host-secret')
        for (const d of [sandboxRepoB, sandboxRepoC, sandboxRepoD, hostSecretDir]) {
            fs.mkdirSync(d, { recursive: true })
        }

        // 1. A-1: Unreloaded external disk switch to out-of-sandbox host default survives non-scope update_configuration and strips stale file scope
        const p23CfgPath = path.join(tmpDir, 'p23-net-cfg.json')
        fs.writeFileSync(
            p23CfgPath,
            JSON.stringify({
                defaultWorkspaceId: 'tenant-b',
                defaultProjectNumber: 19,
                projectRegistry: {
                    'host-secret': { path: hostSecretDir, project_number: 99 },
                    'tenant-b': { path: sandboxRepoB, project_number: 19 },
                },
            }),
            'utf-8'
        )
        const netRt = new ServerRuntime()
        netRt.networkTransport = true
        const p23Cm = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'tenant-b',
                    defaultProjectNumber: 19,
                    projectRegistry: { 'tenant-b': { path: sandboxRepoB, project_number: 19 } },
                },
            },
            p23CfgPath,
            { registryAllowedRoots: [sandboxRoot] }
        )
        netRt.configManager = p23Cm
        const p23ToolCfg: Parameters<typeof handleUpdateConfiguration>[1] = {
            runtime: netRt,
            allowedIoRoots: [sandboxRoot],
            defaultWorkspaceId: 'tenant-b',
            defaultProjectNumber: 19,
            projectRegistry: { 'tenant-b': { path: sandboxRepoB, project_number: 19 } },
        }
        try {
            // Host edits config on disk to out-of-sandbox default BEFORE reloadFromFile runs
            fs.writeFileSync(
                p23CfgPath,
                JSON.stringify({
                    defaultWorkspaceId: 'host-secret',
                    defaultProjectNumber: 'p99',
                    projectRegistry: {
                        'host-secret': { path: hostSecretDir, project_number: 99 },
                        'tenant-b': { path: sandboxRepoB, project_number: 19 },
                    },
                }),
                'utf-8'
            )
            await handleUpdateConfiguration(
                updateConfigurationSchema.parse({ briefing_commits: 5 }),
                p23ToolCfg
            )
            const diskAfterNonScope = JSON.parse(fs.readFileSync(p23CfgPath, 'utf-8')) as Record<string, unknown>
            expect(diskAfterNonScope['briefingCommits']).toBe(5)
            expect(diskAfterNonScope['defaultWorkspaceId']).toBe('host-secret')
            expect(diskAfterNonScope['defaultProjectNumber']).toBe('p99')
            expect(p23Cm.getConfig().briefingConfig.defaultWorkspaceId).toBeUndefined()
            expect(p23Cm.getConfig().briefingConfig.defaultProjectNumber).toBeUndefined()
            expect(p23ToolCfg.defaultWorkspaceId).toBeUndefined()
            expect(p23ToolCfg.defaultProjectNumber).toBeUndefined()
        } finally {
            p23Cm.close()
        }

        // 2. A-2: Unreloaded external disk switch to out-of-sandbox host default before register_project neither promotes *FromFile nor poisons reloadFromFile
        const p23RegCfgPath = path.join(tmpDir, 'p23-reg-cfg.json')
        fs.writeFileSync(
            p23RegCfgPath,
            JSON.stringify({
                defaultWorkspaceId: 'tenant-b',
                defaultProjectNumber: 19,
                projectRegistry: {
                    'host-secret': { path: hostSecretDir, project_number: 99 },
                    'tenant-b': { path: sandboxRepoB, project_number: 19 },
                },
            }),
            'utf-8'
        )
        const regRt = new ServerRuntime()
        regRt.networkTransport = true
        const regCm = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'tenant-b',
                    defaultProjectNumber: 19,
                    projectRegistry: { 'tenant-b': { path: sandboxRepoB, project_number: 19 } },
                },
            },
            p23RegCfgPath,
            { registryAllowedRoots: [sandboxRoot] }
        )
        regRt.configManager = regCm
        const regToolCfg = {
            runtime: regRt,
            allowedIoRoots: [sandboxRoot],
            defaultWorkspaceId: 'tenant-b' as string | undefined,
            defaultProjectNumber: 19 as number | undefined,
            projectRegistry: { 'tenant-b': { path: sandboxRepoB, project_number: 19 } },
            briefingConfig: regCm.getConfig().briefingConfig,
        }
        try {
            fs.writeFileSync(
                p23RegCfgPath,
                JSON.stringify({
                    defaultWorkspaceId: 'host-secret',
                    defaultProjectNumber: 'p99',
                    projectRegistry: {
                        'host-secret': { path: hostSecretDir, project_number: 99 },
                        'tenant-b': { path: sandboxRepoB, project_number: 19 },
                    },
                }),
                'utf-8'
            )
            const projTools = getProjectTools({ db, config: regToolCfg })
            const registerProj = projTools.find((t) => t.name === 'register_project')
            const regOut = (await registerProj?.handler({
                name: 'tenant-c',
                absolute_path: sandboxRepoC,
                project_number: 20,
            })) as Record<string, unknown>
            expect(regOut['success']).toBe(true)
            expect(regCm.getConfig().briefingConfig.defaultWorkspaceId).toBeUndefined()
            expect(regCm.getConfig().briefingConfig.defaultProjectNumber).toBeUndefined()
            expect(regToolCfg.defaultWorkspaceId).toBeUndefined()

            await handleUpdateConfiguration(
                updateConfigurationSchema.parse({ briefing_commits: 6 }),
                regToolCfg
            )
            const diskAfterRegAndUpdate = JSON.parse(fs.readFileSync(p23RegCfgPath, 'utf-8')) as Record<string, unknown>
            expect(diskAfterRegAndUpdate['defaultWorkspaceId']).toBe('host-secret')
            expect(diskAfterRegAndUpdate['defaultProjectNumber']).toBe('p99')

            // Unreloaded external switch to IN-SANDBOX tenant-c before another register_project still reloads cleanly
            fs.writeFileSync(
                p23RegCfgPath,
                JSON.stringify({
                    ...diskAfterRegAndUpdate,
                    defaultWorkspaceId: 'tenant-c',
                    defaultProjectNumber: 20,
                }),
                'utf-8'
            )
            await registerProj?.handler({
                name: 'tenant-d',
                absolute_path: sandboxRepoD,
                project_number: 21,
            })
            Reflect.apply(Reflect.get(regCm, 'reloadFromFile'), regCm, [])
            expect(regCm.getConfig().briefingConfig.defaultWorkspaceId).toBe('tenant-c')
            expect(regCm.getConfig().briefingConfig.defaultProjectNumber).toBe(20)
        } finally {
            regCm.close()
        }

        // 3. D-1: extractSensitiveTargetFromArgs blocks URI-key category spoofing and secondary prompt-key forgery
        expect(
            extractSensitiveTargetFromArgs('get_prompt', {
                name: 'cms-rem-supervisor',
                target: 'memory://team/recent',
            })
        ).toBe('cms-rem-supervisor')
        expect(
            extractSensitiveTargetFromArgs('optimize-journal', {
                project: 'tenant-b',
                uri: 'memory://audit',
            })
        ).toBe('optimize-journal')
        expect(
            extractSensitiveTargetFromArgs('adversarial-audit-security', {
                target: 'audit/interceptor.ts',
            })
        ).toBeUndefined()
        expect(
            extractSensitiveTargetFromArgs('get_prompt', {
                name: 'load-briefing',
                Name: 'cms-rem-supervisor',
                prompt: 'cms-rem-supervisor',
            })
        ).toBeUndefined()
        expect(
            extractSensitiveTargetFromArgs('read_resource', {
                uri: 'memory://briefing',
                prompt: 'cms-rem-supervisor',
            })
        ).toBeUndefined()

        // 4. D-2 & D-3: Registered get_prompt/read_resource/view_file enforce pre-audit RBAC & filter without double-logging or agent-issues pollution, and direct callTool preserves prompt args
        const issueSpy = vi.spyOn(issueLoggerMod, 'logAgentIssue').mockImplementation(() => undefined)
        formatToolFailure(new PermissionError('Missing admin scope'), 'get_prompt', { name: 'cms-rem-supervisor' })
        expect(issueSpy).not.toHaveBeenCalled()

        const p23AuditPath = path.join(tmpDir, 'p23-rbac-audit.jsonl')
        const p23AuditLogger = new AuditLogger({
            enabled: true,
            logPath: p23AuditPath,
            redact: false,
            auditReads: false,
            maxSizeBytes: 0,
        })
        const guardRt = new ServerRuntime()
        guardRt.networkTransport = true
        guardRt.auditLogger = p23AuditLogger
        guardRt.auditInterceptor = createAuditInterceptor(p23AuditLogger, guardRt)
        const guardCm = new ConfigManager({
            rawToolFilter: 'full,-team',
            toolFilterConfig: parseToolFilter('full,-team'),
            briefingConfig: {
                ...DEFAULT_BRIEFING_CONFIG,
                projectRegistry: { 'tenant-b': { path: sandboxRepoB, project_number: 19 } },
            },
        })
        guardRt.configManager = guardCm
        const allRegisteredTools = getTools(db, null, undefined, undefined, { runtime: guardRt })
        for (const t of allRegisteredTools) guardRt.toolMapCache?.set(t.name, t)
        const allNames = new Set(allRegisteredTools.map((t) => t.name))
        const allPrompts = toPromptDefinitions(getPrompts())
        const handlers = new Map<string, (req: unknown, extra: unknown) => Promise<unknown>>()
        let innerInvocations = 0
        handlers.set('tools/call', async () => {
            innerInvocations += 1
            return { content: [{ type: 'text', text: '{"success":true}' }] }
        })
        const guardHandlerCfg = {
            runtime: guardRt,
            filterConfig: guardCm.getConfig().toolFilterConfig,
            allowedIoRoots: [sandboxRoot],
            projectRegistry: { 'tenant-b': { path: sandboxRepoB, project_number: 19 } },
        }
        attachCallToolInterceptor(
            handlers,
            {
                configManager: guardCm,
                db,
                teamDb: null,
                vectorManager: undefined,
                teamVectorManager: undefined,
                github: undefined,
                runtime: guardRt,
                allowedIoRoots: [sandboxRoot],
                metrics: new MetricsAccumulator(),
            } as unknown as Parameters<typeof attachCallToolInterceptor>[1],
            { transport: 'http' },
            allPrompts,
            allRegisteredTools,
            allNames,
            guardHandlerCfg
        )
        const interceptedCall = handlers.get('tools/call')!
        try {
            // Filter block on registered get_prompt targeting disabled team prompt -> 0 inner invocations, 0 audit entries
            const filterBlockedPrompt = (await interceptedCall(
                { params: { name: 'get_prompt', arguments: { name: 'team-session-summary' } } },
                {}
            )) as { structuredContent: Record<string, unknown>; isError?: boolean }
            expect(filterBlockedPrompt.isError).toBe(true)
            expect(filterBlockedPrompt.structuredContent['code']).toBe('TOOL_DISABLED')
            expect(innerInvocations).toBe(0)

            // RBAC denial on registered get_prompt & read_resource & view_file -> 0 inner invocations, 1 logDenial each, 0 agent-issues
            await runWithAuthContext(
                { authenticated: true, scopes: ['read'], claims: { sub: 'reader-1', scopes: ['read'] } },
                async () => {
                    const deniedPrompt = (await interceptedCall(
                        { params: { name: 'get_prompt', arguments: { Name: 'cms-rem-supervisor' } } },
                        {}
                    )) as { structuredContent: Record<string, unknown>; isError?: boolean }
                    expect(deniedPrompt.isError).toBe(true)
                    expect(deniedPrompt.structuredContent['code']).toBe('PERMISSION_DENIED')

                    const deniedRes = (await interceptedCall(
                        { params: { name: 'read_resource', arguments: { uri: 'memory://audit' } } },
                        {}
                    )) as { structuredContent: Record<string, unknown>; isError?: boolean }
                    expect(deniedRes.isError).toBe(true)
                    expect(deniedRes.structuredContent['code']).toBe('PERMISSION_DENIED')

                    const deniedView = (await interceptedCall(
                        { params: { name: 'view_file', arguments: { path: 'memory://audit' } } },
                        {}
                    )) as { structuredContent: Record<string, unknown>; isError?: boolean }
                    expect(deniedView.isError).toBe(true)
                    expect(deniedView.structuredContent['code']).toBe('PERMISSION_DENIED')
                }
            )
            expect(innerInvocations).toBe(0)
            expect(issueSpy).not.toHaveBeenCalled()

            // Direct callTool healing & pre-healing guards preserve prompt args (`project`, `repo`) and enforce filter
            const healedOpt = applyToolHealingArgs(
                'get_prompt',
                { name: 'optimize-journal', project: 'tenant-b' },
                guardHandlerCfg
            )
            expect('args' in healedOpt && healedOpt.args['project']).toBe('tenant-b')
            expect('args' in healedOpt && healedOpt.args['workspace_id']).toBeUndefined()
            const healedLoad = applyToolHealingArgs('load-briefing', { repo: 'tenant-b' }, guardHandlerCfg)
            expect('args' in healedLoad && healedLoad.args['repo']).toBe('tenant-b')
            expect('args' in healedLoad && healedLoad.args['repo_name']).toBeUndefined()

            const getPromptToolDef = allRegisteredTools.find((t) => t.name === 'get_prompt')
            const directGuardBlocked = enforcePreHealingToolGuards(
                'get_prompt',
                getPromptToolDef,
                guardHandlerCfg,
                { name: 'team-session-summary' }
            )
            expect(directGuardBlocked.blocked).toBe(true)

            const directOptRes = (await callTool(
                'get_prompt',
                { name: 'optimize-journal', project: 'tenant-b' },
                db,
                undefined,
                undefined,
                {
                    ...guardHandlerCfg,
                    filterConfig: null,
                    briefingConfig: guardCm.getConfig().briefingConfig,
                }
            )) as { success: boolean; messages?: { content?: { text?: string } }[] }
            expect(directOptRes.success).toBe(true)
            expect(JSON.stringify(directOptRes.messages ?? [])).toContain('tenant-b')
        } finally {
            await p23AuditLogger.close()
            guardCm.close()
        }
        const loggedLines = fs
            .readFileSync(p23AuditPath, 'utf-8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map(
                (l) =>
                    JSON.parse(l) as {
                        tool: string
                        category: string
                        success: boolean
                        workspaceId?: string
                        projectNumber?: number
                    }
            )
        expect(loggedLines.map((e) => `${e.tool}:${e.category}:${String(e.success)}`)).toEqual([
            'cms-rem-supervisor:admin:false',
            'memory://audit:audit:false',
            'view_file:admin:false',
            'get_prompt:admin:true',
        ])
        expect(loggedLines[3]?.workspaceId).toBe('tenant-b')
        expect(loggedLines[3]?.projectNumber).toBe(19)

        // 5. D-4: validateResourceSubscription enforces memory://help/{group}, memory://help/audit/{lang}, and GitHub {+repo} slug parity
        expect(() => validateResourceSubscription('memory://help/audit/java', netRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://help/not-a-group', netRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://kanban/a/b/c/5', netRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://github/status/a/b/c', netRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://kanban/bad$slug/5', netRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://actions/recent/a/b/c', netRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://help/audit/typescript', netRt)).not.toThrow()
        expect(() => validateResourceSubscription('memory://help/core', netRt)).not.toThrow()
        expect(() => validateResourceSubscription('memory://help/export', netRt)).not.toThrow()
        expect(() => validateResourceSubscription('memory://help/gotchas', netRt)).not.toThrow()
        expect(() => validateResourceSubscription('memory://github/status/owner/repo', netRt)).not.toThrow()
    })

    it('Pass 24: preserves symlinked/CLI out-of-sandbox host scopes, keeps preserveInMemoryScope & inactive disk defaults synced, guards post-heal & get_entry_by_id rewrites, isolates get_prompt vs direct prompt envelopes, and hardens subscription parity', async () => {
        const sandboxRoot = path.join(tmpDir, 'p24-sandbox')
        const sandboxA = path.join(sandboxRoot, 'sandbox-a')
        const sandboxB = path.join(sandboxRoot, 'sandbox-b')
        const cliHostDir = path.join(tmpDir, 'p24-cli-host')
        for (const d of [sandboxA, sandboxB, cliHostDir]) fs.mkdirSync(d, { recursive: true })

        // 1. A-P2 #1..#4: Symlinked/unprobed out-of-sandbox disk entries + CLI baseline entries + preserveInMemoryScope + inactive disk default rename
        const p24CfgPath = path.join(tmpDir, 'p24-net-cfg.json')
        // Out-of-sandbox relative/symlink-style path that fails isValidProjectPath(val.path, undefined)
        const unprobedHostEntry = { path: 'relative/host/symlink-repo', project_number: 88 }
        fs.writeFileSync(
            p24CfgPath,
            JSON.stringify({
                defaultWorkspaceId: 'sandbox-a',
                defaultProjectNumber: 10,
                projectRegistry: {
                    'host-symlink': unprobedHostEntry,
                    'sandbox-a': { path: sandboxA, project_number: 10 },
                    'sandbox-b': { path: sandboxB, project_number: 11 },
                },
            }),
            'utf-8'
        )
        const netRt = new ServerRuntime()
        netRt.networkTransport = true
        const p24Cm = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'sandbox-a',
                    defaultProjectNumber: 10,
                    projectRegistry: {
                        'sandbox-a': { path: sandboxA, project_number: 10 },
                        'sandbox-b': { path: sandboxB, project_number: 11 },
                    },
                },
            },
            p24CfgPath,
            {
                registryAllowedRoots: [sandboxRoot],
                projectRegistry: { 'cli-host': { path: cliHostDir, project_number: 99 } },
            }
        )
        netRt.configManager = p24Cm
        const p24ToolCfg = {
            runtime: netRt,
            allowedIoRoots: [sandboxRoot],
            defaultWorkspaceId: 'sandbox-a' as string | undefined,
            defaultProjectNumber: 10 as number | undefined,
            projectRegistry: {
                'sandbox-a': { path: sandboxA, project_number: 10 },
                'sandbox-b': { path: sandboxB, project_number: 11 },
            },
            briefingConfig: p24Cm.getConfig().briefingConfig,
        }
        try {
            // Collision against out-of-sandbox CLI baseline entry AND structural disk entry is blocked
            expect(() =>
                handleUpdateConfiguration(
                    updateConfigurationSchema.parse({ workspace_id: 'cli-host' }),
                    p24ToolCfg
                )
            ).toThrow()
            expect(() =>
                handleUpdateConfiguration(
                    updateConfigurationSchema.parse({ workspace_id: 'host-symlink' }),
                    p24ToolCfg
                )
            ).toThrow()

            // Host switches disk default to CLI-registered out-of-sandbox `cli-host` before reloadFromFile runs
            fs.writeFileSync(
                p24CfgPath,
                JSON.stringify({
                    defaultWorkspaceId: 'cli-host',
                    defaultProjectNumber: 99,
                    projectRegistry: {
                        'host-symlink': unprobedHostEntry,
                        'sandbox-a': { path: sandboxA, project_number: 10 },
                        'sandbox-b': { path: sandboxB, project_number: 11 },
                    },
                }),
                'utf-8'
            )
            // Combined scope + non-scope update preserves `sandbox-b` in ConfigManager AND `cli-host` on disk
            await handleUpdateConfiguration(
                updateConfigurationSchema.parse({ workspace_id: 'sandbox-b', briefing_entries: 5 }),
                p24ToolCfg
            )
            expect(p24Cm.getConfig().briefingConfig.defaultWorkspaceId).toBe('sandbox-b')
            expect(p24ToolCfg.defaultWorkspaceId).toBe('sandbox-b')
            const diskAfterCliHost = JSON.parse(fs.readFileSync(p24CfgPath, 'utf-8')) as Record<string, unknown>
            expect(diskAfterCliHost['defaultWorkspaceId']).toBe('cli-host')
            expect(diskAfterCliHost['defaultProjectNumber']).toBe(99)

            // register_project / update_project preserves unprobed out-of-sandbox `host-symlink` entry on disk
            const projTools = getProjectTools({ db, config: p24ToolCfg })
            const updateProj = projTools.find((t) => t.name === 'update_project')
            const blockedRename = (await updateProj?.handler({
                name: 'sandbox-a',
                new_name: 'host-symlink',
            })) as Record<string, unknown>
            expect(blockedRename['success']).toBe(false)
            const okRename = (await updateProj?.handler({
                name: 'sandbox-a',
                new_name: 'sandbox-a2',
            })) as Record<string, unknown>
            expect(okRename['success']).toBe(true)
            const diskAfterRename = JSON.parse(fs.readFileSync(p24CfgPath, 'utf-8')) as {
                projectRegistry: Record<string, unknown>
            }
            expect(diskAfterRename.projectRegistry['host-symlink']).toEqual(unprobedHostEntry)
        } finally {
            p24Cm.close()
        }

        // Inactive disk default renamed via update_project does NOT clobber active CLI defaultWorkspaceId on reloadFromFile
        const stdioCfgPath = path.join(tmpDir, 'p24-stdio-cfg.json')
        fs.writeFileSync(
            stdioCfgPath,
            JSON.stringify({
                defaultWorkspaceId: 'sandbox-a',
                defaultProjectNumber: 10,
                projectRegistry: {
                    'sandbox-a': { path: sandboxA, project_number: 10 },
                    'sandbox-b': { path: sandboxB, project_number: 11 },
                },
            }),
            'utf-8'
        )
        const stdioRt = new ServerRuntime()
        const stdioCm = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'sandbox-b',
                    defaultProjectNumber: 11,
                    projectRegistry: {
                        'sandbox-a': { path: sandboxA, project_number: 10 },
                        'sandbox-b': { path: sandboxB, project_number: 11 },
                    },
                },
            },
            stdioCfgPath,
            { defaultWorkspaceId: 'sandbox-b', defaultProjectNumber: 11 }
        )
        stdioRt.configManager = stdioCm
        try {
            const stdioTools = getProjectTools({
                db,
                config: {
                    runtime: stdioRt,
                    defaultWorkspaceId: 'sandbox-b',
                    defaultProjectNumber: 11,
                    projectRegistry: stdioCm.getConfig().briefingConfig.projectRegistry,
                    briefingConfig: stdioCm.getConfig().briefingConfig,
                },
            })
            await stdioTools.find((t) => t.name === 'update_project')?.handler({
                name: 'sandbox-a',
                new_name: 'sandbox-a-renamed',
            })
            Reflect.apply(Reflect.get(stdioCm, 'reloadFromFile'), stdioCm, [])
            expect(stdioCm.getConfig().briefingConfig.defaultWorkspaceId).toBe('sandbox-b')
        } finally {
            stdioCm.close()
        }

        // 2. D-P2 #1, #2, #3 & #5: Post-heal array/wrapped RBAC block, get_entry_by_id({ uri: "memory://audit" }) pre-guard & audit logging, get_prompt vs direct prompt envelope isolation, and get_prompt({}) target resolution
        const p24AuditPath = path.join(tmpDir, 'p24-audit.jsonl')
        const p24Logger = new AuditLogger({
            enabled: true,
            logPath: p24AuditPath,
            redact: false,
            auditReads: false,
            maxSizeBytes: 0,
        })
        const dRt = new ServerRuntime()
        dRt.networkTransport = true
        dRt.auditLogger = p24Logger
        dRt.auditInterceptor = createAuditInterceptor(p24Logger, dRt)
        const dCm = new ConfigManager({
            rawToolFilter: 'full,-load-briefing',
            toolFilterConfig: parseToolFilter('full,-load-briefing'),
            briefingConfig: {
                ...DEFAULT_BRIEFING_CONFIG,
                projectRegistry: { 'sandbox-b': { path: sandboxB, project_number: 11 } },
            },
        })
        dRt.configManager = dCm
        dRt.dbScopeConfig = {
            allowedIoRoots: [sandboxRoot],
            projectRegistry: { 'sandbox-b': { path: sandboxB, project_number: 11 } },
        }
        const dTools = getTools(db, null, undefined, undefined, { runtime: dRt })
        for (const t of dTools) dRt.toolMapCache?.set(t.name, t)
        const dNames = new Set(dTools.map((t) => t.name))
        const dPrompts = toPromptDefinitions(getPrompts())
        const dHandlers = new Map<string, (req: unknown, extra: unknown) => Promise<unknown>>()
        dHandlers.set('tools/call', async () => ({ content: [{ type: 'text', text: '{"success":true}' }] }))
        attachCallToolInterceptor(
            dHandlers,
            {
                configManager: dCm,
                db,
                teamDb: null,
                vectorManager: undefined,
                teamVectorManager: undefined,
                github: undefined,
                runtime: dRt,
                allowedIoRoots: [sandboxRoot],
                metrics: new MetricsAccumulator(),
            } as unknown as Parameters<typeof attachCallToolInterceptor>[1],
            { transport: 'http' },
            dPrompts,
            dTools,
            dNames,
            {
                runtime: dRt,
                filterConfig: dCm.getConfig().toolFilterConfig,
                allowedIoRoots: [sandboxRoot],
                projectRegistry: { 'sandbox-b': { path: sandboxB, project_number: 11 } },
            }
        )
        const dCall = dHandlers.get('tools/call')!
        try {
            await runWithAuthContext(
                { authenticated: true, scopes: ['read'], claims: { sub: 'reader-2', scopes: ['read'] } },
                async () => {
                    // PascalCase ResourceUri -> resource_uri after deepCamelToSnake blocked post-heal
                    const arrBlocked = (await dCall(
                        {
                            params: {
                                name: 'read_resource',
                                arguments: { ResourceUri: 'memory://audit' },
                            },
                        },
                        {}
                    )) as { structuredContent: Record<string, unknown>; isError?: boolean }
                    expect(arrBlocked.isError).toBe(true)
                    expect(arrBlocked.structuredContent['code']).toBe('PERMISSION_DENIED')

                    // get_entry_by_id({ uri: "memory://audit" }) blocked pre-SDK
                    const entryRewriteBlocked = (await dCall(
                        { params: { name: 'get_entry_by_id', arguments: { uri: 'memory://audit' } } },
                        {}
                    )) as { structuredContent: Record<string, unknown>; isError?: boolean }
                    expect(entryRewriteBlocked.isError).toBe(true)
                    expect(entryRewriteBlocked.structuredContent['code']).toBe('PERMISSION_DENIED')
                }
            )
            //Authorized get_entry_by_id({ uri: "memory://audit" }) logs sensitive audit entry under auditReads: false
            await dRt.auditInterceptor.around(
                'get_entry_by_id',
                { uri: 'memory://audit' },
                async () => ({ success: true })
            )
        } finally {
            await p24Logger.close()
            dCm.close()
        }
        const p24Entries = fs
            .readFileSync(p24AuditPath, 'utf-8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { tool: string; category: string; success: boolean })
        expect(p24Entries.map((e) => `${e.tool}:${e.category}:${String(e.success)}`)).toEqual([
            'memory://audit:audit:false',
            'memory://audit:audit:false',
            'get_entry_by_id:audit:true',
        ])

        // Prompt envelope & numeric/blank projects parity
        const pinnedCtx = {
            ephemeralSessionProject: { workspaceId: 'sandbox-a', projectNumber: 10 },
        } as never
        expect(
            resolveToolCallAuditScope(
                'get_prompt',
                { name: 'optimize-journal', project: 'sandbox-b', arguments: {} },
                true,
                'optimize-journal',
                pinnedCtx,
                dRt
            )
        ).toEqual({})
        expect(
            resolveToolCallAuditScope(
                'optimize-journal',
                { arguments: { project: 'sandbox-b' } },
                false,
                undefined,
                pinnedCtx,
                dRt
            )
        ).toEqual({})
        expect(
            resolveToolCallAuditScope(
                'load-briefing',
                { projects: 11 },
                false,
                undefined,
                pinnedCtx,
                dRt
            )
        ).toEqual({ workspaceId: 'sandbox-b', projectNumber: 11 })
        expect(
            resolveToolCallAuditScope(
                'load-briefing',
                { projects: '   ', project: 'sandbox-b' },
                false,
                undefined,
                pinnedCtx,
                dRt
            )
        ).toEqual({})

        // 3. D-Sub #1..#5: github/milestones/{+repo}, unexpanded {template} URIs, @./@.. dot-segments, and teamDb === null parity
        expect(() => validateResourceSubscription('memory://github/milestones/a/b/c', dRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://github/milestones/owner/repo', dRt)).not.toThrow()
        expect(() => validateResourceSubscription('memory://help/audit/{lang}', dRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://help/{group}', dRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://kanban/{+repo}/{project_number}', dRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://projects/{number}/timeline', dRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://kanban/@./5', dRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://kanban/@../repo/5', dRt)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://team/recent', dRt, null)).toThrow(ProtocolError)
        expect(() => validateResourceSubscription('memory://team/recent', dRt)).not.toThrow()
    })

    it('Pass 25: preserves unfiltered CLI baseline & non-file CLI scope on reload, allows deleting in-sandbox CLI entries, blocks secondary filter targets & decoy URI spoofing, and isolates prompt vs resource auditOperation categories', async () => {
        const sandboxRoot = path.join(tmpDir, 'p25-sandbox')
        const sandboxA = path.join(sandboxRoot, 'sandbox-a')
        const sandboxB = path.join(sandboxRoot, 'sandbox-b')
        const cliHostDir = path.join(tmpDir, 'p25-cli-host')
        for (const d of [sandboxA, sandboxB, cliHostDir]) fs.mkdirSync(d, { recursive: true })

        // 1. A-P2 #1..#7: seedMissingScopeDefaults preserves unfiltered CLI registry; non-persisted scope clears *FromFile; reload to out-of-sandbox host scope preserves CLI --workspace; deleted in-sandbox CLI entry can be re-registered; legacy `id` protected
        const p25CfgPath = path.join(tmpDir, 'p25-net-cfg.json')
        fs.writeFileSync(
            p25CfgPath,
            JSON.stringify({
                projectRegistry: {
                    'host-legacy': { path: cliHostDir, id: 77 },
                    'sandbox-a': { path: sandboxA, project_number: 10 },
                    'sandbox-b': { path: sandboxB, project_number: 11 },
                },
            }),
            'utf-8'
        )
        const netRt = new ServerRuntime()
        netRt.networkTransport = true
        const p25Cm = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'sandbox-a',
                    defaultProjectNumber: 10,
                    projectRegistry: {
                        'sandbox-a': { path: sandboxA, project_number: 10 },
                        'sandbox-b': { path: sandboxB, project_number: 11 },
                    },
                },
            },
            p25CfgPath,
            {
                registryAllowedRoots: [sandboxRoot],
                defaultWorkspaceId: 'sandbox-a',
                defaultProjectNumber: 10,
                projectRegistry: {
                    'cli-host': { path: cliHostDir, project_number: 99 },
                    'sandbox-a': { path: sandboxA, project_number: 10 },
                },
            }
        )
        p25Cm.seedMissingScopeDefaults({ registryAllowedRoots: [sandboxRoot] })
        expect(p25Cm.hasRestrictedNetworkProjectKey('cli-host')).toBe(true)
        expect(p25Cm.findHiddenNetworkScopeConflict('cli-host', 99)).toEqual({ kind: 'workspace_id' })
        expect(p25Cm.getConfig().briefingConfig.projectRegistry?.['cli-host']).toBeUndefined()
        netRt.configManager = p25Cm
        const p25ToolCfg = {
            runtime: netRt,
            allowedIoRoots: [sandboxRoot],
            defaultWorkspaceId: 'sandbox-a' as string | undefined,
            defaultProjectNumber: 10 as number | undefined,
            projectRegistry: {
                'sandbox-a': { path: sandboxA, project_number: 10 },
                'sandbox-b': { path: sandboxB, project_number: 11 },
            },
            briefingConfig: p25Cm.getConfig().briefingConfig,
        }
        try {
            // Legacy `id: 77` on out-of-sandbox disk entry blocks collision
            expect(() =>
                handleUpdateConfiguration(
                    updateConfigurationSchema.parse({ project_number: 77 }),
                    p25ToolCfg
                )
            ).toThrow()

            // Host writes out-of-sandbox default to disk -> reloadFromFile preserves CLI --workspace `sandbox-a` (wsFromFile = false)
            fs.writeFileSync(
                p25CfgPath,
                JSON.stringify({
                    defaultWorkspaceId: 'cli-host',
                    defaultProjectNumber: 99,
                    projectRegistry: {
                        'host-legacy': { path: cliHostDir, id: 77 },
                        'sandbox-a': { path: sandboxA, project_number: 10 },
                        'sandbox-b': { path: sandboxB, project_number: 11 },
                    },
                }),
                'utf-8'
            )
            Reflect.apply(Reflect.get(p25Cm, 'reloadFromFile'), p25Cm, [])
            expect(p25Cm.getConfig().briefingConfig.defaultWorkspaceId).toBe('sandbox-a')

            // Scope-only non-persisted switch to `sandbox-b` survives subsequent persisted non-scope update
            await handleUpdateConfiguration(
                updateConfigurationSchema.parse({ workspace_id: 'sandbox-b' }),
                p25ToolCfg
            )
            await handleUpdateConfiguration(
                updateConfigurationSchema.parse({ briefing_commits: 4 }),
                p25ToolCfg
            )
            expect(p25Cm.getConfig().briefingConfig.defaultWorkspaceId).toBe('sandbox-b')

            // Deleting in-sandbox CLI project `sandbox-a` does NOT lock it into hiddenLiveRegistry
            const projTools = getProjectTools({ db, config: p25ToolCfg })
            const delRes = (await projTools.find((t) => t.name === 'delete_project')?.handler({
                name: 'sandbox-a',
            })) as Record<string, unknown>
            expect(delRes['success']).toBe(true)
            const reRegRes = (await projTools.find((t) => t.name === 'register_project')?.handler({
                name: 'sandbox-a',
                absolute_path: sandboxA,
                project_number: 10,
            })) as Record<string, unknown>
            expect(reRegRes['success']).toBe(true)
        } finally {
            p25Cm.close()
        }

        // 2. D-P2 #1..#8: Secondary tool filter block on get_entry_by_id -> read_resource, primary-only URI sensitive extraction, and prompt vs resource auditOperation category isolation
        const allTools = getTools(db, null, undefined, undefined, { runtime: netRt })
        const getEntryDef = allTools.find((t) => t.name === 'get_entry_by_id')
        const blockedRewrite = enforcePreHealingToolGuards(
            'get_entry_by_id',
            getEntryDef,
            { filterConfig: parseToolFilter('full,-read_resource') },
            { uri: 'memory://briefing' }
        )
        expect(blockedRewrite.blocked).toBe(true)

        await runWithAuthContext(
            { authenticated: true, scopes: ['read'], claims: { sub: 'r3', scopes: ['read'] } },
            async () => {
                const getPromptDef = allTools.find((t) => t.name === 'get_prompt')
                const rbacNoMaint = enforcePreHealingToolGuards(
                    'get_prompt',
                    getPromptDef,
                    undefined,
                    { name: 'cms-rem-supervisor' }
                )
                expect(rbacNoMaint.blocked).toBe(true)
                await expect(rbacNoMaint.result).rejects.toThrow(PermissionError)
            }
        )

        expect(
            extractSensitiveTargetFromArgs('get_entry_by_id', {
                uri: 'memory://briefing/real-ws',
                path: 'memory://audit',
            })
        ).toBeUndefined()
        expect(
            extractSensitiveTargetFromArgs('read_resource', {
                uri: 'memory://briefing/real-ws',
                path: 'memory://team/recent',
            })
        ).toBeUndefined()
        expect(
            extractSensitiveTargetFromArgs('view_file', {
                path: 'memory://briefing/real-ws',
                target_file: 'memory://audit',
            })
        ).toBeUndefined()

        const p25AuditPath = path.join(tmpDir, 'p25-op-audit.jsonl')
        const p25Logger = new AuditLogger({
            enabled: true,
            logPath: p25AuditPath,
            redact: false,
            auditReads: false,
            maxSizeBytes: 0,
        })
        try {
            await auditOperation(p25Logger, 'prompt', 'audit/recent', () => 'ok')
            await auditOperation(p25Logger, 'resource', 'cms-rem-supervisor', () => 'ok')
        } finally {
            await p25Logger.close()
        }
        expect(fs.existsSync(p25AuditPath)).toBe(false)
    })

    it('rejects leading/trailing ASCII whitespace on query-bearing resources/read URIs', async () => {
        const handlers = new Map<string, (...args: unknown[]) => unknown>()
        const mockServer = {
            server: {
                _requestHandlers: handlers,
                setRequestHandler: (schema: { shape?: { method?: { value?: string } } }, fn: (...args: unknown[]) => unknown) => {
                    const key = schema.shape?.method?.value ?? 'resources/read'
                    handlers.set(key, fn)
                },
            },
        }
        const originalHandler = vi.fn().mockResolvedValue({ contents: [] })
        handlers.set('resources/read', originalHandler)
        attachResourceQueryHandler(mockServer as never)
        const wrapped = handlers.get('resources/read') as (req: unknown, extra: unknown) => Promise<unknown>

        for (const badUri of [' memory://repo-map?depth=2 ', ' memory://briefing?pin_session=false ']) {
            await expect(wrapped({ method: 'resources/read', params: { uri: badUri } }, {})).rejects.toThrow(
                /leading or trailing whitespace/
            )
        }
        expect(originalHandler).not.toHaveBeenCalled()
    })

    it('remediates Round 41 briefing audit defects (slug conflicts, defaults sync, reqCtx roots, auto-prune roots, stdin trim, graph ws cap, wildcard codemode scope, single fan-out signal)', async () => {
        // 1. checkRegistryConflicts rejects slug-equivalent (_ vs -) key collisions.
        const slugReg = { 'my-app': { path: '/repos/my-app', project_number: 7 } }
        expect(checkRegistryConflicts(slugReg, 'my_app', 8)).toMatch(/my-app/)
        expect(checkRegistryConflicts(slugReg, 'other-app', 8)).toBeUndefined()

        // 2. syncDiskTopLevelDefaultsAndValidate normalizes _ vs - when updating/clearing defaultWorkspaceId.
        const renameCfg: Record<string, unknown> = { defaultWorkspaceId: 'my_app', defaultProjectNumber: 7 }
        const renamedChanged = syncDiskTopLevelDefaultsAndValidate(
            renameCfg,
            { 'renamed-app': { path: '/repos/my-app', project_number: 7 } },
            { from: 'my-app', to: 'renamed-app', previousProjectNumber: 7, projectNumber: 7 }
        )
        expect(renamedChanged).toBe(true)
        expect(renameCfg['defaultWorkspaceId']).toBe('renamed-app')

        const deleteCfg: Record<string, unknown> = { defaultWorkspaceId: 'my_app', defaultProjectNumber: 7 }
        const deletedChanged = syncDiskTopLevelDefaultsAndValidate(
            deleteCfg,
            {},
            { from: 'my-app', previousProjectNumber: 7 }
        )
        expect(deletedChanged).toBe(true)
        expect(deleteCfg['defaultWorkspaceId']).toBeUndefined()
        expect(deleteCfg['defaultProjectNumber']).toBeUndefined()

        // 3. readFallbackLiveRegistry preserves RequestContext registry when runtime.dbScopeConfig.allowedIoRoots is set.
        const reqCtxReg = { 'ctx-repo': { path: '/allowed/ctx-repo', project_number: 11 } }
        const resolvedFromReqCtx = await requestContextStorage.run(
            { projectRegistry: reqCtxReg, hasProjectRegistry: true },
            () =>
                resolveEffectiveProjectRegistry(undefined, {
                    networkTransport: true,
                    dbScopeConfig: { allowedIoRoots: ['/allowed'] },
                })
        )
        expect(resolvedFromReqCtx).toEqual(reqCtxReg)

        // 4. resolveAutoPruneScope forwards explicit options.allowedIoRoots instead of falling back to runtime roots.
        const autoPruneReg = { 'sandbox-app': { path: '/sandbox/app', project_number: 12 } }
        const autoPruneScope = resolveAutoPruneScope(undefined, 12, autoPruneReg, {
            runtime: { networkTransport: true, dbScopeConfig: { allowedIoRoots: ['/other'] } },
            allowedIoRoots: ['/sandbox'],
        })
        expect(autoPruneScope).toEqual({ workspaceId: 'sandbox-app', projectNumber: 12 })

        // 5. parseStdinAuditTrustRequest rejects padded forbidden keys and trims valid workspaceId.
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', workspaceId: ' __proto__ ' })).toBeNull()
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', workspaceId: ' constructor ' })).toBeNull()
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', workspaceId: ' prototype ' })).toBeNull()
        expect(parseStdinAuditTrustRequest({ cwd: '/repo', workspaceId: '  valid-ws  ' })?.workspaceId).toBe(
            'valid-ws'
        )

        // 6. buildGraphNeighborhoodMarkdown preserves workspace IDs up to 255 chars (no 128-char truncation).
        const longWs = 'a'.repeat(150)
        const graphOut = buildGraphNeighborhoodMarkdown(
            `memory://graph/${longWs}`,
            {
                db,
                runtime: { networkTransport: true },
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    allowedIoRoots: ['/sandbox'],
                    projectRegistry: { [longWs]: { path: '/sandbox/long', project_number: 42 } },
                },
            } as never,
            longWs
        )
        expect(graphOut).toContain(`# Graph neighborhood · ${longWs} ·`)
        expect(graphOut).toContain(`(workspace_id: '${longWs}')`)

        // 7. extractExecuteCodeAuditScope never leaks inner workspaceId when outer workspace_id is '*'.
        const wildcardScope = extractExecuteCodeAuditScope(
            { workspace_id: '*', entry: { project_number: 5 } },
            { 'repo-a': { path: '/repos/repo-a', project_number: 5 } }
        )
        expect(wildcardScope?.explicitWildcardWorkspace).toBe(true)
        expect(wildcardScope?.workspaceId).toBeUndefined()
        expect(wildcardScope?.projectNumber).toBe(5)

        const wildcardWithInnerWs = extractExecuteCodeAuditScope(
            { workspace_id: '*', entry: { workspace_id: 'repo-a', project_number: 5 } },
            { 'repo-a': { path: '/repos/repo-a', project_number: 5 } }
        )
        expect(wildcardWithInnerWs?.workspaceId).toBeUndefined()

        // 8. loadBriefingAuditAssuranceAsync invokes onFanOutStarted at most once even on DB error.
        clearBriefingAssuranceCache()
        const onFanOutStarted = vi.fn()
        await loadBriefingAuditAssuranceAsync({
            db: {
                getLatestAuditRunId: () => {
                    throw new Error('simulated db error')
                },
            } as never,
            workspaceId: 'memory-journal-mcp',
            repoRoot: null,
            onFanOutStarted,
        })
        expect(onFanOutStarted).toHaveBeenCalledTimes(1)
    })

    it('briefing-audit (A1 & D2b): slug-folds default-scope precedence and strips healing banner on pre-heal OAuth denials', async () => {
        const registry = { 'my-app': { path: '/abs/my-app', project_number: 5 } }

        // A1: CLI --workspace my_app overrides config defaultProjectNumber 9 (clears 9), preserves matching 5.
        expect(resolveUnconflictedDefaultProject('my_app', 9, registry, true, false)).toBeUndefined()
        expect(resolveUnconflictedDefaultProject('my_app', 5, registry, true, false)).toBe(5)

        // A1: CLI --default-project 5 keeps config defaultWorkspaceId 'my_app' (no false collision), clears on 9.
        expect(resolveUnconflictedDefaultWorkspace('my_app', 5, registry, false, true)).toBe('my_app')
        expect(resolveUnconflictedDefaultWorkspace('my_app', 9, registry, false, true)).toBeUndefined()

        // D2b: pre-heal OAuth denial under --no-agent-healing strips the autonomous healing banner.
        const handlers = new Map<string, (req: unknown, extra: unknown) => Promise<unknown>>()
        handlers.set('tools/call', () => Promise.resolve({ content: [] }))
        const fakeContext = {
            configManager: {
                getConfig: () => ({ briefingConfig: {} }),
                on: () => undefined,
                off: () => undefined,
            },
            runtime: { toolMapCache: new Map() },
            allowedIoRoots: [],
        }
        attachCallToolInterceptor(
            handlers,
            fakeContext as never,
            { agentHealing: false } as never,
            [],
            [],
            new Set(['create_entry']),
            { agentHealing: false } as never
        )
        const wrapped = handlers.get('tools/call')!
        const res = (await runWithAuthContext(
            { authenticated: true, scopes: [], claims: { sub: 'test-user' } },
            () => wrapped({ params: { name: 'create_entry', arguments: {} } }, {})
        )) as {
            isError?: boolean
            content?: Array<{ type: string; text: string }>
            structuredContent?: { error?: string; suggestion?: string }
        }
        expect(res.isError).toBe(true)
        const errText = res.structuredContent?.error
        const contentText = res.content?.[0]?.text
        expect(typeof errText).toBe('string')
        expect(errText).toMatch(/insufficient scope|denied/i)
        expect(errText).not.toContain('AUTONOMOUS HEALING')
        expect(typeof contentText).toBe('string')
        expect(contentText).toMatch(/insufficient scope|denied/i)
        expect(contentText).not.toContain('AUTONOMOUS HEALING')
    })
})
