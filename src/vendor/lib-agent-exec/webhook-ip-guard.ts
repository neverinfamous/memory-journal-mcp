// @ts-nocheck
import net from 'node:net';

const METADATA_HOSTS: ReadonlySet<string> = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'fd00:ec2::254',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
]);

export function normalizeWebhookHost(rawHost: string): string {
  return rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.+$/, '');
}

function parseIPv4Octets(ip: string): [number, number, number, number] | null {
  if (net.isIPv4(ip) === false) return null;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0];
}

function parseIPv6Groups(raw: string): number[] | null {
  if (net.isIPv6(raw) === false) return null;
  let expanded = raw;
  const lastColon = expanded.lastIndexOf(':');
  if (lastColon !== -1 && expanded.includes('.')) {
    const tailOctets = parseIPv4Octets(expanded.slice(lastColon + 1));
    if (tailOctets === null) return null;
    const hi = ((tailOctets[0] << 8) | tailOctets[1]).toString(16);
    const lo = ((tailOctets[2] << 8) | tailOctets[3]).toString(16);
    expanded = `${expanded.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = expanded.split('::');
  if (halves.length > 2) return null;
  const left = (halves[0] ?? '').length > 0 ? (halves[0] ?? '').split(':') : [];
  const right = halves.length === 2 && (halves[1] ?? '').length > 0 ? (halves[1] ?? '').split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right].map(g => Number.parseInt(g, 16));
  return groups.length === 8 && groups.every(n => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? groups : null;
}

function isBlockedIPv4Octets(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

/**
 * [INTENT]: Block private/CGNAT/link-local/ULA/NAT64/6to4/ISATAP/Teredo/metadata IPs while permitting loopback webhook targets.
 */
export function isBlockedWebhookIp(rawIp: string): boolean {
  const host = normalizeWebhookHost(rawIp);
  if (host.length === 0 || METADATA_HOSTS.has(host)) return true;
  const ipv4 = parseIPv4Octets(host);
  if (ipv4 !== null) return isBlockedIPv4Octets(ipv4);
  const v6 = parseIPv6Groups(host);
  if (v6 === null) return false;
  const [w0, w1, w2, w3, w4, w5, w6, w7] = v6;
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0) {
    return w7 !== 1; // Block unspecified ::; allow loopback ::1
  }
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) return true; // Discard-Only 0100::/64
  if (w0 === 0x2001 && (w1 === 0 || w1 === 0x0db8)) return true; // Teredo 2001::/32 & Doc 2001:db8::/32
  if ((w0 !== undefined && (w0 & 0xfe00) === 0xfc00) || (w0 !== undefined && (w0 & 0xffc0) === 0xfe80)) return true;
  if (w0 !== undefined && ((w0 & 0xff00) === 0xff00 || (w0 & 0xffc0) === 0xfec0)) return true;
  if (w0 === 0x0064 && w1 === 0xff9b && ((w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) || w2 === 1)) return true;
  if ((w4 === 0x0000 || w4 === 0x0200) && w5 === 0x5efe && w6 !== undefined && w7 !== undefined) {
    return isBlockedIPv4Octets([w6 >> 8, w6 & 0xff, w7 >> 8, w7 & 0xff]);
  }
  const isEmbeddedV4Prefix = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && (
    (w4 === 0 && (w5 === 0 || w5 === 0xffff)) ||
    (w4 === 0xffff && w5 === 0)
  );
  if (isEmbeddedV4Prefix && w6 !== undefined && w7 !== undefined) {
    return isBlockedIPv4Octets([w6 >> 8, w6 & 0xff, w7 >> 8, w7 & 0xff]);
  }
  if (w0 === 0x2002 && w1 !== undefined && w2 !== undefined) {
    return isBlockedIPv4Octets([w1 >> 8, w1 & 0xff, w2 >> 8, w2 & 0xff]);
  }
  return false;
}
