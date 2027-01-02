import type {
  AnswerLookup,
  CalendarDigestDelivery,
  DeliveryReceipt,
  DigestPreviewChanges,
  GenericConnectionBinding,
  GenericDigestCandidate,
  GenericDigestConfigV1,
  GenericDigestDelivery,
  GenericDigestSourceEntry,
  JiraPlanConnection,
  PinnedStepPolicy,
  PluginUiManifest,
  RefusalCause,
  RefusalResourceBlock,
  RefreshedDigestPreview,
  ReportEvidence,
  ScheduleResponse,
  ScheduleView,
  ScheduleProposalMetadata,
  SlackPlanBindings,
} from '@wap/tool-schemas';
export type {
  DeliveryReceipt,
  DigestPreviewChanges,
  GenericDigestCandidate,
  GenericDigestConfigV1,
  GenericDigestDelivery,
  GenericDigestSourceEntry,
  RefusalCause,
  RefusalResourceBlock,
  RefreshedDigestPreview,
};
export type MessageRole = 'user' | 'assistant' | 'system';
export interface AuthMessageResponse {
  message: string;
  accessToken?: string;
  refreshToken?: string;
  tokenType?: string;
  user?: User;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  role: 'admin' | 'member';
  status: 'pending' | 'active' | 'disabled';
  inviteCode?: string;
  requireApproval?: boolean;
  pendingCount?: number;
  createdAt?: string;
}

export interface WorkspacesListResponse {
  personal: WorkspaceSummary;
  organizations: WorkspaceSummary[];
}
export type MessageStatus = 'sending' | 'sent' | 'failed';

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: string;
  status?: MessageStatus;
  timestamp?: string;
  created_at?: string;
  metadata?: { type?: string; planId?: string; planHash?: string; plan?: ActivePlan; resourceLabels?: Record<string, string>; requestId?: string; replyToMessageId?: string;
    reason?: string; suggestion?: string; unavailableServices?: Array<{ id: string; name: string }>;
    refusalCause?: RefusalCause; blockedResource?: RefusalResourceBlock;
    options?: string[]; context?: string; lookups?: AnswerLookup[]; usedDirectory?: string[];
    proposal?: ScheduleResponse; schedule?: ScheduleView; previous?: ScheduleProposalMetadata['previous']; services?: string[]; nextRuns?: string[]; timeZone?: string;
    digestCandidate?: ScheduleProposalMetadata['digestCandidate']; delivery?: CalendarDigestDelivery;
    reauthorize?: boolean; expiresAt?: string;
    scheduleId?: string | null; baseVersion?: number | null; runId?: string; name?: string; dueAt?: string; trigger?: string };
}

export type StepState = 'pending' | 'running' | 'succeeded' | 'failed' | 'paused' | 'skipped' | 'unknown';

export interface PlanStep {
  id: string;
  tool: string;
  description: string;
  args: Record<string, unknown>;
  chatId?: string;
  repo?: string;
  boardId?: string;
  databaseId?: string;
  dependsOn?: string[];
}

export type PersonalStatus = 'not_connected' | 'disconnected' | 'identity_connected' | 'needs_workspace' | 'scope_required' | 'needs_scope' | 'needs_membership' | 'connected' | 'reconnect_required' | 'temporarily_unavailable';

export interface PersonalCalendarSummary {
  id: string;
  summary: string;
  timeZone?: string;
  primary?: boolean;
  accessRole?: 'owner' | 'writer';
}

export interface PersonalSpreadsheetItem {
  id: string;
  title: string;
  canEdit: boolean;
  sheets?: string[];
}

export type MySheetsPickerSession =
  | { mode: 'google'; accessToken: string; expiresAt: string; developerKey: string; appId: string }
  | { mode: 'fake'; accessToken: string; expiresAt: string; fakePickerBaseUrl: string };

export interface ActivePlan {
  connections?: {
    myslack?: SlackPlanBindings;
    gmail?: { credentialId: string; email: string };
    mycalendar?: {
      credentialId: string;
      email: string;
      allowedCalendars: string[] | PersonalCalendarSummary[];
    };
    mysheets?: {
      credentialId: string;
      email: string;
      allowedSpreadsheets: string[] | PersonalSpreadsheetItem[];
    };
    trello?: {
      credentialId: string;
      memberId: string;
      username: string;
      boardIds: string[];
    };
    github?: {
      credentialId: string;
      githubUserId: string;
      login: string;
      repos: string[];
    };
    telegram?: {
      credentialId: string;
      telegramUserId: string;
      username: string;
      chatIds: string[];
    };
    notion?: {
      credentialId: string;
      workspaceId: string;
      workspaceName: string;
      botId: string;
      identityVersion: number;
      databaseIds: string[];
      databases?: Array<{ id: string; title: string; url?: string }>;
    };
    myjira?: JiraPlanConnection;
    bindings?: Record<string, GenericConnectionBinding>;
    stepPolicies?: Record<string, PinnedStepPolicy>;
  };
  resourceLabels?: Record<string, string>;
  id?: string;
  planHash?: string;
  status?: PlanStatus | 'pending' | 'approved';
  kind?: 'plan';
  summary: string;
  steps: PlanStep[];
  thinking?: string;
  warnings?: string[];
  reportEvidence?: ReportEvidence;
}

/** GET /api/conversations/attention: việc đang chờ bạn trong không gian hiện tại. */
export interface AttentionSummary {
  pendingPlans: Array<{ conversationId: string; title: string | null; planId: string; summary: string | null; stepCount: number; expiresAt: string }>;
  needsAttention: Array<{ conversationId: string; title: string | null; planId: string; status: 'partial' | 'unknown' | 'reconciliation_required'; updatedAt: string }>;
}

export interface Conversation {
  id: string;
  title?: string | null;
  updatedAt?: string;
  updated_at?: string;
  created_at?: string;
  status?: string;
  user_id?: string;
}

export interface ServiceConfig {
  name: string;
  title: string;
  connected: boolean;
  allowedScope?: string[];
}

export interface User {
  id: string;
  email: string;
  name: string;
  role?: 'member' | 'admin';
  status?: 'pending' | 'active' | 'disabled';
  emailVerified?: boolean;
  hasPassword?: boolean;
  hasGoogle?: boolean;
}

export interface AdminUser extends User {
  role: 'member' | 'admin'; status: 'pending' | 'active' | 'disabled';
  emailVerified: boolean; hasPassword: boolean; hasGoogle: boolean;
  createdAt: string; openSessions: number;
}
export interface AdminUserPage {
  users: AdminUser[];
  total: number;
  pendingCount: number;
  page: number;
  limit: number;
  inviteCode?: string;
  requireApproval?: boolean;
  workspaceName?: string;
}

export interface AccountProfile {
  id: string; email: string; name: string; role: 'member' | 'admin'; createdAt: string;
  hasPassword: boolean; hasGoogle: boolean; googleEmail: string | null;
}
export interface AccountSession { id: string; device: string; createdAt: string; lastUsedAt: string; current: boolean }

export type PlanStatus = 'idle' | 'preview' | 'approving' | 'executing' | 'completed' | 'rejected' | 'partial' | 'reconciliation_required' | 'stopped' | 'failed';

export interface ExecutionSnapshot {
  plan: Omit<Partial<ActivePlan>, 'status'> & { id: string; convId: string; status: string };
  execution: { status: PlanStatus; pausedStepId?: string };
  steps: Array<{
    stepId: string;
    tool: string;
    status: StepState;
    output?: unknown;
    error?: { message?: string; code?: string; category?: string; details?: Record<string, unknown> } | string | null;
    startedAt?: string | null;
    completedAt?: string | null;
    durationMs?: number | null;
  }>;
  recoveryActions: Array<'retry' | 'skip' | 'stop' | 'continue'|'slack-reconcile'>;
}

export interface ClarificationState {
  question: string;
  options: string[];
  context?: string;
  reason?: 'read_only' | 'destination';
}

export interface GatherStep {
  tool: string;
  result?: string;
  status: 'running' | 'completed';
}

export interface GatherState {
  isGathering: boolean;
  steps: GatherStep[];
  summary: string;
}

export interface ServiceInfo {
  connection?: 'shared' | 'personal';
  personalStatus?: PersonalStatus;
  email?: string;
  username?: string;
  login?: string;
  workspaceName?: string;
  connectedAt?: string;
  selectedCalendars?: PersonalCalendarSummary[];
  selectedSpreadsheets?: PersonalSpreadsheetItem[];
  selectedDatabases?: Array<{ id: string; title: string; url?: string }>;
  statusReason?: string;
  id: string;
  pluginId?: string;
  name: string;
  description?: string;
  ui?: PluginUiManifest;
  connected: boolean;
  configured?: boolean;
  tools?: string[];
  connectionStatus?: 'healthy' | 'unhealthy' | 'unconfigured' | 'unchecked';
  lastCheckedAt?: string | null;
  allowedScope?: string[];
  /** Server can list pickable scope entries (POST /api/services/:id/scope-candidates). */
  scopeCandidates?: boolean;
  credentialFields?: Array<{ key: string; label: string; type?: 'text' | 'password' | 'multiline'; pattern?: string }>;
  scopeKey?: string;
  scopeLabel?: string;
}

export type ServiceStatus = ServiceInfo;

// --- External Connectors (Phase 3 & 4 metadata DTOs — zero secrets) ---

export type ExternalConnectorDriverType = 'mcp_http' | 'openapi_rest';
export type ExternalConnectorAuthType = 'none' | 'api_key' | 'bearer' | 'basic' | 'oauth2_pkce';
export type ExternalConnectorAuthOwnership = 'shared' | 'per_member';
export type ExternalConnectorStatus = 'active' | 'paused' | 'error';
export type ExternalToolPolicyStatus = 'pending_review' | 'enabled' | 'disabled' | 'needs_reapproval';
export type ExternalToolDiscoveryStatus = 'present' | 'disappeared';
export type ExternalToolSideEffect = 'read' | 'write';
export type ExternalToolRiskLevel = 'low' | 'medium' | 'high';
export type ExternalOAuthIssuerVerificationMode = 'rfc9207_iss' | 'dedicated_redirect_uri';
export type ExternalOAuthTokenAuthMethod = 'client_secret_post' | 'client_secret_basic' | 'none';

export interface ExternalOAuthConfirmedHosts {
  authorizeHost: string;
  tokenHost: string;
  resourceHost: string;
}

export interface ExternalOAuthPublicMeta {
  issuerKey: string;
  issuerVerificationMode: ExternalOAuthIssuerVerificationMode;
  callbackPath: string;
  redirectUri: string;
  authorizeHost: string;
  tokenHost: string;
  resourceHost: string;
  expectedIssuer: string;
  tokenEndpointAuthMethod: ExternalOAuthTokenAuthMethod;
  rotatingRefreshTokens: boolean;
  requiresClientSecret: boolean;
  hasClientSecret?: boolean;
}

export interface PublicExternalAuthSummary {
  authType: ExternalConnectorAuthType | string;
  authConfig: Record<string, unknown>;
  oauthEnabled: boolean;
  targetUrl?: string;
  oauthMeta?: ExternalOAuthPublicMeta;
}

export interface ExternalConnectorDto {
  id: string;
  ownerType: 'personal' | 'organization';
  workspaceId: string | null;
  ownerUserId: string | null;
  slug: string;
  displayName: string;
  description: string;
  driverType: ExternalConnectorDriverType;
  status: ExternalConnectorStatus;
  endpointUrl: string | null;
  baseUrl: string | null;
  endpointOrigin: string;
  authType: ExternalConnectorAuthType;
  authOwnership: ExternalConnectorAuthOwnership;
  authConfig: Record<string, unknown>;
  authConfigHash: string;
  authConfigVersion: number;
  keywords: string[];
  specSha256: string | null;
  policyVersion: number;
  lastSyncedAt: string | null;
  syncEpoch?: string | null;
  lastError: string | null;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  authSummary?: PublicExternalAuthSummary;
}

export type ConnectorSummary = ExternalConnectorDto;

export type ExternalPrimitiveAllowlistValue = string | number | boolean | null;

export interface ExternalParamAllowlistRuleObject {
  values?: readonly ExternalPrimitiveAllowlistValue[];
  allowedValues?: readonly ExternalPrimitiveAllowlistValue[];
  enum?: readonly ExternalPrimitiveAllowlistValue[];
  prefixes?: readonly string[];
  prefix?: string;
  patterns?: readonly string[];
  pattern?: string;
  regex?: string;
}

export type ExternalParamAllowlistRule =
  | readonly ExternalPrimitiveAllowlistValue[]
  | ExternalParamAllowlistRuleObject;

export type ExternalParamAllowlists = Record<string, ExternalParamAllowlistRule>;

export interface ExternalConnectorToolDto {
  id: string;
  connectorId: string;
  toolKey: string;
  toolName?: string;
  fullToolName?: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  transportSpec: Record<string, unknown>;
  serverHints: Record<string, unknown>;
  definitionHash: string;
  approvedDefinitionHash: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  policyStatus: ExternalToolPolicyStatus;
  discoveryStatus: ExternalToolDiscoveryStatus;
  sideEffect: ExternalToolSideEffect;
  riskLevel: ExternalToolRiskLevel;
  allowPostRead: boolean;
  paramAllowlists: ExternalParamAllowlists;
  createdAt?: string;
  updatedAt: string;
}

export interface ExternalCredentialMetadataDto {
  id: string;
  connectorId: string;
  userId?: string | null;
  ownerUserId?: string | null;
  credentialKind: 'shared_secret' | 'member_grant' | 'client_secret';
  status: 'active' | 'revoked' | 'reconnect_required';
  statusReason?: string | null;
  identityVersion: number;
  boundEndpointOrigin: string;
  boundAuthConfigHash: string;
  authConfigVersion?: number;
  tokenExpiresAt: string | null;
  refreshState?: 'idle' | 'refreshing';
  createdAt?: string;
  updatedAt: string;
}

export interface ExternalConnectorAuditLogDto {
  id: string;
  connectorId: string | null;
  actorUserId: string;
  action: string;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface CreateExternalConnectorRequest {
  slug: string;
  displayName: string;
  description?: string;
  driverType: ExternalConnectorDriverType;
  endpointUrl?: string;
  baseUrl?: string;
  authType: ExternalConnectorAuthType;
  authOwnership?: ExternalConnectorAuthOwnership;
  authConfig?: Record<string, unknown>;
  keywords?: string[];
}

export interface UpdateExternalConnectorRequest {
  displayName?: string;
  description?: string;
  status?: ExternalConnectorStatus;
  endpointUrl?: string;
  baseUrl?: string;
  authType?: ExternalConnectorAuthType;
  authOwnership?: ExternalConnectorAuthOwnership;
  authConfig?: Record<string, unknown>;
  keywords?: string[];
}

export interface UpdateExternalToolPolicyRequest {
  policyStatus?: 'enabled' | 'disabled' | 'needs_reapproval';
  expectedDefinitionHash?: string;
  expectedPolicyVersion?: number;
  sideEffect?: ExternalToolSideEffect;
  riskLevel?: ExternalToolRiskLevel;
  allowPostRead?: boolean;
  paramAllowlists?: ExternalParamAllowlists;
}

export interface SaveExternalCredentialRequest {
  credentialKind?: 'shared_secret' | 'member_grant' | 'client_secret';
  secretPayload: Record<string, unknown>;
  tokenExpiresAt?: string | null;
  expectedAuthConfigHash?: string;
  expectedAuthConfigVersion?: number;
  expectedEndpointOrigin?: string;
}

export interface StartExternalOAuthRequest {
  confirmedHosts: ExternalOAuthConfirmedHosts;
  returnTo?: string;
}

export interface StartExternalOAuthResponse {
  authorizationUrl: string;
  stateExpiresAt: string;
  issuerVerificationMode: ExternalOAuthIssuerVerificationMode;
  redirectUri: string;
  confirmedHosts: ExternalOAuthConfirmedHosts;
}

export type PluginOAuthCallbackKind = 'shared' | 'native_dedicated' | 'external_dedicated';

export interface CompletePluginOAuthCallbackRequest {
  callbackKind: PluginOAuthCallbackKind;
  connectorId?: string;
  pluginId?: string;
  issuerKey?: string;
  codeValues: string[];
  stateValues: string[];
  issValues: string[];
}

export interface CompletePluginOAuthCallbackResponse {
  ok: true;
  status: 'active';
  connectorId?: string;
  credentialId?: string;
  identityVersion?: number;
  returnTo?: string;
}

export interface ExternalConnectorListResponse {
  connectors: ConnectorSummary[];
  oauthEnabled: boolean;
}

export interface ExternalConnectorDetailResponse {
  connector: ConnectorSummary;
  tools: ExternalConnectorToolDto[];
  credentials: ExternalCredentialMetadataDto[];
  oauthEnabled: boolean;
}

export interface ExternalConnectorSyncResponse {
  policyVersion: number;
  tools: ExternalConnectorToolDto[];
  rugPulledTools: string[];
  disappearedTools: string[];
  syncEpoch: string;
  truncated?: boolean;
}

export interface ExternalConnectorImportResponse {
  policyVersion: number;
  tools: ExternalConnectorToolDto[];
  rugPulledTools: string[];
  disappearedTools: string[];
  syncEpoch: string;
  truncated?: boolean;
  skippedOperations?: Array<{ path?: string; method?: string; reason?: string }>;
  specSha256: string;
}

export interface ExternalConnectorPolicyResponse {
  policyVersion: number;
  tool: ExternalConnectorToolDto;
}
