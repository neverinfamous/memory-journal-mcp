// @ts-nocheck
/**
 * [INTENT]: Deterministic O(N) Git raw-commit-object and folded `History-*` trailer parser
 * and surgical trailer replacer for `--amend` and `--rescore`.
 *
 * [BOUNDARY]: Zero I/O and zero multi-token regexes. Preserves 2-space continuation
 * folding and `\u200B` blank-paragraph markers inside multi-line `History-Entry` trailers.
 */

import {
  normalizeLineEndings,
  parseCanonicalPositiveInt,
  parseStrictScoreNumber,
} from './commit-cli-help.js';
import { isValidCategory, type CommitCategory } from './commit-journal.js';

const HEX_SHA_40_RE = /^[0-9a-f]{40}$/i;

const KNOWN_HISTORY_KEYS: ReadonlySet<string> = new Set([
  'History-Category',
  'History-Entry',
  'History-Significance',
  'History-Impact',
  'History-Confidence',
  'History-Validation',
  'History-Journal',
  'History-Journal-Project',
]);

export interface GitActorIdentity {
  readonly name: string;
  readonly email: string;
  readonly date: string;
}

export interface ParsedGitCommitObject {
  readonly sha: string;
  readonly treeSha: string;
  readonly parents: readonly string[];
  readonly author: GitActorIdentity;
  readonly committer: GitActorIdentity;
  readonly hasSignature: boolean;
  readonly rawMessage: string;
}

export interface ParsedExistingCommitPayload {
  readonly header: string;
  readonly msgBody?: string | undefined;
  readonly cleanMsg: string;
  readonly hasHistoryEntryTrailer: boolean;
  readonly historyEntry: string;
  readonly category?: CommitCategory | undefined;
  readonly significance?: string | undefined;
  readonly impact?: number | undefined;
  readonly confidence?: number | undefined;
  readonly validation?: 'passed' | 'none' | 'failed' | undefined;
  readonly journal: boolean;
  readonly journalProject?: number | undefined;
}

function parseActorHeader(rawRest: string, label: string): GitActorIdentity {
  const trimmed = rawRest.trim();
  const lastSpace = trimmed.lastIndexOf(' ');
  const prevSpace = lastSpace > 0 ? trimmed.lastIndexOf(' ', lastSpace - 1) : -1;
  if (lastSpace === -1 || prevSpace === -1) {
    throw new Error(`Malformed Git ${label} header in commit object.`);
  }
  const date = trimmed.slice(prevSpace + 1).trim();
  const identityPart = trimmed.slice(0, prevSpace).trim();
  const ltIdx = identityPart.lastIndexOf('<');
  if (ltIdx === -1 || !identityPart.endsWith('>')) {
    throw new Error(`Malformed Git ${label} email in commit object.`);
  }
  const name = identityPart.slice(0, ltIdx).trim();
  const email = identityPart.slice(ltIdx + 1, -1).trim();
  if (name.length === 0 || email.length === 0 || date.length === 0) {
    throw new Error(`Incomplete Git ${label} identity in commit object.`);
  }
  return { name, email, date };
}

// [INVARIANT]: Leading-space lines are folded Git header continuations (gpgsig/mergetag) and must be skipped so continuation payloads cannot spoof tree, parent, author, or committer headers.
function parseCommitHeaderLine(
  line: string,
  parents: string[],
  state: {
    treeSha: string;
    author: GitActorIdentity | undefined;
    committer: GitActorIdentity | undefined;
    hasSignature: boolean;
  },
): void {
  if (line.startsWith(' ')) return;
  if (line.startsWith('tree ')) {
    state.treeSha = line.slice(5).trim().toLowerCase();
    return;
  }
  if (line.startsWith('parent ')) {
    parents.push(line.slice(7).trim().toLowerCase());
    return;
  }
  if (line.startsWith('author ')) {
    state.author = parseActorHeader(line.slice(7), 'author');
    return;
  }
  if (line.startsWith('committer ')) {
    state.committer = parseActorHeader(line.slice(10), 'committer');
    return;
  }
  if (
    line.startsWith('gpgsig ') ||
    line.startsWith('gpgsig-sha256 ') ||
    line.startsWith('mergetag ')
  ) {
    state.hasSignature = true;
  }
}

export function parseRawGitCommitObject(sha: string, rawObject: string): ParsedGitCommitObject {
  const normalized = normalizeLineEndings(rawObject);
  const splitIdx = normalized.indexOf('\n\n');
  if (splitIdx === -1) {
    throw new Error(`Malformed Git commit object for ${sha.slice(0, 7)} (missing header boundary).`);
  }
  const headerBlock = normalized.slice(0, splitIdx);
  const rawMessage = normalized.slice(splitIdx + 2);
  const parents: string[] = [];
  const state: {
    treeSha: string;
    author: GitActorIdentity | undefined;
    committer: GitActorIdentity | undefined;
    hasSignature: boolean;
  } = {
    treeSha: '',
    author: undefined,
    committer: undefined,
    hasSignature: false,
  };

  for (const line of headerBlock.split('\n')) {
    parseCommitHeaderLine(line, parents, state);
  }
  if (
    !HEX_SHA_40_RE.test(sha) ||
    !HEX_SHA_40_RE.test(state.treeSha) ||
    !parents.every((p) => HEX_SHA_40_RE.test(p)) ||
    state.author === undefined ||
    state.committer === undefined
  ) {
    throw new Error(`Incomplete Git commit headers for ${sha.slice(0, 7)}.`);
  }
  return {
    sha,
    treeSha: state.treeSha,
    parents,
    author: state.author,
    committer: state.committer,
    hasSignature: state.hasSignature,
    rawMessage,
  };
}

export function parseHistoryKeyLine(line: string): { key: string; value: string } | null {
  if (!line.startsWith('History-')) return null;
  const colonIdx = line.indexOf(':');
  if (colonIdx === -1) return null;
  const key = line.slice(0, colonIdx);
  if (!KNOWN_HISTORY_KEYS.has(key)) return null;
  const rawVal = line.slice(colonIdx + 1);
  const value = rawVal.startsWith(' ') ? rawVal.slice(1) : rawVal;
  return { key, value };
}

export function findTrailingHistoryBlockStart(lines: readonly string[]): number {
  let sepIdx = lines.length - 1;
  while (sepIdx >= 0 && lines[sepIdx] !== '') sepIdx--;
  if (sepIdx <= 0 || sepIdx >= lines.length - 1) return -1;
  const candidateStart = sepIdx + 1;
  let sawHistoryKey = false;
  let inHistoryEntry = false;
  for (let i = candidateStart; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const parsed = parseHistoryKeyLine(line);
    if (parsed !== null) {
      sawHistoryKey = true;
      inHistoryEntry = parsed.key === 'History-Entry';
      continue;
    }
    if (inHistoryEntry && line.startsWith('  ')) continue;
    inHistoryEntry = false;
  }
  return sawHistoryKey ? candidateStart : -1;
}

interface MutableParsedTrailers {
  hasHistoryEntryTrailer: boolean;
  entryLines: string[];
  category?: CommitCategory;
  significance?: string;
  impact?: number;
  confidence?: number;
  validation?: 'passed' | 'none' | 'failed';
  journal: boolean;
  journalProject?: number;
  preservedNonHistoryLines: string[];
}

function applyParsedHistoryKey(state: MutableParsedTrailers, key: string, value: string): void {
  const trimmed = value.trim();
  switch (key) {
    case 'History-Entry':
      state.hasHistoryEntryTrailer = true;
      state.entryLines.length = 0;
      state.entryLines.push(value === '\u200B' ? '' : value);
      break;
    case 'History-Category':
      if (isValidCategory(trimmed)) state.category = trimmed;
      break;
    case 'History-Significance':
      if (trimmed.length > 0) state.significance = trimmed;
      break;
    case 'History-Impact': {
      const n = parseStrictScoreNumber(trimmed);
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1) state.impact = n;
      break;
    }
    case 'History-Confidence': {
      const n = parseStrictScoreNumber(trimmed);
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1) state.confidence = n;
      break;
    }
    case 'History-Validation':
      if (trimmed === 'passed' || trimmed === 'none' || trimmed === 'failed') state.validation = trimmed;
      break;
    case 'History-Journal':
      state.journal = trimmed === 'true';
      break;
    case 'History-Journal-Project': {
      const p = parseCanonicalPositiveInt(trimmed);
      if (typeof p === 'number' && Number.isSafeInteger(p) && p > 0) state.journalProject = p;
      break;
    }
    default:
      break;
  }
}

// [INVARIANT]: Non-History-* lines in the trailing trailer paragraph (e.g., Co-authored-by:, Signed-off-by:) are preserved in cleanMsg so --amend retains standard Git trailers while regenerating only History-* trailers.
export function parseExistingCommitPayload(rawMessage: string): ParsedExistingCommitPayload {
  const clean = normalizeLineEndings(rawMessage).replace(/\n+$/, '');
  const lines = clean.split('\n');
  const blockStart = findTrailingHistoryBlockStart(lines);
  const msgEnd = blockStart === -1 ? lines.length : blockStart - 1;
  const msgLines = lines.slice(0, msgEnd);
  while (msgLines.length > 1 && (msgLines[msgLines.length - 1] ?? '').trim() === '') {
    msgLines.pop();
  }
  const header = (msgLines[0] ?? '').trim();
  const restBody = msgLines.slice(1).join('\n');
  const hasNonEmptyBody = restBody.trim().length > 0;
  const msgBody = hasNonEmptyBody ? restBody.replace(/^\n+/, '') : undefined;
  const baseCleanMsg = hasNonEmptyBody ? `${header}\n${restBody}` : header;

  const state: MutableParsedTrailers = {
    hasHistoryEntryTrailer: false,
    entryLines: [],
    journal: false,
    preservedNonHistoryLines: [],
  };

  if (blockStart !== -1) {
    let inEntry = false;
    for (let i = blockStart; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const parsed = parseHistoryKeyLine(line);
      if (parsed !== null) {
        inEntry = parsed.key === 'History-Entry';
        applyParsedHistoryKey(state, parsed.key, parsed.value);
        continue;
      }
      if (inEntry && line.startsWith('  ')) {
        const unfolded = line.slice(2);
        state.entryLines.push(unfolded === '\u200B' ? '' : unfolded);
      } else {
        inEntry = false;
        state.preservedNonHistoryLines.push(line);
      }
    }
  }

  const cleanMsg =
    state.preservedNonHistoryLines.length > 0
      ? `${baseCleanMsg}\n\n${state.preservedNonHistoryLines.join('\n')}`
      : baseCleanMsg;

  return {
    header,
    ...(msgBody !== undefined ? { msgBody } : {}),
    cleanMsg,
    hasHistoryEntryTrailer: state.hasHistoryEntryTrailer,
    historyEntry: state.entryLines.join('\n'),
    ...(state.category !== undefined ? { category: state.category } : {}),
    ...(state.significance !== undefined ? { significance: state.significance } : {}),
    ...(state.impact !== undefined ? { impact: state.impact } : {}),
    ...(state.confidence !== undefined ? { confidence: state.confidence } : {}),
    ...(state.validation !== undefined ? { validation: state.validation } : {}),
    journal: state.journal,
    ...(state.journalProject !== undefined ? { journalProject: state.journalProject } : {}),
  };
}

// [INVARIANT]: Surgically edits only History-Impact (and optional History-Category), leaving multi-line History-Entry continuations and body lines untouched.
export function replaceHistoryTrailers(
  rawMessage: string,
  nextImpact: number,
  nextCategory?: CommitCategory
): string {
  const normalized = normalizeLineEndings(rawMessage);
  const trailingNewline = normalized.endsWith('\n');
  const lines = normalized.replace(/\n+$/, '').split('\n');
  const blockStart = findTrailingHistoryBlockStart(lines);

  if (blockStart === -1) {
    const appended: string[] = [];
    if (nextCategory !== undefined) appended.push(`History-Category: ${nextCategory}`);
    appended.push(`History-Impact: ${String(nextImpact)}`);
    const out = `${lines.join('\n')}\n\n${appended.join('\n')}`;
    return trailingNewline ? `${out}\n` : out;
  }

  let replacedImpact = false;
  let replacedCategory = false;
  for (let i = blockStart; i < lines.length; i++) {
    const parsed = parseHistoryKeyLine(lines[i] ?? '');
    if (parsed === null) continue;
    if (parsed.key === 'History-Impact') {
      lines[i] = `History-Impact: ${String(nextImpact)}`;
      replacedImpact = true;
    } else if (parsed.key === 'History-Category' && nextCategory !== undefined) {
      lines[i] = `History-Category: ${nextCategory}`;
      replacedCategory = true;
    }
  }
  if (nextCategory !== undefined && !replacedCategory) {
    lines.splice(blockStart, 0, `History-Category: ${nextCategory}`);
  }
  if (!replacedImpact) {
    lines.push(`History-Impact: ${String(nextImpact)}`);
  }
  const joined = lines.join('\n');
  return trailingNewline ? `${joined}\n` : joined;
}
