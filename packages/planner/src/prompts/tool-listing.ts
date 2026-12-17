import { isExternalToolName, type ToolDefinition } from '@wap/tool-schemas';

type Schema = Record<string, any>;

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

export function sanitizeExternalSchemaForPrompt(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): any {
  if (depth > 20 || value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return {};
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeExternalSchemaForPrompt(item, depth + 1, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if ((k === 'description' || k === 'title') && typeof v === 'string') {
      out[k] = sanitizeExternalPromptText(v, 300);
    } else {
      out[k] = sanitizeExternalSchemaForPrompt(v, depth + 1, seen);
    }
  }
  return out;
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
  const required = new Set<string>(tool.inputSchema.required ?? []);
  const args = Object.entries<Schema>(tool.inputSchema.properties ?? {})
    .map(([name, schema]) => argument(name, schema, required.has(name), isExternal));
  return `- ${tool.name} (${tool.sideEffect}, risk: ${tool.riskLevel}): ${description}\n  args: ${args.join('; ')}\n  ${returns(tool.outputSchema)}`;
}

export const COMPACT_LEGEND = 'Arguments marked * are required; a tool accepts only the arguments listed for it.';
