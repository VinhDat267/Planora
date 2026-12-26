import { Router, type Request, type Response } from 'express';
import type { CredentialRepo } from '../db/repositories/credential-repo.js';
import { hasGoogleCredentialOrigin } from '../services/gmail/credential-origin.js';
import { encryptCredentials, decryptCredentials } from '@wap/tool-adapters';
import {
  ALL_TOOLS,
  GMAIL_SERVICE,
  GMAIL_TOOLS,
  JIRA_LEGACY_SHARED_DISABLED,
  MYCALENDAR_SERVICE,
  MYCALENDAR_TOOLS,
  MYJIRA_SERVICE,
  MYJIRA_TOOLS,
  MYSHEETS_SERVICE,
  MYSHEETS_TOOLS,
  NOTION_OAUTH_TOOLS,
  SLACK_EXTENDED_TOOLS,
  TELEGRAM_OAUTH_TOOLS,
  type PersonalCalendarItem,
  type PersonalSpreadsheetItem,
  type PluginRuntimeContext,
  type ServiceDefinition,
  type ServicePlugin,
} from '@wap/tool-schemas';
import type { PluginRegistry } from '../services/plugins/registry.js';
import { createHash } from 'node:crypto';
import {
  getRegisteredServices,
  getRegisteredService,
  hasValidCredentials,
  isServiceAccountService,
  MYSHEETS_DRIVE_WRITE_TOOLS,
  normalizeAllowedScope,
  pluginToServiceDefinition,
} from '../services/registered-services.js';
import type { ServiceTransport } from '../services/transports/types.js';
import { isAdmin } from '../auth/jwt.js';
import type { NotionConnectionRepo } from '../db/repositories/notion-connection-repo.js';
import { createNotionConnectionLookup } from '../services/notion/connection-reference.js';
import { filterGitHubMemberRepos } from '../services/github/repository-identity.js';
import { createTrelloTransport } from '../services/transports/trello.js';

export interface ServicesRoutesOptions {
  slackOAuthAvailable?: boolean;
  credentialRepo?: CredentialRepo;
  encryptionKey?: string;
  fetchFn?: typeof fetch;
  onCredentialsChanged?: (service: string, workspaceId?: string | null, userId?: string) => void;
  adminUserIds?: string[];
  /** Gmail is enabled and usable (flag on, OAuth and PostgreSQL configured). */
  gmailAvailable?: boolean;
  /** MyCalendar is enabled and usable (flag on, OAuth and PostgreSQL configured). */
  mycalendarAvailable?: boolean;
  /** MySheets is enabled and usable (flag on, OAuth and PostgreSQL configured). */
  mysheetsAvailable?: boolean;
  /** Server-owned kill-switch for the 4 MySheets Drive/Docs write tools (defaults to env). */
  enableMySheetsDriveWriteTools?: boolean;
  /** Live clients only; legacy grants require consent before appearing usable. */
  googleClientIds?: Partial<Record<'gmail' | 'mycalendar' | 'mysheets', string>>;
  /** MyJira OAuth is enabled and usable (flag on, OAuth and PostgreSQL configured). */
  myjiraAvailable?: boolean;
  jiraOAuthRepo?: {
    getConnectionStatus?: (userId: string) => Promise<{
      connected?: boolean;
      connectionState?: string;
      jiraAccountId?: string | null;
      atlassianAccountId?: string | null;
      displayName?: string;
      sites?: Array<{ cloudId: string; name: string; url: string }>;
    }>;
    getIdentityConnection?: (userId: string) => Promise<{
      status?: string;
      jiraAccountId?: string;
      updatedAt?: Date | string;
    } | null>;
  };
  jiraWorkspaceRepo?: {
    getCapabilities: (workspaceId: string, userId: string) => Promise<{
      sites?: Array<{ siteId: string; siteName?: string }>;
    } | null>;
  };
  trelloApiBaseUrl?: string;
  trelloTeamRepo?: {
    get: (scopeId?: string) => Promise<{ boards?: Array<{ boardId: string; boardName?: string }> } | null>;
  };
  githubTeamRepo?: {
    get: (scopeId?: string) => Promise<{ repos?: Array<{ repoId: string; fullName: string }> } | null>;
  };
  githubOAuthClient?: {
    repos?: (accessToken: string, signal?: AbortSignal) => Promise<Array<any>>;
    repositories?: (accessToken: string, signal?: AbortSignal) => Promise<Array<any>>;
  };
  githubTokens?: {
    forConnection: (
      userId: string,
      credentialId: string,
      stored: { accessToken: string; refreshToken?: string }
    ) => { getAccessToken: (options?: { signal?: AbortSignal; forceRefresh?: boolean }) => Promise<string> };
  };
  notionConnectionRepo?: Pick<NotionConnectionRepo, 'getActive'>;
  notionConnection?: (userId: string) => Promise<any>;
  pluginRegistry?: PluginRegistry;
}

const PERSONAL_ONLY = 'Gmail do mỗi người tự kết nối ở mục "Của riêng bạn"; không có khoá chung để quản trị viên cấu hình.';
const MYCALENDAR_PERSONAL_ONLY = 'Google Calendar cá nhân do mỗi người tự kết nối ở mục "Của riêng bạn"; không có khoá chung để quản trị viên cấu hình.';
const MYSHEETS_PERSONAL_ONLY = 'Google Sheets cá nhân do mỗi người tự kết nối ở mục "Của riêng bạn"; không có khoá chung để quản trị viên cấu hình.';
const MYJIRA_PERSONAL_ONLY = 'Jira dùng đăng nhập OAuth cá nhân và Planora Workspace.';

async function verifyService(
  service: string,
  config: Record<string, unknown>,
  fetchFn: typeof fetch,
  trelloApiBaseUrl?: string
): Promise<{ healthy: boolean; message: string; latencyMs: number }> {
  const registration = getRegisteredService(service);
  if (!registration) throw new Error(`Unsupported service '${service}'`);
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const transport = service === 'trello' && trelloApiBaseUrl
      ? createTrelloTransport(trelloApiBaseUrl)
      : registration.transport;
    const healthy = await transport.checkConnection(config, fetchFn, controller.signal);
    return {
      healthy,
      message: healthy ? `Successfully connected to ${service}` : `Provider rejected ${service} credentials`,
      latencyMs: Math.round(performance.now() - started),
    };
  } finally {
    clearTimeout(timer);
  }
}

type CredentialScopeResolution =
  | { ok: true; kind: 'personal'; userId: string }
  | { ok: true; kind: 'organization'; workspaceId: string }
  | { ok: true; kind: 'legacy'; workspaceId: null }
  | { ok: false; status: 401 | 400; error: string };

function resolveCredentialScope(
  mode: 'personal' | 'organization' | 'legacy',
  userId: unknown,
  workspaceId: unknown,
): CredentialScopeResolution {
  if (mode === 'personal') {
    if (typeof userId !== 'string' || userId.trim().length === 0) {
      return { ok: false, status: 401, error: 'Phiên đăng nhập không hợp lệ.' };
    }
    return { ok: true, kind: 'personal', userId };
  }
  if (mode === 'organization') {
    if (typeof workspaceId !== 'string' || workspaceId.trim().length === 0) {
      return { ok: false, status: 400, error: 'Thiếu thông tin không gian làm việc.' };
    }
    return { ok: true, kind: 'organization', workspaceId };
  }
  return { ok: true, kind: 'legacy', workspaceId: null };
}

async function readScopedCredentials(
  credentialRepo: CredentialRepo | undefined,
  service: string,
  mode: 'personal' | 'organization' | 'legacy',
  userId: unknown,
  workspaceId: unknown,
) {
  if (!credentialRepo) return null;
  const scope = resolveCredentialScope(mode, userId, workspaceId);
  if (!scope.ok) return null;
  if (scope.kind === 'personal') {
    return credentialRepo.getPersonalCredentials(service, scope.userId);
  }
  return credentialRepo.getCredentials(service, scope.workspaceId);
}

export function createServicesRoutes(options: ServicesRoutesOptions = {}): Router {
  const router = Router();
  const { credentialRepo, encryptionKey } = options;
  const fetchFn = options.fetchFn || fetch;
  const generations = new Map<string, number>();
  const versionOf = (config: string) => createHash('sha256').update(config).digest('hex');
  const checks = new Map<
    string,
    { credentialVersion: string | null; connectionStatus: 'healthy' | 'unhealthy' | 'unconfigured'; lastCheckedAt: string }
  >();
  const checkKey = (service: string, mode: string, workspaceId: string | null, userId?: string) =>
    mode === 'personal'
      ? `personal:${userId ?? 'anon'}:${service}`
      : mode === 'organization'
        ? `org:${workspaceId ?? 'none'}:${service}`
        : `legacy:${service}`;

  const resolveServiceOrPlugin = (service: string): {
    definition: ServiceDefinition;
    transport?: ServiceTransport;
    plugin?: ServicePlugin;
  } | undefined => {
    const legacy = getRegisteredService(service);
    if (legacy) return legacy;
    const plugin = options.pluginRegistry?.get(service);
    if (!plugin) return undefined;
    const kind = plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
    if (kind === 'legacy_bridge' || kind === 'external') return undefined;
    return { definition: pluginToServiceDefinition(plugin), plugin };
  };

  const getContext = (req: Request) => {
    const mode = req.workspace?.mode ?? 'legacy';
    const workspaceId = req.workspace?.workspaceId ?? null;
    const canConfig =
      mode === 'personal'
        ? true
        : mode === 'organization'
          ? req.workspace?.role === 'admin'
          : isAdmin((req as any).user, options.adminUserIds);
    return { mode, workspaceId, isAdminUser: canConfig };
  };

  const googleConnection = async (service: 'gmail' | 'mycalendar' | 'mysheets', userId: string) => {
    const record = await credentialRepo!.getPersonalConnectionStatus(service, userId);
    const clientId = options.googleClientIds?.[service];
    if (record?.status === 'active' && clientId && !hasGoogleCredentialOrigin(record.config, encryptionKey!, clientId)) {
      if (await credentialRepo!.markReconnectRequired(service, userId, record.id)) options.onCredentialsChanged?.(service, null, userId);
      return { ...record, status: 'reconnect_required' as const };
    }
    return record;
  };

  /** The caller's own Gmail row; another person's connection is never read. */
  const personalGmail = async (userId: string) => {
    const { id, name, description, scopes, scopeKey, scopeLabel, credentialFields } = GMAIL_SERVICE;
    const record = await googleConnection('gmail', userId);
    let details: { email?: string; connectedAt?: string } = {};
    let personalStatus: 'connected' | 'reconnect_required' | 'not_connected' = record
      ? record.status === 'active'
        ? 'connected'
        : 'reconnect_required'
      : 'not_connected';
    if (record) {
      try {
        const config = decryptCredentials(record.config, encryptionKey!);
        details = { email: String(config.email), connectedAt: String(config.connectedAt) };
      } catch {
        personalStatus = 'reconnect_required';
      }
    }
    const connected = personalStatus === 'connected';
    return {
      id,
      name,
      description,
      scopes,
      scopeKey,
      scopeLabel,
      credentialFields,
      connection: 'personal' as const,
      tools: GMAIL_TOOLS.map((tool) => tool.name),
      configured: connected,
      connected,
      connectionStatus: connected ? 'healthy' : 'unconfigured',
      lastCheckedAt: null,
      allowedScope: [],
      personalStatus,
      ...details,
    };
  };

  /** The caller's own MyCalendar row; another person's connection is never read. */
  const personalMyCalendar = async (userId: string) => {
    const { id, name, description, scopes, scopeKey, scopeLabel, credentialFields } = MYCALENDAR_SERVICE;
    const record = await googleConnection('mycalendar', userId);
    let details: {
      email?: string;
      connectedAt?: string;
      selectedCalendars?: PersonalCalendarItem[];
      allowedScope?: string[];
      statusReason?: string;
    } = {};
    let personalStatus: 'connected' | 'scope_required' | 'reconnect_required' | 'not_connected' = 'not_connected';

    if (!record) {
      personalStatus = 'not_connected';
      details.statusReason = 'Chưa kết nối tài khoản Google Calendar cá nhân.';
    } else if (record.status === 'reconnect_required') {
      personalStatus = 'reconnect_required';
      details.statusReason = 'Phiên Google Calendar đã hết hạn hoặc bị thu hồi — cần kết nối lại.';
      try {
        const config = decryptCredentials(record.config, encryptionKey!);
        details.email = config.email ? String(config.email) : undefined;
        details.connectedAt = config.connectedAt ? String(config.connectedAt) : undefined;
      } catch {
        // cannot decrypt
      }
    } else {
      try {
        const config = decryptCredentials(record.config, encryptionKey!);
        const email = config.email ? String(config.email) : undefined;
        const connectedAt = config.connectedAt ? String(config.connectedAt) : undefined;
        const selectedCalendars: PersonalCalendarItem[] = Array.isArray(config.selectedCalendars)
          ? config.selectedCalendars
          : [];
        const allowedScope: string[] = Array.isArray(config.allowedScope?.calendars)
          ? config.allowedScope.calendars
          : selectedCalendars.map((c: any) => c.id);

        if (selectedCalendars.length === 0 && allowedScope.length === 0) {
          personalStatus = 'scope_required';
          details = {
            email,
            connectedAt,
            selectedCalendars: [],
            allowedScope: [],
            statusReason: 'Đã xác thực Google nhưng chưa chọn lịch được phép dùng.',
          };
        } else {
          personalStatus = 'connected';
          details = {
            email,
            connectedAt,
            selectedCalendars,
            allowedScope,
          };
        }
      } catch {
        personalStatus = 'reconnect_required';
        details.statusReason = 'Phiên Google Calendar đã hết hạn hoặc bị thu hồi — cần kết nối lại.';
      }
    }

    const connected = personalStatus === 'connected';
    return {
      id,
      name,
      description,
      scopes,
      scopeKey,
      scopeLabel,
      credentialFields,
      connection: 'personal' as const,
      tools: MYCALENDAR_TOOLS.map((tool) => tool.name),
      configured: connected,
      connected,
      connectionStatus: connected ? 'healthy' : 'unconfigured',
      lastCheckedAt: null,
      allowedScope: details.allowedScope ?? [],
      personalStatus,
      email: details.email,
      connectedAt: details.connectedAt,
      selectedCalendars: details.selectedCalendars,
      statusReason: details.statusReason,
    };
  };

  /** The caller's own MySheets row; another person's connection is never read. */
  const personalMySheets = async (userId: string) => {
    const { id, name, description, scopes, scopeKey, scopeLabel, credentialFields } = MYSHEETS_SERVICE;
    const record = await googleConnection('mysheets', userId);
    let details: {
      email?: string;
      connectedAt?: string;
      selectedSpreadsheets?: PersonalSpreadsheetItem[];
      allowedScope?: string[];
      statusReason?: string;
    } = {};
    let personalStatus: 'connected' | 'scope_required' | 'reconnect_required' | 'not_connected' = 'not_connected';

    if (!record) {
      personalStatus = 'not_connected';
      details.statusReason = 'Chưa kết nối tài khoản Google Sheets cá nhân.';
    } else if (record.status === 'reconnect_required') {
      personalStatus = 'reconnect_required';
      details.statusReason = 'Phiên Google Sheets đã hết hạn hoặc bị thu hồi — cần kết nối lại.';
      try {
        const config = decryptCredentials(record.config, encryptionKey!);
        details.email = config.email ? String(config.email) : undefined;
        details.connectedAt = config.connectedAt ? String(config.connectedAt) : undefined;
      } catch {
        // cannot decrypt
      }
    } else {
      try {
        const config = decryptCredentials(record.config, encryptionKey!);
        const email = config.email ? String(config.email) : undefined;
        const connectedAt = config.connectedAt ? String(config.connectedAt) : undefined;
        const selectedSpreadsheets: PersonalSpreadsheetItem[] = Array.isArray(config.selectedSpreadsheets)
          ? config.selectedSpreadsheets
          : [];
        const allowedScope: string[] = Array.isArray(config.allowedScope?.spreadsheets)
          ? config.allowedScope.spreadsheets
          : selectedSpreadsheets.map((s: any) => s.id);

        if (selectedSpreadsheets.length === 0 && allowedScope.length === 0) {
          personalStatus = 'scope_required';
          details = {
            email,
            connectedAt,
            selectedSpreadsheets: [],
            allowedScope: [],
            statusReason: 'Đã xác thực Google nhưng chưa chọn bảng tính được phép dùng.',
          };
        } else {
          personalStatus = 'connected';
          details = {
            email,
            connectedAt,
            selectedSpreadsheets,
            allowedScope,
          };
        }
      } catch {
        personalStatus = 'reconnect_required';
        details.statusReason = 'Phiên Google Sheets đã hết hạn hoặc bị thu hồi — cần kết nối lại.';
      }
    }

    const connected = personalStatus === 'connected';
    const driveWriteEnabled =
      typeof options.enableMySheetsDriveWriteTools === 'boolean'
        ? options.enableMySheetsDriveWriteTools
        : process.env.ENABLE_MYSHEETS_DRIVE_WRITE_TOOLS === 'true' ||
          process.env.ENABLE_MYSHEETS_DRIVE_WRITE_TOOLS === 'on';
    const visibleMySheetsTools = MYSHEETS_TOOLS.filter(
      (tool) => driveWriteEnabled || !MYSHEETS_DRIVE_WRITE_TOOLS.has(tool.name),
    );
    return {
      id,
      name,
      description,
      scopes,
      scopeKey,
      scopeLabel,
      credentialFields,
      connection: 'personal' as const,
      tools: visibleMySheetsTools.map((tool) => tool.name),
      configured: connected,
      connected,
      connectionStatus: connected ? 'healthy' : 'unconfigured',
      lastCheckedAt: null,
      allowedScope: details.allowedScope ?? [],
      personalStatus,
      email: details.email,
      connectedAt: details.connectedAt,
      selectedSpreadsheets: details.selectedSpreadsheets,
      statusReason: details.statusReason,
    };
  };

  // Shared-key administration never applies to personal connections
  router.use('/gmail', (_req, res, next) => {
    if (options.gmailAvailable) {
      res.status(400).json({ error: PERSONAL_ONLY, code: 'PERSONAL_CONNECTION' });
      return;
    }
    next();
  });

  router.use('/mycalendar', (_req, res, next) => {
    if (options.mycalendarAvailable) {
      res.status(400).json({ error: MYCALENDAR_PERSONAL_ONLY, code: 'PERSONAL_CONNECTION' });
      return;
    }
    next();
  });

  router.use('/mysheets', (_req, res, next) => {
    if (options.mysheetsAvailable) {
      res.status(400).json({ error: MYSHEETS_PERSONAL_ONLY, code: 'PERSONAL_CONNECTION' });
      return;
    }
    next();
  });

  router.use('/myjira', (_req, res, next) => {
    if (options.myjiraAvailable) {
      res.status(400).json({ error: MYJIRA_PERSONAL_ONLY, code: 'PERSONAL_CONNECTION' });
      return;
    }
    next();
  });

  router.use('/jira', (_req, res) => {
    res.status(410).json({ error: MYJIRA_PERSONAL_ONLY, code: JIRA_LEGACY_SHARED_DISABLED });
  });

  // Shared token administration is gone for Trello and GitHub (HTTP 410 Gone).
  router.all('/trello/credentials', (_req, res) => {
    res.status(410).json({ error: 'Trello dùng đăng nhập OAuth.' });
  });
  router.all('/trello/scope', (_req, res) => {
    res.status(410).json({ error: 'Trello dùng đăng nhập OAuth.' });
  });
  router.all('/github/credentials', (_req, res) => {
    res.status(410).json({ error: 'GitHub dùng đăng nhập OAuth.' });
  });
  router.all('/github/scope', (_req, res) => {
    res.status(410).json({ error: 'GitHub dùng đăng nhập OAuth.' });
  });

  // Shared token administration is gone for Telegram (HTTP 410 Gone).
  router.all(/^\/telegram(?:\/(?:credentials|scope|connect|test))?$/, (req, res, next) => {
    if (req.method === 'GET' && req.path === '/telegram') {
      next();
      return;
    }
    res.status(410).json({ error: 'Telegram dùng kết nối 1 chạm.' });
  });

  // GET /api/services
  router.get('/', async (req: Request, res: Response): Promise<void> => {
    try {
      const { mode, workspaceId, isAdminUser } = getContext(req);
      const userId = (req as any).user?.id;

      let registered = getRegisteredServices().filter((s) => s.id !== 'jira');
      if (mode === 'personal') {
        // In personal mode, enterprise service account services are hidden
        registered = registered.filter((s) => !isServiceAccountService(s));
      }

      const services: Array<Record<string, unknown>> = await Promise.all(
        registered.map(async (definition) => {
          const { id, name, description, scopes, scopeKey, scopeLabel, credentialFields } = definition;
          const isPersonalOAuth = id === 'trello' || id === 'github' || id === 'telegram';

          let record: any = null;
          if (!isPersonalOAuth) {
            record = await readScopedCredentials(credentialRepo, id, mode, userId, workspaceId);
          }

          let config: Record<string, any> | null = null;
          if (record && encryptionKey) {
            try {
              config = decryptCredentials(record.config, encryptionKey);
            } catch {
              // One unreadable row (e.g. written under another ENCRYPTION_KEY) must not
              // fail the whole list; the service is reported as not configured.
              console.warn(`[services] Cannot decrypt stored credentials for '${id}'; listing it as unconfigured.`);
            }
          }
          const scope = config?.allowedScope as Record<string, unknown> | undefined;
          const entries = scope?.[scopeKey];
          const configured =
            !isPersonalOAuth &&
            Boolean(config && hasValidCredentials(credentialFields, config) && normalizeAllowedScope(definition, scope));
          const savedCheck = checks.get(checkKey(id, mode, workspaceId, userId));
          const check =
            savedCheck?.credentialVersion === (record ? versionOf(record.config) : null) ? savedCheck : undefined;
          const isPersonalNotionOAuth =
            id === 'notion' && mode !== 'organization' && !configured && Boolean(options.notionConnectionRepo || options.notionConnection);
          const effectiveIsPersonalOAuth = isPersonalOAuth || isPersonalNotionOAuth;

          let personalStatus:
            | 'connected'
            | 'scope_required'
            | 'needs_scope'
            | 'reconnect_required'
            | 'not_connected'
            | 'needs_membership'
            | 'temporarily_unavailable'
            | undefined = effectiveIsPersonalOAuth ? 'not_connected' : undefined;
          let personalAllowedScope: string[] | undefined;
          let username: string | undefined;
          let connectedAt: string | undefined;

          if (isPersonalNotionOAuth) {
            if (userId) {
              try {
                const lookup =
                  options.notionConnection ??
                  (options.notionConnectionRepo
                    ? createNotionConnectionLookup({
                        repo: {
                          getActive: async (uid: string) => {
                            const raw: any = await options.notionConnectionRepo!.getActive(uid);
                            if (!raw) return null;
                            return {
                              ...raw,
                              config: raw.config ?? raw.encryptedToken ?? '',
                              allowed_databases:
                                raw.allowed_databases ??
                                raw.allowedDatabases ??
                                (Array.isArray(raw.selectedDatabases)
                                  ? raw.selectedDatabases.map((d: any) => (typeof d === 'string' ? d : d?.id)).filter(Boolean)
                                  : []),
                              selected_databases: raw.selected_databases ?? raw.selectedDatabases ?? [],
                              workspace_name: raw.workspace_name ?? raw.workspaceName,
                              workspace_id: raw.workspace_id ?? raw.workspaceId,
                              bot_id: raw.bot_id ?? raw.botId,
                            };
                          },
                        },
                      })
                    : undefined);
                const notionState = lookup ? await lookup(userId) : null;
                if (notionState?.status === 'connected') {
                  personalStatus = 'connected';
                  const dbIds =
                    notionState.connection?.databaseIds ??
                    notionState.databaseIds ??
                    notionState.allowedScope ??
                    [];
                  personalAllowedScope = Array.isArray(dbIds) ? dbIds.map(String) : [];
                  if (typeof (notionState.connection?.workspaceName ?? notionState.workspaceName) === 'string') {
                    username = notionState.connection?.workspaceName ?? notionState.workspaceName;
                  }
                } else if (notionState?.status === 'needs_scope' || notionState?.status === 'scope_required') {
                  personalStatus = 'scope_required';
                  personalAllowedScope = [];
                  if (typeof (notionState.connection?.workspaceName ?? notionState.workspaceName) === 'string') {
                    username = notionState.connection?.workspaceName ?? notionState.workspaceName;
                  }
                } else if (notionState?.status === 'reconnect_required') {
                  personalStatus = 'reconnect_required';
                  personalAllowedScope = [];
                } else {
                  personalStatus = 'not_connected';
                  personalAllowedScope = [];
                }
              } catch {
                personalStatus = 'not_connected';
                personalAllowedScope = [];
              }
            }
          } else if (isPersonalOAuth && credentialRepo && typeof credentialRepo.getPersonalConnectionStatus === 'function') {
            let personalRecord: any = null;
            if (userId) {
              try {
                personalRecord = await credentialRepo.getPersonalConnectionStatus(id, userId);
              } catch {
                personalRecord = null;
              }
            }
            if (personalRecord) {
              const dateVal = personalRecord.updated_at ?? personalRecord.created_at;
              connectedAt =
                dateVal instanceof Date ? dateVal.toISOString() : dateVal ? new Date(dateVal).toISOString() : undefined;
              if (personalRecord.status === 'reconnect_required') {
                personalStatus = 'reconnect_required';
              } else if (personalRecord.status === 'active') {
                personalStatus = 'connected';
              }
              let dec: Record<string, any> | null = null;
              if (encryptionKey) {
                try {
                  const decrypted = decryptCredentials(personalRecord.config, encryptionKey);
                  dec = decrypted;
                  if (typeof decrypted.username === 'string') username = decrypted.username;
                  else if (typeof decrypted.login === 'string') username = decrypted.login;
                } catch {
                  if (personalRecord.status === 'active') {
                    personalStatus = 'reconnect_required';
                  }
                }
              }
              if (personalStatus === 'connected') {
                if (id === 'trello' && options.trelloTeamRepo) {
                  const trelloScopeId =
                    mode === 'organization' && workspaceId
                      ? workspaceId
                      : mode === 'personal' && userId
                        ? 'personal:' + userId
                        : undefined;
                  let teamScope: { boards?: Array<{ boardId: string; boardName?: string }> } | null = null;
                  try {
                    if (trelloScopeId) {
                      teamScope = await options.trelloTeamRepo.get(trelloScopeId);
                    } else {
                      teamScope = userId ? await options.trelloTeamRepo.get('personal:' + userId) : null;
                      if (!teamScope?.boards?.length) {
                        teamScope = await options.trelloTeamRepo.get();
                      }
                    }
                  } catch {
                    teamScope = null;
                  }
                  if (!teamScope?.boards?.length) {
                    personalStatus = 'scope_required';
                  } else {
                    personalAllowedScope = teamScope.boards.map((b) => b.boardId);
                  }
                } else if (id === 'github' && options.githubTeamRepo) {
                  const githubScopeId =
                    mode === 'organization'
                      ? workspaceId ?? undefined
                      : userId
                        ? 'personal:' + userId
                        : undefined;
                  let teamScope: { repos?: Array<{ repoId: string; fullName: string }> } | null = null;
                  try {
                    teamScope = githubScopeId ? await options.githubTeamRepo.get(githubScopeId) : null;
                  } catch {
                    teamScope = null;
                  }
                  if (!teamScope?.repos?.length) {
                    personalStatus = 'scope_required';
                  } else {
                    const fetchRepos = options.githubOAuthClient?.repos ?? options.githubOAuthClient?.repositories;
                    if (
                      options.githubOAuthClient &&
                      options.githubTokens &&
                      typeof fetchRepos === 'function' &&
                      userId &&
                      personalRecord &&
                      dec?.accessToken
                    ) {
                      personalStatus = 'temporarily_unavailable';
                      personalAllowedScope = [];
                      try {
                        const tokenProvider = options.githubTokens.forConnection(userId, personalRecord.id, {
                          accessToken: dec.accessToken,
                          refreshToken: dec.refreshToken,
                        });
                        const accessToken = await tokenProvider.getAccessToken({
                          signal: AbortSignal.timeout(10_000),
                        });
                        const callerRepos = await fetchRepos.call(
                          options.githubOAuthClient,
                          accessToken,
                          AbortSignal.timeout(10_000),
                        );
                        if (Array.isArray(callerRepos)) {
                          const normalizedLive = callerRepos.map((cr: any) => ({
                            id:
                              cr?.id !== undefined && cr?.id !== null && String(cr.id).trim() !== ''
                                ? cr.id
                                : cr?.repoId ?? null,
                            fullName:
                              typeof cr?.fullName === 'string' && cr.fullName.trim() !== ''
                                ? cr.fullName
                                : typeof cr?.full_name === 'string'
                                  ? cr.full_name
                                  : null,
                            member: cr?.member,
                          }));
                          const accessibleRepos = filterGitHubMemberRepos(teamScope.repos, normalizedLive);
                          if (accessibleRepos.length === 0) {
                            personalStatus = 'needs_membership';
                            personalAllowedScope = [];
                          } else {
                            personalStatus = 'connected';
                            personalAllowedScope = accessibleRepos.map((r) => r.fullName);
                          }
                        }
                      } catch (err: any) {
                        if (
                          err?.category === 'AUTH_ERROR' ||
                          err?.kind === 'invalid_grant' ||
                          err?.status === 401 ||
                          err?.statusCode === 401
                        ) {
                          personalStatus = 'reconnect_required';
                          personalAllowedScope = [];
                        }
                      }
                    } else {
                      personalAllowedScope = teamScope.repos.map((r) => r.fullName);
                    }
                  }
                } else if (id === 'telegram' && dec) {
                  const hasSelectedChats = Array.isArray(dec.selectedChats);
                  const hasAllowedChats = Array.isArray(dec.allowedScope?.chats);
                  if (hasSelectedChats || hasAllowedChats) {
                    const selectedIds = hasSelectedChats
                      ? dec.selectedChats.map((c: any) => (typeof c === 'string' ? c : c?.chatId)).filter(Boolean)
                      : [];
                    const allowedIds = hasAllowedChats ? dec.allowedScope.chats : [];
                    const scopeIds = allowedIds.length > 0 ? allowedIds : selectedIds;
                    if (scopeIds.length === 0) {
                      personalStatus = 'scope_required';
                    } else {
                      personalAllowedScope = scopeIds;
                    }
                  }
                }
              }
            }
          }

          const personalConnected = effectiveIsPersonalOAuth && personalStatus === 'connected';
          const personalTemporarilyUnavailable =
            effectiveIsPersonalOAuth && personalStatus === 'temporarily_unavailable';
          const effectiveConfigured = effectiveIsPersonalOAuth
            ? personalConnected || personalTemporarilyUnavailable
            : configured;
          const effectiveConnected = effectiveIsPersonalOAuth
            ? personalConnected
            : configured && check?.connectionStatus === 'healthy';
          const effectiveConnectionStatus = effectiveIsPersonalOAuth
            ? personalConnected
              ? 'healthy'
              : personalTemporarilyUnavailable
                ? 'unhealthy'
                : personalStatus === 'needs_membership'
                  ? 'needs_scope'
                  : 'unconfigured'
            : configured
              ? check?.connectionStatus ?? 'unchecked'
              : 'unconfigured';
          const serviceTools = isPersonalNotionOAuth
            ? [...ALL_TOOLS.filter((tool) => tool.service === 'notion'), ...NOTION_OAUTH_TOOLS].map((tool) => tool.name)
            : id === 'telegram' && personalConnected
              ? [...ALL_TOOLS.filter((tool) => tool.service === 'telegram'), ...TELEGRAM_OAUTH_TOOLS].map((tool) => tool.name)
              : [...ALL_TOOLS, ...SLACK_EXTENDED_TOOLS].filter((tool) => tool.service === id).map((tool) => tool.name);

          return {
            id,
            name,
            description,
            scopes,
            scopeKey,
            scopeLabel,
            credentialFields,
            connection: effectiveIsPersonalOAuth ? ('personal' as const) : (definition.connection ?? 'shared'),
            tools: serviceTools,
            configured: effectiveConfigured,
            connected: effectiveConnected,
            connectionStatus: effectiveConnectionStatus,
            lastCheckedAt: check?.lastCheckedAt ?? null,
            allowedScope: personalAllowedScope ?? (Array.isArray(entries) ? entries : []),
            ...(!effectiveIsPersonalOAuth && getRegisteredService(id)?.transport.listScopeCandidates ? { scopeCandidates: true } : {}),
            ...(effectiveIsPersonalOAuth && personalStatus
              ? { personalStatus, ...(username ? { username } : {}), ...(connectedAt ? { connectedAt } : {}) }
              : {}),
          };
        })
      );

      if (options.gmailAvailable && credentialRepo && encryptionKey && userId) {
        services.push(await personalGmail(userId));
      }
      if (options.mycalendarAvailable && credentialRepo && encryptionKey && userId) {
        services.push(await personalMyCalendar(userId));
      }
      if (options.mysheetsAvailable && credentialRepo && encryptionKey && userId) {
        services.push(await personalMySheets(userId));
      }
      if (options.myjiraAvailable && userId) {
        const { id, name, description, scopes, scopeKey, scopeLabel, credentialFields } = MYJIRA_SERVICE;
        const isOrgMode = mode === 'organization' && Boolean(workspaceId);
        let personalStatus: 'connected' | 'scope_required' | 'reconnect_required' | 'not_connected' | undefined =
          isOrgMode ? 'not_connected' : undefined;
        let allowedScope: string[] = [];
        let connectionStatus: 'healthy' | 'needs_scope' | 'unconfigured' = 'unconfigured';
        try {
          if (options.jiraOAuthRepo?.getConnectionStatus) {
            const statusRes = await options.jiraOAuthRepo.getConnectionStatus(userId);
            if (!isOrgMode) {
              allowedScope = [];
              if (statusRes.connectionState === 'reconnect_required') {
                personalStatus = 'reconnect_required';
                connectionStatus = 'unconfigured';
              } else {
                const isIdentityConnected = Boolean(
                  statusRes.connected ||
                    statusRes.connectionState === 'connected' ||
                    statusRes.connectionState === 'identity_connected' ||
                    statusRes.connectionState === 'scope_required',
                );
                connectionStatus = isIdentityConnected ? 'needs_scope' : 'unconfigured';
                personalStatus = isIdentityConnected ? 'scope_required' : undefined;
              }
            } else if (statusRes.connectionState === 'reconnect_required') {
              personalStatus = 'reconnect_required';
            } else if (
              statusRes.connectionState === 'identity_connected' ||
              statusRes.connectionState === 'scope_required'
            ) {
              personalStatus = 'scope_required';
              connectionStatus = 'needs_scope';
            } else if (statusRes.connectionState === 'connected') {
              if (workspaceId && options.jiraWorkspaceRepo) {
                const caps = await options.jiraWorkspaceRepo.getCapabilities(workspaceId, userId);
                allowedScope = (caps?.sites ?? []).map((s) => s.siteId);
                personalStatus = allowedScope.length > 0 ? 'connected' : 'scope_required';
                connectionStatus = allowedScope.length > 0 ? 'healthy' : 'needs_scope';
              } else {
                allowedScope = [];
                personalStatus = 'scope_required';
                connectionStatus = 'needs_scope';
              }
            }
          } else if (options.jiraOAuthRepo?.getIdentityConnection) {
            const identity = await options.jiraOAuthRepo.getIdentityConnection(userId);
            if (!isOrgMode) {
              allowedScope = [];
              if (identity?.status === 'reconnect_required') {
                personalStatus = 'reconnect_required';
                connectionStatus = 'unconfigured';
              } else if (identity?.status === 'active') {
                personalStatus = 'scope_required';
                connectionStatus = 'needs_scope';
              } else {
                personalStatus = undefined;
                connectionStatus = 'unconfigured';
              }
            } else if (identity) {
              if (identity.status === 'reconnect_required') {
                personalStatus = 'reconnect_required';
              } else if (identity.status === 'active') {
                if (workspaceId && options.jiraWorkspaceRepo) {
                  const caps = await options.jiraWorkspaceRepo.getCapabilities(workspaceId, userId);
                  allowedScope = (caps?.sites ?? []).map((s) => s.siteId);
                  personalStatus = allowedScope.length > 0 ? 'connected' : 'scope_required';
                  connectionStatus = allowedScope.length > 0 ? 'healthy' : 'needs_scope';
                } else {
                  allowedScope = [];
                  personalStatus = 'scope_required';
                  connectionStatus = 'needs_scope';
                }
              }
            }
          }
        } catch {
          personalStatus = isOrgMode ? 'not_connected' : undefined;
          connectionStatus = 'unconfigured';
        }
        const connected = isOrgMode && personalStatus === 'connected';
        if (connected) {
          connectionStatus = 'healthy';
        }
        services.push({
          id,
          name,
          description,
          scopes,
          scopeKey,
          scopeLabel,
          credentialFields,
          connection: 'personal' as const,
          tools: MYJIRA_TOOLS.map((tool) => tool.name),
          configured: connected,
          connected,
          connectionStatus,
          lastCheckedAt: null,
          allowedScope,
          ...(personalStatus ? { personalStatus } : {}),
        });
      }

      if (options.pluginRegistry) {
        const seenIds = new Set(services.map((s) => String(s.id)));
        const runtimeCtx: PluginRuntimeContext = {
          userId,
          workspaceMode: mode,
          rawWorkspaceMode: req.workspace?.mode,
          workspaceId,
          phase: 'catalog',
        };
        for (const plugin of options.pluginRegistry.list()) {
          const kind = plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
          if (kind === 'legacy_bridge' || kind === 'external' || seenIds.has(plugin.id)) {
            continue;
          }
          seenIds.add(plugin.id);
          let resolved = null;
          try {
            resolved = await plugin.resolveRuntime(runtimeCtx);
          } catch {
            resolved = null;
          }
          const auth = plugin.auth;
          const scopes = auth && 'scopes' in auth && Array.isArray(auth.scopes) ? auth.scopes : [];
          const scopeKey =
            plugin.routing?.scopeKey ??
            (auth && 'scopeKey' in auth && typeof auth.scopeKey === 'string' && auth.scopeKey
              ? auth.scopeKey
              : 'resources');
          const scopeLabel =
            auth && 'scopeLabel' in auth && typeof auth.scopeLabel === 'string' && auth.scopeLabel
              ? auth.scopeLabel
              : 'Resource ID';
          const credentialFields =
            auth && 'credentialFields' in auth && Array.isArray(auth.credentialFields)
              ? auth.credentialFields
              : [];

          let record: any = null;
          if (credentialFields.length > 0 && credentialRepo) {
            record = await readScopedCredentials(credentialRepo, plugin.id, mode, userId, workspaceId);
          }
          let storedConfig: Record<string, any> | null = null;
          if (record && encryptionKey) {
            try {
              storedConfig = decryptCredentials(record.config, encryptionKey);
            } catch {
              console.warn(`[services] Cannot decrypt stored credentials for plugin '${plugin.id}'; listing it as unconfigured.`);
            }
          }
          const storedScope = storedConfig?.allowedScope as Record<string, unknown> | undefined;
          const storedEntries = storedScope?.[scopeKey];
          const savedCheck = checks.get(checkKey(plugin.id, mode, workspaceId, userId));
          const check =
            savedCheck?.credentialVersion === (record ? versionOf(record.config) : null) ? savedCheck : undefined;
          const hasRuntimeTools = Boolean(resolved && resolved.tools.length > 0);
          const pluginDef = pluginToServiceDefinition(plugin);
          const storedConfigured = Boolean(
            storedConfig &&
              hasValidCredentials(credentialFields, storedConfig) &&
              normalizeAllowedScope(pluginDef, storedScope),
          );
          const isConfigured = storedConfigured || hasRuntimeTools;
          const isConnected = storedConfigured
            ? check?.connectionStatus === 'healthy'
            : hasRuntimeTools
              ? (check ? check.connectionStatus === 'healthy' : true)
              : false;
          const connectionStatus = storedConfigured
            ? (check?.connectionStatus ?? 'unchecked')
            : hasRuntimeTools
              ? (check?.connectionStatus ?? 'healthy')
              : 'unconfigured';

          services.push({
            id: plugin.id,
            pluginId: plugin.id,
            name: plugin.displayName,
            description: plugin.description,
            scopes,
            scopeKey,
            scopeLabel,
            credentialFields,
            connection: plugin.ui.connectMode === 'oauth2' ? ('personal' as const) : ('shared' as const),
            tools: resolved ? resolved.tools.map((tool) => tool.name) : [],
            configured: isConfigured,
            connected: isConnected,
            connectionStatus,
            lastCheckedAt: check?.lastCheckedAt ?? null,
            allowedScope: Array.isArray(storedEntries) ? storedEntries : [],
            ...(plugin.ui ? { ui: plugin.ui } : {}),
            ...(typeof plugin.listScopeCandidates === 'function' ? { scopeCandidates: true } : {}),
          });
        }
      }

      res.status(200).json({
        services,
        canConfigure: mode === 'personal' ? true : isAdminUser,
        canSelectTeamScope: mode === 'personal' ? true : isAdminUser,
        ...(options.slackOAuthAvailable ? { personalOAuth: ['myslack'] } : {}),
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to list services' });
    }
  });

  // POST /api/services/:service/test
  router.post('/:service/test', async (req: Request, res: Response): Promise<void> => {
    const service = String(req.params.service);
    const { mode, workspaceId } = getContext(req);
    const userId = (req as any).user?.id;
    const key = checkKey(service, mode, workspaceId, userId);
    const generation = generations.get(key) ?? 0;
    let credentialVersion: string | null = null;
    try {
      if (mode === 'personal' && isServiceAccountService(service)) {
        res.status(400).json({ error: 'Không gian cá nhân dùng MyCalendar/MySheets qua OAuth.', code: 'USE_PERSONAL_OAUTH' });
        return;
      }
      const target = resolveServiceOrPlugin(service);
      if (!target) {
        res.status(400).json({ error: `Unsupported service: ${service}` });
        return;
      }

      const credScope = resolveCredentialScope(mode, userId, workspaceId);
      if (!credScope.ok) {
        res.status(credScope.status).json({ error: credScope.error });
        return;
      }

      const needsStoredCred = target.transport || target.definition.credentialFields.length > 0;
      let record: any = null;
      if (needsStoredCred) {
        record =
          credScope.kind === 'personal'
            ? await credentialRepo?.getPersonalCredentials(service, credScope.userId)
            : await credentialRepo?.getCredentials(service, credScope.workspaceId);
      }

      credentialVersion = record ? versionOf(record.config) : null;
      if (needsStoredCred && (!record || !encryptionKey)) {
        if ((generations.get(key) ?? 0) === generation) {
          checks.set(key, { credentialVersion, connectionStatus: 'unconfigured', lastCheckedAt: new Date().toISOString() });
        }
        res.status(409).json({ service, status: 'unconfigured', message: `${service} credentials are not configured` });
        return;
      }
      const config = record && encryptionKey ? decryptCredentials(record.config, encryptionKey) : {};
      let result: { healthy: boolean; message: string; latencyMs: number };
      if (target.transport) {
        result = await verifyService(service, config, fetchFn, options.trelloApiBaseUrl);
      } else if (typeof target.plugin?.testConnection === 'function') {
        const started = performance.now();
        const checked = await target.plugin.testConnection({
          userId,
          workspaceMode: mode,
          workspaceId,
          credentials: config,
          signal: AbortSignal.timeout(10_000),
          fetchFn,
        });
        result = {
          healthy: checked.healthy,
          message: checked.message,
          latencyMs: Math.round(performance.now() - started),
        };
      } else {
        const started = performance.now();
        const runtime = await target.plugin!.resolveRuntime({
          userId,
          workspaceMode: mode,
          rawWorkspaceMode: req.workspace?.mode,
          workspaceId,
          phase: 'catalog',
          signal: AbortSignal.timeout(10_000),
        });
        const healthy = Boolean(runtime && runtime.tools.length > 0);
        result = {
          healthy,
          message: healthy ? `Successfully connected to ${service}` : `Provider rejected ${service} credentials`,
          latencyMs: Math.round(performance.now() - started),
        };
      }
      if ((generations.get(key) ?? 0) === generation) {
        checks.set(key, {
          credentialVersion,
          connectionStatus: result.healthy ? 'healthy' : 'unhealthy',
          lastCheckedAt: new Date().toISOString(),
        });
      }
      res.status(result.healthy ? 200 : 502).json({ service, status: result.healthy ? 'healthy' : 'unhealthy', ...result });
    } catch (err: any) {
      if ((generations.get(key) ?? 0) === generation) {
        checks.set(key, { credentialVersion, connectionStatus: 'unhealthy', lastCheckedAt: new Date().toISOString() });
      }
      res.status(502).json({ status: 'unhealthy', error: 'Service connection verification failed' });
    }
  });

  // POST /api/services/:service/credentials and /api/services/:service/connect
  const handleSaveCredentials = async (req: Request, res: Response): Promise<void> => {
    try {
      const { mode, workspaceId, isAdminUser } = getContext(req);
      const service = String(req.params.service);
      const userId = (req as any).user?.id;

      if (mode === 'personal') {
        if (isServiceAccountService(service)) {
          res.status(400).json({ error: 'Không gian cá nhân dùng MyCalendar/MySheets qua OAuth.', code: 'USE_PERSONAL_OAUTH' });
          return;
        }
      } else if (mode === 'organization') {
        if (!isAdminUser) {
          res.status(403).json({ error: 'Chỉ quản trị viên tổ chức mới có quyền cấu hình dịch vụ.' });
          return;
        }
      } else {
        if (!isAdminUser) {
          res.status(403).json({ error: 'Only a configured service administrator can change shared credentials' });
          return;
        }
      }

      const { credentials, allowedScope } = req.body || {};
      const registration = resolveServiceOrPlugin(service);
      if (!registration) {
        res.status(400).json({ error: 'Unsupported service' });
        return;
      }
      if (registration.plugin && registration.definition.credentialFields.length === 0) {
        res.status(400).json({ error: 'Plugin does not support credential fields' });
        return;
      }

      if (!credentialRepo) {
        res.status(500).json({ error: 'Credential repository not configured' });
        return;
      }

      const credScope = resolveCredentialScope(mode, userId, workspaceId);
      if (!credScope.ok) {
        res.status(credScope.status).json({ error: credScope.error });
        return;
      }

      const fields = registration.definition.credentialFields;
      if (!hasValidCredentials(fields, credentials)) {
        res.status(400).json({ error: 'Valid service credentials are required' });
        return;
      }
      const scope = normalizeAllowedScope(registration.definition, allowedScope);
      if (!scope || !encryptionKey) {
        res.status(400).json({ error: 'A non-empty allowed scope and encryption key are required' });
        return;
      }
      const encrypted = encryptCredentials(
        { ...Object.fromEntries(fields.map(({ key }) => [key, credentials[key]])), allowedScope: scope },
        encryptionKey
      );

      const key = checkKey(service, mode, workspaceId, userId);
      if (credScope.kind === 'personal') {
        await credentialRepo.upsertPersonalCredentials({ service, userId: credScope.userId, config: encrypted, status: 'active' });
        generations.set(key, (generations.get(key) ?? 0) + 1);
        checks.delete(key);
        options.onCredentialsChanged?.(service, null, credScope.userId);
      } else if (credScope.kind === 'organization') {
        await credentialRepo.upsertCredentials(service, encrypted, 'active', (req as any).user?.email, credScope.workspaceId);
        generations.set(key, (generations.get(key) ?? 0) + 1);
        checks.delete(key);
        options.onCredentialsChanged?.(service, credScope.workspaceId);
      } else {
        await credentialRepo.saveCredentials(service, encrypted);
        generations.set(key, (generations.get(key) ?? 0) + 1);
        checks.delete(key);
        options.onCredentialsChanged?.(service);
      }

      res.status(200).json({ success: true, message: `Credentials saved for ${service}` });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to save credentials' });
    }
  };

  router.post('/:service/credentials', handleSaveCredentials);
  router.post('/:service/connect', handleSaveCredentials);

  // DELETE /api/services/:service and /api/services/:service/credentials
  const handleDeleteCredentials = async (req: Request, res: Response): Promise<void> => {
    try {
      const { mode, workspaceId, isAdminUser } = getContext(req);
      const service = String(req.params.service);
      const userId = (req as any).user?.id;

      if (mode === 'personal' && isServiceAccountService(service)) {
        res.status(400).json({ error: 'Không gian cá nhân dùng MyCalendar/MySheets qua OAuth.', code: 'USE_PERSONAL_OAUTH' });
        return;
      }

      if (!credentialRepo) {
        res.status(500).json({ error: 'Credential repository not configured' });
        return;
      }

      if (mode === 'organization' && !isAdminUser) {
        res.status(403).json({ error: 'Chỉ quản trị viên tổ chức mới có quyền xóa kết nối dịch vụ.' });
        return;
      }
      if (mode === 'legacy' && !isAdminUser) {
        res.status(403).json({ error: 'Only a configured service administrator can change shared credentials' });
        return;
      }

      const credScope = resolveCredentialScope(mode, userId, workspaceId);
      if (!credScope.ok) {
        res.status(credScope.status).json({ error: credScope.error });
        return;
      }

      const key = checkKey(service, mode, workspaceId, userId);
      if (credScope.kind === 'personal') {
        await credentialRepo.deletePersonalCredentials(service, credScope.userId);
        generations.set(key, (generations.get(key) ?? 0) + 1);
        checks.delete(key);
        options.onCredentialsChanged?.(service, null, credScope.userId);
      } else if (credScope.kind === 'organization') {
        await credentialRepo.deleteCredentials(service, credScope.workspaceId);
        generations.set(key, (generations.get(key) ?? 0) + 1);
        checks.delete(key);
        options.onCredentialsChanged?.(service, credScope.workspaceId);
      } else {
        await credentialRepo.deleteCredentials(service, null);
        generations.set(key, (generations.get(key) ?? 0) + 1);
        checks.delete(key);
        options.onCredentialsChanged?.(service);
      }

      res.status(200).json({ success: true, message: `Credentials deleted for ${service}` });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to delete credentials' });
    }
  };

  router.delete('/:service', handleDeleteCredentials);
  router.delete('/:service/credentials', handleDeleteCredentials);

  // POST /api/services/:service/scope-candidates
  // Lists resources the credential can reach (e.g. chat channels) so admins pick them
  // instead of typing raw IDs. Accepts unsaved `credentials` (first-time setup) or falls
  // back to the stored credential of the caller's workspace. Read-only.
  router.post('/:service/scope-candidates', async (req: Request, res: Response): Promise<void> => {
    try {
      const { mode, workspaceId, isAdminUser } = getContext(req);
      const userId = (req as any).user?.id;
      const service = String(req.params.service);
      const registration = resolveServiceOrPlugin(service);
      const list = registration?.transport?.listScopeCandidates;
      const pluginList = registration?.plugin?.listScopeCandidates;
      if (!registration || (!list && !pluginList)) {
        res.status(404).json({ error: 'Dịch vụ này chưa hỗ trợ chọn từ danh sách.', code: 'SCOPE_CANDIDATES_UNSUPPORTED' });
        return;
      }
      if (mode !== 'personal' && !isAdminUser) {
        res.status(403).json({ error: 'Chỉ quản trị viên mới xem được danh sách tài nguyên.' });
        return;
      }
      const fields = registration.definition.credentialFields;
      const supplied = req.body?.credentials && typeof req.body.credentials === 'object' ? req.body.credentials : {};
      let config: Record<string, unknown> | null =
        fields.length === 0
          ? {}
          : hasValidCredentials(fields, supplied)
            ? Object.fromEntries(fields.map(({ key }) => [key, supplied[key]]))
            : null;
      if (!config) {
        const credScope = resolveCredentialScope(mode, userId, workspaceId);
        if (!credScope.ok) {
          res.status(credScope.status).json({ error: credScope.error });
          return;
        }
        const record =
          credScope.kind === 'personal'
            ? await credentialRepo?.getPersonalCredentials(service, credScope.userId)
            : await credentialRepo?.getCredentials(service, credScope.workspaceId);
        if (record && encryptionKey) config = decryptCredentials(record.config, encryptionKey);
      }
      if (!config) {
        res.status(400).json({ error: 'Nhập khoá truy cập trước để tải danh sách.', code: 'CREDENTIALS_REQUIRED' });
        return;
      }
      const result = list
        ? await list(config, fetchFn, AbortSignal.timeout(10_000))
        : await pluginList!({
            userId,
            workspaceMode: mode,
            workspaceId,
            credentials: config,
            query: typeof req.body?.query === 'string' ? req.body.query : undefined,
            signal: AbortSignal.timeout(10_000),
            fetchFn,
          });
      if (!result.ok) {
        res.status(result.status).json({ error: result.error, code: result.code });
        return;
      }
      res.json({ items: result.items, truncated: result.truncated });
    } catch {
      res.status(502).json({ error: 'Không tải được danh sách. Thử lại sau.', code: 'SCOPE_CANDIDATES_FAILED' });
    }
  });

  // PUT /api/services/:service/scope
  router.put('/:service/scope', async (req: Request, res: Response): Promise<void> => {
    try {
      const { mode, workspaceId, isAdminUser } = getContext(req);
      const userId = (req as any).user?.id;

      if (mode === 'organization' && !isAdminUser) {
        res.status(403).json({ error: 'Only a configured service administrator can change shared credentials' });
        return;
      } else if (mode === 'legacy' && !isAdminUser) {
        res.status(403).json({ error: 'Only a configured service administrator can change shared credentials' });
        return;
      }

      const service = String(req.params.service);
      if (mode === 'personal' && isServiceAccountService(service)) {
        res.status(400).json({ error: 'Không gian cá nhân dùng MyCalendar/MySheets qua OAuth.', code: 'USE_PERSONAL_OAUTH' });
        return;
      }
      const registration = resolveServiceOrPlugin(service);
      if (!registration) {
        res.status(400).json({ error: 'Unsupported service' });
        return;
      }
      if (!credentialRepo) {
        res.status(500).json({ error: 'Credential repository not configured' });
        return;
      }
      const scope = normalizeAllowedScope(registration.definition, req.body?.allowedScope);
      if (!scope || !encryptionKey) {
        res.status(400).json({ error: 'A non-empty allowed scope and encryption key are required' });
        return;
      }

      const credScope = resolveCredentialScope(mode, userId, workspaceId);
      if (!credScope.ok) {
        res.status(credScope.status).json({ error: credScope.error });
        return;
      }

      const key = checkKey(service, mode, workspaceId, userId);
      if (credScope.kind === 'personal') {
        const current = await credentialRepo.getPersonalCredentials(service, credScope.userId);
        if (!current) {
          res.status(409).json({ error: 'Hãy lưu thông tin kết nối dịch vụ trước khi đổi phạm vi tài nguyên.' });
          return;
        }
        const dec = decryptCredentials(current.config, encryptionKey);
        const newConfig = encryptCredentials({ ...dec, allowedScope: scope }, encryptionKey);
        await credentialRepo.upsertPersonalCredentials({ service, userId: credScope.userId, config: newConfig, status: current.status });
        generations.set(key, (generations.get(key) ?? 0) + 1);
        checks.delete(key);
        options.onCredentialsChanged?.(service, null, credScope.userId);
      } else if (credScope.kind === 'organization') {
        const saved = await credentialRepo.updateCredentials(
          service,
          (config) =>
            encryptCredentials(
              {
                ...decryptCredentials(config, encryptionKey),
                allowedScope: scope,
              },
              encryptionKey
            ),
          credScope.workspaceId
        );
        if (!saved) {
          res.status(409).json({ error: 'Hãy lưu thông tin kết nối dịch vụ trước khi đổi phạm vi tài nguyên.' });
          return;
        }
        generations.set(key, (generations.get(key) ?? 0) + 1);
        checks.delete(key);
        options.onCredentialsChanged?.(service, credScope.workspaceId);
      } else {
        const saved = await credentialRepo.updateCredentials(
          service,
          (config) =>
            encryptCredentials(
              {
                ...decryptCredentials(config, encryptionKey),
                allowedScope: scope,
              },
              encryptionKey
            ),
          null
        );
        if (!saved) {
          res.status(409).json({ error: 'Hãy lưu thông tin kết nối dịch vụ trước khi đổi phạm vi tài nguyên.' });
          return;
        }
        generations.set(key, (generations.get(key) ?? 0) + 1);
        checks.delete(key);
        options.onCredentialsChanged?.(service);
      }

      res.status(200).json({ success: true, message: `Allowed scope saved for ${service}` });
    } catch {
      res.status(500).json({ error: 'Không thể lưu phạm vi tài nguyên. Hãy thử lại.' });
    }
  });

  return router;
}
