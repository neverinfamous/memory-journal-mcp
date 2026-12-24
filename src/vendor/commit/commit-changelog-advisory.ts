// @ts-nocheck
import { CONVENTIONAL_COMMIT_REGEX } from './commit-cli-normalize.js';

// [INTENT] Pure, advisory-only check: warn when a user-visible feat/perf commit is scored below the CHANGELOG impact cutoff.
// [INVARIANT] CHANGELOG_MIN_IMPACT (0.4) mirrors the downstream release-notes omission cutoff and is locked by tests/commit-changelog-advisory.test.ts.
// [BOUNDARY] No I/O and no free-text echo: the message contains only the type, the numeric impact, and fixed guidance.

export const CHANGELOG_MIN_IMPACT = 0.4;

const ADVISORY_TYPES: ReadonlySet<string> = new Set(['feat', 'perf']);
const BREAKING_FOOTER_PREFIXES: readonly string[] = ['BREAKING CHANGE:', 'BREAKING-CHANGE:'];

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
