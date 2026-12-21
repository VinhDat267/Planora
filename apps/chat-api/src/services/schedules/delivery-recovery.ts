import type pg from 'pg';
import {
  canonicalizeJsonValue,
  validateGenericDigestConfigV1,
  type DeliveryReceipt,
  type DigestPluginLookup,
  type GenericDigestConfigV1,
} from '@wap/tool-schemas';
import { MessageRepo } from '../../db/repositories/message-repo.js';
import type { Queryable, ScheduleRow, ScheduleScope } from '../../db/repositories/schedule-repo.js';
import { isUuid } from '../../db/repositories/uuid.js';
import {
  DigestLockLinkageChangedError,
  isScheduleRunStatusEligible,
  lockDigestRunWithContext,
  withDigestLockRetry,
  type LockedConversationRow,
} from './digest-locks.js';
import { digestHash, HEX_SHA256_RE } from './generic-digest-candidate.js';
import {
  DIGEST_DELIVERY_UNKNOWN,
  DIGEST_DELIVERY_UNKNOWN_MESSAGE,
  isGenericDigestDispatchedSnapshot,
  isValidGenericDigestSnapshotForRetry,
  matchesDispatchedDigestConfig,
  type GenericDigestDelivery,
  type RunRow,
} from './run-state.js';

export {
  DIGEST_DELIVERY_UNKNOWN,
  DIGEST_DELIVERY_UNKNOWN_MESSAGE,
  isGenericDigestDispatchedSnapshot,
  type GenericDigestDelivery,
};

export type VerifyGenericDigestLocalInTxFn = (
  client: pg.PoolClient,
  input: {
    userId: string;
    workspaceMode: 'personal' | 'organization';
    workspaceId: string | null;
    config: GenericDigestConfigV1;
  },
) => Promise<{ ok: true } | { ok: false; code?: string; reason: string }>;

export interface ClaimGenericDigestDispatchInput {
  pool: pg.Pool;
  runId: string;
  expectedScheduleId: string;
  expectedScheduleVersion: number;
  expectedConfigHash: string;
  plugins: DigestPluginLookup;
  /**
   * Optional set/list of active UUID credential IDs snapshotted prior to live
   * checks (closing TOCTOU deletion gaps). Every UUID credential ID referenced
   * by `config.sources`, `config.destination`, or `expectedCredentialIds` is
   * locked in ascending UUID order (`ORDER BY id ASC FOR SHARE`) and verified.
   */
  expectedCredentialIds?: ReadonlySet<string> | readonly string[];
  verifyLocalInTx?: VerifyGenericDigestLocalInTxFn;
  now?: Date | (() => Date);
  signal?: AbortSignal;
  maxLinkageRetries?: number;
}

export type ClaimGenericDigestDispatchResult =
  | {
      status: 'claimed';
      runId: string;
      scheduleId: string;
      scheduleVersion: number;
      dispatchedConfig: GenericDigestConfigV1;
      dispatchedConfigHash: string;
      deliveryStartedAt: string;
    }
  | {
      status: 'lost_claim';
      reason: string;
    }
  | {
      status: 'not_eligible';
      reason: string;
    }
  | {
      status: 'authority_revoked';
      reason: string;
    }
  | {
      status: 'aborted';
      reason: string;
    }
  | {
      status: 'commit_uncertain';
      committedState: 'committed' | 'rolled_back' | 'unverifiable';
      committedMarkerPresent: boolean;
      runStatus: string | null;
      deliveryStartedAt: string | null;
      dispatchedConfigHash: string | null;
      deliveryResolution: string | null;
      reason: string;
    };

export type PreDispatchFailureStatus =
  | 'digest_failed'
  | 'blocked'
  | 'discarded'
  | 'interrupted';

const PRE_DISPATCH_FAILURE_STATUSES = new Set<PreDispatchFailureStatus>([
  'digest_failed',
  'blocked',
  'discarded',
  'interrupted',
]);

export interface FailGenericDigestRunBeforeDispatchInput {
  pool: pg.Pool;
  runId: string;
  status: PreDispatchFailureStatus;
  error: string | null;
  expectedScheduleId?: string;
  expectedScheduleVersion?: number;
  now?: Date | (() => Date);
}

export interface FailGenericDigestRunBeforeDispatchResult {
  updated: boolean;
  currentStatus?: string;
  hasDeliveryMarker?: boolean;
  deliveryResolution?: string | null;
}

type EarlyRejectStatus = 'not_eligible' | 'authority_revoked' | 'aborted';

class ClaimEarlyRejectError extends Error {
  constructor(
    readonly status: EarlyRejectStatus,
    readonly reason: string,
  ) {
    super(reason);
    this.name = 'ClaimEarlyRejectError';
  }
}

function resolveNow(now: Date | (() => Date) | undefined): Date {
  if (typeof now === 'function') return now();
  return now ?? new Date();
}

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
 * config prior to live provider checks so concurrent credential deletions are
 * detected inside the claim transaction.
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

function matchesLockedWorkspaceScope(
  config: GenericDigestConfigV1,
  schedule: ScheduleRow,
  scheduleConv: LockedConversationRow,
): boolean {
  if (config.workspaceMode === 'organization') {
    const cfgWsId = config.workspaceId?.toLowerCase() ?? null;
    const schedWsId = schedule.workspace_id?.toLowerCase() ?? null;
    const convWsId = scheduleConv.workspace_id?.toLowerCase() ?? null;
    return (
      cfgWsId !== null &&
      schedule.workspace_mode === 'organization' &&
      scheduleConv.workspace_mode === 'organization' &&
      schedWsId === cfgWsId &&
      convWsId === cfgWsId
    );
  }
  const schedMode = schedule.workspace_mode ?? 'legacy';
  return (
    config.workspaceId === null &&
    (schedMode === 'personal' || schedMode === 'legacy') &&
    (schedule.workspace_id ?? null) === null &&
    (scheduleConv.workspace_id ?? null) === null &&
    scheduleConv.workspace_mode !== 'organization'
  );
}

interface LockedCredentialRow {
  id: string;
  service: string;
  user_id: string | null;
  workspace_id: string | null;
  status: string;
}

function assertCredentialRowAuthorized(
  credRow: LockedCredentialRow,
  ownerUserId: string,
  workspaceMode: 'personal' | 'organization',
  workspaceId: string | null,
  label: string,
  expectedPluginIds?: ReadonlySet<string>,
): void {
  if (credRow.status !== 'active') {
    throw new ClaimEarlyRejectError(
      'authority_revoked',
      `Credential for '${label}' is no longer active (status=${credRow.status}).`,
    );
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
    throw new ClaimEarlyRejectError(
      'authority_revoked',
      `Credential for '${label}' does not match schedule owner or workspace scope.`,
    );
  }
  if (expectedPluginIds) {
    for (const expectedPluginId of expectedPluginIds) {
      if (credRow.service !== expectedPluginId) {
        throw new ClaimEarlyRejectError(
          'authority_revoked',
          `Credential for '${label}' does not match binding plugin '${expectedPluginId}'.`,
        );
      }
    }
  }
}

async function verifyAmbiguousClaimCommit(
  pool: pg.Pool,
  runId: string,
  commitErr: Error,
): Promise<Extract<ClaimGenericDigestDispatchResult, { status: 'commit_uncertain' }>> {
  try {
    const res = await pool.query<{
      id: string;
      status: string;
      delivery_started_at: string | null;
      dispatched_config_hash: string | null;
      delivery_resolution: string | null;
    }>(
      `SELECT id,
              status,
              delivery_started_at::text AS delivery_started_at,
              dispatched_config_hash,
              delivery_resolution
         FROM schedule_runs
        WHERE id = $1`,
      [runId],
    );
    const row = res.rows[0];
    if (row && row.delivery_started_at !== null) {
      return {
        status: 'commit_uncertain',
        committedState: 'committed',
        committedMarkerPresent: true,
        runStatus: row.status,
        deliveryStartedAt: row.delivery_started_at,
        dispatchedConfigHash: row.dispatched_config_hash,
        deliveryResolution: row.delivery_resolution,
        reason: `Dispatch claim COMMIT acknowledgement was lost; fresh read confirmed durable delivery marker is present (${commitErr.message}).`,
      };
    }
    return {
      status: 'commit_uncertain',
      committedState: 'rolled_back',
      committedMarkerPresent: false,
      runStatus: row?.status ?? null,
      deliveryStartedAt: null,
      dispatchedConfigHash: row?.dispatched_config_hash ?? null,
      deliveryResolution: row?.delivery_resolution ?? null,
      reason: `Dispatch claim COMMIT acknowledgement was lost; fresh read confirmed no delivery marker was committed (${commitErr.message}).`,
    };
  } catch (verifyErr) {
    const verifyMsg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
    return {
      status: 'commit_uncertain',
      committedState: 'unverifiable',
      committedMarkerPresent: false,
      runStatus: null,
      deliveryStartedAt: null,
      dispatchedConfigHash: null,
      deliveryResolution: null,
      reason: `Dispatch claim COMMIT acknowledgement was lost (${commitErr.message}) and fresh verification query failed (${verifyMsg}).`,
    };
  }
}

/**
 * Durably claims single-dispatch authority for a V1 generic digest run BEFORE
 * any outbound provider HTTP call.
 *
 * Acquires PostgreSQL row locks in strict H-13 + 5A order:
 *   conversations(schedule.conv_id) -> schedules ->
 *   users (FOR SHARE) -> workspace_members (FOR SHARE, org) ->
 *   service_credentials ORDER BY id ASC (FOR SHARE) -> schedule_runs
 *
 * Writes `delivery_started_at`, `dispatched_config`, and `dispatched_config_hash`
 * from the re-verified config in one conditional UPDATE, commits, releases the
 * database connection completely, and grants delivery authority ONLY when
 * `rowCount === 1` and `COMMIT` is confirmed.
 *
 * Once committed, the durable marker is NEVER cleared (even on subsequent abort
 * or provider failure), preventing automatic replay.
 */
export async function claimGenericDigestDispatch(
  input: ClaimGenericDigestDispatchInput,
): Promise<ClaimGenericDigestDispatchResult> {
  if (input.signal?.aborted) {
    return {
      status: 'aborted',
      reason: 'Dispatch claim aborted before opening database transaction.',
    };
  }

  if (
    !isUuid(input.runId) ||
    !isUuid(input.expectedScheduleId) ||
    !Number.isSafeInteger(input.expectedScheduleVersion) ||
    input.expectedScheduleVersion < 1 ||
    !HEX_SHA256_RE.test(input.expectedConfigHash)
  ) {
    return {
      status: 'not_eligible',
      reason: 'Invalid dispatch claim parameters.',
    };
  }

  const expectedCredSet = new Set<string>();
  if (input.expectedCredentialIds) {
    for (const id of input.expectedCredentialIds) {
      if (typeof id === 'string' && isUuid(id)) {
        expectedCredSet.add(id.toLowerCase());
      }
    }
  }

  const maxAttempts = Math.max(1, input.maxLinkageRetries ?? 3);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (input.signal?.aborted) {
      return {
        status: 'aborted',
        reason: 'Dispatch claim aborted before acquiring H-13 locks.',
      };
    }

    const client = await input.pool.connect();
    let connectionErr: Error | undefined;
    const onError = (err: unknown) => {
      connectionErr = err instanceof Error ? err : new Error(String(err));
    };
    (client as { on?: (ev: string, fn: (err: unknown) => void) => void }).on?.('error', onError);

    let released = false;
    const releaseClient = (err?: Error) => {
      if (released) return;
      released = true;
      (
        client as { removeListener?: (ev: string, fn: (err: unknown) => void) => void }
      ).removeListener?.('error', onError);
      client.release(err);
    };

    let updateSucceeded = false;
    let commitAttempted = false;

    try {
      await client.query('BEGIN');

      let validatedConfig: GenericDigestConfigV1 | null = null;
      let computedHash: string | null = null;

      const locked = await lockDigestRunWithContext(client, input.runId, {
        lockRunConv: false,
        afterScheduleLock: async ({ scheduleConv, schedule }) => {
          if (input.signal?.aborted) {
            throw new ClaimEarlyRejectError(
              'aborted',
              'Dispatch claim aborted after locking schedule.',
            );
          }

          if (schedule.id !== input.expectedScheduleId) {
            throw new ClaimEarlyRejectError(
              'not_eligible',
              'Locked schedule ID does not match expected schedule ID.',
            );
          }
          if (schedule.kind !== 'digest') {
            throw new ClaimEarlyRejectError(
              'not_eligible',
              `Schedule kind '${schedule.kind ?? 'plan'}' is not a V1 generic digest.`,
            );
          }
          if (schedule.version !== input.expectedScheduleVersion) {
            throw new ClaimEarlyRejectError(
              'not_eligible',
              'Schedule version changed before dispatch claim.',
            );
          }
          if (schedule.digest_approved_at == null) {
            throw new ClaimEarlyRejectError(
              'not_eligible',
              'Generic digest schedule is missing durable approval timestamp.',
            );
          }
          if (
            typeof schedule.digest_config_hash !== 'string' ||
            !HEX_SHA256_RE.test(schedule.digest_config_hash) ||
            schedule.digest_config_hash !== input.expectedConfigHash
          ) {
            throw new ClaimEarlyRejectError(
              'not_eligible',
              'Schedule digest_config_hash changed or is invalid.',
            );
          }

          const validated = validateGenericDigestConfigV1(schedule.digest_config, {
            plugins: input.plugins,
          });
          if (!validated.ok) {
            throw new ClaimEarlyRejectError('not_eligible', validated.error);
          }

          let hash: string;
          try {
            hash = digestHash(validated.value, schedule.recurrence);
          } catch (err) {
            throw new ClaimEarlyRejectError(
              'not_eligible',
              err instanceof Error ? err.message : String(err),
            );
          }
          if (
            hash !== input.expectedConfigHash ||
            validated.value.configHash !== input.expectedConfigHash
          ) {
            throw new ClaimEarlyRejectError(
              'not_eligible',
              'Recomputed generic digest hash does not match approved hash.',
            );
          }

          if (!matchesLockedWorkspaceScope(validated.value, schedule, scheduleConv)) {
            throw new ClaimEarlyRejectError(
              'not_eligible',
              'Generic digest config workspace scope does not match locked schedule or conversation.',
            );
          }

          // Strict 5A local DB authority lock order:
          // users (FOR SHARE) -> workspace_members (FOR SHARE, org) -> service_credentials ORDER BY id ASC (FOR SHARE)
          const userRes = await client.query<{ status: string }>(
            'SELECT status FROM users WHERE id = $1 FOR SHARE',
            [schedule.user_id],
          );
          if (userRes.rows[0]?.status !== 'active') {
            throw new ClaimEarlyRejectError(
              'authority_revoked',
              'Schedule owner user account is not active.',
            );
          }

          if (validated.value.workspaceMode === 'organization') {
            const memberRes = await client.query<{ status: string }>(
              'SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE',
              [validated.value.workspaceId, schedule.user_id],
            );
            if (memberRes.rows[0]?.status !== 'active') {
              throw new ClaimEarlyRejectError(
                'authority_revoked',
                'Organization workspace membership is not active.',
              );
            }
          }

          const credIds = extractGenericDigestCredentialIds(validated.value, expectedCredSet);
          if (credIds.length > 0) {
            const credRes = await client.query<LockedCredentialRow>(
              `SELECT id, service, user_id, workspace_id, status
                 FROM service_credentials
                WHERE id = ANY($1::uuid[])
                ORDER BY id ASC
                FOR SHARE`,
              [credIds],
            );
            const credById = new Map<string, LockedCredentialRow>();
            for (const row of credRes.rows) {
              credById.set(row.id.toLowerCase(), row);
            }

            const bindings = [
              ...validated.value.sources.map((s) => s.binding),
              validated.value.destination.binding,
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
              const credRow = credById.get(idLower);
              if (!credRow) {
                if (expectedCredSet.has(idLower)) {
                  throw new ClaimEarlyRejectError(
                    'authority_revoked',
                    `Credential for '${binding.pluginId}' was removed before dispatch.`,
                  );
                }
                continue;
              }
              assertCredentialRowAuthorized(
                credRow,
                schedule.user_id,
                validated.value.workspaceMode,
                validated.value.workspaceId,
                binding.pluginId,
                expectedPluginIdsByCredId.get(idLower),
              );
            }

            for (const expectedId of expectedCredSet) {
              const credRow = credById.get(expectedId);
              if (!credRow) {
                throw new ClaimEarlyRejectError(
                  'authority_revoked',
                  'Snapshotted credential was removed before dispatch.',
                );
              }
              assertCredentialRowAuthorized(
                credRow,
                schedule.user_id,
                validated.value.workspaceMode,
                validated.value.workspaceId,
                expectedId,
                expectedPluginIdsByCredId.get(expectedId),
              );
            }
          }

          if (input.verifyLocalInTx) {
            const localRes = await input.verifyLocalInTx(client, {
              userId: schedule.user_id,
              workspaceMode: validated.value.workspaceMode,
              workspaceId: validated.value.workspaceId,
              config: validated.value,
            });
            if (!localRes.ok) {
              throw new ClaimEarlyRejectError('authority_revoked', localRes.reason);
            }
          }

          validatedConfig = validated.value;
          computedHash = hash;
        },
      });

      if (!locked || !validatedConfig || !computedHash) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'not_eligible',
          reason: 'Schedule run not found for dispatch claim.',
        };
      }

      if (locked.run.delivery_started_at != null || locked.run.delivery_resolution != null) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'lost_claim',
          reason: 'Schedule run already has a durable delivery marker or resolution.',
        };
      }

      if (locked.run.status !== 'planning') {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'lost_claim',
          reason: `Schedule run is no longer planning (status=${locked.run.status}).`,
        };
      }

      if (
        locked.run.schedule_id !== input.expectedScheduleId ||
        locked.run.schedule_version !== input.expectedScheduleVersion
      ) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'not_eligible',
          reason: 'Schedule run schedule ID or version does not match claim candidate.',
        };
      }

      const eligible = await isScheduleRunStatusEligible(client, locked.schedule, locked.run);
      if (!eligible) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'not_eligible',
          reason: `Schedule status '${locked.schedule.status}' is not eligible for trigger '${locked.run.trigger}'.`,
        };
      }

      // Final abort check right before issuing the durable write-once UPDATE.
      if (input.signal?.aborted) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'aborted',
          reason: 'Dispatch claim aborted immediately before durable UPDATE.',
        };
      }

      const claimAt = resolveNow(input.now);
      const updated = await client.query<{
        id: string;
        schedule_version: number;
        dispatched_config_hash: string;
        delivery_started_at: string;
      }>(
        `UPDATE schedule_runs
            SET delivery_started_at = $4,
                dispatched_config = $5::jsonb,
                dispatched_config_hash = $6,
                updated_at = $4
          WHERE id = $1
            AND schedule_id = $2
            AND schedule_version = $3
            AND status = 'planning'
            AND delivery_started_at IS NULL
            AND delivery_resolution IS NULL
         RETURNING id,
                   schedule_version,
                   dispatched_config_hash,
                   delivery_started_at::text AS delivery_started_at`,
        [
          locked.run.id,
          locked.schedule.id,
          input.expectedScheduleVersion,
          claimAt,
          JSON.stringify(validatedConfig),
          computedHash,
        ],
      );

      if (updated.rowCount !== 1 || !updated.rows[0]) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'lost_claim',
          reason: 'Conditional dispatch claim updated 0 rows.',
        };
      }

      updateSucceeded = true;
      const claimedRow = updated.rows[0];
      commitAttempted = true;
      await client.query('COMMIT');
      releaseClient(connectionErr);

      return {
        status: 'claimed',
        runId: claimedRow.id,
        scheduleId: locked.schedule.id,
        scheduleVersion: Number(claimedRow.schedule_version),
        dispatchedConfig: validatedConfig,
        dispatchedConfigHash: claimedRow.dispatched_config_hash,
        deliveryStartedAt: claimedRow.delivery_started_at,
      };
    } catch (error) {
      if (updateSucceeded && commitAttempted) {
        // Ambiguous COMMIT (lost ACK / broken connection): evict failed client,
        // NEVER grant provider delivery authority, NEVER clear any marker, and
        // verify persisted DB state on a fresh connection.
        const commitErr = error instanceof Error ? error : new Error(String(error));
        releaseClient(commitErr);
        return verifyAmbiguousClaimCommit(input.pool, input.runId, commitErr);
      }

      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        if (!connectionErr) {
          connectionErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
        }
      }
      releaseClient(connectionErr);

      if (error instanceof ClaimEarlyRejectError) {
        return { status: error.status, reason: error.reason };
      }
      if (error instanceof DigestLockLinkageChangedError && attempt < maxAttempts) {
        continue;
      }
      throw error;
    } finally {
      releaseClient(connectionErr);
    }
  }

  return {
    status: 'not_eligible',
    reason: 'Exceeded H-13 linkage retry limit while attempting dispatch claim.',
  };
}

/**
 * Transitions a pre-dispatch `planning` run to a non-sent terminal/failure
 * status strictly under H-13 lock and ONLY when `status = 'planning' AND
 * delivery_started_at IS NULL AND delivery_resolution IS NULL`.
 *
 * Guarantees a losing worker finishing a slow read late can NEVER overwrite
 * a winning worker's durable dispatch marker or snapshot, and preserves
 * `delivery = NULL` per `schedule_runs_delivery_check`.
 */
export async function failGenericDigestRunBeforeDispatch(
  input: FailGenericDigestRunBeforeDispatchInput,
): Promise<FailGenericDigestRunBeforeDispatchResult> {
  if (!PRE_DISPATCH_FAILURE_STATUSES.has(input.status)) {
    throw new RangeError(`Unsupported pre-dispatch failure status: ${String(input.status)}`);
  }
  if (!isUuid(input.runId)) {
    return { updated: false };
  }

  return withDigestLockRetry(input.pool, async (client) => {
    const locked = await lockDigestRunWithContext(client, input.runId, { lockRunConv: false });
    if (!locked) {
      return { updated: false };
    }
    const { run } = locked;
    const hasDeliveryMarker = run.delivery_started_at != null;
    const deliveryResolution = run.delivery_resolution ?? null;

    if (
      (input.expectedScheduleId !== undefined && run.schedule_id !== input.expectedScheduleId) ||
      (input.expectedScheduleVersion !== undefined &&
        run.schedule_version !== input.expectedScheduleVersion) ||
      run.status !== 'planning' ||
      hasDeliveryMarker ||
      deliveryResolution !== null
    ) {
      return {
        updated: false,
        currentStatus: run.status,
        hasDeliveryMarker,
        deliveryResolution,
      };
    }

    const updatedAt = resolveNow(input.now);
    const res = await client.query(
      `UPDATE schedule_runs
          SET status = $2,
              error = $3,
              delivery = NULL,
              updated_at = $4
        WHERE id = $1
          AND status = 'planning'
          AND delivery_started_at IS NULL
          AND delivery_resolution IS NULL`,
      [run.id, input.status, input.error, updatedAt],
    );

    const updated = (res.rowCount ?? 0) === 1;
    return {
      updated,
      currentStatus: updated ? input.status : run.status,
      hasDeliveryMarker,
      deliveryResolution,
    };
  });
}

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const WHITESPACE_OR_CONTROL_RE = /[\s\u0000-\u001F\u007F]/;
const MAX_EXTERNAL_ID_LEN = 512;
const MAX_PERMALINK_LEN = 2048;

export type GenericDigestUnknownReasonCode =
  | 'timeout'
  | 'aborted_after_dispatch'
  | 'invalid_receipt'
  | 'provider_uncertain'
  | 'commit_uncertain'
  | 'unknown';

const UNKNOWN_REASON_MESSAGES: Readonly<Record<GenericDigestUnknownReasonCode, string>> = {
  timeout: `${DIGEST_DELIVERY_UNKNOWN}: Hết thời gian chờ phản hồi sau khi bắt đầu gửi bản tin. Hệ thống tạm dừng tự động gửi lại để tránh trùng lặp.`,
  aborted_after_dispatch: `${DIGEST_DELIVERY_UNKNOWN}: Lượt gửi bản tin bị ngắt sau khi bắt đầu gửi. Hệ thống tạm dừng tự động gửi lại để tránh trùng lặp.`,
  invalid_receipt: `${DIGEST_DELIVERY_UNKNOWN}: Đã bắt đầu gửi bản tin nhưng biên nhận trả về không hợp lệ. Hệ thống tạm dừng tự động gửi lại để tránh trùng lặp.`,
  provider_uncertain: `${DIGEST_DELIVERY_UNKNOWN}: Đã bắt đầu gửi bản tin nhưng trạng thái từ dịch vụ đích chưa rõ ràng. Hệ thống tạm dừng tự động gửi lại để tránh trùng lặp.`,
  commit_uncertain: `${DIGEST_DELIVERY_UNKNOWN}: Không nhận được xác nhận lưu kết quả sau khi gửi bản tin. Hệ thống tạm dừng tự động gửi lại để tránh trùng lặp.`,
  unknown: DIGEST_DELIVERY_UNKNOWN_MESSAGE,
};

export interface CompleteGenericDigestDeliveryInput {
  pool: pg.Pool;
  runId: string;
  expectedScheduleId: string;
  expectedScheduleVersion: number;
  expectedDispatchedConfigHash: string;
  expectedDeliveryStartedAt: Date | string;
  receipt: DeliveryReceipt;
  now?: Date | (() => Date);
  maxLinkageRetries?: number;
}

export type CompleteGenericDigestDeliveryResult =
  | {
      status: 'completed';
      runId: string;
      delivery: GenericDigestDelivery;
    }
  | {
      status: 'invalid_receipt';
      reason: string;
    }
  | {
      status: 'stale_run';
      currentStatus: string | null;
      deliveryResolution: string | null;
      reason: string;
    }
  | {
      status: 'commit_uncertain';
      committedState: 'committed' | 'rolled_back' | 'unverifiable';
      runStatus: string | null;
      delivery: GenericDigestDelivery | null;
      deliveryStartedAt: string | null;
      deliveryResolution: string | null;
      reason: string;
    };

export interface MarkGenericDigestNeedsAttentionInput {
  pool: pg.Pool;
  runId: string;
  expectedScheduleId: string;
  expectedScheduleVersion: number;
  expectedDispatchedConfigHash?: string;
  expectedDeliveryStartedAt: Date | string;
  reason?: GenericDigestUnknownReasonCode | string;
  now?: Date | (() => Date);
  maxLinkageRetries?: number;
}

export type MarkGenericDigestNeedsAttentionResult =
  | {
      status: 'marked';
      runId: string;
      error: string;
      messageCreated: boolean;
    }
  | {
      status: 'stale_run';
      currentStatus: string | null;
      deliveryResolution: string | null;
      reason: string;
    }
  | {
      status: 'commit_uncertain';
      committedState: 'committed' | 'rolled_back' | 'unverifiable';
      runStatus: string | null;
      deliveryStartedAt: string | null;
      deliveryResolution: string | null;
      reason: string;
    };

export function validateDeliveryReceipt(
  receipt: unknown,
): { ok: true; externalId: string; permalink?: string } | { ok: false; reason: string } {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return { ok: false, reason: 'Delivery receipt must be a plain object.' };
  }
  const rec = receipt as { externalId?: unknown; permalink?: unknown };
  if (typeof rec.externalId !== 'string') {
    return { ok: false, reason: 'Delivery receipt externalId must be a non-empty string.' };
  }
  const externalId = rec.externalId.trim();
  if (
    externalId.length === 0 ||
    externalId.length > MAX_EXTERNAL_ID_LEN ||
    CONTROL_CHAR_RE.test(externalId)
  ) {
    return { ok: false, reason: 'Delivery receipt externalId is empty or contains invalid characters.' };
  }
  if (rec.permalink !== undefined) {
    if (
      typeof rec.permalink !== 'string' ||
      rec.permalink.length === 0 ||
      rec.permalink.length > MAX_PERMALINK_LEN ||
      WHITESPACE_OR_CONTROL_RE.test(rec.permalink)
    ) {
      return { ok: false, reason: 'Delivery receipt permalink is malformed or contains whitespace/control characters.' };
    }
    let parsed: URL;
    try {
      parsed = new URL(rec.permalink);
    } catch {
      return { ok: false, reason: 'Delivery receipt permalink is not a valid URL.' };
    }
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
      return { ok: false, reason: 'Delivery receipt permalink must use https:// with a valid host and no embedded credentials.' };
    }
    return { ok: true, externalId, permalink: rec.permalink };
  }
  return { ok: true, externalId };
}

function sanitizeUnknownReason(reason?: GenericDigestUnknownReasonCode | string): string {
  if (typeof reason === 'string') {
    const key = reason.trim();
    if (Object.prototype.hasOwnProperty.call(UNKNOWN_REASON_MESSAGES, key)) {
      return UNKNOWN_REASON_MESSAGES[key as GenericDigestUnknownReasonCode];
    }
  }
  return DIGEST_DELIVERY_UNKNOWN_MESSAGE;
}

function normalizeTimestampParam(value: Date | string): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : trimmed;
}

async function verifyAmbiguousCompletionCommit(
  pool: pg.Pool,
  runId: string,
  expectedExternalId: string,
  commitErr: Error,
): Promise<Extract<CompleteGenericDigestDeliveryResult, { status: 'commit_uncertain' }>> {
  try {
    const res = await pool.query<{
      status: string;
      delivery: GenericDigestDelivery | null;
      delivery_started_at: string | null;
      delivery_resolution: string | null;
    }>(
      `SELECT status,
              delivery,
              delivery_started_at::text AS delivery_started_at,
              delivery_resolution
         FROM schedule_runs
        WHERE id = $1`,
      [runId],
    );
    const row = res.rows[0];
    if (
      row &&
      row.status === 'digest_sent' &&
      row.delivery != null &&
      row.delivery_resolution == null &&
      typeof row.delivery.externalId === 'string' &&
      row.delivery.externalId === expectedExternalId &&
      row.delivery.manualResolution == null
    ) {
      return {
        status: 'commit_uncertain',
        committedState: 'committed',
        runStatus: row.status,
        delivery: row.delivery,
        deliveryStartedAt: row.delivery_started_at,
        deliveryResolution: row.delivery_resolution,
        reason: `Delivery completion COMMIT acknowledgement was lost; fresh read confirmed digest_sent (${commitErr.message}).`,
      };
    }
    return {
      status: 'commit_uncertain',
      committedState: 'rolled_back',
      runStatus: row?.status ?? null,
      delivery: row?.delivery ?? null,
      deliveryStartedAt: row?.delivery_started_at ?? null,
      deliveryResolution: row?.delivery_resolution ?? null,
      reason: `Delivery completion COMMIT acknowledgement was lost; fresh read confirmed completion was not committed (${commitErr.message}).`,
    };
  } catch (verifyErr) {
    const verifyMsg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
    return {
      status: 'commit_uncertain',
      committedState: 'unverifiable',
      runStatus: null,
      delivery: null,
      deliveryStartedAt: null,
      deliveryResolution: null,
      reason: `Delivery completion COMMIT acknowledgement was lost (${commitErr.message}) and fresh verification query failed (${verifyMsg}).`,
    };
  }
}

async function verifyAmbiguousNeedsAttentionCommit(
  pool: pg.Pool,
  runId: string,
  commitErr: Error,
): Promise<Extract<MarkGenericDigestNeedsAttentionResult, { status: 'commit_uncertain' }>> {
  try {
    const res = await pool.query<{
      status: string;
      delivery_started_at: string | null;
      delivery_resolution: string | null;
    }>(
      `SELECT status,
              delivery_started_at::text AS delivery_started_at,
              delivery_resolution
         FROM schedule_runs
        WHERE id = $1`,
      [runId],
    );
    const row = res.rows[0];
    if (row && row.status === 'needs_attention') {
      return {
        status: 'commit_uncertain',
        committedState: 'committed',
        runStatus: row.status,
        deliveryStartedAt: row.delivery_started_at,
        deliveryResolution: row.delivery_resolution,
        reason: `Needs-attention COMMIT acknowledgement was lost; fresh read confirmed needs_attention (${commitErr.message}).`,
      };
    }
    return {
      status: 'commit_uncertain',
      committedState: 'rolled_back',
      runStatus: row?.status ?? null,
      deliveryStartedAt: row?.delivery_started_at ?? null,
      deliveryResolution: row?.delivery_resolution ?? null,
      reason: `Needs-attention COMMIT acknowledgement was lost; fresh read confirmed transition was not committed (${commitErr.message}).`,
    };
  } catch (verifyErr) {
    const verifyMsg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
    return {
      status: 'commit_uncertain',
      committedState: 'unverifiable',
      runStatus: null,
      deliveryStartedAt: null,
      deliveryResolution: null,
      reason: `Needs-attention COMMIT acknowledgement was lost (${commitErr.message}) and fresh verification query failed (${verifyMsg}).`,
    };
  }
}

/**
 * Persists a verified provider receipt for a claimed V1 generic digest run in a
 * fresh H-13 transaction. Builds `delivery` strictly from the immutable
 * `run.dispatched_config` snapshot (never from the mutable `schedules` row) and
 * never modifies the schedule row.
 */
export async function completeGenericDigestDelivery(
  input: CompleteGenericDigestDeliveryInput,
): Promise<CompleteGenericDigestDeliveryResult> {
  const validatedReceipt = validateDeliveryReceipt(input.receipt);
  if (!validatedReceipt.ok) {
    return {
      status: 'invalid_receipt',
      reason: validatedReceipt.reason,
    };
  }

  const expectedStartedAtParam = normalizeTimestampParam(input.expectedDeliveryStartedAt);
  if (
    !isUuid(input.runId) ||
    !isUuid(input.expectedScheduleId) ||
    !Number.isSafeInteger(input.expectedScheduleVersion) ||
    input.expectedScheduleVersion < 1 ||
    !HEX_SHA256_RE.test(input.expectedDispatchedConfigHash) ||
    !expectedStartedAtParam
  ) {
    return {
      status: 'stale_run',
      currentStatus: null,
      deliveryResolution: null,
      reason: 'Invalid completion guard parameters.',
    };
  }

  const maxAttempts = Math.max(1, input.maxLinkageRetries ?? 3);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const client = await input.pool.connect();
    let connectionErr: Error | undefined;
    const onError = (err: unknown) => {
      connectionErr = err instanceof Error ? err : new Error(String(err));
    };
    (client as { on?: (ev: string, fn: (err: unknown) => void) => void }).on?.('error', onError);

    let released = false;
    const releaseClient = (err?: Error) => {
      if (released) return;
      released = true;
      (
        client as { removeListener?: (ev: string, fn: (err: unknown) => void) => void }
      ).removeListener?.('error', onError);
      client.release(err);
    };

    let updateSucceeded = false;
    let commitAttempted = false;

    try {
      await client.query('BEGIN');
      const locked = await lockDigestRunWithContext(client, input.runId, { lockRunConv: false });
      if (!locked) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'stale_run',
          currentStatus: null,
          deliveryResolution: null,
          reason: 'Schedule run not found.',
        };
      }

      const { run } = locked;
      const parsedSnapshot = validateGenericDigestConfigV1(run.dispatched_config);
      if (
        run.schedule_id !== input.expectedScheduleId ||
        Number(run.schedule_version) !== input.expectedScheduleVersion ||
        run.status !== 'planning' ||
        run.delivery_started_at == null ||
        run.delivery_resolution != null ||
        run.dispatched_config_hash !== input.expectedDispatchedConfigHash ||
        !parsedSnapshot.ok ||
        parsedSnapshot.value.configHash !== run.dispatched_config_hash
      ) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'stale_run',
          currentStatus: run.status,
          deliveryResolution: run.delivery_resolution ?? null,
          reason: 'Run state, marker, resolution, or dispatched snapshot no longer matches claimed dispatch.',
        };
      }

      const snapshot = parsedSnapshot.value;
      const completedAt = resolveNow(input.now);
      const delivery: GenericDigestDelivery = {
        kind: 'digest',
        externalId: validatedReceipt.externalId,
        ...(validatedReceipt.permalink ? { permalink: validatedReceipt.permalink } : {}),
        destinationPluginId: snapshot.destination.pluginId,
        target: snapshot.destination.target,
        scheduleVersion: Number(run.schedule_version),
        configHash: run.dispatched_config_hash,
        sentAt: completedAt.toISOString(),
      };

      const updated = await client.query<{
        id: string;
        status: string;
        delivery: GenericDigestDelivery;
      }>(
        `UPDATE schedule_runs
            SET status = 'digest_sent',
                delivery = $5::jsonb,
                error = NULL,
                updated_at = $6
          WHERE id = $1
            AND schedule_id = $2
            AND schedule_version = $3
            AND status = 'planning'
            AND delivery_started_at = $4::timestamptz
            AND delivery_resolution IS NULL
            AND dispatched_config_hash = $7
         RETURNING id, status, delivery`,
        [
          run.id,
          input.expectedScheduleId,
          input.expectedScheduleVersion,
          expectedStartedAtParam,
          JSON.stringify(delivery),
          completedAt,
          input.expectedDispatchedConfigHash,
        ],
      );

      if (updated.rowCount !== 1 || !updated.rows[0]) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'stale_run',
          currentStatus: run.status,
          deliveryResolution: run.delivery_resolution ?? null,
          reason: 'Conditional completion UPDATE matched 0 rows.',
        };
      }

      updateSucceeded = true;
      const savedDelivery = updated.rows[0].delivery;
      commitAttempted = true;
      await client.query('COMMIT');
      releaseClient(connectionErr);

      return {
        status: 'completed',
        runId: updated.rows[0].id,
        delivery: savedDelivery,
      };
    } catch (error) {
      if (updateSucceeded && commitAttempted) {
        const commitErr = error instanceof Error ? error : new Error(String(error));
        releaseClient(commitErr);
        return verifyAmbiguousCompletionCommit(
          input.pool,
          input.runId,
          validatedReceipt.externalId,
          commitErr,
        );
      }

      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        if (!connectionErr) {
          connectionErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
        }
      }
      releaseClient(connectionErr);

      if (error instanceof DigestLockLinkageChangedError && attempt < maxAttempts) {
        continue;
      }
      throw error;
    } finally {
      releaseClient(connectionErr);
    }
  }

  return {
    status: 'stale_run',
    currentStatus: null,
    deliveryResolution: null,
    reason: 'Exceeded H-13 linkage retry limit while completing delivery.',
  };
}

/**
 * Transitions a claimed V1 generic digest run with an uncertain delivery outcome
 * (timeout, abort, missing/invalid receipt, transport error) to `needs_attention`
 * while preserving the immutable dispatched snapshot & marker and appending at
 * most one `planning_error` message to `run.conv_id`.
 */
export async function markGenericDigestNeedsAttention(
  input: MarkGenericDigestNeedsAttentionInput,
): Promise<MarkGenericDigestNeedsAttentionResult> {
  const expectedStartedAtParam = normalizeTimestampParam(input.expectedDeliveryStartedAt);
  if (
    !isUuid(input.runId) ||
    !isUuid(input.expectedScheduleId) ||
    !Number.isSafeInteger(input.expectedScheduleVersion) ||
    input.expectedScheduleVersion < 1 ||
    !expectedStartedAtParam
  ) {
    return {
      status: 'stale_run',
      currentStatus: null,
      deliveryResolution: null,
      reason: 'Invalid needs-attention guard parameters.',
    };
  }

  const sanitizedError = sanitizeUnknownReason(input.reason);
  const messages = new MessageRepo(input.pool);
  const maxAttempts = Math.max(1, input.maxLinkageRetries ?? 3);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const client = await input.pool.connect();
    let connectionErr: Error | undefined;
    const onError = (err: unknown) => {
      connectionErr = err instanceof Error ? err : new Error(String(err));
    };
    (client as { on?: (ev: string, fn: (err: unknown) => void) => void }).on?.('error', onError);

    let released = false;
    const releaseClient = (err?: Error) => {
      if (released) return;
      released = true;
      (
        client as { removeListener?: (ev: string, fn: (err: unknown) => void) => void }
      ).removeListener?.('error', onError);
      client.release(err);
    };

    let updateSucceeded = false;
    let commitAttempted = false;

    try {
      await client.query('BEGIN');
      const locked = await lockDigestRunWithContext(client, input.runId, { lockRunConv: true });
      if (!locked) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'stale_run',
          currentStatus: null,
          deliveryResolution: null,
          reason: 'Schedule run not found.',
        };
      }

      const { run } = locked;
      if (
        run.schedule_id !== input.expectedScheduleId ||
        Number(run.schedule_version) !== input.expectedScheduleVersion ||
        run.status !== 'planning' ||
        run.delivery_started_at == null ||
        run.delivery_resolution != null ||
        (input.expectedDispatchedConfigHash !== undefined &&
          run.dispatched_config_hash !== input.expectedDispatchedConfigHash)
      ) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'stale_run',
          currentStatus: run.status,
          deliveryResolution: run.delivery_resolution ?? null,
          reason: 'Run state, marker, resolution, or dispatched hash no longer matches claimed dispatch.',
        };
      }

      const updatedAt = resolveNow(input.now);
      const updated = await client.query<{ id: string; conv_id: string | null }>(
        `UPDATE schedule_runs
            SET status = 'needs_attention',
                delivery = NULL,
                error = $5,
                updated_at = $6
          WHERE id = $1
            AND schedule_id = $2
            AND schedule_version = $3
            AND status = 'planning'
            AND delivery_started_at = $4::timestamptz
            AND delivery_resolution IS NULL
            AND ($7::text IS NULL OR dispatched_config_hash = $7)
         RETURNING id, conv_id`,
        [
          run.id,
          input.expectedScheduleId,
          input.expectedScheduleVersion,
          expectedStartedAtParam,
          sanitizedError,
          updatedAt,
          input.expectedDispatchedConfigHash ?? null,
        ],
      );

      if (updated.rowCount !== 1 || !updated.rows[0]) {
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'stale_run',
          currentStatus: run.status,
          deliveryResolution: run.delivery_resolution ?? null,
          reason: 'Conditional needs-attention UPDATE matched 0 rows.',
        };
      }

      const convId = updated.rows[0].conv_id;
      let messageCreated = false;
      if (convId) {
        const first = (
          await client.query<{ id: string }>(
            "SELECT id FROM messages WHERE conv_id = $1 AND metadata->>'type' = 'schedule_run' ORDER BY created_at, id LIMIT 1",
            [convId],
          )
        ).rows[0];
        await messages.createMessage(
          convId,
          'system',
          `Lỗi: ${sanitizedError}`,
          { type: 'planning_error', ...(first ? { replyToMessageId: first.id } : {}) },
          client,
        );
        messageCreated = true;
      }

      updateSucceeded = true;
      commitAttempted = true;
      await client.query('COMMIT');
      releaseClient(connectionErr);

      return {
        status: 'marked',
        runId: updated.rows[0].id,
        error: sanitizedError,
        messageCreated,
      };
    } catch (error) {
      if (updateSucceeded && commitAttempted) {
        const commitErr = error instanceof Error ? error : new Error(String(error));
        releaseClient(commitErr);
        return verifyAmbiguousNeedsAttentionCommit(input.pool, input.runId, commitErr);
      }

      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        if (!connectionErr) {
          connectionErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
        }
      }
      releaseClient(connectionErr);

      if (error instanceof DigestLockLinkageChangedError && attempt < maxAttempts) {
        continue;
      }
      throw error;
    } finally {
      releaseClient(connectionErr);
    }
  }

  return {
    status: 'stale_run',
    currentStatus: null,
    deliveryResolution: null,
    reason: 'Exceeded H-13 linkage retry limit while marking needs_attention.',
  };
}

/**
 * Builds the persisted `delivery` JSONB payload for manual `mark_sent`
 * confirmation of a V1 generic digest run strictly from its immutable
 * `dispatched_config` snapshot (NEVER from the mutable `schedules` row).
 * Deliberately omits `externalId` so manual confirmations never fabricate a
 * provider receipt ID.
 */
export function buildConfirmedGenericDigestDelivery(input: {
  dispatchedConfig: unknown;
  dispatchedConfigHash: string | null | undefined;
  scheduleVersion: number;
  resolvedAtIso: string;
  resolvedBy: string;
}): GenericDigestDelivery {
  const snapshot = isGenericDigestDispatchedSnapshot(input.dispatchedConfig)
    ? input.dispatchedConfig
    : null;
  const destinationPluginId = snapshot ? snapshot.destination.pluginId : 'unknown';
  const target = snapshot ? { ...snapshot.destination.target } : {};
  const configHash =
    typeof input.dispatchedConfigHash === 'string' && input.dispatchedConfigHash.length > 0
      ? input.dispatchedConfigHash
      : snapshot && typeof snapshot.configHash === 'string'
        ? snapshot.configHash
        : '';

  return {
    kind: 'digest',
    destinationPluginId,
    target,
    scheduleVersion: Number(input.scheduleVersion),
    configHash,
    manualConfirmedAt: input.resolvedAtIso,
    manualResolution: {
      status: 'confirmed_sent',
      resolvedAt: input.resolvedAtIso,
      manualConfirmedAt: input.resolvedAtIso,
      resolvedBy: input.resolvedBy,
    },
  };
}

function verifyLockedCredentialsForConfig(input: {
  config: GenericDigestConfigV1;
  ownerUserId: string;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  credById: ReadonlyMap<string, LockedCredentialRow>;
  expectedCredSet: ReadonlySet<string>;
}): { ok: true } | { ok: false; reason: string } {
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

  try {
    for (const binding of bindings) {
      if (!isUuid(binding.credentialId)) continue;
      const idLower = binding.credentialId.toLowerCase();
      const credRow = input.credById.get(idLower);
      if (!credRow) {
        if (input.expectedCredSet.has(idLower)) {
          return { ok: false, reason: `Credential for '${binding.pluginId}' was removed before retry.` };
        }
        continue;
      }
      assertCredentialRowAuthorized(
        credRow,
        input.ownerUserId,
        input.workspaceMode,
        input.workspaceId,
        binding.pluginId,
        expectedPluginIdsByCredId.get(idLower),
      );
    }

    for (const expectedId of input.expectedCredSet) {
      const credRow = input.credById.get(expectedId);
      if (!credRow) {
        return { ok: false, reason: 'Snapshotted credential was removed before retry.' };
      }
      assertCredentialRowAuthorized(
        credRow,
        input.ownerUserId,
        input.workspaceMode,
        input.workspaceId,
        expectedId,
        expectedPluginIdsByCredId.get(expectedId),
      );
    }
    return { ok: true };
  } catch (err) {
    if (err instanceof ClaimEarlyRejectError) {
      return { ok: false, reason: err.reason };
    }
    throw err;
  }
}

export interface V1RetryLiveCheckResult {
  ok: boolean;
  verifiedHash?: string;
  expectedCredentialIds?: ReadonlySet<string>;
  reason?: string;
}

export interface LegacyDeliveryResolutionHooks<TLegacyKind extends string> {
  /** Classifies a non-V1 run awaiting delivery resolution (or returns null). */
  classifyUnknown: (run: RunRow, schedule: ScheduleRow) => TLegacyKind | null;
  /** Builds the legacy `mark_sent` delivery payload for the classified kind. */
  buildConfirmedDelivery: (
    run: RunRow,
    schedule: ScheduleRow,
    legacyKind: TLegacyKind,
    resolvedAtIso: string,
    userId: string,
  ) => Record<string, unknown>;
  /** Runs the legacy `retry_new_run` validation in TX for the classified kind. */
  validateRetryInTx: (
    client: pg.PoolClient,
    run: RunRow,
    schedule: ScheduleRow,
    legacyKind: TLegacyKind,
  ) => Promise<void>;
}

export interface ResolveDigestDeliveryInTxInput<TLegacyKind extends string> {
  userId: string;
  runId: string;
  resolution: 'mark_sent' | 'retry_new_run';
  now: Date;
  scope?: ScheduleScope;
  plugins?: DigestPluginLookup;
  v1LiveCheck?: V1RetryLiveCheckResult;
  verifyV1LocalInTx?: VerifyGenericDigestLocalInTxFn;
  isReauthPauseReason: (schedule: ScheduleRow) => boolean;
  /** Optional hook to re-read the already-locked `schedule_runs` row via `ScheduleRepo.runForUpdate`. */
  reloadLockedRun?: (runId: string, client: pg.PoolClient) => Promise<RunRow | null>;
  messages: Pick<MessageRepo, 'createMessage'>;
  legacy: LegacyDeliveryResolutionHooks<TLegacyKind>;
  onNotFound: () => never;
  onConflict: (code: string, message?: string) => never;
}

export interface ResolveDigestDeliveryInTxResult {
  updatedRunRow: RunRow;
  followUpRunRow: RunRow | null;
  schedule: ScheduleRow;
}

/**
 * Unified H-13 locked delivery resolution handler for both V1 generic digests
 * (`kind = 'digest'` / V1 dispatched snapshot) and all 8 legacy digest kinds.
 *
 * Acquires PostgreSQL locks strictly in canonical H-13 + 5A order:
 *   conversations(schedule.conv_id) -> schedules ->
 *   users (FOR SHARE) -> workspace_members (FOR SHARE, org) ->
 *   service_credentials ORDER BY id ASC (FOR SHARE, V1 retry) ->
 *   schedule_runs -> conversations(run.conv_id)
 */
export async function resolveDigestDeliveryInTx<TLegacyKind extends string>(
  client: pg.PoolClient,
  input: ResolveDigestDeliveryInTxInput<TLegacyKind>,
): Promise<ResolveDigestDeliveryInTxResult> {
  const { userId, runId, resolution, now, scope } = input;
  const expectedCredSet = new Set<string>();
  if (input.v1LiveCheck?.expectedCredentialIds) {
    for (const id of input.v1LiveCheck.expectedCredentialIds) {
      if (typeof id === 'string' && isUuid(id)) {
        expectedCredSet.add(id.toLowerCase());
      }
    }
  }

  let userActive = false;
  let orgMemberChecked = false;
  let orgMemberActive = true;
  const lockedCredById = new Map<string, LockedCredentialRow>();

  const locked = await lockDigestRunWithContext(client, runId, {
    userId,
    scope,
    lockRunConv: true,
    afterScheduleLock: async ({ schedule }) => {
      const userRes = await client.query<{ status: string }>(
        'SELECT status FROM users WHERE id = $1 FOR SHARE',
        [userId],
      );
      userActive = userRes.rows[0]?.status === 'active';

      const isOrg = schedule.workspace_mode === 'organization';
      if (isOrg) {
        orgMemberChecked = true;
        if (!schedule.workspace_id || !isUuid(schedule.workspace_id)) {
          orgMemberActive = false;
        } else {
          const memberRes = await client.query<{ status: string }>(
            'SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 FOR SHARE',
            [schedule.workspace_id, userId],
          );
          orgMemberActive = memberRes.rows[0]?.status === 'active';
        }
      }

      if (resolution === 'retry_new_run' && schedule.kind === 'digest') {
        const credIds = extractGenericDigestCredentialIds(schedule.digest_config, expectedCredSet);
        if (credIds.length > 0) {
          const credRes = await client.query<LockedCredentialRow>(
            `SELECT id, service, user_id, workspace_id, status
               FROM service_credentials
              WHERE id = ANY($1::uuid[])
              ORDER BY id ASC
              FOR SHARE`,
            [credIds],
          );
          for (const row of credRes.rows) {
            lockedCredById.set(row.id.toLowerCase(), row);
          }
        }
      }
    },
  });

  if (!locked) {
    return input.onNotFound();
  }

  const { scheduleConv, schedule } = locked;
  const preliminaryV1Snapshot = isGenericDigestDispatchedSnapshot(locked.run.dispatched_config);
  const run =
    !preliminaryV1Snapshot && schedule.kind !== 'digest' && input.reloadLockedRun
      ? ((await input.reloadLockedRun(locked.run.id, client)) ?? locked.run)
      : locked.run;
  if (run.schedule_id !== schedule.id) {
    return input.onNotFound();
  }

  if (run.delivery_resolution != null) {
    return input.onConflict(
      'DELIVERY_ALREADY_RESOLVED',
      'Lượt chạy này đã được xử lý trạng thái gửi trước đó.',
    );
  }

  const hasV1Snapshot = isGenericDigestDispatchedSnapshot(run.dispatched_config);
  const legacyKind = hasV1Snapshot ? null : input.legacy.classifyUnknown(run, schedule);
  const isV1Run =
    run.status === 'needs_attention' &&
    run.delivery_started_at != null &&
    (hasV1Snapshot ||
      (legacyKind === null &&
        (schedule.kind === 'digest' ||
          (typeof run.error === 'string' && run.error.includes(DIGEST_DELIVERY_UNKNOWN)))));

  if (!isV1Run && legacyKind === null) {
    return input.onConflict(
      'RUN_NOT_AWAITING_DELIVERY_RESOLUTION',
      'Lượt chạy này không ở trạng thái chờ xác nhận kết quả gửi.',
    );
  }

  // Legacy digest kinds reject both mark_sent and retry_new_run on cancelled schedules.
  // V1 runs allow mark_sent even if the schedule was later edited, paused, or cancelled.
  if (!isV1Run && schedule.status === 'cancelled') {
    return input.onConflict('SCHEDULE_CLOSED');
  }

  if (!userActive) {
    return input.onConflict('REAUTHORIZATION_REQUIRED', 'Tài khoản người dùng không còn hoạt động.');
  }
  if (orgMemberChecked && !orgMemberActive) {
    return input.onConflict(
      'REAUTHORIZATION_REQUIRED',
      'Quyền thành viên trong Tổ chức không còn hiệu lực.',
    );
  }

  const resolvedAtIso = now.toISOString();
  const targetConvId = run.conv_id ?? schedule.conv_id;

  if (resolution === 'mark_sent') {
    const deliveryPayload: Record<string, unknown> = isV1Run
      ? (buildConfirmedGenericDigestDelivery({
          dispatchedConfig: run.dispatched_config,
          dispatchedConfigHash: run.dispatched_config_hash,
          scheduleVersion: run.schedule_version,
          resolvedAtIso,
          resolvedBy: userId,
        }) as unknown as Record<string, unknown>)
      : input.legacy.buildConfirmedDelivery(run, schedule, legacyKind!, resolvedAtIso, userId);

    const updatedRes = await client.query<RunRow>(
      `UPDATE schedule_runs
          SET status = 'digest_sent',
              error = NULL,
              delivery = $2::jsonb,
              delivery_resolution = 'confirmed_sent',
              delivery_resolved_at = $3,
              delivery_resolved_by = $4,
              updated_at = $3
        WHERE id = $1
          AND status = 'needs_attention'
          AND delivery_started_at IS NOT NULL
          AND delivery_resolution IS NULL
       RETURNING *`,
      [run.id, JSON.stringify(deliveryPayload), now, userId],
    );
    if (updatedRes.rowCount !== 1 || !updatedRes.rows[0]) {
      return input.onConflict(
        'DELIVERY_ALREADY_RESOLVED',
        'Lượt chạy này đã được xử lý trạng thái gửi trước đó.',
      );
    }

    const auditText =
      'Người dùng đã xác nhận thủ công rằng báo cáo của lượt chạy này đã được gửi tới đích.';
    await input.messages.createMessage(
      targetConvId,
      'system',
      auditText,
      {
        type: 'schedule_delivery_resolved',
        scheduleId: schedule.id,
        runId: run.id,
        resolution: 'mark_sent',
        deliveryResolution: 'confirmed_sent',
        resolvedAt: resolvedAtIso,
        resolvedBy: userId,
      },
      client,
    );

    return {
      updatedRunRow: updatedRes.rows[0],
      followUpRunRow: null,
      schedule,
    };
  }

  // Branch B: resolution === 'retry_new_run'
  if (isV1Run) {
    if (schedule.status === 'cancelled') {
      return input.onConflict('SCHEDULE_CLOSED');
    }
    if (schedule.status === 'paused') {
      return input.onConflict(
        input.isReauthPauseReason(schedule) ? 'REAUTHORIZATION_REQUIRED' : 'SCHEDULE_PAUSED',
      );
    }
    const isCompletedOnce =
      schedule.status === 'completed' && schedule.recurrence?.type === 'once';
    if (schedule.status !== 'active' && !isCompletedOnce) {
      return input.onConflict('SCHEDULE_CLOSED');
    }
    if (schedule.kind !== 'digest') {
      return input.onConflict('CONFIG_CHANGED_SINCE_RUN');
    }
    if (!isValidGenericDigestSnapshotForRetry(run.dispatched_config, run.dispatched_config_hash)) {
      return input.onConflict('MISSING_DISPATCH_SNAPSHOT');
    }
    const snapshotValidated = validateGenericDigestConfigV1(run.dispatched_config);
    if (!snapshotValidated.ok || snapshotValidated.value.configHash !== run.dispatched_config_hash) {
      return input.onConflict('MISSING_DISPATCH_SNAPSHOT');
    }
    let snapshotHash: string;
    try {
      snapshotHash = digestHash(snapshotValidated.value, schedule.recurrence);
    } catch {
      return input.onConflict('MISSING_DISPATCH_SNAPSHOT');
    }
    if (snapshotHash !== run.dispatched_config_hash) {
      return input.onConflict('MISSING_DISPATCH_SNAPSHOT');
    }
    if (
      run.schedule_version !== schedule.version ||
      !matchesDispatchedDigestConfig(run, schedule)
    ) {
      return input.onConflict('CONFIG_CHANGED_SINCE_RUN');
    }
    if (schedule.digest_approved_at == null) {
      return input.onConflict('REAUTHORIZATION_REQUIRED');
    }

    const validated = validateGenericDigestConfigV1(schedule.digest_config, {
      ...(input.plugins ? { plugins: input.plugins } : {}),
    });
    if (!validated.ok) {
      return input.onConflict('CONFIG_CHANGED_SINCE_RUN', validated.error);
    }
    let expectedHash: string;
    try {
      expectedHash = digestHash(validated.value, schedule.recurrence);
    } catch {
      return input.onConflict('CONFIG_CHANGED_SINCE_RUN');
    }
    if (
      expectedHash !== schedule.digest_config_hash ||
      validated.value.configHash !== schedule.digest_config_hash ||
      snapshotHash !== expectedHash ||
      JSON.stringify(canonicalizeJsonValue(snapshotValidated.value)) !==
        JSON.stringify(canonicalizeJsonValue(validated.value))
    ) {
      return input.onConflict('CONFIG_CHANGED_SINCE_RUN');
    }
    if (!matchesLockedWorkspaceScope(validated.value, schedule, scheduleConv)) {
      return input.onConflict('REAUTHORIZATION_REQUIRED');
    }
    if (
      !input.v1LiveCheck ||
      !input.v1LiveCheck.ok ||
      input.v1LiveCheck.verifiedHash !== expectedHash
    ) {
      return input.onConflict(
        'REAUTHORIZATION_REQUIRED',
        input.v1LiveCheck && !input.v1LiveCheck.ok ? input.v1LiveCheck.reason : undefined,
      );
    }

    const credCheck = verifyLockedCredentialsForConfig({
      config: validated.value,
      ownerUserId: schedule.user_id,
      workspaceMode: validated.value.workspaceMode,
      workspaceId: validated.value.workspaceId,
      credById: lockedCredById,
      expectedCredSet,
    });
    if (!credCheck.ok) {
      return input.onConflict('REAUTHORIZATION_REQUIRED', credCheck.reason);
    }

    if (input.verifyV1LocalInTx) {
      const localRes = await input.verifyV1LocalInTx(client, {
        userId: schedule.user_id,
        workspaceMode: validated.value.workspaceMode,
        workspaceId: validated.value.workspaceId,
        config: validated.value,
      });
      if (!localRes.ok) {
        return input.onConflict(localRes.code ?? 'REAUTHORIZATION_REQUIRED', localRes.reason);
      }
    }
  } else {
    await input.legacy.validateRetryInTx(client, run, schedule, legacyKind!);
  }

  const busy = await client.query(
    "SELECT 1 FROM schedule_runs WHERE schedule_id = $1 AND status = 'planning'",
    [schedule.id],
  );
  if (busy.rowCount) {
    return input.onConflict('RUN_IN_PROGRESS');
  }

  const newRunRes = await client.query<RunRow>(
    `INSERT INTO schedule_runs (
       schedule_id, schedule_version, trigger, due_at, status,
       dispatched_config, dispatched_config_hash
     )
     VALUES ($1, $2, 'manual', $3, 'planning', $4::jsonb, $5)
     RETURNING *`,
    [
      schedule.id,
      schedule.version,
      now,
      isV1Run ? null : schedule.digest_config ? JSON.stringify(schedule.digest_config) : null,
      isV1Run ? null : schedule.digest_config_hash ?? null,
    ],
  );
  const newRunRow = newRunRes.rows[0]!;

  const updatedOldRes = await client.query<RunRow>(
    `UPDATE schedule_runs
        SET delivery_resolution = 'retried_new_run',
            delivery_resolved_at = $2,
            delivery_resolved_by = $3,
            delivery_followup_run_id = $4,
            updated_at = $2
      WHERE id = $1
        AND status = 'needs_attention'
        AND delivery_started_at IS NOT NULL
        AND delivery_resolution IS NULL
     RETURNING *`,
    [run.id, now, userId, newRunRow.id],
  );
  if (updatedOldRes.rowCount !== 1 || !updatedOldRes.rows[0]) {
    return input.onConflict(
      'DELIVERY_ALREADY_RESOLVED',
      'Lượt chạy này đã được xử lý trạng thái gửi trước đó.',
    );
  }

  const auditText = `Người dùng đã xác nhận rủi ro gửi trùng và yêu cầu tạo lượt chạy bù mới (${newRunRow.id}).`;
  await input.messages.createMessage(
    targetConvId,
    'system',
    auditText,
    {
      type: 'schedule_delivery_resolved',
      scheduleId: schedule.id,
      runId: run.id,
      resolution: 'retry_new_run',
      deliveryResolution: 'retried_new_run',
      followUpRunId: newRunRow.id,
      confirmDuplicateRisk: true,
      resolvedAt: resolvedAtIso,
      resolvedBy: userId,
    },
    client,
  );

  return {
    updatedRunRow: updatedOldRes.rows[0],
    followUpRunRow: newRunRow,
    schedule,
  };
}
