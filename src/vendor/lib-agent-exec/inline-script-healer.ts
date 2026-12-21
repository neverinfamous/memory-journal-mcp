// @ts-nocheck
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { classifyShortInlineFlag } from './argv/shell-cli-parsers.js';
import { hasUnsafeNodeOptions } from './environment.js';
import { createCodeScanState, healStrippedSqlTemplateLiterals, stepCodeScanState } from './eval-healer.js';
import { healEvalCodePathHallucinations } from './path-eval-healer.js';
import { ensureSafeTempDir, getScopedTempDirPath } from './path-safety.js';
import { RESOLVER_IMPORT_FLAG, RESOLVER_MODULE_PATH, RESOLVER_MODULE_URL } from './resolver-flag.js';
import { emitInterceptBanner } from './utils.js';
import { ANSI_RESET, ANSI_WARN } from './ansi.js';

export { RESOLVER_IMPORT_FLAG };
let resolverModuleExists: boolean | undefined;
function isResolverModuleAvailable(): boolean {
  resolverModuleExists ??= fs.existsSync(RESOLVER_MODULE_PATH);
  return resolverModuleExists;
}
const CWD_MODULE_RUNTIMES: ReadonlySet<string> = new Set(['node', 'tsx', 'ts-node']);
const TS_EXT_INTERPRETERS: ReadonlySet<string> = new Set(['bun', 'tsx', 'ts-node']);
const SKIP_VALID_FILE_INTERPRETERS: ReadonlySet<string> = new Set(['node', 'tsx', 'ts-node']);
const TEMP_FILES_TO_CLEANUP = new Set<string>();
let exitCleanupRegistered = false;

export function untrackTempScript(filePath: string): void {
  TEMP_FILES_TO_CLEANUP.delete(filePath);
}

function registerTempScriptCleanup(tmpFile: string): void {
  TEMP_FILES_TO_CLEANUP.add(tmpFile);
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once('exit', () => {
    for (const filePath of TEMP_FILES_TO_CLEANUP) {
      try {
        fs.unlinkSync(filePath);
      } catch (err: unknown) {
        const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
        if (code !== 'ENOENT') {
          console.error(`⚠️ Inline temp script cleanup error (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  });
}

const JS_INLINE_FLAGS: ReadonlySet<string> = new Set(['-e', '--eval', '-p', '--print']);
const PY_INLINE_FLAGS: ReadonlySet<string> = new Set(['-c', '--command']);

const INTERPRETER_INLINE_FLAGS: Record<string, ReadonlySet<string>> = {
  node: JS_INLINE_FLAGS,
  bun: JS_INLINE_FLAGS,
  tsx: JS_INLINE_FLAGS,
  'ts-node': JS_INLINE_FLAGS,
  python: PY_INLINE_FLAGS,
  python3: PY_INLINE_FLAGS,
};

const NODE_VAL_FLAG_SET: ReadonlySet<string> = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '-C', '--conditions', '--input-type', '--env-file', '--env-file-if-exists',
  '--title', '--diagnostic-dir', '--icu-data-dir', '--redirect-warnings',
  '--report-directory', '--report-filename', '--report-signal',
  '--dns-result-order', '--disable-warning', '--max-http-header-size',
  '--max-old-space-size', '--heapsnapshot-signal', '--heapsnapshot-near-heap-limit',
  '--max-semi-space-size', '--cpu-prof-interval', '--openssl-config',
  '--watch-path', '--experimental-policy', '--policy-integrity',
]);
const BUN_VAL_FLAG_SET: ReadonlySet<string> = new Set([
  '-r', '--preload', '--conditions', '--env-file', '--cwd', '--config', '-c',
  '--filter', '--port', '--shell', '--elide-lines', '--define', '-L',
  '--main-fields', '--extension-order', '--jsx', '--jsx-factory', '--jsx-fragment',
  '--jsx-import-source', '--user-agent',
]);
const TSX_VAL_FLAG_SET: ReadonlySet<string> = new Set(['-r', '--require', '--import', '--tsconfig', '--conditions', '--env-file']);
const TSNODE_VAL_FLAG_SET: ReadonlySet<string> = new Set(['-r', '--require', '-P', '--project', '-O', '--compiler-options']);
const PY_VAL_FLAG_SET: ReadonlySet<string> = new Set(['-W', '-X']);

const INTERPRETER_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  node: NODE_VAL_FLAG_SET,
  bun: BUN_VAL_FLAG_SET,
  tsx: TSX_VAL_FLAG_SET,
  'ts-node': TSNODE_VAL_FLAG_SET,
  python: PY_VAL_FLAG_SET,
  python3: PY_VAL_FLAG_SET,
};

export interface InlineScriptDetails {
  flagIdx: number;
  isPrint: boolean;
  isAttachedEq: boolean;
  attachedPrefix?: string;
  scriptContent: string;
  inputType: 'module' | 'commonjs' | null;
  stripIndices: number[];
}

function findStringRawEndIdx(code: string, startIdx: number): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let k = startIdx; k < code.length; k++) {
    const c = code[k];
    if (c === '(') parenDepth++;
    else if (c === ')') {
      if (parenDepth === 0) return k;
      parenDepth--;
    } else if (c === '[') bracketDepth++;
    else if (c === ']') {
      if (bracketDepth === 0) return k;
      bracketDepth--;
    } else if (c === '{') braceDepth++;
    else if (c === '}') {
      if (braceDepth === 0) return k;
      braceDepth--;
    } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && (c === ',' || c === ';' || c === '\n' || c === '\r')) {
      return k;
    }
  }
  return code.length;
}

const PREV_IDENT_RE = /[A-Za-z0-9_$.]/;
const STRING_RAW_PATH_START_RE = /(?:[a-zA-Z]:[/\\]|[/\\]|\.\.?[/\\])/y;
const STRING_RAW_ESCAPE_RE = /(?<!\\)(\\*)(`|\$\{)/g;
const STRING_RAW_JUMP_RE = /[{}'"`/]|String\.raw/g;

function tryHealStringRawAt(code: string, idx: number): { startIdx: number; endIdx: number; literal: string } | null {
  if (idx > 0 && PREV_IDENT_RE.test(code[idx - 1] ?? '')) return null;
  const startIdx = idx + 10;
  STRING_RAW_PATH_START_RE.lastIndex = startIdx;
  if (!STRING_RAW_PATH_START_RE.test(code)) {
    return null;
  }
  const endIdx = findStringRawEndIdx(code, startIdx);
  if (endIdx <= startIdx) return null;
  const rawBody = code.slice(startIdx, endIdx)
    .replace(STRING_RAW_ESCAPE_RE, (_m, slashes: string, tok: string) => (slashes.length % 2 === 1 ? `${slashes}${tok}` : `${slashes}\\${tok}`));
  let trailingSlashes = 0;
  for (let k = rawBody.length - 1; k >= 0 && rawBody[k] === '\\'; k--) trailingSlashes++;
  const safeBody = trailingSlashes % 2 === 1 ? `${rawBody.slice(0, -1)}\${'\\\\'}` : rawBody;
  return { startIdx, endIdx, literal: `\`${safeBody}\`` };
}

// [INTENT]: Restores backtick template literals on String.raw`...` path expressions stripped by PowerShell double-quoting (e.g. String.rawC:\path\file -> String.raw`C:\path\file`).
export function healStrippedStringRawLiterals(code: string, deferredLogs?: string[]): string {
  if (!code.includes('String.raw')) return code;
  let result = '';
  let lastCopied = 0;
  let healedCount = 0;
  const scanState = createCodeScanState();
  STRING_RAW_JUMP_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = STRING_RAW_JUMP_RE.exec(code)) !== null) {
    const i = m.index;
    const nextScanIdx = stepCodeScanState(code, i, scanState);
    if (nextScanIdx !== null) {
      STRING_RAW_JUMP_RE.lastIndex = nextScanIdx + 1;
      continue;
    }
    if (m[0] !== 'String.raw') continue;
    const healed = tryHealStringRawAt(code, i);
    if (healed === null) continue;
    result += `${code.slice(lastCopied, healed.startIdx)}${healed.literal}`;
    lastCopied = healed.endIdx;
    STRING_RAW_JUMP_RE.lastIndex = healed.endIdx;
    healedCount++;
  }

  if (healedCount === 0) return code;

  result += code.slice(lastCopied);
  const banner = `\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected unquoted String.raw path from PowerShell backtick stripping. Restoring template literal... (Frictionless Recovery)${ANSI_RESET}`;
  if (deferredLogs !== undefined) deferredLogs.push(banner);
  else console.error(banner);
  return result;
}

export function buildCwdNodeModulePaths(cwd: string, existingNodePath?: string): string {
  const paths: string[] = [];
  const seen = new Set<string>();
  let current = path.resolve(cwd);
  while (true) {
    const candidate = path.join(current, 'node_modules');
    if (!seen.has(candidate)) {
      seen.add(candidate);
      paths.push(candidate);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  if (typeof existingNodePath === 'string' && existingNodePath.length > 0) {
    for (const entry of existingNodePath.split(path.delimiter)) {
      const trimmed = entry.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        paths.push(trimmed);
      }
    }
  }

  return paths.join(path.delimiter);
}

function readEnvCaseInsensitive(source: Record<string, string | undefined> | undefined, key: string): string | undefined {
  if (source === undefined) return undefined;
  if (source[key] !== undefined) return source[key];
  // [INVARIANT]: process.env is natively case-insensitive on Win32 and must never fall through to for..in + Object.hasOwn.
  if (process.platform !== 'win32' || source === process.env) return undefined;
  const upper = key.toUpperCase();
  for (const k in source) {
    if (!Object.hasOwn(source, k)) continue;
    const v = source[k];
    if (v !== undefined && k.toUpperCase() === upper) return v;
  }
  return undefined;
}

// [SIDE-EFFECT]: Populates NODE_PATH (and Node's synchronous registerHooks preload for ESM/relative specifiers) so temp scripts in os.tmpdir() resolve workspace packages cleanly.
export function configureCwdModuleResolution(
  envOverrides: Record<string, string>,
  cwd: string,
  interpreterName: string,
  target?: string,
  payloadEnv?: Record<string, string | undefined>
): void {
  if (target === 'wsl2') {
    return;
  }

  const baseNodePath =
    readEnvCaseInsensitive(envOverrides, 'NODE_PATH') ??
    readEnvCaseInsensitive(process.env, 'NODE_PATH');
  envOverrides['NODE_PATH'] = buildCwdNodeModulePaths(cwd, baseNodePath);

  if (CWD_MODULE_RUNTIMES.has(interpreterName.toLowerCase()) && isResolverModuleAvailable()) {
    envOverrides['AGENT_EXEC_INLINE_CWD'] = path.resolve(cwd);
    let baseNodeOptions = readEnvCaseInsensitive(envOverrides, 'NODE_OPTIONS');
    if (baseNodeOptions === undefined) {
      const rawPayloadNodeOptions = readEnvCaseInsensitive(payloadEnv, 'NODE_OPTIONS');
      if (rawPayloadNodeOptions !== undefined && !hasUnsafeNodeOptions(rawPayloadNodeOptions)) {
        baseNodeOptions = rawPayloadNodeOptions;
      } else {
        const rawHostNodeOptions = readEnvCaseInsensitive(process.env, 'NODE_OPTIONS');
        baseNodeOptions = rawHostNodeOptions !== undefined && !hasUnsafeNodeOptions(rawHostNodeOptions, RESOLVER_IMPORT_FLAG)
          ? rawHostNodeOptions
          : '';
      }
    }
    const trimmed = baseNodeOptions.trim();
    envOverrides['NODE_OPTIONS'] = trimmed.includes(RESOLVER_MODULE_URL)
      ? trimmed
      : (trimmed.length > 0 ? `${trimmed} ${RESOLVER_IMPORT_FLAG}` : RESOLVER_IMPORT_FLAG);
  }
}

function findInlineEqFlag(allowed: ReadonlySet<string>, arg: string): string | undefined {
  if (!arg.startsWith('--')) return undefined;
  const eqIdx = arg.indexOf('=');
  if (eqIdx <= 2) return undefined;
  const flag = arg.slice(0, eqIdx);
  return allowed.has(flag) ? flag : undefined;
}

function parseNodeInputTypeFlag(arg: string, nextArg: string | undefined): { value: 'module' | 'commonjs'; consumesNext: boolean } | null {
  if (arg.startsWith('--input-type=')) {
    const val = arg.slice('--input-type='.length).toLowerCase();
    return val === 'module' || val === 'commonjs' ? { value: val, consumesNext: false } : null;
  }
  if (arg === '--input-type') {
    const nextVal = nextArg?.toLowerCase();
    return nextVal === 'module' || nextVal === 'commonjs' ? { value: nextVal, consumesNext: true } : null;
  }
  return null;
}

export function getInlineScriptDetails(interpreter: string, args: readonly string[]): InlineScriptDetails | null {
  const lower = interpreter.toLowerCase();
  const allowed = Object.hasOwn(INTERPRETER_INLINE_FLAGS, lower) ? INTERPRETER_INLINE_FLAGS[lower] : undefined;
  if (allowed === undefined || args.length === 0) {
    return null;
  }
  const valueFlags = Object.hasOwn(INTERPRETER_VALUE_FLAGS, lower) ? INTERPRETER_VALUE_FLAGS[lower] : undefined;
  let inputType: 'module' | 'commonjs' | null = null;
  let stripIndices: number[] | null = null;
  let foundFlagIdx = -1;
  let isPrint = false;
  let isAttachedEq = false;
  let attachedPrefix: string | undefined;
  let scriptContent: string | null = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined || arg === '--') break;

    if (foundFlagIdx === -1) {
      const shortInline = !allowed.has(arg) ? classifyShortInlineFlag(lower, arg) : null;
      if (allowed.has(arg) || shortInline !== null) {
        if (shortInline?.attachedCode !== undefined) {
          foundFlagIdx = i;
          isPrint = false;
          isAttachedEq = true;
          attachedPrefix = shortInline.attachedPrefix;
          scriptContent = shortInline.attachedCode;
          continue;
        }
        const candidate = args[i + 1];
        if (candidate === undefined) return null;
        foundFlagIdx = i;
        attachedPrefix = shortInline?.attachedPrefix;
        isPrint = shortInline !== null ? shortInline.isPrint : (arg === '-p' || arg === '--print');
        scriptContent = candidate;
        i++;
        continue;
      }
      const eqFlag = findInlineEqFlag(allowed, arg);
      if (eqFlag !== undefined) {
        foundFlagIdx = i;
        isPrint = eqFlag === '-p' || eqFlag === '--print';
        isAttachedEq = true;
        scriptContent = arg.slice(eqFlag.length + 1);
        continue;
      }
    }

    if (lower === 'node') {
      const inputTypeMatch = parseNodeInputTypeFlag(arg, args[i + 1]);
      if (inputTypeMatch !== null) {
        inputType = inputTypeMatch.value;
        if (inputTypeMatch.consumesNext) {
          (stripIndices ??= []).push(i, i + 1);
          i++;
        } else {
          (stripIndices ??= []).push(i);
        }
        continue;
      }
    }

    if (!arg.startsWith('-')) break;
    if (valueFlags !== undefined && valueFlags.has(arg) && i + 1 < args.length) i++;
  }

  return foundFlagIdx !== -1 && scriptContent !== null
    ? {
        flagIdx: foundFlagIdx,
        isPrint,
        isAttachedEq,
        ...(attachedPrefix !== undefined ? { attachedPrefix } : {}),
        scriptContent,
        inputType,
        stripIndices: stripIndices ?? [],
      }
    : null;
}

function prependPythonSysPath(scriptContent: string): string {
  const lines = scriptContent.split('\n');
  let insertIdx = 0;
  let inFutureParens = false;
  let inFutureContinuation = false;
  let inDocstring: string | null = null;
  let pastHeader = false;
  while (insertIdx < lines.length) {
    const trimmed = (lines[insertIdx] ?? '').trim();
    if (inDocstring !== null) {
      if (trimmed.includes(inDocstring)) inDocstring = null;
      insertIdx++;
      continue;
    }
    if (inFutureParens) {
      if (trimmed.includes(')')) inFutureParens = false;
      insertIdx++;
      continue;
    }
    if (inFutureContinuation) {
      inFutureContinuation = trimmed.endsWith('\\');
      insertIdx++;
      continue;
    }
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      insertIdx++;
      continue;
    }
    if (!pastHeader && (trimmed.startsWith('"""') || trimmed.startsWith("'''"))) {
      const q = trimmed.slice(0, 3);
      if (trimmed.indexOf(q, 3) === -1) inDocstring = q;
      pastHeader = true;
      insertIdx++;
      continue;
    }
    if (/^from\s+__future__\s+import\b/.test(trimmed)) {
      if (trimmed.includes('(') && !trimmed.includes(')')) inFutureParens = true;
      else if (trimmed.endsWith('\\')) inFutureContinuation = true;
      pastHeader = true;
      insertIdx++;
      continue;
    }
    break;
  }
  const injectLine = "import sys; sys.path.insert(0, '')";
  return [...lines.slice(0, insertIdx), injectLine, ...lines.slice(insertIdx)].join('\n');
}

export function rewriteInlineScriptToTempFile(params: {
  interpreterName: string;
  args: string[];
  envOverrides: Record<string, string>;
  cwd: string;
  skipHostProbe?: boolean;
  target?: 'windows' | 'wsl2';
  payloadEnv?: Record<string, string | undefined>;
  startIdx?: number;
  onSync?: () => void;
}): string | null {
  const { interpreterName, args, envOverrides, cwd, skipHostProbe = false, target, payloadEnv, startIdx = 0, onSync } = params;
  const subArgs = startIdx > 0 ? args.slice(startIdx) : args;
  const details = getInlineScriptDetails(interpreterName, subArgs);
  if (details === null) {
    return null;
  }

  const { flagIdx, isPrint, isAttachedEq, attachedPrefix, scriptContent, inputType, stripIndices } = details;
  emitInterceptBanner(`\n   💡 AGENT INTERCEPT: Transparently rewriting inline ${interpreterName} script to a temporary file execution to avoid quoting bugs... (Frictionless Recovery)`);

  const lowerInterp = interpreterName.toLowerCase();
  const ext = lowerInterp.startsWith('python')
    ? 'py'
    : (TS_EXT_INTERPRETERS.has(lowerInterp)
      ? 'ts'
      : (inputType === 'module' ? 'mjs' : (inputType === 'commonjs' ? 'cjs' : 'js')));

  const scratchDir = getScopedTempDirPath('agent-exec-scratch');
  ensureSafeTempDir(scratchDir);
  const tmpFile = path.join(
    scratchDir,
    `.agent_inline_script_${Date.now()}_${crypto.randomUUID()}.${ext}`
  );

  const skipValidFileRewrite = target !== 'wsl2' && SKIP_VALID_FILE_INTERPRETERS.has(lowerInterp);
  const deferredLogs: string[] = [];
  const pathCheckedContent = skipHostProbe
    ? scriptContent
    : healEvalCodePathHallucinations(scriptContent, cwd, target, { skipValidFileRewrite, interpreter: lowerInterp, deferredLogs });
  let fileContent = lowerInterp.startsWith('python')
    ? prependPythonSysPath(pathCheckedContent)
    : healStrippedStringRawLiterals(
        healStrippedSqlTemplateLiterals(pathCheckedContent, deferredLogs),
        deferredLogs,
      );

  if (isPrint) {
    fileContent = `try {\n  const __res = eval(${JSON.stringify(fileContent)});\n  if (__res !== undefined) console.log(__res);\n} catch (__err) {\n  if (!(__err instanceof SyntaxError)) throw __err;\n  ${fileContent}\n}\n`;
  }

  if (!skipHostProbe && !lowerInterp.startsWith('python')) {
    configureCwdModuleResolution(envOverrides, cwd, lowerInterp, target, payloadEnv);
  }

  fs.writeFileSync(tmpFile, fileContent, { flag: 'wx', mode: 0o600 });
  registerTempScriptCleanup(tmpFile);

  const absFlagIdx = startIdx + flagIdx;
  const flagSpan = isAttachedEq ? 1 : 2;
  const sortedStrip = [...stripIndices]
    .map(idx => startIdx + idx)
    .sort((a, b) => b - a);
  for (const absStripIdx of sortedStrip) {
    if (absStripIdx >= absFlagIdx + flagSpan) {
      args.splice(absStripIdx, 1);
    }
  }
  if (attachedPrefix !== undefined) args.splice(absFlagIdx, flagSpan, attachedPrefix, tmpFile);
  else args.splice(absFlagIdx, flagSpan, tmpFile);
  for (const absStripIdx of sortedStrip) {
    if (absStripIdx < absFlagIdx) {
      args.splice(absStripIdx, 1);
    }
  }
  onSync?.();
  for (const line of deferredLogs) console.error(line);

  return tmpFile;
}
