import { GMAIL_ADDRESS_PATTERN } from './gmail.js';
import type { JSONSchema } from './types.js';

export type SchemaValidationMode = 'plan' | 'resolved';

export interface ValidateSchemaValueOptions {
  /** Optional planner-layer extension hook (e.g. `x-recipient` checks). */
  checkExtension?: (
    value: unknown,
    schema: JSONSchema,
    path: string,
    mode: SchemaValidationMode,
  ) => string | null;
}

export const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);

export function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Normalizes and validates a literal bare email recipient address, rejecting
 * CR/LF characters, `${...}` interpolation markers, and display-name formats.
 */
export function normalizedRecipient(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    /[\r\n]/.test(value) ||
    value.includes('${') ||
    !GMAIL_ADDRESS_PATTERN.test(value)
  ) {
    return undefined;
  }
  return value.trim().toLowerCase();
}

const UNSAFE_REF_SEGMENT_CHARS = /[\u0000-\u001F\u007F{}[\]]/;

/**
 * Validates a `$ref` path or `${...}` interpolation expression, rejecting empty
 * or whitespace-only segments, non-numeric bracket indexing, control characters,
 * and unsafe prototype keys while permitting Unicode and spaces in property keys
 * (such as Google Sheets column headers).
 */
export function validateReferenceExpression(expr: string): string | null {
  const trimmed = expr.trim();
  if (!trimmed) {
    return 'Reference expression cannot be empty';
  }
  const dotIndex = trimmed.indexOf('.');
  const stepId = dotIndex === -1 ? trimmed : trimmed.slice(0, dotIndex);
  if (!/^[A-Za-z0-9_-]+$/.test(stepId) || isUnsafeObjectKey(stepId)) {
    return `Reference '${trimmed}' has invalid or unsafe step id '${stepId}'`;
  }
  if (dotIndex === -1) {
    return null;
  }
  const rest = trimmed.slice(dotIndex + 1);
  if (!rest) {
    return `Reference '${trimmed}' has trailing dot`;
  }
  const normalized = rest.replace(/\[(\d+)\]/g, '.$1');
  if (normalized.includes('[') || normalized.includes(']')) {
    return `Reference '${trimmed}' contains invalid bracket indexing`;
  }
  for (const segment of normalized.split('.')) {
    if (!segment || !segment.trim()) {
      return `Reference '${trimmed}' contains an empty path segment`;
    }
    if (isUnsafeObjectKey(segment) || isUnsafeObjectKey(segment.trim())) {
      return `Reference '${trimmed}' contains unsafe key '${segment.trim()}'`;
    }
    if (UNSAFE_REF_SEGMENT_CHARS.test(segment)) {
      return `Reference '${trimmed}' contains invalid path segment '${segment}'`;
    }
  }
  return null;
}

function validateTemplateExpression(template: string): string | null {
  if (!template.trim()) {
    return 'Template expression cannot be empty';
  }
  if (template.replace(/\$\{[^}]*\}/g, '').includes('${')) {
    return 'Template contains unclosed interpolation';
  }
  for (const match of template.matchAll(/\$\{([^}]*)\}/g)) {
    const err = validateReferenceExpression(match[1] ?? '');
    if (err) {
      return err;
    }
  }
  return null;
}

function sameConstValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => sameConstValue(item, b[idx]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((k) => Object.hasOwn(b, k) && sameConstValue(a[k], b[k]))
    );
  }
  return false;
}

function validateStringConstraints(value: string, schema: JSONSchema, path: string): string | null {
  const length = Array.from(value).length;
  if (typeof schema.minLength === 'number' && length < schema.minLength) {
    return `${path} is shorter than minLength`;
  }
  if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
    return `${path} exceeds maxLength`;
  }
  if (typeof schema.pattern === 'string') {
    let regex: RegExp;
    try {
      regex = new RegExp(schema.pattern, 'u');
    } catch {
      try {
        regex = new RegExp(schema.pattern);
      } catch {
        return `${path} has invalid pattern ${schema.pattern}`;
      }
    }
    if (!regex.test(value)) {
      return `${path} does not match pattern ${schema.pattern}`;
    }
  }
  return null;
}

/** Validates an `x-recipient` array of literal bare email addresses and its bounds. */
export function validateRecipientArray(value: unknown, schema: JSONSchema, path: string): string | null {
  if (!Array.isArray(value) || value.some((address) => !normalizedRecipient(address))) {
    return `${path} must contain literal bare email addresses; references and templates are forbidden`;
  }
  if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? 20)) {
    return `${path} recipient count is out of range`;
  }
  return null;
}

function schemaAllowsNull(propSchema: unknown): boolean {
  if (!isPlainObject(propSchema)) return false;
  if (propSchema.type === 'null') return true;
  if (Array.isArray(propSchema.type) && propSchema.type.includes('null')) return true;
  if (Object.hasOwn(propSchema, 'const') && propSchema.const === null) return true;
  if (Array.isArray(propSchema.enum) && propSchema.enum.includes(null)) return true;
  if (Array.isArray(propSchema.anyOf) && propSchema.anyOf.some((branch) => schemaAllowsNull(branch))) return true;
  return false;
}

/**
 * Validates a value against a JSON Schema subset in either `'plan'` mode
 * (permitting single validated `$ref` / `$template` placeholders) or `'resolved'`
 * mode (requiring concrete resolved values with no placeholders).
 */
export function validateSchemaValue(
  value: unknown,
  schema: JSONSchema,
  path: string,
  mode: SchemaValidationMode,
  options?: ValidateSchemaValueOptions,
): string | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (!isPlainObject(value)) {
      return `${path} must be a plain object`;
    }
    for (const ownKey of Object.getOwnPropertyNames(value)) {
      if (isUnsafeObjectKey(ownKey)) {
        return `${path} contains unsafe key '${ownKey}'`;
      }
    }
  }

  if (options?.checkExtension) {
    const extErr = options.checkExtension(value, schema, path, mode);
    if (extErr) return extErr;
  } else if (mode === 'resolved' && schema['x-recipient']) {
    const recipientErr = validateRecipientArray(value, schema, path);
    if (recipientErr) return recipientErr;
  }

  if (Object.hasOwn(schema, 'const') && !sameConstValue(value, schema.const)) {
    return `${path} must equal ${JSON.stringify(schema.const)}`;
  }

  const allowedTypes = Array.isArray(schema.type)
    ? schema.type
    : schema.type
      ? [schema.type]
      : [];

  if (isPlainObject(value) && (Object.hasOwn(value, '$ref') || Object.hasOwn(value, '$template'))) {
    const key = Object.hasOwn(value, '$ref') ? '$ref' : '$template';
    if (mode === 'resolved') {
      return `${path} cannot contain unresolved ${key} placeholder`;
    }
    const isImplicitObjectSchema =
      !schema.type &&
      (Array.isArray(schema.required) ||
        isPlainObject(schema.properties) ||
        typeof schema.maxProperties === 'number' ||
        typeof schema.minProperties === 'number' ||
        schema.additionalProperties !== undefined);
    const isAnyOfSchema = !schema.type && Array.isArray(schema.anyOf) && schema.anyOf.length > 0;
    const refAllowedTypes = new Set(['string', 'number', 'integer', 'boolean']);
    const hasRefAnyOf =
      isAnyOfSchema &&
      schema.anyOf.some(
        (b: unknown) =>
          isPlainObject(b) &&
          ((typeof b.type === 'string' && refAllowedTypes.has(b.type)) ||
            (Array.isArray(b.type) && b.type.some((t: string) => refAllowedTypes.has(t)))),
      );
    const hasStringAnyOf =
      isAnyOfSchema &&
      schema.anyOf.some(
        (b: unknown) =>
          isPlainObject(b) &&
          (b.type === 'string' || (Array.isArray(b.type) && b.type.includes('string'))),
      );
    const supportsRefOrTemplate =
      key === '$ref'
        ? allowedTypes.length > 0
          ? allowedTypes.some((t: string) => refAllowedTypes.has(t))
          : isAnyOfSchema
            ? hasRefAnyOf
            : !isImplicitObjectSchema
        : allowedTypes.length > 0
          ? allowedTypes.includes('string')
          : isAnyOfSchema
            ? hasStringAnyOf
            : !isImplicitObjectSchema;

    const rawRefOrTemplate = value[key];
    if (
      !supportsRefOrTemplate ||
      Object.keys(value).length !== 1 ||
      Object.getOwnPropertyNames(value).length !== 1 ||
      typeof rawRefOrTemplate !== 'string' ||
      !rawRefOrTemplate.trim()
    ) {
      return `${path} must be a ${allowedTypes.join(' | ') || 'valid'} value or a single non-empty ${key} string`;
    }
    const exprError =
      key === '$ref'
        ? validateReferenceExpression(rawRefOrTemplate)
        : validateTemplateExpression(rawRefOrTemplate);
    if (exprError) {
      return `${path}: ${exprError}`;
    }
    return null;
  }

  if (Array.isArray(schema.type)) {
    if (allowedTypes.length === 0) return null;
    if (typeof value === 'string' && allowedTypes.includes('string')) {
      const strErr = validateStringConstraints(value, schema, path);
      if (strErr) return strErr;
    }
    const branchErrors: string[] = [];
    for (const singleType of allowedTypes) {
      const err = validateSchemaValue(value, { ...schema, type: singleType }, path, mode, options);
      if (err === null) return null;
      branchErrors.push(err);
    }
    return branchErrors.length === 1
      ? branchErrors[0]!
      : `${path} must match type ${allowedTypes.join(' | ')}`;
  }

  const isObjectSchema =
    schema.type === 'object' ||
    (!schema.type &&
      (Array.isArray(schema.required) ||
        isPlainObject(schema.properties) ||
        typeof schema.maxProperties === 'number' ||
        typeof schema.minProperties === 'number' ||
        schema.additionalProperties !== undefined));

  if (isObjectSchema) {
    if (!isPlainObject(value)) return `${path} must be an object`;
    const propCount = Object.keys(value).length;
    if (typeof schema.minProperties === 'number' && propCount < schema.minProperties) {
      return `${path} must have at least ${schema.minProperties} properties`;
    }
    if (typeof schema.maxProperties === 'number' && propCount > schema.maxProperties) {
      return `${path} exceeds maxProperties of ${schema.maxProperties}`;
    }
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    for (const required of schema.required || []) {
      const propSchema = Object.hasOwn(properties, required) ? properties[required] : undefined;
      if (
        !Object.hasOwn(value, required) ||
        value[required] === undefined ||
        (value[required] === null && !schemaAllowsNull(propSchema))
      ) {
        return `${path} is missing required argument '${required}'`;
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (!Object.hasOwn(properties, key)) {
        if (schema.additionalProperties === false) {
          return `${path}.${key} is an additional property`;
        }
        if (isPlainObject(schema.additionalProperties)) {
          const error = validateSchemaValue(
            child,
            schema.additionalProperties,
            `${path}.${key}`,
            mode,
            options,
          );
          if (error) return error;
        } else {
          const error = validateSchemaValue(child, {}, `${path}.${key}`, mode, options);
          if (error) return error;
        }
      } else {
        const propSchema = properties[key];
        if (isPlainObject(propSchema)) {
          const error = validateSchemaValue(child, propSchema, `${path}.${key}`, mode, options);
          if (error) return error;
        }
      }
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) return `${path} must be an array`;
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return `${path} must contain at least ${schema.minItems} items`;
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return `${path} must contain at most ${schema.maxItems} items`;
    }
    const itemSchema = isPlainObject(schema.items) ? schema.items : {};
    for (const [index, item] of value.entries()) {
      const error = validateSchemaValue(item, itemSchema, `${path}[${index}]`, mode, options);
      if (error) return error;
    }
  } else if (schema.type === 'integer') {
    if (!Number.isInteger(value)) return `${path} must be an integer`;
  } else if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return `${path} must be a number`;
  } else if (schema.type === 'null') {
    if (value !== null) return `${path} must be null`;
  } else if (schema.type && typeof value !== schema.type) {
    return `${path} must be a ${schema.type}`;
  } else if (!schema.type) {
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) {
        const error = validateSchemaValue(item, {}, `${path}[${index}]`, mode, options);
        if (error) return error;
      }
    } else if (isPlainObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        const error = validateSchemaValue(child, {}, `${path}.${key}`, mode, options);
        if (error) return error;
      }
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const branchErrors: string[] = [];
    let matched = false;
    for (const branch of schema.anyOf) {
      if (!isPlainObject(branch)) continue;
      const err = validateSchemaValue(value, branch, path, mode, options);
      if (err === null) {
        matched = true;
        break;
      }
      branchErrors.push(err);
    }
    if (!matched) {
      const reqOptions = schema.anyOf.flatMap((b: unknown) =>
        isPlainObject(b) && Array.isArray(b.required) ? b.required : [],
      );
      if (reqOptions.length > 0) {
        return `${path} requires at least one of: ${reqOptions.join(' or ')}`;
      }
      return branchErrors[0] ?? `${path} does not match any allowed schema`;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((entry: unknown) => sameConstValue(value, entry))) {
    return `${path} must match an allowed value`;
  }

  if (typeof value === 'string') {
    const strErr = validateStringConstraints(value, schema, path);
    if (strErr) return strErr;
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      return `${path} is below minimum`;
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      return `${path} is above maximum`;
    }
  }

  if (isPlainObject(schema.not) && validateSchemaValue(value, schema.not, path, mode, options) === null) {
    return `${path} violates forbidden schema combination`;
  }

  return null;
}
