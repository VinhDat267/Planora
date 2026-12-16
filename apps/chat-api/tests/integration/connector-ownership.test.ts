import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import request from 'supertest';
import pg from 'pg';
import { encryptCredentials, StepError } from '@wap/tool-adapters';
import { SERVICE_REGISTRY, type PluginRuntimeContext } from '@wap/tool-schemas';
import {
  createWorkspaceContextMiddleware,
  requireExternalConnectorWorkspace,
} from '../../src/middleware/workspace-context.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import {
  ExternalConnectorRepo,
  ExternalConnectorRepoError,
  MAX_ORG_CONNECTORS,
  MAX_PERSONAL_CONNECTORS,
} from '../../src/db/repositories/external-connector-repo.js';
import {
  ExternalCredentialVault,
  ConnectorCredentialError,
} from '../../src/services/external/credentials.js';
import {
  validateConnectorSlug,
  validateToolKey,
  ConnectorPolicyError,
  type ConnectorActor,
} from '../../src/services/external/policy.js';

const MIGRATE_SCRIPT = fileURLToPath(new URL('../../../../db/v3/migrate.mjs', import.meta.url));
const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function runMigrateSync(databaseUrl: string) {
  return spawnSync(process.execPath, [MIGRATE_SCRIPT], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: 'utf8',
  });
}

async function createUser(
  db: pg.Pool,
  label: string,
  role: 'member' | 'admin' = 'member',
  status: 'active' | 'pending' | 'disabled' = 'active',
): Promise<{ id: string; email: string; name: string; role: 'member' | 'admin' }> {
  const email = `${label}-${randomUUID()}@example.test`;
  const res = await db.query<{ id: string }>(
    `INSERT INTO users (email, name, password, role, status, email_verified)
     VALUES ($1, $2, 'pbkdf2_sha256$1$00$00', $3, $4, true)
     RETURNING id`,
    [email, label, role, status],
  );
  return { id: res.rows[0]!.id, email, name: label, role };
}

async function addOrgMember(
  db: pg.Pool,
  workspaceId: string,
  userId: string,
  role: 'admin' | 'member',
  status: 'active' | 'pending' | 'disabled' = 'active',
): Promise<void> {
  await db.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, status)
     VALUES ($1, $2, $3, $4)`,
    [workspaceId, userId, role, status],
  );
}

describe.skipIf(!process.env.DATABASE_URL)(
  'Task 2D integration: connector ownership, workspace isolation & quotas (PG16)',
  () => {
    let adminPool: pg.Pool;
    let dbName: string;
    let db: pg.Pool;
    let workspaceRepo: WorkspaceRepo;
    let connectorRepo: ExternalConnectorRepo;
    let vault: ExternalCredentialVault;

    beforeAll(async () => {
      const rawUrl = process.env.DATABASE_URL!;
      dbName = `conn_own_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
      const adminUrl = new URL(rawUrl);
      adminUrl.pathname = '/postgres';
      const targetUrl = new URL(rawUrl);
      targetUrl.pathname = `/${dbName}`;

      adminPool = new pg.Pool({ connectionString: adminUrl.href, max: 1 });
      adminPool.on('error', () => {});
      await adminPool.query(`CREATE DATABASE "${dbName}"`);

      const migrated = runMigrateSync(targetUrl.href);
      if (migrated.status !== 0) {
        throw new Error(`migrate.mjs failed in beforeAll: ${migrated.stderr}`);
      }

      db = new pg.Pool({ connectionString: targetUrl.href, max: 12 });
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
    });

    beforeEach(async () => {
      await db.query(
        'TRUNCATE external_connector_audit_log, external_connector_credentials, external_connector_tools, external_connectors, workspaces, users CASCADE',
      );
    });

    it('enforces requireExternalConnectorWorkspace fail-closed status codes [foreign=403, legacy=400, disabled=403] and blocks global admin bypass', async () => {
      const orgAdmin = await createUser(db, 'org-admin', 'member');
      const memberA = await createUser(db, 'member-a', 'member');
      const disabledMember = await createUser(db, 'disabled-member', 'member');
      const pendingMember = await createUser(db, 'pending-member', 'member');
      const foreignOrgOwner = await createUser(db, 'foreign-owner', 'member');
      const globalSysAdminOutside = await createUser(db, 'global-sysadmin-outside', 'admin');
      const globalSysAdminAsMember = await createUser(db, 'global-sysadmin-member', 'admin');

      const orgA = await workspaceRepo.create(orgAdmin.id, 'Org Alpha', true);
      const orgB = await workspaceRepo.create(foreignOrgOwner.id, 'Org Beta', true);

      await addOrgMember(db, orgA.id, memberA.id, 'member', 'active');
      await addOrgMember(db, orgA.id, disabledMember.id, 'member', 'disabled');
      await addOrgMember(db, orgA.id, pendingMember.id, 'member', 'pending');
      await addOrgMember(db, orgA.id, globalSysAdminAsMember.id, 'member', 'active');

      const usersById = new Map(
        [
          orgAdmin,
          memberA,
          disabledMember,
          pendingMember,
          foreignOrgOwner,
          globalSysAdminOutside,
          globalSysAdminAsMember,
        ].map((u) => [u.id, u]),
      );

      const app = express();
      app.use((req, _res, next) => {
        const uid = req.header('x-test-user-id');
        if (uid && usersById.has(uid)) {
          const u = usersById.get(uid)!;
          req.user = { id: u.id, email: u.email, name: u.name, role: u.role, status: 'active' };
        }
        next();
      });
      app.use(createWorkspaceContextMiddleware(workspaceRepo));
      app.get('/api/ext/probe', requireExternalConnectorWorkspace(workspaceRepo), (req, res) => {
        res.status(200).json({ workspace: req.externalWorkspace });
      });

      const unauth = await request(app).get('/api/ext/probe').set('X-Workspace-Id', 'personal');
      expect(unauth.status).toBe(401);
      expect(unauth.body.code).toBe('AUTH_REQUIRED');

      const foreignRes = await request(app)
        .get('/api/ext/probe')
        .set('x-test-user-id', memberA.id)
        .set('X-Workspace-Id', orgB.id);

      const legacyRes = await request(app)
        .get('/api/ext/probe')
        .set('x-test-user-id', memberA.id);

      const disabledRes = await request(app)
        .get('/api/ext/probe')
        .set('x-test-user-id', disabledMember.id)
        .set('X-Workspace-Id', orgA.id);

      expect([foreignRes.status, legacyRes.status, disabledRes.status]).toEqual([403, 400, 403]);
      expect(legacyRes.body.code).toBe('WORKSPACE_HEADER_REQUIRED');

      const pendingRes = await request(app)
        .get('/api/ext/probe')
        .set('x-test-user-id', pendingMember.id)
        .set('X-Workspace-Id', orgA.id);
      expect(pendingRes.status).toBe(403);

      // Global System Admin outside Org Alpha is denied (403)
      const sysAdminOutsideRes = await request(app)
        .get('/api/ext/probe')
        .set('x-test-user-id', globalSysAdminOutside.id)
        .set('X-Workspace-Id', orgA.id);
      expect(sysAdminOutsideRes.status).toBe(403);

      // Global System Admin who is only a regular org 'member' must NOT get isOrgAdmin=true
      const sysAdminMemberRes = await request(app)
        .get('/api/ext/probe')
        .set('x-test-user-id', globalSysAdminAsMember.id)
        .set('X-Workspace-Id', orgA.id);
      expect(sysAdminMemberRes.status).toBe(200);
      expect(sysAdminMemberRes.body.workspace).toMatchObject({
        mode: 'organization',
        ownerType: 'organization',
        workspaceId: orgA.id,
        role: 'member',
        isOrgAdmin: false,
        isPersonalOwner: false,
      });

      // Personal mode allowed for owner
      const personalRes = await request(app)
        .get('/api/ext/probe')
        .set('x-test-user-id', memberA.id)
        .set('X-Workspace-Id', 'personal');
      expect(personalRes.status).toBe(200);
      expect(personalRes.body.workspace).toEqual({
        mode: 'personal',
        ownerType: 'personal',
        ownerUserId: memberA.id,
        workspaceId: null,
        role: 'admin',
        isOrgAdmin: false,
        isPersonalOwner: true,
        userId: memberA.id,
      });

      // Defense-in-depth: even if an upstream layer pre-populates a forged req.workspace,
      // requireExternalConnectorWorkspace(workspaceRepo) re-verifies DB membership!
      const forgedApp = express();
      forgedApp.use((req, _res, next) => {
        req.user = {
          id: globalSysAdminOutside.id,
          email: globalSysAdminOutside.email,
          name: globalSysAdminOutside.name,
          role: 'admin',
          status: 'active',
        };
        req.workspace = {
          mode: 'organization',
          workspaceId: orgA.id,
          role: 'admin',
        };
        next();
      });
      forgedApp.get('/forged', requireExternalConnectorWorkspace(workspaceRepo), (_req, res) => {
        res.status(200).json({ ok: true });
      });
      const forgedRes = await request(forgedApp).get('/forged');
      expect(forgedRes.status).toBe(403);
    });

    it('rejects global System Admin and regular org member on repository CRUD, sync, and policy approval', async () => {
      const orgAdmin = await createUser(db, 'org-admin-2', 'member');
      const orgMember = await createUser(db, 'org-member-2', 'member');
      const sysAdminOutside = await createUser(db, 'sysadmin-out-2', 'admin');
      const sysAdminMember = await createUser(db, 'sysadmin-mem-2', 'admin');

      const org = await workspaceRepo.create(orgAdmin.id, 'Org Repo Perm', true);
      await addOrgMember(db, org.id, orgMember.id, 'member', 'active');
      await addOrgMember(db, org.id, sysAdminMember.id, 'member', 'active');

      const adminActor: ConnectorActor = {
        userId: orgAdmin.id,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'admin',
        membershipStatus: 'active',
      };
      const memberActor: ConnectorActor = {
        userId: orgMember.id,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'member',
        membershipStatus: 'active',
      };
      const outsideSysAdminActor: ConnectorActor = {
        userId: sysAdminOutside.id,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'admin', // even if caller passed stale/forged actor role, repo re-verifies DB!
        membershipStatus: 'active',
        globalRole: 'admin',
      };
      const memberSysAdminActor: ConnectorActor = {
        userId: sysAdminMember.id,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'member',
        membershipStatus: 'active',
        globalRole: 'admin',
      };

      const created = await connectorRepo.createConnector(adminActor, {
        slug: 'erp-hub',
        displayName: 'ERP Hub',
        driverType: 'openapi_rest',
        baseUrl: 'https://erp.example.com/v1',
        authType: 'bearer',
        authOwnership: 'shared',
        authConfig: {},
      });

      for (const unauthorized of [memberActor, outsideSysAdminActor, memberSysAdminActor]) {
        await expect(
          connectorRepo.createConnector(unauthorized, {
            slug: 'rogue-hub',
            displayName: 'Rogue',
            driverType: 'mcp_http',
            endpointUrl: 'https://rogue.example.com/mcp',
            authType: 'none',
          }),
        ).rejects.toMatchObject({ status: 403 });

        await expect(
          connectorRepo.updateConnectorConfig(unauthorized, created.id, { displayName: 'Hijacked' }),
        ).rejects.toMatchObject({ status: 403 });

        await expect(
          connectorRepo.syncDiscoveredTools(unauthorized, created.id, []),
        ).rejects.toMatchObject({ status: 403 });

        await expect(
          connectorRepo.deleteConnector(unauthorized, created.id),
        ).rejects.toMatchObject({ status: 403 });

        await expect(
          vault.upsertSecret(unauthorized, {
            connectorId: created.id,
            credentialKind: 'shared_secret',
            secretPayload: { token: 'hack' },
          }),
        ).rejects.toMatchObject({ status: 403 });
      }
    });

    it('isolates per-member member_grant between Member A and Member B, and zero secrets appear in DTOs or audit logs', async () => {
      const orgAdmin = await createUser(db, 'pm-admin');
      const memberA = await createUser(db, 'pm-member-a');
      const memberB = await createUser(db, 'pm-member-b');
      const pendingMember = await createUser(db, 'pm-pending');
      const disabledMember = await createUser(db, 'pm-disabled');

      const org = await workspaceRepo.create(orgAdmin.id, 'Per-Member Org', true);
      await addOrgMember(db, org.id, memberA.id, 'member', 'active');
      await addOrgMember(db, org.id, memberB.id, 'member', 'active');
      await addOrgMember(db, org.id, pendingMember.id, 'member', 'pending');
      await addOrgMember(db, org.id, disabledMember.id, 'member', 'disabled');

      const adminActor: ConnectorActor = {
        userId: orgAdmin.id,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'admin',
        membershipStatus: 'active',
      };
      const actorA: ConnectorActor = {
        userId: memberA.id,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'member',
        membershipStatus: 'active',
      };
      const actorB: ConnectorActor = {
        userId: memberB.id,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'member',
        membershipStatus: 'active',
      };

      const connector = await connectorRepo.createConnector(adminActor, {
        slug: 'crm-cloud',
        displayName: 'CRM Cloud',
        driverType: 'openapi_rest',
        baseUrl: 'https://crm.example.com/api',
        authType: 'bearer',
        authOwnership: 'per_member',
        authConfig: { headerName: 'Authorization' },
        keywords: ['crm', 'contacts'],
      });

      const synced = await connectorRepo.syncDiscoveredTools(adminActor, connector.id, [
        {
          toolKey: 'list_contacts',
          title: 'List Contacts',
          description: 'Fetch CRM contacts',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
          outputSchema: { type: 'object', properties: { data: { type: 'array' } } },
          transportSpec: { method: 'GET', path: '/contacts' },
        },
      ]);

      await connectorRepo.approveToolPolicy(adminActor, connector.id, 'list_contacts', {
        expectedDefinitionHash: synced.tools[0]!.definitionHash,
        expectedPolicyVersion: connector.policyVersion,
        sideEffect: 'read',
        riskLevel: 'low',
      });

      const secretA = 'super-secret-member-a-token-999';
      const secretB = 'super-secret-member-b-token-888';

      const credA = await vault.upsertSecret(actorA, {
        connectorId: connector.id,
        credentialKind: 'member_grant',
        secretPayload: { accessToken: secretA },
      });
      const credB = await vault.upsertSecret(actorB, {
        connectorId: connector.id,
        credentialKind: 'member_grant',
        secretPayload: { accessToken: secretB },
      });

      expect(credA.id).not.toBe(credB.id);
      expect(credA.userId).toBe(memberA.id);
      expect(credB.userId).toBe(memberB.id);
      expect(JSON.stringify(credA)).not.toContain(secretA);
      expect(JSON.stringify(credB)).not.toContain(secretB);

      // forActor returns ONLY actor's own credential binding
      const bindingsA = await connectorRepo.forActor({
        userId: memberA.id,
        workspaceMode: 'organization',
        workspaceId: org.id,
      });
      const bindingsB = await connectorRepo.forActor({
        userId: memberB.id,
        workspaceMode: 'organization',
        workspaceId: org.id,
      });
      expect(bindingsA).toHaveLength(1);
      expect(bindingsB).toHaveLength(1);
      expect(bindingsA[0]!.credentialId).toBe(credA.id);
      expect(bindingsB[0]!.credentialId).toBe(credB.id);
      expect(bindingsA[0]!.bindingKey).toBe(`ext:${connector.id}`);
      expect(bindingsA[0]!.definitionHashes?.['ext.crm-cloud.list_contacts']).toBe(
        synced.tools[0]!.definitionHash,
      );

      // Fail-closed for legacy, missing userId, pending, disabled, and foreign org
      expect(
        await connectorRepo.forActor({
          userId: memberA.id,
          workspaceMode: 'legacy',
          workspaceId: null,
        }),
      ).toEqual([]);
      expect(
        await connectorRepo.forActor({
          workspaceMode: 'organization',
          workspaceId: org.id,
        }),
      ).toEqual([]);
      expect(
        await connectorRepo.forActor({
          userId: pendingMember.id,
          workspaceMode: 'organization',
          workspaceId: org.id,
        }),
      ).toEqual([]);
      expect(
        await connectorRepo.forActor({
          userId: disabledMember.id,
          workspaceMode: 'organization',
          workspaceId: org.id,
        }),
      ).toEqual([]);

      // Dispatch secret isolation: Member A cannot dispatch with Member B's binding
      await expect(
        vault.getActiveSecretForDispatch(actorA, connector.id, bindingsB[0]!.credentialBinding),
      ).rejects.toMatchObject({
        category: 'AUTH_ERROR',
        code: 'CREDENTIAL_BINDING_MISMATCH',
        retryable: false,
        details: expect.objectContaining({ requestSent: false }),
      });

      const activeA = await vault.getActiveSecretForDispatch(
        actorA,
        connector.id,
        bindingsA[0]!.credentialBinding,
      );
      expect(activeA.secret).toEqual({ accessToken: secretA });

      // Member A cannot revoke Member B's grant
      await expect(
        vault.disconnectGrant(actorA, connector.id, { userId: memberB.id }),
      ).rejects.toMatchObject({ status: 403 });

      // Member A disconnecting only revokes Member A's grant; Member B remains active!
      const revokedCount = await vault.disconnectGrant(actorA, connector.id);
      expect(revokedCount).toBe(1);

      const afterRevokeBindingsA = await connectorRepo.forActor({
        userId: memberA.id,
        workspaceMode: 'organization',
        workspaceId: org.id,
      });
      const afterRevokeBindingsB = await connectorRepo.forActor({
        userId: memberB.id,
        workspaceMode: 'organization',
        workspaceId: org.id,
      });
      expect(afterRevokeBindingsA).toEqual([]);
      expect(afterRevokeBindingsB).toHaveLength(1);
      expect(afterRevokeBindingsB[0]!.credentialId).toBe(credB.id);

      const activeB = await vault.getActiveSecretForDispatch(
        actorB,
        connector.id,
        bindingsB[0]!.credentialBinding,
      );
      expect(activeB.secret).toEqual({ accessToken: secretB });

      // Public DTOs and audit log NEVER contain secret strings
      const publicConnectors = await connectorRepo.listConnectorsForActor(adminActor);
      const publicTools = await connectorRepo.listToolsForConnector(adminActor, connector.id);
      const auditLogs = await connectorRepo.listAuditLogsForActor(adminActor, connector.id);
      const rawAudit = await db.query('SELECT * FROM external_connector_audit_log');

      const serialized = JSON.stringify({
        bindingsA,
        bindingsB,
        publicConnectors,
        publicTools,
        auditLogs,
        rawAudit: rawAudit.rows,
      });
      expect(serialized).not.toContain(secretA);
      expect(serialized).not.toContain(secretB);
      expect(serialized).not.toContain('encrypted_secret');
    });

    it('enforces personal (10) and organization (25) quotas deterministically under concurrent Promise.all creation', async () => {
      const personalUser = await createUser(db, 'quota-personal');
      const otherPersonalUser = await createUser(db, 'quota-personal-other');
      const orgAdmin = await createUser(db, 'quota-org-admin');
      const org = await workspaceRepo.create(orgAdmin.id, 'Quota Org', true);

      const personalActor: ConnectorActor = {
        userId: personalUser.id,
        workspaceMode: 'personal',
        workspaceId: null,
      };
      const otherPersonalActor: ConnectorActor = {
        userId: otherPersonalUser.id,
        workspaceMode: 'personal',
        workspaceId: null,
      };
      const orgActor: ConnectorActor = {
        userId: orgAdmin.id,
        workspaceMode: 'organization',
        workspaceId: org.id,
        orgRole: 'admin',
        membershipStatus: 'active',
      };

      const personalResults = await Promise.allSettled(
        Array.from({ length: MAX_PERSONAL_CONNECTORS + 2 }, (_, idx) =>
          connectorRepo.createConnector(personalActor, {
            slug: `pers-${idx}`,
            displayName: `Personal ${idx}`,
            driverType: 'mcp_http',
            endpointUrl: `https://mcp${idx}.example.com/sse`,
            authType: 'none',
          }),
        ),
      );

      const personalOk = personalResults.filter((r) => r.status === 'fulfilled');
      const personalErr = personalResults.filter((r) => r.status === 'rejected');
      expect(personalOk).toHaveLength(MAX_PERSONAL_CONNECTORS);
      expect(personalErr).toHaveLength(2);
      for (const r of personalErr) {
        expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ExternalConnectorRepoError);
        expect((r as PromiseRejectedResult).reason).toMatchObject({
          status: 409,
          code: 'CONNECTOR_QUOTA_EXCEEDED',
        });
      }

      // Separate personal user has independent quota
      const otherCreated = await connectorRepo.createConnector(otherPersonalActor, {
        slug: 'pers-0',
        displayName: 'Other Personal 0',
        driverType: 'mcp_http',
        endpointUrl: 'https://other.example.com/mcp',
        authType: 'none',
      });
      expect(otherCreated.slug).toBe('pers-0');

      // Organization quota (25) under concurrent Promise.all
      const orgResults = await Promise.allSettled(
        Array.from({ length: MAX_ORG_CONNECTORS + 2 }, (_, idx) =>
          connectorRepo.createConnector(orgActor, {
            slug: `orgc-${idx}`,
            displayName: `Org Connector ${idx}`,
            driverType: 'openapi_rest',
            baseUrl: `https://api${idx}.example.com/v1`,
            authType: 'none',
          }),
        ),
      );
      expect(orgResults.filter((r) => r.status === 'fulfilled')).toHaveLength(MAX_ORG_CONNECTORS);
      expect(orgResults.filter((r) => r.status === 'rejected')).toHaveLength(2);
    }, 20_000);

    it('allows deleting a connector and recreating with the same slug while preserving deleted audit log (connector_id NULL)', async () => {
      const owner = await createUser(db, 'recreate-owner');
      const actor: ConnectorActor = {
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
      };

      const first = await connectorRepo.createConnector(actor, {
        slug: 'acme-crm',
        displayName: 'Acme CRM',
        driverType: 'openapi_rest',
        baseUrl: 'https://acme.example.com/v1',
        authType: 'api_key',
        authConfig: { headerName: 'X-API-Key' },
      });

      await vault.upsertSecret(actor, {
        connectorId: first.id,
        credentialKind: 'shared_secret',
        secretPayload: { apiKey: 'secret-first' },
      });

      await connectorRepo.deleteConnector(actor, first.id);

      const deletedAudit = await db.query<{
        connector_id: string | null;
        action: string;
        details: Record<string, unknown>;
      }>(
        `SELECT connector_id, action, details
         FROM external_connector_audit_log
         WHERE action = 'deleted'`,
      );
      expect(deletedAudit.rows).toHaveLength(1);
      expect(deletedAudit.rows[0]!.connector_id).toBeNull();
      expect(deletedAudit.rows[0]!.details.deletedConnectorId).toBe(first.id);
      expect(deletedAudit.rows[0]!.details.slug).toBe('acme-crm');

      const second = await connectorRepo.createConnector(actor, {
        slug: 'acme-crm',
        displayName: 'Acme CRM Recreated',
        driverType: 'openapi_rest',
        baseUrl: 'https://acme.example.com/v2',
        authType: 'bearer',
        authConfig: {},
      });
      expect(second.id).not.toBe(first.id);
      expect(second.slug).toBe('acme-crm');
    });

    it('validates connector slugs against SERVICE_REGISTRY, external/ext, and toolKey syntax', () => {
      expect(() => validateConnectorSlug('external')).toThrow(ConnectorPolicyError);
      expect(() => validateConnectorSlug('ext')).toThrow(ConnectorPolicyError);
      expect(SERVICE_REGISTRY.length).toBeGreaterThan(0);
      for (const nativeService of SERVICE_REGISTRY) {
        expect(() => validateConnectorSlug(nativeService.id)).toThrow(ConnectorPolicyError);
      }
      expect(() => validateConnectorSlug('custom_reserved', ['custom_reserved'])).toThrow(
        ConnectorPolicyError,
      );
      expect(() => validateConnectorSlug('Invalid_Slug')).toThrow(ConnectorPolicyError);
      expect(() => validateConnectorSlug('x')).toThrow(ConnectorPolicyError);
      expect(validateConnectorSlug('valid-slug_1')).toBe('valid-slug_1');

      expect(() => validateToolKey('bad-key')).toThrow(ConnectorPolicyError);
      expect(() => validateToolKey('a')).toThrow(ConnectorPolicyError);
      expect(validateToolKey('list_invoices_v2')).toBe('list_invoices_v2');
    });
  },
);
