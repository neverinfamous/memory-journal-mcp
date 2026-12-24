import { describe, expect, it } from 'vitest'
import { extractAuditScopeFromPromptArgs } from '../../src/audit/audit-query-helpers.js'
import { notInTagCteSql } from '../../src/database/sqlite-adapter/graph-pivots-signals.js'
import { DEFAULT_BRIEFING_CONFIG } from '../../src/handlers/resources/briefing-config.js'
import { stripMarkdownLinksOutsideBackticks } from '../../src/handlers/resources/core/briefing/preview-markdown-helpers.js'
import { mapResourceReadError } from '../../src/server/resource-query-registration.js'
import { ValidationError } from '../../src/types/errors.js'
import { deriveEffectiveConfig } from '../../src/utils/config-manager-deriver.js'
import { createInitialConfigState } from '../../src/utils/config-manager-layers.js'
import { reduceFileReload } from '../../src/utils/config-manager-reducer.js'
import { ConfigManager } from '../../src/utils/config-manager.js'
import { parseToolFilter } from '../../src/filtering/tool-filter.js'

describe('Session briefing fresh audit regressions', () => {
    it('blocks codemodeInternalFullAccess false -> true escalation on reload (H2)', () => {
        const state = createInitialConfigState(
            {
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                codemodeInternalFullAccess: false,
            },
            { codemodeInternalFullAccess: false }
        )
        const res = reduceFileReload(state, { codemodeInternalFullAccess: true }, [])
        expect(res.nextState.disk.codemodeInternalFullAccess).toBe(false)
        expect(res.warnings.some((w) => w.message.includes('escalation'))).toBe(true)
        expect(deriveEffectiveConfig(res.nextState).dynamicConfig.codemodeInternalFullAccess).toBe(false)
    })

    it('clears stale toolFilterConfigOverride when disk toolFilter is deleted (H3)', () => {
        const state = createInitialConfigState(
            {
                briefingConfig: { ...DEFAULT_BRIEFING_CONFIG },
                toolFilterConfig: parseToolFilter('-admin'),
            },
            { toolFilter: '-admin' }
        )
        const res = reduceFileReload(state, {}, [])
        const derived = deriveEffectiveConfig(res.nextState)
        expect(derived.dynamicConfig.toolFilterConfig).toBeNull()
    })

    it('validates pairStoredScope against active registry when projectRegistry is omitted (M2)', () => {
        const cm = new ConfigManager({
            briefingConfig: {
                ...DEFAULT_BRIEFING_CONFIG,
                projectRegistry: { alpha: { path: 'C:\\repo\\alpha', project_number: 1 } },
            },
        })
        expect(() => {
            cm.updateConfig({
                briefingConfig: {
                    ...DEFAULT_BRIEFING_CONFIG,
                    defaultWorkspaceId: 'alpha',
                    defaultProjectNumber: 99,
                },
            })
        }).toThrow(/project_number|mismatch|conflict|alpha/i)
    })

    it('keeps stripMarkdownLinksOutsideBackticks linear on repeated unclosed links (M5)', () => {
        const payload = '[a]('.repeat(4000)
        const start = performance.now()
        const out = stripMarkdownLinksOutsideBackticks(payload)
        expect(out).toBe(payload)
        expect(performance.now() - start).toBeLessThan(1000)
    })

    it('rejects decoy project_number on unregistered and wildcard optimize-journal project (M6)', () => {
        const reqCtx = {
            ephemeralSessionProject: { workspaceId: 'tenant-a', projectNumber: 5 },
        } as never
        const unreg = extractAuditScopeFromPromptArgs(
            'optimize-journal',
            { project: 'unregistered-ws', project_number: 19 },
            reqCtx
        )
        expect(unreg).toEqual({})

        const wildcard = extractAuditScopeFromPromptArgs(
            'optimize-journal',
            { project: '*', project_number: 19 },
            reqCtx
        )
        expect(wildcard).toEqual({})
    })

    it('scrubs host paths in mapResourceReadError mapped branches (M7)', () => {
        expect(() => {
            mapResourceReadError(new ValidationError('Invalid path C:\\Users\\alice\\app\\secret.db'))
        }).toThrow(/<sanitized_path>/)
        expect(() => {
            mapResourceReadError(new ValidationError('Invalid path /home/alice/repo/config.json'))
        }).toThrow(/<sanitized_path>/)
    })

    it('enforces closed allowlist on notInTagCteSql (L3)', () => {
        expect(notInTagCteSql('m', 'noise_tags')).toContain('FROM noise_tags ct')
        expect(() => {
            notInTagCteSql('m; DROP TABLE x' as never, 'noise_tags')
        }).toThrow(/Disallowed tag CTE identifier/)
    })
})
