// @ts-nocheck
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import type { CliArgs } from './schema.js';
import { hasControlChar } from './security-utils.js';

export type { CliArgs };

export const CLI_OPTIONS = {
    limit: { type: 'string', short: 'n' },
    path: { type: 'string', short: 'p' },
    author: { type: 'string', short: 'a' },
    search: { type: 'string', short: 's' },
    grep: { type: 'string', short: 'g' },
    range: { type: 'string', short: 'r' },
    since: { type: 'string' },
    until: { type: 'string' },
    before: { type: 'string' },
    after: { type: 'string' },
    'first-parent': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
    'include-merges': { type: 'boolean' },
    'include-patch': { type: 'boolean' },
    'diff-context': { type: 'string', short: 'U' },
    'max-body-length': { type: 'string' },
    'max-patch-length': { type: 'string' },
    category: { type: 'string', short: 'c' },
    type: { type: 'string', short: 't' },
    breaking: { type: 'boolean', short: 'b' },
    impact: { type: 'string' },
    confidence: { type: 'string' },
    jsonl: { type: 'boolean' },
    'changelog-only': { type: 'boolean' },
    format: { type: 'string', short: 'f' },
    summary: { type: 'boolean' },
    stats: { type: 'boolean' },
    'files-only': { type: 'boolean' },
    all: { type: 'boolean' },
    'patch-search': { type: 'string', short: 'G' },
    pickaxe: { type: 'string', short: 'S' },
    'diff-filter': { type: 'string' },
    reverse: { type: 'boolean' },
    'no-body': { type: 'boolean' },
    'issue-tracker': { type: 'string' },
    'issue-pattern': { type: 'string' },
    cache: { type: 'boolean' },
    mailmap: { type: 'string' },
    'slack-map': { type: 'string' },
    'package-version': { type: 'boolean' },
    'stream-to-file': { type: 'string' },
    uncommitted: { type: 'boolean' },
    cwd: { type: 'string', multiple: true },
  } as const;

const STRING_CLI_OPTIONS = new Set<string>(
  Object.entries(CLI_OPTIONS)
    .filter(([, def]) => def.type === 'string')
    .map(([key]) => key),
);
const SHORT_STRING_CLI_OPTIONS = new Map<string, string>();
for (const [key, def] of Object.entries(CLI_OPTIONS)) {
  if (def.type === 'string' && 'short' in def) {
    SHORT_STRING_CLI_OPTIONS.set(def.short, key);
  }
}
const NUMERIC_ARG_REGEX = /^-?\d+(?:\.\d+)?$/;

const NON_NEGATIVE_INT_ARG_REGEX = /^\d+$/;

const pc = {
  bold: (str: string) => `\x1b[1m${str}\x1b[22m`,
  red: (str: string) => `\x1b[31m${str}\x1b[39m`,
};

function parseNonNegIntArg(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!NON_NEGATIVE_INT_ARG_REGEX.test(trimmed)) {
    throw new Error(`Invalid integer value for --${flagName}: "${raw}"`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Integer value out of safe range for --${flagName}: "${raw}"`);
  }
  return parsed;
}

function parseSafeStringArg(raw: string | undefined, flagName: string): string | undefined {
  if (raw === undefined) return undefined;
  if (raw.length > 4096 || hasControlChar(raw)) throw new Error(`Invalid or unsafe value for --${flagName}`);
  return raw;
}

function parseNonBlankArg(raw: string | undefined, flagName = 'option'): string | undefined {
  const safe = parseSafeStringArg(raw, flagName);
  if (safe !== undefined && safe.trim().length === 0) throw new Error(`Flag value must not be blank for --${flagName}`);
  return safe;
}

type ParsedCliValues = ReturnType<typeof parseArgs<{ options: typeof CLI_OPTIONS; strict: true }>>['values'];

function assignValidatedStrings(values: ParsedCliValues, out: CliArgs): void {
  const pathVal = parseNonBlankArg(values.path, 'path');
  const rangeVal = parseNonBlankArg(values.range, 'range');
  const formatVal = parseNonBlankArg(values.format, 'format');
  const mailmapVal = parseNonBlankArg(values.mailmap, 'mailmap');
  const slackMapVal = parseNonBlankArg(values['slack-map'], 'slack-map');
  const streamFileVal = parseNonBlankArg(values['stream-to-file'], 'stream-to-file');
  const rawCwds = values.cwd;
  if (rawCwds !== undefined && rawCwds.length > 0) {
    if (rawCwds.length > 64) throw new Error('Exceeded maximum of 64 --cwd values');
    const validatedCwds: string[] = [];
    for (const rawCwd of rawCwds) {
      const parsed = parseNonBlankArg(rawCwd, 'cwd');
      if (parsed !== undefined) validatedCwds.push(parsed);
    }
    if (validatedCwds.length > 0 && validatedCwds[0] !== undefined) {
      out.cwd = validatedCwds[0];
      if (validatedCwds.length > 1) out.cwds = validatedCwds;
    }
  }
  if (pathVal !== undefined) out.path = pathVal;
  if (rangeVal !== undefined) out.range = rangeVal;
  if (formatVal !== undefined) out.format = formatVal;
  if (mailmapVal !== undefined) out.mailmap = mailmapVal;
  if (slackMapVal !== undefined) out['slack-map'] = slackMapVal;
  if (streamFileVal !== undefined) out['stream-to-file'] = streamFileVal;
  const authorVal = parseSafeStringArg(values.author, 'author');
  const searchVal = parseSafeStringArg(values.search, 'search');
  const grepVal = parseSafeStringArg(values.grep, 'grep');
  const sinceVal = parseSafeStringArg(values.since, 'since');
  const untilVal = parseSafeStringArg(values.until, 'until');
  const catVal = parseSafeStringArg(values.category, 'category');
  const typeVal = parseSafeStringArg(values.type, 'type');
  const impactVal = parseSafeStringArg(values.impact, 'impact');
  const confVal = parseSafeStringArg(values.confidence, 'confidence');
  const patchSearchVal = parseSafeStringArg(values['patch-search'], 'patch-search');
  const pickaxeVal = parseSafeStringArg(values.pickaxe, 'pickaxe');
  const diffFilterVal = parseSafeStringArg(values['diff-filter'], 'diff-filter');
  const trackerVal = parseSafeStringArg(values['issue-tracker'], 'issue-tracker');
  const patternVal = parseSafeStringArg(values['issue-pattern'], 'issue-pattern');
  if (authorVal !== undefined) out.author = authorVal;
  if (searchVal !== undefined) out.search = searchVal;
  if (grepVal !== undefined) out.grep = grepVal;
  if (sinceVal !== undefined) out.since = sinceVal;
  if (untilVal !== undefined) out.until = untilVal;
  if (catVal !== undefined) out.category = catVal;
  if (typeVal !== undefined) out.type = typeVal;
  if (impactVal !== undefined) out.impact = impactVal;
  if (confVal !== undefined) out.confidence = confVal;
  if (patchSearchVal !== undefined) out['patch-search'] = patchSearchVal;
  if (pickaxeVal !== undefined) out.pickaxe = pickaxeVal;
  if (diffFilterVal !== undefined) out['diff-filter'] = diffFilterVal;
  if (trackerVal !== undefined) out['issue-tracker'] = trackerVal;
  if (patternVal !== undefined) out['issue-pattern'] = patternVal;
}

function validateCliValues(values: ParsedCliValues): CliArgs {
  const out: CliArgs = {};
  assignValidatedStrings(values, out);
  const limitVal = parseNonNegIntArg(values.limit, 'limit');
  const diffCtxVal = parseNonNegIntArg(values['diff-context'], 'diff-context');
  const maxBodyVal = parseNonNegIntArg(values['max-body-length'], 'max-body-length');
  const maxPatchVal = parseNonNegIntArg(values['max-patch-length'], 'max-patch-length');
  if (limitVal !== undefined) out.limit = limitVal;
  if (diffCtxVal !== undefined) out['diff-context'] = diffCtxVal;
  if (maxBodyVal !== undefined) out['max-body-length'] = maxBodyVal;
  if (maxPatchVal !== undefined) out['max-patch-length'] = maxPatchVal;
  if (values['first-parent'] !== undefined) out['first-parent'] = values['first-parent'];
  if (values.help !== undefined) out.help = values.help;
  if (values['include-merges'] !== undefined) out['include-merges'] = values['include-merges'];
  if (values['include-patch'] !== undefined) out['include-patch'] = values['include-patch'];
  if (values.breaking !== undefined) out.breaking = values.breaking;
  if (values.jsonl !== undefined) out.jsonl = values.jsonl;
  if (values['changelog-only'] !== undefined) out['changelog-only'] = values['changelog-only'];
  if (values.summary !== undefined) out.summary = values.summary;
  if (values.stats !== undefined) out.stats = values.stats;
  if (values['files-only'] !== undefined) out['files-only'] = values['files-only'];
  if (values.all !== undefined) out.all = values.all;
  if (values.reverse !== undefined) out.reverse = values.reverse;
  if (values['no-body'] !== undefined) out['no-body'] = values['no-body'];
  if (values.cache !== undefined) out.cache = values.cache;
  if (values['package-version'] !== undefined) out['package-version'] = values['package-version'];
  if (values.uncommitted !== undefined) out.uncommitted = values.uncommitted;
  if (out.cwds && out.cwds.length > 1 && !out.uncommitted) {
    throw new Error('Multiple --cwd flags are only supported with --uncommitted.');
  }
  if (out['files-only'] && !out.uncommitted) {
    throw new Error('--files-only is only supported with --uncommitted.');
  }
  if (out.search && out.grep) {
    throw new Error('Cannot combine --search and --grep; use one or the other.');
  }
  return out;
}

export function parseArguments(): CliArgs {
  try {
    const rawArgs = process.argv.slice(2);
    const args: string[] = [];
    for (let i = 0; i < rawArgs.length; i++) {
      const curr = rawArgs[i];
      if (curr === undefined) continue;
      if (curr === '--') {
        args.push(...rawArgs.slice(i));
        break;
      }
      const next = rawArgs[i + 1];
      const optName = curr.startsWith('--') && !curr.includes('=') ? curr.slice(2) : '';
      const shortLongName = curr.length === 2 && curr.startsWith('-') ? SHORT_STRING_CLI_OPTIONS.get(curr.slice(1)) : undefined;
      // [BOUNDARY]: Join numeric tokens into --flag=value before parseArgs so negative numbers reach validateCliValues instead of failing as unknown short flags.
      if (next && optName !== '' && STRING_CLI_OPTIONS.has(optName) && NUMERIC_ARG_REGEX.test(next)) {
        args.push(`${curr}=${next}`);
        i++;
      } else if (next && shortLongName !== undefined && NUMERIC_ARG_REGEX.test(next)) {
        args.push(`--${shortLongName}=${next}`);
        i++;
      } else {
        args.push(curr);
      }
    }
    const { values } = parseArgs({ args, options: CLI_OPTIONS, strict: true });

    if (values.before !== undefined) parseSafeStringArg(values.before, 'before');
    if (values.after !== undefined) parseSafeStringArg(values.after, 'after');
    if (values.before && values.until === undefined) values.until = values.before;
    if (values.after && values.since === undefined) values.since = values.after;
    if (typeof values.format === 'string') {
      values.format = values.format.replace(/^["']|["']$/g, '');
    }

    return validateCliValues(values);
  } catch (err: unknown) {
    writeStreamSync(2, `${JSON.stringify({
      error: "InvalidCliArgs",
      message: err instanceof Error ? err.message : String(err),
      instruction: "Fix the CLI arguments and retry. Run with --help for usage."
    })}\n`);
    showHelpAndExit(1);
  }
}

// [INTENT]: Synchronously flush stdout/stderr to OS fd 1|2 before process.exit so Windows pipe readers never observe truncated or empty output under heavy parallel load.
function writeStreamSync(fd: 1 | 2, text: string): void {
  try {
    fs.writeSync(fd, text);
  } catch {
    if (fd === 1) console.log(text.trimEnd());
    else console.error(text.trimEnd());
  }
}

export function showHelpAndExit(exitCode: number = 0): never {
  const fd: 1 | 2 = exitCode === 0 ? 1 : 2;
  writeStreamSync(fd, `\
Usage: ${pc.bold('bun get-git-history-json.ts [options]')}

Extracts, parses, and formats git history into a deterministic JSON shape,
acting as the Single Source of Truth (SSoT) for repository history.

${pc.bold('Agent Directives:')}
  ${pc.red('NEVER use `git log`, `git shortlog`, or `git show`.')}
  This tool is the required mechanism for all history exploration.

${pc.bold('Filtering Options:')}
  -n, --limit <n>          Maximum number of commits to process (unranged without --all: 100 unfiltered JSON; without --reverse/--all: 50000 git cap with TS filters or non-JSON)
  -r, --range <range>      Git commit range (e.g., HEAD~5..HEAD, tags/v1.0.0..tags/v1.1.0)
  --since, --after <date>  Show commits more recent than a specific date (--since wins if both set)
  --until, --before <date> Show commits older than a specific date (--until wins if both set)
  -a, --author <name>      Filter commits by author name/email
  -p, --path <path>        Filter commits modifying a specific path/file

${pc.bold('Semantic Filtering Options:')}
  -c, --category <cat>     Filter by conventional commit category (e.g., feat, fix)
  -t, --type <type>        Filter by explicit conventional type
  -b, --breaking           Filter to only include breaking changes
  --impact <impact>        Filter by impact score (bare "0.8" = exact ==; supports >=, >, <=, <, =, ==, high/medium/low)
  --confidence <conf>      Filter by confidence score (bare "0.8" = exact ==; supports >=, >, <=, <, =, ==, high/medium/low)
  --changelog-only         Only include commits suitable for a changelog

${pc.bold('Search Options:')}
  -s, --search <query>     Case-insensitive fixed-string search within commit messages (mutually exclusive with --grep)
  -g, --grep <query>       Case-insensitive regex search within commit messages (falls back to --fixed-strings on invalid/unsupported ERE; mutually exclusive with --search)
  -G, --patch-search <q>   Search within the actual patch diffs (git log -G)
  -S, --pickaxe <query>    Search for diffs changing occurrences of string (git log -S)

${pc.bold('Content & Formatting Options:')}
  --uncommitted            Output the current uncommitted working tree state instead of history
  -f, --format <fmt>       Output format: json (default), json-array, markdown, slack, or custom script path
  --summary                Output summary metadata only (omits bodies, files, patches)
  --stats                  Output summary metadata plus file stats (omits bodies, patches)
  --files-only             With --uncommitted, list changed/untracked file paths without numstat or untracked line counts
  --no-body                Output minimal commit headers only (omits bodies, patches, files/stats, size, metadata, trailers, references, coAuthors, reviewers, truncation flags)
  --include-patch          Include full patch diff strings in output
  --jsonl                  Output as JSON Lines format
  -U, --diff-context <n>   Lines of context for diffs (default: 1 for history, 3 for uncommitted; implies patch unless --summary/--no-body/--stats/--files-only)
  --max-body-length <n>    Truncate commit bodies over this length (default: 10000)
  --max-patch-length <n>   Truncate patches over this length (default: 20000)

${pc.bold('Git Behavior Options:')}
  --first-parent           Follow only the first parent commit upon seeing a merge
  --include-merges         Include merge commits in the history
  --all                    Include all commits (removes the default implicit limit of 100)
  --reverse                Output commits in chronological (oldest-first) order
  --diff-filter <filter>   Filter by diff type (e.g., 'A' for Added, 'M' for Modified)

${pc.bold('Integration Options:')}
  --issue-tracker <url>    URL prefix to attach to detected issue numbers
  --issue-pattern <regex>  Regex to identify issue patterns
  --mailmap <file>         Use a specific mailmap file for author normalization
  --slack-map <file>       Path to JSON map translating authors to Slack IDs
  --package-version        Include the package.json version in the output metadata
  --cwd <path>             Target repository working directory (repeatable with --uncommitted for concurrent multi-repo checks, max 64)
  --stream-to-file <file>  Stream JSON output directly to a file instead of stdout
  --cache                  Enable local SQLite caching of processed commits
  -h, --help               Show this help message

${pc.bold('Usage Examples:')}

  1. Get the latest commit summary as JSON:
     bun get-git-history-json.ts -n 1 --summary

  2. Get all breaking changes authored by Alice in the last 30 days:
     bun get-git-history-json.ts --author "Alice" --breaking --since "30 days ago"

  3. Generate a Markdown changelog for a specific range:
     bun get-git-history-json.ts -r "v1.0.0..v1.1.0" -f markdown

  4. Search the diff contents for a specific token:
     bun get-git-history-json.ts -G "TODO: refactor" --include-patch\n`);
  process.exit(exitCode);
}
