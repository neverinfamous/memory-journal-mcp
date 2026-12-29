/**
 * Targeted regressions for the fresh full-repo adversarial code-quality audit fixes:
 * - M1: `--no-agent-healing` parity on `coerceTargetProjectNumberField` / `applyTargetWorkspaceScope`
 * - M2: `--no-agent-healing` parity on `prepareBatchDispatch` batch alias promotion
 * - L1: `audit_matchers` / `auditMatchers` in `PROJECT_REGISTRY_HINT_KEYS`
 * - H1: `LegacySSEServerTransport.close()` swallowing/logging a throwing `onclose` callback
 * - H2: `import_external` reading uppercase `.MD` files and enforcing `MAX_IMPORT_FILE_BYTES`
 * - H3: `searchDirectory` rejecting symlinked root directories
 */

import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { isProjectRegistryNamedCall } from '../../src/audit/audit-project-registry-scope.js'
import { DatabaseAdapter } from '../../src/database/sqlite-adapter/index.js'
import { prepareBatchDispatch } from '../../src/handlers/tools/codemode/dispatch-batch-scope.js'
import { normalizeDispatchParams } from '../../src/handlers/tools/codemode/dispatch-scope.js'
import {
    applyTargetWorkspaceScope,
    coerceTargetProjectNumberField,
} from '../../src/handlers/tools/codemode/dispatch-target-scope.js'
import { searchDirectory } from '../../src/handlers/tools/core/dummy-healing/directory-search.js'
import { getIoImportTools } from '../../src/handlers/tools/io/import-tools.js'
import { MAX_IMPORT_FILE_BYTES } from '../../src/handlers/tools/io/io-shared.js'
import { LegacySSEServerTransport } from '../../src/transports/http/server/legacy-sse.js'
import type { ToolContext, ToolDefinition } from '../../src/types/index.js'
import { z } from 'zod'

const TEST_REGISTRY = {
    'repo-a': { path: '/tmp/repo-a', project_number: 1 },
    'other-repo': { path: '/tmp/other-repo', project_number: 7 },
}

function makeDummyTool(name: string, schema: z.ZodTypeAny): ToolDefinition {
    return {
        name,
        title: name,
        description: name,
        group: 'relationships',
        inputSchema: schema,
        handler: () => Promise.resolve({ success: true }),
    }
}

function makeTestContext(agentHealing: boolean): ToolContext {
    return {
        db: {} as unknown as ToolContext['db'],
        config: {
            projectRegistry: TEST_REGISTRY,
            agentHealing,
        },
    }
}

function makeTempDir(): string {
    const dir = path.join(os.tmpdir(), `mj-cq-fresh-${crypto.randomUUID()}`)
    fs.mkdirSync(dir, { recursive: true })
    return dir
}

describe('fresh code-quality audit regressions', () => {
    it('M1: rejects string target_project_number when agentHealingEnabled is false', () => {
        const reg = TEST_REGISTRY
        const repoStr: Record<string, unknown> = { target_project_number: 'other-repo' }
        expect('errorResult' in coerceTargetProjectNumberField(repoStr, reg, false)).toBe(true)

        const numStr: Record<string, unknown> = { target_project_number: '7' }
        expect('errorResult' in coerceTargetProjectNumberField(numStr, reg, false)).toBe(true)

        // Healing enabled still coerces both registered repo names and numeric strings.
        expect(coerceTargetProjectNumberField(repoStr, reg, true)).toEqual({ targetProjectNumber: 7 })
        expect(coerceTargetProjectNumberField(numStr, reg, true)).toEqual({ targetProjectNumber: 7 })

        const linkTool = makeDummyTool(
            'link_entries',
            z.object({
                from_entry_id: z.number(),
                to_entry_id: z.number(),
                workspace_id: z.string().optional(),
                project_number: z.number().optional(),
                target_workspace_id: z.string().optional(),
                target_project_number: z.number().optional(),
            })
        )
        const disabledParams: Record<string, unknown> = {
            from_entry_id: 1,
            to_entry_id: 2,
            target_workspace_id: 'other-repo',
            target_project_number: 'other-repo',
        }
        const disabledRes = applyTargetWorkspaceScope(
            linkTool,
            disabledParams,
            reg,
            'repo-a',
            1,
            1,
            false,
            false
        )
        expect('errorResult' in disabledRes).toBe(true)
    })

    it('M1: normalizeDispatchParams fails closed on string target_project_number with agentHealing: false', async () => {
        const linkTool = makeDummyTool(
            'link_entries',
            z.object({
                from_entry_id: z.number(),
                to_entry_id: z.number(),
                workspace_id: z.string().optional(),
                project_number: z.number().optional(),
                target_workspace_id: z.string().optional(),
                target_project_number: z.number().optional(),
            })
        )
        const res = await normalizeDispatchParams(
            linkTool,
            {
                from_entry_id: 1,
                to_entry_id: 2,
                workspace_id: 'repo-a',
                project_number: 1,
                target_workspace_id: 'other-repo',
                target_project_number: 'other-repo',
            },
            {
                sessionContext: makeTestContext(false),
                workspaceId: 'repo-a',
                projectId: 1,
                explicitWorkspace: true,
                agentHealingEnabled: false,
            }
        )
        expect('errorResult' in res).toBe(true)
    })

    it('M2: prepareBatchDispatch does not promote items/entries aliases when agentHealingEnabled is false', () => {
        const createTool = makeDummyTool('batch_create_entries', z.object({ entries: z.array(z.any()) }))
        const updateTool = makeDummyTool('batch_update_entries', z.object({ updates: z.array(z.any()) }))
        const baseCtx = {
            projectId: 1,
            workspaceId: 'repo-a',
            explicitWorkspace: true,
            sessionId: undefined,
            agentHealingEnabled: false,
            isDefaultWorkspaceName: (v: unknown) => v === 'default',
            coerceProjectNumberField: () => undefined,
        }

        const createParams: Record<string, unknown> = { items: [{ content: 'hello' }] }
        const createRes = prepareBatchDispatch(createTool, createParams, TEST_REGISTRY, baseCtx)
        expect(createRes).toEqual({})
        expect(createParams['entries']).toBeUndefined()
        expect(Array.isArray(createParams['items'])).toBe(true)

        const updateParams: Record<string, unknown> = { entries: [{ entry_id: 1, content: 'updated' }] }
        const updateRes = prepareBatchDispatch(updateTool, updateParams, TEST_REGISTRY, baseCtx)
        expect(updateRes).toEqual({})
        expect(updateParams['updates']).toBeUndefined()
        expect(Array.isArray(updateParams['entries'])).toBe(true)

        // Canonical key still flows through when agentHealingEnabled is false.
        const canonicalParams: Record<string, unknown> = {
            sessionId: 'camel-should-stay',
            entries: [{ content: 'ok', sessionId: 'item-camel-should-stay' }],
        }
        const canonicalRes = prepareBatchDispatch(createTool, canonicalParams, TEST_REGISTRY, {
            ...baseCtx,
            sessionId: 'sess-123',
        })
        expect('batchArrayKey' in canonicalRes && canonicalRes.batchArrayKey).toBe('entries')
        expect(canonicalParams['sessionId']).toBe('camel-should-stay')
        const normalizedEntry = (canonicalParams['entries'] as Record<string, unknown>[])[0]
        expect(normalizedEntry?.['sessionId']).toBe('item-camel-should-stay')
        expect(normalizedEntry?.['session_id']).toBe('sess-123')
    })

    it('L1: isProjectRegistryNamedCall recognizes audit_matchers and auditMatchers when toolName is omitted', () => {
        expect(isProjectRegistryNamedCall({ name: 'other-repo', audit_matchers: { 'doc-audit': ['docs/'] } })).toBe(
            true
        )
        expect(isProjectRegistryNamedCall({ name: 'other-repo', auditMatchers: { 'doc-audit': ['docs/'] } })).toBe(
            true
        )
        expect(isProjectRegistryNamedCall({ name: 'other-repo' })).toBe(false)
    })

    it('H1: LegacySSEServerTransport.close() does not reject when onclose throws', async () => {
        const transport = new LegacySSEServerTransport('/messages', 'test-session', 0)
        transport.onclose = vi.fn(() => {
            throw new Error('onclose boom')
        })
        await expect(transport.close()).resolves.toBeUndefined()
    })

    it('H2: import_external reads uppercase .MD files and rejects files exceeding MAX_IMPORT_FILE_BYTES', async () => {
        const tmpDir = makeTempDir()
        const upperDir = path.join(tmpDir, 'upper')
        const hugeDir = path.join(tmpDir, 'huge')
        const db = new DatabaseAdapter(':memory:')
        try {
            await db.initialize()
            fs.mkdirSync(upperDir, { recursive: true })
            fs.mkdirSync(hugeDir, { recursive: true })
            fs.writeFileSync(path.join(upperDir, 'UPPER.MD'), 'Hello from uppercase MD file.', 'utf-8')
            fs.writeFileSync(path.join(hugeDir, 'HUGE.md'), Buffer.alloc(MAX_IMPORT_FILE_BYTES + 1, 0x61))

            const tool = getIoImportTools({
                db,
                config: { allowedIoRoots: [tmpDir] },
            }).find((t) => t.name === 'import_external')
            expect(tool).toBeDefined()

            const upperRes = (await tool!.handler({
                source_dir: upperDir,
                source_format: 'obsidian',
                workspace_id: 'repo-a',
                project_number: 1,
                dry_run: true,
            })) as { success?: boolean; created?: number }
            expect(upperRes.success).toBe(true)
            expect(upperRes.created).toBe(1)

            const hugeRes = await tool!.handler({
                source_dir: hugeDir,
                source_format: 'obsidian',
                workspace_id: 'repo-a',
                project_number: 1,
                dry_run: true,
            })
            expect((hugeRes as { success?: boolean }).success).toBe(false)
            expect(JSON.stringify(hugeRes)).toContain('exceeds maximum size limit')
        } finally {
            db.close()
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('H3: searchDirectory returns [] when the root directory is a symlink', () => {
        const tmpDir = makeTempDir()
        const realDir = path.join(tmpDir, 'real')
        const linkDir = path.join(tmpDir, 'link')
        try {
            fs.mkdirSync(realDir, { recursive: true })
            fs.writeFileSync(path.join(realDir, 'sample.txt'), 'needle in haystack', 'utf-8')
            fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

            expect(searchDirectory(linkDir, 'needle', {})).toEqual([])
            expect(searchDirectory(realDir, 'needle', {}).length).toBe(1)
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })
})
