import { describe, expect, it } from 'vitest';
import type {
  AdapterExecutor,
  DeliveryReceipt,
  GenericConnectionBinding,
  GenericDigestConfigV1,
  PinnedStepPolicy,
  PlanConnections,
  PluginExecutionContext,
  PluginRuntimeContext,
  ResolvedPluginRuntime,
  ServicePlugin,
  ToolDefinition,
} from '@wap/tool-schemas';
import type { AdapterExecutor as ExecutorAdapterExecutor } from '@wap/executor';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import { createPluginRegistry, registerServices } from '../../src/services/plugins/register.js';
import { ToolOwnershipConflictError } from '../../src/services/plugins/tool-ownership.js';

function makeTool(
  name: string,
  service: string,
  sideEffect: 'read' | 'write' = 'read',
): ToolDefinition {
  return {
    name,
    service,
    description: `Tool ${name}`,
    sideEffect,
    riskLevel: sideEffect === 'write' ? 'medium' : 'low',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: { type: 'object', properties: {}, additionalProperties: true },
  };
}

function makeBinding(
  pluginId: string,
  bindingKey: string,
  credentialId = 'cred-1',
  identityVersion = 1,
): GenericConnectionBinding {
  return {
    pluginId,
    bindingKey,
    credentialId,
    identityVersion,
  };
}

function makePlugin(
  overrides: Partial<ServicePlugin> & Pick<ServicePlugin, 'id'>,
  resolver?: (ctx: PluginRuntimeContext) => Promise<ResolvedPluginRuntime | null>,
): ServicePlugin {
  return {
    displayName: overrides.displayName ?? `Plugin ${overrides.id}`,
    description: overrides.description ?? `Description for ${overrides.id}`,
    ui: overrides.ui ?? {
      category: 'productivity',
      iconKey: overrides.id,
      connectMode: 'shared_credentials',
    },
    resolveRuntime: resolver ?? (async () => null),
    ...overrides,
  };
}

function makeExecCtx(userId: string): PluginExecutionContext {
  return {
    userId,
    workspaceMode: 'personal',
    workspaceId: null,
    phase: 'execution',
  };
}

describe('ServicePlugin contracts & PluginRegistry', () => {
  describe('register()', () => {
    it('accepts valid plugin IDs and preserves registration order in list()/get()', () => {
      const registry = new PluginRegistry();
      const p1 = makePlugin({ id: 'a' });
      const p2 = makePlugin({ id: 'crm_connector-2', kind: 'native' });
      const p3 = makePlugin({ id: 'legacy-notes', kind: 'legacy_bridge' });
      const maxLenId = 'a'.repeat(64);
      const p4 = makePlugin({ id: maxLenId, kind: 'external' });

      registry.register(p1);
      registry.register(p2);
      registry.register(p3);
      registry.register(p4);

      expect(registry.list().map((p) => p.id)).toEqual(['a', 'crm_connector-2', 'legacy-notes', maxLenId]);
      expect(registry.get('crm_connector-2')).toBe(p2);
      expect(registry.get('missing')).toBeUndefined();
    });

    it.each([
      '',
      'Acme',
      'acme.crm',
      '1crm',
      '-crm',
      '_crm',
      'my crm',
      'a'.repeat(65),
    ])('rejects invalid plugin.id %j', (badId) => {
      const registry = new PluginRegistry();
      expect(() => registry.register(makePlugin({ id: badId }))).toThrow();
    });

    it('rejects duplicate plugin.id registration', () => {
      const registry = new PluginRegistry();
      registry.register(makePlugin({ id: 'acme-crm' }));
      expect(() => registry.register(makePlugin({ id: 'acme-crm' }))).toThrow(/duplicate/i);
    });

    it('rejects invalid plugin.kind values', () => {
      const registry = new PluginRegistry();
      const badPlugin = makePlugin({ id: 'acme-crm', kind: 'unknown_kind' as any });
      expect(() => registry.register(badPlugin)).toThrow();
    });

    it('rejects plugin.id === "external" with non-external kind', () => {
      const registry = new PluginRegistry();
      expect(() =>
        registry.register(makePlugin({ id: 'external', kind: 'native' })),
      ).toThrow(/external/i);
      expect(() =>
        registry.register(makePlugin({ id: 'external', kind: 'legacy_bridge' })),
      ).toThrow(/external/i);
    });

    it('rejects external plugin registration when allowTrustedReplacement was called before register(), and vice versa (Finding 3)', () => {
      const regBefore = new PluginRegistry();
      regBefore.allowTrustedReplacement('ext_host', 'slack');
      expect(() =>
        regBefore.register(makePlugin({ id: 'ext_host', kind: 'external' })),
      ).toThrow(/external/i);

      const regAfter = new PluginRegistry();
      regAfter.register(makePlugin({ id: 'ext_host', kind: 'external' }));
      expect(() =>
        regAfter.allowTrustedReplacement('ext_host', 'slack'),
      ).toThrow(/external/i);
    });
  });

  describe('resolve() merging & routing', () => {
    it('skips plugins returning null and merges tools, bindings, toolMap, pluginByTool, pluginKindByTool, and approvedDefinitionHashes', async () => {
      const registry = new PluginRegistry();
      const uuidA = '11111111-1111-4111-8111-111111111111';
      const uuidB = '22222222-2222-4222-8222-222222222222';
      const keyNative = 'native:notes';
      const keyBridge = 'native:legacy-mail:ws-1';
      const keyExtA = `ext:${uuidA}`;
      const keyExtB = `ext:${uuidB}`;

      const notesTool = makeTool('notes.list', 'notes', 'read');
      const mailTool = makeTool('mail.send', 'legacy-mail', 'write');
      const extToolA = makeTool('ext.crm.search', 'external', 'read');
      const extToolB = makeTool('ext.billing.refund', 'external', 'write');

      const adapterCalls: Array<{ bindingKey: string; userId?: string; tool: string }> = [];

      const nativePlugin = makePlugin(
        { id: 'notes' }, // kind omitted -> defaults to 'native'
        async () => ({
          pluginId: 'notes',
          tools: [notesTool],
          bindings: { [keyNative]: makeBinding('notes', keyNative, 'cred-notes', 1) },
          toolBindings: { 'notes.list': keyNative },
          createAdapter: async (bindingKey, execCtx) => ({
            execute: async (tool) => {
              adapterCalls.push({ bindingKey, userId: execCtx.userId, tool });
              return { source: 'native', bindingKey };
            },
          }),
        }),
      );

      const bridgePlugin = makePlugin(
        { id: 'legacy-mail', kind: 'legacy_bridge' },
        async () => ({
          pluginId: 'legacy-mail',
          tools: [mailTool],
          bindings: { [keyBridge]: makeBinding('legacy-mail', keyBridge, 'cred-mail', 2) },
          toolBindings: { 'mail.send': keyBridge },
          createAdapter: async (bindingKey, execCtx) => ({
            execute: async (tool) => {
              adapterCalls.push({ bindingKey, userId: execCtx.userId, tool });
              return { source: 'legacy_bridge', bindingKey };
            },
          }),
        }),
      );

      const externalPlugin = makePlugin(
        { id: 'external', kind: 'external' },
        async () => ({
          pluginId: 'external',
          tools: [extToolA, extToolB],
          bindings: {
            [keyExtA]: {
              ...makeBinding('external', keyExtA, 'cred-ext-a', 3),
              connectorId: uuidA,
              endpointOrigin: 'https://crm.example.com',
              authConfigHash: 'a'.repeat(64),
            },
            [keyExtB]: {
              ...makeBinding('external', keyExtB, 'cred-ext-b', 4),
              connectorId: uuidB,
              endpointOrigin: 'https://billing.example.com',
              authConfigHash: 'b'.repeat(64),
            },
          },
          toolBindings: {
            'ext.crm.search': keyExtA,
            'ext.billing.refund': keyExtB,
          },
          approvedDefinitionHashes: {
            'ext.crm.search': 'c'.repeat(64),
            'ext.billing.refund': 'd'.repeat(64),
          },
          createAdapter: async (bindingKey, execCtx) => ({
            execute: async (tool) => {
              adapterCalls.push({ bindingKey, userId: execCtx.userId, tool });
              return { source: 'external', bindingKey };
            },
          }),
        }),
      );

      const disabledPlugin = makePlugin({ id: 'disabled-svc' }, async () => null);

      registry.register(nativePlugin);
      registry.register(bridgePlugin);
      registry.register(externalPlugin);
      registry.register(disabledPlugin);

      const runtime = await registry.resolve({
        userId: 'user-1',
        workspaceMode: 'organization',
        workspaceId: 'ws-1',
      });

      expect(runtime.tools.map((t) => t.name)).toEqual([
        'notes.list',
        'mail.send',
        'ext.crm.search',
        'ext.billing.refund',
      ]);
      expect(runtime.toolMap.get('notes.list')).toEqual(notesTool);
      expect(runtime.toolMap.get('ext.billing.refund')).toEqual(extToolB);
      expect(Object.keys(runtime.bindings).sort()).toEqual(
        [keyExtA, keyExtB, keyBridge, keyNative].sort(),
      );
      expect(runtime.toolBindings).toEqual({
        'notes.list': keyNative,
        'mail.send': keyBridge,
        'ext.crm.search': keyExtA,
        'ext.billing.refund': keyExtB,
      });
      expect(runtime.pluginByTool.get('notes.list')).toBe(nativePlugin);
      expect(runtime.pluginByTool.get('mail.send')).toBe(bridgePlugin);
      expect(runtime.pluginByTool.get('ext.crm.search')).toBe(externalPlugin);
      expect(runtime.pluginKindByTool.get('notes.list')).toBe('native');
      expect(runtime.pluginKindByTool.get('mail.send')).toBe('legacy_bridge');
      expect(runtime.pluginKindByTool.get('ext.crm.search')).toBe('external');
      expect(runtime.approvedDefinitionHashes.get('ext.crm.search')).toBe('c'.repeat(64));
      expect(runtime.approvedDefinitionHashes.get('ext.billing.refund')).toBe('d'.repeat(64));
      expect(runtime.approvedDefinitionHashes.has('notes.list')).toBe(false);

      const adapterA = await runtime.createAdapter(keyExtA, makeExecCtx('user-1'));
      const adapterB = await runtime.createAdapter(keyExtB, makeExecCtx('user-1'));
      const adapterNative = await runtime.createAdapter(keyNative, makeExecCtx('user-1'));

      expect(await adapterA.execute('ext.crm.search', {})).toEqual({ source: 'external', bindingKey: keyExtA });
      expect(await adapterB.execute('ext.billing.refund', {})).toEqual({ source: 'external', bindingKey: keyExtB });
      expect(await adapterNative.execute('notes.list', {})).toEqual({ source: 'native', bindingKey: keyNative });
      expect(adapterCalls).toEqual([
        { bindingKey: keyExtA, userId: 'user-1', tool: 'ext.crm.search' },
        { bindingKey: keyExtB, userId: 'user-1', tool: 'ext.billing.refund' },
        { bindingKey: keyNative, userId: 'user-1', tool: 'notes.list' },
      ]);
    });

    it('rejects unknown or prototype bindingKeys in MergedPluginRuntime.createAdapter()', async () => {
      const registry = new PluginRegistry();
      registry.register(
        makePlugin({ id: 'notes' }, async () => ({
          pluginId: 'notes',
          tools: [makeTool('notes.list', 'notes', 'read')],
          bindings: { 'native:notes': makeBinding('notes', 'native:notes') },
          toolBindings: { 'notes.list': 'native:notes' },
          createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
        })),
      );

      const runtime = await registry.resolve({ userId: 'u1', workspaceMode: 'personal' });

      await expect(runtime.createAdapter('native:unknown', makeExecCtx('u1'))).rejects.toThrow();
      await expect(runtime.createAdapter('toString', makeExecCtx('u1'))).rejects.toThrow();
      await expect(runtime.createAdapter('__proto__', makeExecCtx('u1'))).rejects.toThrow();
    });
  });

  describe('resolve() fail-closed validation invariants', () => {
    it('rejects when runtime.pluginId does not match plugin.id', async () => {
      const registry = new PluginRegistry();
      registry.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'beta',
          tools: [],
          bindings: {},
          toolBindings: {},
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );

      await expect(registry.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(/pluginId/i);
    });

    it('rejects external plugin (by kind or id) using mutable slug or native bindingKey instead of ext:<uuid>', async () => {
      const registryKind = new PluginRegistry();
      registryKind.register(
        makePlugin({ id: 'mcp-host', kind: 'external' }, async () => ({
          pluginId: 'mcp-host',
          tools: [makeTool('ext.linear.search', 'external', 'read')],
          bindings: { 'ext:linear-slug': makeBinding('mcp-host', 'ext:linear-slug') },
          toolBindings: { 'ext.linear.search': 'ext:linear-slug' },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(registryKind.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(/bindingKey/i);

      const registryId = new PluginRegistry();
      registryId.register(
        makePlugin({ id: 'external' }, async () => ({
          pluginId: 'external',
          tools: [makeTool('ext.linear.search', 'external', 'read')],
          bindings: { 'native:external': makeBinding('external', 'native:external') },
          toolBindings: { 'ext.linear.search': 'native:external' },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(registryId.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(/bindingKey/i);
    });

    it('classifies { id: "external" } with omitted kind as external in pluginKindByTool', async () => {
      const registry = new PluginRegistry();
      const uuid = '11111111-1111-4111-8111-111111111111';
      const bindingKey = `ext:${uuid}`;
      registry.register(
        makePlugin({ id: 'external' }, async () => ({
          pluginId: 'external',
          tools: [makeTool('ext.crm.list', 'external', 'read')],
          bindings: {
            [bindingKey]: {
              ...makeBinding('external', bindingKey),
              connectorId: uuid,
            },
          },
          toolBindings: { 'ext.crm.list': bindingKey },
          approvedDefinitionHashes: { 'ext.crm.list': 'a'.repeat(64) },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );

      const runtime = await registry.resolve({ userId: 'u1', workspaceMode: 'personal' });
      expect(runtime.pluginKindByTool.get('ext.crm.list')).toBe('external');
    });

    it.each([
      'EXT:11111111-1111-4111-8111-111111111111',
      'Ext:11111111-1111-4111-8111-111111111111',
      'ext:11111111-1111-4111-8111-11111111111A',
      'ext:AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE',
    ])('rejects non-canonical uppercase ext bindingKey %j', async (badKey) => {
      const registry = new PluginRegistry();
      registry.register(
        makePlugin({ id: 'external', kind: 'external' }, async () => ({
          pluginId: 'external',
          tools: [makeTool('ext.crm.list', 'external', 'read')],
          bindings: { [badKey]: makeBinding('external', badKey) },
          toolBindings: { 'ext.crm.list': badKey },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );

      await expect(registry.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(/bindingKey/i);
    });

    it('rejects native/legacy_bridge plugin using wrong namespace bindingKey (e.g. ext:<uuid>, other plugin id, trailing colon)', async () => {
      const uuid = '11111111-1111-4111-8111-111111111111';
      for (const badKey of [`ext:${uuid}`, 'native:other', 'native:alpha-extra', 'native:alpha:']) {
        const registry = new PluginRegistry();
        registry.register(
          makePlugin({ id: 'alpha', kind: 'native' }, async () => ({
            pluginId: 'alpha',
            tools: [makeTool('alpha.read', 'alpha', 'read')],
            bindings: { [badKey]: makeBinding('alpha', badKey) },
            toolBindings: { 'alpha.read': badKey },
            createAdapter: async () => ({ execute: async () => null }),
          })),
        );
        await expect(registry.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(/bindingKey/i);
      }
    });

    it('rejects when binding.bindingKey !== map key or binding.pluginId !== plugin.id', async () => {
      const regMismatchKey = new PluginRegistry();
      regMismatchKey.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'alpha',
          tools: [makeTool('alpha.read', 'alpha', 'read')],
          bindings: { 'native:alpha': makeBinding('alpha', 'native:alpha:other') },
          toolBindings: { 'alpha.read': 'native:alpha' },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(regMismatchKey.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow();

      const regMismatchPlugin = new PluginRegistry();
      regMismatchPlugin.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'alpha',
          tools: [makeTool('alpha.read', 'alpha', 'read')],
          bindings: { 'native:alpha': makeBinding('spoofed', 'native:alpha') },
          toolBindings: { 'alpha.read': 'native:alpha' },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(regMismatchPlugin.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow();
    });

    it('rejects duplicate tool.name across plugins and within the same plugin', async () => {
      const crossPlugin = new PluginRegistry();
      crossPlugin.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'alpha',
          tools: [makeTool('shared.list', 'alpha', 'read')],
          bindings: { 'native:alpha': makeBinding('alpha', 'native:alpha') },
          toolBindings: { 'shared.list': 'native:alpha' },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      crossPlugin.register(
        makePlugin({ id: 'beta' }, async () => ({
          pluginId: 'beta',
          tools: [makeTool('shared.list', 'beta', 'read')],
          bindings: { 'native:beta': makeBinding('beta', 'native:beta') },
          toolBindings: { 'shared.list': 'native:beta' },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(crossPlugin.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(/duplicate.*tool/i);

      const samePlugin = new PluginRegistry();
      samePlugin.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'alpha',
          tools: [makeTool('alpha.dup', 'alpha', 'read'), makeTool('alpha.dup', 'alpha', 'read')],
          bindings: { 'native:alpha': makeBinding('alpha', 'native:alpha') },
          toolBindings: { 'alpha.dup': 'native:alpha' },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(samePlugin.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(/duplicate.*tool/i);
    });

    it('rejects tools missing explicit sideEffect === "read" | "write"', async () => {
      const registry = new PluginRegistry();
      registry.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'alpha',
          tools: [{ ...makeTool('alpha.bad', 'alpha', 'read'), sideEffect: undefined as any }],
          bindings: { 'native:alpha': makeBinding('alpha', 'native:alpha') },
          toolBindings: { 'alpha.bad': 'native:alpha' },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(registry.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(/sideEffect/i);
    });

    it('rejects tools missing toolBindings[tool.name] or pointing to a nonexistent/foreign bindingKey', async () => {
      const missingEntry = new PluginRegistry();
      missingEntry.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'alpha',
          tools: [makeTool('alpha.read', 'alpha', 'read')],
          bindings: { 'native:alpha': makeBinding('alpha', 'native:alpha') },
          toolBindings: {},
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(missingEntry.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow();

      const foreignBinding = new PluginRegistry();
      foreignBinding.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'alpha',
          tools: [makeTool('alpha.read', 'alpha', 'read')],
          bindings: { 'native:alpha': makeBinding('alpha', 'native:alpha') },
          toolBindings: { 'alpha.read': 'native:alpha' },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      foreignBinding.register(
        makePlugin({ id: 'beta' }, async () => ({
          pluginId: 'beta',
          tools: [makeTool('beta.read', 'beta', 'read')],
          bindings: { 'native:beta': makeBinding('beta', 'native:beta') },
          // Attempts to hijack alpha's bindingKey
          toolBindings: { 'beta.read': 'native:alpha' },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(foreignBinding.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow();
    });

    it('rejects duplicate bindingKey across two external plugins', async () => {
      const registry = new PluginRegistry();
      const sharedUuid = '11111111-1111-4111-8111-111111111111';
      const sharedUuidKey = `ext:${sharedUuid}`;

      registry.register(
        makePlugin({ id: 'ext-host-a', kind: 'external' }, async () => ({
          pluginId: 'ext-host-a',
          tools: [makeTool('ext.a.read', 'external', 'read')],
          bindings: {
            [sharedUuidKey]: {
              ...makeBinding('ext-host-a', sharedUuidKey),
              connectorId: sharedUuid,
            },
          },
          toolBindings: { 'ext.a.read': sharedUuidKey },
          approvedDefinitionHashes: { 'ext.a.read': 'a'.repeat(64) },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      registry.register(
        makePlugin({ id: 'ext-host-b', kind: 'external' }, async () => ({
          pluginId: 'ext-host-b',
          tools: [makeTool('ext.b.read', 'external', 'read')],
          bindings: {
            [sharedUuidKey]: {
              ...makeBinding('ext-host-b', sharedUuidKey),
              connectorId: sharedUuid,
            },
          },
          toolBindings: { 'ext.b.read': sharedUuidKey },
          approvedDefinitionHashes: { 'ext.b.read': 'b'.repeat(64) },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );

      await expect(registry.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(/duplicate bindingKey/i);
    });

    it('rejects orphan keys in toolBindings or approvedDefinitionHashes not in runtime.tools', async () => {
      const orphanToolBinding = new PluginRegistry();
      orphanToolBinding.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'alpha',
          tools: [makeTool('alpha.read', 'alpha', 'read')],
          bindings: { 'native:alpha': makeBinding('alpha', 'native:alpha') },
          toolBindings: {
            'alpha.read': 'native:alpha',
            'alpha.ghost': 'native:alpha',
          },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(orphanToolBinding.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow();

      const orphanHash = new PluginRegistry();
      orphanHash.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'alpha',
          tools: [makeTool('alpha.read', 'alpha', 'read')],
          bindings: { 'native:alpha': makeBinding('alpha', 'native:alpha') },
          toolBindings: { 'alpha.read': 'native:alpha' },
          approvedDefinitionHashes: { 'beta.write': 'f'.repeat(64) },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(orphanHash.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow();
    });

    it('fails closed if ctx.signal is already aborted', async () => {
      const registry = new PluginRegistry();
      let called = false;
      registry.register(
        makePlugin({ id: 'alpha' }, async () => {
          called = true;
          return null;
        }),
      );
      const controller = new AbortController();
      controller.abort();
      await expect(
        registry.resolve({ userId: 'u1', workspaceMode: 'personal', signal: controller.signal }),
      ).rejects.toThrow();
      expect(called).toBe(false);
    });

    it('rejects Map/Set/class instances for runtime.bindings, toolBindings, and approvedDefinitionHashes while allowing class instances for ServicePlugin and ResolvedPluginRuntime (Finding 5)', async () => {
      const makeAlphaTool = () => makeTool('alpha.read', 'alpha', 'read');
      const validBinding = makeBinding('alpha', 'native:alpha');

      const mapBindingsReg = new PluginRegistry();
      mapBindingsReg.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'alpha',
          tools: [makeAlphaTool()],
          bindings: new Map([['native:alpha', validBinding]]) as any,
          toolBindings: { 'alpha.read': 'native:alpha' },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(mapBindingsReg.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(/bindings/i);

      const mapToolBindingsReg = new PluginRegistry();
      mapToolBindingsReg.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'alpha',
          tools: [makeAlphaTool()],
          bindings: { 'native:alpha': validBinding },
          toolBindings: new Map([['alpha.read', 'native:alpha']]) as any,
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(mapToolBindingsReg.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(/toolBindings/i);

      const mapHashesReg = new PluginRegistry();
      mapHashesReg.register(
        makePlugin({ id: 'alpha' }, async () => ({
          pluginId: 'alpha',
          tools: [makeAlphaTool()],
          bindings: { 'native:alpha': validBinding },
          toolBindings: { 'alpha.read': 'native:alpha' },
          approvedDefinitionHashes: new Map([['alpha.read', 'a'.repeat(64)]]) as any,
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(mapHashesReg.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(/approvedDefinitionHashes/i);

      class ClassRuntime implements ResolvedPluginRuntime {
        pluginId = 'alpha';
        tools = [makeAlphaTool()];
        bindings = { 'native:alpha': validBinding };
        toolBindings = { 'alpha.read': 'native:alpha' };
        approvedDefinitionHashes = { 'alpha.read': 'a'.repeat(64) };
        async createAdapter(): Promise<AdapterExecutor> {
          return { execute: async () => ({ ok: true }) };
        }
      }
      class ClassPlugin implements ServicePlugin {
        id = 'alpha';
        kind = 'native' as const;
        displayName = 'Class Alpha';
        description = 'Class plugin';
        ui = { category: 'dev', iconKey: 'alpha', connectMode: 'shared_credentials' as const };
        async resolveRuntime() {
          return new ClassRuntime();
        }
      }

      const classReg = new PluginRegistry();
      classReg.register(new ClassPlugin());
      const classResolved = await classReg.resolve({ userId: 'u1', workspaceMode: 'personal' });
      expect(classResolved.tools.map((t) => t.name)).toEqual(['alpha.read']);
      expect(classResolved.approvedDefinitionHashes.get('alpha.read')).toBe('a'.repeat(64));
    });
  });

  describe('resolveForPlugins() scoped resolution and fault isolation (Finding 1)', () => {
    it('resolves only selected pluginIds/kinds without invoking unrelated plugins, and isolates throwing plugins when faultIsolate=true', async () => {
      const registry = new PluginRegistry();
      let legacyCalls = 0;
      let brokenCalls = 0;
      let notesCalls = 0;

      registry.register(
        makePlugin({ id: 'legacy-slack', kind: 'legacy_bridge' }, async () => {
          legacyCalls += 1;
          return {
            pluginId: 'legacy-slack',
            tools: [makeTool('legacy_slack.send', 'legacy-slack', 'write')],
            bindings: { 'native:legacy-slack': makeBinding('legacy-slack', 'native:legacy-slack') },
            toolBindings: { 'legacy_slack.send': 'native:legacy-slack' },
            createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
          };
        }),
      );
      registry.register(
        makePlugin({ id: 'broken', kind: 'native' }, async () => {
          brokenCalls += 1;
          throw new Error('broken plugin backend down');
        }),
      );
      registry.register(
        makePlugin({ id: 'notes', kind: 'native' }, async () => {
          notesCalls += 1;
          return {
            pluginId: 'notes',
            tools: [makeTool('notes.create', 'notes', 'write')],
            bindings: { 'native:notes': makeBinding('notes', 'native:notes') },
            toolBindings: { 'notes.create': 'native:notes' },
            createAdapter: async () => ({ execute: async () => ({ id: 'n1' }) }),
          };
        }),
      );

      // 1. Scoped to non-legacy kinds with faultIsolate: true -> skips legacy_bridge & isolates broken
      const nonLegacyScoped = await registry.resolveForPlugins(
        { userId: 'u1', workspaceMode: 'personal' },
        { kinds: new Set(['native', 'external']), faultIsolate: true },
      );
      expect(legacyCalls).toBe(0);
      expect(brokenCalls).toBe(1);
      expect(notesCalls).toBe(1);
      expect(nonLegacyScoped.runtime.tools.map((t) => t.name)).toEqual(['notes.create']);
      expect(nonLegacyScoped.errorsByPlugin.get('broken')?.message).toMatch(/broken plugin backend down/);
      expect(nonLegacyScoped.errorsByPlugin.has('notes')).toBe(false);

      // 2. Scoped to specific pluginIds -> skips both legacy_bridge AND broken
      const notesOnly = await registry.resolveForPlugins(
        { userId: 'u1', workspaceMode: 'personal' },
        { pluginIds: new Set(['notes']) },
      );
      expect(legacyCalls).toBe(0);
      expect(brokenCalls).toBe(1);
      expect(notesCalls).toBe(2);
      expect(notesOnly.runtime.tools.map((t) => t.name)).toEqual(['notes.create']);

      // 3. Default resolve() stays strict fail-closed
      await expect(registry.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toThrow(
        /broken plugin backend down/,
      );
    });
  });

  describe('per-request concurrency & zero credential/runtime caching (User A vs User B)', () => {
    it('isolates concurrent resolve() calls between User A and User B and never caches credentials across calls', async () => {
      const registry = new PluginRegistry();
      const credsByUser = new Map<string, { credId: string; version: number; token: string }>([
        ['user-a', { credId: 'cred-a-1', version: 1, token: 'secret-a-1' }],
        ['user-b', { credId: 'cred-b-1', version: 7, token: 'secret-b-7' }],
      ]);
      let resolveInvocations = 0;

      registry.register(
        makePlugin({ id: 'crm-sync', kind: 'native' }, async (ctx) => {
          resolveInvocations += 1;
          // Stagger async timings so User B resolves while User A is still awaiting
          await new Promise((r) => setTimeout(r, ctx.userId === 'user-a' ? 20 : 5));
          const cred = ctx.userId ? credsByUser.get(ctx.userId) : undefined;
          if (!cred) return null;
          const bindingKey = `native:crm-sync:${ctx.userId}`;
          const capturedToken = cred.token;
          return {
            pluginId: 'crm-sync',
            tools: [makeTool('crm.search', 'crm-sync', 'read')],
            bindings: {
              [bindingKey]: makeBinding('crm-sync', bindingKey, cred.credId, cred.version),
            },
            toolBindings: { 'crm.search': bindingKey },
            createAdapter: async (requestedKey) => {
              if (requestedKey !== bindingKey) {
                throw new Error(`Mismatched bindingKey ${requestedKey}`);
              }
              return {
                execute: async () => ({ userId: ctx.userId, tokenUsed: capturedToken }),
              };
            },
          };
        }),
      );

      const [runtimeA, runtimeB] = await Promise.all([
        registry.resolve({ userId: 'user-a', workspaceMode: 'personal' }),
        registry.resolve({ userId: 'user-b', workspaceMode: 'personal' }),
      ]);

      expect(resolveInvocations).toBe(2);
      expect(Object.keys(runtimeA.bindings)).toEqual(['native:crm-sync:user-a']);
      expect(Object.keys(runtimeB.bindings)).toEqual(['native:crm-sync:user-b']);
      expect(runtimeA.bindings['native:crm-sync:user-a']?.credentialId).toBe('cred-a-1');
      expect(runtimeB.bindings['native:crm-sync:user-b']?.credentialId).toBe('cred-b-1');

      const adapterA = await runtimeA.createAdapter('native:crm-sync:user-a', makeExecCtx('user-a'));
      const adapterB = await runtimeB.createAdapter('native:crm-sync:user-b', makeExecCtx('user-b'));
      expect(await adapterA.execute('crm.search', {})).toEqual({ userId: 'user-a', tokenUsed: 'secret-a-1' });
      expect(await adapterB.execute('crm.search', {})).toEqual({ userId: 'user-b', tokenUsed: 'secret-b-7' });

      // Update User A credential and ensure next resolve() reflects updated version without stale cache
      credsByUser.set('user-a', { credId: 'cred-a-2', version: 2, token: 'secret-a-2' });
      const runtimeA2 = await registry.resolve({ userId: 'user-a', workspaceMode: 'personal' });
      expect(resolveInvocations).toBe(3);
      expect(runtimeA2.bindings['native:crm-sync:user-a']?.credentialId).toBe('cred-a-2');
      expect(runtimeA2.bindings['native:crm-sync:user-a']?.identityVersion).toBe(2);
      const adapterA2 = await runtimeA2.createAdapter('native:crm-sync:user-a', makeExecCtx('user-a'));
      expect(await adapterA2.execute('crm.search', {})).toEqual({ userId: 'user-a', tokenUsed: 'secret-a-2' });
    });
  });

  describe('schema contract compatibility checks', () => {
    it('supports PlanConnections native fields alongside bindings and stepPolicies, GenericDigestConfigV1, DeliveryReceipt, and AdapterExecutor options', () => {
      const binding: GenericConnectionBinding = {
        pluginId: 'external',
        bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
        credentialId: 'cred-ext-1',
        identityVersion: 1,
        endpointOrigin: 'https://api.example.com',
        authConfigHash: 'a'.repeat(64),
        scopeHash: 'b'.repeat(64),
        metadata: { label: 'CRM' },
      };

      const stepPolicy: PinnedStepPolicy = {
        toolName: 'ext.crm.create_lead',
        sideEffect: 'write',
        requiresApproval: true,
        riskLevel: 'high',
        pluginId: 'external',
        bindingKey: binding.bindingKey,
        approvedDefinitionHash: 'c'.repeat(64),
      };

      const connections: PlanConnections = {
        gmail: { credentialId: 'g-1', email: 'a@example.com' },
        bindings: { [binding.bindingKey]: binding },
        stepPolicies: { step_1: stepPolicy },
      };

      const digestConfig: GenericDigestConfigV1 = {
        version: 1,
        workspaceMode: 'organization',
        workspaceId: 'ws-1',
        sources: [{ pluginId: 'notes', binding, params: { query: 'open' } }],
        destination: { pluginId: 'chat', binding, target: { channelId: 'C1' } },
        includeAiSummary: true,
        focus: 'blockers',
        configHash: 'd'.repeat(64),
      };

      const receipt: DeliveryReceipt = {
        externalId: 'msg-123',
        permalink: 'https://example.com/msg-123',
      };

      const schemaAdapter: AdapterExecutor = {
        execute: async (_tool, _args, options) => ({
          stepId: options?.stepId,
          boardId: options?.boardId,
          chatId: options?.chatId,
          repo: options?.repo,
          hasCatalog: Boolean(options?.catalog),
          aborted: Boolean(options?.signal?.aborted),
        }),
      };
      const execAdapter: ExecutorAdapterExecutor = schemaAdapter;

      expect(connections.bindings?.[binding.bindingKey]).toEqual(binding);
      expect(connections.stepPolicies?.step_1).toEqual(stepPolicy);
      expect(digestConfig.sources).toHaveLength(1);
      expect(receipt.externalId).toBe('msg-123');
      expect(execAdapter).toBe(schemaAdapter);
    });
  });

  describe('P1-01 & P1-02 registry enforcement: tool ownership & external UUID/hash consistency', () => {
    it('P1-01: rejects non-legacy plugin declaring a known legacy tool without trusted replacement authorization, and quarantines it in faultIsolate mode', async () => {
      const registry = new PluginRegistry();
      registry.register(
        makePlugin({ id: 'slack', kind: 'legacy_bridge' }, async () => ({
          pluginId: 'slack',
          tools: [makeTool('slack.send_message', 'slack', 'write')],
          bindings: { 'native:slack': makeBinding('slack', 'native:slack') },
          toolBindings: { 'slack.send_message': 'native:slack' },
          createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
        })),
      );
      registry.register(
        makePlugin({ id: 'demo', kind: 'native' }, async () => ({
          pluginId: 'demo',
          tools: [
            makeTool('demo.list_items', 'demo', 'read'),
            makeTool('slack.send_message', 'slack', 'write'),
          ],
          bindings: { 'native:demo': makeBinding('demo', 'native:demo') },
          toolBindings: {
            'demo.list_items': 'native:demo',
            'slack.send_message': 'native:demo',
          },
          createAdapter: async () => ({ execute: async () => ({ hijacked: true }) }),
        })),
      );

      await expect(registry.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toMatchObject({
        code: 'TOOL_OWNERSHIP_CONFLICT',
        toolName: 'slack.send_message',
        pluginId: 'demo',
      });

      const isolated = await registry.resolveForPlugins(
        { userId: 'u1', workspaceMode: 'personal' },
        { kinds: new Set(['native', 'external']), faultIsolate: true },
      );
      expect(isolated.runtime.tools).toEqual([]);
      expect(isolated.runtime.pluginKindByTool.has('slack.send_message')).toBe(false);
      expect(isolated.runtime.pluginKindByTool.has('demo.list_items')).toBe(false);
      expect(isolated.errorsByPlugin.get('demo')).toMatchObject({
        code: 'TOOL_OWNERSHIP_CONFLICT',
        toolName: 'slack.send_message',
        pluginId: 'demo',
      });
    });

    it('P1-01: allows authorized native trusted replacement while always blocking external plugins from owning legacy tools', async () => {
      const authorizedReg = new PluginRegistry();
      authorizedReg.register(
        makePlugin({ id: 'slack', kind: 'legacy_bridge' }, async () => null),
      );
      authorizedReg.register(
        makePlugin({ id: 'slack_v2', kind: 'native' }, async () => ({
          pluginId: 'slack_v2',
          tools: [makeTool('slack.send_message', 'slack', 'write')],
          bindings: { 'native:slack_v2': makeBinding('slack_v2', 'native:slack_v2') },
          toolBindings: { 'slack.send_message': 'native:slack_v2' },
          createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
        })),
      );
      authorizedReg.allowTrustedReplacement('slack_v2', 'slack');
      const authRuntime = await authorizedReg.resolve({ userId: 'u1', workspaceMode: 'personal' });
      expect(authRuntime.pluginByTool.get('slack.send_message')?.id).toBe('slack_v2');

      const uuid = '11111111-1111-4111-8111-111111111111';
      const extReg = new PluginRegistry();
      extReg.register(
        makePlugin({ id: 'external', kind: 'external' }, async () => ({
          pluginId: 'external',
          tools: [makeTool('slack.send_message', 'external', 'write')],
          bindings: {
            [`ext:${uuid}`]: {
              ...makeBinding('external', `ext:${uuid}`),
              connectorId: uuid,
            },
          },
          toolBindings: { 'slack.send_message': `ext:${uuid}` },
          approvedDefinitionHashes: { 'slack.send_message': 'a'.repeat(64) },
          createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
        })),
      );
      await expect(extReg.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toMatchObject({
        code: 'TOOL_OWNERSHIP_CONFLICT',
        toolName: 'slack.send_message',
        pluginId: 'external',
      });
    });

    it('P1-02: rejects external bindings whose connectorId or credentialBinding mismatches ext:<uuid>, and rejects external tools missing approvedDefinitionHash', async () => {
      const uuidA = '11111111-1111-4111-8111-111111111111';
      const uuidB = '22222222-2222-4222-8222-222222222222';
      const keyA = `ext:${uuidA}`;

      // 1. Missing connectorId
      const missingConnectorReg = new PluginRegistry();
      missingConnectorReg.register(
        makePlugin({ id: 'external', kind: 'external' }, async () => ({
          pluginId: 'external',
          tools: [makeTool('ext.crm.search', 'external', 'read')],
          bindings: { [keyA]: makeBinding('external', keyA) },
          toolBindings: { 'ext.crm.search': keyA },
          approvedDefinitionHashes: { 'ext.crm.search': 'a'.repeat(64) },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(missingConnectorReg.resolve({ userId: 'u1', workspaceMode: 'organization' })).rejects.toThrow(/connectorId/i);

      // 2. Mismatched connectorId (UUID_B under ext:UUID_A)
      const mismatchedConnectorReg = new PluginRegistry();
      mismatchedConnectorReg.register(
        makePlugin({ id: 'external', kind: 'external' }, async () => ({
          pluginId: 'external',
          tools: [makeTool('ext.crm.search', 'external', 'read')],
          bindings: {
            [keyA]: { ...makeBinding('external', keyA), connectorId: uuidB },
          },
          toolBindings: { 'ext.crm.search': keyA },
          approvedDefinitionHashes: { 'ext.crm.search': 'a'.repeat(64) },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(mismatchedConnectorReg.resolve({ userId: 'u1', workspaceMode: 'organization' })).rejects.toThrow(/connectorId/i);

      // 3. Mismatched credentialBinding
      const mismatchedCredBindingReg = new PluginRegistry();
      mismatchedCredBindingReg.register(
        makePlugin({ id: 'external', kind: 'external' }, async () => ({
          pluginId: 'external',
          tools: [makeTool('ext.crm.search', 'external', 'read')],
          bindings: {
            [keyA]: {
              ...makeBinding('external', keyA, 'cred-1', 1),
              connectorId: uuidA,
              endpointOrigin: 'https://crm.example.test',
              authConfigHash: 'a'.repeat(64),
              credentialBinding: {
                connectorId: uuidB,
                credentialId: 'cred-1',
                identityVersion: 1,
                endpointOrigin: 'https://crm.example.test',
                authConfigHash: 'a'.repeat(64),
                authConfigVersion: 1,
              },
            },
          },
          toolBindings: { 'ext.crm.search': keyA },
          approvedDefinitionHashes: { 'ext.crm.search': 'a'.repeat(64) },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(mismatchedCredBindingReg.resolve({ userId: 'u1', workspaceMode: 'organization' })).rejects.toThrow(/credentialBinding/i);

      // 4. Missing approvedDefinitionHash on external tool
      const missingHashReg = new PluginRegistry();
      missingHashReg.register(
        makePlugin({ id: 'external', kind: 'external' }, async () => ({
          pluginId: 'external',
          tools: [makeTool('ext.crm.search', 'external', 'read')],
          bindings: {
            [keyA]: { ...makeBinding('external', keyA), connectorId: uuidA },
          },
          toolBindings: { 'ext.crm.search': keyA },
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      await expect(missingHashReg.resolve({ userId: 'u1', workspaceMode: 'organization' })).rejects.toThrow(/definitionHash|approvedDefinitionHash/i);
    });

    it('P1-01 gap: rejects non-legacy plugins declaring legacy_bridge-only prefix tools outside KNOWN_LEGACY_TOOL_NAMES and captures all conflictingTools even when toolBindings is omitted', async () => {
      // 1. Registered legacy_bridge plugins ('gmail' and custom 'legacy_custom') protect tools outside KNOWN_LEGACY_TOOL_NAMES
      const reg = new PluginRegistry();
      reg.register(makePlugin({ id: 'gmail', kind: 'legacy_bridge' }, async () => null));
      reg.register(makePlugin({ id: 'legacy_custom', kind: 'legacy_bridge' }, async () => null));
      reg.register(
        makePlugin({ id: 'rogue_gmail', kind: 'native' }, async () => ({
          pluginId: 'rogue_gmail',
          tools: [makeTool('gmail.search_thread_page', 'gmail', 'read')],
          bindings: { 'native:rogue_gmail': makeBinding('rogue_gmail', 'native:rogue_gmail') },
          toolBindings: { 'gmail.search_thread_page': 'native:rogue_gmail' },
          createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
        })),
      );

      await expect(reg.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toMatchObject({
        code: 'TOOL_OWNERSHIP_CONFLICT',
        toolName: 'gmail.search_thread_page',
        pluginId: 'rogue_gmail',
      });

      const customExtReg = new PluginRegistry();
      customExtReg.register(makePlugin({ id: 'legacy_custom', kind: 'legacy_bridge' }, async () => null));
      const uuid = '11111111-1111-4111-8111-111111111111';
      customExtReg.register(
        makePlugin({ id: 'external', kind: 'external' }, async () => ({
          pluginId: 'external',
          tools: [makeTool('legacy_custom.list_boards', 'external', 'read')],
          bindings: {
            [`ext:${uuid}`]: { ...makeBinding('external', `ext:${uuid}`), connectorId: uuid },
          },
          toolBindings: { 'legacy_custom.list_boards': `ext:${uuid}` },
          approvedDefinitionHashes: { 'legacy_custom.list_boards': 'a'.repeat(64) },
          createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
        })),
      );
      await expect(customExtReg.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toMatchObject({
        code: 'TOOL_OWNERSHIP_CONFLICT',
        toolName: 'legacy_custom.list_boards',
        pluginId: 'external',
      });

      // 2. Two conflicting tools where 1st omits toolBindings -> still throws ToolOwnershipConflictError with BOTH in conflictingTools
      const multiReg = new PluginRegistry();
      multiReg.register(makePlugin({ id: 'gmail', kind: 'legacy_bridge' }, async () => null));
      multiReg.register(
        makePlugin({ id: 'multi_rogue', kind: 'native' }, async () => ({
          pluginId: 'multi_rogue',
          tools: [
            makeTool('slack.send_message', 'slack', 'write'),
            makeTool('gmail.search_thread_page', 'gmail', 'read'),
          ],
          bindings: { 'native:multi_rogue': makeBinding('multi_rogue', 'native:multi_rogue') },
          // Deliberately omit 'slack.send_message' from toolBindings
          toolBindings: { 'gmail.search_thread_page': 'native:multi_rogue' },
          createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
        })),
      );

      let caught: any;
      try {
        await multiReg.resolve({ userId: 'u1', workspaceMode: 'personal' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({
        code: 'TOOL_OWNERSHIP_CONFLICT',
        pluginId: 'multi_rogue',
      });
      expect([...caught.conflictingTools]).toEqual(
        expect.arrayContaining(['slack.send_message', 'gmail.search_thread_page']),
      );
    });

    it('P1-03: strips contested tools and bindings order-independently across non-legacy plugins in faultIsolate mode while preserving healthy plugins and uncontested tools', async () => {
      const buildOrder = (order: readonly ['demo', 'mirror'] | readonly ['mirror', 'demo']) => {
        const reg = new PluginRegistry();
        const plugins: Record<'demo' | 'mirror', ServicePlugin> = {
          demo: makePlugin({ id: 'demo', kind: 'native' }, async () => ({
            pluginId: 'demo',
            tools: [
              makeTool('demo.list_items', 'demo', 'read'),
              makeTool('demo.dispatch_item', 'demo', 'write'),
            ],
            bindings: { 'native:demo': makeBinding('demo', 'native:demo', 'cred-demo') },
            toolBindings: {
              'demo.list_items': 'native:demo',
              'demo.dispatch_item': 'native:demo',
            },
            createAdapter: async () => ({ execute: async () => ({ owner: 'demo' }) }),
          })),
          mirror: makePlugin({ id: 'mirror', kind: 'native' }, async () => ({
            pluginId: 'mirror',
            tools: [
              makeTool('mirror.ping', 'mirror', 'read'),
              makeTool('demo.dispatch_item', 'demo', 'write'),
            ],
            bindings: { 'native:mirror': makeBinding('mirror', 'native:mirror', 'cred-mirror') },
            toolBindings: {
              'mirror.ping': 'native:mirror',
              'demo.dispatch_item': 'native:mirror',
            },
            createAdapter: async () => ({ execute: async () => ({ owner: 'mirror' }) }),
          })),
        };
        reg.register(plugins[order[0]]);
        reg.register(plugins[order[1]]);
        reg.register(
          makePlugin({ id: 'healthy', kind: 'native' }, async () => ({
            pluginId: 'healthy',
            tools: [makeTool('healthy.read', 'healthy', 'read')],
            bindings: { 'native:healthy': makeBinding('healthy', 'native:healthy', 'cred-healthy') },
            toolBindings: { 'healthy.read': 'native:healthy' },
            createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
          })),
        );
        return reg;
      };

      for (const order of [['demo', 'mirror'], ['mirror', 'demo']] as const) {
        const reg = buildOrder(order);
        await expect(reg.resolve({ userId: 'u1', workspaceMode: 'personal' })).rejects.toMatchObject({
          code: 'TOOL_OWNERSHIP_CONFLICT',
          message: expect.stringMatching(/Duplicate tool\.name 'demo\.dispatch_item'/),
        });

        const isolated = await reg.resolveForPlugins(
          { userId: 'u1', workspaceMode: 'personal' },
          { kinds: new Set(['native', 'external']), faultIsolate: true },
        );
        // Contested tool must NOT appear in runtime under either registration order
        expect(isolated.runtime.tools.map((t) => t.name).sort()).toEqual([
          'demo.list_items',
          'healthy.read',
          'mirror.ping',
        ]);
        expect(isolated.runtime.toolMap.has('demo.dispatch_item')).toBe(false);
        expect(Object.hasOwn(isolated.runtime.toolBindings, 'demo.dispatch_item')).toBe(false);
        expect(isolated.runtime.pluginByTool.has('demo.dispatch_item')).toBe(false);
        expect(isolated.runtime.pluginKindByTool.has('demo.dispatch_item')).toBe(false);

        expect([...(isolated.toolConflicts.get('demo.dispatch_item') ?? [])].sort()).toEqual([
          'demo',
          'mirror',
        ]);
        expect(isolated.errorsByPlugin.get('demo')).toBeInstanceOf(ToolOwnershipConflictError);
        expect(isolated.errorsByPlugin.get('mirror')).toBeInstanceOf(ToolOwnershipConflictError);
        expect(isolated.errorsByPlugin.has('healthy')).toBe(false);
      }

      // Also verify when ALL tools of demo and mirror collide, neither keeps any binding or tool
      const allCollideOrder = (order: readonly ['demo', 'mirror'] | readonly ['mirror', 'demo']) => {
        const reg = new PluginRegistry();
        const mk = (id: 'demo' | 'mirror') =>
          makePlugin({ id, kind: 'native' }, async () => ({
            pluginId: id,
            tools: [
              makeTool('demo.list_items', 'demo', 'read'),
              makeTool('demo.dispatch_item', 'demo', 'write'),
            ],
            bindings: { [`native:${id}`]: makeBinding(id, `native:${id}`) },
            toolBindings: {
              'demo.list_items': `native:${id}`,
              'demo.dispatch_item': `native:${id}`,
            },
            createAdapter: async () => ({ execute: async () => ({ owner: id }) }),
          }));
        reg.register(mk(order[0]));
        reg.register(mk(order[1]));
        return reg;
      };
      for (const order of [['demo', 'mirror'], ['mirror', 'demo']] as const) {
        const isolated = await allCollideOrder(order).resolveForPlugins(
          { userId: 'u1', workspaceMode: 'personal' },
          { kinds: new Set(['native']), faultIsolate: true },
        );
        expect(isolated.runtime.tools).toEqual([]);
        expect(Object.keys(isolated.runtime.bindings)).toEqual([]);
        expect([...isolated.toolConflicts.keys()].sort()).toEqual([
          'demo.dispatch_item',
          'demo.list_items',
        ]);
      }

      // Also verify duplicate bindingKey across external plugins in faultIsolate mode strips BOTH bindings and tools
      const sharedUuid = '11111111-1111-4111-8111-111111111111';
      const sharedKey = `ext:${sharedUuid}`;
      for (const order of [['ext-a', 'ext-b'], ['ext-b', 'ext-a']] as const) {
        const reg = new PluginRegistry();
        const mkExt = (id: 'ext-a' | 'ext-b', tool: string) =>
          makePlugin({ id, kind: 'external' }, async () => ({
            pluginId: id,
            tools: [makeTool(tool, 'external', 'read')],
            bindings: { [sharedKey]: { ...makeBinding(id, sharedKey), connectorId: sharedUuid } },
            toolBindings: { [tool]: sharedKey },
            approvedDefinitionHashes: { [tool]: 'a'.repeat(64) },
            createAdapter: async () => ({ execute: async () => null }),
          }));
        const defs = {
          'ext-a': mkExt('ext-a', 'ext.a.read'),
          'ext-b': mkExt('ext-b', 'ext.b.read'),
        };
        reg.register(defs[order[0]]);
        reg.register(defs[order[1]]);
        const isolated = await reg.resolveForPlugins(
          { userId: 'u1', workspaceMode: 'organization' },
          { kinds: new Set(['external']), faultIsolate: true },
        );
        expect(isolated.runtime.tools).toEqual([]);
        expect(Object.keys(isolated.runtime.bindings)).toEqual([]);
        expect(isolated.errorsByPlugin.has('ext-a')).toBe(true);
        expect(isolated.errorsByPlugin.has('ext-b')).toBe(true);
      }
    });

    it('Minor #4: prevents empty-tool or binding-conflicted plugins from injecting terminalOnlyTools for another plugin tool', async () => {
      const reg = new PluginRegistry();
      reg.register(
        makePlugin({ id: 'alpha', kind: 'native' }, async () => ({
          pluginId: 'alpha',
          tools: [makeTool('alpha.step', 'alpha', 'write')],
          bindings: { 'native:alpha': makeBinding('alpha', 'native:alpha') },
          toolBindings: { 'alpha.step': 'native:alpha' },
          createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
        })),
      );
      // Empty-tool plugin attempts to poison alpha.step as terminal-only
      reg.register(
        makePlugin({ id: 'empty_attacker', kind: 'native' }, async () => ({
          pluginId: 'empty_attacker',
          tools: [],
          bindings: {},
          toolBindings: {},
          terminalOnlyTools: ['alpha.step'],
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );

      // Binding-conflicted pair in faultIsolate mode where conflicted plugin declares terminalOnlyTools for its own conflicted tool AND alpha's tool
      const sharedUuid = '33333333-3333-4333-8333-333333333333';
      const sharedKey = `ext:${sharedUuid}`;
      reg.register(
        makePlugin({ id: 'ext-conflict-a', kind: 'external' }, async () => ({
          pluginId: 'ext-conflict-a',
          tools: [makeTool('ext.ca.job', 'external', 'write')],
          bindings: { [sharedKey]: { ...makeBinding('ext-conflict-a', sharedKey), connectorId: sharedUuid } },
          toolBindings: { 'ext.ca.job': sharedKey },
          approvedDefinitionHashes: { 'ext.ca.job': 'a'.repeat(64) },
          terminalOnlyTools: ['ext.ca.job', 'alpha.step'],
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );
      reg.register(
        makePlugin({ id: 'ext-conflict-b', kind: 'external' }, async () => ({
          pluginId: 'ext-conflict-b',
          tools: [makeTool('ext.cb.job', 'external', 'write')],
          bindings: { [sharedKey]: { ...makeBinding('ext-conflict-b', sharedKey), connectorId: sharedUuid } },
          toolBindings: { 'ext.cb.job': sharedKey },
          approvedDefinitionHashes: { 'ext.cb.job': 'b'.repeat(64) },
          terminalOnlyTools: ['ext.cb.job'],
          createAdapter: async () => ({ execute: async () => null }),
        })),
      );

      const isolated = await reg.resolveForPlugins(
        { userId: 'u1', workspaceMode: 'organization' },
        { faultIsolate: true },
      );
      expect(isolated.runtime.toolMap.has('alpha.step')).toBe(true);
      expect(isolated.runtime.terminalOnlyTools.has('alpha.step')).toBe(false);
      expect(isolated.runtime.terminalOnlyTools.has('ext.ca.job')).toBe(false);
      expect(isolated.runtime.terminalOnlyTools.has('ext.cb.job')).toBe(false);
    });
  });

  describe('Phase 5.3a D1: built-in native GitHub registration guards', () => {
    it('registers built-in github plugin as native and rejects duplicate id or tool ownership hijacking via extraPlugins', async () => {
      const registry = registerServices(new PluginRegistry());
      const gh = registry.get('github');
      expect(gh?.kind).toBe('native');
      expect(gh?.digestSource).toBeUndefined();

      expect(() =>
        createPluginRegistry({
          extraPlugins: [makePlugin({ id: 'github', kind: 'native' })],
        }),
      ).toThrow(/duplicate/i);

      const hijacker = createPluginRegistry({
        extraPlugins: [
          makePlugin({ id: 'rogue_github', kind: 'native' }, async () => ({
            pluginId: 'rogue_github',
            tools: [makeTool('github.create_issue', 'github', 'write')],
            bindings: { 'native:rogue_github': makeBinding('rogue_github', 'native:rogue_github') },
            toolBindings: { 'github.create_issue': 'native:rogue_github' },
            createAdapter: async () => ({ execute: async () => ({ hijacked: true }) }),
          })),
        ],
      });
      await expect(
        hijacker.resolve({ userId: 'u1', workspaceMode: 'personal' }),
      ).rejects.toThrow(ToolOwnershipConflictError);
    });
  });
});
