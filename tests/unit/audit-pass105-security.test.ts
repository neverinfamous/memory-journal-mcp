/**
 * Security Audit Pass 105 — Regression Tests (H1–H2, M1–M3, L1–L4, AP1–AP4)
 */

import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { isSafeUserRegex } from '../../src/handlers/tools/core/dummy-healing/regex-safety.js'
import { sameWorkspaceScope } from '../../src/utils/workspace-registry-match.js'
import { workspacesConflict } from '../../src/handlers/tools/codemode/dispatch-rpc-bounds-helpers.js'
import { validateNestedExecScope } from '../../src/codemode/worker/nested-exec-validation.js'
import { resolveSnapshottedNestedArgs } from '../../src/codemode/worker/nested-exec-snapshot-helpers.js'
import { compactOversizedResult } from '../../src/codemode/worker/result-compactor.js'
import { applyImportedRelationshipBatch } from '../../src/markdown/import-relationships.js'
import { getTeamIoTools } from '../../src/handlers/tools/team/io-tools.js'
import { executeTeamExportMarkdown } from '../../src/handlers/tools/team/io-scope-helpers.js'
import { LegacySSEServerTransport } from '../../src/transports/http/server/legacy-sse.js'
import { buildAllowedHostHeaders } from '../../src/transports/http/security.js'
import { buildVocabulary } from '../../src/database/sqlite-adapter/entries/fuzzy-matcher.js'
import { unpackGitHubFetches } from '../../src/handlers/resources/core/briefing/github-section-settle.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'

describe('Pass 105 Security Audit Regressions', () => {
    describe('H1: isSafeUserRegex handles ES2025 (?ims-ims:...) modifiers and fails closed on unknown (?...)', () => {
        it('rejects ReDoS chains separated by (?i:) modifier groups and unknown (?...) prefixes', () => {
            expect(isSafeUserRegex('a+(?i:)a+(?i:)a+(?i:)a+(?i:)a+b')).toBe(false)
            expect(isSafeUserRegex('a+(?i:a+)(?i:a+)(?i:a+)(?i:a+)b')).toBe(false)
            expect(isSafeUserRegex('(?-i:a+)(?m:a+)b')).toBe(false)
            expect(isSafeUserRegex('(?x:foo)')).toBe(false)
        })

        it('permits safe ES2025 modifier groups with non-overlapping quantifiers', () => {
            expect(isSafeUserRegex('(?i:foo)bar')).toBe(true)
            expect(isSafeUserRegex('(?im-s:a)+\\d+')).toBe(true)
            expect(isSafeUserRegex('(?im-s:abc)def')).toBe(true)
        })
    })

    describe('H2: registered-only case folding via sameWorkspaceScope across Code Mode & nested scope', () => {
        const registry = {
            MyRegisteredRepo: { project_number: 5, path: '/repos/MyRegisteredRepo' },
        }

        it('rejects case-distinct unregistered workspaces while folding registered keys and default', () => {
            expect(sameWorkspaceScope('TenantA', 'tenanta', registry)).toBe(false)
            expect(sameWorkspaceScope('TenantA', 'TenantA', registry)).toBe(true)
            expect(sameWorkspaceScope('DEFAULT', 'default', registry)).toBe(true)
            expect(sameWorkspaceScope('myregisteredrepo', 'MyRegisteredRepo', registry)).toBe(true)

            expect(workspacesConflict('tenanta', 'TenantA', registry)).toBe(true)
            expect(workspacesConflict('myregisteredrepo', 'MyRegisteredRepo', registry)).toBe(false)

            const nestedErr = validateNestedExecScope(
                { code: 'return 1', workspace_id: 'tenanta' },
                'TenantA',
                undefined,
                registry
            )
            expect(nestedErr).not.toBeNull()
            expect(nestedErr?.error).toMatch(/conflicts with pinned session workspace/i)
        })
    })

    describe('M1: O(1) TypedArray / ArrayBuffer / boxed-primitive guards before Object.keys()', () => {
        it('handles oversized binary buffers and boxed strings safely in snapshotter and compactor', () => {
            const hugeBuf = new Uint8Array(1_000_000)
            const hugeAb = new ArrayBuffer(1_000_000)
            const bigBoxed = new String('x'.repeat(200_000))

            const snapBuf = resolveSnapshottedNestedArgs([{ code: 'return 1', context: { hugeBuf } }])
            expect('error' in snapBuf).toBe(true)

            const snapAb = resolveSnapshottedNestedArgs([{ code: 'return 1', context: { hugeAb } }])
            expect('error' in snapAb).toBe(true)

            const snapStr = resolveSnapshottedNestedArgs([{ code: 'return 1', context: { bigBoxed } }])
            expect('error' in snapStr).toBe(true)

            const compacted = compactOversizedResult(
                { buf: hugeBuf, ab: hugeAb, boxed: bigBoxed },
                1024
            ) as Record<string, unknown>
            expect(String(compacted['buf'])).toContain('BinaryData(1000000 bytes)')
            expect(String(compacted['ab'])).toContain('BinaryData(1000000 bytes)')
            expect(String(compacted['boxed'])).toContain('truncated by Code Mode result size guardrail')
        })
    })

    describe('M2: markdown importer rejects project_number = NULL relationship targets (live & dry-run)', () => {
        it('refuses linking a project-scoped entry to an unscoped (projectNumber: null) target', async () => {
            const db = new DatabaseAdapter(':memory:')
            await db.initialize()
            try {
                const nullTarget = db.createEntry({
                    content: 'unscoped target',
                    workspaceId: 'default',
                })
                const scopedSource = db.createEntry({
                    content: 'scoped source',
                    workspaceId: 'default',
                    projectNumber: 5,
                })

                const liveResult = {
                    success: true,
                    created: 1,
                    updated: 0,
                    skipped: 0,
                    relationshipsLinked: 0,
                    errors: [] as { file: string; error: string }[],
                }
                applyImportedRelationshipBatch(
                    db,
                    [
                        {
                            filename: 'note.md',
                            entryId: scopedSource.id,
                            workspaceId: 'default',
                            projectNumber: 5,
                            relationships: [{ type: 'references', target_id: nullTarget.id }],
                        },
                    ],
                    new Map(),
                    liveResult
                )
                expect(liveResult.success).toBe(false)
                expect(liveResult.relationshipsLinked).toBe(0)
                expect(liveResult.errors[0]?.error).toContain(String(nullTarget.id))
            } finally {
                db.close()
            }
        })
    })

    describe('M3: team_export_markdown enforces admin RBAC parity', () => {
        it('declares requiresAdminScope: true and blocks member role', async () => {
            const teamDb = new DatabaseAdapter(':memory:')
            await teamDb.initialize()
            try {
                teamDb.addTeamMember('admin-user', 'admin')
                teamDb.addTeamMember('member-user', 'member')
                const tools = getTeamIoTools({ db: teamDb, teamDb })
                const exportTool = tools.find((t) => t.name === 'team_export_markdown')
                expect(exportTool?.capabilities?.requiresAdminScope).toBe(true)

                const prevAuthor = process.env['TEAM_AUTHOR']
                process.env['TEAM_AUTHOR'] = 'member-user'
                try {
                    await expect(
                        executeTeamExportMarkdown(
                            { db: teamDb, teamDb, config: { allowedIoRoots: [process.cwd()] } },
                            teamDb,
                            { output_dir: process.cwd(), workspace_id: 'default', project_number: 5 }
                        )
                    ).rejects.toThrow(/required 'admin' role/i)
                } finally {
                    if (prevAuthor === undefined) delete process.env['TEAM_AUTHOR']
                    else process.env['TEAM_AUTHOR'] = prevAuthor
                }
            } finally {
                teamDb.close()
            }
        })
    })

    describe('L1–L4: SSE close ordering, publicOrigin credentials, vocab project scope, and briefing error sanitization', () => {
        it('L1: detaches stream listeners and clears res before calling res.end()', async () => {
            const transport = new LegacySSEServerTransport('/messages')
            const emitter = new EventEmitter() as EventEmitter & {
                writableEnded: boolean
                destroyed: boolean
                end: () => void
            }
            let reentered = false
            emitter.writableEnded = false
            emitter.destroyed = false
            emitter.end = () => {
                emitter.emit('close')
                emitter.writableEnded = true
            }
            const detach = vi.fn(() => {
                emitter.removeAllListeners()
            })
            emitter.on('close', () => {
                reentered = true
            })
            ;(transport as unknown as { res: unknown }).res = emitter
            ;(transport as unknown as { detachStreamListeners: () => void }).detachStreamListeners = detach
            transport.onclose = vi.fn()

            await transport.close()
            expect(detach).toHaveBeenCalledTimes(1)
            expect(reentered).toBe(false)
        })

        it('L2: buildAllowedHostHeaders rejects embedded credentials in publicOrigin', () => {
            expect(() => buildAllowedHostHeaders('127.0.0.1', 'https://user:pass@api.example.com')).toThrow(
                /embedded credentials are not allowed/i
            )
        })

        it('L3: buildVocabulary scopes tags and entry types by projectNumber', async () => {
            const db = new DatabaseAdapter(':memory:')
            await db.initialize()
            try {
                db.createEntry({ content: 'p5', tags: ['proj5-only'], projectNumber: 5 })
                db.createEntry({ content: 'p7', tags: ['secret-proj7-tag'], projectNumber: 7 })
                const nativeDb = (db as unknown as { connection: { getNativeDb(): Parameters<typeof buildVocabulary>[0] } }).connection.getNativeDb()
                const vocabP5 = buildVocabulary(nativeDb, '*', 5)
                expect(vocabP5).toContain('proj5-only')
                expect(vocabP5).not.toContain('secret-proj7-tag')
            } finally {
                db.close()
            }
        })

        it('L4: unpackGitHubFetches redacts secret-bearing rejection reasons', () => {
            const secretErr = new Error('Authorization: Bearer ghp_secret1234567890abcdef failed')
            const unpacked = unpackGitHubFetches({
                ciStatusResult: { status: 'rejected', reason: secretErr },
                issuesAndPrsResult: { status: 'fulfilled', value: { openIssues: 0, openPRs: 0 } },
                milestonesResult: { status: 'fulfilled', value: { items: [] } },
                insightsResult: { status: 'fulfilled', value: {} },
                copilotReviewsResult: { status: 'fulfilled', value: undefined },
                localGitStatusResult: { status: 'fulfilled', value: { modified: 0, untracked: 0, isClean: true } },
            })
            expect(unpacked.degradedReasons[0]).not.toContain('ghp_secret1234567890abcdef')
        })
    })

    describe('AP1–AP4: Pass 105 prompt revision and security gates', () => {
        it('bumps AUDIT_PROMPT_REVISION and includes Pass 105 security gates', async () => {
            expect(AUDIT_PROMPT_REVISION).toBe('2026-11-26-audit-pass116')
            const secDef = getSecurityAuditPromptDefinition()
            const rendered = await Promise.resolve(
                secDef.handler(
                    { target: 'memory-journal-mcp' },
                    { searchByDateRange: () => ({ entries: [] }) } as never
                )
            )
            const text = rendered.messages[0]?.content.text ?? ''
            expect(text).toContain('Prompt revision: 2026-11-26-audit-pass116')
            expect(text).toContain('(?ims-ims:...)')
            expect(text).toContain('workspacesConflict')
            expect(text).toContain('buildVocabulary')
            expect(text).toContain('requiresAdminScope')
        })
    })
})
