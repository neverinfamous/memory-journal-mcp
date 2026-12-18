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

function isKnownSearchLongFlag(head: string, shortBase: 'rg' | 'grep', baseFlags: ReadonlySet<string>): boolean {
  if (shortBase === 'rg' && (head === '--pre' || head === '--hostname-bin')) return false;
  if (head === '--help' || head === '--version' || baseFlags.has(head)) return true;
  return shortBase === 'rg' ? KNOWN_RG_LONG_FLAGS.has(head) : KNOWN_GREP_LONG_FLAGS.has(head);
}

export function isKnownSearchLongFlagForTool(head: string, isRg: boolean): boolean {
  return isKnownSearchLongFlag(head, isRg ? 'rg' : 'grep', isRg ? RG_UNPACK_VALUE_FLAG_SET : GREP_UNPACK_VALUE_FLAG_SET);
}

function unpackBundledArg(arg: string, shortBase: 'rg' | 'grep', baseFlags: ReadonlySet<string>): string[] | undefined {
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
  }
  return tokens;
}

export function unbundleSearchCommandArgs(ctx: ExecutionContext): boolean {
  let hasCandidate = false;
  for (let i = 0; i < ctx.args.length; i++) {
    const a = ctx.args[i];
    if (a === '--') break;
    if (a !== undefined && a.startsWith('-') && a.includes(' ')) {
      hasCandidate = true;
      break;
    }
  }
  if (!hasCandidate) return false;
  const unpackedArgs: string[] = [];
  const baseRaw = path.basename(ctx.cmdBasename).toLowerCase().replace(/\.exe$/, '');
  const shortBase = baseRaw === 'rg' || baseRaw === 'ripgrep' ? 'rg' : 'grep';
  const baseFlags = shortBase === 'rg' ? RG_UNPACK_VALUE_FLAG_SET : GREP_UNPACK_VALUE_FLAG_SET;
  let unbundledFlags = false;
  let expectValue = false;
  for (let i = 0; i < ctx.args.length; i++) {
    const arg = ctx.args[i];
    if (arg === undefined) continue;
    if (arg === '--') {
      unpackedArgs.push(...ctx.args.slice(i));
      break;
    }
    if (expectValue) {
      expectValue = false;
      unpackedArgs.push(arg);
      continue;
    }
    const tokens = unpackBundledArg(arg, shortBase, baseFlags);
    if (tokens !== undefined) {
      unpackedArgs.push(...tokens);
      unbundledFlags = true;
      if (tokens.includes('--')) {
        unpackedArgs.push(...ctx.args.slice(i + 1));
        break;
      }
      const lastTok = tokens[tokens.length - 1] ?? '';
      expectValue = inspectCombinedShortFlag(shortBase, lastTok, baseFlags).takesSeparateValue;
      continue;
    }
    if (inspectCombinedShortFlag(shortBase, arg, baseFlags).takesSeparateValue) expectValue = true;
    unpackedArgs.push(arg);
  }
  if (!unbundledFlags) return false;
  ctx.args = unpackedArgs;
  if (ctx.payload.type === 'command') ctx.payload.args = ctx.args;
  console.error(`\n${ANSI_WARN}   🛠️ AUTONOMOUS HEALING: Detected bundled search flags and pattern in a single argument. Unpacking arguments... (Frictionless Recovery)${ANSI_RESET}`);
  return true;
}
