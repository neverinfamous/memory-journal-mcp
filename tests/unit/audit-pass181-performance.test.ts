import { describe, expect, it } from 'vitest'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { buildAnchoredEntriesForPathsSql } from '../../src/database/sqlite-adapter/graph-pivots-signals.js'
import { queryNeighborSummariesForEntries } from '../../src/database/sqlite-adapter/neighbor-summaries.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/briefing-config.js'
import { buildSandboxUserContext } from '../../src/handlers/tools/codemode/sandbox-user-context.js'
import { activeProjectRegistry } from '../../src/utils/write-scope.js'
import { runWithAuthContext } from '../../src/auth/auth-context.js'
import type { ToolContext } from '../../src/types/index.js'

describe('Pass 181 Performance Audit Invariants', () => {
    it('freezes ConfigManager projectRegistry and preserves sandbox egress registry identity on networkTransport', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-p181-cfg-${crypto.randomUUID()}-`))
        try {
            const cfgMgr = new ConfigManager(
                {
                    toolFilter: null,
                    toolFilterConfig: null,
                    codemodeInternalFullAccess: false,
                    briefingConfig: {
                        ...DEFAULT_BRIEFING_CONFIG,
                        projectRegistry: {
                            alpha: { path: tmpDir, project_number: 1 },
                        },
                    },
                },
                path.join(tmpDir, 'missing.json'),
                {
                    briefingBaseline: DEFAULT_BRIEFING_CONFIG,
                    registryAllowedRoots: [tmpDir],
                }
            )
            const reg = cfgMgr.getConfig().briefingConfig.projectRegistry
            expect(reg).toBeDefined()
            expect(Object.isFrozen(reg)).toBe(true)

            const sessionContext: ToolContext = {
                db: {} as ToolContext['db'],
                config: {
                    projectRegistry: reg,
                    allowedIoRoots: [tmpDir],
                    runtime: { networkTransport: true },
                },
            }
            const first = buildSandboxUserContext({ code: 'return 1' }, sessionContext, 1, 1, 'alpha')
            const second = buildSandboxUserContext({ code: 'return 2' }, sessionContext, 1, 1, 'alpha')
            expect(first.projectRegistry).toBeDefined()
            expect(Object.isFrozen(first.projectRegistry)).toBe(true)
            expect(first.projectRegistry).toBe(second.projectRegistry)

            // P2-B1 & P2-C1: admin caller must not poison non-admin redaction cache, and filtered registries preserve identity
            const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), `mj-p181-out-${crypto.randomUUID()}-`))
            try {
                const mixedReg = Object.freeze({
                    alpha: Object.freeze({ path: tmpDir, project_number: 1 }),
                    blocked: Object.freeze({ path: outsideDir, project_number: 2 }),
                })
                const mixedCtx: ToolContext = {
                    db: {} as ToolContext['db'],
                    config: {
                        projectRegistry: mixedReg,
                        allowedIoRoots: [tmpDir],
                        runtime: { networkTransport: true },
                    },
                }
                const adminCtx = runWithAuthContext(
                    { authenticated: true, claims: { sub: 'admin-1', scopes: ['admin'] }, scopes: ['admin'] },
                    () => buildSandboxUserContext({ code: 'return 1' }, mixedCtx, 1, 1, 'alpha')
                )
                expect(adminCtx.projectRegistry?.['alpha']?.path).toBe(tmpDir)
                expect(adminCtx.projectRegistry?.['blocked']).toBeUndefined()

                const nonAdmin1 = buildSandboxUserContext({ code: 'return 1' }, mixedCtx, 1, 1, 'alpha')
                const nonAdmin2 = buildSandboxUserContext({ code: 'return 2' }, mixedCtx, 1, 1, 'alpha')
                expect(nonAdmin1.projectRegistry?.['alpha']?.path).toBe('<registered>')
                expect(nonAdmin1.projectRegistry).toBe(nonAdmin2.projectRegistry)

                // P3-C1: activeProjectRegistry caches filtered frozen registry on networkTransport
                const wsScope1 = activeProjectRegistry(mixedReg, {
                    runtime: { networkTransport: true },
                    allowedIoRoots: [tmpDir],
                })
                const wsScope2 = activeProjectRegistry(mixedReg, {
                    runtime: { networkTransport: true },
                    allowedIoRoots: [tmpDir],
                })
                expect(wsScope1?.['alpha']).toBeDefined()
                expect(wsScope1?.['blocked']).toBeUndefined()
                expect(Object.isFrozen(wsScope1)).toBe(true)
                expect(wsScope1).toBe(wsScope2)
            } finally {
                fs.rmSync(outsideDir, { recursive: true, force: true })
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('emits zero MERGE (UNION) inner sorts in buildAnchoredEntriesForPathsSql EXPLAIN QUERY PLAN', async () => {
        const tmpDb = path.join(os.tmpdir(), `mj-p181-eqp-${crypto.randomUUID()}.db`)
        const adapter = new DatabaseAdapter(tmpDb, { projectRegistry: {} })
        try {
            await adapter.initialize()
            const db = (
                adapter as unknown as {
                    connection: { getNativeDb: () => import('better-sqlite3').Database }
                }
            ).connection.getNativeDb()
            const sql = buildAnchoredEntriesForPathsSql(true)
            const plan = db
                .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
                .all(JSON.stringify(['src/foo.ts']), 'ws-a', 5)
                .map((r) => r.detail)
            expect(plan.some((d) => /\bMERGE \(UNION\)/.test(d))).toBe(false)
        } finally {
            adapter.close()
            for (const s of ['', '-wal', '-shm']) {
                try {
                    if (fs.existsSync(tmpDb + s)) fs.unlinkSync(tmpDb + s)
                } catch {
                    // ignore cleanup
                }
            }
        }
    })

    it('preserves priority ordering, non-commit-narrative preference, rel_id DESC, and maxPerEntry cap in neighbor summaries', async () => {
        const tmpDb = path.join(os.tmpdir(), `mj-p181-nbr-${crypto.randomUUID()}.db`)
        const adapter = new DatabaseAdapter(tmpDb, { projectRegistry: {} })
        try {
            await adapter.initialize()
            const db = (
                adapter as unknown as {
                    connection: { getNativeDb: () => import('better-sqlite3').Database }
                }
            ).connection.getNativeDb()
            const anchor = adapter.createEntry({
                workspaceId: 'ws-a',
                projectNumber: 1,
                content: 'Anchor entry',
                entryType: 'project_decision',
            })
            const peerRefOld = adapter.createEntry({
                workspaceId: 'ws-a',
                projectNumber: 1,
                content: 'Older non-narrative reference',
                entryType: 'technical_note',
                tags: ['arch'],
            })
            const peerRefCommit = adapter.createEntry({
                workspaceId: 'ws-a',
                projectNumber: 1,
                content: 'Newer commit-narrative reference',
                entryType: 'technical_note',
                tags: ['commit-narrative'],
            })
            const peerBlockedBy = adapter.createEntry({
                workspaceId: 'ws-a',
                projectNumber: 1,
                content: 'Highest priority blocked_by peer',
                entryType: 'bug_fix',
            })
            adapter.linkEntries(anchor.id, peerRefOld.id, 'references', undefined, 'ws-a')
            adapter.linkEntries(anchor.id, peerRefCommit.id, 'references', undefined, 'ws-a')
            adapter.linkEntries(anchor.id, peerBlockedBy.id, 'blocked_by', undefined, 'ws-a')

            const neighbors = queryNeighborSummariesForEntries(db, [anchor.id], {
                workspaceId: 'ws-a',
                projectNumber: 1,
                maxPerEntry: 2,
            })
            const list = neighbors.get(anchor.id) ?? []
            expect(list.map((n) => n.id)).toEqual([peerBlockedBy.id, peerRefOld.id])
        } finally {
            adapter.close()
            for (const s of ['', '-wal', '-shm']) {
                try {
                    if (fs.existsSync(tmpDb + s)) fs.unlinkSync(tmpDb + s)
                } catch {
                    // ignore cleanup
                }
            }
        }
    })
})
