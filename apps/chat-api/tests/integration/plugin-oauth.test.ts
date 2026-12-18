import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { SafeHttpClient, type AddressPolicyConfig } from '@wap/tool-adapters';
import { PluginOAuthStateRepo } from '../../src/db/repositories/plugin-oauth-state-repo.js';
import {
  PluginOAuthEngine,
  PluginOAuthError,
  computeSha256Hex,
  readPluginOAuthBrowserCookie,
} from '../../src/services/plugins/oauth-engine.js';

const MIGRATE_SCRIPT = fileURLToPath(new URL('../../../../db/v3/migrate.mjs', import.meta.url));
const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

function runMigrateSync(databaseUrl: string) {
  return spawnSync(process.execPath, [MIGRATE_SCRIPT], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: 'utf8',
  });
}

async function createUser(db: pg.Pool, label: string): Promise<string> {
  const res = await db.query<{ id: string }>(
    `INSERT INTO users (email, name, password, role, status, email_verified)
     VALUES ($1, $2, 'pbkdf2_sha256$1$00$00', 'member', 'active', true)
     RETURNING id`,
    [`${label}-${randomUUID()}@example.test`, label],
  );
  return res.rows[0]!.id;
}

async function createSession(
  db: pg.Pool,
  userId: string,
  options?: { revoked?: boolean; expiresInSql?: string },
): Promise<string> {
  const tokenHash = `${randomUUID()}${randomUUID()}`.replaceAll('-', '');
  const interval = options?.expiresInSql ?? "interval '1 day'";
  const res = await db.query<{ id: string }>(
    `INSERT INTO auth_sessions (user_id, refresh_token_hash, expires_at, revoked_at)
     VALUES ($1, $2, now() + ${interval}, ${options?.revoked ? 'now()' : 'NULL'})
     RETURNING id`,
    [userId, tokenHash],
  );
  return res.rows[0]!.id;
}

async function createOrgConnector(
  db: pg.Pool,
  userId: string,
  slug: string,
): Promise<{ workspaceId: string; connectorId: string }> {
  const wsRes = await db.query<{ id: string }>(
    `INSERT INTO workspaces (name, invite_code, require_approval, created_by)
     VALUES ($1, $2, true, $3)
     RETURNING id`,
    [`Org ${slug}`, `ATI-${randomUUID().slice(0, 8)}`, userId],
  );
  const workspaceId = wsRes.rows[0]!.id;
  const connRes = await db.query<{ id: string }>(
    `INSERT INTO external_connectors (
       owner_type, workspace_id, slug, display_name, driver_type,
       endpoint_url, endpoint_origin, auth_type, auth_ownership,
       auth_config, auth_config_hash, created_by
     )
     VALUES (
       'organization', $1, $2, $3, 'mcp_http',
       'https://mcp.example.test/rpc', 'https://mcp.example.test', 'oauth2_pkce', 'shared',
       '{}'::jsonb, $4, $5
     )
     RETURNING id`,
    [workspaceId, slug, `Connector ${slug}`, 'a'.repeat(64), userId],
  );
  return { workspaceId, connectorId: connRes.rows[0]!.id };
}

function extractCookieToken(setCookieHeader: string): string {
  const token = readPluginOAuthBrowserCookie(setCookieHeader.split(';')[0]);
  if (!token) {
    throw new Error(`Invalid Set-Cookie header: ${setCookieHeader}`);
  }
  return token;
}

async function startLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse, bodyText: string) => void | Promise<void>,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const sockets = new Set<import('node:net').Socket>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    await handler(req, res, Buffer.concat(chunks).toString('utf8'));
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe.skipIf(!process.env.DATABASE_URL)(
  'Task 4A integration: PluginOAuthStateRepo & PluginOAuthEngine on PostgreSQL 16 (H-04 / R2-05)',
  () => {
    let adminPool: pg.Pool;
    let dbName: string;
    let dbUrl: string;
    let db: pg.Pool;
    let stateRepo: PluginOAuthStateRepo;
    let httpClient: SafeHttpClient;

    beforeAll(async () => {
      const rawUrl = process.env.DATABASE_URL!;
      dbName = `plug_oauth_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
      const adminUrl = new URL(rawUrl);
      adminUrl.pathname = '/postgres';
      const targetUrl = new URL(rawUrl);
      targetUrl.pathname = `/${dbName}`;
      dbUrl = targetUrl.href;

      adminPool = new pg.Pool({ connectionString: adminUrl.href, max: 1 });
      adminPool.on('error', () => {});
      await adminPool.query(`CREATE DATABASE "${dbName}"`);

      const migrated = runMigrateSync(dbUrl);
      if (migrated.status !== 0) {
        throw new Error(`migrate.mjs failed in beforeAll: ${migrated.stderr}`);
      }

      db = new pg.Pool({ connectionString: dbUrl, max: 12 });
      db.on('error', () => {});
      stateRepo = new PluginOAuthStateRepo(db);
      httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    }, 60_000);

    afterAll(async () => {
      await httpClient?.close().catch(() => {});
      await db?.end().catch(() => {});
      if (adminPool) {
        await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
        await adminPool.end().catch(() => {});
      }
    }, 30_000);

    beforeEach(async () => {
      await db.query(
        'TRUNCATE plugin_oauth_states, external_connectors, auth_sessions, workspaces, users CASCADE',
      );
    });

    it('enforces concurrent single-use state replay atomically across Promise.all (1 succeeds, 1 fails OAUTH_STATE_INVALID)', async () => {
      const userId = await createUser(db, 'replay-user');
      const sessionId = await createSession(db, userId);
      const engine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: 'https://app.example.com',
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const started = await engine.startAuthorization({
        pluginId: 'demo_plugin',
        connectorId: null,
        workspaceMode: 'personal',
        workspaceId: null,
        userId,
        sessionId,
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: 'https://idp.example.com',
        authConfigHash: 'a'.repeat(64),
        authConfigVersion: 1,
      });
      const state = new URL(started.authorizationUrl).searchParams.get('state')!;
      const browserCookieToken = extractCookieToken(started.setCookieHeader);

      const results = await Promise.allSettled([
        engine.consumeCallback({
          userId,
          sessionId,
          code: 'auth-code-1',
          state,
          browserCookieToken,
          issValues: ['https://idp.example.com'],
          callbackRoute: { kind: 'shared' },
        }),
        engine.consumeCallback({
          userId,
          sessionId,
          code: 'auth-code-1',
          state,
          browserCookieToken,
          issValues: ['https://idp.example.com'],
          callbackRoute: { kind: 'shared' },
        }),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        status: 400,
        code: 'OAUTH_STATE_INVALID',
      });
    });

    it('rejects cross-user, cross-session, revoked session, and wrong/missing browser cookie WITHOUT burning victim pending state', async () => {
      const victimId = await createUser(db, 'victim');
      const victimSessionId = await createSession(db, victimId);
      const otherSessionId = await createSession(db, victimId);
      const attackerId = await createUser(db, 'attacker');
      const attackerSessionId = await createSession(db, attackerId);
      const revokedSessionId = await createSession(db, victimId, { revoked: true });

      const engine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: 'https://app.example.com',
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const started = await engine.startAuthorization({
        pluginId: 'demo_plugin',
        connectorId: null,
        workspaceMode: 'personal',
        workspaceId: null,
        userId: victimId,
        sessionId: victimSessionId,
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: 'https://idp.example.com',
        authConfigHash: 'a'.repeat(64),
        authConfigVersion: 1,
      });
      const state = new URL(started.authorizationUrl).searchParams.get('state')!;
      const victimCookie = extractCookieToken(started.setCookieHeader);
      const wrongCookie = 'Z'.repeat(43);

      // 1. Cross-user attempt
      await expect(
        engine.consumeCallback({
          userId: attackerId,
          sessionId: attackerSessionId,
          code: 'c',
          state,
          browserCookieToken: victimCookie,
          issValues: ['https://idp.example.com'],
          callbackRoute: { kind: 'shared' },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'OAUTH_STATE_INVALID' });

      // 2. Cross-session attempt (same user, different session)
      await expect(
        engine.consumeCallback({
          userId: victimId,
          sessionId: otherSessionId,
          code: 'c',
          state,
          browserCookieToken: victimCookie,
          issValues: ['https://idp.example.com'],
          callbackRoute: { kind: 'shared' },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'OAUTH_STATE_INVALID' });

      // 3. Wrong browser cookie and missing browser cookie
      await expect(
        engine.consumeCallback({
          userId: victimId,
          sessionId: victimSessionId,
          code: 'c',
          state,
          browserCookieToken: wrongCookie,
          issValues: ['https://idp.example.com'],
          callbackRoute: { kind: 'shared' },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'OAUTH_STATE_INVALID' });

      await expect(
        engine.consumeCallback({
          userId: victimId,
          sessionId: victimSessionId,
          code: 'c',
          state,
          browserCookieToken: null,
          issValues: ['https://idp.example.com'],
          callbackRoute: { kind: 'shared' },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'OAUTH_STATE_INVALID' });

      // 4. Revoked session on createState fails with 401 INVALID_SESSION
      await expect(
        engine.startAuthorization({
          pluginId: 'demo_plugin',
          connectorId: null,
          workspaceMode: 'personal',
          workspaceId: null,
          userId: victimId,
          sessionId: revokedSessionId,
          authorizationUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          clientId: 'client-1',
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: 'https://idp.example.com',
          authConfigHash: 'a'.repeat(64),
          authConfigVersion: 1,
        }),
      ).rejects.toMatchObject({ status: 401, code: 'INVALID_SESSION' });

      // 5. Revoked session on consumeState does NOT consume state
      const victimStateOnRevoked = await stateRepo.createState({
        stateHash: computeSha256Hex('revoked-check-state'),
        pluginId: 'demo_plugin',
        connectorId: null,
        workspaceMode: 'personal',
        workspaceId: null,
        userId: victimId,
        sessionId: otherSessionId,
        codeVerifier: 'v'.repeat(43),
        browserBindingHash: computeSha256Hex(victimCookie),
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: 'https://idp.example.com',
        redirectUri: 'https://app.example.com/connections/callback',
        authConfigHash: 'a'.repeat(64),
        authConfigVersion: 1,
        returnTo: null,
        expiresAt: new Date(Date.now() + 600_000),
      });
      await db.query('UPDATE auth_sessions SET revoked_at = now() WHERE id = $1', [otherSessionId]);
      expect(
        await stateRepo.consumeState({
          stateHash: victimStateOnRevoked.state_hash,
          userId: victimId,
          sessionId: otherSessionId,
          browserBindingHash: computeSha256Hex(victimCookie),
        }),
      ).toBeNull();
      const stillPresent = await db.query(
        'SELECT 1 FROM plugin_oauth_states WHERE state_hash = $1',
        [victimStateOnRevoked.state_hash],
      );
      expect(stillPresent.rowCount).toBe(1);

      // 6. Victim's legitimate callback STILL succeeds after all poisoned attempts!
      const verified = await engine.consumeCallback({
        userId: victimId,
        sessionId: victimSessionId,
        code: 'c',
        state,
        browserCookieToken: victimCookie,
        issValues: ['https://idp.example.com'],
        callbackRoute: { kind: 'shared' },
      });
      expect(verified.state.user_id).toBe(victimId);
    });

    it('P3-01: rejects disabled users (even with active unrevoked session) in both createState and consumeState without burning pending state', async () => {
      const userId = await createUser(db, 'disabled-user');
      const sessionId = await createSession(db, userId);

      const engine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: 'https://app.example.com',
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const started = await engine.startAuthorization({
        pluginId: 'demo_plugin',
        connectorId: null,
        workspaceMode: 'personal',
        workspaceId: null,
        userId,
        sessionId,
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: 'https://idp.example.com',
        authConfigHash: 'a'.repeat(64),
        authConfigVersion: 1,
      });
      const pendingState = new URL(started.authorizationUrl).searchParams.get('state')!;
      const browserCookieToken = extractCookieToken(started.setCookieHeader);
      const stateHash = computeSha256Hex(pendingState);
      const browserBindingHash = computeSha256Hex(browserCookieToken);

      // Disable user WITHOUT revoking auth_sessions row
      await db.query("UPDATE users SET status = 'disabled' WHERE id = $1", [userId]);

      // 1. createState / startAuthorization fails closed with 401 INVALID_SESSION
      await expect(
        engine.startAuthorization({
          pluginId: 'demo_plugin',
          connectorId: null,
          workspaceMode: 'personal',
          workspaceId: null,
          userId,
          sessionId,
          authorizationUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          clientId: 'client-1',
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: 'https://idp.example.com',
          authConfigHash: 'a'.repeat(64),
          authConfigVersion: 1,
        }),
      ).rejects.toMatchObject({ status: 401, code: 'INVALID_SESSION', requestSent: false });

      // 2. consumeState returns null WITHOUT burning the existing pending state row
      expect(
        await stateRepo.consumeState({
          stateHash,
          userId,
          sessionId,
          browserBindingHash,
        }),
      ).toBeNull();

      await expect(
        engine.consumeCallback({
          userId,
          sessionId,
          code: 'c',
          state: pendingState,
          browserCookieToken,
          issValues: ['https://idp.example.com'],
          callbackRoute: { kind: 'shared' },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'OAUTH_STATE_INVALID', requestSent: false });

      const stillPresent = await db.query(
        'SELECT 1 FROM plugin_oauth_states WHERE state_hash = $1',
        [stateHash],
      );
      expect(stillPresent.rowCount).toBe(1);
    });

    it('burns pending state in PostgreSQL when mix-up iss mismatch or wrong dedicated route occurs so replay fails', async () => {
      const userId = await createUser(db, 'mixup-user');
      const sessionId = await createSession(db, userId);
      const { workspaceId, connectorId } = await createOrgConnector(db, userId, 'mixup_srv');

      const engine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: 'https://app.example.com',
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      // Case A: rfc9207_iss mismatch burns row in PG
      const sharedStart = await engine.startAuthorization({
        pluginId: 'demo_plugin',
        connectorId: null,
        workspaceMode: 'personal',
        workspaceId: null,
        userId,
        sessionId,
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: 'https://idp.example.com',
        authConfigHash: 'a'.repeat(64),
        authConfigVersion: 1,
      });
      const sharedState = new URL(sharedStart.authorizationUrl).searchParams.get('state')!;
      const sharedCookie = extractCookieToken(sharedStart.setCookieHeader);

      await expect(
        engine.consumeCallback({
          userId,
          sessionId,
          code: 'c',
          state: sharedState,
          browserCookieToken: sharedCookie,
          issValues: ['https://evil-idp.example.com'],
          callbackRoute: { kind: 'shared' },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'OAUTH_ISSUER_MISMATCH' });

      // Replay with fixed iss MUST fail OAUTH_STATE_INVALID because row was burned
      await expect(
        engine.consumeCallback({
          userId,
          sessionId,
          code: 'c',
          state: sharedState,
          browserCookieToken: sharedCookie,
          issValues: ['https://idp.example.com'],
          callbackRoute: { kind: 'shared' },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'OAUTH_STATE_INVALID' });

      // Case B: wrong dedicated route burns row in PG
      const dedStart = await engine.startAuthorization({
        pluginId: 'external',
        connectorId,
        workspaceMode: 'organization',
        workspaceId,
        userId,
        sessionId,
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        issuerVerificationMode: 'dedicated_redirect_uri',
        expectedIssuer: 'https://idp.example.com',
        authConfigHash: 'a'.repeat(64),
        authConfigVersion: 1,
      });
      const dedState = new URL(dedStart.authorizationUrl).searchParams.get('state')!;
      const dedCookie = extractCookieToken(dedStart.setCookieHeader);

      await expect(
        engine.consumeCallback({
          userId,
          sessionId,
          code: 'c',
          state: dedState,
          browserCookieToken: dedCookie,
          issValues: [],
          callbackRoute: {
            kind: 'external_dedicated',
            connectorId,
            issuerKey: 'ffffffffffffffff',
          },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'OAUTH_CALLBACK_ROUTE_MISMATCH' });

      await expect(
        engine.consumeCallback({
          userId,
          sessionId,
          code: 'c',
          state: dedState,
          browserCookieToken: dedCookie,
          issValues: [],
          callbackRoute: {
            kind: 'external_dedicated',
            connectorId,
            issuerKey: dedStart.issuerKey,
          },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'OAUTH_STATE_INVALID' });
    });

    it('enforces owner_check, bounded 5-state cap per user+plugin+connector, multi-tab hasOtherPendingStates, and pruneExpired', async () => {
      const userId = await createUser(db, 'multitab-user');
      const sessionId = await createSession(db, userId);
      const { workspaceId, connectorId } = await createOrgConnector(db, userId, 'tab_srv');

      const engine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: 'https://app.example.com',
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      // Create 6 open states for the same native plugin -> oldest is evicted, 5 remain
      const nativeStates: Array<{ state: string; cookie: string }> = [];
      for (let i = 0; i < 6; i++) {
        const started = await engine.startAuthorization({
          pluginId: 'demo_plugin',
          connectorId: null,
          workspaceMode: 'personal',
          workspaceId: null,
          userId,
          sessionId,
          authorizationUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          clientId: 'client-1',
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: 'https://idp.example.com',
          authConfigHash: 'a'.repeat(64),
          authConfigVersion: 1,
          existingBrowserCookie: i === 0 ? null : nativeStates[0]!.cookie,
        });
        nativeStates.push({
          state: new URL(started.authorizationUrl).searchParams.get('state')!,
          cookie: extractCookieToken(started.setCookieHeader),
        });
      }

      const countRes = await db.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM plugin_oauth_states WHERE user_id = $1 AND plugin_id = 'demo_plugin'`,
        [userId],
      );
      expect(Number(countRes.rows[0]!.count)).toBe(5);

      // Oldest (index 0) was evicted
      await expect(
        engine.consumeCallback({
          userId,
          sessionId,
          code: 'c',
          state: nativeStates[0]!.state,
          browserCookieToken: nativeStates[0]!.cookie,
          issValues: ['https://idp.example.com'],
          callbackRoute: { kind: 'shared' },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'OAUTH_STATE_INVALID' });

      // Add an external connector row sharing the same browser cookie
      const extStart = await engine.startAuthorization({
        pluginId: 'external',
        connectorId,
        workspaceMode: 'organization',
        workspaceId,
        userId,
        sessionId,
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        issuerVerificationMode: 'dedicated_redirect_uri',
        expectedIssuer: 'https://idp.example.com',
        authConfigHash: 'a'.repeat(64),
        authConfigVersion: 1,
        existingBrowserCookie: nativeStates[0]!.cookie,
      });
      const extState = new URL(extStart.authorizationUrl).searchParams.get('state')!;

      // Consume external state while native states 1..5 remain -> clearCookieHeader MUST be null
      const extVerified = await engine.consumeCallback({
        userId,
        sessionId,
        code: 'c',
        state: extState,
        browserCookieToken: nativeStates[0]!.cookie,
        issValues: [],
        callbackRoute: {
          kind: 'external_dedicated',
          connectorId,
          issuerKey: extStart.issuerKey,
        },
      });
      expect(extVerified.clearCookieHeader).toBeNull();
      expect(extVerified.state.plugin_id).toBe('external');
      expect(extVerified.state.connector_id).toBe(connectorId);

      // Consume remaining 5 native states: first 4 retain cookie, 5th clears cookie
      for (let i = 1; i <= 5; i++) {
        const res = await engine.consumeCallback({
          userId,
          sessionId,
          code: 'c',
          state: nativeStates[i]!.state,
          browserCookieToken: nativeStates[0]!.cookie,
          issValues: ['https://idp.example.com'],
          callbackRoute: { kind: 'shared' },
        });
        if (i < 5) {
          expect(res.clearCookieHeader).toBeNull();
        } else {
          expect(res.clearCookieHeader).toContain('Max-Age=0');
        }
      }

      // Verify pruneExpired removes expired rows
      const now = Date.now();
      await stateRepo.createState(
        {
          stateHash: computeSha256Hex('exp-state'),
          pluginId: 'demo_plugin',
          connectorId: null,
          workspaceMode: 'personal',
          workspaceId: null,
          userId,
          sessionId,
          codeVerifier: 'v'.repeat(43),
          browserBindingHash: computeSha256Hex(nativeStates[0]!.cookie),
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: 'https://idp.example.com',
          redirectUri: 'https://app.example.com/connections/callback',
          authConfigHash: 'a'.repeat(64),
          authConfigVersion: 1,
          returnTo: null,
          expiresAt: new Date(now + 1000),
        },
        now,
      );
      expect(await stateRepo.pruneExpired(now + 2000)).toBe(1);
    });

    it('runs end-to-end startAuthorization -> consumeCallback -> exchangeAuthorizationCode against loopback OAuth server', async () => {
      const userId = await createUser(db, 'e2e-user');
      const sessionId = await createSession(db, userId);
      const { workspaceId, connectorId } = await createOrgConnector(db, userId, 'e2e_srv');

      let expectedChallenge = '';
      const server = await startLoopbackServer((_req, res, bodyText) => {
        const form = new URLSearchParams(bodyText);
        const verifier = form.get('code_verifier') ?? '';
        const computed = createHash('sha256').update(verifier, 'ascii').digest('base64url');
        if (computed !== expectedChallenge || form.get('code') !== 'e2e-code') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'e2e-access-token',
            token_type: 'Bearer',
            refresh_token: 'e2e-refresh-token',
            expires_in: 3600,
          }),
        );
      });

      try {
        const engine = new PluginOAuthEngine({
          stateRepo,
          httpClient,
          appBaseUrl: 'http://127.0.0.1:5174',
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });

        const started = await engine.startAuthorization({
          pluginId: 'external',
          connectorId,
          workspaceMode: 'organization',
          workspaceId,
          userId,
          sessionId,
          authorizationUrl: `${server.baseUrl}/authorize`,
          tokenUrl: `${server.baseUrl}/token`,
          clientId: 'e2e-client',
          scopes: ['read'],
          issuerVerificationMode: 'dedicated_redirect_uri',
          expectedIssuer: server.baseUrl,
          authConfigHash: 'a'.repeat(64),
          authConfigVersion: 1,
          returnTo: '/settings#external-connectors',
        });

        const authUrl = new URL(started.authorizationUrl);
        expectedChallenge = authUrl.searchParams.get('code_challenge')!;
        const state = authUrl.searchParams.get('state')!;
        const browserCookie = extractCookieToken(started.setCookieHeader);

        const verified = await engine.consumeCallback({
          userId,
          sessionId,
          code: 'e2e-code',
          state,
          browserCookieToken: browserCookie,
          issValues: [],
          callbackRoute: {
            kind: 'external_dedicated',
            connectorId,
            issuerKey: started.issuerKey,
          },
        });
        expect(verified.state.return_to).toBe('/settings#external-connectors');

        const tokenRes = await engine.exchangeAuthorizationCode({
          verifiedState: verified.state,
          code: 'e2e-code',
          tokenUrl: `${server.baseUrl}/token`,
          clientId: 'e2e-client',
          clientSecret: 'e2e-secret',
          tokenEndpointAuthMethod: 'client_secret_basic',
          signal: AbortSignal.timeout(3000),
        });
        expect(tokenRes.accessToken).toBe('e2e-access-token');
        expect(tokenRes.refreshToken).toBe('e2e-refresh-token');
        expect(tokenRes.expiresIn).toBe(3600);
      } finally {
        await server.close();
      }
    });
  },
);
