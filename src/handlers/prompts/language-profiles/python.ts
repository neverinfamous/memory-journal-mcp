/**
 * Memory Journal MCP Server - Python Adversarial Audit Profile
 */

import type { LanguageAuditProfile } from './types.js'

const FULL_MARKDOWN = `# Python Adversarial Audit Gates (\`code-quality\`, \`comments\`, \`performance\`, \`security\`)

## 1. Parent Baseline & Complexity Scan (\`COMPLEXITY_OK\`)

- **File Ceiling (\`SCAN_OK\`)**: Non-test \`.py\` source files (excluding \`test_*.py\`, \`*_test.py\`, \`conftest.py\`, \`.venv/\`, \`__pycache__/\`, \`build/\`, \`dist/\`, \`migrations/\`) must stay \`<= 500\` physical lines (\`451–500\` watch list).
- **AST Complexity (\`COMPLEXITY_OK\`)**: Flag \`def\` / \`async def\` functions \`> 80\` lines or control-flow nesting \`> 4\` (\`if\`, \`for\`, \`async for\`, \`while\`, \`try\`, \`with\`, \`async with\`, \`match\`; count \`elif\` chains as one level) via a temporary scratch script using Python's built-in \`ast\` module (\`python <scratch>/complexity.py\`) or \`ruff check --select C901,PLR0912,PLR0915\`.

## 2. Code Quality Detectors

1. **Silent \`except\` & Swallowed Tracebacks**:
   - Bare \`except:\`, \`except Exception: pass\`, \`except BaseException:\` catching \`KeyboardInterrupt\`/\`SystemExit\`/\`asyncio.CancelledError\`, \`contextlib.suppress(Exception)\` around mutating operations, or re-raising without \`raise NewError(...) from err\` (or returning \`{ "success": True }\` / \`[]\` on failure).
2. **Mutable Defaults, Late-Binding Closures & Boundary Drift**:
   - Mutable default arguments (\`def f(items=[], cfg={})\`) or mutable class attributes shared across instances (\`dataclass\` missing \`field(default_factory=...)\`).
   - Loop variables captured by late-binding lambdas/closures inside comprehensions or \`asyncio\` callbacks without default-arg binding.
   - Pydantic v2 / CLI (\`argparse\`, \`typer\`, \`click\`) / FastAPI parameters accepted in schemas (\`extra="ignore"\` instead of \`ConfigDict(extra="forbid")\` on strict inputs) but dropped or coerced loosely (\`bool("false") == True\`, loose \`int()\` without positive bounds, blank \`Path("")\` resolving to \`Path(".")\` / CWD!).
3. **Type-Safety Escape Hatches & Suppressions**:
   - Unjustified \`Any\`, \`typing.cast(...)\` without runtime validation, bare \`# type: ignore\` / \`# ty: ignore\` / \`# noqa\` / \`# ruff: noqa\` lacking explicit rule codes, or \`== None\` / \`== True\` instead of \`is None\` / \`is True\`.
4. **Resource, File-Handle & Subprocess Teardown**:
   - \`open(...)\`, \`tempfile.NamedTemporaryFile\`, \`httpx.Client\`/\`AsyncClient\`, \`aiohttp.ClientSession\`, DB cursors/connections, or \`subprocess.Popen\` opened outside \`with\` / \`async with\` context managers.
   - \`asyncio.create_task(...)\` fire-and-forget tasks whose reference is not retained in a set (risking mid-flight garbage collection!) or \`asyncio.gather(..., return_exceptions=False)\` leaking sibling background tasks instead of \`asyncio.TaskGroup\` (\`Python 3.11+\`).
5. **Structural Parsing Over Fragile Regex**:
   - Reserve \`re\` strictly for flat, bounded, single-token checks; replace multi-token regexes over CLI args, shell quoting, SQL/JSON/YAML/HTML, URLs, or paths with \`argparse\`/\`shlex.split\`, \`ast\`/\`json\`/\`yaml.safe_load\`, \`urllib.parse\`, \`pathlib\`, or single-pass $O(N)$ lexers + typed \`match\`/\`case\` IRs.

## 3. Performance Gates

1. **Blocking Calls Inside \`async def\` Event Loops**:
   - Synchronous \`requests.*\`, \`time.sleep\`, \`Path.read_text\` / \`open()\`, synchronous \`sqlite3\` / \`psycopg2\` queries, or \`subprocess.run\` called directly inside \`async def\` handlers (stalling the entire event loop; require \`httpx.AsyncClient\`, \`asyncio.sleep\`, \`asyncio.to_thread\`, \`aiosqlite\`/\`asyncpg\`, or \`asyncio.create_subprocess_exec\`).
2. **ORM / SQLite N+1 Queries & Serialization Churn**:
   - SQLAlchemy / Django ORM lazy-attribute N+1 queries inside loops (require \`selectinload\` / \`joinedload\` / \`select_related\` / \`prefetch_related\` and narrow \`.only()\` / \`SELECT\` projections).
   - Repeated \`json.loads\`/\`json.dumps\` or Pydantic \`model_dump()\` -> \`json.dumps()\` double-walks (prefer \`model_validate_json()\` / \`model_dump_json()\`), string \`+=\` concatenation in loops (\`"".join(...)\`), \`re.compile\` or \`BaseModel\` schema creation inside hot loops, and unbounded \`@functools.lru_cache(maxsize=None)\` on request-derived keys causing memory leaks.
3. **Startup & Benchmark Hygiene**:
   - Heavy top-level CLI imports delaying \`--help\` / fast paths (use \`lazy import\` on Python \`3.15+\` or function-local lazy imports), and performance claims lacking \`pytest-benchmark\`, \`timeit\`, or Python \`3.15\` Tachyon / \`cProfile\` measurements across warm runs.

## 4. Security Gates & Shift-Left Graduation

1. **Code Execution, Deserialization & Subprocess Injection**:
   - Ban \`eval()\`, \`exec()\`, \`compile()\`, \`pickle.loads()\`, \`marshal.loads()\`, \`shelve\`, and \`yaml.load()\` without \`SafeLoader\` (\`yaml.safe_load()\` only) on any external or persisted input.
   - Ban \`subprocess.run(..., shell=True)\`, \`os.system\`, and \`os.popen\`; pass explicit \`list[str]\` argv arrays with \`shell=False\` and sanitized \`env=\`.
   - Ban f-string / \`%\` / \`.format()\` SQL assembly (use parameterized placeholders or Python \`3.14+\` \`t"..."\` template processors that emit bound parameters).
2. **Filesystem \`Path\` Overwrite, Archive Slip & Symlink TOCTOU**:
   - **Critical \`pathlib\` Trap**: \`Path("/safe/base") / "/etc/passwd"\` **discards \`/safe/base\`** and evaluates to \`Path("/etc/passwd")\`! Always reject blank paths, resolve with explicit symlink policy, and assert \`candidate.resolve().is_relative_to(base_dir.resolve())\` (plus \`os.O_NOFOLLOW\` / \`dir_fd\` descriptor confinement where symlinks are untrusted).
   - Require \`tarfile.extractall(..., filter="data")\` (\`Python 3.12+\`) and per-member path/size quota checks on \`zipfile\` to block Zip-Slip and decompression bombs; enforce \`defusedxml\` (never raw \`xml.etree\`/\`lxml\` with external entities) on untrusted XML.
3. **Ingress Caps, SSRF, Crypto & Secret Redaction**:
   - Enforce request body byte caps, JSON depth/element caps, and rate/auth checks *before* Pydantic/JSON parsing; block \`re\` catastrophic backtracking on user patterns.
   - Use \`secrets\` (never \`random\`) for tokens, \`hmac.compare_digest\` for constant-time secret comparison, explicit \`timeout=\` + redirect disabling + DNS-resolved private-IP blocking on \`httpx\`/\`urllib\`, and \`SecretStr\` / logging filters so secrets never leak in tracebacks or \`repr()\`.
4. **Shift-Left Mechanical Graduation Targets**:
   - Graduate recurring Python defects into \`pyproject.toml\` \`[tool.ruff.lint]\` rules (\`S\` flake8-bandit, \`B\` bugbear, \`ASYNC\`, \`BLE\`, \`TRY\`, \`DTZ\`, \`PERF\`, \`PL\`, \`RUF\`), strict \`ty\` / \`mypy --strict\` / \`pyright\` checks, \`uv audit\`, and \`pytest\` invariant tests.

## 5. Comment & Docstring Hygiene

- **Scanner (\`COMMENT_SCAN_OK\`)**: Use Python's built-in \`tokenize\` module (plus \`ast.get_docstring\`) in a temporary scratch script outside the repo to separate \`COMMENT\` tokens and module/class/function docstrings from string literals.
- **High-Signal Checks**:
  - Flag docstrings (\`Args:\`/\`Returns:\`/\`Raises:\` or Sphinx/NumPy sections) contradicting signatures or runtime behavior, dead commented-out code, AST-restating narration, bare \`# type: ignore\`/\`# ty: ignore\`/\`# noqa\`/\`# ruff: noqa\` lacking rationale wording (presence stays owned by \`code-quality\`), and path leaks.
  - Preserve \`# coding:\`, SPDX headers, and public docstrings; add concise AOC anchors only for non-obvious invariants/boundaries.`

export const PYTHON_AUDIT_PROFILE: LanguageAuditProfile = {
    id: 'python',
    displayName: 'Python (3.12–3.15+)',
    manifests: '`pyproject.toml`, `uv.lock`, `requirements.txt`',
    extensions: ['.py', '.pyi'],
    helpUri: 'memory://help/audit/python',
    shiftLeftTooling: 'Ruff rules (`[tool.ruff.lint]` `S`/`B`/`ASYNC`/`BLE`/`TRY`/`PERF`/`PL`), `ty`/`mypy --strict`, `uv audit`, or `pytest` invariant tests',
    fullMarkdown: FULL_MARKDOWN,
    inlineOverlays: {
        'code-quality': `- **Active Language Overlay — Python** (full checklist: \`memory://help/audit/python\`; load host \`python\` skill if installed):
     - *AST Complexity*: Measure \`COMPLEXITY_OK\` (\`def\`/\`async def\` \`> 80\` lines, nesting \`> 4\`, counting \`elif\` as one) via a scratch \`ast\` script or \`ruff check --select C901,PLR0912,PLR0915\`.
     - *Python Error & Default Traps*: Flag bare \`except:\` / \`except BaseException:\` (swallowing \`CancelledError\`/\`KeyboardInterrupt\`) / unchained \`raise\` without \`from err\`, mutable defaults (\`def f(x=[])\`), and late-binding loop lambdas.
     - *Validation, Types & Resource Traps*: Flag \`bool("false")\` or \`Path("") -> "."\` CLI/Pydantic coercions, \`ConfigDict(extra="forbid")\` omissions, bare \`Any\` / \`# type: ignore\` / \`# noqa\` / \`# ruff: noqa\`, unclosed \`open()\`/\`httpx\`/\`Popen\` outside \`with\`/\`async with\`, and unretained \`asyncio.create_task()\` references (prefer \`asyncio.TaskGroup\`).`,
        comments: `- **Active Language Overlay — Python** (full checklist: \`memory://help/audit/python\`; load host \`python\` skill if installed):
     - *Comment Probe*: Use Python \`tokenize\` + \`ast.get_docstring\` in a parent scratch script (or portable $O(N)$ triple-quote-aware lexer).
     - *Python Comment Traps*: Flag docstring \`Args:\`/\`Returns:\`/\`Raises:\` signature drift, stale comments contradicting code, dead commented-out blocks, bare \`# type: ignore\`/\`# ty: ignore\`/\`# noqa\` rationale omissions (presence stays owned by \`code-quality\`), and path leaks. Preserve encoding cookies, SPDX headers, and public docstrings.`,
        performance: `- **Active Language Overlay — Python** (full checklist: \`memory://help/audit/python\`; load host \`python\` skill if installed):
     - *Async Event-Loop & ORM Hot Paths*: Flag blocking \`requests.*\`, \`time.sleep\`, sync \`open()\`/\`Path.read_text()\`, sync DB drivers, or \`subprocess.run\` inside \`async def\`, and ORM lazy-load N+1 loops (\`selectinload\`/\`select_related\`).
     - *Serialization, Caches & Imports*: Flag \`model_dump()\` + \`json.dumps()\` double-walks (prefer \`model_validate_json\`/\`model_dump_json\`), loop string \`+=\`, unhoisted \`re.compile\`/Pydantic models, unbounded \`@lru_cache(maxsize=None)\` on user keys, and eager heavy CLI imports (use \`lazy import\`). Verify via \`pytest-benchmark\` / \`timeit\` / Tachyon.`,
        security: `- **Active Language Overlay — Python** (full checklist: \`memory://help/audit/python\`; load host \`python\` skill if installed):
     - *Execution & Path Boundaries*: Ban \`eval\`/\`exec\`/\`pickle\`/\`marshal\`/unsafe \`yaml.load\`, \`subprocess(..., shell=True)\`, and f-string SQL. Guard \`Path(base) / untrusted\` root-replacement with blank-path rejection + \`resolve().is_relative_to(base.resolve())\` + \`O_NOFOLLOW\`/\`dir_fd\`.
     - *Archives, Crypto & SSRF*: Require \`tarfile.extractall(filter="data")\`, \`defusedxml\`, pre-Pydantic byte/depth caps, \`secrets\` + \`hmac.compare_digest\`, \`SecretStr\` redaction, and DNS-pinned redirect-disabled \`httpx\` SSRF guards.`,
        'plan-review': `- **Language Profile — Python** (\`memory://help/audit/python\`; load host \`python\` skill if installed):
  - Enforce \`uv\` lockfile parity, strict typing (\`ty\`/\`mypy --strict\`, no \`Any\`), and Pydantic v2 \`ConfigDict(extra="forbid")\` boundaries.
  - Enforce \`Path.is_relative_to\` + \`tarfile(..., filter="data")\` confinement, \`subprocess(..., shell=False)\` argv lists, \`asyncio.TaskGroup\` + non-blocking async I/O, and sequential \`ruff check -> ty/mypy -> pytest\` gates.`,
    },
}
