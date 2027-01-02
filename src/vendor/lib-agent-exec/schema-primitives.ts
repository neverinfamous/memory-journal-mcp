// @ts-nocheck
// [BOUNDARY]: Primitive schema building blocks for PayloadSchema; downstream modules trust sanitized strings.
import { z } from 'zod';
import { hasUnsafeWin32PathSyntax } from './path-safety.js';

export const INT32_MAX = 2147483647;
export const MAX_BUFFER_BYTES = 100 * 1024 * 1024;
export const MAX_WEBHOOK_TEMPLATE_BYTES = 256 * 1024;

const UNSAFE_STRING_CHAR_RE = /[\0\r\uFEFF]/;

export function hasUnsafeStringChars(val: string): boolean {
  return UNSAFE_STRING_CHAR_RE.test(val);
}

export const noNullString = z.string().refine(val => !val.includes('\0'), 'Must not contain null bytes');

export const safeString = z.string().superRefine((val, ctx) => {
  if (!UNSAFE_STRING_CHAR_RE.test(val)) return;
  if (val.includes('\0')) ctx.addIssue({ code: 'custom', message: 'Must not contain null bytes' });
  if (val.includes('\r')) {
    ctx.addIssue({
      code: 'custom',
      message: 'Must not contain carriage returns (in PowerShell double-quoted strings, backtick-r expands to CR; use single quotes or escape backticks)',
    });
  }
  if (val.includes('\uFEFF')) ctx.addIssue({ code: 'custom', message: 'Must not contain BOMs' });
});

export const safePathString = safeString.max(1024).refine(
  val => !hasUnsafeWin32PathSyntax(val),
  'Path must not use UNC/device prefixes, alternate data streams, or reserved DOS device names',
);

export const safeOutputTargetString = safeString
  .max(1024)
  .refine(val => val.trim().length > 0, 'Output target must not be empty')
  .refine(
    val => /^https?:\/\//i.test(val) || !hasUnsafeWin32PathSyntax(val),
    'Output target must not use UNC/device prefixes, alternate data streams, or reserved DOS device names',
  );

export function isUnknownArray(val: unknown): val is unknown[] {
  return Array.isArray(val);
}

export const safeStringArray = z.preprocess((val) => {
  if (isUnknownArray(val)) {
    if (val.length > 1000) return val;
    for (let i = 0; i < val.length; i++) {
      if (typeof val[i] !== 'string') {
        return val
          .filter((item): item is NonNullable<unknown> => item !== null && item !== undefined)
          .map((item): unknown => (typeof item === 'number' || typeof item === 'boolean') ? String(item) : item);
      }
    }
  }
  return val;
}, z.array(safeString).max(1000));

export const lenientBoolean = z
  .union([z.boolean(), z.literal('true'), z.literal('false')])
  .transform(val => val === true || val === 'true');

export const TARGET_WSL2_ALIASES = ['wsl', 'wsl2', 'linux', 'ubuntu', 'debian', 'posix', 'bash', 'sh', 'zsh'] as const;
export const TARGET_WINDOWS_ALIASES = ['native', 'win', 'win32', 'win64', 'windows', 'pwsh', 'powershell', 'powershell.exe', 'pwsh.exe', 'cmd', 'cmd.exe', 'bat', 'ps', 'ps1', 'dos', 'host', 'local', 'default'] as const;

const TARGET_WSL2_ALIAS_SET: ReadonlySet<string> = new Set(TARGET_WSL2_ALIASES);
const TARGET_WINDOWS_ALIAS_SET: ReadonlySet<string> = new Set(TARGET_WINDOWS_ALIASES);

export function normalizeTarget(raw: string): 'windows' | 'wsl2' | null {
  if (raw === 'windows' || raw === 'wsl2') return raw;
  if (UNSAFE_STRING_CHAR_RE.test(raw)) return null;
  const v = raw.trim().toLowerCase();
  if (TARGET_WSL2_ALIAS_SET.has(v)) return 'wsl2';
  if (TARGET_WINDOWS_ALIAS_SET.has(v)) return 'windows';
  return null;
}

export const targetNormalizeSchema = z.preprocess((val) => {
  if (val === 'windows' || val === 'wsl2') return val;
  if (typeof val === 'string') {
    return normalizeTarget(val) ?? val;
  }
  return val;
}, z.union([z.literal('windows'), z.literal('wsl2')]));

export const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const envKeySchema = safeString.min(1, 'env key must not be empty').max(256, 'env key must not exceed 256 characters')
  .refine(val => !/[=\r\n\0]/.test(val), 'env variable name must not contain = or control characters')
  .refine(val => !FORBIDDEN_ENV_KEYS.has(val), 'env variable name must not be a reserved prototype property');
const envValueSchema = z.union([z.string(), z.number(), z.boolean()]).transform(String).pipe(safeString.max(32768, 'env value must not exceed 32768 characters'));
const webhookHeaderKeySchema = safeString.min(1, 'webhook header name must not be empty').max(256, 'webhook header name must not exceed 256 characters')
  .refine(val => !/[\r\n\0]/.test(val), 'webhook header name must not contain CR, LF, or null bytes')
  .refine(val => !FORBIDDEN_ENV_KEYS.has(val), 'webhook header name must not be a reserved prototype property');
const webhookHeaderValueSchema = envValueSchema
  .refine(val => val.length <= 8192, 'webhook header value must not exceed 8192 characters')
  .refine(val => !val.includes('\n'), 'webhook header value must not contain LF');

function makeSafeRecordSchema(
  field: string,
  reservedMsg: string,
  maxKeys: number,
  keySchema: z.ZodType<string>,
  valSchema: z.ZodType<string>,
): z.ZodType<Record<string, string>> {
  return z.unknown()
    .superRefine((raw, ctx) => {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        ctx.addIssue({ code: 'custom', message: `${field} must be an object` });
        return;
      }
      const keys = Object.keys(raw);
      if (keys.length > maxKeys) {
        ctx.addIssue({ code: 'custom', message: `${field} exceeds maximum key limit of ${maxKeys}` });
      }
      if (keys.some(k => FORBIDDEN_ENV_KEYS.has(k))) {
        ctx.addIssue({ code: 'custom', message: reservedMsg });
      }
    })
    .pipe(z.record(keySchema, valSchema));
}

export const envRecordSchema = makeSafeRecordSchema('env', 'env variable name must not be a reserved prototype property', 256, envKeySchema, envValueSchema);
export const webhookHeaderRecordSchema = makeSafeRecordSchema('webhookHeaders', 'webhook header name must not be a reserved prototype property', 64, webhookHeaderKeySchema, webhookHeaderValueSchema);
