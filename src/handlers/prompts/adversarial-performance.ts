/**
 * Memory Journal MCP Server - `adversarial-audit-performance` prompt definition.
 * [INTENT] Portable, repo-neutral performance audit prompt pairing universal DB/allocation/I/O/benchmark
 * gates with modular `memory://help/audit/{lang}` language profiles across TS/JS, Python, PowerShell, Go, and Rust.
 */

import type { InternalPromptDef } from './index.js'
import {
    AUDIT_PROMPT_REVISION,
    buildAuditCommitAndRunStep,
    buildAuditPromptDefinition,
    buildClosedLoopApplySentence,
    buildClosedLoopProposalGuidance,
    buildSharedAuditPreamble,
    type AuditPromptBodyContext,
} from './adversarial-audit-factory.js'
import { buildSubagentProtocolGuidance } from './adversarial-helpers.js'
import { SHARED_BASELINE_SCAN_CONTRACT } from './adversarial-scan-snippets.js'
import { buildAuditLanguageSection } from './language-profiles/index.js'

export const PERFORMANCE_PROMPT_REVISION = AUDIT_PROMPT_REVISION

function buildPerformanceAuditBody(ctx: AuditPromptBodyContext): string {
    const languageSection = buildAuditLanguageSection('performance', ctx.language, ctx.rawTarget)
    return `# Adversarial Performance Audit
${buildSharedAuditPreamble(ctx.target, 'file or module')}

1. Perform a multi-pass performance audit looking for N+1 queries, unnecessary allocations, query-plan regressions, blocking-in-async stalls, contention, and hot-path bottlenecks. For large/full-repo audits, run parent-owned baseline scans ${SHARED_BASELINE_SCAN_CONTRACT}, read-only \`EXPLAIN\`/\`EXPLAIN QUERY PLAN\` probes (when DB queries exist), and an initial Pass 1 serial benchmark capture before spawning parallel read-only subagents partitioned by architectural domain. For focused modules (\`<= 20\` source files), audit directly without domain subagents. In multi-pass loops, run only targeted tests on intermediate passes and defer full suites and final benchmarks until after the final converged pass.
${languageSection}
   ${buildSubagentProtocolGuidance('performance')}
   - **Mandatory Deep-Performance Gates (Always Run)**:
     1. **SQLite Query Plan, Virtual Table Join Order & Bind Bounds Audit** *(apply when SQL/SQLite is present; language/ORM specifics in \`memory://help/audit/{lang}\`)*:
        - *Plans & PRAGMAs*: Run \`EXPLAIN QUERY PLAN\` pre- and post-\`ANALYZE\` on skewed multi-tenant data before proposing index drops, plus \`EXPLAIN\` bytecode on \`DELETE FROM <parent>\` to catch unindexed FK child scans. Verify startup \`PRAGMA\` order (\`busy_timeout\` -> \`journal_mode\` -> \`synchronous\` -> \`cache_size\`), \`user_version\` fast-paths, and post-migration \`PRAGMA optimize\`.
        - *Joins, CTEs & sorts*: Ensure virtual tables (FTS5/vector) and anchor/edge joins drive outer loops; align partial indexes with unwrapped predicates; eliminate \`USE TEMP B-TREE FOR ORDER BY\`/\`DISTINCT\` on \`LIMIT\` queries (deferring wide \`TEXT\`/\`BLOB\` and snippet/highlight calls post-\`LIMIT\` via \`top_ids\` CTEs; avoid forcing \`AS MATERIALIZED\` on single-ref join CTEs before \`LIMIT\`). Mark multi-ref CTEs \`AS MATERIALIZED\`, replace \`MULTI-INDEX OR\`/uncorrelated \`IN (SELECT ...)\`/sorting \`CASE WHEN EXISTS\` inversions with \`UNION\`/\`JOIN\`/\`EXISTS\`, keep predicates SARGable, bucket \`IN (...)\` binds (\`<= 500\`, \`<= 240\`/side on dual \`OR ... IN\`), use narrow projections/\`LIMIT 1\`/targeted \`UPDATE\`, and always close/check SQL cursors.
     2. **N+1 Query, Transaction & Post-Limit Hydration Audit**:
        - *Loops & scope*: Cache resolved auth/RBAC/tenant scope once per request/batch ahead of loops. Flag DB/ORM/vector/network lookups inside loops, batch inserts re-selecting hydrated rows, post-create child queries on fresh parents, redundant \`COUNT(*)\`, expensive embeddings/KNN when deterministic hits exist, omitted fast-path skip flags, exhaustive pagination without early cutoff, and nested \`SAVEPOINT\` churn inside active transactions.
        - *Hydration*: Defer heavy aggregations and multi-signal scoring to progressive/post-\`LIMIT\` hydration and deduplicate in-flight cache/embedding fills.
     3. **Serialization, Allocation, Cache Validation & Syscall Redundancy Audit**:
        - *Encoding & memory*: Flag duplicate encode-decode passes, unguarded full-serialization byte-length probes, catalog-vs-payload scan inversions, unnecessary key-array allocations when checking known keys, variadic typed-array spreads, quadratic loop allocations (language idioms in \`memory://help/audit/{lang}\`), unbuffered stream scans, and small slices pinning large buffers.
        - *Syscalls & caches*: Flag paired \`stat\`/\`exists\` -> \`open\`/\`read\` double syscalls (prefer single-open \`O_NOFOLLOW\` + \`fstat\`), uncached \`realpath\`/config reads lacking TTL + \`(mtime, size)\`, unbounded caches on user keys, heavy AST/bundle leaks into CLI/worker entrypoints, and unguarded debug formatting in hot loops.
     4. **Compilation, Reflection, Proxy & Single-Pass Lexer Audit**:
        - *Hoisting & dispatch*: Hoist regexes, schema/validator builders, collators, and formatters out of hot loops. Flag per-request VM/template compilation, reflection/dynamic dispatch on critical paths, eager materialization of lazy proxies/iterators, reference-identity cache loss across clones, and unmet immutability/frozen-object guards (language specifics in \`memory://help/audit/{lang}\`).
        - *Lexers*: Replace large-alternation regexes and naive pre-screens with single-pass $O(N)$ token scans + sets, parsing identical CLI/SQL/shell inputs once into a shared typed IR.
     5. **Async/Concurrency Waterfall & I/O Batching Audit**:
        - *Concurrency*: Parallelize independent I/O and subprocess/API probes with bounded concurrency (never unbounded fan-out). Ban blocking sync calls inside async handlers (language idioms in \`memory://help/audit/{lang}\`).
        - *Pooling & locks*: Flag caches missing negative \`null\`/\`[]\` entries, per-path N+1 subprocess spawns, unclosed/undrained HTTP response bodies breaking keep-alive pooling, and coarse locks held across network/disk I/O.
     6. **Benchmark Suite Realism & Contamination Audit**:
        - *Isolation*: Require serial, isolated benchmark runs with quiet logging and post-seed planner stats (per-language tools and flags in \`memory://help/audit/{lang}\`).
        - *Validity*: Verify real source imports, realistic cardinality, warm-up before sampling, dispersion reporting (\`median\`/\`mean\`, \`CV%\`/\`p\`-value), in-benchmark error assertions, fixture rotation against cache contamination, and temp cleanup.
   - **Severity Calibration & Intentional Architecture Guardrails**:
     - Require quantified evidence (\`EXPLAIN\`, asymptotic complexity, byte/allocation math, escape analysis, or serial benchmark delta) before marking **Critical** or **High** (zero Critical/High is valid; cold-path/CLI micro-allocations are **Moderate** or **Low**). In multi-pass loops, focus convergence on Critical, High, and Moderate findings; defer or skip Low-only polish passes.
     - Never parallelize sequential model/ONNX init; never replace deterministic state-machine lexers, typed IRs, declarative \`argv[]\` scanners, or standard URL/path parsers with fragile multi-token regexes; preserve schema validation, path/symlink confinement, transaction isolation, fencing, RBAC, and storage scope backstops.
2. **External Validation (Copilot — Opt-In)**: ${ctx.copilotInstruction}
3. Present findings table grouped by subsystem and severity with quantified latency/allocation impact, alongside ${buildClosedLoopProposalGuidance('adversarial-audit-performance')}
4. Await approval before applying fixes. Diagnostic scans are part of the audit; do not edit project files or add an audit plan file to the repository until the user approves the plan.
5. After approval, apply fixes in phased stages, update or prune adjacent comments/JSDoc/docstrings (adding concise \`[INTENT]\`/\`[INVARIANT]\`/\`[BOUNDARY]\`/\`[SIDE-EFFECT]\` AOC notes where needed, keeping public/vendored files path-neutral and files \`<= 500\` lines), run the target language's sequential linter, type/compiler check, and—on single-pass fixes or after the final converged pass—serial benchmark suite (running only targeted tests between intermediate passes). Compare before and after telemetry. If fixes modify \`>= 3\` source files or \`>= 100\` source lines (or touch schemas/auth/sandboxes), run one parallel changed-file pass of the other 3 Big Four axes (\`Critical\`/\`High\`/\`Moderate\` only, no recursive cascade) before final commit. ${buildClosedLoopApplySentence()}
${buildAuditCommitAndRunStep(6, 'performance')}

${ctx.priorAuditSection}`
}

export function getPerformanceAuditPromptDefinition(): InternalPromptDef {
    return buildAuditPromptDefinition({
        name: 'adversarial-audit-performance',
        description:
            'Multi-pass adversarial performance audit across TypeScript/JS, Python, PowerShell, Go, and Rust (query plans, N+1, allocations, async/concurrency bottlenecks, benchmarks). Optional parameters: target, language, copilot, workspace_id, project_number',
        tag: 'performance-audit',
        heading: 'Prior performance audits',
        copilotCommand: (t) =>
            `gh copilot -- -p "Perform a performance audit on ${t} looking for N+1 queries, unnecessary allocations, contention, and hot-path bottlenecks." --allow-all`,
        body: (ctx) => buildPerformanceAuditBody(ctx),
    })
}
