import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { colorizeStderrError, formatCliError } from '../../src/cli/commands/cli-output.js'
import { redactConfig } from '../../src/cli/dump-config.js'
import { normalizeCliArgv } from '../../src/cli/program-argv-helpers.js'
import {
    adminRepoMapOptionsSchema,
    createEntryOptionsSchema,
    safeCoerceDefaultProject,
    safeCoercePositiveInt,
    searchOptionsSchema,
} from '../../src/cli/schemas.js'
import { extractLooseCliOptions } from '../../src/cli/commands/entry-payload-helpers.js'
import {
    parseContent,
    parseFrontmatter,
    parseMetadata,
    parseRelatedTo,
} from '../../src/cli/commands/entry-payload.js'
import { writeSafeCliOutputFile } from '../../src/cli/commands/db-helper.js'
import { collectExternalMarkdownFiles } from '../../src/cli/commands/io-external-helpers.js'
import { validateProjectRegistryObject } from '../../src/cli/server-options-parsers.js'
import { resolveNonBlankStringOption } from '../../src/cli/server-options-groups.js'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import { readSafeRegularConfigTextSync } from '../../src/utils/config-file-safety.js'

const tempDirs: string[] = []

function makeTempDir(): string {
    const dir = path.join(os.tmpdir(), `mj-cli-audit-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    }
    vi.restoreAllMocks()
})

describe('CLI Hardening Audit Regression Tests', () => {
    it('strips ANSI CSI/OSC and C0/C1 control sequences unconditionally in formatCliError', () => {
        const dirty = '\x1b[31mError:\x1b[0m \x1b]0;title\x07bad\x00\x07\x9bmsg\nnext'
        const cleaned = formatCliError(new Error(dirty))
        expect(cleaned).toBe('Error: badmsg\nnext')
        expect(cleaned).not.toContain('\x1b')
        expect(cleaned).not.toContain('\x00')
        expect(cleaned).not.toContain('\x9b')
    })

    it('gates colorizeStderrError on stderr.isTTY and NO_COLOR', () => {
        const prevNoColor = process.env['NO_COLOR']
        process.env['NO_COLOR'] = '1'
        try {
            expect(colorizeStderrError('Error:')).toBe('Error:')
        } finally {
            if (prevNoColor === undefined) {
                delete process.env['NO_COLOR']
            } else {
                process.env['NO_COLOR'] = prevNoColor
            }
        }
    })

    it('redactConfig returns null-prototype records, strips __proto__, redacts dsn/bearer flags, and normalizes Infinity', () => {
        const input = JSON.parse(
            '{"__proto__":{"polluted":true},"note":"--bearer=abc1234567890 --dsn=postgres://u:p@h/db","limit":1}'
        ) as Record<string, unknown>
        input['inf'] = Number.POSITIVE_INFINITY

        const redacted = redactConfig(input) as Record<string, unknown>
        expect(Object.getPrototypeOf(redacted)).toBeNull()
        expect(Object.hasOwn(redacted, '__proto__')).toBe(false)
        expect(redacted['inf']).toBeNull()
        expect(redacted['note']).toContain('--bearer=[REDACTED]')
        expect(redacted['note']).toContain('--dsn=[REDACTED]')
    })

    it('normalizeCliArgv preserves argv[0..1] untouched', () => {
        const out = normalizeCliArgv(['C:\\node_exec\\node.exe', 'C:\\my_cli\\index.js', '--dry_run', '--', '--keep_underscore'])
        expect(out[0]).toBe('C:\\node_exec\\node.exe')
        expect(out[1]).toBe('C:\\my_cli\\index.js')
        expect(out[2]).toBe('--dry-run')
        expect(out[3]).toBe('--')
        expect(out[4]).toBe('--keep_underscore')
    })

    it('schemas reject unsafe 1e20 integers, decimal strings, out-of-bounds values, and unknown strict keys', () => {
        expect(safeCoercePositiveInt.safeParse(1e20).success).toBe(false)
        expect(safeCoercePositiveInt.safeParse('100000000000000000000.0').success).toBe(false)
        expect(safeCoerceDefaultProject.safeParse(1e20).success).toBe(false)
        expect(adminRepoMapOptionsSchema.safeParse({ depth: 5 }).success).toBe(false)
        expect(adminRepoMapOptionsSchema.safeParse({ maxEntries: 251 }).success).toBe(false)
        expect(searchOptionsSchema.safeParse({ limit: 10001 }).success).toBe(false)
        expect(createEntryOptionsSchema.safeParse({ trustScore: 1.5 }).success).toBe(false)
        expect(createEntryOptionsSchema.safeParse({ unknownBogusFlag: true }).success).toBe(false)
    })

    it('extractLooseCliOptions fails closed on invalid known keys while allowing alias keys', () => {
        const ok = extractLooseCliOptions(createEntryOptionsSchema, { tag: 'x', trustScore: '0.8' })
        expect(ok.tag).toBe('x')
        expect(ok.trustScore).toBe(0.8)
        expect(() => extractLooseCliOptions(createEntryOptionsSchema, { trustScore: '1.5' })).toThrow()
    })

    it('parseContent skips interactive prompts when json is true', async () => {
        await expect(parseContent({ json: true })).rejects.toThrow()
    })

    it('parseFrontmatter and parseMetadata strip __proto__ and preserve scalar YAML body', () => {
        const scalar = parseFrontmatter('---\njust a scalar\n---\nbody')
        expect(scalar.body).toBe('---\njust a scalar\n---\nbody')

        const dir = makeTempDir()
        const metaFile = path.join(dir, 'meta.json')
        fs.writeFileSync(metaFile, '{"__proto__":{"polluted":true},"ok":"yes"}', 'utf-8')
        const meta = parseMetadata(metaFile)
        expect(Object.getPrototypeOf(meta)).toBeNull()
        expect(Object.hasOwn(meta, '__proto__')).toBe(false)
        expect(meta['ok']).toBe('yes')
    })

    it('parseRelatedTo fails closed on blank strings and empty comma segments', () => {
        expect(() => parseRelatedTo('')).toThrow()
        expect(() => parseRelatedTo('1,,2')).toThrow()
        expect(parseRelatedTo('1, 2')).toEqual([1, 2])
    })

    it('writeSafeCliOutputFile writes atomically and leaves no temp files', async () => {
        const dir = makeTempDir()
        const out = path.join(dir, 'out.txt')
        await writeSafeCliOutputFile(out, '--out', 'hello world')
        expect(fs.readFileSync(out, 'utf-8')).toBe('hello world')
        expect(fs.readdirSync(dir)).toEqual(['out.txt'])
    })

    it('readSafeRegularConfigTextSync enforces maxBytes via bounded reads', () => {
        const dir = makeTempDir()
        const cfg = path.join(dir, 'cfg.json')
        fs.writeFileSync(cfg, '{"a":"1234567890"}', 'utf-8')
        expect(() => readSafeRegularConfigTextSync(cfg, 5)).toThrow(/maximum allowed size/i)
    })

    it('resolveNonBlankStringOption rejects explicit blank CLI flags', () => {
        const stubCmd = {
            name: () => 'serve',
            getOptionValueSource: (k: string) => (k === 'oauthIssuer' ? 'cli' : undefined),
        }
        const resolver = new ConfigResolver(stubCmd, { oauthIssuer: '   ' }, undefined)
        expect(() => resolveNonBlankStringOption(resolver, 'oauthIssuer', 'OAUTH_ISSUER')).toThrow(
            /Invalid blank oauthIssuer/
        )
    })

    it('validateProjectRegistryObject validates absolute non-temp paths and rejects relative paths', () => {
        const validMissingDir = path.resolve(process.cwd(), 'nonexistent-cli-audit-dir')
        const res = validateProjectRegistryObject({
            myproj: { path: validMissingDir, project_number: 5 },
        })
        expect(res?.['myproj']?.path).toBe(validMissingDir)
        expect(() =>
            validateProjectRegistryObject({
                myproj: { path: 'relative/path' },
            })
        ).toThrow(/absolute path/i)
    })

    it('collectExternalMarkdownFiles rejects negative or out-of-range limit', async () => {
        const dir = makeTempDir()
        await expect(collectExternalMarkdownFiles(dir, 'obsidian', -1)).rejects.toThrow(
            /Invalid external import limit/
        )
    })
})
