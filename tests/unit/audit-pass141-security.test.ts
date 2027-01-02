import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ProtocolError } from '@modelcontextprotocol/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isSensitiveAuditTarget } from '../../src/audit/audit-query-helpers.js'
import { enforceAccessBoundary } from '../../src/auth/validation.js'
import {
    checkJsonStringStructuralBounds,
    parseByteSizeValue,
    parseNestedStringContextPayload,
    parseStringContextPayload,
    parseTopLevelStringContextPayload,
} from '../../src/codemode/shared-context-parsers.js'
import { extractNestedContextRecord } from '../../src/codemode/worker/nested-exec-payload.js'
import { createSandboxExecutor } from '../../src/codemode/worker/nested-exec-scope.js'
import { deepFreezeContextClone } from '../../src/codemode/worker/result-proxy-aliases.js'
import type { ExecutionLifecycleState } from '../../src/codemode/worker/sandbox-globals.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import { rulesResource, skillsResource } from '../../src/handlers/resources/core/utilities.js'
import type { ResourceContext } from '../../src/handlers/resources/shared.js'
import { validateRawPayloadSize } from '../../src/handlers/tools/codemode/payload-byte-bounds.js'
import { buildSandboxUserContext } from '../../src/handlers/tools/codemode/sandbox-user-context.js'
import { PermissionError, ValidationError } from '../../src/types/errors.js'
import { logger } from '../../src/utils/logger.js'
import { ServerRuntime } from '../../src/utils/maintenance-lock.js'
import { isValidProjectPath } from '../../src/utils/project-registry-guards.js'

describe('Security Audit Pass 141 Regressions', () => {
    let savedTeamAuthor: string | undefined
    const tempDirs: string[] = []

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-${crypto.randomUUID()}-`))
        tempDirs.push(dir)
        return dir
    }

    beforeEach(() => {
        savedTeamAuthor = process.env['TEAM_AUTHOR']
    })

    afterEach(() => {
        vi.restoreAllMocks()
        if (savedTeamAuthor !== undefined) process.env['TEAM_AUTHOR'] = savedTeamAuthor
        else delete process.env['TEAM_AUTHOR']
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()
            if (dir !== undefined && fs.existsSync(dir)) {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        }
    })

    it('M1: JSON-string context bounds enforce depth/elements before JSON.parse and deepFreezeContextClone caps depth', async () => {
        const deepJson = `${'{"a":'.repeat(70)}1${'}'.repeat(70)}`
        const manyElemsJson = `[${Array.from({ length: 200 }, (_, idx) => String(idx)).join(',')}]`

        const depthErr = validateRawPayloadSize(
            { code: 'return 1', context: deepJson },
            50 * 1024,
            10_000
        )
        expect(depthErr).toContain('maximum nesting depth')

        const elemErr = validateRawPayloadSize(
            { code: 'return 1', context: manyElemsJson },
            50 * 1024,
            50
        )
        expect(elemErr).toContain('exceeds maximum')

        const bounds = checkJsonStringStructuralBounds(deepJson, 64, 25_000)
        expect(bounds.overDepth).toBe(true)

        const jsonParseSpy = vi.spyOn(JSON, 'parse')
        const fallback = parseStringContextPayload(deepJson)
        expect(jsonParseSpy).not.toHaveBeenCalled()
        expect(fallback['raw']).toBe(deepJson)

        const nestedOver = parseNestedStringContextPayload(
            `[${Array.from({ length: 2050 }, () => '1').join(',')}]`
        )
        expect(nestedOver.ok).toBe(false)

        let deepRecord: Record<string, unknown> = { leaf: true }
        for (let i = 0; i < 80; i++) deepRecord = { child: deepRecord }
        const frozen = deepFreezeContextClone(deepRecord)
        let cur: unknown = frozen
        let depth = 0
        while (typeof cur === 'object' && cur !== null && 'child' in cur) {
            cur = Reflect.get(cur, 'child')
            depth++
        }
        expect(depth).toBeLessThanOrEqual(66)
        expect(cur).toBe('[MaxDepthExceeded]')

        const lifecycle: ExecutionLifecycleState = {
            ended: false,
            evictReason: null,
            postCloseActivity: false,
        }
        const executor = createSandboxExecutor({
            shimMj: {},
            vmContextRef: { current: undefined },
            timeoutMs: 5000,
            maxResultSize: 100 * 1024,
            readonlyMode: false,
            dryRunMode: false,
            useTestDbMode: false,
            pinnedWorkspaceRaw: 'ws',
            pinnedProjectRaw: 1,
            projectRegistryRaw: JSON.stringify({ ws: { project_number: 1 } }),
            runIsolatedNestedCode: vi.fn(),
            activeTimers: new Set(),
            executionLifecycle: lifecycle,
            healingEnabled: false,
        })
        const nestedRes = (await executor({
            code: 'return 1',
            context: `${'{"x":'.repeat(16)}1${'}'.repeat(16)}`,
        })) as { success?: boolean; code?: string }
        expect(nestedRes.success).toBe(false)
        expect(nestedRes.code).toBe('VALIDATION_ERROR')
    })

    it('L1: URI fast-path filters fall through to canonicalization on tab/CR/LF', () => {
        delete process.env['TEAM_AUTHOR']

        expect(() => enforceAccessBoundary('memory://te\nam/recent', 'resource')).toThrow(
            PermissionError
        )
        expect(() => enforceAccessBoundary('memory://te\ram/recent', 'resource')).toThrow(
            PermissionError
        )
        expect(() => enforceAccessBoundary('memory://te\tam/recent', 'resource')).toThrow(
            PermissionError
        )
        expect(isSensitiveAuditTarget('memory://au\tdit')).toBe(true)
        expect(isSensitiveAuditTarget('memory://te\nam/recent')).toBe(true)
    })

    it('L2: isValidProjectPath rejects percent-encoded control characters beyond NUL/CR/LF/TAB', () => {
        const validDir = makeTempDir('mj-p141-proj')
        expect(isValidProjectPath(validDir)).toBe(true)
        expect(isValidProjectPath(`${validDir}%1b[31m`)).toBe(false)
        expect(isValidProjectPath(`${validDir}%07`)).toBe(false)
        expect(isValidProjectPath(`${validDir}%e2%80%a8`)).toBe(false)
    })

    it('L3: memory://rules and memory://skills enforce strict allowedIoRoots when networkTransport is true', async () => {
        const root = makeTempDir('mj-p141-res')
        const allowedDir = path.join(root, 'allowed')
        const outsideDir = path.join(root, 'outside')
        const outsideRules = path.join(outsideDir, 'rules.md')
        const outsideSkills = path.join(outsideDir, 'skills')
        fs.mkdirSync(allowedDir, { recursive: true })
        fs.mkdirSync(outsideSkills, { recursive: true })
        fs.writeFileSync(outsideRules, '# rules\n', 'utf8')

        const networkRuntime = new ServerRuntime()
        networkRuntime.networkTransport = true

        const rulesCtx = {
            db: Object.create(null) as ResourceContext['db'],
            briefingConfig: {
                rulesFilePath: outsideRules,
                allowedIoRoots: [allowedDir],
            },
            runtime: networkRuntime,
        } satisfies ResourceContext

        await expect(rulesResource.handler('memory://rules', rulesCtx)).rejects.toThrow(ProtocolError)

        const skillsCtx = {
            db: Object.create(null) as ResourceContext['db'],
            briefingConfig: {
                skillsDirPath: outsideSkills,
                allowedIoRoots: [allowedDir],
            },
            runtime: networkRuntime,
        } satisfies ResourceContext

        await expect(skillsResource.handler('memory://skills', skillsCtx)).rejects.toThrow(
            ProtocolError
        )
    })

    it('L4: scanSkillsDir caps directory entries at MAX_SKILLS_DIR_ENTRIES', async () => {
        const root = makeTempDir('mj-p141-skillscap')
        const userSkillsDir = path.join(root, 'user-skills')
        const includedSkillDir = path.join(userSkillsDir, 'skill-0')
        const truncatedSkillDir = path.join(userSkillsDir, 'skill-10000')
        fs.mkdirSync(includedSkillDir, { recursive: true })
        fs.mkdirSync(truncatedSkillDir, { recursive: true })
        fs.writeFileSync(
            path.join(includedSkillDir, 'SKILL.md'),
            '---\nname: skill-0\n---\nIncluded skill',
            'utf8'
        )
        fs.writeFileSync(
            path.join(truncatedSkillDir, 'SKILL.md'),
            '---\nname: skill-10000\n---\nTruncated skill',
            'utf8'
        )

        const warnSpy = vi.spyOn(logger, 'warning').mockImplementation(() => undefined)
        const origReaddir = fs.promises.readdir.bind(fs.promises)
        vi.spyOn(fs.promises, 'readdir').mockImplementation((async (
            target: fs.PathLike,
            opts?: unknown
        ) => {
            if (String(target) === userSkillsDir) {
                return Array.from({ length: 10_005 }, (_, i) => {
                    const isDir = i === 0 || i >= 10_000
                    return {
                        name: `skill-${String(i)}`,
                        isDirectory: () => isDir,
                        isFile: () => !isDir,
                        isSymbolicLink: () => false,
                    }
                })
            }
            return opts === undefined
                ? origReaddir(target)
                : origReaddir(target, opts as Parameters<typeof fs.promises.readdir>[1])
        }) as typeof fs.promises.readdir)

        const ctx = {
            db: Object.create(null) as ResourceContext['db'],
            briefingConfig: {
                skillsDirPath: userSkillsDir,
                allowedIoRoots: [root],
            },
        } satisfies ResourceContext

        const result = await skillsResource.handler('memory://skills', ctx)
        expect(warnSpy).toHaveBeenCalledWith(
            'Skills directory exceeds entry cap; truncating scan',
            expect.objectContaining({ count: 10_005, limit: 10_000 })
        )
        const serialized = JSON.stringify(result)
        expect(serialized).toContain('skill-0')
        expect(serialized).not.toContain('skill-10000')
    })

    it('AP1-AP3: bumps AUDIT_PROMPT_REVISION to Pass 141 and embeds Pass 141 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        const def = getSecurityAuditPromptDefinition()
        const mockDb: Parameters<typeof def.handler>[1] = Object.assign(
            Object.create(null) as object,
            { searchByDateRange: () => [] }
        ) as never
        const promptResult = await def.handler({}, mockDb)
        const firstMsg = Array.isArray(promptResult.messages) ? promptResult.messages[0] : undefined
        let text = ''
        if (
            typeof firstMsg === 'object' &&
            firstMsg !== null &&
            'content' in firstMsg &&
            typeof firstMsg.content === 'object' &&
            firstMsg.content !== null &&
            'text' in firstMsg.content &&
            typeof firstMsg.content.text === 'string'
        ) {
            text = firstMsg.content.text
        }
        expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
    })

    it('parseTopLevelStringContextPayload and buildSandboxUserContext fail closed on malformed JSON wrapper strings', () => {
        const validWrapped = parseTopLevelStringContextPayload('{"content":"# Hello"}')
        expect(validWrapped).toEqual({ ok: true, value: { content: '# Hello' } })

        const malformedVariants = [
            '{"content":"line with "unescaped" quote"}',
            '{"workspace_id":"x","content":"bad"quote"}',
            '{"content":"missing closing brace"',
            '[{"content":"bad"quote"}]',
            '[[{"content":"bad"quote"}]]',
            '[1, {"content":"bad"quote"}]',
            '{"a\\nb":"bad"quote"}',
            `{"${'k'.repeat(80)}":"bad"quote"}`,
            '{content: "bad"quote"}',
            'content: "# [CMS-08] Repo Map\\n\\nBody"',
            '"content": "# Hello"',
            '"content":\r\n  "# Hello"',
            '"content": "hello",',
            'content: "truncated',
            "text: 'hello'",
            'entry:\n  {"content":"x"}',
            'updates: [{"entry_id":1}]',
        ]
        for (const variant of malformedVariants) {
            const res = parseTopLevelStringContextPayload(variant)
            expect(res.ok).toBe(false)
            if (!res.ok) {
                expect(res.error).toContain('Malformed JSON string in context parameter')
            }
        }
        expect(parseNestedStringContextPayload('content: "# Nested"').ok).toBe(false)

        const plainProseVariants = [
            'content: plain unquoted note',
            '# Normal Markdown Heading\nBody',
            'content: "quoted phrase" followed by prose',
            'content: "alpha" vs "beta"',
            'content: "Draft 1"\n\nReview: "LGTM"',
            'updates: [WIP] Migrated auth',
            'updates: [x] Done',
            'entry: {id} is required',
            `[Session] ${','.repeat(30_000)} [end]`,
            `{ const items = "${','.repeat(30_000)}"; }`,
        ]
        for (const plain of plainProseVariants) {
            expect(parseTopLevelStringContextPayload(plain)).toEqual({
                ok: true,
                value: { content: plain, text: plain, raw: plain },
            })
        }

        const mockSessionCtx = {} as Parameters<typeof buildSandboxUserContext>[1]
        expect(() =>
            buildSandboxUserContext(
                { code: 'return 1', context: malformedVariants[0] },
                mockSessionCtx,
                5,
                5,
                'memory-journal-mcp'
            )
        ).toThrow(ValidationError)

        const validBuilt = buildSandboxUserContext(
            { code: 'return 1', context: '{"content":"# Clean"}' },
            mockSessionCtx,
            5,
            5,
            'memory-journal-mcp'
        )
        expect(validBuilt.userContext['content']).toBe('# Clean')

        const codeSnippet = '{ const a = 1; }'
        expect(parseTopLevelStringContextPayload(codeSnippet)).toEqual({
            ok: true,
            value: { content: codeSnippet, text: codeSnippet, raw: codeSnippet },
        })

        const deepJson = `${'{"a":'.repeat(70)}1${'}'.repeat(70)}`
        const jsonParseSpy = vi.spyOn(JSON, 'parse')
        const overDepth = parseTopLevelStringContextPayload(deepJson)
        expect(jsonParseSpy).not.toHaveBeenCalled()
        expect(overDepth.ok).toBe(false)

        expect(parseTopLevelStringContextPayload(`[Session] ${','.repeat(30_000)} [end]`).ok).toBe(
            true
        )
        expect(jsonParseSpy).not.toHaveBeenCalled()

        expect(parseByteSizeValue(`1${'0'.repeat(304)}mb`)).toBeUndefined()
        expect(parseByteSizeValue('0.1b')).toBeUndefined()
        expect(() =>
            extractNestedContextRecord({ context: '{"content":"bad"quote"}' })
        ).toThrow(/Malformed JSON string/)
        const protoSanitized = parseTopLevelStringContextPayload('{"content":"ok","__proto__":{"x":1},"constructor":1}')
        expect(protoSanitized.ok).toBe(true)
        if (protoSanitized.ok) {
            expect(Object.hasOwn(protoSanitized.value, 'constructor')).toBe(false)
            expect(Object.hasOwn(protoSanitized.value, '__proto__')).toBe(false)
        }
    })
})
