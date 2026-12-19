import type pg from 'pg';
import type { PoolClient } from 'pg';
import {
  StepError,
  assertNoSecretQueryParams,
  encryptCredentials,
  redactUrlForLog,
  validateConnectorUrl,
  validateExternalOAuth2AuthConfig,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import {
  isPlainObject,
  isUnsafeObjectKey,
  type CredentialBinding,
  type GenericConnectionBinding,
  type PluginRuntimeContext,
} from '@wap/tool-schemas';
import {
  assertConnectorPermission,
  canonicalJson,
  classifyInitialToolPolicy,
  computeAuthConfigHash,
  computeDefinitionHash,
  sha256Hex,
  validateConnectorSlug,
  validatePolicyApprovalTransition,
  validateToolKey,
  type ConnectorAction,
  type ConnectorActor,
  type ConnectorAuthOwnership,
  type ConnectorAuthType,
  type ConnectorDriverType,
  type ConnectorOwnershipRecord,
  type ConnectorRiskLevel,
  type ConnectorSideEffect,
  type ConnectorToolPolicyStatus,
  type ParamAllowlists,
} from '../../services/external/policy.js';
import {
  assertEncryptedCredentialsFormat,
  buildConnectorAuditDetails,
  executeConditionalRefreshUpdate,
  invalidateGrants,
  validateOptionalDate,
  type InvalidateGrantsOptions,
  type RefreshLeaseSnapshot,
  type ScopedOwnerTarget,
} from '../../services/external/credentials.js';

export { invalidateGrants };

export const MAX_PERSONAL_CONNECTORS = 10;
export const MAX_ORG_CONNECTORS = 25;
export const MAX_DISCOVERED_TOOLS_PER_CONNECTOR = 60;
export const MAX_ENABLED_TOOLS_PER_CONNECTOR = 40;

export class ExternalConnectorRepoError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ExternalConnectorRepoError';
    this.status = status;
    this.code = code;
  }
}

export interface ExternalConnectorDto {
  id: string;
  ownerType: 'personal' | 'organization';
  workspaceId: string | null;
  ownerUserId: string | null;
  slug: string;
  displayName: string;
  description: string;
  driverType: ConnectorDriverType;
  status: 'active' | 'paused' | 'error';
  endpointUrl: string | null;
  baseUrl: string | null;
  endpointOrigin: string;
  authType: ConnectorAuthType;
  authOwnership: ConnectorAuthOwnership;
  authConfig: Record<string, unknown>;
  authConfigHash: string;
  authConfigVersion: number;
  keywords: string[];
  specSha256: string | null;
  policyVersion: number;
  lastSyncedAt: Date | null;
  syncEpoch: string | null;
  lastError: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export type ToolDiscoveryStatus = 'present' | 'disappeared';

export interface ExternalConnectorToolDto {
  id: string;
  connectorId: string;
  toolKey: string;
  fullToolName: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  transportSpec: Record<string, unknown>;
  serverHints: Record<string, unknown>;
  definitionHash: string;
  approvedDefinitionHash: string | null;
  policyStatus: ConnectorToolPolicyStatus;
  discoveryStatus: ToolDiscoveryStatus;
  sideEffect: ConnectorSideEffect;
  riskLevel: ConnectorRiskLevel;
  allowPostRead: boolean;
  paramAllowlists: ParamAllowlists;
  approvedBy: string | null;
  approvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ExternalConnectorAuditLogDto {
  id: string;
  connectorId: string | null;
  actorUserId: string;
  action: string;
  details: Record<string, unknown>;
  createdAt: Date;
}

export interface CreateConnectorInput {
  slug: string;
  displayName: string;
  description?: string;
  driverType: ConnectorDriverType;
  endpointUrl?: string | URL;
  baseUrl?: string | URL;
  authType: ConnectorAuthType;
  authOwnership?: ConnectorAuthOwnership;
  authConfig?: Record<string, unknown>;
  keywords?: readonly string[];
  specSha256?: string | null;
  rawSpecJson?: Record<string, unknown> | null;
  reservedPluginIds?: Iterable<string>;
  addressPolicy?: AddressPolicyConfig;
}

export interface UpdateConnectorConfigPatch {
  displayName?: string;
  description?: string;
  status?: 'active' | 'paused' | 'error';
  endpointUrl?: string | URL;
  baseUrl?: string | URL;
  authType?: ConnectorAuthType;
  authOwnership?: ConnectorAuthOwnership;
  authConfig?: Record<string, unknown>;
  keywords?: readonly string[];
  specSha256?: string | null;
  rawSpecJson?: Record<string, unknown> | null;
  lastError?: string | null;
  addressPolicy?: AddressPolicyConfig;
}

export interface DiscoveredConnectorToolInput {
  toolKey: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  transportSpec: Record<string, unknown>;
  serverHints?: Record<string, unknown>;
  httpMethod?: string;
}

export interface ApproveToolPolicyInput {
  expectedDefinitionHash: string;
  expectedPolicyVersion: number;
  sideEffect: ConnectorSideEffect;
  riskLevel: ConnectorRiskLevel;
  allowPostRead?: boolean;
  paramAllowlists?: ParamAllowlists;
}

export interface SyncExpectedCredential {
  credentialId: string;
  identityVersion: number;
  credentialKind: 'shared_secret' | 'member_grant';
  userId: string | null;
}

export interface SyncDiscoveredToolsOptions {
  truncated?: boolean;
  expectedSyncEpoch?: string | null;
  expectedAuthConfigVersion?: number;
  expectedEndpointOrigin?: string;
  expectedEndpointUrl?: string | null;
  expectedBaseUrl?: string | null;
  expectedPolicyVersion?: number;
  expectedCredential?: SyncExpectedCredential;
  requireActiveConnector?: boolean;
  specUpdate?: {
    specSha256: string;
    rawSpecJson: Record<string, unknown>;
  };
}

export interface ConnectorForSyncSnapshot {
  id: string;
  ownerType: 'personal' | 'organization';
  workspaceId: string | null;
  ownerUserId: string | null;
  slug: string;
  displayName: string;
  driverType: ConnectorDriverType;
  status: 'active' | 'paused' | 'error';
  endpointUrl: string | null;
  baseUrl: string | null;
  endpointOrigin: string;
  authType: ConnectorAuthType;
  authOwnership: ConnectorAuthOwnership;
  authConfig: Record<string, unknown>;
  authConfigHash: string;
  authConfigVersion: number;
  policyVersion: number;
  syncEpoch: string | null;
  specSha256: string | null;
}

export interface ConnectorForOAuthSnapshot {
  id: string;
  ownerType: 'personal' | 'organization';
  workspaceId: string | null;
  ownerUserId: string | null;
  slug: string;
  displayName: string;
  driverType: ConnectorDriverType;
  status: 'active' | 'paused' | 'error';
  endpointUrl: string | null;
  baseUrl: string | null;
  endpointOrigin: string;
  authType: ConnectorAuthType;
  authOwnership: ConnectorAuthOwnership;
  authConfig: Record<string, unknown>;
  authConfigHash: string;
  authConfigVersion: number;
}

export interface ExternalRuntimeToolSnapshot {
  id: string;
  connectorId: string;
  toolKey: string;
  fullToolName: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  transportSpec: Record<string, unknown>;
  serverHints: Record<string, unknown>;
  definitionHash: string;
  approvedDefinitionHash: string;
  sideEffect: ConnectorSideEffect;
  riskLevel: ConnectorRiskLevel;
  allowPostRead: boolean;
  paramAllowlists: ParamAllowlists;
}

export interface ExternalRuntimeConnectorSnapshot {
  id: string;
  ownerType: 'personal' | 'organization';
  workspaceId: string | null;
  ownerUserId: string | null;
  slug: string;
  displayName: string;
  description: string;
  driverType: ConnectorDriverType;
  status: 'active';
  endpointUrl: string | null;
  baseUrl: string | null;
  redactedEndpointUrl: string | null;
  redactedBaseUrl: string | null;
  endpointOrigin: string;
  authType: ConnectorAuthType;
  authOwnership: ConnectorAuthOwnership;
  authConfig: Record<string, unknown>;
  authConfigHash: string;
  authConfigVersion: number;
  keywords: string[];
  policyVersion: number;
  credentialId: string;
  identityVersion: number;
  tools: ExternalRuntimeToolSnapshot[];
}

interface ConnectorRow {
  id: string;
  owner_type: 'personal' | 'organization';
  workspace_id: string | null;
  owner_user_id: string | null;
  slug: string;
  display_name: string;
  description: string;
  driver_type: ConnectorDriverType;
  status: 'active' | 'paused' | 'error';
  endpoint_url: string | null;
  base_url: string | null;
  endpoint_origin: string;
  auth_type: ConnectorAuthType;
  auth_ownership: ConnectorAuthOwnership;
  auth_config: Record<string, unknown>;
  auth_config_hash: string;
  auth_config_version: number;
  keywords: string[];
  spec_sha256: string | null;
  raw_spec_json: Record<string, unknown> | null;
  policy_version: number;
  last_synced_at: Date | null;
  sync_epoch?: string | null;
  last_error: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

interface ToolRow {
  id: string;
  connector_id: string;
  tool_key: string;
  full_tool_name: string;
  title: string;
  description: string;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
  transport_spec: Record<string, unknown>;
  server_hints: Record<string, unknown>;
  definition_hash: string;
  approved_definition_hash: string | null;
  policy_status: ConnectorToolPolicyStatus;
  discovery_status: ToolDiscoveryStatus;
  side_effect: ConnectorSideEffect;
  risk_level: ConnectorRiskLevel;
  allow_post_read: boolean;
  param_allowlists: ParamAllowlists;
  approved_by: string | null;
  approved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_AUTH_TYPES = new Set<ConnectorAuthType>([
  'none',
  'api_key',
  'bearer',
  'basic',
  'oauth2_pkce',
]);
const VALID_DRIVER_TYPES = new Set<ConnectorDriverType>(['mcp_http', 'openapi_rest']);
const VALID_STATUSES = new Set(['active', 'paused', 'error']);
const CONNECTOR_SELECT_COLS = `*, to_char(last_synced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS sync_epoch`;

function toConnectorDto(row: ConnectorRow): ExternalConnectorDto {
  return {
    id: row.id,
    ownerType: row.owner_type,
    workspaceId: row.workspace_id,
    ownerUserId: row.owner_user_id,
    slug: row.slug,
    displayName: row.display_name,
    description: row.description,
    driverType: row.driver_type,
    status: row.status,
    endpointUrl: row.endpoint_url ? redactUrlForLog(row.endpoint_url) : null,
    baseUrl: row.base_url ? redactUrlForLog(row.base_url) : null,
    endpointOrigin: row.endpoint_origin,
    authType: row.auth_type,
    authOwnership: row.auth_ownership,
    authConfig: row.auth_config ?? {},
    authConfigHash: row.auth_config_hash,
    authConfigVersion: row.auth_config_version,
    keywords: Array.isArray(row.keywords) ? [...row.keywords] : [],
    specSha256: row.spec_sha256,
    policyVersion: row.policy_version,
    lastSyncedAt: row.last_synced_at,
    syncEpoch: row.sync_epoch ?? null,
    lastError: row.last_error,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateAndNormalizeTargetUrls(
  driverType: ConnectorDriverType,
  rawEndpointUrl: string | URL | undefined,
  rawBaseUrl: string | URL | undefined,
  policy: AddressPolicyConfig | undefined,
): { endpointUrl: string | null; baseUrl: string | null; endpointOrigin: string } {
  try {
    if (driverType === 'mcp_http') {
      if (!rawEndpointUrl || rawBaseUrl !== undefined) {
        throw new ExternalConnectorRepoError(
          400,
          'INVALID_CONNECTOR_URL',
          'mcp_http connectors require endpointUrl and forbid baseUrl.',
        );
      }
      const parsed = validateConnectorUrl(rawEndpointUrl, policy);
      assertNoSecretQueryParams(parsed);
      return {
        endpointUrl: parsed.href,
        baseUrl: null,
        endpointOrigin: parsed.origin,
      };
    }

    if (!rawBaseUrl || rawEndpointUrl !== undefined) {
      throw new ExternalConnectorRepoError(
        400,
        'INVALID_CONNECTOR_URL',
        'openapi_rest connectors require baseUrl and forbid endpointUrl.',
      );
    }
    const parsed = validateConnectorUrl(rawBaseUrl, policy);
    assertNoSecretQueryParams(parsed, { forbidAnyQuery: true });
    if (parsed.hash) {
      throw new ExternalConnectorRepoError(
        400,
        'INVALID_CONNECTOR_URL',
        'openapi_rest baseUrl must not contain a URL fragment.',
      );
    }
    return {
      endpointUrl: null,
      baseUrl: parsed.href,
      endpointOrigin: parsed.origin,
    };
  } catch (err) {
    if (err instanceof ExternalConnectorRepoError) {
      throw err;
    }
    if (err instanceof StepError) {
      const code =
        err.code === 'CONNECTOR_URL_SECRET_FORBIDDEN'
          ? 'CONNECTOR_URL_SECRET_FORBIDDEN'
          : err.code ?? 'EGRESS_BLOCKED';
      throw new ExternalConnectorRepoError(400, code, err.message);
    }
    throw err;
  }
}

function toToolDto(row: ToolRow): ExternalConnectorToolDto {
  return {
    id: row.id,
    connectorId: row.connector_id,
    toolKey: row.tool_key,
    fullToolName: row.full_tool_name,
    title: row.title,
    description: row.description,
    inputSchema: row.input_schema,
    outputSchema: row.output_schema,
    transportSpec: row.transport_spec,
    serverHints: row.server_hints ?? {},
    definitionHash: row.definition_hash,
    approvedDefinitionHash: row.approved_definition_hash,
    policyStatus: row.policy_status,
    discoveryStatus: row.discovery_status ?? 'present',
    sideEffect: row.side_effect,
    riskLevel: row.risk_level,
    allowPostRead: row.allow_post_read,
    paramAllowlists: row.param_allowlists ?? {},
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToOwnership(row: ConnectorRow): ConnectorOwnershipRecord {
  return {
    id: row.id,
    ownerType: row.owner_type,
    workspaceId: row.workspace_id,
    ownerUserId: row.owner_user_id,
    authOwnership: row.auth_ownership,
    status: row.status,
  };
}

const MAX_AUTH_CONFIG_DEPTH = 16;
const MAX_TOOL_SCHEMA_DEPTH = 32;

const FORBIDDEN_AUTH_CONFIG_KEYS = new Set([
  'apikey',
  'clientsecret',
  'accesstoken',
  'refreshtoken',
  'bearertoken',
  'idtoken',
  'password',
  'passwd',
  'passphrase',
  'secret',
  'secretkey',
  'privatekey',
  'token',
  'authorization',
  'cookie',
  'setcookie',
  'encryptedsecret',
  'sessiontoken',
  'authtoken',
  'oauthtoken',
  'credentials',
  'signingkey',
  'signingsecret',
  'webhooksecret',
  'basicauth',
  'tokenvalue',
  'keyvalue',
  'secretvalue',
]);

const SECRET_AUTH_CONFIG_SUFFIX_RE =
  /(?:secret|password|passwd|passphrase|privatekey|apikey|accesstoken|refreshtoken|bearertoken|idtoken|encryptedsecret|authtoken|sessiontoken|signingkey|cookie)$/;

function isSecretAuthConfigKey(key: string): boolean {
  const normalized = key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  if (!normalized) return false;
  return (
    FORBIDDEN_AUTH_CONFIG_KEYS.has(normalized) ||
    SECRET_AUTH_CONFIG_SUFFIX_RE.test(normalized)
  );
}

function assertSafeJsonValue(
  value: unknown,
  label: string,
  depth: number,
  maxDepth: number,
  rejectSecretKeys: boolean,
): void {
  if (depth > maxDepth) {
    throw new ExternalConnectorRepoError(
      400,
      rejectSecretKeys ? 'INVALID_AUTH_CONFIG' : 'INVALID_TOOL_SCHEMA',
      `${label} exceeds maximum nesting depth (${maxDepth}).`,
    );
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertSafeJsonValue(item, label, depth + 1, maxDepth, rejectSecretKeys);
    }
    return;
  }
  if (!isPlainObject(value)) {
    throw new ExternalConnectorRepoError(
      400,
      rejectSecretKeys ? 'INVALID_AUTH_CONFIG' : 'INVALID_TOOL_SCHEMA',
      `${label} must contain only JSON-serializable plain objects, arrays, and primitives.`,
    );
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (isUnsafeObjectKey(key)) {
      throw new ExternalConnectorRepoError(
        400,
        rejectSecretKeys ? 'INVALID_AUTH_CONFIG' : 'INVALID_TOOL_SCHEMA',
        `Unsafe key '${key}' in ${label}.`,
      );
    }
    if (rejectSecretKeys && isSecretAuthConfigKey(key)) {
      throw new ExternalConnectorRepoError(
        400,
        'INVALID_AUTH_CONFIG',
        `Secret-bearing field '${key}' is forbidden in unencrypted authConfig; store secrets via ExternalCredentialVault.`,
      );
    }
    const prop = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (prop !== undefined) {
      assertSafeJsonValue(prop, label, depth + 1, maxDepth, rejectSecretKeys);
    }
  }
}

function sanitizeAuthConfig(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new ExternalConnectorRepoError(
      400,
      'INVALID_AUTH_CONFIG',
      'authConfig must be a plain object.',
    );
  }
  assertSafeJsonValue(raw, 'authConfig', 0, MAX_AUTH_CONFIG_DEPTH, true);
  return raw;
}

function normalizeAuthConfigForWrite(
  authType: ConnectorAuthType,
  raw: unknown,
  policy: AddressPolicyConfig | undefined,
): Record<string, unknown> {
  if (authType !== 'oauth2_pkce') {
    return sanitizeAuthConfig(raw);
  }
  try {
    return validateExternalOAuth2AuthConfig(raw, policy) as unknown as Record<string, unknown>;
  } catch (err) {
    if (err instanceof StepError) {
      throw new ExternalConnectorRepoError(
        typeof err.statusCode === 'number' ? err.statusCode : 400,
        err.code || 'INVALID_OAUTH_CONFIG',
        err.message,
      );
    }
    throw err;
  }
}

function isScopesOnlyOAuthChange(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): boolean {
  if (!isPlainObject(prev) || !isPlainObject(next)) {
    return false;
  }
  const withoutScopes = (obj: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      if (key === 'scopes') continue;
      out[key] = obj[key];
    }
    return out;
  };
  if (canonicalJson(withoutScopes(prev)) !== canonicalJson(withoutScopes(next))) {
    return false;
  }
  return canonicalJson(prev.scopes ?? []) !== canonicalJson(next.scopes ?? []);
}

function validateSafeToolObject(raw: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw new ExternalConnectorRepoError(
      400,
      'INVALID_TOOL_SCHEMA',
      `${label} must be a plain object.`,
    );
  }
  assertSafeJsonValue(raw, label, 0, MAX_TOOL_SCHEMA_DEPTH, false);
  return raw;
}

function sanitizeKeywords(keywords: readonly string[] | undefined): string[] {
  if (!keywords) return [];
  const unique = new Set<string>();
  for (const kw of keywords) {
    if (typeof kw !== 'string') continue;
    const trimmed = kw.trim();
    if (trimmed.length > 0 && trimmed.length <= 64) {
      unique.add(trimmed);
    }
    if (unique.size >= 32) break;
  }
  return Array.from(unique);
}

function validateDisplayName(name: unknown): string {
  if (typeof name !== 'string') {
    throw new ExternalConnectorRepoError(400, 'INVALID_DISPLAY_NAME', 'displayName is required.');
  }
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > 80) {
    throw new ExternalConnectorRepoError(
      400,
      'INVALID_DISPLAY_NAME',
      'displayName must be between 1 and 80 characters.',
    );
  }
  return trimmed;
}

async function resolveScopedActor(
  queryable: Pick<PoolClient, 'query'>,
  actor: ConnectorActor,
  action: ConnectorAction,
  options?: { lockMembership?: boolean },
): Promise<{ verifiedActor: ConnectorActor; ownerScope: ScopedOwnerTarget }> {
  if (!actor || !actor.userId) {
    throw new ExternalConnectorRepoError(401, 'AUTH_REQUIRED', 'Authentication required.');
  }
  if (
    actor.workspaceMode === 'legacy' ||
    (actor.workspaceMode !== 'personal' && actor.workspaceMode !== 'organization')
  ) {
    throw new ExternalConnectorRepoError(
      400,
      'WORKSPACE_HEADER_REQUIRED',
      'X-Workspace-Id header is required.',
    );
  }
  if (!UUID_REGEX.test(actor.userId)) {
    throw new ExternalConnectorRepoError(403, 'WORKSPACE_ACCESS_DENIED', 'Invalid userId.');
  }

  const normalizedUserId = actor.userId.toLowerCase();
  const shareLock = options?.lockMembership ? ' FOR SHARE' : '';

  if (actor.workspaceMode === 'personal') {
    const userRes = await queryable.query<{ status: string }>(
      `SELECT status FROM users WHERE id = $1${shareLock}`,
      [normalizedUserId],
    );
    if (userRes.rows[0]?.status !== 'active') {
      throw new ExternalConnectorRepoError(403, 'ACCOUNT_INACTIVE', 'User account is not active.');
    }
    const ownerScope: ScopedOwnerTarget = {
      ownerType: 'personal',
      workspaceId: null,
      ownerUserId: normalizedUserId,
    };
    const verifiedActor: ConnectorActor = {
      ...actor,
      userId: normalizedUserId,
      workspaceId: null,
      orgRole: null,
      membershipStatus: null,
    };
    assertConnectorPermission(verifiedActor, ownerScope, action);
    return { verifiedActor, ownerScope };
  }

  if (!actor.workspaceId || !UUID_REGEX.test(actor.workspaceId)) {
    throw new ExternalConnectorRepoError(
      403,
      'WORKSPACE_ACCESS_DENIED',
      'Valid organization workspaceId is required.',
    );
  }
  const normalizedWorkspaceId = actor.workspaceId.toLowerCase();

  // Lock workspace_members BEFORE users to match AdminUserRepo.mutateForWorkspace lock order.
  const memberRes = await queryable.query<{
    role: 'admin' | 'member';
    status: 'active' | 'pending' | 'disabled';
  }>(
    `SELECT role, status
     FROM workspace_members
     WHERE workspace_id = $1 AND user_id = $2${shareLock}`,
    [normalizedWorkspaceId, normalizedUserId],
  );
  const userRes = await queryable.query<{ status: string }>(
    `SELECT status FROM users WHERE id = $1${shareLock}`,
    [normalizedUserId],
  );
  if (userRes.rows[0]?.status !== 'active') {
    throw new ExternalConnectorRepoError(403, 'ACCOUNT_INACTIVE', 'User account is not active.');
  }
  const member = memberRes.rows[0];
  const verifiedActor: ConnectorActor = {
    ...actor,
    userId: normalizedUserId,
    workspaceId: normalizedWorkspaceId,
    orgRole: member?.role ?? null,
    membershipStatus: member?.status ?? null,
  };
  const ownerScope: ScopedOwnerTarget = {
    ownerType: 'organization',
    workspaceId: normalizedWorkspaceId,
    ownerUserId: null,
  };
  assertConnectorPermission(verifiedActor, ownerScope, action);
  return { verifiedActor, ownerScope };
}

async function queryScopedConnector(
  queryable: Pick<PoolClient, 'query'>,
  connectorId: string,
  ownerScope: ScopedOwnerTarget,
  forUpdate: boolean,
): Promise<ConnectorRow | undefined> {
  const lock = forUpdate ? ' FOR UPDATE' : '';
  const res =
    ownerScope.ownerType === 'personal'
      ? await queryable.query<ConnectorRow>(
          `SELECT ${CONNECTOR_SELECT_COLS} FROM external_connectors
           WHERE id = $1 AND owner_type = 'personal' AND owner_user_id = $2${lock}`,
          [connectorId, ownerScope.ownerUserId],
        )
      : await queryable.query<ConnectorRow>(
          `SELECT ${CONNECTOR_SELECT_COLS} FROM external_connectors
           WHERE id = $1 AND owner_type = 'organization' AND workspace_id = $2${lock}`,
          [connectorId, ownerScope.workspaceId],
        );
  return res.rows[0];
}

export class ExternalConnectorRepo {
  private readonly encryptionKey?: string;
  private readonly defaultAddressPolicy?: AddressPolicyConfig;

  constructor(
    private readonly pool: pg.Pool,
    options?: { encryptionKey?: string; addressPolicy?: AddressPolicyConfig },
  ) {
    this.encryptionKey = options?.encryptionKey;
    this.defaultAddressPolicy = options?.addressPolicy;
  }

  private async readConsistentRuntimeSnapshot(
    ctx: PluginRuntimeContext,
    options: { excludeOauth2Pkce: boolean },
  ): Promise<
    Array<{
      connector: ConnectorRow;
      credentialId: string;
      identityVersion: number;
      tools: ToolRow[];
    }>
  > {
    if (!ctx || !ctx.userId || !UUID_REGEX.test(ctx.userId) || ctx.workspaceMode === 'legacy') {
      return [];
    }
    const normalizedUserId = ctx.userId.toLowerCase();
    const client = await this.pool.connect();
    let inTx = false;
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      inTx = true;

      const userRes = await client.query<{ status: string }>(
        `SELECT status FROM users WHERE id = $1`,
        [normalizedUserId],
      );
      if (userRes.rows[0]?.status !== 'active') {
        await client.query('COMMIT');
        inTx = false;
        return [];
      }

      const authFilter = options.excludeOauth2Pkce ? ` AND auth_type <> 'oauth2_pkce'` : '';
      let connectorsRes: pg.QueryResult<ConnectorRow>;
      if (ctx.workspaceMode === 'personal') {
        connectorsRes = await client.query<ConnectorRow>(
          `SELECT ${CONNECTOR_SELECT_COLS}
           FROM external_connectors
           WHERE owner_type = 'personal'
             AND owner_user_id = $1
             AND status = 'active'${authFilter}
           ORDER BY created_at ASC, id ASC`,
          [normalizedUserId],
        );
      } else if (ctx.workspaceMode === 'organization') {
        if (!ctx.workspaceId || !UUID_REGEX.test(ctx.workspaceId)) {
          await client.query('COMMIT');
          inTx = false;
          return [];
        }
        const normalizedWorkspaceId = ctx.workspaceId.toLowerCase();
        const memberRes = await client.query<{ status: string }>(
          `SELECT status
           FROM workspace_members
           WHERE workspace_id = $1 AND user_id = $2`,
          [normalizedWorkspaceId, normalizedUserId],
        );
        if (memberRes.rows[0]?.status !== 'active') {
          await client.query('COMMIT');
          inTx = false;
          return [];
        }
        connectorsRes = await client.query<ConnectorRow>(
          `SELECT ${CONNECTOR_SELECT_COLS}
           FROM external_connectors
           WHERE owner_type = 'organization'
             AND workspace_id = $1
             AND status = 'active'${authFilter}
           ORDER BY created_at ASC, id ASC`,
          [normalizedWorkspaceId],
        );
      } else {
        await client.query('COMMIT');
        inTx = false;
        return [];
      }

      const connectors = connectorsRes.rows;
      if (connectors.length === 0) {
        await client.query('COMMIT');
        inTx = false;
        return [];
      }

      const connectorIds = connectors.map((c) => c.id);
      const [credsRes, toolsRes] = await Promise.all([
        client.query<{
          id: string;
          connector_id: string;
          credential_kind: 'shared_secret' | 'member_grant';
          user_id: string | null;
          identity_version: number;
          bound_endpoint_origin: string;
          bound_auth_config_hash: string;
        }>(
          `SELECT id, connector_id, credential_kind, user_id, identity_version,
                  bound_endpoint_origin, bound_auth_config_hash
           FROM external_connector_credentials
           WHERE connector_id = ANY($1::uuid[])
             AND status = 'active'
             AND encrypted_secret IS NOT NULL
             AND (
               (credential_kind = 'shared_secret' AND user_id IS NULL)
               OR (credential_kind = 'member_grant' AND user_id = $2)
             )`,
          [connectorIds, normalizedUserId],
        ),
        client.query<ToolRow>(
          `SELECT *
           FROM external_connector_tools
           WHERE connector_id = ANY($1::uuid[])
             AND policy_status = 'enabled'
             AND discovery_status = 'present'
             AND approved_definition_hash IS NOT NULL
             AND approved_definition_hash = definition_hash
           ORDER BY full_tool_name ASC`,
          [connectorIds],
        ),
      ]);

      await client.query('COMMIT');
      inTx = false;

      const toolsByConnector = new Map<string, ToolRow[]>();
      for (const tool of toolsRes.rows) {
        let list = toolsByConnector.get(tool.connector_id);
        if (!list) {
          list = [];
          toolsByConnector.set(tool.connector_id, list);
        }
        list.push(tool);
      }

      const matched: Array<{
        connector: ConnectorRow;
        credentialId: string;
        identityVersion: number;
        tools: ToolRow[];
      }> = [];

      for (const conn of connectors) {
        let credentialId: string;
        let identityVersion: number;
        if (conn.auth_type === 'none') {
          credentialId = 'none';
          identityVersion = 0;
        } else {
          const expectedKind = conn.auth_ownership === 'per_member' ? 'member_grant' : 'shared_secret';
          const credMatch = credsRes.rows.find(
            (cred) =>
              cred.connector_id === conn.id &&
              cred.credential_kind === expectedKind &&
              (expectedKind === 'shared_secret'
                ? cred.user_id === null
                : cred.user_id === normalizedUserId) &&
              cred.bound_endpoint_origin === conn.endpoint_origin &&
              cred.bound_auth_config_hash === conn.auth_config_hash,
          );
          if (!credMatch) {
            continue;
          }
          credentialId = credMatch.id;
          identityVersion = credMatch.identity_version;
        }
        matched.push({
          connector: conn,
          credentialId,
          identityVersion,
          tools: toolsByConnector.get(conn.id) ?? [],
        });
      }

      return matched;
    } catch (err) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Resolves all active external connector bindings for the given runtime actor context
   * under REPEATABLE READ READ ONLY snapshot isolation.
   * Fail-closed on legacy mode, missing userId, or inactive/non-member org membership.
   * Never exposes secrets in bindings or metadata.
   */
  async forActor(ctx: PluginRuntimeContext): Promise<GenericConnectionBinding[]> {
    const matched = await this.readConsistentRuntimeSnapshot(ctx, { excludeOauth2Pkce: false });
    const bindings: GenericConnectionBinding[] = [];

    for (const { connector: conn, credentialId, identityVersion, tools } of matched) {
      const definitionHashes: Record<string, string> = {};
      for (const tool of tools) {
        definitionHashes[tool.full_tool_name] = tool.approved_definition_hash!;
      }

      const scopeHash = sha256Hex(
        canonicalJson({
          policyVersion: conn.policy_version,
          definitionHashes,
        }),
      );
      const credentialBinding: CredentialBinding = {
        connectorId: conn.id,
        credentialId,
        identityVersion,
        endpointOrigin: conn.endpoint_origin,
        authConfigHash: conn.auth_config_hash,
        authConfigVersion: conn.auth_config_version,
      };

      bindings.push({
        pluginId: 'external',
        bindingKey: `ext:${conn.id}`,
        connectorId: conn.id,
        credentialId,
        identityVersion,
        endpointOrigin: conn.endpoint_origin,
        authConfigHash: conn.auth_config_hash,
        scopeHash,
        policyVersion: conn.policy_version,
        definitionHashes,
        credentialBinding,
        metadata: {
          slug: conn.slug,
          displayName: conn.display_name,
          driverType: conn.driver_type,
          authType: conn.auth_type,
          authOwnership: conn.auth_ownership,
          endpointUrl: conn.endpoint_url ? redactUrlForLog(conn.endpoint_url) : null,
          baseUrl: conn.base_url ? redactUrlForLog(conn.base_url) : null,
          keywords: Array.isArray(conn.keywords) ? [...conn.keywords] : [],
        },
      });
    }

    return bindings;
  }

  /**
   * Internal-only host snapshot loader executing inside REPEATABLE READ READ ONLY.
   * Returns unredacted endpoint/base URLs alongside redacted URLs for ExternalConnectorHost.
   * Excludes `oauth2_pkce` connectors by default unless `options.includeOauth2Pkce === true`.
   */
  async loadRuntimeSnapshotForActor(
    ctx: PluginRuntimeContext,
    options?: { includeOauth2Pkce?: boolean },
  ): Promise<ExternalRuntimeConnectorSnapshot[]> {
    const matched = await this.readConsistentRuntimeSnapshot(ctx, {
      excludeOauth2Pkce: options?.includeOauth2Pkce !== true,
    });
    return matched.map(({ connector: conn, credentialId, identityVersion, tools }) => ({
      id: conn.id,
      ownerType: conn.owner_type,
      workspaceId: conn.workspace_id,
      ownerUserId: conn.owner_user_id,
      slug: conn.slug,
      displayName: conn.display_name,
      description: conn.description,
      driverType: conn.driver_type,
      status: 'active',
      endpointUrl: conn.endpoint_url,
      baseUrl: conn.base_url,
      redactedEndpointUrl: conn.endpoint_url ? redactUrlForLog(conn.endpoint_url) : null,
      redactedBaseUrl: conn.base_url ? redactUrlForLog(conn.base_url) : null,
      endpointOrigin: conn.endpoint_origin,
      authType: conn.auth_type,
      authOwnership: conn.auth_ownership,
      authConfig: conn.auth_config ?? {},
      authConfigHash: conn.auth_config_hash,
      authConfigVersion: conn.auth_config_version,
      keywords: Array.isArray(conn.keywords) ? [...conn.keywords] : [],
      policyVersion: conn.policy_version,
      credentialId,
      identityVersion,
      tools: tools.map((t) => ({
        id: t.id,
        connectorId: t.connector_id,
        toolKey: t.tool_key,
        fullToolName: t.full_tool_name,
        title: t.title,
        description: t.description,
        inputSchema: t.input_schema,
        outputSchema: t.output_schema,
        transportSpec: t.transport_spec,
        serverHints: t.server_hints ?? {},
        definitionHash: t.definition_hash,
        approvedDefinitionHash: t.approved_definition_hash!,
        sideEffect: t.side_effect,
        riskLevel: t.risk_level,
        allowPostRead: t.allow_post_read,
        paramAllowlists: t.param_allowlists ?? {},
      })),
    }));
  }

  async createConnector(
    actor: ConnectorActor,
    input: CreateConnectorInput,
  ): Promise<ExternalConnectorDto> {
    const preScope = await resolveScopedActor(this.pool, actor, 'crud');

    if (!VALID_DRIVER_TYPES.has(input.driverType)) {
      throw new ExternalConnectorRepoError(400, 'INVALID_DRIVER_TYPE', 'Invalid driverType.');
    }
    if (!VALID_AUTH_TYPES.has(input.authType)) {
      throw new ExternalConnectorRepoError(400, 'INVALID_AUTH_TYPE', 'Invalid authType.');
    }

    const slug = validateConnectorSlug(input.slug, input.reservedPluginIds);
    const displayName = validateDisplayName(input.displayName);
    const description = typeof input.description === 'string' ? input.description : '';
    const authOwnership: ConnectorAuthOwnership = input.authOwnership ?? 'shared';
    if (authOwnership !== 'shared' && authOwnership !== 'per_member') {
      throw new ExternalConnectorRepoError(400, 'INVALID_AUTH_OWNERSHIP', 'Invalid authOwnership.');
    }
    if (actor.workspaceMode === 'personal' && authOwnership !== 'shared') {
      throw new ExternalConnectorRepoError(
        400,
        'PERSONAL_PER_MEMBER_FORBIDDEN',
        'Personal connectors must use shared authOwnership.',
      );
    }

    const policy = input.addressPolicy ?? this.defaultAddressPolicy;
    const { endpointUrl, baseUrl, endpointOrigin } = validateAndNormalizeTargetUrls(
      input.driverType,
      input.endpointUrl,
      input.baseUrl,
      policy,
    );

    const authConfig = normalizeAuthConfigForWrite(input.authType, input.authConfig, policy);
    const authConfigHash = computeAuthConfigHash({
      authType: input.authType,
      authOwnership,
      endpointOrigin,
      authConfig,
    });
    const keywords = sanitizeKeywords(input.keywords);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const ownerType = preScope.ownerScope.ownerType;
      const workspaceId = preScope.ownerScope.workspaceId;
      const ownerUserId = preScope.ownerScope.ownerUserId;

      const ownerScopeKey =
        ownerType === 'personal' ? `personal:${ownerUserId}` : `organization:${workspaceId}`;
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('ext_conn_quota:' || $1))`,
        [ownerScopeKey],
      );

      const { verifiedActor } = await resolveScopedActor(client, actor, 'crud', {
        lockMembership: true,
      });

      assertConnectorPermission(
        verifiedActor,
        { ownerType, workspaceId, ownerUserId, authOwnership },
        'crud',
      );

      const countRes =
        ownerType === 'personal'
          ? await client.query<{ cnt: number }>(
              `SELECT count(*)::int AS cnt FROM external_connectors
               WHERE owner_type = 'personal' AND owner_user_id = $1`,
              [ownerUserId],
            )
          : await client.query<{ cnt: number }>(
              `SELECT count(*)::int AS cnt FROM external_connectors
               WHERE owner_type = 'organization' AND workspace_id = $1`,
              [workspaceId],
            );

      const limit = ownerType === 'personal' ? MAX_PERSONAL_CONNECTORS : MAX_ORG_CONNECTORS;
      if ((countRes.rows[0]?.cnt ?? 0) >= limit) {
        throw new ExternalConnectorRepoError(
          409,
          'CONNECTOR_QUOTA_EXCEEDED',
          `Maximum ${limit} external connectors allowed for this ${ownerType} workspace.`,
        );
      }

      let createdRow: ConnectorRow;
      try {
        const ins = await client.query<ConnectorRow>(
          `INSERT INTO external_connectors (
             owner_type, workspace_id, owner_user_id, slug, display_name, description,
             driver_type, status, endpoint_url, base_url, endpoint_origin,
             auth_type, auth_ownership, auth_config, auth_config_hash, auth_config_version,
             keywords, spec_sha256, raw_spec_json, policy_version, created_by
           )
           VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, 'active', $8, $9, $10,
             $11, $12, $13::jsonb, $14, 1,
             $15::text[], $16, $17::jsonb, 1, $18
           )
           RETURNING ${CONNECTOR_SELECT_COLS}`,
          [
            ownerType,
            workspaceId,
            ownerUserId,
            slug,
            displayName,
            description,
            input.driverType,
            endpointUrl,
            baseUrl,
            endpointOrigin,
            input.authType,
            authOwnership,
            JSON.stringify(authConfig),
            authConfigHash,
            keywords,
            input.specSha256 ?? null,
            input.rawSpecJson ? JSON.stringify(input.rawSpecJson) : null,
            verifiedActor.userId,
          ],
        );
        createdRow = ins.rows[0]!;
      } catch (err: any) {
        if (err?.code === '23505') {
          throw new ExternalConnectorRepoError(
            409,
            'DUPLICATE_CONNECTOR_SLUG',
            `Connector slug '${slug}' already exists in this workspace.`,
          );
        }
        throw err;
      }

      await client.query(
        `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
         VALUES ($1, $2, 'created', $3::jsonb)`,
        [
          createdRow.id,
          verifiedActor.userId,
          JSON.stringify(
            buildConnectorAuditDetails(createdRow, {
              driverType: input.driverType,
              endpointOrigin,
              authType: input.authType,
              authOwnership,
            }),
          ),
        ],
      );

      await client.query('COMMIT');
      return toConnectorDto(createdRow);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async updateConnectorConfig(
    actor: ConnectorActor,
    connectorId: string,
    patch: UpdateConnectorConfigPatch,
  ): Promise<ExternalConnectorDto> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }
    const preScope = await resolveScopedActor(this.pool, actor, 'crud');
    if (patch.authConfig !== undefined) {
      sanitizeAuthConfig(patch.authConfig);
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const existing = await queryScopedConnector(client, connectorId, preScope.ownerScope, true);
      const { verifiedActor } = await resolveScopedActor(client, actor, 'crud', {
        lockMembership: true,
      });
      if (!existing) {
        throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }

      assertConnectorPermission(verifiedActor, rowToOwnership(existing), 'crud');

      const policy = patch.addressPolicy ?? this.defaultAddressPolicy;
      let nextEndpointUrl = existing.endpoint_url;
      let nextBaseUrl = existing.base_url;
      let nextEndpointOrigin = existing.endpoint_origin;

      if (patch.endpointUrl !== undefined || patch.baseUrl !== undefined) {
        const urls = validateAndNormalizeTargetUrls(
          existing.driver_type,
          patch.endpointUrl,
          patch.baseUrl,
          policy,
        );
        nextEndpointUrl = urls.endpointUrl;
        nextBaseUrl = urls.baseUrl;
        nextEndpointOrigin = urls.endpointOrigin;
      }

      const nextAuthType = patch.authType ?? existing.auth_type;
      if (!VALID_AUTH_TYPES.has(nextAuthType)) {
        throw new ExternalConnectorRepoError(400, 'INVALID_AUTH_TYPE', 'Invalid authType.');
      }

      const nextAuthOwnership = patch.authOwnership ?? existing.auth_ownership;
      if (nextAuthOwnership !== 'shared' && nextAuthOwnership !== 'per_member') {
        throw new ExternalConnectorRepoError(400, 'INVALID_AUTH_OWNERSHIP', 'Invalid authOwnership.');
      }
      if (existing.owner_type === 'personal' && nextAuthOwnership !== 'shared') {
        throw new ExternalConnectorRepoError(
          400,
          'PERSONAL_PER_MEMBER_FORBIDDEN',
          'Personal connectors must use shared authOwnership.',
        );
      }

      const nextAuthConfig =
        nextAuthType === 'oauth2_pkce' &&
        (patch.authConfig !== undefined || existing.auth_type !== 'oauth2_pkce')
          ? normalizeAuthConfigForWrite(
              nextAuthType,
              patch.authConfig !== undefined ? patch.authConfig : (existing.auth_config ?? {}),
              policy,
            )
          : patch.authConfig !== undefined
            ? sanitizeAuthConfig(patch.authConfig)
            : (existing.auth_config ?? {});
      const nextAuthConfigHash = computeAuthConfigHash({
        authType: nextAuthType,
        authOwnership: nextAuthOwnership,
        endpointOrigin: nextEndpointOrigin,
        authConfig: nextAuthConfig,
      });

      const endpointChanged =
        nextEndpointUrl !== existing.endpoint_url || nextBaseUrl !== existing.base_url;
      const authChanged =
        nextAuthType !== existing.auth_type ||
        nextAuthOwnership !== existing.auth_ownership ||
        nextAuthConfigHash !== existing.auth_config_hash;
      const configChanged = endpointChanged || authChanged;
      const scopesOnlyOAuthChange =
        !endpointChanged &&
        existing.auth_type === 'oauth2_pkce' &&
        nextAuthType === 'oauth2_pkce' &&
        nextAuthOwnership === existing.auth_ownership &&
        authChanged &&
        isScopesOnlyOAuthChange(existing.auth_config ?? {}, nextAuthConfig);

      const nextDisplayName =
        patch.displayName !== undefined
          ? validateDisplayName(patch.displayName)
          : existing.display_name;
      const nextDescription =
        patch.description !== undefined ? patch.description : existing.description;
      const nextStatus = patch.status ?? existing.status;
      if (!VALID_STATUSES.has(nextStatus)) {
        throw new ExternalConnectorRepoError(400, 'INVALID_STATUS', 'Invalid connector status.');
      }
      const nextKeywords =
        patch.keywords !== undefined ? sanitizeKeywords(patch.keywords) : existing.keywords;
      const nextSpecSha256 =
        patch.specSha256 !== undefined ? patch.specSha256 : existing.spec_sha256;
      const nextRawSpecJson =
        patch.rawSpecJson !== undefined ? patch.rawSpecJson : existing.raw_spec_json;
      const nextLastError =
        patch.lastError !== undefined ? patch.lastError : existing.last_error;

      const nextAuthConfigVersion = configChanged
        ? existing.auth_config_version + 1
        : existing.auth_config_version;
      const nextPolicyVersion = configChanged
        ? existing.policy_version + 1
        : existing.policy_version;

      const updRes = await client.query<ConnectorRow>(
        `UPDATE external_connectors
         SET display_name = $2,
             description = $3,
             status = $4,
             endpoint_url = $5,
             base_url = $6,
             endpoint_origin = $7,
             auth_type = $8,
             auth_ownership = $9,
             auth_config = $10::jsonb,
             auth_config_hash = $11,
             auth_config_version = $12,
             keywords = $13::text[],
             spec_sha256 = $14,
             raw_spec_json = $15::jsonb,
             policy_version = $16,
             last_error = $17,
             updated_at = now()
         WHERE id = $1
         RETURNING ${CONNECTOR_SELECT_COLS}`,
        [
          connectorId,
          nextDisplayName,
          nextDescription,
          nextStatus,
          nextEndpointUrl,
          nextBaseUrl,
          nextEndpointOrigin,
          nextAuthType,
          nextAuthOwnership,
          JSON.stringify(nextAuthConfig),
          nextAuthConfigHash,
          nextAuthConfigVersion,
          nextKeywords,
          nextSpecSha256,
          nextRawSpecJson ? JSON.stringify(nextRawSpecJson) : null,
          nextPolicyVersion,
          nextLastError,
        ],
      );
      const updated = updRes.rows[0]!;

      if (configChanged) {
        // Maintain canonical lock order: connectors -> workspace_members -> users -> tools -> credentials
        let reapprovalToolCount = 0;
        if (endpointChanged) {
          await client.query(
            `SELECT id FROM external_connector_tools
             WHERE connector_id = $1
             ORDER BY tool_key ASC
             FOR UPDATE`,
            [connectorId],
          );
          const toolUpd = await client.query<{ id: string }>(
            `UPDATE external_connector_tools
             SET policy_status = 'needs_reapproval',
                 updated_at = now()
             WHERE connector_id = $1 AND policy_status = 'enabled'
             RETURNING id`,
            [connectorId],
          );
          reapprovalToolCount = toolUpd.rowCount ?? 0;
          if (reapprovalToolCount > 0) {
            const bumped = await client.query<{ policy_version: number }>(
              `UPDATE external_connectors
               SET policy_version = policy_version + 1,
                   updated_at = now()
               WHERE id = $1
               RETURNING policy_version`,
              [connectorId],
            );
            updated.policy_version = bumped.rows[0]!.policy_version;
          }
        }

        let invalidatedCount = 0;
        let preservedClientSecret = false;
        if (scopesOnlyOAuthChange) {
          // Lock ALL credentials for this connector in canonical order before selective invalidation + client_secret hash rebind.
          await client.query(
            `SELECT id FROM external_connector_credentials
             WHERE connector_id = $1
             ORDER BY id
             FOR UPDATE`,
            [connectorId],
          );
          invalidatedCount = await invalidateGrants(client, connectorId, undefined, {
            nextStatus: 'reconnect_required',
            actorUserId: verifiedActor.userId,
            reason: 'oauth_scopes_changed',
            credentialKinds: ['shared_secret', 'member_grant'],
            skipAudit: true,
          });
          const rebindRes = await client.query(
            `UPDATE external_connector_credentials
             SET bound_auth_config_hash = $2,
                 updated_at = now()
             WHERE connector_id = $1
               AND credential_kind = 'client_secret'
               AND user_id IS NULL
               AND status = 'active'
               AND encrypted_secret IS NOT NULL`,
            [connectorId, nextAuthConfigHash],
          );
          preservedClientSecret = (rebindRes.rowCount ?? 0) > 0;
        } else {
          invalidatedCount = await invalidateGrants(client, connectorId, undefined, {
            nextStatus: 'reconnect_required',
            actorUserId: verifiedActor.userId,
            reason: endpointChanged ? 'endpoint_changed' : 'auth_config_changed',
            skipAudit: true,
          });
        }

        const prevUrl = existing.endpoint_url ?? existing.base_url;
        const nextUrl = nextEndpointUrl ?? nextBaseUrl;
        await client.query(
          `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
           VALUES ($1, $2, 'credentials_invalidated_on_config_change', $3::jsonb)`,
          [
            connectorId,
            verifiedActor.userId,
            JSON.stringify(
              buildConnectorAuditDetails(updated, {
                endpointChanged,
                authChanged,
                scopesOnlyOAuthChange,
                preservedClientSecret,
                previousEndpoint: prevUrl ? redactUrlForLog(prevUrl) : null,
                nextEndpoint: nextUrl ? redactUrlForLog(nextUrl) : null,
                invalidatedCredentials: invalidatedCount,
                reapprovalToolCount,
                authConfigVersion: updated.auth_config_version,
                policyVersion: updated.policy_version,
              }),
            ),
          ],
        );
      } else {
        await client.query(
          `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
           VALUES ($1, $2, 'updated', $3::jsonb)`,
          [
            connectorId,
            verifiedActor.userId,
            JSON.stringify(
              buildConnectorAuditDetails(updated, {
                status: updated.status,
                displayName: updated.display_name,
              }),
            ),
          ],
        );
      }

      await client.query('COMMIT');
      return toConnectorDto(updated);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteConnector(actor: ConnectorActor, connectorId: string): Promise<void> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }
    const preScope = await resolveScopedActor(this.pool, actor, 'crud');

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const existing = await queryScopedConnector(client, connectorId, preScope.ownerScope, true);
      const { verifiedActor } = await resolveScopedActor(client, actor, 'crud', {
        lockMembership: true,
      });
      if (!existing) {
        throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }

      assertConnectorPermission(verifiedActor, rowToOwnership(existing), 'crud');

      // Maintain connector -> credential lock order before CASCADE deletion.
      await client.query(
        `SELECT id FROM external_connector_credentials
         WHERE connector_id = $1
         ORDER BY id
         FOR UPDATE`,
        [connectorId],
      );

      // Write audit row BEFORE deleting connector so ON DELETE SET NULL preserves it with connector_id = NULL.
      await client.query(
        `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
         VALUES ($1, $2, 'deleted', $3::jsonb)`,
        [
          existing.id,
          verifiedActor.userId,
          JSON.stringify(
            buildConnectorAuditDetails(existing, {
              deletedConnectorId: existing.id,
            }),
          ),
        ],
      );

      await client.query(`DELETE FROM external_connectors WHERE id = $1`, [connectorId]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async syncDiscoveredTools(
    actor: ConnectorActor,
    connectorId: string,
    discoveredTools: readonly DiscoveredConnectorToolInput[],
    options?: SyncDiscoveredToolsOptions,
  ): Promise<{
    policyVersion: number;
    tools: ExternalConnectorToolDto[];
    rugPulledTools: string[];
    disappearedTools: string[];
    syncEpoch: string;
  }> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }
    const preScope = await resolveScopedActor(this.pool, actor, 'sync');

    if (!Array.isArray(discoveredTools)) {
      throw new ExternalConnectorRepoError(
        400,
        'INVALID_DISCOVERED_TOOLS',
        'discoveredTools must be an array.',
      );
    }
    if (discoveredTools.length > MAX_DISCOVERED_TOOLS_PER_CONNECTOR) {
      throw new ExternalConnectorRepoError(
        400,
        'TOOL_DISCOVERY_LIMIT_EXCEEDED',
        `At most ${MAX_DISCOVERED_TOOLS_PER_CONNECTOR} discovered tools are allowed per connector.`,
      );
    }

    if (options?.specUpdate) {
      if (
        typeof options.specUpdate.specSha256 !== 'string' ||
        options.specUpdate.specSha256.trim().length === 0
      ) {
        throw new ExternalConnectorRepoError(
          400,
          'INVALID_OPENAPI_SPEC',
          'specUpdate.specSha256 must be a non-empty string.',
        );
      }
      validateSafeToolObject(options.specUpdate.rawSpecJson, 'specUpdate.rawSpecJson');
    }

    const seenKeys = new Set<string>();
    for (const tool of discoveredTools) {
      const key = validateToolKey(tool.toolKey);
      if (seenKeys.has(key)) {
        throw new ExternalConnectorRepoError(
          400,
          'DUPLICATE_TOOL_KEY',
          `Duplicate toolKey '${key}' in discoveredTools.`,
        );
      }
      validateSafeToolObject(tool.inputSchema, `tool '${key}' inputSchema`);
      validateSafeToolObject(tool.outputSchema, `tool '${key}' outputSchema`);
      validateSafeToolObject(tool.transportSpec, `tool '${key}' transportSpec`);
      if (tool.serverHints !== undefined) {
        validateSafeToolObject(tool.serverHints, `tool '${key}' serverHints`);
      }
      seenKeys.add(key);
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const connector = await queryScopedConnector(client, connectorId, preScope.ownerScope, true);
      const { verifiedActor } = await resolveScopedActor(client, actor, 'sync', {
        lockMembership: true,
      });
      if (!connector) {
        throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }

      assertConnectorPermission(verifiedActor, rowToOwnership(connector), 'sync');

      if (options?.requireActiveConnector === true && connector.status !== 'active') {
        throw new ExternalConnectorRepoError(
          409,
          'CONNECTOR_SYNC_STALE',
          'Connector is no longer active.',
        );
      }

      if (
        (options?.expectedSyncEpoch !== undefined &&
          (connector.sync_epoch ?? null) !== options.expectedSyncEpoch) ||
        (options?.expectedAuthConfigVersion !== undefined &&
          connector.auth_config_version !== options.expectedAuthConfigVersion) ||
        (options?.expectedEndpointOrigin !== undefined &&
          connector.endpoint_origin !== options.expectedEndpointOrigin) ||
        (options?.expectedEndpointUrl !== undefined &&
          (connector.endpoint_url ?? null) !== options.expectedEndpointUrl) ||
        (options?.expectedBaseUrl !== undefined &&
          (connector.base_url ?? null) !== options.expectedBaseUrl) ||
        (options?.expectedPolicyVersion !== undefined &&
          connector.policy_version !== options.expectedPolicyVersion)
      ) {
        throw new ExternalConnectorRepoError(
          409,
          'CONNECTOR_SYNC_STALE',
          'Connector configuration or sync state changed while discovery was running.',
        );
      }

      if (options?.expectedCredential) {
        const expected = options.expectedCredential;
        if (
          !UUID_REGEX.test(expected.credentialId) ||
          (expected.userId !== null && !UUID_REGEX.test(expected.userId))
        ) {
          throw new ExternalConnectorRepoError(
            401,
            'CREDENTIAL_BINDING_MISMATCH',
            'External credential binding check failed during discovery sync.',
          );
        }
        const expectedUserId = expected.userId ? expected.userId.toLowerCase() : null;
        const expectedConnKind =
          connector.auth_ownership === 'per_member' ? 'member_grant' : 'shared_secret';
        const credRes = await client.query<{
          id: string;
          credential_kind: string;
          user_id: string | null;
          status: string;
          identity_version: number;
          bound_endpoint_origin: string;
          bound_auth_config_hash: string;
          has_secret: boolean;
        }>(
          `SELECT id, credential_kind, user_id, status, identity_version,
                  bound_endpoint_origin, bound_auth_config_hash,
                  (encrypted_secret IS NOT NULL) AS has_secret
           FROM external_connector_credentials
           WHERE id = $1 AND connector_id = $2
           FOR SHARE`,
          [expected.credentialId.toLowerCase(), connectorId],
        );
        const cred = credRes.rows[0];
        if (
          !cred ||
          cred.status !== 'active' ||
          !cred.has_secret ||
          cred.credential_kind !== expected.credentialKind ||
          cred.credential_kind !== expectedConnKind ||
          (cred.user_id ? cred.user_id.toLowerCase() : null) !== expectedUserId ||
          (expectedConnKind === 'member_grant' && expectedUserId !== verifiedActor.userId) ||
          (expectedConnKind === 'shared_secret' && expectedUserId !== null) ||
          cred.identity_version !== expected.identityVersion ||
          cred.bound_endpoint_origin !== connector.endpoint_origin ||
          cred.bound_auth_config_hash !== connector.auth_config_hash
        ) {
          throw new ExternalConnectorRepoError(
            401,
            'CREDENTIAL_BINDING_MISMATCH',
            'External credential changed or was revoked while discovery sync was running.',
          );
        }
      }

      const existingRes = await client.query<ToolRow>(
        `SELECT * FROM external_connector_tools
         WHERE connector_id = $1
         ORDER BY tool_key ASC
         FOR UPDATE`,
        [connectorId],
      );
      const existingByKey = new Map(existingRes.rows.map((r) => [r.tool_key, r]));

      const rugPulledTools: string[] = [];
      const disappearedTools: string[] = [];
      let bumpPolicyVersion = false;
      let addedCount = 0;
      let updatedCount = 0;

      for (const incoming of discoveredTools) {
        const fullToolName = `ext.${connector.slug}.${incoming.toolKey}`;
        const title =
          typeof incoming.title === 'string' && incoming.title.trim().length > 0
            ? incoming.title.trim()
            : incoming.toolKey;
        const description = typeof incoming.description === 'string' ? incoming.description : '';
        const definitionHash = computeDefinitionHash({
          fullToolName,
          description,
          inputSchema: incoming.inputSchema,
          outputSchema: incoming.outputSchema,
          transportSpec: incoming.transportSpec,
        });

        const existing = existingByKey.get(incoming.toolKey);
        if (existing) {
          const hashChanged = existing.definition_hash !== definitionHash;
          const rediscovered = existing.discovery_status === 'disappeared';
          let nextStatus = existing.policy_status;
          if (rediscovered) {
            nextStatus = existing.approved_definition_hash ? 'needs_reapproval' : 'pending_review';
            bumpPolicyVersion = true;
          } else if (hashChanged && existing.policy_status === 'enabled') {
            nextStatus = 'needs_reapproval';
            rugPulledTools.push(incoming.toolKey);
            bumpPolicyVersion = true;
          }

          await client.query(
            `UPDATE external_connector_tools
             SET full_tool_name = $2,
                 title = $3,
                 description = $4,
                 input_schema = $5::jsonb,
                 output_schema = $6::jsonb,
                 transport_spec = $7::jsonb,
                 server_hints = $8::jsonb,
                 definition_hash = $9,
                 policy_status = $10,
                 discovery_status = 'present',
                 updated_at = now()
             WHERE id = $1`,
            [
              existing.id,
              fullToolName,
              title,
              description,
              JSON.stringify(incoming.inputSchema),
              JSON.stringify(incoming.outputSchema),
              JSON.stringify(incoming.transportSpec),
              JSON.stringify(incoming.serverHints ?? {}),
              definitionHash,
              nextStatus,
            ],
          );
          if (hashChanged) updatedCount++;
        } else {
          const rawMethod =
            incoming.httpMethod ??
            (typeof incoming.transportSpec?.method === 'string'
              ? incoming.transportSpec.method
              : typeof incoming.transportSpec?.httpMethod === 'string'
                ? incoming.transportSpec.httpMethod
                : undefined);
          const initial = classifyInitialToolPolicy(connector.driver_type, rawMethod);

          await client.query(
            `INSERT INTO external_connector_tools (
               connector_id, tool_key, full_tool_name, title, description,
               input_schema, output_schema, transport_spec, server_hints,
               definition_hash, policy_status, discovery_status, side_effect, risk_level,
               allow_post_read, param_allowlists
             )
             VALUES (
               $1, $2, $3, $4, $5,
               $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb,
               $10, $11, 'present', $12, $13,
               false, '{}'::jsonb
             )`,
            [
              connectorId,
              incoming.toolKey,
              fullToolName,
              title,
              description,
              JSON.stringify(incoming.inputSchema),
              JSON.stringify(incoming.outputSchema),
              JSON.stringify(incoming.transportSpec),
              JSON.stringify(incoming.serverHints ?? {}),
              definitionHash,
              initial.policyStatus,
              initial.sideEffect,
              initial.riskLevel,
            ],
          );
          addedCount++;
        }
      }

      if (options?.truncated !== true) {
        for (const existing of existingRes.rows) {
          if (!seenKeys.has(existing.tool_key) && existing.discovery_status !== 'disappeared') {
            await client.query(
              `UPDATE external_connector_tools
               SET discovery_status = 'disappeared',
                   policy_status = 'disabled',
                   updated_at = now()
               WHERE id = $1`,
              [existing.id],
            );
            disappearedTools.push(existing.tool_key);
            bumpPolicyVersion = true;
          }
        }
      }

      const nextPolicyVersion = bumpPolicyVersion
        ? connector.policy_version + 1
        : connector.policy_version;
      const hasSpecUpdate = options?.specUpdate !== undefined;
      const updConnRes = await client.query<{ sync_epoch: string }>(
        `UPDATE external_connectors
         SET last_synced_at = date_trunc(
               'milliseconds',
               GREATEST(
                 clock_timestamp(),
                 COALESCE(last_synced_at, '-infinity'::timestamptz) + interval '1 millisecond'
               )
             ),
             policy_version = $2,
             spec_sha256 = CASE WHEN $3::boolean THEN $4 ELSE spec_sha256 END,
             raw_spec_json = CASE WHEN $3::boolean THEN $5::jsonb ELSE raw_spec_json END,
             updated_at = now()
         WHERE id = $1
         RETURNING to_char(last_synced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS sync_epoch`,
        [
          connectorId,
          nextPolicyVersion,
          hasSpecUpdate,
          hasSpecUpdate ? options!.specUpdate!.specSha256 : null,
          hasSpecUpdate ? JSON.stringify(options!.specUpdate!.rawSpecJson) : null,
        ],
      );
      const syncEpoch = updConnRes.rows[0]!.sync_epoch;

      if (rugPulledTools.length > 0) {
        await client.query(
          `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
           VALUES ($1, $2, 'rug_pull_detected', $3::jsonb)`,
          [
            connectorId,
            verifiedActor.userId,
            JSON.stringify(
              buildConnectorAuditDetails(connector, {
                tools: rugPulledTools,
                policyVersion: nextPolicyVersion,
              }),
            ),
          ],
        );
      }

      await client.query(
        `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
         VALUES ($1, $2, 'synced', $3::jsonb)`,
        [
          connectorId,
          verifiedActor.userId,
          JSON.stringify(
            buildConnectorAuditDetails(connector, {
              discoveredCount: discoveredTools.length,
              addedCount,
              updatedCount,
              disappearedTools,
              rugPulledTools,
              truncated: options?.truncated === true,
              syncEpoch,
              policyVersion: nextPolicyVersion,
            }),
          ),
        ],
      );

      const finalToolsRes = await client.query<ToolRow>(
        `SELECT * FROM external_connector_tools
         WHERE connector_id = $1
         ORDER BY tool_key ASC`,
        [connectorId],
      );

      await client.query('COMMIT');
      return {
        policyVersion: nextPolicyVersion,
        tools: finalToolsRes.rows.map(toToolDto),
        rugPulledTools,
        disappearedTools,
        syncEpoch,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async approveToolPolicy(
    actor: ConnectorActor,
    connectorId: string,
    toolKey: string,
    approval: ApproveToolPolicyInput,
  ): Promise<{ policyVersion: number; tool: ExternalConnectorToolDto }> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }
    validateToolKey(toolKey);
    const preScope = await resolveScopedActor(this.pool, actor, 'approve_policy');

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const connector = await queryScopedConnector(client, connectorId, preScope.ownerScope, true);
      const { verifiedActor } = await resolveScopedActor(client, actor, 'approve_policy', {
        lockMembership: true,
      });
      if (!connector) {
        throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }

      assertConnectorPermission(verifiedActor, rowToOwnership(connector), 'approve_policy');

      const toolRes = await client.query<ToolRow>(
        `SELECT * FROM external_connector_tools
         WHERE connector_id = $1 AND tool_key = $2
         FOR UPDATE`,
        [connectorId, toolKey],
      );
      const tool = toolRes.rows[0];
      if (!tool) {
        throw new ExternalConnectorRepoError(404, 'TOOL_NOT_FOUND', `Tool '${toolKey}' not found.`);
      }

      if (connector.policy_version !== approval.expectedPolicyVersion) {
        throw new ExternalConnectorRepoError(
          409,
          'POLICY_VERSION_CONFLICT',
          `Connector policy_version conflict: expected ${approval.expectedPolicyVersion}, current ${connector.policy_version}.`,
        );
      }

      if (tool.discovery_status !== 'present') {
        throw new ExternalConnectorRepoError(
          409,
          'TOOL_NOT_DISCOVERED',
          `Tool '${toolKey}' is no longer present in the latest discovery sync and cannot be approved until re-discovered.`,
        );
      }

      if (tool.definition_hash !== approval.expectedDefinitionHash) {
        throw new ExternalConnectorRepoError(
          409,
          'POLICY_VERSION_CONFLICT',
          `Tool '${toolKey}' definition_hash changed since review.`,
        );
      }

      const validated = validatePolicyApprovalTransition({
        driverType: connector.driver_type,
        transportSpec: tool.transport_spec,
        requestedSideEffect: approval.sideEffect,
        requestedRiskLevel: approval.riskLevel,
        allowPostRead: approval.allowPostRead,
        paramAllowlists: approval.paramAllowlists,
      });

      if (tool.policy_status !== 'enabled') {
        const enabledCountRes = await client.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt
           FROM external_connector_tools
           WHERE connector_id = $1 AND policy_status = 'enabled'`,
          [connectorId],
        );
        if ((enabledCountRes.rows[0]?.cnt ?? 0) >= MAX_ENABLED_TOOLS_PER_CONNECTOR) {
          throw new ExternalConnectorRepoError(
            409,
            'ENABLED_TOOL_QUOTA_EXCEEDED',
            `At most ${MAX_ENABLED_TOOLS_PER_CONNECTOR} enabled tools are allowed per connector.`,
          );
        }
      }

      const updToolRes = await client.query<ToolRow>(
        `UPDATE external_connector_tools
         SET policy_status = 'enabled',
             side_effect = $3,
             risk_level = $4,
             allow_post_read = $5,
             param_allowlists = $6::jsonb,
             approved_definition_hash = definition_hash,
             approved_by = $7,
             approved_at = now(),
             updated_at = now()
         WHERE id = $1 AND connector_id = $2
         RETURNING *`,
        [
          tool.id,
          connectorId,
          validated.sideEffect,
          validated.riskLevel,
          validated.allowPostRead,
          JSON.stringify(validated.paramAllowlists),
          verifiedActor.userId,
        ],
      );
      const updatedTool = updToolRes.rows[0]!;

      const nextPolicyRes = await client.query<{ policy_version: number }>(
        `UPDATE external_connectors
         SET policy_version = policy_version + 1,
             updated_at = now()
         WHERE id = $1
         RETURNING policy_version`,
        [connectorId],
      );
      const nextPolicyVersion = nextPolicyRes.rows[0]!.policy_version;

      await client.query(
        `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
         VALUES ($1, $2, 'tool_approved', $3::jsonb)`,
        [
          connectorId,
          verifiedActor.userId,
          JSON.stringify(
            buildConnectorAuditDetails(connector, {
              toolKey,
              fullToolName: updatedTool.full_tool_name,
              sideEffect: validated.sideEffect,
              riskLevel: validated.riskLevel,
              allowPostRead: validated.allowPostRead,
              paramAllowlists: validated.paramAllowlists,
              definitionHash: updatedTool.definition_hash,
              policyVersion: nextPolicyVersion,
            }),
          ),
        ],
      );

      await client.query('COMMIT');
      return {
        policyVersion: nextPolicyVersion,
        tool: toToolDto(updatedTool),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async setToolStatus(
    actor: ConnectorActor,
    connectorId: string,
    toolKey: string,
    status: 'disabled' | 'needs_reapproval',
    expectedPolicyVersion?: number,
  ): Promise<{ policyVersion: number; tool: ExternalConnectorToolDto }> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }
    validateToolKey(toolKey);
    if (status !== 'disabled' && status !== 'needs_reapproval') {
      throw new ExternalConnectorRepoError(
        400,
        'INVALID_POLICY_STATUS',
        `setToolStatus only accepts 'disabled' or 'needs_reapproval'.`,
      );
    }
    const preScope = await resolveScopedActor(this.pool, actor, 'approve_policy');

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const connector = await queryScopedConnector(client, connectorId, preScope.ownerScope, true);
      const { verifiedActor } = await resolveScopedActor(client, actor, 'approve_policy', {
        lockMembership: true,
      });
      if (!connector) {
        throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }

      assertConnectorPermission(verifiedActor, rowToOwnership(connector), 'approve_policy');

      if (
        expectedPolicyVersion !== undefined &&
        connector.policy_version !== expectedPolicyVersion
      ) {
        throw new ExternalConnectorRepoError(
          409,
          'POLICY_VERSION_CONFLICT',
          `Connector policy_version conflict: expected ${expectedPolicyVersion}, current ${connector.policy_version}.`,
        );
      }

      const toolRes = await client.query<ToolRow>(
        `SELECT * FROM external_connector_tools
         WHERE connector_id = $1 AND tool_key = $2
         FOR UPDATE`,
        [connectorId, toolKey],
      );
      const tool = toolRes.rows[0];
      if (!tool) {
        throw new ExternalConnectorRepoError(404, 'TOOL_NOT_FOUND', `Tool '${toolKey}' not found.`);
      }
      if (tool.discovery_status !== 'present') {
        throw new ExternalConnectorRepoError(
          409,
          'TOOL_NOT_DISCOVERED',
          `Tool '${toolKey}' is no longer present in the latest discovery sync.`,
        );
      }

      const updTool = await client.query<ToolRow>(
        `UPDATE external_connector_tools
         SET policy_status = $3,
             updated_at = now()
         WHERE id = $1 AND connector_id = $2
         RETURNING *`,
        [tool.id, connectorId, status],
      );

      const nextPolicyRes = await client.query<{ policy_version: number }>(
        `UPDATE external_connectors
         SET policy_version = policy_version + 1,
             updated_at = now()
         WHERE id = $1
         RETURNING policy_version`,
        [connectorId],
      );
      const nextPolicyVersion = nextPolicyRes.rows[0]!.policy_version;

      await client.query(
        `INSERT INTO external_connector_audit_log (connector_id, actor_user_id, action, details)
         VALUES ($1, $2, 'tool_disabled', $3::jsonb)`,
        [
          connectorId,
          verifiedActor.userId,
          JSON.stringify(
            buildConnectorAuditDetails(connector, {
              toolKey,
              newStatus: status,
              policyVersion: nextPolicyVersion,
            }),
          ),
        ],
      );

      await client.query('COMMIT');
      return {
        policyVersion: nextPolicyVersion,
        tool: toToolDto(updTool.rows[0]!),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async invalidateGrants(
    client: PoolClient,
    connectorId: string,
    userId?: string,
    options?: InvalidateGrantsOptions,
  ): Promise<number> {
    return invalidateGrants(client, connectorId, userId, options);
  }

  async commitConditionalRefresh(
    snapshot: RefreshLeaseSnapshot,
    newSecretOrEncrypted: Record<string, unknown> | string,
    newTokenExpiresAt?: Date | null,
  ): Promise<{ committed: boolean }> {
    const tokenExpiresAt = validateOptionalDate(newTokenExpiresAt, 'newTokenExpiresAt');
    let encryptedSecret: string;
    if (typeof newSecretOrEncrypted === 'string') {
      encryptedSecret = assertEncryptedCredentialsFormat(newSecretOrEncrypted);
    } else {
      if (!this.encryptionKey) {
        throw new ExternalConnectorRepoError(
          500,
          'ENCRYPTION_KEY_MISSING',
          'ExternalConnectorRepo encryptionKey is required to encrypt refresh payload.',
        );
      }
      encryptedSecret = encryptCredentials(newSecretOrEncrypted, this.encryptionKey);
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await executeConditionalRefreshUpdate(client, {
        connectorId: snapshot.connectorId,
        credentialId: snapshot.credentialId,
        refreshAttemptId: snapshot.refreshAttemptId,
        identityVersion: snapshot.identityVersion,
        boundAuthConfigHash: snapshot.boundAuthConfigHash,
        authConfigVersion: snapshot.authConfigVersion,
        encryptedSecret,
        tokenExpiresAt,
        actorUserId: snapshot.actorUserId,
        refreshIntent: snapshot.refreshIntent,
      });
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async listConnectorsForActor(actor: ConnectorActor): Promise<ExternalConnectorDto[]> {
    const { verifiedActor, ownerScope } = await resolveScopedActor(this.pool, actor, 'use_in_chat');
    if (ownerScope.ownerType === 'personal') {
      const res = await this.pool.query<ConnectorRow>(
        `SELECT ${CONNECTOR_SELECT_COLS} FROM external_connectors
         WHERE owner_type = 'personal' AND owner_user_id = $1
         ORDER BY created_at ASC, id ASC`,
        [verifiedActor.userId],
      );
      return res.rows.map(toConnectorDto);
    }

    const res = await this.pool.query<ConnectorRow>(
      `SELECT ${CONNECTOR_SELECT_COLS} FROM external_connectors
       WHERE owner_type = 'organization' AND workspace_id = $1
       ORDER BY created_at ASC, id ASC`,
      [ownerScope.workspaceId],
    );
    return res.rows.map(toConnectorDto);
  }

  /**
   * Internal-only snapshot returning raw unredacted endpoint/base URLs plus CAS sync tokens
   * for MCP sync and OpenAPI import routes. Never serialize directly into HTTP DTOs or logs.
   */
  async getConnectorForSync(
    actor: ConnectorActor,
    connectorId: string,
  ): Promise<ConnectorForSyncSnapshot> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }
    const client = await this.pool.connect();
    let inTx = false;
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      inTx = true;

      const { verifiedActor, ownerScope } = await resolveScopedActor(client, actor, 'sync');
      const row = await queryScopedConnector(client, connectorId, ownerScope, false);
      if (!row) {
        throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
      }
      assertConnectorPermission(verifiedActor, rowToOwnership(row), 'sync');
      await client.query('COMMIT');
      inTx = false;

      return {
        id: row.id,
        ownerType: row.owner_type,
        workspaceId: row.workspace_id,
        ownerUserId: row.owner_user_id,
        slug: row.slug,
        displayName: row.display_name,
        driverType: row.driver_type,
        status: row.status,
        endpointUrl: row.endpoint_url,
        baseUrl: row.base_url,
        endpointOrigin: row.endpoint_origin,
        authType: row.auth_type,
        authOwnership: row.auth_ownership,
        authConfig: row.auth_config ?? {},
        authConfigHash: row.auth_config_hash,
        authConfigVersion: row.auth_config_version,
        policyVersion: row.policy_version,
        syncEpoch: row.sync_epoch ?? null,
        specSha256: row.spec_sha256,
      };
    } catch (err) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Internal-only OAuth snapshot loader returning unredacted endpoint/base URLs for
   * authorized OAuth start/callback verification under REPEATABLE READ READ ONLY.
   * Never exposes raw secrets.
   */
  async getConnectorForOAuth(
    actor: ConnectorActor,
    connectorId: string,
    options?: { requireOAuthConnectPermission?: boolean },
  ): Promise<ConnectorForOAuthSnapshot | null> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }
    const client = await this.pool.connect();
    let inTx = false;
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      inTx = true;

      const { verifiedActor, ownerScope } = await resolveScopedActor(client, actor, 'use_in_chat');
      const row = await queryScopedConnector(client, connectorId, ownerScope, false);
      if (!row) {
        await client.query('COMMIT');
        inTx = false;
        return null;
      }
      assertConnectorPermission(verifiedActor, rowToOwnership(row), 'use_in_chat');
      if (options?.requireOAuthConnectPermission) {
        const connectAction: ConnectorAction =
          row.auth_ownership === 'per_member' ? 'manage_member_grant' : 'manage_shared_secret';
        assertConnectorPermission(
          verifiedActor,
          rowToOwnership(row),
          connectAction,
          connectAction === 'manage_member_grant' ? verifiedActor.userId : undefined,
        );
      }
      await client.query('COMMIT');
      inTx = false;

      return {
        id: row.id,
        ownerType: row.owner_type,
        workspaceId: row.workspace_id,
        ownerUserId: row.owner_user_id,
        slug: row.slug,
        displayName: row.display_name,
        driverType: row.driver_type,
        status: row.status,
        endpointUrl: row.endpoint_url,
        baseUrl: row.base_url,
        endpointOrigin: row.endpoint_origin,
        authType: row.auth_type,
        authOwnership: row.auth_ownership,
        authConfig: row.auth_config ?? {},
        authConfigHash: row.auth_config_hash,
        authConfigVersion: row.auth_config_version,
      };
    } catch (err) {
      if (inTx) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async getConnectorForActor(
    actor: ConnectorActor,
    connectorId: string,
  ): Promise<ExternalConnectorDto | null> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }
    const { verifiedActor, ownerScope } = await resolveScopedActor(this.pool, actor, 'use_in_chat');
    const row = await queryScopedConnector(this.pool, connectorId, ownerScope, false);
    if (!row) return null;
    assertConnectorPermission(verifiedActor, rowToOwnership(row), 'use_in_chat');
    return toConnectorDto(row);
  }

  async listToolsForConnector(
    actor: ConnectorActor,
    connectorId: string,
  ): Promise<ExternalConnectorToolDto[]> {
    if (!UUID_REGEX.test(connectorId)) {
      throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
    }
    const { verifiedActor, ownerScope } = await resolveScopedActor(this.pool, actor, 'use_in_chat');
    const conn = await queryScopedConnector(this.pool, connectorId, ownerScope, false);
    if (!conn) {
      throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'External connector not found.');
    }
    assertConnectorPermission(verifiedActor, rowToOwnership(conn), 'use_in_chat');

    const toolsRes = await this.pool.query<ToolRow>(
      `SELECT * FROM external_connector_tools
       WHERE connector_id = $1
       ORDER BY tool_key ASC`,
      [connectorId],
    );
    return toolsRes.rows.map(toToolDto);
  }

  async listAuditLogsForActor(
    actor: ConnectorActor,
    connectorId?: string,
  ): Promise<ExternalConnectorAuditLogDto[]> {
    const { verifiedActor, ownerScope } = await resolveScopedActor(this.pool, actor, 'crud');

    if (connectorId !== undefined) {
      if (!UUID_REGEX.test(connectorId)) {
        throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.');
      }
      const normalizedConnectorId = connectorId.toLowerCase();
      const conn = await queryScopedConnector(this.pool, normalizedConnectorId, ownerScope, false);
      if (conn) {
        assertConnectorPermission(verifiedActor, rowToOwnership(conn), 'crud');

        const logsRes = await this.pool.query<{
          id: string;
          connector_id: string | null;
          actor_user_id: string;
          action: string;
          details: Record<string, unknown>;
          created_at: Date;
        }>(
          `SELECT id, connector_id, actor_user_id, action, details, created_at
           FROM external_connector_audit_log
           WHERE connector_id = $1
           ORDER BY created_at DESC, id DESC`,
          [normalizedConnectorId],
        );
        return logsRes.rows.map((r) => ({
          id: r.id,
          connectorId: r.connector_id,
          actorUserId: r.actor_user_id,
          action: r.action,
          details: r.details ?? {},
          createdAt: r.created_at,
        }));
      }

      const deletedLogsRes =
        ownerScope.ownerType === 'personal'
          ? await this.pool.query<{
              id: string;
              connector_id: string | null;
              actor_user_id: string;
              action: string;
              details: Record<string, unknown>;
              created_at: Date;
            }>(
              `SELECT id, connector_id, actor_user_id, action, details, created_at
               FROM external_connector_audit_log
               WHERE connector_id IS NULL
                 AND details->>'ownerType' = 'personal'
                 AND details->>'ownerUserId' = $1::text
                 AND (details->>'connectorId' = $2::text OR details->>'deletedConnectorId' = $2::text)
               ORDER BY created_at DESC, id DESC`,
              [verifiedActor.userId, normalizedConnectorId],
            )
          : await this.pool.query<{
              id: string;
              connector_id: string | null;
              actor_user_id: string;
              action: string;
              details: Record<string, unknown>;
              created_at: Date;
            }>(
              `SELECT id, connector_id, actor_user_id, action, details, created_at
               FROM external_connector_audit_log
               WHERE connector_id IS NULL
                 AND details->>'ownerType' = 'organization'
                 AND details->>'workspaceId' = $1::text
                 AND (details->>'connectorId' = $2::text OR details->>'deletedConnectorId' = $2::text)
               ORDER BY created_at DESC, id DESC`,
              [ownerScope.workspaceId, normalizedConnectorId],
            );

      if (deletedLogsRes.rows.length === 0) {
        throw new ExternalConnectorRepoError(
          404,
          'CONNECTOR_NOT_FOUND',
          'External connector not found.',
        );
      }

      return deletedLogsRes.rows.map((r) => ({
        id: r.id,
        connectorId: r.connector_id,
        actorUserId: r.actor_user_id,
        action: r.action,
        details: r.details ?? {},
        createdAt: r.created_at,
      }));
    }

    if (ownerScope.ownerType === 'personal') {
      const logsRes = await this.pool.query<{
        id: string;
        connector_id: string | null;
        actor_user_id: string;
        action: string;
        details: Record<string, unknown>;
        created_at: Date;
      }>(
        `SELECT l.id, l.connector_id, l.actor_user_id, l.action, l.details, l.created_at
         FROM external_connector_audit_log l
         LEFT JOIN external_connectors c ON c.id = l.connector_id
         WHERE (c.owner_type = 'personal' AND c.owner_user_id = $1)
            OR (l.connector_id IS NULL AND l.details->>'ownerType' = 'personal' AND l.details->>'ownerUserId' = $1::text)
         ORDER BY l.created_at DESC, l.id DESC`,
        [verifiedActor.userId],
      );
      return logsRes.rows.map((r) => ({
        id: r.id,
        connectorId: r.connector_id,
        actorUserId: r.actor_user_id,
        action: r.action,
        details: r.details ?? {},
        createdAt: r.created_at,
      }));
    }

    const logsRes = await this.pool.query<{
      id: string;
      connector_id: string | null;
      actor_user_id: string;
      action: string;
      details: Record<string, unknown>;
      created_at: Date;
    }>(
      `SELECT l.id, l.connector_id, l.actor_user_id, l.action, l.details, l.created_at
       FROM external_connector_audit_log l
       LEFT JOIN external_connectors c ON c.id = l.connector_id
       WHERE (c.owner_type = 'organization' AND c.workspace_id = $1)
          OR (l.connector_id IS NULL AND l.details->>'ownerType' = 'organization' AND l.details->>'workspaceId' = $1::text)
       ORDER BY l.created_at DESC, l.id DESC`,
      [ownerScope.workspaceId],
    );
    return logsRes.rows.map((r) => ({
      id: r.id,
      connectorId: r.connector_id,
      actorUserId: r.actor_user_id,
      action: r.action,
      details: r.details ?? {},
      createdAt: r.created_at,
    }));
  }
}

export { ExternalConnectorRepo as ConnectorRepo };
