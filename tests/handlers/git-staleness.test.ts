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
import { buildPrefetchedCommitCounter } from '../../src/handlers/tools/git-staleness-prefetch.js'
import { runCheckEntryStaleness } from '../../src/handlers/tools/git-staleness.js'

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
})
