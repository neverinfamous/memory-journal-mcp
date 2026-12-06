/**
 * Unit tests for P1-1 anchor staleness de-noising:
 * - non-semantic commit subject classifier (`docs`, `style`, `chore(docs|badges)`)
 * - prefetched commit counter skipping non-semantic commits
 * - `stale -> valid` revert when no semantic commits remain
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import {
    countSemanticCommits,
    isNonSemanticCommitSubject,
    SEMANTIC_COMMIT_SCAN_CAP,
} from '../../src/handlers/tools/git-staleness-noise.js'
import { prefetchCommitFilesSince } from '../../src/handlers/tools/git-commit-helpers.js'
import { buildPrefetchedCommitCounter } from '../../src/handlers/tools/git-staleness-prefetch.js'
import { runCheckEntryStaleness } from '../../src/handlers/tools/git-staleness.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import {
    getActiveProjectRegistry,
    setActiveProjectRegistry,
} from '../../src/codemode/normalizers/generic-field-aliases.js'

describe('isNonSemanticCommitSubject', () => {
    it('classifies docs, style, and chore(docs|badges) commits as non-semantic', () => {
        expect(isNonSemanticCommitSubject('docs: update README')).toBe(true)
        expect(isNonSemanticCommitSubject('docs(comments): remediate pass 7')).toBe(true)
        expect(isNonSemanticCommitSubject('style(lint): format files')).toBe(true)
        expect(isNonSemanticCommitSubject('chore(docs): update test badges')).toBe(true)
        expect(isNonSemanticCommitSubject('chore(badges)!: refresh shields')).toBe(true)
    })

    it('treats semantic commits, other chore scopes, and non-conventional messages as semantic', () => {
        expect(isNonSemanticCommitSubject('chore(vendor): sync lib-agent-exec')).toBe(false)
        expect(isNonSemanticCommitSubject('chore: release prep')).toBe(false)
        expect(isNonSemanticCommitSubject('fix(briefing): guard cache')).toBe(false)
        expect(isNonSemanticCommitSubject('feat: add option')).toBe(false)
        expect(isNonSemanticCommitSubject('garbage without colon')).toBe(false)
        expect(isNonSemanticCommitSubject('docs(): empty scope')).toBe(false)
        expect(isNonSemanticCommitSubject('')).toBe(false)
    })
})

describe('countSemanticCommits', () => {
    it('counts only semantic subjects, capped at the report cap', () => {
        const subjects = ['docs: a', 'fix: b', 'feat: c', 'style: d', 'fix: e']
        expect(countSemanticCommits(subjects, SEMANTIC_COMMIT_SCAN_CAP, 25)).toBe(3)
        expect(countSemanticCommits(subjects, SEMANTIC_COMMIT_SCAN_CAP, 2)).toBe(2)
        expect(countSemanticCommits([], SEMANTIC_COMMIT_SCAN_CAP, 25)).toBe(0)
        expect(countSemanticCommits(['docs: a', 'style: b'], SEMANTIC_COMMIT_SCAN_CAP, 25)).toBe(0)
    })

    it('fails closed when the scan window is exhausted with only non-semantic commits', () => {
        const wall = Array.from({ length: SEMANTIC_COMMIT_SCAN_CAP }, (_v, i) => `docs(comments): pass ${String(i)}`)
        expect(countSemanticCommits(wall, SEMANTIC_COMMIT_SCAN_CAP, 25)).toBe(25)
        expect(countSemanticCommits(wall, SEMANTIC_COMMIT_SCAN_CAP, 5)).toBe(5)
        expect(countSemanticCommits(wall, SEMANTIC_COMMIT_SCAN_CAP, 0)).toBe(1)
        // A partial window with zero semantic commits is a genuine zero.
        expect(countSemanticCommits(wall.slice(0, 10), SEMANTIC_COMMIT_SCAN_CAP, 25)).toBe(0)
    })
})

describe('buildPrefetchedCommitCounter non-semantic filtering', () => {
    it('skips commits flagged nonSemantic while counting semantic commits', () => {
        const counter = buildPrefetchedCommitCounter(
            [
                {
                    date: '2026-12-05T08:00:00Z',
                    files: [{ file: 'src/a.ts' }],
                    nonSemantic: true,
                },
                {
                    date: '2026-12-05T09:00:00Z',
                    files: [{ file: 'src/b.ts' }],
                },
            ],
            500,
            20
        )

        expect(counter('src/a.ts', '2026-12-01T00:00:00Z')).toBe(0)
        expect(counter('src/b.ts', '2026-12-01T00:00:00Z')).toBe(1)
    })
})

describe('runCheckEntryStaleness stale -> valid revert', () => {
    let tempDir: string
    let db: DatabaseAdapter

    beforeEach(async () => {
        tempDir = path.join(os.tmpdir(), `mj-staleness-unit-${crypto.randomUUID()}`)
        fs.mkdirSync(path.join(tempDir, 'src'), { recursive: true })
        fs.writeFileSync(path.join(tempDir, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
    })

    afterEach(() => {
        db.close()
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('reverts a persisted stale anchor back to valid when 0 semantic commits remain', async () => {
        const entry = db.createEntry({
            content: 'Decision with stale anchor from doc churn',
            entryType: 'project_decision',
            workspaceId: 'test-ws',
            projectNumber: 1,
            anchors: [{ anchorPath: 'src/a.ts', anchorType: 'file', status: 'stale' }],
        })

        const cfg = {
            projectRegistry: {
                'test-ws': { path: tempDir, project_number: 1 },
            },
        }
        const res = (await runCheckEntryStaleness(
            { entry_id: entry.id, workspace_id: 'test-ws', project_number: 1 },
            { db, progress: null, config: cfg },
            async () => 0
        )) as {
            success: boolean
            results: { oldStatus: string; newStatus: string; commitsSince: number }[]
        }

        expect(res.success).toBe(true)
        expect(res.results).toHaveLength(1)
        expect(res.results[0]).toMatchObject({
            oldStatus: 'stale',
            newStatus: 'valid',
            commitsSince: 0,
        })
        const updatedAnchors = db.getAnchorsByEntryId(entry.id, 'test-ws')
        expect(updatedAnchors[0]?.status).toBe('valid')
    })

    it('honors limit > 20 in single-workspace batch mode and skips unanchored flood entries', async () => {
        const anchoredIds: number[] = []
        for (let i = 0; i < 25; i++) {
            const e = db.createEntry({
                content: `Anchored decision ${String(i)}`,
                entryType: 'project_decision',
                workspaceId: 'test-ws',
                projectNumber: 1,
                anchors: [{ anchorPath: 'src/a.ts', anchorType: 'file', status: 'stale' }],
            })
            anchoredIds.push(e.id)
        }
        // Flood 30 newer unanchored entries after the anchored decisions.
        for (let i = 0; i < 30; i++) {
            db.createEntry({
                content: `Unanchored note ${String(i)}`,
                entryType: 'technical_note',
                workspaceId: 'test-ws',
                projectNumber: 1,
            })
        }

        const cfg = {
            projectRegistry: {
                'test-ws': { path: tempDir, project_number: 1 },
            },
        }
        const res = (await runCheckEntryStaleness(
            { workspace_id: 'test-ws', project_number: 1, limit: 25 },
            { db, progress: null, config: cfg },
            async () => 0
        )) as { success: boolean; results: { anchorId: number; newStatus: string }[] }

        expect(res.success).toBe(true)
        expect(res.results).toHaveLength(25)
        expect(anchoredIds).toHaveLength(25)
    })

    it('heals repo path, owner/repo slug, repoName, repository, and 2-arg positional options for staleness tools', async () => {
        const registry = {
            'memory-journal-mcp': { path: tempDir, project_number: 5 },
        }
        const prevRegistry = getActiveProjectRegistry()
        setActiveProjectRegistry(registry)
        try {
            const coPath = applyArgInterceptions('check_entry_staleness', [
                {
                    entry_id: 10,
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                    repo: tempDir,
                },
            ])
            expect('args' in coPath).toBe(true)
            if ('args' in coPath) {
                expect(coPath.args[0]).toEqual({
                    entry_id: 10,
                    workspace_id: 'memory-journal-mcp',
                    project_number: 5,
                })
            }

            const slugOnly = applyArgInterceptions('checkEntryStaleness', [
                { entry_id: 10, repository: 'neverinfamous/memory-journal-mcp' },
            ])
            expect('args' in slugOnly).toBe(true)
            if ('args' in slugOnly) {
                expect(slugOnly.args[0]).toEqual({
                    entry_id: 10,
                    workspace_id: 'memory-journal-mcp',
                })
            }

            const twoArg = applyArgInterceptions('checkEntryStaleness', [
                10,
                { repoName: 'memory-journal-mcp' },
            ])
            expect('args' in twoArg).toBe(true)
            if ('args' in twoArg) {
                expect(twoArg.args[1]).toEqual({ workspace_id: 'memory-journal-mcp' })
            }

            const markRepo = applyArgInterceptions('mark_anchors_stale', [
                { updates: [{ id: 1, status: 'valid' }], repo: tempDir },
            ])
            expect('args' in markRepo).toBe(true)
            if ('args' in markRepo) {
                expect(markRepo.args[0]).toEqual({
                    updates: [{ id: 1, status: 'valid' }],
                    workspace_id: 'memory-journal-mcp',
                })
            }

            const conflict = applyArgInterceptions('check_entry_staleness', [
                { entry_id: 10, workspace_id: 'other-ws', repo: 'memory-journal-mcp' },
            ])
            expect('args' in conflict).toBe(true)
            if ('args' in conflict) {
                expect(conflict.args[0]).toEqual({
                    entry_id: 10,
                    workspace_id: 'other-ws',
                    repo: 'memory-journal-mcp',
                })
                const strictRejected = await runCheckEntryStaleness(conflict.args[0], {
                    db,
                    progress: null,
                })
                expect(strictRejected['success']).toBe(false)
            }
        } finally {
            setActiveProjectRegistry(prevRegistry)
        }
    })

    it('uses committer date (%cI) in prefetchCommitFilesSince and fails closed at oldestMs boundary', async () => {
        const { execFileSync } = await import('node:child_process')
        const gitDir = path.join(tempDir, 'git-ci')
        fs.mkdirSync(gitDir, { recursive: true })
        const baseEnv: NodeJS.ProcessEnv = {
            ...process.env,
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'commit.gpgsign',
            GIT_CONFIG_VALUE_0: 'false',
        }
        execFileSync('git', ['init'], { cwd: gitDir, env: baseEnv, stdio: 'ignore', windowsHide: true })
        fs.writeFileSync(path.join(gitDir, 'a.ts'), 'export const v = 1\n', 'utf8')
        execFileSync('git', ['add', 'a.ts'], { cwd: gitDir, env: baseEnv, stdio: 'ignore', windowsHide: true })
        // Simulate a cherry-picked/rebased commit: old author date (2026-01-01), new committer date (2026-12-05).
        execFileSync('git', ['commit', '-m', 'fix: rebased change'], {
            cwd: gitDir,
            env: {
                ...baseEnv,
                GIT_AUTHOR_NAME: 'Dev',
                GIT_AUTHOR_EMAIL: 'dev@example.com',
                GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
                GIT_COMMITTER_NAME: 'Dev',
                GIT_COMMITTER_EMAIL: 'dev@example.com',
                GIT_COMMITTER_DATE: '2026-12-05T10:00:00Z',
            },
            stdio: 'ignore',
            windowsHide: true,
        })

        const prefetched = await prefetchCommitFilesSince('2026-12-01T00:00:00Z', gitDir, 500)
        expect(prefetched).toHaveLength(1)
        const counter = buildPrefetchedCommitCounter(prefetched, 500, 25)
        expect(counter('a.ts', '2026-12-01T00:00:00Z')).toBe(1)

        // Boundary equality on truncated window falls back (returns undefined).
        const truncatedCounter = buildPrefetchedCommitCounter(prefetched, 1, 25)
        expect(truncatedCounter('unseen.ts', '2026-12-05T10:00:00Z')).toBeUndefined()
    })
})
