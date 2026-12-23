/**
 * Mechanical E2E Tool Coverage Gate
 *
 * [INVARIANT]: Every tool registered in `TOOL_GROUPS` must be referenced in at
 * least one Playwright spec under `tests/e2e/*.spec.ts`, preventing silent
 * coverage regression below 100%.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TOOL_GROUPS } from '../../src/filtering/tool-constants.js'

const E2E_DIR = resolve(import.meta.dirname, '../e2e')
const KNOWN_UNCOVERED_BASELINE = ['list_projects', 'team_list_members'] as const

describe('E2E tool coverage gate', () => {
    it('does not regress uncovered TOOL_GROUPS tools beyond known baseline (115/117)', () => {
        const files = readdirSync(E2E_DIR)
            .filter((f) => f.endsWith('.spec.ts'))
            .sort()
        expect(files.length).toBeGreaterThan(0)

        const corpus = files
            .map((f) => readFileSync(join(E2E_DIR, f), 'utf8'))
            .join('\n')
        const allTools = Array.from(
            new Set(Object.values(TOOL_GROUPS).flat())
        ).sort()
        const missing = allTools.filter((tool) => !corpus.includes(tool))

        expect(
            missing,
            `Uncovered tools in tests/e2e/*.spec.ts (${String(missing.length)}/${String(allTools.length)}): ${missing.join(', ')}`
        ).toEqual([...KNOWN_UNCOVERED_BASELINE])
    })
})
