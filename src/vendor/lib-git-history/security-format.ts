// @ts-nocheck
/**
 * [INTENT]: Pure URL validation, credential scrubbing, control-char stripping, and Markdown/Slack escaping helpers.
 */

const SAFE_REPO_HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::([1-9]\d{0,4}))?$/i;
const SLACK_ID_RE = /^[UW][A-Z0-9_]{4,31}$/;
const NEWLINE_INLINE_RE = /\r\n|\r|\n|\u2028|\u2029/g;
const NEWLINE_MULTILINE_RE = /\r\n|\r|\u2028|\u2029/g;
const MARKDOWN_URL_ESCAPE_RE = /[()[\]\\\s]/g;
const MARKDOWN_INLINE_RE = /[\\[\]<>`~|]/g;
const MARKDOWN_INLINE_EMPH_RE = /[\\[\]<>`~|*_]/g;
const MARKDOWN_LINE_MARKER_RE = /^([ \t]*)(?:(\d+)([.)])|([#*+\-=|]))/gm;
const SLACK_MRKDWN_RE = /[&<>`]/g;
const SLACK_MRKDWN_PIPE_RE = /[&<>`|]/g;
const SLACK_EMPH_EDGE_RE = /(^|[\s(>])([_~])|([_~])(?=[\s).,;:!?<]|$)/g;
const WHITESPACE_CHAR_RE = /\s/;
const URL_AUTHORITY_STOP_RE = /[/?#]/;
const SLACK_STAR_RE = /\*/g;

export function hasControlChar(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

function isSchemeCharCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 43 || code === 45 || code === 46;
}

function isSchemePrefixCharCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
}

// [BOUNDARY]: Linear-time char-code scan (avoids regex backtracking) redacting scheme://userinfo@ up to /, ?, #, or control/whitespace.
export function scrubCredentialUrls(text: string): string {
  if (!text.includes('://')) return text;
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const sep = text.indexOf('://', cursor);
    if (sep === -1) { out += text.slice(cursor); break; }
    let schemeStart = sep;
    while (schemeStart > cursor && sep - schemeStart < 32 && isSchemeCharCode(text.charCodeAt(schemeStart - 1))) {
      schemeStart--;
    }
    const validPrev = schemeStart === 0 || !isSchemeCharCode(text.charCodeAt(schemeStart - 1));
    const validScheme = schemeStart < sep && isSchemePrefixCharCode(text.charCodeAt(schemeStart)) && validPrev;
    const afterScheme = sep + 3;
    if (!validScheme) {
      out += text.slice(cursor, afterScheme);
      cursor = afterScheme;
      continue;
    }
    let pos = afterScheme;
    let atIdx = -1;
    while (pos < text.length) {
      const ch = text.charCodeAt(pos);
      if (ch === 64) { atIdx = pos; }
      if (ch === 47 || ch === 63 || ch === 35 || ch <= 32 || ch === 127) break;
      pos++;
    }
    if (atIdx > afterScheme) {
      out += `${text.slice(cursor, afterScheme)}***@`;
      cursor = atIdx + 1;
    } else {
      out += text.slice(cursor, pos > afterScheme ? pos : afterScheme);
      cursor = pos > afterScheme ? pos : afterScheme;
    }
  }
  return out;
}

export function parseSafeHttpUrl(url: string): URL | null {
  if (!url || hasControlChar(url) || WHITESPACE_CHAR_RE.test(url) || url.includes('\\')) return null;
  const schemeEnd = url.indexOf('://');
  if (schemeEnd === -1) return null;
  const afterScheme = url.slice(schemeEnd + 3);
  const authEnd = afterScheme.search(URL_AUTHORITY_STOP_RE);
  const authority = authEnd === -1 ? afterScheme : afterScheme.slice(0, authEnd);
  if (authority.includes('@')) return null;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0 && !parsed.username && !parsed.password ? parsed : null;
  } catch {
    return null;
  }
}

export function isSafeHttpUrl(url: string): boolean {
  return parseSafeHttpUrl(url) !== null;
}

export function isSafeRepoHost(host: string): boolean {
  if (!host || host.includes('..')) return false;
  const match = SAFE_REPO_HOST_RE.exec(host);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number.parseInt(match[1], 10);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

export function sanitizeRepoPathSegments(repoPath: string): string | null {
  if (!repoPath || repoPath.includes('\\') || hasControlChar(repoPath)) return null;
  const segments = repoPath.split('/');
  if (segments.length === 0) return null;
  const encoded: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
    encoded.push(encodeURIComponent(seg));
  }
  return encoded.join('/');
}

export function encodeTrackerIssueToken(token: string): string | null {
  if (!token || hasControlChar(token) || token.includes('\\')) return null;
  const segments = token.split('/');
  const encoded: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg === '@') return null;
    encoded.push(encodeURIComponent(seg));
  }
  return encoded.join('/');
}

export function isValidSlackId(id: string): boolean {
  return SLACK_ID_RE.test(id);
}

export function escapeMarkdownUrl(url: string): string | null {
  const parsed = parseSafeHttpUrl(url);
  return parsed ? parsed.href.replace(MARKDOWN_URL_ESCAPE_RE, (ch) => encodeURIComponent(ch)) : null;
}

// [BOUNDARY]: Strips C0/C1 control chars and Unicode Bidi overrides (Trojan Source) while optionally flattening line/paragraph separators.
function isUnsafeDisplayChar(c: number, flattenNewlines: boolean): boolean {
  if (c < 0x20) return flattenNewlines || (c !== 0x09 && c !== 0x0a && c !== 0x0d);
  if (c >= 0x7f && c <= 0x9f) return true;
  if (c === 0x061c || c === 0x200e || c === 0x200f) return true;
  return (c >= (flattenNewlines ? 0x2028 : 0x202a) && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
}

function filterUnsafeChars(text: string, flattenNewlines: boolean): string {
  let firstBad = -1;
  for (let i = 0; i < text.length; i++) {
    if (isUnsafeDisplayChar(text.charCodeAt(i), flattenNewlines)) { firstBad = i; break; }
  }
  if (firstBad === -1) return text;
  let out = text.slice(0, firstBad);
  let keepStart = firstBad;
  for (let i = firstBad; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (!isUnsafeDisplayChar(c, flattenNewlines)) continue;
    if (i > keepStart) out += text.slice(keepStart, i);
    if (flattenNewlines && (c === 0x09 || c === 0x0a || c === 0x0d || c === 0x2028 || c === 0x2029)) out += ' ';
    keepStart = i + 1;
  }
  return keepStart < text.length ? out + text.slice(keepStart) : out;
}

export function stripUnsafeDisplayChars(text: string): string {
  return filterUnsafeChars(text, false);
}

export function sanitizeLogText(text: string): string {
  return filterUnsafeChars(text, true);
}

export function escapeMarkdownInline(text: string, escapeEmphasis = false): string {
  const flat = stripUnsafeDisplayChars(text).replace(NEWLINE_INLINE_RE, ' ');
  const re = escapeEmphasis ? MARKDOWN_INLINE_EMPH_RE : MARKDOWN_INLINE_RE;
  return flat.replace(re, (ch) => (ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : `\\${ch}`));
}

export function escapeMarkdownMultiline(text: string): string {
  const normalized = stripUnsafeDisplayChars(text).replace(NEWLINE_MULTILINE_RE, '\n');
  const escaped = normalized.replace(MARKDOWN_INLINE_EMPH_RE, (ch) => (ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : `\\${ch}`));
  return escaped.replace(
    MARKDOWN_LINE_MARKER_RE,
    (_m: string, ws: string, digits?: string, punct?: string, sym?: string) =>
      digits ? `${ws}${digits}\\${punct ?? '.'}` : `${ws}\\${sym ?? ''}`,
  );
}

export function escapeSlackMrkdwn(
  text: string,
  escapePipe = false,
  singleLine = false,
  stripStars = false,
  neutralizeEmph = false,
): string {
  const clean = stripUnsafeDisplayChars(text);
  let normalized = singleLine ? clean.replace(NEWLINE_INLINE_RE, ' ') : clean.replace(NEWLINE_MULTILINE_RE, '\n');
  if (stripStars) normalized = normalized.replace(SLACK_STAR_RE, '');
  if (neutralizeEmph) {
    normalized = normalized.replace(SLACK_EMPH_EDGE_RE, (_m: string, p1?: string, p2?: string, p3?: string) =>
      p2 ? `${p1 ?? ''}${p2}\u200B` : `\u200B${p3 ?? ''}`,
    );
  }
  const re = escapePipe ? SLACK_MRKDWN_PIPE_RE : SLACK_MRKDWN_RE;
  return normalized.replace(re, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '`' ? "'" : '&#124;'));
}
