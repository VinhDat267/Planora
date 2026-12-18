import { createHash } from 'node:crypto';
import { decryptCredentials } from '@wap/tool-adapters';
import { hasGoogleCredentialOrigin } from './gmail/credential-origin.js';
import { ToolOwnershipConflictError } from './plugins/tool-ownership.js';
import {
  ALL_TOOLS,
  GITHUB_OAUTH_TOOLS,
  GITHUB_TOOLS,
  GMAIL_TOOLS,
  MYCALENDAR_TOOLS,
  MYJIRA_TOOLS,
  MYSHEETS_TOOLS,
  NOTION_TOOLS,
  NOTION_OAUTH_TOOLS,
  TELEGRAM_TOOLS,
  TELEGRAM_OAUTH_TOOLS,
  TRELLO_TOOLS,
  TRELLO_OAUTH_TOOLS,
  SERVICE_REGISTRY,
  getToolsForService,
  isPlainObject,
  isServiceAccountDefinition,
  type AllowedScope,
  type ExternalConnectorRoutingEntry,
  type PluginKind,
  type PluginRuntimeContext,
  type ServiceDefinition,
  type ServicePlugin,
  type ToolDefinition,
} from '@wap/tool-schemas';
import type { PluginRegistry } from './plugins/registry.js';
import type { CredentialRepo } from '../db/repositories/credential-repo.js';
import type { NotionConnectionRepo } from '../db/repositories/notion-connection-repo.js';
import { createNotionConnectionLookup } from './notion/connection-reference.js';
import type { ServiceTransport } from './transports/types.js';
import { TRELLO_TRANSPORT } from './transports/trello.js';
import { SLACK_TRANSPORT } from './transports/slack.js';
import { GITHUB_TRANSPORT } from './transports/github.js';
import { SHEETS_TRANSPORT } from './transports/sheets.js';
import { CALENDAR_TRANSPORT } from './transports/calendar.js';
import { NOTION_TRANSPORT } from './transports/notion.js';
import { TELEGRAM_TRANSPORT } from './transports/telegram.js';
import { JIRA_TRANSPORT } from './transports/jira.js';

/**
 * Read-only Google Drive / Docs tools exposed via mysheets OAuth (drive.file scope).
 * Always remained enabled when mysheets connection is active.
 */
export const MYSHEETS_DRIVE_READ_TOOLS = new Set([
  'mysheets.list_drive_files',
  'mysheets.get_doc',
]);

/**
 * High-risk Google Drive / Docs write tools exposed via mysheets OAuth.
 * All 4 tools (create_drive_folder, create_doc, append_doc_text, move_drive_file)
 * are temporarily blocked by default (Dual Kill-Switch OFF) until target allowlist
 * and Docs API atomic append are enabled.
 */
export const MYSHEETS_DRIVE_WRITE_TOOLS = new Set([
  'mysheets.create_drive_folder',
  'mysheets.create_doc',
  'mysheets.append_doc_text',
  'mysheets.move_drive_file',
]);

const MYSHEETS_DRIVE_TOOLS = new Set([
  ...MYSHEETS_DRIVE_READ_TOOLS,
  ...MYSHEETS_DRIVE_WRITE_TOOLS,
]);

export const SERVICE_TRANSPORTS: Record<string, ServiceTransport> = Object.fromEntries(
  [TRELLO_TRANSPORT, SLACK_TRANSPORT, GITHUB_TRANSPORT, SHEETS_TRANSPORT, CALENDAR_TRANSPORT, NOTION_TRANSPORT, TELEGRAM_TRANSPORT, JIRA_TRANSPORT].map(transport => [transport.id, transport]),
);

export interface GetRegisteredServicesOptions {
  pluginRegistry?: PluginRegistry;
}

export function pluginToServiceDefinition(plugin: ServicePlugin): ServiceDefinition {
  const scopes =
    plugin.auth && 'scopes' in plugin.auth && Array.isArray(plugin.auth.scopes)
      ? plugin.auth.scopes
      : [];
  const scopeKey =
    plugin.auth && 'scopeKey' in plugin.auth && typeof plugin.auth.scopeKey === 'string' && plugin.auth.scopeKey
      ? plugin.auth.scopeKey
      : 'resources';
  const scopeLabel =
    plugin.auth && 'scopeLabel' in plugin.auth && typeof plugin.auth.scopeLabel === 'string' && plugin.auth.scopeLabel
      ? plugin.auth.scopeLabel
      : 'Resource ID';
  const scopePattern =
    plugin.auth && 'scopePattern' in plugin.auth ? plugin.auth.scopePattern : undefined;
  const credentialFields =
    plugin.auth && 'credentialFields' in plugin.auth && Array.isArray(plugin.auth.credentialFields)
      ? plugin.auth.credentialFields
      : [];

  return {
    id: plugin.id,
    name: plugin.displayName,
    description: plugin.description,
    connection: plugin.ui.connectMode === 'oauth2' ? 'personal' : 'shared',
    scopes,
    scopeKey,
    scopeLabel,
    ...(scopePattern ? { scopePattern } : {}),
    credentialFields,
    intentKeywords: plugin.routing?.keywords?.length ? [...plugin.routing.keywords] : [plugin.id],
    ...(plugin.routing?.intentPatterns ? { intentPatterns: plugin.routing.intentPatterns } : {}),
    ...(plugin.routing?.fallbackKeywords ? { fallbackIntentKeywords: plugin.routing.fallbackKeywords } : {}),
  };
}

export function getRegisteredServices(options?: GetRegisteredServicesOptions): ServiceDefinition[] {
  const base = SERVICE_REGISTRY.filter((service) => SERVICE_TRANSPORTS[service.id]);
  if (!options?.pluginRegistry) {
    return base;
  }
  const seenIds = new Set(base.map((service) => service.id));
  const extra: ServiceDefinition[] = [];
  for (const plugin of options.pluginRegistry.list()) {
    const kind = plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
    if (kind === 'legacy_bridge' || kind === 'external' || seenIds.has(plugin.id)) {
      continue;
    }
    seenIds.add(plugin.id);
    extra.push(pluginToServiceDefinition(plugin));
  }
  return extra.length > 0 ? [...base, ...extra] : base;
}

export function getRegisteredService(id: string) {
  const definition = getRegisteredServices().find((service) => service.id === id);
  return definition ? { definition, transport: SERVICE_TRANSPORTS[id]! } : undefined;
}

export function isServiceAccountService(definitionOrId: ServiceDefinition | string): boolean {
  const def = typeof definitionOrId === 'string' ? getRegisteredService(definitionOrId)?.definition : definitionOrId;
  return isServiceAccountDefinition(def ?? definitionOrId);
}

export function normalizeAllowedScope(definition: ServiceDefinition, value: unknown): AllowedScope | null {
  const { scopeKey, scopePattern } = definition;
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)[scopeKey]
      : null;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every(entry => typeof entry === 'string' && entry.trim())) return null;
  const entries = [...new Set(raw.map((entry: string) => entry.trim()))];
  // RegExp instances with g/y flags must not carry state between entries or requests.
  if (scopePattern && !entries.every(entry => new RegExp(scopePattern.source, scopePattern.flags).test(entry))) return null;
  return { [scopeKey]: [...new Set(entries.map(entry => definition.normalizeScopeEntry?.(entry) ?? entry))] };
}

export function hasValidCredentials(fields: readonly { key: string; pattern?: string }[], value: unknown): value is Record<string, string> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && fields.every(
    ({ key, pattern }) => typeof (value as Record<string, unknown>)[key] === 'string' && Boolean((value as Record<string, string>)[key]?.trim()) && (!pattern || new RegExp(pattern).test((value as Record<string, string>)[key]!)),
  );
}

export interface CatalogEntryResolution {
  tools: ToolDefinition[];
  credentialId: string;
  identityVersion?: number;
  authConfigHash?: string;
  scopeHash?: string;
  /** Server-memory snapshot of the validated DB credential row (NEVER serialize into plan_json). */
  expectedCredential?: { id?: string; config: string };
}

/**
 * Computes canonical non-reversible SHA-256 fingerprints of shared-service credentials and normalized scope.
 * Shared between resolveSharedServiceCatalogEntry and AdapterFactory so runtime and preview match exactly.
 */
export function computeSharedCredentialFingerprint(
  definition: ServiceDefinition,
  decryptedConfig: Record<string, unknown>,
  normalizedScope: AllowedScope,
): { authConfigHash: string; scopeHash: string } {
  const authPayload = Object.fromEntries(
    definition.credentialFields
      .map((field) => field.key)
      .sort()
      .map((key) => [key, String(decryptedConfig[key] ?? '')]),
  );
  const authConfigHash = createHash('sha256')
    .update(JSON.stringify(authPayload))
    .digest('hex');
  const canonicalScope = Object.fromEntries(
    Object.entries(normalizedScope)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, Array.isArray(v) ? [...v].sort() : v]),
  );
  const scopeHash = createHash('sha256')
    .update(JSON.stringify(canonicalScope))
    .digest('hex');
  return { authConfigHash, scopeHash };
}

/**
 * Resolves a single shared/service-account SERVICE_REGISTRY entry for the requested workspace mode.
 * Shared by getConfiguredToolCatalog and LegacyServiceBridge so parity stays exact.
 */
export async function resolveSharedServiceCatalogEntry(
  definition: ServiceDefinition,
  credentialRepo: CredentialRepo | undefined,
  encryptionKey: string | undefined,
  scope?: {
    workspaceMode?: 'legacy' | 'personal' | 'organization';
    workspaceId?: string | null;
    userId?: string;
    includeExtended?: boolean;
  },
): Promise<CatalogEntryResolution | null> {
  if (!credentialRepo || encryptionKey === undefined) return null;
  const mode = scope?.workspaceMode ?? 'legacy';
  if (mode === 'personal' && isServiceAccountService(definition)) return null;

  let record: any;
  if (mode === 'personal') {
    if (!scope?.userId) return null;
    record = await credentialRepo.getPersonalCredentials(definition.id, scope.userId);
  } else if (mode === 'organization') {
    if (!scope?.workspaceId) return null;
    record = await credentialRepo.getCredentials(definition.id, scope.workspaceId);
  } else {
    record = await credentialRepo.getCredentials(definition.id);
  }
  if (!record || (record.status !== undefined && record.status !== 'active')) return null;

  try {
    const config = decryptCredentials(record.config, encryptionKey);
    if (!hasValidCredentials(definition.credentialFields, config)) return null;
    const normalizedScope = normalizeAllowedScope(definition, config.allowedScope);
    if (!normalizedScope) return null;

    const { authConfigHash, scopeHash } = computeSharedCredentialFingerprint(
      definition,
      config,
      normalizedScope,
    );

    const tools = getToolsForService(definition.id, {
      includeExtended: Boolean(scope?.includeExtended),
    });
    const resolvedTools = tools.length > 0 ? tools : ALL_TOOLS.filter((t) => t.service === definition.id);
    return {
      tools: resolvedTools,
      credentialId: typeof record.id === 'string' && record.id ? record.id : `shared:${definition.id}`,
      identityVersion: 1,
      authConfigHash,
      scopeHash,
      expectedCredential: {
        ...(typeof record.id === 'string' && record.id ? { id: record.id } : {}),
        config: record.config,
      },
    };
  } catch {
    // Corrupt or stale credentials do not authorize a service.
    console.warn(
      `[registered-services] Cannot decrypt stored credentials for '${definition.id}'; skipping service.`,
    );
    return null;
  }
}

export async function resolveGmailCatalogEntry(
  credentialRepo: CredentialRepo | undefined,
  encryptionKey: string | undefined,
  options: { userId?: string; gmailEnabled?: boolean; gmailOAuthClientId?: string },
): Promise<CatalogEntryResolution | null> {
  if (!options.userId || !options.gmailEnabled || !credentialRepo) return null;
  const gmail = await credentialRepo.getPersonalCredentials('gmail', options.userId);
  if (!gmail || gmail.status !== 'active') return null;
  try {
    if (typeof gmail.config === 'string' && encryptionKey) {
      decryptCredentials(gmail.config, encryptionKey);
    }
    if (
      options.gmailOAuthClientId &&
      (!encryptionKey ||
        !hasGoogleCredentialOrigin(gmail.config, encryptionKey, options.gmailOAuthClientId))
    ) {
      console.warn(
        '[registered-services] Gmail credential OAuth clientId mismatch; skipping service.',
      );
      return null;
    }
    return {
      tools: [...GMAIL_TOOLS],
      credentialId: typeof gmail.id === 'string' && gmail.id ? gmail.id : 'gmail',
      identityVersion: 1,
    };
  } catch {
    // stale or unreadable connection does not add tools
    console.warn(
      "[registered-services] Cannot decrypt stored credentials for 'gmail'; skipping service.",
    );
    return null;
  }
}

export async function resolveMyCalendarCatalogEntry(
  credentialRepo: CredentialRepo | undefined,
  encryptionKey: string | undefined,
  options: { userId?: string; mycalendarEnabled?: boolean; mycalendarOAuthClientId?: string },
): Promise<CatalogEntryResolution | null> {
  if (!options.userId || !options.mycalendarEnabled || !credentialRepo || encryptionKey === undefined) {
    return null;
  }
  const mycal = await credentialRepo.getPersonalCredentials('mycalendar', options.userId);
  if (!mycal || mycal.status !== 'active') return null;
  try {
    const config = decryptCredentials(mycal.config, encryptionKey);
    if (
      options.mycalendarOAuthClientId &&
      (!encryptionKey ||
        !hasGoogleCredentialOrigin(mycal.config, encryptionKey, options.mycalendarOAuthClientId))
    ) {
      console.warn(
        '[registered-services] MyCalendar credential OAuth clientId mismatch; skipping service.',
      );
      return null;
    }
    const calendars: string[] = Array.isArray(config.allowedScope?.calendars)
      ? config.allowedScope.calendars
      : Array.isArray(config.selectedCalendars)
        ? config.selectedCalendars.map((c: any) => c.id)
        : [];
    if (calendars.length === 0) return null;
    return {
      tools: [...MYCALENDAR_TOOLS],
      credentialId: typeof mycal.id === 'string' && mycal.id ? mycal.id : 'mycalendar',
      identityVersion: 1,
    };
  } catch {
    // stale or unreadable connection does not add tools
    console.warn(
      "[registered-services] Cannot decrypt stored credentials for 'mycalendar'; skipping service.",
    );
    return null;
  }
}

export async function resolveMySheetsCatalogEntry(
  credentialRepo: CredentialRepo | undefined,
  encryptionKey: string | undefined,
  options: {
    userId?: string;
    mysheetsEnabled?: boolean;
    mysheetsOAuthClientId?: string;
    enableMySheetsDriveWriteTools?: boolean;
  },
): Promise<CatalogEntryResolution | null> {
  if (!options.userId || !options.mysheetsEnabled || !credentialRepo || encryptionKey === undefined) {
    return null;
  }
  const mysheets = await credentialRepo.getPersonalCredentials('mysheets', options.userId);
  if (!mysheets || mysheets.status !== 'active') return null;
  try {
    const config = decryptCredentials(mysheets.config, encryptionKey);
    if (
      options.mysheetsOAuthClientId &&
      (!encryptionKey ||
        !hasGoogleCredentialOrigin(mysheets.config, encryptionKey, options.mysheetsOAuthClientId))
    ) {
      console.warn(
        '[registered-services] MySheets credential OAuth clientId mismatch; skipping service.',
      );
      return null;
    }
    const spreadsheets: string[] = Array.isArray(config.allowedScope?.spreadsheets)
      ? config.allowedScope.spreadsheets
      : Array.isArray(config.selectedSpreadsheets)
        ? config.selectedSpreadsheets.map((s: any) => s.id)
        : [];
    const driveWriteEnabled =
      typeof options.enableMySheetsDriveWriteTools === 'boolean'
        ? options.enableMySheetsDriveWriteTools
        : process.env.ENABLE_MYSHEETS_DRIVE_WRITE_TOOLS === 'true' ||
          process.env.ENABLE_MYSHEETS_DRIVE_WRITE_TOOLS === 'on';
    const allowedMySheetsTools = MYSHEETS_TOOLS.filter(
      (tool) => driveWriteEnabled || !MYSHEETS_DRIVE_WRITE_TOOLS.has(tool.name),
    );
    const driveTools = allowedMySheetsTools.filter((tool) => MYSHEETS_DRIVE_TOOLS.has(tool.name));
    return {
      tools: spreadsheets.length > 0 ? allowedMySheetsTools : driveTools,
      credentialId: typeof mysheets.id === 'string' && mysheets.id ? mysheets.id : 'mysheets',
      identityVersion: 1,
    };
  } catch {
    // stale or unreadable connection does not add tools
    console.warn(
      "[registered-services] Cannot decrypt stored credentials for 'mysheets'; skipping service.",
    );
    return null;
  }
}

export async function resolveTrelloCatalogEntry(
  credentialRepo: CredentialRepo | undefined,
  encryptionKey: string | undefined,
  options: {
    userId?: string;
    workspaceMode?: 'legacy' | 'personal' | 'organization';
    workspaceId?: string | null;
    trelloTeamRepo?: any;
    trelloOAuthClient?: any;
    trelloTokens?: any;
    trelloConnection?: (userId: string, scopeId?: string) => Promise<any>;
  },
): Promise<CatalogEntryResolution | null> {
  if (!options.userId) return null;
  const trelloScopeId =
    options.workspaceMode === 'organization' && options.workspaceId
      ? options.workspaceId
      : options.workspaceMode === 'personal' && options.userId
        ? `personal:${options.userId}`
        : undefined;
  if (options.trelloConnection) {
    try {
      const trello = trelloScopeId
        ? await options.trelloConnection(options.userId, trelloScopeId)
        : await options.trelloConnection(options.userId);
      if (trello?.status === 'connected' && trello.connection?.boardIds?.length > 0) {
        return {
          tools: [...TRELLO_TOOLS, ...TRELLO_OAUTH_TOOLS],
          credentialId:
            typeof trello.connection?.credentialId === 'string' && trello.connection.credentialId
              ? trello.connection.credentialId
              : 'trello',
          identityVersion: 1,
        };
      }
    } catch {
      // ignore
    }
    return null;
  }
  if (options.trelloTeamRepo && options.trelloOAuthClient && options.trelloTokens && credentialRepo && encryptionKey !== undefined) {
    const cred = await credentialRepo.getPersonalCredentials('trello', options.userId);
    if (cred && cred.status === 'active') {
      try {
        const scope = trelloScopeId
          ? await options.trelloTeamRepo.get(trelloScopeId)
          : await options.trelloTeamRepo.get();
        if (scope && scope.boards && scope.boards.length > 0) {
          const dec = decryptCredentials(cred.config, encryptionKey);
          if (dec.refreshToken) {
            const provider = options.trelloTokens.forConnection(options.userId, cred.id, dec.refreshToken);
            const accessToken = await provider.getAccessToken();
            const callerBoards = await options.trelloOAuthClient.boards(
              accessToken,
              scope.workspaceId,
              AbortSignal.timeout(10_000),
            );
            if (scope.boards.some((b: any) => callerBoards.some((cb: any) => cb.id === b.boardId && cb.member === true))) {
              return {
                tools: [...TRELLO_TOOLS, ...TRELLO_OAUTH_TOOLS],
                credentialId: typeof cred.id === 'string' && cred.id ? cred.id : 'trello',
                identityVersion: 1,
              };
            }
          }
        }
      } catch {
        // stale or unreadable connection does not add tools
      }
    }
  }
  return null;
}

export async function resolveGitHubCatalogEntry(
  credentialRepo: CredentialRepo | undefined,
  encryptionKey: string | undefined,
  options: {
    userId?: string;
    workspaceMode?: 'legacy' | 'personal' | 'organization';
    workspaceId?: string | null;
    githubTeamRepo?: any;
    githubOAuthClient?: any;
    githubTokens?: any;
    githubConnection?: (userId: string, scopeId?: string) => Promise<any>;
  },
): Promise<CatalogEntryResolution | null> {
  if (!options.userId) return null;
  const githubScopeId =
    options.workspaceMode === 'organization'
      ? options.workspaceId ?? undefined
      : options.userId
        ? `personal:${options.userId}`
        : undefined;
  if (options.githubConnection) {
    try {
      const github = githubScopeId
        ? await options.githubConnection(options.userId, githubScopeId)
        : options.workspaceMode === 'organization'
          ? null
          : await options.githubConnection(options.userId);
      if (github?.status === 'connected' && github.connection?.repos?.length > 0) {
        return {
          tools: [...GITHUB_TOOLS, ...GITHUB_OAUTH_TOOLS],
          credentialId:
            typeof github.connection?.credentialId === 'string' && github.connection.credentialId
              ? github.connection.credentialId
              : 'github',
          identityVersion: 1,
        };
      }
    } catch {
      // ignore
    }
    return null;
  }
  if (options.githubTeamRepo && options.githubOAuthClient && options.githubTokens && credentialRepo && encryptionKey !== undefined) {
    const cred = await credentialRepo.getPersonalCredentials('github', options.userId);
    if (cred && cred.status === 'active') {
      try {
        const teamRepos = typeof options.githubTeamRepo.repos === 'function'
          ? await options.githubTeamRepo.repos()
          : githubScopeId
            ? (await options.githubTeamRepo.get?.(githubScopeId))?.repos ?? []
            : [];
        if (Array.isArray(teamRepos) && teamRepos.length > 0) {
          const dec = decryptCredentials(cred.config, encryptionKey);
          if (dec.accessToken) {
            const provider = options.githubTokens.forConnection(options.userId, cred.id, {
              accessToken: dec.accessToken,
              refreshToken: dec.refreshToken,
            });
            const accessToken = await provider.getAccessToken();
            const fetchRepos =
              typeof options.githubOAuthClient.repos === 'function'
                ? options.githubOAuthClient.repos
                : options.githubOAuthClient.repositories;
            const callerRepos = await fetchRepos.call(
              options.githubOAuthClient,
              accessToken,
              AbortSignal.timeout(10_000),
            );
            if (
              teamRepos.some((r: any) =>
                callerRepos.some(
                  (cr: any) =>
                    (String(cr.fullName || '').toLowerCase() === String(r.fullName || '').toLowerCase() ||
                      String(cr.id) === String(r.repoId ?? r.id)) &&
                    cr.member !== false,
                ),
              )
            ) {
              return {
                tools: [...GITHUB_TOOLS, ...GITHUB_OAUTH_TOOLS],
                credentialId: typeof cred.id === 'string' && cred.id ? cred.id : 'github',
                identityVersion: 1,
              };
            }
          }
        }
      } catch {
        // stale or unreadable connection does not add tools
      }
    }
  }
  return null;
}

export async function resolveTelegramCatalogEntry(
  credentialRepo: CredentialRepo | undefined,
  encryptionKey: string | undefined,
  options: {
    userId?: string;
    telegramEnabled?: boolean;
    telegramConnection?: (userId: string) => Promise<any>;
  },
): Promise<CatalogEntryResolution | null> {
  if (!options.userId) return null;
  if (options.telegramConnection) {
    try {
      const tg = await options.telegramConnection(options.userId);
      if (tg?.status === 'connected' && tg.connection?.chatIds?.length > 0) {
        return {
          tools: [...TELEGRAM_TOOLS, ...TELEGRAM_OAUTH_TOOLS],
          credentialId:
            typeof tg.connection?.credentialId === 'string' && tg.connection.credentialId
              ? tg.connection.credentialId
              : 'telegram',
          identityVersion: 1,
        };
      }
    } catch {
      // ignore
    }
    return null;
  }
  if (options.telegramEnabled !== false && credentialRepo && encryptionKey !== undefined) {
    const cred = await credentialRepo.getPersonalCredentials('telegram', options.userId);
    if (cred && cred.status === 'active') {
      try {
        const config = decryptCredentials(cred.config, encryptionKey);
        const chats = Array.isArray(config.selectedChats)
          ? config.selectedChats
          : Array.isArray(config.allowedScope?.chats)
            ? config.allowedScope.chats
            : [];
        if (chats.length > 0) {
          return {
            tools: [...TELEGRAM_TOOLS],
            credentialId: typeof cred.id === 'string' && cred.id ? cred.id : 'telegram',
            identityVersion: 1,
          };
        }
      } catch {
        // stale or unreadable connection does not add tools
      }
    }
  }
  return null;
}

export async function resolveNotionPersonalCatalogEntry(options: {
  userId?: string;
  workspaceMode?: 'legacy' | 'personal' | 'organization';
  notionEnabled?: boolean;
  notionConnectionRepo?: Pick<NotionConnectionRepo, 'getActive'>;
  notionConnection?: (userId: string) => Promise<any>;
}): Promise<CatalogEntryResolution | null> {
  if (!options.userId || options.notionEnabled === false || options.workspaceMode === 'organization') {
    return null;
  }
  const notionLookup =
    options.notionConnection ??
    (options.notionConnectionRepo
      ? createNotionConnectionLookup({ repo: options.notionConnectionRepo })
      : undefined);
  if (!notionLookup) return null;
  try {
    const notion = await notionLookup(options.userId);
    if (notion?.status === 'connected' && notion.connection?.databaseIds?.length > 0) {
      return {
        tools: [...NOTION_TOOLS, ...NOTION_OAUTH_TOOLS],
        credentialId:
          typeof notion.connection?.credentialId === 'string' && notion.connection.credentialId
            ? notion.connection.credentialId
            : 'notion',
        identityVersion:
          typeof notion.connection?.identityVersion === 'number'
            ? notion.connection.identityVersion
            : 1,
      };
    }
  } catch {
    // ignore
  }
  return null;
}

export async function resolveMyJiraCatalogEntry(options: {
  userId?: string;
  workspaceId?: string | null;
  workspaceMode?: 'legacy' | 'personal' | 'organization';
  myjiraEnabled?: boolean;
  jiraWorkspaceRepo?: {
    getCapabilities: (workspaceId: string, userId: string) => Promise<{ sites?: unknown[] } | null>;
  };
  myjiraConnection?: (userId: string, workspaceId?: string | null) => Promise<any>;
}): Promise<CatalogEntryResolution | null> {
  if (!options.userId || !options.myjiraEnabled) return null;
  if (options.workspaceMode !== 'organization' || !options.workspaceId) return null;
  if (options.myjiraConnection) {
    try {
      const myjira = await options.myjiraConnection(options.userId, options.workspaceId);
      const isConnected =
        myjira?.status === 'connected' ||
        myjira?.connectionState === 'connected' ||
        myjira?.connected === true;
      const sites = myjira?.sites;
      const projects = myjira?.projects;
      const hasSitesOrProjects =
        (Array.isArray(sites) && sites.length > 0) ||
        (Array.isArray(projects) && projects.length > 0);
      if (isConnected && hasSitesOrProjects) {
        return {
          tools: [...MYJIRA_TOOLS],
          credentialId:
            typeof myjira?.grantId === 'string' && myjira.grantId
              ? myjira.grantId
              : typeof myjira?.credentialId === 'string' && myjira.credentialId
                ? myjira.credentialId
                : 'myjira',
          identityVersion: 1,
        };
      }
    } catch {
      // ignore
    }
    return null;
  }
  if (options.jiraWorkspaceRepo && options.workspaceId) {
    try {
      const caps = await options.jiraWorkspaceRepo.getCapabilities(options.workspaceId, options.userId);
      if (caps && Array.isArray(caps.sites) && caps.sites.length > 0) {
        return {
          tools: [...MYJIRA_TOOLS],
          credentialId: `myjira:${options.workspaceId}`,
          identityVersion: 1,
        };
      }
    } catch {
      // stale or unauthorized workspace does not add tools
    }
  }
  return null;
}

/** Only scoped, configured services may be described to the live planner. */
export async function getConfiguredToolCatalog(
  credentialRepo: CredentialRepo,
  encryptionKey: string,
  scope?: {
    workspaceMode?: 'legacy' | 'personal' | 'organization';
    workspaceId?: string | null;
    userId?: string;
    myjiraEnabled?: boolean;
  }
) {
  const available = new Set<string>();
  for (const definition of getRegisteredServices()) {
    if (definition.id === 'trello' || definition.id === 'github' || definition.id === 'telegram') continue;
    if (definition.id === 'jira') continue;
    const resolved = await resolveSharedServiceCatalogEntry(definition, credentialRepo, encryptionKey, scope);
    if (resolved) {
      available.add(definition.id);
    }
  }
  return ALL_TOOLS.filter((tool) => available.has(tool.service));
}

export interface ToolCatalogOptions {
  userId?: string;
  workspaceMode?: 'legacy' | 'personal' | 'organization';
  rawWorkspaceMode?: 'legacy' | 'personal' | 'organization';
  workspaceId?: string | null;
  runtimeMode?: 'sandbox' | 'live';
  phase?: 'catalog' | 'planning' | 'execution';
  signal?: AbortSignal;
  gmailEnabled: boolean;
  gmailOAuthClientId?: string;
  mycalendarEnabled?: boolean;
  mycalendarOAuthClientId?: string;
  mycalendarConnection?: (userId: string) => Promise<any>;
  mysheetsEnabled?: boolean;
  mysheetsOAuthClientId?: string;
  /** Server-owned kill-switch for the 4 MySheets Drive/Docs write tools (defaults to false). */
  enableMySheetsDriveWriteTools?: boolean;
  trelloEnabled?: boolean;
  trelloTeamRepo?: any;
  trelloOAuthClient?: any;
  trelloTokens?: any;
  trelloConnection?: (userId: string, scopeId?: string) => Promise<any>;
  githubEnabled?: boolean;
  githubTeamRepo?: any;
  githubOAuthClient?: any;
  githubTokens?: any;
  githubConnection?: (userId: string, scopeId?: string) => Promise<any>;
  telegramEnabled?: boolean;
  telegramConnection?: (userId: string) => Promise<any>;
  notionEnabled?: boolean;
  notionConnectionRepo?: Pick<NotionConnectionRepo, 'getActive'>;
  notionConnection?: (userId: string) => Promise<any>;
  myjiraEnabled?: boolean;
  jiraWorkspaceRepo?: {
    getCapabilities: (workspaceId: string, userId: string) => Promise<{ sites?: unknown[] } | null>;
  };
  myjiraConnection?: (userId: string, workspaceId?: string | null) => Promise<any>;
  /** Optional PluginRegistry used to merge active non-legacy plugin tools cleanly without affecting legacy output. */
  pluginRegistry?: PluginRegistry;
}

export interface ResolvedToolCatalog {
  tools: ToolDefinition[];
  terminalOnlyTools: Set<string>;
  externalConnectors: ExternalConnectorRoutingEntry[];
}

/**
 * Resolves the caller's tool catalog together with Phase 3 metadata
 * (`terminalOnlyTools` for HTTP 202 async-order validation and external connector
 * routing entries for generic prompt/router metadata).
 */
export async function resolveToolCatalogFor(
  credentialRepo: CredentialRepo,
  encryptionKey: string,
  options: ToolCatalogOptions,
): Promise<ResolvedToolCatalog> {
  let catalog = (
    await getConfiguredToolCatalog(credentialRepo, encryptionKey, {
      workspaceMode: options.workspaceMode,
      workspaceId: options.workspaceId,
      userId: options.userId,
      myjiraEnabled: options.myjiraEnabled,
    })
  ).filter(
    (tool) =>
      tool.service !== 'trello' &&
      tool.service !== 'github' &&
      tool.service !== 'telegram' &&
      tool.service !== 'jira'
  );
  if (options.userId) {
    const gmail = await resolveGmailCatalogEntry(credentialRepo, encryptionKey, options);
    if (gmail) catalog = [...catalog, ...gmail.tools];

    const mycal = await resolveMyCalendarCatalogEntry(credentialRepo, encryptionKey, options);
    if (mycal) catalog = [...catalog, ...mycal.tools];

    const mysheets = await resolveMySheetsCatalogEntry(credentialRepo, encryptionKey, options);
    if (mysheets) catalog = [...catalog, ...mysheets.tools];

    const trello = await resolveTrelloCatalogEntry(credentialRepo, encryptionKey, options);
    if (trello) catalog = [...catalog, ...trello.tools];

    const github = await resolveGitHubCatalogEntry(credentialRepo, encryptionKey, options);
    if (github) catalog = [...catalog, ...github.tools];

    const telegram = await resolveTelegramCatalogEntry(credentialRepo, encryptionKey, options);
    if (telegram) catalog = [...catalog, ...telegram.tools];

    const notion = await resolveNotionPersonalCatalogEntry(options);
    if (notion) {
      catalog = [...catalog.filter((t) => t.service !== 'notion'), ...notion.tools];
    }

    const myjira = await resolveMyJiraCatalogEntry(options);
    if (myjira) catalog = [...catalog, ...myjira.tools];
  }

  const terminalOnlyTools = new Set<string>();
  const externalConnectors: ExternalConnectorRoutingEntry[] = [];

  if (options.pluginRegistry) {
    const hasNonLegacy = options.pluginRegistry.list().some((plugin) => {
      const kind = plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
      return kind !== 'legacy_bridge';
    });
    if (hasNonLegacy) {
      const runtimeCtx: PluginRuntimeContext = {
        userId: options.userId,
        workspaceMode: options.workspaceMode ?? 'legacy',
        ...(options.rawWorkspaceMode !== undefined
          ? { rawWorkspaceMode: options.rawWorkspaceMode }
          : {}),
        workspaceId: options.workspaceId ?? null,
        runtimeMode: options.runtimeMode,
        phase: options.phase ?? 'catalog',
        signal: options.signal,
      };
      const resolvedExtra = await options.pluginRegistry.resolveForPlugins(runtimeCtx, {
        kinds: new Set<PluginKind>(['native', 'external']),
        faultIsolate: true,
      });
      for (const [toolName, claimants] of resolvedExtra.toolConflicts) {
        console.warn(
          `[registered-services] Skipping contested tool '${toolName}' claimed by multiple plugins (${claimants.join(', ')}).`,
        );
      }
      for (const [pluginId, err] of resolvedExtra.errorsByPlugin) {
        if (resolvedExtra.resolvedPluginIds.has(pluginId) && err instanceof ToolOwnershipConflictError) {
          continue;
        }
        console.warn(
          `[registered-services] Skipping unavailable plugin '${pluginId}' during catalog resolution.`,
        );
      }
      const seenTools = new Set(catalog.map((tool) => tool.name));
      for (const tool of resolvedExtra.runtime.tools) {
        if (!seenTools.has(tool.name)) {
          catalog = [...catalog, tool];
          seenTools.add(tool.name);
        }
      }
      for (const toolName of resolvedExtra.runtime.terminalOnlyTools) {
        terminalOnlyTools.add(toolName);
      }
      const seenConnectors = new Set<string>();
      for (const binding of Object.values(resolvedExtra.runtime.bindings)) {
        if (binding?.pluginId !== 'external') continue;
        const entry = binding.metadata?.externalConnector;
        if (
          isPlainObject(entry) &&
          typeof entry.connectorId === 'string' &&
          typeof entry.slug === 'string' &&
          typeof entry.displayName === 'string' &&
          Array.isArray(entry.keywords) &&
          !seenConnectors.has(entry.connectorId)
        ) {
          seenConnectors.add(entry.connectorId);
          externalConnectors.push({
            connectorId: entry.connectorId,
            slug: entry.slug,
            displayName: entry.displayName,
            keywords: entry.keywords.filter((kw): kw is string => typeof kw === 'string'),
          });
        }
      }
    }
  }

  return {
    tools: catalog,
    terminalOnlyTools,
    externalConnectors,
  };
}

/**
 * The catalog one caller may plan with: the shared services exactly as
 * getConfiguredToolCatalog, plus Gmail only when Gmail is enabled and this
 * caller has an active connection of their own, plus MyCalendar only when
 * MyCalendar is enabled and this caller has selected at least 1 calendar.
 */
export async function getToolCatalogFor(
  credentialRepo: CredentialRepo,
  encryptionKey: string,
  options: ToolCatalogOptions,
): Promise<ToolDefinition[]> {
  return (await resolveToolCatalogFor(credentialRepo, encryptionKey, options)).tools;
}
