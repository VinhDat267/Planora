import type { LLMProvider } from '@wap/planner';
import {
  GMAIL_SERVICE,
  GMAIL_TOOLS,
  MYCALENDAR_SERVICE,
  MYJIRA_SERVICE,
  MYSHEETS_SERVICE,
  MYSLACK_CHAT_POST_MESSAGE_TOOL,
  MYSLACK_CORE_READ_TOOLS,
  MYSLACK_DECLARED_TOOLS,
  NOTION_OAUTH_TOOLS,
  getToolsForService,
  listPersonalOptInMetadata,
  listServiceRegistryMetadata,
  type AdapterExecutor,
  type DigestDestinationCapability,
  type GenericConnectionBinding,
  type PlanConnections,
  type PlanStep,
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
import { slackWriteDenied } from '../../db/repositories/slack-write-outbox-repo.js';
import type { AdapterContext } from '../adapter-factory.js';
import {
  createJiraGuardedProvider,
  type JiraGuardedProviderOptions,
} from '../jira/jira-provider-guard.js';
import {
  resolveGmailCatalogEntry,
  resolveMyCalendarCatalogEntry,
  resolveMyJiraCatalogEntry,
  resolveMySheetsCatalogEntry,
  resolveNotionPersonalCatalogEntry,
  resolveSharedServiceCatalogEntry,
  resolveTelegramCatalogEntry,
  type CatalogEntryResolution,
} from '../registered-services.js';
import { sandboxKeepsSharedJira } from '../../config/gmail-tools-runtime.js';

interface BridgeCatalogEntryResolution extends CatalogEntryResolution {
  sandbox?: true;
}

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
  myslackConnection?: (
    userId: string,
  ) => Promise<{ connected?: boolean; credentialId?: string; identityVersion?: number } | null>;
  createMySlackAdapter?: (execCtx: PluginExecutionContext) => Promise<AdapterExecutor> | AdapterExecutor;
  digestDestinations?: ReadonlyMap<string, DigestDestinationCapability>;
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
  resolution: BridgeCatalogEntryResolution | null,
  adapterResolver: {
    adapterFactory?: LegacyAdapterFactoryLike;
    createCustomAdapter?: (
      execCtx: PluginExecutionContext,
      bindingKey: string,
      binding: GenericConnectionBinding,
    ) => Promise<AdapterExecutor> | AdapterExecutor;
  },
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
    ...(resolution.authConfigHash ? { authConfigHash: resolution.authConfigHash } : {}),
    ...(resolution.scopeHash ? { scopeHash: resolution.scopeHash } : {}),
    metadata: resolution.sandbox
      ? { source: 'legacy_bridge', sandbox: true }
      : { source: 'legacy_bridge' },
  };
  // Held strictly in server memory inside createAdapter's closure (NEVER serialized onto GenericConnectionBinding).
  const expectedCredential = resolution.expectedCredential;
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

      let inner: AdapterExecutor;
      if (adapterResolver.createCustomAdapter) {
        inner = await adapterResolver.createCustomAdapter(execCtx, bindingKey, binding);
      } else {
        if (!adapterResolver.adapterFactory) {
          throw new Error(`AdapterFactory is not configured for plugin '${pluginId}'`);
        }
        // Strictly one-way delegation to AdapterFactory (no circular callback back into plugins).
        const adapterCtx: AdapterContext = {
          userId: execCtx.userId,
          workspaceMode: execCtx.workspaceMode,
          workspaceId: execCtx.workspaceId ?? null,
          phase: execCtx.phase ?? 'execution',
          actorId: execCtx.actorId,
          conversationId: execCtx.conversationId,
          planId: execCtx.planId,
          ...(execCtx.repo !== undefined ? { repo: execCtx.repo } : {}),
          ...(execCtx.stepLeaseMap !== undefined ? { stepLeaseMap: execCtx.stepLeaseMap } : {}),
          connections: execCtx.connections,
          signal: execCtx.signal,
          bindingKey,
          binding: execCtx.binding ?? binding,
          ...(expectedCredential ? { expectedCredential } : {}),
        };
        inner = await adapterResolver.adapterFactory.getAdapterForService(pluginId, adapterCtx);
      }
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

function isSandboxFallbackAllowed(
  deps: LegacyServiceBridgeDeps,
  ctx: PluginRuntimeContext,
): boolean {
  return deps.runtimeMode === 'sandbox' && ctx.runtimeMode !== 'live';
}

function sandboxFallbackForRegistryService(
  meta: ServiceRegistryMetadata,
  deps: LegacyServiceBridgeDeps,
  ctx: PluginRuntimeContext,
): BridgeCatalogEntryResolution | null {
  if (!isSandboxFallbackAllowed(deps, ctx)) {
    return null;
  }
  if (meta.retiredInProduction) {
    if (!sandboxKeepsSharedJira(process.env.SANDBOX_SCENARIO, 'sandbox')) {
      return null;
    }
    const tools = getToolsForService(meta.id, { includeExtended: true });
    if (tools.length === 0) return null;
    return {
      tools,
      credentialId: `sandbox:${meta.id}`,
      identityVersion: 1,
      sandbox: true,
    };
  }
  if (
    meta.authKind !== 'shared_credentials' &&
    meta.authKind !== 'service_account' &&
    meta.authKind !== 'hybrid_shared_and_personal_oauth'
  ) {
    return null;
  }
  const baseTools = getToolsForService(meta.id, { includeExtended: true });
  const oauthExtras =
    meta.authKind === 'hybrid_shared_and_personal_oauth'
      ? NOTION_OAUTH_TOOLS.filter((tool) => tool.service === meta.id)
      : [];
  const tools = Array.from(
    new Map([...baseTools, ...oauthExtras].map((tool) => [tool.name, tool])).values(),
  );
  if (tools.length === 0) return null;
  return {
    tools,
    credentialId: `sandbox:${meta.id}`,
    identityVersion: 1,
    sandbox: true,
  };
}

async function resolveRegistryServiceEntry(
  meta: ServiceRegistryMetadata,
  deps: LegacyServiceBridgeDeps,
  ctx: PluginRuntimeContext,
): Promise<BridgeCatalogEntryResolution | null> {
  if (meta.retiredInProduction) {
    return sandboxFallbackForRegistryService(meta, deps, ctx);
  }

  if (meta.authKind === 'personal_oauth' || meta.authKind === 'personal_pairing') {
    if (meta.personalStrategy === 'chats') {
      return resolveTelegramCatalogEntry(deps.credentialRepo, deps.encryptionKey, {
        userId: ctx.userId,
        telegramEnabled: deps.telegramEnabled,
        telegramConnection: deps.telegramConnection,
      });
    }
    return null;
  }

  const includeExtended = ctx.phase === 'planning' || ctx.phase === 'execution';

  if (meta.authKind === 'hybrid_shared_and_personal_oauth') {
    if (deps.notionEnabled !== false && ctx.workspaceMode !== 'organization' && ctx.userId) {
      const personal = await resolveNotionPersonalCatalogEntry({
        userId: ctx.userId,
        workspaceMode: ctx.workspaceMode,
        notionEnabled: deps.notionEnabled,
        notionConnectionRepo: deps.notionConnectionRepo,
        notionConnection: deps.notionConnection,
      });
      if (personal) {
        return personal;
      }
    }
    const shared = await resolveSharedServiceCatalogEntry(meta.definition, deps.credentialRepo, deps.encryptionKey, {
      workspaceMode: ctx.workspaceMode,
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      includeExtended,
    });
    return shared ?? sandboxFallbackForRegistryService(meta, deps, ctx);
  }

  const shared = await resolveSharedServiceCatalogEntry(meta.definition, deps.credentialRepo, deps.encryptionKey, {
    workspaceMode: ctx.workspaceMode,
    workspaceId: ctx.workspaceId,
    userId: ctx.userId,
    includeExtended,
  });
  return shared ?? sandboxFallbackForRegistryService(meta, deps, ctx);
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
): Promise<BridgeCatalogEntryResolution | null> {
  if (meta.id === GMAIL_SERVICE.id) {
    const gmailEnabled = isOptInFlagEnabled(deps.gmailEnabled, GMAIL_SERVICE.id, ctx);
    const resolved = await resolveGmailCatalogEntry(deps.credentialRepo, deps.encryptionKey, {
      userId: ctx.userId,
      gmailEnabled,
      gmailOAuthClientId: deps.gmailOAuthClientId,
    });
    if (
      !resolved &&
      gmailEnabled &&
      isSandboxFallbackAllowed(deps, ctx) &&
      process.env.SANDBOX_SCENARIO === 'nine_service'
    ) {
      return {
        tools: [...GMAIL_TOOLS],
        credentialId: `sandbox:${meta.id}`,
        identityVersion: 1,
        sandbox: true,
      };
    }
    return resolved;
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
            ? ctx.isFeatureEnabled('enableMySheetsDriveWriteTools') === true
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
    if (ctx.workspaceMode !== 'organization' || !ctx.workspaceId) {
      return null;
    }
    if (deps.jiraPlanningAllowed === false) {
      return null;
    }
    if (typeof deps.jiraPlanningAllowed === 'function' && !deps.jiraPlanningAllowed(ctx)) {
      return null;
    }
    if (
      ctx.phase === 'planning' &&
      deps.jiraPlanningAllowed === undefined &&
      ctx.isFeatureEnabled &&
      !ctx.isFeatureEnabled('jiraPlanningAllowed')
    ) {
      return null;
    }
    return resolveMyJiraCatalogEntry({
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      workspaceMode: ctx.workspaceMode,
      myjiraEnabled: isOptInFlagEnabled(deps.myjiraEnabled, MYJIRA_SERVICE.id, ctx),
      jiraWorkspaceRepo: deps.jiraWorkspaceRepo,
      myjiraConnection: deps.myjiraConnection,
    });
  }

  return null;
}

function createMySlackBridgePlugin(deps: LegacyServiceBridgeDeps): ServicePlugin {
  const digestDestination = deps.digestDestinations?.get(MYSLACK_PLUGIN_ID);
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
    ...(digestDestination ? { digestDestination } : {}),
    resolveRuntime: async (ctx) => {
      if (!ctx.userId) return null;
      const readsEnabled = isOptInFlagEnabled(deps.myslackEnabled, MYSLACK_PLUGIN_ID, ctx);
      if (!readsEnabled || !deps.myslackConnection) return null;

      let credentialId = '';
      let identityVersion = 1;
      try {
        const conn = await deps.myslackConnection(ctx.userId);
        if (!conn?.connected || typeof conn.credentialId !== 'string' || !conn.credentialId) {
          return null;
        }
        credentialId = conn.credentialId;
        if (typeof conn.identityVersion === 'number') {
          identityVersion = conn.identityVersion;
        }
      } catch {
        return null;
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
          identityVersion,
        },
        {
          createCustomAdapter: (execCtx) => {
            if (!deps.createMySlackAdapter) {
              throw new Error(`MySlack adapter is not configured for plugin '${MYSLACK_PLUGIN_ID}'`);
            }
            return deps.createMySlackAdapter(execCtx);
          },
        },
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
  options?: { excludeIds?: ReadonlySet<string> },
): ServicePlugin[] {
  const excludeIds = options?.excludeIds;
  const registryPlugins: ServicePlugin[] = listServiceRegistryMetadata()
    .filter((meta) => !excludeIds?.has(meta.id))
    .map((meta) => {
    const digestDestination = deps.digestDestinations?.get(meta.id);
    return {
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
      ...(digestDestination ? { digestDestination } : {}),
      resolveRuntime: async (ctx) =>
        buildResolvedPluginRuntime(
          meta.id,
          await resolveRegistryServiceEntry(meta, deps, ctx),
          { adapterFactory: deps.adapterFactory },
        ),
    };
  });

  const optInPlugins: ServicePlugin[] = listPersonalOptInMetadata()
    .filter((meta) => !excludeIds?.has(meta.id))
    .map((meta) => {
    const digestDestination = deps.digestDestinations?.get(meta.id);
    return {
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
      ...(digestDestination ? { digestDestination } : {}),
      resolveRuntime: async (ctx) =>
        buildResolvedPluginRuntime(
          meta.id,
          await resolveOptInServiceEntry(meta, deps, ctx),
          { adapterFactory: deps.adapterFactory },
        ),
    };
  });

  const plugins = [...registryPlugins, ...optInPlugins];
  if (!excludeIds?.has(MYSLACK_PLUGIN_ID)) {
    plugins.push(createMySlackBridgePlugin(deps));
  }
  return plugins;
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

export interface BoundMySlackWritePlanRow {
  plan_hash?: string | null;
  plan_json?: { steps?: PlanStep[] } | null;
}

/**
 * Resolves the persisted plan step by stepId so canonical fields (description, dependsOn, etc.)
 * stay intact for SlackWriteRuntime verification; fails closed with SLACK_WRITE_DENIED otherwise.
 */
export function resolveBoundMySlackWriteStep(
  planSteps: readonly PlanStep[] | undefined,
  stepId: string,
  tool: string,
  args: Record<string, any> | undefined,
): PlanStep {
  if (!Array.isArray(planSteps) || !stepId) {
    throw slackWriteDenied();
  }
  const persistedStep = planSteps.find((s) => s.id === stepId);
  if (!persistedStep || persistedStep.tool !== tool) {
    throw slackWriteDenied();
  }
  return {
    ...structuredClone(persistedStep),
    args: args ?? {},
  };
}

/**
 * Wraps the personal Slack read/write runtimes into a single AdapterExecutor whose write path
 * preserves the persisted plan step metadata instead of synthesizing a stripped step object.
 */
export function createBoundMySlackAdapter(deps: {
  execCtx: PluginExecutionContext;
  readAdapter: AdapterExecutor;
  writeRuntime?: {
    execute(
      snapshot: {
        planId: string;
        planHash: string;
        userId: string;
        steps: PlanStep[];
        bindings: NonNullable<PlanConnections['myslack']>;
      },
      step: PlanStep,
      signal?: AbortSignal,
    ): Promise<any>;
  };
  getPlan: (planId: string) => Promise<BoundMySlackWritePlanRow | null>;
}): AdapterExecutor {
  return {
    execute: async (tool, args, options) => {
      if (tool === MYSLACK_CHAT_POST_MESSAGE_TOOL.name) {
        if (!deps.writeRuntime) {
          throw new Error('MYSLACK_WRITE_UNAVAILABLE');
        }
        const planId = deps.execCtx.planId ?? '';
        const stepId = options?.stepId ?? deps.execCtx.stepId ?? '';
        const bindings = deps.execCtx.connections?.myslack;
        if (!planId || !stepId || !bindings || !deps.execCtx.userId) {
          throw new Error('MYSLACK_WRITE_BINDING_REQUIRED');
        }
        const planRow = await deps.getPlan(planId);
        if (!planRow?.plan_hash) {
          throw new Error('MYSLACK_PLAN_REQUIRED');
        }
        const planSteps = Array.isArray(planRow.plan_json?.steps) ? planRow.plan_json.steps : [];
        const boundStep = resolveBoundMySlackWriteStep(planSteps, stepId, tool, args);
        return deps.writeRuntime.execute(
          {
            planId,
            planHash: planRow.plan_hash,
            userId: deps.execCtx.userId,
            steps: planSteps,
            bindings,
          },
          boundStep,
          options?.signal,
        );
      }
      return deps.readAdapter.execute(tool, args, options);
    },
  };
}
