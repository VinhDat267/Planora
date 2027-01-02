import type { PluginKind } from '@wap/tool-schemas';
import type { PluginRegistry } from '../../src/services/plugins/registry.js';

/**
 * Base commit SHA on `origin/main` after PR #374 (Phase 5.3-5.4), used as the
 * immutable Phase 6 parity reference point.
 */
export const PHASE6_BASE_SHA = 'dd2b4512e0a0fe84af143784abe943641ffab858';

/**
 * Migration order for the 11 remaining built-in services in Phase 6B.
 */
export const PHASE6_MIGRATION_ORDER = [
  'notion',
  'telegram',
  'sheets',
  'mysheets',
  'calendar',
  'mycalendar',
  'gmail',
  'jira',
  'myjira',
  'slack',
  'myslack',
] as const;

/**
 * Independent test-side inventory of the 13 built-in service IDs
 * (2 Phase 5 native pilots + 11 Phase 6B targets).
 * Never derive this list from `registry.list()` or production factory arrays.
 */
export const PHASE6_BUILTIN_IDS = [
  'github',
  'trello',
  ...PHASE6_MIGRATION_ORDER,
] as const;

export type Phase6BuiltinId = (typeof PHASE6_BUILTIN_IDS)[number];

/**
 * Default service IDs exercised by `phase6-compat` in 6A.2 compatibility PRs
 * and core plugin/execution compatibility changes.
 */
export const PHASE6_6A2_COMPAT_IDS = [
  'notion',
  'sheets',
  'calendar',
  'slack',
  'gmail',
] as const;

/**
 * Independent test-only allowlist of built-in IDs expected to be owned by
 * `kind: 'native'` plugins at the current commit.
 * Each 6B PR adds exactly one ID here.
 */
export const EXPECTED_NATIVE_IDS: ReadonlySet<string> = new Set<string>([
  'github',
  'trello',
]);

export function expectedKindForBuiltin(
  id: string,
  expectedNativeIds: ReadonlySet<string> = EXPECTED_NATIVE_IDS,
): 'native' | 'legacy_bridge' {
  return expectedNativeIds.has(id) ? 'native' : 'legacy_bridge';
}

export function validateBuiltinRegistryOwnership(
  registry: PluginRegistry,
  expectedNativeIds: ReadonlySet<string> = EXPECTED_NATIVE_IDS,
): string[] {
  const diffs: string[] = [];
  const expectedSet = new Set<string>(PHASE6_BUILTIN_IDS);

  for (const id of expectedNativeIds) {
    if (!expectedSet.has(id)) {
      diffs.push(`expectedNativeIds contains non-builtin id '${id}'`);
    }
  }

  const seen = new Set<string>();
  for (const plugin of registry.list()) {
    if (seen.has(plugin.id)) {
      diffs.push(`duplicate registered plugin id '${plugin.id}'`);
      continue;
    }
    seen.add(plugin.id);

    if (!expectedSet.has(plugin.id)) {
      diffs.push(`unexpected non-builtin plugin '${plugin.id}'`);
      continue;
    }

    const actualKind: PluginKind = plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
    const expectedKind = expectedKindForBuiltin(plugin.id, expectedNativeIds);
    if (actualKind !== expectedKind) {
      diffs.push(`plugin '${plugin.id}' kind mismatch: expected '${expectedKind}', got '${actualKind}'`);
    }
  }

  for (const id of PHASE6_BUILTIN_IDS) {
    if (!seen.has(id)) {
      diffs.push(`missing builtin plugin '${id}'`);
    }
  }

  return diffs;
}
