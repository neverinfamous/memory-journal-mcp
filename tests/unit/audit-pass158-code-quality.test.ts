/**
 * Pass 158 Adversarial Code-Quality Audit Regression Tests
 *
 * Covers H1–H2, M1–M6, and L1–L7 invariants.
 */

import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { ProtocolError } from '@modelcontextprotocol/server'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { RelationshipsManager } from '../../src/database/sqlite-adapter/relationships.js'
import { visualizeRelationships } from '../../src/database/sqlite-adapter/insights/cross-project-graph.js'
import { resolveMcpCreateWorkspaceScope } from '../../src/server/mcp-server/tool-registration/create-scope-interceptor.js'
import { syncLiveHandlerConfig } from '../../src/server/mcp-server/tool-registration/register-tools-helpers.js'
import { registerConfigChangeListener } from '../../src/server/mcp-server/server-lifecycle-helpers.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { sanitizeErrorMessageForResponse } from '../../src/utils/error-helpers.js'
import { readAllBytesBounded } from '../../src/utils/path-safety-async.js'
import { resolveReloadedCodemode } from '../../src/utils/config-manager-helpers.js'
import { WorkerSandboxPool } from '../../src/codemode/worker-sandbox-pool.js'
import { normalizeGenericFieldAliases } from '../../src/codemode/normalizers/generic-field-aliases.js'
import { applyBatchAndMutationInterceptions } from '../../src/codemode/normalizers/batch-mutation-interceptions.js'
import { applyDomainToolInterceptions } from '../../src/codemode/normalizers/domain-tool-interceptions.js'
import { parsePinSessionOption } from '../../src/handlers/resources/shared.js'
import { getAdversarialPromptDefinitions } from '../../src/handlers/prompts/adversarial.js'
import { optimizeJournalArgsSchema } from '../../src/handlers/prompts/optimizer.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { POLYGLOT_SCAN_METHOD_1 } from '../../src/handlers/prompts/adversarial-scan-snippets.js'
import type { ToolHandlerConfig } from '../../src/handlers/tools/index.js'
import type { ServerOptions } from '../../src/cli/server-options-builder.js'

function makeTmpDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), `mj-p158-${crypto.randomUUID()}-`))
}

describe('Pass 158 Code-Quality Audit Regressions', () => {
    const tempDirs: string[] = []
    const managers: ConfigManager[] = []
    const adapters: DatabaseAdapter[] = []

    afterEach(() => {
        for (const mgr of managers.splice(0)) mgr.close()
        for (const db of adapters.splice(0)) db.close()
        for (const dir of tempDirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('H1: resolveBatchCreateScope preserves explicit invalid project_number values instead of overwriting with default', () => {
        const resolverConfig = {
            defaultWorkspaceId: 'my-repo',
            defaultProjectNumber: 5,
            projectRegistry: {
                'my-repo': { path: '/tmp/my-repo', project_number: 5 },
            },
        } as unknown as ToolHandlerConfig

        for (const badProject of [0, -5, 'invalid', null]) {
            const args: Record<string, unknown> = {
                entries: [{ content: 'note', project_number: badProject }],
            }
            resolveMcpCreateWorkspaceScope('batch_create_entries', args, resolverConfig)
            const entry = (args['entries'] as Record<string, unknown>[])[0]!
            expect(entry['project_number']).toBe(badProject)
        }

        // Omitted project_number still inherits default scope
        const omittedArgs: Record<string, unknown> = {
            entries: [{ content: 'note' }],
        }
        resolveMcpCreateWorkspaceScope('batch_create_entries', omittedArgs, resolverConfig)
        const omittedEntry = (omittedArgs['entries'] as Record<string, unknown>[])[0]!
        expect(omittedEntry['workspace_id']).toBe('my-repo')
        expect(omittedEntry['project_number']).toBe(5)
    })

    it('H2 & M1: deleting codemodeInternalFullAccess from config revokes full access on ToolHandlerConfig and respects provenance', () => {
        const dir = makeTmpDir()
        tempDirs.push(dir)
        const cfgPath = path.join(dir, 'memory-journal.config.json')
        fs.writeFileSync(cfgPath, JSON.stringify({ codemodeInternalFullAccess: true }), 'utf8')

        const options = {
            codemodeInternalFullAccess: true,
        } as unknown as ServerOptions
        const mgr = new ConfigManager(
            {
                rawToolFilter: undefined,
                toolFilterConfig: null,
                briefingConfig: {},
                codemodeInternalFullAccess: true,
            },
            cfgPath
        )
        managers.push(mgr)

        const baseConfig = { codemodeInternalFullAccess: true } as unknown as ToolHandlerConfig
        const customConfig = { codemodeInternalFullAccess: true } as unknown as ToolHandlerConfig
        registerConfigChangeListener({
            configManager: mgr,
            options,
            allowedIoRoots: [dir],
            baseConfig,
            customToolHandlerConfig: customConfig,
        })

        // Simulate operator deleting codemodeInternalFullAccess from config file
        fs.writeFileSync(cfgPath, JSON.stringify({}), 'utf8')
        const reloadRes = (mgr as unknown as { reloadFromFile: () => string }).reloadFromFile()
        expect(reloadRes).toBe('processed')
        expect(mgr.getConfig().codemodeInternalFullAccess).toBe(false)
        expect(baseConfig.codemodeInternalFullAccess).toBe(false)
        expect(customConfig.codemodeInternalFullAccess).toBe(false)

        // syncLiveHandlerConfig must also mirror false rather than falling back to options
        const target2 = { codemodeInternalFullAccess: true } as unknown as ToolHandlerConfig
        syncLiveHandlerConfig(target2, mgr.getConfig(), options, {})
        expect(target2.codemodeInternalFullAccess).toBe(false)

        // M1: unrelated edit must not revert in-memory downgrade when codemodeFromFile === false
        const r1 = resolveReloadedCodemode(
            { briefingEntries: 5 },
            false,
            true,
            true,
            false,
            undefined
        )
        expect(r1.hasUpdate).toBe(false)
    })

    it('M2: WorkerSandboxPool.execute() fails closed after dispose() without spawning workers', async () => {
        const pool = new WorkerSandboxPool({ minInstances: 0, maxInstances: 2 })
        pool.dispose()
        const res = await pool.execute('return 1', {})
        expect(res.success).toBe(false)
        expect(res.error).toContain('disposed')
        expect(pool.getActiveCount()).toBe(0)
        expect(pool.isDisposed).toBe(true)
    })

    it('M3 & L5: conflicting alias keys are preserved for strict schema rejection instead of silently deleted', () => {
        const obj1: Record<string, unknown> = {
            content: 'canonical',
            text: 'conflicting',
            trust_score: 0.9,
            confidence: 0.1,
            validation_status: 'passed',
            validation: 'failed',
        }
        normalizeGenericFieldAliases(obj1, 'create_entry')
        expect(obj1['text']).toBe('conflicting')
        expect(obj1['confidence']).toBe(0.1)
        expect(obj1['validation']).toBe('failed')

        const args2: Record<string, unknown>[] = [{ content: 'canonical', text: 'conflicting' }]
        const res2 = applyBatchAndMutationInterceptions('create_entry', args2, false)
        expect('error' in res2).toBe(false)
        expect(args2[0]!['text']).toBe('conflicting')

        const args3: Record<string, unknown>[] = [{ project_number: 5, project_id: 9 }]
        const res3 = applyDomainToolInterceptions('list_deleted_entries', args3, false)
        expect('error' in res3).toBe(false)
        expect(args3[0]!['project_id']).toBe(9)
    })

    it('M4 & L2: getRelationshipHubs and queryGraphEdges return deterministic ordering', async () => {
        const dbAdapter = new DatabaseAdapter(':memory:')
        adapters.push(dbAdapter)
        await dbAdapter.initialize()
        const conn = dbAdapter.connection
        const db = conn.getNativeDb()
        const rels = new RelationshipsManager(conn)

        for (let i = 1; i <= 4; i++) {
            db.prepare(
                `INSERT INTO memory_journal (id, entry_type, content, timestamp, workspace_id, project_number)
                 VALUES (?, 'technical_note', ?, '2026-12-09T00:00:00Z', 'ws', 1)`
            ).run(i, `entry ${String(i)}`)
        }
        // Entry 3 has 2 links, Entry 2 has 1 link, Entry 1 has 1 link
        rels.linkEntries(3, 1, 'references')
        rels.linkEntries(3, 2, 'evolves_from')

        const hubs = rels.getRelationshipHubs(10, 'ws')
        expect(hubs.map((h) => h.entryId)).toEqual([3, 2, 1])

        const graph = visualizeRelationships(conn, { workspaceId: 'ws', limit: 10 })
        expect(graph.edges.map((e) => [e.from, e.to, e.type])).toEqual([
            [3, 1, 'references'],
            [3, 2, 'evolves_from'],
        ])
    })

    it('M5 & L7: non-language audit prompts omit/reject language and POLYGLOT_SCAN_METHOD_1 guards top-level ReparsePoint', () => {
        const prompts = getAdversarialPromptDefinitions()
        for (const name of ['adversarial-audit-seo', 'adversarial-audit-skill', 'adversarial-build-skill']) {
            const def = prompts.find((p) => p.name === name)
            expect(def).toBeDefined()
            expect(def!.arguments?.some((a) => a.name === 'language')).toBe(false)
            expect(() => def!.handler({ target: 'src', language: 'python' }, {} as never)).toThrow()
        }
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        expect(POLYGLOT_SCAN_METHOD_1).toContain(
            '(Get-Item -LiteralPath $dir -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint'
        )
    })

    it('M6: parsePinSessionOption strictly accepts only single true/false values and rejects invalid/duplicates', () => {
        expect(parsePinSessionOption('memory://briefing/repo')).toBe(true)
        expect(parsePinSessionOption('memory://briefing/repo?pin_session=true')).toBe(true)
        expect(parsePinSessionOption('memory://briefing/repo?pin_session=FALSE')).toBe(false)

        for (const bad of [
            'memory://briefing/repo?pin_session=0',
            'memory://briefing/repo?pin_session=fals',
            'memory://briefing/repo?pin_session=%20true',
            'memory://briefing/repo?pin_session=+false+',
            'memory://briefing/repo?pin_session=true&pin_session=false',
        ]) {
            expect(() => parsePinSessionOption(bad)).toThrow(ProtocolError)
        }
    })

    it('L6: optimize-journal schema rejects invalid autoRun strings instead of coercing to false', () => {
        expect(() => optimizeJournalArgsSchema.parse({ autoRun: 'tru' })).toThrow()
        expect(optimizeJournalArgsSchema.parse({ autoRun: 'true' }).autoRun).toBe(true)
        expect(optimizeJournalArgsSchema.parse({ autoRun: 'false' }).autoRun).toBe(false)
    })

    it('sanitizeErrorMessageForResponse preserves web/MCP URIs while scrubbing host paths', () => {
        const uriMsg =
            'See https://github.com/owner/repo/issues/1, http://localhost:3000/mcp, and memory://briefing/my-repo'
        expect(sanitizeErrorMessageForResponse(uriMsg)).toBe(uriMsg)

        const winScrubbed = sanitizeErrorMessageForResponse('Missing C:\\Users\\alice\\secret.db')
        expect(winScrubbed).not.toContain('alice')
        expect(winScrubbed).toContain('<sanitized_path>')

        const uncScrubbed = sanitizeErrorMessageForResponse('Denied \\\\server\\share\\db.sqlite')
        expect(uncScrubbed).not.toContain('server')
        expect(uncScrubbed).toContain('<sanitized_path>')

        const posixScrubbed = sanitizeErrorMessageForResponse(
            'Failed reading /run/secrets/db.key and /workspace/app/file.ts'
        )
        expect(posixScrubbed).not.toContain('/run/secrets')
        expect(posixScrubbed).not.toContain('/workspace/app')
        expect(posixScrubbed).toContain('<sanitized_path>')
    })

    it('readAllBytesBounded reassembles multi-chunk short reads and stops cleanly at EOF', async () => {
        const chunks = [Buffer.from('abc'), Buffer.from('def'), Buffer.from('gh')]
        let idx = 0
        const fakeHandle = {
            read: async (buf: Buffer, offset: number, length: number, _pos: number | null) => {
                if (idx >= chunks.length) return { bytesRead: 0, buffer: buf }
                const next = chunks[idx++]!
                const copied = next.copy(buf, offset, 0, Math.min(length, next.length))
                return { bytesRead: copied, buffer: buf }
            },
        }
        const full = await readAllBytesBounded(fakeHandle, 16)
        expect(full.toString('utf8')).toBe('abcdefgh')

        idx = 0
        const capped = await readAllBytesBounded(fakeHandle, 5)
        expect(capped.toString('utf8')).toBe('abcde')

        const empty = await readAllBytesBounded(fakeHandle, 0)
        expect(empty.length).toBe(0)
    })
})
