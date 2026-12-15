import type { ServicePlugin } from '@wap/tool-schemas';
import {
  createLegacyServiceBridgePlugins,
  type LegacyServiceBridgeDeps,
} from './legacy-service-bridge.js';
import { PluginRegistry } from './registry.js';

export interface CreatePluginRegistryOptions {
  legacyBridgeDeps?: LegacyServiceBridgeDeps;
  extraPlugins?: readonly ServicePlugin[];
}

/** Registers LegacyServiceBridge plugins followed by any additional native/external plugins. */
export function registerServices(
  registry: PluginRegistry,
  options: CreatePluginRegistryOptions = {},
): PluginRegistry {
  for (const plugin of createLegacyServiceBridgePlugins(options.legacyBridgeDeps)) {
    registry.register(plugin);
  }
  for (const plugin of options.extraPlugins ?? []) {
    registry.register(plugin);
  }
  return registry;
}

/** Composition root that constructs and populates the per-server PluginRegistry instance. */
export function createPluginRegistry(
  options: CreatePluginRegistryOptions = {},
): PluginRegistry {
  return registerServices(new PluginRegistry(), options);
}
