import { randomUUID } from 'node:crypto';
import { test, expect, type Locator, type Page } from '@playwright/test';
import pg from 'pg';
import { hashPassword } from '../../../chat-api/src/db/repositories/user-repo.js';
import {
  buildFakeOpenApiSpec,
  startFakeOpenApiServer,
  type FakeOpenApiServer,
} from '../../../../scripts/fake-openapi-server.mjs';
import {
  startFakePluginOAuthServer,
  type FakePluginOAuthServer,
} from '../../../../scripts/fake-plugin-oauth.mjs';

const enabled =
  process.env.SANDBOX_SCENARIO === 'external_connectors' &&
  process.env.EXTERNAL_CONNECTORS_ENABLED === 'on' &&
  process.env.EXTERNAL_OAUTH_ENABLED === 'on';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function loginViaUi(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Mật khẩu', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Hôm nay bạn muốn nhờ việc gì?');
}

async function switchWorkspaceViaUi(
  page: Page,
  targetMenuLabel: RegExp,
  expectedButtonName: RegExp,
): Promise<void> {
  await page.getByRole('button', { name: /^Không gian làm việc:/ }).click();
  const menu = page.getByRole('menu', { name: 'Danh sách không gian làm việc' });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: targetMenuLabel }).click();
  await expect(page.getByRole('button', { name: expectedButtonName })).toBeVisible();
}

async function navigateToSettingsViaSidebar(page: Page, orgName?: string): Promise<void> {
  await page
    .getByRole('navigation', { name: 'Điều hướng chính' })
    .getByRole('link', { name: 'Kết nối dịch vụ' })
    .click();
  if (orgName) {
    await expect(page.getByTestId('settings-oauth-summary')).toContainText(orgName);
  }
}

async function navigateHomeViaSidebar(page: Page): Promise<void> {
  await page
    .getByRole('navigation', { name: 'Điều hướng chính' })
    .getByRole('link', { name: 'Không gian làm việc' })
    .click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Hôm nay bạn muốn nhờ việc gì?');
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(dims.scrollWidth).toBeLessThanOrEqual(dims.clientWidth);
}

async function waitForExternalConnectorsReady(extSection: Locator): Promise<void> {
  await expect(extSection).toBeVisible();
  await expect(extSection.getByText('Đang tải kết nối mở rộng...')).toHaveCount(0);
}

async function selectConnectorCard(extSection: Locator, displayName: string): Promise<Locator> {
  const card = extSection.getByRole('listitem').filter({ hasText: displayName });
  await expect(card).toBeVisible();
  const selectBtn = card.getByRole('button', { name: /Xem chi tiết|Đang xem chi tiết/ });
  if ((await selectBtn.textContent())?.trim() === 'Xem chi tiết') {
    await selectBtn.click();
  }
  const detail = extSection.getByTestId('external-connector-detail');
  await expect(detail.getByRole('heading', { name: displayName })).toBeVisible();
  await expect(detail.getByText('Đang tải chi tiết kết nối...')).toHaveCount(0);
  return detail;
}

async function expectNoPlaintextSecretsInBody(
  page: Page,
  secrets: ReadonlyArray<string>,
): Promise<void> {
  const bodyText = await page.evaluate(() => document.body.innerText);
  for (const secret of secrets) {
    if (secret) {
      expect(bodyText).not.toContain(secret);
    }
  }
}

async function verifyThreeHostnameOAuthDialog(
  page: Page,
  params: {
    authorizeHost: string;
    tokenHost: string;
    resourceHost: string;
    expectedIssuer: string;
    modeLabel: 'RFC 9207 iss' | 'Callback URL riêng';
  },
): Promise<Locator> {
  const dialog = page.locator('dialog.ext-oauth-confirm-dialog[open]');
  await expect(dialog).toBeVisible();

  // Modern Web Guidance: native <dialog> via showModal() with NO redundant role/aria-modal attributes
  await expect(dialog).toHaveJSProperty('tagName', 'DIALOG');
  expect(await dialog.getAttribute('role')).toBeNull();
  expect(await dialog.getAttribute('aria-modal')).toBeNull();
  const isNativeModal = await dialog.evaluate((el) => el.matches(':modal'));
  expect(isNativeModal).toBe(true);

  await expect(
    dialog.getByRole('heading', { name: 'Xác nhận 3 miền OAuth2 trước khi chuyển hướng' }),
  ).toBeVisible();

  const hostTable = dialog.locator('table.ext-host-table');
  await expect(
    hostTable.locator('tbody tr').filter({ hasText: 'Máy chủ uỷ quyền (Authorize)' }),
  ).toContainText(params.authorizeHost);
  await expect(
    hostTable.locator('tbody tr').filter({ hasText: 'Máy chủ cấp token (Token)' }),
  ).toContainText(params.tokenHost);
  await expect(
    hostTable.locator('tbody tr').filter({ hasText: 'Máy chủ dữ liệu (API / MCP)' }),
  ).toContainText(params.resourceHost);

  await expect(dialog.locator('.ext-oauth-meta-list')).toContainText(params.expectedIssuer);
  await expect(dialog.locator('.ext-oauth-meta-list')).toContainText(params.modeLabel);

  // Resource port differs from Authorize/Token port -> danger warning banner MUST appear
  await expect(dialog.locator('.ext-banner-danger[role="alert"]')).toContainText(
    'Cảnh báo: 3 tên miền OAuth2 thuộc các miền gốc hoặc cổng khác nhau',
  );

  return dialog;
}

test.describe.serial('EXT-04: External Connectors OAuth2 + PKCE Real PG16 E2E', () => {
  const runSuffix = randomUUID().slice(0, 6);
  const sharedSlug = `oauth-shared-${runSuffix}`;
  const mixupSlug = `oauth-mixup-${runSuffix}`;
  const pmSlug = `oauth-member-${runSuffix}`;
  const sharedDisplayName = `OAuth Shared API ${runSuffix}`;
  const mixupDisplayName = `OAuth Mixup API ${runSuffix}`;
  const pmDisplayName = `OAuth Member API ${runSuffix}`;
  const clientId = `planora-ext-oauth-${runSuffix}`;
  const clientSecret = `planora-ext-secret-${runSuffix}-DoNotLeak`;

  const orgName = `ATI OAuth Shared Org ${runSuffix}`;
  const pmOrgName = `ATI OAuth Member Org ${runSuffix}`;
  const member1Email = `ext-oauth-m1-${runSuffix}@example.test`;
  const member2Email = `ext-oauth-m2-${runSuffix}@example.test`;
  const member1Password = `OAuthM1@${runSuffix}123!`;
  const member2Password = `OAuthM2@${runSuffix}123!`;
  const member1Id = randomUUID();
  const member2Id = randomUUID();
  const orgWorkspaceId = randomUUID();
  const pmOrgWorkspaceId = randomUUID();

  let pool: pg.Pool | null = null;
  let adminId = '';
  let oauthServer: FakePluginOAuthServer | null = null;
  let oaServer: FakeOpenApiServer | null = null;

  test.beforeAll(async () => {
    if (!enabled) return;

    const databaseUrl = process.env.DATABASE_URL;
    const adminEmail = process.env.CHAT_ADMIN_EMAIL;
    const adminPassword = process.env.CHAT_ADMIN_PASSWORD;
    if (!databaseUrl || !adminEmail || !adminPassword) {
      throw new Error('EXT-04 requires DATABASE_URL and provisioned CHAT_ADMIN_* credentials');
    }

    pool = new pg.Pool({ connectionString: databaseUrl });

    const adminRes = await pool.query('SELECT id FROM users WHERE email = $1', [adminEmail]);
    if (!adminRes.rows[0]?.id) {
      throw new Error(`Provisioned admin user not found for email ${adminEmail}`);
    }
    adminId = adminRes.rows[0].id as string;

    await pool.query(
      `INSERT INTO users(id, email, password, name, status, role, email_verified)
       VALUES ($1, $2, $3, $4, 'active', 'member', true),
              ($5, $6, $7, $8, 'active', 'member', true)`,
      [
        member1Id,
        member1Email,
        hashPassword(member1Password),
        `OAuth Member 1 ${runSuffix}`,
        member2Id,
        member2Email,
        hashPassword(member2Password),
        `OAuth Member 2 ${runSuffix}`,
      ],
    );

    await pool.query(
      `INSERT INTO workspaces(id, name, invite_code, require_approval, created_by)
       VALUES ($1, $2, $3, true, $4),
              ($5, $6, $7, true, $4)`,
      [
        orgWorkspaceId,
        orgName,
        `OAU1-${runSuffix.toUpperCase()}`,
        adminId,
        pmOrgWorkspaceId,
        pmOrgName,
        `OAU2-${runSuffix.toUpperCase()}`,
      ],
    );

    await pool.query(
      `INSERT INTO workspace_members(workspace_id, user_id, role, status)
       VALUES ($1, $2, 'admin', 'active'),
              ($3, $2, 'admin', 'active'),
              ($3, $4, 'member', 'active'),
              ($3, $5, 'member', 'active')`,
      [orgWorkspaceId, adminId, pmOrgWorkspaceId, member1Id, member2Id],
    );

    oauthServer = await startFakePluginOAuthServer({
      clientId,
      clientSecret,
      tokenEndpointAuthMethod: 'client_secret_post',
      rotatingRefreshTokens: true,
      issuerMode: 'valid',
    });

    oaServer = await startFakeOpenApiServer({
      validateBearerToken: (token) => oauthServer!.validateBearerToken(token),
      title: `OAuth OpenAPI Fixture ${runSuffix}`,
    });
  });

  test.afterAll(async () => {
    await oauthServer?.close().catch(() => {});
    await oaServer?.close().catch(() => {});
    if (pool) {
      const workspaceIds = [orgWorkspaceId, pmOrgWorkspaceId];
      const memberIds = [member1Id, member2Id];
      try {
        await pool.query(
          `DELETE FROM plugin_oauth_states
           WHERE workspace_id = ANY($1::uuid[])
              OR user_id = ANY($2::uuid[])
              OR connector_id IN (
                SELECT id FROM external_connectors WHERE workspace_id = ANY($1::uuid[])
              )`,
          [workspaceIds, memberIds],
        );
        await pool.query(
          `DELETE FROM external_connector_credentials
           WHERE connector_id IN (
             SELECT id FROM external_connectors WHERE workspace_id = ANY($1::uuid[])
           )`,
          [workspaceIds],
        );
        await pool.query('DELETE FROM external_connectors WHERE workspace_id = ANY($1::uuid[])', [
          workspaceIds,
        ]);
        await pool.query(
          `DELETE FROM execution_steps
           WHERE plan_id IN (
             SELECT id FROM plans
             WHERE conv_id IN (
               SELECT id FROM conversations
               WHERE workspace_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])
             )
           )`,
          [workspaceIds, memberIds],
        );
        await pool.query(
          `DELETE FROM plans
           WHERE conv_id IN (
             SELECT id FROM conversations
             WHERE workspace_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])
           )`,
          [workspaceIds, memberIds],
        );
        await pool.query(
          `DELETE FROM messages
           WHERE conv_id IN (
             SELECT id FROM conversations
             WHERE workspace_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])
           )`,
          [workspaceIds, memberIds],
        );
        await pool.query(
          'DELETE FROM conversations WHERE workspace_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])',
          [workspaceIds, memberIds],
        );
        await pool.query(
          `DELETE FROM external_connector_audit_log
           WHERE details->>'workspaceId' = ANY($1::text[]) OR actor_user_id = ANY($2::uuid[])`,
          [workspaceIds, memberIds],
        );
        await pool.query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [workspaceIds]);
        await pool.query('DELETE FROM auth_sessions WHERE user_id = ANY($1::uuid[])', [memberIds]);
        await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [memberIds]);
      } finally {
        await pool.end();
      }
    }
  });

  test('EXT-04: 1. rfc9207_iss confidential OAuth2+PKCE, 3-hostname <dialog> modal, secret-free UI, and approved Cockpit execution', async ({
    page,
  }) => {
    test.skip(
      !enabled,
      'requires external_connectors sandbox scenario with EXTERNAL_CONNECTORS_ENABLED=on and EXTERNAL_OAUTH_ENABLED=on',
    );
    test.setTimeout(90_000);

    oauthServer!.setIssuerMode('valid');

    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaUi(page, process.env.CHAT_ADMIN_EMAIL!, process.env.CHAT_ADMIN_PASSWORD!);
    await switchWorkspaceViaUi(
      page,
      new RegExp(escapeRegex(orgName)),
      new RegExp(`^Không gian làm việc: ${escapeRegex(orgName)}$`),
    );
    await navigateToSettingsViaSidebar(page, orgName);

    const extSection = page.getByTestId('external-connectors-section');
    await waitForExternalConnectorsReady(extSection);
    await expect(page.getByTestId('external-connectors-disabled')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);

    // Create OpenAPI connector (shared, oauth2_pkce, rfc9207_iss, client_secret_post, rotatingRefreshTokens)
    await extSection.getByRole('button', { name: '+ Thêm kết nối mở rộng' }).click();
    const wizard = page.getByRole('dialog', {
      name: new RegExp(
        `^(?:Thêm kết nối mở rộng \\(MCP & OpenAPI\\)|Cấu hình kết nối: ${escapeRegex(sharedDisplayName)})$`,
      ),
    });
    await expect(wizard).toBeVisible();

    await wizard.getByLabel('Loại kết nối').selectOption('openapi_rest');
    await wizard.getByLabel('Mã định danh (slug)').fill(sharedSlug);
    await wizard.getByLabel('Tên hiển thị').fill(sharedDisplayName);
    await wizard
      .getByLabel('Từ khoá định tuyến (phân cách bằng dấu phẩy)')
      .fill(`${sharedSlug}, oauth, shared, items`);
    await wizard.getByLabel('Base URL').fill(oaServer!.origin);
    await wizard.getByLabel('Kiểu xác thực').selectOption('oauth2_pkce');
    await wizard.getByLabel('Quyền sở hữu khoá').selectOption('shared');
    await wizard.getByLabel('Authorization URL').fill(oauthServer!.authorizeUrl);
    await wizard.getByLabel('Token URL').fill(oauthServer!.tokenUrl);
    await wizard.getByLabel('Client ID').fill(clientId);
    await wizard
      .getByLabel('Scopes (cách nhau bằng dấu cách hoặc dấu phẩy)')
      .fill('items:read items:write');
    await wizard.getByLabel('Chế độ xác minh Issuer').selectOption('rfc9207_iss');
    await wizard.getByLabel('Expected Issuer').fill(oauthServer!.issuer);
    await wizard
      .getByLabel('Phương thức xác thực Token Endpoint')
      .selectOption('client_secret_post');
    await expect(wizard.getByLabel('Refresh token xoay vòng (Rotating)')).toBeChecked();
    await wizard.getByLabel('Client Secret (tuỳ chọn khi tạo)').fill(clientSecret);
    await wizard.getByRole('button', { name: 'Lưu & Tiếp tục sang Bước 2' }).click();

    // Step 2: Import OpenAPI spec & approve list_items (read) + create_item (write)
    const specTextarea = wizard.getByLabel('Đặc tả OpenAPI 3.x (JSON hoặc YAML)');
    await expect(specTextarea).toBeVisible();
    await specTextarea.fill(JSON.stringify(buildFakeOpenApiSpec({ title: sharedDisplayName })));
    await wizard.getByRole('button', { name: 'Nhập đặc tả OpenAPI' }).click();

    await expect(wizard.getByText('list_items', { exact: true })).toBeVisible();
    await expect(wizard.getByText('create_item', { exact: true })).toBeVisible();

    const listItemsRow = wizard
      .locator('tbody tr')
      .filter({ has: page.locator('span', { hasText: /^list_items$/ }) });
    await listItemsRow.getByLabel('Loại tác động cho list_items').selectOption('read');
    await listItemsRow.getByRole('button', { name: 'Duyệt & Bật' }).click();
    await expect(listItemsRow.getByText('Đã bật', { exact: true })).toBeVisible();

    const createItemRow = wizard
      .locator('tbody tr')
      .filter({ has: page.locator('span', { hasText: /^create_item$/ }) });
    await createItemRow.getByLabel('Loại tác động cho create_item').selectOption('write');
    await createItemRow.getByRole('button', { name: 'Duyệt & Bật' }).click();
    await expect(createItemRow.getByText('Đã bật', { exact: true })).toBeVisible();

    await wizard.getByRole('button', { name: 'Tiếp tục sang Bước 3' }).click();
    await expect(wizard.getByText('2 công cụ đang bật')).toBeVisible();
    await expect(wizard.getByText('Trạng thái hiện tại: Hoạt động')).toBeVisible();
    await wizard.getByRole('button', { name: 'Hoàn tất' }).click();
    await expect(wizard).not.toBeVisible();

    const detail = await selectConnectorCard(extSection, sharedDisplayName);
    const appOrigin = new URL(page.url()).origin;
    await expect(detail.getByTestId('oauth-redirect-uri')).toHaveText(
      `${appOrigin}/connections/callback`,
    );
    await expect(detail.getByText('Client Secret: Đã lưu')).toBeVisible();

    const expectedOAuthHost = new URL(oauthServer!.origin).host.toLowerCase();
    const expectedApiHost = new URL(oaServer!.origin).host.toLowerCase();

    const connectBtn = detail.getByRole('button', { name: 'Kết nối OAuth2' });
    await expect(connectBtn).toBeEnabled();

    // Cancel first in 3-hostname <dialog> -> must NOT redirect or hit authorize endpoint
    await connectBtn.click();
    const firstModal = await verifyThreeHostnameOAuthDialog(page, {
      authorizeHost: expectedOAuthHost,
      tokenHost: expectedOAuthHost,
      resourceHost: expectedApiHost,
      expectedIssuer: oauthServer!.issuer,
      modeLabel: 'RFC 9207 iss',
    });
    await firstModal.getByRole('button', { name: 'Huỷ', exact: true }).click();
    await expect(firstModal).not.toBeVisible();
    expect(oauthServer!.stats.authorizeHits).toBe(0);

    // Re-open 3-hostname <dialog> and confirm -> real 302 through fake-plugin-oauth -> PluginCallbackView -> /settings
    await connectBtn.click();
    const confirmModal = await verifyThreeHostnameOAuthDialog(page, {
      authorizeHost: expectedOAuthHost,
      tokenHost: expectedOAuthHost,
      resourceHost: expectedApiHost,
      expectedIssuer: oauthServer!.issuer,
      modeLabel: 'RFC 9207 iss',
    });
    await confirmModal.getByRole('button', { name: 'Xác nhận & chuyển hướng', exact: true }).click();

    await page.waitForURL(/\/settings(?:#external-connectors)?$/);
    const extAfter = page.getByTestId('external-connectors-section');
    await waitForExternalConnectorsReady(extAfter);
    const detailAfter = await selectConnectorCard(extAfter, sharedDisplayName);
    await expect(detailAfter.getByText(/Đang hoạt động \(v1\)/)).toBeVisible();
    await expect(detailAfter.getByRole('button', { name: 'Ngắt kết nối' })).toBeVisible();

    expect(oauthServer!.stats.authorizeHits).toBe(1);
    expect(oauthServer!.stats.authCodeTokenHits).toBe(1);
    expect(oauthServer!.stats.issuedAccessTokens).toHaveLength(1);
    expect(oauthServer!.stats.issuedRefreshTokens).toHaveLength(1);

    const sharedCredDb = await pool!.query(
      `SELECT c.status, c.credential_kind
       FROM external_connector_credentials c
       JOIN external_connectors ec ON ec.id = c.connector_id
       WHERE ec.workspace_id = $1 AND ec.slug = $2 AND c.credential_kind = 'shared_secret'`,
      [orgWorkspaceId, sharedSlug],
    );
    expect(sharedCredDb.rows[0]?.status).toBe('active');

    await expectNoPlaintextSecretsInBody(page, [
      clientSecret,
      ...oauthServer!.stats.issuedAccessTokens,
      ...oauthServer!.stats.issuedRefreshTokens,
    ]);

    // Navigate to chat, plan create_item, verify preview card, approve plan_hash, and verify execution
    await navigateHomeViaSidebar(page);
    await expect(
      page.getByRole('button', { name: new RegExp(`^Không gian làm việc: ${escapeRegex(orgName)}$`) }),
    ).toBeVisible();

    const requestBox = page.getByRole('textbox', {
      name: 'Mô tả công việc bạn muốn thực hiện',
    });
    await requestBox.fill(`Tạo mục mới trên ${sharedSlug}`);
    await requestBox.press('Enter');

    await page.waitForURL(/\/c\/[0-9a-f-]{36}/);
    const convId = page.url().match(/\/c\/([0-9a-f-]{36})/)?.[1];
    expect(convId).toBeTruthy();

    const planSection = page.locator('#moment-4[data-moment="4"]');
    await expect(planSection).toBeVisible();
    await expect(planSection).toContainText(sharedDisplayName);
    await expect(planSection).toContainText(`POST ${oaServer!.origin}/items · create_item`);
    await expectNoPlaintextSecretsInBody(page, [
      clientSecret,
      ...oauthServer!.stats.issuedAccessTokens,
      ...oauthServer!.stats.issuedRefreshTokens,
    ]);

    const beforeWriteCalls = oaServer!.stats.writeCalls;
    await page.locator('#btn-approve-plan').click();

    const receiptSection = page.locator('#moment-6[data-moment="6"]');
    await expect(receiptSection).toBeVisible();

    await expect
      .poll(async () => {
        const res = await pool!.query(
          'SELECT status FROM plans WHERE conv_id = $1 ORDER BY created_at DESC LIMIT 1',
          [convId],
        );
        return res.rows[0]?.status;
      })
      .toBe('completed');

    expect(oaServer!.stats.writeCalls - beforeWriteCalls).toBe(1);
    expect(oaServer!.stats.writeCalls).toBe(1);
    expect(oaServer!.stats.acceptedBearerTokens.at(-1)).toBe(
      oauthServer!.stats.issuedAccessTokens.at(-1),
    );

    // Single-service 1-step receipt renders ReceiptCard inside #receipt-chain (WorkflowFlowCanvas is only for >= 2 services or data-flow edges)
    await expect(receiptSection.locator('#heading-moment-6')).toHaveText(
      'Đã xong 1 việc trên 1 công cụ',
    );
    const receiptChain = receiptSection.locator('#receipt-chain');
    await expect(receiptChain).toContainText(sharedDisplayName);
    await expect(receiptChain).toContainText('✓ Đã hoàn thành');
    await expect(receiptChain).toContainText(`POST ${oaServer!.origin}/items · create_item`);
    await receiptChain.getByText('Chi tiết kỹ thuật').click();
    await expect(receiptChain).toContainText(`ext.${sharedSlug}.create_item`);
    await expectNoPlaintextSecretsInBody(page, [
      clientSecret,
      ...oauthServer!.stats.issuedAccessTokens,
      ...oauthServer!.stats.issuedRefreshTokens,
    ]);
  });

  test('EXT-04: 2. blocks OAuth Mix-Up wrong iss on shared callback, burns single-use state, and blocks replay', async ({
    page,
  }) => {
    test.skip(
      !enabled,
      'requires external_connectors sandbox scenario with EXTERNAL_CONNECTORS_ENABLED=on and EXTERNAL_OAUTH_ENABLED=on',
    );
    test.setTimeout(90_000);

    oauthServer!.setIssuerMode('wrong', 'http://127.0.0.1:9999/evil-issuer');

    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaUi(page, process.env.CHAT_ADMIN_EMAIL!, process.env.CHAT_ADMIN_PASSWORD!);
    await switchWorkspaceViaUi(
      page,
      new RegExp(escapeRegex(orgName)),
      new RegExp(`^Không gian làm việc: ${escapeRegex(orgName)}$`),
    );
    await navigateToSettingsViaSidebar(page, orgName);

    const extSection = page.getByTestId('external-connectors-section');
    await waitForExternalConnectorsReady(extSection);

    // Create second rfc9207_iss connector with client_secret saved
    await extSection.getByRole('button', { name: '+ Thêm kết nối mở rộng' }).click();
    const wizard = page.getByRole('dialog', {
      name: new RegExp(
        `^(?:Thêm kết nối mở rộng \\(MCP & OpenAPI\\)|Cấu hình kết nối: ${escapeRegex(mixupDisplayName)})$`,
      ),
    });
    await expect(wizard).toBeVisible();

    await wizard.getByLabel('Loại kết nối').selectOption('openapi_rest');
    await wizard.getByLabel('Mã định danh (slug)').fill(mixupSlug);
    await wizard.getByLabel('Tên hiển thị').fill(mixupDisplayName);
    await wizard
      .getByLabel('Từ khoá định tuyến (phân cách bằng dấu phẩy)')
      .fill(`${mixupSlug}, mixup`);
    await wizard.getByLabel('Base URL').fill(oaServer!.origin);
    await wizard.getByLabel('Kiểu xác thực').selectOption('oauth2_pkce');
    await wizard.getByLabel('Quyền sở hữu khoá').selectOption('shared');
    await wizard.getByLabel('Authorization URL').fill(oauthServer!.authorizeUrl);
    await wizard.getByLabel('Token URL').fill(oauthServer!.tokenUrl);
    await wizard.getByLabel('Client ID').fill(clientId);
    await wizard
      .getByLabel('Scopes (cách nhau bằng dấu cách hoặc dấu phẩy)')
      .fill('items:read');
    await wizard.getByLabel('Chế độ xác minh Issuer').selectOption('rfc9207_iss');
    await wizard.getByLabel('Expected Issuer').fill(oauthServer!.issuer);
    await wizard
      .getByLabel('Phương thức xác thực Token Endpoint')
      .selectOption('client_secret_post');
    await wizard.getByLabel('Client Secret (tuỳ chọn khi tạo)').fill(clientSecret);
    await wizard.getByRole('button', { name: 'Lưu & Tiếp tục sang Bước 2' }).click();

    await expect(wizard.getByRole('button', { name: 'Tiếp tục sang Bước 3' })).toBeVisible();
    await wizard.getByRole('button', { name: 'Tiếp tục sang Bước 3' }).click();
    await wizard.getByRole('button', { name: 'Hoàn tất' }).click();
    await expect(wizard).not.toBeVisible();

    const mixupRow = await pool!.query(
      'SELECT id FROM external_connectors WHERE workspace_id = $1 AND slug = $2',
      [orgWorkspaceId, mixupSlug],
    );
    const mixupConnectorId = mixupRow.rows[0]?.id as string;
    expect(mixupConnectorId).toBeTruthy();

    const detail = await selectConnectorCard(extSection, mixupDisplayName);
    await expect(detail.getByText('Client Secret: Đã lưu')).toBeVisible();

    const authCodeTokenHitsBefore = oauthServer!.stats.authCodeTokenHits;

    const connectBtn = detail.getByRole('button', { name: 'Kết nối OAuth2' });
    await expect(connectBtn).toBeEnabled();
    await connectBtn.click();

    const confirmModal = await verifyThreeHostnameOAuthDialog(page, {
      authorizeHost: new URL(oauthServer!.origin).host.toLowerCase(),
      tokenHost: new URL(oauthServer!.origin).host.toLowerCase(),
      resourceHost: new URL(oaServer!.origin).host.toLowerCase(),
      expectedIssuer: oauthServer!.issuer,
      modeLabel: 'RFC 9207 iss',
    });
    await confirmModal.getByRole('button', { name: 'Xác nhận & chuyển hướng', exact: true }).click();

    // PluginCallbackView must surface issuer mismatch alert and NEVER hit /oauth/token
    const mixupAlert = page.getByRole('alert');
    await expect(mixupAlert).toBeVisible();
    await expect(mixupAlert).toContainText(/issuer/i);
    await expect(mixupAlert).toContainText(/không khớp/i);

    expect(oauthServer!.stats.authCodeTokenHits).toBe(authCodeTokenHitsBefore);

    const activeCredCount = await pool!.query(
      `SELECT COUNT(*)::int AS cnt
       FROM external_connector_credentials
       WHERE connector_id = $1 AND credential_kind = 'shared_secret' AND status = 'active'`,
      [mixupConnectorId],
    );
    expect(activeCredCount.rows[0]?.cnt).toBe(0);

    const remainingStates = await pool!.query(
      'SELECT COUNT(*)::int AS cnt FROM plugin_oauth_states WHERE connector_id = $1',
      [mixupConnectorId],
    );
    expect(remainingStates.rows[0]?.cnt).toBe(0);

    // Replay captured code + state with corrected iss -> MUST STILL BE REJECTED (state already burned!)
    expect(oauthServer!.stats.lastAuthorizeRedirectUrl).toBeTruthy();
    const capturedRedirect = new URL(oauthServer!.stats.lastAuthorizeRedirectUrl!);
    const capturedCode = capturedRedirect.searchParams.get('code');
    const capturedState = capturedRedirect.searchParams.get('state');
    expect(capturedCode).toBeTruthy();
    expect(capturedState).toBeTruthy();
    expect(capturedRedirect.searchParams.get('iss')).toBe('http://127.0.0.1:9999/evil-issuer');

    const replayQuery = new URLSearchParams({
      code: capturedCode!,
      state: capturedState!,
      iss: oauthServer!.issuer,
    });
    await page.goto(`/connections/callback?${replayQuery.toString()}`);

    const replayAlert = page.getByRole('alert');
    await expect(replayAlert).toBeVisible({ timeout: 15_000 });
    await expect(replayAlert).toContainText(/hết hạn|không còn hợp lệ/i);
    expect(oauthServer!.stats.authCodeTokenHits).toBe(authCodeTokenHitsBefore);

    const activeCredAfterReplay = await pool!.query(
      `SELECT COUNT(*)::int AS cnt
       FROM external_connector_credentials
       WHERE connector_id = $1 AND credential_kind = 'shared_secret' AND status = 'active'`,
      [mixupConnectorId],
    );
    expect(activeCredAfterReplay.rows[0]?.cnt).toBe(0);
  });

  test('EXT-04: 3. dedicated_redirect_uri without iss, Org per_member client_secret privacy, expired-token DB-Lease refresh, Member 2 isolation, and 390x844 responsive check', async ({
    page,
    browser,
  }) => {
    test.skip(
      !enabled,
      'requires external_connectors sandbox scenario with EXTERNAL_CONNECTORS_ENABLED=on and EXTERNAL_OAUTH_ENABLED=on',
    );
    test.setTimeout(120_000);

    // IdP omits `iss` query param -> dedicated_redirect_uri mode MUST still succeed safely
    oauthServer!.setIssuerMode('omit');

    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaUi(page, process.env.CHAT_ADMIN_EMAIL!, process.env.CHAT_ADMIN_PASSWORD!);
    await switchWorkspaceViaUi(
      page,
      new RegExp(escapeRegex(pmOrgName)),
      new RegExp(`^Không gian làm việc: ${escapeRegex(pmOrgName)}$`),
    );
    await navigateToSettingsViaSidebar(page, pmOrgName);

    const adminExtSection = page.getByTestId('external-connectors-section');
    await waitForExternalConnectorsReady(adminExtSection);

    // Admin creates per_member + dedicated_redirect_uri connector in isolated pmOrgName workspace
    await adminExtSection.getByRole('button', { name: '+ Thêm kết nối mở rộng' }).click();
    const wizard = page.getByRole('dialog', {
      name: new RegExp(
        `^(?:Thêm kết nối mở rộng \\(MCP & OpenAPI\\)|Cấu hình kết nối: ${escapeRegex(pmDisplayName)})$`,
      ),
    });
    await expect(wizard).toBeVisible();

    await wizard.getByLabel('Loại kết nối').selectOption('openapi_rest');
    await wizard.getByLabel('Mã định danh (slug)').fill(pmSlug);
    await wizard.getByLabel('Tên hiển thị').fill(pmDisplayName);
    await wizard
      .getByLabel('Từ khoá định tuyến (phân cách bằng dấu phẩy)')
      .fill(`${pmSlug}, member, dedicated, items`);
    await wizard.getByLabel('Base URL').fill(oaServer!.origin);
    await wizard.getByLabel('Kiểu xác thực').selectOption('oauth2_pkce');
    await wizard.getByLabel('Quyền sở hữu khoá').selectOption('per_member');
    await wizard.getByLabel('Authorization URL').fill(oauthServer!.authorizeUrl);
    await wizard.getByLabel('Token URL').fill(oauthServer!.tokenUrl);
    await wizard.getByLabel('Client ID').fill(clientId);
    await wizard
      .getByLabel('Scopes (cách nhau bằng dấu cách hoặc dấu phẩy)')
      .fill('items:read items:write');
    await wizard.getByLabel('Chế độ xác minh Issuer').selectOption('dedicated_redirect_uri');
    await wizard.getByLabel('Expected Issuer').fill(oauthServer!.issuer);
    await wizard
      .getByLabel('Phương thức xác thực Token Endpoint')
      .selectOption('client_secret_post');
    await expect(wizard.getByLabel('Refresh token xoay vòng (Rotating)')).toBeChecked();
    await wizard.getByLabel('Client Secret (tuỳ chọn khi tạo)').fill(clientSecret);
    await wizard.getByRole('button', { name: 'Lưu & Tiếp tục sang Bước 2' }).click();

    const specTextarea = wizard.getByLabel('Đặc tả OpenAPI 3.x (JSON hoặc YAML)');
    await expect(specTextarea).toBeVisible();
    await specTextarea.fill(JSON.stringify(buildFakeOpenApiSpec({ title: pmDisplayName })));
    await wizard.getByRole('button', { name: 'Nhập đặc tả OpenAPI' }).click();

    await expect(wizard.getByText('list_items', { exact: true })).toBeVisible();
    await expect(wizard.getByText('create_item', { exact: true })).toBeVisible();

    const listItemsRow = wizard
      .locator('tbody tr')
      .filter({ has: page.locator('span', { hasText: /^list_items$/ }) });
    await listItemsRow.getByLabel('Loại tác động cho list_items').selectOption('read');
    await listItemsRow.getByRole('button', { name: 'Duyệt & Bật' }).click();
    await expect(listItemsRow.getByText('Đã bật', { exact: true })).toBeVisible();

    const createItemRow = wizard
      .locator('tbody tr')
      .filter({ has: page.locator('span', { hasText: /^create_item$/ }) });
    await createItemRow.getByLabel('Loại tác động cho create_item').selectOption('write');
    await createItemRow.getByRole('button', { name: 'Duyệt & Bật' }).click();
    await expect(createItemRow.getByText('Đã bật', { exact: true })).toBeVisible();

    await wizard.getByRole('button', { name: 'Tiếp tục sang Bước 3' }).click();
    await expect(wizard.getByText('2 công cụ đang bật')).toBeVisible();
    await wizard.getByRole('button', { name: 'Hoàn tất' }).click();
    await expect(wizard).not.toBeVisible();

    const pmConnRow = await pool!.query(
      'SELECT id FROM external_connectors WHERE workspace_id = $1 AND slug = $2',
      [pmOrgWorkspaceId, pmSlug],
    );
    const pmConnectorId = pmConnRow.rows[0]?.id as string;
    expect(pmConnectorId).toBeTruthy();

    const adminDetail = await selectConnectorCard(adminExtSection, pmDisplayName);
    const dedicatedUriText = (await adminDetail.getByTestId('oauth-redirect-uri').textContent())?.trim() ?? '';
    expect(dedicatedUriText).toMatch(
      new RegExp(
        `\\/connections\\/external\\/${escapeRegex(pmConnectorId)}\\/[0-9a-f]{16}\\/callback$`,
        'i',
      ),
    );
    await expect(adminDetail.getByText('Client Secret: Đã lưu')).toBeVisible();

    // --- Member 1: mobile responsive check, client_secret privacy, dedicated OAuth2 without iss, DB-Lease refresh ---
    const member1Context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    try {
      const member1Page = await member1Context.newPage();
      await loginViaUi(member1Page, member1Email, member1Password);
      await switchWorkspaceViaUi(
        member1Page,
        new RegExp(escapeRegex(pmOrgName)),
        new RegExp(`^Không gian làm việc: ${escapeRegex(pmOrgName)}$`),
      );
      await navigateToSettingsViaSidebar(member1Page, pmOrgName);

      const member1Ext = member1Page.getByTestId('external-connectors-section');
      await waitForExternalConnectorsReady(member1Ext);
      const member1Detail = await selectConnectorCard(member1Ext, pmDisplayName);

      // 390x844 mobile viewport check: zero horizontal overflow
      await member1Page.setViewportSize({ width: 390, height: 844 });
      await expect(member1Detail).toBeVisible();
      await expectNoHorizontalOverflow(member1Page);
      await member1Page.setViewportSize({ width: 1440, height: 900 });

      // Spec r3 §5.7: Org member MUST see ZERO "Client Secret" text, input, or badge
      const member1SectionText = await member1Ext.innerText();
      expect(member1SectionText).not.toMatch(/client\s*secret/i);
      await expect(member1Ext.getByLabel(/Client Secret/i)).toHaveCount(0);
      await expect(member1Ext.getByTestId('oauth-redirect-uri')).toHaveCount(0);
      await expectNoPlaintextSecretsInBody(member1Page, [clientSecret]);

      // Member 1 completes personal OAuth2 PKCE via dedicated_redirect_uri with omitted `iss`
      const m1ConnectBtn = member1Detail.getByRole('button', { name: 'Kết nối OAuth2' });
      await expect(m1ConnectBtn).toBeEnabled();
      await m1ConnectBtn.click();

      const m1Modal = await verifyThreeHostnameOAuthDialog(member1Page, {
        authorizeHost: new URL(oauthServer!.origin).host.toLowerCase(),
        tokenHost: new URL(oauthServer!.origin).host.toLowerCase(),
        resourceHost: new URL(oaServer!.origin).host.toLowerCase(),
        expectedIssuer: oauthServer!.issuer,
        modeLabel: 'Callback URL riêng',
      });
      await m1Modal.getByRole('button', { name: 'Xác nhận & chuyển hướng', exact: true }).click();

      await member1Page.waitForURL(/\/settings(?:#external-connectors)?$/);
      const m1ExtAfter = member1Page.getByTestId('external-connectors-section');
      await waitForExternalConnectorsReady(m1ExtAfter);
      const m1DetailAfter = await selectConnectorCard(m1ExtAfter, pmDisplayName);
      await expect(m1DetailAfter.getByText(/Đang hoạt động \(v1\)/)).toBeVisible();
      await expect(m1DetailAfter.getByRole('button', { name: 'Ngắt kết nối' })).toBeVisible();

      // Confirm dedicated callback path was used with NO `iss` query param
      expect(oauthServer!.stats.lastAuthorizeRedirectUrl).toBeTruthy();
      const dedicatedCallbackUrl = new URL(oauthServer!.stats.lastAuthorizeRedirectUrl!);
      expect(dedicatedCallbackUrl.pathname).toMatch(
        new RegExp(
          `^\\/connections\\/external\\/${escapeRegex(pmConnectorId)}\\/[0-9a-f]{16}\\/callback$`,
          'i',
        ),
      );
      expect(dedicatedCallbackUrl.searchParams.has('iss')).toBe(false);

      const member1InitialAccessToken = oauthServer!.stats.issuedAccessTokens.at(-1);
      expect(member1InitialAccessToken).toBeTruthy();

      await expectNoPlaintextSecretsInBody(member1Page, [
        clientSecret,
        ...oauthServer!.stats.issuedAccessTokens,
        ...oauthServer!.stats.issuedRefreshTokens,
      ]);

      // Deterministically expire Member 1's access token in BOTH oauthServer AND PostgreSQL
      oauthServer!.expireAllAccessTokens();
      const expireUpdate = await pool!.query(
        `UPDATE external_connector_credentials
         SET token_expires_at = now() - interval '5 minutes'
         WHERE connector_id = $1 AND user_id = $2 AND credential_kind = 'member_grant' AND status = 'active'`,
        [pmConnectorId, member1Id],
      );
      expect(expireUpdate.rowCount).toBe(1);

      const refreshHitsBefore = oauthServer!.stats.refreshTokenHits;
      const writeCallsBefore = oaServer!.stats.writeCalls;

      // Member 1 executes approved Cockpit plan -> LeaseTokenManager refreshes strictly ONCE
      await navigateHomeViaSidebar(member1Page);
      await expect(
        member1Page.getByRole('button', {
          name: new RegExp(`^Không gian làm việc: ${escapeRegex(pmOrgName)}$`),
        }),
      ).toBeVisible();

      const m1RequestBox = member1Page.getByRole('textbox', {
        name: 'Mô tả công việc bạn muốn thực hiện',
      });
      await m1RequestBox.fill(`Tạo mục mới trên ${pmSlug}`);
      await m1RequestBox.press('Enter');

      await member1Page.waitForURL(/\/c\/[0-9a-f-]{36}/);
      const m1ConvId = member1Page.url().match(/\/c\/([0-9a-f-]{36})/)?.[1];
      expect(m1ConvId).toBeTruthy();

      const m1Plan = member1Page.locator('#moment-4[data-moment="4"]');
      await expect(m1Plan).toBeVisible();
      await expect(m1Plan).toContainText(`POST ${oaServer!.origin}/items · create_item`);

      await member1Page.locator('#btn-approve-plan').click();

      const m1Receipt = member1Page.locator('#moment-6[data-moment="6"]');
      await expect(m1Receipt).toBeVisible();

      await expect
        .poll(async () => {
          const res = await pool!.query(
            'SELECT status FROM plans WHERE conv_id = $1 ORDER BY created_at DESC LIMIT 1',
            [m1ConvId],
          );
          return res.rows[0]?.status;
        })
        .toBe('completed');

      expect(oauthServer!.stats.refreshTokenHits - refreshHitsBefore).toBe(1);
      expect(oauthServer!.stats.refreshTokenHits).toBe(1);
      expect(oaServer!.stats.writeCalls - writeCallsBefore).toBe(1);

      const rotatedAccessToken = oauthServer!.stats.issuedAccessTokens.at(-1);
      expect(rotatedAccessToken).toBeTruthy();
      expect(rotatedAccessToken).not.toBe(member1InitialAccessToken);
      expect(oaServer!.stats.acceptedBearerTokens.at(-1)).toBe(rotatedAccessToken);

      const dbLeaseRow = await pool!.query(
        `SELECT refresh_state, (token_expires_at > now()) AS expires_in_future
         FROM external_connector_credentials
         WHERE connector_id = $1 AND user_id = $2 AND credential_kind = 'member_grant' AND status = 'active'`,
        [pmConnectorId, member1Id],
      );
      expect(dbLeaseRow.rows[0]?.refresh_state).toBe('idle');
      expect(dbLeaseRow.rows[0]?.expires_in_future).toBe(true);

      // Single-service 1-step receipt renders ReceiptCard inside #receipt-chain
      await expect(m1Receipt.locator('#heading-moment-6')).toHaveText(
        'Đã xong 1 việc trên 1 công cụ',
      );
      const m1ReceiptChain = m1Receipt.locator('#receipt-chain');
      await expect(m1ReceiptChain).toContainText(pmDisplayName);
      await expect(m1ReceiptChain).toContainText('✓ Đã hoàn thành');
      await expect(m1ReceiptChain).toContainText(`POST ${oaServer!.origin}/items · create_item`);
      await m1ReceiptChain.getByText('Chi tiết kỹ thuật').click();
      await expect(m1ReceiptChain).toContainText(`ext.${pmSlug}.create_item`);
      await expectNoPlaintextSecretsInBody(member1Page, [
        clientSecret,
        ...oauthServer!.stats.issuedAccessTokens,
        ...oauthServer!.stats.issuedRefreshTokens,
      ]);
    } finally {
      await member1Context.close();
    }

    // --- Member 2: isolated from Member 1's per_member grant in Settings & Chat ---
    const member2Context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    try {
      const member2Page = await member2Context.newPage();
      await loginViaUi(member2Page, member2Email, member2Password);
      await switchWorkspaceViaUi(
        member2Page,
        new RegExp(escapeRegex(pmOrgName)),
        new RegExp(`^Không gian làm việc: ${escapeRegex(pmOrgName)}$`),
      );
      await navigateToSettingsViaSidebar(member2Page, pmOrgName);

      const member2Ext = member2Page.getByTestId('external-connectors-section');
      await waitForExternalConnectorsReady(member2Ext);
      const member2Detail = await selectConnectorCard(member2Ext, pmDisplayName);

      await expect(member2Detail.getByText('Chưa kết nối OAuth2')).toBeVisible();
      await expect(member2Detail.getByText(/Đang hoạt động \(v\d+\)/)).toHaveCount(0);
      await expect(member2Detail.getByRole('button', { name: 'Ngắt kết nối' })).toHaveCount(0);
      expect(await member2Ext.innerText()).not.toMatch(/client\s*secret/i);
      await expectNoPlaintextSecretsInBody(member2Page, [
        clientSecret,
        ...oauthServer!.stats.issuedAccessTokens,
        ...oauthServer!.stats.issuedRefreshTokens,
      ]);

      // Member 2 cannot invoke Member 1's per_member tools in Chat
      await navigateHomeViaSidebar(member2Page);
      await expect(
        member2Page.getByRole('button', {
          name: new RegExp(`^Không gian làm việc: ${escapeRegex(pmOrgName)}$`),
        }),
      ).toBeVisible();

      const writeCallsBeforeMember2 = oaServer!.stats.writeCalls;
      const m2RequestBox = member2Page.getByRole('textbox', {
        name: 'Mô tả công việc bạn muốn thực hiện',
      });
      await m2RequestBox.fill(`Tạo mục mới trên ${pmSlug}`);
      await m2RequestBox.press('Enter');

      const m2Clarification = member2Page.locator('#moment-3[data-moment="3"]');
      await expect(m2Clarification).toBeVisible();
      await expect(m2Clarification).toContainText(
        'Chưa có công cụ từ kết nối ngoài nào khả dụng trong không gian làm việc này.',
      );
      await expect(member2Page.locator('#moment-4')).toHaveCount(0);
      await expect(member2Page.locator('#btn-approve-plan')).toHaveCount(0);
      expect(oaServer!.stats.writeCalls).toBe(writeCallsBeforeMember2);
    } finally {
      await member2Context.close();
    }
  });
});
