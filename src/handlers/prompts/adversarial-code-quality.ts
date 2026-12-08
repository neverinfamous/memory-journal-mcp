/**
 * Memory Journal MCP Server - `adversarial-audit-code-quality` prompt definition.
 * [INTENT] Portable, repo-neutral code quality audit prompt covering general JS/TS
 * failure classes, complexity/file-size scans, and shift-left graduation.
 */

import type { InternalPromptDef } from './index.js'
import {
    AUDIT_PROMPT_REVISION,
    buildAuditPromptDefinition,
    buildClosedLoopApplySentence,
    buildClosedLoopProposalGuidance,
    buildSharedAuditPreamble,
} from './adversarial-audit-factory.js'

export const CODE_QUALITY_PROMPT_REVISION = AUDIT_PROMPT_REVISION

const SCAN_METHOD_1 = `     \`\`\`powershell
     $skip = @('.git','vendor','third_party','node_modules','dist','coverage','build','.next','out','.wrangler','.turbo','.output','.svelte-kit','.test-output')
     $n = 0
     $over = 0
     function Walk($dir, [bool]$inSkills = $false) {
       if (-not (Test-Path -LiteralPath $dir)) { return }
       foreach ($item in (Get-ChildItem -LiteralPath $dir -Force)) {
         if ($skip -contains $item.Name) { continue }
         if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { continue }
         if ($item.PSIsContainer) { Walk $item.FullName ($inSkills -or $item.Name -eq 'skills'); continue }
         if (($item.Name -cmatch '\\.(ts|tsx|js|mjs|cjs)$' -or ($inSkills -and $item.Name -cmatch '\\.md$')) -and $item.Name -cnotmatch '\\.(test|spec|bench)\\.' -and $item.Name -cnotmatch '\\.d\\.ts$') {
           $script:n++
           $parts = [System.IO.File]::ReadAllText($item.FullName) -split '\\r?\\n'
           $lines = $parts.Length
           if ($lines -gt 0 -and $parts[$lines - 1] -eq '') { $lines-- }
           if ($lines -gt 500) { $script:over++; Write-Output ($lines.ToString() + ' ' + $item.FullName) }
          elseif ($lines -ge 451) { Write-Output ('WATCH ' + $lines.ToString() + ' ' + $item.FullName) }
         }
       }
     }
     $canon = @(@('src','app','apps','packages','components','lib','workers') | Where-Object { Test-Path -LiteralPath $_ -PathType Container })
     if ($canon.Count -gt 0) {
       foreach ($d in ($canon + @('scripts','tests','skills') | Select-Object -Unique)) { Walk $d ($d -eq 'skills') }
     } else {
       foreach ($top in (Get-ChildItem -LiteralPath '.' -Directory)) {
         if (-not $top.Name.StartsWith('.') -and ($skip -notcontains $top.Name) -and -not ($top.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { Walk $top.FullName ($top.Name -eq 'skills') }
       }
     }
     Write-Output ('SCAN_OK scanned=' + $n + ' over500=' + $over)
     \`\`\``

const SCAN_METHOD_2 = `     \`\`\`javascript
import {readdirSync as r,lstatSync as s,readFileSync as f} from 'fs';import {join as j} from 'path';const skip=new Set(['.git','vendor','third_party','node_modules','dist','coverage','build','.next','out','.wrangler','.turbo','.output','.svelte-kit','.test-output']);let n=0,over=0;function w(d,sk=false){const st0=s(d,{throwIfNoEntry:false});if(!st0||st0.isSymbolicLink()||!st0.isDirectory())return;const inS=sk||d==='skills'||/(?:^|[\\\\/])skills$/.test(d);for(const x of r(d)){if(skip.has(x))continue;const p=j(d,x);const st=s(p,{throwIfNoEntry:false});if(!st||st.isSymbolicLink())continue;if(st.isDirectory())w(p,inS);else if((/\\.(ts|tsx|js|mjs|cjs)$/.test(x)||(inS&&/\\.md$/.test(x)))&&!/\\.(test|spec|bench)\\./.test(x)&&!/\\.d\\.ts$/.test(x)){n++;const parts=f(p,'utf8').split(/\\r?\\n/);const l=parts.length>0&&parts[parts.length-1]===''?parts.length-1:parts.length;if(l>500){over++;console.log(l,p)}else if(l>=451)console.log('WATCH',l,p)}}}const canon=['src','app','apps','packages','components','lib','workers'].filter(d=>{const st=s(d,{throwIfNoEntry:false});return Boolean(st&&!st.isSymbolicLink()&&st.isDirectory())});if(canon.length>0){for(const d of new Set([...canon,'scripts','tests','skills']))w(d,d==='skills');}else{for(const top of r('.')){if(!top.startsWith('.')&&!skip.has(top)){const st=s(top,{throwIfNoEntry:false});if(st&&!st.isSymbolicLink()&&st.isDirectory())w(top,top==='skills');}}}console.log('SCAN_OK scanned='+n+' over500='+over);
     \`\`\``

const TEMP_SCRIPT_RULE =
    "write the script to a temporary `.mjs` file in the session's scratch/temp directory outside the repository (parent-owned only — read-only subagents do not run shell scripts) and run `node <file>` (or `bun <file>` in Bun-only repositories) with the repository as the working directory (never an inline `-e` here-string, which Windows execution proxies rewrite). Propagate `$LASTEXITCODE` across cleanup (`$ec = 0; try { node $scratchFile; $ec = $LASTEXITCODE } finally { Remove-Item -LiteralPath $scratchFile -Force -ErrorAction SilentlyContinue }; if ($ec -ne 0) { exit $ec }`)"

const DETECTORS = `     1. **Silent Catch Block Detector**: Find every \`catch\` in production source (including multiline catches). A catch is silent when its body does not log, rethrow, or return a structured error. Quote the body. Ignore intentional best-effort fallbacks and catches returning the project's structured handler error.
     2. **Cross-Platform Path Separator Assumption Detector**: Flag filesystem prefix checks (\`startsWith\`/\`endsWith\` without a separator boundary), hardcoded \`'\\\\'\`/\`'/'\` on real paths, percent-decoded vs raw \`lstatSync\` symlink mismatches, case-sensitive private/scratch path guards on case-insensitive OSes, and trailing-slash-dependent guards defeated by \`path.resolve()\`. Prefer \`path.relative()\` and \`path.sep\`, \`path.posix\` for archive/virtual paths, and syntax-selected \`path.win32\` for cross-OS Win32 paths (\`/^[a-zA-Z]:[\\\\/]/\`). Check validators for Win32 reserved device names, trailing dots/spaces, ADS colons (after stripping drive prefix), and encoded traversal. Ignore URLs, globs, SQL slashes, and \`owner/repo\` slugs.
     3. **Cognitive Complexity & Nesting Hotspot Scan (parent-owned)**: Flag functions > 80 lines or control-flow nesting > 4 via a TypeScript AST script across \`src\`, \`scripts\`, \`skills\`, and non-test helpers in \`tests\` (skipping symlinks, build/cache/vendor dirs, \`*.test.*\`, \`*.spec.*\`, \`*.bench.*\`, \`*.d.ts\`). To run it, ${TEMP_SCRIPT_RULE}. Print \`COMPLEXITY_OK files=<n> over80=<n> nestgt4=<n> exemptedOver80=<n>\`. Count \`else if\` chains and chained ternaries as one decision. Exempt only outer declarative registration/template wrappers (counting them in \`exemptedOver80\` while still measuring every inner \`handler\` closure). Also verify bundled worker/chunk graphs via AST \`ImportDeclaration\`/\`ExportDeclaration\`/dynamic \`import()\` parsing for host-only imports or CJS \`__require\` shims.
     4. **Schema-to-Handler Parameter Drift Check**: Every input-schema property, CLI flag, and resource URI query/segment param must be strictly validated and consumed (or explicitly forwarded). Flag loose numeric parsing (unguarded \`z.coerce.number()\`, \`Number(val)\` accepting hex/exponents/negative IDs instead of \`/^[1-9]\\d*$/\` + \`Number.isSafeInteger\`), blank path flags (\`--add ""\`, \`--cwd ""\`) widening to \`process.cwd()\` or repo root, \`.default()\` on canonical keys masking promoted aliases, \`!(key in obj)\` instead of \`obj[key] === undefined\`, throwing inside Zod \`.transform()\`/\`.preprocess()\` (bypassing structured error formatters), boolean resolvers falling through to \`Boolean(val)\`, array-bodied JSON-RPC payloads, and schema-vs-storage column drift (\`|| null\` vs \`?? null\`). Quote both schema/URI field and handler read.
     5. **Uncleaned Timer / EventListener & Child-Process Detector**: Flag \`setInterval\`, retained \`setTimeout\`, \`fs.watch\`, and process/server/HTTP/stream/worker \`.on(\` listeners lacking \`unref()\`, \`clear*\`, or \`close()\`/\`finally\` teardown (including \`opendir\` missing \`try/finally { await dir.close() }\`, worker timeout handlers detaching before \`terminate()\` completes, \`Promise.race([op(), timeout])\` where \`op()\` lacks a side-branch \`.catch()\` handler, custom HTTP readers missing \`res.on('error')\` + single-settlement guards, and post-init listeners outside startup \`try/catch\` cleanup). Flag raw \`Promise.all\` around parallel child processes (prefer \`Promise.allSettled\` so early rejection never leaks sibling processes holding \`cwd\` locks).
     6. **Type-safety Detector**: Flag \`any\`, \`as any\`, \`z.any()\` (unless documented for arbitrary JSON passthrough), postfix non-null assertions (\`value!\`), definite assignment (\`!:\`), and \`as unknown as\` reads of undeclared properties. Ignore GraphQL \`Type!\`, \`!=\`, \`!condition\`, and SDK boundary casts.
     7. **Fuzzy Method & CLI/Syntax Dispatch**: Flag \`includes\`, \`startsWith\`, or \`endsWith\` on method/tool names or URI/route prefixes without exact/delimiter boundaries (prefer exact \`Map\`/\`ReadonlySet\`/\`switch\`). Flag multi-token or nested-grammar regexes used to parse CLI flags (\`argv.join(' ')\`), shell quoting/heredocs/pipelines, JS/SQL/JSON/Markdown/YAML blocks, URLs, or filesystem paths — require \`util.parseArgs\` / declarative option-arity \`argv[]\` scanners, single-pass \`O(N)\` lexers + typed IRs, AST APIs, \`JSON.parse\`, \`new URL()\`, or \`path.*\`. Check CLI normalizers for POSIX \`--\` end-of-options handling, combined short-flag clusters (boolean vs required-arg vs optional-attached), value-taking flags ahead of subcommand/positional slicing, and comment/string-aware code rewriters (no spanning \`[\\s\\S]*?\` or backreference quote regexes without valid-syntax guards).
     8. **Accepted-but-Ignored Parameters**: Flag schema/CLI/URI parameters passed as literal \`undefined\`, dropped in normalization/allowlist-copying shims or 1-arg delegators (\`(arg)\` vs \`(...args)\`), shadowed by config defaults ahead of explicit CLI/env provenance, or dropped across batch/nested/fallback paths. Check \`limit + 1\` pagination lookahead and verify shared/widened fetches preserve original consumer accuracy.
     9. **False Success**: Flag \`success: true\` when the requested operation did not run or silently dropped a side effect (pre-authz/pre-RBAC reads, blank DB/config path flags opening temp files, \`catch\` blocks logging and returning success, degraded fallback cursors losing state across pages, \`git\` file extractors omitting \`--root\`/\`-z\`, CLI handlers exiting \`0\` or calling raw \`process.exit(1)\` bypassing \`finally\`, read-only proxies/shims failing to freeze or trap mutations, collection reads returning \`[]\` on failure, \`Object.create(null)\`/\`Object.hasOwn\` omissions allowing prototype-key injection, or \`toJSON()\`/cycle/depth-cap omissions in serializers). Also flag limit-then-filter truncation where a capped fetch is filtered post-fetch to decide status/counts without continuing or failing closed.
    10. **Sentinel Scope & Project/Workspace Isolation**: Phrase findings in the target's own terms. Distinguish explicit sentinels (\`'default'\`, \`'*'\`) from omitted scope: never rewrite an explicit sentinel via CWD, env defaults, or prose/keyword heuristics on write paths. Reject mismatched \`(workspace_id, project_number)\` pairs fail-closed across ingress, dispatch, batch/move operations, nested executors, CLI, and storage backstops. Isolate ephemeral HTTP/per-request scope from shared process-global state, iterate \`Array.isArray(body)\` JSON-RPC batches in authz/scope interceptors, and ensure every secondary creation/import/resource/prompt path enforces the same scope and RBAC parity as primary tool handlers.
    11. **Safety Gate**: Flag \`catch\` blocks that log and continue a destructive operation (e.g., failed backup followed by prune). Wrap migrations and read-then-write mutations in immediate write transactions (\`.immediate()\`). Enforce PID-liveness + exclusive \`flag: 'wx'\` lock checks (never timestamp-only stale eviction), fail-closed WAL checkpoints (\`busy === 0\`) before restore swaps, \`:memory:\` DB guards before backup/restore dir ops, \`PRAGMA foreign_key_check\` alongside \`PRAGMA integrity_check\`, deterministic tie-breakers on ordered snapshot/retention queries, \`IN (...)\` bind bucketing (\`<= 500\`), self-loop exclusions on graph joins, symlink/containment pinning across multi-chunk imports, and \`0o600\`/\`0o700\` + \`O_EXCL\`/\`O_NOFOLLOW\` file hygiene.`

function buildCodeQualityBody(target: string, copilotInstruction: string, priorAuditSection: string): string {
    return `# Adversarial Code Quality Audit
${buildSharedAuditPreamble(target, 'file or module')}

1. Scan the target for dead code, duplication, type safety, magic values, complexity, boundary validation, monkey-patching, unused variables/exports, unhandled promises, and global scope pollution:
   - **Evidence & Low-Severity Rules**: File dead code, duplication, magic values, unused exports, and floating promises only when quoted (**Low**). Audit executable tool calls, API namespaces, and scope attributions in prompt templates, \`skills/**/SKILL.md\`, and instruction files.
   - **Subagent Orchestration**: For large/full-repo audits, run Step 2 (\`SCAN_OK\`) and parent-owned Detector 3 (\`COMPLEXITY_OK\`) first, then spawn parallel read-only subagents partitioned by subsystem (passing \`SCAN_OK\`, watch-list files, and parent conversation ID). Subagents read full function bodies, treat grep-only checks as \`not run\`, skip Step 2 and read-only \`lint\`/\`typecheck\`/\`test\`/\`build\`, mark Detector 3 \`not run\`, trace candidate scope/authz/mutation defects through ingress/dispatch/storage backstops with a concrete reproducer before marking Critical or High, and return per-detector coverage plus at most 8 Moderate and 5 Low findings (path, line, raw one-line quote, severity, one-sentence fix). Parent runs any skipped detector and merges duplicate patterns.
   - **Severity Calibration**: Unblocked cross-workspace mutation or authz bypass past storage backstops is **Critical**; wrong-tool dispatch, false success, dropped isolation reaching execution without backstop rejection, file > 500 lines, or destructive restore/backup race is **High**; upstream defense-in-depth cleanup when backstops already hold (or unexecutable prompt/skill template drift) is **Moderate** or **Low** (zero Critical/High is valid).
   - **Parent Verification & Caps**: Re-read every Critical/High citation (and sensitive Moderate ones), strip one wrapping backtick pair, and drop any citation whose quote is not a substring of that physical line. Cap parent table at 12 Moderate, 8 Low (never cap Critical/High). Record opened directories and clean detectors.
   - **Mandatory Deep-Quality Detectors**: Run all 11 detectors on every audit (Detector 3 by parent only).
${DETECTORS}
2. **Scan for files exceeding 500 lines using two redundant methods.** Run both from the target root, scoped to \`src\`, \`scripts\`, \`skills\`, and non-test helpers in \`tests\` (or top-level non-hidden/non-skipped dirs when absent; if \`target\` names a dot-prefixed or non-default dir, scope both \`SCAN_OK\` and \`COMPLEXITY_OK\` to it). Skip \`*.test.*\`, \`*.spec.*\`, \`*.bench.*\`, \`*.d.ts\`, and vendored/cache/build trees before descending. Both methods must print identical \`SCAN_OK scanned=<n> over500=<n>\` plus \`WATCH <lines> <path>\` for 451–500 line files (\`scanned=0\` is a failure).
   - **Method 1 (Native PowerShell)**:
${SCAN_METHOD_1}
   - **Method 2 (Node/Bun ESM script)**: ${TEMP_SCRIPT_RULE}. Retry with \`bun <file>\` if \`node\` fails; delete the temporary scratch file once \`SCAN_OK\` is recorded.
${SCAN_METHOD_2}

> [!IMPORTANT]
> **High Priority — File Size**: Any file > 500 lines is **High**. Files of 451–500 lines, function length, and nesting are appendix-only watch items unless nesting hides a defect. Do NOT refactor automatically — await approval.

3. Group findings by category and severity (**Critical**, **High**, **Moderate**, **Low**).
4. **External Validation (Copilot — Opt-In)**: ${copilotInstruction}
5. Present findings table alongside ${buildClosedLoopProposalGuidance('adversarial-audit-code-quality')} and await approval. Whenever a planned fix touches a watch-list file \`>= 470\` lines, include a helper extraction in the plan. Do NOT run read-only \`lint\`, \`typecheck\`, \`test\`, or \`build\` during audit passes — validation runs only after changes. **CRITICAL**: Do not edit files or commit until the user approves the plan in chat (do not add an audit plan file to the repo).
6. After approval, fix critical issues first, replace brittle multi-token regexes with lexers/IRs, declarative \`argv[]\` scanners, or AST/standard parsers, update or prune adjacent comments/JSDoc (adding concise \`[INTENT]\`/\`[INVARIANT]\`/\`[BOUNDARY]\`/\`[SIDE-EFFECT]\` AOC notes where needed, keeping public/vendored files path-neutral and files \`<= 500\` lines), then run lint, typecheck, and targeted tests covering changed code (deferring full unit/E2E suites in multi-pass loops until after two consecutive clean passes). ${buildClosedLoopApplySentence()}
7. Commit with the target repository's own commit helper when one exists. Do not add an audit plan file to the repository.
**Rule**: If you don't make changes, do not commit.

If the Prior code-quality audits section below resolved to \`default\` or a fallback workspace not matching the target repo, query once by tag \`code-quality-audit\` in \`readonly: true\` mode for the target repo's registered \`workspace_id\` and \`project_number\`.

${priorAuditSection}`
}

export function getCodeQualityAuditPromptDefinition(): InternalPromptDef {
    return buildAuditPromptDefinition({
        name: 'adversarial-audit-code-quality',
        description:
            'Multi-pass adversarial code quality audit (dead code, type safety, silent failures, workspace isolation, complexity, file size). Optional parameters: target, copilot, workspace_id, project_number',
        tag: 'code-quality-audit',
        heading: 'Prior code-quality audits',
        copilotCommand: (copilotTarget) =>
            `gh copilot -- -p "Perform an exhaustive code quality audit on ${copilotTarget}. Focus on dead code, duplication, type safety, magic values, monkey-patching, and anti-patterns." --allow-all`,
        body: ({ target, copilotInstruction, priorAuditSection }) =>
            buildCodeQualityBody(target, copilotInstruction, priorAuditSection),
    })
}
