/**
 * Memory Journal MCP Server - `adversarial-audit-performance` prompt definition.
 * [INTENT] Portable, repo-neutral performance audit prompt covering SQLite query plans,
 * N+1/hydration, serialization/caches, sandbox/schema hot paths, async I/O, and benchmarks.
 */

import type { InternalPromptDef } from './index.js'
import {
    AUDIT_PROMPT_REVISION,
    buildAuditPromptDefinition,
    buildClosedLoopApplySentence,
    buildClosedLoopProposalGuidance,
    buildSharedAuditPreamble,
} from './adversarial-audit-factory.js'
import { buildSubagentProtocolGuidance } from './adversarial-helpers.js'

export const PERFORMANCE_PROMPT_REVISION = AUDIT_PROMPT_REVISION

function buildPerformanceAuditBody(
    target: string,
    copilotInstruction: string,
    priorAuditSection: string
): string {
    return `# Adversarial Performance Audit
${buildSharedAuditPreamble(target, 'file or module')}

1. Perform a multi-pass performance audit looking for N+1 queries, unnecessary allocations, query-plan regressions, and hot-path bottlenecks. For large/full-repo audits, run parent-owned baseline scans (\`SCAN_OK\`, \`COMPLEXITY_OK\`), read-only \`EXPLAIN QUERY PLAN\` probes, and an initial Pass 1 benchmark capture before spawning parallel read-only subagents partitioned by architectural domain. For focused modules (\`<= 20\` source files), audit directly without domain subagents. In multi-pass iterative audit loops, run only targeted tests covering changed code on intermediate passes and defer full unit/E2E suites and final benchmarks until after the final converged pass.
   ${buildSubagentProtocolGuidance()}
   - **Mandatory Deep-Performance Gates (Always Run)**:
     1. **SQLite Query Plan, Virtual Table Join Order & Bind Bounds Audit**: Inspect SQLite queries (including FTS5 and vector virtual tables) with \`EXPLAIN QUERY PLAN\` pre- and post-\`ANALYZE\` on skewed multi-tenant datasets with minority nullable/boolean flags before proposing index drops. Verify ordered startup \`PRAGMA\`s (\`busy_timeout\` -> \`journal_mode\` -> \`synchronous\` -> \`cache_size\`), \`PRAGMA user_version\` DDL fast-paths, and \`PRAGMA optimize\` post-migration. Ensure virtual tables and anchor/edge self-joins drive outer loops, pair inequality partial indexes (\`WHERE col != 'none'\`) with unwrapped \`col = ? AND col != 'none'\` guards, and cover unscoped vs scoped \`ORDER BY ... DESC, id DESC LIMIT ?\` paths without \`USE TEMP B-TREE FOR ORDER BY\`/\`DISTINCT\` (deferring wide \`TEXT\`/\`BLOB\` columns and FTS5 \`snippet()\`/\`highlight()\` post-\`LIMIT\` via \`top_ids AS MATERIALIZED\`). Replace \`ORDER BY CASE WHEN EXISTS (...)\` driving-table inversions over sparse child tables with covering-index child CTEs + \`CROSS JOIN\`. Use \`UNION\` of single-range branches instead of \`SELECT DISTINCT ... WHERE (k = ? OR ...)\` when \`MULTI-INDEX OR\` flips to full index scans; annotate multi-referenced \`WITH\` CTEs with \`AS MATERIALIZED\`; hoist case-insensitive lookup exclusions into \`AS MATERIALIZED\` CTEs probing covering PK/index lookups instead of per-row \`CROSS JOIN\` scans; replace uncorrelated \`IN (SELECT ...)\` / \`NOT IN (SELECT ...)\` with \`INNER JOIN\` / correlated \`EXISTS\` / \`NOT EXISTS\`; keep predicates SARGable (or pair coarse SARGable bounds with \`julianday(...)\`); bucket \`IN (...)\` binds (\`<= 500\`, \`<= 240\` per side on dual \`OR ... IN\`, or \`json_each(?)\`); replace \`SELECT *\` and full-row \`INSERT OR REPLACE\` with narrow projections, \`LIMIT 1\` existence probes, and targeted \`UPDATE ... WHERE\`.
     2. **N+1 Query, Transaction & Post-Limit Hydration Audit**: Budget per-request auth/RBAC/scope query counts (cache resolved scope per batch ahead of hydration loops). Flag DB/vector/network lookups inside loops, batch inserts discarding already-hydrated rows to re-run \`SELECT ... WHERE id IN (...)\`, post-create hooks querying child tables for freshly inserted rows with zero children, stats helpers re-running \`COUNT(*)\` when count or \`LIMIT 1\` existence is known, pre-init capability flags evaluated before \`await initialize()\`, expensive async signals (embeddings, vector KNN) computed and discarded when deterministic matches already exist, callers omitting optional \`skip*\` fast-path flags when derived fields are discarded, and callers omitting optional prefetch maps. Defer heavy aggregations and multi-signal scoring to post-\`LIMIT\` progressive chunk hydration; share query-embedding LRU + in-flight deduplication; guard internal write helpers with \`db.inTransaction\` so only outer error-isolating blocks allocate \`SAVEPOINT\`s.
     3. **Serialization, Token Estimation, Config Cache & Interceptor Redundancy Audit**: Trace tool, resource, and worker payloads end-to-end. Flag duplicate \`JSON.stringify\`/\`JSON.parse\`, hot-path replacers disabling C++ fast serialization (prefer native \`JSON.stringify\` fast-path with \`catch\` fallback except on untrusted sandbox egress), unguarded \`Buffer.byteLength(JSON.stringify(x))\` probes on large payloads (use bounded recursive byte estimators), multi-pass sanitization missing cheap delimiter pre-checks, hot-path POJO \`delete\` mutations (V8 dictionary mode), unbuffered byte-by-byte stream parsing or O(\`N^2\`) \`lastIndexOf('\\n')\` rescans, retained \`SlicedString\`/\`RopeString\` references to large buffers, post-cache mutations silently invalidating \`WeakMap\` caches, paired \`fs.existsSync(p) && fs.statSync(p)\` or \`lstat\`/\`existsSync\` -> \`readFile\`/\`open\` double syscalls (prefer \`statSync(p, { throwIfNoEntry: false })\` or single-open \`O_NOFOLLOW\` + \`fstat\`), uncached \`realpathSync\`/config reads lacking bounded TTL + \`(mtimeMs, size)\` validation, AST bundle-graph leaks where lightweight CLI/worker bundles statically import heavy server/vector modules, repeated \`O(M*D)\` scans over \`Dirent[]\`, and \`Object.entries\`/\`Object.keys\` inside hot traversal/redaction loops (prefer \`for..in\` + \`Object.hasOwn\` and \`logger.isLevelEnabled('debug')\` guards).
     4. **Sandbox, Proxy, Context & Schema Compilation Audit**: Trace \`WeakMap\`/\`WeakSet\` object identity across producer-to-consumer boundaries (single-slot caches, ephemeral wrappers, and schema-validation clones dropping healing markers). Flag per-request \`new vm.Script\`, synchronous \`vm.createContext()\` + prototype freezing on critical paths, script/probe paths bypassing the script LRU, \`Object.keys()\`/\`Object.getOwnPropertyNames()\` on lazy \`Proxy\` bindings (eagerly materializing all wrappers), fresh-array getters defeating template reference equality, \`new RegExp\` or Zod \`z.object\`/\`z.record\` constructors inside loops/factories (hoist schemas, collators, regexes, and imported default-config constants locally to avoid ESM live-binding export-getter overhead), back-to-back relaxed + strict \`.parse()\` double-walks, catalog-vs-payload scan inversions iterating large static alias tables against small payloads, \`try/catch\` intrinsic brand checks on hot paths (use \`node:util/types\`), unmemoized per-request tool/resource/prompt builders, redundant \`AsyncLocalStorage.run()\` re-entry, large-alternation regex scans (\`LIST.join('|')\`) replaceable by linear token scan + \`ReadonlySet\`, and repeated re-tokenization of the same shell/SQL/CLI input across sequential interceptors (parse once into a shared lazy \`O(N)\` token stream / typed IR).
     5. **Async Waterfall & I/O Batching Audit**: Align sibling REST/list cache-key limits and \`exhaustive\` flags; flag full-entity queries used solely to read \`.id\`; parallelize independent post-create mutations and subprocess/API probes via bounded \`Promise.allSettled\`/\`Promise.all\`. Ban synchronous \`fs.*Sync\`/\`execFileSync\`/\`spawnSync\` on async handlers (use \`fs.promises\`, upfront dir pinning, and per-root static metadata caching) and shell-spawning \`execSync\`. Flag positive-only prefetch/API caches missing negative \`null\`/\`[]\` caching or input deduplication, duplicate repo/git subprocess probes (per-path N+1 \`git\` calls, eager probes before early-exit branches, or redundant single-item retries on environment failures), read-only paths opening SQLite before \`statSync\` existence checks, recursive \`async\` directory/batch loops pinning \`O(N)\` heap frames, and sequential \`await\` loops across independent network/git/filesystem work.
     6. **Benchmark Suite Realism & Contamination Audit**: Verify post-seed \`PRAGMA optimize\`/\`ANALYZE\`, \`--no-file-parallelism\`, steady-state cardinality, filtered-path and concurrent-burst coverage, zero Vitest export-getter warnings, pre-flight and in-callback success assertions with isolated per-iteration rate-limit identities, strict TS checking on benchmark files, temp DB cleanup, suppressed logger noise (runtime \`logger.setLevel('error')\`), multi-run median + dispersion (\`mean\`, \`min–max\`, \`CV%\`) after a full-size warm-up, GC isolation, and sub-ms inner-loop scaling (\`mean < 0.5 ms\`).
   - **Severity Calibration & Intentional Architecture Guardrails**:
     - Require quantified evidence (\`EXPLAIN QUERY PLAN\`, asymptotic complexity, byte/object math, or benchmark delta) before marking **Critical** or **High** (zero Critical/High is valid; cold-path/CLI micro-allocations are **Moderate** or **Low**).
     - Never parallelize sequential ONNX/model init; never replace deterministic state-machine lexers, typed IRs, \`util.parseArgs\`/declarative \`argv[]\` scanners, or \`new URL()\`/\`path.*\` parsers with fragile multi-token regexes; preserve dual-schema validation, symlink checks, error-isolating \`SAVEPOINT\`s, pre-fencing, RBAC, and storage scope checks.
2. **External Validation (Copilot — Opt-In)**: ${copilotInstruction}
3. Present findings table grouped by subsystem and severity with quantified latency/allocation impact, alongside ${buildClosedLoopProposalGuidance('adversarial-audit-performance')}
4. Await approval before applying fixes. Diagnostic scans are part of the audit; do not edit project files until the user approves the plan.
5. After approval, apply fixes in phased stages, update or prune adjacent comments/JSDoc (adding concise \`[INTENT]\`/\`[INVARIANT]\`/\`[BOUNDARY]\`/\`[SIDE-EFFECT]\` AOC notes where needed, keeping public/vendored files path-neutral and files \`<= 500\` lines), run lint, typecheck, and—on single-pass fixes or after the final converged pass—the target's benchmark command (running only targeted tests between passes in multi-pass loops). Compare before and after telemetry. ${buildClosedLoopApplySentence()}
6. Commit with the target repository's own commit helper when one exists. Do not add an audit plan file to the repository.
**Rule**: If you don't make changes, do not commit.

If the Prior performance audits section below resolved to \`default\` or a fallback workspace not matching the target repo, query once by tag \`performance-audit\` in \`readonly: true\` mode for the target repo's registered \`workspace_id\` and \`project_number\`.

${priorAuditSection}`
}

export function getPerformanceAuditPromptDefinition(): InternalPromptDef {
    return buildAuditPromptDefinition({
        name: 'adversarial-audit-performance',
        description:
            'Multi-pass adversarial performance audit (profiling, stress-testing) Optional parameters: target, copilot, workspace_id, project_number',
        tag: 'performance-audit',
        heading: 'Prior performance audits',
        copilotCommand: (t) =>
            `gh copilot -- -p "Perform a performance audit on ${t} looking for N+1 queries, unnecessary allocations, and hot-path bottlenecks." --allow-all`,
        body: ({ target, copilotInstruction, priorAuditSection }) =>
            buildPerformanceAuditBody(target, copilotInstruction, priorAuditSection),
    })
}
