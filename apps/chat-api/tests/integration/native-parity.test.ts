import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DigestDestinationCapability } from '@wap/tool-schemas';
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
  PHASE6_RUNTIME_MATRIX,
  seedPhase6PostgresWorkspaceAndCredentials,
} from '../helpers/phase6-fixtures.js';
import {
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
    const { userA, workspaceOrg, notionDbPersonal } = PHASE6_FIXTURE_IDS;

    await seedPhase6PostgresWorkspaceAndCredentials(db.pool, {
      includePersonalSharedRows: true,
    });

    const credentialRepo = new CredentialRepo(db.pool);
    const githubTeamRepo = new GitHubTeamRepo(db.pool);
    const trelloTeamRepo = new TrelloTeamRepo(db.pool);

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

    const migratedSinceBase = new Set(
      [...EXPECTED_NATIVE_IDS].filter((id) => id !== 'github' && id !== 'trello'),
    );

    for (const entry of PHASE6_RUNTIME_MATRIX) {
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
