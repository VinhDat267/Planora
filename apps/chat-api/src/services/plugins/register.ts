import {
  GITHUB_SERVICE,
  TRELLO_SERVICE,
  type DigestDestinationCapability,
  type PluginRoutingMetadata,
  type ServicePlugin,
} from '@wap/tool-schemas';
import {
  createLegacyServiceBridgePlugins,
  type LegacyServiceBridgeDeps,
} from './legacy-service-bridge.js';
import { createGitHubPlugin, type GitHubPluginDeps } from './native/github.js';
import { createTrelloPlugin, type TrelloPluginDeps } from './native/trello.js';
import { PluginRegistry } from './registry.js';

export interface NativePluginDepsMap {
  [GITHUB_SERVICE.id]?: GitHubPluginDeps;
  [TRELLO_SERVICE.id]?: TrelloPluginDeps;
}

export interface CreatePluginRegistryOptions {
  legacyBridgeDeps?: LegacyServiceBridgeDeps;
  nativePluginDeps?: NativePluginDepsMap;
  digestDestinations?: ReadonlyMap<string, DigestDestinationCapability>;
  extraPlugins?: readonly ServicePlugin[];
  externalConnectorHost?: ServicePlugin;
  trustedReplacements?: ReadonlyArray<{ pluginId: string; replacesPluginId: string }>;
}

export type RegisterServicesOptions = CreatePluginRegistryOptions;

function resolveGitHubPluginDeps(options: CreatePluginRegistryOptions): GitHubPluginDeps {
  const explicit = options.nativePluginDeps?.[GITHUB_SERVICE.id];
  const legacy = options.legacyBridgeDeps;
  if (!legacy) {
    return explicit ?? {};
  }
  return {
    credentialRepo: explicit?.credentialRepo ?? legacy.credentialRepo,
    encryptionKey: explicit?.encryptionKey ?? legacy.encryptionKey,
    githubTeamRepo: explicit?.githubTeamRepo ?? legacy.githubTeamRepo,
    githubOAuthClient: explicit?.githubOAuthClient ?? legacy.githubOAuthClient,
    githubTokens: explicit?.githubTokens ?? legacy.githubTokens,
    githubConnection: explicit?.githubConnection ?? legacy.githubConnection,
    ...(explicit?.githubApiBaseUrl !== undefined ? { githubApiBaseUrl: explicit.githubApiBaseUrl } : {}),
    ...(explicit?.createGitHubAdapter !== undefined ? { createGitHubAdapter: explicit.createGitHubAdapter } : {}),
    ...(explicit?.sandboxAdapterBuilder !== undefined ? { sandboxAdapterBuilder: explicit.sandboxAdapterBuilder } : {}),
    ...(explicit?.oauth !== undefined ? { oauth: explicit.oauth } : {}),
    ...(explicit?.routeOptions !== undefined ? { routeOptions: explicit.routeOptions } : {}),
    ...(explicit?.createRoutes !== undefined ? { createRoutes: explicit.createRoutes } : {}),
    ...(explicit?.digestSource !== undefined ? { digestSource: explicit.digestSource } : {}),
    ...(explicit?.enableDigestSource !== undefined ? { enableDigestSource: explicit.enableDigestSource } : {}),
    ...(explicit?.getDigestAdapter !== undefined ? { getDigestAdapter: explicit.getDigestAdapter } : {}),
  };
}

function resolveTrelloPluginDeps(options: CreatePluginRegistryOptions): TrelloPluginDeps {
  const explicit = options.nativePluginDeps?.[TRELLO_SERVICE.id];
  const legacy = options.legacyBridgeDeps;
  if (!legacy) {
    return explicit ?? {};
  }
  return {
    credentialRepo: explicit?.credentialRepo ?? legacy.credentialRepo,
    encryptionKey: explicit?.encryptionKey ?? legacy.encryptionKey,
    trelloTeamRepo: explicit?.trelloTeamRepo ?? legacy.trelloTeamRepo,
    trelloOAuthClient: explicit?.trelloOAuthClient ?? legacy.trelloOAuthClient,
    trelloTokens: explicit?.trelloTokens ?? legacy.trelloTokens,
    trelloConnection: explicit?.trelloConnection ?? legacy.trelloConnection,
    ...(explicit?.trelloApiBaseUrl !== undefined ? { trelloApiBaseUrl: explicit.trelloApiBaseUrl } : {}),
    ...(explicit?.createTrelloAdapter !== undefined ? { createTrelloAdapter: explicit.createTrelloAdapter } : {}),
    ...(explicit?.sandboxAdapterBuilder !== undefined ? { sandboxAdapterBuilder: explicit.sandboxAdapterBuilder } : {}),
    ...(explicit?.oauth !== undefined ? { oauth: explicit.oauth } : {}),
    ...(explicit?.routeOptions !== undefined ? { routeOptions: explicit.routeOptions } : {}),
    ...(explicit?.createRoutes !== undefined ? { createRoutes: explicit.createRoutes } : {}),
    ...(explicit?.digestSource !== undefined ? { digestSource: explicit.digestSource } : {}),
    ...(explicit?.enableDigestSource !== undefined ? { enableDigestSource: explicit.enableDigestSource } : {}),
    ...(explicit?.getDigestAdapter !== undefined ? { getDigestAdapter: explicit.getDigestAdapter } : {}),
  };
}

/** Registers built-in native plugins, remaining LegacyServiceBridge plugins, and any extra/external plugins. */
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

  const builtInNativePlugins: ServicePlugin[] = [
    createGitHubPlugin(resolveGitHubPluginDeps(options)),
    createTrelloPlugin(resolveTrelloPluginDeps(options)),
  ];
  const builtInNativeIds = new Set(builtInNativePlugins.map((plugin) => plugin.id));

  for (const plugin of createLegacyServiceBridgePlugins(legacyBridgeDeps, {
    excludeIds: builtInNativeIds,
  })) {
    registry.register(plugin);
  }
  for (const plugin of builtInNativePlugins) {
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
      plugin.routing?.scopeKey ??
      (plugin.auth && 'scopeKey' in plugin.auth && typeof plugin.auth.scopeKey === 'string'
        ? plugin.auth.scopeKey
        : undefined);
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
