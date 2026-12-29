/**
 * Memory Journal MCP Server - TypeScript / Node.js / Bun Adversarial Audit Profile
 */

import type { LanguageAuditProfile } from './types.js'

const FULL_MARKDOWN = `# TypeScript / Node.js / Bun Adversarial Audit Gates (\`code-quality\`, \`comments\`, \`performance\`, \`security\`)

## 1. Parent Baseline & Complexity Scan (\`COMPLEXITY_OK\`)

- **File Ceiling (\`SCAN_OK\`)**: Non-test \`.ts\`, \`.tsx\`, \`.js\`, \`.jsx\`, \`.mjs\`, \`.cjs\`, \`.mts\`, \`.cts\` source files (and \`skills/**/*.md\`, skipping \`*.test.*\`, \`*.spec.*\`, \`*.bench.*\`, \`*.d.ts\`, \`vendor/\`, \`node_modules/\`, \`dist/\`, \`build/\`) must stay \`<= 500\` physical lines (\`451–500\` watch list; extract helpers proactively at \`>= 470\` lines).
- **AST Complexity & Worker Graph (\`COMPLEXITY_OK\`)**:
  - Flag functions \`> 80\` lines or control-flow nesting \`> 4\` (counting \`else if\` chains and chained ternaries as one decision; exempting outer declarative registration wrappers in \`exemptedOver80\` while scanning every inner \`handler\` closure).
  - Run from a temporary \`.mjs\` script outside the repository via \`typescript\` AST (or a string/comment-aware brace-depth lexer when targeting TS \`7.0+\` \`tsgo\` repositories without the JS \`typescript\` compiler API).
  - When the repo bundles worker entrypoints, verify \`ImportDeclaration\`/\`ExportDeclaration\`/dynamic \`import()\` contain only \`node:module\` \`builtinModules\` and zero CJS \`__require\` shims.

## 2. Code Quality Detectors

1. **Silent \`catch\` & False Success**:
   - Flag every \`catch\` block that neither logs, rethrows, nor returns a structured \`{ success: false, error, code }\` error, or returns \`success: true\` / \`[]\` after a dropped side effect, pre-authz read, or failed backup ahead of destructive prune/restore.
2. **Schema-to-Handler & CLI Parameter Drift**:
   - Flag unguarded \`z.coerce.number()\` or \`Number(val)\` accepting hex/exponents/negative IDs (require \`/^[1-9]\\d*$/\` + \`Number.isSafeInteger\`), and blank CLI path flags (\`--add ""\`, \`--cwd ""\`) widening to \`process.cwd()\`.
   - Flag \`.default()\` on canonical keys masking promoted aliases, \`!(key in obj)\` instead of \`obj[key] === undefined\`, throwing inside Zod \`.transform()\`/\`.preprocess()\`, \`|| null\` instead of \`?? null\`, and explicit \`undefined\` on optional keys under \`exactOptionalPropertyTypes\`.
3. **Type-Safety & Prototype Escape Hatches**:
   - Flag \`any\`, \`as any\`, \`z.any()\` (unless documented for arbitrary JSON passthrough), postfix \`!\`, definite assignment \`!:\`, \`as unknown as\` undeclared property reads, \`@ts-ignore\`/\`@ts-expect-error\`/\`eslint-disable\`, and dynamic key tables lacking \`Object.create(null)\` / \`Map\` / \`Object.hasOwn\`.
4. **Uncleaned Timers, Listeners, Descriptors & Subprocesses**:
   - Flag \`setInterval\`, retained \`setTimeout\`, \`fs.watch\`, \`fs.promises.opendir\` (missing \`try/finally { await dir.close() }\`), \`.on(\` listeners lacking \`unref()\`/\`clear*\`/\`close()\`, \`Promise.race\` missing side-branch \`.catch()\`, and \`Promise.all\` around parallel child processes (require \`Promise.allSettled\`).
5. **Cross-Platform Path & Structural Parser Hygiene**:
   - Replace \`startsWith\`/\`endsWith\` prefix path checks with \`path.relative()\` + \`path.sep\` (\`path.win32\` normalization on Windows, plus Win32 reserved-device, trailing-dot/space, UNC \`/^[\\\\/]{2}/\`, and ADS colon checks).
   - Replace multi-token regexes or \`argv.join(' ')\` CLI/shell/SQL/URL parsers with \`util.parseArgs\`, declarative option-arity \`argv[]\` scanners (honoring \`--\`), single-pass $O(N)$ lexers + typed IRs, \`new URL()\`, or AST APIs.

## 3. Performance Gates

1. **Serialization, V8 Object Shape & Syscall Redundancy**:
   - Flag duplicate \`JSON.stringify\`/\`JSON.parse\`, hot-path replacers disabling C++ fast serialization, unguarded \`Buffer.byteLength(JSON.stringify(x))\` on large payloads, hot-path \`delete obj[k]\` / \`Reflect.deleteProperty\` (V8 dictionary-mode transition), and retained \`SlicedString\` references to huge buffers.
   - Flag \`Object.entries\`/\`Object.keys\` inside hot redaction loops, \`AsyncLocalStorage.run()\` re-wrapping on hot paths, ESM live-binding export-getter overhead, and paired \`existsSync\` + \`fs.statSync\`/\`readFile\` double syscalls (use \`fs.statSync(p, { throwIfNoEntry: false })\` with \`mtimeMs\` caching or single-open \`O_NOFOLLOW\` + \`fstat\`).
2. **Schema Compilation, Proxies & Async Waterfalls**:
   - Hoist \`z.object(...)\`, \`new RegExp(...)\`, \`Intl.Collator\`, and case-insensitive lookup exclusions into module-level \`ReadonlySet\`s out of loops/factories; prefer \`node:util/types\` brand checks and preserve \`WeakMap\`/\`WeakSet\` identity across normalizers.
   - Avoid \`Object.keys()\` on lazy \`Proxy\` bindings; check \`db.inTransaction\` before nested savepoints; ban synchronous \`fs.*Sync\`/\`execFileSync\`/\`spawnSync\` inside async request handlers and shell-spawning \`execSync\`; batch independent async I/O with bounded \`Promise.allSettled\`.
3. **SQLite & Vitest Benchmark Hygiene (When Applicable)**:
   - Verify SQLite queries via \`EXPLAIN QUERY PLAN\` pre/post-\`ANALYZE\`, startup \`PRAGMA\` ordering (\`busy_timeout\` -> \`journal_mode\` -> \`synchronous\`), \`AS MATERIALIZED\` on multi-referenced CTEs, post-\`LIMIT\` deferral of wide \`TEXT\`/\`BLOB\`/FTS \`snippet()\` columns, and \`IN (...)\` bind bucketing (\`<= 500\`).
   - Run Vitest benchmarks sequentially with \`--no-file-parallelism\`, \`logger.setLevel('error')\`, and post-seed \`PRAGMA optimize\`.

## 4. Security Gates & Shift-Left Graduation

1. **Ingress Ordering & ReDoS/Resource Caps**:
   - Enforce *rate limit -> byte/element/depth caps -> authN/authZ/filter/readonly -> strict Zod \`.strict()\`/\`.max()\` validation -> normalization/healing -> execution*. Verify \`node:util/types\` brand checks, DAG cycle tracking, and linear single-token regexes (no nested/overlapping quantifiers).
2. **VM / Worker Sandbox & Structured-Clone Egress (When Applicable)**:
   - Require \`"use strict";\` at line 1 of VM scripts, close RPC bridges and latch \`ended = true\` *before* egress \`toJSON()\`/getters or error formatting, and deep-freeze pooled-worker shims and prototypes.
   - Run workers with \`env: {}\`, pre-cap array/node counts before \`MessagePort.postMessage\`, snapshot untrusted VM objects into bounded null-prototype clones, and escape \`<\`, \`\\u2028\`, \`\\u2029\` when embedding JSON into JS source.
3. **Path TOCTOU, Env Allowlisting, SSRF & Nonce Fencing**:
   - Use single-open \`O_NOFOLLOW\` (paired with \`lstat\` on \`win32\`, where \`O_NOFOLLOW\` is a no-op) + \`fstat\` + \`realpathSync.native\` containment (\`0o600\`/\`0o700\`, \`O_EXCL\`), sanitize subprocess \`process.env\`, and compare secrets via SHA-256 \`timingSafeEqual\`.
   - Enforce DNS-pinned redirect-blocking private-CIDR guards on outbound JWKS/HTTP fetches, and strip C0/C1 + \`\\u2028\`/\`\\u2029\` before per-response 128-bit \`<untrusted_remote_content_<32-hex>>\` nonce fencing (never caching pre-fenced strings across requests).
4. **Shift-Left Mechanical Graduation Targets**:
   - Graduate recurring TS/JS defects into ESLint 10 flat-config AST selectors (\`no-restricted-syntax\`, \`@typescript-eslint\` type-checked rules), lifecycle hooks, or Vitest invariant tests.

## 5. Comment & Docstring Hygiene

- **Scanner (\`COMMENT_SCAN_OK\`)**: Prefer the TypeScript compiler API (\`ts.createScanner\` / \`ts.getLeadingCommentRanges\`) in a temporary scratch script outside the repo; fall back to a portable $O(N)$ string/template-literal-aware lexer when targeting TS 7 \`tsgo\` repos.
- **High-Signal Checks**:
  - Flag JSDoc \`@param\`/\`@returns\` drift against function signatures, comments contradicting runtime behavior, dead commented-out code, AST-restating narration, bare \`eslint-disable\`/\`@ts-expect-error\` lacking a rationale (escape-hatch presence stays owned by \`code-quality\`), and public/vendored path leaks.
  - Preserve SPDX headers, \`/// <reference>\` directives, and exported API contracts; add concise \`[INTENT]\`/\`[INVARIANT]\`/\`[SIDE-EFFECT]\`/\`[BOUNDARY]\`/\`[AGENT-HINT]\` AOC anchors only where types/schemas cannot express the constraint.`

export const TYPESCRIPT_AUDIT_PROFILE: LanguageAuditProfile = {
    id: 'typescript',
    displayName: 'TypeScript / Node.js / Bun',
    manifests: '`tsconfig.json`, `package.json`',
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'],
    helpUri: 'memory://help/audit/typescript',
    shiftLeftTooling: 'ESLint AST rules (`no-restricted-syntax`, `@typescript-eslint`), lifecycle hooks, or Vitest/Bun invariant tests',
    fullMarkdown: FULL_MARKDOWN,
    inlineOverlays: {
        'code-quality': `- **Active Language Overlay — TypeScript / Node.js / Bun** (full checklist: \`memory://help/audit/typescript\`; load host \`typescript\` / \`zod\` skills if installed):
     - *AST & Worker Probe*: Measure \`COMPLEXITY_OK\` via a temporary scratch \`.mjs\` script (\`typescript\` AST, or string/comment-aware brace lexer on TS 7 \`tsgo\` repos); when bundled workers exist, verify \`node:module\` \`builtinModules\`-only imports and zero CJS \`__require\` shims.
     - *TS/Zod Traps*: Flag \`any\`/\`as any\`/postfix \`!\`/\`as unknown as\`, explicit \`undefined\` on optional keys (\`exactOptionalPropertyTypes\`), unguarded \`z.coerce.number()\`/\`Number(val)\` (require \`/^[1-9]\\d*$/\` + \`Number.isSafeInteger\`), \`.default()\` masking aliases, \`!(k in obj)\` vs \`obj[k] === undefined\`, throwing in \`.transform()\`/\`.preprocess()\`, and \`|| null\` vs \`?? null\`.
     - *Node & Async Traps*: Flag \`path.win32\` / \`Object.create(null)\`/\`Object.hasOwn\` omissions, \`Promise.race\` without side-branch \`.catch()\`, \`opendir\`/\`fs.watch\`/timer leaks lacking \`unref()\`/\`finally\`, and \`Promise.all\` on parallel subprocesses (use \`Promise.allSettled\`).`,
        comments: `- **Active Language Overlay — TypeScript / Node.js / Bun** (full checklist: \`memory://help/audit/typescript\`; load host \`typescript\` skill if installed):
     - *Comment Probe*: Use the TS compiler API (\`ts.createScanner\` / comment ranges) in a parent scratch script (or portable $O(N)$ template-literal-aware lexer on TS 7 \`tsgo\` repos).
     - *TS/JS Comment Traps*: Flag JSDoc \`@param\`/\`@returns\` signature drift, comments contradicting runtime behavior, dead commented-out code, bare \`eslint-disable\`/\`@ts-expect-error\` rationale omissions (presence stays owned by \`code-quality\`), and path leaks in public/vendored files. Preserve SPDX headers, \`/// <reference>\` pragmas, and public API docs.`,
        performance: `- **Active Language Overlay — TypeScript / Node.js / Bun** (full checklist: \`memory://help/audit/typescript\`; load host \`typescript\` skill if installed):
     - *V8 & Serialization Hot Paths*: Flag duplicate \`JSON.stringify\`/\`JSON.parse\`, hot-path replacers, unguarded \`Buffer.byteLength(JSON.stringify(x))\`, hot-path \`delete\`/\`Reflect.deleteProperty\` (V8 dictionary mode), \`SlicedString\` buffer retention, \`Object.entries\`/\`Object.keys\` in hot loops, paired \`existsSync\`+\`fs.statSync\` (\`mtimeMs\`) double syscalls, and \`db.inTransaction\` savepoint churn.
     - *Async, Schema & Dispatch Hygiene*: Flag \`AsyncLocalStorage.run()\` re-wrapping, ESM live-binding export-getter overhead, \`node:util/types\` misses, unhoisted \`z.object\`/\`new RegExp\`/\`Intl.Collator\` (hoist case-insensitive lookup exclusions into \`ReadonlySet\`), \`WeakMap\` identity drops, \`Object.keys()\` on lazy \`Proxy\` bindings, and sync \`fs.*Sync\`/\`execFileSync\`/\`execSync\` on async handlers.
     - *Benchmarks*: Run Vitest benchmarks with \`--no-file-parallelism\`.`,
        security: `- **Active Language Overlay — TypeScript / Node.js / Bun** (full checklist: \`memory://help/audit/typescript\`; load host \`typescript\` / \`zod\` skills if installed):
     - *Node/V8 & Path Boundaries*: Verify \`node:util/types\` internal-slot brand checks, prototype-safe \`Object.create(null)\`/\`Object.hasOwn\` maps, SHA-256 \`timingSafeEqual\`, single-open \`O_NOFOLLOW\` (paired with \`lstat\` on \`win32\`) + \`fstat\` + \`realpathSync.native\` containment (Win32 UNC/ADS/reserved-device/trailing-dot guards), and sanitized subprocess \`process.env\`.
     - *VM/Worker Sandboxes (when present)*: Require line-1 \`"use strict";\`, pre-egress RPC bridge close + \`ended = true\`, frozen prototypes/shims, \`env: {}\`, bounded null-prototype clones before \`postMessage\`, and \`<\`/\`\\u2028\`/\`\\u2029\` JS-interpolation escaping.`,
        'plan-review': `- **Language Profile — TypeScript / Node.js / Bun** (\`memory://help/audit/typescript\`; load host \`typescript\` / \`zod\` skills if installed):
  - Enforce \`exactOptionalPropertyTypes\`, strict Zod dual-schema / \`.strict()\` boundaries, \`/^[1-9]\\d*$/\` + \`Number.isSafeInteger\`, and \`Object.create(null)\`/\`Object.hasOwn\` dynamic maps.
  - Prefer \`util.parseArgs\` / declarative \`argv[]\` scanners over multi-token regexes, async \`fs.promises\`/\`O_NOFOLLOW\` descriptor hygiene, \`Promise.allSettled\` subprocess teardown, and sequential \`lint -> typecheck -> targeted vitest/bun test\` verification.`,
    },
}
