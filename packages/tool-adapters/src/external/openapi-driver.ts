import {
  MAX_EXTERNAL_PROJECTION_BYTES,
  isPlainObject,
  isUnsafeObjectKey,
  sanitizeExternalReceiptLocation,
  truncateExternalProjection,
  truncateUtf8Text,
  utf8ByteLength,
  validateSchemaValue,
  type DiscoveredTool,
  type JSONSchema,
  type OpenApiToolOutputEnvelope,
} from '@wap/tool-schemas';
import { StepError } from '../base-adapter.js';
import {
  assertNoSecretQueryParams,
  isForbiddenOpenApiQueryParamName,
  redactUrlForLog,
  validateConnectorUrl,
  type AddressPolicyConfig,
} from '../http/address-policy.js';
import {
  BaseExternalDriver,
  sanitizeParsedJson,
  type ExternalDiscoverResult,
  type ExternalDriver,
  type ExternalDriverOptions,
} from './driver.js';
import {
  isForbiddenOpenApiHeaderName,
  type CompiledOpenApiSpec,
  type OpenApiParameterSpec,
  type OpenApiRequestBodySpec,
  type OpenApiTransportSpec,
} from './openapi-compiler.js';

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const INVALID_HEADER_VALUE_RE = /[^\t\x20-\xFF]/;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PATH_PARAM_FORBIDDEN_RE = /[\/\\?#%\u0000-\u001F\u007F]/;
const ALLOWED_REST_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const STRICT_WRITE_ONLY_METHODS = new Set(['PUT', 'PATCH', 'DELETE']);
const MAX_ACCEPTED_LOCATION_BYTES = 512;
const MAX_RETRY_AFTER_BYTES = 128;

export interface OpenApiRestDriverOptions extends ExternalDriverOptions {
  compiledSpec?: CompiledOpenApiSpec;
  tools?: readonly DiscoveredTool[];
  truncated?: boolean;
  baseUrl?: URL | string;
}

function preDispatchValidationError(
  message: string,
  code: string,
  details?: Record<string, unknown>,
): StepError {
  return new StepError({
    message,
    category: 'VALIDATION',
    code,
    statusCode: 400,
    retryable: false,
    details: {
      requestSent: false,
      code,
      ...details,
    },
  });
}

function assertValidSignal(signal: AbortSignal): void {
  if (
    !signal ||
    typeof signal.aborted !== 'boolean' ||
    typeof signal.addEventListener !== 'function'
  ) {
    throw preDispatchValidationError(
      'OpenApiRestDriver requires an AbortSignal',
      'MISSING_ABORT_SIGNAL',
    );
  }
  if (signal.aborted) {
    throw new StepError({
      message: 'OpenAPI request aborted before dispatch',
      category: 'NETWORK',
      retryable: false,
      details: { requestSent: false, aborted: true },
    });
  }
}

function validateAgainstOpenApiSchema(
  value: unknown,
  schema: JSONSchema | boolean,
  path: string,
): string | null {
  if (schema === true) {
    return null;
  }
  if (schema === false) {
    return `${path} is disallowed by schema`;
  }
  if (!isPlainObject(schema)) {
    return null;
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matches = 0;
    for (const branch of schema.oneOf) {
      if (!isPlainObject(branch) && typeof branch !== 'boolean') continue;
      if (validateAgainstOpenApiSchema(value, branch, path) === null) {
        matches++;
      }
    }
    if (matches !== 1) {
      return `${path} must match exactly one oneOf schema`;
    }
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    for (const branch of schema.allOf) {
      if (!isPlainObject(branch) && typeof branch !== 'boolean') continue;
      const branchErr = validateAgainstOpenApiSchema(value, branch, path);
      if (branchErr) return branchErr;
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const branchErrors: string[] = [];
    let matched = false;
    for (const branch of schema.anyOf) {
      if (!isPlainObject(branch) && typeof branch !== 'boolean') continue;
      const err = validateAgainstOpenApiSchema(value, branch, path);
      if (err === null) {
        matched = true;
        break;
      }
      branchErrors.push(err);
    }
    if (!matched) {
      return branchErrors[0] ?? `${path} does not match any allowed schema`;
    }
  }

  if (
    (isPlainObject(schema.not) || typeof schema.not === 'boolean') &&
    validateAgainstOpenApiSchema(value, schema.not, path) === null
  ) {
    return `${path} violates forbidden schema combination`;
  }

  // Delegate primitive, object, array, enum, const constraints to @wap/tool-schemas
  // while recursive properties, items, additionalProperties, anyOf, oneOf, allOf, not are evaluated here
  const schemaForCore: JSONSchema = { ...schema };
  delete schemaForCore.oneOf;
  delete schemaForCore.allOf;
  delete schemaForCore.anyOf;
  delete schemaForCore.not;
  if (isPlainObject(schema.properties)) {
    const maskedProps: Record<string, JSONSchema> = {};
    for (const key of Object.keys(schema.properties)) {
      if (isUnsafeObjectKey(key)) continue;
      Object.defineProperty(maskedProps, key, {
        value: {},
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    schemaForCore.properties = maskedProps;
  }
  if (schema.items !== undefined) {
    schemaForCore.items = {};
  }
  if (isPlainObject(schema.additionalProperties)) {
    schemaForCore.additionalProperties = true;
  }

  const coreErr = validateSchemaValue(value, schemaForCore, path, 'resolved');
  if (coreErr) return coreErr;

  if (isPlainObject(value)) {
    const declaredProps = isPlainObject(schema.properties) ? schema.properties : null;
    if (declaredProps) {
      for (const [key, propSchema] of Object.entries(declaredProps)) {
        if (
          Object.hasOwn(value, key) &&
          (isPlainObject(propSchema) || typeof propSchema === 'boolean')
        ) {
          const propErr = validateAgainstOpenApiSchema(value[key], propSchema, `${path}.${key}`);
          if (propErr) return propErr;
        }
      }
    }
    if (isPlainObject(schema.additionalProperties)) {
      for (const [key, childVal] of Object.entries(value)) {
        if (declaredProps && Object.hasOwn(declaredProps, key)) continue;
        const addErr = validateAgainstOpenApiSchema(
          childVal,
          schema.additionalProperties,
          `${path}.${key}`,
        );
        if (addErr) return addErr;
      }
    }
  }
  if (
    Array.isArray(value) &&
    (isPlainObject(schema.items) || typeof schema.items === 'boolean')
  ) {
    for (let i = 0; i < value.length; i++) {
      const itemErr = validateAgainstOpenApiSchema(value[i], schema.items, `${path}[${i}]`);
      if (itemErr) return itemErr;
    }
  }

  return null;
}

function sanitizeAcceptedLocation(rawLocation: string | null, baseUrl: URL): string | undefined {
  return sanitizeExternalReceiptLocation(rawLocation, {
    baseUrl,
    maxBytes: MAX_ACCEPTED_LOCATION_BYTES,
  });
}

function sanitizeRetryAfter(rawRetryAfter: string | null): string | undefined {
  if (!rawRetryAfter) return undefined;
  const trimmed = rawRetryAfter.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || INVALID_HEADER_VALUE_RE.test(trimmed)) {
    return undefined;
  }
  return truncateUtf8Text(trimmed, MAX_RETRY_AFTER_BYTES).text;
}

function validateAndEncodePathParam(
  rawValue: unknown,
  paramName: string,
  redactedBaseUrl: string,
): string {
  if (
    rawValue === null ||
    rawValue === undefined ||
    (typeof rawValue !== 'string' &&
      typeof rawValue !== 'number' &&
      typeof rawValue !== 'boolean')
  ) {
    throw preDispatchValidationError(
      `Missing or invalid path parameter '${paramName}' for ${redactedBaseUrl}`,
      'INVALID_PATH_PARAMETER',
      { param: paramName, url: redactedBaseUrl },
    );
  }
  if (typeof rawValue === 'number' && !Number.isFinite(rawValue)) {
    throw preDispatchValidationError(
      `Non-finite numeric path parameter '${paramName}' for ${redactedBaseUrl}`,
      'INVALID_PATH_PARAMETER',
      { param: paramName, url: redactedBaseUrl },
    );
  }

  const rawStr = String(rawValue);
  if (
    rawStr.length === 0 ||
    rawStr === '.' ||
    rawStr === '..' ||
    rawStr.includes('..') ||
    PATH_PARAM_FORBIDDEN_RE.test(rawStr)
  ) {
    throw preDispatchValidationError(
      `Forbidden characters or traversal sequence in path parameter '${paramName}' for ${redactedBaseUrl}`,
      'INVALID_PATH_PARAMETER',
      { param: paramName, url: redactedBaseUrl },
    );
  }

  return encodeURIComponent(rawStr);
}

function assembleAndVerifyTargetUrl(
  baseUrl: URL,
  pathTemplate: string,
  pathParamsByName: Map<string, unknown>,
  queryParams: Array<{ name: string; value: unknown }>,
): URL {
  const redactedBaseUrl = redactUrlForLog(baseUrl);
  if (
    !pathTemplate.startsWith('/') ||
    pathTemplate.includes('//') ||
    pathTemplate.includes('\\') ||
    pathTemplate.includes('?') ||
    pathTemplate.includes('#') ||
    CONTROL_CHAR_RE.test(pathTemplate)
  ) {
    throw preDispatchValidationError(
      `Invalid OpenAPI path template for ${redactedBaseUrl}`,
      'INVALID_PATH_TEMPLATE',
      { url: redactedBaseUrl },
    );
  }

  const substitutedPath = pathTemplate.replace(/\{([^{}]+)\}/g, (_match, rawName: string) => {
    const paramName = rawName.trim();
    if (!paramName || isUnsafeObjectKey(paramName) || !pathParamsByName.has(paramName)) {
      throw preDispatchValidationError(
        `Missing required path parameter '${paramName}' for ${redactedBaseUrl}`,
        'INVALID_PATH_PARAMETER',
        { param: paramName, url: redactedBaseUrl },
      );
    }
    return validateAndEncodePathParam(
      pathParamsByName.get(paramName),
      paramName,
      redactedBaseUrl,
    );
  });

  if (substitutedPath.includes('{') || substitutedPath.includes('}') || substitutedPath.includes('//')) {
    throw preDispatchValidationError(
      `Malformed path parameter placeholders or double slash for ${redactedBaseUrl}`,
      'INVALID_PATH_TEMPLATE',
      { url: redactedBaseUrl },
    );
  }

  // Verify every assembled path segment before URL resolution so adjacent placeholders cannot form '..'
  const rawSegments = substitutedPath.split('/').slice(1);
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;
    const isTrailingSlashSegment = i === rawSegments.length - 1;
    if (!seg) {
      if (substitutedPath !== '/' && !isTrailingSlashSegment) {
        throw preDispatchValidationError(
          `Empty path segment is forbidden for ${redactedBaseUrl}`,
          'INVALID_PATH_PARAMETER',
          { url: redactedBaseUrl },
        );
      }
      continue;
    }
    let decodedSeg: string;
    try {
      decodedSeg = decodeURIComponent(seg);
    } catch {
      throw preDispatchValidationError(
        `Malformed path segment encoding for ${redactedBaseUrl}`,
        'INVALID_PATH_PARAMETER',
        { url: redactedBaseUrl },
      );
    }
    if (
      decodedSeg === '.' ||
      decodedSeg === '..' ||
      decodedSeg.includes('/') ||
      decodedSeg.includes('\\')
    ) {
      throw preDispatchValidationError(
        `Path traversal segment blocked for ${redactedBaseUrl}`,
        'INVALID_PATH_PARAMETER',
        { url: redactedBaseUrl },
      );
    }
  }

  const basePrefix = baseUrl.pathname.replace(/\/+$/, '');
  const combinedPathname = `${basePrefix}${substitutedPath}`;

  let resolvedUrl: URL;
  try {
    resolvedUrl = new URL(`${baseUrl.origin}${combinedPathname}`);
  } catch {
    throw preDispatchValidationError(
      `Failed to construct valid target URL for ${redactedBaseUrl}`,
      'INVALID_TARGET_URL',
      { url: redactedBaseUrl },
    );
  }

  const withinPrefix =
    resolvedUrl.pathname === basePrefix ||
    resolvedUrl.pathname.startsWith(`${basePrefix}/`);

  if (
    resolvedUrl.origin !== baseUrl.origin ||
    !withinPrefix ||
    resolvedUrl.pathname !== combinedPathname
  ) {
    throw preDispatchValidationError(
      `Resolved OpenAPI URL escaped pinned origin or prefix boundary for ${redactedBaseUrl}`,
      'EGRESS_BLOCKED',
      { url: redactedBaseUrl },
    );
  }

  for (const { name, value } of queryParams) {
    if (value === undefined || value === null) continue;
    if (CONTROL_CHAR_RE.test(name)) {
      throw preDispatchValidationError(
        `Invalid query parameter name for ${redactedBaseUrl}`,
        'INVALID_QUERY_PARAMETER',
        { url: redactedBaseUrl },
      );
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined || item === null) continue;
        const itemStr = String(item);
        if (itemStr.includes('\u0000')) {
          throw preDispatchValidationError(
            `NUL byte forbidden in query parameter '${name}' for ${redactedBaseUrl}`,
            'INVALID_QUERY_PARAMETER',
            { url: redactedBaseUrl },
          );
        }
        resolvedUrl.searchParams.append(name, itemStr);
      }
    } else {
      const valStr = String(value);
      if (valStr.includes('\u0000')) {
        throw preDispatchValidationError(
          `NUL byte forbidden in query parameter '${name}' for ${redactedBaseUrl}`,
          'INVALID_QUERY_PARAMETER',
          { url: redactedBaseUrl },
        );
      }
      resolvedUrl.searchParams.set(name, valStr);
    }
  }

  return resolvedUrl;
}

function classifyReadHttpFailure(
  status: number,
  redactedUrl: string,
): StepError {
  if (status === 429) {
    return new StepError({
      message: `External OpenAPI rate limit (429) for ${redactedUrl}`,
      category: 'RATE_LIMIT',
      statusCode: 429,
      retryable: true,
      details: { requestSent: true, statusCode: 429, url: redactedUrl },
    });
  }
  if (status === 401 || status === 403) {
    return new StepError({
      message: `External OpenAPI authorization failed (${status}) for ${redactedUrl}`,
      category: 'AUTH_ERROR',
      statusCode: status,
      retryable: false,
      details: { requestSent: true, statusCode: status, url: redactedUrl },
    });
  }
  if (status === 404 || status === 410) {
    return new StepError({
      message: `External OpenAPI resource not found (${status}) for ${redactedUrl}`,
      category: 'NOT_FOUND',
      statusCode: status,
      retryable: false,
      details: { requestSent: true, statusCode: status, url: redactedUrl },
    });
  }
  if (status >= 400 && status < 500) {
    return new StepError({
      message: `External OpenAPI request rejected (${status}) for ${redactedUrl}`,
      category: 'VALIDATION',
      statusCode: status,
      retryable: false,
      details: { requestSent: true, statusCode: status, url: redactedUrl },
    });
  }
  return new StepError({
    message: `External OpenAPI upstream error (${status}) for ${redactedUrl}`,
    category: 'SERVER_ERROR',
    statusCode: status,
    retryable: true,
    details: { requestSent: true, statusCode: status, url: redactedUrl },
  });
}

function createPostDispatchFailure(
  effect: 'read' | 'write',
  code: string,
  message: string,
  statusCode: number,
  redactedUrl: string,
): StepError {
  return new StepError({
    message,
    category: effect === 'write' ? 'UNKNOWN' : 'VALIDATION',
    code,
    statusCode,
    retryable: false,
    details: {
      requestSent: true,
      code,
      statusCode,
      url: redactedUrl,
    },
  });
}

function parseTransportSpec(
  tool: DiscoveredTool,
  pinnedBaseUrl: URL,
  addressPolicy?: AddressPolicyConfig,
): { transport: OpenApiTransportSpec; parsedBaseUrl: URL; effect: 'read' | 'write' } {
  const rawSpec = tool?.transportSpec;
  if (!isPlainObject(rawSpec) || rawSpec.driverType !== 'openapi_rest') {
    throw preDispatchValidationError(
      `Tool '${tool?.toolKey ?? 'unknown'}' does not have an openapi_rest transportSpec`,
      'INVALID_TRANSPORT_SPEC',
    );
  }

  const method = typeof rawSpec.method === 'string' ? rawSpec.method.toUpperCase() : '';
  if (!ALLOWED_REST_METHODS.has(method)) {
    throw preDispatchValidationError(
      `Unsupported OpenAPI HTTP method '${String(rawSpec.method)}'`,
      'INVALID_TRANSPORT_SPEC',
    );
  }

  const effect: 'read' | 'write' =
    tool.definition?.sideEffect === 'read' ? 'read' : 'write';
  if (STRICT_WRITE_ONLY_METHODS.has(method) && effect === 'read') {
    throw preDispatchValidationError(
      `HTTP method '${method}' cannot execute with sideEffect='read'`,
      'INVALID_SIDE_EFFECT_POLICY',
    );
  }

  if (typeof rawSpec.baseUrl !== 'string' || !rawSpec.baseUrl) {
    throw preDispatchValidationError(
      'OpenAPI transportSpec is missing baseUrl',
      'INVALID_TRANSPORT_SPEC',
    );
  }
  const parsedBaseUrl = validateConnectorUrl(rawSpec.baseUrl, addressPolicy);
  assertNoSecretQueryParams(parsedBaseUrl, { forbidAnyQuery: true });
  if (parsedBaseUrl.hash) {
    throw preDispatchValidationError(
      'OpenAPI transportSpec baseUrl must not contain a fragment',
      'INVALID_TRANSPORT_SPEC',
    );
  }

  const pinnedPrefix = pinnedBaseUrl.pathname.replace(/\/+$/, '');
  const actualPrefix = parsedBaseUrl.pathname.replace(/\/+$/, '');
  const prefixMatches =
    actualPrefix === pinnedPrefix || actualPrefix.startsWith(`${pinnedPrefix}/`);
  if (parsedBaseUrl.origin !== pinnedBaseUrl.origin || !prefixMatches) {
    throw preDispatchValidationError(
      `OpenAPI tool baseUrl '${redactUrlForLog(parsedBaseUrl)}' violates pinned connector origin/prefix`,
      'EGRESS_BLOCKED',
      { url: redactUrlForLog(parsedBaseUrl) },
    );
  }

  if (typeof rawSpec.pathTemplate !== 'string' || !rawSpec.pathTemplate.startsWith('/')) {
    throw preDispatchValidationError(
      'OpenAPI transportSpec is missing a valid pathTemplate',
      'INVALID_TRANSPORT_SPEC',
    );
  }

  const parameters = Array.isArray(rawSpec.parameters)
    ? (rawSpec.parameters as OpenApiParameterSpec[])
    : [];
  const requestBody = isPlainObject(rawSpec.requestBody)
    ? (rawSpec.requestBody as unknown as OpenApiRequestBodySpec)
    : null;

  return {
    transport: {
      driverType: 'openapi_rest',
      method: method as OpenApiTransportSpec['method'],
      pathTemplate: rawSpec.pathTemplate,
      baseUrl: parsedBaseUrl.href,
      parameters,
      requestBody,
      supports202: rawSpec.supports202 === true,
      hasResponseDataSchema: rawSpec.hasResponseDataSchema === true,
    },
    parsedBaseUrl,
    effect,
  };
}

/**
 * OpenAPI 3.0/3.1 REST driver enforcing path/prefix/header guards, RFC 9110 2xx
 * response semantics (200/201/202/204/205), schema validation, 16 KB output caps,
 * and fail-closed `UNKNOWN` handling on post-dispatch write failures.
 */
export class OpenApiRestDriver extends BaseExternalDriver implements ExternalDriver {
  private readonly tools: DiscoveredTool[];
  private readonly truncated: boolean;
  private readonly pinnedBaseUrl: URL;

  constructor(options: OpenApiRestDriverOptions) {
    super(options);
    this.tools = options.compiledSpec
      ? [...options.compiledSpec.tools]
      : options.tools
        ? [...options.tools]
        : [];
    this.truncated = options.compiledSpec
      ? options.compiledSpec.truncated
      : options.truncated === true;

    const rawBaseUrl = options.baseUrl ?? options.compiledSpec?.baseUrl;
    if (
      rawBaseUrl === undefined ||
      (typeof rawBaseUrl === 'string' && rawBaseUrl.trim().length === 0)
    ) {
      throw preDispatchValidationError(
        'OpenApiRestDriver requires baseUrl or compiledSpec.baseUrl',
        'INVALID_BASE_URL',
      );
    }
    const validated = validateConnectorUrl(rawBaseUrl, this.addressPolicy);
    assertNoSecretQueryParams(validated, { forbidAnyQuery: true });
    if (validated.hash) {
      throw preDispatchValidationError(
        'OpenApiRestDriver baseUrl must not contain a fragment',
        'INVALID_BASE_URL',
      );
    }
    this.pinnedBaseUrl = validated;
  }

  override async discover(signal: AbortSignal): Promise<ExternalDiscoverResult> {
    assertValidSignal(signal);
    return {
      tools: [...this.tools],
      truncated: this.truncated,
    };
  }

  override async invoke(
    tool: DiscoveredTool,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<OpenApiToolOutputEnvelope> {
    assertValidSignal(signal);

    const { transport, parsedBaseUrl, effect } = parseTransportSpec(
      tool,
      this.pinnedBaseUrl,
      this.addressPolicy,
    );
    const redactedBaseUrl = redactUrlForLog(parsedBaseUrl);

    const safeArgs = args === undefined ? {} : args;
    if (!isPlainObject(safeArgs)) {
      throw preDispatchValidationError(
        `Tool arguments for '${tool.definition.name}' must be a plain object`,
        'INVALID_ARGUMENTS',
        { url: redactedBaseUrl },
      );
    }

    const inputSchema = isPlainObject(tool.definition?.inputSchema)
      ? tool.definition.inputSchema
      : { type: 'object' };
    const inputErr = validateAgainstOpenApiSchema(safeArgs, inputSchema, 'args');
    if (inputErr) {
      throw preDispatchValidationError(
        `Invalid OpenAPI tool arguments: ${inputErr}`,
        'INVALID_ARGUMENTS',
        { url: redactedBaseUrl },
      );
    }

    const pathParamsByName = new Map<string, unknown>();
    const queryParams: Array<{ name: string; value: unknown }> = [];
    const headers = new Headers({
      Accept: 'application/json, text/plain;q=0.9',
    });

    for (const param of transport.parameters) {
      if (isUnsafeObjectKey(param.name) || isUnsafeObjectKey(param.argKey)) {
        throw preDispatchValidationError(
          'Unsafe OpenAPI parameter name',
          'UNSAFE_OPENAPI_KEY',
          { url: redactedBaseUrl },
        );
      }

      const val = Object.hasOwn(safeArgs, param.argKey) ? safeArgs[param.argKey] : undefined;

      if (param.in === 'path') {
        pathParamsByName.set(param.name, val);
      } else if (param.in === 'query') {
        if (isForbiddenOpenApiQueryParamName(param.name)) {
          throw preDispatchValidationError(
            `Forbidden secret-bearing OpenAPI query parameter '${param.name}' for ${redactedBaseUrl}`,
            'FORBIDDEN_OPENAPI_QUERY_PARAM',
            { paramName: param.name, url: redactedBaseUrl },
          );
        }
        queryParams.push({ name: param.name, value: val });
      } else if (param.in === 'header') {
        if (!HTTP_HEADER_NAME_RE.test(param.name) || isForbiddenOpenApiHeaderName(param.name)) {
          throw preDispatchValidationError(
            `Forbidden header parameter '${param.name}' for ${redactedBaseUrl}`,
            'FORBIDDEN_OPENAPI_HEADER',
            { headerName: param.name, url: redactedBaseUrl },
          );
        }
        if (val !== undefined && val !== null) {
          const headerVal = String(val);
          if (CONTROL_CHAR_RE.test(headerVal) || INVALID_HEADER_VALUE_RE.test(headerVal)) {
            throw preDispatchValidationError(
              `Invalid characters in header parameter '${param.name}' for ${redactedBaseUrl}`,
              'INVALID_HEADER_VALUE',
              { headerName: param.name, url: redactedBaseUrl },
            );
          }
          headers.set(param.name, headerVal);
        }
      } else {
        throw preDispatchValidationError(
          `Unsupported parameter location '${String(param.in)}'`,
          'INVALID_TRANSPORT_SPEC',
          { url: redactedBaseUrl },
        );
      }
    }

    const targetUrl = assembleAndVerifyTargetUrl(
      parsedBaseUrl,
      transport.pathTemplate,
      pathParamsByName,
      queryParams,
    );

    let serializedBody: string | undefined;
    if (
      transport.requestBody &&
      transport.method !== 'GET' &&
      transport.method !== 'HEAD'
    ) {
      const rb = transport.requestBody;
      let bodyPayload: unknown;
      let hasBodyPayload = false;

      if (rb.mode === 'nested') {
        const bodyKey = rb.bodyKey ?? 'body';
        if (Object.hasOwn(safeArgs, bodyKey) && safeArgs[bodyKey] !== undefined) {
          bodyPayload = safeArgs[bodyKey];
          hasBodyPayload = true;
        }
      } else {
        const collected: Record<string, unknown> = {};
        for (const propKey of rb.propertyKeys ?? []) {
          if (isUnsafeObjectKey(propKey)) continue;
          if (Object.hasOwn(safeArgs, propKey) && safeArgs[propKey] !== undefined) {
            Object.defineProperty(collected, propKey, {
              value: safeArgs[propKey],
              enumerable: true,
              writable: true,
              configurable: true,
            });
            hasBodyPayload = true;
          }
        }
        if (hasBodyPayload || rb.required) {
          bodyPayload = collected;
          hasBodyPayload = true;
        }
      }

      if (rb.required && !hasBodyPayload) {
        throw preDispatchValidationError(
          `Missing required requestBody for ${redactedBaseUrl}`,
          'INVALID_ARGUMENTS',
          { url: redactedBaseUrl },
        );
      }

      if (hasBodyPayload) {
        const bodyErr = validateAgainstOpenApiSchema(bodyPayload, rb.schema, 'requestBody');
        if (bodyErr) {
          throw preDispatchValidationError(
            `Invalid OpenAPI requestBody: ${bodyErr}`,
            'INVALID_ARGUMENTS',
            { url: redactedBaseUrl },
          );
        }
        headers.set('Content-Type', rb.contentType || 'application/json');
        serializedBody = JSON.stringify(bodyPayload);
      }
    }

    let response;
    try {
      response = await this.dispatchAuthorizedRequest({
        url: targetUrl,
        method: transport.method,
        headers,
        body: serializedBody,
        signal,
        effect,
        forbidAnyQuery: false,
        allowOperationKeyQueryParam: true,
      });
    } catch (err) {
      if (err instanceof StepError) {
        if (effect === 'write' && err.details?.requestSent === true && err.category !== 'UNKNOWN') {
          throw new StepError({
            message: `External write request failed after dispatch for ${redactedBaseUrl}; outcome is unknown`,
            category: 'UNKNOWN',
            code: err.code ?? 'EXTERNAL_WRITE_UNKNOWN',
            statusCode: err.statusCode,
            retryable: false,
            details: {
              requestSent: true,
              ...(err.statusCode !== undefined ? { statusCode: err.statusCode } : {}),
              url: redactedBaseUrl,
            },
          });
        }
        throw err;
      }
      throw new StepError({
        message: `External OpenAPI transport error for ${redactedBaseUrl}`,
        category: effect === 'write' ? 'UNKNOWN' : 'NETWORK',
        retryable: false,
        details: { requestSent: effect === 'write', url: redactedBaseUrl },
      });
    }

    const { status, headers: responseHeaders, body, redactedTargetUrl } = response;

    // RFC 9110: 204 No Content and 205 Reset Content MUST NOT read or parse a JSON body
    if (status === 204 || status === 205) {
      return {
        statusCode: status,
        deliveryState: 'completed',
        data: null,
      };
    }

    // R2-06: 202 Accepted returns receipt immediately without following Location, polling, or retrying
    if (status === 202) {
      const location = sanitizeAcceptedLocation(
        responseHeaders.get('location'),
        parsedBaseUrl,
      );
      const retryAfter = sanitizeRetryAfter(responseHeaders.get('retry-after'));
      return {
        statusCode: 202,
        deliveryState: 'accepted_async',
        data: null,
        ...(location !== undefined ? { location } : {}),
        ...(retryAfter !== undefined ? { retryAfter } : {}),
      };
    }

    if (status < 200 || status >= 300) {
      if (effect === 'write') {
        throw new StepError({
          message: `External write request returned HTTP ${status} for ${redactedTargetUrl}; outcome is unknown`,
          category: 'UNKNOWN',
          code: 'EXTERNAL_WRITE_HTTP_ERROR_UNKNOWN',
          statusCode: status,
          retryable: false,
          details: {
            requestSent: true,
            code: 'EXTERNAL_WRITE_HTTP_ERROR_UNKNOWN',
            statusCode: status,
            url: redactedTargetUrl,
          },
        });
      }
      throw classifyReadHttpFailure(status, redactedTargetUrl);
    }

    if (transport.method === 'HEAD') {
      return {
        statusCode: status,
        deliveryState: 'completed',
        data: null,
      };
    }

    const rawContentType = responseHeaders.get('content-type') ?? '';
    const mediaType = rawContentType.split(';', 1)[0]!.trim().toLowerCase();

    let parsedData: unknown = null;
    if (body.length === 0) {
      parsedData = null;
    } else if (
      !mediaType ||
      mediaType === 'application/json' ||
      /^application\/[a-z0-9.+-]+\+json$/.test(mediaType)
    ) {
      const text = Buffer.from(body).toString('utf8');
      try {
        parsedData = sanitizeParsedJson(JSON.parse(text));
      } catch {
        throw createPostDispatchFailure(
          effect,
          'INVALID_RESPONSE_BODY',
          `Invalid JSON response body from ${redactedTargetUrl}`,
          status,
          redactedTargetUrl,
        );
      }
    } else if (mediaType.startsWith('text/')) {
      const text = Buffer.from(body).toString('utf8');
      parsedData = truncateUtf8Text(text, MAX_EXTERNAL_PROJECTION_BYTES).text;
    } else {
      throw createPostDispatchFailure(
        effect,
        'UNSUPPORTED_RESPONSE_CONTENT_TYPE',
        `Unsupported response Content-Type '${mediaType}' from ${redactedTargetUrl}`,
        status,
        redactedTargetUrl,
      );
    }

    if (transport.hasResponseDataSchema) {
      const dataSchema = isPlainObject(tool.definition?.outputSchema?.properties?.data)
        ? (tool.definition.outputSchema.properties.data as JSONSchema)
        : {};
      const schemaErr = validateAgainstOpenApiSchema(parsedData, dataSchema, 'output.data');
      if (schemaErr) {
        throw createPostDispatchFailure(
          effect,
          'RESPONSE_SCHEMA_MISMATCH',
          `OpenAPI response body failed schema validation: ${schemaErr}`,
          status,
          redactedTargetUrl,
        );
      }
    }

    const envelopeShellBytes =
      utf8ByteLength(JSON.stringify({ statusCode: status, deliveryState: 'completed', data: null })) + 16;
    const dataBudget = Math.max(2, MAX_EXTERNAL_PROJECTION_BYTES - envelopeShellBytes);
    const projected = truncateExternalProjection(parsedData, dataBudget);
    const envelope: OpenApiToolOutputEnvelope = {
      statusCode: status,
      deliveryState: 'completed',
      data: projected.value,
    };

    if (utf8ByteLength(JSON.stringify(envelope)) > MAX_EXTERNAL_PROJECTION_BYTES) {
      throw createPostDispatchFailure(
        effect,
        'RESPONSE_SCHEMA_MISMATCH',
        `OpenAPI projected response envelope exceeded ${MAX_EXTERNAL_PROJECTION_BYTES} bytes`,
        status,
        redactedTargetUrl,
      );
    }

    if (transport.hasResponseDataSchema) {
      const dataSchema = isPlainObject(tool.definition?.outputSchema?.properties?.data)
        ? (tool.definition.outputSchema.properties.data as JSONSchema)
        : {};
      const postDataErr = validateAgainstOpenApiSchema(envelope.data, dataSchema, 'output.data');
      if (postDataErr) {
        throw createPostDispatchFailure(
          effect,
          'RESPONSE_SCHEMA_MISMATCH',
          `OpenAPI response body failed post-truncation schema validation: ${postDataErr}`,
          status,
          redactedTargetUrl,
        );
      }
    }

    if (isPlainObject(tool.definition?.outputSchema)) {
      const postEnvelopeErr = validateAgainstOpenApiSchema(
        envelope,
        tool.definition.outputSchema,
        'output',
      );
      if (postEnvelopeErr) {
        throw createPostDispatchFailure(
          effect,
          'RESPONSE_SCHEMA_MISMATCH',
          `OpenAPI response envelope failed post-truncation schema validation: ${postEnvelopeErr}`,
          status,
          redactedTargetUrl,
        );
      }
    }

    return envelope;
  }
}
