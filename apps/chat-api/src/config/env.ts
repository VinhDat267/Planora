import { randomBytes } from 'node:crypto';
import { assertGooglePickerProject, assertSeparateGoogleOAuthProjects } from './google-oauth-projects.js';
import { slackOAuthEnv } from './slack-env.js';
import type { SlackOAuthConfig } from '../services/slack/oauth-client.js';
import { GOOGLE_ENDPOINTS, type GoogleOAuthConfig } from '../auth/google-oidc.js';
import { notionOAuthEnv, type NotionOAuthConfig } from './notion-env.js';
export type { NotionOAuthConfig };

/** The Gmail OAuth client of its own Google Cloud project (not the sign-in client). */
export interface GmailOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  authorizationUrl: string;
  tokenUrl: string;
  revokeUrl: string;
  apiBaseUrl: string;
}
export const GMAIL_ENDPOINTS = {
  authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  apiBaseUrl: 'https://gmail.googleapis.com',
};
const GMAIL_ENDPOINT_OVERRIDES = { authorizationUrl: 'GMAIL_OAUTH_AUTH_URL', tokenUrl: 'GMAIL_OAUTH_TOKEN_URL', revokeUrl: 'GMAIL_OAUTH_REVOKE_URL', apiBaseUrl: 'GMAIL_API_BASE_URL' } as const;

export const MYCALENDAR_ENDPOINTS = {
  authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  apiBaseUrl: 'https://www.googleapis.com',
};
const MYCALENDAR_ENDPOINT_OVERRIDES = { authorizationUrl: 'MYCALENDAR_OAUTH_AUTH_URL', tokenUrl: 'MYCALENDAR_OAUTH_TOKEN_URL', revokeUrl: 'MYCALENDAR_OAUTH_REVOKE_URL', apiBaseUrl: 'MYCALENDAR_API_BASE_URL' } as const;

export const MYSHEETS_ENDPOINTS = {
  authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  apiBaseUrl: 'https://sheets.googleapis.com',
};
const MYSHEETS_ENDPOINT_OVERRIDES = { authorizationUrl: 'MYSHEETS_OAUTH_AUTH_URL', tokenUrl: 'MYSHEETS_OAUTH_TOKEN_URL', revokeUrl: 'MYSHEETS_OAUTH_REVOKE_URL', apiBaseUrl: 'MYSHEETS_API_BASE_URL' } as const;

export interface TrelloOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  authorizationUrl: string;
  tokenUrl: string;
  apiBaseUrl: string;
}
export const TRELLO_ENDPOINTS = {
  authorizationUrl: 'https://auth.atlassian.com/authorize',
  tokenUrl: 'https://auth.atlassian.com/oauth/token',
  apiBaseUrl: 'https://api.trello.com/1',
};
const TRELLO_ENDPOINT_OVERRIDES = { authorizationUrl: 'TRELLO_OAUTH_AUTH_URL', tokenUrl: 'TRELLO_OAUTH_TOKEN_URL', apiBaseUrl: 'TRELLO_API_BASE_URL' } as const;

export interface GitHubOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  authorizationUrl: string;
  tokenUrl: string;
  apiBaseUrl: string;
  scope: string;
}
export const GITHUB_ENDPOINTS = {
  authorizationUrl: 'https://github.com/login/oauth/authorize',
  tokenUrl: 'https://github.com/login/oauth/access_token',
  apiBaseUrl: 'https://api.github.com',
};
export const GITHUB_OAUTH_DEFAULT_SCOPE = 'repo read:user';
const GITHUB_ENDPOINT_OVERRIDES = { authorizationUrl: 'GITHUB_OAUTH_AUTH_URL', tokenUrl: 'GITHUB_OAUTH_TOKEN_URL', apiBaseUrl: 'GITHUB_API_BASE_URL' } as const;

export interface TelegramBotConfig {
  botToken: string;
  botUsername: string;
  callbackUrl: string;
  apiBaseUrl: string;
  deepLinkBaseUrl: string;
}
export const TELEGRAM_ENDPOINTS = {
  apiBaseUrl: 'https://api.telegram.org',
  deepLinkBaseUrl: 'https://t.me',
};

export interface JiraOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  mode?: 'live' | 'fixture';
  fixtureBaseUrl?: string;
  timeoutMs?: number;
}
export const JIRA_ENDPOINTS = {
  authorizationUrl: 'https://auth.atlassian.com/authorize',
  tokenUrl: 'https://auth.atlassian.com/oauth/token',
  apiBaseUrl: 'https://api.atlassian.com',
  meUrl: 'https://api.atlassian.com/me',
  accessibleResourcesUrl: 'https://api.atlassian.com/oauth/token/accessible-resources',
};

export interface EnvConfig {
  MYSLACK_OAUTH?: SlackOAuthConfig;
  DATABASE_URL: string;
  JWT_SECRET: string;
  ENCRYPTION_KEY: string;
  GEMINI_API_KEY: string;
  LLM_PROVIDER: 'gemini' | 'openai-compatible' | 'deepseek';
  /** 'llm': the model calls search tools itself; 'regex': registry gather rules resolve names first. */
  PLANNER_SEARCH_MODE: 'llm' | 'regex';
  /** The PLANNER_READ_ANSWERS flag (default on unless off). */
  PLANNER_READ_ANSWERS: boolean;
  /** IANA zone the planner resolves relative dates such as "thứ 6" in. */
  APP_TIME_ZONE: string;
  PORT: number;
  RUNTIME_MODE: 'live' | 'sandbox';
  AUTH_SIGNUP_ENABLED: boolean;
  /** Google registration uses the raw account policy independently of SMTP availability. */
  GOOGLE_SIGNUP_ENABLED: boolean;
  GOOGLE_OAUTH?: GoogleOAuthConfig;
  /** Auto-enabled when GMAIL_OAUTH is complete unless GMAIL_ENABLED=off; explicit on requires every variable in live mode. */
  GMAIL_ENABLED: boolean;
  /** Complete only when the flag is on; sandbox also needs every fake endpoint. Missing in sandbox means 503. */
  GMAIL_OAUTH?: GmailOAuthConfig;
  /** The MYCALENDAR_ENABLED flag (default off). Personal Calendar is usable only with MYCALENDAR_OAUTH and PostgreSQL as well. */
  MYCALENDAR_ENABLED: boolean;
  /** Complete only when the flag is on; sandbox also needs every fake endpoint. Missing in sandbox means 503. */
  MYCALENDAR_OAUTH?: GmailOAuthConfig;
  /** The MYSHEETS_ENABLED flag (default off). Personal Sheets is usable only with MYSHEETS_OAUTH and PostgreSQL as well. */
  MYSHEETS_ENABLED: boolean;
  /**
   * Server-owned Dual Kill-Switch for MySheets Drive/Docs write tools (default false).
   * Temporarily blocks mysheets.create_drive_folder, mysheets.create_doc, mysheets.append_doc_text, and mysheets.move_drive_file.
   */
  ENABLE_MYSHEETS_DRIVE_WRITE_TOOLS: boolean;
  /** Complete only when the flag is on; sandbox also needs every fake endpoint. Missing in sandbox means 503. */
  MYSHEETS_OAUTH?: GmailOAuthConfig;
  MYSHEETS_PICKER?: { apiKey: string; appId: string };
  TRELLO_OAUTH?: TrelloOAuthConfig;
  GITHUB_OAUTH?: GitHubOAuthConfig;
  TELEGRAM_BOT?: TelegramBotConfig;
  NOTION_OAUTH?: NotionOAuthConfig;
  MYNOTION_ENABLED?: boolean;
  /** The MYJIRA_ENABLED flag (default off). */
  MYJIRA_ENABLED: boolean;
  /** LOCK-03 (D09-LLM-OFF): Jira LLM egress is disabled by default in G2A. */
  JIRA_LLM_EGRESS_ENABLED: boolean;
  JIRA_OAUTH?: JiraOAuthConfig;
  /** The SCHEDULES_ENABLED flag (default on). Schedules also need PostgreSQL. */
  SCHEDULES_ENABLED: boolean;
  /** The GENERIC_DIGEST_CREATE_ENABLED flag (default off). Only blocks creating new V1 digest schedules; existing V1 schedules remain manageable and runnable. */
  GENERIC_DIGEST_CREATE_ENABLED: boolean;
  /** The EXTERNAL_CONNECTORS_ENABLED flag (default off). External connectors also need PostgreSQL. */
  EXTERNAL_CONNECTORS_ENABLED: boolean;
  /** Default `off`; External OAuth2+PKCE is active only when BOTH `EXTERNAL_CONNECTORS_ENABLED` AND `EXTERNAL_OAUTH_ENABLED` are `true`. */
  EXTERNAL_OAUTH_ENABLED: boolean;
  /** Sandbox-only loopback override for V1 Slack destination HTTP calls; forbidden in live mode. */
  SLACK_SANDBOX_API_BASE_URL?: string;
  /** False only in live without SMTP: signup and every email route answer 503 (AUTH-02b). Sandbox uses the outbox. */
  EMAIL_ENABLED: boolean;
  APP_BASE_URL: string;
  /** Derived web origin for native OAuth dedicated callbacks (prefers explicit APP_BASE_URL, else validated GitHub/Trello redirect origin). */
  NATIVE_OAUTH_BASE_URL: string;
  SMTP_HOST: string;
  SMTP_PORT: number;
  SMTP_USER: string;
  SMTP_PASSWORD: string;
  MAIL_FROM: string;
}

export function validateEnv(env: Record<string, string | undefined> = process.env): EnvConfig {
  const isProduction = env.NODE_ENV === 'production';
  const isLive = env.RUNTIME_MODE === 'live';
  if (env.RUNTIME_MODE && env.RUNTIME_MODE !== 'live' && env.RUNTIME_MODE !== 'sandbox') {
    throw new Error('RUNTIME_MODE must be live or sandbox');
  }
  if (isProduction && env.RUNTIME_MODE !== 'live') {
    throw new Error('RUNTIME_MODE=live is required in production');
  }
  const LLM_PROVIDER = env.LLM_PROVIDER || 'gemini';
  if (LLM_PROVIDER !== 'gemini' && LLM_PROVIDER !== 'openai-compatible' && LLM_PROVIDER !== 'deepseek') {
    throw new Error('LLM_PROVIDER must be gemini, openai-compatible, or deepseek');
  }
  const PLANNER_SEARCH_MODE = env.PLANNER_SEARCH_MODE || (isLive ? 'llm' : 'regex');
  if (env.PLANNER_READ_ANSWERS && !['on', 'off'].includes(env.PLANNER_READ_ANSWERS)) throw new Error('PLANNER_READ_ANSWERS must be on or off');
  const PLANNER_READ_ANSWERS = env.PLANNER_READ_ANSWERS !== 'off';
  if (PLANNER_SEARCH_MODE !== 'llm' && PLANNER_SEARCH_MODE !== 'regex') {
    throw new Error('PLANNER_SEARCH_MODE must be llm or regex');
  }
  const APP_TIME_ZONE = env.APP_TIME_ZONE || 'Asia/Ho_Chi_Minh';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: APP_TIME_ZONE });
  } catch {
    throw new Error(`APP_TIME_ZONE must be an IANA time zone such as Asia/Ho_Chi_Minh, got ${APP_TIME_ZONE}`);
  }

  if (isProduction || isLive) {
    if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required in production/live mode');
    if (!env.JWT_SECRET || env.JWT_SECRET === 'default_jwt_secret_min_32_characters_long_for_dev') {
      throw new Error('JWT_SECRET must be explicitly provided with a secure secret in production/live mode');
    }
    if (Buffer.byteLength(env.JWT_SECRET, 'utf8') < 32) {
      throw new Error('JWT_SECRET must be at least 32 bytes in production/live mode');
    }
    if (!env.ENCRYPTION_KEY || env.ENCRYPTION_KEY === '01234567890123456789012345678901') {
      throw new Error('ENCRYPTION_KEY must be explicitly provided in production/live mode (32 bytes)');
    }
    if (Buffer.byteLength(env.ENCRYPTION_KEY, 'utf8') !== 32 && !/^[0-9a-fA-F]{64}$/.test(env.ENCRYPTION_KEY)) {
      throw new Error('ENCRYPTION_KEY must be 32 bytes or 64 hex characters');
    }
    if (LLM_PROVIDER === 'openai-compatible') {
      if (!env.LLM_BASE_URL) throw new Error('LLM_BASE_URL must be provided for LLM_PROVIDER=openai-compatible');
      if (!env.LLM_MODEL) throw new Error('LLM_MODEL must be provided for LLM_PROVIDER=openai-compatible');
    } else if (LLM_PROVIDER === 'deepseek') {
      if (!env.DEEPSEEK_API_KEY?.trim()) throw new Error('DEEPSEEK_API_KEY must be provided for LLM_PROVIDER=deepseek');
    } else if (!env.GEMINI_API_KEY) {
      throw new Error('GEMINI_API_KEY must be provided in production/live mode');
    }
  }

  const DATABASE_URL = env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/ati_v3';
  if (env.JWT_SECRET && (
    env.JWT_SECRET === 'default_jwt_secret_min_32_characters_long_for_dev' ||
    Buffer.byteLength(env.JWT_SECRET, 'utf8') < 32
  )) {
    throw new Error('JWT_SECRET must be a private secret of at least 32 bytes');
  }
  const JWT_SECRET = env.JWT_SECRET || randomBytes(32).toString('hex');
  const ENCRYPTION_KEY = env.ENCRYPTION_KEY || '01234567890123456789012345678901';
  const GEMINI_API_KEY = env.GEMINI_API_KEY || '';
  const PORT = Number(env.PORT) || 3000;
  const RUNTIME_MODE = (env.RUNTIME_MODE === 'live' ? 'live' : 'sandbox') as 'live' | 'sandbox';

  if (env.AUTH_SIGNUP_ENABLED && !['true', 'false'].includes(env.AUTH_SIGNUP_ENABLED)) {
    throw new Error('AUTH_SIGNUP_ENABLED must be true or false');
  }
  const smtpFields = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM'];
  const EMAIL_ENABLED = !isLive || smtpFields.some(field => env[field]?.trim());
  // Live may start without any SMTP setting; a partial configuration is still a startup error.
  if (isLive && EMAIL_ENABLED) {
    for (const field of [...smtpFields, 'APP_BASE_URL']) {
      if (!env[field]?.trim()) throw new Error(`${field} is required in live mode`);
    }
  }
  const AUTH_SIGNUP_ENABLED = EMAIL_ENABLED && env.AUTH_SIGNUP_ENABLED !== 'false';
  const SMTP_PORT = env.SMTP_PORT ? Number(env.SMTP_PORT) : 465;
  if (!Number.isInteger(SMTP_PORT) || SMTP_PORT < 1 || SMTP_PORT > 65535) throw new Error('SMTP_PORT must be a valid TCP port');
  const MAIL_FROM = env.MAIL_FROM || '';
  if (/[\r\n]/.test(MAIL_FROM)) throw new Error('MAIL_FROM must not contain line breaks');
  let APP_BASE_URL: string;
  try {
    const url = new URL(env.APP_BASE_URL || 'http://127.0.0.1:5174');
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (!['https:', 'http:'].includes(url.protocol) || (isLive && url.protocol !== 'https:' && !loopback)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
    APP_BASE_URL = url.origin;
  } catch { throw new Error('APP_BASE_URL must be a web origin (HTTPS in live, or loopback HTTP)'); }

  let GOOGLE_OAUTH: GoogleOAuthConfig | undefined;
  if (env.GOOGLE_OAUTH_CLIENT_ID?.trim() && env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() && env.GOOGLE_OAUTH_REDIRECT_URI?.trim()) {
    let redirectUri: string;
    try {
      const url = new URL(env.GOOGLE_OAUTH_REDIRECT_URI.trim());
      const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
      if (!['http:', 'https:'].includes(url.protocol) || (isLive && url.protocol !== 'https:' && !loopback)
        || url.username || url.password || url.pathname !== '/auth/google/callback' || url.search || url.hash) throw new Error();
      redirectUri = url.href;
    } catch { throw new Error('GOOGLE_OAUTH_REDIRECT_URI must be the web /auth/google/callback URL without query, fragment or credentials'); }
    const endpoints = { ...GOOGLE_ENDPOINTS };
    if (!isLive) {
      for (const [key, field] of Object.entries({ authorizationUrl: 'GOOGLE_OAUTH_AUTH_URL', tokenUrl: 'GOOGLE_OAUTH_TOKEN_URL', jwksUrl: 'GOOGLE_OAUTH_JWKS_URL' })) {
        if (!env[field]?.trim()) continue;
        try {
          const url = new URL(env[field]!.trim());
          if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
          endpoints[key as keyof typeof endpoints] = url.href;
        } catch { throw new Error(`${field} must be an HTTP(S) endpoint without credentials or fragment`); }
      }
    }
    GOOGLE_OAUTH = { clientId: env.GOOGLE_OAUTH_CLIENT_ID.trim(), clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET.trim(), redirectUri, ...endpoints };
  }

  if (env.GMAIL_ENABLED && !['on', 'off'].includes(env.GMAIL_ENABLED)) throw new Error('GMAIL_ENABLED must be on or off');
  const explicitGmailOn = env.GMAIL_ENABLED === 'on';
  const GMAIL_OAUTH = env.GMAIL_ENABLED === 'off' ? undefined : gmailOAuth(env, isLive, explicitGmailOn);
  const GMAIL_ENABLED = explicitGmailOn ? true : Boolean(GMAIL_OAUTH);
  if (env.MYCALENDAR_ENABLED && !['on', 'off'].includes(env.MYCALENDAR_ENABLED)) throw new Error('MYCALENDAR_ENABLED must be on or off');
  const MYCALENDAR_ENABLED = env.MYCALENDAR_ENABLED === 'on';
  const MYCALENDAR_OAUTH = MYCALENDAR_ENABLED ? mycalendarOAuth(env, isLive) : undefined;
  if (env.MYSHEETS_ENABLED && !['on', 'off'].includes(env.MYSHEETS_ENABLED)) throw new Error('MYSHEETS_ENABLED must be on or off');
  const MYSHEETS_ENABLED = env.MYSHEETS_ENABLED === 'on';
  const ENABLE_MYSHEETS_DRIVE_WRITE_TOOLS =
    env.ENABLE_MYSHEETS_DRIVE_WRITE_TOOLS === 'true' || env.ENABLE_MYSHEETS_DRIVE_WRITE_TOOLS === 'on';
  const MYSHEETS_OAUTH = MYSHEETS_ENABLED ? mysheetsOAuth(env, isLive) : undefined;
  const MYSHEETS_PICKER = MYSHEETS_ENABLED ? mysheetsPicker(env, isLive) : undefined;
  if (isLive && (GMAIL_ENABLED || MYCALENDAR_ENABLED || MYSHEETS_ENABLED)) validatePersonalGoogleProjects(env);
  if (isLive && MYSHEETS_OAUTH && MYSHEETS_PICKER) assertGooglePickerProject(MYSHEETS_OAUTH.clientId, MYSHEETS_PICKER.appId);
  if (env.SCHEDULES_ENABLED && !['on', 'off'].includes(env.SCHEDULES_ENABLED)) throw new Error('SCHEDULES_ENABLED must be on or off');
  const SCHEDULES_ENABLED = env.SCHEDULES_ENABLED !== 'off';
  if (env.GENERIC_DIGEST_CREATE_ENABLED && !['on', 'off'].includes(env.GENERIC_DIGEST_CREATE_ENABLED)) {
    throw new Error('GENERIC_DIGEST_CREATE_ENABLED must be on or off');
  }
  const GENERIC_DIGEST_CREATE_ENABLED = env.GENERIC_DIGEST_CREATE_ENABLED === 'on';
  if (env.EXTERNAL_CONNECTORS_ENABLED && !['on', 'off'].includes(env.EXTERNAL_CONNECTORS_ENABLED)) {
    throw new Error('EXTERNAL_CONNECTORS_ENABLED must be on or off');
  }
  const EXTERNAL_CONNECTORS_ENABLED = env.EXTERNAL_CONNECTORS_ENABLED === 'on';
  if (env.EXTERNAL_OAUTH_ENABLED && !['on', 'off'].includes(env.EXTERNAL_OAUTH_ENABLED)) {
    throw new Error('EXTERNAL_OAUTH_ENABLED must be on or off');
  }
  const EXTERNAL_OAUTH_ENABLED = env.EXTERNAL_OAUTH_ENABLED === 'on';
  let SLACK_SANDBOX_API_BASE_URL: string | undefined;
  const rawSlackSandboxUrl = env.SLACK_SANDBOX_API_BASE_URL?.trim();
  if (rawSlackSandboxUrl) {
    if (isLive) {
      throw new Error('SLACK_SANDBOX_API_BASE_URL is only allowed in sandbox mode');
    }
    try {
      const parsed = new URL(rawSlackSandboxUrl);
      const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        !loopback ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash
      ) {
        throw new Error();
      }
      SLACK_SANDBOX_API_BASE_URL = parsed.href.replace(/\/+$/, '');
    } catch {
      throw new Error(
        'SLACK_SANDBOX_API_BASE_URL must be a loopback HTTP/HTTPS URL without credentials, query, or hash',
      );
    }
  }
  const TRELLO_OAUTH = trelloOAuth(env, isLive);
  const GITHUB_OAUTH = githubOAuth(env, isLive);
  const TELEGRAM_BOT = telegramBotConfig(env, isLive);
  const NOTION_OAUTH = notionOAuthEnv(env, isLive);
  const MYNOTION_ENABLED = env.MYNOTION_ENABLED === 'on' ? true : env.MYNOTION_ENABLED === 'off' ? false : Boolean(NOTION_OAUTH);

  if (env.MYJIRA_ENABLED && !['on', 'off'].includes(env.MYJIRA_ENABLED)) throw new Error('MYJIRA_ENABLED must be on or off');
  const MYJIRA_ENABLED = env.MYJIRA_ENABLED === 'on';
  if (
    env.JIRA_LLM_EGRESS_ENABLED &&
    !['on', 'off', 'true', 'false', '1', '0'].includes(env.JIRA_LLM_EGRESS_ENABLED)
  ) {
    throw new Error('JIRA_LLM_EGRESS_ENABLED must be on or off');
  }
  const JIRA_LLM_EGRESS_ENABLED = env.JIRA_LLM_EGRESS_ENABLED
    ? env.JIRA_LLM_EGRESS_ENABLED === 'on' ||
      env.JIRA_LLM_EGRESS_ENABLED === 'true' ||
      env.JIRA_LLM_EGRESS_ENABLED === '1'
    : MYJIRA_ENABLED;
  if (isLive && MYJIRA_ENABLED) {
    const required = ['JIRA_OAUTH_CLIENT_ID', 'JIRA_OAUTH_CLIENT_SECRET', 'JIRA_OAUTH_REDIRECT_URI'];
    const missing = required.find((f) => !env[f]?.trim());
    if (missing) {
      throw new Error(`${missing} is required when MYJIRA_ENABLED=on in live mode`);
    }
  }
  const JIRA_OAUTH = jiraOAuth(env, isLive);

  const explicitWebUrls: Array<{ field: string; url: string }> = [
    ...(env.APP_BASE_URL?.trim() ? [{ field: 'APP_BASE_URL', url: APP_BASE_URL }] : []),
    ...(GOOGLE_OAUTH ? [{ field: 'GOOGLE_OAUTH_REDIRECT_URI', url: GOOGLE_OAUTH.redirectUri }] : []),
    ...(GMAIL_OAUTH ? [{ field: 'GMAIL_OAUTH_REDIRECT_URI', url: GMAIL_OAUTH.redirectUri }] : []),
    ...(MYCALENDAR_OAUTH ? [{ field: 'MYCALENDAR_OAUTH_REDIRECT_URI', url: MYCALENDAR_OAUTH.redirectUri }] : []),
    ...(MYSHEETS_OAUTH ? [{ field: 'MYSHEETS_OAUTH_REDIRECT_URI', url: MYSHEETS_OAUTH.redirectUri }] : []),
    ...(TRELLO_OAUTH ? [{ field: 'TRELLO_OAUTH_REDIRECT_URI', url: TRELLO_OAUTH.redirectUri }] : []),
    ...(GITHUB_OAUTH ? [{ field: 'GITHUB_OAUTH_REDIRECT_URI', url: GITHUB_OAUTH.redirectUri }] : []),
    ...(TELEGRAM_BOT ? [{ field: 'TELEGRAM_WEB_CALLBACK_URL', url: TELEGRAM_BOT.callbackUrl }] : []),
    ...(NOTION_OAUTH ? [{ field: 'NOTION_OAUTH_REDIRECT_URI', url: NOTION_OAUTH.redirectUri }] : []),
    ...(JIRA_OAUTH?.mode === 'live' ? [{ field: 'JIRA_OAUTH_REDIRECT_URI', url: JIRA_OAUTH.redirectUri }] : []),
  ];
  if (explicitWebUrls.length > 1) {
    const canonicalOrigin = (rawUrl: string) => {
      const parsed = new URL(rawUrl);
      const host = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) ? 'loopback' : parsed.hostname;
      return `${parsed.protocol}//${host}${parsed.port ? `:${parsed.port}` : ''}`;
    };
    const base = explicitWebUrls[0]!;
    const baseCanonical = canonicalOrigin(base.url);
    for (const entry of explicitWebUrls.slice(1)) {
      if (canonicalOrigin(entry.url) !== baseCanonical) {
        throw new Error(
          `Web origin mismatch: ${entry.field} (${new URL(entry.url).origin}) must match ${base.field} (${new URL(base.url).origin}) so browser sessions and OAuth cookies stay on one origin`
        );
      }
    }
  }

  const NATIVE_OAUTH_BASE_URL = resolveNativeOAuthOrigin(
    { APP_BASE_URL, GITHUB_OAUTH, TRELLO_OAUTH },
    Boolean(env.APP_BASE_URL?.trim()),
  );

  return {
    MYSLACK_OAUTH: slackOAuthEnv(env, isLive),
    DATABASE_URL,
    JWT_SECRET,
    ENCRYPTION_KEY,
    GEMINI_API_KEY,
    LLM_PROVIDER,
    PLANNER_SEARCH_MODE,
    PLANNER_READ_ANSWERS,
    APP_TIME_ZONE,
    PORT,
    RUNTIME_MODE,
    AUTH_SIGNUP_ENABLED,
    GOOGLE_SIGNUP_ENABLED: env.AUTH_SIGNUP_ENABLED !== 'false',
    GOOGLE_OAUTH,
    GMAIL_ENABLED,
    GMAIL_OAUTH,
    MYCALENDAR_ENABLED,
    MYCALENDAR_OAUTH,
    MYSHEETS_ENABLED,
    ENABLE_MYSHEETS_DRIVE_WRITE_TOOLS,
    MYSHEETS_OAUTH,
    MYSHEETS_PICKER,
    TRELLO_OAUTH,
    GITHUB_OAUTH,
    TELEGRAM_BOT,
    NOTION_OAUTH,
    MYNOTION_ENABLED,
    MYJIRA_ENABLED,
    JIRA_LLM_EGRESS_ENABLED,
    JIRA_OAUTH,
    SCHEDULES_ENABLED,
    GENERIC_DIGEST_CREATE_ENABLED,
    EXTERNAL_CONNECTORS_ENABLED,
    EXTERNAL_OAUTH_ENABLED,
    SLACK_SANDBOX_API_BASE_URL,
    EMAIL_ENABLED,
    APP_BASE_URL,
    NATIVE_OAUTH_BASE_URL,
    SMTP_HOST: env.SMTP_HOST || '',
    SMTP_PORT,
    SMTP_USER: env.SMTP_USER || '',
    SMTP_PASSWORD: env.SMTP_PASSWORD || '',
    MAIL_FROM,
  };
}

export function resolveNativeOAuthOrigin(
  env: Pick<EnvConfig, 'APP_BASE_URL' | 'GITHUB_OAUTH' | 'TRELLO_OAUTH'>,
  appBaseExplicit: boolean,
): string {
  if (appBaseExplicit) {
    return env.APP_BASE_URL;
  }
  const providerRedirect = env.GITHUB_OAUTH?.redirectUri ?? env.TRELLO_OAUTH?.redirectUri;
  if (providerRedirect) {
    return new URL(providerRedirect).origin;
  }
  return env.APP_BASE_URL;
}

/** Google revoke affects every client of a project, including disabled services' existing grants. */
function validatePersonalGoogleProjects(env: Record<string, string | undefined>): void {
  const projectId = (field: string, triggerFlag: string = 'MYCALENDAR_ENABLED') => {
    const value = env[field]?.trim();
    if (!value || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(value)) {
      throw new Error(`${field} must declare the Google Cloud project ID when ${triggerFlag}=on in live mode`);
    }
    return value;
  };

  const services: Array<{ name: string; prefix: string; on: boolean; hasClient: boolean }> = [
    { name: 'Gmail', prefix: 'GMAIL', on: env.GMAIL_ENABLED === 'on', hasClient: Boolean(env.GMAIL_OAUTH_CLIENT_ID?.trim() || env.GMAIL_OAUTH_PROJECT_ID?.trim()) },
    { name: 'MyCalendar', prefix: 'MYCALENDAR', on: env.MYCALENDAR_ENABLED === 'on', hasClient: Boolean(env.MYCALENDAR_OAUTH_CLIENT_ID?.trim() || env.MYCALENDAR_OAUTH_PROJECT_ID?.trim()) },
    { name: 'MySheets', prefix: 'MYSHEETS', on: env.MYSHEETS_ENABLED === 'on', hasClient: Boolean(env.MYSHEETS_OAUTH_CLIENT_ID?.trim() || env.MYSHEETS_OAUTH_PROJECT_ID?.trim()) },
  ];

  const activeServices = services.filter((s) => s.on || s.hasClient);
  if (activeServices.length === 0) return;

  const projectMap = new Map<string, string>();
  const clientMap = new Map<string, string>();

  for (const s of activeServices) {
    const trigger = s.on ? `${s.prefix}_ENABLED` : (env.MYCALENDAR_ENABLED === 'on' ? 'MYCALENDAR_ENABLED' : `${s.prefix}_ENABLED`);
    const pId = projectId(`${s.prefix}_OAUTH_PROJECT_ID`, trigger);
    projectMap.set(s.name, pId);

    const cId = env[`${s.prefix}_OAUTH_CLIENT_ID`]?.trim();
    if (cId) {
      clientMap.set(s.name, cId);
    }
  }

  const names = ['Gmail', 'MyCalendar', 'MySheets'];
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      const nameA = names[i]!;
      const nameB = names[j]!;
      const projA = projectMap.get(nameA);
      const projB = projectMap.get(nameB);
      if (projA && projB && projA === projB) {
        throw new Error(`${nameA} and ${nameB} must use separate Google Cloud projects for independent token revocation`);
      }
      const clientA = clientMap.get(nameA);
      const clientB = clientMap.get(nameB);
      if (clientA && clientB && clientA === clientB) {
        throw new Error(`${nameA} and ${nameB} must use different OAuth clients from separate Google Cloud projects`);
      }
    }
  }
  assertSeparateGoogleOAuthProjects([
    ...Array.from(clientMap, ([name, clientId]) => ({ name, clientId })),
    ...(env.GOOGLE_OAUTH_CLIENT_ID?.trim() ? [{ name: 'Google sign-in', clientId: env.GOOGLE_OAUTH_CLIENT_ID.trim() }] : []),
  ]);
}

/** Live with the flag on refuses to start on a missing variable; sandbox disables Gmail instead. */
function gmailOAuth(env: Record<string, string | undefined>, isLive: boolean, explicitOn = false): GmailOAuthConfig | undefined {
  const required = ['GMAIL_OAUTH_CLIENT_ID', 'GMAIL_OAUTH_CLIENT_SECRET', 'GMAIL_OAUTH_REDIRECT_URI'];
  const missing = required.find((field) => !env[field]?.trim());
  if (missing && isLive && explicitOn) throw new Error(`${missing} is required when GMAIL_ENABLED=on in live mode`);
  if (missing && !explicitOn) return undefined;
  let redirectUri: string | undefined;
  if (env.GMAIL_OAUTH_REDIRECT_URI?.trim()) {
    try {
      const url = new URL(env.GMAIL_OAUTH_REDIRECT_URI.trim());
      const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
      if (!['http:', 'https:'].includes(url.protocol) || (isLive && url.protocol !== 'https:' && !loopback)
        || url.username || url.password || url.pathname !== '/connections/gmail/callback' || url.search || url.hash) throw new Error();
      redirectUri = url.href;
    } catch { throw new Error('GMAIL_OAUTH_REDIRECT_URI must be the web /connections/gmail/callback URL without query, fragment or credentials (HTTPS in live, or loopback HTTP)'); }
  }
  // Live always talks to Google; elsewhere every endpoint must point at a stand-in, so a sandbox never reaches Google.
  const endpoints = { ...GMAIL_ENDPOINTS };
  if (!isLive) {
    for (const [key, field] of Object.entries(GMAIL_ENDPOINT_OVERRIDES)) {
      if (!env[field]?.trim()) return undefined;
      try {
        const url = new URL(env[field]!.trim());
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
        endpoints[key as keyof typeof endpoints] = url.href.replace(/\/$/, '');
      } catch { throw new Error(`${field} must be an HTTP(S) endpoint without credentials or fragment`); }
    }
  }
  if (missing || !redirectUri) return undefined;
  return { clientId: env.GMAIL_OAUTH_CLIENT_ID!.trim(), clientSecret: env.GMAIL_OAUTH_CLIENT_SECRET!.trim(), redirectUri, ...endpoints };
}

/** Live with the flag on refuses to start on a missing variable; sandbox disables MyCalendar instead. */
function mycalendarOAuth(env: Record<string, string | undefined>, isLive: boolean): GmailOAuthConfig | undefined {
  const required = ['MYCALENDAR_OAUTH_CLIENT_ID', 'MYCALENDAR_OAUTH_CLIENT_SECRET', 'MYCALENDAR_OAUTH_REDIRECT_URI'];
  const missing = required.find((field) => !env[field]?.trim());
  if (missing && isLive) throw new Error(`${missing} is required when MYCALENDAR_ENABLED=on in live mode`);
  let redirectUri: string | undefined;
  if (env.MYCALENDAR_OAUTH_REDIRECT_URI?.trim()) {
    try {
      const url = new URL(env.MYCALENDAR_OAUTH_REDIRECT_URI.trim());
      const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
      if (!['http:', 'https:'].includes(url.protocol) || (isLive && url.protocol !== 'https:' && !loopback)
        || url.username || url.password || url.pathname !== '/connections/mycalendar/callback' || url.search || url.hash) throw new Error();
      redirectUri = url.href;
    } catch { throw new Error('MYCALENDAR_OAUTH_REDIRECT_URI must be the web /connections/mycalendar/callback URL without query, fragment or credentials (HTTPS in live, or loopback HTTP)'); }
  }
  // Live always talks to Google; elsewhere every endpoint must point at a stand-in, so a sandbox never reaches Google.
  const endpoints = { ...MYCALENDAR_ENDPOINTS };
  if (!isLive) {
    for (const [key, field] of Object.entries(MYCALENDAR_ENDPOINT_OVERRIDES)) {
      if (!env[field]?.trim()) return undefined;
      try {
        const url = new URL(env[field]!.trim());
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
        endpoints[key as keyof typeof endpoints] = url.href.replace(/\/$/, '');
      } catch { throw new Error(`${field} must be an HTTP(S) endpoint without credentials or fragment`); }
    }
  }
  if (missing || !redirectUri) return undefined;
  return { clientId: env.MYCALENDAR_OAUTH_CLIENT_ID!.trim(), clientSecret: env.MYCALENDAR_OAUTH_CLIENT_SECRET!.trim(), redirectUri, ...endpoints };
}

/** Live with the flag on refuses to start on a missing variable; sandbox disables MySheets instead. */
function mysheetsOAuth(env: Record<string, string | undefined>, isLive: boolean): GmailOAuthConfig | undefined {
  const required = ['MYSHEETS_OAUTH_CLIENT_ID', 'MYSHEETS_OAUTH_CLIENT_SECRET', 'MYSHEETS_OAUTH_REDIRECT_URI'];
  const missing = required.find((field) => !env[field]?.trim());
  if (missing && isLive) throw new Error(`${missing} is required when MYSHEETS_ENABLED=on in live mode`);
  let redirectUri: string | undefined;
  if (env.MYSHEETS_OAUTH_REDIRECT_URI?.trim()) {
    try {
      const url = new URL(env.MYSHEETS_OAUTH_REDIRECT_URI.trim());
      const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
      if (!['http:', 'https:'].includes(url.protocol) || (isLive && url.protocol !== 'https:' && !loopback)
        || url.username || url.password || url.pathname !== '/connections/mysheets/callback' || url.search || url.hash) throw new Error();
      redirectUri = url.href;
    } catch { throw new Error('MYSHEETS_OAUTH_REDIRECT_URI must be the web /connections/mysheets/callback URL without query, fragment or credentials (HTTPS in live, or loopback HTTP)'); }
  }
  // Live always talks to Google; elsewhere every endpoint must point at a stand-in, so a sandbox never reaches Google.
  const endpoints = { ...MYSHEETS_ENDPOINTS };
  if (!isLive) {
    for (const [key, field] of Object.entries(MYSHEETS_ENDPOINT_OVERRIDES)) {
      if (!env[field]?.trim()) return undefined;
      try {
        const url = new URL(env[field]!.trim());
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
        endpoints[key as keyof typeof endpoints] = url.href.replace(/\/$/, '');
      } catch { throw new Error(`${field} must be an HTTP(S) endpoint without credentials or fragment`); }
    }
  }
  if (missing || !redirectUri) return undefined;
  return { clientId: env.MYSHEETS_OAUTH_CLIENT_ID!.trim(), clientSecret: env.MYSHEETS_OAUTH_CLIENT_SECRET!.trim(), redirectUri, ...endpoints };
}

function mysheetsPicker(env: Record<string, string | undefined>, isLive: boolean): { apiKey: string; appId: string } | undefined {
  const apiKey = env.MYSHEETS_PICKER_API_KEY?.trim();
  const appId = env.MYSHEETS_PICKER_APP_ID?.trim();
  if (isLive) {
    if (!apiKey) throw new Error('MYSHEETS_PICKER_API_KEY is required when MYSHEETS_ENABLED=on in live mode');
    if (!appId || !/^\d+$/.test(appId)) throw new Error('MYSHEETS_PICKER_APP_ID must be a numeric project number when MYSHEETS_ENABLED=on in live mode');
    return { apiKey, appId };
  }
  if (apiKey || appId) {
    return { apiKey: apiKey || 'fake-picker-api-key', appId: appId && /^\d+$/.test(appId) ? appId : '1234567890' };
  }
  return undefined;
}

function trelloOAuth(env: Record<string, string | undefined>, isLive: boolean): TrelloOAuthConfig | undefined {
  const clientId = env.TRELLO_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.TRELLO_OAUTH_CLIENT_SECRET?.trim();
  const rawRedirect = env.TRELLO_OAUTH_REDIRECT_URI?.trim();

  if (!clientId || !clientSecret || !rawRedirect) {
    return undefined;
  }

  let redirectUri: string;
  try {
    const url = new URL(rawRedirect);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      (url.protocol === 'http:' && !loopback) ||
      url.username ||
      url.password ||
      url.pathname !== '/connections/trello/callback' ||
      url.search ||
      url.hash
    ) {
      throw new Error();
    }
    redirectUri = url.href;
  } catch {
    throw new Error('TRELLO_OAUTH_REDIRECT_URI must be the web /connections/trello/callback URL without query, fragment or credentials (HTTPS, or loopback HTTP)');
  }

  const endpoints = { ...TRELLO_ENDPOINTS };
  if (!isLive) {
    let missingOverride = false;
    for (const [key, field] of Object.entries(TRELLO_ENDPOINT_OVERRIDES)) {
      const val = env[field]?.trim();
      if (!val) {
        missingOverride = true;
        continue;
      }
      try {
        const url = new URL(val);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
        endpoints[key as keyof typeof endpoints] = url.href.replace(/\/$/, '');
      } catch {
        throw new Error(`${field} must be an HTTP(S) endpoint without credentials or fragment`);
      }
    }
    if (missingOverride) return undefined;
  }

  return {
    clientId,
    clientSecret,
    redirectUri,
    ...endpoints,
  };
}

function githubOAuth(env: Record<string, string | undefined>, isLive: boolean): GitHubOAuthConfig | undefined {
  const clientId = env.GITHUB_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_OAUTH_CLIENT_SECRET?.trim();
  const rawRedirect = env.GITHUB_OAUTH_REDIRECT_URI?.trim();

  if (!clientId || !clientSecret || !rawRedirect) {
    return undefined;
  }

  let redirectUri: string;
  try {
    const url = new URL(rawRedirect);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      (url.protocol === 'http:' && !loopback) ||
      url.username ||
      url.password ||
      url.pathname !== '/connections/github/callback' ||
      url.search ||
      url.hash
    ) {
      throw new Error();
    }
    redirectUri = url.href;
  } catch {
    throw new Error('GITHUB_OAUTH_REDIRECT_URI must be the web /connections/github/callback URL without query, fragment or credentials (HTTPS, or loopback HTTP)');
  }

  const endpoints = { ...GITHUB_ENDPOINTS };
  if (!isLive) {
    let missingOverride = false;
    for (const [key, field] of Object.entries(GITHUB_ENDPOINT_OVERRIDES)) {
      const val = env[field]?.trim();
      if (!val) {
        missingOverride = true;
        continue;
      }
      try {
        const url = new URL(val);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
        endpoints[key as keyof typeof endpoints] = url.href.replace(/\/$/, '');
      } catch {
        throw new Error(`${field} must be an HTTP(S) endpoint without credentials or fragment`);
      }
    }
    if (missingOverride) return undefined;
  }

  const scope = env.GITHUB_OAUTH_SCOPE?.trim() || GITHUB_OAUTH_DEFAULT_SCOPE;

  return {
    clientId,
    clientSecret,
    redirectUri,
    ...endpoints,
    scope,
  };
}

function telegramBotConfig(env: Record<string, string | undefined>, isLive: boolean): TelegramBotConfig | undefined {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const rawUsername = env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, '');
  const rawCallback = env.TELEGRAM_WEB_CALLBACK_URL?.trim();

  if (!botToken || !rawUsername || !rawCallback) {
    return undefined;
  }

  if (!/^\d{1,20}:[A-Za-z0-9_-]{10,200}$/.test(botToken)) {
    return undefined;
  }

  if (!/^[A-Za-z][A-Za-z0-9_]{2,31}$/.test(rawUsername)) {
    return undefined;
  }

  let callbackUrl: string;
  try {
    const url = new URL(rawCallback);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      (url.protocol === 'http:' && !loopback) ||
      url.username ||
      url.password ||
      url.pathname !== '/connections/telegram/callback' ||
      url.search ||
      url.hash
    ) {
      throw new Error();
    }
    callbackUrl = url.href;
  } catch {
    throw new Error('TELEGRAM_WEB_CALLBACK_URL must be the web /connections/telegram/callback URL without query, fragment or credentials (HTTPS, or loopback HTTP)');
  }

  const endpoints = { ...TELEGRAM_ENDPOINTS };
  if (!isLive) {
    const rawApiBase = env.TELEGRAM_API_BASE_URL?.trim();
    if (!rawApiBase) {
      return undefined;
    }
    try {
      endpoints.apiBaseUrl = parseSandboxLoopbackUrl(rawApiBase);
    } catch {
      throw new Error(
        'TELEGRAM_API_BASE_URL must be a loopback HTTP(S) endpoint without credentials, query, or fragment in sandbox mode',
      );
    }

    const rawDeepLinkBase = env.TELEGRAM_DEEPLINK_BASE_URL?.trim();
    if (rawDeepLinkBase) {
      try {
        const url = new URL(rawDeepLinkBase);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
        endpoints.deepLinkBaseUrl = url.href.replace(/\/+$/, '');
      } catch {
        throw new Error('TELEGRAM_DEEPLINK_BASE_URL must be an HTTP(S) endpoint without credentials or fragment');
      }
    }
  }

  return {
    botToken,
    botUsername: rawUsername,
    callbackUrl,
    ...endpoints,
  };
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

function parseSandboxLoopbackUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    !LOOPBACK_HOSTNAMES.has(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    rawUrl.includes('?') ||
    rawUrl.includes('#')
  ) {
    throw new Error();
  }
  return url.href.replace(/\/+$/, '');
}

export function isValidatedSandboxTelegramLoopback(
  runtimeMode: 'live' | 'sandbox',
  telegramBot?: TelegramBotConfig,
): boolean {
  if (runtimeMode !== 'sandbox' || !telegramBot?.apiBaseUrl) {
    return false;
  }
  try {
    parseSandboxLoopbackUrl(telegramBot.apiBaseUrl);
    return true;
  } catch {
    return false;
  }
}

function jiraOAuth(env: Record<string, string | undefined>, isLive: boolean): JiraOAuthConfig | undefined {
  const clientId = env.JIRA_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.JIRA_OAUTH_CLIENT_SECRET?.trim();
  const rawRedirect = env.JIRA_OAUTH_REDIRECT_URI?.trim();

  if (!clientId || !clientSecret || !rawRedirect) {
    return undefined;
  }

  let redirectUri: string;
  try {
    const url = new URL(rawRedirect);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      (url.protocol === 'http:' && !loopback) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error();
    }
    redirectUri = url.href;
  } catch {
    throw new Error('JIRA_OAUTH_REDIRECT_URI must be an HTTP(S) URL without query, fragment or credentials (HTTPS, or loopback HTTP)');
  }

  const mode = isLive ? 'live' : (env.JIRA_OAUTH_MODE === 'fixture' ? 'fixture' : 'live');
  const fixtureBaseUrl = env.JIRA_OAUTH_FIXTURE_BASE_URL?.trim();

  return {
    clientId,
    clientSecret,
    redirectUri,
    mode,
    fixtureBaseUrl: mode === 'fixture' ? fixtureBaseUrl : undefined,
  };
}
