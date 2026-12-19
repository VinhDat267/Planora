import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { PoolClient } from 'pg';
import { decryptCredentials, encryptCredentials, StepError } from '@wap/tool-adapters';
import { isPlainObject, isUnsafeObjectKey, type CredentialBinding } from '@wap/tool-schemas';
import { PluginOAuthStateRepo } from '../../db/repositories/plugin-oauth-state-repo.js';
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

export type RefreshIntent = 'admin_manage' | 'runtime_use';

export interface RefreshLeaseSnapshot {
  credentialId: string;
  connectorId: string;
  refreshAttemptId: string;
  identityVersion: number;
  boundAuthConfigHash: string;
  authConfigVersion: number;
  boundEndpointOrigin: string;
  leaseExpiresAt: Date;
  dbClockSkewMs?: number;
  tokenExpiresAt?: Date | null;
  decryptedSecret: Record<string, unknown>;
  actorUserId?: string;
  refreshIntent?: RefreshIntent;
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

export interface OAuthStartSnapshot {
  connectorId: string;
  authConfigVersion: number;
  authConfigHash: string;
  endpointOrigin: string;
  grantIdentityVersion: number;
  hasActiveClientSecret: boolean;
}

export interface UpsertOAuthGrantFromCallbackInput {
  actor: ConnectorActor;
  connectorId: string;
  secretPayload: Record<string, unknown>;
  tokenExpiresAt: Date | null;
  expectedAuthConfigVersion: number;
  expectedAuthConfigHash: string;
  expectedEndpointOrigin?: string;
  expectedGrantIdentityVersion: number;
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
  slug: string;
  status: 'active' | 'paused' | 'error';
  endpoint_origin: string;
  auth_type: ConnectorAuthType;
  auth_ownership: ConnectorAuthOwnership;
  auth_config: Record<string, unknown>;
  auth_config_hash: string;
  auth_config_version: number;
  created_by: string;
}

export interface AuditConnectorMetadata {
  id: string;
  slug: string;
  owner_type: 'personal' | 'organization';
  workspace_id: string | null;
  owner_user_id: string | null;
}

export function buildConnectorAuditDetails(
  conn: AuditConnectorMetadata,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...extra,
    connectorId: conn.id,
    slug: conn.slug,
    ownerType: conn.owner_type,
    workspaceId: conn.workspace_id,
    ownerUserId: conn.owner_user_id,
  };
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
const CANONICAL_BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;
const ALL_CREDENTIAL_KINDS: readonly CredentialKind[] = [
  'client_secret',
  'shared_secret',
  'member_grant',
];

export interface ScopedOwnerTarget {
  ownerType: 'personal' | 'organization';
  workspaceId: string | null;
  ownerUserId: string | null;
}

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

async function resolveActorMembership(
  queryable: Pick<PoolClient, 'query'>,
  actor: ConnectorActor,
  action: ConnectorAction,
  targetUserId?: string,
  options?: { lockMembership?: boolean },
): Promise<{ verifiedActor: ConnectorActor; ownerScope: ScopedOwnerTarget }> {
  if (!actor || !actor.userId) {
    throw new ConnectorPolicyError(401, 'AUTH_REQUIRED', 'Authentication required.');
  }
  if (
    actor.workspaceMode === 'legacy' ||
    (actor.workspaceMode !== 'personal' && actor.workspaceMode !== 'organization')
  ) {
    throw new ConnectorPolicyError(
      400,
      'WORKSPACE_HEADER_REQUIRED',
      'X-Workspace-Id header is required (personal or organization UUID).',
    );
  }
  if (!UUID_REGEX.test(actor.userId)) {
    throw new ConnectorPolicyError(403, 'WORKSPACE_ACCESS_DENIED', 'Invalid userId.');
  }

  const normalizedUserId = actor.userId.toLowerCase();
  const normalizedTargetUserId =
    targetUserId !== undefined ? targetUserId.toLowerCase() : undefined;
  const shareLock = options?.lockMembership ? ' FOR SHARE' : '';

  if (actor.workspaceMode === 'personal') {
    const userRes = await queryable.query<{ status: string }>(
      `SELECT status FROM users WHERE id = $1${shareLock}`,
      [normalizedUserId],
    );
    if (userRes.rows[0]?.status !== 'active') {
      throw new ConnectorPolicyError(403, 'ACCOUNT_INACTIVE', 'User account is not active.');
    }
    const ownerScope: ScopedOwnerTarget = {
      ownerType: 'personal',
      workspaceId: null,
      ownerUserId: normalizedUserId,
    };
    const verifiedActor: ConnectorActor = {
      ...actor,
      userId: normalizedUserId,
      workspaceId: null,
      orgRole: null,
      membershipStatus: null,
    };
    assertConnectorPermission(verifiedActor, ownerScope, action, normalizedTargetUserId);
    return { verifiedActor, ownerScope };
  }

  if (!actor.workspaceId || !UUID_REGEX.test(actor.workspaceId)) {
    throw new ConnectorPolicyError(
      403,
      'WORKSPACE_ACCESS_DENIED',
      'Valid organization workspaceId is required.',
    );
  }
  const normalizedWorkspaceId = actor.workspaceId.toLowerCase();

  // Lock workspace_members BEFORE users to match AdminUserRepo.mutateForWorkspace lock order.
  const memberRes = await queryable.query<{
    role: 'admin' | 'member';
    status: 'active' | 'pending' | 'disabled';
  }>(
    `SELECT role, status
     FROM workspace_members
     WHERE workspace_id = $1 AND user_id = $2${shareLock}`,
    [normalizedWorkspaceId, normalizedUserId],
  );
  const userRes = await queryable.query<{ status: string }>(
    `SELECT status FROM users WHERE id = $1${shareLock}`,
    [normalizedUserId],
  );
  if (userRes.rows[0]?.status !== 'active') {
    throw new ConnectorPolicyError(403, 'ACCOUNT_INACTIVE', 'User account is not active.');
  }
  const row = memberRes.rows[0];
  const verifiedActor: ConnectorActor = {
    ...actor,
    userId: normalizedUserId,
    workspaceId: normalizedWorkspaceId,
    orgRole: row?.role ?? null,
    membershipStatus: row?.status ?? null,
  };
  const ownerScope: ScopedOwnerTarget = {
    ownerType: 'organization',
    workspaceId: normalizedWorkspaceId,
    ownerUserId: null,
  };
  assertConnectorPermission(verifiedActor, ownerScope, action, normalizedTargetUserId);
  return { verifiedActor, ownerScope };
}

async function queryScopedConnector(
  queryable: Pick<PoolClient, 'query'>,
  connectorId: string,
  ownerScope: ScopedOwnerTarget,
  forUpdate: boolean,
): Promise<ConnectorRow | undefined> {
  const lock = forUpdate ? ' FOR UPDATE' : '';
  const res =
    ownerScope.ownerType === 'personal'
      ? await queryable.query<ConnectorRow>(
          `SELECT * FROM external_connectors
           WHERE id = $1 AND owner_type = 'personal' AND owner_user_id = $2${lock}`,
          [connectorId, ownerScope.ownerUserId],
        )
      : await queryable.query<ConnectorRow>(
          `SELECT * FROM external_connectors
           WHERE id = $1 AND owner_type = 'organization' AND workspace_id = $2${lock}`,
          [connectorId, ownerScope.workspaceId],
        );
  return res.rows[0];
}

export function validateOptionalDate(value: unknown, fieldName: string): Date | null {
  if (value === undefined || value === null) return null;
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new ConnectorCredentialError(400, 'INVALID_TOKEN_EXPIRY', `${fieldName} must be a valid Date.`);
  }
  return value;
}

export function assertEncryptedCredentialsFormat(encrypted: string): string {
  if (typeof encrypted !== 'string' || encrypted.length === 0) {
    throw new ConnectorCredentialError(
      400,
      'INVALID_ENCRYPTED_SECRET',
      'Encrypted credential payload must be a non-empty v1 ciphertext string.',
    );
  }
  const parts = encrypted.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new ConnectorCredentialError(
      400,
      'INVALID_ENCRYPTED_SECRET',
      'Encrypted credential payload must use v1:iv:tag:ciphertext format.',
    );
  }
  const [, ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new ConnectorCredentialError(
      400,
      'INVALID_ENCRYPTED_SECRET',
      'Encrypted credential payload has empty segment.',
    );
  }
  if (
    !CANONICAL_BASE64_RE.test(ivB64) ||
    !CANONICAL_BASE64_RE.test(tagB64) ||
    !CANONICAL_BASE64_RE.test(dataB64)
  ) {
    throw new ConnectorCredentialError(
      400,
      'INVALID_ENCRYPTED_SECRET',
      'Encrypted credential payload contains invalid base64.',
    );
  }
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');
  if (
    iv.toString('base64') !== ivB64 ||
    tag.toString('base64') !== tagB64 ||
    data.toString('base64') !== dataB64 ||
    iv.length !== 12 ||
    tag.length !== 16 ||
    data.length === 0
  ) {
    throw new ConnectorCredentialError(
      400,
      'INVALID_ENCRYPTED_SECRET',
      'Encrypted credential payload failed AES-256-GCM envelope validation.',
    );
  }
  return encrypted;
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
    slug: string;
    owner_type: 'personal' | 'organization';
    workspace_id: string | null;
    owner_user_id: string | null;
    created_by: string;
  }>(
    `SELECT id, slug, owner_type, workspace_id, owner_user_id, created_by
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
        JSON.stringify(
          buildConnectorAuditDetails(conn, {
            reason: options?.reason ?? (userId ? 'member_disconnect' : 'grants_invalidated'),
            nextStatus,
            affectedCount: updateRes.rowCount ?? ids.length,
            credentialKinds: Array.from(new Set(lockedCreds.map((r) => r.credential_kind))),
            ...(userId ? { targetUserId: userId } : {}),
          }),
        ),
      ],
    );
  }

  return updateRes.rowCount ?? 0;
}

/**
 * Persists a revoked v1 OAuth grant tombstone inside the caller's locked transaction
 * when disconnecting a grant that has no row yet, fencing any in-flight first callback.
 */
async function insertRevokedOAuthGrant(
  client: PoolClient,
  conn: ConnectorRow,
  actorUserId: string,
  reason: string,
): Promise<number> {
  const isPerMember = conn.auth_ownership === 'per_member';
  const credentialKind: CredentialKind = isPerMember ? 'member_grant' : 'shared_secret';
  const targetUserId = isPerMember ? actorUserId : null;

  const insertRes = await client.query<{ identity_version: number }>(
    `INSERT INTO external_connector_credentials (
       connector_id, credential_kind, user_id, status, identity_version,
       bound_endpoint_origin, bound_auth_config_hash, encrypted_secret,
       token_expires_at, refresh_state, refresh_attempt_id, refresh_lease_expires_at
     )
     VALUES ($1, $2, $3, 'revoked', 1, $4, $5, NULL, NULL, 'idle', NULL, NULL)
     RETURNING identity_version`,
    [conn.id, credentialKind, targetUserId, conn.endpoint_origin, conn.auth_config_hash],
  );
  const insertedRow = insertRes.rows[0];
  if (insertRes.rowCount !== 1 || !insertedRow) {
    throw new ConnectorCredentialError(
      500,
      'CREDENTIAL_REVOCATION_PERSIST_FAILED',
      'Failed to persist revoked OAuth grant record.',
    );
  }

  await client.query(
    `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
     VALUES ($1, $2, 'credentials_revoked', $3::jsonb)`,
    [
      conn.id,
      actorUserId,
      JSON.stringify(
        buildConnectorAuditDetails(conn, {
          reason,
          nextStatus: 'revoked',
          affectedCount: 0,
          createdRevokedRecord: true,
          credentialKinds: [credentialKind],
          ...(targetUserId ? { targetUserId } : {}),
        }),
      ),
    ],
  );

  return insertedRow.identity_version;
}

/**
 * Executes the Spec r3 §4.2 R2-04 conditional refresh UPDATE inside an existing transaction,
 * enforcing `external_connectors (FOR UPDATE) -> external_connector_credentials (FOR UPDATE)
 * -> workspace_members (FOR SHARE) -> users (FOR SHARE)`.
 * Verifies live ownership/membership before writing; if authorization is no longer valid while
 * this refresh attempt holds the active lease, refuses to write the refreshed secret and
 * revokes/cleans the lease per revocation policy.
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
    actorUserId?: string;
    refreshIntent?: RefreshIntent;
  },
): Promise<{ committed: boolean }> {
  const normalizedAttemptId = params.refreshAttemptId.toLowerCase();
  const normalizedActorUserId = params.actorUserId?.toLowerCase();
  const refreshIntent: RefreshIntent = params.refreshIntent ?? 'admin_manage';

  const connRes = await client.query<ConnectorRow>(
    `SELECT * FROM external_connectors WHERE id = $1 FOR UPDATE`,
    [params.connectorId],
  );
  const conn = connRes.rows[0];
  if (!conn) {
    return { committed: false };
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
    cred.status !== 'active' ||
    cred.refresh_state !== 'refreshing' ||
    cred.refresh_attempt_id !== normalizedAttemptId ||
    cred.identity_version !== params.identityVersion
  ) {
    return { committed: false };
  }

  let authorized = false;
  let revokeOwnerGrant = false;

  if (conn.owner_type === 'personal') {
    revokeOwnerGrant = true;
    const ownerMatches =
      conn.owner_user_id !== null &&
      (!normalizedActorUserId || normalizedActorUserId === conn.owner_user_id);
    if (ownerMatches) {
      const userRes = await client.query<{ status: string }>(
        `SELECT status FROM users WHERE id = $1 FOR SHARE`,
        [conn.owner_user_id],
      );
      authorized = userRes.rows[0]?.status === 'active';
    }
  } else if (cred.credential_kind === 'member_grant') {
    revokeOwnerGrant = true;
    const ownerMatches =
      conn.auth_ownership === 'per_member' &&
      conn.workspace_id !== null &&
      cred.user_id !== null &&
      (!normalizedActorUserId || normalizedActorUserId === cred.user_id);
    if (ownerMatches) {
      const memberRes = await client.query<{ status: string }>(
        `SELECT status FROM workspace_members
         WHERE workspace_id = $1 AND user_id = $2
         FOR SHARE`,
        [conn.workspace_id, cred.user_id],
      );
      const userRes = await client.query<{ status: string }>(
        `SELECT status FROM users WHERE id = $1 FOR SHARE`,
        [cred.user_id],
      );
      authorized =
        memberRes.rows[0]?.status === 'active' &&
        userRes.rows[0]?.status === 'active';
    }
  } else {
    // Organization shared_secret or client_secret
    const kindMatches =
      cred.credential_kind === 'shared_secret'
        ? conn.auth_ownership === 'shared'
        : conn.auth_type === 'oauth2_pkce';
    if (kindMatches && conn.workspace_id !== null) {
      if (normalizedActorUserId) {
        const memberRes = await client.query<{ role: string; status: string }>(
          `SELECT role, status FROM workspace_members
           WHERE workspace_id = $1 AND user_id = $2
           FOR SHARE`,
          [conn.workspace_id, normalizedActorUserId],
        );
        const userRes = await client.query<{ status: string }>(
          `SELECT status FROM users WHERE id = $1 FOR SHARE`,
          [normalizedActorUserId],
        );
        const roleAuthorized =
          cred.credential_kind === 'shared_secret' && refreshIntent === 'runtime_use'
            ? true
            : memberRes.rows[0]?.role === 'admin';
        authorized =
          memberRes.rows[0]?.status === 'active' &&
          roleAuthorized &&
          userRes.rows[0]?.status === 'active';
      } else {
        authorized = true;
      }
    }
  }

  if (!authorized) {
    if (revokeOwnerGrant) {
      await client.query(
        `UPDATE external_connector_credentials
         SET status = 'revoked',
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
      const actorId = normalizedActorUserId ?? cred.user_id ?? conn.owner_user_id ?? conn.created_by;
      await client.query(
        `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
         VALUES ($1, $2, 'credentials_revoked', $3::jsonb)`,
        [
          conn.id,
          actorId,
          JSON.stringify(
            buildConnectorAuditDetails(conn, {
              reason: 'member_or_owner_inactive_during_refresh',
              nextStatus: 'revoked',
              credentialKind: cred.credential_kind,
              identityVersion: cred.identity_version + 1,
              ...(cred.user_id ? { targetUserId: cred.user_id } : {}),
            }),
          ),
        ],
      );
    } else {
      const rotatingRefreshTokens = conn.auth_config?.rotatingRefreshTokens !== false;
      if (rotatingRefreshTokens) {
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
        const actorId = normalizedActorUserId ?? conn.created_by;
        await client.query(
          `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
           VALUES ($1, $2, 'credentials_invalidated_on_config_change', $3::jsonb)`,
          [
            conn.id,
            actorId,
            JSON.stringify(
              buildConnectorAuditDetails(conn, {
                reason: 'actor_unauthorized_during_refresh',
                nextStatus: 'reconnect_required',
                credentialKind: cred.credential_kind,
                identityVersion: cred.identity_version + 1,
              }),
            ),
          ],
        );
      } else {
        await client.query(
          `UPDATE external_connector_credentials
           SET refresh_state = 'idle',
               refresh_attempt_id = NULL,
               refresh_lease_expires_at = NULL,
               updated_at = now()
           WHERE id = $1`,
          [cred.id],
        );
      }
    }
    return { committed: false };
  }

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
    const action: ConnectorAction =
      input.credentialKind === 'shared_secret'
        ? 'manage_shared_secret'
        : input.credentialKind === 'client_secret'
          ? 'manage_client_secret'
          : 'manage_member_grant';

    // Validate actor, non-legacy workspace, UUIDs, and active membership BEFORE opening TX or locking connector
    const preScope = await resolveActorMembership(
      this.pool,
      actor,
      action,
      input.credentialKind === 'member_grant' ? actor.userId : undefined,
    );

    const tokenExpiresAt = validateOptionalDate(input.tokenExpiresAt, 'tokenExpiresAt');
    const payload = validateSecretPayload(input.secretPayload);
    const encrypted = encryptCredentials(payload, this.encryptionKey);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Lock connector FIRST, then lock & re-verify membership (FOR SHARE) to prevent demotion/disable TOCTOU.
      const conn = await queryScopedConnector(client, input.connectorId, preScope.ownerScope, true);
      const { verifiedActor } = await resolveActorMembership(
        client,
        actor,
        action,
        input.credentialKind === 'member_grant' ? actor.userId : undefined,
        { lockMembership: true },
      );
      if (!conn) {
        throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }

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
          JSON.stringify(
            buildConnectorAuditDetails(conn, {
              credentialKind: input.credentialKind,
              identityVersion: saved.identity_version,
              boundEndpointOrigin: conn.endpoint_origin,
              ...(targetUserId ? { targetUserId } : {}),
            }),
          ),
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

  /**
   * Atomically persists an OAuth2 grant minted by the callback route after locking
   * `external_connectors FOR UPDATE -> workspace_members FOR SHARE -> users FOR SHARE
   * -> external_connector_credentials FOR UPDATE`.
   * Re-verifies live actor permissions plus `status === 'active'`, `auth_type === 'oauth2_pkce'`,
   * `auth_config_version`, `auth_config_hash`, and optional `endpoint_origin` (C-03 TOCTOU defense).
   */
  async upsertOAuthGrantFromCallback(
    input: UpsertOAuthGrantFromCallbackInput,
  ): Promise<CredentialMetadataDto> {
    if (!UUID_REGEX.test(input.connectorId)) {
      throw new ConnectorCredentialError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }
    if (
      !Number.isSafeInteger(input.expectedAuthConfigVersion) ||
      input.expectedAuthConfigVersion < 1 ||
      typeof input.expectedAuthConfigHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(input.expectedAuthConfigHash)
    ) {
      throw new ConnectorCredentialError(
        400,
        'INVALID_OAUTH_CONFIG_BINDING',
        'Valid expectedAuthConfigVersion and expectedAuthConfigHash are required.',
      );
    }
    if (
      !Number.isSafeInteger(input.expectedGrantIdentityVersion) ||
      input.expectedGrantIdentityVersion < 0
    ) {
      throw new ConnectorCredentialError(
        409,
        'OAUTH_GRANT_SUPERSEDED',
        'Expected grant identity version is missing or invalid.',
      );
    }

    const preScope = await resolveActorMembership(this.pool, input.actor, 'use_in_chat');
    const tokenExpiresAt = validateOptionalDate(input.tokenExpiresAt, 'tokenExpiresAt');
    const payload = validateSecretPayload(input.secretPayload);
    if (typeof payload.accessToken !== 'string' || payload.accessToken.trim().length === 0) {
      throw new ConnectorCredentialError(
        400,
        'INVALID_SECRET_PAYLOAD',
        'OAuth grant payload must contain a non-empty accessToken.',
      );
    }
    const encrypted = encryptCredentials(payload, this.encryptionKey);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      // Canonical lock order: external_connectors -> workspace_members -> users -> external_connector_credentials
      const conn = await queryScopedConnector(client, input.connectorId, preScope.ownerScope, true);
      if (!conn) {
        await resolveActorMembership(client, input.actor, 'use_in_chat', undefined, {
          lockMembership: true,
        });
        throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }

      const credentialKind: CredentialKind =
        conn.auth_ownership === 'per_member' ? 'member_grant' : 'shared_secret';
      const action: ConnectorAction =
        credentialKind === 'member_grant' ? 'manage_member_grant' : 'manage_shared_secret';
      const { verifiedActor } = await resolveActorMembership(
        client,
        input.actor,
        action,
        credentialKind === 'member_grant' ? input.actor.userId : undefined,
        { lockMembership: true },
      );

      assertConnectorPermission(
        verifiedActor,
        connectorRowToOwnership(conn),
        action,
        credentialKind === 'member_grant' ? verifiedActor.userId : undefined,
      );

      if (
        conn.status !== 'active' ||
        conn.auth_type !== 'oauth2_pkce' ||
        conn.auth_config_version !== input.expectedAuthConfigVersion ||
        conn.auth_config_hash !== input.expectedAuthConfigHash ||
        (input.expectedEndpointOrigin !== undefined &&
          conn.endpoint_origin !== input.expectedEndpointOrigin)
      ) {
        throw new ConnectorCredentialError(
          409,
          'CONNECTOR_CONFIG_CHANGED',
          'Connector status or OAuth configuration changed before storing the grant.',
        );
      }

      const targetUserId = credentialKind === 'member_grant' ? verifiedActor.userId : null;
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
               WHERE connector_id = $1 AND credential_kind = 'shared_secret' AND user_id IS NULL
               FOR UPDATE`,
              [conn.id],
            );

      const existing = existingRes.rows[0];
      const currentGrantVersion = existing ? existing.identity_version : 0;
      if (currentGrantVersion !== input.expectedGrantIdentityVersion) {
        throw new ConnectorCredentialError(
          409,
          'OAUTH_GRANT_SUPERSEDED',
          'Connector grant was disconnected or superseded before OAuth callback completed.',
        );
      }

      if (conn.auth_config?.tokenEndpointAuthMethod !== 'none') {
        const clientSecretRes = await client.query<{ id: string }>(
          `SELECT id
           FROM external_connector_credentials
           WHERE connector_id = $1
             AND credential_kind = 'client_secret'
             AND user_id IS NULL
             AND status = 'active'
             AND encrypted_secret IS NOT NULL
             AND bound_endpoint_origin = $2
             AND bound_auth_config_hash = $3
           FOR SHARE`,
          [conn.id, conn.endpoint_origin, conn.auth_config_hash],
        );
        if ((clientSecretRes.rowCount ?? 0) === 0) {
          throw new ConnectorCredentialError(
            409,
            'CLIENT_SECRET_REQUIRED',
            'Connector client_secret was removed or invalidated before OAuth callback completed.',
          );
        }
      }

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
            credentialKind,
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
          JSON.stringify(
            buildConnectorAuditDetails(conn, {
              credentialKind,
              via: 'oauth2_pkce',
              identityVersion: saved.identity_version,
              boundEndpointOrigin: conn.endpoint_origin,
              ...(targetUserId ? { targetUserId } : {}),
            }),
          ),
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

  /**
   * Reads a consistent OAuth start snapshot (config binding, current grant identity_version,
   * and boolean client_secret readiness) inside a single `REPEATABLE READ READ ONLY` transaction.
   * Callers MUST NOT expose `hasActiveClientSecret` to non-admin Org Members.
   */
  async getOAuthStartSnapshot(
    actor: ConnectorActor,
    connectorId: string,
  ): Promise<OAuthStartSnapshot> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ConnectorCredentialError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }

    const client = await this.pool.connect();
    let inTx = false;
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      inTx = true;

      const { verifiedActor, ownerScope } = await resolveActorMembership(client, actor, 'use_in_chat');
      const conn = await queryScopedConnector(client, connectorId, ownerScope, false);
      if (!conn) {
        throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }

      const credentialKind: CredentialKind =
        conn.auth_ownership === 'per_member' ? 'member_grant' : 'shared_secret';
      const action: ConnectorAction =
        credentialKind === 'member_grant' ? 'manage_member_grant' : 'manage_shared_secret';
      assertConnectorPermission(
        verifiedActor,
        connectorRowToOwnership(conn),
        action,
        credentialKind === 'member_grant' ? verifiedActor.userId : undefined,
      );

      if (conn.status !== 'active') {
        throw new ConnectorCredentialError(
          409,
          'CONNECTOR_NOT_ACTIVE',
          'Cannot start OAuth while connector is not active.',
        );
      }
      if (conn.auth_type !== 'oauth2_pkce') {
        throw new ConnectorCredentialError(
          400,
          'OAUTH_NOT_CONFIGURED',
          'Connector is not configured for oauth2_pkce authentication.',
        );
      }

      const targetUserId = credentialKind === 'member_grant' ? verifiedActor.userId : null;
      const grantRes =
        targetUserId !== null
          ? await client.query<{ identity_version: number }>(
              `SELECT identity_version
               FROM external_connector_credentials
               WHERE connector_id = $1
                 AND credential_kind = 'member_grant'
                 AND user_id = $2`,
              [conn.id, targetUserId],
            )
          : await client.query<{ identity_version: number }>(
              `SELECT identity_version
               FROM external_connector_credentials
               WHERE connector_id = $1
                 AND credential_kind = 'shared_secret'
                 AND user_id IS NULL`,
              [conn.id],
            );

      const clientSecretRes = await client.query<{ ok: number }>(
        `SELECT 1 AS ok
         FROM external_connector_credentials
         WHERE connector_id = $1
           AND credential_kind = 'client_secret'
           AND user_id IS NULL
           AND status = 'active'
           AND encrypted_secret IS NOT NULL
           AND bound_endpoint_origin = $2
           AND bound_auth_config_hash = $3
         LIMIT 1`,
        [conn.id, conn.endpoint_origin, conn.auth_config_hash],
      );

      await client.query('COMMIT');
      inTx = false;
      return {
        connectorId: conn.id,
        authConfigVersion: conn.auth_config_version,
        authConfigHash: conn.auth_config_hash,
        endpointOrigin: conn.endpoint_origin,
        grantIdentityVersion: grantRes.rows[0]?.identity_version ?? 0,
        hasActiveClientSecret: (clientSecretRes.rowCount ?? 0) > 0,
      };
    } catch (err) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Reads the current monotonic grant `identity_version` (`0` when no row exists yet)
   * inside a `REPEATABLE READ READ ONLY` transaction so OAuth callbacks can fail fast
   * before calling `/oauth/token`.
   */
  async getCurrentGrantIdentityVersion(
    actor: ConnectorActor,
    connectorId: string,
  ): Promise<number> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ConnectorCredentialError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }

    const client = await this.pool.connect();
    let inTx = false;
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      inTx = true;

      const { verifiedActor, ownerScope } = await resolveActorMembership(client, actor, 'use_in_chat');
      const conn = await queryScopedConnector(client, connectorId, ownerScope, false);
      if (!conn) {
        throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }

      const credentialKind: CredentialKind =
        conn.auth_ownership === 'per_member' ? 'member_grant' : 'shared_secret';
      const action: ConnectorAction =
        credentialKind === 'member_grant' ? 'manage_member_grant' : 'manage_shared_secret';
      assertConnectorPermission(
        verifiedActor,
        connectorRowToOwnership(conn),
        action,
        credentialKind === 'member_grant' ? verifiedActor.userId : undefined,
      );

      const targetUserId = credentialKind === 'member_grant' ? verifiedActor.userId : null;
      const grantRes =
        targetUserId !== null
          ? await client.query<{ identity_version: number }>(
              `SELECT identity_version
               FROM external_connector_credentials
               WHERE connector_id = $1
                 AND credential_kind = 'member_grant'
                 AND user_id = $2`,
              [conn.id, targetUserId],
            )
          : await client.query<{ identity_version: number }>(
              `SELECT identity_version
               FROM external_connector_credentials
               WHERE connector_id = $1
                 AND credential_kind = 'shared_secret'
                 AND user_id IS NULL`,
              [conn.id],
            );

      await client.query('COMMIT');
      inTx = false;
      return grantRes.rows[0]?.identity_version ?? 0;
    } catch (err) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Checks whether an active, config-bound `client_secret` exists for an active `oauth2_pkce`
   * connector without ever decrypting or exposing secret material.
   *
   * Authorization note: `use_in_chat` gating is intentional so server-side boolean-only pre-flight
   * checks (such as `POST /api/connections/external/:connectorId/oauth/start` initiated by an Org
   * Member on a `per_member` connector) can verify secret readiness. Callers MUST NOT expose the
   * resulting `hasClientSecret` boolean to non-admin Org Members.
   */
  async hasActiveClientSecret(actor: ConnectorActor, connectorId: string): Promise<boolean> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ConnectorCredentialError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }
    const found = await this.hasActiveClientSecrets(actor, [connectorId]);
    return found.has(connectorId.toLowerCase());
  }

  /**
   * Batched variant of {@link hasActiveClientSecret}: checks which of the provided connector IDs
   * are active `oauth2_pkce` connectors in the actor's scope with an active, config-bound
   * `client_secret` row, in a single `REPEATABLE READ READ ONLY` transaction without decrypting
   * or exposing secret material.
   *
   * Authorization note: `use_in_chat` gating is intentional for server-side boolean-only
   * pre-flight checks (such as `POST /oauth/start`). Callers MUST NOT expose `hasClientSecret`
   * to non-admin Org Members.
   */
  async hasActiveClientSecrets(
    actor: ConnectorActor,
    connectorIds: readonly string[],
  ): Promise<Set<string>> {
    const uniqueIds = Array.from(
      new Set(
        connectorIds.map((id) => {
          if (typeof id !== 'string' || !UUID_REGEX.test(id)) {
            throw new ConnectorCredentialError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
          }
          return id.toLowerCase();
        }),
      ),
    );
    if (uniqueIds.length === 0) {
      return new Set<string>();
    }

    const client = await this.pool.connect();
    let inTx = false;
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      inTx = true;

      const { ownerScope } = await resolveActorMembership(client, actor, 'use_in_chat');
      const ownerWhere =
        ownerScope.ownerType === 'personal'
          ? `c.owner_type = 'personal' AND c.owner_user_id = $2 AND c.workspace_id IS NULL`
          : `c.owner_type = 'organization' AND c.workspace_id = $2 AND c.owner_user_id IS NULL`;
      const ownerParam =
        ownerScope.ownerType === 'personal' ? ownerScope.ownerUserId : ownerScope.workspaceId;

      const res = await client.query<{ connector_id: string }>(
        `SELECT DISTINCT c.id AS connector_id
         FROM external_connectors c
         INNER JOIN external_connector_credentials cred
           ON cred.connector_id = c.id
          AND cred.credential_kind = 'client_secret'
          AND cred.user_id IS NULL
          AND cred.status = 'active'
          AND cred.encrypted_secret IS NOT NULL
          AND cred.bound_endpoint_origin = c.endpoint_origin
          AND cred.bound_auth_config_hash = c.auth_config_hash
         WHERE c.id = ANY($1::uuid[])
           AND ${ownerWhere}
           AND c.status = 'active'
           AND c.auth_type = 'oauth2_pkce'`,
        [uniqueIds, ownerParam],
      );
      await client.query('COMMIT');
      inTx = false;
      return new Set(res.rows.map((row) => row.connector_id.toLowerCase()));
    } catch (err) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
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

    const preAction: ConnectorAction =
      options?.credentialKind === 'client_secret'
        ? 'manage_client_secret'
        : options?.credentialKind === 'shared_secret'
          ? 'manage_shared_secret'
          : 'use_in_chat';
    const preScope = await resolveActorMembership(this.pool, actor, preAction);

    let resultCount = 0;
    let cleanupScope: {
      connectorId: string;
      userId?: string;
      belowGrantIdentityVersion?: number;
    } | null = null;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const conn = await queryScopedConnector(client, connectorId, preScope.ownerScope, true);
      const { verifiedActor } = await resolveActorMembership(client, actor, preAction, undefined, {
        lockMembership: true,
      });
      if (!conn) {
        throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }

      if (conn.auth_ownership === 'per_member' && options?.credentialKind !== 'client_secret') {
        if (options?.credentialKind === 'shared_secret') {
          throw new ConnectorCredentialError(
            400,
            'CREDENTIAL_KIND_MISMATCH',
            'shared_secret is not valid when auth_ownership is per_member.',
          );
        }
        if (options?.userId !== undefined && options.userId.toLowerCase() !== verifiedActor.userId) {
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
        const reason = options?.reason ?? 'member_disconnected';
        const count = await invalidateGrants(client, conn.id, verifiedActor.userId, {
          nextStatus: 'revoked',
          actorUserId: verifiedActor.userId,
          reason,
        });
        let belowGrantIdentityVersion = 1;
        if (conn.auth_type === 'oauth2_pkce') {
          if (count > 0) {
            const versionRes = await client.query<{ identity_version: number }>(
              `SELECT identity_version
               FROM external_connector_credentials
               WHERE connector_id = $1
                 AND credential_kind = 'member_grant'
                 AND user_id = $2`,
              [conn.id, verifiedActor.userId],
            );
            belowGrantIdentityVersion = versionRes.rows[0]?.identity_version ?? 1;
          } else {
            belowGrantIdentityVersion = await insertRevokedOAuthGrant(
              client,
              conn,
              verifiedActor.userId,
              reason,
            );
          }
        }
        await client.query('COMMIT');
        resultCount = count;
        if (conn.auth_type === 'oauth2_pkce') {
          cleanupScope = {
            connectorId: conn.id,
            userId: verifiedActor.userId,
            belowGrantIdentityVersion,
          };
        }
      } else {
        if (conn.auth_ownership === 'shared' && options?.credentialKind === 'member_grant') {
          throw new ConnectorCredentialError(
            400,
            'CREDENTIAL_KIND_MISMATCH',
            'member_grant is not valid when auth_ownership is shared.',
          );
        }

        const action: ConnectorAction =
          options?.credentialKind === 'client_secret' ? 'manage_client_secret' : 'manage_shared_secret';
        assertConnectorPermission(verifiedActor, connectorRowToOwnership(conn), action);

        const kinds: CredentialKind[] | undefined = options?.credentialKind
          ? [options.credentialKind]
          : conn.auth_type === 'oauth2_pkce'
            ? ['shared_secret']
            : undefined;
        const reason = options?.reason ?? 'admin_revoked';
        const count = await invalidateGrants(client, conn.id, undefined, {
          nextStatus: 'revoked',
          actorUserId: verifiedActor.userId,
          reason,
          credentialKinds: kinds,
        });
        let belowGrantIdentityVersion = 1;
        if (conn.auth_type === 'oauth2_pkce' && options?.credentialKind !== 'client_secret') {
          if (count > 0) {
            const versionRes = await client.query<{ identity_version: number }>(
              `SELECT identity_version
               FROM external_connector_credentials
               WHERE connector_id = $1
                 AND credential_kind = 'shared_secret'
                 AND user_id IS NULL`,
              [conn.id],
            );
            belowGrantIdentityVersion = versionRes.rows[0]?.identity_version ?? 1;
          } else {
            belowGrantIdentityVersion = await insertRevokedOAuthGrant(
              client,
              conn,
              verifiedActor.userId,
              reason,
            );
          }
        }
        await client.query('COMMIT');
        resultCount = count;
        if (conn.auth_type === 'oauth2_pkce') {
          if (options?.credentialKind === 'client_secret') {
            if (resultCount > 0) {
              cleanupScope = { connectorId: conn.id };
            }
          } else {
            cleanupScope = {
              connectorId: conn.id,
              belowGrantIdentityVersion,
            };
          }
        }
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    if (cleanupScope) {
      try {
        // Best-effort post-commit cleanup outside the TX to avoid FK deadlocks with createState().
        // expectedGrantIdentityVersion in upsertOAuthGrantFromCallback provides the atomic fence,
        // and belowGrantIdentityVersion prevents wiping a newer reconnect started right after COMMIT.
        const stateRepo = new PluginOAuthStateRepo(this.pool);
        await stateRepo.deleteStatesForExternalGrant(cleanupScope.connectorId, {
          ...(cleanupScope.userId !== undefined ? { userId: cleanupScope.userId } : {}),
          ...(cleanupScope.belowGrantIdentityVersion !== undefined
            ? { belowGrantIdentityVersion: cleanupScope.belowGrantIdentityVersion }
            : {}),
        });
      } catch {
        // Intentionally ignored: disconnect already committed.
      }
    }
    return resultCount;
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
    options?: {
      refreshIntent?: RefreshIntent;
      shouldAcquireLease?: (current: {
        credentialId: string;
        identityVersion: number;
        decryptedSecret: Record<string, unknown>;
        tokenExpiresAt: Date | null;
      }) => boolean;
    },
  ): Promise<RefreshLeaseSnapshot> {
    if (!UUID_REGEX.test(connectorId) || !UUID_REGEX.test(credentialId)) {
      throw new ConnectorCredentialError(400, 'INVALID_ID', 'Invalid connectorId or credentialId.');
    }
    if (!Number.isSafeInteger(leaseTtlMs) || leaseTtlMs <= 0 || leaseTtlMs > 120_000) {
      throw new ConnectorCredentialError(400, 'INVALID_LEASE_TTL', 'leaseTtlMs must be 1..120000.');
    }
    const refreshIntent: RefreshIntent = options?.refreshIntent ?? 'admin_manage';

    let preVerified: { verifiedActor: ConnectorActor; ownerScope: ScopedOwnerTarget } | null = null;
    if (actor) {
      preVerified = await resolveActorMembership(this.pool, actor, 'use_in_chat');
    }

    let encryptedSecret = '';
    let preDecryptedSecret: Record<string, unknown> | undefined;
    let skippedAsFresh = false;
    let snapshotMeta: Omit<RefreshLeaseSnapshot, 'decryptedSecret'> | undefined;

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      let conn: ConnectorRow | undefined;
      if (preVerified) {
        conn = await queryScopedConnector(client, connectorId, preVerified.ownerScope, true);
      } else {
        const connRes = await client.query<ConnectorRow>(
          `SELECT * FROM external_connectors WHERE id = $1 FOR UPDATE`,
          [connectorId],
        );
        conn = connRes.rows[0];
      }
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

      let actorUserIdForSnapshot: string | undefined;
      let snapshotRefreshIntent: RefreshIntent | undefined;
      if (actor) {
        const isRuntimeOrgSharedSecret =
          cred.credential_kind === 'shared_secret' &&
          conn.owner_type === 'organization' &&
          refreshIntent === 'runtime_use';
        const action: ConnectorAction = isRuntimeOrgSharedSecret
          ? 'use_in_chat'
          : cred.credential_kind === 'member_grant'
            ? 'manage_member_grant'
            : cred.credential_kind === 'client_secret'
              ? 'manage_client_secret'
              : 'manage_shared_secret';
        const verified = await resolveActorMembership(
          client,
          actor,
          action,
          cred.user_id ?? undefined,
          { lockMembership: true },
        );
        const verifiedActor = verified.verifiedActor;
        assertConnectorPermission(
          verifiedActor,
          connectorRowToOwnership(conn),
          action,
          cred.user_id ?? undefined,
        );
        if (cred.credential_kind === 'member_grant' && cred.user_id !== verifiedActor.userId) {
          throw createBindingMismatchError('member_grant_owner_mismatch');
        }
        actorUserIdForSnapshot = verifiedActor.userId;
        if (isRuntimeOrgSharedSecret || options?.refreshIntent !== undefined) {
          snapshotRefreshIntent = refreshIntent;
        }
      } else if (conn.owner_type === 'personal') {
        const userRes = await client.query<{ status: string }>(
          `SELECT status FROM users WHERE id = $1 FOR SHARE`,
          [conn.owner_user_id],
        );
        if (userRes.rows[0]?.status !== 'active') {
          throw createBindingMismatchError('owner_account_inactive');
        }
      } else if (cred.credential_kind === 'member_grant') {
        if (!conn.workspace_id || !cred.user_id) {
          throw createBindingMismatchError('member_grant_owner_mismatch');
        }
        const memberRes = await client.query<{ status: string }>(
          `SELECT status FROM workspace_members
           WHERE workspace_id = $1 AND user_id = $2
           FOR SHARE`,
          [conn.workspace_id, cred.user_id],
        );
        const userRes = await client.query<{ status: string }>(
          `SELECT status FROM users WHERE id = $1 FOR SHARE`,
          [cred.user_id],
        );
        if (memberRes.rows[0]?.status !== 'active' || userRes.rows[0]?.status !== 'active') {
          throw createBindingMismatchError('member_inactive');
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

      if (options?.shouldAcquireLease) {
        preDecryptedSecret = decryptCredentials<Record<string, unknown>>(
          cred.encrypted_secret,
          this.encryptionKey,
        );
        const shouldAcquire = options.shouldAcquireLease({
          credentialId: cred.id,
          identityVersion: cred.identity_version,
          decryptedSecret: preDecryptedSecret,
          tokenExpiresAt: cred.token_expires_at,
        });
        if (!shouldAcquire) {
          await client.query('COMMIT');
          skippedAsFresh = true;
        }
      }

      if (!skippedAsFresh) {
        const attemptId = randomUUID();
        const queryStartedAt = Date.now();
        const updRes = await client.query<{
          refresh_attempt_id: string;
          refresh_lease_expires_at: Date;
          db_now: Date;
        }>(
          `UPDATE external_connector_credentials
           SET refresh_state = 'refreshing',
               refresh_attempt_id = $2,
               refresh_lease_expires_at = clock_timestamp() + ($3::integer * interval '1 millisecond'),
               updated_at = now()
           WHERE id = $1
           RETURNING refresh_attempt_id, refresh_lease_expires_at, clock_timestamp() AS db_now`,
          [cred.id, attemptId, leaseTtlMs],
        );
        const updRow = updRes.rows[0]!;
        const dbClockSkewMs =
          updRow.db_now instanceof Date && Number.isFinite(updRow.db_now.getTime())
            ? updRow.db_now.getTime() - queryStartedAt
            : undefined;

        await client.query('COMMIT');
        encryptedSecret = cred.encrypted_secret;
        snapshotMeta = {
          credentialId: cred.id,
          connectorId: conn.id,
          refreshAttemptId: updRow.refresh_attempt_id,
          identityVersion: cred.identity_version,
          boundAuthConfigHash: cred.bound_auth_config_hash,
          authConfigVersion: conn.auth_config_version,
          boundEndpointOrigin: cred.bound_endpoint_origin,
          leaseExpiresAt: updRow.refresh_lease_expires_at,
          ...(dbClockSkewMs !== undefined ? { dbClockSkewMs } : {}),
          tokenExpiresAt: cred.token_expires_at,
          ...(actorUserIdForSnapshot ? { actorUserId: actorUserIdForSnapshot } : {}),
          ...(snapshotRefreshIntent ? { refreshIntent: snapshotRefreshIntent } : {}),
        };
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    if (skippedAsFresh) {
      throw new ConnectorCredentialError(
        409,
        'REFRESH_NOT_NEEDED',
        'Credential was already refreshed by a concurrent worker.',
      );
    }

    const decryptedSecret =
      preDecryptedSecret ??
      decryptCredentials<Record<string, unknown>>(encryptedSecret, this.encryptionKey);
    return {
      ...snapshotMeta!,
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
        actorUserId: snapshot.actorUserId,
        refreshIntent: snapshot.refreshIntent,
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

  private async finalizeExternalRefreshLease(
    client: PoolClient,
    conn: ConnectorRow,
    cred: CredentialRow,
    params: {
      rotatingRefreshTokens: boolean;
      actorUserId?: string;
      reason: string;
      includeTargetUserId?: boolean;
    },
  ): Promise<'invalidated' | 'released' | 'noop'> {
    if (params.rotatingRefreshTokens) {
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
      const actorId =
        params.actorUserId?.toLowerCase() ?? cred.user_id ?? conn.owner_user_id ?? conn.created_by;
      await client.query(
        `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
         VALUES ($1, $2, 'credentials_invalidated_on_config_change', $3::jsonb)`,
        [
          conn.id,
          actorId,
          JSON.stringify(
            buildConnectorAuditDetails(conn, {
              reason: params.reason,
              nextStatus: 'reconnect_required',
              credentialKind: cred.credential_kind,
              identityVersion: cred.identity_version + 1,
              ...(params.includeTargetUserId && cred.user_id ? { targetUserId: cred.user_id } : {}),
            }),
          ),
        ],
      );
      return 'invalidated';
    }

    if (cred.status !== 'active') {
      return 'noop';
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
    return 'released';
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
      const normalizedAttemptId = params.refreshAttemptId.toLowerCase();
      if (
        !cred ||
        cred.refresh_state !== 'refreshing' ||
        cred.refresh_attempt_id !== normalizedAttemptId ||
        cred.identity_version !== params.identityVersion
      ) {
        await client.query('COMMIT');
        return { action: 'noop' };
      }

      const action = await this.finalizeExternalRefreshLease(client, conn, cred, {
        rotatingRefreshTokens: params.rotatingRefreshTokens !== false,
        actorUserId: params.actorUserId,
        reason: params.reason ?? 'refresh_lease_expired_rotating_token',
      });
      await client.query('COMMIT');
      return { action };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Atomically cleans up an expired DB refresh lease (`refresh_lease_expires_at <= clock_timestamp()`).
   * Invalidates rotating grants to `reconnect_required` or releases non-rotating leases to `idle`.
   */
  async cleanupExpiredRefreshLease(params: {
    connectorId: string;
    credentialId: string;
    rotatingRefreshTokens?: boolean;
    actorUserId?: string;
    reason?: string;
  }): Promise<{ action: 'invalidated' | 'released' | 'active_lease' | 'noop' }> {
    if (!UUID_REGEX.test(params.connectorId) || !UUID_REGEX.test(params.credentialId)) {
      throw new ConnectorCredentialError(400, 'INVALID_ID', 'Invalid connectorId or credentialId.');
    }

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

      const credRes = await client.query<CredentialRow & { lease_is_unexpired: boolean }>(
        `SELECT *,
                (refresh_lease_expires_at IS NOT NULL AND refresh_lease_expires_at > clock_timestamp()) AS lease_is_unexpired
         FROM external_connector_credentials
         WHERE id = $1 AND connector_id = $2
         FOR UPDATE`,
        [params.credentialId, params.connectorId],
      );
      const cred = credRes.rows[0];
      if (!cred || cred.refresh_state !== 'refreshing') {
        await client.query('COMMIT');
        return { action: 'noop' };
      }
      if (cred.lease_is_unexpired) {
        await client.query('COMMIT');
        return { action: 'active_lease' };
      }

      const action = await this.finalizeExternalRefreshLease(client, conn, cred, {
        rotatingRefreshTokens:
          params.rotatingRefreshTokens ?? (conn.auth_config?.rotatingRefreshTokens !== false),
        actorUserId: params.actorUserId,
        reason: params.reason ?? 'refresh_lease_expired_rotating_token',
        includeTargetUserId: true,
      });
      await client.query('COMMIT');
      return { action };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * CAS-protected invalidation on terminal OAuth refresh rejection (`invalid_grant`, `invalid_client`, etc.).
   * Ensures a late failure never clobbers a newly reconnected grant whose `identity_version` or `refresh_attempt_id` changed.
   */
  async invalidateRefreshAttemptOnAuthError(
    snapshot: RefreshLeaseSnapshot,
    reason?: string,
  ): Promise<{ action: 'invalidated' | 'noop' }> {
    const res = await this.releaseOrInvalidateExpiredRefresh({
      connectorId: snapshot.connectorId,
      credentialId: snapshot.credentialId,
      refreshAttemptId: snapshot.refreshAttemptId,
      identityVersion: snapshot.identityVersion,
      rotatingRefreshTokens: true,
      actorUserId: snapshot.actorUserId,
      reason: reason ?? 'oauth_refresh_rejected',
    });
    return { action: res.action === 'invalidated' ? 'invalidated' : 'noop' };
  }

  /**
   * Lists non-secret credential metadata visible to the actor for UI/details (`GET /:id`).
   * Never queries or decrypts `encrypted_secret`, and scopes `member_grant` to the caller.
   */
  async listCredentialsMetadata(
    actor: ConnectorActor,
    connectorId: string,
  ): Promise<CredentialMetadataDto[]> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ConnectorCredentialError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }

    const client = await this.pool.connect();
    let inTx = false;
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      inTx = true;

      const { verifiedActor, ownerScope } = await resolveActorMembership(client, actor, 'use_in_chat');
      const conn = await queryScopedConnector(client, connectorId, ownerScope, false);
      if (!conn) {
        throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }
      assertConnectorPermission(verifiedActor, connectorRowToOwnership(conn), 'use_in_chat');

      const hideClientSecret =
        conn.owner_type === 'organization' && verifiedActor.orgRole !== 'admin';
      const credsRes = await client.query<Omit<CredentialRow, 'encrypted_secret'>>(
        `SELECT id, connector_id, credential_kind, user_id, status, identity_version,
                bound_endpoint_origin, bound_auth_config_hash, token_expires_at,
                refresh_state, refresh_attempt_id, refresh_lease_expires_at,
                created_at, updated_at
         FROM external_connector_credentials
         WHERE connector_id = $1
           AND (user_id IS NULL OR user_id = $2)
           ${hideClientSecret ? `AND credential_kind <> 'client_secret'` : ''}
         ORDER BY credential_kind ASC, created_at ASC`,
        [conn.id, verifiedActor.userId],
      );

      await client.query('COMMIT');
      inTx = false;

      return credsRes.rows.map((row) =>
        toMetadataDto({ ...row, encrypted_secret: null }, conn.auth_config_version),
      );
    } catch (err) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Internal-only secret retrieval path for runtime HTTP dispatch.
   * Never exposed on public connector DTOs; executes under REPEATABLE READ READ ONLY,
   * verifies live actor membership, active connector/credential state, endpoint/hash binding,
   * and optional pinned CredentialBinding, decrypting only after commit.
   */
  async getActiveSecretForDispatch(
    actor: ConnectorActor,
    connectorId: string,
    expectedBinding?: CredentialBinding,
    options?: { credentialKindOverride?: 'client_secret' },
  ): Promise<ActiveDispatchSecret> {
    if (!actor || !actor.userId || !UUID_REGEX.test(actor.userId) || actor.workspaceMode === 'legacy') {
      throw createBindingMismatchError('invalid_actor_or_legacy_workspace');
    }
    if (!UUID_REGEX.test(connectorId)) {
      throw createBindingMismatchError('invalid_connector_id');
    }

    const client = await this.pool.connect();
    let inTx = false;
    let conn: ConnectorRow | undefined;
    let cred: CredentialRow | undefined;
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      inTx = true;

      let verifiedActor: ConnectorActor;
      let ownerScope: ScopedOwnerTarget;
      try {
        ({ verifiedActor, ownerScope } = await resolveActorMembership(client, actor, 'use_in_chat'));
      } catch {
        throw createBindingMismatchError('actor_permission_denied');
      }

      conn = await queryScopedConnector(client, connectorId, ownerScope, false);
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
            expectedBinding.connectorId.toLowerCase() !== conn.id ||
            expectedBinding.credentialId !== 'none' ||
            expectedBinding.identityVersion !== 0 ||
            expectedBinding.endpointOrigin !== conn.endpoint_origin ||
            expectedBinding.authConfigHash !== conn.auth_config_hash ||
            expectedBinding.authConfigVersion !== conn.auth_config_version
          ) {
            throw createBindingMismatchError('none_auth_binding_mismatch');
          }
        }
        await client.query('COMMIT');
        inTx = false;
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
          expectedBinding.connectorId.toLowerCase() !== conn.id ||
          expectedBinding.credentialId.toLowerCase() !== cred.id ||
          expectedBinding.identityVersion !== cred.identity_version ||
          expectedBinding.endpointOrigin !== conn.endpoint_origin ||
          expectedBinding.authConfigHash !== conn.auth_config_hash ||
          expectedBinding.authConfigVersion !== conn.auth_config_version
        ) {
          throw createBindingMismatchError('pinned_binding_mismatch');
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
