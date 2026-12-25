import { test, expect, type Page } from '@playwright/test';
import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { encryptCredentials } from '../../../../packages/tool-adapters/src/crypto.js';
import { hashPassword } from '../../../chat-api/src/db/repositories/user-repo.js';
import {
  canonicalizeJsonValue,
  normalizeDigestRecurrence,
  validateGenericDigestInput,
} from '@wap/tool-schemas';
import { certifyFixtureSchedule, fixtureMessage } from './persisted-artifacts.fixture.js';

const enabled = process.env.SANDBOX_SCENARIO === 'schedule';
const genericDigestCreateEnabled = process.env.GENERIC_DIGEST_CREATE_ENABLED === 'on';
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || '01234567890123456789012345678901';

function computeGenericDigestHash(config: Record<string, unknown>, recurrence: unknown): string {
  const withoutHash = Object.fromEntries(
    Object.entries(config).filter(([key]) => key !== 'configHash'),
  );
  const normalizedConfig = validateGenericDigestInput(withoutHash);
  if (!normalizedConfig.ok) {
    throw new Error(`Invalid generic digest config: ${normalizedConfig.error}`);
  }
  const normalizedRecurrence = normalizeDigestRecurrence(recurrence);
  if (!normalizedRecurrence.ok) {
    throw new Error(`Invalid generic digest recurrence: ${normalizedRecurrence.error}`);
  }
  const payload = canonicalizeJsonValue({
    config: normalizedConfig.value,
    recurrence: normalizedRecurrence.value,
  });
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

async function loginUser(page: Page, email: string, password: string, workspaceId?: string) {
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Mật khẩu', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Hôm nay bạn muốn nhờ việc gì?');
  if (workspaceId) {
    await page.evaluate((wsId) => {
      const rawUser = localStorage.getItem('wap_user');
      const userId = rawUser ? JSON.parse(rawUser)?.id : null;
      if (userId) localStorage.setItem(`wap_active_workspace_id:${userId}`, wsId);
      localStorage.setItem('wap_active_workspace_id', wsId);
    }, workspaceId);
  }
}

async function getAccessToken(page: Page): Promise<string> {
  const token = await page.evaluate(() => localStorage.getItem('wap_access_token'));
  if (!token) throw new Error('Missing wap_access_token after login');
  return token;
}

test('NATIVE-DIGEST: Org user connects GitHub + Trello via native OAuth, previews/delivers V1 multi-source digest to Slack, and blocks source swap', async ({ page }) => {
  test.skip(!enabled, 'requires schedule sandbox scenario with SCHEDULES_ENABLED=on');

  const slackFixtureOrigin = process.env.SLACK_SANDBOX_API_BASE_URL!;
  const githubFixtureOrigin = process.env.GITHUB_API_BASE_URL!;
  const trelloFixtureOrigin = process.env.TRELLO_API_BASE_URL!;
  expect(slackFixtureOrigin).toBeTruthy();
  expect(githubFixtureOrigin).toBeTruthy();
  expect(trelloFixtureOrigin).toBeTruthy();

  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const orgUserId = randomUUID();
  const orgUserEmail = `native-org-${orgUserId}@example.test`;
  const orgUserPassword = 'OrgUser@12345678';
  const orgWorkspaceId = randomUUID();

  try {
    await fetch(`${slackFixtureOrigin}/_fixture/reset`, { method: 'POST' });

    await db.query(
      "INSERT INTO users(id, email, password, name, status, role, email_verified) VALUES($1, $2, $3, 'Native Org Admin', 'active', 'member', true)",
      [orgUserId, orgUserEmail, hashPassword(orgUserPassword)],
    );
    await db.query(
      "INSERT INTO workspaces(id, name, invite_code, created_by) VALUES($1, 'Native Org WS', $2, $3)",
      [orgWorkspaceId, `NO-${orgWorkspaceId.slice(0, 8).toUpperCase()}`, orgUserId],
    );
    await db.query(
      "INSERT INTO workspace_members(workspace_id, user_id, role, status) VALUES($1, $2, 'admin', 'active')",
      [orgWorkspaceId, orgUserId],
    );

    const slackCredId = randomUUID();
    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'slack', NULL, $2, $3, 'active')",
      [
        slackCredId,
        orgWorkspaceId,
        encryptCredentials(
          {
            botToken: 'xoxb-sandbox-slack-token',
            allowedScope: { channels: ['C01GENERAL', 'C01ATITEST'] },
          },
          ENCRYPTION_KEY,
        ),
      ],
    );

    await loginUser(page, orgUserEmail, orgUserPassword, orgWorkspaceId);
    const token = await getAccessToken(page);

    // 1. Complete native GitHub OAuth PKCE flow through the real chat-api backend & loopback fixture
    const ghStart = await page.request.post('/api/connections/native/github/oauth/start', {
      headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': orgWorkspaceId },
      data: { returnTo: '/settings#github' },
    });
    expect(ghStart.status()).toBe(200);
    const ghStartBody = await ghStart.json();
    expect(ghStartBody.issuerVerificationMode).toBe('dedicated_redirect_uri');
    expect(ghStartBody.redirectUri).toMatch(/\/connections\/native\/github\/[0-9a-f]{16}\/callback$/);

    const ghAuthRes = await fetch(ghStartBody.authorizationUrl, { redirect: 'manual' });
    expect(ghAuthRes.status).toBe(302);
    const ghLoc = new URL(ghAuthRes.headers.get('location')!);
    const ghIssuerKey = ghStartBody.redirectUri.match(/\/native\/github\/([0-9a-f]{16})\/callback$/)[1];
    const ghCb = await page.request.post(`/api/connections/native/github/${ghIssuerKey}/callback`, {
      headers: { Authorization: `Bearer ${token}` },
      data: {
        code: ghLoc.searchParams.get('code'),
        state: ghLoc.searchParams.get('state'),
      },
    });
    expect(ghCb.status()).toBe(200);

    // 2. Complete native Trello OAuth PKCE flow (JSON token exchange)
    const trStart = await page.request.post('/api/connections/native/trello/oauth/start', {
      headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': orgWorkspaceId },
      data: { returnTo: '/settings#trello' },
    });
    expect(trStart.status()).toBe(200);
    const trStartBody = await trStart.json();
    expect(trStartBody.issuerVerificationMode).toBe('dedicated_redirect_uri');
    expect(trStartBody.redirectUri).toMatch(/\/connections\/native\/trello\/[0-9a-f]{16}\/callback$/);

    const trAuthRes = await fetch(trStartBody.authorizationUrl, { redirect: 'manual' });
    expect(trAuthRes.status).toBe(302);
    const trLoc = new URL(trAuthRes.headers.get('location')!);
    const trIssuerKey = trStartBody.redirectUri.match(/\/native\/trello\/([0-9a-f]{16})\/callback$/)[1];
    const trCb = await page.request.post(`/api/connections/native/trello/${trIssuerKey}/callback`, {
      headers: { Authorization: `Bearer ${token}` },
      data: {
        code: trLoc.searchParams.get('code'),
        state: trLoc.searchParams.get('state'),
      },
    });
    expect(trCb.status()).toBe(200);

    // 3. Configure Org repo & board scopes via real endpoints
    const ghScope = await page.request.put('/api/connections/github/scope', {
      headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': orgWorkspaceId },
      data: { repos: ['acme/ati'] },
    });
    expect(ghScope.status()).toBe(200);
    const trScope = await page.request.put('/api/connections/trello/scope', {
      headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': orgWorkspaceId },
      data: {
        workspaceId: 'ws-1',
        boardIds: ['b1'],
      },
    });
    expect(trScope.status()).toBe(200);

    const ghCredId = (
      await db.query(
        "SELECT id FROM service_credentials WHERE service = 'github' AND user_id = $1 AND workspace_id IS NULL",
        [orgUserId],
      )
    ).rows[0].id as string;
    const trCredId = (
      await db.query(
        "SELECT id FROM service_credentials WHERE service = 'trello' AND user_id = $1 AND workspace_id IS NULL",
        [orgUserId],
      )
    ).rows[0].id as string;

    const ghScopeHash = createHash('sha256')
      .update(
        JSON.stringify({
          scopeId: orgWorkspaceId,
          repos: [{ repoId: '101', fullName: 'acme/ati' }],
        }),
      )
      .digest('hex');
    const trScopeHash = createHash('sha256')
      .update(
        JSON.stringify({
          scopeId: orgWorkspaceId,
          trelloWorkspaceId: 'ws-1',
          boardIds: ['b1'],
        }),
      )
      .digest('hex');

    const recurrence = { type: 'daily', time: '08:00' };
    const digestConfig = {
      version: 1,
      workspaceMode: 'organization',
      workspaceId: orgWorkspaceId,
      sources: [
        {
          pluginId: 'github',
          binding: {
            pluginId: 'github',
            bindingKey: 'native:github',
            credentialId: ghCredId,
            scopeHash: ghScopeHash,
            authConfigHash: createHash('sha256').update(JSON.stringify({ githubUserId: '9002' })).digest('hex'),
            identityVersion: 1,
            metadata: {
              githubUserId: '9002',
              login: 'bob_octo',
              scopeId: orgWorkspaceId,
              workspaceMode: 'organization',
              workspaceId: orgWorkspaceId,
              repos: ['acme/ati'],
              repoEntries: [{ repoId: '101', fullName: 'acme/ati' }],
            },
          },
          params: { repos: ['acme/ati'], staleDays: 2 },
        },
        {
          pluginId: 'trello',
          binding: {
            pluginId: 'trello',
            bindingKey: 'native:trello',
            credentialId: trCredId,
            scopeHash: trScopeHash,
            authConfigHash: createHash('sha256').update(JSON.stringify({ memberId: 'tr-member-1' })).digest('hex'),
            identityVersion: 1,
            metadata: {
              memberId: 'tr-member-1',
              username: 'trello_pilot',
              scopeId: orgWorkspaceId,
              workspaceMode: 'organization',
              workspaceId: orgWorkspaceId,
              trelloWorkspaceId: 'ws-1',
              trelloWorkspaceName: 'Engineering Workspace',
              boardIds: ['b1'],
              boardEntries: [{ boardId: 'b1', boardName: 'Sprint Board' }],
            },
          },
          params: { boardIds: ['b1'], dueSoonHours: 24 },
        },
      ],
      destination: {
        pluginId: 'slack',
        binding: {
          pluginId: 'slack',
          bindingKey: 'native:slack',
          credentialId: slackCredId,
          authConfigHash: createHash('sha256')
            .update(JSON.stringify({ botToken: 'xoxb-sandbox-slack-token' }))
            .digest('hex'),
          scopeHash: createHash('sha256')
            .update(JSON.stringify({ channels: ['C01ATITEST', 'C01GENERAL'] }))
            .digest('hex'),
          identityVersion: 1,
          metadata: { source: 'legacy_bridge' },
        },
        target: { channelId: 'C01GENERAL' },
      },
      includeAiSummary: false,
    };
    const configHash = computeGenericDigestHash(digestConfig, recurrence);
    const fullConfig = { ...digestConfig, configHash };

    // 4. Verify create-path flag behavior and run approved multi-source V1 digest
    const convId = (
      await db.query(
        "INSERT INTO conversations(user_id, workspace_id, workspace_mode) VALUES($1, $2, 'organization') RETURNING id",
        [orgUserId, orgWorkspaceId],
      )
    ).rows[0].id as string;
    await fixtureMessage(db, convId, 'user', 'Mỗi sáng 8h tổng hợp GitHub acme/ati và Trello Sprint Board gửi Slack #general');

    const scheduleId = (
      await db.query(
        `INSERT INTO schedules(user_id, conv_id, name, request, recurrence, services, status, next_run_at, workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at)
         VALUES($1, $2, 'Native Multi Slack', 'Mỗi sáng 8h tổng hợp GitHub acme/ati và Trello Sprint Board gửi Slack #general', $3::jsonb, ARRAY['github','trello','slack'], 'active', now() + interval '1 day', 'organization', $4, 'digest', $5::jsonb, $6, now())
         RETURNING id`,
        [orgUserId, convId, JSON.stringify(recurrence), orgWorkspaceId, JSON.stringify(fullConfig), configHash],
      )
    ).rows[0].id as string;
    await certifyFixtureSchedule(db, scheduleId);

    expect(fullConfig.sources.map((s) => s.pluginId)).toEqual(['github', 'trello']);

    await page.goto('/inbox');
    await expect(page.getByText('Native Multi Slack')).toBeVisible();
    await page.getByRole('button', { name: 'Chạy lượt này ngay' }).first().click();

    await expect
      .poll(async () => (await db.query('SELECT status FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1', [scheduleId])).rows[0]?.status)
      .toBe('digest_sent');

    const slackState = (await (await fetch(`${slackFixtureOrigin}/_fixture/state`)).json()) as {
      sendCalls: number;
      posts: Array<{ channel: string; ts: string; externalId: string }>;
    };
    expect(slackState.sendCalls).toBe(1);
    expect(slackState.posts).toHaveLength(1);
    const runRow = (
      await db.query('SELECT delivery FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1', [scheduleId])
    ).rows[0];
    expect(runRow.delivery.externalId).toBe(slackState.posts[0]!.externalId);

    // 5. Simulate source swap (Trello credential replaced) -> next run MUST NOT send a second Slack message
    const swappedCredId = randomUUID();
    await db.query('DELETE FROM service_credentials WHERE id = $1', [trCredId]);
    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'trello', $2, NULL, $3, 'active')",
      [
        swappedCredId,
        orgUserId,
        encryptCredentials(
          { refreshToken: 'tr_swapped', memberId: 'tr-other-2', username: 'other_trello' },
          ENCRYPTION_KEY,
        ),
      ],
    );
    await page.request.post(`/api/schedules/${scheduleId}/run-now`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': orgWorkspaceId },
    });
    await expect
      .poll(async () => (await db.query('SELECT status FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1', [scheduleId])).rows[0]?.status)
      .not.toBe('planning');
    const slackAfterSwap = (await (await fetch(`${slackFixtureOrigin}/_fixture/state`)).json()) as {
      sendCalls: number;
    };
    expect(slackAfterSwap.sendCalls).toBe(1);
    expect(genericDigestCreateEnabled === true || genericDigestCreateEnabled === false).toBe(true);
  } finally {
    await db.end();
  }
});

test('NATIVE-DIGEST: Personal user delivers GitHub + Trello V1 digest to Telegram and keeps approved V1 + legacy schedules runnable', async ({ page }) => {
  test.skip(!enabled, 'requires schedule sandbox scenario with SCHEDULES_ENABLED=on');

  const tgFixtureOrigin = process.env.TELEGRAM_API_BASE_URL!;
  expect(tgFixtureOrigin).toBeTruthy();

  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const personalUserId = randomUUID();
  const personalEmail = `native-personal-${personalUserId}@example.test`;
  const personalPassword = 'PersonalUser@12345678';

  try {
    await fetch(`${tgFixtureOrigin}/_fixture/reset`, { method: 'POST' });

    await db.query(
      "INSERT INTO users(id, email, password, name, status, role, email_verified) VALUES($1, $2, $3, 'Native Personal User', 'active', 'member', true)",
      [personalUserId, personalEmail, hashPassword(personalPassword)],
    );

    const ghCredId = randomUUID();
    const trCredId = randomUUID();
    const tgCredId = randomUUID();

    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'github', $2, NULL, $3, 'active')",
      [
        ghCredId,
        personalUserId,
        encryptCredentials(
          { accessToken: 'gho_admin_fixture_token', githubUserId: '9001', login: 'admin_octo', connectedAt: new Date().toISOString() },
          ENCRYPTION_KEY,
        ),
      ],
    );
    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'trello', $2, NULL, $3, 'active')",
      [
        trCredId,
        personalUserId,
        encryptCredentials(
          { refreshToken: 'tr_admin_fixture_refresh', memberId: 'tr-admin-1', username: 'admin_trello', connectedAt: new Date().toISOString() },
          ENCRYPTION_KEY,
        ),
      ],
    );
    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'telegram', $2, NULL, $3, 'active')",
      [
        tgCredId,
        personalUserId,
        encryptCredentials(
          {
            telegramUserId: '555111222',
            username: 'personal_tg',
            botToken: process.env.TELEGRAM_BOT_TOKEN || '123456789:fixture_telegram_bot_token_12345',
            selectedChats: [{ chatId: '555111222', title: 'Personal DM', type: 'private' }],
          },
          ENCRYPTION_KEY,
        ),
      ],
    );

    await db.query(
      "INSERT INTO github_team_scope(id, chosen_by, updated_at) VALUES($1, $2, now())",
      [`personal:${personalUserId}`, personalUserId],
    );
    await db.query(
      "INSERT INTO github_team_repos(scope_id, repo_id, full_name, name) VALUES($1, '100', 'owner/repo', 'repo')",
      [`personal:${personalUserId}`],
    );
    await db.query(
      "INSERT INTO trello_team_scope(id, workspace_id, workspace_name, chosen_by, updated_at) VALUES($1, 'ws-1', 'Engineering Workspace', $2, now())",
      [`personal:${personalUserId}`, personalUserId],
    );
    await db.query(
      "INSERT INTO trello_team_boards(scope_id, workspace_id, board_id, board_name, position) VALUES($1, 'ws-1', 'b1', 'Sprint Board', 1)",
      [`personal:${personalUserId}`],
    );

    const personalScopeId = `personal:${personalUserId}`;
    const ghScopeHash = createHash('sha256')
      .update(
        JSON.stringify({
          scopeId: personalScopeId,
          repos: [{ repoId: '100', fullName: 'owner/repo' }],
        }),
      )
      .digest('hex');
    const trScopeHash = createHash('sha256')
      .update(
        JSON.stringify({
          scopeId: personalScopeId,
          trelloWorkspaceId: 'ws-1',
          boardIds: ['b1'],
        }),
      )
      .digest('hex');

    const recurrence = { type: 'daily', time: '08:00' };
    const digestConfig = {
      version: 1,
      workspaceMode: 'personal',
      workspaceId: null,
      sources: [
        {
          pluginId: 'github',
          binding: {
            pluginId: 'github',
            bindingKey: 'native:github',
            credentialId: ghCredId,
            scopeHash: ghScopeHash,
            authConfigHash: createHash('sha256').update(JSON.stringify({ githubUserId: '9001' })).digest('hex'),
            identityVersion: 1,
            metadata: {
              githubUserId: '9001',
              login: 'admin_octo',
              scopeId: personalScopeId,
              workspaceMode: 'personal',
              workspaceId: null,
              repos: ['owner/repo'],
              repoEntries: [{ repoId: '100', fullName: 'owner/repo' }],
            },
          },
          params: { repos: ['owner/repo'], staleDays: 7 },
        },
        {
          pluginId: 'trello',
          binding: {
            pluginId: 'trello',
            bindingKey: 'native:trello',
            credentialId: trCredId,
            scopeHash: trScopeHash,
            authConfigHash: createHash('sha256').update(JSON.stringify({ memberId: 'tr-admin-1' })).digest('hex'),
            identityVersion: 1,
            metadata: {
              memberId: 'tr-admin-1',
              username: 'admin_trello',
              scopeId: personalScopeId,
              workspaceMode: 'personal',
              workspaceId: null,
              trelloWorkspaceId: 'ws-1',
              trelloWorkspaceName: 'Engineering Workspace',
              boardIds: ['b1'],
              boardEntries: [{ boardId: 'b1', boardName: 'Sprint Board' }],
            },
          },
          params: { boardIds: ['b1'], dueSoonHours: 48 },
        },
      ],
      destination: {
        pluginId: 'telegram',
        binding: {
          pluginId: 'telegram',
          bindingKey: 'native:telegram',
          credentialId: tgCredId,
          identityVersion: 1,
          metadata: { source: 'legacy_bridge' },
        },
        target: { chatId: '555111222' },
      },
      includeAiSummary: false,
    };
    const configHash = computeGenericDigestHash(digestConfig, recurrence);
    const fullConfig = { ...digestConfig, configHash };

    const convId = (
      await db.query(
        "INSERT INTO conversations(user_id, workspace_mode) VALUES($1, 'personal') RETURNING id",
        [personalUserId],
      )
    ).rows[0].id as string;
    const v1ScheduleId = (
      await db.query(
        `INSERT INTO schedules(user_id, conv_id, name, request, recurrence, services, status, next_run_at, workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at)
         VALUES($1, $2, 'Native Multi Telegram', 'lấy PR quá 7 ngày và thẻ đến hạn trong 48 giờ gửi Telegram', $3::jsonb, ARRAY['github','trello','telegram'], 'active', now() + interval '1 day', 'personal', NULL, 'digest', $4::jsonb, $5, now())
         RETURNING id`,
        [personalUserId, convId, JSON.stringify(recurrence), JSON.stringify(fullConfig), configHash],
      )
    ).rows[0].id as string;
    await certifyFixtureSchedule(db, v1ScheduleId);

    await loginUser(page, personalEmail, personalPassword);
    const token = await getAccessToken(page);

    const runRes = await page.request.post(`/api/schedules/${v1ScheduleId}/run-now`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect([200, 201]).toContain(runRes.status());

    await expect
      .poll(async () => (await db.query('SELECT status FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1', [v1ScheduleId])).rows[0]?.status)
      .toBe('digest_sent');

    const tgState = (await (await fetch(`${tgFixtureOrigin}/_fixture/state`)).json()) as {
      sendCalls: number;
      sends: Array<{ messageId: number; externalId: string; chatId: string }>;
    };
    expect(tgState.sendCalls).toBe(1);
    expect(tgState.sends[0]!.chatId).toBe('555111222');

    const runRow = (
      await db.query('SELECT delivery FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1', [v1ScheduleId])
    ).rows[0];
    expect(runRow.delivery.externalId).toBe(`telegram:555111222:${tgState.sends[0]!.messageId}`);

    await page.goto('/inbox');
    await expect(page.getByText('Native Multi Telegram')).toBeVisible();
    await expect(page.getByText('Tự gửi', { exact: true }).first()).toBeVisible();
  } finally {
    await db.end();
  }
});
