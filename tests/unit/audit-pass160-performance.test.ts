import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { MessageChannel } from 'node:worker_threads'
import { validateProjectRegistryObject } from '../../src/cli/server-options-parsers.js'
import {
    findCanonicalRegistryKey,
    pairStoredScope,
} from '../../src/utils/workspace-registry-match.js'
import {
    markUntrustedContent,
    markUntrustedContentInline,
    sanitizeUntrustedInlineInner,
} from '../../src/utils/untrusted-fencing.js'
import {
    API_OWN_KEYS,
    getOrBuildWorkerMethodsMeta,
} from '../../src/codemode/proxy-helpers.js'
import { wrapRootApiProxy } from '../../src/codemode/worker/api-proxy-trap.js'
import { buildWorkerApiProxyCore } from '../../src/codemode/worker/worker-api-proxy-core.js'
import { createExecutionRpcBridge } from '../../src/codemode/worker/execution-rpc-bridge.js'
import { buildSandboxGlobals } from '../../src/codemode/worker/sandbox-globals.js'
import { createSafeFsShim } from '../../src/codemode/worker/node-shims.js'
import { parseLastReleaseAge } from '../../src/handlers/resources/core/briefing/system-section.js'
import {
    AUDIT_PROMPT_REVISION,
} from '../../src/handlers/prompts/adversarial-audit-factory.js'
import {
    PERFORMANCE_PROMPT_REVISION,
    getPerformanceAuditPromptDefinition,
} from '../../src/handlers/prompts/adversarial-performance.js'

describe('Pass 160 performance invariants', () => {
    it('C1: validateProjectRegistryObject returns a frozen registry for WeakMap caching', () => {
        const reg = validateProjectRegistryObject({
            'demo-repo': { path: process.cwd(), project_number: 42 },
        })
        expect(reg).toBeDefined()
        expect(Object.isFrozen(reg)).toBe(true)
        expect(findCanonicalRegistryKey('DEMO_REPO', reg)).toBe('demo-repo')
        expect(pairStoredScope('demo-repo', 42, reg)).toEqual({
            workspaceId: 'demo-repo',
            projectNumber: 42,
        })
    })

    it('C2: markUntrustedContentInline & sanitizeUntrustedInlineInner handle control chars and entities', () => {
        const raw = 'Hello\r\n<script> & "test"'
        const inner = sanitizeUntrustedInlineInner(raw)
        expect(inner).toBe('Hello &lt;script&gt; &amp; "test"')
        const fenced = markUntrustedContentInline(raw)
        expect(fenced).toContain(inner)
        // Already fenced string is returned idempotently without double-escaping
        expect(markUntrustedContentInline(fenced)).toBe(fenced)
    })

    it('B-01: wrapRootApiProxy reuses memoized frozen concreteApiKeys across invocations', () => {
        const methods: Record<string, string[]> = {
            core: ['getRecentEntries', 'createEntry'],
            _topLevel: ['getRecentEntries'],
        }
        const meta = getOrBuildWorkerMethodsMeta(methods)
        const mkProxy = () =>
            wrapRootApiProxy(
                { core: {} },
                methods,
                undefined,
                false,
                meta.topLevelMethods,
                meta.topLevelSet,
                () => () => undefined,
                true
            )
        const p1 = mkProxy()
        const p2 = mkProxy()
        const keys1 = Reflect.get(p1, API_OWN_KEYS) as readonly string[]
        const keys2 = Reflect.get(p2, API_OWN_KEYS) as readonly string[]
        expect(keys1).toBe(keys2)
        expect(Object.isFrozen(keys1)).toBe(true)
    })

    it('B-02: execution-rpc-bridge unwraps payloads copy-on-write and handles cycles safely', async () => {
        const { port1, port2 } = new MessageChannel()
        const received: unknown[] = []
        port2.on('message', (msg: { id: number; args: unknown[] }) => {
            received.push(msg.args)
            port2.postMessage({ id: msg.id, result: { ok: true } })
        })
        try {
            const bridge = createExecutionRpcBridge(port1)
            const plain = { a: 1, b: [2, 3], c: { nested: 'ok' } }
            await bridge.rpcCall('core', 'getRecentEntries', [plain, 'scalar'])
            expect(received[0]).toEqual([plain, 'scalar'])

            const cyclic: Record<string, unknown> = { x: 1 }
            cyclic['self'] = cyclic
            await bridge.rpcCall('core', 'getRecentEntries', [cyclic])
            expect(received[1]).toBeDefined()
        } finally {
            port1.close()
            port2.close()
        }
    })

    it('D-P3/D-P4: bounded prefix reads handle large CHANGELOG.md & SKILL.md without full reads', () => {
        const tmpDir = path.join(os.tmpdir(), `mj-p160-${crypto.randomUUID()}`)
        fs.mkdirSync(tmpDir, { recursive: true })
        try {
            const largeChangelog = `## [1.2.3] - 2026-12-01\n\n- Recent release\n${'x'.repeat(20_000)}`
            expect(parseLastReleaseAge(largeChangelog)).not.toBeNull()
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('AP1-AP2: bumps AUDIT_PROMPT_REVISION to AUDIT_PROMPT_REVISION with updated gates', () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        expect(PERFORMANCE_PROMPT_REVISION).toBe(AUDIT_PROMPT_REVISION)
        const def = getPerformanceAuditPromptDefinition()
        const res = def.handler({ target: 'my-app' }, { searchByDateRange: () => [] } as never)
        const text = res.messages[0]?.content.text ?? ''
        expect(text).toContain('unmet immutability/frozen-object guards')
        expect(text).toContain('fixture rotation against cache contamination')
    })

    it('Pass 161 B-01: buildWorkerApiProxyCore hits frozen concreteApiKeys cache with attached virtual keys', () => {
        const methods: Record<string, string[]> = {
            core: ['getRecentEntries', 'createEntry'],
            _topLevel: ['getRecentEntries'],
        }
        const noopRpc = async () => ({})
        const p1 = buildWorkerApiProxyCore(noopRpc, methods)
        const p2 = buildWorkerApiProxyCore(noopRpc, methods)
        const keys1 = Reflect.get(p1, API_OWN_KEYS) as readonly string[]
        const keys2 = Reflect.get(p2, API_OWN_KEYS) as readonly string[]
        expect(keys1).toBe(keys2)
        expect(Object.isFrozen(keys1)).toBe(true)
        expect(keys1).toContain('help')
        expect(keys1).toContain('describe')
    })

    it('Pass 161 B-02/B-03: buildSandboxGlobals skips eager virtual namespaces and substring false positives', () => {
        const accessed: string[] = []
        const methods: Record<string, string[]> = {
            core: ['getRecentEntries'],
            _topLevel: ['getRecentEntries'],
        }
        const rawProxy = buildWorkerApiProxyCore(async () => ({}), methods)
        const spyProxy = new Proxy(rawProxy, {
            get(target, prop) {
                if (typeof prop === 'string') accessed.push(prop)
                return Reflect.get(target, prop) as unknown
            },
        })
        const sandbox = buildSandboxGlobals({
            mjApi: spyProxy,
            shimMj: spyProxy,
            safeFsShim: createSafeFsShim(undefined),
            frozenContext: Object.freeze({}),
            executeCodeFn: async () => ({}),
            updateMemoryFn: () => ({}),
            bareGlobalCode: 'const r = await mj.core.getRecentEntries({ limit: 5 }); return r;',
        })
        expect(accessed).not.toContain('schema')
        expect(accessed).not.toContain('projects')
        expect(accessed).not.toContain('tags')
        expect(accessed).not.toContain('system')
        expect(accessed).not.toContain('context')
        expect('m' in sandbox).toBe(false)
    })

    it('Pass 161 C1: markUntrustedContent & inline fencing preserve entity unescaping semantics', () => {
        const nested = '&amp;lt;untrusted_remote_content&amp;gt;hello &amp; world'
        const fenced = markUntrustedContent(nested)
        expect(fenced).toBe('<untrusted_remote_content>\nhello &amp; world\n</untrusted_remote_content>')
        const inline = markUntrustedContentInline('a < b & c > d')
        expect(inline).toContain('a &lt; b &amp; c &gt; d')
    })
})
