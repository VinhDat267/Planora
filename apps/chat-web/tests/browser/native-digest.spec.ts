import { test, expect, type Page } from '@playwright/test';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { decryptCredentials, encryptCredentials } from '../../../../packages/tool-adapters/src/crypto.js';
import { hashPassword } from '../../../chat-api/src/db/repositories/user-repo.js';
import { computeDigestConfigHash } from '../../../chat-api/src/services/schedules/github-digest-candidate.js';
import { computeTrelloDigestConfigHash } from '../../../chat-api/src/services/schedules/trello-digest-candidate.js';
import { certifyFixtureSchedule } from './persisted-artifacts.fixture.js';

const enabled = process.env.SANDBOX_SCENARIO === 'schedule';
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || '01234567890123456789012345678901';
const DRILL_EMAIL = 'native-rollback-drill@example.test';
const DRILL_PASSWORD = 'RollbackUser@12345678';

async function cleanupUserData(db: pg.Pool, userId: string) {
  await db.query('DELETE FROM schedule_runs WHERE schedule_id IN (SELECT id FROM schedules WHERE user_id = $1)', [userId]);
  await db.query('DELETE FROM schedules WHERE user_id = $1', [userId]);
  await db.query('DELETE FROM messages WHERE conv_id IN (SELECT id FROM conversations WHERE user_id = $1)', [userId]);
  await db.query('DELETE FROM conversations WHERE user_id = $1', [userId]);
  await db.query('DELETE FROM service_credentials WHERE user_id = $1', [userId]);
  await db.query('DELETE FROM github_team_repos WHERE scope_id = $1', [`personal:${userId}`]);
  await db.query('DELETE FROM github_team_scope WHERE id = $1', [`personal:${userId}`]);
  await db.query('DELETE FROM trello_team_boards WHERE scope_id = $1', [`personal:${userId}`]);
  await db.query('DELETE FROM trello_team_scope WHERE id = $1', [`personal:${userId}`]);
  await db.query('DELETE FROM users WHERE id = $1', [userId]);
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

async function connectNativeServiceViaUi(page: Page, service: 'github' | 'trello') {
  const isGitHub = service === 'github';
  await page.goto(`/settings#${service}`);
  const row = page.locator(`#service-row-${service}`);
  await expect(row).toBeVisible();
  const connectBtn = page.locator(`#${service}-connect`);
  await expect(connectBtn).toBeVisible();
  await connectBtn.click();

  const banner = page.getByRole('region', {
    name: isGitHub ? 'Xác nhận máy chủ GitHub' : 'Xác nhận máy chủ Trello',
  });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('Authorize:');
  await expect(banner).toContainText('Token:');
  await expect(banner).toContainText('API:');

  const continueBtn = banner.getByRole('button', {
    name: isGitHub ? 'Tiếp tục tới GitHub' : 'Tiếp tục tới Trello',
  });
  const callbackPromise = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/connections/native/${service}/`) &&
      res.url().endsWith('/callback') &&
      res.request().method() === 'POST',
  );
  await continueBtn.click();
  const cbRes = await callbackPromise;
  expect(cbRes.status()).toBe(200);

  await expect(page).toHaveURL(new RegExp(`/settings#${service}$`));
}

test('NATIVE-DIGEST: Org user completes native OAuth + scope UI, chat V1 preview -> confirm -> /inbox tick -> /history receipt, and blocks source swap', async ({ page }) => {
  test.skip(!enabled || process.env.GENERIC_DIGEST_CREATE_ENABLED !== 'on', 'requires schedule sandbox with GENERIC_DIGEST_CREATE_ENABLED=on');

  const slackFixtureOrigin = process.env.SLACK_SANDBOX_API_BASE_URL!;
  expect(slackFixtureOrigin).toBeTruthy();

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
    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'slack', NULL, $2, $3, 'active')",
      [
        randomUUID(),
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

    // 1. Real UI native OAuth PKCE flow with trusted host confirmation & PluginCallbackView
    await connectNativeServiceViaUi(page, 'github');
    const ghScope = page.locator('#github-scope');
    await expect(ghScope).toBeVisible();
    await ghScope.getByRole('checkbox', { name: /acme\/ati/i }).check();
    await page.locator('#github-save-scope').click();
    await expect(page.locator('#github-edit-scope')).toBeVisible();

    await connectNativeServiceViaUi(page, 'trello');
    const trScope = page.locator('#trello-scope');
    await expect(trScope).toBeVisible();
    await trScope.getByRole('checkbox', { name: /Sprint Board/i }).check();
    await page.locator('#trello-save-scope').click();
    await expect(page.locator('#trello-edit-scope')).toBeVisible();

    // 2. Real chat -> ScheduleMoment -> V1 preview (safe board name, NOT raw 'b1') -> Confirm
    await page.goto('/');
    const requestBox = page.getByRole('textbox', { name: 'Mô tả công việc bạn muốn thực hiện' });
    await requestBox.fill('Mỗi sáng 8 giờ lấy PR quá 2 ngày trên repo GitHub acme/ati và thẻ Trello trên bảng Sprint Board đến hạn trong 24 giờ gửi Slack #general');
    await requestBox.press('Enter');

    await expect(page.locator('[data-moment="schedule"]')).toBeVisible();
    const autoRadio = page.locator('#schedule-mode-auto-digest');
    await expect(autoRadio).toBeEnabled();
    await autoRadio.click();

    const v1Preview = page.getByTestId('generic-digest-v1-preview');
    await expect(v1Preview).toBeVisible();
    await expect(v1Preview).toContainText('acme/ati');
    await expect(v1Preview).toContainText('Bảng: Sprint Board');
    await expect(v1Preview).not.toContainText(/\bb1\b/);
    await expect(v1Preview).toContainText('C01GENERAL');

    await page.getByRole('button', { name: 'Xác nhận và bật tự gửi', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Đang bật' })).toBeVisible();

    const schedRow = (
      await db.query(
        'SELECT id, kind, digest_config FROM schedules WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
        [orgUserId],
      )
    ).rows[0];
    expect(schedRow.kind).toBe('digest');
    expect(schedRow.digest_config.sources.map((s: any) => s.pluginId).sort()).toEqual(['github', 'trello']);
    const scheduleId = schedRow.id as string;

    // 3. Tick from /inbox -> Slack fixture receives 1 POST -> verify receipt in /history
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
    const expectedExternalId = slackState.posts[0]!.externalId;

    await page.goto('/history');
    const historyRow = page.getByText('Native Multi Slack').first();
    await expect(historyRow).toBeVisible();
    await historyRow.click();
    const receipt = page.getByTestId('delivery-receipt').first();
    await expect(receipt).toBeVisible();
    await expect(receipt).toContainText(expectedExternalId);

    // 4. Simulate source/account swap (Trello credential replaced) -> next run MUST NOT send a second Slack message
    const trCredRow = (
      await db.query(
        "SELECT id FROM service_credentials WHERE service = 'trello' AND user_id = $1 AND workspace_id IS NULL",
        [orgUserId],
      )
    ).rows[0];
    await db.query('DELETE FROM service_credentials WHERE id = $1', [trCredRow.id]);
    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'trello', $2, NULL, $3, 'active')",
      [
        randomUUID(),
        orgUserId,
        encryptCredentials(
          { refreshToken: 'tr_swapped', memberId: 'tr-other-2', username: 'other_trello' },
          ENCRYPTION_KEY,
        ),
      ],
    );

    const token = await getAccessToken(page);
    await page.request.post(`/api/schedules/${scheduleId}/run-now`, {
      headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': orgWorkspaceId },
    });
    await expect
      .poll(async () => (await db.query('SELECT status FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1', [scheduleId])).rows[0]?.status)
      .not.toBe('planning');
    const latestRunStatus = (
      await db.query('SELECT status FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1', [scheduleId])
    ).rows[0]?.status;
    expect(latestRunStatus).not.toBe('digest_sent');
    const slackAfterSwap = (await (await fetch(`${slackFixtureOrigin}/_fixture/state`)).json()) as {
      sendCalls: number;
    };
    expect(slackAfterSwap.sendCalls).toBe(1);
  } finally {
    await db.query('DELETE FROM github_team_repos WHERE scope_id = $1', [orgWorkspaceId]);
    await db.query('DELETE FROM github_team_scope WHERE id = $1', [orgWorkspaceId]);
    await db.query('DELETE FROM trello_team_boards WHERE scope_id = $1', [orgWorkspaceId]);
    await db.query('DELETE FROM trello_team_scope WHERE id = $1', [orgWorkspaceId]);
    await cleanupUserData(db, orgUserId);
    await db.query('DELETE FROM workspaces WHERE id = $1', [orgWorkspaceId]);
    await db.end();
  }
});

test('NATIVE-DIGEST: Personal user creates approved V1 Telegram digest via UI + seeds legacy schedule for same-DB rollback drill', async ({ page }) => {
  test.skip(!enabled || process.env.GENERIC_DIGEST_CREATE_ENABLED !== 'on', 'requires schedule sandbox with GENERIC_DIGEST_CREATE_ENABLED=on');

  const tgFixtureOrigin = process.env.TELEGRAM_API_BASE_URL!;
  const slackFixtureOrigin = process.env.SLACK_SANDBOX_API_BASE_URL!;
  expect(tgFixtureOrigin).toBeTruthy();

  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const drillUserId = randomUUID();

  try {
    await fetch(`${tgFixtureOrigin}/_fixture/reset`, { method: 'POST' });
    if (slackFixtureOrigin) await fetch(`${slackFixtureOrigin}/_fixture/reset`, { method: 'POST' });

    // Clean any leftover drill user from previous aborted runs
    const existingDrill = (await db.query('SELECT id FROM users WHERE email = $1', [DRILL_EMAIL])).rows[0];
    if (existingDrill?.id) await cleanupUserData(db, existingDrill.id);

    await db.query(
      "INSERT INTO users(id, email, password, name, status, role, email_verified) VALUES($1, $2, $3, 'Native Drill User', 'active', 'member', true)",
      [drillUserId, DRILL_EMAIL, hashPassword(DRILL_PASSWORD)],
    );
    const tgCredId = randomUUID();
    // Only Telegram bot pairing is seeded (bot polling/webhook pairing has no browser OAuth redirect).
    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'telegram', $2, NULL, $3, 'active')",
      [
        tgCredId,
        drillUserId,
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

    // Drive real UI login + native OAuth PKCE + scope selection for both GitHub and Trello
    await loginUser(page, DRILL_EMAIL, DRILL_PASSWORD);
    await connectNativeServiceViaUi(page, 'github');
    const ghScope = page.locator('#github-scope');
    await expect(ghScope).toBeVisible();
    await ghScope.getByRole('checkbox', { name: /owner\/repo/i }).check();
    await page.locator('#github-save-scope').click();
    await expect(page.locator('#github-edit-scope')).toBeVisible();

    await connectNativeServiceViaUi(page, 'trello');
    const trScope = page.locator('#trello-scope');
    await expect(trScope).toBeVisible();
    await trScope.getByRole('checkbox', { name: /Sprint Board/i }).check();
    await page.locator('#trello-save-scope').click();
    await expect(page.locator('#trello-edit-scope')).toBeVisible();

    // Read back the real UI-connected GitHub credential to seed an authentic legacy github_digest on the SAME DB
    const ghRow = (
      await db.query(
        "SELECT id, config FROM service_credentials WHERE service = 'github' AND user_id = $1 AND workspace_id IS NULL LIMIT 1",
        [drillUserId],
      )
    ).rows[0];
    expect(ghRow?.id).toBeTruthy();
    const ghDec = decryptCredentials(ghRow.config, ENCRYPTION_KEY);

    const legacyConvId = (
      await db.query("INSERT INTO conversations(user_id, workspace_mode) VALUES($1, 'personal') RETURNING id", [drillUserId])
    ).rows[0].id as string;
    const legacyRecurrence = { type: 'daily' as const, time: '08:00' };
    const legacyConfig = {
      credentialId: ghRow.id as string,
      githubUserId: String(ghDec.githubUserId ?? ''),
      login: String(ghDec.login ?? ''),
      repos: ['owner/repo'],
      channelId: '',
      channelName: '',
      staleDays: 7,
      telegramChatId: '555111222',
      telegramChatTitle: 'Personal DM',
      telegramCredentialId: tgCredId,
      telegramUserId: '555111222',
      telegramUsername: 'personal_tg',
    };
    const legacyHash = computeDigestConfigHash({ config: legacyConfig, recurrence: legacyRecurrence, userId: drillUserId });
    const legacySchedId = (
      await db.query(
        `INSERT INTO schedules(user_id, conv_id, name, request, recurrence, services, status, next_run_at, workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at)
         VALUES($1, $2, 'Rollback Drill Legacy', 'Gửi bản tin GitHub repo owner/repo qua Telegram', $3::jsonb, ARRAY['github','telegram'], 'active', now() + interval '1 day', 'personal', NULL, 'github_digest', $4::jsonb, $5, now())
         RETURNING id`,
        [drillUserId, legacyConvId, JSON.stringify(legacyRecurrence), JSON.stringify(legacyConfig), legacyHash],
      )
    ).rows[0].id as string;
    await certifyFixtureSchedule(db, legacySchedId);

    // Also read back the real UI-connected Trello credential to seed an authentic legacy trello_digest on the SAME DB
    const trRow = (
      await db.query(
        "SELECT id, config FROM service_credentials WHERE service = 'trello' AND user_id = $1 AND workspace_id IS NULL LIMIT 1",
        [drillUserId],
      )
    ).rows[0];
    expect(trRow?.id).toBeTruthy();
    const trDec = decryptCredentials(trRow.config, ENCRYPTION_KEY);
    const legacyTrelloConfig = {
      credentialId: trRow.id as string,
      trelloMemberId: String(trDec.memberId ?? ''),
      username: String(trDec.username ?? ''),
      boards: [{ id: 'b1', name: 'Sprint Board' }],
      channelId: '',
      channelName: '',
      destination: 'telegram' as const,
      telegramChatId: '555111222',
      telegramChatTitle: 'Personal DM',
      telegramCredentialId: tgCredId,
      dueSoonHours: 24,
    };
    const legacyTrelloHash = computeTrelloDigestConfigHash({
      config: legacyTrelloConfig,
      recurrence: legacyRecurrence,
      userId: drillUserId,
    });
    const legacyTrelloConvId = (
      await db.query("INSERT INTO conversations(user_id, workspace_mode) VALUES($1, 'personal') RETURNING id", [drillUserId])
    ).rows[0].id as string;
    const legacyTrelloSchedId = (
      await db.query(
        `INSERT INTO schedules(user_id, conv_id, name, request, recurrence, services, status, next_run_at, workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at)
         VALUES($1, $2, 'Rollback Drill Legacy Trello', 'Gửi bản tin Trello Sprint Board qua Telegram', $3::jsonb, ARRAY['trello','telegram'], 'active', now() + interval '1 day', 'personal', NULL, 'trello_digest', $4::jsonb, $5, now())
         RETURNING id`,
        [drillUserId, legacyTrelloConvId, JSON.stringify(legacyRecurrence), JSON.stringify(legacyTrelloConfig), legacyTrelloHash],
      )
    ).rows[0].id as string;
    await certifyFixtureSchedule(db, legacyTrelloSchedId);

    // Drive real UI chat -> V1 multi-source preview -> confirm ('Rollback Drill V1')
    await page.goto('/');
    const requestBox = page.getByRole('textbox', { name: 'Mô tả công việc bạn muốn thực hiện' });
    await requestBox.fill('Mỗi sáng 8 giờ lấy PR quá 7 ngày trên repo GitHub owner/repo và thẻ Trello trên bảng Sprint Board đến hạn trong 48 giờ gửi Telegram');
    await requestBox.press('Enter');

    await expect(page.locator('[data-moment="schedule"]')).toBeVisible();
    await page.locator('#schedule-mode-auto-digest').click();
    const v1Preview = page.getByTestId('generic-digest-v1-preview');
    await expect(v1Preview).toBeVisible();
    await expect(v1Preview).toContainText('owner/repo');
    await expect(v1Preview).toContainText('Bảng: Sprint Board');
    await expect(v1Preview).not.toContainText(/\bb1\b/);
    await page.getByRole('button', { name: 'Xác nhận và bật tự gửi', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Đang bật' })).toBeVisible();

    const v1Row = (
      await db.query("SELECT id, kind FROM schedules WHERE user_id = $1 AND name = 'Rollback Drill V1' LIMIT 1", [drillUserId])
    ).rows[0];
    expect(v1Row?.kind).toBe('digest');

    await page.goto('/inbox');
    await expect(page.getByText('Rollback Drill V1')).toBeVisible();
    const token = await getAccessToken(page);
    await page.request.post(`/api/schedules/${v1Row.id}/run-now`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    await expect
      .poll(async () => (await db.query('SELECT status FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1', [v1Row.id])).rows[0]?.status)
      .toBe('digest_sent');

    const tgState = (await (await fetch(`${tgFixtureOrigin}/_fixture/state`)).json()) as {
      sendCalls: number;
      sends: Array<{ messageId: number; chatId: string }>;
    };
    expect(tgState.sendCalls).toBe(1);
    const expectedTgId = `telegram:555111222:${tgState.sends[0]!.messageId}`;

    await page.goto('/history');
    const histItem = page.getByText('Rollback Drill V1').first();
    await expect(histItem).toBeVisible();
    await histItem.click();
    await expect(page.getByTestId('delivery-receipt').first()).toContainText(expectedTgId);
    // Intentionally leave drillUserId + both schedules persisted in DB for Pass 2 rollback drill!
  } finally {
    await db.end();
  }
});

test('NATIVE-DIGEST-ROLLBACK-OFF: with GENERIC_DIGEST_CREATE_ENABLED=off on same DB, new V1 creation is blocked while approved V1 and legacy schedules still run', async ({ page }) => {
  test.skip(!enabled || process.env.GENERIC_DIGEST_CREATE_ENABLED === 'on', 'must run in rollback pass 2 with flag OFF');

  const tgFixtureOrigin = process.env.TELEGRAM_API_BASE_URL!;
  expect(tgFixtureOrigin).toBeTruthy();

  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  let drillUserId: string | undefined;

  try {
    await fetch(`${tgFixtureOrigin}/_fixture/reset`, { method: 'POST' });

    const userRow = (await db.query('SELECT id FROM users WHERE email = $1', [DRILL_EMAIL])).rows[0];
    expect(userRow?.id).toBeTruthy();
    drillUserId = userRow.id as string;

    const v1Sched = (
      await db.query("SELECT id FROM schedules WHERE user_id = $1 AND name = 'Rollback Drill V1' AND kind = 'digest' LIMIT 1", [drillUserId])
    ).rows[0];
    const legacySched = (
      await db.query("SELECT id FROM schedules WHERE user_id = $1 AND name = 'Rollback Drill Legacy' AND kind = 'github_digest' LIMIT 1", [drillUserId])
    ).rows[0];
    const legacyTrelloSched = (
      await db.query("SELECT id FROM schedules WHERE user_id = $1 AND name = 'Rollback Drill Legacy Trello' AND kind = 'trello_digest' LIMIT 1", [drillUserId])
    ).rows[0];
    expect(v1Sched?.id).toBeTruthy();
    expect(legacySched?.id).toBeTruthy();
    expect(legacyTrelloSched?.id).toBeTruthy();

    await loginUser(page, DRILL_EMAIL, DRILL_PASSWORD);
    const token = await getAccessToken(page);

    // 1. Attempting to create a new V1 schedule via chat while flag is OFF MUST NOT create a kind='digest' row
    const beforeCount = Number(
      (await db.query("SELECT count(*) AS c FROM schedules WHERE user_id = $1 AND kind = 'digest'", [drillUserId])).rows[0].c,
    );
    const requestBox = page.getByRole('textbox', { name: 'Mô tả công việc bạn muốn thực hiện' });
    await requestBox.fill('Mỗi sáng 8 giờ lấy PR quá 7 ngày trên repo GitHub owner/repo và thẻ Trello trên bảng Sprint Board đến hạn trong 48 giờ gửi Telegram');
    await requestBox.press('Enter');
    await expect(page.locator('[data-moment="schedule"]')).toBeVisible();
    // With GENERIC_DIGEST_CREATE_ENABLED=off, the V1 auto-digest radio MUST be hidden or disabled
    const autoRadioOff = page.locator('#schedule-mode-auto-digest');
    const autoRadioCount = await autoRadioOff.count();
    if (autoRadioCount > 0) {
      await expect(autoRadioOff).toBeDisabled();
    }
    // Even if user clicks the default Confirm button, no new kind='digest' schedule may be created
    const confirmManualBtn = page.getByRole('button', { name: 'Xác nhận', exact: true });
    if (await confirmManualBtn.count()) {
      await confirmManualBtn.click();
      await expect(page.getByRole('status').filter({ hasText: 'Đang bật' })).toBeVisible();
    }
    const afterCount = Number(
      (await db.query("SELECT count(*) AS c FROM schedules WHERE user_id = $1 AND kind = 'digest'", [drillUserId])).rows[0].c,
    );
    expect(afterCount).toBe(beforeCount);

    // 2. Approved V1 schedule from Pass 1 still executes and delivers via Telegram
    await page.request.post(`/api/schedules/${v1Sched.id}/run-now`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    await expect
      .poll(async () => (await db.query('SELECT status FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1', [v1Sched.id])).rows[0]?.status)
      .toBe('digest_sent');

    // 3. Seeded legacy github_digest and trello_digest schedules from Pass 1 still execute cleanly
    await page.request.post(`/api/schedules/${legacySched.id}/run-now`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    await expect
      .poll(async () => (await db.query('SELECT status FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1', [legacySched.id])).rows[0]?.status)
      .toBe('digest_sent');

    await page.request.post(`/api/schedules/${legacyTrelloSched.id}/run-now`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    await expect
      .poll(async () => (await db.query('SELECT status FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1', [legacyTrelloSched.id])).rows[0]?.status)
      .toBe('digest_sent');

    const tgState = (await (await fetch(`${tgFixtureOrigin}/_fixture/state`)).json()) as { sendCalls: number };
    expect(tgState.sendCalls).toBe(3);
  } finally {
    if (drillUserId) {
      await cleanupUserData(db, drillUserId);
    }
    await db.end();
  }
});
