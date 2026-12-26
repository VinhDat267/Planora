import { test, expect, type Page } from '@playwright/test';
import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { encryptCredentials } from '../../../../packages/tool-adapters/src/crypto.js';
import { hashPassword } from '../../../chat-api/src/db/repositories/user-repo.js';
import { computeDigestConfigHash } from '../../../chat-api/src/services/schedules/github-digest-candidate.js';
import {
  canonicalizeJsonValue,
  normalizeDigestRecurrence,
  validateGenericDigestInput,
} from '@wap/tool-schemas';
import { certifyFixturePlan, fixtureConversation, fixtureMessage } from './persisted-artifacts.fixture.js';

function computeGenericDigestHashForTest(config: Record<string, unknown>, recurrence: any): string {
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

const enabled = process.env.SANDBOX_SCENARIO === 'schedule';
const genericDigestCreateEnabled = process.env.GENERIC_DIGEST_CREATE_ENABLED === 'on';
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || '01234567890123456789012345678901';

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
      if (userId) {
        localStorage.setItem(`wap_active_workspace_id:${userId}`, wsId);
      }
      localStorage.setItem('wap_active_workspace_id', wsId);
    }, workspaceId);
  }
}

test('GITHUB-DIGEST: [USER_FLOW_E2E] admin selects team repos, member connects from refusal card, and schedules an auto-digest run end-to-end', async ({ page }, testInfo) => {
  test.skip(!enabled, 'requires schedule sandbox scenario with SCHEDULES_ENABLED=on');

  const externalRequests: string[] = [];
  await page.route(/github\.com|api\.github\.com/, (route) => {
    externalRequests.push(route.request().url());
    return route.abort('blockedbyclient');
  });

  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const memberId = randomUUID();
  const memberEmail = `github-member-${memberId}@example.test`;
  const memberPassword = 'Member@12345678';
  const workspaceId = randomUUID();
  let refusalConvId = '';

  try {
    const adminId = (await db.query('SELECT id FROM users WHERE email = $1', [process.env.CHAT_ADMIN_EMAIL!])).rows[0].id as string;
    await db.query('DELETE FROM github_team_scope');
    await db.query("DELETE FROM service_credentials WHERE service = 'github' AND user_id = $1", [adminId]);
    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'github', $2, NULL, $3, 'active')",
      [
        randomUUID(),
        adminId,
        encryptCredentials(
          {
            accessToken: 'gho_admin_fixture_token',
            login: 'admin_octo',
            githubUserId: '9001',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
      ],
    );

    await db.query(
      "INSERT INTO users(id, email, password, name, status, role, email_verified) VALUES($1, $2, $3, 'GitHub Member', 'active', 'member', true)",
      [memberId, memberEmail, hashPassword(memberPassword)]
    );

    // Seed an organization workspace where admin is 'admin' and member is 'member' (migration 0034 workspace-scoped team scope)
    await db.query(
      "INSERT INTO workspaces(id, name, invite_code, created_by) VALUES($1, 'ATI GitHub Workspace', $2, $3)",
      [workspaceId, `GH-${workspaceId.slice(0, 8).toUpperCase()}`, adminId]
    );
    await db.query(
      "INSERT INTO workspace_members(workspace_id, user_id, role, status) VALUES($1, $2, 'admin', 'active'), ($1, $3, 'member', 'active')",
      [workspaceId, adminId, memberId]
    );
    const slackFixtureOrigin = process.env.SLACK_SANDBOX_API_BASE_URL;
    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'slack', NULL, $2, $3, 'active')",
      [
        randomUUID(),
        workspaceId,
        encryptCredentials(
          {
            botToken: 'xoxb-sandbox-slack-token',
            allowedScope: { channels: ['C01GENERAL', 'C01ATITEST'] },
          },
          ENCRYPTION_KEY,
        ),
      ],
    );

    refusalConvId = (
      await db.query(
        "INSERT INTO conversations(user_id, workspace_id, workspace_mode) VALUES($1, $2, 'organization') RETURNING id",
        [memberId, workspaceId]
      )
    ).rows[0].id as string;
    await fixtureMessage(db, refusalConvId, 'user', 'Tạo issue trên repo acme/ati');
    await fixtureMessage(
      db,
      refusalConvId,
      'assistant',
      'Từ chối yêu cầu: Bạn cần kết nối GitHub cá nhân trước khi tạo hoặc tra cứu issue trên GitHub.',
      {
        type: 'refusal',
        reason: 'Bạn cần kết nối GitHub cá nhân trước khi tạo hoặc tra cứu issue trên GitHub.',
        unavailableServices: [{ id: 'github', name: 'GitHub' }],
      },
    );

    // 1. Admin logs in and selects two repositories (acme/ati and owner/repo) for the team via the real backend /api/connections/github/scope
    await loginUser(page, process.env.CHAT_ADMIN_EMAIL!, process.env.CHAT_ADMIN_PASSWORD!, workspaceId);

    await page.goto('/settings#github');
    const adminGithubRow = page.locator('#service-row-github');
    await expect(adminGithubRow).toBeVisible();

    const scopeSection = page.locator('#github-scope');
    await expect(scopeSection).toBeVisible();

    const scopeCounter = scopeSection.getByTestId('github-scope-counter');
    await expect(scopeCounter).toHaveText('Đã chọn 0/10');
    await expect(scopeSection.getByText('Private')).toHaveCount(2);
    await expect(scopeSection.getByText('Public')).toHaveCount(3);

    const filterInput = scopeSection.getByLabel('Tìm nhanh repository');
    await expect(filterInput).toBeVisible();
    await filterInput.fill('secret');
    await expect(scopeSection.getByRole('checkbox', { name: /acme\/secret/i })).toBeVisible();
    await expect(scopeSection.getByRole('checkbox', { name: /acme\/ati/i })).toHaveCount(0);
    await filterInput.fill('');

    await page.getByRole('checkbox', { name: /acme\/ati/i }).check();
    await page.getByRole('checkbox', { name: /owner\/repo/i }).check();
    await expect(scopeCounter).toHaveText('Đã chọn 2/10');
    await page.screenshot({ path: testInfo.outputPath('github-scope-selector.png'), fullPage: true });

    const saveScopeBtn = page.locator('#github-save-scope');
    await expect(saveScopeBtn).toBeEnabled();
    await saveScopeBtn.click();
    await expect(page.locator('#github-edit-scope')).toBeVisible();

    // 2. Member logs in, opens the refusal conversation, connects GitHub via the real OAuth PKCE callback route, and returns to the same conversation
    await page.evaluate(() => localStorage.clear());
    await loginUser(page, memberEmail, memberPassword, workspaceId);

    await page.goto(`/c/${refusalConvId}`);
    const connectFromChatBtn = page.locator('#github-connect');
    await expect(connectFromChatBtn).toBeVisible();
    const callbackResponsePromise = page.waitForResponse(
      (res) =>
        (res.url().includes('/api/connections/native/github/') || res.url().includes('/api/connections/github/callback')) &&
        res.url().endsWith('/callback') &&
        res.request().method() === 'POST',
    );
    await connectFromChatBtn.click();
    const hostConfirm = page.getByRole('region', { name: 'Xác nhận máy chủ GitHub' });
    await expect(hostConfirm).toBeVisible();
    await expect(hostConfirm).toContainText('Authorize:');
    await expect(hostConfirm).toContainText('Token:');
    await expect(hostConfirm).toContainText('API:');
    await hostConfirm.getByRole('button', { name: 'Tiếp tục tới GitHub' }).click();
    const callbackResponse = await callbackResponsePromise;
    expect(callbackResponse.status()).toBe(200);

    await expect(page).toHaveURL(new RegExp(`/c/${refusalConvId}$`));
    await expect(page.getByRole('heading', { name: 'Tôi chưa làm được yêu cầu này' })).toBeVisible();

    const memberCredRow = (
      await db.query(
        "SELECT id, status FROM service_credentials WHERE service = 'github' AND user_id = $1 AND workspace_id IS NULL",
        [memberId],
      )
    ).rows[0];
    expect(memberCredRow?.status).toBe('active');
    expect(memberCredRow?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    // 3. Member creates a new conversation and schedules a GitHub morning digest in auto_digest mode
    await page.goto('/');
    const requestBox = page.getByRole('textbox', { name: 'Mô tả công việc bạn muốn thực hiện' });
    await expect(requestBox).toBeVisible();
    await requestBox.fill('Mỗi sáng 8 giờ, gửi bản tin GitHub repo owner/repo lên Slack #general');
    await requestBox.press('Enter');

    await expect(page.locator('[data-moment="schedule"]')).toBeVisible();
    const autoRadio = page.locator('#schedule-mode-auto-digest');
    await expect(autoRadio).toBeVisible();

    if (genericDigestCreateEnabled) {
      await expect(autoRadio).toBeEnabled();
      await autoRadio.click();

      const v1Preview = page.getByTestId('generic-digest-v1-preview');
      await expect(v1Preview).toBeVisible();
      await expect(v1Preview).toContainText('owner/repo');
      await expect(v1Preview).toContainText('bob_octo');
      await expect(v1Preview).toContainText('staleDays: 2');
      await expect(v1Preview).toContainText('C01GENERAL');
      await page.screenshot({ path: testInfo.outputPath('github-digest-slack-proposal.png'), fullPage: true });

      const confirmAutoBtn = page.getByRole('button', { name: 'Xác nhận và bật tự gửi', exact: true });
      await expect(confirmAutoBtn).toBeVisible();
      await confirmAutoBtn.click();

      await expect(page.getByRole('status').filter({ hasText: 'Đang bật' })).toBeVisible();
      await expect(page.getByText('Tự gửi', { exact: true })).toBeVisible();

      // Verify V1 digest schedule pinned the real UUID credentialId and canonical SHA-256 configHash
      const schedRow = (
        await db.query(
          'SELECT id, kind, recurrence, digest_config, digest_config_hash FROM schedules WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
          [memberId],
        )
      ).rows[0];
      expect(schedRow.kind).toBe('digest');
      expect(schedRow.digest_config.version).toBe(1);
      expect(schedRow.digest_config.sources[0]?.pluginId).toBe('github');
      expect(schedRow.digest_config.sources[0]?.binding?.credentialId).toBe(memberCredRow.id);
      expect(schedRow.digest_config_hash).toBe(
        computeGenericDigestHashForTest(schedRow.digest_config, schedRow.recurrence),
      );

      if (slackFixtureOrigin) {
        await fetch(`${slackFixtureOrigin}/_fixture/reset`, { method: 'POST' });
      }

      // Run now and verify the digest is sent automatically without waiting for manual approval
      await page.getByRole('button', { name: 'Chạy lượt này ngay' }).click();
      await expect(page.getByRole('status').filter({ hasText: /Đã tự gửi báo cáo/ })).toBeVisible();

      if (slackFixtureOrigin) {
        const fxState = (await (await fetch(`${slackFixtureOrigin}/_fixture/state`)).json()) as {
          sendCalls: number;
          posts: Array<{ channel: string; ts: string; externalId: string }>;
        };
        expect(fxState.sendCalls).toBe(1);
        expect(fxState.posts).toHaveLength(1);
        const runRow = (
          await db.query(
            'SELECT status, delivery FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1',
            [schedRow.id],
          )
        ).rows[0];
        expect(runRow?.status).toBe('digest_sent');
        expect(runRow?.delivery?.externalId).toBe(fxState.posts[0]!.externalId);
      }

      // Verify on Tự động (/inbox) that the schedule shows "Tự gửi" and the latest run shows "Đã gửi" + destination (#general)
      await page.goto('/inbox');
      const scheduleRegion = page.getByRole('region', { name: 'Lịch chạy' });
      await expect(scheduleRegion).toBeVisible();
      await expect(scheduleRegion.getByText('Tự gửi', { exact: true })).toBeVisible();

      await scheduleRegion.getByRole('button', { name: 'Xem 10 lượt gần nhất' }).click();
      await expect(scheduleRegion.getByText(/Đã (?:tự )?gửi/).first()).toBeVisible();
      await expect(scheduleRegion.getByText(/#general|C01GENERAL/).first()).toBeVisible();
    } else {
      // Flag OFF: migrated GitHub source must block new auto creation (zero legacy fallback).
      await expect(autoRadio).toBeDisabled();
      const manualRadio = page.locator('#schedule-mode-manual');
      await expect(manualRadio).toBeChecked();
      await page.screenshot({ path: testInfo.outputPath('github-digest-flag-off-blocked.png'), fullPage: true });

      const confirmManualBtn = page.getByRole('button', { name: /Xác nhận/ });
      await expect(confirmManualBtn).toBeVisible();
      await confirmManualBtn.click();

      await expect(page.getByRole('status').filter({ hasText: 'Đang bật' })).toBeVisible();
      const schedRows = (
        await db.query(
          'SELECT id, kind FROM schedules WHERE user_id = $1 ORDER BY created_at DESC',
          [memberId],
        )
      ).rows;
      expect(schedRows).toHaveLength(1);
      expect(schedRows[0]?.kind).toBe('plan');
    }

    expect(externalRequests).toEqual([]);
  } finally {
    await db.end();
  }
});

test('GITHUB-DIGEST: [SEEDED_INTEGRATION] extended GitHub tools plan destination, preview badges, real backend execution, and Telegram digest proposal', async ({ page }, testInfo) => {
  test.skip(!enabled, 'requires schedule sandbox scenario with SCHEDULES_ENABLED=on');

  const externalRequests: string[] = [];
  await page.route(/github\.com|api\.github\.com/, (route) => {
    externalRequests.push(route.request().url());
    return route.abort('blockedbyclient');
  });

  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await loginUser(page, process.env.CHAT_ADMIN_EMAIL!, process.env.CHAT_ADMIN_PASSWORD!);
    const adminId = (await db.query('SELECT id FROM users WHERE email = $1', [process.env.CHAT_ADMIN_EMAIL!])).rows[0].id as string;
    const adminCredId = randomUUID();
    await db.query("DELETE FROM service_credentials WHERE service = 'github' AND user_id = $1", [adminId]);
    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'github', $2, NULL, $3, 'active')",
      [
        adminCredId,
        adminId,
        encryptCredentials(
          {
            accessToken: 'gho_admin_fixture_token',
            login: 'admin_octo',
            githubUserId: '9001',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
      ],
    );
    const adminScopeId = `personal:${adminId}`;
    await db.query('DELETE FROM github_team_scope');
    await db.query('INSERT INTO github_team_scope(id, chosen_by) VALUES($1, $2)', [adminScopeId, adminId]);
    await db.query(
      "INSERT INTO github_team_repos(scope_id, repo_id, full_name, name, position) VALUES($1, '100', 'owner/repo', 'repo', 1)",
      [adminScopeId],
    );

    // 1. Seed a conversation with a 4-step GitHub plan exercising create_issue (with assignees), update_issue, get_pull_request, and add_comment
    const planConvId = await fixtureConversation(db, adminId);
    await fixtureMessage(
      db,
      planConvId,
      'user',
      'Tạo issue mới, đóng issue #42, đọc PR #18 và bình luận xác nhận trên owner/repo'
    );

    const plan = {
      kind: 'plan',
      summary: 'Quản lý vòng đời Issue & PR trên GitHub',
      thinking: 'Tạo issue mới kèm người phụ trách, đóng issue #42, đọc thông tin PR #18 và để lại bình luận xác nhận.',
      warnings: [],
      connections: {
        github: {
          credentialId: adminCredId,
          githubUserId: '9001',
          login: 'admin_octo',
          repos: ['owner/repo'],
        },
      },
      resourceLabels: {
        'owner/repo': 'owner/repo',
      },
      steps: [
        {
          id: 'step_1',
          tool: 'github.create_issue',
          description: 'Tạo issue mới kèm người phụ trách',
          args: {
            repo: 'owner/repo',
            title: 'Sửa lỗi OAuth callback',
            body: 'Kiểm tra tham số state khi redirect',
            labels: ['bug', 'security'],
            assignees: ['alice'],
          },
          dependsOn: [],
        },
        {
          id: 'step_2',
          tool: 'github.update_issue',
          description: 'Đóng issue #42 sau khi vá lỗi',
          args: {
            repo: 'owner/repo',
            issueNumber: 42,
            title: 'Đóng issue #42 sau khi vá lỗi',
            state: 'closed',
            labels: ['bug'],
            assignees: ['alice', 'bob'],
          },
          dependsOn: ['step_1'],
        },
        {
          id: 'step_3',
          tool: 'github.get_pull_request',
          description: 'Đọc chi tiết PR #18',
          args: {
            repo: 'owner/repo',
            issueNumber: 18,
          },
          dependsOn: ['step_2'],
        },
        {
          id: 'step_4',
          tool: 'github.add_comment',
          description: 'Bình luận xác nhận vào issue #42',
          args: {
            repo: 'owner/repo',
            issueNumber: 42,
            body: 'Đã xác nhận bản vá trên PR #18.',
          },
          dependsOn: ['step_3'],
        },
      ],
    };

    const planText = JSON.stringify(plan);
    const planId = (
      await db.query(
        `INSERT INTO plans(conv_id, plan_json, plan_text, plan_hash, status, expires_at)
         VALUES($1, $2::jsonb, $3, $4, 'pending', now() + interval '30 minutes') RETURNING id`,
        [planConvId, planText, planText, createHash('sha256').update(planText).digest('hex')]
      )
    ).rows[0].id;
    await certifyFixturePlan(db, planId);

    await fixtureMessage(
      db,
      planConvId,
      'assistant',
      plan.summary,
      {
        type: 'plan',
        planId,
        plan: { ...plan, id: planId, status: 'pending' },
        resourceLabels: plan.resourceLabels,
      },
    );

    await page.goto(`/c/${planConvId}`);
    const planMoment = page.locator('#moment-4');
    await expect(planMoment).toBeVisible();

    // Verify FE-GH-1 & FE-GH-2: operation labels and #N destination formatting
    await expect(planMoment).toContainText('Tài khoản: @admin_octo (GitHub của bạn)');
    await expect(planMoment.getByText('owner/repo · #42').first()).toBeVisible();
    await expect(planMoment.getByText('owner/repo · #18')).toBeVisible();
    await expect(planMoment.getByText(/chưa có tên trong dữ liệu/)).toHaveCount(0);
    await expect(planMoment.getByText('Tạo mới', { exact: true })).toBeVisible();
    await expect(planMoment.getByText('Cập nhật issue', { exact: true })).toBeVisible();
    await expect(planMoment.getByText('Đọc PR', { exact: true })).toBeVisible();
    await expect(planMoment.getByText('Bình luận issue', { exact: true })).toBeVisible();

    // Verify FE-GH-3: open PreviewModal on step_2 (github.update_issue) and check badges
    await planMoment.locator('#preview-step_2').click();
    const previewBadges = page.getByTestId('github-preview-badges');
    await expect(previewBadges).toBeVisible();
    await expect(previewBadges.getByText('Đã đóng (closed)', { exact: true })).toBeVisible();
    await expect(previewBadges.getByText('#bug', { exact: true })).toBeVisible();
    await expect(previewBadges.getByText('@alice', { exact: true })).toBeVisible();
    await expect(previewBadges.getByText('@bob', { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('github-preview-modal-badges.png'), fullPage: true });
    await page.keyboard.press('Escape');
    await expect(previewBadges).toHaveCount(0);

    // Approve plan and execute through real Backend StepRunner + GITHUB_FAKE + PostgreSQL
    await page.getByRole('button', { name: /Duyệt kế hoạch/ }).click();
    await expect.poll(async () => (await db.query('SELECT status FROM plans WHERE id = $1', [planId])).rows[0]?.status).toBe('completed');

    // Verify ReceiptMoment (#moment-6)
    await expect(page.getByRole('heading', { level: 1, name: /^Đã xong 4 việc trên/ })).toBeVisible();
    await expect(page.getByText('✓ Đã tạo issue', { exact: true })).toBeVisible();
    await expect(page.getByText('✓ Đã cập nhật issue', { exact: true })).toBeVisible();
    await expect(page.getByText('✓ Đã đọc PR', { exact: true })).toBeVisible();
    await expect(page.getByText('✓ Đã bình luận', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'PR #18', exact: true })).toBeVisible();
    await expect(page.getByTestId('github-receipt-metrics').getByText('PR #18', { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('github-receipt-moment.png'), fullPage: true });

    // Verify PostgreSQL execution_steps outputs
    const stepRows = (
      await db.query('SELECT step_id, tool, status, output_json FROM execution_steps WHERE plan_id = $1 ORDER BY step_id', [planId])
    ).rows;
    expect(stepRows.map((r) => r.status)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded']);
    expect(stepRows[0].output_json.assignees).toEqual(['alice']);
    expect(stepRows[1].output_json.state).toBe('closed');
    expect(stepRows[2].output_json.isPullRequest).toBe(true);
    expect(stepRows[3].output_json.issueNumber).toBe(42);

    // 2. Verify FE-GH-4: github_digest proposal with Telegram destination
    const tgConvId = await fixtureConversation(db, adminId);
    await fixtureMessage(
      db,
      tgConvId,
      'user',
      'Mỗi sáng 8 giờ gửi bản tin GitHub repo owner/repo vào nhóm Telegram Kỹ Thuật ATI'
    );
    await fixtureMessage(
      db,
      tgConvId,
      'assistant',
      'Đề xuất lịch chạy tự động gửi qua Telegram',
      {
        type: 'schedule_proposal',
        services: ['github', 'telegram'],
        nextRuns: ['2026-11-03T01:00:00.000Z'],
        proposal: {
          kind: 'schedule',
          action: 'create',
          name: 'Bản tin GitHub Telegram',
          request: 'Mỗi sáng 8 giờ gửi bản tin GitHub repo owner/repo vào nhóm Telegram Kỹ Thuật ATI',
          recurrence: { type: 'daily', time: '08:00' },
          summary: 'Mỗi sáng 8 giờ, gửi bản tin GitHub vào nhóm Telegram Kỹ Thuật ATI.',
        },
        digestCandidate: {
          canAutoDigest: true,
          config: {
            githubUserId: 'gh-admin-1',
            githubLogin: 'admin_octo',
            repos: ['owner/repo'],
            channelId: '',
            channelName: '',
            telegramChatId: '-100999888',
            telegramChatTitle: 'Nhóm Kỹ Thuật ATI',
            windowHours: 24,
            staleDays: 3,
          },
        },
      },
    );

    await page.goto(`/c/${tgConvId}`);
    await expect(page.locator('[data-moment="schedule"]')).toBeVisible();
    const tgAutoRadio = page.locator('#schedule-mode-auto-digest');
    await expect(tgAutoRadio).toBeVisible();
    await tgAutoRadio.click();
    await expect(
      page.getByText(/Repo: owner\/repo · Telegram: Nhóm Kỹ Thuật ATI · Nội dung: Issue mới, PR chờ review quá 3 ngày/)
    ).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('github-digest-telegram-proposal.png'), fullPage: true });

    expect(externalRequests).toEqual([]);
  } finally {
    await db.end();
  }
});

test('GITHUB-DIGEST: [SEEDED_LEGACY_REGRESSION] pre-existing github_digest schedule still runs and delivers regardless of V1 creation flag', async ({ page }) => {
  test.skip(!enabled, 'requires schedule sandbox scenario with SCHEDULES_ENABLED=on');

  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const workspaceId = randomUUID();
  const memberId = randomUUID();
  const memberEmail = `github-legacy-${memberId}@example.test`;
  const memberPassword = 'Member@12345678';
  const credId = randomUUID();

  try {
    const adminId = (await db.query('SELECT id FROM users WHERE email = $1', [process.env.CHAT_ADMIN_EMAIL!])).rows[0].id as string;
    await db.query(
      "INSERT INTO users(id, email, password, name, status, role, email_verified) VALUES($1, $2, $3, 'GitHub Legacy User', 'active', 'member', true)",
      [memberId, memberEmail, hashPassword(memberPassword)],
    );
    await db.query(
      "INSERT INTO workspaces(id, name, invite_code, created_by) VALUES($1, 'ATI GitHub Legacy WS', $2, $3)",
      [workspaceId, `GL-${workspaceId.slice(0, 8).toUpperCase()}`, adminId],
    );
    await db.query(
      "INSERT INTO workspace_members(workspace_id, user_id, role, status) VALUES($1, $2, 'admin', 'active'), ($1, $3, 'member', 'active')",
      [workspaceId, adminId, memberId],
    );
    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'slack', NULL, $2, $3, 'active')",
      [
        randomUUID(),
        workspaceId,
        encryptCredentials(
          {
            botToken: 'xoxb-sandbox-slack-token',
            allowedScope: { channels: ['C_GENERAL', 'C_ATI_TEST'] },
          },
          ENCRYPTION_KEY,
        ),
      ],
    );
    await db.query(
      "INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status) VALUES($1, 'github', $2, NULL, $3, 'active')",
      [
        credId,
        memberId,
        encryptCredentials(
          {
            accessToken: 'gho_admin_fixture_token',
            login: 'admin_octo',
            githubUserId: '9001',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
      ],
    );
    await db.query('INSERT INTO github_team_scope(id, chosen_by) VALUES($1, $2)', [workspaceId, adminId]);
    await db.query(
      "INSERT INTO github_team_repos(scope_id, repo_id, full_name, name, position) VALUES($1, '100', 'owner/repo', 'repo', 1)",
      [workspaceId],
    );

    const convId = (
      await db.query(
        "INSERT INTO conversations(user_id, workspace_id, workspace_mode) VALUES($1, $2, 'organization') RETURNING id",
        [memberId, workspaceId],
      )
    ).rows[0].id as string;
    const recurrence = { type: 'daily' as const, time: '08:00' };
    const config = {
      credentialId: credId,
      githubUserId: '9001',
      login: 'admin_octo',
      repos: ['owner/repo'],
      channelId: 'C_GENERAL',
      channelName: 'general',
      staleDays: 2,
    };
    const configHash = computeDigestConfigHash({ config, recurrence, userId: memberId });
    const scheduleId = (
      await db.query(
        `INSERT INTO schedules(user_id, conv_id, workspace_id, workspace_mode, name, request, recurrence, services, status, kind, digest_config, digest_config_hash, digest_approved_at, next_run_at)
         VALUES($1, $2, $3, 'organization', 'Bản tin GitHub cũ', 'Mỗi sáng 8 giờ, gửi bản tin GitHub repo owner/repo lên Slack #general', $4::jsonb, $5, 'active', 'github_digest', $6::jsonb, $7, now(), now() + interval '1 day')
         RETURNING id`,
        [memberId, convId, workspaceId, JSON.stringify(recurrence), ['github', 'slack'], JSON.stringify(config), configHash],
      )
    ).rows[0].id as string;
    await fixtureMessage(db, convId, 'user', 'Mỗi sáng 8 giờ, gửi bản tin GitHub repo owner/repo lên Slack #general');
    await fixtureMessage(db, convId, 'assistant', 'Đã bật lịch bản tin GitHub cũ.', {
      type: 'schedule_state',
      scheduleId,
      status: 'active',
    });

    await loginUser(page, memberEmail, memberPassword, workspaceId);
    await page.goto('/inbox');
    const scheduleRegion = page.getByRole('region', { name: 'Lịch chạy' });
    await expect(scheduleRegion).toBeVisible();
    await expect(scheduleRegion.getByText('Bản tin GitHub cũ')).toBeVisible();
    await scheduleRegion.getByRole('button', { name: /Chạy/ }).click();
    await expect
      .poll(async () => {
        const r = (
          await db.query(
            'SELECT status FROM schedule_runs WHERE schedule_id = $1 ORDER BY created_at DESC LIMIT 1',
            [scheduleId],
          )
        ).rows[0];
        return r?.status;
      })
      .toBe('digest_sent');

    const kindRow = (await db.query('SELECT kind FROM schedules WHERE id = $1', [scheduleId])).rows[0];
    expect(kindRow?.kind).toBe('github_digest');
  } finally {
    await db.end();
  }
});
