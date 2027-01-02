// @ts-nocheck
/**
 * [INTENT]: Centralized ANSI color constants for warning and autonomous-healing banners.
 * Keep this module dependency-free so lightweight CLI entrypoints preserve their import boundary.
 */
export const ANSI_OK = '\x1b[32m';
export const ANSI_WARN = '\x1b[33m';
export const ANSI_RESET = '\x1b[0m';

// eslint-disable-next-line no-control-regex -- intentionally strips C0/C1/VT/bidi control chars from terminal banner tokens
const BANNER_VT_OR_CTRL_RE = /(?:\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])|[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069])+/g;

/** [INTENT]: Strip terminal escape sequences and control/bidi characters before interpolating untrusted tokens into stderr banners. */
export function sanitizeBannerToken(value: string, maxLen = 200): string {
  const cleaned = value.replace(BANNER_VT_OR_CTRL_RE, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return maxLen <= 3 ? cleaned.slice(0, Math.max(0, maxLen)) : `${cleaned.slice(0, maxLen - 3)}...`;
}

/** [INTENT]: Emit a warning/hint continuation line to stderr wrapped in ANSI_WARN/ANSI_RESET so terminals do not tint it red. */
export function logWarn(message: string): void {
  console.error(`${ANSI_WARN}${message}${ANSI_RESET}`);
}
