import { isPlainObject, isUnsafeObjectKey, validateReferenceExpression } from '@wap/tool-schemas';
import type { StepOutputs } from './types.js';

function preDispatchRefError(message: string): Error {
  const err: any = new Error(message);
  err.category = 'VALIDATION';
  err.details = { requestSent: false };
  return err;
}

function assertSafeObjectKeys(value: unknown, path: string): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafeObjectKeys(item, `${path}[${index}]`));
    return;
  }
  if (!isPlainObject(value)) {
    throw preDispatchRefError(`${path} must be a plain object`);
  }
  for (const ownKey of Object.getOwnPropertyNames(value)) {
    if (isUnsafeObjectKey(ownKey)) {
      throw preDispatchRefError(`${path} contains unsafe key '${ownKey}'`);
    }
  }
  for (const [key, child] of Object.entries(value)) {
    assertSafeObjectKeys(child, `${path}.${key}`);
  }
}

/**
 * Resolve a reference expression like 'step_1.output.id' against stepOutputs map.
 */
export function resolveRef(ref: string, stepOutputs: StepOutputs): any {
  const refError = validateReferenceExpression(ref);
  if (refError) {
    throw preDispatchRefError(refError);
  }

  const trimmed = ref.trim();
  const dotIndex = trimmed.indexOf('.');
  const stepId = dotIndex === -1 ? trimmed : trimmed.slice(0, dotIndex);
  const path = dotIndex === -1 ? '' : trimmed.slice(dotIndex + 1);

  if (!stepOutputs.has(stepId)) {
    throw preDispatchRefError(`Referenced step '${stepId}' output not found`);
  }

  const stepData = stepOutputs.get(stepId);

  if (!path) {
    assertSafeObjectKeys(stepData, stepId);
    return stepData;
  }

  // Handle both wrapped { output: ... } and direct step output objects using own properties only.
  let current: any =
    stepData !== null && typeof stepData === 'object' && Object.hasOwn(stepData, 'output')
      ? stepData
      : { output: stepData };

  const normalizedPath = path.replace(/\[(\d+)\]/g, '.$1');
  const parts = normalizedPath.split('.');
  for (const part of parts) {
    if (isUnsafeObjectKey(part)) {
      throw preDispatchRefError(`Reference '${trimmed}' uses forbidden key '${part}'`);
    }
    if (
      current === null ||
      current === undefined ||
      typeof current !== 'object' ||
      (Array.isArray(current) && !/^\d+$/.test(part)) ||
      !Object.hasOwn(current, part) ||
      current[part] === undefined
    ) {
      throw preDispatchRefError(`Property '${path}' not found on step '${stepId}'`);
    }
    current = current[part];
  }

  assertSafeObjectKeys(current, `${stepId}.${path}`);
  return current;
}

const LABEL_FIELDS = ['title', 'name', 'summary', 'subject', 'text'] as const;

function readableLine(item: Record<string, any>): string | null {
  const label = LABEL_FIELDS.map((field) => (Object.hasOwn(item, field) ? item[field] : undefined)).find(
    (value) => typeof value === 'string' && value.trim(),
  ) as string | undefined;
  const key = Object.hasOwn(item, 'key') && typeof item.key === 'string' && item.key.trim() ? item.key.trim() : undefined;
  if (!label && !key) return null;
  const status = Object.hasOwn(item, 'status') && typeof item.status === 'string' && item.status.trim() ? ` (${item.status.trim()})` : '';
  const url = Object.hasOwn(item, 'url') && typeof item.url === 'string' && item.url.trim() ? ` – ${item.url.trim()}` : '';
  const head = key && label ? `[${key}] ${label.trim()}` : (label ?? key)!.trim();
  return `${head}${status}${url}`;
}

/** Text form of a referenced value: arrays of records become one line per item, never "[object Object]". */
function formatTemplateValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return '(không có mục nào)';
    if (value.every((item) => item === null || typeof item !== 'object')) {
      return value.map((item) => formatTemplateValue(item)).join(', ');
    }
    return value
      .map((item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? `- ${readableLine(item as Record<string, any>) ?? JSON.stringify(item)}`
          : `- ${formatTemplateValue(item)}`,
      )
      .join('\n');
  }
  return readableLine(value as Record<string, any>) ?? JSON.stringify(value);
}

/**
 * A top-level `$ref` that resolves to an array/object for a parameter the tool declares as a string
 * is rendered as text (same format as `$template`) instead of reaching the adapter as structured data.
 */
export function coerceStringParams(
  rawArgs: Record<string, any>,
  resolvedArgs: Record<string, any>,
  inputSchema?: { properties?: Record<string, any> },
): Record<string, any> {
  const properties = inputSchema?.properties;
  if (!properties) return resolvedArgs;
  let result = resolvedArgs;
  for (const [key, raw] of Object.entries(rawArgs ?? {})) {
    if (isUnsafeObjectKey(key) || !Object.hasOwn(properties, key)) continue;
    const value = Object.hasOwn(resolvedArgs, key) ? resolvedArgs[key] : undefined;
    const isRef =
      isPlainObject(raw) &&
      Object.hasOwn(raw, '$ref') &&
      typeof raw.$ref === 'string' &&
      Object.keys(raw).length === 1;
    const propSchema = properties[key];
    if (!isRef || !propSchema) continue;
    const types: string[] = Array.isArray(propSchema.type)
      ? propSchema.type
      : typeof propSchema.type === 'string'
        ? [propSchema.type]
        : [];
    if (types.length === 0) continue;

    if (types.includes('string')) {
      const nullAllowed = value === null && types.includes('null');
      if (value !== undefined && typeof value !== 'string' && !nullAllowed && !types.includes(typeof value)) {
        if (result === resolvedArgs) result = { ...resolvedArgs };
        result[key] = formatTemplateValue(value);
      }
    } else if (
      (types.includes('integer') || types.includes('number')) &&
      typeof value === 'string' &&
      /^-?\d+(?:\.\d+)?$/.test(value.trim())
    ) {
      const n = Number(value.trim());
      const validNum =
        (types.includes('integer') && Number.isSafeInteger(n)) ||
        (types.includes('number') && Number.isFinite(n));
      if (validNum) {
        if (result === resolvedArgs) result = { ...resolvedArgs };
        result[key] = n;
      }
    }
  }
  return result;
}

/**
 * Resolve string interpolation expressions like 'Task: ${step_1.output.id}'
 */
export function resolveTemplate(template: string, stepOutputs: StepOutputs): string {
  if (template.replace(/\$\{[^}]*\}/g, '').includes('${')) {
    throw preDispatchRefError('Template contains unclosed interpolation');
  }
  return template.replace(/\$\{([^}]*)\}/g, (_match, expr: string) => {
    const trimmed = expr.trim();
    return formatTemplateValue(resolveRef(trimmed, stepOutputs));
  });
}

/**
 * Recursively resolves literals, $ref objects, and $template objects.
 */
export function resolveValue(value: any, stepOutputs: StepOutputs): any {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => resolveValue(item, stepOutputs));
  }

  if (!isPlainObject(value)) {
    throw preDispatchRefError('Step argument object must be a plain object');
  }

  for (const ownKey of Object.getOwnPropertyNames(value)) {
    if (isUnsafeObjectKey(ownKey)) {
      throw preDispatchRefError(`Step arguments contain unsafe key '${ownKey}'`);
    }
  }

  if (Object.hasOwn(value, '$ref') || Object.hasOwn(value, '$template')) {
    const key = Object.hasOwn(value, '$ref') ? '$ref' : '$template';
    const rawExpr = value[key];
    if (
      Object.keys(value).length !== 1 ||
      Object.getOwnPropertyNames(value).length !== 1 ||
      typeof rawExpr !== 'string' ||
      !rawExpr.trim()
    ) {
      throw preDispatchRefError(`Malformed ${key} placeholder object`);
    }
    return key === '$ref'
      ? resolveRef(rawExpr, stepOutputs)
      : resolveTemplate(rawExpr, stepOutputs);
  }

  // Normal object: resolve all properties safely without prototype mutation
  const result: Record<string, any> = {};
  for (const [key, val] of Object.entries(value)) {
    Object.defineProperty(result, key, {
      value: resolveValue(val, stepOutputs),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

/**
 * Resolves all arguments for a step by resolving $ref and $template values
 */
export function resolveArgs(
  rawArgs: Record<string, any>,
  stepOutputs: StepOutputs
): Record<string, any> {
  if (!isPlainObject(rawArgs)) {
    throw preDispatchRefError('Step arguments must be a plain object');
  }
  return resolveValue(rawArgs, stepOutputs) as Record<string, any>;
}
