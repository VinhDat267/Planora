import type pg from 'pg';
import { isIssuerVerificationMode, type IssuerVerificationMode } from '@wap/tool-schemas';
import { PluginOAuthError } from '../../services/plugins/oauth-engine.js';

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const PLUGIN_ID_REGEX = /^[a-z][a-z0-9_-]{0,63}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RFC7636_CODE_VERIFIER_REGEX = /^[A-Za-z0-9\-._~]{43,128}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

export interface PluginOAuthStateRow {
  state_hash: string;
  plugin_id: string;
  connector_id: string | null;
  workspace_mode: 'personal' | 'organization';
  workspace_id: string | null;
  user_id: string;
  session_id: string;
  code_verifier: string;
  browser_binding_hash: string;
  issuer_verification_mode: IssuerVerificationMode;
  expected_issuer: string;
  redirect_uri: string;
  auth_config_hash: string;
  auth_config_version: number;
  expected_grant_identity_version: number | null;
  return_to: string | null;
  expires_at: Date;
  created_at: Date;
}

export interface CreatePluginOAuthStateInput {
  stateHash: string;
  pluginId: string;
  connectorId: string | null;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  userId: string;
  sessionId: string;
  codeVerifier: string;
  browserBindingHash: string;
  issuerVerificationMode: IssuerVerificationMode;
  expectedIssuer: string;
  redirectUri: string;
  authConfigHash: string;
  authConfigVersion: number;
  expectedGrantIdentityVersion?: number | null;
  returnTo: string | null;
  expiresAt: Date;
}

export interface ConsumePluginOAuthStateInput {
  stateHash: string;
  userId: string;
  sessionId: string;
  browserBindingHash: string;
}

export interface DeleteExternalGrantStatesOptions {
  userId?: string;
  belowGrantIdentityVersion?: number;
}

function assertValidation(condition: boolean, message: string, code = 'INVALID_OAUTH_STATE_INPUT'): void {
  if (!condition) {
    throw new PluginOAuthError(400, code, message, { requestSent: false });
  }
}

function validateCreateInput(input: CreatePluginOAuthStateInput, nowMs: number): {
  connectorId: string | null;
  workspaceId: string | null;
  userId: string;
  sessionId: string;
  expectedGrantIdentityVersion: number | null;
  nowDate: Date;
} {
  assertValidation(Number.isFinite(nowMs), 'nowMs must be a finite number.');
  assertValidation(
    typeof input.stateHash === 'string' && SHA256_HEX_REGEX.test(input.stateHash),
    'stateHash must be a 64-char lowercase hex SHA-256 digest.',
  );
  assertValidation(
    typeof input.pluginId === 'string' && PLUGIN_ID_REGEX.test(input.pluginId),
    'pluginId must match ^[a-z][a-z0-9_-]{0,63}$.',
  );

  const isExternal = input.pluginId === 'external';
  if (isExternal) {
    assertValidation(
      typeof input.connectorId === 'string' && UUID_REGEX.test(input.connectorId),
      'External plugin OAuth state requires a valid connectorId UUID.',
    );
  } else {
    assertValidation(
      input.connectorId === null,
      'Native plugin OAuth state must have connectorId === null.',
    );
  }

  assertValidation(
    input.workspaceMode === 'personal' || input.workspaceMode === 'organization',
    'workspaceMode must be personal or organization.',
  );
  if (input.workspaceMode === 'personal') {
    assertValidation(
      input.workspaceId === null,
      'Personal workspace OAuth state must have workspaceId === null.',
    );
  } else {
    assertValidation(
      typeof input.workspaceId === 'string' && UUID_REGEX.test(input.workspaceId),
      'Organization workspace OAuth state requires a valid workspaceId UUID.',
    );
  }

  assertValidation(
    typeof input.userId === 'string' && UUID_REGEX.test(input.userId),
    'userId must be a valid UUID.',
  );
  assertValidation(
    typeof input.sessionId === 'string' && UUID_REGEX.test(input.sessionId),
    'sessionId must be a valid UUID.',
  );
  assertValidation(
    typeof input.codeVerifier === 'string' && RFC7636_CODE_VERIFIER_REGEX.test(input.codeVerifier),
    'codeVerifier must be 43..128 RFC 7636 unreserved characters.',
  );
  assertValidation(
    typeof input.browserBindingHash === 'string' && SHA256_HEX_REGEX.test(input.browserBindingHash),
    'browserBindingHash must be a 64-char lowercase hex SHA-256 digest.',
  );
  assertValidation(
    isIssuerVerificationMode(input.issuerVerificationMode),
    'issuerVerificationMode must be rfc9207_iss or dedicated_redirect_uri.',
  );
  assertValidation(
    typeof input.expectedIssuer === 'string' &&
      input.expectedIssuer.trim().length > 0 &&
      !CONTROL_CHAR_RE.test(input.expectedIssuer),
    'expectedIssuer must be a non-empty string without control characters.',
  );
  assertValidation(
    typeof input.redirectUri === 'string' &&
      input.redirectUri.trim().length > 0 &&
      !CONTROL_CHAR_RE.test(input.redirectUri),
    'redirectUri must be a non-empty string without control characters.',
  );
  assertValidation(
    typeof input.authConfigHash === 'string' && SHA256_HEX_REGEX.test(input.authConfigHash),
    'authConfigHash must be a 64-char lowercase hex SHA-256 digest.',
  );
  assertValidation(
    Number.isSafeInteger(input.authConfigVersion) && input.authConfigVersion >= 1,
    'authConfigVersion must be a positive safe integer.',
  );
  assertValidation(
    input.expectedGrantIdentityVersion === undefined ||
      input.expectedGrantIdentityVersion === null ||
      (Number.isSafeInteger(input.expectedGrantIdentityVersion) &&
        input.expectedGrantIdentityVersion >= 0),
    'expectedGrantIdentityVersion must be null or a non-negative safe integer.',
  );
  assertValidation(
    input.returnTo === null ||
      (typeof input.returnTo === 'string' &&
        input.returnTo.length > 0 &&
        !CONTROL_CHAR_RE.test(input.returnTo)),
    'returnTo must be null or a non-empty string without control characters.',
  );
  assertValidation(
    input.expiresAt instanceof Date && Number.isFinite(input.expiresAt.getTime()),
    'expiresAt must be a valid Date.',
  );

  return {
    connectorId: input.connectorId ? input.connectorId.toLowerCase() : null,
    workspaceId: input.workspaceId ? input.workspaceId.toLowerCase() : null,
    userId: input.userId.toLowerCase(),
    sessionId: input.sessionId.toLowerCase(),
    expectedGrantIdentityVersion: input.expectedGrantIdentityVersion ?? null,
    nowDate: new Date(nowMs),
  };
}

async function hasActiveUserSession(
  client: pg.PoolClient,
  sessionId: string,
  userId: string,
  nowDate: Date,
): Promise<boolean> {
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
    [sessionId, userId, nowDate],
  );
  return (sessionRes.rowCount ?? 0) > 0;
}

/**
 * PostgreSQL repository for `plugin_oauth_states` enforcing live `auth_sessions`
 * binding, active `users.status`, bounded open states per user+plugin+connector, and atomic single-use consumption.
 */
export class PluginOAuthStateRepo {
  constructor(private readonly pool: pg.Pool) {}

  async createState(
    input: CreatePluginOAuthStateInput,
    nowMs: number = Date.now(),
  ): Promise<PluginOAuthStateRow> {
    const validated = validateCreateInput(input, nowMs);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const sessionActive = await hasActiveUserSession(
        client,
        validated.sessionId,
        validated.userId,
        validated.nowDate,
      );
      if (!sessionActive) {
        throw new PluginOAuthError(
          401,
          'INVALID_SESSION',
          'Authentication session is missing, revoked, or expired.',
          { requestSent: false },
        );
      }

      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('plugin_oauth_states:' || $1), hashtext($2))`,
        [validated.userId, `${input.pluginId}:${validated.connectorId ?? ''}`],
      );

      await client.query(
        `WITH victim AS (
           SELECT state_hash
           FROM plugin_oauth_states
           WHERE expires_at <= $1
           ORDER BY state_hash ASC
           FOR UPDATE SKIP LOCKED
         )
         DELETE FROM plugin_oauth_states p
         USING victim v
         WHERE p.state_hash = v.state_hash`,
        [validated.nowDate],
      );

      await client.query(
        `WITH victim AS (
           SELECT state_hash
           FROM (
             SELECT state_hash
             FROM plugin_oauth_states
             WHERE user_id = $1
               AND plugin_id = $2
               AND COALESCE(connector_id::text, '') = $3
             ORDER BY created_at DESC, state_hash DESC
             OFFSET 4
           ) excess
           ORDER BY state_hash ASC
           FOR UPDATE
         )
         DELETE FROM plugin_oauth_states p
         USING victim v
         WHERE p.state_hash = v.state_hash`,
        [validated.userId, input.pluginId, validated.connectorId ?? ''],
      );

      const inserted = await client.query<PluginOAuthStateRow>(
        `INSERT INTO plugin_oauth_states (
           state_hash,
           plugin_id,
           connector_id,
           workspace_mode,
           workspace_id,
           user_id,
           session_id,
           code_verifier,
           browser_binding_hash,
           issuer_verification_mode,
           expected_issuer,
           redirect_uri,
           auth_config_hash,
           auth_config_version,
           expected_grant_identity_version,
           return_to,
           expires_at,
           created_at
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
           GREATEST(
             clock_timestamp(),
             COALESCE(
               (SELECT MAX(created_at) + interval '1 microsecond'
                FROM plugin_oauth_states
                WHERE user_id = $6
                  AND plugin_id = $2
                  AND connector_id IS NOT DISTINCT FROM $3),
               clock_timestamp()
             )
           )
         )
         RETURNING *`,
        [
          input.stateHash,
          input.pluginId,
          validated.connectorId,
          input.workspaceMode,
          validated.workspaceId,
          validated.userId,
          validated.sessionId,
          input.codeVerifier,
          input.browserBindingHash,
          input.issuerVerificationMode,
          input.expectedIssuer,
          input.redirectUri,
          input.authConfigHash,
          input.authConfigVersion,
          validated.expectedGrantIdentityVersion,
          input.returnTo,
          input.expiresAt,
        ],
      );

      await client.query('COMMIT');
      return inserted.rows[0]!;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async consumeState(
    input: ConsumePluginOAuthStateInput,
    nowMs: number = Date.now(),
  ): Promise<{ state: PluginOAuthStateRow; hasOtherPendingStates: boolean } | null> {
    if (
      !Number.isFinite(nowMs) ||
      typeof input.stateHash !== 'string' ||
      !SHA256_HEX_REGEX.test(input.stateHash) ||
      typeof input.browserBindingHash !== 'string' ||
      !SHA256_HEX_REGEX.test(input.browserBindingHash) ||
      typeof input.userId !== 'string' ||
      !UUID_REGEX.test(input.userId) ||
      typeof input.sessionId !== 'string' ||
      !UUID_REGEX.test(input.sessionId)
    ) {
      return null;
    }

    const userId = input.userId.toLowerCase();
    const sessionId = input.sessionId.toLowerCase();
    const nowDate = new Date(nowMs);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const sessionActive = await hasActiveUserSession(client, sessionId, userId, nowDate);
      if (!sessionActive) {
        await client.query('COMMIT');
        return null;
      }

      const deleted = await client.query<PluginOAuthStateRow>(
        `DELETE FROM plugin_oauth_states
         WHERE state_hash = $1
           AND user_id = $2
           AND session_id = $3
           AND browser_binding_hash = $4
           AND expires_at > $5
         RETURNING *`,
        [input.stateHash, userId, sessionId, input.browserBindingHash, nowDate],
      );

      if (deleted.rowCount === 0) {
        await client.query('COMMIT');
        return null;
      }

      const otherRes = await client.query(
        `SELECT 1
         FROM plugin_oauth_states
         WHERE user_id = $1
           AND session_id = $2
           AND browser_binding_hash = $3
           AND expires_at > $4
         LIMIT 1`,
        [userId, sessionId, input.browserBindingHash, nowDate],
      );

      await client.query('COMMIT');
      return {
        state: deleted.rows[0]!,
        hasOtherPendingStates: (otherRes.rowCount ?? 0) > 0,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async deleteStatesForExternalGrant(
    connectorId: string,
    optionsOrUserId?: string | DeleteExternalGrantStatesOptions,
  ): Promise<number> {
    assertValidation(
      typeof connectorId === 'string' && UUID_REGEX.test(connectorId),
      'connectorId must be a valid UUID.',
    );
    const options: DeleteExternalGrantStatesOptions =
      typeof optionsOrUserId === 'string' ? { userId: optionsOrUserId } : (optionsOrUserId ?? {});
    const params: Array<string | number> = [connectorId.toLowerCase()];
    const clauses: string[] = [`plugin_id = 'external'`, `connector_id = $1`];

    if (options.userId !== undefined) {
      assertValidation(
        typeof options.userId === 'string' && UUID_REGEX.test(options.userId),
        'userId must be a valid UUID.',
      );
      params.push(options.userId.toLowerCase());
      clauses.push(`user_id = $${params.length}`);
    }
    if (options.belowGrantIdentityVersion !== undefined) {
      assertValidation(
        Number.isSafeInteger(options.belowGrantIdentityVersion) &&
          options.belowGrantIdentityVersion >= 1,
        'belowGrantIdentityVersion must be a positive safe integer.',
      );
      params.push(options.belowGrantIdentityVersion);
      clauses.push(
        `(expected_grant_identity_version IS NULL OR expected_grant_identity_version < $${params.length})`,
      );
    }

    const res = await this.pool.query(
      `DELETE FROM plugin_oauth_states
       WHERE ${clauses.join('\n         AND ')}`,
      params,
    );
    return res.rowCount ?? 0;
  }

  async deleteStatesForNativeGrant(
    pluginId: string,
    userId: string,
    belowGrantIdentityVersion?: number,
  ): Promise<number> {
    assertValidation(
      typeof pluginId === 'string' && PLUGIN_ID_REGEX.test(pluginId) && pluginId !== 'external',
      'pluginId must be a valid native plugin identifier.',
    );
    assertValidation(
      typeof userId === 'string' && UUID_REGEX.test(userId),
      'userId must be a valid UUID.',
    );
    const params: Array<string | number> = [pluginId, userId.toLowerCase()];
    const clauses: string[] = [`plugin_id = $1`, `connector_id IS NULL`, `user_id = $2`];
    if (belowGrantIdentityVersion !== undefined) {
      assertValidation(
        Number.isSafeInteger(belowGrantIdentityVersion) && belowGrantIdentityVersion >= 1,
        'belowGrantIdentityVersion must be a positive safe integer.',
      );
      params.push(belowGrantIdentityVersion);
      clauses.push(
        `(expected_grant_identity_version IS NULL OR expected_grant_identity_version < $${params.length})`,
      );
    }
    const res = await this.pool.query(
      `DELETE FROM plugin_oauth_states
       WHERE ${clauses.join('\n         AND ')}`,
      params,
    );
    return res.rowCount ?? 0;
  }

  async pruneExpired(nowMs: number = Date.now()): Promise<number> {
    if (!Number.isFinite(nowMs)) {
      throw new PluginOAuthError(400, 'INVALID_TIMESTAMP', 'nowMs must be a finite number.', {
        requestSent: false,
      });
    }
    const res = await this.pool.query(
      'DELETE FROM plugin_oauth_states WHERE expires_at <= $1',
      [new Date(nowMs)],
    );
    return res.rowCount ?? 0;
  }
}
