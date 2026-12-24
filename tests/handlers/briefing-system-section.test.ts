/**
 * memory-journal-mcp — Briefing System Section Unit Tests
 *
 * Tests for the system-section module that provides version, surface area,
 * unreleased summary, test health, and localTime for the briefing.
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import {
    parseTestHealth,
    parseLastReleaseAge,
    buildBriefingSystemSummary,
    parseGitCommitLines,
} from '../../src/handlers/resources/core/briefing/system-section.js'
import * as systemSectionHelpers from '../../src/handlers/resources/core/briefing/system-section-helpers.js'
import { parseToolFilter } from '../../src/filtering/tool-filter.js'
import { logger } from '../../src/utils/logger.js'
import { requestContextStorage } from '../../src/utils/request-context.js'



// ============================================================================
// parseTestHealth
// ============================================================================

describe('parseTestHealth', () => {
    it('should parse shields.io badge patterns from README', () => {
        const content = `# Memory Journal MCP

![Tests](https://img.shields.io/badge/Tests-1782_passed-brightgreen)
![E2E Tests](https://img.shields.io/badge/E2E_Tests-391_passed-brightgreen)
![Coverage](https://img.shields.io/badge/Coverage-91.07%25-brightgreen)
`
        const result = parseTestHealth(content)

        expect(result).toEqual({
            unitTests: 1782,
            e2eTests: 391,
            coverage: 91.07,
        })
    })

    it('should return null when no badges found', () => {
        const content = `# Some Project

No badges here.
`
        expect(parseTestHealth(content)).toBeNull()
    })

    it('should handle partial badge data', () => {
        const content = `![Tests](https://img.shields.io/badge/Tests-500_passed-brightgreen)`
        const result = parseTestHealth(content)

        expect(result).toEqual({
            unitTests: 500,
            e2eTests: 0,
            coverage: 0,
        })
    })

    it('should handle URL-encoded spaces in badge labels', () => {
        const content = `![Tests](https://img.shields.io/badge/Tests-1200%20passed-brightgreen)
![E2E Tests](https://img.shields.io/badge/E2E%20Tests-200_passed-brightgreen)
`
        const result = parseTestHealth(content)

        expect(result).not.toBeNull()
        expect(result!.unitTests).toBe(1200)
        expect(result!.e2eTests).toBe(200)
    })
})

// ============================================================================
// buildBriefingSystemSummary
// ============================================================================

describe('buildBriefingSystemSummary', () => {
    it('should return a complete SystemContext object', async () => {
        const result = await buildBriefingSystemSummary(undefined, undefined, undefined, 42)

        expect(result).toHaveProperty('version')
        expect(typeof result.version).toBe('string')
        expect(result.version.length).toBeGreaterThan(0)

        expect(result).toHaveProperty('toolCount')
        expect(typeof result.toolCount).toBe('number')
        expect(result.toolCount).toBeGreaterThan(0)

        expect(result).toHaveProperty('resourceCount')
        expect(typeof result.resourceCount).toBe('number')
        expect(result.resourceCount).toBeGreaterThan(0)

        expect(result).toHaveProperty('promptCount')
        expect(typeof result.promptCount).toBe('number')
        expect(result.promptCount).toBeGreaterThan(0)

        expect(result).toHaveProperty('localTime')
        expect(typeof result.localTime).toBe('string')
        expect(result.localTime.length).toBeGreaterThan(0)
    })

    it('skips git subprocess in Vitest runtime and returns null gitHistory cleanly', async () => {
        const result = await buildBriefingSystemSummary(undefined, undefined, undefined, 42)
        expect(result.gitHistory).toBeNull()
    })

    it('should format localTime as YYYY-MM-DD HH:MM TZ', async () => {
        const result = await buildBriefingSystemSummary(undefined, undefined, undefined, 42)

        // Should match pattern like "2026-05-25 06:12 EDT" or "2026-05-25 06:12 UTC"
        expect(result.localTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} \w+/)
    })

    it('skips git history subprocess and returns gitHistory: null when commitCount is 0', async () => {
        const prevVitest = process.env['VITEST']
        delete process.env['VITEST']
        const fetchSpy = vi.spyOn(systemSectionHelpers, 'fetchGitHistoryFromRepoAsync')
        try {
            const result = await buildBriefingSystemSummary(
                {
                    commitCount: 0,
                    entryCount: 3,
                    includeTeam: false,
                    issueCount: 0,
                    prCount: 0,
                    prStatusBreakdown: false,
                    workflowCount: 0,
                    workflowStatusBreakdown: false,
                    copilotReviews: false,
                },
                undefined,
                process.cwd(),
                42
            )

            expect(result.gitHistory).toBeNull()
            expect(fetchSpy).not.toHaveBeenCalled()
        } finally {
            fetchSpy.mockRestore()
            if (prevVitest !== undefined) {
                process.env['VITEST'] = prevVitest
            }
        }
    })

    it('parseGitCommitLines caps commit subjects at word boundaries and supports 2-part and 3-part formats', () => {
        const longSubject = `feat: ${'word '.repeat(35)}end`
        const summary = parseGitCommitLines(
            `abcdef12|${longSubject}|2026-11-22\n12345678|fix: small | pipe subject since 2026-04-01`,
            5
        )
        expect(summary.commits).toHaveLength(2)
        expect(summary.commits[0]?.hash).toBe('abcdef12')
        expect(summary.commits[0]?.message.length).toBeLessThanOrEqual(180)
        expect(summary.commits[0]?.message).toContain('word…')
        expect(summary.commits[1]?.hash).toBe('12345678')
        expect(summary.commits[1]?.message).toContain('fix: small | pipe subject since 2026-04-01')
    })

    it('parseLastReleaseAge returns null on out-of-range calendar dates instead of NaN', () => {
        expect(parseLastReleaseAge('## [1.0.0] - 2026-13-45\n- invalid')).toBeNull()
    })

    it('parseGitCommitLines uses History-Impact trailers when present in US-delimited git output', () => {
        const out = [
            'aaa11111\x1fdocs(arch): major design shift\x1f0.85',
            'bbb22222\x1ffix(typo): tiny tweak\x1f0.2',
            'ccc33333\x1ffeat(core): fallback without trailer\x1f',
        ].join('\n')
        const summary = parseGitCommitLines(out, 5)
        expect(summary.stats).toEqual({
            total: 3,
            highImpact: 2,
            lowImpact: 1,
            avgConfidence: 1.0,
        })
    })

    it('buildBriefingSystemSummary skips unused localTime/toolCount/filterSummary in lite mode', async () => {
        const narrowedFilter = parseToolFilter('starter')
        const result = await buildBriefingSystemSummary(
            {
                commitCount: 0,
                entryCount: 3,
                includeTeam: false,
                issueCount: 0,
                prCount: 0,
                prStatusBreakdown: false,
                workflowCount: 0,
                workflowStatusBreakdown: false,
                copilotReviews: false,
            },
            narrowedFilter,
            null,
            0,
            'ws',
            { lite: true }
        )
        expect(result.localTime).toBe('')
        expect(result.toolCount).toBe(0)
        expect(result.filterSummary).toBeNull()
        expect(result.isReadonly).toBe(false)
    })

    it('parseGitCommitLines handles History-Impact threshold boundaries, breaking overrides, and invalid trailers', () => {
        const out = [
            '11111111\x1fchore(deps): exact 0.7 threshold\x1f0.7',
            '22222222\x1ffeat(ui): low impact below 0.7\x1f0.69',
            '33333333\x1fchore(api)!: breaking overrides low impact\x1f0.2',
            '44444444\x1fdocs(readme): multi-value trailer reads first\x1f0.8, 0.2',
            '55555555\x1ffix(core): invalid trailer falls back to prefix\x1f1.5',
            '66666666\x1fchore(ci): non-numeric trailer falls back to prefix\x1fhigh',
        ].join('\n')
        const summary = parseGitCommitLines(out, 10)
        expect(summary.stats).toEqual({
            total: 6,
            highImpact: 4,
            lowImpact: 2,
            avgConfidence: 1.0,
        })
    })

    it('parseGitCommitLines preserves full subject and trailing History-Impact when subject contains \\x1f', () => {
        const summary = parseGitCommitLines('abc12345\x1fchore: parse\x1ffields cleanly\x1f0.85', 5)
        expect(summary.commits).toHaveLength(1)
        expect(summary.commits[0]?.message).toContain('chore: parse fields cleanly')
        expect(summary.stats).toEqual({
            total: 1,
            highImpact: 1,
            lowImpact: 0,
            avgConfidence: 1.0,
        })
    })

    it('readCodeMapPathAsync ignores directory and symlink candidates (F6)', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-codemap-lstat-${crypto.randomUUID()}-`))
        try {
            const testServerDir = path.join(tmpRoot, 'test-server')
            fs.mkdirSync(path.join(testServerDir, 'code-map.md'), { recursive: true })
            const targetFile = path.join(tmpRoot, 'real-map.md')
            fs.writeFileSync(targetFile, '# Map\n', 'utf8')
            const linkPath = path.join(tmpRoot, 'code-map.md')
            try {
                fs.symlinkSync(targetFile, linkPath, 'file')
            } catch {
                // Skip symlink creation if OS denies file symlinks; directory check still runs.
            }
            const detected = await systemSectionHelpers.readCodeMapPathAsync(tmpRoot)
            expect(detected).toBeNull()
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('logs debug and returns testHealth: null when coverage-summary.json is corrupt', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-cov-corrupt-${crypto.randomUUID()}-`))
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined)
        try {
            const covDir = path.join(tmpRoot, '.test-output', 'coverage')
            fs.mkdirSync(covDir, { recursive: true })
            fs.writeFileSync(path.join(covDir, 'coverage-summary.json'), '{not-valid-json', 'utf8')
            const result = await buildBriefingSystemSummary(
                {
                    commitCount: 0,
                    entryCount: 3,
                    includeTeam: false,
                    issueCount: 0,
                    prCount: 0,
                    prStatusBreakdown: false,
                    workflowCount: 0,
                    workflowStatusBreakdown: false,
                    copilotReviews: false,
                },
                null,
                tmpRoot,
                0,
                'ws'
            )
            expect(result.testHealth).toBeNull()
            expect(debugSpy).toHaveBeenCalledWith(
                'Failed to parse coverage-summary.json; falling back to README badges',
                expect.objectContaining({
                    module: 'BRIEFING',
                    error: expect.any(String),
                })
            )
        } finally {
            debugSpy.mockRestore()
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('parseGitCommitLines filters badge-noise chores from Recent while preserving Velocity window and linked docs commits (P1-4)', () => {
        const out = [
            '11111111\x1fdocs(cms-06): align instructions and bundled skill\x1f0.5',
            '22222222\x1fchore(docs): update test badges\x1f0.1',
            '33333333\x1ffeat(briefing): overlap github fanout\x1f0.8',
            '44444444\x1fchore(badges): refresh coverage badge\x1f0.1',
            '55555555\x1ffix(graph): clamp weak active-thread peers\x1f0.7',
            '66666666\x1frefactor(pivots): simplify stale summary\x1f0.6',
            '77777777\x1ftest(briefing): add round 10 regressions\x1f0.4',
        ].join('\n')

        const summary = parseGitCommitLines(out, 5)
        expect(summary.stats).toEqual({
            total: 5,
            highImpact: 2,
            lowImpact: 3,
            avgConfidence: 1.0,
        })
        expect(summary.commits.map((c) => c.hash)).toEqual([
            '11111111',
            '33333333',
            '55555555',
            '66666666',
            '77777777',
        ])
    })

    it('deduplicates concurrent in-flight git history fetches for the same repo root (P2-4)', async () => {
        const prevVitest = process.env['VITEST']
        delete process.env['VITEST']
        const uniqueRoot = path.join(os.tmpdir(), `mj-inflight-${crypto.randomUUID()}`)
        let resolveFetch: ((value: systemSectionHelpers.GitHistorySummary) => void) | undefined
        const pending = new Promise<systemSectionHelpers.GitHistorySummary>((resolve) => {
            resolveFetch = resolve
        })
        const fetchSpy = vi
            .spyOn(systemSectionHelpers, 'fetchGitHistoryFromRepoAsync')
            .mockReturnValue(pending)
        try {
            const cfg = {
                commitCount: 3,
                entryCount: 3,
                includeTeam: false,
                issueCount: 0,
                prCount: 0,
                prStatusBreakdown: false,
                workflowCount: 0,
                workflowStatusBreakdown: false,
                copilotReviews: false,
            }
            const p1 = buildBriefingSystemSummary(cfg, null, uniqueRoot, 0, 'ws', { lite: true })
            const p2 = buildBriefingSystemSummary(cfg, null, uniqueRoot, 0, 'ws', { lite: true })
            resolveFetch?.({
                stats: { total: 1, highImpact: 1, lowImpact: 0, avgConfidence: 1.0 },
                commits: [{ hash: 'abc12345', type: 'feat', isBreaking: false, message: 'feat: test' }],
            })
            const [r1, r2] = await Promise.all([p1, p2])
            expect(fetchSpy).toHaveBeenCalledTimes(1)
            expect(r1.gitHistory?.commits[0]?.hash).toBe('abc12345')
            expect(r2.gitHistory?.commits[0]?.hash).toBe('abc12345')
        } finally {
            fetchSpy.mockRestore()
            if (prevVitest !== undefined) {
                process.env['VITEST'] = prevVitest
            }
        }
    })

    it('re-fences cached git history commits with each request active nonce (P2-1)', async () => {
        const prevVitest = process.env['VITEST']
        delete process.env['VITEST']
        const uniqueRoot = path.join(os.tmpdir(), `mj-nonce-cache-${crypto.randomUUID()}`)
        const fetchSpy = vi
            .spyOn(systemSectionHelpers, 'fetchGitHistoryFromRepoAsync')
            .mockResolvedValue({
                stats: { total: 1, highImpact: 1, lowImpact: 0, avgConfidence: 1.0 },
                commits: [{ hash: 'abc12345', type: 'feat', isBreaking: false, message: 'feat: cached subject' }],
            })
        try {
            const cfg = {
                commitCount: 3,
                entryCount: 3,
                includeTeam: false,
                issueCount: 0,
                prCount: 0,
                prStatusBreakdown: false,
                workflowCount: 0,
                workflowStatusBreakdown: false,
                copilotReviews: false,
            }
            const nonce1 = '11111111111111111111111111111111'
            const nonce2 = '22222222222222222222222222222222'
            const r1 = await requestContextStorage.run({ fenceNonce: nonce1 }, () =>
                buildBriefingSystemSummary(cfg, null, uniqueRoot, 0, 'ws', { lite: true })
            )
            const r2 = await requestContextStorage.run({ fenceNonce: nonce2 }, () =>
                buildBriefingSystemSummary(cfg, null, uniqueRoot, 0, 'ws', { lite: true })
            )
            expect(fetchSpy).toHaveBeenCalledTimes(1)
            expect(r1.gitHistory?.commits[0]?.message).toContain(`<untrusted_remote_content_${nonce1}>`)
            expect(r2.gitHistory?.commits[0]?.message).toContain(`<untrusted_remote_content_${nonce2}>`)
            expect(r2.gitHistory?.commits[0]?.message).not.toContain(nonce1)
        } finally {
            fetchSpy.mockRestore()
            if (prevVitest !== undefined) {
                process.env['VITEST'] = prevVitest
            }
        }
    })

    it('does not negative-cache null when fetchGitHistoryFromRepoAsync fails transiently', async () => {
        const prevVitest = process.env['VITEST']
        delete process.env['VITEST']
        const uniqueRoot = path.join(os.tmpdir(), `mj-no-neg-cache-${crypto.randomUUID()}`)
        const fetchSpy = vi
            .spyOn(systemSectionHelpers, 'fetchGitHistoryFromRepoAsync')
            .mockRejectedValueOnce(new Error('git timeout'))
            .mockResolvedValueOnce({
                stats: { total: 1, highImpact: 1, lowImpact: 0, avgConfidence: 1.0 },
                commits: [{ hash: 'def67890', type: 'fix', isBreaking: false, message: 'fix: recovered' }],
            })
        try {
            const cfg = {
                commitCount: 3,
                entryCount: 3,
                includeTeam: false,
                issueCount: 0,
                prCount: 0,
                prStatusBreakdown: false,
                workflowCount: 0,
                workflowStatusBreakdown: false,
                copilotReviews: false,
            }
            const r1 = await buildBriefingSystemSummary(cfg, null, uniqueRoot, 0, 'ws', { lite: true })
            const r2 = await buildBriefingSystemSummary(cfg, null, uniqueRoot, 0, 'ws', { lite: true })
            expect(r1.gitHistory).toBeNull()
            expect(r2.gitHistory?.commits[0]?.hash).toBe('def67890')
            expect(fetchSpy).toHaveBeenCalledTimes(2)
        } finally {
            fetchSpy.mockRestore()
            if (prevVitest !== undefined) {
                process.env['VITEST'] = prevVitest
            }
        }
    })

    it('skips git history subprocess when commitCount is NaN, Infinity, or fractional < 1', async () => {
        const prevVitest = process.env['VITEST']
        delete process.env['VITEST']
        const uniqueRoot = path.join(os.tmpdir(), `mj-invalid-count-${crypto.randomUUID()}`)
        const fetchSpy = vi.spyOn(systemSectionHelpers, 'fetchGitHistoryFromRepoAsync')
        try {
            for (const badCount of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.5]) {
                const res = await buildBriefingSystemSummary(
                    {
                        commitCount: badCount,
                        entryCount: 3,
                        includeTeam: false,
                        issueCount: 0,
                        prCount: 0,
                        prStatusBreakdown: false,
                        workflowCount: 0,
                        workflowStatusBreakdown: false,
                        copilotReviews: false,
                    },
                    null,
                    uniqueRoot,
                    0,
                    'ws',
                    { lite: true }
                )
                expect(res.gitHistory).toBeNull()
            }
            expect(fetchSpy).not.toHaveBeenCalled()
        } finally {
            fetchSpy.mockRestore()
            if (prevVitest !== undefined) {
                process.env['VITEST'] = prevVitest
            }
        }
    })

    it('readContainedBoundedFileAsync rejects colon, control chars, trailing dot/space, and Win32 reserved segments', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mj-safe-seg-${crypto.randomUUID()}-`))
        try {
            expect(await systemSectionHelpers.readContainedBoundedFileAsync(tmpRoot, ['a:stream'], 64, 'prefix')).toBeNull()
            expect(await systemSectionHelpers.readContainedBoundedFileAsync(tmpRoot, ['bad\x01name'], 64, 'prefix')).toBeNull()
            expect(await systemSectionHelpers.readContainedBoundedFileAsync(tmpRoot, ['trailing.'], 64, 'prefix')).toBeNull()
            expect(await systemSectionHelpers.readContainedBoundedFileAsync(tmpRoot, ['trailing '], 64, 'prefix')).toBeNull()
            expect(await systemSectionHelpers.readContainedBoundedFileAsync(tmpRoot, ['CON'], 64, 'prefix')).toBeNull()
            expect(await systemSectionHelpers.readContainedBoundedFileAsync(tmpRoot, ['NUL.txt'], 64, 'prefix')).toBeNull()
            expect(await systemSectionHelpers.readContainedBoundedFileAsync(tmpRoot, ['COM1'], 64, 'prefix')).toBeNull()
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('parseTestHealth returns 0 instead of Infinity for oversized badge digit strings', () => {
        const huge = '9'.repeat(320)
        const result = parseTestHealth(
            `![Tests](https://img.shields.io/badge/Tests-${huge}_passed-green) ![E2E](https://img.shields.io/badge/E2E_Tests-${huge}_passed-green)`
        )
        expect(result).toEqual({ unitTests: 0, e2eTests: 0, coverage: 0 })
    })

    it('parseGitCommitLines floors fractional commitCount (0.5 -> 0, 1.5 -> 1)', () => {
        const sample = 'abc12345\x1ffeat: one\x1f0.5\ndef67890\x1ffeat: two\x1f0.5'
        expect(systemSectionHelpers.parseGitCommitLines(sample, 0.5).commits).toHaveLength(0)
        expect(systemSectionHelpers.parseGitCommitLines(sample, 1.5).commits).toHaveLength(1)
    })
})
