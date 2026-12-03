// @ts-nocheck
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
const TELEMETRY_SECRET_RE = /(?<![A-Za-z0-9_-])(([A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*|x-(?:auth|api|key|token|secret)[^\s:=\\'"]*)(?:\\?['"])?\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest|OAuth|Negotiate|AWS4-HMAC-SHA256)\s+)?)(?:(\\")((?:[^\\]|\\(?!"))*)(?:\\"|$)|(")((?:[^"\\]|\\.)*)(?:"|$)|(\\')((?:[^\\]|\\(?!'))*)(?:\\'|$)|(')((?:[^'\\]|\\.)*)(?:'|$)|(\[REDACTED\]|[^\s'",}\]]+))/gi;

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

/**
 * [INTENT]: Scrub URL credentials, auth headers, and secret key-value fields before writing logs/telemetry.
 */
export function redactTelemetryText(value: string): string {
  const bounded = value.length > MAX_LOGGED_STRING * 4 ? value.slice(0, MAX_LOGGED_STRING * 4) : value;
  if (bounded.length < 5) return truncateForLog(bounded);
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
  const hasWs = redacted.includes(' ') || redacted.includes('\t');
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
  return truncateForLog(redacted);
}

const MAX_REDACT_ITEMS = 200;
const MAX_REDACT_NODES = 2000;

function redactArrayForLog(
  items: readonly unknown[],
  depth: number,
  ancestors: WeakSet<object>,
  budget: { remaining: number },
): unknown[] {
  const len = Math.min(items.length, MAX_REDACT_ITEMS);
  const outArr = new Array<unknown>(len);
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
    if (typeof v === 'string' && v.startsWith('--') && CLI_SECRET_FLAG_RE.test(v)) redactNext = true;
    outArr[i] = redactPayloadForLog(v, depth + 1, ancestors, budget);
  }
  return outArr;
}

/**
 * [INTENT]: Redacted, size-bounded, cycle-safe deep copy of an arbitrary payload for issue logs.
 * [INVARIANT]: Never writes values of secret-like keys (env tokens, API keys), functions, or secret strings to disk.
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
