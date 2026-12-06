import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getLatestAnalyticsSnapshot } from '../../src/database/sqlite-adapter/entries/digest.js'
import {
    queryActiveThreads,
    queryAnchoredEntriesForPaths,
    queryStaleAnchorSummary,
} from '../../src/database/sqlite-adapter/graph-pivots.js'
import { normalizeAnchorFilePath } from '../../src/database/sqlite-adapter/repo-map-anchors.js'
import { parseToolFilter } from '../../src/filtering/tool-filter.js'
import { DEFAULT_BRIEFING_CONFIG, readResource } from '../../src/handlers/resources/index.js'
import { __resetVectorNoticeCacheForTests } from '../../src/handlers/resources/core/briefing/vector-notice.js'
import { resolveToolHintName } from '../../src/handlers/resources/core/briefing/graph-pivots-section.js'
import { collectAndValidateCodeModeControlFlags } from '../../src/handlers/tools/codemode/session-alias-conflicts.js'
import { getCoreTools } from '../../src/handlers/tools/core/tools.js'
import {
    handleReadResource,
    handleServerInfo,
} from '../../src/handlers/tools/core/dummy-healing/mcp-fallbacks.js'
import { getCloseGitHubIssueTool } from '../../src/handlers/tools/github/close-issue-tool.js'
import { getCreateGitHubIssueTool } from '../../src/handlers/tools/github/create-issue-tool.js'
import { getRelationshipTools } from '../../src/handlers/tools/relationships.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { isRecord } from '../../src/utils/type-guards.js'
import type { VectorSearchManager } from '../../src/vector/vector-search-manager/index.js'

describe('Session Briefing Audit Round 3 Regressions', () => {
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter
    let tempDir: string

    beforeEach(async () => {
        __resetVectorNoticeCacheForTests()
        tempDir = path.join(os.tmpdir(), `mj-briefing-r3-${crypto.randomUUID()}`)
        fs.mkdirSync(tempDir, { recursive: true })
        db = new DatabaseAdapter(':memory:')
        teamDb = new DatabaseAdapter(':memory:')
        await db.initialize()
        await teamDb.initialize()
        teamDb.applyTeamSchema()
    })

    afterEach(() => {
        vi.restoreAllMocks()
        teamDb.close()
        db.close()
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('P0-1 & P1-4: honors codemodeInternalFullAccess for includeTeam/vector notices, suppresses uncallable mj.* hints when false, skips steady-state teamDb RBAC, and hides github: no when all GitHub features are disabled', async () => {
        db.createEntry({
            content: 'Personal decision note',
            entryType: 'project_decision',
            workspaceId: 'test-ws',
            projectNumber: 5,
            impactScore: 0.9,
            trustScore: 0.95,
        })
        teamDb.createEntry({
            content: 'Shared team architecture note',
            entryType: 'project_decision',
            workspaceId: 'test-ws',
            projectNumber: 5,
            author: 'alice',
        })

        const briefingConfig = {
            ...DEFAULT_BRIEFING_CONFIG,
            projectRegistry: { 'test-ws': { path: tempDir, project_number: 5 } },
            defaultWorkspaceId: 'test-ws',
            defaultProjectNumber: 5,
            includeTeam: true,
            issueCount: 0,
            prCount: 0,
            prStatusBreakdown: false,
            milestoneCount: 0,
            workflowCount: 0,
            workflowStatusBreakdown: false,
            copilotReviews: false,
            insights: false,
            commitCount: 0,
        }

        const codemodeFilter = parseToolFilter('codemode')
        const runtimeFull = new ServerRuntime()
        runtimeFull.teamDefaultRole = 'viewer'
        runtimeFull.configManager = new ConfigManager({
            rawToolFilter: 'codemode',
            toolFilterConfig: codemodeFilter,
            codemodeInternalFullAccess: true,
            briefingConfig,
        })

        const staleTeamVm = {
            isFormatVersionStale: () => true,
            getStats: () => ({
                itemCount: 4,
                modelName: 'test',
                dimensions: 384,
                formatVersionStale: true,
                rebuildInProgress: false,
                rebuildProgress: null,
            }),
        } as unknown as VectorSearchManager

        const noTokenGithub = {
            isApiAvailable: () => false,
            getRepoInfo: async () => ({ owner: 'acme', repo: 'test-ws', branch: 'main' }),
            getLocalGitStatus: async () => ({
                branch: 'main',
                ahead: 0,
                behind: 0,
                modified: 0,
                untracked: 0,
                isClean: true,
                dirtyPaths: [],
            }),
        }

        const fullRes = await readResource(
            'memory://briefing/test-ws',
            db,
            undefined,
            codemodeFilter,
            noTokenGithub as never,
            teamDb,
            briefingConfig,
            runtimeFull,
            staleTeamVm
        )
        const fullMd = String(fullRes.data)
        expect(fullMd).toContain('Team: 1')
        expect(fullMd).toContain('Shared team architecture note')
        expect(fullMd).toContain('mj.team.teamRebuildVectorIndex')
        // All GitHub REST features are 0/false, so `github: no (token unset)` is suppressed.
        expect(fullMd).not.toContain('github: no (token unset)')

        // Steady-state v2 teamVectorManager + includeTeam: false runs 0 teamDb RBAC queries.
        const rbacSpy = vi.spyOn(teamDb, 'isTeamRbacActive')
        const cleanTeamVm = {
            isFormatVersionStale: () => false,
            getStats: vi.fn(),
        } as unknown as VectorSearchManager
        await readResource(
            'memory://briefing/test-ws',
            db,
            undefined,
            codemodeFilter,
            noTokenGithub as never,
            teamDb,
            { ...briefingConfig, includeTeam: false },
            runtimeFull,
            cleanTeamVm
        )
        expect(rbacSpy).not.toHaveBeenCalled()

        // When codemodeInternalFullAccess is false on starter, uncallable mj.* hints are suppressed cleanly.
        const starterFilter = parseToolFilter('starter')
        expect(
            resolveToolHintName(
                starterFilter,
                'visualize_relationships',
                'mj.relationships.visualizeRelationships({ entry_id, depth: 2 })',
                'visualize_relationships',
                false
            )
        ).toBe('')
        const runtimeRestricted = new ServerRuntime()
        runtimeRestricted.configManager = new ConfigManager({
            rawToolFilter: 'starter',
            toolFilterConfig: starterFilter,
            codemodeInternalFullAccess: false,
            briefingConfig,
        })
        const unresolvedGraph = await readResource(
            'memory://graph/unregistered-xyz',
            db,
            undefined,
            starterFilter,
            undefined,
            teamDb,
            briefingConfig,
            runtimeRestricted
        )
        expect(String(unresolvedGraph.data)).not.toContain('mj.admin.listProjects')
        expect(String(unresolvedGraph.data)).toContain('Check the project registry')
    })

    it('P0-4: forwards teamVectorManager across all 3 tool-fallback readResource call sites', async () => {
        const fakeTeamVm = {
            isFormatVersionStale: () => true,
            isInitialized: () => true,
            isRebuildInProgress: () => false,
            getRebuildProgress: () => null,
            getStats: () => ({
                itemCount: 7,
                modelName: 'Xenova/all-MiniLM-L6-v2',
                dimensions: 384,
                formatVersionStale: true,
                rebuildInProgress: false,
                rebuildProgress: null,
            }),
        } as unknown as VectorSearchManager

        const ctx = {
            db,
            teamDb,
            teamVectorManager: fakeTeamVm,
            config: { briefingConfig: DEFAULT_BRIEFING_CONFIG },
        }

        const serverInfo = (await handleServerInfo({}, 'server_info', ctx)) as Record<string, unknown>
        const dbHealth = serverInfo['database'] as Record<string, unknown>
        const teamSection = dbHealth['teamDatabase'] as Record<string, unknown>
        expect(teamSection['vectorIndex']).toMatchObject({ itemCount: 7, formatVersionStale: true })

        const readRes = (await handleReadResource(
            { uri: 'memory://health' },
            'read_resource',
            ctx
        )) as { success: boolean; data: Record<string, unknown> }
        expect(readRes.success).toBe(true)
        const readTeam = readRes.data['teamDatabase'] as Record<string, unknown>
        expect(readTeam['vectorIndex']).toMatchObject({ itemCount: 7, formatVersionStale: true })

        const getEntryTool = getCoreTools(ctx).find((t) => t.name === 'get_entry_by_id')
        const fallbackGet = (await getEntryTool?.handler({
            uri: 'memory://health',
        })) as { success: boolean; data: Record<string, unknown> }
        expect(fallbackGet.success).toBe(true)
        const getTeam = fallbackGet.data['teamDatabase'] as Record<string, unknown>
        expect(getTeam['vectorIndex']).toMatchObject({ itemCount: 7, formatVersionStale: true })
    })

    it('P1-1 & P1-2: ranks decision hubs (including damped commit-narrative inbound) ahead of maintenance chains, honors reviewed_at in 14d stale window, excludes archived entries, and matches :line anchors', () => {
        const nativeDb = (
            db as unknown as { connection: { getNativeDb: () => import('better-sqlite3').Database } }
        ).connection.getNativeDb()

        const maintHub = db.createEntry({
            content: '[CMS-02] Daily NREM maintenance hub',
            entryType: 'maintenance',
            workspaceId: 'ws-p',
        })
        const mPeer1 = db.createEntry({ content: 'Maint peer 1', entryType: 'maintenance', workspaceId: 'ws-p' })
        const mPeer2 = db.createEntry({ content: 'Maint peer 2', entryType: 'maintenance', workspaceId: 'ws-p' })
        const mPeer3 = db.createEntry({ content: 'Maint peer 3', entryType: 'maintenance', workspaceId: 'ws-p' })
        db.linkEntries(mPeer1.id, maintHub.id, 'evolves_from', undefined, 'ws-p')
        db.linkEntries(mPeer2.id, maintHub.id, 'evolves_from', undefined, 'ws-p')
        db.linkEntries(mPeer3.id, maintHub.id, 'evolves_from', undefined, 'ws-p')

        const decisionHub = db.createEntry({
            content: 'Core query planner architecture decision',
            entryType: 'project_decision',
            workspaceId: 'ws-p',
        })
        const notePeer = db.createEntry({
            content: 'Follow-up implementation note',
            entryType: 'technical_note',
            workspaceId: 'ws-p',
        })
        const commitPeer = db.createEntry({
            content: 'Commit narrative implementing decision',
            entryType: 'technical_note',
            tags: ['commit-narrative'],
            autoContext: JSON.stringify({ commits: ['abc1234'] }),
            workspaceId: 'ws-p',
        })
        db.linkEntries(notePeer.id, decisionHub.id, 'implements', undefined, 'ws-p')
        db.linkEntries(commitPeer.id, decisionHub.id, 'implements', undefined, 'ws-p')

        const sinceIso = new Date(Date.now() - 14 * 86_400_000).toISOString()
        const threads = queryActiveThreads(nativeDb, sinceIso, 5, 'ws-p')
        expect(threads[0]?.entryId).toBe(decisionHub.id)
        expect(threads.some((t) => t.entryId === commitPeer.id)).toBe(false)

        // Old (>30d) project_decision whose anchor was reviewed 2 days ago and is now stale stays in 14d window.
        const oldDecision = db.createEntry({
            content: 'Older decision with recently reviewed anchor',
            entryType: 'project_decision',
            workspaceId: 'ws-p',
            anchors: [{ anchorPath: 'src/core.ts:42', anchorType: 'file', status: 'valid' }],
        })
        const thirtyDaysAgo = new Date(Date.now() - 30 * 86_400_000).toISOString()
        const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString()
        nativeDb
            .prepare('UPDATE memory_journal SET timestamp = ? WHERE id = ?')
            .run(thirtyDaysAgo, oldDecision.id)
        nativeDb
            .prepare("UPDATE entry_anchors SET reviewed_at = ?, status = 'stale' WHERE entry_id = ?")
            .run(twoDaysAgo, oldDecision.id)

        const staleSummary = queryStaleAnchorSummary(nativeDb, 5, 'ws-p')
        expect(staleSummary.entryIds).toContain(oldDecision.id)

        // :line anchor matches dirty path `src/core.ts` and repo-map normalization.
        expect(queryAnchoredEntriesForPaths(nativeDb, ['src/core.ts'], 5, 'ws-p')).toContain(
            oldDecision.id
        )
        expect(normalizeAnchorFilePath('src/core.ts:42:10')).toBe('src/core.ts')

        // Archiving the entry excludes it from both stale summary and dirty-path pivots.
        nativeDb.prepare('UPDATE memory_journal SET is_archived = 1 WHERE id = ?').run(oldDecision.id)
        expect(queryStaleAnchorSummary(nativeDb, 5, 'ws-p').entryIds).not.toContain(oldDecision.id)
        expect(queryAnchoredEntriesForPaths(nativeDb, ['src/core.ts'], 5, 'ws-p')).not.toContain(
            oldDecision.id
        )
    })

    it('P1-3, P1-5, P1-6 & ConfigManager rollback: exposes anchors on get_entry_by_id, threads session_id in GitHub issue tools, cleans short node previews, skips corrupt latest snapshot, catches _readonly conflict, and preserves override after persist failure', async () => {
        const anchored = db.createEntry({
            content: '## Accomplished\n- Updated C:\\Users\\alice\\secret.ts',
            entryType: 'retrospective',
            workspaceId: 'ws-a',
            projectNumber: 5,
            anchors: [{ anchorPath: 'src/app.ts', anchorType: 'file', status: 'valid' }],
        })
        const peer = db.createEntry({
            content: '## Accomplished\n- Short peer C:\\Users\\alice\\peer.ts',
            entryType: 'retrospective',
            workspaceId: 'ws-a',
            projectNumber: 5,
        })
        db.linkEntries(anchored.id, peer.id, 'references', undefined, 'ws-a')

        const getEntryTool = getCoreTools({ db }).find((t) => t.name === 'get_entry_by_id')
        const entryRes = (await getEntryTool?.handler({
            entry_id: anchored.id,
            workspace_id: 'ws-a',
        })) as Record<string, unknown>
        expect(entryRes['success']).toBe(true)
        expect(Array.isArray(entryRes['anchors'])).toBe(true)
        expect((entryRes['anchors'] as Record<string, unknown>[])[0]).toMatchObject({
            anchorPath: 'src/app.ts',
            status: 'valid',
        })

        // Short node preview in visualize_relationships strips CMS heading and redacts home paths.
        const vizTool = getRelationshipTools({ db }).find((t) => t.name === 'visualize_relationships')
        const vizRes = (await vizTool?.handler({
            entry_id: anchored.id,
            workspace_id: 'ws-a',
            format: 'both',
            include_content: false,
        })) as { entry_count: number; nodes: { metadata?: Record<string, unknown> }[] }
        expect(vizRes.entry_count).toBe(2)
        for (const n of vizRes.nodes) {
            const c = String(n.metadata?.['content'] ?? '')
            expect(c).not.toContain('## Accomplished')
            expect(c).not.toContain('alice')
        }

        // GitHub issue tools thread session_id and normalize co-passed repo_name / repository.
        const mockGithub = {
            isApiAvailable: () => true,
            getCachedRepoInfo: () => ({ owner: 'acme', repo: 'ws-a', branch: 'main' }),
            getRepoInfo: async () => ({ owner: 'acme', repo: 'ws-a', branch: 'main' }),
            createIssue: async () => ({
                number: 11,
                title: 'Test issue',
                url: 'https://github.com/acme/ws-a/issues/11',
            }),
            getIssue: async () => ({
                number: 11,
                title: 'Bug',
                state: 'OPEN',
                url: 'https://github.com/acme/ws-a/issues/11',
            }),
            closeIssue: async () => ({ url: 'https://github.com/acme/ws-a/issues/11' }),
        }
        const ghCtx = {
            db,
            github: mockGithub as never,
            config: { projectRegistry: { 'ws-a': { path: '' } } },
        }
        const createdIssue = (await getCreateGitHubIssueTool(ghCtx).handler({
            title: 'Test issue',
            owner: 'acme',
            repo: 'ws-a',
            workspace_id: 'ws-a',
            session_id: 'sess-gh-1',
        })) as Record<string, unknown>
        expect(createdIssue['success']).toBe(true)
        const closedIssue = (await getCloseGitHubIssueTool(ghCtx).handler({
            issue_number: 11,
            owner: 'acme',
            repo: 'ws-a',
            workspace_id: 'ws-a',
            session_id: 'sess-gh-1',
        })) as Record<string, unknown>
        expect(closedIssue['success']).toBe(true)
        expect(db.getEntriesBySession('sess-gh-1', 10, 'ws-a')).toHaveLength(2)

        const ghDedup = applyArgInterceptions('get_github_issues', [
            { repo: 'ws-a', repo_name: 'ws-a', repository: 'ws-a' },
        ])
        expect('args' in ghDedup && isRecord(ghDedup.args[0]) && ghDedup.args[0]['repo']).toBe('ws-a')
        expect('args' in ghDedup && isRecord(ghDedup.args[0]) && 'repo_name' in ghDedup.args[0]).toBe(false)
        expect('error' in applyArgInterceptions('get_github_issues', [{ repo: 'ws-a', repository: 'ws-b' }])).toBe(true)

        // Corrupt newest analytics snapshot does not hide preceding valid snapshot.
        const nativeDb = (
            db as unknown as { connection: { getNativeDb: () => import('better-sqlite3').Database } }
        ).connection.getNativeDb()
        db.saveAnalyticsSnapshot('digest', { currentPeriodEntries: 5 }, 'ws-a')
        nativeDb
            .prepare(
                "INSERT INTO analytics_snapshots (snapshot_type, created_at, data) VALUES ('digest:ws-a', '2099-01-01T00:00:00Z', '{corrupt-json')"
            )
            .run()
        expect(getLatestAnalyticsSnapshot(nativeDb, 'digest', 'ws-a')?.data).toEqual({
            currentPeriodEntries: 5,
        })

        // Leading-underscore `_readonly` conflict is rejected.
        expect(() =>
            collectAndValidateCodeModeControlFlags(
                { code: 'return 1', timeout: 1000, readonly: true },
                { code: 'return 1', readonly: true, _readonly: false }
            )
        ).toThrow(/Conflicting values/)

        // ConfigManager persist failure rolls back provenance while preserving in-memory override across reload.
        const cfgFile = path.join(tempDir, 'mj-cfg.json')
        fs.writeFileSync(cfgFile, JSON.stringify({ briefingCommits: 5 }), 'utf8')
        const badMgr = new ConfigManager(
            { rawToolFilter: undefined, briefingConfig: { ...DEFAULT_BRIEFING_CONFIG, entryCount: 10 } },
            cfgFile
        )
        try {
            fs.rmSync(cfgFile)
            const persistErr = badMgr.updateConfig({ briefingConfig: { entryCount: 4 } }, true)
            expect(persistErr).toBeDefined()
            expect(badMgr.getConfig().briefingConfig?.entryCount).toBe(4)
            fs.writeFileSync(cfgFile, JSON.stringify({ briefingCommits: 3 }), 'utf8')
            badMgr.reloadFromFile()
            expect(badMgr.getConfig().briefingConfig?.commitCount).toBe(3)
            expect(badMgr.getConfig().briefingConfig?.entryCount).toBe(4)
        } finally {
            badMgr.close()
        }
    })
})
