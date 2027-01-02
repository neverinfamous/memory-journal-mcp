/**
 * Pass 186 Adversarial Security Audit — Regression Tests
 * Covers M1–M2 and L1–L8 remediations.
 */

import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import {
    RegisterProjectSchemaMcp,
    UpdateProjectSchemaMcp,
} from '../../src/handlers/tools/admin/schemas/project-schemas.js'
import { relaxInputSchemaForMcp } from '../../src/server/mcp-server/tool-registration/schema-relaxation.js'
import { resolveSnapshottedNestedArgs } from '../../src/codemode/worker/nested-exec-snapshot-helpers.js'
import { buildSandboxGlobals } from '../../src/codemode/worker/sandbox-globals.js'
import { createSafeFsShim } from '../../src/codemode/worker/node-shims.js'
import { resolveImportedFileContext } from '../../src/markdown/importer-scope.js'
import { resolveAllowedRoots } from '../../src/utils/path-safety.js'
import { queryNeighborSummariesForEntries } from '../../src/database/sqlite-adapter/neighbor-summaries.js'
import { assertConsistentGitScope } from '../../src/handlers/tools/git-workdir.js'
import { assertAbsoluteIoPathOnNetworkTransport } from '../../src/handlers/tools/io/io-shared.js'
import { requestContextStorage } from '../../src/utils/request-context.js'
import { PathTraversalError, ValidationError } from '../../src/types/errors.js'

describe('Pass 186 Security Audit Regressions', () => {
    describe('M1: AuditMatchersSchemaMcp own-__proto__ pre-record rejection', () => {
        it('rejects own __proto__, constructor, and prototype keys through relaxed MCP schemas', () => {
            const relaxedRegister = relaxInputSchemaForMcp(RegisterProjectSchemaMcp) as {
                safeParse: (v: unknown) => { success: boolean }
            }
            const relaxedUpdate = relaxInputSchemaForMcp(UpdateProjectSchemaMcp) as {
                safeParse: (v: unknown) => { success: boolean }
            }

            const protoPayload = JSON.parse(
                '{"name":"p","absolute_path":"/tmp/p","audit_matchers":{"doc-audit":["docs"],"__proto__":["evil"]}}'
            ) as unknown
            const ctorPayload = {
                name: 'p',
                absolute_path: '/tmp/p',
                audit_matchers: { constructor: ['evil'] },
            }

            expect(relaxedRegister.safeParse(protoPayload).success).toBe(false)
            expect(relaxedRegister.safeParse(ctorPayload).success).toBe(false)
            expect(relaxedUpdate.safeParse(protoPayload).success).toBe(false)
            expect(
                relaxedUpdate.safeParse({ name: 'p', audit_matchers: null }).success
            ).toBe(true)
            expect(
                relaxedRegister.safeParse({
                    name: 'p',
                    absolute_path: '/tmp/p',
                    audit_matchers: { 'doc-audit': ['docs'] },
                }).success
            ).toBe(true)
        })
    })

    describe('M2 & L2: nested-exec-snapshot-helpers BigInt & binary buffer hardening', () => {
        it('rejects primitive and boxed BigInt values exceeding 1n << 4096n', () => {
            const huge = 1n << 5000n
            const primRes = resolveSnapshottedNestedArgs([{ code: 'return 1', project_number: huge }])
            expect('error' in primRes).toBe(true)

            const boxedRes = resolveSnapshottedNestedArgs([
                { code: 'return 1', context: Object(huge) },
            ])
            expect('error' in boxedRes).toBe(true)

            const smallRes = resolveSnapshottedNestedArgs([{ code: 'return 1', project_number: 5n }])
            expect('error' in smallRes).toBe(false)
        })

        it('rejects binary buffers without invoking untrusted own byteLength getters', () => {
            const buf = new Uint8Array(8)
            let getterCalled = false
            Object.defineProperty(buf, 'byteLength', {
                get() {
                    getterCalled = true
                    return 999
                },
            })

            const res = resolveSnapshottedNestedArgs([{ code: 'return 1', context: buf }])
            expect('error' in res).toBe(true)
            expect(getterCalled).toBe(false)
        })
    })

    describe('L1: sandbox-globals concurrent timer cap', () => {
        it('caps concurrent active setTimeout handles at 256 and recovers after clearTimeout', () => {
            const activeTimers = new Set<NodeJS.Timeout>()
            const globals = buildSandboxGlobals({
                mjApi: {},
                shimMj: {},
                safeFsShim: createSafeFsShim(),
                frozenContext: Object.freeze({}),
                executeCodeFn: () => Promise.resolve(null),
                updateMemoryFn: () => null,
                activeTimers,
            })
            const setT = globals['setTimeout'] as (cb: () => void, ms: number) => number
            const clearT = globals['clearTimeout'] as (id: number) => void
            const ids: number[] = []

            try {
                for (let i = 0; i < 256; i++) {
                    ids.push(setT(() => undefined, 30_000))
                }
                expect(() => setT(() => undefined, 30_000)).toThrow(RangeError)

                const freed = ids.pop()
                if (freed !== undefined) clearT(freed)
                const replacement = setT(() => undefined, 30_000)
                ids.push(replacement)
                expect(replacement).toBeGreaterThan(0)
            } finally {
                for (const id of ids) clearT(id)
            }
        })
    })

    describe('L3: importer-scope ALS networkTransport CWD suppression', () => {
        it('suppresses process.cwd() registry matching when ALS networkTransport is true', async () => {
            const registry = {
                'current-repo': { path: process.cwd(), project_number: 5 },
            }
            const resolved = await requestContextStorage.run(
                { networkTransport: true },
                () =>
                    Promise.resolve(
                        resolveImportedFileContext(
                            {
                                metadata: {},
                                body: 'hi',
                                filePath: 'note.md',
                                relativePath: 'note.md',
                            },
                            {
                                projectRegistry: registry,
                                config: { projectRegistry: registry } as never,
                            }
                        )
                    )
            )
            expect(resolved.effectiveWsId).toBe('default')
        })
    })

    describe('L4: path-safety blank root rejection', () => {
        it('throws PathTraversalError when all configured roots are blank', () => {
            expect(() => resolveAllowedRoots(['', '   '])).toThrow(PathTraversalError)
        })
    })

    describe('L5: neighbor-summaries prototype-safe REL_PRIORITY', () => {
        it('handles prototype-named relationship_type rows without NaN sorting errors', () => {
            const db = new Database(':memory:')
            try {
                db.exec(`
                    CREATE TABLE memory_journal (
                        id INTEGER PRIMARY KEY,
                        entry_type TEXT NOT NULL,
                        content TEXT NOT NULL,
                        timestamp TEXT NOT NULL,
                        deleted_at TEXT,
                        is_archived INTEGER NOT NULL DEFAULT 0,
                        project_number INTEGER,
                        workspace_id TEXT NOT NULL DEFAULT 'default'
                    );
                    CREATE TABLE relationships (
                        id INTEGER PRIMARY KEY,
                        from_entry_id INTEGER NOT NULL,
                        to_entry_id INTEGER NOT NULL,
                        relationship_type TEXT NOT NULL
                    );
                    INSERT INTO memory_journal (id, entry_type, content, timestamp, workspace_id)
                    VALUES
                        (1, 'technical_note', 'root', '2026-01-01T00:00:00Z', 'ws'),
                        (2, 'technical_note', 'peerA', '2026-01-01T00:00:01Z', 'ws'),
                        (3, 'technical_note', 'peerB', '2026-01-01T00:00:02Z', 'ws');
                    INSERT INTO relationships (id, from_entry_id, to_entry_id, relationship_type)
                    VALUES
                        (10, 1, 2, 'constructor'),
                        (11, 1, 3, 'blocked_by');
                `)
                const map = queryNeighborSummariesForEntries(db, [1], {
                    workspaceId: 'ws',
                    isTeamStore: false,
                })
                const neighbors = map.get(1) ?? []
                expect(neighbors.map((n) => n.id)).toEqual([3, 2])
            } finally {
                db.close()
            }
        })
    })

    describe('L8: networkTransport parity in git-workdir and io-shared', () => {
        it('rejects relative path-like target in assertConsistentGitScope when networkTransport=true', () => {
            const registry = {
                repoA: { path: process.cwd(), project_number: 5 },
            }
            expect(() =>
                assertConsistentGitScope(registry, 5, '.', '.', true)
            ).toThrow(ValidationError)
        })

        it('rejects relative output_dir in assertAbsoluteIoPathOnNetworkTransport under ALS networkTransport', () => {
            expect(() =>
                requestContextStorage.run({ networkTransport: true }, () => {
                    assertAbsoluteIoPathOnNetworkTransport('relative/dir', 'output_dir', undefined)
                })
            ).toThrow(ValidationError)
        })
    })
})
