/**
 * Specifier classification and library validation helpers for `sync-vendor.ts`.
 */

import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertNoSymlinkInSubpath } from './sync-vendor-guards.js';
import {
  resolveContainmentPath,
  type ScannedVendorSourceSpecifiers,
} from './sync-vendor-workflow.js';
import { collectModuleSpecifiers } from './vendor-import-scanner.js';

const BUILTIN_MODULES = new Set(builtinModules);

export interface VendorManifestLike {
  libs: Record<string, { files: string[] }>;
}

/**
 * Extract relative and third-party package specifiers using the lightweight ESM specifier scanner (`collectModuleSpecifiers`).
 */
export function classifyVendorSpecifiers(
  source: string,
  precomputed?: ScannedVendorSourceSpecifiers
): { relative: string[]; packages: Set<string> } {
  const relativeSpecifiers: string[] = [];
  const packages = new Set<string>();
  const matchesPrecomputed =
    precomputed !== undefined &&
    (precomputed.sourceText === source ||
      (precomputed.renderedText !== undefined && precomputed.renderedText === source));
  const specifiers = matchesPrecomputed ? precomputed.specifiers : collectModuleSpecifiers(source);
  for (const specifier of specifiers) {
    if (specifier.startsWith('.')) {
      relativeSpecifiers.push(specifier);
      continue;
    }
    if (specifier.startsWith('/') || specifier.startsWith('node:') || specifier.startsWith('bun:')) {
      continue;
    }
    const parts = specifier.split('/');
    const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
    if (BUILTIN_MODULES.has(name)) continue;
    packages.add(name);
  }
  return { relative: relativeSpecifiers, packages };
}

function targetExists(
  target: string,
  vendorRoot: string,
  existingTargets: Set<string>,
  missingTargets: Set<string>,
  stagedOnly: boolean
): boolean {
  if (existingTargets.has(target)) return true;
  if (stagedOnly) return false;
  if (missingTargets.has(target)) return false;
  const st = assertNoSymlinkInSubpath(vendorRoot, target, 'vendor import target');
  if (st !== undefined && !st.isSymbolicLink() && st.isFile()) {
    existingTargets.add(target);
    return true;
  }
  missingTargets.add(target);
  return false;
}

/** [INVARIANT] Enforces libRoot containment, resolves .js imports to .ts candidates, and skips disk probes when stagedPaths is supplied. */
export function validateVendorLibraries(
  cwd: string, libsToSync: string[], manifest: VendorManifestLike, declared: ReadonlySet<string>,
  stagedTsSources?: ReadonlyMap<string, string>, stagedPaths?: ReadonlySet<string>,
  preScannedSpecifiers?: ReadonlyMap<string, ScannedVendorSourceSpecifiers>
): { unresolved: Map<string, Set<string>>; missing: Map<string, Set<string>> } {
  const missing = new Map<string, Set<string>>();
  const unresolved = new Map<string, Set<string>>();
  const existingTargets = new Set<string>(stagedPaths);
  const missingTargets = new Set<string>();
  const stagedOnly = stagedPaths !== undefined;
  const vendorRoot = resolve(join(cwd, 'src', 'vendor'));
  for (const lib of libsToSync) {
    const libConfig = manifest.libs[lib];
    if (libConfig === undefined) continue;
    const libRoot = resolveContainmentPath(vendorRoot, lib, 'Vendor library path', 'src/vendor', lib);
    for (const file of libConfig.files) {
      if (!file.endsWith('.ts')) continue;
      const filePath = resolveContainmentPath(libRoot, file, 'Vendor file path', `src/vendor/${lib}`, file);
      if (!stagedTsSources?.has(filePath)) assertNoSymlinkInSubpath(vendorRoot, filePath, `vendor file ${lib}`);
      const source = stagedTsSources?.get(filePath) ?? readFileSync(filePath, 'utf8');
      const { relative: relativeSpecifiers, packages } = classifyVendorSpecifiers(
        source,
        preScannedSpecifiers?.get(`${lib}/${file.replace(/\\/g, '/')}`)
      );
      for (const specifier of relativeSpecifiers) {
        const rawTarget = resolve(dirname(filePath), specifier);
        const candidates = specifier.endsWith('.js')
          ? [rawTarget, resolve(dirname(filePath), specifier.replace(/\.js$/, '.ts'))]
          : [rawTarget];
        const found = candidates.some((target) => {
          const targetRel = relative(libRoot, target);
          const escapesLib = targetRel === '..' || targetRel.startsWith('..' + sep) || isAbsolute(targetRel);
          return !escapesLib && targetExists(target, vendorRoot, existingTargets, missingTargets, stagedOnly);
        });
        if (found) continue;
        const users = unresolved.get(`${lib}/${specifier.replace(/\\/g, '/')}`) ?? new Set<string>();
        users.add(`${lib}/${file.replace(/\\/g, '/')}`);
        unresolved.set(`${lib}/${specifier.replace(/\\/g, '/')}`, users);
      }
      for (const pkg of packages) {
        if (declared.has(pkg)) continue;
        const users = missing.get(pkg) ?? new Set<string>();
        users.add(`${lib}/${file}`);
        missing.set(pkg, users);
      }
    }
  }
  return { unresolved, missing };
}
