// @ts-nocheck
import { z } from 'zod';
import { VALID_CATEGORIES, TYPE_TO_CATEGORY, capitalizeCategory, isValidCategory } from './commit-journal.js';
import {
  CANONICAL_SIGNIFICANCE_TYPES,
  VALIDATION_STATES,
  fatalError,
  getErrorMessage,
  normalizeLineEndings,
  parseCanonicalPositiveInt,
  parseStrictScoreNumber,
  resolveJournalSignificance,
  sanitizeCliDiagnosticLine,
  sanitizeEchoedCliValue,
  showHelpAndExit,
  formatZodValidationIssue,
} from './commit-cli-help.js';
import {
  CANONICAL_RELATION_TYPES,
  CONVENTIONAL_COMMIT_REGEX,
  MAX_ARRAY_ITEMS,
  MAX_HISTORY_BYTES,
  MAX_MSG_BYTES,
  SINGLE_LINE_BREAK_RE,
  mergeAliasFlagsAndPositionals,
  normalizeCommitMsg,
  normalizeNegativeAndBulletArgs,
  normalizeRelateSpecs,
  normalizeTagsInput,
  parseRawCli,
} from './commit-cli-normalize.js';
import { hasDisallowedControlChars } from './commit-security.js';

export {
  CANONICAL_RELATION_TYPES,
  CONVENTIONAL_COMMIT_REGEX,
  VALIDATION_STATES,
  fatalError,
  getErrorMessage,
  formatZodValidationIssue,
};

const VALIDATION_PASSED_ALIASES: ReadonlySet<string> = new Set(['pass', 'yes', 'true', 'ok', 'passed']);
const VALIDATION_FAILED_ALIASES: ReadonlySet<string> = new Set(['fail', 'no', 'false', 'error', 'failed']);
const VALIDATION_NONE_ALIASES: ReadonlySet<string> = new Set(['skip', 'skipped', 'not-run', 'na', 'n_a', 'none']);
const RESCORE_SHA_RE = /^[0-9a-f]{7,40}$/i;
const MISSING_COMMIT_MSG_ERROR =
  'Missing Commit Message! You must provide a commit message using `--msg "..."` or as the first positional argument.';

// [BOUNDARY]: Strict Zod CLI flag schema boundary. [INVARIANT]: Coerce and validate CLI flag values here (alias/bullet normalization runs upstream; OS/filesystem path-safety checks run downstream via assertSafeCliPath).
export const cliSchema = z.object({
  msg: z.preprocess(
    normalizeCommitMsg,
    z.string({ message: MISSING_COMMIT_MSG_ERROR })
      .max(MAX_MSG_BYTES, `Commit message exceeds maximum size of ${String(MAX_MSG_BYTES)} characters.`)
      .refine((val) => !hasDisallowedControlChars(val), { message: 'Commit message contains disallowed control characters or NUL bytes.' })
      .superRefine((val, ctx) => {
        const trimmed = val.trim();
        const nlIdx = trimmed.indexOf('\n');
        const firstLine = nlIdx === -1 ? trimmed : trimmed.slice(0, nlIdx);
        if (firstLine.length > 200) {
          ctx.addIssue({
            code: 'custom',
            message: 'Too big: expected commit subject (first line) to be <=200 characters',
          });
          return;
        }
        if (!CONVENTIONAL_COMMIT_REGEX.test(firstLine.trim())) {
          ctx.addIssue({
            code: 'custom',
            message: "must follow conventional commit format (e.g., 'feat(core): subject' or 'feat!: breaking').",
          });
        }
      })
      .optional()
  ),
  history: z.string()
    .max(MAX_HISTORY_BYTES, `History text exceeds maximum size of ${String(MAX_HISTORY_BYTES)} characters.`)
    .refine((val) => !hasDisallowedControlChars(val), { message: 'History text contains disallowed control characters or NUL bytes.' })
    .transform((val) => normalizeLineEndings(val))
    .optional(),
  'history-file': z.string().trim().min(1, 'File path for --history-file cannot be empty.').max(4096).optional(),
  'no-history': z.boolean().default(false),
  help: z.boolean().default(false),
  impact: z.preprocess(parseStrictScoreNumber, z.number().min(0.0).max(1.0)),
  // [INTENT]: Kept in cliSchema for schema-extraction parity; runtime CLI normalizes `--trust` to `--confidence` before parsing.
  trust: z.preprocess(parseStrictScoreNumber, z.number().min(0.0).max(1.0).optional()),
  confidence: z.preprocess(parseStrictScoreNumber, z.number().min(0.0).max(1.0).optional()),
  validation: z.preprocess((val) => {
    if (val === undefined) return 'passed';
    if (typeof val === 'string') {
      const lower = val.toLowerCase();
      if (VALIDATION_PASSED_ALIASES.has(lower)) {
        if (val !== 'passed') console.warn(`⚠️ AUTONOMOUS HEALING: Normalized validation state '${val}' to 'passed'.`);
        return 'passed';
      }
      if (VALIDATION_FAILED_ALIASES.has(lower)) {
        if (val !== 'failed') console.warn(`⚠️ AUTONOMOUS HEALING: Normalized validation state '${val}' to 'failed'.`);
        return 'failed';
      }
      if (VALIDATION_NONE_ALIASES.has(lower)) {
        if (val !== 'none') console.warn(`⚠️ AUTONOMOUS HEALING: Normalized validation state '${val}' to 'none'.`);
        return 'none';
      }
    }
    return val;
  }, z.enum(VALIDATION_STATES)),
  significance: z.string().trim().min(1, 'Significance cannot be empty.').max(100).refine(
    (s) => !SINGLE_LINE_BREAK_RE.test(s) && !hasDisallowedControlChars(s),
    { message: 'Significance must be a single-line value without newlines or control characters.' }
  ).optional(),
  category: z.preprocess(
    (val) => {
      if (typeof val !== 'string') return val;
      const cap = capitalizeCategory(val);
      if (isValidCategory(cap)) return cap;

      const lowerVal = val.toLowerCase();
      const mapped = Object.hasOwn(TYPE_TO_CATEGORY, lowerVal) ? TYPE_TO_CATEGORY[lowerVal] : undefined;
      if (mapped !== undefined) {
        console.warn(`⚠️ AUTONOMOUS HEALING: Invalid category '${val}' mapped to '${mapped}'.`);
        return mapped;
      }
      return val;
    },
    z.enum(VALID_CATEGORIES)
  ).optional(),
  cwd: z.string().trim().min(1, 'Directory path for --cwd cannot be empty.').max(4096).optional(),
  add: z.array(
    z.string().max(4096).refine((s) => s.trim().length > 0, {
      message: 'File path for --add cannot be empty.',
    })
  ).max(MAX_ARRAY_ITEMS, `Too many --add paths (max ${String(MAX_ARRAY_ITEMS)}).`).optional(),
  'add-file': z.string().trim().min(1, 'File path for --add-file cannot be empty.').max(4096).optional(),
  journal: z.boolean().default(false),
  'journal-project': z.preprocess(
    parseCanonicalPositiveInt,
    z.number().int().positive().refine((n) => Number.isSafeInteger(n), { message: 'Project number must be a safe positive integer.' }).optional()
  ),
  'session-id': z.string().trim().min(1).max(256).refine(
    (s) => !SINGLE_LINE_BREAK_RE.test(s) && !hasDisallowedControlChars(s),
    { message: 'Session ID must not contain newlines or control characters.' }
  ).optional(),
  tags: z.preprocess(
    normalizeTagsInput,
    z.array(
      z.string().min(1).max(100).refine(
        (s) => !SINGLE_LINE_BREAK_RE.test(s) && !hasDisallowedControlChars(s),
        { message: 'Tags must not contain newlines or control characters.' }
      )
    ).min(1, 'At least one non-empty tag is required for --tags.').max(MAX_ARRAY_ITEMS, `Too many --tags entries (max ${String(MAX_ARRAY_ITEMS)}).`).optional()
  ),
  relate: z.preprocess(
    normalizeRelateSpecs,
    z.array(z.object({
      targetId: z.number().int().positive().refine((n) => Number.isSafeInteger(n), { message: 'Entry ID must be a safe positive integer.' }),
      relationType: z.enum(CANONICAL_RELATION_TYPES),
    })).min(1, 'At least one valid entry ID is required for --relate.').max(MAX_ARRAY_ITEMS, `Too many --relate specs (max ${String(MAX_ARRAY_ITEMS)}).`).optional()
  ),
  'no-auto-link': z.boolean().default(false),
  'dry-run-links': z.boolean().default(false),
  amend: z.boolean().default(false),
  rescore: z
    .string()
    .trim()
    .regex(RESCORE_SHA_RE, 'Expected a 7-40 character hexadecimal commit SHA for --rescore.')
    .optional(),
  'strict-impact': z.boolean().default(false),
}).strict().superRefine((data, ctx) => {
  if (!data.amend && data.rescore === undefined && data.msg === undefined) {
    ctx.addIssue({ code: 'custom', path: ['msg'], message: MISSING_COMMIT_MSG_ERROR });
  }
  if (data.rescore !== undefined) {
    validateRescoreExclusivity(data, ctx);
  }
  const effectiveJournal = data.journal || (data['journal-project'] !== undefined && data.rescore === undefined);
  if (effectiveJournal && data.significance !== undefined) {
    const resolved = resolveJournalSignificance(data.significance);
    if (!resolved.valid) {
      ctx.addIssue({
        code: 'custom',
        path: ['significance'],
        message: `Invalid --significance '${sanitizeEchoedCliValue(data.significance)}' for --journal. Expected one of: ${CANONICAL_SIGNIFICANCE_TYPES.join(', ')}.`,
      });
    }
  }
}).transform((data) => {
  const { trust, ...rest } = data;
  if (trust !== undefined && rest.confidence === undefined) {
    rest.confidence = trust;
  }
  // [INVARIANT]: Auto-enable --journal for --journal-project except under --rescore, which forbids --journal and uses --journal-project solely to scope SHA remapping.
  if (rest['journal-project'] !== undefined && !rest.journal && rest.rescore === undefined) {
    console.warn("⚠️ AUTONOMOUS HEALING: --journal-project provided without --journal flag. Automatically enabling --journal.");
    rest.journal = true;
  }
  if (rest.journal && rest.significance !== undefined) {
    const resolved = resolveJournalSignificance(rest.significance);
    if (resolved.valid && resolved.canonical !== undefined && resolved.aliased === true) {
      console.warn(`⚠️ AUTONOMOUS HEALING: Normalized --significance '${sanitizeEchoedCliValue(rest.significance)}' to '${resolved.canonical}'.`);
      rest.significance = resolved.canonical;
    }
  }
  return rest;
});

export type CliArgs = z.infer<typeof cliSchema>;

// [INVARIANT]: Tracks CliArgs objects where --validation was explicitly passed on argv so --amend distinguishes explicit '--validation passed' from the schema default.
const explicitValidationArgs = new WeakSet<object>();

export function hasExplicitValidationArg(args: CliArgs): boolean {
  return explicitValidationArgs.has(args);
}

interface RescoreExclusivityCandidate {
  readonly amend: boolean;
  readonly journal: boolean;
  readonly msg?: string | undefined;
  readonly add?: readonly string[] | undefined;
  readonly 'add-file'?: string | undefined;
  readonly history?: string | undefined;
  readonly 'history-file'?: string | undefined;
  readonly 'no-history': boolean;
  readonly significance?: string | undefined;
  readonly confidence?: number | undefined;
  readonly trust?: number | undefined;
  readonly 'session-id'?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly relate?: readonly unknown[] | undefined;
  readonly 'no-auto-link': boolean;
  readonly 'dry-run-links': boolean;
}

// [AGENT-HINT]: Blocklist (not allowlist) — any new cliSchema flag must be added to RescoreExclusivityCandidate and checks unless explicitly allowed under --rescore.
function validateRescoreExclusivity(data: RescoreExclusivityCandidate, ctx: z.RefinementCtx): void {
  const checks: ReadonlyArray<readonly [string, boolean]> = [
    ['amend', data.amend],
    ['journal', data.journal],
    ['msg', data.msg !== undefined],
    ['add', data.add !== undefined && data.add.length > 0],
    ['add-file', data['add-file'] !== undefined],
    ['history', data.history !== undefined],
    ['history-file', data['history-file'] !== undefined],
    ['no-history', data['no-history']],
    ['significance', data.significance !== undefined],
    ['confidence', data.confidence !== undefined || data.trust !== undefined],
    ['session-id', data['session-id'] !== undefined],
    ['tags', data.tags !== undefined],
    ['relate', data.relate !== undefined],
    ['no-auto-link', data['no-auto-link']],
    ['dry-run-links', data['dry-run-links']],
  ];
  for (const [flag, active] of checks) {
    if (active) {
      ctx.addIssue({
        code: 'custom',
        path: [flag],
        message:
          flag === 'confidence'
            ? '--confidence (or --trust) cannot be combined with --rescore (--rescore updates only History-Impact / History-Category trailers).'
            : `--${flag} cannot be combined with --rescore (--rescore updates only History-Impact / History-Category trailers).`,
      });
    }
  }
}

export function parseArguments(rawArgv?: readonly string[]): CliArgs {
  const rawArgs = [...(rawArgv ?? process.argv.slice(2))];
  normalizeNegativeAndBulletArgs(rawArgs);

  const { values, positionals } = parseRawCli(rawArgs);
  const mergedValues = mergeAliasFlagsAndPositionals(values, positionals);

  if (mergedValues.help) {
    showHelpAndExit();
  }

  // [INVARIANT]: Check --rescore + --validation before cliSchema.safeParse because validation preprocess defaults undefined to 'passed' before validateRescoreExclusivity runs.
  const hasRescoreValidationConflict =
    mergedValues.rescore !== undefined && mergedValues.validation !== undefined;
  const parsed = cliSchema.safeParse(mergedValues);
  if (!parsed.success || hasRescoreValidationConflict) {
    if (
      !parsed.success &&
      parsed.error.issues.some((err) => err.path[0] === 'msg' && err.message.includes('Missing Commit Message!'))
    ) {
      fatalError('CRITICAL: Missing Commit Message!');
    }
    console.error('🛠️ AUTONOMOUS HEALING: Invalid CLI arguments provided to commit.ts');
    if (!parsed.success) {
      for (const err of parsed.error.issues) {
        const field = err.path.join('.');
        const prefix = err.path.length > 0 ? `--${field}: ` : '';
        console.error(sanitizeCliDiagnosticLine(`- ${prefix}${formatZodValidationIssue(err, mergedValues)}`));
      }
    }
    if (hasRescoreValidationConflict) {
      console.error(
        '- --validation: --validation cannot be combined with --rescore (--rescore preserves existing History-Validation).'
      );
    }
    process.exit(1);
  }

  if (mergedValues.validation !== undefined) {
    explicitValidationArgs.add(parsed.data);
  }
  return parsed.data;
}
