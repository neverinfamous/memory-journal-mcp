/**
 * Payload Contract Tests: Admin
 *
 * Validates response shapes for admin tools:
 * update_entry, delete_entry, restore_entry, merge_tags, rebuild_vector_index,
 * add_to_vector_index, update_configuration, get_consolidation_plan.
 */

import { test, expect } from './test-fixture.js'
import type { Client } from '@modelcontextprotocol/client'
import { createClient, callToolAndParse, expectSuccess } from './helpers.js'

test.describe.configure({ mode: 'serial' })

test.describe('Payload Contracts: Admin', () => {
    let client: Client
    let entryId: number

    test.beforeAll(async () => {
        client = await createClient()
        // Create an entry for admin operations
        const e = await callToolAndParse(client, 'create_entry', { workspace_id: 'default', 
            project_number: 1,
            content: 'Admin test entry',
            entry_type: 'test_entry',
            tags: ['admin-test', 'merge-source'],
        })
        entryId = (e.entry as Record<string, unknown>).id as number
    })

    test.afterAll(async () => {
        await client.close()
    })

    test('update_entry returns { success, entry }', async () => {
        const payload = await callToolAndParse(client, 'update_entry', {
            project_number: 1,
            entry_id: entryId,
            content: 'Updated admin test entry',
        })
        expectSuccess(payload)
        expect(payload.success).toBe(true)
        expect(payload.entry).toBeDefined()
    })

    test('add_to_vector_index returns { success, entryId }', async () => {
        const payload = await callToolAndParse(client, 'add_to_vector_index', {
            entry_id: entryId,
        })
        // Vector search may not be available in test environments
        expect(typeof payload.success).toBe('boolean')
        expect(payload.entryId).toBe(entryId)
    })

    test('merge_tags returns merge result', async () => {
        const payload = await callToolAndParse(client, 'merge_tags', {
            source_tag: 'merge-source',
            target_tag: 'admin-test',
        })
        expectSuccess(payload)
        expect(typeof payload).toBe('object')
    })

    test('rebuild_vector_index returns { success, entriesIndexed }', async () => {
        test.setTimeout(90000)
        const payload = await callToolAndParse(client, 'rebuild_vector_index', {})
        // Embedding model may not be available in test environments
        expect(typeof payload.success).toBe('boolean')
        expect(typeof payload.entriesIndexed).toBe('number')
    })

    test('delete_entry returns { success, entryId }', async () => {
        const payload = await callToolAndParse(client, 'delete_entry', {
            entry_id: entryId,
            expected_version: 2 })
        expectSuccess(payload)
        expect(payload.success).toBeDefined()
        expect(payload.entryId).toBe(entryId)
    })

    test('restore_entry returns { success, entryId }', async () => {
        const payload = await callToolAndParse(client, 'restore_entry', {
            entry_id: entryId,
        })
        expectSuccess(payload)
        expect(payload.success).toBeDefined()
        expect(payload.entryId).toBe(entryId)
    })

    test('update_configuration returns { success, updated }', async () => {
        const payload = await callToolAndParse(client, 'update_configuration', {
            briefing_entries: 5,
        })
        expectSuccess(payload)
        expect(payload.success).toBe(true)
        expect(Array.isArray(payload.updated)).toBe(true)
        expect(payload.updated).toContain('briefing_entries')
    })

    test('update_configuration gracefully strips hallucinatory meta keys like target', async () => {
        const payload = await callToolAndParse(client, 'update_configuration', {
            target: 'test',
            briefing_entries: 5,
        })
        expectSuccess(payload)
        expect(payload.success).toBe(true)
        expect(Array.isArray(payload.updated)).toBe(true)
        expect(payload.updated).toContain('briefing_entries')
    })

    test('get_consolidation_plan returns structured plan and rejects blank workspace_id', async () => {
        const payload = await callToolAndParse(client, 'get_consolidation_plan', {
            workspace_id: 'default',
            sample_limit: 5,
        })
        expectSuccess(payload)
        expect(payload.success).toBe(true)
        expect(payload.compactionBacklog).toBeDefined()
        expect(payload.recentOrphans).toBeDefined()
        expect(payload.synonymTagGroups).toBeDefined()
        expect(payload.auditLedgerHealth).toBeDefined()

        const invalid = await callToolAndParse(client, 'get_consolidation_plan', {
            workspace_id: '   ',
        })
        expect(invalid.success).toBe(false)
        expect(typeof invalid.error).toBe('string')
    })
})
