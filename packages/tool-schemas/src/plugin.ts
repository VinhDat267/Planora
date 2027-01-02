import type { PlanConnections, ScheduleRecurrence, ToolDefinition } from './types.js';
import type {
  DeliveryReceipt,
  GenericDigestConfigV1,
  GenericDigestSourceEntry,
} from './generic-digest.js';

export type WorkspaceMode = 'personal' | 'organization' | 'legacy';

export type PluginKind = 'native' | 'legacy_bridge' | 'external';

export interface CredentialBinding {
  connectorId: string;
  credentialId: string;
  identityVersion: number;
  endpointOrigin: string;
  authConfigHash: string;
  authConfigVersion: number;
}

export interface GenericConnectionBinding {
  pluginId: string;
  bindingKey: string; // 'native:<pluginId>' (or scoped) or 'ext:<connectorUuid>'
  credentialId: string;
  identityVersion: number;
  endpointOrigin?: string;
  authConfigHash?: string;
  scopeHash?: string;
  connectorId?: string;
  credentialBinding?: CredentialBinding;
  policyVersion?: number;
  definitionHashes?: Record<string, string>;
  metadata?: Record<string, unknown>;
}

export interface PinnedStepPolicy {
  toolName: string;
  sideEffect: 'read' | 'write';
  requiresApproval: boolean;
  riskLevel?: 'low' | 'medium' | 'high';
  pluginId: string;
  bindingKey: string;
  approvedDefinitionHash?: string;
}

export type PluginConnectMode =
  | 'shared_credentials'
  | 'oauth2'
  | 'pairing'
  | 'external_connector'
  | 'custom'
  | (string & {});

export interface PluginUiManifest {
  category: string;
  iconKey: string;
  connectMode: PluginConnectMode;
  customSettingsComponentKey?: string;
  customCallbackComponentKey?: string;
  previewHints?: Record<string, unknown>;
}

export interface PluginRoutingMetadata {
  pluginId?: string;
  displayName?: string;
  pluginKind?: PluginKind;
  connection?: 'shared' | 'personal';
  scopeKey?: string;
  keywords: string[];
  fallbackKeywords?: string[];
  intentPatterns?: RegExp[];
  replacesPluginId?: string;
  trustedReplacement?: boolean;
  preferPersonalOverShared?: boolean;
}

export interface PluginRouteDeps {
  sessionRepo?: unknown;
  credentialRepo?: unknown;
  encryptionKey?: string;
  fetchFn?: typeof fetch;
  appBaseUrl?: string;
  workspaceRepo?: unknown;
  pool?: unknown;
  runtimeMode?: 'sandbox' | 'live';
  onCredentialsChanged?: (service: string, workspaceId?: string | null, userId?: string) => void;
  [key: string]: unknown;
}

export type PluginRouteHandler = (req: any, res: any, next: (err?: any) => void) => unknown;

export interface PluginRuntimeContext {
  userId?: string;
  workspaceMode: WorkspaceMode;
  rawWorkspaceMode?: WorkspaceMode;
  workspaceId?: string | null;
  runtimeMode?: 'sandbox' | 'live';
  phase?: 'catalog' | 'planning' | 'execution';
  actorId?: string;
  conversationId?: string;
  planId?: string;
  requestId?: string;
  signal?: AbortSignal;
  isFeatureEnabled?: (flag: string) => boolean;
  onConnectionUnavailable?: () => void;
}

export interface PluginExecutionContext {
  userId?: string;
  workspaceMode: WorkspaceMode;
  rawWorkspaceMode?: WorkspaceMode;
  workspaceId?: string | null;
  runtimeMode?: 'sandbox' | 'live';
  phase?: 'planning' | 'execution';
  /**
   * Server-owned marker set exclusively by the Gather search dispatcher to distinguish
   * planner Gather lookups from execution steps or other planning-phase reads.
   * Never derived from model or client arguments.
   */
  readonly gatherInvocation?: boolean;
  actorId?: string;
  conversationId?: string;
  planId?: string;
  stepId?: string;
  repo?: string;
  stepLeaseMap?: Map<string, string>;
  binding?: GenericConnectionBinding;
  stepPolicy?: PinnedStepPolicy;
  connections?: PlanConnections;
  signal?: AbortSignal;
  beforeDispatch?: (info: {
    toolName: string;
    bindingKey: string;
    stepId?: string;
  }) => Promise<void>;
}

export interface PluginCredentialFieldSpec {
  key: string;
  label: string;
  type: 'text' | 'password' | 'multiline';
  pattern?: string;
}

export interface PluginOAuthAuthSpec {
  mode: 'oauth2_pkce' | 'oauth2';
  issuerVerificationMode?: 'rfc9207_iss' | 'dedicated_redirect_uri';
  expectedIssuer?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  supportsPersonal?: boolean;
  supportsOrganization?: boolean;
}

export interface PluginSharedKeyAuthSpec {
  mode: 'shared_key' | 'api_key' | 'bearer' | 'basic';
  credentialFields: PluginCredentialFieldSpec[];
  scopeKey?: string;
  scopeLabel?: string;
  scopePattern?: RegExp;
}

export interface PluginCustomAuthSpec {
  mode: 'pairing' | 'none' | 'external' | 'custom';
  description?: string;
}

export type PluginAuthSpec =
  | PluginOAuthAuthSpec
  | PluginSharedKeyAuthSpec
  | PluginCustomAuthSpec;

export interface PluginScopeContext {
  userId?: string;
  workspaceMode: WorkspaceMode;
  workspaceId?: string | null;
  bindingKey?: string;
  credentialId?: string;
  credentials?: Record<string, unknown>;
  query?: string;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}

export interface ScopeCandidate {
  id: string;
  label: string;
  warning?: string;
}

export type ScopeCandidateResult =
  | { ok: true; items: ScopeCandidate[]; truncated: boolean }
  | { ok: false; status: number; code: string; error: string };

export interface DigestSourceReadWindow {
  dueAt: Date;
  recurrence: ScheduleRecurrence;
  previousScheduledDueAt: Date | null;
}

export interface DigestSourceReadContext {
  userId?: string;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  entry: GenericDigestSourceEntry;
  window: DigestSourceReadWindow;
  signal: AbortSignal;
}

export interface DigestSourceReadResult {
  items: Array<Record<string, unknown>>;
  truncated?: boolean;
  summaryText?: string;
  metadata?: Record<string, unknown>;
}

export interface DigestSourceCapability {
  readonly supportedWorkspaceModes?: ReadonlyArray<'personal' | 'organization'>;
  normalizeParams?(params: Record<string, unknown>): Record<string, unknown>;
  validateParams?(params: Record<string, unknown>): string | null;
  readItems(ctx: DigestSourceReadContext): Promise<DigestSourceReadResult>;
}

export interface DigestDeliverContext {
  userId?: string;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  config: GenericDigestConfigV1;
  renderedText: string;
  sourceResults: DigestSourceReadResult[];
  signal: AbortSignal;
  assertDispatchAuthority: () => Promise<void>;
}

export interface DigestDestinationCapability {
  readonly supportedWorkspaceModes?: ReadonlyArray<'personal' | 'organization'>;
  normalizeTarget?(target: Record<string, unknown>): Record<string, unknown>;
  validateTarget?(target: Record<string, unknown>): string | null;
  deliver(ctx: DigestDeliverContext): Promise<DeliveryReceipt>;
}

export interface AdapterExecuteOptions {
  signal?: AbortSignal;
  stepId?: string;
  catalog?: ReadonlyMap<string, ToolDefinition>;
  boardId?: string;
  chatId?: string;
  repo?: string;
  [key: string]: any;
}

export interface AdapterExecutor {
  execute(
    tool: string,
    args: any,
    options?: AdapterExecuteOptions,
  ): Promise<any>;
}

export interface ResolvedPluginRuntime {
  pluginId: string;
  tools: ToolDefinition[];
  bindings: Record<string, GenericConnectionBinding>;
  toolBindings: Record<string, string>; // toolName -> bindingKey
  approvedDefinitionHashes?: Record<string, string>;
  terminalOnlyTools?: ReadonlySet<string> | readonly string[];
  createAdapter(bindingKey: string, ctx: PluginExecutionContext): Promise<AdapterExecutor>;
}

export interface ServicePlugin {
  readonly id: string;
  readonly kind?: PluginKind; // defaults to 'native'
  readonly displayName: string;
  readonly description: string;
  readonly ui: PluginUiManifest;
  readonly routing?: PluginRoutingMetadata;
  resolveRuntime(ctx: PluginRuntimeContext): Promise<ResolvedPluginRuntime | null>;
  auth?: PluginAuthSpec;
  listScopeCandidates?(ctx: PluginScopeContext): Promise<ScopeCandidateResult>;
  testConnection?(
    ctx: PluginScopeContext & { credentials?: Record<string, unknown> },
  ): Promise<{ healthy: boolean; message: string }>;
  routes?(deps: PluginRouteDeps): PluginRouteHandler;
  digestSource?: DigestSourceCapability;
  digestDestination?: DigestDestinationCapability;
}
