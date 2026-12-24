/**
 * Memory Journal MCP Server - `adversarial-audit-security` prompt definition.
 * [INTENT] Portable, repo-neutral security audit prompt pairing universal trust-boundary,
 * ingress-ordering, confinement, RBAC, and SSRF/taint gates with modular `memory://help/audit/{lang}` profiles.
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

export const SECURITY_PROMPT_REVISION = AUDIT_PROMPT_REVISION

function buildSecurityAuditBody(ctx: AuditPromptBodyContext): string {
    const languageSection = buildAuditLanguageSection('security', ctx.language, ctx.rawTarget)
    return `# Adversarial Security Audit
${buildSharedAuditPreamble(ctx.target, 'file or module')}

1. Run a multi-pass security audit treating external inputs as untrusted. For focused/changed-file scopes (\`<= 20\` source files), audit directly without subagents.
   - *Large-scope baseline*: Run scans ${SHARED_BASELINE_SCAN_CONTRACT} before spawning read-only subagents across trust-boundary **partitions**.
   - *Partitioning & convergence*: In multi-pass loops, \`3\` consecutive passes with \`0\` open findings [\`3/3\`] mark a partition permanently passed (unfixed \`Low\` keeps \`recordAuditRun\` at \`'findings_open'\`).
   - *Large-scope probes*: Run a worker/chunk-graph probe for bundled sandboxes (zero host-only or CJS \`__require\` shims) and an auth-surface probe (scope/RBAC maps, tool/route filters, \`openWorldHint\`).
${languageSection}
   ${buildSubagentProtocolGuidance('code')}
   - **Severity Calibration**:
     - *Tiers*: Unblocked authz/tenant bypass, RCE/injection, secret leak, or path escape past backstops is **Critical**; missing ingress cap/auth ordering, SSRF/confinement flaw, sandbox escape, or RBAC parity gap is **High**; defense-in-depth hardening when backstops already hold is **Moderate** or **Low** (zero Critical/High is valid).
     - *Caps & convergence*: Cap parent table at 12 Moderate, 8 Low (never cap Critical/High). Default to fixing **Critical**, **High**, and **Moderate** findings only (ignoring **Low** by default, while always presenting **Low** findings and offering the user the choice to fix **Low** issues at approval).
   - **General Code**: SQL/command/template/deserialization injection, authN/authZ, memory/FFI soundness, secret redaction (CLI, logs, tracebacks, DB/cipher errors), and boundary validation.
   - **Agent Skills / MCP Tools**: Excessive agency, indirect prompt injection, tool poisoning / supply-chain (\`build.rs\`, proc-macros, \`go:generate\`, hooks), and cross-plugin attacks.
   - **External Integrations & \`SECURITY.md\`**: SSRF/DNS rebinding, redirect smuggling, excessive scopes, and \`SECURITY.md\` parity with live controls.
   - **Mandatory Deep-Security Gates (Always Run)**:
     1. **Pre-Validation Transform & DoS Ordering Audit**:
        - *Ingress order*: Enforce *rate limit -> byte/element/depth/header-timeout caps -> authN/authZ/filter/readonly -> strict schema validation -> normalization/healing -> execution*. No healer, normalizer, or deserializer (including string-vs-object schema depth parity pre-parse) may run before caps or constant-time auth (SHA-256 + constant-time equality).
        - *Regex & scanner complexity*: Avoid nested/overlapping quantifiers (single-pass $O(N)$ non-code spans, linear \`indexOf\` ANSI/CSI scanners, user-regex validators), regexes ending in a non-word literal followed by \`\\b\` (silently non-matching at EOF/whitespace), and \`O(N^2)\` unclosed-delimiter \`indexOf\` scans.
        - *Structured parsers & scalar bounds*: Replace regex guards over non-regular grammars (shell quoting, \`argv.join(' ')\`, SQL/JS/HTML/YAML/Markdown, URLs, paths) with $O(N)$ lexers/IRs, \`argv[]\` scanners, or AST/URL/path APIs. Bound scalar loop/alloc/\`LIMIT\` params to safe positive integers.
     2. **Untrusted Code/Sandbox, Deserialization, \`unsafe\`/FFI & Egress Audit** *(apply conditional checks only when present; language specifics in \`memory://help/audit/{lang}\`)*:
        - *Injection sinks*: Ban dynamic code/deserialization sinks and shell-interpolated subprocesses on untrusted input.
        - *When JS VM/worker sandboxes exist (lifecycle & isolation)*: Verify line-1 \`"use strict";\`, RPC/timer bridge teardown + \`ended = true\` latched before egress \`toJSON()\`/getters or error formatting, abort-signal + call-quota caps on sync bridges, null-prototype clones, prototype/shim freezing, \`env: {}\` isolation, and fatal eviction.
        - *When JS VM/worker sandboxes exist (IPC & escaping caps)*: Verify bounded pre-IPC serialization caps (depth, node count, string/key/\`RegExp.source\`, \`BigInt\` magnitude, eager \`seen\` cloning against getter TOCTOU, concurrent timer caps), escaping \`<\`/\`\\u2028\`/\`\\u2029\` in embedded JS JSON, and 1:1 traversal parity across skip-cache validators.
        - *When \`unsafe\`/FFI/cgo exists*: Verify concrete safety proofs, FFI panic-catching boundaries, and zero multi-threaded env-mutation races.
     3. **Multi-Tenant Parameter Threading, Scoped State & Path Confinement Audit**:
        - *Tenant scope*: Trace workspace/tenant and numeric project/owner scopes end-to-end across SQL \`WHERE\` clauses, \`PRAGMA trusted_schema = OFF\`, comment-stripped DDL/backup allowlists, exclusive lock-before-staging, atomic scope snapshot/restore, and wildcard \`*\`/unregistered workspace rejections on single-root mutations. Never reuse \`WHERE\` validators on \`ORDER BY\`/\`PARTITION BY\`.
        - *Env & path confinement*: Allowlist \`.env\` keys and sanitize subprocess env. Enforce TOCTOU-free confinement: reject blank paths, root-replacing joins, symlinks, Win32 UNC/device/ADS/reserved names, and wildcard path params via confined descriptor handles (\`O_NOFOLLOW\` paired with \`lstat\`, since \`O_NOFOLLOW\` is a no-op on \`win32\`, + \`fstat\` / \`realpath\` containment, \`0o600\`/\`0o700\` + \`O_EXCL\`).
     4. **Execution-Layer Filter, Namespace & RBAC Parity Check**:
        - Verify tool/route filters and hot-reload never bypass authN/authZ before healing; enforce readonly/filter and pre-dispatch caps across aliases, meta-dispatchers, sandboxes, fallbacks, and CLI; exclude admin/config tools from sandboxes by default.
        - Enforce OAuth/RBAC tier parity across tool calls, resource reads/subscriptions, prompt gets, and HTTP JSON-RPC batches; suppress host CWD/VCS/SCM probes on remote network transports; reject fail-open empty-identifier guards; and recognize all subcommand value flags in pre-interceptor \`--help\` scanners.
     5. **SSRF, Token/JWKS Fetch, Secret Redaction & Prompt-Injection Taint Trace**:
        - *SSRF & auth tokens*: Enforce deadlines, streaming body caps, disabled/validated redirects, \`https:\`-only origins without embedded credentials, and DNS-pinned private/reserved IPv4+IPv6 CIDR blocks (unmapping IPv4-mapped IPv6 addresses) across both webhooks and telemetry/OTLP exporters, plus JWT \`typ\` allowlists, non-whitespace \`sub\`, verified-email checks, and Host-header delimiter rejection.
        - *Secret redaction & stderr sanitization*: Redact secrets across logs, errors, CLI dumps, and DB pragmas; use prototype-safe maps; keep 1:1 redaction/fencing parity between resources and tools on shared tables; and sanitize remote HTTP \`statusText\` and untrusted CLI/path diagnostic tokens against ANSI/control-char/CRLF injection before \`stderr\` logging.
        - *Untrusted egress fencing*: Strip control chars, truncate before fencing, and apply per-response 128-bit nonce XML fencing (never caching pre-fenced strings across requests) on external, git, and DB text.
     6. **End-to-End Backstop Verification**: Trace ingress, dispatch, RBAC/importer, and storage pairing with concrete reproducers before reporting Critical or High findings.
2. **External Validation (Copilot — Opt-In)**: ${ctx.copilotInstruction}
3. Present findings table alongside ${buildClosedLoopProposalGuidance('adversarial-audit-security')}
4. Await approval before editing project files or adding an audit plan file to the repository (diagnostic scans are read-only; do NOT run read-only \`lint\`, \`typecheck\`, \`test\`, or \`build\` during audit passes).
5. After approval, apply fixes in phased stages:
   - *Implementation & hygiene*: prefer single-pass lexers/IRs, \`argv[]\` scanners, or AST/standard parsers over multi-token regexes; update or prune adjacent comments/JSDoc (\`[INTENT]\`/\`[INVARIANT]\`/\`[BOUNDARY]\`/\`[SIDE-EFFECT]\` AOC notes; path-neutral public/vendored files; \`<= 500\` lines).
   - *Validation & docs*: run sequential lint, typecheck, and targeted security tests (full suite at \`3/3\` convergence), and update \`SECURITY.md\` if controls changed.
   - *Cross-axis guard*: ${buildUnifiedCrossAxisSentence()}
   - ${buildClosedLoopApplySentence()}
${buildAuditCommitAndRunStep(6, 'security')}

${ctx.priorAuditSection}`
}

export function getSecurityAuditPromptDefinition(): InternalPromptDef {
    return buildAuditPromptDefinition({
        name: 'adversarial-audit-security',
        description:
            'Multi-pass adversarial security audit across TypeScript/JS, Python, PowerShell, Go, and Rust (threat modeling, ingress caps, confinement, authz/RBAC, SSRF, prompt injection). Optional parameters: target, language, copilot, workspace_id, project_number',
        tag: 'security-audit',
        heading: 'Prior security audits',
        copilotCommand: (t) =>
            `gh copilot -- -p "Perform a security audit on ${t} looking for injection vectors, path traversal, auth/authz gaps, data boundaries, and agent-specific risks like prompt injection, excessive agency, or tool poisoning." --allow-all`,
        body: (ctx) => buildSecurityAuditBody(ctx),
    })
}
