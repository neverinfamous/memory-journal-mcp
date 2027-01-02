import { Command } from 'commander'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { analyticsInsightsAction } from '../../src/cli/commands/analytics.js'
import { visualizeAction } from '../../src/cli/commands/visualize.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { getAnalyticsPromptDefinitions } from '../../src/handlers/prompts/analytics.js'
import { callTool } from '../../src/handlers/tools/index.js'
import { buildRelationshipMermaid } from '../../src/handlers/tools/relationship-mermaid.js'
import { getCallerIdentity } from '../../src/handlers/tools/team/rbac.js'
import type { ToolHandlerConfig } from '../../src/types/index.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'

const origEncryptionKey = process.env['DB_ENCRYPTION_KEY']
const origDbPath = process.env['DB_PATH']
const cleanupDirs: string[] = []

afterEach(() => {
    vi.restoreAllMocks()
    if (origEncryptionKey === undefined) delete process.env['DB_ENCRYPTION_KEY']
    else process.env['DB_ENCRYPTION_KEY'] = origEncryptionKey
    if (origDbPath === undefined) delete process.env['DB_PATH']
    else process.env['DB_PATH'] = origDbPath
    while (cleanupDirs.length > 0) {
        const dir = cleanupDirs.pop()
        if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true })
    }
})

async function createMemoryAdapter(): Promise<DatabaseAdapter> {
    process.env['DB_ENCRYPTION_KEY'] = ''
    const db = new DatabaseAdapter(':memory:')
    await db.initialize()
    return db
}

function makeTempDir(): string {
    const dir = path.join(os.tmpdir(), `mj-rel-mermaid-${randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    cleanupDirs.push(dir)
    return dir
}

const REGISTRY_CONFIG: ToolHandlerConfig = {
    runtime: new ServerRuntime(),
    projectRegistry: {
        'repo-a': { path: '/repos/repo-a', project_number: 5 },
        'repo-b': { path: '/repos/repo-b', project_number: 16 },
    },
}

describe('Shared Mermaid Builder, Pre-LIMIT cross_workspace_only Modes 1-3, CLI & Briefing Isolation', () => {
    it('preserves single-workspace byte-for-byte parity across MCP first-line and CLI raw-slice modes and renders sanitized multi-workspace subgraphs', () => {
        const single = buildRelationshipMermaid(
            {
                nodes: [
                    {
                        id: 1,
                        label: 'Node 1',
                        group: 'technical_note',
                        metadata: {
                            content: 'Line1\r\n```js\r\n[demo] "q" & <tag>',
                            is_personal: false,
                            workspace_id: 'repo-a',
                        },
                    },
                    {
                        id: 2,
                        label: 'Node 2',
                        group: 'bug_fix',
                        metadata: { content: 'Peer', is_personal: true, workspace_id: 'repo-a' },
                    },
                ],
                edges: [{ from: 1, to: 2, type: 'resolved' }],
            },
            { previewMode: 'raw-slice' }
        )
        expect(single).not.toContain('subgraph ')
        expect(single).toContain('(demo)')
        expect(single).toContain('&amp; &lt;tag&gt;')
        expect(single).toContain('E1 ==>|resolved| E2')

        const firstLineHtml = buildRelationshipMermaid({
            nodes: [
                {
                    id: '1;bad',
                    label: 'Node 1',
                    group: 'technical_note<script>',
                    metadata: { content: 'Hi <img src=x onerror=alert(1)> & ok' },
                },
            ],
            edges: [],
        })
        expect(firstLineHtml).toContain('E1_bad[')
        expect(firstLineHtml).toContain('Hi &lt;img src=x onerror=alert(1)&gt; &amp; ok')
        expect(firstLineHtml).toContain('technical_note&lt;scrip')
        expect(firstLineHtml).not.toContain('<script>')

        const oscAndBackslash = buildRelationshipMermaid(
            {
                nodes: [
                    {
                        id: 99,
                        label: 'Trailing\\',
                        group: 'note\\',
                        metadata: { content: 'A\u2028B\x1B]8;;https://evil.example\x07Link\x1B]8;;\x07', workspace_id: 'ws-a\\' },
                    },
                    {
                        id: 100,
                        label: 'Peer',
                        group: 'note',
                        metadata: { content: 'Peer', workspace_id: 'ws-b' },
                    },
                ],
                edges: [{ from: 99, to: 100, type: 'ref\u2029edge' }],
            },
            { previewMode: 'raw-slice', stripText: (s) => s }
        )
        expect(oscAndBackslash).not.toContain('\u2028')
        expect(oscAndBackslash).not.toContain('\u2029')
        expect(oscAndBackslash).not.toContain('\\"]')

        const multi = buildRelationshipMermaid({
            nodes: [
                {
                    id: 10,
                    label: 'Node 10',
                    group: 'project_decision',
                    metadata: {
                        content: 'Hostile workspace label',
                        is_personal: false,
                        workspace_id: 'zeta" [inject]; `end`',
                    },
                },
                {
                    id: 20,
                    label: 'Node 20',
                    group: 'feature_implementation',
                    metadata: {
                        content: 'Clean workspace',
                        is_personal: false,
                        workspace_id: 'alpha-repo',
                    },
                },
            ],
            edges: [{ from: 20, to: 10, type: 'implements' }],
        })
        const subgraphs = [...multi.matchAll(/subgraph (ws_[0-9a-f]{12})\["([^"]+)"\]/g)]
        expect(subgraphs).toHaveLength(2)
        // Sorted deterministically by workspace_id ASC ('alpha-repo' before 'zeta...')
        expect(subgraphs[0]?.[2]).toBe('alpha-repo')
        expect(subgraphs[1]?.[2]).not.toContain('"')
        expect(subgraphs[1]?.[2]).not.toContain('[')
        expect(subgraphs[1]?.[2]).not.toContain(';')
        expect(subgraphs[1]?.[2]).not.toContain('`')
        // Edge and style declarations remain outside subgraph blocks
        const lastEndIdx = multi.lastIndexOf('    end\n')
        expect(multi.indexOf('E20 ==>|implements| E10')).toBeGreaterThan(lastEndIdx)
        expect(multi.indexOf('style E10')).toBeGreaterThan(lastEndIdx)
    })

    it('filters cross_workspace_only ahead of LIMIT across Mode 1 (BFS), Mode 2 (tags), and Mode 3 (recent) and enriches projectName', async () => {
        const db = await createMemoryAdapter()
        try {
            const root = db.createEntry({
                content: 'Root node in repo-a',
                workspaceId: 'repo-a',
                projectNumber: 5,
                tags: ['bridge-tag'],
            })
            const foreignBridge = db.createEntry({
                content: 'Bridge target in repo-b',
                workspaceId: 'repo-b',
                projectNumber: 16,
                tags: ['bridge-tag'],
            })
            db.linkEntries(root.id, foreignBridge.id, 'implements', undefined, 'repo-a', {
                targetWorkspaceId: 'repo-b',
            })

            // Add 10 newer same-workspace neighbors & linked tagged pairs that would otherwise starve limit: 4
            for (let i = 0; i < 10; i++) {
                const n1 = db.createEntry({
                    content: `Same-ws neighbor A-${String(i)}`,
                    workspaceId: 'repo-a',
                    projectNumber: 5,
                    tags: ['bridge-tag'],
                })
                const n2 = db.createEntry({
                    content: `Same-ws neighbor B-${String(i)}`,
                    workspaceId: 'repo-a',
                    projectNumber: 5,
                    tags: ['bridge-tag'],
                })
                db.linkEntries(root.id, n1.id, 'references', undefined, 'repo-a')
                db.linkEntries(n1.id, n2.id, 'references', undefined, 'repo-a')
            }

            // Mode 1: entry_id BFS with limit: 4 finds the cross-workspace bridge despite 10 same-ws neighbors (F7)
            const mode1 = (await callTool(
                'visualize_relationships',
                {
                    entry_id: root.id,
                    workspace_id: '*',
                    cross_workspace_only: true,
                    limit: 4,
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(mode1['relationship_count']).toBe(1)
            const mode1Nodes = mode1['nodes'] as {
                id: number
                metadata: Record<string, unknown>
            }[]
            expect(mode1Nodes.map((n) => n.id).sort((a, b) => a - b)).toEqual([
                root.id,
                foreignBridge.id,
            ])
            const repoBNode = mode1Nodes.find((n) => n.id === foreignBridge.id)!
            expect(repoBNode.metadata['workspace_id']).toBe('repo-b')
            expect(repoBNode.metadata['project_number']).toBe(16)
            expect(repoBNode.metadata['projectName']).toBe('repo-b')
            expect(String(mode1['mermaid'])).toContain('subgraph ws_')

            // Mode 2: tags filter with limit: 4 selects the older cross-workspace bridge endpoints ahead of 20 newer same-ws tagged nodes
            const mode2 = (await callTool(
                'visualize_relationships',
                {
                    tags: ['bridge-tag'],
                    workspace_id: '*',
                    cross_workspace_only: true,
                    limit: 4,
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(mode2['relationship_count']).toBe(1)
            expect(mode2['entry_count']).toBe(2)

            // Mode 3: recent linked entries with limit: 4 selects the cross-workspace bridge ahead of 10 newer same-ws edges
            const mode3 = (await callTool(
                'visualize_relationships',
                {
                    workspace_id: '*',
                    cross_workspace_only: true,
                    limit: 4,
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            expect(mode3['relationship_count']).toBe(1)
            expect(mode3['entry_count']).toBe(2)

            // Fail-closed validation on source: 'team', concrete workspace_id, or project_number (F17)
            for (const badParams of [
                { workspace_id: '*', cross_workspace_only: true, source: 'team' },
                { workspace_id: 'repo-a', cross_workspace_only: true },
                { workspace_id: '*', project_number: 5, cross_workspace_only: true },
            ]) {
                const rejected = (await callTool(
                    'visualize_relationships',
                    badParams,
                    db,
                    undefined,
                    undefined,
                    REGISTRY_CONFIG
                )) as Record<string, unknown>
                expect(rejected['success']).toBe(false)
                expect(rejected['code']).toBe('VALIDATION_ERROR')
            }

            // Briefing / single-workspace graph isolation invariant: repo-a graph & search neighbors never leak repo-b
            const repoAGraphRels = db.getRecentGraphRelationships(20, 'repo-a')
            for (const rel of repoAGraphRels) {
                expect(rel.from_entry_id).not.toBe(foreignBridge.id)
                expect(rel.to_entry_id).not.toBe(foreignBridge.id)
            }
            const searchRes = (await callTool(
                'search_entries',
                {
                    query: 'Root node',
                    workspace_id: 'repo-a',
                    include_neighbors: true,
                },
                db,
                undefined,
                undefined,
                REGISTRY_CONFIG
            )) as Record<string, unknown>
            const entries = searchRes['entries'] as Record<string, unknown>[]
            const neighbors = (entries[0]?.['neighbors'] ?? []) as { id: number }[]
            expect(neighbors.some((n) => n.id === foreignBridge.id)).toBe(false)
        } finally {
            db.close()
        }
    })

    it('supports CLI visualize --cross-workspace-only auto-wildcard and gates CLI analytics insights cross-workspace signals against --team (F13, F15)', async () => {
        const tmpDir = makeTempDir()
        const personalDbPath = path.join(tmpDir, 'personal.db')
        const teamDbPath = path.join(tmpDir, 'team.db')
        process.env['DB_ENCRYPTION_KEY'] = ''
        process.env['DB_PATH'] = personalDbPath

        const db = new DatabaseAdapter(personalDbPath)
        await db.initialize()
        try {
            const a = db.createEntry({
                content: 'CLI alpha bridge',
                workspaceId: 'repo-a',
                projectNumber: 1,
                sessionId: 'cli-shared-sess',
            })
            const b = db.createEntry({
                content: 'CLI beta bridge',
                workspaceId: 'repo-b',
                projectNumber: 2,
                sessionId: 'cli-shared-sess',
            })
            const a2 = db.createEntry({
                content: 'CLI alpha local',
                workspaceId: 'repo-a',
                projectNumber: 1,
            })
            db.linkEntries(a.id, b.id, 'resolved', undefined, 'repo-a', {
                targetWorkspaceId: 'repo-b',
            })
            db.linkEntries(a.id, a2.id, 'references', undefined, 'repo-a')
        } finally {
            db.close()
        }

        const callerAuthor = getCallerIdentity()
        const tDb = new DatabaseAdapter(teamDbPath)
        await tDb.initialize()
        try {
            tDb.addTeamMember(callerAuthor, 'admin')
            tDb.createEntry({
                content: 'Team alpha',
                workspaceId: 'repo-a',
                projectNumber: 1,
                author: callerAuthor,
                sessionId: 'team-sess-1',
            })
            tDb.createEntry({
                content: 'Team beta',
                workspaceId: 'repo-b',
                projectNumber: 2,
                author: callerAuthor,
                sessionId: 'team-sess-1',
            })
        } finally {
            tDb.close()
        }

        // 1. CLI visualize --cross-workspace-only without --workspace auto-selects '*' and renders subgraphs
        const visChunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => {
            visChunks.push(typeof c === 'string' ? c : Buffer.from(c).toString())
            return true
        })
        const visCmd = new Command('visualize')
        vi.spyOn(visCmd, 'getOptionValueSource').mockReturnValue(undefined)
        await visualizeAction({ db: personalDbPath, crossWorkspaceOnly: true }, visCmd)
        const visOut = visChunks.join('')
        expect(visOut).toContain('subgraph ws_')
        expect(visOut).toContain('["repo-a"]')
        expect(visOut).toContain('["repo-b"]')
        expect(visOut).toContain('E1 ==>|resolved| E2')
        expect(visOut).not.toContain('E3[')

        // 2. CLI analytics insights --workspace "*" on Personal DB includes crossProjectBridges & crossSessionBridges
        const personalChunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => {
            personalChunks.push(typeof c === 'string' ? c : Buffer.from(c).toString())
            return true
        })
        const insightsCmd = new Command('insights')
        vi.spyOn(insightsCmd, 'getOptionValueSource').mockReturnValue('cli')
        await analyticsInsightsAction(
            { db: personalDbPath, workspace: '*', json: true },
            insightsCmd
        )
        const personalInsights = JSON.parse(personalChunks.join('')) as Record<string, unknown>
        expect(Array.isArray(personalInsights['crossProjectBridges'])).toBe(true)
        expect(Array.isArray(personalInsights['crossSessionBridges'])).toBe(true)

        // 3. CLI analytics insights --team --workspace "*" NEVER leaks cross-workspace signals (F13)
        const teamChunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => {
            teamChunks.push(typeof c === 'string' ? c : Buffer.from(c).toString())
            return true
        })
        await analyticsInsightsAction(
            {
                db: personalDbPath,
                teamDb: teamDbPath,
                team: true,
                teamAdmin: callerAuthor,
                workspace: '*',
                json: true,
            },
            insightsCmd
        )
        const teamInsights = JSON.parse(teamChunks.join('')) as Record<string, unknown>
        expect(teamInsights['crossProjectBridges']).toBeUndefined()
        expect(teamInsights['crossSessionBridges']).toBeUndefined()
        expect(teamInsights['sharedTags']).toBeUndefined()
    })

    it('appends cross-project hint only to prepare-retro and weekly-digest prompts', async () => {
        const db = await createMemoryAdapter()
        try {
            const defs = getAnalyticsPromptDefinitions()
            const byName = new Map(defs.map((d) => [d.name, d]))
            const standup = byName.get('prepare-standup')!.handler(undefined, db)
            const retro = byName.get('prepare-retro')!.handler(undefined, db)
            const weekly = byName.get('weekly-digest')!.handler(undefined, db)
            const goals = byName.get('goal-tracker')!.handler(undefined, db)

            expect(standup.messages[0]?.content.text).not.toContain('get_cross_project_insights')
            expect(goals.messages[0]?.content.text).not.toContain('get_cross_project_insights')
            expect(retro.messages[0]?.content.text).toContain('get_cross_project_insights')
            expect(weekly.messages[0]?.content.text).toContain('get_cross_project_insights')
        } finally {
            db.close()
        }
    })
})
