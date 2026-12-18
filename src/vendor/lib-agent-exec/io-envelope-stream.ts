// @ts-nocheck
/** [INTENT]: Streaming JSON-envelope accumulator and tail parser for IOController. */
import { extractEnvelope, isEnvelopeObject, parseEnvelopeFromTail } from './io-utils.js';

export const PENDING_STDOUT_LIMIT = 1024 * 1024;

export function firstNonWhitespaceCharCode(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 32 || (code >= 9 && code <= 13) || code === 0xfeff) continue;
    if (code > 127) {
      const trimmed = text.slice(i).trimStart();
      return trimmed.length > 0 ? trimmed.charCodeAt(0) : -1;
    }
    return code;
  }
  return -1;
}

export class EnvelopeStreamState {
  private _envelopeTail = '';
  private _lastParsedEnvelope: Record<string, unknown> | null = null;
  private consumedEnvelopeIsLatest = false;
  private pendingStdoutChunks: string[] = [];
  private pendingStdoutLen = 0;
  private pendingStartsWithBrace = false;

  public get pendingLength(): number { return this.pendingStdoutLen; }
  public get envelopeTail(): string { return this._envelopeTail; }

  public get pendingStdout(): string {
    return this.pendingStdoutChunks.length <= 1 ? (this.pendingStdoutChunks[0] ?? '') : this.pendingStdoutChunks.join('');
  }

  public set pendingStdout(val: string) {
    this.pendingStdoutChunks = val.length > 0 ? [val] : [];
    this.pendingStdoutLen = val.length;
    this.pendingStartsWithBrace = val.length > 0 && firstNonWhitespaceCharCode(val) === 123;
  }

  private drainPendingStdout(): string {
    const joined = this.pendingStdout;
    this.pendingStdoutChunks.length = 0;
    this.pendingStdoutLen = 0;
    this.pendingStartsWithBrace = false;
    return joined;
  }

  private clearLastEnvelope(): void {
    this._lastParsedEnvelope = null;
    this.consumedEnvelopeIsLatest = false;
  }

  public getParsedEnvelope(expectJsonEnvelope: boolean, stdoutTail: string, pending = this.pendingStdout): Record<string, unknown> | null {
    if (!expectJsonEnvelope) return null;
    const tailToParse = this.consumedEnvelopeIsLatest
      ? pending
      : (pending || this._envelopeTail || stdoutTail);
    if (tailToParse.trim().length > 0) {
      const current = parseEnvelopeFromTail(tailToParse);
      if (current !== null) return current;
    }
    return this._lastParsedEnvelope;
  }

  public updateTail(decoded: string, expectJsonEnvelope: boolean): void {
    if (!expectJsonEnvelope) return;
    if (decoded.length >= 65536) {
      this._envelopeTail = decoded.slice(-65536);
    } else {
      const nextEnv = this._envelopeTail + decoded;
      this._envelopeTail = nextEnv.length > 131072 ? nextEnv.slice(-65536) : nextEnv;
    }
  }

  private tryConsumeEnvelopeLine(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}') || (!trimmed.includes('status') && !trimmed.includes('\\u'))) return false;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isEnvelopeObject(parsed)) return false;
      this._lastParsedEnvelope = parsed;
      this.consumedEnvelopeIsLatest = true;
      return true;
    } catch (err: unknown) {
      if (!(err instanceof SyntaxError)) console.error(`[agent-exec] envelope check error: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private consumeCompletedEnvelopeLines(completed: string, outParts: string[]): void {
    const hasEnvelopeState = this.consumedEnvelopeIsLatest || this._lastParsedEnvelope !== null;
    if (!completed.includes('{')) {
      if (hasEnvelopeState && firstNonWhitespaceCharCode(completed) !== -1) this.clearLastEnvelope();
      outParts.push(`${completed}\n`);
      return;
    }
    const firstNl = completed.indexOf('\n');
    if (firstNl === -1) {
      if (this.tryConsumeEnvelopeLine(completed)) return;
      if (hasEnvelopeState && firstNonWhitespaceCharCode(completed) !== -1) this.clearLastEnvelope();
      outParts.push(`${completed}\n`);
      return;
    }
    let lineStart = 0;
    let copiedUntil = 0;
    while (lineStart <= completed.length) {
      const nlIdx = completed.indexOf('\n', lineStart);
      const lineEnd = nlIdx === -1 ? completed.length : nlIdx;
      const line = completed.slice(lineStart, lineEnd);
      if (this.tryConsumeEnvelopeLine(line)) {
        if (lineStart > copiedUntil) outParts.push(completed.slice(copiedUntil, lineStart));
        copiedUntil = nlIdx === -1 ? completed.length : nlIdx + 1;
      } else if ((this.consumedEnvelopeIsLatest || this._lastParsedEnvelope !== null) && firstNonWhitespaceCharCode(line) !== -1) {
        this.clearLastEnvelope();
      }
      if (nlIdx === -1) break;
      lineStart = nlIdx + 1;
    }
    if (copiedUntil < completed.length) {
      outParts.push(`${completed.slice(copiedUntil)}\n`);
    } else if (copiedUntil === 0) {
      outParts.push(`${completed}\n`);
    }
  }

  public processStreaming(decoded: string): string {
    if (decoded.length === 0) return '';
    if (this.pendingStdoutLen + decoded.length > PENDING_STDOUT_LIMIT) {
      this.clearLastEnvelope();
      return this.drainPendingStdout() + decoded;
    }
    // [INVARIANT]: `pendingStdoutChunks` holds zero '\n'; accumulating chunks avoids O(N^2) JSRopeString flattening.
    const chunkLastNl = decoded.lastIndexOf('\n');
    if (chunkLastNl === -1) {
      if (this.pendingStartsWithBrace) { this.pendingStdoutChunks.push(decoded); this.pendingStdoutLen += decoded.length; return ''; }
      const firstCh = firstNonWhitespaceCharCode(decoded);
      if (firstCh === 123 || firstCh === -1) {
        if (firstCh === 123) this.pendingStartsWithBrace = true;
        this.pendingStdoutChunks.push(decoded);
        this.pendingStdoutLen += decoded.length;
        return '';
      }
      this.clearLastEnvelope();
      return this.drainPendingStdout() + decoded;
    }
    const outParts: string[] = [];
    if (chunkLastNl > 0) this.pendingStdoutChunks.push(decoded.slice(0, chunkLastNl));
    this.consumeCompletedEnvelopeLines(this.drainPendingStdout(), outParts);
    const trailing = decoded.slice(chunkLastNl + 1);
    if (trailing.length > 0) {
      const firstCh = firstNonWhitespaceCharCode(trailing);
      if (firstCh === 123 || firstCh === -1) {
        if (firstCh === 123) this.pendingStartsWithBrace = true;
        this.pendingStdoutChunks.push(trailing);
        this.pendingStdoutLen = trailing.length;
      } else { this.clearLastEnvelope(); outParts.push(trailing); }
    }
    return outParts.join('');
  }

  // [INTENT]: Extracts JSON envelope data from the final output chunk without truncating standard logs.
  // [INVARIANT]: Validates envelope shape via extractEnvelope; non-envelope stdout is returned verbatim to the caller.
  public finalizeStdout(decoded: string, expectJsonEnvelope: boolean): string {
    if (!expectJsonEnvelope) return decoded;
    let pending = this.drainPendingStdout() + decoded;
    if (firstNonWhitespaceCharCode(pending) === -1) return pending;
    if (pending.length > PENDING_STDOUT_LIMIT) {
      this.clearLastEnvelope();
      return pending;
    }
    let parsedEnvelope = false;
    const result = extractEnvelope(pending);
    if (result !== null) {
      const idx = result.start;
      const afterEnv = pending.slice(result.end);
      if (afterEnv.trim().length === 0) {
        parsedEnvelope = true;
        this._lastParsedEnvelope = result.parsed;
        this.consumedEnvelopeIsLatest = true;
        const beforeEnv = pending.slice(0, idx);
        pending = beforeEnv.trim().length === 0
          ? ''
          : (beforeEnv.endsWith('\n') ? beforeEnv : `${beforeEnv}\n`);
      }
    }
    if (!parsedEnvelope) this.clearLastEnvelope();
    return pending;
  }
}
