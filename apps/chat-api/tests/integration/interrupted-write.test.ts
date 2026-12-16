import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AdapterExecutor, PlanResponse, PlanStep, ToolDefinition } from '@wap/tool-schemas';
import { MYJIRA_TOOLS } from '@wap/tool-schemas';
import { StepRunner } from '@wap/executor';
import {
  createIsolatedTestSchema,
  createSyntheticUser,
  type IsolatedTestContext,
} from '../helpers/jira-test-db.js';
import { ConversationRepo } from '../../src/db/repositories/conversation-repo.js';
import { PlanRepo } from '../../src/db/repositories/plan-repo.js';
import { StepRepo } from '../../src/db/repositories/step-repo.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { reconcileInterruptedExecutions } from '../../src/services/startup-reconciliation.js';
import { AdapterFactory } from '../../src/services/adapter-factory.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import { bindPlanToRuntime } from '../../src/services/plugins/plan-binding.js';

const refundTool: ToolDefinition = {
  name: 'ext.billing.refund',
  service: 'external',
  description: 'Issue refund (deliberately avoids write verbs in name)',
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

const nativeRefundTool: ToolDefinition = {
  ...refundTool,
  name: 'billing.refund',
  service: 'billing',
};

const runtimeCatalog = new Map<string, ToolDefinition>([
  [refundTool.name, refundTool],
  [nativeRefundTool.name, nativeRefundTool],
]);
const EXT_BILLING_KEY = 'ext:11111111-1111-4111-8111-111111111111';
const NATIVE_BILLING_KEY = 'native:billing';

function createBillingPluginRegistry(
  executeFn?: AdapterExecutor['execute'],
): PluginRegistry {
  const registry = new PluginRegistry();
  registry.register({
    id: 'external',
    kind: 'external',
    displayName: 'External Billing',
    description: 'External billing test plugin',
    ui: { category: 'external', iconKey: 'external', connectMode: 'external_connector' },
    resolveRuntime: async () => ({
      pluginId: 'external',
      tools: [refundTool],
      bindings: {
        [EXT_BILLING_KEY]: {
          pluginId: 'external',
          bindingKey: EXT_BILLING_KEY,
          connectorId: '11111111-1111-4111-8111-111111111111',
          credentialId: 'cred-billing-1',
          identityVersion: 1,
          endpointOrigin: 'https://billing.example.test',
          authConfigHash: 'a'.repeat(64),
          scopeHash: 'b'.repeat(64),
        },
      },
      toolBindings: {
        'ext.billing.refund': EXT_BILLING_KEY,
      },
      approvedDefinitionHashes: {
        'ext.billing.refund': 'c'.repeat(64),
      },
      createAdapter: async () => ({
        execute: executeFn ?? (async () => ({ ok: true })),
      }),
    }),
  });
  return registry;
}

function createNativeBillingPluginRegistry(
  executeFn?: AdapterExecutor['execute'],
): PluginRegistry {
  const registry = new PluginRegistry();
  registry.register({
    id: 'billing',
    kind: 'native',
    displayName: 'Native Billing',
    description: 'Native billing test plugin',
    ui: { category: 'native', iconKey: 'billing', connectMode: 'oauth' },
    resolveRuntime: async () => ({
      pluginId: 'billing',
      tools: [nativeRefundTool],
      bindings: {
        [NATIVE_BILLING_KEY]: {
          pluginId: 'billing',
          bindingKey: NATIVE_BILLING_KEY,
          credentialId: 'cred-native-billing-1',
          identityVersion: 1,
        },
      },
      toolBindings: {
        'billing.refund': NATIVE_BILLING_KEY,
      },
      createAdapter: async () => ({
        execute: executeFn ?? (async () => ({ ok: true })),
      }),
    }),
  });
  return registry;
}

describe('0C interrupted write durability on real PostgreSQL', () => {
  let ctx: IsolatedTestContext;
  let pool: pg.Pool;
  let convRepo: ConversationRepo;
  let planRepo: PlanRepo;
  let stepRepo: StepRepo;
  let userId: string;

  beforeAll(async () => {
    ctx = await createIsolatedTestSchema({ maxConnections: 8 });
    await ctx.runAllMigrations();
    pool = ctx.pool;
    convRepo = new ConversationRepo(pool);
    planRepo = new PlanRepo(pool);
    stepRepo = new StepRepo(pool);
    userId = await createSyntheticUser(pool, 'Interrupted Write User', 'int_write');
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  async function seedPendingPlan(steps: PlanStep[], registry?: PluginRegistry) {
    const conv = await convRepo.createConversation(userId);
    let planJson: PlanResponse = {
      kind: 'plan',
      thinking: 'Execute billing refund workflow',
      summary: 'Process refund and notify channel',
      warnings: [],
      steps,
    };
    if (registry) {
      const runtime = await registry.resolve({
        userId,
        workspaceMode: 'legacy',
        phase: 'planning',
      });
      planJson = bindPlanToRuntime(planJson, runtime);
    }
    const planText = JSON.stringify(planJson);
    const planHash = createHash('sha256').update(planText).digest('hex');
    const plan = await planRepo.createPlan({
      convId: conv.id,
      planJson,
      planText,
      planHash,
      expiresAt: new Date(Date.now() + 120_000),
    });
    return { conv, plan };
  }

  it('0C Phân loại write và kết quả chưa rõ', async () => {
    const steps: PlanStep[] = [
      {
        id: 'step_lookup',
        tool: 'trello.search_boards',
        description: 'Read boards first',
        args: { query: 'billing' },
        dependsOn: [],
      },
      {
        id: 'step_refund',
        tool: 'ext.billing.refund',
        description: 'Refund customer billing',
        args: { invoiceId: { $ref: 'step_lookup.output.0.id' }, amount: 120 },
        dependsOn: ['step_lookup'],
      },
      {
        id: 'step_notify',
        tool: 'slack.send_message',
        description: 'Notify team',
        args: { channel: 'C123', text: 'Refund processed' },
        dependsOn: ['step_refund'],
      },
    ];

    const dispatched: string[] = [];
    let refundCalls = 0;
    let wrapperForwardedCatalog: ReadonlyMap<string, ToolDefinition> | undefined;
    const pluginRegistry1 = createBillingPluginRegistry(async (tool, _args, opts) => {
      dispatched.push(tool);
      refundCalls++;
      wrapperForwardedCatalog = opts?.catalog;
      throw Object.assign(new Error('Upstream HTTP 500'), { status: 500 });
    });
    const { plan } = await seedPendingPlan(steps, pluginRegistry1);

    const service1 = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      pool,
      toolCatalog: runtimeCatalog,
      pluginRegistry: pluginRegistry1,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => ({
          execute: async (tool: string) => {
            dispatched.push(tool);
            if (tool === 'trello.search_boards') {
              return [{ id: 'inv_42', name: 'Billing' }];
            }
            return { ts: '1.1', channel: 'C123' };
          },
        }),
      },
    });

    const approved = await service1.approveAndStart(plan.id, userId, { planHash: plan.plan_hash });
    expect(approved.success).toBe(true);

    await vi.waitFor(async () => {
      const row = await planRepo.getPlan(plan.id);
      expect(row?.status).toBe('reconciliation_required');
    }, { timeout: 5000 });

    const rowsBeforeRestart = await stepRepo.listSteps(plan.id);
    const step = rowsBeforeRestart.find((r) => r.step_id === 'step_refund')!;
    const planRowBeforeRestart = (await planRepo.getPlan(plan.id))!;

    const retryAllowedBeforeRestart = await service1
      .retryStep(plan.id, 'step_refund', userId)
      .then(() => true)
      .catch(() => false);

    expect([step.status, planRowBeforeRestart.status, refundCalls]).toEqual([
      'unknown',
      'reconciliation_required',
      1,
    ]);
    expect(retryAllowedBeforeRestart).toBe(false);
    expect(wrapperForwardedCatalog?.get('ext.billing.refund')).toEqual(refundTool);
    expect(dispatched).toEqual(['trello.search_boards', 'ext.billing.refund']);

    // Simulate server restart: run startup reconciliation (twice for idempotency) and boot fresh ExecutionService
    await reconcileInterruptedExecutions(pool);
    await reconcileInterruptedExecutions(pool);

    const rowsAfterRestart = await stepRepo.listSteps(plan.id);
    expect(Object.fromEntries(rowsAfterRestart.map((r) => [r.step_id, r.status]))).toEqual({
      step_lookup: 'succeeded',
      step_refund: 'unknown',
      step_notify: 'pending',
    });
    expect((await planRepo.getPlan(plan.id))?.status).toBe('reconciliation_required');

    const pluginRegistry2 = createBillingPluginRegistry(async (tool) => {
      dispatched.push(`after:${tool}`);
      return { ok: true };
    });
    const service2 = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      pool,
      toolCatalog: runtimeCatalog,
      pluginRegistry: pluginRegistry2,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => ({
          execute: async (tool: string) => {
            dispatched.push(`after:${tool}`);
            return { ts: '2.2', channel: 'C123' };
          },
        }),
      },
    });

    const snapshot = await service2.getLatestExecutionSnapshot(plan.conv_id, userId);
    expect(snapshot.execution).toEqual({ status: 'reconciliation_required', pausedStepId: 'step_refund' });
    // P1-01: ext.* unknown steps enforce stop-only recovery across retry/skip/continue
    expect(snapshot.recoveryActions).toEqual(['stop']);

    // Retry, Skip, and Continue must all remain blocked after restart with zero extra dispatches
    await expect(service2.retryStep(plan.id, 'step_refund', userId)).rejects.toMatchObject({ status: 409 });
    await expect(service2.skipStep(plan.id, 'step_refund', userId)).rejects.toMatchObject({ status: 409 });
    await expect(service2.continueExecution(plan.id, userId)).rejects.toMatchObject({ status: 409 });
    expect(dispatched).toEqual(['trello.search_boards', 'ext.billing.refund']);

    const stopped = await service2.stop(plan.id, userId);
    expect(stopped).toEqual({ status: 'stopped' });
    expect(Object.fromEntries((await stepRepo.listSteps(plan.id)).map((r) => [r.step_id, r.status]))).toEqual({
      step_lookup: 'succeeded',
      step_refund: 'unknown',
      step_notify: 'pending',
    });
  });

  it('0C Phân loại write và cho phép skip phục hồi với tool nội bộ (non-ext.*) theo metadata', async () => {
    const steps: PlanStep[] = [
      {
        id: 'step_lookup',
        tool: 'trello.search_boards',
        description: 'Read boards first',
        args: { query: 'billing' },
        dependsOn: [],
      },
      {
        id: 'step_refund',
        tool: 'billing.refund',
        description: 'Refund customer billing (non-external)',
        args: { invoiceId: { $ref: 'step_lookup.output.0.id' }, amount: 120 },
        dependsOn: ['step_lookup'],
      },
      {
        id: 'step_notify',
        tool: 'slack.send_message',
        description: 'Notify team',
        args: { channel: 'C123', text: 'Refund processed' },
        dependsOn: ['step_refund'],
      },
    ];

    const dispatched: string[] = [];
    let wrapperForwardedCatalog: ReadonlyMap<string, ToolDefinition> | undefined;
    const pluginRegistry1 = createNativeBillingPluginRegistry(async (tool, _args, opts) => {
      dispatched.push(tool);
      wrapperForwardedCatalog = opts?.catalog;
      throw Object.assign(new Error('Upstream HTTP 500'), { status: 500 });
    });
    const { plan } = await seedPendingPlan(steps, pluginRegistry1);

    const service1 = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      pool,
      toolCatalog: runtimeCatalog,
      pluginRegistry: pluginRegistry1,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => ({
          execute: async (tool: string) => {
            dispatched.push(tool);
            if (tool === 'trello.search_boards') {
              return [{ id: 'inv_42', name: 'Billing' }];
            }
            return { ts: '1.1', channel: 'C123' };
          },
        }),
      },
    });

    const approved = await service1.approveAndStart(plan.id, userId, { planHash: plan.plan_hash });
    expect(approved.success).toBe(true);
    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(plan.id))?.status).toBe('reconciliation_required');
    }, { timeout: 5000 });
    expect(wrapperForwardedCatalog?.get('billing.refund')).toEqual(nativeRefundTool);

    await reconcileInterruptedExecutions(pool);
    const pluginRegistry2 = createNativeBillingPluginRegistry(async (tool) => {
      dispatched.push(`after:${tool}`);
      return { ok: true };
    });
    const service2 = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      pool,
      toolCatalog: runtimeCatalog,
      pluginRegistry: pluginRegistry2,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => ({
          execute: async (tool: string) => {
            dispatched.push(`after:${tool}`);
            return { ts: '2.2', channel: 'C123' };
          },
        }),
      },
    });

    const snapshot = await service2.getLatestExecutionSnapshot(plan.conv_id, userId);
    expect(snapshot.execution).toEqual({ status: 'reconciliation_required', pausedStepId: 'step_refund' });
    expect(snapshot.recoveryActions).toEqual(['skip', 'stop']);

    await expect(service2.retryStep(plan.id, 'step_refund', userId)).rejects.toMatchObject({ status: 409 });
    await expect(service2.continueExecution(plan.id, userId)).rejects.toMatchObject({ status: 409 });
    expect(dispatched).toEqual(['trello.search_boards', 'billing.refund']);

    // Skip proceeds ONLY to step_notify without replaying succeeded step_lookup
    const skipped = await service2.skipStep(plan.id, 'step_refund', userId);
    expect(skipped.status).toBe('completed');
    expect(dispatched).toEqual([
      'trello.search_boards',
      'billing.refund',
      'after:slack.send_message',
    ]);
    expect(Object.fromEntries((await stepRepo.listSteps(plan.id)).map((r) => [r.step_id, r.status]))).toEqual({
      step_lookup: 'succeeded',
      step_refund: 'skipped',
      step_notify: 'succeeded',
    });
  });

  it('reconciles a mid-write running step on restart, preserves succeeded outputs, and stops cleanly in one click', async () => {
    const steps: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'trello.search_boards',
        description: 'Read boards',
        args: { query: 'ops' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'ext.billing.refund',
        description: 'Interrupted refund',
        args: { invoiceId: 'inv_99', amount: 75 },
        dependsOn: ['step_1'],
      },
      {
        id: 'step_3',
        tool: 'slack.send_message',
        description: 'Pending message',
        args: { channel: 'C999', text: 'Done' },
        dependsOn: ['step_2'],
      },
    ];
    const registry = createBillingPluginRegistry();
    const { plan } = await seedPendingPlan(steps, registry);
    expect(await planRepo.approvePlan(plan.id, plan.plan_hash, userId)).toBe(true);
    await planRepo.updatePlanStatus(plan.id, 'executing');

    const r1 = await stepRepo.createStep({
      planId: plan.id,
      stepId: 'step_1',
      tool: 'trello.search_boards',
      argsJson: steps[0]!.args,
      requestedBy: userId,
    });
    await stepRepo.updateStepStatus(r1.id, 'succeeded', [{ id: 'b1', name: 'Ops' }]);
    const r2 = await stepRepo.createStep({
      planId: plan.id,
      stepId: 'step_2',
      tool: 'ext.billing.refund',
      argsJson: steps[1]!.args,
      requestedBy: userId,
    });
    await stepRepo.updateStepStatus(r2.id, 'running');
    await stepRepo.createStep({
      planId: plan.id,
      stepId: 'step_3',
      tool: 'slack.send_message',
      argsJson: steps[2]!.args,
      requestedBy: userId,
    });

    await reconcileInterruptedExecutions(pool);

    expect((await planRepo.getPlan(plan.id))?.status).toBe('reconciliation_required');
    const reconciledSteps = await stepRepo.listSteps(plan.id);
    expect(Object.fromEntries(reconciledSteps.map((r) => [r.step_id, r.status]))).toEqual({
      step_1: 'succeeded',
      step_2: 'unknown',
      step_3: 'pending',
    });
    expect(reconciledSteps.find((r) => r.step_id === 'step_1')!.output_json).toEqual([{ id: 'b1', name: 'Ops' }]);

    const calls: string[] = [];
    const recoveredService = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      pool,
      toolCatalog: runtimeCatalog,
      pluginRegistry: registry,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => ({
          execute: async (tool: string) => {
            calls.push(tool);
            return {};
          },
        }),
      },
    });

    await expect(recoveredService.retryStep(plan.id, 'step_2', userId)).rejects.toMatchObject({ status: 409 });
    await expect(recoveredService.continueExecution(plan.id, userId)).rejects.toMatchObject({ status: 409 });

    // Single-click stop() closes the idle reconciliation_required plan cleanly while preserving unknown row
    const stopped = await recoveredService.stop(plan.id, userId);
    expect(stopped).toEqual({ status: 'stopped' });
    expect((await planRepo.getPlan(plan.id))?.status).toBe('stopped');
    expect((await stepRepo.listSteps(plan.id)).find((r) => r.step_id === 'step_2')?.status).toBe('unknown');
    expect(calls).toEqual([]);
  });

  it('single-click stop() stops an idle reconciliation_required plan and aborts in-flight writes safely via AbortSignal', async () => {
    // 1. Idle reconciliation_required after HTTP 503 -> single-click stop() -> stopped, step remains unknown
    const idleRegistry = createBillingPluginRegistry(async () => {
      throw Object.assign(new Error('503'), { status: 503 });
    });
    const { plan: idlePlan } = await seedPendingPlan([
      {
        id: 'w1',
        tool: 'ext.billing.refund',
        description: 'Refund fails with 503',
        args: { invoiceId: 'inv_idle', amount: 15 },
        dependsOn: [],
      },
    ], idleRegistry);
    const idleService = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      pool,
      toolCatalog: runtimeCatalog,
      pluginRegistry: idleRegistry,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => ({
          execute: async () => {
            throw Object.assign(new Error('503'), { status: 503 });
          },
        }),
      },
    });
    await idleService.approveAndStart(idlePlan.id, userId, { planHash: idlePlan.plan_hash });
    await vi.waitFor(async () => {
      expect(idleService.getExecutionStatus(idlePlan.id)?.status).toBe('reconciliation_required');
      expect((await planRepo.getPlan(idlePlan.id))?.status).toBe('reconciliation_required');
    });

    const oneClickStop = await idleService.stop(idlePlan.id, userId);
    expect(oneClickStop).toEqual({ status: 'stopped' });
    expect((await planRepo.getPlan(idlePlan.id))?.status).toBe('stopped');
    expect((await stepRepo.listSteps(idlePlan.id))[0]?.status).toBe('unknown');

    // 2. In-flight abort via stop() -> reconciliation_required first, then single-click stop() -> stopped
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const inflightRegistry = createBillingPluginRegistry(async (_tool, _args, opts) => {
      entered();
      await new Promise<void>((resolve) =>
        opts?.signal?.addEventListener('abort', () => resolve(), { once: true }),
      );
      throw new Error('aborted during in-flight write');
    });
    const { plan: inflightPlan } = await seedPendingPlan([
      {
        id: 'w_flight',
        tool: 'ext.billing.refund',
        description: 'Refund aborted mid-flight',
        args: { invoiceId: 'inv_flight', amount: 20 },
        dependsOn: [],
      },
    ], inflightRegistry);
    const inflightService = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      pool,
      toolCatalog: runtimeCatalog,
      pluginRegistry: inflightRegistry,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => ({
          execute: async () => ({}),
        }),
      },
    });
    await inflightService.approveAndStart(inflightPlan.id, userId, { planHash: inflightPlan.plan_hash });
    await started;
    const stopInflight = await inflightService.stop(inflightPlan.id, userId);
    expect(stopInflight).toMatchObject({ status: 'reconciliation_required', pausedStepId: 'w_flight' });
    expect((await planRepo.getPlan(inflightPlan.id))?.status).toBe('reconciliation_required');
    expect((await stepRepo.listSteps(inflightPlan.id))[0]?.status).toBe('unknown');

    // Second click on idle reconciliation_required stops it cleanly
    const stopIdle = await inflightService.stop(inflightPlan.id, userId);
    expect(stopIdle).toEqual({ status: 'stopped' });
    expect((await planRepo.getPlan(inflightPlan.id))?.status).toBe('stopped');
    expect((await stepRepo.listSteps(inflightPlan.id))[0]?.status).toBe('unknown');
  });

  it('rejects missing-policy external tool pre-dispatch in ExecutionService with zero adapter calls and uses metadata timeout in AdapterFactory', async () => {
    const { plan: missingExtPlan } = await seedPendingPlan([
      {
        id: 'missing_ext',
        tool: 'ext.unknown.op',
        description: 'Missing policy external tool',
        args: { anything: true },
        dependsOn: [],
      },
    ]);
    const { plan } = await seedPendingPlan([
      {
        id: 'missing_custom',
        tool: 'custom.unknown_op',
        description: 'Missing policy tool',
        args: { anything: true },
        dependsOn: [],
      },
    ]);
    let adapterCalls = 0;
    const service = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      pool,
      toolCatalog: runtimeCatalog,
      pluginRegistry: createBillingPluginRegistry(),
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => ({
          execute: async () => {
            adapterCalls++;
            return {};
          },
        }),
      },
    });

    const extApproveRes = await service.approveAndStart(missingExtPlan.id, userId, {
      planHash: missingExtPlan.plan_hash,
    });
    expect(extApproveRes).toMatchObject({ success: false, status: 409 });
    expect(adapterCalls).toBe(0);

    await service.approveAndStart(plan.id, userId);
    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(plan.id))?.status).toBe('partial');
    });
    expect(adapterCalls).toBe(0);
    const stepRows = await stepRepo.listSteps(plan.id);
    expect(stepRows[0]?.status).toBe('failed');
    expect(stepRows[0]?.error_json).toMatchObject({
      category: 'VALIDATION',
      details: { requestSent: false },
    });

    // Verify AdapterFactory uses metadata classification for MyJira timeouts (30s write vs 15s read)
    const observedTimeouts: Array<{ tool: string; isWrite: boolean; timeoutMs?: number }> = [];
    const factory = new AdapterFactory({
      credentialRepo: {
        getPersonalCredentials: async () => null,
        getCredentials: async () => null,
      } as any,
      encryptionKey: '0'.repeat(64),
      jiraWorkspaceRepo: {
        getCapabilities: async () => ({
          workspaceId: 'ws-1',
          sites: [{ siteId: 'site-1', cloudId: randomUUID(), name: 'Site', url: 'https://jira.example.test', projects: [{ id: '1', key: 'ATI' }] }],
        }),
      },
      jiraDispatchGuard: {
        leaseManager: {} as any,
        executeGuardedDispatch: async (_scope: any, opts: any) => {
          observedTimeouts.push({ tool: opts.tool, isWrite: opts.isWrite, timeoutMs: opts.timeoutMs });
          return { ok: true };
        },
      } as any,
    });
    const myjira = await factory.getAdapterForService('myjira', {
      userId,
      workspaceId: 'ws-1',
      workspaceMode: 'organization',
      phase: 'planning',
    });
    await myjira.execute('myjira.create_issue', { siteId: 'site-1', projectKey: 'ATI', summary: 'S', description: 'D' });
    await myjira.execute('myjira.search_issues', { siteId: 'site-1', projectKey: 'ATI', query: 'q' });

    // Exercise StepRunner -> AdapterFactory callOpts.catalog forwarding end-to-end
    const searchAsWriteCatalog = new Map<string, ToolDefinition>([
      [
        'myjira.search_issues',
        { ...MYJIRA_TOOLS.find((t) => t.name === 'myjira.search_issues')!, sideEffect: 'write' },
      ],
    ]);
    const stepRunnerThroughFactory = new StepRunner({
      catalog: searchAsWriteCatalog,
      getAdapter: async (serviceName) =>
        factory.getAdapterForService(serviceName, {
          userId,
          workspaceId: 'ws-1',
          workspaceMode: 'organization',
          phase: 'planning',
        }),
    });
    const resFromForwardedCatalog = await stepRunnerThroughFactory.executeStep(
      {
        id: 'jira_search_override',
        tool: 'myjira.search_issues',
        description: 'Search overridden via StepRunner catalog',
        args: { siteId: 'site-1', projectKey: 'ATI', query: 'q' },
        dependsOn: [],
      },
      new Map(),
    );
    expect(resFromForwardedCatalog.status).toBe('success');
    expect(observedTimeouts).toEqual([
      { tool: 'myjira.create_issue', isWrite: true, timeoutMs: 30000 },
      { tool: 'myjira.search_issues', isWrite: false, timeoutMs: 15000 },
      { tool: 'myjira.search_issues', isWrite: true, timeoutMs: 30000 },
    ]);
  });
});
