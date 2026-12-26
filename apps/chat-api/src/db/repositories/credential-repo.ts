import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { StepError, decryptCredentials, encryptCredentials } from '@wap/tool-adapters';
import { isPlainObject, isUnsafeObjectKey } from '@wap/tool-schemas';

export type CredentialStatus = 'active' | 'reconnect_required';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface NativeCredentialLookup {
  service: string;
  userId: string | null;
  workspaceId: string | null;
  expectedCredentialId?: string;
}

export interface NativeCredentialSnapshot {
  credentialId: string;
  service: string;
  userId: string | null;
  workspaceId: string | null;
  status: CredentialStatus;
  decryptedConfig: Record<string, unknown>;
  refreshState: 'idle' | 'refreshing';
  leaseExpired: boolean;
}

export interface NativeRefreshLeaseSnapshot {
  credentialId: string;
  service: string;
  userId: string | null;
  workspaceId: string | null;
  refreshAttemptId: string;
  leaseExpiresAt: Date;
  dbClockSkewMs?: number;
  decryptedConfig: Record<string, unknown>;
}

const DURABLE_NATIVE_GRANT_EPOCH_SERVICES = new Set(['github', 'trello']);

export class NativeGrantSchemaError extends Error {
  readonly status = 503;
  readonly code = 'NATIVE_GRANT_SCHEMA_UNAVAILABLE';

  constructor(
    message = 'Native grant epoch schema (0045_native_grant_epochs) is unavailable.',
  ) {
    super(message);
    this.name = 'NativeGrantSchemaError';
  }
}

function requiresDurableNativeGrantEpoch(service: string): boolean {
  return DURABLE_NATIVE_GRANT_EPOCH_SERVICES.has(service);
}

async function ensureAndLockNativeGrantEpoch(
  client: pg.PoolClient,
  service: string,
  userId: string,
): Promise<number | null> {
  await client.query('SAVEPOINT sp_native_epoch');
  try {
    await client.query(
      `INSERT INTO native_grant_epochs (service, user_id, version, updated_at)
       VALUES ($1, $2, 0, now())
       ON CONFLICT (service, user_id) DO NOTHING`,
      [service, userId],
    );
    const res = await client.query<{ version: number }>(
      `SELECT version
       FROM native_grant_epochs
       WHERE service = $1 AND user_id = $2
       FOR UPDATE`,
      [service, userId],
    );
    await client.query('RELEASE SAVEPOINT sp_native_epoch');
    return res.rows[0]?.version ?? 0;
  } catch (err: any) {
    if (err?.code === '42P01') {
      await client.query('ROLLBACK TO SAVEPOINT sp_native_epoch');
      await client.query('RELEASE SAVEPOINT sp_native_epoch');
      if (requiresDurableNativeGrantEpoch(service)) {
        throw new NativeGrantSchemaError();
      }
      return null;
    }
    throw err;
  }
}

async function bumpNativeGrantEpochAndClearStates(
  client: pg.PoolClient,
  service: string,
  userId: string,
): Promise<number | null> {
  await client.query('SAVEPOINT sp_native_epoch_bump');
  try {
    const res = await client.query<{ version: number }>(
      `INSERT INTO native_grant_epochs (service, user_id, version, updated_at)
       VALUES ($1, $2, 1, now())
       ON CONFLICT (service, user_id) DO UPDATE
       SET version = native_grant_epochs.version + 1,
           updated_at = now()
       RETURNING version`,
      [service, userId],
    );
    await client.query('RELEASE SAVEPOINT sp_native_epoch_bump');
    const nextVersion = res.rows[0]?.version ?? 1;
    await client.query('SAVEPOINT sp_native_state_clear');
    try {
      await client.query(
        `WITH victim AS (
           SELECT state_hash
           FROM plugin_oauth_states
           WHERE plugin_id = $1
             AND connector_id IS NULL
             AND user_id = $2
             AND (expected_grant_identity_version IS NULL OR expected_grant_identity_version < $3)
           ORDER BY state_hash ASC
           FOR UPDATE
         )
         DELETE FROM plugin_oauth_states p
         USING victim v
         WHERE p.state_hash = v.state_hash`,
        [service, userId, nextVersion],
      );
      await client.query('RELEASE SAVEPOINT sp_native_state_clear');
    } catch (err: any) {
      if (err?.code === '42P01' || err?.code === '42703') {
        await client.query('ROLLBACK TO SAVEPOINT sp_native_state_clear');
        await client.query('RELEASE SAVEPOINT sp_native_state_clear');
      } else {
        throw err;
      }
    }
    const legacyMode =
      service === 'github' ? 'connect_github' : service === 'trello' ? 'connect_trello' : null;
    if (legacyMode) {
      await client.query('SAVEPOINT sp_legacy_oauth_state_clear');
      try {
        await client.query(
          `WITH victim AS (
             SELECT id
             FROM oauth_states
             WHERE user_id = $1
               AND mode = $2
               AND used_at IS NULL
             ORDER BY id ASC
             FOR UPDATE
           )
           DELETE FROM oauth_states o
           USING victim v
           WHERE o.id = v.id`,
          [userId, legacyMode],
        );
        await client.query('RELEASE SAVEPOINT sp_legacy_oauth_state_clear');
      } catch (err: any) {
        if (err?.code === '42P01' || err?.code === '42703') {
          await client.query('ROLLBACK TO SAVEPOINT sp_legacy_oauth_state_clear');
          await client.query('RELEASE SAVEPOINT sp_legacy_oauth_state_clear');
        } else {
          throw err;
        }
      }
    }
    return nextVersion;
  } catch (err: any) {
    if (err?.code === '42P01') {
      await client.query('ROLLBACK TO SAVEPOINT sp_native_epoch_bump');
      await client.query('RELEASE SAVEPOINT sp_native_epoch_bump');
      if (requiresDurableNativeGrantEpoch(service)) {
        throw new NativeGrantSchemaError();
      }
      return null;
    }
    throw err;
  }
}

async function deleteRefreshLeaseBestEffort(
  client: pg.PoolClient,
  credentialIds: readonly string[],
): Promise<void> {
  if (credentialIds.length === 0) return;
  await client.query('SAVEPOINT sp_lease_cleanup');
  try {
    await client.query(
      'DELETE FROM credential_refresh_leases WHERE credential_id = ANY($1::uuid[])',
      [credentialIds],
    );
    await client.query('RELEASE SAVEPOINT sp_lease_cleanup');
  } catch (err: any) {
    if (err?.code === '42P01') {
      await client.query('ROLLBACK TO SAVEPOINT sp_lease_cleanup');
      await client.query('RELEASE SAVEPOINT sp_lease_cleanup');
      return;
    }
    throw err;
  }
}

async function deleteLockedServiceCredentials(
  client: pg.PoolClient,
  whereClause: string,
  params: readonly unknown[],
): Promise<void> {
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM service_credentials WHERE ${whereClause} ORDER BY id FOR UPDATE`,
    [...params],
  );
  if (existing.rows.length > 0) {
    const ids = existing.rows.map((r) => r.id);
    await deleteRefreshLeaseBestEffort(client, ids);
    await client.query('DELETE FROM service_credentials WHERE id = ANY($1::uuid[])', [ids]);
  }
}

function createNativeBindingMismatchError(reason: string): StepError {
  return new StepError({
    message: `Native credential binding check failed (${reason})`,
    category: 'AUTH_ERROR',
    code: 'CREDENTIAL_BINDING_MISMATCH',
    statusCode: 401,
    retryable: false,
    details: {
      code: 'CREDENTIAL_BINDING_MISMATCH',
      reason,
      requestSent: false,
    },
  });
}

export interface ServiceCredentialRow {
  id: string;
  service: string;
  user_id: string | null;
  workspace_id?: string | null;
  workspaceId?: string | null;
  config: string;
  created_at: Date;
  status: CredentialStatus;
  status_changed_at: Date | null;
}

export type CredentialRecord = ServiceCredentialRow;

/** Reads and writes one personal OAuth secret while its cross-process refresh lock is held. */
export interface PersonalSecretSession {
  /** The current row (fresh snapshot), or null after a disconnect/reconnect. */
  read(): Promise<{
    status: CredentialStatus;
    refreshToken?: string;
    accessToken?: string;
    accessTokenExpiresAt?: number;
  } | null>;
  rotate(next: {
    previousRefreshToken: string;
    nextRefreshToken: string;
    nextAccessToken?: string;
    nextAccessTokenExpiresAt?: number;
  }): Promise<'rotated' | 'mismatch' | 'missing'>;
  markReconnectRequired(): Promise<boolean>;
}

function requireUser(userId: string | null | undefined): string {
  if (!userId) throw new Error('A personal credential needs a user id');
  return userId;
}

export class CredentialRepo {
  constructor(
    private pool: pg.Pool,
    private encryptionKey: string = process.env.ENCRYPTION_KEY || '01234567890123456789012345678901'
  ) {}

  async getNativeGrantEpoch(service: string, userId: string): Promise<number> {
    const uid = requireUser(userId);
    try {
      const res = await this.pool.query<{ version: number }>(
        'SELECT version FROM native_grant_epochs WHERE service = $1 AND user_id = $2',
        [service, uid],
      );
      return res.rows[0]?.version ?? 0;
    } catch (err: any) {
      if (err?.code === '42P01') {
        if (requiresDurableNativeGrantEpoch(service)) {
          throw new NativeGrantSchemaError();
        }
        return 0;
      }
      throw err;
    }
  }

  async saveNativeOAuthGrantAtomic(input: {
    service: string;
    userId: string;
    sessionId: string;
    workspaceMode: 'personal' | 'organization';
    workspaceId: string | null;
    config: string;
    expectedEpoch: number;
    now?: Date;
  }): Promise<
    | { ok: true; row: ServiceCredentialRow; epoch: number }
    | { ok: false; code: 'OAUTH_GRANT_SUPERSEDED' | 'INVALID_SESSION' | 'WORKSPACE_ACCESS_DENIED' }
  > {
    const userId = requireUser(input.userId);
    const nowDate = input.now ?? new Date();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('service_cred_upsert:' || $1::text), hashtext($2::text))",
        [input.service, userId],
      );
      const currentEpoch = await ensureAndLockNativeGrantEpoch(client, input.service, userId);
      if (currentEpoch === null) {
        if (requiresDurableNativeGrantEpoch(input.service)) {
          throw new NativeGrantSchemaError();
        }
      } else if (currentEpoch !== input.expectedEpoch) {
        await client.query('ROLLBACK');
        return { ok: false, code: 'OAUTH_GRANT_SUPERSEDED' };
      }

      const sessionRes = await client.query<{ id: string }>(
        `SELECT s.id
         FROM auth_sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.id = $1
           AND s.user_id = $2
           AND s.revoked_at IS NULL
           AND s.expires_at > $3
           AND u.status = 'active'
         FOR SHARE OF s, u`,
        [input.sessionId, userId, nowDate],
      );
      if ((sessionRes.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return { ok: false, code: 'INVALID_SESSION' };
      }

      if (input.workspaceMode === 'organization') {
        if (!input.workspaceId) {
          await client.query('ROLLBACK');
          return { ok: false, code: 'WORKSPACE_ACCESS_DENIED' };
        }
        const memberRes = await client.query<{ status: string }>(
          `SELECT status FROM workspace_members
           WHERE workspace_id = $1 AND user_id = $2
           FOR SHARE`,
          [input.workspaceId, userId],
        );
        if (memberRes.rows[0]?.status !== 'active') {
          await client.query('ROLLBACK');
          return { ok: false, code: 'WORKSPACE_ACCESS_DENIED' };
        }
      }

      await deleteLockedServiceCredentials(
        client,
        'service = $1 AND user_id = $2 AND workspace_id IS NULL',
        [input.service, userId],
      );
      const inserted = await client.query<ServiceCredentialRow>(
        `INSERT INTO service_credentials (service, user_id, workspace_id, config, status)
         VALUES ($1, $2, NULL, $3, 'active')
         RETURNING *`,
        [input.service, userId, input.config],
      );
      const bumpedEpoch = await bumpNativeGrantEpochAndClearStates(client, input.service, userId);
      if (bumpedEpoch === null && requiresDurableNativeGrantEpoch(input.service)) {
        throw new NativeGrantSchemaError();
      }
      const nextEpoch = bumpedEpoch ?? input.expectedEpoch + 1;

      await client.query('COMMIT');
      const row = inserted.rows[0]!;
      return { ok: true, row: { ...row, workspaceId: row.workspace_id ?? null }, epoch: nextEpoch };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async saveCredentials(
    service: string,
    config: string,
    userId?: string | null,
    workspaceId: string | null = null
  ): Promise<ServiceCredentialRow> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('service_cred_upsert:' || $1::text), hashtext(COALESCE($2::text, 'global')))",
        [service, userId ? userId : workspaceId],
      );
      if (userId) {
        await ensureAndLockNativeGrantEpoch(client, service, userId);
        await client.query('SAVEPOINT sp_user');
        try {
          await deleteLockedServiceCredentials(
            client,
            'service = $1 AND user_id = $2 AND workspace_id IS NULL',
            [service, userId],
          );
          const res = await client.query(
            `INSERT INTO service_credentials (service, user_id, workspace_id, config, status)
             VALUES ($1, $2, NULL, $3, 'active')
             RETURNING *`,
            [service, userId, config]
          );
          await client.query('RELEASE SAVEPOINT sp_user');
          await bumpNativeGrantEpochAndClearStates(client, service, userId);
          await client.query('COMMIT');
          const row = res.rows[0];
          return { ...row, workspaceId: row.workspace_id ?? null };
        } catch (err: any) {
          if (err?.code === '42703') {
            await client.query('ROLLBACK TO SAVEPOINT sp_user');
            await client.query('RELEASE SAVEPOINT sp_user');
            await client.query('DELETE FROM service_credentials WHERE service = $1 AND user_id = $2', [service, userId]);
            const res = await client.query(
              `INSERT INTO service_credentials (service, user_id, config)
               VALUES ($1, $2, $3)
               RETURNING *`,
              [service, userId, config]
            );
            await bumpNativeGrantEpochAndClearStates(client, service, userId);
            await client.query('COMMIT');
            return res.rows[0];
          }
          throw err;
        }
      } else {
        await client.query('SAVEPOINT sp_shared');
        try {
          await deleteLockedServiceCredentials(
            client,
            'service = $1 AND user_id IS NULL AND workspace_id IS NOT DISTINCT FROM $2',
            [service, workspaceId],
          );
          const res = await client.query(
            `INSERT INTO service_credentials (service, user_id, workspace_id, config, status)
             VALUES ($1, NULL, $2, $3, 'active')
             RETURNING *`,
            [service, workspaceId, config]
          );
          await client.query('RELEASE SAVEPOINT sp_shared');
          await client.query('COMMIT');
          const row = res.rows[0];
          return { ...row, workspaceId: row.workspace_id ?? null };
        } catch (err: any) {
          if (err?.code === '42703') {
            await client.query('ROLLBACK TO SAVEPOINT sp_shared');
            await client.query('RELEASE SAVEPOINT sp_shared');
            await client.query('DELETE FROM service_credentials WHERE service = $1 AND user_id IS NULL', [service]);
            const res = await client.query(
              `INSERT INTO service_credentials (service, user_id, config)
               VALUES ($1, NULL, $2)
               RETURNING *`,
              [service, config]
            );
            await client.query('COMMIT');
            return res.rows[0];
          }
          throw err;
        }
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async saveCredential(
    userId: string,
    service: string,
    payload: string | { encryptedData: string; iv: string; authTag: string },
  ): Promise<ServiceCredentialRow> {
    const config =
      typeof payload === 'string'
        ? payload
        : `v1:${payload.iv}:${payload.authTag}:${payload.encryptedData}`;
    return this.saveCredentials(service, config, userId);
  }

  async upsertCredentials(
    service: string,
    config: string,
    status = 'active',
    _updatedBy?: string,
    workspaceId: string | null = null
  ): Promise<ServiceCredentialRow> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('service_cred_upsert:' || $1::text), hashtext(COALESCE($2::text, 'global')))",
        [service, workspaceId],
      );
      const existing = await client.query<{ id: string }>(
        `SELECT id
         FROM service_credentials
         WHERE service = $1 AND user_id IS NULL AND workspace_id IS NOT DISTINCT FROM $2
         FOR UPDATE`,
        [service, workspaceId],
      );
      if (existing.rows.length > 0) {
        await deleteRefreshLeaseBestEffort(
          client,
          existing.rows.map((r) => r.id),
        );
      }
      const res = await client.query<ServiceCredentialRow>(
        `INSERT INTO service_credentials (service, user_id, workspace_id, config, status, created_at)
         VALUES ($1, NULL, $2, $3, $4, now())
         ON CONFLICT (service, user_id, workspace_id) DO UPDATE
         SET id = gen_random_uuid(), config = EXCLUDED.config, status = EXCLUDED.status, status_changed_at = now()
         RETURNING *`,
        [service, workspaceId, config, status],
      );
      await client.query('COMMIT');
      const row = res.rows[0]!;
      return { ...row, workspaceId: row.workspace_id ?? null };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async getCredentials(
    service: string,
    workspaceId: string | null = null
  ): Promise<ServiceCredentialRow | null> {
    try {
      const res = await this.pool.query(
        'SELECT * FROM service_credentials WHERE service = $1 AND user_id IS NULL AND workspace_id IS NOT DISTINCT FROM $2',
        [service, workspaceId]
      );
      const row = res.rows[0];
      if (row) return { ...row, workspaceId: row.workspace_id ?? null };
    } catch (err: any) {
      if (err?.code === '42703' && !workspaceId) {
        const legacyRes = await this.pool.query(
          'SELECT * FROM service_credentials WHERE service = $1 AND user_id IS NULL',
          [service]
        );
        const row = legacyRes.rows[0];
        if (row) return { ...row, workspaceId: null };
      } else {
        throw err;
      }
    }

    return null;
  }

  async deleteCredentials(service: string, workspaceIdOrUserId: string | null = null): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      let isPersonalUser = false;
      if (workspaceIdOrUserId && UUID_REGEX.test(workspaceIdOrUserId)) {
        const userCheck = await client.query<{ id: string }>(
          'SELECT id FROM users WHERE id = $1',
          [workspaceIdOrUserId],
        );
        isPersonalUser = (userCheck.rowCount ?? 0) > 0;
        if (isPersonalUser) {
          await client.query(
            "SELECT pg_advisory_xact_lock(hashtext('service_cred_upsert:' || $1::text), hashtext($2::text))",
            [service, workspaceIdOrUserId],
          );
          await ensureAndLockNativeGrantEpoch(client, service, workspaceIdOrUserId);
        }
      }
      const existing = workspaceIdOrUserId
        ? await client.query<{ id: string; user_id: string | null }>(
            `SELECT id, user_id
             FROM service_credentials
             WHERE service = $1 AND (user_id = $2 OR (user_id IS NULL AND workspace_id = $2))
             ORDER BY id
             FOR UPDATE`,
            [service, workspaceIdOrUserId],
          )
        : await client.query<{ id: string; user_id: string | null }>(
            `SELECT id, user_id
             FROM service_credentials
             WHERE service = $1 AND user_id IS NULL AND workspace_id IS NULL
             ORDER BY id
             FOR UPDATE`,
            [service],
          );
      if (existing.rows.length > 0) {
        const ids = existing.rows.map((r) => r.id);
        await deleteRefreshLeaseBestEffort(client, ids);
        await client.query('DELETE FROM service_credentials WHERE id = ANY($1::uuid[])', [ids]);
      }
      // Always bump epoch for personal disconnects (including first-ever disconnect with no row yet).
      if (isPersonalUser && workspaceIdOrUserId) {
        const hasOrgSharedMatch = existing.rows.some((r) => r.user_id === null);
        if (!hasOrgSharedMatch) {
          await bumpNativeGrantEpochAndClearStates(client, service, workspaceIdOrUserId);
        }
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async listStatuses(
    workspaceId: string | null = null
  ): Promise<Array<{ service: string; status: CredentialStatus; updated_at?: Date }>> {
    const res = await this.pool.query<{ service: string; status: CredentialStatus; created_at: Date }>(
      'SELECT service, status, created_at FROM service_credentials WHERE user_id IS NULL AND workspace_id IS NOT DISTINCT FROM $1',
      [workspaceId]
    );
    return res.rows.map(r => ({ service: r.service, status: r.status, updated_at: r.created_at }));
  }

  async listPersonalStatuses(
    userId: string
  ): Promise<Array<{ service: string; status: CredentialStatus; updated_at?: Date }>> {
    const res = await this.pool.query<{ service: string; status: CredentialStatus; created_at: Date }>(
      'SELECT service, status, created_at FROM service_credentials WHERE user_id = $1 AND workspace_id IS NULL',
      [requireUser(userId)]
    );
    return res.rows.map(r => ({ service: r.service, status: r.status, updated_at: r.created_at }));
  }

  /** A personal connection: only the owner's own active row, never a shared key. */
  async getPersonalCredentials(service: string, userId: string): Promise<ServiceCredentialRow | null> {
    const res = await this.pool.query(
      "SELECT * FROM service_credentials WHERE service = $1 AND user_id = $2 AND workspace_id IS NULL AND status = 'active'",
      [service, requireUser(userId)]
    );
    const row = res.rows[0];
    if (!row) return null;
    return { ...row, workspaceId: row.workspace_id };
  }

  async upsertPersonalCredentials(input: {
    service: string;
    userId: string;
    config: string;
    status?: CredentialStatus;
  }): Promise<ServiceCredentialRow> {
    const userId = requireUser(input.userId);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('service_cred_upsert:' || $1::text), hashtext($2::text))",
        [input.service, userId],
      );
      await ensureAndLockNativeGrantEpoch(client, input.service, userId);
      const existing = await client.query<{ id: string }>(
        `SELECT id
         FROM service_credentials
         WHERE service = $1 AND user_id = $2 AND workspace_id IS NULL
         FOR UPDATE`,
        [input.service, userId],
      );
      if (existing.rows.length > 0) {
        await deleteRefreshLeaseBestEffort(
          client,
          existing.rows.map((r) => r.id),
        );
      }
      const res = await client.query<ServiceCredentialRow>(
        `INSERT INTO service_credentials (service, user_id, workspace_id, config, status, created_at)
         VALUES ($1, $2, NULL, $3, $4, now())
         ON CONFLICT (service, user_id, workspace_id) DO UPDATE
         SET id = gen_random_uuid(), config = EXCLUDED.config, status = EXCLUDED.status, status_changed_at = now()
         RETURNING *`,
        [input.service, userId, input.config, input.status ?? 'active'],
      );
      await bumpNativeGrantEpochAndClearStates(client, input.service, userId);
      await client.query('COMMIT');
      const row = res.rows[0]!;
      return { ...row, workspaceId: row.workspace_id ?? null };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async deletePersonalCredentials(service: string, userId: string): Promise<void> {
    const uid = requireUser(userId);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('service_cred_upsert:' || $1::text), hashtext($2::text))",
        [service, uid],
      );
      await ensureAndLockNativeGrantEpoch(client, service, uid);
      const existing = await client.query<{ id: string }>(
        `SELECT id
         FROM service_credentials
         WHERE service = $1 AND user_id = $2 AND workspace_id IS NULL
         ORDER BY id
         FOR UPDATE`,
        [service, uid],
      );
      if (existing.rows.length > 0) {
        const ids = existing.rows.map((r) => r.id);
        await deleteRefreshLeaseBestEffort(client, ids);
        await client.query('DELETE FROM service_credentials WHERE id = ANY($1::uuid[])', [ids]);
      }
      await bumpNativeGrantEpochAndClearStates(client, service, uid);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** The owner's own row in any status, for showing "connected" or "reconnect required". */
  async getPersonalConnectionStatus(service: string, userId: string): Promise<ServiceCredentialRow | null> {
    const res = await this.pool.query(
      'SELECT * FROM service_credentials WHERE service = $1 AND user_id = $2 AND workspace_id IS NULL',
      [service, requireUser(userId)]
    );
    const row = res.rows[0];
    if (!row) return null;
    return { ...row, workspaceId: row.workspace_id };
  }

  /** The grant is gone: keep the row for the UI. A newer connection (another id) is never touched. */
  async markReconnectRequired(service: string, userId: string, credentialId: string): Promise<boolean> {
    const uid = requireUser(userId);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query<{ id: string; status: CredentialStatus }>(
        `SELECT id, status
         FROM service_credentials
         WHERE id = $3 AND service = $1 AND user_id = $2 AND workspace_id IS NULL
         FOR UPDATE`,
        [service, uid, credentialId],
      );
      const row = locked.rows[0];
      if (!row || row.status !== 'active') {
        await client.query('COMMIT');
        return false;
      }
      const res = await client.query(
        `UPDATE service_credentials
         SET status = 'reconnect_required', status_changed_at = now()
         WHERE id = $3 AND service = $1 AND user_id = $2 AND workspace_id IS NULL AND status = 'active'`,
        [service, uid, credentialId],
      );
      await deleteRefreshLeaseBestEffort(client, [row.id]);
      await client.query('COMMIT');
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Rotates a personal single-use refresh token inside a transaction with plaintext comparison. */
  async rotatePersonalSecret(input: {
    service: 'trello' | 'github';
    userId: string;
    credentialId: string;
    previousRefreshToken: string;
    nextRefreshToken: string;
    nextAccessToken?: string;
  }): Promise<'rotated' | 'mismatch' | 'missing'> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await this.rotateWithin(client, input);
      await client.query(result === 'rotated' ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Serializes refresh of one personal credential across every chat-api process.
   * A transaction-scoped advisory lock (released on COMMIT/ROLLBACK or when the
   * connection dies) is held on one dedicated connection; `fn` reads, rotates and
   * marks through that same connection so a refresh never needs a second pool
   * connection. Waiting is bounded by `lockTimeoutMs` (PostgreSQL lock_timeout).
   * The credential row itself is not locked while `fn` runs, so a disconnect
   * (DELETE) or reconnect (new id) is never blocked by an in-flight refresh and
   * the later rotation sees `missing`.
   */
  async withPersonalSecretLock<T>(
    input: { service: 'trello' | 'github'; userId: string; credentialId: string; lockTimeoutMs: number },
    fn: (session: PersonalSecretSession) => Promise<T>
  ): Promise<T> {
    const userId = requireUser(input.userId);
    const client = await this.pool.connect();
    let healthy = true;
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('lock_timeout', $1, true)", [`${Math.max(1, Math.ceil(input.lockTimeoutMs))}ms`]);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
        `oauth-refresh:${input.service}`,
        input.credentialId,
      ]);
      const session: PersonalSecretSession = {
        read: async () => {
          const res = await client.query<ServiceCredentialRow>(
            'SELECT * FROM service_credentials WHERE id = $1 AND service = $2 AND user_id = $3 AND workspace_id IS NULL',
            [input.credentialId, input.service, userId]
          );
          const row = res.rows[0];
          if (!row) return null;
          let data: Record<string, any>;
          try {
            data = decryptCredentials(row.config, this.encryptionKey);
          } catch {
            return { status: row.status, refreshToken: undefined };
          }
          return {
            status: row.status,
            refreshToken: typeof data.refreshToken === 'string' ? data.refreshToken : undefined,
            accessToken: typeof data.accessToken === 'string' ? data.accessToken : undefined,
            accessTokenExpiresAt: Number.isFinite(data.accessTokenExpiresAt) ? Number(data.accessTokenExpiresAt) : undefined,
          };
        },
        rotate: (next) =>
          this.rotateWithin(client, {
            service: input.service,
            userId,
            credentialId: input.credentialId,
            ...next,
          }),
        markReconnectRequired: async () => {
          const res = await client.query(
            `UPDATE service_credentials SET status = 'reconnect_required', status_changed_at = now()
             WHERE id = $3 AND service = $1 AND user_id = $2 AND workspace_id IS NULL AND status = 'active'`,
            [input.service, userId, input.credentialId]
          );
          if ((res.rowCount ?? 0) > 0) {
            await deleteRefreshLeaseBestEffort(client, [input.credentialId]);
            return true;
          }
          return false;
        },
      };
      const result = await fn(session);
      const commit = await client.query('COMMIT');
      // PostgreSQL can return ROLLBACK when a statement aborted the transaction.
      if (commit.command !== 'COMMIT') throw new Error('Personal secret transaction was rolled back');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        healthy = false;
      });
      throw err;
    } finally {
      // A broken connection is destroyed, which also drops the advisory lock.
      client.release(healthy ? undefined : true);
    }
  }

  /** Compare-and-swap of the refresh token on an open transaction (row locked FOR UPDATE). */
  private async rotateWithin(
    client: pg.PoolClient,
    input: {
      service: 'trello' | 'github';
      userId: string;
      credentialId: string;
      previousRefreshToken: string;
      nextRefreshToken: string;
      nextAccessToken?: string;
      nextAccessTokenExpiresAt?: number;
    }
  ): Promise<'rotated' | 'mismatch' | 'missing'> {
    const res = await client.query<ServiceCredentialRow>(
      'SELECT * FROM service_credentials WHERE id = $1 AND service = $2 AND user_id = $3 AND workspace_id IS NULL FOR UPDATE',
      [input.credentialId, input.service, requireUser(input.userId)]
    );
    const row = res.rows[0];
    if (!row) return 'missing';

    let data: Record<string, any>;
    try {
      data = decryptCredentials(row.config, this.encryptionKey);
    } catch {
      return 'mismatch';
    }

    if (data.refreshToken !== input.previousRefreshToken) return 'mismatch';

    const updatedData = {
      ...data,
      refreshToken: input.nextRefreshToken,
      ...(input.nextAccessToken ? { accessToken: input.nextAccessToken } : {}),
      ...(input.nextAccessTokenExpiresAt ? { accessTokenExpiresAt: input.nextAccessTokenExpiresAt } : {}),
    };
    const newConfig = encryptCredentials(updatedData, this.encryptionKey);

    await client.query(
      `UPDATE service_credentials
       SET config = $1, status = 'active', status_changed_at = now()
       WHERE id = $2`,
      [newConfig, row.id]
    );
    await deleteRefreshLeaseBestEffort(client, [row.id]);
    return 'rotated';
  }

  /** Read and transform shared config under the same lock as key replacement. */
  async updateCredentials(
    service: string,
    transformConfig: (config: string) => string,
    workspaceId: string | null = null
  ): Promise<ServiceCredentialRow | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [service, workspaceId || 'team-shared']);
      const current = await client.query<ServiceCredentialRow>(
        'SELECT * FROM service_credentials WHERE service = $1 AND user_id IS NULL AND workspace_id IS NOT DISTINCT FROM $2',
        [service, workspaceId]
      );
      const record = current.rows[0];
      if (!record) {
        await client.query('COMMIT');
        return null;
      }
      const updated = await client.query<ServiceCredentialRow>(
        'UPDATE service_credentials SET config = $2 WHERE id = $1 RETURNING *',
        [record.id, transformConfig(record.config)]
      );
      await client.query('COMMIT');
      const row = updated.rows[0];
      return row ? { ...row, workspaceId: row.workspace_id } : null;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Reads a native `service_credentials` snapshot joined with `credential_refresh_leases`
   * inside `REPEATABLE READ READ ONLY`, releasing the connection before decrypting.
   * Returns `null` when missing and throws `CREDENTIAL_BINDING_MISMATCH` if `expectedCredentialId` mismatches.
   */
  async readNativeCredentialSnapshot(
    lookup: NativeCredentialLookup,
  ): Promise<NativeCredentialSnapshot | null> {
    if (lookup.userId !== null && !UUID_REGEX.test(lookup.userId)) {
      throw createNativeBindingMismatchError('invalid_user_id');
    }
    if (lookup.workspaceId !== null && !UUID_REGEX.test(lookup.workspaceId)) {
      throw createNativeBindingMismatchError('invalid_workspace_id');
    }
    const normalizedUserId = lookup.userId ? lookup.userId.toLowerCase() : null;
    const normalizedWorkspaceId = lookup.workspaceId ? lookup.workspaceId.toLowerCase() : null;

    let row:
      | {
          id: string;
          service: string;
          user_id: string | null;
          workspace_id: string | null;
          config: string;
          status: CredentialStatus;
          refresh_state: 'idle' | 'refreshing' | null;
          lease_is_unexpired: boolean | null;
        }
      | undefined;

    const client = await this.pool.connect();
    let inTx = false;
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      inTx = true;
      await client.query('SAVEPOINT sp_native_snap');
      try {
        const res = await client.query<{
          id: string;
          service: string;
          user_id: string | null;
          workspace_id: string | null;
          config: string;
          status: CredentialStatus;
          refresh_state: 'idle' | 'refreshing' | null;
          lease_is_unexpired: boolean | null;
        }>(
          `SELECT sc.id, sc.service, sc.user_id, sc.workspace_id, sc.config, sc.status,
                  crl.refresh_state,
                  (crl.refresh_lease_expires_at IS NOT NULL AND crl.refresh_lease_expires_at > clock_timestamp()) AS lease_is_unexpired
           FROM service_credentials sc
           LEFT JOIN credential_refresh_leases crl ON crl.credential_id = sc.id
           WHERE sc.service = $1
             AND sc.user_id IS NOT DISTINCT FROM $2::uuid
             AND sc.workspace_id IS NOT DISTINCT FROM $3::uuid`,
          [lookup.service, normalizedUserId, normalizedWorkspaceId],
        );
        await client.query('RELEASE SAVEPOINT sp_native_snap');
        row = res.rows[0];
      } catch (err: any) {
        if (err?.code === '42P01') {
          await client.query('ROLLBACK TO SAVEPOINT sp_native_snap');
          await client.query('RELEASE SAVEPOINT sp_native_snap');
          const fallbackRes = await client.query<{
            id: string;
            service: string;
            user_id: string | null;
            workspace_id: string | null;
            config: string;
            status: CredentialStatus;
          }>(
            `SELECT id, service, user_id, workspace_id, config, status
             FROM service_credentials
             WHERE service = $1
               AND user_id IS NOT DISTINCT FROM $2::uuid
               AND workspace_id IS NOT DISTINCT FROM $3::uuid`,
            [lookup.service, normalizedUserId, normalizedWorkspaceId],
          );
          const base = fallbackRes.rows[0];
          row = base
            ? { ...base, refresh_state: null, lease_is_unexpired: null }
            : undefined;
        } else {
          throw err;
        }
      }
      await client.query('COMMIT');
      inTx = false;
    } catch (err) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }

    if (!row) {
      return null;
    }
    if (
      lookup.expectedCredentialId !== undefined &&
      row.id.toLowerCase() !== lookup.expectedCredentialId.toLowerCase()
    ) {
      throw createNativeBindingMismatchError('expected_credential_id_mismatch');
    }

    let decryptedConfig: Record<string, unknown> = {};
    try {
      const parsed = decryptCredentials<unknown>(row.config, this.encryptionKey);
      if (isPlainObject(parsed)) {
        decryptedConfig = parsed;
      }
    } catch {
      decryptedConfig = {};
    }

    const refreshState: 'idle' | 'refreshing' =
      row.refresh_state === 'refreshing' ? 'refreshing' : 'idle';
    return {
      credentialId: row.id,
      service: row.service,
      userId: row.user_id,
      workspaceId: row.workspace_id ?? null,
      status: row.status,
      decryptedConfig,
      refreshState,
      leaseExpired: refreshState === 'refreshing' ? row.lease_is_unexpired !== true : false,
    };
  }

  /**
   * Acquires an exclusive DB refresh lease on `service_credentials` + `credential_refresh_leases`
   * in strict lock order (`service_credentials FOR UPDATE -> credential_refresh_leases FOR UPDATE`)
   * and releases the `PoolClient` before decrypting config.
   */
  async acquireNativeRefreshLease(
    lookup: NativeCredentialLookup,
    leaseTtlMs = 30_000,
    options?: {
      shouldAcquireLease?: (current: {
        credentialId: string;
        decryptedConfig: Record<string, unknown>;
      }) => boolean;
    },
  ): Promise<
    | { kind: 'acquired'; snapshot: NativeRefreshLeaseSnapshot }
    | { kind: 'already_fresh' }
    | { kind: 'lease_active' }
    | { kind: 'lease_expired' }
    | { kind: 'inactive_or_missing' }
  > {
    if (!Number.isSafeInteger(leaseTtlMs) || leaseTtlMs <= 0 || leaseTtlMs > 120_000) {
      throw new Error('leaseTtlMs must be a safe integer between 1 and 120000.');
    }
    if (lookup.userId !== null && !UUID_REGEX.test(lookup.userId)) {
      return { kind: 'inactive_or_missing' };
    }
    if (lookup.workspaceId !== null && !UUID_REGEX.test(lookup.workspaceId)) {
      return { kind: 'inactive_or_missing' };
    }
    const normalizedUserId = lookup.userId ? lookup.userId.toLowerCase() : null;
    const normalizedWorkspaceId = lookup.workspaceId ? lookup.workspaceId.toLowerCase() : null;

    let encryptedConfig = '';
    let preDecryptedConfig: Record<string, unknown> | undefined;
    let snapshotMeta: Omit<NativeRefreshLeaseSnapshot, 'decryptedConfig'> | null = null;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const credRes = await client.query<{
        id: string;
        service: string;
        user_id: string | null;
        workspace_id: string | null;
        config: string;
        status: CredentialStatus;
      }>(
        `SELECT id, service, user_id, workspace_id, config, status
         FROM service_credentials
         WHERE service = $1
           AND user_id IS NOT DISTINCT FROM $2::uuid
           AND workspace_id IS NOT DISTINCT FROM $3::uuid
         FOR UPDATE`,
        [lookup.service, normalizedUserId, normalizedWorkspaceId],
      );
      const cred = credRes.rows[0];
      if (
        !cred ||
        cred.status !== 'active' ||
        (lookup.expectedCredentialId !== undefined &&
          cred.id.toLowerCase() !== lookup.expectedCredentialId.toLowerCase())
      ) {
        await client.query('COMMIT');
        return { kind: 'inactive_or_missing' };
      }

      const leaseRes = await client.query<{
        refresh_state: 'idle' | 'refreshing';
        lease_is_unexpired: boolean | null;
      }>(
        `SELECT refresh_state,
                (refresh_lease_expires_at IS NOT NULL AND refresh_lease_expires_at > clock_timestamp()) AS lease_is_unexpired
         FROM credential_refresh_leases
         WHERE credential_id = $1
         FOR UPDATE`,
        [cred.id],
      );
      const lease = leaseRes.rows[0];
      if (lease && lease.refresh_state === 'refreshing') {
        await client.query('COMMIT');
        return lease.lease_is_unexpired ? { kind: 'lease_active' } : { kind: 'lease_expired' };
      }

      if (options?.shouldAcquireLease) {
        let parsedConfig: Record<string, unknown> = {};
        try {
          const parsed = decryptCredentials<unknown>(cred.config, this.encryptionKey);
          if (isPlainObject(parsed)) {
            parsedConfig = parsed;
          }
        } catch {
          parsedConfig = {};
        }
        preDecryptedConfig = parsedConfig;
        if (!options.shouldAcquireLease({ credentialId: cred.id, decryptedConfig: parsedConfig })) {
          await client.query('COMMIT');
          return { kind: 'already_fresh' };
        }
      }

      const attemptId = randomUUID();
      const queryStartedAt = Date.now();
      const upsertRes = await client.query<{
        refresh_attempt_id: string;
        refresh_lease_expires_at: Date;
        db_now: Date;
      }>(
        `INSERT INTO credential_refresh_leases (
           credential_id, refresh_state, refresh_attempt_id, refresh_lease_expires_at, updated_at
         )
         VALUES ($1, 'refreshing', $2, clock_timestamp() + ($3::integer * interval '1 millisecond'), now())
         ON CONFLICT (credential_id) DO UPDATE
         SET refresh_state = 'refreshing',
             refresh_attempt_id = EXCLUDED.refresh_attempt_id,
             refresh_lease_expires_at = EXCLUDED.refresh_lease_expires_at,
             updated_at = now()
         RETURNING refresh_attempt_id, refresh_lease_expires_at, clock_timestamp() AS db_now`,
        [cred.id, attemptId, leaseTtlMs],
      );
      const upsertRow = upsertRes.rows[0]!;
      const dbClockSkewMs =
        upsertRow.db_now instanceof Date && Number.isFinite(upsertRow.db_now.getTime())
          ? upsertRow.db_now.getTime() - queryStartedAt
          : undefined;

      await client.query('COMMIT');
      encryptedConfig = cred.config;
      snapshotMeta = {
        credentialId: cred.id,
        service: cred.service,
        userId: cred.user_id,
        workspaceId: cred.workspace_id ?? null,
        refreshAttemptId: upsertRow.refresh_attempt_id,
        leaseExpiresAt: upsertRow.refresh_lease_expires_at,
        ...(dbClockSkewMs !== undefined ? { dbClockSkewMs } : {}),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    let decryptedConfig: Record<string, unknown> = {};
    if (preDecryptedConfig !== undefined) {
      decryptedConfig = preDecryptedConfig;
    } else {
      try {
        const parsed = decryptCredentials<unknown>(encryptedConfig, this.encryptionKey);
        if (isPlainObject(parsed)) {
          decryptedConfig = parsed;
        }
      } catch {
        decryptedConfig = {};
      }
    }

    return {
      kind: 'acquired',
      snapshot: {
        ...snapshotMeta!,
        decryptedConfig,
      },
    };
  }

  /**
   * Conditionally commits a refreshed native credential payload if the row is still active,
   * matches the leased `credentialId`, and holds the matching unexpired `refreshAttemptId`.
   */
  async commitNativeConditionalRefresh(
    snapshot: NativeRefreshLeaseSnapshot,
    nextConfigPayload: Record<string, unknown>,
  ): Promise<{ committed: boolean }> {
    if (
      !UUID_REGEX.test(snapshot.credentialId) ||
      !UUID_REGEX.test(snapshot.refreshAttemptId)
    ) {
      return { committed: false };
    }
    if (!isPlainObject(nextConfigPayload) || Object.keys(nextConfigPayload).length === 0) {
      throw new Error('nextConfigPayload must be a non-empty plain object.');
    }
    for (const key of Object.getOwnPropertyNames(nextConfigPayload)) {
      if (isUnsafeObjectKey(key)) {
        throw new Error(`Unsafe key '${key}' in nextConfigPayload.`);
      }
    }

    const encrypted = encryptCredentials(nextConfigPayload, this.encryptionKey);
    const normalizedAttemptId = snapshot.refreshAttemptId.toLowerCase();
    const normalizedUserId = snapshot.userId ? snapshot.userId.toLowerCase() : null;
    const normalizedWorkspaceId = snapshot.workspaceId ? snapshot.workspaceId.toLowerCase() : null;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const credRes = await client.query<{
        id: string;
        service: string;
        user_id: string | null;
        workspace_id: string | null;
        status: CredentialStatus;
      }>(
        `SELECT id, service, user_id, workspace_id, status
         FROM service_credentials
         WHERE id = $1
         FOR UPDATE`,
        [snapshot.credentialId],
      );
      const cred = credRes.rows[0];
      if (
        !cred ||
        cred.status !== 'active' ||
        cred.service !== snapshot.service ||
        cred.user_id !== normalizedUserId ||
        (cred.workspace_id ?? null) !== normalizedWorkspaceId
      ) {
        await client.query('COMMIT');
        return { committed: false };
      }

      const leaseRes = await client.query<{
        refresh_state: 'idle' | 'refreshing';
        refresh_attempt_id: string | null;
        lease_is_unexpired: boolean | null;
      }>(
        `SELECT refresh_state, refresh_attempt_id,
                (refresh_lease_expires_at IS NOT NULL AND refresh_lease_expires_at > clock_timestamp()) AS lease_is_unexpired
         FROM credential_refresh_leases
         WHERE credential_id = $1
         FOR UPDATE`,
        [cred.id],
      );
      const lease = leaseRes.rows[0];
      if (
        !lease ||
        lease.refresh_state !== 'refreshing' ||
        lease.refresh_attempt_id !== normalizedAttemptId ||
        lease.lease_is_unexpired !== true
      ) {
        await client.query('COMMIT');
        return { committed: false };
      }

      const updRes = await client.query(
        `UPDATE service_credentials
         SET config = $2
         WHERE id = $1 AND status = 'active'`,
        [cred.id, encrypted],
      );
      if ((updRes.rowCount ?? 0) !== 1) {
        await client.query('ROLLBACK');
        return { committed: false };
      }

      await client.query(
        `UPDATE credential_refresh_leases
         SET refresh_state = 'idle',
             refresh_attempt_id = NULL,
             refresh_lease_expires_at = NULL,
             updated_at = now()
         WHERE credential_id = $1`,
        [cred.id],
      );
      await client.query('COMMIT');
      return { committed: true };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Atomically releases or invalidates a native refresh lease in strict lock order
   * (`service_credentials FOR UPDATE -> credential_refresh_leases FOR UPDATE`).
   */
  async releaseOrInvalidateNativeRefreshLease(params: {
    credentialId: string;
    refreshAttemptId?: string;
    onlyIfExpired?: boolean;
    rotatingRefreshTokens: boolean;
  }): Promise<{ action: 'invalidated' | 'released' | 'active_lease' | 'noop' }> {
    if (!UUID_REGEX.test(params.credentialId)) {
      return { action: 'noop' };
    }
    if (params.refreshAttemptId !== undefined && !UUID_REGEX.test(params.refreshAttemptId)) {
      return { action: 'noop' };
    }
    const normalizedAttemptId = params.refreshAttemptId?.toLowerCase();

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const credRes = await client.query<{ id: string; status: CredentialStatus }>(
        `SELECT id, status
         FROM service_credentials
         WHERE id = $1
         FOR UPDATE`,
        [params.credentialId],
      );
      const cred = credRes.rows[0];
      if (!cred) {
        await client.query('COMMIT');
        return { action: 'noop' };
      }

      const leaseRes = await client.query<{
        refresh_state: 'idle' | 'refreshing';
        refresh_attempt_id: string | null;
        lease_is_unexpired: boolean | null;
      }>(
        `SELECT refresh_state, refresh_attempt_id,
                (refresh_lease_expires_at IS NOT NULL AND refresh_lease_expires_at > clock_timestamp()) AS lease_is_unexpired
         FROM credential_refresh_leases
         WHERE credential_id = $1
         FOR UPDATE`,
        [cred.id],
      );
      const lease = leaseRes.rows[0];
      if (!lease || lease.refresh_state !== 'refreshing') {
        await client.query('COMMIT');
        return { action: 'noop' };
      }
      if (normalizedAttemptId !== undefined && lease.refresh_attempt_id !== normalizedAttemptId) {
        await client.query('COMMIT');
        return { action: 'noop' };
      }
      if (params.onlyIfExpired === true && lease.lease_is_unexpired === true) {
        await client.query('COMMIT');
        return { action: 'active_lease' };
      }

      if (params.rotatingRefreshTokens) {
        const updRes = await client.query(
          `UPDATE service_credentials
           SET status = 'reconnect_required', status_changed_at = now()
           WHERE id = $1 AND status = 'active'`,
          [cred.id],
        );
        await client.query(
          'DELETE FROM credential_refresh_leases WHERE credential_id = $1',
          [cred.id],
        );
        await client.query('COMMIT');
        return (updRes.rowCount ?? 0) > 0 ? { action: 'invalidated' } : { action: 'noop' };
      }

      await client.query(
        `UPDATE credential_refresh_leases
         SET refresh_state = 'idle',
             refresh_attempt_id = NULL,
             refresh_lease_expires_at = NULL,
             updated_at = now()
         WHERE credential_id = $1`,
        [cred.id],
      );
      await client.query('COMMIT');
      return cred.status === 'active' ? { action: 'released' } : { action: 'noop' };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}
