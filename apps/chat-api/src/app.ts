import {createSlackAssistantRoutes,type SlackAssistantServices} from './routes/slack-assistant.js';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import type pg from 'pg';
import { assertGooglePickerProject, assertSeparateGoogleOAuthProjects } from './config/google-oauth-projects.js';
import { createAuthRoutes } from './routes/auth/index.js';
import { createSlackConnectionRoutes, type SlackConnectionsOptions } from './routes/connections/slack.js';
import { createAccountRoutes } from './routes/auth/account.js';
import { LoginFailures } from './auth/login-failures.js';
import { createAdminUsersRoutes, type AdminUsersOptions } from './routes/auth/admin-users.js';
import { createConversationRoutes } from './routes/conversation-routes.js';
import { createStreamRoutes } from './routes/stream-routes.js';
import { createExecutionRoutes } from './routes/execution-routes.js';
import { createServicesRoutes } from './routes/services-routes.js';
import { createScheduleRoutes, isSchedulePath, type ScheduleRoutesOptions } from './routes/schedule-routes.js';
import { createAuthMiddleware } from './auth/jwt.js';
import {
  createWorkspaceContextMiddleware,
  requireExternalConnectorWorkspace,
} from './middleware/workspace-context.js';
import { createWorkspacesRouter } from './routes/workspaces-routes.js';
import { createWorkspaceRoutes } from './routes/workspace-routes.js';
import { createExternalConnectorsRouter } from './routes/external-connectors.js';
import {
  createPluginOAuthRouter,
  type NativePluginOAuthHandler,
} from './routes/connections/plugin-oauth.js';
import type { PluginOAuthEngine } from './services/plugins/oauth-engine.js';
import type { LeaseTokenManager } from './services/plugins/token-manager.js';
import type { WorkspaceRateLimitConfig } from './routes/workspace-rate-limiter.js';
import type { WorkspaceRepo } from './db/repositories/workspace-repo.js';
import type { JiraWorkspaceRepo } from './db/repositories/index.js';
import type { ExternalConnectorRepo } from './db/repositories/external-connector-repo.js';
import type { ExternalCredentialVault } from './services/external/credentials.js';
import type { ConversationRepo } from './db/repositories/conversation-repo.js';
import type { MessageRepo } from './db/repositories/message-repo.js';
import type { JiraHistorySanitizer } from './services/jira/jira-history-sanitizer.js';
import type { PlanRepo } from './db/repositories/plan-repo.js';
import type { UserRepo } from './db/repositories/user-repo.js';
import type { SessionRepo } from './db/repositories/session-repo.js';
import type { AuthUser } from './auth/jwt.js';
import type { CredentialRepo } from './db/repositories/credential-repo.js';
import type { ChatService } from './services/chat-service.js';
import type { SSEManager } from './sse/sse-manager.js';
import type { ExecutionService } from './services/execution-service.js';
import { userFacingError } from './services/user-facing-error.js';
import type { EmailSender } from './services/email/index.js';
import type { GoogleOAuthConfig } from './auth/google-oidc.js';
import type { GmailOAuthConfig, GitHubOAuthConfig, NotionOAuthConfig, TelegramBotConfig, TrelloOAuthConfig, JiraOAuthConfig } from './config/env.js';
import type { GmailConnectionRepo } from './db/repositories/gmail-connection-repo.js';
import type { NotionConnectionRepo } from './db/repositories/notion-connection-repo.js';
import { TrelloTeamRepo } from './db/repositories/trello-team-repo.js';
import { GitHubTeamRepo } from './db/repositories/github-team-repo.js';
import { TelegramTeamRepo } from './db/repositories/telegram-team-repo.js';
import { createGmailConnectionRoutes, isGmailAvailable } from './routes/connections/gmail.js';
import { createMyCalendarConnectionRoutes, isMyCalendarAvailable } from './routes/connections/mycalendar.js';
import { createMySheetsConnectionRoutes, isMySheetsAvailable } from './routes/connections/mysheets.js';
import { createTrelloConnectionRoutes, isTrelloConnectAvailable, type TrelloConnectionsOptions } from './routes/connections/trello.js';
import { createGitHubConnectionRoutes, type GitHubConnectionsOptions } from './routes/connections/github.js';
import { createTelegramConnectionRoutes, type TelegramConnectionsOptions } from './routes/connections/telegram.js';
import { createNotionConnectionRoutes, isNotionConnectAvailable, type NotionConnectionsOptions } from './routes/connections/notion.js';
import { createMyJiraConnectionRoutes, isMyJiraAvailable, type MyJiraConnectionsOptions } from './routes/connections/myjira.js';
import type {
  AddressPolicyConfig,
  GlobalRateLimiter,
  McpSessionManager,
  SafeHttpClient,
} from '@wap/tool-adapters';
import type { GoogleAuthRepo } from './db/repositories/google-auth-repo.js';
import type { GmailTokenManager } from './services/gmail/token-manager.js';
import type { SlackSourceRepo } from './db/repositories/slack-source-repo.js';
import type { SlackInvalidationService } from './services/slack/slack-invalidation-service.js';
import type { SlackInvalidationRunner } from './services/slack/slack-invalidation-runner.js';
import type { CalendarTriggerService } from './services/calendar/calendar-trigger-service.js';
import { createSlackEventsRouter, type SlackEventsRouterOptions } from './routes/slack-events.js';
import type { TrelloTokenManager } from './services/trello/token-manager.js';
import type { GitHubTokenManager } from './services/github/token-manager.js';
import { GitHubOAuthClient } from './services/github/oauth-client.js';
import type { NotionTokenManager } from './services/notion/token-manager.js';
import type { JiraTokenManager } from './services/jira/jira-token-manager.js';
import { JiraOAuthClient } from './services/jira/jira-oauth-client.js';
import type { JiraOAuthRepo } from './db/repositories/jira-oauth-repo.js';
import type { PluginRouteDeps } from '@wap/tool-schemas';
import type { PluginRegistry } from './services/plugins/registry.js';

const VALID_PLUGIN_ID = /^[a-z][a-z0-9_-]{0,63}$/;

/** Gmail as each member's own connection (GMAIL_ENABLED). Absent or disabled: the routes do not exist. */
export interface GmailAppOptions {
  enabled: boolean;
  oauth?: GmailOAuthConfig;
  repo?: GmailConnectionRepo;
  fetchFn?: typeof fetch;
  googleTimeoutMs?: number;
  revokeTimeoutMs?: number;
  onConnectionChanged?: (userId: string) => void;
}

/** MyCalendar as each member's own connection (MYCALENDAR_ENABLED). Absent or disabled: the routes do not exist. */
export interface MyCalendarAppOptions {
  enabled: boolean;
  oauth?: GmailOAuthConfig;
  repo?: GmailConnectionRepo;
  fetchFn?: typeof fetch;
  googleTimeoutMs?: number;
  revokeTimeoutMs?: number;
  onConnectionChanged?: (userId: string) => void;
  triggerService?: CalendarTriggerService;
}

/** MySheets as each member's own connection (MYSHEETS_ENABLED). Absent or disabled: the routes do not exist. */
export interface MySheetsAppOptions {
  enabled: boolean;
  oauth?: GmailOAuthConfig;
  repo?: GmailConnectionRepo;
  fetchFn?: typeof fetch;
  googleTimeoutMs?: number;
  revokeTimeoutMs?: number;
  onConnectionChanged?: (userId: string) => void;
  picker?: { apiKey: string; appId: string };
  fakePickerBaseUrl?: string;
  driveApiBaseUrl?: string;
  pickerLimiter?: GlobalRateLimiter;
  enableDriveWriteTools?: boolean;
}

/** Trello as each member's own OAuth connection and team workspace boards. */
export interface TrelloAppOptions {
  oauth?: TrelloOAuthConfig;
  fetchFn?: typeof fetch;
  trelloTimeoutMs?: number;
  onConnectionChanged?: (userId: string) => void;
  tokens?: Pick<TrelloTokenManager, 'forConnection'>;
  teamRepo?: TrelloTeamRepo;
  cookiePath?: string;
}

/** GitHub as each member's own OAuth connection and team repositories. */
export interface GitHubAppOptions {
  oauth?: GitHubOAuthConfig;
  oauthClient?: {
    repos?: (accessToken: string) => Promise<Array<any>>;
    repositories?: (accessToken: string) => Promise<Array<any>>;
  };
  fetchFn?: typeof fetch;
  githubTimeoutMs?: number;
  onConnectionChanged?: (userId: string) => void;
  tokens?: Pick<GitHubTokenManager, 'forConnection'>;
  teamRepo?: GitHubTeamRepo;
}

/** Telegram as each member's own 1-click connection and selected chats/groups. */
export interface TelegramAppOptions {
  bot?: TelegramBotConfig;
  botClient?: TelegramConnectionsOptions['botClient'];
  fetchFn?: typeof fetch;
  telegramTimeoutMs?: number;
  onConnectionChanged?: (userId: string) => void;
  teamRepo?: TelegramTeamRepo;
}

/** Notion as each member's own 1-click OAuth connection and selected databases. */
export interface NotionAppOptions {
  enabled?: boolean;
  oauth?: NotionOAuthConfig;
  repo?: NotionConnectionRepo;
  tokens?: NotionTokenManager;
  fetchFn?: typeof fetch;
  notionTimeoutMs?: number;
  revokeTimeoutMs?: number;
  onConnectionChanged?: (userId: string) => void;
  conversationOwner?: (conversationId: string) => Promise<string | null>;
}

/** Jira as each member's own OAuth connection and workspace sites (MYJIRA_ENABLED). */
export interface JiraAppOptions {
  enabled: boolean;
  oauth?: JiraOAuthConfig;
  repo?: JiraOAuthRepo;
  tokens?: JiraTokenManager;
  client?: JiraOAuthClient;
  fetchFn?: typeof fetch;
  jiraTimeoutMs?: number;
  onConnectionChanged?: (userId: string) => void;
}

export interface ExternalConnectorsAppOptions {
  enabled: boolean;
  oauthEnabled?: boolean;
  repo?: ExternalConnectorRepo;
  vault?: ExternalCredentialVault;
  oauthEngine?: PluginOAuthEngine;
  nativeOAuthEngine?: PluginOAuthEngine;
  tokenManager?: LeaseTokenManager;
  nativeOAuthHandlers?: ReadonlyMap<string, NativePluginOAuthHandler>;
  httpClient?: SafeHttpClient;
  sessionManager?: McpSessionManager;
  addressPolicy?: AddressPolicyConfig;
  rateLimit?: WorkspaceRateLimitConfig;
  extraReservedSlugs?: Iterable<string>;
}

export interface AppOptions extends AdminUsersOptions {
  slackAssistant?:SlackAssistantServices;
  myslack?: Pick<SlackConnectionsOptions, 'oauth' | 'repo' | 'fetchFn' | 'timeoutMs'>;
  jwtSecret: string;
  runtimeMode?: 'sandbox' | 'live';
  userRepo?: UserRepo;
  sessionRepo?: SessionRepo;
  states?: GoogleAuthRepo;
  authClock?: () => number;
  signupEnabled?: boolean;
  appBaseUrl?: string;
  emailSender?: EmailSender;
  googleOAuth?: GoogleOAuthConfig;
  googleFetchFn?: typeof fetch;
  googleSignupEnabled?: boolean;
  validateCredentials?: (email: string, password: string) => Promise<AuthUser | null> | AuthUser | null;
  convRepo?: ConversationRepo;
  msgRepo?: MessageRepo;
  planRepo?: PlanRepo;
  credentialRepo?: CredentialRepo;
  encryptionKey?: string;
  serviceFetchFn?: typeof fetch;
  onCredentialsChanged?: (service: string, workspaceId?: string | null, userId?: string) => void;
  serviceAdminUserIds?: string[];
  chatService?: ChatService;
  sseManager?: SSEManager;
  executionService?: ExecutionService;
  gmail?: GmailAppOptions;
  mycalendar?: MyCalendarAppOptions;
  mycalendarTokens?: Pick<GmailTokenManager, 'forConnection'>;
  mysheets?: MySheetsAppOptions;
  mysheetsTokens?: Pick<GmailTokenManager, 'forConnection'>;
  trello?: TrelloAppOptions;
  trelloTokens?: Pick<TrelloTokenManager, 'forConnection'>;
  trelloTeamRepo?: TrelloTeamRepo;
  workspaceRepo?: WorkspaceRepo;
  jiraWorkspaceRepo?: JiraWorkspaceRepo;
  jiraHistorySanitizer?: JiraHistorySanitizer;
  jiraWorkspaceRateLimit?: WorkspaceRateLimitConfig;
  workspaceRateLimit?: WorkspaceRateLimitConfig;
  pool?: pg.Pool;
  enableWorkspaceConversations?: boolean;
  github?: GitHubAppOptions;
  githubOAuthClient?: {
    repos?: (accessToken: string) => Promise<Array<any>>;
    repositories?: (accessToken: string) => Promise<Array<any>>;
  };
  githubTokens?: Pick<GitHubTokenManager, 'forConnection'>;
  githubTeamRepo?: GitHubTeamRepo;
  telegram?: TelegramAppOptions;
  telegramTeamRepo?: TelegramTeamRepo;
  notion?: NotionAppOptions;
  mynotion?: NotionAppOptions;
  notionConnectionRepo?: Pick<NotionConnectionRepo, 'getActive'>;
  notionConnection?: (userId: string) => Promise<any>;
  jira?: JiraAppOptions;
  /** Scheduled workflows; present only when SCHEDULES_ENABLED is on and PostgreSQL is available. */
  schedules?: ScheduleRoutesOptions;
  slackSourceRepo?: SlackSourceRepo;
  slackInvalidationService?: SlackInvalidationService;
  slackInvalidationRunner?: SlackInvalidationRunner;
  /** Signed Slack Events API ingress. Undefined: the endpoint is not mounted. */
  slackIngress?: SlackEventsRouterOptions;
  /** Optional PluginRegistry forwarded to GET /api/services (optional for tests). */
  pluginRegistry?: PluginRegistry;
  /** Phase 3 external connectors API + kill-switch configuration. */
  externalConnectors?: ExternalConnectorsAppOptions;
}

export function createApp(options: AppOptions): Express {
  if (options.runtimeMode === 'live' && (options.gmail?.enabled || options.mycalendar?.enabled || options.mysheets?.enabled)) {
    assertSeparateGoogleOAuthProjects([
      { name: 'Gmail', clientId: options.gmail?.oauth?.clientId },
      { name: 'MyCalendar', clientId: options.mycalendar?.oauth?.clientId },
      { name: 'MySheets', clientId: options.mysheets?.oauth?.clientId },
      { name: 'Google sign-in', clientId: options.googleOAuth?.clientId },
    ].filter((entry): entry is { name: string; clientId: string } => Boolean(entry.clientId)));
    if (options.mysheets?.oauth && options.mysheets.picker) assertGooglePickerProject(options.mysheets.oauth.clientId, options.mysheets.picker.appId);
  }
  const app = express();
  const sessionRepo = options.sessionRepo ?? options.userRepo?.sessions;
  const states = options.states ?? options.userRepo?.googleAuth;
  const gmailRoutes = options.gmail?.enabled ? {
    jwtSecret: options.jwtSecret, sessionRepo, states, credentialRepo: options.credentialRepo,
    repo: options.gmail.repo, oauth: options.gmail.oauth, encryptionKey: options.encryptionKey, fetchFn: options.gmail.fetchFn,
    clock: options.authClock, googleTimeoutMs: options.gmail.googleTimeoutMs, revokeTimeoutMs: options.gmail.revokeTimeoutMs,
    onConnectionChanged: options.gmail.onConnectionChanged,
    conversationOwner: options.convRepo ? async (id: string) => (await options.convRepo!.getConversation(id))?.user_id ?? null : undefined,
  } : undefined;
  const mycalendarRoutes = options.mycalendar?.enabled ? {
    jwtSecret: options.jwtSecret, sessionRepo, states, credentialRepo: options.credentialRepo,
    repo: options.mycalendar.repo, oauth: options.mycalendar.oauth, encryptionKey: options.encryptionKey, fetchFn: options.mycalendar.fetchFn,
    clock: options.authClock, googleTimeoutMs: options.mycalendar.googleTimeoutMs, revokeTimeoutMs: options.mycalendar.revokeTimeoutMs,
    onConnectionChanged: options.mycalendar.onConnectionChanged,
    conversationOwner: options.convRepo ? async (id: string) => (await options.convRepo!.getConversation(id))?.user_id ?? null : undefined,
    tokens: options.mycalendarTokens,
    triggerService: options.mycalendar.triggerService,
    requireClientBinding: options.runtimeMode === 'live',
  } : undefined;
  const mysheetsRoutes = options.mysheets?.enabled ? {
    jwtSecret: options.jwtSecret, sessionRepo, states, credentialRepo: options.credentialRepo,
    repo: options.mysheets.repo, oauth: options.mysheets.oauth, encryptionKey: options.encryptionKey, fetchFn: options.mysheets.fetchFn,
    clock: options.authClock, googleTimeoutMs: options.mysheets.googleTimeoutMs, revokeTimeoutMs: options.mysheets.revokeTimeoutMs,
    onConnectionChanged: options.mysheets.onConnectionChanged,
    conversationOwner: options.convRepo ? async (id: string) => (await options.convRepo!.getConversation(id))?.user_id ?? null : undefined,
    tokens: options.mysheetsTokens,
    requireClientBinding: options.runtimeMode === 'live',
    picker: options.mysheets.picker,
    fakePickerBaseUrl: options.mysheets.fakePickerBaseUrl,
    driveApiBaseUrl: options.mysheets.driveApiBaseUrl,
    pickerLimiter: options.mysheets.pickerLimiter,
  } : undefined;
  const trelloTeamRepo = options.trelloTeamRepo ?? options.trello?.teamRepo ?? (options.credentialRepo ? new TrelloTeamRepo((options.credentialRepo as any).pool) : undefined);
  const trelloTokens = options.trelloTokens ?? options.trello?.tokens;
  const trelloRoutes: TrelloConnectionsOptions = {
    jwtSecret: options.jwtSecret, sessionRepo, states, credentialRepo: options.credentialRepo,
    teamRepo: trelloTeamRepo, oauth: options.trello?.oauth, encryptionKey: options.encryptionKey, fetchFn: options.trello?.fetchFn,
    clock: options.authClock, trelloTimeoutMs: options.trello?.trelloTimeoutMs,
    onConnectionChanged: options.trello?.onConnectionChanged,
    conversationOwner: options.convRepo ? async (id: string) => (await options.convRepo!.getConversation(id))?.user_id ?? null : undefined,
    tokens: trelloTokens, adminUserIds: options.serviceAdminUserIds,
    cookiePath: options.trello?.cookiePath,
    workspaceRepo: options.workspaceRepo,
  };
  const githubTeamRepo = options.githubTeamRepo ?? options.github?.teamRepo ?? (options.credentialRepo ? new GitHubTeamRepo((options.credentialRepo as any).pool) : undefined);
  const githubTokens = options.githubTokens ?? options.github?.tokens;
  const conversationOwner = options.convRepo
    ? async (id: string) => (await options.convRepo!.getConversation(id))?.user_id ?? null
    : undefined;
  const githubRoutes: GitHubConnectionsOptions = {
    jwtSecret: options.jwtSecret, sessionRepo, states, credentialRepo: options.credentialRepo,
    teamRepo: githubTeamRepo, oauth: options.github?.oauth, encryptionKey: options.encryptionKey, fetchFn: options.github?.fetchFn,
    clock: options.authClock, githubTimeoutMs: options.github?.githubTimeoutMs,
    onConnectionChanged: options.github?.onConnectionChanged,
    conversationOwner,
    tokens: githubTokens, adminUserIds: options.serviceAdminUserIds,
    workspaceRepo: options.workspaceRepo,
  };
  const sharedTrelloRouter = createTrelloConnectionRoutes(trelloRoutes);
  const sharedGitHubRouter = createGitHubConnectionRoutes(githubRoutes);
  const sharedPluginRouters = new Map<string, ReturnType<typeof createGitHubConnectionRoutes>>();
  if (options.trello?.oauth) {
    sharedPluginRouters.set('trello', sharedTrelloRouter);
  }
  if (options.github?.oauth) {
    sharedPluginRouters.set('github', sharedGitHubRouter);
  }
  const telegramTeamRepo = options.telegramTeamRepo ?? options.telegram?.teamRepo ?? (options.credentialRepo ? new TelegramTeamRepo((options.credentialRepo as any).pool) : undefined);
  const telegramRoutes: TelegramConnectionsOptions = {
    jwtSecret: options.jwtSecret, sessionRepo, states, credentialRepo: options.credentialRepo,
    teamRepo: telegramTeamRepo, bot: options.telegram?.bot, encryptionKey: options.encryptionKey, fetchFn: options.telegram?.fetchFn,
    botClient: options.telegram?.botClient,
    clock: options.authClock, telegramTimeoutMs: options.telegram?.telegramTimeoutMs,
    onConnectionChanged: options.telegram?.onConnectionChanged,
    conversationOwner: options.convRepo ? async (id: string) => (await options.convRepo!.getConversation(id))?.user_id ?? null : undefined,
    adminUserIds: options.serviceAdminUserIds,
    workspaceRepo: options.workspaceRepo,
  };
  const notionCfg = options.notion ?? options.mynotion;
  const notionRoutes: NotionConnectionsOptions = {
    jwtSecret: options.jwtSecret,
    encryptionKey: options.encryptionKey,
    sessionRepo,
    states,
    repo: notionCfg?.repo,
    oauth: notionCfg?.oauth,
    tokens: notionCfg?.tokens,
    fetchFn: notionCfg?.fetchFn,
    clock: options.authClock,
    notionTimeoutMs: notionCfg?.notionTimeoutMs,
    revokeTimeoutMs: notionCfg?.revokeTimeoutMs,
    onConnectionChanged: notionCfg?.onConnectionChanged,
    conversationOwner:
      notionCfg?.conversationOwner ??
      (options.convRepo ? async (id: string) => (await options.convRepo!.getConversation(id))?.user_id ?? null : undefined),
  };
  const jiraRoutes: MyJiraConnectionsOptions | undefined = options.jira?.enabled ? {
    jwtSecret: options.jwtSecret,
    sessionRepo,
    states,
    repo: options.jira.repo,
    client: options.jira.client ?? (options.jira.oauth ? new JiraOAuthClient({ ...options.jira.oauth, fetchFn: options.jira.fetchFn }) : undefined),
    tokens: options.jira.tokens,
    clock: options.authClock,
    jiraTimeoutMs: options.jira.jiraTimeoutMs,
    onConnectionChanged: options.jira.onConnectionChanged,
    conversationOwner: options.convRepo ? async (id: string) => (await options.convRepo!.getConversation(id))?.user_id ?? null : undefined,
    enabled: true,
  } : undefined;

  // Slack signs the exact bytes it sends, so this router must see the raw stream before
  // express.json() parses it and before the user-facing error rewrite can alter a response.
  if (options.slackIngress) app.use(createSlackEventsRouter(options.slackIngress));

  // External connector OpenAPI spec imports allow up to 1 MiB specs wrapped in JSON (parsed before global 100kb limit).
  app.use('/api/external-connectors', express.json({ limit: '2mb' }));
  app.use(express.json());
  app.use((_req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body: any) => {
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        if (typeof body.error === 'string') body = { ...body, error: userFacingError(body.error) };
        if (typeof body.message === 'string' && (res.statusCode >= 400 || /^(Successfully connected|Provider rejected)/.test(body.message))) body = { ...body, message: userFacingError(body.message) };
      }
      return json(body);
    };
    next();
  });

  // CORS middleware
  app.use((req, res, next) => {
    if (
      req.path.startsWith('/api/auth/google/') ||
      (gmailRoutes && req.path.startsWith('/api/connections/gmail')) ||
      (mycalendarRoutes && req.path.startsWith('/api/connections/mycalendar')) ||
      (mysheetsRoutes && req.path.startsWith('/api/connections/mysheets')) ||
      req.path.startsWith('/api/connections/myslack') ||
      req.path.startsWith('/api/connections/trello') ||
      req.path.startsWith('/api/connections/github') ||
      req.path.startsWith('/api/connections/telegram') ||
      req.path.startsWith('/api/connections/notion') ||
      req.path.startsWith('/api/connections/mynotion') ||
      req.path.startsWith('/api/connections/myjira') ||
      req.path.startsWith('/api/connections/oauth') ||
      req.path.startsWith('/api/connections/external') ||
      req.path.startsWith('/api/connections/native') ||
      req.path.startsWith('/api/plugins/')
    ) {
      const origins = [
        options.appBaseUrl,
        options.googleOAuth?.redirectUri,
        options.gmail?.oauth?.redirectUri,
        options.mycalendar?.oauth?.redirectUri,
        options.mysheets?.oauth?.redirectUri,
        options.myslack?.oauth?.redirectUri,
        options.trello?.oauth?.redirectUri,
        options.github?.oauth?.redirectUri,
        options.telegram?.bot?.callbackUrl,
        notionCfg?.oauth?.redirectUri,
        options.jira?.oauth?.redirectUri,
        options.jira?.oauth?.fixtureBaseUrl,
      ]
        .filter(Boolean)
        .map((url) => new URL(url!).origin);
      const origin = req.get('Origin');
      res.vary('Origin');
      if (origin && origins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
      }
    } else res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Last-Event-ID, X-Workspace-Id');
    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });

  // Health check
  const nonLegacyPlugins = (options.pluginRegistry?.list() ?? []).filter((plugin) => {
    const kind = plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
    return kind !== 'legacy_bridge';
  });
  app.get('/api/health', (_req, res) => {
    // With GMAIL_ENABLED / MYCALENDAR_ENABLED / MYSHEETS_ENABLED off the public health answer stays exactly as before; absent means false.
    res.status(200).json({ status: 'ok', version: 'v3', runtimeMode: options.runtimeMode ?? 'sandbox',
      ...(gmailRoutes ? { gmailEnabled: isGmailAvailable(gmailRoutes) } : {}),
      ...(mycalendarRoutes ? { mycalendarEnabled: isMyCalendarAvailable(mycalendarRoutes) } : {}),
      ...(mysheetsRoutes ? { mysheetsEnabled: isMySheetsAvailable(mysheetsRoutes) } : {}),
      ...(options.chatService?.hasSlackReads?.() ? { myslackEnabled: true } : {}),
      ...(options.chatService?.hasSlackWrites?.() ? { myslackWritesEnabled: true } : {}),
      ...(jiraRoutes ? { jiraEnabled: isMyJiraAvailable(jiraRoutes) } : {}),
      ...(options.schedules ? { schedulesEnabled: true } : {}),
      ...(options.externalConnectors !== undefined
        ? { externalConnectorsEnabled: options.externalConnectors.enabled === true }
        : {}),
      ...(options.externalConnectors?.enabled === true &&
      options.externalConnectors?.oauthEnabled === true
        ? { externalOAuthEnabled: true }
        : {}),
      ...(nonLegacyPlugins.length > 0
        ? {
            plugins: nonLegacyPlugins.map((plugin) => ({
              id: plugin.id,
              kind: plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native'),
              hasRoutes: typeof plugin.routes === 'function',
            })),
          }
        : {}) });
  });

  // Auth routes (public login/refresh, protected /me)
  const loginFailures = new LoginFailures(options.authClock);
  app.use(
    '/api/auth',
    createAuthRoutes({ jwtSecret: options.jwtSecret, userRepo: options.userRepo, sessionRepo: options.sessionRepo,
      clock: options.authClock, validateCredentials: options.validateCredentials,
      signupEnabled: options.signupEnabled, appBaseUrl: options.appBaseUrl, emailSender: options.emailSender,
      runtimeMode: options.runtimeMode, googleOAuth: options.googleOAuth, googleFetchFn: options.googleFetchFn,
      googleSignupEnabled: options.googleSignupEnabled, loginFailures })
  );
  app.use('/api/account', createAccountRoutes({ jwtSecret: options.jwtSecret, userRepo: options.userRepo,
    sessionRepo: options.sessionRepo, clock: options.authClock, loginFailures }));

  const authMiddleware = createAuthMiddleware(options.jwtSecret, { sessionRepo: options.sessionRepo ?? options.userRepo?.sessions, clock: options.authClock });
  const workspaceContextMiddleware = createWorkspaceContextMiddleware(options.workspaceRepo);
  const withAuthAndWorkspace = (req: Request, res: Response, next: NextFunction) => {
    authMiddleware(req, res, (err?: any) => {
      if (err) return next(err);
      workspaceContextMiddleware(req, res, next);
    });
  };

  // Memory storage cannot manage persistent accounts, even with a legacy JWT.
  app.use('/api/admin/users', (req, res, next) => {
    if (!options.adminUserRepo) { res.status(503).json({ error: 'Quản trị người dùng cần PostgreSQL.' }); return; }
    withAuthAndWorkspace(req, res, next);
  }, createAdminUsersRoutes(options));

  const dbPool = options.pool ?? options.convRepo?.getPool?.();

  if (options.workspaceRepo) {
    app.use('/api/workspaces', authMiddleware, createWorkspacesRouter({
      workspaceRepo: options.workspaceRepo,
      emailSender: options.emailSender,
    }));
  }

  if (options.jiraWorkspaceRepo) {
    const { adminRouter, workspaceRouter, joinRouter } = createWorkspaceRoutes({
      workspaceRepo: options.jiraWorkspaceRepo,
      rateLimit: options.jiraWorkspaceRateLimit ?? options.workspaceRateLimit,
    });
    app.use('/api/admin/jira-workspaces', authMiddleware, adminRouter);
    app.use('/api/jira-workspaces', authMiddleware, workspaceRouter);
    app.use('/api/jira-workspace-join-requests', authMiddleware, joinRouter);
  } else {
    const unavailableHandler = (_req: Request, res: Response) => {
      res.status(503).json({ error: 'Jira workspace service is unavailable' });
    };
    app.use('/api/admin/jira-workspaces', authMiddleware, unavailableHandler);
    app.use('/api/jira-workspaces', authMiddleware, unavailableHandler);
    app.use('/api/jira-workspace-join-requests', authMiddleware, unavailableHandler);
  }

  // Services routes (protected via Bearer header)
  app.use(
    '/api/services',
    withAuthAndWorkspace,
    createServicesRoutes({ credentialRepo: options.credentialRepo, encryptionKey: options.encryptionKey, fetchFn: options.serviceFetchFn, onCredentialsChanged: options.onCredentialsChanged, adminUserIds: options.serviceAdminUserIds,
      slackOAuthAvailable: Boolean(options.myslack && sessionRepo && options.encryptionKey),
      gmailAvailable: Boolean(gmailRoutes && isGmailAvailable(gmailRoutes)),
      mycalendarAvailable: Boolean(mycalendarRoutes && isMyCalendarAvailable(mycalendarRoutes)),
      mysheetsAvailable: Boolean(mysheetsRoutes && isMySheetsAvailable(mysheetsRoutes)),
      enableMySheetsDriveWriteTools: options.mysheets?.enableDriveWriteTools,
      googleClientIds: options.runtimeMode === 'live' ? {
        gmail: options.gmail?.oauth?.clientId, mycalendar: options.mycalendar?.oauth?.clientId, mysheets: options.mysheets?.oauth?.clientId,
      } : undefined,
      myjiraAvailable: Boolean(jiraRoutes && isMyJiraAvailable(jiraRoutes)),
      jiraOAuthRepo: options.jira?.repo,
      jiraWorkspaceRepo: options.jiraWorkspaceRepo,
      trelloTeamRepo: options.trelloTeamRepo ?? options.trello?.teamRepo,
      trelloApiBaseUrl: options.trello?.oauth?.apiBaseUrl,
      githubTeamRepo: options.githubTeamRepo ?? options.github?.teamRepo,
      githubOAuthClient:
        options.githubOAuthClient ??
        options.github?.oauthClient ??
        (options.github?.oauth ? new GitHubOAuthClient(options.github.oauth, options.github.fetchFn) : undefined),
      githubTokens,
      notionConnectionRepo:
        options.notionConnectionRepo ?? (notionCfg?.oauth ? notionCfg.repo : undefined),
      notionConnection: options.notionConnection,
      pluginRegistry: options.pluginRegistry })
  );

  // External connectors workspace API (fail-closed kill-switch when disabled or DB missing)
  const isExternalOAuthEnabled = () =>
    options.externalConnectors?.enabled === true &&
    options.externalConnectors?.oauthEnabled === true;

  app.use(
    '/api/external-connectors',
    withAuthAndWorkspace,
    requireExternalConnectorWorkspace(options.workspaceRepo),
    createExternalConnectorsRouter({
      isEnabled: () => options.externalConnectors?.enabled === true,
      isOAuthEnabled: isExternalOAuthEnabled,
      appBaseUrl: options.appBaseUrl,
      connectorRepo: options.externalConnectors?.repo,
      vault: options.externalConnectors?.vault,
      tokenManager: options.externalConnectors?.tokenManager,
      httpClient: options.externalConnectors?.httpClient,
      sessionManager: options.externalConnectors?.sessionManager,
      addressPolicy: options.externalConnectors?.addressPolicy,
      rateLimit: options.externalConnectors?.rateLimit,
      extraReservedSlugs: options.externalConnectors?.extraReservedSlugs,
    }),
  );

  if(options.slackAssistant&&sessionRepo)app.use(createSlackAssistantRoutes({...options.slackAssistant,jwtSecret:options.jwtSecret,sessionRepo}));
  if (gmailRoutes) app.use('/api/connections/gmail', createGmailConnectionRoutes(gmailRoutes));
  if (options.myslack && sessionRepo && options.encryptionKey) app.use('/api/connections/myslack', createSlackConnectionRoutes({
    ...options.myslack, jwtSecret: options.jwtSecret, sessionRepo, encryptionKey: options.encryptionKey, clock: options.authClock,
    conversationOwner: options.convRepo ? async (id: string) => (await options.convRepo!.getConversation(id))?.user_id ?? null : undefined,
  }));
  if (mycalendarRoutes) app.use('/api/connections/mycalendar', createMyCalendarConnectionRoutes(mycalendarRoutes));
  if (mysheetsRoutes) app.use('/api/connections/mysheets', createMySheetsConnectionRoutes(mysheetsRoutes));
  app.use('/api/connections/trello', sharedTrelloRouter);
  app.use('/api/connections/github', sharedGitHubRouter);
  app.use('/api/connections/telegram', createTelegramConnectionRoutes(telegramRoutes));
  app.use('/api/connections/notion', createNotionConnectionRoutes(notionRoutes));
  if (notionCfg?.enabled !== false) {
    app.use('/api/connections/mynotion', createNotionConnectionRoutes(notionRoutes));
  }
  if (jiraRoutes) {
    app.use('/api/connections/myjira', createMyJiraConnectionRoutes(jiraRoutes));
  } else {
    app.use('/api/connections/myjira', (_req: Request, res: Response) => {
      res.status(503).json({ error: 'Kết nối Jira chưa sẵn sàng.', code: 'JIRA_UNCONFIGURED' });
    });
  }

  // Generic plugin & external connector OAuth2+PKCE routes (mounted after specific native routes)
  app.use(
    '/api/connections',
    createPluginOAuthRouter({
      jwtSecret: options.jwtSecret,
      sessionRepo,
      workspaceRepo: options.workspaceRepo,
      clock: options.authClock,
      appBaseUrl: options.appBaseUrl,
      isExternalOAuthEnabled,
      oauthEngine: options.externalConnectors?.oauthEngine,
      nativeOAuthEngine: options.externalConnectors?.nativeOAuthEngine,
      connectorRepo: options.externalConnectors?.repo,
      vault: options.externalConnectors?.vault,
      sessionManager: options.externalConnectors?.sessionManager,
      addressPolicy: options.externalConnectors?.addressPolicy,
      rateLimit: options.externalConnectors?.rateLimit,
      conversationOwner: options.convRepo
        ? async (id: string) => (await options.convRepo!.getConversation(id))?.user_id ?? null
        : undefined,
      nativeHandlers: options.externalConnectors?.nativeOAuthHandlers,
    }),
  );

  // Safely mount plugin-provided Express routers under /api/plugins/<pluginId>.
  // Validates plugin.id strictly so path traversal or core-route shadowing is impossible.
  if (options.pluginRegistry) {
    const pluginRouteDeps: PluginRouteDeps = {
      jwtSecret: options.jwtSecret,
      sessionRepo,
      states,
      credentialRepo: options.credentialRepo,
      encryptionKey: options.encryptionKey,
      fetchFn: options.serviceFetchFn,
      authClock: options.authClock,
      serviceAdminUserIds: options.serviceAdminUserIds,
      conversationOwner,
      appBaseUrl: options.appBaseUrl,
      workspaceRepo: options.workspaceRepo,
      pool: dbPool,
      runtimeMode: options.runtimeMode ?? 'sandbox',
      onCredentialsChanged: options.onCredentialsChanged,
    };
    for (const plugin of options.pluginRegistry.list()) {
      if (typeof plugin.id !== 'string' || !VALID_PLUGIN_ID.test(plugin.id)) {
        throw new Error(`Invalid plugin.id for route mounting: '${String(plugin.id)}'`);
      }
      if (typeof plugin.routes !== 'function') {
        continue;
      }
      const pluginKind = plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
      if (pluginKind === 'external') {
        throw new Error(`External plugin '${plugin.id}' cannot mount Express routes`);
      }
      const pluginRouter = sharedPluginRouters.get(plugin.id) ?? plugin.routes(pluginRouteDeps);
      if (typeof pluginRouter !== 'function') {
        throw new Error(`Plugin '${plugin.id}' routes() must return an Express Router`);
      }
      app.use(`/api/plugins/${plugin.id}`, withAuthAndWorkspace, pluginRouter as any);
    }
  }

  // Only schedule paths pass through this auth check, so other /api requests are not checked twice.
  if (options.schedules) {
    app.use(
      '/api',
      (req, res, next) => (isSchedulePath(req.path) ? withAuthAndWorkspace(req, res, next) : next()),
      createScheduleRoutes({
        ...options.schedules,
        pool: dbPool,
        convRepo: options.convRepo,
      })
    );
  }

  // Stream routes require the Authorization header and a conversation owner check.
  if (options.sseManager) {
    app.use(
      '/api/conversations',
      withAuthAndWorkspace,
      createStreamRoutes({
        sseManager: options.sseManager,
        convRepo: options.convRepo,
        workspaceRepo: options.workspaceRepo,
        pool: dbPool,
      })
    );
  }

  // Conversation routes (protected via Bearer header)
  if (options.convRepo && options.msgRepo && options.chatService) {
    app.use(
      '/api/conversations',
      withAuthAndWorkspace,
      createConversationRoutes({
        convRepo: options.convRepo,
        msgRepo: options.msgRepo,
        chatService: options.chatService,
        planRepo: options.planRepo,
        pool: dbPool,
        enableWorkspaceConversations: options.enableWorkspaceConversations,
        jiraHistorySanitizer: options.jiraHistorySanitizer,
        sseManager: options.sseManager,
      })
    );
  }

  // Execution routes (protected via Bearer header)
  if (options.executionService) {
    app.use(
      '/api',
      withAuthAndWorkspace,
      createExecutionRoutes({
        executionService: options.executionService,
        pool: dbPool,
        convRepo: options.convRepo,
        planRepo: options.planRepo,
      })
    );
  }

  // Global error handling middleware
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err?.status || err?.statusCode || 500;
    const message = err?.message || 'Internal server error';
    res.status(status).json({ error: message });
  });

  return app;
}
