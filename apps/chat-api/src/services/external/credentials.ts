import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { PoolClient } from 'pg';
import { decryptCredentials, encryptCredentials, StepError } from '@wap/tool-adapters';
import { isPlainObject, isUnsafeObjectKey, type CredentialBinding } from '@wap/tool-schemas';
import {
  assertConnectorPermission,
  ConnectorPolicyError,
  type ConnectorAction,
  type ConnectorActor,
  type ConnectorAuthOwnership,
  type ConnectorAuthType,
  type ConnectorOwnershipRecord,
} from './policy.js';

export type CredentialKind = 'client_secret' | 'shared_secret' | 'member_grant';
export type ConnectorCredentialStatus = 'active' | 'revoked' | 'reconnect_required';

export class ConnectorCredentialError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ConnectorCredentialError';
    this.status = status;
    this.code = code;
  }
}

export interface CredentialMetadataDto {
  id: string;
  connectorId: string;
  credentialKind: CredentialKind;
  userId: string | null;
  status: ConnectorCredentialStatus;
  identityVersion: number;
  boundEndpointOrigin: string;
  boundAuthConfigHash: string;
  authConfigVersion: number;
  tokenExpiresAt: Date | null;
  refreshState: 'idle' | 'refreshing';
  createdAt: Date;
  updatedAt: Date;
}

export interface RefreshLeaseSnapshot {
  credentialId: string;
  connectorId: string;
  refreshAttemptId: string;
  identityVersion: number;
  boundAuthConfigHash: string;
  authConfigVersion: number;
  boundEndpointOrigin: string;
  leaseExpiresAt: Date;
  decryptedSecret: Record<string, unknown>;
}

export interface ActiveDispatchSecret {
  connectorId: string;
  credentialId: string;
  credentialKind: CredentialKind | 'none';
  identityVersion: number;
  endpointOrigin: string;
  authConfigHash: string;
  authConfigVersion: number;
  authType: ConnectorAuthType;
  authConfig: Record<string, unknown>;
  tokenExpiresAt: Date | null;
  secret: Record<string, unknown> | null;
}

export interface UpsertSecretInput {
  connectorId: string;
  credentialKind: CredentialKind;
  secretPayload: Record<string, unknown>;
  tokenExpiresAt?: Date | null;
  expectedAuthConfigHash?: string;
  expectedAuthConfigVersion?: number;
  expectedEndpointOrigin?: string;
}

export interface InvalidateGrantsOptions {
  nextStatus?: 'revoked' | 'reconnect_required';
  actorUserId?: string;
  reason?: string;
  credentialKinds?: ReadonlyArray<CredentialKind>;
  skipAudit?: boolean;
}

interface ConnectorRow {
  id: string;
  owner_type: 'personal' | 'organization';
  workspace_id: string | null;
  owner_user_id: string | null;
  status: 'active' | 'paused' | 'error';
  endpoint_origin: string;
  auth_type: ConnectorAuthType;
  auth_ownership: ConnectorAuthOwnership;
  auth_config: Record<string, unknown>;
  auth_config_hash: string;
  auth_config_version: number;
  created_by: string;
}

interface CredentialRow {
  id: string;
  connector_id: string;
  credential_kind: CredentialKind;
  user_id: string | null;
  status: ConnectorCredentialStatus;
  identity_version: number;
  bound_endpoint_origin: string;
  bound_auth_config_hash: string;
  encrypted_secret: string | null;
  token_expires_at: Date | null;
  refresh_state: 'idle' | 'refreshing';
  refresh_attempt_id: string | null;
  refresh_lease_expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALL_CREDENTIAL_KINDS: readonly CredentialKind[] = [
  'client_secret',
  'shared_secret',
  'member_grant',
];

function connectorRowToOwnership(row: ConnectorRow): ConnectorOwnershipRecord {
  return {
    id: row.id,
    ownerType: row.owner_type,
    workspaceId: row.workspace_id,
    ownerUserId: row.owner_user_id,
    authOwnership: row.auth_ownership,
    status: row.status,
  };
}

function toMetadataDto(
  row: CredentialRow,
  authConfigVersion: number,
): CredentialMetadataDto {
  return {
    id: row.id,
    connectorId: row.connector_id,
    credentialKind: row.credential_kind,
    userId: row.user_id,
    status: row.status,
    identityVersion: row.identity_version,
    boundEndpointOrigin: row.bound_endpoint_origin,
    boundAuthConfigHash: row.bound_auth_config_hash,
    authConfigVersion,
    tokenExpiresAt: row.token_expires_at,
    refreshState: row.refresh_state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function createBindingMismatchError(reason: string): StepError {
  return new StepError({
    message: `External credential binding check failed (${reason})`,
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

async function resolveActorMembershipInTx(
  client: PoolClient,
  actor: ConnectorActor,
): Promise<ConnectorActor> {
  if (actor.workspaceMode !== 'organization' || !actor.workspaceId || !actor.userId) {
    return actor;
  }
  if (!UUID_REGEX.test(actor.workspaceId) || !UUID_REGEX.test(actor.userId)) {
    return { ...actor, orgRole: null, membershipStatus: null };
  }
  const memberRes = await client.query<{
    role: 'admin' | 'member';
    status: 'active' | 'pending' | 'disabled';
  }>(
    `SELECT role, status
     FROM workspace_members
     WHERE workspace_id = $1 AND user_id = $2
     FOR SHARE`,
    [actor.workspaceId, actor.userId],
  );
  const row = memberRes.rows[0];
  return {
    ...actor,
    orgRole: row?.role ?? null,
    membershipStatus: row?.status ?? null,
  };
}

function validateOptionalDate(value: unknown, fieldName: string): Date | null {
  if (value === undefined || value === null) return null;
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new ConnectorCredentialError(400, 'INVALID_TOKEN_EXPIRY', `${fieldName} must be a valid Date.`);
  }
  return value;
}

function validateSecretPayload(payload: unknown): Record<string, unknown> {
  if (!isPlainObject(payload) || Object.keys(payload).length === 0) {
    throw new ConnectorCredentialError(
      400,
      'INVALID_SECRET_PAYLOAD',
      'Secret payload must be a non-empty plain object.',
    );
  }
  for (const key of Object.getOwnPropertyNames(payload)) {
    if (isUnsafeObjectKey(key)) {
      throw new ConnectorCredentialError(
        400,
        'INVALID_SECRET_PAYLOAD',
        `Unsafe key '${key}' in secret payload.`,
      );
    }
  }
  return payload;
}

/**
 * Atomically invalidates grants inside the caller's transaction following strict lock order:
 * `external_connectors (FOR UPDATE)` -> `external_connector_credentials (FOR UPDATE)`.
 * Clears encrypted_secret, token_expires_at, refresh_attempt_id, refresh_lease_expires_at,
 * resets refresh_state = 'idle', increments identity_version, and records audit log.
 */
export async function invalidateGrants(
  client: PoolClient,
  connectorId: string,
  userId?: string,
  options?: InvalidateGrantsOptions,
): Promise<number> {
  if (!UUID_REGEX.test(connectorId)) {
    throw new ConnectorCredentialError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
  }

  const connRes = await client.query<{
    id: string;
    owner_user_id: string | null;
    created_by: string;
  }>(
    `SELECT id, owner_user_id, created_by
     FROM external_connectors
     WHERE id = $1
     FOR UPDATE`,
    [connectorId],
  );
  const conn = connRes.rows[0];
  if (!conn) {
    throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
  }

  const nextStatus: 'revoked' | 'reconnect_required' =
    options?.nextStatus ?? (userId ? 'revoked' : 'reconnect_required');

  let lockedCreds: Array<{ id: string; credential_kind: CredentialKind }>;
  if (userId !== undefined) {
    if (!UUID_REGEX.test(userId)) {
      throw new ConnectorCredentialError(400, 'INVALID_USER_ID', 'Invalid userId.');
    }
    const res = await client.query<{ id: string; credential_kind: CredentialKind }>(
      `SELECT id, credential_kind
       FROM external_connector_credentials
       WHERE connector_id = $1
         AND credential_kind = 'member_grant'
         AND user_id = $2
       ORDER BY id
       FOR UPDATE`,
      [connectorId, userId],
    );
    lockedCreds = res.rows;
  } else {
    const kinds =
      options?.credentialKinds && options.credentialKinds.length > 0
        ? [...options.credentialKinds]
        : [...ALL_CREDENTIAL_KINDS];
    const res = await client.query<{ id: string; credential_kind: CredentialKind }>(
      `SELECT id, credential_kind
       FROM external_connector_credentials
       WHERE connector_id = $1
         AND credential_kind = ANY($2::text[])
       ORDER BY id
       FOR UPDATE`,
      [connectorId, kinds],
    );
    lockedCreds = res.rows;
  }

  if (lockedCreds.length === 0) {
    return 0;
  }

  const ids = lockedCreds.map((row) => row.id);
  const updateRes = await client.query(
    `UPDATE external_connector_credentials
     SET status = $2,
         identity_version = identity_version + 1,
         encrypted_secret = NULL,
         token_expires_at = NULL,
         refresh_state = 'idle',
         refresh_attempt_id = NULL,
         refresh_lease_expires_at = NULL,
         updated_at = now()
     WHERE connector_id = $1
       AND id = ANY($3::uuid[])`,
    [connectorId, nextStatus, ids],
  );

  if (options?.skipAudit !== true) {
    const actorId = options?.actorUserId ?? userId ?? conn.owner_user_id ?? conn.created_by;
    await client.query(
      `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [
        connectorId,
        actorId,
        nextStatus === 'revoked' ? 'credentials_revoked' : 'credentials_invalidated_on_config_change',
        JSON.stringify({
          reason: options?.reason ?? (userId ? 'member_disconnect' : 'grants_invalidated'),
          nextStatus,
          affectedCount: updateRes.rowCount ?? ids.length,
          credentialKinds: Array.from(new Set(lockedCreds.map((r) => r.credential_kind))),
          ...(userId ? { targetUserId: userId } : {}),
        }),
      ],
    );
  }

  return updateRes.rowCount ?? 0;
}

/**
 * Executes the Spec r3 §4.2 R2-04 conditional refresh UPDATE inside an existing transaction,
 * enforcing the `external_connectors -> external_connector_credentials` lock order.
 */
export async function executeConditionalRefreshUpdate(
  client: PoolClient,
  params: {
    connectorId: string;
    credentialId: string;
    refreshAttemptId: string;
    identityVersion: number;
    boundAuthConfigHash: string;
    authConfigVersion: number;
    encryptedSecret: string;
    tokenExpiresAt?: Date | null;
  },
): Promise<{ committed: boolean }> {
  await client.query(
    `SELECT id FROM external_connectors WHERE id = $1 FOR UPDATE`,
    [params.connectorId],
  );
  await client.query(
    `SELECT id FROM external_connector_credentials WHERE id = $1 FOR UPDATE`,
    [params.credentialId],
  );

  const res = await client.query<{ id: string }>(
    `UPDATE external_connector_credentials AS c
     SET encrypted_secret = $6,
         token_expires_at = $7,
         refresh_state = 'idle',
         refresh_attempt_id = NULL,
         refresh_lease_expires_at = NULL,
         updated_at = now()
     FROM external_connectors AS x
     WHERE c.id = $1
       AND c.connector_id = x.id
       AND c.refresh_attempt_id = $2
       AND c.status = 'active'
       AND c.identity_version = $3
       AND c.refresh_state = 'refreshing'
       AND c.refresh_lease_expires_at > clock_timestamp()
       AND x.status = 'active'
       AND x.auth_config_version = $5
       AND c.bound_auth_config_hash = $4
       AND x.auth_config_hash = $4
       AND c.bound_endpoint_origin = x.endpoint_origin
     RETURNING c.id`,
    [
      params.credentialId,
      params.refreshAttemptId,
      params.identityVersion,
      params.boundAuthConfigHash,
      params.authConfigVersion,
      params.encryptedSecret,
      params.tokenExpiresAt ?? null,
    ],
  );

  return { committed: (res.rowCount ?? 0) === 1 };
}

export class ExternalCredentialVault {
  constructor(
    private readonly pool: pg.Pool,
    private readonly encryptionKey: string | Buffer,
  ) {
    if (
      !encryptionKey ||
      (typeof encryptionKey === 'string' && encryptionKey.trim().length === 0)
    ) {
      throw new Error('ExternalCredentialVault requires a non-empty encryptionKey.');
    }
  }

  async upsertSecret(
    actor: ConnectorActor,
    input: UpsertSecretInput,
  ): Promise<CredentialMetadataDto> {
    if (!UUID_REGEX.test(input.connectorId)) {
      throw new ConnectorCredentialError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }
    const tokenExpiresAt = validateOptionalDate(input.tokenExpiresAt, 'tokenExpiresAt');
    const payload = validateSecretPayload(input.secretPayload);
    const encrypted = encryptCredentials(payload, this.encryptionKey);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const connRes = await client.query<ConnectorRow>(
        `SELECT * FROM external_connectors WHERE id = $1 FOR UPDATE`,
        [input.connectorId],
      );
      const conn = connRes.rows[0];
      if (!conn) {
        throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }

      const verifiedActor = await resolveActorMembershipInTx(client, actor);
      const action: ConnectorAction =
        input.credentialKind === 'shared_secret'
          ? 'manage_shared_secret'
          : input.credentialKind === 'client_secret'
            ? 'manage_client_secret'
            : 'manage_member_grant';

      assertConnectorPermission(
        verifiedActor,
        connectorRowToOwnership(conn),
        action,
        input.credentialKind === 'member_grant' ? verifiedActor.userId : undefined,
      );

      if (conn.status !== 'active') {
        throw new ConnectorCredentialError(
          409,
          'CONNECTOR_NOT_ACTIVE',
          'Cannot store credentials while connector is not active.',
        );
      }

      if (conn.auth_type === 'none') {
        throw new ConnectorCredentialError(
          400,
          'AUTH_NOT_CONFIGURED',
          'Connector auth_type is none and does not accept secrets.',
        );
      }
      if (input.credentialKind === 'shared_secret' && conn.auth_ownership !== 'shared') {
        throw new ConnectorCredentialError(
          400,
          'CREDENTIAL_KIND_MISMATCH',
          'shared_secret is only valid when auth_ownership is shared.',
        );
      }
      if (input.credentialKind === 'member_grant' && conn.auth_ownership !== 'per_member') {
        throw new ConnectorCredentialError(
          400,
          'CREDENTIAL_KIND_MISMATCH',
          'member_grant is only valid when auth_ownership is per_member.',
        );
      }
      if (input.credentialKind === 'client_secret' && conn.auth_type !== 'oauth2_pkce') {
        throw new ConnectorCredentialError(
          400,
          'CREDENTIAL_KIND_MISMATCH',
          'client_secret is only valid when auth_type is oauth2_pkce.',
        );
      }

      if (
        (input.expectedAuthConfigHash !== undefined &&
          input.expectedAuthConfigHash !== conn.auth_config_hash) ||
        (input.expectedAuthConfigVersion !== undefined &&
          input.expectedAuthConfigVersion !== conn.auth_config_version) ||
        (input.expectedEndpointOrigin !== undefined &&
          input.expectedEndpointOrigin !== conn.endpoint_origin)
      ) {
        throw new ConnectorCredentialError(
          409,
          'CONNECTOR_CONFIG_CHANGED',
          'Connector endpoint or auth configuration changed before secret save.',
        );
      }

      const targetUserId = input.credentialKind === 'member_grant' ? verifiedActor.userId : null;
      const existingRes =
        targetUserId !== null
          ? await client.query<CredentialRow>(
              `SELECT * FROM external_connector_credentials
               WHERE connector_id = $1 AND credential_kind = 'member_grant' AND user_id = $2
               FOR UPDATE`,
              [conn.id, targetUserId],
            )
          : await client.query<CredentialRow>(
              `SELECT * FROM external_connector_credentials
               WHERE connector_id = $1 AND credential_kind = $2 AND user_id IS NULL
               FOR UPDATE`,
              [conn.id, input.credentialKind],
            );

      const existing = existingRes.rows[0];
      let saved: CredentialRow;
      if (existing) {
        const upd = await client.query<CredentialRow>(
          `UPDATE external_connector_credentials
           SET status = 'active',
               identity_version = identity_version + 1,
               bound_endpoint_origin = $2,
               bound_auth_config_hash = $3,
               encrypted_secret = $4,
               token_expires_at = $5,
               refresh_state = 'idle',
               refresh_attempt_id = NULL,
               refresh_lease_expires_at = NULL,
               updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [
            existing.id,
            conn.endpoint_origin,
            conn.auth_config_hash,
            encrypted,
            tokenExpiresAt,
          ],
        );
        saved = upd.rows[0]!;
      } else {
        const ins = await client.query<CredentialRow>(
          `INSERT INTO external_connector_credentials (
             connector_id, credential_kind, user_id, status, identity_version,
             bound_endpoint_origin, bound_auth_config_hash, encrypted_secret,
             token_expires_at, refresh_state, refresh_attempt_id, refresh_lease_expires_at
           )
           VALUES ($1, $2, $3, 'active', 1, $4, $5, $6, $7, 'idle', NULL, NULL)
           RETURNING *`,
          [
            conn.id,
            input.credentialKind,
            targetUserId,
            conn.endpoint_origin,
            conn.auth_config_hash,
            encrypted,
            tokenExpiresAt,
          ],
        );
        saved = ins.rows[0]!;
      }

      await client.query(
        `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
         VALUES ($1, $2, 'credential_connected', $3::jsonb)`,
        [
          conn.id,
          verifiedActor.userId,
          JSON.stringify({
            credentialKind: input.credentialKind,
            identityVersion: saved.identity_version,
            boundEndpointOrigin: conn.endpoint_origin,
            ...(targetUserId ? { targetUserId } : {}),
          }),
        ],
      );

      await client.query('COMMIT');
      return toMetadataDto(saved, conn.auth_config_version);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async revokeGrant(
    client: PoolClient,
    params: {
      connectorId: string;
      userId?: string;
      reason?: string;
      actorUserId: string;
      nextStatus?: 'revoked' | 'reconnect_required';
      credentialKinds?: ReadonlyArray<CredentialKind>;
      skipAudit?: boolean;
    },
  ): Promise<number> {
    return invalidateGrants(client, params.connectorId, params.userId, {
      nextStatus: params.nextStatus,
      actorUserId: params.actorUserId,
      reason: params.reason,
      credentialKinds: params.credentialKinds,
      skipAudit: params.skipAudit,
    });
  }

  async disconnectGrant(
    actor: ConnectorActor,
    connectorId: string,
    options?: {
      userId?: string;
      credentialKind?: CredentialKind;
      reason?: string;
    },
  ): Promise<number> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ConnectorCredentialError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const connRes = await client.query<ConnectorRow>(
        `SELECT * FROM external_connectors WHERE id = $1 FOR UPDATE`,
        [connectorId],
      );
      const conn = connRes.rows[0];
      if (!conn) {
        throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }

      const verifiedActor = await resolveActorMembershipInTx(client, actor);

      if (conn.auth_ownership === 'per_member' && options?.credentialKind !== 'client_secret') {
        if (options?.userId !== undefined && options.userId !== verifiedActor.userId) {
          throw new ConnectorPolicyError(
            403,
            'CONNECTOR_FORBIDDEN',
            'Members may only disconnect their own grant.',
          );
        }
        assertConnectorPermission(
          verifiedActor,
          connectorRowToOwnership(conn),
          'manage_member_grant',
          verifiedActor.userId,
        );
        const count = await invalidateGrants(client, conn.id, verifiedActor.userId, {
          nextStatus: 'revoked',
          actorUserId: verifiedActor.userId,
          reason: options?.reason ?? 'member_disconnected',
        });
        await client.query('COMMIT');
        return count;
      }

      const action: ConnectorAction =
        options?.credentialKind === 'client_secret' ? 'manage_client_secret' : 'manage_shared_secret';
      assertConnectorPermission(verifiedActor, connectorRowToOwnership(conn), action);

      const kinds: CredentialKind[] | undefined = options?.credentialKind
        ? [options.credentialKind]
        : undefined;
      const count = await invalidateGrants(client, conn.id, undefined, {
        nextStatus: 'revoked',
        actorUserId: verifiedActor.userId,
        reason: options?.reason ?? 'admin_revoked',
        credentialKinds: kinds,
      });
      await client.query('COMMIT');
      return count;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Acquires an exclusive 30s DB refresh lease inside a short transaction and releases
   * the connection BEFORE returning the decrypted secret for external HTTP refresh.
   */
  async acquireRefreshLease(
    connectorId: string,
    credentialId: string,
    leaseTtlMs = 30_000,
    actor?: ConnectorActor,
  ): Promise<RefreshLeaseSnapshot> {
    if (!UUID_REGEX.test(connectorId) || !UUID_REGEX.test(credentialId)) {
      throw new ConnectorCredentialError(400, 'INVALID_ID', 'Invalid connectorId or credentialId.');
    }
    if (!Number.isSafeInteger(leaseTtlMs) || leaseTtlMs <= 0 || leaseTtlMs > 120_000) {
      throw new ConnectorCredentialError(400, 'INVALID_LEASE_TTL', 'leaseTtlMs must be 1..120000.');
    }

    let encryptedSecret: string;
    let snapshotMeta: Omit<RefreshLeaseSnapshot, 'decryptedSecret'>;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const connRes = await client.query<ConnectorRow>(
        `SELECT * FROM external_connectors WHERE id = $1 FOR UPDATE`,
        [connectorId],
      );
      const conn = connRes.rows[0];
      if (!conn || conn.status !== 'active') {
        throw createBindingMismatchError('connector_missing_or_inactive');
      }

      const credRes = await client.query<CredentialRow & { lease_is_unexpired: boolean }>(
        `SELECT *,
                (refresh_lease_expires_at IS NOT NULL AND refresh_lease_expires_at > clock_timestamp()) AS lease_is_unexpired
         FROM external_connector_credentials
         WHERE id = $1 AND connector_id = $2
         FOR UPDATE`,
        [credentialId, connectorId],
      );
      const cred = credRes.rows[0];
      if (!cred || cred.status !== 'active' || !cred.encrypted_secret) {
        throw createBindingMismatchError('credential_missing_or_inactive');
      }

      if (actor) {
        const verifiedActor = await resolveActorMembershipInTx(client, actor);
        const action: ConnectorAction =
          cred.credential_kind === 'member_grant'
            ? 'manage_member_grant'
            : cred.credential_kind === 'client_secret'
              ? 'manage_client_secret'
              : 'manage_shared_secret';
        assertConnectorPermission(
          verifiedActor,
          connectorRowToOwnership(conn),
          action,
          cred.user_id ?? undefined,
        );
        if (cred.credential_kind === 'member_grant' && cred.user_id !== verifiedActor.userId) {
          throw createBindingMismatchError('member_grant_owner_mismatch');
        }
      }

      if (
        cred.bound_endpoint_origin !== conn.endpoint_origin ||
        cred.bound_auth_config_hash !== conn.auth_config_hash
      ) {
        throw createBindingMismatchError('credential_endpoint_or_hash_mismatch');
      }

      if (cred.refresh_state === 'refreshing') {
        throw new ConnectorCredentialError(
          409,
          cred.lease_is_unexpired ? 'REFRESH_LEASE_ACTIVE' : 'REFRESH_LEASE_EXPIRED_CLEANUP_REQUIRED',
          'A refresh lease already exists for this credential.',
        );
      }

      const attemptId = randomUUID();
      const updRes = await client.query<{
        refresh_attempt_id: string;
        refresh_lease_expires_at: Date;
      }>(
        `UPDATE external_connector_credentials
         SET refresh_state = 'refreshing',
             refresh_attempt_id = $2,
             refresh_lease_expires_at = clock_timestamp() + ($3::integer * interval '1 millisecond'),
             updated_at = now()
         WHERE id = $1
         RETURNING refresh_attempt_id, refresh_lease_expires_at`,
        [cred.id, attemptId, leaseTtlMs],
      );

      await client.query('COMMIT');
      encryptedSecret = cred.encrypted_secret;
      snapshotMeta = {
        credentialId: cred.id,
        connectorId: conn.id,
        refreshAttemptId: updRes.rows[0]!.refresh_attempt_id,
        identityVersion: cred.identity_version,
        boundAuthConfigHash: cred.bound_auth_config_hash,
        authConfigVersion: conn.auth_config_version,
        boundEndpointOrigin: cred.bound_endpoint_origin,
        leaseExpiresAt: updRes.rows[0]!.refresh_lease_expires_at,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const decryptedSecret = decryptCredentials<Record<string, unknown>>(
      encryptedSecret,
      this.encryptionKey,
    );
    return {
      ...snapshotMeta,
      decryptedSecret,
    };
  }

  async commitConditionalRefresh(
    snapshot: RefreshLeaseSnapshot,
    newSecretPayload: Record<string, unknown>,
    newTokenExpiresAt?: Date | null,
  ): Promise<{ committed: boolean }> {
    const tokenExpiresAt = validateOptionalDate(newTokenExpiresAt, 'newTokenExpiresAt');
    const validated = validateSecretPayload(newSecretPayload);
    const encrypted = encryptCredentials(validated, this.encryptionKey);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await executeConditionalRefreshUpdate(client, {
        connectorId: snapshot.connectorId,
        credentialId: snapshot.credentialId,
        refreshAttemptId: snapshot.refreshAttemptId,
        identityVersion: snapshot.identityVersion,
        boundAuthConfigHash: snapshot.boundAuthConfigHash,
        authConfigVersion: snapshot.authConfigVersion,
        encryptedSecret: encrypted,
        tokenExpiresAt,
      });
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async completeConditionalRefresh(
    snapshot: RefreshLeaseSnapshot,
    newSecretPayload: Record<string, unknown>,
    newTokenExpiresAt?: Date | null,
  ): Promise<{ committed: boolean }> {
    return this.commitConditionalRefresh(snapshot, newSecretPayload, newTokenExpiresAt);
  }

  async releaseOrInvalidateExpiredRefresh(params: {
    connectorId: string;
    credentialId: string;
    refreshAttemptId: string;
    identityVersion: number;
    rotatingRefreshTokens?: boolean;
    actorUserId?: string;
    reason?: string;
  }): Promise<{ action: 'invalidated' | 'released' | 'noop' }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const connRes = await client.query<ConnectorRow>(
        `SELECT * FROM external_connectors WHERE id = $1 FOR UPDATE`,
        [params.connectorId],
      );
      const conn = connRes.rows[0];
      if (!conn) {
        await client.query('COMMIT');
        return { action: 'noop' };
      }

      const credRes = await client.query<CredentialRow>(
        `SELECT * FROM external_connector_credentials
         WHERE id = $1 AND connector_id = $2
         FOR UPDATE`,
        [params.credentialId, params.connectorId],
      );
      const cred = credRes.rows[0];
      if (
        !cred ||
        cred.refresh_state !== 'refreshing' ||
        cred.refresh_attempt_id !== params.refreshAttemptId ||
        cred.identity_version !== params.identityVersion
      ) {
        await client.query('COMMIT');
        return { action: 'noop' };
      }

      if (params.rotatingRefreshTokens !== false) {
        await client.query(
          `UPDATE external_connector_credentials
           SET status = 'reconnect_required',
               identity_version = identity_version + 1,
               encrypted_secret = NULL,
               token_expires_at = NULL,
               refresh_state = 'idle',
               refresh_attempt_id = NULL,
               refresh_lease_expires_at = NULL,
               updated_at = now()
           WHERE id = $1`,
          [cred.id],
        );
        const actorId = params.actorUserId ?? cred.user_id ?? conn.owner_user_id ?? conn.created_by;
        await client.query(
          `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
           VALUES ($1, $2, 'credentials_invalidated_on_config_change', $3::jsonb)`,
          [
            conn.id,
            actorId,
            JSON.stringify({
              reason: params.reason ?? 'refresh_lease_expired_rotating_token',
              nextStatus: 'reconnect_required',
              credentialKind: cred.credential_kind,
              identityVersion: cred.identity_version + 1,
            }),
          ],
        );
        await client.query('COMMIT');
        return { action: 'invalidated' };
      }

      if (cred.status !== 'active') {
        await client.query('COMMIT');
        return { action: 'noop' };
      }

      await client.query(
        `UPDATE external_connector_credentials
         SET refresh_state = 'idle',
             refresh_attempt_id = NULL,
             refresh_lease_expires_at = NULL,
             updated_at = now()
         WHERE id = $1`,
        [cred.id],
      );
      await client.query('COMMIT');
      return { action: 'released' };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Internal-only secret retrieval path for runtime HTTP dispatch.
   * Never exposed on public connector DTOs; verifies live actor membership,
   * active connector/credential state, endpoint/hash binding, and optional pinned CredentialBinding.
   */
  async getActiveSecretForDispatch(
    actor: ConnectorActor,
    connectorId: string,
    expectedBinding?: CredentialBinding,
    options?: { credentialKindOverride?: 'client_secret' },
  ): Promise<ActiveDispatchSecret> {
    if (!actor || !actor.userId || actor.workspaceMode === 'legacy') {
      throw createBindingMismatchError('invalid_actor_or_legacy_workspace');
    }
    if (!UUID_REGEX.test(connectorId)) {
      throw createBindingMismatchError('invalid_connector_id');
    }

    const client = await this.pool.connect();
    let conn: ConnectorRow | undefined;
    let cred: CredentialRow | undefined;
    try {
      const verifiedActor = await resolveActorMembershipInTx(client, actor);
      const connRes = await client.query<ConnectorRow>(
        `SELECT * FROM external_connectors WHERE id = $1`,
        [connectorId],
      );
      conn = connRes.rows[0];
      if (!conn || conn.status !== 'active') {
        throw createBindingMismatchError('connector_missing_or_inactive');
      }

      try {
        assertConnectorPermission(verifiedActor, connectorRowToOwnership(conn), 'use_in_chat');
      } catch {
        throw createBindingMismatchError('actor_permission_denied');
      }

      if (conn.auth_type === 'none') {
        if (expectedBinding) {
          if (
            expectedBinding.connectorId !== conn.id ||
            expectedBinding.credentialId !== 'none' ||
            expectedBinding.identityVersion !== 0 ||
            expectedBinding.endpointOrigin !== conn.endpoint_origin ||
            expectedBinding.authConfigHash !== conn.auth_config_hash ||
            expectedBinding.authConfigVersion !== conn.auth_config_version
          ) {
            throw createBindingMismatchError('none_auth_binding_mismatch');
          }
        }
        return {
          connectorId: conn.id,
          credentialId: 'none',
          credentialKind: 'none',
          identityVersion: 0,
          endpointOrigin: conn.endpoint_origin,
          authConfigHash: conn.auth_config_hash,
          authConfigVersion: conn.auth_config_version,
          authType: conn.auth_type,
          authConfig: conn.auth_config ?? {},
          tokenExpiresAt: null,
          secret: null,
        };
      }

      const targetKind: CredentialKind =
        options?.credentialKindOverride ??
        (conn.auth_ownership === 'per_member' ? 'member_grant' : 'shared_secret');

      const credRes =
        targetKind === 'member_grant'
          ? await client.query<CredentialRow>(
              `SELECT * FROM external_connector_credentials
               WHERE connector_id = $1 AND credential_kind = 'member_grant' AND user_id = $2`,
              [conn.id, verifiedActor.userId],
            )
          : await client.query<CredentialRow>(
              `SELECT * FROM external_connector_credentials
               WHERE connector_id = $1 AND credential_kind = $2 AND user_id IS NULL`,
              [conn.id, targetKind],
            );

      cred = credRes.rows[0];
      if (!cred || cred.status !== 'active' || !cred.encrypted_secret) {
        throw createBindingMismatchError('credential_missing_or_inactive');
      }

      if (
        cred.bound_endpoint_origin !== conn.endpoint_origin ||
        cred.bound_auth_config_hash !== conn.auth_config_hash
      ) {
        throw createBindingMismatchError('credential_bound_config_mismatch');
      }

      if (expectedBinding) {
        if (
          expectedBinding.connectorId !== conn.id ||
          expectedBinding.credentialId !== cred.id ||
          expectedBinding.identityVersion !== cred.identity_version ||
          expectedBinding.endpointOrigin !== conn.endpoint_origin ||
          expectedBinding.authConfigHash !== conn.auth_config_hash ||
          expectedBinding.authConfigVersion !== conn.auth_config_version
        ) {
          throw createBindingMismatchError('pinned_binding_mismatch');
        }
      }
    } finally {
      client.release();
    }

    const secret = decryptCredentials<Record<string, unknown>>(
      cred.encrypted_secret!,
      this.encryptionKey,
    );
    return {
      connectorId: conn.id,
      credentialId: cred.id,
      credentialKind: cred.credential_kind,
      identityVersion: cred.identity_version,
      endpointOrigin: conn.endpoint_origin,
      authConfigHash: conn.auth_config_hash,
      authConfigVersion: conn.auth_config_version,
      authType: conn.auth_type,
      authConfig: conn.auth_config ?? {},
      tokenExpiresAt: cred.token_expires_at,
      secret,
    };
  }
}
