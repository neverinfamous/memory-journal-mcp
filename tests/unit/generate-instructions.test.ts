import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
    buildInstructionOutputs,
    parseGenerateInstructionsArgs,
    runGenerateInstructions,
} from '../../scripts/generate-instructions.js'

function withTempDirs(fn: (mdDir: string, instructionsDir: string) => void): void {
    const root = mkdtempSync(join(tmpdir(), `mj-gen-instr-${randomUUID()}-`))
    const mdDir = join(root, 'markdown')
    const instructionsDir = join(root, 'instructions')
    mkdirSync(mdDir, { recursive: true })
    mkdirSync(instructionsDir, { recursive: true })
    try {
        fn(mdDir, instructionsDir)
    } finally {
        rmSync(root, { recursive: true, force: true })
    }
}

describe('generate-instructions CLI helpers', () => {
    it('parses valid CLI flags and rejects invalid or conflicting flags', () => {
        expect(parseGenerateInstructionsArgs([])).toEqual({ check: false, prune: false })
        expect(parseGenerateInstructionsArgs(['--check'])).toEqual({ check: true, prune: false })
        expect(parseGenerateInstructionsArgs(['--prune'])).toEqual({ check: false, prune: true })
        expect(() => parseGenerateInstructionsArgs(['--check', '--prune'])).toThrow(
            'Cannot combine --check and --prune'
        )
        expect(() => parseGenerateInstructionsArgs(['--bad\x1b[31mflag'])).toThrow(
            "Unknown argument: '--badflag'"
        )
    })

    it('detects clean state, content drift, and orphaned .ts files in --check mode', () => {
        withTempDirs((mdDir, instructionsDir) => {
            writeFileSync(join(mdDir, 'overview.md'), 'Overview text', 'utf-8')
            writeFileSync(join(mdDir, 'core.md'), 'Core text', 'utf-8')

            const logs: string[] = []
            const errors: string[] = []
            expect(
                runGenerateInstructions({
                    check: false,
                    prune: false,
                    mdDir,
                    instructionsDir,
                    log: (m) => logs.push(m),
                    warn: () => {},
                    error: (m) => errors.push(m),
                })
            ).toBe(0)

            expect(
                runGenerateInstructions({
                    check: true,
                    prune: false,
                    mdDir,
                    instructionsDir,
                    log: (m) => logs.push(m),
                    warn: () => {},
                    error: (m) => errors.push(m),
                })
            ).toBe(0)

            writeFileSync(join(instructionsDir, 'stale.ts'), 'export const STALE = true;\n', 'utf-8')
            errors.length = 0
            expect(
                runGenerateInstructions({
                    check: true,
                    prune: false,
                    mdDir,
                    instructionsDir,
                    log: () => {},
                    warn: () => {},
                    error: (m) => errors.push(m),
                })
            ).toBe(1)
            expect(errors.join('\n')).toContain('stale.ts (orphaned')

            rmSync(join(instructionsDir, 'stale.ts'))
            writeFileSync(join(instructionsDir, 'core.ts'), 'export const CORE_HELP = `drifted`;\n', 'utf-8')
            errors.length = 0
            expect(
                runGenerateInstructions({
                    check: true,
                    prune: false,
                    mdDir,
                    instructionsDir,
                    log: () => {},
                    warn: () => {},
                    error: (m) => errors.push(m),
                })
            ).toBe(1)
            expect(errors.join('\n')).toContain('src/constants/instructions/core.ts')
        })
    })

    it('warns on orphaned .ts files in default write mode without deleting them', () => {
        withTempDirs((mdDir, instructionsDir) => {
            writeFileSync(join(mdDir, 'overview.md'), 'Overview', 'utf-8')
            writeFileSync(join(mdDir, 'search.md'), 'Search help', 'utf-8')
            writeFileSync(join(instructionsDir, 'README.md'), '# Docs\n', 'utf-8')
            writeFileSync(join(instructionsDir, 'orphan.ts'), 'export const ORPHAN = 1;\n', 'utf-8')

            const warnings: string[] = []
            expect(
                runGenerateInstructions({
                    check: false,
                    prune: false,
                    mdDir,
                    instructionsDir,
                    log: () => {},
                    warn: (m) => warnings.push(m),
                    error: () => {},
                })
            ).toBe(0)

            expect(existsSync(join(instructionsDir, 'base.ts'))).toBe(true)
            expect(existsSync(join(instructionsDir, 'search.ts'))).toBe(true)
            expect(existsSync(join(instructionsDir, 'README.md'))).toBe(true)
            expect(existsSync(join(instructionsDir, 'orphan.ts'))).toBe(true)
            expect(warnings.join('\n')).toContain('orphan.ts')
            expect(warnings.join('\n')).toContain('--prune')
            expect(readFileSync(join(instructionsDir, 'search.ts'), 'utf-8')).toContain(
                'export const SEARCH_HELP = `Search help`;'
            )
        })
    })

    it('prunes orphaned regular .ts files under --prune and preserves README.md and subdirs', () => {
        withTempDirs((mdDir, instructionsDir) => {
            writeFileSync(join(mdDir, 'core.md'), 'Core help', 'utf-8')
            writeFileSync(join(instructionsDir, 'README.md'), '# Keep me\n', 'utf-8')
            mkdirSync(join(instructionsDir, 'subdir.ts'), { recursive: true })
            writeFileSync(join(instructionsDir, 'orphan.ts'), 'export const ORPHAN = 1;\n', 'utf-8')

            const logs: string[] = []
            const warnings: string[] = []
            expect(
                runGenerateInstructions({
                    check: false,
                    prune: true,
                    mdDir,
                    instructionsDir,
                    log: (m) => logs.push(m),
                    warn: (m) => warnings.push(m),
                    error: () => {},
                })
            ).toBe(0)

            expect(existsSync(join(instructionsDir, 'core.ts'))).toBe(true)
            expect(existsSync(join(instructionsDir, 'README.md'))).toBe(true)
            expect(existsSync(join(instructionsDir, 'subdir.ts'))).toBe(true)
            expect(existsSync(join(instructionsDir, 'orphan.ts'))).toBe(false)
            expect(logs.join('\n')).toContain('Pruned orphaned orphan.ts')
            expect(warnings).toHaveLength(0)
        })
    })

    it('refuses to prune when zero markdown sources were generated', () => {
        withTempDirs((mdDir, instructionsDir) => {
            writeFileSync(join(instructionsDir, 'core.ts'), 'export const CORE_HELP = `keep`;\n', 'utf-8')

            const errors: string[] = []
            expect(
                runGenerateInstructions({
                    check: false,
                    prune: true,
                    mdDir,
                    instructionsDir,
                    log: () => {},
                    warn: () => {},
                    error: (m) => errors.push(m),
                })
            ).toBe(1)

            expect(existsSync(join(instructionsDir, 'core.ts'))).toBe(true)
            expect(errors.join('\n')).toContain('Refusing to prune orphaned instruction files')
        })
    })

    it('escapes template literals, skips *.md dirs, and rejects base.md collisions or combined flags', () => {
        withTempDirs((mdDir, instructionsDir) => {
            writeFileSync(join(mdDir, 'core.md'), 'Use `code` and ${val} and \\path', 'utf-8')
            mkdirSync(join(mdDir, 'dir.md'), { recursive: true })

            const outputs = buildInstructionOutputs(mdDir)
            expect(outputs).toHaveLength(1)
            expect(outputs[0]?.content).toBe(
                'export const CORE_HELP = `Use \\`code\\` and \\${val} and \\\\path`;\n'
            )

            writeFileSync(join(mdDir, 'base.md'), 'collision', 'utf-8')
            expect(() => buildInstructionOutputs(mdDir)).toThrow("Instruction output collision for 'base.ts'")

            expect(() =>
                runGenerateInstructions({
                    check: true,
                    prune: true,
                    mdDir,
                    instructionsDir,
                })
            ).toThrow('Cannot combine --check and --prune')
        })
    })
})
