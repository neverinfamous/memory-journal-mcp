// @ts-nocheck
import { stripVTControlCharacters } from 'node:util';

function hasInquirerPromptLine(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('?')) continue;
    const afterQ = trimmed.slice(1);
    if (!/^[ \t]+\S/.test(afterQ)) continue;
    const lastCh = afterQ[afterQ.length - 1];
    if (lastCh === '?' || lastCh === ':' || lastCh === '>' || lastCh === '›' || lastCh === '»') return true;
    if (lastCh === ']' && afterQ.includes('[')) return true;
    if (lastCh === ')' && afterQ.includes('(')) return true;
  }
  return false;
}

// [INVARIANT]: Every pattern in `PROMPT_PATTERNS_DEFAULT_RE` / `PROMPT_PATTERNS_MULTILINE_RE` (and Inquirer prompts) must match `PROMPT_PREFILTER_SYMBOLS_RE` or `PROMPT_PREFILTER_WORDS_RE`, or `checkPrompt()` short-circuits before testing it.
const PROMPT_PREFILTER_SYMBOLS_RE = /(?:(?:[:>?#$%›»\]]|\((?:pdb|gdb|lldb|cmd)\))[ \t]*(?:\r?\n|$)|(?:^|\n)[ \t]*[?✔]|(?:^|\n)[ \t]*(?:(?:~|\/[^/\r\n]*)[ \t]*)?\.\.\.[ \t]*(?:\r?\n|$)|[:?\]][ \t]*\(|…|\d+%\)|\[[ynsal](?:es|o|ll)?\])/;
const PROMPT_PREFILTER_WORDS_RE = /(?:enter|press|hit|type|choose|select|provide|input|password|passphrase|username|login|email|token|y\/n|yes|no|editor|vi|nano|vim|emacs|notepad|code|wait|continue|abort|quit|exit|override|overwrite|replace|sure|accept|proceed|would you like to|shall we|do you want to|pick an option|\b[yn]\b)/;

const PROMPT_PATTERNS_DEFAULT_RE = new RegExp([
  // Structured Prompts
  /(?:^|\n)[ \t]*\+?(?:password|passphrase|username|email|token|prompt|choice|select|selection|question|confirm|answer|login|authentication|user|id|pass|y\/n|yes\/no|repository|author)[ \t]*[:>?][ \t]*$/,
  /(?:enter|provide|type|input)(?: \w+){0,3} (?:password|passphrase|username|email|token|user|id|pass|name|code|value|title|body)[ \t:]*$/,
  // REPLs and Shells
  /\((?:pdb|gdb|lldb|cmd)\)\s*$/,
  // Action / Continue Prompts
  /(?:please enter|press enter|press return|press any key|do you want to|are you sure|\btype\s+(?:"yes"|yes|y)\b(?:\s+(?:to|or)\b|\s*[:?!.,\]]?\s*$)|continue\?|proceed\?|would you like to|shall we|do you accept|to proceed, type)/,
  /(?:press|hit) (?:any key|enter|return) to (?:continue|exit|quit|abort)/,
  /type 'yes' to confirm/,
  /hit enter to proceed/,
  /press enter to [^\r\n]*$/,
  /^(?:hint:\s*)?waiting for (?:your editor|vi|nano|vim|emacs|notepad|code)/,
  // Y/N and Multiple Choice
  /\(?(?:yes|y)\s*\/\s*(?:no|n)\)?[ \t]*[?:]?[ \t]*$/,
  /(?:^|\n)[ \t]*(?:enter|select|choose) [^:\n]*:\s*$/,
  /\[y\]\s*yes.*\[n\]\s*no/,
  /\(default is ".*"\):/,
  /overwrite .*?\? \(y\/n(?:\[n\])?\)/,
  /(?:overwrite|replace|override)\s*\??\s*$/,
  /terminate batch job \(y\/n\)\??/,
  /\[(?:yes|y)\s*\/\s*(?:no|n)\]\s*[?:]?\s*$/,
  /\[[yn](?:\/[ynaqsl])+\][ \t:]*$/,
  /\[[ynsal](?:es|o|ll)?\](?:[ \t]*\w+(?:[ \t]+\w+){0,2})?(?:[ \t]*\[[ynsal](?:es|o|ll)?\](?:[ \t]*\w+(?:[ \t]+\w+){0,2})?){0,5}[ \t]*(?:\(default is ".*?"\))?[ \t:]*$/,
  /\[y\/n\]\s*$/,
  // Auth and Inputs
  /(?:choose an option|please type|pick an option|type in)[ \t:]*$/,
  /(?:password|passphrase|username|token|login|title|body)(?: for .*)?[ \t]*[:>][ \t]*$/,
  /(?:password|passphrase|username|login|email)\s*:\s*$/,
  /enter passphrase/,
  /are you sure you want to continue connecting\s*\(yes\/no(?:\/\[fingerprint\])?\)\?\s*$/,
  /enter[^\r\n]*gpg[^\r\n]*passphrase/,
  /\[sudo\][ \t]*password[ \t]*(?:for[ \t]+\S+)?[ \t]*:[ \t]*$/,
  /(?:one-time password|otp|2fa|two.factor).*:\s*$/,
  /password for '.*?':\s*$/,
  /(?:enter|provide|type|input|select|choose)[ \t]+(?:your[ \t]+)?(?:name|option|value|choice|path|directory|file|url|key)[ \t]*[:>?][ \t]*$/,
  // Pagers
  /more\s*\(\d+%\)/,
].map((r) => `(?:${r.source})`).join('|'));

const PROMPT_PATTERNS_MULTILINE_RE = new RegExp([
  // Inquirer Prompts
  /^[ \t]*\?[ \t]+(?:title|body|choose\b|select\b|what's next\b)[^\r\n]*$/m,
  /^[ \t]*[?✔][ \t]*[^\r\n]{0,250}(?:…|\.\.\.)/m,
  // REPLs and Shells
  /(?:ba)?sh(?:-[\d.]+)?(?:\$|#)[ \t]*$/m,
  /ps [a-z]:\\[^>]*>[ \t]*$/m,
  /^(?:node|bash|python|ruby)> [ \t]*$/m,
  /^(?:(?:~|\/[^/\r\n]*)[ \t]*)?(?:>>>|\.\.\.|>|\$|#)[ \t]*$/m,
  /(?:user|root)@.*?(?:\$|#|%)[ \t]*$/m,
  /^\[?[a-z0-9_.-]+@.*?(?:\$|#|%)[ \t]*$/m,
  /^(?:postgres=#|mysql>|sqlite>)[ \t]*$/m,
  // Auth and Inputs
  /^[ \t]*(?:package name|version|description|entry point|test command|git repository|keywords|license)[ \t]*(?::[ \t]*(?:\([^)\r\n]*\))?|\([^)\r\n]*\)[ \t]*:)[ \t]*$/m,
  /^[ \t]*is this ok\?[ \t]*(?:\([^)\r\n]*\))?[ \t]*$/m,
].map((r) => `(?:${r.source})`).join('|'), 'm');

function hasNonWsInRange(s: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (s.charCodeAt(i) > 32) return true;
  }
  return false;
}

function extractLastThreeNonEmptyLines(clean: string): string {
  let count = 0;
  let end = clean.length;
  let sliceEnd = clean.length;
  let sliceStart = clean.length;
  let contiguous = true;
  let skippedBlank = false;
  let lines: string[] | null = null;
  let isLast = true;
  while (end >= 0) {
    const nl = clean.lastIndexOf('\n', end - 1);
    const start = nl + 1;
    const hasNonWs = hasNonWsInRange(clean, start, end);
    if (hasNonWs || isLast) {
      if (skippedBlank) contiguous = false;
      if (contiguous) {
        sliceStart = start;
      } else {
        lines ??= sliceStart < sliceEnd ? [clean.slice(sliceStart, sliceEnd)] : [];
        lines.push(clean.slice(start, end));
      }
      if (hasNonWs) count++;
      if (count >= 3) break;
    } else {
      if (sliceStart < sliceEnd) skippedBlank = true;
      else sliceEnd = nl >= 0 ? nl : 0;
    }
    isLast = false;
    if (nl <= 0) break;
    end = nl;
  }
  if (lines !== null) return lines.reverse().join('\n');
  return sliceStart < sliceEnd ? clean.slice(sliceStart, sliceEnd) : '';
}

const INQUIRER_Q_RE = /(?:^|[\r\n])[ \t]*[?✔][ \t]/;
// [INTENT]: On Windows consoles, CLI progress spinners (e.g. pnpm v12 lockfile verification)
// render as `? Verifying lockfile...` or UTF-8 `✔ Building...` (often with CRLF or `\r` frames) and can pause > 2s.
const NON_INTERACTIVE_SPINNER_LINE_RE = /^[ \t]*[?✔][ \t]+(?:verifying|resolving|downloading|fetching|installing|updating|loading|checking|building|compiling|linking|extracting|preparing|scanning|analyzing|syncing|connecting|migrating)\b[^\r\n?[\]]*(?:…|\.\.\.)[ \t]*$/;
const SPINNER_INTERACTIVE_CHOICE_RE = /\(\s*(?:yes|y)\s*\/\s*(?:no|n)\s*\)/;

function isNonInteractiveSpinnerFrame(frame: string): boolean {
  return NON_INTERACTIVE_SPINNER_LINE_RE.test(frame) && !SPINNER_INTERACTIVE_CHOICE_RE.test(frame);
}

function stripSpinnerFramesInLine(line: string): string | null {
  if (!line.includes('\r')) {
    return isNonInteractiveSpinnerFrame(line) ? null : line;
  }
  const frames = line.split('\r');
  let keptFrames: string[] | null = null;
  let strippedAny = false;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i] ?? '';
    if (frame.length === 0) {
      if (keptFrames !== null) keptFrames.push(frame);
      continue;
    }
    if (isNonInteractiveSpinnerFrame(frame)) {
      if (!strippedAny) {
        keptFrames = frames.slice(0, i);
        strippedAny = true;
      }
      continue;
    }
    if (keptFrames !== null) keptFrames.push(frame);
  }
  if (!strippedAny) return line;
  const nonEmpty = keptFrames?.filter((f) => f.length > 0) ?? [];
  return nonEmpty.length > 0 ? nonEmpty.join('\r') : null;
}

function stripNonInteractiveSpinnerLines(text: string): string {
  if ((!text.includes('?') && !text.includes('✔')) || (!text.includes('...') && !text.includes('…'))) return text;
  if (!INQUIRER_Q_RE.test(text)) return text;
  const lines = text.split('\n');
  let kept: string[] | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const nextLine = stripSpinnerFramesInLine(line);
    if (nextLine !== line) {
      kept ??= lines.slice(0, i);
      if (nextLine !== null) kept.push(nextLine);
      continue;
    }
    if (kept !== null) kept.push(line);
  }
  return kept !== null ? kept.join('\n') : text;
}

export function checkPrompt(tail: string): boolean {
  const boundedTail = tail.length > 2048 ? tail.slice(-2048) : tail;
  const clean = boundedTail.includes('\u001b') || boundedTail.includes('\u009b') ? stripVTControlCharacters(boundedTail) : boundedTail;
  const rawLower = extractLastThreeNonEmptyLines(clean).toLowerCase();
  if (rawLower.length === 0) return false;

  if (!PROMPT_PREFILTER_SYMBOLS_RE.test(rawLower) && !PROMPT_PREFILTER_WORDS_RE.test(rawLower)) {
    return false;
  }

  const lower = stripNonInteractiveSpinnerLines(rawLower);
  if (lower.length === 0) return false;

  if (lower.includes('?') && INQUIRER_Q_RE.test(lower) && hasInquirerPromptLine(lower)) return true;
  return PROMPT_PATTERNS_DEFAULT_RE.test(lower) || PROMPT_PATTERNS_MULTILINE_RE.test(lower);
}
