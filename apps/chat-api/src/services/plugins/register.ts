import type {
  DigestDestinationCapability,
  PluginRoutingMetadata,
  ServicePlugin,
} from '@wap/tool-schemas';
import {
  createLegacyServiceBridgePlugins,
  type LegacyServiceBridgeDeps,
} from './legacy-service-bridge.js';
import { PluginRegistry } from './registry.js';

export interface CreatePluginRegistryOptions {
  legacyBridgeDeps?: LegacyServiceBridgeDeps;
  digestDestinations?: ReadonlyMap<string, DigestDestinationCapability>;
  extraPlugins?: readonly ServicePlugin[];
  externalConnectorHost?: ServicePlugin;
  trustedReplacements?: ReadonlyArray<{ pluginId: string; replacesPluginId: string }>;
}

export type RegisterServicesOptions = CreatePluginRegistryOptions;

/** Registers LegacyServiceBridge plugins followed by any additional native/external plugins. */
export function registerServices(
  registry: PluginRegistry,
  options: CreatePluginRegistryOptions = {},
): PluginRegistry {
  const mergedDigestDestinations =
    options.digestDestinations && options.legacyBridgeDeps?.digestDestinations
      ? new Map([
          ...options.legacyBridgeDeps.digestDestinations.entries(),
          ...options.digestDestinations.entries(),
        ])
      : options.digestDestinations ?? options.legacyBridgeDeps?.digestDestinations;

  const legacyBridgeDeps: LegacyServiceBridgeDeps | undefined = mergedDigestDestinations
    ? {
        ...options.legacyBridgeDeps,
        digestDestinations: mergedDigestDestinations,
      }
    : options.legacyBridgeDeps;

  for (const plugin of createLegacyServiceBridgePlugins(legacyBridgeDeps)) {
    registry.register(plugin);
  }
  for (const plugin of options.extraPlugins ?? []) {
    registry.register(plugin);
  }
  if (options.externalConnectorHost) {
    registry.register(options.externalConnectorHost);
  }
  for (const rule of options.trustedReplacements ?? []) {
    registry.allowTrustedReplacement(rule.pluginId, rule.replacesPluginId);
  }
  return registry;
}

/** Extracts dynamic routing metadata from registered non-legacy plugins for routeIntent. */
export function extractPluginRoutingMetadata(registry?: PluginRegistry): PluginRoutingMetadata[] {
  if (!registry) return [];
  const entries: PluginRoutingMetadata[] = [];
  for (const plugin of registry.list()) {
    const pluginKind = plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
    if (pluginKind === 'legacy_bridge') continue;
    if (!plugin.routing && pluginKind === 'external') continue;
    const scopeKey =
      plugin.auth && 'scopeKey' in plugin.auth && typeof plugin.auth.scopeKey === 'string'
        ? plugin.auth.scopeKey
        : undefined;
    entries.push({
      pluginId: plugin.id,
      displayName: plugin.displayName,
      pluginKind,
      connection: plugin.ui.connectMode === 'oauth2' ? 'personal' : 'shared',
      ...(scopeKey ? { scopeKey } : {}),
      keywords: plugin.routing?.keywords?.length ? [...plugin.routing.keywords] : [plugin.id],
      ...(plugin.routing?.fallbackKeywords ? { fallbackKeywords: [...plugin.routing.fallbackKeywords] } : {}),
      ...(plugin.routing?.intentPatterns ? { intentPatterns: [...plugin.routing.intentPatterns] } : {}),
      ...(plugin.routing?.replacesPluginId ? { replacesPluginId: plugin.routing.replacesPluginId } : {}),
      ...(plugin.routing?.trustedReplacement !== undefined
        ? { trustedReplacement: plugin.routing.trustedReplacement }
        : {}),
      ...(plugin.routing?.preferPersonalOverShared !== undefined
        ? { preferPersonalOverShared: plugin.routing.preferPersonalOverShared }
        : {}),
    });
  }
  return entries;
}

/** Composition root that constructs and populates the per-server PluginRegistry instance. */
export function createPluginRegistry(
  options: CreatePluginRegistryOptions = {},
): PluginRegistry {
  return registerServices(new PluginRegistry(), options);
}
