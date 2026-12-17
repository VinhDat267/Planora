import crypto from 'node:crypto';
import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseDocument,
  visit,
  type Node,
} from 'yaml';
import {
  EXTERNAL_TOOL_KEY_REGEX,
  classifyExternalToolDefaults,
  createDiscoveredTool,
  isPlainObject,
  isUnsafeObjectKey,
  utf8ByteLength,
  validateExternalSlug,
  type DiscoveredTool,
  type JSONSchema,
} from '@wap/tool-schemas';
import { StepError } from '../base-adapter.js';
import {
  assertNoSecretQueryParams,
  isForbiddenOpenApiQueryParamName,
  validateConnectorUrl,
  type AddressPolicyConfig,
} from '../http/address-policy.js';

export const MAX_OPENAPI_SPEC_BYTES = 1024 * 1024;
export const MAX_OPENAPI_DEPTH = 20;
export const MAX_OPENAPI_LOCAL_REF_EXPANSIONS = 500;
export const MAX_OPENAPI_OPERATIONS = 60;
export const MAX_OPENAPI_ALIAS_COUNT = 50;

export const FORBIDDEN_OPENAPI_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'host',
  'cookie',
  'set-cookie',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
]);

const ALLOWED_CORE_YAML_TAGS: ReadonlySet<string> = new Set([
  'tag:yaml.org,2002:str',
  'tag:yaml.org,2002:int',
  'tag:yaml.org,2002:float',
  'tag:yaml.org,2002:bool',
  'tag:yaml.org,2002:null',
  'tag:yaml.org,2002:map',
  'tag:yaml.org,2002:seq',
]);

const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const OPENAPI_VERSION_RE = /^3\.(0|1)\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const OPENAPI_HTTP_METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete'] as const;
const PATH_DISALLOWED_ENCODED_RE = /%(?:2e|2f|5c|00|3f|23)/i;
const MAX_OPERATION_DESCRIPTION_LENGTH = 2000;
const FLATTENABLE_ALLOF_BRANCH_KEYS: ReadonlySet<string> = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'title',
  'description',
]);

export interface CompileOpenApiOptions {
  slug: string;
  baseUrl: URL;
  addressPolicy?: AddressPolicyConfig;
}

export interface OpenApiParameterSpec {
  name: string;
  in: 'path' | 'query' | 'header';
  required: boolean;
  argKey: string;
  schema: JSONSchema;
}

export interface OpenApiRequestBodySpec {
  required: boolean;
  contentType: string;
  mode: 'spread' | 'nested';
  bodyKey?: string;
  propertyKeys?: string[];
  schema: JSONSchema;
}

export interface OpenApiTransportSpec {
  driverType: 'openapi_rest';
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  pathTemplate: string;
  baseUrl: string;
  parameters: OpenApiParameterSpec[];
  requestBody: OpenApiRequestBodySpec | null;
  supports202: boolean;
  hasResponseDataSchema: boolean;
}

export interface OpenApiSkippedOperation {
  method: OpenApiTransportSpec['method'];
  pathTemplate: string;
  reason: 'UNSUPPORTED_REQUEST_BODY_MEDIA_TYPE';
}

export interface CompiledOpenApiSpec {
  tools: DiscoveredTool[];
  truncated: boolean;
  skippedOperations: OpenApiSkippedOperation[];
  specSha256: string;
  sanitizedSpecJson: Record<string, unknown>;
  baseUrl: string;
}

function validationError(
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

export function isForbiddenOpenApiHeaderName(rawName: string): boolean {
  const lower = rawName.trim().toLowerCase();
  if (!lower) return true;
  return (
    FORBIDDEN_OPENAPI_HEADER_NAMES.has(lower) ||
    lower.startsWith('x-forwarded-') ||
    lower.startsWith('proxy-')
  );
}

function normalizeHeaderNameOrThrow(rawName: unknown, context: string): string {
  if (typeof rawName !== 'string' || /[\u0000-\u001F\u007F]/.test(rawName)) {
    throw validationError(
      `Invalid header parameter name in ${context}`,
      'INVALID_OPENAPI_HEADER',
    );
  }
  const trimmed = rawName.trim();
  if (!trimmed || !HTTP_HEADER_NAME_RE.test(trimmed)) {
    throw validationError(
      `Invalid HTTP header parameter name '${trimmed}' in ${context}`,
      'INVALID_OPENAPI_HEADER',
    );
  }
  if (isForbiddenOpenApiHeaderName(trimmed)) {
    throw validationError(
      `Forbidden OpenAPI header parameter '${trimmed}' in ${context}`,
      'FORBIDDEN_OPENAPI_HEADER',
      { headerName: trimmed },
    );
  }
  return trimmed;
}

function checkYamlAstSafety(doc: ReturnType<typeof parseDocument>): void {
  if (doc.errors.length > 0 || doc.warnings.length > 0) {
    const firstIssue = doc.errors[0] ?? doc.warnings[0];
    throw validationError(
      `Invalid or unsafe OpenAPI YAML/JSON: ${firstIssue?.code ?? 'PARSE_ERROR'}`,
      'INVALID_OPENAPI_YAML',
      { parseCode: firstIssue?.code ?? 'PARSE_ERROR' },
    );
  }

  if (doc.directives?.yaml?.explicit && doc.directives.yaml.version !== '1.2') {
    throw validationError(
      `Unsupported YAML version directive '${doc.directives.yaml.version}'; only YAML 1.2 Core is allowed`,
      'UNSUPPORTED_YAML_VERSION',
    );
  }

  if (!doc.contents || !isMap(doc.contents)) {
    throw validationError(
      'OpenAPI specification root must be a YAML/JSON object',
      'INVALID_OPENAPI_ROOT',
    );
  }

  // Iterative container depth check on the raw AST BEFORE recursive visit() or doc.toJS()
  const stack: Array<{ node: Node; depth: number }> = [{ node: doc.contents, depth: 1 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > MAX_OPENAPI_DEPTH) {
      throw validationError(
        `OpenAPI specification exceeds maximum nesting depth of ${MAX_OPENAPI_DEPTH}`,
        'OPENAPI_DEPTH_EXCEEDED',
        { maxDepth: MAX_OPENAPI_DEPTH },
      );
    }
    if (isMap(current.node)) {
      for (const pair of current.node.items) {
        if (isMap(pair.value) || isSeq(pair.value)) {
          stack.push({ node: pair.value, depth: current.depth + 1 });
        }
      }
    } else if (isSeq(current.node)) {
      for (const item of current.node.items) {
        if (isMap(item) || isSeq(item)) {
          stack.push({ node: item, depth: current.depth + 1 });
        }
      }
    }
  }

  let aliasCount = 0;

  visit(doc, (_key, node) => {
    if (!isNode(node)) return;

    if (node.tag !== undefined && !ALLOWED_CORE_YAML_TAGS.has(node.tag)) {
      throw validationError(
        `Unsafe or unsupported YAML tag '${node.tag}' is forbidden`,
        'YAML_UNSAFE_TAG',
        { tag: node.tag },
      );
    }

    if (isAlias(node)) {
      aliasCount++;
      if (aliasCount > MAX_OPENAPI_ALIAS_COUNT) {
        throw validationError(
          `YAML alias count exceeds maximum of ${MAX_OPENAPI_ALIAS_COUNT}`,
          'YAML_ALIAS_LIMIT_EXCEEDED',
        );
      }
      return;
    }

    if (isMap(node)) {
      const seenKeys = new Set<string>();
      for (const pair of node.items) {
        if (!isScalar(pair.key)) {
          throw validationError(
            'Non-scalar keys in YAML mappings are forbidden',
            'YAML_UNSAFE_KEY',
          );
        }
        if (pair.key.tag !== undefined && !ALLOWED_CORE_YAML_TAGS.has(pair.key.tag)) {
          throw validationError(
            `Unsafe YAML key tag '${pair.key.tag}' is forbidden`,
            'YAML_UNSAFE_TAG',
          );
        }
        const rawKey = pair.key.value;
        if (
          typeof rawKey !== 'string' &&
          typeof rawKey !== 'number' &&
          typeof rawKey !== 'boolean'
        ) {
          throw validationError(
            'YAML mapping keys must be string, number, or boolean scalars',
            'YAML_UNSAFE_KEY',
          );
        }
        if (
          rawKey === '<<' &&
          (pair.key.type === 'PLAIN' || isAlias(pair.value) || isSeq(pair.value))
        ) {
          throw validationError(
            'YAML merge key "<<" is forbidden',
            'YAML_MERGE_FORBIDDEN',
          );
        }
        const keyStr = String(rawKey);
        if (isUnsafeObjectKey(keyStr)) {
          throw validationError(
            `Unsafe object key '${keyStr}' is forbidden in OpenAPI specification`,
            'UNSAFE_OPENAPI_KEY',
          );
        }
        if (seenKeys.has(keyStr)) {
          throw validationError(
            `Duplicate key '${keyStr}' in YAML mapping`,
            'YAML_DUPLICATE_KEY',
          );
        }
        seenKeys.add(keyStr);
      }
    }
  });
}

function sanitizeRawJsValue(
  value: unknown,
  depth: number,
  ancestors: Set<object>,
): unknown {
  if (depth > MAX_OPENAPI_DEPTH) {
    throw validationError(
      `OpenAPI specification exceeds maximum nesting depth of ${MAX_OPENAPI_DEPTH}`,
      'OPENAPI_DEPTH_EXCEEDED',
      { maxDepth: MAX_OPENAPI_DEPTH },
    );
  }

  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw validationError(
        'Non-finite numeric values (NaN/Infinity) are forbidden in OpenAPI specification',
        'INVALID_OPENAPI_VALUE',
      );
    }
    return value;
  }

  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw validationError(
        'Circular YAML alias detected in OpenAPI specification',
        'YAML_CIRCULAR_ALIAS',
      );
    }
    ancestors.add(value);
    try {
      return value.map((item) => {
        const nextDepth =
          item !== null && typeof item === 'object' ? depth + 1 : depth;
        return sanitizeRawJsValue(item, nextDepth, ancestors);
      });
    } finally {
      ancestors.delete(value);
    }
  }

  if (!isPlainObject(value)) {
    throw validationError(
      'Unsupported non-JSON value type in OpenAPI specification',
      'INVALID_OPENAPI_VALUE',
    );
  }

  if (ancestors.has(value)) {
    throw validationError(
      'Circular YAML alias detected in OpenAPI specification',
      'YAML_CIRCULAR_ALIAS',
    );
  }

  ancestors.add(value);
  try {
    const clean: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (isUnsafeObjectKey(key)) {
        throw validationError(
          `Unsafe object key '${key}' is forbidden in OpenAPI specification`,
          'UNSAFE_OPENAPI_KEY',
        );
      }
      const prop = value[key];
      if (prop === undefined) {
        continue;
      }
      const nextDepth =
        prop !== null && typeof prop === 'object' ? depth + 1 : depth;
      const sanitizedProp = sanitizeRawJsValue(prop, nextDepth, ancestors);
      Object.defineProperty(clean, key, {
        value: sanitizedProp,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return clean;
  } finally {
    ancestors.delete(value);
  }
}

function scanForExternalRefs(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      scanForExternalRefs(item);
    }
    return;
  }
  if (!isPlainObject(value)) {
    return;
  }
  if (Object.hasOwn(value, '$ref') && typeof value.$ref === 'string') {
    const ref = value.$ref;
    if (!ref.startsWith('#/')) {
      throw validationError(
        `External or non-local OpenAPI $ref '${ref}' is forbidden`,
        'EXTERNAL_OPENAPI_REF_FORBIDDEN',
      );
    }
  }
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === 'object') {
      scanForExternalRefs(child);
    }
  }
}

function resolveJsonPointer(rootSpec: Record<string, unknown>, pointer: string): unknown {
  if (!pointer.startsWith('#/')) {
    throw validationError(
      `External or non-local OpenAPI $ref '${pointer}' is forbidden`,
      'EXTERNAL_OPENAPI_REF_FORBIDDEN',
    );
  }
  const rawSegments = pointer.slice(2).split('/');
  let cursor: unknown = rootSpec;

  for (const rawSeg of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      throw validationError(
        `Malformed JSON pointer escape in $ref '${pointer}'`,
        'INVALID_OPENAPI_REF',
      );
    }
    const segment = decoded.replace(/~1/g, '/').replace(/~0/g, '~');
    if (isUnsafeObjectKey(segment)) {
      throw validationError(
        `Unsafe key '${segment}' in OpenAPI $ref '${pointer}'`,
        'UNSAFE_OPENAPI_KEY',
      );
    }

    if (Array.isArray(cursor)) {
      if (!/^(?:0|[1-9]\d*)$/.test(segment)) {
        throw validationError(
          `Unresolved array index '${segment}' in $ref '${pointer}'`,
          'UNRESOLVED_OPENAPI_REF',
        );
      }
      const idx = Number(segment);
      if (idx < 0 || idx >= cursor.length) {
        throw validationError(
          `Out-of-bounds array index in $ref '${pointer}'`,
          'UNRESOLVED_OPENAPI_REF',
        );
      }
      cursor = cursor[idx];
    } else if (isPlainObject(cursor)) {
      if (!Object.hasOwn(cursor, segment)) {
        throw validationError(
          `Unresolved OpenAPI $ref '${pointer}'`,
          'UNRESOLVED_OPENAPI_REF',
        );
      }
      cursor = cursor[segment];
    } else {
      throw validationError(
        `Unresolved OpenAPI $ref '${pointer}'`,
        'UNRESOLVED_OPENAPI_REF',
      );
    }
  }

  return cursor;
}

interface RefResolverState {
  count: number;
}

function resolveOpenApiNode(
  value: unknown,
  rootSpec: Record<string, unknown>,
  depth: number,
  activeRefs: Set<string>,
  state: RefResolverState,
): unknown {
  if (depth > MAX_OPENAPI_DEPTH) {
    throw validationError(
      `Expanded OpenAPI specification exceeds maximum nesting depth of ${MAX_OPENAPI_DEPTH}`,
      'OPENAPI_DEPTH_EXCEEDED',
      { maxDepth: MAX_OPENAPI_DEPTH },
    );
  }

  if (Array.isArray(value)) {
    return value.map((item) => {
      const nextDepth = item !== null && typeof item === 'object' ? depth + 1 : depth;
      return resolveOpenApiNode(item, rootSpec, nextDepth, activeRefs, state);
    });
  }

  if (!isPlainObject(value)) {
    return value;
  }

  if (Object.hasOwn(value, '$ref') && typeof value.$ref === 'string') {
    const ref = value.$ref;
    if (!ref.startsWith('#/')) {
      throw validationError(
        `External or non-local OpenAPI $ref '${ref}' is forbidden`,
        'EXTERNAL_OPENAPI_REF_FORBIDDEN',
      );
    }
    if (activeRefs.has(ref)) {
      throw validationError(
        `Circular OpenAPI $ref detected at '${ref}'`,
        'CIRCULAR_OPENAPI_REF',
      );
    }
    state.count++;
    if (state.count > MAX_OPENAPI_LOCAL_REF_EXPANSIONS) {
      throw validationError(
        `OpenAPI local $ref expansions exceed maximum of ${MAX_OPENAPI_LOCAL_REF_EXPANSIONS}`,
        'OPENAPI_REF_LIMIT_EXCEEDED',
        { maxExpansions: MAX_OPENAPI_LOCAL_REF_EXPANSIONS },
      );
    }

    const target = resolveJsonPointer(rootSpec, ref);
    activeRefs.add(ref);
    let resolvedTarget: unknown;
    try {
      resolvedTarget = resolveOpenApiNode(target, rootSpec, depth, activeRefs, state);
    } finally {
      activeRefs.delete(ref);
    }

    const siblingKeys = Object.keys(value).filter((k) => k !== '$ref');
    if (siblingKeys.length === 0) {
      return resolvedTarget;
    }

    if (isPlainObject(resolvedTarget)) {
      const merged: Record<string, unknown> = { ...resolvedTarget };
      for (const key of siblingKeys) {
        if (isUnsafeObjectKey(key)) {
          throw validationError(`Unsafe object key '${key}'`, 'UNSAFE_OPENAPI_KEY');
        }
        const sibVal = value[key];
        const nextDepth = sibVal !== null && typeof sibVal === 'object' ? depth + 1 : depth;
        Object.defineProperty(merged, key, {
          value: resolveOpenApiNode(sibVal, rootSpec, nextDepth, activeRefs, state),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return merged;
    }

    return resolvedTarget;
  }

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (isUnsafeObjectKey(key)) {
      throw validationError(`Unsafe object key '${key}'`, 'UNSAFE_OPENAPI_KEY');
    }
    const child = value[key];
    const nextDepth = child !== null && typeof child === 'object' ? depth + 1 : depth;
    Object.defineProperty(out, key, {
      value: resolveOpenApiNode(child, rootSpec, nextDepth, activeRefs, state),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function verifyComponentsNoCyclesOrInvalidRefs(rootSpec: Record<string, unknown>): void {
  const components = rootSpec.components;
  if (!isPlainObject(components)) return;
  for (const section of Object.values(components)) {
    if (!isPlainObject(section)) continue;
    for (const entry of Object.values(section)) {
      const localState: RefResolverState = { count: 0 };
      // Each named component entry sits at container depth 4 (root -> components -> section -> entry)
      resolveOpenApiNode(entry, rootSpec, 4, new Set<string>(), localState);
    }
  }
}

function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJsonStringify(obj[key])}`)
    .join(',')}}`;
}

function normalizeSchemaForTool(rawSchema: unknown): JSONSchema {
  if (rawSchema === true) return {};
  if (rawSchema === false) return { not: {} };
  if (!isPlainObject(rawSchema)) return {};

  const out: JSONSchema = {};
  for (const [key, val] of Object.entries(rawSchema)) {
    if (isUnsafeObjectKey(key) || key === 'nullable') continue;
    if (key === 'properties' && isPlainObject(val)) {
      const cleanProps: Record<string, JSONSchema> = {};
      for (const [propName, propSchema] of Object.entries(val)) {
        if (isUnsafeObjectKey(propName)) continue;
        cleanProps[propName] = normalizeSchemaForTool(propSchema);
      }
      out.properties = cleanProps;
    } else if (key === 'items' && (isPlainObject(val) || typeof val === 'boolean')) {
      out.items = normalizeSchemaForTool(val);
    } else if (key === 'additionalProperties' && (isPlainObject(val) || typeof val === 'boolean')) {
      out.additionalProperties =
        typeof val === 'boolean' ? val : normalizeSchemaForTool(val);
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(val)) {
      out[key] = val.map((branch) => normalizeSchemaForTool(branch));
    } else if (key === 'not' && (isPlainObject(val) || typeof val === 'boolean')) {
      out.not = normalizeSchemaForTool(val);
    } else {
      Object.defineProperty(out, key, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  // Flatten simple disjoint object-only `allOf` so Planner outputSchema property traversal works cleanly
  if (
    Array.isArray(out.allOf) &&
    out.allOf.length > 0 &&
    !out.type &&
    !out.properties &&
    !out.oneOf &&
    !out.anyOf &&
    !out.not &&
    out.minProperties === undefined &&
    out.maxProperties === undefined &&
    out.additionalProperties === undefined
  ) {
    const branches = out.allOf as JSONSchema[];
    const mergedProps: Record<string, JSONSchema> = {};
    const mergedReq = new Set<string>(
      Array.isArray(out.required)
        ? out.required.filter((r): r is string => typeof r === 'string')
        : [],
    );
    let canFlatten = true;
    let hasObjectKeyword = false;
    let anyAdditionalPropsFalse = false;
    let allAdditionalPropsTrue = true;

    for (const branch of branches) {
      if (!isPlainObject(branch)) {
        canFlatten = false;
        break;
      }
      const branchKeys = Object.keys(branch);
      if (!branchKeys.every((k) => FLATTENABLE_ALLOF_BRANCH_KEYS.has(k))) {
        canFlatten = false;
        break;
      }
      if (branch.type !== undefined && branch.type !== 'object') {
        canFlatten = false;
        break;
      }
      if (
        branch.additionalProperties !== undefined &&
        typeof branch.additionalProperties !== 'boolean'
      ) {
        canFlatten = false;
        break;
      }
      if (
        branch.type === 'object' ||
        isPlainObject(branch.properties) ||
        Array.isArray(branch.required) ||
        typeof branch.additionalProperties === 'boolean'
      ) {
        hasObjectKeyword = true;
      }
      if (branch.additionalProperties === false) {
        anyAdditionalPropsFalse = true;
        allAdditionalPropsTrue = false;
      } else if (branch.additionalProperties !== true) {
        allAdditionalPropsTrue = false;
      }
      if (isPlainObject(branch.properties)) {
        for (const [k, v] of Object.entries(branch.properties)) {
          if (isUnsafeObjectKey(k)) continue;
          if (Object.hasOwn(mergedProps, k)) {
            canFlatten = false;
            break;
          }
          Object.defineProperty(mergedProps, k, {
            value: v as JSONSchema,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        if (!canFlatten) break;
      }
      if (Array.isArray(branch.required)) {
        for (const r of branch.required) {
          if (typeof r === 'string') mergedReq.add(r);
        }
      }
    }

    if (canFlatten && hasObjectKeyword) {
      out.type = 'object';
      out.properties = mergedProps;
      if (mergedReq.size > 0) {
        out.required = Array.from(mergedReq);
      }
      if (anyAdditionalPropsFalse) {
        out.additionalProperties = false;
      } else if (allAdditionalPropsTrue) {
        out.additionalProperties = true;
      }
      delete out.allOf;
    }
  }

  // Normalize OpenAPI 3.0 `nullable: true` into JSON Schema `type: [..., 'null']` or `anyOf`
  if (rawSchema.nullable === true) {
    if (Object.hasOwn(out, 'const') && out.const !== null) {
      return { anyOf: [out, { type: 'null' }] };
    }
    if (Array.isArray(out.enum) && !out.enum.includes(null)) {
      out.enum = [...out.enum, null];
    }
    if (out.oneOf || out.allOf || out.not || (out.type !== undefined && Array.isArray(out.anyOf))) {
      return { anyOf: [out, { type: 'null' }] };
    }
    if (typeof out.type === 'string' && out.type !== 'null') {
      out.type = [out.type, 'null'];
    } else if (Array.isArray(out.type)) {
      if (!out.type.includes('null')) {
        out.type = [...out.type, 'null'];
      }
    } else if (Array.isArray(out.anyOf)) {
      out.anyOf = [...out.anyOf, { type: 'null' }];
    } else if (out.type !== 'null') {
      return { anyOf: [out, { type: 'null' }] };
    }
  }

  return out;
}

function validateAndNormalizePathTemplate(pathTemplate: string): string[] {
  if (
    !pathTemplate.startsWith('/') ||
    pathTemplate.includes('//') ||
    pathTemplate.includes('\\') ||
    pathTemplate.includes('?') ||
    pathTemplate.includes('#') ||
    /[\u0000-\u001F\u007F\s]/.test(pathTemplate) ||
    PATH_DISALLOWED_ENCODED_RE.test(pathTemplate)
  ) {
    throw validationError(
      `Unsafe or invalid OpenAPI path template '${pathTemplate}'`,
      'INVALID_OPENAPI_PATH',
    );
  }

  const segments = pathTemplate.split('/').slice(1);
  const placeholderNames: string[] = [];

  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw validationError(
        `Path traversal segment '${seg}' is forbidden in OpenAPI path '${pathTemplate}'`,
        'INVALID_OPENAPI_PATH',
      );
    }

    let cursor = 0;
    while (cursor < seg.length) {
      const openIdx = seg.indexOf('{', cursor);
      const closeIdx = seg.indexOf('}', cursor);
      if (closeIdx !== -1 && (openIdx === -1 || closeIdx < openIdx)) {
        throw validationError(
          `Malformed path template parameter braces in '${pathTemplate}'`,
          'INVALID_OPENAPI_PATH',
        );
      }
      if (openIdx === -1) break;
      const nextClose = seg.indexOf('}', openIdx + 1);
      if (nextClose === -1) {
        throw validationError(
          `Unclosed path template parameter brace in '${pathTemplate}'`,
          'INVALID_OPENAPI_PATH',
        );
      }
      const paramName = seg.slice(openIdx + 1, nextClose);
      if (!paramName || paramName.includes('{') || isUnsafeObjectKey(paramName)) {
        throw validationError(
          `Invalid path parameter placeholder '${paramName}' in '${pathTemplate}'`,
          'INVALID_OPENAPI_PATH',
        );
      }
      placeholderNames.push(paramName);
      cursor = nextClose + 1;
    }
  }

  return placeholderNames;
}

function generateUniqueToolKey(
  method: string,
  pathTemplate: string,
  operationId: unknown,
  usedKeys: Set<string>,
): string {
  const rawSource =
    typeof operationId === 'string' && operationId.trim().length > 0
      ? operationId.trim()
      : `${method.toLowerCase()}_${pathTemplate}`;

  const decameled = rawSource
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2');

  let base = decameled
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');

  if (!base || !/^[a-z]/.test(base)) {
    base = `${method.toLowerCase()}_${base || 'op'}`;
  }
  if (base.length < 2) {
    base = `${base}_op`;
  }
  base = base.slice(0, 64);

  let candidate = base;
  let suffixNum = 2;
  while (usedKeys.has(candidate) || !EXTERNAL_TOOL_KEY_REGEX.test(candidate)) {
    const suffix = `_${suffixNum}`;
    candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    suffixNum++;
  }
  usedKeys.add(candidate);
  return candidate;
}

function pickJsonMediaSchema(contentObj: unknown): { contentType: string; schema: JSONSchema } | null {
  if (!isPlainObject(contentObj)) return null;
  const entries = Object.entries(contentObj);
  const preferred =
    entries.find(([ct]) => ct.split(';', 1)[0]!.trim().toLowerCase() === 'application/json') ??
    entries.find(([ct]) => /^application\/[a-z0-9.+-]+\+json$/i.test(ct.split(';', 1)[0]!.trim()));
  if (!preferred) return null;

  const [rawContentType, mediaTypeObj] = preferred;
  const contentType = rawContentType.split(';', 1)[0]!.trim().toLowerCase();
  if (!isPlainObject(mediaTypeObj)) {
    return null;
  }
  return {
    contentType,
    schema: Object.hasOwn(mediaTypeObj, 'schema')
      ? normalizeSchemaForTool(mediaTypeObj.schema)
      : {},
  };
}

function compileOperationParameters(
  rawPathParams: unknown,
  rawOpParams: unknown,
  pathPlaceholders: string[],
  contextLabel: string,
): OpenApiParameterSpec[] {
  const paramMap = new Map<string, { name: string; in: 'path' | 'query' | 'header'; required: boolean; schema: JSONSchema }>();

  const ingestParamList = (list: unknown, levelLabel: string) => {
    if (list === undefined) return;
    if (!Array.isArray(list)) {
      throw validationError(
        `OpenAPI parameters must be an array in ${levelLabel}`,
        'INVALID_OPENAPI_PARAMETER',
      );
    }
    const levelHeaderNames = new Set<string>();
    for (const item of list) {
      if (!isPlainObject(item)) {
        throw validationError(
          `OpenAPI parameter must be an object in ${levelLabel}`,
          'INVALID_OPENAPI_PARAMETER',
        );
      }
      const location = item.in;
      if (location === 'cookie') {
        throw validationError(
          `Cookie parameters are forbidden in ${levelLabel}`,
          'FORBIDDEN_OPENAPI_HEADER',
        );
      }
      if (location !== 'path' && location !== 'query' && location !== 'header') {
        throw validationError(
          `Unsupported parameter location '${String(location)}' in ${levelLabel}`,
          'INVALID_OPENAPI_PARAMETER',
        );
      }
      if (typeof item.name !== 'string' || !item.name.trim()) {
        throw validationError(
          `OpenAPI parameter requires a non-empty string name in ${levelLabel}`,
          'INVALID_OPENAPI_PARAMETER',
        );
      }
      if (isUnsafeObjectKey(item.name)) {
        throw validationError(
          `Unsafe parameter name '${item.name}' in ${levelLabel}`,
          'UNSAFE_OPENAPI_KEY',
        );
      }

      let canonicalName = item.name;
      if (location === 'header') {
        canonicalName = normalizeHeaderNameOrThrow(item.name, levelLabel);
        const lower = canonicalName.toLowerCase();
        if (levelHeaderNames.has(lower)) {
          throw validationError(
            `Duplicate header parameter '${canonicalName}' in ${levelLabel}`,
            'INVALID_OPENAPI_HEADER',
          );
        }
        levelHeaderNames.add(lower);
      } else if (location === 'query' && isForbiddenOpenApiQueryParamName(item.name)) {
        throw validationError(
          `Forbidden secret-bearing OpenAPI query parameter '${item.name}' in ${levelLabel}; configure credentials in the connector vault instead`,
          'FORBIDDEN_OPENAPI_QUERY_PARAM',
          { paramName: item.name },
        );
      }

      const mapKey =
        location === 'header' ? `header:${canonicalName.toLowerCase()}` : `${location}:${canonicalName}`;
      const schema = Object.hasOwn(item, 'schema')
        ? normalizeSchemaForTool(item.schema)
        : { type: 'string' };

      paramMap.set(mapKey, {
        name: canonicalName,
        in: location,
        required: location === 'path' ? true : item.required === true,
        schema,
      });
    }
  };

  ingestParamList(rawPathParams, `${contextLabel} (path)`);
  ingestParamList(rawOpParams, `${contextLabel} (operation)`);

  for (const placeholder of pathPlaceholders) {
    const key = `path:${placeholder}`;
    if (!paramMap.has(key)) {
      paramMap.set(key, {
        name: placeholder,
        in: 'path',
        required: true,
        schema: { type: 'string' },
      });
    }
  }

  // Ensure every parameter receives a unique argKey
  const usedArgKeys = new Set<string>();
  const compiled: OpenApiParameterSpec[] = [];
  for (const param of paramMap.values()) {
    let argKey = param.name;
    if (usedArgKeys.has(argKey) || isUnsafeObjectKey(argKey)) {
      argKey = `${param.in}_${param.name}`;
      let counter = 2;
      while (usedArgKeys.has(argKey)) {
        argKey = `${param.in}_${param.name}_${counter}`;
        counter++;
      }
    }
    usedArgKeys.add(argKey);
    compiled.push({
      name: param.name,
      in: param.in,
      required: param.required,
      argKey,
      schema: param.schema,
    });
  }

  return compiled;
}

function buildOperationInputAndRequestBody(
  method: string,
  parameters: OpenApiParameterSpec[],
  rawRequestBody: unknown,
): {
  inputSchema: JSONSchema;
  requestBody: OpenApiRequestBodySpec | null;
  unsupportedRequiredRequestBody?: boolean;
} {
  const inputProperties: Record<string, JSONSchema> = {};
  const inputRequired: string[] = [];
  const paramArgKeys = new Set<string>();

  for (const param of parameters) {
    paramArgKeys.add(param.argKey);
    inputProperties[param.argKey] = param.schema;
    if (param.required) {
      inputRequired.push(param.argKey);
    }
  }

  let requestBody: OpenApiRequestBodySpec | null = null;
  if (method !== 'GET' && method !== 'HEAD' && isPlainObject(rawRequestBody)) {
    const bodyRequired = rawRequestBody.required === true;
    const media = pickJsonMediaSchema(rawRequestBody.content);
    if (!media && bodyRequired) {
      return {
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        requestBody: null,
        unsupportedRequiredRequestBody: true,
      };
    }
    if (media) {
      const bodySchema = media.schema;
      const bodyProps = isPlainObject(bodySchema.properties) ? bodySchema.properties : null;
      const bodyPropKeys = bodyProps ? Object.keys(bodyProps) : [];
      const hasCollision = bodyPropKeys.some((k) => paramArgKeys.has(k));
      const allowsArbitraryKeys =
        bodySchema.additionalProperties === true || isPlainObject(bodySchema.additionalProperties);

      if (
        bodyProps &&
        bodyPropKeys.length > 0 &&
        !hasCollision &&
        !allowsArbitraryKeys &&
        (bodySchema.type === 'object' || bodySchema.type === undefined)
      ) {
        const bodyReqFields = Array.isArray(bodySchema.required)
          ? new Set(bodySchema.required.filter((r): r is string => typeof r === 'string'))
          : new Set<string>();

        for (const propKey of bodyPropKeys) {
          inputProperties[propKey] = bodyProps[propKey] as JSONSchema;
          if (bodyRequired && bodyReqFields.has(propKey)) {
            inputRequired.push(propKey);
          }
        }
        requestBody = {
          required: bodyRequired,
          contentType: media.contentType,
          mode: 'spread',
          propertyKeys: bodyPropKeys,
          schema: bodySchema,
        };
      } else {
        let bodyKey = 'body';
        let suffix = 2;
        while (paramArgKeys.has(bodyKey)) {
          bodyKey = `requestBody_${suffix}`;
          suffix++;
        }
        inputProperties[bodyKey] = bodySchema;
        if (bodyRequired) {
          inputRequired.push(bodyKey);
        }
        requestBody = {
          required: bodyRequired,
          contentType: media.contentType,
          mode: 'nested',
          bodyKey,
          schema: bodySchema,
        };
      }
    }
  }

  const inputSchema: JSONSchema = {
    type: 'object',
    properties: inputProperties,
    ...(inputRequired.length > 0 ? { required: inputRequired } : {}),
    additionalProperties: false,
  };

  return { inputSchema, requestBody };
}

function compileResponseOutputSchema(rawResponses: unknown): {
  supports202: boolean;
  hasResponseDataSchema: boolean;
  outputSchema: JSONSchema;
} {
  const responses = isPlainObject(rawResponses) ? rawResponses : {};
  const supports202 = Object.hasOwn(responses, '202');

  let compiledDataSchema: JSONSchema | null = null;
  for (const statusKey of ['200', '201'] as const) {
    const respObj = responses[statusKey];
    if (!isPlainObject(respObj)) continue;
    const media = pickJsonMediaSchema(respObj.content);
    if (media) {
      compiledDataSchema = media.schema;
      break;
    }
  }

  const hasResponseDataSchema = compiledDataSchema !== null;
  const outputSchema: JSONSchema = {
    type: 'object',
    properties: {
      statusCode: { type: 'integer' },
      deliveryState: {
        type: 'string',
        enum: ['completed', 'accepted_async'],
      },
      location: { type: 'string' },
      retryAfter: { type: 'string' },
      data: hasResponseDataSchema ? compiledDataSchema! : {},
    },
    required: ['statusCode', 'deliveryState', 'data'],
  };

  return {
    supports202,
    hasResponseDataSchema,
    outputSchema,
  };
}

/**
 * Compiles an OpenAPI 3.0.x / 3.1.x specification (YAML or JSON) under P2-02 and M-03 bounds:
 * - <= 1 MB raw source, YAML 1.2 Core schema without custom/unsafe tags or duplicate keys
 * - <= 20 depth before and after $ref expansion, <= 50 aliases, <= 500 local $refs, zero external $refs
 * - Pins fixed baseUrl & forbids security-sensitive header parameters
 */
export function compileOpenApi(
  source: string,
  options: CompileOpenApiOptions,
): CompiledOpenApiSpec {
  if (typeof source !== 'string' || !source.trim()) {
    throw validationError(
      'OpenAPI specification source must be a non-empty string',
      'INVALID_OPENAPI_SPEC',
    );
  }

  const sourceByteLength = utf8ByteLength(source);
  if (sourceByteLength > MAX_OPENAPI_SPEC_BYTES) {
    throw validationError(
      `OpenAPI specification exceeds maximum size of ${MAX_OPENAPI_SPEC_BYTES} bytes`,
      'OPENAPI_SPEC_TOO_LARGE',
      { maxBytes: MAX_OPENAPI_SPEC_BYTES, byteLength: sourceByteLength },
    );
  }

  let slug: string;
  try {
    slug = validateExternalSlug(options.slug);
  } catch (err) {
    if (err instanceof StepError) throw err;
    throw validationError(
      err instanceof Error ? err.message : 'Invalid external connector slug',
      'INVALID_EXTERNAL_SLUG',
    );
  }

  if (!options?.baseUrl || !(options.baseUrl instanceof URL)) {
    throw validationError('OpenAPI baseUrl must be a valid URL instance', 'INVALID_BASE_URL');
  }
  const validatedBaseUrl = validateConnectorUrl(options.baseUrl, options.addressPolicy);
  assertNoSecretQueryParams(validatedBaseUrl, { forbidAnyQuery: true });
  if (validatedBaseUrl.hash) {
    throw validationError('OpenAPI baseUrl must not contain a URL fragment', 'INVALID_BASE_URL');
  }

  const normalizedBasePrefix = validatedBaseUrl.pathname.replace(/\/+$/, '');
  const normalizedBaseUrl = `${validatedBaseUrl.origin}${normalizedBasePrefix}`;

  const doc = parseDocument(source, {
    schema: 'core',
    version: '1.2',
    resolveKnownTags: false,
    merge: false,
    prettyErrors: false,
  });

  checkYamlAstSafety(doc);

  let rawJs: unknown;
  try {
    rawJs = doc.toJS({ maxAliasCount: MAX_OPENAPI_ALIAS_COUNT });
  } catch (err) {
    throw validationError(
      `Failed to convert OpenAPI YAML AST: ${err instanceof Error ? err.message : 'alias or syntax error'}`,
      'YAML_ALIAS_LIMIT_EXCEEDED',
    );
  }

  const sanitized = sanitizeRawJsValue(rawJs, 1, new Set<object>());
  if (!isPlainObject(sanitized)) {
    throw validationError(
      'OpenAPI specification root must be a plain object',
      'INVALID_OPENAPI_ROOT',
    );
  }

  // Hard-reject any external $ref anywhere in the spec before resolving anything (0 network/fs requests)
  scanForExternalRefs(sanitized);

  if (
    typeof sanitized.openapi !== 'string' ||
    !OPENAPI_VERSION_RE.test(sanitized.openapi)
  ) {
    throw validationError(
      `Unsupported OpenAPI version '${String(sanitized.openapi)}'; expected 3.0.x or 3.1.x`,
      'UNSUPPORTED_OPENAPI_VERSION',
    );
  }

  if (!isPlainObject(sanitized.paths)) {
    throw validationError(
      'OpenAPI specification must define a paths object',
      'INVALID_OPENAPI_PATHS',
    );
  }

  verifyComponentsNoCyclesOrInvalidRefs(sanitized);

  const specSha256 = crypto
    .createHash('sha256')
    .update(canonicalJsonStringify(sanitized), 'utf8')
    .digest('hex');

  const tools: DiscoveredTool[] = [];
  const skippedOperations: OpenApiSkippedOperation[] = [];
  let truncated = false;
  const usedToolKeys = new Set<string>();
  const refState: RefResolverState = { count: 0 };

  for (const [pathTemplate, rawPathItem] of Object.entries(sanitized.paths)) {
    const pathPlaceholders = validateAndNormalizePathTemplate(pathTemplate);
    // paths (depth 2) -> pathItem (depth 3)
    const resolvedPathItem = resolveOpenApiNode(
      rawPathItem,
      sanitized,
      3,
      new Set<string>(),
      refState,
    );
    if (!isPlainObject(resolvedPathItem)) {
      throw validationError(
        `OpenAPI path item '${pathTemplate}' must be an object`,
        'INVALID_OPENAPI_PATH_ITEM',
      );
    }

    const rawPathParams = resolvedPathItem.parameters;

    for (const lowerMethod of OPENAPI_HTTP_METHODS) {
      if (!Object.hasOwn(resolvedPathItem, lowerMethod)) continue;
      const rawOperation = resolvedPathItem[lowerMethod];
      if (rawOperation === undefined) continue;

      // operation sits at depth 4 (root -> paths -> pathTemplate -> method)
      const resolvedOp = resolveOpenApiNode(
        rawOperation,
        sanitized,
        4,
        new Set<string>(),
        refState,
      );
      if (!isPlainObject(resolvedOp)) {
        throw validationError(
          `OpenAPI operation ${lowerMethod.toUpperCase()} ${pathTemplate} must be an object`,
          'INVALID_OPENAPI_OPERATION',
        );
      }

      const method = lowerMethod.toUpperCase() as OpenApiTransportSpec['method'];
      const contextLabel = `${method} ${pathTemplate}`;
      const parameters = compileOperationParameters(
        rawPathParams,
        resolvedOp.parameters,
        pathPlaceholders,
        contextLabel,
      );

      const { inputSchema, requestBody, unsupportedRequiredRequestBody } =
        buildOperationInputAndRequestBody(method, parameters, resolvedOp.requestBody);
      if (unsupportedRequiredRequestBody) {
        skippedOperations.push({
          method,
          pathTemplate,
          reason: 'UNSUPPORTED_REQUEST_BODY_MEDIA_TYPE',
        });
        continue;
      }

      if (tools.length >= MAX_OPENAPI_OPERATIONS) {
        truncated = true;
        continue;
      }

      const toolKey = generateUniqueToolKey(
        method,
        pathTemplate,
        resolvedOp.operationId,
        usedToolKeys,
      );
      const { supports202, hasResponseDataSchema, outputSchema } = compileResponseOutputSchema(
        resolvedOp.responses,
      );

      const defaults = classifyExternalToolDefaults('openapi_rest', method);
      const rawSummary = typeof resolvedOp.summary === 'string' ? resolvedOp.summary.trim() : '';
      const rawDesc =
        typeof resolvedOp.description === 'string'
          ? resolvedOp.description.trim()
          : rawSummary;
      const description = rawDesc.slice(0, MAX_OPERATION_DESCRIPTION_LENGTH);
      const title =
        rawSummary ||
        (typeof resolvedOp.operationId === 'string' && resolvedOp.operationId.trim()) ||
        toolKey;

      const transportSpec: OpenApiTransportSpec = {
        driverType: 'openapi_rest',
        method,
        pathTemplate,
        baseUrl: normalizedBaseUrl,
        parameters,
        requestBody,
        supports202,
        hasResponseDataSchema,
      };

      const serverHints: Record<string, unknown> = {
        method,
        pathTemplate,
        ...(typeof resolvedOp.operationId === 'string' && resolvedOp.operationId.trim()
          ? { operationId: resolvedOp.operationId.trim() }
          : {}),
        ...(resolvedOp.deprecated === true ? { deprecated: true } : {}),
      };

      const discovered = createDiscoveredTool({
        slug,
        toolKey,
        title,
        description,
        inputSchema,
        outputSchema,
        transportSpec: transportSpec as unknown as Record<string, unknown>,
        serverHints,
        sideEffect: defaults.sideEffect,
        riskLevel: defaults.riskLevel,
      });

      tools.push(discovered);
    }
  }

  return {
    tools,
    truncated,
    skippedOperations,
    specSha256,
    sanitizedSpecJson: sanitized,
    baseUrl: normalizedBaseUrl,
  };
}
