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
  return typeof current === 'string' ? formatJsonStringFragment(current, escapeForRawJson) : scalarToString(current, escapeForRawJson && !inQuotes ? 'null' : '');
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
    if (!escapeForRawJson) return typeof data === 'string' ? data : serialized;
    return inQuotes ? formatJsonStringFragment(typeof data === 'string' ? data : serialized, true) : serialized;
  }
  if (key === 'envelope.status') {
    const status = safeGet(vars['envData'], 'status');
    if (status === undefined || status === null) return 'null';
    return typeof status === 'string' ? formatJsonStringFragment(status, escapeForRawJson) : scalarToString(status);
  }
  return null;
}

const MAX_WEBHOOK_RENDERED_CHARS = 1024 * 1024;
const MAX_WEBHOOK_TEMPLATE_DEPTH = 32;

interface RenderBudget {
  used: number;
}

function chargeRenderBudget(budget: RenderBudget, chars: number): void {
  budget.used += chars;
  if (budget.used > MAX_WEBHOOK_RENDERED_CHARS) {
    throw new Error(`Webhook payload template rendered output exceeds maximum size (${MAX_WEBHOOK_RENDERED_CHARS} chars)`);
  }
}

function replaceAllPlaceholdersSinglePass(
  input: string,
  integrationContext: unknown,
  vars: Record<string, unknown>,
  escapeForRawJson: boolean,
  budget: RenderBudget,
): string {
  let cursor = 0;
  let lastMatchEnd = 0;
  let inQuotes = false;
  let escaped = false;
  const result = input.replace(COMBINED_PLACEHOLDER_RE, (match: string, ctxPath: string | undefined, varKey: string | undefined, offset: number): string => {
    if (offset > lastMatchEnd) chargeRenderBudget(budget, offset - lastMatchEnd);
    lastMatchEnd = offset + match.length;
    if (escapeForRawJson) {
      for (let i = cursor; i < offset; i++) {
        const ch = input.charAt(i);
        if (escaped) { escaped = false; continue; }
        if (inQuotes && ch === '\\') { escaped = true; continue; }
        if (ch === '"') inQuotes = !inQuotes;
      }
      cursor = offset + match.length;
    }
    const replacement = varKey !== undefined
      ? (resolveVarPlaceholder(varKey, vars, escapeForRawJson, inQuotes) ?? match)
      : resolveContextToken(match, ctxPath, integrationContext, escapeForRawJson, inQuotes);
    chargeRenderBudget(budget, replacement.length);
    return replacement;
  });
  if (input.length > lastMatchEnd) chargeRenderBudget(budget, input.length - lastMatchEnd);
  return result;
}

function chargeJsonEscapedLength(budget: RenderBudget, str: string): void {
  let len = 2;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x0c || code === 0x0a || code === 0x0d || code === 0x09) {
      len += 2;
    } else if (code < 0x20) {
      len += 6;
    } else {
      len += 1;
    }
    if (budget.used + len > MAX_WEBHOOK_RENDERED_CHARS) {
      budget.used += len;
      throw new Error(`Webhook payload template rendered output exceeds maximum size (${MAX_WEBHOOK_RENDERED_CHARS} chars)`);
    }
  }
  chargeRenderBudget(budget, len);
}

function chargeUnknownValue(budget: RenderBudget, val: unknown, depth = 0): void {
  if (depth > MAX_WEBHOOK_TEMPLATE_DEPTH) {
    throw new Error(`Webhook payload template exceeds maximum nesting depth (${MAX_WEBHOOK_TEMPLATE_DEPTH})`);
  }
  if (typeof val === 'string') { chargeJsonEscapedLength(budget, val); return; }
  if (val === null || val === undefined || typeof val === 'boolean' || typeof val === 'number') {
    chargeRenderBudget(budget, String(val).length);
    return;
  }
  if (Array.isArray(val)) {
    chargeRenderBudget(budget, 2);
    for (let i = 0; i < val.length; i++) {
      if (i > 0) chargeRenderBudget(budget, 1);
      chargeUnknownValue(budget, val[i], depth + 1);
    }
    return;
  }
  if (typeof val === 'object') {
    chargeRenderBudget(budget, 2);
    let first = true;
    for (const k of Object.keys(val)) {
      if (!hasKey(val, k)) continue;
      if (!first) chargeRenderBudget(budget, 1);
      first = false;
      chargeJsonEscapedLength(budget, k);
      chargeRenderBudget(budget, 1);
      chargeUnknownValue(budget, val[k], depth + 1);
    }
    return;
  }
  if (typeof val === 'bigint') { chargeRenderBudget(budget, val.toString().length); return; }
}

function substituteTemplateString(node: string, integrationContext: unknown, vars: Record<string, unknown>, budget: RenderBudget): unknown {
  if (!node.includes('{{')) {
    chargeJsonEscapedLength(budget, node);
    return node;
  }
  const chargeVal = (val: unknown): unknown => {
    chargeUnknownValue(budget, val, 0);
    return val;
  };
  if (node === '{{envelope.data}}') return chargeVal(safeGet(vars['envData'], 'data') ?? null);
  if (node === '{{envelope.status}}') return chargeVal(safeGet(vars['envData'], 'status') ?? null);
  if (node === '{{stdout}}') return chargeVal(vars['stdout'] ?? '');
  if (node === '{{stderr}}') return chargeVal(vars['stderr'] ?? '');
  if (node === '{{code}}') return chargeVal(vars['code'] ?? null);
  if (node === '{{signal}}') return chargeVal(vars['signal'] ?? null);
  if (node === '{{success}}') return chargeVal(vars['success'] ?? false);

  if (integrationContext !== undefined) {
    const exactMatch = EXACT_CONTEXT_PLACEHOLDER_RE.exec(node);
    if (exactMatch) {
      const current = safeGet(integrationContext, exactMatch[1] ?? '');
      if (current !== undefined && current !== node) return chargeVal(current);
    }
  }
  return replaceAllPlaceholdersSinglePass(node, integrationContext, vars, false, budget);
}

function walkTemplateNode(node: unknown, integrationContext: unknown, vars: Record<string, unknown>, budget: RenderBudget, depth = 0): unknown {
  if (depth > MAX_WEBHOOK_TEMPLATE_DEPTH) {
    throw new Error(`Webhook payload template exceeds maximum nesting depth (${MAX_WEBHOOK_TEMPLATE_DEPTH})`);
  }
  if (typeof node === 'string') return substituteTemplateString(node, integrationContext, vars, budget);
  if (Array.isArray(node)) {
    chargeRenderBudget(budget, 2 + (node.length > 1 ? node.length - 1 : 0));
    return node.map((item) => walkTemplateNode(item, integrationContext, vars, budget, depth + 1));
  }
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    Object.setPrototypeOf(out, null);
    chargeRenderBudget(budget, 2);
    let first = true;
    for (const k of Object.keys(node)) {
      if (hasKey(node, k)) {
        if (!first) chargeRenderBudget(budget, 1);
        first = false;
        chargeJsonEscapedLength(budget, k);
        chargeRenderBudget(budget, 1);
        out[k] = walkTemplateNode(node[k], integrationContext, vars, budget, depth + 1);
      }
    }
    return out;
  }
  chargeRenderBudget(budget, String(node).length);
  return node;
}

function renderFallbackTemplate(templateStr: string, integrationContext: unknown, vars: Record<string, unknown>, budget: RenderBudget): string {
  return replaceAllPlaceholdersSinglePass(templateStr, integrationContext, vars, true, budget);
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
  const cached = templateAstCache.get(templateStr);
  if (cached !== undefined) return cached;
  let parsed: unknown = TEMPLATE_AST_FALLBACK;
  if (!hasUnquotedPlaceholderOrNonJson(templateStr)) {
    try {
      parsed = JSON.parse(templateStr);
    } catch {
      parsed = TEMPLATE_AST_FALLBACK;
    }
  }
  if (templateAstCache.size >= MAX_TEMPLATE_AST_CACHE) {
    const oldestKey = templateAstCache.keys().next().value;
    if (oldestKey !== undefined) templateAstCache.delete(oldestKey);
  }
  templateAstCache.set(templateStr, parsed);
  return parsed;
}

/**
 * [INTENT]: Renders webhook payload templates via cached JSON-AST substitution with quote-aware raw fallback.
 * [INVARIANT]: Null-prototype objects, depth cap (32), and cumulative `MAX_WEBHOOK_RENDERED_CHARS` (1048576) budget cap prevent prototype pollution, recursion DoS, and template expansion DoS.
 */
export function renderWebhookTemplate(templateStr: string, integrationContext: unknown, vars: Record<string, unknown>): string {
  const ast = getParsedTemplateAst(templateStr);
  const budget: RenderBudget = { used: 0 };
  if (ast === TEMPLATE_AST_FALLBACK) {
    return renderFallbackTemplate(templateStr, integrationContext, vars, budget);
  }
  const rendered = JSON.stringify(walkTemplateNode(ast, integrationContext, vars, budget));
  if (rendered.length > MAX_WEBHOOK_RENDERED_CHARS) {
    throw new Error(`Webhook payload template rendered output exceeds maximum size (${MAX_WEBHOOK_RENDERED_CHARS} chars)`);
  }
  return rendered;
}

