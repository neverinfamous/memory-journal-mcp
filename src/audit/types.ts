/**
 * memory-journal-mcp — Audit Log Types
 *
 * Types and configuration for the JSONL audit trail.
 * Records read (when auditReads is enabled or targeting sensitive URIs/prompts),
 * write, admin, team, and audit operations across tools, resources, and prompts.
 */

import type { SandboxAuditMetrics } from '../observability/sandbox-metrics.js'

export type { SandboxAuditMetrics }

/** Category of the audited operation */
export type AuditCategory = 'read' | 'write' | 'admin' | 'team' | 'audit'

/**
 * Single audit log entry — serialised as one line of JSONL.
 */
export interface AuditEntry {
    /** ISO 8601 timestamp */
    timestamp: string

    /** Correlation ID (`aud-<timestamp-base36>-<random-hex>` from generateRequestId(), `denied-<timestamp-ms>`, or caller-supplied `context.requestId`) */
    requestId: string

    /** The transport session ID */
    sessionId?: string | undefined

    /** MCP tool name (e.g. "create_entry") */
    tool: string

    /** Operation category */
    category: AuditCategory

    /** OAuth scope required for this tool */
    scope: string

    /** OAuth subject claim — null when OAuth is not configured */
    user: string | null

    /** All scopes present on the calling token */
    scopes: string[]

    /** Execution duration in milliseconds */
    durationMs: number

    /** Whether the tool executed successfully */
    success: boolean

    /** Error message when success is false */
    error?: string | undefined

    /** Tool input arguments (omitted in redact mode and for read-scoped operations) */
    args?: Record<string, unknown> | undefined

    /** Estimated token count of the tool response (~2.8 bytes per token via estimatePayloadTokens) */
    tokenEstimate?: number | undefined

    /** Optional workspace ID associated with the audited operation */
    workspaceId?: string | undefined

    /** Optional project number associated with the audited operation */
    projectNumber?: number | undefined

    /** Optional host-sanitized Code Mode sandbox execution telemetry (mj_execute_code and aliases matching `isExecuteCodeAuditToolName()`) */
    sandboxMetrics?: SandboxAuditMetrics | undefined

    /** True when executed under `use_test_db: true` isolation (omitted on production requests) */
    useTestDb?: boolean | undefined
}

/** Filters for searching the audit log */
export interface AuditSearchFilters {
    tool_name?: string | undefined
    user?: string | undefined
    date_range?: { start?: string | undefined; end?: string | undefined } | undefined
    status?: boolean | undefined
    category?: AuditCategory | undefined
    limit?: number | undefined
    workspace_id?: string | undefined
    project_number?: number | undefined
}

/** Audit log configuration */
export interface AuditConfig {
    /** Master switch — false means no interceptor is created */
    enabled: boolean

    /** Absolute path to the JSONL output file, or "stderr" for container mode */
    logPath: string

    /** When true, tool arguments are omitted from entries */
    redact: boolean

    /** When true, read-scoped tools are also logged (default: false) */
    auditReads: boolean

    /** Maximum log file size in bytes before rotation (default: 10MB). 0 = no rotation. */
    maxSizeBytes: number
}

/** Default maximum JSONL audit log size before rotation (10 MB). */
export const DEFAULT_AUDIT_LOG_MAX_SIZE_BYTES = 10 * 1024 * 1024
