import {
  buildAcceptedAsyncReceiptDetails,
  isAcceptedAsyncEnvelope,
} from '@wap/executor';
import {
  canAutoRead,
  isExternalToolName,
  normalizeProvenanceSet,
  type SourceKind,
} from '@wap/planner';
import type {
  GenericConnectionBinding,
  PluginExecutionContext,
  PluginKind,
  ToolDefinition,
  WorkspaceMode,
} from '@wap/tool-schemas';
import type { PluginRegistry, ScopedPluginResolution } from './registry.js';
import {
  ToolOwnershipConflictError,
  evaluateRuntimeFeatureFlag,
  findNativeOwningPluginIdsForTool,
  getToolServicePrefix,
  isLegacyOwnedTool,
  resolvePluginKind,
} from './tool-ownership.js';

export interface GatherActor {
  userId: string;
  workspaceId?: string | null;
  workspaceMode?: WorkspaceMode;
  rawWorkspaceMode?: WorkspaceMode;
  jiraContext?: boolean;
}

export interface GatherSearchRequest {
  tool: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  actor?: GatherActor;
  provenance?: ReadonlySet<SourceKind> | ReadonlyArray<SourceKind>;
}

export interface ExternalReadPolicyContext {
  tool: string;
  toolDef: ToolDefinition;
  binding: GenericConnectionBinding;
  actor: GatherActor;
  provenance: ReadonlySet<SourceKind>;
  approvedDefinitionHash?: string;
}

export interface DefaultExternalReadPolicyContext {
  binding?: GenericConnectionBinding;
  approvedDefinitionHash?: string;
  actor?: GatherActor;
  provenance?: ReadonlySet<SourceKind>;
}

export interface DefaultExternalReadPolicyOptions {
  pluginRegistry?: PluginRegistry | (() => PluginRegistry | undefined);
  /**
   * Optional Phase 3 connector lookup / approval predicate (e.g. ExternalConnectorRepo
   * auto-read policy lookup for `binding.connectorId` or `tool.name`).
   */
  isConnectorReadAllowed?: (
    tool: ToolDefinition,
    context?: DefaultExternalReadPolicyContext,
  ) => boolean;
}

export interface ExternalReadPolicy {
  isExternalReadAllowed: (
    tool: ToolDefinition,
    context?: DefaultExternalReadPolicyContext,
  ) => boolean;
  externalReadAllowed: (context: ExternalReadPolicyContext) => boolean;
}

export interface PluginAwareGatherSearchDeps {
  pluginRegistry?: PluginRegistry | (() => PluginRegistry | undefined);
  hasWorkspaceRepo?: boolean;
  runtimeMode?: 'sandbox' | 'live';
  legacyGather: (request: GatherSearchRequest) => Promise<unknown>;
  externalReadAllowed?: (context: ExternalReadPolicyContext) => Promise<boolean> | boolean;
  isFeatureEnabled?: (flag: string, actor?: GatherActor) => boolean;
}

/**
 * Shared server-side policy predicate returning `true` iff `tool` is an external
 * read-only tool with a registered external plugin and verified approved hash.
 */
export function defaultApprovedExternalReadAllowed(
  tool: ToolDefinition,
  options?: DefaultExternalReadPolicyOptions,
  context?: DefaultExternalReadPolicyContext,
): boolean {
  if (!tool || tool.sideEffect !== 'read') {
    return false;
  }
  if (!isExternalToolName(tool.name, tool.service)) {
    return false;
  }
  if (options?.pluginRegistry !== undefined) {
    const registry =
      typeof options.pluginRegistry === 'function'
        ? options.pluginRegistry()
        : options.pluginRegistry;
    const hasExternalPlugin =
      Boolean(registry) &&
      registry!.list().some((plugin) => resolvePluginKind(plugin) === 'external');
    if (!hasExternalPlugin) {
      return false;
    }
  }
  if (context !== undefined) {
    const hash = context.approvedDefinitionHash;
    if (typeof hash !== 'string' || hash.trim().length === 0) {
      return false;
    }
    if (
      context.binding?.definitionHashes &&
      Object.hasOwn(context.binding.definitionHashes, tool.name) &&
      context.binding.definitionHashes[tool.name] !== hash
    ) {
      return false;
    }
  }
  if (options?.isConnectorReadAllowed) {
    return options.isConnectorReadAllowed(tool, context) === true;
  }
  return true;
}

/**
 * Builds one shared external read policy adapter pair wired consistently across
 * Gather, AIPlanner, ChatService, and ExecutionService.
 */
export function createDefaultExternalReadPolicy(
  options?: DefaultExternalReadPolicyOptions,
): ExternalReadPolicy {
  const isExternalReadAllowed = (
    tool: ToolDefinition,
    context?: DefaultExternalReadPolicyContext,
  ): boolean => defaultApprovedExternalReadAllowed(tool, options, context);

  return {
    isExternalReadAllowed,
    externalReadAllowed: (context: ExternalReadPolicyContext): boolean =>
      isExternalReadAllowed(context.toolDef, {
        binding: context.binding,
        approvedDefinitionHash: context.approvedDefinitionHash,
        actor: context.actor,
        provenance: context.provenance,
      }),
  };
}

function normalizeGatherWorkspaceMode(
  actorMode: WorkspaceMode | undefined,
  hasWorkspaceRepo: boolean | undefined,
): WorkspaceMode {
  if (actorMode && actorMode !== 'legacy') {
    return actorMode;
  }
  return hasWorkspaceRepo ? 'personal' : 'legacy';
}

function throwIfToolConflict(resolution: ScopedPluginResolution, tool: string): void {
  if (resolution.toolConflicts.has(tool)) {
    const claimants = resolution.toolConflicts.get(tool)!;
    throw new ToolOwnershipConflictError(
      tool,
      claimants[0]!,
      `TOOL_OWNERSHIP_CONFLICT: Tool '${tool}' is claimed by multiple plugins (${claimants.join(', ')})`,
      resolution.toolConflicts.keys(),
    );
  }
  for (const err of resolution.errorsByPlugin.values()) {
    if (
      err instanceof ToolOwnershipConflictError &&
      (err.toolName === tool || err.conflictingTools.has(tool))
    ) {
      throw err;
    }
  }
}

async function executeGuardedExternalGather(
  request: GatherSearchRequest,
  deps: PluginAwareGatherSearchDeps,
  registry: PluginRegistry | undefined,
  preResolved?: ScopedPluginResolution,
): Promise<unknown> {
  const { tool, args, signal, actor } = request;

  if (!actor?.userId) {
    throw new Error('GATHER_ACTOR_REQUIRED: External Gather requires an authenticated actor');
  }

  const provenanceSet = normalizeProvenanceSet(request.provenance);
  if (!provenanceSet) {
    throw new Error(
      'GATHER_PROVENANCE_REQUIRED: External Gather requires server-computed turn provenance',
    );
  }

  if (
    actor.rawWorkspaceMode === 'legacy' ||
    !actor.workspaceMode ||
    actor.workspaceMode === 'legacy' ||
    (actor.rawWorkspaceMode !== undefined && actor.rawWorkspaceMode !== actor.workspaceMode)
  ) {
    throw new Error(
      'WORKSPACE_HEADER_REQUIRED: External Gather requires an explicit workspace mode',
    );
  }
  if (actor.workspaceMode === 'organization' && !actor.workspaceId) {
    throw new Error(
      'WORKSPACE_HEADER_REQUIRED: Organization workspace mode requires workspaceId for external Gather',
    );
  }

  if (!registry) {
    throw new Error(
      `EXTERNAL_GATHER_UNAVAILABLE: External plugin registry unavailable for '${tool}'`,
    );
  }

  // Reject tainted turns BEFORE resolving external plugin runtimes so plugin errors never leak into LLM prompts.
  if (provenanceSet.has('native') || provenanceSet.has('unknown')) {
    throw new Error(
      'EXTERNAL_GATHER_APPROVAL_REQUIRED: External Gather blocked because native or unknown context is present in this turn; emit a plan preview for approval.',
    );
  }

  const workspaceMode = actor.workspaceMode;
  const workspaceId = actor.workspaceId ?? null;

  let resolution: ScopedPluginResolution;
  if (preResolved) {
    resolution = preResolved;
  } else {
    try {
      resolution = await registry.resolveForPlugins(
        {
          userId: actor.userId,
          workspaceMode,
          ...(actor.rawWorkspaceMode !== undefined
            ? { rawWorkspaceMode: actor.rawWorkspaceMode }
            : {}),
          workspaceId,
          runtimeMode: deps.runtimeMode,
          phase: 'planning',
          actorId: actor.userId,
          signal,
        },
        { kinds: new Set<PluginKind>(['native', 'external']), faultIsolate: true },
      );
    } catch (err) {
      if (err instanceof ToolOwnershipConflictError) {
        throw err;
      }
      throw new Error(
        `EXTERNAL_GATHER_UNAVAILABLE: External connector runtime failed resolution for '${tool}'`,
      );
    }
  }

  throwIfToolConflict(resolution, tool);

  const toolDef = resolution.runtime.toolMap.get(tool);
  if (!toolDef) {
    if (resolution.errorsByPlugin.has('external')) {
      throw new Error(
        `EXTERNAL_GATHER_UNAVAILABLE: External connector runtime failed resolution for '${tool}'`,
      );
    }
    throw new Error(
      `UNKNOWN_EXTERNAL_TOOL: External tool '${tool}' is not registered in runtime for this actor`,
    );
  }

  if (resolution.runtime.pluginKindByTool.get(tool) !== 'external') {
    throw new Error(
      `EXTERNAL_TOOL_OWNERSHIP_INVALID: External tool '${tool}' is not owned by an external plugin`,
    );
  }

  if (toolDef.sideEffect !== 'read') {
    throw new Error(
      `GATHER_WRITE_FORBIDDEN: Refusing to execute non-read tool '${tool}' during Gather`,
    );
  }

  const bindingKey = Object.hasOwn(resolution.runtime.toolBindings, tool)
    ? resolution.runtime.toolBindings[tool]
    : undefined;
  if (
    typeof bindingKey !== 'string' ||
    !bindingKey ||
    !Object.hasOwn(resolution.runtime.bindings, bindingKey)
  ) {
    throw new Error(
      `MISSING_TOOL_BINDING: Tool '${tool}' is missing a valid runtime binding for Gather`,
    );
  }
  const binding = resolution.runtime.bindings[bindingKey]!;

  const approvedDefinitionHash = resolution.runtime.approvedDefinitionHashes.get(tool);
  if (typeof approvedDefinitionHash !== 'string' || approvedDefinitionHash.trim().length === 0) {
    throw new Error(
      `EXTERNAL_TOOL_HASH_REQUIRED: External tool '${tool}' is missing an approved definition hash`,
    );
  }
  if (
    binding.definitionHashes &&
    Object.hasOwn(binding.definitionHashes, tool) &&
    binding.definitionHashes[tool] !== approvedDefinitionHash
  ) {
    throw new Error(
      `EXTERNAL_TOOL_HASH_MISMATCH: External tool '${tool}' definition hash drifted from connector binding`,
    );
  }

  const externalReadPolicyAllowed = deps.externalReadAllowed
    ? (await deps.externalReadAllowed({
        tool,
        toolDef,
        binding,
        actor,
        provenance: provenanceSet,
        approvedDefinitionHash,
      })) === true
    : false;

  if (!canAutoRead(toolDef, provenanceSet, { externalReadPolicyAllowed })) {
    throw new Error(
      'EXTERNAL_GATHER_APPROVAL_REQUIRED: External connector read policy requires explicit plan approval.',
    );
  }

  const execCtx: PluginExecutionContext = {
    userId: actor.userId,
    workspaceMode,
    ...(actor.rawWorkspaceMode !== undefined
      ? { rawWorkspaceMode: actor.rawWorkspaceMode }
      : {}),
    workspaceId,
    runtimeMode: deps.runtimeMode,
    phase: 'planning',
    gatherInvocation: true,
    actorId: actor.userId,
    binding,
    signal,
  };
  const adapter = await resolution.runtime.createAdapter(bindingKey, execCtx);
  const output = await adapter.execute(tool, args, {
    signal,
    catalog: resolution.runtime.toolMap,
  });
  if (isAcceptedAsyncEnvelope(output)) {
    throw Object.assign(
      new Error(
        `ACCEPTED_ASYNC: External Gather read '${tool}' received HTTP 202 Accepted and halted without returning evidence`,
      ),
      {
        code: 'ACCEPTED_ASYNC',
        category: 'UNKNOWN',
        retryable: false,
        details: buildAcceptedAsyncReceiptDetails(output),
      },
    );
  }
  return output;
}

/**
 * Routes Gather read lookups through native plugins in PluginRegistry when present,
 * enforces server-side provenance and policy gates before external connector reads
 * (never delegating ext.* to legacyGather), enforces read-only execution, and preserves
 * legacy Gather guards via delegation.
 */
export function createPluginAwareGatherSearch(
  deps: PluginAwareGatherSearchDeps,
): (request: GatherSearchRequest) => Promise<unknown> {
  return async (request: GatherSearchRequest): Promise<unknown> => {
    const { tool, args, signal, actor } = request;
    if (typeof tool !== 'string' || tool.length === 0) {
      throw new Error('Gather tool name must be a non-empty string');
    }

    const registry =
      typeof deps.pluginRegistry === 'function' ? deps.pluginRegistry() : deps.pluginRegistry;

    if (isExternalToolName(tool)) {
      return executeGuardedExternalGather(request, deps, registry);
    }

    const hasNonLegacyPlugins =
      Boolean(registry) &&
      registry!.list().some((plugin) => resolvePluginKind(plugin) !== 'legacy_bridge');

    if (registry && hasNonLegacyPlugins) {
      const workspaceMode = normalizeGatherWorkspaceMode(
        actor?.workspaceMode,
        deps.hasWorkspaceRepo,
      );
      const workspaceId = actor?.workspaceId ?? null;

      const nativeRes = await registry.resolveForPlugins(
        {
          userId: actor?.userId,
          workspaceMode,
          ...(actor?.rawWorkspaceMode !== undefined
            ? { rawWorkspaceMode: actor.rawWorkspaceMode }
            : {}),
          workspaceId,
          runtimeMode: deps.runtimeMode,
          phase: 'planning',
          actorId: actor?.userId,
          signal,
          isFeatureEnabled: (flag: string) =>
            deps.isFeatureEnabled
              ? deps.isFeatureEnabled(flag, actor)
              : evaluateRuntimeFeatureFlag(flag, {
                  jiraAvailable: false,
                  jiraLlmEgressEnabled: false,
                  workspaceMode,
                  workspaceId,
                  jiraContext: actor?.jiraContext,
                }),
        },
        { kinds: new Set<PluginKind>(['native', 'external']), faultIsolate: true },
      );

      throwIfToolConflict(nativeRes, tool);

      const toolDef = nativeRes.runtime.toolMap.get(tool);
      if (toolDef) {
        if (
          nativeRes.runtime.pluginKindByTool.get(tool) === 'external' ||
          isExternalToolName(tool, toolDef.service)
        ) {
          return executeGuardedExternalGather(request, deps, registry, nativeRes);
        }
        if (toolDef.sideEffect !== 'read') {
          throw new Error(
            `GATHER_WRITE_FORBIDDEN: Refusing to execute non-read tool '${tool}' during Gather`,
          );
        }
        const bindingKey = Object.hasOwn(nativeRes.runtime.toolBindings, tool)
          ? nativeRes.runtime.toolBindings[tool]
          : undefined;
        if (
          typeof bindingKey !== 'string' ||
          !bindingKey ||
          !Object.hasOwn(nativeRes.runtime.bindings, bindingKey)
        ) {
          throw new Error(
            `MISSING_TOOL_BINDING: Tool '${tool}' is missing a valid runtime binding for Gather`,
          );
        }
        const binding = nativeRes.runtime.bindings[bindingKey]!;
        const execCtx: PluginExecutionContext = {
          userId: actor?.userId,
          workspaceMode,
          ...(actor?.rawWorkspaceMode !== undefined
            ? { rawWorkspaceMode: actor.rawWorkspaceMode }
            : {}),
          workspaceId,
          runtimeMode: deps.runtimeMode,
          phase: 'planning',
          gatherInvocation: true,
          actorId: actor?.userId,
          binding,
          signal,
        };
        const adapter = await nativeRes.runtime.createAdapter(bindingKey, execCtx);
        return adapter.execute(tool, args, {
          signal,
          catalog: nativeRes.runtime.toolMap,
        });
      }

      const serviceName = getToolServicePrefix(tool);
      const nativeOwners = findNativeOwningPluginIdsForTool(tool, registry);
      if (nativeOwners.length > 0) {
        for (const ownerId of nativeOwners) {
          const ownerErr = nativeRes.errorsByPlugin.get(ownerId);
          if (ownerErr) {
            throw ownerErr;
          }
        }
        throw Object.assign(
          new Error(
            `TOOL_UNAVAILABLE: Tool '${tool}' is not available from its registered native plugin`,
          ),
          { code: 'TOOL_UNAVAILABLE' },
        );
      }

      const legacyBridgePluginIds = new Set(
        registry
          .list()
          .filter((plugin) => resolvePluginKind(plugin) === 'legacy_bridge')
          .map((plugin) => plugin.id),
      );
      if (!isLegacyOwnedTool(tool, legacyBridgePluginIds)) {
        if (nativeRes.errorsByPlugin.has(serviceName)) {
          throw nativeRes.errorsByPlugin.get(serviceName)!;
        }
        if (nativeRes.errorsByPlugin.has('external')) {
          throw new Error(
            `EXTERNAL_GATHER_UNAVAILABLE: External connector runtime failed while resolving '${tool}'`,
          );
        }
      }
    }

    return deps.legacyGather(request);
  };
}
