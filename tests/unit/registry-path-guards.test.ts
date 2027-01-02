import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Command } from 'commander'
import { assertAdditionalTeamDbIsNotSymlink, buildServerOptions } from '../../src/cli/server-options-builder.js'
import { projectCreateAction } from '../../src/cli/commands/project.js'
import { createRegisterProjectFn, createUpdateProjectFn } from '../../src/codemode/api/project-registry-ops.js'
import { resolveRegistryConfigPath } from '../../src/utils/registry-config-file.js'
import { serializeAuditMatchersCacheKey } from '../../src/utils/audit-profile-guards.js'
import { ConfigResolver } from '../../src/utils/config-resolver.js'
import { getProjectTools } from '../../src/handlers/tools/admin/project-tools.js'
import { RegisterProjectSchemaMcp, UpdateProjectSchemaMcp } from '../../src/handlers/tools/admin/schemas/project-schemas.js'

describe('registry and additional team db guards', () => {
    let tmpDir = ''
    const previousConfig = process.env['MEMORY_JOURNAL_CONFIG']
    const previousTeamDbs = process.env['ADDITIONAL_TEAM_DBS']

    afterEach(() => {
        if (previousConfig !== undefined) {
            process.env['MEMORY_JOURNAL_CONFIG'] = previousConfig
        } else {
            delete process.env['MEMORY_JOURNAL_CONFIG']
        }
        if (previousTeamDbs !== undefined) {
            process.env['ADDITIONAL_TEAM_DBS'] = previousTeamDbs
        } else {
            delete process.env['ADDITIONAL_TEAM_DBS']
        }
        if (tmpDir !== '') {
            fs.rmSync(tmpDir, { recursive: true, force: true })
            tmpDir = ''
        }
    })

    it('rejects a symlink additional team db and accepts a missing path', () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-team-db-'))
        const linkPath = path.join(tmpDir, 'link.db')
        const missingPath = path.join(tmpDir, 'missing.db')
        const realPath = path.join(tmpDir, 'real.db')
        fs.writeFileSync(realPath, '')

        expect(() =>
            assertAdditionalTeamDbIsNotSymlink(linkPath, () => ({ isSymbolicLink: () => true }))
        ).toThrow(/cannot be a symlink/)
        expect(() =>
            assertAdditionalTeamDbIsNotSymlink(missingPath, () => {
                const missing = new Error('missing')
                throw Object.assign(missing, { code: 'ENOENT' })
            })
        ).not.toThrow()
        expect(() => assertAdditionalTeamDbIsNotSymlink(realPath, (targetPath) => fs.lstatSync(targetPath))).not.toThrow()

        const resolver = new ConfigResolver(new Command(), {})
        process.env['ADDITIONAL_TEAM_DBS'] = JSON.stringify({ team: missingPath })
        const missingErrors: string[] = []
        const missingBuilt = buildServerOptions(resolver, {}, new Command(), missingErrors)
        expect(missingErrors).toEqual([])
        expect(missingBuilt.serverOptions.additionalTeamDbs?.['team']).toBe(path.resolve(missingPath))

        process.env['ADDITIONAL_TEAM_DBS'] = JSON.stringify({ team: realPath })
        const fileErrors: string[] = []
        const fileBuilt = buildServerOptions(resolver, {}, new Command(), fileErrors)
        expect(fileErrors).toEqual([])
        expect(fileBuilt.serverOptions.additionalTeamDbs?.['team']).toBe(path.resolve(realPath))
    })

    it('does not overwrite a truncated registry from the CLI or code mode', async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-registry-'))
        const configPath = path.join(tmpDir, 'registry.json')
        const truncated = '{ "projectRegistry": '
        fs.writeFileSync(configPath, truncated, 'utf-8')

        await expect(
            projectCreateAction(
                'demo',
                { path: path.join(tmpDir, 'demo'), config: configPath, skipInit: true },
                new Command()
            )
        ).rejects.toThrow(/invalid JSON/)
        expect(fs.readFileSync(configPath, 'utf-8')).toBe(truncated)

        process.env['MEMORY_JOURNAL_CONFIG'] = configPath
        const register = createRegisterProjectFn({})
        const result = await register('demo', path.join(tmpDir, 'demo'), 4)
        expect(result.success).toBe(false)
        expect(result.error).toContain('invalid JSON')
        expect(fs.readFileSync(configPath, 'utf-8')).toBe(truncated)
    })

    it('serializes audit_matchers cache keys unambiguously across POSIX delimiters', () => {
        const a = serializeAuditMatchersCacheKey({ 'cli-audit': ['src/a;doc-audit=src/b'] })
        const b = serializeAuditMatchersCacheKey({ 'cli-audit': ['src/a'], 'doc-audit': ['src/b'] })
        const c = serializeAuditMatchersCacheKey({ 'doc-audit': ['src/a|src/b'] })
        const d = serializeAuditMatchersCacheKey({ 'doc-audit': ['src/a', 'src/b'] })
        const reordered1 = serializeAuditMatchersCacheKey({
            'doc-audit': ['src/b'],
            'cli-audit': ['src/a'],
        })

        expect(a).not.toBe(b)
        expect(c).not.toBe(d)
        expect(b).toBe(reordered1)
        expect(serializeAuditMatchersCacheKey(undefined)).toBe('')
        expect(serializeAuditMatchersCacheKey({})).toBe('')
    })

    it('preserves audit_profile, audit_matchers, description, and project_number when createRegisterProjectFn re-registers', async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-reregister-'))
        const repoDir = path.join(tmpDir, 'repo')
        const nextRepoDir = path.join(tmpDir, 'repo-next')
        fs.mkdirSync(repoDir, { recursive: true })
        fs.mkdirSync(nextRepoDir, { recursive: true })
        const configPath = path.join(tmpDir, 'registry.json')
        fs.writeFileSync(
            configPath,
            JSON.stringify({
                projectRegistry: {
                    demo: {
                        path: repoDir,
                        project_number: 7,
                        description: 'Keep me',
                        audit_profile: ['cli-audit'],
                        audit_matchers: { 'cli-audit': ['src/cli'] },
                    },
                },
            }),
            'utf-8'
        )

        process.env['MEMORY_JOURNAL_CONFIG'] = configPath
        const register = createRegisterProjectFn({ createEntry: async () => ({ success: true }) })
        const res = await register('demo', nextRepoDir)
        expect(res.success).toBe(true)

        const saved = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as {
            projectRegistry: Record<string, Record<string, unknown>>
        }
        expect(saved.projectRegistry['demo']).toEqual({
            path: fs.realpathSync(nextRepoDir),
            project_number: 7,
            description: 'Keep me',
            audit_profile: ['cli-audit'],
            audit_matchers: { 'cli-audit': ['src/cli'] },
        })
    })

    it('fails closed when getConfigFilePath returns blank or control chars (M1)', async () => {
        const localTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-reg-m1-'))
        try {
            const registerBlank = createRegisterProjectFn(
                { createEntry: async () => ({ success: true }) },
                undefined,
                { getConfigFilePath: () => '   ' }
            )
            const blankRes = await registerBlank('demo', localTmpDir)
            expect(blankRes.success).toBe(false)
            expect(blankRes.error ?? '').toMatch(/config/i)

            const registerCtrl = createRegisterProjectFn(
                { createEntry: async () => ({ success: true }) },
                undefined,
                { getConfigFilePath: () => `${localTmpDir}\ncfg.json` }
            )
            const ctrlRes = await registerCtrl('demo', localTmpDir)
            expect(ctrlRes.success).toBe(false)
            expect(ctrlRes.error ?? '').toMatch(/config|control/i)
        } finally {
            fs.rmSync(localTmpDir, { recursive: true, force: true })
        }
    })

    it('fails closed on control-char or overlong MEMORY_JOURNAL_CONFIG and positional registry paths', async () => {
        expect(() => resolveRegistryConfigPath(undefined, { MEMORY_JOURNAL_CONFIG: '\r\n' })).toThrow(/control|unsafe|invalid/i)
        expect(() => resolveRegistryConfigPath(undefined, { MEMORY_JOURNAL_CONFIG: ' '.repeat(4097) })).toThrow(/length|unsafe|invalid/i)

        const localTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-reg-ctrl-'))
        try {
            const register = createRegisterProjectFn({ createEntry: async () => ({ success: true }) })
            const regRes = await register('demo', `\r\n${localTmpDir}`)
            expect(regRes.success).toBe(false)
            expect(regRes.code).toBe('VALIDATION_ERROR')

            const update = createUpdateProjectFn()
            const updPadded = await update('demo', undefined, `\r\n${localTmpDir}`)
            expect(updPadded.success).toBe(false)
            expect(updPadded.code).toBe('VALIDATION_ERROR')

            const updCtrlOnly = await update('demo', undefined, '\r\n')
            expect(updCtrlOnly.success).toBe(false)
            expect(updCtrlOnly.code).toBe('VALIDATION_ERROR')
        } finally {
            fs.rmSync(localTmpDir, { recursive: true, force: true })
        }
    })

    it('returns recoverable VALIDATION_ERROR for empty audit_matchers while enforcing <= 32 cap at schema ingress', async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-matchers-'))
        process.env['MEMORY_JOURNAL_CONFIG'] = path.join(tmpDir, 'config.json')
        const parsedEmpty = RegisterProjectSchemaMcp.safeParse({
            name: 'demo',
            absolute_path: tmpDir,
            audit_matchers: {},
        })
        expect(parsedEmpty.success).toBe(true)

        const parsedEmptyUpdate = UpdateProjectSchemaMcp.safeParse({
            name: 'demo',
            audit_matchers: {},
        })
        expect(parsedEmptyUpdate.success).toBe(true)

        const overCap: Record<string, string[]> = {}
        for (let i = 0; i < 33; i++) overCap[`slug-${String(i)}`] = ['src']
        expect(RegisterProjectSchemaMcp.safeParse({
            name: 'demo',
            absolute_path: tmpDir,
            audit_matchers: overCap,
        }).success).toBe(false)
        expect(UpdateProjectSchemaMcp.safeParse({
            name: 'demo',
            audit_matchers: overCap,
        }).success).toBe(false)

        const tools = getProjectTools()
        const regTool = tools.find((t) => t.name === 'register_project')
        expect(regTool).toBeDefined()
        const regRes = (await regTool?.handler({
            name: '__test-empty-matchers__',
            absolute_path: tmpDir,
            audit_matchers: {},
        }, {} as never)) as Record<string, unknown>
        expect(regRes['success']).toBe(false)
        expect(regRes['code']).toBe('VALIDATION_ERROR')
        expect(regRes['recoverable']).toBe(true)
        expect(String(regRes['error'] ?? '')).toMatch(/audit_matchers/i)
    })
})
