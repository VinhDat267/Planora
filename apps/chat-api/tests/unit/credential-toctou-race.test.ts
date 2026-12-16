import { describe, expect, it, vi } from 'vitest';
import { encryptCredentials } from '@wap/tool-adapters';
import { StepRunner } from '@wap/executor';
import type {
  PlanResponse,
  PlanStep,
  PluginExecutionContext,
  PluginRuntimeContext,
  ServicePlugin,
  ToolDefinition,
} from '@wap/tool-schemas';
import { AdapterFactory, type AdapterContext } from '../../src/services/adapter-factory.js';
import { createPluginRegistry } from '../../src/services/plugins/register.js';
import {
  bindPlanWithScopedRegistry,
  resolveAndValidateExecutionPlugins,
} from '../../src/services/plugins/plan-binding.js';

const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const demoListTool: ToolDefinition = {
  name: 'demo.list_items',
  service: 'demo',
  description: 'List demo items',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: { projectId: { type: 'string' } },
    additionalProperties: true,
  },
  outputSchema: {
    type: 'object',
    properties: { items: { type: 'array' } },
    additionalProperties: true,
  },
};

function createDemoPlugin(): ServicePlugin {
  return {
    id: 'demo',
    kind: 'native',
    displayName: 'Demo',
    description: 'Demo plugin for mixed-plan binding',
    ui: { category: 'work', iconKey: 'demo', connectMode: 'shared_credentials' },
    resolveRuntime: async () => ({
      pluginId: 'demo',
      tools: [demoListTool],
      bindings: {
        'native:demo': {
          pluginId: 'demo',
          bindingKey: 'native:demo',
          credentialId: 'cred-demo-1',
          identityVersion: 1,
        },
      },
      toolBindings: { 'demo.list_items': 'native:demo' },
      createAdapter: async () => ({
        execute: async () => ({ items: [{ id: 'item-1' }] }),
      }),
    }),
  };
}

function createRuntimeCtx(): PluginRuntimeContext {
  return {
    userId: 'user-a',
    workspaceMode: 'organization',
    workspaceId: 'ws-org-race',
    phase: 'execution',
  };
}

function createHarness(initialRecord: {
  id: string;
  service: string;
  config: string;
  status: 'active';
}) {
  let currentRecord = initialRecord;
  let insideAdapterFactory = false;
  let onNextAdapterFactoryRead: (() => void) | undefined;

  const slackHttpCalls: Array<{ url: string; method: string; auth: string | null }> = [];
  const serviceFetchFn: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const auth = new Headers(init?.headers).get('Authorization');
    slackHttpCalls.push({ url, method, auth });
    if (url.includes('/chat.postMessage')) {
      return new Response(
        JSON.stringify({ ok: true, ts: '1700000000.000100', channel: 'C1' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/chat.getPermalink')) {
      return new Response(
        JSON.stringify({ ok: true, permalink: 'https://test.slack.com/archives/C1/p1700000000000100' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  const credentialRepo: any = {
    getCredentials: vi.fn(async (service: string) => {
      if (service !== 'slack') return null;
      if (insideAdapterFactory && onNextAdapterFactoryRead) {
        const mutate = onNextAdapterFactoryRead;
        onNextAdapterFactoryRead = undefined;
        mutate();
      }
      return currentRecord;
    }),
    getPersonalCredentials: vi.fn(async () => null),
  };

  const realAdapterFactory = new AdapterFactory({
    credentialRepo,
    encryptionKey: ENCRYPTION_KEY,
    serviceFetchFn,
  });

  const adapterFactoryProxy = {
    getAdapterForService: async (serviceName: string, context?: AdapterContext) => {
      insideAdapterFactory = true;
      try {
        return await realAdapterFactory.getAdapterForService(serviceName, context);
      } finally {
        insideAdapterFactory = false;
      }
    },
  };

  const registry = createPluginRegistry({
    legacyBridgeDeps: {
      credentialRepo,
      encryptionKey: ENCRYPTION_KEY,
      adapterFactory: adapterFactoryProxy,
    },
    extraPlugins: [createDemoPlugin()],
  });

  const slackStep: PlanStep = {
    id: 's_slack',
    tool: 'slack.send_message',
    description: 'Send Slack message',
    args: { channel: 'C1', text: 'Hello from TOCTOU test' },
    dependsOn: ['s_demo'],
  };

  const mixedPlan: PlanResponse = {
    kind: 'plan',
    thinking: 'List demo then post to Slack',
    summary: 'Mixed demo + Slack plan',
    warnings: [],
    steps: [
      {
        id: 's_demo',
        tool: 'demo.list_items',
        description: 'List demo',
        args: { projectId: 'p1' },
        dependsOn: [],
      },
      slackStep,
    ],
  };

  async function bindAndRunSlackStep(options?: {
    warmCacheBeforeValidation?: boolean;
    mutateAfterValidationBeforeAdapter?: () => void;
  }) {
    const runtimeCtx = createRuntimeCtx();
    const boundPlan = await bindPlanWithScopedRegistry(mixedPlan, registry, () => ({
      ...runtimeCtx,
      phase: 'planning',
    }));

    if (options?.warmCacheBeforeValidation) {
      await realAdapterFactory.getAdapterForService('slack', {
        userId: 'user-a',
        workspaceMode: 'organization',
        workspaceId: 'ws-org-race',
        phase: 'planning',
      });
    }

    const check = await resolveAndValidateExecutionPlugins(
      registry,
      boundPlan,
      () => runtimeCtx,
      slackStep,
    );
    expect(check.ok).toBe(true);
    if (!check.ok || !check.runtime) {
      throw new Error('Expected resolveAndValidateExecutionPlugins to pass before race hook');
    }

    if (options?.mutateAfterValidationBeforeAdapter) {
      onNextAdapterFactoryRead = options.mutateAfterValidationBeforeAdapter;
    }

    const stepOutputs = new Map<string, any>([
      ['s_demo', { items: [{ id: 'item-1' }] }],
    ]);
    const runner = new StepRunner({
      catalog: check.runtime.toolMap,
      stepPolicies: boundPlan.connections?.stepPolicies,
      getBoundAdapter: async ({ bindingKey, stepId }) => {
        const pinnedPolicy = boundPlan.connections?.stepPolicies?.[stepId];
        const pinnedBinding = boundPlan.connections?.bindings?.[bindingKey];
        const execCtx: PluginExecutionContext = {
          userId: runtimeCtx.userId,
          workspaceMode: runtimeCtx.workspaceMode,
          workspaceId: runtimeCtx.workspaceId ?? null,
          phase: 'execution',
          actorId: runtimeCtx.userId,
          conversationId: 'conv-toctou',
          planId: 'plan-toctou',
          stepId,
          binding: pinnedBinding,
          stepPolicy: pinnedPolicy,
          connections: boundPlan.connections,
        };
        return check.runtime!.createAdapter(bindingKey, execCtx);
      },
    });

    const stepResult = await runner.executeStep(slackStep, stepOutputs);
    return { boundPlan, stepResult };
  }

  return {
    slackHttpCalls,
    serviceFetchFn,
    realAdapterFactory,
    registry,
    setCurrentRecord: (next: typeof initialRecord) => {
      currentRecord = next;
    },
    bindAndRunSlackStep,
  };
}

describe('Credential TOCTOU race between LegacyServiceBridge validation and AdapterFactory', () => {
  it('succeeds and dispatches once with Bearer token A when credential A stays unchanged', async () => {
    const configA = encryptCredentials(
      { botToken: 'xoxb-token-A', allowedScope: { channels: ['C1'] } },
      ENCRYPTION_KEY,
    );
    const harness = createHarness({
      id: 'cred-slack-A',
      service: 'slack',
      config: configA,
      status: 'active',
    });

    const { boundPlan, stepResult } = await harness.bindAndRunSlackStep();

    expect(stepResult.status).toBe('success');
    const postCalls = harness.slackHttpCalls.filter((c) => c.url.includes('/chat.postMessage'));
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]!.auth).toBe('Bearer xoxb-token-A');

    // Scenario 5: expectedCredential / encrypted config never leaks into persisted plan bindings
    const slackBinding = boundPlan.connections?.bindings?.['native:slack'];
    expect(slackBinding).toBeDefined();
    expect(Object.hasOwn(slackBinding!, 'expectedCredential')).toBe(false);
    const serializedPlan = JSON.stringify(boundPlan);
    expect(serializedPlan).not.toContain('xoxb-token-A');
    expect(serializedPlan).not.toContain(configA);
    expect(serializedPlan).not.toContain('expectedCredential');
  });

  it('rejects pre-dispatch with 0 Slack HTTP calls when credential A is swapped to B (new record.id) between revalidateStepBinding and AdapterFactory', async () => {
    const configA = encryptCredentials(
      { botToken: 'xoxb-token-A', allowedScope: { channels: ['C1'] } },
      ENCRYPTION_KEY,
    );
    const configB = encryptCredentials(
      { botToken: 'xoxb-token-B', allowedScope: { channels: ['C1'] } },
      ENCRYPTION_KEY,
    );
    const harness = createHarness({
      id: 'cred-slack-A',
      service: 'slack',
      config: configA,
      status: 'active',
    });

    const { stepResult } = await harness.bindAndRunSlackStep({
      mutateAfterValidationBeforeAdapter: () => {
        harness.setCurrentRecord({
          id: 'cred-slack-B',
          service: 'slack',
          config: configB,
          status: 'active',
        });
      },
    });

    expect(stepResult.status).toBe('failed');
    expect(stepResult.error).toMatchObject({
      category: 'VALIDATION',
      details: expect.objectContaining({ requestSent: false }),
    });
    expect(harness.slackHttpCalls).toHaveLength(0);
  });

  it('rejects pre-dispatch with 0 Slack HTTP calls when botToken mutates A -> B in place (same record.id) on both cold and warmed cache', async () => {
    const configA = encryptCredentials(
      { botToken: 'xoxb-token-A', allowedScope: { channels: ['C1'] } },
      ENCRYPTION_KEY,
    );
    const configSameIdB = encryptCredentials(
      { botToken: 'xoxb-token-B-inplace', allowedScope: { channels: ['C1'] } },
      ENCRYPTION_KEY,
    );

    for (const warmCache of [false, true]) {
      const harness = createHarness({
        id: 'cred-slack-A',
        service: 'slack',
        config: configA,
        status: 'active',
      });

      const { stepResult } = await harness.bindAndRunSlackStep({
        warmCacheBeforeValidation: warmCache,
        mutateAfterValidationBeforeAdapter: () => {
          harness.setCurrentRecord({
            id: 'cred-slack-A',
            service: 'slack',
            config: configSameIdB,
            status: 'active',
          });
        },
      });

      expect(stepResult.status, `warmCache=${warmCache}`).toBe('failed');
      expect(stepResult.error, `warmCache=${warmCache}`).toMatchObject({
        category: 'VALIDATION',
        details: expect.objectContaining({ requestSent: false }),
      });
      expect(harness.slackHttpCalls, `warmCache=${warmCache}`).toHaveLength(0);
    }
  });

  it('rejects pre-dispatch with 0 Slack HTTP calls when allowedScope mutates in place (same record.id) on both cold and warmed cache', async () => {
    const configA = encryptCredentials(
      { botToken: 'xoxb-token-A', allowedScope: { channels: ['C1'] } },
      ENCRYPTION_KEY,
    );
    const configScopeChanged = encryptCredentials(
      { botToken: 'xoxb-token-A', allowedScope: { channels: ['C999'] } },
      ENCRYPTION_KEY,
    );

    for (const warmCache of [false, true]) {
      const harness = createHarness({
        id: 'cred-slack-A',
        service: 'slack',
        config: configA,
        status: 'active',
      });

      const { stepResult } = await harness.bindAndRunSlackStep({
        warmCacheBeforeValidation: warmCache,
        mutateAfterValidationBeforeAdapter: () => {
          harness.setCurrentRecord({
            id: 'cred-slack-A',
            service: 'slack',
            config: configScopeChanged,
            status: 'active',
          });
        },
      });

      expect(stepResult.status, `warmCache=${warmCache}`).toBe('failed');
      expect(stepResult.error, `warmCache=${warmCache}`).toMatchObject({
        category: 'VALIDATION',
        details: expect.objectContaining({ requestSent: false }),
      });
      expect(harness.slackHttpCalls, `warmCache=${warmCache}`).toHaveLength(0);
    }
  });

  it('enforces context.binding verification in AdapterFactory even when expectedCredential is omitted (cold cache, warmed cache, and non-execution phase)', async () => {
    const configA = encryptCredentials(
      { botToken: 'xoxb-token-A', allowedScope: { channels: ['C1'] } },
      ENCRYPTION_KEY,
    );
    const configB = encryptCredentials(
      { botToken: 'xoxb-token-B', allowedScope: { channels: ['C1'] } },
      ENCRYPTION_KEY,
    );
    const configScopeB = encryptCredentials(
      { botToken: 'xoxb-token-A', allowedScope: { channels: ['C2'] } },
      ENCRYPTION_KEY,
    );

    let currentRecord = {
      id: 'cred-slack-A',
      service: 'slack',
      config: configA,
      status: 'active',
    };
    const repo: any = {
      getCredentials: vi.fn(async () => currentRecord),
      getPersonalCredentials: vi.fn(async () => null),
    };
    const factory = new AdapterFactory({
      credentialRepo: repo,
      encryptionKey: ENCRYPTION_KEY,
    });

    const registry = createPluginRegistry({
      legacyBridgeDeps: { credentialRepo: repo, encryptionKey: ENCRYPTION_KEY },
    });
    const runtime = await registry.resolveForPlugins(
      { userId: 'user-a', workspaceMode: 'organization', workspaceId: 'ws-org-binding' },
      { pluginIds: new Set(['slack']), faultIsolate: false },
    );
    const pinnedBindingA = runtime.runtime.bindings['native:slack']!;

    // 1. Cold cache: in-place botToken change without expectedCredential -> AUTH_CONFIG_CHANGED
    currentRecord = { id: 'cred-slack-A', service: 'slack', config: configB, status: 'active' };
    await expect(
      factory.getAdapterForService('slack', {
        userId: 'user-a',
        workspaceMode: 'organization',
        workspaceId: 'ws-org-binding',
        phase: 'execution',
        binding: pinnedBindingA,
      }),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      details: { requestSent: false, code: 'AUTH_CONFIG_CHANGED' },
    });

    // 2. Cold cache: in-place scope change without expectedCredential -> SCOPE_CHANGED
    currentRecord = { id: 'cred-slack-A', service: 'slack', config: configScopeB, status: 'active' };
    await expect(
      factory.getAdapterForService('slack', {
        userId: 'user-a',
        workspaceMode: 'organization',
        workspaceId: 'ws-org-binding',
        phase: 'execution',
        binding: pinnedBindingA,
      }),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      details: { requestSent: false, code: 'SCOPE_CHANGED' },
    });

    // 3. Warmed cache with drifted scope B -> planning phase with binding must NOT take early cache shortcut, and execution must reject on cache hit too
    await factory.getAdapterForService('slack', {
      userId: 'user-a',
      workspaceMode: 'organization',
      workspaceId: 'ws-org-binding',
      phase: 'planning',
    });
    await expect(
      factory.getAdapterForService('slack', {
        userId: 'user-a',
        workspaceMode: 'organization',
        workspaceId: 'ws-org-binding',
        phase: 'planning',
        binding: pinnedBindingA,
      }),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      details: { requestSent: false, code: 'CREDENTIAL_CHANGED' },
    });
    // Re-warm cache since the mismatch above evicted it, then verify execution-phase cache hit also rejects
    await factory.getAdapterForService('slack', {
      userId: 'user-a',
      workspaceMode: 'organization',
      workspaceId: 'ws-org-binding',
      phase: 'planning',
    });
    await expect(
      factory.getAdapterForService('slack', {
        userId: 'user-a',
        workspaceMode: 'organization',
        workspaceId: 'ws-org-binding',
        phase: 'execution',
        binding: pinnedBindingA,
      }),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      details: { requestSent: false, code: 'CREDENTIAL_CHANGED' },
    });

    // 4. Credential ID changed without expectedCredential -> CREDENTIAL_CHANGED
    currentRecord = { id: 'cred-slack-B', service: 'slack', config: configA, status: 'active' };
    await expect(
      factory.getAdapterForService('slack', {
        userId: 'user-a',
        workspaceMode: 'organization',
        workspaceId: 'ws-org-binding',
        phase: 'execution',
        binding: pinnedBindingA,
      }),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      details: { requestSent: false, code: 'CREDENTIAL_CHANGED' },
    });
  });
});
