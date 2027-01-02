// @ts-nocheck
import { AUTONOMOUS_HEALING_MSG } from '../utils.js';
import { guardContainerCommandTarget } from './container-repl-classifier.js';
import { getCaseAwareEnvValue } from './git-add-broad-scan.js';
import type { ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';
import { exitBlockedInterceptor } from './utils.js';

const KUBECTL_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n', '--namespace', '--context', '--kubeconfig', '-l', '--selector',
  '--cluster', '--user', '--server', '-s', '--token', '--username', '--password',
  '--certificate-authority', '--client-certificate', '--client-key', '--tls-server-name',
  '--request-timeout', '-v', '--v', '--vmodule', '-o', '--output', '--as', '--as-group', '--cache-dir',
  '--log-dir', '--log-file', '--log-flush-frequency', '--log-backtrace-at', '--profile', '--profile-output',
]);

export function extractKubectlSubcommand(args: readonly string[]): { subCmd: string; idx: number } | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--') break;
    if (!arg.includes('=') && KUBECTL_GLOBAL_VALUE_FLAGS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return { subCmd: arg, idx: i };
  }
  return undefined;
}

export const KUBECTL_INTERACTIVE_SUBCMDS: ReadonlySet<string> = new Set(['edit', 'attach', 'debug']);
const KUBECTL_FALSY_VAL_RE = /^(?:false|0)$/i;
const INTERACTIVE_EDITOR_BASES: ReadonlySet<string> = new Set(['vi', 'vim', 'nvim', 'nano', 'emacs', 'micro', 'joe', 'pico', 'ed', 'ex', 'view', 'code', 'notepad', 'less', 'more']);
const KUBECTL_EXEC_RUN_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c', '--container', '-n', '--namespace', '--context', '--kubeconfig',
  '--image', '--image-pull-policy', '--env', '--overrides', '--port',
  '--restart', '--serviceaccount', '-l', '--labels', '--annotations',
  '--pod-running-timeout', '-f', '--filename', '-o', '--output',
  '--request-timeout', '-v', '--v', '--user', '--cluster', '--server',
  '-s', '--token', '--as', '--as-group', '--cache-dir', '--requests', '--limits',
]);
const KUBECTL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['c', 'n', 'f', 'o', 'v', 's', 'l']);

function scanKubectlDebugShortFlag(arg: string): { interactive: boolean; consumesNext: boolean } {
  const eqIdx = arg.indexOf('=');
  const head = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
  const eqVal = eqIdx === -1 ? '' : arg.slice(eqIdx + 1);
  for (let j = 1; j < head.length; j++) {
    const ch = head[j] ?? '';
    if (KUBECTL_SHORT_VALUE_CHARS.has(ch)) {
      return { interactive: false, consumesNext: eqIdx === -1 && j === head.length - 1 };
    }
    if (ch !== 'i' && ch !== 't') continue;
    if (eqIdx === -1 || j !== head.length - 1) return { interactive: true, consumesNext: false };
    return { interactive: !KUBECTL_FALSY_VAL_RE.test(eqVal), consumesNext: false };
  }
  return { interactive: false, consumesNext: false };
}

/**
 * [INTENT]: `kubectl debug` only blocks when it attaches (`-i/-t/--stdin/--tty/--attach`); `edit` blocks unless `KUBE_EDITOR` resolves to a non-interactive editor (not in `INTERACTIVE_EDITOR_BASES`); `attach` always blocks.
 * [INVARIANT]: Unknown forms stay blocked (fail-closed).
 */
export function isKubectlInteractiveInvocation(subCmd: string, args: readonly string[], startIdx: number, editorEnv?: Record<string, string>): boolean {
  if (!KUBECTL_INTERACTIVE_SUBCMDS.has(subCmd)) return false;
  if (subCmd === 'edit') {
    const editor = (getCaseAwareEnvValue(editorEnv, 'KUBE_EDITOR') ?? process.env['KUBE_EDITOR'] ?? '').trim();
    let firstToken: string;
    if (editor.startsWith('"') || editor.startsWith("'")) {
      const closeIdx = editor.indexOf(editor[0] ?? '', 1);
      firstToken = closeIdx > 0 ? editor.slice(1, closeIdx) : editor.slice(1);
    } else {
      firstToken = editor.split(/\s+/, 1)[0] ?? '';
    }
    const editorBase = (firstToken.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
    // [INVARIANT]: Only a non-interactive editor command (script/`true`/`sed`) counts; TUI editors still hang.
    return editorBase === '' || INTERACTIVE_EDITOR_BASES.has(editorBase);
  }
  if (subCmd !== 'debug') return true;
  for (let i = startIdx; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') break;
    if (!a.includes('=') && (KUBECTL_GLOBAL_VALUE_FLAGS.has(a) || KUBECTL_EXEC_RUN_VALUE_FLAGS.has(a))) {
      i++;
      continue;
    }
    if (a === '--stdin' || a === '--tty' || a === '--attach') return true;
    if (a.startsWith('--stdin=') || a.startsWith('--tty=') || a.startsWith('--attach=')) {
      if (!KUBECTL_FALSY_VAL_RE.test(a.slice(a.indexOf('=') + 1))) return true;
      continue;
    }
    if (a.startsWith('-') && !a.startsWith('--') && a.length >= 2) {
      const scanned = scanKubectlDebugShortFlag(a);
      if (scanned.interactive) return true;
      if (scanned.consumesNext) i++;
    }
  }
  return false;
}
const KUBECTL_FOLLOW_EQ_FALSY_RE = /^-f=(?:false|0)$/i;
const UNCHANGED_KUBECTL_CLUSTER: { readonly changed: false; readonly nextTok: null; readonly consumesNext: false } = Object.freeze({ changed: false, nextTok: null, consumesNext: false });
const UNCHANGED_CONSUMES_NEXT: { readonly changed: false; readonly nextTok: null; readonly consumesNext: true } = Object.freeze({ changed: false, nextTok: null, consumesNext: true });

function stripFollowFromKubectlShortCluster(arg: string): { readonly changed: boolean; readonly nextTok: string | null; readonly consumesNext: boolean } {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return UNCHANGED_KUBECTL_CLUSTER;
  const eqIdx = arg.indexOf('=');
  const head = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
  const eqVal = eqIdx === -1 ? '' : arg.slice(eqIdx + 1);
  let kept = '';
  let stripped = false;
  for (let j = 1; j < head.length; j++) {
    const ch = head[j] ?? '';
    if (ch !== 'f' && KUBECTL_SHORT_VALUE_CHARS.has(ch)) {
      const consumesNext = eqIdx === -1 && j === head.length - 1;
      if (stripped) return { changed: true, nextTok: `-${kept}${arg.slice(j)}`, consumesNext };
      return consumesNext ? UNCHANGED_CONSUMES_NEXT : UNCHANGED_KUBECTL_CLUSTER;
    }
    if (ch !== 'f') {
      kept += ch;
      continue;
    }
    if (eqIdx !== -1 && j === head.length - 1) {
      if (KUBECTL_FALSY_VAL_RE.test(eqVal)) return UNCHANGED_KUBECTL_CLUSTER;
      return { changed: true, nextTok: kept.length > 0 ? `-${kept}` : null, consumesNext: false };
    }
    stripped = true;
  }
  if (!stripped) return UNCHANGED_KUBECTL_CLUSTER;
  const suffix = eqIdx === -1 ? '' : arg.slice(eqIdx);
  return { changed: true, nextTok: kept.length > 0 ? `-${kept}${suffix}` : null, consumesNext: false };
}

function stripFollowFlag(args: string[], startIdx: number, endIdx: number): { stripped: boolean; removedCount: number } {
  const ops: Array<{ idx: number; next: string | null }> = [];
  for (let i = startIdx; i < endIdx; i++) {
    const a = args[i];
    if (a === undefined) continue;
    const low = a.toLowerCase();
    const isFollowEq = low.startsWith('--follow=');
    if (a === '-f' || a === '--follow' || (isFollowEq && low !== '--follow=false' && low !== '--follow=0') || (a.startsWith('-f=') && !KUBECTL_FOLLOW_EQ_FALSY_RE.test(a))) {
      ops.push({ idx: i, next: null });
      continue;
    }
    if (KUBECTL_SUBCMD_VALUE_FLAGS.has(a) || KUBECTL_GLOBAL_VALUE_FLAGS.has(a)) { i++; continue; }
    const cluster = stripFollowFromKubectlShortCluster(a);
    if (cluster.changed) {
      ops.push({ idx: i, next: cluster.nextTok });
    }
    if (cluster.consumesNext) i++;
  }
  let removedCount = 0;
  for (let k = ops.length - 1; k >= 0; k--) {
    const op = ops[k];
    if (op === undefined) continue;
    if (op.next === null) { args.splice(op.idx, 1); removedCount++; }
    else args[op.idx] = op.next;
  }
  return { stripped: ops.length > 0, removedCount };
}

const KUBECTL_SUBCMD_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-c', '--container', '--since', '--since-time', '--tail', '--limit-bytes',
  '--max-log-requests', '--pod-running-timeout', '-f', '--filename',
]);

function parseKubectlShortCluster(
  arg: string,
  hasStdin: boolean,
  fIsBoolean = false,
): { stripped: boolean; nextTok: string | null; consumesNext: boolean; hasFilenameFlag: boolean } | null {
  if (arg.startsWith('--') || !arg.startsWith('-') || arg.length < 2) return null;
  const eqIdx = arg.indexOf('=');
  const head = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
  const eqVal = eqIdx === -1 ? '' : arg.slice(eqIdx + 1);
  if (head.length < 2) return null;
  let prefix = '';
  let stripped = false;
  for (let j = 1; j < head.length; j++) {
    const ch = head[j] ?? '';
    if (KUBECTL_SHORT_VALUE_CHARS.has(ch) && !(fIsBoolean && ch === 'f')) {
      return {
        stripped,
        nextTok: `-${prefix}${arg.slice(j)}`,
        consumesNext: eqIdx === -1 && j === head.length - 1,
        hasFilenameFlag: ch === 'f',
      };
    }
    const isTtyStrip = ch === 't' || (!hasStdin && ch === 'i');
    if (isTtyStrip && !(eqIdx !== -1 && j === head.length - 1 && KUBECTL_FALSY_VAL_RE.test(eqVal))) {
      stripped = true;
      continue;
    }
    prefix += ch;
  }
  if (!stripped) return null;
  const suffix = eqIdx === -1 ? '' : arg.slice(eqIdx);
  return { stripped: true, nextTok: prefix.length > 0 ? `-${prefix}${suffix}` : null, consumesNext: false, hasFilenameFlag: false };
}

export function scanKubectlExecOrRun(
  args: readonly string[],
  subCmd: string,
  subIdx: number,
  hasStdin: boolean,
  stripTty: boolean,
): { containerCmd?: string; containerCmdArgs: string[]; strippedArgs?: string[] } {
  const ddIdx = args.indexOf('--');
  const endIdx = ddIdx === -1 ? args.length : ddIdx;
  let newArgs: string[] | null = null;
  const postSubPos: Array<{ tok: string; origIdx: number }> = [];
  let stripped = false;
  let hasCommandFlag = false;
  let usedFilenameFlag = false;

  for (let i = 0; i < endIdx; i++) {
    const a = args[i];
    if (a === undefined) continue;
    if (i === subIdx) { newArgs?.push(a); continue; }
    // [INVARIANT]: `kubectl exec -f <file>` omits the pod-name positional, shifting the container command from index 1 to 0.
    const cmdPosIdx = subCmd === 'exec' && usedFilenameFlag ? 0 : 1;
    if (i > subIdx && (subCmd === 'exec' || hasCommandFlag) && postSubPos.length > cmdPosIdx) {
      newArgs?.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = eq === -1 ? a : a.slice(0, eq);
    if (i > subIdx && (key === '-f' || key === '--filename')) usedFilenameFlag = true;
    if (eq === -1 && (KUBECTL_GLOBAL_VALUE_FLAGS.has(a) || KUBECTL_EXEC_RUN_VALUE_FLAGS.has(a))) {
      newArgs?.push(a);
      if (i + 1 < endIdx) { const next = args[++i]; if (next !== undefined) newArgs?.push(next); }
      continue;
    }
    if (key === '--command' && (eq === -1 || a.slice(eq + 1).toLowerCase() === 'true' || a.slice(eq + 1) === '1')) hasCommandFlag = true;
    if (!a.startsWith('-')) {
      newArgs?.push(a);
      if (i > subIdx) postSubPos.push({ tok: a, origIdx: i });
      continue;
    }
    if (stripTty) {
      const low = a.toLowerCase();
      const val = eq === -1 ? '' : low.slice(eq + 1);
      const activeBool = eq === -1 || (val !== 'false' && val !== '0');
      if (((key === '--tty' || key === '-t') && activeBool) || (!hasStdin && (key === '--stdin' || key === '-i') && activeBool)) {
        newArgs ??= args.slice(0, i); stripped = true; continue;
      }
    }
    const cluster = parseKubectlShortCluster(a, stripTty ? hasStdin : true);
    if (cluster !== null) {
      if (stripTty && cluster.stripped) { newArgs ??= args.slice(0, i); stripped = true; }
      if (i > subIdx && cluster.hasFilenameFlag) usedFilenameFlag = true;
      if (cluster.nextTok !== null) newArgs?.push(cluster.nextTok);
      if (cluster.consumesNext && i + 1 < endIdx) { const next = args[++i]; if (next !== undefined) newArgs?.push(next); }
      continue;
    }
    newArgs?.push(a);
  }

  let containerCmd: string | undefined, containerCmdArgs: string[] = [];
  const cmdPosIdx = subCmd === 'exec' && usedFilenameFlag ? 0 : 1;
  if ((subCmd === 'exec' || hasCommandFlag) && postSubPos.length > cmdPosIdx) {
    const cmdPos = postSubPos[cmdPosIdx];
    if (cmdPos !== undefined) {
      containerCmd = cmdPos.tok;
      containerCmdArgs = ddIdx === -1 ? args.slice(cmdPos.origIdx + 1, endIdx) : [...args.slice(cmdPos.origIdx + 1, endIdx), ...args.slice(ddIdx + 1)];
    }
  } else if (ddIdx !== -1 && ddIdx + 1 < args.length) {
    containerCmd = args[ddIdx + 1]; containerCmdArgs = args.slice(ddIdx + 2);
  }
  return {
    ...(containerCmd !== undefined ? { containerCmd } : {}),
    containerCmdArgs,
    ...(stripped && newArgs !== null ? { strippedArgs: ddIdx !== -1 ? [...newArgs, ...args.slice(ddIdx)] : newArgs } : {}),
  };
}

export function extractKubectlContainerTarget(
  args: readonly string[],
  preSub?: { subCmd: string; idx: number },
): { containerCmd: string; containerCmdArgs: string[] } | null {
  const sub = preSub ?? extractKubectlSubcommand(args);
  if (sub === undefined || (sub.subCmd !== 'exec' && sub.subCmd !== 'run')) return null;
  const scanned = scanKubectlExecOrRun(args, sub.subCmd, sub.idx, true, false);
  return scanned.containerCmd !== undefined ? { containerCmd: scanned.containerCmd, containerCmdArgs: scanned.containerCmdArgs } : null;
}

function guardKubectlExecOrRun(args: string[], subCmd: string, subIdx: number, ctx?: ExecutionContext): void {
  const hasStdin = Boolean(ctx?.payload.stdin);
  const scanned = scanKubectlExecOrRun(args, subCmd, subIdx, hasStdin, true);
  if (scanned.strippedArgs !== undefined) {
    args.length = 0;
    args.push(...scanned.strippedArgs);
    if (ctx?.payload.type === 'command') ctx.payload.args = args;
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Stripped interactive TTY flags from 'kubectl ${subCmd}' to prevent hanging... (Frictionless Recovery)${ANSI_RESET}`);
  }
  if (scanned.containerCmd !== undefined) {
    guardContainerCommandTarget(scanned.containerCmd, scanned.containerCmdArgs, hasStdin, `kubectl ${subCmd}`);
  }
}

function hasKubectlExecRunHelpFlag(args: readonly string[], subCmd: string, subIdx: number): boolean {
  let hasCommandFlag = false;
  let usedFilenameFlag = false;
  let postPos = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '-h' || a === '--help') return true;
    if (i === subIdx) continue;
    const eq = a.indexOf('=');
    const key = eq === -1 ? a : a.slice(0, eq);
    if (i > subIdx && (key === '-f' || key === '--filename')) usedFilenameFlag = true;
    const isValFlag = i < subIdx
      ? (eq === -1 && KUBECTL_GLOBAL_VALUE_FLAGS.has(a))
      : (eq === -1 && (KUBECTL_GLOBAL_VALUE_FLAGS.has(a) || KUBECTL_EXEC_RUN_VALUE_FLAGS.has(a)));
    if (isValFlag) { i++; continue; }
    if (i > subIdx && key === '--command' && (eq === -1 || a.slice(eq + 1).toLowerCase() === 'true' || a.slice(eq + 1) === '1')) {
      hasCommandFlag = true;
      continue;
    }
    if (!a.startsWith('-')) {
      postPos++;
      const cmdPosLimit = subCmd === 'exec' && usedFilenameFlag ? 0 : 1;
      if ((subCmd === 'exec' || hasCommandFlag) && postPos > cmdPosLimit) return false;
      continue;
    }
    const cluster = i > subIdx ? parseKubectlShortCluster(a, true) : null;
    if (cluster !== null) {
      if (i > subIdx && cluster.hasFilenameFlag) usedFilenameFlag = true;
      if (cluster.consumesNext) i++;
    }
  }
  return false;
}

export function hasKubectlHelpFlag(args: readonly string[], sub: { subCmd: string; idx: number } | undefined): boolean {
  let hasAnyHelp = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a === '--help' || a === '-h') { hasAnyHelp = true; break; }
  }
  if (!hasAnyHelp) return false;
  if (sub !== undefined && (sub.subCmd === 'exec' || sub.subCmd === 'run')) {
    return hasKubectlExecRunHelpFlag(args, sub.subCmd, sub.idx);
  }
  const isLogs = sub?.subCmd === 'logs';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined || a === '--') break;
    if (a === '--help' || a === '-h') return true;
    const inSub = sub !== undefined && i > sub.idx;
    const isSubVal = inSub && KUBECTL_SUBCMD_VALUE_FLAGS.has(a) && !(isLogs && a === '-f');
    if (!a.includes('=') && (KUBECTL_GLOBAL_VALUE_FLAGS.has(a) || isSubVal)) {
      i++;
    } else if (inSub) {
      const cluster = parseKubectlShortCluster(a, true, isLogs);
      if (cluster !== null && cluster.consumesNext) i++;
    }
  }
  return false;
}

// [BOUNDARY]: Distinguishes `-f` (`--filename` on exec/run vs `--follow` on logs), exits `1` on interactive subcmds, and injects `--tail 1000` on `logs` when no tail/since/limit flag is present.
export function handleKubectlInterception(args: string[], ctx?: ExecutionContext): void {
  const sub = extractKubectlSubcommand(args);
  if (hasKubectlHelpFlag(args, sub)) return;
  if (sub !== undefined && isKubectlInteractiveInvocation(sub.subCmd, args, sub.idx + 1, ctx?.payload.env)) {
    console.error(`\n${ANSI_WARN}   💡 AGENT HINT: 'kubectl ${sub.subCmd}' is highly interactive and will hang. Blocking execution.${ANSI_RESET}\n${AUTONOMOUS_HEALING_MSG}`);
    exitBlockedInterceptor(1);
  }
  if (sub !== undefined && (sub.subCmd === 'exec' || sub.subCmd === 'run')) {
    guardKubectlExecOrRun(args, sub.subCmd, sub.idx, ctx);
    return;
  }
  if (sub?.subCmd !== 'logs') return;

  const syncArgs = (): void => { if (ctx?.payload.type === 'command') ctx.payload.args = args; };
  const startIdx = sub.idx + 1;
  const ddIdx = args.indexOf('--', startIdx);
  const endIdx = ddIdx === -1 ? args.length : ddIdx;
  const { stripped: strippedFollow, removedCount } = stripFollowFlag(args, startIdx, endIdx);
  if (strippedFollow) {
    syncArgs();
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'kubectl logs -f' runs indefinitely and will cause a timeout. Automatically stripping '-f / --follow' flag... (Frictionless Recovery)${ANSI_RESET}`);
  }

  const postEnd = endIdx - removedCount;
  let hasTailOrLimit = false;
  for (let i = startIdx; i < postEnd; i++) {
    const a = args[i] ?? '';
    if (a === '--tail' || a.startsWith('--tail=') || a === '--since' || a.startsWith('--since=') || a === '--since-time' || a.startsWith('--since-time=') || a === '--limit-bytes' || a.startsWith('--limit-bytes=')) {
      hasTailOrLimit = true;
      break;
    }
  }
  if (!hasTailOrLimit) {
    args.splice(startIdx, 0, '--tail', '1000');
    syncArgs();
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: 'kubectl logs' called without a limit. Automatically appending '--tail 1000' to prevent output from exceeding maxBuffer... (Frictionless Recovery)${ANSI_RESET}`);
  }
}
