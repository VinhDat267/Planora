import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const REPO_NODE_MODULES = fileURLToPath(new URL('../../../../node_modules', import.meta.url));
const MIGRATE_DIR = fileURLToPath(new URL('../../../../db/v3', import.meta.url));
const MIGRATE_SCRIPT = fileURLToPath(new URL('../../../../db/v3/migrate.mjs', import.meta.url));
const MIGRATION_0042_PATH = join(MIGRATE_DIR, '0042_plugin_external_connectors.sql');
const LEDGER_MODULE_URL = new URL('../../../../db/v3/migration-ledger.mjs', import.meta.url).href;

type LedgerModule = typeof import('../../../../db/v3/migration-ledger.mjs');

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const HASH_D = 'd'.repeat(64);

function runMigrateSync(databaseUrl: string, scriptPath = MIGRATE_SCRIPT) {
  return spawnSync(process.execPath, [scriptPath], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: 'utf8',
  });
}

async function withEphemeralDb<T>(
  prefix: string,
  fn: (ctx: { dbUrl: string; db: pg.Pool }) => Promise<T>,
): Promise<T> {
  const rawUrl = process.env.DATABASE_URL!;
  const dbName = `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  const adminUrl = new URL(rawUrl);
  adminUrl.pathname = '/postgres';
  const targetUrl = new URL(rawUrl);
  targetUrl.pathname = `/${dbName}`;

  const admin = new pg.Pool({ connectionString: adminUrl.href, max: 1 });
  admin.on('error', () => {});
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const db = new pg.Pool({ connectionString: targetUrl.href, max: 4 });
    // DROP DATABASE ... WITH (FORCE) may terminate a closing client (57P01).
    db.on('error', () => {});
    try {
      return await fn({ dbUrl: targetUrl.href, db });
    } finally {
      await db.end();
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}

async function expectPgError(
  promise: Promise<unknown>,
  expectedCode: string,
  expectedConstraint?: string,
  rejectedCodes?: string[],
): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const pgError = error as { code?: string; constraint?: string; message: string };
    const code = pgError?.code;
    if (code && rejectedCodes) rejectedCodes.push(code);
    expect(code, `Expected PG error ${expectedCode}, got ${pgError.message}`).toBe(expectedCode);
    if (expectedConstraint !== undefined) {
      expect(
        pgError?.constraint,
        `Expected PG constraint ${expectedConstraint}, got ${pgError?.constraint ?? '<none>'} (${pgError.message})`,
      ).toBe(expectedConstraint);
    }
    return code!;
  }
  throw new Error(`Expected query to fail with PostgreSQL error ${expectedCode}, but it succeeded`);
}

async function createUser(db: pg.Pool, label: string): Promise<string> {
  const res = await db.query<{ id: string }>(
    `INSERT INTO users (email, name, password, role, status, email_verified)
     VALUES ($1, $2, 'pbkdf2_sha256$1$00$00', 'admin', 'active', true)
     RETURNING id`,
    [`${label}-${randomUUID()}@example.test`, label],
  );
  return res.rows[0]!.id;
}

async function createWorkspace(db: pg.Pool, createdBy: string, name: string): Promise<string> {
  const res = await db.query<{ id: string }>(
    `INSERT INTO workspaces (name, invite_code, require_approval, created_by)
     VALUES ($1, $2, true, $3)
     RETURNING id`,
    [name, `ATI-${randomUUID().slice(0, 8)}`, createdBy],
  );
  return res.rows[0]!.id;
}

async function createSession(db: pg.Pool, userId: string): Promise<string> {
  const tokenHash = `${randomUUID()}${randomUUID()}`.replaceAll('-', '');
  const res = await db.query<{ id: string }>(
    `INSERT INTO auth_sessions (user_id, refresh_token_hash, expires_at)
     VALUES ($1, $2, now() + interval '1 day')
     RETURNING id`,
    [userId, tokenHash],
  );
  return res.rows[0]!.id;
}

async function createConversation(db: pg.Pool, userId: string): Promise<string> {
  const res = await db.query<{ id: string }>(
    `INSERT INTO conversations (user_id) VALUES ($1) RETURNING id`,
    [userId],
  );
  return res.rows[0]!.id;
}

async function applySqlRange(db: pg.Pool, maxPrefix: number): Promise<string[]> {
  const files = (await readdir(MIGRATE_DIR))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && Number(name.slice(0, 4)) <= maxPrefix)
    .sort();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    for (const file of files) {
      const raw = await readFile(join(MIGRATE_DIR, file), 'utf8');
      const sql = raw.replace(/^\s*(?:BEGIN|COMMIT)\s*;\s*$/gim, '');
      await client.query(sql);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return files;
}

describe.skipIf(!process.env.DATABASE_URL)('R2-01 / §7 Plugin & External Connector Schema (0042, PG16)', () => {
  let sharedAdmin: pg.Pool;
  let sharedDbName: string;
  let sharedDb: pg.Pool;
  let sharedDbUrl: string;

  beforeAll(async () => {
    const rawUrl = process.env.DATABASE_URL!;
    sharedDbName = `plug_schema_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const adminUrl = new URL(rawUrl);
    adminUrl.pathname = '/postgres';
    const targetUrl = new URL(rawUrl);
    targetUrl.pathname = `/${sharedDbName}`;
    sharedDbUrl = targetUrl.href;

    sharedAdmin = new pg.Pool({ connectionString: adminUrl.href, max: 1 });
    sharedAdmin.on('error', () => {});
    await sharedAdmin.query(`CREATE DATABASE "${sharedDbName}"`);

    const migrated = runMigrateSync(sharedDbUrl);
    if (migrated.status !== 0) {
      throw new Error(`migrate.mjs failed in beforeAll: ${migrated.stderr}`);
    }

    sharedDb = new pg.Pool({ connectionString: sharedDbUrl, max: 4 });
    sharedDb.on('error', () => {});
  }, 60_000);

  afterAll(async () => {
    await sharedDb?.end().catch(() => {});
    if (sharedAdmin) {
      await sharedAdmin.query(`DROP DATABASE IF EXISTS "${sharedDbName}" WITH (FORCE)`).catch(() => {});
      await sharedAdmin.end().catch(() => {});
    }
  });

  it('H-03: enforces schedules_kind_check and schedules_kind_digest_check for plan, digest, and legacy kinds', async () => {
    const userId = await createUser(sharedDb, 'sched-user');
    const rejectedCodes: string[] = [];

    const insertSchedule = async (params: {
      kind: string;
      digestConfig: unknown;
      digestConfigHash: string | null;
      digestApprovedAt: Date | null;
    }) => {
      const convId = await createConversation(sharedDb, userId);
      return sharedDb.query(
        `INSERT INTO schedules (
           user_id, conv_id, name, request, recurrence, services, status, kind,
           digest_config, digest_config_hash, digest_approved_at
         )
         VALUES ($1, $2, 'Test Schedule', 'Run digest', '{"type":"daily","time":"08:00"}'::jsonb,
                 '{slack}', 'paused', $3, $4::jsonb, $5, $6)`,
        [
          userId,
          convId,
          params.kind,
          params.digestConfig === null ? null : JSON.stringify(params.digestConfig),
          params.digestConfigHash,
          params.digestApprovedAt,
        ],
      );
    };

    // Valid kinds: plan, digest, slack_digest, and an existing legacy digest kind (myjira_digest)
    await insertSchedule({ kind: 'plan', digestConfig: null, digestConfigHash: null, digestApprovedAt: null });
    await insertSchedule({
      kind: 'digest',
      digestConfig: { version: 1, sources: [] },
      digestConfigHash: HASH_A,
      digestApprovedAt: new Date(),
    });
    await insertSchedule({
      kind: 'slack_digest',
      digestConfig: { channelId: 'C123' },
      digestConfigHash: HASH_B,
      digestApprovedAt: new Date(),
    });
    await insertSchedule({
      kind: 'myjira_digest',
      digestConfig: { projectKey: 'OPS' },
      digestConfigHash: HASH_C,
      digestApprovedAt: new Date(),
    });

    const validKinds = (
      await sharedDb.query<{ kind: string }>(
        `SELECT kind FROM schedules
         WHERE user_id = $1 AND kind IN ('plan', 'digest', 'slack_digest')
         ORDER BY kind`,
        [userId],
      )
    ).rows.map((r) => r.kind);
    expect(validKinds).toEqual(['digest', 'plan', 'slack_digest']);

    // Invalid kind & digest invariants must fail with 23514
    await expectPgError(
      insertSchedule({ kind: 'other', digestConfig: {}, digestConfigHash: HASH_A, digestApprovedAt: new Date() }),
      '23514',
      'schedules_kind_check',
      rejectedCodes,
    );
    await expectPgError(
      insertSchedule({ kind: 'plan', digestConfig: {}, digestConfigHash: null, digestApprovedAt: null }),
      '23514',
      'schedules_kind_digest_check',
      rejectedCodes,
    );
    await expectPgError(
      insertSchedule({ kind: 'plan', digestConfig: null, digestConfigHash: HASH_A, digestApprovedAt: null }),
      '23514',
      'schedules_kind_digest_check',
      rejectedCodes,
    );
    await expectPgError(
      insertSchedule({ kind: 'plan', digestConfig: null, digestConfigHash: null, digestApprovedAt: new Date() }),
      '23514',
      'schedules_kind_digest_check',
      rejectedCodes,
    );
    await expectPgError(
      insertSchedule({ kind: 'digest', digestConfig: null, digestConfigHash: HASH_A, digestApprovedAt: new Date() }),
      '23514',
      'schedules_kind_digest_check',
      rejectedCodes,
    );
    await expectPgError(
      insertSchedule({
        kind: 'digest',
        digestConfig: ['array-not-object'],
        digestConfigHash: HASH_A,
        digestApprovedAt: new Date(),
      }),
      '23514',
      'schedules_kind_digest_check',
      rejectedCodes,
    );
    await expectPgError(
      insertSchedule({ kind: 'digest', digestConfig: {}, digestConfigHash: 'abc', digestApprovedAt: new Date() }),
      '23514',
      'schedules_kind_digest_check',
      rejectedCodes,
    );
    await expectPgError(
      insertSchedule({
        kind: 'digest',
        digestConfig: {},
        digestConfigHash: 'A'.repeat(64),
        digestApprovedAt: new Date(),
      }),
      '23514',
      'schedules_kind_digest_check',
      rejectedCodes,
    );
    await expectPgError(
      insertSchedule({ kind: 'digest', digestConfig: {}, digestConfigHash: HASH_A, digestApprovedAt: null }),
      '23514',
      'schedules_kind_digest_check',
      rejectedCodes,
    );

    expect(rejectedCodes).toContain('23514');
    expect(rejectedCodes).toHaveLength(9);
  });

  it('enforces external_connectors owner_type, auth_ownership, driver_type URL, format CHECKs, and partial slug indexes', async () => {
    const user1 = await createUser(sharedDb, 'conn-u1');
    const user2 = await createUser(sharedDb, 'conn-u2');
    const ws1 = await createWorkspace(sharedDb, user1, 'Org One');
    const ws2 = await createWorkspace(sharedDb, user2, 'Org Two');

    const insertConnector = (params: {
      ownerType?: string;
      workspaceId?: string | null;
      ownerUserId?: string | null;
      slug?: string;
      displayName?: string;
      driverType?: string;
      endpointUrl?: string | null;
      baseUrl?: string | null;
      endpointOrigin?: string;
      authType?: string;
      authOwnership?: string;
      authConfigHash?: string;
    }) =>
      sharedDb.query<{ id: string }>(
        `INSERT INTO external_connectors (
           owner_type, workspace_id, owner_user_id, slug, display_name, driver_type,
           endpoint_url, base_url, endpoint_origin, auth_type, auth_ownership, auth_config_hash, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING id`,
        [
          params.ownerType ?? 'organization',
          params.workspaceId !== undefined ? params.workspaceId : ws1,
          params.ownerUserId !== undefined ? params.ownerUserId : null,
          params.slug ?? 'crm_mcp',
          params.displayName ?? 'CRM Connector',
          params.driverType ?? 'mcp_http',
          params.endpointUrl !== undefined ? params.endpointUrl : 'https://mcp.example.test/mcp',
          params.baseUrl !== undefined ? params.baseUrl : null,
          params.endpointOrigin ?? 'https://mcp.example.test',
          params.authType ?? 'bearer',
          params.authOwnership ?? 'shared',
          params.authConfigHash ?? HASH_A,
          user1,
        ],
      );

    // Valid organization connectors (shared mcp_http & per_member openapi_rest) and personal connector (shared)
    await insertConnector({ slug: 'crm_mcp', authOwnership: 'shared', driverType: 'mcp_http' });
    await insertConnector({
      slug: 'erp_rest',
      authOwnership: 'per_member',
      driverType: 'openapi_rest',
      endpointUrl: null,
      baseUrl: 'https://erp.example.test/v1',
      endpointOrigin: 'https://erp.example.test',
      authType: 'oauth2_pkce',
    });
    await insertConnector({
      ownerType: 'personal',
      workspaceId: null,
      ownerUserId: user1,
      slug: 'crm_mcp',
      driverType: 'openapi_rest',
      endpointUrl: null,
      baseUrl: 'https://personal.example.test/v1',
      endpointOrigin: 'https://personal.example.test',
      authType: 'api_key',
      authOwnership: 'shared',
    });

    // Cross-owner same slug allowed
    await insertConnector({ workspaceId: ws2, slug: 'crm_mcp' });
    await insertConnector({
      ownerType: 'personal',
      workspaceId: null,
      ownerUserId: user2,
      slug: 'crm_mcp',
      driverType: 'mcp_http',
      authOwnership: 'shared',
    });

    // Partial unique indexes reject duplicate slugs within same org workspace or same personal user
    await expectPgError(
      insertConnector({ workspaceId: ws1, slug: 'crm_mcp' }),
      '23505',
      'ux_ext_connectors_org_slug',
    );
    await expectPgError(
      insertConnector({
        ownerType: 'personal',
        workspaceId: null,
        ownerUserId: user1,
        slug: 'crm_mcp',
      }),
      '23505',
      'ux_ext_connectors_personal_slug',
    );

    // CHECK rejections (23514)
    await expectPgError(
      insertConnector({
        ownerType: 'personal',
        workspaceId: null,
        ownerUserId: user1,
        slug: 'bad_perm',
        authOwnership: 'per_member',
      }),
      '23514',
    );
    await expectPgError(
      insertConnector({
        ownerType: 'personal',
        workspaceId: ws1,
        ownerUserId: user1,
        slug: 'bad_ws',
      }),
      '23514',
    );
    await expectPgError(
      insertConnector({
        ownerType: 'personal',
        workspaceId: null,
        ownerUserId: null,
        slug: 'bad_nouser',
      }),
      '23514',
    );
    await expectPgError(
      insertConnector({
        ownerType: 'organization',
        workspaceId: null,
        ownerUserId: null,
        slug: 'bad_orgnows',
      }),
      '23514',
    );
    await expectPgError(
      insertConnector({
        ownerType: 'organization',
        workspaceId: ws1,
        ownerUserId: user1,
        slug: 'bad_orguser',
      }),
      '23514',
    );
    await expectPgError(
      insertConnector({ ownerType: 'team', slug: 'bad_type' }),
      '23514',
    );
    await expectPgError(
      insertConnector({
        slug: 'bad_mcp_url',
        driverType: 'mcp_http',
        endpointUrl: null,
        baseUrl: 'https://fallback.example.test',
      }),
      '23514',
    );
    await expectPgError(
      insertConnector({
        slug: 'bad_rest_url',
        driverType: 'openapi_rest',
        endpointUrl: 'https://mcp.example.test',
        baseUrl: null,
      }),
      '23514',
    );
    await expectPgError(insertConnector({ slug: '1bad_slug' }), '23514');
    await expectPgError(insertConnector({ slug: 'BadSlug' }), '23514');
    await expectPgError(insertConnector({ slug: 'a' }), '23514');
    await expectPgError(insertConnector({ slug: 'bad_hash', authConfigHash: 'abc' }), '23514');
    await expectPgError(insertConnector({ slug: 'bad_upper', authConfigHash: 'A'.repeat(64) }), '23514');
    await expectPgError(insertConnector({ slug: 'bad_name', displayName: '   ' }), '23514');
    await expectPgError(insertConnector({ slug: 'bad_origin', endpointOrigin: '   ' }), '23514');
  });

  it('H-02: enforces external_connector_tools anti-rug-pull CHECK and (connector_id, tool_key) uniqueness', async () => {
    const userId = await createUser(sharedDb, 'tool-admin');
    const wsId = await createWorkspace(sharedDb, userId, 'Tool Org');

    const createConnector = async (slug: string) =>
      (
        await sharedDb.query<{ id: string }>(
          `INSERT INTO external_connectors (
             owner_type, workspace_id, slug, display_name, driver_type,
             endpoint_url, endpoint_origin, auth_type, auth_config_hash, created_by
           )
           VALUES ('organization', $1, $2, 'Tool Server', 'mcp_http',
                   'https://tools.example.test/mcp', 'https://tools.example.test', 'bearer', $3, $4)
           RETURNING id`,
          [wsId, slug, HASH_A, userId],
        )
      ).rows[0]!.id;

    const conn1 = await createConnector('tools_one');
    const conn2 = await createConnector('tools_two');

    const insertTool = (params: {
      connectorId?: string;
      toolKey: string;
      policyStatus?: string;
      definitionHash?: string;
      approvedDefinitionHash?: string | null;
      approvedBy?: string | null;
      approvedAt?: Date | null;
    }) =>
      sharedDb.query<{ id: string }>(
        `INSERT INTO external_connector_tools (
           connector_id, tool_key, full_tool_name, title, input_schema, output_schema,
           transport_spec, definition_hash, approved_definition_hash, policy_status,
           approved_by, approved_at
         )
         VALUES ($1, $2, $3, 'Tool Title', '{"type":"object"}'::jsonb, '{"type":"object"}'::jsonb,
                 '{"kind":"mcp"}'::jsonb, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          params.connectorId ?? conn1,
          params.toolKey,
          `ext.tools_one.${params.toolKey}`,
          params.definitionHash ?? HASH_A,
          params.approvedDefinitionHash !== undefined ? params.approvedDefinitionHash : null,
          params.policyStatus ?? 'pending_review',
          params.approvedBy !== undefined ? params.approvedBy : null,
          params.approvedAt !== undefined ? params.approvedAt : null,
        ],
      );

    // Non-enabled tools allow NULL approval fields (and mismatched hash when needs_reapproval)
    await insertTool({ toolKey: 'pending_tool', policyStatus: 'pending_review' });
    await insertTool({ toolKey: 'disabled_tool', policyStatus: 'disabled' });
    await insertTool({
      toolKey: 'reapproval_tool',
      policyStatus: 'needs_reapproval',
      definitionHash: HASH_B,
      approvedDefinitionHash: HASH_A,
      approvedBy: userId,
      approvedAt: new Date(),
    });

    // Valid enabled tool with matching approved_definition_hash, approved_by, approved_at
    const enabledToolId = (
      await insertTool({
        toolKey: 'create_ticket',
        policyStatus: 'enabled',
        definitionHash: HASH_A,
        approvedDefinitionHash: HASH_A,
        approvedBy: userId,
        approvedAt: new Date(),
      })
    ).rows[0]!.id;

    // Duplicate (connector_id, tool_key) rejected with 23505; same tool_key on another connector allowed
    await expectPgError(insertTool({ connectorId: conn1, toolKey: 'create_ticket' }), '23505');
    await insertTool({ connectorId: conn2, toolKey: 'create_ticket' });

    // H-02: policy_status = 'enabled' MUST reject missing/mismatched approval fields with 23514
    await expectPgError(
      insertTool({
        toolKey: 'no_hash',
        policyStatus: 'enabled',
        definitionHash: HASH_A,
        approvedDefinitionHash: null,
        approvedBy: userId,
        approvedAt: new Date(),
      }),
      '23514',
    );
    await expectPgError(
      insertTool({
        toolKey: 'mismatch_hash',
        policyStatus: 'enabled',
        definitionHash: HASH_A,
        approvedDefinitionHash: HASH_B,
        approvedBy: userId,
        approvedAt: new Date(),
      }),
      '23514',
    );
    await expectPgError(
      insertTool({
        toolKey: 'no_approver',
        policyStatus: 'enabled',
        definitionHash: HASH_A,
        approvedDefinitionHash: HASH_A,
        approvedBy: null,
        approvedAt: new Date(),
      }),
      '23514',
    );
    await expectPgError(
      insertTool({
        toolKey: 'no_approved_at',
        policyStatus: 'enabled',
        definitionHash: HASH_A,
        approvedDefinitionHash: HASH_A,
        approvedBy: userId,
        approvedAt: null,
      }),
      '23514',
    );

    // Anti-rug-pull on UPDATE: mutating definition_hash while keeping policy_status = 'enabled' must fail
    await expectPgError(
      sharedDb.query(
        `UPDATE external_connector_tools SET definition_hash = $2 WHERE id = $1`,
        [enabledToolId, HASH_D],
      ),
      '23514',
    );
  });

  it('H-04 / R2-05: enforces plugin_oauth_states (plugin_id = external) = (connector_id IS NOT NULL) in both issuer modes', async () => {
    const userId = await createUser(sharedDb, 'oauth-user');
    const sessionId = await createSession(sharedDb, userId);
    const wsId = await createWorkspace(sharedDb, userId, 'OAuth Org');
    const connectorId = (
      await sharedDb.query<{ id: string }>(
        `INSERT INTO external_connectors (
           owner_type, workspace_id, slug, display_name, driver_type,
           endpoint_url, endpoint_origin, auth_type, auth_config_hash, created_by
         )
         VALUES ('organization', $1, 'oauth_srv', 'OAuth Server', 'mcp_http',
                 'https://oauth.example.test/mcp', 'https://oauth.example.test', 'oauth2_pkce', $2, $3)
         RETURNING id`,
        [wsId, HASH_A, userId],
      )
    ).rows[0]!.id;

    const insertOAuthState = (params: {
      pluginId: string;
      connectorId: string | null;
      issuerVerificationMode: string;
      workspaceMode?: string;
      workspaceId?: string | null;
      authConfigHash?: string;
      authConfigVersion?: number;
      expectedIssuer?: string;
      redirectUri?: string;
    }) =>
      sharedDb.query(
        `INSERT INTO plugin_oauth_states (
           state_hash, plugin_id, connector_id, workspace_mode, workspace_id,
           user_id, session_id, code_verifier, browser_binding_hash,
           issuer_verification_mode, expected_issuer, redirect_uri,
           auth_config_hash, auth_config_version, expires_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'verifier', $8, $9, $10, $11, $12, $13, now() + interval '10 minutes')`,
        [
          `${randomUUID()}${randomUUID()}`.replaceAll('-', ''),
          params.pluginId,
          params.connectorId,
          params.workspaceMode ?? 'personal',
          params.workspaceId !== undefined ? params.workspaceId : null,
          userId,
          sessionId,
          HASH_B,
          params.issuerVerificationMode,
          params.expectedIssuer ?? 'https://issuer.example.test',
          params.redirectUri ?? 'https://app.example.test/oauth/callback',
          params.authConfigHash ?? HASH_C,
          params.authConfigVersion ?? 1,
        ],
      );

    for (const mode of ['rfc9207_iss', 'dedicated_redirect_uri'] as const) {
      // Valid native plugin with NULL connector_id
      await insertOAuthState({
        pluginId: 'github',
        connectorId: null,
        issuerVerificationMode: mode,
      });

      // Valid external connector with UUID connector_id
      await insertOAuthState({
        pluginId: 'external',
        connectorId,
        issuerVerificationMode: mode,
        workspaceMode: 'organization',
        workspaceId: wsId,
      });

      // Native plugin with non-null connector_id MUST fail 23514
      await expectPgError(
        insertOAuthState({
          pluginId: 'github',
          connectorId,
          issuerVerificationMode: mode,
        }),
        '23514',
        'plugin_oauth_states_owner_check',
      );

      // External plugin with NULL connector_id MUST fail 23514
      await expectPgError(
        insertOAuthState({
          pluginId: 'external',
          connectorId: null,
          issuerVerificationMode: mode,
        }),
        '23514',
        'plugin_oauth_states_owner_check',
      );
    }

    // Additional CHECK guards on plugin_oauth_states
    await expectPgError(
      insertOAuthState({
        pluginId: 'github',
        connectorId: null,
        issuerVerificationMode: 'none',
      }),
      '23514',
    );
    await expectPgError(
      insertOAuthState({
        pluginId: 'github',
        connectorId: null,
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: '   ',
      }),
      '23514',
    );
    await expectPgError(
      insertOAuthState({
        pluginId: 'github',
        connectorId: null,
        issuerVerificationMode: 'rfc9207_iss',
        authConfigVersion: 0,
      }),
      '23514',
    );
  });

  it('C-03: enforces external_connector_credentials kind/owner/secret/refresh CHECKs, partial unique indexes, and credential_refresh_leases FK cascade', async () => {
    const user1 = await createUser(sharedDb, 'cred-u1');
    const user2 = await createUser(sharedDb, 'cred-u2');
    const user3 = await createUser(sharedDb, 'cred-u3');
    const wsId = await createWorkspace(sharedDb, user1, 'Cred Org');
    const connectorId = (
      await sharedDb.query<{ id: string }>(
        `INSERT INTO external_connectors (
           owner_type, workspace_id, slug, display_name, driver_type,
           endpoint_url, endpoint_origin, auth_type, auth_ownership, auth_config_hash, created_by
         )
         VALUES ('organization', $1, 'cred_srv', 'Cred Server', 'mcp_http',
                 'https://cred.example.test/mcp', 'https://cred.example.test', 'oauth2_pkce', 'per_member', $2, $3)
         RETURNING id`,
        [wsId, HASH_A, user1],
      )
    ).rows[0]!.id;

    const insertCred = (params: {
      credentialKind: string;
      userId: string | null;
      status?: string;
      encryptedSecret?: string | null;
      refreshState?: string;
      refreshAttemptId?: string | null;
      refreshLeaseExpiresAt?: Date | null;
    }) =>
      sharedDb.query<{ id: string }>(
        `INSERT INTO external_connector_credentials (
           connector_id, credential_kind, user_id, status,
           bound_endpoint_origin, bound_auth_config_hash, encrypted_secret,
           refresh_state, refresh_attempt_id, refresh_lease_expires_at
         )
         VALUES ($1, $2, $3, $4, 'https://cred.example.test', $5, $6, $7, $8, $9)
         RETURNING id`,
        [
          connectorId,
          params.credentialKind,
          params.userId,
          params.status ?? 'active',
          HASH_A,
          params.encryptedSecret !== undefined ? params.encryptedSecret : 'v1:iv:tag:cipher',
          params.refreshState ?? 'idle',
          params.refreshAttemptId ?? null,
          params.refreshLeaseExpiresAt ?? null,
        ],
      );

    // Valid credential combinations
    await insertCred({ credentialKind: 'client_secret', userId: null, refreshState: 'idle' });
    await insertCred({
      credentialKind: 'shared_secret',
      userId: null,
      status: 'active',
      encryptedSecret: 'v1:iv:tag:shared',
      refreshState: 'refreshing',
      refreshAttemptId: randomUUID(),
      refreshLeaseExpiresAt: new Date(Date.now() + 60_000),
    });
    await insertCred({
      credentialKind: 'member_grant',
      userId: user1,
      status: 'revoked',
      encryptedSecret: null,
      refreshState: 'idle',
    });
    await insertCred({
      credentialKind: 'member_grant',
      userId: user2,
      status: 'reconnect_required',
      encryptedSecret: null,
      refreshState: 'idle',
    });

    // Partial unique indexes reject duplicates (23505)
    await expectPgError(
      insertCred({ credentialKind: 'shared_secret', userId: null }),
      '23505',
      'ux_ext_creds_connector_kind',
    );
    await expectPgError(
      insertCred({ credentialKind: 'client_secret', userId: null }),
      '23505',
      'ux_ext_creds_connector_kind',
    );
    await expectPgError(
      insertCred({ credentialKind: 'member_grant', userId: user1 }),
      '23505',
      'ux_ext_creds_connector_member',
    );

    // credential_kind vs user_id CHECK rejections (23514) — use distinct user3 so unique index cannot shadow CHECK
    await expectPgError(insertCred({ credentialKind: 'client_secret', userId: user3 }), '23514');
    await expectPgError(insertCred({ credentialKind: 'shared_secret', userId: user3 }), '23514');
    await expectPgError(insertCred({ credentialKind: 'member_grant', userId: null }), '23514');

    // (status = 'active') = (encrypted_secret IS NOT NULL) CHECK rejections (23514)
    await expectPgError(
      insertCred({ credentialKind: 'member_grant', userId: user3, status: 'active', encryptedSecret: null }),
      '23514',
    );
    await expectPgError(
      insertCred({
        credentialKind: 'member_grant',
        userId: user3,
        status: 'revoked',
        encryptedSecret: 'v1:iv:tag:stale',
      }),
      '23514',
    );
    await expectPgError(
      insertCred({
        credentialKind: 'member_grant',
        userId: user3,
        status: 'reconnect_required',
        encryptedSecret: 'v1:iv:tag:stale',
      }),
      '23514',
    );

    // refresh_state vs status / attempt_id / lease_expires_at CHECK rejections (23514)
    await expectPgError(
      insertCred({
        credentialKind: 'member_grant',
        userId: user3,
        status: 'revoked',
        encryptedSecret: null,
        refreshState: 'refreshing',
        refreshAttemptId: randomUUID(),
        refreshLeaseExpiresAt: new Date(Date.now() + 60_000),
      }),
      '23514',
    );
    await expectPgError(
      insertCred({
        credentialKind: 'member_grant',
        userId: user3,
        status: 'reconnect_required',
        encryptedSecret: null,
        refreshState: 'refreshing',
        refreshAttemptId: randomUUID(),
        refreshLeaseExpiresAt: new Date(Date.now() + 60_000),
      }),
      '23514',
    );
    await expectPgError(
      insertCred({
        credentialKind: 'member_grant',
        userId: user3,
        status: 'active',
        encryptedSecret: 'v1:iv:tag:ok',
        refreshState: 'refreshing',
        refreshAttemptId: null,
        refreshLeaseExpiresAt: new Date(Date.now() + 60_000),
      }),
      '23514',
    );
    await expectPgError(
      insertCred({
        credentialKind: 'member_grant',
        userId: user3,
        status: 'active',
        encryptedSecret: 'v1:iv:tag:ok',
        refreshState: 'refreshing',
        refreshAttemptId: randomUUID(),
        refreshLeaseExpiresAt: null,
      }),
      '23514',
    );
    await expectPgError(
      insertCred({
        credentialKind: 'member_grant',
        userId: user3,
        status: 'active',
        encryptedSecret: 'v1:iv:tag:ok',
        refreshState: 'idle',
        refreshAttemptId: randomUUID(),
        refreshLeaseExpiresAt: null,
      }),
      '23514',
    );
    await expectPgError(
      insertCred({
        credentialKind: 'member_grant',
        userId: user3,
        status: 'active',
        encryptedSecret: 'v1:iv:tag:ok',
        refreshState: 'idle',
        refreshAttemptId: null,
        refreshLeaseExpiresAt: new Date(Date.now() + 60_000),
      }),
      '23514',
    );

    // credential_refresh_leases FK to service_credentials(id) ON DELETE CASCADE
    const nativeCredId = (
      await sharedDb.query<{ id: string }>(
        `INSERT INTO service_credentials (service, user_id, config, workspace_id)
         VALUES ('github', $1, 'v1:iv:tag:gh', NULL)
         RETURNING id`,
        [user1],
      )
    ).rows[0]!.id;

    await sharedDb.query(
      `INSERT INTO credential_refresh_leases (credential_id, refresh_state) VALUES ($1, 'idle')`,
      [nativeCredId],
    );
    await expectPgError(
      sharedDb.query(
        `UPDATE credential_refresh_leases SET refresh_state = 'stuck' WHERE credential_id = $1`,
        [nativeCredId],
      ),
      '23514',
    );
    await expectPgError(
      sharedDb.query(
        `INSERT INTO credential_refresh_leases (credential_id) VALUES ($1)`,
        [randomUUID()],
      ),
      '23503',
    );

    await sharedDb.query(`DELETE FROM service_credentials WHERE id = $1`, [nativeCredId]);
    const leaseCount = (
      await sharedDb.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM credential_refresh_leases WHERE credential_id = $1`,
        [nativeCredId],
      )
    ).rows[0]!.n;
    expect(leaseCount).toBe(0);
  });

  it('preserves external_connector_audit_log with ON DELETE SET NULL while cascading dependent connector rows', async () => {
    const userId = await createUser(sharedDb, 'audit-user');
    const sessionId = await createSession(sharedDb, userId);
    const wsId = await createWorkspace(sharedDb, userId, 'Audit Org');

    const connectorId = (
      await sharedDb.query<{ id: string }>(
        `INSERT INTO external_connectors (
           owner_type, workspace_id, slug, display_name, driver_type,
           endpoint_url, endpoint_origin, auth_type, auth_config_hash, created_by
         )
         VALUES ('organization', $1, 'audit_srv', 'Audit Server', 'mcp_http',
                 'https://audit.example.test/mcp', 'https://audit.example.test', 'bearer', $2, $3)
         RETURNING id`,
        [wsId, HASH_A, userId],
      )
    ).rows[0]!.id;

    await sharedDb.query(
      `INSERT INTO external_connector_tools (
         connector_id, tool_key, full_tool_name, title, input_schema, output_schema, transport_spec, definition_hash
       )
       VALUES ($1, 'ping', 'ext.audit_srv.ping', 'Ping', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, $2)`,
      [connectorId, HASH_A],
    );
    await sharedDb.query(
      `INSERT INTO external_connector_credentials (
         connector_id, credential_kind, user_id, status, bound_endpoint_origin, bound_auth_config_hash, encrypted_secret
       )
       VALUES ($1, 'shared_secret', NULL, 'active', 'https://audit.example.test', $2, 'v1:iv:tag:audit')`,
      [connectorId, HASH_A],
    );
    await sharedDb.query(
      `INSERT INTO plugin_oauth_states (
         state_hash, plugin_id, connector_id, workspace_mode, workspace_id, user_id, session_id,
         code_verifier, browser_binding_hash, issuer_verification_mode, expected_issuer, redirect_uri,
         auth_config_hash, auth_config_version, expires_at
       )
       VALUES ($1, 'external', $2, 'organization', $3, $4, $5, 'v', $6, 'rfc9207_iss',
               'https://audit.example.test', 'https://app.example.test/cb', $6, 1, now() + interval '5 minutes')`,
      [HASH_D, connectorId, wsId, userId, sessionId, HASH_A],
    );
    const auditId = (
      await sharedDb.query<{ id: string }>(
        `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
         VALUES ($1, $2, 'created', '{"slug":"audit_srv"}'::jsonb)
         RETURNING id`,
        [connectorId, userId],
      )
    ).rows[0]!.id;

    await sharedDb.query(`DELETE FROM external_connectors WHERE id = $1`, [connectorId]);

    const afterDelete = (
      await sharedDb.query<{
        tools_n: number;
        creds_n: number;
        oauth_n: number;
        audit_connector_id: string | null;
        audit_action: string;
      }>(
        `SELECT (SELECT count(*)::int FROM external_connector_tools WHERE connector_id = $1) AS tools_n,
                (SELECT count(*)::int FROM external_connector_credentials WHERE connector_id = $1) AS creds_n,
                (SELECT count(*)::int FROM plugin_oauth_states WHERE connector_id = $1) AS oauth_n,
                a.connector_id AS audit_connector_id,
                a.action AS audit_action
         FROM external_connector_audit_log a
         WHERE a.id = $2`,
        [connectorId, auditId],
      )
    ).rows[0];

    expect(afterDelete).toEqual({
      tools_n: 0,
      creds_n: 0,
      oauth_n: 0,
      audit_connector_id: null,
      audit_action: 'created',
    });
  });

  it('is idempotent on direct 0042 re-execution, fresh migrate.mjs rerun, legacy 0041 upgrade, and staged 54-file snapshot', async () => {
    const sql0042 = await readFile(MIGRATION_0042_PATH, 'utf8');
    expect(sql0042).not.toMatch(/\bschema_migrations\b/i);
    expect(sql0042).not.toMatch(/^\s*UPDATE\b/im);

    const liveFiles = (await readdir(MIGRATE_DIR))
      .filter((name) => /^\d{4}_.*\.sql$/.test(name))
      .sort();
    const postBaselineFiles = liveFiles.filter((f) => Number(f.slice(0, 4)) > 41);
    expect(liveFiles.length).toBeGreaterThanOrEqual(54);
    expect(liveFiles).toContain('0042_plugin_external_connectors.sql');

    // 1. Fresh DB against live db/v3/: migrate.mjs twice leaves liveFiles.length rows in schema_migrations with pass 2 no-op; direct 0042 rerun twice succeeds
    await withEphemeralDb('plug_fresh_live', async ({ dbUrl, db }) => {
      const pass1 = runMigrateSync(dbUrl);
      expect(pass1.status, pass1.stderr).toBe(0);
      expect(pass1.stdout.trim().split(/\r?\n/)).toEqual(liveFiles.map((f) => `Applied ${f}`));

      const pass2 = runMigrateSync(dbUrl);
      expect(pass2.status, pass2.stderr).toBe(0);
      expect(pass2.stdout.trim()).toBe('');

      const countAfterRerun = (
        await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM schema_migrations`)
      ).rows[0]!.n;
      expect(countAfterRerun).toBe(liveFiles.length);

      const userId = await createUser(db, 'idem-user');
      const convId = await createConversation(db, userId);
      await db.query(
        `INSERT INTO schedules (
           user_id, conv_id, name, request, recurrence, services, status, kind,
           digest_config, digest_config_hash, digest_approved_at
         )
         VALUES ($1, $2, 'Generic Digest', 'Digest', '{"type":"daily","time":"08:00"}'::jsonb,
                 '{external}', 'paused', 'digest', '{"sources":[]}'::jsonb, $3, now())`,
        [userId, convId, HASH_A],
      );

      // Running 0042_plugin_external_connectors.sql directly twice in a row succeeds with existing digest rows
      await db.query(sql0042);
      await db.query(sql0042);

      const kindsAfterDirect = (
        await db.query<{ kind: string }>(`SELECT kind FROM schedules WHERE user_id = $1`, [userId])
      ).rows.map((r) => r.kind);
      expect(kindsAfterDirect).toEqual(['digest']);
    });

    // 2. Legacy 0041 DB (without schema_migrations) upgrades via live migrate.mjs: bootstraps 53 + applies postBaselineFiles
    await withEphemeralDb('plug_upg_0041', async ({ dbUrl, db }) => {
      const baselineFiles = await applySqlRange(db, 41);
      expect(baselineFiles).toHaveLength(53);

      const userId = await createUser(db, 'legacy-user');
      const legacyConvId = await createConversation(db, userId);
      await db.query(
        `INSERT INTO schedules (
           user_id, conv_id, name, request, recurrence, services, status, kind,
           digest_config, digest_config_hash, digest_approved_at
         )
         VALUES ($1, $2, 'Legacy Slack Digest', 'Slack Digest', '{"type":"daily","time":"09:00"}'::jsonb,
                 '{slack}', 'paused', 'slack_digest', '{"channelId":"C999"}'::jsonb, $3, now())`,
        [userId, legacyConvId, HASH_B],
      );

      const upgradePass1 = runMigrateSync(dbUrl);
      expect(upgradePass1.status, upgradePass1.stderr).toBe(0);
      expect(upgradePass1.stdout.trim().split(/\r?\n/)).toEqual(
        postBaselineFiles.map((f) => `Applied ${f}`),
      );

      const upgradePass2 = runMigrateSync(dbUrl);
      expect(upgradePass2.status, upgradePass2.stderr).toBe(0);
      expect(upgradePass2.stdout.trim()).toBe('');

      const countAfterUpgradeRerun = (
        await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM schema_migrations`)
      ).rows[0]!.n;
      expect(countAfterUpgradeRerun).toBe(liveFiles.length);

      const digestConvId = await createConversation(db, userId);
      await db.query(
        `INSERT INTO schedules (
           user_id, conv_id, name, request, recurrence, services, status, kind,
           digest_config, digest_config_hash, digest_approved_at
         )
         VALUES ($1, $2, 'Post-Upgrade Digest', 'Digest', '{"type":"daily","time":"10:00"}'::jsonb,
                 '{external}', 'paused', 'digest', '{"sources":[]}'::jsonb, $3, now())`,
        [userId, digestConvId, HASH_C],
      );
      const kinds = (
        await db.query<{ kind: string }>(`SELECT kind FROM schedules WHERE user_id = $1 ORDER BY kind`, [userId])
      ).rows.map((r) => r.kind);
      expect(kinds).toEqual(['digest', 'slack_digest']);
    });

    // 3. Direct applyPending() verification against live db/v3/ for legacy 0041 -> postBaselineFiles upgrade contract
    await withEphemeralDb('plug_apply_pending', async ({ db }) => {
      await applySqlRange(db, 41);
      const ledger = (await import(/* @vite-ignore */ LEDGER_MODULE_URL)) as LedgerModule;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const firstRes = await ledger.applyPending(client, MIGRATE_DIR);
        expect(firstRes).toEqual({
          mode: 'bootstrapped',
          applied: postBaselineFiles,
          bootstrapped: true,
        });
        const secondRes = await ledger.applyPending(client, MIGRATE_DIR);
        expect(secondRes).toEqual({
          mode: 'incremental',
          applied: [],
          bootstrapped: false,
        });
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    });

    // 4. Staged 0001..0042 snapshot (exact 54 files) stays invariant even after 0043+ are added to live db/v3/
    const stageDir = await mkdtemp(join(tmpdir(), 'wap-plug-54-'));
    try {
      const stagedFiles = liveFiles.filter((f) => Number(f.slice(0, 4)) <= 42);
      expect(stagedFiles).toHaveLength(54);
      for (const file of stagedFiles) {
        await copyFile(join(MIGRATE_DIR, file), join(stageDir, file));
      }
      await copyFile(join(MIGRATE_DIR, 'migrate.mjs'), join(stageDir, 'migrate.mjs'));
      await copyFile(join(MIGRATE_DIR, 'migration-ledger.mjs'), join(stageDir, 'migration-ledger.mjs'));
      await copyFile(join(MIGRATE_DIR, 'baseline-0041.json'), join(stageDir, 'baseline-0041.json'));
      await symlink(REPO_NODE_MODULES, join(stageDir, 'node_modules'), 'junction');

      await withEphemeralDb('plug_staged_54', async ({ dbUrl, db }) => {
        const pass1 = runMigrateSync(dbUrl, join(stageDir, 'migrate.mjs'));
        expect(pass1.status, pass1.stderr).toBe(0);

        const pass2 = runMigrateSync(dbUrl, join(stageDir, 'migrate.mjs'));
        expect(pass2.status, pass2.stderr).toBe(0);
        expect(pass2.stdout.trim()).toBe('');

        const countAfterRerun = (
          await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM schema_migrations`)
        ).rows[0]!.n;
        expect(countAfterRerun).toBe(54);
      });
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 90_000);

  it('0043_external_connector_tool_discovery_state.sql enforces discovery_status CHECK, enabled-requires-present CHECK, audit owner indexes, and idempotency', async () => {
    const migration0043Path = join(MIGRATE_DIR, '0043_external_connector_tool_discovery_state.sql');
    const sql0043 = await readFile(migration0043Path, 'utf8');
    expect(sql0043).not.toMatch(/\bschema_migrations\b/i);

    await withEphemeralDb('plug_0043_check', async ({ dbUrl, db }) => {
      const migrated = runMigrateSync(dbUrl);
      expect(migrated.status, migrated.stderr).toBe(0);

      // Direct idempotent rerun of 0043 succeeds
      await db.query(sql0043);
      await db.query(sql0043);

      const userId = (
        await db.query<{ id: string }>(
          `INSERT INTO users (email, name, password, role, status, email_verified)
           VALUES ('m0043@example.test', 'm0043', 'pbkdf2_sha256$1$00$00', 'member', 'active', true)
           RETURNING id`,
        )
      ).rows[0]!.id;

      const connId = (
        await db.query<{ id: string }>(
          `INSERT INTO external_connectors (
             owner_type, owner_user_id, slug, display_name, driver_type,
             endpoint_url, endpoint_origin, auth_type, auth_ownership,
             auth_config, auth_config_hash, created_by
           )
           VALUES (
             'personal', $1, 'disc-check', 'Discovery Check', 'mcp_http',
             'https://disc.example.com/mcp', 'https://disc.example.com', 'none', 'shared',
             '{}'::jsonb, $2, $1
           )
           RETURNING id`,
          [userId, HASH_A],
        )
      ).rows[0]!.id;

      // Reject invalid discovery_status value
      await expectPgError(
        db.query(
          `INSERT INTO external_connector_tools (
             connector_id, tool_key, full_tool_name, title,
             input_schema, output_schema, transport_spec,
             definition_hash, discovery_status
           )
           VALUES (
             $1, 'bad_disc', 'ext.disc-check.bad_disc', 'Bad',
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             $2, 'unknown_state'
           )`,
          [connId, HASH_B],
        ),
        '23514',
        'external_connector_tools_discovery_status_check',
      );

      // Reject policy_status = 'enabled' when discovery_status = 'disappeared'
      await expectPgError(
        db.query(
          `INSERT INTO external_connector_tools (
             connector_id, tool_key, full_tool_name, title,
             input_schema, output_schema, transport_spec,
             definition_hash, approved_definition_hash,
             policy_status, discovery_status, approved_by, approved_at
           )
           VALUES (
             $1, 'ghost_tool', 'ext.disc-check.ghost_tool', 'Ghost',
             '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             $2, $2,
             'enabled', 'disappeared', $3, now()
           )`,
          [connId, HASH_B, userId],
        ),
        '23514',
        'external_connector_tools_enabled_requires_present_check',
      );

      // Verify both audit owner indexes exist
      const idxRes = await db.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname = current_schema()
           AND tablename = 'external_connector_audit_log'
           AND indexname IN ('ix_ext_audit_org_owner_time', 'ix_ext_audit_personal_owner_time')
         ORDER BY indexname`,
      );
      expect(idxRes.rows.map((r) => r.indexname)).toEqual([
        'ix_ext_audit_org_owner_time',
        'ix_ext_audit_personal_owner_time',
      ]);
    });
  }, 45_000);

  it('0044_plugin_oauth_state_grant_binding.sql is idempotent and enforces expected_grant_identity_version CHECK (NULL, 0, 1 allowed; -1 rejected)', async () => {
    const migration0044Path = join(MIGRATE_DIR, '0044_plugin_oauth_state_grant_binding.sql');
    const sql0044 = await readFile(migration0044Path, 'utf8');
    expect(sql0044).not.toMatch(/\bschema_migrations\b/i);

    await withEphemeralDb('plug_0044_check', async ({ dbUrl, db }) => {
      const migrated = runMigrateSync(dbUrl);
      expect(migrated.status, migrated.stderr).toBe(0);

      // Running 0044 directly twice in a row must be idempotent
      await db.query(sql0044);
      await db.query(sql0044);

      const userId = await createUser(db, 'm0044-user');
      const sessionId = await createSession(db, userId);

      const insertWithVersion = (version: number | null) =>
        db.query<{ expected_grant_identity_version: number | null }>(
          `INSERT INTO plugin_oauth_states (
             state_hash, plugin_id, connector_id, workspace_mode, workspace_id,
             user_id, session_id, code_verifier, browser_binding_hash,
             issuer_verification_mode, expected_issuer, redirect_uri,
             auth_config_hash, auth_config_version, expected_grant_identity_version, expires_at
           )
           VALUES (
             $1, 'demo_plugin', NULL, 'personal', NULL,
             $2, $3, 'verifier', $4,
             'rfc9207_iss', 'https://issuer.example.test', 'https://app.example.test/connections/callback',
             $5, 1, $6, now() + interval '10 minutes'
           )
           RETURNING expected_grant_identity_version`,
          [
            `${randomUUID()}${randomUUID()}`.replaceAll('-', ''),
            userId,
            sessionId,
            HASH_B,
            HASH_C,
            version,
          ],
        );

      expect((await insertWithVersion(null)).rows[0]!.expected_grant_identity_version).toBeNull();
      expect((await insertWithVersion(0)).rows[0]!.expected_grant_identity_version).toBe(0);
      expect((await insertWithVersion(1)).rows[0]!.expected_grant_identity_version).toBe(1);

      await expectPgError(
        insertWithVersion(-1),
        '23514',
        'plugin_oauth_states_expected_grant_identity_version_check',
      );
    });
  }, 45_000);
});
