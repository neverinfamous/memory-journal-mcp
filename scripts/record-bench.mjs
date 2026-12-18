import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const VITEST_BIN = path.join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const BENCHMARK_LOG_PATH = path.join(REPO_ROOT, 'docs', 'benchmarks.jsonl');

function printUsage() {
  console.log(`Usage: node ./scripts/record-bench.mjs [options] [--] [vitest bench filters...]

Run Vitest benchmarks sequentially (--no-file-parallelism) and append a
compact JSON summary line to docs/benchmarks.jsonl.

Options:
  --note <str>  Optional note attached to the recorded benchmark entry
  --no-commit   Skip auto-committing docs/benchmarks.jsonl
  -h, --help    Show this help text and exit
`);
}

function resolveHeadShortSha() {
  const res = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  return res.status === 0 && res.stdout.trim().length > 0 ? res.stdout.trim() : 'unknown';
}

function roundNum(val, decimals) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function extractBenchmarks(rawJson) {
  const parsed = JSON.parse(rawJson);
  if (parsed === null || typeof parsed !== 'object' || !('testResults' in parsed) || !Array.isArray(parsed.testResults)) {
    throw new Error('Unexpected Vitest JSON structure (missing testResults array).');
  }
  const out = Object.create(null);
  for (const file of parsed.testResults) {
    if (file === null || typeof file !== 'object') continue;
    const filepath = typeof file.name === 'string' ? path.basename(file.name) : 'unknown';
    const assertions = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    for (const ar of assertions) {
      if (ar === null || typeof ar !== 'object') continue;
      const groupName = typeof ar.fullName === 'string' && ar.fullName.length > 0
        ? ar.fullName
        : (typeof ar.title === 'string' ? ar.title : 'default');
      const benchmarks = Array.isArray(ar.benchmarks) ? ar.benchmarks : [];
      for (const bm of benchmarks) {
        if (bm === null || typeof bm !== 'object' || !Array.isArray(bm.tasks)) continue;
        for (const task of bm.tasks) {
          if (task === null || typeof task !== 'object' || typeof task.name !== 'string') continue;
          const hz = roundNum(task.throughput?.mean, 2);
          const meanMs = roundNum(task.latency?.mean, 4);
          const rme = roundNum(task.latency?.rme, 2);
          if (hz === null || meanMs === null) continue;
          out[`${filepath} :: ${groupName} :: ${task.name}`] = { hz, meanMs, rme: rme ?? 0 };
        }
      }
    }
  }
  return out;
}

function printDeltaSummary(current) {
  if (!fs.existsSync(BENCHMARK_LOG_PATH)) return;
  const lines = fs.readFileSync(BENCHMARK_LOG_PATH, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  const lastLine = lines[lines.length - 1];
  if (lastLine === undefined) return;
  let prev;
  try {
    prev = JSON.parse(lastLine);
  } catch {
    return;
  }
  if (prev === null || typeof prev !== 'object' || !('benchmarks' in prev) || prev.benchmarks === null || typeof prev.benchmarks !== 'object') {
    return;
  }
  const prevBenchmarks = prev.benchmarks;
  const shifts = [];
  for (const [key, cur] of Object.entries(current)) {
    if (!Object.hasOwn(prevBenchmarks, key)) continue;
    const oldEntry = prevBenchmarks[key];
    if (oldEntry === null || typeof oldEntry !== 'object' || typeof oldEntry.hz !== 'number' || oldEntry.hz <= 0) continue;
    const pct = ((cur.hz - oldEntry.hz) / oldEntry.hz) * 100;
    if (Math.abs(pct) >= 10) {
      const sign = pct >= 0 ? '+' : '';
      shifts.push(`  ${key}: ${oldEntry.hz} -> ${cur.hz} hz (${sign}${pct.toFixed(1)}%)`);
    }
  }
  if (shifts.length > 0) {
    console.log(`\nBenchmarks shifting >= 10% vs previous recorded run (${typeof prev.sha === 'string' ? prev.sha : 'prev'}):`);
    for (const s of shifts) console.log(s);
  }
}

function commitBenchmarkLog(note) {
  const addResult = spawnSync('git', ['add', '--', 'docs/benchmarks.jsonl'], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
  });
  if (addResult.status !== 0) {
    const detail = (addResult.stderr || addResult.stdout || '').trim();
    console.warn(`Warning: failed to stage docs/benchmarks.jsonl (${detail})`);
    return;
  }

  const suffix = note && note.trim().length > 0 ? `: ${note.trim()}` : '';
  const message = `chore(bench): record benchmark${suffix}`;
  const commitResult = spawnSync('git', ['commit', '--only', 'docs/benchmarks.jsonl', '-m', message], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
  });
  if (commitResult.status !== 0) {
    const detail = (commitResult.stderr || commitResult.stdout || '').trim();
    console.warn(`Warning: failed to commit docs/benchmarks.jsonl (${detail})`);
    return;
  }
  console.log(`Committed docs/benchmarks.jsonl (${message})`);
}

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

  if (!fs.existsSync(VITEST_BIN)) {
    throw new Error(`Vitest CLI not found at ${VITEST_BIN}. Run 'pnpm install' first.`);
  }

  const tmpJsonPath = path.join(os.tmpdir(), `vitest-bench-${randomUUID()}.json`);
  try {
    const res = spawnSync(
      process.execPath,
      [VITEST_BIN, 'bench', '--run', '--no-file-parallelism', '--reporter=default', '--reporter=json', `--outputFile.json=${tmpJsonPath}`, ...positionals],
      { cwd: REPO_ROOT, stdio: 'inherit', windowsHide: true },
    );
    if (res.error !== undefined) throw res.error;
    if (res.status !== 0) return res.status ?? 1;

    const rawJson = fs.readFileSync(tmpJsonPath, 'utf8');
    const benchmarks = extractBenchmarks(rawJson);
    const count = Object.keys(benchmarks).length;
    if (count === 0) {
      throw new Error('No benchmark entries were found in Vitest JSON output.');
    }

    printDeltaSummary(benchmarks);
    const entry = {
      date: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      sha: resolveHeadShortSha(),
      nodeVersion: process.version,
      platform: process.platform,
      ...(typeof values.note === 'string' && values.note.trim().length > 0 ? { note: values.note.trim() } : {}),
      benchmarks,
    };

    fs.mkdirSync(path.dirname(BENCHMARK_LOG_PATH), { recursive: true });
    fs.appendFileSync(BENCHMARK_LOG_PATH, `${JSON.stringify(entry)}\n`, 'utf8');
    console.log(`\nRecorded ${count} benchmarks to docs/benchmarks.jsonl`);
    if (values['no-commit'] !== true) {
      commitBenchmarkLog(values.note);
    }
    return 0;
  } finally {
    try { fs.rmSync(tmpJsonPath, { force: true }); } catch { /* ignore */ }
  }
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
