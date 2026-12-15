import type { LLMProvider } from '@wap/planner';
import {
  GMAIL_SERVICE,
  MYCALENDAR_SERVICE,
  MYJIRA_SERVICE,
  MYSHEETS_SERVICE,
  MYSLACK_CORE_READ_TOOLS,
  MYSLACK_DECLARED_TOOLS,
  listPersonalOptInMetadata,
  listServiceRegistryMetadata,
  type AdapterExecutor,
  type GenericConnectionBinding,
  type PluginAuthSpec,
  type PluginExecutionContext,
  type PluginRuntimeContext,
  type ResolvedPluginRuntime,
  type ServicePlugin,
  type ServiceRegistryMetadata,
  type ToolDefinition,
} from '@wap/tool-schemas';
import type { CredentialRepo } from '../../db/repositories/credential-repo.js';
import type { NotionConnectionRepo } from '../../db/repositories/notion-connection-repo.js';
import type { AdapterContext } from '../adapter-factory.js';
import {
  createJiraGuardedProvider,
  type JiraGuardedProviderOptions,
} from '../jira/jira-provider-guard.js';
import {
  resolveGitHubCatalogEntry,
  resolveGmailCatalogEntry,
  resolveMyCalendarCatalogEntry,
  resolveMyJiraCatalogEntry,
  resolveMySheetsCatalogEntry,
  resolveNotionPersonalCatalogEntry,
  resolveSharedServiceCatalogEntry,
  resolveTelegramCatalogEntry,
  resolveTrelloCatalogEntry,
  type CatalogEntryResolution,
} from '../registered-services.js';

export interface LegacyAdapterFactoryLike {
  getAdapterForService: (
    serviceName: string,
    context?: AdapterContext,
  ) => Promise<AdapterExecutor> | AdapterExecutor;
}

export interface LegacyServiceBridgeDeps {
  credentialRepo?: CredentialRepo;
  encryptionKey?: string;
  adapterFactory?: LegacyAdapterFactoryLike;
  runtimeMode?: 'sandbox' | 'live';
  gmailEnabled?: boolean;
  gmailOAuthClientId?: string;
  mycalendarEnabled?: boolean;
  mycalendarOAuthClientId?: string;
  mycalendarConnection?: (userId: string) => Promise<any>;
  mysheetsEnabled?: boolean;
  mysheetsOAuthClientId?: string;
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
  jiraLlmEgressEnabled?: boolean;
  jiraPlanningAllowed?: boolean | ((ctx: PluginRuntimeContext) => boolean);
  jiraWorkspaceRepo?: {
    getCapabilities: (workspaceId: string, userId: string) => Promise<{ sites?: unknown[] } | null>;
  };
  myjiraConnection?: (userId: string, workspaceId?: string | null) => Promise<any>;
  myslackEnabled?: boolean;
  myslackWritesEnabled?: boolean;
  myslackConnection?: (userId: string) => Promise<{ connected?: boolean; credentialId?: string } | null>;
}

const MYSLACK_PLUGIN_ID = 'myslack';
const NATIVE_BINDING_PREFIX = 'native:';

function authSpecForMetadata(meta: ServiceRegistryMetadata): PluginAuthSpec {
  if (meta.authKind === 'personal_oauth' || meta.authKind === 'personal_opt_in') {
    return { mode: 'oauth2', supportsPersonal: true, supportsOrganization: true };
  }
  if (meta.authKind === 'personal_pairing') {
    return { mode: 'pairing' };
  }
  return {
    mode: 'shared_key',
    credentialFields: meta.definition.credentialFields,
    scopeKey: meta.definition.scopeKey,
    scopeLabel: meta.definition.scopeLabel,
    ...(meta.definition.scopePattern ? { scopePattern: meta.definition.scopePattern } : {}),
  };
}

function buildResolvedPluginRuntime(
  pluginId: string,
  resolution: CatalogEntryResolution | null,
  adapterFactory: LegacyAdapterFactoryLike | undefined,
): ResolvedPluginRuntime | null {
  if (!resolution || resolution.tools.length === 0) {
    return null;
  }

  const bindingKey = `${NATIVE_BINDING_PREFIX}${pluginId}`;
  const binding: GenericConnectionBinding = {
    pluginId,
    bindingKey,
    credentialId: resolution.credentialId,
    identityVersion: resolution.identityVersion ?? 1,
    metadata: { source: 'legacy_bridge' },
  };
  const toolBindings: Record<string, string> = {};
  for (const tool of resolution.tools) {
    toolBindings[tool.name] = bindingKey;
  }

  return {
    pluginId,
    tools: [...resolution.tools],
    bindings: { [bindingKey]: binding },
    toolBindings,
    createAdapter: async (requestedKey: string, execCtx: PluginExecutionContext) => {
      if (requestedKey !== bindingKey) {
        throw new Error(`Unknown bindingKey '${requestedKey}' for plugin '${pluginId}'`);
      }
      if (!adapterFactory) {
        throw new Error(`AdapterFactory is not configured for plugin '${pluginId}'`);
      }

      // Strictly one-way delegation to AdapterFactory (no circular callback back into plugins).
      const adapterCtx: AdapterContext = {
        userId: execCtx.userId,
        workspaceMode: execCtx.workspaceMode,
        workspaceId: execCtx.workspaceId ?? null,
        phase: execCtx.phase ?? 'execution',
        connections: execCtx.connections,
        signal: execCtx.signal,
        bindingKey,
        binding: execCtx.binding ?? binding,
      };
      const inner = await adapterFactory.getAdapterForService(pluginId, adapterCtx);
      if (!execCtx.beforeDispatch) {
        return inner;
      }
      return {
        execute: async (tool, args, options) => {
          await execCtx.beforeDispatch!({
            toolName: tool,
            bindingKey,
            stepId: options?.stepId ?? execCtx.stepId,
          });
          return inner.execute(tool, args, options);
        },
      };
    },
  };
}

async function resolveRegistryServiceEntry(
  meta: ServiceRegistryMetadata,
  deps: LegacyServiceBridgeDeps,
  ctx: PluginRuntimeContext,
): Promise<CatalogEntryResolution | null> {
  if (meta.retiredInProduction) {
    return null;
  }

  if (meta.authKind === 'personal_oauth' || meta.authKind === 'personal_pairing') {
    if (meta.personalStrategy === 'boards') {
      return resolveTrelloCatalogEntry(deps.credentialRepo, deps.encryptionKey, {
        userId: ctx.userId,
        workspaceMode: ctx.workspaceMode,
        workspaceId: ctx.workspaceId,
        trelloTeamRepo: deps.trelloTeamRepo,
        trelloOAuthClient: deps.trelloOAuthClient,
        trelloTokens: deps.trelloTokens,
        trelloConnection: deps.trelloConnection,
      });
    }
    if (meta.personalStrategy === 'repos') {
      return resolveGitHubCatalogEntry(deps.credentialRepo, deps.encryptionKey, {
        userId: ctx.userId,
        workspaceMode: ctx.workspaceMode,
        workspaceId: ctx.workspaceId,
        githubTeamRepo: deps.githubTeamRepo,
        githubOAuthClient: deps.githubOAuthClient,
        githubTokens: deps.githubTokens,
        githubConnection: deps.githubConnection,
      });
    }
    if (meta.personalStrategy === 'chats') {
      return resolveTelegramCatalogEntry(deps.credentialRepo, deps.encryptionKey, {
        userId: ctx.userId,
        telegramEnabled: deps.telegramEnabled,
        telegramConnection: deps.telegramConnection,
      });
    }
    return null;
  }

  if (meta.authKind === 'hybrid_shared_and_personal_oauth') {
    if (ctx.workspaceMode !== 'organization' && ctx.userId) {
      const personal = await resolveNotionPersonalCatalogEntry({
        userId: ctx.userId,
        workspaceMode: ctx.workspaceMode,
        notionConnectionRepo: deps.notionConnectionRepo,
        notionConnection: deps.notionConnection,
      });
      if (personal) {
        return personal;
      }
    }
    return resolveSharedServiceCatalogEntry(meta.definition, deps.credentialRepo, deps.encryptionKey, {
      workspaceMode: ctx.workspaceMode,
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
    });
  }

  return resolveSharedServiceCatalogEntry(meta.definition, deps.credentialRepo, deps.encryptionKey, {
    workspaceMode: ctx.workspaceMode,
    workspaceId: ctx.workspaceId,
    userId: ctx.userId,
  });
}

function isOptInFlagEnabled(
  configured: boolean | undefined,
  flagName: string,
  ctx: PluginRuntimeContext,
): boolean {
  if (configured === false) return false;
  if (configured === true) return true;
  return Boolean(ctx.isFeatureEnabled?.(flagName));
}

async function resolveOptInServiceEntry(
  meta: ServiceRegistryMetadata,
  deps: LegacyServiceBridgeDeps,
  ctx: PluginRuntimeContext,
): Promise<CatalogEntryResolution | null> {
  if (meta.id === GMAIL_SERVICE.id) {
    return resolveGmailCatalogEntry(deps.credentialRepo, deps.encryptionKey, {
      userId: ctx.userId,
      gmailEnabled: isOptInFlagEnabled(deps.gmailEnabled, GMAIL_SERVICE.id, ctx),
      gmailOAuthClientId: deps.gmailOAuthClientId,
    });
  }

  if (meta.id === MYCALENDAR_SERVICE.id) {
    return resolveMyCalendarCatalogEntry(deps.credentialRepo, deps.encryptionKey, {
      userId: ctx.userId,
      mycalendarEnabled: isOptInFlagEnabled(deps.mycalendarEnabled, MYCALENDAR_SERVICE.id, ctx),
      mycalendarOAuthClientId: deps.mycalendarOAuthClientId,
    });
  }

  if (meta.id === MYSHEETS_SERVICE.id) {
    const driveWriteEnabled =
      deps.enableMySheetsDriveWriteTools === false
        ? false
        : typeof deps.enableMySheetsDriveWriteTools === 'boolean'
          ? deps.enableMySheetsDriveWriteTools
          : ctx.isFeatureEnabled
            ? ctx.isFeatureEnabled('enableMySheetsDriveWriteTools') ||
              process.env.ENABLE_MYSHEETS_DRIVE_WRITE_TOOLS === 'true' ||
              process.env.ENABLE_MYSHEETS_DRIVE_WRITE_TOOLS === 'on'
            : undefined;
    return resolveMySheetsCatalogEntry(deps.credentialRepo, deps.encryptionKey, {
      userId: ctx.userId,
      mysheetsEnabled: isOptInFlagEnabled(deps.mysheetsEnabled, MYSHEETS_SERVICE.id, ctx),
      mysheetsOAuthClientId: deps.mysheetsOAuthClientId,
      enableMySheetsDriveWriteTools: driveWriteEnabled,
    });
  }

  if (meta.id === MYJIRA_SERVICE.id) {
    if (deps.jiraLlmEgressEnabled === false) {
      return null;
    }
    if (deps.jiraPlanningAllowed === false) {
      return null;
    }
    if (typeof deps.jiraPlanningAllowed === 'function' && !deps.jiraPlanningAllowed(ctx)) {
      return null;
    }
    return resolveMyJiraCatalogEntry({
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      myjiraEnabled: isOptInFlagEnabled(deps.myjiraEnabled, MYJIRA_SERVICE.id, ctx),
      jiraWorkspaceRepo: deps.jiraWorkspaceRepo,
      myjiraConnection: deps.myjiraConnection,
    });
  }

  return null;
}

function createMySlackBridgePlugin(deps: LegacyServiceBridgeDeps): ServicePlugin {
  return {
    id: MYSLACK_PLUGIN_ID,
    kind: 'legacy_bridge',
    displayName: 'Slack cá nhân',
    description: 'Đọc và gửi tin nhắn qua kết nối Slack OAuth cá nhân theo chính sách người dùng',
    ui: {
      category: 'messaging',
      iconKey: MYSLACK_PLUGIN_ID,
      connectMode: 'oauth2',
    },
    routing: {
      keywords: ['slack cá nhân', 'my slack'],
    },
    auth: {
      mode: 'oauth2',
      supportsPersonal: true,
      supportsOrganization: true,
    },
    resolveRuntime: async (ctx) => {
      if (!ctx.userId) return null;
      const readsEnabled = isOptInFlagEnabled(deps.myslackEnabled, MYSLACK_PLUGIN_ID, ctx);
      if (!readsEnabled) return null;

      let credentialId = MYSLACK_PLUGIN_ID;
      if (deps.myslackConnection) {
        try {
          const conn = await deps.myslackConnection(ctx.userId);
          if (!conn?.connected) return null;
          if (typeof conn.credentialId === 'string' && conn.credentialId) {
            credentialId = conn.credentialId;
          }
        } catch {
          return null;
        }
      }

      const writesEnabled = isOptInFlagEnabled(deps.myslackWritesEnabled, 'myslack_writes', ctx);
      const selectedTools = (
        writesEnabled ? MYSLACK_DECLARED_TOOLS : MYSLACK_CORE_READ_TOOLS
      ) as unknown as ToolDefinition[];

      return buildResolvedPluginRuntime(
        MYSLACK_PLUGIN_ID,
        {
          tools: [...selectedTools],
          credentialId,
          identityVersion: 1,
        },
        deps.adapterFactory,
      );
    },
  };
}

/**
 * Wraps every legacy/native service (shared SERVICE_REGISTRY entries derived dynamically,
 * personal opt-in services, and MySlack) into ServicePlugin instances with kind='legacy_bridge'.
 */
export function createLegacyServiceBridgePlugins(
  deps: LegacyServiceBridgeDeps = {},
): ServicePlugin[] {
  const registryPlugins: ServicePlugin[] = listServiceRegistryMetadata().map((meta) => ({
    id: meta.id,
    kind: 'legacy_bridge',
    displayName: meta.definition.name,
    description: meta.definition.description,
    ui: meta.ui,
    routing: {
      keywords: meta.definition.intentKeywords,
      ...(meta.definition.fallbackIntentKeywords
        ? { fallbackKeywords: meta.definition.fallbackIntentKeywords }
        : {}),
      ...(meta.definition.intentPatterns ? { intentPatterns: meta.definition.intentPatterns } : {}),
    },
    auth: authSpecForMetadata(meta),
    resolveRuntime: async (ctx) =>
      buildResolvedPluginRuntime(
        meta.id,
        await resolveRegistryServiceEntry(meta, deps, ctx),
        deps.adapterFactory,
      ),
  }));

  const optInPlugins: ServicePlugin[] = listPersonalOptInMetadata().map((meta) => ({
    id: meta.id,
    kind: 'legacy_bridge',
    displayName: meta.definition.name,
    description: meta.definition.description,
    ui: meta.ui,
    routing: {
      keywords: meta.definition.intentKeywords,
      ...(meta.definition.fallbackIntentKeywords
        ? { fallbackKeywords: meta.definition.fallbackIntentKeywords }
        : {}),
      ...(meta.definition.intentPatterns ? { intentPatterns: meta.definition.intentPatterns } : {}),
    },
    auth: authSpecForMetadata(meta),
    resolveRuntime: async (ctx) =>
      buildResolvedPluginRuntime(
        meta.id,
        await resolveOptInServiceEntry(meta, deps, ctx),
        deps.adapterFactory,
      ),
  }));

  return [...registryPlugins, ...optInPlugins, createMySlackBridgePlugin(deps)];
}

/**
 * Preserves Jira LLM egress containment around the active planner provider when resolving
 * legacy bridges inside server planning.
 */
export function wrapLlmProviderForLegacyBridge(
  baseProvider: LLMProvider,
  options: {
    enforceJiraContainment?: boolean;
    jiraGuardOptions?: JiraGuardedProviderOptions;
  } = {},
): LLMProvider {
  if (options.enforceJiraContainment === false) {
    return baseProvider;
  }
  return createJiraGuardedProvider(baseProvider, options.jiraGuardOptions ?? {});
}
