import { z } from 'zod'

import { relaxedNumber } from '../schemas.js'
import { isRecord } from '../../../utils/type-guards.js'
import { getRequestContext } from '../../../utils/request-context.js'
import { classifyControlFlagAlias } from '../../../utils/use-test-db-key.js'

/**
 * [INVARIANT] Null/empty/non-numeric/non-positive timeouts resolve to `undefined` (server default)
 * instead of `z.coerce.number()` turning `null`/`""` into a 0ms timeout.
 */
const POSITIVE_TIMEOUT = z.preprocess((val) => {
    if (val === undefined || val === null) return undefined
    if (typeof val === 'string' && val.trim() === '') return undefined
    const num =
        typeof val === 'number'
            ? val
            : typeof val === 'string' && /^\d+(?:\.\d+)?$/.test(val.trim())
              ? Number(val.trim())
              : Number.NaN
    return Number.isFinite(num) && num > 0 ? Math.max(1, Math.ceil(num)) : undefined
}, z.number().int().positive().optional())

/**
 * Tools that require version awareness (expected_version logic)
 */
export const VERSION_AWARE_TOOL_NAMES = new Set([
    'team_update_entry',
    'team_delete_entry',
    'update_entry',
    'delete_entry',
])

export const ExecuteCodeSchema = z.preprocess((val) => {
    // [INVARIANT] Promote dry_run aliases before agentHealing === false early return so disabling healing cannot turn dryRun into a live write.
    if (isRecord(val) && val['dry_run'] === undefined) {
        let matchedDryVal: boolean | undefined
        let validDryAlias = true
        for (const k in val) {
            if (!Object.hasOwn(val, k)) continue
            const flagInfo = classifyControlFlagAlias(k)
            if (flagInfo === 'none') continue
            const v = val[k]
            if (v === undefined) continue
            if (flagInfo === 'overpadded') {
                validDryAlias = false
                break
            }
            if (flagInfo.kind !== 'dryrun') continue
            if (typeof v !== 'boolean' || (matchedDryVal !== undefined && v !== matchedDryVal)) {
                validDryAlias = false
                break
            }
            matchedDryVal = v
        }
        if (validDryAlias && matchedDryVal !== undefined) {
            return { ...val, dry_run: matchedDryVal }
        }
    }
    if (getRequestContext()?.agentHealing === false) return val
    if (typeof val === 'string') return { code: val }
    return val
}, z.object({
    code: z.string().optional(),
    script: z.string().optional(),
    source: z.string().optional(),
    query: z.string().optional(),
    content: z.string().optional(),
    text: z.string().optional(),
    body: z.string().optional(),
    js: z.string().optional(),
    javascript: z.string().optional(),
    payload: z.unknown().optional(),
    executionCode: z.string().optional(),
    execution_code: z.string().optional(),
    input: z.unknown().optional(),
    command: z.string().optional(),
    expression: z.string().optional(),
    fn: z.string().optional(),
    exec: z.string().optional(),
    eval: z.string().optional(),
    code_snippet: z.string().optional(),
    raw_code: z.string().optional(),
    statement: z.string().optional(),
    statements: z.string().optional(),
    codeBlock: z.string().optional(),
    code_block: z.string().optional(),
    script_content: z.string().optional(),
    js_code: z.string().optional(),
    code_string: z.string().optional(),
    action: z.string().optional(),
    task: z.string().optional(),
    instruction: z.string().optional(),
    instructions: z.string().optional(),
    learned_context: z.string().optional(),
    learnedContext: z.string().optional(),
    group_name: z.string().optional(),
    groupName: z.string().optional(),
    lesson: z.string().optional(),
    insight: z.string().optional(),
    knowledge: z.string().optional(),
    entry: z.unknown().optional(),
    auto_version: z.boolean().optional(),
    autoVersion: z.boolean().optional(),
    project_number: relaxedNumber().optional(),
    projectNumber: relaxedNumber().optional(),
    workspace_id: z.string().max(255).optional(),
    workspaceId: z.string().max(255).optional(),
    repo: z.string().optional(),
    repo_name: z.string().optional(),
    repoName: z.string().optional(),
    repository: z.string().optional(),
    session_id: z.string().max(255).optional(),
    sessionId: z.string().max(255).optional(),
    dry_run: z.boolean().optional().default(false),
    dryRun: z.boolean().optional(),
    context: z.unknown().optional(),
    timeout_ms: POSITIVE_TIMEOUT,
    timeoutMs: POSITIVE_TIMEOUT,
    timeout: POSITIVE_TIMEOUT,
    readonly: z.boolean().optional(),
    read_only: z.boolean().optional(),
    readOnly: z.boolean().optional(),
    use_test_db: z.boolean().optional().describe('Route Code Mode calls to the isolated test database when configured.'),
    useTestDb: z.boolean().optional().describe('Compatibility alias for use_test_db.'),
    max_result_size: relaxedNumber().optional(),
    maxResultSize: relaxedNumber().optional(),
    max_result_size_kb: relaxedNumber().optional(),
    maxResultSizeKb: relaxedNumber().optional(),
    max_result_size_bytes: relaxedNumber().optional(),
    maxResultSizeBytes: relaxedNumber().optional(),
}).catchall(z.unknown()))

/** [INVARIANT] Canonical keys with aliases (e.g. `dry_run`) omit `.default()` so SDK validation does not trigger alias conflicts before handler resolution. */
export const ExecuteCodeSchemaMcp = z.object({
    code: z
        .string()
        .optional()
        .describe(
            'REQUIRED string parameter containing JavaScript code to execute inside the sandbox. Uses the `mj` global object for API access (e.g. `return await mj.core.getRecentEntries({ limit: 10 })` or `return await mj.core.createEntry(context.entry)`). Anti-Hallucination Hint: Code Mode executes valid JavaScript (e.g., `return await mj.core.getRecentEntries({ limit: 10 })`), NOT raw SQL queries (e.g. `SELECT * FROM journal_entries`) or direct SQLite prepared statements (e.g. `const db = mj.getDatabase(); db.prepare(...)`). When querying or searching, use `mj.core.getRecentEntries({ limit: 10 })` or `mj.search.searchEntries({ query: "..." })`. To update entries, use `mj.admin.updateEntry({ entry_id: ..., content: ... })` instead of raw SQL UPDATE statements. DO NOT call with an empty payload `{}` or pass entry/query payloads directly without including the `code` parameter. When passing markdown or strings with nested backticks, single quotes, or double quotes, pass them safely via the `context` parameter (e.g., `mj.createEntry({ ...context.entry })` or `context.content`) to avoid double-escaping errors that prematurely terminate string literals, or ensure nested characters are escaped cleanly. Real disk I/O and Node.js native modules (`child_process`, `require()`, `import`) are disabled in the sandbox (only a deterministic `path` shim and read-only virtual `fs` backed by `context.content` are exposed); pass file content or external data using the `context` parameter instead.'
        ),
    query: z
        .string()
        .optional()
        .describe(
            'Optional natural-language search query string. When provided without `code`, Code Mode resolves it to a search call (raw SQL in `query` is rejected).'
        ),
    payload: z.unknown()
        .optional()
        .describe(
            'Optional payload object, dictionary, or JSON string (e.g. { action: "create", task: "...", notes: "...", changes: [...] }). When passed without code, Code Mode automatically translates and synthesizes it into a type-safe journal entry or API execution.'
        ),
    entry: z.unknown()
        .optional()
        .describe(
            'Optional entry object or dictionary to create/update. When passed without code, Code Mode automatically synthesizes an appropriate journal entry.'
        ),
    auto_version: z
        .boolean()
        .optional()
        .describe('Automatically inject expected_version for optimistic concurrency on updates/deletes'),
    project_number: relaxedNumber().optional()
        .describe(
            'Numeric project ID to bind to all tool calls in this sandbox. ' +
            'Repo name strings (e.g., "mysql-mcp") are auto-resolved via the project registry. ' +
            'Falls back to DEFAULT_PROJECT_NUMBER if unspecified. Find it by querying memory://agent-context/{+repo}.'
        ),
    workspace_id: z
        .string()
        .max(255)
        .optional()
        .describe(
            'Target workspace ID to isolate data. If omitted, uses defaultWorkspaceId if configured.'
        ),
    repo: z
        .string()
        .optional()
        .describe(
            'Target repository name to set as default context for all github/kanban tools executed in this sandbox (e.g., "memory-journal-mcp").'
        ),
    repo_name: z
        .string()
        .optional()
        .describe('Compatibility alias for repo.'),
    session_id: z
        .string()
        .max(255)
        .optional()
        .describe('Optional session identifier to associate with sandbox entries and telemetry.'),
    dry_run: z
        .boolean()
        .optional()
        .describe(
            'If true, state-modifying API calls (create_entry, update_entry, etc.) will be skipped, returning simulated success.'
        ),
    context: z.union([
        z.record(z.string(), z.unknown()),
        z.string(),
        z.array(z.unknown()),
        z.null(),
    ])
        .optional()
        .describe(
            'A JSON object, JSON string, or array to pass variables directly into the sandbox (accessible via `context` inside JS code). Use this to pass file contents, external text, or complex entry objects into Code Mode without requiring `fs` or dynamic `require()`. Tip: When passing nested arrays of objects across MCP clients, a JSON string (e.g. `JSON.stringify({ plan: [...] })`) is auto-parsed into `context.*` and avoids client-side null coercion.'
        ),
    readonly: z
        .boolean()
        .optional()
        .describe(
            'If true, execution is restricted to read-only operations. Write tools will be filtered out of the API bridge.'
        ),
    readOnly: z.boolean().optional().describe('Compatibility alias for readonly.'),
    read_only: z.boolean().optional().describe('Compatibility alias for readonly.'),
    use_test_db: z
        .boolean()
        .optional()
        .describe('Route Code Mode calls to the isolated test database when configured.'),
    timeout: POSITIVE_TIMEOUT.describe(
        'Maximum execution time in milliseconds before the sandbox forcibly terminates the script (max: 30000ms).'
    ),
    timeout_ms: POSITIVE_TIMEOUT.describe(
        'Alias for timeout (maximum execution time in milliseconds, max: 30000ms).'
    ),
    max_result_size: relaxedNumber()
        .optional()
        .describe(
            'Maximum allowed result size in bytes (default: 102400 / 100KB, max: 52428800 / 50MB). Pass a higher limit (e.g. 200000 or 524288) when returning large datasets or multi-entry contents to avoid result truncation.'
        ),
    maxResultSize: relaxedNumber()
        .optional()
        .describe('Alias for max_result_size.'),
    max_result_size_kb: relaxedNumber()
        .optional()
        .describe('Alias for max_result_size specified in kilobytes (multiplied by 1024).'),
    max_result_size_bytes: relaxedNumber()
        .optional()
        .describe('Alias for max_result_size specified in bytes.'),
})
