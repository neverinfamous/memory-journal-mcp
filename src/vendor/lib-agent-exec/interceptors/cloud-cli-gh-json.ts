// @ts-nocheck
import { ANSI_RESET, ANSI_WARN, sanitizeBannerToken } from '../ansi.js';
import {
  GH_SUBCMD_BOOL_OVERLAP,
  GH_VALUE_FLAGS,
  collectCliSubcommands,
  isGhBooleanOverlap,
  scanGhShortCluster,
} from './cloud-cli-gh.js';

const GH_LOWERCASE_JSON_FIELDS: ReadonlySet<string> = new Set([
  'additions', 'assignees', 'assets', 'author', 'body', 'closed', 'comments', 'commits',
  'conclusion', 'created', 'deletions', 'description', 'digest', 'email', 'environment',
  'event', 'files', 'id', 'jobs', 'labels', 'language', 'languages', 'license', 'lines',
  'login', 'merged', 'milestone', 'name', 'number', 'owner', 'parent', 'path', 'project',
  'reactions', 'ref', 'repository', 'reviews', 'sha', 'size', 'state', 'status', 'tag',
  'title', 'topics', 'type', 'updated', 'url', 'user', 'value', 'values', 'version',
  'visibility', 'watchers', 'workflow',
]);

const GH_IDENT_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const GH_UPPER_CHAR_RE = /[A-Z]/;
const GH_JSON_FIELD_GROUP_RE = /^[a-zA-Z][a-zA-Z0-9_]*(?:(?:\s*,\s*|\s+)[a-zA-Z][a-zA-Z0-9_]*)*,?$/;
const GH_JSON_SPLIT_RE = /[\s,]+/;
const GH_WS_RE = /\s/;

function isLikelyGhJsonFieldToken(tok: string): boolean {
  return GH_IDENT_RE.test(tok) && (GH_UPPER_CHAR_RE.test(tok) || GH_LOWERCASE_JSON_FIELDS.has(tok));
}

// [INVARIANT]: A jq program whose string literals already balance (`gsub("\""; "")`) is valid as passed under `shell:false`; only unbalanced programs carry PowerShell `\"` artifacts worth healing.
function hasBalancedJqStrings(raw: string): boolean {
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString && ch === '\\') { i++; continue; }
    if (ch === '"') inString = !inString;
    else if (!inString && ch === '\\') return false;
  }
  return !inString;
}

function unescapeJqQuotes(raw: string): string {
  if (hasBalancedJqStrings(raw)) return raw;
  // [INVARIANT]: Linear scan handles arbitrary backslash runs without regex backtracking.
  let out = '';
  let slashes = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\') {
      slashes++;
      continue;
    }
    if (ch === '"' && slashes > 0) {
      out += '\\'.repeat(slashes - (slashes % 2 === 1 ? 1 : 0)) + '"';
      slashes = 0;
      continue;
    }
    if (slashes > 0) {
      out += '\\'.repeat(slashes);
      slashes = 0;
    }
    out += ch ?? '';
  }
  if (slashes > 0) out += '\\'.repeat(slashes);
  return out;
}

function collectTrailingJsonFieldTokens(
  args: readonly string[],
  startIdx: number,
  limit: number,
  isSearchCmd: boolean,
  initialToken?: string,
): { fields: string[]; trailingCount: number } {
  const fields: string[] = [];
  let sawCommaToken = false;
  if (initialToken !== undefined) {
    if (!GH_JSON_FIELD_GROUP_RE.test(initialToken)) return { fields: [], trailingCount: 0 };
    fields.push(initialToken);
    if (initialToken.includes(',')) sawCommaToken = true;
    if (sawCommaToken && !initialToken.endsWith(',')) return { fields, trailingCount: 0 };
  }
  let j = startIdx + 1;
  while (j < limit) {
    const tok = args[j];
    if (tok === undefined || !GH_JSON_FIELD_GROUP_RE.test(tok)) break;
    const prevTok = fields[fields.length - 1];
    // [INVARIANT]: For gh search, space-separated tokens after --json <field> are search query terms, while other subcommands absorb trailing JSON field tokens.
    if (prevTok !== undefined && !prevTok.endsWith(',') && (isSearchCmd || !isLikelyGhJsonFieldToken(tok))) break;
    fields.push(tok);
    j++;
    if (tok.includes(',')) sawCommaToken = true;
    if (sawCommaToken && !tok.endsWith(',')) break;
  }
  const trailingCount = fields.length - (initialToken !== undefined ? 1 : 0);
  return { fields, trailingCount };
}

function normalizeSpaceSeparatedJsonFields(
  args: string[], startIdx: number, limit: number, isSearchCmd: boolean, onSync?: () => void,
): { nextLimit: number; spliced: boolean } {
  const { fields } = collectTrailingJsonFieldTokens(args, startIdx, limit, isSearchCmd);
  if (fields.length === 0) {
    const nextTok = args[startIdx + 1];
    if (nextTok !== undefined && (GH_WS_RE.test(nextTok) || nextTok.includes(',,') || nextTok.startsWith(',') || nextTok.endsWith(','))) {
      const parts = nextTok.trim().split(GH_JSON_SPLIT_RE).filter(Boolean);
      if (parts.length > 0 && parts.every((part) => GH_IDENT_RE.test(part))) {
        const normalized = parts.join(',');
        args[startIdx + 1] = normalized;
        onSync?.();
        console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Normalizing gh --json fields from '${sanitizeBannerToken(nextTok)}' to '${sanitizeBannerToken(normalized)}'... (Frictionless Recovery)${ANSI_RESET}`);
      }
    }
    return { nextLimit: limit, spliced: false };
  }
  const rawJoined = fields.join(',');
  if (fields.length === 1 && !GH_WS_RE.test(rawJoined) && !rawJoined.includes(',,') && !rawJoined.startsWith(',') && !rawJoined.endsWith(',')) {
    return { nextLimit: limit, spliced: false };
  }
  const normalized = rawJoined.trim().split(GH_JSON_SPLIT_RE).filter(Boolean).join(',');
  if (fields.length === 1 && rawJoined === normalized) return { nextLimit: limit, spliced: false };
  args.splice(startIdx + 1, fields.length, normalized);
  onSync?.();
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Normalizing gh --json fields from '${sanitizeBannerToken(fields.join(' '))}' to '${sanitizeBannerToken(normalized)}'... (Frictionless Recovery)${ANSI_RESET}`);
  return { nextLimit: limit - (fields.length - 1), spliced: fields.length > 1 };
}

function normalizeEqualsJsonFields(
  args: string[], idx: number, jsonVal: string, limit: number, isSearchCmd: boolean, onSync?: () => void,
): { nextLimit: number; spliced: boolean } {
  const { fields, trailingCount } = collectTrailingJsonFieldTokens(args, idx, limit, isSearchCmd, jsonVal);
  if (trailingCount > 0) {
    const rawJoined = fields.join(',');
    const normalized = rawJoined.trim().split(GH_JSON_SPLIT_RE).filter(Boolean).join(',');
    args.splice(idx, 1 + trailingCount, `--json=${normalized}`);
    onSync?.();
    console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Normalizing gh --json fields from '${sanitizeBannerToken(fields.join(' '))}' to '${sanitizeBannerToken(normalized)}'... (Frictionless Recovery)${ANSI_RESET}`);
    return { nextLimit: limit - trailingCount, spliced: true };
  }
  if (GH_WS_RE.test(jsonVal) || jsonVal.includes(',,') || jsonVal.startsWith(',') || jsonVal.endsWith(',')) {
    const parts = jsonVal.trim().split(GH_JSON_SPLIT_RE).filter(Boolean);
    if (parts.length > 0 && parts.every((part) => GH_IDENT_RE.test(part))) {
      const normalized = parts.join(',');
      args[idx] = `--json=${normalized}`;
      onSync?.();
      console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Normalizing gh --json fields from '${sanitizeBannerToken(jsonVal)}' to '${sanitizeBannerToken(normalized)}'... (Frictionless Recovery)${ANSI_RESET}`);
    }
  }
  return { nextLimit: limit, spliced: false };
}

function healGhClusterJqOperand(
  args: string[],
  nextIdx: number,
  limit: number,
  onSync?: () => void,
): void {
  if (nextIdx >= limit) return;
  const jqArg = args[nextIdx];
  if (jqArg === undefined || !jqArg.includes('\\"')) return;
  const normalized = unescapeJqQuotes(jqArg);
  if (normalized === jqArg) return;
  args[nextIdx] = normalized;
  onSync?.();
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Healing escaped quotes in gh -q expression from '${sanitizeBannerToken(jqArg)}' to '${sanitizeBannerToken(normalized)}'... (Frictionless Recovery)${ANSI_RESET}`);
}

// [SIDE-EFFECT]: Splices `args` in place, invokes `onSync`, emits stderr banners, and returns adjusted `--` offset (`nextDdIdx`).
export function normalizeGhJsonAndJqArgs(args: string[], onSync?: () => void, precomputedPosArgs?: readonly string[], preDdIdx?: number): { spliced: boolean; sawJson: boolean; nextDdIdx: number } {
  const posArgs = precomputedPosArgs ?? collectCliSubcommands(args, GH_VALUE_FLAGS);
  const isSearchCmd = posArgs[0] === 'search';
  const ddIdx = preDdIdx !== undefined ? preDdIdx : args.indexOf('--');
  let limit = ddIdx === -1 ? args.length : ddIdx;
  let splicedTokens = false;
  let sawJson = false;
  for (let i = 0; i < limit; i++) {
    const currentArg = args[i];
    if (currentArg === undefined) continue;
    if (currentArg === '--') break;
    if (currentArg === '--json') {
      sawJson = true;
      if (i + 1 < limit) {
        const res = normalizeSpaceSeparatedJsonFields(args, i, limit, isSearchCmd, onSync);
        limit = res.nextLimit;
        if (res.spliced) splicedTokens = true;
        if (i + 1 < limit) i++;
      }
    } else if (currentArg.startsWith('--json=')) {
      sawJson = true;
      const res = normalizeEqualsJsonFields(args, i, currentArg.slice('--json='.length), limit, isSearchCmd, onSync);
      limit = res.nextLimit;
      if (res.spliced) splicedTokens = true;
    } else if ((currentArg === '--jq' || currentArg === '-q') && i + 1 < limit) {
      const jqArg = args[i + 1];
      if (jqArg !== undefined && jqArg.includes('\\"')) {
        const normalized = unescapeJqQuotes(jqArg);
        if (normalized !== jqArg) { args[i + 1] = normalized; onSync?.(); console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Healing escaped quotes in gh --jq expression from '${sanitizeBannerToken(jqArg)}' to '${sanitizeBannerToken(normalized)}'... (Frictionless Recovery)${ANSI_RESET}`); }
      }
      i++;
    } else if (currentArg.startsWith('--jq=') || currentArg.startsWith('-q=')) {
      const eqIdx = currentArg.indexOf('=');
      const jqPrefix = currentArg.slice(0, eqIdx + 1);
      const jqVal = currentArg.slice(eqIdx + 1);
      if (jqVal.includes('\\"')) {
        const normalized = unescapeJqQuotes(jqVal);
        if (normalized !== jqVal) { args[i] = `${jqPrefix}${normalized}`; onSync?.(); console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Healing escaped quotes in gh --jq expression from '${sanitizeBannerToken(jqVal)}' to '${sanitizeBannerToken(normalized)}'... (Frictionless Recovery)${ANSI_RESET}`); }
      }
    } else if (currentArg.startsWith('-')) {
      const wantsJq = currentArg.includes('q');
      const cluster = scanGhShortCluster(currentArg, posArgs, wantsJq);
      if (cluster !== null) {
        if (wantsJq && cluster.consumesNext && cluster.flags.at(-1) === '-q') {
          healGhClusterJqOperand(args, i + 1, limit, onSync);
        }
        if (cluster.consumesNext && i + 1 < limit) i++;
      } else if (GH_VALUE_FLAGS.has(currentArg) && i + 1 < limit) {
        const nextTok = args[i + 1] ?? '';
        const isBoolOverlap = isGhBooleanOverlap(currentArg, posArgs) || (GH_SUBCMD_BOOL_OVERLAP.has(currentArg) && nextTok.startsWith('-'));
        if (!isBoolOverlap) i++;
      }
    }
  }
  return { spliced: splicedTokens, sawJson, nextDdIdx: ddIdx === -1 ? -1 : limit };
}
