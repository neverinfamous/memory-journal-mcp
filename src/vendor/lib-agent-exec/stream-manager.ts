// @ts-nocheck
import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';

const ESC = String.fromCharCode(27);
const CSI = String.fromCharCode(155);
const BEL = String.fromCharCode(7);
const ANSI_TRANSLATE_REGEX = new RegExp(`${ESC}\\[(?:([0]?K)|(2K)|(2J)|(H))`, 'g');
const LONG_CSI_REGEX = new RegExp(`[${ESC}${CSI}]\\[[\\x30-\\x3F]*[\\x20-\\x2F]*[\\x40-\\x7E]`, 'g');
const OSC_REGEX = new RegExp(`[${ESC}${CSI}]][^\\x07${ESC}]*(?:\\x07|${ESC}\\\\)`, 'g');
const COMPLETE_OSC_REGEX = new RegExp(`^[${ESC}${CSI}]][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`);
const COMPLETE_CSI_REGEX = new RegExp(`^(?:[${ESC}${CSI}]\\[|${CSI})[()#]*[\\x30-\\x3F]*[\\x20-\\x2F]*[\\x40-\\x7E]`);
const DCS_START_REGEX = new RegExp(`^[${ESC}${CSI}][PX^_]`);
const DCS_COMPLETE_REGEX = new RegExp(`^[${ESC}${CSI}][PX^_].*?(?:${ESC}\\\\|\\x07)`, 's');

const DEFENSIVE_LINE_LIMIT = 2 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_LENGTH = 1024 * 1024 * 1024;
const MAX_SAFE_LINE_LENGTH = 50000;
const MAX_ANSI_SEQ_LENGTH_OSC = 2048;
const MAX_ANSI_SEQ_LENGTH_CSI = 50;

interface StreamState {
  ansiBuffer: string;
  lineBuffer: string;
  lineDirty: boolean;
  flushedResolved: string;
  length: number;
  truncated: boolean;
}

const EMPTY_WRITABLES: Writable[] = [];

// [INVARIANT]: `flushedResolved` tracks incremental line diffs while `writeData` splits untruncated file streams from truncated/JSON-suppressed std streams.
export class StreamManager {
  private state: { out: StreamState; err: StreamState } = {
    out: { ansiBuffer: '', lineBuffer: '', lineDirty: false, flushedResolved: '', length: 0, truncated: false },
    err: { ansiBuffer: '', lineBuffer: '', lineDirty: false, flushedResolved: '', length: 0, truncated: false }
  };

  constructor(
    private truncateOutputLength?: number,
    private outStream?: Writable,
    private errStream?: Writable,
    private isJson: boolean = false
  ) {
    if (outStream || errStream) {
      this.truncateOutputLength = truncateOutputLength ?? DEFAULT_MAX_OUTPUT_LENGTH;
    }
  }

  private getState(isErr: boolean): StreamState {
    return isErr ? this.state.err : this.state.out;
  }

  private stripAnsi(str: string): string {
    if (!str.includes(ESC) && !str.includes(CSI)) {
      return str;
    }

    // Preserve Erase in Line/Whole Line semantics by translating them to \u001A (Substitute)
    // before stripping ANSI codes, so they can be processed dynamically in resolveCarriageReturns
    let preProcessed = str.replace(
      ANSI_TRANSLATE_REGEX,
      (_m, k0: string | undefined, k2: string | undefined, j2: string | undefined) => {
        if (k0 !== undefined) return '\u001A';
        if (k2 !== undefined) return '\r\u001A';
        if (j2 !== undefined) return '\n--- [Screen Cleared] ---\n';
        return '\n--- [Cursor Home] ---\n';
      },
    );

    // Node's stripVTControlCharacters restricts number length to 4 chars. Add a broad pass to catch overlong edge-cases.
    preProcessed = preProcessed.replace(LONG_CSI_REGEX, '');
    if (!preProcessed.includes('\u001b') && !preProcessed.includes('\u009b')) {
      return preProcessed;
    }
    if (preProcessed.includes('\u001b]') || preProcessed.includes('\u009b]')) {
      preProcessed = preProcessed.replace(OSC_REGEX, '');
    }

    return stripVTControlCharacters(preProcessed);
  }

  private resolveCarriageReturns(str: string): string {
    if (!str.includes('\r') && !str.includes('\b') && !str.includes('\u001A')) {
      return str;
    }
    if (!str.includes('\b') && !str.includes('\u001A') && str.indexOf('\r') === str.length - 1) {
      return str.slice(0, -1);
    }

    // Defensive boundary validation: prevent event loop blocking on massive lines
    if (str.length > MAX_SAFE_LINE_LENGTH) {
      const eofIdx = str.indexOf('\u001A');
      const fastStr = eofIdx !== -1 ? str.substring(0, eofIdx) : str;
      return fastStr.replace(/[\r\b]/g, '');
    }

    const chars: string[] = [];
    let cursor = 0;
    const len = str.length;

    for (let i = 0; i < len; i++) {
      const code = str.charCodeAt(i);
      if (code === 13) {
        cursor = 0;
      } else if (code === 8) {
        if (cursor > 0) cursor--;
      } else if (code === 26) {
        // ASCII 26 (\u001A) is the synthetic EL sentinel emitted by stripAnsi to erase to end-of-line.
        chars.length = cursor;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
        const nextCode = str.charCodeAt(i + 1);
        if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
          chars[cursor] = str.slice(i, i + 2);
          cursor++;
          i++;
          continue;
        }
        chars[cursor] = str[i] ?? '';
        cursor++;
      } else {
        chars[cursor] = str[i] ?? '';
        cursor++;
      }
    }

    return chars.join('');
  }

  private splitIncompleteAnsiSuffix(ansiBuffer: string): { safeStr: string; remainder: string; hasEscape: boolean } {
    const lastEscapeIdx = Math.max(ansiBuffer.lastIndexOf('\u001b'), ansiBuffer.lastIndexOf('\u009b'));
    if (lastEscapeIdx === -1) return { safeStr: ansiBuffer, remainder: '', hasEscape: false };

    const potentialSeq = ansiBuffer.substring(lastEscapeIdx);
    const isOsc = potentialSeq.startsWith('\u001b]') || potentialSeq.startsWith('\u009b]');
    const isCsi = potentialSeq.startsWith('\u001b[') || potentialSeq.startsWith('\u009b[');
    const incomplete =
      (isOsc && potentialSeq.length < MAX_ANSI_SEQ_LENGTH_OSC && !COMPLETE_OSC_REGEX.test(potentialSeq)) ||
      (isCsi && potentialSeq.length < MAX_ANSI_SEQ_LENGTH_CSI && !COMPLETE_CSI_REGEX.test(potentialSeq)) ||
      (potentialSeq.length < MAX_ANSI_SEQ_LENGTH_OSC && DCS_START_REGEX.test(potentialSeq) && !DCS_COMPLETE_REGEX.test(potentialSeq)) ||
      (!isOsc && !isCsi && !DCS_START_REGEX.test(potentialSeq) && !potentialSeq.startsWith('\u001b\\') && potentialSeq.length < 3);

    if (incomplete) {
      return { safeStr: ansiBuffer.substring(0, lastEscapeIdx), remainder: potentialSeq, hasEscape: true };
    }
    return { safeStr: ansiBuffer, remainder: '', hasEscape: true };
  }

  private diffAgainstFlushed(resolved: string, flushed: string): string {
    if (resolved.startsWith(flushed)) {
      return resolved.substring(flushed.length);
    }
    const padding = ' '.repeat(Math.max(0, flushed.length - resolved.length));
    let diff = `\r${resolved}${padding}`;
    if (padding.length > 0) diff += `\r${resolved}`;
    return diff;
  }

  private resolveMergedLines(lines: readonly string[], s: StreamState): string {
    const out: string[] = new Array<string>(lines.length);
    for (let i = 0; i < lines.length; i++) {
      const resolved = this.resolveCarriageReturns(lines[i] ?? '');
      if (i === 0 && s.flushedResolved) {
        out[i] = `${this.diffAgainstFlushed(resolved, s.flushedResolved)}\n`;
        s.flushedResolved = '';
      } else {
        out[i] = `${resolved}\n`;
      }
    }
    return out.join('');
  }

  public hasPendingLine(isErr: boolean): boolean {
    const s = this.getState(isErr);
    return s.lineDirty && s.lineBuffer.length > 0;
  }

  public processChunk(isErr: boolean, data: string): string {
    const s = this.getState(isErr);
    const targetStream = isErr ? this.errStream : this.outStream;
    if (this.truncateOutputLength !== undefined && s.truncated && !targetStream) {
      return '';
    }
    if (data.length === 0 && s.ansiBuffer.length === 0) return '';
    let safeStr: string;
    let hasEscape = false;
    if (s.ansiBuffer.length === 0 && !data.includes('\u001b') && !data.includes('\u009b')) {
      safeStr = data;
    } else {
      s.ansiBuffer += data;
      const split = this.splitIncompleteAnsiSuffix(s.ansiBuffer);
      safeStr = split.safeStr;
      s.ansiBuffer = split.remainder;
      hasEscape = split.hasEscape;
    }

    const stripped = hasEscape ? this.stripAnsi(safeStr) : safeStr;
    const prevLen = s.lineBuffer.length;
    const chunkLastNl = stripped.lastIndexOf('\n');
    if (stripped.length > 0) {
      s.lineBuffer += stripped;
      s.lineDirty = true;
    }
    if (chunkLastNl === -1 && s.lineBuffer.length <= DEFENSIVE_LINE_LIMIT) return '';
    let lastNl: number;
    if (s.lineBuffer.length > DEFENSIVE_LINE_LIMIT) {
      s.lineBuffer += '\n';
      lastNl = s.lineBuffer.length - 1;
    } else {
      lastNl = chunkLastNl !== -1 ? prevLen + chunkLastNl : -1;
    }
    if (lastNl === -1) return '';
    if (!s.flushedResolved) {
      const isFull = lastNl === s.lineBuffer.length - 1;
      const out = isFull ? s.lineBuffer : s.lineBuffer.slice(0, lastNl + 1);
      if (!out.includes('\b') && !out.includes('\u001A')) {
        if (!out.includes('\r')) {
          s.lineBuffer = isFull ? '' : s.lineBuffer.slice(lastNl + 1);
          s.lineDirty = s.lineBuffer.length > 0;
          return out;
        }
        const norm = out.replaceAll('\r\n', '\n');
        if (!norm.includes('\r')) {
          s.lineBuffer = isFull ? '' : s.lineBuffer.slice(lastNl + 1);
          s.lineDirty = s.lineBuffer.length > 0;
          return norm;
        }
        const lines = norm.slice(0, -1).split('\n');
        s.lineBuffer = isFull ? '' : s.lineBuffer.slice(lastNl + 1);
        s.lineDirty = s.lineBuffer.length > 0;
        return lines.length === 0 ? '' : this.resolveMergedLines(lines, s);
      }
    }
    const lines = s.lineBuffer.split('\n');
    s.lineBuffer = lines.pop() ?? '';
    s.lineDirty = s.lineBuffer.length > 0;
    return lines.length === 0 ? '' : this.resolveMergedLines(lines, s);
  }

  public flushPendingLine(isErr: boolean): string {
    const s = this.getState(isErr);
    if (!s.lineBuffer || !s.lineDirty) return '';
    
    const res = this.resolveCarriageReturns(s.lineBuffer);
    const toReturn = s.flushedResolved ? this.diffAgainstFlushed(res, s.flushedResolved) : res;
    s.lineDirty = false;
    
    if (toReturn) {
      s.flushedResolved = res;
    }
    return toReturn;
  }

  public flushChunk(isErr: boolean): string {
    const s = this.getState(isErr);
    const buffer = s.ansiBuffer;
    s.ansiBuffer = '';
    
    const stripped = buffer ? this.stripAnsi(buffer) : '';
    
    s.lineBuffer += stripped;
    const resLine = s.lineBuffer;
    s.lineBuffer = '';
    s.lineDirty = false;
    
    if (!resLine) return '';
    const res = this.resolveCarriageReturns(resLine);
    
    let toReturn: string;
    if (s.flushedResolved) {
      toReturn = this.diffAgainstFlushed(res, s.flushedResolved);
      s.flushedResolved = '';
    } else {
      toReturn = res;
    }
    return toReturn;
  }

  // [INVARIANT]: Callers must invoke `addLength(isErr, str.length)` before `writeData()` so `s.length` includes `str.length` when computing truncation overage.
  public writeData(isErr: boolean, str: string, outFileName?: string, errFileName?: string): Writable[] {
    if (!str) return EMPTY_WRITABLES;
    let streamsToDrain: Writable[] | null = null;

    const targetStream = isErr ? this.errStream : this.outStream;
    const stdStream = isErr ? process.stderr : process.stdout;

    if (targetStream && !targetStream.destroyed && !targetStream.writableEnded) {
      const canWrite = targetStream.write(str);
      if (!canWrite) (streamsToDrain ??= []).push(targetStream);
    }

    if (this.truncateOutputLength === undefined || this.truncateOutputLength <= 0) {
       if (!targetStream && !this.isJson && stdStream instanceof Writable && !stdStream.destroyed && !stdStream.writableEnded) {
         const canWriteStd = stdStream.write(str);
         if (!canWriteStd) (streamsToDrain ??= []).push(stdStream);
       }
       return streamsToDrain ?? EMPTY_WRITABLES;
    }
    
    const s = this.getState(isErr);

    if (s.truncated) return streamsToDrain ?? EMPTY_WRITABLES;

    if (s.length > this.truncateOutputLength) {
       const overage = s.length - this.truncateOutputLength;
       const allowedLength = str.length - overage;
       
       const toWrite = allowedLength > 0 ? str.substring(0, allowedLength) : "";
       const fileName = isErr ? errFileName : outFileName;
       const fileHint = fileName ? `` : ` Specify 'stdoutFile' or 'stderrFile' in the payload to capture full output.`;
       const truncMsg = `\n... [${isErr ? 'STDERR' : 'STDOUT'} truncated to ${this.truncateOutputLength} chars.${fileHint}]\n`;
       
       if (!targetStream && !this.isJson && stdStream instanceof Writable && !stdStream.destroyed && !stdStream.writableEnded) {
         const canWriteStd = stdStream.write(toWrite + truncMsg);
         if (!canWriteStd) (streamsToDrain ??= []).push(stdStream);
       }
       s.truncated = true;
    } else {
       if (!targetStream && !this.isJson && stdStream instanceof Writable && !stdStream.destroyed && !stdStream.writableEnded) {
         const canWriteStd = stdStream.write(str);
         if (!canWriteStd) (streamsToDrain ??= []).push(stdStream);
       }
    }

    return streamsToDrain ?? EMPTY_WRITABLES;
  }

  public addLength(isErr: boolean, length: number): void {
    this.getState(isErr).length += length;
  }

  public getLength(isErr: boolean): number {
    return this.getState(isErr).length;
  }

  public getRawBufferedLength(isErr: boolean): number {
    const s = this.getState(isErr);
    return s.length + Math.max(0, s.lineBuffer.length - s.flushedResolved.length);
  }

  public getBufferedLength(isErr: boolean): number {
    const rawLen = this.getRawBufferedLength(isErr);
    const targetStream = isErr ? this.errStream : this.outStream;
    if (this.truncateOutputLength !== undefined && this.truncateOutputLength > 0 && !targetStream) {
      return Math.min(rawLen, this.truncateOutputLength);
    }
    return rawLen;
  }
}
