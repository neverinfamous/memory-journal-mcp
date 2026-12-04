/**
 * Tool Output Schemas Invariant Test
 *
 * Structural enforcement: verifies every tool has an outputSchema,
 * error responses pass outputSchema validation, and ErrorFieldsMixin
 * is properly wired.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { getTools } from '../../src/handlers/tools/index.js'
import { DatabaseAdapterFactory } from '../../src/database/adapter-factory.js'
import { ErrorFieldsMixin } from '../../src/handlers/tools/error-fields-mixin.js'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import type { z } from 'zod'

/**
 * Tools that intentionally omit outputSchema.
 * mj_execute_code: bare {} JSON Schema crashes clients that process structuredContent.
 */
const OUTPUT_SCHEMA_EXCLUSIONS = new Set(['mj_execute_code'])

describe('Tool Output Schemas Invariant', () => {
    let tmpDir: string
    let tools: ReturnType<typeof getTools>

    beforeAll(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mj-invariant-'))
        const dbPath = path.join(tmpDir, 'test-schemas.db')
        const db = await DatabaseAdapterFactory.create(dbPath)
        await db.initialize()
        tools = getTools(db, null)
        db.close()
    })

    afterAll(() => {
        if (tmpDir !== undefined) {
            fs.rmSync(tmpDir, { recursive: true, force: true })
        }
    })

    it('should load all tools', () => {
        expect(tools.length).toBeGreaterThan(0)
    })

    it('every tool (except known exclusions) must have an outputSchema', () => {
        const missing = tools.filter(
            (t) => t.outputSchema === undefined && !OUTPUT_SCHEMA_EXCLUSIONS.has(t.name)
        )
        expect(
            missing.length,
            `Tools missing outputSchema: ${missing.map((t) => t.name).join(', ')}`
        ).toBe(0)
    })

    it('error response must pass outputSchema (tools with only ErrorFieldsMixin required fields)', () => {
        const errorResponse = {
            success: false,
            error: 'Test error',
            code: 'INTERNAL_ERROR',
            category: 'internal',
            recoverable: false,
        }

        // Track tools that fail and WHY — differentiate between mixin issues
        // (real bugs) and tools with extra required fields (acceptable).
        const mixinFailures: string[] = []

        for (const tool of tools) {
            if (!tool.outputSchema || OUTPUT_SCHEMA_EXCLUSIONS.has(tool.name)) continue
            const schema = tool.outputSchema as z.ZodType
            const result = schema.safeParse(errorResponse)
            if (!result.success) {
                // Check if every issue path is OUTSIDE ErrorFieldsMixin shape
                const mixinKeys = new Set([
                    'success',
                    'error',
                    'code',
                    'category',
                    'recoverable',
                    'suggestion',
                ])
                const hasMixinFailure = result.error.issues.some(
                    (issue) => issue.path.length === 1 && mixinKeys.has(String(issue.path[0]))
                )
                if (hasMixinFailure) {
                    mixinFailures.push(tool.name)
                }
                // else: tool has extra required fields beyond ErrorFieldsMixin — acceptable
            }
        }

        expect(
            mixinFailures.length,
            `ErrorFieldsMixin fields rejected by outputSchema: ${mixinFailures.join(', ')}`
        ).toBe(0)
    })

    it('ErrorFieldsMixin fields must be present in every outputSchema', () => {
        const mixinKeys = Object.keys(ErrorFieldsMixin.shape)

        for (const tool of tools) {
            if (!tool.outputSchema) continue
            const schema = tool.outputSchema as z.ZodObject<Record<string, z.ZodType>>
            if (typeof schema.shape !== 'object') continue

            for (const key of mixinKeys) {
                expect(
                    key in schema.shape,
                    `Tool "${tool.name}" outputSchema missing ErrorFieldsMixin field: ${key}`
                ).toBe(true)
            }
        }
    })

    it('get_kanban_board outputSchema must accept REDACTED ProjectV2Item entries', () => {
        const kanbanTool = tools.find((t) => t.name === 'get_kanban_board')
        expect(kanbanTool?.outputSchema).toBeDefined()
        const schema = kanbanTool?.outputSchema
        if (schema === undefined || !('safeParse' in schema) || typeof schema.safeParse !== 'function') {
            throw new Error('get_kanban_board outputSchema is missing safeParse')
        }
        const parsed = schema.safeParse({
            projectId: 'PVT_1',
            projectNumber: 5,
            projectTitle: 'Test',
            statusFieldId: 'PVTSSF_1',
            statusOptions: [{ id: 'opt1', name: 'Todo' }],
            columns: [
                {
                    status: 'No Status',
                    statusOptionId: '',
                    itemCount: 1,
                    items: [
                        {
                            id: 'PVTI_1',
                            title: 'Redacted Item',
                            url: '',
                            type: 'REDACTED',
                            status: 'No Status',
                            labels: [],
                            assignees: [],
                            createdAt: '2026-01-01T00:00:00Z',
                            updatedAt: '2026-01-01T00:00:00Z',
                        },
                    ],
                },
            ],
            totalItems: 1,
            truncated: false,
        })
        expect(parsed.success).toBe(true)
    })

    it('create_github_project outputSchema accepts success and partial-warning responses', () => {
        const createProjectTool = tools.find((t) => t.name === 'create_github_project')
        expect(createProjectTool?.outputSchema).toBeDefined()
        const schema = createProjectTool?.outputSchema
        if (schema === undefined || !('safeParse' in schema) || typeof schema.safeParse !== 'function') {
            throw new Error('create_github_project outputSchema is missing safeParse')
        }
        const parsed = schema.safeParse({
            success: true,
            projectId: 'PVT_1',
            projectNumber: 12,
            title: 'Q3 Roadmap',
            url: 'https://github.com/users/neverinfamous/projects/12',
            shortDescription: null,
            public: false,
            owner: 'neverinfamous',
            repo: 'memory-journal-mcp',
            linkedToRepo: false,
            copiedFromProjectNumber: 5,
            statusFieldId: 'PVTSSF_1',
            statusOptions: [{ id: 'opt1', name: 'Todo', color: 'GREEN' }],
            warning: 'Created project but failed to link repository',
            message: 'Created GitHub Project #12 (Q3 Roadmap)',
            nextStep: 'To register this project in Memory Journal, call register_project or update_project with project_number: 12.',
        })
        expect(parsed.success).toBe(true)
    })
})
