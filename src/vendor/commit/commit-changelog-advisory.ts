// @ts-nocheck
import { CONVENTIONAL_COMMIT_REGEX } from './commit-cli-normalize.js';

// [INTENT] Pure advisory & opt-in strict check: warn (or fail under --strict-impact / COMMIT_STRICT_IMPACT=1) when a user-visible feat/perf commit is scored below the CHANGELOG impact cutoff.
// [INVARIANT] CHANGELOG_MIN_IMPACT (0.4) mirrors the downstream release-notes omission cutoff and is locked by tests/commit-changelog-advisory.test.ts.
// [BOUNDARY] Zero filesystem/subprocess I/O and zero free-text or env-value echo: messages contain only the type, numeric impact, and fixed guidance.

export const CHANGELOG_MIN_IMPACT = 0.4;

const ADVISORY_TYPES: ReadonlySet<string> = new Set(['feat', 'perf']);
const BREAKING_FOOTER_PREFIXES: readonly string[] = ['BREAKING CHANGE:', 'BREAKING-CHANGE:'];
const STRICT_TRUE_ENV: ReadonlySet<string> = new Set(['1', 'true']);
const STRICT_FALSE_ENV: ReadonlySet<string> = new Set(['0', 'false']);

export interface ChangelogAdvisoryInput {
  readonly header: string;
  readonly impact: number;
  readonly historyText?: string | undefined;
  readonly msgBody?: string | undefined;
}

function hasBreakingFooter(text: string | undefined): boolean {
  if (text === undefined) return false;
  return text
    .split('\n')
    .some((line) => BREAKING_FOOTER_PREFIXES.some((prefix) => line.trimStart().startsWith(prefix)));
}

function isBreaking(header: string, historyText: string | undefined, msgBody: string | undefined): boolean {
  if (CONVENTIONAL_COMMIT_REGEX.exec(header.trim())?.[3] === '!') return true;
  return hasBreakingFooter(msgBody) || hasBreakingFooter(historyText);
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
 * [AGENT-HINT] Returns an advisory string, or null when no warning applies.
 * fix/security are never filtered, refactor/revert are internal by design, and breaking commits bypass the filter.
 */
export function getChangelogImpactAdvisory(input: ChangelogAdvisoryInput): string | null {
  const type = CONVENTIONAL_COMMIT_REGEX.exec(input.header.trim())?.[1]?.toLowerCase();
  if (type === undefined || !ADVISORY_TYPES.has(type)) return null;
  if (!(input.impact < CHANGELOG_MIN_IMPACT)) return null;
  if (isBreaking(input.header, input.historyText, input.msgBody)) return null;
  return (
    `⚠️ CHANGELOG ADVISORY: a '${type}' commit scored --impact ${input.impact} is below the ${CHANGELOG_MIN_IMPACT} cutoff ` +
    `and will be omitted from generated release notes. If this change is user-visible, use --impact ${CHANGELOG_MIN_IMPACT} or higher; ` +
    `if it is intentionally internal, ignore this notice (the commit was still created).`
  );
}

export function getStrictImpactFailureMessage(input: ChangelogAdvisoryInput): string | null {
  if (getChangelogImpactAdvisory(input) === null) return null;
  const type = CONVENTIONAL_COMMIT_REGEX.exec(input.header.trim())?.[1]?.toLowerCase() ?? 'feat';
  return (
    `🛠️ AUTONOMOUS HEALING: Strict impact mode blocked '${type}' commit scored --impact ${input.impact} ` +
    `(below the ${CHANGELOG_MIN_IMPACT} release-notes cutoff). Pass --impact ${CHANGELOG_MIN_IMPACT} or higher if user-visible, ` +
    `use 'refactor' or 'chore' if intentionally internal, or omit --strict-impact / COMMIT_STRICT_IMPACT.`
  );
}
