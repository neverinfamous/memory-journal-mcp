/**
 * Resource Handler Coverage Tests — Targeted Gap Closure
 *
 * Tests for remaining uncovered lines in:
 * - handlers/resources/index.ts: getBaseUri non-memory URL, template match + ResourceResult
 * - handlers/resources/templates.ts: invalid params for template resources
 * - handlers/resources/core.ts: CI status branches
 */

import * as crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readResource } from '../../src/handlers/resources/index.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { enrichCommits } from '../../src/github/commit-references/index.js'
import {
    collapseShortCommitPrefixes,
    groupCommitsByIssue,
} from '../../src/handlers/resources/template-helpers.js'

describe('Resource Handler Coverage', () => {
    let db: DatabaseAdapter
    const testDbPath = './.test-output/vitest/test-resource-coverage.db'

    beforeAll(async () => {
        db = new DatabaseAdapter(testDbPath)
        Object.assign(db, {
            briefingConfig: {
                allowedIoRoots: [process.cwd(), __dirname],
            },
        })
        await db.initialize()

        // Create entries with project/issue/PR links for template tests
        db.createEntry({
            content: 'Resource coverage test entry',
            tags: ['resource-test'],
            projectNumber: 42,
            issueNumber: 7,
            prNumber: 3,
        })
    })

    afterAll(() => {
        db.close()
        try {
            const fs = require('node:fs')
            if (fs.existsSync(testDbPath)) fs.unlinkSync(testDbPath)
        } catch {
            // cleanup
        }
    })

    // ========================================================================
    // handlers/resources/index.ts — getBaseUri, template matching
    // ========================================================================

    describe('readResource - base URI parsing', () => {
        it('should handle memory:// URIs with supported query parameters and reject unknown ones', async () => {
            const result = await readResource('memory://briefing?pin_session=false', db)
            expect(result.data).toBeDefined()
            await expect(readResource('memory://recent?limit=5&format=brief', db)).rejects.toThrow(
                "Unknown 'limit' query parameter for memory://recent"
            )
        })

        it('should throw for unknown resource URI', async () => {
            await expect(readResource('memory://nonexistent-resource-xyz', db)).rejects.toThrow(
                'Resource not found: memory://nonexistent-resource-xyz'
            )
        })

        it('should throw for non-memory URI schemes', async () => {
            await expect(readResource('https://example.com/unknown', db)).rejects.toThrow(
                'Resource not found: https://example.com/unknown'
            )
        })
    })

    // ========================================================================
    // handlers/resources/templates.ts — invalid template params (lines 33, 67, 100)
    // ========================================================================

    describe('template resources — invalid params', () => {
        it('should return error for invalid project timeline number', async () => {
            await expect(readResource('memory://projects/abc/timeline', db)).rejects.toThrow()
        })

        it('should return entries for valid project timeline', async () => {
            const result = await readResource('memory://projects/42/timeline', db)
            const data = result.data as { projectNumber: number; entries: unknown[] }
            expect(data.projectNumber).toBe(42)
            expect(data.entries).toBeDefined()
        })

        it('should return error for invalid issue entries number', async () => {
            await expect(readResource('memory://issues/abc/entries', db)).rejects.toThrow()
        })

        it('should return entries for valid issue entries', async () => {
            const result = await readResource('memory://issues/7/entries', db)
            const data = result.data as { issueNumber: number; entries: unknown[] }
            expect(data.issueNumber).toBe(7)
        })

        it('should return error for invalid PR entries number', async () => {
            await expect(readResource('memory://prs/abc/entries', db)).rejects.toThrow()
        })

        it('should return entries for valid PR entries', async () => {
            const result = await readResource('memory://prs/3/entries', db)
            const data = result.data as { prNumber: number; entries: unknown[] }
            expect(data.prNumber).toBe(3)
        })

        it('should return error for invalid PR timeline number', async () => {
            await expect(readResource('memory://prs/abc/timeline', db)).rejects.toThrow()
        })

        it('should return timeline without GitHub for valid PR', async () => {
            const result = await readResource('memory://prs/3/timeline', db)
            const data = result.data as {
                prNumber: number
                prMetadata: null
                timelineNote: string
            }
            expect(data.prNumber).toBe(3)
            expect(data.prMetadata).toBeNull()
            expect(data.timelineNote).toContain('unavailable')
        })

        it('should return error for invalid kanban project number', async () => {
            await expect(readResource('memory://kanban/abc', db)).rejects.toThrow()
        })

        it('should return error for kanban without github', async () => {
            const result = await readResource('memory://kanban/1', db)
            const data = result.data as { error: string }
            expect(data.error).toContain('not available')
        })


    })

    // Note: health endpoint is served by HttpTransport, not as a memory:// resource.

    // ========================================================================
    // handlers/resources/core.ts — instructions resource
    // ========================================================================

    describe('core resources — instructions', () => {
        it('should return instructions text', async () => {
            const result = await readResource('memory://instructions', db)
            expect(result.data).toBeDefined()
            expect(typeof result.data).toBe('string')
        })
    })

    // ========================================================================
    // handlers/resources/core.ts — briefing resource
    // ========================================================================

    describe('core resources — briefing', () => {
        it('should return briefing data', async () => {
            const result = await readResource('memory://briefing', db)
            expect(result.data).toBeDefined()
        })
    })

    // ========================================================================
    // handlers/resources/core.ts — recent with entry_type filter
    // ========================================================================

    describe('core resources — recent rejects unsupported query params', () => {
        it('should return recent entries for bare memory://recent and reject unsupported limit param', async () => {
            const result = await readResource('memory://recent', db)
            const data = result.data as { entries: unknown[] }
            expect(data.entries).toBeDefined()
            await expect(readResource('memory://recent?limit=3', db)).rejects.toThrow(
                "Unknown 'limit' query parameter for memory://recent"
            )
        })
    })

    // ========================================================================
    // New optional resources — rules, workflows, skills
    // ========================================================================

    describe('core resources — memory://rules', () => {
        it('should return configured:false when RULES_FILE_PATH is not set', async () => {
            const originalEnv = process.env['RULES_FILE_PATH']
            delete process.env['RULES_FILE_PATH']

            await expect(readResource('memory://rules', db)).rejects.toThrow('RULES_FILE_PATH')

            // Restore
            if (originalEnv !== undefined) process.env['RULES_FILE_PATH'] = originalEnv
        })

        it('should return error when RULES_FILE_PATH points to nonexistent file', async () => {
            const originalPath = require('node:path')
            process.env['RULES_FILE_PATH'] = originalPath.join(
                process.cwd(),
                'nonexistent/path/RULES.md'
            )

            await expect(readResource('memory://rules', db)).rejects.toThrow('Could not read rules file')

            delete process.env['RULES_FILE_PATH']
        })
    })

    describe('core resources — memory://workflows', () => {
        it('should return configured:false when MEMORY_JOURNAL_WORKFLOW_SUMMARY is not set', async () => {
            const originalEnv = process.env['MEMORY_JOURNAL_WORKFLOW_SUMMARY']
            delete process.env['MEMORY_JOURNAL_WORKFLOW_SUMMARY']

            await expect(readResource('memory://workflows', db)).rejects.toThrow('No workflow summary')

            if (originalEnv !== undefined)
                process.env['MEMORY_JOURNAL_WORKFLOW_SUMMARY'] = originalEnv
        })

        it('should return workflow summary when MEMORY_JOURNAL_WORKFLOW_SUMMARY is set', async () => {
            process.env['MEMORY_JOURNAL_WORKFLOW_SUMMARY'] = 'deploy, release, audit'

            const result = await readResource('memory://workflows', db)
            const data = result.data as { configured: boolean; summary: string }
            expect(data.configured).toBe(true)
            expect(data.summary).toBe('deploy, release, audit')

            delete process.env['MEMORY_JOURNAL_WORKFLOW_SUMMARY']
        })
    })

    describe('core resources — memory://skills', () => {
        it('should return shipped skills even when SKILLS_DIR_PATH is not set', async () => {
            const originalEnv = process.env['SKILLS_DIR_PATH']
            delete process.env['SKILLS_DIR_PATH']

            const result = await readResource('memory://skills', db)
            const data = result.data as {
                configured: boolean
                skills: { name: string; excerpt: string; source: string }[]
                count: number
            }
            expect(data.configured).toBe(true)
            expect(data.count).toBeGreaterThanOrEqual(1)
            expect(data.skills).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        name: 'memory-journal-mcp',
                        source: 'shipped',
                    }),
                ])
            )

            // Restore
            if (originalEnv !== undefined) process.env['SKILLS_DIR_PATH'] = originalEnv
        }, 15000)

        it('should return error when SKILLS_DIR_PATH points to nonexistent directory', async () => {
            const originalPath = require('node:path')
            process.env['SKILLS_DIR_PATH'] = originalPath.join(
                process.cwd(),
                'nonexistent/skills/dir'
            )

            await expect(readResource('memory://skills', db)).rejects.toThrow('does not exist')

            delete process.env['SKILLS_DIR_PATH']
        })

        it('should scan existing directory and return skill list', async () => {
            const originalPath = require('node:path')
            process.env['SKILLS_DIR_PATH'] = originalPath.join(process.cwd(), 'tests')

            const result = await readResource('memory://skills', db)
            const data = result.data as {
                configured: boolean
                skillsDir: string
                skills: { name: string; path: string; excerpt: string }[]
                count: number
            }
            expect(data.configured).toBe(true)
            expect(data.skills).toBeDefined()
            expect(typeof data.count).toBe('number')

            delete process.env['SKILLS_DIR_PATH']
        }, 10000)
    })

    describe('commit enrichment deduplication across short and full SHAs', () => {
        it('deduplicates commits in enrichCommits and groupCommitsByIssue when both short and full SHAs exist', async () => {
            const gitDir = fs.mkdtempSync(
                path.join(os.tmpdir(), `mj-res-cov-git-${crypto.randomUUID()}-`)
            )
            try {
                const gitEnv: NodeJS.ProcessEnv = {
                    ...process.env,
                    GIT_AUTHOR_NAME: 'Test Author',
                    GIT_AUTHOR_EMAIL: 'test@example.com',
                    GIT_COMMITTER_NAME: 'Test Author',
                    GIT_COMMITTER_EMAIL: 'test@example.com',
                }
                const runGit = (args: string[]): string =>
                    execFileSync('git', args, {
                        cwd: gitDir,
                        encoding: 'utf8',
                        env: gitEnv,
                        stdio: ['ignore', 'pipe', 'pipe'],
                        windowsHide: true,
                    }).trim()
                runGit(['init', '--quiet'])
                fs.writeFileSync(path.join(gitDir, 'file.txt'), 'hello\n', 'utf8')
                runGit(['add', '.'])
                runGit([
                    '-c',
                    'commit.gpgsign=false',
                    'commit',
                    '--quiet',
                    '--no-verify',
                    '-m',
                    'fix: resolve #55',
                ])
                const fullSha = runGit(['rev-parse', 'HEAD'])
                const shortSha = fullSha.slice(0, 7)

                const enriched = await enrichCommits(gitDir, [shortSha, fullSha])
                expect(enriched).toHaveLength(1)
                expect(enriched[0]?.hash).toBe(fullSha)
                expect(collapseShortCommitPrefixes([shortSha, fullSha], enriched)).toEqual([
                    fullSha,
                ])

                // Simulate resolved issue reference to verify by-issue grouping has 1 entry
                const grouped = groupCommitsByIssue(
                    enriched.map((c) => ({
                        ...c,
                        references: c.references.map((r) => ({ ...r, type: 'issue' as const })),
                    }))
                )
                expect(grouped).toHaveLength(1)
                expect(grouped[0]?.commits).toHaveLength(1)

                const emptyIssue = await readResource('memory://issues/999999/entries', db)
                expect((emptyIssue.data as { count: number; hint?: string }).count).toBe(0)
                expect((emptyIssue.data as { count: number; hint?: string }).hint).toContain(
                    'No journal entries linked to this issue'
                )
            } finally {
                fs.rmSync(gitDir, { recursive: true, force: true })
            }
        }, 15_000)
    })

    describe('github resource traversal slug rejection', () => {
        it('rejects percent-encoded dot-segment slugs such as %2E%2E%2F%2E%2E', async () => {
            await expect(readResource('memory://github/status/%2E%2E%2F%2E%2E', db)).rejects.toThrow(
                /Invalid (?:resource URI path segments|repository name format)/
            )
            await expect(readResource('memory://github/status/..', db)).rejects.toThrow(
                /Invalid (?:resource URI path segments|repository name format)/
            )
        })
    })
})
