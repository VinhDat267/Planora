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
  type PluginKind,
  type ServicePlugin,
  type WorkspaceMode,
} from '@wap/tool-schemas';

export const EXT_BINDING_KEY_PATTERN =
  /^ext:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export interface TrustedReplacementRule {
  readonly pluginId: string;
  readonly replacesPluginId: string;
}

export interface AssertNonLegacyToolOwnershipOptions {
  readonly legacyBridgePluginIds?: ReadonlySet<string>;
}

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

export function getToolServicePrefix(toolName: string): string {
  const dot = toolName.indexOf('.');
  return dot === -1 ? toolName : toolName.slice(0, dot);
}

export interface NativeRegistryInspectable {
  list(): readonly Pick<ServicePlugin, 'id' | 'kind'>[];
  getTrustedReplacements?: () => ReadonlyArray<TrustedReplacementRule>;
}

export interface RuntimeFeatureFlagContext {
  readonly jiraAvailable?: boolean;
  readonly jiraLlmEgressEnabled?: boolean;
  readonly workspaceMode?: WorkspaceMode;
  readonly workspaceId?: string | null;
  readonly jiraContext?: boolean;
}

/**
 * Resolves a plugin's effective kind, defaulting non-external plugins with omitted
 * `kind` to `'native'` and `'external'` to `'external'`.
 */
export function resolvePluginKind(plugin: Pick<ServicePlugin, 'id' | 'kind'>): PluginKind {
  return plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
}

/**
 * Unified server-side feature-flag evaluator enforcing G2A containment across
 * catalog resolution, Gather, ChatService plan-binding, and ExecutionService.
 */
export function evaluateRuntimeFeatureFlag(
  flag: string,
  ctx: RuntimeFeatureFlagContext,
): boolean {
  if (flag === 'jiraContext') {
    return ctx.jiraContext === true;
  }
  if (flag === 'jiraPlanningAllowed') {
    return (
      ctx.jiraAvailable !== false &&
      ctx.jiraLlmEgressEnabled !== false &&
      ctx.jiraContext === true &&
      ctx.workspaceMode === 'organization' &&
      Boolean(ctx.workspaceId)
    );
  }
  return false;
}

/**
 * Returns the set of plugin IDs registered as `kind: 'native'` purely from
 * registration metadata (even when runtime resolution returns null or empty).
 * Unlike `resolveNativePluginIds`, this excludes `legacy_bridge` and `external`.
 */
export function registeredNativeIds(registry?: NativeRegistryInspectable): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!registry) return ids;
  for (const plugin of registry.list()) {
    if (resolvePluginKind(plugin) === 'native') {
      ids.add(plugin.id);
    }
  }
  return ids;
}

/**
 * Returns all service IDs whose authority is owned by a registered native plugin,
 * including legacy service IDs explicitly delegated via trusted replacement rules.
 */
export function nativeOwnedServiceIds(registry?: NativeRegistryInspectable): ReadonlySet<string> {
  const owned = new Set<string>(registeredNativeIds(registry));
  if (!registry?.getTrustedReplacements) return owned;
  for (const rule of registry.getTrustedReplacements()) {
    if (owned.has(rule.pluginId)) {
      owned.add(rule.replacesPluginId);
    }
  }
  return owned;
}

/**
 * Returns true if `toolName` is owned by a registered native plugin (matching either
 * the declared ToolDefinition `service` or the tool prefix, plus trusted replacements).
 */
export function hasNativeAuthorityForTool(
  toolName: string,
  registry?: NativeRegistryInspectable,
): boolean {
  return findNativeOwningPluginIdsForTool(toolName, registry).length > 0;
}

/**
 * Returns registered native plugin IDs responsible for `toolName` (direct owner or
 * trusted replacement) so callers can surface plugin-specific resolution errors.
 */
export function findNativeOwningPluginIdsForTool(
  toolName: string,
  registry?: NativeRegistryInspectable,
): string[] {
  if (typeof toolName !== 'string' || toolName.length === 0 || !registry) {
    return [];
  }
  const nativeIds = registeredNativeIds(registry);
  if (nativeIds.size === 0) return [];
  const candidateServices = new Set<string>([getToolServicePrefix(toolName)]);
  const declaredService = getToolDefinition(toolName)?.service;
  if (declaredService) {
    candidateServices.add(declaredService);
  }
  const owners = new Set<string>();
  for (const svc of candidateServices) {
    if (nativeIds.has(svc)) {
      owners.add(svc);
    }
  }
  if (registry.getTrustedReplacements) {
    for (const rule of registry.getTrustedReplacements()) {
      if (candidateServices.has(rule.replacesPluginId) && nativeIds.has(rule.pluginId)) {
        owners.add(rule.pluginId);
      }
    }
  }
  return [...owners];
}

export function isLegacyOwnedTool(
  toolName: string,
  legacyBridgePluginIds?: ReadonlySet<string>,
): boolean {
  if (typeof toolName !== 'string' || toolName.length === 0) {
    return false;
  }
  return (
    isKnownLegacyTool(toolName) ||
    Boolean(legacyBridgePluginIds?.has(getToolServicePrefix(toolName)))
  );
}

export class ToolOwnershipConflictError extends Error {
  readonly code = 'TOOL_OWNERSHIP_CONFLICT' as const;
  readonly toolName: string;
  readonly pluginId: string;
  readonly conflictingTools: ReadonlySet<string>;

  constructor(
    toolName: string,
    pluginId: string,
    message?: string,
    conflictingTools?: Iterable<string>,
  ) {
    super(
      message ??
        `TOOL_OWNERSHIP_CONFLICT: Plugin '${pluginId}' cannot declare legacy tool '${toolName}' without trusted replacement authorization`,
    );
    this.name = 'ToolOwnershipConflictError';
    this.toolName = toolName;
    this.pluginId = pluginId;
    this.conflictingTools = new Set(conflictingTools ?? [toolName]);
  }
}

export function assertNonLegacyToolOwnership(
  plugin: Pick<ServicePlugin, 'id'> | string,
  pluginKind: PluginKind,
  toolName: string,
  trustedReplacements: ReadonlyArray<TrustedReplacementRule> = [],
  options?: AssertNonLegacyToolOwnershipOptions,
): void {
  if (
    pluginKind === 'legacy_bridge' ||
    !isLegacyOwnedTool(toolName, options?.legacyBridgePluginIds)
  ) {
    return;
  }

  const pluginId = typeof plugin === 'string' ? plugin : plugin.id;

  if (pluginKind === 'external') {
    throw new ToolOwnershipConflictError(
      toolName,
      pluginId,
      `TOOL_OWNERSHIP_CONFLICT: External plugin '${pluginId}' cannot declare legacy tool '${toolName}'`,
    );
  }

  const toolPrefix = getToolServicePrefix(toolName);
  const hasTrustedReplacement = trustedReplacements.some(
    (rule) => rule.pluginId === pluginId && rule.replacesPluginId === toolPrefix,
  );
  if (hasTrustedReplacement) {
    return;
  }

  const ownsPrefixWithoutLegacyBridge =
    pluginId === toolPrefix && !options?.legacyBridgePluginIds?.has(toolPrefix);
  if (ownsPrefixWithoutLegacyBridge) {
    return;
  }

  throw new ToolOwnershipConflictError(toolName, pluginId);
}

export function extractExternalConnectorUuid(bindingKey: string): string | null {
  if (typeof bindingKey !== 'string') {
    return null;
  }
  const match = EXT_BINDING_KEY_PATTERN.exec(bindingKey);
  return match ? match[1]! : null;
}

export function validateExternalBindingConsistency(
  binding: Record<string, unknown>,
  expectedConnectorId: string,
): { ok: true } | { ok: false; reason: string } {
  if (typeof binding.connectorId !== 'string' || binding.connectorId !== expectedConnectorId) {
    return {
      ok: false,
      reason: `External binding '${String(binding.bindingKey)}' connectorId '${String(binding.connectorId)}' must match UUID '${expectedConnectorId}'`,
    };
  }

  if (binding.credentialBinding !== undefined) {
    if (!isPlainObject(binding.credentialBinding)) {
      return {
        ok: false,
        reason: `External binding '${String(binding.bindingKey)}' credentialBinding must be a plain object`,
      };
    }
    const cb = binding.credentialBinding;
    if (cb.connectorId !== expectedConnectorId) {
      return {
        ok: false,
        reason: `External binding '${String(binding.bindingKey)}' credentialBinding.connectorId '${String(cb.connectorId)}' mismatches UUID '${expectedConnectorId}'`,
      };
    }
    if (cb.credentialId !== binding.credentialId) {
      return {
        ok: false,
        reason: `External binding '${String(binding.bindingKey)}' credentialBinding.credentialId mismatches binding.credentialId`,
      };
    }
    if (cb.identityVersion !== binding.identityVersion) {
      return {
        ok: false,
        reason: `External binding '${String(binding.bindingKey)}' credentialBinding.identityVersion mismatches binding.identityVersion`,
      };
    }
    if (binding.endpointOrigin !== undefined && cb.endpointOrigin !== binding.endpointOrigin) {
      return {
        ok: false,
        reason: `External binding '${String(binding.bindingKey)}' credentialBinding.endpointOrigin mismatches binding.endpointOrigin`,
      };
    }
    if (binding.authConfigHash !== undefined && cb.authConfigHash !== binding.authConfigHash) {
      return {
        ok: false,
        reason: `External binding '${String(binding.bindingKey)}' credentialBinding.authConfigHash mismatches binding.authConfigHash`,
      };
    }
  }

  return { ok: true };
}
