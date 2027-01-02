import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function isSafeLocalInlineCwd(dir) {
  if (typeof dir !== 'string' || dir.length === 0 || dir.length > 1024) return false;
  if (/^[/\\]{2}/.test(dir)) return false;
  if (!path.isAbsolute(dir)) return false;
  const checkPart = /^[a-zA-Z]:[/\\]/.test(dir) ? dir.slice(2) : dir;
  if (checkPart.includes(':')) return false;
  try {
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    return st !== undefined && !st.isSymbolicLink() && st.isDirectory();
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
      console.error(`⚠️ Inline cwd probe error (${dir}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return false;
  }
}

function buildTmpPrefixes() {
  const raw = os.tmpdir();
  const candidates = [raw];
  try {
    const real = fs.realpathSync(raw);
    if (real !== raw) candidates.push(real);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
      console.error(`⚠️ Tmpdir realpath fallback (${raw}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return candidates.map((dir) => {
    const bare = pathToFileURL(dir).href.replace(/\/+$/, '').toLowerCase();
    return { bare, slash: `${bare}/` };
  });
}

function resolveGeminiRootUrl() {
  try {
    const home = os.homedir();
    if (!home) return null;
    return pathToFileURL(path.join(home, '.gemini')).href.replace(/\/+$/, '').toLowerCase();
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'ENOENT' && code !== 'ERR_SYSTEM_ERROR') {
      console.error(`⚠️ Homedir probe error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
}

// [INTENT]: Anchors ESM and CJS module resolution to the caller's working directory when inline/eval or isolated scratch scripts execute outside the repo.
// [BOUNDARY]: Confines fallback resolution to empty parentURL or os.tmpdir()/scratch dirs, skips node:/file: specifiers, and rejects symlink/UNC/ADS AGENT_EXEC_INLINE_CWD values.
const inlineCwd = process.env.AGENT_EXEC_INLINE_CWD;
if (typeof module.registerHooks === 'function' && isSafeLocalInlineCwd(inlineCwd)) {
  const cwdParentUrl = pathToFileURL(path.join(inlineCwd, '__agent_inline__.mjs')).href;
  const tmpPrefixes = buildTmpPrefixes();
  const geminiRootUrl = resolveGeminiRootUrl();
  const scratchPattern = geminiRootUrl === null
    ? null
    : new RegExp(`^${geminiRootUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^/]+/brain/[^/]+/scratch/`, 'i');

  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (origErr) {
        const parentUrl = typeof context.parentURL === 'string' ? context.parentURL : '';
        const lowerParent = parentUrl.toLowerCase();
        const isFromTmpOrScratch =
          parentUrl.length === 0 ||
          tmpPrefixes.some((p) => lowerParent === p.bare || lowerParent.startsWith(p.slash)) ||
          (scratchPattern !== null && scratchPattern.test(parentUrl));
        if (!isFromTmpOrScratch || specifier.startsWith('node:') || specifier.startsWith('file:')) {
          throw origErr;
        }
        return nextResolve(specifier, {
          ...context,
          parentURL: cwdParentUrl,
        });
      }
    },
  });
}
