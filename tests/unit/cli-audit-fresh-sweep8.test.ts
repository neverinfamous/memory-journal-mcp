import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { auditAction } from '../../src/cli/commands/admin.js'
import {
    applyCliEntryFlagAliases,
    assertNoConflictingCliAliases,
} from '../../src/cli/commands/entry-option-aliases.js'
import { parseContent } from '../../src/cli/commands/entry-payload.js'
import { resolveAutoContext } from '../../src/cli/commands/entry-payload-helpers.js'
import * as cliInputReader from '../../src/cli/commands/cli-input-reader.js'
import { ValidationError } from '../../src/types/errors.js'

describe('CLI Audit Fresh Sweep 8 Regressions', () => {
    let tempDir: string
    let prevDbKey: string | undefined
    let prevMjDbKey: string | undefined

    beforeEach(() => {
        tempDir = path.join(os.tmpdir(), `mj-cli-sweep8-${randomUUID()}`)
        fs.mkdirSync(tempDir, { recursive: true })
        prevDbKey = process.env['DB_ENCRYPTION_KEY']
        prevMjDbKey = process.env['MJ_DB_ENCRYPTION_KEY']
        delete process.env['DB_ENCRYPTION_KEY']
        delete process.env['MJ_DB_ENCRYPTION_KEY']
    })

    afterEach(() => {
        vi.restoreAllMocks()
        process.exitCode = undefined
        if (prevDbKey !== undefined) {
            process.env['DB_ENCRYPTION_KEY'] = prevDbKey
        } else {
            delete process.env['DB_ENCRYPTION_KEY']
        }
        if (prevMjDbKey !== undefined) {
            process.env['MJ_DB_ENCRYPTION_KEY'] = prevMjDbKey
        } else {
            delete process.env['MJ_DB_ENCRYPTION_KEY']
        }
        fs.rmSync(tempDir, { recursive: true, force: true })
    })

    it('Low: auditAction fails closed when --audit-log targets a directory or symlink, but allows missing ENOENT files', async () => {
        const stderrChunks: string[] = []
        const stdoutChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
            stdoutChunks.push(String(chunk))
            return true
        })

        const dirTarget = path.join(tempDir, 'not-a-file')
        fs.mkdirSync(dirTarget)
        const dirCmd = new Command()
        dirCmd.setOptionValueWithSource('auditLog', dirTarget, 'cli')
        await auditAction(
            {
                auditLog: dirTarget,
                json: true,
                limit: 10,
            } as Parameters<typeof auditAction>[0],
            dirCmd
        )
        expect(process.exitCode).toBe(1)
        expect(stderrChunks.join('')).toMatch(/regular file/i)

        // Optional symlink check (skipped only if OS disallows symlink creation without privileges)
        const realFile = path.join(tempDir, 'real-audit.jsonl')
        fs.writeFileSync(realFile, '', 'utf8')
        const linkPath = path.join(tempDir, 'link-audit.jsonl')
        let symlinkCreated = false
        try {
            fs.symlinkSync(realFile, linkPath)
            symlinkCreated = true
        } catch (e) {
            const code = typeof e === 'object' && e !== null && 'code' in e ? e.code : undefined
            if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOTSUP' && code !== 'ENOSYS') {
                throw e
            }
        }
        if (symlinkCreated) {
            process.exitCode = undefined
            stderrChunks.length = 0
            const linkCmd = new Command()
            linkCmd.setOptionValueWithSource('auditLog', linkPath, 'cli')
            await auditAction(
                {
                    auditLog: linkPath,
                    json: true,
                    limit: 10,
                } as Parameters<typeof auditAction>[0],
                linkCmd
            )
            expect(process.exitCode).toBe(1)
            expect(stderrChunks.join('')).toMatch(/regular file/i)
        }

        // Non-existent file (ENOENT) should still succeed cleanly with empty array
        process.exitCode = undefined
        stderrChunks.length = 0
        stdoutChunks.length = 0
        const missingFile = path.join(tempDir, 'missing-audit.jsonl')
        const missingCmd = new Command()
        missingCmd.setOptionValueWithSource('auditLog', missingFile, 'cli')
        await auditAction(
            {
                auditLog: missingFile,
                json: true,
                limit: 10,
            } as Parameters<typeof auditAction>[0],
            missingCmd
        )
        expect(process.exitCode).toBeUndefined()
        expect(stderrChunks).toEqual([])
        expect(JSON.parse(stdoutChunks.join(''))).toEqual([])
    })

    it('M1: resolveAutoContext rejects blank, invalid JSON, non-object JSON, and prototype-polluting keys', () => {
        expect(() => resolveAutoContext('', undefined, {})).toThrow(ValidationError)
        expect(() => resolveAutoContext('   ', undefined, {})).toThrow(ValidationError)
        expect(() => resolveAutoContext('not-json', undefined, {})).toThrow(ValidationError)
        expect(() => resolveAutoContext('[]', undefined, {})).toThrow(ValidationError)
        expect(() => resolveAutoContext('"str"', undefined, {})).toThrow(ValidationError)
        expect(() => resolveAutoContext('123', undefined, {})).toThrow(ValidationError)
        expect(() => resolveAutoContext('{"__proto__": {}}', undefined, {})).toThrow(
            ValidationError
        )
        expect(() => resolveAutoContext('{"nested": {"constructor": {}}}', undefined, {})).toThrow(
            ValidationError
        )

        // Blank, non-object, and prototype-polluting --auto-context-file
        const blankFile = path.join(tempDir, 'blank-ctx.json')
        fs.writeFileSync(blankFile, '   \n', 'utf8')
        expect(() => resolveAutoContext(undefined, blankFile, {})).toThrow(ValidationError)

        const badProtoFile = path.join(tempDir, 'proto-ctx.json')
        fs.writeFileSync(badProtoFile, '{"__proto__": {"polluted": true}}', 'utf8')
        expect(() => resolveAutoContext(undefined, badProtoFile, {})).toThrow(ValidationError)

        // Metadata sources
        expect(() => resolveAutoContext(undefined, undefined, { auto_context: '   ' })).toThrow(
            ValidationError
        )
        expect(() =>
            resolveAutoContext(undefined, undefined, { auto_context: '{"prototype": {}}' })
        ).toThrow(ValidationError)
        expect(() =>
            resolveAutoContext(undefined, undefined, { autoContext: 'not-json' })
        ).toThrow(ValidationError)
        expect(() =>
            resolveAutoContext(undefined, undefined, {
                auto_context: '{"a":1}',
                autoContext: '{"a":2}',
            })
        ).toThrow(ValidationError)
        const circular: Record<string, unknown> = {}
        circular['self'] = circular
        expect(() =>
            resolveAutoContext(undefined, undefined, { auto_context: circular })
        ).toThrow(ValidationError)
        expect(
            resolveAutoContext(undefined, undefined, { auto_context: { commits: ['abc1234'] } })
        ).toBe('{"commits":["abc1234"]}')

        // Valid JSON object still passes
        const valid = '{"commits":["abc1234"]}'
        expect(resolveAutoContext(valid, undefined, {})).toBe(valid)
        const validFile = path.join(tempDir, 'valid-ctx.json')
        fs.writeFileSync(validFile, valid, 'utf8')
        expect(resolveAutoContext(undefined, validFile, {})).toBe(valid)
    })

    it('M2: assertNoConflictingCliAliases and parseContent reject file vs inline content flag conflicts without reading the file', async () => {
        const readSpy = vi.spyOn(cliInputReader, 'readBoundedCliInputFile')
        const targetFile = path.join(tempDir, 'entry.md')
        fs.writeFileSync(targetFile, 'from file', 'utf8')

        const pairs = [
            { opts: { file: targetFile, content: 'inline' }, expected: /--file.*--content/ },
            { opts: { file: targetFile, body: 'inline' }, expected: /--file.*--body/ },
            { opts: { file: targetFile, description: 'inline' }, expected: /--file.*--description/ },
            {
                opts: { contentFile: targetFile, content: 'inline' },
                expected: /--content-file.*--content/,
            },
            {
                opts: { contentFile: targetFile, body: 'inline' },
                expected: /--content-file.*--body/,
            },
            {
                opts: { contentFile: targetFile, description: 'inline' },
                expected: /--content-file.*--description/,
            },
        ]

        for (const pair of pairs) {
            expect(() => assertNoConflictingCliAliases(pair.opts)).toThrow(ValidationError)
            expect(() => assertNoConflictingCliAliases(pair.opts)).toThrow(pair.expected)
            expect(() => applyCliEntryFlagAliases({ ...pair.opts })).toThrow(ValidationError)
            await expect(parseContent({ ...pair.opts })).rejects.toThrow(ValidationError)
        }

        expect(readSpy).not.toHaveBeenCalled()
    })
})
