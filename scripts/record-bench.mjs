// [INTENT] Run Vitest benchmarks sequentially (--no-file-parallelism), report >=10% throughput shifts,
// append a compact JSONL entry to docs/benchmarks.jsonl, and auto-commit the log by default.
// [SIDE-EFFECT] Spawns Vitest and git subprocesses, creates/removes a private temp dir in os.tmpdir(),
// appends to docs/benchmarks.jsonl, and commits docs/benchmarks.jsonl unless --no-commit is passed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const BENCHMARK_LOG_REL = 'docs/benchmarks.jsonl';
const BENCHMARK_LOG_PATH = path.join(REPO_ROOT, 'docs', 'benchmarks.jsonl');
const DELTA_THRESHOLD_PCT = 10;
const MAX_VITEST_JSON_BYTES = 32 * 1024 * 1024;
const TAIL_READ_BYTES = 256 * 1024;
const MAX_NOTE_LENGTH = 200;
const MAX_FILTER_LENGTH = 256;
const GIT_TIMEOUT_MS = 15_000;
const KNOWN_CLI_FLAGS = new Set(['--note', '--no-commit', '-h', '--help']);
const SANITIZED_GIT_ENV_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM',
  'GIT_EXEC_PATH', 'GIT_EXTERNAL_DIFF', 'GIT_SSH_COMMAND',
];
const NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

function printUsage() {
  console.log(`Usage: node ./scripts/record-bench.mjs [options] [--] [vitest bench filters...]

Run Vitest benchmarks sequentially (--no-file-parallelism), append a compact
JSON summary line to docs/benchmarks.jsonl, and auto-commit the log by default
(via \`git commit --only docs/benchmarks.jsonl\`).

Options:
  --note <str>  Optional single-line note attached to the benchmark entry and commit message
  --no-commit   Skip auto-committing docs/benchmarks.jsonl
  -h, --help    Show this help text and exit

Note: Positional arguments must be plain Vitest file/path filters (leading '-' is rejected).
`);
}

function isControlCode(code, includeC1) {
  if (code <= 0x1f || code === 0x7f) return true;
  return includeC1 && code >= 0x80 && code <= 0x9f;
}

function hasControlChars(value, includeC1) {
  for (let i = 0; i < value.length; i++) {
    if (isControlCode(value.charCodeAt(i), includeC1)) return true;
  }
  return false;
}

function skipAnsiSequence(s, start) {
  const next = s.charCodeAt(start + 1);
  if (next === 0x5b) {
    let i = start + 2;
    while (i < s.length) {
      const c = s.charCodeAt(i);
      if (c >= 0x40 && c <= 0x7e) return i;
      i++;
    }
    return i;
  }
  if (next === 0x5d) {
    let i = start + 2;
    while (i < s.length) {
      const c = s.charCodeAt(i);
      if (c === 0x07) return i;
      if (c === 0x1b && i + 1 < s.length && s.charCodeAt(i + 1) === 0x5c) return i + 1;
      i++;
    }
    return i;
  }
  return -1;
}

function sanitizeForTerminal(value) {
  const s = String(value);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    // Strip ANSI CSI (ESC [ ...) and OSC (ESC ] ... BEL/ST) escape sequences.
    if (code === 0x1b && i + 1 < s.length) {
      const end = skipAnsiSequence(s, i);
      if (end !== -1) {
        i = end;
        continue;
      }
    }
    out += isControlCode(code, true) ? ' ' : s.charAt(i);
  }
  return out;
}

function getSanitizedGitEnv(readOnly) {
  const env = { ...process.env };
  for (const key of SANITIZED_GIT_ENV_KEYS) delete env[key];
  env.GIT_TERMINAL_PROMPT = '0';
  if (readOnly) env.GIT_OPTIONAL_LOCKS = '0';
  return env;
}

function runGit(args, readOnly) {
  return spawnSync('git', args, {
    cwd: REPO_ROOT,
    env: getSanitizedGitEnv(readOnly),
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
}

function formatSpawnFailure(res) {
  if (res.error !== undefined) return sanitizeForTerminal(res.error.message);
  if (res.signal !== null) return `killed by ${res.signal}`;
  const detail = `${typeof res.stderr === 'string' ? res.stderr : ''}\n${typeof res.stdout === 'string' ? res.stdout : ''}`.trim();
  return detail.length > 0 ? sanitizeForTerminal(detail) : `exit status ${String(res.status)}`;
}

function resolveVitestBin() {
  const localFallback = path.join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
  if (fs.existsSync(localFallback)) return localFallback;
  try {
    return createRequire(import.meta.url).resolve('vitest/vitest.mjs');
  } catch (err) {
    throw new Error(`Vitest CLI not found at ${localFallback}. Run 'pnpm install' first.`, { cause: err });
  }
}

// [BOUNDARY] Verifies BENCHMARK_LOG_PATH stays strictly contained inside REPO_ROOT and is never a symlink.
function assertContainedBenchmarkLogPath() {
  const realRoot = fs.realpathSync(REPO_ROOT);
  const logDir = path.dirname(BENCHMARK_LOG_PATH);
  fs.mkdirSync(logDir, { recursive: true });
  const realDir = fs.realpathSync(logDir);
  const relDir = path.relative(realRoot, realDir);
  if (relDir === '..' || relDir.startsWith(`..${path.sep}`) || path.isAbsolute(relDir)) {
    throw new Error(`Refusing to access benchmark log outside repository root: ${BENCHMARK_LOG_PATH}`);
  }
  const stat = fs.lstatSync(BENCHMARK_LOG_PATH, { throwIfNoEntry: false });
  if (stat !== undefined) {
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing to access non-regular or symlinked benchmark log: ${BENCHMARK_LOG_PATH}`);
    }
  }
}

// [SIDE-EFFECT] Spawns read-only git rev-parse with --no-optional-locks; [BOUNDARY] returns 'unknown' if git fails.
function resolveHeadShortSha() {
  const res = runGit(['--no-optional-locks', 'rev-parse', '--short', 'HEAD'], true);
  if (res.error !== undefined) {
    console.warn(`Warning: unable to resolve HEAD SHA (${sanitizeForTerminal(res.error.message)})`);
    return 'unknown';
  }
  const sha = res.status === 0 && typeof res.stdout === 'string' ? res.stdout.trim() : '';
  return sha.length > 0 ? sha : 'unknown';
}

function roundNum(val, decimals) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function collectBenchmarkTasks(out, filepath, groupName, benchmarks, state) {
  for (const bm of benchmarks) {
    if (bm === null || typeof bm !== 'object' || !Array.isArray(bm.tasks)) continue;
    for (const task of bm.tasks) {
      if (task === null || typeof task !== 'object' || typeof task.name !== 'string') continue;
      const hz = roundNum(task.throughput?.mean, 2);
      const meanMs = roundNum(task.latency?.mean, 4);
      const rme = roundNum(task.latency?.rme, 2);
      if (hz === null || meanMs === null) {
        state.skippedTasks++;
        continue;
      }
      const key = `${filepath} :: ${groupName} :: ${task.name}`;
      if (Object.hasOwn(out, key)) {
        console.warn(`Warning: duplicate benchmark key '${sanitizeForTerminal(key)}' overwritten.`);
      } else {
        state.count++;
      }
      out[key] = { hz, meanMs, rme: rme ?? 0 };
    }
  }
}

// [BOUNDARY] Reads and parses bounded Vitest JSON reporter output from tmpJsonPath.
// [INVARIANT] Uses a null-prototype map, preserves basename keys for docs/benchmarks.jsonl delta compatibility,
// coerces missing latency.rme to 0, and warns when tasks are skipped or keys collide.
function extractBenchmarksFromFile(tmpJsonPath) {
  const lstat = fs.lstatSync(tmpJsonPath, { throwIfNoEntry: false });
  if (lstat === undefined) {
    throw new Error(`Vitest exited 0 without writing JSON output to ${tmpJsonPath}.`);
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error(`Refusing to read non-regular Vitest JSON output: ${tmpJsonPath}`);
  }
  let rawJson;
  const fd = fs.openSync(tmpJsonPath, fs.constants.O_RDONLY | NOFOLLOW_FLAG);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing to read non-regular Vitest JSON output: ${tmpJsonPath}`);
    }
    if (stat.size > MAX_VITEST_JSON_BYTES) {
      throw new Error(`Vitest JSON output exceeds ${String(MAX_VITEST_JSON_BYTES)} byte safety cap (${String(stat.size)} bytes).`);
    }
    rawJson = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`Failed to parse Vitest JSON output: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.hasOwn(parsed, 'testResults') || !Array.isArray(parsed.testResults)) {
    throw new Error('Unexpected Vitest JSON structure (missing testResults array).');
  }
  const out = Object.create(null);
  const state = { count: 0, skippedTasks: 0 };
  for (const file of parsed.testResults) {
    if (file === null || typeof file !== 'object') continue;
    // [INVARIANT] Basename keys assume unique *.bench.* basenames and preserve continuity with prior JSONL entries.
    const filepath = typeof file.name === 'string' && file.name.trim().length > 0 ? path.basename(file.name) : 'unknown';
    const assertions = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    for (const ar of assertions) {
      if (ar === null || typeof ar !== 'object') continue;
      const fullName = typeof ar.fullName === 'string' ? ar.fullName.trim() : '';
      const title = typeof ar.title === 'string' ? ar.title.trim() : '';
      const groupName = fullName.length > 0 ? fullName : (title.length > 0 ? title : 'default');
      const benchmarks = Array.isArray(ar.benchmarks) ? ar.benchmarks : [];
      collectBenchmarkTasks(out, filepath, groupName, benchmarks, state);
    }
  }
  if (state.skippedTasks > 0) {
    console.warn(`Warning: skipped ${String(state.skippedTasks)} benchmark task(s) with non-finite throughput/latency.`);
  }
  return { benchmarks: out, count: state.count };
}

// [INTENT] Reads only the bounded tail window of docs/benchmarks.jsonl to extract the last non-empty JSONL line in O(1) memory.
function readLastNonEmptyLine(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW_FLAG);
  } catch (err) {
    if (err !== null && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing to read non-regular benchmark log: ${filePath}`);
    }
    if (stat.size === 0) return null;
    const readLen = Math.min(stat.size, TAIL_READ_BYTES);
    const startOffset = stat.size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, startOffset);
    let end = bytesRead;
    while (end > 0 && (buf[end - 1] === 0x0a || buf[end - 1] === 0x0d)) {
      end--;
    }
    if (end === 0) return null;
    const prevNl = buf.lastIndexOf(0x0a, end - 1);
    if (prevNl === -1 && startOffset > 0) {
      console.warn(`Warning: trailing line in ${BENCHMARK_LOG_REL} exceeds ${String(TAIL_READ_BYTES)} bytes; skipping delta comparison.`);
      return null;
    }
    const lineStart = prevNl === -1 ? 0 : prevNl + 1;
    return buf.subarray(lineStart, end).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// [INTENT] Compares current throughput (hz) against the last recorded JSONL entry before appending;
// [INVARIANT] flags throughput-only shifts >= DELTA_THRESHOLD_PCT (10%) and warns on malformed trailing lines.
function printDeltaSummary(current) {
  let lastLine;
  try {
    lastLine = readLastNonEmptyLine(BENCHMARK_LOG_PATH);
  } catch (err) {
    console.warn(`Warning: could not read previous benchmark entry (${sanitizeForTerminal(err instanceof Error ? err.message : String(err))})`);
    return;
  }
  if (lastLine === null) return;
  let prev;
  try {
    prev = JSON.parse(lastLine);
  } catch (err) {
    console.warn(`Warning: trailing line in ${BENCHMARK_LOG_REL} is malformed JSON (${sanitizeForTerminal(err instanceof Error ? err.message : String(err))}); skipping delta comparison.`);
    return;
  }
  if (prev === null || typeof prev !== 'object' || Array.isArray(prev) || !Object.hasOwn(prev, 'benchmarks')) return;
  const prevBenchmarks = prev.benchmarks;
  if (prevBenchmarks === null || typeof prevBenchmarks !== 'object' || Array.isArray(prevBenchmarks)) return;
  const shifts = [];
  for (const key in current) {
    if (!Object.hasOwn(prevBenchmarks, key)) continue;
    const cur = current[key];
    const oldEntry = prevBenchmarks[key];
    if (oldEntry === null || typeof oldEntry !== 'object' || Array.isArray(oldEntry)) continue;
    if (typeof oldEntry.hz !== 'number' || !Number.isFinite(oldEntry.hz) || oldEntry.hz <= 0) continue;
    const pct = ((cur.hz - oldEntry.hz) / oldEntry.hz) * 100;
    if (Math.abs(pct) >= DELTA_THRESHOLD_PCT) {
      const sign = pct >= 0 ? '+' : '';
      shifts.push(`  ${sanitizeForTerminal(key)}: ${oldEntry.hz} -> ${cur.hz} hz (${sign}${pct.toFixed(1)}%)`);
    }
  }
  if (shifts.length > 0) {
    const prevSha = typeof prev.sha === 'string' && /^[0-9a-f]{4,40}$/i.test(prev.sha) ? prev.sha : 'prev';
    console.log(`\nBenchmarks shifting >= ${String(DELTA_THRESHOLD_PCT)}% vs previous recorded run (${prevSha}):\n${shifts.join('\n')}`);
  }
}

// [SIDE-EFFECT] Appends one JSONL line to docs/benchmarks.jsonl, prepending '\n' if the existing file lacks a trailing newline.
function appendBenchmarkEntry(entry) {
  let needsLeadingNewline = false;
  const fd = fs.openSync(
    BENCHMARK_LOG_PATH,
    fs.constants.O_RDWR | fs.constants.O_CREAT | NOFOLLOW_FLAG,
    0o644,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing to append to non-regular benchmark log: ${BENCHMARK_LOG_PATH}`);
    }
    if (stat.size > 0) {
      const lastByte = Buffer.allocUnsafe(1);
      if (fs.readSync(fd, lastByte, 0, 1, stat.size - 1) === 1 && lastByte[0] !== 0x0a) {
        needsLeadingNewline = true;
      }
    }
    const payload = `${needsLeadingNewline ? '\n' : ''}${JSON.stringify(entry)}\n`;
    fs.writeSync(fd, payload, stat.size, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// [SIDE-EFFECT] Commits docs/benchmarks.jsonl via 'git commit --only' so unrelated staged changes stay untouched.
// [INVARIANT] Tries direct commit first (1 git spawn when already tracked), falls back to stage+commit if untracked,
// unstages docs/benchmarks.jsonl if commit fails after staging, and returns false on failure so main() exits non-zero.
function commitBenchmarkLog(note) {
  const message = `chore(bench): record benchmark${note !== null ? `: ${note}` : ''}`;
  const commitArgs = ['commit', '--only', '-m', message, '--', BENCHMARK_LOG_REL];

  let commitResult = runGit(commitArgs, false);
  if (commitResult.status === 0) {
    console.log(`Committed ${BENCHMARK_LOG_REL} (${sanitizeForTerminal(message)})`);
    return true;
  }

  // Fallback for first-ever untracked docs/benchmarks.jsonl: stage explicitly, then commit --only.
  const combinedErr = `${typeof commitResult.stderr === 'string' ? commitResult.stderr : ''}\n${typeof commitResult.stdout === 'string' ? commitResult.stdout : ''}`;
  if (/did not match any file|not known to git|untracked/i.test(combinedErr)) {
    const addResult = runGit(['add', '--', BENCHMARK_LOG_REL], false);
    if (addResult.status !== 0) {
      console.error(`Error: failed to stage ${BENCHMARK_LOG_REL} (${formatSpawnFailure(addResult)})`);
      return false;
    }
    commitResult = runGit(commitArgs, false);
    if (commitResult.status === 0) {
      console.log(`Committed ${BENCHMARK_LOG_REL} (${sanitizeForTerminal(message)})`);
      return true;
    }
    runGit(['reset', '-q', 'HEAD', '--', BENCHMARK_LOG_REL], false);
  }

  console.error(`Error: failed to commit ${BENCHMARK_LOG_REL} (${formatSpawnFailure(commitResult)})`);
  return false;
}

function validateNote(rawNote) {
  if (rawNote === undefined) return null;
  const trimmed = rawNote.trim();
  if (trimmed.length === 0) {
    throw new Error('Option --note must not be empty or whitespace-only.');
  }
  if (KNOWN_CLI_FLAGS.has(trimmed)) {
    throw new Error(`Option --note appears to have consumed CLI flag '${trimmed}'. Provide a non-flag note value.`);
  }
  if (trimmed.length > MAX_NOTE_LENGTH) {
    throw new Error(`Option --note exceeds maximum length of ${String(MAX_NOTE_LENGTH)} characters.`);
  }
  if (hasControlChars(trimmed, true)) {
    throw new Error('Option --note must be a single line with printable characters only.');
  }
  return trimmed;
}

function validatePositionals(positionals) {
  for (const pos of positionals) {
    if (pos.length === 0 || pos.length > MAX_FILTER_LENGTH || pos.startsWith('-') || hasControlChars(pos, false)) {
      throw new Error(`Invalid benchmark filter argument: ${JSON.stringify(pos)}`);
    }
  }
}

// [SIDE-EFFECT] Spawns Vitest with --no-file-parallelism, writes/cleans private os.tmpdir() JSON,
// appends docs/benchmarks.jsonl, and optionally commits.
function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      note: { type: 'string' },
      'no-commit': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
    strict: true,
  });

  if (values.help === true) {
    printUsage();
    return 0;
  }

  const note = validateNote(values.note);
  validatePositionals(positionals);
  const vitestBin = resolveVitestBin();
  assertContainedBenchmarkLogPath();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vitest-bench-'));
  if (process.platform !== 'win32') {
    fs.chmodSync(tmpDir, 0o700);
  }
  const tmpJsonPath = path.join(tmpDir, 'bench.json');
  try {
    const res = spawnSync(
      process.execPath,
      [vitestBin, 'bench', '--run', '--no-file-parallelism', '--reporter=default', '--reporter=json', `--outputFile.json=${tmpJsonPath}`, ...positionals],
      { cwd: REPO_ROOT, stdio: 'inherit', windowsHide: true },
    );
    if (res.error !== undefined) throw res.error;
    if (res.signal !== null) {
      console.error(`Error: Vitest terminated by signal ${res.signal}`);
      const sigNum = os.constants.signals[res.signal];
      return typeof sigNum === 'number' ? 128 + sigNum : 1;
    }
    if (res.status !== 0) return res.status ?? 1;

    const { benchmarks, count } = extractBenchmarksFromFile(tmpJsonPath);
    if (count === 0) {
      throw new Error('No benchmark entries were found in Vitest JSON output.');
    }

    printDeltaSummary(benchmarks);
    const entry = {
      // Truncate fractional seconds for compact ISO-8601 JSONL entries.
      date: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      sha: resolveHeadShortSha(),
      nodeVersion: process.version,
      platform: process.platform,
      ...(note !== null ? { note } : {}),
      benchmarks,
    };

    appendBenchmarkEntry(entry);
    console.log(`\nRecorded ${String(count)} benchmarks to ${BENCHMARK_LOG_REL}`);
    if (values['no-commit'] !== true) {
      const committed = commitBenchmarkLog(note);
      if (!committed) return 1;
    }
    return 0;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      // Warn rather than throwing so Windows EBUSY/EPERM temp cleanup never masks the primary exit code.
      console.warn(`Warning: failed to remove temporary benchmark directory (${sanitizeForTerminal(cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr))})`);
    }
  }
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(`Error: ${sanitizeForTerminal(err instanceof Error ? err.message : String(err))}`);
  process.exitCode = 1;
}
