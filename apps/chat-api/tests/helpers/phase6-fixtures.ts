import type pg from 'pg';
import { encryptCredentials } from '@wap/tool-adapters';
import type { PluginRuntimeContext } from '@wap/tool-schemas';
import { GitHubTeamRepo } from '../../src/db/repositories/github-team-repo.js';
import { TrelloTeamRepo } from '../../src/db/repositories/trello-team-repo.js';

export const PHASE6_FIXTURE_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

/**
 * Stable synthetic UUIDs shared between deterministic in-memory unit baselines,
 * real PostgreSQL 16 integration tests, and `phase6-compat` rollback drills
 * so snapshots match byte-for-byte.
 */
export const PHASE6_FIXTURE_IDS = Object.freeze({
  userA: '10000000-0000-4000-8000-000000000001',
  userB: '10000000-0000-4000-8000-000000000002',
  workspaceOrg: '20000000-0000-4000-8000-000000000001',
  notionDbOrg: '00000000-0000-4000-8000-000000000001',
  notionDbPersonal: '00000000-0000-4000-8000-000000000002',
  credOrgSlack: '30000000-0000-4000-8000-000000000001',
  credLegacySlack: '30000000-0000-4000-8000-000000000002',
  credPersonalSlack: '30000000-0000-4000-8000-000000000003',
  credOrgCalendar: '30000000-0000-4000-8000-000000000004',
  credLegacyCalendar: '30000000-0000-4000-8000-000000000005',
  credOrgSheets: '30000000-0000-4000-8000-000000000006',
  credLegacySheets: '30000000-0000-4000-8000-000000000007',
  credOrgNotion: '30000000-0000-4000-8000-000000000008',
  credLegacyNotion: '30000000-0000-4000-8000-000000000009',
  credPersonalNotionShared: '30000000-0000-4000-8000-000000000010',
  credPersonalNotionOAuth: '30000000-0000-4000-8000-000000000011',
  credGmail: '30000000-0000-4000-8000-000000000012',
  credMyCalendar: '30000000-0000-4000-8000-000000000013',
  credMySheets: '30000000-0000-4000-8000-000000000014',
  credGitHub: '30000000-0000-4000-8000-000000000015',
  credTrello: '30000000-0000-4000-8000-000000000016',
  credTelegram: '30000000-0000-4000-8000-000000000017',
  credMySlack: '30000000-0000-4000-8000-000000000018',
  credRevokedUserBGmail: '30000000-0000-4000-8000-000000000099',
});

export interface Phase6RuntimeMatrixEntry {
  readonly key: string;
  readonly ctx: PluginRuntimeContext;
}

const orgJiraFeatureEnabled = (flag: string): boolean =>
  flag === 'jiraPlanningAllowed' || flag === 'jiraContext';

/**
 * Canonical 9-scenario matrix (3 workspace modes × 3 lifecycle phases) matching
 * every Phase 6 baseline fixture JSON.
 */
export const PHASE6_RUNTIME_MATRIX: readonly Phase6RuntimeMatrixEntry[] = Object.freeze([
  {
    key: 'personal_catalog',
    ctx: {
      userId: PHASE6_FIXTURE_IDS.userA,
      workspaceMode: 'personal',
      workspaceId: null,
      phase: 'catalog',
      runtimeMode: 'live',
    },
  },
  {
    key: 'personal_planning',
    ctx: {
      userId: PHASE6_FIXTURE_IDS.userA,
      workspaceMode: 'personal',
      workspaceId: null,
      phase: 'planning',
      runtimeMode: 'live',
    },
  },
  {
    key: 'personal_execution',
    ctx: {
      userId: PHASE6_FIXTURE_IDS.userA,
      workspaceMode: 'personal',
      workspaceId: null,
      phase: 'execution',
      runtimeMode: 'live',
    },
  },
  {
    key: 'organization_catalog',
    ctx: {
      userId: PHASE6_FIXTURE_IDS.userA,
      workspaceMode: 'organization',
      workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
      phase: 'catalog',
      runtimeMode: 'live',
      isFeatureEnabled: orgJiraFeatureEnabled,
    },
  },
  {
    key: 'organization_planning',
    ctx: {
      userId: PHASE6_FIXTURE_IDS.userA,
      workspaceMode: 'organization',
      workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
      phase: 'planning',
      runtimeMode: 'live',
      isFeatureEnabled: orgJiraFeatureEnabled,
    },
  },
  {
    key: 'organization_execution',
    ctx: {
      userId: PHASE6_FIXTURE_IDS.userA,
      workspaceMode: 'organization',
      workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
      phase: 'execution',
      runtimeMode: 'live',
      isFeatureEnabled: orgJiraFeatureEnabled,
    },
  },
  {
    key: 'legacy_catalog',
    ctx: {
      userId: PHASE6_FIXTURE_IDS.userA,
      workspaceMode: 'legacy',
      workspaceId: null,
      phase: 'catalog',
      runtimeMode: 'live',
    },
  },
  {
    key: 'legacy_planning',
    ctx: {
      userId: PHASE6_FIXTURE_IDS.userA,
      workspaceMode: 'legacy',
      workspaceId: null,
      phase: 'planning',
      runtimeMode: 'live',
    },
  },
  {
    key: 'legacy_execution',
    ctx: {
      userId: PHASE6_FIXTURE_IDS.userA,
      workspaceMode: 'legacy',
      workspaceId: null,
      phase: 'execution',
      runtimeMode: 'live',
    },
  },
]);

export interface Phase6EncryptedPayloads {
  saCalendarEnc: string;
  saSheetsEnc: string;
  slackEnc: string;
  orgNotionEnc: string;
  personalNotionEnc: string;
  gmailEnc: string;
  mycalendarEnc: string;
  mysheetsEnc: string;
  revokedUserBGmailEnc: string;
}

/**
 * Generates synthetic encrypted credential payloads whose decrypted JSON strings
 * preserve exact byte parity with the 13 pinned `fixtures/phase6/*.json`
 * `authConfigHash` and `scopeHash` baselines.
 */
export function createPhase6EncryptedPayloads(
  encryptionKey: string = PHASE6_FIXTURE_ENCRYPTION_KEY,
  options?: { mycalendarId?: string },
): Phase6EncryptedPayloads {
  const calId = options?.mycalendarId ?? 'primary';
  const calSummary = calId === 'primary' ? 'Primary' : 'Alice Personal';

  return {
    saCalendarEnc: encryptCredentials(
      {
        clientEmail: 'cal-fixture@sa.example.test',
        privateKey: 'fixture-sa-calendar-pem-placeholder',
        allowedScope: { calendars: ['team@group.calendar.google.com'] },
      },
      encryptionKey,
    ),
    saSheetsEnc: encryptCredentials(
      {
        clientEmail: 'sheets-fixture@sa.example.test',
        privateKey: 'fixture-sa-sheets-pem-placeholder',
        allowedScope: { spreadsheets: ['1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'] },
      },
      encryptionKey,
    ),
    slackEnc: encryptCredentials(
      {
        botToken: 'fixture-slack-bot-placeholder',
        allowedScope: { channels: ['C01234567'] },
      },
      encryptionKey,
    ),
    orgNotionEnc: encryptCredentials(
      {
        token: 'fixture-notion-org-placeholder',
        allowedScope: { databases: [PHASE6_FIXTURE_IDS.notionDbOrg] },
      },
      encryptionKey,
    ),
    personalNotionEnc: encryptCredentials(
      {
        token: 'fixture-notion-personal-placeholder',
        allowedScope: { databases: [PHASE6_FIXTURE_IDS.notionDbPersonal] },
      },
      encryptionKey,
    ),
    gmailEnc: encryptCredentials(
      {
        refreshToken: 'fixture-gmail-refresh-placeholder',
        email: 'alice@example.test',
        oauthClientId: 'gmail-client-fixture',
      },
      encryptionKey,
    ),
    mycalendarEnc: encryptCredentials(
      {
        refreshToken: 'fixture-mycal-refresh-placeholder',
        email: 'alice@example.test',
        oauthClientId: 'mycal-client-fixture',
        selectedCalendars: [{ id: calId, summary: calSummary }],
        allowedScope: { calendars: [calId] },
      },
      encryptionKey,
    ),
    mysheetsEnc: encryptCredentials(
      {
        refreshToken: 'fixture-mysheets-refresh-placeholder',
        email: 'alice@example.test',
        oauthClientId: 'mysheets-client-fixture',
        selectedSpreadsheets: [
          { id: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms', title: 'Sheet A', canEdit: true },
        ],
        allowedScope: { spreadsheets: ['1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'] },
      },
      encryptionKey,
    ),
    revokedUserBGmailEnc: encryptCredentials(
      {
        refreshToken: 'fixture-revoked-gmail-refresh-placeholder',
        email: 'bob@example.test',
        oauthClientId: 'gmail-client-fixture',
      },
      encryptionKey,
    ),
  };
}

/**
 * Seeds the canonical Phase 6 users, organization workspace, encrypted
 * `service_credentials`, and GitHub/Trello team allowlists into an isolated
 * PostgreSQL 16 test schema.
 */
export async function seedPhase6PostgresWorkspaceAndCredentials(
  pool: pg.Pool,
  options?: {
    mycalendarId?: string;
    includePersonalSharedRows?: boolean;
    includeRevokedUserBCredential?: boolean;
  },
): Promise<void> {
  const { userA, userB, workspaceOrg } = PHASE6_FIXTURE_IDS;
  const payloads = createPhase6EncryptedPayloads(PHASE6_FIXTURE_ENCRYPTION_KEY, {
    mycalendarId: options?.mycalendarId,
  });

  await pool.query(
    `INSERT INTO users (id, email, password, name, role, status)
     VALUES
       ($1, 'phase6-user-a@example.test', 'pbkdf2:synthetic_hash', 'Phase6 User A', 'admin', 'active'),
       ($2, 'phase6-user-b@example.test', 'pbkdf2:synthetic_hash', 'Phase6 User B', 'member', 'active')`,
    [userA, userB],
  );

  await pool.query(
    `INSERT INTO workspaces (id, name, invite_code, require_approval, created_by)
     VALUES ($1, 'Phase6 Org', 'ATI-PH60-0001', true, $2)`,
    [workspaceOrg, userA],
  );

  await pool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role, status)
     VALUES ($1, $2, 'admin', 'active')`,
    [workspaceOrg, userA],
  );

  const credRows: Array<[string, string, string | null, string | null, string, string]> = [
    [PHASE6_FIXTURE_IDS.credOrgSlack, 'slack', null, workspaceOrg, payloads.slackEnc, 'active'],
    [PHASE6_FIXTURE_IDS.credOrgCalendar, 'calendar', null, workspaceOrg, payloads.saCalendarEnc, 'active'],
    [PHASE6_FIXTURE_IDS.credOrgSheets, 'sheets', null, workspaceOrg, payloads.saSheetsEnc, 'active'],
    [PHASE6_FIXTURE_IDS.credOrgNotion, 'notion', null, workspaceOrg, payloads.orgNotionEnc, 'active'],
    [PHASE6_FIXTURE_IDS.credGmail, 'gmail', userA, null, payloads.gmailEnc, 'active'],
    [PHASE6_FIXTURE_IDS.credMyCalendar, 'mycalendar', userA, null, payloads.mycalendarEnc, 'active'],
    [PHASE6_FIXTURE_IDS.credMySheets, 'mysheets', userA, null, payloads.mysheetsEnc, 'active'],
  ];

  if (options?.includePersonalSharedRows) {
    credRows.push(
      [PHASE6_FIXTURE_IDS.credLegacySlack, 'slack', null, null, payloads.slackEnc, 'active'],
      [PHASE6_FIXTURE_IDS.credPersonalSlack, 'slack', userA, null, payloads.slackEnc, 'active'],
      [PHASE6_FIXTURE_IDS.credLegacyCalendar, 'calendar', null, null, payloads.saCalendarEnc, 'active'],
      [PHASE6_FIXTURE_IDS.credLegacySheets, 'sheets', null, null, payloads.saSheetsEnc, 'active'],
      [PHASE6_FIXTURE_IDS.credLegacyNotion, 'notion', null, null, payloads.orgNotionEnc, 'active'],
      [
        PHASE6_FIXTURE_IDS.credPersonalNotionShared,
        'notion',
        userA,
        null,
        payloads.personalNotionEnc,
        'active',
      ],
    );
  }

  if (options?.includeRevokedUserBCredential) {
    credRows.push([
      PHASE6_FIXTURE_IDS.credRevokedUserBGmail,
      'gmail',
      userB,
      null,
      payloads.revokedUserBGmailEnc,
      'reconnect_required',
    ]);
  }

  for (const [id, service, uid, wsId, config, status] of credRows) {
    await pool.query(
      `INSERT INTO service_credentials (id, service, user_id, workspace_id, config, status)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, service, uid, wsId, config, status],
    );
  }

  const githubTeamRepo = new GitHubTeamRepo(pool);
  const trelloTeamRepo = new TrelloTeamRepo(pool);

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
}
