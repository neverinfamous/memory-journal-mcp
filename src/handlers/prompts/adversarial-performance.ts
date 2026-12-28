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
    buildUnifiedCrossAxisSentence,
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

1. Perform a multi-pass performance audit looking for N+1 queries, unnecessary allocations, query-plan regressions, blocking-in-async stalls, contention, and hot-path bottlenecks.
   - *Large/full-repo audits*: Run parent-owned baseline scans (${SHARED_BASELINE_SCAN_CONTRACT}).
     - *DB & benchmark baseline*: Capture read-only \`EXPLAIN\`/\`EXPLAIN QUERY PLAN\` probes (when DB queries exist) and an initial Pass 1 serial benchmark baseline.
   - *Partitioning & convergence*: Spawn parallel read-only subagents across file-bounded **partitions**; in multi-pass loops, \`3\` consecutive passes with \`0\` open findings [\`3/3\`] mark a partition permanently passed (unfixed \`Low\` keeps \`recordAuditRun\` at \`'findings_open'\`).
   - *Focused scope & test deferral*: For focused modules (\`<= 20\` source files), audit directly without partition subagents. In multi-pass loops, run only targeted tests on intermediate passes and defer full suites and final benchmarks until after the final converged pass.
${languageSection}
   ${buildSubagentProtocolGuidance('performance', '   ')}
   - **Mandatory Deep-Performance Gates (Always Run)**:
     1. **SQLite Query Plan, Virtual Table Join Order & Bind Bounds Audit** *(apply when SQL/SQLite is present; language/ORM specifics in \`memory://help/audit/{lang}\`)*:
        - *Plans & PRAGMAs*: Run \`EXPLAIN QUERY PLAN\` pre- and post-\`ANALYZE\` on skewed multi-tenant data before proposing index drops, plus \`EXPLAIN\` bytecode on \`DELETE FROM <parent>\` to catch unindexed FK child scans. Verify startup \`PRAGMA\` order (\`busy_timeout\` -> \`journal_mode\` -> \`synchronous\` -> \`cache_size\`), \`user_version\` fast-paths, and post-migration \`PRAGMA optimize\`.
        - *Joins & sorts*: Ensure virtual tables (FTS5/vector) and anchor/edge joins drive outer loops; align partial indexes with unwrapped predicates; eliminate \`USE TEMP B-TREE FOR ORDER BY\`/\`DISTINCT\` on \`LIMIT\` queries (defer wide \`TEXT\`/\`BLOB\` and snippet/highlight calls post-\`LIMIT\` via \`top_ids\` CTEs; avoid \`AS MATERIALIZED\` on single-ref join CTEs before \`LIMIT\`).
        - *CTEs & binds*: Mark multi-ref CTEs \`AS MATERIALIZED\`, replace \`MULTI-INDEX OR\`/uncorrelated \`IN (SELECT ...)\`/sorting \`CASE WHEN EXISTS\` inversions with \`UNION\`/\`JOIN\`/\`EXISTS\`, keep predicates SARGable, bucket \`IN (...)\` binds (\`<= 500\`, \`<= 240\`/side on dual \`OR ... IN\`), use narrow projections/\`LIMIT 1\`/targeted \`UPDATE\`, and close SQL cursors.
     2. **N+1 Query, Transaction & Post-Limit Hydration Audit**:
        - *Loops & scope*:
          - Cache resolved auth/RBAC/tenant scope once per request/batch ahead of loops. Flag DB/ORM/vector/network lookups in loops, batch inserts re-selecting hydrated rows, and post-create child queries on fresh parents.
          - Flag redundant \`COUNT(*)\`, expensive embeddings/KNN when deterministic hits exist, omitted fast-path skip flags, exhaustive pagination without early cutoff, and nested \`SAVEPOINT\` churn inside active transactions.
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
     - Require quantified evidence (\`EXPLAIN\`, asymptotic complexity, byte/allocation math, escape analysis, or serial benchmark delta) before marking **Critical** or **High** (zero Critical/High is valid; cold-path/CLI micro-allocations are **Moderate** or **Low**).
     - *Remediation default*: Default to fixing **Critical**, **High**, and **Moderate** findings only (ignoring **Low** by default, while always presenting **Low** findings and offering the user the choice to fix **Low** issues at approval).
     - Never parallelize sequential model/ONNX init; never replace deterministic state-machine lexers, typed IRs, declarative \`argv[]\` scanners, or standard URL/path parsers with fragile multi-token regexes; preserve schema validation, path/symlink confinement, transaction isolation, fencing, RBAC, and storage scope backstops.
2. **External Validation (Copilot — Opt-In)**: ${ctx.copilotInstruction}
3. Present findings table grouped by partition and severity with quantified latency/allocation impact, alongside ${buildClosedLoopProposalGuidance('adversarial-audit-performance')}
4. Await approval before applying fixes. Diagnostic scans are part of the audit; do NOT run read-only \`lint\`, \`typecheck\`, \`test\`, or \`build\` during audit passes; do not edit project files or add an audit plan file to the repository until the user approves the plan.
5. After approval, apply fixes in phased stages:
   - *Hygiene & checks*: update or prune adjacent comments/JSDoc/docstrings (\`[INTENT]\`/\`[INVARIANT]\`/\`[BOUNDARY]\`/\`[SIDE-EFFECT]\`; path-neutral public/vendored files; \`<= 500\` lines). Run sequential linter, type/compiler check, and—on single-pass fixes or after \`3/3\` convergence—serial benchmark suite (targeted tests between passes), comparing before/after telemetry.
   - *Cross-axis guard*: ${buildUnifiedCrossAxisSentence()}
   - ${buildClosedLoopApplySentence()}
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
