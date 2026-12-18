import {
  createDiscoveredTool,
  isExternalStaticAuthType,
  isPlainObject,
  type CredentialBinding,
  type ExternalConnectorRoutingEntry,
  type ExternalStaticAuthType,
  type GenericConnectionBinding,
  type PluginExecutionContext,
  type PluginKind,
  type PluginRuntimeContext,
  type PluginUiManifest,
  type ResolvedPluginRuntime,
  type ServicePlugin,
  type ToolDefinition,
  type WorkspaceMode,
} from '@wap/tool-schemas';
import {
  GlobalRateLimiter,
  McpSessionManager,
  McpStreamableHttpDriver,
  OpenApiRestDriver,
  SafeHttpClient,
  StepError,
  assertSupportedPhase3AuthType,
  createConnectorRateLimiterKey,
  type AddressPolicyConfig,
  type VerifiedStaticCredential,
} from '@wap/tool-adapters';
import {
  ExternalConnectorRepoError,
  type ExternalConnectorRepo,
  type ExternalRuntimeConnectorSnapshot,
  type ExternalRuntimeToolSnapshot,
} from '../../db/repositories/external-connector-repo.js';
import type {
  LeaseTokenManager,
  ManagedAccessToken,
} from '../plugins/token-manager.js';
import {
  ConnectorCredentialError,
  type ExternalCredentialVault,
} from './credentials.js';
import {
  ConnectorPolicyError,
  canonicalJson,
  sha256Hex,
  validateParamAllowlists,
  type ConnectorActor,
} from './policy.js';

export const DEFAULT_EXTERNAL_DISPATCH_RATE_LIMIT = 30;
export const DEFAULT_EXTERNAL_DISPATCH_WINDOW_MS = 60_000;

const EXT_BINDING_KEY_UUID_RE =
  /^ext:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export interface ExternalConnectorHostOptions {
  connectorRepo: Pick<ExternalConnectorRepo, 'loadRuntimeSnapshotForActor'>;
  vault: Pick<ExternalCredentialVault, 'getActiveSecretForDispatch'>;
  isEnabled: () => boolean;
  isOAuthEnabled?: () => boolean;
  tokenManager?: Pick<LeaseTokenManager, 'access'>;
  httpClient: SafeHttpClient;
  sessionManager: McpSessionManager;
  rateLimiter?: GlobalRateLimiter;
  addressPolicy?: AddressPolicyConfig;
  extraReservedSlugs?: Iterable<string>;
}

interface StrictWorkspaceContext {
  userId: string;
  workspaceMode: 'personal' | 'organization';
  rawWorkspaceMode: 'personal' | 'organization';
  workspaceId?: string | null;
}

function hasValidStrictWorkspace<
  T extends {
    userId?: string;
    workspaceMode?: WorkspaceMode;
    rawWorkspaceMode?: WorkspaceMode;
    workspaceId?: string | null;
  },
>(ctx: T): ctx is T & StrictWorkspaceContext {
  if (!ctx || typeof ctx.userId !== 'string' || ctx.userId.trim().length === 0) {
    return false;
  }
  if (ctx.rawWorkspaceMode !== 'personal' && ctx.rawWorkspaceMode !== 'organization') {
    return false;
  }
  if (ctx.rawWorkspaceMode !== ctx.workspaceMode) {
    return false;
  }
  if (ctx.rawWorkspaceMode === 'organization' && (!ctx.workspaceId || !ctx.workspaceId.trim())) {
    return false;
  }
  return true;
}

function extractConnectorUuid(bindingKey: string): string | null {
  const match = EXT_BINDING_KEY_UUID_RE.exec(bindingKey);
  return match?.[1]?.toLowerCase() ?? null;
}

function createPreDispatchStepError(
  message: string,
  code: string,
  category: 'AUTH_ERROR' | 'VALIDATION' | 'RATE_LIMIT' | 'NETWORK',
  statusCode: number,
): StepError {
  return new StepError({
    message,
    category,
    code,
    statusCode,
    retryable: false,
    details: {
      requestSent: false,
      code,
    },
  });
}

function mapExternalPreDispatchError(err: unknown, fallbackMessage: string): StepError {
  if (err instanceof StepError) {
    if (err.details?.requestSent === false) {
      return err;
    }
    return new StepError({
      message: err.message,
      category: err.category,
      code: err.code,
      statusCode: err.statusCode,
      retryable: false,
      details: {
        ...(err.details ?? {}),
        ...(err.code ? { code: err.code } : {}),
        requestSent: false,
      },
    });
  }
  if (
    err instanceof ConnectorCredentialError ||
    err instanceof ConnectorPolicyError ||
    err instanceof ExternalConnectorRepoError
  ) {
    const isValidation = err.status === 400;
    return createPreDispatchStepError(
      err.message,
      err.code,
      isValidation ? 'VALIDATION' : 'AUTH_ERROR',
      err.status,
    );
  }
  return createPreDispatchStepError(
    err instanceof Error && err.message ? `${fallbackMessage}: ${err.message}` : fallbackMessage,
    'CREDENTIAL_RESOLUTION_FAILED',
    'AUTH_ERROR',
    403,
  );
}

function assertLocalNoneCredentialBinding(
  conn: ExternalRuntimeConnectorSnapshot,
  binding?: CredentialBinding,
): void {
  if (!binding) return;
  if (
    binding.connectorId.toLowerCase() !== conn.id.toLowerCase() ||
    binding.credentialId !== 'none' ||
    binding.identityVersion !== 0 ||
    binding.endpointOrigin !== conn.endpointOrigin ||
    binding.authConfigHash !== conn.authConfigHash ||
    binding.authConfigVersion !== conn.authConfigVersion
  ) {
    throw createPreDispatchStepError(
      'External connector none-auth credential binding mismatch',
      'CREDENTIAL_BINDING_MISMATCH',
      'AUTH_ERROR',
      401,
    );
  }
}

function assertPinnedContextConsistency(
  bindingKey: string,
  connectorId: string,
  toolName: string,
  conn: ExternalRuntimeConnectorSnapshot,
  tool: ExternalRuntimeToolSnapshot,
  ctx: PluginExecutionContext,
): void {
  if (ctx.binding) {
    if (
      ctx.binding.bindingKey !== bindingKey ||
      (ctx.binding.connectorId ?? '').toLowerCase() !== connectorId
    ) {
      throw createPreDispatchStepError(
        'Pinned connector binding mismatch',
        'CREDENTIAL_BINDING_MISMATCH',
        'AUTH_ERROR',
        401,
      );
    }
    if (ctx.binding.policyVersion !== undefined && ctx.binding.policyVersion !== conn.policyVersion) {
      throw createPreDispatchStepError(
        'External connector policy version drifted after plan approval',
        'CONNECTOR_POLICY_DRIFT',
        'AUTH_ERROR',
        409,
      );
    }
    if (ctx.binding.definitionHashes) {
      const pinnedHash = Object.hasOwn(ctx.binding.definitionHashes, toolName)
        ? ctx.binding.definitionHashes[toolName]
        : undefined;
      if (!pinnedHash || pinnedHash !== tool.approvedDefinitionHash) {
        throw createPreDispatchStepError(
          `External tool '${toolName}' definition hash drifted after approval`,
          'TOOL_DEFINITION_DRIFT',
          'AUTH_ERROR',
          409,
        );
      }
    }
  }

  if (ctx.stepPolicy) {
    if (ctx.stepPolicy.toolName !== toolName || ctx.stepPolicy.bindingKey !== bindingKey) {
      throw createPreDispatchStepError(
        'Pinned stepPolicy target mismatch',
        'PINNED_POLICY_MISMATCH',
        'AUTH_ERROR',
        403,
      );
    }
    if (
      ctx.stepPolicy.approvedDefinitionHash &&
      ctx.stepPolicy.approvedDefinitionHash !== tool.approvedDefinitionHash
    ) {
      throw createPreDispatchStepError(
        `External tool '${toolName}' stepPolicy hash drifted after approval`,
        'TOOL_DEFINITION_DRIFT',
        'AUTH_ERROR',
        409,
      );
    }
    if (ctx.stepPolicy.sideEffect !== tool.sideEffect) {
      throw createPreDispatchStepError(
        `External tool '${toolName}' sideEffect drifted after approval`,
        'CONNECTOR_POLICY_DRIFT',
        'AUTH_ERROR',
        409,
      );
    }
  }
}

/**
 * Runtime host plugin bridging workspace-scoped external MCP and OpenAPI connectors into
 * PluginRegistry, enforcing strict P1-04 rawWorkspaceMode, P1-05 terminalOnlyTools,
 * param allowlists after $ref resolution, hashed 30 req/min rate limits, and live drift checks.
 */
export class ExternalConnectorHost implements ServicePlugin {
  readonly id = 'external';
  readonly kind: PluginKind = 'external';
  readonly displayName = 'External Connectors';
  readonly description = 'Workspace-scoped remote MCP and OpenAPI connectors.';
  readonly ui: PluginUiManifest = {
    category: 'external',
    iconKey: 'external',
    connectMode: 'external_connector',
  };

  private readonly connectorRepo: Pick<ExternalConnectorRepo, 'loadRuntimeSnapshotForActor'>;
  private readonly vault: Pick<ExternalCredentialVault, 'getActiveSecretForDispatch'>;
  private readonly isEnabled: () => boolean;
  private readonly isOAuthEnabled?: () => boolean;
  private readonly tokenManager?: Pick<LeaseTokenManager, 'access'>;
  private readonly httpClient: SafeHttpClient;
  private readonly sessionManager: McpSessionManager;
  private readonly rateLimiter: GlobalRateLimiter;
  private readonly addressPolicy?: AddressPolicyConfig;
  private readonly extraReservedSlugs?: Iterable<string>;

  constructor(options: ExternalConnectorHostOptions) {
    this.connectorRepo = options.connectorRepo;
    this.vault = options.vault;
    this.isEnabled = options.isEnabled;
    this.isOAuthEnabled = options.isOAuthEnabled;
    this.tokenManager = options.tokenManager;
    this.httpClient = options.httpClient;
    this.sessionManager = options.sessionManager;
    this.rateLimiter =
      options.rateLimiter ??
      new GlobalRateLimiter({
        maxRequests: DEFAULT_EXTERNAL_DISPATCH_RATE_LIMIT,
        windowMs: DEFAULT_EXTERNAL_DISPATCH_WINDOW_MS,
      });
    this.addressPolicy = options.addressPolicy;
    this.extraReservedSlugs = options.extraReservedSlugs;
  }

  private isOAuthRuntimeEnabled(): boolean {
    return Boolean(this.isEnabled() && this.isOAuthEnabled?.() && this.tokenManager);
  }

  async resolveRuntime(ctx: PluginRuntimeContext): Promise<ResolvedPluginRuntime | null> {
    if (!this.isEnabled()) {
      return null;
    }
    if (!hasValidStrictWorkspace(ctx)) {
      return null;
    }
    ctx.signal?.throwIfAborted();

    const oauthEnabled = this.isOAuthRuntimeEnabled();
    const snapshots = await this.connectorRepo.loadRuntimeSnapshotForActor(ctx, {
      includeOauth2Pkce: oauthEnabled,
    });
    ctx.signal?.throwIfAborted();

    const tools: ToolDefinition[] = [];
    const bindings: Record<string, GenericConnectionBinding> = {};
    const toolBindings: Record<string, string> = {};
    const approvedDefinitionHashes: Record<string, string> = {};
    const terminalOnlyTools = new Set<string>();

    for (const conn of snapshots) {
      const isSupportedAuth =
        isExternalStaticAuthType(conn.authType) ||
        (oauthEnabled && conn.authType === 'oauth2_pkce');
      if (conn.status !== 'active' || !isSupportedAuth) {
        continue;
      }

      const eligibleTools = conn.tools.filter(
        (tool) =>
          typeof tool.approvedDefinitionHash === 'string' &&
          tool.approvedDefinitionHash.length > 0 &&
          tool.approvedDefinitionHash === tool.definitionHash,
      );
      if (eligibleTools.length === 0) {
        continue;
      }

      const bindingKey = `ext:${conn.id}`;
      const definitionHashes: Record<string, string> = {};
      const toolTransports: Record<string, { method?: string; pathTemplate?: string }> = {};

      for (const tool of eligibleTools) {
        const def: ToolDefinition = {
          name: tool.fullToolName,
          service: `ext.${conn.slug}`,
          description: tool.description,
          sideEffect: tool.sideEffect,
          riskLevel: tool.riskLevel,
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
        };
        tools.push(def);
        toolBindings[tool.fullToolName] = bindingKey;
        approvedDefinitionHashes[tool.fullToolName] = tool.approvedDefinitionHash;
        definitionHashes[tool.fullToolName] = tool.approvedDefinitionHash;

        if (isPlainObject(tool.transportSpec) && tool.transportSpec.supports202 === true) {
          terminalOnlyTools.add(tool.fullToolName);
        }

        if (conn.driverType === 'openapi_rest' && isPlainObject(tool.transportSpec)) {
          const rawMethod =
            typeof tool.transportSpec.method === 'string'
              ? tool.transportSpec.method.trim().toUpperCase()
              : undefined;
          const method = rawMethod && /^[A-Z]+$/.test(rawMethod) ? rawMethod : undefined;
          const rawPath =
            typeof tool.transportSpec.pathTemplate === 'string'
              ? tool.transportSpec.pathTemplate.trim().split(/[?#]/, 1)[0]
              : undefined;
          const pathTemplate =
            rawPath && rawPath.startsWith('/') && !/[\u0000-\u001F\u007F]/.test(rawPath)
              ? rawPath
              : undefined;
          if (method || pathTemplate) {
            toolTransports[tool.fullToolName] = {
              ...(method ? { method } : {}),
              ...(pathTemplate ? { pathTemplate } : {}),
            };
          }
        }
      }

      const scopeHash = sha256Hex(
        canonicalJson({
          policyVersion: conn.policyVersion,
          definitionHashes,
        }),
      );
      const credentialBinding: CredentialBinding = {
        connectorId: conn.id,
        credentialId: conn.credentialId,
        identityVersion: conn.identityVersion,
        endpointOrigin: conn.endpointOrigin,
        authConfigHash: conn.authConfigHash,
        authConfigVersion: conn.authConfigVersion,
      };
      const routingEntry: ExternalConnectorRoutingEntry = {
        connectorId: conn.id,
        slug: conn.slug,
        displayName: conn.displayName,
        keywords: [...conn.keywords],
      };

      bindings[bindingKey] = {
        pluginId: this.id,
        bindingKey,
        connectorId: conn.id,
        credentialId: conn.credentialId,
        identityVersion: conn.identityVersion,
        endpointOrigin: conn.endpointOrigin,
        authConfigHash: conn.authConfigHash,
        scopeHash,
        policyVersion: conn.policyVersion,
        definitionHashes,
        credentialBinding,
        metadata: {
          slug: conn.slug,
          displayName: conn.displayName,
          driverType: conn.driverType,
          authType: conn.authType,
          authOwnership: conn.authOwnership,
          endpointUrl: conn.redactedEndpointUrl,
          baseUrl: conn.redactedBaseUrl,
          keywords: [...conn.keywords],
          oauthEnabled,
          externalConnector: routingEntry,
          ...(Object.keys(toolTransports).length > 0 ? { toolTransports } : {}),
        },
      };
    }

    if (tools.length === 0) {
      return null;
    }

    return {
      pluginId: this.id,
      tools,
      bindings,
      toolBindings,
      approvedDefinitionHashes,
      terminalOnlyTools,
      createAdapter: async (bindingKey, execCtx) =>
        this.buildBoundAdapter(bindingKey, execCtx),
    };
  }

  private async buildBoundAdapter(bindingKey: string, ctx: PluginExecutionContext) {
    const connectorId = extractConnectorUuid(bindingKey);
    if (!connectorId) {
      throw createPreDispatchStepError(
        `Invalid external bindingKey '${bindingKey}'`,
        'INVALID_BINDING_KEY',
        'AUTH_ERROR',
        403,
      );
    }

    return {
      execute: async (
        toolName: string,
        args: Record<string, unknown>,
        options?: { signal?: AbortSignal },
      ) => {
        const signal = options?.signal ?? ctx.signal ?? new AbortController().signal;
        if (signal.aborted) {
          throw createPreDispatchStepError(
            'External connector execution aborted before dispatch',
            'ABORTED',
            'NETWORK',
            499,
          );
        }

        if (!this.isEnabled()) {
          throw createPreDispatchStepError(
            'External connectors are disabled',
            'EXTERNAL_CONNECTORS_DISABLED',
            'AUTH_ERROR',
            503,
          );
        }

        if (!hasValidStrictWorkspace(ctx)) {
          throw createPreDispatchStepError(
            'Strict non-legacy workspace context is required for external execution',
            'WORKSPACE_HEADER_REQUIRED',
            'AUTH_ERROR',
            400,
          );
        }

        const actor: ConnectorActor = {
          userId: ctx.userId,
          workspaceMode: ctx.rawWorkspaceMode,
          workspaceId:
            ctx.rawWorkspaceMode === 'organization' ? (ctx.workspaceId ?? null) : null,
        };

        const oauthEnabled = this.isOAuthRuntimeEnabled();
        let liveSnapshots: ExternalRuntimeConnectorSnapshot[];
        try {
          liveSnapshots = await this.connectorRepo.loadRuntimeSnapshotForActor(
            {
              userId: ctx.userId,
              workspaceMode: ctx.workspaceMode,
              rawWorkspaceMode: ctx.rawWorkspaceMode,
              workspaceId:
                ctx.rawWorkspaceMode === 'organization' ? (ctx.workspaceId ?? null) : null,
              phase: 'execution',
              signal,
            },
            { includeOauth2Pkce: oauthEnabled },
          );
        } catch (err) {
          throw mapExternalPreDispatchError(err, 'Failed to load external connector snapshot');
        }

        const conn = liveSnapshots.find(
          (candidate) => candidate.id.toLowerCase() === connectorId,
        );
        if (!conn || conn.status !== 'active') {
          throw createPreDispatchStepError(
            `External connector '${connectorId}' is unavailable, inactive, or drifted`,
            'CONNECTOR_DRIFT_DETECTED',
            'AUTH_ERROR',
            409,
          );
        }
        if (conn.authType === 'oauth2_pkce' && !oauthEnabled) {
          throw createPreDispatchStepError(
            'External OAuth2 is disabled',
            'EXTERNAL_OAUTH_DISABLED',
            'AUTH_ERROR',
            503,
          );
        }
        if (!isExternalStaticAuthType(conn.authType) && conn.authType !== 'oauth2_pkce') {
          throw createPreDispatchStepError(
            `External connector '${connectorId}' is unavailable, inactive, or drifted`,
            'CONNECTOR_DRIFT_DETECTED',
            'AUTH_ERROR',
            409,
          );
        }

        const tool = conn.tools.find(
          (candidate) =>
            candidate.fullToolName === toolName &&
            typeof candidate.approvedDefinitionHash === 'string' &&
            candidate.approvedDefinitionHash.length > 0 &&
            candidate.approvedDefinitionHash === candidate.definitionHash,
        );
        if (!tool) {
          throw createPreDispatchStepError(
            `External tool '${toolName}' is missing, disabled, or requires re-approval`,
            'CONNECTOR_DRIFT_DETECTED',
            'AUTH_ERROR',
            409,
          );
        }

        assertPinnedContextConsistency(bindingKey, connectorId, toolName, conn, tool, ctx);

        // Enforce parameter allowlists AFTER $ref/$template resolution and BEFORE outbound HTTP.
        validateParamAllowlists(isPlainObject(args) ? args : {}, tool.paramAllowlists);

        const actorScope =
          ctx.rawWorkspaceMode === 'organization'
            ? `org:${ctx.workspaceId!.toLowerCase()}:${ctx.userId.toLowerCase()}`
            : `personal:${ctx.userId.toLowerCase()}`;
        const rateLimitKey = createConnectorRateLimiterKey(conn.id, actorScope);
        const allowed = await this.rateLimiter.acquire(rateLimitKey);
        if (!allowed) {
          throw createPreDispatchStepError(
            `External connector rate limit exceeded for '${conn.slug}'`,
            'RATE_LIMIT',
            'RATE_LIMIT',
            429,
          );
        }

        let verifiedCredential: VerifiedStaticCredential;
        let managedOAuthToken: ManagedAccessToken | undefined;
        let resolvedCredentialId = 'none';
        let resolvedIdentityVersion = 0;
        let resolvedAuthConfigHash = conn.authConfigHash;
        let resolvedAuthConfigVersion = conn.authConfigVersion;

        if (conn.authType === 'none') {
          assertLocalNoneCredentialBinding(conn, ctx.binding?.credentialBinding);
          verifiedCredential = {
            authType: 'none',
            authConfig: conn.authConfig,
            secret: null,
          };
        } else if (conn.authType === 'oauth2_pkce') {
          if (!oauthEnabled || !this.tokenManager) {
            throw createPreDispatchStepError(
              'External OAuth2 is disabled',
              'EXTERNAL_OAUTH_DISABLED',
              'AUTH_ERROR',
              503,
            );
          }
          try {
            managedOAuthToken = await this.tokenManager.access({
              scope: {
                kind: 'external',
                actor,
                connectorId: conn.id,
                expectedBinding: ctx.binding?.credentialBinding,
              },
              signal,
            });
          } catch (err) {
            throw mapExternalPreDispatchError(err, 'Failed to acquire external OAuth2 access token');
          }
          verifiedCredential = {
            authType: 'bearer',
            authConfig: { headerName: 'Authorization', prefix: 'Bearer' },
            secret: { token: managedOAuthToken.accessToken },
          };
          resolvedCredentialId = managedOAuthToken.credentialId;
          resolvedIdentityVersion = managedOAuthToken.identityVersion;
        } else {
          try {
            const secretSnap = await this.vault.getActiveSecretForDispatch(
              actor,
              conn.id,
              ctx.binding?.credentialBinding,
            );
            assertSupportedPhase3AuthType(secretSnap.authType);
            verifiedCredential = {
              authType: secretSnap.authType as ExternalStaticAuthType,
              authConfig: secretSnap.authConfig,
              secret: secretSnap.secret,
            };
            resolvedCredentialId = secretSnap.credentialId;
            resolvedIdentityVersion = secretSnap.identityVersion;
            resolvedAuthConfigHash = secretSnap.authConfigHash;
            resolvedAuthConfigVersion = secretSnap.authConfigVersion;
          } catch (err) {
            throw mapExternalPreDispatchError(err, 'Failed to resolve external connector secret');
          }
        }

        const discoveredTool = createDiscoveredTool({
          slug: conn.slug,
          toolKey: tool.toolKey,
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
          transportSpec: tool.transportSpec,
          serverHints: tool.serverHints,
          sideEffect: tool.sideEffect,
          riskLevel: tool.riskLevel,
          extraReservedSlugs: this.extraReservedSlugs,
        });

        const safeArgs = isPlainObject(args) ? args : {};
        const invokeDriverOnce = async (
          cred: VerifiedStaticCredential,
          credId: string,
          idVer: number,
        ) => {
          if (conn.driverType === 'mcp_http') {
            if (!conn.endpointUrl) {
              throw createPreDispatchStepError(
                `External MCP connector '${conn.slug}' is missing endpointUrl`,
                'INVALID_CONNECTOR_URL',
                'VALIDATION',
                400,
              );
            }
            const workspaceKey =
              ctx.rawWorkspaceMode === 'organization'
                ? `org:${ctx.workspaceId!.toLowerCase()}`
                : `personal:${ctx.userId.toLowerCase()}`;
            const driver = new McpStreamableHttpDriver({
              slug: conn.slug,
              endpointUrl: conn.endpointUrl,
              connectorId: conn.id,
              workspaceKey,
              actorUserId: ctx.userId.toLowerCase(),
              credentialId: credId,
              identityVersion: idVer,
              authConfigHash: resolvedAuthConfigHash,
              authConfigVersion: resolvedAuthConfigVersion,
              sessionScope: {
                endpointUrl: conn.endpointUrl,
                endpointOrigin: conn.endpointOrigin,
              },
              httpClient: this.httpClient,
              sessionManager: this.sessionManager,
              addressPolicy: this.addressPolicy,
              extraReservedSlugs: this.extraReservedSlugs,
              credentialProvider: async () => cred,
            });
            return driver.invoke(discoveredTool, safeArgs, signal);
          }

          if (!conn.baseUrl) {
            throw createPreDispatchStepError(
              `External OpenAPI connector '${conn.slug}' is missing baseUrl`,
              'INVALID_CONNECTOR_URL',
              'VALIDATION',
              400,
            );
          }
          const driver = new OpenApiRestDriver({
            baseUrl: conn.baseUrl,
            tools: [discoveredTool],
            httpClient: this.httpClient,
            addressPolicy: this.addressPolicy,
            credentialProvider: async () => cred,
          });
          return driver.invoke(discoveredTool, safeArgs, signal);
        };

        const isReadMethod =
          conn.driverType === 'mcp_http' ||
          (typeof tool.transportSpec?.method === 'string' &&
            ['GET', 'HEAD'].includes(tool.transportSpec.method.trim().toUpperCase()));
        const allowReactive401Refresh =
          conn.authType === 'oauth2_pkce' &&
          Boolean(managedOAuthToken && this.tokenManager) &&
          tool.sideEffect === 'read' &&
          (!ctx.stepPolicy || ctx.stepPolicy.sideEffect === 'read') &&
          isReadMethod;

        try {
          return await invokeDriverOnce(
            verifiedCredential,
            resolvedCredentialId,
            resolvedIdentityVersion,
          );
        } catch (err) {
          const isReactive401 =
            allowReactive401Refresh &&
            err instanceof StepError &&
            err.category === 'AUTH_ERROR' &&
            err.statusCode === 401;
          if (!isReactive401 || !managedOAuthToken || !this.tokenManager) {
            throw err;
          }

          let refreshed: ManagedAccessToken;
          try {
            refreshed = await this.tokenManager.access({
              scope: {
                kind: 'external',
                actor,
                connectorId: conn.id,
                expectedBinding: ctx.binding?.credentialBinding,
              },
              signal,
              forceRefresh: true,
              failedAccessTokenHash: managedOAuthToken.accessTokenHash,
            });
          } catch (refreshErr) {
            if (refreshErr instanceof StepError) {
              throw refreshErr;
            }
            throw mapExternalPreDispatchError(
              refreshErr,
              'Failed to refresh external OAuth2 access token after 401',
            );
          }

          if (conn.driverType === 'mcp_http') {
            await this.sessionManager.invalidateConnectorSessions(conn.id);
          }

          const refreshedCredential: VerifiedStaticCredential = {
            authType: 'bearer',
            authConfig: { headerName: 'Authorization', prefix: 'Bearer' },
            secret: { token: refreshed.accessToken },
          };
          return invokeDriverOnce(
            refreshedCredential,
            refreshed.credentialId,
            refreshed.identityVersion,
          );
        }
      },
    };
  }
}
