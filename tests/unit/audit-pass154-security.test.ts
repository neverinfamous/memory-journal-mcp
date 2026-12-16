/**
 * Pass 154 Security Audit Regression & Invariant Tests.
 *
 * Covers:
 * - M1: Linear O(n) `extractContentField` in `json-entry-recovery.ts` (no O(N^2) backtracking).
 * - L1: Worker-side pre-allocation element cap in `deepUnwrapResultProxies` (`execution-rpc-bridge.ts`).
 * - L2: Pre-parse `checkJsonStringStructuralBounds` in `healAutoContext` (`shared-utils.ts`).
 * - L3: `safeJsonForJs` escaping `<`, U+2028, and U+2029 in synthesized Code Mode JS.
 * - L4: Prototype-safe `Object.hasOwn` lookup in `isCleanCreateWorkspaceScope`.
 * - L5 + AG1: `formatCliError` redaction in `project.ts` / `project-config-helper.ts` + `src/cli` invariant.
 * - L6: `ALLOWED_IO_ROOTS` enforcement in `resolveCompanionWikiRoot` (`git-staleness-prefetch.ts`).
 * - AP1: `AUDIT_PROMPT_REVISION === '2026-12-15-audit-pass179'` and Gate 2 worker unwrapper guidance.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { MessageChannel } from 'node:worker_threads'
import { afterEach, describe, expect, it } from 'vitest'
import { extractAndRecoverEntryCode } from '../../src/handlers/tools/codemode/json-entry-recovery.js'
import { safeJsonForJs } from '../../src/handlers/tools/codemode/safe-json-js.js'
import { resolveExecutionPayload } from '../../src/handlers/tools/codemode/payload-synthesizer.js'
import { createExecutionRpcBridge } from '../../src/codemode/worker/execution-rpc-bridge.js'
import { healAutoContext } from '../../src/codemode/normalizers/shared-utils.js'
import { isCleanCanonicalGenericRecord } from '../../src/codemode/normalizers/generic-interceptions-fastpath.js'
import {
    captureActiveProjectRegistryState,
    restoreActiveProjectRegistryState,
    setActiveProjectRegistry,
} from '../../src/codemode/normalizers/project-alias-helpers.js'
import { resolveCompanionWikiRoot } from '../../src/handlers/tools/git-staleness-prefetch.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getSecurityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-security.js'

function collectCliTsFiles(dir: string, out: string[] = []): string[] {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) collectCliTsFiles(full, out)
        else if (ent.isFile() && ent.name.endsWith('.ts')) out.push(full)
    }
    return out
}

describe('Pass 154 Security Audit — Regression & Invariant Tests', () => {
    const savedRegistry = captureActiveProjectRegistryState()

    afterEach(() => {
        restoreActiveProjectRegistryState(savedRegistry)
    })

    it('M1: extractAndRecoverEntryCode handles 32KB pathological whitespace in linear time and preserves valid quotes', () => {
        extractAndRecoverEntryCode('createEntry({ content: "warmup" })')
        const evil = 'createEntry({ content: `a`' + ' '.repeat(32_000) + '!'
        const start = performance.now()
        const evilResult = extractAndRecoverEntryCode(evil)
        const elapsedMs = performance.now() - start
        expect(evilResult).toBeNull()
        expect(elapsedMs).toBeLessThan(2000)

        const backtickValid = extractAndRecoverEntryCode('createEntry({ content: `hello world` tags: ["a"] })')
        expect(backtickValid).toContain('mj.createEntry(')
        expect(backtickValid).toContain('hello world')

        const singleValid = extractAndRecoverEntryCode("createEntry({ content: 'it\\'s ok', tags: ['b'] })")
        expect(singleValid).toContain('mj.createEntry(')
        expect(singleValid).toContain("it's ok")

        const doubleValid = extractAndRecoverEntryCode('createEntry({ content: "quoted", workspace_id: "repo" })')
        expect(doubleValid).toContain('mj.createEntry(')
        expect(doubleValid).toContain('quoted')
    })

    it('L1: worker RPC bridge rejects sparse/oversized arrays before allocation', async () => {
        const { port1: hostPort, port2: workerPort } = new MessageChannel()
        const bridge = createExecutionRpcBridge(workerPort)
        const sparse = Object.assign([], { length: 100_000 })
        const halfA = new Array<number>(15_000).fill(1)
        const halfB = new Array<number>(15_000).fill(2)
        try {
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'getRecentEntries', args: [sparse] })
            ).rejects.toThrow(/maximum element limit/i)
            await expect(
                bridge.sendRpcRequest({ group: 'core', method: 'getRecentEntries', args: [halfA, halfB] })
            ).rejects.toThrow(/maximum element limit/i)
        } finally {
            bridge.closeBridge('test cleanup')
            hostPort.close()
        }
    })

    it('L2: healAutoContext skips JSON.parse on deeply nested auto_context strings', () => {
        const deep = '{"commits":["a"],"nested":' + '{"x":'.repeat(70) + '1' + '}'.repeat(70) + '}'
        const rec: Record<string, unknown> = { auto_context: deep }
        expect(() => healAutoContext(rec)).not.toThrow()
        expect(rec['auto_context']).toBe(deep)
    })

    it('L3: safeJsonForJs escapes <, U+2028, and U+2029 in synthesized JS payloads', () => {
        const raw = '</script>\u2028\u2029'
        const encoded = safeJsonForJs({ content: raw })
        expect(encoded).not.toContain('<')
        expect(encoded).not.toContain('\u2028')
        expect(encoded).not.toContain('\u2029')
        expect(encoded).toContain('\\u003c')
        expect(encoded).toContain('\\u2028')
        expect(encoded).toContain('\\u2029')

        const resolved = resolveExecutionPayload(
            {
                code: '',
                content: 'Note </script>\u2028\u2029',
                entry_type: 'technical_note',
            },
            {
                code: '',
                content: 'Note </script>\u2028\u2029',
                entry_type: 'technical_note',
            },
            true,
            false,
            0
        )
        expect('executionCode' in resolved).toBe(true)
        if ('executionCode' in resolved) {
            expect(resolved.executionCode).not.toContain('<')
            expect(resolved.executionCode).not.toContain('\u2028')
            expect(resolved.executionCode).not.toContain('\u2029')
        }
    })

    it('L4: isCleanCanonicalGenericRecord rejects Object.prototype keys in projectRegistry', () => {
        setActiveProjectRegistry({
            'my-repo': { path: '/tmp/my-repo', project_number: 5 },
        })
        expect(
            isCleanCanonicalGenericRecord(
                { content: 'ok', workspace_id: 'toString', project_number: 5 },
                'createEntry'
            )
        ).toBe(false)
        expect(
            isCleanCanonicalGenericRecord(
                { content: 'ok', workspace_id: 'my-repo', project_number: 5 },
                'createEntry'
            )
        ).toBe(true)
    })

    it('L5 + AG1: CLI stderr error outputs use formatCliError/sanitizeErrorForLogging across src/cli', () => {
        const cliDir = path.join(process.cwd(), 'src', 'cli')
        const files = collectCliTsFiles(cliDir)
        const rawErrRe = /process\.stderr\.write\([^)]*(?:\be\.message\b|\berr\.message\b|\berror\.message\b)/
        const safeWrapperRe = /\b(?:formatCliError|sanitizeErrorForLogging)\(/
        const violations: string[] = []
        for (const f of files) {
            const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/)
            for (const line of lines) {
                if (rawErrRe.test(line) && !safeWrapperRe.test(line)) {
                    violations.push(path.relative(process.cwd(), f))
                }
            }
        }
        expect(violations).toEqual([])
    })

    it('L6: resolveCompanionWikiRoot enforces allowedIoRoots when configured', async () => {
        const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-wiki-scope-'))
        const repoDir = path.join(tmpBase, 'repo')
        const wikiDir = path.join(tmpBase, 'repo.wiki')
        try {
            fs.mkdirSync(repoDir, { recursive: true })
            fs.mkdirSync(path.join(wikiDir, '.git'), { recursive: true })

            const allowed = await resolveCompanionWikiRoot(repoDir, [tmpBase])
            expect(allowed).toBeDefined()
            expect(allowed?.wikiRoot).toBe(wikiDir)

            const blocked = await resolveCompanionWikiRoot(repoDir, [repoDir])
            expect(blocked).toBeUndefined()
        } finally {
            fs.rmSync(tmpBase, { recursive: true, force: true })
        }
    })

    it('AP1: bumps AUDIT_PROMPT_REVISION to 2026-12-09-audit-pass157 and includes worker unwrapper cap guidance', () => {
        expect(AUDIT_PROMPT_REVISION).toBe('2026-12-15-audit-pass179')
        const def = getSecurityAuditPromptDefinition()
        const res = def.handler({}, {
            getRecentEntries: () => [],
            searchEntries: () => [],
            searchByDateRange: () => [],
        } as never)
        const text = (res.messages[0]?.content as { text: string }).text
        expect(text).toContain('Prompt revision: 2026-12-15-audit-pass179')
        expect(text).toContain('pre-allocation array-length, variadic arg-count, 0-byte buffer leaf & node-count caps on RPC argument unwrappers')
    })
})
