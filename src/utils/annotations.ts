/**
 * Tool Annotations Presets
 *
 * Centralized, frozen MCP behavioral and privacy annotation presets.
 * Used across all tool definition modules for consistency.
 */

import type { ToolAnnotations as SDKToolAnnotations } from '@modelcontextprotocol/server'
import type { ToolAnnotations } from '../types/index.js'

/** Read-only local database or git query tools */
export const READ_ONLY: ToolAnnotations = Object.freeze({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
    sensitiveHint: false,
})

/** Read-only privileged/sensitive tools (audit log, backups list, team members/aliases, FS fallbacks) */
export const READ_ONLY_SENSITIVE: ToolAnnotations = Object.freeze({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
    sensitiveHint: true,
})

/** Standard non-idempotent local write tools (create, update, restore, batch write) */
export const WRITE: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
    sensitiveHint: false,
})

/** Idempotent local write tools (link, mark stale, add to vector index, check staleness) */
export const IDEMPOTENT: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
    sensitiveHint: false,
})

/** Destructive local write tools (delete, batch delete, merge tags) */
export const DESTRUCTIVE: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
    sensitiveHint: false,
})

/** Idempotent destructive local write tools (unlink entries) */
export const DESTRUCTIVE_IDEMPOTENT: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
    sensitiveHint: false,
})

/** Privileged non-idempotent admin/team-admin write tools (backup, update_project, team_add_member) */
export const ADMIN_WRITE: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
    sensitiveHint: true,
})

/** Privileged idempotent admin/team-admin tools (update_configuration, optimize_database, register_project, rebuild_vector_index) */
export const ADMIN_IDEMPOTENT: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
    sensitiveHint: true,
})

/** Privileged destructive admin/team-admin tools (restore_backup, run_auto_prune, delete_project, team_remove_member) */
export const ADMIN_DESTRUCTIVE: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
    sensitiveHint: true,
})

/** Privileged idempotent destructive admin tools (cleanup_backups) */
export const ADMIN_DESTRUCTIVE_IDEMPOTENT: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
    sensitiveHint: true,
})

/** External API read-only tools (GitHub reads) */
export const OPEN_WORLD_READ: ToolAnnotations = Object.freeze({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
    sensitiveHint: false,
})

/** External API non-idempotent write tools (GitHub issue/project/milestone create, close issue) */
export const OPEN_WORLD_WRITE: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
    sensitiveHint: false,
})

/** External API idempotent write tools (Kanban move/add, GitHub milestone update) */
export const OPEN_WORLD_IDEMPOTENT: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
    sensitiveHint: false,
})

/** External API destructive tools (GitHub Kanban delete, GitHub milestone delete) */
export const OPEN_WORLD_DESTRUCTIVE: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
    sensitiveHint: false,
})

/** External filesystem non-idempotent write/import tools (import_markdown, import_external) */
export const OPEN_WORLD_IO_WRITE: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
    sensitiveHint: true,
})

/** External filesystem idempotent write/export tools (export_markdown, team_export_markdown) */
export const OPEN_WORLD_IO_IDEMPOTENT: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
    sensitiveHint: true,
})

/** Code Mode sandbox execution tools (can invoke any enabled tool including destructive/open-world) */
export const CODEMODE: ToolAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
    sensitiveHint: true,
})

/**
 * Cast internal ToolAnnotations to the MCP SDK ToolAnnotations type.
 * Preserves `sensitiveHint` at runtime while satisfying TypeScript excess-property checks.
 */
export function toSDK(annotations: ToolAnnotations): SDKToolAnnotations {
    return annotations
}
