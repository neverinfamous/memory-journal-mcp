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

    test('get_cross_project_insights returns insights and enforces date/min_entries bounds', async () => {
        const payload = await callToolAndParse(client, 'get_cross_project_insights', {})
        expectSuccess(payload)
        expect(typeof payload.project_count).toBe('number')
        expect(typeof payload.total_entries).toBe('number')
        expect(Array.isArray(payload.projects)).toBe(true)
        expect(Array.isArray(payload.inactive_projects)).toBe(true)
        expect(typeof payload.inactiveThresholdDays).toBe('number')
        expect(Array.isArray(payload.time_distribution)).toBe(true)

        const future = await callToolAndParse(client, 'get_cross_project_insights', {
            start_date: '2099-01-01',
            end_date: '2099-12-31',
        })
        expectSuccess(future)
        expect(future.project_count).toBe(0)
        expect(future.total_entries).toBe(0)
        expect(future.projects).toEqual([])
        expect(future.time_distribution).toEqual([])

        const highThreshold = await callToolAndParse(client, 'get_cross_project_insights', {
            min_entries: 9999,
        })
        expectSuccess(highThreshold)
        expect(highThreshold.project_count).toBe(0)
        expect(highThreshold.projects).toEqual([])
    })
})
