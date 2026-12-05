export interface PreCheckedToolGuardSnapshot {
    toolName: string
    filterConfig: unknown
    agentHealing: boolean
    codemodeInternalFullAccess: boolean
    authCtx: unknown
}

/**
 * Standalone WeakSet marker tracking tool argument objects already processed by
 * `healIncomingToolCallParams`.
 * [INVARIANT] Kept in a zero-dependency leaf module so tool registration and handlers
 * never create a circular initialization cycle with `dummy-healing`.
 */
export const ALREADY_HEALED_ARGS = new WeakSet()

/** Tracks MCP request `extra` context objects whose `params.arguments` were already healed pre-SDK Zod parse. */
export const ALREADY_HEALED_REQUESTS = new WeakSet()

/** Tracks `extra` objects whose registered-tool filter + RBAC access checks already passed in `call-interceptor`. */
export const PRE_CHECKED_TOOL_REQUESTS = new WeakMap<object, PreCheckedToolGuardSnapshot>()

/** Tracks `toolArgs` objects bridged from `PRE_CHECKED_TOOL_REQUESTS` for `callTool()`. */
export const PRE_CHECKED_TOOL_ARGS = new WeakMap<object, PreCheckedToolGuardSnapshot>()

/**
 * Tracks top-level tool argument objects already validated & preprocessed by the MCP SDK
 * via `relaxInputSchemaForMcp`, so inner schema preprocessors skip duplicate normalization passes.
 */
export const SDK_PREPROCESSED_ARGS = new WeakSet()
