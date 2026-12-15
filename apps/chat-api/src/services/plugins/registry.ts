import type {
  AdapterExecutor,
  GenericConnectionBinding,
  PluginExecutionContext,
  PluginKind,
  PluginRuntimeContext,
  ResolvedPluginRuntime,
  ServicePlugin,
  ToolDefinition,
} from '@wap/tool-schemas';

const VALID_PLUGIN_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const EXT_BINDING_KEY_PATTERN =
  /^ext:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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
  createAdapter(bindingKey: string, execCtx: PluginExecutionContext): Promise<AdapterExecutor>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
    if (!isPlainRecord(plugin) || typeof plugin.resolveRuntime !== 'function') {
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
    ctx.signal?.throwIfAborted();

    const runtimeCtx: PluginRuntimeContext = Object.freeze({ ...ctx });
    const registered = [...this.plugins.values()];
    const resolvedEntries = await Promise.all(
      registered.map(async (plugin) => ({
        plugin,
        runtime: await plugin.resolveRuntime(runtimeCtx),
      })),
    );

    const tools: ToolDefinition[] = [];
    const toolMap = new Map<string, ToolDefinition>();
    const bindings: Record<string, GenericConnectionBinding> = {};
    const toolBindings: Record<string, string> = {};
    const pluginByTool = new Map<string, ServicePlugin>();
    const pluginKindByTool = new Map<string, PluginKind>();
    const approvedDefinitionHashes = new Map<string, string>();
    const bindingOwners = new Map<
      string,
      { plugin: ServicePlugin; runtime: ResolvedPluginRuntime }
    >();

    for (const { plugin, runtime } of resolvedEntries) {
      if (runtime === null) {
        continue;
      }
      if (!isPlainRecord(runtime)) {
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
      if (!isPlainRecord(runtime.bindings)) {
        throw new Error(`Plugin '${plugin.id}' runtime.bindings must be a plain object`);
      }
      if (!Array.isArray(runtime.tools)) {
        throw new Error(`Plugin '${plugin.id}' runtime.tools must be an array`);
      }
      if (!isPlainRecord(runtime.toolBindings)) {
        throw new Error(`Plugin '${plugin.id}' runtime.toolBindings must be a plain object`);
      }

      for (const [bindingKey, binding] of Object.entries(runtime.bindings)) {
        assertValidBindingKey(plugin, bindingKey);
        if (!isPlainRecord(binding)) {
          throw new Error(
            `Plugin '${plugin.id}' binding '${bindingKey}' must be an object`,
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
        if (bindingOwners.has(bindingKey) || Object.hasOwn(bindings, bindingKey)) {
          throw new Error(`Duplicate bindingKey '${bindingKey}'`);
        }

        bindings[bindingKey] = binding as unknown as GenericConnectionBinding;
        bindingOwners.set(bindingKey, { plugin, runtime });
      }

      const pluginKind = resolvePluginKind(plugin);
      const declaredToolsInPlugin = new Set<string>();

      for (const rawTool of runtime.tools) {
        if (!isPlainRecord(rawTool) || typeof rawTool.name !== 'string') {
          throw new Error(`Plugin '${plugin.id}' declared an invalid tool entry`);
        }
        const toolName = rawTool.name;
        assertSafeKey(toolName, 'tool.name');

        if (rawTool.sideEffect !== 'read' && rawTool.sideEffect !== 'write') {
          throw new Error(
            `Tool '${toolName}' from plugin '${plugin.id}' must declare explicit sideEffect ('read' | 'write')`,
          );
        }
        if (declaredToolsInPlugin.has(toolName) || toolMap.has(toolName)) {
          throw new Error(`Duplicate tool.name '${toolName}'`);
        }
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

        const tool = rawTool as unknown as ToolDefinition;
        declaredToolsInPlugin.add(toolName);
        tools.push(tool);
        toolMap.set(toolName, tool);
        toolBindings[toolName] = targetBindingKey;
        pluginByTool.set(toolName, plugin);
        pluginKindByTool.set(toolName, pluginKind);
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

      if (runtime.approvedDefinitionHashes !== undefined) {
        if (!isPlainRecord(runtime.approvedDefinitionHashes)) {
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
          approvedDefinitionHashes.set(toolName, hash);
        }
      }
    }

    return {
      tools,
      toolMap,
      bindings,
      toolBindings,
      pluginByTool,
      pluginKindByTool,
      approvedDefinitionHashes,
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
  }
}
