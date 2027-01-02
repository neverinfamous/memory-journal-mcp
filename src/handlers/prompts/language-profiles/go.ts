/**
 * Memory Journal MCP Server - Go Adversarial Audit Profile
 */

import type { LanguageAuditProfile } from './types.js'

const FULL_MARKDOWN = `# Go Adversarial Audit Gates (\`code-quality\`, \`comments\`, \`performance\`, \`security\`)

## 1. Parent Baseline & Complexity Scan (\`COMPLEXITY_OK\`)

- **File Ceiling (\`SCAN_OK\`)**: Production \`.go\` files (excluding \`*_test.go\`, \`vendor/\`, and generated \`*.pb.go\` / \`*_gen.go\` files with \`// Code generated .* DO NOT EDIT\\.\`) must stay \`<= 500\` physical lines (\`451–500\` watch list).
- **AST Complexity (\`COMPLEXITY_OK\`)**: Flag functions \`> 80\` lines or control-flow nesting \`> 4\` (\`if\`, \`for\`, \`switch\`, \`type switch\`, \`select\`; count \`else if\` chains as one level). Use a temporary scratch Go AST script (\`go/parser\` + \`go/ast\`) or \`golangci-lint\` (\`gocognit\`, \`gocyclo\`, \`nestif\`) from outside the target repository.

## 2. Code Quality Detectors

1. **Silent Error Drops & Defer Write Loss**:
   - Blank-identifier assignments discarding fallible results (\`_ = fn()\`, \`res, _ := ...\`) without an explicit infallibility comment.
   - Bare \`defer f.Close()\` on **writable** \`os.File\` / \`io.WriteCloser\` / archive writers where delayed flush failures on \`Close()\` silently report success (close explicitly before returning, or declare a named \`(err error)\` return so \`defer func() { err = errors.Join(err, f.Close()) }()\` propagates the close failure).
2. **Typed-\`nil\` Interface & Error Wrapping Defects**:
   - Functions returning concrete pointer error types (\`*MyError\`) or assigning a typed \`nil\` pointer to an \`error\`/\`io.Reader\` interface variable (\`err != nil\` evaluates \`true\`).
   - Double-handling errors (logging AND returning the same error) or matching \`err.Error()\` substrings instead of \`errors.Is\` / \`errors.As\` / \`errors.AsType[T]\`.
3. **Context & Goroutine Lifecycle Leaks**:
   - Replacing an incoming \`ctx\` with \`context.Background()\` / \`context.TODO()\` inside request or command handlers.
   - Missing \`defer cancel()\` immediately after \`context.WithTimeout\` / \`WithCancel\`.
   - Goroutines lacking a bounded exit path (\`ctx.Done()\`) or completion wait (\`WaitGroup\` / \`errgroup\`), or goroutines spawned inside \`init()\`.
4. **Slice/Map Aliasing & Unsynchronized State**:
   - Storing caller-owned slices/maps directly on long-lived structs or returning internal slices/maps without copying.
   - Concurrent \`map\` reads+writes without \`sync.RWMutex\` (unrecoverable runtime fatal crash), copying structs containing \`sync.Mutex\`/\`WaitGroup\`, or embedding exported \`sync.Mutex\`.
5. **CLI & HTTP Flag/Param Drift**:
   - \`flag.FlagSet\` / Cobra flags or query params parsed with loose \`strconv.Atoi\` without positive/range checks, blank path flags falling back to \`.\` via \`filepath.Clean("")\` (\`filepath.Clean("") == "."\`!), or \`os.Exit(1)\` bypassing \`defer\` teardown in inner helpers.
6. **Structural Parsing Over Fragile Regex**:
   - Reserve \`regexp\` strictly for flat, bounded, single-token checks; replace multi-token regexes over CLI flags, SQL/JSON, URLs, or paths with \`flag\`/option-arity \`os.Args\` scanners, \`go/parser\`/\`encoding/json\`, \`net/url\`, \`os.OpenRoot\`/\`filepath\`, or single-pass $O(N)$ scanners + \`switch\` dispatch.

## 3. Performance Gates

1. **\`database/sql\` & I/O Resource Discipline**:
   - Missing \`defer rows.Close()\` **and** missing post-loop \`if err := rows.Err(); err != nil\` (silently truncating mid-stream DB failures).
   - N+1 query loops, unclosed \`resp.Body.Close()\` (or failing to drain small bodies preventing HTTP keep-alive connection reuse), and unconfigured \`db.SetMaxOpenConns\` / \`SetConnMaxLifetime\`.
2. **Hot-Path Allocation & Escape Elimination**:
   - Growing slices/maps inside known-size loops without \`make([]T, 0, n)\` / \`make(map[K]V, n)\`.
   - \`fmt.Sprintf\` or \`reflect.*\` on hot serialization/key paths replaceable by \`strconv.Append*\`, \`strings.Builder\` (\`Grow\`), or \`bytes.Buffer\` pooling (\`sync.Pool\` resetting length and capping oversized buffers before \`Put\` to avoid memory pinning).
   - \`time.After\` inside \`for\`/\`select\` loops (use reusable \`time.NewTimer\`), and \`strings.Split\` where \`strings.SplitSeq\` (\`Go 1.24+\`) avoids slice allocation.
   - Retaining tiny sub-slices of multi-MB byte buffers without \`slices.Clone\`.
3. **Concurrency Contention & Benchmarks**:
   - Unbounded goroutine fan-out (\`for _, x := range items { go ... }\`) instead of \`errgroup.SetLimit(N)\`.
   - Coarse \`sync.Mutex\` held across network/disk I/O or lock upgrades.
   - Benchmarks missing \`b.Loop()\` (\`Go 1.24+\`), \`-benchmem\`, serial multi-sample \`-count\`, or \`benchstat\` verification.

## 4. Security Gates & Shift-Left Graduation

1. **Filesystem Traversal & Symlink Escape (\`os.Root\`)**:
   - Flag \`filepath.Join(base, untrusted)\` and user-space \`filepath.EvalSymlinks\` + \`os.Open\` TOCTOU pairs (\`filepath.Join\` cleans \`..\` lexically, and \`filepath.Clean\` does not resolve symlinks).
   - On \`Go 1.24+\`, require directory-confined \`os.OpenRoot(base)\` (\`*os.Root\`, \`defer root.Close()\`, \`0o600\`/\`0o700\` modes, \`os.O_EXCL\` on temp/lock creation, and Unix \`Root.Chmod\`/\`Chown\`/\`Chtimes\` caveats). Reject blank paths before \`filepath.Clean("")\` turns \`""\` into \`"."\`.
2. **HTTP Ingress Ordering & Slowloris / Body DoS**:
   - Flag \`http.ListenAndServe\` or \`&http.Server{}\` missing \`ReadHeaderTimeout\` (Slowloris vector), \`ReadTimeout\`, \`WriteTimeout\`, and \`IdleTimeout\`.
   - Enforce \`http.MaxBytesReader(w, r.Body, maxBytes)\` *before* \`io.ReadAll\` or \`json.NewDecoder(r.Body).Decode(...)\`.
   - Flag \`httputil.ReverseProxy.Director\` across all Go versions (\`X-Forwarded-*\` spoofing and \`Connection\` hop-by-hop header-stripping vector; require \`ReverseProxy.Rewrite\`).
3. **Injection, Template XSS, SSRF & Crypto**:
   - SQL string concatenation/\`fmt.Sprintf\`, \`exec.Command("sh", "-c", ...)\`, and \`text/template\` (or \`template.HTML(...)\` casts) used on untrusted HTML outputs instead of context-escaping \`html/template\`.
   - Outbound \`http.Client\` lacking a timeout, redirect policy (\`CheckRedirect\`), and DNS-resolved IP check (\`net.Dialer.Control\` calling \`addr.Unmap()\` before rejecting loopback, RFC1918, link-local \`169.254.0.0/16\`, and IPv6 ULA/link-local CIDRs).
   - \`math/rand\` (\`v1\`/\`v2\`) for secrets, \`==\` or unhashed variable-length \`subtle.ConstantTimeCompare\` (hash variable-length secrets with \`sha256.Sum256\` first, or \`hmac.Equal\` for MACs), or \`tls.Config{InsecureSkipVerify: true}\`.
4. **Shift-Left Mechanical Graduation Targets**:
   - Graduate recurring Go audit findings into \`.golangci.yml\` (\`golangci-lint\` v2: \`errcheck\`, \`errorlint\`, \`govet\` (incl. \`copylocks\`), \`staticcheck\`, \`bodyclose\`, \`sqlclosecheck\`, \`gosec\`, \`gocognit\`, \`contextcheck\`, \`modernize\`), \`go tool govulncheck ./...\`, and \`go test -race ./...\`.

## 5. Comment & Docstring Hygiene

- **Scanner (\`COMMENT_SCAN_OK\`)**: Parse comments via \`go/parser.ParseFile(..., parser.ParseComments)\` in a temporary scratch script outside the repo, skipping generated files carrying \`// Code generated .* DO NOT EDIT\\.\`.
- **High-Signal Checks**: Flag godoc comments contradicting exported symbol names/behavior, stale parameter/error descriptions, dead commented-out blocks, bare \`//nolint\` directives lacking rationale wording (presence stays owned by \`code-quality\`), and path leaks. Preserve \`//go:build\`, \`//go:embed\`, \`//go:generate\`, \`// +build\`, \`// Code generated\`, and SPDX headers.`

export const GO_AUDIT_PROFILE: LanguageAuditProfile = {
    id: 'go',
    displayName: 'Go (1.24–1.27+)',
    manifests: '`go.mod`, `go.work`',
    extensions: ['.go'],
    helpUri: 'memory://help/audit/go',
    shiftLeftTooling: '`golangci-lint` v2 (`.golangci.yml`: `errcheck`/`errorlint`/`govet`/`staticcheck`/`bodyclose`/`sqlclosecheck`/`gosec`), `govulncheck`, or `go test -race`',
    fullMarkdown: FULL_MARKDOWN,
    inlineOverlays: {
        'code-quality': `- **Active Language Overlay — Go** (full checklist: \`memory://help/audit/go\`; load host \`go\` skill if installed):
     - *AST Complexity*: Measure \`COMPLEXITY_OK\` (\`func\` \`> 80\` lines, nesting \`> 4\`, skipping \`*_test.go\` & generated \`*.pb.go\`) via a scratch \`go/parser\`+\`go/ast\` script or \`golangci-lint\`.
     - *Go Error & Context Traps*: Flag blank \`_ = fn()\` error drops, bare \`defer f.Close()\` on writable files (require explicit close or named \`(err error)\` + \`errors.Join\`), concrete pointer error returns causing typed-\`nil\` non-nil \`error\` interfaces, \`context.Background()\` inside handlers, and missing \`defer cancel()\`.
     - *Concurrency, Aliasing & Path Traps*: Flag fire-and-forget goroutines lacking \`ctx.Done()\`/\`WaitGroup\`/\`errgroup\`, uncopied boundary slices/maps, concurrent \`map\` access, copied \`sync.Mutex\` structs, and \`filepath.Clean("") -> "."\` blank-path fallbacks.`,
        comments: `- **Active Language Overlay — Go** (full checklist: \`memory://help/audit/go\`; load host \`go\` skill if installed):
     - *Comment Probe*: Use \`go/parser\` with \`parser.ParseComments\` in a parent scratch script (or portable $O(N)$ backtick-raw-string-aware lexer); skip \`// Code generated ... DO NOT EDIT.\` files.
     - *Go Comment Traps*: Flag godoc symbol/behavior drift, dead commented-out code, bare \`//nolint\` rationale omissions (presence stays owned by \`code-quality\`), and path leaks. Preserve \`//go:build\`, \`//go:embed\`, \`//go:generate\`, and SPDX compiler directives.`,
        performance: `- **Active Language Overlay — Go** (full checklist: \`memory://help/audit/go\`; load host \`go\` skill if installed):
     - *SQL, Allocations & Loops*: Flag missing \`rows.Close()\` / \`rows.Err()\` / \`resp.Body.Close()\`, N+1 SQL loops, unallocated \`make([]T, 0, n)\` / \`make(map[K]V, n)\`, and hot-path \`fmt.Sprintf\`/\`reflect\` (prefer \`strconv.Append*\`/\`strings.Builder\`).
     - *Timers, Concurrency & Benchmarks*: Flag \`time.After\` in loops (use \`time.NewTimer\`), \`strings.Split\` over \`strings.SplitSeq\`, sub-slices pinning large buffers (\`slices.Clone\`), unbounded goroutine fan-out (\`errgroup.SetLimit\`), and benchmarks missing \`b.Loop()\`, \`-benchmem\`, serial \`-count=10\`, or \`benchstat\`.`,
        security: `- **Active Language Overlay — Go** (full checklist: \`memory://help/audit/go\`; load host \`go\` skill if installed):
     - *Go Confinement & HTTP Boundaries*: Flag \`filepath.Join(base, untrusted)\` / \`EvalSymlinks\` TOCTOU (require \`os.OpenRoot(base)\` \`*os.Root\` on Go 1.24+ and reject blank \`""\` before \`filepath.Clean\`), \`http.Server\` missing \`ReadHeaderTimeout\`/timeouts, missing \`http.MaxBytesReader\` pre-\`json.Decoder\`, and \`httputil.ReverseProxy.Director\` (require \`Rewrite\`).
     - *Injection, SSRF & Crypto*: Flag \`exec.Command("sh", "-c")\`, \`text/template\` XSS, \`net.Dialer.Control\` SSRF checks missing \`addr.Unmap()\`, \`math/rand\` tokens, and unhashed variable-length \`subtle.ConstantTimeCompare\` (SHA-256 hash first).`,
        'plan-review': `- **Language Profile — Go** (\`memory://help/audit/go\`; load host \`go\` skill if installed):
  - Enforce \`ctx context.Context\` first parameter + bounded \`errgroup.SetLimit\` goroutine lifetimes, \`error\` interface returns (\`%w\` / \`errors.Is\` / \`errors.AsType\`), and defensive slice/map boundary copies.
  - Enforce \`os.OpenRoot\` path confinement, \`http.Server\` timeouts + \`MaxBytesReader\`, and sequential \`gofmt -> go vet -> golangci-lint -> go test -race -> govulncheck\` gates.`,
    },
}
