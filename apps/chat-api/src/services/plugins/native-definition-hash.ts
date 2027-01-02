import type { ToolDefinition } from '@wap/tool-schemas';
import { canonicalJson, sha256Hex } from '../external/policy.js';

export const NATIVE_DEFINITION_HASH_VERSION = 'native-v1' as const;

const EXTENDED_TOOL_DEFINITION_KEYS = [
  'discovers',
  'listable',
  'observedFields',
  'searchOutputSchema',
  'examples',
  // Server-side metadata declared on specialized built-in tool definitions (e.g. SlackToolDefinition)
  'method',
  'family',
  'userScopes',
  'hasUnknownScopes',
  'planTier',
  'isProbeRequired',
  'requiresBinding',
] as const;

function projectCanonicalToolDefinition(tool: ToolDefinition): Record<string, unknown> {
  const raw = tool as unknown as Record<string, unknown>;
  const projected: Record<string, unknown> = {
    name: tool.name,
    service: tool.service,
    description: tool.description,
    sideEffect: tool.sideEffect,
    riskLevel: tool.riskLevel,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
  };
  for (const key of EXTENDED_TOOL_DEFINITION_KEYS) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) {
      projected[key] = raw[key];
    }
  }
  return projected;
}

/**
 * Computes a deterministic SHA-256 hash over the server-side canonical ToolDefinition
 * tagged with `native-v1`. Excludes credentials, bindings, and session state; object
 * keys are sorted recursively while array order is preserved.
 */
export function nativeDefinitionHash(tool: ToolDefinition): string {
  return sha256Hex(
    canonicalJson({
      version: NATIVE_DEFINITION_HASH_VERSION,
      definition: projectCanonicalToolDefinition(tool),
    }),
  );
}

/**
 * Helper for native plugins opting into definition hash pinning to generate a
 * deterministic `approvedDefinitionHashes` map for their resolved tool list.
 */
export function buildNativeDefinitionHashMap(
  tools: readonly ToolDefinition[],
): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const tool of tools) {
    hashes[tool.name] = nativeDefinitionHash(tool);
  }
  return hashes;
}
