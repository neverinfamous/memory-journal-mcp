import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { toSnakeCaseKey } from '../../src/utils/snake-case-key.js'
import {
    sanitizeMermaidEdgeText,
    sanitizeMermaidLabelText,
} from '../../src/handlers/tools/relationship-mermaid.js'
import { parseAdditionalTeamDbsOption } from '../../src/cli/server-options-parsers.js'
import { omitNonStrictCrossProjectKeys } from '../../src/handlers/tools/analytics.js'
import {
    normalizeLinkEntriesInput,
    normalizeUnlinkEntriesInput,
    normalizeVisualizeRelationshipsInput,
} from '../../src/handlers/tools/relationship-normalizers.js'
import {
    auditArgsNoLanguageSchema,
    auditArgsSchema,
    planReviewArgsSchema,
} from '../../src/handlers/prompts/adversarial-args.js'
import { buildFeedbackMultiplierSql } from '../../src/database/sqlite-adapter/entries/feedback.js'
import { MetricsAccumulator } from '../../src/observability/metrics.js'
import { withScopedSqlCipherEnv } from '../../src/cli/commands/audit-trust-env.js'

describe('Pass 194 Security Audit Regressions', () => {
    it('toSnakeCaseKey converts camel/Pascal/acronym keys in O(N) without ReDoS', () => {
        expect(toSnakeCaseKey('workspaceId')).toBe('workspace_id')
        expect(toSnakeCaseKey('HTTPServerURL')).toBe('http_server_url')
        expect(toSnakeCaseKey('getXMLHttpRequest')).toBe('get_xml_http_request')
        expect(toSnakeCaseKey('already_snake')).toBe('already_snake')
        expect(toSnakeCaseKey('projectNumber2')).toBe('project_number2')
        expect(toSnakeCaseKey('v2APIKey')).toBe('v2_api_key')

        const hostile = 'A'.repeat(200_000)
        const start = performance.now()
        const converted = toSnakeCaseKey(hostile)
        const elapsed = performance.now() - start
        expect(converted.length).toBe(200_000)
        expect(elapsed).toBeLessThan(2000)
    })

    it('sanitizeMermaidLabelText and sanitizeMermaidEdgeText neutralize HTML, ANSI, and trailing backslashes', () => {
        const rawLabel = '\x1b[31m<script>&alert(1)</script>\\'
        const safeLabel = sanitizeMermaidLabelText(rawLabel)
        expect(safeLabel).not.toContain('\x1b')
        expect(safeLabel).not.toContain('<')
        expect(safeLabel).not.toContain('>')
        expect(safeLabel).not.toMatch(/\\$/)
        expect(safeLabel).toContain('&lt;script&gt;&amp;alert(1)&lt;/script&gt;')

        const rawEdge = 'rel\x1b[32m|<img src=x>&\nfoo'
        const safeEdge = sanitizeMermaidEdgeText(rawEdge)
        expect(safeEdge).not.toContain('\x1b')
        expect(safeEdge).not.toContain('|')
        expect(safeEdge).not.toContain('<')
        expect(safeEdge).not.toContain('>')
        expect(safeEdge).toContain('&lt;img src=x&gt;&amp;')
    })

    it('parseAdditionalTeamDbsOption rejects NUL, UNC/device, ADS, and reserved device paths', () => {
        expect(() =>
            parseAdditionalTeamDbsOption(JSON.stringify({ a: '/tmp/foo\0bar.db' }))
        ).toThrow()
        expect(() =>
            parseAdditionalTeamDbsOption(JSON.stringify({ a: '\\\\?\\C:\\temp\\team.db' }))
        ).toThrow()
        expect(() =>
            parseAdditionalTeamDbsOption(JSON.stringify({ a: 'C:\\temp\\team.db:stream' }))
        ).toThrow()
        expect(() =>
            parseAdditionalTeamDbsOption(JSON.stringify({ a: 'C:\\temp\\CON.db' }))
        ).toThrow()
    })

    it('analytics and relationship normalizers preserve own __proto__ keys via null-prototype maps', () => {
        const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"timeframe":"day","query":"x"}')
        const cpCleaned = omitNonStrictCrossProjectKeys(protoPayload) as Record<string, unknown>
        expect(Object.getPrototypeOf(cpCleaned)).toBeNull()
        expect(Object.hasOwn(cpCleaned, '__proto__')).toBe(true)

        const linkPayload = JSON.parse('{"__proto__":{"polluted":true},"from_id":1,"to_id":2}')
        const linkNorm = normalizeLinkEntriesInput(linkPayload) as Record<string, unknown>
        expect(Object.getPrototypeOf(linkNorm)).toBeNull()
        expect(Object.hasOwn(linkNorm, '__proto__')).toBe(true)

        const unlinkNorm = normalizeUnlinkEntriesInput(linkPayload) as Record<string, unknown>
        expect(Object.getPrototypeOf(unlinkNorm)).toBeNull()
        expect(Object.hasOwn(unlinkNorm, '__proto__')).toBe(true)

        const visPayload = JSON.parse('{"__proto__":{"polluted":true},"id":1}')
        const visNorm = normalizeVisualizeRelationshipsInput(visPayload) as Record<string, unknown>
        expect(Object.getPrototypeOf(visNorm)).toBeNull()
        expect(Object.hasOwn(visNorm, '__proto__')).toBe(true)
    })

    it('adversarial prompt arg schemas reject unknown keys strictly', () => {
        expect(planReviewArgsSchema.safeParse({ extraKey: 'x' }).success).toBe(false)
        expect(auditArgsSchema.safeParse({ extraKey: 'x' }).success).toBe(false)
        expect(auditArgsNoLanguageSchema.safeParse({ language: 'typescript' }).success).toBe(false)
    })

    it('buildFeedbackMultiplierSql rejects non-allowlisted aliases', () => {
        expect(buildFeedbackMultiplierSql('ef')).toContain('ef.useful_count')
        expect(() => buildFeedbackMultiplierSql('bad; DROP TABLE x' as 'ef')).toThrow()
    })

    it('MetricsAccumulator.recordResourceRead buckets overlong URIs into other', () => {
        const acc = new MetricsAccumulator()
        const longUri = `memory://entry/${'x'.repeat(300)}`
        acc.recordResourceRead(longUri, true)
        const snap = acc.exportState()
        const parsed = JSON.parse(snap) as { resourceData?: [string, unknown][] }
        const keys = (parsed.resourceData ?? []).map(([k]) => k)
        expect(keys).not.toContain(longUri)
        expect(keys).toContain('other')
    })

    it('withScopedSqlCipherEnv prefers dbDir env file over cwd env file', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-p194-cipher-'))
        const prevMj = process.env['MJ_DB_ENCRYPTION_KEY']
        const prevDb = process.env['DB_ENCRYPTION_KEY']
        delete process.env['MJ_DB_ENCRYPTION_KEY']
        delete process.env['DB_ENCRYPTION_KEY']
        try {
            const dbDir = path.join(tmpRoot, 'dbdir')
            const cwdDir = path.join(tmpRoot, 'repo')
            fs.mkdirSync(dbDir, { recursive: true })
            fs.mkdirSync(cwdDir, { recursive: true })
            const fakeDb = path.join(dbDir, 'mj.db')
            // Non-SQLite header triggers encrypted-file detection
            fs.writeFileSync(fakeDb, Buffer.alloc(64, 0xaa))
            fs.writeFileSync(path.join(dbDir, '.env'), 'MJ_DB_ENCRYPTION_KEY=from_db_dir\n')
            fs.writeFileSync(path.join(cwdDir, '.env'), 'MJ_DB_ENCRYPTION_KEY=from_cwd\n')

            const restore = withScopedSqlCipherEnv(fakeDb, cwdDir)
            try {
                expect(process.env['MJ_DB_ENCRYPTION_KEY']).toBe('from_db_dir')
            } finally {
                restore()
            }
            expect(process.env['MJ_DB_ENCRYPTION_KEY']).toBeUndefined()
        } finally {
            if (prevMj !== undefined) process.env['MJ_DB_ENCRYPTION_KEY'] = prevMj
            if (prevDb !== undefined) process.env['DB_ENCRYPTION_KEY'] = prevDb
            fs.rmSync(tmpRoot, { recursive: true, force: true })
        }
    })
})
