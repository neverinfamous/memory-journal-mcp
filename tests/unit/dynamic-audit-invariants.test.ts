import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { isArgumentSensitiveBlockedTool } from '../../src/server/mcp-server/tool-registration/call-interceptor-helpers.js'
import { DYNAMIC_GLOBAL_EVAL_RE } from '../../src/codemode/worker/script-and-metadata-cache.js'

const ROOT = process.cwd()

function collectTsFiles(dir: string): string[] {
    const out: string[] = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
            out.push(...collectTsFiles(full))
        } else if (entry.name.endsWith('.ts')) {
            out.push(full)
        }
    }
    return out
}

describe('dynamic-audit invariants (DP2)', () => {
    it('documents { critical, high, moderate, low } keys in codemode/git instructions and audit factory', () => {
        const targets = [
            'src/constants/instructions/markdown/codemode.md',
            'src/constants/instructions/markdown/git.md',
            'src/handlers/prompts/adversarial-audit-factory.ts',
        ]
        for (const rel of targets) {
            const content = fs.readFileSync(path.join(ROOT, rel), 'utf8')
            expect(content, `${rel} must document { critical, high, moderate, low }`).toContain(
                '{ critical, high, moderate, low }'
            )
        }
    })

    it('forbids legacy heuristic trust_score description in tool schemas', () => {
        const files = collectTsFiles(path.join(ROOT, 'src/handlers/tools'))
        for (const file of files) {
            const content = fs.readFileSync(file, 'utf8')
            expect(
                content,
                `${path.relative(ROOT, file)} still contains legacy trust_score heuristic`
            ).not.toContain('0.3-0.5 for unverified, 0.9+ for verified')
        }
    })

    it('treats get_entry_by_id as argument-sensitive for post-heal RBAC/filter enforcement (B1-1)', () => {
        expect(isArgumentSensitiveBlockedTool('get_entry_by_id')).toBe(true)
        expect(isArgumentSensitiveBlockedTool('read_resource')).toBe(true)
    })

    it('matches dynamic this[fn] lookups in shared DYNAMIC_GLOBAL_EVAL_RE (B2-1)', () => {
        expect(DYNAMIC_GLOBAL_EVAL_RE.test('const fn = "x"; return this[fn]()')).toBe(true)
        expect(DYNAMIC_GLOBAL_EVAL_RE.test('return globalThis.mj')).toBe(true)
        const sandboxGlobals = fs.readFileSync(
            path.join(ROOT, 'src/codemode/worker/sandbox-globals.ts'),
            'utf8'
        )
        expect(sandboxGlobals).toContain("from './script-and-metadata-cache.js'")
        expect(sandboxGlobals).not.toContain('const DYNAMIC_GLOBAL_EVAL_RE =')
    })

    it('does not set matchedCoveringRun on activeCrit in audit-trust scoring/matchers (B1-2)', () => {
        for (const rel of [
            'src/handlers/tools/audit-trust-scoring.ts',
            'src/handlers/tools/audit-trust-domain-matchers.ts',
        ]) {
            const content = fs.readFileSync(path.join(ROOT, rel), 'utf8')
            const activeCritBlock = /if \(activeCrit !== undefined\) \{[\s\S]*?\}/.exec(content)?.[0] ?? ''
            expect(activeCritBlock, `${rel} activeCrit block`).toContain('critical = true')
            expect(activeCritBlock, `${rel} activeCrit block must not set matchedCoveringRun`).not.toContain(
                'matchedCoveringRun = true'
            )
        }
    })

    it('re-resolves projectRegistry after registry-mutating Code Mode tools in secure-dispatcher (B2-2)', () => {
        const dispatcher = fs.readFileSync(
            path.join(ROOT, 'src/handlers/tools/codemode/secure-dispatcher.ts'),
            'utf8'
        )
        expect(dispatcher).toContain('REGISTRY_MUTATING_ADMIN_TOOLS')
        expect(dispatcher).toContain('injectProjectNames(result, postReg)')
    })
})
