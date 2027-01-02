import type { Command } from 'commander'
import { DEFAULT_AUDIT_LOG_MAX_SIZE_BYTES } from '../audit/types.js'
import { defaultDbPath, defaultTeamDbPath } from './default-paths.js'
import { withGroup } from './program.js'

export { defaultDbPath, defaultTeamDbPath }
export function addCoreOptions(command: Command): Command {
    return withGroup(command, 'Core Options', (cmd) => {
        cmd
            .option('--config <path>', 'Path to configuration file (.yaml, .yml, .json) (env: MEMORY_JOURNAL_CONFIG)')
            .option('--dump-config', 'Print effective configuration and exit')
            .option('--log-level <level>', 'Log level: debug, info, warning, error', 'info')
            .option(
                '--max-tool-input-elements <count>',
                'Maximum number of array/object elements allowed in tool input arguments (default: 25000, 0 = disabled, env: MAX_TOOL_INPUT_ELEMENTS)'
            )
            .option(
                '--agent-healing',
                'Enable autonomous MCP tool and parameter healing/interception, overriding env/config (env: MCP_AGENT_HEALING)'
            )
            .option(
                '--no-agent-healing',
                'Disable autonomous MCP tool and parameter healing/interception (env: MCP_AGENT_HEALING=false)'
            )
            .option('--instruction-level <level>', 'Instruction verbosity level: essential, detailed, full (env: INSTRUCTION_LEVEL)')
    })
}

export function addDatabaseOptions(command: Command): Command {
    return withGroup(command, 'Database Options', (cmd) => {
        cmd
            .option('--db <path>', 'Database path (env: DB_PATH)', defaultDbPath)
            .option('--database <path>', 'Alias for --db (env: DB_PATH)')
            .option('--team-db <path>', 'Team database path (env: TEAM_DB_PATH)', defaultTeamDbPath)
            .option('--team-database <path>', 'Alias for --team-db (env: TEAM_DB_PATH)')
            .option(
                '--additional-team-dbs <json>',
                'Additional team database mappings (label -> path) as JSON for cross-team discovery (env: ADDITIONAL_TEAM_DBS)'
            )
            .option(
                '--team-default-role <role>',
                'Default role for unrecognized team authors: admin, member, viewer, denied (env: TEAM_DEFAULT_ROLE)',
                'denied'
            )
            .option(
                '--team-admin <author>',
                'Bootstrap this author as admin if team_members table is empty (env: TEAM_ADMIN)'
            )
    })
}

export function addWorkspaceOptions(command: Command): Command {
    return withGroup(command, 'Workspace Options', (cmd) => {
        cmd
            .option('--default-project <number>', 'Default GitHub Project number (env: DEFAULT_PROJECT_NUMBER)')
            .option('--default-workspace-id <string>', 'Default workspace ID for isolating journal entries (env: DEFAULT_WORKSPACE_ID)')
            .option('--default-org <org>', 'Default GitHub owner/organization for slug scope matching (env: DEFAULT_ORG)')
    })
}

/** Shared workspace options plus `--workspace` (falls back to `--default-workspace-id`) for scoped commands. */
export function addWorkspaceScopeOptions(command: Command): Command {
    withGroup(command, 'Command Options', (cmd) => {
        cmd.option('--workspace <id>', 'Scope to a workspace ID (default: --default-workspace-id)')
    })
    return addWorkspaceOptions(command)
}

export function addVectorOptions(command: Command): Command {
    return withGroup(command, 'Vector Options', (cmd) => {
        cmd
            .option(
                '--embedding-model <model>',
                'HuggingFace model name for semantic search embeddings (env: EMBEDDING_MODEL)'
            )
            .option('--auto-rebuild-index', 'Rebuild vector index on server startup (env: AUTO_REBUILD_INDEX)')
            .option(
                '--auto-upgrade-vectors',
                'Automatically upgrade stale v1 vectors to v2 in the background after startup even on large (>1,000 entry) databases (env: AUTO_UPGRADE_VECTORS)'
            )
    })
}

export function addNetworkOptions(command: Command): Command {
    return withGroup(command, 'Network Options', (cmd) => {
        cmd
            .option('--transport <type>', 'Transport type: stdio or http', 'stdio')
            .option('--http', 'Start server with HTTP transport (alias for --transport http)')
            .option('--stdio', 'Start server with stdio transport (alias for --transport stdio)')
            .option('--port <number>', 'HTTP port (for http transport)', '3000')
            .option('--server-host <host>', 'Server bind host for HTTP transport (default: localhost) (env: MCP_HOST)')
            .option('--stateless', 'Use stateless HTTP mode (no session management) (env: STATELESS)')
            .option('--cors-origin <origin>', 'CORS allowed origin for HTTP transport (default: none) (env: CORS_ORIGIN)')
            .option('--enable-hsts', 'Enable HSTS header for HTTP transport (use when behind HTTPS) (env: MCP_ENABLE_HSTS)')
            .option(
                '--auth-token <token>',
                'Bearer token for HTTP transport authentication (env: MCP_AUTH_TOKEN)'
            )
            .option(
                '--auth-scopes <scopes>',
                'Comma-separated scopes granted to static Bearer token requests (default: read, env: MCP_AUTH_SCOPES)'
            )
            .option('--trust-proxy', 'Trust reverse proxy headers (e.g. X-Forwarded-For, env: TRUST_PROXY)')
            .option(
                '--public-origin <url>',
                'Public HTTP server origin for RFC 9728 OAuth Protected Resource Metadata and Host allowlisting (env: PUBLIC_ORIGIN)'
            )
    })
}

export function addOAuthOptions(command: Command): Command {
    return withGroup(command, 'OAuth Options', (cmd) => {
        cmd
            .option('--oauth-enabled', 'Enable OAuth 2.1 authentication (env: OAUTH_ENABLED)')
            .option('--oauth-issuer <url>', 'OAuth issuer URL (env: OAUTH_ISSUER)')
            .option('--oauth-audience <audience>', 'OAuth audience (env: OAUTH_AUDIENCE)')
            .option('--oauth-jwks-uri <uri>', 'OAuth JWKS URI (env: OAUTH_JWKS_URI)')
            .option(
                '--oauth-clock-tolerance <seconds>',
                'OAuth clock tolerance in seconds (env: OAUTH_CLOCK_TOLERANCE)',
                '60'
            )
            .option(
                '--oauth-allow-plaintext-loopback',
                'Allow plaintext loopback OAuth issuer (env: OAUTH_ALLOW_PLAINTEXT_LOOPBACK)'
            )
    })
}

export function addAuditOptions(command: Command): Command {
    return withGroup(command, 'Audit Options', (cmd) => {
        cmd
            .option(
                '--audit-log <path>',
                'Enable audit logging to the specified JSONL file path, or "stderr" for container mode (env: AUDIT_LOG_PATH)'
            )
            .option(
                '--audit-redact',
                'Redact tool arguments from audit entries, overriding env/config (env: AUDIT_REDACT)'
            )
            .option(
                '--no-audit-redact',
                'Disable redaction of tool arguments from audit entries (env: AUDIT_REDACT=false)'
            )
            .option(
                '--audit-reads',
                'Enable audit logging for read-scoped tool calls (default: off, env: AUDIT_READS)'
            )
            .option(
                '--audit-log-max-size <bytes>',
                'Maximum audit log file size in bytes before rotation (10MB) (env: AUDIT_LOG_MAX_SIZE)',
                String(DEFAULT_AUDIT_LOG_MAX_SIZE_BYTES)
            )
    })
}

export function addCodeModeOptions(command: Command): Command {
    return withGroup(command, 'Code Mode Options', (cmd) => {
        cmd
            .option(
                '--allowed-io-roots <paths>',
                'Comma-separated absolute paths or JSON array of paths for strict filesystem jailing (env: ALLOWED_IO_ROOTS)'
            )
            .option(
                '--codemode-internal-full-access',
                'Bypass tool filter constraints within the Code Mode sandbox (all groups accessible via mj.*) (env: CODEMODE_INTERNAL_FULL_ACCESS)',
                false
            )
            .option(
                '--codemode-max-result-size <bytes>',
                'Maximum Code Mode result size in bytes (default: 102400 / 100KB, env: CODE_MODE_MAX_RESULT_SIZE)'
            )
            .option('--tool-filter <filter>', 'Tool filter string (e.g., "starter", "core,search") (env: MEMORY_JOURNAL_MCP_TOOL_FILTER)')
    })
}

export function addPruningOptions(command: Command): Command {
    return withGroup(command, 'Pruning Options', (cmd) => {
        cmd
            .option(
                '--archive-older-than-days <days>',
                'Archive active entries older than N days with importance below threshold (env: ARCHIVE_OLDER_THAN_DAYS, 0 = disabled)',
                '0'
            )
            .option(
                '--prune-older-than-days <days>',
                'Soft-delete entries older than N days with importance below threshold (env: PRUNE_OLDER_THAN_DAYS, 0 = disabled)',
                '0'
            )
            .option(
                '--hard-delete-older-than-days <days>',
                'Permanently delete soft-deleted entries that have been dead for N days (env: HARD_DELETE_OLDER_THAN_DAYS, 0 = disabled)',
                '0'
            )
            .option(
                '--prune-importance-threshold <n>',
                'Importance score threshold for pruning (env: PRUNE_IMPORTANCE_THRESHOLD)',
                '0.15'
            )
            .option(
                '--prune-dry-run',
                'Log auto-prune candidates without actually deleting them (env: PRUNE_DRY_RUN)'
            )
            .option(
                '--prune-exclude-tags <tags>',
                'Comma-separated list of tags to exclude from auto-prune (env: PRUNE_EXCLUDE_TAGS)'
            )
    })
}

type BriefingOptionSpec = readonly [string, string] | readonly [string, string, string]

const BRIEFING_OPTION_SPECS: readonly BriefingOptionSpec[] = [
    ['--briefing-importance-threshold <threshold>', 'Minimum importance score (0.0 to 1.0; default 0.3; 0 = disable filtering) for an entry to be included in the briefing (env: BRIEFING_IMPORTANCE_THRESHOLD)'],
    ['--briefing-entries <count>', 'Number of journal entries in briefing; 0 = hide (env: BRIEFING_ENTRY_COUNT)', '3'],
    ['--briefing-commits <count>', 'Number of commits to include in briefing; 0 = hide (env: BRIEFING_COMMIT_COUNT)', '3'],
    ['--briefing-summaries <count>', 'Number of session summaries to show in briefing; 0 = hide (env: BRIEFING_SUMMARY_COUNT)', '1'],
    ['--briefing-include-team', 'Include team DB entries in briefing (env: BRIEFING_INCLUDE_TEAM)'],
    ['--no-briefing-include-team', 'Force-exclude team DB entries from briefing, overriding env/config (env: BRIEFING_INCLUDE_TEAM=false)'],
    ['--briefing-issues <count>', 'Number of issues to list in briefing; 0 = hide (env: BRIEFING_ISSUE_COUNT)', '0'],
    ['--briefing-prs <count>', 'Number of PRs to list in briefing; 0 = hide (env: BRIEFING_PR_COUNT)', '0'],
    ['--briefing-pr-count <count>', 'Legacy alias for --briefing-prs (--briefing-prs wins when both are set; env: BRIEFING_PR_COUNT)'],
    ['--briefing-pr-status', 'Show PR status breakdown in briefing (env: BRIEFING_PR_STATUS)'],
    ['--no-briefing-pr-status', 'Force-hide PR status breakdown in briefing, overriding env/config (env: BRIEFING_PR_STATUS=false)'],
    ['--briefing-milestones <count>', 'Number of milestones to list in briefing; 0 = hide (env: BRIEFING_MILESTONE_COUNT)', '3'],
    ['--rules-file <path>', 'Path to user rules file served by memory://rules (env: RULES_FILE_PATH)'],
    ['--skills-dir <path>', 'Path to user skills directory served by memory://skills (env: SKILLS_DIR_PATH)'],
    ['--briefing-workflows <count>', 'Number of workflow runs to list in briefing; 0 = hide (env: BRIEFING_WORKFLOW_COUNT)', '0'],
    ['--briefing-workflow-status', 'Show workflow run status breakdown in briefing (env: BRIEFING_WORKFLOW_STATUS)'],
    ['--no-briefing-workflow-status', 'Force-hide workflow run status breakdown in briefing, overriding env/config (env: BRIEFING_WORKFLOW_STATUS=false)'],
    ['--briefing-copilot', 'Aggregate Copilot review state across recent PRs in briefing (env: BRIEFING_COPILOT_REVIEWS, alias BRIEFING_COPILOT; REVIEWS wins)'],
    ['--no-briefing-copilot', 'Force-hide Copilot review aggregation in briefing, overriding env/config (env: BRIEFING_COPILOT_REVIEWS=false)'],
    ['--briefing-graph', 'Include graph/git pivots in briefing (env: BRIEFING_GRAPH)'],
    ['--no-briefing-graph', 'Disable graph/git pivots in briefing: entry link degree, commit→entry refs, active threads (env: BRIEFING_GRAPH=false)'],
    ['--briefing-insights', 'Show the briefing Insights row (env: BRIEFING_INSIGHTS)'],
    ['--no-briefing-insights', 'Hide the briefing Insights row and skip its GitHub repo stats/traffic calls and analytics digest (env: BRIEFING_INSIGHTS=false)'],
    ['--workflow-summary <text>', 'Workflow summary for memory://workflows resource (env: MEMORY_JOURNAL_WORKFLOW_SUMMARY)'],
]

export function addBriefingOptions(command: Command): Command {
    return withGroup(command, 'Briefing Options', (cmd) => {
        for (const spec of BRIEFING_OPTION_SPECS) {
            if (spec.length === 3) {
                cmd.option(spec[0], spec[1], spec[2])
            } else {
                cmd.option(spec[0], spec[1])
            }
        }
    })
}

export function addMetricsOptions(command: Command): Command {
    return withGroup(command, 'Metrics Options', (cmd) => {
        cmd
            .option(
                '--metrics-export <format>',
                'Metrics export format: prometheus (env: METRICS_EXPORT)'
            )
            .option('--persist-metrics', 'Persist metrics to disk across server restarts (env: PERSIST_METRICS)')
            .option('--metrics-path <path>', 'Custom path to the metrics JSON file (env: METRICS_PATH)')
            .option('--metrics-port <port>', 'Standalone metrics server port (env: MJ_METRICS_PORT)')
    })
}

// [INVARIANT] Intentionally omit Commander boolean defaults on --json/--no-json here and in addPlainTextOutputOptions so mergeGlobalJsonOption (src/cli/program.ts) distinguishes omitted flags from explicit --no-json.
export function addOutputOptions(command: Command): Command {
    return withGroup(command, 'Command Options', (cmd) => {
        cmd.option('--json', 'Output results as a structured JSON envelope')
            .option('--no-json', 'Output plain-text summary instead of JSON')
    })
}

export function addPlainTextOutputOptions(command: Command): Command {
    return withGroup(command, 'Command Options', (cmd) => {
        cmd.option('--json', 'Output results as a structured JSON envelope')
            .option('--no-json', 'Output plain-text summary (default)')
    })
}

export function addServerOptions(command: Command): Command {
    addCoreOptions(command)
    addDatabaseOptions(command)
    addWorkspaceOptions(command)
    addVectorOptions(command)
    addNetworkOptions(command)
    addOAuthOptions(command)
    addAuditOptions(command)
    addCodeModeOptions(command)
    addPruningOptions(command)
    addBriefingOptions(command)
    addMetricsOptions(command)
    return command
}
