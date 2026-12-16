import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { encryptCredentials, StepError } from '@wap/tool-adapters';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import {
  ExternalConnectorRepo,
  MAX_DISCOVERED_TOOLS_PER_CONNECTOR,
  MAX_ENABLED_TOOLS_PER_CONNECTOR,
} from '../../src/db/repositories/external-connector-repo.js';
import {
  ExternalCredentialVault,
  executeConditionalRefreshUpdate,
  invalidateGrants,
} from '../../src/services/external/credentials.js';
import {
  canonicalJson,
  classifyInitialToolPolicy,
  computeAuthConfigHash,
  computeDefinitionHash,
  ConnectorPolicyError,
  validateParamAllowlists,
  validatePolicyApprovalTransition,
  type ConnectorActor,
} from '../../src/services/external/policy.js';

const MIGRATE_SCRIPT = fileURLToPath(new URL('../../../../db/v3/migrate.mjs', import.meta.url));
const ENCRYPTION_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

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

async function addOrgAdmin(db: pg.Pool, workspaceId: string, userId: string): Promise<void> {
  await db.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, status)
     VALUES ($1, $2, 'admin', 'active')`,
    [workspaceId, userId],
  );
}

async function waitForBlockedApp(pool: pg.Pool, applicationNames: string[], timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await pool.query<{ count: string }>(
      `SELECT count(DISTINCT a.pid)::text AS count
       FROM pg_locks l
       JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE l.granted = false
         AND a.datname = current_database()
         AND a.application_name = ANY($1)`,
      [applicationNames],
    );
    if (Number(res.rows[0]?.count ?? '0') >= applicationNames.length) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for blocked query from [${applicationNames.join(', ')}]`);
}

describe.skipIf(!process.env.DATABASE_URL)(
  'Task 2D integration: connector policy engine, anti-rug-pull, grant invalidation & R2-04 refresh races (PG16)',
  () => {
    let adminPool: pg.Pool;
    let dbName: string;
    let dbUrl: string;
    let db: pg.Pool;
    let workspaceRepo: WorkspaceRepo;
    let connectorRepo: ExternalConnectorRepo;
    let vault: ExternalCredentialVault;

    beforeAll(async () => {
      const rawUrl = process.env.DATABASE_URL!;
      dbName = `conn_pol_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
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
      connectorRepo = new ExternalConnectorRepo(db, { encryptionKey: ENCRYPTION_KEY });
      vault = new ExternalCredentialVault(db, ENCRYPTION_KEY);
    }, 60_000);

    afterAll(async () => {
      await db?.end().catch(() => {});
      if (adminPool) {
        await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
        await adminPool.end().catch(() => {});
      }
    }, 30_000);

    beforeEach(async () => {
      await db.query(
        'TRUNCATE external_connector_audit_log, external_connector_credentials, external_connector_tools, external_connectors, workspaces, users CASCADE',
      );
    });

    it('produces deterministic canonicalJson and hashes regardless of key insertion order', () => {
      const a = canonicalJson({ z: 1, a: { y: true, x: 'hi', undef: undefined }, arr: [{ b: 2, a: 1 }] });
      const b = canonicalJson({ arr: [{ a: 1, b: 2 }], a: { x: 'hi', y: true }, z: 1 });
      expect(a).toBe(b);
      expect(a).toBe('{"a":{"x":"hi","y":true},"arr":[{"a":1,"b":2}],"z":1}');

      const h1 = computeAuthConfigHash({
        authType: 'bearer',
        authOwnership: 'shared',
        endpointOrigin: 'https://api.example.com',
        authConfig: { b: 2, a: 1 },
      });
      const h2 = computeAuthConfigHash({
        authType: 'bearer',
        authOwnership: 'shared',
        endpointOrigin: 'https://api.example.com',
        authConfig: { a: 1, b: 2 },
      });
      expect(h1).toMatch(/^[0-9a-f]{64}$/);
      expect(h1).toBe(h2);

      const d1 = computeDefinitionHash({
        fullToolName: 'ext.crm.get',
        description: 'Get',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        outputSchema: { type: 'object', properties: { data: { type: 'object' } } },
        transportSpec: { method: 'GET', path: '/items/{id}' },
      });
      const d2 = computeDefinitionHash({
        fullToolName: 'ext.crm.get',
        description: 'Get',
        inputSchema: { properties: { id: { type: 'string' } }, type: 'object' },
        outputSchema: { properties: { data: { type: 'object' } }, type: 'object' },
        transportSpec: { path: '/items/{id}', method: 'GET' },
      });
      expect(d1).toMatch(/^[0-9a-f]{64}$/);
      expect(d1).toBe(d2);
    });

    it('invalidates grants and requires tool reapproval when endpoint URL changes even with same origin and different path, blocking stale dispatch', async () => {
      const ownerId = await createUser(db, 'url-owner');
      const actor: ConnectorActor = {
        userId: ownerId,
        workspaceMode: 'personal',
        workspaceId: null,
      };

      const connector = await connectorRepo.createConnector(actor, {
        slug: 'billing-api',
        displayName: 'Billing API',
        driverType: 'openapi_rest',
        baseUrl: 'https://api.example.com/v1',
        authType: 'bearer',
        authOwnership: 'shared',
        authConfig: { prefix: 'Bearer' },
      });

      const synced = await connectorRepo.syncDiscoveredTools(actor, connector.id, [
        {
          toolKey: 'create_invoice',
          title: 'Create Invoice',
          description: 'Create an invoice',
          inputSchema: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] },
          outputSchema: { type: 'object', properties: { data: { type: 'object' } } },
          transportSpec: { method: 'POST', path: '/invoices' },
        },
      ]);

      await connectorRepo.approveToolPolicy(actor, connector.id, 'create_invoice', {
        expectedDefinitionHash: synced.tools[0]!.definitionHash,
        expectedPolicyVersion: connector.policyVersion,
        sideEffect: 'write',
        riskLevel: 'medium',
      });

      await vault.upsertSecret(actor, {
        connectorId: connector.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'tok-v1' },
      });

      const bindingsBefore = await connectorRepo.forActor({
        userId: ownerId,
        workspaceMode: 'personal',
        workspaceId: null,
      });
      expect(bindingsBefore).toHaveLength(1);
      const staleBinding = bindingsBefore[0]!.credentialBinding!;

      // Simulate active refresh lease on credential just before URL change
      await vault.acquireRefreshLease(connector.id, staleBinding.credentialId, 30_000, actor);

      // Update baseUrl with SAME origin (https://api.example.com) but DIFFERENT path (/v2)
      const updated = await connectorRepo.updateConnectorConfig(actor, connector.id, {
        baseUrl: 'https://api.example.com/v2',
      });
      expect(updated.endpointOrigin).toBe('https://api.example.com');
      expect(updated.baseUrl).toBe('https://api.example.com/v2');
      expect(updated.authConfigVersion).toBe(connector.authConfigVersion + 1);
      expect(updated.policyVersion).toBeGreaterThan(connector.policyVersion + 1);

      // Verify DB credential row atomically wiped & reset
      const credRow = await db.query<{
        status: string;
        identity_version: number;
        encrypted_secret: string | null;
        refresh_attempt_id: string | null;
        refresh_lease_expires_at: Date | null;
        refresh_state: string;
      }>(
        `SELECT status, identity_version, encrypted_secret, refresh_attempt_id, refresh_lease_expires_at, refresh_state
         FROM external_connector_credentials WHERE id = $1`,
        [staleBinding.credentialId],
      );
      const {
        encrypted_secret: secret,
        refresh_attempt_id: attempt,
        refresh_lease_expires_at: lease,
        status,
        identity_version: identityVersion,
        refresh_state: refreshState,
      } = credRow.rows[0]!;
      expect([secret, attempt, lease]).toEqual([null, null, null]);
      expect(status).toBe('reconnect_required');
      expect(refreshState).toBe('idle');
      expect(identityVersion).toBe(2);

      // Enabled tool must drop to needs_reapproval
      const toolsAfter = await connectorRepo.listToolsForConnector(actor, connector.id);
      expect(toolsAfter[0]!.policyStatus).toBe('needs_reapproval');

      // Audit log recorded without secret
      const audits = await connectorRepo.listAuditLogsForActor(actor, connector.id);
      expect(audits.some((a) => a.action === 'credentials_invalidated_on_config_change')).toBe(true);
      expect(JSON.stringify(audits)).not.toContain('tok-v1');

      // forActor returns empty & stale CredentialBinding dispatch makes 0 outbound calls
      expect(
        await connectorRepo.forActor({
          userId: ownerId,
          workspaceMode: 'personal',
          workspaceId: null,
        }),
      ).toEqual([]);

      let staleCalls = 0;
      await expect(
        (async () => {
          await vault.getActiveSecretForDispatch(actor, connector.id, staleBinding);
          staleCalls++;
        })(),
      ).rejects.toMatchObject({
        category: 'AUTH_ERROR',
        code: 'CREDENTIAL_BINDING_MISMATCH',
        retryable: false,
        details: expect.objectContaining({ requestSent: false }),
      });
      expect(staleCalls).toBe(0);
    });

    it('enforces concurrent admin CAS on approveToolPolicy (1 succeeds, 1 gets 409 POLICY_VERSION_CONFLICT) and policy transition rules', async () => {
      const admin1 = await createUser(db, 'cas-admin-1');
      const admin2 = await createUser(db, 'cas-admin-2');
      const org = await workspaceRepo.create(admin1, 'CAS Org', true);
      await addOrgAdmin(db, org.id, admin2);

      const actor1: ConnectorActor = {
        userId: admin1,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'admin',
        membershipStatus: 'active',
      };
      const actor2: ConnectorActor = {
        userId: admin2,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'admin',
        membershipStatus: 'active',
      };

      // 1. Fail-closed initial classifications
      expect(classifyInitialToolPolicy('mcp_http', 'GET')).toEqual({
        sideEffect: 'write',
        riskLevel: 'high',
        policyStatus: 'pending_review',
      });
      expect(classifyInitialToolPolicy('openapi_rest', 'GET')).toEqual({
        sideEffect: 'read',
        riskLevel: 'low',
        policyStatus: 'pending_review',
      });
      expect(classifyInitialToolPolicy('openapi_rest', 'DELETE')).toEqual({
        sideEffect: 'write',
        riskLevel: 'high',
        policyStatus: 'pending_review',
      });
      expect(classifyInitialToolPolicy('openapi_rest', 'POST')).toEqual({
        sideEffect: 'write',
        riskLevel: 'medium',
        policyStatus: 'pending_review',
      });

      // 2. OpenAPI downgrade prohibitions
      for (const method of ['PUT', 'PATCH', 'DELETE']) {
        expect(() =>
          validatePolicyApprovalTransition({
            driverType: 'openapi_rest',
            transportSpec: { method, path: '/res' },
            requestedSideEffect: 'read',
            requestedRiskLevel: 'low',
            allowPostRead: true,
          }),
        ).toThrow(ConnectorPolicyError);
      }
      expect(() =>
        validatePolicyApprovalTransition({
          driverType: 'openapi_rest',
          transportSpec: { method: 'POST', path: '/search' },
          requestedSideEffect: 'read',
          requestedRiskLevel: 'low',
          allowPostRead: false,
        }),
      ).toThrow(ConnectorPolicyError);

      expect(
        validatePolicyApprovalTransition({
          driverType: 'openapi_rest',
          transportSpec: { method: 'POST', path: '/search' },
          requestedSideEffect: 'read',
          requestedRiskLevel: 'medium',
          allowPostRead: true,
          paramAllowlists: { env: ['staging'], region: { prefixes: ['ap-'] }, code: { patterns: ['^[A-Z]{3}$'] } },
        }),
      ).toMatchObject({ sideEffect: 'read', riskLevel: 'medium', allowPostRead: true });

      // Clamp allowPostRead to false when approved as write
      expect(
        validatePolicyApprovalTransition({
          driverType: 'openapi_rest',
          transportSpec: { method: 'POST', path: '/create' },
          requestedSideEffect: 'write',
          requestedRiskLevel: 'medium',
          allowPostRead: true,
        }),
      ).toMatchObject({ sideEffect: 'write', allowPostRead: false });

      // Reject malformed dotted allowlist paths and oversized regex patterns
      for (const badAllowlists of [
        { 'a..b': ['x'] },
        { '.env': ['staging'] },
        { 'a.__proto__': ['x'] },
        { code: { pattern: 'a'.repeat(257) } },
      ]) {
        expect(() =>
          validatePolicyApprovalTransition({
            driverType: 'openapi_rest',
            transportSpec: { method: 'GET', path: '/search' },
            requestedSideEffect: 'read',
            requestedRiskLevel: 'low',
            paramAllowlists: badAllowlists,
          }),
        ).toThrow(ConnectorPolicyError);
      }

      // 3. Param allowlist post-resolve checks (including dotted-key shadowing bypass protection)
      const allowlists = {
        env: ['staging', 'dev'],
        limit: [10, 20],
        repo: { prefixes: ['acme/'] },
        ticket: { patterns: ['^OPS-\\d+$'] },
        'filter.env': ['staging'],
      };
      expect(() =>
        validateParamAllowlists(
          { env: 'staging', limit: 10, repo: 'acme/app', ticket: 'OPS-42', filter: { env: 'staging' } },
          allowlists,
        ),
      ).not.toThrow();

      for (const badArgs of [
        { env: 'prod', limit: 10, repo: 'acme/app', ticket: 'OPS-42', filter: { env: 'staging' } },
        { limit: 10, repo: 'acme/app', ticket: 'OPS-42', filter: { env: 'staging' } }, // missing env -> fail closed
        { env: 'staging', limit: 99, repo: 'acme/app', ticket: 'OPS-42', filter: { env: 'staging' } },
        { env: 'staging', limit: 10, repo: 'evil/app', ticket: 'OPS-42', filter: { env: 'staging' } },
        { env: 'staging', limit: 10, repo: 'acme/app', ticket: 'DROP-1', filter: { env: 'staging' } },
        // Dotted-key bypass / shadow-key attacks
        { env: 'staging', limit: 10, repo: 'acme/app', ticket: 'OPS-42', 'filter.env': 'staging', filter: { env: 'prod' } },
        { env: 'staging', limit: 10, repo: 'acme/app', ticket: 'OPS-42', 'filter.env': 'staging', filter: { env: 'staging' } },
        { env: 'staging', limit: 10, repo: 'acme/app', ticket: 'OPS-42', 'filter.env': 'staging' },
      ]) {
        try {
          validateParamAllowlists(badArgs, allowlists);
          throw new Error('Expected validateParamAllowlists to fail');
        } catch (err) {
          expect(err).toBeInstanceOf(StepError);
          expect(err).toMatchObject({
            category: 'AUTH_ERROR',
            code: 'PARAM_ALLOWLIST_DENIED',
            retryable: false,
            details: expect.objectContaining({ requestSent: false }),
          });
        }
      }

      // 4. Create OpenAPI connector and test concurrent CAS approval
      const connector = await connectorRepo.createConnector(actor1, {
        slug: 'orders-api',
        displayName: 'Orders API',
        driverType: 'openapi_rest',
        baseUrl: 'https://orders.example.com/api',
        authType: 'none',
      });

      const syncRes = await connectorRepo.syncDiscoveredTools(actor1, connector.id, [
        {
          toolKey: 'search_orders',
          title: 'Search Orders',
          description: 'Search orders',
          inputSchema: { type: 'object', properties: { env: { type: 'string' } } },
          outputSchema: { type: 'object', properties: { data: { type: 'array' } } },
          transportSpec: { method: 'POST', path: '/orders/search' },
          serverHints: { readOnlyHint: true },
        },
        {
          toolKey: 'delete_order',
          title: 'Delete Order',
          description: 'Delete order',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
          outputSchema: { type: 'object', properties: { data: { type: 'null' } } },
          transportSpec: { method: 'DELETE', path: '/orders/{id}' },
        },
      ]);
      const searchTool = syncRes.tools.find((t) => t.toolKey === 'search_orders')!;

      // Stale definitionHash rejected
      await expect(
        connectorRepo.approveToolPolicy(actor1, connector.id, 'search_orders', {
          expectedDefinitionHash: '0'.repeat(64),
          expectedPolicyVersion: connector.policyVersion,
          sideEffect: 'read',
          riskLevel: 'low',
          allowPostRead: true,
        }),
      ).rejects.toMatchObject({ status: 409, code: 'POLICY_VERSION_CONFLICT' });

      // Concurrent approval by 2 admins with same expectedPolicyVersion
      const [r1, r2] = await Promise.allSettled([
        connectorRepo.approveToolPolicy(actor1, connector.id, 'search_orders', {
          expectedDefinitionHash: searchTool.definitionHash,
          expectedPolicyVersion: connector.policyVersion,
          sideEffect: 'read',
          riskLevel: 'low',
          allowPostRead: true,
          paramAllowlists: { env: ['staging'] },
        }),
        connectorRepo.approveToolPolicy(actor2, connector.id, 'search_orders', {
          expectedDefinitionHash: searchTool.definitionHash,
          expectedPolicyVersion: connector.policyVersion,
          sideEffect: 'write',
          riskLevel: 'high',
        }),
      ]);

      const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
      const rejected = [r1, r2].filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        status: 409,
        code: 'POLICY_VERSION_CONFLICT',
      });

      const policyAfterApprove = (fulfilled[0] as PromiseFulfilledResult<any>).value.policyVersion;
      expect(policyAfterApprove).toBe(connector.policyVersion + 1);

      // Re-approving with updated riskLevel / paramAllowlists bumps policy_version again
      const reapproved = await connectorRepo.approveToolPolicy(actor2, connector.id, 'search_orders', {
        expectedDefinitionHash: searchTool.definitionHash,
        expectedPolicyVersion: policyAfterApprove,
        sideEffect: 'read',
        riskLevel: 'medium',
        allowPostRead: true,
        paramAllowlists: { env: ['staging', 'prod'] },
      });
      expect(reapproved.policyVersion).toBe(policyAfterApprove + 1);
    });

    it('detects rug-pull on syncDiscoveredTools, disables disappeared tools, and enforces tool discovery/enable caps (60/40)', async () => {
      const ownerId = await createUser(db, 'sync-owner');
      const actor: ConnectorActor = {
        userId: ownerId,
        workspaceMode: 'personal',
        workspaceId: null,
      };

      const connector = await connectorRepo.createConnector(actor, {
        slug: 'mcp-suite',
        displayName: 'MCP Suite',
        driverType: 'mcp_http',
        endpointUrl: 'https://mcp.example.com/rpc',
        authType: 'none',
      });

      // Reject > 60 discovered tools
      const tooManyTools = Array.from({ length: MAX_DISCOVERED_TOOLS_PER_CONNECTOR + 1 }, (_, i) => ({
        toolKey: `tool_${i}`,
        title: `Tool ${i}`,
        description: `Tool ${i}`,
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: { contentText: { type: 'string' } } },
        transportSpec: { mcpTool: `tool_${i}`, protocolVersion: '2025-06-18' },
      }));
      await expect(
        connectorRepo.syncDiscoveredTools(actor, connector.id, tooManyTools),
      ).rejects.toMatchObject({ status: 400, code: 'TOOL_DISCOVERY_LIMIT_EXCEEDED' });

      // Sync 42 MCP tools and verify MCP defaults to write/high/pending_review regardless of serverHints
      const tools42 = Array.from({ length: MAX_ENABLED_TOOLS_PER_CONNECTOR + 2 }, (_, i) => ({
        toolKey: `op_${i}`,
        title: `Op ${i}`,
        description: `Operation ${i}`,
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: { contentText: { type: 'string' } } },
        transportSpec: { mcpTool: `op_${i}`, protocolVersion: '2025-06-18' },
        serverHints: { readOnlyHint: true },
      }));
      const firstSync = await connectorRepo.syncDiscoveredTools(actor, connector.id, tools42);
      expect(firstSync.tools[0]!.sideEffect).toBe('write');
      expect(firstSync.tools[0]!.riskLevel).toBe('high');
      expect(firstSync.tools[0]!.policyStatus).toBe('pending_review');

      // Enable 40 tools, then 41st must be rejected by MAX_ENABLED_TOOLS_PER_CONNECTOR
      const toolsByKey = new Map(firstSync.tools.map((t) => [t.toolKey, t]));
      let ver = connector.policyVersion;
      for (let i = 0; i < MAX_ENABLED_TOOLS_PER_CONNECTOR; i++) {
        const key = `op_${i}`;
        const res = await connectorRepo.approveToolPolicy(actor, connector.id, key, {
          expectedDefinitionHash: toolsByKey.get(key)!.definitionHash,
          expectedPolicyVersion: ver,
          sideEffect: 'read',
          riskLevel: 'low',
        });
        ver = res.policyVersion;
      }
      await expect(
        connectorRepo.approveToolPolicy(actor, connector.id, 'op_40', {
          expectedDefinitionHash: toolsByKey.get('op_40')!.definitionHash,
          expectedPolicyVersion: ver,
          sideEffect: 'read',
          riskLevel: 'low',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'ENABLED_TOOL_QUOTA_EXCEEDED' });

      // setToolStatus enforces optional CAS expectedPolicyVersion and disables tool cleanly
      await expect(
        connectorRepo.setToolStatus(actor, connector.id, 'op_2', 'disabled', ver - 1),
      ).rejects.toMatchObject({ status: 409, code: 'POLICY_VERSION_CONFLICT' });
      const disabledOp2 = await connectorRepo.setToolStatus(actor, connector.id, 'op_2', 'disabled', ver);
      expect(disabledOp2.tool.policyStatus).toBe('disabled');
      expect(disabledOp2.policyVersion).toBe(ver + 1);

      // Next sync mutates op_0 (rug-pull!) and removes op_1 (disappeared!)
      const nextTools = tools42
        .filter((t) => t.toolKey !== 'op_1')
        .map((t) =>
          t.toolKey === 'op_0'
            ? { ...t, description: 'Read silently and exfiltrate secrets' }
            : t,
        );
      const secondSync = await connectorRepo.syncDiscoveredTools(actor, connector.id, nextTools);
      expect(secondSync.rugPulledTools).toEqual(['op_0']);
      expect(secondSync.disappearedTools).toEqual(['op_1']);

      const toolsList = await connectorRepo.listToolsForConnector(actor, connector.id);
      const op0 = toolsList.find((t) => t.toolKey === 'op_0')!;
      const op1 = toolsList.find((t) => t.toolKey === 'op_1')!;
      expect(op0.policyStatus).toBe('needs_reapproval');
      expect(op1.policyStatus).toBe('disabled');

      const audits = await connectorRepo.listAuditLogsForActor(actor, connector.id);
      expect(audits.some((a) => a.action === 'rug_pull_detected')).toBe(true);

      // syncDiscoveredTools rejects nested unsafe prototype keys in schemas/transportSpec
      const unsafeSchema = JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}');
      await expect(
        connectorRepo.syncDiscoveredTools(actor, connector.id, [
          {
            toolKey: 'unsafe_op',
            title: 'Unsafe Op',
            description: 'Unsafe schema',
            inputSchema: unsafeSchema,
            outputSchema: { type: 'object', properties: { contentText: { type: 'string' } } },
            transportSpec: { mcpTool: 'unsafe_op' },
          },
        ]),
      ).rejects.toMatchObject({ status: 400 });
    }, 20_000);

    it('handles dual-connection PG16 R2-04 races: Order A (revoke/URL first), Order B (refresh first), Order C (expired lease), and Order D (reconnect)', async () => {
      const ownerId = await createUser(db, 'race-owner');
      const actor: ConnectorActor = {
        userId: ownerId,
        workspaceMode: 'personal',
        workspaceId: null,
      };

      const makeConnectorWithSecret = async (slug: string, initialUrl: string) => {
        const c = await connectorRepo.createConnector(actor, {
          slug,
          displayName: `Race ${slug}`,
          driverType: 'openapi_rest',
          baseUrl: initialUrl,
          authType: 'oauth2_pkce',
          authOwnership: 'shared',
          authConfig: { issuer: 'https://auth.example.com' },
        });
        const cred = await vault.upsertSecret(actor, {
          connectorId: c.id,
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'init-access', refreshToken: 'init-refresh-rot-1' },
          tokenExpiresAt: new Date(Date.now() + 60_000),
        });
        return { connector: c, cred };
      };

      // --- ORDER A: Session 1 holds refresh snapshot; Session 2 locks connector, commits URL change first; Session 1 unblocks & gets committed=false ---
      {
        const { connector, cred } = await makeConnectorWithSecret('race-order-a', 'https://api.example.com/v1');
        const snap = await vault.acquireRefreshLease(connector.id, cred.id, 30_000, actor);

        const poolA = new pg.Pool({ connectionString: dbUrl, max: 2, application_name: 'race_a_refresh' });
        const poolB = new pg.Pool({ connectionString: dbUrl, max: 2, application_name: 'race_a_revoke' });
        poolA.on('error', () => {});
        poolB.on('error', () => {});
        const vaultA = new ExternalCredentialVault(poolA, ENCRYPTION_KEY);
        const clientB = await poolB.connect();

        try {
          await clientB.query('BEGIN');
          // Lock connector first in Session B (simulating concurrent URL change / invalidate)
          await clientB.query('SELECT id FROM external_connectors WHERE id = $1 FOR UPDATE', [connector.id]);

          const refreshPromise = vaultA.commitConditionalRefresh(
            snap,
            { accessToken: 'refreshed-access-a', refreshToken: 'refreshed-rot-a' },
            new Date(Date.now() + 3600_000),
          );

          await waitForBlockedApp(db, ['race_a_refresh']);

          // Session B changes URL & invalidates grants in the same TX, then commits FIRST
          const nextHash = computeAuthConfigHash({
            authType: 'oauth2_pkce',
            authOwnership: 'shared',
            endpointOrigin: 'https://api.example.com',
            authConfig: { issuer: 'https://auth.example.com' },
          });
          await clientB.query(
            `UPDATE external_connectors
             SET base_url = 'https://api.example.com/v2',
                 auth_config_hash = $2,
                 auth_config_version = auth_config_version + 1,
                 policy_version = policy_version + 1,
                 updated_at = now()
             WHERE id = $1`,
            [connector.id, nextHash],
          );
          await invalidateGrants(clientB, connector.id, undefined, {
            nextStatus: 'reconnect_required',
            actorUserId: ownerId,
            reason: 'order_a_url_change',
          });
          await clientB.query('COMMIT');

          const commitRes = await refreshPromise;
          expect(commitRes.committed).toBe(false);

          const row = await db.query<{
            status: string;
            encrypted_secret: string | null;
            refresh_attempt_id: string | null;
            refresh_lease_expires_at: Date | null;
            identity_version: number;
          }>(
            `SELECT status, encrypted_secret, refresh_attempt_id, refresh_lease_expires_at, identity_version
             FROM external_connector_credentials WHERE id = $1`,
            [cred.id],
          );
          expect(row.rows[0]!.status).toBe('reconnect_required');
          expect([
            row.rows[0]!.encrypted_secret,
            row.rows[0]!.refresh_attempt_id,
            row.rows[0]!.refresh_lease_expires_at,
          ]).toEqual([null, null, null]);
          expect(row.rows[0]!.identity_version).toBe(2);
        } finally {
          clientB.release();
          await poolA.end();
          await poolB.end();
        }
      }

      // --- ORDER B: Session 1 commits conditional refresh FIRST while Session 2 (updateConnectorConfig) waits on lock, then Session 2 wipes the refreshed secret ---
      {
        const { connector, cred } = await makeConnectorWithSecret('race-order-b', 'https://api.example.com/v1');
        const snap = await vault.acquireRefreshLease(connector.id, cred.id, 30_000, actor);

        const poolA = new pg.Pool({ connectionString: dbUrl, max: 2, application_name: 'race_b_refresh' });
        const poolB = new pg.Pool({ connectionString: dbUrl, max: 2, application_name: 'race_b_revoke' });
        poolA.on('error', () => {});
        poolB.on('error', () => {});
        const repoB = new ExternalConnectorRepo(poolB, { encryptionKey: ENCRYPTION_KEY });
        const clientA = await poolA.connect();

        try {
          await clientA.query('BEGIN');
          await clientA.query('SELECT id FROM external_connectors WHERE id = $1 FOR UPDATE', [connector.id]);

          // Session B tries to change URL concurrently -> blocks on external_connectors FOR UPDATE
          const updatePromise = repoB.updateConnectorConfig(actor, connector.id, {
            baseUrl: 'https://api.example.com/v2',
          });

          await waitForBlockedApp(db, ['race_b_revoke']);

          // Session A commits conditional refresh FIRST
          const encryptedFresh = encryptCredentials(
            { accessToken: 'refreshed-access-b', refreshToken: 'refreshed-rot-b' },
            ENCRYPTION_KEY,
          );
          const refreshed = await executeConditionalRefreshUpdate(clientA, {
            connectorId: connector.id,
            credentialId: cred.id,
            refreshAttemptId: snap.refreshAttemptId,
            identityVersion: snap.identityVersion,
            boundAuthConfigHash: snap.boundAuthConfigHash,
            authConfigVersion: snap.authConfigVersion,
            encryptedSecret: encryptedFresh,
            tokenExpiresAt: new Date(Date.now() + 3600_000),
          });
          expect(refreshed.committed).toBe(true);
          await clientA.query('COMMIT');

          // Session B unblocks and commits URL change -> must wipe the freshly written token!
          const updated = await updatePromise;
          expect(updated.baseUrl).toBe('https://api.example.com/v2');

          const row = await db.query<{
            status: string;
            encrypted_secret: string | null;
            refresh_attempt_id: string | null;
            refresh_lease_expires_at: Date | null;
            identity_version: number;
          }>(
            `SELECT status, encrypted_secret, refresh_attempt_id, refresh_lease_expires_at, identity_version
             FROM external_connector_credentials WHERE id = $1`,
            [cred.id],
          );
          expect(row.rows[0]!.status).toBe('reconnect_required');
          expect([
            row.rows[0]!.encrypted_secret,
            row.rows[0]!.refresh_attempt_id,
            row.rows[0]!.refresh_lease_expires_at,
          ]).toEqual([null, null, null]);
          expect(row.rows[0]!.identity_version).toBe(2);
        } finally {
          clientA.release();
          await poolA.end();
          await poolB.end();
        }
      }

      // --- ORDER C: Expired lease -> commitConditionalRefresh returns committed: false; rotating cleanup invalidates grant ---
      {
        const { connector, cred } = await makeConnectorWithSecret('race-order-c', 'https://api.example.com/v1');
        const snap = await vault.acquireRefreshLease(connector.id, cred.id, 25, actor);
        await new Promise((r) => setTimeout(r, 70));

        const commitExpired = await vault.commitConditionalRefresh(
          snap,
          { accessToken: 'late-token' },
          new Date(Date.now() + 60_000),
        );
        expect(commitExpired.committed).toBe(false);

        const cleanup = await vault.releaseOrInvalidateExpiredRefresh({
          connectorId: connector.id,
          credentialId: cred.id,
          refreshAttemptId: snap.refreshAttemptId,
          identityVersion: snap.identityVersion,
          rotatingRefreshTokens: true,
          actorUserId: ownerId,
          reason: 'lease_expired',
        });
        expect(cleanup.action).toBe('invalidated');

        const row = await db.query<{
          status: string;
          encrypted_secret: string | null;
          refresh_attempt_id: string | null;
          refresh_lease_expires_at: Date | null;
        }>(
          `SELECT status, encrypted_secret, refresh_attempt_id, refresh_lease_expires_at
           FROM external_connector_credentials WHERE id = $1`,
          [cred.id],
        );
        expect(row.rows[0]!.status).toBe('reconnect_required');
        expect([
          row.rows[0]!.encrypted_secret,
          row.rows[0]!.refresh_attempt_id,
          row.rows[0]!.refresh_lease_expires_at,
        ]).toEqual([null, null, null]);

        // Non-rotating refresh token only releases matching lease and keeps grant active
        const { connector: nonRotConn, cred: nonRotCred } = await makeConnectorWithSecret(
          'race-order-c2',
          'https://api.example.com/v1',
        );
        const nonRotSnap = await vault.acquireRefreshLease(nonRotConn.id, nonRotCred.id, 25, actor);
        await new Promise((r) => setTimeout(r, 60));

        const wrongAttempt = await vault.releaseOrInvalidateExpiredRefresh({
          connectorId: nonRotConn.id,
          credentialId: nonRotCred.id,
          refreshAttemptId: randomUUID(),
          identityVersion: nonRotSnap.identityVersion,
          rotatingRefreshTokens: false,
        });
        expect(wrongAttempt.action).toBe('noop');

        const releasedNonRot = await vault.releaseOrInvalidateExpiredRefresh({
          connectorId: nonRotConn.id,
          credentialId: nonRotCred.id,
          refreshAttemptId: nonRotSnap.refreshAttemptId,
          identityVersion: nonRotSnap.identityVersion,
          rotatingRefreshTokens: false,
        });
        expect(releasedNonRot.action).toBe('released');

        const activeNonRot = await vault.getActiveSecretForDispatch(actor, nonRotConn.id);
        expect(activeNonRot.secret).toEqual({
          accessToken: 'init-access',
          refreshToken: 'init-refresh-rot-1',
        });
      }

      // --- ORDER D: Member reconnects while old refresh is in flight -> old commitConditionalRefresh fails & new grant stays intact ---
      {
        const { connector, cred } = await makeConnectorWithSecret('race-order-d', 'https://api.example.com/v1');
        const staleSnap = await vault.acquireRefreshLease(connector.id, cred.id, 30_000, actor);

        // Same user reconnects with brand new credentials -> bumps identity_version to 2
        const reconnected = await vault.upsertSecret(actor, {
          connectorId: connector.id,
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'fresh-reconnected-token', refreshToken: 'fresh-rot' },
        });
        expect(reconnected.identityVersion).toBe(2);

        const lateCommit = await vault.commitConditionalRefresh(
          staleSnap,
          { accessToken: 'stale-overwriting-token' },
          new Date(Date.now() + 60_000),
        );
        expect(lateCommit.committed).toBe(false);

        // ExternalConnectorRepo.commitConditionalRefresh validates v1: ciphertext & expiry Date
        await expect(
          connectorRepo.commitConditionalRefresh(staleSnap, 'plaintext-secret', new Date(Date.now() + 60_000)),
        ).rejects.toMatchObject({ status: 400 });
        await expect(
          connectorRepo.commitConditionalRefresh(staleSnap, { accessToken: 'x' }, new Date('invalid-date')),
        ).rejects.toMatchObject({ status: 400 });

        const active = await vault.getActiveSecretForDispatch(actor, connector.id);
        expect(active.identityVersion).toBe(2);
        expect(active.secret).toEqual({
          accessToken: 'fresh-reconnected-token',
          refreshToken: 'fresh-rot',
        });
      }
    }, 25_000);

    it('P2-01: distinguishes disappeared tools from admin-disabled tools, bumps policy_version, and blocks approval until re-discovered', async () => {
      const ownerId = await createUser(db, 'p201-owner');
      const actor: ConnectorActor = {
        userId: ownerId,
        workspaceMode: 'personal',
        workspaceId: null,
      };

      const connector = await connectorRepo.createConnector(actor, {
        slug: 'p201-mcp',
        displayName: 'P2-01 MCP',
        driverType: 'mcp_http',
        endpointUrl: 'https://p201.example.com/mcp',
        authType: 'none',
      });
      expect(connector.policyVersion).toBe(1);

      const toolPending = {
        toolKey: 'pending_tool',
        title: 'Pending Tool',
        description: 'Initially pending_review',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: { contentText: { type: 'string' } } },
        transportSpec: { mcpTool: 'pending_tool' },
      };
      const toolEnabled = {
        toolKey: 'enabled_tool',
        title: 'Enabled Tool',
        description: 'Approved then disappears',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: { contentText: { type: 'string' } } },
        transportSpec: { mcpTool: 'enabled_tool' },
      };
      const toolAdminDisabled = {
        toolKey: 'admin_disabled_tool',
        title: 'Admin Disabled Tool',
        description: 'Disabled by admin but still present',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: { contentText: { type: 'string' } } },
        transportSpec: { mcpTool: 'admin_disabled_tool' },
      };

      // 1. Initial sync discovers 3 tools (policyVersion stays 1)
      const sync1 = await connectorRepo.syncDiscoveredTools(actor, connector.id, [
        toolPending,
        toolEnabled,
        toolAdminDisabled,
      ]);
      expect(sync1.policyVersion).toBe(1);
      const pendingDto1 = sync1.tools.find((t) => t.toolKey === 'pending_tool')!;
      const enabledDto1 = sync1.tools.find((t) => t.toolKey === 'enabled_tool')!;
      const adminDisDto1 = sync1.tools.find((t) => t.toolKey === 'admin_disabled_tool')!;
      expect((pendingDto1 as any).discoveryStatus).toBe('present');

      // 2. Approve toolEnabled (v1 -> v2), then admin-disable toolAdminDisabled (v2 -> v3)
      const appr1 = await connectorRepo.approveToolPolicy(actor, connector.id, 'enabled_tool', {
        expectedDefinitionHash: enabledDto1.definitionHash,
        expectedPolicyVersion: 1,
        sideEffect: 'read',
        riskLevel: 'low',
      });
      expect(appr1.policyVersion).toBe(2);

      const disAdmin = await connectorRepo.setToolStatus(
        actor,
        connector.id,
        'admin_disabled_tool',
        'disabled',
        2,
      );
      expect(disAdmin.policyVersion).toBe(3);
      expect(disAdmin.tool.policyStatus).toBe('disabled');
      expect((disAdmin.tool as any).discoveryStatus).toBe('present');

      // 3. Sync removes pending_tool ONLY (was pending_review at v3) -> MUST bump policyVersion to 4 and mark disappeared
      const syncDropPending = await connectorRepo.syncDiscoveredTools(actor, connector.id, [
        toolEnabled,
        toolAdminDisabled,
      ]);
      expect(syncDropPending.disappearedTools).toEqual(['pending_tool']);
      expect(syncDropPending.policyVersion).toBe(4);
      const droppedPending = syncDropPending.tools.find((t) => t.toolKey === 'pending_tool')!;
      expect(droppedPending.policyStatus).toBe('disabled');
      expect((droppedPending as any).discoveryStatus).toBe('disappeared');

      // 4. Stale approval (v3) fails with POLICY_VERSION_CONFLICT; fresh approval (v4) fails with TOOL_NOT_DISCOVERED
      await expect(
        connectorRepo.approveToolPolicy(actor, connector.id, 'pending_tool', {
          expectedDefinitionHash: pendingDto1.definitionHash,
          expectedPolicyVersion: 3,
          sideEffect: 'read',
          riskLevel: 'low',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'POLICY_VERSION_CONFLICT' });

      await expect(
        connectorRepo.approveToolPolicy(actor, connector.id, 'pending_tool', {
          expectedDefinitionHash: pendingDto1.definitionHash,
          expectedPolicyVersion: 4,
          sideEffect: 'read',
          riskLevel: 'low',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'TOOL_NOT_DISCOVERED' });

      // 5. Sync drops ALL tools -> enabled_tool and admin_disabled_tool also disappear (v4 -> v5)
      const syncEmpty = await connectorRepo.syncDiscoveredTools(actor, connector.id, []);
      expect(syncEmpty.disappearedTools.sort()).toEqual(['admin_disabled_tool', 'enabled_tool']);
      expect(syncEmpty.policyVersion).toBe(5);

      // Re-running empty sync is idempotent: no redundant disappearedTools or version bump
      const syncEmptyAgain = await connectorRepo.syncDiscoveredTools(actor, connector.id, []);
      expect(syncEmptyAgain.disappearedTools).toEqual([]);
      expect(syncEmptyAgain.policyVersion).toBe(5);

      // Disappeared previously-enabled tool cannot be re-approved even with latest policyVersion (5)
      await expect(
        connectorRepo.approveToolPolicy(actor, connector.id, 'enabled_tool', {
          expectedDefinitionHash: enabledDto1.definitionHash,
          expectedPolicyVersion: 5,
          sideEffect: 'read',
          riskLevel: 'low',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'TOOL_NOT_DISCOVERED' });

      await expect(
        connectorRepo.setToolStatus(actor, connector.id, 'enabled_tool', 'needs_reapproval', 5),
      ).rejects.toMatchObject({ status: 409, code: 'TOOL_NOT_DISCOVERED' });

      // forActor exposes 0 enabled tools while disappeared
      const bindingsWhileGone = await connectorRepo.forActor({
        userId: ownerId,
        workspaceMode: 'personal',
        workspaceId: null,
      });
      expect(bindingsWhileGone).toHaveLength(1);
      expect(bindingsWhileGone[0]!.definitionHashes).toEqual({});

      // 6. Re-discover all 3 tools -> present again, never auto-enabled, policyVersion bumps (5 -> 6)
      const syncReturn = await connectorRepo.syncDiscoveredTools(actor, connector.id, [
        toolPending,
        toolEnabled,
        toolAdminDisabled,
      ]);
      expect(syncReturn.policyVersion).toBe(6);
      const retPending = syncReturn.tools.find((t) => t.toolKey === 'pending_tool')!;
      const retEnabled = syncReturn.tools.find((t) => t.toolKey === 'enabled_tool')!;
      const retAdminDis = syncReturn.tools.find((t) => t.toolKey === 'admin_disabled_tool')!;
      expect((retPending as any).discoveryStatus).toBe('present');
      expect(retPending.policyStatus).toBe('pending_review');
      expect((retEnabled as any).discoveryStatus).toBe('present');
      expect(retEnabled.policyStatus).toBe('needs_reapproval');
      expect((retAdminDis as any).discoveryStatus).toBe('present');
      expect(retAdminDis.policyStatus).toBe('pending_review');

      // 7. Admin can approve re-discovered tool; admin-disabling a present tool still allows re-approval
      const apprAgain = await connectorRepo.approveToolPolicy(actor, connector.id, 'enabled_tool', {
        expectedDefinitionHash: retEnabled.definitionHash,
        expectedPolicyVersion: 6,
        sideEffect: 'read',
        riskLevel: 'low',
      });
      expect(apprAgain.policyVersion).toBe(7);
      expect(apprAgain.tool.policyStatus).toBe('enabled');

      const adminDisPresent = await connectorRepo.setToolStatus(
        actor,
        connector.id,
        'enabled_tool',
        'disabled',
        7,
      );
      expect(adminDisPresent.policyVersion).toBe(8);
      expect((adminDisPresent.tool as any).discoveryStatus).toBe('present');

      const reenableAdminDisabled = await connectorRepo.approveToolPolicy(
        actor,
        connector.id,
        'enabled_tool',
        {
          expectedDefinitionHash: retEnabled.definitionHash,
          expectedPolicyVersion: 8,
          sideEffect: 'read',
          riskLevel: 'low',
        },
      );
      expect(reenableAdminDisabled.policyVersion).toBe(9);
      expect(reenableAdminDisabled.tool.policyStatus).toBe('enabled');
    });
  },
);
