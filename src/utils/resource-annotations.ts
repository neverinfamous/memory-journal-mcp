/**
 * Resource Annotation Presets
 *
 * Centralized annotation presets for MCP resources following
 * MCP 2025-11-25 spec. Use these instead of inline annotation
 * objects to ensure consistency across all resource definitions.
 */

export type ResourceCacheScope = 'session' | 'global' | 'none'

interface ResourceAnnotation {
    readonly audience?: readonly ('user' | 'assistant')[]
    readonly priority?: number
    readonly autoRead?: boolean
    readonly sessionInit?: boolean
    readonly ttlMs?: number
    readonly cacheScope?: ResourceCacheScope
}

/** Critical state resources (briefing, health, agent-context) — priority 0.9 */
export const HIGH_PRIORITY: ResourceAnnotation = Object.freeze({
    priority: 0.9,
    audience: Object.freeze(['user', 'assistant'] as const),
})

/** Analysis/monitoring resources (statistics, graph, insights) — priority 0.6 */
export const MEDIUM_PRIORITY: ResourceAnnotation = Object.freeze({
    priority: 0.6,
    audience: Object.freeze(['user', 'assistant'] as const),
})

/** Supplementary resources (actions, staleness, milestones) — priority 0.4 */
export const LOW_PRIORITY: ResourceAnnotation = Object.freeze({
    priority: 0.4,
    audience: Object.freeze(['user', 'assistant'] as const),
})

/** Agent-only resources (instructions, skills, help, repo-map) — priority 0.5 */
export const ASSISTANT_FOCUSED: ResourceAnnotation = Object.freeze({
    priority: 0.5,
    audience: Object.freeze(['assistant'] as const),
})

/**
 * Create a custom-priority annotation, optionally extending a base preset.
 */
export function withPriority(
    priority: number,
    base: ResourceAnnotation = MEDIUM_PRIORITY
): ResourceAnnotation {
    return { ...base, priority }
}

/**
 * Clone a base annotation with autoRead flag set.
 * Useful for session-init resources that should be auto-read.
 */
export function withAutoRead(base: ResourceAnnotation = HIGH_PRIORITY): ResourceAnnotation {
    return { ...base, autoRead: true }
}

/**
 * Clone a base annotation with sessionInit flag set.
 */
export function withSessionInit(base: ResourceAnnotation = HIGH_PRIORITY): ResourceAnnotation {
    return { ...base, sessionInit: true }
}

/**
 * Clone a base annotation with SEP-2549 cacheability hints (`ttlMs` and `cacheScope`).
 */
export function withCacheHints(
    ttlMs: number,
    cacheScope: ResourceCacheScope,
    base: ResourceAnnotation = MEDIUM_PRIORITY
): ResourceAnnotation {
    return { ...base, ttlMs, cacheScope }
}
