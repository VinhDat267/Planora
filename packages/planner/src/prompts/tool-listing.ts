import { isExternalToolName, isUnsafeObjectKey, type ToolDefinition } from '@wap/tool-schemas';

type Schema = Record<string, any>;

const MAX_SCHEMA_DESC_LEN = 300;
const MAX_SCHEMA_VALUE_LEN = 128;
const MAX_SCHEMA_EXAMPLES = 3;

export function sanitizeExternalPromptText(raw: unknown, maxLength = 300): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/<\/?[a-zA-Z_][^>]*>/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function isStrippedSchemaMetadataKey(key: string): boolean {
  return key === '$comment' || key.toLowerCase().startsWith('x-');
}

function sanitizeExternalDataValue(
  value: unknown,
  maxLength = MAX_SCHEMA_VALUE_LEN,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === 'string') {
    return sanitizeExternalPromptText(value, maxLength);
  }
  if (depth > 20 || value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return Array.isArray(value) ? [] : {};
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeExternalDataValue(item, maxLength, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [rawKey, v] of Object.entries(value as Record<string, unknown>)) {
      if (isUnsafeObjectKey(rawKey)) continue;
      const cleanKey = sanitizeExternalPromptText(rawKey, maxLength);
      if (!cleanKey || isUnsafeObjectKey(cleanKey)) continue;
      out[cleanKey] = sanitizeExternalDataValue(v, maxLength, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeExternalSchemaForPrompt(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): any {
  if (typeof value === 'string') {
    return sanitizeExternalPromptText(value, MAX_SCHEMA_VALUE_LEN);
  }
  if (depth > 20 || value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return Array.isArray(value) ? [] : {};
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeExternalSchemaForPrompt(item, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isUnsafeObjectKey(k) || isStrippedSchemaMetadataKey(k)) {
        continue;
      }
      if (k === 'description' || k === 'title') {
        out[k] =
          typeof v === 'string'
            ? sanitizeExternalPromptText(v, MAX_SCHEMA_DESC_LEN)
            : sanitizeExternalSchemaForPrompt(v, depth + 1, seen);
        continue;
      }
      if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
        const sanitizedProps: Record<string, unknown> = {};
        for (const [propKey, propSchema] of Object.entries(v as Record<string, unknown>)) {
          if (isUnsafeObjectKey(propKey)) continue;
          const cleanPropKey = sanitizeExternalPromptText(propKey, MAX_SCHEMA_VALUE_LEN);
          if (!cleanPropKey || isUnsafeObjectKey(cleanPropKey)) continue;
          sanitizedProps[cleanPropKey] = sanitizeExternalSchemaForPrompt(propSchema, depth + 1, seen);
        }
        out[k] = sanitizedProps;
        continue;
      }
      if (k === 'required' && Array.isArray(v)) {
        out[k] = v
          .filter((item): item is string => typeof item === 'string')
          .map((item) => sanitizeExternalPromptText(item, MAX_SCHEMA_VALUE_LEN))
          .filter((item) => item.length > 0 && !isUnsafeObjectKey(item));
        continue;
      }
      if (k === 'examples') {
        out[k] = Array.isArray(v)
          ? v
              .slice(0, MAX_SCHEMA_EXAMPLES)
              .map((item) => sanitizeExternalDataValue(item, MAX_SCHEMA_VALUE_LEN, depth + 1, seen))
          : sanitizeExternalDataValue(v, MAX_SCHEMA_VALUE_LEN, depth + 1, seen);
        continue;
      }
      if (k === 'example' || k === 'default' || k === 'const' || k === 'enum') {
        out[k] = sanitizeExternalDataValue(v, MAX_SCHEMA_VALUE_LEN, depth + 1, seen);
        continue;
      }
      if (k === 'pattern' || k === 'format') {
        out[k] =
          typeof v === 'string'
            ? sanitizeExternalPromptText(v, MAX_SCHEMA_VALUE_LEN)
            : sanitizeExternalSchemaForPrompt(v, depth + 1, seen);
        continue;
      }
      const cleanKey = sanitizeExternalPromptText(k, MAX_SCHEMA_VALUE_LEN);
      if (!cleanKey || isUnsafeObjectKey(cleanKey)) continue;
      out[cleanKey] = sanitizeExternalSchemaForPrompt(v, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function typeOf(schema: Schema): string {
  if (schema.type === 'array') return `${schema.items?.type ?? 'any'}[]`;
  const bounds = [
    schema.minimum !== undefined ? `≥${schema.minimum}` : '',
    schema.maximum !== undefined ? `≤${schema.maximum}` : '',
  ].filter(Boolean).join(' ');
  return bounds ? `${schema.type} ${bounds}` : String(schema.type ?? 'any');
}

function argument(name: string, schema: Schema, required: boolean, isExternal: boolean): string {
  const resource = schema['x-resource'];
  const field = schema['x-resource-field'];
  const tag = resource ? ` [x-resource: ${resource}${field ? `.${field}` : ''}]` : '';
  const desc = isExternal ? sanitizeExternalPromptText(schema.description, 300) : schema.description;
  // A resource tag already says what the value is; other arguments keep their hint.
  const hint = !resource && desc ? ` — ${desc}` : '';
  return `${name}${required ? '*' : ''} ${typeOf(schema)}${tag}${hint}`;
}

function returns(schema: Schema): string {
  const list = schema.type === 'array';
  const fields = Object.keys((list ? schema.items : schema)?.properties ?? {});
  return `returns ${list ? 'list of ' : ''}{ ${fields.join(', ')} }`;
}

/**
 * One tool as a signature instead of two JSON schemas: the same argument names,
 * types, required markers, resource tags and returned fields in about half the text.
 */
export function describeToolCompact(tool: ToolDefinition): string {
  const isExternal = isExternalToolName(tool.name, tool.service);
  const description = isExternal ? sanitizeExternalPromptText(tool.description, 300) : tool.description;
  const inputSchema: Schema = isExternal
    ? sanitizeExternalSchemaForPrompt(tool.inputSchema)
    : tool.inputSchema;
  const outputSchema: Schema = isExternal
    ? sanitizeExternalSchemaForPrompt(tool.outputSchema)
    : tool.outputSchema;
  const required = new Set<string>(Array.isArray(inputSchema?.required) ? inputSchema.required : []);
  const args = Object.entries<Schema>(inputSchema?.properties ?? {})
    .map(([name, schema]) => argument(name, schema, required.has(name), isExternal));
  return `- ${tool.name} (${tool.sideEffect}, risk: ${tool.riskLevel}): ${description}\n  args: ${args.join('; ')}\n  ${returns(outputSchema)}`;
}

export const COMPACT_LEGEND = 'Arguments marked * are required; a tool accepts only the arguments listed for it.';
