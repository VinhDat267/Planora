import { describe, expect, it, vi } from 'vitest';
import { MYSLACK_CORE_READ_TOOLS, type PinnedStepPolicy, type PlanStep, type ToolDefinition } from '@wap/tool-schemas';
import { ExecutionController, StepRunner } from '../src/index.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const KEY_A = `ext:${UUID_A}`;
const KEY_B = `ext:${UUID_B}`;

const billingRefundTool: ToolDefinition = {
  name: 'ext.billing.refund',
  service: 'external',
  description: 'Issue customer billing refund',
  sideEffect: 'write',
  riskLevel: 'high',
  inputSchema: {
    type: 'object',
    properties: {
      invoiceId: { type: 'string', minLength: 1 },
      amount: { type: 'number', minimum: 1 },
    },
    required: ['invoiceId', 'amount'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      refundId: { type: 'string' },
    },
    required: ['refundId'],
  },
};

const crmLookupTool: ToolDefinition = {
  name: 'ext.crm.lookup',
  service: 'external',
  description: 'Read CRM customer record',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      customerId: { type: 'string', minLength: 1 },
    },
    required: ['customerId'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      invoiceId: { type: 'string' },
      name: { type: 'string' },
    },
    required: ['invoiceId'],
  },
};

const runtimeCatalog = new Map<string, ToolDefinition>([
  [billingRefundTool.name, billingRefundTool],
  [crmLookupTool.name, crmLookupTool],
]);

describe('Task 1C: StepRunner bound dispatch & pinned stepPolicies', () => {
  it('routes multiple ext.<uuid> connectors in the same plan strictly via getBoundAdapter without ever calling getAdapter', async () => {
    const boundLookups: Array<{ toolName: string; bindingKey: string; stepId: string }> = [];
    const dispatches: Array<{ connector: string; tool: string; args: any }> = [];
    const legacyGetAdapter = vi.fn(() => ({
      execute: async () => ({ legacy: true }),
    }));

    const stepPolicies: Record<string, PinnedStepPolicy> = {
      step_lookup: {
        toolName: 'ext.crm.lookup',
        sideEffect: 'read',
        requiresApproval: true,
        riskLevel: 'low',
        pluginId: 'external',
        bindingKey: KEY_A,
        approvedDefinitionHash: 'c'.repeat(64),
      },
      step_refund: {
        toolName: 'ext.billing.refund',
        sideEffect: 'write',
        requiresApproval: true,
        riskLevel: 'high',
        pluginId: 'external',
        bindingKey: KEY_B,
        approvedDefinitionHash: 'd'.repeat(64),
      },
    };

    const runner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies,
      getAdapter: legacyGetAdapter,
      getBoundAdapter: async (target) => {
        boundLookups.push(target);
        return {
          execute: async (tool, args) => {
            dispatches.push({ connector: target.bindingKey, tool, args });
            if (tool === 'ext.crm.lookup') {
              return { invoiceId: 'inv_from_a', name: 'Acme' };
            }
            return { refundId: 'ref_from_b' };
          },
        };
      },
    });

    const controller = new ExecutionController({
      runner,
      steps: [
        {
          id: 'step_lookup',
          tool: 'ext.crm.lookup',
          description: 'Lookup CRM customer',
          args: { customerId: 'cust_1' },
          dependsOn: [],
        },
        {
          id: 'step_refund',
          tool: 'ext.billing.refund',
          description: 'Issue refund',
          args: { invoiceId: { $ref: 'step_lookup.output.invoiceId' }, amount: 42 },
          dependsOn: ['step_lookup'],
        },
      ],
    });

    const summary = await controller.runUntilPause();
    expect(summary.status).toBe('completed');
    expect(legacyGetAdapter).not.toHaveBeenCalled();
    expect(boundLookups).toEqual([
      { toolName: 'ext.crm.lookup', bindingKey: KEY_A, stepId: 'step_lookup' },
      { toolName: 'ext.billing.refund', bindingKey: KEY_B, stepId: 'step_refund' },
    ]);
    expect(dispatches).toEqual([
      { connector: KEY_A, tool: 'ext.crm.lookup', args: { customerId: 'cust_1' } },
      { connector: KEY_B, tool: 'ext.billing.refund', args: { invoiceId: 'inv_from_a', amount: 42 } },
    ]);
  });

  it('keeps sideEffect decoupled from requiresApproval (write + timeout -> unknown; read with requiresApproval=true + timeout -> failed)', async () => {
    const stepPolicies: Record<string, PinnedStepPolicy> = {
      read_approved: {
        toolName: 'ext.crm.lookup',
        sideEffect: 'read',
        requiresApproval: true,
        riskLevel: 'low',
        pluginId: 'external',
        bindingKey: KEY_A,
        approvedDefinitionHash: 'c'.repeat(64),
      },
      write_unflagged: {
        toolName: 'ext.billing.refund',
        sideEffect: 'write',
        requiresApproval: false,
        riskLevel: 'high',
        pluginId: 'external',
        bindingKey: KEY_B,
        approvedDefinitionHash: 'd'.repeat(64),
      },
    };

    const runner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies,
      getBoundAdapter: async () => ({
        execute: async (_tool, _args, opts) =>
          new Promise((_, reject) => {
            opts?.signal?.addEventListener(
              'abort',
              () => reject(opts.signal?.reason ?? new Error('Timeout')),
              { once: true },
            );
          }),
      }),
    });

    const readRes = await runner.executeStep(
      {
        id: 'read_approved',
        tool: 'ext.crm.lookup',
        description: 'Sensitive external read requiring approval',
        args: { customerId: 'c1' },
        dependsOn: [],
      },
      new Map(),
      { timeoutMs: 20 },
    );
    expect(readRes.status).toBe('failed');
    expect(readRes.error?.category).toBe('NETWORK');

    const writeRes = await runner.executeStep(
      {
        id: 'write_unflagged',
        tool: 'ext.billing.refund',
        description: 'Write step must stay unknown regardless of requiresApproval',
        args: { invoiceId: 'inv_1', amount: 10 },
        dependsOn: [],
      },
      new Map(),
      { timeoutMs: 20 },
    );
    expect(writeRes.status).toBe('unknown');
    expect(writeRes.error?.category).toBe('NETWORK');
  });

  it('fails closed pre-dispatch (failed, requestSent=false, 0 calls) on missing/mismatched stepPolicies or missing getBoundAdapter', async () => {
    const legacyGetAdapter = vi.fn(() => ({ execute: async () => ({ ok: true }) }));
    const boundExecute = vi.fn(async () => ({ ok: true }));

    // 1. Missing stepPolicies entirely on ext.* tool
    const noPoliciesRunner = new StepRunner({
      catalog: runtimeCatalog,
      getAdapter: legacyGetAdapter,
    });
    const noPoliciesRes = await noPoliciesRunner.executeStep(
      {
        id: 's1',
        tool: 'ext.billing.refund',
        description: 'Refund',
        args: { invoiceId: 'inv_1', amount: 10 },
        dependsOn: [],
      },
      new Map(),
    );
    expect(noPoliciesRes.status).toBe('failed');
    expect(noPoliciesRes.error?.category).toBe('VALIDATION');
    expect(noPoliciesRes.error?.details).toEqual({ requestSent: false });
    expect(legacyGetAdapter).not.toHaveBeenCalled();

    // 2. stepPolicies present for another step, missing for step.id
    const missingStepRunner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        other_step: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: KEY_B,
        },
      },
      getBoundAdapter: async () => ({ execute: boundExecute }),
    });
    const missingStepRes = await missingStepRunner.executeStep(
      {
        id: 's_missing',
        tool: 'ext.billing.refund',
        description: 'Missing policy for this step ID',
        args: { invoiceId: 'inv_1', amount: 10 },
        dependsOn: [],
      },
      new Map(),
    );
    expect(missingStepRes.status).toBe('failed');
    expect(missingStepRes.error?.category).toBe('VALIDATION');
    expect(missingStepRes.error?.details).toEqual({ requestSent: false });

    // 3. Mismatched policy.toolName vs step.tool
    const toolMismatchRunner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        s1: {
          toolName: 'ext.crm.lookup',
          sideEffect: 'read',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: KEY_A,
        },
      },
      getBoundAdapter: async () => ({ execute: boundExecute }),
    });
    const toolMismatchRes = await toolMismatchRunner.executeStep(
      {
        id: 's1',
        tool: 'ext.billing.refund',
        description: 'Tool mismatch',
        args: { invoiceId: 'inv_1', amount: 10 },
        dependsOn: [],
      },
      new Map(),
    );
    expect(toolMismatchRes.status).toBe('failed');
    expect(toolMismatchRes.error?.category).toBe('VALIDATION');
    expect(toolMismatchRes.error?.details).toEqual({ requestSent: false });

    // 4. Mismatched policy.sideEffect vs runtime catalog sideEffect
    const sideEffectMismatchRunner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        s1: {
          toolName: 'ext.billing.refund',
          sideEffect: 'read',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: KEY_B,
        },
      },
      getBoundAdapter: async () => ({ execute: boundExecute }),
    });
    const sideEffectMismatchRes = await sideEffectMismatchRunner.executeStep(
      {
        id: 's1',
        tool: 'ext.billing.refund',
        description: 'SideEffect mismatch',
        args: { invoiceId: 'inv_1', amount: 10 },
        dependsOn: [],
      },
      new Map(),
    );
    expect(sideEffectMismatchRes.status).toBe('failed');
    expect(sideEffectMismatchRes.error?.category).toBe('VALIDATION');
    expect(sideEffectMismatchRes.error?.details).toEqual({ requestSent: false });

    // 5. Missing getBoundAdapter even when policy is valid (never falls back to getAdapter!)
    const noBoundAdapterRunner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        s1: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: KEY_B,
          approvedDefinitionHash: 'd'.repeat(64),
        },
      },
      getAdapter: legacyGetAdapter,
    });
    const noBoundAdapterRes = await noBoundAdapterRunner.executeStep(
      {
        id: 's1',
        tool: 'ext.billing.refund',
        description: 'No getBoundAdapter',
        args: { invoiceId: 'inv_1', amount: 10 },
        dependsOn: [],
      },
      new Map(),
    );
    expect(noBoundAdapterRes.status).toBe('failed');
    expect(noBoundAdapterRes.error?.category).toBe('VALIDATION');
    expect(noBoundAdapterRes.error?.details).toEqual({ requestSent: false });
    expect(legacyGetAdapter).not.toHaveBeenCalled();
    expect(boundExecute).not.toHaveBeenCalled();
  });

  it('rejects non-positive / non-finite timeoutMs pre-dispatch with VALIDATION + requestSent=false (never unknown on write)', async () => {
    const executeSpy = vi.fn(async () => ({ refundId: 'r1' }));
    const runner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        s_write: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: KEY_B,
          approvedDefinitionHash: 'd'.repeat(64),
        },
      },
      getBoundAdapter: async () => ({ execute: executeSpy }),
      getAdapter: () => ({ execute: executeSpy }),
    });

    for (const badTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '100' as any]) {
      const extRes = await runner.executeStep(
        {
          id: 's_write',
          tool: 'ext.billing.refund',
          description: 'Invalid timeoutMs on bound write',
          args: { invoiceId: 'inv_1', amount: 10 },
          dependsOn: [],
        },
        new Map(),
        { timeoutMs: badTimeout },
      );
      expect(extRes.status, `bound timeout=${String(badTimeout)}`).toBe('failed');
      expect(extRes.error?.category).toBe('VALIDATION');
      expect(extRes.error?.details).toEqual({ requestSent: false });

      const legacyRes = await runner.executeStep(
        {
          id: 's_legacy_write',
          tool: 'trello.create_card',
          description: 'Invalid timeoutMs on legacy write',
          args: { listId: 'list_1', title: 'Card' },
          dependsOn: [],
        },
        new Map(),
        { timeoutMs: badTimeout },
      );
      expect(legacyRes.status, `legacy timeout=${String(badTimeout)}`).toBe('failed');
      expect(legacyRes.error?.category).toBe('VALIDATION');
      expect(legacyRes.error?.details).toEqual({ requestSent: false });
    }
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('marks pre-dispatch getBoundAdapter revalidation errors as failed with requestSent=false even on write tools', async () => {
    const runner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        s_write: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: KEY_B,
          approvedDefinitionHash: 'd'.repeat(64),
        },
      },
      getBoundAdapter: async () => {
        throw Object.assign(new Error('CREDENTIAL_CHANGED: Credential rotated'), {
          category: 'AUTH_ERROR',
        });
      },
    });

    const res = await runner.executeStep(
      {
        id: 's_write',
        tool: 'ext.billing.refund',
        description: 'Pre-dispatch revalidation error',
        args: { invoiceId: 'inv_1', amount: 10 },
        dependsOn: [],
      },
      new Map(),
    );
    expect(res.status).toBe('failed');
    expect(res.error?.category).toBe('AUTH_ERROR');
    expect(res.error?.details).toEqual({ requestSent: false });
  });

  it('supports mixed plans by routing legacy steps through getAdapter and bound steps through getBoundAdapter', async () => {
    const called: string[] = [];
    const runner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        s_ext: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: KEY_B,
          approvedDefinitionHash: 'd'.repeat(64),
        },
      },
      getAdapter: (serviceName) => ({
        execute: async (tool) => {
          called.push(`legacy:${serviceName}:${tool}`);
          return [{ id: 'b1', name: 'Ops' }];
        },
      }),
      getBoundAdapter: ({ bindingKey }) => ({
        execute: async (tool) => {
          called.push(`bound:${bindingKey}:${tool}`);
          return { refundId: 'ref_1' };
        },
      }),
    });

    const ctrl = new ExecutionController({
      runner,
      steps: [
        {
          id: 's_legacy',
          tool: 'trello.search_boards',
          description: 'Legacy lookup',
          args: { query: 'ops' },
          dependsOn: [],
        },
        {
          id: 's_ext',
          tool: 'ext.billing.refund',
          description: 'Bound write',
          args: { invoiceId: 'inv_1', amount: 15 },
          dependsOn: ['s_legacy'],
        },
      ] as PlanStep[],
    });

    const summary = await ctrl.runUntilPause();
    expect(summary.status).toBe('completed');
    expect(called).toEqual([
      'legacy:trello:trello.search_boards',
      `bound:${KEY_B}:ext.billing.refund`,
    ]);
  });

  it('never bypasses executeSlackRead for myslack.* read steps even when stepPolicies and getBoundAdapter are present without slackSnapshot', async () => {
    const myslackHistoryTool = MYSLACK_CORE_READ_TOOLS.find(
      (t) => t.name === 'myslack.conversations_history',
    )!;
    const boundExecuteSpy = vi.fn(async () => ({ messages: [] }));
    const legacyExecuteSpy = vi.fn(async () => ({ messages: [] }));

    const runner = new StepRunner({
      catalog: new Map([[myslackHistoryTool.name, myslackHistoryTool as unknown as ToolDefinition]]),
      stepPolicies: {
        s_slack_read: {
          toolName: 'myslack.conversations_history',
          sideEffect: 'read',
          requiresApproval: false,
          riskLevel: 'low',
          pluginId: 'myslack',
          bindingKey: 'native:myslack',
        },
      },
      getBoundAdapter: async () => ({ execute: boundExecuteSpy }),
      getAdapter: async () => ({ execute: legacyExecuteSpy }),
    });

    const res = await runner.executeStep(
      {
        id: 's_slack_read',
        tool: 'myslack.conversations_history',
        description: 'Read Slack history without slackSnapshot',
        args: { binding: { atiUserId: 'u1' }, channel: 'C123' },
        dependsOn: [],
      },
      new Map(),
    );

    expect(res.status).toBe('failed');
    expect(res.error?.category).toBe('AUTH_ERROR');
    expect(res.error?.details?.requestSent).toBe(false);
    expect(boundExecuteSpy).not.toHaveBeenCalled();
    expect(legacyExecuteSpy).not.toHaveBeenCalled();
  });

  it('Finding 4: handles frozen or non-writable pre-dispatch errors on write tools as failed with requestSent=false (never unknown)', async () => {
    const frozenBoundRunner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        s_write: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: KEY_B,
          approvedDefinitionHash: 'd'.repeat(64),
        },
      },
      getBoundAdapter: async () => {
        throw Object.freeze(Object.assign(new Error('frozen'), { category: 'AUTH_ERROR' }));
      },
    });

    const frozenRes = await frozenBoundRunner.executeStep(
      {
        id: 's_write',
        tool: 'ext.billing.refund',
        description: 'Frozen pre-dispatch error on write tool',
        args: { invoiceId: 'inv_1', amount: 10 },
        dependsOn: [],
      },
      new Map(),
    );
    expect(frozenRes.status).toBe('failed');
    expect(frozenRes.error?.category).toBe('AUTH_ERROR');
    expect(frozenRes.error?.message).toBe('frozen');
    expect(frozenRes.error?.details?.requestSent).toBe(false);

    const nonWritableDetailsRunner = new StepRunner({
      catalog: runtimeCatalog,
      getAdapter: async () => {
        const err: any = new Error('readonly details');
        err.category = 'AUTH_ERROR';
        Object.defineProperty(err, 'details', {
          value: { reason: 'revoked' },
          writable: false,
          configurable: false,
          enumerable: true,
        });
        throw err;
      },
    });

    const readonlyRes = await nonWritableDetailsRunner.executeStep(
      {
        id: 's_legacy_write',
        tool: 'trello.create_card',
        description: 'Readonly details pre-dispatch error on legacy write tool',
        args: { listId: 'list_1', title: 'Card' },
        dependsOn: [],
      },
      new Map(),
    );
    expect(readonlyRes.status).toBe('failed');
    expect(readonlyRes.error?.category).toBe('AUTH_ERROR');
    expect(readonlyRes.error?.details).toEqual({ reason: 'revoked', requestSent: false });
  });
});
