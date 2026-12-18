// @ts-nocheck
/**
 * [INTENT]: Leaf-layer linear shell segment tokenizer (`posix` and `pwsh` quoting, `$'...'` ANSI-C escapes,
 * parameter/command substitution tracking, and unquoted redirection token boundaries).
 */
import { decodeAnsiCString } from './shell-subst.js';

const REDIR_FD_PREFIX_RE = /^(?:\d+|&)$/;

export interface ShellSegmentToken {
  readonly text: string;
  readonly hasUnquotedRedir: boolean;
}

export interface HerestrPrefixTokens {
  readonly tokens: ShellSegmentToken[];
  readonly endsWithUnescapedWs: boolean;
}

export function consumeAnsiCSingleQuoted(seg: string, contentStart: number): { decoded: string; nextIdx: number } {
  let esc = false;
  let end = seg.length;
  for (let i = contentStart; i < seg.length; i++) {
    const ch = seg.charAt(i);
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === "'") { end = i; break; }
  }
  return { decoded: decodeAnsiCString(seg.slice(contentStart, end)), nextIdx: end < seg.length ? end : seg.length - 1 };
}

export function tokenizeHerestrPrefix(seg: string, isPwsh = false): HerestrPrefixTokens {
  const escCh = isPwsh ? '`' : '\\';
  const tokens: ShellSegmentToken[] = [];
  let cur = '';
  let quote = '';
  let esc = false;
  let hasToken = false;
  let hasUnquotedRedir = false;
  let parenDepth = 0;
  let paramDepth = 0;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg.charAt(i);
    if (esc) { cur += ch; esc = false; hasToken = true; continue; }
    if (quote === '"') {
      if (ch === escCh) { esc = true; continue; }
      if (isPwsh && ch === '"' && seg[i + 1] === '"') { cur += '"'; i++; continue; }
      if (ch === '"') { quote = ''; continue; }
      cur += ch;
      continue;
    }
    if (quote === "'") {
      if (isPwsh && ch === "'" && seg[i + 1] === "'") { cur += "'"; i++; continue; }
      if (ch === "'") { quote = ''; continue; }
      cur += ch;
      continue;
    }
    if (ch === escCh) { esc = true; hasToken = true; continue; }
    if (!isPwsh && ch === '$' && seg[i + 1] === "'") {
      const { decoded, nextIdx } = consumeAnsiCSingleQuoted(seg, i + 2);
      cur += decoded;
      hasToken = true;
      i = nextIdx;
      continue;
    }
    if (!isPwsh && ch === '$' && seg[i + 1] === '"') { quote = '"'; hasToken = true; i++; continue; }
    if (ch === "'" || ch === '"') { quote = ch; hasToken = true; continue; }
    if (!isPwsh && (ch === '$' || parenDepth > 0 || paramDepth > 0)) {
      if (ch === '$' && seg[i + 1] === '(') { parenDepth++; cur += '$('; hasToken = true; i++; continue; }
      if (ch === '$' && seg[i + 1] === '{') { paramDepth++; cur += '${'; hasToken = true; i++; continue; }
      if (ch === '(' && parenDepth > 0) parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === '{' && paramDepth > 0) paramDepth++;
      else if (ch === '}' && paramDepth > 0) paramDepth--;
      if (parenDepth > 0 || paramDepth > 0 || ch === ')' || ch === '}') { cur += ch; hasToken = true; continue; }
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (hasToken) { tokens.push({ text: cur, hasUnquotedRedir }); cur = ''; hasToken = false; hasUnquotedRedir = false; }
      continue;
    }
    if (ch === '<' || ch === '>') {
      if (!hasUnquotedRedir && hasToken && !REDIR_FD_PREFIX_RE.test(cur)) {
        tokens.push({ text: cur, hasUnquotedRedir: false });
        cur = '';
      }
      hasUnquotedRedir = true;
      cur += ch;
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push({ text: cur, hasUnquotedRedir });
  return { tokens, endsWithUnescapedWs: !hasToken };
}

export function tokenizeShellSegmentDetailed(seg: string, isPwsh = false): ShellSegmentToken[] {
  return tokenizeHerestrPrefix(seg, isPwsh).tokens;
}

export function tokenizeShellSegment(seg: string, isPwsh = false): string[] {
  return tokenizeShellSegmentDetailed(seg, isPwsh).map(tok => tok.text);
}
