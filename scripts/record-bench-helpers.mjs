// [INTENT] Pure CLI help, terminal sanitization, and argument validation helpers extracted from
// scripts/record-bench.mjs to keep both modules well below the 500-line ceiling.

export const MAX_NOTE_LENGTH = 200;
export const MAX_FILTER_LENGTH = 256;
export const KNOWN_CLI_FLAGS = new Set(['--note', '--no-commit', '-h', '--help']);

export function printUsage() {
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

export function sanitizeForTerminal(value) {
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

export function validateNote(rawNote) {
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

export function validatePositionals(positionals) {
  for (const pos of positionals) {
    if (pos.length === 0 || pos.length > MAX_FILTER_LENGTH || pos.startsWith('-') || hasControlChars(pos, false)) {
      throw new Error(`Invalid benchmark filter argument: ${JSON.stringify(pos)}`);
    }
  }
}
