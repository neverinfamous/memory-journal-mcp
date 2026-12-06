// @ts-nocheck
/**
 * [INTENT]: Single Source of Truth (SSoT) declarative CLI option, short-cluster, and wrapper
 * specifications used across argv scanning, path healing, and interceptor guards.
 */

const WIN_EXEC_EXT_RE = /\.(?:exe|cmd|bat|com)$/i;

export function normalizeToolBasename(cmd: string): string {
  const slash = Math.max(cmd.lastIndexOf('/'), cmd.lastIndexOf('\\'));
  const tail = slash >= 0 ? cmd.slice(slash + 1) : cmd;
  return tail.replace(WIN_EXEC_EXT_RE, '').toLowerCase();
}

export function charSetFrom(chars: string): ReadonlySet<string> {
  return new Set(chars.split(''));
}

export type DoubleDashPolicy = 'end-of-options' | 'none' | 'wrapper-conditional';

export interface ToolArgvSpec {
  readonly canonicalName: string;
  readonly valueFlags: ReadonlySet<string>;
  readonly twoValueFlags: ReadonlySet<string>;
  readonly optionalValueFlags: ReadonlySet<string>;
  readonly shortValueChars: ReadonlySet<string>;
  readonly shortBoolChars: ReadonlySet<string> | undefined;
  readonly knownLongFlags: ReadonlySet<string> | undefined;
  readonly caseInsensitiveFlags: boolean;
  readonly stopAtFirstPositional: boolean;
  readonly allowEnvAssignmentsBeforeCmd: boolean;
  readonly doubleDashPolicy: DoubleDashPolicy;
}

const EMPTY_STR_SET: ReadonlySet<string> = new Set<string>();

export function nullProtoRecord<T>(entries: Record<string, T>): Readonly<Record<string, T>> {
  const out: Record<string, T> = {};
  Object.setPrototypeOf(out, null);
  for (const [k, v] of Object.entries(entries)) out[k] = v;
  return out;
}

export const RG_VALUE_FLAGS: readonly string[] = [
  '-A', '-B', '-C', '-d', '-m', '-M', '-e', '-f', '-g', '-t', '-T', '-r', '-j', '-E',
  '--after-context', '--before-context', '--context', '--max-count', '--max-columns', '--max-depth',
  '--regexp', '--file', '--glob', '--iglob', '--type', '--type-not', '--replace', '--threads',
  '--encoding', '--ignore-file', '--max-filesize', '--sort', '--sortr', '--color', '--colors', '--engine',
  '--type-add', '--type-clear', '--pre', '--pre-glob', '--path-separator', '--context-separator',
  '--field-context-separator', '--field-match-separator', '--hyperlink-format', '--dfa-size-limit',
  '--regex-size-limit', '--hostname-bin', '--generate', '--label',
];
export const RG_VALUE_FLAG_SET: ReadonlySet<string> = new Set(RG_VALUE_FLAGS);

export const GREP_MANDATORY_VALUE_FLAGS: readonly string[] = [
  '-A', '-B', '-C', '-m', '-e', '-f', '-d', '-D',
  '--after-context', '--before-context', '--context', '--max-count',
  '--regexp', '--file', '--directories', '--devices',
  '--exclude', '--include', '--exclude-dir', '--exclude-from', '--include-from', '--label',
];
export const GREP_MANDATORY_VALUE_FLAG_SET: ReadonlySet<string> = new Set(GREP_MANDATORY_VALUE_FLAGS);

export const JQ_TWO_ARG_FLAGS: ReadonlySet<string> = new Set([
  '--arg', '--argjson', '--slurpfile', '--rawfile', '--argfile',
]);

export const CLI_MANDATORY_VALUE_FLAGS_BY_TOOL: Readonly<Record<string, string[]>> = nullProtoRecord({
  grep: [...GREP_MANDATORY_VALUE_FLAGS],
  egrep: [...GREP_MANDATORY_VALUE_FLAGS],
  fgrep: [...GREP_MANDATORY_VALUE_FLAGS],
  rg: [...RG_VALUE_FLAGS],
  sed: ['-e', '-f', '-l', '--expression', '--file', '--line-length'],
  awk: ['-F', '-v', '-f', '-e', '-W', '--field-separator', '--assign', '--file', '--source'],
  gawk: ['-F', '-v', '-f', '-e', '-W', '--field-separator', '--assign', '--file', '--source'],
  jq: ['-L', '--library-path', '-f', '--from-file', '--indent'],
  yq: ['-f', '--from-file'],
  head: ['-n', '--lines', '-c', '--bytes'],
  tail: ['-n', '--lines', '-c', '--bytes', '-s', '--sleep-interval', '--pid', '--max-unchanged-stats'],
  sort: [
    '-k', '--key', '-t', '--field-separator', '-o', '--output', '-T', '--temporary-directory',
    '-S', '--buffer-size', '--parallel', '--batch-size', '--compress-program', '--files0-from',
    '--random-source', '--sort',
  ],
  uniq: ['-f', '--skip-fields', '-s', '--skip-chars', '-w', '--check-chars', '--all-repeated', '--group'],
  gpg: [
    '-u', '--local-user', '-r', '--recipient', '-R', '--hidden-recipient', '-o', '--output',
    '--passphrase', '--passphrase-fd', '--passphrase-file', '--cipher-algo', '--digest-algo',
    '--homedir', '--status-fd', '--command-fd', '--keyserver', '--pinentry-mode', '--default-key',
    '--import-options', '--export-options',
  ],
});

export const CLI_MANDATORY_VALUE_FLAG_SET_BY_TOOL: Readonly<Record<string, ReadonlySet<string>>> = nullProtoRecord(
  Object.fromEntries(
    Object.entries(CLI_MANDATORY_VALUE_FLAGS_BY_TOOL).map(([tool, flags]) => [tool, new Set(flags)]),
  ),
);

export const SHORT_VALUE_CHARS_BY_TOOL: Readonly<Record<string, string>> = nullProtoRecord({
  grep: 'efmdDABC',
  egrep: 'efmdDABC',
  fgrep: 'efmdDABC',
  rg: 'ABCMdefgjmrtTE',
  sed: 'efl',
  awk: 'FvfWe',
  gawk: 'FvfWe',
  jq: 'Lf',
  yq: 'f',
  head: 'nc',
  tail: 'ncs',
  sort: 'ktoTS',
  uniq: 'fsw',
  gpg: 'urRo',
});

export const SHORT_VALUE_CHAR_SET_BY_TOOL: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries(SHORT_VALUE_CHARS_BY_TOOL).map(([tool, chars]) => [tool, charSetFrom(chars)]),
);

export const PATH_HEALER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = nullProtoRecord({
  rg: RG_VALUE_FLAG_SET,
  grep: new Set([...GREP_MANDATORY_VALUE_FLAGS]),
  egrep: new Set([...GREP_MANDATORY_VALUE_FLAGS]),
  fgrep: new Set([...GREP_MANDATORY_VALUE_FLAGS]),
  head: new Set(['-n', '--lines', '-c', '--bytes']),
  tail: new Set(['-n', '--lines', '-c', '--bytes', '-s', '--sleep-interval']),
  eslint: new Set(['-c', '--config', '--ignore-path', '--rule', '--parser', '-o', '--output-file', '-f', '--format', '--cache-location']),
  prettier: new Set(['-c', '--config', '--ignore-path', '--parser']),
  sed: new Set(['-e', '--expression', '-f', '--file']),
  awk: new Set(['-F', '--field-separator', '-v', '--assign', '-f', '--file']),
  find: new Set([
    '-maxdepth', '-mindepth', '-name', '-iname', '-path', '-ipath', '-regex', '-iregex', '-type', '-size', '-mtime',
    '-newer', '-anewer', '-cnewer', '-printf', '-fprintf', '-fprint', '-fprint0', '-fls', '-user', '-group', '-perm', '-links', '-inum', '-samefile',
  ]),
  cat: EMPTY_STR_SET,
  wc: EMPTY_STR_SET,
  ls: new Set(['-w', '--width', '--tabsize', '-T', '--time', '--time-style', '--sort', '--format', '--indicator-style', '--quoting-style', '-I', '--ignore', '--hide']),
  dir: new Set(['-Filter', '-Include', '-Exclude', '-Depth', '-w', '--width', '--time-style', '--sort', '-I', '--ignore']),
  diff: new Set(['-U', '--unified', '-C', '--context', '-L', '--label', '-I', '--ignore-matching-lines', '-S', '--starting-file', '-x', '--exclude', '-X', '--exclude-from', '--palette', '--tabsize', '-W', '--width', '-F', '--show-function-line']),
  cmp: new Set(['-n', '--bytes', '-i', '--ignore-initial']),
  bun: new Set([
    '-e', '--eval', '-p', '--print', '--cwd', '--env-file', '-c', '--config', '--port', '--define', '-r', '--preload',
    '--filter', '--outfile', '--outdir', '--tsconfig-override', '--public-path', '--root', '--external', '--target',
    '--format', '--sourcemap', '-t', '--test-name-pattern', '--timeout', '--entry-naming', '--chunk-naming', '--asset-naming',
  ]),
  node: new Set(['-e', '--eval', '-p', '--print', '-r', '--require', '--import', '--env-file', '--env-file-if-exists', '--loader', '--experimental-loader', '--input-type', '-C', '--conditions']),
});

export const PM_WRAPPER_BASES: ReadonlySet<string> = new Set(['npx', 'pnpx', 'bunx', 'pnpm', 'npm', 'yarn', 'bun']);
export const PM_DELEGATE_SUBCOMMANDS: ReadonlySet<string> = new Set(['exec', 'x', 'dlx', 'run']);
export const PM_SHORT_VALUE_CHARS: ReadonlySet<string> = charSetFrom('cpCF');
export const NPM_SHORT_VALUE_CHARS: ReadonlySet<string> = charSetFrom('cpwCF');
export const PM_SHORT_BOOL_CHARS: ReadonlySet<string> = charSetFrom('abdefghijklmnoqrstuvxyzABDEGHIJKLMNOPQRSTUVWXYZ');
export const NPM_VALUE_FLAGS: ReadonlySet<string> = new Set(['-w', '--workspace']);
export const PM_RUNNER_DIR_FLAGS: ReadonlySet<string> = new Set(['--cwd', '--dir', '-C', '--prefix']);
export const PM_SKIP_ONLY_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-p', '--package', '--config', '--call', '--userconfig', '--globalconfig', '--registry', '--cache', '--store-dir',
  '--loglevel', '--reporter', '--mutex', '--network-timeout', '--tag', '--access', '--otp', '--scope', '--auth-type',
]);
export const PM_COMMON_VALUE_FLAGS: ReadonlySet<string> = new Set([
  ...PM_RUNNER_DIR_FLAGS,
  ...PM_SKIP_ONLY_VALUE_FLAGS,
  '--filter', '--filter-prod', '-F',
]);
export const getPmShortValueChars = (base: string): ReadonlySet<string> => (base === 'npm' ? NPM_SHORT_VALUE_CHARS : PM_SHORT_VALUE_CHARS);
export const isPmSkipValueFlag = (base: string, flagKey: string): boolean => PM_SKIP_ONLY_VALUE_FLAGS.has(flagKey) || (base === 'npm' && NPM_VALUE_FLAGS.has(flagKey));
export const isPmCommonValueFlag = (base: string, flagKey: string): boolean => PM_COMMON_VALUE_FLAGS.has(flagKey) || (base === 'npm' && NPM_VALUE_FLAGS.has(flagKey));

export const SYSTEM_WRAPPER_CHAIN_SET: ReadonlySet<string> = new Set([
  'sudo', 'sudo.exe', 'env', 'env.exe', 'su', 'su.exe', 'timeout', 'timeout.exe', 'doas', 'nohup', 'stdbuf',
  'time', 'exec', 'wsl', 'wsl.exe', 'nice', 'nice.exe', 'ionice', 'ionice.exe', 'setsid', 'chrt', 'taskset',
]);
export const WRAPPER_OR_PM_CHAIN_SET: ReadonlySet<string> = new Set([
  ...SYSTEM_WRAPPER_CHAIN_SET,
  'npx', 'npx.exe', 'npx.cmd', 'pnpx', 'pnpx.exe', 'pnpx.cmd', 'bunx', 'bunx.exe', 'bunx.cmd',
  'pnpm', 'pnpm.exe', 'pnpm.cmd', 'npm', 'npm.exe', 'npm.cmd', 'yarn', 'yarn.exe', 'yarn.cmd',
  'bun', 'bun.exe', 'bun.cmd',
]);

export const WSL_SESSION_VALUE_FLAG_SET: ReadonlySet<string> = new Set([
  '-d', '--distribution', '-u', '--user', '--cd', '--shell-type',
]);

export const SYSTEM_WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = nullProtoRecord({
  sudo: new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type', '-C', '--close-from', '-D', '--chdir', '-T', '--command-timeout', '-U', '--other-user', '-R', '--chroot', '-a', '--auth-type']),
  env: new Set(['-u', '--unset', '-C', '--chdir', '-a', '--argv0']),
  su: new Set(['-s', '--shell', '-g', '--group', '-G', '--supp-group', '-w', '--whitelist-environment']),
  doas: new Set(['-u', '-C']),
  time: new Set(['-o', '--output', '-f', '--format']),
  timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
  stdbuf: new Set(['-i', '--input', '-o', '--output', '-e', '--error']),
  nohup: EMPTY_STR_SET,
  exec: new Set(['-a']),
  wsl: WSL_SESSION_VALUE_FLAG_SET,
  'wsl.exe': WSL_SESSION_VALUE_FLAG_SET,
  nice: new Set(['-n', '--adjustment']),
  ionice: new Set(['-c', '--class', '-n', '--classdata', '-p', '-P', '-u']),
  chrt: new Set(['-p', '-T', '--sched-runtime', '-P', '--sched-period', '-D', '--sched-deadline']),
  taskset: EMPTY_STR_SET,
  setsid: EMPTY_STR_SET,
  eval: EMPTY_STR_SET,
});

export const SYSTEM_WRAPPER_SHORT_VALUE_CHARS: Readonly<Record<string, ReadonlySet<string>>> = nullProtoRecord({
  sudo: charSetFrom('ughprtCDTURa'),
  env: charSetFrom('uCa'),
  doas: charSetFrom('uC'),
  chrt: charSetFrom('TPD'),
  su: charSetFrom('sgGw'),
  timeout: charSetFrom('ks'),
  ionice: charSetFrom('cn'),
  exec: charSetFrom('a'),
  time: charSetFrom('of'),
});

export const PM2_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-n', '--name', '-i', '--instances', '-u', '--user', '--uid', '--gid', '--cwd',
  '-l', '--log', '-o', '--output', '-e', '--error', '--pid', '-p', '--port',
  '--lines', '--namespace', '--max-memory-restart', '--interpreter', '--interpreter-args',
  '--node-args', '--log-type', '--log-date-format', '--cron', '--cron-restart',
  '--watch-delay', '--restart-delay', '--max-restarts', '--min-uptime', '--kill-timeout', '--listen-timeout',
]);

export const CURL_SHORT_BOOL_CHARS: ReadonlySet<string> = charSetFrom('sSLfkiIvN46GO');
export const WGET_SHORT_BOOL_CHARS: ReadonlySet<string> = charSetFrom('qnvckrNp');
export const GIT_ADD_SHORT_BOOL_CHARS: ReadonlySet<string> = charSetFrom('nvfipeuANU');
export const GIT_TOP_LEVEL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C', '-c', '--attr-source', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix',
]);

export const KNOWN_RG_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--auto-hybrid-regex', '--binary', '--block-buffered', '--byte-offset', '--case-sensitive',
  '--color', '--colors', '--column', '--context-separator', '--count', '--count-matches',
  '--crlf', '--debug', '--dfa-size-limit', '--engine', '--field-context-separator',
  '--field-match-separator', '--files', '--files-with-matches', '--files-without-match',
  '--fixed-strings', '--follow', '--generate', '--heading', '--hidden', '--hostname-bin',
  '--hyperlink-format', '--iglob', '--ignore-case', '--ignore-file-case-insensitive',
  '--include-zero', '--invert-match', '--json', '--line-buffered', '--line-number',
  '--line-regexp', '--max-columns-preview', '--mmap', '--multiline', '--multiline-dotall',
  '--no-auto-hybrid-regex', '--no-binary', '--no-block-buffered', '--no-byte-offset',
  '--no-column', '--no-config', '--no-context-separator', '--no-crlf',
  '--no-encoding', '--no-filename', '--no-fixed-strings', '--no-follow', '--no-heading',
  '--no-hidden', '--no-ignore', '--no-ignore-dot', '--no-ignore-exclude',
  '--no-ignore-files', '--no-ignore-global', '--no-ignore-messages', '--no-ignore-parent',
  '--no-ignore-vcs', '--no-line-buffered', '--no-line-number', '--no-max-columns-preview',
  '--no-messages', '--no-mmap', '--no-multiline', '--no-multiline-dotall', '--no-pcre2',
  '--no-pcre2-unicode', '--no-pre', '--no-require-git', '--no-search-zip', '--no-smart-case',
  '--no-sort-files', '--no-stats', '--no-text', '--no-trim', '--no-unicode', '--null',
  '--null-data', '--one-file-system', '--only-matching', '--passthru', '--path-separator',
  '--pcre2', '--pcre2-unicode', '--pcre2-version', '--pre', '--pre-glob', '--pretty',
  '--quiet', '--regex-size-limit', '--require-git', '--search-zip', '--smart-case',
  '--sort', '--sort-files', '--sortr', '--stats', '--stop-on-nonmatch', '--text',
  '--trace', '--trim', '--type-add', '--type-clear', '--type-list', '--unrestricted',
  '--vimgrep', '--with-filename', '--word-regexp',
]);

export const KNOWN_GREP_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--extended-regexp', '--fixed-strings', '--basic-regexp', '--perl-regexp',
  '--ignore-case', '--no-ignore-case', '--word-regexp', '--line-regexp',
  '--null-data', '--no-messages', '--invert-match', '--version', '--help',
  '--byte-offset', '--line-number', '--line-buffered', '--with-filename', '--no-filename',
  '--only-matching', '--quiet', '--silent', '--text', '--binary', '--null',
  '--recursive', '--dereference-recursive', '--files-without-match', '--files-with-matches',
  '--count', '--initial-tab', '--color', '--colour', '--binary-files',
]);

function makeSpec(
  canonicalName: string,
  valueFlags: ReadonlySet<string>,
  shortValueChars: ReadonlySet<string> = EMPTY_STR_SET,
  overrides?: Partial<Omit<ToolArgvSpec, 'canonicalName' | 'valueFlags' | 'shortValueChars'>>,
): ToolArgvSpec {
  return {
    canonicalName,
    valueFlags,
    twoValueFlags: overrides?.twoValueFlags ?? EMPTY_STR_SET,
    optionalValueFlags: overrides?.optionalValueFlags ?? EMPTY_STR_SET,
    shortValueChars,
    shortBoolChars: overrides?.shortBoolChars,
    knownLongFlags: overrides?.knownLongFlags,
    caseInsensitiveFlags: overrides?.caseInsensitiveFlags ?? false,
    stopAtFirstPositional: overrides?.stopAtFirstPositional ?? false,
    allowEnvAssignmentsBeforeCmd: overrides?.allowEnvAssignmentsBeforeCmd ?? false,
    doubleDashPolicy: overrides?.doubleDashPolicy ?? 'end-of-options',
  };
}

const TOOL_SPEC_MAP: ReadonlyMap<string, ToolArgvSpec> = (() => {
  const rgSpec = makeSpec('rg', RG_VALUE_FLAG_SET, charSetFrom(SHORT_VALUE_CHARS_BY_TOOL['rg'] ?? ''), {
    knownLongFlags: KNOWN_RG_LONG_FLAGS,
  });
  const grepSpec = makeSpec('grep', GREP_MANDATORY_VALUE_FLAG_SET, charSetFrom(SHORT_VALUE_CHARS_BY_TOOL['grep'] ?? ''), {
    optionalValueFlags: new Set(['--color', '--colour']),
    knownLongFlags: KNOWN_GREP_LONG_FLAGS,
  });
  const jqSpec = makeSpec('jq', CLI_MANDATORY_VALUE_FLAG_SET_BY_TOOL['jq'] ?? EMPTY_STR_SET, charSetFrom('Lf'), {
    twoValueFlags: JQ_TWO_ARG_FLAGS,
  });
  const curlSpec = makeSpec('curl', new Set(['-o', '--output', '-d', '--data', '-H', '--header', '-X', '--request', '-u', '--user']), charSetFrom('odHXu'), {
    shortBoolChars: CURL_SHORT_BOOL_CHARS,
  });
  const wgetSpec = makeSpec('wget', new Set(['-O', '--output-document', '-o', '--output-file']), charSetFrom('Oo'), {
    shortBoolChars: WGET_SHORT_BOOL_CHARS,
  });
  const tailSpec = makeSpec('tail', CLI_MANDATORY_VALUE_FLAG_SET_BY_TOOL['tail'] ?? EMPTY_STR_SET, charSetFrom('ncs'), {
    optionalValueFlags: new Set(['--follow']),
  });
  const entries: Array<[string, ToolArgvSpec]> = [
    ['rg', rgSpec],
    ['ripgrep', rgSpec],
    ['grep', grepSpec],
    ['egrep', grepSpec],
    ['fgrep', grepSpec],
    ['jq', jqSpec],
    ['curl', curlSpec],
    ['wget', wgetSpec],
    ['tail', tailSpec],
    ['git', makeSpec('git', GIT_TOP_LEVEL_VALUE_FLAGS, charSetFrom('Cc'), { stopAtFirstPositional: true })],
  ];
  for (const [tool, flagSet] of Object.entries(CLI_MANDATORY_VALUE_FLAG_SET_BY_TOOL)) {
    if (!entries.some(([k]) => k === tool)) {
      entries.push([tool, makeSpec(tool, flagSet, SHORT_VALUE_CHAR_SET_BY_TOOL.get(tool) ?? EMPTY_STR_SET)]);
    }
  }
  return new Map(entries);
})();

export function getToolArgvSpec(cmdOrBase: string): ToolArgvSpec | undefined {
  return TOOL_SPEC_MAP.get(normalizeToolBasename(cmdOrBase));
}

export const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

export function isPwshCommandFlag(head: string): boolean {
  return head === '-c' || (head.length >= 4 && '-command'.startsWith(head))
    || head === '-cwa' || (head.length >= 9 && '-commandwithargs'.startsWith(head));
}

export function isPwshFileFlag(head: string): boolean {
  return head === '-f' || (head.length >= 3 && '-file'.startsWith(head));
}

export function isPwshEncodedCommandFlag(head: string): boolean {
  return head === '-e' || head === '-ec' || (head.length >= 3 && '-encodedcommand'.startsWith(head));
}

export function isPwshInlineStopFlag(head: string): boolean {
  return isPwshCommandFlag(head) || isPwshEncodedCommandFlag(head);
}

export const PWSH_EXEC_FLAGS: ReadonlySet<string> = new Set([
  '-executionpolicy', '-ep', '-workingdirectory', '-wd', '-inputformat', '-if',
  '-outputformat', '-of', '-configurationname', '-configurationfile', '-settingsfile',
  '-custompipename', '-windowstyle', '-w', '-version', '-v',
]);

const PWSH_LONG_VALUE_PREFIXES: readonly { flag: string; minLen: number }[] = [
  { flag: '-executionpolicy', minLen: 3 },
  { flag: '-workingdirectory', minLen: 3 },
  { flag: '-windowstyle', minLen: 3 },
  { flag: '-inputformat', minLen: 3 },
  { flag: '-outputformat', minLen: 3 },
  { flag: '-settingsfile', minLen: 3 },
  { flag: '-custompipename', minLen: 3 },
  { flag: '-configurationname', minLen: 5 },
  { flag: '-configurationfile', minLen: 5 },
  { flag: '-version', minLen: 2 },
];

export const PWSH_VERSION_VALUE_RE = /^\d+(?:\.\d+)*$/;

export function isPwshNoProfileFlag(head: string): boolean {
  return head.length >= 4 && '-noprofile'.startsWith(head);
}

export function isPwshNonInteractiveFlag(head: string): boolean {
  return head.length >= 5 && '-noninteractive'.startsWith(head);
}

export function isPwshExecutionPolicyFlag(head: string): boolean {
  return head === '-ep' || (head.length >= 3 && '-executionpolicy'.startsWith(head));
}

export function isPwshValueFlag(arg: string): boolean {
  const low = arg.toLowerCase();
  if (low.includes(':') || !low.startsWith('-')) return false;
  if (PWSH_EXEC_FLAGS.has(low)) return true;
  return PWSH_LONG_VALUE_PREFIXES.some(p => low.length >= p.minLen && p.flag.startsWith(low));
}

export function normalizePwshFlagToken(rawLower: string): string {
  if (!rawLower.startsWith('/') || rawLower === '/?') return rawLower;
  const colonIdx = rawLower.indexOf(':');
  const hasExtraSlash = colonIdx !== -1
    ? rawLower.includes('/', 1) && rawLower.indexOf('/', 1) < colonIdx
    : rawLower.includes('/', 1);
  return hasExtraSlash ? rawLower : `-${rawLower.slice(1)}`;
}

export function shouldSkipPwshValueOperand(head: string, hasColon: boolean, nextArg: string | undefined): boolean {
  if (hasColon || !isPwshValueFlag(head)) return false;
  if (head.length >= 2 && '-version'.startsWith(head)) {
    return nextArg !== undefined && PWSH_VERSION_VALUE_RE.test(nextArg);
  }
  return true;
}

const ENV_S_FLAG_RE = /^-[i0v]*S([\s\S]*)$/;

export function parseEnvSplitShortFlag(tok: string): { attached: string } | null {
  const m = ENV_S_FLAG_RE.exec(tok);
  return m !== null ? { attached: m[1] ?? '' } : null;
}

export function isEnvSplitLongFlagHead(head: string): boolean {
  return head.length >= 3 && '--split-string'.startsWith(head);
}

export interface EnvSplitFlagMatch {
  readonly kind: 'long' | 'short';
  readonly attached: string;
  readonly hasEq: boolean;
}

/**
 * [INTENT]: Parse GNU `env` `-S`/`--split-string` (including `--s`..`--split-string` and `--s=...`,
 * plus combined short `-iS`, `-0S`, `-vS`) into `{ kind, attached, hasEq }` (`readEnvSplitFlagValue` resolves `consumesNext`).
 */
export function parseEnvSplitFlagArg(tok: string): EnvSplitFlagMatch | null {
  if (!tok.startsWith('-')) return null;
  if (tok.startsWith('--')) {
    const eqIdx = tok.indexOf('=');
    const head = eqIdx !== -1 ? tok.slice(0, eqIdx) : tok;
    if (!isEnvSplitLongFlagHead(head)) return null;
    return {
      kind: 'long',
      attached: eqIdx !== -1 ? tok.slice(eqIdx + 1) : '',
      hasEq: eqIdx !== -1,
    };
  }
  const shortMatch = parseEnvSplitShortFlag(tok);
  return shortMatch !== null ? { kind: 'short', attached: shortMatch.attached, hasEq: false } : null;
}

export function readEnvSplitFlagValue(
  tok: string,
  nextArg: string | undefined,
): { readonly value: string; readonly consumesNext: boolean } | null {
  const splitOpt = parseEnvSplitFlagArg(tok);
  if (splitOpt === null) return null;
  if (splitOpt.attached.length > 0 || splitOpt.hasEq) {
    return { value: splitOpt.attached, consumesNext: false };
  }
  return nextArg !== undefined ? { value: nextArg, consumesNext: true } : null;
}

export function tokenizeArgs(str: string): string[] {
  const args: string[] = [];
  let currentArg = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    if (char === undefined) continue;
    if (char === '\\' && quote !== "'") {
      let runLen = 1;
      while (str[i + runLen] === '\\') runLen++;
      const afterRun = str[i + runLen];
      if (afterRun === '"' || (quote === null && afterRun === "'")) {
        const pairCount = Math.floor(runLen / 2);
        if (pairCount > 0) currentArg += '\\'.repeat(pairCount);
        if (runLen % 2 === 1 && afterRun !== undefined) {
          currentArg += afterRun;
          i += runLen;
        } else {
          i += runLen - 1;
        }
        hasToken = true;
        continue;
      }
      currentArg += '\\'.repeat(runLen);
      hasToken = true;
      i += runLen - 1;
      continue;
    }
    if ((char === '"' || char === "'") && quote === null) { quote = char; hasToken = true; continue; }
    if (char === quote) { quote = null; continue; }
    if (quote === null && (char === ' ' || char === '\t' || char === '\n' || char === '\r')) {
      if (hasToken) { args.push(currentArg); currentArg = ''; hasToken = false; }
      continue;
    }
    currentArg += char;
    hasToken = true;
  }
  if (hasToken) args.push(currentArg);
  return args;
}
