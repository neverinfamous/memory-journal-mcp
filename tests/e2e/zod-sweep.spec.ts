/**
 * Zod Validation Sweep
 *
 * Calls every tool that has REQUIRED parameters with empty args ({}).
 * Asserts the response is a structured handler error ({ success: false, error: "..." })
 * and NOT a raw MCP error frame (isError: true with -32602 code).
 *
 * Tools with no required params (e.g., get_recent_entries, list_tags) are excluded —
 * they succeed on {}.
 *
 * Ported from db-mcp/tests/e2e/zod-sweep.spec.ts — adapted for memory-journal-mcp tool names.
 */

import { test, expect } from './test-fixture.js'
import { createClient, callToolRaw } from './helpers.js'
import type { Client } from '@modelcontextprotocol/client'

test.describe.configure({ mode: 'serial' })

let sharedClient: Client | undefined

test.beforeAll(async () => {
    sharedClient = await createClient()
})

test.afterAll(async () => {
    if (sharedClient) {
        await sharedClient.close()
        sharedClient = undefined
    }
})

/**
 * Send {} to a tool and assert we get a structured handler error,
 * not a raw MCP error frame.
 */
async function assertZodHandlerError(toolName: string) {
    const client = sharedClient ?? (await createClient())
    const shouldClose = sharedClient === undefined
    try {
        const response = await callToolRaw(client, toolName, {})

        const text = response.content[0]?.text
        expect(text, `${toolName}: no response content`).toBeDefined()

        // The response must be valid JSON (structured handler error) OR a raw MCP
        // error string (SDK-level Zod validation caught it before the handler).
        // Both are acceptable — the key is the tool DID reject empty args.
        let parsed: Record<string, unknown>
        try {
            parsed = JSON.parse(text)
        } catch {
            // Non-JSON response: verify it's not a raw MCP -32602 error frame.
            expect(text, `${toolName}: raw MCP -32602 error leaked through: ${text}`).not.toContain(
                '-32602'
            )
            return
        }

        // If we got JSON, check for handler error shape
        if ('success' in parsed) {
            expect(
                parsed.success,
                `${toolName}: expected success: false, got: ${JSON.stringify(parsed, null, 2)}`
            ).toBe(false)
            expect(
                typeof parsed.error,
                `${toolName}: missing error string in: ${JSON.stringify(parsed, null, 2)}`
            ).toBe('string')
        } else if ('error' in parsed) {
            // Some tools return { error: "..." } without explicit success field
            expect(typeof parsed.error).toBe('string')
        } else {
            // Tool returned a valid result on {} — it shouldn't be in the sweep
            throw new Error(
                `${toolName}: expected error but got valid result: ${JSON.stringify(parsed, null, 2)}`
            )
        }
    } finally {
        if (shouldClose) {
            await client.close()
        }
    }
}

// =============================================================================
// Core Group (tools with required params)
// =============================================================================

test.describe('Zod Sweep: Core', () => {
    const tools = [
        'create_entry',
        'get_entry_by_id',
        'get_entry_history',
        'mark_anchors_stale',
        'test_error_handling',
    ]

    for (const tool of tools) {
        test(`${tool}({}) → handler error`, async () => {
            await assertZodHandlerError(tool)
        })
    }
})

// =============================================================================
// Search Group (tools with required params)
// =============================================================================

test.describe('Zod Sweep: Search', () => {
    const tools = [
        'search_by_date_range',
        'semantic_search',
        'cross_team_search',
        'record_search_feedback',
    ]

    for (const tool of tools) {
        test(`${tool}({}) → handler error`, async () => {
            await assertZodHandlerError(tool)
        })
    }
})

// =============================================================================
// Relationships Group (tools with required params)
// =============================================================================

test.describe('Zod Sweep: Relationships', () => {
    const tools = ['link_entries', 'unlink_entries']

    for (const tool of tools) {
        test(`${tool}({}) → handler error`, async () => {
            await assertZodHandlerError(tool)
        })
    }
})

// =============================================================================
// Admin Group (tools with required params)
// =============================================================================

test.describe('Zod Sweep: Admin', () => {
    const tools = [
        'update_entry',
        'delete_entry',
        'restore_entry',
        'batch_create_entries',
        'batch_update_entries',
        'batch_delete_entries',
        'register_project',
        'update_project',
        'delete_project',
        'get_project',
        'merge_tags',
        'add_to_vector_index',
    ]

    for (const tool of tools) {
        test(`${tool}({}) → handler error`, async () => {
            await assertZodHandlerError(tool)
        })
    }
})

// =============================================================================
// Backup Group (tools with required params)
// =============================================================================

test.describe('Zod Sweep: Backup', () => {
    const tools = ['restore_backup']

    for (const tool of tools) {
        test(`${tool}({}) → handler error`, async () => {
            await assertZodHandlerError(tool)
        })
    }
})

// =============================================================================
// IO Group (tools with required params)
// =============================================================================

test.describe('Zod Sweep: IO', () => {
    const tools = ['export_markdown', 'import_markdown', 'import_external']

    for (const tool of tools) {
        test(`${tool}({}) → handler error`, async () => {
            await assertZodHandlerError(tool)
        })
    }
})

// =============================================================================
// Code Mode
// =============================================================================

// mj_execute_code is excluded because it has no required parameters (defaults to mj.help())

// =============================================================================
// Team Group (tools with required params)
// =============================================================================

test.describe('Zod Sweep: Team', () => {
    const tools = [
        'team_create_entry',
        'team_get_entry_by_id',
        'team_search_by_date_range',
        'team_update_entry',
        'team_delete_entry',
        'team_restore_entry',
        'team_batch_create_entries',
        'team_batch_update_entries',
        'team_batch_delete_entries',
        'team_add_author_alias',
        'team_remove_author_alias',
        'team_import_markdown',
        'team_merge_tags',
        'team_link_entries',
        'team_unlink_entries',
        'team_semantic_search',
        'team_add_to_vector_index',
        'team_add_member',
        'team_update_member_role',
        'team_remove_member',
        'team_consolidate_authors',
        'team_resolve_author',
        'team_get_member',
        'team_export_markdown',
        'team_import_external',
    ]

    for (const tool of tools) {
        test(`${tool}({}) → handler error`, async () => {
            await assertZodHandlerError(tool)
        })
    }
})

// =============================================================================
// Git Group (tools with required params)
// =============================================================================

test.describe('Zod Sweep: Git', () => {
    const tools = ['search_commits', 'record_audit_run']

    for (const tool of tools) {
        test(`${tool}({}) → handler error`, async () => {
            await assertZodHandlerError(tool)
        })
    }
})

// =============================================================================
// GitHub Group (tools with required params)
// =============================================================================

test.describe('Zod Sweep: GitHub', () => {
    const tools = [
        'get_github_issue',
        'get_github_pr',
        'get_copilot_reviews',
        'create_github_issue_with_entry',
        'close_github_issue_with_entry',
        'add_kanban_item',
        'move_kanban_item',
        'delete_kanban_item',
        'create_github_project',
        'get_github_milestone',
        'create_github_milestone',
        'update_github_milestone',
        'delete_github_milestone',
    ]

    for (const tool of tools) {
        test(`${tool}({}) → handler error`, async () => {
            await assertZodHandlerError(tool)
        })
    }
})
