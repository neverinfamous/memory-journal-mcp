/**
 * E2E Tests: Briefing Environment Variable Overrides
 *
 * Verifies that the memory://briefing template actually responds
 * to environment configurations like BRIEFING_ENTRY_COUNT,
 * BRIEFING_INCLUDE_TEAM, etc.
 */

import { test, expect } from './test-fixture.js'
import type { Client } from '@modelcontextprotocol/client'
import { Client as McpClient } from '@modelcontextprotocol/client'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { spawn, type ChildProcess } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import * as fs from 'node:fs'
import path from 'node:path'

const BRIEFING_PORT = 5126 + (Number(process.env.TEST_WORKER_INDEX || process.env.TEST_PARALLEL_INDEX || 0) * 100)
const BRIEFING_BASE = `http://localhost:${BRIEFING_PORT}`
const E2E_DIR = path.join(process.cwd(), '.test-output', 'e2e')
const DB_PATH = path.join(E2E_DIR, `test-briefing-${BRIEFING_PORT}.db`)
const TEAM_DB = path.join(E2E_DIR, `test-briefing-team-${BRIEFING_PORT}.db`)
const LOG_PATH = path.join(E2E_DIR, `briefing-env-server-${BRIEFING_PORT}.log`)
const MAX_LOG_CHUNKS = 80

function removeFileIfExists(filePath: string): void {
    fs.rmSync(filePath, { force: true })
}

function removeDbArtifacts(dbPath: string): void {
    removeFileIfExists(dbPath)
    removeFileIfExists(`${dbPath}-wal`)
    removeFileIfExists(`${dbPath}-shm`)
}

test.describe.configure({ mode: 'serial' })

test.describe('Resources: Briefing Environment Configurations', () => {
    let client: Client | undefined
    let serverProcess: ChildProcess | undefined
    const serverLogs: string[] = []

    const appendServerLog = (chunk: string): void => {
        if (serverLogs.length >= MAX_LOG_CHUNKS) {
            serverLogs.shift()
        }
        serverLogs.push(chunk)
        fs.appendFileSync(LOG_PATH, chunk)
    }

    test.beforeAll(async () => {
        test.setTimeout(90_000)

        fs.mkdirSync(E2E_DIR, { recursive: true })
        removeDbArtifacts(DB_PATH)
        removeDbArtifacts(TEAM_DB)
        removeFileIfExists(LOG_PATH)
        serverLogs.length = 0

        // Start server with specific config and team db
        serverProcess = spawn(
            'node',
            [
                'dist/cli.js',
                '--allowed-io-roots',
                process.cwd(),
                '--transport',
                'http',
                '--port',
                String(BRIEFING_PORT),
                '--db',
                DB_PATH,
                '--auth-token',
                'test-token',
                '--tool-filter',
                'core,team,relationships,git',
            ],
            {
                cwd: process.cwd(),
                stdio: 'pipe',
                env: {
                    ...process.env,
                    PORT: String(BRIEFING_PORT),
                    DISABLE_ISSUE_LOGGING: 'true',
                    VECTOR_EAGER_INIT: 'false',
                    DISABLE_BUNDLED_SKILLS: 'true',
                    ALLOWED_IO_ROOTS: process.cwd(),
                    GITHUB_TOKEN: '',
                    GITHUB_PERSONAL_ACCESS_TOKEN: '',
                    MCP_RATE_LIMIT_MAX: '10000',
                    BRIEFING_ENTRY_COUNT: '2', // Only 2 entries max
                    BRIEFING_INCLUDE_TEAM: 'true', // Force inclusion
                    BRIEFING_COPILOT_REVIEWS: 'true', // Adds copilot block
                    TEAM_DB_PATH: TEAM_DB,
                    TEAM_AUTHOR: 'Alice',
                    MCP_AUTH_SCOPES: 'read,write,team',
                    PROJECT_REGISTRY: JSON.stringify({
                        default: { path: process.cwd(), project_number: 1 },
                        'briefing-e2e': { path: process.cwd(), project_number: 2 },
                    }),
                    MEMORY_JOURNAL_CONFIG: path.join(process.cwd(), 'tests', 'e2e', 'empty-config.json'),
                },
                windowsHide: true,
            }
        )

        let earlyExit: string | null = null
        serverProcess.once('exit', (code, signal) => {
            earlyExit = `code=${String(code)} signal=${String(signal)}`
        })
        serverProcess.once('error', (err) => {
            earlyExit = `spawn-error=${err.message}`
        })

        serverProcess.stdout?.on('data', (data: Buffer) => {
            appendServerLog(`[OUT] ${data.toString()}`)
        })
        serverProcess.stderr?.on('data', (data: Buffer) => {
            appendServerLog(`[ERR] ${data.toString()}`)
        })

        const readyDeadline = Date.now() + 75_000
        let ready = false
        while (Date.now() < readyDeadline) {
            if (earlyExit !== null) {
                throw new Error(
                    `Briefing MCP server exited early (${earlyExit}). Server output:\n${serverLogs.join('')}`
                )
            }
            try {
                const res = await fetch(`${BRIEFING_BASE}/health`, { signal: AbortSignal.timeout(1000) })
                if (res.ok) {
                    ready = true
                    break
                }
            } catch {
                // Server not ready yet
            }
            await delay(200)
        }
        if (!ready) {
            throw new Error(
                `Briefing MCP server failed to start within 75 seconds. Server output:\n${serverLogs.join('')}`
            )
        }

        const transport = new StreamableHTTPClientTransport(new URL(`${BRIEFING_BASE}/mcp`), {
            requestInit: { headers: { Authorization: 'Bearer test-token' } },
        })
        client = new McpClient({ name: 'briefing-test', version: '1.0' }, { capabilities: {} })
        await client.connect(transport)
    })

    test.afterAll(async () => {
        const testInfo = test.info()
        if (client !== undefined) {
            try {
                await client.close()
            } catch (err) {
                console.warn('Ignoring briefing client close error during teardown:', err)
            }
        }
        if (serverProcess !== undefined && serverProcess.exitCode === null) {
            const proc = serverProcess
            const exitPromise = new Promise<void>((resolve) => {
                proc.once('exit', () => {
                    resolve()
                })
            })
            proc.kill('SIGKILL')
            await Promise.race([exitPromise, delay(3000)])
        }
        // Preserve log file on failure for diagnostics
        if (testInfo.status !== 'passed') {
            if (serverLogs.length > 0) {
                console.error(`SERVER LOG:\n${serverLogs.join('')}`)
            } else if (fs.existsSync(LOG_PATH)) {
                console.error(`SERVER LOG:\n${fs.readFileSync(LOG_PATH, 'utf8')}`)
            }
        } else {
            removeFileIfExists(LOG_PATH)
            removeDbArtifacts(DB_PATH)
            removeDbArtifacts(TEAM_DB)
        }
    })

    test('memory://briefing dynamically generates based on ENV limits', async () => {
        if (client === undefined) {
            throw new Error('Briefing MCP client not initialized')
        }
        // Create 3 entries to exceed the limit of 2
        for (let i = 1; i <= 3; i++) {
            const resp = await client.callTool({
                name: 'create_entry',
                arguments: {
                    workspace_id: 'default',
                    project_number: 1,
                    content: `Briefing test code ${i}`,
                    entry_type: 'test_entry',
                },
            })
            if (resp.isError) {
                console.error("TOOL CALL FAILED: ", JSON.stringify(resp, null, 2));
            }
            expect(resp.isError).toBeUndefined()
        }

        // Also create a team entry to test inclusion
        const t_resp = await client.callTool({
            name: 'team_create_entry',
            arguments: {
                workspace_id: 'default',
                project_number: 1,
                content: 'Team insight',
                entry_type: 'test_entry',
            },
        })
        expect(t_resp.isError).toBeUndefined()

        const response = await client.readResource({ uri: 'memory://briefing' })

        expect(response.contents).toBeDefined()
        const firstResource = response.contents[0]
        if (!firstResource || !('text' in firstResource)) {
            throw new Error('Expected text resource')
        }
        const contentText = firstResource.text
        // Assert team block is populated
        expect(contentText).toMatch(/Team: \d+/)
        expect(contentText).toContain('entries')
        // Assert BRIEFING_ENTRY_COUNT=2 caps displayed entries to the 2 most recent
        expect(contentText).toContain('Briefing test code 3')
        expect(contentText).toContain('Briefing test code 2')
        expect(contentText).not.toContain('Briefing test code 1')
        // Assert slimmed Config row omits redundant defaults while keeping actionable flags
        expect(contentText).toContain('IO: 1 root')
        expect(contentText).toContain('github: no (token unset)')
        expect(contentText).not.toContain('team: yes')
        expect(contentText).not.toContain('github: yes')
        // Assert 0-run baseline Assurance row renders at 0.25 before any audit_runs exist
        expect(contentText).toContain('Assurance')
        expect(contentText).toContain('0.25')
    })

    test('memory://briefing prioritizes non-commit Latest entries and renders conditional Blocked and Stale anchors signals', async () => {
        if (client === undefined) {
            throw new Error('Briefing MCP client not initialized')
        }

        const parseToolJson = (resp: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> => {
            const content = resp.content as Array<{ type?: string; text?: string }> | undefined
            const raw = content?.[0]?.text ?? '{}'
            expect(resp.isError, raw).toBeUndefined()
            return JSON.parse(raw) as Record<string, unknown>
        }

        // Create a project_decision with an anchor, then a newer commit-narrative entry
        const decisionRes = parseToolJson(
            await client.callTool({
                name: 'create_entry',
                arguments: {
                    workspace_id: 'default',
                    project_number: 1,
                    content: 'E2E architectural decision survives commit-narrative',
                    entry_type: 'project_decision',
                    significance_type: 'architecture',
                    impact_score: 0.9,
                    tags: ['architecture'],
                    anchors: [{ anchor_path: 'package.json', anchor_type: 'file' }],
                },
            })
        )
        const decisionId = (decisionRes['entry'] as { id: number }).id

        parseToolJson(
            await client.callTool({
                name: 'create_entry',
                arguments: {
                    workspace_id: 'default',
                    project_number: 1,
                    content: 'chore: E2E automated commit narrative noise',
                    entry_type: 'technical_note',
                    tags: ['commit-narrative'],
                    auto_context: { commits: ['deadbeef'] },
                },
            })
        )

        // Immediately verify non-commit prioritization while commit-narrative is the newest entry
        const priorityResp = await client.readResource({ uri: 'memory://briefing' })
        const priorityText = (priorityResp.contents[0] as { text: string }).text
        expect(priorityText).toContain('E2E architectural decision survives commit-narrative')
        expect(priorityText).not.toContain('E2E automated commit narrative noise')

        // Fetch anchor id via check_entry_staleness and mark it stale
        const stalenessRes = parseToolJson(
            await client.callTool({
                name: 'check_entry_staleness',
                arguments: { entry_id: decisionId, workspace_id: 'default' },
            })
        )
        const results = (stalenessRes['results'] as Array<{ anchorId?: number }> | undefined) ?? []
        const anchorId = results[0]?.anchorId
        expect(typeof anchorId).toBe('number')

        parseToolJson(
            await client.callTool({
                name: 'mark_anchors_stale',
                arguments: {
                    workspace_id: 'default',
                    project_number: 1,
                    updates: [{ id: anchorId, status: 'stale' }],
                },
            })
        )

        // Create two entries and link an unresolved blocked_by edge
        const blockerId = (
            parseToolJson(
                await client.callTool({
                    name: 'create_entry',
                    arguments: {
                        workspace_id: 'default',
                        project_number: 1,
                        content: 'E2E upstream blocker',
                        entry_type: 'technical_note',
                        impact_score: 0.8,
                    },
                })
            )['entry'] as { id: number }
        ).id
        const blockedId = (
            parseToolJson(
                await client.callTool({
                    name: 'create_entry',
                    arguments: {
                        workspace_id: 'default',
                        project_number: 1,
                        content: 'E2E blocked follow-up task',
                        entry_type: 'technical_note',
                        impact_score: 0.8,
                    },
                })
            )['entry'] as { id: number }
        ).id

        parseToolJson(
            await client.callTool({
                name: 'link_entries',
                arguments: {
                    from_entry_id: blockedId,
                    to_entry_id: blockerId,
                    relationship_type: 'blocked_by',
                    workspace_id: 'default',
                    project_number: 1,
                },
            })
        )

        const withSignalsResp = await client.readResource({ uri: 'memory://briefing' })
        const withSignals = (withSignalsResp.contents[0] as { text: string }).text
        expect(withSignals).toContain(`Blocked: #${String(blockedId)} ← #${String(blockerId)}`)
        expect(withSignals).toContain(`Stale anchors: 1 (#${String(decisionId)})`)

        // Resolve the blocker and mark the anchor valid -> both conditional signals disappear (0 tokens)
        const resolverId = (
            parseToolJson(
                await client.callTool({
                    name: 'create_entry',
                    arguments: {
                        workspace_id: 'default',
                        project_number: 1,
                        content: 'E2E blocker resolved',
                        entry_type: 'bug_fix',
                        impact_score: 0.8,
                    },
                })
            )['entry'] as { id: number }
        ).id
        parseToolJson(
            await client.callTool({
                name: 'link_entries',
                arguments: {
                    from_entry_id: resolverId,
                    to_entry_id: blockerId,
                    relationship_type: 'resolved',
                    workspace_id: 'default',
                    project_number: 1,
                },
            })
        )
        parseToolJson(
            await client.callTool({
                name: 'mark_anchors_stale',
                arguments: {
                    workspace_id: 'default',
                    project_number: 1,
                    updates: [{ id: anchorId, status: 'valid' }],
                },
            })
        )

        const clearedResp = await client.readResource({ uri: 'memory://briefing' })
        const cleared = (clearedResp.contents[0] as { text: string }).text
        expect(cleared).not.toContain('Blocked:')
        expect(cleared).not.toContain('Stale anchors:')
        expect(cleared).not.toContain('Decision conflicts:')

        // Seed a second active project_decision sharing valid anchor `package.json` -> Decision conflicts surfaces with matched per-response nonce
        const secondDecisionId = (
            parseToolJson(
                await client.callTool({
                    name: 'create_entry',
                    arguments: {
                        workspace_id: 'default',
                        project_number: 1,
                        content: 'E2E competing architectural decision on package.json',
                        entry_type: 'project_decision',
                        impact_score: 0.9,
                        anchors: [{ anchor_path: 'package.json', anchor_type: 'file' }],
                    },
                })
            )['entry'] as { id: number }
        ).id

        const conflictResp = await client.readResource({ uri: 'memory://briefing' })
        const conflictText = (conflictResp.contents[0] as { text: string }).text
        expect(conflictText).toContain(
            `Decision conflicts: #${String(secondDecisionId)} ↔ #${String(decisionId)}`
        )
        expect(conflictText).toMatch(
            /<untrusted_remote_content_([0-9a-f]{32})>package\.json<\/untrusted_remote_content_\1>/
        )

        // Link via evolves_from -> Decision conflicts disappears (0 tokens)
        parseToolJson(
            await client.callTool({
                name: 'link_entries',
                arguments: {
                    from_entry_id: secondDecisionId,
                    to_entry_id: decisionId,
                    relationship_type: 'evolves_from',
                    workspace_id: 'default',
                    project_number: 1,
                },
            })
        )
        const resolvedConflictResp = await client.readResource({ uri: 'memory://briefing' })
        const resolvedConflictText = (resolvedConflictResp.contents[0] as { text: string }).text
        expect(resolvedConflictText).not.toContain('Decision conflicts:')

        // Record a verified audit run on HEAD for concrete workspace 'briefing-e2e' -> Briefing Assurance cache invalidates on new latestAuditRunId and score rises above 0.25
        const preAuditBriefing = await client.readResource({
            uri: 'memory://briefing/briefing-e2e?pin_session=false',
        })
        const preAuditText = (preAuditBriefing.contents[0] as { text: string }).text
        expect(preAuditText).toContain('0.25')

        const histRes = parseToolJson(
            await client.callTool({
                name: 'get_commit_history',
                arguments: { workspace_id: 'briefing-e2e', project_number: 2, maxCount: 1 },
            })
        )
        const headSha = ((histRes['commits'] as Array<{ commit?: string }> | undefined)?.[0]?.commit ?? '').trim()
        expect(headSha.length).toBeGreaterThanOrEqual(7)
        parseToolJson(
            await client.callTool({
                name: 'record_audit_run',
                arguments: {
                    workspace_id: 'briefing-e2e',
                    project_number: 2,
                    audit_kind: 'code-quality',
                    head_sha: headSha,
                    pass_count: 2,
                    outcome: 'converged',
                },
            })
        )
        const postAuditBriefing = await client.readResource({
            uri: 'memory://briefing/briefing-e2e?pin_session=false',
        })
        const postAuditText = (postAuditBriefing.contents[0] as { text: string }).text
        expect(postAuditText).toContain('1/4 Big4')
    })
})
