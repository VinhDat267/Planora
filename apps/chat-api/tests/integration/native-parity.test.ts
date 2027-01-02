import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptCredentials } from '@wap/tool-adapters';
import type { DigestDestinationCapability, PluginRuntimeContext } from '@wap/tool-schemas';
import {
  createIsolatedTestSchema,
  type IsolatedTestContext,
} from '../helpers/jira-test-db.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { GitHubTeamRepo } from '../../src/db/repositories/github-team-repo.js';
import { TrelloTeamRepo } from '../../src/db/repositories/trello-team-repo.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import { registerServices } from '../../src/services/plugins/register.js';
import {
  EXPECTED_NATIVE_IDS,
  PHASE6_BUILTIN_IDS,
  validateBuiltinRegistryOwnership,
} from '../helpers/phase6-owners.js';
import {
  PHASE6_FIXTURE_ENCRYPTION_KEY,
  PHASE6_FIXTURE_IDS,
  captureRuntime,
  compareRuntime,
  loadPhase6BaselineFixture,
  sliceSnapshotForService,
} from '../helpers/native-parity.js';

describe('Phase 6A.1a integration: PostgreSQL 16 native ownership and catalog/runtime parity', () => {
  let db: IsolatedTestContext;
  let registry: PluginRegistry;

  beforeAll(async () => {
    db = await createIsolatedTestSchema();
    await db.runAllMigrations();

    const encKey = PHASE6_FIXTURE_ENCRYPTION_KEY;
    const { userA, userB, workspaceOrg, notionDbOrg, notionDbPersonal } = PHASE6_FIXTURE_IDS;

    await db.pool.query(
      `INSERT INTO users (id, email, password, name, role, status)
       VALUES
         ($1, 'phase6-user-a@example.test', 'pbkdf2:synthetic_hash', 'Phase6 User A', 'admin', 'active'),
         ($2, 'phase6-user-b@example.test', 'pbkdf2:synthetic_hash', 'Phase6 User B', 'member', 'active')`,
      [userA, userB],
    );

    await db.pool.query(
      `INSERT INTO workspaces (id, name, invite_code, require_approval, created_by)
       VALUES ($1, 'Phase6 Org', 'ATI-PH60-0001', true, $2)`,
      [workspaceOrg, userA],
    );

    await db.pool.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role, status)
       VALUES ($1, $2, 'admin', 'active')`,
      [workspaceOrg, userA],
    );

    const saCalendarEnc = encryptCredentials(
      {
        clientEmail: 'cal-fixture@sa.example.test',
        privateKey: 'fixture-sa-calendar-pem-placeholder',
        allowedScope: { calendars: ['team@group.calendar.google.com'] },
      },
      encKey,
    );
    const saSheetsEnc = encryptCredentials(
      {
        clientEmail: 'sheets-fixture@sa.example.test',
        privateKey: 'fixture-sa-sheets-pem-placeholder',
        allowedScope: { spreadsheets: ['1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'] },
      },
      encKey,
    );
    const slackEnc = encryptCredentials(
      {
        botToken: 'fixture-slack-bot-placeholder',
        allowedScope: { channels: ['C01234567'] },
      },
      encKey,
    );
    const orgNotionEnc = encryptCredentials(
      {
        token: 'fixture-notion-org-placeholder',
        allowedScope: { databases: [notionDbOrg] },
      },
      encKey,
    );
    const personalNotionEnc = encryptCredentials(
      {
        token: 'fixture-notion-personal-placeholder',
        allowedScope: { databases: [notionDbPersonal] },
      },
      encKey,
    );
    const gmailEnc = encryptCredentials(
      {
        refreshToken: 'fixture-gmail-refresh-placeholder',
        email: 'alice@example.test',
        oauthClientId: 'gmail-client-fixture',
      },
      encKey,
    );
    const mycalendarEnc = encryptCredentials(
      {
        refreshToken: 'fixture-mycal-refresh-placeholder',
        email: 'alice@example.test',
        oauthClientId: 'mycal-client-fixture',
        selectedCalendars: [{ id: 'primary', summary: 'Primary' }],
        allowedScope: { calendars: ['primary'] },
      },
      encKey,
    );
    const mysheetsEnc = encryptCredentials(
      {
        refreshToken: 'fixture-mysheets-refresh-placeholder',
        email: 'alice@example.test',
        oauthClientId: 'mysheets-client-fixture',
        selectedSpreadsheets: [
          { id: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms', title: 'Sheet A', canEdit: true },
        ],
        allowedScope: { spreadsheets: ['1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'] },
      },
      encKey,
    );

    const credRows: Array<[string, string, string | null, string | null, string]> = [
      [PHASE6_FIXTURE_IDS.credOrgSlack, 'slack', null, workspaceOrg, slackEnc],
      [PHASE6_FIXTURE_IDS.credLegacySlack, 'slack', null, null, slackEnc],
      [PHASE6_FIXTURE_IDS.credPersonalSlack, 'slack', userA, null, slackEnc],
      [PHASE6_FIXTURE_IDS.credOrgCalendar, 'calendar', null, workspaceOrg, saCalendarEnc],
      [PHASE6_FIXTURE_IDS.credLegacyCalendar, 'calendar', null, null, saCalendarEnc],
      [PHASE6_FIXTURE_IDS.credOrgSheets, 'sheets', null, workspaceOrg, saSheetsEnc],
      [PHASE6_FIXTURE_IDS.credLegacySheets, 'sheets', null, null, saSheetsEnc],
      [PHASE6_FIXTURE_IDS.credOrgNotion, 'notion', null, workspaceOrg, orgNotionEnc],
      [PHASE6_FIXTURE_IDS.credLegacyNotion, 'notion', null, null, orgNotionEnc],
      [PHASE6_FIXTURE_IDS.credPersonalNotionShared, 'notion', userA, null, personalNotionEnc],
      [PHASE6_FIXTURE_IDS.credGmail, 'gmail', userA, null, gmailEnc],
      [PHASE6_FIXTURE_IDS.credMyCalendar, 'mycalendar', userA, null, mycalendarEnc],
      [PHASE6_FIXTURE_IDS.credMySheets, 'mysheets', userA, null, mysheetsEnc],
    ];

    for (const [id, service, uid, wsId, config] of credRows) {
      await db.pool.query(
        `INSERT INTO service_credentials (id, service, user_id, workspace_id, config, status)
         VALUES ($1, $2, $3, $4, $5, 'active')`,
        [id, service, uid, wsId, config],
      );
    }

    const credentialRepo = new CredentialRepo(db.pool);
    const githubTeamRepo = new GitHubTeamRepo(db.pool);
    const trelloTeamRepo = new TrelloTeamRepo(db.pool);

    for (const scopeId of [workspaceOrg, `personal:${userA}`]) {
      await githubTeamRepo.replace({
        scopeId,
        chosenBy: userA,
        repos: [{ repoId: '101', fullName: 'acme/platform', name: 'platform' }],
      });
    }
    for (const scopeId of [workspaceOrg, `personal:${userA}`, 'default']) {
      await trelloTeamRepo.replace({
        scopeId,
        chosenBy: userA,
        workspaceId: 'trello-ws-1',
        workspaceName: 'Acme Trello',
        boards: [{ boardId: 'board-1', boardName: 'Sprint Board' }],
      });
    }

    const noopDeliver = async () => ({
      externalId: 'fixture-delivery-1',
      sentAt: '2027-01-02T00:00:00.000Z',
    });
    const digestDestinations = new Map<string, DigestDestinationCapability>([
      ['slack', { supportedWorkspaceModes: ['personal', 'organization'], deliver: noopDeliver }],
      ['telegram', { supportedWorkspaceModes: ['personal', 'organization'], deliver: noopDeliver }],
    ]);

    registry = registerServices(new PluginRegistry(), {
      digestDestinations,
      nativePluginDeps: {
        github: {
          credentialRepo,
          encryptionKey: encKey,
          githubTeamRepo,
          githubConnection: async (uid, scopeId) => {
            if (uid !== userA) return { status: 'disconnected' };
            const team = scopeId ? await githubTeamRepo.get(scopeId) : null;
            if (!team || team.repos.length === 0) return { status: 'disconnected' };
            return {
              status: 'connected',
              connection: {
                credentialId: PHASE6_FIXTURE_IDS.credGitHub,
                githubUserId: 'gh-user-101',
                login: 'alice-gh',
                repos: team.repos.map((r) => r.fullName),
              },
              memberRepos: team.repos.map((r) => ({ repoId: r.repoId, fullName: r.fullName })),
            };
          },
        },
        trello: {
          credentialRepo,
          encryptionKey: encKey,
          trelloTeamRepo,
          trelloConnection: async (uid, scopeId) => {
            if (uid !== userA) return { status: 'disconnected' };
            const team = scopeId ? await trelloTeamRepo.get(scopeId) : null;
            if (!team || team.boards.length === 0) return { status: 'disconnected' };
            return {
              status: 'connected',
              connection: {
                credentialId: PHASE6_FIXTURE_IDS.credTrello,
                memberId: 'trello-mem-101',
                username: 'alice-trello',
                boardIds: team.boards.map((b) => b.boardId),
              },
              memberBoards: team.boards,
            };
          },
        },
      },
      legacyBridgeDeps: {
        credentialRepo,
        encryptionKey: encKey,
        runtimeMode: 'live',
        adapterFactory: {
          getAdapterForService: async () => ({ execute: async () => ({ ok: true }) }),
        },
        gmailEnabled: true,
        gmailOAuthClientId: 'gmail-client-fixture',
        mycalendarEnabled: true,
        mycalendarOAuthClientId: 'mycal-client-fixture',
        mysheetsEnabled: true,
        mysheetsOAuthClientId: 'mysheets-client-fixture',
        enableMySheetsDriveWriteTools: false,
        telegramEnabled: true,
        telegramConnection: async (uid) =>
          uid === userA
            ? {
                status: 'connected',
                connection: {
                  credentialId: PHASE6_FIXTURE_IDS.credTelegram,
                  chatIds: ['-1001234567890'],
                },
              }
            : { status: 'disconnected' },
        notionEnabled: true,
        notionConnection: async (uid) =>
          uid === userA
            ? {
                status: 'connected',
                connection: {
                  credentialId: PHASE6_FIXTURE_IDS.credPersonalNotionOAuth,
                  identityVersion: 2,
                  databaseIds: [notionDbPersonal],
                },
              }
            : { status: 'disconnected' },
        myjiraEnabled: true,
        jiraLlmEgressEnabled: true,
        jiraWorkspaceRepo: {
          getCapabilities: async (wsId, uid) =>
            wsId === workspaceOrg && uid === userA
              ? { sites: [{ siteId: 'site-1', siteName: 'Acme Jira' }] }
              : null,
        },
        myslackEnabled: true,
        myslackWritesEnabled: true,
        myslackConnection: async (uid) =>
          uid === userA
            ? { connected: true, credentialId: PHASE6_FIXTURE_IDS.credMySlack, identityVersion: 3 }
            : { connected: false },
        createMySlackAdapter: async () => ({ execute: async () => ({ ok: true }) }),
      },
    });
  }, 30_000);

  afterAll(async () => {
    if (db) {
      await db.cleanup();
    }
  });

  it('matches all 13 built-in service baselines across workspace modes and phases on PostgreSQL 16', async () => {
    expect(validateBuiltinRegistryOwnership(registry, EXPECTED_NATIVE_IDS)).toEqual([]);

    const matrix: Array<{ key: string; ctx: PluginRuntimeContext }> = [
      { key: 'personal_catalog', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'personal', workspaceId: null, phase: 'catalog', runtimeMode: 'live' } },
      { key: 'personal_planning', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'personal', workspaceId: null, phase: 'planning', runtimeMode: 'live' } },
      { key: 'personal_execution', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'personal', workspaceId: null, phase: 'execution', runtimeMode: 'live' } },
      { key: 'organization_catalog', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'organization', workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg, phase: 'catalog', runtimeMode: 'live', isFeatureEnabled: (f) => f === 'jiraPlanningAllowed' || f === 'jiraContext' } },
      { key: 'organization_planning', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'organization', workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg, phase: 'planning', runtimeMode: 'live', isFeatureEnabled: (f) => f === 'jiraPlanningAllowed' || f === 'jiraContext' } },
      { key: 'organization_execution', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'organization', workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg, phase: 'execution', runtimeMode: 'live', isFeatureEnabled: (f) => f === 'jiraPlanningAllowed' || f === 'jiraContext' } },
      { key: 'legacy_catalog', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'legacy', workspaceId: null, phase: 'catalog', runtimeMode: 'live' } },
      { key: 'legacy_planning', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'legacy', workspaceId: null, phase: 'planning', runtimeMode: 'live' } },
      { key: 'legacy_execution', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'legacy', workspaceId: null, phase: 'execution', runtimeMode: 'live' } },
    ];

    const migratedSinceBase = new Set(
      [...EXPECTED_NATIVE_IDS].filter((id) => id !== 'github' && id !== 'trello'),
    );

    for (const entry of matrix) {
      const fullSnap = await captureRuntime(registry, entry.ctx);
      for (const serviceId of PHASE6_BUILTIN_IDS) {
        const baseline = loadPhase6BaselineFixture(serviceId);
        const actualSlice = sliceSnapshotForService(fullSnap, serviceId);
        const expectedSlice = baseline.scenarios[entry.key]!;
        expect(
          compareRuntime(expectedSlice, actualSlice, migratedSinceBase),
          `PG16 parity drift for ${serviceId} (${entry.key})`,
        ).toEqual([]);
      }
    }
  });

  it('prevents cross-user personal credential and tool leakage on PostgreSQL 16', async () => {
    const userBSnap = await captureRuntime(registry, {
      userId: PHASE6_FIXTURE_IDS.userB,
      workspaceMode: 'personal',
      workspaceId: null,
      phase: 'planning',
      runtimeMode: 'live',
    });
    expect(Object.keys(userBSnap.tools)).toEqual([]);
    expect(Object.keys(userBSnap.bindings)).toEqual([]);
  });
});
