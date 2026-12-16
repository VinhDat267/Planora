import type {
  PluginExecutionContext,
  PluginKind,
  WorkspaceMode,
} from '@wap/tool-schemas';
import type { PluginRegistry } from './registry.js';
import {
  ToolOwnershipConflictError,
  getToolServicePrefix,
  isLegacyOwnedTool,
} from './tool-ownership.js';

export interface GatherActor {
  userId: string;
  workspaceId?: string | null;
  workspaceMode?: WorkspaceMode;
  jiraContext?: boolean;
}

export interface GatherSearchRequest {
  tool: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  actor?: GatherActor;
}

export interface PluginAwareGatherSearchDeps {
  pluginRegistry?: PluginRegistry | (() => PluginRegistry | undefined);
  hasWorkspaceRepo?: boolean;
  runtimeMode?: 'sandbox' | 'live';
  legacyGather: (request: GatherSearchRequest) => Promise<unknown>;
}

function resolvePluginKind(plugin: { id: string; kind?: PluginKind }): PluginKind {
  return plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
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

/**
 * Routes Gather read lookups through native plugins in PluginRegistry when present,
 * unconditionally blocks external connector tools during Gather, enforces read-only
 * execution, and preserves legacy Gather guards via delegation.
 */
export function createPluginAwareGatherSearch(
  deps: PluginAwareGatherSearchDeps,
): (request: GatherSearchRequest) => Promise<unknown> {
  return async (request: GatherSearchRequest): Promise<unknown> => {
    const { tool, args, signal, actor } = request;
    if (typeof tool !== 'string' || tool.length === 0) {
      throw new Error('Gather tool name must be a non-empty string');
    }

    if (tool.startsWith('ext.')) {
      throw new Error(
        'EXTERNAL_GATHER_DISABLED: External connector tools cannot run during automatic Gather',
      );
    }

    const registry =
      typeof deps.pluginRegistry === 'function' ? deps.pluginRegistry() : deps.pluginRegistry;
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
          workspaceId,
          runtimeMode: deps.runtimeMode,
          phase: 'planning',
          actorId: actor?.userId,
          signal,
        },
        { kinds: new Set<PluginKind>(['native', 'external']), faultIsolate: true },
      );

      if (nativeRes.toolConflicts.has(tool)) {
        const claimants = nativeRes.toolConflicts.get(tool)!;
        throw new ToolOwnershipConflictError(
          tool,
          claimants[0]!,
          `TOOL_OWNERSHIP_CONFLICT: Tool '${tool}' is claimed by multiple plugins (${claimants.join(', ')})`,
          nativeRes.toolConflicts.keys(),
        );
      }

      for (const err of nativeRes.errorsByPlugin.values()) {
        if (
          err instanceof ToolOwnershipConflictError &&
          (err.toolName === tool || err.conflictingTools.has(tool))
        ) {
          throw err;
        }
      }

      const toolDef = nativeRes.runtime.toolMap.get(tool);
      if (toolDef) {
        if (nativeRes.runtime.pluginKindByTool.get(tool) === 'external') {
          throw new Error(
            'EXTERNAL_GATHER_DISABLED: External connector tools cannot run during automatic Gather',
          );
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
          workspaceId,
          runtimeMode: deps.runtimeMode,
          phase: 'planning',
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
      const legacyBridgePluginIds = new Set(
        registry
          .list()
          .filter((plugin) => resolvePluginKind(plugin) === 'legacy_bridge')
          .map((plugin) => plugin.id),
      );
      if (
        !isLegacyOwnedTool(tool, legacyBridgePluginIds) &&
        nativeRes.errorsByPlugin.has(serviceName)
      ) {
        throw nativeRes.errorsByPlugin.get(serviceName)!;
      }
    }

    return deps.legacyGather(request);
  };
}
