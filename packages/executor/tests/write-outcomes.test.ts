import { describe, expect, it } from 'vitest';
import type { PlanStep, ToolDefinition } from '@wap/tool-schemas';
import { ExecutionController, StepRunner, classifyEffect, isWriteTool } from '../src/index.js';

const billingRefundTool: ToolDefinition = {
  name: 'ext.billing.refund',
  service: 'external',
  description: 'Issue a customer billing refund (name deliberately lacks write verbs)',
  sideEffect: 'write',
  riskLevel: 'high',
  inputSchema: {
    type: 'object',
    properties: {
      invoiceId: { type: 'string', minLength: 1 },
      amount: { type: 'number', minimum: 1 },
      reason: { type: 'string' },
    },
    required: ['invoiceId', 'amount'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      refundId: { type: 'string' },
      status: { type: 'string' },
    },
    required: ['refundId', 'status'],
  },
};

const billingLookupTool: ToolDefinition = {
  name: 'ext.billing.lookup',
  service: 'external',
  description: 'Look up a billing invoice',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      invoiceId: { type: 'string', minLength: 1 },
    },
    required: ['invoiceId'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      invoiceId: { type: 'string' },
      amount: { type: 'number' },
    },
    required: ['invoiceId', 'amount'],
  },
};

const runtimeCatalog = new Map<string, ToolDefinition>([
  [billingRefundTool.name, billingRefundTool],
  [billingLookupTool.name, billingLookupTool],
]);

describe('0C write classification & unknown outcomes (@wap/executor)', () => {
  it('0C Phân loại write và kết quả chưa rõ', async () => {
    let calls = 0;
    let observedSignalAborted = false;
    let receivedCatalog: ReadonlyMap<string, ToolDefinition> | undefined;

    const boundAdapter = () => ({
      execute: async (_tool: string, _args: unknown, options?: { catalog?: ReadonlyMap<string, ToolDefinition>; signal?: AbortSignal }) => {
        calls++;
        receivedCatalog = options?.catalog;
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              observedSignalAborted = Boolean(options.signal?.aborted);
              reject(options.signal?.reason ?? new Error('Request timed out'));
            },
            { once: true },
          );
        });
      },
    });
    const runner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        refund_step: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
        },
      },
      getBoundAdapter: boundAdapter,
      getAdapter: boundAdapter,
    });

    const steps: PlanStep[] = [
      {
        id: 'refund_step',
        tool: 'ext.billing.refund',
        description: 'Refund invoice',
        args: { invoiceId: 'inv_100', amount: 50 },
        dependsOn: [],
      },
      {
        id: 'notify_step',
        tool: 'slack.send_message',
        description: 'Notify after refund',
        args: { channel: 'C123', text: 'Refund done' },
        dependsOn: ['refund_step'],
      },
    ];

    const controller = new ExecutionController({
      runner: {
        executeStep: (step, outputs, opts) =>
          runner.executeStep(step, outputs, { ...opts, timeoutMs: 25 }),
      },
      steps,
    });

    const plan = await controller.runUntilPause();
    const step = controller.getStepState('refund_step')!;
    const retryAllowed = await controller
      .retryStep('refund_step')
      .then(() => true)
      .catch(() => false);

    expect(observedSignalAborted).toBe(true);
    expect(receivedCatalog?.get('ext.billing.refund')).toEqual(billingRefundTool);
    expect(controller.isStopped()).toBe(false);
    expect([step.status, plan.status, calls]).toEqual(['unknown', 'reconciliation_required', 1]);
    expect(retryAllowed).toBe(false);
    expect(controller.getStepState('notify_step')?.status).toBe('pending');
  });

  it('classifyEffect classifies runtime catalog tools, preserves MySlack guard, and rejects missing policies without regex fallback', () => {
    expect(classifyEffect('ext.billing.refund', runtimeCatalog)).toBe('write');
    expect(classifyEffect('ext.billing.lookup', runtimeCatalog)).toBe('read');
    expect(isWriteTool('ext.billing.refund', runtimeCatalog)).toBe(true);
    expect(isWriteTool('ext.billing.lookup', runtimeCatalog)).toBe(false);

    // MySlack guard preserved regardless of injected catalog
    expect(classifyEffect('myslack.users_info', new Map())).toBe('read');
    expect(classifyEffect('myslack.chat_postMessage', new Map())).toBe('write');
    expect(classifyEffect('myslack.unknown_read', new Map())).toBe('write');

    // Missing policy must fail closed before network — even if the name contains write verbs like "create" or "send"
    for (const unregistered of ['ext.unknown.op', 'ext.billing.create_credit', 'custom.send_invoice']) {
      let caught: any;
      try {
        classifyEffect(unregistered, runtimeCatalog);
      } catch (err) {
        caught = err;
      }
      expect(caught, unregistered).toBeDefined();
      expect(caught.category).toBe('VALIDATION');
      expect(caught.details).toEqual({ requestSent: false });
    }
  });

  it('stops missing-policy tools and invalid resolved args on dynamic tools pre-dispatch with calls === 0', async () => {
    let calls = 0;
    const runner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        bad_refund_amount: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
        },
      },
      getBoundAdapter: () => ({
        execute: async () => {
          calls++;
          return { ok: true };
        },
      }),
    });

    const missingPolicyRes = await runner.executeStep(
      {
        id: 'missing',
        tool: 'ext.unknown.op',
        description: 'Unregistered external tool',
        args: { id: '1' },
        dependsOn: [],
      },
      new Map(),
    );
    expect(missingPolicyRes.status).toBe('failed');
    expect(missingPolicyRes.error?.category).toBe('VALIDATION');
    expect(missingPolicyRes.error?.details).toEqual({ requestSent: false });
    expect(calls).toBe(0);

    // Schema validation runs against injected runtime catalog tool after $ref resolution
    const invalidResolvedArgs = await runner.executeStep(
      {
        id: 'bad_refund_amount',
        tool: 'ext.billing.refund',
        description: 'Invalid amount after ref resolve',
        args: { invoiceId: { $ref: 'prev.output.invoiceId' }, amount: { $ref: 'prev.output.amount' } },
        dependsOn: ['prev'],
      },
      new Map([['prev', { invoiceId: 'inv_1', amount: 0 }]]),
    );
    expect(invalidResolvedArgs.status).toBe('failed');
    expect(invalidResolvedArgs.error?.category).toBe('VALIDATION');
    expect(invalidResolvedArgs.error?.details).toEqual({ requestSent: false });
    expect(calls).toBe(0);
  });

  it('handles explicit caller AbortController.abort(), HTTP 5xx, partialWrite, requestSent=false, and read timeouts', async () => {
    // 1. Explicit caller AbortController.abort() while write is in-flight -> unknown + reconciliation_required
    let inflightCalls = 0;
    const abortCtrl = new AbortController();
    const inflightRunner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        w_abort: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
        },
      },
      getBoundAdapter: () => ({
        execute: async (_tool, _args, opts) => {
          inflightCalls++;
          abortCtrl.abort();
          return new Promise((_resolve, reject) => {
            if (opts?.signal?.aborted) {
              reject(new DOMException('The operation was aborted', 'AbortError'));
              return;
            }
            opts?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
          });
        },
      }),
    });
    const inflightController = new ExecutionController({
      runner: {
        executeStep: (step, outputs, opts) =>
          inflightRunner.executeStep(step, outputs, { ...opts, signal: abortCtrl.signal }),
      },
      steps: [
        {
          id: 'w_abort',
          tool: 'ext.billing.refund',
          description: 'Refund aborted in flight',
          args: { invoiceId: 'inv_1', amount: 10 },
          dependsOn: [],
        },
      ],
    });
    const abortPlan = await inflightController.runUntilPause();
    expect([
      inflightController.getStepState('w_abort')?.status,
      abortPlan.status,
      inflightCalls,
    ]).toEqual(['unknown', 'reconciliation_required', 1]);

    // 2. Pre-aborted caller AbortController BEFORE dispatch -> failed + requestSent: false + calls === 0
    let preAbortCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortRunner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        w_preabort: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
        },
      },
      getBoundAdapter: () => ({
        execute: async () => {
          preAbortCalls++;
          return { refundId: 'r1', status: 'ok' };
        },
      }),
    });
    const preAbortRes = await preAbortRunner.executeStep(
      {
        id: 'w_preabort',
        tool: 'ext.billing.refund',
        description: 'Pre-aborted refund',
        args: { invoiceId: 'inv_1', amount: 10 },
        dependsOn: [],
      },
      new Map(),
      { signal: preAborted.signal },
    );
    expect(preAbortRes.status).toBe('failed');
    expect(preAbortRes.error?.details).toEqual({ requestSent: false });
    expect(preAbortCalls).toBe(0);

    // 3. HTTP 5xx (status and statusCode) on write -> unknown + reconciliation_required
    for (const httpErr of [
      Object.assign(new Error('Bad Gateway'), { status: 502 }),
      Object.assign(new Error('Service Unavailable'), { statusCode: 503 }),
    ]) {
      let errCalls = 0;
      const errRunner = new StepRunner({
        catalog: runtimeCatalog,
        stepPolicies: {
          w_5xx: {
            toolName: 'ext.billing.refund',
            sideEffect: 'write',
            requiresApproval: true,
            pluginId: 'external',
            bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
          },
        },
        getBoundAdapter: () => ({
          execute: async () => {
            errCalls++;
            throw httpErr;
          },
        }),
      });
      const ctrl = new ExecutionController({
        runner: errRunner,
        steps: [
          {
            id: 'w_5xx',
            tool: 'ext.billing.refund',
            description: '5xx refund',
            args: { invoiceId: 'inv_2', amount: 25 },
            dependsOn: [],
          },
        ],
      });
      const planRes = await ctrl.runUntilPause();
      expect([ctrl.getStepState('w_5xx')?.status, planRes.status, errCalls]).toEqual([
        'unknown',
        'reconciliation_required',
        1,
      ]);
      expect(ctrl.getStepState('w_5xx')?.error?.category).toBe('SERVER_ERROR');
    }

    // 4. partialWrite: true -> unknown + reconciliation_required (even if error has other details)
    let partialCalls = 0;
    const partialRunner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        w_partial: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
        },
      },
      getBoundAdapter: () => ({
        execute: async () => {
          partialCalls++;
          throw Object.assign(new Error('Second sub-write aborted'), {
            category: 'VALIDATION',
            details: { partialWrite: true, requestSent: true },
          });
        },
      }),
    });
    const partialCtrl = new ExecutionController({
      runner: partialRunner,
      steps: [
        {
          id: 'w_partial',
          tool: 'ext.billing.refund',
          description: 'Partial write',
          args: { invoiceId: 'inv_3', amount: 30 },
          dependsOn: [],
        },
      ],
    });
    const partialPlan = await partialCtrl.runUntilPause();
    expect([partialCtrl.getStepState('w_partial')?.status, partialPlan.status, partialCalls]).toEqual([
      'unknown',
      'reconciliation_required',
      1,
    ]);

    // 5. details: { requestSent: false } -> failed + partial + retryAllowed === true
    let unsentCalls = 0;
    const unsentRunner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        w_unsent: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
        },
      },
      getBoundAdapter: () => ({
        execute: async () => {
          unsentCalls++;
          if (unsentCalls === 1) {
            throw Object.assign(new Error('DNS failed before TCP connect'), {
              category: 'NETWORK',
              details: { requestSent: false },
            });
          }
          return { refundId: 'ref_ok', status: 'refunded' };
        },
      }),
    });
    const unsentCtrl = new ExecutionController({
      runner: unsentRunner,
      steps: [
        {
          id: 'w_unsent',
          tool: 'ext.billing.refund',
          description: 'Unsent write',
          args: { invoiceId: 'inv_4', amount: 40 },
          dependsOn: [],
        },
      ],
    });
    const unsentPlan = await unsentCtrl.runUntilPause();
    expect([unsentCtrl.getStepState('w_unsent')?.status, unsentPlan.status, unsentCalls]).toEqual([
      'failed',
      'partial',
      1,
    ]);
    const retryAfterUnsent = await unsentCtrl.retryStep('w_unsent');
    expect(retryAfterUnsent.status).toBe('completed');
    expect(unsentCalls).toBe(2);

    // 6. Read tools (ext.billing.lookup + trello.search_boards) on real AbortSignal.timeout & 5xx -> failed + partial + retryAllowed === true
    let readCalls = 0;
    const readRunner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        r_ext: {
          toolName: 'ext.billing.lookup',
          sideEffect: 'read',
          requiresApproval: false,
          pluginId: 'external',
          bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
        },
      },
      getBoundAdapter: () => ({
        execute: async (_tool, _args, opts) => {
          readCalls++;
          if (readCalls === 1) {
            return new Promise((_resolve, reject) => {
              opts?.signal?.addEventListener('abort', () => reject(new Error('Timeout')), { once: true });
            });
          }
          if (readCalls === 2) {
            throw Object.assign(new Error('Upstream 503'), { status: 503 });
          }
          return { invoiceId: 'inv_5', amount: 55 };
        },
      }),
    });
    const readCtrl = new ExecutionController({
      runner: {
        executeStep: (step, outputs, opts) =>
          readRunner.executeStep(step, outputs, { ...opts, timeoutMs: 20 }),
      },
      steps: [
        {
          id: 'r_ext',
          tool: 'ext.billing.lookup',
          description: 'Read invoice',
          args: { invoiceId: 'inv_5' },
          dependsOn: [],
        },
      ],
    });
    const r1 = await readCtrl.runUntilPause();
    expect([readCtrl.getStepState('r_ext')?.status, r1.status]).toEqual(['failed', 'partial']);
    const r2 = await readCtrl.retryStep('r_ext');
    expect([readCtrl.getStepState('r_ext')?.status, r2.status]).toEqual(['failed', 'partial']);
    const r3 = await readCtrl.retryStep('r_ext');
    expect(r3.status).toBe('completed');
    expect(readCalls).toBe(3);
  });

  it('preserves MySlack read/write classification and does not replay succeeded steps when skipping unknown', async () => {
    const executedTools: string[] = [];
    const runner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        s1: {
          toolName: 'ext.billing.lookup',
          sideEffect: 'read',
          requiresApproval: false,
          pluginId: 'external',
          bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
        },
      },
      slackWrite: async (_step, signal) => {
        executedTools.push('myslack.chat_postMessage');
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        throw Object.assign(new Error('SLACK_WRITE_UNKNOWN'), {
          category: 'UNKNOWN',
          details: { requestSent: true },
        });
      },
      getBoundAdapter: () => ({
        execute: async (tool) => {
          executedTools.push(tool);
          if (tool === 'ext.billing.lookup') return { invoiceId: 'inv_9', amount: 99 };
          return { ok: true };
        },
      }),
      getAdapter: () => ({
        execute: async (tool) => {
          executedTools.push(tool);
          return { ok: true };
        },
      }),
    });

    // Unrecognized myslack.* fails closed pre-dispatch
    const badSlack = await runner.executeStep(
      {
        id: 'bad_slack',
        tool: 'myslack.unknown_read',
        description: 'Unknown slack method',
        args: { channel: 'C1' },
        dependsOn: [],
      },
      new Map(),
    );
    expect(badSlack.status).toBe('failed');
    expect(badSlack.error?.details).toEqual({ requestSent: false });
    expect(executedTools).toEqual([]);

    const steps: PlanStep[] = [
      {
        id: 's1',
        tool: 'ext.billing.lookup',
        description: 'Lookup invoice',
        args: { invoiceId: 'inv_9' },
        dependsOn: [],
      },
      {
        id: 's2',
        tool: 'myslack.chat_postMessage',
        description: 'Post Slack message',
        args: { channel: 'C_ONE', text: 'Refunding invoice' },
        dependsOn: ['s1'],
      },
      {
        id: 's3',
        tool: 'trello.create_card',
        description: 'Follow-up card',
        args: { listId: 'list_1', title: 'Audit refund' },
        dependsOn: ['s1', 's2'],
      },
    ];

    const ctrl = new ExecutionController({
      runner: {
        executeStep: (step, outputs, opts) =>
          runner.executeStep(step, outputs, { ...opts, timeoutMs: 25 }),
      },
      steps,
    });

    const paused = await ctrl.runUntilPause();
    expect(paused).toMatchObject({ status: 'reconciliation_required', pausedAtStepId: 's2' });
    expect(executedTools).toEqual(['ext.billing.lookup', 'myslack.chat_postMessage']);

    const finished = await ctrl.skipStepAndContinue('s2');
    expect(finished.status).toBe('completed');
    expect(executedTools).toEqual([
      'ext.billing.lookup',
      'myslack.chat_postMessage',
      'trello.create_card',
    ]);
    expect(ctrl.getStepState('s1')?.status).toBe('succeeded');
    expect(ctrl.getStepState('s2')?.status).toBe('skipped');
    expect(ctrl.getStepState('s3')?.status).toBe('succeeded');
  });

  it('P1-01 defense-in-depth: marks dispatched write with streamCancelled/redirectBlocked/RESPONSE_TOO_LARGE as unknown while keeping plain HTTP 400 VALIDATION failed', async () => {
    for (const ambiguousErr of [
      Object.assign(new Error('Response too large'), {
        category: 'VALIDATION',
        code: 'RESPONSE_TOO_LARGE',
        details: { code: 'RESPONSE_TOO_LARGE', requestSent: true, streamCancelled: true },
      }),
      Object.assign(new Error('Redirect blocked after POST'), {
        category: 'VALIDATION',
        code: 'EGRESS_BLOCKED',
        details: { code: 'EGRESS_BLOCKED', requestSent: true, redirectBlocked: true },
      }),
    ]) {
      let calls = 0;
      const runner = new StepRunner({
        catalog: runtimeCatalog,
        stepPolicies: {
          w_ambiguous: {
            toolName: 'ext.billing.refund',
            sideEffect: 'write',
            requiresApproval: true,
            pluginId: 'external',
            bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
          },
        },
        getBoundAdapter: () => ({
          execute: async () => {
            calls++;
            throw ambiguousErr;
          },
        }),
      });
      const ctrl = new ExecutionController({
        runner,
        steps: [
          {
            id: 'w_ambiguous',
            tool: 'ext.billing.refund',
            description: 'Ambiguous write response',
            args: { invoiceId: 'inv_10', amount: 15 },
            dependsOn: [],
          },
        ],
      });
      const summary = await ctrl.runUntilPause();
      expect([ctrl.getStepState('w_ambiguous')?.status, summary.status, calls]).toEqual([
        'unknown',
        'reconciliation_required',
        1,
      ]);
      expect(ctrl.getStepState('w_ambiguous')?.error?.category).toBe('UNKNOWN');
      await expect(ctrl.retryStep('w_ambiguous')).rejects.toThrow(/outcome is known/i);
    }

    // Contrast: explicit HTTP 400 VALIDATION rejection (no streamCancelled/redirectBlocked) remains 'failed' & retryable
    let badReqCalls = 0;
    const badReqRunner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        w_400: {
          toolName: 'ext.billing.refund',
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
        },
      },
      getBoundAdapter: () => ({
        execute: async () => {
          badReqCalls++;
          if (badReqCalls === 1) {
            throw Object.assign(new Error('HTTP 400 invalid invoice'), {
              category: 'VALIDATION',
              statusCode: 400,
              details: { requestSent: true },
            });
          }
          return { refundId: 'ref_ok', status: 'refunded' };
        },
      }),
    });
    const badReqCtrl = new ExecutionController({
      runner: badReqRunner,
      steps: [
        {
          id: 'w_400',
          tool: 'ext.billing.refund',
          description: 'Rejected write',
          args: { invoiceId: 'inv_11', amount: 15 },
          dependsOn: [],
        },
      ],
    });
    const r1 = await badReqCtrl.runUntilPause();
    expect([badReqCtrl.getStepState('w_400')?.status, r1.status, badReqCalls]).toEqual([
      'failed',
      'partial',
      1,
    ]);
    const r2 = await badReqCtrl.retryStep('w_400');
    expect(r2.status).toBe('completed');
    expect(badReqCalls).toBe(2);
  });
});
