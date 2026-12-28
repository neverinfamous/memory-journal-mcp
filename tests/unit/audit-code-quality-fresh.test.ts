/**
 * Targeted regression tests for fresh full-repo code-quality audit fixes.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { loadHealthStatus } from '../../scripts/run-checks.js'
import { rethrowScrubbedProtocolError } from '../../src/server/resource-query-registration.js'
import { isPlainRecord } from '../../src/codemode/worker/nested-exec-validation.js'
import { parseYamlFrontmatter } from '../../src/markdown/converters/yaml-parser.js'
import { resolveRegistryConfigPath } from '../../src/utils/registry-config-file.js'
import { processImportBatch } from '../../src/markdown/importer.js'
import { rewriteContextJsonParseCalls } from '../../src/handlers/tools/codemode/code-healer-rewrites.js'
import { rewriteModuleImportsAndExports } from '../../src/handlers/tools/codemode/code-healer-module-rewrites.js'
import { readProjectRegistryPayload } from '../../src/codemode/worker/registry-state.js'
import { cleanSdkMetadataKeys } from '../../src/codemode/normalizers/generic-field-aliases.js'
import { assertJsonMaxDepth } from '../../src/cli/commands/audit-trust-env.js'
import { ALIASED_EXECUTE_CODE_TOOL_NAMES } from '../../src/handlers/tools/core/dummy-healing/alias-catalog.js'
import { isExecuteCodeAuditToolName } from '../../src/audit/audit-codemode-scope.js'
import { hasAnyKey, remapKeys } from '../../src/codemode/normalizers/shared-utils.js'
import { ValidationError } from '../../src/types/errors.js'
import type { IDatabaseAdapter } from '../../src/database/core/interfaces.js'

describe('Fresh Code-Quality Audit Regressions', () => {
    it('loadHealthStatus returns all-false on malformed JSON and all-true on ENOENT', () => {
        const dir = mkdtempSync(join(tmpdir(), 'mj-cq-health-'))
        try {
            const missing = loadHealthStatus(join(dir, 'does-not-exist.json'))
            expect(missing).toEqual({
                lintOk: true,
                typecheckOk: true,
                codeMapOk: true,
                unassignedOk: true,
            })

            const badFile = join(dir, 'bad.json')
            writeFileSync(badFile, '{not json', 'utf-8')
            expect(loadHealthStatus(badFile)).toEqual({
                lintOk: false,
                typecheckOk: false,
                codeMapOk: false,
                unassignedOk: false,
            })

            const arrayFile = join(dir, 'arr.json')
            writeFileSync(arrayFile, '[]', 'utf-8')
            expect(loadHealthStatus(arrayFile)).toEqual({
                lintOk: false,
                typecheckOk: false,
                codeMapOk: false,
                unassignedOk: false,
            })
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('isPlainRecord accepts cross-realm VM objects and rejects Date, Map, RegExp, and arrays', () => {
        expect(isPlainRecord({})).toBe(true)
        expect(isPlainRecord(Object.create(null))).toBe(true)
        expect(isPlainRecord(runInNewContext('({ a: 1 })'))).toBe(true)
        expect(isPlainRecord([])).toBe(false)
        expect(isPlainRecord(new Date())).toBe(false)
        expect(isPlainRecord(new Map())).toBe(false)
        expect(isPlainRecord(/abc/)).toBe(false)
        expect(isPlainRecord(null)).toBe(false)
    })

    it('parseYamlFrontmatter preserves quoted commas in flow arrays', () => {
        const parsed = parseYamlFrontmatter('---\ntags: ["a, b", "c", \'d, e\']\n---\nbody')
        expect(parsed.metadata['tags']).toEqual(['a, b', 'c', 'd, e'])
    })

    it('resolveRegistryConfigPath rejects whitespace-only MEMORY_JOURNAL_CONFIG', () => {
        expect(() =>
            resolveRegistryConfigPath(undefined, { MEMORY_JOURNAL_CONFIG: '   ' })
        ).toThrow(ValidationError)
    })

    it('processImportBatch rejects negative and fractional limits fail-closed', async () => {
        const stubDb = {} as IDatabaseAdapter
        await expect(
            processImportBatch([], stubDb, { limit: -1 }, undefined)
        ).rejects.toThrow(ValidationError)
        await expect(
            processImportBatch([], stubDb, { limit: 1.5 }, undefined)
        ).rejects.toThrow(ValidationError)
    })

    it('rewriteContextJsonParseCalls preserves fallback literal for context || default', () => {
        const rewritten = rewriteContextJsonParseCalls('const obj = JSON.parse(context || "{}")')
        expect(rewritten).toContain('context || "{}"')
    })

    it('rethrowScrubbedProtocolError drops data on clean message and scrubs host paths', () => {
        const withData = new ProtocolError(ProtocolErrorCode.InvalidParams, 'clean error', {
            secret: 'should-be-dropped',
        })
        try {
            rethrowScrubbedProtocolError(withData)
            expect.fail('Expected rethrowScrubbedProtocolError to throw')
        } catch (err: unknown) {
            expect(err).toBeInstanceOf(ProtocolError)
            const pe = err as ProtocolError
            expect(pe.code).toBe(ProtocolErrorCode.InvalidParams)
            expect(pe.message).toBe('clean error')
            expect(pe.data).toBeUndefined()
        }

        const withPath = new ProtocolError(
            ProtocolErrorCode.InternalError,
            'Failed reading /Users/alice/secret.db'
        )
        try {
            rethrowScrubbedProtocolError(withPath)
            expect.fail('Expected rethrowScrubbedProtocolError to throw')
        } catch (err: unknown) {
            expect(err).toBeInstanceOf(ProtocolError)
            expect((err as ProtocolError).message).toContain('<sanitized_path>')
            expect((err as ProtocolError).message).not.toContain('/Users/alice')
        }
    })

    it('readProjectRegistryPayload does not cache shallow-frozen registries with mutable entries', () => {
        const entry = { path: '/repo/a', project_number: 1 }
        const reg = Object.freeze({ alpha: entry })
        expect(readProjectRegistryPayload(reg)?.['alpha']?.project_number).toBe(1)
        entry.project_number = 2
        expect(readProjectRegistryPayload(reg)?.['alpha']?.project_number).toBe(2)
    })

    it('cleanSdkMetadataKeys preserves own __proto__ keys instead of renaming to proto__', () => {
        const payload = JSON.parse('{"__proto__":{"polluted":true},"_meta":"drop"}') as Record<string, unknown>
        cleanSdkMetadataKeys(payload)
        expect(Object.hasOwn(payload, '__proto__')).toBe(true)
        expect(Object.hasOwn(payload, 'proto__')).toBe(false)
        expect(Object.hasOwn(payload, '_meta')).toBe(false)
    })

    it('rewriteModuleImportsAndExports preserves local tools bindings while rewriting unbound tools.', () => {
        const withLocal = 'const tools = await mj.core.getRecentEntries({ limit: 1 }); return tools.entries;'
        expect(rewriteModuleImportsAndExports(withLocal)).toContain('return tools.entries;')
        const withoutLocal = 'return await tools.create_entry({ content: "hi" });'
        expect(rewriteModuleImportsAndExports(withoutLocal)).toContain('return await mj.create_entry(')
    })

    it('assertJsonMaxDepth rejects deeply nested JSON payloads before JSON.parse', () => {
        const deep = `${'['.repeat(70)}0${']'.repeat(70)}`
        expect(() => assertJsonMaxDepth(deep)).toThrow(ValidationError)
    })

    it('shares ALIASED_EXECUTE_CODE_TOOL_NAMES with audit-codemode-scope and remapKeys/hasAnyKey', () => {
        for (const alias of ALIASED_EXECUTE_CODE_TOOL_NAMES) {
            expect(isExecuteCodeAuditToolName(alias)).toBe(true)
        }
        const obj: Record<string, unknown> = { fromId: 10 }
        expect(hasAnyKey(obj, ['fromId', 'from_id'])).toBe(true)
        remapKeys(obj, ['fromId'], 'from_id')
        expect(obj).toEqual({ from_id: 10 })
        expect(hasAnyKey(obj, ['fromId'])).toBe(false)
    })
})
