import type { CredentialRepo } from '../db/repositories/credential-repo.js';
import {
  decryptCredentials,
  GitHubAdapter,
  NotionAdapter,
  StepError,
  TelegramAdapter,
  TrelloAdapter,
  type GmailAccessTokenProvider,
  createPersonalJiraAdapter,
  type PersonalJiraAdapterConfig,
  type JiraAccessTokenProvider,
  type TelegramMessageFilter,
} from '@wap/tool-adapters';
import {
  isMyJiraTool,
  JIRA_LEGACY_SHARED_DISABLED,
  MYJIRA_TOOLS,
  normalizeTelegramChatId,
  TELEGRAM_CHAT_ID_PATTERN,
  type AllowedScope,
  type GenericConnectionBinding,
  type JiraDigestSourceBinding,
  type PlanConnections,
  type SheetsAppendLeaseStore,
  type ToolDefinition,
  type WorkspaceJiraCapabilitiesResponse,
  validateJiraSourceRef,
  type JiraSourceRef,
} from '@wap/tool-schemas';
import { classifyEffect, type AdapterExecutor } from '@wap/executor';
import {
  computeSharedCredentialFingerprint,
  getRegisteredService,
  hasValidCredentials,
  isServiceAccountService,
  normalizeAllowedScope,
} from './registered-services.js';
import { PostgresSheetsAppendLeaseStore } from './sheets/sheets-append-lease-store.js';

const MYJIRA_TOOL_CATALOG: ReadonlyMap<string, ToolDefinition> = new Map(
  MYJIRA_TOOLS.map((tool) => [tool.name, tool]),
);

export { PostgresSheetsAppendLeaseStore };
import type { GmailTokenManager } from './gmail/token-manager.js';
import { hasGoogleCredentialOrigin } from './gmail/credential-origin.js';
import { TelegramBotError, type TelegramBotClient } from './telegram/bot-client.js';
import type { TelegramMessageRepo } from '../db/repositories/telegram-message-repo.js';
import type { NotionConnectionRepo } from '../db/repositories/notion-connection-repo.js';
import { NotionOAuthError } from './notion/oauth-client.js';
import type { NotionTokenManager } from './notion/token-manager.js';
import { toTrelloStepError, trelloSignal } from './trello/failure.js';
import type { JiraDispatchGuard, DispatchScope } from './jira/jira-dispatch-guard.js';
import type { JiraLeaseManager } from './jira/jira-lease-manager.js';

/** Who an adapter is for. Shared services ignore it; Gmail & MyCalendar require it. */
export interface AdapterContext {
  userId?: string;
  workspaceId?: string | null;
  workspaceMode?: 'legacy' | 'personal' | 'organization';
  phase: 'planning' | 'execution';
  /** Required when phase is 'execution' and the service is personal: the connection the plan was previewed with. */
  connections?: PlanConnections;
  /** Approved Jira identity for a scheduled, project-scoped read. */
  jiraDigestBinding?: JiraDigestSourceBinding;
  /** Exact shared credential already checked by the caller, including its encrypted configuration. */
  expectedCredential?: { id?: string; config: string };
  actorId?: string;
  conversationId?: string;
  planId?: string;
  stepLeaseMap?: Map<string, string>;
  gatheredSourceRefs?: any[];
  repo?: string;
  /** The run's abort signal: personal OAuth lookups during adapter construction stop with the run. */
  signal?: AbortSignal;
  /** Optional plugin binding key supplied when dispatched via generic plugin binding. */
  bindingKey?: string;
  /** Optional pinned plugin connection binding for traceability and guards. */
  binding?: GenericConnectionBinding;
}

export interface AdapterFactoryOptions {
  credentialRepo: CredentialRepo;
  encryptionKey: string;
  /** Builds the Gmail adapter of one member; absent until GMAIL-02 wires the real and sandbox adapters. */
  createGmailAdapter?: (input: { userId: string; tokens: GmailAccessTokenProvider }) => AdapterExecutor;
  gmailTokens?: GmailTokenManager;
  /** Builds the MyCalendar adapter of one member with explicit scope allowlist. */
  createMyCalendarAdapter?: (input: { userId: string; tokens: GmailAccessTokenProvider; allowedScope: AllowedScope }) => AdapterExecutor;
  mycalendarTokens?: GmailTokenManager;
  mycalendarOAuthClientId?: string;
  /** Builds the MySheets adapter of one member with explicit scope allowlist. */
  createMySheetsAdapter?: (input: {
    userId: string;
    tokens: GmailAccessTokenProvider;
    allowedScope: AllowedScope;
    appendLeaseStore?: SheetsAppendLeaseStore;
  }) => AdapterExecutor;
  mysheetsTokens?: GmailTokenManager;
  mysheetsOAuthClientId?: string;
  sheetsAppendLeaseStore?: SheetsAppendLeaseStore;
  createTrelloAdapter?: (input: { userId: string; accessToken: string; allowedBoardIds: string[] }) => AdapterExecutor;
  trelloTokens?: any;
  trelloTeamRepo?: any;
  trelloOAuthClient?: any;
  trelloApiBaseUrl?: string;
  createGitHubAdapter?: (input: { userId: string; accessToken: string; allowedRepos: string[] }) => AdapterExecutor;
  githubTokens?: any;
  githubTeamRepo?: any;
  githubOAuthClient?: any;
  githubApiBaseUrl?: string;
  telegramBot?: {
    botToken: string;
    botUsername: string;
    apiBaseUrl?: string;
  };
  telegramBotClient?: Pick<TelegramBotClient, 'getChatMember'> & {
    pollUpdates?: (signal: AbortSignal) => Promise<void>;
    botKey?: string;
  };
  telegramMessageStore?: Pick<TelegramMessageRepo, 'list'>;
  createTelegramAdapter?: (input: {
    userId: string;
    telegramUserId: string;
    allowedChats: string[];
    knownChats: Array<{ id: string; title: string; type: string }>;
  }) => AdapterExecutor;
  notionRepo?: NotionConnectionRepo;
  notionTokens?: NotionTokenManager;
  notionApiBaseUrl?: string;
  createNotionAdapter?: (input: {
    userId: string;
    allowedDatabases: string[];
    knownDatabases: Array<{ id: string; title: string; url?: string }>;
  }) => AdapterExecutor;
  serviceFetchFn?: typeof fetch;
  createPersonalJiraAdapter?: (input: PersonalJiraAdapterConfig) => AdapterExecutor;
  jiraTokens?: JiraAccessTokenProvider;
  jiraWorkspaceRepo?: any;
  jiraLeaseManager?: JiraLeaseManager;
  jiraDispatchGuard?: JiraDispatchGuard;
  jiraNativeVerifier?: any;
  jiraApiBaseUrl?: string;
}

const myjiraError = (category: 'AUTH_ERROR' | 'VALIDATION', message: string) =>
  new StepError({ category, message, retryable: false });

const gmailError = (category: 'AUTH_ERROR' | 'VALIDATION', message: string) =>
  new StepError({ category, message, retryable: false });
const mycalendarError = (category: 'AUTH_ERROR' | 'VALIDATION', message: string) =>
  new StepError({ category, message, retryable: false });
const mysheetsError = (category: 'AUTH_ERROR' | 'VALIDATION', message: string) =>
  new StepError({ category, message, retryable: false });
const trelloError = (category: 'AUTH_ERROR' | 'VALIDATION', message: string) =>
  new StepError({ category, message, retryable: false });
const githubError = (category: 'AUTH_ERROR' | 'VALIDATION', message: string) =>
  new StepError({ category, message, retryable: false });
const telegramError = (category: 'AUTH_ERROR' | 'VALIDATION', message: string) =>
  new StepError({ category, message, retryable: false });
const notionError = (category: 'AUTH_ERROR' | 'VALIDATION', message: string) =>
  new StepError({ category, message, retryable: false });

export class AdapterFactory {
  private credentialRepo: CredentialRepo;
  private encryptionKey: string;
  private adapterCache = new Map<string, any>();
  private adapterCacheMeta = new Map<
    string,
    { id?: string; config: string; authConfigHash?: string; scopeHash?: string }
  >();
  private personalCache = new Map<string, { credentialId: string; adapter: AdapterExecutor; scopeKey?: string }>();

  constructor(private options: AdapterFactoryOptions) {
    this.credentialRepo = options.credentialRepo;
    this.encryptionKey = options.encryptionKey;
  }

  clearCache(serviceName: string, workspaceId?: string | null, userId?: string): void {
    if (userId) {
      this.clearPersonal(userId, serviceName);
      return;
    }
    if (workspaceId) {
      const orgKey = `org:${workspaceId}:${serviceName}`;
      this.adapterCache.delete(orgKey);
      this.adapterCacheMeta.delete(orgKey);
      return;
    }
    this.adapterCache.delete(serviceName);
    this.adapterCacheMeta.delete(serviceName);
    for (const key of Array.from(this.adapterCache.keys())) {
      if (key.endsWith(`:${serviceName}`)) {
        this.adapterCache.delete(key);
        this.adapterCacheMeta.delete(key);
      }
    }
  }

  /** Invalidate one service on connection changes; omit the service for owner-wide invalidation. */
  clearPersonal(userId: string, serviceName?: string): void {
    if (serviceName) {
      this.personalCache.delete(`${serviceName}:${userId}`);
      const sharedPersonalKey = `personal-shared:${userId}:${serviceName}`;
      this.adapterCache.delete(sharedPersonalKey);
      this.adapterCacheMeta.delete(sharedPersonalKey);
      if (serviceName === 'gmail') this.options.gmailTokens?.clear(userId);
      if (serviceName === 'mycalendar') this.options.mycalendarTokens?.clear(userId);
      if (serviceName === 'mysheets') this.options.mysheetsTokens?.clear(userId);
      if (serviceName === 'trello') this.options.trelloTokens?.clear?.(userId);
      if (serviceName === 'github') this.options.githubTokens?.clear?.(userId);
      if (serviceName === 'myjira') (this.options.jiraTokens as any)?.clear?.(userId);
      return;
    }
    this.personalCache.delete(`gmail:${userId}`);
    this.personalCache.delete(`mycalendar:${userId}`);
    this.personalCache.delete(`mysheets:${userId}`);
    this.personalCache.delete(`trello:${userId}`);
    this.personalCache.delete(`github:${userId}`);
    this.personalCache.delete(`telegram:${userId}`);
    this.personalCache.delete(`notion:${userId}`);
    this.personalCache.delete(`myjira:${userId}`);
    for (const key of Array.from(this.adapterCache.keys())) {
      if (key.startsWith(`personal-shared:${userId}:`)) {
        this.adapterCache.delete(key);
        this.adapterCacheMeta.delete(key);
      }
    }
    this.options.gmailTokens?.clear(userId);
    this.options.mycalendarTokens?.clear(userId);
    this.options.mysheetsTokens?.clear(userId);
    this.options.trelloTokens?.clear?.(userId);
    this.options.githubTokens?.clear?.(userId);
    (this.options.jiraTokens as any)?.clear?.(userId);
  }

  async getAdapterForService(serviceName: string, context?: AdapterContext): Promise<any> {
    if (serviceName === 'jira') {
      throw new StepError({
        category: 'AUTH_ERROR',
        message: `${JIRA_LEGACY_SHARED_DISABLED}: Dịch vụ Jira dùng chung (jira) đã ngừng hoạt động; hãy dùng kết nối Jira OAuth cá nhân (myjira).`,
        retryable: false,
      });
    }
    if (serviceName === 'myjira') return this.myjiraAdapter(context);
    if (serviceName === 'gmail') return this.gmailAdapter(context);
    if (serviceName === 'mycalendar') return this.mycalendarAdapter(context);
    if (serviceName === 'mysheets') return this.mysheetsAdapter(context);
    if (serviceName === 'trello') {
      return this.trelloAdapter(context).catch((error: unknown) => {
        throw toTrelloStepError(error);
      });
    }
    if (serviceName === 'github') return this.githubAdapter(context);
    if (serviceName === 'telegram') return this.telegramAdapter(context);
    if (serviceName === 'notion' && this.options.notionRepo && context?.userId && context.workspaceMode !== 'organization') {
      const hasPreviewed = context.phase === 'execution' && Boolean(context.connections?.notion);
      const active = await this.options.notionRepo.getActive(context.userId);
      if (hasPreviewed || active) {
        return this.notionAdapter(context);
      }
    }

    let cacheKey = serviceName;
    let trimmedUserId = '';
    let trimmedWorkspaceId = '';
    if (context?.workspaceMode === 'personal') {
      if (isServiceAccountService(serviceName)) {
        throw new Error(`Dịch vụ ${serviceName} không khả dụng ở không gian cá nhân; hãy dùng mycalendar/mysheets.`);
      }
      trimmedUserId = typeof context.userId === 'string' ? context.userId.trim() : '';
      if (!trimmedUserId) {
        throw new Error(`Personal credentials require user id for service '${serviceName}'`);
      }
      cacheKey = `personal-shared:${trimmedUserId}:${serviceName}`;
    } else if (context?.workspaceMode === 'organization') {
      trimmedWorkspaceId = typeof context.workspaceId === 'string' ? context.workspaceId.trim() : '';
      if (!trimmedWorkspaceId) {
        throw new Error(`Organization credentials require workspace id for service '${serviceName}'`);
      }
      cacheKey = `org:${trimmedWorkspaceId}:${serviceName}`;
    }

    const expectedCredential = context?.expectedCredential;
    const pinnedBinding = context?.binding;
    if (context?.phase !== 'execution' && !expectedCredential && !pinnedBinding) {
      const cached = this.adapterCache.get(cacheKey);
      if (cached) return cached;
    }

    const registration = getRegisteredService(serviceName);
    if (!registration) throw new Error(`Unsupported service '${serviceName}'`);

    let record: any = null;
    if (context?.workspaceMode === 'personal') {
      record = await this.credentialRepo.getPersonalCredentials(serviceName, trimmedUserId);
    } else if (context?.workspaceMode === 'organization') {
      record = await this.credentialRepo.getCredentials(serviceName, trimmedWorkspaceId);
    } else {
      record = await this.credentialRepo.getCredentials(serviceName);
    }

    if (!record || (record.status !== undefined && record.status !== 'active')) {
      this.adapterCache.delete(cacheKey);
      this.adapterCacheMeta.delete(cacheKey);
      throw new Error(`No credentials configured for service '${serviceName}'`);
    }
    if (
      expectedCredential &&
      ((expectedCredential.id !== undefined && record.id !== expectedCredential.id) ||
        record.config !== expectedCredential.config)
    ) {
      this.adapterCache.delete(cacheKey);
      this.adapterCacheMeta.delete(cacheKey);
      throw new StepError({
        category: 'VALIDATION',
        message: 'Kết nối hoặc phạm vi tài nguyên đã thay đổi; vui lòng xem trước và phê duyệt lại kế hoạch.',
        retryable: false,
        details: { requestSent: false, code: 'CREDENTIAL_CHANGED' },
      });
    }
    if (
      typeof pinnedBinding?.credentialId === 'string' &&
      pinnedBinding.credentialId.length > 0 &&
      pinnedBinding.credentialId !== `shared:${serviceName}` &&
      typeof record.id === 'string' &&
      record.id.length > 0 &&
      record.id !== pinnedBinding.credentialId
    ) {
      this.adapterCache.delete(cacheKey);
      this.adapterCacheMeta.delete(cacheKey);
      throw new StepError({
        category: 'VALIDATION',
        message: 'Kết nối hoặc phạm vi tài nguyên đã thay đổi; vui lòng xem trước và phê duyệt lại kế hoạch.',
        retryable: false,
        details: { requestSent: false, code: 'CREDENTIAL_CHANGED' },
      });
    }

    const cached = this.adapterCache.get(cacheKey);
    if (cached) {
      const cachedMeta = this.adapterCacheMeta.get(cacheKey);
      if (cachedMeta && cachedMeta.id === record.id && cachedMeta.config === record.config) {
        const requiresBindingHashes = Boolean(
          pinnedBinding &&
            (pinnedBinding.authConfigHash !== undefined || pinnedBinding.scopeHash !== undefined),
        );
        if (!requiresBindingHashes) {
          return cached;
        }
        if (cachedMeta.authConfigHash !== undefined && cachedMeta.scopeHash !== undefined) {
          if (
            (pinnedBinding!.authConfigHash !== undefined &&
              cachedMeta.authConfigHash !== pinnedBinding!.authConfigHash) ||
            (pinnedBinding!.scopeHash !== undefined &&
              cachedMeta.scopeHash !== pinnedBinding!.scopeHash)
          ) {
            this.adapterCache.delete(cacheKey);
            this.adapterCacheMeta.delete(cacheKey);
            throw new StepError({
              category: 'VALIDATION',
              message: 'Kết nối hoặc phạm vi tài nguyên đã thay đổi; vui lòng xem trước và phê duyệt lại kế hoạch.',
              retryable: false,
              details: { requestSent: false, code: 'CREDENTIAL_CHANGED' },
            });
          }
          return cached;
        }
      }
    }

    let decrypted: Record<string, any>;
    try {
      decrypted = decryptCredentials(record.config, this.encryptionKey);
    } catch {
      console.warn(
        `[adapter-factory] Cannot decrypt stored credentials for '${serviceName}'; service requires reconfiguration.`,
      );
      throw new Error(
        `Stored credentials for service '${serviceName}' cannot be decrypted; please reconfigure the service.`,
      );
    }
    const normalizedScope = normalizeAllowedScope(registration.definition, decrypted.allowedScope);
    if (!normalizedScope) {
      throw new Error(`Allowed scope is required for service '${serviceName}'`);
    }

    if (!hasValidCredentials(registration.definition.credentialFields, decrypted)) {
      throw new Error(`Credentials are incomplete for service '${serviceName}'`);
    }

    const { authConfigHash, scopeHash } = computeSharedCredentialFingerprint(
      registration.definition,
      decrypted,
      normalizedScope,
    );
    if (pinnedBinding) {
      if (
        pinnedBinding.authConfigHash !== undefined &&
        authConfigHash !== pinnedBinding.authConfigHash
      ) {
        this.adapterCache.delete(cacheKey);
        this.adapterCacheMeta.delete(cacheKey);
        throw new StepError({
          category: 'VALIDATION',
          message: 'Cấu hình xác thực của kết nối đã thay đổi; vui lòng xem trước và phê duyệt lại kế hoạch.',
          retryable: false,
          details: { requestSent: false, code: 'AUTH_CONFIG_CHANGED' },
        });
      }
      if (pinnedBinding.scopeHash !== undefined && scopeHash !== pinnedBinding.scopeHash) {
        this.adapterCache.delete(cacheKey);
        this.adapterCacheMeta.delete(cacheKey);
        throw new StepError({
          category: 'VALIDATION',
          message: 'Phạm vi tài nguyên được phép của kết nối đã thay đổi; vui lòng xem trước và phê duyệt lại kế hoạch.',
          retryable: false,
          details: { requestSent: false, code: 'SCOPE_CHANGED' },
        });
      }
    }

    const adapterConfig = this.options.sheetsAppendLeaseStore
      ? { ...decrypted, appendLeaseStore: this.options.sheetsAppendLeaseStore }
      : decrypted;
    const adapter = registration.transport.createAdapter(
      adapterConfig,
      normalizedScope,
      this.options.serviceFetchFn ? { fetchFn: this.options.serviceFetchFn } : undefined,
    );

    this.adapterCache.set(cacheKey, adapter);
    this.adapterCacheMeta.set(cacheKey, {
      id: record.id,
      config: record.config,
      authConfigHash,
      scopeHash,
    });
    return adapter;
  }

  /** Only the member's own active connection; at execution, only the exact credential the plan was previewed with. */
  private async gmailAdapter(context?: AdapterContext): Promise<AdapterExecutor> {
    const userId = context?.userId;
    if (!userId) throw gmailError('AUTH_ERROR', 'Gmail chỉ dùng được với kết nối của chính người dùng.');
    const record = await this.credentialRepo.getPersonalCredentials('gmail', userId);
    const previewed = context?.connections?.gmail?.credentialId;
    if (context?.phase === 'execution' || previewed) {
      if (!record || !previewed || record.id !== previewed) {
        throw gmailError('AUTH_ERROR', 'Kết nối Gmail đã thay đổi, hãy lập lại kế hoạch.');
      }
    }
    if (!record) throw gmailError('AUTH_ERROR', 'Gmail chưa được kết nối hoặc cần kết nối lại.');
    const key = `gmail:${userId}`;
    const cached = this.personalCache.get(key);
    if (cached?.credentialId === record.id) return cached.adapter;
    if (!this.options.createGmailAdapter || !this.options.gmailTokens) throw gmailError('VALIDATION', 'Gmail chưa sẵn sàng trên máy chủ này.');
    let refreshToken: unknown;
    try {
      refreshToken = decryptCredentials(record.config, this.encryptionKey).refreshToken;
    } catch { /* An unreadable connection is a lost connection, not a network failure. */ }
    if (typeof refreshToken !== 'string' || !refreshToken) throw gmailError('AUTH_ERROR', 'Gmail cần được kết nối lại.');
    const adapter = this.options.createGmailAdapter({ userId, tokens: this.options.gmailTokens.forConnection(userId, record.id, refreshToken) });
    this.personalCache.set(key, { credentialId: record.id, adapter });
    return adapter;
  }

  /** Only the member's own active connection; at execution, credentialId match and allowedCalendars subset match. */
  private async mycalendarAdapter(context?: AdapterContext): Promise<AdapterExecutor> {
    const userId = context?.userId;
    if (!userId) throw mycalendarError('AUTH_ERROR', 'Google Calendar cá nhân chỉ dùng được với kết nối của chính người dùng.');
    const record = await this.credentialRepo.getPersonalCredentials('mycalendar', userId);
    if (!record || record.status !== 'active') throw mycalendarError('AUTH_ERROR', 'Google Calendar chưa được kết nối hoặc cần kết nối lại.');
    if (
      this.options.mycalendarOAuthClientId &&
      !hasGoogleCredentialOrigin(record.config, this.encryptionKey, this.options.mycalendarOAuthClientId)
    ) {
      throw mycalendarError('AUTH_ERROR', 'Google Calendar cần được kết nối lại.');
    }

    let config: any;
    try {
      config = decryptCredentials(record.config, this.encryptionKey);
    } catch {
      throw mycalendarError('AUTH_ERROR', 'Google Calendar cần được kết nối lại.');
    }

    const allowedCalendars: string[] = Array.isArray(config.allowedScope?.calendars)
      ? config.allowedScope.calendars
      : Array.isArray(config.selectedCalendars)
        ? config.selectedCalendars.map((c: any) => c.id)
        : [];
    if (!allowedCalendars.length) {
      throw mycalendarError('AUTH_ERROR', 'Bạn chưa chọn lịch Google Calendar được phép sử dụng.');
    }

    if (context?.phase === 'execution') {
      const previewed = context.connections?.mycalendar;
      if (!previewed || !previewed.credentialId || record.id !== previewed.credentialId ||
          (previewed.email && config.email !== previewed.email)) {
        throw mycalendarError('AUTH_ERROR', 'Kết nối hoặc phạm vi lịch Google Calendar đã thay đổi, hãy lập lại kế hoạch.');
      }
      const currentSet = new Set(allowedCalendars);
      if (!Array.isArray(previewed.allowedCalendars) || !previewed.allowedCalendars.every((id) => currentSet.has(id))) {
        throw mycalendarError('AUTH_ERROR', 'Kết nối hoặc phạm vi lịch Google Calendar đã thay đổi, hãy lập lại kế hoạch.');
      }
    }

    const key = `mycalendar:${userId}`;
    const scopeKey = [...allowedCalendars].sort().join(',');
    const cached = this.personalCache.get(key);
    if (cached?.credentialId === record.id && cached.scopeKey === scopeKey) return cached.adapter;

    if (!this.options.createMyCalendarAdapter || !this.options.mycalendarTokens) {
      throw mycalendarError('VALIDATION', 'Google Calendar chưa sẵn sàng trên máy chủ này.');
    }

    const refreshToken = config.refreshToken;
    if (typeof refreshToken !== 'string' || !refreshToken) {
      throw mycalendarError('AUTH_ERROR', 'Google Calendar cần được kết nối lại.');
    }

    const adapter = this.options.createMyCalendarAdapter({
      userId,
      tokens: this.options.mycalendarTokens.forConnection(userId, record.id, refreshToken),
      allowedScope: { calendars: allowedCalendars },
    });
    this.personalCache.set(key, { credentialId: record.id, adapter, scopeKey });
    return adapter;
  }

  /** Only the member's own active connection; at execution, credentialId match and allowedSpreadsheets subset match. */
  private async mysheetsAdapter(context?: AdapterContext): Promise<AdapterExecutor> {
    const userId = context?.userId;
    if (!userId) throw mysheetsError('AUTH_ERROR', 'Google Sheets cá nhân chỉ dùng được với kết nối của chính người dùng.');
    const record = await this.credentialRepo.getPersonalCredentials('mysheets', userId);
    if (!record || record.status !== 'active') throw mysheetsError('AUTH_ERROR', 'Google Sheets chưa được kết nối hoặc cần kết nối lại.');
    if (
      this.options.mysheetsOAuthClientId &&
      !hasGoogleCredentialOrigin(record.config, this.encryptionKey, this.options.mysheetsOAuthClientId)
    ) {
      throw mysheetsError('AUTH_ERROR', 'Google Sheets cần được kết nối lại.');
    }

    let config: any;
    try {
      config = decryptCredentials(record.config, this.encryptionKey);
    } catch {
      throw mysheetsError('AUTH_ERROR', 'Google Sheets cần được kết nối lại.');
    }

    const allowedSpreadsheets: string[] = Array.isArray(config.allowedScope?.spreadsheets)
      ? config.allowedScope.spreadsheets
      : Array.isArray(config.selectedSpreadsheets)
        ? config.selectedSpreadsheets.map((s: any) => s.id)
        : [];

    if (context?.phase === 'execution') {
      const previewed = context.connections?.mysheets;
      if (
        !previewed ||
        !previewed.credentialId ||
        record.id !== previewed.credentialId ||
        (previewed.email && config.email !== previewed.email)
      ) {
        throw mysheetsError('AUTH_ERROR', 'Kết nối hoặc danh sách bảng tính đã đổi, hãy lập lại kế hoạch.');
      }
      const currentSet = new Set(allowedSpreadsheets);
      if (!Array.isArray(previewed.allowedSpreadsheets) || !previewed.allowedSpreadsheets.every((id) => currentSet.has(id))) {
        throw mysheetsError('AUTH_ERROR', 'Kết nối hoặc danh sách bảng tính đã đổi, hãy lập lại kế hoạch.');
      }
    }

    const key = `mysheets:${userId}`;
    const scopeKey = [...allowedSpreadsheets].sort().join(',');
    const cached = this.personalCache.get(key);
    if (cached?.credentialId === record.id && cached.scopeKey === scopeKey) return cached.adapter;

    if (!this.options.createMySheetsAdapter || !this.options.mysheetsTokens) {
      throw mysheetsError('VALIDATION', 'Google Sheets chưa sẵn sàng trên máy chủ này.');
    }

    const refreshToken = config.refreshToken;
    if (typeof refreshToken !== 'string' || !refreshToken) {
      throw mysheetsError('AUTH_ERROR', 'Google Sheets cần được kết nối lại.');
    }

    const adapter = this.options.createMySheetsAdapter({
      userId,
      tokens: this.options.mysheetsTokens.forConnection(userId, record.id, refreshToken),
      allowedScope: { spreadsheets: allowedSpreadsheets },
      ...(this.options.sheetsAppendLeaseStore
        ? { appendLeaseStore: this.options.sheetsAppendLeaseStore }
        : {}),
    });
    this.personalCache.set(key, { credentialId: record.id, adapter, scopeKey });
    return adapter;
  }

  /** Only the member's own active connection; at execution, credentialId match, team scope match and live membership match. */
  private async trelloAdapter(context?: AdapterContext): Promise<AdapterExecutor> {
    const userId = context?.userId;
    if (!userId) throw trelloError('AUTH_ERROR', 'Trello cá nhân chỉ dùng được với kết nối của chính người dùng.');
    const record = await this.credentialRepo.getPersonalCredentials('trello', userId);
    if (!record || record.status !== 'active') throw trelloError('AUTH_ERROR', 'Trello chưa được kết nối hoặc cần kết nối lại.');

    if (context?.phase === 'execution') {
      const previewed = context.connections?.trello;
      if (!previewed || !previewed.credentialId || record.id !== previewed.credentialId) {
        throw trelloError('AUTH_ERROR', 'Kết nối Trello đã thay đổi, hãy lập lại kế hoạch.');
      }
    }

    if (context?.workspaceMode === 'organization' && (!context.workspaceId || !String(context.workspaceId).trim())) {
      throw trelloError('AUTH_ERROR', 'Không gian làm việc Tổ chức không hợp lệ.');
    }
    const scopeId =
      context?.workspaceMode === 'personal' && context.userId
        ? `personal:${context.userId}`
        : context?.workspaceMode === 'organization' && context.workspaceId
          ? context.workspaceId
          : 'default';
    let scope = this.options.trelloTeamRepo
      ? scopeId === 'default'
        ? await this.options.trelloTeamRepo.get(`personal:${userId}`)
        : await this.options.trelloTeamRepo.get(scopeId)
      : null;
    if (scopeId === 'default' && (!scope || !scope.boards || scope.boards.length === 0) && this.options.trelloTeamRepo) {
      scope = await this.options.trelloTeamRepo.get('default');
    }
    if (!scope || !scope.boards || scope.boards.length === 0) {
      throw trelloError('AUTH_ERROR', 'Quản trị chưa chọn bảng Trello.');
    }

    const currentTeamBoardIds = new Set<string>(scope.boards.map((b: any) => String(b.boardId)));
    if (context?.phase === 'execution') {
      const previewed = context.connections?.trello;
      if (previewed) {
        const inTeamScope = previewed.boardIds.filter((id: string) => currentTeamBoardIds.has(id));
        if (inTeamScope.length === 0) {
          throw trelloError('AUTH_ERROR', 'Bảng Trello trong kế hoạch đã bị bỏ khỏi phạm vi nhóm.');
        }
      }
    }

    let refreshToken: string | undefined;
    try {
      const config = decryptCredentials(record.config, this.encryptionKey);
      refreshToken = config.refreshToken;
    } catch {
      throw trelloError('AUTH_ERROR', 'Trello cần được kết nối lại.');
    }

    if (!refreshToken) {
      throw trelloError('AUTH_ERROR', 'Trello cần được kết nối lại.');
    }

    if (!this.options.trelloTokens) {
      throw trelloError('VALIDATION', 'Trello chưa sẵn sàng trên máy chủ này.');
    }

    const provider = this.options.trelloTokens.forConnection(userId, record.id, refreshToken);
    const accessToken = await provider.getAccessToken({ signal: trelloSignal(10_000, context?.signal) });
    let liveMemberBoardIds = currentTeamBoardIds;
    if (this.options.trelloOAuthClient) {
      const callerBoards = await this.options.trelloOAuthClient.boards(
        accessToken,
        scope.workspaceId,
        trelloSignal(10_000, context?.signal)
      );
      liveMemberBoardIds = new Set<string>(callerBoards.filter((b: any) => b.member === true).map((b: any) => String(b.id)));
    }

    const previewedBoardIds: string[] = (context?.connections?.trello?.boardIds ?? Array.from(currentTeamBoardIds)) as string[];
    const allowedBoardIds: string[] = previewedBoardIds.filter(
      (id: string) => currentTeamBoardIds.has(id) && liveMemberBoardIds.has(id)
    );

    if (allowedBoardIds.length === 0) {
      if (context?.phase === 'execution') {
        throw trelloError('AUTH_ERROR', 'Bạn không còn là thành viên của bảng Trello trong kế hoạch.');
      }
      throw trelloError('AUTH_ERROR', 'Không có bảng Trello nào hợp lệ để thực thi.');
    }

    if (this.options.createTrelloAdapter) {
      return this.options.createTrelloAdapter({ userId, accessToken, allowedBoardIds });
    }

    return new TrelloAdapter({
      credentials: { accessToken },
      allowedBoardIds,
      baseUrl: this.options.trelloApiBaseUrl,
    });
  }

  /** Only the member's own active connection; at execution, credentialId match, team scope match and live repo access match. */
  private async githubAdapter(context?: AdapterContext): Promise<AdapterExecutor> {
    const userId = context?.userId;
    if (!userId) throw githubError('AUTH_ERROR', 'GitHub cá nhân chỉ dùng được với kết nối của chính người dùng.');
    const record = await this.credentialRepo.getPersonalCredentials('github', userId);
    if (!record || record.status !== 'active') throw githubError('AUTH_ERROR', 'GitHub chưa được kết nối hoặc cần kết nối lại.');

    if (context?.phase === 'execution') {
      const previewed = context.connections?.github;
      if (!previewed || !previewed.credentialId || record.id !== previewed.credentialId) {
        throw githubError('AUTH_ERROR', 'Kết nối GitHub đã thay đổi, hãy lập lại kế hoạch.');
      }
    }

    const scopeId =
      context?.workspaceMode === 'organization'
        ? context.workspaceId ?? undefined
        : context?.userId
          ? `personal:${context.userId}`
          : undefined;
    const scope = this.options.githubTeamRepo && scopeId ? await this.options.githubTeamRepo.get(scopeId) : null;
    if (!scope || !scope.repos || scope.repos.length === 0) {
      throw githubError('AUTH_ERROR', 'Quản trị chưa chọn repository GitHub.');
    }

    const currentTeamRepos = new Set<string>(scope.repos.map((r: any) => String(r.fullName).toLowerCase()));
    const canonicalTeamRepo = new Map<string, string>(
      scope.repos.map((r: any) => [String(r.fullName).toLowerCase(), String(r.fullName)]),
    );
    if (context?.phase === 'execution') {
      const previewed = context.connections?.github;
      if (previewed) {
        const inTeamScope = previewed.repos.filter((r: string) => currentTeamRepos.has(r.toLowerCase()));
        if (
          inTeamScope.length === 0 ||
          (typeof context.repo === 'string' && !currentTeamRepos.has(context.repo.toLowerCase()))
        ) {
          throw githubError('AUTH_ERROR', 'Repository GitHub trong kế hoạch đã bị bỏ khỏi phạm vi nhóm.');
        }
      }
    }

    let accessTokenStored: string | undefined;
    let refreshToken: string | undefined;
    try {
      const config = decryptCredentials(record.config, this.encryptionKey);
      accessTokenStored = config.accessToken;
      refreshToken = typeof config.refreshToken === 'string' ? config.refreshToken : undefined;
    } catch {
      throw githubError('AUTH_ERROR', 'GitHub cần được kết nối lại.');
    }

    if (!accessTokenStored) {
      throw githubError('AUTH_ERROR', 'GitHub cần được kết nối lại.');
    }

    if (!this.options.githubTokens) {
      throw githubError('VALIDATION', 'GitHub chưa sẵn sàng trên máy chủ này.');
    }

    const provider = this.options.githubTokens.forConnection(userId, record.id, {
      accessToken: accessTokenStored,
      refreshToken,
    });
    const accessToken = await provider.getAccessToken();

    let liveMemberRepos: Set<string> = currentTeamRepos;
    if (this.options.githubOAuthClient) {
      const fetchRepos = (this.options.githubOAuthClient as any).repos ?? (this.options.githubOAuthClient as any).repositories;
      const callerRepos: any[] = await fetchRepos.call(
        this.options.githubOAuthClient,
        accessToken,
        AbortSignal.timeout(10_000),
      );
      liveMemberRepos = new Set<string>(
        callerRepos
          .filter((r: any) => r.member !== false)
          .map((r: any) => String(r.fullName).toLowerCase()),
      );
    }

    const previewedRepos: string[] = (
      context?.connections?.github?.repos ?? scope.repos.map((r: any) => String(r.fullName))
    ) as string[];
    const allowedRepos: string[] = previewedRepos
      .filter((r: string) => currentTeamRepos.has(r.toLowerCase()) && liveMemberRepos.has(r.toLowerCase()))
      .map((r: string) => canonicalTeamRepo.get(r.toLowerCase()) ?? r);

    if (
      allowedRepos.length === 0 ||
      (context?.phase === 'execution' &&
        typeof context.repo === 'string' &&
        !liveMemberRepos.has(context.repo.toLowerCase()))
    ) {
      if (context?.phase === 'execution') {
        throw githubError('AUTH_ERROR', 'Bạn không còn quyền truy cập repository GitHub trong kế hoạch.');
      }
      throw githubError('AUTH_ERROR', 'Không có repository GitHub nào hợp lệ để thực thi.');
    }

    if (this.options.createGitHubAdapter) {
      return this.options.createGitHubAdapter({ userId, accessToken, allowedRepos });
    }

    return new GitHubAdapter({
      credentials: { token: accessToken },
      allowedScope: { repos: allowedRepos },
      baseUrl: this.options.githubApiBaseUrl,
    });
  }

  /** Only the member's own active connection; at execution, credentialId match, selectedChats match and live group membership match. */
  private async telegramAdapter(context?: AdapterContext): Promise<AdapterExecutor> {
    const userId = context?.userId;
    if (!userId) throw telegramError('AUTH_ERROR', 'Telegram cá nhân chỉ dùng được với kết nối của chính người dùng.');
    const record = await this.credentialRepo.getPersonalCredentials('telegram', userId);
    if (!record || record.status !== 'active') {
      throw telegramError('AUTH_ERROR', 'Telegram chưa được kết nối hoặc cần kết nối lại.');
    }

    if (context?.phase === 'execution') {
      const previewed = context.connections?.telegram;
      if (!previewed || record.id !== previewed.credentialId) {
        throw telegramError('AUTH_ERROR', 'Kết nối Telegram đã thay đổi, hãy lập lại kế hoạch.');
      }
    }

    let telegramUserId: string | undefined;
    let selectedChats: Array<{ id: string; title: string; type: string }> = [];
    try {
      const config = decryptCredentials(record.config, this.encryptionKey);
      telegramUserId = typeof config.telegramUserId === 'string' && config.telegramUserId.trim()
        ? normalizeTelegramChatId(config.telegramUserId.trim())
        : undefined;
      if (Array.isArray(config.selectedChats)) {
        selectedChats = config.selectedChats
          .filter(
            (c: any) =>
              c &&
              typeof c.chatId === 'string' &&
              TELEGRAM_CHAT_ID_PATTERN.test(c.chatId.trim()) &&
              typeof c.title === 'string' &&
              c.title.trim(),
          )
          .map((c: any) => ({
            id: normalizeTelegramChatId(c.chatId),
            title: c.title.trim(),
            type: String(c.type || (c.chatId.startsWith('-') ? 'supergroup' : 'private')),
          }));
      }
    } catch {
      throw telegramError('AUTH_ERROR', 'Telegram cần được kết nối lại.');
    }

    if (!telegramUserId || selectedChats.length === 0) {
      throw telegramError('AUTH_ERROR', 'Bạn chưa chọn cuộc trò chuyện Telegram được phép sử dụng.');
    }

    const currentChatMap = new Map(selectedChats.map((c) => [c.id, c]));
    const targetIds = context?.phase === 'execution' && context.connections?.telegram?.chatIds
      ? context.connections.telegram.chatIds.map((id) => normalizeTelegramChatId(id))
      : [...currentChatMap.keys()];

    if (context?.phase === 'execution') {
      if (targetIds.length === 0 || !targetIds.every((id) => currentChatMap.has(id))) {
        throw telegramError('AUTH_ERROR', 'Cuộc trò chuyện Telegram trong kế hoạch đã bị bỏ khỏi phạm vi đã chọn.');
      }
    }

    const allowedChats: string[] = [];
    for (const id of targetIds) {
      const chat = currentChatMap.get(id);
      if (!chat) continue;
      if (chat.type === 'private' || id === telegramUserId) {
        if (id === telegramUserId) allowedChats.push(id);
        continue;
      }
      if (this.options.telegramBotClient) {
        const isMember = await this.options.telegramBotClient.getChatMember(
          id,
          telegramUserId,
          AbortSignal.timeout(10_000),
        ).catch((error: unknown) => {
          if (error instanceof TelegramBotError && error.status === 429) {
            throw new StepError({
              category: 'RATE_LIMIT',
              statusCode: 429,
              message: 'Telegram tạm thời giới hạn tần suất kiểm tra nhóm.',
              details: { requestSent: false },
            });
          }
          throw error;
        });
        if (!isMember) {
          if (context?.phase === 'execution') {
            throw telegramError('AUTH_ERROR', 'Bạn không còn là thành viên của nhóm Telegram trong kế hoạch.');
          }
          continue;
        }
      }
      allowedChats.push(id);
    }

    if (allowedChats.length === 0) {
      if (context?.phase === 'execution') {
        throw telegramError('AUTH_ERROR', 'Bạn không còn là thành viên của nhóm Telegram trong kế hoạch.');
      }
      throw telegramError('AUTH_ERROR', 'Không có cuộc trò chuyện Telegram nào hợp lệ để thực thi.');
    }

    if (this.options.createTelegramAdapter) {
      return this.options.createTelegramAdapter({
        userId,
        telegramUserId,
        allowedChats,
        knownChats: selectedChats,
      });
    }

    if (!this.options.telegramBot?.botToken) {
      throw telegramError('VALIDATION', 'Telegram chưa sẵn sàng trên máy chủ này.');
    }

    const botClient = this.options.telegramBotClient;
    const messageStore = this.options.telegramMessageStore;
    const messageSource =
      botClient?.pollUpdates && botClient.botKey && messageStore
        ? async (chatId: string, limit: number, signal?: AbortSignal, matches?: TelegramMessageFilter) => {
            try {
              await botClient.pollUpdates!(signal ?? AbortSignal.timeout(10_000));
            } catch (err) {
              if (err instanceof TelegramBotError) {
                const category =
                  err.kind === 'unauthorized' ? 'AUTH_ERROR' : err.kind === 'network' ? 'NETWORK' : 'SERVER_ERROR';
                throw new StepError({ category, statusCode: err.status, message: 'Không thể đồng bộ tin nhắn Telegram.', retryable: false });
              }
              throw err;
            }
            signal?.throwIfAborted();
            return messageStore.list(botClient.botKey!, chatId, limit, new Date(), matches, signal);
          }
        : undefined;

    return new TelegramAdapter({
      credentials: { botToken: this.options.telegramBot.botToken },
      baseUrl: this.options.telegramBot.apiBaseUrl,
      telegramUserId,
      allowedScope: { chats: allowedChats },
      knownChats: selectedChats,
      messageSource,
      fetchFn: this.options.serviceFetchFn,
    });
  }

  /** Only the member's own active Notion OAuth connection; at execution, credentialId, identityVersion, and databaseIds subset match. */
  private async notionAdapter(context?: AdapterContext): Promise<AdapterExecutor> {
    const userId = context?.userId;
    if (!userId) throw notionError('AUTH_ERROR', 'Notion cá nhân chỉ dùng được với kết nối của chính người dùng.');
    if (!this.options.notionRepo) throw notionError('VALIDATION', 'Notion chưa sẵn sàng trên máy chủ này.');

    const previewed = context?.phase === 'execution' ? context.connections?.notion : undefined;
    const row = await this.options.notionRepo.getActive(userId, previewed?.credentialId);
    if (!row || row.status !== 'active' || !row.config) {
      throw notionError('AUTH_ERROR', 'Notion chưa được kết nối hoặc cần kết nối lại.');
    }

    if (!Array.isArray(row.allowed_databases) || row.allowed_databases.length === 0) {
      throw notionError('AUTH_ERROR', 'Bạn chưa chọn database Notion được phép sử dụng.');
    }

    if (context?.phase === 'execution') {
      if (
        !previewed ||
        row.id !== previewed.credentialId ||
        row.identity_version !== previewed.identityVersion
      ) {
        throw notionError('AUTH_ERROR', 'Kết nối hoặc phạm vi database Notion đã thay đổi, hãy lập lại kế hoạch.');
      }
      const currentSet = new Set(row.allowed_databases);
      if (
        !Array.isArray(previewed.databaseIds) ||
        previewed.databaseIds.length === 0 ||
        !previewed.databaseIds.every((id) => currentSet.has(id))
      ) {
        throw notionError('AUTH_ERROR', 'Kết nối hoặc phạm vi database Notion đã thay đổi, hãy lập lại kế hoạch.');
      }
    }

    const allowedDatabases =
      context?.phase === 'execution' && previewed?.databaseIds
        ? [...previewed.databaseIds]
        : [...row.allowed_databases];
    const knownDatabases = Array.isArray(row.selected_databases) ? row.selected_databases : [];

    if (this.options.createNotionAdapter) {
      return this.options.createNotionAdapter({
        userId,
        allowedDatabases,
        knownDatabases,
      });
    }

    const key = `notion:${userId}`;
    const scopeKey = `${row.identity_version}:${[...allowedDatabases].sort().join(',')}`;
    const cached = this.personalCache.get(key);
    if (cached?.credentialId === row.id && cached.scopeKey === scopeKey) {
      return cached.adapter;
    }

    const adapter: AdapterExecutor = {
      execute: async (tool: string, args: Record<string, any>, execContext?: any) => {
        if (this.options.notionTokens) {
          return this.options.notionTokens.execute(
            userId,
            row.id,
            row.identity_version,
            async (accessToken) => {
              const liveAdapter = new NotionAdapter({
                credentials: { token: accessToken },
                allowedScope: { databases: allowedDatabases },
                apiBaseUrl: this.options.notionApiBaseUrl,
                fetchFn: this.options.serviceFetchFn,
              });
              try {
                return await liveAdapter.execute(tool, args, execContext);
              } catch (err: any) {
                if (
                  err instanceof StepError &&
                  err.category === 'AUTH_ERROR' &&
                  (err.statusCode === 401 || /HTTP 401\b/i.test(err.message))
                ) {
                  throw new NotionOAuthError(err.message, true);
                }
                throw err;
              }
            },
          );
        }
        const cfg = decryptCredentials(row.config!, this.encryptionKey);
        const liveAdapter = new NotionAdapter({
          credentials: { token: cfg.accessToken },
          allowedScope: { databases: allowedDatabases },
          apiBaseUrl: this.options.notionApiBaseUrl,
          fetchFn: this.options.serviceFetchFn,
        });
        return liveAdapter.execute(tool, args, execContext);
      },
    };

    this.personalCache.set(key, { credentialId: row.id, adapter, scopeKey });
    return adapter;
  }

  private async myjiraAdapter(context?: AdapterContext): Promise<AdapterExecutor> {
    const userId = context?.userId;
    if (!userId) throw myjiraError('AUTH_ERROR', 'Jira cá nhân chỉ dùng được với kết nối của chính người dùng.');

    const workspaceId = context?.workspaceId;
    if (!workspaceId) throw myjiraError('AUTH_ERROR', 'Jira cá nhân yêu cầu không gian làm việc.');

    const bound = context?.connections?.myjira;
    const digestBinding = context?.jiraDigestBinding;
    if (
      digestBinding &&
      (bound || context.phase !== 'execution' || context.workspaceMode !== 'organization' ||
        !digestBinding.grantId || !digestBinding.atlassianAccountId)
    ) {
      throw myjiraError('AUTH_ERROR', 'Kết nối Jira của bản tin không hợp lệ.');
    }
    if (context.phase === 'execution') {
      if (!bound && !digestBinding) {
        throw myjiraError('AUTH_ERROR', 'Kế hoạch không có kết nối Jira cá nhân được gắn kết.');
      }
      if (bound && bound.atiUserId !== userId) {
        throw myjiraError('AUTH_ERROR', 'Người thực thi không khớp với kết nối Jira được duyệt.');
      }
      if (bound && bound.workspaceId !== workspaceId) {
        throw myjiraError('AUTH_ERROR', 'Không gian làm việc không khớp với kết nối Jira được duyệt.');
      }
    }

    let capabilities: WorkspaceJiraCapabilitiesResponse;
    if (this.options.jiraWorkspaceRepo) {
      capabilities = await this.options.jiraWorkspaceRepo.getCapabilities(workspaceId, userId);
    } else {
      capabilities = { workspaceId, sites: [] };
    }

    const adapterConfig: PersonalJiraAdapterConfig = {
      userId,
      workspaceId,
      capabilities,
      tokens: this.options.jiraTokens ?? { getAccessToken: async () => '' },
      apiBaseUrl: this.options.jiraApiBaseUrl,
      fetchFn: this.options.serviceFetchFn,
    };
    const createAdapter = this.options.createPersonalJiraAdapter ?? createPersonalJiraAdapter;
    const baseAdapter = digestBinding ? null : createAdapter(adapterConfig);

    return {
      execute: async (tool: string, args: Record<string, any>, callOpts?: any) => {
        if (!isMyJiraTool(tool)) {
          throw myjiraError(
            'VALIDATION',
            `Unsupported Jira tool '${tool}'.`
          );
        }
        if (digestBinding && tool !== 'myjira.search_issues') {
          throw myjiraError('VALIDATION', 'Bản tin Jira chỉ hỗ trợ đọc issue trong dự án đã duyệt.');
        }
        if (!this.options.jiraDispatchGuard) {
          throw myjiraError('AUTH_ERROR', 'JIRA_DISPATCH_GUARD_REQUIRED: Missing Jira dispatch guard.');
        }

        if (tool === 'myjira.list_sites' && baseAdapter) {
          let currentCapabilities = capabilities;
          if (this.options.jiraWorkspaceRepo) {
            currentCapabilities = await this.options.jiraWorkspaceRepo.getCapabilities(workspaceId, userId);
          }

          const leaseManager = this.options.jiraLeaseManager ?? this.options.jiraDispatchGuard.leaseManager;
          const allSourceRefs: any[] = [];
          const siteLeaseMap = new Map<string, { lease: any; siteSourceRef: any }>();
          let primaryLeaseId: string | undefined;

          // Verify authority and acquire lease for candidate sites BEFORE invoking baseAdapter
          if (leaseManager && currentCapabilities.sites && currentCapabilities.sites.length > 0) {
            try {
              for (const site of currentCapabilities.sites) {
                const lease = await leaseManager.acquireLease({
                  userId,
                  workspaceId,
                  cloudId: site.cloudId,
                  ttlMs: callOpts?.timeoutMs ?? 15000,
                  signal: callOpts?.signal,
                });
                if (!primaryLeaseId) {
                  primaryLeaseId = lease.leaseId;
                }
                const workspaceVersion = (lease as any).workspaceVersion ?? bound?.workspaceVersion ?? (currentCapabilities as any)?.workspaceVersion ?? 1;
                const sitePolicyVersion = (lease as any).sitePolicyVersion ?? (site as any)?.policyVersion ?? 1;
                const siteSourceRef: JiraSourceRef = {
                  binding: {
                    atiUserId: userId,
                    jiraAccountId: lease.binding.jiraAccountId,
                    atlassianAccountId: lease.binding.atlassianAccountId,
                    workspaceId,
                    membershipVersion: lease.binding.membershipVersion,
                    grantId: lease.binding.grantId,
                    identityVersion: lease.binding.identityVersion,
                  },
                  workspaceId,
                  workspaceVersion,
                  siteId: site.siteId ?? (lease as any).siteId,
                  cloudId: site.cloudId,
                  sitePolicyVersion,
                  resourceType: 'site',
                  providerResourceId: site.cloudId,
                  revision: String(sitePolicyVersion),
                };
                validateJiraSourceRef(siteSourceRef);
                siteLeaseMap.set(site.siteId, { lease, siteSourceRef });
                allSourceRefs.push(siteSourceRef);
              }
            } catch (acquireErr) {
              if (typeof (leaseManager as any).releaseLease === 'function') {
                for (const { lease } of siteLeaseMap.values()) {
                  await (leaseManager as any).releaseLease(lease.leaseId).catch(() => {});
                }
              }
              throw acquireErr;
            }
          }

          // Execute baseAdapter now that authority has been verified in PostgreSQL
          let rawOutput: any;
          try {
            rawOutput = await baseAdapter.execute(tool, args, callOpts);
          } catch (execErr) {
            if (leaseManager && typeof (leaseManager as any).releaseLease === 'function') {
              for (const { lease } of siteLeaseMap.values()) {
                await (leaseManager as any).releaseLease(lease.leaseId).catch(() => {});
              }
            }
            throw execErr;
          }

          const keepPlanningLeases = context?.phase === 'planning';
          const deferredPrimary = Boolean(primaryLeaseId && context?.stepLeaseMap && callOpts?.stepId);
          if (!keepPlanningLeases && leaseManager && typeof (leaseManager as any).releaseLease === 'function') {
            for (const { lease } of siteLeaseMap.values()) {
              if (!deferredPrimary || lease.leaseId !== primaryLeaseId) {
                await (leaseManager as any).releaseLease(lease.leaseId).catch(() => {});
              }
            }
          }

          let list = Array.isArray(rawOutput) ? rawOutput : [];
          if (this.options.jiraWorkspaceRepo && currentCapabilities.sites) {
            const activeCloudIds = new Set(currentCapabilities.sites.map((s: any) => s.cloudId));
            list = list.filter((item: any) => activeCloudIds.has(item.cloudId));
          }

          if (leaseManager && siteLeaseMap.size > 0) {
            for (const siteItem of list) {
              const matched = siteLeaseMap.get(siteItem.siteId);
              if (matched) {
                Object.defineProperty(siteItem, '_leaseId', { value: matched.lease.leaseId, writable: true, configurable: true, enumerable: false });
                Object.defineProperty(siteItem, '_sourceRef', { value: matched.siteSourceRef, writable: true, configurable: true, enumerable: true });
                Object.defineProperty(siteItem, '_sourceRefs', { value: [matched.siteSourceRef], writable: true, configurable: true, enumerable: true });
              }
            }
          }

          if (context?.gatheredSourceRefs) {
            context.gatheredSourceRefs.push(...allSourceRefs);
          }

          if (primaryLeaseId && context?.stepLeaseMap && callOpts?.stepId) {
            context.stepLeaseMap.set(callOpts.stepId, primaryLeaseId);
          }

          if (allSourceRefs.length > 0) {
            Object.defineProperty(list, '_sourceRefs', { value: allSourceRefs, writable: true, configurable: true, enumerable: false });
            Object.defineProperty(list, '_sourceRef', { value: allSourceRefs[0], writable: true, configurable: true, enumerable: false });
            if (primaryLeaseId) {
              Object.defineProperty(list, '_leaseId', { value: primaryLeaseId, writable: true, configurable: true, enumerable: false });
            }
          }

          return list;
        }

        const stepId = callOpts?.stepId;
        const siteStep = stepId ? context?.connections?.myjira?.siteSteps?.[stepId] : undefined;
        const targetSiteId = (args?.siteId as string) || siteStep?.siteId || (capabilities.sites?.length === 1 ? capabilities.sites[0]!.siteId : undefined);
        const targetSite = targetSiteId
          ? capabilities.sites?.find((s: any) => s.siteId === targetSiteId)
          : (args?.cloudId ? capabilities.sites?.find((s: any) => s.cloudId === args.cloudId) : undefined);
        const resolvedSiteId = targetSiteId || targetSite?.siteId;
        const cloudId = targetSite?.cloudId || siteStep?.cloudId;
        if (!resolvedSiteId || !cloudId) {
          throw new StepError({ category: 'VALIDATION', message: 'Missing target site for Jira dispatch' });
        }

        let projectId = siteStep?.projectId;
        let projectPolicyVersion = siteStep?.projectPolicyVersion;
        const resolvedProjectKey =
          (typeof args?.projectKey === 'string' && args.projectKey.trim() ? args.projectKey.trim() : undefined) ||
          (typeof args?.issueKey === 'string' && args.issueKey.trim() ? args.issueKey.trim().split('-')[0] : undefined);
        if (!projectId && resolvedProjectKey && targetSite) {
          const proj = targetSite.projects?.find((p: any) => p.key === resolvedProjectKey);
          if (proj) {
            projectId = proj.id;
            if (!projectPolicyVersion && (proj as any).policyVersion) {
              projectPolicyVersion = (proj as any).policyVersion;
            }
          }
        }
        if (digestBinding && (!args?.siteId || !args?.projectKey || !projectId)) {
          throw myjiraError('AUTH_ERROR', 'Dự án Jira trong bản tin không còn trong phạm vi cho phép.');
        }

        const scope: DispatchScope = {
          userId,
          workspaceId,
          siteId: resolvedSiteId,
          cloudId,
          sitePolicyVersion: siteStep?.sitePolicyVersion ?? (targetSite as any)?.policyVersion ?? 1,
          projectId,
          projectPolicyVersion,
          expectedGrantId: bound?.grantId ?? digestBinding?.grantId,
          expectedAccountId: bound?.jiraAccountId,
          expectedAtlassianAccountId: bound?.atlassianAccountId ?? digestBinding?.atlassianAccountId,
          expectedMembershipVersion: bound?.membershipVersion,
          expectedIdentityVersion: bound?.identityVersion,
          expectedWorkspaceVersion: bound?.workspaceVersion,
        };

        const effectCatalog: ReadonlyMap<string, ToolDefinition> = callOpts?.catalog ?? MYJIRA_TOOL_CATALOG;
        const isWrite = classifyEffect(tool, effectCatalog) === 'write';
        const timeoutMs = callOpts?.timeoutMs ?? (isWrite ? 30000 : 15000);

        const dispatchGuard = this.options.jiraDispatchGuard;
        const digestDeadline = digestBinding ? AbortSignal.timeout(timeoutMs) : undefined;
        const callSignal = digestDeadline && callOpts?.signal
          ? AbortSignal.any([digestDeadline, callOpts.signal])
          : digestDeadline ?? callOpts?.signal;
        const dispatch = (forceRefreshToken = false) => dispatchGuard.executeGuardedDispatch(
          scope,
          {
            isWrite,
            timeoutMs,
            signal: callSignal,
            verifier: this.options.jiraNativeVerifier,
            tool,
            deferRelease: Boolean(context?.connections?.myjira),
            ...(digestBinding ? { digestRead: { forceRefreshToken } } : {}),
          },
          async (token, signal) => {
            // Scheduled reads use the token acquired by the guard before it locks the approved grant.
            const adapter = baseAdapter ?? createAdapter({
              ...adapterConfig,
              tokens: {
                getAccessToken: async (request) => {
                  if (typeof request === 'object' && request?.forceRefresh) {
                    throw new StepError({
                      category: 'AUTH_ERROR',
                      statusCode: 401,
                      message: 'Jira rejected the access token for the approved digest.',
                      details: { jiraDigestTokenRefreshRequired: true },
                    });
                  }
                  return token;
                },
              },
            });
            return adapter.execute(tool, args, { ...callOpts, signal });
          }
        );
        const rawOutput = await dispatch().catch((error: unknown) => {
          if (digestBinding && error instanceof StepError && error.details?.jiraDigestTokenRefreshRequired) {
            // Reacquire the approved identity and refresh before taking dispatch locks again.
            return dispatch(true);
          }
          throw error;
        });

        const leaseId = (rawOutput as any)?._leaseId;
        if (leaseId && context?.stepLeaseMap && callOpts?.stepId) {
          context.stepLeaseMap.set(callOpts.stepId, leaseId);
        }

        const leaseBinding = (rawOutput as any)?._leaseBinding;
        const effectiveBinding = bound ?? leaseBinding;

        const sourceRef = {
          binding: {
            atiUserId: userId,
            jiraAccountId: effectiveBinding?.jiraAccountId ?? '',
            atlassianAccountId: effectiveBinding?.atlassianAccountId ?? '',
            workspaceId,
            membershipVersion: effectiveBinding?.membershipVersion ?? 1,
            grantId: effectiveBinding?.grantId ?? '',
            identityVersion: effectiveBinding?.identityVersion ?? 1,
          },
          workspaceId,
          workspaceVersion:
            effectiveBinding?.workspaceVersion ??
            bound?.workspaceVersion ??
            leaseBinding?.workspaceVersion ??
            (capabilities as any)?.workspaceVersion ??
            1,
          siteId: resolvedSiteId,
          cloudId,
          sitePolicyVersion:
            siteStep?.sitePolicyVersion ??
            leaseBinding?.sitePolicyVersion ??
            (targetSite as any)?.policyVersion ??
            1,
          ...(projectId
            ? {
                projectId,
                projectPolicyVersion:
                  projectPolicyVersion ??
                  leaseBinding?.projectPolicyVersion ??
                  1,
                resourceType: (tool.includes('issue') ? 'issue' : 'project') as any,
                providerResourceId: projectId,
              }
            : {
                resourceType: 'site' as any,
                providerResourceId: cloudId,
              }),
          revision: '1',
        };

        if (context?.gatheredSourceRefs) {
          context.gatheredSourceRefs.push(sourceRef);
        }

        const receipt = {
          ownerId: userId,
          workspaceId,
          siteId: resolvedSiteId,
          projectId: projectId ?? null,
          connectionLabel: `Jira (${targetSite?.name ?? resolvedSiteId})`,
          leaseId,
        };

        if (Array.isArray(rawOutput)) {
          Object.defineProperty(rawOutput, '_receipt', {
            value: receipt,
            enumerable: false,
            writable: true,
            configurable: true,
          });
          if (leaseId) {
            Object.defineProperty(rawOutput, '_leaseId', {
              value: leaseId,
              enumerable: false,
              writable: true,
              configurable: true,
            });
          }
          Object.defineProperty(rawOutput, '_sourceRefs', {
            value: [sourceRef],
            enumerable: false,
            writable: true,
            configurable: true,
          });
          for (const item of rawOutput) {
            if (item && typeof item === 'object') {
              Object.defineProperty(item, '_sourceRefs', {
                value: [sourceRef],
                enumerable: true,
                writable: true,
                configurable: true,
              });
              Object.defineProperty(item, '_sourceRef', {
                value: sourceRef,
                enumerable: true,
                writable: true,
                configurable: true,
              });
            }
          }
          return rawOutput;
        }

        if (rawOutput && typeof rawOutput === 'object') {
          const resultObj: Record<string, any> = { ...rawOutput, _receipt: receipt, _sourceRef: sourceRef, _sourceRefs: [sourceRef] };
          if (Array.isArray(resultObj.issues)) {
            resultObj.issues = resultObj.issues.map((item: unknown) =>
              item && typeof item === 'object'
                ? { ...(item as Record<string, unknown>), _sourceRef: sourceRef, _sourceRefs: [sourceRef] }
                : item,
            );
          }
          if (leaseId) {
            Object.defineProperty(resultObj, '_leaseId', {
              value: leaseId,
              enumerable: false,
              writable: true,
              configurable: true,
            });
          }
          Object.defineProperty(resultObj, '_sourceRefs', {
            value: [sourceRef],
            enumerable: false,
            writable: true,
            configurable: true,
          });
          return resultObj;
        }
        return rawOutput;
      },
    };
  }
}
