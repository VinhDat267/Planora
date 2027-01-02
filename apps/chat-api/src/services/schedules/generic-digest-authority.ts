import type pg from 'pg';
import {
  canonicalizeJsonValue,
  validateGenericDigestConfigV1,
  type DigestPluginLookup,
  type GenericDigestConfigV1,
  type GenericDigestSourceEntry,
  type ScheduleRecurrence,
} from '@wap/tool-schemas';
import { isUuid } from '../../db/repositories/uuid.js';
import {
  canonicalBindingEquals,
  digestHash,
  HEX_SHA256_RE,
  lookupPluginEntry,
  resolveNativePluginBinding,
  verifyGenericDigestLiveAuthority,
  type GenericDigestBindingResolver,
} from './generic-digest-candidate.js';

type Queryable = Pick<pg.Pool, 'query'>;

export type GenericDigestAuthorityErrorCode =
  | 'ABORTED'
  | 'INVALID_SCHEDULE_KIND'
  | 'APPROVAL_MISSING'
  | 'VERSION_MISMATCH'
  | 'CONFIG_HASH_INVALID'
  | 'CONFIG_HASH_MISMATCH'
  | 'CONFIG_INVALID'
  | 'WORKSPACE_SCOPE_MISMATCH'
  | 'DISPATCH_SNAPSHOT_MISMATCH'
  | 'PLUGIN_UNAVAILABLE'
  | 'EXTERNAL_PLUGIN_FORBIDDEN'
  | 'WORKSPACE_MODE_UNSUPPORTED'
  | 'PARAMS_INVALID'
  | 'TARGET_INVALID'
  | 'CONNECTION_UNAVAILABLE'
  | 'BINDING_REVOKED'
  | 'BINDING_CHANGED'
  | 'USER_INACTIVE'
  | 'ORG_MEMBERSHIP_INACTIVE'
  | 'CREDENTIAL_REMOVED'
  | 'CREDENTIAL_INACTIVE'
  | 'CREDENTIAL_SCOPE_MISMATCH'
  | 'CREDENTIAL_SERVICE_MISMATCH'
  | 'CREDENTIAL_VERSION_CHANGED'
  | 'LOCAL_IN_TX_DENIED';

export interface GenericDigestAuthorityScheduleRecord {
  kind?: string | null;
  version: number;
  workspace_mode?: string | null;
  workspace_id?: string | null;
  recurrence: ScheduleRecurrence;
  request?: string;
  services?: readonly string[] | null;
  digest_config?: unknown;
  digest_config_hash?: string | null;
  digest_approved_at?: string | Date | null;
}

export interface GenericDigestWorkspaceContextRecord {
  workspace_mode?: string | null;
  workspace_id?: string | null;
}

export interface LockedGenericDigestCredentialRow {
  id: string;
  service: string;
  user_id: string | null;
  workspace_id: string | null;
  status: string;
  row_version?: string;
}

export type VerifyGenericDigestLocalInTxFn = (
  client: pg.PoolClient,
  ctx: {
    userId: string;
    workspaceMode: 'personal' | 'organization';
    workspaceId: string | null;
    config: GenericDigestConfigV1;
  },
) => Promise<{ ok: true } | { ok: false; code?: string; reason: string }>;

/**
 * Extracts all unique UUID credential IDs referenced by a V1 generic digest
 * config (and optional extra snapshotted IDs) in deterministic ascending
 * lowercase UUID order to prevent row-lock inversions.
 */
export function extractGenericDigestCredentialIds(
  config: unknown,
  extraIds?: ReadonlySet<string> | readonly string[],
): string[] {
  const collected = new Set<string>();
  if (config && typeof config === 'object') {
    const cfg = config as {
      sources?: Array<{ binding?: { credentialId?: unknown } }>;
      destination?: { binding?: { credentialId?: unknown } };
    };
    if (Array.isArray(cfg.sources)) {
      for (const source of cfg.sources) {
        const id = source?.binding?.credentialId;
        if (typeof id === 'string' && isUuid(id)) {
          collected.add(id.toLowerCase());
        }
      }
    }
    const destId = cfg.destination?.binding?.credentialId;
    if (typeof destId === 'string' && isUuid(destId)) {
      collected.add(destId.toLowerCase());
    }
  }
  if (extraIds) {
    for (const id of extraIds) {
      if (typeof id === 'string' && isUuid(id)) {
        collected.add(id.toLowerCase());
      }
    }
  }
  return [...collected].sort();
}

/**
 * Snapshots active UUID `service_credentials` referenced by a V1 generic digest
 * config prior to live provider calls so concurrent credential deletions are
 * detected inside the subsequent transaction.
 */
export async function snapshotGenericDigestCredentialIds(
  db: Queryable,
  config: unknown,
): Promise<Set<string>> {
  const uuidIds = extractGenericDigestCredentialIds(config);
  if (uuidIds.length === 0) return new Set();
  const res = await db.query<{ id: string }>(
    `SELECT id
       FROM service_credentials
      WHERE id = ANY($1::uuid[])
        AND status = 'active'
      ORDER BY id ASC`,
    [uuidIds],
  );
  return new Set(res.rows.map((row) => row.id.toLowerCase()));
}

/**
 * Snapshots internal PostgreSQL row versions (`xmin::text`) for existing
 * `service_credentials` UUIDs before live provider calls so concurrent updates
 * (including scope narrowing or token refreshes) are detected under subsequent
 * row locks. Native non-DB bindings without a `service_credentials` row are
 * omitted from the returned map.
 */
export async function snapshotCredentialVersions(
  db: Queryable,
  ids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const normalized = new Set<string>();
  for (const id of ids) {
    if (typeof id === 'string' && isUuid(id)) {
      normalized.add(id.toLowerCase());
    }
  }
  const sortedIds = [...normalized].sort();
  const versions = new Map<string, string>();
  if (sortedIds.length === 0) return versions;

  const res = await db.query<{ id: string; row_version: string }>(
    `SELECT id, xmin::text AS row_version
       FROM service_credentials
      WHERE id = ANY($1::uuid[])
      ORDER BY id ASC`,
    [sortedIds],
  );
  for (const row of res.rows) {
    versions.set(row.id.toLowerCase(), row.row_version);
  }
  return versions;
}

/**
 * Verifies that a validated V1 generic digest config's workspace scope matches
 * the trusted schedule (and optional locked conversation) workspace scope.
 */
export function matchesGenericDigestWorkspaceScope(
  config: GenericDigestConfigV1,
  schedule: GenericDigestWorkspaceContextRecord,
  scheduleConv?: GenericDigestWorkspaceContextRecord | null,
): boolean {
  if (config.workspaceMode === 'organization') {
    const cfgWsId = config.workspaceId?.toLowerCase() ?? null;
    const schedWsId = schedule.workspace_id?.toLowerCase() ?? null;
    if (cfgWsId === null || schedule.workspace_mode !== 'organization' || schedWsId !== cfgWsId) {
      return false;
    }
    if (scheduleConv) {
      const convWsId = scheduleConv.workspace_id?.toLowerCase() ?? null;
      if (scheduleConv.workspace_mode !== 'organization' || convWsId !== cfgWsId) {
        return false;
      }
    }
    return true;
  }

  const schedMode = schedule.workspace_mode ?? 'legacy';
  if (
    config.workspaceId !== null ||
    (schedMode !== 'personal' && schedMode !== 'legacy') ||
    (schedule.workspace_id ?? null) !== null
  ) {
    return false;
  }
  if (scheduleConv) {
    if ((scheduleConv.workspace_id ?? null) !== null || scheduleConv.workspace_mode === 'organization') {
      return false;
    }
  }
  return true;
}

export interface VerifyApprovedGenericDigestScheduleRecordInput {
  schedule: GenericDigestAuthorityScheduleRecord;
  scheduleConv?: GenericDigestWorkspaceContextRecord | null;
  plugins?: DigestPluginLookup;
  expectedScheduleVersion?: number;
  expectedConfigHash?: string;
  dispatchedSnapshot?: {
    config: unknown;
    configHash: string | null | undefined;
  };
}

export type VerifyApprovedGenericDigestScheduleRecordResult =
  | {
      ok: true;
      config: GenericDigestConfigV1;
      configHash: string;
      workspaceMode: 'personal' | 'organization';
      workspaceId: string | null;
    }
  | {
      ok: false;
      code: GenericDigestAuthorityErrorCode;
      legacyCode: 'DIGEST_PREVIEW_CHANGED' | 'REAUTHORIZATION_REQUIRED';
      reason: string;
    };

/**
 * Pure structural, approval, version, hash, and workspace-scope verification
 * for a persisted V1 generic digest schedule record. Performs zero DB or
 * provider network calls so invalid/unapproved fixtures fail closed immediately.
 */
export function verifyApprovedGenericDigestScheduleRecord(
  input: VerifyApprovedGenericDigestScheduleRecordInput,
): VerifyApprovedGenericDigestScheduleRecordResult {
  const { schedule, scheduleConv, plugins } = input;

  if (schedule.kind !== 'digest') {
    return {
      ok: false,
      code: 'INVALID_SCHEDULE_KIND',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: `Schedule kind '${String(schedule.kind)}' is not a V1 generic digest.`,
    };
  }

  if (schedule.digest_approved_at == null) {
    return {
      ok: false,
      code: 'APPROVAL_MISSING',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: 'Generic digest schedule is missing durable approval timestamp.',
    };
  }

  if (
    input.expectedScheduleVersion !== undefined &&
    schedule.version !== input.expectedScheduleVersion
  ) {
    return {
      ok: false,
      code: 'VERSION_MISMATCH',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: `Schedule version changed (expected ${input.expectedScheduleVersion}, actual ${schedule.version}).`,
    };
  }

  if (
    typeof schedule.digest_config_hash !== 'string' ||
    !HEX_SHA256_RE.test(schedule.digest_config_hash)
  ) {
    return {
      ok: false,
      code: 'CONFIG_HASH_INVALID',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: 'Schedule digest_config_hash is missing or malformed.',
    };
  }

  if (
    input.expectedConfigHash !== undefined &&
    schedule.digest_config_hash !== input.expectedConfigHash
  ) {
    return {
      ok: false,
      code: 'CONFIG_HASH_MISMATCH',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: 'Schedule digest_config_hash does not match expected approved hash.',
    };
  }

  const validated = validateGenericDigestConfigV1(
    schedule.digest_config,
    plugins !== undefined ? { plugins } : undefined,
  );
  if (!validated.ok) {
    return {
      ok: false,
      code: 'CONFIG_INVALID',
      legacyCode: 'DIGEST_PREVIEW_CHANGED',
      reason: validated.error,
    };
  }

  let computedHash: string;
  try {
    computedHash = digestHash(validated.value, schedule.recurrence);
  } catch (err) {
    return {
      ok: false,
      code: 'CONFIG_HASH_INVALID',
      legacyCode: 'DIGEST_PREVIEW_CHANGED',
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  if (
    computedHash !== validated.value.configHash ||
    computedHash !== schedule.digest_config_hash ||
    (input.expectedConfigHash !== undefined && computedHash !== input.expectedConfigHash)
  ) {
    return {
      ok: false,
      code: 'CONFIG_HASH_MISMATCH',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: 'Recomputed generic digest hash does not match approved hash.',
    };
  }

  if (!matchesGenericDigestWorkspaceScope(validated.value, schedule, scheduleConv)) {
    return {
      ok: false,
      code: 'WORKSPACE_SCOPE_MISMATCH',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: 'Generic digest config workspace scope does not match trusted schedule or conversation.',
    };
  }

  if (input.dispatchedSnapshot !== undefined) {
    const snap = input.dispatchedSnapshot;
    if (
      typeof snap.configHash !== 'string' ||
      !HEX_SHA256_RE.test(snap.configHash) ||
      snap.configHash !== computedHash
    ) {
      return {
        ok: false,
        code: 'DISPATCH_SNAPSHOT_MISMATCH',
        legacyCode: 'REAUTHORIZATION_REQUIRED',
        reason: 'Dispatched digest snapshot hash does not match current approved schedule.',
      };
    }
    const snapValidated = validateGenericDigestConfigV1(
      snap.config,
      plugins !== undefined ? { plugins } : undefined,
    );
    if (!snapValidated.ok || snapValidated.value.configHash !== snap.configHash) {
      return {
        ok: false,
        code: 'DISPATCH_SNAPSHOT_MISMATCH',
        legacyCode: 'REAUTHORIZATION_REQUIRED',
        reason: 'Dispatched digest snapshot config is invalid.',
      };
    }
    let snapHash: string;
    try {
      snapHash = digestHash(snapValidated.value, schedule.recurrence);
    } catch {
      return {
        ok: false,
        code: 'DISPATCH_SNAPSHOT_MISMATCH',
        legacyCode: 'REAUTHORIZATION_REQUIRED',
        reason: 'Dispatched digest snapshot hash could not be recomputed.',
      };
    }
    if (
      snapHash !== computedHash ||
      JSON.stringify(canonicalizeJsonValue(snapValidated.value)) !==
        JSON.stringify(canonicalizeJsonValue(validated.value))
    ) {
      return {
        ok: false,
        code: 'DISPATCH_SNAPSHOT_MISMATCH',
        legacyCode: 'REAUTHORIZATION_REQUIRED',
        reason: 'Dispatched digest snapshot no longer matches current approved schedule config.',
      };
    }
  }

  return {
    ok: true,
    config: validated.value,
    configHash: computedHash,
    workspaceMode: validated.value.workspaceMode,
    workspaceId: validated.value.workspaceId,
  };
}

export interface VerifyGenericDigestSourceLiveInput {
  userId: string;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  entry: GenericDigestSourceEntry;
  request: string;
  services: readonly string[];
  plugins: DigestPluginLookup;
  bindingResolver?: GenericDigestBindingResolver;
  signal?: AbortSignal;
}

export interface VerifyGenericDigestDestinationLiveInput {
  userId: string;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  destination: GenericDigestConfigV1['destination'];
  request: string;
  services: readonly string[];
  plugins: DigestPluginLookup;
  bindingResolver?: GenericDigestBindingResolver;
  signal?: AbortSignal;
}

export type VerifyGenericDigestStageLiveResult =
  | { ok: true }
  | {
      ok: false;
      code: GenericDigestAuthorityErrorCode;
      legacyCode: 'REAUTHORIZATION_REQUIRED';
      reason: string;
    };

/**
 * Verifies a single approved V1 generic digest source entry against live
 * plugin capability, workspace mode, params validation, and exact pinned
 * binding (never substituting default accounts or different scopes).
 */
export async function verifyGenericDigestSourceLive(
  input: VerifyGenericDigestSourceLiveInput,
): Promise<VerifyGenericDigestStageLiveResult> {
  if (input.signal?.aborted) {
    return {
      ok: false,
      code: 'ABORTED',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: 'Yêu cầu xác minh quyền nguồn dữ liệu đã bị hủy.',
    };
  }
  const { entry } = input;
  const plugin = lookupPluginEntry(input.plugins, entry.pluginId);
  if (!plugin || plugin.id !== entry.pluginId) {
    return {
      ok: false,
      code: 'PLUGIN_UNAVAILABLE',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: `Nguồn '${entry.pluginId}' không còn được đăng ký trên máy chủ.`,
    };
  }
  if (plugin.kind === 'external') {
    return {
      ok: false,
      code: 'EXTERNAL_PLUGIN_FORBIDDEN',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: `Dịch vụ ngoài '${entry.pluginId}' không được phép dùng trong lịch tổng hợp tự động.`,
    };
  }
  if (!plugin.digestSource || typeof plugin.digestSource.readItems !== 'function') {
    return {
      ok: false,
      code: 'PLUGIN_UNAVAILABLE',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: `Nguồn '${entry.pluginId}' không còn hỗ trợ đọc lịch tổng hợp tự động.`,
    };
  }
  const supportedModes = plugin.digestSource.supportedWorkspaceModes;
  if (supportedModes && !supportedModes.includes(input.workspaceMode)) {
    return {
      ok: false,
      code: 'WORKSPACE_MODE_UNSUPPORTED',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: `Nguồn '${entry.pluginId}' không hỗ trợ không gian làm việc '${input.workspaceMode}'.`,
    };
  }
  if (typeof plugin.digestSource.validateParams === 'function') {
    let validationErr: string | null;
    try {
      validationErr = plugin.digestSource.validateParams(entry.params);
    } catch (err) {
      validationErr = err instanceof Error ? err.message : String(err);
    }
    if (validationErr !== null && validationErr !== undefined) {
      return {
        ok: false,
        code: 'PARAMS_INVALID',
        legacyCode: 'REAUTHORIZATION_REQUIRED',
        reason: typeof validationErr === 'string' && validationErr.trim()
          ? validationErr
          : `Tham số nguồn '${entry.pluginId}' không hợp lệ.`,
      };
    }
  }

  const res = input.bindingResolver
    ? await input.bindingResolver.resolveSource({
        userId: input.userId,
        workspaceMode: input.workspaceMode,
        workspaceId: input.workspaceId,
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
          workspaceMode: input.workspaceMode,
          workspaceId: input.workspaceId,
          signal: input.signal,
        },
        entry.binding,
      );
  if (!res.ok) {
    return {
      ok: false,
      code: res.transient ? 'CONNECTION_UNAVAILABLE' : 'BINDING_REVOKED',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: res.reason,
    };
  }
  if (!canonicalBindingEquals(res.binding, entry.binding)) {
    return {
      ok: false,
      code: 'BINDING_CHANGED',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: `Quyền hoặc phạm vi của nguồn '${entry.pluginId}' đã thay đổi. Vui lòng tạo bản xem trước mới và xác nhận lại.`,
    };
  }
  return { ok: true };
}

/**
 * Verifies the approved V1 generic digest destination against live plugin
 * capability, workspace mode, target validation, and exact pinned binding.
 */
export async function verifyGenericDigestDestinationLive(
  input: VerifyGenericDigestDestinationLiveInput,
): Promise<VerifyGenericDigestStageLiveResult> {
  if (input.signal?.aborted) {
    return {
      ok: false,
      code: 'ABORTED',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: 'Yêu cầu xác minh quyền đích nhận đã bị hủy.',
    };
  }
  const { destination } = input;
  const destPlugin = lookupPluginEntry(input.plugins, destination.pluginId);
  if (!destPlugin || destPlugin.id !== destination.pluginId) {
    return {
      ok: false,
      code: 'PLUGIN_UNAVAILABLE',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: `Dịch vụ đích '${destination.pluginId}' không còn được đăng ký trên máy chủ.`,
    };
  }
  if (destPlugin.kind === 'external') {
    return {
      ok: false,
      code: 'EXTERNAL_PLUGIN_FORBIDDEN',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: `Dịch vụ ngoài '${destination.pluginId}' không được phép làm đích nhận lịch tổng hợp tự động.`,
    };
  }
  if (!destPlugin.digestDestination || typeof destPlugin.digestDestination.deliver !== 'function') {
    return {
      ok: false,
      code: 'PLUGIN_UNAVAILABLE',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: `Dịch vụ đích '${destination.pluginId}' không còn hỗ trợ nhận lịch tổng hợp tự động.`,
    };
  }
  const supportedModes = destPlugin.digestDestination.supportedWorkspaceModes;
  if (supportedModes && !supportedModes.includes(input.workspaceMode)) {
    return {
      ok: false,
      code: 'WORKSPACE_MODE_UNSUPPORTED',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: `Dịch vụ đích '${destination.pluginId}' không hỗ trợ không gian làm việc '${input.workspaceMode}'.`,
    };
  }
  if (typeof destPlugin.digestDestination.validateTarget === 'function') {
    let validationErr: string | null;
    try {
      validationErr = destPlugin.digestDestination.validateTarget(destination.target);
    } catch (err) {
      validationErr = err instanceof Error ? err.message : String(err);
    }
    if (validationErr !== null && validationErr !== undefined) {
      return {
        ok: false,
        code: 'TARGET_INVALID',
        legacyCode: 'REAUTHORIZATION_REQUIRED',
        reason: typeof validationErr === 'string' && validationErr.trim()
          ? validationErr
          : `Đích nhận '${destination.pluginId}' không hợp lệ.`,
      };
    }
  }

  const destRes = input.bindingResolver
    ? await input.bindingResolver.resolveDestination({
        userId: input.userId,
        workspaceMode: input.workspaceMode,
        workspaceId: input.workspaceId,
        plugin: destPlugin,
        request: input.request,
        services: input.services,
        purpose: 'verify',
        existingDestination: destination,
        signal: input.signal,
      })
    : await resolveNativePluginBinding(
        destPlugin,
        {
          userId: input.userId,
          workspaceMode: input.workspaceMode,
          workspaceId: input.workspaceId,
          signal: input.signal,
        },
        destination.binding,
      );
  if (!destRes.ok) {
    return {
      ok: false,
      code: destRes.transient ? 'CONNECTION_UNAVAILABLE' : 'BINDING_REVOKED',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: destRes.reason,
    };
  }
  if (!canonicalBindingEquals(destRes.binding, destination.binding)) {
    return {
      ok: false,
      code: 'BINDING_CHANGED',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: `Quyền hoặc phạm vi của đích '${destination.pluginId}' đã thay đổi. Vui lòng tạo bản xem trước mới và xác nhận lại.`,
    };
  }
  return { ok: true };
}

export interface VerifyApprovedGenericDigestLiveInput {
  db: Queryable;
  userId: string;
  schedule: GenericDigestAuthorityScheduleRecord;
  scheduleConv?: GenericDigestWorkspaceContextRecord | null;
  plugins: DigestPluginLookup;
  bindingResolver?: GenericDigestBindingResolver;
  expectedScheduleVersion?: number;
  expectedConfigHash?: string;
  expectedCredentialIds?: ReadonlySet<string>;
  dispatchedSnapshot?: {
    config: unknown;
    configHash: string | null | undefined;
  };
  signal?: AbortSignal;
}

export type VerifyApprovedGenericDigestLiveResult =
  | {
      ok: true;
      config: GenericDigestConfigV1;
      configHash: string;
      workspaceMode: 'personal' | 'organization';
      workspaceId: string | null;
      expectedCredentialIds: Set<string>;
    }
  | {
      ok: false;
      code: GenericDigestAuthorityErrorCode;
      legacyCode: 'DIGEST_PREVIEW_CHANGED' | 'REAUTHORIZATION_REQUIRED';
      reason: string;
    };

/**
 * Full outside-TX live authority check for an approved V1 generic digest
 * schedule:
 * 1. Fails fast on pure record/approval/version/hash/plugin/workspace checks
 *    with zero provider calls.
 * 2. Snapshots active UUID `service_credentials` BEFORE live calls to close
 *    TOCTOU deletion windows.
 * 3. Verifies live authority for every pinned source and destination binding.
 */
export async function verifyApprovedGenericDigestLive(
  input: VerifyApprovedGenericDigestLiveInput,
): Promise<VerifyApprovedGenericDigestLiveResult> {
  if (input.signal?.aborted) {
    return {
      ok: false,
      code: 'ABORTED',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: 'Yêu cầu xác minh quyền lịch tổng hợp tự động đã bị hủy.',
    };
  }
  const recordCheck = verifyApprovedGenericDigestScheduleRecord({
    schedule: input.schedule,
    scheduleConv: input.scheduleConv,
    plugins: input.plugins,
    expectedScheduleVersion: input.expectedScheduleVersion,
    expectedConfigHash: input.expectedConfigHash,
    dispatchedSnapshot: input.dispatchedSnapshot,
  });
  if (!recordCheck.ok) {
    return recordCheck;
  }

  const expectedCredentialIds = await snapshotGenericDigestCredentialIds(
    input.db,
    recordCheck.config,
  );
  if (input.expectedCredentialIds) {
    for (const id of input.expectedCredentialIds) {
      if (typeof id === 'string' && isUuid(id)) {
        expectedCredentialIds.add(id.toLowerCase());
      }
    }
  }

  if (input.signal?.aborted) {
    return {
      ok: false,
      code: 'ABORTED',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: 'Yêu cầu xác minh quyền lịch tổng hợp tự động đã bị hủy.',
    };
  }

  const live = await verifyGenericDigestLiveAuthority({
    userId: input.userId,
    workspaceMode: recordCheck.workspaceMode,
    workspaceId: recordCheck.workspaceId,
    config: recordCheck.config,
    recurrence: input.schedule.recurrence,
    request: input.schedule.request ?? '',
    services: input.schedule.services ?? [],
    plugins: input.plugins,
    bindingResolver: input.bindingResolver,
    signal: input.signal,
  });
  if (input.signal?.aborted) {
    return {
      ok: false,
      code: 'ABORTED',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: 'Yêu cầu xác minh quyền lịch tổng hợp tự động đã bị hủy.',
    };
  }
  if (!live.ok) {
    return {
      ok: false,
      code:
        live.code === 'DIGEST_PREVIEW_CHANGED'
          ? 'CONFIG_INVALID'
          : live.transient
            ? 'CONNECTION_UNAVAILABLE'
            : 'BINDING_REVOKED',
      legacyCode: live.code,
      reason: live.reason,
    };
  }
  if (live.configHash !== recordCheck.configHash) {
    return {
      ok: false,
      code: 'CONFIG_HASH_MISMATCH',
      legacyCode: 'REAUTHORIZATION_REQUIRED',
      reason: 'Recomputed generic digest hash does not match approved hash.',
    };
  }

  return {
    ok: true,
    config: live.config,
    configHash: live.configHash,
    workspaceMode: recordCheck.workspaceMode,
    workspaceId: recordCheck.workspaceId,
    expectedCredentialIds,
  };
}

/**
 * Acquires `FOR SHARE` locks on all UUID `service_credentials` referenced by a
 * V1 generic digest config (and any snapshotted IDs) in ascending UUID order.
 */
export async function lockGenericDigestCredentialsInTx(
  client: pg.PoolClient,
  config: unknown,
  expectedCredentialIds?: ReadonlySet<string> | readonly string[],
  expectedCredentialVersions?: ReadonlyMap<string, string>,
): Promise<Map<string, LockedGenericDigestCredentialRow>> {
  const mergedExtraIds = new Set<string>();
  if (expectedCredentialIds) {
    for (const id of expectedCredentialIds) {
      if (typeof id === 'string' && isUuid(id)) {
        mergedExtraIds.add(id.toLowerCase());
      }
    }
  }
  if (expectedCredentialVersions) {
    for (const id of expectedCredentialVersions.keys()) {
      if (typeof id === 'string' && isUuid(id)) {
        mergedExtraIds.add(id.toLowerCase());
      }
    }
  }
  const credIds = extractGenericDigestCredentialIds(config, mergedExtraIds);
  const credById = new Map<string, LockedGenericDigestCredentialRow>();
  if (credIds.length === 0) return credById;

  const credRes = await client.query<LockedGenericDigestCredentialRow>(
    `SELECT id, service, user_id, workspace_id, status, xmin::text AS row_version
       FROM service_credentials
      WHERE id = ANY($1::uuid[])
      ORDER BY id ASC
      FOR SHARE`,
    [credIds],
  );
  for (const row of credRes.rows) {
    credById.set(row.id.toLowerCase(), row);
  }
  return credById;
}

function checkCredentialRowAuthorized(
  credRow: LockedGenericDigestCredentialRow,
  ownerUserId: string,
  workspaceMode: 'personal' | 'organization',
  workspaceId: string | null,
  label: string,
  expectedPluginIds?: ReadonlySet<string>,
): { ok: true } | { ok: false; code: GenericDigestAuthorityErrorCode; reason: string } {
  if (credRow.status !== 'active') {
    return {
      ok: false,
      code: 'CREDENTIAL_INACTIVE',
      reason: `Kết nối '${label}' không còn hoạt động (status=${credRow.status}).`,
    };
  }
  const credWsId = credRow.workspace_id?.toLowerCase() ?? null;
  const targetWsId = workspaceId?.toLowerCase() ?? null;
  const authorized =
    workspaceMode === 'personal'
      ? credRow.user_id === ownerUserId && credWsId === null
      : credWsId === null
        ? credRow.user_id === ownerUserId
        : targetWsId !== null &&
          credWsId === targetWsId &&
          (credRow.user_id === null || credRow.user_id === ownerUserId);
  if (!authorized) {
    return {
      ok: false,
      code: 'CREDENTIAL_SCOPE_MISMATCH',
      reason: `Kết nối '${label}' không thuộc người dùng hoặc không gian làm việc này.`,
    };
  }
  if (expectedPluginIds) {
    for (const expectedPluginId of expectedPluginIds) {
      if (credRow.service !== expectedPluginId) {
        return {
          ok: false,
          code: 'CREDENTIAL_SERVICE_MISMATCH',
          reason: `Kết nối '${label}' không khớp dịch vụ '${expectedPluginId}'.`,
        };
      }
    }
  }
  return { ok: true };
}

/**
 * Verifies already-locked `service_credentials` rows against a validated V1
 * generic digest config and optional snapshotted credential IDs using the
 * tightened T3/T6 ownership, workspace-scope, status, and service checks.
 */
export function verifyLockedGenericDigestCredentials(input: {
  config: GenericDigestConfigV1;
  ownerUserId: string;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  credById: ReadonlyMap<string, LockedGenericDigestCredentialRow>;
  expectedCredentialIds?: ReadonlySet<string>;
  expectedCredentialVersions?: ReadonlyMap<string, string>;
}): { ok: true } | { ok: false; code: GenericDigestAuthorityErrorCode; reason: string } {
  const expectedCredSet = new Set<string>();
  if (input.expectedCredentialIds) {
    for (const id of input.expectedCredentialIds) {
      if (typeof id === 'string' && isUuid(id)) {
        expectedCredSet.add(id.toLowerCase());
      }
    }
  }

  const bindings = [
    ...input.config.sources.map((s) => s.binding),
    input.config.destination.binding,
  ];
  const expectedPluginIdsByCredId = new Map<string, Set<string>>();
  for (const binding of bindings) {
    if (!isUuid(binding.credentialId)) continue;
    const idLower = binding.credentialId.toLowerCase();
    let set = expectedPluginIdsByCredId.get(idLower);
    if (!set) {
      set = new Set<string>();
      expectedPluginIdsByCredId.set(idLower, set);
    }
    set.add(binding.pluginId);
  }

  for (const binding of bindings) {
    if (!isUuid(binding.credentialId)) continue;
    const idLower = binding.credentialId.toLowerCase();
    const credRow = input.credById.get(idLower);
    if (!credRow) {
      if (expectedCredSet.has(idLower)) {
        return {
          ok: false,
          code: 'CREDENTIAL_REMOVED',
          reason: `Kết nối '${binding.pluginId}' đã bị gỡ.`,
        };
      }
      continue;
    }
    const check = checkCredentialRowAuthorized(
      credRow,
      input.ownerUserId,
      input.workspaceMode,
      input.workspaceId,
      binding.pluginId,
      expectedPluginIdsByCredId.get(idLower),
    );
    if (!check.ok) return check;
  }

  for (const expectedId of expectedCredSet) {
    const credRow = input.credById.get(expectedId);
    if (!credRow) {
      return {
        ok: false,
        code: 'CREDENTIAL_REMOVED',
        reason: 'Kết nối đã chụp trước khi thực thi không còn tồn tại.',
      };
    }
    const check = checkCredentialRowAuthorized(
      credRow,
      input.ownerUserId,
      input.workspaceMode,
      input.workspaceId,
      expectedId,
      expectedPluginIdsByCredId.get(expectedId),
    );
    if (!check.ok) return check;
  }

  if (input.expectedCredentialVersions !== undefined) {
    const normalizedExpected = new Map<string, string>();
    for (const [id, expectedVersion] of input.expectedCredentialVersions) {
      normalizedExpected.set(id.toLowerCase(), expectedVersion);
    }
    for (const [id, expectedVersion] of normalizedExpected) {
      const row = input.credById.get(id);
      if (!row) {
        return {
          ok: false,
          code: 'CREDENTIAL_REMOVED',
          reason: 'Kết nối đã chụp trước khi thực thi không còn tồn tại.',
        };
      }
      if (!row.row_version || row.row_version !== expectedVersion) {
        return {
          ok: false,
          code: 'CREDENTIAL_VERSION_CHANGED',
          reason: 'Cấu hình hoặc trạng thái kết nối đã thay đổi sau khi xác minh quyền.',
        };
      }
    }
    for (const [lockedId] of input.credById) {
      if (!normalizedExpected.has(lockedId)) {
        return {
          ok: false,
          code: 'CREDENTIAL_VERSION_CHANGED',
          reason: 'Phát hiện kết nối cơ sở dữ liệu mới chưa được xác minh trong lượt chạy này.',
        };
      }
    }
  }

  return { ok: true };
}

export interface AssertGenericDigestLocalAuthorityInTxInput {
  userId: string;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  config: GenericDigestConfigV1;
  expectedCredentialIds?: ReadonlySet<string>;
  expectedCredentialVersions?: ReadonlyMap<string, string>;
  verifyLocalInTx?: VerifyGenericDigestLocalInTxFn;
}

export type AssertGenericDigestLocalAuthorityInTxResult =
  | { ok: true }
  | {
      ok: false;
      code: GenericDigestAuthorityErrorCode;
      reason: string;
      customCode?: string;
    };

/**
 * In-TX local PostgreSQL authority verification in canonical 5A / H-13 lock order:
 *   1. `users (FOR SHARE)` -> status = 'active'
 *   2. `workspace_members (FOR SHARE)` (when organization) -> status = 'active'
 *   3. `service_credentials ORDER BY id ASC (FOR SHARE)` -> tightened status/scope/service checks
 *   4. Optional caller-supplied `verifyLocalInTx` hook
 */
export async function assertGenericDigestLocalAuthorityInTx(
  client: pg.PoolClient,
  input: AssertGenericDigestLocalAuthorityInTxInput,
): Promise<AssertGenericDigestLocalAuthorityInTxResult> {
  const userRes = await client.query<{ status: string }>(
    'SELECT status FROM users WHERE id = $1 FOR SHARE',
    [input.userId],
  );
  if (userRes.rows[0]?.status !== 'active') {
    return {
      ok: false,
      code: 'USER_INACTIVE',
      reason: 'Tài khoản người dùng không còn hoạt động.',
    };
  }

  if (input.workspaceMode === 'organization') {
    if (!input.workspaceId || !isUuid(input.workspaceId)) {
      return {
        ok: false,
        code: 'ORG_MEMBERSHIP_INACTIVE',
        reason: 'Lịch Tổ chức thiếu định danh không gian làm việc hợp lệ.',
      };
    }
    const memberRes = await client.query<{ status: string }>(
      'SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE',
      [input.workspaceId, input.userId],
    );
    if (memberRes.rows[0]?.status !== 'active') {
      return {
        ok: false,
        code: 'ORG_MEMBERSHIP_INACTIVE',
        reason: 'Quyền thành viên trong Tổ chức không còn hiệu lực.',
      };
    }
  }

  const credById = await lockGenericDigestCredentialsInTx(
    client,
    input.config,
    input.expectedCredentialIds,
    input.expectedCredentialVersions,
  );
  const credCheck = verifyLockedGenericDigestCredentials({
    config: input.config,
    ownerUserId: input.userId,
    workspaceMode: input.workspaceMode,
    workspaceId: input.workspaceId,
    credById,
    expectedCredentialIds: input.expectedCredentialIds,
    expectedCredentialVersions: input.expectedCredentialVersions,
  });
  if (!credCheck.ok) {
    return credCheck;
  }

  if (input.verifyLocalInTx) {
    const localRes = await input.verifyLocalInTx(client, {
      userId: input.userId,
      workspaceMode: input.workspaceMode,
      workspaceId: input.workspaceId,
      config: input.config,
    });
    if (!localRes.ok) {
      return {
        ok: false,
        code: 'LOCAL_IN_TX_DENIED',
        reason: localRes.reason,
        ...(localRes.code ? { customCode: localRes.code } : {}),
      };
    }
  }

  return { ok: true };
}
