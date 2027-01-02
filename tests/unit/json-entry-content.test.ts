/**
 * Unit tests for Code Mode JSON entry content synthesis fallback behavior.
 */

import { describe, it, expect } from 'vitest'
import {
    collectEntryContent,
    type PayloadSignals,
} from '../../src/handlers/tools/codemode/json-entry-content.js'

function makeSignals(overrides: Partial<PayloadSignals> = {}): PayloadSignals {
    return {
        hasContent: false,
        hasNotes: false,
        hasChanges: false,
        hasTask: false,
        hasTitle: false,
        hasSummary: false,
        hasDescription: false,
        hasFindings: false,
        hasDetails: false,
        hasStatus: false,
        hasType: false,
        hasOp: false,
        ...overrides,
    }
}

describe('collectEntryContent', () => {
    it('falls back to title when task is blank or non-string (hasTask=false, hasTitle=true)', () => {
        expect(
            collectEntryContent(
                { task: '', title: 'Fallback Title' },
                makeSignals({ hasTask: false, hasTitle: true })
            )
        ).toBe('Fallback Title')

        expect(
            collectEntryContent(
                { task: '   ', title: 'Whitespace Task Fallback' },
                makeSignals({ hasTask: false, hasTitle: true })
            )
        ).toBe('Whitespace Task Fallback')

        expect(
            collectEntryContent(
                { task: 123, title: 'Non-string Task Fallback' },
                makeSignals({ hasTask: false, hasTitle: true })
            )
        ).toBe('Non-string Task Fallback')
    })

    it('prefers task when hasTask is true even if title is also present', () => {
        expect(
            collectEntryContent(
                { task: 'Primary Task', title: 'Secondary Title' },
                makeSignals({ hasTask: true, hasTitle: true })
            )
        ).toBe('Primary Task')
    })
})
