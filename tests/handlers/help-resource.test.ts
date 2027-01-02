import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import {
    getHelpResourceDefinitions,
    peelZodType,
    extractParameters,
} from '../../src/handlers/resources/help.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import type { ResourceContext } from '../../src/handlers/resources/shared.js'

describe('Help Resource Handlers', () => {
    let db: DatabaseAdapter

    beforeAll(async () => {
        // Pre-warm lazy 110-tool module graph outside individual it() timeout budgets
        await import('../../src/handlers/tools/index.js')
        db = new DatabaseAdapter(':memory:')
        await db.initialize()
    }, 60_000)

    afterAll(() => {
        db.close()
    })

    const getContext = (): ResourceContext => ({ db })

    it('should generate memory://help listing all groups', async () => {
        const defs = getHelpResourceDefinitions()
        const rootHelp = defs.find((d) => d.uri === 'memory://help')
        expect(rootHelp).toBeDefined()

        const result = (await rootHelp!.handler('memory://help', getContext())) as any
        expect(result.data.totalGroups).toBeGreaterThan(0)
        expect(result.data.totalTools).toBe(117)
        expect(result.data.staticTopics).toEqual(['gotchas', 'templates'])
        expect(result.data.groups.some((g: any) => g.name === 'core')).toBe(true)
        expect(result.data.groups.some((g: any) => g.name === 'search')).toBe(true)
    }, 30000)

    it('should generate memory://help/{group} for a valid group', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')
        expect(groupHelp).toBeDefined()

        const result = (await groupHelp!.handler('memory://help/core', getContext())) as any
        expect(result.data.group).toBe('core')
        expect(result.data.tools.length).toBeGreaterThan(0)
        expect(result.data.tools.some((t: any) => t.name === 'create_entry')).toBe(true)

        // Check that parameters are extracted with correct types and required flags
        const createEntry = result.data.tools.find((t: any) => t.name === 'create_entry')
        expect(createEntry.parameters).toBeDefined()

        // content is z.string().min(1) — required at SDK level
        const contentParam = createEntry.parameters.find((p: any) => p.name === 'content')
        expect(contentParam).toBeDefined()
        expect(contentParam.type).toBe('string')
        expect(contentParam.required).toBe(false)

        // tags is z.array(z.string()).optional() — not required
        const tagsParam = createEntry.parameters.find((p: any) => p.name === 'tags')
        expect(tagsParam).toBeDefined()
        expect(tagsParam.type).toBe('array')
        expect(tagsParam.required).toBe(false)
    }, 30000)

    it('should return error for invalid group in memory://help/{group}', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        await expect(groupHelp!.handler(
            'memory://help/invalid_group_name',
            getContext()
        )).rejects.toThrow('Static help: gotchas, templates, audit.')

        // Under a restrictive filter, disabled groups must not be re-advertised under Static help:
        const filteredCtx: ResourceContext = {
            db,
            filterConfig: {
                raw: '-team',
                enabledTools: new Set(['create_entry']),
                rules: [],
            },
        }
        await expect(
            groupHelp!.handler('memory://help/invalid_group_name', filteredCtx)
        ).rejects.toSatisfy((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err)
            return msg.includes('Static help: gotchas, templates, audit.') && !msg.includes('team')
        })
    })

    it('should return error for malformed URI in memory://help/{group}', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        await expect(groupHelp!.handler('memory://help/', getContext())).rejects.toThrow('Invalid group')
    })

    it('should reject wildcard memory://help/* with InvalidParams', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        await expect(groupHelp!.handler('memory://help/*', getContext())).rejects.toThrow(
            /Wildcard "\*" is not supported for memory:\/\/help\/\{group\}\./
        )
    })

    it('should handle all tool groups including codemode and team', async () => {
        const defs = getHelpResourceDefinitions()
        const rootHelp = defs.find((d) => d.uri === 'memory://help')

        const result = (await rootHelp!.handler('memory://help', getContext())) as any
        const groupNames = result.data.groups.map((g: any) => g.name)
        expect(groupNames).toContain('admin')
        expect(groupNames).toContain('backup')
        expect(groupNames).toContain('git')
        const gitGroup = result.data.groups.find((g: any) => g.name === 'git')
        expect(gitGroup?.description).toContain('Git history mining')
    })

    it('should extract parameters from admin group tools', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        const result = (await groupHelp!.handler('memory://help/admin', getContext())) as any
        expect(result.data.group).toBe('admin')
        const updateEntry = result.data.tools.find((t: any) => t.name === 'update_entry')
        expect(updateEntry).toBeDefined()
        expect(updateEntry.parameters.length).toBeGreaterThan(0)
    })

    it('should handle search group with optional-heavy schemas', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        const result = (await groupHelp!.handler('memory://help/search', getContext())) as any
        expect(result.data.group).toBe('search')
        expect(result.data.tools.length).toBeGreaterThan(0)
    })

    it('should handle relationships group', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        const result = (await groupHelp!.handler(
            'memory://help/relationships',
            getContext()
        )) as any
        const linkEntries = result.data.tools.find((t: any) => t.name === 'link_entries')
        expect(linkEntries).toBeDefined()
        // relationship_type should be extracted with enum type
        const relTypeParam = linkEntries.parameters.find((p: any) => p.name === 'relationship_type')
        expect(relTypeParam).toBeDefined()
    })

    it('should handle analytics group with number/date params', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        const result = (await groupHelp!.handler('memory://help/analytics', getContext())) as any
        expect(result.data.group).toBe('analytics')
        expect(result.data.tools.length).toBeGreaterThan(0)
    })

    it('should handle io group', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        const result = (await groupHelp!.handler('memory://help/io', getContext())) as any
        expect(result.data.group).toBe('io')
    })

    it('should resolve export help alias to io group', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        const result = (await groupHelp!.handler('memory://help/export', getContext())) as any
        expect(result.data.group).toBe('io')
    })

    it('should handle team group', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        const result = (await groupHelp!.handler('memory://help/team', getContext())) as any
        expect(result.data.group).toBe('team')
        expect(result.data.tools.length).toBeGreaterThan(0)
    })

    it('should handle backup group', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        const result = (await groupHelp!.handler('memory://help/backup', getContext())) as any
        expect(result.data.group).toBe('backup')
    })

    it('should handle codemode group', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        const result = (await groupHelp!.handler('memory://help/codemode', getContext())) as any
        expect(result.data.group).toBe('codemode')
        expect(result.data.tools.length).toBeGreaterThan(0)
    })

    it('should handle github group (merged static + dynamic)', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')

        const result = (await groupHelp!.handler('memory://help/github', getContext())) as any
        // github returns JSON with both dynamic tool schema and static helpContent
        expect(result.data.group).toBe('github')
        expect(result.data.tools.length).toBeGreaterThanOrEqual(16)
        // Static help content merged in
        expect(typeof result.data.helpContent).toBe('string')
        expect(result.data.helpContent).toContain('GitHub Integration')
        expect(result.data.helpContent).toContain('get_kanban_board')
    })

    it('should return text/markdown mimeType for static help topics (gotchas, templates)', async () => {
        const defs = getHelpResourceDefinitions()
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')
        expect(groupHelp).toBeDefined()

        for (const topic of ['gotchas', 'templates']) {
            const result = (await groupHelp!.handler(`memory://help/${topic}`, getContext())) as {
                data: unknown
                mimeType?: string
            }
            expect(typeof result.data).toBe('string')
            expect(result.mimeType).toBe('text/markdown')
        }

        const core = (await groupHelp!.handler('memory://help/core', getContext())) as {
            data: unknown
            mimeType?: string
        }
        expect(core.mimeType).toBeUndefined()
        expect(typeof core.data).toBe('object')
    })

    it('should serve memory://help/audit index and memory://help/audit/{lang} markdown profiles with strict query rejection', async () => {
        const defs = getHelpResourceDefinitions()
        const rootHelp = defs.find((d) => d.uri === 'memory://help')
        const groupHelp = defs.find((d) => d.uri === 'memory://help/{group}')
        const auditLangHelp = defs.find((d) => d.uri === 'memory://help/audit/{lang}')
        expect(auditLangHelp).toBeDefined()

        const rootRes = (await rootHelp!.handler('memory://help', getContext())) as any
        expect(rootRes.data.auditProfiles).toEqual([
            'typescript',
            'python',
            'powershell',
            'go',
            'rust',
        ])

        const auditOverview = (await groupHelp!.handler(
            'memory://help/audit',
            getContext()
        )) as any
        expect(auditOverview.data.topic).toBe('audit')
        expect(auditOverview.data.languages).toHaveLength(5)

        for (const [slug, expectedHeading] of [
            ['typescript', '# TypeScript / Node.js / Bun Adversarial Audit Gates'],
            ['ts', '# TypeScript / Node.js / Bun Adversarial Audit Gates'],
            ['python', '# Python Adversarial Audit Gates'],
            ['py', '# Python Adversarial Audit Gates'],
            ['powershell', '# PowerShell Adversarial Audit Gates'],
            ['pwsh', '# PowerShell Adversarial Audit Gates'],
            ['go', '# Go Adversarial Audit Gates'],
            ['golang', '# Go Adversarial Audit Gates'],
            ['rust', '# Rust Adversarial Audit Gates'],
            ['rs', '# Rust Adversarial Audit Gates'],
        ] as const) {
            const res = (await auditLangHelp!.handler(
                `memory://help/audit/${slug}`,
                getContext()
            )) as { data: string; mimeType?: string }
            expect(res.mimeType).toBe('text/markdown')
            expect(res.data).toContain(expectedHeading)
            expect(res.data).toContain('COMPLEXITY_OK')
            expect(res.data).toContain('Comment')
            expect(res.data.length).toBeLessThanOrEqual(22_000)
        }

        expect(() =>
            auditLangHelp!.handler('memory://help/audit/cobol', getContext())
        ).toThrow('not found')
        for (const [axis, expectedPrompt] of [
            ['code-quality', 'adversarial-audit-code-quality'],
            ['code_quality', 'adversarial-audit-code-quality'],
            ['comments', 'adversarial-audit-comments'],
            ['Comments', 'adversarial-audit-comments'],
            ['performance', 'adversarial-audit-performance'],
            ['security', 'adversarial-audit-security'],
        ] as const) {
            expect(() =>
                auditLangHelp!.handler(`memory://help/audit/${axis}`, getContext())
            ).toThrow(
                new RegExp(
                    `is an audit axis, not a language — invoke the ${expectedPrompt} MCP prompt instead.*Supported languages:`
                )
            )
        }
        expect(() =>
            auditLangHelp!.handler('memory://help/audit/rust?extra=1', getContext())
        ).toThrow('Query parameters are not supported')
        await expect(
            rootHelp!.handler('memory://help?extra=1', getContext())
        ).rejects.toThrow('Query parameters are not supported')
    })

    describe('Schema parsing edge cases', () => {
        it('should handle invalid inputSchema in extractParameters', () => {
            expect(extractParameters(null)).toEqual([])
            expect(extractParameters(undefined)).toEqual([])
            expect(extractParameters('string')).toEqual([])
        })

        it('should handle missing or invalid shape', () => {
            expect(extractParameters({ typeName: 'ZodObject' })).toEqual([])
            expect(extractParameters({ _def: { shape: () => 'primitive' } })).toEqual([])
            expect(
                extractParameters({ _def: { shape: () => ({ field: 'not-an-object' }) } })
            ).toEqual([])
        })

        it('should fallback to unknown if layers run out', () => {
            const result = peelZodType({})
            expect(result.typeName).toBe('unknown')
            expect(result.isOptional).toBe(false)
        })

        it('should pick up plain descriptions without type', () => {
            const result = peelZodType({ description: 'hello' })
            expect(result.description).toBe('hello')
            expect(result.typeName).toBe('unknown')
        })
    })
})
