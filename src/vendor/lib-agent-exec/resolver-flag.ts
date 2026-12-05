// @ts-nocheck
// [BOUNDARY]: Keep free of heavy parser/interceptor/Zod imports (shell-ir, argv, zod, interceptors) so --help and flag lookups avoid eager evaluation.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RESOLVER_MODULE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cwd-module-resolver.mjs');
export const RESOLVER_MODULE_URL = pathToFileURL(RESOLVER_MODULE_PATH).href;
export const RESOLVER_IMPORT_FLAG = `--import=${RESOLVER_MODULE_URL}`;

/** [INTENT]: Resolve AGENT_README.md cleanly for both unbundled source (`lib-agent-exec/src/`) and compiled bundle (`dist/`). */
export function resolveAgentExecReadmeUrl(moduleUrl = import.meta.url): string {
  const here = path.dirname(fileURLToPath(moduleUrl));
  const candidates = [
    path.resolve(here, 'AGENT_README.md'),
    path.resolve(here, '..', 'AGENT_README.md'),
    path.resolve(here, '..', 'src', 'AGENT_README.md'),
    path.resolve(here, '..', '..', 'scripts', 'lib-agent-exec', 'AGENT_README.md'),
    path.resolve(here, '..', '..', 'AGENT_README.md'),
  ];
  for (const candidate of candidates) {
    if (fs.statSync(candidate, { throwIfNoEntry: false }) !== undefined) {
      return pathToFileURL(candidate).href;
    }
  }
  return pathToFileURL(candidates[0] ?? path.resolve(here, '..', 'AGENT_README.md')).href;
}

let cachedReadmeUrl: string | undefined;
export function getAgentExecReadmeUrl(): string {
  return (cachedReadmeUrl ??= resolveAgentExecReadmeUrl());
}
