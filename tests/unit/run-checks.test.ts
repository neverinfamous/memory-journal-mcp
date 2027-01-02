import { describe, it, expect, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import {
    parseCliArgs,
    countBufferLines,
    checkFileLengths,
    loadHealthStatus,
} from '../../scripts/run-checks.js'

describe('scripts/run-checks.ts', () => {
    it('parseCliArgs validates targets, --no-cache, and rejects invalid/blank/duplicate args', () => {
        expect(parseCliArgs([])).toEqual({ ok: true, target: undefined, noCache: false })
        expect(parseCliArgs(['lint'])).toEqual({ ok: true, target: 'lint', noCache: false })
        expect(parseCliArgs(['typecheck'])).toEqual({
            ok: true,
            target: 'typecheck',
            noCache: false,
        })
        expect(parseCliArgs(['--no-cache'])).toEqual({
            ok: true,
            target: undefined,
            noCache: true,
        })
        expect(parseCliArgs(['lint', '--no-cache'])).toEqual({
            ok: true,
            target: 'lint',
            noCache: true,
        })

        expect(parseCliArgs([''])).toMatchObject({ ok: false })
        expect(parseCliArgs(['--unknown'])).toMatchObject({ ok: false })
        expect(parseCliArgs(['foo'])).toMatchObject({ ok: false })
        expect(parseCliArgs(['lint', 'typecheck'])).toMatchObject({ ok: false })
        expect(parseCliArgs(['typecheck', '--no-cache'])).toMatchObject({ ok: false })
    })

    it('countBufferLines handles empty, LF, CRLF, and missing trailing newline consistently', () => {
        expect(countBufferLines(Buffer.alloc(0))).toBe(0)
        expect(countBufferLines(Buffer.from('one'))).toBe(1)
        expect(countBufferLines(Buffer.from('one\n'))).toBe(1)
        expect(countBufferLines(Buffer.from('one\r\ntwo\r\n'))).toBe(2)
        expect(countBufferLines(Buffer.from('a\nb\nc'))).toBe(3)
    })

    it('checkFileLengths enforces 500-line ceiling, skips test/vendor dirs, and scans skills/*.md', () => {
        const tmpRoot = path.join(os.tmpdir(), `mj-run-checks-${crypto.randomUUID()}`)
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
        try {
            fs.mkdirSync(path.join(tmpRoot, 'src'), { recursive: true })
            fs.mkdirSync(path.join(tmpRoot, 'scripts'), { recursive: true })
            fs.mkdirSync(path.join(tmpRoot, 'tests'), { recursive: true })
            fs.mkdirSync(path.join(tmpRoot, 'skills', 'memory-journal-mcp'), { recursive: true })
            fs.mkdirSync(path.join(tmpRoot, 'src', 'vendor'), { recursive: true })

            const line460 = 'const x = 1\n'.repeat(460)
            const line505 = 'const y = 1\n'.repeat(505)

            fs.writeFileSync(path.join(tmpRoot, 'src', 'warn.ts'), line460)
            fs.writeFileSync(path.join(tmpRoot, 'scripts', 'ok.ts'), 'export const ok = 1\n')
            fs.writeFileSync(path.join(tmpRoot, 'tests', 'huge.test.ts'), line505)
            fs.writeFileSync(path.join(tmpRoot, 'src', 'vendor', 'vendored.ts'), line505)
            fs.writeFileSync(
                path.join(tmpRoot, 'skills', 'memory-journal-mcp', 'SKILL.md'),
                '# Skill\n'
            )

            const passRes = checkFileLengths(tmpRoot)
            expect(passRes.ok).toBe(true)
            expect(passRes.scanned).toBe(3)
            expect(passRes.warnings.length).toBe(1)
            expect(passRes.violations.length).toBe(0)

            fs.writeFileSync(path.join(tmpRoot, 'src', 'over.ts'), line505)
            const failRes = checkFileLengths(tmpRoot)
            expect(failRes.ok).toBe(false)
            expect(failRes.violations.length).toBe(1)
            expect(failRes.violations[0]?.lines).toBe(505)
        } finally {
            logSpy.mockRestore()
            errSpy.mockRestore()
            warnSpy.mockRestore()
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })

    it('loadHealthStatus returns defaults on missing, malformed, or non-object files', () => {
        const tmpDir = path.join(os.tmpdir(), `mj-health-${crypto.randomUUID()}`)
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
        try {
            fs.mkdirSync(tmpDir, { recursive: true })
            const defaultStatus = {
                lintOk: true,
                typecheckOk: true,
                codeMapOk: true,
                unassignedOk: true,
            }
            expect(loadHealthStatus(path.join(tmpDir, 'missing.json'))).toEqual(defaultStatus)

            const validFile = path.join(tmpDir, 'valid.json')
            fs.writeFileSync(validFile, JSON.stringify({ lintOk: false, typecheckOk: true }))
            expect(loadHealthStatus(validFile)).toEqual({
                ...defaultStatus,
                lintOk: false,
            })

            const failClosedStatus = {
                lintOk: false,
                typecheckOk: false,
                codeMapOk: false,
                unassignedOk: false,
            }
            const badFile = path.join(tmpDir, 'bad.json')
            fs.writeFileSync(badFile, '{not-json')
            expect(loadHealthStatus(badFile)).toEqual(failClosedStatus)

            const arrayFile = path.join(tmpDir, 'arr.json')
            fs.writeFileSync(arrayFile, '[1, 2, 3]')
            expect(loadHealthStatus(arrayFile)).toEqual(failClosedStatus)
        } finally {
            warnSpy.mockRestore()
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })
})
