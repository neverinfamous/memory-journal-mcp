// @ts-nocheck
function hasKey<K extends PropertyKey>(obj: object, key: K): obj is Record<K, unknown> {
  return Object.hasOwn(obj, key);
}

function safeGet(obj: unknown, path: string): unknown {
  if (!path) return obj;
  if (!path.includes('.')) {
    return typeof obj === 'object' && obj !== null && hasKey(obj, path) ? obj[path] : undefined;
  }
  let current = obj;
  for (const key of path.split('.')) {
    if (typeof current === 'object' && current !== null && hasKey(current, key)) {
      current = current[key];
    } else {
      return undefined;
    }
  }
  return current;
}

const COMBINED_PLACEHOLDER_RE = /\{\{integrationContext(?:\.([a-zA-Z0-9_.]+))?\}\}|\{\{(stdout|stderr|code|signal|success|envelope\.data|envelope\.status)\}\}/g;
const EXACT_CONTEXT_PLACEHOLDER_RE = /^\{\{integrationContext(?:\.([a-zA-Z0-9_.]+))?\}\}$/;

function formatJsonStringFragment(value: string, escapeForRawJson: boolean): string {
  return escapeForRawJson ? JSON.stringify(value).slice(1, -1) : value;
}

function scalarToString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return fallback;
  return JSON.stringify(value) ?? fallback;
}

function resolveContextToken(match: string, pathStr: string | undefined, integrationContext: unknown, escapeForRawJson: boolean, inQuotes: boolean): string {
  if (integrationContext === undefined) return match;
  const current = safeGet(integrationContext, typeof pathStr === 'string' ? pathStr : '');
  if (current === undefined) return match;
  if (typeof current === 'object' && current !== null) {
    const serialized = JSON.stringify(current);
    if (!escapeForRawJson) return serialized;
    return inQuotes ? formatJsonStringFragment(serialized, true) : serialized;
  }
  return typeof current === 'string' ? formatJsonStringFragment(current, escapeForRawJson) : scalarToString(current);
}

function resolveVarPlaceholder(key: string, vars: Record<string, unknown>, escapeForRawJson: boolean, inQuotes: boolean): string | null {
  if (key === 'stdout') return formatJsonStringFragment(scalarToString(vars['stdout']), escapeForRawJson);
  if (key === 'stderr') return formatJsonStringFragment(scalarToString(vars['stderr']), escapeForRawJson);
  if (key === 'code') return scalarToString(vars['code'], 'null');
  if (key === 'signal') {
    const sig = vars['signal'];
    return typeof sig === 'string' ? formatJsonStringFragment(sig, escapeForRawJson) : scalarToString(sig, 'null');
  }
  if (key === 'success') return vars['success'] === true ? 'true' : 'false';
  if (key === 'envelope.data') {
    const data = safeGet(vars['envData'], 'data');
    if (data === undefined) return 'null';
    const serialized = JSON.stringify(data);
    if (!escapeForRawJson) return serialized;
    return inQuotes ? formatJsonStringFragment(typeof data === 'string' ? data : serialized, true) : serialized;
  }
  if (key === 'envelope.status') {
    const status = safeGet(vars['envData'], 'status');
    if (status === undefined || status === null) return 'null';
    return typeof status === 'string' ? formatJsonStringFragment(status, escapeForRawJson) : scalarToString(status);
  }
  return null;
}

function replaceAllPlaceholdersSinglePass(
  input: string,
  integrationContext: unknown,
  vars: Record<string, unknown>,
  escapeForRawJson: boolean,
): string {
  let cursor = 0;
  let inQuotes = false;
  let escaped = false;
  return input.replace(COMBINED_PLACEHOLDER_RE, (match: string, ctxPath: string | undefined, varKey: string | undefined, offset: number): string => {
    if (escapeForRawJson) {
      for (let i = cursor; i < offset; i++) {
        const ch = input.charAt(i);
        if (escaped) { escaped = false; continue; }
        if (inQuotes && ch === '\\') { escaped = true; continue; }
        if (ch === '"') inQuotes = !inQuotes;
      }
      cursor = offset + match.length;
    }
    if (varKey !== undefined) return resolveVarPlaceholder(varKey, vars, escapeForRawJson, inQuotes) ?? match;
    return resolveContextToken(match, ctxPath, integrationContext, escapeForRawJson, inQuotes);
  });
}

function substituteTemplateString(node: string, integrationContext: unknown, vars: Record<string, unknown>): unknown {
  if (!node.includes('{{')) return node;
  if (node === '{{envelope.data}}') return safeGet(vars['envData'], 'data') ?? null;
  if (node === '{{envelope.status}}') return safeGet(vars['envData'], 'status') ?? null;
  if (node === '{{stdout}}') return vars['stdout'] ?? '';
  if (node === '{{stderr}}') return vars['stderr'] ?? '';
  if (node === '{{code}}') return vars['code'] ?? null;
  if (node === '{{signal}}') return vars['signal'] ?? null;
  if (node === '{{success}}') return vars['success'] ?? false;

  if (integrationContext !== undefined) {
    const exactMatch = EXACT_CONTEXT_PLACEHOLDER_RE.exec(node);
    if (exactMatch) {
      const current = safeGet(integrationContext, exactMatch[1] ?? '');
      if (current !== undefined && current !== node) return current;
    }
  }
  return replaceAllPlaceholdersSinglePass(node, integrationContext, vars, false);
}

const MAX_WEBHOOK_TEMPLATE_DEPTH = 32;

function walkTemplateNode(node: unknown, integrationContext: unknown, vars: Record<string, unknown>, depth = 0): unknown {
  if (depth > MAX_WEBHOOK_TEMPLATE_DEPTH) {
    throw new Error(`Webhook payload template exceeds maximum nesting depth (${MAX_WEBHOOK_TEMPLATE_DEPTH})`);
  }
  if (typeof node === 'string') return substituteTemplateString(node, integrationContext, vars);
  if (Array.isArray(node)) return node.map((item) => walkTemplateNode(item, integrationContext, vars, depth + 1));
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    Object.setPrototypeOf(out, null);
    for (const k of Object.keys(node)) {
      if (hasKey(node, k)) {
        out[k] = walkTemplateNode(node[k], integrationContext, vars, depth + 1);
      }
    }
    return out;
  }
  return node;
}

function renderFallbackTemplate(templateStr: string, integrationContext: unknown, vars: Record<string, unknown>): string {
  return replaceAllPlaceholdersSinglePass(templateStr, integrationContext, vars, true);
}

function hasUnquotedPlaceholderOrNonJson(str: string): boolean {
  let i = 0;
  while (i < str.length && (str[i] === ' ' || str[i] === '\t' || str[i] === '\r' || str[i] === '\n')) i += 1;
  const first = str[i];
  if (first !== '{' && first !== '[') return true;
  let inString = false;
  let escape = false;
  for (; i < str.length; i += 1) {
    const ch = str[i];
    if (escape) { escape = false; continue; }
    if (inString) {
      if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{' && str[i + 1] === '{') return true;
  }
  return false;
}

const TEMPLATE_AST_FALLBACK = Symbol('TEMPLATE_AST_FALLBACK');
const MAX_TEMPLATE_AST_CACHE = 32;
const templateAstCache = new Map<string, unknown>();

function getParsedTemplateAst(templateStr: string): unknown {
  if (templateAstCache.has(templateStr)) {
    return templateAstCache.get(templateStr);
  }
  let parsed: unknown = TEMPLATE_AST_FALLBACK;
  if (!hasUnquotedPlaceholderOrNonJson(templateStr)) {
    try {
      parsed = JSON.parse(templateStr);
    } catch {
      parsed = TEMPLATE_AST_FALLBACK;
    }
  }
  if (templateAstCache.size >= MAX_TEMPLATE_AST_CACHE) templateAstCache.clear();
  templateAstCache.set(templateStr, parsed);
  return parsed;
}

/**
 * [INTENT]: Renders webhook payload templates via cached JSON-AST substitution with quote-aware raw fallback.
 * [INVARIANT]: Null-prototype objects and depth cap (32) prevent prototype pollution and recursion DoS.
 */
export function renderWebhookTemplate(templateStr: string, integrationContext: unknown, vars: Record<string, unknown>): string {
  const ast = getParsedTemplateAst(templateStr);
  if (ast === TEMPLATE_AST_FALLBACK) {
    return renderFallbackTemplate(templateStr, integrationContext, vars);
  }
  return JSON.stringify(walkTemplateNode(ast, integrationContext, vars));
}

