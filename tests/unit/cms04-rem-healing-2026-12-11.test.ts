/**
 * CMS-04 REM Supervisor Self-Healing Regression Tests (2026-12-11)
 *
 * Covers telemetry-mined Layer 2 Prevent/Mitigate normalizations:
 * 1. visualize_relationships / team_visualize_relationships: format: 'json' -> 'edges'
 * 2. search_by_date_range / team_search_by_date_range: 'offset' -> AUTONOMOUS HEALING cursor guidance
 */

import { describe, it, expect } from 'vitest'
import { applyEntryAndSearchInterceptions } from '../../src/codemode/normalizers/entry-and-search-interceptions.js'

describe('CMS-04 REM Healing (2026-12-11): visualize_relationships format & date-range offset', () => {
    it.each([
        'visualize_relationships',
        'visualizeRelationships',
        'team_visualize_relationships',
        'teamVisualizeRelationships',
    ])('normalizes format: "json" to "edges" on %s without mutating caller input', (methodName) => {
        const input = { entry_id: 101, depth: 2, workspace_id: 'test-ws', format: 'JSON' }
        const res = applyEntryAndSearchInterceptions(methodName, [input])
        expect('args' in res).toBe(true)
        if ('args' in res) {
            const normalized = res.args[0] as Record<string, unknown>
            expect(normalized['format']).toBe('edges')
            expect(input.format).toBe('JSON')
        }
    })

    it('preserves valid visualize_relationships formats unchanged', () => {
        for (const fmt of ['mermaid', 'edges', 'both']) {
            const input = { entry_id: 101, format: fmt }
            const res = applyEntryAndSearchInterceptions('visualizeRelationships', [input])
            expect('args' in res).toBe(true)
            if ('args' in res) {
                expect((res.args[0] as Record<string, unknown>)['format']).toBe(fmt)
            }
        }
    })

    it.each([
        'search_by_date_range',
        'searchByDateRange',
        'team_search_by_date_range',
        'teamSearchByDateRange',
    ])('returns AUTONOMOUS HEALING cursor guidance when offset is passed to %s', (methodName) => {
        const res = applyEntryAndSearchInterceptions(methodName, [
            {
                start_date: '2026-12-01',
                end_date: '2026-12-10',
                limit: 100,
                offset: 100,
                workspace_id: 'test-ws',
            },
        ])
        expect('error' in res).toBe(true)
        if ('error' in res) {
            expect(String(res.error['error'])).toContain('🛠️ AUTONOMOUS HEALING:')
            expect(String(res.error['error'])).toContain('cursor')
            expect(String(res.error['suggestion'])).toContain('next_cursor')
        }
    })
})
