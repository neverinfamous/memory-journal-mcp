// @ts-nocheck
import { type z } from 'zod';
import { VALID_CATEGORIES } from './commit-journal.js';
import { redactSensitiveText } from './commit-security.js';

export const VALIDATION_STATES = ['passed', 'none', 'failed'] as const;
export const CANONICAL_SIGNIFICANCE_TYPES = [
  'milestone',
  'breakthrough',
  'decision',
  'architecture',
  'lesson_learned',
  'blocker_resolved',
  'release',
  'security',
] as const;
const CANONICAL_SIGNIFICANCE_MAP: ReadonlyMap<string, (typeof CANONICAL_SIGNIFICANCE_TYPES)[number]> = new Map(
  CANONICAL_SIGNIFICANCE_TYPES.map((t) => [t, t])
);
const CR_OR_CRLF_RE = /\r\n?/g;
const SIGNIFICANCE_ALIAS_MAP: Readonly<Record<string, (typeof CANONICAL_SIGNIFICANCE_TYPES)[number]>> = {
  important: 'milestone',
  major: 'breakthrough',
  critical: 'security',
  learning: 'lesson_learned',
  key_decision: 'decision',
  resolved: 'blocker_resolved',
  architectural: 'architecture',
};
export const CANONICAL_POSITIVE_INT_RE = /^[1-9]\d*$/;
const CANONICAL_DECIMAL_RE = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;

function stripAnsiAndControlChars(raw: string, maxLen?: number): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b && raw.charCodeAt(i + 1) === 0x5b) {
      i += 2;
      while (i < raw.length) {
        const c = raw.charCodeAt(i);
        if (c >= 0x40 && c <= 0x7e) break;
        if (c < 0x20 || c > 0x3f) {
          i--;
          break;
        }
        i++;
      }
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      continue;
    }
    out += raw[i] ?? '';
    // [INVARIANT]: Stop at maxLen + 1 ('>', not '>=') so sanitizeEchoedCliValue and sanitizeCliDiagnosticLine detect truncation via stripped.length > maxLen and append '...'.
    if (maxLen !== undefined && out.length > maxLen) break;
  }
  return out;
}

export function sanitizeEchoedCliValue(raw: string | undefined, maxLen = 120): string {
  if (raw === undefined) return '';
  const stripped = stripAnsiAndControlChars(raw, maxLen);
  const capped = stripped.length > maxLen ? `${stripped.slice(0, maxLen)}...` : stripped;
  return redactSensitiveText(capped);
}

export function sanitizeCliDiagnosticLine(line: string, maxLen = 512): string {
  const stripped = stripAnsiAndControlChars(line, maxLen);
  const capped = stripped.length > maxLen ? `${stripped.slice(0, maxLen)}...` : stripped;
  return redactSensitiveText(capped);
}

export function resolveJournalSignificance(
  raw: string
): { valid: boolean; canonical?: (typeof CANONICAL_SIGNIFICANCE_TYPES)[number]; aliased?: boolean } {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  const matched = CANONICAL_SIGNIFICANCE_MAP.get(lower);
  if (matched !== undefined) {
    return { valid: true, canonical: matched, aliased: trimmed !== matched };
  }
  if (Object.hasOwn(SIGNIFICANCE_ALIAS_MAP, lower)) {
    const mapped = SIGNIFICANCE_ALIAS_MAP[lower];
    if (mapped !== undefined) {
      return { valid: true, canonical: mapped, aliased: true };
    }
  }
  return { valid: false };
}

export function resolveCommitInvocationLabel(argv1: string | undefined = process.argv[1]): string {
  if (argv1 === undefined || argv1.trim().length === 0) return 'commit';
  const normalized = argv1.replace(/\\/g, '/').toLowerCase();
  if (
    normalized.endsWith('/dist/cli.js') ||
    normalized.endsWith('/src/cli/index.ts') ||
    normalized.endsWith('/dist/cli/index.js') ||
    /(?:^|\/)memory-journal-mcp(?:\.(?:cmd|exe|ps1|js))?$/.test(normalized)
  ) {
    return 'memory-journal-mcp commit';
  }
  if (
    normalized.endsWith('/scripts/commit.ts') &&
    !normalized.includes('/.agents/scripts/commit.ts')
  ) {
    return 'pnpm exec tsx scripts/commit.ts';
  }
  if (
    normalized.endsWith('/dist/vendor/commit/commit.js') ||
    normalized.endsWith('/src/vendor/commit/commit.ts')
  ) {
    return 'pnpm exec tsx scripts/commit.ts';
  }
  if (normalized.endsWith('/dist/commit.js')) {
    return 'node dist/commit.js';
  }
  if (normalized.endsWith('/bin/commit.ts')) {
    return 'bun bin/commit.ts';
  }
  return 'bun commit.ts';
}

export function normalizeLineEndings(text: string): string {
  if (!text.includes('\r')) return text;
  return text.replace(CR_OR_CRLF_RE, '\n');
}

// [INVARIANT]: parseCanonicalPositiveInt/parseStrictScoreNumber return NaN (never throwing) so Zod emits invalid_type matched by formatZodValidationIssue.
export function parseCanonicalPositiveInt(val: unknown): unknown {
  if (val === undefined) return undefined;
  if (typeof val === 'number') {
    return Number.isSafeInteger(val) && val >= 1 ? val : Number.NaN;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!CANONICAL_POSITIVE_INT_RE.test(trimmed)) return Number.NaN;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && String(parsed) === trimmed ? parsed : Number.NaN;
  }
  return Number.NaN;
}

export function parseStrictScoreNumber(val: unknown): unknown {
  if (val === undefined) return undefined;
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : Number.NaN;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!CANONICAL_DECIMAL_RE.test(trimmed)) return Number.NaN;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

export function fatalError(msg: string): never {
  console.error(`❌ ${redactSensitiveText(msg)}`);
  process.exit(1);
}

function formatUnknownStderr(rawStderr: unknown): string {
  if (typeof rawStderr === 'string') return rawStderr;
  if (Buffer.isBuffer(rawStderr)) return rawStderr.toString('utf8');
  if (typeof rawStderr === 'number' || typeof rawStderr === 'boolean' || typeof rawStderr === 'bigint') {
    return String(rawStderr);
  }
  try {
    return JSON.stringify(rawStderr) ?? String(rawStderr);
  } catch {
    return String(rawStderr);
  }
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    let msg = error.message;
    if ('stderr' in error && error.stderr !== null && error.stderr !== undefined) {
      msg += '\nSTDERR:\n' + formatUnknownStderr(error.stderr);
    }
    return redactSensitiveText(msg);
  }
  return redactSensitiveText(String(error));
}

export function formatHelpText(argv1: string | undefined = process.argv[1]): string {
  const invocation = resolveCommitInvocationLabel(argv1);
  return `Usage: ${invocation} [commit message] [options]

Options:
  --msg, -m <string>     Conventional commit message (alias: --message; or provide as first positional argument)
  --history <string>     History narrative. Prefix with 'Category: ' to explicitly set category.
  --history-file <path>  Path to a file containing the history narrative (prevents shell escaping issues).
  --no-history           Skip history entry for trivial changes.
  --impact <number>      Impact score (0.0 to 1.0). [REQUIRED]
  --trust <number>       Trust score (0.0 to 1.0) (deprecated, prefer --confidence).
  --confidence <number>  Confidence override (0.0 to 1.0; omit to compute from verified audit_runs, 0.25 fallback, 0.00 on failed validation).
  --validation <string>  Validation status ('passed', 'none', 'failed'; default: 'passed').
  --significance <string> Significance type (${CANONICAL_SIGNIFICANCE_TYPES.map((t) => `'${t}'`).join(' | ')}).
  --category <string>    Explicit category override (e.g. 'Added', 'Fixed').
  --add <path>           Explicitly stage these files before committing. Can be used multiple times (or provide as additional positional arguments).
  --add-file <path>      Path to a file listing explicit file paths to stage (one per line; avoids CLI length limits on large commits).
  --cwd <path>           Explicit working directory for the git command.
  --journal              Automatically create a memory journal entry for this commit (auto-populates file anchors).
  --journal-project <id> Specify the project ID for the journal entry (auto-resolved from projectRegistry if omitted).
  --session-id <id>      Conversation/session ID to attach to the automated journal entry.
  --tags <tag>           Add tag(s) to the automated journal entry (alias: --tag; repeatable, comma-, or whitespace-separated; strips outer brackets/quotes; max 100 chars/tag).
  --relate <id[:type]>   Link commit journal entry to an existing entry (e.g. '14653:evolves_from'; repeatable/comma-separated; types: 'evolves_from' | 'references' | 'implements' | 'clarifies' | 'response_to' | 'blocked_by' | 'resolved' | 'caused'; aliases resolves/depends_on/relates_to/related_to/builds_on supported).
  --no-auto-link         Disable frontmatter auto_link: true heuristic linking in the automated journal entry.
  --dry-run-links        Forward --dry-run-links to memory-journal-mcp entry create (preview suggested_links without persisting).
  --amend                Amend the local unpushed tip commit (reuses HEAD message/history when omitted; updates journal/audit SHAs).
  --rescore <sha>        Rewrite History-Impact (and optional --category) on a local unpushed commit via zero-shell Git plumbing (7-40 hex SHA; allows only --cwd/--strict-impact/--category/--impact/--journal-project/--help).
  --strict-impact        Fail pre-commit when a non-breaking feat/perf commit is scored below 0.4 (env: COMMIT_STRICT_IMPACT=1).
  --help                 Show this help message.

Environment:
  COMMIT_STRICT_IMPACT   Set to 1/true (0/false/unset disables) to fail pre-commit when non-breaking feat/perf impact < 0.4.
  COMMIT_USE_SOURCE      Set to 1/true to route runner wrappers to bin/commit.ts (direct node dist/commit.js warns).
  MEMORY_JOURNAL_CONFIG  Explicit path to memory-journal.config.json/.yaml for projectRegistry resolution.
  PROJECT_REGISTRY       Inline JSON object providing projectRegistry overrides (use MEMORY_JOURNAL_CONFIG for file paths).
  
🤖 AI AGENT INSTRUCTIONS:
- MULTI-LINE HISTORY: ALWAYS write history to a temporary file outside the repo (e.g. \`<scratch_dir>/hist.txt\`) and use \`--history-file <path>\` instead of \`--history\` to prevent shell escaping failures.
- MESSAGE FORMAT: The commit message (\`--msg\` or first positional argument) MUST strictly follow conventional commits: \`type(scope): subject\`.
- REQUIRED FLAGS: You MUST provide \`--impact\` (\`--confidence\` auto-computes from audit history and \`--validation\` defaults to \`passed\` when omitted).
- IMPACT SCORING: Release notes omit non-fix commits scored below 0.4 (fix/security and breaking changes are exempt). Score user-visible \`feat\`/\`perf\` commits at 0.4 or higher; a CHANGELOG ADVISORY warning is printed when you do not (or pass \`--strict-impact\` / \`COMMIT_STRICT_IMPACT=1\` to block pre-commit, \`--amend --impact <n>\` for local HEAD, or \`--rescore <sha> --impact <n>\` for older local commits).
- STAGING: Stage ONLY explicit modified files using \`--add <path>\` (or additional positional arguments) to keep commits atomic; avoid wildcard \`--add .\`.
- EXAMPLE: ${invocation} "fix(cli): resolve option errors" --history-file "<scratch_dir>/hist.txt" --impact 0.6 --add "src/index.ts"`;
}

export function showHelpAndExit(): never {
  console.log(formatHelpText());
  process.exit(0);
}

function formatRangeIssue(err: z.ZodIssue, kind: 'too_small' | 'too_big'): string | null {
  if (err.code !== kind) return null;
  const raw = err.code === 'too_small' ? err.minimum : err.maximum;
  const op = err.code === 'too_small' ? (err.inclusive ? '>=' : '>') : (err.inclusive ? '<=' : '<');
  const prefix = err.code === 'too_small' ? 'Too small:' : 'Too big:';
  if (!err.message.startsWith(prefix)) return err.message;
  if (err.origin === 'string') return `${prefix} expected string length to be ${op}${raw}`;
  if (err.origin === 'array') return `${prefix} expected array length to be ${op}${raw}`;
  if (err.origin === 'number' || err.origin === 'int') return `${prefix} expected number to be ${op}${raw}`;
  return err.message;
}

export function formatZodValidationIssue(
  err: z.ZodIssue,
  mergedValues: { validation?: string | undefined; category?: string | undefined }
): string {
  if (err.code === 'too_small' || err.code === 'too_big') {
    return formatRangeIssue(err, err.code) ?? err.message;
  }
  if (err.code === 'unrecognized_keys') {
    return `Unrecognized keys: ${err.keys.join(', ')}`;
  }
  if (err.path.length === 1 && err.path[0] === 'validation') {
    const states = VALIDATION_STATES.map((v) => `'--validation ${v}'`).join(', ');
    return `Invalid validation status '${sanitizeEchoedCliValue(mergedValues.validation)}'. You MUST append one of: ${states} to your command.`;
  }
  if (err.path.length === 1 && err.path[0] === 'category') {
    return `Invalid explicit category '${sanitizeEchoedCliValue(mergedValues.category)}'. Must be one of: ${VALID_CATEGORIES.join(', ')}`;
  }
  if (err.code === 'invalid_type') {
    if (err.path.length === 3 && err.path[0] === 'relate' && typeof err.path[1] === 'number' && err.path[2] === 'targetId') {
      return 'Invalid entry ID in --relate. Expected a positive integer entry ID (e.g. 14653:evolves_from).';
    }
    if (/received nan\b/i.test(err.message)) {
      return `Invalid data type for --${String(err.path[0])}. Expected a number, but received a non-numeric value.`;
    }
    if (/received undefined\b/i.test(err.message)) {
      if (err.path.length === 1 && err.path[0] === 'impact') {
        return `Missing required flag. You MUST append an impact score (e.g. '--impact 0.5').`;
      }
      return `Missing required flag.`;
    }
  }
  return err.message;
}
