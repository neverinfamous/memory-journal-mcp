import { describe, it, expect } from 'vitest'
import { applyArgInterceptions } from '../../src/codemode/param-normalizer.js'
import { isRecord } from '../../src/utils/type-guards.js'
import { CreateEntrySchema } from '../../src/handlers/tools/core/schemas.js'
import { TeamUpdateEntrySchema } from '../../src/handlers/tools/team/schemas.js'

function getFirstInterceptedRecord(methodName: string, payload: Record<string, unknown>): Record<string, unknown> {
    const result = applyArgInterceptions(methodName, [payload])
    expect('args' in result).toBe(true)
    if (!('args' in result)) throw new Error('Expected args from applyArgInterceptions')
    const first = result.args[0]
    expect(isRecord(first)).toBe(true)
    if (!isRecord(first)) throw new Error('Expected record payload')
    return first
}

describe('worker-api-proxy session summary auto-healing', () => {
    it('should normalize mangled headers for mj.core.createEntry', () => {
        const payload = {
            project_number: 5,
            tags: ['session-summary'],
            content: `
## Accomplishments
- Fixed some bugs

## Blockers
- None

## Next steps
- More tests
`
        }

        const result = applyArgInterceptions('createEntry', [payload]) as { args: unknown[] }
        const modifiedPayload = result.args[0] as Record<string, unknown>
        const content = modifiedPayload['content'] as string

        expect(content).toContain('## Accomplished\n- Fixed some bugs')
        expect(content).toContain('## Unfinished / Blocked\n- None')
        expect(content).toContain('## Context for Next Session\n- More tests')
        expect(content).toContain('## Commits\n- None') // appended
    })

    it('should inject missing headers when missing entirely for mj.team.createEntry', () => {
        const payload = {
            project_number: 5,
            entry_type: 'retrospective', // retrospective triggers the session summary check
            content: `This is a generic text blob.`
        }

        const result = applyArgInterceptions('teamCreateEntry', [payload]) as { args: unknown[] }
        const modifiedPayload = result.args[0] as Record<string, unknown>
        const content = modifiedPayload['content'] as string

        expect(content).toContain('This is a generic text blob.')
        expect(content).toContain('## Accomplished')
        expect(content).toContain('## Unfinished / Blocked')
        expect(content).toContain('## Context for Next Session')
        expect(content).toContain('## Commits')
    })

    it('should correctly heal teamUpdateEntry payloads', () => {
        const payload = {
            entry_id: 123,
            tags: ['session-summary'],
            content: `
## Done
- Update item

## Unfinished/Blocked
- None
`
        }

        const result = applyArgInterceptions('teamUpdateEntry', [payload]) as { args: unknown[] }
        const modifiedPayload = result.args[0] as Record<string, unknown>
        const content = modifiedPayload['content'] as string

        expect(content).toContain('## Accomplished\n- Update item')
        expect(content).toContain('## Unfinished / Blocked\n- None')
        expect(content).toContain('## Context for Next Session\n- \n')
        expect(content).toContain('## Commits\n- None')
    })

    it('should not synthesize headers over empty content so min(1) validation fails closed', () => {
        const modifiedEmpty = getFirstInterceptedRecord('createEntry', {
            workspace_id: 'test-ws',
            tags: ['session-summary'],
            content: '',
        })
        expect(modifiedEmpty['content']).toBe('')
        expect(CreateEntrySchema.safeParse(modifiedEmpty).success).toBe(false)

        const modifiedWhitespace = getFirstInterceptedRecord('teamCreateEntry', {
            workspace_id: 'test-ws',
            tags: ['session-summary'],
            content: '   ',
        })
        expect(modifiedWhitespace['content']).toBe('   ')
    })

    it('should preserve partial-update rejection on teamUpdateEntry when tags are passed without Accomplished heading', () => {
        const modifiedPartial = getFirstInterceptedRecord('teamUpdateEntry', {
            entry_id: 123,
            tags: ['session-summary'],
            content: '## Context for Next Session\n- Only next step',
        })
        expect(modifiedPartial['content']).toBe('## Context for Next Session\n- Only next step')
        expect(TeamUpdateEntrySchema.safeParse(modifiedPartial).success).toBe(false)
    })

    it('should normalize irregular slash spacing in Unfinished / Blocked headers', () => {
        const modified = getFirstInterceptedRecord('createEntry', {
            workspace_id: 'test-ws',
            tags: ['session-summary'],
            content: '## Done\n- Item\n\n## Unfinished/ Blocked\n- None',
        })
        expect(modified['content']).toContain('## Unfinished / Blocked\n- None')
    })
})
