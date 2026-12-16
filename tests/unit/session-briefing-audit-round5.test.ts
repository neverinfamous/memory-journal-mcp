import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    getLatestAnalyticsSnapshot,
    saveAnalyticsSnapshot,
} from '../../src/database/sqlite-adapter/entries/digest.js'
import { GitHubIntegration } from '../../src/github/github-integration/index.js'
import { applyDomainToolInterceptions } from '../../src/codemode/normalizers/domain-tool-interceptions.js'
import { normalizeExecuteCodeAliases } from '../../src/codemode/normalizers/execute-code-aliases.js'
import { buildJournalContext } from '../../src/handlers/resources/core/briefing/context-section.js'
import {
    DEFAULT_BRIEFING_CONFIG,
    readResource,
} from '../../src/handlers/resources/index.js'
import { resolveProjectScope, resolveCommitGithub } from '../../src/handlers/resources/template-helpers.js'
import { updateConfigurationSchema } from '../../src/handlers/tools/admin/update_configuration.js'
import { wrapToolHandlerWithInterceptors } from '../../src/handlers/tools/arg-interceptions.js'
import { extractFuzzyEntryControlFlags } from '../../src/handlers/tools/codemode/json-entry-recovery.js'
import { resolveNestedControlFlags } from '../../src/handlers/tools/codemode/json-entry-scope.js'
import { createSecureDispatcher } from '../../src/handlers/tools/codemode/secure-dispatcher.js'
import {
    hasReadonlyAliasTrue,
    validateReadonlyAliasConflicts,
} from '../../src/handlers/tools/codemode/session-alias-conflicts.js'
import { notifyMutationSubscribers } from '../../src/server/mcp-server/tool-registration/register-tools-helpers.js'
import { ValidationError } from '../../src/types/errors.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { classifyUseTestDbKey, isUseTestDbKey } from '../../src/utils/use-test-db-key.js'
import { isRecord } from '../../src/utils/type-guards.js'

describe('Session Briefing Audit Round 5 Regressions', () => {
    let db: DatabaseAdapter
    let teamDb: DatabaseAdapter

    beforeEach(async () => {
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
    })

    it('P0-1: suppresses host context.github and process.cwd() across HTTP briefing, github/status, and commits/{n} when projectRegistry is empty', async () => {
        const httpRuntime = new ServerRuntime()
        httpRuntime.networkTransport = true

        const hostGithub = new GitHubIntegration(process.cwd())
        const getRepoInfoSpy = vi.spyOn(hostGithub, 'getRepoInfo')
        const getLocalGitStatusSpy = vi.spyOn(hostGithub, 'getLocalGitStatus')

        const bareHttpBriefing = await readResource(
            'memory://briefing',
            db,
            undefined,
            null,
            hostGithub,
            undefined,
            { ...DEFAULT_BRIEFING_CONFIG },
            httpRuntime
        )
        const text = String(bareHttpBriefing.data)
        expect(text).toContain('**local**')
        expect(text).not.toContain('memory-journal-mcp')
        expect(getRepoInfoSpy).not.toHaveBeenCalled()
        expect(getLocalGitStatusSpy).not.toHaveBeenCalled()

        const ghStatus = await readResource(
            'memory://github/status',
            db,
            undefined,
            null,
            hostGithub,
            undefined,
            { ...DEFAULT_BRIEFING_CONFIG },
            httpRuntime
        )
        expect(isRecord(ghStatus.data) && ghStatus.data['error']).toBe(
            'GitHub integration not available'
        )
        expect(getRepoInfoSpy).not.toHaveBeenCalled()

        const scope = resolveProjectScope(
            {
                db,
                github: hostGithub,
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                runtime: httpRuntime,
            },
            5
        )
        expect(scope.cwd).toBeUndefined()
        expect(
            resolveCommitGithub(
                {
                    db,
                    github: hostGithub,
                    briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                    runtime: httpRuntime,
                },
                scope
            )
        ).toBeUndefined()
    })

    it('P1-1: supports briefing_pr_count / briefingPrCount with briefing_prs priority, top-level-wins config unwrap, and camelCase normalization in update_configuration', () => {
        const intercepted = applyDomainToolInterceptions('update_configuration', [
            {
                tool_filter: 'starter',
                briefing_prs: 6,
                config: {
                    tool_filter: 'codemode',
                    briefing_prs: 2,
                    briefingEntries: 4,
                },
            },
        ])
        expect('args' in intercepted).toBe(true)
        const unwrapped = 'args' in intercepted ? intercepted.args[0] : undefined
        const parsed = updateConfigurationSchema.parse(unwrapped)
        expect(parsed.tool_filter).toBe('starter')
        expect(parsed.briefing_prs).toBe(6)
        expect(parsed.briefing_entries).toBe(4)

        const legacyOnly = updateConfigurationSchema.parse({ briefing_pr_count: 3 })
        expect(legacyOnly.briefing_prs).toBe(3)

        expect(() =>
            updateConfigurationSchema.parse({
                briefingPrs: 8,
                briefingPrCount: 2,
            })
        ).toThrow()

        const matchingCamelLegacyWithPrimary = updateConfigurationSchema.parse({
            briefingPrs: 8,
            briefingPrCount: 8,
        })
        expect(matchingCamelLegacyWithPrimary.briefing_prs).toBe(8)

        expect(() =>
            updateConfigurationSchema.parse({
                workspace_id: 'repo-a',
                workspaceId: 'repo-b',
            })
        ).toThrow()
    })

    it('P1-2: filters sub-threshold overflow session-summary rows in Latest so above-threshold commit-narratives are not displaced', () => {
        const lowSummary = db.createEntry({
            content: '## Accomplished\nOlder low-importance summary\n## Unfinished / Blocked\nNone\n## Context for Next Session\nNone\n## Commits\nNone',
            entryType: 'retrospective',
            tags: ['session-summary'],
            workspaceId: 'ws-r5',
            projectNumber: 5,
            impactScore: 0.0,
            trustScore: 0.0,
            validationStatus: 'failed',
        })
        const latestSummary = db.createEntry({
            content: '## Accomplished\nNewest summary\n## Unfinished / Blocked\nNone\n## Context for Next Session\nNone\n## Commits\nNone',
            entryType: 'retrospective',
            tags: ['session-summary'],
            workspaceId: 'ws-r5',
            projectNumber: 5,
            impactScore: 0.9,
            trustScore: 0.9,
            validationStatus: 'passed',
        })
        const highCommit = db.createEntry({
            content: 'feat(core): high-impact commit narrative',
            entryType: 'feature_implementation',
            tags: ['commit-narrative'],
            workspaceId: 'ws-r5',
            projectNumber: 5,
            impactScore: 0.95,
            trustScore: 0.95,
            validationStatus: 'passed',
        })
        const highDecision = db.createEntry({
            content: 'Architectural decision',
            entryType: 'project_decision',
            tags: ['architecture'],
            workspaceId: 'ws-r5',
            projectNumber: 5,
            impactScore: 0.95,
            trustScore: 0.95,
            validationStatus: 'passed',
        })

        const ctx = buildJournalContext(
            { db },
            {
                ...DEFAULT_BRIEFING_CONFIG,
                entryCount: 2,
                summaryCount: 1,
                commitCount: 5,
                briefingImportanceThreshold: 0.6,
            },
            5,
            'ws-r5'
        )
        expect(ctx.sessionSummaries?.map((s) => s.id)).toEqual([latestSummary.id])
        const latestIds = ctx.latestEntries.map((e) => e.id)
        expect(latestIds).toEqual([highDecision.id, highCommit.id])
        expect(latestIds).not.toContain(lowSummary.id)
    })

    it('P1-3: scopes memory://repo-map live anchors by defaultProjectNumber on shared workspaces', async () => {
        db.createEntry({
            content: 'Project 10 anchor on src/index.ts',
            entryType: 'project_decision',
            workspaceId: 'shared-ws',
            projectNumber: 10,
            anchors: [{ anchorPath: 'src/index.ts', anchorType: 'file' }],
        })
        db.createEntry({
            content: 'Project 20 anchor on package.json',
            entryType: 'project_decision',
            workspaceId: 'shared-ws',
            projectNumber: 20,
            anchors: [{ anchorPath: 'package.json', anchorType: 'file' }],
        })

        const mapRes = await readResource(
            'memory://repo-map',
            db,
            undefined,
            null,
            null,
            undefined,
            {
                ...DEFAULT_BRIEFING_CONFIG,
                defaultWorkspaceId: 'shared-ws',
                defaultProjectNumber: 10,
                allowedIoRoots: [process.cwd()],
            }
        )
        const md = String(mapRes.data)
        expect(md).toContain('Anchors: 1 active across 1 paths')
        expect(md).toMatch(/src\/ \([^\n]*📌 1/)
        expect(md).not.toMatch(/package\.json[^\n]*📌/)
    })

    it('P1-4: rejects >64-char over-padded control flags across execute-code aliases, >256-char JSON recovery, fuzzy recovery, and use_test_db dispatchers', async () => {
        const over65Readonly = `${'_'.repeat(57)}readonly`
        const over260Readonly = `${'_'.repeat(252)}readonly`
        const over65TestDb = `${'_'.repeat(56)}use_test_db`

        const aliasObj: Record<string, unknown> = {
            code: 'return 1;',
            [over65Readonly]: true,
        }
        normalizeExecuteCodeAliases(aliasObj)
        expect(aliasObj['readonly']).toBeUndefined()
        expect(aliasObj[over65Readonly]).toBe(true)

        expect(() => resolveNestedControlFlags({ [over260Readonly]: true })).toThrow(ValidationError)
        expect(() =>
            extractFuzzyEntryControlFlags(
                `mj.core.createEntry({ content: "hi", ${over65Readonly}: true })`
            )
        ).toThrow(ValidationError)
        expect(() =>
            hasReadonlyAliasTrue({ code: 'return 1;' }, { [over65Readonly]: true })
        ).toThrow(ValidationError)
        expect(() =>
            validateReadonlyAliasConflicts({ code: 'return 1;' }, { [over65Readonly]: true })
        ).toThrow(ValidationError)

        expect(classifyUseTestDbKey(over65TestDb)).toBe('overpadded')
        expect(isUseTestDbKey(over65TestDb)).toBe(false)

        const wrapped = wrapToolHandlerWithInterceptors('get_recent_entries', () => ({
            success: true,
        }))
        const argRes = await wrapped({ [over65TestDb]: true })
        expect(isRecord(argRes) && argRes['success']).toBe(false)

        const dispatch = createSecureDispatcher({
            tools: [
                {
                    name: 'get_recent_entries',
                    title: 'Recent',
                    description: 'Recent',
                    group: 'core',
                    annotations: { readOnlyHint: true },
                    handler: () => ({ success: true }),
                },
            ],
            sessionContext: { db },
            projectId: 5,
            workspaceId: 'ws-r5',
            autoVersion: false,
            dryRun: false,
        })
        const rpcRes = await dispatch('get_recent_entries', { [over65TestDb]: true })
        expect(isRecord(rpcRes) && rpcRes['success']).toBe(false)
    })

    it('P2-1 & P2-2: normalizes analytics_snapshots UTC timestamps and aligns direct MCP subscription notifications', () => {
        const rawSqlite = new Database(':memory:')
        try {
            rawSqlite.exec(`
                CREATE TABLE analytics_snapshots (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    snapshot_type TEXT NOT NULL,
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                    data TEXT NOT NULL
                );
            `)
            const id1 = saveAnalyticsSnapshot(rawSqlite, 'digest', { summary: 'iso' }, 'ws-snap')
            expect(id1).toBeGreaterThan(0)
            rawSqlite
                .prepare(
                    `INSERT INTO analytics_snapshots (snapshot_type, data, created_at) VALUES (?, ?, ?)`
                )
                .run('digest:ws-snap', JSON.stringify({ summary: 'legacy-utc' }), '2099-12-31 23:59:59')

            const latest = getLatestAnalyticsSnapshot(rawSqlite, 'digest', 'ws-snap')
            expect(latest?.createdAt).toBe('2099-12-31T23:59:59Z')
            expect(latest?.data['summary']).toBe('legacy-utc')
        } finally {
            rawSqlite.close()
        }

        const notified: string[] = []
        const mockSubMgr = {
            notifyResourceUpdated: (uri: string): Promise<void> => {
                notified.push(uri)
                return Promise.resolve()
            },
        }

        notifyMutationSubscribers(
            'run_auto_prune',
            { dry_run: true, target: 'both' },
            { success: true, simulated: true },
            mockSubMgr
        )
        expect(notified).toEqual([])

        notifyMutationSubscribers(
            'create_entry',
            { share_with_team: true },
            { success: true, sharedWithTeam: true },
            mockSubMgr
        )
        expect(notified).toEqual([
            'memory://briefing',
            'memory://recent',
            'memory://significant',
            'memory://graph',
            'memory://staleness',
            'memory://insights/digest',
            'memory://team/recent',
            'memory://team/statistics',
            'memory://insights/team-collaboration',
        ])
    })
})
