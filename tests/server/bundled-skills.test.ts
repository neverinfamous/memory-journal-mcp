import * as fs from 'node:fs'
import * as path from 'node:path'
import { beforeAll, describe, it, expect } from 'vitest'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills'
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills'
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node'
import {
    resolveBundledSkillsDir,
    loadBundledSkillCatalog,
} from '../../src/server/mcp-server/initialization.js'

describe('Bundled SEP-2640 Skills over MCP', () => {
    let sharedCatalog: SkillCatalog | undefined

    beforeAll(async () => {
        sharedCatalog = await loadBundledSkillCatalog()
    })

    it('resolves the bundled skills directory containing memory-journal-mcp/SKILL.md', () => {
        const dir = resolveBundledSkillsDir()
        expect(dir).toBeDefined()
        expect(dir).toMatch(/skills$/)
    })

    it('loads the bundled skill catalog and exposes memory-journal-mcp', () => {
        const catalog = sharedCatalog
        expect(catalog).toBeDefined()
        expect(catalog?.entries.length).toBeGreaterThanOrEqual(1)

        const entry = catalog?.entries.find(
            (e) => e.uri === 'skill://memory-journal-mcp/SKILL.md'
        )
        expect(entry).toBeDefined()
        expect(entry?.frontmatter.name).toBe('memory-journal-mcp')
        expect(entry?.frontmatter.description).toContain('Memory Journal MCP')
    })

    it('degrades gracefully when given a nonexistent skills directory', async () => {
        const catalog = await loadBundledSkillCatalog('/nonexistent/skills/directory/path')
        expect(catalog).toBeUndefined()
    })

    it('returns undefined when DISABLE_BUNDLED_SKILLS=true', async () => {
        const previous = process.env['DISABLE_BUNDLED_SKILLS']
        process.env['DISABLE_BUNDLED_SKILLS'] = 'true'
        try {
            const catalog = await loadBundledSkillCatalog()
            expect(catalog).toBeUndefined()
        } finally {
            if (previous === undefined) {
                delete process.env['DISABLE_BUNDLED_SKILLS']
            } else {
                process.env['DISABLE_BUNDLED_SKILLS'] = previous
            }
        }
    })

    it('serves skills/list, skills/get, and verified skill:// resource reads via SkillsClient', async () => {
        const catalog = sharedCatalog
        expect(catalog).toBeDefined()
        if (!catalog) return

        const server = new McpServer(
            { name: 'memory-journal-mcp', version: '1.0.0' },
            {
                capabilities: {
                    resources: { subscribe: true, listChanged: true },
                },
            }
        )
        catalog.attach(server)

        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        const client = new Client({ name: 'test-skills-client', version: '1.0.0' })
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

        const skillsClient = new SkillsClient(client)
        expect(skillsClient.supported).toBe(true)
        expect(skillsClient.directoryRead).toBe(true)

        const listing = await skillsClient.list()
        expect(listing.invalid).toEqual([])
        expect(listing.skills.length).toBeGreaterThanOrEqual(1)

        const skill = listing.skills.find(
            (s) => s.uri === 'skill://memory-journal-mcp/SKILL.md'
        )
        expect(skill).toBeDefined()
        if (!skill) {
            await Promise.all([client.close(), server.close()])
            return
        }

        const fetched = await skillsClient.get('skill://memory-journal-mcp/SKILL.md')
        expect(fetched.skill.uri).toBe('skill://memory-journal-mcp/SKILL.md')
        expect(fetched.skill.frontmatter.name).toBe('memory-journal-mcp')

        const file = await skillsClient.read(skill)
        expect(file.verified).toBe(true)
        expect(file.uri).toBe('skill://memory-journal-mcp/SKILL.md')
        expect(file.body).toContain('# Memory Journal MCP Guidelines')
        expect(file.body).not.toMatch(/[A-Za-z]:\\Users\\|\/Users\/|\/home\/|\/mnt\/[a-z]\/Users\//i)

        const resources = await client.listResources()
        expect(resources.resources.map((r) => r.uri)).toContain(
            'skill://memory-journal-mcp/SKILL.md'
        )

        await Promise.all([client.close(), server.close()])
    })

    it('bundles memory-journal-mcp, datadog, and opentelemetry skills that all load without warnings', async () => {
        const dir = resolveBundledSkillsDir()
        expect(dir).toBeDefined()
        if (!dir) return
        const warnings: string[] = []
        const catalog = await loadSkills(dir, {
            onWarning: (warning) => warnings.push(`${warning.path}: ${warning.message}`),
        })
        expect(warnings).toEqual([])
        const uris = catalog.entries.map((e) => e.uri)
        expect(uris).toContain('skill://memory-journal-mcp/SKILL.md')
        expect(uris).toContain('skill://datadog/SKILL.md')
        expect(uris).toContain('skill://opentelemetry/SKILL.md')
        expect(uris).toContain('skill://datadog/dd-pup/SKILL.md')
        for (const entry of catalog.entries) {
            expect(entry.frontmatter.description.length).toBeLessThanOrEqual(1024)
        }
    })

    it('lists every bundled top-level skill explicitly in package.json files (no blanket skills/)', () => {
        const dir = resolveBundledSkillsDir()
        expect(dir).toBeDefined()
        if (!dir) return
        const pkg = JSON.parse(
            fs.readFileSync(path.join(path.dirname(dir), 'package.json'), 'utf8')
        ) as { files?: string[] }
        const codeMap = fs.readFileSync(
            path.join(path.dirname(dir), 'test-server', 'code-map.md'),
            'utf8'
        )
        const files = pkg.files ?? []
        expect(files).not.toContain('skills/')
        const skillDirs = fs
            .readdirSync(dir, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name)
        expect(skillDirs.length).toBeGreaterThanOrEqual(3)
        for (const name of skillDirs) {
            expect(files).toContain(`skills/${name}/`)
            expect(codeMap).toContain(`${name}/`)
        }
    })

    it('keeps every bundled skill file free of machine-local paths and private aliases', () => {
        const dir = resolveBundledSkillsDir()
        expect(dir).toBeDefined()
        if (!dir) return
        const forbidden = /[A-Za-z]:\\Users\\|\/Users\/(?!me\/)[a-z]|\/home\/[a-z]|\/mnt\/[a-z]\/Users\//i
        const offenders: string[] = []
        const walk = (current: string): void => {
            for (const item of fs.readdirSync(current, { withFileTypes: true })) {
                const full = path.join(current, item.name)
                if (item.isDirectory()) {
                    walk(full)
                } else if (/\.(md|py|json|ya?ml|txt|csv)$/i.test(item.name)) {
                    if (forbidden.test(fs.readFileSync(full, 'utf8'))) offenders.push(full)
                }
            }
        }
        walk(dir)
        expect(offenders).toEqual([])
    })
})
