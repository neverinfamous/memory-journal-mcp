// @ts-nocheck
import { encodeInlinePwshInvocation, guardDirectCommandMode } from './repl-command-guards.js';
import { scanExtractedScriptBody } from './repl-script-scanner.js';
import type { ExecutionContext } from './types.js';

/** [INVARIANT]: Run direct-command guard and scanExtractedScriptBody before encodeInlinePwshInvocation, which base64-encodes -Command payloads. */
export function replTuiInterceptor(ctx: ExecutionContext): void {
  guardDirectCommandMode(ctx);
  scanExtractedScriptBody(ctx);
  encodeInlinePwshInvocation(ctx);
}
