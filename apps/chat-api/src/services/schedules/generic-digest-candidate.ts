import { createHash } from 'node:crypto';
import {
  canonicalizeJsonValue,
  isPlainObject,
  isUnsafeObjectKey,
  normalizeDigestRecurrence,
  validateGenericDigestInput,
  type DigestInput,
  type DigestPluginLookup,
  type GenericDigestCandidate,
  type GenericDigestConfigV1,
  type ScheduleRecurrence,
} from '@wap/tool-schemas';
import { nextOccurrence } from './next-occurrence.js';

export type { DigestInput, DigestPluginLookup, GenericDigestCandidate };

const MIN_ONCE_LEAD_MS = 60_000;
const MAX_ONCE_LEAD_MS = 365 * 24 * 3_600_000;

function stripRootConfigHash(config: unknown): Record<string, unknown> {
  if (!isPlainObject(config)) {
    throw new Error('Invalid generic digest config: must be a plain object');
  }
  const withoutHash: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(config)) {
    if (key === 'configHash') continue;
    if (isUnsafeObjectKey(key)) {
      throw new Error(`Invalid generic digest config: unsafe key '${key}'`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(config, key);
    if (!descriptor?.enumerable) {
      throw new Error(`Invalid generic digest config: non-enumerable key '${key}'`);
    }
    Object.defineProperty(withoutHash, key, {
      value: (config as Record<string, unknown>)[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return withoutHash;
}

/**
 * Computes the canonical SHA-256 hex digest (64 lowercase chars) over
 * `{ config, recurrence }` after validation, normalization, recursive key
 * sorting, and removal of any root-level `configHash`.
 */
export function digestHash(
  config: DigestInput,
  recurrence: ScheduleRecurrence,
): string {
  const normalizedConfig = validateGenericDigestInput(stripRootConfigHash(config));
  if (!normalizedConfig.ok) {
    throw new Error(`Invalid generic digest config: ${normalizedConfig.error}`);
  }
  const normalizedRecurrence = normalizeDigestRecurrence(recurrence);
  if (!normalizedRecurrence.ok) {
    throw new Error(`Invalid generic digest recurrence: ${normalizedRecurrence.error}`);
  }
  const payload = canonicalizeJsonValue({
    config: normalizedConfig.value,
    recurrence: normalizedRecurrence.value,
  });
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export interface BuildGenericDigestCandidateInput {
  config: DigestInput;
  recurrence: ScheduleRecurrence;
  plugins: DigestPluginLookup;
  now?: Date;
  timeZone: string;
}

/**
 * Validates and normalizes a generic digest configuration against registered
 * native plugins and recurrence rules, returning an auto-digest candidate with
 * matching `config.configHash` and `configHash`, or a fail-closed refusal.
 */
export function buildGenericDigestCandidate(
  input: BuildGenericDigestCandidateInput,
): GenericDigestCandidate {
  const configRes = validateGenericDigestInput(input.config, { plugins: input.plugins });
  if (!configRes.ok) {
    return { kind: 'digest', canAutoDigest: false, disabledReason: configRes.error };
  }
  const recurrenceRes = normalizeDigestRecurrence(input.recurrence);
  if (!recurrenceRes.ok) {
    return { kind: 'digest', canAutoDigest: false, disabledReason: recurrenceRes.error };
  }

  if (typeof input.timeZone !== 'string' || !input.timeZone.trim()) {
    return {
      kind: 'digest',
      canAutoDigest: false,
      disabledReason: 'timeZone must be a valid IANA time zone.',
    };
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: input.timeZone });
  } catch {
    return {
      kind: 'digest',
      canAutoDigest: false,
      disabledReason: `Invalid IANA time zone: ${input.timeZone}`,
    };
  }

  if (recurrenceRes.value.type === 'once') {
    const now = input.now ?? new Date();
    let at: Date | null;
    try {
      at = nextOccurrence(recurrenceRes.value, now, input.timeZone);
    } catch (err) {
      return {
        kind: 'digest',
        canAutoDigest: false,
        disabledReason: `Invalid schedule time or timeZone: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const lead = at ? at.getTime() - now.getTime() : -1;
    if (lead < MIN_ONCE_LEAD_MS) {
      return {
        kind: 'digest',
        canAutoDigest: false,
        disabledReason: 'A one-off time must be at least one minute in the future.',
      };
    }
    if (lead > MAX_ONCE_LEAD_MS) {
      return {
        kind: 'digest',
        canAutoDigest: false,
        disabledReason: 'A one-off time must be within 365 days.',
      };
    }
  }

  const configHash = digestHash(configRes.value, recurrenceRes.value);
  const fullConfig = canonicalizeJsonValue({
    ...configRes.value,
    configHash,
  }) as GenericDigestConfigV1;

  return {
    kind: 'digest',
    canAutoDigest: true,
    config: fullConfig,
    configHash,
  };
}
