import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { encryptCredentials } from '@wap/tool-adapters';
import type {
  DigestDestinationCapability,
  GenericConnectionBinding,
  PlanResponse,
  PluginKind,
  PluginRuntimeContext,
  ServicePlugin,
  ToolDefinition,
} from '@wap/tool-schemas';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import {
  registerServices,
  type CreatePluginRegistryOptions,
} from '../../src/services/plugins/register.js';
import { createPluginAwareGatherSearch, type GatherSearchRequest } from '../../src/services/plugins/gather-dispatch.js';
import { resolveAndValidateExecutionPlugins } from '../../src/services/plugins/plan-binding.js';
import { ToolOwnershipConflictError } from '../../src/services/plugins/tool-ownership.js';
import { PHASE6_BASE_SHA } from './phase6-owners.js';

export const PHASE6_FIXTURE_ENCRYPTION_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

export const PHASE6_BASELINE_FIXTURES_DIR = fileURLToPath(
  new URL('../integration/fixtures/phase6', import.meta.url),
);

/**
 * Stable synthetic UUIDs shared between deterministic in-memory unit baselines
 * and real PostgreSQL 16 integration tests so snapshots match byte-for-byte.
 */
export const PHASE6_FIXTURE_IDS = Object.freeze({
  userA: '10000000-0000-4000-8000-000000000001',
  userB: '10000000-0000-4000-8000-000000000002',
  workspaceOrg: '20000000-0000-4000-8000-000000000001',
  notionDbOrg: '00000000-0000-4000-8000-000000000001',
  notionDbPersonal: '00000000-0000-4000-8000-000000000002',
  credOrgSlack: '30000000-0000-4000-8000-000000000001',
  credLegacySlack: '30000000-0000-4000-8000-000000000002',
  credPersonalSlack: '30000000-0000-4000-8000-000000000003',
  credOrgCalendar: '30000000-0000-4000-8000-000000000004',
  credLegacyCalendar: '30000000-0000-4000-8000-000000000005',
  credOrgSheets: '30000000-0000-4000-8000-000000000006',
  credLegacySheets: '30000000-0000-4000-8000-000000000007',
  credOrgNotion: '30000000-0000-4000-8000-000000000008',
  credLegacyNotion: '30000000-0000-4000-8000-000000000009',
  credPersonalNotionShared: '30000000-0000-4000-8000-000000000010',
  credPersonalNotionOAuth: '30000000-0000-4000-8000-000000000011',
  credGmail: '30000000-0000-4000-8000-000000000012',
  credMyCalendar: '30000000-0000-4000-8000-000000000013',
  credMySheets: '30000000-0000-4000-8000-000000000014',
  credGitHub: '30000000-0000-4000-8000-000000000015',
  credTrello: '30000000-0000-4000-8000-000000000016',
  credTelegram: '30000000-0000-4000-8000-000000000017',
  credMySlack: '30000000-0000-4000-8000-000000000018',
});

export interface ParityPluginCapabilities {
  digestSource: boolean;
  digestDestination: boolean;
  hasRoutes: boolean;
  hasScopeCandidates: boolean;
  hasTestConnection: boolean;
}

export interface ParityPluginDto {
  id: string;
  kind: PluginKind;
  capabilities: ParityPluginCapabilities;
}

export interface ParityToolOwnerDto {
  pluginId: string;
  kind: PluginKind;
  bindingKey: string;
}

export interface ParityBindingDto {
  pluginId: string;
  bindingKey: string;
  credentialId: string;
  identityVersion: number;
  endpointOrigin?: string;
  authConfigHash?: string;
  scopeHash?: string;
  connectorId?: string;
  policyVersion?: number;
  sandbox: boolean;
  sourceLabel?: string;
  definitionHashes?: Record<string, string>;
}

export interface ParitySnapshot {
  plugins: ParityPluginDto[];
  tools: Record<string, ToolDefinition>;
  owners: Record<string, ParityToolOwnerDto>;
  bindings: Record<string, ParityBindingDto>;
  terminalOnlyTools: string[];
  approvedDefinitionHashes: Record<string, string>;
}

export interface CompactParityScenarioDto {
  plugins: ParityPluginDto[];
  toolNames: string[];
  toolOverrides?: Record<string, ToolDefinition>;
  owners: Record<string, ParityToolOwnerDto>;
  bindings: Record<string, ParityBindingDto>;
  terminalOnlyTools: string[];
  approvedDefinitionHashes: Record<string, string>;
}

export interface Phase6ServiceBaselineFile {
  schemaVersion: 1;
  baseSha: string;
  serviceId: string;
  expectedInitialKind: PluginKind;
  toolDefinitions: Record<string, ToolDefinition>;
  scenarios: Record<string, CompactParityScenarioDto>;
}

export interface Phase6ServiceBaselineFixture {
  schemaVersion: 1;
  baseSha: string;
  serviceId: string;
  expectedInitialKind: PluginKind;
  scenarios: Record<string, ParitySnapshot>;
}

export interface CompareRuntimeOptions {
  expectedDefinitionHashes?: Readonly<Record<string, string>>;
}

function resolvePluginKind(plugin: Pick<ServicePlugin, 'id' | 'kind'>): PluginKind {
  return plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native');
}

/**
 * Recursively sorts object keys while preserving meaningful array ordering.
 * Omits `undefined`, functions, and symbols so only JSON DTO data is compared.
 */
export function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      const normalized = canonicalizeJsonValue(item);
      return normalized === undefined ? null : normalized;
    });
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of keys) {
      const normalized = canonicalizeJsonValue(obj[key]);
      if (normalized !== undefined) {
        out[key] = normalized;
      }
    }
    return out;
  }
  return undefined;
}

export function stableJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}

/**
 * Computes the expected A4b native definition hash independently from a base
 * server-side `ToolDefinition`, never trusting candidate-supplied hashes.
 */
export function computeExpectedNativeDefinitionHash(tool: ToolDefinition): string {
  const payload = {
    version: 'native-v1',
    definition: tool,
  };
  return createHash('sha256').update(stableJsonStringify(payload), 'utf8').digest('hex');
}

function diffJsonValues(before: unknown, after: unknown, path: string, diffs: string[]): void {
  if (Object.is(before, after)) return;

  if (
    before === null ||
    after === null ||
    typeof before !== 'object' ||
    typeof after !== 'object'
  ) {
    diffs.push(`${path}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    return;
  }

  const beforeIsArray = Array.isArray(before);
  const afterIsArray = Array.isArray(after);
  if (beforeIsArray !== afterIsArray) {
    diffs.push(`${path}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    return;
  }

  if (beforeIsArray && afterIsArray) {
    const maxLen = Math.max(before.length, after.length);
    for (let i = 0; i < maxLen; i++) {
      if (i >= before.length) {
        diffs.push(`${path}[${i}]: <missing> -> ${JSON.stringify(after[i])}`);
      } else if (i >= after.length) {
        diffs.push(`${path}[${i}]: ${JSON.stringify(before[i])} -> <missing>`);
      } else {
        diffJsonValues(before[i], after[i], `${path}[${i}]`, diffs);
      }
    }
    return;
  }

  const beforeObj = before as Record<string, unknown>;
  const afterObj = after as Record<string, unknown>;
  const allKeys = Array.from(new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)])).sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  );
  for (const key of allKeys) {
    const nextPath = path ? `${path}.${key}` : key;
    const inBefore = Object.hasOwn(beforeObj, key);
    const inAfter = Object.hasOwn(afterObj, key);
    if (!inBefore) {
      diffs.push(`${nextPath}: <missing> -> ${JSON.stringify(afterObj[key])}`);
    } else if (!inAfter) {
      diffs.push(`${nextPath}: ${JSON.stringify(beforeObj[key])} -> <missing>`);
    } else {
      diffJsonValues(beforeObj[key], afterObj[key], nextPath, diffs);
    }
  }
}

/**
 * Compares two tool catalogs on full canonicalized `ToolDefinition` DTOs.
 * Detects duplicates before Map construction, ignores tool array order and nested
 * JSON object key order, preserves array element order, and reports path-based diffs.
 */
export function compareCatalogs(before: ToolDefinition[], after: ToolDefinition[]): string[] {
  const diffs: string[] = [];

  const toCheckedMap = (
    list: readonly ToolDefinition[],
    side: 'before' | 'after',
  ): Map<string, ToolDefinition> => {
    const map = new Map<string, ToolDefinition>();
    for (const tool of list) {
      if (map.has(tool.name)) {
        diffs.push(`${side}:duplicate:${tool.name}`);
        continue;
      }
      map.set(tool.name, canonicalizeJsonValue(tool) as ToolDefinition);
    }
    return map;
  };

  const beforeMap = toCheckedMap(before, 'before');
  const afterMap = toCheckedMap(after, 'after');

  const allNames = Array.from(new Set([...beforeMap.keys(), ...afterMap.keys()])).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  for (const name of allNames) {
    const beforeDef = beforeMap.get(name);
    const afterDef = afterMap.get(name);
    if (!beforeDef) {
      diffs.push(`extra:${name}`);
      continue;
    }
    if (!afterDef) {
      diffs.push(`missing:${name}`);
      continue;
    }
    diffJsonValues(beforeDef, afterDef, name, diffs);
  }

  return diffs;
}

function toBindingDto(binding: GenericConnectionBinding): ParityBindingDto {
  const meta = binding.metadata && typeof binding.metadata === 'object' ? binding.metadata : undefined;
  const sourceLabel =
    meta && typeof meta.source === 'string' && meta.source.trim().length > 0
      ? meta.source
      : undefined;
  const definitionHashes =
    binding.definitionHashes && typeof binding.definitionHashes === 'object'
      ? (canonicalizeJsonValue(binding.definitionHashes) as Record<string, string>)
      : undefined;

  return {
    pluginId: binding.pluginId,
    bindingKey: binding.bindingKey,
    credentialId: binding.credentialId,
    identityVersion: binding.identityVersion,
    ...(binding.endpointOrigin !== undefined ? { endpointOrigin: binding.endpointOrigin } : {}),
    ...(binding.authConfigHash !== undefined ? { authConfigHash: binding.authConfigHash } : {}),
    ...(binding.scopeHash !== undefined ? { scopeHash: binding.scopeHash } : {}),
    ...(binding.connectorId !== undefined ? { connectorId: binding.connectorId } : {}),
    ...(binding.policyVersion !== undefined ? { policyVersion: binding.policyVersion } : {}),
    sandbox: meta?.sandbox === true,
    ...(sourceLabel !== undefined ? { sourceLabel } : {}),
    ...(definitionHashes !== undefined ? { definitionHashes } : {}),
  };
}

/**
 * Captures a JSON-only parity snapshot from `PluginRegistry` and its resolved runtime.
 * Never serializes closures, raw tokens, or provider payloads.
 */
export async function captureRuntime(
  registry: PluginRegistry,
  ctx: PluginRuntimeContext,
): Promise<ParitySnapshot> {
  const registered = registry.list();
  const seenPlugins = new Set<string>();
  for (const plugin of registered) {
    if (seenPlugins.has(plugin.id)) {
      throw new Error(`Duplicate plugin.id '${plugin.id}' detected in captureRuntime`);
    }
    seenPlugins.add(plugin.id);
  }

  const plugins: ParityPluginDto[] = [...registered]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((plugin) => ({
      id: plugin.id,
      kind: resolvePluginKind(plugin),
      capabilities: {
        digestSource: Boolean(plugin.digestSource),
        digestDestination: Boolean(plugin.digestDestination),
        hasRoutes: typeof plugin.routes === 'function',
        hasScopeCandidates: typeof plugin.listScopeCandidates === 'function',
        hasTestConnection: typeof plugin.testConnection === 'function',
      },
    }));

  const runtime = await registry.resolve(ctx);

  const tools: Record<string, ToolDefinition> = {};
  const sortedTools = [...runtime.tools].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const tool of sortedTools) {
    if (Object.hasOwn(tools, tool.name)) {
      throw new Error(`Duplicate tool.name '${tool.name}' detected in captureRuntime`);
    }
    tools[tool.name] = canonicalizeJsonValue(tool) as ToolDefinition;
  }

  const owners: Record<string, ParityToolOwnerDto> = {};
  for (const toolName of Object.keys(tools)) {
    const plugin = runtime.pluginByTool.get(toolName);
    const kind = runtime.pluginKindByTool.get(toolName);
    const bindingKey = runtime.toolBindings[toolName];
    if (!plugin || !kind || !bindingKey) {
      throw new Error(`Incomplete ownership metadata for tool '${toolName}'`);
    }
    owners[toolName] = {
      pluginId: plugin.id,
      kind,
      bindingKey,
    };
  }

  const bindings: Record<string, ParityBindingDto> = {};
  const sortedBindingKeys = Object.keys(runtime.bindings).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const key of sortedBindingKeys) {
    bindings[key] = toBindingDto(runtime.bindings[key]!);
  }

  const terminalOnlyTools = [...runtime.terminalOnlyTools].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  const approvedDefinitionHashes: Record<string, string> = {};
  for (const toolName of [...runtime.approvedDefinitionHashes.keys()].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    approvedDefinitionHashes[toolName] = runtime.approvedDefinitionHashes.get(toolName)!;
  }

  return {
    plugins,
    tools,
    owners,
    bindings,
    terminalOnlyTools,
    approvedDefinitionHashes,
  };
}

/**
 * Compares two `ParitySnapshot` DTOs.
 * Only allows `legacy_bridge -> native` kind transitions and internal binding
 * `sourceLabel` changes for IDs listed in `migratedIds`, plus independently
 * verified A4b definition hashes when provided via `options.expectedDefinitionHashes`.
 */
export function compareRuntime(
  before: ParitySnapshot,
  after: ParitySnapshot,
  migratedIds: ReadonlySet<string>,
  options?: CompareRuntimeOptions,
): string[] {
  const diffs: string[] = [];

  const indexPlugins = (list: readonly ParityPluginDto[], side: 'before' | 'after') => {
    const map = new Map<string, ParityPluginDto>();
    for (const p of list) {
      if (map.has(p.id)) {
        diffs.push(`plugins.${side}:duplicate:${p.id}`);
        continue;
      }
      map.set(p.id, p);
    }
    return map;
  };

  const beforePlugins = indexPlugins(before.plugins, 'before');
  const afterPlugins = indexPlugins(after.plugins, 'after');
  const allPluginIds = Array.from(new Set([...beforePlugins.keys(), ...afterPlugins.keys()])).sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  );

  for (const id of allPluginIds) {
    const bp = beforePlugins.get(id);
    const ap = afterPlugins.get(id);
    if (!bp) {
      diffs.push(`plugins.extra:${id}`);
      continue;
    }
    if (!ap) {
      diffs.push(`plugins.missing:${id}`);
      continue;
    }
    const isMigrated = migratedIds.has(id);
    if (bp.kind !== ap.kind) {
      const allowedTransition = isMigrated && bp.kind === 'legacy_bridge' && ap.kind === 'native';
      if (!allowedTransition) {
        diffs.push(`plugins.${id}.kind: "${bp.kind}" -> "${ap.kind}"`);
      }
    }
    const capKeys: ReadonlyArray<keyof ParityPluginCapabilities> = [
      'digestSource',
      'digestDestination',
      'hasRoutes',
      'hasScopeCandidates',
      'hasTestConnection',
    ];
    for (const cap of capKeys) {
      if (bp.capabilities[cap] !== ap.capabilities[cap]) {
        const isLostCapability = bp.capabilities[cap] === true && ap.capabilities[cap] === false;
        const isAllowedNativeGain =
          isMigrated &&
          bp.kind === 'legacy_bridge' &&
          ap.kind === 'native' &&
          !isLostCapability &&
          (cap === 'hasRoutes' || cap === 'hasScopeCandidates' || cap === 'hasTestConnection');
        if (!isAllowedNativeGain) {
          diffs.push(
            `plugins.${id}.capabilities.${cap}: ${String(bp.capabilities[cap])} -> ${String(ap.capabilities[cap])}`,
          );
        }
      }
    }
  }

  // Tool catalog parity
  diffs.push(...compareCatalogs(Object.values(before.tools), Object.values(after.tools)));

  // Tool ownership & binding key parity
  const allOwnerTools = Array.from(
    new Set([...Object.keys(before.owners), ...Object.keys(after.owners)]),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const toolName of allOwnerTools) {
    const bo = before.owners[toolName];
    const ao = after.owners[toolName];
    if (!bo) {
      diffs.push(`owners.extra:${toolName}`);
      continue;
    }
    if (!ao) {
      diffs.push(`owners.missing:${toolName}`);
      continue;
    }
    if (bo.pluginId !== ao.pluginId) {
      diffs.push(`owners.${toolName}.pluginId: "${bo.pluginId}" -> "${ao.pluginId}"`);
    }
    if (bo.bindingKey !== ao.bindingKey) {
      diffs.push(`owners.${toolName}.bindingKey: "${bo.bindingKey}" -> "${ao.bindingKey}"`);
    }
    if (bo.kind !== ao.kind) {
      const allowedTransition =
        bo.pluginId === ao.pluginId &&
        migratedIds.has(bo.pluginId) &&
        bo.kind === 'legacy_bridge' &&
        ao.kind === 'native';
      if (!allowedTransition) {
        diffs.push(`owners.${toolName}.kind: "${bo.kind}" -> "${ao.kind}"`);
      }
    }
  }

  // Bindings parity
  const allBindingKeys = Array.from(
    new Set([...Object.keys(before.bindings), ...Object.keys(after.bindings)]),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const bKey of allBindingKeys) {
    const bb = before.bindings[bKey];
    const ab = after.bindings[bKey];
    if (!bb) {
      diffs.push(`bindings.extra:${bKey}`);
      continue;
    }
    if (!ab) {
      diffs.push(`bindings.missing:${bKey}`);
      continue;
    }
    const strictFields: ReadonlyArray<keyof ParityBindingDto> = [
      'pluginId',
      'bindingKey',
      'credentialId',
      'identityVersion',
      'endpointOrigin',
      'authConfigHash',
      'scopeHash',
      'connectorId',
      'policyVersion',
      'sandbox',
    ];
    for (const field of strictFields) {
      if (bb[field] !== ab[field]) {
        diffs.push(
          `bindings.${bKey}.${field}: ${JSON.stringify(bb[field])} -> ${JSON.stringify(ab[field])}`,
        );
      }
    }
    if (bb.sourceLabel !== ab.sourceLabel) {
      const allowedSourceChange = bb.pluginId === ab.pluginId && migratedIds.has(bb.pluginId);
      if (!allowedSourceChange) {
        diffs.push(
          `bindings.${bKey}.sourceLabel: ${JSON.stringify(bb.sourceLabel)} -> ${JSON.stringify(ab.sourceLabel)}`,
        );
      }
    }
    diffHashMap(
      bb.definitionHashes ?? {},
      ab.definitionHashes ?? {},
      `bindings.${bKey}.definitionHashes`,
      options?.expectedDefinitionHashes,
      false,
      diffs,
    );
  }

  // Terminal-only tools parity
  diffJsonValues(before.terminalOnlyTools, after.terminalOnlyTools, 'terminalOnlyTools', diffs);

  // Approved definition hashes parity
  diffHashMap(
    before.approvedDefinitionHashes,
    after.approvedDefinitionHashes,
    'approvedDefinitionHashes',
    options?.expectedDefinitionHashes,
    true,
    diffs,
  );

  return diffs;
}

function diffHashMap(
  beforeHashes: Readonly<Record<string, string>>,
  afterHashes: Readonly<Record<string, string>>,
  prefix: string,
  expectedDefinitionHashes: Readonly<Record<string, string>> | undefined,
  requireExpected: boolean,
  diffs: string[],
): void {
  const allTools = Array.from(
    new Set([
      ...Object.keys(beforeHashes),
      ...Object.keys(afterHashes),
      ...(requireExpected ? Object.keys(expectedDefinitionHashes ?? {}) : []),
    ]),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const toolName of allTools) {
    const bh = beforeHashes[toolName];
    const ah = afterHashes[toolName];
    const expected = expectedDefinitionHashes?.[toolName];
    if (expected !== undefined) {
      if (ah === expected) continue;
      if (requireExpected || bh !== undefined || ah !== undefined) {
        diffs.push(`${prefix}.${toolName}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(ah)}`);
      }
      continue;
    }
    if (bh === ah) continue;
    diffs.push(`${prefix}.${toolName}: ${JSON.stringify(bh)} -> ${JSON.stringify(ah)}`);
  }
}

/**
 * Extracts a single service's deterministic slice from a full-registry `ParitySnapshot`.
 */
export function sliceSnapshotForService(
  snapshot: ParitySnapshot,
  serviceId: string,
): ParitySnapshot {
  const plugins = snapshot.plugins.filter((p) => p.id === serviceId);
  const owners: Record<string, ParityToolOwnerDto> = {};
  const tools: Record<string, ToolDefinition> = {};
  const ownedToolNames = new Set<string>();
  const referencedBindingKeys = new Set<string>();

  for (const [toolName, owner] of Object.entries(snapshot.owners)) {
    if (owner.pluginId === serviceId) {
      owners[toolName] = owner;
      ownedToolNames.add(toolName);
      referencedBindingKeys.add(owner.bindingKey);
      if (snapshot.tools[toolName]) {
        tools[toolName] = snapshot.tools[toolName]!;
      }
    }
  }

  const bindings: Record<string, ParityBindingDto> = {};
  for (const [bKey, binding] of Object.entries(snapshot.bindings)) {
    if (binding.pluginId === serviceId || referencedBindingKeys.has(bKey)) {
      bindings[bKey] = binding;
    }
  }

  const terminalOnlyTools = snapshot.terminalOnlyTools.filter((t) => ownedToolNames.has(t));
  const approvedDefinitionHashes: Record<string, string> = {};
  for (const [toolName, hash] of Object.entries(snapshot.approvedDefinitionHashes)) {
    if (ownedToolNames.has(toolName)) {
      approvedDefinitionHashes[toolName] = hash;
    }
  }

  return {
    plugins,
    tools,
    owners,
    bindings,
    terminalOnlyTools,
    approvedDefinitionHashes,
  };
}

export function loadPhase6BaselineFixture(serviceId: string): Phase6ServiceBaselineFixture {
  const filePath = join(PHASE6_BASELINE_FIXTURES_DIR, `${serviceId}.json`);
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Phase6ServiceBaselineFile;
  const scenarios: Record<string, ParitySnapshot> = {};
  for (const [key, compact] of Object.entries(parsed.scenarios)) {
    const tools: Record<string, ToolDefinition> = {};
    for (const toolName of compact.toolNames) {
      const def = compact.toolOverrides?.[toolName] ?? parsed.toolDefinitions[toolName];
      if (!def) {
        throw new Error(`Missing toolDefinition '${toolName}' in baseline fixture '${serviceId}.json'`);
      }
      tools[toolName] = def;
    }
    scenarios[key] = {
      plugins: compact.plugins,
      tools,
      owners: compact.owners,
      bindings: compact.bindings,
      terminalOnlyTools: compact.terminalOnlyTools,
      approvedDefinitionHashes: compact.approvedDefinitionHashes,
    };
  }
  return {
    schemaVersion: parsed.schemaVersion,
    baseSha: parsed.baseSha,
    serviceId: parsed.serviceId,
    expectedInitialKind: parsed.expectedInitialKind,
    scenarios,
  };
}

export interface Phase6BaseFixtures {
  encryptionKey: string;
  userId: string;
  otherUserId: string;
  workspaceId: string;
  credentialRepo: any;
  githubTeamRepo: any;
  trelloTeamRepo: any;
  githubConnection: (userId: string, scopeId?: string) => Promise<any>;
  trelloConnection: (userId: string, scopeId?: string) => Promise<any>;
  telegramConnection: (userId: string) => Promise<any>;
  notionConnection: (userId: string) => Promise<any>;
  jiraWorkspaceRepo: { getCapabilities: (workspaceId: string, userId: string) => Promise<any> };
  myslackConnection: (userId: string) => Promise<any>;
  digestDestinations: ReadonlyMap<string, DigestDestinationCapability>;
  adapterFactory: { getAdapterForService: (serviceName: string, context?: any) => Promise<any> };
}

/**
 * Deterministic in-memory fixture store using synthetic IDs and zero real tokens.
 * Mirrors `registerServices(new PluginRegistry(), options)` across all 13 built-in services.
 */
export function createPhase6BaseFixtures(): Phase6BaseFixtures {
  const encryptionKey = PHASE6_FIXTURE_ENCRYPTION_KEY;
  const userId = PHASE6_FIXTURE_IDS.userA;
  const otherUserId = PHASE6_FIXTURE_IDS.userB;
  const workspaceId = PHASE6_FIXTURE_IDS.workspaceOrg;
  const dbOrg = PHASE6_FIXTURE_IDS.notionDbOrg;
  const dbPersonal = PHASE6_FIXTURE_IDS.notionDbPersonal;

  const saCalendarEnc = encryptCredentials(
    {
      clientEmail: 'cal-fixture@sa.example.test',
      privateKey: 'fixture-sa-calendar-pem-placeholder',
      allowedScope: { calendars: ['team@group.calendar.google.com'] },
    },
    encryptionKey,
  );
  const saSheetsEnc = encryptCredentials(
    {
      clientEmail: 'sheets-fixture@sa.example.test',
      privateKey: 'fixture-sa-sheets-pem-placeholder',
      allowedScope: { spreadsheets: ['1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'] },
    },
    encryptionKey,
  );
  const slackEnc = encryptCredentials(
    {
      botToken: 'fixture-slack-bot-placeholder',
      allowedScope: { channels: ['C01234567'] },
    },
    encryptionKey,
  );
  const orgNotionEnc = encryptCredentials(
    {
      token: 'fixture-notion-org-placeholder',
      allowedScope: { databases: [dbOrg] },
    },
    encryptionKey,
  );
  const personalNotionEnc = encryptCredentials(
    {
      token: 'fixture-notion-personal-placeholder',
      allowedScope: { databases: [dbPersonal] },
    },
    encryptionKey,
  );
  const gmailEnc = encryptCredentials(
    {
      refreshToken: 'fixture-gmail-refresh-placeholder',
      email: 'alice@example.test',
      oauthClientId: 'gmail-client-fixture',
    },
    encryptionKey,
  );
  const mycalendarEnc = encryptCredentials(
    {
      refreshToken: 'fixture-mycal-refresh-placeholder',
      email: 'alice@example.test',
      oauthClientId: 'mycal-client-fixture',
      selectedCalendars: [{ id: 'primary', summary: 'Primary' }],
      allowedScope: { calendars: ['primary'] },
    },
    encryptionKey,
  );
  const mysheetsEnc = encryptCredentials(
    {
      refreshToken: 'fixture-mysheets-refresh-placeholder',
      email: 'alice@example.test',
      oauthClientId: 'mysheets-client-fixture',
      selectedSpreadsheets: [
        { id: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms', title: 'Sheet A', canEdit: true },
      ],
      allowedScope: { spreadsheets: ['1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'] },
    },
    encryptionKey,
  );

  const credentialRepo = {
    getCredentials: async (service: string, scopeId?: string | null) => {
      if (service === 'slack') {
        if (scopeId === workspaceId) {
          return { id: PHASE6_FIXTURE_IDS.credOrgSlack, service, config: slackEnc, status: 'active' };
        }
        if (!scopeId) {
          return { id: PHASE6_FIXTURE_IDS.credLegacySlack, service, config: slackEnc, status: 'active' };
        }
      }
      if (service === 'calendar') {
        if (scopeId === workspaceId) {
          return { id: PHASE6_FIXTURE_IDS.credOrgCalendar, service, config: saCalendarEnc, status: 'active' };
        }
        if (!scopeId) {
          return { id: PHASE6_FIXTURE_IDS.credLegacyCalendar, service, config: saCalendarEnc, status: 'active' };
        }
      }
      if (service === 'sheets') {
        if (scopeId === workspaceId) {
          return { id: PHASE6_FIXTURE_IDS.credOrgSheets, service, config: saSheetsEnc, status: 'active' };
        }
        if (!scopeId) {
          return { id: PHASE6_FIXTURE_IDS.credLegacySheets, service, config: saSheetsEnc, status: 'active' };
        }
      }
      if (service === 'notion' && scopeId === workspaceId) {
        return { id: PHASE6_FIXTURE_IDS.credOrgNotion, service, config: orgNotionEnc, status: 'active' };
      }
      if (service === 'notion' && !scopeId) {
        return { id: PHASE6_FIXTURE_IDS.credLegacyNotion, service, config: orgNotionEnc, status: 'active' };
      }
      return null;
    },
    getPersonalCredentials: async (service: string, uid: string) => {
      if (uid !== userId) return null;
      if (service === 'slack') return { id: PHASE6_FIXTURE_IDS.credPersonalSlack, service, config: slackEnc, status: 'active' };
      if (service === 'notion') return { id: PHASE6_FIXTURE_IDS.credPersonalNotionShared, service, config: personalNotionEnc, status: 'active' };
      if (service === 'gmail') return { id: PHASE6_FIXTURE_IDS.credGmail, service, config: gmailEnc, status: 'active' };
      if (service === 'mycalendar') return { id: PHASE6_FIXTURE_IDS.credMyCalendar, service, config: mycalendarEnc, status: 'active' };
      if (service === 'mysheets') return { id: PHASE6_FIXTURE_IDS.credMySheets, service, config: mysheetsEnc, status: 'active' };
      return null;
    },
    getPersonalConnectionStatus: async () => null,
  };

  const githubTeamRepo = {
    get: async (scopeId: string) => {
      if (scopeId === workspaceId || scopeId === `personal:${userId}`) {
        return {
          scopeId,
          repos: [{ repoId: '101', fullName: 'acme/platform' }],
        };
      }
      return null;
    },
  };

  const trelloTeamRepo = {
    get: async (scopeId: string) => {
      if (scopeId === workspaceId || scopeId === `personal:${userId}` || scopeId === 'default') {
        return {
          scopeId,
          workspaceId: 'trello-ws-1',
          workspaceName: 'Acme Trello',
          boards: [{ boardId: 'board-1', boardName: 'Sprint Board' }],
        };
      }
      return null;
    },
  };

  const githubConnection = async (uid: string, scopeId?: string) => {
    if (uid !== userId) return { status: 'disconnected' };
    if (scopeId && scopeId !== workspaceId && scopeId !== `personal:${userId}`) {
      return { status: 'disconnected' };
    }
    return {
      status: 'connected',
      connection: {
        credentialId: PHASE6_FIXTURE_IDS.credGitHub,
        githubUserId: 'gh-user-101',
        login: 'alice-gh',
        repos: ['acme/platform'],
      },
      memberRepos: [{ repoId: '101', fullName: 'acme/platform' }],
    };
  };

  const trelloConnection = async (uid: string, scopeId?: string) => {
    if (uid !== userId) return { status: 'disconnected' };
    if (scopeId && scopeId !== workspaceId && scopeId !== `personal:${userId}` && scopeId !== 'default') {
      return { status: 'disconnected' };
    }
    return {
      status: 'connected',
      connection: {
        credentialId: PHASE6_FIXTURE_IDS.credTrello,
        memberId: 'trello-mem-101',
        username: 'alice-trello',
        boardIds: ['board-1'],
      },
      memberBoards: [{ boardId: 'board-1', boardName: 'Sprint Board' }],
    };
  };

  const telegramConnection = async (uid: string) =>
    uid === userId
      ? { status: 'connected', connection: { credentialId: PHASE6_FIXTURE_IDS.credTelegram, chatIds: ['-1001234567890'] } }
      : { status: 'disconnected' };

  const notionConnection = async (uid: string) =>
    uid === userId
      ? {
          status: 'connected',
          connection: { credentialId: PHASE6_FIXTURE_IDS.credPersonalNotionOAuth, identityVersion: 2, databaseIds: [dbPersonal] },
        }
      : { status: 'disconnected' };

  const jiraWorkspaceRepo = {
    getCapabilities: async (wsId: string, uid: string) =>
      wsId === workspaceId && uid === userId
        ? { sites: [{ siteId: 'site-1', siteName: 'Acme Jira' }] }
        : null,
  };

  const myslackConnection = async (uid: string) =>
    uid === userId
      ? { connected: true, credentialId: PHASE6_FIXTURE_IDS.credMySlack, identityVersion: 3 }
      : { connected: false };

  const noopDeliver = async () => ({
    externalId: 'fixture-delivery-1',
    sentAt: '2027-01-02T00:00:00.000Z',
  });
  const digestDestinations = new Map<string, DigestDestinationCapability>([
    ['slack', { supportedWorkspaceModes: ['personal', 'organization'], deliver: noopDeliver }],
    ['telegram', { supportedWorkspaceModes: ['personal', 'organization'], deliver: noopDeliver }],
  ]);

  const adapterFactory = {
    getAdapterForService: async () => ({
      execute: async () => ({ ok: true }),
    }),
  };

  return {
    encryptionKey,
    userId,
    otherUserId,
    workspaceId,
    credentialRepo,
    githubTeamRepo,
    trelloTeamRepo,
    githubConnection,
    trelloConnection,
    telegramConnection,
    notionConnection,
    jiraWorkspaceRepo,
    myslackConnection,
    digestDestinations,
    adapterFactory,
  };
}

export function buildPhase6BaseRegistry(
  fixtures: Phase6BaseFixtures,
  overrides?: {
    runtimeMode?: 'sandbox' | 'live';
    enableMySheetsDriveWriteTools?: boolean;
    myslackWritesEnabled?: boolean;
    extraOptions?: Partial<CreatePluginRegistryOptions>;
  },
): PluginRegistry {
  return registerServices(new PluginRegistry(), {
    digestDestinations: fixtures.digestDestinations,
    nativePluginDeps: {
      github: {
        credentialRepo: fixtures.credentialRepo,
        encryptionKey: fixtures.encryptionKey,
        githubTeamRepo: fixtures.githubTeamRepo,
        githubConnection: fixtures.githubConnection,
      },
      trello: {
        credentialRepo: fixtures.credentialRepo,
        encryptionKey: fixtures.encryptionKey,
        trelloTeamRepo: fixtures.trelloTeamRepo,
        trelloConnection: fixtures.trelloConnection,
      },
    },
    legacyBridgeDeps: {
      credentialRepo: fixtures.credentialRepo,
      encryptionKey: fixtures.encryptionKey,
      adapterFactory: fixtures.adapterFactory,
      runtimeMode: overrides?.runtimeMode ?? 'live',
      gmailEnabled: true,
      gmailOAuthClientId: 'gmail-client-fixture',
      mycalendarEnabled: true,
      mycalendarOAuthClientId: 'mycal-client-fixture',
      mysheetsEnabled: true,
      mysheetsOAuthClientId: 'mysheets-client-fixture',
      enableMySheetsDriveWriteTools: overrides?.enableMySheetsDriveWriteTools ?? false,
      telegramEnabled: true,
      telegramConnection: fixtures.telegramConnection,
      notionEnabled: true,
      notionConnection: fixtures.notionConnection,
      myjiraEnabled: true,
      jiraLlmEgressEnabled: true,
      jiraWorkspaceRepo: fixtures.jiraWorkspaceRepo,
      myslackEnabled: true,
      myslackWritesEnabled: overrides?.myslackWritesEnabled ?? true,
      myslackConnection: fixtures.myslackConnection,
      createMySlackAdapter: async () => ({ execute: async () => ({ ok: true }) }),
    },
    ...overrides?.extraOptions,
  });
}

export function buildPhase6BaselineDocument(
  serviceId: string,
  expectedInitialKind: PluginKind,
  scenarios: Record<string, ParitySnapshot>,
): Phase6ServiceBaselineFile {
  const toolDefinitions: Record<string, ToolDefinition> = {};
  const compactScenarios: Record<string, CompactParityScenarioDto> = {};

  for (const [key, snap] of Object.entries(scenarios)) {
    const toolNames = Object.keys(snap.tools).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const toolOverrides: Record<string, ToolDefinition> = {};
    for (const toolName of toolNames) {
      const def = snap.tools[toolName]!;
      if (!Object.hasOwn(toolDefinitions, toolName)) {
        toolDefinitions[toolName] = def;
      } else if (stableJsonStringify(toolDefinitions[toolName]) !== stableJsonStringify(def)) {
        toolOverrides[toolName] = def;
      }
    }
    compactScenarios[key] = {
      plugins: snap.plugins,
      toolNames,
      ...(Object.keys(toolOverrides).length > 0 ? { toolOverrides } : {}),
      owners: snap.owners,
      bindings: snap.bindings,
      terminalOnlyTools: snap.terminalOnlyTools,
      approvedDefinitionHashes: snap.approvedDefinitionHashes,
    };
  }

  const sortedToolDefinitions: Record<string, ToolDefinition> = {};
  for (const name of Object.keys(toolDefinitions).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    sortedToolDefinitions[name] = toolDefinitions[name]!;
  }

  return {
    schemaVersion: 1,
    baseSha: PHASE6_BASE_SHA,
    serviceId,
    expectedInitialKind,
    toolDefinitions: sortedToolDefinitions,
    scenarios: compactScenarios,
  };
}

export type BehaviorBranchCalled =
  | 'none'
  | 'native_plugin'
  | 'legacy_gather'
  | 'blocked_conflict'
  | 'blocked_denied'
  | 'blocked_error';

export type BehaviorOutputShape =
  | 'none'
  | 'array'
  | 'paginated_object'
  | 'object'
  | 'primitive'
  | 'error';

export interface BehaviorSnapshot {
  caseId: string;
  phase: 'catalog' | 'planning' | 'execution';
  workspaceMode: 'personal' | 'organization' | 'legacy';
  runtimeMode: 'sandbox' | 'live';
  visibleTools: string[];
  ownersByTool: Record<string, { pluginId: string; kind: PluginKind }>;
  resolverStatus: {
    resolvedPluginIds: string[];
    errorsByPlugin: Record<string, string>;
    toolConflicts: Record<string, string[]>;
  };
  branchCalled: BehaviorBranchCalled;
  outputShape: BehaviorOutputShape;
  nextPageToken: string | null;
  policyCheck: {
    ok: boolean;
    skipped?: boolean;
    code?: string;
  };
  counts: {
    legacyLookupCalls: number;
    adapterCalls: number;
    transportCalls: number;
    reads: number;
    writes: number;
  };
  receiptStatus: 'none' | 'completed' | 'unknown' | 'reconciliation_required' | 'blocked';
}

export interface CaptureBehaviorOptions {
  serviceFilter?: string;
  planToValidate?: PlanResponse;
  catalogProbe?: () => Promise<ToolDefinition[]>;
  gatherProbe?: {
    tool: string;
    args: Record<string, unknown>;
    legacyGatherResult?: unknown;
    legacyGatherImpl?: (request: GatherSearchRequest) => Promise<unknown>;
  };
}

function classifyOutputShape(value: unknown): {
  outputShape: BehaviorOutputShape;
  nextPageToken: string | null;
} {
  if (value === undefined) {
    return { outputShape: 'none', nextPageToken: null };
  }
  if (Array.isArray(value)) {
    return { outputShape: 'array', nextPageToken: null };
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const token =
      typeof record.nextPageToken === 'string' && record.nextPageToken.length > 0
        ? record.nextPageToken
        : typeof record.nextCursor === 'string' && record.nextCursor.length > 0
          ? record.nextCursor
          : null;
    if (token !== null || Object.hasOwn(record, 'nextPageToken') || Object.hasOwn(record, 'nextCursor')) {
      return { outputShape: 'paginated_object', nextPageToken: token };
    }
    return { outputShape: 'object', nextPageToken: null };
  }
  return { outputShape: 'primitive', nextPageToken: null };
}

/**
 * Captures runtime behavior (visible tools, resolver fault isolation, Gather dispatch branch,
 * output shape, policy validation, and call counters) separately from static `captureRuntime`.
 */
export async function captureBehavior(
  registry: PluginRegistry,
  ctx: PluginRuntimeContext,
  caseId: string,
  options: CaptureBehaviorOptions = {},
): Promise<BehaviorSnapshot> {
  const phase = ctx.phase ?? 'planning';
  const runtimeMode = ctx.runtimeMode ?? 'live';

  const scoped = await registry.resolveForPlugins(ctx, { faultIsolate: true });

  const resolvedPluginIds = [...scoped.resolvedPluginIds].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const errorsByPlugin: Record<string, string> = {};
  for (const [id, err] of [...scoped.errorsByPlugin.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    errorsByPlugin[id] = err.message;
  }
  const toolConflicts: Record<string, string[]> = {};
  for (const [toolName, claimants] of [...scoped.toolConflicts.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    toolConflicts[toolName] = [...claimants].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  const rawVisibleTools = options.catalogProbe
    ? await options.catalogProbe()
    : scoped.runtime.tools.filter((tool) =>
        options.serviceFilter
          ? scoped.runtime.pluginByTool.get(tool.name)?.id === options.serviceFilter
          : true,
      );

  const visibleTools = [...new Set(rawVisibleTools.map((t) => t.name))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  const ownersByTool: Record<string, { pluginId: string; kind: PluginKind }> = {};
  for (const toolName of visibleTools) {
    const plugin = scoped.runtime.pluginByTool.get(toolName);
    const kind = scoped.runtime.pluginKindByTool.get(toolName);
    if (plugin && kind) {
      ownersByTool[toolName] = { pluginId: plugin.id, kind };
    }
  }

  let branchCalled: BehaviorBranchCalled = 'none';
  let outputShape: BehaviorOutputShape = 'none';
  let nextPageToken: string | null = null;
  const counts = {
    legacyLookupCalls: 0,
    adapterCalls: 0,
    transportCalls: 0,
    reads: 0,
    writes: 0,
  };

  if (options.gatherProbe) {
    const gather = createPluginAwareGatherSearch({
      pluginRegistry: registry,
      hasWorkspaceRepo: ctx.workspaceMode !== 'legacy',
      runtimeMode,
      legacyGather: async (req) => {
        counts.legacyLookupCalls += 1;
        counts.reads += 1;
        branchCalled = 'legacy_gather';
        if (options.gatherProbe!.legacyGatherImpl) {
          return options.gatherProbe!.legacyGatherImpl(req);
        }
        return options.gatherProbe!.legacyGatherResult ?? { items: [] };
      },
    });

    try {
      const output = await gather({
        tool: options.gatherProbe.tool,
        args: options.gatherProbe.args,
        signal: ctx.signal,
        actor: ctx.userId
          ? {
              userId: ctx.userId,
              workspaceId: ctx.workspaceId ?? null,
              workspaceMode: ctx.workspaceMode,
              ...(ctx.rawWorkspaceMode !== undefined
                ? { rawWorkspaceMode: ctx.rawWorkspaceMode }
                : {}),
            }
          : undefined,
      });
      if (branchCalled === 'none') {
        branchCalled = 'native_plugin';
        counts.adapterCalls += 1;
        counts.reads += 1;
      }
      const classified = classifyOutputShape(output);
      outputShape = classified.outputShape;
      nextPageToken = classified.nextPageToken;
    } catch (err) {
      outputShape = 'error';
      nextPageToken = null;
      if (err instanceof ToolOwnershipConflictError) {
        branchCalled = 'blocked_conflict';
      } else {
        branchCalled = 'blocked_error';
      }
    }
  }

  let policyCheck: BehaviorSnapshot['policyCheck'] = { ok: true };
  let receiptStatus: BehaviorSnapshot['receiptStatus'] = 'none';
  if (options.planToValidate) {
    const check = await resolveAndValidateExecutionPlugins(
      registry,
      options.planToValidate,
      () => ctx,
    );
    if (check.ok) {
      policyCheck = { ok: true, skipped: check.skipped };
      receiptStatus = 'completed';
    } else {
      policyCheck = { ok: false, code: check.code };
      receiptStatus = 'blocked';
    }
  }

  return {
    caseId,
    phase,
    workspaceMode: ctx.workspaceMode,
    runtimeMode,
    visibleTools,
    ownersByTool,
    resolverStatus: {
      resolvedPluginIds,
      errorsByPlugin,
      toolConflicts,
    },
    branchCalled,
    outputShape,
    nextPageToken,
    policyCheck,
    counts,
    receiptStatus,
  };
}

/**
 * Compares two `BehaviorSnapshot` DTOs captured at the same phase across control and candidate.
 */
export function compareBehavior(
  before: BehaviorSnapshot,
  after: BehaviorSnapshot,
  migratedIds: ReadonlySet<string> = new Set(),
): string[] {
  const diffs: string[] = [];

  if (before.phase !== after.phase) {
    diffs.push(`phase: "${before.phase}" -> "${after.phase}"`);
  }
  if (before.workspaceMode !== after.workspaceMode) {
    diffs.push(`workspaceMode: "${before.workspaceMode}" -> "${after.workspaceMode}"`);
  }
  if (before.runtimeMode !== after.runtimeMode) {
    diffs.push(`runtimeMode: "${before.runtimeMode}" -> "${after.runtimeMode}"`);
  }

  diffJsonValues(before.visibleTools, after.visibleTools, 'visibleTools', diffs);

  const allOwnerTools = Array.from(
    new Set([...Object.keys(before.ownersByTool), ...Object.keys(after.ownersByTool)]),
  ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const toolName of allOwnerTools) {
    const bo = before.ownersByTool[toolName];
    const ao = after.ownersByTool[toolName];
    if (!bo) {
      diffs.push(`ownersByTool.extra:${toolName}`);
      continue;
    }
    if (!ao) {
      diffs.push(`ownersByTool.missing:${toolName}`);
      continue;
    }
    if (bo.pluginId !== ao.pluginId) {
      diffs.push(`ownersByTool.${toolName}.pluginId: "${bo.pluginId}" -> "${ao.pluginId}"`);
    }
    if (bo.kind !== ao.kind) {
      const allowedTransition =
        bo.pluginId === ao.pluginId &&
        migratedIds.has(bo.pluginId) &&
        bo.kind === 'legacy_bridge' &&
        ao.kind === 'native';
      if (!allowedTransition) {
        diffs.push(`ownersByTool.${toolName}.kind: "${bo.kind}" -> "${ao.kind}"`);
      }
    }
  }

  if (before.branchCalled !== after.branchCalled) {
    diffs.push(`branchCalled: "${before.branchCalled}" -> "${after.branchCalled}"`);
  }
  if (before.outputShape !== after.outputShape) {
    diffs.push(`outputShape: "${before.outputShape}" -> "${after.outputShape}"`);
  }
  if (before.nextPageToken !== after.nextPageToken) {
    diffs.push(
      `nextPageToken: ${JSON.stringify(before.nextPageToken)} -> ${JSON.stringify(after.nextPageToken)}`,
    );
  }
  diffJsonValues(before.policyCheck, after.policyCheck, 'policyCheck', diffs);
  diffJsonValues(before.counts, after.counts, 'counts', diffs);
  if (before.receiptStatus !== after.receiptStatus) {
    diffs.push(`receiptStatus: "${before.receiptStatus}" -> "${after.receiptStatus}"`);
  }

  return diffs;
}
