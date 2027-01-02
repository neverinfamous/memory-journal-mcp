// @ts-nocheck
import { healPathHallucinations } from '../path-argv-healer.js';
import { runMutatingInterceptors } from './mutating-interceptors.js';
import { runStructuralInterceptors } from './structural-interceptors.js';
import { runSystemCommandArms } from './system-command-arms.js';
import { SHELL_NAME_SET, buildSystemCommandContext, resolveInlineCommand, type InlineCommand } from './system-command-context.js';
import { healEvalPayload } from './system-eval-healer.js';
import { rewriteInlineInterpreterScripts } from './system-inline-script.js';
import { blockUnsafePipes } from './system-pipe-guard.js';
import { healFragmentedQuoteArgs, unwrapPackageRunnerShell } from './system-runner-unwrap.js';
import { routeEmbeddedShellTools } from './system-shell-routing.js';
import { extendPayloadTimeouts } from './system-timeouts.js';
import type { ExecutionContext } from './types.js';

const NO_INLINE_COMMAND: InlineCommand = { hasInlineCmd: false, inlineFlag: '', innerCmdStr: '' };

interface DerivedSyncState {
  cmdBasename: string;
  ctxArgsRef: string[];
  ctxArgsSnapshot: string[];
}

function sameArgs(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function syncDerivedArgs(ctx: ExecutionContext, derived: ReturnType<typeof buildSystemCommandContext>, prev: DerivedSyncState): void {
  if (
    ctx.cmdBasename === prev.cmdBasename &&
    ctx.args === prev.ctxArgsRef &&
    sameArgs(ctx.args, prev.ctxArgsSnapshot)
  ) {
    return;
  }
  prev.cmdBasename = ctx.cmdBasename;
  prev.ctxArgsRef = ctx.args;
  prev.ctxArgsSnapshot = [...ctx.args];
  derived.cmdBasename = ctx.cmdBasename;
  derived.cmd = ctx.cmdBasename.toLowerCase();
  derived.args = ctx.args;
  derived.invalidatePositionalArgs();
}

// [INTENT]: Orchestrates quote healing, package-runner unwrapping, eval/shell/timeout/path healing, mutating guards, command arms, structural routing, and inline script rewriting; eval, mutating, command-arm, structural, and pipe guards may exit.
export function systemInterceptor(ctx: ExecutionContext): void {
  const resolvedCwd = ctx.cwd !== undefined && ctx.cwd.length > 0 ? ctx.cwd : undefined;
  healFragmentedQuoteArgs(ctx);
  const precomputedNestedExec = unwrapPackageRunnerShell(ctx);
  healEvalPayload(ctx.payload, resolvedCwd);

  const derived = buildSystemCommandContext(ctx);
  const syncState: DerivedSyncState = {
    cmdBasename: ctx.cmdBasename,
    ctxArgsRef: ctx.args,
    ctxArgsSnapshot: [...ctx.args],
  };
  routeEmbeddedShellTools(derived.payload, resolvedCwd);
  extendPayloadTimeouts(derived, resolvedCwd, precomputedNestedExec);

  healPathHallucinations(ctx);
  syncDerivedArgs(ctx, derived, syncState);

  runMutatingInterceptors(ctx, derived);
  syncDerivedArgs(ctx, derived, syncState);

  runSystemCommandArms(ctx, derived);
  syncDerivedArgs(ctx, derived, syncState);

  blockUnsafePipes(derived);

  const inline = derived.isCommand && SHELL_NAME_SET.has(derived.originalCmd)
    ? resolveInlineCommand(derived.args, derived.cmdBasename)
    : NO_INLINE_COMMAND;
  const preStructCmd = ctx.cmdBasename.toLowerCase();
  let activeDerived = derived;
  runStructuralInterceptors(ctx, derived, inline);
  // [INVARIANT]: Second pass after wsl/wsl.exe unwrapping mirrors primary stages (excluding quote-heal, eval-only heal, and space-command routing).
  if (ctx.payload.type === 'command' && (preStructCmd === 'wsl' || preStructCmd === 'wsl.exe')) {
    const postStructCmd = ctx.cmdBasename.toLowerCase();
    if (postStructCmd !== preStructCmd && postStructCmd !== 'wsl' && postStructCmd !== 'wsl.exe') {
      const uNestedExec = unwrapPackageRunnerShell(ctx);
      const uDerived = buildSystemCommandContext(ctx);
      activeDerived = uDerived;
      const uSync: DerivedSyncState = {
        cmdBasename: ctx.cmdBasename,
        ctxArgsRef: ctx.args,
        ctxArgsSnapshot: [...ctx.args],
      };
      extendPayloadTimeouts(uDerived, resolvedCwd, uNestedExec);
      healPathHallucinations(ctx);
      syncDerivedArgs(ctx, uDerived, uSync);
      runMutatingInterceptors(ctx, uDerived);
      syncDerivedArgs(ctx, uDerived, uSync);
      runSystemCommandArms(ctx, uDerived);
      syncDerivedArgs(ctx, uDerived, uSync);
      blockUnsafePipes(uDerived);
      const uInline = uDerived.isCommand && SHELL_NAME_SET.has(uDerived.originalCmd)
        ? resolveInlineCommand(uDerived.args, uDerived.cmdBasename)
        : NO_INLINE_COMMAND;
      runStructuralInterceptors(ctx, uDerived, uInline);
    }
  }
  rewriteInlineInterpreterScripts(ctx, activeDerived.isCommand, activeDerived.originalCmd);
}
