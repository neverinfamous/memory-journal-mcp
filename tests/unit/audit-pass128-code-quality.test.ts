/**
 * Pass 128 Adversarial Code-Quality Regression Tests
 *
 * Covers the 4 Moderate findings from Pass 128:
 * - A-M1: token-estimator `injectIntoExistingMeta` with nested `_meta` objects.
 * - B-M1: call-interceptor `findMatchingPromptDefinition` camelCase & `briefing` normalization.
 * - C-M1: sql-recovery `recoverSpecialTableSelect` rejecting aggregate SQL (`COUNT`/`MAX`).
 * - C-M2: json-entry-structured `copyOptionalEntryFields` / `hasEntryUpdateMetadata` preserving `project_number: null`.
 */

import { describe, it, expect } from 'vitest'
import {
    estimatePayloadTokens,
    injectTokenEstimate,
    getSerializedPayloadJson,
} from '../../src/observability/token-estimator.js'
import {
    findMatchingPromptDefinition,
    resolvePromptOrResourceAccessTargets,
} from '../../src/server/mcp-server/tool-registration/call-interceptor-helpers.js'
import type { PromptDefinition } from '../../src/server/registration.js'
import { extractAndRecoverSqlCode } from '../../src/handlers/tools/codemode/sql-recovery.js'
import {
    recoverStructuredJsonCode,
    recoverStructuredRecord,
} from '../../src/handlers/tools/codemode/json-entry-structured.js'
import { isRecord } from '../../src/utils/type-guards.js'

describe('Pass 128 Code-Quality Regressions', () => {
    it('A-M1: injectTokenEstimate updates top-level _meta rather than nested _meta in cached JSON', () => {
        const payload = {
            _meta: { source: 'top' },
            nested: { _meta: { inner: 1 } },
        }
        estimatePayloadTokens(payload)
        const enriched = injectTokenEstimate(payload)

        expect(isRecord(enriched)).toBe(true)
        if (!isRecord(enriched) || !isRecord(enriched['_meta']) || !isRecord(enriched['nested'])) return
        const topEstimate = enriched['_meta']['tokenEstimate']
        expect(typeof topEstimate).toBe('number')

        const parsed: unknown = JSON.parse(getSerializedPayloadJson(enriched))
        expect(isRecord(parsed)).toBe(true)
        if (!isRecord(parsed) || !isRecord(parsed['_meta']) || !isRecord(parsed['nested'])) return
        expect(parsed['_meta']['tokenEstimate']).toBe(topEstimate)
        expect(parsed['_meta']['source']).toBe('top')
        const nestedMeta = parsed['nested']['_meta']
        expect(isRecord(nestedMeta)).toBe(true)
        if (!isRecord(nestedMeta)) return
        expect(nestedMeta['tokenEstimate']).toBeUndefined()
    })

    it('B-M1: findMatchingPromptDefinition normalizes camelCase, mj- prefixes, and briefing alias', () => {
        const prompts: PromptDefinition[] = [
            { name: 'load-briefing', description: 'Load briefing' },
            { name: 'session-summary', description: 'Session summary' },
            {
                name: 'team-session-summary',
                description: 'Team session summary',
                capabilities: { requiresTeamScope: true },
            },
        ]

        expect(findMatchingPromptDefinition('loadBriefing', prompts)?.name).toBe('load-briefing')
        expect(findMatchingPromptDefinition('briefing', prompts)?.name).toBe('load-briefing')
        expect(findMatchingPromptDefinition('sessionSummary', prompts)?.name).toBe('session-summary')
        expect(findMatchingPromptDefinition('mj-session-summary', prompts)?.name).toBe('session-summary')
        expect(findMatchingPromptDefinition('teamSessionSummary', prompts)?.name).toBe('team-session-summary')

        const getPromptTarget = resolvePromptOrResourceAccessTargets(
            'get_prompt',
            { name: 'briefing' },
            undefined,
            prompts
        )
        expect(getPromptTarget).toEqual([
            { targetName: 'load-briefing', targetType: 'prompt' },
        ])
    })

    it('C-M1: extractAndRecoverSqlCode rejects aggregate queries against special tables', () => {
        expect(extractAndRecoverSqlCode('SELECT COUNT(*) FROM tags')).toBeNull()
        expect(extractAndRecoverSqlCode('SELECT COUNT(*) FROM projects')).toBeNull()
        expect(extractAndRecoverSqlCode('SELECT MAX(id) FROM relationships')).toBeNull()
        expect(extractAndRecoverSqlCode('SELECT COUNT(*) FROM team_members')).toBeNull()
        expect(extractAndRecoverSqlCode('SELECT SUM(id) FROM audit_log')).toBeNull()

        expect(extractAndRecoverSqlCode('SELECT * FROM tags')).toBe('return await mj.core.listTags({});')
    })

    it('C-M2: recoverStructuredJsonCode/Record preserves project_number: null on updates', () => {
        const explicitUpdate = recoverStructuredJsonCode(
            JSON.stringify({
                op: 'update_entry',
                entry_id: 42,
                project_number: null,
                content: 'Updated',
            })
        )
        expect(explicitUpdate).not.toBeNull()
        expect(explicitUpdate).toContain('"project_number":null')

        const wrappedUpdate = recoverStructuredRecord({
            project_number: 5,
            payload: {
                op: 'update_entry',
                entry_id: 42,
                project_number: null,
                content: 'Updated',
            },
        })
        expect(wrappedUpdate).not.toBeNull()
        expect(wrappedUpdate).toContain('"project_number":null')
        expect(wrappedUpdate).not.toContain('"project_number":5')

        const clearOnlyWithOp = recoverStructuredJsonCode(
            JSON.stringify({ op: 'update_entry', entry_id: 42, project_number: null })
        )
        expect(clearOnlyWithOp).toBe(
            'return await mj.admin.updateEntry({"project_number":null,"entry_id":42});'
        )

        const clearOnlyWithoutOp = recoverStructuredJsonCode(
            JSON.stringify({ entry_id: 42, project_number: null })
        )
        expect(clearOnlyWithoutOp).toBe(
            'return await mj.admin.updateEntry({"project_number":null,"entry_id":42});'
        )

        const nonNullReadById = recoverStructuredJsonCode(
            JSON.stringify({ entry_id: 42, project_number: 5 })
        )
        expect(nonNullReadById).toBe(
            'return await mj.core.getEntryById({"entry_id":42,"project_number":5});'
        )
    })
})
