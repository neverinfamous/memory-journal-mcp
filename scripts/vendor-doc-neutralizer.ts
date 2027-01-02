/**
 * Path-neutral rewriting for vendored Markdown docs (e.g. `src/vendor/<lib>/AGENT_README.md`).
 *
 * [INTENT] Upstream READMEs reference host-only wrappers such as `bun .\.agents\scripts\commit.ts`.
 * Inside this repository `.agents/scripts` does not exist, so agents that follow those instructions
 * verbatim hit "file not found" friction. `sync-vendor.ts` pipes every vendored `.md` file through
 * {@link neutralizeVendoredDoc} so the shipped copies describe the wrappers without host paths.
 * [INVARIANT] The transform is idempotent: its output contains no rewritable `.agents/scripts` forms.
 */

/** `bun [test] .\.agents\scripts\<path> <args>` (any slash style) wrapped in a single backtick span. */
const BUN_WRAPPER_SPAN = /`bun\s+(?:(test)\s+)?(?:\.[\\/])?\.agents[\\/]scripts[\\/]([^`\s]+)((?:\s[^`]*)?)`/g;

/** Standalone `bun ./dist/commit.js ...` or `bun ./bin/commit.ts ...` backtick spans in upstream `commit/src/AGENT_README.md`. */
const STANDALONE_COMMIT_SPAN = /`bun\s+(?:\.[\\/])?(?:dist[\\/]commit\.js|bin[\\/]commit\.ts)([^`]*)`/g;

/** Bare backticked `.agents/scripts/<file>.<ext>` or directory-trailing `.agents/scripts/<dir>/` references. */
const BARE_SCRIPT_SPAN = /`(?:\.[\\/])?\.agents[\\/]scripts[\\/]([\w./\\-]+\.(?:ts|mts|mjs|md)|[\w./\\-]+[/\\])`/g;

/** Detects any remaining rewritable form (used by `sync-vendor.ts --check`). */
const REWRITABLE_FORM = /`bun\s+(?:test\s+)?(?:\.[\\/])?\.agents[\\/]|`bun\s+(?:\.[\\/])?(?:dist[\\/]commit\.js|bin[\\/]commit\.ts)|`(?:\.[\\/])?\.agents[\\/]scripts[\\/](?:[\w./\\-]+\.(?:ts|mts|mjs|md)|[\w./\\-]+[/\\])`/;

/** Detects local home-directory paths that must never leak into path-neutral vendored docs. */
const LOCAL_HOME_PATH_RE = /(?:[A-Za-z]:[\\/]Users[\\/]|\/mnt\/[A-Za-z]\/Users\/|\/Users\/|\/home\/)(?!<[^>\s/\\]+>(?:[\\/]|$))[^\s`'")]+/i;

/** Detects `.agents/scripts/` inside fenced code blocks (outside inline backtick placeholders). */
const AGENTS_SCRIPTS_PATH_RE = /(?:\.[\\/])?\.agents[\\/]scripts[\\/]/;

function hasFencedAgentsScriptRef(content: string): boolean {
  let pos = 0;
  while (pos < content.length) {
    const openIdx = content.indexOf('```', pos);
    if (openIdx === -1) return false;
    const bodyStart = openIdx + 3;
    const closeIdx = content.indexOf('```', bodyStart);
    if (closeIdx === -1) {
      return AGENTS_SCRIPTS_PATH_RE.test(content.slice(bodyStart));
    }
    if (AGENTS_SCRIPTS_PATH_RE.test(content.slice(bodyStart, closeIdx))) return true;
    pos = closeIdx + 3;
  }
  return false;
}

const COMMIT_WRAPPER = 'commit.ts';
const LOCAL_COMMIT_COMMAND = 'pnpm exec tsx scripts/commit.ts';

function toForwardSlashes(path: string): string {
  return path.replace(/\\/g, '/');
}

/**
 * Rewrite host-specific `.agents/scripts` invocations into path-neutral wording.
 * - `` `bun .\.agents\scripts\commit.ts --msg x` `` → `` `pnpm exec tsx scripts/commit.ts --msg x` ``
 * - `` `bun .\.agents\scripts\get-git-history-json.ts --help` `` → ``the host's `get-git-history-json.ts --help` wrapper``
 * - `` `bun test .agents/scripts/lib-git-history/tests/` `` → ``the host's `bun test lib-git-history/tests/` suite``
 * - `` `.agents/scripts/usability/coordinator-workflow.md` `` → ``the host's `usability/coordinator-workflow.md` ``
 */
export function neutralizeVendoredDoc(content: string): string {
  return content
    .replace(BUN_WRAPPER_SPAN, (_match: string, subcmd: string | undefined, rawPath: string, rest: string) => {
      const scriptPath = toForwardSlashes(rawPath);
      if (subcmd === 'test') return `the host's \`bun test ${scriptPath}${rest}\` suite`;
      if (scriptPath === COMMIT_WRAPPER) return `\`${LOCAL_COMMIT_COMMAND}${rest}\``;
      return `the host's \`${scriptPath}${rest}\` wrapper`;
    })
    .replace(STANDALONE_COMMIT_SPAN, (_match: string, rest: string) => `\`${LOCAL_COMMIT_COMMAND}${rest}\``)
    .replace(BARE_SCRIPT_SPAN, (_match: string, rawPath: string) => `the host's \`${toForwardSlashes(rawPath)}\``);
}

/** True when the document still contains a rewritable wrapper, fenced `.agents/scripts/`, or local home-directory path. */
export function hasHostScriptReferences(content: string): boolean {
  return (
    REWRITABLE_FORM.test(content) ||
    LOCAL_HOME_PATH_RE.test(content) ||
    hasFencedAgentsScriptRef(content)
  );
}
