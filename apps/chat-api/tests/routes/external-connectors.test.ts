import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  GlobalRateLimiter,
  McpSessionManager,
  SafeHttpClient,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import { createApp } from '../../src/app.js';
import { generateTokens } from '../../src/auth/jwt.js';
import {
  ExternalConnectorRepo,
  MAX_DISCOVERED_TOOLS_PER_CONNECTOR,
  MAX_ENABLED_TOOLS_PER_CONNECTOR,
  MAX_ORG_CONNECTORS,
  MAX_PERSONAL_CONNECTORS,
} from '../../src/db/repositories/external-connector-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { ExternalCredentialVault } from '../../src/services/external/credentials.js';
import type { ConnectorActor } from '../../src/services/external/policy.js';
import { createIsolatedTestSchema, createSyntheticUser, type IsolatedTestContext } from '../helpers/jira-test-db.js';
import { startFakeMcpServer, type FakeMcpServer } from '../../../../scripts/fake-mcp-server.mjs';
import { startFakeOpenApiServer, type FakeOpenApiServer } from '../../../../scripts/fake-openapi-server.mjs';

const JWT_SECRET = 'ext-routes-pg16-jwt-secret-at-least-32-chars';
const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

async function createActiveUser(db: pg.Pool, label: string, role: 'member' | 'admin' = 'member') {
  const id = await createSyntheticUser(db, label, label.toLowerCase().replace(/[^a-z0-9]/g, ''));
  await db.query(`UPDATE users SET role = $2, status = 'active' WHERE id = $1`, [id, role]);
  const userRes = await db.query<{ id: string; email: string; name: string; role: 'member' | 'admin' }>(
    `SELECT id, email, name, role FROM users WHERE id = $1`,
    [id],
  );
  const user = userRes.rows[0]!;
  return {
    ...user,
    token: generateTokens({ id: user.id, email: user.email, name: user.name, role: user.role }, JWT_SECRET).accessToken,
  };
}

async function addOrgMember(
  db: pg.Pool,
  workspaceId: string,
  userId: string,
  role: 'admin' | 'member',
  status: 'active' | 'pending' | 'disabled' = 'active',
) {
  await db.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, status) VALUES ($1, $2, $3, $4)`,
    [workspaceId, userId, role, status],
  );
}

describe.skipIf(!process.env.DATABASE_URL)(
  'Task 3E PG16 routes: /api/external-connectors CRUD, quotas, CAS sync (P1-03), P2-01 & P2-03',
  () => {
    let ctx: IsolatedTestContext;
    let db: pg.Pool;
    let workspaceRepo: WorkspaceRepo;
    let connectorRepo: ExternalConnectorRepo;
    let vault: ExternalCredentialVault;
    const cleanups: Array<() => Promise<void>> = [];

    beforeAll(async () => {
      ctx = await createIsolatedTestSchema({ maxConnections: 10 });
      await ctx.runAllMigrations();
      db = ctx.pool;
      workspaceRepo = new WorkspaceRepo(db);
      connectorRepo = new ExternalConnectorRepo(db, {
        encryptionKey: ENCRYPTION_KEY,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      vault = new ExternalCredentialVault(db, ENCRYPTION_KEY);
    }, 60_000);

    afterAll(async () => {
      await ctx?.cleanup();
    }, 30_000);

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()!();
      }
    });

    beforeEach(async () => {
      await db.query(
        'TRUNCATE external_connector_audit_log, external_connector_credentials, external_connector_tools, external_connectors, workspace_members, workspaces, users CASCADE',
      );
    });

    function buildTestApp(options?: { enabled?: boolean; rateLimit?: { limit: number; windowMs?: number } }) {
      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();
      cleanups.push(() => sessionManager.closeAll());
      const app = createApp({
        jwtSecret: JWT_SECRET,
        userRepo: {
          findById: async (id: string) => {
            const r = await db.query('SELECT id, email, name, role, status FROM users WHERE id = $1', [id]);
            return r.rows[0] ?? null;
          },
        } as any,
        workspaceRepo,
        externalConnectors: {
          enabled: options?.enabled ?? true,
          repo: connectorRepo,
          vault,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
          rateLimit: options?.rateLimit,
        },
      });
      return { app, httpClient, sessionManager };
    }

    it('returns 503 EXTERNAL_CONNECTORS_DISABLED across routes when flag is off, and enforces strict auth + workspace headers', async () => {
      const user = await createActiveUser(db, 'killswitch-u');
      const { app } = buildTestApp({ enabled: false });

      expect((await request(app).get('/api/external-connectors').set('X-Workspace-Id', 'personal')).status).toBe(401);
      const legacy = await request(app).get('/api/external-connectors').set('Authorization', `Bearer ${user.token}`);
      expect(legacy.status).toBe(400);
      expect(legacy.body.code).toBe('WORKSPACE_HEADER_REQUIRED');

      const getOff = await request(app)
        .get('/api/external-connectors')
        .set('Authorization', `Bearer ${user.token}`)
        .set('X-Workspace-Id', 'personal');
      expect(getOff.status).toBe(503);
      expect(getOff.body.code).toBe('EXTERNAL_CONNECTORS_DISABLED');

      const postOff = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${user.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ slug: 'x', displayName: 'X', driverType: 'mcp_http', endpointUrl: 'https://x.example.com/mcp', authType: 'none' });
      expect(postOff.status).toBe(503);
      expect(postOff.body.code).toBe('EXTERNAL_CONNECTORS_DISABLED');
    });

    it('enforces Org Admin vs Member vs Outsider, P2-03 URL secret blocking, OAuth2 rejection, quotas (10/11, 25/26, 60/61, 40/41), and 10/11 rate limits', async () => {
      const orgAdmin = await createActiveUser(db, 'r-org-admin');
      const orgMember = await createActiveUser(db, 'r-org-member');
      const outsider = await createActiveUser(db, 'r-outsider', 'admin');
      const org = await workspaceRepo.create(orgAdmin.id, 'Routes Org', true);
      await addOrgMember(db, org.id, orgMember.id, 'member', 'active');

      const { app } = buildTestApp({ rateLimit: { limit: 200, windowMs: 60_000 } });

      // P2-03 & OAuth2 validation
      const badSecretUrl = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${orgAdmin.token}`)
        .set('X-Workspace-Id', org.id)
        .send({
          slug: 'bad-url-1',
          displayName: 'Bad URL',
          driverType: 'mcp_http',
          endpointUrl: 'https://mcp.example.com/sse?api_key=secret-1',
          authType: 'none',
        });
      expect(badSecretUrl.status).toBe(400);
      expect(badSecretUrl.body.code).toBe('CONNECTOR_URL_SECRET_FORBIDDEN');

      const badOaQuery = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${orgAdmin.token}`)
        .set('X-Workspace-Id', org.id)
        .send({
          slug: 'bad-url-2',
          displayName: 'Bad OA',
          driverType: 'openapi_rest',
          baseUrl: 'https://oa.example.com/v1?foo=bar',
          authType: 'none',
        });
      expect(badOaQuery.status).toBe(400);
      expect(badOaQuery.body.code).toBe('CONNECTOR_URL_SECRET_FORBIDDEN');

      const badOauth = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${orgAdmin.token}`)
        .set('X-Workspace-Id', org.id)
        .send({
          slug: 'oauth-conn',
          displayName: 'OAuth Conn',
          driverType: 'openapi_rest',
          baseUrl: 'https://oa.example.com/v1',
          authType: 'oauth2_pkce',
        });
      expect(badOauth.status).toBe(400);
      expect(badOauth.body.code).toBe('OAUTH2_NOT_ENABLED_IN_PHASE_3');

      // Org Admin creates per_member connector; Member and Outsider forbidden from CRUD
      const createRes = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${orgAdmin.token}`)
        .set('X-Workspace-Id', org.id)
        .send({
          slug: 'crm-org',
          displayName: 'CRM Org',
          driverType: 'openapi_rest',
          baseUrl: 'https://crm.example.com/v1',
          authType: 'bearer',
          authOwnership: 'per_member',
        });
      expect(createRes.status).toBe(201);
      const connId = createRes.body.connector.id as string;

      for (const badToken of [orgMember.token, outsider.token]) {
        const res = await request(app)
          .patch(`/api/external-connectors/${connId}`)
          .set('Authorization', `Bearer ${badToken}`)
          .set('X-Workspace-Id', org.id)
          .send({ displayName: 'Hijacked' });
        expect(res.status).toBe(403);
      }

      // Member CAN store & inspect & revoke own member_grant; outsider gets 403
      const memCred = await request(app)
        .put(`/api/external-connectors/${connId}/credential`)
        .set('Authorization', `Bearer ${orgMember.token}`)
        .set('X-Workspace-Id', org.id)
        .send({ credentialKind: 'member_grant', secretPayload: { accessToken: 'mem-secret-xyz' } });
      expect(memCred.status).toBe(200);
      expect(JSON.stringify(memCred.body)).not.toContain('mem-secret-xyz');

      const memDetail = await request(app)
        .get(`/api/external-connectors/${connId}`)
        .set('Authorization', `Bearer ${orgMember.token}`)
        .set('X-Workspace-Id', org.id);
      expect(memDetail.status).toBe(200);
      expect(memDetail.body.credentials).toHaveLength(1);
      expect(JSON.stringify(memDetail.body)).not.toContain('mem-secret-xyz');

      expect(
        (
          await request(app)
            .get(`/api/external-connectors/${connId}`)
            .set('Authorization', `Bearer ${outsider.token}`)
            .set('X-Workspace-Id', org.id)
        ).status,
      ).toBe(403);

      // Org quota 25/26 & Personal quota 10/11 via HTTP
      for (let i = 1; i < MAX_ORG_CONNECTORS; i++) {
        const r = await request(app)
          .post('/api/external-connectors')
          .set('Authorization', `Bearer ${orgAdmin.token}`)
          .set('X-Workspace-Id', org.id)
          .send({
            slug: `org-q-${i}`,
            displayName: `Org Q ${i}`,
            driverType: 'mcp_http',
            endpointUrl: `https://mcp${i}.example.com/rpc`,
            authType: 'none',
          });
        expect(r.status).toBe(201);
      }
      const org26 = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${orgAdmin.token}`)
        .set('X-Workspace-Id', org.id)
        .send({
          slug: 'org-q-over',
          displayName: 'Org Q Over',
          driverType: 'mcp_http',
          endpointUrl: 'https://mcp-over.example.com/rpc',
          authType: 'none',
        });
      expect(org26.status).toBe(409);
      expect(org26.body.code).toBe('CONNECTOR_QUOTA_EXCEEDED');

      for (let i = 0; i < MAX_PERSONAL_CONNECTORS; i++) {
        const r = await request(app)
          .post('/api/external-connectors')
          .set('Authorization', `Bearer ${orgMember.token}`)
          .set('X-Workspace-Id', 'personal')
          .send({
            slug: `pers-q-${i}`,
            displayName: `Pers Q ${i}`,
            driverType: 'mcp_http',
            endpointUrl: `https://pmcp${i}.example.com/rpc`,
            authType: 'none',
          });
        expect(r.status).toBe(201);
      }
      const pers11 = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${orgMember.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'pers-q-over',
          displayName: 'Pers Q Over',
          driverType: 'mcp_http',
          endpointUrl: 'https://pmcp-over.example.com/rpc',
          authType: 'none',
        });
      expect(pers11.status).toBe(409);
      expect(pers11.body.code).toBe('CONNECTOR_QUOTA_EXCEEDED');

      // 40/41 enabled tools quota & 60/61 discovered tools boundary
      const adminActor: ConnectorActor = { userId: orgAdmin.id, workspaceMode: 'organization', workspaceId: org.id };
      await expect(
        connectorRepo.syncDiscoveredTools(
          adminActor,
          connId,
          Array.from({ length: MAX_DISCOVERED_TOOLS_PER_CONNECTOR + 1 }, (_, idx) => ({
            toolKey: `t_${idx}`,
            inputSchema: { type: 'object', properties: {} },
            outputSchema: { type: 'object', properties: {} },
            transportSpec: { method: 'GET', path: `/t/${idx}` },
          })),
        ),
      ).rejects.toMatchObject({ status: 400, code: 'TOOL_DISCOVERY_LIMIT_EXCEEDED' });

      const synced42 = await connectorRepo.syncDiscoveredTools(
        adminActor,
        connId,
        Array.from({ length: MAX_ENABLED_TOOLS_PER_CONNECTOR + 2 }, (_, idx) => ({
          toolKey: `op_${idx}`,
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { data: { type: 'object' } } },
          transportSpec: { method: 'GET', path: `/ops/${idx}` },
        })),
      );
      let pv = synced42.policyVersion;
      for (let i = 0; i < MAX_ENABLED_TOOLS_PER_CONNECTOR; i++) {
        const t = synced42.tools.find((x) => x.toolKey === `op_${i}`)!;
        const r = await request(app)
          .put(`/api/external-connectors/${connId}/tools/op_${i}/policy`)
          .set('Authorization', `Bearer ${orgAdmin.token}`)
          .set('X-Workspace-Id', org.id)
          .send({
            expectedDefinitionHash: t.definitionHash,
            expectedPolicyVersion: pv,
            sideEffect: 'read',
            riskLevel: 'low',
          });
        expect(r.status).toBe(200);
        pv = r.body.policyVersion;
      }
      const overTool = synced42.tools.find((x) => x.toolKey === 'op_40')!;
      const tool41Res = await request(app)
        .put(`/api/external-connectors/${connId}/tools/op_40/policy`)
        .set('Authorization', `Bearer ${orgAdmin.token}`)
        .set('X-Workspace-Id', org.id)
        .send({
          expectedDefinitionHash: overTool.definitionHash,
          expectedPolicyVersion: pv,
          sideEffect: 'read',
          riskLevel: 'low',
        });
      expect(tool41Res.status).toBe(409);
      expect(tool41Res.body.code).toBe('ENABLED_TOOL_QUOTA_EXCEEDED');

      // Default 10/11 CRUD/sync rate limit returns 429 TOO_MANY_REQUESTS + Retry-After
      const { app: defaultLimitedApp } = buildTestApp();
      for (let i = 0; i < 10; i++) {
        const r = await request(defaultLimitedApp)
          .patch(`/api/external-connectors/${connId}`)
          .set('Authorization', `Bearer ${orgAdmin.token}`)
          .set('X-Workspace-Id', org.id)
          .send({ displayName: `Renamed ${i}` });
        expect(r.status).toBe(200);
      }
      const limited11 = await request(defaultLimitedApp)
        .patch(`/api/external-connectors/${connId}`)
        .set('Authorization', `Bearer ${orgAdmin.token}`)
        .set('X-Workspace-Id', org.id)
        .send({ displayName: 'Renamed 11' });
      expect(limited11.status).toBe(429);
      expect(limited11.body.code).toBe('TOO_MANY_REQUESTS');
      expect(limited11.headers['retry-after']).toBeDefined();
    }, 30_000);

    it('P1-03 PG16: truncated MCP sync preserves page-6 enabled tools, concurrent stale syncs reject 409 CONNECTOR_SYNC_STALE, and OpenAPI import rolls back atomically', async () => {
      const owner = await createActiveUser(db, 'sync-cas-owner');
      const { app, sessionManager } = buildTestApp({ rateLimit: { limit: 100, windowMs: 60_000 } });

      // 65 tools across >5 pages (only 60 returned -> truncated=true)
      const mcpTools65 = Array.from({ length: 65 }, (_, i) => ({
        name: `item_op_${i}`,
        description: `Op ${i}`,
        inputSchema: { type: 'object', properties: {} },
      }));
      const mcpServer = await startFakeMcpServer({
        tools: mcpTools65,
        pageSize: 15,
      });
      cleanups.push(() => mcpServer.close());

      const createdMcp = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'big-mcp',
          displayName: 'Big MCP',
          driverType: 'mcp_http',
          endpointUrl: mcpServer.url('/mcp').href,
          authType: 'none',
        });
      expect(createdMcp.status).toBe(201);
      const mcpId = createdMcp.body.connector.id as string;

      // Seed page-6 tool #64 as already approved & enabled in PG16
      const actor: ConnectorActor = { userId: owner.id, workspaceMode: 'personal', workspaceId: null };
      const preSync = await connectorRepo.syncDiscoveredTools(actor, mcpId, [
        {
          toolKey: 'item_op_64',
          title: 'Item 64',
          description: 'Page 6 tool',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { contentText: { type: 'string' }, isError: { const: false } } },
          transportSpec: { mcpToolName: 'item_op_64', protocolVersion: '2025-06-18' },
        },
      ]);
      const preOp64 = preSync.tools.find((t) => t.toolKey === 'item_op_64')!;
      await connectorRepo.approveToolPolicy(actor, mcpId, 'item_op_64', {
        expectedDefinitionHash: preOp64.definitionHash,
        expectedPolicyVersion: preSync.policyVersion,
        sideEffect: 'read',
        riskLevel: 'low',
      });

      // Live truncated MCP sync via HTTP (hits 60 tool cap / 5 pages -> truncated: true)
      const truncSync = await request(app)
        .post(`/api/external-connectors/${mcpId}/sync`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({});
      expect(truncSync.status).toBe(200);
      expect(truncSync.body.truncated).toBe(true);
      expect(truncSync.body.disappearedTools).toEqual([]);

      const afterTruncTools = await connectorRepo.listToolsForConnector(actor, mcpId);
      const keptOp64 = afterTruncTools.find((t) => t.toolKey === 'item_op_64')!;
      expect(keptOp64.discoveryStatus).toBe('present');
      expect(keptOp64.policyStatus).toBe('enabled');

      // Concurrent stale sync #1: authConfigVersion drift (Sync A slow, admin updates endpoint + Sync B completes -> Sync A 409)
      mcpServer.setTools([{ name: 'sync_a_tool', description: 'Slow A', inputSchema: { type: 'object', properties: {} } }]);
      const mcpServer2 = await startFakeMcpServer({
        tools: [{ name: 'sync_b_tool', description: 'Fast B', inputSchema: { type: 'object', properties: {} } }],
      });
      cleanups.push(() => mcpServer2.close());
      const beforeToolsListCount = mcpServer.methods.filter((m) => m === 'tools/list').length;
      mcpServer.setFault('tools/list', { once: true, delayMs: 500 });

      // Supertest requests are lazy thenables; invoke Promise.resolve(...) to dispatch Sync A immediately.
      const syncAPromise = Promise.resolve(
        request(app)
          .post(`/api/external-connectors/${mcpId}/sync`)
          .set('Authorization', `Bearer ${owner.token}`)
          .set('X-Workspace-Id', 'personal')
          .send({}),
      );

      // Wait deterministically until Sync A has read snapshot v1 and entered delayed tools/list on mcpServer
      const waitDeadline = Date.now() + 3000;
      while (
        mcpServer.methods.filter((m) => m === 'tools/list').length <= beforeToolsListCount &&
        Date.now() < waitDeadline
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(mcpServer.methods.filter((m) => m === 'tools/list').length).toBeGreaterThan(
        beforeToolsListCount,
      );

      const patchRes = await request(app)
        .patch(`/api/external-connectors/${mcpId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ endpointUrl: mcpServer2.url('/mcp').href });
      expect(patchRes.status).toBe(200);
      expect(sessionManager.size).toBe(0);

      const syncBRes = await request(app)
        .post(`/api/external-connectors/${mcpId}/sync`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({});
      expect(syncBRes.status).toBe(200);

      const syncARes = await syncAPromise;
      expect(syncARes.status).toBe(409);
      expect(syncARes.body.code).toBe('CONNECTOR_SYNC_STALE');
      const finalMcpTools = await connectorRepo.listToolsForConnector(actor, mcpId);
      expect(finalMcpTools.some((t) => t.toolKey === 'sync_a_tool')).toBe(false);
      expect(finalMcpTools.find((t) => t.toolKey === 'sync_b_tool')?.discoveryStatus).toBe('present');

      // Concurrent same-version sync race -> one wins, one fails 409 CONNECTOR_SYNC_STALE via syncEpoch
      const freshSnap = await connectorRepo.getConnectorForSync(actor, mcpId);
      const [c1, c2] = await Promise.allSettled([
        connectorRepo.syncDiscoveredTools(actor, mcpId, [{ toolKey: 'race_1', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, transportSpec: { mcpToolName: 'race_1' } }], {
          expectedSyncEpoch: freshSnap.syncEpoch,
          expectedAuthConfigVersion: freshSnap.authConfigVersion,
        }),
        connectorRepo.syncDiscoveredTools(actor, mcpId, [{ toolKey: 'race_2', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, transportSpec: { mcpToolName: 'race_2' } }], {
          expectedSyncEpoch: freshSnap.syncEpoch,
          expectedAuthConfigVersion: freshSnap.authConfigVersion,
        }),
      ]);
      expect([c1, c2].filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejectedSync = [c1, c2].find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(rejectedSync.reason).toMatchObject({ status: 409, code: 'CONNECTOR_SYNC_STALE' });

      // Atomic OpenAPI import + rollback check
      const oaServer = await startFakeOpenApiServer({});
      cleanups.push(() => oaServer.close());
      const oaConn = await connectorRepo.createConnector(actor, {
        slug: 'oa-atomic',
        displayName: 'OA Atomic',
        driverType: 'openapi_rest',
        baseUrl: oaServer.baseUrl.href,
        authType: 'none',
      });
      // 1. Pre-write CAS conflict short-circuits cleanly (409 CONNECTOR_SYNC_STALE) leaving spec & tools untouched
      await expect(
        connectorRepo.syncDiscoveredTools(
          actor,
          oaConn.id,
          [{ toolKey: 'valid_one', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, transportSpec: { method: 'GET', path: '/a' } }],
          {
            expectedPolicyVersion: oaConn.policyVersion + 99,
            specUpdate: { specSha256: 'a'.repeat(64), rawSpecJson: { openapi: '3.0.3' } },
          },
        ),
      ).rejects.toMatchObject({ status: 409, code: 'CONNECTOR_SYNC_STALE' });

      // 2. Genuine mid-transaction PostgreSQL rollback after INSERT INTO external_connector_tools writes inside the tx
      let insertedToolQueries = 0;
      const origConnect = db.connect.bind(db);
      const failingPool = {
        query: db.query.bind(db),
        connect: async () => {
          const client = await origConnect();
          const origQuery = client.query.bind(client) as (...args: any[]) => Promise<any>;
          return {
            query: (...args: any[]) => {
              const sql = typeof args[0] === 'string' ? args[0] : (args[0]?.text ?? '');
              if (sql.includes('INSERT INTO external_connector_tools')) {
                insertedToolQueries += 1;
              }
              if (sql.includes('UPDATE external_connectors')) {
                return origQuery('SELECT 1 / 0');
              }
              return origQuery(...args);
            },
            release: (err?: Error | boolean) => client.release(err),
          };
        },
      } as unknown as pg.Pool;
      const failingRepo = new ExternalConnectorRepo(failingPool, {
        encryptionKey: ENCRYPTION_KEY,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      await expect(
        failingRepo.syncDiscoveredTools(
          actor,
          oaConn.id,
          [
            { toolKey: 'valid_one', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, transportSpec: { method: 'GET', path: '/a' } },
            { toolKey: 'valid_two', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, transportSpec: { method: 'GET', path: '/b' } },
          ],
          {
            specUpdate: { specSha256: 'b'.repeat(64), rawSpecJson: { openapi: '3.0.3', info: { title: 'RolledBack' } } },
          },
        ),
      ).rejects.toThrow(/division by zero/i);
      expect(insertedToolQueries).toBe(2);

      const rawConn = await db.query<{
        spec_sha256: string | null;
        raw_spec_json: unknown;
        policy_version: number;
        last_synced_at: Date | null;
      }>(
        `SELECT spec_sha256, raw_spec_json, policy_version, last_synced_at FROM external_connectors WHERE id = $1`,
        [oaConn.id],
      );
      expect(rawConn.rows[0]!.spec_sha256).toBeNull();
      expect(rawConn.rows[0]!.raw_spec_json).toBeNull();
      expect(rawConn.rows[0]!.policy_version).toBe(oaConn.policyVersion);
      expect(rawConn.rows[0]!.last_synced_at).toBeNull();
      const rolledBackToolsCount = await db.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM external_connector_tools WHERE connector_id = $1`,
        [oaConn.id],
      );
      expect(rolledBackToolsCount.rows[0]!.cnt).toBe(0);
      expect(await connectorRepo.listToolsForConnector(actor, oaConn.id)).toEqual([]);

      // Valid import via HTTP persists spec_sha256, raw_spec_json & tools atomically
      const impRes = await request(app)
        .post(`/api/external-connectors/${oaConn.id}/import`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ specText: JSON.stringify(oaServer.spec) });
      expect(impRes.status).toBe(200);
      expect(impRes.body.specSha256).toMatch(/^[0-9a-f]{64}$/);
      const persistedConn = await db.query<{ spec_sha256: string | null; raw_spec_json: unknown }>(
        `SELECT spec_sha256, raw_spec_json FROM external_connectors WHERE id = $1`,
        [oaConn.id],
      );
      expect(persistedConn.rows[0]!.spec_sha256).toBe(impRes.body.specSha256);
      expect(persistedConn.rows[0]!.raw_spec_json).toBeTruthy();
    }, 30_000);
  },
);
