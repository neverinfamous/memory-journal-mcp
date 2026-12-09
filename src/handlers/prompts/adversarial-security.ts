/**
 * Memory Journal MCP Server - `adversarial-audit-security` prompt definition.
 * [INTENT] Portable, repo-neutral security audit prompt covering trust boundaries,
 * pre-validation ordering, sandbox egress, multi-tenant isolation, RBAC, and SSRF/taint.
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

export const SECURITY_PROMPT_REVISION = AUDIT_PROMPT_REVISION

function buildSecurityAuditBody(
    target: string,
    copilotInstruction: string,
    priorAuditSection: string
): string {
    return `# Adversarial Security Audit
${buildSharedAuditPreamble(target, 'file or module')}

1. Perform a multi-pass security audit. For large/full-repo audits, run parent-owned baseline line/AST scans (\`SCAN_OK\`, \`COMPLEXITY_OK\` in a temporary scratch script with \`try/finally\` cleanup), a worker chunk-graph builtin-only probe (\`node:module\` \`builtinModules\`, zero CJS \`__require\` shims), and a deterministic auth-surface probe (scope maps, tool filters, \`openWorldHint\`) before spawning parallel read-only subagents partitioned by trust boundary. Treat all external inputs as untrusted until verified.
   ${buildSubagentProtocolGuidance()}
   - **General Code**: Injection vectors, auth/authz gaps, secret redaction (CLI flags, logs, DB/cipher errors), and data boundary validation.
   - **Agent Skills / MCP Tools**: Privilege escalation (excessive agency), indirect prompt injection via tool/resource outputs, tool poisoning / supply chain risks, and cross-plugin attacks.
   - **External Integrations**: SSRF/DNS rebinding paths, redirect smuggling, and excessive API permission scopes.
   - **Security Documentation (\`SECURITY.md\`)**: Check whether the target has a \`SECURITY.md\`; verify documented controls and symbol/module references match the codebase, and include needed updates in the remediation plan.
   - **Mandatory Deep-Security Gates (Always Run)**:
     1. **Pre-Validation Transform & DoS Ordering Audit**: Enforce strict ingress ordering (*rate limit -> byte/element/depth caps -> authN/authZ/filter/readonly -> strict validation -> normalization/healing -> execution*). Verify no input healer, AST/regex normalizer, synthesizer, ReDoS-prone regex (require single-pass $O(N)$ non-code spans, linear \`indexOf\` ANSI/CSI scanners, horizontal \`[ \\t]*\` after \`^\`, no overlapping \`\\s+\` + \`.*\`/\`.+\` header regexes, bounded quantifiers/alternations, and user-regex validators rejecting nested/adjacent/nullable-separated overlapping quantifiers and unrecognized \`(?...)\` prefixes), regex guard over non-regular/context-sensitive grammars (shell quoting/heredocs/substitutions, \`argv.join(' ')\` CLI flags/wrappers, JS/SQL/HTML/YAML/Markdown syntax, URLs, or filesystem paths — require \`O(N)\` lexers/IRs, declarative \`argv[]\` scanners, AST parsers, \`new URL()\`, or \`path.*\`), or unbounded element/byte/depth/list allocation runs *before* HTTP pre-body rate-limiting, \`maxRequestBodySize\`, per-principal session quotas, element-count budgets (with internal-slot \`node:util/types\` brand checks, active-ancestor cycle tracking on DAGs, and \`Object.hasOwn\` key checks), UTF-8 byte caps on URIs/prompt args, bearer/OAuth authentication (constant-time SHA-256 \`timingSafeEqual\`, trimmed \`http:\`/\`https:\` origin validation without embedded credentials), or sandbox security validation (including string-vs-object schema depth parity ahead of \`JSON.parse\`, 4096-char/collection/DAG-node caps on host loggers/scrubbers, and JSONL audit caps below backward-reader skip limits).
     2. **Lexical Scanner, Prototype Escape & Structured-Clone Egress Audit**: Verify comment/string strippers and code healers enforce \`"use strict";\` at line 1 of the VM script Directive Prologue (not solely inside an inner IIFE) + balanced delimiters, close the per-execution RPC bridge, clear timers, and latch \`ended = true\` strictly *before* running egress \`toJSON()\`/getters or error coercion hooks, enforce worker-side pre-allocation array-length & node-count caps on RPC argument unwrappers before \`postMessage\` alongside host-side RPC ingress byte/concurrency caps, recursively snapshot untrusted VM arguments into bounded null-prototype clones checking \`array.length\`/\`Object.keys().length\`/key UTF-8 bytes *before* allocation/iteration, handle ES lexical edge cases (line continuations, octal/unicode escapes, \`async\`/concise-arrow/\`await\` scopes, \`class extends\`, ASI \`/regex/\`, Annex B \`<!--\`/\`-->\`, template \`\${...}\`, NFKC identifier normalization) and re-run post-heal security validation before execution. Verify prototype/constructor neutering (\`Object.prototype.__proto__\`, generator/iterator/typed-array/error prototypes, \`SharedArrayBuffer\`/\`WebAssembly\`/\`Atomics\`/\`WeakRef\`/\`FinalizationRegistry\`/\`Function\`/\`Reflect\`, recursive freezing of namespace sub-constructors and pooled-worker shims), \`env: {}\` worker isolation, fatal worker eviction on post-close/timeout errors, and egress \`JSON.parse(JSON.stringify(...))\` unwrapping + bounded \`Error\`/DAG compaction, and escaping \`<\`, \`\\u2028\`, and \`\\u2029\` beyond bare \`JSON.stringify()\` when interpolating data into generated JS source strings.
     3. **Multi-Tenant Parameter Threading, Scoped State & Path Safety Audit**: Trace tenant/workspace and numeric project/owner scopes end-to-end across SQLite \`WHERE\` clauses, \`PRAGMA trusted_schema = OFF\`, comment-stripped DDL/backup schema allowlisting (rejecting subqueries, generated columns, expression indexes, and arbitrary \`CHECK\`/\`DEFAULT\` functions), lock-before-\`O_NOFOLLOW\`-staging, post-rename lock verification, atomic scope snapshot/restore, exact vs case-folded ownership rules, and \`*\`/unregistered workspace rejections on single-root operations. Flag reuse of \`WHERE\` expression validators on \`ORDER BY\`/\`PARTITION BY\` clauses. Verify \`.env\` loaders allowlist app-owned keys and reject runtime/subprocess/git/TLS/proxy/shell env vars from untrusted CWDs, subprocess env builders sanitize \`process.env\`, and delayed Win32 process-tree kills check \`hasExited\` against PID reuse. Verify Win32 UNC/device mixed-slash (\`/^[\\\\/]{2}/\`), blank-path fail-closed checks, single-open \`O_NOFOLLOW\` + \`fstat\`/\`handle.stat()\` descriptor I/O (replacing TOCTOU \`lstat\`/\`existsSync\` -> \`readFile\`/\`writeFile\`/\`open\` pairs, handling \`ENOENT\`/\`ELOOP\`, plus \`realpathSync.native\` + ancestor dir walks), Win32 ADS/reserved-device/trailing-dot rejections, single-segment temp filenames, Windows \`cmd.exe\` trailing-backslash quoting, \`0o600\`/\`0o700\` + \`O_EXCL\` file modes, and isolated per-DB backup dirs.
     4. **Execution-Layer Filter, Namespace & RBAC Parity Check**: Verify tool filters (and hot-reload) never allow filter-open branches to skip OAuth checks ahead of healing, enforce compound \`readonly,+<tool>\` parity across aliases, meta-dispatch tools, nested sandbox calls, fallbacks, and CLI, exclude admin/config tools from sandbox bindings unless explicitly enabled, enforce OAuth scope/category parity across \`tools/call\`, \`resources/read\`, \`resources/subscribe\`, \`prompts/get\`, HTTP batch requests (\`Array.isArray(body)\`), and Team RBAC role tiers (\`'viewer'\` vs \`'member'\` vs \`'admin'\`), reject fail-open empty-identifier guards (\`if (id !== "")\`) that skip authz/scope checks, and ensure pre-interceptor \`--help\` bypass scanners recognize every subcommand value flag.
     5. **SSRF, JWKS Fetch & Transitive Prompt-Injection Taint Trace**: Verify remote JWKS/OAuth fetches (streaming body caps, wall-clock deadlines, \`req.destroy()\` on non-2xx) and metadata URLs use DNS-pinned custom transports blocking redirects, non-\`https:\`, and full IPv4/IPv6 private/reserved CIDRs (\`198.18.0.0/15\`, \`fec0::/10\`, \`ISATAP\`), JWT \`typ\` allowlisting, non-whitespace \`sub\`, verified OIDC claims (\`email_verified === true\`), and Host-header delimiter rejection (\`/[@/?#\\\\]/\`). Verify shared sensitive-key redaction across all loggers, error formatters, audit logs, CLI \`--dump-config\`, non-HTTP credentialed URLs, and SQLCipher pragmas; \`O_NOFOLLOW\` log rotations; Prometheus \`\\r\` escaping; prototype-safe \`Object.create(null)\`/\`ReadonlyMap\`/\`Object.hasOwn\` lookup tables; and C0/C1 + \`\\u2028\`/\`\\u2029\` stripping + truncate-before-fencing + idempotent per-response 128-bit nonce \`<untrusted_remote_content_<32-hex>>\` fencing (never caching pre-fenced strings across requests in TTL caches) across external/git/GitHub/resource/team fields and generated Markdown blocks (neutralizing backtick runs and HTML comments).
     6. **End-to-End Backstop Verification & Prompt Evolution**: Trace ingress interceptors, dispatch normalizers, RBAC/importer scope checks, and storage scope pairing with concrete reproducers before classifying Critical/High; include a **Prompt Self-Improvement Proposals (\`AP1\`–\`APn\`)** table for blind spots found, and verify \`AUDIT_PROMPT_REVISION\` and prompt tests are updated when prompt hardening is applied.
2. **External Validation (Copilot — Opt-In)**: ${copilotInstruction}
3. Present findings table alongside ${buildClosedLoopProposalGuidance('adversarial-audit-security')}
4. Await approval before applying fixes. Diagnostic scans are part of the audit; do not edit project files until the user approves the plan.
5. After approval, apply fixes (replacing brittle multi-token regex guards with single-pass lexers/IRs, declarative \`argv[]\` scanners, or AST/standard parsers), update or prune adjacent comments/JSDoc (adding concise \`[INTENT]\`/\`[INVARIANT]\`/\`[BOUNDARY]\`/\`[SIDE-EFFECT]\` AOC notes where needed, keeping public/vendored files path-neutral and files \`<= 500\` lines), run lint, typecheck, and targeted security regression tests (deferring full unit/E2E suites in multi-pass loops until after the final converged pass), and update \`SECURITY.md\` if controls changed. ${buildClosedLoopApplySentence()}
6. Commit with the target repository's own commit helper when one exists. Do not add an audit plan file to the repository.
**Rule**: If you don't make changes, do not commit.

If the Prior security audits section below resolved to \`default\` or a fallback workspace not matching the target repo, query once by tag \`security-audit\` in \`readonly: true\` mode for the target repo's registered \`workspace_id\` and \`project_number\`.

${priorAuditSection}`
}

export function getSecurityAuditPromptDefinition(): InternalPromptDef {
    return buildAuditPromptDefinition({
        name: 'adversarial-audit-security',
        description:
            'Multi-pass adversarial security audit (threat modeling, attack surfaces) Optional parameters: target, copilot, workspace_id, project_number',
        tag: 'security-audit',
        heading: 'Prior security audits',
        copilotCommand: (t) =>
            `gh copilot -- -p "Perform a security audit on ${t} looking for injection vectors, auth/authz gaps, data boundaries, and agent-specific risks like prompt injection, excessive agency, or tool poisoning." --allow-all`,
        body: ({ target, copilotInstruction, priorAuditSection }) =>
            buildSecurityAuditBody(target, copilotInstruction, priorAuditSection),
    })
}
