// @ts-nocheck
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

const DANGEROUS_CORE_CONFIG_NAMES: ReadonlySet<string> = new Set([
  'hookspath', 'fsmonitor', 'sshcommand', 'gitproxy',
  'alternaterefscommand', 'askpass', 'editor', 'pager',
]);

// eslint-disable-next-line no-control-regex -- intentionally strips C0/C1/bidi control characters from diagnostic labels
const GIT_DIAG_CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;
const CLONE_SHORT_OTHER_VAL_RE = /^[obju]$/;

export function sanitizeGitDiagLabel(raw: string): string {
  return raw.replace(GIT_DIAG_CTRL_RE, ' ');
}

export function stripWrappingQuotes(token: string): string {
  return (token.startsWith('"') && token.endsWith('"') && token.length >= 2) || (token.startsWith("'") && token.endsWith("'") && token.length >= 2)
    ? token.slice(1, -1)
    : token;
}

export function findConfigEqualsIndex(val: string): number {
  let inQuotes = false;
  for (let i = 0; i < val.length; i++) {
    const ch = val[i];
    if (ch === '\\' && inQuotes) { i += 1; continue; }
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === '=' && !inQuotes) return i;
  }
  return -1;
}

function isDangerousGitConfigKey(rawKey: string): boolean {
  if (rawKey.includes('\0') || rawKey.includes('\r') || rawKey.includes('\n')) return true;
  const firstDot = rawKey.indexOf('.');
  const lastDot = rawKey.lastIndexOf('.');
  if (firstDot <= 0 || lastDot === rawKey.length - 1) return false;
  const section = rawKey.slice(0, firstDot).trim().toLowerCase();
  const name = rawKey.slice(lastDot + 1).trim().toLowerCase();
  const hasSub = lastDot > firstDot;
  const sub = hasSub ? stripWrappingQuotes(rawKey.slice(firstDot + 1, lastDot).trim()).toLowerCase() : '';
  if (section === 'alias' || section === 'pager' || section === 'uploadpack' || section === 'receivepack') return true;
  if (section === 'core') return DANGEROUS_CORE_CONFIG_NAMES.has(name);
  if (section === 'sequence') return name === 'editor';
  if (section === 'credential') return name === 'helper';
  if (section === 'gpg') return name === 'program' || name === 'defaultkeycommand';
  if (section === 'sendemail') return name === 'sendmailcmd';
  if (section === 'difftool' || section === 'mergetool' || section === 'browser' || section === 'man') return name === 'cmd' || name === 'path';
  if (section === 'web') return name === 'browser';
  if (section === 'tar' && hasSub) return name === 'command';
  if (section === 'trailer' && hasSub) return name === 'cmd';
  if (section === 'include') return name === 'path';
  if (section === 'includeif') return hasSub && name === 'path';
  if (section === 'diff') return name === 'external' || (hasSub && (name === 'command' || name === 'textconv'));
  if (section === 'merge') return hasSub && name === 'driver';
  if (section === 'remote') return hasSub && (name === 'uploadpack' || name === 'receivepack' || name === 'proxycommand' || name === 'vcs');
  if (section === 'filter') return hasSub && (name === 'clean' || name === 'smudge' || name === 'process');
  if (section === 'submodule' && hasSub && name === 'update') return true;
  if (section === 'protocol') return name === 'allow' && (!hasSub || sub === 'ext' || sub === 'file');
  return false;
}

function blockIfDangerousGitConfigKey(rawKey: string): void {
  if (!isDangerousGitConfigKey(rawKey)) return;
  const safeLabel = sanitizeGitDiagLabel(rawKey);
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Blocked unsafe inline git config '-c ${safeLabel}' (cannot override aliases, hooks, fsmonitor, sshCommand, or credential helpers).${ANSI_RESET}`);
  process.exit(1);
}

/**
 * [INTENT]: Return true only for benign top-level `-c core.pager=cat` or `-c core.pager=` overrides
 * so non-interactive paging attempts heal cleanly while arbitrary pager commands remain hard-blocked.
 */
export function isBenignNoPagerConfigVal(configVal: string): boolean {
  const strippedVal = stripWrappingQuotes(configVal);
  if (strippedVal.includes('\0') || strippedVal.includes('\r') || strippedVal.includes('\n')) return false;
  const firstEqIdx = strippedVal.indexOf('=');
  if (firstEqIdx === -1 || firstEqIdx !== findConfigEqualsIndex(strippedVal)) return false;
  const rawKey = stripWrappingQuotes(strippedVal.slice(0, firstEqIdx).trim());
  const firstDot = rawKey.indexOf('.');
  const lastDot = rawKey.lastIndexOf('.');
  if (firstDot <= 0 || firstDot !== lastDot || lastDot === rawKey.length - 1) return false;
  if (rawKey.slice(0, firstDot).trim().toLowerCase() !== 'core') return false;
  if (rawKey.slice(lastDot + 1).trim().toLowerCase() !== 'pager') return false;
  const rawVal = stripWrappingQuotes(strippedVal.slice(firstEqIdx + 1).trim()).toLowerCase();
  return rawVal === '' || rawVal === 'cat';
}

export function assertValidGitConfigVal(configVal: string, fromConfigEnv = false): void {
  const strippedVal = stripWrappingQuotes(configVal);
  const firstEqIdx = strippedVal.indexOf('=');
  const firstKey = stripWrappingQuotes((firstEqIdx === -1 ? strippedVal : strippedVal.slice(0, firstEqIdx)).trim());
  blockIfDangerousGitConfigKey(firstKey);
  const quoteEqIdx = findConfigEqualsIndex(strippedVal);
  if (quoteEqIdx !== firstEqIdx) {
    const quoteKey = stripWrappingQuotes((quoteEqIdx === -1 ? strippedVal : strippedVal.slice(0, quoteEqIdx)).trim());
    blockIfDangerousGitConfigKey(quoteKey);
  }
  if (fromConfigEnv) {
    // [INVARIANT]: Git's `--config-env=<key>=<ENV>` splits on the last `=` (`strrchr`), allowing `=` inside subsections.
    const lastEqIdx = strippedVal.lastIndexOf('=');
    if (lastEqIdx !== -1 && lastEqIdx !== firstEqIdx && lastEqIdx !== quoteEqIdx) {
      const lastKey = stripWrappingQuotes(strippedVal.slice(0, lastEqIdx).trim());
      blockIfDangerousGitConfigKey(lastKey);
    }
  }
}

export function extractCloneInlineConfig(args: readonly string[], idx: number): { val: string | undefined; consumedNext: boolean } | null {
  const a = args[idx] ?? '';
  const eqIdx = a.indexOf('=');
  const flagPart = eqIdx === -1 ? a : a.slice(0, eqIdx);
  if (a === '-c' || (flagPart.startsWith('--co') && '--config'.startsWith(flagPart))) {
    return { val: eqIdx !== -1 ? a.slice(eqIdx + 1) : args[idx + 1], consumedNext: eqIdx === -1 };
  }
  if (!a.startsWith('-') || a.startsWith('--') || a.length < 2) return null;
  for (let k = 1; k < a.length; k++) {
    const ch = a.charAt(k);
    if (CLONE_SHORT_OTHER_VAL_RE.test(ch)) return null;
    if (ch === 'c') {
      return k + 1 < a.length
        ? { val: a.slice(k + 1), consumedNext: false }
        : { val: args[idx + 1], consumedNext: true };
    }
  }
  return null;
}
