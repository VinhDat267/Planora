import type { GenericConnectionBinding, ServicePlugin } from './plugin.js';
import { isPlainObject, isUnsafeObjectKey } from './schema-value.js';
import type { ScheduleRecurrence, Weekday } from './types.js';

export interface GenericDigestSourceEntry {
  pluginId: string;
  binding: GenericConnectionBinding;
  params: Record<string, unknown>;
}

export interface GenericDigestConfigV1 {
  version: 1;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  sources: GenericDigestSourceEntry[];
  destination: {
    pluginId: string;
    binding: GenericConnectionBinding;
    target: Record<string, unknown>;
  };
  includeAiSummary: boolean;
  focus?: string;
  configHash: string;
}

export type DigestInput = Omit<GenericDigestConfigV1, 'configHash'>;

export type GenericDigestCandidate =
  | { kind: 'digest'; canAutoDigest: true; config: GenericDigestConfigV1; configHash: string }
  | { kind: 'digest'; canAutoDigest: false; disabledReason: string };

export interface DeliveryReceipt {
  externalId: string;
  permalink?: string;
}

export type GenericDigestValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export type DigestPluginLookup =
  | ReadonlyMap<string, ServicePlugin>
  | ReadonlyArray<ServicePlugin>
  | Record<string, ServicePlugin>;

export interface ValidateGenericDigestOptions {
  plugins?: DigestPluginLookup;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const EXTERNAL_PLUGIN_ID_RE = /^(?:external|ext[.:])/i;
const CONTROL_OR_SPACE_RE = /[\u0000-\u0020\u007F]/;

const ROOT_KEYS = new Set([
  'version',
  'workspaceMode',
  'workspaceId',
  'sources',
  'destination',
  'includeAiSummary',
  'focus',
]);
const SOURCE_KEYS = new Set(['pluginId', 'binding', 'params']);
const DESTINATION_KEYS = new Set(['pluginId', 'binding', 'target']);
const BINDING_ALLOWED_KEYS = new Set([
  'pluginId',
  'bindingKey',
  'credentialId',
  'identityVersion',
  'endpointOrigin',
  'authConfigHash',
  'scopeHash',
  'policyVersion',
  'definitionHashes',
  'metadata',
]);
const ONCE_KEYS = new Set(['type', 'date', 'time']);
const DAILY_KEYS = new Set(['type', 'time']);
const WEEKLY_KEYS = new Set(['type', 'time', 'days']);

function defineOwnSafe(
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

function fail<T>(error: string): GenericDigestValidationResult<T> {
  return { ok: false, error };
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
): string | null {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (isUnsafeObjectKey(key)) {
      return `${path} contains unsafe key '${key}'`;
    }
    if (!allowed.has(key)) {
      return `${path} contains unexpected field '${key}'`;
    }
  }
  return null;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isNonEmptyCleanString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim() === value;
}

function validateAndCanonicalizeJson(
  value: unknown,
  path: string,
  seen: WeakSet<object>,
): GenericDigestValidationResult<unknown> {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return fail(`${path} must be a finite JSON number`);
    }
    return { ok: true, value: Object.is(value, -0) ? 0 : value };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return fail(`${path} contains a circular reference`);
    }
    seen.add(value);
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) {
        seen.delete(value);
        return fail(`${path}[${i}] cannot be a sparse array hole`);
      }
      const itemRes = validateAndCanonicalizeJson(value[i], `${path}[${i}]`, seen);
      if (!itemRes.ok) {
        seen.delete(value);
        return itemRes;
      }
      out.push(itemRes.value);
    }
    seen.delete(value);
    return { ok: true, value: out };
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      return fail(`${path} contains a circular reference`);
    }
    seen.add(value);
    const ownNames = Object.getOwnPropertyNames(value);
    for (const key of ownNames) {
      if (isUnsafeObjectKey(key)) {
        seen.delete(value);
        return fail(`${path} contains unsafe key '${key}'`);
      }
    }
    const keys = Object.keys(value).sort();
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      const childRes = validateAndCanonicalizeJson(value[key], `${path}.${key}`, seen);
      if (!childRes.ok) {
        seen.delete(value);
        return childRes;
      }
      defineOwnSafe(out, key, childRes.value);
    }
    seen.delete(value);
    return { ok: true, value: out };
  }
  return fail(`${path} must be a valid JSON value`);
}

function validateJsonObject(
  value: unknown,
  path: string,
): GenericDigestValidationResult<Record<string, unknown>> {
  if (!isPlainObject(value)) {
    return fail(`${path} must be a plain JSON object`);
  }
  const res = validateAndCanonicalizeJson(value, path, new WeakSet());
  if (!res.ok) return res;
  return { ok: true, value: res.value as Record<string, unknown> };
}

/**
 * Recursively sorts plain-object keys using locale-independent UTF-16 code-unit
 * order and normalizes `-0` to `0` while preserving array order.
 */
export function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Value contains a non-finite number');
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (isPlainObject(value)) {
    for (const key of Object.getOwnPropertyNames(value)) {
      if (isUnsafeObjectKey(key)) {
        throw new TypeError(`Value contains unsafe key '${key}'`);
      }
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      defineOwnSafe(out, key, canonicalizeJsonValue(value[key]));
    }
    return out;
  }
  throw new TypeError('Value is not valid JSON');
}

function isValidCalendarDate(value: unknown): value is string {
  const match = typeof value === 'string' ? DATE_RE.exec(value) : null;
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Validates and normalizes a schedule recurrence (`once`, `daily`, or `weekly`).
 * Weekly `days` are deduplicated and sorted ascending.
 */
export function normalizeDigestRecurrence(
  raw: unknown,
): GenericDigestValidationResult<ScheduleRecurrence> {
  if (!isPlainObject(raw)) {
    return fail('recurrence must be a plain object');
  }
  const time = raw.time;
  if (typeof time !== 'string' || !TIME_RE.test(time)) {
    return fail('recurrence.time must be HH:mm in 24-hour time, from 00:00 to 23:59');
  }
  switch (raw.type) {
    case 'once': {
      const keyErr = checkAllowedKeys(raw, ONCE_KEYS, 'recurrence');
      if (keyErr) return fail(keyErr);
      if (!isValidCalendarDate(raw.date)) {
        return fail('recurrence.date must be a real date written YYYY-MM-DD');
      }
      return { ok: true, value: { date: raw.date, time, type: 'once' } };
    }
    case 'daily': {
      const keyErr = checkAllowedKeys(raw, DAILY_KEYS, 'recurrence');
      if (keyErr) return fail(keyErr);
      return { ok: true, value: { time, type: 'daily' } };
    }
    case 'weekly': {
      const keyErr = checkAllowedKeys(raw, WEEKLY_KEYS, 'recurrence');
      if (keyErr) return fail(keyErr);
      const rawDays = raw.days;
      if (!Array.isArray(rawDays) || rawDays.length === 0) {
        return fail('recurrence.days must be a non-empty array of integers from 1 to 7');
      }
      for (let i = 0; i < rawDays.length; i++) {
        if (!(i in rawDays)) {
          return fail('recurrence.days cannot contain sparse array holes');
        }
        const d = rawDays[i];
        if (typeof d !== 'number' || !Number.isInteger(d) || d < 1 || d > 7) {
          return fail('recurrence.days must be a non-empty array of integers from 1 to 7');
        }
      }
      const days = [...new Set(rawDays)].sort((a, b) => a - b) as Weekday[];
      return { ok: true, value: { days, time, type: 'weekly' } };
    }
    default:
      return fail("recurrence.type must be 'once', 'daily', or 'weekly'");
  }
}

function lookupPlugin(
  plugins: DigestPluginLookup | undefined,
  pluginId: string,
): ServicePlugin | undefined {
  if (!plugins) return undefined;
  if (plugins instanceof Map) {
    return plugins.get(pluginId);
  }
  if (Array.isArray(plugins)) {
    return plugins.find((p) => p.id === pluginId);
  }
  const record = plugins as Record<string, ServicePlugin>;
  return Object.hasOwn(record, pluginId) ? record[pluginId] : undefined;
}

function validatePluginId(value: unknown, path: string): GenericDigestValidationResult<string> {
  if (!isNonEmptyCleanString(value) || CONTROL_OR_SPACE_RE.test(value)) {
    return fail(`${path}.pluginId must be a non-empty identifier without whitespace`);
  }
  if (EXTERNAL_PLUGIN_ID_RE.test(value)) {
    return fail(`${path}.pluginId '${value}' is external and not allowed in generic digest`);
  }
  return { ok: true, value };
}

function validateNativeBinding(
  raw: unknown,
  expectedPluginId: string,
  path: string,
): GenericDigestValidationResult<GenericConnectionBinding> {
  if (!isPlainObject(raw)) {
    return fail(`${path} must be a plain object`);
  }
  if (Object.hasOwn(raw, 'connectorId') || Object.hasOwn(raw, 'credentialBinding')) {
    return fail(`${path} cannot contain external connector binding fields`);
  }
  const keyErr = checkAllowedKeys(raw, BINDING_ALLOWED_KEYS, path);
  if (keyErr) return fail(keyErr);

  if (typeof raw.pluginId !== 'string' || raw.pluginId !== expectedPluginId) {
    return fail(`${path}.pluginId must match '${expectedPluginId}'`);
  }
  if (!isNonEmptyCleanString(raw.bindingKey) || raw.bindingKey.startsWith('ext:')) {
    return fail(`${path}.bindingKey must be a native binding key`);
  }
  const exact = `native:${expectedPluginId}`;
  const scopedPrefix = `native:${expectedPluginId}:`;
  const validKey =
    raw.bindingKey === exact ||
    (raw.bindingKey.startsWith(scopedPrefix) && raw.bindingKey.length > scopedPrefix.length);
  if (!validKey) {
    return fail(`${path}.bindingKey must be '${exact}' or '${scopedPrefix}<scope>'`);
  }
  if (!isNonEmptyCleanString(raw.credentialId)) {
    return fail(`${path}.credentialId must be a non-empty string`);
  }
  if (!isPositiveSafeInteger(raw.identityVersion)) {
    return fail(`${path}.identityVersion must be a positive safe integer`);
  }

  const normalized: GenericConnectionBinding = {
    bindingKey: raw.bindingKey,
    credentialId: raw.credentialId,
    identityVersion: raw.identityVersion,
    pluginId: raw.pluginId,
  };

  for (const field of ['endpointOrigin', 'authConfigHash', 'scopeHash'] as const) {
    if (Object.hasOwn(raw, field) && raw[field] !== undefined) {
      if (!isNonEmptyCleanString(raw[field])) {
        return fail(`${path}.${field} must be a non-empty string`);
      }
      defineOwnSafe(normalized as unknown as Record<string, unknown>, field, raw[field]);
    }
  }

  if (Object.hasOwn(raw, 'policyVersion') && raw.policyVersion !== undefined) {
    if (!isPositiveSafeInteger(raw.policyVersion)) {
      return fail(`${path}.policyVersion must be a positive safe integer`);
    }
    normalized.policyVersion = raw.policyVersion;
  }

  if (Object.hasOwn(raw, 'definitionHashes') && raw.definitionHashes !== undefined) {
    if (!isPlainObject(raw.definitionHashes)) {
      return fail(`${path}.definitionHashes must be a plain object`);
    }
    const hashes: Record<string, string> = {};
    for (const key of Object.getOwnPropertyNames(raw.definitionHashes)) {
      if (isUnsafeObjectKey(key)) {
        return fail(`${path}.definitionHashes contains unsafe key '${key}'`);
      }
    }
    for (const key of Object.keys(raw.definitionHashes).sort()) {
      const entry = raw.definitionHashes[key];
      if (!isNonEmptyCleanString(entry)) {
        return fail(`${path}.definitionHashes.${key} must be a non-empty string`);
      }
      defineOwnSafe(hashes, key, entry);
    }
    normalized.definitionHashes = hashes;
  }

  if (Object.hasOwn(raw, 'metadata') && raw.metadata !== undefined) {
    const metaRes = validateJsonObject(raw.metadata, `${path}.metadata`);
    if (!metaRes.ok) return metaRes;
    normalized.metadata = metaRes.value;
  }

  return {
    ok: true,
    value: canonicalizeJsonValue(normalized) as GenericConnectionBinding,
  };
}

function normalizeAndValidatePayload(
  raw: unknown,
  path: string,
  normalize?: (value: Record<string, unknown>) => Record<string, unknown>,
  validate?: (value: Record<string, unknown>) => string | null,
): GenericDigestValidationResult<Record<string, unknown>> {
  const initialRes = validateJsonObject(raw, path);
  if (!initialRes.ok) return initialRes;

  let current = initialRes.value;
  if (typeof normalize === 'function') {
    let normalizedOut: unknown;
    try {
      normalizedOut = normalize(current);
    } catch (err) {
      return fail(`${path} normalization failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const revalidated = validateJsonObject(normalizedOut, path);
    if (!revalidated.ok) return revalidated;
    current = revalidated.value;
  }

  if (typeof validate === 'function') {
    let error: string | null;
    try {
      error = validate(current);
    } catch (err) {
      return fail(`${path} validation failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (error !== null && error !== undefined) {
      return fail(typeof error === 'string' && error.trim() ? error : `${path} is invalid`);
    }
  }

  return { ok: true, value: current };
}

function validateDigestInputInternal(
  raw: unknown,
  options: ValidateGenericDigestOptions | undefined,
  allowConfigHash: boolean,
): GenericDigestValidationResult<{ input: DigestInput; configHash?: string }> {
  if (!isPlainObject(raw)) {
    return fail('Digest config must be a plain object');
  }
  const allowedRoot = allowConfigHash ? new Set([...ROOT_KEYS, 'configHash']) : ROOT_KEYS;
  const rootKeyErr = checkAllowedKeys(raw, allowedRoot, 'config');
  if (rootKeyErr) return fail(rootKeyErr);

  let configHash: string | undefined;
  if (allowConfigHash) {
    if (typeof raw.configHash !== 'string' || !HEX_SHA256_RE.test(raw.configHash)) {
      return fail('config.configHash must be a 64-character lowercase hex SHA-256 string');
    }
    configHash = raw.configHash;
  }

  if (raw.version !== 1) {
    return fail('config.version must be 1');
  }

  if (raw.workspaceMode !== 'personal' && raw.workspaceMode !== 'organization') {
    return fail("config.workspaceMode must be 'personal' or 'organization'");
  }
  const workspaceMode: 'personal' | 'organization' = raw.workspaceMode;

  let workspaceId: string | null;
  if (workspaceMode === 'personal') {
    if (raw.workspaceId !== null) {
      return fail('config.workspaceId must be null when workspaceMode is personal');
    }
    workspaceId = null;
  } else {
    if (typeof raw.workspaceId !== 'string' || !UUID_RE.test(raw.workspaceId)) {
      return fail('config.workspaceId must be a valid UUID when workspaceMode is organization');
    }
    workspaceId = raw.workspaceId.toLowerCase();
  }

  if (typeof raw.includeAiSummary !== 'boolean') {
    return fail('config.includeAiSummary must be a boolean');
  }

  let focus: string | undefined;
  if (Object.hasOwn(raw, 'focus') && raw.focus !== undefined) {
    if (typeof raw.focus !== 'string') {
      return fail('config.focus must be a string');
    }
    const trimmed = raw.focus.trim();
    if (trimmed.length > 0) {
      focus = trimmed;
    }
  }

  if (!Array.isArray(raw.sources) || raw.sources.length === 0) {
    return fail('config.sources must be a non-empty array');
  }

  const plugins = options?.plugins;
  const sources: GenericDigestSourceEntry[] = [];
  for (let i = 0; i < raw.sources.length; i++) {
    const entryPath = `config.sources[${i}]`;
    const entry = raw.sources[i];
    if (!isPlainObject(entry)) {
      return fail(`${entryPath} must be a plain object`);
    }
    const entryKeyErr = checkAllowedKeys(entry, SOURCE_KEYS, entryPath);
    if (entryKeyErr) return fail(entryKeyErr);

    const pluginIdRes = validatePluginId(entry.pluginId, entryPath);
    if (!pluginIdRes.ok) return pluginIdRes;
    const pluginId = pluginIdRes.value;

    const bindingRes = validateNativeBinding(entry.binding, pluginId, `${entryPath}.binding`);
    if (!bindingRes.ok) return bindingRes;

    let plugin: ServicePlugin | undefined;
    if (plugins !== undefined) {
      plugin = lookupPlugin(plugins, pluginId);
      if (!plugin) {
        return fail(`Unknown source plugin '${pluginId}'`);
      }
      if (plugin.id !== pluginId) {
        return fail(`Source plugin id mismatch for '${pluginId}'`);
      }
      if (plugin.kind === 'external') {
        return fail(`External plugin '${pluginId}' cannot be used as a generic digest source`);
      }
      if (!plugin.digestSource || typeof plugin.digestSource.readItems !== 'function') {
        return fail(`Plugin '${pluginId}' does not provide digestSource capability`);
      }
      const supportedModes = plugin.digestSource.supportedWorkspaceModes;
      if (supportedModes && !supportedModes.includes(workspaceMode)) {
        return fail(`Source plugin '${pluginId}' does not support workspaceMode '${workspaceMode}'`);
      }
    }

    const paramsRes = normalizeAndValidatePayload(
      entry.params,
      `${entryPath}.params`,
      plugin?.digestSource?.normalizeParams,
      plugin?.digestSource?.validateParams,
    );
    if (!paramsRes.ok) return paramsRes;

    sources.push({
      binding: bindingRes.value,
      params: paramsRes.value,
      pluginId,
    });
  }

  if (!isPlainObject(raw.destination)) {
    return fail('config.destination must be a plain object');
  }
  const destKeyErr = checkAllowedKeys(raw.destination, DESTINATION_KEYS, 'config.destination');
  if (destKeyErr) return fail(destKeyErr);

  const destPluginIdRes = validatePluginId(raw.destination.pluginId, 'config.destination');
  if (!destPluginIdRes.ok) return destPluginIdRes;
  const destPluginId = destPluginIdRes.value;

  const destBindingRes = validateNativeBinding(
    raw.destination.binding,
    destPluginId,
    'config.destination.binding',
  );
  if (!destBindingRes.ok) return destBindingRes;

  let destPlugin: ServicePlugin | undefined;
  if (plugins !== undefined) {
    destPlugin = lookupPlugin(plugins, destPluginId);
    if (!destPlugin) {
      return fail(`Unknown destination plugin '${destPluginId}'`);
    }
    if (destPlugin.id !== destPluginId) {
      return fail(`Destination plugin id mismatch for '${destPluginId}'`);
    }
    if (destPlugin.kind === 'external') {
      return fail(`External plugin '${destPluginId}' cannot be used as a generic digest destination`);
    }
    if (!destPlugin.digestDestination || typeof destPlugin.digestDestination.deliver !== 'function') {
      return fail(`Plugin '${destPluginId}' does not provide digestDestination capability`);
    }
    const supportedModes = destPlugin.digestDestination.supportedWorkspaceModes;
    if (supportedModes && !supportedModes.includes(workspaceMode)) {
      return fail(`Destination plugin '${destPluginId}' does not support workspaceMode '${workspaceMode}'`);
    }
  }

  const targetRes = normalizeAndValidatePayload(
    raw.destination.target,
    'config.destination.target',
    destPlugin?.digestDestination?.normalizeTarget,
    destPlugin?.digestDestination?.validateTarget,
  );
  if (!targetRes.ok) return targetRes;

  const normalizedInput: DigestInput = {
    destination: {
      binding: destBindingRes.value,
      pluginId: destPluginId,
      target: targetRes.value,
    },
    ...(focus !== undefined ? { focus } : {}),
    includeAiSummary: raw.includeAiSummary,
    sources,
    version: 1,
    workspaceId,
    workspaceMode,
  };

  return {
    ok: true,
    value: {
      input: canonicalizeJsonValue(normalizedInput) as DigestInput,
      ...(configHash !== undefined ? { configHash } : {}),
    },
  };
}

/**
 * Pure validator and normalizer for `DigestInput` (without root `configHash`).
 * Strictly whitelists fields, blocks external plugins, preserves source order,
 * and applies optional plugin `normalizeParams`/`validateParams` and
 * `normalizeTarget`/`validateTarget` callbacks when `options.plugins` is supplied.
 */
export function validateGenericDigestInput(
  raw: unknown,
  options?: ValidateGenericDigestOptions,
): GenericDigestValidationResult<DigestInput> {
  const res = validateDigestInputInternal(raw, options, false);
  if (!res.ok) return res;
  return { ok: true, value: res.value.input };
}

/**
 * Pure validator and normalizer for a stored `GenericDigestConfigV1` including
 * its 64-character lowercase hex SHA-256 `configHash`.
 */
export function validateGenericDigestConfigV1(
  raw: unknown,
  options?: ValidateGenericDigestOptions,
): GenericDigestValidationResult<GenericDigestConfigV1> {
  const res = validateDigestInputInternal(raw, options, true);
  if (!res.ok) return res;
  const full: GenericDigestConfigV1 = {
    configHash: res.value.configHash!,
    ...res.value.input,
  };
  return { ok: true, value: canonicalizeJsonValue(full) as GenericDigestConfigV1 };
}
