// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  CANONICAL_POSITIVE_INT_RE,
  fatalError,
  getErrorMessage,
  normalizeLineEndings,
} from './commit-cli-help.js';
import {
  assertSafeCliPath,
  hasDisallowedControlChars,
  isGlobTarget,
  readBoundedAddFile,
  redactSensitiveText,
  tryRealpath,
} from './commit-security.js';

export const CANONICAL_RELATION_TYPES = [
  'evolves_from', 'references', 'implements', 'clarifies',
  'response_to', 'blocked_by', 'resolved', 'caused',
] as const;

export const RELATION_TYPE_ALIASES: Readonly<Record<string, (typeof CANONICAL_RELATION_TYPES)[number]>> = {
  resolves: 'resolved',
  depends_on: 'blocked_by',
  relates_to: 'references',
  related_to: 'references',
  builds_on: 'evolves_from',
};

export const CONVENTIONAL_COMMIT_REGEX = /^([a-zA-Z0-9_-]+)(?:\(([^)]+)\))?(!)?:\s+(\S.*)$/;

// [AGENT-HINT]: Keep flags in sync with cliSchema (commit-cli-schema.ts) and formatHelpText (commit-cli-help.ts); STRING_CLI_FLAGS is derived from this map for leading-dash value rewriting.
export const CLI_OPTIONS = {
  msg: { type: 'string', short: 'm' },
  message: { type: 'string' },
  history: { type: 'string' },
  'history-file': { type: 'string' },
  'no-history': { type: 'boolean' },
  help: { type: 'boolean' },
  impact: { type: 'string' },
  trust: { type: 'string' },
  confidence: { type: 'string' },
  validation: { type: 'string' },
  significance: { type: 'string' },
  category: { type: 'string' },
  cwd: { type: 'string' },
  add: { type: 'string', multiple: true },
  'add-file': { type: 'string' },
  journal: { type: 'boolean' },
  'journal-project': { type: 'string' },
  'session-id': { type: 'string' },
  tags: { type: 'string', multiple: true },
  tag: { type: 'string', multiple: true },
  relate: { type: 'string', multiple: true },
  'no-auto-link': { type: 'boolean' },
  'dry-run-links': { type: 'boolean' },
  amend: { type: 'boolean' },
  rescore: { type: 'string' },
  'strict-impact': { type: 'boolean' },
} as const;

const STRING_CLI_FLAGS: ReadonlySet<string> = new Set(
  Object.entries(CLI_OPTIONS)
    .filter(([, opt]) => opt.type === 'string')
    .map(([key]) => key)
);

const VALID_COMMIT_TYPES: ReadonlySet<string> = new Set([
  'feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert',
]);

const KEYWORD_RULES: ReadonlyArray<{ type: string; re: RegExp }> = [
  { type: 'fix', re: /^fix(?:\s+|$)/i },
  { type: 'fix', re: /^resolve(?:\s+|$)/i },
  { type: 'fix', re: /^patch(?:\s+|$)/i },
  { type: 'feat', re: /^add(?:\s+|$)/i },
  { type: 'feat', re: /^implement(?:\s+|$)/i },
  { type: 'feat', re: /^introduce(?:\s+|$)/i },
  { type: 'docs', re: /^doc(?:\s+|$)/i },
  { type: 'docs', re: /^readme(?:\s+|$)/i },
  { type: 'test', re: /^test(?:\s+|$)/i },
  { type: 'test', re: /^spec(?:\s+|$)/i },
  { type: 'refactor', re: /^refactor(?:\s+|$)/i },
  { type: 'refactor', re: /^restructure(?:\s+|$)/i },
];

const SPACE_CONVENTIONAL_RE = /^([A-Za-z0-9_-]+)(?:\s*\(\s*([^)\s][^)]*?)\s*\))?\s*(!)?[\s:]+(.+)$/;
const EMPTY_CONVENTIONAL_SUBJECT_RE = /^[a-zA-Z0-9_-]+(?:\([^)]*\))?!?:$/;
export const SINGLE_LINE_BREAK_RE = /[\r\n]/;
const TAG_DELIMITER_RE = /[, \t]+/;
const TAG_OUTER_QUOTES_RE = /^['"]|['"]$/g;
const BULLET_PREFIX_RE = /^-\s/;

export const MAX_MSG_BYTES = 32_768;
export const MAX_HISTORY_BYTES = 65_536;
export const MAX_ADD_FILE_BYTES = 262_144;
export const MAX_ADD_FILE_PATHS = 2000;
export const MAX_ADD_PATH_LENGTH = 4096;
export const MAX_ARRAY_ITEMS = 500;

export function parseAddFilePaths(content: string): string[] {
  const normalized = normalizeLineEndings(content.replace(/^\uFEFF/, ''));
  if (hasDisallowedControlChars(normalized)) {
    fatalError('Add file contains disallowed control characters or NUL bytes.');
  }
  const paths: string[] = [];
  for (const rawLine of normalized.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    if (line.length > MAX_ADD_PATH_LENGTH) {
      fatalError(`Path in --add-file exceeds maximum length of ${String(MAX_ADD_PATH_LENGTH)} characters.`);
    }
    if (paths.length >= MAX_ADD_FILE_PATHS) {
      fatalError(`Too many paths in --add-file (max ${String(MAX_ADD_FILE_PATHS)}).`);
    }
    paths.push(line);
  }
  if (paths.length === 0) {
    fatalError('File list for --add-file cannot be empty.');
  }
  return paths;
}

// [BOUNDARY]: Resolves --add-file (cwd then process.cwd fallback) with bounded reads and rejects globs plus lexical or symlink/directory realpath targets pointing to cwd/repoRoot (case-folded on win32) to prevent bulk lists from widening into repo-root staging.
export function resolveAddFilePaths(addFile: string, cwd: string, repoRoot?: string): string[] {
  assertSafeCliPath(addFile, '--add-file');
  const candidateCwd = path.resolve(cwd, addFile);
  const candidateStat = fs.lstatSync(candidateCwd, { throwIfNoEntry: false });
  const fallback = path.resolve(addFile);
  const fallbackStat = candidateStat === undefined && fallback !== candidateCwd
    ? fs.lstatSync(fallback, { throwIfNoEntry: false })
    : undefined;
  const resolvedStat = candidateStat ?? fallbackStat;
  if (resolvedStat === undefined) {
    fatalError(`Add file not found: ${addFile}`);
  }
  const targetPath = candidateStat !== undefined ? candidateCwd : fallback;
  let raw: string;
  try {
    raw = readBoundedAddFile(targetPath, MAX_ADD_FILE_BYTES, resolvedStat);
  } catch (e) {
    fatalError(`Error reading add file: ${getErrorMessage(e)}`);
  }
  const paths = parseAddFilePaths(raw);
  const fold = (s: string): string => (process.platform === 'win32' ? s.toLowerCase() : s);
  const resolvedCwd = path.resolve(cwd);
  const foldedCwd = fold(resolvedCwd);
  const realCwd = tryRealpath(resolvedCwd);
  const foldedRealCwd = realCwd !== null ? fold(realCwd) : null;
  const resolvedRoot = repoRoot !== undefined ? path.resolve(repoRoot) : null;
  const foldedRoot = resolvedRoot !== null ? fold(resolvedRoot) : null;
  const realRoot = resolvedRoot !== null ? tryRealpath(resolvedRoot) : null;
  const foldedRealRoot = realRoot !== null ? fold(realRoot) : null;
  for (const p of paths) {
    assertSafeCliPath(p, '--add-file');
    const resolvedTarget = path.resolve(cwd, p);
    const absTarget = fold(resolvedTarget);
    const relCwd = path.relative(foldedCwd, absTarget);
    const relRoot = foldedRoot !== null ? path.relative(foldedRoot, absTarget) : null;
    if (relCwd === '' || relCwd === '.' || relRoot === '' || relRoot === '.' || isGlobTarget(p)) {
      fatalError(`Refusing wildcard or root target '${p}' in --add-file. List explicit file paths only.`);
    }
    const targetStat = fs.lstatSync(resolvedTarget, { throwIfNoEntry: false });
    if (targetStat !== undefined && (targetStat.isSymbolicLink() || targetStat.isDirectory())) {
      const realTarget = tryRealpath(resolvedTarget);
      const foldedRealTarget = realTarget !== null ? fold(realTarget) : null;
      if (
        foldedRealTarget !== null &&
        ((foldedRealCwd !== null && foldedRealTarget === foldedRealCwd) ||
          (foldedRealRoot !== null && foldedRealTarget === foldedRealRoot))
      ) {
        fatalError(`Refusing wildcard or root target '${p}' in --add-file. List explicit file paths only.`);
      }
    }
  }
  return paths;
}

function matchKeywordPrefix(firstLine: string): string {
  for (const rule of KEYWORD_RULES) {
    if (rule.re.test(firstLine)) {
      const replaced = firstLine.replace(rule.re, '');
      const stripped = replaced.length > 0 ? replaced.charAt(0).toLowerCase() + replaced.slice(1) : firstLine;
      return `${rule.type}: ${stripped}`;
    }
  }
  return `chore: ${firstLine}`;
}

// [INVARIANT]: Return oversized, control-char, >512-char subject, or empty-subject messages unhealed so downstream Zod refinements emit exact validation errors instead of masking them with 'chore:'.
export function normalizeCommitMsg(val: unknown): unknown {
  if (typeof val !== 'string') return val;
  if (val.length > MAX_MSG_BYTES || hasDisallowedControlChars(val)) return val;
  const normalized = normalizeLineEndings(val);
  const trimmed = normalized.trim();
  const nlIdx = trimmed.indexOf('\n');
  let firstLine = (nlIdx === -1 ? trimmed : trimmed.slice(0, nlIdx)).trim();
  if (firstLine.length === 0) return '';
  if (firstLine.length > 512) return normalized;
  if (EMPTY_CONVENTIONAL_SUBJECT_RE.test(firstLine)) return trimmed;
  let corrected = false;

  const strictMatch = firstLine.match(CONVENTIONAL_COMMIT_REGEX);
  if (strictMatch) {
    const [, rawType, scope, bang, subject] = strictMatch;
    const type = rawType ?? '';
    if (type !== type.toLowerCase()) {
      firstLine = `${type.toLowerCase()}${scope ? `(${scope})` : ''}${bang ?? ''}: ${subject ?? ''}`;
      corrected = true;
    }
  } else {
    const spaceMatch = firstLine.match(SPACE_CONVENTIONAL_RE);
    const spaceCandidate = spaceMatch?.[1]?.toLowerCase();
    if (spaceMatch && spaceCandidate !== undefined && VALID_COMMIT_TYPES.has(spaceCandidate)) {
      const [, rawType, scope, bang, subject] = spaceMatch;
      const type = rawType ?? '';
      firstLine = `${type.toLowerCase()}${scope ? `(${scope})` : ''}${bang ?? ''}: ${subject ?? ''}`;
      corrected = true;
    } else {
      firstLine = matchKeywordPrefix(firstLine);
      corrected = true;
    }
  }

  if (corrected) {
    console.warn(`⚠️ AUTONOMOUS HEALING: Auto-corrected commit message to conventional format: "${redactSensitiveText(firstLine)}"`);
    return nlIdx === -1 ? firstLine : `${firstLine}${trimmed.slice(nlIdx)}`;
  }
  return trimmed;
}

function buildRelateOverflowSentinel(): Array<{ targetId: number; relationType: 'references' }> {
  // [INVARIANT]: Return a synthetic MAX_ARRAY_ITEMS + 1 sentinel array so downstream Zod .max(MAX_ARRAY_ITEMS) emits a single overflow error instead of per-item type errors or silent truncation.
  return Array.from({ length: MAX_ARRAY_ITEMS + 1 }, () => ({ targetId: 1, relationType: 'references' }));
}

export function normalizeRelateSpecs(val: unknown): unknown {
  if (val === undefined) return undefined;
  const rawItems = Array.isArray(val) ? val : [val];
  if (rawItems.length > MAX_ARRAY_ITEMS) return buildRelateOverflowSentinel();
  const specs: unknown[] = [];
  let totalChars = 0;
  for (const item of rawItems) {
    if (typeof item !== 'string') {
      if (specs.length >= MAX_ARRAY_ITEMS) return [...specs, item];
      specs.push(item);
      continue;
    }
    totalChars += item.length;
    if (totalChars > MAX_HISTORY_BYTES) {
      return buildRelateOverflowSentinel();
    }
    for (const token of item.split(',')) {
      const clean = token.trim();
      if (clean.length === 0) continue;
      if (specs.length >= MAX_ARRAY_ITEMS) {
        specs.push({ targetId: 1, relationType: 'references' });
        return specs;
      }
      const colonIdx = clean.indexOf(':');
      const idStr = colonIdx === -1 ? clean : clean.slice(0, colonIdx).trim();
      const rawRel = (colonIdx === -1 ? 'references' : clean.slice(colonIdx + 1).trim()).toLowerCase();
      const aliased = Object.hasOwn(RELATION_TYPE_ALIASES, rawRel) ? RELATION_TYPE_ALIASES[rawRel] : undefined;
      if (aliased !== undefined) {
        console.warn(`⚠️ AUTONOMOUS HEALING: Normalized --relate type '${rawRel}' to '${aliased}'.`);
      }
      const relationType = aliased ?? rawRel;
      const parsedId = CANONICAL_POSITIVE_INT_RE.test(idStr) ? Number(idStr) : Number.NaN;
      const targetId = Number.isSafeInteger(parsedId) && String(parsedId) === idStr ? parsedId : idStr;
      specs.push({ targetId, relationType });
    }
  }
  return specs;
}

export function normalizeTagsInput(val: unknown): unknown {
  if (val === undefined) return undefined;
  const rawItems: readonly unknown[] = Array.isArray(val) ? val : [val];
  if (rawItems.length > MAX_ARRAY_ITEMS) return rawItems;
  const normalized: unknown[] = [];
  let totalChars = 0;
  for (const item of rawItems) {
    if (typeof item !== 'string') {
      normalized.push(item);
      if (normalized.length > MAX_ARRAY_ITEMS) return normalized;
      continue;
    }
    totalChars += item.length;
    if (totalChars > MAX_HISTORY_BYTES) {
      // [INVARIANT]: Return a synthetic MAX_ARRAY_ITEMS + 1 sentinel array on byte-budget overflow so downstream Zod .max(MAX_ARRAY_ITEMS) rejects instead of silently truncating.
      return Array.from({ length: MAX_ARRAY_ITEMS + 1 }, () => 'x');
    }
    const trimmed = item.trim();
    const inner = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
    for (const token of inner.split(TAG_DELIMITER_RE)) {
      const clean = token.trim().replace(TAG_OUTER_QUOTES_RE, '').trim();
      if (clean.length > 0) {
        normalized.push(clean);
        if (normalized.length > MAX_ARRAY_ITEMS) return normalized;
      }
    }
  }
  return normalized;
}

// [SIDE-EFFECT]: Rewrites negative numeric values for string flags and `- ` bullet values for `--history`/`--msg`/`--message`/`-m` to `--flag=val` (`-m` to `--msg=`) in-place so `node:util` `parseArgs` does not reject leading-`-` values as short flags, and strips bare `--history`.
// [INVARIANT]: Stops scanning at '--' to preserve POSIX end-of-options semantics.
export function normalizeNegativeAndBulletArgs(rawArgs: string[]): void {
  let rewritten: string[] | undefined;
  const ensureRewritten = (upTo: number): string[] => {
    if (rewritten === undefined) {
      rewritten = rawArgs.slice(0, upTo);
    }
    return rewritten;
  };
  for (let i = 0; i < rawArgs.length; i++) {
    const currentArg = rawArgs[i];
    if (currentArg === undefined) continue;
    if (currentArg === '--') {
      if (rewritten !== undefined) {
        rewritten.push(...rawArgs.slice(i));
      }
      break;
    }
    const nextArg = rawArgs[i + 1];
    if (currentArg === '--history') {
      const nextFlagName = nextArg !== undefined && nextArg.startsWith('--') ? (nextArg.slice(2).split('=')[0] ?? '') : '';
      const isNextKnownFlag = nextArg === '--' || nextArg === '-m' || (nextFlagName.length > 0 && Object.hasOwn(CLI_OPTIONS, nextFlagName));
      if (nextArg === undefined || isNextKnownFlag) {
        console.warn("⚠️ AUTONOMOUS HEALING: Bare '--history' passed without text; ignoring bare flag (pass '--history \"summary\"' or '--no-history').");
        ensureRewritten(i);
        continue;
      }
    }
    if (nextArg === undefined) {
      if (rewritten !== undefined) rewritten.push(currentArg);
      continue;
    }
    if (currentArg === '-m') {
      const isNegativeNumericValue = nextArg.startsWith('-') && !Number.isNaN(Number(nextArg));
      if (BULLET_PREFIX_RE.test(nextArg) || isNegativeNumericValue) {
        ensureRewritten(i).push(`--msg=${nextArg}`);
      } else if (rewritten !== undefined) {
        rewritten.push(currentArg, nextArg);
      }
      i++;
      continue;
    }
    if (!currentArg.startsWith('--') || currentArg.includes('=') || !STRING_CLI_FLAGS.has(currentArg.slice(2))) {
      if (rewritten !== undefined) rewritten.push(currentArg);
      continue;
    }
    const isNegativeNumericValue = nextArg.startsWith('-') && !Number.isNaN(Number(nextArg));
    const isMarkdownBulletHistoryOrMsg =
      (currentArg === '--history' || currentArg === '--msg' || currentArg === '--message') &&
      BULLET_PREFIX_RE.test(nextArg);
    if (isNegativeNumericValue || isMarkdownBulletHistoryOrMsg) {
      ensureRewritten(i).push(`${currentArg}=${nextArg}`);
    } else if (rewritten !== undefined) {
      rewritten.push(currentArg, nextArg);
    }
    i++;
  }
  if (rewritten !== undefined) {
    rawArgs.length = 0;
    rawArgs.push(...rewritten);
  }
}

export type ParsedRawCli = ReturnType<
  typeof parseArgs<{ options: typeof CLI_OPTIONS; allowPositionals: true }>
>;

export function parseRawCli(rawArgs: string[]): ParsedRawCli {
  try {
    return parseArgs({ args: rawArgs, options: CLI_OPTIONS, allowPositionals: true });
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      return fatalError(`Unknown CLI argument. ${getErrorMessage(error)}`);
    }
    return fatalError(`Error parsing CLI arguments: ${getErrorMessage(error)}`);
  }
}

// [INVARIANT]: Alias and positional precedence — --msg overrides --message, --confidence overrides --trust, --tag merges into --tags, and any message flag routes all positionals to --add instead of treating positionals[0] as msg.
export function mergeAliasFlagsAndPositionals(
  values: ParsedRawCli['values'],
  positionals: string[]
): ParsedRawCli['values'] {
  const hasMsg = values.msg !== undefined && values.msg.length > 0;
  const hasAliasMessage = values.message !== undefined && values.message.length > 0;
  const hasAnyMessageFlag = values.msg !== undefined || values.message !== undefined;
  const { message, tag, trust, ...rest } = values;
  const mergedValues: ParsedRawCli['values'] = { ...rest };

  if (hasMsg && hasAliasMessage) {
    console.warn("⚠️ AUTONOMOUS HEALING: Multiple commit messages provided via --msg and --message aliases. Using --msg.");
  }
  if (message !== undefined && ((!hasMsg && message.length > 0) || mergedValues.msg === undefined)) {
    mergedValues.msg = message;
  }
  if (tag !== undefined) {
    mergedValues.tags = [...(mergedValues.tags ?? []), ...tag];
  }
  if (trust !== undefined) {
    if (mergedValues.confidence === undefined) {
      console.warn("⚠️ AUTONOMOUS HEALING: Deprecated --trust flag used. Mapping to --confidence.");
      mergedValues.confidence = trust;
    } else {
      console.warn("⚠️ AUTONOMOUS HEALING: Deprecated --trust flag ignored because --confidence was also provided. Using --confidence.");
    }
  }
  if (positionals.length > 0) {
    if (hasAnyMessageFlag) {
      console.warn("⚠️ AUTONOMOUS HEALING: Extra positional arguments detected alongside --msg. Assuming these are space-separated files for --add.");
      mergedValues.add = [...(mergedValues.add ?? []), ...positionals];
    } else {
      const pos0 = positionals[0];
      if (pos0 !== undefined) mergedValues.msg = pos0;
      if (positionals.length > 1) {
        console.warn("⚠️ AUTONOMOUS HEALING: Multiple positional arguments detected. Assuming the first is the commit message and the rest are space-separated files for --add.");
        mergedValues.add = [...(mergedValues.add ?? []), ...positionals.slice(1)];
      }
    }
  }
  return mergedValues;
}
