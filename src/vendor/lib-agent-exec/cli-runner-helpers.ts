// @ts-nocheck
/**
 * [INTENT]: Shared lightweight CLI runner helpers (strict CLI options, exit error, raw payload
 * parse/heal, and fatal JSON issue logging) reused across `bin/agent-exec.ts` and `src/agent-exec.ts`.
 * [BOUNDARY]: Static imports stay limited to `node:path`, `./ansi.js`, and `./cli-loader.js` so
 * `--help` and `--version` cold-start never eagerly load Zod, healers, or telemetry modules.
 */
import path from 'node:path';
import { ANSI_RESET, ANSI_WARN } from './ansi.js';
import { healDiskFileFallback } from './cli-loader.js';

export const STRICT_CLI_OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  json: { type: 'boolean' },
  interceptors: { type: 'string', multiple: true },
  plugin: { type: 'string' },
  payload: { type: 'string', short: 'p' },
  base64: { type: 'string' },
  payloadPath: { type: 'string' },
  'stdin-json': { type: 'boolean' },
  target: { type: 'string', short: 't' },
  cwd: { type: 'string' },
  timeout: { type: 'string' },
  timeoutMs: { type: 'string' },
} as const;

export class CliExitError extends Error {
  constructor(
    message: string,
    public readonly isJson: boolean,
    public readonly silent = false,
    public readonly alreadyLogged = false,
    public readonly preformatted = false,
    public readonly details?: readonly string[],
  ) {
    super(message);
    this.name = 'CliExitError';
  }
}

export const isCliExitError = (err: unknown): err is CliExitError => err instanceof CliExitError;

export interface ParseOrHealRawPayloadOptions {
  payloadContent: string;
  isFileOnDisk: boolean;
  payloadPath: string;
  absPayloadPath: string;
  positionals: string[];
  isJson: boolean;
  hasExplicitPayloadFlag: boolean;
  isStdinJson?: boolean;
  onRawParseContext: (ctx: Record<string, unknown>) => void;
  failCli: (message: string, isJson: boolean, alreadyLogged?: boolean, preformatted?: boolean, details?: readonly string[]) => never;
  onSilentExit: () => never;
}

export async function parseOrHealRawPayload(opts: ParseOrHealRawPayloadOptions): Promise<unknown> {
  const {
    payloadContent,
    isFileOnDisk,
    payloadPath,
    absPayloadPath,
    positionals,
    isJson,
    hasExplicitPayloadFlag,
    isStdinJson = false,
    onRawParseContext,
    failCli,
    onSilentExit,
  } = opts;
  try {
    return JSON.parse(payloadContent);
  } catch (err) {
    const ext = isFileOnDisk ? path.extname(absPayloadPath).toLowerCase() : '';
    const diskFallback = isFileOnDisk && !hasExplicitPayloadFlag
      ? healDiskFileFallback(payloadPath, absPayloadPath, ext, positionals, isJson, (msg) => failCli(msg, isJson), onSilentExit)
      : undefined;
    if (diskFallback !== undefined) return diskFallback;
    if (!isFileOnDisk || ext !== '.json') {
      const { tryHealJsonPayload } = await import('./command-utils.js');
      const healed: unknown = tryHealJsonPayload(payloadContent);
      if (healed !== null && healed !== undefined) {
        console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Malformed JSON payload detected.\n   🛠️ AUTONOMOUS HEALING: Auto-healed malformed JSON payload string... (Frictionless Recovery)${ANSI_RESET}`);
        return healed;
      }
    }
    const rawParseContext: Record<string, unknown> = {
      inputKind: isStdinJson ? 'stdin' : (isFileOnDisk ? 'file' : (payloadPath.trim().startsWith('base64:') ? 'base64' : 'inline')),
      inputLength: payloadContent.length,
      ...(isFileOnDisk ? { fileName: path.basename(absPayloadPath) } : {}),
      inputPreview: payloadContent.slice(0, 160),
    };
    onRawParseContext(rawParseContext);
    const inputLabel = isStdinJson ? 'stdin JSON payload' : (isFileOnDisk ? 'payload file' : 'JSON payload');
    const parseErrMsg = `Invalid JSON in ${inputLabel}: ${err instanceof Error ? err.message : String(err)}`;
    if (isJson) {
      const { recordAgentIssue } = await import('./issue-log.js');
      recordAgentIssue('EXECUTION_ERROR', parseErrMsg, undefined, { rawParseContext });
    }
    return opts.failCli(parseErrMsg, isJson, isJson);
  }
}

export async function recordJsonFatalIssue(
  message: string,
  errPayload: unknown,
  preInterceptorSnapshot: unknown,
): Promise<void> {
  const [{ recordAgentIssue }, { hasPayloadChanged }] = await Promise.all([
    import('./issue-log.js'),
    import('./redaction.js'),
  ]);
  const extra = preInterceptorSnapshot !== undefined && hasPayloadChanged(preInterceptorSnapshot, errPayload)
    ? { preInterceptorPayload: preInterceptorSnapshot }
    : undefined;
  recordAgentIssue('EXECUTION_ERROR', message, errPayload, extra);
}
