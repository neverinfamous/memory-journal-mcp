// @ts-nocheck
import { CONVENTIONAL_COMMIT_REGEX } from './commit-cli-normalize.js';

// [INTENT] Pure, advisory-only check: warn when a user-visible feat/perf commit is scored below the CHANGELOG impact cutoff.
// [INVARIANT] CHANGELOG_MIN_IMPACT mirrors the `< 0.4` omission filter in templates/changelog.ts (guarded by a parity test).
// [BOUNDARY] No I/O and no free-text echo: the message contains only the type, the numeric impact, and fixed guidance.

export const CHANGELOG_MIN_IMPACT = 0.4;

const ADVISORY_TYPES: ReadonlySet<string> = new Set(['feat', 'perf']);
const BREAKING_FOOTER_PREFIXES: readonly string[] = ['BREAKING CHANGE:', 'BREAKING-CHANGE:'];

export interface ChangelogAdvisoryInput {
  readonly header: string;
  readonly impact: number;
  readonly historyText?: string | undefined;
}

function isBreaking(header: string, historyText: string | undefined): boolean {
  if (CONVENTIONAL_COMMIT_REGEX.exec(header.trim())?.[3] === '!') return true;
  if (historyText === undefined) return false;
  return historyText
    .split('\n')
    .some((line) => BREAKING_FOOTER_PREFIXES.some((prefix) => line.trimStart().startsWith(prefix)));
}

/**
 * [AGENT-HINT] Returns an advisory string, or null when no warning applies.
 * fix/security are never filtered, refactor/revert are internal by design, and breaking commits bypass the filter.
 */
export function getChangelogImpactAdvisory(input: ChangelogAdvisoryInput): string | null {
  const type = CONVENTIONAL_COMMIT_REGEX.exec(input.header.trim())?.[1]?.toLowerCase();
  if (type === undefined || !ADVISORY_TYPES.has(type)) return null;
  if (!(input.impact < CHANGELOG_MIN_IMPACT)) return null;
  if (isBreaking(input.header, input.historyText)) return null;
  return (
    `⚠️ CHANGELOG ADVISORY: a '${type}' commit scored --impact ${input.impact} is below the ${CHANGELOG_MIN_IMPACT} cutoff ` +
    `and will be omitted from generated release notes. If this change is user-visible, use --impact ${CHANGELOG_MIN_IMPACT} or higher; ` +
    `if it is intentionally internal, ignore this notice (the commit was still created).`
  );
}
