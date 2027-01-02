// @ts-nocheck
// [INTENT]: Builds null-prototype env maps for child execution.
// [BOUNDARY]: Enforces immutable overrides, blocked payload keys, and NODE_OPTIONS sanitization.
import path from 'node:path';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';
import { RESOLVER_IMPORT_FLAG } from './resolver-flag.js';
import type { ExecPayload } from './schema.js';
import { recordAgentIssue, stripEdgeDoubleQuotes } from './utils.js';
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from './ansi.js';


export const DEFAULT_ENV_VARS: Readonly<Record<string, string>> = Object.freeze({
    CI: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_EDITOR: 'true',
    GIT_SEQUENCE_EDITOR: 'true',
    GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new',
    GIT_OPTIONAL_LOCKS: '0',
    GH_PROMPT_DISABLED: '1',
    GH_FORCE_TTY: '0',
    GH_EDITOR: 'true',
    GH_PAGER: '',
    GH_NO_UPDATE_NOTIFIER: '1',
    GIT_PAGER: process.platform === 'win32' ? '' : 'cat',
    GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: 'core.pager',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'core.editor',
    GIT_CONFIG_VALUE_1: 'true',
    GIT_CONFIG_KEY_2: 'color.ui',
    GIT_CONFIG_VALUE_2: 'never',
    GIT_CONFIG_KEY_3: 'init.defaultBranch',
    GIT_CONFIG_VALUE_3: 'main',
    PAGER: '',
    BUILDKIT_PROGRESS: 'plain',
    BUILDKIT_COLORS: '0',
    DOCKER_BUILDKIT: '1',
    DOCKER_CLI_HINTS: 'false',
    DOCKER_SCAN_SUGGEST: 'false',
    COMPOSE_PROGRESS: 'plain',
    COMPOSE_INTERACTIVE_NO_CLI: '1',
    COMPOSE_ANSI: 'never',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    CLICOLOR: '0',
    CLICOLOR_FORCE: '0',
    TERM: 'dumb',
    PYTHONUNBUFFERED: '1',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    PNPM_UPDATE_NOTIFIER: '0',
    BUN_NO_UPDATE_NOTIFIER: '1',
    NO_UPDATE_NOTIFIER: '1',
    NPM_CONFIG_FUND: 'false',
    NPM_CONFIG_PROGRESS: 'false',
    NPM_CONFIG_YES: 'true',
    npm_config_yes: 'true',
    NPM_CONFIG_COLOR: 'false',
    NPM_CONFIG_INTERACTIVE: 'false',
    YARN_NON_INTERACTIVE: '1',
    NPM_CONFIG_AUDIT: 'false',
    GCM_INTERACTIVE: 'false',
    GCM_CREDENTIAL_STORE: 'cache',
    GCM_AUTHORITY: 'basic',
    GIT_ASKPASS: 'agent-exec-blocked',
    SSH_ASKPASS: 'agent-exec-blocked',
    SSH_ASKPASS_REQUIRE: 'force',
    NODE_NO_WARNINGS: '1',
    npm_config_foreground_scripts: 'false',
    NODE_OPTIONS: '--no-warnings --disable-warning=ExperimentalWarning',
    DEBIAN_FRONTEND: 'noninteractive',
    EDITOR: 'true',
    VISUAL: 'true',
    NPM_CONFIG_LOGLEVEL: 'warn',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONFAULTHANDLER: '1',
    PYTHON_KEYRING_BACKEND: 'keyring.backends.null.Keyring',
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    PIP_NO_COLOR: '1',
    PIP_NO_INPUT: '1',
    PYTHON_TEST_NO_INPUT: '1',
    DOCKER_CONTENT_TRUST_PASS_OS_ENV: '1',
    WRANGLER_SEND_METRICS: 'false',
    ASTRO_TELEMETRY_DISABLED: '1',
    COLUMNS: '1000',
    LINES: '1000',
    AWS_PAGER: '',
    BAT_PAGER: '',
    SYSTEMD_PAGER: '',
    KUBECTL_PAGER: '',
    DELTA_PAGER: '',
    MANPAGER: '',
    FORCE_INTERACTIVE: '0',
    GIT_MERGE_AUTOEDIT: 'no',
    GIT_CORE_PAGER: '',
    PNPM_INTERACTIVE: 'false',
    COREPACK_ENABLE_STRICT: '0',
    PNPM_DLX_YES: '1',
    TF_IN_AUTOMATION: '1',
    CONTINUOUS_INTEGRATION: 'true',
    NONINTERACTIVE: '1',
    CLI_NOPROMPT: '1',
    POETRY_INTERACTIVE: '0',
    CARGO_TERM_COLOR: 'never',
    GPG_TTY: '',
    VITE_CJS_IGNORE_WARNING: 'true',
    NEXT_TELEMETRY_DISABLED: '1',
    NUXT_TELEMETRY_DISABLED: '1',
    GATSBY_TELEMETRY_DISABLED: '1',
    DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_NOLOGO: '1',
    WSLENV: '',
    CHOCOLATEY_YEP: '1',
    DO_NOT_TRACK: '1',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    HOMEBREW_NO_INTERACTIVE: '1',
    DENO_NO_PROMPT: '1',
    UV_NO_PROGRESS: '1',
    POWERSHELL_TELEMETRY_OPTOUT: '1',
    GOTELEMETRY: 'off',
    STORYBOOK_DISABLE_TELEMETRY: '1',
    TURBO_TELEMETRY_DISABLED: '1',
    AZURE_CORE_COLLECT_TELEMETRY: '0'
});

export const DEFAULT_ENV_ENTRIES: ReadonlyArray<readonly [string, string, string]> = Object.entries(DEFAULT_ENV_VARS).map(
  ([k, v]) => [k, v, k.toUpperCase()] as const,
);

export const IMMUTABLE_ENV_OVERRIDES: ReadonlySet<string> = new Set([
  'GIT_EDITOR', 'GH_EDITOR', 'EDITOR', 'VISUAL', 'GIT_SEQUENCE_EDITOR',
  'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'GH_PROMPT_DISABLED', 'GH_FORCE_TTY', 'GIT_TERMINAL_PROMPT',
  'CI', 'NO_COLOR', 'PAGER', 'GIT_PAGER', 'GH_PAGER', 'GIT_CORE_PAGER',
  'AWS_PAGER', 'BAT_PAGER', 'SYSTEMD_PAGER', 'KUBECTL_PAGER', 'DELTA_PAGER', 'MANPAGER',
  'WSLENV', 'GIT_SSH_COMMAND', 'GCM_INTERACTIVE', 'GIT_MERGE_AUTOEDIT',
  'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
  'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1', 'GIT_CONFIG_KEY_2', 'GIT_CONFIG_VALUE_2',
  'GIT_CONFIG_KEY_3', 'GIT_CONFIG_VALUE_3',
  'NPM_CONFIG_FOREGROUND_SCRIPTS', 'NPM_CONFIG_SCRIPT_SHELL', 'NPM_CONFIG_USERCONFIG', 'NPM_CONFIG_GLOBALCONFIG',
  'PNPM_CONFIG_FOREGROUND_SCRIPTS', 'PNPM_CONFIG_SCRIPT_SHELL', 'PNPM_CONFIG_USERCONFIG', 'PNPM_CONFIG_GLOBALCONFIG',
  'PYTHONUNBUFFERED', 'FORCE_COLOR', 'TERM', 'GPG_TTY',
  'NPM_CONFIG_INTERACTIVE', 'PNPM_CONFIG_INTERACTIVE', 'PNPM_INTERACTIVE', 'DEBIAN_FRONTEND', 'TF_IN_AUTOMATION', 'NONINTERACTIVE',
  'POETRY_INTERACTIVE', 'PIP_NO_INPUT', 'PYTHON_TEST_NO_INPUT', 'GIT_OPTIONAL_LOCKS'
]);

export interface BuiltEnvironmentWithIndex {
  env: Record<string, string | undefined>;
  upperKeysMap: Map<string, string> | undefined;
}

const BLOCKED_PAYLOAD_ENV_EXACT: ReadonlySet<string> = new Set([
  'AGENT_EXEC_WSL_UUID',
  'PYTHONSTARTUP', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONUSERBASE', 'NODE_PATH', 'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB',
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS',
  'BUN_OPTIONS', 'BUN_INSTALL', 'BASH_ENV', 'ENV', 'SHELL', 'COMSPEC', 'ZDOTDIR', 'PSMODULEPATH',
  'OPENSSL_CONF', 'OPENSSL_ENGINES',
  'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'NPM_CONFIG_NODE_OPTIONS', 'NPM_CONFIG_STRICT_SSL', 'NPM_CONFIG_CAFILE',
  'NPM_CONFIG_PROXY', 'NPM_CONFIG_HTTPS_PROXY', 'NPM_CONFIG_INIT_MODULE',
  'PNPM_CONFIG_NODE_OPTIONS', 'PNPM_CONFIG_STRICT_SSL', 'PNPM_CONFIG_CAFILE',
  'PNPM_CONFIG_PROXY', 'PNPM_CONFIG_HTTPS_PROXY', 'PNPM_CONFIG_INIT_MODULE',
  'GIT_EXEC_PATH', 'GIT_EXTERNAL_DIFF', 'GIT_TEMPLATE_DIR',
  'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PROXY_COMMAND', 'GIT_CONFIG', 'GIT_ATTR_SOURCE', 'GIT_SSH', 'GIT_ALLOW_PROTOCOL',
]);
const BLOCKED_PAYLOAD_ENV_PREFIXES = ['AGENT_EXEC_', 'LD_', 'DYLD_', 'GIT_CONFIG_', 'BASH_FUNC_'] as const;
const UNSAFE_NODE_OPTION_EXACT: ReadonlySet<string> = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '-e', '--eval', '-p', '--print', '--openssl-config',
  '--experimental-policy', '--policy-integrity', '--redirect-warnings',
  '--snapshot-blob', '--tls-keylog', '--localstorage-file', '--experimental-package-map', '--experimental-vfs',
  '--experimental-ffi', '--experimental-addon-modules',
  '--test-global-setup', '--test-reporter', '--test-reporter-destination', '--test-rerun-failures',
  '--icu-data-dir', '--no-permission',
  '--experimental-bench', '--bench-reporter', '--bench-reporter-destination',
  '--diagnostic-dir', '--cpu-prof', '--cpu-prof-dir', '--cpu-prof-name', '--heap-prof', '--heap-prof-dir', '--heap-prof-name',
  '--heapsnapshot-near-heap-limit', '--heapsnapshot-signal',
  '--report-on-fatalerror', '--report-uncaught-exception', '--report-on-signal',
  '--report-dir', '--report-directory', '--report-filename', '--trace-events-enabled', '--trace-event-file-pattern',
  '--perf-basic-prof', '--perf-prof', '--global-search-paths', '-c', '--conditions',
  '--insecure-http-parser', '--tls-min-v1.0', '--tls-min-v1.1', '--tls-cipher-list', '--openssl-legacy-provider',
  '--use-env-proxy', '--entry-url',
  '--watch', '--watch-path', '--watch-preserve-output', '--watch-kill-signal',
  '--inspect', '--inspect-brk', '--inspect-wait', '--inspect-port', '--debug-port',
]);

function tokenizeNodeOptions(val: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let inDoubleQuote = false;
  let hasToken = false;
  for (let i = 0; i < val.length; i++) {
    const ch = val.charAt(i);
    if (inDoubleQuote) {
      if (ch === '\\' && i + 1 < val.length) { current += val.charAt(++i); continue; }
      if (ch === '"') { inDoubleQuote = false; continue; }
      current += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (hasToken) { tokens.push(current); current = ''; hasToken = false; }
      continue;
    }
    hasToken = true;
    if (ch === '"') { inDoubleQuote = true; continue; }
    if (ch === '\\' && i + 1 < val.length) { current += val.charAt(++i); continue; }
    current += ch;
  }
  if (inDoubleQuote) return null;
  if (hasToken) tokens.push(current);
  return tokens;
}

function splitNodeOptionsRaw(val: string): string[] | null {
  const tokens: string[] = [];
  let start = -1;
  let inDoubleQuote = false;
  for (let i = 0; i < val.length; i++) {
    const ch = val.charAt(i);
    if (inDoubleQuote) {
      if (ch === '\\' && i + 1 < val.length) { i += 1; continue; }
      if (ch === '"') inDoubleQuote = false;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (start !== -1) { tokens.push(val.slice(start, i)); start = -1; }
      continue;
    }
    if (start === -1) start = i;
    if (ch === '"') { inDoubleQuote = true; continue; }
    if (ch === '\\' && i + 1 < val.length) i += 1;
  }
  if (inDoubleQuote) return null;
  if (start !== -1) tokens.push(val.slice(start));
  return tokens;
}

function mergeNodeOptions(existing: string, incoming: string): string {
  const existingList = splitNodeOptionsRaw(existing);
  const incomingList = splitNodeOptionsRaw(incoming);
  if (existingList === null || incomingList === null) return existing;
  const existingTokens = new Set(existingList);
  const extra = incomingList.filter(tok => !existingTokens.has(tok));
  return extra.length > 0 ? `${existingList.join(' ')} ${extra.join(' ')}` : existing;
}

export function isBlockedPayloadEnvKey(upperKey: string): boolean {
  const normKey = (upperKey.startsWith('NPM_CONFIG_') || upperKey.startsWith('PNPM_CONFIG_')) ? upperKey.replaceAll('-', '_') : upperKey;
  if (IMMUTABLE_ENV_OVERRIDES.has(normKey) && upperKey !== normKey) return true;
  if (BLOCKED_PAYLOAD_ENV_EXACT.has(normKey)) return true;
  return BLOCKED_PAYLOAD_ENV_PREFIXES.some(prefix => normKey.startsWith(prefix));
}

function isUnsafeNodeOptionToken(tok: string): boolean {
  const eqIdx = tok.indexOf('=');
  const rawFlag = (eqIdx === -1 ? tok : tok.slice(0, eqIdx)).toLowerCase();
  const normFlag = rawFlag.startsWith('--') ? `--${rawFlag.slice(2).replaceAll('_', '-')}` : rawFlag;
  return UNSAFE_NODE_OPTION_EXACT.has(normFlag) || normFlag.startsWith('--inspect-') || normFlag.startsWith('--watch-') || normFlag.startsWith('--allow-');
}

export function hasUnsafeNodeOptions(val: string, allowedExactToken?: string): boolean {
  const tokens = tokenizeNodeOptions(val);
  if (tokens === null) return true;
  for (const tok of tokens) {
    if (allowedExactToken !== undefined && tok === allowedExactToken) continue;
    if (isUnsafeNodeOptionToken(tok)) return true;
  }
  // [INVARIANT]: Raw-whitespace scan guards against quote/backslash split divergence when child runtimes re-parse NODE_OPTIONS.
  if (!val.includes('"') && !val.includes('\\')) return false;
  const rawWhitespaceTokens = val.trim().split(/\s+/);
  for (const rawTok of rawWhitespaceTokens) {
    if (rawTok.length === 0) continue;
    if (allowedExactToken !== undefined && rawTok === allowedExactToken) continue;
    if (isUnsafeNodeOptionToken(rawTok)) return true;
  }
  return false;
}

function applyPayloadEnvOverrides(
  payloadEnv: Record<string, string | number | boolean | undefined>,
  env: Record<string, string | undefined>,
  upperKeysMap: Map<string, string> | undefined,
  isWin: boolean,
  setEnv: (key: string, value: string | undefined, preUpper?: string) => string,
): void {
  for (const key in payloadEnv) {
    if (!Object.hasOwn(payloadEnv, key)) continue;
    const value = payloadEnv[key];
    const upper = key.toUpperCase();
    if (IMMUTABLE_ENV_OVERRIDES.has(upper) || isBlockedPayloadEnvKey(upper)) {
      const label = IMMUTABLE_ENV_OVERRIDES.has(upper) ? 'immutable to prevent hanging' : 'protected';
      recordAgentIssue('IMMUTABLE_ENV_OVERRIDE', `Agent attempted to override ${label} env var: ${key}`, { envVar: key });
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: The environment variable '${sanitizeBannerToken(key)}' is ${label} and cannot be overridden.${ANSI_RESET}`);
      continue;
    }

    const actualKey = upperKeysMap === undefined ? key : (upperKeysMap.get(upper) || key);
    if (value === undefined) {
      delete env[actualKey];
      continue;
    }
    const valStr = String(value);
    const isNodeOpts = isWin ? upper === 'NODE_OPTIONS' : actualKey === 'NODE_OPTIONS';
    const isPath = isWin ? upper === 'PATH' : actualKey === 'PATH';

    if (isNodeOpts && hasUnsafeNodeOptions(valStr)) {
      recordAgentIssue('IMMUTABLE_ENV_OVERRIDE', `Agent attempted to inject unsafe NODE_OPTIONS loader flag`, { envVar: key });
      console.error(`\n${ANSI_WARN}   💡 AGENT HINT: Unsafe NODE_OPTIONS loader flags (--require/-r/--import/--loader/-e/-p) cannot be set via payload.env.${ANSI_RESET}`);
      continue;
    }
    if (isNodeOpts && env[actualKey]) {
      if (valStr.trim().length === 0) continue;
      setEnv(actualKey, `${env[actualKey]} ${valStr}`, upper);
    } else if (isPath) {
      const sanitizedPath = isWin
        ? valStr.split(path.delimiter).filter(s => { const clean = stripEdgeDoubleQuotes(s.trim()); return clean.length > 0 && !hasUnsafeWin32PathSyntax(clean); }).join(path.delimiter)
        : valStr;
      if (sanitizedPath.length === 0) continue;
      if (env[actualKey]) setEnv(actualKey, `${sanitizedPath}${path.delimiter}${env[actualKey]}`, upper);
      else setEnv(actualKey, sanitizedPath, upper);
    } else {
      setEnv(actualKey, valStr, upper);
    }
  }
}

export function buildEnvironmentWithIndex(
  payloadEnv?: Record<string, string | number | boolean | undefined>,
): BuiltEnvironmentWithIndex {
  const env: Record<string, string | undefined> = {};
  Object.setPrototypeOf(env, null);
  const isWin = process.platform === 'win32';
  // [INVARIANT]: Always allocate upperKeysMap on Windows so DEFAULT_ENV_ENTRIES overwrites mixed/lowercase host process.env keys even when payloadEnv and envOverrides are omitted.
  const upperKeysMap = isWin ? new Map<string, string>() : undefined;

  const setEnv = (key: string, value: string | undefined, preUpper?: string): string => {
    if (upperKeysMap === undefined) {
      env[key] = value;
      return key;
    }
    const upper = preUpper ?? key.toUpperCase();
    const cached = upperKeysMap.get(upper);
    const actualKey = cached ?? key;
    env[actualKey] = value;
    if (cached === undefined) upperKeysMap.set(upper, actualKey);
    return actualKey;
  };

  // [INVARIANT]: Snapshot process.env via Object.entries (never for..in + Object.hasOwn) to preserve Win32 case-insensitive env proxy semantics.
  for (const [key, value] of Object.entries(process.env)) {
    // [INTENT]: Strip the host dummy GITHUB_TOKEN so native `git` and `gh` fall back to the user's keychain.
    const upper = key.toUpperCase();
    if (upper === 'GITHUB_TOKEN' && value === 'github_pat_antigravitydummytoken') {
      continue;
    }
    setEnv(key, value, upper);
  }

  if (!isWin) {
    Object.assign(env, DEFAULT_ENV_VARS);
  } else {
    for (const [key, value, upper] of DEFAULT_ENV_ENTRIES) {
      setEnv(key, value, upper);
    }
  }

  if (payloadEnv) {
    applyPayloadEnvOverrides(payloadEnv, env, upperKeysMap, isWin, setEnv);
  }

  return { env, upperKeysMap };
}

export function buildEnvironment(payloadEnv?: Record<string, string | number | boolean | undefined>): Record<string, string | undefined> {
  return buildEnvironmentWithIndex(payloadEnv).env;
}

// [INVARIANT]: Explicit payloadEnv keys override envOverrides except IMMUTABLE_ENV_OVERRIDES, filtered NODE_OPTIONS, NODE_PATH, and AGENT_EXEC_*.
export function mergeFinalEnvironment(
  payloadEnv: ExecPayload['env'],
  envOverrides: Record<string, string> | undefined,
): Record<string, string | undefined> {
  const { env: finalEnv, upperKeysMap: upperKeyMap } = buildEnvironmentWithIndex(payloadEnv);
  if (!envOverrides) return finalEnv;

  const isWin = process.platform === 'win32';
  let explicitKeys: Set<string> | undefined;
  const getExplicitKeys = (): Set<string> => {
    if (explicitKeys !== undefined) return explicitKeys;
    const keys = new Set<string>();
    if (payloadEnv !== undefined) {
      for (const k in payloadEnv) {
        if (!Object.hasOwn(payloadEnv, k)) continue;
        if (payloadEnv[k] !== undefined && !isBlockedPayloadEnvKey(k.toUpperCase())) {
          keys.add(isWin ? k.toUpperCase() : k);
        }
      }
    }
    explicitKeys = keys;
    return keys;
  };

  for (const k in envOverrides) {
    if (!Object.hasOwn(envOverrides, k)) continue;
    const v = envOverrides[k];
    if (v === undefined) continue;
    if (Object.hasOwn(DEFAULT_ENV_VARS, k) && DEFAULT_ENV_VARS[k] === v) {
      continue;
    }
    const upper = k.toUpperCase();
    if (upper === 'NODE_OPTIONS' && hasUnsafeNodeOptions(v, RESOLVER_IMPORT_FLAG)) {
      continue;
    }
    const normalized = isWin ? upper : k;
    const isExplicitPayload = payloadEnv !== undefined && !IMMUTABLE_ENV_OVERRIDES.has(upper) && getExplicitKeys().has(normalized);
    if (isExplicitPayload && upper !== 'NODE_OPTIONS' && upper !== 'NODE_PATH' && !upper.startsWith('AGENT_EXEC_')) {
      continue;
    }
    let targetKey = k;
    if (upperKeyMap !== undefined) {
      const existingKey = upperKeyMap.get(normalized);
      if (existingKey !== undefined) {
        targetKey = existingKey;
      } else {
        upperKeyMap.set(normalized, k);
      }
    }
    if (upper === 'NODE_OPTIONS') {
      if (v.trim().length === 0) continue;
      const existing = finalEnv[targetKey];
      if (typeof existing === 'string' && existing.trim().length > 0) {
        finalEnv[targetKey] = mergeNodeOptions(existing, v);
        continue;
      }
    }
    if (finalEnv[targetKey] !== v) {
      finalEnv[targetKey] = v;
    }
  }
  return finalEnv;
}
