/**
 * Off-critical-path 1-slot pre-warming for single-use hardened VM contexts.
 * Worker-thread safe (imports `node:vm` and `./prototype-hardening.js`, which uses `node:path`).
 *
 * [INVARIANT] Every execution still receives a brand-new single-use `vm.Context`
 * hardened by `freezeInnerVmContext`; pre-warming only shifts `vm.createContext()`
 * and inner-realm prototype freezing off the critical path via `setImmediate`.
 */

import * as vm from 'node:vm'
import { freezeInnerVmContext } from './prototype-hardening.js'

export interface PrewarmedVmContext {
    sandbox: Record<string, unknown>
    context: vm.Context
}

let prewarmedSlot: PrewarmedVmContext | null = null
let prewarmScheduled = false

function buildFreshHardenedContext(): PrewarmedVmContext {
    const sandbox: Record<string, unknown> = {}
    const context = vm.createContext(sandbox, {
        name: 'codemode-worker-sandbox',
        codeGeneration: { strings: false, wasm: false },
    })
    freezeInnerVmContext(context)
    return { sandbox, context }
}

/**
 * Consume and clear the 1-slot pre-warmed context if available, otherwise
 * synchronously create and harden a fresh single-use `vm.Context`.
 */
export function takePrewarmedContext(): PrewarmedVmContext {
    const existing = prewarmedSlot
    prewarmedSlot = null
    return existing ?? buildFreshHardenedContext()
}

/**
 * Schedule off-critical-path creation of the next single-use hardened context
 * via `scheduleImmediate` when the 1-slot cache is empty and hardening succeeded.
 */
export function schedulePrewarmContext(
    scheduleImmediate: (cb: () => void) => unknown,
    canPrewarm: () => boolean
): void {
    if (prewarmedSlot !== null || prewarmScheduled || !canPrewarm()) return
    prewarmScheduled = true
    scheduleImmediate(() => {
        prewarmScheduled = false
        if (prewarmedSlot !== null || !canPrewarm()) return
        try {
            prewarmedSlot = buildFreshHardenedContext()
        } catch {
            prewarmedSlot = null
        }
    })
}
