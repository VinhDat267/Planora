import { PERSONAL_OPT_IN_SERVICES, SERVICE_REGISTRY } from './registry/index.js';
import { isPlainObject, isUnsafeObjectKey } from './schema-value.js';
import type { JSONSchema, ToolDefinition } from './types.js';

export type McpProtocolVersion = '2025-06-18' | '2025-03-26';
export const SUPPORTED_MCP_PROTOCOL_VERSIONS: readonly McpProtocolVersion[] = [
  '2025-06-18',
  '2025-03-26',
];

export type ExternalStaticAuthType = 'none' | 'api_key' | 'bearer' | 'basic';
export const EXTERNAL_STATIC_AUTH_TYPES: readonly ExternalStaticAuthType[] = [
  'none',
  'api_key',
  'bearer',
  'basic',
];

export const EXTERNAL_OAUTH_ENABLED_IN_PHASE_3 = false as const;

export const MAX_EXTERNAL_PROJECTION_BYTES = 16 * 1024;
export const EXTERNAL_SLUG_REGEX = /^[a-z][a-z0-9_-]{1,31}$/;
export const EXTERNAL_TOOL_KEY_REGEX = /^[a-z][a-z0-9_]{1,63}$/;

export interface McpToolOutputEnvelope {
  contentText: string;
  structuredContent?: Record<string, unknown>;
  isError: false;
}

export interface OpenApiToolOutputEnvelope {
  statusCode: number;
  deliveryState: 'completed' | 'accepted_async';
  location?: string;
  retryAfter?: string;
  data: unknown;
}

export interface AcceptedAsyncReceiptDetails {
  code: 'ACCEPTED_ASYNC';
  deliveryState: 'accepted_async';
  requestSent: true;
  statusCode: 202;
  location?: string;
  retryAfter?: string;
}

export interface DiscoveredTool {
  toolKey: string;
  title: string;
  description: string;
  definition: ToolDefinition; // name = `ext.${slug}.${toolKey}`, service = `ext.${slug}`
  transportSpec: Record<string, unknown>;
  serverHints: Record<string, unknown>;
}

export interface ExternalConnectorRoutingEntry {
  connectorId: string;
  slug: string;
  displayName: string;
  keywords: string[];
}

export interface CreateDiscoveredToolInput {
  slug: string;
  toolKey: string;
  title: string;
  description: string;
  inputSchema: JSONSchema;
  outputSchema: JSONSchema;
  transportSpec: Record<string, unknown>;
  serverHints?: Record<string, unknown>;
  /**
   * Trusted protocol-level default (for example OpenAPI GET/HEAD -> 'read').
   * Never derived from `serverHints.readOnlyHint`.
   */
  sideEffect?: 'read' | 'write';
  riskLevel?: 'low' | 'medium' | 'high';
  extraReservedSlugs?: Iterable<string>;
}

export interface Utf8TruncationResult {
  text: string;
  truncated: boolean;
  byteLength: number;
}

export interface ExternalProjectionResult {
  value: unknown;
  truncated: boolean;
  byteLength: number;
}

const UTF8_ENCODER = new TextEncoder();
const STATIC_AUTH_TYPE_SET = new Set<string>(EXTERNAL_STATIC_AUTH_TYPES);
const MCP_PROTOCOL_VERSION_SET = new Set<string>(SUPPORTED_MCP_PROTOCOL_VERSIONS);
const OPENAPI_READ_METHODS = new Set(['GET', 'HEAD']);
const OPENAPI_MEDIUM_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH']);

export function isMcpProtocolVersion(value: unknown): value is McpProtocolVersion {
  return typeof value === 'string' && MCP_PROTOCOL_VERSION_SET.has(value);
}

export function isExternalStaticAuthType(value: unknown): value is ExternalStaticAuthType {
  return typeof value === 'string' && STATIC_AUTH_TYPE_SET.has(value);
}

/**
 * Dynamically computes reserved connector slugs from `SERVICE_REGISTRY`,
 * `PERSONAL_OPT_IN_SERVICES`, plus `'ext'` and `'external'`.
 */
export function getReservedExternalSlugs(
  extraReservedIds?: Iterable<string>,
): ReadonlySet<string> {
  const reserved = new Set<string>(['ext', 'external']);
  for (const service of SERVICE_REGISTRY) {
    reserved.add(service.id.toLowerCase());
  }
  for (const service of PERSONAL_OPT_IN_SERVICES) {
    reserved.add(service.id.toLowerCase());
  }
  if (extraReservedIds) {
    for (const id of extraReservedIds) {
      if (typeof id === 'string' && id.trim().length > 0) {
        reserved.add(id.trim().toLowerCase());
      }
    }
  }
  return reserved;
}

export function isValidExternalSlug(
  slug: string,
  extraReservedIds?: Iterable<string>,
): boolean {
  if (typeof slug !== 'string' || !EXTERNAL_SLUG_REGEX.test(slug)) {
    return false;
  }
  return !getReservedExternalSlugs(extraReservedIds).has(slug.toLowerCase());
}

export function validateExternalSlug(
  slug: string,
  extraReservedIds?: Iterable<string>,
): string {
  if (typeof slug !== 'string' || !EXTERNAL_SLUG_REGEX.test(slug)) {
    throw new Error(
      `Invalid external connector slug '${String(slug)}': must match ${EXTERNAL_SLUG_REGEX.source}`,
    );
  }
  if (getReservedExternalSlugs(extraReservedIds).has(slug.toLowerCase())) {
    throw new Error(`External connector slug '${slug}' is reserved`);
  }
  return slug;
}

export function isValidExternalToolKey(toolKey: string): boolean {
  return typeof toolKey === 'string' && EXTERNAL_TOOL_KEY_REGEX.test(toolKey);
}

export function validateExternalToolKey(toolKey: string): string {
  if (!isValidExternalToolKey(toolKey)) {
    throw new Error(
      `Invalid external tool key '${String(toolKey)}': must match ${EXTERNAL_TOOL_KEY_REGEX.source}`,
    );
  }
  return toolKey;
}

export function buildExternalServiceName(
  slug: string,
  extraReservedIds?: Iterable<string>,
): string {
  const validSlug = validateExternalSlug(slug, extraReservedIds);
  return `ext.${validSlug}`;
}

export function buildExternalToolName(
  slug: string,
  toolKey: string,
  extraReservedIds?: Iterable<string>,
): string {
  const serviceName = buildExternalServiceName(slug, extraReservedIds);
  const validKey = validateExternalToolKey(toolKey);
  return `${serviceName}.${validKey}`;
}

/**
 * Computes fail-closed default `sideEffect` and `riskLevel` for discovered external tools.
 * Remote MCP tools ALWAYS default to `write` / `high` regardless of server annotations.
 */
export function classifyExternalToolDefaults(
  driverType: 'mcp_http' | 'openapi_rest',
  httpMethod?: string,
): { sideEffect: 'read' | 'write'; riskLevel: 'low' | 'medium' | 'high' } {
  if (driverType === 'mcp_http') {
    return { sideEffect: 'write', riskLevel: 'high' };
  }
  const normalized = typeof httpMethod === 'string' ? httpMethod.trim().toUpperCase() : '';
  if (OPENAPI_READ_METHODS.has(normalized)) {
    return { sideEffect: 'read', riskLevel: 'low' };
  }
  if (OPENAPI_MEDIUM_WRITE_METHODS.has(normalized)) {
    return { sideEffect: 'write', riskLevel: 'medium' };
  }
  return { sideEffect: 'write', riskLevel: 'high' };
}

/**
 * Constructs a `DiscoveredTool` with canonical `ext.<slug>.<toolKey>` naming.
 * Never promotes `definition.sideEffect` to `'read'` from `serverHints.readOnlyHint`.
 */
export function createDiscoveredTool(input: CreateDiscoveredToolInput): DiscoveredTool {
  const service = buildExternalServiceName(input.slug, input.extraReservedSlugs);
  const toolKey = validateExternalToolKey(input.toolKey);
  const name = `${service}.${toolKey}`;
  const sideEffect = input.sideEffect === 'read' ? 'read' : 'write';
  const riskLevel =
    input.riskLevel === 'low' || input.riskLevel === 'medium' || input.riskLevel === 'high'
      ? input.riskLevel
      : 'high';
  const description = typeof input.description === 'string' ? input.description : '';
  const title =
    typeof input.title === 'string' && input.title.trim().length > 0 ? input.title.trim() : toolKey;

  const definition: ToolDefinition = {
    name,
    service,
    description,
    sideEffect,
    riskLevel,
    inputSchema: input.inputSchema,
    outputSchema: input.outputSchema,
  };

  return {
    toolKey,
    title,
    description,
    definition,
    transportSpec: isPlainObject(input.transportSpec) ? { ...input.transportSpec } : {},
    serverHints: isPlainObject(input.serverHints) ? { ...input.serverHints } : {},
  };
}

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function utf8CodePointByteLength(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/**
 * Truncates `text` to at most `maxBytes` UTF-8 bytes without ever splitting
 * a multi-byte UTF-8 sequence or UTF-16 surrogate pair.
 */
export function truncateUtf8Text(
  text: string,
  maxBytes: number = MAX_EXTERNAL_PROJECTION_BYTES,
  options?: { suffix?: string },
): Utf8TruncationResult {
  const totalBytes = utf8ByteLength(text);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { text: '', truncated: text.length > 0, byteLength: 0 };
  }
  if (totalBytes <= maxBytes) {
    return { text, truncated: false, byteLength: totalBytes };
  }

  const requestedSuffix = options?.suffix ?? '';
  const suffixBytes = requestedSuffix ? utf8ByteLength(requestedSuffix) : 0;
  const effectiveSuffix = suffixBytes <= maxBytes ? requestedSuffix : '';
  const budget = maxBytes - (effectiveSuffix ? suffixBytes : 0);

  let usedBytes = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.codePointAt(end)!;
    const unitLength = code > 0xffff ? 2 : 1;
    const charBytes = utf8CodePointByteLength(code);
    if (usedBytes + charBytes > budget) {
      break;
    }
    usedBytes += charBytes;
    end += unitLength;
  }

  const truncatedText = text.slice(0, end) + effectiveSuffix;
  return {
    text: truncatedText,
    truncated: true,
    byteLength: utf8ByteLength(truncatedText),
  };
}

function jsonByteLength(value: unknown): number {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 0 : utf8ByteLength(serialized);
}

function isInsideSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

function truncateStringForJsonLimit(text: string, maxBytes: number): string {
  if (maxBytes < 2) return '';
  // Binary search on code-unit boundaries, never landing inside a surrogate pair.
  let low = 0;
  let high = text.length;
  while (low < high) {
    let mid = Math.ceil((low + high) / 2);
    if (isInsideSurrogatePair(text, mid)) {
      if (mid - 1 > low) {
        mid--;
      } else if (mid + 1 <= high) {
        mid++;
      } else {
        break;
      }
    }
    const candidate = text.slice(0, mid);
    if (jsonByteLength(candidate) <= maxBytes) {
      low = mid;
    } else {
      high = isInsideSurrogatePair(text, mid - 1) ? mid - 2 : mid - 1;
    }
  }
  const safeEnd = isInsideSurrogatePair(text, low) ? low - 1 : low;
  return text.slice(0, Math.max(0, safeEnd));
}

function buildBoundedPreviewObject(serialized: string, maxBytes: number): unknown {
  const overhead = jsonByteLength({ truncated: true, preview: '' });
  if (maxBytes >= overhead) {
    return {
      truncated: true,
      preview: truncateStringForJsonLimit(serialized, maxBytes - overhead + 2),
    };
  }
  const strPreview = truncateStringForJsonLimit(serialized, maxBytes);
  return jsonByteLength(strPreview) <= maxBytes ? strPreview : null;
}

function defineOwnSafeProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function cloneWithSafeProperty(
  base: Record<string, unknown>,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const existingKey of Object.keys(base)) {
    if (!isUnsafeObjectKey(existingKey)) {
      defineOwnSafeProperty(next, existingKey, base[existingKey]);
    }
  }
  if (!isUnsafeObjectKey(key)) {
    defineOwnSafeProperty(next, key, value);
  }
  return next;
}

function sanitizeProjectionValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeProjectionValue(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (isUnsafeObjectKey(key)) {
      continue;
    }
    defineOwnSafeProperty(clean, key, sanitizeProjectionValue(value[key]));
  }
  return clean;
}

/**
 * Bounds an arbitrary JSON-compatible value so its UTF-8 serialized representation
 * does not exceed `maxBytes` (default 16 KB) and never splits surrogate pairs.
 */
export function truncateExternalProjection(
  value: unknown,
  maxBytes: number = MAX_EXTERNAL_PROJECTION_BYTES,
): ExternalProjectionResult {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { value: null, truncated: true, byteLength: 0 };
  }
  const normalized = sanitizeProjectionValue(value === undefined ? null : value);
  const serialized = JSON.stringify(normalized);
  if (serialized === undefined) {
    return { value: null, truncated: true, byteLength: jsonByteLength(null) };
  }
  const currentBytes = utf8ByteLength(serialized);
  if (currentBytes <= maxBytes) {
    return { value: normalized, truncated: false, byteLength: currentBytes };
  }

  if (typeof normalized === 'string') {
    const bounded = truncateStringForJsonLimit(normalized, maxBytes);
    return { value: bounded, truncated: true, byteLength: jsonByteLength(bounded) };
  }

  if (Array.isArray(normalized)) {
    const kept: unknown[] = [];
    for (const item of normalized) {
      const next = [...kept, item];
      if (jsonByteLength(next) > maxBytes) {
        break;
      }
      kept.push(item);
    }
    if (kept.length > 0) {
      return { value: kept, truncated: true, byteLength: jsonByteLength(kept) };
    }
    const preview = buildBoundedPreviewObject(serialized, maxBytes);
    return { value: preview, truncated: true, byteLength: jsonByteLength(preview) };
  }

  if (isPlainObject(normalized)) {
    const kept: Record<string, unknown> = {};
    for (const [key, entryVal] of Object.entries(normalized)) {
      if (isUnsafeObjectKey(key)) {
        continue;
      }
      const candidate = cloneWithSafeProperty(kept, key, entryVal);
      if (jsonByteLength(candidate) <= maxBytes) {
        defineOwnSafeProperty(kept, key, entryVal);
        continue;
      }
      if (Array.isArray(entryVal) || isPlainObject(entryVal) || typeof entryVal === 'string') {
        const probe = cloneWithSafeProperty(kept, key, null);
        const keyOverhead = jsonByteLength(probe) - 4;
        const remaining = maxBytes - keyOverhead;
        if (remaining > 16) {
          const nested = truncateExternalProjection(entryVal, remaining);
          const withNested = cloneWithSafeProperty(kept, key, nested.value);
          if (jsonByteLength(withNested) <= maxBytes) {
            defineOwnSafeProperty(kept, key, nested.value);
          }
        }
      }
      break;
    }
    if (Object.keys(kept).length > 0) {
      return { value: kept, truncated: true, byteLength: jsonByteLength(kept) };
    }
    const preview = buildBoundedPreviewObject(serialized, maxBytes);
    return { value: preview, truncated: true, byteLength: jsonByteLength(preview) };
  }

  const preview = buildBoundedPreviewObject(serialized, maxBytes);
  return { value: preview, truncated: true, byteLength: jsonByteLength(preview) };
}
