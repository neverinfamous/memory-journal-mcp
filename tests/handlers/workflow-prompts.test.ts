import { describe, it, expect, vi } from 'vitest'
import { getWorkflowPromptDefinitions } from '../../src/handlers/prompts/workflow.js'
import { getAnalyticsPromptDefinitions } from '../../src/handlers/prompts/analytics.js'

describe('Workflow Prompts', () => {
    it('covers prepare-standup', () => {
        const prompts = [...getWorkflowPromptDefinitions(), ...getAnalyticsPromptDefinitions()]
        const analyze = prompts.find((p) => p.name === 'prepare-standup')!

        const mockDb = {}

        const result = analyze.handler({}, mockDb as any)
        expect(result.messages[0].content).toBeDefined()
    })

    it('covers goal-tracker', () => {
        const prompts = [...getWorkflowPromptDefinitions(), ...getAnalyticsPromptDefinitions()]
        const track = prompts.find((p) => p.name === 'goal-tracker')!

        const mockDb = {
            getSignificantEntries: vi.fn().mockReturnValue([
                {
                    id: 1,
                    entryType: 'goal',
                    timestamp: 'test',
                    content: 'test content '.repeat(20),
                },
            ]),
        }

        const result = track.handler({}, mockDb as any)
        expect(result.messages[0].content).toBeDefined()
    })

    it('covers session-summary', async () => {
        const prompts = [...getWorkflowPromptDefinitions(), ...getAnalyticsPromptDefinitions()]
        const summary = prompts.find((p) => p.name === 'session-summary')!

        const mockDb = {
            getRecentEntries: vi.fn().mockReturnValue({ entries: [
                {
                    id: 1,
                    entryType: 'note',
                    timestamp: 'test',
                    content: 'test content ',
                },
            ]}),
        }

        const result = await summary.handler({}, mockDb as any)
        expect(result.messages[0].content).toBeDefined()
        const text = result.messages[0].content.text ?? ''
        expect(text).toContain('## Accomplished')
        expect(text).toContain('## Unfinished / Blocked')
        expect(text).toContain('## Context for Next Session')
        expect(text).toContain('## Commits')
        expect(text).toContain('Do NOT omit any of the four required sections')
    })

    it('covers update-entry with 4-header session-summary instruction', async () => {
        const prompts = getWorkflowPromptDefinitions()
        const updatePrompt = prompts.find((p) => p.name === 'update-entry')!

        const mockDb = {
            getRecentEntries: vi.fn().mockReturnValue({ entries: [] }),
        }

        const result = await updatePrompt.handler({}, mockDb as any)
        const text = result.messages[0].content.text ?? ''
        expect(text).toContain('exact 4-header structure')
        expect(text).toContain('## Commits')
    })

    it('sanitizes and caps invalid project_number in validation error', () => {
        const prompts = getWorkflowPromptDefinitions()
        const createPrompt = prompts.find((p) => p.name === 'create-entry')!
        const longInvalid = `bad\nvalue\t${'x'.repeat(120)}`
        let caught: unknown
        try {
            createPrompt.handler({ project_number: longInvalid }, {} as any)
        } catch (err: unknown) {
            caught = err
        }
        expect(caught).toBeInstanceOf(Error)
        const message = caught instanceof Error ? caught.message : ''
        expect(message).toContain('Invalid project_number "')
        expect(message).not.toContain('\n')
        expect(message).not.toContain('\t')
        expect(message.length).toBeLessThan(130)
    })
})
