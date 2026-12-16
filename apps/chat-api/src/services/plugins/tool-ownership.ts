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
