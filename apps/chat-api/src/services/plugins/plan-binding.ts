import { isDeepStrictEqual } from 'node:util';
import {
  ALL_TOOLS,
  GMAIL_TOOLS,
  GITHUB_OAUTH_TOOLS,
  MYCALENDAR_TOOLS,
  MYJIRA_TOOLS,
  MYSHEETS_TOOLS,
  MYSLACK_DECLARED_TOOLS,
  NOTION_OAUTH_TOOLS,
  SHEETS_EXTENDED_TOOLS,
  SLACK_EXTENDED_TOOLS,
  TELEGRAM_OAUTH_TOOLS,
  TRELLO_OAUTH_TOOLS,
  isPlainObject,
  isUnsafeObjectKey,
  type GenericConnectionBinding,
  type PinnedStepPolicy,
  type PlanResponse,
  type PlanStep,
  type PluginKind,
  type PluginRuntimeContext,
  type ServicePlugin,
  type ToolDefinition,
} from '@wap/tool-schemas';
import {
  findUnresolvedExternalApprovalRefs,
  requiredApprovals,
  validateAsyncOrder,
  type SourceKind,
} from '@wap/planner';
import type { MergedPluginRuntime, PluginRegistry } from './registry.js';
import { nativeDefinitionHash } from './native-definition-hash.js';
import {
  EXT_BINDING_KEY_PATTERN,
  ToolOwnershipConflictError,
  assertNonLegacyToolOwnership,
  extractExternalConnectorUuid,
  getToolServicePrefix,
  isKnownLegacyTool,
  isLegacyOwnedTool,
  validateExternalBindingConsistency,
  type TrustedReplacementRule,
} from './tool-ownership.js';

export {
  createDefaultExternalReadPolicy,
  defaultApprovedExternalReadAllowed,
  type DefaultExternalReadPolicyContext,
  type DefaultExternalReadPolicyOptions,
  type ExternalReadPolicy,
} from './gather-dispatch.js';
export { isKnownLegacyTool };

const STATIC_PLUGIN_TOOL_CATALOG = new Map<string, ToolDefinition>(
  [
    ...ALL_TOOLS,
    ...GITHUB_OAUTH_TOOLS,
    ...TRELLO_OAUTH_TOOLS,
    ...TELEGRAM_OAUTH_TOOLS,
    ...NOTION_OAUTH_TOOLS,
    ...SLACK_EXTENDED_TOOLS,
    ...SHEETS_EXTENDED_TOOLS,
    ...GMAIL_TOOLS,
    ...MYCALENDAR_TOOLS,
    ...MYSHEETS_TOOLS,
    ...MYJIRA_TOOLS,
    ...MYSLACK_DECLARED_TOOLS,
  ].map((t) => [t.name, t]),
);

function getPluginKind(plugin: ServicePlugin): PluginKind {
  return plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
}

export function mergeToolCatalogWithRuntime(
  configuredCatalog?: ReadonlyMap<string, ToolDefinition> | readonly ToolDefinition[],
  runtimeTools?: ReadonlyMap<string, ToolDefinition> | readonly ToolDefinition[],
): Map<string, ToolDefinition> {
  const merged = new Map<string, ToolDefinition>(STATIC_PLUGIN_TOOL_CATALOG);
  const append = (catalog?: ReadonlyMap<string, ToolDefinition> | readonly ToolDefinition[]) => {
    if (!catalog) return;
    if (catalog instanceof Map) {
      for (const [name, def] of catalog) merged.set(name, def);
    } else if (Array.isArray(catalog)) {
      for (const def of catalog) merged.set(def.name, def);
    }
  };
  append(configuredCatalog);
  append(runtimeTools);
  return merged;
}

export function resolveNativePluginIds(
  explicitNativePluginIds?: ReadonlySet<string>,
  registry?: PluginRegistry,
  pluginKindById?: ReadonlyMap<string, PluginKind>,
): ReadonlySet<string> | undefined {
  if (!explicitNativePluginIds && !registry && (!pluginKindById || pluginKindById.size === 0)) {
    return undefined;
  }
  const merged = new Set<string>(explicitNativePluginIds ?? []);
  if (registry) {
    for (const plugin of registry.list()) {
      if (getPluginKind(plugin) !== 'external') {
        merged.add(plugin.id);
      }
    }
  }
  if (pluginKindById) {
    for (const [id, kind] of pluginKindById) {
      if (kind !== 'external') {
        merged.add(id);
      }
    }
  }
  return merged;
}

export function buildExpectedApprovalMap(
  steps: readonly PlanStep[],
  catalog: ReadonlyMap<string, ToolDefinition>,
  turnSources: ReadonlySet<SourceKind>,
  options?: {
    nativePluginIds?: ReadonlySet<string>;
    isExternalReadAllowed?: (tool: ToolDefinition) => boolean;
    completedStepIds?: ReadonlySet<string>;
    skippedStepIds?: ReadonlySet<string>;
    stepPolicies?: Record<string, unknown>;
  },
): Map<string, boolean> {
  let effectiveCatalog: ReadonlyMap<string, ToolDefinition> = catalog;
  if (
    ((options?.completedStepIds && options.completedStepIds.size > 0) ||
      (options?.skippedStepIds && options.skippedStepIds.size > 0)) &&
    isPlainObject(options.stepPolicies)
  ) {
    let cloned: Map<string, ToolDefinition> | null = null;
    for (const step of steps) {
      if (
        !step ||
        typeof step.id !== 'string' ||
        typeof step.tool !== 'string' ||
        (!options.completedStepIds?.has(step.id) && !options.skippedStepIds?.has(step.id)) ||
        (cloned ?? effectiveCatalog).has(step.tool)
      ) {
        continue;
      }
      const policy = Object.hasOwn(options.stepPolicies, step.id)
        ? options.stepPolicies[step.id]
        : undefined;
      if (
        !isPlainObject(policy) ||
        typeof policy.pluginId !== 'string' ||
        !policy.pluginId ||
        (policy.sideEffect !== 'read' && policy.sideEffect !== 'write')
      ) {
        continue;
      }
      if (!cloned) {
        cloned = new Map<string, ToolDefinition>(effectiveCatalog);
      }
      const isExternal = step.tool.startsWith('ext.') || policy.pluginId === 'external';
      const riskLevel =
        policy.riskLevel === 'low' || policy.riskLevel === 'medium' || policy.riskLevel === 'high'
          ? policy.riskLevel
          : 'low';
      cloned.set(step.tool, {
        name: step.tool,
        service: isExternal ? 'external' : policy.pluginId,
        sideEffect: policy.sideEffect,
        riskLevel,
        description: '',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: {} },
      });
    }
    if (cloned) {
      effectiveCatalog = cloned;
    }
  }

  const required = requiredApprovals(steps, effectiveCatalog, turnSources, {
    nativePluginIds: options?.nativePluginIds,
    isExternalReadAllowed: (tool) =>
      options?.isExternalReadAllowed ? options.isExternalReadAllowed(tool) === true : false,
  });
  const map = new Map<string, boolean>();
  for (const step of steps) {
    if (step && typeof step.id === 'string') {
      map.set(step.id, required.has(step.id));
    }
  }
  return map;
}

function hasNonLegacyPluginForToolPrefix(
  registry: PluginRegistry | undefined,
  toolName: string,
): boolean {
  if (!registry || !toolName) return false;
  const prefix = getToolServicePrefix(toolName);
  const direct = registry.get(prefix);
  if (direct && getPluginKind(direct) !== 'legacy_bridge') {
    return true;
  }
  return registry.getTrustedReplacements().some((rule) => {
    if (rule.replacesPluginId !== prefix) return false;
    const replacement = registry.get(rule.pluginId);
    return Boolean(replacement && getPluginKind(replacement) !== 'legacy_bridge');
  });
}

function findMatchingNonLegacyError(
  registry: PluginRegistry,
  errorsByPlugin: ReadonlyMap<string, Error>,
  toolName: string,
): Error | undefined {
  if (errorsByPlugin.size === 0) return undefined;
  const prefix = getToolServicePrefix(toolName);
  const directErr = errorsByPlugin.get(prefix);
  if (directErr) return directErr;
  for (const rule of registry.getTrustedReplacements()) {
    if (rule.replacesPluginId === prefix) {
      const repErr = errorsByPlugin.get(rule.pluginId);
      if (repErr) return repErr;
    }
  }
  if (toolName.startsWith('ext.')) {
    for (const plugin of registry.list()) {
      if (getPluginKind(plugin) === 'external') {
        const extErr = errorsByPlugin.get(plugin.id);
        if (extErr) return extErr;
      }
    }
  }
  return errorsByPlugin.values().next().value;
}

export function mergeDisjointRuntimes(
  a: MergedPluginRuntime,
  b?: MergedPluginRuntime,
): MergedPluginRuntime {
  if (
    !b ||
    (b.tools.length === 0 &&
      Object.keys(b.bindings).length === 0 &&
      (b.terminalOnlyTools?.size ?? 0) === 0)
  ) {
    return a;
  }
  if (
    a.tools.length === 0 &&
    Object.keys(a.bindings).length === 0 &&
    (a.terminalOnlyTools?.size ?? 0) === 0
  ) {
    return b;
  }
  const toolMap = new Map<string, ToolDefinition>(a.toolMap);
  for (const [k, v] of b.toolMap) toolMap.set(k, v);
  const pluginByTool = new Map<string, ServicePlugin>(a.pluginByTool);
  for (const [k, v] of b.pluginByTool) pluginByTool.set(k, v);
  const pluginKindByTool = new Map<string, PluginKind>(a.pluginKindByTool);
  for (const [k, v] of b.pluginKindByTool) pluginKindByTool.set(k, v);
  const approvedDefinitionHashes = new Map<string, string>(a.approvedDefinitionHashes);
  for (const [k, v] of b.approvedDefinitionHashes) approvedDefinitionHashes.set(k, v);
  const terminalOnlyTools = new Set<string>([
    ...(a.terminalOnlyTools ?? []),
    ...(b.terminalOnlyTools ?? []),
  ]);

  return {
    tools: [...a.tools, ...b.tools],
    toolMap,
    bindings: { ...a.bindings, ...b.bindings },
    toolBindings: { ...a.toolBindings, ...b.toolBindings },
    pluginByTool,
    pluginKindByTool,
    approvedDefinitionHashes,
    terminalOnlyTools,
    createAdapter: async (bindingKey, execCtx) => {
      if (Object.hasOwn(a.bindings, bindingKey)) {
        return a.createAdapter(bindingKey, execCtx);
      }
      return b.createAdapter(bindingKey, execCtx);
    },
  };
}

export class PlanBindingError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PlanBindingError';
    this.code = code;
  }
}

export interface BindPlanToRuntimeOptions {
  /** Server-derived set of step IDs requiring approval (decoupled from sideEffect). */
  approvalRequiredStepIds?: ReadonlySet<string>;
  /** Optional callback overriding per-step approval classification. */
  requiresApprovalForStep?: (
    step: PlanStep,
    tool: ToolDefinition,
    kind: PluginKind,
  ) => boolean;
  /** Force binding even when every step belongs to a legacy_bridge plugin. */
  bindAllPluginSteps?: boolean;
  /** Server-authorized native replacement rules for legacy tool names. */
  trustedReplacements?: ReadonlyArray<TrustedReplacementRule>;
  /** Legacy bridge plugin IDs registered in the active PluginRegistry. */
  legacyBridgePluginIds?: ReadonlySet<string>;
}

export interface RevalidateBindingOptions {
  trustedReplacements?: ReadonlyArray<TrustedReplacementRule>;
  legacyBridgePluginIds?: ReadonlySet<string>;
  pluginKindById?: ReadonlyMap<string, PluginKind>;
  /** Server-derived approval requirement for the target step being validated. */
  expectedRequiresApproval?: boolean;
  /** Per-step map of server-derived approval requirements. */
  expectedRequiresApprovalByStepId?: ReadonlyMap<string, boolean> | Record<string, boolean>;
  /** Completed step IDs that produced a persisted output before execution or dispatch. */
  completedStepIds?: ReadonlySet<string>;
  /** Skipped step IDs excluded from plugin binding revalidation (never treated as resolved $ref outputs). */
  skippedStepIds?: ReadonlySet<string>;
  /** Require $ref/$template resolution even for external write steps (pre-dispatch). */
  enforceAllStepArgsResolved?: boolean;
  /** Enforce non-empty native definition hash even when neither side emitted one. */
  requireNativeDefinitionHash?: boolean;
}

export interface ScopedPlanBindOptions {
  /** Server-derived set of step IDs requiring approval (decoupled from sideEffect). */
  approvalRequiredStepIds?: ReadonlySet<string>;
  /** Optional callback overriding per-step approval classification. */
  requiresApprovalForStep?: (
    step: PlanStep,
    tool: ToolDefinition,
    kind: PluginKind,
  ) => boolean;
  /** Optional resolver computed after plugin tools are loaded into runtime. */
  computeApprovalRequiredStepIds?: (
    tools: readonly ToolDefinition[],
    toolMap: ReadonlyMap<string, ToolDefinition>,
    runtime?: MergedPluginRuntime,
  ) => ReadonlySet<string>;
}

export interface ResolveExecutionPluginsOptions extends Pick<
  RevalidateBindingOptions,
  | 'expectedRequiresApproval'
  | 'expectedRequiresApprovalByStepId'
  | 'completedStepIds'
  | 'skippedStepIds'
  | 'enforceAllStepArgsResolved'
  | 'requireNativeDefinitionHash'
> {
  computeExpectedRequiresApprovalByStepId?: (
    runtime: MergedPluginRuntime,
    pluginKindById: ReadonlyMap<string, PluginKind>,
  ) => ReadonlyMap<string, boolean> | Record<string, boolean>;
}

export type PlanBindingValidationResult =
  | { valid: true }
  | { valid: false; code: string; reason: string; requiresRepreview?: boolean };

export type StoredStepClassification = 'pinned' | 'legacy_connection' | 'missing_proof';

/**
 * Classifies a stored plan step before any adapter is created.
 * Pure classification only — never grants authority and never trusts prefix,
 * timestamps, or model-supplied fields as proof.
 */
export function classifyStoredStep(
  step: PlanStep,
  planJson: unknown,
  _runtime: MergedPluginRuntime,
): StoredStepClassification {
  const connections =
    isPlainObject(planJson) && isPlainObject(planJson.connections)
      ? planJson.connections
      : undefined;
  const rawPolicies = connections?.stepPolicies;
  if (isPlainObject(rawPolicies) && Object.hasOwn(rawPolicies, step.id)) {
    return 'pinned';
  }
  if (
    !planHasPluginBindingsOrExternalSteps(planJson) &&
    typeof step.tool === 'string' &&
    !step.tool.startsWith('ext.') &&
    isKnownLegacyTool(step.tool)
  ) {
    const prefix = getToolServicePrefix(step.tool);
    const legacyConn =
      connections && Object.hasOwn(connections, prefix) ? connections[prefix] : undefined;
    if (
      isPlainObject(legacyConn) &&
      typeof legacyConn.credentialId === 'string' &&
      legacyConn.credentialId.trim().length > 0
    ) {
      return 'legacy_connection';
    }
  }
  return 'missing_proof';
}

const FORGED_PLAN_APPROVAL_KEYS = ['requiresApproval', 'approvalRequiredStepIds', 'stepPolicies'] as const;
const FORGED_STEP_POLICY_KEYS = [
  'requiresApproval',
  'approvalRequiredStepIds',
  'stepPolicies',
  'connections',
] as const;

/**
 * Strips any model- or client-supplied `connections.bindings`, `connections.stepPolicies`,
 * and forged top-level or step-level approval policy fields while preserving server-built
 * native legacy `connections.*` fields.
 */
export function stripForgedPluginBindings(plan: PlanResponse): PlanResponse {
  const planObj = plan as unknown as Record<string, unknown>;
  const hasTopLevelApproval = FORGED_PLAN_APPROVAL_KEYS.some((k) => Object.hasOwn(planObj, k));
  const hasForgedSteps =
    Array.isArray(plan.steps) &&
    plan.steps.some(
      (step) =>
        isPlainObject(step) && FORGED_STEP_POLICY_KEYS.some((k) => Object.hasOwn(step, k)),
    );

  const hasConnectionsObj = Boolean(plan.connections && typeof plan.connections === 'object');
  const hasBindings = hasConnectionsObj && Object.hasOwn(plan.connections!, 'bindings');
  const hasStepPolicies = hasConnectionsObj && Object.hasOwn(plan.connections!, 'stepPolicies');

  if (!hasTopLevelApproval && !hasForgedSteps && !hasBindings && !hasStepPolicies) {
    return plan;
  }

  let nextConnections = plan.connections;
  let dropConnections = false;
  if (hasConnectionsObj && (hasBindings || hasStepPolicies)) {
    const { bindings: _b, stepPolicies: _sp, ...legacyConnections } = plan.connections!;
    if (Object.keys(legacyConnections).length === 0) {
      dropConnections = true;
      nextConnections = undefined;
    } else {
      nextConnections = legacyConnections;
    }
  }

  const nextPlan: Record<string, unknown> = { ...planObj };
  for (const key of FORGED_PLAN_APPROVAL_KEYS) {
    delete nextPlan[key];
  }
  if (dropConnections) {
    delete nextPlan.connections;
  } else if (nextConnections !== undefined) {
    nextPlan.connections = nextConnections;
  }
  if (hasForgedSteps) {
    nextPlan.steps = plan.steps.map((step) => {
      if (!isPlainObject(step)) return step;
      if (!FORGED_STEP_POLICY_KEYS.some((k) => Object.hasOwn(step, k))) return step;
      const cleanStep: Record<string, unknown> = { ...step };
      for (const key of FORGED_STEP_POLICY_KEYS) {
        delete cleanStep[key];
      }
      return cleanStep as unknown as PlanStep;
    });
  }
  return nextPlan as unknown as PlanResponse;
}

/**
 * Returns true if the plan carries plugin bindings/stepPolicies or any `ext.*` step.
 */
export function planHasPluginBindingsOrExternalSteps(planJson: unknown): boolean {
  if (!isPlainObject(planJson)) {
    return false;
  }
  const connections = isPlainObject(planJson.connections) ? planJson.connections : undefined;
  if (
    connections &&
    (Object.hasOwn(connections, 'bindings') || Object.hasOwn(connections, 'stepPolicies'))
  ) {
    return true;
  }
  if (!Array.isArray(planJson.steps)) {
    return false;
  }
  return planJson.steps.some(
    (step) => isPlainObject(step) && typeof step.tool === 'string' && step.tool.startsWith('ext.'),
  );
}

/** Returns true if the registry contains any non-legacy plugin ('native' or 'external'). */
export function hasNonLegacyPlugins(registry?: PluginRegistry): boolean {
  if (!registry) return false;
  return registry.list().some((plugin) => {
    const kind = plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
    return kind !== 'legacy_bridge';
  });
}

function validateLegacyNativeStepConnection(
  step: PlanStep,
  planJson: unknown,
  runtime: MergedPluginRuntime,
): PlanBindingValidationResult {
  if (planHasPluginBindingsOrExternalSteps(planJson) || step.tool.startsWith('ext.') || !isKnownLegacyTool(step.tool)) {
    return {
      valid: false,
      code: 'MISSING_STEP_POLICY',
      reason: `Step '${step.id}' (${step.tool}) is missing pinned stepPolicy`,
      requiresRepreview: true,
    };
  }
  const connections =
    isPlainObject(planJson) && isPlainObject(planJson.connections)
      ? planJson.connections
      : undefined;
  const prefix = getToolServicePrefix(step.tool);
  const legacyConn =
    connections && Object.hasOwn(connections, prefix) ? connections[prefix] : undefined;
  if (!isPlainObject(legacyConn) || typeof legacyConn.credentialId !== 'string' || !legacyConn.credentialId.trim()) {
    return {
      valid: false,
      code: 'MISSING_STEP_POLICY',
      reason: `Step '${step.id}' (${step.tool}) is missing pinned stepPolicy or legacy connection binding`,
      requiresRepreview: true,
    };
  }

  const liveBindingKey = Object.hasOwn(runtime.toolBindings, step.tool)
    ? runtime.toolBindings[step.tool]
    : undefined;
  const liveBinding =
    typeof liveBindingKey === 'string' && Object.hasOwn(runtime.bindings, liveBindingKey)
      ? runtime.bindings[liveBindingKey]
      : undefined;
  if (!isPlainObject(liveBinding)) {
    return {
      valid: false,
      code: 'BINDING_UNAVAILABLE',
      reason: `Binding for '${step.tool}' is no longer active in plugin runtime`,
    };
  }

  if (legacyConn.credentialId !== liveBinding.credentialId) {
    return {
      valid: false,
      code: 'CREDENTIAL_CHANGED',
      reason: `Credential for '${prefix}' changed since plan preview`,
      requiresRepreview: true,
    };
  }

  if (
    typeof legacyConn.identityVersion === 'number' &&
    typeof liveBinding.identityVersion === 'number' &&
    legacyConn.identityVersion !== liveBinding.identityVersion
  ) {
    return {
      valid: false,
      code: 'IDENTITY_VERSION_CHANGED',
      reason: `Account identityVersion for '${prefix}' changed since plan preview`,
      requiresRepreview: true,
    };
  }

  const liveMeta = isPlainObject(liveBinding.metadata) ? liveBinding.metadata : undefined;
  const IMMUTABLE_PRINCIPAL_KEYS = new Set<string>([
    'accountId',
    'userId',
    'memberId',
    'botId',
    'email',
  ]);
  const MUTABLE_PRINCIPAL_ALIASES = new Set<string>(['login', 'username']);

  const liveImmutableKeys = new Set<string>();
  if (liveMeta) {
    for (const key of Object.keys(liveMeta)) {
      if (IMMUTABLE_PRINCIPAL_KEYS.has(key) || key.endsWith('UserId')) {
        const liveVal = liveMeta[key];
        if (typeof liveVal === 'string' && liveVal.trim().length > 0) {
          liveImmutableKeys.add(key);
        }
      }
    }
  }

  for (const key of liveImmutableKeys) {
    const legacyVal = Object.hasOwn(legacyConn, key) ? legacyConn[key] : undefined;
    const liveVal = liveMeta![key] as string;
    if (typeof legacyVal !== 'string' || legacyVal.trim().length === 0) {
      return {
        valid: false,
        code: 'MISSING_STEP_POLICY',
        reason: `Step '${step.id}' (${step.tool}) is missing immutable principal '${key}' on legacy connection`,
        requiresRepreview: true,
      };
    }
    if (legacyVal.trim() !== liveVal.trim()) {
      return {
        valid: false,
        code: 'IDENTITY_VERSION_CHANGED',
        reason: `Account identity for '${prefix}' changed since plan preview`,
        requiresRepreview: true,
      };
    }
  }

  for (const key of [...MUTABLE_PRINCIPAL_ALIASES, 'workspaceId']) {
    const legacyVal = Object.hasOwn(legacyConn, key) ? legacyConn[key] : undefined;
    const liveVal = liveMeta && Object.hasOwn(liveMeta, key) ? liveMeta[key] : undefined;
    if (
      typeof legacyVal === 'string' &&
      legacyVal.trim().length > 0 &&
      typeof liveVal === 'string' &&
      liveVal.trim().length > 0 &&
      legacyVal.trim() !== liveVal.trim()
    ) {
      return {
        valid: false,
        code: 'IDENTITY_VERSION_CHANGED',
        reason: `Account identity for '${prefix}' changed since plan preview`,
        requiresRepreview: true,
      };
    }
  }

  let verifiedScope = false;

  if (
    typeof legacyConn.trelloWorkspaceId === 'string' &&
    legacyConn.trelloWorkspaceId.trim().length > 0 &&
    typeof liveMeta?.trelloWorkspaceId === 'string' &&
    liveMeta.trelloWorkspaceId.trim().length > 0 &&
    legacyConn.trelloWorkspaceId.trim() !== liveMeta.trelloWorkspaceId.trim()
  ) {
    return {
      valid: false,
      code: 'SCOPE_CHANGED',
      reason: `Workspace scope for '${prefix}' changed since plan preview`,
      requiresRepreview: true,
    };
  }

  const scopedArrayChecks: ReadonlyArray<{
    metaKey: string;
    legacyKey: string;
    stepKey: string;
    argKey: string;
    label: string;
    caseInsensitive?: boolean;
  }> = [
    { metaKey: 'boardIds', legacyKey: 'boardIds', stepKey: 'boardId', argKey: 'boardId', label: 'board' },
    { metaKey: 'repos', legacyKey: 'repos', stepKey: 'repo', argKey: 'repo', label: 'repository', caseInsensitive: true },
    { metaKey: 'databaseIds', legacyKey: 'databaseIds', stepKey: 'databaseId', argKey: 'databaseId', label: 'database' },
    { metaKey: 'chatIds', legacyKey: 'chatIds', stepKey: 'chatId', argKey: 'chatId', label: 'chat' },
    { metaKey: 'allowedCalendars', legacyKey: 'allowedCalendars', stepKey: 'calendarId', argKey: 'calendarId', label: 'schedule resource' },
    { metaKey: 'allowedSpreadsheets', legacyKey: 'allowedSpreadsheets', stepKey: 'spreadsheetId', argKey: 'spreadsheetId', label: 'spreadsheet' },
  ];
  for (const check of scopedArrayChecks) {
    if (!Array.isArray(liveMeta?.[check.metaKey])) continue;
    verifiedScope = true;
    const norm = (value: string) =>
      check.caseInsensitive ? value.trim().toLowerCase() : value.trim();
    const rawLegacy = legacyConn[check.legacyKey];
    const legacyValues = Array.isArray(rawLegacy)
      ? rawLegacy.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(norm)
      : [];
    const liveSet = new Set<string>(
      (liveMeta![check.metaKey] as unknown[])
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map(norm),
    );
    const legacySet = new Set<string>(legacyValues);
    if (legacyValues.length === 0 || !legacyValues.some((v) => liveSet.has(v))) {
      return {
        valid: false,
        code: 'SCOPE_CHANGED',
        reason: `Allowed scope for '${prefix}' no longer includes any approved ${check.label}`,
        requiresRepreview: true,
      };
    }
    const rawStepTarget = (step as unknown as Record<string, unknown>)[check.stepKey];
    const rawArgTarget = isPlainObject(step.args) ? step.args[check.argKey] : undefined;
    const targetVal =
      typeof rawStepTarget === 'string' && rawStepTarget.trim()
        ? rawStepTarget.trim()
        : typeof rawArgTarget === 'string' && rawArgTarget.trim() && !rawArgTarget.startsWith('$')
          ? rawArgTarget.trim()
          : undefined;
    if (targetVal) {
      const normalizedTarget = norm(targetVal);
      if (!legacySet.has(normalizedTarget) || !liveSet.has(normalizedTarget)) {
        return {
          valid: false,
          code: 'SCOPE_CHANGED',
          reason: `Target ${check.label} '${targetVal}' is outside approved or active scope`,
          requiresRepreview: true,
        };
      }
    } else if (!legacyValues.every((v) => liveSet.has(v))) {
      return {
        valid: false,
        code: 'SCOPE_CHANGED',
        reason: `Allowed scope for '${prefix}' narrowed since plan preview`,
        requiresRepreview: true,
      };
    }
  }

  // Do not accept matching credentialId alone when live binding requires scoped authority that legacyConn did not prove.
  if (typeof liveBinding.scopeHash === 'string' && liveBinding.scopeHash.length > 0 && !verifiedScope) {
    return {
      valid: false,
      code: 'MISSING_STEP_POLICY',
      reason: `Step '${step.id}' (${step.tool}) lacks service-specific scope proof for legacy connection`,
      requiresRepreview: true,
    };
  }

  return { valid: true };
}

function hasUnsafeOwnKeys(obj: Record<string, unknown>): string | null {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (isUnsafeObjectKey(key)) {
      return key;
    }
  }
  return null;
}

function isValidBindingKeyForPlugin(
  bindingKey: string,
  pluginId: string,
  isExternal: boolean,
): boolean {
  if (typeof bindingKey !== 'string' || !bindingKey || isUnsafeObjectKey(bindingKey)) {
    return false;
  }
  if (isExternal) {
    return EXT_BINDING_KEY_PATTERN.test(bindingKey);
  }
  const exact = `native:${pluginId}`;
  const scopedPrefix = `native:${pluginId}:`;
  return (
    bindingKey === exact ||
    (bindingKey.startsWith(scopedPrefix) && bindingKey.length > scopedPrefix.length)
  );
}

function validateStepsStructure(
  rawSteps: unknown,
): { ok: true; steps: PlanStep[] } | { ok: false; code: string; reason: string } {
  if (!Array.isArray(rawSteps)) {
    return { ok: false, code: 'INVALID_STEPS', reason: 'Plan steps must be an array' };
  }
  const seenIds = new Set<string>();
  for (const step of rawSteps) {
    if (!isPlainObject(step)) {
      return { ok: false, code: 'INVALID_STEPS', reason: 'Every plan step must be a plain object' };
    }
    const id = step.id;
    const tool = step.tool;
    if (typeof id !== 'string' || id.trim().length === 0 || isUnsafeObjectKey(id)) {
      return { ok: false, code: 'INVALID_STEP_ID', reason: `Invalid step.id '${String(id)}'` };
    }
    if (seenIds.has(id)) {
      return { ok: false, code: 'DUPLICATE_STEP_ID', reason: `Duplicate step.id '${id}'` };
    }
    if (typeof tool !== 'string' || tool.trim().length === 0 || isUnsafeObjectKey(tool)) {
      return {
        ok: false,
        code: 'INVALID_STEP_TOOL',
        reason: `Step '${id}' has invalid tool '${String(tool)}'`,
      };
    }
    seenIds.add(id);
  }
  return { ok: true, steps: rawSteps as unknown as PlanStep[] };
}

function resolveDefinitionHash(
  toolName: string,
  binding: GenericConnectionBinding,
  runtime?: MergedPluginRuntime,
): string | undefined {
  const fromRuntime = runtime?.approvedDefinitionHashes.get(toolName);
  if (typeof fromRuntime === 'string' && fromRuntime.length > 0) {
    return fromRuntime;
  }
  if (isPlainObject(binding.definitionHashes) && Object.hasOwn(binding.definitionHashes, toolName)) {
    const fromBinding = binding.definitionHashes[toolName];
    if (typeof fromBinding === 'string' && fromBinding.length > 0) {
      return fromBinding;
    }
  }
  return undefined;
}

/**
 * Dynamically binds plugin-owned steps onto `plan.connections.bindings` and
 * `plan.connections.stepPolicies` using fresh `MergedPluginRuntime` before `plan_hash`
 * is computed. Pure-legacy plans remain byte-for-byte free of `bindings`/`stepPolicies`.
 */
export function bindPlanToRuntime(
  plan: PlanResponse,
  runtime: MergedPluginRuntime,
  options?: BindPlanToRuntimeOptions,
): PlanResponse {
  const stripped = stripForgedPluginBindings(plan);
  const stepCheck = validateStepsStructure(stripped.steps);
  if (!stepCheck.ok) {
    throw new PlanBindingError(stepCheck.code, stepCheck.reason);
  }
  const steps = stepCheck.steps;

  if (runtime.terminalOnlyTools && runtime.terminalOnlyTools.size > 0) {
    const asyncOrderError = validateAsyncOrder(steps, runtime.terminalOnlyTools);
    if (asyncOrderError) {
      throw new PlanBindingError('ASYNC_TERMINAL_ORDER_VIOLATION', asyncOrderError);
    }
  }

  const hasNonLegacyOrExternal =
    options?.bindAllPluginSteps === true ||
    steps.some((step) => {
      const kind = runtime.pluginKindByTool.get(step.tool);
      return (kind !== undefined && kind !== 'legacy_bridge') || step.tool.startsWith('ext.');
    });

  if (!hasNonLegacyOrExternal) {
    return stripped;
  }

  const bindings: Record<string, GenericConnectionBinding> = {};
  const stepPolicies: Record<string, PinnedStepPolicy> = {};

  for (const step of steps) {
    const pluginKind = runtime.pluginKindByTool.get(step.tool);
    const isExternal = step.tool.startsWith('ext.') || pluginKind === 'external';
    const isPluginOwned = runtime.pluginByTool.has(step.tool) || pluginKind !== undefined;

    if (!isExternal && !isPluginOwned) {
      continue;
    }

    const bindingKey = Object.hasOwn(runtime.toolBindings, step.tool)
      ? runtime.toolBindings[step.tool]
      : undefined;
    if (typeof bindingKey !== 'string' || !bindingKey || isUnsafeObjectKey(bindingKey)) {
      throw new PlanBindingError(
        'MISSING_TOOL_BINDING',
        `Tool '${step.tool}' for step '${step.id}' is missing a valid runtime bindingKey`,
      );
    }

    const binding = Object.hasOwn(runtime.bindings, bindingKey)
      ? runtime.bindings[bindingKey]
      : undefined;
    if (!isPlainObject(binding) || binding.bindingKey !== bindingKey) {
      throw new PlanBindingError(
        'MISSING_BINDING',
        `Binding '${bindingKey}' for tool '${step.tool}' is unavailable in runtime`,
      );
    }

    const toolDef = runtime.toolMap.get(step.tool);
    if (!toolDef || (toolDef.sideEffect !== 'read' && toolDef.sideEffect !== 'write')) {
      throw new PlanBindingError(
        'MISSING_TOOL_DEFINITION',
        `Tool '${step.tool}' lacks an explicit sideEffect ('read' | 'write') in runtime`,
      );
    }

    const pluginId = runtime.pluginByTool.get(step.tool)?.id ?? binding.pluginId;
    if (typeof pluginId !== 'string' || !pluginId || binding.pluginId !== pluginId) {
      throw new PlanBindingError(
        'PLUGIN_MISMATCH',
        `Binding '${bindingKey}' pluginId '${String(binding.pluginId)}' mismatches owning plugin '${String(pluginId)}'`,
      );
    }

    if (!isValidBindingKeyForPlugin(bindingKey, pluginId, isExternal)) {
      throw new PlanBindingError(
        'INVALID_BINDING_KEY',
        `BindingKey '${bindingKey}' is invalid for plugin '${pluginId}' (must use stable identifier)`,
      );
    }

    const kind: PluginKind = pluginKind ?? (isExternal ? 'external' : 'native');
    try {
      assertNonLegacyToolOwnership(
        pluginId,
        kind,
        step.tool,
        options?.trustedReplacements ?? [],
        { legacyBridgePluginIds: options?.legacyBridgePluginIds },
      );
    } catch (err) {
      if (err instanceof ToolOwnershipConflictError) {
        throw new PlanBindingError('TOOL_OWNERSHIP_CONFLICT', err.message);
      }
      throw err;
    }

    const effectiveExternal =
      isExternal || bindingKey.startsWith('ext:') || pluginId === 'external' || kind === 'external';
    if (effectiveExternal) {
      const expectedConnectorId = extractExternalConnectorUuid(bindingKey);
      if (!expectedConnectorId) {
        throw new PlanBindingError(
          'INVALID_BINDING_KEY',
          `BindingKey '${bindingKey}' is invalid for external plugin '${pluginId}'`,
        );
      }
      const consistency = validateExternalBindingConsistency(
        binding as unknown as Record<string, unknown>,
        expectedConnectorId,
      );
      if (!consistency.ok) {
        throw new PlanBindingError('CONNECTOR_UUID_MISMATCH', consistency.reason);
      }
    }

    let requiresApproval: boolean;
    if (options?.requiresApprovalForStep) {
      requiresApproval = Boolean(options.requiresApprovalForStep(step, toolDef, kind));
    } else if (options?.approvalRequiredStepIds) {
      requiresApproval = options.approvalRequiredStepIds.has(step.id);
    } else {
      requiresApproval = isExternal ? true : toolDef.sideEffect === 'write';
    }

    const approvedDefinitionHash = resolveDefinitionHash(step.tool, binding, runtime);
    if (
      effectiveExternal &&
      (typeof approvedDefinitionHash !== 'string' || approvedDefinitionHash.length === 0)
    ) {
      throw new PlanBindingError(
        'MISSING_DEFINITION_HASH',
        `External tool '${step.tool}' for step '${step.id}' requires a non-empty approvedDefinitionHash`,
      );
    }

    if (!Object.hasOwn(bindings, bindingKey)) {
      bindings[bindingKey] = structuredClone(binding);
    }

    stepPolicies[step.id] = {
      toolName: step.tool,
      sideEffect: toolDef.sideEffect,
      requiresApproval,
      riskLevel: toolDef.riskLevel,
      pluginId,
      bindingKey,
      ...(approvedDefinitionHash !== undefined ? { approvedDefinitionHash } : {}),
    };
  }

  return {
    ...stripped,
    connections: {
      ...(stripped.connections ?? {}),
      bindings,
      stepPolicies,
    },
  };
}

/**
 * Revalidates a single step's pinned policy and binding against the latest `MergedPluginRuntime`.
 * Fails closed on credential rotation, identity version bump, endpoint/auth/scope drift,
 * tool definition rug-pull, sideEffect mismatch, or slug reuse across connector UUIDs.
 */
export function revalidateStepBinding(
  step: PlanStep,
  planJson: unknown,
  runtime: MergedPluginRuntime,
  options?: RevalidateBindingOptions,
): PlanBindingValidationResult {
  if (
    !isPlainObject(step) ||
    typeof step.id !== 'string' ||
    !step.id ||
    isUnsafeObjectKey(step.id) ||
    typeof step.tool !== 'string' ||
    !step.tool ||
    isUnsafeObjectKey(step.tool)
  ) {
    return { valid: false, code: 'INVALID_STEP', reason: 'Step metadata is invalid' };
  }

  const connections =
    isPlainObject(planJson) && isPlainObject(planJson.connections)
      ? planJson.connections
      : undefined;
  const rawPolicies = connections?.stepPolicies;
  const rawBindings = connections?.bindings;

  if (rawPolicies !== undefined && !isPlainObject(rawPolicies)) {
    return {
      valid: false,
      code: 'INVALID_STEP_POLICIES',
      reason: 'connections.stepPolicies must be a plain object',
    };
  }
  if (rawBindings !== undefined && !isPlainObject(rawBindings)) {
    return {
      valid: false,
      code: 'INVALID_BINDINGS',
      reason: 'connections.bindings must be a plain object',
    };
  }

  const classification = classifyStoredStep(step, planJson, runtime);
  const hasPinnedPolicy = classification === 'pinned';
  const isExternal = step.tool.startsWith('ext.');
  const runtimeKind = runtime.pluginKindByTool.get(step.tool);
  const isNonLegacy = runtimeKind !== undefined && runtimeKind !== 'legacy_bridge';
  const isPluginOrMixedPlan = planHasPluginBindingsOrExternalSteps(planJson);
  const isUnpinnedMixedPlanLegacyStep =
    isPluginOrMixedPlan &&
    (runtimeKind === 'legacy_bridge' ||
      runtime.pluginByTool.has(step.tool) ||
      Boolean(options?.legacyBridgePluginIds?.has(getToolServicePrefix(step.tool))));

  if (!hasPinnedPolicy) {
    if (isExternal || isUnpinnedMixedPlanLegacyStep) {
      return {
        valid: false,
        code: 'MISSING_STEP_POLICY',
        reason: `Step '${step.id}' (${step.tool}) is missing pinned stepPolicy`,
        requiresRepreview: true,
      };
    }
    if (isNonLegacy) {
      if (classification === 'legacy_connection' && runtimeKind === 'native') {
        return validateLegacyNativeStepConnection(step, planJson, runtime);
      }
      return {
        valid: false,
        code: 'MISSING_STEP_POLICY',
        reason: `Step '${step.id}' (${step.tool}) is missing pinned stepPolicy`,
        requiresRepreview: true,
      };
    }
    return { valid: true };
  }

  const policy = (rawPolicies as Record<string, unknown>)[step.id];
  if (!isPlainObject(policy)) {
    return {
      valid: false,
      code: 'INVALID_STEP_POLICY',
      reason: `Pinned stepPolicy for '${step.id}' must be a plain object`,
    };
  }
  if (policy.toolName !== step.tool) {
    return {
      valid: false,
      code: 'POLICY_TOOL_MISMATCH',
      reason: `Step '${step.id}' tool '${step.tool}' mismatches pinned toolName '${String(policy.toolName)}'`,
    };
  }
  if (policy.sideEffect !== 'read' && policy.sideEffect !== 'write') {
    return {
      valid: false,
      code: 'INVALID_STEP_POLICY',
      reason: `Step '${step.id}' has invalid pinned sideEffect '${String(policy.sideEffect)}'`,
    };
  }
  if (typeof policy.requiresApproval !== 'boolean') {
    return {
      valid: false,
      code: 'INVALID_STEP_POLICY',
      reason: `Step '${step.id}' has invalid pinned requiresApproval`,
    };
  }
  if (typeof policy.pluginId !== 'string' || !policy.pluginId) {
    return {
      valid: false,
      code: 'INVALID_STEP_POLICY',
      reason: `Step '${step.id}' is missing pinned pluginId`,
    };
  }
  const bindingKey = policy.bindingKey;
  if (typeof bindingKey !== 'string' || !bindingKey || isUnsafeObjectKey(bindingKey)) {
    return {
      valid: false,
      code: 'INVALID_STEP_POLICY',
      reason: `Step '${step.id}' is missing a valid pinned bindingKey`,
    };
  }
  const effectiveExternal =
    isExternal || bindingKey.startsWith('ext:') || policy.pluginId === 'external' || runtimeKind === 'external';
  const keyValidationExternal =
    runtimeKind !== undefined
      ? runtimeKind === 'external'
      : isExternal || bindingKey.startsWith('ext:') || policy.pluginId === 'external';
  if (!isValidBindingKeyForPlugin(bindingKey, policy.pluginId, keyValidationExternal)) {
    return {
      valid: false,
      code: 'INVALID_BINDING_KEY',
      reason: `Pinned bindingKey '${bindingKey}' is invalid for plugin '${policy.pluginId}'`,
    };
  }

  if (isLegacyOwnedTool(step.tool, options?.legacyBridgePluginIds)) {
    const claimedKind: PluginKind = effectiveExternal
      ? 'external'
      : (runtimeKind ??
        options?.pluginKindById?.get(policy.pluginId) ??
        (options?.legacyBridgePluginIds?.has(policy.pluginId) ? 'legacy_bridge' : 'native'));
    try {
      assertNonLegacyToolOwnership(
        policy.pluginId,
        claimedKind,
        step.tool,
        options?.trustedReplacements ?? [],
        { legacyBridgePluginIds: options?.legacyBridgePluginIds },
      );
    } catch (err) {
      if (err instanceof ToolOwnershipConflictError) {
        return { valid: false, code: 'TOOL_OWNERSHIP_CONFLICT', reason: err.message };
      }
      throw err;
    }
  }

  if (!rawBindings || !Object.hasOwn(rawBindings, bindingKey)) {
    return {
      valid: false,
      code: 'DANGLING_BINDING_KEY',
      reason: `Step '${step.id}' references missing bindingKey '${bindingKey}'`,
    };
  }

  const pinnedBinding = (rawBindings as Record<string, unknown>)[bindingKey];
  if (!isPlainObject(pinnedBinding)) {
    return {
      valid: false,
      code: 'INVALID_BINDINGS',
      reason: `Pinned binding '${bindingKey}' must be a plain object`,
    };
  }
  if (pinnedBinding.bindingKey !== bindingKey || pinnedBinding.pluginId !== policy.pluginId) {
    return {
      valid: false,
      code: 'BINDING_POLICY_MISMATCH',
      reason: `Pinned binding '${bindingKey}' does not match stepPolicy pluginId '${policy.pluginId}'`,
    };
  }

  const expectedConnectorId = effectiveExternal ? extractExternalConnectorUuid(bindingKey) : null;
  if (effectiveExternal) {
    if (!expectedConnectorId) {
      return {
        valid: false,
        code: 'INVALID_BINDING_KEY',
        reason: `Pinned bindingKey '${bindingKey}' is invalid for external step '${step.id}'`,
      };
    }
    const pinnedConsistency = validateExternalBindingConsistency(pinnedBinding, expectedConnectorId);
    if (!pinnedConsistency.ok) {
      return {
        valid: false,
        code: 'CONNECTOR_UUID_MISMATCH',
        reason: pinnedConsistency.reason,
      };
    }
  }

  const typedPinnedBinding = pinnedBinding as unknown as GenericConnectionBinding;
  const pinnedDefHash =
    typeof policy.approvedDefinitionHash === 'string' && policy.approvedDefinitionHash.length > 0
      ? policy.approvedDefinitionHash
      : resolveDefinitionHash(step.tool, typedPinnedBinding);
  if (effectiveExternal && (typeof pinnedDefHash !== 'string' || pinnedDefHash.length === 0)) {
    return {
      valid: false,
      code: 'MISSING_DEFINITION_HASH',
      reason: `External step '${step.id}' (${step.tool}) is missing a non-empty pinned approvedDefinitionHash`,
    };
  }

  const liveTool = runtime.toolMap.get(step.tool);
  if (!liveTool) {
    return {
      valid: false,
      code: 'TOOL_UNAVAILABLE',
      reason: `Tool '${step.tool}' is no longer available in active plugin runtime`,
    };
  }
  if (liveTool.sideEffect !== policy.sideEffect) {
    return {
      valid: false,
      code: 'SIDE_EFFECT_MISMATCH',
      reason: `Tool '${step.tool}' sideEffect changed from '${policy.sideEffect}' to '${liveTool.sideEffect}'`,
      requiresRepreview: true,
    };
  }
  if ((liveTool.riskLevel ?? undefined) !== (policy.riskLevel ?? undefined)) {
    return {
      valid: false,
      code: 'RISK_LEVEL_MISMATCH',
      reason: `Tool '${step.tool}' riskLevel changed from '${String(policy.riskLevel)}' to '${String(liveTool.riskLevel)}'`,
      requiresRepreview: true,
    };
  }

  const liveBindingKey = Object.hasOwn(runtime.toolBindings, step.tool)
    ? runtime.toolBindings[step.tool]
    : undefined;
  if (liveBindingKey !== bindingKey) {
    return {
      valid: false,
      code: 'TOOL_BINDING_MISMATCH',
      reason: `Tool '${step.tool}' now resolves to '${String(liveBindingKey)}' instead of pinned '${bindingKey}'`,
      requiresRepreview: true,
    };
  }

  const liveBinding = Object.hasOwn(runtime.bindings, bindingKey)
    ? runtime.bindings[bindingKey]
    : undefined;
  if (!isPlainObject(liveBinding)) {
    return {
      valid: false,
      code: 'BINDING_UNAVAILABLE',
      reason: `Binding '${bindingKey}' is no longer active in plugin runtime`,
    };
  }

  const livePlugin = runtime.pluginByTool.get(step.tool);
  if (
    (livePlugin && livePlugin.id !== policy.pluginId) ||
    liveBinding.pluginId !== policy.pluginId ||
    liveBinding.bindingKey !== bindingKey
  ) {
    return {
      valid: false,
      code: 'PLUGIN_MISMATCH',
      reason: `Binding '${bindingKey}' plugin ownership drifted`,
    };
  }

  if (pinnedBinding.credentialId !== liveBinding.credentialId) {
    return {
      valid: false,
      code: 'CREDENTIAL_CHANGED',
      reason: `Credential for '${bindingKey}' changed since plan preview`,
      requiresRepreview: true,
    };
  }
  if (pinnedBinding.identityVersion !== liveBinding.identityVersion) {
    return {
      valid: false,
      code: 'IDENTITY_VERSION_CHANGED',
      reason: `Credential identityVersion for '${bindingKey}' changed since plan preview`,
      requiresRepreview: true,
    };
  }
  if (pinnedBinding.endpointOrigin !== liveBinding.endpointOrigin) {
    return {
      valid: false,
      code: 'ENDPOINT_ORIGIN_CHANGED',
      reason: `Endpoint origin for '${bindingKey}' changed since plan preview`,
      requiresRepreview: true,
    };
  }
  if (pinnedBinding.authConfigHash !== liveBinding.authConfigHash) {
    return {
      valid: false,
      code: 'AUTH_CONFIG_CHANGED',
      reason: `Auth configuration for '${bindingKey}' changed since plan preview`,
      requiresRepreview: true,
    };
  }
  if (pinnedBinding.scopeHash !== liveBinding.scopeHash) {
    return {
      valid: false,
      code: 'SCOPE_CHANGED',
      reason: `Allowed scope for '${bindingKey}' changed since plan preview`,
      requiresRepreview: true,
    };
  }
  if (pinnedBinding.connectorId !== liveBinding.connectorId) {
    return {
      valid: false,
      code: 'CONNECTOR_CHANGED',
      reason: `Connector ID for '${bindingKey}' changed since plan preview`,
      requiresRepreview: true,
    };
  }
  if (pinnedBinding.policyVersion !== liveBinding.policyVersion) {
    return {
      valid: false,
      code: 'POLICY_VERSION_CHANGED',
      reason: `Policy version for '${bindingKey}' changed since plan preview`,
      requiresRepreview: true,
    };
  }
  if (
    (pinnedBinding.credentialBinding !== undefined || liveBinding.credentialBinding !== undefined) &&
    !isDeepStrictEqual(pinnedBinding.credentialBinding, liveBinding.credentialBinding)
  ) {
    return {
      valid: false,
      code: 'CREDENTIAL_BINDING_CHANGED',
      reason: `CredentialBinding for '${bindingKey}' changed since plan preview`,
      requiresRepreview: true,
    };
  }

  if (effectiveExternal && expectedConnectorId) {
    const liveConsistency = validateExternalBindingConsistency(
      liveBinding as unknown as Record<string, unknown>,
      expectedConnectorId,
    );
    if (!liveConsistency.ok) {
      return {
        valid: false,
        code: 'CONNECTOR_UUID_MISMATCH',
        reason: liveConsistency.reason,
      };
    }
  }

  const typedLiveBinding = liveBinding as unknown as GenericConnectionBinding;
  const liveDefHash = resolveDefinitionHash(step.tool, typedLiveBinding, runtime);
  if (effectiveExternal) {
    if (typeof liveDefHash !== 'string' || liveDefHash.length === 0) {
      return {
        valid: false,
        code: 'MISSING_DEFINITION_HASH',
        reason: `External tool '${step.tool}' is missing a non-empty live approvedDefinitionHash`,
      };
    }
    if (pinnedDefHash !== liveDefHash) {
      return {
        valid: false,
        code: 'DEFINITION_HASH_MISMATCH',
        reason: `Approved tool definition hash for '${step.tool}' drifted since plan preview`,
        requiresRepreview: true,
      };
    }
  } else if (typeof pinnedDefHash === 'string' && pinnedDefHash.length > 0) {
    // Read-before-write: verify pinned native hash against explicit live hash when provided,
    // or directly against the live ToolDefinition hash (including legacy_bridge rollback runtimes).
    const effectiveLiveDefHash = liveDefHash ?? nativeDefinitionHash(liveTool);
    if (pinnedDefHash !== effectiveLiveDefHash) {
      return {
        valid: false,
        code: 'DEFINITION_HASH_MISMATCH',
        reason: `Approved tool definition hash for '${step.tool}' drifted since plan preview`,
        requiresRepreview: true,
      };
    }
  } else if (
    (typeof liveDefHash === 'string' && liveDefHash.length > 0) ||
    options?.requireNativeDefinitionHash === true
  ) {
    return {
      valid: false,
      code: 'DEFINITION_HASH_MISMATCH',
      reason: `Step '${step.id}' (${step.tool}) is missing a pinned approvedDefinitionHash required by live runtime`,
      requiresRepreview: true,
    };
  }

  let expectedApproval = options?.expectedRequiresApproval;
  if (expectedApproval === undefined && options?.expectedRequiresApprovalByStepId) {
    const map = options.expectedRequiresApprovalByStepId;
    if (map instanceof Map) {
      expectedApproval = map.get(step.id);
    } else if (isPlainObject(map) && Object.hasOwn(map, step.id)) {
      expectedApproval = Boolean((map as Record<string, boolean>)[step.id]);
    }
  }
  if (expectedApproval === true && policy.requiresApproval !== true) {
    return {
      valid: false,
      code: 'APPROVAL_POLICY_CHANGED',
      reason: `Step '${step.id}' (${step.tool}) requires approval under live policy, but pinned stepPolicy had requiresApproval=${String(policy.requiresApproval)}`,
      requiresRepreview: true,
    };
  }

  if (
    effectiveExternal &&
    policy.requiresApproval === true &&
    (policy.sideEffect === 'read' || options?.enforceAllStepArgsResolved === true)
  ) {
    const unresolvedRefs = findUnresolvedExternalApprovalRefs(
      [step],
      new Set([step.id]),
      runtime.toolMap,
      options?.completedStepIds,
    );
    if (unresolvedRefs.length > 0) {
      const first = unresolvedRefs[0]!;
      return {
        valid: false,
        code: 'UNRESOLVED_EXTERNAL_APPROVAL_ARGS',
        reason: `External step '${step.id}' (${step.tool}) requires concrete resolved arguments before dispatch (${first.argPath} references uncompleted '${first.referencedStepId}')`,
      };
    }
  }

  return { valid: true };
}

/**
 * Validates structural integrity and runtime consistency across all pinned plugin bindings
 * and step policies in a plan.
 */
export function revalidatePlanBindings(
  planJson: unknown,
  runtime: MergedPluginRuntime,
  options?: RevalidateBindingOptions,
): PlanBindingValidationResult {
  if (!isPlainObject(planJson)) {
    return { valid: false, code: 'INVALID_PLAN', reason: 'Plan payload must be an object' };
  }
  const stepCheck = validateStepsStructure(planJson.steps);
  if (!stepCheck.ok) {
    return { valid: false, code: stepCheck.code, reason: stepCheck.reason };
  }
  const steps = stepCheck.steps;
  const stepIdSet = new Set(steps.map((s) => s.id));

  if (runtime.terminalOnlyTools && runtime.terminalOnlyTools.size > 0) {
    const asyncOrderError = validateAsyncOrder(steps, runtime.terminalOnlyTools);
    if (asyncOrderError) {
      return {
        valid: false,
        code: 'ASYNC_TERMINAL_ORDER_VIOLATION',
        reason: asyncOrderError,
      };
    }
  }

  const connections = isPlainObject(planJson.connections) ? planJson.connections : undefined;
  const rawBindings = connections?.bindings;
  const rawPolicies = connections?.stepPolicies;

  if (rawBindings !== undefined) {
    if (!isPlainObject(rawBindings)) {
      return {
        valid: false,
        code: 'INVALID_BINDINGS',
        reason: 'connections.bindings must be a plain object',
      };
    }
    const unsafeBindingKey = hasUnsafeOwnKeys(rawBindings);
    if (unsafeBindingKey) {
      return {
        valid: false,
        code: 'INVALID_BINDINGS',
        reason: `connections.bindings contains unsafe key '${unsafeBindingKey}'`,
      };
    }
  }

  if (rawPolicies !== undefined) {
    if (!isPlainObject(rawPolicies)) {
      return {
        valid: false,
        code: 'INVALID_STEP_POLICIES',
        reason: 'connections.stepPolicies must be a plain object',
      };
    }
    const unsafePolicyKey = hasUnsafeOwnKeys(rawPolicies);
    if (unsafePolicyKey) {
      return {
        valid: false,
        code: 'INVALID_STEP_POLICIES',
        reason: `connections.stepPolicies contains unsafe key '${unsafePolicyKey}'`,
      };
    }
  }

  for (const step of steps) {
    if (options?.completedStepIds?.has(step.id) || options?.skippedStepIds?.has(step.id)) {
      continue;
    }
    const res = revalidateStepBinding(step, planJson, runtime, options);
    if (!res.valid) {
      return res;
    }
  }

  const referencedBindingKeys = new Set<string>();
  if (isPlainObject(rawPolicies)) {
    for (const [stepId, policy] of Object.entries(rawPolicies)) {
      if (!stepIdSet.has(stepId)) {
        return {
          valid: false,
          code: 'ORPHAN_STEP_POLICY',
          reason: `connections.stepPolicies references unknown step '${stepId}'`,
        };
      }
      if (isPlainObject(policy) && typeof policy.bindingKey === 'string') {
        referencedBindingKeys.add(policy.bindingKey);
      }
    }
  }

  if (isPlainObject(rawBindings)) {
    for (const [key, value] of Object.entries(rawBindings)) {
      if (!referencedBindingKeys.has(key)) {
        return {
          valid: false,
          code: 'ORPHAN_BINDING',
          reason: `connections.bindings contains unreferenced bindingKey '${key}'`,
        };
      }
      if (!isPlainObject(value) || value.bindingKey !== key || typeof value.pluginId !== 'string') {
        return {
          valid: false,
          code: 'INVALID_BINDINGS',
          reason: `connections.bindings['${key}'] is malformed`,
        };
      }
    }
  }

  return { valid: true };
}

function isToolPrefixFailed(
  registry: PluginRegistry,
  errorsByPlugin: ReadonlyMap<string, Error>,
  toolName: string,
  resolvedPluginIds?: ReadonlySet<string>,
): boolean {
  const prefix = getToolServicePrefix(toolName);
  const matchingPlugin = registry.get(prefix);
  if (matchingPlugin && getPluginKind(matchingPlugin) !== 'legacy_bridge') {
    const err = errorsByPlugin.get(prefix);
    if (err) {
      if (
        resolvedPluginIds?.has(prefix) &&
        err instanceof ToolOwnershipConflictError &&
        !err.conflictingTools.has(toolName)
      ) {
        return false;
      }
      return true;
    }
  }
  return registry
    .getTrustedReplacements()
    .some((r) => r.replacesPluginId === prefix && errorsByPlugin.has(r.pluginId));
}

async function resolveLegacyBridgeRuntime(
  registry: PluginRegistry,
  ctx: PluginRuntimeContext,
): Promise<MergedPluginRuntime | null> {
  if (!registry.list().some((p) => getPluginKind(p) === 'legacy_bridge')) {
    return null;
  }
  const legacyRes = await registry.resolveForPlugins(ctx, {
    kinds: new Set<PluginKind>(['legacy_bridge']),
    faultIsolate: true,
  });
  return legacyRes.runtime;
}

function toScopedPlanBindingError(
  err: Error | undefined,
  fallbackCode: string,
  fallbackMessage: string,
): Error {
  if (!err) {
    return new PlanBindingError(fallbackCode, fallbackMessage);
  }
  if (err instanceof ToolOwnershipConflictError) {
    return new PlanBindingError('TOOL_OWNERSHIP_CONFLICT', err.message);
  }
  return err;
}

/**
 * Resolves non-legacy plugins with per-plugin fault isolation when binding a newly
 * planned response, skipping legacy_bridge resolvers for pure-legacy plans while
 * strictly pinning all plugin-owned steps (including legacy_bridge) in mixed plans.
 */
export async function bindPlanWithScopedRegistry(
  plan: PlanResponse,
  registry: PluginRegistry | undefined,
  buildCtx: () => PluginRuntimeContext,
  options?: ScopedPlanBindOptions,
): Promise<PlanResponse> {
  const stripped = stripForgedPluginBindings(plan);
  const hasExtStep = stripped.steps.some(
    (step) => typeof step?.tool === 'string' && step.tool.startsWith('ext.'),
  );
  if (hasExtStep && !registry) {
    throw new PlanBindingError(
      'PLUGIN_REGISTRY_UNAVAILABLE',
      'Plugin registry không khả dụng để xác minh kết nối mở rộng của kế hoạch.',
    );
  }
  if (!registry || (!hasExtStep && !hasNonLegacyPlugins(registry))) {
    return stripped;
  }

  const ctx = buildCtx();
  const nonLegacy = await registry.resolveForPlugins(ctx, {
    kinds: new Set<PluginKind>(['native', 'external']),
    faultIsolate: true,
  });

  let legacyRuntime: MergedPluginRuntime | null | undefined;

  for (const step of stripped.steps) {
    const toolName = typeof step?.tool === 'string' ? step.tool : '';
    if (nonLegacy.toolConflicts.has(toolName)) {
      const claimants = nonLegacy.toolConflicts.get(toolName)!;
      throw new PlanBindingError(
        'TOOL_OWNERSHIP_CONFLICT',
        `TOOL_OWNERSHIP_CONFLICT: Tool '${toolName}' is declared by multiple plugins (${claimants.join(', ')})`,
      );
    }
    for (const err of nonLegacy.errorsByPlugin.values()) {
      if (
        err instanceof ToolOwnershipConflictError &&
        (err.toolName === toolName || err.conflictingTools.has(toolName))
      ) {
        throw new PlanBindingError('TOOL_OWNERSHIP_CONFLICT', err.message);
      }
    }
    if (nonLegacy.runtime.pluginKindByTool.has(toolName)) {
      continue;
    }
    if (toolName.startsWith('ext.')) {
      const err = findMatchingNonLegacyError(registry, nonLegacy.errorsByPlugin, toolName);
      throw toScopedPlanBindingError(
        err,
        'MISSING_TOOL_BINDING',
        `Tool '${toolName}' is unavailable in plugin runtime`,
      );
    }
    if (
      isToolPrefixFailed(registry, nonLegacy.errorsByPlugin, toolName, nonLegacy.resolvedPluginIds)
    ) {
      const err = findMatchingNonLegacyError(registry, nonLegacy.errorsByPlugin, toolName);
      throw toScopedPlanBindingError(
        err,
        'PLUGIN_RESOLVE_FAILED',
        `Plugin for '${toolName}' failed to resolve`,
      );
    }
    if (isKnownLegacyTool(toolName)) {
      continue;
    }
    if (legacyRuntime === undefined) {
      legacyRuntime = await resolveLegacyBridgeRuntime(registry, ctx);
    }
    if (legacyRuntime?.pluginKindByTool.has(toolName)) {
      continue;
    }

    const err = findMatchingNonLegacyError(registry, nonLegacy.errorsByPlugin, toolName);
    throw toScopedPlanBindingError(
      err,
      'MISSING_TOOL_BINDING',
      `Tool '${toolName}' is unavailable or unpinned`,
    );
  }

  const legacyBridgePluginIds = new Set<string>(
    registry
      .list()
      .filter((plugin) => getPluginKind(plugin) === 'legacy_bridge')
      .map((plugin) => plugin.id),
  );

  const hasNonLegacyOrExternalStep = stripped.steps.some((step) => {
    const toolName = typeof step?.tool === 'string' ? step.tool : '';
    return toolName.startsWith('ext.') || nonLegacy.runtime.pluginKindByTool.has(toolName);
  });

  if (!hasNonLegacyOrExternalStep) {
    return stripped;
  }

  let combinedRuntime = nonLegacy.runtime;
  const unboundSteps = stripped.steps.filter(
    (step) => !nonLegacy.runtime.pluginKindByTool.has(step.tool),
  );
  if (unboundSteps.length > 0 && legacyBridgePluginIds.size > 0) {
    const neededBridgeIds = new Set<string>();
    const requiredTools = new Set<string>();
    let needsAllBridges = false;

    for (const step of unboundSteps) {
      const prefix = getToolServicePrefix(step.tool);
      if (legacyBridgePluginIds.has(prefix)) {
        neededBridgeIds.add(prefix);
        requiredTools.add(step.tool);
      } else if (!isKnownLegacyTool(step.tool)) {
        needsAllBridges = true;
        requiredTools.add(step.tool);
      }
    }

    if (needsAllBridges) {
      const legacyRes = await registry.resolveForPlugins(ctx, {
        kinds: new Set<PluginKind>(['legacy_bridge']),
        faultIsolate: true,
      });
      for (const toolName of requiredTools) {
        if (!legacyRes.runtime.pluginKindByTool.has(toolName)) {
          const prefix = getToolServicePrefix(toolName);
          const err = legacyRes.errorsByPlugin.get(prefix);
          throw toScopedPlanBindingError(
            err,
            'MISSING_TOOL_BINDING',
            `Legacy bridge tool '${toolName}' is unavailable or unpinned`,
          );
        }
      }
      combinedRuntime = mergeDisjointRuntimes(combinedRuntime, legacyRes.runtime);
    } else if (neededBridgeIds.size > 0) {
      const legacyRes = await registry.resolveForPlugins(ctx, {
        pluginIds: neededBridgeIds,
        faultIsolate: false,
      });
      for (const toolName of requiredTools) {
        if (!legacyRes.runtime.pluginKindByTool.has(toolName)) {
          throw new PlanBindingError(
            'MISSING_TOOL_BINDING',
            `Legacy bridge tool '${toolName}' is unavailable or unpinned`,
          );
        }
      }
      combinedRuntime = mergeDisjointRuntimes(combinedRuntime, legacyRes.runtime);
    }
  }

  const computedApprovalIds = options?.computeApprovalRequiredStepIds
    ? options.computeApprovalRequiredStepIds(
        combinedRuntime.tools,
        combinedRuntime.toolMap,
        combinedRuntime,
      )
    : undefined;
  const mergedApprovalIds =
    computedApprovalIds || options?.approvalRequiredStepIds
      ? new Set<string>([
          ...(options?.approvalRequiredStepIds ?? []),
          ...(computedApprovalIds ?? []),
        ])
      : undefined;

  return bindPlanToRuntime(stripped, combinedRuntime, {
    trustedReplacements: registry.getTrustedReplacements(),
    legacyBridgePluginIds,
    bindAllPluginSteps: true,
    ...(mergedApprovalIds ? { approvalRequiredStepIds: mergedApprovalIds } : {}),
    ...(options?.requiresApprovalForStep
      ? { requiresApprovalForStep: options.requiresApprovalForStep }
      : mergedApprovalIds
        ? {
            requiresApprovalForStep: (step, toolDef) =>
              toolDef.sideEffect !== 'read' || mergedApprovalIds.has(step.id),
          }
        : {}),
  });
}

function findStepOwnershipConflict(
  toolName: string,
  toolConflicts: ReadonlyMap<string, readonly string[]>,
  errorsByPlugin: ReadonlyMap<string, Error>,
): ExecutionPluginCheckResult | null {
  if (toolConflicts.has(toolName)) {
    const claimants = toolConflicts.get(toolName)!;
    return {
      ok: false,
      code: 'TOOL_OWNERSHIP_CONFLICT',
      reason: `TOOL_OWNERSHIP_CONFLICT: Tool '${toolName}' is claimed by multiple plugins (${claimants.join(', ')})`,
    };
  }
  for (const err of errorsByPlugin.values()) {
    if (
      err instanceof ToolOwnershipConflictError &&
      (err.toolName === toolName || err.conflictingTools.has(toolName))
    ) {
      return {
        ok: false,
        code: 'TOOL_OWNERSHIP_CONFLICT',
        reason: err.message,
      };
    }
  }
  return null;
}

export type ExecutionPluginCheckResult =
  | {
      ok: true;
      skipped: boolean;
      runtime?: MergedPluginRuntime;
      runtimeCtx?: PluginRuntimeContext;
    }
  | {
      ok: false;
      code: string;
      reason: string;
      isAbort?: boolean;
      requiresRepreview?: boolean;
    };

/**
 * Validates plan or step plugin bindings using scoped resolution: skips plugin resolution
 * entirely for pure-legacy plans/steps, resolves only referenced pluginIds strictly when
 * bindings/stepPolicies/ext.* are present, and fails closed on unpinned non-legacy tools.
 */
export async function resolveAndValidateExecutionPlugins(
  registry: PluginRegistry | undefined,
  planJson: unknown,
  buildCtx: () => PluginRuntimeContext,
  targetStep?: PlanStep,
  options?: ResolveExecutionPluginsOptions,
): Promise<ExecutionPluginCheckResult> {
  if (!isPlainObject(planJson)) {
    return { ok: false, code: 'INVALID_PLAN', reason: 'Plan payload must be an object' };
  }
  const rawSteps = Array.isArray(planJson.steps) ? planJson.steps : [];
  const stepsToCheck: PlanStep[] = targetStep
    ? [targetStep]
    : rawSteps.filter((s): s is PlanStep => isPlainObject(s) && typeof s.tool === 'string');
  const pendingStepsToCheck: PlanStep[] =
    !targetStep && (options?.completedStepIds?.size || options?.skippedStepIds?.size)
      ? stepsToCheck.filter(
          (s) => !options.completedStepIds?.has(s.id) && !options.skippedStepIds?.has(s.id),
        )
      : stepsToCheck;

  const connections = isPlainObject(planJson.connections) ? planJson.connections : undefined;
  const rawStepPolicies = isPlainObject(connections?.stepPolicies)
    ? (connections.stepPolicies as Record<string, unknown>)
    : undefined;
  const rawBindings = isPlainObject(connections?.bindings)
    ? (connections.bindings as Record<string, unknown>)
    : undefined;

  const planHasPluginOrExt = planHasPluginBindingsOrExternalSteps(planJson);
  const hasPinnedOrExt = targetStep
    ? Boolean(
        (rawStepPolicies && Object.hasOwn(rawStepPolicies, targetStep.id)) ||
          (typeof targetStep.tool === 'string' && targetStep.tool.startsWith('ext.')),
      )
    : planHasPluginOrExt;

  const referencedPluginIds = new Set<string>();
  let needsExternal = false;

  if (targetStep) {
    if (rawStepPolicies && Object.hasOwn(rawStepPolicies, targetStep.id)) {
      const policy = rawStepPolicies[targetStep.id];
      if (!isPlainObject(policy) || typeof policy.pluginId !== 'string' || !policy.pluginId) {
        return {
          ok: false,
          code: 'INVALID_STEP_POLICY',
          reason: `Step '${targetStep.id}' is missing pinned pluginId`,
        };
      }
      referencedPluginIds.add(policy.pluginId);
    }
    if (typeof targetStep.tool === 'string' && targetStep.tool.startsWith('ext.')) {
      needsExternal = true;
    }
  } else {
    for (const step of pendingStepsToCheck) {
      if (rawStepPolicies && Object.hasOwn(rawStepPolicies, step.id)) {
        const policy = rawStepPolicies[step.id];
        if (isPlainObject(policy) && typeof policy.pluginId === 'string' && policy.pluginId) {
          referencedPluginIds.add(policy.pluginId);
        }
        if (
          isPlainObject(policy) &&
          typeof policy.bindingKey === 'string' &&
          rawBindings &&
          Object.hasOwn(rawBindings, policy.bindingKey)
        ) {
          const binding = rawBindings[policy.bindingKey];
          if (isPlainObject(binding) && typeof binding.pluginId === 'string' && binding.pluginId) {
            referencedPluginIds.add(binding.pluginId);
          }
        }
      }
    }
    if (pendingStepsToCheck.some((step) => step.tool.startsWith('ext.'))) {
      needsExternal = true;
    }
  }

  if (planHasPluginOrExt && registry) {
    for (const step of pendingStepsToCheck) {
      if (rawStepPolicies && Object.hasOwn(rawStepPolicies, step.id)) {
        continue;
      }
      const prefix = getToolServicePrefix(step.tool);
      const prefixPlugin = registry.get(prefix);
      if (prefixPlugin && getPluginKind(prefixPlugin) === 'legacy_bridge') {
        referencedPluginIds.add(prefixPlugin.id);
      }
    }
  }

  if (needsExternal && registry) {
    let foundExternal = false;
    for (const plugin of registry.list()) {
      if (getPluginKind(plugin) === 'external') {
        referencedPluginIds.add(plugin.id);
        foundExternal = true;
      }
    }
    if (!foundExternal) {
      referencedPluginIds.add('external');
    }
  }

  const suspiciousUnpinnedSteps = pendingStepsToCheck.filter((step) => {
    if (typeof step.tool !== 'string' || !step.tool) return false;
    if (step.tool.startsWith('ext.')) return false;
    if (rawStepPolicies && Object.hasOwn(rawStepPolicies, step.id)) return false;
    return !isKnownLegacyTool(step.tool) || hasNonLegacyPluginForToolPrefix(registry, step.tool);
  });

  if (
    !hasPinnedOrExt &&
    !planHasPluginOrExt &&
    referencedPluginIds.size === 0 &&
    suspiciousUnpinnedSteps.length === 0
  ) {
    return { ok: true, skipped: true };
  }

  if (!registry) {
    if (hasPinnedOrExt || planHasPluginOrExt || referencedPluginIds.size > 0) {
      return {
        ok: false,
        code: 'PLUGIN_REGISTRY_UNAVAILABLE',
        reason: 'Plugin registry is unavailable to verify plan bindings',
      };
    }
    return { ok: true, skipped: true };
  }

  if (
    !hasPinnedOrExt &&
    !planHasPluginOrExt &&
    referencedPluginIds.size === 0 &&
    !hasNonLegacyPlugins(registry)
  ) {
    return { ok: true, skipped: true };
  }

  for (const pluginId of referencedPluginIds) {
    if (!registry.get(pluginId)) {
      return {
        ok: false,
        code: 'PLUGIN_UNAVAILABLE',
        reason: `Referenced plugin '${pluginId}' is not registered`,
      };
    }
  }

  const runtimeCtx = buildCtx();
  let runtime: MergedPluginRuntime | undefined;
  let resolvedErrors: ReadonlyMap<string, Error> = new Map();
  let resolvedIds: ReadonlySet<string> = new Set();
  let resolvedConflicts: ReadonlyMap<string, readonly string[]> = new Map();

  if (hasPinnedOrExt || planHasPluginOrExt || referencedPluginIds.size > 0) {
    const pluginsToResolve = new Set<string>(referencedPluginIds);
    for (const plugin of registry.list()) {
      if (getPluginKind(plugin) !== 'legacy_bridge') {
        pluginsToResolve.add(plugin.id);
      }
    }

    try {
      const res = await registry.resolveForPlugins(runtimeCtx, {
        pluginIds: pluginsToResolve,
        faultIsolate: true,
      });
      runtime = res.runtime;
      resolvedErrors = res.errorsByPlugin;
      resolvedIds = res.resolvedPluginIds;
      resolvedConflicts = res.toolConflicts;
    } catch (err: any) {
      return {
        ok: false,
        code:
          err?.name === 'AbortError'
            ? 'ABORTED'
            : err instanceof ToolOwnershipConflictError
              ? err.code
              : 'PLUGIN_RESOLVE_FAILED',
        reason: err?.message || 'Failed to resolve plugin runtime',
        isAbort: err?.name === 'AbortError',
      };
    }

    for (const step of pendingStepsToCheck) {
      const conflictFailure = findStepOwnershipConflict(
        step.tool,
        resolvedConflicts,
        resolvedErrors,
      );
      if (conflictFailure) {
        return conflictFailure;
      }
    }

    for (const refId of referencedPluginIds) {
      const err = resolvedErrors.get(refId);
      if (!err) continue;
      if (err instanceof ToolOwnershipConflictError && resolvedIds.has(refId)) {
        continue;
      }
      return {
        ok: false,
        code: err instanceof ToolOwnershipConflictError ? err.code : 'PLUGIN_RESOLVE_FAILED',
        reason: err.message || `Failed to resolve plugin '${refId}'`,
      };
    }
  }

  if (suspiciousUnpinnedSteps.length > 0) {
    if (!runtime && hasNonLegacyPlugins(registry)) {
      try {
        const res = await registry.resolveForPlugins(runtimeCtx, {
          kinds: new Set<PluginKind>(['native', 'external']),
          faultIsolate: true,
        });
        runtime = res.runtime;
        resolvedErrors = res.errorsByPlugin;
        resolvedIds = res.resolvedPluginIds;
        resolvedConflicts = res.toolConflicts;
      } catch (err: any) {
        return {
          ok: false,
          code: err?.name === 'AbortError' ? 'ABORTED' : 'PLUGIN_RESOLVE_FAILED',
          reason: err?.message || 'Failed to resolve plugin runtime',
          isAbort: err?.name === 'AbortError',
        };
      }
    }

    let legacyBridgeRuntime: MergedPluginRuntime | null | undefined;

    for (const step of suspiciousUnpinnedSteps) {
      const conflictFailure = findStepOwnershipConflict(
        step.tool,
        resolvedConflicts,
        resolvedErrors,
      );
      if (conflictFailure) {
        return conflictFailure;
      }

      if (runtime?.pluginKindByTool.has(step.tool)) {
        continue;
      }

      if (isToolPrefixFailed(registry, resolvedErrors, step.tool, resolvedIds)) {
        const err = findMatchingNonLegacyError(registry, resolvedErrors, step.tool);
        return {
          ok: false,
          code: err instanceof ToolOwnershipConflictError ? err.code : 'PLUGIN_RESOLVE_FAILED',
          reason: err?.message || `Plugin for '${step.tool}' failed to resolve`,
        };
      }

      if (isKnownLegacyTool(step.tool) && !hasNonLegacyPluginForToolPrefix(registry, step.tool)) {
        continue;
      }

      if (
        !planHasPluginOrExt &&
        resolvedErrors.size === 0 &&
        !hasNonLegacyPluginForToolPrefix(registry, step.tool)
      ) {
        continue;
      }

      if (legacyBridgeRuntime === undefined) {
        legacyBridgeRuntime = await resolveLegacyBridgeRuntime(registry, runtimeCtx);
      }
      if (legacyBridgeRuntime?.pluginKindByTool.has(step.tool)) {
        runtime = runtime
          ? mergeDisjointRuntimes(runtime, legacyBridgeRuntime)
          : legacyBridgeRuntime;
        continue;
      }

      const err = findMatchingNonLegacyError(registry, resolvedErrors, step.tool);
      return {
        ok: false,
        code: 'TOOL_UNAVAILABLE',
        reason: err?.message || `Tool '${step.tool}' is unavailable or missing pinned stepPolicy`,
      };
    }
  }

  if (!runtime) {
    runtime = (await registry.resolveForPlugins(runtimeCtx, { pluginIds: new Set() })).runtime;
  }

  const legacyBridgePluginIds = new Set<string>();
  const pluginKindById = new Map<string, PluginKind>();
  for (const plugin of registry.list()) {
    const kind = getPluginKind(plugin);
    pluginKindById.set(plugin.id, kind);
    if (kind === 'legacy_bridge') {
      legacyBridgePluginIds.add(plugin.id);
    }
  }
  const expectedRequiresApprovalByStepId = options?.computeExpectedRequiresApprovalByStepId
    ? options.computeExpectedRequiresApprovalByStepId(runtime, pluginKindById)
    : options?.expectedRequiresApprovalByStepId;
  const revalidateOptions: RevalidateBindingOptions = {
    trustedReplacements: registry.getTrustedReplacements(),
    legacyBridgePluginIds,
    pluginKindById,
    ...(options?.expectedRequiresApproval !== undefined
      ? { expectedRequiresApproval: options.expectedRequiresApproval }
      : {}),
    ...(expectedRequiresApprovalByStepId !== undefined
      ? { expectedRequiresApprovalByStepId }
      : {}),
    ...(options?.completedStepIds !== undefined
      ? { completedStepIds: options.completedStepIds }
      : {}),
    ...(options?.skippedStepIds !== undefined
      ? { skippedStepIds: options.skippedStepIds }
      : {}),
    ...(options?.enforceAllStepArgsResolved !== undefined
      ? { enforceAllStepArgsResolved: options.enforceAllStepArgsResolved }
      : {}),
    ...(options?.requireNativeDefinitionHash !== undefined
      ? { requireNativeDefinitionHash: options.requireNativeDefinitionHash }
      : {}),
  };

  const check = targetStep
    ? revalidateStepBinding(targetStep, planJson, runtime, revalidateOptions)
    : revalidatePlanBindings(planJson, runtime, revalidateOptions);
  if (!check.valid) {
    return {
      ok: false,
      code: check.code,
      reason: check.reason,
      ...(check.requiresRepreview === true ? { requiresRepreview: true } : {}),
    };
  }
  if (targetStep && runtime.terminalOnlyTools && runtime.terminalOnlyTools.size > 0) {
    const asyncOrderError = validateAsyncOrder(
      rawSteps.filter(
        (s): s is PlanStep =>
          isPlainObject(s) && typeof s.id === 'string' && typeof s.tool === 'string',
      ),
      runtime.terminalOnlyTools,
    );
    if (asyncOrderError) {
      return { ok: false, code: 'ASYNC_TERMINAL_ORDER_VIOLATION', reason: asyncOrderError };
    }
  }

  return { ok: true, skipped: false, runtime, runtimeCtx };
}
