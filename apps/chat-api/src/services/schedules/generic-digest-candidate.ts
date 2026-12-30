import { createHash } from 'node:crypto';
import {
  canonicalizeJsonValue,
  isPlainObject,
  isUnsafeObjectKey,
  normalizeDigestRecurrence,
  validateGenericDigestConfigV1,
  validateGenericDigestInput,
  type DigestInput,
  type DigestPluginLookup,
  type GenericConnectionBinding,
  type GenericDigestCandidate,
  type GenericDigestConfigV1,
  type GenericDigestSourceEntry,
  type ScheduleKind,
  type ScheduleRecurrence,
  type ServicePlugin,
} from '@wap/tool-schemas';
import { nextOccurrence } from './next-occurrence.js';

export type { DigestInput, DigestPluginLookup, GenericDigestCandidate };

export const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
export const GENERIC_DIGEST_DISABLED_ON_SERVER =
  'Lịch tổng hợp tự động thế hệ mới (v1) chưa được bật trên máy chủ.';
export const GENERIC_DIGEST_REGISTRY_UNAVAILABLE =
  'Hệ thống plugin cho lịch tổng hợp tự động (v1) chưa sẵn sàng trên máy chủ.';

/**
 * Creation flag only blocks creating NEW V1 digest schedules (or converting a
 * non-V1 schedule into V1). Existing V1 schedules (`existingKind === 'digest'`)
 * remain editable, refreshable, reauthorizable, resumable, runnable, and
 * recoverable even when `createEnabled` is false.
 */
export function canCreateOrMaintainV1(
  createEnabled: boolean,
  existingKind: ScheduleKind | null,
): boolean {
  return createEnabled || existingKind === 'digest';
}

export const MIN_ONCE_LEAD_MS = 60_000;
export const MAX_ONCE_LEAD_MS = 365 * 24 * 3_600_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isGenericDigestCandidate(candidate: unknown): candidate is GenericDigestCandidate {
  return Boolean(
    candidate &&
      typeof candidate === 'object' &&
      'kind' in candidate &&
      (candidate as { kind?: unknown }).kind === 'digest',
  );
}

export function canonicalBindingEquals(
  a: GenericConnectionBinding,
  b: GenericConnectionBinding,
): boolean {
  try {
    return (
      JSON.stringify(canonicalizeJsonValue(a)) ===
      JSON.stringify(canonicalizeJsonValue(b))
    );
  } catch {
    return false;
  }
}

export interface GenericDigestLiveBindingResult {
  ok: true;
  binding: GenericConnectionBinding;
  params?: Record<string, unknown>;
  target?: Record<string, unknown>;
}

export interface GenericDigestLiveBindingDenied {
  ok: false;
  reason: string;
  transient?: true;
}

export type GenericDigestBindingResolution =
  | GenericDigestLiveBindingResult
  | GenericDigestLiveBindingDenied;

export type GenericDigestBindingPurpose = 'select' | 'verify';

export interface GenericDigestSourceBindingContext {
  userId: string;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  plugin: ServicePlugin;
  request: string;
  services: readonly string[];
  purpose?: GenericDigestBindingPurpose;
  existingEntry?: GenericDigestSourceEntry;
  signal?: AbortSignal;
}

export interface GenericDigestDestinationBindingContext {
  userId: string;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  plugin: ServicePlugin;
  request: string;
  services: readonly string[];
  purpose?: GenericDigestBindingPurpose;
  existingDestination?: GenericDigestConfigV1['destination'];
  signal?: AbortSignal;
}

export interface GenericDigestBindingResolver {
  resolveSource(ctx: GenericDigestSourceBindingContext): Promise<GenericDigestBindingResolution>;
  resolveDestination(
    ctx: GenericDigestDestinationBindingContext,
  ): Promise<GenericDigestBindingResolution>;
}

export function lookupPluginEntry(
  plugins: DigestPluginLookup,
  pluginId: string,
): ServicePlugin | undefined {
  if (plugins instanceof Map) return plugins.get(pluginId);
  if (Array.isArray(plugins)) return plugins.find((p) => p.id === pluginId);
  const record = plugins as Record<string, ServicePlugin>;
  return Object.hasOwn(record, pluginId) ? record[pluginId] : undefined;
}

export function normalizeEffectiveWorkspace(
  workspaceMode: 'legacy' | 'personal' | 'organization',
  workspaceId: string | null,
):
  | { ok: true; workspaceMode: 'personal' | 'organization'; workspaceId: string | null }
  | { ok: false; reason: string } {
  if (workspaceMode === 'organization') {
    if (!workspaceId || !UUID_RE.test(workspaceId)) {
      return {
        ok: false,
        reason: 'Không gian làm việc tổ chức thiếu định danh workspaceId hợp lệ.',
      };
    }
    return {
      ok: true,
      workspaceMode: 'organization',
      workspaceId: workspaceId.toLowerCase(),
    };
  }
  if (workspaceId !== null) {
    return {
      ok: false,
      reason: 'Không gian cá nhân không được chứa workspaceId.',
    };
  }
  return { ok: true, workspaceMode: 'personal', workspaceId: null };
}

export async function resolveNativePluginBinding(
  plugin: ServicePlugin,
  ctx: {
    userId: string;
    workspaceMode: 'personal' | 'organization';
    workspaceId: string | null;
    signal?: AbortSignal;
  },
  existingBinding?: GenericConnectionBinding,
): Promise<GenericDigestBindingResolution> {
  let connectionUnavailable = false;
  let runtime;
  try {
    runtime = await plugin.resolveRuntime({
      userId: ctx.userId,
      workspaceMode: ctx.workspaceMode,
      workspaceId: ctx.workspaceId,
      phase: 'planning',
      actorId: ctx.userId,
      signal: ctx.signal,
      onConnectionUnavailable: () => {
        connectionUnavailable = true;
      },
    });
  } catch (err) {
    return {
      ok: false,
      reason: `Không thể xác minh kết nối '${plugin.id}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!runtime || !isPlainObject(runtime.bindings)) {
    if (connectionUnavailable) {
      return {
        ok: false,
        transient: true,
        reason: `Dịch vụ '${plugin.id}' tạm thời không phản hồi. Lịch sẽ thử lại ở kỳ tiếp theo.`,
      };
    }
    return {
      ok: false,
      reason: `Dịch vụ '${plugin.id}' chưa được kết nối hoặc đã mất quyền truy cập.`,
    };
  }
  const bindings = runtime.bindings as Record<string, GenericConnectionBinding>;
  if (existingBinding) {
    if (!Object.hasOwn(bindings, existingBinding.bindingKey)) {
      return {
        ok: false,
        reason: `Kết nối đã duyệt của '${plugin.id}' (${existingBinding.bindingKey}) không còn khả dụng.`,
      };
    }
    return { ok: true, binding: bindings[existingBinding.bindingKey]! };
  }
  const exactKey = `native:${plugin.id}`;
  if (Object.hasOwn(bindings, exactKey)) {
    return { ok: true, binding: bindings[exactKey]! };
  }
  const scopedPrefix = `native:${plugin.id}:`;
  const scopedKeys = Object.keys(bindings).filter((k) => k.startsWith(scopedPrefix));
  if (scopedKeys.length === 1) {
    return { ok: true, binding: bindings[scopedKeys[0]!]! };
  }
  return {
    ok: false,
    reason:
      scopedKeys.length === 0
        ? `Chưa có kết nối hợp lệ cho '${plugin.id}'.`
        : `Có nhiều kết nối cho '${plugin.id}', không thể tự chọn phạm vi.`,
  };
}

export interface ResolveGenericDigestCandidateInput {
  userId: string;
  workspaceMode: 'legacy' | 'personal' | 'organization';
  workspaceId: string | null;
  sourcePluginIds: readonly string[];
  destinationPluginId: string;
  request: string;
  services: readonly string[];
  recurrence: ScheduleRecurrence;
  plugins: DigestPluginLookup;
  bindingResolver?: GenericDigestBindingResolver;
  includeAiSummary: boolean;
  focus?: string;
  existingConfig?: GenericDigestConfigV1 | null;
  /** When true (reauthorize/resume), preserve existing source params and destination target instead of taking resolver-returned values. */
  preserveParamsAndTarget?: boolean;
  now?: Date;
  timeZone: string;
  signal?: AbortSignal;
}

/**
 * Resolves live server-owned bindings for every requested source plugin and the
 * destination plugin, never trusting model- or client-supplied config, then
 * delegates validation and hashing to `buildGenericDigestCandidate`.
 */
export async function resolveGenericDigestCandidate(
  input: ResolveGenericDigestCandidateInput,
): Promise<GenericDigestCandidate> {
  const wsRes = normalizeEffectiveWorkspace(input.workspaceMode, input.workspaceId);
  if (!wsRes.ok) {
    return { kind: 'digest', canAutoDigest: false, disabledReason: wsRes.reason };
  }
  const { workspaceMode, workspaceId } = wsRes;

  if (input.sourcePluginIds.length === 0) {
    return {
      kind: 'digest',
      canAutoDigest: false,
      disabledReason: 'Cần ít nhất một nguồn dữ liệu để tạo lịch tổng hợp tự động.',
    };
  }

  const resolvedSources: GenericDigestSourceEntry[] = [];
  for (const pluginId of input.sourcePluginIds) {
    const plugin = lookupPluginEntry(input.plugins, pluginId);
    if (!plugin) {
      return {
        kind: 'digest',
        canAutoDigest: false,
        disabledReason: `Nguồn '${pluginId}' chưa được đăng ký hoặc chưa hỗ trợ lịch tổng hợp tự động (digestSource).`,
      };
    }
    if (plugin.kind === 'external') {
      return {
        kind: 'digest',
        canAutoDigest: false,
        disabledReason: `Dịch vụ ngoài '${pluginId}' không được phép dùng trong lịch tổng hợp tự động.`,
      };
    }
    if (!plugin.digestSource || typeof plugin.digestSource.readItems !== 'function') {
      return {
        kind: 'digest',
        canAutoDigest: false,
        disabledReason: `Nguồn '${pluginId}' chưa hỗ trợ lịch tổng hợp tự động (digestSource).`,
      };
    }
    if (
      plugin.digestSource.supportedWorkspaceModes &&
      !plugin.digestSource.supportedWorkspaceModes.includes(workspaceMode)
    ) {
      return {
        kind: 'digest',
        canAutoDigest: false,
        disabledReason: `Nguồn '${pluginId}' không hỗ trợ không gian làm việc '${workspaceMode}'.`,
      };
    }

    const existingEntry = input.existingConfig?.sources.find((s) => s.pluginId === pluginId);
    const bindingPurpose: GenericDigestBindingPurpose =
      input.preserveParamsAndTarget === true ? 'verify' : 'select';
    const bindingRes = input.bindingResolver
      ? await input.bindingResolver.resolveSource({
          userId: input.userId,
          workspaceMode,
          workspaceId,
          plugin,
          request: input.request,
          services: input.services,
          purpose: bindingPurpose,
          ...(existingEntry ? { existingEntry } : {}),
          signal: input.signal,
        })
      : await resolveNativePluginBinding(
          plugin,
          { userId: input.userId, workspaceMode, workspaceId, signal: input.signal },
          existingEntry?.binding,
        );
    if (!bindingRes.ok) {
      return { kind: 'digest', canAutoDigest: false, disabledReason: bindingRes.reason };
    }
    const preserveParams = input.preserveParamsAndTarget === true && Boolean(existingEntry);
    resolvedSources.push({
      pluginId,
      binding: bindingRes.binding,
      params: preserveParams
        ? existingEntry!.params
        : (bindingRes.params ?? existingEntry?.params ?? {}),
    });
  }

  const destPlugin = lookupPluginEntry(input.plugins, input.destinationPluginId);
  if (!destPlugin) {
    return {
      kind: 'digest',
      canAutoDigest: false,
      disabledReason: `Dịch vụ đích '${input.destinationPluginId}' chưa được đăng ký hoặc chưa hỗ trợ lịch tổng hợp tự động (digestDestination).`,
    };
  }
  if (destPlugin.kind === 'external') {
    return {
      kind: 'digest',
      canAutoDigest: false,
      disabledReason: `Dịch vụ ngoài '${input.destinationPluginId}' không được phép làm đích nhận lịch tổng hợp tự động.`,
    };
  }
  if (!destPlugin.digestDestination || typeof destPlugin.digestDestination.deliver !== 'function') {
    return {
      kind: 'digest',
      canAutoDigest: false,
      disabledReason: `Dịch vụ đích '${input.destinationPluginId}' chưa hỗ trợ nhận lịch tổng hợp tự động (digestDestination).`,
    };
  }
  if (
    destPlugin.digestDestination.supportedWorkspaceModes &&
    !destPlugin.digestDestination.supportedWorkspaceModes.includes(workspaceMode)
  ) {
    return {
      kind: 'digest',
      canAutoDigest: false,
      disabledReason: `Dịch vụ đích '${input.destinationPluginId}' không hỗ trợ không gian làm việc '${workspaceMode}'.`,
    };
  }

  const existingDestination =
    input.existingConfig?.destination.pluginId === input.destinationPluginId
      ? input.existingConfig.destination
      : undefined;
  const destBindingPurpose: GenericDigestBindingPurpose =
    input.preserveParamsAndTarget === true ? 'verify' : 'select';
  const destBindingRes = input.bindingResolver
    ? await input.bindingResolver.resolveDestination({
        userId: input.userId,
        workspaceMode,
        workspaceId,
        plugin: destPlugin,
        request: input.request,
        services: input.services,
        purpose: destBindingPurpose,
        ...(existingDestination ? { existingDestination } : {}),
        signal: input.signal,
      })
    : await resolveNativePluginBinding(
        destPlugin,
        { userId: input.userId, workspaceMode, workspaceId, signal: input.signal },
        existingDestination?.binding,
      );
  if (!destBindingRes.ok) {
    return { kind: 'digest', canAutoDigest: false, disabledReason: destBindingRes.reason };
  }

  const config: DigestInput = {
    version: 1,
    workspaceMode,
    workspaceId,
    sources: resolvedSources,
    destination: {
      pluginId: input.destinationPluginId,
      binding: destBindingRes.binding,
      target:
        input.preserveParamsAndTarget === true && existingDestination
          ? existingDestination.target
          : (destBindingRes.target ?? existingDestination?.target ?? {}),
    },
    includeAiSummary: input.includeAiSummary,
    ...(input.focus !== undefined && input.focus.trim().length > 0
      ? { focus: input.focus.trim() }
      : {}),
  };

  return buildGenericDigestCandidate({
    config,
    recurrence: input.recurrence,
    plugins: input.plugins,
    now: input.now,
    timeZone: input.timeZone,
  });
}

export interface VerifyGenericDigestLiveAuthorityInput {
  userId: string;
  workspaceMode: 'legacy' | 'personal' | 'organization';
  workspaceId: string | null;
  config: unknown;
  recurrence: ScheduleRecurrence;
  request: string;
  services: readonly string[];
  plugins: DigestPluginLookup;
  bindingResolver?: GenericDigestBindingResolver;
  signal?: AbortSignal;
}

/**
 * Verifies a stored V1 generic digest config and every pinned source/destination
 * binding against live plugin authority. Intended to run strictly OUTSIDE any
 * PostgreSQL transaction.
 */
export async function verifyGenericDigestLiveAuthority(
  input: VerifyGenericDigestLiveAuthorityInput,
): Promise<
  | { ok: true; config: GenericDigestConfigV1; configHash: string }
  | {
      ok: false;
      code: 'DIGEST_PREVIEW_CHANGED' | 'REAUTHORIZATION_REQUIRED';
      reason: string;
      transient?: true;
    }
> {
  const wsRes = normalizeEffectiveWorkspace(input.workspaceMode, input.workspaceId);
  if (!wsRes.ok) {
    return { ok: false, code: 'DIGEST_PREVIEW_CHANGED', reason: wsRes.reason };
  }
  const validated = validateGenericDigestConfigV1(input.config, { plugins: input.plugins });
  if (!validated.ok) {
    return { ok: false, code: 'DIGEST_PREVIEW_CHANGED', reason: validated.error };
  }
  const cfg = validated.value;
  if (cfg.workspaceMode !== wsRes.workspaceMode || cfg.workspaceId !== wsRes.workspaceId) {
    return {
      ok: false,
      code: 'DIGEST_PREVIEW_CHANGED',
      reason: 'Không gian làm việc không khớp với bản xem trước.',
    };
  }
  let computedHash: string;
  try {
    computedHash = digestHash(cfg, input.recurrence);
  } catch (err) {
    return {
      ok: false,
      code: 'DIGEST_PREVIEW_CHANGED',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  if (computedHash !== cfg.configHash) {
    return {
      ok: false,
      code: 'DIGEST_PREVIEW_CHANGED',
      reason: 'Mã băm cấu hình trong bản xem trước không khớp dữ liệu.',
    };
  }

  for (const entry of cfg.sources) {
    const plugin = lookupPluginEntry(input.plugins, entry.pluginId);
    if (!plugin || plugin.kind === 'external' || !plugin.digestSource) {
      return {
        ok: false,
        code: 'REAUTHORIZATION_REQUIRED',
        reason: `Nguồn '${entry.pluginId}' không còn đủ điều kiện chạy lịch tổng hợp tự động.`,
      };
    }
    const res = input.bindingResolver
      ? await input.bindingResolver.resolveSource({
          userId: input.userId,
          workspaceMode: wsRes.workspaceMode,
          workspaceId: wsRes.workspaceId,
          plugin,
          request: input.request,
          services: input.services,
          purpose: 'verify',
          existingEntry: entry,
          signal: input.signal,
        })
      : await resolveNativePluginBinding(
          plugin,
          {
            userId: input.userId,
            workspaceMode: wsRes.workspaceMode,
            workspaceId: wsRes.workspaceId,
            signal: input.signal,
          },
          entry.binding,
        );
    if (!res.ok) {
      return {
        ok: false,
        code: 'REAUTHORIZATION_REQUIRED',
        reason: res.reason,
        ...(res.transient ? { transient: true as const } : {}),
      };
    }
    if (!canonicalBindingEquals(res.binding, entry.binding)) {
      return {
        ok: false,
        code: 'REAUTHORIZATION_REQUIRED',
        reason: `Quyền hoặc phạm vi của nguồn '${entry.pluginId}' đã thay đổi. Vui lòng tạo bản xem trước mới và xác nhận lại.`,
      };
    }
  }

  const destPlugin = lookupPluginEntry(input.plugins, cfg.destination.pluginId);
  if (!destPlugin || destPlugin.kind === 'external' || !destPlugin.digestDestination) {
    return {
      ok: false,
      code: 'REAUTHORIZATION_REQUIRED',
      reason: `Dịch vụ đích '${cfg.destination.pluginId}' không còn đủ điều kiện nhận lịch tổng hợp tự động.`,
    };
  }
  const destRes = input.bindingResolver
    ? await input.bindingResolver.resolveDestination({
        userId: input.userId,
        workspaceMode: wsRes.workspaceMode,
        workspaceId: wsRes.workspaceId,
        plugin: destPlugin,
        request: input.request,
        services: input.services,
        purpose: 'verify',
        existingDestination: cfg.destination,
        signal: input.signal,
      })
    : await resolveNativePluginBinding(
        destPlugin,
        {
          userId: input.userId,
          workspaceMode: wsRes.workspaceMode,
          workspaceId: wsRes.workspaceId,
          signal: input.signal,
        },
        cfg.destination.binding,
      );
  if (!destRes.ok) {
    return {
      ok: false,
      code: 'REAUTHORIZATION_REQUIRED',
      reason: destRes.reason,
      ...(destRes.transient ? { transient: true as const } : {}),
    };
  }
  if (!canonicalBindingEquals(destRes.binding, cfg.destination.binding)) {
    return {
      ok: false,
      code: 'REAUTHORIZATION_REQUIRED',
      reason: `Quyền hoặc phạm vi của đích '${cfg.destination.pluginId}' đã thay đổi. Vui lòng tạo bản xem trước mới và xác nhận lại.`,
    };
  }

  return { ok: true, config: cfg, configHash: computedHash };
}

export function stripRootConfigHash(config: unknown): Record<string, unknown> {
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

export interface ValidateGenericDigestOnceTimingInput {
  recurrence: ScheduleRecurrence;
  timeZone: string;
  now?: Date;
}

export type ValidateGenericDigestOnceTimingResult =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Validates that `timeZone` is a valid IANA zone and, for `once` recurrences,
 * that the scheduled instant is between 60 seconds and 365 days after `now`.
 */
export function validateGenericDigestOnceTiming(
  input: ValidateGenericDigestOnceTimingInput,
): ValidateGenericDigestOnceTimingResult {
  if (typeof input.timeZone !== 'string' || !input.timeZone.trim()) {
    return {
      ok: false,
      reason: 'timeZone must be a valid IANA time zone.',
    };
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: input.timeZone });
  } catch {
    return {
      ok: false,
      reason: `Invalid IANA time zone: ${input.timeZone}`,
    };
  }

  if (input.recurrence.type !== 'once') {
    return { ok: true };
  }

  const recurrenceRes = normalizeDigestRecurrence(input.recurrence);
  if (!recurrenceRes.ok) {
    return { ok: false, reason: recurrenceRes.error };
  }

  const now = input.now ?? new Date();
  if (Number.isNaN(now.getTime())) {
    return {
      ok: false,
      reason: 'Invalid schedule time or timeZone: Invalid reference Date.',
    };
  }

  let at: Date | null;
  try {
    at = nextOccurrence(recurrenceRes.value, now, input.timeZone);
  } catch (err) {
    return {
      ok: false,
      reason: `Invalid schedule time or timeZone: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const lead = at ? at.getTime() - now.getTime() : -1;
  if (lead < MIN_ONCE_LEAD_MS) {
    return {
      ok: false,
      reason: 'A one-off time must be at least one minute in the future.',
    };
  }
  if (lead > MAX_ONCE_LEAD_MS) {
    return {
      ok: false,
      reason: 'A one-off time must be within 365 days.',
    };
  }
  return { ok: true };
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

  const timing = validateGenericDigestOnceTiming({
    recurrence: recurrenceRes.value,
    timeZone: input.timeZone,
    now: input.now,
  });
  if (!timing.ok) {
    return {
      kind: 'digest',
      canAutoDigest: false,
      disabledReason: timing.reason,
    };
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
