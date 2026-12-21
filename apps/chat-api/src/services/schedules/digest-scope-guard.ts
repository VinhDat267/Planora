import type pg from 'pg';
import { decryptCredentials } from '@wap/tool-adapters';
import { normalizeTelegramChatId, TELEGRAM_CHAT_ID_PATTERN, type DigestPluginLookup, type ScheduleRecurrence, type SlackDigestConfig, type TelegramDigestConfig } from '@wap/tool-schemas';
import { isUuid } from '../../db/repositories/uuid.js';
import {
  assertGenericDigestLocalAuthorityInTx,
  extractGenericDigestCredentialIds,
  verifyApprovedGenericDigestLive,
  verifyApprovedGenericDigestScheduleRecord,
  verifyGenericDigestDestinationLive,
  verifyGenericDigestSourceLive,
  verifyLockedGenericDigestCredentials,
  type LockedGenericDigestCredentialRow,
} from './generic-digest-authority.js';

export {
  assertGenericDigestLocalAuthorityInTx,
  verifyApprovedGenericDigestLive,
  verifyApprovedGenericDigestScheduleRecord,
  verifyGenericDigestDestinationLive,
  verifyGenericDigestSourceLive,
};
import {
  assertGmailDigestBinding,
  validateTelegramDigestGmailConfig,
  type GmailBindingGuardCode,
} from './gmail-digest-binding.js';
import { computeTelegramDigestConfigHash, isJiraDigestSourceBinding } from './telegram-digest-candidate.js';
import { computeSlackDigestConfigHash } from './slack-digest-candidate.js';
import { getDigestSourceDisabledReason, matchesSlackDigestCredentialOwner } from './multi-source-digest-candidate.js';
import { loadLiveMyCalendarDigestConnection, matchesMyCalendarDigestBinding, MYCALENDAR_DIGEST_REAPPROVAL, readMyCalendarDigestBinding } from './mycalendar-digest-source.js';
import { loadLiveMySheetsDigestConnection, matchesMySheetsDigestBinding, MYSHEETS_DIGEST_REAPPROVAL, readMySheetsDigestBinding } from './mysheets-digest-source.js';

import { allowsOrgSheetsDigestRead, ORG_SHEETS_DIGEST_REAPPROVAL, readOrgSheetsDigestScope } from './org-sheets-digest-source.js';

type Queryable = pg.Pool | Pick<pg.Pool, 'query'>;

export type DigestScopeGuardCode =
  | 'DIGEST_SCHEDULE_NOT_FOUND'
  | 'DIGEST_USER_INACTIVE'
  | 'DIGEST_WORKSPACE_MEMBER_REVOKED'
  | 'DIGEST_CROSS_TENANT_SCOPE_MISMATCH'
  | 'DIGEST_CREDENTIAL_INVALID'
  | 'DIGEST_CREDENTIAL_SERVICE_MISMATCH'
  | 'DIGEST_CREDENTIAL_INACTIVE'
  | 'DIGEST_SCOPE_NOT_CONFIGURED'
  | 'DIGEST_SCOPE_REVOKED'
  | 'DIGEST_GMAIL_LEGACY_UNBOUND'
  | 'DIGEST_JIRA_BINDING_INVALID'
  | 'DIGEST_MYCALENDAR_BINDING_INVALID'
  | 'DIGEST_MYSHEETS_BINDING_INVALID'
  | 'DIGEST_GENERIC_CONFIG_INVALID'
  | GmailBindingGuardCode;

export interface DigestScopeGuardInput {
  pool: Queryable;
  scheduleId: string;
  claimedWorkspaceId?: string | null;
  encryptionKey?: string;
  gmailOAuthClientId?: string;
  mycalendarOAuthClientId?: string;
  mysheetsOAuthClientId?: string;
  expectedTelegramDigestConfigHash?: string;
  expectedGenericDigestConfigHash?: string;
  expectedScheduleVersion?: number;
  plugins?: DigestPluginLookup;
  lockTelegramJiraAuthority?: boolean;
  lockMyCalendarAuthority?: 'share' | 'nowait';
  lockMySheetsAuthority?: 'share' | 'nowait';
  lockOrgSheetsAuthority?: 'nowait';
}

export interface DigestScopeGuardResult {
  allowed: boolean;
  code?: DigestScopeGuardCode;
  pauseReason?: string;
  trustedWorkspaceId: string | null;
  trustedWorkspaceMode: string;
}

export type PinnedTelegramContextCode =
  | DigestScopeGuardCode
  | 'DIGEST_TELEGRAM_CONTEXT_INVALID'
  | 'DIGEST_TELEGRAM_IDENTITY_MISMATCH'
  | 'DIGEST_TELEGRAM_CHAT_NOT_ALLOWED';

export interface PinnedTelegramAdapterContextResult {
  allowed: boolean;
  code?: PinnedTelegramContextCode;
  pauseReason?: string;
  credentialId?: string;
  chatId?: string;
  telegramUserId?: string;
  username?: string;
  trustedWorkspaceId?: string | null;
  trustedWorkspaceMode?: string;
}

interface ScheduleGuardRow {
  id: string;
  user_id: string;
  workspace_id: string | null;
  workspace_mode: string | null;
  kind: string | null;
  version: number;
  recurrence: ScheduleRecurrence;
  services: string[] | null;
  digest_config: Record<string, unknown> | null;
  digest_config_hash: string | null;
  digest_approved_at: string | Date | null;
  user_status: string | null;
}

interface CredentialRow {
  id: string;
  service: string;
  user_id: string | null;
  workspace_id: string | null;
  status: string;
  config: unknown;
}

/**
 * Digest kinds whose primary pinned `credentialId` is a personal row in `service_credentials`
 * (the same store every runner reads through `CredentialRepo.getPersonalCredentials`).
 * notion_digest (Notion connection store + identityVersion), myjira_digest (Jira OAuth grants) and
 * sheets_digest (Gate A owned; optional source credential) keep their runner-native identity checks.
 */
const PERSONAL_CREDENTIAL_SERVICE_BY_KIND: Record<string, string> = {
  github_digest: 'github',
  telegram_digest: 'telegram',
  calendar_digest: 'mycalendar',
  trello_digest: 'trello',
};

const SERVICE_LABEL: Record<string, string> = {
  github: 'GitHub',
  telegram: 'Telegram',
  mycalendar: 'Google Calendar',
  trello: 'Trello',
};

function deny(
  code: DigestScopeGuardCode,
  pauseReason: string,
  trustedWorkspaceId: string | null,
  trustedWorkspaceMode: string,
): DigestScopeGuardResult {
  return { allowed: false, code, pauseReason, trustedWorkspaceId, trustedWorkspaceMode };
}

/**
 * Fail-closed validation of a pinned personal credential against live `service_credentials`:
 * the id must be a UUID that exists, belong to the expected service, be owned by the schedule
 * owner as a personal row (workspace_id IS NULL, matching getPersonalCredentials), and be active.
 */
async function validatePinnedPersonalCredential(
  pool: Queryable,
  pinned: unknown,
  service: string,
  ownerId: string,
): Promise<{ ok: true; row: CredentialRow } | { ok: false; code: DigestScopeGuardCode; reason: string }> {
  const label = SERVICE_LABEL[service] ?? service;
  const id = typeof pinned === 'string' ? pinned.trim() : '';
  if (!id || !isUuid(id)) {
    return { ok: false, code: 'DIGEST_CREDENTIAL_INVALID', reason: `Kết nối ${label} được ghim trong lịch không hợp lệ. Hãy xác nhận lại lịch.` };
  }
  const row = (
    await pool.query<CredentialRow>(
      'SELECT id, service, user_id, workspace_id, status, config FROM service_credentials WHERE id = $1',
      [id],
    )
  ).rows[0];
  if (!row) {
    return { ok: false, code: 'DIGEST_CREDENTIAL_INVALID', reason: `Kết nối ${label} của chủ lịch đã thay đổi hoặc bị ngắt. Hãy kết nối lại.` };
  }
  if (row.service !== service) {
    return { ok: false, code: 'DIGEST_CREDENTIAL_SERVICE_MISMATCH', reason: `Kết nối ${label} được ghim trong lịch không đúng dịch vụ.` };
  }
  if (row.user_id !== ownerId || row.workspace_id !== null) {
    return { ok: false, code: 'DIGEST_CROSS_TENANT_SCOPE_MISMATCH', reason: `Kết nối ${label} thuộc về người dùng hoặc không gian làm việc khác.` };
  }
  if (row.status !== 'active') {
    return { ok: false, code: 'DIGEST_CREDENTIAL_INACTIVE', reason: `Kết nối ${label} của chủ lịch không còn hợp lệ hoặc cần kết nối lại.` };
  }
  return { ok: true, row };
}

async function loadScheduleRow(pool: Queryable, scheduleId: string): Promise<ScheduleGuardRow | undefined> {
  if (!isUuid(scheduleId)) return undefined;
  return (
    await pool.query<ScheduleGuardRow>(
      `SELECT s.id, s.user_id, s.workspace_id, s.workspace_mode, s.kind, s.version, s.recurrence, s.services,
              s.digest_config, s.digest_config_hash, s.digest_approved_at, u.status AS user_status
         FROM schedules s
         JOIN users u ON u.id = s.user_id
        WHERE s.id = $1`,
      [scheduleId],
    )
  ).rows[0];
}

/**
 * Re-validates a digest schedule against live PostgreSQL state before any digest read or delivery:
 * 1. Reads authoritative workspace_id / workspace_mode from `schedules` (caller input is never trusted).
 * 2. Owner must be active (users.status = 'active').
 * 3. Organization schedules require active membership (workspace_members.status = 'active').
 * 4. Rejects cross-tenant workspace references in digest_config.
 * 5. Pinned personal credentials must be valid UUIDs that exist, match service, owner and personal
 *    scope, and are active (missing / malformed / stale pins fail closed).
 * 6. Organization GitHub digests must be authorized by the workspace's own scope rows
 *    (github_team_repos.scope_id = workspace id). The legacy global 'default' scope is never accepted
 *    as organization authority; it is quarantined by PR-R1-A1 (0034). Until A1 lands no
 *    workspace-scoped rows can exist, so organization GitHub digests fail closed.
 */
export async function assertDigestScheduleLiveScopeAndAuth(
  input: DigestScopeGuardInput,
): Promise<DigestScopeGuardResult> {
  const { pool, scheduleId } = input;
  const row = await loadScheduleRow(pool, scheduleId);
  if (!row) {
    return deny('DIGEST_SCHEDULE_NOT_FOUND', 'Không tìm thấy lịch chạy bản tin.', null, 'personal');
  }

  const trustedWorkspaceId = row.workspace_id ?? null;
  const trustedWorkspaceMode = row.workspace_mode ?? 'personal';
  const cfg = (row.digest_config ?? {}) as Record<string, unknown>;

  if (
    input.expectedTelegramDigestConfigHash !== undefined &&
    (row.kind !== 'telegram_digest' || row.digest_config_hash !== input.expectedTelegramDigestConfigHash)
  ) {
    return deny(
      'DIGEST_JIRA_BINDING_INVALID',
      'Cấu hình bản tin Telegram đã thay đổi. Hãy xác nhận lại lịch.',
      trustedWorkspaceId,
      trustedWorkspaceMode,
    );
  }

  if (row.user_status !== 'active') {
    return deny('DIGEST_USER_INACTIVE', 'Tài khoản không còn hoạt động.', trustedWorkspaceId, trustedWorkspaceMode);
  }

  if (trustedWorkspaceMode === 'organization' || trustedWorkspaceId !== null) {
    const member = trustedWorkspaceId
      ? (
          await pool.query<{ status: string }>(
            'SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
            [trustedWorkspaceId, row.user_id],
          )
        ).rows[0]
      : undefined;
    if (!member || member.status !== 'active') {
      return deny(
        'DIGEST_WORKSPACE_MEMBER_REVOKED',
        'Thành viên không còn quyền trong không gian làm việc này.',
        trustedWorkspaceId,
        trustedWorkspaceMode,
      );
    }
  }

  // notion_digest.workspaceId is the external Notion OAuth workspace id, not a Planora workspace id.
  const targetWsCandidates = [
    cfg.targetWorkspaceId,
    ...(row.kind !== 'notion_digest' ? [cfg.workspaceId] : []),
    cfg.scopeId,
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  if (targetWsCandidates.some((ws) => ws !== trustedWorkspaceId)) {
    return deny(
      'DIGEST_CROSS_TENANT_SCOPE_MISMATCH',
      'Cấu hình bản tin tham chiếu không gian làm việc khác.',
      trustedWorkspaceId,
      trustedWorkspaceMode,
    );
  }

  const primaryService = row.kind ? PERSONAL_CREDENTIAL_SERVICE_BY_KIND[row.kind] : undefined;
  if (primaryService) {
    const checked = await validatePinnedPersonalCredential(pool, cfg.credentialId, primaryService, row.user_id);
    if (!checked.ok) return deny(checked.code, checked.reason, trustedWorkspaceId, trustedWorkspaceMode);
  }
  // github_digest and myjira_digest pin their Telegram destination credential (`telegramCredentialId`).
  // A Telegram destination without that pin must not fall back to whatever connection is live.
  const telegramPinRequired =
    (row.kind === 'github_digest' || row.kind === 'myjira_digest') &&
    typeof cfg.telegramChatId === 'string' &&
    cfg.telegramChatId.trim() !== '';
  if (telegramPinRequired || (cfg.telegramCredentialId !== undefined && cfg.telegramCredentialId !== null)) {
    const checked = await validatePinnedPersonalCredential(pool, cfg.telegramCredentialId, 'telegram', row.user_id);
    if (!checked.ok) return deny(checked.code, checked.reason, trustedWorkspaceId, trustedWorkspaceMode);
  }

  if (row.kind === 'myjira_digest') {
    if (trustedWorkspaceMode !== 'organization' || !trustedWorkspaceId) {
      return deny(
        'DIGEST_CROSS_TENANT_SCOPE_MISMATCH',
        'Bản tin Jira chỉ hỗ trợ trong Workspace Tổ chức.',
        trustedWorkspaceId,
        trustedWorkspaceMode,
      );
    }
    const atiMem = (
      await pool.query<{ status: string }>(
        'SELECT status FROM ati_workspace_memberships WHERE workspace_id = $1 AND user_id = $2',
        [trustedWorkspaceId, row.user_id],
      )
    ).rows[0];
    if (!atiMem || atiMem.status !== 'active') {
      return deny(
        'DIGEST_WORKSPACE_MEMBER_REVOKED',
        'Thành viên không còn quyền Jira trong không gian làm việc này.',
        trustedWorkspaceId,
        trustedWorkspaceMode,
      );
    }
    const grantId = typeof cfg.grantId === 'string' ? cfg.grantId.trim() : '';
    const atlassianAccountId = typeof cfg.atlassianAccountId === 'string' ? cfg.atlassianAccountId.trim() : '';
    const projects = Array.isArray(cfg.projects) ? cfg.projects : [];
    if (!grantId || !isUuid(grantId) || !atlassianAccountId || projects.length === 0) {
      return deny(
        'DIGEST_CREDENTIAL_INVALID',
        'Cấu hình kết nối hoặc dự án Jira trong lịch không hợp lệ.',
        trustedWorkspaceId,
        trustedWorkspaceMode,
      );
    }
    const grantRes = await pool.query<{ id: string }>(
      `SELECT g.id
       FROM jira_oauth_grants g
       JOIN jira_accounts a ON a.id = g.account_id
       WHERE g.id = $1 AND a.user_id = $2 AND a.status = 'connected'
         AND a.atlassian_account_id = $3 AND g.status = 'active'`,
      [grantId, row.user_id, atlassianAccountId],
    );
    if (!grantRes.rowCount) {
      return deny(
        'DIGEST_CREDENTIAL_INACTIVE',
        'Kết nối OAuth Jira đã thay đổi hoặc hết hạn. Hãy xác nhận lại lịch.',
        trustedWorkspaceId,
        trustedWorkspaceMode,
      );
    }
    for (const proj of projects as Array<Record<string, unknown>>) {
      const siteId = typeof proj?.siteId === 'string' ? proj.siteId : '';
      const projectKey = typeof proj?.projectKey === 'string' ? proj.projectKey : '';
      if (!siteId || !isUuid(siteId) || !projectKey) {
        return deny(
          'DIGEST_SCOPE_REVOKED',
          'Dự án Jira được cấu hình trong bản tin không hợp lệ.',
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
      const allowedProj = await pool.query<{ id: string }>(
        `SELECT p.id
         FROM ati_workspace_jira_sites s
         JOIN ati_workspace_jira_projects p ON p.site_id = s.id AND p.workspace_id = s.workspace_id
         JOIN jira_grant_sites gs ON gs.cloud_id = s.cloud_id AND gs.grant_id = $2 AND gs.product_type = 'jira'
         WHERE s.workspace_id = $1 AND s.id = $3 AND s.active = true
           AND upper(p.project_key) = upper($4) AND p.selected = true`,
        [trustedWorkspaceId, grantId, siteId, projectKey],
      );
      if (!allowedProj.rowCount) {
        return deny(
          'DIGEST_SCOPE_REVOKED',
          'Chủ lịch không còn quyền truy cập đầy đủ các dự án Jira trong bản tin.',
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
    }
  }

  if (row.kind === 'github_digest' && trustedWorkspaceMode === 'organization' && trustedWorkspaceId) {
    const pinnedRepos = (Array.isArray(cfg.repos) ? cfg.repos : typeof cfg.repo === 'string' ? [cfg.repo] : [])
      .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      .map((r) => r.trim().toLowerCase());
    // Only the workspace's own scope authorizes repositories; no legacy 'default' fallback.
    const scopeRows = (
      await pool.query<{ full_name: string }>(
        'SELECT lower(full_name) AS full_name FROM github_team_repos WHERE scope_id = $1',
        [trustedWorkspaceId],
      )
    ).rows;
    if (scopeRows.length === 0) {
      return deny(
        'DIGEST_SCOPE_NOT_CONFIGURED',
        'Không gian làm việc chưa cấu hình phạm vi repository GitHub cho bản tin.',
        trustedWorkspaceId,
        trustedWorkspaceMode,
      );
    }
    const allowed = new Set(scopeRows.map((r) => r.full_name));
    if (pinnedRepos.length === 0 || !pinnedRepos.every((repo) => allowed.has(repo))) {
      return deny(
        'DIGEST_SCOPE_REVOKED',
        'Chủ lịch không còn quyền truy cập đầy đủ các repository trong bản tin.',
        trustedWorkspaceId,
        trustedWorkspaceMode,
      );
    }
  }

  if (row.kind === 'telegram_digest' || row.kind === 'slack_digest') {
    const isSlackMulti = row.kind === 'slack_digest';
    const computeMultiHash = () =>
      isSlackMulti
        ? computeSlackDigestConfigHash(cfg as unknown as SlackDigestConfig)
        : computeTelegramDigestConfigHash(cfg as unknown as TelegramDigestConfig);

    if (isSlackMulti) {
      const sheets = readOrgSheetsDigestScope(cfg, row.services);
      if (sheets.kind === 'invalid' || (sheets.kind === 'bound' &&
        !(await allowsOrgSheetsDigestRead(pool, trustedWorkspaceId, input.encryptionKey, sheets.read, input.lockOrgSheetsAuthority)))) {
        return deny('DIGEST_SCOPE_REVOKED', ORG_SHEETS_DIGEST_REAPPROVAL, trustedWorkspaceId, trustedWorkspaceMode);
      }
      const slackCredId = typeof cfg.slackCredentialId === 'string' ? cfg.slackCredentialId : '';
      if (!slackCredId || !isUuid(slackCredId)) {
        return deny(
          'DIGEST_CREDENTIAL_INVALID',
          'Kết nối Slack được ghim trong lịch không hợp lệ.',
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
      const credRow = (
        await pool.query<CredentialRow>(
          `SELECT id, service, user_id, workspace_id, status, config
           FROM service_credentials WHERE id = $1`,
          [slackCredId],
        )
      ).rows[0];
      if (!credRow) {
        return deny(
          'DIGEST_CREDENTIAL_INACTIVE',
          'Kết nối Slack của lịch không còn tồn tại.',
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
      if (
        !matchesSlackDigestCredentialOwner(credRow, {
          userId: row.user_id,
          workspaceMode: trustedWorkspaceMode,
          trustedWorkspaceId,
        })
      ) {
        return deny(
          'DIGEST_CROSS_TENANT_SCOPE_MISMATCH',
          'Kết nối Slack thuộc không gian làm việc khác.',
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
      if (credRow.status !== 'active') {
        return deny(
          'DIGEST_CREDENTIAL_INACTIVE',
          'Kết nối Slack của lịch không còn hoạt động hoặc cần kết nối lại.',
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
    }

    const mycalendar = readMyCalendarDigestBinding(cfg, row.services);
    if (mycalendar.kind !== 'none') {
      const blocked = () => deny(
        'DIGEST_MYCALENDAR_BINDING_INVALID', MYCALENDAR_DIGEST_REAPPROVAL,
        trustedWorkspaceId, trustedWorkspaceMode,
      );
      if (mycalendar.kind !== 'bound') return blocked();
      try {
        if (computeMultiHash() !== row.digest_config_hash) return blocked();
      } catch {
        return blocked();
      }
      const live = await loadLiveMyCalendarDigestConnection(pool, row.user_id, input.encryptionKey, {
        oauthClientId: input.mycalendarOAuthClientId,
        lock: input.lockMyCalendarAuthority,
      });
      if (!matchesMyCalendarDigestBinding(live, mycalendar.binding)) return blocked();
    }

    const mysheets = readMySheetsDigestBinding(cfg, row.services);
    if (mysheets.kind !== 'none') {
      const blocked = () => deny(
        'DIGEST_MYSHEETS_BINDING_INVALID', MYSHEETS_DIGEST_REAPPROVAL,
        trustedWorkspaceId, trustedWorkspaceMode,
      );
      if (mysheets.kind !== 'bound') return blocked();
      try {
        if (computeMultiHash() !== row.digest_config_hash) return blocked();
      } catch {
        return blocked();
      }
      const live = await loadLiveMySheetsDigestConnection(pool, row.user_id, input.encryptionKey, {
        oauthClientId: input.mysheetsOAuthClientId,
        lock: input.lockMySheetsAuthority ?? input.lockMyCalendarAuthority,
      });
      if (!matchesMySheetsDigestBinding(live, mysheets.binding)) return blocked();
    }

    const gmailCheck = validateTelegramDigestGmailConfig(cfg);
    if (gmailCheck.kind === 'gmail_legacy') {
      return deny('DIGEST_GMAIL_LEGACY_UNBOUND', gmailCheck.reason, trustedWorkspaceId, trustedWorkspaceMode);
    }
    if (gmailCheck.kind === 'invalid') {
      return deny('DIGEST_GMAIL_CONFIG_INVALID', gmailCheck.reason, trustedWorkspaceId, trustedWorkspaceMode);
    }
    if (
      Array.isArray(row.services) &&
      row.services.includes('gmail') &&
      gmailCheck.kind !== 'gmail_bound'
    ) {
      return deny(
        'DIGEST_GMAIL_CONFIG_INVALID',
        'Cấu hình nguồn Gmail trong lịch không hợp lệ.',
        trustedWorkspaceId,
        trustedWorkspaceMode,
      );
    }
    if (gmailCheck.kind === 'gmail_bound') {
      let expectedHash: string | null = null;
      try {
        expectedHash = computeMultiHash();
      } catch {
        expectedHash = null;
      }
      if (!row.digest_config_hash || !expectedHash || expectedHash !== row.digest_config_hash) {
        return deny(
          'DIGEST_GMAIL_CONFIG_INVALID',
          'Chữ ký toàn vẹn cấu hình bản tin Gmail không hợp lệ.',
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
      const gmailBindingCheck = await assertGmailDigestBinding(
        pool,
        row.user_id,
        gmailCheck.binding,
        input.gmailOAuthClientId,
        { encryptionKey: input.encryptionKey },
      );
      if (!gmailBindingCheck.allowed) {
        return deny(
          gmailBindingCheck.code,
          gmailBindingCheck.reason,
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
    }
    const cfgSources = Array.isArray(cfg.sources) ? (cfg.sources as Array<Record<string, unknown>>) : [];
    const jiraSources = cfgSources.filter((s) =>
      s?.service === 'myjira' || (typeof s?.tool === 'string' && s.tool.startsWith('myjira.')),
    );
    if (row.services?.includes('myjira') || jiraSources.length) {
      if (trustedWorkspaceMode !== 'organization' || !trustedWorkspaceId) {
        return deny(
          'DIGEST_CROSS_TENANT_SCOPE_MISMATCH',
          'Nguồn Jira trong bản tin tổng hợp chỉ khả dụng trong Workspace Tổ chức.',
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
      const atiMem = (
        await pool.query<{ status: string }>(
          `SELECT m.status FROM ati_workspace_memberships m
           JOIN ati_workspaces w ON w.id = m.workspace_id AND w.status = 'active'
           JOIN workspace_members wm ON wm.workspace_id = m.workspace_id AND wm.user_id = m.user_id
           WHERE m.workspace_id = $1 AND m.user_id = $2 AND wm.status = 'active'
           ${input.lockTelegramJiraAuthority ? 'FOR SHARE OF w, wm, m NOWAIT' : ''}`,
          [trustedWorkspaceId, row.user_id],
        )
      ).rows[0];
      if (!atiMem || atiMem.status !== 'active') {
        return deny(
          'DIGEST_WORKSPACE_MEMBER_REVOKED',
          'Thành viên không còn quyền Jira trong không gian làm việc này.',
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
      const binding = jiraSources[0]?.jiraBinding;
      if (
        !isJiraDigestSourceBinding(binding) ||
        jiraSources.some(({ service, tool, jiraBinding }) =>
          service !== 'myjira' || tool !== 'myjira.search_issues' ||
          !isJiraDigestSourceBinding(jiraBinding) || jiraBinding.grantId !== binding.grantId ||
          jiraBinding.atlassianAccountId !== binding.atlassianAccountId,
        )
      ) {
        return deny(
          'DIGEST_JIRA_BINDING_INVALID',
          'Nguồn Jira trong bản tin tổng hợp thiếu kết nối OAuth đã duyệt. Hãy xác nhận lại lịch.',
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
      let expectedHash: string | null = null;
      try {
        expectedHash = computeMultiHash();
      } catch {
        // Invalid stored digest configuration.
      }
      if (!expectedHash || row.digest_config_hash !== expectedHash) {
        return deny(
          'DIGEST_JIRA_BINDING_INVALID',
          'Chữ ký toàn vẹn cấu hình nguồn Jira không hợp lệ. Hãy xác nhận lại lịch.',
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
      const grantRows = await pool.query<{ id: string; atlassian_account_id: string }>(
        `SELECT g.id, a.atlassian_account_id
         FROM jira_oauth_grants g
         JOIN jira_accounts a ON a.id = g.account_id
         WHERE a.user_id = $1 AND a.status = 'connected' AND g.status = 'active'
         ORDER BY g.created_at DESC
         LIMIT 1 ${input.lockTelegramJiraAuthority ? 'FOR SHARE OF a, g NOWAIT' : ''}`,
        [row.user_id],
      );
      const grant = grantRows.rows[0];
      if (grant?.id !== binding.grantId || grant.atlassian_account_id !== binding.atlassianAccountId) {
        return deny(
          'DIGEST_CREDENTIAL_INACTIVE',
          'Kết nối OAuth Jira đã thay đổi, hết hạn hoặc bị thu hồi. Hãy xác nhận lại lịch.',
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
      for (const src of jiraSources) {
        const sArgs = (src.args ?? {}) as Record<string, unknown>;
        const sId = typeof sArgs.siteId === 'string' ? sArgs.siteId : '';
        const pKey = typeof sArgs.projectKey === 'string' ? sArgs.projectKey : '';
        if (!sId || !isUuid(sId) || !pKey) {
          return deny(
            'DIGEST_SCOPE_REVOKED',
            'Nguồn dự án Jira trong lịch không hợp lệ hoặc thiếu phạm vi site/project.',
            trustedWorkspaceId,
            trustedWorkspaceMode,
          );
        }
        const okProj = await pool.query<{ id: string }>(
          `SELECT p.id
           FROM ati_workspace_jira_sites s
           JOIN ati_workspace_jira_projects p ON p.site_id = s.id AND p.workspace_id = s.workspace_id
           JOIN jira_grant_sites gs ON gs.cloud_id = s.cloud_id AND gs.grant_id = $2 AND gs.product_type = 'jira'
           WHERE s.workspace_id = $1 AND s.id = $3 AND s.active = true
             AND upper(p.project_key) = upper($4) AND p.selected = true
           ${input.lockTelegramJiraAuthority ? 'FOR SHARE OF s, gs, p NOWAIT' : ''}`,
          [trustedWorkspaceId, binding.grantId, sId, pKey],
        );
        if (!okProj.rowCount) {
          return deny(
            'DIGEST_SCOPE_REVOKED',
            'Chủ lịch không còn quyền truy cập đầy đủ dự án Jira trong bản tin.',
            trustedWorkspaceId,
            trustedWorkspaceMode,
          );
        }
      }
    }

    for (const src of cfgSources) {
      const disabledReason = getDigestSourceDisabledReason(src as any, {
        workspaceMode: trustedWorkspaceMode,
        workspaceId: trustedWorkspaceId,
        destination: isSlackMulti ? 'slack' : 'telegram',
      });
      if (disabledReason) {
        return deny(
          'DIGEST_CROSS_TENANT_SCOPE_MISMATCH',
          disabledReason,
          trustedWorkspaceId,
          trustedWorkspaceMode,
        );
      }
    }
  }

  if (row.kind === 'digest') {
    if (input.plugins === undefined) {
      return deny(
        'DIGEST_GENERIC_CONFIG_INVALID',
        'Thiếu danh sách plugin để xác minh lịch tổng hợp tự động.',
        trustedWorkspaceId,
        trustedWorkspaceMode,
      );
    }
    const recordCheck = verifyApprovedGenericDigestScheduleRecord({
      schedule: row,
      plugins: input.plugins,
      expectedScheduleVersion: input.expectedScheduleVersion,
      expectedConfigHash: input.expectedGenericDigestConfigHash,
    });
    if (!recordCheck.ok) {
      return deny(
        recordCheck.code === 'WORKSPACE_SCOPE_MISMATCH'
          ? 'DIGEST_CROSS_TENANT_SCOPE_MISMATCH'
          : 'DIGEST_GENERIC_CONFIG_INVALID',
        recordCheck.reason,
        trustedWorkspaceId,
        trustedWorkspaceMode,
      );
    }
    const credIds = extractGenericDigestCredentialIds(recordCheck.config);
    const credById = new Map<string, LockedGenericDigestCredentialRow>();
    if (credIds.length > 0) {
      const credRes = await pool.query<LockedGenericDigestCredentialRow>(
        `SELECT id, service, user_id, workspace_id, status
           FROM service_credentials
          WHERE id = ANY($1::uuid[])
          ORDER BY id ASC`,
        [credIds],
      );
      for (const credRow of credRes.rows) {
        credById.set(credRow.id.toLowerCase(), credRow);
      }
    }
    const credCheck = verifyLockedGenericDigestCredentials({
      config: recordCheck.config,
      ownerUserId: row.user_id,
      workspaceMode: recordCheck.workspaceMode,
      workspaceId: recordCheck.workspaceId,
      credById,
    });
    if (!credCheck.ok) {
      const mappedCode: DigestScopeGuardCode =
        credCheck.code === 'CREDENTIAL_SERVICE_MISMATCH'
          ? 'DIGEST_CREDENTIAL_SERVICE_MISMATCH'
          : credCheck.code === 'CREDENTIAL_SCOPE_MISMATCH'
            ? 'DIGEST_CROSS_TENANT_SCOPE_MISMATCH'
            : credCheck.code === 'CREDENTIAL_INACTIVE'
              ? 'DIGEST_CREDENTIAL_INACTIVE'
              : 'DIGEST_CREDENTIAL_INVALID';
      return deny(mappedCode, credCheck.reason, trustedWorkspaceId, trustedWorkspaceMode);
    }
    return { allowed: true, trustedWorkspaceId, trustedWorkspaceMode };
  }

  return { allowed: true, trustedWorkspaceId, trustedWorkspaceMode };
}

/**
 * Builds the Telegram execution context for a telegram_digest from the verified schedule row and
 * the live personal Telegram connection. Uses the same semantics as TelegramDigestRunner step 1
 * (active credential id === pinned id, decrypted telegramUserId === pinned id, chat in selectedChats),
 * re-evaluated immediately before send. Any mismatch fails closed.
 */
export async function buildPinnedTelegramAdapterContext(input: {
  pool: Queryable;
  scheduleId: string;
  encryptionKey: string;
  gmailOAuthClientId?: string;
  mycalendarOAuthClientId?: string;
  mysheetsOAuthClientId?: string;
  lockTelegramJiraAuthority?: boolean;
  lockMyCalendarAuthority?: 'share' | 'nowait';
  lockMySheetsAuthority?: 'share' | 'nowait';
}): Promise<PinnedTelegramAdapterContextResult> {
  const guard = await assertDigestScheduleLiveScopeAndAuth({
    pool: input.pool,
    scheduleId: input.scheduleId,
    encryptionKey: input.encryptionKey,
    gmailOAuthClientId: input.gmailOAuthClientId,
    mycalendarOAuthClientId: input.mycalendarOAuthClientId,
    mysheetsOAuthClientId: input.mysheetsOAuthClientId,
    lockTelegramJiraAuthority: input.lockTelegramJiraAuthority,
    lockMyCalendarAuthority: input.lockMyCalendarAuthority,
    lockMySheetsAuthority: input.lockMySheetsAuthority,
  });
  const base = { trustedWorkspaceId: guard.trustedWorkspaceId, trustedWorkspaceMode: guard.trustedWorkspaceMode };
  if (!guard.allowed) return { allowed: false, code: guard.code, pauseReason: guard.pauseReason, ...base };

  const row = await loadScheduleRow(input.pool, input.scheduleId);
  const cfg = (row?.digest_config ?? {}) as Record<string, unknown>;
  const pinnedChat = typeof cfg.chatId === 'string' ? cfg.chatId.trim() : '';
  const pinnedUser =
    typeof cfg.telegramUserId === 'string' && cfg.telegramUserId.trim() ? normalizeTelegramChatId(cfg.telegramUserId.trim()) : '';
  if (!row || row.kind !== 'telegram_digest' || !input.encryptionKey || !pinnedUser || !TELEGRAM_CHAT_ID_PATTERN.test(pinnedChat)) {
    return { allowed: false, code: 'DIGEST_TELEGRAM_CONTEXT_INVALID', ...base };
  }

  const cred = await validatePinnedPersonalCredential(input.pool, cfg.credentialId, 'telegram', row.user_id);
  if (!cred.ok) return { allowed: false, code: cred.code, ...base };

  let liveUser: string | undefined;
  const liveChats = new Set<string>();
  try {
    const decrypted = decryptCredentials(cred.row.config as any, input.encryptionKey) as Record<string, any>;
    liveUser =
      typeof decrypted.telegramUserId === 'string' && decrypted.telegramUserId.trim()
        ? normalizeTelegramChatId(decrypted.telegramUserId.trim())
        : undefined;
    for (const chat of Array.isArray(decrypted.selectedChats) ? decrypted.selectedChats : []) {
      if (chat && typeof chat.chatId === 'string' && TELEGRAM_CHAT_ID_PATTERN.test(chat.chatId.trim())) {
        liveChats.add(normalizeTelegramChatId(chat.chatId));
      }
    }
  } catch {
    return { allowed: false, code: 'DIGEST_TELEGRAM_CONTEXT_INVALID', ...base };
  }

  if (!liveUser || liveUser !== pinnedUser) {
    return { allowed: false, code: 'DIGEST_TELEGRAM_IDENTITY_MISMATCH', ...base };
  }
  const chatId = normalizeTelegramChatId(pinnedChat);
  if (!liveChats.has(chatId)) {
    return { allowed: false, code: 'DIGEST_TELEGRAM_CHAT_NOT_ALLOWED', ...base };
  }

  return {
    allowed: true,
    credentialId: cred.row.id,
    chatId,
    telegramUserId: liveUser,
    username: typeof cfg.username === 'string' && cfg.username.trim() ? cfg.username.trim() : undefined,
    ...base,
  };
}
