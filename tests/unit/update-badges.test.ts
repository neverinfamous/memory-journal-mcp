import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
    applyBadgesToContent,
    buildCommitInvocation,
    countE2eSpecFiles,
    getBadgeColor,
    isPartialPlaywrightRun,
    loadBadgeMetrics,
    parseCliArgs,
    updateBadges,
    updateBadgeTargetFile,
} from '../../scripts/update-badges.js'

function writeJson(filePath: string, data: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(data), 'utf-8')
}

function createSpecFiles(rootDir: string, relativePaths: readonly string[]): void {
    for (const rel of relativePaths) {
        const fullPath = path.join(rootDir, 'tests', 'e2e', rel)
        fs.mkdirSync(path.dirname(fullPath), { recursive: true })
        fs.writeFileSync(fullPath, '// spec\n', 'utf-8')
    }
}

describe('update-badges script helpers', () => {
    let tempDir = ''

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-badges-test-'))
    })

    afterEach(() => {
        if (tempDir.length > 0 && fs.existsSync(tempDir)) {
            fs.rmSync(tempDir, { recursive: true, force: true })
        }
    })

    describe('buildCommitInvocation', () => {
        it('spawns node directly with tsx cli and preserves multi-word --msg argument', () => {
            const inv = buildCommitInvocation(tempDir, ['README.md', 'DOCKER_README.md'])
            expect(inv.command).toBe(process.execPath)
            expect(inv.args[0]).toBe(path.join(tempDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'))
            expect(inv.args[1]).toBe(path.join(tempDir, 'scripts', 'commit.ts'))

            const msgIndex = inv.args.indexOf('--msg')
            expect(msgIndex).toBeGreaterThan(-1)
            expect(inv.args[msgIndex + 1]).toBe('chore(docs): update test badges')
            expect(inv.args).toContain('--add')
            expect(inv.args).toContain('README.md')
            expect(inv.args).toContain('DOCKER_README.md')
        })

        it('uses precompiled dist/vendor/commit/commit.js directly when present', () => {
            const compiledCommit = path.join(tempDir, 'dist', 'vendor', 'commit', 'commit.js')
            fs.mkdirSync(path.dirname(compiledCommit), { recursive: true })
            fs.writeFileSync(compiledCommit, 'export {}\n', 'utf-8')

            const inv = buildCommitInvocation(tempDir, ['README.md'])
            expect(inv.command).toBe(process.execPath)
            expect(inv.args[0]).toBe(compiledCommit)
            expect(inv.args[1]).toBe('--msg')
            expect(inv.args[2]).toBe('chore(docs): update test badges')
        })

        it('falls back to tsx + scripts/commit.ts when compiled bundle is older than source', () => {
            const compiledCommit = path.join(tempDir, 'dist', 'vendor', 'commit', 'commit.js')
            const commitScript = path.join(tempDir, 'scripts', 'commit.ts')
            fs.mkdirSync(path.dirname(compiledCommit), { recursive: true })
            fs.mkdirSync(path.dirname(commitScript), { recursive: true })
            fs.writeFileSync(compiledCommit, 'export {}\n', 'utf-8')
            fs.writeFileSync(commitScript, 'export {}\n', 'utf-8')

            const oldDate = new Date(Date.now() - 60_000)
            const newDate = new Date()
            fs.utimesSync(compiledCommit, oldDate, oldDate)
            fs.utimesSync(commitScript, newDate, newDate)

            const inv = buildCommitInvocation(tempDir, ['README.md'])
            expect(inv.command).toBe(process.execPath)
            expect(inv.args[0]).toBe(path.join(tempDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'))
            expect(inv.args[1]).toBe(commitScript)
        })

        it('falls back to tsx + scripts/commit.ts when any vendored src/vendor/commit/*.ts module is newer than compiled bundle (Q-M1)', () => {
            const compiledCommit = path.join(tempDir, 'dist', 'vendor', 'commit', 'commit.js')
            const commitScript = path.join(tempDir, 'scripts', 'commit.ts')
            const vendorModule = path.join(tempDir, 'src', 'vendor', 'commit', 'commit-journal.ts')
            fs.mkdirSync(path.dirname(compiledCommit), { recursive: true })
            fs.mkdirSync(path.dirname(commitScript), { recursive: true })
            fs.mkdirSync(path.dirname(vendorModule), { recursive: true })
            fs.writeFileSync(compiledCommit, 'export {}\n', 'utf-8')
            fs.writeFileSync(commitScript, 'export {}\n', 'utf-8')
            fs.writeFileSync(vendorModule, 'export {}\n', 'utf-8')

            const oldDate = new Date(Date.now() - 60_000)
            const midDate = new Date(Date.now() - 30_000)
            const newDate = new Date()
            fs.utimesSync(commitScript, oldDate, oldDate)
            fs.utimesSync(compiledCommit, midDate, midDate)
            fs.utimesSync(vendorModule, newDate, newDate)

            const inv = buildCommitInvocation(tempDir, ['README.md'])
            expect(inv.command).toBe(process.execPath)
            expect(inv.args[0]).toBe(path.join(tempDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'))
            expect(inv.args[1]).toBe(commitScript)
        })

        it('keeps precompiled dist/vendor/commit/commit.js when only unrelated lib-agent-exec files are newer (P-M1)', () => {
            const compiledCommit = path.join(tempDir, 'dist', 'vendor', 'commit', 'commit.js')
            const commitScript = path.join(tempDir, 'scripts', 'commit.ts')
            const unrelatedVendor = path.join(tempDir, 'src', 'vendor', 'lib-agent-exec', 'utils.ts')
            fs.mkdirSync(path.dirname(compiledCommit), { recursive: true })
            fs.mkdirSync(path.dirname(commitScript), { recursive: true })
            fs.mkdirSync(path.dirname(unrelatedVendor), { recursive: true })
            fs.writeFileSync(compiledCommit, 'export {}\n', 'utf-8')
            fs.writeFileSync(commitScript, 'export {}\n', 'utf-8')
            fs.writeFileSync(unrelatedVendor, 'export {}\n', 'utf-8')

            const oldDate = new Date(Date.now() - 60_000)
            const midDate = new Date(Date.now() - 30_000)
            const newDate = new Date()
            fs.utimesSync(commitScript, oldDate, oldDate)
            fs.utimesSync(compiledCommit, midDate, midDate)
            fs.utimesSync(unrelatedVendor, newDate, newDate)

            const inv = buildCommitInvocation(tempDir, ['README.md'])
            expect(inv.command).toBe(process.execPath)
            expect(inv.args[0]).toBe(compiledCommit)
        })

        it('falls back to tsx + scripts/commit.ts when compiled bundle is a symlink (PERF-M3)', () => {
            const compiledCommit = path.join(tempDir, 'dist', 'vendor', 'commit', 'commit.js')
            const commitScript = path.join(tempDir, 'scripts', 'commit.ts')
            const outsideTarget = path.join(tempDir, 'outside.js')
            fs.mkdirSync(path.dirname(compiledCommit), { recursive: true })
            fs.mkdirSync(path.dirname(commitScript), { recursive: true })
            fs.writeFileSync(commitScript, 'export {}\n', 'utf-8')
            fs.writeFileSync(outsideTarget, 'export {}\n', 'utf-8')
            let linked = false
            try {
                fs.symlinkSync(outsideTarget, compiledCommit, 'file')
                linked = true
            } catch {
                // Symlink creation may require Developer Mode
            }
            if (linked) {
                const inv = buildCommitInvocation(tempDir, ['README.md'])
                expect(inv.args[0]).toBe(path.join(tempDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'))
                expect(inv.args[1]).toBe(commitScript)
            }
        })

        it('falls back to tsx + scripts/commit.ts when src/vendor/commit contains a symlinked .ts file', () => {
            const compiledCommit = path.join(tempDir, 'dist', 'vendor', 'commit', 'commit.js')
            const commitScript = path.join(tempDir, 'scripts', 'commit.ts')
            const vendorLink = path.join(tempDir, 'src', 'vendor', 'commit', 'commit-journal.ts')
            const outsideTs = path.join(tempDir, 'outside.ts')
            fs.mkdirSync(path.dirname(compiledCommit), { recursive: true })
            fs.mkdirSync(path.dirname(commitScript), { recursive: true })
            fs.mkdirSync(path.dirname(vendorLink), { recursive: true })
            fs.writeFileSync(compiledCommit, 'export {}\n', 'utf-8')
            fs.writeFileSync(commitScript, 'export {}\n', 'utf-8')
            fs.writeFileSync(outsideTs, 'export {}\n', 'utf-8')
            const oldDate = new Date(Date.now() - 60_000)
            fs.utimesSync(commitScript, oldDate, oldDate)
            fs.utimesSync(outsideTs, oldDate, oldDate)

            let linked = false
            try {
                fs.symlinkSync(outsideTs, vendorLink, 'file')
                linked = true
            } catch {
                // Symlink creation may require Developer Mode
            }
            if (linked) {
                const inv = buildCommitInvocation(tempDir, ['README.md'])
                expect(inv.args[0]).toBe(path.join(tempDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'))
                expect(inv.args[1]).toBe(commitScript)
            }
        })

        it('falls back to tsx + scripts/commit.ts when intermediate src/vendor or dist directory is a symlink (SEC-M6)', () => {
            const compiledCommit = path.join(tempDir, 'dist', 'vendor', 'commit', 'commit.js')
            const commitScript = path.join(tempDir, 'scripts', 'commit.ts')
            const outsideVendor = path.join(tempDir, 'outside-vendor')
            fs.mkdirSync(path.dirname(compiledCommit), { recursive: true })
            fs.mkdirSync(path.dirname(commitScript), { recursive: true })
            fs.mkdirSync(path.join(tempDir, 'src'), { recursive: true })
            fs.mkdirSync(path.join(outsideVendor, 'commit'), { recursive: true })
            fs.writeFileSync(compiledCommit, 'export {}\n', 'utf-8')
            fs.writeFileSync(commitScript, 'export {}\n', 'utf-8')
            const oldDate = new Date(Date.now() - 60_000)
            fs.utimesSync(commitScript, oldDate, oldDate)

            const linkType: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir'
            let linked = false
            try {
                fs.symlinkSync(outsideVendor, path.join(tempDir, 'src', 'vendor'), linkType)
                linked = true
            } catch {
                // Directory symlink/junction creation may require Developer Mode
            }
            if (linked) {
                const inv = buildCommitInvocation(tempDir, ['README.md'])
                expect(inv.args[0]).toBe(path.join(tempDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'))
                expect(inv.args[1]).toBe(commitScript)
            }
        })
    })

    describe('countE2eSpecFiles & isPartialPlaywrightRun', () => {
        it('counts spec and test files recursively under tests/e2e', () => {
            createSpecFiles(tempDir, [
                'a.spec.ts',
                'nested/b.test.ts',
                'nested/helpers.ts',
                'c.spec.mts',
            ])
            expect(countE2eSpecFiles(path.join(tempDir, 'tests', 'e2e'))).toBe(3)
        })

        it('detects partial Playwright runs, excludes specs ignored by all projects, and honors filters', () => {
            createSpecFiles(tempDir, ['a.spec.ts', 'b.spec.ts', 'auth.spec.ts'])
            expect(isPartialPlaywrightRun({ suites: [{}, {}] }, tempDir, [])).toBe(true)
            expect(isPartialPlaywrightRun({ suites: [{}, {}, {}] }, tempDir, [])).toBe(false)

            const projects = [{ testIgnore: ['/auth\\./'] }]
            expect(countE2eSpecFiles(path.join(tempDir, 'tests', 'e2e'), projects)).toBe(2)
            expect(
                isPartialPlaywrightRun(
                    { suites: [{}, {}], config: { projects, filteredProjects: [{}] } },
                    tempDir,
                    []
                )
            ).toBe(false)
            expect(
                isPartialPlaywrightRun(
                    { suites: [{}, {}], config: { projects, shard: { current: 1, total: 2 } } },
                    tempDir,
                    []
                )
            ).toBe(true)
        })

        it('allows partial runs when --allow-partial is passed', () => {
            createSpecFiles(tempDir, ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'])
            expect(isPartialPlaywrightRun({ suites: [{}] }, tempDir, ['--allow-partial'])).toBe(
                false
            )
        })
    })

    describe('loadBadgeMetrics', () => {
        beforeEach(() => {
            createSpecFiles(tempDir, ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'])
            writeJson(path.join(tempDir, '.test-output/coverage/coverage-summary.json'), {
                total: { lines: { pct: 82.85 } },
            })
            writeJson(path.join(tempDir, '.test-output/playwright-results.json'), {
                suites: [{}, {}, {}],
                stats: { expected: 464, skipped: 0 },
            })
        })

        it('loads only coverage metrics when --coverage-only is passed', () => {
            const metrics = loadBadgeMetrics({ rootDir: tempDir, argv: ['--coverage-only'] })
            expect(metrics.hasCoverage).toBe(true)
            expect(metrics.linesPct).toBe(82.85)
            expect(metrics.hasE2e).toBe(false)
        })

        it('loads only E2E metrics when --e2e-only is passed', () => {
            const metrics = loadBadgeMetrics({ rootDir: tempDir, argv: ['--e2e-only'] })
            expect(metrics.hasCoverage).toBe(false)
            expect(metrics.hasE2e).toBe(true)
            expect(metrics.e2ePassing).toBe(464)
            expect(metrics.e2eSkipped).toBe(0)
        })

        it('skips E2E metrics when Playwright results reflect a partial spec run', () => {
            writeJson(path.join(tempDir, '.test-output/playwright-results.json'), {
                suites: [{}],
                stats: { expected: 15, skipped: 0 },
            })
            const metrics = loadBadgeMetrics({ rootDir: tempDir, argv: [] })
            expect(metrics.hasCoverage).toBe(true)
            expect(metrics.hasE2e).toBe(false)
        })

        it('updates E2E metrics from a partial run when --allow-partial is passed', () => {
            writeJson(path.join(tempDir, '.test-output/playwright-results.json'), {
                suites: [{}],
                stats: { expected: 15, skipped: 1 },
            })
            const metrics = loadBadgeMetrics({ rootDir: tempDir, argv: ['--allow-partial'] })
            expect(metrics.hasCoverage).toBe(true)
            expect(metrics.hasE2e).toBe(true)
            expect(metrics.e2ePassing).toBe(15)
            expect(metrics.e2eSkipped).toBe(1)
        })
    })

    describe('updateBadgeTargetFile', () => {
        it('skips missing files gracefully and refuses symlinked targets (L8)', () => {
            createSpecFiles(tempDir, ['a.spec.ts'])
            writeJson(path.join(tempDir, '.test-output/coverage/coverage-summary.json'), {
                total: { lines: { pct: 90 } },
            })
            const metrics = loadBadgeMetrics({ rootDir: tempDir, argv: ['--coverage-only'] })
            expect(updateBadgeTargetFile('MISSING.md', metrics, tempDir)).toBe(false)

            const externalTarget = path.join(tempDir, 'outside.md')
            const symlinkPath = path.join(tempDir, 'README.md')
            fs.writeFileSync(
                externalTarget,
                '![Coverage](https://img.shields.io/badge/Coverage-10%25-red.svg)\n',
                'utf-8'
            )
            let linked = false
            try {
                fs.symlinkSync(externalTarget, symlinkPath, 'file')
                linked = true
            } catch {
                // Developer Mode disabled
            }
            if (linked) {
                const prevCode = process.exitCode
                try {
                    expect(updateBadgeTargetFile('README.md', metrics, tempDir)).toBe(false)
                    expect(process.exitCode).toBe(1)
                    expect(fs.readFileSync(externalTarget, 'utf-8')).toContain('Coverage-10%25')
                } finally {
                    process.exitCode = prevCode
                }
            }
        })

        it('sets process.exitCode = 1 cleanly without calling process.exit on missing anchor in strict mode and rejects symlinked metrics JSON', () => {
            createSpecFiles(tempDir, ['a.spec.ts'])
            writeJson(path.join(tempDir, '.test-output/coverage/coverage-summary.json'), {
                total: { lines: { pct: 90 } },
            })
            const metrics = loadBadgeMetrics({ rootDir: tempDir, argv: ['--coverage-only'] })
            fs.writeFileSync(path.join(tempDir, 'NO_ANCHOR.md'), '# No badges here\n', 'utf-8')
            const prevCode = process.exitCode
            const prevGh = process.env['GITHUB_ACTIONS']
            process.env['GITHUB_ACTIONS'] = 'true'
            try {
                expect(updateBadgeTargetFile('NO_ANCHOR.md', metrics, tempDir)).toBe(false)
                expect(process.exitCode).toBe(1)
            } finally {
                process.exitCode = prevCode
                if (prevGh !== undefined) process.env['GITHUB_ACTIONS'] = prevGh
                else delete process.env['GITHUB_ACTIONS']
            }

            const extJson = path.join(tempDir, 'outside-summary.json')
            fs.writeFileSync(extJson, JSON.stringify({ total: { lines: { pct: 80 } } }), 'utf-8')
            const covFile = path.join(tempDir, '.test-output/coverage/coverage-summary.json')
            fs.rmSync(covFile, { force: true })
            let linkedJson = false
            try {
                fs.symlinkSync(extJson, covFile, 'file')
                linkedJson = true
            } catch {
                // Developer Mode disabled
            }
            if (linkedJson) {
                expect(() => loadBadgeMetrics({ rootDir: tempDir, argv: ['--coverage-only'] })).toThrow(
                    /symlink or non-regular JSON file/
                )
            }
        })
    })

    describe('parseCliArgs, getBadgeColor, applyBadgesToContent & updateBadges', () => {
        it('parses valid flags and rejects blank or unknown flags', () => {
            expect(parseCliArgs([])).toEqual({
                ok: true, strict: false, noCommit: false, coverageOnly: false, e2eOnly: false, allowPartial: false,
            })
            expect(parseCliArgs(['--strict', '--no-commit', '--coverage-only', '--e2e-only', '--allow-partial'])).toEqual({
                ok: true, strict: true, noCommit: true, coverageOnly: true, e2eOnly: true, allowPartial: true,
            })
            expect(parseCliArgs([''])).toMatchObject({ ok: false })
            expect(parseCliArgs(['--bad'])).toMatchObject({ ok: false })
        })

        it('maps badge color thresholds and applies badges idempotently', () => {
            expect([95, 85, 75, 65, 50, 49].map((n) => getBadgeColor(n))).toEqual([
                'brightgreen', 'green', 'yellowgreen', 'yellow', 'orange', 'red',
            ])
            const anchor = '[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)'
            const cov = '![Coverage](https://img.shields.io/badge/Coverage-96%25-brightgreen.svg)'
            const e2e = '![E2E](https://img.shields.io/badge/E2E-10%20passing%20%C2%B7%200%20skipped-blue.svg)'
            const inserted = applyBadgesToContent(`# Repo\n${anchor}\n`, { coverageBadge: cov, e2eBadge: e2e })
            expect(inserted.changed).toBe(true)
            expect(inserted.missingCoverageAnchor).toBe(false)
            expect(inserted.content).toContain(cov)
            expect(inserted.content).toContain(e2e)
            expect(applyBadgesToContent(inserted.content, { coverageBadge: cov, e2eBadge: e2e }).changed).toBe(false)
            const updatedCov = '![Coverage](https://img.shields.io/badge/Coverage-80%25-yellowgreen.svg)'
            expect(applyBadgesToContent(inserted.content, { coverageBadge: updatedCov }).content).toContain(updatedCov)
            expect(applyBadgesToContent('# No Anchor\n', { coverageBadge: cov }).missingCoverageAnchor).toBe(true)
        })

        it('returns 0 with --no-commit and sets process.exitCode = 1 on unknown flags', () => {
            const prevExitCode = process.exitCode
            const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
            const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
            try {
                fs.writeFileSync(
                    path.join(tempDir, 'README.md'),
                    '# Repo\n[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)\n',
                    'utf8'
                )
                writeJson(path.join(tempDir, '.test-output', 'coverage', 'coverage-summary.json'), { total: { lines: { pct: 96 } } })
                const execFn = vi.fn()
                expect(updateBadges({ rootDir: tempDir, argv: ['--coverage-only', '--no-commit'], execFn })).toBe(0)
                expect(execFn).not.toHaveBeenCalled()
                expect(fs.readFileSync(path.join(tempDir, 'README.md'), 'utf8')).toContain('Coverage-96%25-brightgreen.svg')
                expect(logSpy.mock.calls.map((c) => c[0])).toContain('Coverage summary: 96% (brightgreen)')

                // Subsequent run with identical metrics skips commit even without --no-commit
                logSpy.mockClear()
                expect(updateBadges({ rootDir: tempDir, argv: ['--coverage-only'], execFn })).toBe(0)
                expect(execFn).not.toHaveBeenCalled()
                expect(logSpy.mock.calls.map((c) => c[0])).toContain('Coverage summary: 96% (brightgreen)')

                expect(updateBadges({ rootDir: tempDir, argv: ['--bad'] })).toBe(1)
                expect(process.exitCode).toBe(1)
            } finally {
                process.exitCode = prevExitCode
                errSpy.mockRestore()
                logSpy.mockRestore()
            }
        })
    })
})
