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
   ${buildSubagentProtocolGuidance('code')}
   - **Mandatory Deep-Performance Gates (Always Run)**:
     1. **SQLite Query Plan, Virtual Table Join Order & Bind Bounds Audit** *(apply SQLite specifics when SQLite is present; apply equivalent \`EXPLAIN\`, covering-index, SARGable-predicate, narrow-projection, and bind-limit rules on PostgreSQL/MySQL/ORMs)*: Run \`EXPLAIN QUERY PLAN\` pre- and post-\`ANALYZE\` on skewed multi-tenant data before proposing index drops, plus \`EXPLAIN\` VM bytecode on \`DELETE FROM <parent>\` to catch unindexed FK child-table scans (\`ON DELETE SET NULL\`/\`CASCADE\`). Verify startup \`PRAGMA\` order (\`busy_timeout\` -> \`journal_mode\` -> \`synchronous\` -> \`cache_size\`), \`PRAGMA user_version\` fast-paths, and post-migration \`PRAGMA optimize\`. Ensure virtual tables (FTS5/vector) and anchor/edge joins drive outer loops, pair inequality partial indexes (\`WHERE col != 'none'\`) with unwrapped \`col = ? AND col != 'none'\` guards, eliminate \`USE TEMP B-TREE FOR ORDER BY\`/\`DISTINCT\` on \`ORDER BY ... DESC, id DESC LIMIT ?\` (deferring wide \`TEXT\`/\`BLOB\`, geometry WKT, and FTS5 \`snippet()\`/\`highlight()\` post-\`LIMIT\` via \`top_ids\` CTEs, and never forcing \`AS MATERIALIZED\` on single-ref Cartesian/join CTEs before \`LIMIT\`), replace \`ORDER BY CASE WHEN EXISTS (...)\` driving-table inversions and \`MULTI-INDEX OR\` full scans with covering CTEs / \`UNION\` branches, mark multi-ref CTEs \`AS MATERIALIZED\`, replace uncorrelated \`IN (SELECT ...)\` with \`JOIN\`/\`EXISTS\`, keep predicates SARGable, bucket \`IN (...)\` binds (\`<= 500\`, \`<= 240\`/side on dual \`OR ... IN\`), and replace \`SELECT *\` / full-row \`INSERT OR REPLACE\` with narrow projections, \`LIMIT 1\`, and targeted \`UPDATE\`, and always closing/checking SQL rows/cursors; flag per-row catalog \`stat()\`/size lookups pre-\`LIMIT\` & \`role_table_grants\` N+1.
     2. **N+1 Query, Transaction & Post-Limit Hydration Audit**: Cache resolved auth/RBAC/tenant scope once per request/batch ahead of loops. Flag DB/ORM/vector/network lookups inside loops (including sequential-helper loops), batch inserts discarding hydrated rows to re-select, post-create child queries on freshly inserted parent rows, redundant \`COUNT(*)\` when count/\`LIMIT 1\` is known, expensive async embeddings/KNN computed when deterministic hits exist, omitted optional \`skip*\` fast-path flags, exhaustive pagination without early cutoff, and nested \`SAVEPOINT\` churn when already inside a transaction. Defer heavy aggregations and multi-signal scoring to progressive chunk hydration / post-\`LIMIT\` hydration and deduplicate in-flight cache/embedding fills.
     3. **Serialization, Allocation, Cache Validation & Syscall Redundancy Audit**: Trace payloads end-to-end. Flag duplicate JSON/model encode-decode passes (\`JSON.stringify\`/\`parse\`, Pydantic \`model_dump\`+\`dumps\`, \`serde_json::Value\` double-walks), unguarded full-serialization byte-length probes, catalog-vs-payload scan inversions, \`Object.getOwnPropertyNames().some(...)\` array allocations when checking known keys (\`Object.hasOwn\`), variadic \`String.fromCharCode(...typedArray)\` spreads (use \`Buffer.from(...).toString('utf16le')\`/\`TextDecoder\`), quadratic loop allocations (PowerShell \`$arr +=\`, Python \`+=\`, Go/Rust loops missing capacity, Rust \`.clone()\`s, V8 \`delete\`), unbuffered stream scans, small slices pinning large buffers, paired \`lstat\`/\`existsSync\` -> \`readFile\`/\`open\` syscalls (single-open \`O_NOFOLLOW\` + \`fstat\`), uncached \`realpath\`/config reads lacking TTL + \`(mtime, size)\`, unbounded LRU caches on user keys, AST bundle leaks into CLI/worker entrypoints, and unguarded debug formatting in hot loops.
     4. **Compilation, Reflection, Proxy & Single-Pass Lexer Audit**: Hoist regexes, schema/validator builders, collators, and formatters out of hot loops. Flag per-request VM/template compilation, unguarded C++ \`node:util/types\` checks lacking internal-slot fast-paths (\`Array.isArray\`, \`ArrayBuffer.isView\`, \`utilTypes.isBoxedPrimitive\`), reflection/dynamic dispatch on critical paths, eager materialization of lazy proxies/iterators (\`Object.keys()\` on \`Proxy\`, redundant Rust \`.collect::<Vec<_>>()\`), \`WeakMap\` identity loss across clones or unmet \`Object.isFrozen\` guards, naive \`.includes('|')\` pre-screens, large-alternation regexes replaceable by single-pass token scans + \`ReadonlySet\`, and repeated re-tokenization of identical CLI/SQL/shell inputs (parse once into a shared $O(N)$ token stream / IR).
     5. **Async/Concurrency Waterfall & I/O Batching Audit**: Parallelize independent I/O and subprocess/API probes with bounded concurrency (\`Promise.allSettled\`, \`asyncio.TaskGroup\`, Go \`errgroup.SetLimit\`, bounded \`tokio\` semaphores—never unbounded fan-out). Ban event-loop blocking inside async functions (Node \`fs.*Sync\`/\`execFileSync\`/\`execSync\`, sync native addon constructors, Python sync \`requests\`/\`open\`/\`time.sleep\`, Rust \`std::fs\`/\`std::sync::Mutex\` across \`.await\`). Flag caches missing negative \`null\`/\`[]\` entries, per-path N+1 \`git\`/subprocess spawns, unclosed/undrained HTTP response bodies breaking keep-alive pooling, and coarse locks held across network/disk I/O.
     6. **Benchmark Suite Realism & Contamination Audit**: Require serial, isolated benchmark runs (Vitest \`--no-file-parallelism\` with \`logger.setLevel('error')\` and post-seed \`PRAGMA optimize\`/\`ANALYZE\`; Go \`b.Loop()\` + \`-benchmem -count=10\` + \`benchstat\`; Rust \`criterion\`/\`divan\` + \`black_box\`; Python \`pytest-benchmark\`/Tachyon). Verify real source imports (no synthetic stubs), realistic cardinality, warm-up before sampling, dispersion reporting (\`median\`/\`mean\`, \`CV%\`/\`p\`-value), in-benchmark error assertions, pre-allocated fixture rotation against \`WeakSet\`/LRU cache contamination, and temp cleanup.
   - **Severity Calibration & Intentional Architecture Guardrails**:
     - Require quantified evidence (\`EXPLAIN\`, asymptotic complexity, byte/allocation math, escape analysis, or serial benchmark delta) before marking **Critical** or **High** (zero Critical/High is valid; cold-path/CLI micro-allocations are **Moderate** or **Low**).
     - Never parallelize sequential model/ONNX init; never replace deterministic state-machine lexers, typed IRs, declarative \`argv[]\` scanners, or standard URL/path parsers with fragile multi-token regexes; preserve schema validation, path/symlink confinement, transaction isolation, fencing, RBAC, and storage scope backstops.
2. **External Validation (Copilot — Opt-In)**: ${ctx.copilotInstruction}
3. Present findings table grouped by subsystem and severity with quantified latency/allocation impact, alongside ${buildClosedLoopProposalGuidance('adversarial-audit-performance')}
4. Await approval before applying fixes. Diagnostic scans are part of the audit; do not edit project files until the user approves the plan.
5. After approval, apply fixes in phased stages, update or prune adjacent comments/JSDoc/docstrings (adding concise \`[INTENT]\`/\`[INVARIANT]\`/\`[BOUNDARY]\`/\`[SIDE-EFFECT]\` AOC notes where needed, keeping public/vendored files path-neutral and files \`<= 500\` lines), run the target language's sequential linter, type/compiler check, and—on single-pass fixes or after the final converged pass—serial benchmark suite (running only targeted tests between intermediate passes). Compare before and after telemetry. ${buildClosedLoopApplySentence()}
${buildAuditCommitAndRunStep(6, 'performance')}

If the Prior performance audits section below resolved to \`default\` or a fallback workspace not matching the target repo, query once by tag \`performance-audit\` in \`readonly: true\` mode for the target repo's registered \`workspace_id\` and \`project_number\`.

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
