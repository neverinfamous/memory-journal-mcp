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

// [BOUNDARY]: Strict Zod CLI flag schema boundary. [INVARIANT]: Coerce and validate CLI flag values here (alias/bullet normalization runs upstream; OS/filesystem path-safety checks run downstream via assertSafeCliPath).
export const cliSchema = z.object({
  msg: z.preprocess(
    normalizeCommitMsg,
    z.string({ message: 'Missing Commit Message! You must provide a commit message using `--msg "..."` or as the first positional argument.' })
      .max(MAX_MSG_BYTES, `Commit message exceeds maximum size of ${String(MAX_MSG_BYTES)} characters.`)
      .refine((val) => !hasDisallowedControlChars(val), { message: 'Commit message contains disallowed control characters or NUL bytes.' })
      .refine((val) => (val.trim().split('\n')[0] ?? '').length <= 200, { message: 'Too big: expected commit subject (first line) to be <=200 characters' })
      .refine((val) => {
        const firstLine = (val.trim().split('\n')[0] ?? '').trim();
        return CONVENTIONAL_COMMIT_REGEX.test(firstLine);
      }, { message: "must follow conventional commit format (e.g., 'feat(core): subject' or 'feat!: breaking')." })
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
}).strict().superRefine((data, ctx) => {
  const effectiveJournal = data.journal || data['journal-project'] !== undefined;
  if (effectiveJournal && data.significance !== undefined) {
    const resolved = resolveJournalSignificance(data.significance);
    if (!resolved.valid) {
      ctx.addIssue({
        code: 'custom',
        path: ['significance'],
        message: `Invalid --significance '${data.significance}' for --journal. Expected one of: ${CANONICAL_SIGNIFICANCE_TYPES.join(', ')}.`,
      });
    }
  }
}).transform((data) => {
  if (data.trust !== undefined) {
    if (data.confidence === undefined) {
      data.confidence = data.trust;
    }
    delete data.trust;
  }
  if (data['journal-project'] !== undefined && !data.journal) {
    console.warn("⚠️ AUTONOMOUS HEALING: --journal-project provided without --journal flag. Automatically enabling --journal.");
    data.journal = true;
  }
  if (data.journal && data.significance !== undefined) {
    const resolved = resolveJournalSignificance(data.significance);
    if (resolved.valid && resolved.canonical !== undefined && resolved.aliased === true) {
      console.warn(`⚠️ AUTONOMOUS HEALING: Normalized --significance '${data.significance}' to '${resolved.canonical}'.`);
      data.significance = resolved.canonical;
    }
  }
  return data;
});

export type CliArgs = z.infer<typeof cliSchema>;

export function parseArguments(rawArgv?: readonly string[]): CliArgs {
  const rawArgs = [...(rawArgv ?? process.argv.slice(2))];
  normalizeNegativeAndBulletArgs(rawArgs);

  const { values, positionals } = parseRawCli(rawArgs);
  const mergedValues = mergeAliasFlagsAndPositionals(values, positionals);

  if (mergedValues.help) {
    showHelpAndExit();
  }

  const parsed = cliSchema.safeParse(mergedValues);
  if (!parsed.success) {
    if (parsed.error.issues.some((err) => err.path[0] === 'msg' && err.message.includes('Missing Commit Message!'))) {
      fatalError('CRITICAL: Missing Commit Message!');
    }
    console.error("🛠️ AUTONOMOUS HEALING: Invalid CLI arguments provided to commit.ts");
    for (const err of parsed.error.issues) {
      const field = err.path.join('.');
      const prefix = err.path.length > 0 ? `--${field}: ` : '';
      console.error(`- ${prefix}${formatZodValidationIssue(err, mergedValues)}`);
    }
    process.exit(1);
  }

  return parsed.data;
}
