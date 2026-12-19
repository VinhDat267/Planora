import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  SafeHttpClient,
  decryptCredentials,
  encryptCredentials,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import type { CredentialBinding } from '@wap/tool-schemas';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { ExternalConnectorRepo } from '../../src/db/repositories/external-connector-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { ExternalCredentialVault } from '../../src/services/external/credentials.js';
import type { ConnectorActor } from '../../src/services/external/policy.js';
import { computeSha256Hex } from '../../src/services/plugins/oauth-engine.js';
import {
  ExternalVaultLeaseStore,
  LeaseTokenManager,
  type NativeOAuthRefreshConfigResolver,
  type TokenLeaseStore,
} from '../../src/services/plugins/token-manager.js';

const MIGRATE_SCRIPT = fileURLToPath(new URL('../../../../db/v3/migrate.mjs', import.meta.url));
const ENCRYPTION_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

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
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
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
  'Task 4B integration: DB-lease LeaseTokenManager, R2-04 races, max=1 pool proof & CredentialRepo FK 23503 (PG16)',
  () => {
    let adminPool: pg.Pool;
    let dbName: string;
    let dbUrl: string;
    let db: pg.Pool;
    let workspaceRepo: WorkspaceRepo;
    let connectorRepo: ExternalConnectorRepo;
    let vault: ExternalCredentialVault;
    let credentialRepo: CredentialRepo;
    const cleanups: Array<() => Promise<void>> = [];

    beforeAll(async () => {
      const rawUrl = process.env.DATABASE_URL!;
      dbName = `tok_lease_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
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
      workspaceRepo = new WorkspaceRepo(db);
      connectorRepo = new ExternalConnectorRepo(db, {
        encryptionKey: ENCRYPTION_KEY,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      vault = new ExternalCredentialVault(db, ENCRYPTION_KEY);
      credentialRepo = new CredentialRepo(db, ENCRYPTION_KEY);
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
        'TRUNCATE credential_refresh_leases, service_credentials, external_connector_audit_log, external_connector_credentials, external_connector_tools, external_connectors, workspaces, users CASCADE',
      );
    });

    async function setupOrgOAuthConnector(options?: {
      authOwnership?: 'shared' | 'per_member';
      rotatingRefreshTokens?: boolean;
      tokenEndpointAuthMethod?: 'none' | 'client_secret_basic' | 'client_secret_post';
      tokenUrl?: string;
    }) {
      const adminId = await createUser(db, 'tl-admin');
      const memberId = await createUser(db, 'tl-member');
      const org = await workspaceRepo.create(adminId, 'Token Lease Org', true);
      await db.query(
        `INSERT INTO workspace_members (workspace_id, user_id, role, status)
         VALUES ($1, $2, 'member', 'active')`,
        [org.id, memberId],
      );

      const adminActor: ConnectorActor = {
        userId: adminId,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'admin',
        membershipStatus: 'active',
      };
      const memberActor: ConnectorActor = {
        userId: memberId,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'member',
        membershipStatus: 'active',
      };

      const tokenEndpointAuthMethod = options?.tokenEndpointAuthMethod ?? 'client_secret_basic';
      const connector = await connectorRepo.createConnector(adminActor, {
        slug: `tl-${randomUUID().slice(0, 8)}`,
        displayName: 'Token Lease Connector',
        driverType: 'openapi_rest',
        baseUrl: 'https://api.example.com/v1',
        authType: 'oauth2_pkce',
        authOwnership: options?.authOwnership ?? 'shared',
        authConfig: {
          authorizationUrl: 'https://idp.example.com/authorize',
          tokenUrl: options?.tokenUrl ?? 'https://idp.example.com/token',
          clientId: 'tl-client-id',
          scopes: ['read'],
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: 'https://idp.example.com',
          tokenEndpointAuthMethod,
          rotatingRefreshTokens: options?.rotatingRefreshTokens ?? true,
        },
      });

      if (tokenEndpointAuthMethod !== 'none') {
        await vault.upsertSecret(adminActor, {
          connectorId: connector.id,
          credentialKind: 'client_secret',
          secretPayload: { clientSecret: 'tl-client-secret' },
        });
      }

      return { adminId, memberId, org, adminActor, memberActor, connector };
    }

    it('1. 10 concurrent callers across 2 LeaseTokenManager instances issue strictly 1 POST refresh_token on PG16', async () => {
      let httpHits = 0;
      const server = await startLoopbackServer(async (_req, res, bodyText) => {
        httpHits++;
        const form = new URLSearchParams(bodyText);
        expect(form.get('grant_type')).toBe('refresh_token');
        await new Promise((r) => setTimeout(r, 80));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'at-pg16-multi-proc',
            token_type: 'Bearer',
            refresh_token: 'rt-pg16-multi-proc-2',
            expires_in: 3600,
          }),
        );
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());

      const { adminActor, memberActor, connector } = await setupOrgOAuthConnector({
        tokenUrl: `${server.baseUrl}/token`,
        tokenEndpointAuthMethod: 'client_secret_basic',
        rotatingRefreshTokens: true,
      });

      const cred = await vault.upsertSecret(adminActor, {
        connectorId: connector.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'at-expired', refreshToken: 'rt-initial' },
        tokenExpiresAt: new Date(Date.now() - 60_000),
      });

      const poolA = new pg.Pool({ connectionString: dbUrl, max: 6 });
      const poolB = new pg.Pool({ connectionString: dbUrl, max: 6 });
      poolA.on('error', () => {});
      poolB.on('error', () => {});
      cleanups.push(() => poolA.end());
      cleanups.push(() => poolB.end());

      const managerA = new LeaseTokenManager({
        externalVault: new ExternalCredentialVault(poolA, ENCRYPTION_KEY),
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        waitScheduleMs: [20, 30, 50],
      });
      const managerB = new LeaseTokenManager({
        externalVault: new ExternalCredentialVault(poolB, ENCRYPTION_KEY),
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        waitScheduleMs: [20, 30, 50],
      });

      const requests = Array.from({ length: 10 }, (_, idx) => {
        const mgr = idx % 2 === 0 ? managerA : managerB;
        const actor = idx % 3 === 0 ? adminActor : memberActor;
        return mgr.access({
          scope: { kind: 'external', actor, connectorId: connector.id },
          signal: AbortSignal.timeout(10_000),
        });
      });

      const results = await Promise.all(requests);
      expect(httpHits).toBe(1);
      for (const r of results) {
        expect(r.accessToken).toBe('at-pg16-multi-proc');
        expect(r.accessTokenHash).toBe(computeSha256Hex('at-pg16-multi-proc'));
        expect(r.credentialId).toBe(cred.id);
      }

      const dbRow = await db.query<{
        status: string;
        refresh_state: string;
        refresh_attempt_id: string | null;
        refresh_lease_expires_at: Date | null;
      }>(
        `SELECT status, refresh_state, refresh_attempt_id, refresh_lease_expires_at
         FROM external_connector_credentials WHERE id = $1`,
        [cred.id],
      );
      expect(dbRow.rows[0]).toEqual({
        status: 'active',
        refresh_state: 'idle',
        refresh_attempt_id: null,
        refresh_lease_expires_at: null,
      });
    }, 30_000);

    it('2. holds ZERO DB connection across HTTP (max: 1 pool proof + 0 idle in transaction)', async () => {
      let signalArrived!: () => void;
      const arrivedPromise = new Promise<void>((resolve) => {
        signalArrived = resolve;
      });
      let releaseHttp!: () => void;
      const httpGate = new Promise<void>((resolve) => {
        releaseHttp = resolve;
      });

      const server = await startLoopbackServer(async (_req, res) => {
        signalArrived();
        await httpGate;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'at-max1-ok',
            token_type: 'Bearer',
            refresh_token: 'rt-max1-ok',
            expires_in: 3600,
          }),
        );
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());

      const { adminActor, connector } = await setupOrgOAuthConnector({
        tokenUrl: `${server.baseUrl}/token`,
        tokenEndpointAuthMethod: 'none',
      });
      await vault.upsertSecret(adminActor, {
        connectorId: connector.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'at-exp', refreshToken: 'rt-exp' },
        tokenExpiresAt: new Date(Date.now() - 10_000),
      });

      const maxOnePool = new pg.Pool({ connectionString: dbUrl, max: 1 });
      maxOnePool.on('error', () => {});
      cleanups.push(() => maxOnePool.end());

      const manager = new LeaseTokenManager({
        externalVault: new ExternalCredentialVault(maxOnePool, ENCRYPTION_KEY),
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      let httpResponded = false;
      const accessPromise = manager.access({
        scope: { kind: 'external', actor: adminActor, connectorId: connector.id },
        signal: AbortSignal.timeout(10_000),
      });

      await arrivedPromise;

      // Prove max: 1 pool is completely free while HTTP refresh is held open!
      const selectRes = await maxOnePool.query<{ ok: number }>('SELECT 1 AS ok');
      expect(selectRes.rows[0]?.ok).toBe(1);

      const writeRes = await maxOnePool.query(
        `UPDATE external_connectors SET description = $2 WHERE id = $1`,
        [connector.id, 'updated-during-http'],
      );
      expect(writeRes.rowCount).toBe(1);

      const idleInTxRes = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n
         FROM pg_stat_activity
         WHERE datname = current_database()
           AND state = 'idle in transaction'`,
      );
      expect(idleInTxRes.rows[0]?.n).toBe(0);
      expect(httpResponded).toBe(false);

      // Hold open ~300ms then release HTTP
      await new Promise((r) => setTimeout(r, 300));
      httpResponded = true;
      releaseHttp();

      const tok = await accessPromise;
      expect(tok.accessToken).toBe('at-max1-ok');
    }, 30_000);

    it('3. R2-04 race matrix: disconnect/config-change mid-refresh, Org member runtime_use, mid-refresh member disable, late invalid_grant after reconnect, and expired lease cleanup', async () => {
      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());

      // --- 3A: Disconnect mid-refresh -> committed: false, stays revoked ---
      {
        let onArrived!: () => void;
        const arrived = new Promise<void>((r) => {
          onArrived = r;
        });
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        const srv = await startLoopbackServer(async (_req, res) => {
          onArrived();
          await gate;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'at-should-discard', token_type: 'Bearer', refresh_token: 'rt-2', expires_in: 3600 }));
        });
        cleanups.push(() => srv.close());

        const { adminActor, connector } = await setupOrgOAuthConnector({
          tokenUrl: `${srv.baseUrl}/token`,
          tokenEndpointAuthMethod: 'none',
        });
        const cred = await vault.upsertSecret(adminActor, {
          connectorId: connector.id,
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'at-1', refreshToken: 'rt-1' },
          tokenExpiresAt: new Date(Date.now() - 10_000),
        });

        const mgr = new LeaseTokenManager({
          externalVault: vault,
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        const p = mgr.access({
          scope: { kind: 'external', actor: adminActor, connectorId: connector.id },
          signal: AbortSignal.timeout(10_000),
        });
        await arrived;
        await vault.disconnectGrant(adminActor, connector.id, { credentialKind: 'shared_secret' });
        release();

        await expect(p).rejects.toMatchObject({
          category: 'AUTH_ERROR',
          code: 'OAUTH_RECONNECT_REQUIRED',
        });

        const row = await db.query<{ status: string; encrypted_secret: string | null; refresh_state: string }>(
          `SELECT status, encrypted_secret, refresh_state FROM external_connector_credentials WHERE id = $1`,
          [cred.id],
        );
        expect(row.rows[0]).toEqual({
          status: 'revoked',
          encrypted_secret: null,
          refresh_state: 'idle',
        });
      }

      // --- 3B: C-03 config change mid-refresh -> committed: false, pinned binding rejected ---
      {
        let onArrived!: () => void;
        const arrived = new Promise<void>((r) => {
          onArrived = r;
        });
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        const srv = await startLoopbackServer(async (_req, res) => {
          onArrived();
          await gate;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'at-discard-c03', token_type: 'Bearer', refresh_token: 'rt-2', expires_in: 3600 }));
        });
        cleanups.push(() => srv.close());

        const { adminActor, connector } = await setupOrgOAuthConnector({
          tokenUrl: `${srv.baseUrl}/token`,
          tokenEndpointAuthMethod: 'none',
        });
        const cred = await vault.upsertSecret(adminActor, {
          connectorId: connector.id,
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'at-1', refreshToken: 'rt-1' },
          tokenExpiresAt: new Date(Date.now() - 10_000),
        });
        const pinned: CredentialBinding = {
          connectorId: connector.id,
          credentialId: cred.id,
          identityVersion: cred.identityVersion,
          endpointOrigin: cred.boundEndpointOrigin,
          authConfigHash: cred.boundAuthConfigHash,
          authConfigVersion: cred.authConfigVersion,
        };

        const mgr = new LeaseTokenManager({
          externalVault: vault,
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        const p = mgr.access({
          scope: { kind: 'external', actor: adminActor, connectorId: connector.id, expectedBinding: pinned },
          signal: AbortSignal.timeout(10_000),
        });
        await arrived;
        await connectorRepo.updateConnectorConfig(adminActor, connector.id, {
          baseUrl: 'https://changed-origin.example.com/v2',
        });
        release();

        await expect(p).rejects.toMatchObject({
          category: 'AUTH_ERROR',
          code: 'CREDENTIAL_BINDING_MISMATCH',
        });

        const row = await db.query<{ status: string; encrypted_secret: string | null }>(
          `SELECT status, encrypted_secret FROM external_connector_credentials WHERE id = $1`,
          [cred.id],
        );
        expect(row.rows[0]).toEqual({ status: 'reconnect_required', encrypted_secret: null });
      }

      // --- 3C: Org Member (role = member) runtime_use refresh succeeds AND P1-03 admin_manage still rejects member ---
      {
        const srv = await startLoopbackServer((_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'at-member-runtime', token_type: 'Bearer', refresh_token: 'rt-m2', expires_in: 3600 }));
        });
        cleanups.push(() => srv.close());

        const { adminActor, memberActor, connector } = await setupOrgOAuthConnector({
          tokenUrl: `${srv.baseUrl}/token`,
          tokenEndpointAuthMethod: 'none',
        });
        const cred = await vault.upsertSecret(adminActor, {
          connectorId: connector.id,
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'at-m1', refreshToken: 'rt-m1' },
          tokenExpiresAt: new Date(Date.now() - 10_000),
        });

        // Default admin_manage still rejects Org member (PR #365 P1-03 invariant)
        await expect(
          vault.acquireRefreshLease(connector.id, cred.id, 30_000, memberActor),
        ).rejects.toMatchObject({ status: 403, code: 'ORG_ADMIN_REQUIRED' });

        // LeaseTokenManager uses refreshIntent: 'runtime_use' -> Org member succeeds!
        const mgr = new LeaseTokenManager({
          externalVault: vault,
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        const tok = await mgr.access({
          scope: { kind: 'external', actor: memberActor, connectorId: connector.id },
          signal: AbortSignal.timeout(10_000),
        });
        expect(tok.accessToken).toBe('at-member-runtime');
      }

      // --- 3D: Org Member disabled mid-refresh (member_grant AND Org shared_secret) -> rejected, receives NO token ---
      {
        // Case i: per_member member_grant
        let arrivedA!: () => void;
        const pArrivedA = new Promise<void>((r) => {
          arrivedA = r;
        });
        let releaseA!: () => void;
        const gateA = new Promise<void>((r) => {
          releaseA = r;
        });
        const srv = await startLoopbackServer(async (_req, res) => {
          arrivedA();
          await gateA;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'at-disabled-leak', token_type: 'Bearer', refresh_token: 'rt-2', expires_in: 3600 }));
        });
        cleanups.push(() => srv.close());

        const { org, memberId, memberActor, connector } = await setupOrgOAuthConnector({
          authOwnership: 'per_member',
          tokenUrl: `${srv.baseUrl}/token`,
          tokenEndpointAuthMethod: 'none',
        });
        const pmCred = await vault.upsertSecret(memberActor, {
          connectorId: connector.id,
          credentialKind: 'member_grant',
          secretPayload: { accessToken: 'at-1', refreshToken: 'rt-1' },
          tokenExpiresAt: new Date(Date.now() - 10_000),
        });

        const mgr = new LeaseTokenManager({
          externalVault: vault,
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        const p = mgr.access({
          scope: { kind: 'external', actor: memberActor, connectorId: connector.id },
          signal: AbortSignal.timeout(10_000),
        });
        await pArrivedA;
        await db.query(
          `UPDATE workspace_members SET status = 'disabled', updated_at = now()
           WHERE workspace_id = $1 AND user_id = $2`,
          [org.id, memberId],
        );
        releaseA();
        await expect(p).rejects.toMatchObject({
          category: 'AUTH_ERROR',
          code: 'CREDENTIAL_BINDING_MISMATCH',
        });
        const row = await db.query<{ status: string; encrypted_secret: string | null }>(
          `SELECT status, encrypted_secret FROM external_connector_credentials WHERE id = $1`,
          [pmCred.id],
        );
        expect(row.rows[0]).toEqual({ status: 'revoked', encrypted_secret: null });
      }

      {
        // Case ii: Org shared_secret (non-rotating) -> disabled member rejected, active waiter retries and shared grant stays active
        let caseIiHits = 0;
        let arrivedB!: () => void;
        const pArrivedB = new Promise<void>((r) => {
          arrivedB = r;
        });
        let releaseB!: () => void;
        const gateB = new Promise<void>((r) => {
          releaseB = r;
        });
        const srv = await startLoopbackServer(async (_req, res) => {
          caseIiHits++;
          if (caseIiHits === 1) {
            arrivedB();
            await gateB;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token:
                caseIiHits === 1 ? 'at-disabled-shared-leak' : 'at-admin-retry-recovered',
              token_type: 'Bearer',
              expires_in: 3600,
            }),
          );
        });
        cleanups.push(() => srv.close());

        const { org, adminActor, memberId, memberActor, connector } = await setupOrgOAuthConnector({
          authOwnership: 'shared',
          rotatingRefreshTokens: false,
          tokenUrl: `${srv.baseUrl}/token`,
          tokenEndpointAuthMethod: 'none',
        });
        const sharedCred = await vault.upsertSecret(adminActor, {
          connectorId: connector.id,
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'at-shared-orig', refreshToken: 'rt-shared-orig' },
          tokenExpiresAt: new Date(Date.now() - 10_000),
        });

        const baseStore = new ExternalVaultLeaseStore(vault);
        let adminInitialReadDone!: () => void;
        const pAdminInitialReadDone = new Promise<void>((r) => {
          adminInitialReadDone = r;
        });
        let adminReadCount = 0;
        const instrumentedStore: TokenLeaseStore = {
          readCurrent: async (scope) => {
            const snap = await baseStore.readCurrent(scope);
            if (scope.kind === 'external' && scope.actor.userId === adminActor.userId) {
              adminReadCount++;
              if (adminReadCount === 1) {
                adminInitialReadDone();
              }
            }
            return snap;
          },
          acquireLease: (scope, leaseTtlMs, options) => baseStore.acquireLease(scope, leaseTtlMs, options),
          commitRefresh: (scope, lease, nextPayload, tokenExpiresAt) =>
            baseStore.commitRefresh(scope, lease, nextPayload, tokenExpiresAt),
          invalidateOnAuthError: (scope, lease, reason) =>
            baseStore.invalidateOnAuthError(scope, lease, reason),
          releaseOrInvalidateOnFailure: (scope, lease, opts) =>
            baseStore.releaseOrInvalidateOnFailure(scope, lease, opts),
          cleanupExpiredLease: (scope, credentialId) =>
            baseStore.cleanupExpiredLease(scope, credentialId),
        };

        const mgr = new LeaseTokenManager({
          externalStore: instrumentedStore,
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        const p = mgr.access({
          scope: { kind: 'external', actor: memberActor, connectorId: connector.id },
          signal: AbortSignal.timeout(10_000),
        });
        await pArrivedB;
        const adminWaiterPromise = mgr.access({
          scope: { kind: 'external', actor: adminActor, connectorId: connector.id },
          signal: AbortSignal.timeout(10_000),
        });
        await pAdminInitialReadDone;
        // Let adminWaiterPromise finish the synchronous singleflight join into this.inflight before UPDATE + releaseB().
        await new Promise((r) => setTimeout(r, 25));
        await db.query(
          `UPDATE workspace_members SET status = 'disabled', updated_at = now()
           WHERE workspace_id = $1 AND user_id = $2`,
          [org.id, memberId],
        );
        releaseB();

        await expect(p).rejects.toMatchObject({
          category: 'AUTH_ERROR',
          code: 'CREDENTIAL_BINDING_MISMATCH',
        });
        const adminRecovered = await adminWaiterPromise;
        expect(adminRecovered.accessToken).toBe('at-admin-retry-recovered');
        expect(caseIiHits).toBe(2);
        expect(adminReadCount).toBe(3);

        const row = await db.query<{ status: string; refresh_state: string }>(
          `SELECT status, refresh_state FROM external_connector_credentials WHERE id = $1`,
          [sharedCred.id],
        );
        expect(row.rows[0]).toEqual({ status: 'active', refresh_state: 'idle' });
      }

      // --- 3E: Reconnect (upsertSecret bumping identity_version) while stale refresh gets late 400 invalid_grant or 500 -> noop, new grant intact ---
      for (const status of [400, 500] as const) {
        let onArrived!: () => void;
        const arrived = new Promise<void>((r) => {
          onArrived = r;
        });
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        const srv = await startLoopbackServer(async (_req, res) => {
          onArrived();
          await gate;
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: status === 400 ? 'invalid_grant' : 'server_error' }));
        });
        cleanups.push(() => srv.close());

        const { adminActor, connector } = await setupOrgOAuthConnector({
          tokenUrl: `${srv.baseUrl}/token`,
          tokenEndpointAuthMethod: 'none',
          rotatingRefreshTokens: true,
        });
        await vault.upsertSecret(adminActor, {
          connectorId: connector.id,
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'at-stale-v1', refreshToken: 'rt-stale-v1' },
          tokenExpiresAt: new Date(Date.now() - 10_000),
        });

        const mgr = new LeaseTokenManager({
          externalVault: vault,
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        const p = mgr.access({
          scope: { kind: 'external', actor: adminActor, connectorId: connector.id },
          signal: AbortSignal.timeout(10_000),
        });
        await arrived;

        // Reconnect while stale HTTP is still in-flight!
        const reconnected = await vault.upsertSecret(adminActor, {
          connectorId: connector.id,
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'at-fresh-v2', refreshToken: 'rt-fresh-v2' },
          tokenExpiresAt: new Date(Date.now() + 3_600_000),
        });
        release();

        await expect(p).rejects.toMatchObject({
          category: 'AUTH_ERROR',
          code: 'OAUTH_RECONNECT_REQUIRED',
        });

        const active = await vault.getActiveSecretForDispatch(adminActor, connector.id);
        expect(active.identityVersion).toBe(reconnected.identityVersion);
        expect(active.secret).toEqual({ accessToken: 'at-fresh-v2', refreshToken: 'rt-fresh-v2' });
      }

      // --- 3F: Expired rotating lease vs expired non-rotating lease cleanup on PG16 ---
      {
        const srv = await startLoopbackServer((_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'at-recovered-pg', token_type: 'Bearer', expires_in: 3600 }));
        });
        cleanups.push(() => srv.close());

        // Rotating expired lease
        const rot = await setupOrgOAuthConnector({
          tokenUrl: `${srv.baseUrl}/token`,
          tokenEndpointAuthMethod: 'none',
          rotatingRefreshTokens: true,
        });
        const rotCred = await vault.upsertSecret(rot.adminActor, {
          connectorId: rot.connector.id,
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'at-rot-exp', refreshToken: 'rt-rot-exp' },
          tokenExpiresAt: new Date(Date.now() - 10_000),
        });
        await vault.acquireRefreshLease(rot.connector.id, rotCred.id, 25, rot.adminActor);
        await new Promise((r) => setTimeout(r, 60));

        const mgr = new LeaseTokenManager({
          externalVault: vault,
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        await expect(
          mgr.access({
            scope: { kind: 'external', actor: rot.adminActor, connectorId: rot.connector.id },
            signal: AbortSignal.timeout(10_000),
          }),
        ).rejects.toMatchObject({
          category: 'AUTH_ERROR',
          code: 'OAUTH_RECONNECT_REQUIRED',
        });
        const rotRow = await db.query<{ status: string; encrypted_secret: string | null; refresh_state: string }>(
          `SELECT status, encrypted_secret, refresh_state FROM external_connector_credentials WHERE id = $1`,
          [rotCred.id],
        );
        expect(rotRow.rows[0]).toEqual({
          status: 'reconnect_required',
          encrypted_secret: null,
          refresh_state: 'idle',
        });

        // Non-rotating expired lease -> released, then refreshed cleanly
        const nonRot = await setupOrgOAuthConnector({
          tokenUrl: `${srv.baseUrl}/token`,
          tokenEndpointAuthMethod: 'none',
          rotatingRefreshTokens: false,
        });
        const nonRotCred = await vault.upsertSecret(nonRot.adminActor, {
          connectorId: nonRot.connector.id,
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'at-nr-exp', refreshToken: 'rt-nr-keep' },
          tokenExpiresAt: new Date(Date.now() - 10_000),
        });
        await vault.acquireRefreshLease(nonRot.connector.id, nonRotCred.id, 25, nonRot.adminActor);
        await new Promise((r) => setTimeout(r, 60));

        const recovered = await mgr.access({
          scope: { kind: 'external', actor: nonRot.adminActor, connectorId: nonRot.connector.id },
          signal: AbortSignal.timeout(10_000),
        });
        expect(recovered.accessToken).toBe('at-recovered-pg');
      }
    }, 30_000);

    it('4. Native service_credentials + credential_refresh_leases FK 23503 regression & end-to-end LeaseTokenManager on PG16', async () => {
      const userId = await createUser(db, 'native-u1');
      const service = 'demo_plugin';

      // --- 4A: FK 23503 regression for upsertPersonalCredentials, markReconnectRequired, deletePersonalCredentials, upsertCredentials ---
      const initPersonal = await credentialRepo.upsertPersonalCredentials({
        service,
        userId,
        config: encryptCredentials({ accessToken: 'nat-1', refreshToken: 'nat-rt-1' }, ENCRYPTION_KEY),
      });
      const lease1 = await credentialRepo.acquireNativeRefreshLease(
        { service, userId, workspaceId: null },
        30_000,
      );
      expect(lease1.kind).toBe('acquired');
      if (lease1.kind !== 'acquired') throw new Error('expected acquired');

      // Upsert personal credential while row exists in credential_refresh_leases -> ZERO 23503, id rotates!
      const reconnectedPersonal = await credentialRepo.upsertPersonalCredentials({
        service,
        userId,
        config: encryptCredentials({ accessToken: 'nat-2', refreshToken: 'nat-rt-2' }, ENCRYPTION_KEY),
      });
      expect(reconnectedPersonal.id).not.toBe(initPersonal.id);

      // In-flight stale commit from lease1 MUST return { committed: false } and leave reconnectedPersonal untouched
      const staleCommit1 = await credentialRepo.commitNativeConditionalRefresh(lease1.snapshot, {
        accessToken: 'stale-should-not-overwrite',
        refreshToken: 'stale-rt',
      });
      expect(staleCommit1.committed).toBe(false);

      // Re-acquire on new credential, then markReconnectRequired -> cleans up lease cleanly
      const lease2 = await credentialRepo.acquireNativeRefreshLease(
        { service, userId, workspaceId: null },
        30_000,
      );
      expect(lease2.kind).toBe('acquired');
      if (lease2.kind !== 'acquired') throw new Error('expected acquired');
      expect(await credentialRepo.markReconnectRequired(service, userId, reconnectedPersonal.id)).toBe(true);
      expect(
        (
          await credentialRepo.commitNativeConditionalRefresh(lease2.snapshot, {
            accessToken: 'stale-after-mark',
          })
        ).committed,
      ).toBe(false);

      // Reconnect then acquire lease then deletePersonalCredentials -> zero 23503, lease removed
      await credentialRepo.upsertPersonalCredentials({
        service,
        userId,
        config: encryptCredentials({ accessToken: 'nat-3', refreshToken: 'nat-rt-3' }, ENCRYPTION_KEY),
      });
      expect(
        (await credentialRepo.acquireNativeRefreshLease({ service, userId, workspaceId: null }, 30_000))
          .kind,
      ).toBe('acquired');
      await credentialRepo.deletePersonalCredentials(service, userId);
      expect(
        (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM credential_refresh_leases`))
          .rows[0]?.n,
      ).toBe(0);

      // Shared native credential upsertCredentials + deleteCredentials with active lease -> zero 23503
      const sharedInit = await credentialRepo.upsertCredentials(
        service,
        encryptCredentials({ accessToken: 'sh-1', refreshToken: 'sh-rt-1' }, ENCRYPTION_KEY),
      );
      const sharedLease = await credentialRepo.acquireNativeRefreshLease(
        { service, userId: null, workspaceId: null },
        30_000,
      );
      expect(sharedLease.kind).toBe('acquired');
      if (sharedLease.kind !== 'acquired') throw new Error('expected acquired');

      const sharedNext = await credentialRepo.upsertCredentials(
        service,
        encryptCredentials({ accessToken: 'sh-2', refreshToken: 'sh-rt-2' }, ENCRYPTION_KEY),
      );
      expect(sharedNext.id).not.toBe(sharedInit.id);
      expect(
        (
          await credentialRepo.commitNativeConditionalRefresh(sharedLease.snapshot, {
            accessToken: 'stale-shared',
          })
        ).committed,
      ).toBe(false);
      await credentialRepo.deleteCredentials(service, null);

      // --- 4B: End-to-end LeaseTokenManager.access({ scope: { kind: 'native', ... } }) on PG16 + max=1 pool ---
      let arrivedNative!: () => void;
      const nativeArrived = new Promise<void>((r) => {
        arrivedNative = r;
      });
      let releaseNative!: () => void;
      const nativeGate = new Promise<void>((r) => {
        releaseNative = r;
      });

      const srv = await startLoopbackServer(async (_req, res, bodyText) => {
        const form = new URLSearchParams(bodyText);
        expect(form.get('grant_type')).toBe('refresh_token');
        expect(form.get('refresh_token')).toBe('nat-e2e-rt-1');
        arrivedNative();
        await nativeGate;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'nat-e2e-at-2',
            token_type: 'Bearer',
            refresh_token: 'nat-e2e-rt-2',
            expires_in: 3600,
          }),
        );
      });
      cleanups.push(() => srv.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());

      const natCred = await credentialRepo.upsertPersonalCredentials({
        service,
        userId,
        config: encryptCredentials(
          {
            accessToken: 'nat-e2e-at-1',
            refreshToken: 'nat-e2e-rt-1',
            accessTokenExpiresAt: Date.now() - 10_000,
            scopes: ['demo:read'],
          },
          ENCRYPTION_KEY,
        ),
      });

      const maxOneNativePool = new pg.Pool({ connectionString: dbUrl, max: 1 });
      maxOneNativePool.on('error', () => {});
      cleanups.push(() => maxOneNativePool.end());

      const resolver: NativeOAuthRefreshConfigResolver = () => ({
        tokenUrl: `${srv.baseUrl}/token`,
        clientId: 'native-client-1',
        clientSecret: 'native-secret-1',
        tokenEndpointAuthMethod: 'client_secret_post',
        rotatingRefreshTokens: true,
      });

      const nativeManager = new LeaseTokenManager({
        credentialRepo: new CredentialRepo(maxOneNativePool, ENCRYPTION_KEY),
        nativeOAuthConfig: resolver,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const tokPromise = nativeManager.access({
        scope: {
          kind: 'native',
          service,
          userId,
          workspaceId: null,
          expectedCredentialId: natCred.id,
        },
        signal: AbortSignal.timeout(10_000),
      });

      await nativeArrived;
      expect((await maxOneNativePool.query<{ ok: number }>('SELECT 1 AS ok')).rows[0]?.ok).toBe(1);
      const idleInTxRes = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n
         FROM pg_stat_activity
         WHERE datname = current_database()
           AND state = 'idle in transaction'`,
      );
      expect(idleInTxRes.rows[0]?.n).toBe(0);
      releaseNative();

      const fresh = await tokPromise;
      expect(fresh.accessToken).toBe('nat-e2e-at-2');
      expect(fresh.credentialId).toBe(natCred.id);

      const stored = await credentialRepo.getPersonalCredentials(service, userId);
      const dec = decryptCredentials<Record<string, unknown>>(stored!.config, ENCRYPTION_KEY);
      expect(dec).toMatchObject({
        accessToken: 'nat-e2e-at-2',
        refreshToken: 'nat-e2e-rt-2',
        scopes: ['demo:read'],
      });

      // Reconnecting rotates service_credentials.id; stale expectedCredentialId fails closed with CREDENTIAL_BINDING_MISMATCH
      await credentialRepo.upsertPersonalCredentials({
        service,
        userId,
        config: encryptCredentials(
          { accessToken: 'nat-e2e-at-3', refreshToken: 'nat-e2e-rt-3' },
          ENCRYPTION_KEY,
        ),
      });
      await expect(
        nativeManager.access({
          scope: {
            kind: 'native',
            service,
            userId,
            workspaceId: null,
            expectedCredentialId: natCred.id,
          },
          signal: AbortSignal.timeout(5_000),
        }),
      ).rejects.toMatchObject({
        category: 'AUTH_ERROR',
        code: 'CREDENTIAL_BINDING_MISMATCH',
      });
    }, 30_000);

    it('5. P2-02: Org Member runtime_use lease commits cleanly through ExternalConnectorRepo.commitConditionalRefresh on PG16', async () => {
      const { adminActor, memberActor, connector } = await setupOrgOAuthConnector({
        authOwnership: 'shared',
        rotatingRefreshTokens: true,
        tokenEndpointAuthMethod: 'none',
      });

      const cred = await vault.upsertSecret(adminActor, {
        connectorId: connector.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'at-old', refreshToken: 'rt-old' },
        tokenExpiresAt: new Date(Date.now() - 60_000),
      });

      const snap = await vault.acquireRefreshLease(
        connector.id,
        cred.id,
        30_000,
        memberActor,
        { refreshIntent: 'runtime_use' },
      );
      expect(snap.refreshIntent).toBe('runtime_use');

      const nextExpiry = new Date(Date.now() + 3_600_000);
      const commitRes = await connectorRepo.commitConditionalRefresh(
        snap,
        { accessToken: 'at-member-repo-commit', refreshToken: 'rt-member-repo-commit' },
        nextExpiry,
      );
      expect(commitRes).toEqual({ committed: true });

      const active = await vault.getActiveSecretForDispatch(adminActor, connector.id);
      expect(active.secret).toEqual({
        accessToken: 'at-member-repo-commit',
        refreshToken: 'rt-member-repo-commit',
      });

      const row = await db.query<{ status: string; refresh_state: string }>(
        `SELECT status, refresh_state FROM external_connector_credentials WHERE id = $1`,
        [cred.id],
      );
      expect(row.rows[0]).toEqual({ status: 'active', refresh_state: 'idle' });
    }, 30_000);

    it('6. P3-03: CredentialRepo.rotatePersonalSecret and saveCredentials clear credential_refresh_leases on PG16', async () => {
      const userId = await createUser(db, 'p303-user');

      // --- 6A: rotatePersonalSecret cleans pre-existing refreshing lease ---
      const saved = await credentialRepo.saveCredentials(
        'github',
        encryptCredentials({ accessToken: 'gh-at-1', refreshToken: 'gh-rt-1' }, ENCRYPTION_KEY),
        userId,
      );
      const lease = await credentialRepo.acquireNativeRefreshLease(
        { service: 'github', userId, workspaceId: null },
        30_000,
      );
      expect(lease.kind).toBe('acquired');

      const rotRes = await credentialRepo.rotatePersonalSecret({
        service: 'github',
        userId,
        credentialId: saved.id,
        previousRefreshToken: 'gh-rt-1',
        nextRefreshToken: 'gh-rt-2',
        nextAccessToken: 'gh-at-2',
      });
      expect(rotRes).toBe('rotated');

      const leaseCountAfterRotate = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM credential_refresh_leases WHERE credential_id = $1`,
        [saved.id],
      );
      expect(leaseCountAfterRotate.rows[0]?.n).toBe(0);

      // --- 6B: saveCredentials (personal & shared) replaces row while refreshing lease exists without 23503 ---
      const lease2 = await credentialRepo.acquireNativeRefreshLease(
        { service: 'github', userId, workspaceId: null },
        30_000,
      );
      expect(lease2.kind).toBe('acquired');

      const replacedPersonal = await credentialRepo.saveCredentials(
        'github',
        encryptCredentials({ accessToken: 'gh-at-3', refreshToken: 'gh-rt-3' }, ENCRYPTION_KEY),
        userId,
      );
      expect(replacedPersonal.id).not.toBe(saved.id);
      const leaseCountPersonal = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM credential_refresh_leases`,
      );
      expect(leaseCountPersonal.rows[0]?.n).toBe(0);

      const sharedSaved = await credentialRepo.saveCredentials(
        'demo_plugin',
        encryptCredentials({ accessToken: 'sh-at-1', refreshToken: 'sh-rt-1' }, ENCRYPTION_KEY),
      );
      const sharedLease = await credentialRepo.acquireNativeRefreshLease(
        { service: 'demo_plugin', userId: null, workspaceId: null },
        30_000,
      );
      expect(sharedLease.kind).toBe('acquired');

      const sharedReplaced = await credentialRepo.saveCredentials(
        'demo_plugin',
        encryptCredentials({ accessToken: 'sh-at-2', refreshToken: 'sh-rt-2' }, ENCRYPTION_KEY),
      );
      expect(sharedReplaced.id).not.toBe(sharedSaved.id);
      const leaseCountShared = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM credential_refresh_leases`,
      );
      expect(leaseCountShared.rows[0]?.n).toBe(0);
    }, 30_000);

    it('7. P1-02 (Probe C2) & P2-01 (short-TTL expires_in: 30 coalescing) on real PG16', async () => {
      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());

      // --- 7A (P2-01): 2 separate LeaseTokenManager instances + expires_in: 30 + single-use rotating refresh token -> strictly 1 HTTP POST ---
      {
        let hits = 0;
        let currentRt = 'rt-pg-short-1';
        let arrived!: () => void;
        const pArrived = new Promise<void>((r) => {
          arrived = r;
        });
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });

        const srv = await startLoopbackServer(async (_req, res, bodyText) => {
          hits++;
          const form = new URLSearchParams(bodyText);
          if (hits === 1) {
            arrived();
            await gate;
          }
          if (form.get('refresh_token') !== currentRt) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          currentRt = `rt-pg-short-${hits + 1}`;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: `short-tok-${hits}`,
              token_type: 'Bearer',
              refresh_token: currentRt,
              expires_in: 30,
            }),
          );
        });
        cleanups.push(() => srv.close());

        const { adminActor, memberActor, connector } = await setupOrgOAuthConnector({
          tokenUrl: `${srv.baseUrl}/token`,
          tokenEndpointAuthMethod: 'none',
          rotatingRefreshTokens: true,
        });
        await vault.upsertSecret(adminActor, {
          connectorId: connector.id,
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'at-exp', refreshToken: 'rt-pg-short-1' },
          tokenExpiresAt: new Date(Date.now() - 10_000),
        });

        const poolA = new pg.Pool({ connectionString: dbUrl, max: 4 });
        const poolB = new pg.Pool({ connectionString: dbUrl, max: 4 });
        poolA.on('error', () => {});
        poolB.on('error', () => {});
        cleanups.push(() => poolA.end());
        cleanups.push(() => poolB.end());

        const mgrA = new LeaseTokenManager({
          externalVault: new ExternalCredentialVault(poolA, ENCRYPTION_KEY),
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
          waitScheduleMs: [15, 25],
        });
        const baseStoreB = new ExternalVaultLeaseStore(new ExternalCredentialVault(poolB, ENCRYPTION_KEY));
        let sawLeaseActive!: () => void;
        const pSawLeaseActive = new Promise<void>((r) => {
          sawLeaseActive = r;
        });
        const storeB: TokenLeaseStore = {
          readCurrent: (scope) => baseStoreB.readCurrent(scope),
          acquireLease: async (scope, leaseTtlMs) => {
            const res = await baseStoreB.acquireLease(scope, leaseTtlMs);
            if (res.kind === 'lease_active') {
              sawLeaseActive();
            }
            return res;
          },
          commitRefresh: (scope, lease, nextPayload, tokenExpiresAt) =>
            baseStoreB.commitRefresh(scope, lease, nextPayload, tokenExpiresAt),
          invalidateOnAuthError: (scope, lease, reason) =>
            baseStoreB.invalidateOnAuthError(scope, lease, reason),
          releaseOrInvalidateOnFailure: (scope, lease, opts) =>
            baseStoreB.releaseOrInvalidateOnFailure(scope, lease, opts),
          cleanupExpiredLease: (scope, credentialId) =>
            baseStoreB.cleanupExpiredLease(scope, credentialId),
        };
        const mgrB = new LeaseTokenManager({
          externalStore: storeB,
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
          waitScheduleMs: [15, 25],
        });

        const reqA = mgrA.access({
          scope: { kind: 'external', actor: adminActor, connectorId: connector.id },
          signal: AbortSignal.timeout(10_000),
        });
        await pArrived;
        const reqB = mgrB.access({
          scope: { kind: 'external', actor: memberActor, connectorId: connector.id },
          signal: AbortSignal.timeout(10_000),
        });
        await pSawLeaseActive;
        release();

        const [resA, resB] = await Promise.all([reqA, reqB]);
        expect(hits).toBe(1);
        expect(resA.accessToken).toBe('short-tok-1');
        expect(resB.accessToken).toBe('short-tok-1');
      }

      // --- 7B (P1-02 Probe C2): Member A disabled between readCurrent and acquireLease; Admin B joins same sfKey, recovers & refreshes ---
      {
        let hits = 0;
        const srv = await startLoopbackServer((_req, res) => {
          hits++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: 'at-pg16-c2-recovered',
              token_type: 'Bearer',
              refresh_token: 'rt-pg16-c2-next',
              expires_in: 3600,
            }),
          );
        });
        cleanups.push(() => srv.close());

        const { org, adminActor, memberId, memberActor, connector } = await setupOrgOAuthConnector({
          tokenUrl: `${srv.baseUrl}/token`,
          tokenEndpointAuthMethod: 'none',
          rotatingRefreshTokens: true,
        });
        await vault.upsertSecret(adminActor, {
          connectorId: connector.id,
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'at-c2-exp', refreshToken: 'rt-c2-init' },
          tokenExpiresAt: new Date(Date.now() - 10_000),
        });

        const baseStore = new ExternalVaultLeaseStore(vault);
        let memberAcquireEntered!: () => void;
        const pMemberAcquireEntered = new Promise<void>((r) => {
          memberAcquireEntered = r;
        });
        let releaseMemberAcquire!: () => void;
        const pReleaseMemberAcquire = new Promise<void>((r) => {
          releaseMemberAcquire = r;
        });
        let adminReadDone!: () => void;
        const pAdminReadDone = new Promise<void>((r) => {
          adminReadDone = r;
        });

        const store: TokenLeaseStore = {
          readCurrent: async (scope) => {
            const snap = await baseStore.readCurrent(scope);
            if (scope.kind === 'external' && scope.actor.userId === adminActor.userId) {
              adminReadDone();
            }
            return snap;
          },
          acquireLease: async (scope, leaseTtlMs, options) => {
            if (scope.kind === 'external' && scope.actor.userId === memberId) {
              memberAcquireEntered();
              await pReleaseMemberAcquire;
            }
            return baseStore.acquireLease(scope, leaseTtlMs, options);
          },
          commitRefresh: (scope, lease, nextPayload, tokenExpiresAt) =>
            baseStore.commitRefresh(scope, lease, nextPayload, tokenExpiresAt),
          invalidateOnAuthError: (scope, lease, reason) =>
            baseStore.invalidateOnAuthError(scope, lease, reason),
          releaseOrInvalidateOnFailure: (scope, lease, opts) =>
            baseStore.releaseOrInvalidateOnFailure(scope, lease, opts),
          cleanupExpiredLease: (scope, credentialId) =>
            baseStore.cleanupExpiredLease(scope, credentialId),
        };

        const mgr = new LeaseTokenManager({
          externalStore: store,
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });

        const memberPromise = mgr.access({
          scope: { kind: 'external', actor: memberActor, connectorId: connector.id },
          signal: AbortSignal.timeout(10_000),
        });
        await pMemberAcquireEntered;

        const adminPromise = mgr.access({
          scope: { kind: 'external', actor: adminActor, connectorId: connector.id },
          signal: AbortSignal.timeout(10_000),
        });
        await pAdminReadDone;
        await new Promise((r) => setTimeout(r, 25));

        await db.query(
          `UPDATE workspace_members SET status = 'disabled', updated_at = now()
           WHERE workspace_id = $1 AND user_id = $2`,
          [org.id, memberId],
        );
        releaseMemberAcquire();

        await expect(memberPromise).rejects.toMatchObject({
          category: 'AUTH_ERROR',
        });
        const adminTok = await adminPromise;
        expect(adminTok.accessToken).toBe('at-pg16-c2-recovered');
        expect(hits).toBe(1);
      }
    }, 30_000);

    it('8. P2-01: aborts refresh before HTTP and business write when PG16 lease expires after acquireLease returns, leaving rotating lease clean', async () => {
      let refreshHits = 0;
      let businessWriteHits = 0;
      const srv = await startLoopbackServer((_req, res) => {
        refreshHits++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'at-should-never-be-minted',
            token_type: 'Bearer',
            refresh_token: 'rt-should-never-be-rotated',
            expires_in: 3600,
          }),
        );
      });
      cleanups.push(() => srv.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());

      const { adminActor, connector } = await setupOrgOAuthConnector({
        tokenUrl: `${srv.baseUrl}/token`,
        tokenEndpointAuthMethod: 'none',
        rotatingRefreshTokens: true,
      });
      const cred = await vault.upsertSecret(adminActor, {
        connectorId: connector.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'at-p201-pg-exp', refreshToken: 'rt-p201-pg-orig' },
        tokenExpiresAt: new Date(Date.now() - 10_000),
      });

      const baseStore = new ExternalVaultLeaseStore(vault);
      let capturedDbClockSkewMs: number | undefined;
      const delayedStore: TokenLeaseStore = {
        readCurrent: (scope) => baseStore.readCurrent(scope),
        acquireLease: async (scope, leaseTtlMs, options) => {
          const res = await baseStore.acquireLease(scope, leaseTtlMs, options);
          if (res.kind === 'acquired') {
            capturedDbClockSkewMs = res.lease.dbClockSkewMs;
            // Simulate event-loop stall / post-acquire latency exceeding the 200ms PG16 lease TTL
            await new Promise((r) => setTimeout(r, 260));
          }
          return res;
        },
        commitRefresh: (scope, lease, nextPayload, tokenExpiresAt) =>
          baseStore.commitRefresh(scope, lease, nextPayload, tokenExpiresAt),
        invalidateOnAuthError: (scope, lease, reason) =>
          baseStore.invalidateOnAuthError(scope, lease, reason),
        releaseOrInvalidateOnFailure: (scope, lease, opts) =>
          baseStore.releaseOrInvalidateOnFailure(scope, lease, opts),
        cleanupExpiredLease: (scope, credentialId) =>
          baseStore.cleanupExpiredLease(scope, credentialId),
      };

      const mgr = new LeaseTokenManager({
        externalStore: delayedStore,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        leaseTtlMs: 200,
      });

      const runWithToken = async () => {
        await mgr.access({
          scope: { kind: 'external', actor: adminActor, connectorId: connector.id },
          signal: AbortSignal.timeout(10_000),
        });
        businessWriteHits++;
      };

      await expect(runWithToken()).rejects.toMatchObject({
        category: 'NETWORK',
        code: 'OAUTH_REFRESH_LEASE_EXPIRED',
        statusCode: 503,
        retryable: true,
        details: { requestSent: false, code: 'OAUTH_REFRESH_LEASE_EXPIRED' },
      });

      expect(typeof capturedDbClockSkewMs).toBe('number');
      expect(Number.isFinite(capturedDbClockSkewMs)).toBe(true);
      expect(refreshHits).toBe(0);
      expect(businessWriteHits).toBe(0);

      const dbRow = await db.query<{
        status: string;
        refresh_state: string;
        refresh_attempt_id: string | null;
        refresh_lease_expires_at: Date | null;
        encrypted_secret: string | null;
      }>(
        `SELECT status, refresh_state, refresh_attempt_id, refresh_lease_expires_at, encrypted_secret
         FROM external_connector_credentials WHERE id = $1`,
        [cred.id],
      );
      expect(dbRow.rows[0]).toMatchObject({
        status: 'active',
        refresh_state: 'idle',
        refresh_attempt_id: null,
        refresh_lease_expires_at: null,
      });
      const decrypted = decryptCredentials<Record<string, unknown>>(
        dbRow.rows[0]!.encrypted_secret!,
        ENCRYPTION_KEY,
      );
      expect(decrypted.refreshToken).toBe('rt-p201-pg-orig');
    }, 30_000);
  },
);
