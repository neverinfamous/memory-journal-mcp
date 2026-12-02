/**
 * Payload Contract Tests: Analytics
 *
 * Validates response shapes for 2 analytics tools:
 * get_statistics, get_cross_project_insights.
 */

import { test, expect } from './test-fixture.js'
import type { Client } from '@modelcontextprotocol/client'
import { createClient, callToolAndParse, expectSuccess } from './helpers.js'

test.describe.configure({ mode: 'serial' })

test.describe('Payload Contracts: Analytics', () => {
    let client: Client

    test.beforeAll(async () => {
        client = await createClient()
    })

    test.afterAll(async () => {
        await client.close()
    })

    test('get_statistics returns stats object', async () => {
        const payload = await callToolAndParse(client, 'get_statistics', {})
        expectSuccess(payload)
        expect(typeof payload.groupBy).toBe('string')
        expect(typeof payload.totalEntries).toBe('number')
        expect(typeof payload.entriesByType).toBe('object')
        expect(Array.isArray(payload.entriesByPeriod)).toBe(true)
        expect(Array.isArray(payload.decisionDensity)).toBe(true)
        expect(typeof payload.relationshipComplexity).toBe('object')
        expect(typeof payload.activityTrend).toBe('object')
        expect(typeof payload.causalMetrics).toBe('object')
        expect(typeof payload.relationshipBreakdown).toBe('object')
    })

    test('get_statistics supports timeframe healing, project_breakdown, and empty date filters', async () => {
        const daily = await callToolAndParse(client, 'get_statistics', { timeframe: 'daily' })
        expectSuccess(daily)
        expect(daily.groupBy).toBe('day')

        const breakdown = await callToolAndParse(client, 'get_statistics', {
            project_breakdown: true,
        })
        expectSuccess(breakdown)
        expect(Array.isArray(breakdown.projectBreakdown)).toBe(true)

        const future = await callToolAndParse(client, 'get_statistics', {
            start_date: '2099-01-01',
            end_date: '2099-12-31',
        })
        expectSuccess(future)
        expect(future.totalEntries).toBe(0)
        expect(future.dateRange).toEqual({
            startDate: '2099-01-01',
            endDate: '2099-12-31',
        })
    })

    test('get_cross_project_insights returns insights', async () => {
        const payload = await callToolAndParse(client, 'get_cross_project_insights', {})
        expectSuccess(payload)
        expect(typeof payload).toBe('object')
    })
})
