import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PluginRuntimeContext, ServicePlugin, ToolDefinition } from '@wap/tool-schemas';
import { validateSchemaValue } from '@wap/tool-schemas';
import { canonicalJson, sha256Hex } from '../../src/services/external/policy.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import { registerServices } from '../../src/services/plugins/register.js';
import { COMPAT_SAMPLE_STEPS } from '../helpers/phase6-compat.js';
import {
  EXPECTED_NATIVE_IDS,
  PHASE6_BASE_SHA,
  PHASE6_BUILTIN_IDS,
  PHASE6_MIGRATION_ORDER,
  expectedKindForBuiltin,
  validateBuiltinRegistryOwnership,
} from '../helpers/phase6-owners.js';
import {
  PHASE6_FIXTURE_IDS,
  buildPhase6BaseRegistry,
  captureRuntime,
  compareCatalogs,
  compareRuntime,
  computeExpectedNativeDefinitionHash,
  createPhase6BaseFixtures,
  loadPhase6BaselineFixture,
  sliceSnapshotForService,
  type ParitySnapshot,
} from '../helpers/native-parity.js';

const FIXTURES_DIR = fileURLToPath(
  new URL('../integration/fixtures/phase6', import.meta.url),
);

function makeTool(overrides: Partial<ToolDefinition> & Pick<ToolDefinition, 'name' | 'service'>): ToolDefinition {
  return {
    description: `Tool ${overrides.name}`,
    sideEffect: 'read',
    riskLevel: 'low',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 120 },
        projectId: { type: 'string', minLength: 1 },
      },
      required: ['projectId', 'title'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
      },
      required: ['id'],
    },
    ...overrides,
  };
}

describe('Phase 6A.1a (A1): native ownership and catalog/runtime parity', () => {
  describe('EXPECTED_NATIVE_IDS and 13 built-in service inventory (P2-01)', () => {
    it('defines exactly 13 unique built-in IDs with github and trello as initial native pilots', () => {
      expect(PHASE6_BUILTIN_IDS).toHaveLength(13);
      expect(new Set(PHASE6_BUILTIN_IDS).size).toBe(13);
      expect(PHASE6_MIGRATION_ORDER).toHaveLength(11);
      expect(new Set(PHASE6_MIGRATION_ORDER).size).toBe(11);
      expect([...EXPECTED_NATIVE_IDS].sort()).toEqual(['github', 'trello']);
      for (const id of EXPECTED_NATIVE_IDS) {
        expect(PHASE6_BUILTIN_IDS).toContain(id);
        expect(PHASE6_MIGRATION_ORDER).not.toContain(id);
      }
      for (const id of PHASE6_MIGRATION_ORDER) {
        expect(PHASE6_BUILTIN_IDS).toContain(id);
        expect(expectedKindForBuiltin(id)).toBe('legacy_bridge');
      }
    });

    it('validates exact 13 built-in ownership against registerServices() without extras or duplicates', () => {
      const registry = registerServices(new PluginRegistry(), {});
      expect(validateBuiltinRegistryOwnership(registry, EXPECTED_NATIVE_IDS)).toEqual([]);
      expect(registry.list()).toHaveLength(13);
      for (const plugin of registry.list()) {
        expect(plugin.kind).toBe(expectedKindForBuiltin(plugin.id));
      }
    });

    it('rejects unexpected native promotion or extra unregistered built-in IDs', () => {
      const registry = registerServices(new PluginRegistry(), {});
      const badExpected = new Set(['github', 'trello', 'notion']);
      const diffs = validateBuiltinRegistryOwnership(registry, badExpected);
      expect(diffs.some((d) => d.includes('notion') && d.includes('native'))).toBe(true);

      const withExtra = registerServices(new PluginRegistry(), {
        extraPlugins: [
          {
            id: 'extra_svc',
            kind: 'native',
            displayName: 'Extra',
            description: 'Extra plugin',
            ui: { category: 'ops', iconKey: 'extra', connectMode: 'shared_credentials' },
            resolveRuntime: async () => null,
          },
        ],
      });
      const extraDiffs = validateBuiltinRegistryOwnership(withExtra, EXPECTED_NATIVE_IDS);
      expect(extraDiffs.some((d) => d.includes('extra_svc'))).toBe(true);
    });
  });

  describe('compareCatalogs()', () => {
    it('ignores tool declaration order and nested JSON key order without false diffs', () => {
      const toolA1 = makeTool({ name: 'alpha.read', service: 'alpha', sideEffect: 'read' });
      const toolB1 = makeTool({ name: 'alpha.write', service: 'alpha', sideEffect: 'write', riskLevel: 'high' });

      const toolA2: ToolDefinition = {
        riskLevel: 'low',
        sideEffect: 'read',
        service: 'alpha',
        name: 'alpha.read',
        description: toolA1.description,
        outputSchema: {
          required: ['id'],
          properties: { id: { type: 'string' } },
          type: 'object',
        },
        inputSchema: {
          additionalProperties: false,
          required: ['projectId', 'title'],
          properties: {
            projectId: { minLength: 1, type: 'string' },
            title: { maxLength: 120, minLength: 1, type: 'string' },
          },
          type: 'object',
        },
      };
      const toolB2: ToolDefinition = { ...toolB1 };

      expect(compareCatalogs([toolA1, toolB1], [toolB2, toolA2])).toEqual([]);
    });

    it('detects duplicate tool declarations before Map aggregation', () => {
      const toolA = makeTool({ name: 'alpha.read', service: 'alpha' });
      const diffs = compareCatalogs([toolA], [toolA, { ...toolA }]);
      expect(diffs).toContain('after:duplicate:alpha.read');
    });

    it('detects nested schema changes, array order drift, and read->write sideEffect changes with exact paths', () => {
      const before = [makeTool({ name: 'alpha.item', service: 'alpha', sideEffect: 'read' })];
      const afterNested = [
        makeTool({
          name: 'alpha.item',
          service: 'alpha',
          sideEffect: 'read',
          inputSchema: {
            type: 'object',
            properties: {
              title: { type: 'string', minLength: 1, maxLength: 60 },
              projectId: { type: 'string', minLength: 1 },
            },
            required: ['projectId', 'title'],
            additionalProperties: false,
          },
        }),
      ];
      expect(compareCatalogs(before, afterNested)).toContain(
        'alpha.item.inputSchema.properties.title.maxLength: 120 -> 60',
      );

      const afterRequiredOrder = [
        makeTool({
          name: 'alpha.item',
          service: 'alpha',
          sideEffect: 'read',
          inputSchema: {
            type: 'object',
            properties: {
              title: { type: 'string', minLength: 1, maxLength: 120 },
              projectId: { type: 'string', minLength: 1 },
            },
            required: ['title', 'projectId'],
            additionalProperties: false,
          },
        }),
      ];
      expect(compareCatalogs(before, afterRequiredOrder).some((d) => d.startsWith('alpha.item.inputSchema.required'))).toBe(
        true,
      );

      const afterWrite = [makeTool({ name: 'alpha.item', service: 'alpha', sideEffect: 'write' })];
      expect(compareCatalogs(before, afterWrite)).toContain('alpha.item.sideEffect: "read" -> "write"');
    });
  });

  describe('captureRuntime() and compareRuntime() negative guards', () => {
    function makePairRegistry(options?: {
      alphaKind?: 'legacy_bridge' | 'native';
      betaKind?: 'legacy_bridge' | 'native';
      swapToolOwners?: boolean;
      swapBindings?: boolean;
      dropDigestDest?: boolean;
      mutateSchema?: boolean;
      mutateSideEffect?: boolean;
      addApprovedHashForAlpha?: string;
    }): PluginRegistry {
      const reg = new PluginRegistry();
      const alphaTool = makeTool({
        name: 'alpha.list',
        service: 'alpha',
        sideEffect: options?.mutateSideEffect ? 'write' : 'read',
        ...(options?.mutateSchema
          ? {
              inputSchema: {
                type: 'object',
                properties: {
                  title: { type: 'string', minLength: 1, maxLength: 40 },
                  projectId: { type: 'string', minLength: 1 },
                },
                required: ['projectId', 'title'],
                additionalProperties: false,
              },
            }
          : {}),
      });
      const betaTool = makeTool({
        name: 'beta.send',
        service: 'beta',
        sideEffect: 'write',
      });

      const alphaPlugin: ServicePlugin = {
        id: 'alpha',
        kind: options?.alphaKind ?? 'legacy_bridge',
        displayName: 'Alpha',
        description: 'Alpha service',
        ui: { category: 'ops', iconKey: 'alpha', connectMode: 'shared_credentials' },
        resolveRuntime: async () => {
          const tools = options?.swapToolOwners ? [betaTool] : [alphaTool];
          const bKey = options?.swapBindings ? 'native:alpha:alt' : 'native:alpha';
          return {
            pluginId: 'alpha',
            tools,
            bindings: {
              [bKey]: {
                pluginId: 'alpha',
                bindingKey: bKey,
                credentialId: 'cred-alpha',
                identityVersion: 1,
                scopeHash: 'a'.repeat(64),
                metadata: {
                  source: options?.alphaKind === 'native' ? 'native' : 'legacy_bridge',
                },
              },
            },
            toolBindings: { [tools[0]!.name]: bKey },
            ...(options?.addApprovedHashForAlpha
              ? { approvedDefinitionHashes: { [tools[0]!.name]: options.addApprovedHashForAlpha } }
              : {}),
            createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
          };
        },
      };

      const betaPlugin: ServicePlugin = {
        id: 'beta',
        kind: options?.betaKind ?? 'legacy_bridge',
        displayName: 'Beta',
        description: 'Beta service',
        ui: { category: 'messaging', iconKey: 'beta', connectMode: 'shared_credentials' },
        ...(options?.dropDigestDest
          ? {}
          : {
              digestDestination: {
                supportedWorkspaceModes: ['personal', 'organization'],
                deliver: async () => ({ externalId: 'msg-1', sentAt: new Date().toISOString() }),
              },
            }),
        resolveRuntime: async () => {
          const tools = options?.swapToolOwners ? [alphaTool] : [betaTool];
          return {
            pluginId: 'beta',
            tools,
            bindings: {
              'native:beta': {
                pluginId: 'beta',
                bindingKey: 'native:beta',
                credentialId: 'cred-beta',
                identityVersion: 1,
                scopeHash: 'b'.repeat(64),
                metadata: { source: 'legacy_bridge' },
              },
            },
            toolBindings: { [tools[0]!.name]: 'native:beta' },
            createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
          };
        },
      };

      reg.register(alphaPlugin);
      reg.register(betaPlugin);
      return reg;
    }

    const ctx: PluginRuntimeContext = {
      userId: 'user-a',
      workspaceMode: 'organization',
      workspaceId: 'ws-org-1',
      phase: 'planning',
    };

    it('permits legacy_bridge -> native kind and internal source label transition ONLY for IDs in migratedIds', async () => {
      const before = await captureRuntime(makePairRegistry(), ctx);
      const afterAlphaNative = await captureRuntime(makePairRegistry({ alphaKind: 'native' }), ctx);

      expect(compareRuntime(before, afterAlphaNative, new Set(['alpha']))).toEqual([]);
      const unexpectedDiffs = compareRuntime(before, afterAlphaNative, new Set());
      expect(unexpectedDiffs.some((d) => d.includes('plugins.alpha.kind'))).toBe(true);
      expect(unexpectedDiffs.some((d) => d.includes('owners.alpha.list.kind'))).toBe(true);
    });

    it('detects wrong owner with same tool count, swapped bindings, lost capability, schema drift, and sideEffect flip', async () => {
      const before = await captureRuntime(makePairRegistry(), ctx);

      const wrongOwner = await captureRuntime(makePairRegistry({ swapToolOwners: true }), ctx);
      expect(Object.keys(wrongOwner.tools)).toHaveLength(Object.keys(before.tools).length);
      expect(
        compareRuntime(before, wrongOwner, new Set()).some((d) => d.includes('owners.alpha.list.pluginId')),
      ).toBe(true);

      const swappedBindings = await captureRuntime(makePairRegistry({ swapBindings: true }), ctx);
      expect(
        compareRuntime(before, swappedBindings, new Set()).some((d) => d.includes('owners.alpha.list.bindingKey')),
      ).toBe(true);

      const lostCapability = await captureRuntime(makePairRegistry({ dropDigestDest: true }), ctx);
      expect(
        compareRuntime(before, lostCapability, new Set(['beta'])).some((d) =>
          d.includes('plugins.beta.capabilities.digestDestination'),
        ),
      ).toBe(true);

      const mutatedSchema = await captureRuntime(makePairRegistry({ mutateSchema: true }), ctx);
      expect(
        compareRuntime(before, mutatedSchema, new Set(['alpha'])).some((d) =>
          d.includes('alpha.list.inputSchema.properties.title.maxLength'),
        ),
      ).toBe(true);

      const flippedSideEffect = await captureRuntime(makePairRegistry({ mutateSideEffect: true }), ctx);
      expect(
        compareRuntime(before, flippedSideEffect, new Set(['alpha'])).some((d) =>
          d.includes('alpha.list.sideEffect'),
        ),
      ).toBe(true);
    });

    it('rejects duplicate plugin or duplicate tool registration at registry level before Map merge', async () => {
      const dupPluginReg = new PluginRegistry();
      const pluginA: ServicePlugin = {
        id: 'dup',
        kind: 'native',
        displayName: 'Dup',
        description: 'Dup',
        ui: { category: 'ops', iconKey: 'dup', connectMode: 'shared_credentials' },
        resolveRuntime: async () => null,
      };
      dupPluginReg.register(pluginA);
      expect(() => dupPluginReg.register(pluginA)).toThrow(/Duplicate plugin\.id/);

      const dupToolReg = new PluginRegistry();
      const sharedTool = makeTool({ name: 'dup.read', service: 'dup' });
      dupToolReg.register({
        id: 'dup_one',
        kind: 'native',
        displayName: 'Dup 1',
        description: 'Dup 1',
        ui: { category: 'ops', iconKey: 'dup1', connectMode: 'shared_credentials' },
        resolveRuntime: async () => ({
          pluginId: 'dup_one',
          tools: [sharedTool],
          bindings: { 'native:dup_one': { pluginId: 'dup_one', bindingKey: 'native:dup_one', credentialId: 'c1', identityVersion: 1 } },
          toolBindings: { 'dup.read': 'native:dup_one' },
          createAdapter: async () => ({ execute: async () => ({}) }),
        }),
      });
      dupToolReg.register({
        id: 'dup_two',
        kind: 'native',
        displayName: 'Dup 2',
        description: 'Dup 2',
        ui: { category: 'ops', iconKey: 'dup2', connectMode: 'shared_credentials' },
        resolveRuntime: async () => ({
          pluginId: 'dup_two',
          tools: [sharedTool],
          bindings: { 'native:dup_two': { pluginId: 'dup_two', bindingKey: 'native:dup_two', credentialId: 'c2', identityVersion: 1 } },
          toolBindings: { 'dup.read': 'native:dup_two' },
          createAdapter: async () => ({ execute: async () => ({}) }),
        }),
      });
      await expect(captureRuntime(dupToolReg, ctx)).rejects.toThrow(/Duplicate tool\.name/);
    });

    it('validates newly pinned A4b definition hashes independently against base definitions', async () => {
      const before = await captureRuntime(makePairRegistry(), ctx);
      const expectedHash = computeExpectedNativeDefinitionHash(before.tools['alpha.list']!);
      const afterValid = await captureRuntime(
        makePairRegistry({ alphaKind: 'native', addApprovedHashForAlpha: expectedHash }),
        ctx,
      );
      const afterTampered = await captureRuntime(
        makePairRegistry({ alphaKind: 'native', addApprovedHashForAlpha: 'f'.repeat(64) }),
        ctx,
      );

      expect(
        compareRuntime(before, afterValid, new Set(['alpha']), {
          expectedDefinitionHashes: { 'alpha.list': expectedHash },
        }),
      ).toEqual([]);

      expect(
        compareRuntime(before, afterTampered, new Set(['alpha']), {
          expectedDefinitionHashes: { 'alpha.list': expectedHash },
        }).some((d) => d.includes('approvedDefinitionHashes.alpha.list')),
      ).toBe(true);

      // Without expectedDefinitionHashes explicitly enabled, unexpected hash addition is flagged
      expect(
        compareRuntime(before, afterValid, new Set(['alpha'])).some((d) =>
          d.includes('approvedDefinitionHashes.alpha.list'),
        ),
      ).toBe(true);

      // Important #5: computeExpectedNativeDefinitionHash must match canonicalJson({ version: 'native-v1', definition: tool })
      expect(expectedHash).toBe(
        sha256Hex(canonicalJson({ version: 'native-v1', definition: before.tools['alpha.list']! })),
      );

      // Minor #2: expecting a hash for a tool absent from both before & after must flag a diff
      expect(
        compareRuntime(before, before, new Set(['alpha']), {
          expectedDefinitionHashes: { 'alpha.list': expectedHash },
        }).some((d) => d.includes('approvedDefinitionHashes.alpha.list')),
      ).toBe(true);
    });
  });

  describe('phase6-compat SAMPLE_STEPS schema validity (Critical #4)', () => {
    it('validates every SAMPLE_STEPS entry against its real ToolDefinition inputSchema', () => {
      for (const serviceId of PHASE6_BUILTIN_IDS) {
        const sample = COMPAT_SAMPLE_STEPS[serviceId];
        expect(sample, `Missing COMPAT_SAMPLE_STEPS entry for '${serviceId}'`).toBeDefined();
        const baseline = loadPhase6BaselineFixture(serviceId);
        const allToolDefs = new Map<string, ToolDefinition>();
        for (const scenario of Object.values(baseline.scenarios)) {
          for (const [name, def] of Object.entries(scenario.tools)) {
            allToolDefs.set(name, def);
          }
        }
        const toolDef = allToolDefs.get(sample!.tool);
        expect(
          toolDef,
          `SAMPLE_STEPS.${serviceId}.tool '${sample!.tool}' not found in baseline tools`,
        ).toBeDefined();
        const planErr = validateSchemaValue(sample!.args, toolDef!.inputSchema, `${serviceId}.args`, 'plan');
        expect(planErr, `Invalid plan-mode SAMPLE_STEPS args for ${serviceId}: ${String(planErr)}`).toBeNull();
        const resolvedErr = validateSchemaValue(sample!.args, toolDef!.inputSchema, `${serviceId}.args`, 'resolved');
        expect(resolvedErr, `Invalid resolved-mode SAMPLE_STEPS args for ${serviceId}: ${String(resolvedErr)}`).toBeNull();
      }
    });
  });

  describe('base fixtures for all 13 built-in IDs', () => {
    it('stores secret-free base fixtures for every built-in ID and matches live deterministic capture', async () => {
      const secretPatterns = [
        /xoxb-/i,
        /BEGIN PRIVATE KEY/i,
        /1\/\/[a-z0-9_-]+/i,
        /ntn-[a-z0-9_-]+/i,
        /gho_|ghu_|ghr_/i,
        /synthetic-secret/i,
      ];

      const fixtures = createPhase6BaseFixtures();
      const registry = buildPhase6BaseRegistry(fixtures);
      expect(validateBuiltinRegistryOwnership(registry, EXPECTED_NATIVE_IDS)).toEqual([]);

      const matrix: Array<{ key: string; ctx: PluginRuntimeContext }> = [
        { key: 'personal_catalog', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'personal', workspaceId: null, phase: 'catalog', runtimeMode: 'live' } },
        { key: 'personal_planning', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'personal', workspaceId: null, phase: 'planning', runtimeMode: 'live' } },
        { key: 'personal_execution', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'personal', workspaceId: null, phase: 'execution', runtimeMode: 'live' } },
        { key: 'organization_catalog', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'organization', workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg, phase: 'catalog', runtimeMode: 'live', isFeatureEnabled: (f) => f === 'jiraPlanningAllowed' || f === 'jiraContext' } },
        { key: 'organization_planning', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'organization', workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg, phase: 'planning', runtimeMode: 'live', isFeatureEnabled: (f) => f === 'jiraPlanningAllowed' || f === 'jiraContext' } },
        { key: 'organization_execution', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'organization', workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg, phase: 'execution', runtimeMode: 'live', isFeatureEnabled: (f) => f === 'jiraPlanningAllowed' || f === 'jiraContext' } },
        { key: 'legacy_catalog', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'legacy', workspaceId: null, phase: 'catalog', runtimeMode: 'live' } },
        { key: 'legacy_planning', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'legacy', workspaceId: null, phase: 'planning', runtimeMode: 'live' } },
        { key: 'legacy_execution', ctx: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'legacy', workspaceId: null, phase: 'execution', runtimeMode: 'live' } },
      ];

      const fullCaptures = new Map<string, ParitySnapshot>();
      for (const entry of matrix) {
        fullCaptures.set(entry.key, await captureRuntime(registry, entry.ctx));
      }

      const migratedSinceBase = new Set(
        [...EXPECTED_NATIVE_IDS].filter((id) => id !== 'github' && id !== 'trello'),
      );

      for (const serviceId of PHASE6_BUILTIN_IDS) {
        const filePath = join(FIXTURES_DIR, `${serviceId}.json`);
        expect(existsSync(filePath), `Missing baseline fixture ${serviceId}.json`).toBe(true);
        const raw = readFileSync(filePath, 'utf8');
        for (const pat of secretPatterns) {
          expect(raw, `Baseline ${serviceId}.json leaked secret pattern ${pat}`).not.toMatch(pat);
        }

        const baseline = loadPhase6BaselineFixture(serviceId);
        expect(baseline.schemaVersion).toBe(1);
        expect(baseline.baseSha).toBe(PHASE6_BASE_SHA);
        expect(baseline.serviceId).toBe(serviceId);

        for (const entry of matrix) {
          const actualSlice = sliceSnapshotForService(fullCaptures.get(entry.key)!, serviceId);
          const expectedSlice = baseline.scenarios[entry.key];
          expect(expectedSlice, `Missing scenario ${entry.key} in ${serviceId}.json`).toBeDefined();
          expect(
            compareRuntime(expectedSlice!, actualSlice, migratedSinceBase),
            `Parity drift for ${serviceId} (${entry.key})`,
          ).toEqual([]);
        }
      }

      // Minor #1: also verify jira sandbox_four_service_planning scenario against live deterministic capture
      const prevSandboxScenario = process.env.SANDBOX_SCENARIO;
      process.env.SANDBOX_SCENARIO = 'four_service';
      try {
        const sandboxReg = buildPhase6BaseRegistry(fixtures, { runtimeMode: 'sandbox' });
        const jiraSandboxFull = await captureRuntime(sandboxReg, {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'legacy',
          workspaceId: null,
          phase: 'planning',
          runtimeMode: 'sandbox',
        });
        const jiraBaseline = loadPhase6BaselineFixture('jira');
        expect(
          compareRuntime(
            jiraBaseline.scenarios.sandbox_four_service_planning!,
            sliceSnapshotForService(jiraSandboxFull, 'jira'),
            migratedSinceBase,
          ),
        ).toEqual([]);
      } finally {
        if (prevSandboxScenario === undefined) delete process.env.SANDBOX_SCENARIO;
        else process.env.SANDBOX_SCENARIO = prevSandboxScenario;
      }
    });
  });
});
