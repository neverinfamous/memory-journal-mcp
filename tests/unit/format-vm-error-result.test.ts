import { describe, it, expect } from 'vitest'
import { formatVmErrorResult } from '../../src/codemode/worker/script-and-metadata-cache.js'

describe('formatVmErrorResult — context key ReferenceError healing', () => {
    it('adds AUTONOMOUS HEALING hint when bare identifier matches a key on contextObj', () => {
        const res = formatVmErrorResult(
            new ReferenceError('content is not defined'),
            performance.now(),
            process.cpuUsage(),
            { content: 'markdown body' },
            true
        )
        expect(res.success).toBe(false)
        expect(res.error).toContain('🛠️ AUTONOMOUS HEALING:')
        expect(res.error).toContain('context.content')
    })

    it('does not leak internal __mj_* context keys in healing hints', () => {
        const res = formatVmErrorResult(
            new ReferenceError('__mj_workspace_id is not defined'),
            performance.now(),
            process.cpuUsage(),
            { __mj_workspace_id: 'memory-journal-mcp' },
            true
        )
        expect(res.success).toBe(false)
        expect(res.error).toBe('__mj_workspace_id is not defined')
    })

    it('respects healingEnabled: false', () => {
        const res = formatVmErrorResult(
            new ReferenceError('content is not defined'),
            performance.now(),
            process.cpuUsage(),
            { content: 'markdown body' },
            false
        )
        expect(res.success).toBe(false)
        expect(res.error).toBe('content is not defined')
    })

    it('ignores prototype properties via Object.hasOwn and unrelated identifiers', () => {
        const protoRes = formatVmErrorResult(
            new ReferenceError('toString is not defined'),
            performance.now(),
            process.cpuUsage(),
            {},
            true
        )
        expect(protoRes.error).toBe('toString is not defined')

        const otherRes = formatVmErrorResult(
            new ReferenceError('missingVar is not defined'),
            performance.now(),
            process.cpuUsage(),
            { content: 'markdown body' },
            true
        )
        expect(otherRes.error).toBe('missingVar is not defined')
    })
})
