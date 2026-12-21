// @ts-nocheck
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyTemplateOverride,
  convertToWindowsPath,
  convertToWslPath,
  isCmd,
  isPwsh,
} from './command-utils.js';
import {
  hasTopLevelReturn,
  healStrippedSqlTemplateLiterals,
  resolveEvalExecutionTarget,
  wrapCodeInAsyncIife,
} from './eval-healer.js';
import {
  configureCwdModuleResolution,
  healStrippedStringRawLiterals,
} from './inline-script-healer.js';
import { healEvalCodePathHallucinations } from './path-eval-healer.js';
import { ensureSafeTempDir, getScopedTempDirPath, hasUnsafeWin32PathSyntax } from './path-safety.js';
import { buildNonCodeSpans, findSpanContaining, isIndexInSpans, replaceOutsideQuotes } from './quote-spans.js';
import type { ExecPayload } from './schema.js';
import { resolveAgentScriptFallback } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from './ansi.js';

const PIPE_EXEMPT_TOOLS = new Set([
  'rg', 'rg.exe', 'grep', 'grep.exe', 'egrep', 'egrep.exe', 'fgrep', 'fgrep.exe',
  'cat', 'cat.exe', 'ls', 'ls.exe', 'dir', 'dir.exe', 'rm', 'rm.exe', 'cp', 'cp.exe',
  'mv', 'mv.exe', 'head', 'head.exe', 'tail', 'tail.exe', 'awk', 'awk.exe', 'sed', 'sed.exe', 'jq', 'jq.exe', 'yq', 'yq.exe',
]);
const PIPE_DATA_PREV_FLAGS = new Set([
  '-m', '--message', '--msg', '-e', '--eval', '--regexp', '-c', '-command', '/c', '-p', '--print',
  '--history', '--summary', '--reason', '--pattern', '-f', '-F', '--file', '-b', '--body', '-t', '--title', '-n', '--notes', '--query', '-q', '--filter',
]);

const PIPE_OPERATOR_ARGS: ReadonlySet<string> = new Set(['&&', '||', '|', '>']);

export function rejectUnsafePosixPipes(payload: ExecPayload, isJson: boolean, exitWithError: (message: string) => never, precomputedCmdBase?: string, onSilentExit?: () => never): void {
  const bypassAllowed = payload.bypassInterceptors === true && process.env['AGENT_EXEC_ALLOW_BYPASS'] === '1';
  if (process.platform !== 'win32' || payload.target === 'wsl2' || bypassAllowed) return;
  const cmdBase = payload.type === 'command' ? (precomputedCmdBase ?? path.basename(payload.command).toLowerCase()) : '';
  if (isCmd(cmdBase)) return;
  const hasPipeCommand = payload.type === 'command' && payload.command.includes(' ') && (
    payload.command.includes(' && ') || payload.command.includes(' || ') ||
    payload.command.includes(' | ') || payload.command.includes(' > ')
  );
  const args = payload.args ?? [];
  let hasPipeArg = false;
  if (!PIPE_EXEMPT_TOOLS.has(cmdBase)) {
    for (let idx = 0; idx < args.length; idx++) {
      const a = args[idx];
      if (a === undefined || a.length === 0) continue;
      const first = a.charCodeAt(0);
      const last = a.charCodeAt(a.length - 1);
      if (a.length > 2 && first > 32 && last > 32) continue;
      const trimmed = first <= 32 || last <= 32 ? a.trim() : a;
      if (!PIPE_OPERATOR_ARGS.has(trimmed)) continue;
      const prev = idx > 0 ? args[idx - 1]?.toLowerCase() : undefined;
      if (prev === undefined || !PIPE_DATA_PREV_FLAGS.has(prev)) { hasPipeArg = true; break; }
    }
  }
  if (!hasPipeCommand && !hasPipeArg) return;
  if (isJson) {
    exitWithError(`Native PowerShell does NOT support '&&', '||', or POSIX pipelines. You MUST use "target": "wsl2" in your JSON payload to execute POSIX shell pipelines.`);
  }
  console.error(`\n   ${ANSI_WARN}🛠️ AUTONOMOUS HEALING: Native PowerShell does NOT support '&&', '||', or POSIX pipelines. You MUST use "target": "wsl2" in your JSON payload to execute POSIX shell pipelines.${ANSI_RESET}`);
  if (onSilentExit !== undefined) onSilentExit(); process.exit(1);
}

export interface BuiltPayloadCommand {
  cmd: string;
  args: string[];
  tempScriptPath: string | null;
}

const SCRIPT_INTERPRETER_ALIASES: Readonly<Record<string, string>> = {
  ts: 'bun',
  typescript: 'bun',
  js: 'node',
  javascript: 'node',
  nodejs: 'node',
  py: 'python',
  ps1: 'pwsh',
  bat: 'cmd.exe',
  sh: 'bash',
};

const tempPayloadScripts = new Set<string>();
let tempCleanupRegistered = false;

export function untrackTempPayloadScript(filePath: string): void {
  tempPayloadScripts.delete(filePath);
}

function trackTempPayloadScript(filePath: string): void {
  tempPayloadScripts.add(filePath);
  if (tempCleanupRegistered) return;
  tempCleanupRegistered = true;
  process.once('exit', () => {
    for (const p of tempPayloadScripts) {
      try {
        fs.unlinkSync(p);
      } catch (err: unknown) {
        const code = err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
        if (code !== 'ENOENT') {
          console.error(`⚠️ Temp payload script cleanup error (${p}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    tempPayloadScripts.clear();
  });
}

function resolveInterpreterAlias(rawInterpreter: string): string {
  const key = rawInterpreter.toLowerCase();
  return Object.hasOwn(SCRIPT_INTERPRETER_ALIASES, key)
    ? (SCRIPT_INTERPRETER_ALIASES[key] ?? rawInterpreter)
    : rawInterpreter;
}

const SCRIPT_EXT_INTERPRETERS: Readonly<Record<string, string>> = {
  '.py': 'python',
  '.js': 'node',
  '.mjs': 'node',
  '.ts': 'bun',
  '.sh': 'bash',
  '.ps1': 'pwsh',
  '.bat': 'cmd.exe',
  '.cmd': 'cmd.exe',
};

function inferScriptInterpreter(scriptFile: string): string {
  const ext = path.extname(scriptFile).toLowerCase();
  return Object.hasOwn(SCRIPT_EXT_INTERPRETERS, ext)
    ? (SCRIPT_EXT_INTERPRETERS[ext] ?? 'bun')
    : 'bun';
}

function formatScriptArgs(localCmd: string, scriptPath: string, rawArgs: readonly string[] | undefined): string[] {
  const normalizedScript = scriptPath.replace(/\\/g, '/');
  const cmdBase = path.basename(localCmd);
  const tail = rawArgs ?? [];
  if (isPwsh(cmdBase)) {
    return ['-ExecutionPolicy', 'Bypass', '-NonInteractive', '-NoProfile', '-File', normalizedScript, ...tail];
  }
  if (isCmd(cmdBase)) {
    return ['/c', path.win32.normalize(scriptPath), ...tail];
  }
  return [normalizedScript, ...tail];
}

const WSL_LF_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ash']);
const WSL_SHELL_ALIAS_SET = new Set(['pwsh', 'powershell', 'cmd']);
const WIN_JS_TS_INTERPRETERS = new Set(['node', 'nodejs', 'js', 'javascript', 'tsx', 'ts-node']);
const CWD_MOD_RUNTIMES_SET: ReadonlySet<string> = new Set(['node', 'bun', 'tsx', 'ts-node']);
const WSL_POSIX_SHELL_SET: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh']);

export function buildScriptPayload(
  p: Extract<ExecPayload, { type: 'script' }>,
  cwd: string,
  replaceTemplates: (str: string) => string,
  exitWithError: (message: string) => never,
): BuiltPayloadCommand {
  let tempScriptPath: string | null = null;
  const trimmedCwd = typeof p.cwd === 'string' ? p.cwd.trim().replace(/^['"]|['"]$/g, '').trim() : undefined;
  const isPosixInternalCwd = process.platform === 'win32' && p.target === 'wsl2' && trimmedCwd !== undefined
    && ((trimmedCwd.startsWith('/') && !/^\/mnt\/[a-zA-Z](?:\/|$)/i.test(trimmedCwd)) || trimmedCwd.startsWith('~'));
  const isPosixRelScript = isPosixInternalCwd && !/^[a-zA-Z]:[/\\]/.test(p.scriptPath) && !/^\/?mnt\/[a-zA-Z](?:\/|$)/i.test(p.scriptPath);
  const isPosixInternalScript = (process.platform === 'win32' && p.target === 'wsl2'
    && (/^\/(?!mnt\/[a-zA-Z](?:\/|$))/i.test(p.scriptPath) || p.scriptPath.startsWith('~/')))
    || isPosixRelScript;
  const rawScriptPath = process.platform === 'win32' && /^\/?mnt\/[a-zA-Z](?:\/|$)/i.test(p.scriptPath)
    ? convertToWindowsPath(p.scriptPath)
    : p.scriptPath;
  if (!isPosixInternalScript && hasUnsafeWin32PathSyntax(rawScriptPath)) {
    exitWithError(`Invalid scriptPath '${p.scriptPath}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
  }
  let scriptFile = isPosixInternalScript ? p.scriptPath : path.resolve(cwd, rawScriptPath);
  let scriptStat: fs.Stats | undefined;
  if (!isPosixInternalScript) {
    scriptStat = fs.statSync(scriptFile, { throwIfNoEntry: false });
    if (scriptStat === undefined) {
      const fallbackScript = resolveAgentScriptFallback(rawScriptPath, cwd);
      if (fallbackScript !== null) {
        const origScriptPath = p.scriptPath;
        scriptFile = path.resolve(cwd, fallbackScript);
        p.scriptPath = scriptFile;
        console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Resolved missing '${sanitizeBannerToken(origScriptPath)}' to '${sanitizeBannerToken(fallbackScript)}'... (Frictionless Recovery)${ANSI_RESET}`);
        scriptStat = fs.statSync(scriptFile, { throwIfNoEntry: false });
      }
    }
    if (scriptStat?.isFile() !== true) {
      exitWithError(`The script file '${scriptFile}' does not exist or is not a file.`);
    }
  }

  const rawInterp = p.interpreter?.trim();
  let localCmd = rawInterp !== undefined && rawInterp.length > 0 ? resolveInterpreterAlias(rawInterp) : inferScriptInterpreter(scriptFile);
  let localCmdBase = path.basename(localCmd).toLowerCase().replace(/\.exe$/i, '');
  if (p.target === 'wsl2' && WSL_SHELL_ALIAS_SET.has(localCmdBase)) {
    localCmd = 'bash';
    localCmdBase = 'bash';
  }
  if (!isPosixInternalScript && p.target === 'wsl2' && WSL_LF_SHELLS.has(localCmdBase)) {
    const MAX_WSL_LF_NORMALIZE_BYTES = 10 * 1024 * 1024;
    if (scriptStat !== undefined && scriptStat.size <= MAX_WSL_LF_NORMALIZE_BYTES) {
      const content = fs.readFileSync(scriptFile, 'utf-8');
      if (content.includes('\r\n')) {
        const scratchDir = getScopedTempDirPath('agent-exec-scratch');
        ensureSafeTempDir(scratchDir);
        tempScriptPath = path.join(scratchDir, `agent-exec-wsl-${crypto.randomUUID()}.sh`);
        fs.writeFileSync(tempScriptPath, content.replace(/\r\n/g, '\n'), { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
        trackTempPayloadScript(tempScriptPath);
        scriptFile = tempScriptPath;
      }
    }
  }

  let localArgs = formatScriptArgs(localCmd, scriptFile, p.args);
  if (p.templateOverride) {
    const updated = applyTemplateOverride(p.templateOverride, localCmd, localArgs, replaceTemplates);
    localCmd = updated.cmd;
    localArgs = updated.args;
  }
  return { cmd: localCmd, args: localArgs, tempScriptPath };
}

const HEREDOC_START_STICKY_RE = /(<<-?)\s*\\?(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/y;

function scanMaskShellHeredocState(
  line: string,
  state: { quote: '"' | "'" | '`' | null },
): { heredocEnd: string | null; stripTabs: boolean } {
  let heredocEnd: string | null = null;
  let stripTabs = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? '';
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && state.quote !== "'") { escaped = true; continue; }
    if (state.quote !== null) {
      if (ch === state.quote) state.quote = null;
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s;(]/.test(line[i - 1] ?? ''))) break;
    if (ch === '"' || ch === "'" || ch === '`') { state.quote = ch; continue; }
    if (ch === '<' && line[i - 1] !== '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      HEREDOC_START_STICKY_RE.lastIndex = i;
      const m = HEREDOC_START_STICKY_RE.exec(line);
      if (m?.[3] !== undefined) {
        stripTabs = m[1] === '<<-';
        heredocEnd = m[3];
      }
    }
  }
  return { heredocEnd, stripTabs };
}

function maskShHeredocBodies(lines: readonly string[]): string {
  const masked: string[] = [];
  let activeHeredocEnd: string | null = null;
  let activeStripTabs = false;
  const quoteState: { quote: '"' | "'" | '`' | null } = { quote: null };
  for (const line of lines) {
    if (activeHeredocEnd !== null) {
      masked.push(' '.repeat(line.length));
      const normalizedLine = activeStripTabs ? line.replace(/^\t+/, '') : line;
      if (normalizedLine === activeHeredocEnd) {
        activeHeredocEnd = null;
        activeStripTabs = false;
      }
      continue;
    }
    if (quoteState.quote === null && /^\s*\/\//.test(line)) {
      masked.push(' '.repeat(line.length));
      continue;
    }
    masked.push(line);
    const detected = scanMaskShellHeredocState(line, quoteState);
    if (detected.heredocEnd !== null) {
      activeHeredocEnd = detected.heredocEnd;
      activeStripTabs = detected.stripTabs;
    }
  }
  return masked.join('\n');
}

const SLASH_COMMENT_LINE_RE = /^(\s*)\/\/(.*)$/;
const HEREDOC_HEADER_GLOBAL_RE = /(<<-?)\s*\\?(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g;
const WSL_WIN_BACKSLASH_PATH_RE = /\b([a-zA-Z]):\\[^\s"'`;&|)]*/g;
const WSL_WIN_FORWARD_PATH_RE = /(?<![${a-zA-Z0-9_:])\b([a-zA-Z]):\/+[^\s"'`;&|)]*/g;
const WSL_REL_BACKSLASH_RE = /(^|[\s"'`=])(?:\.{1,2}|[a-zA-Z0-9_.-]+)\\[a-zA-Z0-9_.\-\\/]+/g;
const ESCAPED_DOT_DASH_SEG_RE = /^[a-zA-Z0-9_-]+\\[.-][a-zA-Z0-9_.-]*$/;

// [INVARIANT]: maskShHeredocBodies blanks heredoc bodies and standalone // lines before buildNonCodeSpans so quotes inside them never skew span boundaries.
function rewriteShCommentsOutsideHeredocsAndQuotes(code: string): string {
  if (!code.includes('//')) return code;
  const lines = code.split('\n');
  const spans = buildNonCodeSpans(maskShHeredocBodies(lines), {
    includeHashComments: true,
    includeSlashComments: false,
    includeRegexLiterals: false,
    allowMultilineQuotes: true,
    noSingleQuoteEscape: true,
    respectOpenQuoteEscapes: true,
    ansiCSingleQuoteEscapes: true,
  });
  let offset = 0;
  let activeHeredocEnd: string | null = null;
  let activeStripTabs = false;
  const rewrittenLines: string[] = [];

  for (const line of lines) {
    const lineStart = offset;
    offset += line.length + 1;

    if (activeHeredocEnd !== null) {
      rewrittenLines.push(line);
      const normalizedLine = activeStripTabs ? line.replace(/^\t+/, '') : line;
      if (normalizedLine === activeHeredocEnd) {
        activeHeredocEnd = null;
        activeStripTabs = false;
      }
      continue;
    }

    const insideSpan = isIndexInSpans(spans, lineStart);
    const trimmedMatch = line.match(SLASH_COMMENT_LINE_RE);
    if (!insideSpan && trimmedMatch !== null) {
      rewrittenLines.push(`${trimmedMatch[1]}#${trimmedMatch[2]}`);
      continue;
    }
    rewrittenLines.push(line);

    if (line.includes('<<')) {
      HEREDOC_HEADER_GLOBAL_RE.lastIndex = 0;
      for (const hm of line.matchAll(HEREDOC_HEADER_GLOBAL_RE)) {
        const hmOffset = hm.index;
        if (hmOffset === undefined || hm[1] === undefined || hm[3] === undefined) continue;
        if (line[hmOffset - 1] === '<' || line[hmOffset + hm[1].length] === '<') continue;
        if (!isIndexInSpans(spans, lineStart + hmOffset)) {
          activeStripTabs = hm[1] === '<<-';
          activeHeredocEnd = hm[3];
          break;
        }
      }
    }
  }
  return rewrittenLines.join('\n');
}

function rewriteWslEvalPathsAndComments(codeToExecute: string, ext: string, cwd: string): string {
  let code = codeToExecute.replace(/\r\n/g, '\n');
  const isShOrPy = ext === '.sh' || ext === '.py';
  const spanOpts = {
    includeHashComments: isShOrPy,
    includeSlashComments: !isShOrPy,
    includeRegexLiterals: ext === '.js' || ext === '.ts',
    noSingleQuoteEscape: ext === '.sh',
    respectOpenQuoteEscapes: ext === '.sh',
    ansiCSingleQuoteEscapes: ext === '.sh',
  };
  let cachedSpans: ReturnType<typeof buildNonCodeSpans> | null = null;
  const getSpans = (): ReturnType<typeof buildNonCodeSpans> => {
    if (cachedSpans === null) cachedSpans = buildNonCodeSpans(code, spanOpts);
    return cachedSpans;
  };
  if (code.includes(':\\')) {
    const spans = getSpans();
    const replaced = code.replace(WSL_WIN_BACKSLASH_PATH_RE, (m, _d: string, offset: number) => {
      const span = findSpanContaining(spans, offset);
      if (span !== undefined && (code[span.start] === '#' || code[span.start] === '/')) return m;
      return convertToWslPath(m);
    });
    if (replaced !== code) { code = replaced; cachedSpans = null; }
  }
  if (code.includes(':/')) {
    const slashSpans = getSpans();
    const replaced = code.replace(WSL_WIN_FORWARD_PATH_RE, (m, _d: string, offset: number) => {
      const span = findSpanContaining(slashSpans, offset);
      if (span !== undefined && (code[span.start] === '#' || code[span.start] === '/')) return m;
      return convertToWslPath(m);
    });
    if (replaced !== code) { code = replaced; cachedSpans = null; }
  }
  if (code.includes('\\')) {
    let dotDashExistsCache: Map<string, boolean> | undefined;
    code = replaceOutsideQuotes(
      code,
      WSL_REL_BACKSLASH_RE,
      (m) => {
        const core = m.replace(/^[\s"'`=]+/, '');
        if (ESCAPED_DOT_DASH_SEG_RE.test(core)) {
          dotDashExistsCache ??= new Map();
          let exists = dotDashExistsCache.get(core);
          if (exists === undefined) {
            if (dotDashExistsCache.size >= 4096) dotDashExistsCache.clear();
            exists = !(process.platform === 'win32' && hasUnsafeWin32PathSyntax(core)) && fs.existsSync(path.resolve(cwd, core));
            dotDashExistsCache.set(core, exists);
          }
          if (!exists) return m;
        }
        return m.replace(/\\/g, '/');
      },
      spanOpts,
      cachedSpans,
    );
  }
  return ext === '.sh' ? rewriteShCommentsOutsideHeredocsAndQuotes(code) : code;
}

function prepareEvalCodeContent(
  p: Extract<ExecPayload, { type: 'eval' }>, cwd: string, effectiveInterpreter: string, ext: string, callerBypassedInterceptors: boolean, hasTopLevelReturnHint?: boolean,
): string {
  let codeToExecute = p.templateOverride
    ? (p.templateOverride.includes('{{code}}') ? p.templateOverride.replace('{{code}}', () => p.code) : `${p.templateOverride}\n${p.code}`)
    : p.code;
  if (p.templateOverride) p.code = codeToExecute;
  const skipValidFileRewrite = p.target !== 'wsl2' && WIN_JS_TS_INTERPRETERS.has(effectiveInterpreter.toLowerCase());
  // [INVARIANT]: systemInterceptor already healed raw p.code pre-dispatch; only re-run path-hallucination healing here when templateOverride injected new code.
  if (!callerBypassedInterceptors && Boolean(p.templateOverride)) codeToExecute = healEvalCodePathHallucinations(codeToExecute, cwd, p.target, { skipValidFileRewrite, interpreter: effectiveInterpreter });
  if (ext === '.ps1') return `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;\n$OutputEncoding = [System.Text.Encoding]::UTF8;\n$ErrorActionPreference = 'Stop';\n$ProgressPreference = 'SilentlyContinue';\n$ConfirmPreference = 'None';\n${codeToExecute}`;
  if (p.target === 'wsl2') codeToExecute = rewriteWslEvalPathsAndComments(codeToExecute, ext, cwd);
  if (ext === '.js' || ext === '.ts') {
    const deferredLogs: string[] = [];
    const healedLiterals = healStrippedStringRawLiterals(healStrippedSqlTemplateLiterals(codeToExecute, deferredLogs), deferredLogs);
    const healedChanged = healedLiterals !== codeToExecute;
    if (healedChanged) { codeToExecute = healedLiterals; p.code = codeToExecute; for (const line of deferredLogs) console.error(line); }
    if (healedChanged ? hasTopLevelReturn(codeToExecute) : (hasTopLevelReturnHint ?? hasTopLevelReturn(codeToExecute))) {
      codeToExecute = wrapCodeInAsyncIife(codeToExecute);
      p.code = codeToExecute;
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Code Mode style top-level 'return' detected in eval payload.\n   🛠️ AUTONOMOUS HEALING: Auto-wrapping code in async IIFE to capture returned output... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }
  return codeToExecute;
}

let verifiedScratchDir: string | null = null;

function writeScratchEvalFile(scriptFilePath: string, scratchDir: string, preparedCode: string, exitWithError: (message: string) => never): void {
  try {
    if (verifiedScratchDir !== scratchDir) {
      ensureSafeTempDir(scratchDir);
      verifiedScratchDir = scratchDir;
    }
    try {
      fs.writeFileSync(scriptFilePath, preparedCode, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    } catch (writeErr: unknown) {
      if (writeErr !== null && typeof writeErr === 'object' && 'code' in writeErr && writeErr.code === 'ENOENT') {
        ensureSafeTempDir(scratchDir);
        verifiedScratchDir = scratchDir;
        fs.writeFileSync(scriptFilePath, preparedCode, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
      } else {
        throw writeErr;
      }
    }
    trackTempPayloadScript(scriptFilePath);
  } catch (err) {
    exitWithError(`Failed to write eval code to temporary file ${scriptFilePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function buildEvalPayload(
  p: Extract<ExecPayload, { type: 'eval' }>, cwd: string, envOverrides: Record<string, string>, callerBypassedInterceptors: boolean, exitWithError: (message: string) => never,
): BuiltPayloadCommand {
  const scratchDir = getScopedTempDirPath('agent-exec-scratch');
  const { effectiveInterpreter, ext, hasTopLevelReturnHint } = resolveEvalExecutionTarget(p);
  let effectiveEvalCwd = cwd;
  if (p.target !== 'wsl2' && typeof p.cwd === 'string' && !(p.cwd === cwd && path.isAbsolute(cwd)) && p.cwd.trim().length > 0) {
    const trimmedWinCwd = p.cwd.trim().replace(/^['"]|['"]$/g, '').trim();
    if (trimmedWinCwd.length > 0 && hasUnsafeWin32PathSyntax(trimmedWinCwd)) {
      exitWithError(`Invalid cwd '${trimmedWinCwd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
    }
    const rawWinCwd = process.platform === 'win32' && /^\/?mnt\/[a-zA-Z](?:\/|$)/i.test(trimmedWinCwd) ? convertToWindowsPath(trimmedWinCwd) : trimmedWinCwd;
    const candidateWinCwd = path.resolve(cwd, rawWinCwd);
    if (hasUnsafeWin32PathSyntax(candidateWinCwd)) {
      exitWithError(`Invalid cwd '${candidateWinCwd}': must not use UNC/device prefixes, alternate data streams, or reserved DOS device names.`);
    }
    if (candidateWinCwd !== cwd) {
      const st = fs.statSync(candidateWinCwd, { throwIfNoEntry: false });
      if (st === undefined || !st.isDirectory()) exitWithError(`Resolved Windows cwd '${candidateWinCwd}' for eval target does not exist or is not a directory.`);
      effectiveEvalCwd = candidateWinCwd;
    }
  }
  const scriptFilePath = path.join(scratchDir, `agent-eval-${crypto.randomUUID()}${ext}`);
  writeScratchEvalFile(scriptFilePath, scratchDir, prepareEvalCodeContent(p, effectiveEvalCwd, effectiveInterpreter, ext, callerBypassedInterceptors, hasTopLevelReturnHint), exitWithError);
  const localCmd = resolveInterpreterAlias(effectiveInterpreter);
  const normalizedLocal = path.basename(localCmd).toLowerCase().replace(/\.exe$/i, '');
  const runtimeKey = normalizedLocal === 'nodejs' ? 'node' : normalizedLocal;
  if (CWD_MOD_RUNTIMES_SET.has(runtimeKey)) configureCwdModuleResolution(envOverrides, effectiveEvalCwd, runtimeKey, p.target, p.env);
  const normalizedTemp = scriptFilePath.replace(/\\/g, '/');
  let localArgs: string[];
  if (isPwsh(normalizedLocal) || isCmd(normalizedLocal)) localArgs = formatScriptArgs(localCmd, scriptFilePath, p.args);
  else if (process.platform === 'win32' && WSL_POSIX_SHELL_SET.has(normalizedLocal)) localArgs = [normalizedTemp.replace(/^([a-zA-Z]):\//, (_m, drive: string) => `${p.target === 'wsl2' ? '/mnt/' : '/'}${drive.toLowerCase()}/`), ...(p.args ?? [])];
  else localArgs = [normalizedTemp, ...(p.args ?? [])];
  return { cmd: localCmd, args: localArgs, tempScriptPath: scriptFilePath };
}
