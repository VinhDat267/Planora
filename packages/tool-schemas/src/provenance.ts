import type { ToolDefinition } from './types.js';

export type SourceKind = 'native' | 'external' | 'user' | 'unknown';

export const VALID_SOURCE_KINDS: ReadonlySet<SourceKind> = new Set([
  'native',
  'external',
  'user',
  'unknown',
]);

export const INTERNAL_PROVENANCE_KEYS: ReadonlySet<string> = new Set([
  '__provenance',
  'sourceKinds',
  'memoryProvenance',
]);

export interface CanAutoReadOptions {
  externalReadPolicyAllowed?: boolean;
  nativePluginIds?: ReadonlySet<string>;
}

export function isExternalToolName(toolName: string, service?: string): boolean {
  return toolName.startsWith('ext.') || service === 'external';
}

export function classifyToolSourceKind(
  tool: Pick<ToolDefinition, 'name' | 'service'>,
  nativePluginIds?: ReadonlySet<string>,
): 'native' | 'external' {
  if (isExternalToolName(tool.name, tool.service)) {
    return 'external';
  }
  if (nativePluginIds && nativePluginIds.has(tool.service)) {
    return 'native';
  }
  return 'native';
}

export function canAutoRead(
  tool: Pick<ToolDefinition, 'name' | 'service' | 'sideEffect'>,
  sources: ReadonlySet<SourceKind>,
  options?: CanAutoReadOptions,
): boolean {
  if (tool.sideEffect !== 'read') {
    return false;
  }
  if (!isExternalToolName(tool.name, tool.service)) {
    return true;
  }
  return (
    options?.externalReadPolicyAllowed !== false &&
    !sources.has('native') &&
    !sources.has('unknown')
  );
}

export function sanitizeMetadataProvenance(raw: unknown): SourceKind[] | null {
  if (!Array.isArray(raw) || raw.length === 0) {
    return null;
  }
  const seen = new Set<SourceKind>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || !VALID_SOURCE_KINDS.has(entry as SourceKind)) {
      return null;
    }
    seen.add(entry as SourceKind);
  }
  return [...seen];
}

export function normalizeProvenanceSet(raw: unknown): ReadonlySet<SourceKind> | null {
  let candidate: unknown;
  if (raw instanceof Set) {
    candidate = [...raw];
  } else if (Array.isArray(raw)) {
    candidate = raw;
  } else {
    return null;
  }
  const sanitized = sanitizeMetadataProvenance(candidate);
  return sanitized ? new Set<SourceKind>(sanitized) : null;
}
