import { describe, expect, it } from 'vitest'
import type { Response } from 'express'
import { LegacySSEServerTransport } from '../../src/transports/http/server/legacy-sse.js'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { getSerializedPayloadJson } from '../../src/observability/token-estimator.js'
import { scrubBoundedLogString } from '../../src/utils/sanitize-value-helpers.js'
import { sanitizeErrorForLogging } from '../../src/utils/security-utils.js'
import { HIGH_PRIORITY, ASSISTANT_FOCUSED } from '../../src/utils/resource-annotations.js'
import { healRelationshipFields } from '../../src/handlers/tools/schemas/hallucination-healer-fields.js'
import { relativeAge } from '../../src/handlers/resources/core/briefing/user-message-sections.js'
import { parseFrontmatter } from '../../src/markdown/frontmatter.js'
import { convertNotion } from '../../src/markdown/converters/notion.js'
import { normalizeBatchItemWorkspaceFields } from '../../src/handlers/tools/codemode/dispatch-batch-scope-helpers.js'

describe('code-quality audit fresh regressions', () => {
    it('LegacySSEServerTransport.close() catches synchronous res.end() throws', async () => {
        const transport = new LegacySSEServerTransport('/messages', 'sess-1', 0)
        const fakeRes = {
            writableEnded: false,
            destroyed: false,
            write: () => true,
            end: () => {
                throw new Error('socket destroyed')
            },
            on: () => fakeRes,
            off: () => fakeRes,
        } as unknown as Response
        let closed = false
        transport.onclose = () => {
            closed = true
        }
        Reflect.set(transport, 'res', fakeRes)
        await expect(transport.close()).resolves.toBeUndefined()
        expect(closed).toBe(true)
    })

    it('applyArgInterceptions preserves 2-arg updateEntry conflict and #42 stripping', () => {
        const conflict = applyArgInterceptions('updateEntry', ['42', { entry_id: 99, content: 'x' }])
        expect(conflict).toHaveProperty('error')

        const hash = applyArgInterceptions('updateEntry', ['#42', { content: 'ok' }])
        expect('args' in hash).toBe(true)
        if ('args' in hash) {
            expect(hash.args).toEqual([{ content: 'ok', entry_id: 42 }])
        }
    })

    it('getSerializedPayloadJson falls back instead of throwing on unserializable payload', () => {
        const bad = {
            get boom(): string {
                throw new Error('getter boom')
            },
        }
        expect(getSerializedPayloadJson(bad)).toBe(
            JSON.stringify({ _serializationError: 'unserializable payload' })
        )
    })

    it('scrubBoundedLogString redacts secrets straddling the truncation boundary', () => {
        const prefix = 'x'.repeat(90)
        const secret = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz123456'
        const scrubbed = scrubBoundedLogString(`${prefix}${secret}`, sanitizeErrorForLogging, 100)
        expect(scrubbed).not.toContain('ghp_123456')
    })

    it('resource annotation presets are deeply frozen', () => {
        expect(Object.isFrozen(HIGH_PRIORITY)).toBe(true)
        expect(Object.isFrozen(HIGH_PRIORITY.audience)).toBe(true)
        expect(Object.isFrozen(ASSISTANT_FOCUSED)).toBe(true)
        expect(Object.isFrozen(ASSISTANT_FOCUSED.audience)).toBe(true)
    })

    it('healRelationshipFields does not overwrite non-array relationships', () => {
        const payload: Record<string, unknown> = {
            content: 'test',
            relationships: { targetId: 10 },
            evolves_from: 42,
        }
        expect(healRelationshipFields(payload)).toBe(false)
        expect(payload['relationships']).toEqual({ targetId: 10 })
        expect(payload['evolves_from']).toBe(42)
    })

    it('normalizeBatchItemWorkspaceFields preserves tainted blank/overlong workspace_id for Zod rejection', () => {
        const tainted: Record<string, unknown> = { workspace_id: '\n'.repeat(300) }
        normalizeBatchItemWorkspaceFields(tainted)
        expect(tainted['workspace_id']).toBe('\n'.repeat(300))

        const blank: Record<string, unknown> = { workspace_id: '   ' }
        normalizeBatchItemWorkspaceFields(blank)
        expect('workspace_id' in blank).toBe(false)
    })

    it('relativeAge parses bare SQLite UTC timestamps consistently', () => {
        const fiveMinutesAgoUtc = new Date(Date.now() - 5 * 60_000)
            .toISOString()
            .replace('T', ' ')
            .slice(0, 19)
        const age = relativeAge(fiveMinutesAgoUtc)
        expect(age).not.toBeNull()
        expect(age).toMatch(/^\d+m ago$/)
    })

    it('parseFrontmatter handles CR-only line endings', () => {
        const raw = '---\r{"entry_type":"project_decision"}\r---\rHello world'
        const parsed = parseFrontmatter(raw)
        expect(parsed.metadata.entry_type).toBe('project_decision')
        expect(parsed.body).toBe('Hello world')
    })

    it('convertNotion converts image syntax before .md link syntax', () => {
        const res = convertNotion('![diagram](arch.md)', '/tmp/note.md')
        expect(res.body).toContain('> _Image: diagram_')
    })
})
