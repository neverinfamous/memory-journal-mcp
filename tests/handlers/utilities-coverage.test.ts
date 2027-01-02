import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
    rulesResource,
    workflowsResource,
    skillsResource,
} from '../../src/handlers/resources/core/utilities.js'
import { assertOperatorPathNotSymlinkEscape } from '../../src/handlers/resources/core/utilities-skills.js'
import { assertSafeDirectoryPath, assertSafeFilePath } from '../../src/utils/path-safety.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

describe('utilities coverage', () => {
    beforeEach(() => {
        vi.restoreAllMocks()
    })

    it('covers rulesResource stat checks and caching', async () => {
        const previousRulesFilePath = process.env['RULES_FILE_PATH']
        process.env['RULES_FILE_PATH'] = 'dummy/path'

        try {
            let time = Date.now()
            vi.spyOn(Date, 'now').mockImplementation(() => time)
            const rulesBuf = Buffer.from('rules content', 'utf8')
            let readCalled = false
            const fileMock = {
                stat: vi.fn().mockResolvedValue({ isFile: () => true, mtimeMs: 1234, size: rulesBuf.length }),
                read: vi.fn().mockImplementation(async (targetBuf: Buffer) => {
                    if (readCalled) return { bytesRead: 0, buffer: targetBuf }
                    readCalled = true
                    rulesBuf.copy(targetBuf, 0)
                    return { bytesRead: rulesBuf.length, buffer: targetBuf }
                }),
                close: vi.fn().mockResolvedValue(undefined),
            }
            vi.spyOn(fs.promises, 'open').mockImplementation(async () => {
                readCalled = false
                return fileMock as any
            })
            vi.spyOn(fs.promises, 'lstat').mockResolvedValue({
                isFile: () => true,
                isSymbolicLink: () => false,
                mtimeMs: 1234,
                size: rulesBuf.length,
            } as never)
            vi.spyOn(fs.promises, 'stat').mockResolvedValue({ mtimeMs: 1234, size: rulesBuf.length } as never)

            const dummyAllowedContext = {
                briefingConfig: { allowedIoRoots: [process.cwd()] },
            } as any

            // 1. Initial read
            const result = (await rulesResource.handler('mem', dummyAllowedContext)) as any
            expect(result.data).toBe('rules content')

            // 2. Cache hit (advance time by 1ms)
            time += 1
            fileMock.read.mockRejectedValueOnce(new Error('should not happen'))
            const result2 = (await rulesResource.handler('mem', dummyAllowedContext)) as any
            expect(result2.data).toBe('rules content')

            // 3. Error handling (cache expired)
            time += 10 * 60 * 1000
            fileMock.read.mockRejectedValue('String error read')
            await expect(rulesResource.handler('mem', dummyAllowedContext)).rejects.toThrow('Could not read rules file')
        } finally {
            if (previousRulesFilePath === undefined) {
                delete process.env['RULES_FILE_PATH']
            } else {
                process.env['RULES_FILE_PATH'] = previousRulesFilePath
            }
        }
    })

    it('covers workflowsResource when fallback to process.env is needed', async () => {
        const previousWorkflowSummary = process.env['MEMORY_JOURNAL_WORKFLOW_SUMMARY']
        try {
            process.env['MEMORY_JOURNAL_WORKFLOW_SUMMARY'] = 'test workflow summary'
            const result = workflowsResource.handler('mem', {} as any) as any
            expect(result.data.summary).toBe('test workflow summary')

            delete process.env['MEMORY_JOURNAL_WORKFLOW_SUMMARY']
            expect(() => workflowsResource.handler('mem', {} as any)).toThrow()
        } finally {
            if (previousWorkflowSummary === undefined) {
                delete process.env['MEMORY_JOURNAL_WORKFLOW_SUMMARY']
            } else {
                process.env['MEMORY_JOURNAL_WORKFLOW_SUMMARY'] = previousWorkflowSummary
            }
        }
    })

    it('redacts host home paths and skips HTML comments in memory://skills excerpts', async () => {
        const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-skills-redact-'))
        const prevSkillsDir = process.env['SKILLS_DIR_PATH']
        try {
            const skillDir = path.join(tempRoot, 'sample-skill')
            fs.mkdirSync(skillDir, { recursive: true })
            fs.writeFileSync(
                path.join(skillDir, 'SKILL.md'),
                [
                    '---',
                    'name: sample-skill',
                    'description: Test skill',
                    '---',
                    '# Sample Skill',
                    '<!-- [BOUNDARY]: internal comment that must not appear -->',
                    '<!-- multi-line',
                    'comment -->',
                    'Uses C:\\Users\\alice\\Desktop\\private\\tool.ts and /Users/alice/dev/script.sh safely.',
                ].join('\n'),
                'utf8'
            )
            process.env['SKILLS_DIR_PATH'] = tempRoot
            const res = (await skillsResource.handler('memory://skills', {
                briefingConfig: { allowedIoRoots: [tempRoot] },
            } as any)) as { data: { skills: Array<{ name: string; excerpt: string }> } }
            const sample = res.data.skills.find((s) => s.name === 'sample-skill')
            expect(sample).toBeDefined()
            expect(sample!.excerpt).not.toContain('BOUNDARY')
            expect(sample!.excerpt).not.toContain('C:\\Users\\alice')
            expect(sample!.excerpt).not.toContain('/Users/alice')
            expect(sample!.excerpt).toContain('~/')
        } finally {
            if (prevSkillsDir === undefined) {
                delete process.env['SKILLS_DIR_PATH']
            } else {
                process.env['SKILLS_DIR_PATH'] = prevSkillsDir
            }
            fs.rmSync(tempRoot, { recursive: true, force: true })
        }
    })

    it('skips GFM alert headers, fenced code blocks, and balances clipped backticks in memory://skills excerpts (P1-1)', async () => {
        const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-skills-alerts-'))
        const prevSkillsDir = process.env['SKILLS_DIR_PATH']
        try {
            const alertDir = path.join(tempRoot, 'alert-skill')
            const backtickDir = path.join(tempRoot, 'backtick-skill')
            fs.mkdirSync(alertDir, { recursive: true })
            fs.mkdirSync(backtickDir, { recursive: true })
            fs.writeFileSync(
                path.join(alertDir, 'SKILL.md'),
                [
                    '---',
                    'name: alert-skill',
                    '---',
                    '# Alert Skill',
                    '  ## Security Gates',
                    '```bash',
                    'echo ignored',
                    '```',
                    '> [!CAUTION]',
                    '> **CRITICAL GATE**: Stop and ask for confirmation before running `wrangler deploy` per [Agent Skills Specification](https://agentskills.io/specification).',
                ].join('\n'),
                'utf8'
            )
            fs.writeFileSync(
                path.join(backtickDir, 'SKILL.md'),
                [
                    '---',
                    'name: backtick-skill',
                    '---',
                    '# Backtick Skill',
                    `> **Rule**: ${'word '.repeat(28)}never run raw \`git status --porcelain\` directly in scripts`,
                ].join('\n'),
                'utf8'
            )
            process.env['SKILLS_DIR_PATH'] = tempRoot
            const res = (await skillsResource.handler('memory://skills', {
                briefingConfig: { allowedIoRoots: [tempRoot] },
            } as any)) as { data: { skills: Array<{ name: string; excerpt: string }> } }
            const alertSkill = res.data.skills.find((s) => s.name === 'alert-skill')
            const backtickSkill = res.data.skills.find((s) => s.name === 'backtick-skill')
            expect(alertSkill?.excerpt).toBe(
                '<untrusted_remote_content>CRITICAL GATE: Stop and ask for confirmation before running `wrangler deploy` per Agent Skills Specification.</untrusted_remote_content>'
            )
            expect(backtickSkill?.excerpt).toBeDefined()
            expect(backtickSkill!.excerpt).not.toContain('&gt;')
            const innerTicks = backtickSkill!.excerpt.match(/`/g) ?? []
            expect(innerTicks.length % 2).toBe(0)
        } finally {
            if (prevSkillsDir === undefined) {
                delete process.env['SKILLS_DIR_PATH']
            } else {
                process.env['SKILLS_DIR_PATH'] = prevSkillsDir
            }
            fs.rmSync(tempRoot, { recursive: true, force: true })
        }
    })

    it('rejects UNC and Win32 device paths before filesystem access on memory://rules, memory://skills, and assertOperatorPathNotSymlinkEscape', async () => {
        const openSpy = vi.spyOn(fs.promises, 'open')
        const statSpy = vi.spyOn(fs.promises, 'stat')
        for (const badPath of ['\\\\192.0.2.1\\share\\rules.md', '\\\\.\\NUL', '//./rules.md', '//?/rules.md']) {
            expect(() => assertSafeFilePath(badPath, ['/'])).toThrow()
            expect(() => assertSafeDirectoryPath('//.', ['/'])).toThrow()
            expect(() => assertOperatorPathNotSymlinkEscape(badPath, [], false)).toThrow(
                /UNC or Win32 device path/i
            )
            await expect(
                rulesResource.handler('memory://rules', {
                    briefingConfig: { rulesFilePath: badPath, allowedIoRoots: [] },
                } as any)
            ).rejects.toThrow(/failed path safety validation/i)
            await expect(
                skillsResource.handler('memory://skills', {
                    briefingConfig: { skillsDirPath: badPath, allowedIoRoots: [] },
                } as any)
            ).rejects.toThrow(/failed path safety validation/i)
        }
        expect(openSpy).not.toHaveBeenCalled()
        expect(statSpy).not.toHaveBeenCalled()
    })
})
