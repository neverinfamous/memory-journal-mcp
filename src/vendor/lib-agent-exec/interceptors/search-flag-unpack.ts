// @ts-nocheck
import path from 'node:path';
import {
  GREP_MANDATORY_VALUE_FLAG_SET,
  KNOWN_GREP_LONG_FLAGS,
  KNOWN_RG_LONG_FLAGS,
  RG_VALUE_FLAG_SET,
} from '../argv/tool-specs.js';
import { inspectCombinedShortFlag, tokenizeArgs } from '../command-utils.js';
import { type ExecutionContext } from './types.js';
import { ANSI_RESET, ANSI_WARN } from '../ansi.js';

const BUNDLED_SHORT_FLAG = /^-[a-zA-Z0-9]+$/;
const BUNDLED_LONG_FLAG = /^--[a-zA-Z0-9-]+$/;
const RG_UNPACK_VALUE_FLAG_SET: ReadonlySet<string> = RG_VALUE_FLAG_SET;
const GREP_UNPACK_VALUE_FLAG_SET: ReadonlySet<string> = GREP_MANDATORY_VALUE_FLAG_SET;
const RG_KNOWN_SHORT_FLAG_CHARS = new Set('0aAbBcCdeEfFgGhHiIjlLmMnNoOpPqrsStTuUvVwxz');
const GREP_KNOWN_SHORT_FLAG_CHARS = new Set('aAbBcCdDeEfFGhHiIlLmnoPqRrsTuUvVwxzZ');

function isKnownSearchShortFlagCluster(head: string, shortBase: 'rg' | 'grep'): boolean {
  const known = shortBase === 'rg' ? RG_KNOWN_SHORT_FLAG_CHARS : GREP_KNOWN_SHORT_FLAG_CHARS;
  let allDigits = true;
  for (let i = 1; i < head.length; i++) {
    const ch = head[i];
    if (ch === undefined || !known.has(ch)) return false;
    if (ch < '0' || ch > '9') allDigits = false;
  }
  return !allDigits || (shortBase === 'rg' && head === '-0');
}

function isKnownSearchLongFlag(head: string, shortBase: 'rg' | 'grep', baseFlags: ReadonlySet<string>): boolean {
  // [BOUNDARY]: Exclude command-executing rg flags so bundled input cannot unpack them as live flags.
  if (shortBase === 'rg' && (head === '--pre' || head === '--hostname-bin')) return false;
  if (head === '--help' || head === '--version' || baseFlags.has(head)) return true;
  return shortBase === 'rg' ? KNOWN_RG_LONG_FLAGS.has(head) : KNOWN_GREP_LONG_FLAGS.has(head);
}

export function isKnownSearchLongFlagForTool(head: string, isRg: boolean): boolean {
  return isKnownSearchLongFlag(head, isRg ? 'rg' : 'grep', isRg ? RG_UNPACK_VALUE_FLAG_SET : GREP_UNPACK_VALUE_FLAG_SET);
}

export function isKnownSearchShortFlagClusterForTool(head: string, isRg: boolean): boolean {
  return isKnownSearchShortFlagCluster(head, isRg ? 'rg' : 'grep');
}

interface UnpackedBundledResult {
  readonly tokens: string[];
  readonly tokenExpectValue: boolean;
  readonly sawDoubleDash: boolean;
}

function unpackBundledArg(arg: string, shortBase: 'rg' | 'grep', baseFlags: ReadonlySet<string>): UnpackedBundledResult | undefined {
  if (!arg.startsWith('-') || !arg.includes(' ')) return undefined;
  const tokens = tokenizeArgs(arg);
  const head = tokens[0];
  if (tokens.length <= 1 || head === undefined) return undefined;
  if (!BUNDLED_SHORT_FLAG.test(head) && !BUNDLED_LONG_FLAG.test(head)) return undefined;
  // [INVARIANT]: Unknown `--flag ...` regex patterns (e.g. `"--allowed-io-roots /data|--sqlite-native /data"`)
  // must stay intact so ripgrep hyphen-pattern healing injects `--` instead of tearing the pattern apart.
  if (head.startsWith('--') && !isKnownSearchLongFlag(head.toLowerCase(), shortBase, baseFlags)) return undefined;
  if (head.startsWith('-') && !head.startsWith('--')) {
    if (inspectCombinedShortFlag(shortBase, head, baseFlags).hasAttachedValue) return undefined;
    if (!isKnownSearchShortFlagCluster(head, shortBase)) return undefined;
  }
  let tokenExpectValue = false;
  let sawDoubleDash = false;
  const checkRgExecFlags = shortBase === 'rg';
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    // [INVARIANT]: Consume a pending value-flag operand before checking '--' so literal '--' values do not mask subsequent flags.
    if (tokenExpectValue) { tokenExpectValue = false; continue; }
    if (tok === '--') {
      sawDoubleDash = true;
      break;
    }
    if (tok.startsWith('--')) {
      const low = tok.toLowerCase();
      if (checkRgExecFlags && (low === '--pre' || low.startsWith('--pre=') || low === '--hostname-bin' || low.startsWith('--hostname-bin='))) {
        return undefined;
      }
      if (!tok.includes('=') && baseFlags.has(low)) tokenExpectValue = true;
    } else if (tok.startsWith('-') && tok.length > 1) {
      if (inspectCombinedShortFlag(shortBase, tok, baseFlags).takesSeparateValue) tokenExpectValue = true;
    }
  }
  return { tokens, tokenExpectValue, sawDoubleDash };
}

// [SIDE-EFFECT]: Unpacks space-bundled search flags, reassigns `ctx.args` to a new array (aliased to `ctx.payload.args` for `command` payloads), and emits a stderr healing banner.
export function unbundleSearchCommandArgs(ctx: ExecutionContext): boolean {
  const baseRaw = path.basename(ctx.cmdBasename).toLowerCase().replace(/\.exe$/, '');
  const shortBase = baseRaw === 'rg' || baseRaw === 'ripgrep' ? 'rg' : 'grep';
  const baseFlags = shortBase === 'rg' ? RG_UNPACK_VALUE_FLAG_SET : GREP_UNPACK_VALUE_FLAG_SET;
  let hasCandidate = false;
  let preExpectValue = false;
  for (let i = 0; i < ctx.args.length; i++) {
    const a = ctx.args[i];
    if (a === undefined) continue;
    // [INVARIANT]: Consume a pending value-flag operand before checking '--' so literal '--' values do not stop the prefilter early.
    if (preExpectValue) {
      preExpectValue = false;
      continue;
    }
    if (a === '--') break;
    if (a.startsWith('-') && a.includes(' ')) {
      hasCandidate = true;
      break;
    }
    if (inspectCombinedShortFlag(shortBase, a, baseFlags).takesSeparateValue) preExpectValue = true;
  }
  if (!hasCandidate) return false;
  let unpackedArgs: string[] | null = null;
  let unbundledFlags = false;
  let expectValue = false;
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    // [INVARIANT]: Consume a pending value-flag operand before checking '--' so literal '--' values are not treated as end-of-options.
    if (expectValue) {
      expectValue = false;
      unpackedArgs?.push(arg);
      continue;
    }
    if (arg === '--') {
      unpackedArgs?.push(...ctx.args.slice(i));
      break;
    }
    const unpacked = unpackBundledArg(arg, shortBase, baseFlags);
    if (unpacked !== undefined) {
      unpackedArgs ??= ctx.args.slice(0, i);
      unpackedArgs.push(...unpacked.tokens);
      unbundledFlags = true;
      if (unpacked.sawDoubleDash) {
        unpackedArgs.push(...ctx.args.slice(i + 1));
        break;
      }
      expectValue = unpacked.tokenExpectValue;
      continue;
    }
    if (inspectCombinedShortFlag(shortBase, arg, baseFlags).takesSeparateValue) expectValue = true;
    unpackedArgs?.push(arg);
  }
  if (!unbundledFlags || unpackedArgs === null) return false;
  ctx.args = unpackedArgs;
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected bundled search flags and pattern in a single argument. Unpacking arguments... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}
