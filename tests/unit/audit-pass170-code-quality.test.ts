/**
 * Pass 170 Code-Quality Audit Regression Tests (`H1`, `M1`–`M5`, `L1`–`L6`, `AP1`).
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeConnectionManager } from '../../src/database/sqlite-adapter/native-connection.js'
import { LifecycleOperations } from '../../src/database/sqlite-adapter/lifecycle-operations.js'
import { VectorOperations } from '../../src/database/sqlite-adapter/vector-operations.js'
import { AuthorizationServerDiscovery } from '../../src/auth/authorization-server-discovery.js'
import * as discoveryFetchHelpers from '../../src/auth/discovery-fetch-helpers.js'
import * as jwksSsrfGuard from '../../src/auth/jwks-ssrf-guard.js'
import { convertNotion } from '../../src/markdown/converters/notion.js'
import { validateRawPayloadSize } from '../../src/handlers/tools/codemode/payload-byte-bounds.js'
import { checkSerializedByteLimit } from '../../src/codemode/serialized-byte-bounds.js'
import { synthesizeNaturalLanguageOrEntryPayload } from '../../src/handlers/tools/codemode/natural-language-synthesizer.js'
import { recoverFromContextField } from '../../src/handlers/tools/codemode/context-payload-recovery.js'
import { healAgentHallucinations } from '../../src/handlers/tools/schemas/hallucination-healer.js'
import { resolveProjectContextWithRegistry } from '../../src/utils/workspace-resolver-pure.js'
import {
    resolveReloadedCodemode,
    resolveReloadedToolFilter,
} from '../../src/utils/config-manager-helpers.js'
import { logger } from '../../src/utils/logger.js'
import { isModelCachedOnDiskAsync } from '../../src/vector/vector-search-manager/model-cache.js'
import { skillsResource } from '../../src/handlers/resources/core/utilities-skills.js'
import { applyCodeMapSections } from '../../scripts/update-code-map.js'
import { AUDIT_PROMPT_REVISION } from '../../src/handlers/prompts/adversarial-audit-factory.js'
import { getCodeQualityAuditPromptDefinition } from '../../src/handlers/prompts/adversarial-code-quality.js'

describe('Pass 170 Code-Quality Audit Regressions', () => {
    const tempDirs: string[] = []
    const origSkillsDir = process.env['SKILLS_DIR_PATH']

    afterEach(() => {
        vi.restoreAllMocks()
        if (origSkillsDir === undefined) delete process.env['SKILLS_DIR_PATH']
        else process.env['SKILLS_DIR_PATH'] = origSkillsDir
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()
            if (dir) fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it('H1: buildHardDeleteQuery protects excludeTags soft-deleted entries from permanent deletion', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-pass170-h1-'))
        tempDirs.push(tempDir)
        const dbPath = path.join(tempDir, 'lifecycle.db')
        const conn = new NativeConnectionManager(dbPath)
        await conn.initialize()
        try {
            const db = conn.getNativeDb()
            const oldDeletedAt = new Date(Date.now() - 10 * 86_400_000).toISOString()
            db.prepare('INSERT INTO tags (id, name) VALUES (1, ?)').run('never-prune')
            db.prepare(
                "INSERT INTO memory_journal (id, workspace_id, entry_type, content, timestamp, deleted_at) VALUES (10, ?, 'technical_note', ?, ?, ?)"
            ).run('alpha', 'protected entry', oldDeletedAt, oldDeletedAt)
            db.prepare(
                "INSERT INTO memory_journal (id, workspace_id, entry_type, content, timestamp, deleted_at) VALUES (11, ?, 'technical_note', ?, ?, ?)"
            ).run('alpha', 'expired entry', oldDeletedAt, oldDeletedAt)
            db.prepare('INSERT INTO entry_tags (entry_id, tag_id) VALUES (10, 1)').run()

            const result = new LifecycleOperations(conn).executeDataLifecycle({
                pruneOlderThanDays: 0,
                archiveOlderThanDays: 0,
                hardDeleteOlderThanDays: 4,
                importanceThreshold: 0.6,
                excludeTags: ['never-prune'],
                dryRun: false,
                workspaceId: 'alpha',
            })

            expect(result.hardDeletedCount).toBe(1)
            const remaining = db
                .prepare<unknown[], { id: number }>('SELECT id FROM memory_journal ORDER BY id ASC')
                .all()
            expect(remaining.map((r) => r.id)).toEqual([10])

            // Also verify > 240 excludeTags json_each CTE branch uses `id AS tag_id` without SQL errors
            const manyTags = ['never-prune', ...Array.from({ length: 245 }, (_, i) => `extra-tag-${String(i)}`)]
            const dryRunMany = new LifecycleOperations(conn).executeDataLifecycle({
                pruneOlderThanDays: 0,
                archiveOlderThanDays: 0,
                hardDeleteOlderThanDays: 4,
                importanceThreshold: 0.6,
                excludeTags: manyTags,
                dryRun: true,
                workspaceId: 'alpha',
            })
            expect(dryRunMany.candidates?.hardDeleted).toEqual([])
        } finally {
            conn.close()
        }
    })

    it('M1: AuthorizationServerDiscovery.clearCache() invalidates in-flight discover() without re-caching stale metadata', async () => {
        vi.spyOn(jwksSsrfGuard, 'resolveSafePublicDnsAddresses').mockResolvedValue([
            { address: '93.184.216.34', family: 4 },
        ])
        let resolveFirst!: (val: discoveryFetchHelpers.DiscoveryMetadataResult) => void
        const firstPromise = new Promise<discoveryFetchHelpers.DiscoveryMetadataResult>((resolve) => {
            resolveFirst = resolve
        })
        const fetchSpy = vi
            .spyOn(discoveryFetchHelpers, 'fetchDiscoveryMetadata')
            .mockImplementationOnce(() => firstPromise as never)
            .mockResolvedValueOnce({
                issuer: 'https://auth.example.com',
                token_endpoint: 'https://auth.example.com/token',
                jwks_uri: 'https://auth.example.com/jwks-v2',
            })

        const discovery = new AuthorizationServerDiscovery({
            authServerUrl: 'https://auth.example.com',
            cacheTtl: 3600,
        })

        const p1 = discovery.discover()
        // Allow async DNS lookup to reach fetchDiscoveryMetadata
        await Promise.resolve()
        await Promise.resolve()
        discovery.clearCache()

        const p2 = discovery.discover()
        const meta2 = await p2
        expect(meta2.jwks_uri).toBe('https://auth.example.com/jwks-v2')

        resolveFirst({
            issuer: 'https://auth.example.com',
            token_endpoint: 'https://auth.example.com/token',
            jwks_uri: 'https://auth.example.com/jwks-v1',
        } as never)
        await p1

        expect(fetchSpy).toHaveBeenCalledTimes(2)
        const cached = await discovery.discover()
        expect(cached.jwks_uri).toBe('https://auth.example.com/jwks-v2')
    })

    it('M2: convertNotion strips uppercase .MD markdown links', () => {
        const converted = convertNotion('See [Architecture](Architecture.MD) and [Notes](notes.Md).', 'doc.md')
        expect(converted.body).toContain('See Architecture and Notes.')
        expect(converted.body).not.toContain('.MD')
        expect(converted.body).not.toContain('.Md')
    })

    it('M3: validateRawPayloadSize enforces cumulative sibling element budget and fails closed at maxElements <= 0', () => {
        const err = validateRawPayloadSize(
            { a: new Array(6).fill(1), b: new Array(6).fill(1) },
            100_000,
            10
        )
        expect(err).toContain('exceeds maximum of 10 elements')

        const exhausted = checkSerializedByteLimit({ x: 1, y: 2 }, 100_000, 'too big', {
            maxElements: 0,
            errorMsg: 'Security validation failed: Tool input exceeds maximum of 2 elements',
        })
        expect(exhausted).toBe('Security validation failed: Tool input exceeds maximum of 2 elements')
    })

    it('M4: appendSharedEntryFlags forwards auto_index in flat/NL and context entry synthesis', () => {
        const nlCode = synthesizeNaturalLanguageOrEntryPayload(
            'Updated notes',
            { code: 'Updated notes' },
            { content: 'Updated notes', entry_id: 42, auto_index: false }
        )
        expect(nlCode).toContain('"auto_index":false')

        const ctxRecovery = recoverFromContextField(
            { content: 'Updated notes', entry_id: 42, autoIndex: false },
            {}
        )
        expect(typeof ctxRecovery).toBe('string')
        expect(ctxRecovery).toContain('"auto_index":false')
    })

    it('M5: healAgentHallucinations preserves conflicting entry alias and marks equivalent entry removal modified', () => {
        const conflicting = healAgentHallucinations({ entry_id: 99, entry: 42, workspace: 'alpha' }) as Record<
            string,
            unknown
        >
        expect(conflicting['entry_id']).toBe(99)
        expect(conflicting['entry']).toBe(42)
        expect(conflicting['workspace_id']).toBe('alpha')

        const equivalent = healAgentHallucinations({ entry_id: 99, entry: '99' }) as Record<string, unknown>
        expect(equivalent['entry_id']).toBe(99)
        expect('entry' in equivalent).toBe(false)
    })

    it('L1: resolveProjectContextWithRegistry does not cache mutable unfrozen registries', () => {
        const registry: Record<string, { path?: string; project_number?: number }> = {
            alpha: { path: '/tmp/alpha', project_number: 1 },
        }
        vi.spyOn(process, 'cwd').mockReturnValue(path.resolve('/tmp/alpha'))
        expect(resolveProjectContextWithRegistry({}, { projectRegistry: registry }).workspaceId).toBe(
            'alpha'
        )
        registry['alpha'] = { path: '/tmp/other', project_number: 1 }
        expect(resolveProjectContextWithRegistry({}, { projectRegistry: registry }).workspaceId).toBe(
            'default'
        )
    })

    it('L2: config-manager reloaders log warnings on invalid codemodeInternalFullAccess and toolFilter', () => {
        const warnSpy = vi.spyOn(logger, 'warning').mockImplementation(() => undefined)
        const cmRes = resolveReloadedCodemode(
            { codemodeInternalFullAccess: 'true' },
            false,
            false,
            false
        )
        expect(cmRes.hasUpdate).toBe(false)
        const tfRes = resolveReloadedToolFilter(
            { toolFilter: 123 },
            undefined,
            undefined,
            false
        )
        expect(tfRes.hasUpdate).toBe(false)
        expect(warnSpy).toHaveBeenCalledTimes(2)
    })

    it('L3: VectorOperations filters non-integer/non-positive IDs before BigInt conversion', () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-pass170-l3-'))
        tempDirs.push(tempDir)
        const conn = new NativeConnectionManager(path.join(tempDir, 'vec.db'))
        try {
            const vecOps = new VectorOperations(conn)
            expect(vecOps.deleteVectors([0, -1, 1.5, Number.NaN])).toBe(0)
            expect(vecOps.getExistingVectorIds([0, -1, 1.5, Number.NaN]).size).toBe(0)
        } finally {
            conn.close()
        }
    })

    it('L4: isModelCachedOnDiskAsync logs non-ENOENT errors via logger.debug', async () => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined)
        vi.spyOn(fs.promises, 'realpath').mockRejectedValueOnce(
            Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        )
        const ok = await isModelCachedOnDiskAsync('/nonexistent', 'Xenova/test-model')
        expect(ok).toBe(false)
        expect(debugSpy).toHaveBeenCalledTimes(1)
    })

    it('L5: skillsResource surfaces user SKILLS_DIR_PATH readdir failures instead of caching empty list', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-pass170-l5-'))
        tempDirs.push(tempDir)
        process.env['SKILLS_DIR_PATH'] = tempDir
        vi.spyOn(fs.promises, 'stat').mockResolvedValue({ isDirectory: () => true } as fs.Stats)
        vi.spyOn(fs.promises, 'readdir').mockRejectedValue(
            Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        )
        await expect(skillsResource.handler('memory://skills', {} as never)).rejects.toThrow(
            'Could not scan skills directory'
        )
    })

    it('L6: applyCodeMapSections preserves literal $-patterns during replacement', () => {
        const template = [
            '<!-- BEGIN: TOOL_MAPPING -->',
            'old',
            '<!-- END: TOOL_MAPPING -->',
            '<!-- BEGIN: RESOURCES -->',
            'old',
            '<!-- END: RESOURCES -->',
            '<!-- BEGIN: PROMPTS -->',
            'old',
            '<!-- END: PROMPTS -->',
        ].join('\n')
        const out = applyCodeMapSections(template, {
            toolsMd: "tool $& $' $$ literal\n",
            resourcesMd: 'res $` literal\n',
            promptsMd: 'prompt $1 literal\n',
        })
        expect(out.ok).toBe(true)
        if (out.ok) {
            expect(out.content).toContain("tool $& $' $$ literal")
            expect(out.content).toContain('res $` literal')
            expect(out.content).toContain('prompt $1 literal')
        }
    })

    it('AP1: bumps AUDIT_PROMPT_REVISION to AUDIT_PROMPT_REVISION and adds correlated subquery rule', async () => {
        expect(AUDIT_PROMPT_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}-audit-pass\d+$/)
        const def = getCodeQualityAuditPromptDefinition()
        const res = await def.handler(
            { target: 'my-repo' },
            { getEntries: () => [], searchByDateRange: () => [] } as never
        )
        const text = (res.messages[0]?.content as { text: string }).text
        expect(text).toContain(`Prompt revision: ${AUDIT_PROMPT_REVISION}`)
        expect(text).toContain('qualified subquery outer cols')
    })
})
