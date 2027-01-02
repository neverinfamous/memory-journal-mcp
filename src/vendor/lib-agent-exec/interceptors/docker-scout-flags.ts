// @ts-nocheck
import type { ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

const DOCKER_SCOUT_SEVERITY_SET: ReadonlySet<string> = new Set(['critical', 'high', 'medium', 'low', 'unspecified']);
const DOCKER_SCOUT_CVE_ID_RE = /^CVE-\d{4}-\d{4,}$/i;
const DOCKER_SCOUT_PKG_TYPE_RE = /^[a-z0-9][a-z0-9._+-]*$/i;
const DOCKER_SCOUT_LIST_SPLIT_RE = /[ ,]+/;
// eslint-disable-next-line no-control-regex -- explicitly reject ASCII control chars and Unicode line separators
const DOCKER_SCOUT_CONTROL_RE = /[\x00-\x1f\x7f\u2028\u2029]/;
const DOCKER_SCOUT_LIST_VALIDATORS: ReadonlyMap<string, (part: string) => boolean> = new Map([
  ['--only-severity', (p: string) => DOCKER_SCOUT_SEVERITY_SET.has(p.toLowerCase())],
  ['--only-cve-id', (p: string) => DOCKER_SCOUT_CVE_ID_RE.test(p)],
  ['--only-package-type', (p: string) => DOCKER_SCOUT_PKG_TYPE_RE.test(p)],
]);
const DOCKER_SCOUT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-o', '--output', '--format', '--org', '--platform', '--env', '--ref',
  '--epss-percentile', '--epss-score', '--only-metric', '--only-package', '--only-stage',
  '--vex-author', '--vex-location', '--file', '--to',
]);

function normalizeDockerScoutListValue(flag: string, rawVal: string): string | null {
  if ((!rawVal.includes(' ') && !rawVal.includes(',,') && !rawVal.startsWith(',') && !rawVal.endsWith(',')) || DOCKER_SCOUT_CONTROL_RE.test(rawVal)) {
    return null;
  }
  const validate = DOCKER_SCOUT_LIST_VALIDATORS.get(flag);
  if (validate === undefined) return null;
  const parts = rawVal.trim().split(DOCKER_SCOUT_LIST_SPLIT_RE).filter(Boolean);
  if (parts.length === 0 || !parts.every(validate)) return null;
  const normalized = parts.join(',');
  return normalized === rawVal ? null : normalized;
}

/**
 * [INTENT]: Restore comma-separated list flags for `docker scout` after PowerShell 5.1 unquoted comma-array joining (`critical,high` -> `critical high`).
 * [SIDE-EFFECT]: Mutates `args` in place, syncs `ctx.payload.args` for command payloads, and logs healing notices to stderr.
 */
export function normalizeDockerScoutListFlags(args: string[], scoutIdx: number, ctx?: ExecutionContext): void {
  const start = scoutIdx >= 0 ? scoutIdx + 1 : 0;
  const syncPayloadArgs = (): void => {
    if (ctx?.payload.type === 'command') ctx.payload.args = args;
  };
  for (let i = start; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (DOCKER_SCOUT_VALUE_FLAGS.has(a)) { i++; continue; }
    if (!a.startsWith('--only-')) continue;
    if (DOCKER_SCOUT_LIST_VALIDATORS.has(a) && i + 1 < args.length) {
      const val = args[i + 1];
      if (val !== undefined) {
        const healed = normalizeDockerScoutListValue(a, val);
        if (healed !== null) {
          args[i + 1] = healed;
          syncPayloadArgs();
          console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Normalizing docker scout ${a} from ${JSON.stringify(val)} to ${JSON.stringify(healed)}... (Frictionless Recovery)${ANSI_RESET}`);
        }
      }
      i++;
      continue;
    }
    const eqIdx = a.indexOf('=');
    if (eqIdx > 0) {
      const flag = a.slice(0, eqIdx);
      if (DOCKER_SCOUT_LIST_VALIDATORS.has(flag)) {
        const val = a.slice(eqIdx + 1);
        const healed = normalizeDockerScoutListValue(flag, val);
        if (healed !== null) {
          args[i] = `${flag}=${healed}`;
          syncPayloadArgs();
          console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Normalizing docker scout ${flag} from ${JSON.stringify(val)} to ${JSON.stringify(healed)}... (Frictionless Recovery)${ANSI_RESET}`);
        }
      }
    }
  }
}
