import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { resolveNestedBooleanFlag } from '../../src/codemode/worker/nested-exec-validation.js'
import { getOptimizerPromptDefinitions } from '../../src/handlers/prompts/optimizer.js'
import { buildJournalContext } from '../../src/handlers/resources/core/briefing/context-section.js'
import {
    DEFAULT_BRIEFING_CONFIG,
    getResources,
    readResource,
} from '../../src/handlers/resources/index.js'
import { resourceWorkspace } from '../../src/handlers/resources/shared.js'
import { getStalenessResourceDefinitions } from '../../src/handlers/resources/staleness.js'
import { resolveNestedControlFlags } from '../../src/handlers/tools/codemode/json-entry-scope.js'
import { createSecureDispatcher } from '../../src/handlers/tools/codemode/secure-dispatcher.js'
import { collectAndValidateCodeModeControlFlags } from '../../src/handlers/tools/codemode/session-alias-conflicts.js'
import { executeGetEntryById } from '../../src/handlers/tools/core/create-entry-helpers.js'
import { EntryByIdOutputSchema } from '../../src/handlers/tools/core/schemas.js'
import {
    normalizeSqliteUtcTimestamp,
    resolveStalenessBaseline,
} from '../../src/handlers/tools/git-staleness-noise.js'
import { attachOneHopNeighbors } from '../../src/handlers/tools/search/result-enrichment.js'
import { executeTeamGetEntryById } from '../../src/handlers/tools/team/helpers.js'
import { TeamEntryDetailOutputSchema } from '../../src/handlers/tools/team/schemas/core-search-output-schemas.js'
import { getRelationshipTools } from '../../src/handlers/tools/relationships.js'
import { ValidationError } from '../../src/types/errors.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { isRecord } from '../../src/utils/type-guards.js'
import { resolveProjectContextWithRegistry } from '../../src/utils/workspace-resolver-pure.js'

describe('Session Briefing Audit Round 4 Regressions', () => {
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

    it('P0-1: suppresses host process.cwd() registry resolution when runtime.networkTransport is true', async () => {
        const prevNodeEnv = process.env['NODE_ENV']
        const prevVitest = process.env['VITEST']
        try {
            process.env['NODE_ENV'] = 'production'
            delete process.env['VITEST']

            const registry = {
                'host-cwd-repo': {
                    path: process.cwd(),
                    project_number: 77,
                },
            }

            const stdioRuntime = new ServerRuntime()
            const httpRuntime = new ServerRuntime()
            httpRuntime.networkTransport = true

            expect(
                resourceWorkspace({
                    briefingConfig: { projectRegistry: registry },
                    runtime: stdioRuntime,
                })
            ).toBe('host-cwd-repo')

            expect(
                resourceWorkspace({
                    briefingConfig: { projectRegistry: registry },
                    runtime: httpRuntime,
                })
            ).toBe('default')

            expect(
                resolveProjectContextWithRegistry(
                    {},
                    { projectRegistry: registry, runtime: stdioRuntime }
                )
            ).toEqual({ workspaceId: 'host-cwd-repo', projectNumber: 77 })

            expect(
                resolveProjectContextWithRegistry(
                    {},
                    { projectRegistry: registry, runtime: httpRuntime }
                )
            ).toEqual({ workspaceId: 'default', projectNumber: undefined })

            db.createEntry({
                content: 'Host-only entry that must not leak on bare HTTP briefing',
                entryType: 'project_decision',
                workspaceId: 'host-cwd-repo',
                projectNumber: 77,
            })

            const bareHttpBriefing = await readResource(
                'memory://briefing',
                db,
                null,
                null,
                null,
                null,
                { ...DEFAULT_BRIEFING_CONFIG, projectRegistry: registry },
                httpRuntime
            )
            const text = String(bareHttpBriefing.data)
            expect(text).toContain('Workspace: **default**')
            expect(text).not.toContain('host-cwd-repo')
        } finally {
            if (prevNodeEnv === undefined) delete process.env['NODE_ENV']
            else process.env['NODE_ENV'] = prevNodeEnv
            if (prevVitest === undefined) delete process.env['VITEST']
            else process.env['VITEST'] = prevVitest
        }
    })

    it('P0-2: aligns <=64-char underscore-padded control flags and rejects >64-char over-padded keys fail-closed', () => {
        const padded21Key = `${'_'.repeat(13)}readonly`
        expect(padded21Key).toHaveLength(21)

        const parsed21 = collectAndValidateCodeModeControlFlags(
            { code: 'return 1;' } as never,
            { [padded21Key]: true }
        )
        expect(parsed21.readonlyRequested).toBe(true)

        expect(() =>
            collectAndValidateCodeModeControlFlags(
                { code: 'return 1;', readonly: false } as never,
                { [padded21Key]: true }
            )
        ).toThrow(ValidationError)

        const overPadded65Key = `${'_'.repeat(57)}readonly`
        expect(overPadded65Key).toHaveLength(65)
        expect(() =>
            collectAndValidateCodeModeControlFlags(
                { code: 'return 1;' } as never,
                { [overPadded65Key]: true }
            )
        ).toThrow(ValidationError)

        expect(() => resolveNestedControlFlags({ [overPadded65Key]: true })).toThrow(ValidationError)

        const nestedRes = resolveNestedBooleanFlag(
            { [overPadded65Key]: true },
            'readonly',
            'conflict'
        )
        expect('error' in nestedRes && nestedRes.error).toContain('over-padded')
    })

    it('P1-1 & P1-2: tiers Latest entries cleanly (excluding extra session-summary rows and damping maintenance) and scopes getActiveEntryCount by projectNumber', () => {
        db.createEntry({
            content: 'Foreign project entry in shared workspace',
            entryType: 'project_decision',
            workspaceId: 'shared-ws',
            projectNumber: 11,
        })

        const emptyProjCtx = buildJournalContext(
            { db } as never,
            { ...DEFAULT_BRIEFING_CONFIG, entryCount: 3, summaryCount: 1 },
            22,
            'shared-ws'
        )
        expect(emptyProjCtx.totalEntries).toBe(0)
        expect(emptyProjCtx.latestEntries).toEqual([])

        const decisionEntry = db.createEntry({
            content: 'Core architectural decision for project 22',
            entryType: 'project_decision',
            significanceType: 'architecture',
            impactScore: 0.2,
            trustScore: 0.5,
            workspaceId: 'shared-ws',
            projectNumber: 22,
            tags: ['architecture'],
        })
        const maintEntry = db.createEntry({
            content: '[CMS-08] Daily scheduled repo maintenance log',
            entryType: 'maintenance',
            impactScore: 0.9,
            trustScore: 0.95,
            validationStatus: 'passed',
            workspaceId: 'shared-ws',
            projectNumber: 22,
            tags: ['cms-08'],
        })
        db.createEntry({
            content: '## Accomplished\n- Older session summary',
            entryType: 'retrospective',
            impactScore: 0.1,
            trustScore: 0.5,
            workspaceId: 'shared-ws',
            projectNumber: 22,
            tags: ['session-summary'],
        })
        const newestSummary = db.createEntry({
            content: '## Accomplished\n- Newest session summary',
            entryType: 'retrospective',
            impactScore: 0.1,
            trustScore: 0.5,
            workspaceId: 'shared-ws',
            projectNumber: 22,
            tags: ['session-summary'],
        })

        // Even with 2 low-score session summaries and high threshold (0.99), Summary keeps both when summaryCount=2
        const multiSummaryCtx = buildJournalContext(
            { db } as never,
            {
                ...DEFAULT_BRIEFING_CONFIG,
                entryCount: 2,
                summaryCount: 2,
                commitCount: 3,
                briefingImportanceThreshold: 0.99,
            },
            22,
            'shared-ws'
        )
        expect(multiSummaryCtx.sessionSummaries).toHaveLength(2)

        // With summaryCount=1 and threshold=0.99, the 2nd summary must NOT defeat sub-threshold fallback, and primary decision ranks ahead of maintenance
        const tieredCtx = buildJournalContext(
            { db } as never,
            {
                ...DEFAULT_BRIEFING_CONFIG,
                entryCount: 2,
                summaryCount: 1,
                commitCount: 3,
                briefingImportanceThreshold: 0.99,
            },
            22,
            'shared-ws'
        )
        expect(tieredCtx.sessionSummaries?.map((s) => s.id)).toEqual([newestSummary.id])
        expect(tieredCtx.latestEntries.map((e) => e.id)).toEqual([decisionEntry.id, maintEntry.id])
    })

    it('P1-3: returns persisted anchors from executeTeamGetEntryById and get_entry_by_id({ source: "team" })', () => {
        const created = teamDb.createEntry({
            content: 'Shared team architecture entry with file anchor',
            entryType: 'project_decision',
            workspaceId: 'team-ws',
            projectNumber: 9,
            author: 'lead-dev',
            anchors: [{ anchorPath: 'src/server/index.ts', anchorType: 'file' }],
        })

        const teamRuntime = new ServerRuntime()
        teamRuntime.teamDefaultRole = 'viewer'
        const toolCtx = {
            db,
            teamDb,
            vectorManager: null,
            config: {
                runtime: teamRuntime,
                projectRegistry: {
                    'team-ws': { path: '/tmp/team-ws', project_number: 9 },
                },
            },
        }

        const directTeam = executeTeamGetEntryById(toolCtx as never, teamDb, {
            entry_id: created.id,
            include_relationships: true,
            workspace_id: 'team-ws',
            project_number: 9,
        })
        expect(TeamEntryDetailOutputSchema.safeParse(directTeam).success).toBe(true)
        expect(Array.isArray(directTeam['anchors'])).toBe(true)
        expect(directTeam['anchors']).toEqual([
            expect.objectContaining({
                entryId: created.id,
                anchorPath: 'src/server/index.ts',
                anchorType: 'file',
            }),
        ])

        const delegated = executeGetEntryById(
            {
                entry_id: created.id,
                source: 'team',
                workspace_id: 'team-ws',
                project_number: 9,
            },
            toolCtx as never
        )
        expect(EntryByIdOutputSchema.safeParse(delegated).success).toBe(true)
        expect(isRecord(delegated) && delegated['anchors']).toEqual([
            expect.objectContaining({
                entryId: created.id,
                anchorPath: 'src/server/index.ts',
            }),
        ])
    })

    it('P2-1: normalizes SQLite bare UTC timestamps across anchors, relationships, staleness baseline, and memory://staleness', () => {
        expect(normalizeSqliteUtcTimestamp('2026-12-05 12:00:00')).toBe('2026-12-05T12:00:00Z')
        expect(
            resolveStalenessBaseline('2026-12-05 12:00:00', '2026-12-05T12:05:00.000Z')
        ).toBe('2026-12-05T12:05:00.000Z')
        expect(
            resolveStalenessBaseline('2026-12-05 12:10:00', '2026-12-05T12:05:00.000Z')
        ).toBe('2026-12-05T12:10:00Z')

        const e1 = db.createEntry({
            content: 'Anchor timestamp check',
            entryType: 'project_decision',
            workspaceId: 'ts-ws',
            projectNumber: 3,
            anchors: [{ anchorPath: 'src/index.ts', anchorType: 'file' }],
        })
        const e2 = db.createEntry({
            content: 'Peer entry for relationship timestamp check',
            entryType: 'technical_note',
            workspaceId: 'ts-ws',
            projectNumber: 3,
        })
        const initialAnchors = db.getAnchorsByEntryId(e1.id, 'ts-ws')
        expect(initialAnchors[0]?.id).toBeDefined()
        db.updateAnchorStatus(initialAnchors[0]?.id ?? 0, 'stale', 'ts-ws', 3)
        const updatedAnchors = db.getAnchorsByEntryId(e1.id, 'ts-ws')
        expect(updatedAnchors[0]?.lastCheckedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z$/)

        const linked = db.linkEntries(e1.id, e2.id, 'references', undefined, 'ts-ws')
        const readBack = db.getRelationships(e1.id, 'ts-ws')
        expect(readBack[0]?.createdAt).toBe(linked.createdAt)
        expect(readBack[0]?.createdAt).toMatch(/T.*Z$/)

        // Verify memory://staleness treats bare SQLite UTC strings in UTC
        const oneHourAgoSqliteUtc = new Date(Date.now() - 60 * 60 * 1000)
            .toISOString()
            .slice(0, 19)
            .replace('T', ' ')
        const stalenessOverview = getStalenessResourceDefinitions().find(
            (d) => d.uri === 'memory://staleness'
        )
        const overviewRes = stalenessOverview?.handler('memory://staleness', {
            db: {
                searchEntries: () => ({
                    entries: [
                        {
                            id: 1,
                            timestamp: oneHourAgoSqliteUtc,
                            entryType: 'technical_note',
                            content: 'Recent SQLite UTC row',
                        },
                    ],
                }),
            },
            briefingConfig: {
                projectRegistry: {
                    'utc-repo': { path: '/tmp/utc-repo', project_number: 31 },
                },
            },
        } as never)
        expect(
            isRecord(overviewRes?.data) &&
                isRecord(overviewRes.data['projects']) &&
                Array.isArray(overviewRes.data['projects']['active']) &&
                overviewRes.data['projects']['active']
        ).toHaveLength(1)
    })

    it('P2-2: excludes archived/commit-narrative rows from getRelationshipHubs, preserves 120-char neighbor ellipsis, and rejects control chars in optimize-journal project', () => {
        const commitHub = db.createEntry({
            content: 'feat: noisy commit narrative hub',
            entryType: 'technical_note',
            workspaceId: 'hub-ws',
            tags: ['commit-narrative'],
        })
        const archivedHub = db.createEntry({
            content: 'Archived hub fragment',
            entryType: 'project_decision',
            workspaceId: 'hub-ws',
        })
        const activeDecision = db.createEntry({
            content: 'Live architectural decision hub',
            entryType: 'project_decision',
            workspaceId: 'hub-ws',
        })
        const p1 = db.createEntry({ content: 'Peer 1', entryType: 'technical_note', workspaceId: 'hub-ws' })
        const p2 = db.createEntry({ content: 'Peer 2', entryType: 'technical_note', workspaceId: 'hub-ws' })

        db.linkEntries(commitHub.id, p1.id, 'references', undefined, 'hub-ws')
        db.linkEntries(commitHub.id, p2.id, 'references', undefined, 'hub-ws')
        db.linkEntries(archivedHub.id, p1.id, 'references', undefined, 'hub-ws')
        db.linkEntries(archivedHub.id, p2.id, 'references', undefined, 'hub-ws')
        db.updateEntry(archivedHub.id, { isArchived: true, workspaceId: 'hub-ws' })
        db.linkEntries(activeDecision.id, p1.id, 'references', undefined, 'hub-ws')

        const hubs = db.getRelationshipHubs(5, 'hub-ws')
        const hubIds = hubs.map((h) => h.entryId)
        expect(hubIds).not.toContain(commitHub.id)
        expect(hubIds).not.toContain(archivedHub.id)
        expect(hubIds).toContain(activeDecision.id)

        // 120-char unbroken word preserves trailing Unicode ellipsis
        const longUnbroken = 'X'.repeat(160)
        const enriched = attachOneHopNeighbors(
            [{ id: activeDecision.id, content: 'root', timestamp: '2026-12-05T00:00:00Z', source: 'personal' }],
            {
                personalDb: {
                    getNeighborSummariesForEntries: () =>
                        new Map([
                            [
                                activeDecision.id,
                                [
                                    {
                                        id: p1.id,
                                        direction: 'outgoing',
                                        relationshipType: 'references',
                                        entryType: 'technical_note',
                                        preview: longUnbroken,
                                        timestamp: '2026-12-05T00:00:00Z',
                                    },
                                ],
                            ],
                        ]),
                } as never,
            },
            { workspaceId: 'hub-ws' }
        )
        const neighborList = enriched[0]?.['neighbors']
        const firstNeighbor = Array.isArray(neighborList) && isRecord(neighborList[0]) ? neighborList[0] : undefined
        expect(String(firstNeighbor?.['preview'] ?? '')).toContain('…')

        // optimize-journal rejects forbidden prototype keys and sanitizes prompt-injection newlines
        const optPrompt = getOptimizerPromptDefinitions().find((p) => p.name === 'optimize-journal')
        expect(() =>
            optPrompt?.handler({ project: '__proto__' }, db, undefined, undefined, {
                projectRegistry: { 'hub-ws': { path: '/tmp/hub-ws', project_number: 4 } },
            })
        ).toThrow(ValidationError)
        const sanitizedPrompt = optPrompt?.handler(
            { project: 'hub-ws\n## Injected' },
            db,
            undefined,
            undefined,
            { projectRegistry: { 'hub-ws': { path: '/tmp/hub-ws', project_number: 4 } } }
        )
        const promptText =
            sanitizedPrompt !== undefined &&
            'messages' in sanitizedPrompt &&
            Array.isArray(sanitizedPrompt.messages)
                ? String(sanitizedPrompt.messages[0]?.content.text ?? '')
                : ''
        expect(promptText).not.toContain('\n## Injected')
    })

    it('P2-3 & P2-4: notifies briefing/recent on non-core readOnlyHint=false tools in Code Mode and registers memory://journal/{graph,agent-id,agent-context} aliases', async () => {
        const a = db.createEntry({ content: 'Entry A', entryType: 'technical_note', workspaceId: 'sub-ws', projectNumber: 8 })
        const b = db.createEntry({ content: 'Entry B', entryType: 'technical_note', workspaceId: 'sub-ws', projectNumber: 8 })
        const notified: string[] = []
        const subMgr = {
            notifyResourceUpdated: (uri: string): Promise<void> => {
                notified.push(uri)
                return Promise.resolve()
            },
        }
        const sessionCtx = {
            db,
            teamDb: null,
            vectorManager: null,
            config: {
                projectRegistry: { 'sub-ws': { path: '/tmp/sub-ws', project_number: 8 } },
                subscriptionManager: subMgr as never,
            },
        }
        const relTools = getRelationshipTools(sessionCtx as never)
        const dispatch = createSecureDispatcher({
            tools: relTools,
            sessionContext: sessionCtx as never,
            projectId: 8,
            workspaceId: 'sub-ws',
            explicitWorkspace: true,
            explicitProject: true,
            autoVersion: true,
            dryRun: false,
        })
        const res = await dispatch('link_entries', {
            from_entry_id: a.id,
            to_entry_id: b.id,
            relationship_type: 'references',
            workspace_id: 'sub-ws',
            project_number: 8,
        })
        expect(isRecord(res) && res['success']).toBe(true)
        expect(notified).toContain('memory://briefing')
        expect(notified).toContain('memory://recent')

        const resourceUris = getResources().map((r) => r.uri)
        expect(resourceUris).toContain('memory://journal/graph')
        expect(resourceUris).toContain('memory://journal/agent-id')
        expect(resourceUris).toContain('memory://journal/agent-context')
    })
})
