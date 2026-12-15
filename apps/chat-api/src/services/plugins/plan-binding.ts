import { isDeepStrictEqual } from 'node:util';
import {
  isPlainObject,
  isUnsafeObjectKey,
  type GenericConnectionBinding,
  type PinnedStepPolicy,
  type PlanResponse,
  type PlanStep,
  type PluginKind,
  type ToolDefinition,
} from '@wap/tool-schemas';
import type { MergedPluginRuntime, PluginRegistry } from './registry.js';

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
