// @ts-nocheck
/**
 * [INTENT]: Leaf SSoT module for Docker, Podman, Compose, and kubectl global value-taking flags.
 * [BOUNDARY]: Zero imports from `src/interceptors/*` so `docker-lifecycle-guards.ts`,
 * `repl-command-evaluators.ts`, and `repl-body-extractors.ts` share one set without TDZ cycles.
 */

export const DOCKER_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--context', '-c', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey', '-H', '--host', '--host-header',
  '--connection', '--url', '--identity', '--root', '--runroot', '--storage-driver', '--storage-opt', '--tmpdir', '--cgroup-manager',
  '--events-backend', '--hooks-dir', '--network-config-dir', '--runtime', '--runtime-flag', '--volumepath', '--module', '--cdi-spec-dir', '--conmon', '--ssh',
]);

export const CONTAINER_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...DOCKER_GLOBAL_VALUE_FLAGS,
  '-h', '-n', '--namespace', '--kubeconfig', '--cluster', '--user', '--as', '--as-group', '--token', '-s', '--server',
  '-f', '--file', '-p', '--project-name', '--env-file', '--project-directory', '--profile', '--ansi', '--progress',
  '--parallel', '--wait-timeout',
]);

export function consumesNextDockerGlobalFlag(arg: string, activeFlags: ReadonlySet<string>): boolean {
  if (arg.includes('=')) return false;
  if (activeFlags.has(arg)) return true;
  // [INVARIANT]: Short-cluster (-H/-c/-l) consumption uses reference identity against DOCKER_GLOBAL_VALUE_FLAGS, excluding copied sets and CONTAINER_GLOBAL_VALUE_FLAGS.
  if (activeFlags !== DOCKER_GLOBAL_VALUE_FLAGS || arg.startsWith('--') || !arg.startsWith('-') || arg.length < 3) return false;
  for (let k = 1; k < arg.length; k++) {
    const ch = arg.charAt(k);
    if (ch === 'H' || ch === 'c' || ch === 'l') return k === arg.length - 1;
  }
  return false;
}
