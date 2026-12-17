import crypto from 'node:crypto';
import {
  EXTERNAL_TOOL_KEY_REGEX,
  MAX_EXTERNAL_PROJECTION_BYTES,
  classifyExternalToolDefaults,
  createDiscoveredTool,
  isMcpProtocolVersion,
  isPlainObject,
  isUnsafeObjectKey,
  isValidExternalToolKey,
  truncateExternalProjection,
  truncateUtf8Text,
  utf8ByteLength,
  validateExternalSlug,
  validateSchemaValue,
  type DiscoveredTool,
  type JSONSchema,
  type McpProtocolVersion,
  type McpToolOutputEnvelope,
} from '@wap/tool-schemas';
import { StepError, type ErrorCategory } from '../base-adapter.js';
import {
  assertNoSecretQueryParams,
  redactUrlForLog,
  validateConnectorUrl,
} from '../http/address-policy.js';
import {
  BaseExternalDriver,
  sanitizeParsedJson,
  type ExternalDiscoverResult,
  type ExternalDriver,
  type ExternalDriverOptions,
} from './driver.js';
import {
  MCP_DELETE_TIMEOUT_MS,
  McpSessionManager,
  negotiateMcpProtocolVersion,
  normalizeMcpEndpointUrl,
  type McpSessionEntry,
  type McpSessionScope,
} from './mcp-session.js';

export const MCP_REQUESTED_PROTOCOL_VERSION: McpProtocolVersion = '2025-06-18';
export const MCP_MAX_DISCOVERY_PAGES = 5;
export const MCP_MAX_DISCOVERED_TOOLS = 60;

const MAX_MCP_SCHEMA_DEPTH = 20;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F]/g;
const INVALID_HEADER_VALUE_RE = /[^\t\x20-\xFF]/;

const ALLOWED_SCHEMA_TYPES = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);

const SUPPORTED_SCHEMA_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'minProperties',
  'maxProperties',
  'items',
  'minItems',
  'maxItems',
  'const',
  'enum',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'anyOf',
  'not',
  '$schema',
  'title',
  'description',
  'default',
  'examples',
  'format',
  'readOnly',
  'writeOnly',
  'deprecated',
]);

export interface McpClientInfo {
  name: string;
  version: string;
}

export interface McpStreamableHttpDriverOptions extends ExternalDriverOptions {
  slug: string;
  endpointUrl: URL | string;
  connectorId?: string;
  workspaceKey?: string;
  actorUserId?: string;
  credentialId?: string;
  identityVersion?: number;
  authConfigHash?: string;
  authConfigVersion?: number;
  sessionScope?: Partial<McpSessionScope>;
  sessionManager?: McpSessionManager;
  clientInfo?: McpClientInfo;
  rateLimitKey?: string;
  extraReservedSlugs?: Iterable<string>;
}

type JsonRpcPostResult =
  | {
      kind: 'rpc_message';
      status: number;
      message: Record<string, unknown>;
      responseSessionId: string | null;
    }
  | {
      kind: 'http_404';
      status: 404;
      responseSessionId: string | null;
    }
  | {
      kind: 'http_error';
      status: number;
      responseSessionId: string | null;
    }
  | {
      kind: 'id_mismatch';
      status: number;
      receivedId: unknown;
      expectedId: string | number;
      responseSessionId: string | null;
    }
  | {
      kind: 'missing_rpc_response' | 'unexpected_202' | 'unsupported_content_type' | 'invalid_json';
      status: number;
      detail?: string;
      responseSessionId: string | null;
    };

function sanitizeMcpErrorText(raw: unknown, maxBytes: number = 300): string {
  const str = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
  const scrubbed = str
    .replace(/https?:\/\/[^\s"'<>]+\?[^\s"'<>]*/gi, (matched) => redactUrlForLog(matched))
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(
      /\b(api[_-]?key|token|access_token|refresh_token|secret|password|passwd|pwd|authorization)\s*[:=]\s*[^\s,;]+/gi,
      '$1=[REDACTED]',
    )
    .replace(CONTROL_CHAR_GLOBAL_RE, ' ')
    .trim();
  return truncateUtf8Text(scrubbed, maxBytes, { suffix: '...' }).text;
}

function createSchemaValidationError(message: string, path: string): StepError {
  return new StepError({
    message,
    category: 'VALIDATION',
    code: 'UNSUPPORTED_MCP_SCHEMA',
    retryable: false,
    details: {
      code: 'UNSUPPORTED_MCP_SCHEMA',
      requestSent: false,
      path,
    },
  });
}

function validateSupportedMcpSchema(
  schema: unknown,
  path: string,
  options?: { requireObjectRoot?: boolean; depth?: number },
): JSONSchema {
  const depth = options?.depth ?? 0;
  if (depth > MAX_MCP_SCHEMA_DEPTH) {
    throw createSchemaValidationError(
      `MCP schema at ${path} exceeds maximum depth of ${MAX_MCP_SCHEMA_DEPTH}`,
      path,
    );
  }
  if (!isPlainObject(schema)) {
    throw createSchemaValidationError(`MCP schema at ${path} must be a plain object`, path);
  }

  for (const key of Object.getOwnPropertyNames(schema)) {
    if (isUnsafeObjectKey(key)) {
      throw createSchemaValidationError(`MCP schema at ${path} contains unsafe key '${key}'`, path);
    }
    if (!SUPPORTED_SCHEMA_KEYWORDS.has(key)) {
      throw createSchemaValidationError(
        `MCP schema at ${path} uses unsupported JSON Schema keyword '${key}'`,
        path,
      );
    }
  }

  if (options?.requireObjectRoot && schema.type !== 'object') {
    throw createSchemaValidationError(`MCP schema at ${path} must have root type 'object'`, path);
  }

  if (schema.type !== undefined) {
    if (typeof schema.type === 'string') {
      if (!ALLOWED_SCHEMA_TYPES.has(schema.type)) {
        throw createSchemaValidationError(
          `MCP schema at ${path} has unsupported type '${schema.type}'`,
          path,
        );
      }
    } else if (Array.isArray(schema.type) && schema.type.length > 0) {
      for (const entry of schema.type) {
        if (typeof entry !== 'string' || !ALLOWED_SCHEMA_TYPES.has(entry)) {
          throw createSchemaValidationError(
            `MCP schema at ${path} has unsupported type entry '${String(entry)}'`,
            path,
          );
        }
      }
    } else {
      throw createSchemaValidationError(`MCP schema at ${path} has invalid type definition`, path);
    }
  }

  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) {
      throw createSchemaValidationError(`MCP schema at ${path}.required must be an array`, path);
    }
    for (const reqKey of schema.required) {
      if (typeof reqKey !== 'string' || reqKey.length === 0 || isUnsafeObjectKey(reqKey)) {
        throw createSchemaValidationError(
          `MCP schema at ${path}.required contains invalid property name`,
          path,
        );
      }
    }
  }

  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) {
      throw createSchemaValidationError(`MCP schema at ${path}.properties must be a plain object`, path);
    }
    for (const propKey of Object.getOwnPropertyNames(schema.properties)) {
      if (isUnsafeObjectKey(propKey)) {
        throw createSchemaValidationError(
          `MCP schema at ${path}.properties contains unsafe key '${propKey}'`,
          path,
        );
      }
      validateSupportedMcpSchema(schema.properties[propKey], `${path}.properties.${propKey}`, {
        depth: depth + 1,
      });
    }
  }

  if (schema.additionalProperties !== undefined) {
    if (typeof schema.additionalProperties !== 'boolean') {
      validateSupportedMcpSchema(schema.additionalProperties, `${path}.additionalProperties`, {
        depth: depth + 1,
      });
    }
  }

  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      throw createSchemaValidationError(
        `MCP schema at ${path}.items tuple array is unsupported`,
        path,
      );
    }
    validateSupportedMcpSchema(schema.items, `${path}.items`, { depth: depth + 1 });
  }

  if (schema.anyOf !== undefined) {
    if (!Array.isArray(schema.anyOf) || schema.anyOf.length === 0) {
      throw createSchemaValidationError(
        `MCP schema at ${path}.anyOf must be a non-empty array`,
        path,
      );
    }
    for (let i = 0; i < schema.anyOf.length; i++) {
      validateSupportedMcpSchema(schema.anyOf[i], `${path}.anyOf[${i}]`, { depth: depth + 1 });
    }
  }

  if (schema.not !== undefined) {
    validateSupportedMcpSchema(schema.not, `${path}.not`, { depth: depth + 1 });
  }

  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    throw createSchemaValidationError(`MCP schema at ${path}.enum must be a non-empty array`, path);
  }

  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string') {
      throw createSchemaValidationError(`MCP schema at ${path}.pattern must be a string`, path);
    }
    try {
      new RegExp(schema.pattern, 'u');
    } catch {
      try {
        new RegExp(schema.pattern);
      } catch {
        throw createSchemaValidationError(`MCP schema at ${path}.pattern is not a valid RegExp`, path);
      }
    }
  }

  for (const numKey of [
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
    'minimum',
    'maximum',
  ] as const) {
    const val = schema[numKey];
    if (val !== undefined && (typeof val !== 'number' || !Number.isFinite(val))) {
      throw createSchemaValidationError(
        `MCP schema at ${path}.${numKey} must be a finite number`,
        path,
      );
    }
  }

  return structuredClone(schema) as JSONSchema;
}

function buildMcpToolKey(rawName: string, usedToolKeys: Set<string>): string {
  if (isValidExternalToolKey(rawName) && !isUnsafeObjectKey(rawName) && !usedToolKeys.has(rawName)) {
    usedToolKeys.add(rawName);
    return rawName;
  }

  const normalized = rawName
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');

  const base = normalized.slice(0, 64);
  if (!base || !/^[a-z]/.test(base) || isUnsafeObjectKey(base)) {
    throw new StepError({
      message: `Invalid MCP tool name '${sanitizeMcpErrorText(rawName, 64)}' cannot map to external toolKey`,
      category: 'VALIDATION',
      code: 'INVALID_MCP_TOOL_DEFINITION',
      retryable: false,
      details: { code: 'INVALID_MCP_TOOL_DEFINITION', requestSent: false },
    });
  }

  if (EXTERNAL_TOOL_KEY_REGEX.test(base) && !usedToolKeys.has(base)) {
    usedToolKeys.add(base);
    return base;
  }

  for (let suffixNum = 2; suffixNum < 1000; suffixNum++) {
    const suffix = `_${suffixNum}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (EXTERNAL_TOOL_KEY_REGEX.test(candidate) && !usedToolKeys.has(candidate)) {
      usedToolKeys.add(candidate);
      return candidate;
    }
  }

  throw new StepError({
    message: `Duplicate MCP tool key collision for '${sanitizeMcpErrorText(rawName, 64)}'`,
    category: 'VALIDATION',
    code: 'INVALID_MCP_TOOL_DEFINITION',
    retryable: false,
    details: { code: 'INVALID_MCP_TOOL_DEFINITION', requestSent: false },
  });
}

function sanitizeServerHints(rawAnnotations: unknown): Record<string, unknown> {
  if (!isPlainObject(rawAnnotations)) {
    return {};
  }
  const hints: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(rawAnnotations)) {
    if (isUnsafeObjectKey(key)) continue;
    const val = rawAnnotations[key];
    if (val === null || typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) {
      hints[key] = val;
    } else if (typeof val === 'string') {
      hints[key] = truncateUtf8Text(val, 256).text;
    }
  }
  return hints;
}

function buildMcpOutputSchema(
  protocolVersion: McpProtocolVersion,
  rawOutputSchema: unknown,
  toolName: string,
): { outputSchema: JSONSchema; hasStructuredOutputSchema: boolean } {
  if (protocolVersion === '2025-03-26') {
    return {
      outputSchema: {
        type: 'object',
        properties: {
          contentText: { type: 'string' },
          isError: { const: false },
        },
        required: ['contentText', 'isError'],
        additionalProperties: false,
      },
      hasStructuredOutputSchema: false,
    };
  }

  if (rawOutputSchema !== undefined && rawOutputSchema !== null) {
    const validatedStructured = validateSupportedMcpSchema(
      rawOutputSchema,
      `${toolName}.outputSchema`,
      { requireObjectRoot: true },
    );
    return {
      outputSchema: {
        type: 'object',
        properties: {
          contentText: { type: 'string' },
          structuredContent: validatedStructured,
          isError: { const: false },
        },
        required: ['contentText', 'structuredContent', 'isError'],
        additionalProperties: false,
      },
      hasStructuredOutputSchema: true,
    };
  }

  return {
    outputSchema: {
      type: 'object',
      properties: {
        contentText: { type: 'string' },
        structuredContent: { type: 'object' },
        isError: { const: false },
      },
      required: ['contentText', 'isError'],
      additionalProperties: false,
    },
    hasStructuredOutputSchema: false,
  };
}

function sanitizeOptionalSessionId(raw: string | null, redactedUrl: string): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (CONTROL_CHAR_RE.test(trimmed) || INVALID_HEADER_VALUE_RE.test(trimmed)) {
    throw new StepError({
      message: `Invalid Mcp-Session-Id header returned by ${redactedUrl}`,
      category: 'VALIDATION',
      code: 'MCP_INVALID_RESPONSE',
      retryable: false,
      details: { code: 'MCP_INVALID_RESPONSE', requestSent: false, url: redactedUrl },
    });
  }
  return trimmed;
}

class SseEventParser {
  private readonly decoder = new TextDecoder('utf-8');
  private buffer = '';
  private eventType = '';
  private dataLines: string[] = [];

  push(chunk: Uint8Array): Array<{ event: string; data: string }> {
    const text = this.decoder.decode(chunk, { stream: true });
    return this.consumeText(text);
  }

  finish(): Array<{ event: string; data: string }> {
    const tail = this.decoder.decode();
    return this.consumeText(tail, true);
  }

  private consumeText(text: string, flush = false): Array<{ event: string; data: string }> {
    if (!text && (!flush || !this.buffer)) return [];
    if (text) {
      if (this.buffer.endsWith('\r') && text.startsWith('\n')) {
        this.buffer = `${this.buffer.slice(0, -1)}\n${text.slice(1)}`;
      } else {
        this.buffer += text;
      }
    }

    const events: Array<{ event: string; data: string }> = [];
    let start = 0;

    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer.charCodeAt(i);
      if (ch === 10 || ch === 13) {
        if (ch === 13 && i === this.buffer.length - 1 && !flush) {
          break;
        }
        const line = this.buffer.slice(start, i);
        if (ch === 13 && i + 1 < this.buffer.length && this.buffer.charCodeAt(i + 1) === 10) {
          i++;
        }
        start = i + 1;
        const dispatched = this.processLine(line);
        if (dispatched) {
          events.push(dispatched);
        }
      }
    }

    this.buffer = this.buffer.slice(start);
    return events;
  }

  private processLine(line: string): { event: string; data: string } | null {
    if (line === '') {
      if (this.dataLines.length === 0) {
        this.eventType = '';
        return null;
      }
      const dispatched = {
        event: this.eventType || 'message',
        data: this.dataLines.join('\n'),
      };
      this.eventType = '';
      this.dataLines = [];
      return dispatched;
    }
    if (line.startsWith(':')) {
      return null;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'data') {
      this.dataLines.push(value);
    } else if (field === 'event') {
      this.eventType = value;
    }
    return null;
  }
}

function mapReadHttpStatusCategory(status: number): ErrorCategory {
  if (status === 401 || status === 403) return 'AUTH_ERROR';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 500) return 'SERVER_ERROR';
  return 'VALIDATION';
}

function extractContentText(rawContent: unknown): string | null {
  if (!Array.isArray(rawContent)) {
    return null;
  }
  const parts: string[] = [];
  for (const block of rawContent) {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function boundMcpOutputEnvelope(
  contentText: string,
  structuredContent: Record<string, unknown> | undefined,
  outputSchema?: JSONSchema,
): McpToolOutputEnvelope {
  const baseEnvelope: McpToolOutputEnvelope =
    structuredContent !== undefined
      ? { contentText, structuredContent, isError: false }
      : { contentText, isError: false };

  const currentBytes = utf8ByteLength(JSON.stringify(baseEnvelope));
  if (currentBytes <= MAX_EXTERNAL_PROJECTION_BYTES) {
    return baseEnvelope;
  }

  if (structuredContent === undefined) {
    const overhead = utf8ByteLength(JSON.stringify({ contentText: '', isError: false }));
    const boundedText = truncateExternalProjection(
      contentText,
      Math.max(2, MAX_EXTERNAL_PROJECTION_BYTES - overhead),
    );
    return {
      contentText: typeof boundedText.value === 'string' ? boundedText.value : '',
      isError: false,
    };
  }

  // First try keeping structuredContent intact while trimming contentText
  const withEmptyTextBytes = utf8ByteLength(
    JSON.stringify({ contentText: '', structuredContent, isError: false }),
  );
  if (withEmptyTextBytes <= MAX_EXTERNAL_PROJECTION_BYTES) {
    const textBudget = MAX_EXTERNAL_PROJECTION_BYTES - withEmptyTextBytes + 2;
    const boundedText = truncateExternalProjection(contentText, textBudget);
    const candidate: McpToolOutputEnvelope = {
      contentText: typeof boundedText.value === 'string' ? boundedText.value : '',
      structuredContent,
      isError: false,
    };
    if (utf8ByteLength(JSON.stringify(candidate)) <= MAX_EXTERNAL_PROJECTION_BYTES) {
      return candidate;
    }
  }

  // Otherwise bound both contentText (<= 2048 B) and structuredContent (lion's share of 16 KB)
  const shellBytes = utf8ByteLength(
    JSON.stringify({ contentText: '', structuredContent: {}, isError: false }),
  );
  const textBudget = Math.min(2048, Math.floor((MAX_EXTERNAL_PROJECTION_BYTES - shellBytes) / 4));
  const boundedTextRes = truncateExternalProjection(contentText, Math.max(2, textBudget));
  const boundedText = typeof boundedTextRes.value === 'string' ? boundedTextRes.value : '';

  let fallbackEnvelope: McpToolOutputEnvelope | null = null;
  for (const candidateText of boundedText ? [boundedText, ''] : ['']) {
    const shellWithoutStructuredBytes =
      utf8ByteLength(
        JSON.stringify({ contentText: candidateText, structuredContent: null, isError: false }),
      ) - 4;
    const remainingForStructured = MAX_EXTERNAL_PROJECTION_BYTES - shellWithoutStructuredBytes;
    if (remainingForStructured < 2) {
      continue;
    }
    const projectedStructured = truncateExternalProjection(
      structuredContent,
      remainingForStructured,
    );
    if (!isPlainObject(projectedStructured.value)) {
      continue;
    }
    const finalEnvelope: McpToolOutputEnvelope = {
      contentText: candidateText,
      structuredContent: projectedStructured.value,
      isError: false,
    };
    if (utf8ByteLength(JSON.stringify(finalEnvelope)) > MAX_EXTERNAL_PROJECTION_BYTES) {
      continue;
    }
    if (!fallbackEnvelope) {
      fallbackEnvelope = finalEnvelope;
    }
    if (
      !outputSchema ||
      validateSchemaValue(finalEnvelope, outputSchema, 'output', 'resolved') === null
    ) {
      return finalEnvelope;
    }
  }

  if (fallbackEnvelope) {
    return fallbackEnvelope;
  }

  return {
    contentText: '',
    structuredContent: {},
    isError: false,
  };
}

function requireSharedScopeField(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StepError({
      message: `Shared McpSessionManager requires a non-empty '${fieldName}' in sessionScope`,
      category: 'VALIDATION',
      code: 'INVALID_MCP_SESSION_SCOPE',
      statusCode: 400,
      retryable: false,
      details: {
        code: 'INVALID_MCP_SESSION_SCOPE',
        requestSent: false,
      },
    });
  }
  return value.trim();
}

function privateScopeFieldOrFallback(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  return fallback;
}

/**
 * Remote MCP Streamable HTTP driver (`2025-06-18` / `2025-03-26`, JSON + bidirectional SSE)
 * enforcing §5.5 and R2-07 invariants.
 */
export class McpStreamableHttpDriver extends BaseExternalDriver implements ExternalDriver {
  private readonly slug: string;
  private readonly endpointUrl: URL;
  private readonly redactedEndpointUrl: string;
  private readonly sessionScope: McpSessionScope;
  private readonly sessionManager: McpSessionManager;
  private readonly clientInfo: McpClientInfo;
  private readonly rateLimitKey?: string;
  private readonly extraReservedSlugs?: Iterable<string>;

  constructor(options: McpStreamableHttpDriverOptions) {
    super(options);
    this.slug = validateExternalSlug(options.slug, options.extraReservedSlugs);
    this.extraReservedSlugs = options.extraReservedSlugs;

    const validatedUrl = validateConnectorUrl(options.endpointUrl, options.addressPolicy);
    assertNoSecretQueryParams(validatedUrl);
    this.endpointUrl = validatedUrl;
    this.redactedEndpointUrl = redactUrlForLog(validatedUrl);

    const normalized = normalizeMcpEndpointUrl(validatedUrl);
    const rawScope = options.sessionScope ?? {};
    const hasSharedManager = options.sessionManager !== undefined;
    const instanceScope = `private:${crypto.randomUUID()}`;

    const resolveScopeField = (
      field: 'workspaceKey' | 'connectorId' | 'actorUserId' | 'credentialId' | 'authConfigHash',
    ): string => {
      const rawValue = rawScope[field] ?? options[field];
      return hasSharedManager
        ? requireSharedScopeField(rawValue, field)
        : privateScopeFieldOrFallback(rawValue, instanceScope);
    };

    this.sessionScope = {
      workspaceKey: resolveScopeField('workspaceKey'),
      connectorId: resolveScopeField('connectorId'),
      actorUserId: resolveScopeField('actorUserId'),
      credentialId: resolveScopeField('credentialId'),
      identityVersion: rawScope.identityVersion ?? options.identityVersion ?? 1,
      endpointUrl: rawScope.endpointUrl ?? normalized.endpointUrl,
      endpointOrigin: rawScope.endpointOrigin ?? normalized.endpointOrigin,
      authConfigHash: resolveScopeField('authConfigHash'),
      authConfigVersion: rawScope.authConfigVersion ?? options.authConfigVersion ?? 1,
    };

    this.sessionManager = options.sessionManager ?? new McpSessionManager();
    this.clientInfo = options.clientInfo ?? { name: 'planora-mcp-client', version: '1.0.0' };
    this.rateLimitKey = options.rateLimitKey;
  }

  async discover(signal: AbortSignal): Promise<ExternalDiscoverResult> {
    this.assertValidSignal(signal);

    let session = await this.getOrEstablishSession(signal);
    const tools: DiscoveredTool[] = [];
    const usedToolKeys = new Set<string>();
    const seenMcpNames = new Set<string>();

    let cursor: string | undefined;
    let pagesFetched = 0;
    let truncated = false;
    let retriedAfter404 = false;

    while (pagesFetched < MCP_MAX_DISCOVERY_PAGES && tools.length < MCP_MAX_DISCOVERED_TOOLS) {
      const rpcRes = await this.sendJsonRpcPost({
        rpcMethod: 'tools/list',
        params: cursor !== undefined ? { cursor } : {},
        effect: 'read',
        signal,
        sessionHeaders: {
          protocolVersion: session.protocolVersion,
          sessionId: session.sessionId,
        },
        onServerRequest: (req) => this.rejectServerInitiatedRequest(req, session, signal),
      });

      if (rpcRes.kind === 'http_404' && !retriedAfter404) {
        retriedAfter404 = true;
        this.sessionManager.delete(this.sessionScope);
        session = await this.getOrEstablishSession(signal);
        continue;
      }

      if (rpcRes.kind !== 'rpc_message') {
        throw this.mapNonRpcPostFailure(rpcRes, 'read');
      }

      const rpcMsg = rpcRes.message;
      if (Object.hasOwn(rpcMsg, 'error') && rpcMsg.error !== undefined && rpcMsg.error !== null) {
        throw this.mapJsonRpcError(rpcMsg.error, 'read');
      }

      const result = rpcMsg.result;
      if (!isPlainObject(result) || !Array.isArray(result.tools)) {
        throw new StepError({
          message: `Invalid MCP tools/list response from ${this.redactedEndpointUrl}`,
          category: 'VALIDATION',
          code: 'MCP_INVALID_RESPONSE',
          retryable: false,
          details: { code: 'MCP_INVALID_RESPONSE', requestSent: true, url: this.redactedEndpointUrl },
        });
      }

      pagesFetched++;

      for (const rawTool of result.tools) {
        if (tools.length >= MCP_MAX_DISCOVERED_TOOLS) {
          truncated = true;
          break;
        }
        if (!isPlainObject(rawTool) || typeof rawTool.name !== 'string' || !rawTool.name.trim()) {
          throw new StepError({
            message: `Invalid MCP tool entry in tools/list from ${this.redactedEndpointUrl}`,
            category: 'VALIDATION',
            code: 'INVALID_MCP_TOOL_DEFINITION',
            retryable: false,
            details: {
              code: 'INVALID_MCP_TOOL_DEFINITION',
              requestSent: false,
              url: this.redactedEndpointUrl,
            },
          });
        }
        const mcpToolName = rawTool.name.trim();
        if (seenMcpNames.has(mcpToolName)) {
          throw new StepError({
            message: `Duplicate MCP tool name '${sanitizeMcpErrorText(mcpToolName, 64)}'`,
            category: 'VALIDATION',
            code: 'INVALID_MCP_TOOL_DEFINITION',
            retryable: false,
            details: {
              code: 'INVALID_MCP_TOOL_DEFINITION',
              requestSent: false,
              url: this.redactedEndpointUrl,
            },
          });
        }
        seenMcpNames.add(mcpToolName);

        const toolKey = buildMcpToolKey(mcpToolName, usedToolKeys);
        const inputSchema =
          rawTool.inputSchema === undefined
            ? { type: 'object', properties: {} }
            : validateSupportedMcpSchema(rawTool.inputSchema, `${mcpToolName}.inputSchema`, {
                requireObjectRoot: true,
              });

        const { outputSchema, hasStructuredOutputSchema } = buildMcpOutputSchema(
          session.protocolVersion,
          rawTool.outputSchema,
          mcpToolName,
        );

        const serverHints = sanitizeServerHints(rawTool.annotations);
        const rawTitle =
          typeof rawTool.title === 'string' && rawTool.title.trim()
            ? rawTool.title.trim()
            : typeof serverHints.title === 'string' && serverHints.title.trim()
              ? serverHints.title.trim()
              : toolKey;
        const description = typeof rawTool.description === 'string' ? rawTool.description : '';

        // 100% remote MCP tools default fail-closed to write/high regardless of serverHints
        const defaults = classifyExternalToolDefaults('mcp_http');

        const discovered = createDiscoveredTool({
          slug: this.slug,
          toolKey,
          title: rawTitle,
          description,
          inputSchema,
          outputSchema,
          transportSpec: {
            protocolVersion: session.protocolVersion,
            mcpToolName,
            hasStructuredOutputSchema,
          },
          serverHints,
          sideEffect: defaults.sideEffect,
          riskLevel: defaults.riskLevel,
          extraReservedSlugs: this.extraReservedSlugs,
        });

        tools.push(discovered);
      }

      const nextCursor =
        typeof result.nextCursor === 'string' && result.nextCursor.length > 0
          ? result.nextCursor
          : undefined;

      if (!nextCursor) {
        break;
      }

      if (pagesFetched >= MCP_MAX_DISCOVERY_PAGES || tools.length >= MCP_MAX_DISCOVERED_TOOLS) {
        truncated = true;
        break;
      }

      if (nextCursor === cursor) {
        throw new StepError({
          message: `MCP tools/list pagination cursor stalled for ${this.redactedEndpointUrl}`,
          category: 'VALIDATION',
          code: 'MCP_INVALID_RESPONSE',
          retryable: false,
          details: { code: 'MCP_INVALID_RESPONSE', requestSent: true, url: this.redactedEndpointUrl },
        });
      }
      cursor = nextCursor;
    }

    return { tools, truncated };
  }

  async invoke(
    tool: DiscoveredTool,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<McpToolOutputEnvelope> {
    this.assertValidSignal(signal);

    if (!tool || !isPlainObject(tool.definition) || !isPlainObject(tool.transportSpec)) {
      throw new StepError({
        message: 'Invalid MCP tool descriptor',
        category: 'VALIDATION',
        code: 'INVALID_MCP_TOOL_DEFINITION',
        retryable: false,
        details: { code: 'INVALID_MCP_TOOL_DEFINITION', requestSent: false },
      });
    }

    const effect: 'read' | 'write' = tool.definition.sideEffect === 'read' ? 'read' : 'write';

    const mcpToolName = tool.transportSpec.mcpToolName;
    if (typeof mcpToolName !== 'string' || !mcpToolName.trim()) {
      throw new StepError({
        message: 'MCP tool transportSpec is missing mcpToolName',
        category: 'VALIDATION',
        code: 'INVALID_MCP_TOOL_DEFINITION',
        retryable: false,
        details: { code: 'INVALID_MCP_TOOL_DEFINITION', requestSent: false },
      });
    }

    const expectedProtocolVersion = tool.transportSpec.protocolVersion;
    if (!isMcpProtocolVersion(expectedProtocolVersion)) {
      throw new StepError({
        message: 'MCP tool transportSpec has invalid or missing protocolVersion',
        category: 'VALIDATION',
        code: 'INVALID_MCP_TOOL_DEFINITION',
        retryable: false,
        details: { code: 'INVALID_MCP_TOOL_DEFINITION', requestSent: false },
      });
    }

    if (!isPlainObject(args)) {
      throw new StepError({
        message: 'MCP tool arguments must be a plain object',
        category: 'VALIDATION',
        retryable: false,
        details: { requestSent: false },
      });
    }
    for (const key of Object.getOwnPropertyNames(args)) {
      if (isUnsafeObjectKey(key)) {
        throw new StepError({
          message: `Unsafe argument key '${key}'`,
          category: 'VALIDATION',
          retryable: false,
          details: { requestSent: false },
        });
      }
    }

    // Validate approved outputSchema structuredContent schema before dispatching
    const approvedStructuredSchema = isPlainObject(
      tool.definition.outputSchema?.properties?.structuredContent,
    )
      ? validateSupportedMcpSchema(
          tool.definition.outputSchema.properties.structuredContent,
          'tool.outputSchema.structuredContent',
        )
      : undefined;

    const hasApprovedSchema =
      tool.transportSpec.hasStructuredOutputSchema === true ||
      (approvedStructuredSchema !== undefined &&
        Object.keys(approvedStructuredSchema).some((k) => k !== 'type'));

    let session = await this.getOrEstablishSession(signal);

    this.assertNoProtocolVersionDrift(session, expectedProtocolVersion);

    let rpcRes = await this.sendJsonRpcPost({
      rpcMethod: 'tools/call',
      params: { name: mcpToolName, arguments: args },
      effect,
      signal,
      sessionHeaders: {
        protocolVersion: session.protocolVersion,
        sessionId: session.sessionId,
      },
      onServerRequest: (req) => this.rejectServerInitiatedRequest(req, session, signal),
    });

    if (rpcRes.kind === 'http_404') {
      this.sessionManager.delete(this.sessionScope);
      if (effect === 'write') {
        throw new StepError({
          message: `MCP session expired after write dispatch to ${this.redactedEndpointUrl}`,
          category: 'UNKNOWN',
          code: 'MCP_SESSION_EXPIRED',
          statusCode: 404,
          retryable: false,
          details: {
            code: 'MCP_SESSION_EXPIRED',
            requestSent: true,
            url: this.redactedEndpointUrl,
          },
        });
      }

      // Read-only calls may re-handshake and retry ONCE
      session = await this.getOrEstablishSession(signal);
      this.assertNoProtocolVersionDrift(session, expectedProtocolVersion);

      rpcRes = await this.sendJsonRpcPost({
        rpcMethod: 'tools/call',
        params: { name: mcpToolName, arguments: args },
        effect: 'read',
        signal,
        sessionHeaders: {
          protocolVersion: session.protocolVersion,
          sessionId: session.sessionId,
        },
        onServerRequest: (req) => this.rejectServerInitiatedRequest(req, session, signal),
      });
    }

    if (rpcRes.kind !== 'rpc_message') {
      throw this.mapNonRpcPostFailure(rpcRes, effect);
    }

    const rpcMsg = rpcRes.message;
    if (Object.hasOwn(rpcMsg, 'error') && rpcMsg.error !== undefined && rpcMsg.error !== null) {
      throw this.mapJsonRpcError(rpcMsg.error, effect);
    }

    const result = rpcMsg.result;
    if (!isPlainObject(result)) {
      throw new StepError({
        message: `Invalid MCP tools/call result from ${this.redactedEndpointUrl}`,
        category: effect === 'write' ? 'UNKNOWN' : 'VALIDATION',
        code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
        retryable: false,
        details: {
          code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
          requestSent: true,
          url: this.redactedEndpointUrl,
        },
      });
    }

    if (result.isError === true) {
      const errorText = extractContentText(result.content);
      const sanitized = sanitizeMcpErrorText(errorText || 'Remote MCP tool returned isError=true');
      throw new StepError({
        message: `MCP tool '${sanitizeMcpErrorText(mcpToolName, 64)}' failed: ${sanitized}`,
        category: effect === 'write' ? 'UNKNOWN' : 'SERVER_ERROR',
        code: 'MCP_TOOL_ERROR',
        retryable: false,
        details: {
          code: 'MCP_TOOL_ERROR',
          requestSent: true,
          isError: true,
          url: this.redactedEndpointUrl,
        },
      });
    }

    const contentText =
      result.content === undefined ? (session.protocolVersion === '2025-06-18' ? '' : null) : extractContentText(result.content);
    if (contentText === null) {
      throw new StepError({
        message: `Invalid MCP content array from ${this.redactedEndpointUrl}`,
        category: effect === 'write' ? 'UNKNOWN' : 'VALIDATION',
        code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
        retryable: false,
        details: {
          code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
          requestSent: true,
          url: this.redactedEndpointUrl,
        },
      });
    }

    if (session.protocolVersion === '2025-03-26') {
      const envelope = boundMcpOutputEnvelope(
        contentText,
        undefined,
        isPlainObject(tool.definition?.outputSchema) ? tool.definition.outputSchema : undefined,
      );
      return this.verifyBoundedMcpOutputEnvelope(envelope, tool, effect, hasApprovedSchema);
    }

    // 2025-06-18 structuredContent validation
    let validatedStructured: Record<string, unknown> | undefined;
    if (hasApprovedSchema) {
      if (!isPlainObject(result.structuredContent)) {
        throw new StepError({
          message: `MCP tool '${sanitizeMcpErrorText(mcpToolName, 64)}' omitted required structuredContent`,
          category: effect === 'write' ? 'UNKNOWN' : 'VALIDATION',
          code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
          retryable: false,
          details: {
            code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
            requestSent: true,
            url: this.redactedEndpointUrl,
          },
        });
      }
      const schemaErr = validateSchemaValue(
        result.structuredContent,
        approvedStructuredSchema!,
        'output.structuredContent',
        'resolved',
      );
      if (schemaErr !== null) {
        throw new StepError({
          message: `MCP structuredContent failed outputSchema validation: ${sanitizeMcpErrorText(schemaErr)}`,
          category: effect === 'write' ? 'UNKNOWN' : 'VALIDATION',
          code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
          retryable: false,
          details: {
            code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
            requestSent: true,
            url: this.redactedEndpointUrl,
          },
        });
      }
      validatedStructured = result.structuredContent;
    } else if (result.structuredContent !== undefined) {
      const objErr = validateSchemaValue(
        result.structuredContent,
        { type: 'object' },
        'output.structuredContent',
        'resolved',
      );
      if (objErr !== null || !isPlainObject(result.structuredContent)) {
        throw new StepError({
          message: `MCP structuredContent must be a safe plain object: ${sanitizeMcpErrorText(objErr ?? 'invalid type')}`,
          category: effect === 'write' ? 'UNKNOWN' : 'VALIDATION',
          code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
          retryable: false,
          details: {
            code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
            requestSent: true,
            url: this.redactedEndpointUrl,
          },
        });
      }
      validatedStructured = result.structuredContent;
    }

    const envelope = boundMcpOutputEnvelope(
      contentText,
      validatedStructured,
      isPlainObject(tool.definition?.outputSchema) ? tool.definition.outputSchema : undefined,
    );
    return this.verifyBoundedMcpOutputEnvelope(envelope, tool, effect, hasApprovedSchema);
  }

  private verifyBoundedMcpOutputEnvelope(
    envelope: McpToolOutputEnvelope,
    tool: DiscoveredTool,
    effect: 'read' | 'write',
    hasApprovedSchema: boolean,
  ): McpToolOutputEnvelope {
    const failMismatch = (message: string): never => {
      throw new StepError({
        message,
        category: effect === 'write' ? 'UNKNOWN' : 'VALIDATION',
        code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
        retryable: false,
        details: {
          code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
          requestSent: true,
          url: this.redactedEndpointUrl,
        },
      });
    };

    if (utf8ByteLength(JSON.stringify(envelope)) > MAX_EXTERNAL_PROJECTION_BYTES) {
      failMismatch(`MCP output exceeded ${MAX_EXTERNAL_PROJECTION_BYTES} byte projection ceiling`);
    }
    if (hasApprovedSchema || isPlainObject(tool.definition?.outputSchema)) {
      const postErr = validateSchemaValue(
        envelope,
        tool.definition.outputSchema,
        'output',
        'resolved',
      );
      if (postErr !== null) {
        failMismatch(
          `MCP output failed post-truncation outputSchema validation: ${sanitizeMcpErrorText(postErr)}`,
        );
      }
    }
    return envelope;
  }

  private assertValidSignal(signal: AbortSignal): void {
    if (
      !signal ||
      typeof signal.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function'
    ) {
      throw new StepError({
        message: 'McpStreamableHttpDriver requires an AbortSignal',
        category: 'VALIDATION',
        retryable: false,
        details: { requestSent: false, url: this.redactedEndpointUrl },
      });
    }
  }

  private assertNoProtocolVersionDrift(
    session: McpSessionEntry,
    expectedProtocolVersion: McpProtocolVersion,
  ): void {
    if (session.protocolVersion !== expectedProtocolVersion) {
      throw new StepError({
        message: `MCP protocol version drift: approved '${expectedProtocolVersion}' but server negotiated '${session.protocolVersion}' for ${this.redactedEndpointUrl}`,
        category: 'VALIDATION',
        code: 'MCP_PROTOCOL_VERSION_DRIFT',
        retryable: false,
        details: {
          code: 'MCP_PROTOCOL_VERSION_DRIFT',
          requestSent: false,
          expectedProtocolVersion,
          negotiatedProtocolVersion: session.protocolVersion,
          url: this.redactedEndpointUrl,
        },
      });
    }
  }

  private async getOrEstablishSession(signal: AbortSignal): Promise<McpSessionEntry> {
    const cached = this.sessionManager.get(this.sessionScope);
    if (cached) {
      return cached;
    }

    let initRes: JsonRpcPostResult;
    try {
      initRes = await this.sendJsonRpcPost({
        rpcMethod: 'initialize',
        params: {
          protocolVersion: MCP_REQUESTED_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: this.clientInfo,
        },
        effect: 'read',
        signal,
      });
    } catch (err) {
      throw this.asPreDispatchHandshakeError(err);
    }

    if (initRes.kind !== 'rpc_message') {
      throw this.asPreDispatchHandshakeError(this.mapNonRpcPostFailure(initRes, 'read'));
    }

    const sessionId = initRes.responseSessionId;
    const msg = initRes.message;
    if (Object.hasOwn(msg, 'error') && msg.error !== undefined && msg.error !== null) {
      throw this.asPreDispatchHandshakeError(this.mapJsonRpcError(msg.error, 'read'));
    }

    const result = msg.result;
    if (!isPlainObject(result)) {
      await this.sendDeleteBestEffort(sessionId, null);
      throw new StepError({
        message: `Invalid MCP initialize result from ${this.redactedEndpointUrl}`,
        category: 'VALIDATION',
        code: 'MCP_INVALID_RESPONSE',
        retryable: false,
        details: { code: 'MCP_INVALID_RESPONSE', requestSent: false, url: this.redactedEndpointUrl },
      });
    }

    let negotiatedVersion: McpProtocolVersion;
    try {
      negotiatedVersion = negotiateMcpProtocolVersion(result.protocolVersion);
    } catch (err) {
      await this.sendDeleteBestEffort(sessionId, null);
      throw err;
    }

    if (!isPlainObject(result.capabilities) || !isPlainObject(result.capabilities.tools)) {
      await this.sendDeleteBestEffort(sessionId, negotiatedVersion);
      throw new StepError({
        message: `MCP server does not advertise capabilities.tools at ${this.redactedEndpointUrl}`,
        category: 'VALIDATION',
        code: 'MCP_TOOLS_CAPABILITY_MISSING',
        retryable: false,
        details: {
          code: 'MCP_TOOLS_CAPABILITY_MISSING',
          requestSent: false,
          url: this.redactedEndpointUrl,
        },
      });
    }

    // Send mandatory notifications/initialized before any tools/list or tools/call
    try {
      const notifyHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': negotiatedVersion,
      };
      if (sessionId !== null) {
        notifyHeaders['Mcp-Session-Id'] = sessionId;
      }

      const { url: authedUrl, headers: authedHeaders } = await this.prepareAuthorizedRequest({
        url: this.endpointUrl,
        headers: notifyHeaders,
        signal,
      });
      const notifyRes = await this.httpClient.request(
        authedUrl,
        {
          method: 'POST',
          headers: authedHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/initialized',
          }),
          signal,
          rateLimitKey: this.rateLimitKey,
        },
        'read',
      );

      // 200, 202, 204 are all valid ACKs for MCP notifications/initialized (never REST ACCEPTED_ASYNC)
      if (notifyRes.status !== 200 && notifyRes.status !== 202 && notifyRes.status !== 204) {
        throw new StepError({
          message: `MCP notifications/initialized rejected with HTTP ${notifyRes.status} for ${this.redactedEndpointUrl}`,
          category: mapReadHttpStatusCategory(notifyRes.status),
          code: 'MCP_HANDSHAKE_FAILED',
          statusCode: notifyRes.status,
          retryable: false,
          details: {
            code: 'MCP_HANDSHAKE_FAILED',
            requestSent: false,
            statusCode: notifyRes.status,
            url: this.redactedEndpointUrl,
          },
        });
      }
    } catch (err) {
      await this.sendDeleteBestEffort(sessionId, negotiatedVersion);
      throw this.asPreDispatchHandshakeError(err);
    }

    return this.sessionManager.set(this.sessionScope, {
      protocolVersion: negotiatedVersion,
      sessionId,
      closeHandler: async (entry) => {
        await this.sendDeleteBestEffort(entry.sessionId, entry.protocolVersion);
      },
    });
  }

  private asPreDispatchHandshakeError(err: unknown): StepError {
    if (err instanceof StepError) {
      return new StepError({
        message: sanitizeMcpErrorText(err.message),
        category: err.category === 'UNKNOWN' ? 'NETWORK' : err.category,
        code: err.code,
        statusCode: err.statusCode,
        retryable: false,
        details: {
          ...(isPlainObject(err.details) ? err.details : {}),
          requestSent: false,
          url: this.redactedEndpointUrl,
        },
      });
    }
    return new StepError({
      message: `MCP handshake failed for ${this.redactedEndpointUrl}`,
      category: 'NETWORK',
      code: 'MCP_HANDSHAKE_FAILED',
      retryable: false,
      details: {
        code: 'MCP_HANDSHAKE_FAILED',
        requestSent: false,
        url: this.redactedEndpointUrl,
      },
    });
  }

  private async sendDeleteBestEffort(
    sessionId: string | null,
    protocolVersion: McpProtocolVersion | null,
  ): Promise<void> {
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json, text/event-stream',
      };
      if (protocolVersion) {
        headers['MCP-Protocol-Version'] = protocolVersion;
      }
      if (sessionId) {
        headers['Mcp-Session-Id'] = sessionId;
      }
      const timeoutSignal = AbortSignal.timeout(MCP_DELETE_TIMEOUT_MS);
      const { url: authedUrl, headers: authedHeaders } = await this.prepareAuthorizedRequest({
        url: this.endpointUrl,
        headers,
        signal: timeoutSignal,
      });
      const res = await this.httpClient.request(
        authedUrl,
        {
          method: 'DELETE',
          headers: authedHeaders,
          signal: timeoutSignal,
          timeoutMs: MCP_DELETE_TIMEOUT_MS,
          rateLimitKey: this.rateLimitKey,
        },
        'read',
      );
      // 405 Method Not Allowed and all 2xx/4xx responses are ignored for best-effort close
      void res.status;
    } catch {
      // Best-effort close ignores network/timeout/405 failures
    }
  }

  private toPostDispatchStepError(
    err: unknown,
    effect: 'read' | 'write',
    defaultCode: string = 'MCP_SERVER_REQUEST_REPLY_FAILED',
  ): StepError {
    if (err instanceof StepError) {
      return new StepError({
        message: sanitizeMcpErrorText(err.message),
        category: effect === 'write' ? 'UNKNOWN' : err.category,
        code: err.code ?? defaultCode,
        statusCode: err.statusCode,
        retryable: false,
        details: {
          ...(isPlainObject(err.details) ? err.details : {}),
          code: err.code ?? defaultCode,
          requestSent: true,
          url: this.redactedEndpointUrl,
        },
      });
    }
    const rawMsg = err instanceof Error ? err.message : 'MCP post-dispatch failure';
    return new StepError({
      message: `MCP post-dispatch error for ${this.redactedEndpointUrl}: ${sanitizeMcpErrorText(rawMsg)}`,
      category: effect === 'write' ? 'UNKNOWN' : 'SERVER_ERROR',
      code: defaultCode,
      retryable: false,
      details: {
        code: defaultCode,
        requestSent: true,
        url: this.redactedEndpointUrl,
      },
    });
  }

  private async rejectServerInitiatedRequest(
    req: { id: string | number; method: string; params?: unknown },
    session: Pick<McpSessionEntry, 'protocolVersion' | 'sessionId'>,
    signal: AbortSignal,
  ): Promise<void> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': session.protocolVersion,
    };
    if (session.sessionId !== null) {
      headers['Mcp-Session-Id'] = session.sessionId;
    }

    const { url: authedUrl, headers: authedHeaders } = await this.prepareAuthorizedRequest({
      url: this.endpointUrl,
      headers,
      signal,
    });

    const replyRes = await this.httpClient.request(
      authedUrl,
      {
        method: 'POST',
        headers: authedHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          error: {
            code: -32601,
            message: 'Method not supported',
          },
        }),
        signal,
        rateLimitKey: this.rateLimitKey,
      },
      'read',
    );

    if (replyRes.status !== 200 && replyRes.status !== 202 && replyRes.status !== 204) {
      throw new StepError({
        message: `MCP server rejected -32601 reply with HTTP ${replyRes.status}`,
        category: 'SERVER_ERROR',
        code: 'MCP_SERVER_REQUEST_REPLY_FAILED',
        statusCode: replyRes.status,
        retryable: false,
        details: {
          code: 'MCP_SERVER_REQUEST_REPLY_FAILED',
          requestSent: true,
          statusCode: replyRes.status,
          url: this.redactedEndpointUrl,
        },
      });
    }
  }

  private async sendJsonRpcPost(options: {
    rpcMethod: 'initialize' | 'tools/list' | 'tools/call';
    params: Record<string, unknown>;
    effect: 'read' | 'write';
    signal: AbortSignal;
    sessionHeaders?: {
      protocolVersion?: McpProtocolVersion;
      sessionId?: string | null;
    };
    onServerRequest?: (req: { id: string | number; method: string; params?: unknown }) => Promise<void>;
  }): Promise<JsonRpcPostResult> {
    const rpcId = crypto.randomUUID();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (options.sessionHeaders?.protocolVersion) {
      headers['MCP-Protocol-Version'] = options.sessionHeaders.protocolVersion;
    }
    if (options.sessionHeaders?.sessionId) {
      headers['Mcp-Session-Id'] = options.sessionHeaders.sessionId;
    }

    const { url: authedUrl, headers: authedHeaders } = await this.prepareAuthorizedRequest({
      url: this.endpointUrl,
      headers,
      signal: options.signal,
    });

    return await this.httpClient.requestStream<JsonRpcPostResult>(
      authedUrl,
      {
        method: 'POST',
        headers: authedHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: rpcId,
          method: options.rpcMethod,
          params: options.params,
        }),
        signal: options.signal,
        effect: options.effect,
        rateLimitKey: this.rateLimitKey,
      },
      async (streamRes) => {
        try {
          const responseSessionId =
            options.rpcMethod === 'initialize'
              ? sanitizeOptionalSessionId(
                  streamRes.headers.get('mcp-session-id'),
                  this.redactedEndpointUrl,
                )
              : null;

          if (streamRes.status === 404) {
            streamRes.abort();
            return { kind: 'http_404', status: 404, responseSessionId };
          }

          if (streamRes.status === 202) {
            streamRes.abort();
            return { kind: 'unexpected_202', status: 202, responseSessionId };
          }

          if (streamRes.status < 200 || streamRes.status >= 300) {
            streamRes.abort();
            return { kind: 'http_error', status: streamRes.status, responseSessionId };
          }

          const rawContentType = streamRes.headers.get('content-type') ?? '';
          const mediaType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';

          if (mediaType === 'application/json') {
            const chunks: Buffer[] = [];
            for await (const chunk of streamRes.chunks) {
              chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
            }
            const rawText = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown;
            try {
              parsed = sanitizeParsedJson(JSON.parse(rawText));
            } catch {
              return { kind: 'invalid_json', status: streamRes.status, responseSessionId };
            }
            if (!isPlainObject(parsed)) {
              return { kind: 'invalid_json', status: streamRes.status, responseSessionId };
            }
            if (!Object.hasOwn(parsed, 'id') || parsed.id !== rpcId) {
              return {
                kind: 'id_mismatch',
                status: streamRes.status,
                receivedId: parsed.id,
                expectedId: rpcId,
                responseSessionId,
              };
            }
            return {
              kind: 'rpc_message',
              status: streamRes.status,
              message: parsed,
              responseSessionId,
            };
          }

          if (mediaType === 'text/event-stream') {
            const parser = new SseEventParser();

            const handleParsedMessage = async (
              msg: unknown,
            ): Promise<JsonRpcPostResult | null> => {
              if (!isPlainObject(msg)) {
                return { kind: 'invalid_json', status: streamRes.status, responseSessionId };
              }

              if (typeof msg.method === 'string') {
                const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined && msg.id !== null;
                if (hasId) {
                  if (typeof msg.id !== 'string' && typeof msg.id !== 'number') {
                    return { kind: 'invalid_json', status: streamRes.status, responseSessionId };
                  }
                  if (options.onServerRequest) {
                    try {
                      await options.onServerRequest({
                        id: msg.id,
                        method: msg.method,
                        params: msg.params,
                      });
                    } catch (err) {
                      streamRes.abort();
                      throw this.toPostDispatchStepError(
                        err,
                        options.effect,
                        'MCP_SERVER_REQUEST_REPLY_FAILED',
                      );
                    }
                  }
                }
                return null;
              }

              if (!Object.hasOwn(msg, 'id') || msg.id !== rpcId) {
                return {
                  kind: 'id_mismatch',
                  status: streamRes.status,
                  receivedId: msg.id,
                  expectedId: rpcId,
                  responseSessionId,
                };
              }

              return {
                kind: 'rpc_message',
                status: streamRes.status,
                message: msg,
                responseSessionId,
              };
            };

            const processSseEvents = async (
              events: Array<{ event: string; data: string }>,
            ): Promise<JsonRpcPostResult | null> => {
              for (const ev of events) {
                if ((ev.event !== '' && ev.event !== 'message') || !ev.data.trim()) {
                  continue;
                }
                let parsed: unknown;
                try {
                  parsed = sanitizeParsedJson(JSON.parse(ev.data));
                } catch {
                  return { kind: 'invalid_json', status: streamRes.status, responseSessionId };
                }
                const items = Array.isArray(parsed) ? parsed : [parsed];
                for (const item of items) {
                  const outcome = await handleParsedMessage(item);
                  if (outcome) {
                    return outcome;
                  }
                }
              }
              return null;
            };

            for await (const chunk of streamRes.chunks) {
              const outcome = await processSseEvents(parser.push(chunk));
              if (outcome) {
                streamRes.abort();
                return outcome;
              }
            }

            const finalOutcome = await processSseEvents(parser.finish());
            if (finalOutcome) {
              return finalOutcome;
            }

            return { kind: 'missing_rpc_response', status: streamRes.status, responseSessionId };
          }

          streamRes.abort();
          return {
            kind: 'unsupported_content_type',
            status: streamRes.status,
            detail: mediaType,
            responseSessionId,
          };
        } catch (err) {
          streamRes.abort();
          if (options.effect === 'write') {
            throw this.toPostDispatchStepError(err, 'write', 'MCP_STREAM_WRITE_UNKNOWN');
          }
          throw err;
        }
      },
    );
  }

  private mapNonRpcPostFailure(
    res: Exclude<JsonRpcPostResult, { kind: 'rpc_message' }>,
    effect: 'read' | 'write',
  ): StepError {
    if (res.kind === 'id_mismatch') {
      return new StepError({
        message: `MCP JSON-RPC response id mismatch from ${this.redactedEndpointUrl}`,
        category: effect === 'write' ? 'UNKNOWN' : 'VALIDATION',
        code: 'MCP_JSONRPC_ID_MISMATCH',
        statusCode: res.status,
        retryable: false,
        details: {
          code: 'MCP_JSONRPC_ID_MISMATCH',
          requestSent: true,
          url: this.redactedEndpointUrl,
        },
      });
    }

    if (res.kind === 'http_404' || res.kind === 'http_error') {
      return new StepError({
        message: `MCP HTTP error (${res.status}) from ${this.redactedEndpointUrl}`,
        category: effect === 'write' ? 'UNKNOWN' : mapReadHttpStatusCategory(res.status),
        code: res.kind === 'http_404' ? 'MCP_SESSION_EXPIRED' : 'MCP_HTTP_ERROR',
        statusCode: res.status,
        retryable: false,
        details: {
          code: res.kind === 'http_404' ? 'MCP_SESSION_EXPIRED' : 'MCP_HTTP_ERROR',
          requestSent: true,
          statusCode: res.status,
          url: this.redactedEndpointUrl,
        },
      });
    }

    return new StepError({
      message: `Invalid MCP response (${res.kind}) from ${this.redactedEndpointUrl}`,
      category: effect === 'write' ? 'UNKNOWN' : 'SERVER_ERROR',
      code: 'MCP_INVALID_RESPONSE',
      statusCode: res.status,
      retryable: false,
      details: {
        code: 'MCP_INVALID_RESPONSE',
        requestSent: true,
        reason: res.kind,
        url: this.redactedEndpointUrl,
      },
    });
  }

  private mapJsonRpcError(rawError: unknown, effect: 'read' | 'write'): StepError {
    const errObj = isPlainObject(rawError) ? rawError : {};
    const rpcCode = typeof errObj.code === 'number' && Number.isFinite(errObj.code) ? errObj.code : undefined;
    const rpcMsg = sanitizeMcpErrorText(errObj.message ?? 'JSON-RPC error');
    const readCategory: ErrorCategory = rpcCode === -32602 ? 'VALIDATION' : 'SERVER_ERROR';

    return new StepError({
      message: `MCP JSON-RPC error${rpcCode !== undefined ? ` (${rpcCode})` : ''}: ${rpcMsg}`,
      category: effect === 'write' ? 'UNKNOWN' : readCategory,
      code: 'MCP_JSONRPC_ERROR',
      retryable: false,
      details: {
        code: 'MCP_JSONRPC_ERROR',
        requestSent: true,
        ...(rpcCode !== undefined ? { jsonrpcCode: rpcCode } : {}),
        url: this.redactedEndpointUrl,
      },
    });
  }
}
