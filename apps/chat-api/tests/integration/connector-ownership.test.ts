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
    }, 30_000);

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
      const forgedRes = await request(forgedApp)
        .get('/forged')
        .set('X-Workspace-Id', orgA.id);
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

    it('hardens requireExternalConnectorWorkspace for uppercase UUIDs, missing headers on pre-populated req.workspace, and missing workspaceRepo', async () => {
      const orgAdmin = await createUser(db, 'mw-admin');
      const org = await workspaceRepo.create(orgAdmin.id, 'MW Harden Org', true);

      // (a) Uppercase X-Workspace-Id UUID works for active member
      const upperApp = express();
      upperApp.use((req, _res, next) => {
        req.user = {
          id: orgAdmin.id,
          email: orgAdmin.email,
          name: orgAdmin.name,
          role: 'member',
          status: 'active',
        };
        req.workspace = {
          mode: 'organization',
          workspaceId: org.id,
          role: 'admin',
        };
        next();
      });
      upperApp.get('/upper', requireExternalConnectorWorkspace(workspaceRepo), (req, res) => {
        res.status(200).json({ workspace: req.externalWorkspace });
      });
      const upperRes = await request(upperApp)
        .get('/upper')
        .set('X-Workspace-Id', org.id.toUpperCase());
      expect(upperRes.status).toBe(200);
      expect(upperRes.body.workspace.workspaceId).toBe(org.id);

      // (b) Missing X-Workspace-Id returns 400 even with pre-populated req.workspace
      const missingHdrRes = await request(upperApp).get('/upper');
      expect(missingHdrRes.status).toBe(400);
      expect(missingHdrRes.body.code).toBe('WORKSPACE_HEADER_REQUIRED');

      // (c) Omitting workspaceRepo fails closed (403) in organization mode even with pre-populated req.workspace
      const noRepoApp = express();
      noRepoApp.use((req, _res, next) => {
        req.user = {
          id: orgAdmin.id,
          email: orgAdmin.email,
          name: orgAdmin.name,
          role: 'admin',
          status: 'active',
        };
        req.workspace = {
          mode: 'organization',
          workspaceId: org.id,
          role: 'admin',
        };
        next();
      });
      noRepoApp.get('/no-repo', requireExternalConnectorWorkspace(), (_req, res) => {
        res.status(200).json({ ok: true });
      });
      const noRepoRes = await request(noRepoApp)
        .get('/no-repo')
        .set('X-Workspace-Id', org.id);
      expect(noRepoRes.status).toBe(403);
      expect(noRepoRes.body.code).toBe('WORKSPACE_ACCESS_DENIED');
    });

    it('prevents cross-tenant UUID existence oracle, enforces pre-lock actor/legacy checks, and rejects invalid disconnect credentialKind', async () => {
      const adminA = await createUser(db, 'oracle-admin-a');
      const adminB = await createUser(db, 'oracle-admin-b');
      const orgA = await workspaceRepo.create(adminA.id, 'Oracle Org A', true);
      const orgB = await workspaceRepo.create(adminB.id, 'Oracle Org B', true);

      const actorOrgA: ConnectorActor = {
        userId: adminA.id,
        workspaceMode: 'organization',
        workspaceId: orgA.id,
      };
      const actorOrgB: ConnectorActor = {
        userId: adminB.id,
        workspaceMode: 'organization',
        workspaceId: orgB.id,
      };
      const legacyActor: ConnectorActor = {
        userId: adminA.id,
        workspaceMode: 'legacy',
        workspaceId: null,
      };
      const invalidPersonalActor: ConnectorActor = {
        userId: 'not-a-uuid',
        workspaceMode: 'personal',
        workspaceId: null,
      };

      const connA = await connectorRepo.createConnector(actorOrgA, {
        slug: 'tenant-a-conn',
        displayName: 'Tenant A Connector',
        driverType: 'openapi_rest',
        baseUrl: 'https://tenanta.example.com/v1',
        authType: 'bearer',
        authOwnership: 'per_member',
      });

      const unknownId = randomUUID();

      // Org B admin querying/mutating Org A connectorId gets 404 (indistinguishable from unknown UUID)
      await expect(connectorRepo.getConnectorForActor(actorOrgB, connA.id)).resolves.toBeNull();
      await expect(connectorRepo.getConnectorForActor(actorOrgB, unknownId)).resolves.toBeNull();
      await expect(
        connectorRepo.updateConnectorConfig(actorOrgB, connA.id, { displayName: 'Probe' }),
      ).rejects.toMatchObject({ status: 404, code: 'CONNECTOR_NOT_FOUND' });
      await expect(
        connectorRepo.updateConnectorConfig(actorOrgB, unknownId, { displayName: 'Probe' }),
      ).rejects.toMatchObject({ status: 404, code: 'CONNECTOR_NOT_FOUND' });
      await expect(
        connectorRepo.deleteConnector(actorOrgB, connA.id),
      ).rejects.toMatchObject({ status: 404, code: 'CONNECTOR_NOT_FOUND' });
      await expect(
        vault.upsertSecret(actorOrgB, {
          connectorId: connA.id,
          credentialKind: 'member_grant',
          secretPayload: { token: 'x' },
        }),
      ).rejects.toMatchObject({ status: 404, code: 'CONNECTOR_NOT_FOUND' });

      // Legacy actor passing unknown UUID gets 400 WORKSPACE_HEADER_REQUIRED (NOT 404)
      await expect(
        connectorRepo.updateConnectorConfig(legacyActor, unknownId, { displayName: 'Legacy' }),
      ).rejects.toMatchObject({ status: 400, code: 'WORKSPACE_HEADER_REQUIRED' });
      await expect(
        connectorRepo.getConnectorForActor(legacyActor, unknownId),
      ).rejects.toMatchObject({ status: 400, code: 'WORKSPACE_HEADER_REQUIRED' });
      await expect(
        vault.upsertSecret(legacyActor, {
          connectorId: unknownId,
          credentialKind: 'shared_secret',
          secretPayload: { token: 'x' },
        }),
      ).rejects.toMatchObject({ status: 400, code: 'WORKSPACE_HEADER_REQUIRED' });
      await expect(
        vault.disconnectGrant(legacyActor, unknownId),
      ).rejects.toMatchObject({ status: 400, code: 'WORKSPACE_HEADER_REQUIRED' });

      // Personal actor with non-UUID userId rejected pre-lock
      await expect(
        connectorRepo.getConnectorForActor(invalidPersonalActor, unknownId),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        vault.upsertSecret(invalidPersonalActor, {
          connectorId: connA.id,
          credentialKind: 'shared_secret',
          secretPayload: { token: 'x' },
        }),
      ).rejects.toMatchObject({ status: 403 });

      // disconnectGrant on per_member connector rejects explicit shared_secret kind
      await expect(
        vault.disconnectGrant(actorOrgA, connA.id, { credentialKind: 'shared_secret' }),
      ).rejects.toMatchObject({ status: 400, code: 'CREDENTIAL_KIND_MISMATCH' });
    });

    it('rejects nested __proto__ and plaintext secret fields inside authConfig on createConnector and updateConnectorConfig', async () => {
      const owner = await createUser(db, 'authcfg-owner');
      const actor: ConnectorActor = {
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
      };

      // Legitimate non-secret OAuth2/API metadata succeeds
      const valid = await connectorRepo.createConnector(actor, {
        slug: 'oauth-meta-ok',
        displayName: 'OAuth Meta OK',
        driverType: 'openapi_rest',
        baseUrl: 'https://oauth.example.com/api',
        authType: 'oauth2_pkce',
        authConfig: {
          clientId: 'pub-client-123',
          authorizationUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: 'https://idp.example.com',
          tokenEndpointAuthMethod: 'client_secret_post',
          rotatingRefreshTokens: true,
          scopes: ['read:items'],
        },
      });
      expect(valid.authConfig).toMatchObject({ clientId: 'pub-client-123', rotatingRefreshTokens: true });

      const pollutedNested = JSON.parse('{"nested":{"__proto__":{"polluted":true}}}');
      const badPayloads: Array<Record<string, unknown>> = [
        pollutedNested,
        { apiKey: 'sk-live-123' },
        { nested: { clientSecret: 'cs-123' } },
        { items: [{ access_token: 'tok-123' }] },
        { password: 'pw-123' },
        { Authorization: 'Bearer abc' },
      ];

      for (const badAuthConfig of badPayloads) {
        await expect(
          connectorRepo.createConnector(actor, {
            slug: `bad-cfg-${randomUUID().slice(0, 6)}`,
            displayName: 'Bad Config',
            driverType: 'openapi_rest',
            baseUrl: 'https://bad.example.com/v1',
            authType: 'bearer',
            authConfig: badAuthConfig,
          }),
        ).rejects.toMatchObject({ status: 400, code: 'INVALID_AUTH_CONFIG' });

        await expect(
          connectorRepo.updateConnectorConfig(actor, valid.id, {
            authConfig: badAuthConfig,
          }),
        ).rejects.toMatchObject({ status: 400, code: 'INVALID_AUTH_CONFIG' });
      }
    });

    it('P2-02: preserves full workspace-scoped audit history after connector deletion for both org and personal workspaces', async () => {
      const orgAdminA = await createUser(db, 'audit-admin-a');
      const orgMemberA = await createUser(db, 'audit-member-a');
      const orgAdminB = await createUser(db, 'audit-admin-b');
      const personalUserA = await createUser(db, 'audit-personal-a');
      const personalUserB = await createUser(db, 'audit-personal-b');

      const orgA = await workspaceRepo.create(orgAdminA.id, 'Audit Org A', true);
      const orgB = await workspaceRepo.create(orgAdminB.id, 'Audit Org B', true);
      await addOrgMember(db, orgA.id, orgMemberA.id, 'member', 'active');

      const actorOrgA: ConnectorActor = {
        userId: orgAdminA.id,
        workspaceMode: 'organization',
        workspaceId: orgA.id,
      };
      const actorMemberA: ConnectorActor = {
        userId: orgMemberA.id,
        workspaceMode: 'organization',
        workspaceId: orgA.id,
      };
      const actorOrgB: ConnectorActor = {
        userId: orgAdminB.id,
        workspaceMode: 'organization',
        workspaceId: orgB.id,
      };
      const actorPersA: ConnectorActor = {
        userId: personalUserA.id,
        workspaceMode: 'personal',
        workspaceId: null,
      };
      const actorPersB: ConnectorActor = {
        userId: personalUserB.id,
        workspaceMode: 'personal',
        workspaceId: null,
      };

      // 1. Organization connector lifecycle: create -> sync -> approve -> upsertSecret -> update -> delete (6 events)
      const orgConn = await connectorRepo.createConnector(actorOrgA, {
        slug: 'audit-erp',
        displayName: 'Audit ERP',
        driverType: 'openapi_rest',
        baseUrl: 'https://audit-erp.example.com/v1',
        authType: 'api_key',
        authOwnership: 'shared',
        authConfig: { headerName: 'X-Api-Key' },
      });
      const synced = await connectorRepo.syncDiscoveredTools(actorOrgA, orgConn.id, [
        {
          toolKey: 'list_orders',
          title: 'List Orders',
          description: 'List orders',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { data: { type: 'array' } } },
          transportSpec: { method: 'GET', path: '/orders' },
        },
      ]);
      await connectorRepo.approveToolPolicy(actorOrgA, orgConn.id, 'list_orders', {
        expectedDefinitionHash: synced.tools[0]!.definitionHash,
        expectedPolicyVersion: orgConn.policyVersion,
        sideEffect: 'read',
        riskLevel: 'low',
      });
      const secretOrg = 'super-secret-org-audit-key-777';
      await vault.upsertSecret(actorOrgA, {
        connectorId: orgConn.id,
        credentialKind: 'shared_secret',
        secretPayload: { apiKey: secretOrg },
      });
      await connectorRepo.updateConnectorConfig(actorOrgA, orgConn.id, {
        displayName: 'Audit ERP Renamed',
      });

      const beforeDeleteAll = await connectorRepo.listAuditLogsForActor(actorOrgA);
      const beforeDeleteById = await connectorRepo.listAuditLogsForActor(actorOrgA, orgConn.id);
      expect(beforeDeleteAll).toHaveLength(5);
      expect(beforeDeleteById).toHaveLength(5);

      await connectorRepo.deleteConnector(actorOrgA, orgConn.id);

      const rawOrgRows = await db.query(
        `SELECT connector_id, action, details FROM external_connector_audit_log`,
      );
      expect(rawOrgRows.rows).toHaveLength(6);
      for (const row of rawOrgRows.rows) {
        expect(row.connector_id).toBeNull();
        expect(row.details.connectorId).toBe(orgConn.id);
        expect(row.details.ownerType).toBe('organization');
        expect(row.details.workspaceId).toBe(orgA.id);
        expect(row.details.ownerUserId).toBeNull();
      }

      const afterDeleteAll = await connectorRepo.listAuditLogsForActor(actorOrgA);
      const afterDeleteById = await connectorRepo.listAuditLogsForActor(actorOrgA, orgConn.id);
      const afterDeleteByUpperId = await connectorRepo.listAuditLogsForActor(
        { ...actorOrgA, workspaceId: orgA.id.toUpperCase() },
        orgConn.id.toUpperCase(),
      );
      expect(afterDeleteAll).toHaveLength(6);
      expect(afterDeleteById).toHaveLength(6);
      expect(afterDeleteByUpperId).toHaveLength(6);
      expect(afterDeleteAll.map((r) => r.action).sort()).toEqual([
        'created',
        'credential_connected',
        'deleted',
        'synced',
        'tool_approved',
        'updated',
      ]);
      expect(JSON.stringify(afterDeleteAll)).not.toContain(secretOrg);

      // Strict workspace isolation after deletion
      expect(await connectorRepo.listAuditLogsForActor(actorOrgB)).toEqual([]);
      await expect(
        connectorRepo.listAuditLogsForActor(actorOrgB, orgConn.id),
      ).rejects.toMatchObject({ status: 404, code: 'CONNECTOR_NOT_FOUND' });
      await expect(
        connectorRepo.listAuditLogsForActor(actorMemberA),
      ).rejects.toMatchObject({ status: 403, code: 'ORG_ADMIN_REQUIRED' });
      expect(await connectorRepo.listAuditLogsForActor(actorPersA)).toEqual([]);

      // 2. Personal connector lifecycle: create -> upsertSecret -> delete (3 events)
      const persConn = await connectorRepo.createConnector(actorPersA, {
        slug: 'audit-erp',
        displayName: 'Personal Audit ERP',
        driverType: 'openapi_rest',
        baseUrl: 'https://personal-audit.example.com/v1',
        authType: 'bearer',
        authConfig: {},
      });
      await vault.upsertSecret(actorPersA, {
        connectorId: persConn.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'personal-secret-888' },
      });
      await connectorRepo.deleteConnector(actorPersA, persConn.id);

      const persAfterAll = await connectorRepo.listAuditLogsForActor(actorPersA);
      const persAfterById = await connectorRepo.listAuditLogsForActor(actorPersA, persConn.id);
      expect(persAfterAll).toHaveLength(3);
      expect(persAfterById).toHaveLength(3);
      expect(persAfterAll.map((r) => r.action).sort()).toEqual([
        'created',
        'credential_connected',
        'deleted',
      ]);
      expect(await connectorRepo.listAuditLogsForActor(actorPersB)).toEqual([]);
      await expect(
        connectorRepo.listAuditLogsForActor(actorPersB, persConn.id),
      ).rejects.toMatchObject({ status: 404, code: 'CONNECTOR_NOT_FOUND' });
      expect(JSON.stringify(persAfterAll)).not.toContain('personal-secret-888');
    });

    it('P3: normalizes uppercase UUIDs consistently across forActor, ExternalCredentialVault, and policy checks', async () => {
      const orgAdmin = await createUser(db, 'p3-admin');
      const memberA = await createUser(db, 'p3-member');
      const org = await workspaceRepo.create(orgAdmin.id, 'P3 Upper UUID Org', true);
      await addOrgMember(db, org.id, memberA.id, 'member', 'active');

      const adminUpper: ConnectorActor = {
        userId: orgAdmin.id.toUpperCase(),
        workspaceMode: 'organization',
        workspaceId: org.id.toUpperCase(),
      };
      const memberUpper: ConnectorActor = {
        userId: memberA.id.toUpperCase(),
        workspaceMode: 'organization',
        workspaceId: org.id.toUpperCase(),
      };

      const conn = await connectorRepo.createConnector(adminUpper, {
        slug: 'p3-upper-crm',
        displayName: 'P3 Upper CRM',
        driverType: 'openapi_rest',
        baseUrl: 'https://p3-upper.example.com/v1',
        authType: 'oauth2_pkce',
        authOwnership: 'per_member',
        authConfig: {
          authorizationUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          clientId: 'p3-upper-client',
          scopes: ['read'],
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: 'https://idp.example.com',
          tokenEndpointAuthMethod: 'client_secret_post',
          rotatingRefreshTokens: true,
        },
      });

      const cred = await vault.upsertSecret(memberUpper, {
        connectorId: conn.id.toUpperCase(),
        credentialKind: 'member_grant',
        secretPayload: { accessToken: 'upper-tok-1', refreshToken: 'upper-ref-1' },
      });

      // 1. forActor with uppercase userId and workspaceId must return member_grant binding
      const bindings = await connectorRepo.forActor({
        userId: memberA.id.toUpperCase(),
        workspaceMode: 'organization',
        workspaceId: org.id.toUpperCase(),
      });
      expect(bindings).toHaveLength(1);
      expect(bindings[0]!.credentialId).toBe(cred.id);

      // 2. getActiveSecretForDispatch with uppercase actor, connectorId, and expectedBinding UUIDs
      const upperBinding = {
        ...bindings[0]!.credentialBinding!,
        connectorId: conn.id.toUpperCase(),
        credentialId: cred.id.toUpperCase(),
      };
      const dispatchSecret = await vault.getActiveSecretForDispatch(
        memberUpper,
        conn.id.toUpperCase(),
        upperBinding,
      );
      expect(dispatchSecret.secret).toEqual({ accessToken: 'upper-tok-1', refreshToken: 'upper-ref-1' });

      // 3. acquireRefreshLease & commitConditionalRefresh with uppercase UUIDs
      const snap = await vault.acquireRefreshLease(
        conn.id.toUpperCase(),
        cred.id.toUpperCase(),
        30_000,
        memberUpper,
      );
      const refreshed = await vault.commitConditionalRefresh(
        {
          ...snap,
          connectorId: snap.connectorId.toUpperCase(),
          credentialId: snap.credentialId.toUpperCase(),
          refreshAttemptId: snap.refreshAttemptId.toUpperCase(),
          actorUserId: memberA.id.toUpperCase(),
        },
        { accessToken: 'upper-tok-2', refreshToken: 'upper-ref-2' },
        new Date(Date.now() + 60_000),
      );
      expect(refreshed.committed).toBe(true);

      // 4. releaseOrInvalidateExpiredRefresh with uppercase UUIDs
      const snap2 = await vault.acquireRefreshLease(
        conn.id.toUpperCase(),
        cred.id.toUpperCase(),
        25,
        memberUpper,
      );
      await new Promise((r) => setTimeout(r, 50));
      const released = await vault.releaseOrInvalidateExpiredRefresh({
        connectorId: snap2.connectorId.toUpperCase(),
        credentialId: snap2.credentialId.toUpperCase(),
        refreshAttemptId: snap2.refreshAttemptId.toUpperCase(),
        identityVersion: snap2.identityVersion,
        rotatingRefreshTokens: false,
        actorUserId: memberA.id.toUpperCase(),
      });
      expect(released.action).toBe('released');

      // 5. disconnectGrant with uppercase connectorId, actor, and options.userId
      const revoked = await vault.disconnectGrant(memberUpper, conn.id.toUpperCase(), {
        userId: memberA.id.toUpperCase(),
      });
      expect(revoked).toBe(1);
    });
  },
);
