/**
 * Memory Journal MCP Server - Rust Adversarial Audit Profile
 */

import type { LanguageAuditProfile } from './types.js'

const FULL_MARKDOWN = `# Rust Adversarial Audit Gates (\`code-quality\`, \`comments\`, \`performance\`, \`security\`)

## 1. Parent Baseline & Complexity Scan (\`COMPLEXITY_OK\`)

- **File Ceiling (\`SCAN_OK\`)**: Production \`.rs\` source files (excluding \`target/\`, \`tests/\`, \`benches/\`, and \`#[cfg(test)]\`-only fixture files) must stay \`<= 500\` physical lines (\`451–500\` watch list). When an inline \`#[cfg(test)] mod tests { ... }\` block pushes a \`.rs\` file past \`470–500\` lines, extract unit tests into a sibling \`tests.rs\` submodule (\`#[cfg(test)] mod tests;\`) rather than deleting assertions, preserving private-item visibility.
- **Function Length & Nesting (\`COMPLEXITY_OK\`)**: Flag \`fn\` bodies \`> 80\` lines or control-flow nesting \`> 4\` (\`if\`, \`if let\`, \`match\`, \`for\`, \`while\`, \`loop\`; count \`else if\` chains as one level), using a temporary scratch token-aware brace/span scanner or \`clippy::cognitive_complexity\` / \`clippy::too_many_lines\`.

## 2. Code Quality Detectors

1. **Silent Error Drops & Immediate Drop-Guard Bugs**:
   - \`let _ = fallible_call()\`, \`.ok()\` discarding errors without logging/fallback rationale, or \`.unwrap_or_default()\` masking corrupt config/storage reads as empty success.
   - \`let _ = lock_or_guard()\`! Binding an RAII drop guard (\`MutexGuard\`, tracing \`EnteredSpan\`, temp-dir guard) to \`_\` drops it **immediately on that line** instead of at scope exit (must bind \`let _guard = ...\`).
2. **Production Panic Vectors**:
   - \`.unwrap()\`, bare \`.expect("")\` without invariant proof, \`panic!()\`, \`todo!()\`, \`unimplemented!()\`, or direct slice/map indexing (\`slice[i]\`, \`&str[a..b]\` byte-index UTF-8 boundary panic!) reachable from non-test production inputs.
3. **Lossy Numeric Casts & Arithmetic Overflow**:
   - Integer \`as\` casts (\`u64 as usize\`, \`usize as u32\`, \`i64 as u64\`) silently truncating or sign-wrapping instead of \`TryFrom::try_from\` + explicit error handling; float-to-integer \`as\` casts (\`f64 as i32\` saturating \`NaN -> 0\` and \`±Inf -> MIN/MAX\`) lacking \`val.is_finite()\` and explicit range/rounding checks.
   - Unchecked \`+\`, \`-\`, \`*\` on untrusted lengths/offsets/capacities (which wrap silently in \`--release\` builds without \`overflow-checks = true\`; require \`checked_add\` / \`checked_mul\` / \`saturating_*\`).
4. **Enum Exhaustiveness & Stale Suppressions**:
   - Wildcard \`_ =>\` arms on crate-internal \`enum\`s hiding newly added variants from compiler exhaustiveness checks.
   - Bare \`#[allow(...)]\` attributes without \`reason = "..."\` instead of \`#[expect(..., reason = "...")]\`.
5. **Async Blocking & Deadlock Traps**:
   - Holding a synchronous \`std::sync::MutexGuard\` or \`RwLockReadGuard\` across an \`.await\` point (or re-acquiring a non-reentrant lock in the same call chain).
   - Calling blocking \`std::fs::*\`, \`std::net::*\`, \`std::thread::sleep\`, or CPU-intensive synchronous hashing/compression directly inside \`async fn\` instead of \`tokio::task::spawn_blocking\`.
6. **Structural Parsing Over Fragile Regex**:
   - Reserve \`regex\` strictly for flat, bounded, single-token checks; replace multi-token regexes over CLI args, shell/SQL/JSON, URLs, or paths with \`clap\`/option-arity \`argv\` slices, \`serde_json\`, \`url::Url\`, \`Path::components()\`, or single-pass $O(N)$ tokenizers + exhaustive \`enum\`/\`match\` IRs.

## 3. Performance Gates

1. **Borrow-Checker Dodge Clones & String Churn**:
   - \`.clone()\` or \`.to_owned()\` / \`.to_string()\` inside hot loops where \`&str\`, \`&[T]\`, \`Cow<'_, str>\`, \`Arc<str>\`, or \`std::mem::take\` avoids heap allocation.
   - Public/internal helpers accepting \`&String\` / \`&Vec<T>\` instead of \`&str\` / \`&[T]\`, or \`format!(...)\` where \`write!(&mut buf, ...)\` reuses capacity.
2. **Collection Preallocation, Intermediate \`.collect()\` & Hashers**:
   - \`Vec::new()\` / \`HashMap::new()\` grown in loops of known bound without \`with_capacity\`.
   - Materializing \`.collect::<Vec<_>>()\` solely to iterate again instead of composing lazy iterators.
   - Repeated \`serde_json::to_value\` -> \`serde_json::from_value\` double-walks or parsing into untyped \`serde_json::Value\` on hot paths instead of typed \`#[derive(Deserialize)]\` (with \`Cow<'de, str>\` where zero-copy applies).
3. **Lock Contention, Future Size & Benchmark Hygiene**:
   - Global \`Arc<Mutex<...>>\` contended per item inside loops instead of batched updates, sharded maps, or channels.
   - Oversized \`Future\` state machines or \`enum\`s where one multi-KB variant bloats every instance on the stack (box cold large error/state variants).
   - Benchmarks (\`criterion\` / \`divan\`) missing \`std::hint::black_box\`, warm-up, or serial isolated execution.

## 4. Security Gates & Shift-Left Graduation

1. **\`Path::join\` Root-Replacement & Symlink Escape**:
   - **Critical Rust Footgun**: \`base_dir.join(user_path)\` **replaces \`base_dir\` completely** whenever \`user_path\` is absolute (or has a Windows drive/UNC prefix like \`\\foo\` or \`C:foo\`)! Never rely on \`Path::join\` alone. Validate \`user_path.components()\` (rejecting \`Component::Prefix\`, \`Component::RootDir\`, \`Component::ParentDir\`, and empty paths) and open via TOCTOU-free directory-confined descriptors (\`cap_std::fs::Dir\` or Linux \`openat2\` \`RESOLVE_BENEATH\`/\`RESOLVE_NO_SYMLINKS\`; note Unix \`O_NOFOLLOW\` only guards the final path component while user-space \`canonicalize\` + \`open\` has a TOCTOU race and fails with \`ENOENT\` on non-existent targets unless resolving the existing parent directory).
2. **Pre-Deserialization Bounds & DoS Ordering**:
   - Enforce rate limits, authN/authZ, and \`reader.take(MAX_BYTES)\` **before** \`read_to_end\`, \`read_to_string\`, \`serde_json::from_reader\`, \`bincode\`, or regex/AST parsing. Beware \`Vec::with_capacity(untrusted_len)\` OOM panics from wire headers — cap capacities and use \`try_reserve\`.
   - Use \`#[serde(deny_unknown_fields)]\` on strict security/config schemas.
3. **\`unsafe\`, FFI & Env Soundness**:
   - Flag every \`unsafe\` block lacking a concrete \`// SAFETY:\` proof of pointer alignment, validity, initialization, aliasing exclusivity (\`&mut\` UB), and lifetime bounds. Ban \`mem::transmute\` for enum/lifetime casts and unverified \`unsafe impl Send\`/\`Sync\`.
   - Flag multi-threaded \`std::env::set_var\` / \`remove_var\` (\`unsafe\` in Edition 2024 due to C \`getenv\` data races) and FFI callbacks missing \`catch_unwind\` across \`extern "C"\` boundaries.
4. **Injection, SSRF & Secret Hygiene**:
   - \`Command::new("sh").arg("-c")\` or unvalidated \`.env(...)\` inheritance on untrusted subprocesses; raw SQL string interpolation instead of \`sqlx::query\` / parameterized binds.
   - Outbound HTTP clients (\`reqwest::Client\`) missing connect/total timeouts, \`redirect::Policy::none()\` (or validated hops), and DNS-pinned private-CIDR SSRF blocks.
   - Secrets deriving \`Debug\`/\`Display\`/\`Serialize\` without redaction, lacking \`subtle::ConstantTimeEq\` comparison, or lacking \`zeroize::Zeroizing\` wipe-on-drop.
5. **Shift-Left Mechanical Graduation Targets**:
   - Graduate recurring Rust audit findings into \`[workspace.lints]\` + \`clippy.toml\` (\`cargo clippy --all-targets --all-features -- -D warnings\`), \`cargo deny check advisories bans licenses sources\`, \`cargo +nightly miri test\` (for \`unsafe\`), and \`cargo fuzz\`.

## 5. Comment & Docstring Hygiene

- **Scanner (\`COMMENT_SCAN_OK\`)**: Run a portable $O(N)$ lexer in a temporary scratch script outside the repo that handles raw strings (\`r#"..."#\`, \`br#"..."#\`) and **nested** \`/* /* ... */ */\` block comments, separating \`///\`/\`//!\` rustdoc from regular comments.
- **High-Signal Checks**: Flag rustdoc \`# Panics\`/\`# Errors\`/\`# Safety\` sections contradicting actual code, stale doc-test examples, dead commented-out blocks, bare \`#[allow(...)]\`/\`#[expect(...)]\` rationale omissions (presence stays owned by \`code-quality\`), and path leaks. Preserve \`// SAFETY:\` proofs, SPDX headers, and public rustdoc contracts.`

export const RUST_AUDIT_PROFILE: LanguageAuditProfile = {
    id: 'rust',
    displayName: 'Rust (Edition 2024 / 1.85–1.100+)',
    manifests: '`Cargo.toml`, `Cargo.lock`',
    extensions: ['.rs'],
    helpUri: 'memory://help/audit/rust',
    shiftLeftTooling: '`[workspace.lints]` + `clippy.toml` (`cargo clippy -- -D warnings`), `cargo-deny`, `miri`, or `cargo test` invariant tests',
    fullMarkdown: FULL_MARKDOWN,
    inlineOverlays: {
        'code-quality': `- **Active Language Overlay — Rust** (full checklist: \`memory://help/audit/rust\`; load host \`rust\` skill if installed):
     - *Complexity & Test Splits*: Measure \`COMPLEXITY_OK\` (\`fn\` \`> 80\` lines, nesting \`> 4\`) via a scratch token-aware brace scanner or \`clippy::cognitive_complexity\`; extract oversized inline \`#[cfg(test)] mod tests\` blocks to \`tests.rs\` submodules rather than trimming tests.
     - *Rust Traps*: Flag \`let _ = fallible()\`/\`.ok()\` silent drops, \`let _ = guard\` immediate RAII drop bugs (use \`let _guard =\`), non-test \`.unwrap()\`/\`panic!()\`/\`todo!()\`/\`slice[i]\`/\`&str[a..b]\` UTF-8 panics, lossy integer \`as\` casts (use \`TryFrom\`), float \`as\` casts missing \`is_finite()\`/range checks, unchecked release-wrapping arithmetic (\`checked_*\`/\`saturating_*\`), crate-internal \`_ =>\` enum wildcards, bare \`#[allow]\` without \`#[expect(..., reason = "...")]\`, and sync \`std::sync::MutexGuard\` or blocking \`std::fs\` across \`.await\`.`,
        comments: `- **Active Language Overlay — Rust** (full checklist: \`memory://help/audit/rust\`; load host \`rust\` skill if installed):
     - *Comment Probe*: Run a portable $O(N)$ lexer in a parent scratch script aware of raw strings (\`r#"..."#\`) and nested \`/* */\` block comments.
     - *Rust Comment Traps*: Flag rustdoc (\`///\`/\`//!\`) \`# Errors\`/\`# Panics\`/\`# Safety\` drift, dead commented-out code, bare \`#[allow(...)]\` rationale wording omissions (presence stays owned by \`code-quality\`), and path leaks. Preserve \`// SAFETY:\` proofs, SPDX headers, and public rustdoc contracts.`,
        performance: `- **Active Language Overlay — Rust** (full checklist: \`memory://help/audit/rust\`; load host \`rust\` skill if installed):
     - *Ownership, Allocation & Async Hot Paths*: Flag borrow-dodge \`.clone()\`/\`.to_string()\` in loops (prefer \`&str\`/\`&[T]\`/\`Cow\`/\`mem::take\`), \`&String\`/\`&Vec<T>\` params, loop \`Vec\`/\`HashMap\` without \`with_capacity\`, redundant intermediate \`.collect::<Vec<_>>()\`, \`serde_json::Value\` double-walks over typed \`Deserialize\`, per-item \`Arc<Mutex<_>>\` contention, unboxed huge \`Future\`/\`enum\` variants, and \`criterion\`/\`divan\` benchmarks missing \`black_box\` or serial isolation.`,
        security: `- **Active Language Overlay — Rust** (full checklist: \`memory://help/audit/rust\`; load host \`rust\` skill if installed):
     - *Rust Soundness, Confinement & DoS Boundaries*: Guard \`base.join(user_path)\` root-replacement (\`Path::new("/base").join("/etc/passwd") == "/etc/passwd"\`!) by rejecting \`Prefix\`/\`RootDir\`/\`ParentDir\` components + opening via TOCTOU-free \`cap_std::fs::Dir\` (note \`O_NOFOLLOW\` only guards the final component and \`canonicalize\` has TOCTOU/\`ENOENT\` caveats). Enforce \`reader.take(MAX_BYTES)\` + \`try_reserve\` *before* \`serde\`/\`bincode\` deserialization, \`#[serde(deny_unknown_fields)]\`, \`// SAFETY:\` proofs + \`unsafe_op_in_unsafe_fn\` + \`catch_unwind\` on FFI, no multi-threaded \`env::set_var\`, \`Command::new\` argv lists, custom redacted \`Debug\` + \`subtle::ConstantTimeEq\` + \`zeroize\` on secrets, and DNS-pinned \`reqwest\` SSRF blocks.`,
        'plan-review': `- **Language Profile — Rust** (\`memory://help/audit/rust\`; load host \`rust\` skill if installed): Enforce type-driven domain modeling (enums/newtypes, \`thiserror\` for libs vs \`anyhow\` for bins, zero non-test \`.unwrap()\`), \`TryFrom\`/\`checked_*\` arithmetic, \`Send\` futures without sync locks/I/O across \`.await\`, \`cap-std\` + \`Component\` path confinement, \`Read::take\` pre-\`serde\` caps, \`[workspace.lints]\`, and sequential \`cargo fmt --check -> cargo clippy -- -D warnings -> cargo test --all-features -> cargo deny\` gates.`,
    },
}
