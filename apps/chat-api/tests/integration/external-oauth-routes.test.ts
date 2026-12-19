import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import request from 'supertest';
import {
  McpSessionManager,
  SafeHttpClient,
  decryptCredentials,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import { createApp } from '../../src/app.js';
import { generateAccessToken } from '../../src/auth/jwt.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { ExternalConnectorRepo } from '../../src/db/repositories/external-connector-repo.js';
import { PluginOAuthStateRepo } from '../../src/db/repositories/plugin-oauth-state-repo.js';
import { SessionRepo } from '../../src/db/repositories/session-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { ExternalCredentialVault } from '../../src/services/external/credentials.js';
import { ExternalConnectorHost } from '../../src/services/external/host.js';
import type { ConnectorActor } from '../../src/services/external/policy.js';
import { PluginOAuthEngine, computeSha256Hex } from '../../src/services/plugins/oauth-engine.js';
import { LeaseTokenManager } from '../../src/services/plugins/token-manager.js';

const MIGRATE_SCRIPT = fileURLToPath(new URL('../../../../db/v3/migrate.mjs', import.meta.url));
const JWT_SECRET = 'pg16-external-oauth-routes-jwt-secret';
const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const APP_BASE_URL = 'http://127.0.0.1:5174';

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

async function createUserWithSession(
  db: pg.Pool,
  sessionRepo: SessionRepo,
  label: string,
): Promise<{ userId: string; sessionId: string; token: string }> {
  const email = `${label}-${randomUUID()}@example.test`;
  const res = await db.query<{ id: string }>(
    `INSERT INTO users (email, name, password, role, status, email_verified)
     VALUES ($1, $2, 'pbkdf2_sha256$1$00$00', 'member', 'active', true)
     RETURNING id`,
    [email, label],
  );
  const userId = res.rows[0]!.id;
  const createdSession = await sessionRepo.create(userId, 'vitest-agent');
  const { accessToken } = generateAccessToken(
    { id: userId, email, name: label, role: 'member', status: 'active' },
    JWT_SECRET,
    createdSession.sessionId,
  );
  return { userId, sessionId: createdSession.sessionId, token: accessToken };
}

async function startLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse, bodyText: string) => void | Promise<void>,
): Promise<{ baseUrl: string; host: string; close: () => Promise<void> }> {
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
    host: `127.0.0.1:${port}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe.skipIf(!process.env.DATABASE_URL)(
  'Task 4C-1 integration: External OAuth2 routes, C-03 TOCTOU, scopes-only invalidation, org privacy & reactive 401 zero-write-replay (PG16)',
  () => {
    let adminPool: pg.Pool;
    let dbName: string;
    let dbUrl: string;
    let db: pg.Pool;
    let sessionRepo: SessionRepo;
    let workspaceRepo: WorkspaceRepo;
    let connectorRepo: ExternalConnectorRepo;
    let vault: ExternalCredentialVault;
    let stateRepo: PluginOAuthStateRepo;
    let credRepo: CredentialRepo;
    const cleanups: Array<() => Promise<void>> = [];

    beforeAll(async () => {
      const rawUrl = process.env.DATABASE_URL!;
      dbName = `ext_oauth_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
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

      db = new pg.Pool({ connectionString: dbUrl, max: 10 });
      db.on('error', () => {});
      sessionRepo = new SessionRepo(db);
      workspaceRepo = new WorkspaceRepo(db);
      connectorRepo = new ExternalConnectorRepo(db, {
        encryptionKey: ENCRYPTION_KEY,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      vault = new ExternalCredentialVault(db, ENCRYPTION_KEY);
      stateRepo = new PluginOAuthStateRepo(db);
      credRepo = new CredentialRepo(db, ENCRYPTION_KEY);
    }, 60_000);

    afterAll(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()!().catch(() => {});
      }
      await db?.end().catch(() => {});
      if (adminPool) {
        await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
        await adminPool.end().catch(() => {});
      }
    }, 30_000);

    beforeEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()!();
      }
      await db.query(
        'TRUNCATE plugin_oauth_states, external_connector_audit_log, external_connector_credentials, external_connector_tools, external_connectors, workspaces, auth_sessions, users CASCADE',
      );
    });

    it('1. Full start -> loopback PKCE S256 -> callback (rfc9207_iss & dedicated_redirect_uri) -> upsertOAuthGrantFromCallback -> ExternalConnectorHost auto-refresh on expired token', async () => {
      let tokenExchangeCalls = 0;
      let refreshCalls = 0;
      let resourceCalls = 0;
      let lastVerifier = '';

      const server = await startLoopbackServer((req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const form = new URLSearchParams(bodyText);
          const grantType = form.get('grant_type');
          if (grantType === 'authorization_code') {
            tokenExchangeCalls++;
            lastVerifier = form.get('code_verifier') ?? '';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'pg16-initial-at',
                token_type: 'Bearer',
                refresh_token: 'pg16-rt-1',
                expires_in: 1, // near expiry -> triggers pre-dispatch refresh in LeaseTokenManager
                scope: 'read:orders',
              }),
            );
            return;
          }
          if (grantType === 'refresh_token') {
            refreshCalls++;
            expect(form.get('refresh_token')).toBe('pg16-rt-1');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'pg16-refreshed-at',
                token_type: 'Bearer',
                refresh_token: 'pg16-rt-2',
                expires_in: 3600,
              }),
            );
            return;
          }
        }
        if (req.url === '/api/orders' && req.method === 'GET') {
          resourceCalls++;
          expect(req.headers.authorization).toBe('Bearer pg16-refreshed-at');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ orders: [101, 102] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const tokenManager = new LeaseTokenManager({
        externalVault: vault,
        credentialRepo: credRepo,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          tokenManager,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const owner = await createUserWithSession(db, sessionRepo, 'oauth-owner');

      // --- A. rfc9207_iss confidential flow ---
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'orders_api',
          displayName: 'Orders API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/api`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'orders-client',
            scopes: ['read:orders'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'client_secret_post',
            rotatingRefreshTokens: true,
          },
        });
      expect(created.status).toBe(201);
      const connectorId = created.body.connector.id as string;

      await request(app)
        .put(`/api/external-connectors/${connectorId}/credential`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ credentialKind: 'client_secret', secretPayload: { clientSecret: 'orders-cs-1' } })
        .expect(200);

      const started = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: {
            authorizeHost: server.host,
            tokenHost: server.host,
            resourceHost: server.host,
          },
        });
      expect(started.status).toBe(200);
      const authUrl = new URL(started.body.authorizationUrl);
      const state = authUrl.searchParams.get('state')!;
      const challenge = authUrl.searchParams.get('code_challenge')!;
      const cookie = (started.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      const cb = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', cookie)
        .send({ code: 'pg16-code-1', state, issValues: [server.baseUrl] });
      expect(cb.status).toBe(200);
      expect(cb.body).toMatchObject({ ok: true, status: 'active', connectorId });
      expect(tokenExchangeCalls).toBe(1);
      expect(createHash('sha256').update(lastVerifier, 'ascii').digest('base64url')).toBe(challenge);

      // Register and approve a GET tool, then invoke via ExternalConnectorHost -> auto-refreshes expired token via LeaseTokenManager!
      const actor: ConnectorActor = { userId: owner.userId, workspaceMode: 'personal', workspaceId: null };
      const synced = await connectorRepo.syncDiscoveredTools(actor, connectorId, [
        {
          toolKey: 'list_orders',
          title: 'List Orders',
          description: 'Lists orders',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { statusCode: { type: 'number' }, deliveryState: { type: 'string' }, data: {} } },
          transportSpec: { driverType: 'openapi_rest', baseUrl: `${server.baseUrl}/api`, method: 'GET', pathTemplate: '/orders', parameters: [] },
          httpMethod: 'GET',
        },
      ]);
      await connectorRepo.approveToolPolicy(actor, connectorId, 'list_orders', {
        expectedDefinitionHash: synced.tools[0]!.definitionHash,
        expectedPolicyVersion: synced.policyVersion,
        sideEffect: 'read',
        riskLevel: 'low',
      });

      const host = new ExternalConnectorHost({
        connectorRepo,
        vault,
        isEnabled: () => true,
        isOAuthEnabled: () => true,
        tokenManager,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const runtime = await host.resolveRuntime({
        userId: owner.userId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        phase: 'execution',
      });
      expect(runtime).not.toBeNull();
      const bindingKey = `ext:${connectorId}`;
      const adapter = await runtime!.createAdapter(bindingKey, {
        userId: owner.userId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        binding: runtime!.bindings[bindingKey],
        stepPolicy: {
          pluginId: 'external',
          toolName: 'ext.orders_api.list_orders',
          bindingKey,
          approvedDefinitionHash: synced.tools[0]!.definitionHash,
          sideEffect: 'read',
          riskLevel: 'low',
          requiresApproval: false,
        },
      });
      const out = (await adapter.execute('ext.orders_api.list_orders', {}, { signal: AbortSignal.timeout(5000) })) as any;
      expect(out.statusCode).toBe(200);
      expect(out.data).toEqual({ orders: [101, 102] });
      expect(refreshCalls).toBe(1);
      expect(resourceCalls).toBe(1);

      // --- B. dedicated_redirect_uri public PKCE flow ---
      const dedCreated = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'orders_ded',
          displayName: 'Orders Dedicated',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/api`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'orders-pub-client',
            scopes: ['read:orders'],
            issuerVerificationMode: 'dedicated_redirect_uri',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        });
      expect(dedCreated.status).toBe(201);
      const dedId = dedCreated.body.connector.id as string;
      const dedIssuerKey = dedCreated.body.connector.authSummary.oauthMeta.issuerKey as string;

      const dedStart = await request(app)
        .post(`/api/connections/external/${dedId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: {
            authorizeHost: server.host,
            tokenHost: server.host,
            resourceHost: server.host,
          },
        });
      expect(dedStart.status).toBe(200);
      const dedState = new URL(dedStart.body.authorizationUrl).searchParams.get('state')!;
      const dedCookie = (dedStart.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      const dedCb = await request(app)
        .post(`/api/connections/external/${dedId}/${dedIssuerKey}/callback`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', dedCookie)
        .send({ code: 'pg16-ded-code', state: dedState, issValues: [] });
      expect(dedCb.status).toBe(200);
      expect(dedCb.body.ok).toBe(true);
      expect(tokenExchangeCalls).toBe(2);
    });

    it('2. C-03 config-drift TOCTOU before AND mid-callback rejects 409 CONNECTOR_CONFIG_CHANGED without storing grant', async () => {
      let idpHits = 0;
      let onTokenExchange: (() => Promise<void>) | null = null;
      const server = await startLoopbackServer(async (req, res) => {
        if (req.url === '/token' && req.method === 'POST') {
          idpHits++;
          if (onTokenExchange) {
            await onTokenExchange();
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'drifted-at', token_type: 'Bearer', refresh_token: 'drifted-rt', expires_in: 3600 }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const owner = await createUserWithSession(db, sessionRepo, 'drift-owner');
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'drift_api',
          displayName: 'Drift API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'drift-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        });
      expect(created.status).toBe(201);
      const connectorId = created.body.connector.id as string;

      // Case A: Drift BEFORE token exchange -> 0 IdP hits, 409
      const s1 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } });
      const st1 = new URL(s1.body.authorizationUrl).searchParams.get('state')!;
      const ck1 = (s1.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      await request(app)
        .patch(`/api/external-connectors/${connectorId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ baseUrl: `${server.baseUrl}/v2` })
        .expect(200);

      const cbBefore = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', ck1)
        .send({ code: 'c1', state: st1, issValues: [server.baseUrl] });
      expect(cbBefore.status).toBe(409);
      expect(cbBefore.body.code).toBe('CONNECTOR_CONFIG_CHANGED');
      expect(idpHits).toBe(0);

      // Case B: Drift MID-EXCHANGE (inside /token handler before upsertOAuthGrantFromCallback) -> 409, grant NOT stored!
      const s2 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } });
      const st2 = new URL(s2.body.authorizationUrl).searchParams.get('state')!;
      const ck2 = (s2.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      onTokenExchange = async () => {
        await connectorRepo.updateConnectorConfig(
          { userId: owner.userId, workspaceMode: 'personal', workspaceId: null },
          connectorId,
          { baseUrl: `${server.baseUrl}/v3` },
        );
      };

      const cbMid = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', ck2)
        .send({ code: 'c2', state: st2, issValues: [server.baseUrl] });
      expect(cbMid.status).toBe(409);
      expect(cbMid.body.code).toBe('CONNECTOR_CONFIG_CHANGED');
      expect(idpHits).toBe(1);

      const credRows = await db.query(
        `SELECT id FROM external_connector_credentials WHERE connector_id = $1`,
        [connectorId],
      );
      expect(credRows.rowCount).toBe(0);
    });

    it('3. Spec §5.2.3 scopes-only invalidation preserves active client_secret with updated hash, while clientId/tokenUrl change invalidates ALL including client_secret', async () => {
      const owner = await createUserWithSession(db, sessionRepo, 'scopes-owner');
      const actor: ConnectorActor = { userId: owner.userId, workspaceMode: 'personal', workspaceId: null };

      const conn = await connectorRepo.createConnector(actor, {
        slug: 'scopes_api',
        displayName: 'Scopes API',
        driverType: 'openapi_rest',
        baseUrl: 'https://api.example.com/v1',
        authType: 'oauth2_pkce',
        authConfig: {
          authorizationUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          clientId: 'client-scopes-1',
          scopes: ['read'],
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: 'https://idp.example.com',
          tokenEndpointAuthMethod: 'client_secret_post',
          rotatingRefreshTokens: true,
        },
      });

      const cs = await vault.upsertSecret(actor, {
        connectorId: conn.id,
        credentialKind: 'client_secret',
        secretPayload: { clientSecret: 'cs-preserve-me' },
      });
      const grant = await vault.upsertOAuthGrantFromCallback({
        actor,
        connectorId: conn.id,
        secretPayload: { accessToken: 'at-1', refreshToken: 'rt-1', tokenType: 'Bearer' },
        tokenExpiresAt: new Date(Date.now() + 3600_000),
        expectedAuthConfigVersion: conn.authConfigVersion,
        expectedAuthConfigHash: conn.authConfigHash,
        expectedEndpointOrigin: conn.endpointOrigin,
        expectedGrantIdentityVersion: 0,
      });

      // Change ONLY scopes -> shared_secret becomes reconnect_required (wiped), client_secret stays active with rebound hash!
      const updatedScopes = await connectorRepo.updateConnectorConfig(actor, conn.id, {
        authConfig: {
          ...conn.authConfig,
          scopes: ['read', 'write'],
        },
      });
      expect(updatedScopes.authConfigVersion).toBe(2);
      expect(updatedScopes.authConfigHash).not.toBe(conn.authConfigHash);

      const rowsAfterScopes = await db.query<{
        id: string;
        credential_kind: string;
        status: string;
        encrypted_secret: string | null;
        bound_auth_config_hash: string;
        identity_version: number;
      }>(
        `SELECT id, credential_kind, status, encrypted_secret, bound_auth_config_hash, identity_version
         FROM external_connector_credentials
         WHERE connector_id = $1`,
        [conn.id],
      );
      const csRow = rowsAfterScopes.rows.find((r) => r.id === cs.id)!;
      const grantRow = rowsAfterScopes.rows.find((r) => r.id === grant.id)!;
      expect(csRow.status).toBe('active');
      expect(csRow.encrypted_secret).not.toBeNull();
      expect(csRow.bound_auth_config_hash).toBe(updatedScopes.authConfigHash);
      expect(grantRow.status).toBe('reconnect_required');
      expect(grantRow.encrypted_secret).toBeNull();
      expect(grantRow.identity_version).toBe(2);
      expect(await vault.hasActiveClientSecret(actor, conn.id)).toBe(true);

      // Now change clientId -> FULL invalidation including client_secret!
      await connectorRepo.updateConnectorConfig(actor, conn.id, {
        authConfig: {
          ...updatedScopes.authConfig,
          clientId: 'client-scopes-2',
        },
      });
      const csAfterFull = await db.query<{ status: string; encrypted_secret: string | null }>(
        `SELECT status, encrypted_secret FROM external_connector_credentials WHERE id = $1`,
        [cs.id],
      );
      expect(csAfterFull.rows[0]).toEqual({ status: 'reconnect_required', encrypted_secret: null });
      expect(await vault.hasActiveClientSecret(actor, conn.id)).toBe(false);
    });

    it('4. Org Member per_member privacy on PG16: listCredentialsMetadata returns 0 client_secret rows to non-admin Org Member while Admin sees it', async () => {
      const admin = await createUserWithSession(db, sessionRepo, 'priv-admin');
      const member = await createUserWithSession(db, sessionRepo, 'priv-member');
      const org = await workspaceRepo.create(admin.userId, 'Privacy Org', true);
      await db.query(
        `INSERT INTO workspace_members (workspace_id, user_id, role, status)
         VALUES ($1, $2, 'member', 'active')`,
        [org.id, member.userId],
      );

      const adminActor: ConnectorActor = {
        userId: admin.userId,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'admin',
        membershipStatus: 'active',
      };
      const memberActor: ConnectorActor = {
        userId: member.userId,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'member',
        membershipStatus: 'active',
      };

      const conn = await connectorRepo.createConnector(adminActor, {
        slug: 'org_oauth',
        displayName: 'Org OAuth',
        driverType: 'openapi_rest',
        baseUrl: 'https://api.example.com/v1',
        authType: 'oauth2_pkce',
        authOwnership: 'per_member',
        authConfig: {
          authorizationUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          clientId: 'org-client-1',
          scopes: ['read'],
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: 'https://idp.example.com',
          tokenEndpointAuthMethod: 'client_secret_post',
          rotatingRefreshTokens: true,
        },
      });
      await vault.upsertSecret(adminActor, {
        connectorId: conn.id,
        credentialKind: 'client_secret',
        secretPayload: { clientSecret: 'org-top-secret' },
      });

      const memberCreds = await vault.listCredentialsMetadata(memberActor, conn.id);
      expect(memberCreds.filter((c) => c.credentialKind === 'client_secret')).toHaveLength(0);

      const adminCreds = await vault.listCredentialsMetadata(adminActor, conn.id);
      expect(adminCreds.filter((c) => c.credentialKind === 'client_secret')).toHaveLength(1);
    });

    it('5. Reactive 401 zero-write-replay on PG16 + loopback server', async () => {
      let refreshHits = 0;
      let readHits = 0;
      let writeHits = 0;

      const server = await startLoopbackServer((req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const form = new URLSearchParams(bodyText);
          if (form.get('grant_type') === 'refresh_token') {
            refreshHits++;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'pg16-401-refreshed-at',
                token_type: 'Bearer',
                refresh_token: 'pg16-401-rt-2',
                expires_in: 3600,
              }),
            );
            return;
          }
        }
        if (req.url === '/api/items' && req.method === 'GET') {
          readHits++;
          if (req.headers.authorization === 'Bearer pg16-401-stale-at') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'revoked' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === '/api/items' && req.method === 'POST') {
          writeHits++;
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();
      const tokenManager = new LeaseTokenManager({
        externalVault: vault,
        credentialRepo: credRepo,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const owner = await createUserWithSession(db, sessionRepo, 'replay-owner');
      const actor: ConnectorActor = { userId: owner.userId, workspaceMode: 'personal', workspaceId: null };

      const conn = await connectorRepo.createConnector(actor, {
        slug: 'replay_api',
        displayName: 'Replay API',
        driverType: 'openapi_rest',
        baseUrl: `${server.baseUrl}/api`,
        authType: 'oauth2_pkce',
        authConfig: {
          authorizationUrl: `${server.baseUrl}/authorize`,
          tokenUrl: `${server.baseUrl}/token`,
          clientId: 'replay-client',
          scopes: ['read', 'write'],
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: server.baseUrl,
          tokenEndpointAuthMethod: 'none',
          rotatingRefreshTokens: true,
        },
      });
      await vault.upsertOAuthGrantFromCallback({
        actor,
        connectorId: conn.id,
        secretPayload: { accessToken: 'pg16-401-stale-at', refreshToken: 'pg16-401-rt-1', tokenType: 'Bearer' },
        tokenExpiresAt: new Date(Date.now() + 3600_000),
        expectedAuthConfigVersion: conn.authConfigVersion,
        expectedAuthConfigHash: conn.authConfigHash,
        expectedEndpointOrigin: conn.endpointOrigin,
        expectedGrantIdentityVersion: 0,
      });

      const synced = await connectorRepo.syncDiscoveredTools(actor, conn.id, [
        {
          toolKey: 'get_items',
          title: 'Get Items',
          description: 'Reads items',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { statusCode: { type: 'number' }, deliveryState: { type: 'string' }, data: {} } },
          transportSpec: { driverType: 'openapi_rest', baseUrl: `${server.baseUrl}/api`, method: 'GET', pathTemplate: '/items', parameters: [] },
          httpMethod: 'GET',
        },
        {
          toolKey: 'post_item',
          title: 'Post Item',
          description: 'Creates item',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { statusCode: { type: 'number' }, deliveryState: { type: 'string' }, data: {} } },
          transportSpec: { driverType: 'openapi_rest', baseUrl: `${server.baseUrl}/api`, method: 'POST', pathTemplate: '/items', parameters: [] },
          httpMethod: 'POST',
        },
      ]);
      const getTool = synced.tools.find((t) => t.toolKey === 'get_items')!;
      const postTool = synced.tools.find((t) => t.toolKey === 'post_item')!;
      const p1 = await connectorRepo.approveToolPolicy(actor, conn.id, 'get_items', {
        expectedDefinitionHash: getTool.definitionHash,
        expectedPolicyVersion: synced.policyVersion,
        sideEffect: 'read',
        riskLevel: 'low',
      });
      await connectorRepo.approveToolPolicy(actor, conn.id, 'post_item', {
        expectedDefinitionHash: postTool.definitionHash,
        expectedPolicyVersion: p1.policyVersion,
        sideEffect: 'write',
        riskLevel: 'medium',
      });

      const host = new ExternalConnectorHost({
        connectorRepo,
        vault,
        isEnabled: () => true,
        isOAuthEnabled: () => true,
        tokenManager,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const runtime = await host.resolveRuntime({
        userId: owner.userId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        phase: 'execution',
      });
      const bindingKey = `ext:${conn.id}`;

      // GET read 401 -> 1 refresh + retry succeeds!
      const readAdapter = await runtime!.createAdapter(bindingKey, {
        userId: owner.userId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        binding: runtime!.bindings[bindingKey],
        stepPolicy: {
          pluginId: 'external',
          toolName: 'ext.replay_api.get_items',
          bindingKey,
          approvedDefinitionHash: getTool.definitionHash,
          sideEffect: 'read',
          riskLevel: 'low',
          requiresApproval: false,
        },
      });
      const readOut = (await readAdapter.execute('ext.replay_api.get_items', {}, { signal: AbortSignal.timeout(5000) })) as any;
      expect(readOut.statusCode).toBe(200);
      expect(readHits).toBe(2);
      expect(refreshHits).toBe(1);

      // POST write 401 -> ZERO extra refresh, strictly 1 POST hit!
      const writeAdapter = await runtime!.createAdapter(bindingKey, {
        userId: owner.userId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        binding: runtime!.bindings[bindingKey],
        stepPolicy: {
          pluginId: 'external',
          toolName: 'ext.replay_api.post_item',
          bindingKey,
          approvedDefinitionHash: postTool.definitionHash,
          sideEffect: 'write',
          riskLevel: 'medium',
          requiresApproval: true,
        },
      });
      await expect(
        writeAdapter.execute('ext.replay_api.post_item', {}, { signal: AbortSignal.timeout(5000) }),
      ).rejects.toMatchObject({ statusCode: 401 });
      expect(writeHits).toBe(1);
      expect(refreshHits).toBe(1);
    });

    it('P1-02a: shared_secret disconnect mid-token-exchange returns 409 OAUTH_GRANT_SUPERSEDED and keeps revoked v2 in PG16', async () => {
      let releaseReconnectToken: (() => void) | undefined;
      let reconnectTokenEntered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        reconnectTokenEntered = resolve;
      });
      const gatePromise = new Promise<void>((resolve) => {
        releaseReconnectToken = resolve;
      });

      const server = await startLoopbackServer(async (req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const form = new URLSearchParams(bodyText);
          const code = form.get('code');
          if (code === 'code-reconnect') {
            reconnectTokenEntered();
            await gatePromise;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'late-shared-at',
                token_type: 'Bearer',
                refresh_token: 'late-shared-rt',
                expires_in: 3600,
              }),
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: 'initial-shared-at',
              token_type: 'Bearer',
              refresh_token: 'initial-shared-rt',
              expires_in: 3600,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const owner = await createUserWithSession(db, sessionRepo, 'p102a-owner');
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'p102a_api',
          displayName: 'P102A API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p102a-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'client_secret_post',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;

      await request(app)
        .put(`/api/external-connectors/${connectorId}/credential`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ credentialKind: 'client_secret', secretPayload: { clientSecret: 'p102a-cs' } })
        .expect(200);

      // Initial connect -> active v1
      const s1 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const st1 = new URL(s1.body.authorizationUrl).searchParams.get('state')!;
      const ck1 = (s1.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', ck1)
        .send({ code: 'code-init', state: st1, issValues: [server.baseUrl] })
        .expect(200);

      // Start reconnect (binds expected_grant_identity_version = 1)
      const s2 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const st2 = new URL(s2.body.authorizationUrl).searchParams.get('state')!;
      const ck2 = (s2.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      const cbPromise = new Promise<request.Response>((resolve, reject) => {
        request(app)
          .post('/api/connections/oauth/callback')
          .set('Authorization', `Bearer ${owner.token}`)
          .set('Cookie', ck2)
          .send({ code: 'code-reconnect', state: st2, issValues: [server.baseUrl] })
          .end((err, res) => (err ? reject(err) : resolve(res)));
      });

      try {
        await enteredPromise;
        await request(app)
          .delete(`/api/external-connectors/${connectorId}/credential`)
          .set('Authorization', `Bearer ${owner.token}`)
          .set('X-Workspace-Id', 'personal')
          .expect(200);
      } finally {
        releaseReconnectToken?.();
      }

      const cbLate = await cbPromise;
      expect(cbLate.status).toBe(409);
      expect(cbLate.body.code).toBe('OAUTH_GRANT_SUPERSEDED');

      const grantRes = await db.query<{
        status: string;
        identity_version: number;
        encrypted_secret: string | null;
      }>(
        `SELECT status, identity_version, encrypted_secret
         FROM external_connector_credentials
         WHERE connector_id = $1 AND credential_kind = 'shared_secret'`,
        [connectorId],
      );
      expect(grantRes.rows[0]).toEqual({
        status: 'revoked',
        identity_version: 2,
        encrypted_secret: null,
      });

      const csRes = await db.query<{ status: string }>(
        `SELECT status
         FROM external_connector_credentials
         WHERE connector_id = $1 AND credential_kind = 'client_secret'`,
        [connectorId],
      );
      expect(csRes.rows[0]?.status).toBe('active');
    });

    it('P1-02b: per_member member_grant disconnect mid-token-exchange returns 409 OAUTH_GRANT_SUPERSEDED and keeps revoked v2 in PG16', async () => {
      let releaseReconnectToken: (() => void) | undefined;
      let reconnectTokenEntered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        reconnectTokenEntered = resolve;
      });
      const gatePromise = new Promise<void>((resolve) => {
        releaseReconnectToken = resolve;
      });

      const server = await startLoopbackServer(async (req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const code = new URLSearchParams(bodyText).get('code');
          if (code === 'member-reconnect') {
            reconnectTokenEntered();
            await gatePromise;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: `at-${code}`,
              token_type: 'Bearer',
              refresh_token: `rt-${code}`,
              expires_in: 3600,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const admin = await createUserWithSession(db, sessionRepo, 'p102b-admin');
      const member = await createUserWithSession(db, sessionRepo, 'p102b-member');
      const org = await workspaceRepo.create(admin.userId, 'P102B Org', true);
      await db.query(
        `INSERT INTO workspace_members (workspace_id, user_id, role, status)
         VALUES ($1, $2, 'member', 'active')`,
        [org.id, member.userId],
      );

      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', org.id)
        .send({
          slug: 'p102b_org_api',
          displayName: 'P102B Org API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authOwnership: 'per_member',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p102b-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;

      // Member initial connect -> active v1
      const s1 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', org.id)
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const st1 = new URL(s1.body.authorizationUrl).searchParams.get('state')!;
      const ck1 = (s1.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${member.token}`)
        .set('Cookie', ck1)
        .send({ code: 'member-init', state: st1, issValues: [server.baseUrl] })
        .expect(200);

      // Member starts reconnect (v1)
      const s2 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', org.id)
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const st2 = new URL(s2.body.authorizationUrl).searchParams.get('state')!;
      const ck2 = (s2.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      const cbPromise = new Promise<request.Response>((resolve, reject) => {
        request(app)
          .post('/api/connections/oauth/callback')
          .set('Authorization', `Bearer ${member.token}`)
          .set('Cookie', ck2)
          .send({ code: 'member-reconnect', state: st2, issValues: [server.baseUrl] })
          .end((err, res) => (err ? reject(err) : resolve(res)));
      });

      try {
        await enteredPromise;
        await request(app)
          .delete(`/api/external-connectors/${connectorId}/credential`)
          .set('Authorization', `Bearer ${member.token}`)
          .set('X-Workspace-Id', org.id)
          .expect(200);
      } finally {
        releaseReconnectToken?.();
      }

      const cbLate = await cbPromise;
      expect(cbLate.status).toBe(409);
      expect(cbLate.body.code).toBe('OAUTH_GRANT_SUPERSEDED');

      const memberGrantRes = await db.query<{
        status: string;
        identity_version: number;
        encrypted_secret: string | null;
      }>(
        `SELECT status, identity_version, encrypted_secret
         FROM external_connector_credentials
         WHERE connector_id = $1 AND credential_kind = 'member_grant' AND user_id = $2`,
        [connectorId, member.userId],
      );
      expect(memberGrantRes.rows[0]).toEqual({
        status: 'revoked',
        identity_version: 2,
        encrypted_secret: null,
      });
    });

    it('P2-02a: first shared_secret disconnect mid-token-exchange persists revoked v1, returns 409 OAUTH_GRANT_SUPERSEDED, and keeps client_secret active', async () => {
      let releaseFirstToken: (() => void) | undefined;
      let firstTokenEntered!: () => void;
      let tokenExchangeCount = 0;
      const enteredPromise = new Promise<void>((resolve) => {
        firstTokenEntered = resolve;
      });
      const gatePromise = new Promise<void>((resolve) => {
        releaseFirstToken = resolve;
      });

      const server = await startLoopbackServer(async (req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const code = new URLSearchParams(bodyText).get('code');
          if (code === 'code-first-shared') {
            tokenExchangeCount++;
            firstTokenEntered();
            await gatePromise;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'first-shared-at',
                token_type: 'Bearer',
                refresh_token: 'first-shared-rt',
                expires_in: 3600,
              }),
            );
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const owner = await createUserWithSession(db, sessionRepo, 'p202a-owner');
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'p202a_api',
          displayName: 'P202A API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p202a-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'client_secret_post',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;
      const connBindingRes = await db.query<{
        endpoint_origin: string;
        auth_config_hash: string;
      }>(
        `SELECT endpoint_origin, auth_config_hash FROM external_connectors WHERE id = $1`,
        [connectorId],
      );
      const connBinding = connBindingRes.rows[0]!;

      await request(app)
        .put(`/api/external-connectors/${connectorId}/credential`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ credentialKind: 'client_secret', secretPayload: { clientSecret: 'p202a-cs' } })
        .expect(200);

      // First-time connect (no grant row exists yet; expected_grant_identity_version = 0)
      const s1 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const st1 = new URL(s1.body.authorizationUrl).searchParams.get('state')!;
      const ck1 = (s1.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      const cbPromise = new Promise<request.Response>((resolve, reject) => {
        request(app)
          .post('/api/connections/oauth/callback')
          .set('Authorization', `Bearer ${owner.token}`)
          .set('Cookie', ck1)
          .send({ code: 'code-first-shared', state: st1, issValues: [server.baseUrl] })
          .end((err, res) => (err ? reject(err) : resolve(res)));
      });

      const readGrants = () =>
        db.query<{
          user_id: string | null;
          status: string;
          identity_version: number;
          bound_endpoint_origin: string;
          bound_auth_config_hash: string;
          encrypted_secret: string | null;
          token_expires_at: Date | null;
          refresh_state: string;
          refresh_attempt_id: string | null;
          refresh_lease_expires_at: Date | null;
        }>(
          `SELECT user_id, status, identity_version, bound_endpoint_origin, bound_auth_config_hash,
                  encrypted_secret, token_expires_at, refresh_state, refresh_attempt_id, refresh_lease_expires_at
           FROM external_connector_credentials
           WHERE connector_id = $1 AND credential_kind = 'shared_secret'`,
          [connectorId],
        );

      let delRes!: request.Response;
      let preReleaseGrants!: Awaited<ReturnType<typeof readGrants>>;
      try {
        await enteredPromise;
        delRes = await request(app)
          .delete(`/api/external-connectors/${connectorId}/credential`)
          .set('Authorization', `Bearer ${owner.token}`)
          .set('X-Workspace-Id', 'personal');
        preReleaseGrants = await readGrants();
      } finally {
        releaseFirstToken?.();
      }

      const cbLate = await cbPromise;
      const postReleaseGrants = await readGrants();
      const csRes = await db.query<{ status: string; identity_version: number; has_secret: boolean }>(
        `SELECT status, identity_version, encrypted_secret IS NOT NULL AS has_secret
         FROM external_connector_credentials
         WHERE connector_id = $1 AND credential_kind = 'client_secret'`,
        [connectorId],
      );
      const auditRes = await db.query<{
        actor_user_id: string;
        action: string;
        details: Record<string, unknown>;
      }>(
        `SELECT actor_user_id, action, details
         FROM external_connector_audit_log
         WHERE connector_id = $1 AND action = 'credentials_revoked'
         ORDER BY created_at ASC`,
        [connectorId],
      );

      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual({ ok: true, revokedCount: 0 });
      expect(tokenExchangeCount).toBe(1);

      const expectedRevokedRow = {
        user_id: null,
        status: 'revoked',
        identity_version: 1,
        bound_endpoint_origin: connBinding.endpoint_origin,
        bound_auth_config_hash: connBinding.auth_config_hash,
        encrypted_secret: null,
        token_expires_at: null,
        refresh_state: 'idle',
        refresh_attempt_id: null,
        refresh_lease_expires_at: null,
      };
      expect({
        callbackStatus: cbLate.status,
        callbackCode: cbLate.body?.code ?? null,
        preReleaseGrants: preReleaseGrants.rows,
        postReleaseGrants: postReleaseGrants.rows,
        clientSecret: csRes.rows,
      }).toEqual({
        callbackStatus: 409,
        callbackCode: 'OAUTH_GRANT_SUPERSEDED',
        preReleaseGrants: [expectedRevokedRow],
        postReleaseGrants: [expectedRevokedRow],
        clientSecret: [{ status: 'active', identity_version: 1, has_secret: true }],
      });

      expect(auditRes.rows).toEqual([
        {
          actor_user_id: owner.userId,
          action: 'credentials_revoked',
          details: {
            connectorId,
            slug: 'p202a_api',
            ownerType: 'personal',
            workspaceId: null,
            ownerUserId: owner.userId,
            reason: 'api_credential_revoked',
            nextStatus: 'revoked',
            affectedCount: 0,
            createdRevokedRecord: true,
            credentialKinds: ['shared_secret'],
          },
        },
      ]);
      const auditJson = JSON.stringify(auditRes.rows);
      expect(auditJson).not.toContain('first-shared-at');
      expect(auditJson).not.toContain('first-shared-rt');
      expect(auditJson).not.toContain('code-first-shared');
      expect(auditJson).not.toContain(st1);
      expect(auditJson).not.toContain('p202a-cs');
    });

    it('P2-02b: first per_member member_grant disconnect mid-token-exchange persists revoked v1 for member A, returns 409 OAUTH_GRANT_SUPERSEDED, and preserves member B grant and pending state', async () => {
      let releaseFirstToken: (() => void) | undefined;
      let firstTokenEntered!: () => void;
      let memberATokenHits = 0;
      const enteredPromise = new Promise<void>((resolve) => {
        firstTokenEntered = resolve;
      });
      const gatePromise = new Promise<void>((resolve) => {
        releaseFirstToken = resolve;
      });

      const server = await startLoopbackServer(async (req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const code = new URLSearchParams(bodyText).get('code');
          if (code === 'member-a-first') {
            memberATokenHits++;
            firstTokenEntered();
            await gatePromise;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: `at-${code}`,
              token_type: 'Bearer',
              refresh_token: `rt-${code}`,
              expires_in: 3600,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const admin = await createUserWithSession(db, sessionRepo, 'p202b-admin');
      const memberA = await createUserWithSession(db, sessionRepo, 'p202b-member-a');
      const memberB = await createUserWithSession(db, sessionRepo, 'p202b-member-b');
      const org = await workspaceRepo.create(admin.userId, 'P202B Org', true);
      await db.query(
        `INSERT INTO workspace_members (workspace_id, user_id, role, status)
         VALUES ($1, $2, 'member', 'active'), ($1, $3, 'member', 'active')`,
        [org.id, memberA.userId, memberB.userId],
      );

      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', org.id)
        .send({
          slug: 'p202b_org_api',
          displayName: 'P202B Org API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authOwnership: 'per_member',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p202b-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;
      const connBindingRes = await db.query<{
        endpoint_origin: string;
        auth_config_hash: string;
      }>(
        `SELECT endpoint_origin, auth_config_hash FROM external_connectors WHERE id = $1`,
        [connectorId],
      );
      const connBinding = connBindingRes.rows[0]!;

      // Member B: keep a pending v0 state AND establish an active v1 grant before disconnecting member A
      const sBPending = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${memberB.token}`)
        .set('X-Workspace-Id', org.id)
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const stBPending = new URL(sBPending.body.authorizationUrl).searchParams.get('state')!;
      const sBInit = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${memberB.token}`)
        .set('X-Workspace-Id', org.id)
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const stBInit = new URL(sBInit.body.authorizationUrl).searchParams.get('state')!;
      const ckBInit = (sBInit.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${memberB.token}`)
        .set('Cookie', ckBInit)
        .send({ code: 'member-b-init', state: stBInit, issValues: [server.baseUrl] })
        .expect(200);

      const readMemberGrants = (userId: string) =>
        db.query<{
          user_id: string | null;
          status: string;
          identity_version: number;
          bound_endpoint_origin: string;
          bound_auth_config_hash: string;
          encrypted_secret: string | null;
          token_expires_at: Date | null;
          refresh_state: string;
          refresh_attempt_id: string | null;
          refresh_lease_expires_at: Date | null;
        }>(
          `SELECT user_id, status, identity_version, bound_endpoint_origin, bound_auth_config_hash,
                  encrypted_secret, token_expires_at, refresh_state, refresh_attempt_id, refresh_lease_expires_at
           FROM external_connector_credentials
           WHERE connector_id = $1 AND credential_kind = 'member_grant' AND user_id = $2`,
          [connectorId, userId],
        );
      const readMemberBStates = () =>
        db.query<{
          state_hash: string;
          user_id: string;
          expected_grant_identity_version: number | null;
        }>(
          `SELECT state_hash, user_id, expected_grant_identity_version
           FROM plugin_oauth_states
           WHERE plugin_id = 'external' AND connector_id = $1 AND user_id = $2
           ORDER BY state_hash ASC`,
          [connectorId, memberB.userId],
        );

      const memberBGrantBefore = await readMemberGrants(memberB.userId);
      const memberBStatesBefore = await readMemberBStates();
      expect(memberBGrantBefore.rows).toHaveLength(1);
      expect(memberBGrantBefore.rows[0]!.status).toBe('active');
      expect(memberBGrantBefore.rows[0]!.identity_version).toBe(1);
      expect(memberBGrantBefore.rows[0]!.encrypted_secret).not.toBeNull();
      expect(memberBStatesBefore.rows).toHaveLength(1);
      expect(memberBStatesBefore.rows[0]!.expected_grant_identity_version).toBe(0);

      // Member A first-time connect (no grant row exists yet; expected_grant_identity_version = 0)
      const sA = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${memberA.token}`)
        .set('X-Workspace-Id', org.id)
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const stA = new URL(sA.body.authorizationUrl).searchParams.get('state')!;
      const ckA = (sA.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      const cbPromise = new Promise<request.Response>((resolve, reject) => {
        request(app)
          .post('/api/connections/oauth/callback')
          .set('Authorization', `Bearer ${memberA.token}`)
          .set('Cookie', ckA)
          .send({ code: 'member-a-first', state: stA, issValues: [server.baseUrl] })
          .end((err, res) => (err ? reject(err) : resolve(res)));
      });

      let delRes!: request.Response;
      let preReleaseMemberAGrants!: Awaited<ReturnType<typeof readMemberGrants>>;
      try {
        await enteredPromise;
        delRes = await request(app)
          .delete(`/api/external-connectors/${connectorId}/credential`)
          .set('Authorization', `Bearer ${memberA.token}`)
          .set('X-Workspace-Id', org.id);
        preReleaseMemberAGrants = await readMemberGrants(memberA.userId);
      } finally {
        releaseFirstToken?.();
      }

      const cbLate = await cbPromise;
      const postReleaseMemberAGrants = await readMemberGrants(memberA.userId);
      const memberBGrantAfter = await readMemberGrants(memberB.userId);
      const memberBStatesAfter = await readMemberBStates();
      const auditRes = await db.query<{
        actor_user_id: string;
        action: string;
        details: Record<string, unknown>;
      }>(
        `SELECT actor_user_id, action, details
         FROM external_connector_audit_log
         WHERE connector_id = $1 AND action = 'credentials_revoked'
         ORDER BY created_at ASC`,
        [connectorId],
      );

      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual({ ok: true, revokedCount: 0 });
      expect(memberATokenHits).toBe(1);

      const expectedRevokedRow = {
        user_id: memberA.userId,
        status: 'revoked',
        identity_version: 1,
        bound_endpoint_origin: connBinding.endpoint_origin,
        bound_auth_config_hash: connBinding.auth_config_hash,
        encrypted_secret: null,
        token_expires_at: null,
        refresh_state: 'idle',
        refresh_attempt_id: null,
        refresh_lease_expires_at: null,
      };
      expect({
        callbackStatus: cbLate.status,
        callbackCode: cbLate.body?.code ?? null,
        preReleaseMemberAGrants: preReleaseMemberAGrants.rows,
        postReleaseMemberAGrants: postReleaseMemberAGrants.rows,
        memberBGrantAfter: memberBGrantAfter.rows,
        memberBStatesAfter: memberBStatesAfter.rows,
      }).toEqual({
        callbackStatus: 409,
        callbackCode: 'OAUTH_GRANT_SUPERSEDED',
        preReleaseMemberAGrants: [expectedRevokedRow],
        postReleaseMemberAGrants: [expectedRevokedRow],
        memberBGrantAfter: memberBGrantBefore.rows,
        memberBStatesAfter: memberBStatesBefore.rows,
      });

      expect(auditRes.rows).toEqual([
        {
          actor_user_id: memberA.userId,
          action: 'credentials_revoked',
          details: {
            connectorId,
            slug: 'p202b_org_api',
            ownerType: 'organization',
            workspaceId: org.id,
            ownerUserId: null,
            reason: 'api_credential_revoked',
            nextStatus: 'revoked',
            affectedCount: 0,
            createdRevokedRecord: true,
            credentialKinds: ['member_grant'],
            targetUserId: memberA.userId,
          },
        },
      ]);
      const auditJson = JSON.stringify(auditRes.rows);
      expect(auditJson).not.toContain('at-member-a-first');
      expect(auditJson).not.toContain('rt-member-a-first');
      expect(auditJson).not.toContain('member-a-first');
      expect(auditJson).not.toContain(stA);
      expect(auditJson).not.toContain(stBPending);
      expect(auditJson).not.toContain('at-member-b-init');
      expect(auditJson).not.toContain('rt-member-b-init');
      expect(auditJson).not.toContain('member-b-init');
    });

    async function waitForGateOrResponse(
      entered: Promise<void>,
      responsePromise: Promise<request.Response>,
      label: string,
    ): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        entered.then(
          () => {
            if (!settled) {
              settled = true;
              resolve();
            }
          },
          (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          },
        );
        responsePromise.then(
          (res) => {
            if (!settled) {
              settled = true;
              reject(
                new Error(`${label} finished early with status ${res.status} before reaching gate`),
              );
            }
          },
          (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          },
        );
      });
    }

    it('P2-02c: first connect A paused at /token, disconnect commits revoked v1, reconnect B finishes active v2, late A returns 409 without altering B id or ciphertext', async () => {
      let releaseFlowA: (() => void) | undefined;
      let flowAEntered!: () => void;
      let codeAHits = 0;
      let codeBHits = 0;
      const enteredA = new Promise<void>((resolve) => {
        flowAEntered = resolve;
      });
      const gateA = new Promise<void>((resolve) => {
        releaseFlowA = resolve;
      });

      const server = await startLoopbackServer(async (req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const code = new URLSearchParams(bodyText).get('code');
          if (code === 'code-p202c-A') {
            codeAHits++;
            flowAEntered();
            await gateA;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'p202c-token-A',
                token_type: 'Bearer',
                refresh_token: 'p202c-rt-A',
                expires_in: 3600,
              }),
            );
            return;
          }
          if (code === 'code-p202c-B') {
            codeBHits++;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'p202c-token-B',
                token_type: 'Bearer',
                refresh_token: 'p202c-rt-B',
                expires_in: 3600,
              }),
            );
            return;
          }
        }
        if (req.url === '/api/check' && req.method === 'GET') {
          if (req.headers.authorization === 'Bearer p202c-token-B') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const tokenManager = new LeaseTokenManager({
        externalVault: vault,
        credentialRepo: credRepo,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          tokenManager,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const owner = await createUserWithSession(db, sessionRepo, 'p202c-owner');
      const actor: ConnectorActor = {
        userId: owner.userId,
        workspaceMode: 'personal',
        workspaceId: null,
      };
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'p202c_api',
          displayName: 'P202C API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/api`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p202c-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;

      // First connect A (pinned expected_grant_identity_version = 0)
      const sA = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: {
            authorizeHost: server.host,
            tokenHost: server.host,
            resourceHost: server.host,
          },
        })
        .expect(200);
      const stA = new URL(sA.body.authorizationUrl).searchParams.get('state')!;
      const ckA = (sA.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      const cbAPromise = new Promise<request.Response>((resolve, reject) => {
        request(app)
          .post('/api/connections/oauth/callback')
          .set('Authorization', `Bearer ${owner.token}`)
          .set('Cookie', ckA)
          .send({ code: 'code-p202c-A', state: stA, issValues: [server.baseUrl] })
          .end((err, res) => (err ? reject(err) : resolve(res)));
      });

      const readAllCreds = () =>
        db.query<{
          id: string;
          credential_kind: string;
          status: string;
          identity_version: number;
          encrypted_secret: string | null;
        }>(
          `SELECT id, credential_kind, status, identity_version, encrypted_secret
           FROM external_connector_credentials
           WHERE connector_id = $1`,
          [connectorId],
        );

      let delRes!: request.Response;
      let cbB!: request.Response;
      let bRowId = '';
      let bEncryptedSecret = '';
      try {
        await waitForGateOrResponse(enteredA, cbAPromise, 'Callback A');

        delRes = await request(app)
          .delete(`/api/external-connectors/${connectorId}/credential`)
          .set('Authorization', `Bearer ${owner.token}`)
          .set('X-Workspace-Id', 'personal');
        expect(delRes.status).toBe(200);
        expect(delRes.body).toEqual({ ok: true, revokedCount: 0 });

        const afterDel = await readAllCreds();
        expect(afterDel.rows).toHaveLength(1);
        expect(afterDel.rows[0]!.status).toBe('revoked');
        expect(afterDel.rows[0]!.identity_version).toBe(1);
        expect(afterDel.rows[0]!.encrypted_secret).toBeNull();

        // Start & finish fresh reconnect B (pinned expected_grant_identity_version = 1 -> active v2)
        const sB = await request(app)
          .post(`/api/connections/external/${connectorId}/oauth/start`)
          .set('Authorization', `Bearer ${owner.token}`)
          .set('X-Workspace-Id', 'personal')
          .send({
            confirmedHosts: {
              authorizeHost: server.host,
              tokenHost: server.host,
              resourceHost: server.host,
            },
          })
          .expect(200);
        const stB = new URL(sB.body.authorizationUrl).searchParams.get('state')!;
        const ckB = (sB.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

        cbB = await request(app)
          .post('/api/connections/oauth/callback')
          .set('Authorization', `Bearer ${owner.token}`)
          .set('Cookie', ckB)
          .send({ code: 'code-p202c-B', state: stB, issValues: [server.baseUrl] });
        expect(cbB.status).toBe(200);
        expect(cbB.body.status).toBe('active');
        expect(cbB.body.identityVersion).toBe(2);

        const afterB = await readAllCreds();
        expect(afterB.rows).toHaveLength(1);
        const bRow = afterB.rows[0]!;
        expect(bRow.credential_kind).toBe('shared_secret');
        expect(bRow.status).toBe('active');
        expect(bRow.identity_version).toBe(2);
        expect(typeof bRow.encrypted_secret === 'string' && bRow.encrypted_secret.length > 0).toBe(
          true,
        );
        // Keep id and ciphertext strictly in memory for post-A comparison; never log them.
        bRowId = bRow.id;
        bEncryptedSecret = bRow.encrypted_secret!;
        expect(cbB.body.credentialId === bRowId).toBe(true);
      } finally {
        releaseFlowA?.();
      }

      const cbA = await cbAPromise;
      expect(cbA.status).toBe(409);
      expect(cbA.body.code).toBe('OAUTH_GRANT_SUPERSEDED');
      expect(codeAHits).toBe(1);
      expect(codeBHits).toBe(1);

      const afterA = await readAllCreds();
      expect(afterA.rows).toHaveLength(1);
      const postRow = afterA.rows[0]!;
      expect(postRow.credential_kind).toBe('shared_secret');
      expect(postRow.status).toBe('active');
      expect(postRow.identity_version).toBe(2);
      expect(postRow.id === bRowId).toBe(true);
      expect(postRow.encrypted_secret === bEncryptedSecret).toBe(true);

      const decrypted = decryptCredentials<{ accessToken: string; refreshToken?: string }>(
        postRow.encrypted_secret!,
        ENCRYPTION_KEY,
      );
      expect(decrypted.accessToken === 'p202c-token-B').toBe(true);
      expect(decrypted.refreshToken === 'p202c-rt-B').toBe(true);

      const activeAccess = await tokenManager.access({
        scope: { kind: 'external', actor, connectorId },
        signal: AbortSignal.timeout(5000),
      });
      expect(activeAccess.identityVersion).toBe(2);
      expect(activeAccess.accessToken === 'p202c-token-B').toBe(true);

      const resourceOk = await fetch(`${server.baseUrl}/api/check`, {
        headers: { Authorization: `Bearer ${activeAccess.accessToken}` },
      });
      expect(resourceOk.status).toBe(200);
      const resourceRejectA = await fetch(`${server.baseUrl}/api/check`, {
        headers: { Authorization: 'Bearer p202c-token-A' },
      });
      expect(resourceRejectA.status).toBe(401);
    });

    it('P2-02d: two concurrent DELETEs on first connect serialize to single revoked v2 row and late v0 callback returns 409', async () => {
      let releaseFirstToken: (() => void) | undefined;
      let firstTokenEntered!: () => void;
      let tokenExchangeCount = 0;
      const enteredPromise = new Promise<void>((resolve) => {
        firstTokenEntered = resolve;
      });
      const gatePromise = new Promise<void>((resolve) => {
        releaseFirstToken = resolve;
      });

      const server = await startLoopbackServer(async (req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const code = new URLSearchParams(bodyText).get('code');
          if (code === 'code-p202d-first') {
            tokenExchangeCount++;
            firstTokenEntered();
            await gatePromise;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'p202d-first-at',
                token_type: 'Bearer',
                refresh_token: 'p202d-first-rt',
                expires_in: 3600,
              }),
            );
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const owner = await createUserWithSession(db, sessionRepo, 'p202d-owner');
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'p202d_api',
          displayName: 'P202D API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p202d-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;

      const s1 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: {
            authorizeHost: server.host,
            tokenHost: server.host,
            resourceHost: server.host,
          },
        })
        .expect(200);
      const st1 = new URL(s1.body.authorizationUrl).searchParams.get('state')!;
      const ck1 = (s1.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      const cbPromise = new Promise<request.Response>((resolve, reject) => {
        request(app)
          .post('/api/connections/oauth/callback')
          .set('Authorization', `Bearer ${owner.token}`)
          .set('Cookie', ck1)
          .send({ code: 'code-p202d-first', state: st1, issValues: [server.baseUrl] })
          .end((err, res) => (err ? reject(err) : resolve(res)));
      });

      const readGrants = () =>
        db.query<{
          id: string;
          credential_kind: string;
          user_id: string | null;
          status: string;
          identity_version: number;
          encrypted_secret: string | null;
          token_expires_at: Date | null;
          refresh_state: string;
          refresh_attempt_id: string | null;
          refresh_lease_expires_at: Date | null;
        }>(
          `SELECT id, credential_kind, user_id, status, identity_version, encrypted_secret,
                  token_expires_at, refresh_state, refresh_attempt_id, refresh_lease_expires_at
           FROM external_connector_credentials
           WHERE connector_id = $1`,
          [connectorId],
        );

      let del1!: request.Response;
      let del2!: request.Response;
      let preReleaseId = '';
      try {
        await waitForGateOrResponse(enteredPromise, cbPromise, 'Callback v0');

        [del1, del2] = await Promise.all([
          request(app)
            .delete(`/api/external-connectors/${connectorId}/credential`)
            .set('Authorization', `Bearer ${owner.token}`)
            .set('X-Workspace-Id', 'personal'),
          request(app)
            .delete(`/api/external-connectors/${connectorId}/credential`)
            .set('Authorization', `Bearer ${owner.token}`)
            .set('X-Workspace-Id', 'personal'),
        ]);

        expect(del1.status).toBe(200);
        expect(del2.status).toBe(200);
        expect(del1.body.ok).toBe(true);
        expect(del2.body.ok).toBe(true);
        expect([del1.body.revokedCount, del2.body.revokedCount].sort((a, b) => a - b)).toEqual([
          0, 1,
        ]);

        const preReleaseGrants = await readGrants();
        expect(preReleaseGrants.rows).toHaveLength(1);
        const preRow = preReleaseGrants.rows[0]!;
        preReleaseId = preRow.id;
        expect({
          credential_kind: preRow.credential_kind,
          user_id: preRow.user_id,
          status: preRow.status,
          identity_version: preRow.identity_version,
          encrypted_secret: preRow.encrypted_secret,
          token_expires_at: preRow.token_expires_at,
          refresh_state: preRow.refresh_state,
          refresh_attempt_id: preRow.refresh_attempt_id,
          refresh_lease_expires_at: preRow.refresh_lease_expires_at,
        }).toEqual({
          credential_kind: 'shared_secret',
          user_id: null,
          status: 'revoked',
          identity_version: 2,
          encrypted_secret: null,
          token_expires_at: null,
          refresh_state: 'idle',
          refresh_attempt_id: null,
          refresh_lease_expires_at: null,
        });
      } finally {
        releaseFirstToken?.();
      }

      const cbLate = await cbPromise;
      expect(cbLate.status).toBe(409);
      expect(cbLate.body.code).toBe('OAUTH_GRANT_SUPERSEDED');
      expect(tokenExchangeCount).toBe(1);

      const postReleaseGrants = await readGrants();
      expect(postReleaseGrants.rows).toHaveLength(1);
      const postRow = postReleaseGrants.rows[0]!;
      expect(postRow.id === preReleaseId).toBe(true);
      expect({
        credential_kind: postRow.credential_kind,
        user_id: postRow.user_id,
        status: postRow.status,
        identity_version: postRow.identity_version,
        encrypted_secret: postRow.encrypted_secret,
        token_expires_at: postRow.token_expires_at,
        refresh_state: postRow.refresh_state,
        refresh_attempt_id: postRow.refresh_attempt_id,
        refresh_lease_expires_at: postRow.refresh_lease_expires_at,
      }).toEqual({
        credential_kind: 'shared_secret',
        user_id: null,
        status: 'revoked',
        identity_version: 2,
        encrypted_secret: null,
        token_expires_at: null,
        refresh_state: 'idle',
        refresh_attempt_id: null,
        refresh_lease_expires_at: null,
      });
    });

    it('P2-02d (control): first connect commits active v1 before DELETE returns revokedCount 1 and leaves revoked v2 with NULL secrets', async () => {
      let tokenExchangeCount = 0;
      const server = await startLoopbackServer((req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const code = new URLSearchParams(bodyText).get('code');
          if (code === 'code-p202d-ctrl') {
            tokenExchangeCount++;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'p202d-ctrl-at',
                token_type: 'Bearer',
                refresh_token: 'p202d-ctrl-rt',
                expires_in: 3600,
              }),
            );
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const owner = await createUserWithSession(db, sessionRepo, 'p202d-ctrl-owner');
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'p202d_ctrl_api',
          displayName: 'P202D Control API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p202d-ctrl-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;

      const s1 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: {
            authorizeHost: server.host,
            tokenHost: server.host,
            resourceHost: server.host,
          },
        })
        .expect(200);
      const st1 = new URL(s1.body.authorizationUrl).searchParams.get('state')!;
      const ck1 = (s1.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      const cbRes = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', ck1)
        .send({ code: 'code-p202d-ctrl', state: st1, issValues: [server.baseUrl] });
      expect(cbRes.status).toBe(200);
      expect(cbRes.body.status).toBe('active');
      expect(cbRes.body.identityVersion).toBe(1);
      expect(tokenExchangeCount).toBe(1);

      const delRes = await request(app)
        .delete(`/api/external-connectors/${connectorId}/credential`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal');
      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual({ ok: true, revokedCount: 1 });

      const grants = await db.query<{
        credential_kind: string;
        user_id: string | null;
        status: string;
        identity_version: number;
        encrypted_secret: string | null;
        token_expires_at: Date | null;
        refresh_state: string;
        refresh_attempt_id: string | null;
        refresh_lease_expires_at: Date | null;
      }>(
        `SELECT credential_kind, user_id, status, identity_version, encrypted_secret,
                token_expires_at, refresh_state, refresh_attempt_id, refresh_lease_expires_at
         FROM external_connector_credentials
         WHERE connector_id = $1`,
        [connectorId],
      );
      expect(grants.rows).toEqual([
        {
          credential_kind: 'shared_secret',
          user_id: null,
          status: 'revoked',
          identity_version: 2,
          encrypted_secret: null,
          token_expires_at: null,
          refresh_state: 'idle',
          refresh_attempt_id: null,
          refresh_lease_expires_at: null,
        },
      ]);
    });

    it('P2-02e (delayed cleanup): reconnect state B created during post-commit cleanup pause is preserved and completes active v2', async () => {
      let tokenExchangeCount = 0;
      const server = await startLoopbackServer((req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const code = new URLSearchParams(bodyText).get('code');
          if (code === 'code-p202e-B') {
            tokenExchangeCount++;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'p202e-b-at',
                token_type: 'Bearer',
                refresh_token: 'p202e-b-rt',
                expires_in: 3600,
              }),
            );
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const owner = await createUserWithSession(db, sessionRepo, 'p202e-delay-owner');
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'p202e_delay_api',
          displayName: 'P202E Delay API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p202e-delay-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;

      // Start an unconsumed v0 flow before DELETE so cleanup has a stale row (< 1) to prune.
      await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: {
            authorizeHost: server.host,
            tokenHost: server.host,
            resourceHost: server.host,
          },
        })
        .expect(200);

      let cleanupEntered!: () => void;
      let releaseCleanup!: () => void;
      const cleanupEnteredPromise = new Promise<void>((resolve) => {
        cleanupEntered = resolve;
      });
      const releaseCleanupPromise = new Promise<void>((resolve) => {
        releaseCleanup = resolve;
      });

      const originalDeleteStates = PluginOAuthStateRepo.prototype.deleteStatesForExternalGrant;
      let cleanupDeletedCount = -1;
      const spy = vi
        .spyOn(PluginOAuthStateRepo.prototype, 'deleteStatesForExternalGrant')
        .mockImplementation(async function (
          this: PluginOAuthStateRepo,
          targetConnectorId,
          optionsOrUserId,
        ) {
          cleanupEntered();
          await releaseCleanupPromise;
          const deleted = await originalDeleteStates.call(this, targetConnectorId, optionsOrUserId);
          cleanupDeletedCount = deleted;
          return deleted;
        });

      let delPromise!: Promise<request.Response>;
      let delRes!: request.Response;
      let stB = '';
      let ckB = '';
      try {
        delPromise = new Promise<request.Response>((resolve, reject) => {
          request(app)
            .delete(`/api/external-connectors/${connectorId}/credential`)
            .set('Authorization', `Bearer ${owner.token}`)
            .set('X-Workspace-Id', 'personal')
            .end((err, res) => (err ? reject(err) : resolve(res)));
        });

        await waitForGateOrResponse(cleanupEnteredPromise, delPromise, 'DELETE cleanup');

        // Confirm revoked v1 is already committed before cleanup executes.
        const midGrants = await db.query<{ status: string; identity_version: number }>(
          `SELECT status, identity_version
           FROM external_connector_credentials
           WHERE connector_id = $1 AND credential_kind = 'shared_secret'`,
          [connectorId],
        );
        expect(midGrants.rows).toEqual([{ status: 'revoked', identity_version: 1 }]);

        // Start reconnect B during the pause -> creates state pinned to version 1.
        const sB = await request(app)
          .post(`/api/connections/external/${connectorId}/oauth/start`)
          .set('Authorization', `Bearer ${owner.token}`)
          .set('X-Workspace-Id', 'personal')
          .send({
            confirmedHosts: {
              authorizeHost: server.host,
              tokenHost: server.host,
              resourceHost: server.host,
            },
          })
          .expect(200);
        stB = new URL(sB.body.authorizationUrl).searchParams.get('state')!;
        ckB = (sB.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

        const midStates = await db.query<{ expected_grant_identity_version: number | null }>(
          `SELECT expected_grant_identity_version
           FROM plugin_oauth_states
           WHERE plugin_id = 'external' AND connector_id = $1
           ORDER BY expected_grant_identity_version ASC`,
          [connectorId],
        );
        expect(midStates.rows).toEqual([
          { expected_grant_identity_version: 0 },
          { expected_grant_identity_version: 1 },
        ]);

        releaseCleanup();
        delRes = await delPromise;
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith(connectorId, { belowGrantIdentityVersion: 1 });
      } finally {
        releaseCleanup();
        await delPromise?.catch(() => {});
        spy.mockRestore();
      }

      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual({ ok: true, revokedCount: 0 });
      expect(cleanupDeletedCount).toBe(1);

      // Only state B (version 1) remains; stale v0 state was pruned.
      const afterStates = await db.query<{ expected_grant_identity_version: number | null }>(
        `SELECT expected_grant_identity_version
         FROM plugin_oauth_states
         WHERE plugin_id = 'external' AND connector_id = $1`,
        [connectorId],
      );
      expect(afterStates.rows).toEqual([{ expected_grant_identity_version: 1 }]);

      const cbB = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', ckB)
        .send({ code: 'code-p202e-B', state: stB, issValues: [server.baseUrl] });
      expect(cbB.status).toBe(200);
      expect(cbB.body.status).toBe('active');
      expect(cbB.body.identityVersion).toBe(2);
      expect(tokenExchangeCount).toBe(1);

      const finalGrants = await db.query<{
        status: string;
        identity_version: number;
        encrypted_secret: string | null;
      }>(
        `SELECT status, identity_version, encrypted_secret
         FROM external_connector_credentials
         WHERE connector_id = $1 AND credential_kind = 'shared_secret'`,
        [connectorId],
      );
      expect(finalGrants.rows).toHaveLength(1);
      expect(finalGrants.rows[0]!.status).toBe('active');
      expect(finalGrants.rows[0]!.identity_version).toBe(2);
      expect(finalGrants.rows[0]!.encrypted_secret).not.toBeNull();
    });

    it('P2-02e (failing cleanup): DELETE still commits revoked v1 and stale unconsumed v0 callback is blocked with 409 before /token', async () => {
      let tokenExchangeCount = 0;
      const server = await startLoopbackServer((req, res) => {
        if (req.url === '/token' && req.method === 'POST') {
          tokenExchangeCount++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: 'should-never-issue',
              token_type: 'Bearer',
              expires_in: 3600,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const owner = await createUserWithSession(db, sessionRepo, 'p202e-fail-owner');
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'p202e_fail_api',
          displayName: 'P202E Fail API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p202e-fail-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;

      const s1 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: {
            authorizeHost: server.host,
            tokenHost: server.host,
            resourceHost: server.host,
          },
        })
        .expect(200);
      const st1 = new URL(s1.body.authorizationUrl).searchParams.get('state')!;
      const ck1 = (s1.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      const spy = vi
        .spyOn(PluginOAuthStateRepo.prototype, 'deleteStatesForExternalGrant')
        .mockRejectedValue(new Error('simulated cleanup failure'));

      let delRes!: request.Response;
      try {
        delRes = await request(app)
          .delete(`/api/external-connectors/${connectorId}/credential`)
          .set('Authorization', `Bearer ${owner.token}`)
          .set('X-Workspace-Id', 'personal');
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith(connectorId, { belowGrantIdentityVersion: 1 });
      } finally {
        spy.mockRestore();
      }

      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual({ ok: true, revokedCount: 0 });

      const unconsumed = await db.query<{ expected_grant_identity_version: number | null }>(
        `SELECT expected_grant_identity_version
         FROM plugin_oauth_states
         WHERE plugin_id = 'external' AND connector_id = $1`,
        [connectorId],
      );
      expect(unconsumed.rows).toEqual([{ expected_grant_identity_version: 0 }]);

      const cbStale = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', ck1)
        .send({ code: 'code-p202e-stale', state: st1, issValues: [server.baseUrl] });
      expect(cbStale.status).toBe(409);
      expect(cbStale.body.code).toBe('OAUTH_GRANT_SUPERSEDED');
      expect(tokenExchangeCount).toBe(0);

      const finalGrants = await db.query<{
        status: string;
        identity_version: number;
        encrypted_secret: string | null;
      }>(
        `SELECT status, identity_version, encrypted_secret
         FROM external_connector_credentials
         WHERE connector_id = $1 AND credential_kind = 'shared_secret'`,
        [connectorId],
      );
      expect(finalGrants.rows).toEqual([
        { status: 'revoked', identity_version: 1, encrypted_secret: null },
      ]);
    });

    it('P2-02e (control: normal cleanup): DELETE removes unconsumed v0 state so callback returns 400 OAUTH_STATE_INVALID before /token', async () => {
      let tokenExchangeCount = 0;
      const server = await startLoopbackServer((req, res) => {
        if (req.url === '/token' && req.method === 'POST') {
          tokenExchangeCount++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: 'should-never-issue',
              token_type: 'Bearer',
              expires_in: 3600,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const owner = await createUserWithSession(db, sessionRepo, 'p202e-ctrl-owner');
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'p202e_ctrl_api',
          displayName: 'P202E Control API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p202e-ctrl-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;

      const s1 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: {
            authorizeHost: server.host,
            tokenHost: server.host,
            resourceHost: server.host,
          },
        })
        .expect(200);
      const st1 = new URL(s1.body.authorizationUrl).searchParams.get('state')!;
      const ck1 = (s1.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      const delRes = await request(app)
        .delete(`/api/external-connectors/${connectorId}/credential`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal');
      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual({ ok: true, revokedCount: 0 });

      const remainingStates = await db.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt
         FROM plugin_oauth_states
         WHERE plugin_id = 'external' AND connector_id = $1`,
        [connectorId],
      );
      expect(remainingStates.rows[0]?.cnt).toBe(0);

      const cbRes = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', ck1)
        .send({ code: 'code-p202e-normal', state: st1, issValues: [server.baseUrl] });
      expect(cbRes.status).toBe(400);
      expect(cbRes.body.code).toBe('OAUTH_STATE_INVALID');
      expect(tokenExchangeCount).toBe(0);

      const finalGrants = await db.query<{
        status: string;
        identity_version: number;
        encrypted_secret: string | null;
      }>(
        `SELECT status, identity_version, encrypted_secret
         FROM external_connector_credentials
         WHERE connector_id = $1 AND credential_kind = 'shared_secret'`,
        [connectorId],
      );
      expect(finalGrants.rows).toEqual([
        { status: 'revoked', identity_version: 1, encrypted_secret: null },
      ]);
    });

    it('P1-02c: superseded concurrent reconnect rejects late flow A with 409 and preserves flow B token in active v2', async () => {
      let releaseFlowA: (() => void) | undefined;
      let flowAEntered!: () => void;
      const enteredA = new Promise<void>((resolve) => {
        flowAEntered = resolve;
      });
      const gateA = new Promise<void>((resolve) => {
        releaseFlowA = resolve;
      });

      const server = await startLoopbackServer(async (req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const code = new URLSearchParams(bodyText).get('code');
          if (code === 'code-A') {
            flowAEntered();
            await gateA;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: code === 'code-B' ? 'token-B' : code === 'code-A' ? 'token-A' : 'token-init',
              token_type: 'Bearer',
              refresh_token: `rt-${code}`,
              expires_in: 3600,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const owner = await createUserWithSession(db, sessionRepo, 'p102c-owner');
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'p102c_api',
          displayName: 'P102C API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p102c-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;

      // Initial connect -> active v1
      const sInit = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const ckInit = (sInit.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', ckInit)
        .send({
          code: 'code-init',
          state: new URL(sInit.body.authorizationUrl).searchParams.get('state')!,
          issValues: [server.baseUrl],
        })
        .expect(200);

      // Start reconnect A and reconnect B concurrently at v1 sharing the same browser cookie
      const sA = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const ck = (sA.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      const stA = new URL(sA.body.authorizationUrl).searchParams.get('state')!;

      const sB = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .set('Cookie', ck)
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const stB = new URL(sB.body.authorizationUrl).searchParams.get('state')!;

      const cbAPromise = new Promise<request.Response>((resolve, reject) => {
        request(app)
          .post('/api/connections/oauth/callback')
          .set('Authorization', `Bearer ${owner.token}`)
          .set('Cookie', ck)
          .send({ code: 'code-A', state: stA, issValues: [server.baseUrl] })
          .end((err, res) => (err ? reject(err) : resolve(res)));
      });

      try {
        await enteredA;
        const cbB = await request(app)
          .post('/api/connections/oauth/callback')
          .set('Authorization', `Bearer ${owner.token}`)
          .set('Cookie', ck)
          .send({ code: 'code-B', state: stB, issValues: [server.baseUrl] });
        expect(cbB.status).toBe(200);
        expect(cbB.body.identityVersion).toBe(2);
      } finally {
        releaseFlowA?.();
      }

      const cbA = await cbAPromise;
      expect(cbA.status).toBe(409);
      expect(cbA.body.code).toBe('OAUTH_GRANT_SUPERSEDED');

      const grantRes = await db.query<{
        status: string;
        identity_version: number;
        encrypted_secret: string;
      }>(
        `SELECT status, identity_version, encrypted_secret
         FROM external_connector_credentials
         WHERE connector_id = $1 AND credential_kind = 'shared_secret'`,
        [connectorId],
      );
      expect(grantRes.rows[0]?.status).toBe('active');
      expect(grantRes.rows[0]?.identity_version).toBe(2);
      const decrypted = decryptCredentials<{ accessToken: string }>(
        grantRes.rows[0]!.encrypted_secret,
        ENCRYPTION_KEY,
      );
      expect(decrypted.accessToken).toBe('token-B');
    });

    it('P1-02d: concurrent background token refresh does NOT block reconnect because identity_version stays unchanged', async () => {
      let releaseReconnect: (() => void) | undefined;
      let reconnectEntered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        reconnectEntered = resolve;
      });
      const gatePromise = new Promise<void>((resolve) => {
        releaseReconnect = resolve;
      });
      let refreshCount = 0;

      const server = await startLoopbackServer(async (req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const form = new URLSearchParams(bodyText);
          const grantType = form.get('grant_type');
          if (grantType === 'refresh_token') {
            refreshCount++;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'refreshed-bg-at',
                token_type: 'Bearer',
                refresh_token: 'refreshed-bg-rt',
                expires_in: 3600,
              }),
            );
            return;
          }
          const code = form.get('code');
          if (code === 'code-reconnect') {
            reconnectEntered();
            await gatePromise;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: code === 'code-reconnect' ? 'reconnect-final-at' : 'initial-at',
              token_type: 'Bearer',
              refresh_token: code === 'code-reconnect' ? 'reconnect-final-rt' : 'initial-rt',
              expires_in: 3600,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const tokenManager = new LeaseTokenManager({
        externalVault: vault,
        credentialRepo: credRepo,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: connectorRepo,
          vault,
          oauthEngine,
          tokenManager,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const owner = await createUserWithSession(db, sessionRepo, 'p102d-owner');
      const actor: ConnectorActor = {
        userId: owner.userId,
        workspaceMode: 'personal',
        workspaceId: null,
      };
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'p102d_api',
          displayName: 'P102D API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p102d-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;

      // Initial connect -> active v1
      const sInit = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const ckInit = (sInit.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', ckInit)
        .send({
          code: 'code-init',
          state: new URL(sInit.body.authorizationUrl).searchParams.get('state')!,
          issValues: [server.baseUrl],
        })
        .expect(200);

      // Start reconnect (binds expected_grant_identity_version = 1)
      const sRe = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host } })
        .expect(200);
      const ckRe = (sRe.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      const stRe = new URL(sRe.body.authorizationUrl).searchParams.get('state')!;

      const cbPromise = new Promise<request.Response>((resolve, reject) => {
        request(app)
          .post('/api/connections/oauth/callback')
          .set('Authorization', `Bearer ${owner.token}`)
          .set('Cookie', ckRe)
          .send({ code: 'code-reconnect', state: stRe, issValues: [server.baseUrl] })
          .end((err, res) => (err ? reject(err) : resolve(res)));
      });

      try {
        await enteredPromise;
        const refreshed = await tokenManager.access({
          scope: { kind: 'external', actor, connectorId },
          signal: AbortSignal.timeout(5000),
          forceRefresh: true,
          failedAccessTokenHash: computeSha256Hex('initial-at'),
        });
        expect(refreshed.accessToken).toBe('refreshed-bg-at');
        expect(refreshed.identityVersion).toBe(1);
        expect(refreshCount).toBe(1);
      } finally {
        releaseReconnect?.();
      }

      const cbRes = await cbPromise;
      expect(cbRes.status).toBe(200);
      expect(cbRes.body.identityVersion).toBe(2);

      const grantRes = await db.query<{
        status: string;
        identity_version: number;
        encrypted_secret: string;
      }>(
        `SELECT status, identity_version, encrypted_secret
         FROM external_connector_credentials
         WHERE connector_id = $1 AND credential_kind = 'shared_secret'`,
        [connectorId],
      );
      expect(grantRes.rows[0]?.status).toBe('active');
      expect(grantRes.rows[0]?.identity_version).toBe(2);
      const decrypted = decryptCredentials<{ accessToken: string }>(
        grantRes.rows[0]!.encrypted_secret,
        ENCRYPTION_KEY,
      );
      expect(decrypted.accessToken).toBe('reconnect-final-at');
    });

    it('P1-01: disabling write tool in PG16 while OAuth refresh is paused blocks dispatch with 409 CONNECTOR_DRIFT_DETECTED and 0 write calls', async () => {
      let refreshCount = 0;
      let writeCalls = 0;
      let refreshEntered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        refreshEntered = resolve;
      });
      let releaseRefresh!: () => void;
      const gatePromise = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });

      const server = await startLoopbackServer(async (req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          const form = new URLSearchParams(bodyText);
          if (form.get('grant_type') === 'refresh_token') {
            refreshCount++;
            refreshEntered();
            await gatePromise;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: 'p101-refreshed-at',
                token_type: 'Bearer',
                refresh_token: 'p101-rt-2',
                expires_in: 3600,
              }),
            );
            return;
          }
        }
        if (req.url?.startsWith('/api/orders') && req.method === 'POST') {
          writeCalls++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ created: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();
      const tokenManager = new LeaseTokenManager({
        externalVault: vault,
        credentialRepo: credRepo,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const owner = await createUserWithSession(db, sessionRepo, 'p101-pg-owner');
      const actor: ConnectorActor = {
        userId: owner.userId,
        workspaceMode: 'personal',
        workspaceId: null,
      };
      const conn = await connectorRepo.createConnector(actor, {
        slug: 'p101_orders',
        displayName: 'P101 Orders',
        driverType: 'openapi_rest',
        baseUrl: `${server.baseUrl}/api`,
        authType: 'oauth2_pkce',
        authConfig: {
          authorizationUrl: `${server.baseUrl}/authorize`,
          tokenUrl: `${server.baseUrl}/token`,
          clientId: 'p101-client',
          scopes: ['write:orders'],
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: server.baseUrl,
          tokenEndpointAuthMethod: 'none',
          rotatingRefreshTokens: true,
        },
      });
      await vault.upsertOAuthGrantFromCallback({
        actor,
        connectorId: conn.id,
        secretPayload: { accessToken: 'p101-expired-at', refreshToken: 'p101-rt-1', tokenType: 'Bearer' },
        tokenExpiresAt: new Date(Date.now() - 10_000),
        expectedAuthConfigVersion: conn.authConfigVersion,
        expectedAuthConfigHash: conn.authConfigHash,
        expectedEndpointOrigin: conn.endpointOrigin,
        expectedGrantIdentityVersion: 0,
      });

      const synced = await connectorRepo.syncDiscoveredTools(actor, conn.id, [
        {
          toolKey: 'create_order',
          title: 'Create Order',
          description: 'Creates an order',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { statusCode: { type: 'number' }, deliveryState: { type: 'string' }, data: {} } },
          transportSpec: { driverType: 'openapi_rest', baseUrl: `${server.baseUrl}/api`, method: 'POST', pathTemplate: '/orders', parameters: [] },
          httpMethod: 'POST',
        },
      ]);
      const createTool = synced.tools[0]!;
      await connectorRepo.approveToolPolicy(actor, conn.id, 'create_order', {
        expectedDefinitionHash: createTool.definitionHash,
        expectedPolicyVersion: synced.policyVersion,
        sideEffect: 'write',
        riskLevel: 'medium',
      });

      const host = new ExternalConnectorHost({
        connectorRepo,
        vault,
        isEnabled: () => true,
        isOAuthEnabled: () => true,
        tokenManager,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const runtime = await host.resolveRuntime({
        userId: owner.userId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        phase: 'execution',
      });
      const bindingKey = `ext:${conn.id}`;
      const adapter = await runtime!.createAdapter(bindingKey, {
        userId: owner.userId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        binding: runtime!.bindings[bindingKey],
        stepPolicy: {
          pluginId: 'external',
          toolName: 'ext.p101_orders.create_order',
          bindingKey,
          approvedDefinitionHash: createTool.definitionHash,
          sideEffect: 'write',
          riskLevel: 'medium',
          requiresApproval: true,
        },
      });

      const execPromise = adapter.execute(
        'ext.p101_orders.create_order',
        {},
        { signal: AbortSignal.timeout(10_000) },
      );

      try {
        await enteredPromise;
        await connectorRepo.setToolStatus(actor, conn.id, 'create_order', 'disabled');
      } finally {
        releaseRefresh();
      }

      await expect(execPromise).rejects.toMatchObject({
        code: 'CONNECTOR_DRIFT_DETECTED',
        statusCode: 409,
        details: expect.objectContaining({ requestSent: false }),
      });
      expect(refreshCount).toBe(1);
      expect(writeCalls).toBe(0);

      const toolRow = await db.query<{ policy_status: string }>(
        `SELECT policy_status FROM external_connector_tools WHERE connector_id = $1 AND tool_key = 'create_order'`,
        [conn.id],
      );
      expect(toolRow.rows[0]?.policy_status).toBe('disabled');
    });

    it.each(['oauth2_pkce', 'bearer'] as const)(
      'P1-03a (%s): disconnecting credential mid-pagination stops before page 2 and persists 0 tools in PG16',
      async (authType) => {
        let page1Entered!: () => void;
        const page1EnteredPromise = new Promise<void>((resolve) => {
          page1Entered = resolve;
        });
        let releasePage1!: () => void;
        const page1Gate = new Promise<void>((resolve) => {
          releasePage1 = resolve;
        });
        let disconnected = false;
        let requestsAfterDisconnect = 0;
        let page2Hits = 0;

        const server = await startLoopbackServer(async (req, res, bodyText) => {
          if (disconnected) {
            requestsAfterDisconnect++;
          }
          if (req.url === '/mcp' && req.method === 'POST') {
            const parsed = JSON.parse(bodyText);
            if (parsed.method === 'initialize') {
              res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `p103a-${authType}` });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: parsed.id,
                  result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mcp', version: '1' } },
                }),
              );
              return;
            }
            if (parsed.method === 'notifications/initialized') {
              res.writeHead(202);
              res.end();
              return;
            }
            if (parsed.method === 'tools/list') {
              if (!parsed.params?.cursor) {
                page1Entered();
                await page1Gate;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: parsed.id,
                    result: {
                      tools: [{ name: 'page_1_tool', description: 'Page 1', inputSchema: { type: 'object', properties: {} } }],
                      nextCursor: 'page-2',
                    },
                  }),
                );
                return;
              }
              page2Hits++;
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: parsed.id,
                  result: {
                    tools: [{ name: 'page_2_tool', description: 'Page 2', inputSchema: { type: 'object', properties: {} } }],
                  },
                }),
              );
              return;
            }
          }
          res.writeHead(404);
          res.end();
        });
        cleanups.push(() => server.close());

        const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
        cleanups.push(() => httpClient.close());
        const sessionManager = new McpSessionManager();
        const tokenManager = new LeaseTokenManager({
          externalVault: vault,
          credentialRepo: credRepo,
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        const app = createApp({
          jwtSecret: JWT_SECRET,
          appBaseUrl: APP_BASE_URL,
          sessionRepo,
          workspaceRepo,
          externalConnectors: {
            enabled: true,
            oauthEnabled: true,
            repo: connectorRepo,
            vault,
            tokenManager,
            httpClient,
            sessionManager,
            addressPolicy: SANDBOX_LOOPBACK_POLICY,
          },
        });

        const owner = await createUserWithSession(db, sessionRepo, `p103a-${authType}`);
        const actor: ConnectorActor = {
          userId: owner.userId,
          workspaceMode: 'personal',
          workspaceId: null,
        };
        const conn = await connectorRepo.createConnector(actor, {
          slug: `p103a_${authType}`,
          displayName: `P103A ${authType}`,
          driverType: 'mcp_http',
          endpointUrl: `${server.baseUrl}/mcp`,
          authType,
          ...(authType === 'oauth2_pkce'
            ? {
                authConfig: {
                  authorizationUrl: `${server.baseUrl}/authorize`,
                  tokenUrl: `${server.baseUrl}/token`,
                  clientId: 'p103a-client',
                  scopes: ['tools:read'],
                  issuerVerificationMode: 'rfc9207_iss',
                  expectedIssuer: server.baseUrl,
                  tokenEndpointAuthMethod: 'none',
                  rotatingRefreshTokens: true,
                },
              }
            : {}),
        });

        if (authType === 'oauth2_pkce') {
          await vault.upsertOAuthGrantFromCallback({
            actor,
            connectorId: conn.id,
            secretPayload: { accessToken: 'p103a-oauth-at', refreshToken: 'p103a-rt', tokenType: 'Bearer' },
            tokenExpiresAt: new Date(Date.now() + 3600_000),
            expectedAuthConfigVersion: conn.authConfigVersion,
            expectedAuthConfigHash: conn.authConfigHash,
            expectedEndpointOrigin: conn.endpointOrigin,
            expectedGrantIdentityVersion: 0,
          });
        } else {
          await request(app)
            .put(`/api/external-connectors/${conn.id}/credential`)
            .set('Authorization', `Bearer ${owner.token}`)
            .set('X-Workspace-Id', 'personal')
            .send({ credentialKind: 'shared_secret', secretPayload: { token: 'p103a-bearer-tok' } })
            .expect(200);
        }

        const syncPromise = new Promise<request.Response>((resolve, reject) => {
          request(app)
            .post(`/api/external-connectors/${conn.id}/sync`)
            .set('Authorization', `Bearer ${owner.token}`)
            .set('X-Workspace-Id', 'personal')
            .send({})
            .end((err, res) => (err ? reject(err) : resolve(res)));
        });

        try {
          await page1EnteredPromise;
          await request(app)
            .delete(`/api/external-connectors/${conn.id}/credential`)
            .set('Authorization', `Bearer ${owner.token}`)
            .set('X-Workspace-Id', 'personal')
            .expect(200);
          disconnected = true;
        } finally {
          releasePage1();
        }

        const syncRes = await syncPromise;
        expect(syncRes.status).toBe(401);
        expect(syncRes.body.code).toBe('CREDENTIAL_BINDING_MISMATCH');
        expect(page2Hits).toBe(0);
        expect(requestsAfterDisconnect).toBe(0);

        const toolCount = await db.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM external_connector_tools WHERE connector_id = $1`,
          [conn.id],
        );
        expect(toolCount.rows[0]?.cnt).toBe(0);
      },
    );

    it('P1-03b: disconnecting credential immediately before syncDiscoveredTools rolls back commit and saves 0 tools in PG16', async () => {
      const server = await startLoopbackServer((req, res, bodyText) => {
        if (req.url === '/mcp' && req.method === 'POST') {
          const parsed = JSON.parse(bodyText);
          if (parsed.method === 'initialize') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'p103b-sess' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mcp', version: '1' } },
              }),
            );
            return;
          }
          if (parsed.method === 'notifications/initialized') {
            res.writeHead(202);
            res.end();
            return;
          }
          if (parsed.method === 'tools/list') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                result: {
                  tools: [{ name: 'final_page_tool', description: 'Should roll back', inputSchema: { type: 'object', properties: {} } }],
                },
              }),
            );
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();
      const tokenManager = new LeaseTokenManager({
        externalVault: vault,
        credentialRepo: credRepo,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const owner = await createUserWithSession(db, sessionRepo, 'p103b-owner');
      const actor: ConnectorActor = {
        userId: owner.userId,
        workspaceMode: 'personal',
        workspaceId: null,
      };
      const conn = await connectorRepo.createConnector(actor, {
        slug: 'p103b_mcp',
        displayName: 'P103B MCP',
        driverType: 'mcp_http',
        endpointUrl: `${server.baseUrl}/mcp`,
        authType: 'oauth2_pkce',
        authConfig: {
          authorizationUrl: `${server.baseUrl}/authorize`,
          tokenUrl: `${server.baseUrl}/token`,
          clientId: 'p103b-client',
          scopes: ['tools:read'],
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: server.baseUrl,
          tokenEndpointAuthMethod: 'none',
          rotatingRefreshTokens: true,
        },
      });
      await vault.upsertOAuthGrantFromCallback({
        actor,
        connectorId: conn.id,
        secretPayload: { accessToken: 'p103b-oauth-at', refreshToken: 'p103b-rt', tokenType: 'Bearer' },
        tokenExpiresAt: new Date(Date.now() + 3600_000),
        expectedAuthConfigVersion: conn.authConfigVersion,
        expectedAuthConfigHash: conn.authConfigHash,
        expectedEndpointOrigin: conn.endpointOrigin,
        expectedGrantIdentityVersion: 0,
      });

      let syncRepoCalled = false;
      let app!: ReturnType<typeof createApp>;
      const wrappedRepo = Object.create(connectorRepo) as ExternalConnectorRepo;
      wrappedRepo.syncDiscoveredTools = async (callActor, callConnectorId, tools, syncOpts) => {
        syncRepoCalled = true;
        await request(app)
          .delete(`/api/external-connectors/${conn.id}/credential`)
          .set('Authorization', `Bearer ${owner.token}`)
          .set('X-Workspace-Id', 'personal')
          .expect(200);
        return connectorRepo.syncDiscoveredTools(callActor, callConnectorId, tools, syncOpts);
      };

      app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: wrappedRepo,
          vault,
          tokenManager,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const syncRes = await request(app)
        .post(`/api/external-connectors/${conn.id}/sync`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({});
      expect(syncRepoCalled).toBe(true);
      expect(syncRes.status).toBe(401);
      expect(syncRes.body.code).toBe('CREDENTIAL_BINDING_MISMATCH');

      const toolCount = await db.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM external_connector_tools WHERE connector_id = $1`,
        [conn.id],
      );
      expect(toolCount.rows[0]?.cnt).toBe(0);
    });
  },
);
