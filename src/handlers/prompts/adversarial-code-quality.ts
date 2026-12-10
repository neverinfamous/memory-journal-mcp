/**
 * Memory Journal MCP Server - `adversarial-audit-code-quality` prompt definition.
 * [INTENT] Portable, repo-neutral code quality audit prompt pairing 11 universal detectors and
 * polyglot file-size/complexity scans with modular `memory://help/audit/{lang}` language profiles.
 */

import type { InternalPromptDef } from './index.js'
import {
    AUDIT_PROMPT_REVISION,
    buildAuditPromptDefinition,
    buildClosedLoopApplySentence,
    buildClosedLoopProposalGuidance,
    buildSharedAuditPreamble,
    type AuditPromptBodyContext,
} from './adversarial-audit-factory.js'
import { buildSubagentProtocolGuidance } from './adversarial-helpers.js'
import {
    POLYGLOT_SCAN_METHOD_1,
    POLYGLOT_SCAN_METHOD_2,
    TEMP_SCRIPT_RULE,
} from './adversarial-scan-snippets.js'
import { buildAuditLanguageSection } from './language-profiles/index.js'

export const CODE_QUALITY_PROMPT_REVISION = AUDIT_PROMPT_REVISION

const DETECTORS = `     1. **Silent Error / Catch Block Detector**: Inspect every error/exception handler in production source (\`catch\`, \`except\`, Go \`_ = err\` / unchecked writable \`defer f.Close()\`, Rust \`let _ =\` / \`.ok()\`, PowerShell missing \`$ErrorActionPreference = 'Stop'\` or clobbered \`$LASTEXITCODE\`). Flag handlers that neither log, rethrow/propagate, nor return a structured error. Quote the handler; ignore documented best-effort cleanup fallbacks.
     2. **Cross-Platform Path & OS Boundary Detector**: Flag prefix checks (\`startsWith\`/\`endsWith\` without separator boundaries), hardcoded \`'\\\\'\`/\`'/'\` on paths, root-replacing joins (Rust \`Path::join("/x")\`, Python \`Path("/a") / "/x"\`, blank paths collapsing to \`"."\`/\`process.cwd()\`), PowerShell \`-Path\` wildcards vs \`-LiteralPath\`, case-sensitive guards on case-insensitive OSes, percent-decoded vs raw \`lstat\` mismatches, and missing Win32 reserved-device/trailing-dot/UNC/ADS rejections. Ignore URLs, globs, SQL slashes, and \`owner/repo\` slugs.
     3. **Cognitive Complexity, Nesting & Bundle Graph Scan (parent-owned)**: Flag functions > 80 lines or control-flow nesting > 4 across non-test source files (counting \`else if\`/\`elif\` chains and chained ternaries as one decision; exempting outer declarative registration wrappers in \`exemptedOver80\` while measuring inner handler closures). To run it, ${TEMP_SCRIPT_RULE} per \`memory://help/audit/{lang}\`. Print \`COMPLEXITY_OK files=<n> over80=<n> nestgt4=<n> exemptedOver80=<n>\`. When bundled workers exist, verify AST imports pull no host-only modules or CJS \`__require\` shims.
     4. **Schema / CLI / URI-to-Handler Parameter Drift Check**: Every schema property, CLI flag, and URI param must be strictly validated and consumed (or forwarded). Flag loose numeric/boolean coercion (hex/exponent/negative IDs vs positive safe integers, \`Boolean("false")\`, lossy \`as\` casts), blank path flags (\`--cwd ""\`) widening to repo root/CWD, defaults masking promoted aliases, presence checks missing explicit-\`undefined\`/\`None\`, throwing inside schema preprocessors, unknown-field leaks, and \`|| null\` vs \`?? null\` storage drift. Quote schema/flag and handler read.
     5. **Uncleaned Timer, Listener, Descriptor & Subprocess Detector**: Flag timers, watchers, dir/file handles, HTTP bodies, DB cursors/rows, goroutines, async tasks, and listeners lacking teardown (\`finally\`/\`defer\`/\`with\`/\`Drop\`, \`unref()\`, \`cancel()\`, single-settlement error guards—note Rust \`let _ = guard\` drops RAII locks immediately!). Flag parallel subprocess/task waits that leak siblings on early error instead of settling/cancelling all children.
     6. **Type-Safety & Unsafe Escape-Hatch Detector**: Flag untyped escape hatches and unguarded casts (TS \`any\`/\`as any\`/postfix \`!\`/\`as unknown as\`, Python \`Any\`/bare \`# type: ignore\`, Go unchecked \`any\` casts or concrete pointer \`error\` returns causing typed-\`nil\` traps, Rust non-test \`.unwrap()\`/\`panic!()\`/undocumented \`unsafe\`, PowerShell untyped implicit-scope params) and bare linter suppressions lacking rationale.
     7. **Fuzzy Dispatch & Structural Parsing Over Fragile Regex**: Flag \`includes\`/\`startsWith\`/\`endsWith\` on method/tool names or route/URI prefixes without exact/delimiter boundaries (prefer exact \`Map\`/set/\`switch\`/\`match\`, checking PowerShell \`switch\` fallthrough). Flag multi-token/nested regexes over CLI flags (\`argv.join(' ')\`), shell quoting, SQL/JS/JSON/YAML/Markdown, URLs, or paths — require option-arity \`argv[]\` scanners (POSIX \`--\` end-of-options & \`--root\`/\`-z\`), single-pass $O(N)$ lexers + typed IRs, AST parsers, or native URL/path APIs.
     8. **Accepted-but-Ignored Parameters**: Flag schema/CLI/URI parameters dropped in normalization shims, allowlist copies, or 1-arg delegators, shadowed by config defaults ahead of explicit CLI/env provenance, or omitted on batch/fallback paths. Verify \`limit + 1\` pagination lookahead and ensure shared fetches preserve downstream accuracy.
     9. **False Success & Truncated Decisions**: Flag \`success: true\` (or exit \`0\` / \`[]\` fallback) after a skipped operation or dropped side effect (pre-authz reads, blank paths opening temp files, catches returning success, ignored writable \`Close()\` errors, raw \`process.exit(1)\`/\`os.Exit\` bypassing \`finally\`/\`defer\`, unfrozen read-only shims, prototype-unsafe dynamic maps, uncapped serializer cycles/depth, or post-fetch filtering over a capped query deciding counts/status without continuing or failing closed).
    10. **Sentinel Scope & Project/Workspace Isolation**: Phrase findings in the target's own terms. Distinguish explicit sentinels (\`'default'\`, \`'*'\`) from omitted scope: never rewrite an explicit sentinel via CWD, env defaults, or prose heuristics on write paths. Reject mismatched \`(workspace_id, project_number)\` pairs fail-closed across ingress, dispatch, batch/move, nested executors, CLI, and storage backstops; isolate per-request state across async boundaries; iterate batch arrays (\`Array.isArray(body)\`) in authz interceptors; and enforce scope/RBAC parity on secondary paths.
    11. **Safety Gate**: Flag catches continuing destructive ops after errors (failed backup before prune/restore). Require immediate write transactions (\`.immediate()\`) around migrations and read-then-write mutations, PID-liveness + exclusive \`O_EXCL\`/\`'wx'\` locks, fail-closed WAL checkpoints (\`busy===0\`) + \`integrity_check\` + \`PRAGMA foreign_key_check\` on SQLite restores, \`:memory:\` backup guards, deterministic query tie-breakers, \`IN (...)\` bind bucketing (\`<= 500\`), qualified subquery outer cols, graph self-loop exclusions, symlink-safe imports, and \`0o600\`/\`0o700\` modes.`

function buildCodeQualityBody(ctx: AuditPromptBodyContext): string {
    const languageSection = buildAuditLanguageSection('code-quality', ctx.language, ctx.rawTarget)
    return `# Adversarial Code Quality Audit
${buildSharedAuditPreamble(ctx.target, 'file or module')}

1. Scan the target for dead code, duplication, type/memory safety, magic values, complexity, boundary validation, resource leaks, unused exports, unhandled async/concurrent failures, and shared-state pollution:
${languageSection}
   - **Evidence & Low-Severity Rules**: File dead code, duplication, magic values, unused exports, and unawaited/untracked tasks only when quoted (**Low**). Audit executable tool calls, API namespaces, and scope attributions in prompt templates, \`skills/**/SKILL.md\`, and instruction files.
   - **Orchestration Order**: For large/full-repo audits, run Step 2 (\`SCAN_OK\`) and parent-owned Detector 3 (\`COMPLEXITY_OK\`) first, then partition parallel read-only subagents by subsystem/language (passing \`SCAN_OK\`, watch-list files, active language gates, and parent conversation ID). Parent runs any skipped detector and merges duplicate patterns.
   ${buildSubagentProtocolGuidance('code')}
   - **Severity Calibration**: Unblocked cross-workspace mutation or authz bypass past storage backstops is **Critical**; wrong-tool dispatch, false success, dropped isolation/panic/race reaching execution without backstop rejection, file > 500 lines, or destructive restore/backup race is **High**; upstream defense-in-depth cleanup when backstops already hold (or unexecutable prompt/skill template drift) is **Moderate** or **Low** (zero Critical/High is valid). Cap parent table at 12 Moderate, 8 Low (never cap Critical/High). Record opened directories and clean detectors.
   - **Mandatory Deep-Quality Detectors**: Run all 11 detectors on every audit (Detector 3 by parent only).
${DETECTORS}
2. **Scan for files exceeding 500 lines using two redundant methods.** Run both from the target root across canonical source directories (\`src\`, \`cmd\`, \`internal\`, \`pkg\`, \`crates\`, \`app\`, \`apps\`, \`packages\`, \`components\`, \`lib\`, \`workers\`, \`scripts\`, \`skills\`, and non-test helpers in \`tests\`; or top-level non-hidden/non-skipped dirs when absent; scope to \`target\` when it names a specific dir). Skip \`*.test.*\`, \`*.spec.*\`, \`*.bench.*\`, \`*.d.ts\`, \`*_test.go\`, \`*.pb.go\`, \`test_*.py\`, \`*_test.py\`, \`*.Tests.ps1\`, and vendored/cache/build trees before descending. Both methods must print identical \`SCAN_OK scanned=<n> over500=<n>\` plus \`WATCH <lines> <path>\` for 451–500 line files (\`scanned=0\` is a failure).
   - **Method 1 (Native PowerShell)**:
${POLYGLOT_SCAN_METHOD_1}
   - **Method 2 (Node/Bun ESM script)**: ${TEMP_SCRIPT_RULE}. Run with \`node <file>\` (retry with \`bun <file>\` if \`node\` fails); delete the temporary scratch file once \`SCAN_OK\` is recorded.
${POLYGLOT_SCAN_METHOD_2}

> [!IMPORTANT]
> **High Priority — File Size**: Any file > 500 lines is **High**. Files of 451–500 lines, function length, and nesting are appendix-only watch items unless nesting hides a defect. Do NOT refactor automatically — await approval.

3. Group findings by category and severity (**Critical**, **High**, **Moderate**, **Low**).
4. **External Validation (Copilot — Opt-In)**: ${ctx.copilotInstruction}
5. Present findings table alongside ${buildClosedLoopProposalGuidance('adversarial-audit-code-quality')} and await approval. Whenever a planned fix touches a watch-list file \`>= 470\` lines, include a helper extraction (or Rust \`tests.rs\` submodule split) in the plan. Do NOT run read-only \`lint\`, \`typecheck\`, \`test\`, or \`build\` during audit passes — validation runs only after changes. **CRITICAL**: Do not edit files or commit until the user approves the plan in chat (do not add an audit plan file to the repo).
6. After approval, fix critical issues first, replace brittle multi-token regexes with lexers/IRs, declarative \`argv[]\` scanners, or AST/standard parsers, update or prune adjacent comments/JSDoc/docstrings (adding concise \`[INTENT]\`/\`[INVARIANT]\`/\`[BOUNDARY]\`/\`[SIDE-EFFECT]\` AOC notes where needed, keeping public/vendored files path-neutral and files \`<= 500\` lines), then run the target language's sequential formatter/linter, type/compiler check, and targeted tests covering changed code (deferring full unit/E2E suites in multi-pass loops until after two consecutive clean passes). ${buildClosedLoopApplySentence()}
7. Commit with the target repository's own commit helper when one exists. Do not add an audit plan file to the repository.
**Rule**: If you don't make changes, do not commit.

If the Prior code-quality audits section below resolved to \`default\` or a fallback workspace not matching the target repo, query once by tag \`code-quality-audit\` in \`readonly: true\` mode for the target repo's registered \`workspace_id\` and \`project_number\`.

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
