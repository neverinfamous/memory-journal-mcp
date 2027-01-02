import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Command } from 'commander'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    addAuditOptions,
    addCodeModeOptions,
    addCoreOptions,
    addDatabaseOptions,
    addOutputOptions,
    addPlainTextOutputOptions,
    addServerOptions,
    addVectorOptions,
    addWorkspaceScopeOptions,
} from '../../src/cli/option-groups.js'
import { createProgram } from '../../src/cli/program.js'
import {
    registerAdminCommands,
    registerProjectCommands,
} from '../../src/cli/register-admin-commands.js'
import { registerEntryCommands } from '../../src/cli/register-entry-commands.js'
import * as schemas from '../../src/cli/schemas.js'
import { repoMapAction } from '../../src/cli/commands/admin-repo-map.js'
import { MAX_CLI_PATH_LENGTH } from '../../src/cli/commands/cli-input-reader.js'
import {
    exportJsonAction,
    exportMarkdownAction,
    importExternalAction,
    importMarkdownAction,
} from '../../src/cli/commands/io.js'
import { collectExternalMarkdownFiles } from '../../src/cli/commands/io-external-helpers.js'

const markdownMockState = vi.hoisted(() => ({
    throwError: null as Error | null,
}))

vi.mock('../../src/markdown/index.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/markdown/index.js')>()
    return {
        ...actual,
        convertFile: (...args: Parameters<typeof actual.convertFile>) => {
            if (markdownMockState.throwError !== null) {
                throw markdownMockState.throwError
            }
            return actual.convertFile(...args)
        },
    }
})

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-${randomUUID()}-`))
    tempDirs.push(dir)
    return dir
}

function getMissingSchemaAttrs(
    cmd: Command,
    schema: { shape: Record<string, unknown> }
): string[] {
    const missing: string[] = []
    for (const opt of cmd.options) {
        const attr = opt.attributeName()
        if (attr === 'help' || attr === 'version') continue
        if (!Object.hasOwn(schema.shape, attr)) {
            missing.push(`${opt.flags} -> ${attr}`)
        }
    }
    return missing
}

afterEach(() => {
    markdownMockState.throwError = null
    vi.restoreAllMocks()
    process.exitCode = undefined
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()
        if (dir !== undefined) {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    }
})

describe('CLI Audit Fresh Sweep 6 Regressions', () => {
    it('AG1: every registered Commander option attribute exists on its .strict() Zod schema', () => {
        const program = createProgram()

        const serveCmd = program.command('serve')
        addServerOptions(serveCmd)

        const execCmd = program.command('exec <file>')
        addOutputOptions(execCmd)
        addCoreOptions(execCmd)
        addDatabaseOptions(execCmd)
        addWorkspaceScopeOptions(execCmd)
        addVectorOptions(execCmd)
        addCodeModeOptions(execCmd)
        addAuditOptions(execCmd)

        const searchCmd = program.command('search [query]')
        searchCmd
            .option('-q, --query <string>')
            .option('--term <string>')
            .option('--keyword <string>')
            .option('--mode <mode>')
            .option('--limit <number>')
            .option('--team')
        addOutputOptions(searchCmd)
        addCoreOptions(searchCmd)
        addDatabaseOptions(searchCmd)
        addWorkspaceScopeOptions(searchCmd)

        const ioCmd = program.command('io')
        const exportJsonCmd = ioCmd.command('export-json').option('--dest <path>')
        addCoreOptions(exportJsonCmd)
        addDatabaseOptions(exportJsonCmd)
        addWorkspaceScopeOptions(exportJsonCmd)
        addOutputOptions(exportJsonCmd)

        const exportMdCmd = ioCmd.command('export-markdown').option('--dir <path>')
        addCoreOptions(exportMdCmd)
        addDatabaseOptions(exportMdCmd)
        addWorkspaceScopeOptions(exportMdCmd)
        addOutputOptions(exportMdCmd)

        const importMdCmd = ioCmd.command('import-markdown').option('--dir <path>')
        addCoreOptions(importMdCmd)
        addDatabaseOptions(importMdCmd)
        addWorkspaceScopeOptions(importMdCmd)
        addOutputOptions(importMdCmd)

        const importExtCmd = ioCmd
            .command('import-external')
            .option('--dir <path>')
            .option('--format <format>')
            .option('-l, --limit <number>')
        addCoreOptions(importExtCmd)
        addDatabaseOptions(importExtCmd)
        addWorkspaceScopeOptions(importExtCmd)
        addOutputOptions(importExtCmd)

        const visualizeCmd = program
            .command('visualize')
            .option('--out <path>')
            .option('--team')
            .option('--cross-workspace-only')
        addPlainTextOutputOptions(visualizeCmd)
        addCoreOptions(visualizeCmd)
        addDatabaseOptions(visualizeCmd)
        addWorkspaceScopeOptions(visualizeCmd)

        const analyticsCmd = program.command('analytics')
        const analyticsStatsCmd = analyticsCmd.command('stats').option('--team')
        addOutputOptions(analyticsStatsCmd)
        addCoreOptions(analyticsStatsCmd)
        addDatabaseOptions(analyticsStatsCmd)
        addWorkspaceScopeOptions(analyticsStatsCmd)

        registerProjectCommands(program)
        registerAdminCommands(program)
        registerEntryCommands(program)

        const schemaByCommand = new Map<string, { shape: Record<string, unknown> }>([
            ['serve', schemas.serverOptionsSchema],
            ['exec', schemas.execOptionsSchema],
            ['search', schemas.searchOptionsSchema],
            ['visualize', schemas.visualizeOptionsSchema],
            ['io export-json', schemas.ioExportJsonOptionsSchema],
            ['io export-markdown', schemas.ioExportMarkdownOptionsSchema],
            ['io import-markdown', schemas.ioImportMarkdownOptionsSchema],
            ['io import-external', schemas.ioImportExternalOptionsSchema],
            ['analytics stats', schemas.analyticsOptionsSchema],
            ['project list', schemas.projectListOptionsSchema],
            ['project create', schemas.projectCreateOptionsSchema],
            ['project update', schemas.projectUpdateOptionsSchema],
            ['project delete', schemas.projectDeleteOptionsSchema],
            ['admin backup', schemas.adminBackupOptionsSchema],
            ['admin restore', schemas.adminRestoreOptionsSchema],
            ['admin vacuum', schemas.adminVacuumOptionsSchema],
            ['admin prune', schemas.adminPruneOptionsSchema],
            ['admin audit', schemas.adminAuditSearchOptionsSchema],
            ['admin rebuild-index', schemas.adminRebuildIndexOptionsSchema],
            ['admin repo-map', schemas.adminRepoMapOptionsSchema],
            ['entry create', schemas.entryCreateOptionsSchema],
            ['entry get', schemas.entryGetOptionsSchema],
            ['entry list', schemas.entryListOptionsSchema],
            ['entry update', schemas.entryUpdateOptionsSchema],
            ['entry delete', schemas.entryDeleteOptionsSchema],
            ['entry link', schemas.entryLinkOptionsSchema],
        ])

        const mismatches: string[] = []
        const walk = (cmd: Command, prefix = ''): void => {
            for (const sub of cmd.commands) {
                const full = prefix ? `${prefix} ${sub.name()}` : sub.name()
                if (sub.commands.length > 0) {
                    walk(sub, full)
                    continue
                }
                const schema = schemaByCommand.get(full)
                if (schema === undefined) continue
                for (const miss of getMissingSchemaAttrs(sub, schema)) {
                    mismatches.push(`${full}: ${miss}`)
                }
            }
        }
        walk(program)

        expect(mismatches).toEqual([])
        expect(schemas.workspaceOptionsSchema.strict().parse({ defaultOrg: 'my-org' })).toEqual({
            defaultOrg: 'my-org',
        })
        expect(schemas.serverOptionsSchema.parse({ defaultOrg: 'my-org' })).toEqual({
            defaultOrg: 'my-org',
        })
    })

    it('L1: io actions set process.exitCode = 1 without calling process.exit on pre-DB validation failure', async () => {
        const dir = makeTempDir('cli-io-exitcode')
        const missingDb = path.join(dir, 'should-not-exist.db')
        const allowedDir = path.join(dir, 'allowed-only')
        fs.mkdirSync(allowedDir)

        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
            throw new Error('process.exit must not be called')
        }) as typeof process.exit)
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })

        const cmd = new Command('io')

        await exportJsonAction({ db: missingDb, workspace: '*' }, cmd)
        expect(process.exitCode).toBe(1)
        expect(fs.existsSync(missingDb)).toBe(false)

        // Default --dest outside allowedIoRoots fails fast before opening DB
        process.exitCode = undefined
        const prevAllowed = process.env['ALLOWED_IO_ROOTS']
        process.env['ALLOWED_IO_ROOTS'] = allowedDir
        try {
            await exportJsonAction({ db: missingDb, workspace: 'test-ws' }, cmd)
        } finally {
            if (prevAllowed === undefined) {
                delete process.env['ALLOWED_IO_ROOTS']
            } else {
                process.env['ALLOWED_IO_ROOTS'] = prevAllowed
            }
        }
        expect(process.exitCode).toBe(1)
        expect(fs.existsSync(missingDb)).toBe(false)

        process.exitCode = undefined
        await exportMarkdownAction({ db: missingDb, workspace: '*' }, cmd)
        expect(process.exitCode).toBe(1)
        expect(fs.existsSync(missingDb)).toBe(false)

        process.exitCode = undefined
        await importMarkdownAction({ db: missingDb, dir: allowedDir, workspace: '*' }, cmd)
        expect(process.exitCode).toBe(1)
        expect(fs.existsSync(missingDb)).toBe(false)

        process.exitCode = undefined
        await importExternalAction({ db: missingDb, dir: allowedDir }, cmd)
        expect(process.exitCode).toBe(1)
        expect(fs.existsSync(missingDb)).toBe(false)

        expect(exitSpy).not.toHaveBeenCalled()
        expect(stderrChunks.join('')).toMatch(/--format is required/)
    })

    it('L2: collectExternalMarkdownFiles sanitizes ANSI codes and inline secrets in error messages', async () => {
        const dir = makeTempDir('cli-io-ext-sanitize')
        const filePath = path.join(dir, 'bad-entry.md')
        fs.writeFileSync(filePath, '# Hello\n\nBody', 'utf-8')
        markdownMockState.throwError = new Error(
            'read failed \u001b[31mboom\u001b[0m Authorization: Bearer ghp_1234567890abcdefghij1234567890abcd'
        )

        const { errors } = await collectExternalMarkdownFiles(dir, 'obsidian', 10, [dir])
        expect(errors.length).toBeGreaterThanOrEqual(1)
        const errMsg = errors[0]?.error ?? ''
        expect(errMsg).not.toContain('\u001b[')
        expect(errMsg).not.toContain('ghp_1234567890abcdefghij1234567890abcd')
    })

    it('H1: repoMapAction rejects overlong and control-char --path before opening DB', async () => {
        const dir = makeTempDir('cli-repomap-bounds')
        const missingDb = path.join(dir, 'should-not-exist.db')
        const stderrChunks: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
            stderrChunks.push(String(chunk))
            return true
        })

        const cmd = new Command('repo-map')
        await repoMapAction(
            { db: missingDb, path: 'a'.repeat(MAX_CLI_PATH_LENGTH + 1) },
            cmd
        )
        expect(process.exitCode).toBe(1)
        expect(fs.existsSync(missingDb)).toBe(false)
        expect(stderrChunks.join('')).toMatch(/exceeds maximum length/i)

        stderrChunks.length = 0
        process.exitCode = undefined
        await repoMapAction({ db: missingDb, path: 'src\u0007/foo' }, cmd)
        expect(process.exitCode).toBe(1)
        expect(fs.existsSync(missingDb)).toBe(false)
        expect(stderrChunks.join('')).toMatch(/control characters|invalid/i)
    })
})
