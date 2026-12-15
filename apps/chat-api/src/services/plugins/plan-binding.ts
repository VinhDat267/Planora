import { isDeepStrictEqual } from 'node:util';
import {
  ALL_TOOLS,
  GITHUB_OAUTH_TOOLS,
  GMAIL_TOOLS,
  MYCALENDAR_TOOLS,
  MYJIRA_TOOLS,
  MYSHEETS_TOOLS,
  MYSLACK_DECLARED_TOOLS,
  NOTION_OAUTH_TOOLS,
  SHEETS_EXTENDED_TOOLS,
  SLACK_EXTENDED_TOOLS,
  TELEGRAM_OAUTH_TOOLS,
  TRELLO_OAUTH_TOOLS,
  getToolDefinition,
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
import type { MergedPluginRuntime, PluginRegistry } from './registry.js';

const KNOWN_LEGACY_TOOL_NAMES: ReadonlySet<string> = new Set(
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
  ].map((tool) => tool.name),
);

export function isKnownLegacyTool(toolName: string): boolean {
  return (
    typeof toolName === 'string' &&
    toolName.length > 0 &&
    (KNOWN_LEGACY_TOOL_NAMES.has(toolName) || Boolean(getToolDefinition(toolName)))
  );
}

function getToolServicePrefix(toolName: string): string {
  const dot = toolName.indexOf('.');
  return dot === -1 ? toolName : toolName.slice(0, dot);
}

function getPluginKind(plugin: ServicePlugin): PluginKind {
  return plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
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

function mergeDisjointRuntimes(
  a: MergedPluginRuntime,
  b?: MergedPluginRuntime,
): MergedPluginRuntime {
  if (!b || (b.tools.length === 0 && Object.keys(b.bindings).length === 0)) {
    return a;
  }
  if (a.tools.length === 0 && Object.keys(a.bindings).length === 0) {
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

  return {
    tools: [...a.tools, ...b.tools],
    toolMap,
    bindings: { ...a.bindings, ...b.bindings },
    toolBindings: { ...a.toolBindings, ...b.toolBindings },
    pluginByTool,
    pluginKindByTool,
    approvedDefinitionHashes,
    createAdapter: async (bindingKey, execCtx) => {
      if (Object.hasOwn(a.bindings, bindingKey)) {
        return a.createAdapter(bindingKey, execCtx);
      }
      return b.createAdapter(bindingKey, execCtx);
    },
  };
}

const EXT_BINDING_KEY_PATTERN =
  /^ext:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
}

export type PlanBindingValidationResult =
  | { valid: true }
  | { valid: false; code: string; reason: string };

/**
 * Strips any model- or client-supplied `connections.bindings` and `connections.stepPolicies`
 * while preserving server-built native legacy `connections.*` fields.
 */
export function stripForgedPluginBindings(plan: PlanResponse): PlanResponse {
  if (!plan.connections || typeof plan.connections !== 'object') {
    return plan;
  }
  const hasBindings = Object.hasOwn(plan.connections, 'bindings');
  const hasStepPolicies = Object.hasOwn(plan.connections, 'stepPolicies');
  if (!hasBindings && !hasStepPolicies) {
    return plan;
  }
  const { bindings: _b, stepPolicies: _sp, ...legacyConnections } = plan.connections;
  const { connections: _c, ...rest } = plan;
  if (Object.keys(legacyConnections).length === 0) {
    return rest;
  }
  return { ...rest, connections: legacyConnections };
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
    const isNonLegacy = pluginKind !== undefined && pluginKind !== 'legacy_bridge';

    if (!isExternal && !isNonLegacy && !(options?.bindAllPluginSteps === true && isPluginOwned)) {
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
    let requiresApproval: boolean;
    if (options?.requiresApprovalForStep) {
      requiresApproval = Boolean(options.requiresApprovalForStep(step, toolDef, kind));
    } else if (options?.approvalRequiredStepIds) {
      requiresApproval = options.approvalRequiredStepIds.has(step.id);
    } else {
      requiresApproval = isExternal ? true : toolDef.sideEffect === 'write';
    }

    const approvedDefinitionHash = resolveDefinitionHash(step.tool, binding, runtime);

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

  const hasPinnedPolicy = Boolean(rawPolicies && Object.hasOwn(rawPolicies, step.id));
  const isExternal = step.tool.startsWith('ext.');
  const runtimeKind = runtime.pluginKindByTool.get(step.tool);
  const isNonLegacy = runtimeKind !== undefined && runtimeKind !== 'legacy_bridge';

  if (!hasPinnedPolicy) {
    if (isExternal || isNonLegacy) {
      return {
        valid: false,
        code: 'MISSING_STEP_POLICY',
        reason: `Step '${step.id}' (${step.tool}) is missing pinned stepPolicy`,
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
  const effectiveExternal = isExternal || policy.pluginId === 'external' || runtimeKind === 'external';
  if (!isValidBindingKeyForPlugin(bindingKey, policy.pluginId, effectiveExternal)) {
    return {
      valid: false,
      code: 'INVALID_BINDING_KEY',
      reason: `Pinned bindingKey '${bindingKey}' is invalid for plugin '${policy.pluginId}'`,
    };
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
    };
  }
  if (pinnedBinding.identityVersion !== liveBinding.identityVersion) {
    return {
      valid: false,
      code: 'IDENTITY_VERSION_CHANGED',
      reason: `Credential identityVersion for '${bindingKey}' changed since plan preview`,
    };
  }
  if (pinnedBinding.endpointOrigin !== liveBinding.endpointOrigin) {
    return {
      valid: false,
      code: 'ENDPOINT_ORIGIN_CHANGED',
      reason: `Endpoint origin for '${bindingKey}' changed since plan preview`,
    };
  }
  if (pinnedBinding.authConfigHash !== liveBinding.authConfigHash) {
    return {
      valid: false,
      code: 'AUTH_CONFIG_CHANGED',
      reason: `Auth configuration for '${bindingKey}' changed since plan preview`,
    };
  }
  if (pinnedBinding.scopeHash !== liveBinding.scopeHash) {
    return {
      valid: false,
      code: 'SCOPE_CHANGED',
      reason: `Allowed scope for '${bindingKey}' changed since plan preview`,
    };
  }
  if (pinnedBinding.connectorId !== liveBinding.connectorId) {
    return {
      valid: false,
      code: 'CONNECTOR_CHANGED',
      reason: `Connector ID for '${bindingKey}' changed since plan preview`,
    };
  }
  if (pinnedBinding.policyVersion !== liveBinding.policyVersion) {
    return {
      valid: false,
      code: 'POLICY_VERSION_CHANGED',
      reason: `Policy version for '${bindingKey}' changed since plan preview`,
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
    };
  }

  const typedPinnedBinding = pinnedBinding as unknown as GenericConnectionBinding;
  const typedLiveBinding = liveBinding as unknown as GenericConnectionBinding;
  const pinnedDefHash =
    typeof policy.approvedDefinitionHash === 'string' && policy.approvedDefinitionHash.length > 0
      ? policy.approvedDefinitionHash
      : resolveDefinitionHash(step.tool, typedPinnedBinding);
  const liveDefHash = resolveDefinitionHash(step.tool, typedLiveBinding, runtime);
  if (pinnedDefHash !== liveDefHash) {
    return {
      valid: false,
      code: 'DEFINITION_HASH_MISMATCH',
      reason: `Approved tool definition hash for '${step.tool}' drifted since plan preview`,
    };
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
    const res = revalidateStepBinding(step, planJson, runtime);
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
): boolean {
  const prefix = getToolServicePrefix(toolName);
  const matchingPlugin = registry.get(prefix);
  if (matchingPlugin && getPluginKind(matchingPlugin) !== 'legacy_bridge' && errorsByPlugin.has(prefix)) {
    return true;
  }
  return registry
    .getTrustedReplacements()
    .some((r) => r.replacesPluginId === prefix && errorsByPlugin.has(r.pluginId));
}

async function resolveLegacyBridgeToolNames(
  registry: PluginRegistry,
  ctx: PluginRuntimeContext,
): Promise<ReadonlySet<string>> {
  if (!registry.list().some((p) => getPluginKind(p) === 'legacy_bridge')) {
    return new Set();
  }
  const legacyRes = await registry.resolveForPlugins(ctx, {
    kinds: new Set<PluginKind>(['legacy_bridge']),
    faultIsolate: true,
  });
  return new Set(legacyRes.runtime.pluginKindByTool.keys());
}

/**
 * Resolves only non-legacy plugins with per-plugin fault isolation when binding a newly
 * planned response, skipping legacy_bridge resolvers unless an unrecognized non-legacy-catalog
 * tool requires verification. Pure-legacy plans remain isolated from unrelated failing plugins.
 */
export async function bindPlanWithScopedRegistry(
  plan: PlanResponse,
  registry: PluginRegistry | undefined,
  buildCtx: () => PluginRuntimeContext,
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

  let legacyTools: ReadonlySet<string> | undefined;

  for (const step of stripped.steps) {
    const toolName = typeof step?.tool === 'string' ? step.tool : '';
    if (nonLegacy.runtime.pluginKindByTool.has(toolName)) {
      continue;
    }
    if (toolName.startsWith('ext.')) {
      const err = findMatchingNonLegacyError(registry, nonLegacy.errorsByPlugin, toolName);
      throw err ?? new PlanBindingError('MISSING_TOOL_BINDING', `Tool '${toolName}' is unavailable in plugin runtime`);
    }
    if (isToolPrefixFailed(registry, nonLegacy.errorsByPlugin, toolName)) {
      const err = findMatchingNonLegacyError(registry, nonLegacy.errorsByPlugin, toolName);
      throw err ?? new PlanBindingError('PLUGIN_RESOLVE_FAILED', `Plugin for '${toolName}' failed to resolve`);
    }
    if (isKnownLegacyTool(toolName)) {
      continue;
    }
    legacyTools ??= await resolveLegacyBridgeToolNames(registry, ctx);
    if (legacyTools.has(toolName)) {
      continue;
    }

    const err = findMatchingNonLegacyError(registry, nonLegacy.errorsByPlugin, toolName);
    throw err ?? new PlanBindingError('MISSING_TOOL_BINDING', `Tool '${toolName}' is unavailable or unpinned`);
  }

  return bindPlanToRuntime(stripped, nonLegacy.runtime);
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
): Promise<ExecutionPluginCheckResult> {
  if (!isPlainObject(planJson)) {
    return { ok: false, code: 'INVALID_PLAN', reason: 'Plan payload must be an object' };
  }
  const rawSteps = Array.isArray(planJson.steps) ? planJson.steps : [];
  const stepsToCheck: PlanStep[] = targetStep
    ? [targetStep]
    : rawSteps.filter((s): s is PlanStep => isPlainObject(s) && typeof s.tool === 'string');

  const connections = isPlainObject(planJson.connections) ? planJson.connections : undefined;
  const rawStepPolicies = isPlainObject(connections?.stepPolicies)
    ? (connections.stepPolicies as Record<string, unknown>)
    : undefined;
  const rawBindings = isPlainObject(connections?.bindings)
    ? (connections.bindings as Record<string, unknown>)
    : undefined;

  const hasPinnedOrExt = targetStep
    ? Boolean(
        (rawStepPolicies && Object.hasOwn(rawStepPolicies, targetStep.id)) ||
          (typeof targetStep.tool === 'string' && targetStep.tool.startsWith('ext.')),
      )
    : planHasPluginBindingsOrExternalSteps(planJson);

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
    if (rawStepPolicies) {
      for (const policy of Object.values(rawStepPolicies)) {
        if (isPlainObject(policy) && typeof policy.pluginId === 'string' && policy.pluginId) {
          referencedPluginIds.add(policy.pluginId);
        }
      }
    }
    if (rawBindings) {
      for (const binding of Object.values(rawBindings)) {
        if (isPlainObject(binding) && typeof binding.pluginId === 'string' && binding.pluginId) {
          referencedPluginIds.add(binding.pluginId);
        }
      }
    }
    if (stepsToCheck.some((step) => step.tool.startsWith('ext.'))) {
      needsExternal = true;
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

  const suspiciousUnpinnedSteps = stepsToCheck.filter((step) => {
    if (typeof step.tool !== 'string' || !step.tool) return false;
    if (step.tool.startsWith('ext.')) return false;
    if (rawStepPolicies && Object.hasOwn(rawStepPolicies, step.id)) return false;
    return !isKnownLegacyTool(step.tool) || hasNonLegacyPluginForToolPrefix(registry, step.tool);
  });

  if (!hasPinnedOrExt && referencedPluginIds.size === 0 && suspiciousUnpinnedSteps.length === 0) {
    return { ok: true, skipped: true };
  }

  if (!registry) {
    if (hasPinnedOrExt || referencedPluginIds.size > 0) {
      return {
        ok: false,
        code: 'PLUGIN_REGISTRY_UNAVAILABLE',
        reason: 'Plugin registry is unavailable to verify plan bindings',
      };
    }
    return { ok: true, skipped: true };
  }

  if (!hasPinnedOrExt && referencedPluginIds.size === 0 && !hasNonLegacyPlugins(registry)) {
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
  let strictRuntime: MergedPluginRuntime | undefined;
  if (referencedPluginIds.size > 0) {
    try {
      const res = await registry.resolveForPlugins(runtimeCtx, {
        pluginIds: referencedPluginIds,
        faultIsolate: false,
      });
      strictRuntime = res.runtime;
    } catch (err: any) {
      return {
        ok: false,
        code: err?.name === 'AbortError' ? 'ABORTED' : 'PLUGIN_RESOLVE_FAILED',
        reason: err?.message || 'Failed to resolve plugin runtime',
        isAbort: err?.name === 'AbortError',
      };
    }
  }

  let extraNonLegacyRuntime: MergedPluginRuntime | undefined;
  if (suspiciousUnpinnedSteps.length > 0 && hasNonLegacyPlugins(registry)) {
    const nonLegacyIdsToCheck = new Set<string>();
    for (const plugin of registry.list()) {
      if (getPluginKind(plugin) !== 'legacy_bridge' && !referencedPluginIds.has(plugin.id)) {
        nonLegacyIdsToCheck.add(plugin.id);
      }
    }

    let extraErrors: ReadonlyMap<string, Error> = new Map();
    if (nonLegacyIdsToCheck.size > 0) {
      try {
        const res = await registry.resolveForPlugins(runtimeCtx, {
          pluginIds: nonLegacyIdsToCheck,
          faultIsolate: true,
        });
        extraNonLegacyRuntime = res.runtime;
        extraErrors = res.errorsByPlugin;
      } catch (err: any) {
        return {
          ok: false,
          code: err?.name === 'AbortError' ? 'ABORTED' : 'PLUGIN_RESOLVE_FAILED',
          reason: err?.message || 'Failed to resolve plugin runtime',
          isAbort: err?.name === 'AbortError',
        };
      }
    }

    let legacyTools: ReadonlySet<string> | undefined;

    for (const step of suspiciousUnpinnedSteps) {
      if (
        strictRuntime?.pluginKindByTool.has(step.tool) ||
        extraNonLegacyRuntime?.pluginKindByTool.has(step.tool)
      ) {
        continue;
      }

      if (isToolPrefixFailed(registry, extraErrors, step.tool)) {
        const err = findMatchingNonLegacyError(registry, extraErrors, step.tool);
        return {
          ok: false,
          code: 'PLUGIN_RESOLVE_FAILED',
          reason: err?.message || `Plugin for '${step.tool}' failed to resolve`,
        };
      }

      if (isKnownLegacyTool(step.tool)) {
        continue;
      }

      if (extraErrors.size === 0 && !hasNonLegacyPluginForToolPrefix(registry, step.tool)) {
        continue;
      }

      legacyTools ??= await resolveLegacyBridgeToolNames(registry, runtimeCtx);
      if (legacyTools.has(step.tool)) {
        continue;
      }

      const err = findMatchingNonLegacyError(registry, extraErrors, step.tool);
      return {
        ok: false,
        code: 'TOOL_UNAVAILABLE',
        reason: err?.message || `Tool '${step.tool}' is unavailable or missing pinned stepPolicy`,
      };
    }
  }

  let runtime: MergedPluginRuntime;
  if (strictRuntime && extraNonLegacyRuntime) {
    runtime = mergeDisjointRuntimes(strictRuntime, extraNonLegacyRuntime);
  } else if (strictRuntime) {
    runtime = strictRuntime;
  } else if (extraNonLegacyRuntime) {
    runtime = extraNonLegacyRuntime;
  } else {
    runtime = (await registry.resolveForPlugins(runtimeCtx, { pluginIds: new Set() })).runtime;
  }

  const check = targetStep
    ? revalidateStepBinding(targetStep, planJson, runtime)
    : revalidatePlanBindings(planJson, runtime);
  if (!check.valid) {
    return { ok: false, code: check.code, reason: check.reason };
  }

  return { ok: true, skipped: false, runtime, runtimeCtx };
}
