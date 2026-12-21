import type pg from 'pg';
import {
  validateGenericDigestConfigV1,
  type DigestPluginLookup,
  type GenericDigestConfigV1,
} from '@wap/tool-schemas';
import type { Queryable, ScheduleRow } from '../../db/repositories/schedule-repo.js';
import { isUuid } from '../../db/repositories/uuid.js';
import {
  DigestLockLinkageChangedError,
  isScheduleRunStatusEligible,
  lockDigestRunWithContext,
  withDigestLockRetry,
  type LockedConversationRow,
} from './digest-locks.js';
import { digestHash, HEX_SHA256_RE } from './generic-digest-candidate.js';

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
