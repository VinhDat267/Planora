import {
  isPlainObject,
  type AdapterExecutor,
  type GenericConnectionBinding,
  type PluginExecutionContext,
  type PluginKind,
  type PluginRuntimeContext,
  type ResolvedPluginRuntime,
  type ServicePlugin,
  type ToolDefinition,
} from '@wap/tool-schemas';

import {
  EXT_BINDING_KEY_PATTERN,
  ToolOwnershipConflictError,
  assertNonLegacyToolOwnership,
  extractExternalConnectorUuid,
  validateExternalBindingConsistency,
} from './tool-ownership.js';

const VALID_PLUGIN_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const VALID_PLUGIN_KINDS = new Set<PluginKind>(['native', 'legacy_bridge', 'external']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface MergedPluginRuntime {
  readonly tools: ToolDefinition[];
  readonly toolMap: ReadonlyMap<string, ToolDefinition>;
  readonly bindings: Record<string, GenericConnectionBinding>;
  readonly toolBindings: Record<string, string>;
  readonly pluginByTool: ReadonlyMap<string, ServicePlugin>;
  readonly pluginKindByTool: ReadonlyMap<string, PluginKind>;
  readonly approvedDefinitionHashes: ReadonlyMap<string, string>;
  readonly terminalOnlyTools: ReadonlySet<string>;
  createAdapter(bindingKey: string, execCtx: PluginExecutionContext): Promise<AdapterExecutor>;
}

export interface ResolveForPluginsOptions {
  pluginIds?: ReadonlySet<string>;
  kinds?: ReadonlySet<PluginKind>;
  faultIsolate?: boolean;
}

export interface ScopedPluginResolution {
  readonly runtime: MergedPluginRuntime;
  readonly errorsByPlugin: ReadonlyMap<string, Error>;
  readonly resolvedPluginIds: ReadonlySet<string>;
  readonly toolConflicts: ReadonlyMap<string, readonly string[]>;
}

interface StagedPluginEntry {
  readonly plugin: ServicePlugin;
  readonly pluginKind: PluginKind;
  readonly runtime: ResolvedPluginRuntime;
  readonly stagedBindings: Array<[string, GenericConnectionBinding]>;
  readonly stagedTools: ToolDefinition[];
  readonly stagedToolBindings: Array<[string, string]>;
  readonly stagedHashes: Array<[string, string]>;
  readonly stagedTerminalOnlyTools: string[];
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function assertSafeKey(key: string, label: string): void {
  if (typeof key !== 'string' || key.length === 0 || FORBIDDEN_KEYS.has(key)) {
    throw new Error(`Invalid ${label}: '${String(key)}'`);
  }
}

function resolvePluginKind(plugin: ServicePlugin): PluginKind {
  return plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
}

function assertValidBindingKey(plugin: ServicePlugin, bindingKey: string): void {
  assertSafeKey(bindingKey, 'bindingKey');
  const isExternal = resolvePluginKind(plugin) === 'external';
  if (isExternal) {
    if (!EXT_BINDING_KEY_PATTERN.test(bindingKey)) {
      throw new Error(
        `External plugin '${plugin.id}' bindingKey must match 'ext:<uuid>', got '${bindingKey}'`,
      );
    }
    return;
  }

  const exact = `native:${plugin.id}`;
  const scopedPrefix = `native:${plugin.id}:`;
  const isValidNative =
    bindingKey === exact ||
    (bindingKey.startsWith(scopedPrefix) && bindingKey.length > scopedPrefix.length);
  if (!isValidNative) {
    throw new Error(
      `Plugin '${plugin.id}' bindingKey must be '${exact}' or '${scopedPrefix}<scope>', got '${bindingKey}'`,
    );
  }
}

/**
 * Per-request plugin registry that validates plugin registrations, enforces
 * fail-closed binding/tool ownership invariants, and never caches runtimes or credentials.
 */
export class PluginRegistry {
  private readonly plugins = new Map<string, ServicePlugin>();
  private readonly trustedReplacements: Array<{ pluginId: string; replacesPluginId: string }> = [];

  register(plugin: ServicePlugin): this {
    if (!isObjectLike(plugin) || typeof plugin.resolveRuntime !== 'function') {
      throw new Error('Invalid ServicePlugin: missing resolveRuntime()');
    }
    if (typeof plugin.id !== 'string' || !VALID_PLUGIN_ID.test(plugin.id)) {
      throw new Error(`Invalid plugin.id: '${String(plugin.id)}'`);
    }
    if (plugin.kind !== undefined && !VALID_PLUGIN_KINDS.has(plugin.kind)) {
      throw new Error(`Invalid plugin.kind '${String(plugin.kind)}' for plugin '${plugin.id}'`);
    }
    if (plugin.id === 'external' && plugin.kind !== undefined && plugin.kind !== 'external') {
      throw new Error(
        `Plugin 'external' must use kind 'external' (received '${plugin.kind}')`,
      );
    }
    if (
      resolvePluginKind(plugin) === 'external' &&
      this.trustedReplacements.some((rule) => rule.pluginId === plugin.id)
    ) {
      throw new Error(
        `External plugin '${plugin.id}' cannot be authorized as a trusted replacement`,
      );
    }
    if (this.plugins.has(plugin.id)) {
      throw new Error(`Duplicate plugin.id '${plugin.id}'`);
    }
    this.plugins.set(plugin.id, plugin);
    return this;
  }

  get(pluginId: string): ServicePlugin | undefined {
    return this.plugins.get(pluginId);
  }

  list(): readonly ServicePlugin[] {
    return [...this.plugins.values()];
  }

  allowTrustedReplacement(pluginId: string, replacesPluginId: string): this {
    if (
      typeof pluginId !== 'string' ||
      !VALID_PLUGIN_ID.test(pluginId) ||
      pluginId === 'external' ||
      typeof replacesPluginId !== 'string' ||
      !VALID_PLUGIN_ID.test(replacesPluginId) ||
      pluginId === replacesPluginId
    ) {
      throw new Error(`Invalid trusted replacement rule '${String(pluginId)}' -> '${String(replacesPluginId)}'`);
    }
    const plugin = this.plugins.get(pluginId);
    if (plugin && resolvePluginKind(plugin) === 'external') {
      throw new Error(`External plugin '${pluginId}' cannot be authorized as a trusted replacement`);
    }
    if (!this.trustedReplacements.some((r) => r.pluginId === pluginId && r.replacesPluginId === replacesPluginId)) {
      this.trustedReplacements.push({ pluginId, replacesPluginId });
    }
    return this;
  }

  getTrustedReplacements(): ReadonlyArray<{ pluginId: string; replacesPluginId: string }> {
    return [...this.trustedReplacements];
  }

  async resolve(ctx: PluginRuntimeContext): Promise<MergedPluginRuntime> {
    const { runtime } = await this.resolveForPlugins(ctx, { faultIsolate: false });
    return runtime;
  }

  async resolveForPlugins(
    ctx: PluginRuntimeContext,
    options: ResolveForPluginsOptions = {},
  ): Promise<ScopedPluginResolution> {
    ctx.signal?.throwIfAborted();

    const runtimeCtx: PluginRuntimeContext = Object.freeze({ ...ctx });
    const selected = [...this.plugins.values()].filter((plugin) => {
      if (options.pluginIds && !options.pluginIds.has(plugin.id)) {
        return false;
      }
      if (options.kinds && !options.kinds.has(resolvePluginKind(plugin))) {
        return false;
      }
      return true;
    });

    const faultIsolate = options.faultIsolate === true;
    const errorsByPlugin = new Map<string, Error>();
    const resolvedPluginIds = new Set<string>();

    let resolvedEntries: Array<{
      plugin: ServicePlugin;
      runtime: ResolvedPluginRuntime | null;
      rejected?: unknown;
    }>;

    if (faultIsolate) {
      const settled = await Promise.allSettled(
        selected.map(async (plugin) => ({
          plugin,
          runtime: await plugin.resolveRuntime(runtimeCtx),
        })),
      );
      ctx.signal?.throwIfAborted();
      resolvedEntries = settled.map((result, idx) =>
        result.status === 'fulfilled'
          ? result.value
          : { plugin: selected[idx]!, runtime: null, rejected: result.reason },
      );
    } else {
      const entries = await Promise.all(
        selected.map(async (plugin) => ({
          plugin,
          runtime: await plugin.resolveRuntime(runtimeCtx),
        })),
      );
      resolvedEntries = entries;
    }

    const legacyBridgePluginIds = new Set<string>(
      [...this.plugins.values()]
        .filter((plugin) => resolvePluginKind(plugin) === 'legacy_bridge')
        .map((plugin) => plugin.id),
    );
    const tools: ToolDefinition[] = [];
    const toolMap = new Map<string, ToolDefinition>();
    const bindings: Record<string, GenericConnectionBinding> = {};
    const toolBindings: Record<string, string> = {};
    const pluginByTool = new Map<string, ServicePlugin>();
    const pluginKindByTool = new Map<string, PluginKind>();
    const approvedDefinitionHashes = new Map<string, string>();
    const terminalOnlyTools = new Set<string>();
    const bindingOwners = new Map<
      string,
      { plugin: ServicePlugin; runtime: ResolvedPluginRuntime }
    >();

    const stagePlugin = (
      plugin: ServicePlugin,
      runtime: ResolvedPluginRuntime | null,
    ): StagedPluginEntry | null => {
      if (runtime === null) {
        resolvedPluginIds.add(plugin.id);
        return null;
      }
      if (!isObjectLike(runtime)) {
        throw new Error(`Plugin '${plugin.id}' returned an invalid runtime`);
      }
      if (runtime.pluginId !== plugin.id) {
        throw new Error(
          `Plugin '${plugin.id}' returned mismatched runtime.pluginId '${String(runtime.pluginId)}'`,
        );
      }
      if (typeof runtime.createAdapter !== 'function') {
        throw new Error(`Plugin '${plugin.id}' runtime is missing createAdapter()`);
      }
      if (!isPlainObject(runtime.bindings)) {
        throw new Error(`Plugin '${plugin.id}' runtime.bindings must be a plain object`);
      }
      if (!Array.isArray(runtime.tools)) {
        throw new Error(`Plugin '${plugin.id}' runtime.tools must be an array`);
      }
      if (!isPlainObject(runtime.toolBindings)) {
        throw new Error(`Plugin '${plugin.id}' runtime.toolBindings must be a plain object`);
      }

      const pluginKind = resolvePluginKind(plugin);
      const stagedBindings: Array<[string, GenericConnectionBinding]> = [];
      const stagedBindingKeys = new Set<string>();
      for (const [bindingKey, binding] of Object.entries(runtime.bindings)) {
        assertValidBindingKey(plugin, bindingKey);
        if (!isPlainObject(binding)) {
          throw new Error(
            `Plugin '${plugin.id}' binding '${bindingKey}' must be a plain object`,
          );
        }
        if (binding.bindingKey !== bindingKey) {
          throw new Error(
            `Plugin '${plugin.id}' binding '${bindingKey}' has mismatched binding.bindingKey '${String(binding.bindingKey)}'`,
          );
        }
        if (binding.pluginId !== plugin.id) {
          throw new Error(
            `Plugin '${plugin.id}' binding '${bindingKey}' has mismatched binding.pluginId '${String(binding.pluginId)}'`,
          );
        }
        if (pluginKind === 'external') {
          const expectedConnectorId = extractExternalConnectorUuid(bindingKey);
          if (!expectedConnectorId) {
            throw new Error(
              `External plugin '${plugin.id}' bindingKey must match 'ext:<uuid>', got '${bindingKey}'`,
            );
          }
          const consistency = validateExternalBindingConsistency(binding, expectedConnectorId);
          if (!consistency.ok) {
            throw new Error(`Plugin '${plugin.id}' ${consistency.reason}`);
          }
        }
        if (binding.definitionHashes !== undefined) {
          if (!isPlainObject(binding.definitionHashes)) {
            throw new Error(
              `Plugin '${plugin.id}' binding '${bindingKey}' definitionHashes must be a plain object`,
            );
          }
          for (const [hashTool, hashVal] of Object.entries(binding.definitionHashes)) {
            assertSafeKey(hashTool, 'binding.definitionHashes key');
            if (typeof hashVal !== 'string' || hashVal.length === 0) {
              throw new Error(
                `Plugin '${plugin.id}' binding '${bindingKey}' definitionHashes['${hashTool}'] must be a non-empty string`,
              );
            }
          }
        }
        if (stagedBindingKeys.has(bindingKey)) {
          throw new Error(`Duplicate bindingKey '${bindingKey}'`);
        }

        stagedBindingKeys.add(bindingKey);
        stagedBindings.push([bindingKey, binding as unknown as GenericConnectionBinding]);
      }

      const declaredToolsInPlugin = new Set<string>();
      const stagedTools: ToolDefinition[] = [];
      const stagedToolBindings: Array<[string, string]> = [];
      const ownershipConflicts: string[] = [];

      // Validate tool shape & non-legacy ownership across ALL tools before toolBindings checks
      // so missing toolBindings never shadows ToolOwnershipConflictError or drops subsequent conflicts.
      for (const rawTool of runtime.tools) {
        if (!isObjectLike(rawTool) || typeof rawTool.name !== 'string') {
          throw new Error(`Plugin '${plugin.id}' declared an invalid tool entry`);
        }
        const toolName = rawTool.name;
        assertSafeKey(toolName, 'tool.name');

        if (rawTool.sideEffect !== 'read' && rawTool.sideEffect !== 'write') {
          throw new Error(
            `Tool '${toolName}' from plugin '${plugin.id}' must declare explicit sideEffect ('read' | 'write')`,
          );
        }
        if (declaredToolsInPlugin.has(toolName)) {
          throw new Error(`Duplicate tool.name '${toolName}'`);
        }
        declaredToolsInPlugin.add(toolName);

        try {
          assertNonLegacyToolOwnership(plugin, pluginKind, toolName, this.trustedReplacements, {
            legacyBridgePluginIds,
          });
        } catch (err) {
          if (err instanceof ToolOwnershipConflictError) {
            ownershipConflicts.push(toolName);
          } else {
            throw err;
          }
        }
      }

      if (ownershipConflicts.length > 0) {
        throw new ToolOwnershipConflictError(
          ownershipConflicts[0]!,
          plugin.id,
          undefined,
          ownershipConflicts,
        );
      }

      for (const rawTool of runtime.tools) {
        const tool = rawTool as unknown as ToolDefinition;
        const toolName = tool.name;
        if (!Object.hasOwn(runtime.toolBindings, toolName)) {
          throw new Error(
            `Tool '${toolName}' from plugin '${plugin.id}' is missing toolBindings entry`,
          );
        }
        const targetBindingKey = runtime.toolBindings[toolName];
        if (
          typeof targetBindingKey !== 'string' ||
          !Object.hasOwn(runtime.bindings, targetBindingKey)
        ) {
          throw new Error(
            `Tool '${toolName}' from plugin '${plugin.id}' points to undeclared bindingKey '${String(targetBindingKey)}'`,
          );
        }

        stagedTools.push(tool);
        stagedToolBindings.push([toolName, targetBindingKey]);
      }

      for (const [toolName, targetBindingKey] of Object.entries(runtime.toolBindings)) {
        assertSafeKey(toolName, 'toolBindings key');
        if (!declaredToolsInPlugin.has(toolName)) {
          throw new Error(
            `Plugin '${plugin.id}' toolBindings entry '${toolName}' does not match any declared tool`,
          );
        }
        if (
          typeof targetBindingKey !== 'string' ||
          !Object.hasOwn(runtime.bindings, targetBindingKey)
        ) {
          throw new Error(
            `Plugin '${plugin.id}' toolBindings['${toolName}'] points to undeclared bindingKey '${String(targetBindingKey)}'`,
          );
        }
      }

      const stagedHashes: Array<[string, string]> = [];
      const runtimeHashMap = new Map<string, string>();
      if (runtime.approvedDefinitionHashes !== undefined) {
        if (!isPlainObject(runtime.approvedDefinitionHashes)) {
          throw new Error(
            `Plugin '${plugin.id}' runtime.approvedDefinitionHashes must be a plain object`,
          );
        }
        for (const [toolName, hash] of Object.entries(runtime.approvedDefinitionHashes)) {
          assertSafeKey(toolName, 'approvedDefinitionHashes key');
          if (!declaredToolsInPlugin.has(toolName)) {
            throw new Error(
              `Plugin '${plugin.id}' approvedDefinitionHashes entry '${toolName}' does not match any declared tool`,
            );
          }
          if (typeof hash !== 'string' || hash.length === 0) {
            throw new Error(
              `Plugin '${plugin.id}' approvedDefinitionHashes['${toolName}'] must be a non-empty string`,
            );
          }
          stagedHashes.push([toolName, hash]);
          runtimeHashMap.set(toolName, hash);
        }
      }

      if (pluginKind === 'external') {
        for (const [toolName, targetBindingKey] of stagedToolBindings) {
          const runtimeHash = runtimeHashMap.get(toolName);
          const targetBinding = runtime.bindings[targetBindingKey] as unknown as Record<
            string,
            unknown
          >;
          const bindingHashes = isPlainObject(targetBinding?.definitionHashes)
            ? (targetBinding.definitionHashes as Record<string, unknown>)
            : undefined;
          const bindingHash =
            bindingHashes && Object.hasOwn(bindingHashes, toolName)
              ? bindingHashes[toolName]
              : undefined;
          if (
            runtimeHash !== undefined &&
            typeof bindingHash === 'string' &&
            bindingHash.length > 0 &&
            runtimeHash !== bindingHash
          ) {
            throw new Error(
              `Plugin '${plugin.id}' approvedDefinitionHashes['${toolName}'] mismatches binding.definitionHashes['${toolName}']`,
            );
          }
          const effectiveHash =
            runtimeHash ??
            (typeof bindingHash === 'string' && bindingHash.length > 0 ? bindingHash : undefined);
          if (!effectiveHash) {
            throw new Error(
              `External tool '${toolName}' from plugin '${plugin.id}' is missing a non-empty approvedDefinitionHash`,
            );
          }
          if (!runtimeHashMap.has(toolName)) {
            stagedHashes.push([toolName, effectiveHash]);
          }
        }
      }

      const stagedTerminalOnlyTools: string[] = [];
      if (runtime.terminalOnlyTools !== undefined) {
        if (!(runtime.terminalOnlyTools instanceof Set) && !Array.isArray(runtime.terminalOnlyTools)) {
          throw new Error(
            `Plugin '${plugin.id}' runtime.terminalOnlyTools must be a Set or an array of strings`,
          );
        }
        for (const toolName of runtime.terminalOnlyTools) {
          assertSafeKey(toolName, 'terminalOnlyTools entry');
          stagedTerminalOnlyTools.push(toolName);
        }
      }

      return {
        plugin,
        pluginKind,
        runtime,
        stagedBindings,
        stagedTools,
        stagedToolBindings,
        stagedHashes,
        stagedTerminalOnlyTools,
      };
    };

    // Stage 1: Independent per-plugin self-validation & staging
    const stagedPlugins: StagedPluginEntry[] = [];
    for (const entry of resolvedEntries) {
      if ('rejected' in entry && entry.rejected !== undefined) {
        errorsByPlugin.set(entry.plugin.id, toError(entry.rejected));
        continue;
      }
      if (faultIsolate) {
        try {
          const staged = stagePlugin(entry.plugin, entry.runtime);
          if (staged) stagedPlugins.push(staged);
        } catch (err) {
          errorsByPlugin.set(entry.plugin.id, toError(err));
        }
      } else {
        const staged = stagePlugin(entry.plugin, entry.runtime);
        if (staged) stagedPlugins.push(staged);
      }
    }

    // Stage 2: Order-independent cross-plugin conflict detection
    const toolClaimants = new Map<string, string[]>();
    const bindingClaimants = new Map<string, string[]>();
    for (const staged of stagedPlugins) {
      for (const [bindingKey] of staged.stagedBindings) {
        const list = bindingClaimants.get(bindingKey);
        if (list) list.push(staged.plugin.id);
        else bindingClaimants.set(bindingKey, [staged.plugin.id]);
      }
      for (const tool of staged.stagedTools) {
        const list = toolClaimants.get(tool.name);
        if (list) list.push(staged.plugin.id);
        else toolClaimants.set(tool.name, [staged.plugin.id]);
      }
    }

    const toolConflicts = new Map<string, readonly string[]>();
    for (const [toolName, claimants] of toolClaimants) {
      if (claimants.length > 1) {
        toolConflicts.set(toolName, Object.freeze([...claimants]));
      }
    }
    const bindingConflicts = new Map<string, readonly string[]>();
    for (const [bindingKey, claimants] of bindingClaimants) {
      if (claimants.length > 1) {
        bindingConflicts.set(bindingKey, Object.freeze([...claimants]));
      }
    }

    if (!faultIsolate) {
      if (bindingConflicts.size > 0) {
        const [firstKey] = bindingConflicts.entries().next().value!;
        throw new Error(`Duplicate bindingKey '${firstKey}'`);
      }
      if (toolConflicts.size > 0) {
        const [firstTool, claimants] = toolConflicts.entries().next().value!;
        throw new ToolOwnershipConflictError(
          firstTool,
          claimants[1]!,
          `Duplicate tool.name '${firstTool}' declared by multiple plugins (${claimants.join(', ')})`,
          [...toolConflicts.keys()],
        );
      }
    } else {
      for (const [toolName, claimants] of toolConflicts) {
        for (const claimantId of claimants) {
          if (!errorsByPlugin.has(claimantId)) {
            const toolsForClaimant = [...toolConflicts.entries()]
              .filter(([, ids]) => ids.includes(claimantId))
              .map(([name]) => name);
            errorsByPlugin.set(
              claimantId,
              new ToolOwnershipConflictError(
                toolName,
                claimantId,
                `TOOL_OWNERSHIP_CONFLICT: Duplicate tool.name '${toolName}' declared by multiple plugins (${claimants.join(', ')})`,
                toolsForClaimant,
              ),
            );
          }
        }
      }
      for (const [bindingKey, claimants] of bindingConflicts) {
        for (const claimantId of claimants) {
          if (!errorsByPlugin.has(claimantId)) {
            errorsByPlugin.set(
              claimantId,
              new Error(
                `Duplicate bindingKey '${bindingKey}' declared by multiple plugins (${claimants.join(', ')})`,
              ),
            );
          }
        }
      }
    }

    // Commit only non-contested tools & bindings
    for (const staged of stagedPlugins) {
      const stagedToolBindingMap = new Map(staged.stagedToolBindings);
      const survivingTools = staged.stagedTools.filter((tool) => {
        const bKey = stagedToolBindingMap.get(tool.name);
        return !toolConflicts.has(tool.name) && (!bKey || !bindingConflicts.has(bKey));
      });
      const survivingToolNames = new Set(survivingTools.map((t) => t.name));
      const survivingBindingKeys = new Set(
        survivingTools.map((t) => stagedToolBindingMap.get(t.name)!),
      );
      const hasBindingConflict = staged.stagedBindings.some(([key]) => bindingConflicts.has(key));

      for (const [bindingKey, binding] of staged.stagedBindings) {
        if (
          !bindingConflicts.has(bindingKey) &&
          (staged.stagedTools.length === 0 || survivingBindingKeys.has(bindingKey))
        ) {
          bindings[bindingKey] = binding;
          bindingOwners.set(bindingKey, { plugin: staged.plugin, runtime: staged.runtime });
        }
      }
      for (const tool of survivingTools) {
        tools.push(tool);
        toolMap.set(tool.name, tool);
        pluginByTool.set(tool.name, staged.plugin);
        pluginKindByTool.set(tool.name, staged.pluginKind);
      }
      for (const [toolName, targetBindingKey] of staged.stagedToolBindings) {
        if (survivingToolNames.has(toolName)) {
          toolBindings[toolName] = targetBindingKey;
        }
      }
      for (const [toolName, hash] of staged.stagedHashes) {
        if (survivingToolNames.has(toolName)) {
          approvedDefinitionHashes.set(toolName, hash);
        }
      }
      for (const toolName of staged.stagedTerminalOnlyTools) {
        if (!toolConflicts.has(toolName) && (survivingToolNames.has(toolName) || staged.stagedTools.length === 0)) {
          terminalOnlyTools.add(toolName);
        }
      }
      if (!hasBindingConflict && (survivingTools.length > 0 || staged.stagedTools.length === 0)) {
        resolvedPluginIds.add(staged.plugin.id);
      }
    }

    const mergedRuntime: MergedPluginRuntime = {
      tools,
      toolMap,
      bindings,
      toolBindings,
      pluginByTool,
      pluginKindByTool,
      approvedDefinitionHashes,
      terminalOnlyTools,
      createAdapter: async (bindingKey: string, execCtx: PluginExecutionContext) => {
        if (typeof bindingKey !== 'string' || !bindingOwners.has(bindingKey)) {
          throw new Error(`Unknown bindingKey '${String(bindingKey)}'`);
        }
        const owner = bindingOwners.get(bindingKey)!;
        const adapter = await owner.runtime.createAdapter(bindingKey, execCtx);
        if (!adapter || typeof adapter.execute !== 'function') {
          throw new Error(
            `Plugin '${owner.plugin.id}' createAdapter('${bindingKey}') returned an invalid adapter`,
          );
        }
        return adapter;
      },
    };

    return {
      runtime: mergedRuntime,
      errorsByPlugin,
      resolvedPluginIds,
      toolConflicts,
    };
  }
}
