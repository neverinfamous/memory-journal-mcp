// @ts-nocheck
import { stripVTControlCharacters } from 'node:util';

const SECRET_FIELD_RE = /(?:token|secret|passw(?:or)?d|passphrase|credential|(?:api|access|auth|client|private|public|signing|session|master|app|webhook|dd|gh|aws|cf)[_-]?key|(?:^|[-_])key(?:[-_]|$)|^auth$|(?:proxy[-_])?authorization$|(?:^|[-_])auth(?:[-_]|$)|^stdin$|^cookie$|^set[-_]?cookie$|^x-(?:auth|api|key|token|secret))/i;
const MAX_LOGGED_STRING = 2000;

const URL_CREDENTIAL_RE = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)([^:@\s/]*):([^@\s/]+)@|(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)([^:@\s/]+)@/gi;
const BEARER_RE = /(?<![A-Za-z0-9_-])(Bearer|Basic|Token|ApiKey|Digest|OAuth|Negotiate|AWS4-HMAC-SHA256)[ \t]+(?!\[REDACTED\])(?:[A-Za-z0-9_-]+=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'",;|&<>\]}\\]+)(?:[ \t]*,[ \t]*[A-Za-z0-9_-]+=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'",;|&<>\]}\\]+)){0,16}|"[^"\r\n]+"|'[^'\r\n]+'|[^\s'",;|&<>\]}\\]+)/gi;
const COOKIE_HEADER_RE = /\b((?:Set-)?Cookie\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\r\n]+)/gi;
const SECRET_WORD_BODY = String.raw`(?:[a-z0-9]+[-_])*(?:[a-z0-9]*(?:token|secret|passw(?:or)?d|passphrase|credential|(?:api|access|auth|client|private|public|signing|session|master|app|webhook|dd|gh|aws|cf)[_-]?key)|key|(?:proxy[-_])?authorization|auth|cookie)`;
const CLI_SECRET_FLAG_RE = new RegExp(`^--${SECRET_WORD_BODY}$`, 'i');
const CLI_SECRET_TEXT_RE = new RegExp(`((?:^|[\\s;|&('"])--${SECRET_WORD_BODY}(?:[ \\t]+|=))(?:(\\\\")((?:[^\\\\]|\\\\(?!"))*)(?:\\\\"|$)|(")((?:[^"\\\\]|\\\\.)*)(?:"|$)|(\\\\')((?:[^\\\\]|\\\\(?!'))*)(?:\\\\'|$)|(')((?:[^'\\\\]|\\\\.)*)(?:'|$)|(?!-|\\[REDACTED\\]|[;|&()<>\\r\\n])(?:[^\\s;|&()'"<>\\\\]|\\\\(?!["']))+)`, 'gi');
const TELEMETRY_SECRET_KEY_X_RE = /^x-(?:auth|api|key|token|secret)[^\s:=\\]*$/i;
const TELEMETRY_SECRET_KEY_WORD_RE = /(?:(?:token|secret|passw(?:or)?d|passphrase|credential|(?:api|access|auth|client|private|public|signing|session|master|app|webhook|dd|gh|aws|cf)[_-]?key)|(?:^|[-_])(?:key|(?:proxy[-_])?authorization|set[-_]?cookie|cookie|auth))(?:[-_]|$)/i;
const TELEMETRY_SECRET_RE = /(?<![A-Za-z0-9_-])((_?[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*|x-(?:auth|api|key|token|secret)[^\s:=\\'"]*)(?:\\?['"])?\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest|OAuth|Negotiate|AWS4-HMAC-SHA256)\s+)?)(?:(\\")((?:[^\\]|\\(?!"))*)(?:\\"|$)|(")((?:[^"\\]|\\.)*)(?:"|$)|(\\')((?:[^\\]|\\(?!'))*)(?:\\'|$)|(')((?:[^'\\]|\\.)*)(?:'|$)|(\[REDACTED\]|[^\s'",}\]]+))/gi;

function truncateForLog(value: string): string {
  return value.length > MAX_LOGGED_STRING ? `${value.substring(0, MAX_LOGGED_STRING)}... [truncated]` : value;
}

function replaceSecretMatch(
  _m: string,
  prefix: string,
  edq?: string,
  _edv?: string,
  dq?: string,
  _dv?: string,
  esq?: string,
  _esv?: string,
  sq?: string,
): string {
  const quote = edq ?? dq ?? esq ?? sq;
  return quote !== undefined ? `${prefix}${quote}[REDACTED]${quote}` : `${prefix}[REDACTED]`;
}

function replaceTelemetrySecretMatch(
  match: string,
  prefix: string,
  keyToken: string,
  edq?: string,
  edv?: string,
  dq?: string,
  dv?: string,
  esq?: string,
  esv?: string,
  sq?: string,
): string {
  if (!TELEMETRY_SECRET_KEY_X_RE.test(keyToken) && !TELEMETRY_SECRET_KEY_WORD_RE.test(keyToken)) return match;
  return replaceSecretMatch(match, prefix, edq, edv, dq, dv, esq, esv, sq);
}

const AUTH_SCHEME_FAST_RE = /\b(?:Bearer|Basic|Token|ApiKey|Digest|OAuth|Negotiate|AWS4-HMAC-SHA256)\s/i;
const COOKIE_FAST_RE = /cookie/i;
const SECRET_WORD_FAST_RE = /token|secret|pass(?:w|phrase)|credential|key|auth|cookie|x-api/i;
const BARE_JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;
const BARE_VENDOR_FAST_RE = /gh[pousr]_|github_pat_|AKIA|ASIA|sk-|xox[baprs]-|AIza|npm_/;
// [INTENT]: Short-flag credential forms (`curl -u user:pass`, `docker login -p PW`, `mysql -pPW`) that the `--secret-flag` scrubbers cannot see.
const SHORT_FLAG_FAST_RE = /\b(?:curl|wget|docker|podman|mysql|mysqldump|mysqladmin|mariadb|sshpass|redis-cli)\b/i;
const CURL_USER_TEXT_RE = /(\b(?:curl|wget)\b(?:(?!\b(?:curl|wget)\b)[^\n;|&])*?\s-u[ \t]*)(?!\[REDACTED\])([^\s'";|&()]+:[^\s'";|&()]+|"(?:\\.|[^"\\:\r\n])*:(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\:\r\n])*:(?:\\.|[^'\\\r\n])*')/gi;
const LOGIN_PW_TEXT_RE = /(\b(?:docker|podman)\s+login\b(?:(?!\b(?:docker|podman)\s+login\b)[^\n;|&])*?\s-p)(?:([ \t]+)(?!\[REDACTED\])(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s'"|&();-][^\s'";|&()]*)|(?!\[REDACTED\])(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s'";|&()]+))/gi;
const MYSQL_PW_TEXT_RE = /(\b(?:mysql|mysqldump|mysqladmin|mariadb)\b(?:(?!\b(?:mysql|mysqldump|mysqladmin|mariadb)\b)[^\n;|&])*?\s-p)(?!\[REDACTED\])("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s'";|&()]+)/gi;
const CURL_FAST_RE = /\b(?:curl|wget)\b/i;
const LOGIN_FAST_RE = /\b(?:docker|podman)\s+login\b/i;
const MYSQL_FAST_RE = /\b(?:mysql|mysqldump|mysqladmin|mariadb)\b/i;
const SSHPASS_FAST_RE = /\bsshpass\b/i;
const REDIS_CLI_FAST_RE = /\bredis-cli\b/i;
const SSHPASS_PW_TEXT_RE = /(\bsshpass\b(?:(?!\bsshpass\b)[^\n;|&])*?\s-p[ \t]*)(?!\[REDACTED\])("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s'";|&()]+)/gi;
const REDIS_AUTH_TEXT_RE = /(\bredis-cli\b(?:(?!\bredis-cli\b)[^\n;|&])*?\s-a[ \t]*)(?!\[REDACTED\])("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s'";|&()]+)/gi;
const BARE_VENDOR_TOKEN_RE = /(?<![A-Za-z0-9_-])(?:npm_[A-Za-z0-9]{36}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})(?![A-Za-z0-9_-])/g;

function stripTelemetryControlChars(value: string): string {
  const stripped = stripVTControlCharacters(value);
  let out = '';
  let last = 0;
  for (let i = 0; i < stripped.length; i++) {
    const code = stripped.charCodeAt(i);
    const isUnsafe = (code <= 0x1f && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f);
    if (isUnsafe) {
      if (i > last) out += stripped.slice(last, i);
      last = i + 1;
    }
  }
  return last === 0 ? stripped : `${out}${stripped.slice(last)}`;
}

function redactTelemetryCore(value: string, fromTail = false, maxWindow = MAX_LOGGED_STRING * 4): string {
  const preBounded = value.length > maxWindow
    ? (fromTail ? value.slice(-maxWindow) : value.slice(0, maxWindow))
    : value;
  const bounded = stripTelemetryControlChars(preBounded);
  if (bounded.length < 5) return bounded;
  let redacted = bounded;
  if (redacted.includes('://') && redacted.includes('@')) {
    redacted = redacted.replace(URL_CREDENTIAL_RE, (_m, s1?: string, u1?: string, _p1?: string, s2?: string) => (
      s1 !== undefined ? `${s1}${u1 ?? ''}:[REDACTED]@` : `${s2 ?? ''}[REDACTED]@`
    ));
  }
  const hasSep = redacted.includes(':') || redacted.includes('=');
  if (hasSep && COOKIE_FAST_RE.test(redacted)) {
    redacted = redacted.replace(COOKIE_HEADER_RE, '$1[REDACTED]');
  }
  const hasWs = redacted.includes(' ') || redacted.includes('\t') || redacted.includes('\n');
  if (hasWs && AUTH_SCHEME_FAST_RE.test(redacted)) {
    redacted = redacted.replace(BEARER_RE, '$1 [REDACTED]');
  }
  const hasDashFlag = redacted.includes('--');
  const hasSecretWord = (hasSep || (hasDashFlag && hasWs)) && SECRET_WORD_FAST_RE.test(redacted);
  if (hasSep && hasSecretWord) {
    redacted = redacted.replace(TELEMETRY_SECRET_RE, replaceTelemetrySecretMatch);
  }
  if (hasSecretWord && hasDashFlag && (hasSep || hasWs)) {
    redacted = redacted.replace(CLI_SECRET_TEXT_RE, replaceSecretMatch);
  }
  if (hasWs && redacted.includes('-')) {
    const hasDashP = redacted.includes('-p') || redacted.includes('-P');
    const hasDashU = redacted.includes('-u') || redacted.includes('-U');
    const hasDashA = redacted.includes('-a') || redacted.includes('-A');
    if ((hasDashP || hasDashU || hasDashA) && SHORT_FLAG_FAST_RE.test(redacted)) {
      if (hasDashU && CURL_FAST_RE.test(redacted)) {
        redacted = redacted.replace(CURL_USER_TEXT_RE, '$1[REDACTED]');
      }
      if (hasDashP && LOGIN_FAST_RE.test(redacted)) {
        redacted = redacted.replace(LOGIN_PW_TEXT_RE, '$1$2[REDACTED]');
      }
      if (hasDashP && MYSQL_FAST_RE.test(redacted)) {
        redacted = redacted.replace(MYSQL_PW_TEXT_RE, '$1[REDACTED]');
      }
      if (hasDashP && SSHPASS_FAST_RE.test(redacted)) {
        redacted = redacted.replace(SSHPASS_PW_TEXT_RE, '$1[REDACTED]');
      }
      if (hasDashA && REDIS_CLI_FAST_RE.test(redacted)) {
        redacted = redacted.replace(REDIS_AUTH_TEXT_RE, '$1[REDACTED]');
      }
    }
  }
  if (redacted.includes('eyJ')) {
    redacted = redacted.replace(BARE_JWT_RE, '[REDACTED]');
  }
  if (BARE_VENDOR_FAST_RE.test(redacted)) {
    redacted = redacted.replace(BARE_VENDOR_TOKEN_RE, '[REDACTED]');
  }
  return redacted;
}

/**
 * [INTENT]: Strip VT/control chars, then scrub URL credentials, auth headers, secret key-value fields, CLI secret flags, bare JWTs, and bare vendor tokens before writing logs/telemetry.
 */
export function redactTelemetryText(value: string): string {
  return truncateForLog(redactTelemetryCore(value));
}

/**
 * [INTENT]: Redact a bounded tail window (with at least a MAX_LOGGED_STRING lookbehind margin) before taking its final `maxChars` suffix so secrets straddling the tail slice boundary cannot leak suffixes.
 */
export function redactTelemetryTail(value: string, maxChars: number): string {
  if (!(maxChars > 0)) return '';
  const windowLimit = Math.max(maxChars + MAX_LOGGED_STRING, MAX_LOGGED_STRING * 4);
  const redacted = redactTelemetryCore(value, true, windowLimit);
  return redacted.length > maxChars ? redacted.slice(-maxChars) : redacted;
}

const MAX_REDACT_ITEMS = 200;
const MAX_REDACT_NODES = 2000;

const CURL_LIKE_CMDS: ReadonlySet<string> = new Set(['curl', 'wget']);
const MYSQL_LIKE_CMDS: ReadonlySet<string> = new Set(['mysql', 'mysqldump', 'mysqladmin', 'mariadb']);
const EXTRA_SECRET_FLAG_CMDS: ReadonlySet<string> = new Set(['docker', 'podman', 'sshpass', 'redis-cli']);

const WIN_CMD_EXT_RE = /\.(?:exe|cmd|bat)$/;

function commandBaseName(command: unknown): string {
  if (typeof command !== 'string') return '';
  const slash = Math.max(command.lastIndexOf('/'), command.lastIndexOf('\\'));
  const base = slash >= 0 ? command.slice(slash + 1) : command;
  return base.toLowerCase().replace(WIN_CMD_EXT_RE, '');
}

const ATTACHED_CURL_USER_RE = /^-[uU].+:/;

/** [INTENT]: Command-aware short-flag secret detection; returns `'attached'` when the value is glued to the flag, `'next'` when the following arg is the secret. */
function shortSecretFlagMode(cmd: string, hasLoginSubcommand: boolean, arg: string): 'attached' | 'next' | undefined {
  if (CURL_LIKE_CMDS.has(cmd)) {
    if (arg === '-u' || arg === '-U' || arg === '--user' || arg === '--proxy-user') return 'next';
    if (ATTACHED_CURL_USER_RE.test(arg)) return 'attached';
  }
  const isAttachedShortP = arg.startsWith('-p') && arg.length > 2;
  if (MYSQL_LIKE_CMDS.has(cmd) && isAttachedShortP) return 'attached';
  if (hasLoginSubcommand && isAttachedShortP) return 'attached';
  if (cmd === 'sshpass') {
    if (arg === '-p') return 'next';
    if (isAttachedShortP) return 'attached';
  }
  if (cmd === 'redis-cli') {
    if (arg === '-a') return 'next';
    if (arg.startsWith('-a') && arg.length > 2) return 'attached';
  }
  if (hasLoginSubcommand && arg === '-p') return 'next';
  return undefined;
}

const PASSTHROUGH_WRAPPER_CMDS: ReadonlySet<string> = new Set(['sudo', 'doas', 'env', 'nohup', 'nice', 'time', 'stdbuf', 'command', 'exec', 'wsl']);

/** [INTENT]: Resolve the real tool behind a transparent wrapper (`sudo mysql -pPW`) so short-flag redaction still applies. */
function effectiveRedactionCommand(command: unknown, args: unknown): string {
  const cmd = commandBaseName(command);
  if (!PASSTHROUGH_WRAPPER_CMDS.has(cmd) || !Array.isArray(args)) return cmd;
  for (const a of args) {
    if (typeof a !== 'string' || a.startsWith('-')) continue;
    const base = commandBaseName(a);
    if (CURL_LIKE_CMDS.has(base) || MYSQL_LIKE_CMDS.has(base) || EXTRA_SECRET_FLAG_CMDS.has(base)) return base;
  }
  return cmd;
}

function redactArrayForLog(
  items: readonly unknown[],
  depth: number,
  ancestors: WeakSet<object>,
  budget: { remaining: number },
  cmd = '',
): unknown[] {
  const len = Math.min(items.length, MAX_REDACT_ITEMS);
  const outArr = new Array<unknown>(len);
  let hasLoginSubcommand = false;
  if (cmd === 'docker' || cmd === 'podman') {
    for (let j = 0; j < len; j++) {
      if (items[j] === 'login') { hasLoginSubcommand = true; break; }
    }
  }
  let redactNext = false;
  for (let i = 0; i < len; i++) {
    const v: unknown = items[i];
    if (redactNext) {
      redactNext = false;
      if (typeof v === 'string' && !v.startsWith('-')) {
        outArr[i] = '[REDACTED]';
        continue;
      }
    }
    if (typeof v === 'string' && v.startsWith('-') && cmd !== '') {
      if (CURL_LIKE_CMDS.has(cmd)) {
        if (v.startsWith('--user=')) { outArr[i] = '--user=[REDACTED]'; continue; }
        if (v.startsWith('--proxy-user=')) { outArr[i] = '--proxy-user=[REDACTED]'; continue; }
      }
      const mode = shortSecretFlagMode(cmd, hasLoginSubcommand, v);
      if (mode === 'attached') {
        outArr[i] = `${v.slice(0, 2)}[REDACTED]`;
        continue;
      }
      if (mode === 'next') redactNext = true;
    }
    if (typeof v === 'string' && v.startsWith('--') && CLI_SECRET_FLAG_RE.test(v)) redactNext = true;
    outArr[i] = redactPayloadForLog(v, depth + 1, ancestors, budget);
  }
  return outArr;
}

/**
 * [INTENT]: Redacted, size-bounded, cycle-safe deep copy of an arbitrary payload for issue logs.
 * [INVARIANT]: Never preserves values of secret-like keys (env tokens, API keys), functions, or secret strings in returned log objects.
 */
export function redactPayloadForLog(
  value: unknown,
  depth = 0,
  ancestors?: WeakSet<object>,
  budget?: { remaining: number },
): unknown {
  if (typeof value === 'string') return redactTelemetryText(value);
  if (typeof value === 'bigint' || typeof value === 'symbol') return String(value);
  if (typeof value === 'function') return '[Function]';
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (value instanceof URL) return redactTelemetryText(value.href);
  if (Error.isError(value) || value instanceof Error) {
    return { name: value.name, message: redactTelemetryText(value.message) };
  }
  const seen = ancestors ?? new WeakSet<object>();
  const nodeBudget = budget ?? { remaining: MAX_REDACT_NODES };
  if (seen.has(value)) return '[Circular]';
  if (depth > 6) return '[depth-limit]';
  if (nodeBudget.remaining <= 0) return '[node-limit]';
  nodeBudget.remaining -= 1;

  seen.add(value);
  try {
    if (Array.isArray(value)) return redactArrayForLog(value, depth, seen, nodeBudget);
    const out: Record<string, unknown> = {};
    Object.setPrototypeOf(out, null);
    const cmd = effectiveRedactionCommand(Reflect.get(value, 'command'), Reflect.get(value, 'args'));
    let keyCount = 0;
    for (const k of Object.keys(value)) {
      if (keyCount >= MAX_REDACT_ITEMS) {
        out['__truncatedKeys'] = '[key-limit]';
        break;
      }
      keyCount += 1;
      const v: unknown = Reflect.get(value, k);
      out[k] = SECRET_FIELD_RE.test(k) && v !== null && v !== undefined && v !== ''
        ? '[REDACTED]'
        : k === 'args' && Array.isArray(v) && cmd !== ''
          ? redactArrayForLog(v, depth + 1, seen, nodeBudget, cmd)
          : redactPayloadForLog(v, depth + 1, seen, nodeBudget);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

const isObjRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function shallowMapEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!isObjRec(a) || !isObjRec(b)) return false;
  let n = 0;
  for (const k in a) {
    if (!Object.hasOwn(a, k)) continue;
    n += 1;
    if (!Object.hasOwn(b, k) || a[k] !== b[k]) return false;
  }
  for (const k in b) {
    if (Object.hasOwn(b, k)) n -= 1;
  }
  return n === 0;
}

export function hasPayloadChanged(pre: unknown, cur: unknown): boolean {
  if (pre === cur) return false;
  if (!isObjRec(pre) || !isObjRec(cur)) return true;
  let n = 0;
  for (const k in pre) {
    if (!Object.hasOwn(pre, k)) continue;
    n += 1;
    if (!Object.hasOwn(cur, k)) return true;
    const pv = pre[k];
    const cv = cur[k];
    if (pv === cv) continue;
    if (k === 'args') {
      if (!Array.isArray(pv) || !Array.isArray(cv) || pv.length !== cv.length || pv.some((v, i) => v !== cv[i])) return true;
    } else if (k === 'env' || k === 'webhookHeaders') {
      if (!shallowMapEq(pv, cv)) return true;
    } else {
      return true;
    }
  }
  for (const k in cur) {
    if (Object.hasOwn(cur, k)) n -= 1;
  }
  return n !== 0;
}

// [INVARIANT]: Redacts payload fields for issue logs and strips internally injected `bypassInterceptors: true` when `preInterceptorPayload` is provided (`pre !== undefined`) and lacks it.
export function sanitizeLoggedIssuePayload(payload: unknown, extra?: Record<string, unknown>): { safePayload: unknown; internalStallBypass: boolean } {
  const safePayload = redactPayloadForLog(payload);
  const pre = extra?.['preInterceptorPayload'];
  const callerSentBypass =
    pre !== null &&
    pre !== undefined &&
    typeof pre === 'object' &&
    'bypassInterceptors' in pre &&
    pre.bypassInterceptors === true;
  if (
    safePayload !== null &&
    safePayload !== undefined &&
    typeof safePayload === 'object' &&
    !Array.isArray(safePayload) &&
    'bypassInterceptors' in safePayload &&
    safePayload.bypassInterceptors === true &&
    !callerSentBypass &&
    pre !== undefined
  ) {
    const cleaned: Record<string, unknown> = {};
    Object.setPrototypeOf(cleaned, null);
    for (const [k, v] of Object.entries(safePayload)) {
      if (k !== 'bypassInterceptors') {
        cleaned[k] = v;
      }
    }
    return { safePayload: cleaned, internalStallBypass: true };
  }
  return { safePayload, internalStallBypass: false };
}
