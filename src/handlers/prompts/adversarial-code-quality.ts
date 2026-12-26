/**
 * Memory Journal MCP Server - `adversarial-audit-code-quality` prompt definition.
 * [INTENT] Portable, repo-neutral code quality audit prompt pairing 11 universal detectors and
 * polyglot file-size/complexity scans with modular `memory://help/audit/{lang}` language profiles.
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
import {
    POLYGLOT_SCAN_METHOD_1,
    TEMP_SCRIPT_CLEANUP,
    TEMP_SCRIPT_EXECUTION,
} from './adversarial-scan-snippets.js'
import { buildAuditLanguageSection } from './language-profiles/index.js'

export const CODE_QUALITY_PROMPT_REVISION = AUDIT_PROMPT_REVISION

const DETECTORS = `     1. **Silent Error / Catch Block Detector**: Inspect error handlers in production source (language-specific forms in \`memory://help/audit/{lang}\`). Flag handlers that neither log, rethrow/propagate, nor return structured errors. Quote handler; ignore documented cleanup fallbacks.
     2. **Cross-Platform Path & OS Boundary Detector**:
        - Flag prefix checks without separator boundaries, hardcoded path separators, root-replacing joins, blank paths collapsing to CWD, and case-sensitive guards on case-insensitive OSes.
        - Flag percent-decoded vs raw symlink-check mismatches and missing Win32 reserved-device/trailing-dot/UNC/ADS rejections. Ignore URLs, globs, SQL slashes, and \`owner/repo\` slugs.
     3. **Cognitive Complexity, Nesting & Bundle Graph Scan (parent-owned)**:
        - *Thresholds*: Flag functions > 80 lines or nesting > 4 across non-test source (counting \`else if\`/\`elif\` & chained ternaries as 1; exempting outer registration wrappers in \`exemptedOver80\` while measuring inner closures).
        - *Scratch execution*: ${TEMP_SCRIPT_EXECUTION} per \`memory://help/audit/{lang}\`.
        - *Cleanup*: ${TEMP_SCRIPT_CLEANUP}.
        - *Output & bundle check*: Print \`COMPLEXITY_OK files=<n> over80=<n> nestgt4=<n> exemptedOver80=<n>\`. When bundled workers exist, verify AST imports pull no host-only modules or CJS \`__require\` shims.
     4. **Schema / CLI / URI-to-Handler Parameter Drift Check**:
        - *Validation & coercion*: Every schema property, CLI flag, and URI param must be strictly validated and consumed (or forwarded). Flag loose numeric/boolean coercion (hex/exponent/negative IDs vs positive safe integers, string-boolean traps, lossy casts) and blank path flags widening to repo root/CWD.
        - *Defaults, presence & drift*: Flag defaults masking promoted aliases, presence checks missing explicit-undefined/\`None\`, throwing inside schema preprocessors, unknown-field leaks, and falsy-coalescing storage drift. Quote schema/flag and handler read.
     5. **Uncleaned Timer, Listener, Descriptor & Subprocess Detector**: Flag timers, watchers, file/dir handles, HTTP bodies, DB cursors/rows, background tasks, and listeners lacking teardown (\`finally\`/scoped cleanup, unref, cancel, single-settlement error guards). Flag parallel subprocess/task waits that leak siblings on early error instead of settling/cancelling all children.
     6. **Type-Safety & Unsafe Escape-Hatch Detector**: Flag untyped escape hatches, unguarded casts, non-test panic vectors, and bare linter/type-checker suppressions lacking rationale (language-specific forms in \`memory://help/audit/{lang}\`).
     7. **Fuzzy Dispatch & Structural Parsing Over Fragile Regex**:
        - *Exact dispatch*: Flag substring/prefix checks on method/tool names or route/URI prefixes lacking exact or delimiter boundaries (prefer exact maps, sets, or \`switch\`/\`match\`).
        - *Structural parsers*: Flag multi-token/nested regexes over CLI flags (\`argv.join(' ')\`), shell quoting, SQL/JS/JSON/YAML/Markdown, URLs, or paths — require option-arity \`argv[]\` scanners (honoring POSIX \`--\`), single-pass $O(N)$ lexers + typed IRs, AST parsers, or native URL/path APIs.
        - *Regex index & prefilter hygiene*: Flag regex capture-group vs \`.slice()\` index mismatches on date/token parsers (e.g., dropping leading fractional digits), and fast-path prefilter regexes that are not a strict superset of every downstream lexer/matcher branch.
        - *Stale flags & spread args*: Flag pre-normalization flags not invalidated when downstream healers/interceptors mutate args or unwrap wrappers, and positional-argument guards (\`arg[1]\`/\`arg[2]\`) that do not fail closed on leading spread arguments (\`...args\`).
        - *Lookahead & paired-scanner parity*: Require dual-lexer lookahead scanners to reuse the primary lexer's quote/subshell state helpers (avoiding ad-hoc subsets that desync), and paired \`argv\` flag-scanning loops over the same token array to share identical \`--\` termination semantics.
     8. **Accepted-but-Ignored Parameters**: Flag schema/CLI/URI parameters dropped in normalization shims, allowlist copies, or delegators, shadowed by config defaults ahead of explicit CLI/env provenance, or omitted on batch/fallback paths. Verify \`limit + 1\` pagination lookahead and ensure shared fetches preserve downstream accuracy.
     9. **False Success & Truncated Decisions**:
        - *Dropped side effects*: Flag \`success: true\` (or exit \`0\` / \`[]\` fallback) after skipped ops or dropped side effects (pre-authz reads, blank paths opening temp files, catches returning success, ignored writable close errors, hard exits bypassing teardown).
        - *Integrity & truncation*:
          - Flag unfrozen read-only shims, prototype-unsafe dynamic maps, uncapped serializer cycles/depth, and truncate-before-redact ordering (always redact secrets/SQL literals before slicing).
          - Flag null-body HTTP statuses (\`204\`/\`205\`/\`304\`) passed with non-null bodies, unguarded HTTP response construction inside async event/callback handlers, or post-fetch filtering over a capped query deciding counts/status without continuing or failing closed.
    10. **Sentinel Scope & Project/Workspace Isolation**:
        - *Explicit sentinels*: Phrase findings in the target's terms. Distinguish explicit sentinels (\`'default'\`, \`'*'\`) from omitted scope: never rewrite an explicit sentinel via CWD, env, or prose heuristics on writes.
        - *Fail-closed parity*: Reject mismatched \`(workspace_id, project_number)\` fail-closed across ingress, dispatch, batch/move, nested executors, CLI, and storage; isolate per-request async state; iterate batch arrays in authz; enforce scope/RBAC parity on secondary paths.
    11. **Safety Gate**:
        - *Destructive Ops, Locks & Transactions*: Flag catches continuing destructive ops after errors (failed backup before prune/restore). Require immediate write transactions around migrations and read-then-write mutations, plus PID-liveness + exclusive lock-file creation (distinguishing binary VCS lockfiles like \`.git/index.lock\` mtime healing from PID lockfiles).
        - *SQLite Safety & Queries*: Require fail-closed WAL checkpoints (\`busy===0\`) + integrity/foreign-key checks on SQLite restores, \`:memory:\` backup guards, deterministic query tie-breakers, \`IN (...)\` bind bucketing (\`<= 500\`), qualified subquery outer cols, and graph self-loop exclusions.
        - *Filesystem Imports & Modes*: Require symlink-safe imports and restrictive file/dir modes (\`0o600\`/\`0o700\`).`

function buildCodeQualityBody(ctx: AuditPromptBodyContext): string {
    const languageSection = buildAuditLanguageSection('code-quality', ctx.language, ctx.rawTarget)
    return `# Adversarial Code Quality Audit
${buildSharedAuditPreamble(ctx.target, 'file or module')}

1. Scan the target for dead code, duplication, type/memory safety, magic values, complexity, boundary validation, resource leaks, unused exports, unhandled async/concurrent failures, and shared-state pollution:
${languageSection}
   - **Evidence & Low-Severity Rules**: File dead code, duplication, magic values, unused exports, and unawaited/untracked tasks only when quoted (**Low**).
   - **Orchestration Order**:
     - *Focused scopes (\`<= 20\` source files)*: Audit directly without subagents and scope \`SCAN_OK\`/\`COMPLEXITY_OK\` to touched files.
     - *Large/full-repo audits*: Run Step 2 (\`SCAN_OK\`) and parent-owned Detector 3 (\`COMPLEXITY_OK\`) first, then split into file-bounded **partitions** across parallel read-only subagents (passing \`SCAN_OK\`, watch-list files, active language gates, and parent conversation ID). Parent runs any skipped detector and merges duplicate patterns.
       - *Convergence*: In multi-pass loops, \`3\` consecutive passes with \`0\` open findings [\`3/3\`] mark a partition permanently passed; unfixed \`Low\` keeps \`recordAuditRun\` at \`'findings_open'\`.
   ${buildSubagentProtocolGuidance('code', '   ')}
   - **Severity Calibration**:
     - *Levels*:
       - Unblocked cross-workspace mutation or authz bypass past storage backstops is **Critical**.
       - Wrong-tool dispatch, false success, dropped isolation/panic/race reaching execution without backstop rejection, file > 500 lines, or destructive restore/backup race is **High**; upstream defense-in-depth cleanup (or unexecutable template drift) is **Moderate** or **Low**.
     - *Caps & tracking*: Cap parent table at 12 Moderate, 8 Low (never cap Critical/High). Record opened directories and clean detectors.
     - *Remediation default*: Default to fixing **Critical**, **High**, and **Moderate** findings only (ignoring **Low** by default, while always presenting **Low** findings and offering the user the choice to fix **Low** issues at approval).
   - **Mandatory Deep-Quality Detectors**: Run all 11 detectors on every audit (Detector 3 by parent only).
${DETECTORS}
2. **Scan for files exceeding 500 lines**:
   - *Canonical roots*: Scan \`src\`, \`cmd\`, \`internal\`, \`pkg\`, \`crates\`, \`app\`, \`apps\`, \`packages\`, \`components\`, \`lib\`, \`workers\`, \`scripts\`, \`skills\`, and non-test helpers in \`tests\` (or top-level non-hidden/non-skipped dirs when absent; scope to \`target\` when it names a specific dir).
   - *Exclusions*: Skip test files (\`*.test.*\`, \`*.spec.*\`, \`*.bench.*\`, \`*.d.ts\`, \`*_test.go\`, \`*.pb.go\`, \`*_gen.go\`, \`test_*.py\`, \`*_test.py\`, \`conftest.py\`, \`*.Tests.ps1\`, \`*.Specs.ps1\`, \`tests/**/*.rs\`) and vendored/cache/build trees before descending.
   - *Output*: Print \`SCAN_OK scanned=<n> over500=<n>\` plus \`WATCH <lines> <path>\` for 451–500 line files (\`scanned=0\` is a failure).
   - **Canonical Scan (Native PowerShell)**:
${POLYGLOT_SCAN_METHOD_1}
   - **POSIX fallback**: On hosts without PowerShell, run an equivalent scratch Node/Bun/Python file-walk script (written to a temporary directory outside the repository and removed in a cleanup trap/finally block) with the same directory/test exclusions, deleting the scratch file once \`SCAN_OK\` is recorded.

> [!IMPORTANT]
> **High Priority — File Size**: Any file > 500 lines is **High**. Files of 451–500 lines, function length, and nesting are appendix-only watch items unless nesting hides a defect. Do NOT refactor automatically — await approval.

3. Group findings by category and severity (**Critical**, **High**, **Moderate**, **Low**).
4. **External Validation (Copilot — Opt-In)**: ${ctx.copilotInstruction}
5. Present the findings table alongside the closed-loop proposals below and await approval:
   - ${buildClosedLoopProposalGuidance('adversarial-audit-code-quality')}
   - Whenever a planned fix touches a watch-list file \`>= 470\` lines, include a helper extraction (or Rust \`tests.rs\` submodule split) in the plan.
   - Do NOT run read-only \`lint\`, \`typecheck\`, \`test\`, or \`build\` during audit passes — validation runs only after changes. **CRITICAL**: Do not edit files, add an audit plan file to the repository, or commit until the user approves the plan in chat.
6. After approval:
   - *Fix & hygiene*: Fix critical issues first; replace brittle multi-token regexes with lexers/IRs, declarative \`argv[]\` scanners, or AST/standard parsers; update or prune adjacent comments/JSDoc/docstrings (adding concise \`[INTENT]\`/\`[INVARIANT]\`/\`[BOUNDARY]\`/\`[SIDE-EFFECT]\` AOC notes where needed, keeping public/vendored files path-neutral and files \`<= 500\` lines).
   - *Validation*: Run the target language's sequential formatter/linter, type/compiler check, and targeted tests covering changed code (deferring full unit/E2E suites in multi-pass loops until after three consecutive clean passes [\`3/3\`]).
   - *Cross-axis guard*: ${buildUnifiedCrossAxisSentence()}
   - *Closed-loop wrap-up*: ${buildClosedLoopApplySentence()}
${buildAuditCommitAndRunStep(7, 'code-quality')}

${ctx.priorAuditSection}`
}

export function getCodeQualityAuditPromptDefinition(): InternalPromptDef {
    return buildAuditPromptDefinition({
        name: 'adversarial-audit-code-quality',
        description:
            'Multi-pass adversarial code quality audit across TypeScript/JS, Python, PowerShell, Go, and Rust (dead code, type/memory safety, silent failures, workspace isolation, complexity, file size). Optional parameters: target, language, copilot, workspace_id, project_number',
        tag: 'code-quality-audit',
        heading: 'Prior code-quality audits',
        copilotCommand: (copilotTarget) =>
            `gh copilot -- -p "Perform an exhaustive code quality audit on ${copilotTarget}. Focus on dead code, duplication, type safety, error handling, resource leaks, and anti-patterns." --allow-all`,
        body: (ctx) => buildCodeQualityBody(ctx),
    })
}
