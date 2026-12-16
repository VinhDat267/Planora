import { createHash } from 'node:crypto';
import { StepError } from '@wap/tool-adapters';
import {
  PERSONAL_OPT_IN_SERVICES,
  SERVICE_REGISTRY,
  isPlainObject,
  isUnsafeObjectKey,
} from '@wap/tool-schemas';

export type ConnectorDriverType = 'mcp_http' | 'openapi_rest';
export type ConnectorAuthType = 'none' | 'api_key' | 'bearer' | 'basic' | 'oauth2_pkce';
export type ConnectorAuthOwnership = 'shared' | 'per_member';
export type ConnectorToolPolicyStatus =
  | 'pending_review'
  | 'enabled'
  | 'disabled'
  | 'needs_reapproval';
export type ConnectorSideEffect = 'read' | 'write';
export type ConnectorRiskLevel = 'low' | 'medium' | 'high';
export type ConnectorAction =
  | 'crud'
  | 'sync'
  | 'approve_policy'
  | 'manage_shared_secret'
  | 'manage_client_secret'
  | 'manage_member_grant'
  | 'use_in_chat';

export type PrimitiveAllowlistValue = string | number | boolean | null;

export interface ParamAllowlistRuleObject {
  values?: readonly PrimitiveAllowlistValue[];
  allowedValues?: readonly PrimitiveAllowlistValue[];
  enum?: readonly PrimitiveAllowlistValue[];
  prefixes?: readonly string[];
  prefix?: string;
  patterns?: readonly string[];
  pattern?: string;
  regex?: string;
}

export type ParamAllowlistRule =
  | readonly PrimitiveAllowlistValue[]
  | ParamAllowlistRuleObject;

export type ParamAllowlists = Record<string, ParamAllowlistRule>;

export interface ConnectorActor {
  userId: string;
  workspaceMode: 'personal' | 'organization' | 'legacy';
  workspaceId: string | null;
  orgRole?: 'admin' | 'member' | null;
  membershipStatus?: 'active' | 'pending' | 'disabled' | null;
  /** Informational only; never grants organization membership or admin rights. */
  globalRole?: 'admin' | 'member';
}

export interface ConnectorOwnershipRecord {
  id?: string;
  ownerType: 'personal' | 'organization';
  workspaceId: string | null;
  ownerUserId: string | null;
  authOwnership?: ConnectorAuthOwnership;
  status?: 'active' | 'paused' | 'error';
}

export class ConnectorPolicyError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ConnectorPolicyError';
    this.status = status;
    this.code = code;
  }
}

const SLUG_REGEX = /^[a-z][a-z0-9_-]{1,31}$/;
const TOOL_KEY_REGEX = /^[a-z][a-z0-9_]{1,63}$/;
const FORBIDDEN_READ_DOWNGRADE_METHODS = new Set(['PUT', 'PATCH', 'DELETE']);
const VALID_RISK_LEVELS = new Set<ConnectorRiskLevel>(['low', 'medium', 'high']);
const VALID_SIDE_EFFECTS = new Set<ConnectorSideEffect>(['read', 'write']);
const MAX_ALLOWLIST_REGEX_LENGTH = 256;

function validateParamKeyPath(paramKey: string): string[] | null {
  if (typeof paramKey !== 'string' || paramKey.length === 0 || isUnsafeObjectKey(paramKey)) {
    return null;
  }
  const segments = paramKey.split('.');
  for (const segment of segments) {
    if (!segment || isUnsafeObjectKey(segment)) {
      return null;
    }
  }
  return segments;
}

function isPrimitiveAllowlistValue(value: unknown): value is PrimitiveAllowlistValue {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

/**
 * Serializes any JSON-compatible value into deterministic canonical JSON with recursively
 * sorted object keys and omitted `undefined`/function/symbol object entries.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return 'null';
  }
  if (typeof value === 'bigint') {
    throw new TypeError('Cannot serialize BigInt in canonicalJson');
  }
  if (typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  }

  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return canonicalJson((value as { toJSON: () => unknown }).toJSON());
  }

  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined || typeof item === 'function' || typeof item === 'symbol'
        ? 'null'
        : canonicalJson(item),
    );
    return `[${items.join(',')}]`;
  }

  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sortedKeys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const key of sortedKeys) {
      const prop = Object.getOwnPropertyDescriptor(obj, key)?.value;
      if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
        continue;
      }
      parts.push(`${JSON.stringify(key)}:${canonicalJson(prop)}`);
    }
    return `{${parts.join(',')}}`;
  }

  return 'null';
}

export function sha256Hex(serialized: string): string {
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export function computeAuthConfigHash(input: {
  authType: ConnectorAuthType;
  authOwnership: ConnectorAuthOwnership;
  endpointOrigin: string;
  authConfig: Record<string, unknown>;
}): string {
  return sha256Hex(
    canonicalJson({
      authType: input.authType,
      authOwnership: input.authOwnership,
      endpointOrigin: input.endpointOrigin,
      authConfig: input.authConfig ?? {},
    }),
  );
}

export function computeDefinitionHash(input: {
  fullToolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  transportSpec: Record<string, unknown>;
}): string {
  return sha256Hex(
    canonicalJson({
      fullToolName: input.fullToolName,
      description: input.description ?? '',
      inputSchema: input.inputSchema,
      outputSchema: input.outputSchema,
      transportSpec: input.transportSpec,
    }),
  );
}

/**
 * Dynamically computes reserved connector slugs from native registries plus core external prefixes.
 */
export function getReservedConnectorSlugs(
  reservedPluginIds?: Iterable<string>,
): ReadonlySet<string> {
  const reserved = new Set<string>(['external', 'ext']);
  for (const service of SERVICE_REGISTRY) {
    reserved.add(service.id.toLowerCase());
  }
  for (const service of PERSONAL_OPT_IN_SERVICES) {
    reserved.add(service.id.toLowerCase());
  }
  if (reservedPluginIds) {
    for (const id of reservedPluginIds) {
      if (typeof id === 'string' && id.trim().length > 0) {
        reserved.add(id.trim().toLowerCase());
      }
    }
  }
  return reserved;
}

export function validateConnectorSlug(
  slug: string,
  reservedPluginIds?: Iterable<string>,
): string {
  if (typeof slug !== 'string' || !SLUG_REGEX.test(slug)) {
    throw new ConnectorPolicyError(
      400,
      'INVALID_CONNECTOR_SLUG',
      'Connector slug must match ^[a-z][a-z0-9_-]{1,31}$.',
    );
  }
  const reserved = getReservedConnectorSlugs(reservedPluginIds);
  if (reserved.has(slug.toLowerCase())) {
    throw new ConnectorPolicyError(
      400,
      'RESERVED_CONNECTOR_SLUG',
      `Connector slug '${slug}' is reserved.`,
    );
  }
  return slug;
}

export function validateToolKey(toolKey: string): string {
  if (typeof toolKey !== 'string' || !TOOL_KEY_REGEX.test(toolKey)) {
    throw new ConnectorPolicyError(
      400,
      'INVALID_TOOL_KEY',
      'Tool key must match ^[a-z][a-z0-9_]{1,63}$.',
    );
  }
  return toolKey;
}

/**
 * Fail-closed initial policy classification (§5.4).
 * Remote MCP tools ALWAYS begin as write/high/pending_review regardless of server hints.
 */
export function classifyInitialToolPolicy(
  driverType: ConnectorDriverType,
  httpMethod?: string,
): {
  sideEffect: ConnectorSideEffect;
  riskLevel: ConnectorRiskLevel;
  policyStatus: 'pending_review';
} {
  if (driverType === 'mcp_http') {
    return { sideEffect: 'write', riskLevel: 'high', policyStatus: 'pending_review' };
  }

  const normalized = typeof httpMethod === 'string' ? httpMethod.trim().toUpperCase() : '';
  if (normalized === 'GET' || normalized === 'HEAD') {
    return { sideEffect: 'read', riskLevel: 'low', policyStatus: 'pending_review' };
  }
  if (normalized === 'POST' || normalized === 'PUT' || normalized === 'PATCH') {
    return { sideEffect: 'write', riskLevel: 'medium', policyStatus: 'pending_review' };
  }
  return { sideEffect: 'write', riskLevel: 'high', policyStatus: 'pending_review' };
}

interface NormalizedParamRule {
  values: PrimitiveAllowlistValue[];
  prefixes: string[];
  patterns: RegExp[];
  raw: ParamAllowlistRule;
}

function normalizeAndValidateParamRule(
  paramKey: string,
  rawRule: unknown,
  forPolicyDefinition: boolean,
): NormalizedParamRule {
  if (Array.isArray(rawRule)) {
    for (const item of rawRule) {
      if (!isPrimitiveAllowlistValue(item)) {
        if (forPolicyDefinition) {
          throw new ConnectorPolicyError(
            400,
            'INVALID_PARAM_ALLOWLISTS',
            `Param allowlist '${paramKey}' array entries must be primitive values.`,
          );
        }
        throw new Error('Invalid allowlist array element');
      }
    }
    return { values: [...rawRule], prefixes: [], patterns: [], raw: rawRule };
  }

  if (!isPlainObject(rawRule)) {
    if (forPolicyDefinition) {
      throw new ConnectorPolicyError(
        400,
        'INVALID_PARAM_ALLOWLISTS',
        `Param allowlist '${paramKey}' must be an array or rule object.`,
      );
    }
    throw new Error('Invalid allowlist rule');
  }

  for (const key of Object.getOwnPropertyNames(rawRule)) {
    if (isUnsafeObjectKey(key)) {
      throw new ConnectorPolicyError(
        400,
        'INVALID_PARAM_ALLOWLISTS',
        `Unsafe key '${key}' in param allowlist '${paramKey}'.`,
      );
    }
  }

  const values: PrimitiveAllowlistValue[] = [];
  for (const listKey of ['values', 'allowedValues', 'enum'] as const) {
    const candidate = rawRule[listKey];
    if (candidate === undefined) continue;
    if (!Array.isArray(candidate)) {
      throw new ConnectorPolicyError(
        400,
        'INVALID_PARAM_ALLOWLISTS',
        `Param allowlist '${paramKey}.${listKey}' must be an array.`,
      );
    }
    for (const item of candidate) {
      if (!isPrimitiveAllowlistValue(item)) {
        throw new ConnectorPolicyError(
          400,
          'INVALID_PARAM_ALLOWLISTS',
          `Param allowlist '${paramKey}.${listKey}' entries must be primitive values.`,
        );
      }
      values.push(item);
    }
  }

  const prefixes: string[] = [];
  if (rawRule.prefix !== undefined) {
    if (typeof rawRule.prefix !== 'string' || rawRule.prefix.length === 0) {
      throw new ConnectorPolicyError(
        400,
        'INVALID_PARAM_ALLOWLISTS',
        `Param allowlist '${paramKey}.prefix' must be a non-empty string.`,
      );
    }
    prefixes.push(rawRule.prefix);
  }
  if (rawRule.prefixes !== undefined) {
    if (!Array.isArray(rawRule.prefixes)) {
      throw new ConnectorPolicyError(
        400,
        'INVALID_PARAM_ALLOWLISTS',
        `Param allowlist '${paramKey}.prefixes' must be an array.`,
      );
    }
    for (const p of rawRule.prefixes) {
      if (typeof p !== 'string' || p.length === 0) {
        throw new ConnectorPolicyError(
          400,
          'INVALID_PARAM_ALLOWLISTS',
          `Param allowlist '${paramKey}.prefixes' must contain non-empty strings.`,
        );
      }
      prefixes.push(p);
    }
  }

  const rawPatterns: string[] = [];
  for (const patKey of ['pattern', 'regex'] as const) {
    const single = rawRule[patKey];
    if (single !== undefined) {
      if (typeof single !== 'string' || single.length === 0) {
        throw new ConnectorPolicyError(
          400,
          'INVALID_PARAM_ALLOWLISTS',
          `Param allowlist '${paramKey}.${patKey}' must be a non-empty string.`,
        );
      }
      rawPatterns.push(single);
    }
  }
  if (rawRule.patterns !== undefined) {
    if (!Array.isArray(rawRule.patterns)) {
      throw new ConnectorPolicyError(
        400,
        'INVALID_PARAM_ALLOWLISTS',
        `Param allowlist '${paramKey}.patterns' must be an array.`,
      );
    }
    for (const p of rawRule.patterns) {
      if (typeof p !== 'string' || p.length === 0) {
        throw new ConnectorPolicyError(
          400,
          'INVALID_PARAM_ALLOWLISTS',
          `Param allowlist '${paramKey}.patterns' must contain non-empty strings.`,
        );
      }
      rawPatterns.push(p);
    }
  }

  const patterns: RegExp[] = [];
  for (const pat of rawPatterns) {
    if (pat.length > MAX_ALLOWLIST_REGEX_LENGTH) {
      throw new ConnectorPolicyError(
        400,
        'INVALID_PARAM_ALLOWLISTS',
        `Param allowlist '${paramKey}' regex exceeds maximum length (${MAX_ALLOWLIST_REGEX_LENGTH}).`,
      );
    }
    try {
      patterns.push(new RegExp(pat));
    } catch {
      throw new ConnectorPolicyError(
        400,
        'INVALID_PARAM_ALLOWLISTS',
        `Param allowlist '${paramKey}' has invalid regex pattern '${pat}'.`,
      );
    }
  }

  const hasAnyCriterion =
    values.length > 0 ||
    prefixes.length > 0 ||
    patterns.length > 0 ||
    Array.isArray(rawRule.values) ||
    Array.isArray(rawRule.allowedValues) ||
    Array.isArray(rawRule.enum);
  if (!hasAnyCriterion) {
    throw new ConnectorPolicyError(
      400,
      'INVALID_PARAM_ALLOWLISTS',
      `Param allowlist '${paramKey}' rule must specify values, prefixes, or patterns.`,
    );
  }

  return { values, prefixes, patterns, raw: rawRule as ParamAllowlistRule };
}

export function validateParamAllowlistsDefinition(paramAllowlists: unknown): ParamAllowlists {
  if (paramAllowlists === undefined || paramAllowlists === null) {
    return {};
  }
  if (!isPlainObject(paramAllowlists)) {
    throw new ConnectorPolicyError(
      400,
      'INVALID_PARAM_ALLOWLISTS',
      'paramAllowlists must be a plain object.',
    );
  }

  const cleaned: ParamAllowlists = {};
  for (const key of Object.getOwnPropertyNames(paramAllowlists)) {
    if (!validateParamKeyPath(key)) {
      throw new ConnectorPolicyError(
        400,
        'INVALID_PARAM_ALLOWLISTS',
        `Invalid paramAllowlists key '${key}'.`,
      );
    }
    const normalized = normalizeAndValidateParamRule(key, paramAllowlists[key], true);
    cleaned[key] = normalized.raw;
  }
  return cleaned;
}

export function validatePolicyApprovalTransition(input: {
  driverType: ConnectorDriverType;
  transportSpec: Record<string, unknown>;
  requestedSideEffect: ConnectorSideEffect;
  requestedRiskLevel: ConnectorRiskLevel;
  allowPostRead?: boolean;
  paramAllowlists?: unknown;
}): {
  sideEffect: ConnectorSideEffect;
  riskLevel: ConnectorRiskLevel;
  allowPostRead: boolean;
  paramAllowlists: ParamAllowlists;
} {
  if (!VALID_SIDE_EFFECTS.has(input.requestedSideEffect)) {
    throw new ConnectorPolicyError(
      400,
      'INVALID_SIDE_EFFECT',
      `Invalid sideEffect '${String(input.requestedSideEffect)}'.`,
    );
  }
  if (!VALID_RISK_LEVELS.has(input.requestedRiskLevel)) {
    throw new ConnectorPolicyError(
      400,
      'INVALID_RISK_LEVEL',
      `Invalid riskLevel '${String(input.requestedRiskLevel)}'.`,
    );
  }
  if (input.allowPostRead !== undefined && typeof input.allowPostRead !== 'boolean') {
    throw new ConnectorPolicyError(
      400,
      'INVALID_ALLOW_POST_READ',
      'allowPostRead must be a boolean.',
    );
  }

  let effectiveAllowPostRead = false;
  if (input.driverType === 'openapi_rest') {
    const rawMethod = input.transportSpec?.method ?? input.transportSpec?.httpMethod;
    const method = typeof rawMethod === 'string' ? rawMethod.trim().toUpperCase() : '';
    if (!method) {
      throw new ConnectorPolicyError(
        400,
        'INVALID_TRANSPORT_SPEC',
        'OpenAPI tool transportSpec must specify an HTTP method.',
      );
    }
    if (input.requestedSideEffect === 'read') {
      if (FORBIDDEN_READ_DOWNGRADE_METHODS.has(method)) {
        throw new ConnectorPolicyError(
          400,
          'POLICY_DOWNGRADE_FORBIDDEN',
          `OpenAPI ${method} operations cannot be downgraded to read.`,
        );
      }
      if (method === 'POST' && input.allowPostRead !== true) {
        throw new ConnectorPolicyError(
          400,
          'POST_READ_APPROVAL_REQUIRED',
          'OpenAPI POST operations require allowPostRead=true to be approved as read.',
        );
      }
      effectiveAllowPostRead = method === 'POST' && input.allowPostRead === true;
    } else {
      effectiveAllowPostRead = false;
    }
  }

  const paramAllowlists = validateParamAllowlistsDefinition(input.paramAllowlists);
  return {
    sideEffect: input.requestedSideEffect,
    riskLevel: input.requestedRiskLevel,
    allowPostRead: effectiveAllowPostRead,
    paramAllowlists,
  };
}

export { validatePolicyApprovalTransition as validatePolicyTransition };

function readNestedArgPath(
  args: Record<string, unknown>,
  segments: readonly string[],
): { found: boolean; value: unknown } {
  let current: unknown = args;
  for (const segment of segments) {
    if (!segment || isUnsafeObjectKey(segment) || !isPlainObject(current) || !Object.hasOwn(current, segment)) {
      return { found: false, value: undefined };
    }
    current = current[segment];
  }
  return { found: true, value: current };
}

function assertValueMatchesAllowlistRule(
  paramKey: string,
  value: unknown,
  rule: NormalizedParamRule,
): void {
  if (value === undefined || !isPrimitiveAllowlistValue(value)) {
    throw createAllowlistDeniedError(
      paramKey,
      value === undefined ? 'missing_required_allowlisted_param' : 'non_primitive_value',
    );
  }

  const matchesValue = rule.values.some((allowed) => Object.is(value, allowed));
  const matchesPrefix =
    typeof value === 'string' && rule.prefixes.some((prefix) => value.startsWith(prefix));
  const matchesPattern =
    typeof value === 'string' && rule.patterns.some((regex) => regex.test(value));

  if (!matchesValue && !matchesPrefix && !matchesPattern) {
    throw createAllowlistDeniedError(paramKey, 'value_not_allowlisted');
  }
}

function createAllowlistDeniedError(paramName: string, reason: string): StepError {
  return new StepError({
    message: `Parameter '${paramName}' denied by connector allowlist (${reason})`,
    category: 'AUTH_ERROR',
    code: 'PARAM_ALLOWLIST_DENIED',
    statusCode: 403,
    retryable: false,
    details: {
      code: 'PARAM_ALLOWLIST_DENIED',
      param: paramName,
      requestSent: false,
    },
  });
}

/**
 * Post-resolve parameter allowlist guard (§5.4).
 * Fails closed on missing, disallowed, shadowed dotted-key, or malformed argument/allowlist entries without sending HTTP.
 */
export function validateParamAllowlists(
  args: Record<string, unknown>,
  paramAllowlists: unknown,
): void {
  if (paramAllowlists === undefined || paramAllowlists === null) {
    return;
  }
  if (!isPlainObject(paramAllowlists)) {
    throw createAllowlistDeniedError('*', 'invalid_allowlist_config');
  }
  const entries = Object.getOwnPropertyNames(paramAllowlists);
  if (entries.length === 0) {
    return;
  }
  if (!isPlainObject(args)) {
    throw createAllowlistDeniedError('*', 'invalid_args');
  }

  for (const paramKey of entries) {
    const segments = validateParamKeyPath(paramKey);
    if (!segments) {
      throw createAllowlistDeniedError(paramKey || '*', 'unsafe_param_key');
    }

    let rule: NormalizedParamRule;
    try {
      rule = normalizeAndValidateParamRule(paramKey, paramAllowlists[paramKey], false);
    } catch {
      throw createAllowlistDeniedError(paramKey, 'invalid_allowlist_rule');
    }

    if (segments.length > 1) {
      const hasLiteralDotted = Object.hasOwn(args, paramKey);
      const nested = readNestedArgPath(args, segments);
      if (hasLiteralDotted && nested.found) {
        throw createAllowlistDeniedError(paramKey, 'conflicting_dotted_param_key');
      }
      if (!nested.found) {
        throw createAllowlistDeniedError(paramKey, 'missing_required_allowlisted_param');
      }
      if (hasLiteralDotted) {
        assertValueMatchesAllowlistRule(paramKey, args[paramKey], rule);
      }
      assertValueMatchesAllowlistRule(paramKey, nested.value, rule);
      continue;
    }

    const value = Object.hasOwn(args, paramKey) ? args[paramKey] : undefined;
    assertValueMatchesAllowlistRule(paramKey, value, rule);
  }
}

const ORG_ADMIN_ACTIONS = new Set<ConnectorAction>([
  'crud',
  'sync',
  'approve_policy',
  'manage_shared_secret',
  'manage_client_secret',
]);

/**
 * Enforces the §5.2 workspace & actor permission matrix for external connectors.
 * Never elevates privileges using `actor.globalRole`.
 */
export function assertConnectorPermission(
  actor: ConnectorActor,
  connector: ConnectorOwnershipRecord,
  action: ConnectorAction,
  targetUserId?: string,
): void {
  if (!actor || !actor.userId) {
    throw new ConnectorPolicyError(401, 'AUTH_REQUIRED', 'Authentication required.');
  }

  if (actor.workspaceMode === 'legacy' || (actor.workspaceMode !== 'personal' && actor.workspaceMode !== 'organization')) {
    throw new ConnectorPolicyError(
      400,
      'WORKSPACE_HEADER_REQUIRED',
      'X-Workspace-Id header is required (personal or organization UUID).',
    );
  }

  if (actor.workspaceMode === 'personal') {
    if (
      connector.ownerType !== 'personal' ||
      connector.workspaceId !== null ||
      connector.ownerUserId?.toLowerCase() !== actor.userId.toLowerCase()
    ) {
      throw new ConnectorPolicyError(
        403,
        'CONNECTOR_FORBIDDEN',
        'You do not have access to this external connector.',
      );
    }
    if (action === 'manage_member_grant') {
      throw new ConnectorPolicyError(
        400,
        'MEMBER_GRANT_NOT_APPLICABLE',
        'Per-member grants are not supported in personal workspaces.',
      );
    }
    return;
  }

  // Organization mode
  if (!actor.workspaceId) {
    throw new ConnectorPolicyError(
      403,
      'WORKSPACE_ACCESS_DENIED',
      'Organization workspaceId is required.',
    );
  }

  if (actor.membershipStatus === 'pending') {
    throw new ConnectorPolicyError(
      403,
      'WORKSPACE_MEMBER_PENDING',
      'Your organization membership is pending approval.',
    );
  }
  if (actor.membershipStatus === 'disabled') {
    throw new ConnectorPolicyError(
      403,
      'WORKSPACE_MEMBER_DISABLED',
      'Your organization membership has been disabled.',
    );
  }
  if (actor.membershipStatus !== 'active') {
    throw new ConnectorPolicyError(
      403,
      'WORKSPACE_ACCESS_DENIED',
      'Active organization membership is required.',
    );
  }

  if (
    connector.ownerType !== 'organization' ||
    connector.workspaceId?.toLowerCase() !== actor.workspaceId.toLowerCase() ||
    connector.ownerUserId !== null
  ) {
    throw new ConnectorPolicyError(
      403,
      'CONNECTOR_FORBIDDEN',
      'External connector does not belong to this organization workspace.',
    );
  }

  if (ORG_ADMIN_ACTIONS.has(action)) {
    if (actor.orgRole !== 'admin') {
      throw new ConnectorPolicyError(
        403,
        'ORG_ADMIN_REQUIRED',
        'Only active organization admins can manage connectors, policies, or shared secrets.',
      );
    }
    return;
  }

  if (action === 'manage_member_grant') {
    if (connector.authOwnership && connector.authOwnership !== 'per_member') {
      throw new ConnectorPolicyError(
        400,
        'MEMBER_GRANT_NOT_APPLICABLE',
        'Connector auth_ownership is not configured as per_member.',
      );
    }
    if (targetUserId !== undefined && targetUserId.toLowerCase() !== actor.userId.toLowerCase()) {
      throw new ConnectorPolicyError(
        403,
        'CONNECTOR_FORBIDDEN',
        'Members may only manage their own personal grant.',
      );
    }
    return;
  }

  if (action === 'use_in_chat') {
    return;
  }

  throw new ConnectorPolicyError(403, 'CONNECTOR_FORBIDDEN', 'Unsupported connector action.');
}

export function assertAdminOrOwnerPermission(
  actor: ConnectorActor,
  connector: ConnectorOwnershipRecord,
  action: ConnectorAction = 'crud',
): void {
  assertConnectorPermission(actor, connector, action);
}
