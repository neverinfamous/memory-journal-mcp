/**
 * memory-journal-mcp - Sandbox Factory
 *
 * Worker sandbox factory and pool creation helpers.
 */

import { WorkerSandbox, WorkerSandboxPool } from './worker-sandbox.js'
import type { SandboxOptions, PoolOptions, SandboxResult } from './types.js'
import { ConfigurationError } from '../types/errors.js'

export type SandboxMode = 'worker'

/** Optional execution mode flags forwarded into worker VM sandbox context */
export interface SandboxExecutionModeFlags {
    dryRunMode?: boolean | undefined
    useTestDbMode?: boolean | undefined
    maxToolInputElements?: number | undefined
    projectRegistry?: Record<string, unknown> | undefined
    pinnedWorkspace?: string | undefined
    pinnedProject?: number | undefined
    healingEnabled?: boolean | undefined
}

export interface ISandbox {
    execute(
        code: string,
        bindings: Record<string, unknown>,
        schemas?: Record<string, Record<string, string>>,
        timeoutMs?: number,
        contextObj?: Record<string, unknown>,
        readonlyMode?: boolean,
        maxResultSize?: number,
        modeFlags?: SandboxExecutionModeFlags
    ): Promise<SandboxResult>
}

export interface ISandboxPool {
    execute(
        code: string,
        bindings: Record<string, unknown>,
        schemas?: Record<string, Record<string, string>>,
        timeoutMs?: number,
        contextObj?: Record<string, unknown>,
        readonlyMode?: boolean,
        maxResultSize?: number,
        modeFlags?: SandboxExecutionModeFlags
    ): Promise<SandboxResult>
    getActiveCount(): number
    dispose(): void
    readonly poolId: string
}

export interface SandboxModeInfo {
    mode: SandboxMode
    description: string
    securityLevel: 'basic' | 'trusted_admin'
    isolation: string
}

let defaultMode: SandboxMode = 'worker'

export function setDefaultSandboxMode(mode: SandboxMode): void {
    defaultMode = mode
}

export function getDefaultSandboxMode(): SandboxMode {
    return defaultMode
}

export function getAvailableSandboxModes(): SandboxMode[] {
    return ['worker']
}

export function createSandbox(mode?: SandboxMode, options?: SandboxOptions): ISandbox {
    const resolvedMode = mode ?? defaultMode

    switch (resolvedMode) {
        case 'worker':
            return new WorkerSandbox(options)
        default:
            throw new ConfigurationError(`Unknown sandbox mode: ${String(resolvedMode)}`)
    }
}

export function createSandboxPool(
    mode?: SandboxMode,
    sandboxOptions?: SandboxOptions,
    poolOptions?: PoolOptions
): ISandboxPool {
    const resolvedMode = mode ?? defaultMode

    switch (resolvedMode) {
        case 'worker':
            return new WorkerSandboxPool(sandboxOptions, poolOptions)
        default:
            throw new ConfigurationError(`Unknown sandbox mode: ${String(resolvedMode)}`)
    }
}

export function getSandboxModeInfo(mode?: SandboxMode): SandboxModeInfo {
    const resolvedMode = mode ?? defaultMode

    switch (resolvedMode) {
        case 'worker':
            return {
                mode: 'worker',
                description:
                    'Worker-thread sandbox using node:worker_threads. Isolated thread-level V8 isolate.',
                securityLevel: 'trusted_admin',
                isolation: 'Thread-level V8 isolate with resource limits and MessagePort RPC',
            }
        default:
            throw new ConfigurationError(`Unknown sandbox mode: ${String(resolvedMode)}`)
    }
}
