import net from 'node:net';
import { StepError } from '../base-adapter.js';

export type AddressPolicyMode = 'live' | 'sandbox';

export interface AddressPolicyConfig {
  mode: AddressPolicyMode;
  allowedPorts?: ReadonlySet<number> | readonly number[];
  allowSandboxLoopback?: boolean;
}

export interface ResolvedAddressPolicyConfig {
  mode: AddressPolicyMode;
  allowedPorts: ReadonlySet<number>;
  allowSandboxLoopback: boolean;
}

const MAX_TCP_PORT = 65535;
const STRICT_DECIMAL_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const HEX_GROUP_RE = /^[0-9a-fA-F]{1,4}$/;

/**
 * Case-insensitive query parameter names forbidden on external connector URLs (P2-03).
 */
export const SECRET_QUERY_PARAM_NAMES: ReadonlySet<string> = new Set([
  'key',
  'apikey',
  'api_key',
  'api-key',
  'x-api-key',
  'x_api_key',
  'token',
  'access_token',
  'access-token',
  'refresh_token',
  'refresh-token',
  'id_token',
  'id-token',
  'auth_token',
  'auth-token',
  'bearer_token',
  'bearer-token',
  'auth',
  'authorization',
  'secret',
  'secret_key',
  'secret-key',
  'private_key',
  'private-key',
  'password',
  'passwd',
  'pwd',
  'signature',
  'sig',
  'bearer',
  'client_secret',
  'client-secret',
  'session_token',
  'session-token',
  'oauth_token',
  'oauth-token',
]);

const NORMALIZED_SECRET_QUERY_PARAM_NAMES: ReadonlySet<string> = new Set(
  Array.from(SECRET_QUERY_PARAM_NAMES, (name) => normalizeSecretQueryParamName(name)),
);

function normalizeSecretQueryParamName(rawName: string): string {
  return rawName.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

/**
 * Returns `true` for query parameter names that match `SECRET_QUERY_PARAM_NAMES` after
 * non-alphanumeric normalization, excluding `'key'` which is permitted on OpenAPI operation URLs.
 */
export function isForbiddenOpenApiQueryParamName(rawName: string): boolean {
  if (typeof rawName !== 'string') {
    return false;
  }
  const normalized = normalizeSecretQueryParamName(rawName);
  return (
    normalized.length > 0 &&
    normalized !== 'key' &&
    NORMALIZED_SECRET_QUERY_PARAM_NAMES.has(normalized)
  );
}

/**
 * Fails closed (`CONNECTOR_URL_SECRET_FORBIDDEN`) if a connector URL carries secret-bearing
 * query parameter names or, when `forbidAnyQuery` is true (OpenAPI baseUrl), any query params.
 * When `allowOperationKeyQueryParam` is true, non-secret operation query parameter `'key'` is
 * permitted while all other `SECRET_QUERY_PARAM_NAMES` remain forbidden.
 * Never includes raw query strings or parameter values in error messages or details.
 */
export function assertNoSecretQueryParams(
  url: URL,
  options?: { forbidAnyQuery?: boolean; allowOperationKeyQueryParam?: boolean },
): void {
  if (!(url instanceof URL)) {
    throw new StepError({
      message: 'Connector URL must be a valid URL instance',
      category: 'VALIDATION',
      code: 'CONNECTOR_URL_SECRET_FORBIDDEN',
      statusCode: 400,
      retryable: false,
      details: {
        requestSent: false,
        code: 'CONNECTOR_URL_SECRET_FORBIDDEN',
        param: '',
      },
    });
  }

  const redactedUrl = redactUrlForLog(url);
  let firstParam: string | null = null;

  for (const rawKey of url.searchParams.keys()) {
    if (firstParam === null) {
      firstParam = rawKey;
    }
    const normalized = normalizeSecretQueryParamName(rawKey);
    const isForbidden = options?.allowOperationKeyQueryParam
      ? isForbiddenOpenApiQueryParamName(rawKey)
      : normalized.length > 0 && NORMALIZED_SECRET_QUERY_PARAM_NAMES.has(normalized);
    if (isForbidden) {
      throw new StepError({
        message: `Secret-bearing query parameter '${rawKey}' is forbidden in connector URL ${redactedUrl}`,
        category: 'VALIDATION',
        code: 'CONNECTOR_URL_SECRET_FORBIDDEN',
        statusCode: 400,
        retryable: false,
        details: {
          requestSent: false,
          code: 'CONNECTOR_URL_SECRET_FORBIDDEN',
          param: rawKey,
          url: redactedUrl,
        },
      });
    }
  }

  if (options?.forbidAnyQuery && (firstParam !== null || url.search.length > 0)) {
    const offendingParam = firstParam ?? '';
    throw new StepError({
      message: `Query parameters are forbidden in connector base URL ${redactedUrl}`,
      category: 'VALIDATION',
      code: 'CONNECTOR_URL_SECRET_FORBIDDEN',
      statusCode: 400,
      retryable: false,
      details: {
        requestSent: false,
        code: 'CONNECTOR_URL_SECRET_FORBIDDEN',
        param: offendingParam,
        url: redactedUrl,
      },
    });
  }
}

/**
 * Parses `AddressPolicyConfig` from environment variables using fail-closed defaults.
 */
export function parseAddressPolicyFromEnv(
  env: Record<string, string | undefined> = process.env
): ResolvedAddressPolicyConfig {
  const rawMode = env.RUNTIME_MODE?.trim();
  if (rawMode && rawMode !== 'live' && rawMode !== 'sandbox') {
    throw new Error('RUNTIME_MODE must be live or sandbox');
  }
  const mode: AddressPolicyMode = rawMode === 'live' ? 'live' : 'sandbox';

  const allowedPorts = new Set<number>();
  const rawPorts = env.EXTERNAL_CONNECTOR_ALLOWED_PORTS?.trim();
  if (rawPorts) {
    for (const part of rawPorts.split(',')) {
      const token = part.trim();
      if (!token) continue;
      if (!/^\d+$/.test(token)) {
        throw new Error(`Invalid port in EXTERNAL_CONNECTOR_ALLOWED_PORTS: '${token}'`);
      }
      const port = Number(token);
      if (!Number.isInteger(port) || port < 1 || port > MAX_TCP_PORT) {
        throw new Error(`Out-of-range TCP port in EXTERNAL_CONNECTOR_ALLOWED_PORTS: '${token}'`);
      }
      allowedPorts.add(port);
    }
  }

  const allowSandboxLoopback =
    mode === 'sandbox' && env.EXTERNAL_CONNECTOR_SANDBOX_ALLOW_LOOPBACK?.trim().toLowerCase() === 'true';

  return {
    mode,
    allowedPorts,
    allowSandboxLoopback,
  };
}

/**
 * Strips credentials, query parameters, and fragments before logging or throwing URLs.
 */
export function redactUrlForLog(url: URL | string): string {
  let parsed: URL;
  if (url instanceof URL) {
    parsed = url;
  } else if (typeof url === 'string') {
    try {
      parsed = new URL(url);
    } catch {
      return '[invalid-url]';
    }
  } else {
    return '[invalid-url]';
  }

  if (!parsed.origin || parsed.origin === 'null') {
    return '[redacted-url]';
  }

  return `${parsed.origin}${parsed.pathname}`;
}

export function unbracketIpv6(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

export function resolveAddressPolicy(policy?: AddressPolicyConfig): ResolvedAddressPolicyConfig {
  if (!policy) {
    return parseAddressPolicyFromEnv();
  }
  if (policy.mode !== 'live' && policy.mode !== 'sandbox') {
    throw new Error('AddressPolicyConfig.mode must be live or sandbox');
  }

  const allowedPorts = new Set<number>();
  if (policy.allowedPorts) {
    for (const port of policy.allowedPorts) {
      if (!Number.isInteger(port) || port < 1 || port > MAX_TCP_PORT) {
        throw new Error(`Invalid TCP port in AddressPolicyConfig.allowedPorts: ${String(port)}`);
      }
      allowedPorts.add(port);
    }
  }

  return {
    mode: policy.mode,
    allowedPorts,
    allowSandboxLoopback: policy.mode === 'sandbox' && policy.allowSandboxLoopback === true,
  };
}

function createEgressBlockedError(message: string, redactedUrl: string, reason?: string): StepError {
  return new StepError({
    message,
    category: 'VALIDATION',
    code: 'EGRESS_BLOCKED',
    retryable: false,
    details: {
      code: 'EGRESS_BLOCKED',
      requestSent: false,
      url: redactedUrl,
      ...(reason ? { reason } : {}),
    },
  });
}

function parseStrictIpv4(raw: string): number | null {
  if (!raw || /\s/.test(raw)) return null;
  const parts = raw.split('.');
  if (parts.length !== 4) return null;

  let value = 0;
  for (const part of parts) {
    if (!STRICT_DECIMAL_OCTET_RE.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function parseIpv6HexGroups(segment: string, allowEmbeddedIpv4: boolean): number[] | null {
  if (segment === '') return [];
  const rawTokens = segment.split(':');
  const groups: number[] = [];

  for (let i = 0; i < rawTokens.length; i++) {
    const token = rawTokens[i]!;
    if (token.includes('.')) {
      if (!allowEmbeddedIpv4 || i !== rawTokens.length - 1) return null;
      const ipv4 = parseStrictIpv4(token);
      if (ipv4 === null) return null;
      groups.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
      continue;
    }

    if (!HEX_GROUP_RE.test(token)) return null;
    groups.push(Number.parseInt(token, 16));
  }

  return groups;
}

function parseIpv6Bytes(raw: string): { bytes: Uint8Array; hasZoneId: boolean } | null {
  if (!raw || /\s/.test(raw)) return null;
  const unbracketed = unbracketIpv6(raw);
  if (unbracketed.includes('[') || unbracketed.includes(']')) return null;

  const zoneIdx = unbracketed.indexOf('%');
  let hasZoneId = false;
  let addr = unbracketed;
  if (zoneIdx !== -1) {
    const zone = unbracketed.slice(zoneIdx + 1);
    if (!zone) return null;
    hasZoneId = true;
    addr = unbracketed.slice(0, zoneIdx);
  }

  if (!addr.includes(':')) return null;

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  let hextets: number[];
  if (halves.length === 1) {
    const parsed = parseIpv6HexGroups(halves[0]!, true);
    if (!parsed || parsed.length !== 8) return null;
    hextets = parsed;
  } else {
    const left = parseIpv6HexGroups(halves[0]!, false);
    const right = parseIpv6HexGroups(halves[1]!, true);
    if (!left || !right) return null;
    const totalPresent = left.length + right.length;
    if (totalPresent >= 8) return null;
    const zeroFill = new Array<number>(8 - totalPresent).fill(0);
    hextets = [...left, ...zeroFill, ...right];
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const val = hextets[i]!;
    bytes[i * 2] = (val >>> 8) & 0xff;
    bytes[i * 2 + 1] = val & 0xff;
  }
  return { bytes, hasZoneId };
}

function ipv4InCidr(ip: number, b0: number, b1: number, b2: number, b3: number, prefixLen: number): boolean {
  const base = (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0);
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ip & mask) === (base & mask);
}

function isBlockedIpv4Num(ip: number, allowLoopback: boolean): boolean {
  if (ipv4InCidr(ip, 127, 0, 0, 0, 8)) {
    return !(allowLoopback && ip === 0x7f000001);
  }

  return (
    ipv4InCidr(ip, 0, 0, 0, 0, 8) ||
    ipv4InCidr(ip, 10, 0, 0, 0, 8) ||
    ipv4InCidr(ip, 100, 64, 0, 0, 10) ||
    ipv4InCidr(ip, 169, 254, 0, 0, 16) ||
    ipv4InCidr(ip, 172, 16, 0, 0, 12) ||
    ipv4InCidr(ip, 192, 0, 0, 0, 24) ||
    ipv4InCidr(ip, 192, 0, 2, 0, 24) ||
    ipv4InCidr(ip, 192, 168, 0, 0, 16) ||
    ipv4InCidr(ip, 198, 18, 0, 0, 15) ||
    ipv4InCidr(ip, 198, 51, 100, 0, 24) ||
    ipv4InCidr(ip, 203, 0, 113, 0, 24) ||
    ipv4InCidr(ip, 224, 0, 0, 0, 4) ||
    ipv4InCidr(ip, 240, 0, 0, 0, 4)
  );
}

function isAllZero(bytes: Uint8Array, start: number, endExclusive: number): boolean {
  for (let i = start; i < endExclusive; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function isBlockedIpv6Bytes(bytes: Uint8Array, allowLoopback: boolean): boolean {
  // ::/128 (unspecified)
  if (isAllZero(bytes, 0, 16)) return true;

  // ::1/128 (loopback)
  if (isAllZero(bytes, 0, 15) && bytes[15] === 1) {
    return !allowLoopback;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6 — always apply strict IPv4 blocklist without loopback exemption)
  if (isAllZero(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    const embeddedV4 = (((bytes[12]! << 24) | (bytes[13]! << 16) | (bytes[14]! << 8) | bytes[15]!) >>> 0);
    return isBlockedIpv4Num(embeddedV4, false);
  }

  // ::/96 (deprecated IPv4-compatible IPv6; ::/128 and ::1/128 handled above)
  if (isAllZero(bytes, 0, 12)) return true;

  // fc00::/7 (Unique Local Addresses)
  if ((bytes[0]! & 0xfe) === 0xfc) return true;

  // fe80::/10 (Link-Local)
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true;

  // fec0::/10 (Deprecated Site-Local)
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0xc0) return true;

  // ff00::/8 (Multicast)
  if (bytes[0] === 0xff) return true;

  // 100::/64 (Discard-Only Address Block)
  if (bytes[0] === 0x01 && bytes[1] === 0x00 && isAllZero(bytes, 2, 8)) return true;

  // 2001::/32 (Teredo)
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) return true;

  // 2001:db8::/32 (Documentation)
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true;

  // 2002::/16 (6to4)
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true;

  // 64:ff9b::/96 (NAT64 Well-Known Prefix)
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && isAllZero(bytes, 4, 12)) {
    return true;
  }

  // 64:ff9b:1::/48 (NAT64 Local-Use Prefix)
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes[4] === 0x00 &&
    bytes[5] === 0x01
  ) {
    return true;
  }

  return false;
}

/**
 * Returns true if the address is `127.0.0.1` or `::1`.
 */
export function isLoopbackIpAddress(ip: string): boolean {
  if (typeof ip !== 'string' || !ip || /\s/.test(ip) || ip.includes('%')) return false;
  const v4 = parseStrictIpv4(ip);
  if (v4 !== null) {
    return v4 === 0x7f000001;
  }
  const v6 = parseIpv6Bytes(ip);
  if (v6 !== null && !v6.hasZoneId) {
    return isAllZero(v6.bytes, 0, 15) && v6.bytes[15] === 1;
  }
  return false;
}

export function isIpLiteralHost(hostname: string): boolean {
  const unbracketed = unbracketIpv6(hostname);
  return (
    net.isIP(unbracketed) !== 0 ||
    parseStrictIpv4(unbracketed) !== null ||
    parseIpv6Bytes(unbracketed) !== null
  );
}

/**
 * Fail-closed check for whether an IP address is blocked under the given policy.
 * Non-canonical, unparseable, or zoned IP strings are treated as blocked.
 */
export function isBlockedIpAddress(ip: string, policy?: AddressPolicyConfig): boolean {
  const resolved = resolveAddressPolicy(policy);
  const allowLoopback = resolved.mode === 'sandbox' && resolved.allowSandboxLoopback;

  if (typeof ip !== 'string' || ip.length === 0 || /\s/.test(ip)) {
    return true;
  }

  const v4 = parseStrictIpv4(ip);
  if (v4 !== null) {
    return isBlockedIpv4Num(v4, allowLoopback);
  }

  const v6 = parseIpv6Bytes(ip);
  if (v6 !== null) {
    if (v6.hasZoneId) {
      return true;
    }
    return isBlockedIpv6Bytes(v6.bytes, allowLoopback);
  }

  return true;
}

function hasAuthorityAtSign(raw: string): boolean {
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd === -1) return false;
  const afterScheme = raw.slice(schemeEnd + 3);
  const authEnd = afterScheme.search(/[/?#]/);
  const authority = authEnd === -1 ? afterScheme : afterScheme.slice(0, authEnd);
  return authority.includes('@');
}

export function isLoopbackHostname(hostname: string): boolean {
  const clean = unbracketIpv6(hostname).toLowerCase().replace(/\.+$/, '');
  return clean === 'localhost' || clean.endsWith('.localhost') || isLoopbackIpAddress(clean);
}

/**
 * Validates an external connector URL against §5.3 scheme, credential, port, and IP rules.
 */
export function validateConnectorUrl(raw: string | URL, policy?: AddressPolicyConfig): URL {
  const resolved = resolveAddressPolicy(policy);
  let url: URL;

  if (raw instanceof URL) {
    try {
      url = new URL(raw.href);
    } catch {
      throw createEgressBlockedError('Invalid connector URL', '[invalid-url]', 'invalid_url');
    }
  } else if (typeof raw === 'string') {
    if (!raw.trim() || /[\u0000-\u001f\u007f]/.test(raw)) {
      throw createEgressBlockedError('Invalid connector URL', '[invalid-url]', 'invalid_url');
    }
    try {
      url = new URL(raw);
    } catch {
      throw createEgressBlockedError('Invalid connector URL', '[invalid-url]', 'invalid_url');
    }
    if (hasAuthorityAtSign(raw)) {
      throw createEgressBlockedError(
        `Credentials in URL are forbidden for ${redactUrlForLog(url)}`,
        redactUrlForLog(url),
        'userinfo_forbidden'
      );
    }
  } else {
    throw createEgressBlockedError('Invalid connector URL', '[invalid-url]', 'invalid_url');
  }

  const redactedUrl = redactUrlForLog(url);

  if (url.username !== '' || url.password !== '') {
    throw createEgressBlockedError(
      `Credentials in URL are forbidden for ${redactedUrl}`,
      redactedUrl,
      'userinfo_forbidden'
    );
  }

  const rawHost = unbracketIpv6(url.hostname).toLowerCase();
  const normalizedHost = rawHost.replace(/\.+$/, '');
  if (!normalizedHost) {
    throw createEgressBlockedError(`Missing hostname for ${redactedUrl}`, redactedUrl, 'empty_hostname');
  }

  const sandboxLoopbackEnabled = resolved.mode === 'sandbox' && resolved.allowSandboxLoopback;
  const loopbackTarget = isLoopbackHostname(rawHost);

  if (isIpLiteralHost(rawHost)) {
    if (isBlockedIpAddress(rawHost, resolved)) {
      throw createEgressBlockedError(
        `Blocked IP literal in URL for ${redactedUrl}`,
        redactedUrl,
        'blocked_ip'
      );
    }
  } else if (loopbackTarget && !sandboxLoopbackEnabled) {
    throw createEgressBlockedError(
      `Loopback hostname is blocked for ${redactedUrl}`,
      redactedUrl,
      'loopback_blocked'
    );
  }

  if (url.protocol === 'https:') {
    // Allowed below subject to port rules
  } else if (url.protocol === 'http:') {
    if (!(sandboxLoopbackEnabled && loopbackTarget)) {
      throw createEgressBlockedError(
        `Plaintext http protocol is blocked for ${redactedUrl}`,
        redactedUrl,
        'protocol_blocked'
      );
    }
  } else {
    throw createEgressBlockedError(
      `Unsupported protocol '${url.protocol}' for ${redactedUrl}`,
      redactedUrl,
      'protocol_blocked'
    );
  }

  const effectivePort = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > MAX_TCP_PORT) {
    throw createEgressBlockedError(`Invalid TCP port for ${redactedUrl}`, redactedUrl, 'invalid_port');
  }

  if (!(sandboxLoopbackEnabled && loopbackTarget)) {
    if (effectivePort !== 443 && !resolved.allowedPorts.has(effectivePort)) {
      throw createEgressBlockedError(
        `TCP port ${effectivePort} is not allowlisted for ${redactedUrl}`,
        redactedUrl,
        'port_blocked'
      );
    }
  }

  return url;
}
