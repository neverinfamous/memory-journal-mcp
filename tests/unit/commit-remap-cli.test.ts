import { spawnSync } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/database-adapter.js'
import {
    parseCommitRemapRequest,
    remapCommitShasInProcess,
} from '../../src/cli/commands/commit-remap.js'

const SHA_A_OLD = '1111111111111111111111111111111111111111'
const SHA_A_NEW = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const SHA_B_OLD = '2222222222222222222222222222222222222222'
const SHA_B_NEW = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

describe('commit-remap CLI & in-process SHA remapper', () => {
    const tempDirs: string[] = []

    function createFixture(): {
        dir: string
        repoDir: string
        dbPath: string
        configPath: string
    } {
        const dir = path.join(os.tmpdir(), `mj-commit-remap-${crypto.randomUUID()}`)
        const repoDir = path.join(dir, 'commit')
        fs.mkdirSync(repoDir, { recursive: true })
        tempDirs.push(dir)
        const dbPath = path.join(dir, 'journal.db')
        const configPath = path.join(dir, 'memory-journal.config.json')
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                db: dbPath,
                projectRegistry: {
                    commit: { path: repoDir, project_number: 69 },
                    other: { path: path.join(dir, 'other'), project_number: 70 },
                },
            }),
            'utf8'
        )
        return { dir, repoDir, dbPath, configPath }
    }

    afterEach(() => {
        while (tempDirs.length > 0) {
            const d = tempDirs.pop()
            if (d !== undefined) fs.rmSync(d, { recursive: true, force: true })
        }
    })

    it('updates target commit-narrative in-place, remaps session-summary short SHAs without clobbering metadata, remaps audit_runs.head_sha, and probes target indexes', async () => {
        const { repoDir, dbPath, configPath } = createFixture()
        const seedDb = new DatabaseAdapter(dbPath, {
            projectRegistry: {
                commit: { path: repoDir, project_number: 69 },
                other: { path: path.join(repoDir, '..', 'other'), project_number: 70 },
            },
        })
        let narrativeAId: number
        let narrativeBId: number
        let summaryId: number
        try {
            await seedDb.initialize()
            const narrativeA = seedDb.createEntry({
                content: `Original narrative for A\n\nCommit: ${SHA_A_OLD}`,
                entryType: 'technical_note',
                tags: ['commit-narrative'],
                workspaceId: 'commit',
                projectNumber: 69,
                impactScore: 0.3,
                trustScore: 0.25,
                validationStatus: 'passed',
                autoContext: JSON.stringify({ type: 'session-commits', commits: [SHA_A_OLD] }),
                anchors: [{ anchorPath: 'src/old.ts', anchorType: 'file' }],
            })
            narrativeAId = narrativeA.id

            const narrativeB = seedDb.createEntry({
                content: `Child narrative for B\n\nCommit: ${SHA_B_OLD}`,
                entryType: 'technical_note',
                tags: ['commit-narrative'],
                workspaceId: 'commit',
                projectNumber: 69,
                impactScore: 0.4,
                trustScore: 0.5,
                validationStatus: 'passed',
                autoContext: JSON.stringify({ type: 'session-commits', commits: [SHA_B_OLD] }),
            })
            narrativeBId = narrativeB.id

            const summary = seedDb.createEntry({
                content: '## Accomplished\n- Shipped A and B\n\n## Unfinished / Blocked\n- None\n\n## Context for Next Session\n- Ready\n\n## Commits\n- See auto_context',
                entryType: 'retrospective',
                significanceType: 'milestone',
                tags: ['session-summary'],
                workspaceId: 'commit',
                projectNumber: 69,
                impactScore: 0.8,
                trustScore: 0.9,
                validationStatus: 'passed',
                autoContext: JSON.stringify({ commits: [SHA_A_OLD.slice(0, 7), SHA_B_OLD.slice(0, 8)] }),
            })
            summaryId = summary.id

            // Single-commit session-summary carrying type: 'session-commits' must NOT be clobbered by updatedTarget!
            seedDb.createEntry({
                content: '## Accomplished\n- Shipped A\n\n## Unfinished / Blocked\n- None\n\n## Context for Next Session\n- Ready\n\n## Commits\n- A',
                entryType: 'retrospective',
                tags: ['session-summary'],
                workspaceId: 'commit',
                projectNumber: 69,
                impactScore: 0.85,
                trustScore: 0.92,
                validationStatus: 'passed',
                autoContext: JSON.stringify({ type: 'session-commits', commits: [SHA_A_OLD] }),
            })

            seedDb.recordAuditRun({
                workspaceId: 'commit',
                projectNumber: 69,
                auditKind: 'code-quality',
                tier: 'core',
                scopePaths: ['src/commit.ts'],
                headSha: SHA_A_OLD,
                passCount: 3,
                outcome: 'converged',
                openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
            })
            seedDb.recordAuditRun({
                workspaceId: 'commit',
                projectNumber: 69,
                auditKind: 'security',
                tier: 'core',
                scopePaths: ['src/commit-security.ts'],
                headSha: SHA_B_OLD,
                passCount: 1,
                outcome: 'passed',
                openCounts: { critical: 0, high: 0, moderate: 0, low: 0 },
            })

            const nativeDb = seedDb.getNativeDb()
            nativeDb.pragma('ANALYZE')
            const prefixesJson = JSON.stringify([SHA_A_OLD.slice(0, 7), SHA_B_OLD.slice(0, 7)])
            const mjPlan = nativeDb
                .prepare<[string, string], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     WITH prefixes(p7) AS MATERIALIZED (
                         SELECT DISTINCT substr(value, 1, 7) FROM json_each(?)
                     )
                     SELECT id, entry_type, content, auto_context, version
                     FROM memory_journal
                     WHERE workspace_id = ?
                       AND deleted_at IS NULL
                       AND auto_context IS NOT NULL
                       AND auto_context LIKE '%"commits"%'
                       AND EXISTS (
                           SELECT 1 FROM prefixes
                           WHERE instr(lower(memory_journal.auto_context), p7) > 0
                              OR (instr(memory_journal.content, 'Commit: ') > 0 AND instr(lower(memory_journal.content), p7) > 0)
                       )
                     ORDER BY id ASC`
                )
                .all(prefixesJson, 'commit')
                .map((r) => r.detail)
                .join(' | ')
            expect(mjPlan).toContain('idx_memory_journal_ws_autocontext')

            const auditPlan = nativeDb
                .prepare<[string, string], { detail: string }>(
                    `EXPLAIN QUERY PLAN
                     WITH prefixes(p7) AS MATERIALIZED (
                         SELECT DISTINCT substr(value, 1, 7) FROM json_each(?)
                     )
                     SELECT id, head_sha
                     FROM audit_runs
                     WHERE workspace_id = ?
                       AND EXISTS (
                           SELECT 1 FROM prefixes
                           WHERE instr(lower(audit_runs.head_sha), p7) > 0
                       )`
                )
                .all(prefixesJson, 'commit')
                .map((r) => r.detail)
                .join(' | ')
            expect(auditPlan).toContain('idx_audit_runs_ws_')
            seedDb.flushSave()
        } finally {
            seedDb.close()
        }

        const res = await remapCommitShasInProcess({
            cwd: repoDir,
            configPath,
            workspaceId: 'commit',
            projectNumber: 69,
            mappings: [
                { oldSha: SHA_A_OLD, newSha: SHA_A_NEW },
                { oldSha: SHA_B_OLD, newSha: SHA_B_NEW },
            ],
            updatedTarget: {
                oldSha: SHA_A_OLD,
                newSha: SHA_A_NEW,
                impactScore: 0.6,
                trustScore: 0.75,
                validationStatus: 'passed',
                contentBody: 'Amended narrative for A',
                anchors: ['src/new-a.ts', 'src/new-b.ts'],
            },
        })

        expect(res).toEqual({
            success: true,
            workspaceId: 'commit',
            remappedEntries: 4,
            remappedAuditRuns: 2,
            targetEntryUpdated: true,
        })

        const verifyDb = new DatabaseAdapter(dbPath)
        try {
            await verifyDb.initialize()
            const afterA = verifyDb.getEntryById(narrativeAId, 'commit')
            expect(afterA?.impactScore).toBe(0.6)
            expect(afterA?.trustScore).toBe(0.75)
            expect(afterA?.content).toBe(`Amended narrative for A\n\nCommit: ${SHA_A_NEW}`)
            expect(JSON.parse(afterA?.autoContext ?? '{}')).toEqual({
                type: 'session-commits',
                commits: [SHA_A_NEW],
            })
            expect(verifyDb.getAnchorsByEntryId(narrativeAId, 'commit').map((a) => a.anchorPath)).toEqual([
                'src/new-a.ts',
                'src/new-b.ts',
            ])

            const afterB = verifyDb.getEntryById(narrativeBId, 'commit')
            expect(afterB?.impactScore).toBe(0.4)
            expect(afterB?.content).toBe(`Child narrative for B\n\nCommit: ${SHA_B_NEW}`)
            expect(JSON.parse(afterB?.autoContext ?? '{}')).toEqual({
                type: 'session-commits',
                commits: [SHA_B_NEW],
            })

            const afterSummary = verifyDb.getEntryById(summaryId, 'commit')
            expect(afterSummary?.impactScore).toBe(0.8)
            expect(afterSummary?.trustScore).toBe(0.9)
            expect(afterSummary?.content).toContain('## Accomplished')
            expect(JSON.parse(afterSummary?.autoContext ?? '{}')).toEqual({
                commits: [SHA_A_NEW.slice(0, 7), SHA_B_NEW.slice(0, 8)],
            })

            const afterSingleSummary = verifyDb.getEntryById(summaryId + 1, 'commit')
            expect(afterSingleSummary?.impactScore).toBe(0.85)
            expect(afterSingleSummary?.trustScore).toBe(0.92)
            expect(afterSingleSummary?.content).toContain('## Accomplished')
            expect(JSON.parse(afterSingleSummary?.autoContext ?? '{}')).toEqual({
                type: 'session-commits',
                commits: [SHA_A_NEW],
            })

            const runs = verifyDb.listAuditRuns({ workspaceId: 'commit' }).runs
            const shasByKind = new Map(runs.map((r) => [r.auditKind, r.headSha]))
            expect(shasByKind.get('code-quality')).toBe(SHA_A_NEW)
            expect(shasByKind.get('security')).toBe(SHA_B_NEW)
        } finally {
            verifyDb.close()
        }
    })

    it('rejects wildcard workspaces, identical/duplicate SHAs, project conflicts, and mismatched updatedTarget', async () => {
        const { repoDir, dbPath, configPath } = createFixture()
        const db = new DatabaseAdapter(dbPath)
        try {
            await db.initialize()
            db.flushSave()
        } finally {
            db.close()
        }

        expect(() =>
            parseCommitRemapRequest({
                cwd: repoDir,
                workspaceId: '*',
                mappings: [{ oldSha: SHA_A_OLD, newSha: SHA_A_NEW }],
            })
        ).toThrow(/wildcard/i)

        expect(() =>
            parseCommitRemapRequest({
                cwd: repoDir,
                mappings: [{ oldSha: SHA_A_OLD, newSha: SHA_A_OLD }],
            })
        ).toThrow(/must differ/i)

        expect(() =>
            parseCommitRemapRequest({
                cwd: repoDir,
                mappings: [
                    { oldSha: SHA_A_OLD, newSha: SHA_A_NEW },
                    { oldSha: SHA_A_OLD, newSha: SHA_B_NEW },
                ],
            })
        ).toThrow(/Duplicate oldSha/i)

        expect(() =>
            parseCommitRemapRequest({
                cwd: repoDir,
                mappings: [{ oldSha: SHA_A_OLD, newSha: SHA_A_NEW }],
                updatedTarget: { oldSha: SHA_B_OLD, newSha: SHA_B_NEW },
            })
        ).toThrow(/updatedTarget/i)

        await expect(
            remapCommitShasInProcess({
                cwd: repoDir,
                configPath,
                workspaceId: 'commit',
                projectNumber: 70,
                mappings: [{ oldSha: SHA_A_OLD, newSha: SHA_A_NEW }],
            })
        ).rejects.toThrow(/conflicts with registered workspace/i)

        expect(() =>
            parseCommitRemapRequest({
                cwd: `${repoDir}\n`,
                mappings: [{ oldSha: SHA_A_OLD, newSha: SHA_A_NEW }],
            })
        ).toThrow(/Unsafe cwd/i)
        expect(() =>
            parseCommitRemapRequest({
                cwd: repoDir,
                workspaceId: 'demo\n',
                mappings: [{ oldSha: SHA_A_OLD, newSha: SHA_A_NEW }],
            })
        ).toThrow(/Forbidden or wildcard workspaceId/i)
        expect(() =>
            parseCommitRemapRequest({
                cwd: repoDir,
                configPath: `${configPath} `,
                mappings: [{ oldSha: SHA_A_OLD, newSha: SHA_A_NEW }],
            })
        ).toThrow(/Unsafe configPath/i)

        await expect(
            remapCommitShasInProcess({
                cwd: repoDir,
                configPath,
                workspaceId: 'other',
                projectNumber: 70,
                mappings: [{ oldSha: SHA_A_OLD, newSha: SHA_A_NEW }],
            })
        ).rejects.toThrow(/cwd belongs to workspace 'commit'/i)

        await expect(
            remapCommitShasInProcess({
                cwd: repoDir,
                configPath,
                workspaceId: 'unregistered-ws',
                mappings: [{ oldSha: SHA_A_OLD, newSha: SHA_A_NEW }],
            })
        ).rejects.toThrow(/Unregistered workspaceId/i)

        expect(() =>
            parseCommitRemapRequest({
                cwd: repoDir,
                mappings: [{ oldSha: SHA_A_OLD, newSha: SHA_A_NEW }],
                updatedTarget: {
                    oldSha: SHA_A_OLD,
                    newSha: SHA_A_NEW,
                    anchors: ['../escape.ts'],
                },
            })
        ).toThrow(/anchor path/i)
    })

    it('executes built dist/cli/commands/commit-remap.js --stdin-json subprocess contract', async () => {
        const builtEntry = path.resolve(process.cwd(), 'dist', 'cli', 'commands', 'commit-remap.js')
        expect(fs.existsSync(builtEntry)).toBe(true)

        const { repoDir, dbPath, configPath } = createFixture()
        const db = new DatabaseAdapter(dbPath)
        try {
            await db.initialize()
            db.createEntry({
                content: `Subprocess test\n\nCommit: ${SHA_A_OLD}`,
                entryType: 'technical_note',
                tags: ['commit-narrative'],
                workspaceId: 'commit',
                projectNumber: 69,
                autoContext: JSON.stringify({ type: 'session-commits', commits: [SHA_A_OLD] }),
            })
            db.flushSave()
        } finally {
            db.close()
        }

        const missingFlag = spawnSync(process.execPath, [builtEntry], {
            encoding: 'utf8',
            timeout: 20_000,
            windowsHide: true,
        })
        expect(missingFlag.status).toBe(1)
        expect(missingFlag.stderr).toContain('VALIDATION_ERROR')

        const badFlag = spawnSync(process.execPath, [builtEntry, '--unknown'], {
            encoding: 'utf8',
            timeout: 20_000,
            windowsHide: true,
        })
        expect(badFlag.status).toBe(1)
        expect(badFlag.stderr).toContain('VALIDATION_ERROR')

        const badJson = spawnSync(process.execPath, [builtEntry, '--stdin-json'], {
            input: '{bad-json',
            encoding: 'utf8',
            timeout: 20_000,
            windowsHide: true,
        })
        expect(badJson.status).toBe(1)

        const okRun = spawnSync(process.execPath, [builtEntry, '--stdin-json'], {
            input: JSON.stringify({
                cwd: repoDir,
                configPath,
                workspaceId: 'commit',
                projectNumber: 69,
                mappings: [{ oldSha: SHA_A_OLD, newSha: SHA_A_NEW }],
            }),
            env: { ...process.env, DB_PATH: '' },
            encoding: 'utf8',
            timeout: 20_000,
            windowsHide: true,
        })
        expect(okRun.stderr).toBe('')
        expect(okRun.status).toBe(0)
        expect(JSON.parse(okRun.stdout.trim())).toEqual({
            success: true,
            workspaceId: 'commit',
            remappedEntries: 1,
            remappedAuditRuns: 0,
            targetEntryUpdated: false,
        })
    }, 60_000)
})
