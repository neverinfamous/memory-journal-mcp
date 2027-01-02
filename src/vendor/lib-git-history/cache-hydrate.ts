// @ts-nocheck
// [INTENT]: Pure SQLite row deserialization, structural validation, and deterministic key ordering for cached CommitEntry records.
// [BOUNDARY]: Zero `bun:sqlite` or runtime `zod`/`./schema.js` imports (type-only schema imports) so Node-vendored consumers stay isolated.
import { MAX_ARRAY_LENGTH, MAX_PARSED_FILES } from './constants.js';
import type { CommitEntry, FileStatus } from './schema.js';
import {
  copySafePlainValue, copySafeStringArrayRecord, copyStrictStringRecord, sanitizeLogText,
} from './security-utils.js';

const PARSE_FAIL = Symbol('parse_fail');

function parseJsonCol(raw: unknown, columnName: string, commitHash: string): unknown {
  if (raw === null || raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string') return PARSE_FAIL;
  try { return JSON.parse(raw) as unknown; }
  catch (err: unknown) {
    console.warn(`[lib-git-history] Warning: Failed to parse cached JSON column '${columnName}' for commit ${sanitizeLogText(commitHash)}: ${sanitizeLogText(err instanceof Error ? err.message : String(err))}`);
    return PARSE_FAIL;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const isString = (v: unknown): v is string => typeof v === 'string';
export const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);
const isAnyValue = (_v: unknown): _v is unknown => true;
const isFiniteNumOrStr = (v: unknown): v is number | string => (typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string');

const checkNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function isFileStatus(v: unknown): v is FileStatus {
  if (!isRecord(v) || !isNonEmptyString(v['status']) || !isNonEmptyString(v['file'])) return false;
  if (v['oldFile'] !== undefined && typeof v['oldFile'] !== 'string') return false;
  if (v['similarityScore'] !== undefined && (!checkNonNegInt(v['similarityScore']) || v['similarityScore'] > 100)) return false;
  if (v['insertions'] !== undefined && !checkNonNegInt(v['insertions'])) return false;
  if (v['deletions'] !== undefined && !checkNonNegInt(v['deletions'])) return false;
  if (v['isBinary'] !== undefined && typeof v['isBinary'] !== 'boolean') return false;
  return v['language'] === undefined || typeof v['language'] === 'string';
}

const isAssociatedIssue = (v: unknown): v is { issue: string; action: string | null } =>
  isRecord(v) && isNonEmptyString(v['issue']) && (v['action'] === null || typeof v['action'] === 'string');

function sanitizeFileStatus(f: FileStatus): FileStatus {
  const out: FileStatus = { status: f.status, file: f.file };
  if (f.oldFile !== undefined) out.oldFile = f.oldFile;
  if (f.similarityScore !== undefined) out.similarityScore = f.similarityScore;
  if (f.insertions !== undefined) out.insertions = f.insertions;
  if (f.deletions !== undefined) out.deletions = f.deletions;
  if (f.isBinary !== undefined) out.isBinary = f.isBinary;
  if (f.language !== undefined) out.language = f.language;
  return out;
}

function parseCommitSize(raw: unknown): CommitEntry['size'] | undefined | null {
  if (raw === null || raw === undefined) return undefined;
  return raw === 'XS' || raw === 'S' || raw === 'M' || raw === 'L' || raw === 'XL' ? raw : null;
}

// [INVARIANT]: Tri-state return (`undefined` = empty/SQL NULL, `null` = corrupt/out-of-bounds -> callers must reject the row so warm cache recovers via git re-fetch).
export function parseJsonArray<T>(raw: unknown, col: string, hash: string, guard: (v: unknown) => v is T): T[] | undefined | null {
  const parsed = parseJsonCol(raw, col, hash);
  if (parsed === undefined) return undefined;
  const maxItems = col === 'files' ? MAX_PARSED_FILES : MAX_ARRAY_LENGTH;
  if (parsed === PARSE_FAIL || !Array.isArray(parsed) || parsed.length > maxItems || !parsed.every(guard)) return null;
  return parsed;
}

export function parseValidatedMetadata(rawMeta: unknown, hash: string): CommitEntry['metadata'] | undefined | null {
  const parsed = parseJsonCol(rawMeta, 'metadata', hash);
  if (parsed === undefined) return undefined;
  if (parsed === PARSE_FAIL || !isRecord(parsed)) return null;
  const meta: NonNullable<CommitEntry['metadata']> = {};
  if (parsed['category'] !== undefined) { if (!isStringArray(parsed['category']) || parsed['category'].length > MAX_ARRAY_LENGTH) return null; meta.category = parsed['category']; }
  if (parsed['entry'] !== undefined) { if (!isStringArray(parsed['entry']) || parsed['entry'].length > MAX_ARRAY_LENGTH) return null; meta.entry = parsed['entry']; }
  if (parsed['significance'] !== undefined) { if (typeof parsed['significance'] !== 'string') return null; meta.significance = parsed['significance']; }
  if (parsed['impact'] !== undefined) { if (!isFiniteNumOrStr(parsed['impact'])) return null; meta.impact = parsed['impact']; }
  if (parsed['trust'] !== undefined) { if (!isFiniteNumOrStr(parsed['trust'])) return null; meta.trust = parsed['trust']; }
  if (parsed['confidence'] !== undefined) { if (!isFiniteNumOrStr(parsed['confidence'])) return null; meta.confidence = parsed['confidence']; }
  if (parsed['validation'] !== undefined) { if (typeof parsed['validation'] !== 'string') return null; meta.validation = parsed['validation']; }
  if (parsed['customTrailers'] !== undefined) {
    if (!isRecord(parsed['customTrailers'])) return null;
    const trailers = copySafeStringArrayRecord(parsed['customTrailers']);
    if (!trailers) return null;
    meta.customTrailers = trailers;
  }
  return meta;
}

const SCALAR_STR_FIELDS = [
  'email', 'committer', 'committerEmail', 'committerDate', 'type', 'scope',
  'breakingChangeDescription', 'revertedCommit', 'cleanSubject', 'body', 'patch', 'slackId',
] as const;
const SCALAR_INT_FIELDS = ['fileCount', 'totalInsertions', 'totalDeletions'] as const;

function hydrateScalarFields(row: Record<string, unknown>, entry: CommitEntry): boolean {
  for (const k of SCALAR_STR_FIELDS) { const v = row[k]; if (typeof v === 'string') entry[k] = v; }
  const sz = parseCommitSize(row['size']);
  if (sz === null) return false;
  if (sz !== undefined) entry.size = sz;
  for (const k of SCALAR_INT_FIELDS) { const v = row[k]; if (v !== null && v !== undefined) { if (!checkNonNegInt(v)) return false; entry[k] = v; } }
  if (row['isBreaking'] === 1) entry.isBreaking = true; if (row['isRevert'] === 1) entry.isRevert = true; if (row['isRebased'] === 1) entry.isRebased = true;
  if (row['isBodyTruncated'] === 1) entry.isBodyTruncated = true; if (row['isFilesTruncated'] === 1) entry.isFilesTruncated = true; if (row['isPatchTruncated'] === 1) entry.isPatchTruncated = true; if (row['isCorrupted'] === 1) entry.isCorrupted = true;
  return true;
}

function hydrateJsonFields(row: Record<string, unknown>, entry: CommitEntry, hash: string): boolean {
  const parents = parseJsonArray(row['parents'], 'parents', hash, isString);
  const refs = parseJsonArray(row['refs'], 'refs', hash, isString);
  const tags = parseJsonArray(row['tags'], 'tags', hash, isString);
  const files = parseJsonArray(row['files'], 'files', hash, isFileStatus);
  const metadata = parseValidatedMetadata(row['metadata'], hash);
  const references = parseJsonArray(row['references'], 'references', hash, isString);
  const coAuthors = parseJsonArray(row['coAuthors'], 'coAuthors', hash, isString);
  const reviewers = parseJsonArray(row['reviewers'], 'reviewers', hash, isString);
  const associatedIssues = parseJsonArray(row['associatedIssues'], 'associatedIssues', hash, isAssociatedIssue);
  const validationErrors = parseJsonArray(row['validationErrors'], 'validationErrors', hash, isAnyValue);
  if (parents === null || refs === null || tags === null || files === null || metadata === null ||
      references === null || coAuthors === null || reviewers === null || associatedIssues === null || validationErrors === null) return false;
  const rawTrailers = parseJsonCol(row['trailersObj'], 'trailersObj', hash);
  if (rawTrailers !== undefined) {
    if (rawTrailers === PARSE_FAIL || !isRecord(rawTrailers)) return false;
    const safeTrailers = copyStrictStringRecord(rawTrailers);
    if (!safeTrailers) return false;
    entry.trailersObj = safeTrailers;
  }
  if (parents !== undefined) entry.parents = parents; if (refs !== undefined) entry.refs = refs;
  if (tags !== undefined) entry.tags = tags; if (files !== undefined) entry.files = files.map(sanitizeFileStatus);
  if (metadata !== undefined) entry.metadata = metadata; if (references !== undefined) entry.references = references;
  if (coAuthors !== undefined) entry.coAuthors = coAuthors; if (reviewers !== undefined) entry.reviewers = reviewers;
  if (associatedIssues !== undefined) entry.associatedIssues = associatedIssues.map((a) => ({ issue: a.issue, action: a.action }));
  if (validationErrors !== undefined) entry.validationErrors = validationErrors.map((e) => copySafePlainValue(e));
  return true;
}

// [INVARIANT]: Emit hydrated keys in the same order as buildCommitEntryObject (parser-batch.ts) for byte-for-byte deterministic JSON on warm cache hits.
function orderCommitEntry(s: CommitEntry): CommitEntry {
  const o: CommitEntry = { commit: s.commit, author: s.author, date: s.date, subject: s.subject };
  if (s.totalInsertions !== undefined) o.totalInsertions = s.totalInsertions; if (s.totalDeletions !== undefined) o.totalDeletions = s.totalDeletions;
  if (s.parents !== undefined) o.parents = s.parents; if (s.refs !== undefined) o.refs = s.refs; if (s.tags !== undefined) o.tags = s.tags;
  if (s.email !== undefined) o.email = s.email; if (s.slackId !== undefined) o.slackId = s.slackId;
  if (s.committer !== undefined) o.committer = s.committer; if (s.committerEmail !== undefined) o.committerEmail = s.committerEmail;
  if (s.committerDate !== undefined) o.committerDate = s.committerDate; if (s.type !== undefined) o.type = s.type;
  if (s.scope !== undefined) o.scope = s.scope; if (s.isBreaking !== undefined) o.isBreaking = s.isBreaking;
  if (s.cleanSubject !== undefined) o.cleanSubject = s.cleanSubject; if (s.size !== undefined) o.size = s.size;
  if (s.files !== undefined) o.files = s.files; if (s.fileCount !== undefined) o.fileCount = s.fileCount;
  if (s.isFilesTruncated !== undefined) o.isFilesTruncated = s.isFilesTruncated; if (s.associatedIssues !== undefined) o.associatedIssues = s.associatedIssues;
  if (s.patch !== undefined) o.patch = s.patch; if (s.isPatchTruncated !== undefined) o.isPatchTruncated = s.isPatchTruncated;
  if (s.metadata !== undefined) o.metadata = s.metadata; if (s.references !== undefined) o.references = s.references;
  if (s.coAuthors !== undefined) o.coAuthors = s.coAuthors; if (s.reviewers !== undefined) o.reviewers = s.reviewers;
  if (s.trailersObj !== undefined) o.trailersObj = s.trailersObj; if (s.isRevert !== undefined) o.isRevert = s.isRevert;
  if (s.revertedCommit !== undefined) o.revertedCommit = s.revertedCommit; if (s.breakingChangeDescription !== undefined) o.breakingChangeDescription = s.breakingChangeDescription;
  if (s.isRebased !== undefined) o.isRebased = s.isRebased; if (s.isBodyTruncated !== undefined) o.isBodyTruncated = s.isBodyTruncated;
  if (s.body !== undefined) o.body = s.body; if (s.validationErrors !== undefined) o.validationErrors = s.validationErrors;
  if (s.isCorrupted !== undefined) o.isCorrupted = s.isCorrupted;
  return o;
}

export function hydrateCachedRow(rawRow: unknown): CommitEntry | null {
  if (!isRecord(rawRow) || !isNonEmptyString(rawRow['commit_hash']) || !isNonEmptyString(rawRow['author']) || !isNonEmptyString(rawRow['date']) || typeof rawRow['subject'] !== 'string') {
    console.warn('[lib-git-history] Warning: Failed to validate cached SQLite row shape');
    return null;
  }
  const hash = rawRow['commit_hash'];
  const entry: CommitEntry = { commit: hash, author: rawRow['author'], date: rawRow['date'], subject: rawRow['subject'] };
  if (!hydrateScalarFields(rawRow, entry) || !hydrateJsonFields(rawRow, entry, hash)) {
    console.warn(`[lib-git-history] Warning: Failed to parse cached commit ${sanitizeLogText(hash)}`);
    return null;
  }
  return orderCommitEntry(entry);
}
