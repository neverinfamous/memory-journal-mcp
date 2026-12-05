import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ProtocolError } from '@modelcontextprotocol/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enforceAccessBoundary } from '../../src/auth/validation.js'
import { validateSandboxCode } from '../../src/codemode/security.js'
import { stripCommentsAndStrings } from '../../src/codemode/security-stripper.js'
import { serializeAndEnforceEgress } from '../../src/codemode/worker/result-compactor.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'
import {
    clearRepoMapCache,
    generateRepoMapMarkdown,
    parseRepoMapQueryOptions,
} from '../../src/handlers/resources/repo-map/index.js'
import { checkSchemaAcceptsKey } from '../../src/handlers/tools/codemode/dispatch-schema-introspection.js'
import { PermissionError } from '../../src/types/errors.js'

const DEFAULT_OPTIONS = {
    subpath: undefined,
    depth: 1,
    maxEntries: 50,
    includeGit: false,
    includeAnchors: false,
}

describe('Security Audit Pass 140 Regressions', () => {
    let savedTeamAuthor: string | undefined
    const tempDirs: string[] = []

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-${crypto.randomUUID()}-`))
        tempDirs.push(dir)
        return dir
    }

    beforeEach(() => {
        savedTeamAuthor = process.env['TEAM_AUTHOR']
        clearRepoMapCache()
    })

    afterEach(() => {
        vi.restoreAllMocks()
        clearRepoMapCache()
        if (savedTeamAuthor !== undefined) process.env['TEAM_AUTHOR'] = savedTeamAuthor
        else delete process.env['TEAM_AUTHOR']
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()
            if (dir !== undefined && fs.existsSync(dir)) {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        }
    })

    it('M1: enforceAccessBoundary blocks percent-encoded team URIs when unauthenticated', () => {
        delete process.env['TEAM_AUTHOR']

        expect(() => enforceAccessBoundary('memory://%74eam/entries', 'resource')).toThrow(
            PermissionError
        )
        expect(() =>
            enforceAccessBoundary('memory://insights/%74eam-collaboration', 'resource')
        ).toThrow(PermissionError)
    })

    it('M2: generateRepoMapMarkdown enforces ALLOWED_IO_ROOTS, symlink containment, and UNC/device rejection', async () => {
        const root = makeTempDir('mj-p140-repomap')
        const allowedDir = path.join(root, 'allowed')
        const validRepo = path.join(allowedDir, 'repo-ok')
        const outsideRepo = path.join(root, 'outside-repo')
        const symlinkRepo = path.join(allowedDir, 'repo-link')

        fs.mkdirSync(path.join(validRepo, 'src'), { recursive: true })
        fs.mkdirSync(outsideRepo, { recursive: true })
        fs.writeFileSync(path.join(validRepo, 'src', 'index.ts'), 'export const a = 1\n', 'utf8')
        fs.writeFileSync(path.join(outsideRepo, 'secret.txt'), 'secret\n', 'utf8')

        const okMarkdown = await generateRepoMapMarkdown({
            workspaceId: 'repo-ok',
            repoPath: validRepo,
            options: DEFAULT_OPTIONS,
            anchors: null,
            allowedIoRoots: [allowedDir],
            enforceAllowedRoots: true,
        })
        expect(okMarkdown).toContain('repo-ok')

        await expect(
            generateRepoMapMarkdown({
                workspaceId: 'outside-repo',
                repoPath: outsideRepo,
                options: DEFAULT_OPTIONS,
                anchors: null,
                allowedIoRoots: [allowedDir],
                enforceAllowedRoots: true,
            })
        ).rejects.toThrow(ProtocolError)

        await expect(
            generateRepoMapMarkdown({
                workspaceId: 'repo-ok',
                repoPath: validRepo,
                options: DEFAULT_OPTIONS,
                anchors: null,
                allowedIoRoots: [],
                enforceAllowedRoots: true,
            })
        ).rejects.toThrow(ProtocolError)

        await expect(
            generateRepoMapMarkdown({
                workspaceId: 'unc-repo',
                repoPath: '\\/attacker-host\\share\\repo',
                options: DEFAULT_OPTIONS,
                anchors: null,
                allowedIoRoots: [allowedDir],
                enforceAllowedRoots: false,
            })
        ).rejects.toThrow(ProtocolError)

        const linkType = process.platform === 'win32' ? 'junction' : 'dir'
        fs.symlinkSync(outsideRepo, symlinkRepo, linkType)
        await expect(
            generateRepoMapMarkdown({
                workspaceId: 'repo-link',
                repoPath: symlinkRepo,
                options: DEFAULT_OPTIONS,
                anchors: null,
                allowedIoRoots: [allowedDir],
                enforceAllowedRoots: true,
            })
        ).rejects.toThrow(ProtocolError)
    })

    it('L1: checkSchemaAcceptsKey caches positive keys only so unknown keys cannot poison cache slots', () => {
        let propertyReads = 0
        const schema: Record<string, unknown> = {}
        Object.defineProperty(schema, 'properties', {
            enumerable: true,
            configurable: true,
            get() {
                propertyReads++
                return { workspace_id: { type: 'string' } }
            },
        })

        for (let i = 0; i < 600; i++) {
            expect(checkSchemaAcceptsKey(schema, `unknown_key_${String(i)}`)).toBe(false)
        }
        const readsAfterMisses = propertyReads
        expect(readsAfterMisses).toBeGreaterThan(0)

        expect(checkSchemaAcceptsKey(schema, 'workspace_id')).toBe(true)
        const readsAfterFirstHit = propertyReads
        expect(readsAfterFirstHit).toBeGreaterThan(readsAfterMisses)

        // Second lookup must hit the positive-only cache instead of re-reading properties
        expect(checkSchemaAcceptsKey(schema, 'workspace_id')).toBe(true)
        expect(propertyReads).toBe(readsAfterFirstHit)
    })

    it('L2: createEgressReplacer unboxes boxed primitives and trips incremental limit before full serialization', () => {
        const payload = Array.from({ length: 5 }, () => new String('x'.repeat(1_000_000)))
        const sandboxResult = {
            success: true,
            result: payload,
            metrics: { wallTimeMs: 1, cpuTimeMs: 1, memoryUsedMb: 1 },
        }
        serializeAndEnforceEgress(sandboxResult, 1024)

        expect(sandboxResult.success).toBe(false)
        expect(sandboxResult.error).toContain('Output limit exceeded')
        // Incremental replacer stops on element #0 (~976.6KB) instead of serializing all ~4882.8KB first
        expect(sandboxResult.error).toContain('>976.6KB')
    })

    it('L3: stripCommentsAndStrings flushes same-length NFKC identifiers and preserves sensitive template heads', () => {
        const fullwidthProcess = '\uFF50\uFF52\uFF4F\uFF43\uFF45\uFF53\uFF53.exit()'
        const strippedIdent = stripCommentsAndStrings(fullwidthProcess)
        expect(strippedIdent).toContain('process.exit()')
        expect(validateSandboxCode(fullwidthProcess).valid).toBe(false)

        const protoTpl = 'obj[`__proto__${""}`]'
        const strippedProto = stripCommentsAndStrings(protoTpl)
        expect(strippedProto).toContain('__proto__')
        expect(validateSandboxCode(protoTpl).valid).toBe(false)

        const ctorTpl = 'obj[`constructor${""}`]'
        expect(stripCommentsAndStrings(ctorTpl)).toContain('constructor')
    })

    it('L4: parseRepoMapQueryOptions sanitizes and bounds invalid query parameters in ProtocolError', () => {
        const longBad = `bad\r\n\u0000${'a'.repeat(200)}`
        let intErr: unknown
        try {
            parseRepoMapQueryOptions(`memory://repo-map?depth=${encodeURIComponent(longBad)}`)
        } catch (err) {
            intErr = err
        }
        expect(intErr).toBeInstanceOf(ProtocolError)
        const intMsg = intErr instanceof Error ? intErr.message : ''
        expect(intMsg).not.toMatch(/[\r\n\0]/)
        expect(intMsg.length).toBeLessThan(180)

        let boolErr: unknown
        try {
            parseRepoMapQueryOptions(`memory://repo-map?include_git=${encodeURIComponent(longBad)}`)
        } catch (err) {
            boolErr = err
        }
        expect(boolErr).toBeInstanceOf(ProtocolError)
        const boolMsg = boolErr instanceof Error ? boolErr.message : ''
        expect(boolMsg).not.toMatch(/[\r\n\0]/)
        expect(boolMsg.length).toBeLessThan(160)
    })

    it('AP1-AP3: bumps AUDIT_PROMPT_REVISION to Pass 140 and embeds AP1-AP3 gates', async () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-05-audit-pass144')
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
        expect(text).toContain('Prompt revision: 2026-12-05-audit-pass144')
        expect(text).toContain('createEgressReplacer')
        expect(text).toContain('assertOperatorPathNotSymlinkEscapeAsync')
        expect(text).toContain('ident.word !== raw')
    })
})
