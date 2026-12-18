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

1. Perform a multi-pass security audit. For large audits, run baseline scans ${SHARED_BASELINE_SCAN_CONTRACT}, an isolated worker/chunk-graph probe when bundled sandboxes exist (\`node:module\` \`builtinModules\`, zero CJS \`__require\` shims), and a deterministic auth-surface probe (scope/RBAC maps, tool/route filters, \`openWorldHint\`) before spawning parallel read-only subagents partitioned by trust boundary. Treat external inputs as untrusted.
${languageSection}
   ${buildSubagentProtocolGuidance('code')}
   - **General Code**: SQL/command/template/deserialization injection, authN/authZ, memory/FFI soundness, secret redaction (CLI, logs, tracebacks, \`Debug\`, DB/cipher errors), and boundary validation.
   - **Agent Skills / MCP Tools**: Excessive agency, indirect prompt injection, tool poisoning / supply-chain (\`build.rs\`, proc-macros, \`go:generate\`, hooks), and cross-plugin attacks.
   - **External Integrations & \`SECURITY.md\`**: SSRF/DNS rebinding, redirect smuggling, excessive scopes, and \`SECURITY.md\` parity with live controls.
   - **Mandatory Deep-Security Gates (Always Run)**:
     1. **Pre-Validation Transform & DoS Ordering Audit**: Enforce strict ingress ordering (*rate limit -> byte/element/depth/header-timeout caps -> authN/authZ/filter/readonly -> strict schema validation -> normalization/healing -> execution*). Verify no healer, normalizer, deserializer (\`JSON.parse\`, \`serde\`, Pydantic, XML/archive readers—require Go \`http.Server\` \`ReadHeaderTimeout\`+\`MaxBytesReader\`, Rust \`Read::take\`+\`try_reserve\`, Python \`tarfile\` \`filter="data"\`+\`defusedxml\`, string-vs-object schema depth parity pre-parse), ReDoS-prone regex (single-pass $O(N)$ non-code spans, linear \`indexOf\` ANSI/CSI scanners, horizontal \`[ \\t]*\` after \`^\`, no overlapping \`\\s+\` + \`.*\`/\`.+\` header regexes, user-regex validators rejecting nested quantifiers), or regex guard over non-regular grammars (shell quoting/pipelines, \`argv.join(' ')\`, SQL/JS/HTML/YAML/Markdown, URLs, paths—require $O(N)$ lexers/IRs, \`argv[]\` scanners, AST/URL/path APIs) runs *before* rate limits, byte/element/DAG caps, or constant-time auth (SHA-256 \`timingSafeEqual\`/\`hmac.compare_digest\`/\`subtle::ConstantTimeEq\`), and verify wire record schemas reject own \`__proto__\`/\`constructor\`/\`prototype\` keys before parsing strips them.
     2. **Untrusted Code/Sandbox, Deserialization, \`unsafe\`/FFI & Egress Audit**: Ban dynamic code/deserialization sinks (\`eval\`/\`exec\`/\`pickle\`/unsafe \`yaml.load\`/PowerShell \`Invoke-Expression\`/\`ScriptBlock::Create\`) and shell-interpolated subprocesses (\`sh -c\`, \`cmd /c\`, \`shell=True\`). When the target runs a JS VM/worker sandbox, verify line-1 \`"use strict";\` Directive Prologue, RPC bridge close (including synchronous auxiliary helper bridges) + timer clear + \`ended = true\` latched *before* egress \`toJSON()\`/getters or error formatting, abort-signal + call-quota + memoization on auxiliary sync bridges, pre-allocation array-length, variadic arg-count, 0-byte buffer leaf & node-count caps on RPC argument unwrappers before \`postMessage\` (cumulative string/key/\`RegExp.source\` & \`BigInt\` caps, snapshot length/entries + eager \`seen\` cloning stopping getter TOCTOU, O(1) boxed-\`String\` check, fail-closed \`RangeError\` on depth, intrinsic getters + \`buffer.byteLength\` + \`util.types\` + \`Map\`/\`Set\`/\`Error\` recursion, \`BigInt\` magnitude caps across all worker snapshotters + concurrent timer caps), bounded null-prototype clones, ES lexical edge cases + post-heal re-validation, prototype freezing, \`env: {}\` isolation, fatal eviction, and escaping \`<\`, \`\\u2028\`, and \`\\u2029\` beyond bare \`JSON.stringify()\`, plus 1:1 traversal parity (own keys, buffer/typed counts, lower-bound bytes) between skip-cache stampers and skipped validators. For Rust/Go \`unsafe\`/FFI/cgo, verify \`// SAFETY:\` proofs, \`unsafe_op_in_unsafe_fn\`, FFI \`catch_unwind\`, and zero multi-threaded \`env::set_var\` races.
     3. **Multi-Tenant Parameter Threading, Scoped State & Path Confinement Audit**: Trace tenant/workspace and numeric project/owner scopes end-to-end across SQL \`WHERE\` clauses, SQLite \`PRAGMA trusted_schema = OFF\`, comment-stripped DDL/backup allowlists, exclusive lock-before-staging, atomic scope snapshot/restore, and wildcard \`*\`/unregistered workspace rejections on single-root mutations (never reuse \`WHERE\` validators on \`ORDER BY\`/\`PARTITION BY\`; ensure depth-capped recursive-to-iterative parsers preserve active grammar mode and snapshot mutable lexical-scope sets before enqueueing deferred frames). Verify \`.env\` loaders allowlist app-owned keys and subprocesses sanitize inherited environments (passing \`-NoProfile -NonInteractive\` to child PowerShell). Enforce TOCTOU-free filesystem confinement: reject blank paths (before \`filepath.Clean("")\`/\`Path("")\` resolve to \`"."\`), root-replacing joins (Rust \`Path::join("/x")\`, Python \`Path(base) / "/x"\`), symlinks, Win32 UNC/device (\`/^[\\\\/]{2}/\`), ADS colons, reserved device names, trailing dots, and PowerShell \`-Path\` wildcards (require \`-LiteralPath\`), using directory-confined handles (Go \`os.OpenRoot\`, Rust \`cap-std\`, Node/Python single-open \`O_NOFOLLOW\` + \`fstat\`/\`handle.stat()\` descriptor I/O + \`realpath\`/\`is_relative_to\`, \`0o600\`/\`0o700\` + \`O_EXCL\`).
     4. **Execution-Layer Filter, Namespace & RBAC Parity Check**: Verify tool/route filters (and hot-reload) never skip authN/authZ ahead of healing, enforce compound \`readonly,+<tool>\` and pre-dispatch element/size-cap parity across aliases, meta-dispatchers, sandboxes, fallbacks, and CLI, exclude admin/config tools from sandboxes unless explicitly enabled, enforce OAuth scope/RBAC tier parity (\`viewer\`/\`member\`/\`admin\`) across \`tools/call\`, \`resources/read\`, \`resources/subscribe\`, \`prompts/get\`, and HTTP JSON-RPC batch arrays (\`Array.isArray(body)\`), enforce remote-transport CWD suppression parity across all VCS/SCM/fs tool families and resources (placing guards before CWD-probing branches and suppressing host \`getRepoInfo\`/\`git log\`/\`detectedOwner\`), reject fail-open empty-identifier guards (\`if (id !== "")\`), and recognize every subcommand value flag in pre-interceptor \`--help\` scanners.
     5. **SSRF, Token/JWKS Fetch, Secret Redaction & Prompt-Injection Taint Trace**: Verify outbound HTTP/JWKS/OAuth fetches enforce deadlines, streaming body caps, disabled/validated redirects, \`https:\`-only origins without embedded credentials, and DNS-pinned private/reserved IPv4+IPv6 CIDR blocks (calling Go \`addr.Unmap()\` so \`::ffff:127.0.0.1\` cannot bypass IPv4 blocks; covering \`198.18.0.0/15\`, \`fec0::/10\`, link-local, ULA, ISATAP), plus JWT \`typ\` allowlists, non-whitespace \`sub\`, \`email_verified === true\`, Host-header delimiter rejection, and Go \`ReverseProxy.Rewrite\` over \`Director\`. Verify sensitive-key redaction across all logs, errors, CLI dumps, \`Debug\`/\`SecretStr\`/\`zeroize\` types, and SQLCipher pragmas; prototype-safe lookup maps; 1:1 redaction/fencing parity between resources and tools querying the same system tables; and C0/C1 + \`\\u2028\`/\`\\u2029\` stripping + truncate-before-fencing + per-response 128-bit \`<untrusted_remote_content_<32-hex>>\` nonce fencing (with \`ttlMs: 0\`, zero unfenced duplicate fields alongside digests, and never caching pre-fenced strings across requests) across external/git/GitHub/DB text and generated Markdown.
     6. **End-to-End Backstop Verification & Prompt Evolution**: Trace ingress, dispatch, RBAC/importer, and storage pairing with reproducers before Critical/High; propose **\`AP1\`–\`APn\`** updates for blind spots and bump \`AUDIT_PROMPT_REVISION\` when hardened.
2. **External Validation (Copilot — Opt-In)**: ${ctx.copilotInstruction}
3. Present findings table alongside ${buildClosedLoopProposalGuidance('adversarial-audit-security')}
4. Await approval before applying fixes. Diagnostic scans are part of the audit; do not edit project files until the user approves the plan.
5. After approval, apply fixes (replacing brittle multi-token regex guards with single-pass lexers/IRs, declarative \`argv[]\` scanners, or AST/standard parsers), update or prune adjacent comments/JSDoc/docstrings (adding concise \`[INTENT]\`/\`[INVARIANT]\`/\`[BOUNDARY]\`/\`[SIDE-EFFECT]\` AOC notes where needed, keeping public/vendored files path-neutral and files \`<= 500\` lines), run the target language's sequential linter, type/compiler check, and targeted security regression tests (deferring full suites until final convergence), and update \`SECURITY.md\` if controls changed. ${buildClosedLoopApplySentence()}
${buildAuditCommitAndRunStep(6, 'security')}

If the Prior security audits section below resolved to \`default\` or a fallback workspace not matching the target repo, query once by tag \`security-audit\` in \`readonly: true\` mode for the target repo's registered \`workspace_id\` and \`project_number\`.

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
