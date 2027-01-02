// @ts-nocheck
import { CONVENTIONAL_COMMIT_REGEX } from './commit-cli-normalize.js';

// [INTENT]: Pure advisory & opt-in strict checks: (1) warn/block when a user-visible feat/perf commit is scored below the CHANGELOG impact cutoff, and (2) warn when a fix commit carries `--tags agent-friction` without a resolved relation or closed friction status tag.
// [INVARIANT]: CHANGELOG_MIN_IMPACT (0.4) mirrors the downstream release-notes omission cutoff and is locked by tests/commit-changelog-advisory.test.ts.
// [BOUNDARY]: Zero filesystem/subprocess I/O and zero free-text or env-value echo: messages contain only the type, numeric impact, and fixed guidance.

export const CHANGELOG_MIN_IMPACT = 0.4;

const ADVISORY_TYPES: ReadonlySet<string> = new Set(['feat', 'perf']);
const BREAKING_FOOTER_RE = /^[ \t]*BREAKING[ -]CHANGE:/m;
const STRICT_TRUE_ENV: ReadonlySet<string> = new Set(['1', 'true']);
const STRICT_FALSE_ENV: ReadonlySet<string> = new Set(['0', 'false']);

export interface ChangelogAdvisoryInput {
  readonly header: string;
  readonly impact: number;
  readonly historyText?: string | undefined;
  readonly msgBody?: string | undefined;
}

function parseConventionalHeader(header: string): { type: string | undefined; isBreakingBang: boolean } {
  const match = CONVENTIONAL_COMMIT_REGEX.exec(header.trim());
  return {
    type: match?.[1]?.toLowerCase(),
    isBreakingBang: match?.[3] === '!',
  };
}

function hasBreakingFooter(text: string | undefined): boolean {
  return text !== undefined && BREAKING_FOOTER_RE.test(text);
}

function evaluateChangelogImpact(
  input: ChangelogAdvisoryInput
): { type: string; advisory: string } | null {
  const { type, isBreakingBang } = parseConventionalHeader(input.header);
  if (type === undefined || !ADVISORY_TYPES.has(type)) return null;
  if (!(input.impact < CHANGELOG_MIN_IMPACT)) return null;
  if (isBreakingBang || hasBreakingFooter(input.msgBody) || hasBreakingFooter(input.historyText)) {
    return null;
  }
  return {
    type,
    advisory:
      `⚠️ CHANGELOG ADVISORY: a '${type}' commit scored --impact ${input.impact} is below the ${CHANGELOG_MIN_IMPACT} cutoff ` +
      `and will be omitted from generated release notes. If this change is user-visible, use --impact ${CHANGELOG_MIN_IMPACT} or higher; ` +
      `if it is intentionally internal, ignore this notice (the commit was still created).`,
  };
}

// [INVARIANT]: Blank/unset COMMIT_STRICT_IMPACT returns false; unrecognized non-empty strings fail closed.
export function parseStrictImpactEnv(raw: string | undefined = process.env['COMMIT_STRICT_IMPACT']): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0 || STRICT_FALSE_ENV.has(normalized)) return false;
  if (STRICT_TRUE_ENV.has(normalized)) return true;
  throw new Error(
    "Invalid COMMIT_STRICT_IMPACT environment value. Expected '1', 'true', '0', 'false', or unset."
  );
}

/**
 * [AGENT-HINT]: Returns an advisory string, or null when no warning applies.
 * fix/security are never filtered, refactor/revert are internal by design, and breaking commits bypass the filter.
 */
export function getChangelogImpactAdvisory(input: ChangelogAdvisoryInput): string | null {
  return evaluateChangelogImpact(input)?.advisory ?? null;
}

export function getStrictImpactFailureMessage(input: ChangelogAdvisoryInput): string | null {
  const evaluated = evaluateChangelogImpact(input);
  if (evaluated === null) return null;
  return (
    `🛠️ AUTONOMOUS HEALING: Strict impact mode blocked '${evaluated.type}' commit scored --impact ${input.impact} ` +
    `(below the ${CHANGELOG_MIN_IMPACT} release-notes cutoff). Pass --impact ${CHANGELOG_MIN_IMPACT} or higher if user-visible, ` +
    `use 'refactor' or 'chore' if intentionally internal, or omit --strict-impact / COMMIT_STRICT_IMPACT.`
  );
}

const FRICTION_CLOSED_TAGS: ReadonlySet<string> = new Set([
  'agent-friction-resolved',
  'agent-friction-deferred',
]);
const RESOLVED_RELATION_TYPES: ReadonlySet<string> = new Set(['resolved', 'resolves']);

export interface FrictionTagAdvisoryInput {
  readonly header: string;
  readonly tags?: readonly string[] | undefined;
  readonly relate?: ReadonlyArray<{ readonly relationType: string }> | undefined;
}

/**
 * [AGENT-HINT]: Warns (non-blocking) when a `fix` commit carries `--tags agent-friction` without
 * `--relate <id>:resolved` (or a closed friction status tag), preventing fix commit narratives
 * from creating stale open friction queue items.
 */
export function getAgentFrictionFixTagAdvisory(input: FrictionTagAdvisoryInput): string | null {
  const { type } = parseConventionalHeader(input.header);
  if (type !== 'fix') return null;
  if (input.tags === undefined || input.tags.length === 0) return null;
  let hasOpenFrictionTag = false;
  for (const rawTag of input.tags) {
    const normalized = rawTag.trim().toLowerCase();
    if (FRICTION_CLOSED_TAGS.has(normalized)) return null;
    if (normalized === 'agent-friction') hasOpenFrictionTag = true;
  }
  if (!hasOpenFrictionTag) return null;
  const hasResolvedRelation =
    input.relate !== undefined &&
    input.relate.some((r) => RESOLVED_RELATION_TYPES.has(r.relationType.trim().toLowerCase()));
  if (hasResolvedRelation) return null;
  return (
    `⚠️ FRICTION TAG ADVISORY: a 'fix' commit tagged 'agent-friction' without '--relate <id>:resolved' ` +
    `creates an open friction queue item instead of resolving an existing one. If this commit resolves a tracked ` +
    `friction entry, omit 'agent-friction' (or pair it with '--relate <id>:resolved'); if you intentionally want ` +
    `to flag new friction on this commit, ignore this notice (the commit was still created).`
  );
}
