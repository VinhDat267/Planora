import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import type {
  GenericConnectionBinding,
  PlanResponse,
  PlanStep,
  ServicePlugin,
  ToolDefinition,
} from '@wap/tool-schemas';
import {
  createIsolatedTestSchema,
  createSyntheticUser,
  type IsolatedTestContext,
} from '../helpers/jira-test-db.js';
import { ConversationRepo } from '../../src/db/repositories/conversation-repo.js';
import { PlanRepo } from '../../src/db/repositories/plan-repo.js';
import { StepRepo } from '../../src/db/repositories/step-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { ChatService } from '../../src/services/chat-service.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { reconcileInterruptedExecutions } from '../../src/services/startup-reconciliation.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import { bindPlanToRuntime } from '../../src/services/plugins/plan-binding.js';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const KEY_A = `ext:${UUID_A}`;
const KEY_B = `ext:${UUID_B}`;

const crmSearchTool: ToolDefinition = {
  name: 'ext.crm.search',
  service: 'external',
  description: 'Search customer invoice in CRM',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: { customerId: { type: 'string', minLength: 1 } },
    required: ['customerId'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: { invoiceId: { type: 'string' } },
    required: ['invoiceId'],
  },
};

const billingRefundTool: ToolDefinition = {
  name: 'ext.billing.refund',
  service: 'external',
  description: 'Issue refund (deliberately avoids write verbs)',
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
    properties: { refundId: { type: 'string' } },
    required: ['refundId'],
  },
};

interface ConnectorState {
  crmEnabled: boolean;
  crmSlug: string;
  crmOwnerKey: string;
  billingEnabled: boolean;
  billingSideEffect: 'read' | 'write';
  billingIdentityVersion: number;
  billingCredentialId: string;
  billingDefHash: string;
  billingEndpointOrigin: string;
  onExecute: (bindingKey: string, tool: string, args: any, signal?: AbortSignal) => Promise<any>;
}

function makeRegistry(state: ConnectorState): PluginRegistry {
  const registry = new PluginRegistry();
  const plugin: ServicePlugin = {
    id: 'external',
    kind: 'external',
    displayName: 'External Connectors',
    description: 'External connectors',
    ui: { category: 'external', iconKey: 'external', connectMode: 'external_connector' },
    resolveRuntime: async () => {
      const tools: ToolDefinition[] = [];
      const bindings: Record<string, GenericConnectionBinding> = {};
      const toolBindings: Record<string, string> = {};
      const approvedDefinitionHashes: Record<string, string> = {};

      if (state.crmEnabled) {
        const crmToolName = `ext.${state.crmSlug}.search`;
        tools.push({ ...crmSearchTool, name: crmToolName });
        bindings[KEY_A] = {
          pluginId: 'external',
          bindingKey: KEY_A,
          connectorId: UUID_A,
          credentialId: 'cred-crm-1',
          identityVersion: 1,
          endpointOrigin: 'https://crm.example.test',
          authConfigHash: 'a'.repeat(64),
          scopeHash: 'b'.repeat(64),
        };
        toolBindings[crmToolName] = state.crmOwnerKey;
        approvedDefinitionHashes[crmToolName] = 'c'.repeat(64);
      }

      if (state.billingEnabled) {
        tools.push({ ...billingRefundTool, sideEffect: state.billingSideEffect });
        bindings[KEY_B] = {
          pluginId: 'external',
          bindingKey: KEY_B,
          connectorId: UUID_B,
          credentialId: state.billingCredentialId,
          identityVersion: state.billingIdentityVersion,
          endpointOrigin: state.billingEndpointOrigin,
          authConfigHash: 'd'.repeat(64),
          scopeHash: 'e'.repeat(64),
        };
        toolBindings['ext.billing.refund'] = KEY_B;
        approvedDefinitionHashes['ext.billing.refund'] = state.billingDefHash;
      }

      if (tools.length === 0) return null;

      return {
        pluginId: 'external',
        tools,
        bindings,
        toolBindings,
        approvedDefinitionHashes,
        createAdapter: async (bindingKey) => ({
          execute: async (tool, args, opts) => state.onExecute(bindingKey, tool, args, opts?.signal),
        }),
      };
    },
  };
  registry.register(plugin);
  return registry;
}

describe('Task 1C integration: per-step binding, revalidation & recovery on real PostgreSQL 16', () => {
  let ctx: IsolatedTestContext;
  let pool: pg.Pool;
  let convRepo: ConversationRepo;
  let planRepo: PlanRepo;
  let stepRepo: StepRepo;
  let workspaceRepo: WorkspaceRepo;
  let ownerId: string;
  let workspaceId: string;

  beforeAll(async () => {
    ctx = await createIsolatedTestSchema({ maxConnections: 8 });
    await ctx.runAllMigrations();
    pool = ctx.pool;
    convRepo = new ConversationRepo(pool);
    planRepo = new PlanRepo(pool);
    stepRepo = new StepRepo(pool);
    workspaceRepo = new WorkspaceRepo(pool);
    ownerId = await createSyntheticUser(pool, 'Plugin Owner', 'plugin_1c');
    const ws = await workspaceRepo.create(ownerId, 'Plugin Org');
    workspaceId = ws.id;
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  function defaultState(
    onExecute: ConnectorState['onExecute'] = async (bindingKey, tool) =>
      tool === 'ext.crm.search'
        ? { invoiceId: 'inv_500', source: bindingKey }
        : { refundId: 'ref_500', source: bindingKey },
  ): ConnectorState {
    return {
      crmEnabled: true,
      crmSlug: 'crm',
      crmOwnerKey: KEY_A,
      billingEnabled: true,
      billingSideEffect: 'write',
      billingIdentityVersion: 1,
      billingCredentialId: 'cred-billing-1',
      billingDefHash: 'f'.repeat(64),
      billingEndpointOrigin: 'https://billing.example.test',
      onExecute,
    };
  }

  async function seedBoundPlan(
    state: ConnectorState,
    steps: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'ext.crm.search',
        description: 'Search CRM',
        args: { customerId: 'cust_1' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'ext.billing.refund',
        description: 'Issue billing refund',
        args: { invoiceId: { $ref: 'step_1.output.invoiceId' }, amount: 90 },
        dependsOn: ['step_1'],
      },
    ],
  ) {
    const convId = randomUUID();
    await pool.query(
      `INSERT INTO conversations (id, user_id, status, workspace_id, workspace_mode)
       VALUES ($1, $2, 'chatting', $3, 'organization')`,
      [convId, ownerId, workspaceId],
    );
    const registry = makeRegistry(state);
    const runtime = await registry.resolve({
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId,
      phase: 'planning',
    });
    const bound = bindPlanToRuntime(
      {
        kind: 'plan',
        thinking: 'Run multi-connector workflow',
        summary: 'Search CRM and refund',
        warnings: [],
        steps,
      },
      runtime,
    );
    const planText = JSON.stringify(bound);
    const planHash = createHash('sha256').update(planText).digest('hex');
    const plan = await planRepo.createPlan({
      convId,
      planJson: bound,
      planText,
      planHash,
      expiresAt: new Date(Date.now() + 120_000),
    });
    return { convId, plan, bound, registry };
  }

  function makeExecService(registry?: PluginRegistry) {
    return new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      workspaceRepo,
      pool,
      pluginRegistry: registry,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => {
          throw new Error('Legacy adapterFactory must never be used for bound ext.* steps');
        },
      },
    });
  }

  it('rejects approveAndStart with 409 and 0 dispatches when policy, credential, slug-owner, or pluginRegistry drifts after preview', async () => {
    // End-to-end plan creation via ChatService so plan_hash is computed over bound connections
    const state = defaultState();
    const registry = makeRegistry(state);
    const convId = randomUUID();
    await pool.query(
      `INSERT INTO conversations (id, user_id, status, workspace_id, workspace_mode)
       VALUES ($1, $2, 'chatting', $3, 'organization')`,
      [convId, ownerId, workspaceId],
    );

    let savedPlanId = '';
    let savedPlanHash = '';
    const chat = new ChatService({
      pluginRegistry: registry,
      msgRepo: {
        createMessage: async (_c: string, role: string, content: string, metadata?: any) => {
          if (metadata?.planId) savedPlanId = metadata.planId;
          if (metadata?.planHash) savedPlanHash = metadata.planHash;
          return { id: randomUUID(), role, content, metadata };
        },
        listMessages: async () => [],
      } as any,
      convRepo,
      planRepo,
      workspaceRepo,
      planner: {
        processMessage: async (): Promise<PlanResponse> => ({
          kind: 'plan',
          thinking: 'Refund via CRM + Billing',
          summary: 'Search CRM then refund',
          warnings: [],
          steps: [
            { id: 'step_1', tool: 'ext.crm.search', description: 'CRM', args: { customerId: 'c1' }, dependsOn: [] },
            { id: 'step_2', tool: 'ext.billing.refund', description: 'Refund', args: { invoiceId: { $ref: 'step_1.output.invoiceId' }, amount: 25 }, dependsOn: ['step_1'] },
          ],
        }),
      } as any,
      eventEmitter: { emit: () => {} },
      enforceJiraG2AContainment: false,
    });

    await chat.handleUserMessage({ conversationId: convId, userId: ownerId, content: 'refund c1' });
    await vi.waitFor(() => expect(savedPlanId).not.toBe(''));

    // 1. Missing pluginRegistry -> 409
    const noRegExec = makeExecService(undefined);
    expect((await noRegExec.approveAndStart(savedPlanId, ownerId, { planHash: savedPlanHash })).status).toBe(409);

    // 2. Credential version bumped -> 409
    state.billingIdentityVersion = 2;
    const exec = makeExecService(registry);
    expect((await exec.approveAndStart(savedPlanId, ownerId, { planHash: savedPlanHash })).status).toBe(409);
    state.billingIdentityVersion = 1;

    // 3. Slug renamed & reused by another connector UUID -> 409
    state.crmOwnerKey = KEY_B;
    expect((await exec.approveAndStart(savedPlanId, ownerId, { planHash: savedPlanHash })).status).toBe(409);
    state.crmOwnerKey = KEY_A;

    // 4. Policy sideEffect changed -> 409
    state.billingSideEffect = 'read';
    expect((await exec.approveAndStart(savedPlanId, ownerId, { planHash: savedPlanHash })).status).toBe(409);
    state.billingSideEffect = 'write';

    // 5. approvedDefinitionHash changed -> 409
    state.billingDefHash = '0'.repeat(64);
    expect((await exec.approveAndStart(savedPlanId, ownerId, { planHash: savedPlanHash })).status).toBe(409);

    expect((await planRepo.getPlan(savedPlanId))?.status).toBe('pending');
    expect(await stepRepo.listSteps(savedPlanId)).toHaveLength(0);
  });

  it('revalidates before EVERY step: mid-plan credential revocation between step 1 and step 2 blocks step 2 pre-dispatch and blocks retry/continue', async () => {
    const dispatches: Array<{ bindingKey: string; tool: string }> = [];
    const state = defaultState(async (bindingKey, tool) => {
      dispatches.push({ bindingKey, tool });
      if (tool === 'ext.crm.search') {
        // Revoke billing credential AFTER step 1 runs, BEFORE step 2 runs
        state.billingIdentityVersion = 99;
        return { invoiceId: 'inv_mid_1' };
      }
      return { refundId: 'should-never-run' };
    });

    const { plan, registry } = await seedBoundPlan(state);
    const service = makeExecService(registry);

    const approved = await service.approveAndStart(plan.id, ownerId, { planHash: plan.plan_hash });
    expect(approved.success).toBe(true);

    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(plan.id))?.status).toBe('partial');
    });

    expect(dispatches).toEqual([{ bindingKey: KEY_A, tool: 'ext.crm.search' }]);
    const rows = await stepRepo.listSteps(plan.id);
    expect(rows.find((r) => r.step_id === 'step_1')?.status).toBe('succeeded');
    const step2 = rows.find((r) => r.step_id === 'step_2')!;
    expect(step2.status).toBe('failed');
    expect(step2.error_json).toMatchObject({
      category: 'AUTH_ERROR',
      details: { requestSent: false },
    });

    // Retry while credential is still revoked -> 409 BEFORE claimRecovery CAS, 0 extra dispatches
    await expect(service.retryStep(plan.id, 'step_2', ownerId)).rejects.toMatchObject({ status: 409 });
    expect((await planRepo.getPlan(plan.id))?.status).toBe('partial');
    expect(dispatches).toHaveLength(1);

    // After restoring matching credential version, retry succeeds without replaying step_1
    state.billingIdentityVersion = 1;
    const retried = await service.retryStep(plan.id, 'step_2', ownerId);
    expect(retried.status).toBe('completed');
    expect(dispatches).toEqual([
      { bindingKey: KEY_A, tool: 'ext.crm.search' },
      { bindingKey: KEY_B, tool: 'ext.billing.refund' },
    ]);
  });

  it('restart reconciliation transitions running ext.billing.refund -> unknown and reconciliation_required even after plugin is removed, and blocks retry/continue', async () => {
    const state = defaultState();
    const { plan } = await seedBoundPlan(state);
    expect(await planRepo.approvePlan(plan.id, plan.plan_hash, ownerId)).toBe(true);
    await planRepo.updatePlanStatus(plan.id, 'executing');

    const r1 = await stepRepo.createStep({
      planId: plan.id,
      stepId: 'step_1',
      tool: 'ext.crm.search',
      argsJson: { customerId: 'cust_1' },
      requestedBy: ownerId,
    });
    await stepRepo.updateStepStatus(r1.id, 'succeeded', { invoiceId: 'inv_crash' });

    const r2 = await stepRepo.createStep({
      planId: plan.id,
      stepId: 'step_2',
      tool: 'ext.billing.refund',
      argsJson: { invoiceId: { $ref: 'step_1.output.invoiceId' }, amount: 90 },
      requestedBy: ownerId,
    });
    await stepRepo.updateStepStatus(r2.id, 'running');

    // Remove the external plugin completely before server restart!
    const emptyRegistry = new PluginRegistry();
    await reconcileInterruptedExecutions(pool);
    await reconcileInterruptedExecutions(pool);

    expect((await planRepo.getPlan(plan.id))?.status).toBe('reconciliation_required');
    const afterRestartSteps = await stepRepo.listSteps(plan.id);
    expect(afterRestartSteps.find((r) => r.step_id === 'step_1')?.status).toBe('succeeded');
    expect(afterRestartSteps.find((r) => r.step_id === 'step_2')?.status).toBe('unknown');

    const recovered = makeExecService(emptyRegistry);
    const snapshot = await recovered.getLatestExecutionSnapshot(plan.conv_id, ownerId);
    expect(snapshot.execution).toEqual({
      status: 'reconciliation_required',
      pausedStepId: 'step_2',
    });

    await expect(recovered.retryStep(plan.id, 'step_2', ownerId)).rejects.toMatchObject({ status: 409 });
    await expect(recovered.continueExecution(plan.id, ownerId)).rejects.toMatchObject({ status: 409 });
    await expect(recovered.skipStep(plan.id, 'step_2', ownerId)).rejects.toMatchObject({ status: 409 });

    // Single-click stop() still succeeds cleanly and preserves unknown step
    const stopped = await recovered.stop(plan.id, ownerId);
    expect(stopped).toEqual({ status: 'stopped' });
    expect((await planRepo.getPlan(plan.id))?.status).toBe('stopped');
    expect(
      (await stepRepo.listSteps(plan.id)).find((r) => r.step_id === 'step_2')?.status,
    ).toBe('unknown');
  });

  it('blocks Continue after restart when pending ext.* step binding drifted, and completes once restored', async () => {
    const dispatched: Array<{ bindingKey: string; tool: string }> = [];
    const state = defaultState(async (bindingKey, tool) => {
      dispatched.push({ bindingKey, tool });
      return { refundId: 'ref_cont_1' };
    });
    const { plan, registry } = await seedBoundPlan(state);
    expect(await planRepo.approvePlan(plan.id, plan.plan_hash, ownerId)).toBe(true);
    await planRepo.updatePlanStatus(plan.id, 'executing');

    const r1 = await stepRepo.createStep({
      planId: plan.id,
      stepId: 'step_1',
      tool: 'ext.crm.search',
      argsJson: { customerId: 'cust_1' },
      requestedBy: ownerId,
    });
    await stepRepo.updateStepStatus(r1.id, 'succeeded', { invoiceId: 'inv_cont' });
    await stepRepo.createStep({
      planId: plan.id,
      stepId: 'step_2',
      tool: 'ext.billing.refund',
      argsJson: { invoiceId: { $ref: 'step_1.output.invoiceId' }, amount: 90 },
      requestedBy: ownerId,
    });

    await reconcileInterruptedExecutions(pool);
    expect((await planRepo.getPlan(plan.id))?.status).toBe('reconciliation_required');

    // Drift endpoint origin before continueExecution -> 409 with 0 dispatches
    state.billingEndpointOrigin = 'https://hijacked-billing.example.test';
    const service = makeExecService(registry);
    await expect(service.continueExecution(plan.id, ownerId)).rejects.toMatchObject({ status: 409 });
    expect((await planRepo.getPlan(plan.id))?.status).toBe('reconciliation_required');
    expect(dispatched).toEqual([]);

    // Restore valid endpoint origin -> continue dispatches ONLY step_2 to KEY_B
    state.billingEndpointOrigin = 'https://billing.example.test';
    const continued = await service.continueExecution(plan.id, ownerId);
    expect(continued.status).toBe('completed');
    expect(dispatched).toEqual([{ bindingKey: KEY_B, tool: 'ext.billing.refund' }]);
  });

  it('executes multi-connector bound plan in PG16 and marks post-dispatch 500 on ext.billing.refund as unknown + reconciliation_required', async () => {
    const dispatched: Array<{ bindingKey: string; tool: string; args: any }> = [];
    const state = defaultState(async (bindingKey, tool, args) => {
      dispatched.push({ bindingKey, tool, args });
      if (tool === 'ext.crm.search') return { invoiceId: 'inv_500_err' };
      throw Object.assign(new Error('Upstream 502'), { status: 502 });
    });

    const { plan, registry } = await seedBoundPlan(state);
    const service = makeExecService(registry);

    expect((await service.approveAndStart(plan.id, ownerId, { planHash: plan.plan_hash })).success).toBe(true);
    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(plan.id))?.status).toBe('reconciliation_required');
    });

    expect(dispatched).toEqual([
      { bindingKey: KEY_A, tool: 'ext.crm.search', args: { customerId: 'cust_1' } },
      { bindingKey: KEY_B, tool: 'ext.billing.refund', args: { invoiceId: 'inv_500_err', amount: 90 } },
    ]);
    const rows = await stepRepo.listSteps(plan.id);
    expect(rows.find((r) => r.step_id === 'step_2')?.status).toBe('unknown');
    await expect(service.retryStep(plan.id, 'step_2', ownerId)).rejects.toMatchObject({ status: 409 });
  });

  it('normalizes default legacy conversation with workspaceRepo across ChatService, approveAndStart, assertSourceDispatchAllowed, and mixed legacy_bridge + external recovery', async () => {
    const bridgeTool: ToolDefinition = {
      name: 'bridge.list_repos',
      service: 'bridge',
      description: 'Read repos via legacy bridge',
      sideEffect: 'read',
      riskLevel: 'low',
      inputSchema: {
        type: 'object',
        properties: { repo: { type: 'string' } },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { invoiceId: { type: 'string' } },
      },
    };

    const resolvedModes: string[] = [];
    const execModes: string[] = [];
    const legacyDispatchContexts: Array<{ service: string; repo?: string; workspaceMode?: string }> = [];
    const extDispatches: Array<{ bindingKey: string; tool: string; args: any }> = [];

    const registry = new PluginRegistry();
    registry.register({
      id: 'bridge',
      kind: 'legacy_bridge',
      displayName: 'Bridge',
      description: 'Legacy bridge test plugin',
      ui: { category: 'dev', iconKey: 'bridge', connectMode: 'oauth2' },
      resolveRuntime: async (ctx) => {
        if (ctx.workspaceMode !== 'personal') return null;
        return {
          pluginId: 'bridge',
          tools: [bridgeTool],
          bindings: {
            'native:bridge': {
              pluginId: 'bridge',
              bindingKey: 'native:bridge',
              credentialId: 'cred-bridge-1',
              identityVersion: 1,
            },
          },
          toolBindings: { 'bridge.list_repos': 'native:bridge' },
          createAdapter: async () => {
            throw new Error('legacy_bridge step in mixed plan must dispatch via legacy getAdapter, not getBoundAdapter');
          },
        };
      },
    });
    registry.register({
      id: 'external',
      kind: 'external',
      displayName: 'External Connectors',
      description: 'External connectors scoped to personal mode',
      ui: { category: 'external', iconKey: 'external', connectMode: 'external_connector' },
      resolveRuntime: async (ctx) => {
        resolvedModes.push(`${ctx.phase}:${ctx.workspaceMode}`);
        // Simulates personal-workspace-scoped connector that is unavailable under 'legacy'
        if (ctx.workspaceMode !== 'personal') {
          return null;
        }
        return {
          pluginId: 'external',
          tools: [billingRefundTool],
          bindings: {
            [KEY_B]: {
              pluginId: 'external',
              bindingKey: KEY_B,
              connectorId: UUID_B,
              credentialId: 'cred-billing-personal',
              identityVersion: 1,
              endpointOrigin: 'https://billing.example.test',
              authConfigHash: 'd'.repeat(64),
              scopeHash: 'e'.repeat(64),
            },
          },
          toolBindings: { 'ext.billing.refund': KEY_B },
          approvedDefinitionHashes: { 'ext.billing.refund': 'f'.repeat(64) },
          createAdapter: async (bindingKey, execCtx) => {
            execModes.push(execCtx.workspaceMode);
            if (execCtx.workspaceMode !== 'personal') {
              throw new Error(`Expected execCtx.workspaceMode === 'personal', got '${execCtx.workspaceMode}'`);
            }
            return {
              execute: async (tool, args) => {
                extDispatches.push({ bindingKey, tool, args });
                return { refundId: 'ref_mixed_1' };
              },
            };
          },
        };
      },
    });

    // Default conversation created without X-Workspace-Id -> DB workspace_mode = 'legacy', workspace_id = null
    const legacyConv = await convRepo.createConversation(ownerId);
    expect(legacyConv.workspace_mode).toBe('legacy');

    let savedPlanId = '';
    const chat = new ChatService({
      pluginRegistry: registry,
      workspaceRepo,
      msgRepo: {
        createMessage: async (_c: string, role: string, content: string, metadata?: any) => {
          if (metadata?.planId) savedPlanId = metadata.planId;
          return { id: randomUUID(), role, content, metadata };
        },
        listMessages: async () => [],
      } as any,
      convRepo,
      planRepo,
      planner: {
        processMessage: async (): Promise<PlanResponse> => ({
          kind: 'plan',
          thinking: 'Mixed legacy_bridge + external on legacy conversation',
          summary: 'List repo then issue refund',
          warnings: [],
          steps: [
            {
              id: 's_bridge',
              tool: 'bridge.list_repos',
              description: 'Legacy bridge lookup',
              args: { repo: 'acme/platform' },
              repo: 'acme/platform',
              dependsOn: [],
            },
            {
              id: 's_ext',
              tool: 'ext.billing.refund',
              description: 'External billing refund',
              args: { invoiceId: { $ref: 's_bridge.output.invoiceId' }, amount: 40 },
              dependsOn: ['s_bridge'],
            },
          ],
        }),
      } as any,
      eventEmitter: { emit: () => {} },
      enforceJiraG2AContainment: false,
    });

    await chat.handleUserMessage({ conversationId: legacyConv.id, userId: ownerId, content: 'run mixed' });
    await vi.waitFor(() => expect(savedPlanId).not.toBe(''));

    const persistedPlan = (await planRepo.getPlan(savedPlanId))!;
    expect(Object.keys(persistedPlan.plan_json.connections?.stepPolicies ?? {})).toEqual(['s_ext']);
    expect(Object.keys(persistedPlan.plan_json.connections?.bindings ?? {})).toEqual([KEY_B]);

    const execService = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      workspaceRepo,
      pool,
      pluginRegistry: registry,
      toolCatalog: [bridgeTool],
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async (serviceName, adapterCtx) => {
          legacyDispatchContexts.push({
            service: serviceName,
            repo: adapterCtx?.repo,
            workspaceMode: adapterCtx?.workspaceMode,
          });
          return {
            execute: async () => ({ invoiceId: 'inv_mixed_1' }),
          };
        },
      },
    });

    const approved = await execService.approveAndStart(savedPlanId, ownerId, {
      planHash: persistedPlan.plan_hash,
    });
    expect(approved).toMatchObject({ success: true, status: 200 });

    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(savedPlanId))?.status).toBe('completed');
    });

    expect(legacyDispatchContexts).toEqual([
      { service: 'bridge', repo: 'acme/platform', workspaceMode: 'legacy' },
    ]);
    expect(extDispatches).toEqual([
      { bindingKey: KEY_B, tool: 'ext.billing.refund', args: { invoiceId: 'inv_mixed_1', amount: 40 } },
    ]);
    expect(resolvedModes.every((m) => m.endsWith(':personal'))).toBe(true);
    expect(execModes).toEqual(['personal']);

    // Also verify post-restart restoreController + continueExecution on the same 'legacy' conversation with workspaceRepo
    const conv2 = await convRepo.createConversation(ownerId);
    const runtimePersonal = await registry.resolve({
      userId: ownerId,
      workspaceMode: 'personal',
      workspaceId: null,
      phase: 'planning',
    });
    const boundForRecovery = bindPlanToRuntime(
      {
        kind: 'plan',
        thinking: 'Recovery on legacy conv',
        summary: 'Resume external refund',
        warnings: [],
        steps: [
          {
            id: 's_bridge',
            tool: 'bridge.list_repos',
            description: 'Legacy bridge lookup',
            args: { repo: 'acme/platform' },
            repo: 'acme/platform',
            dependsOn: [],
          },
          {
            id: 's_ext',
            tool: 'ext.billing.refund',
            description: 'External refund',
            args: { invoiceId: { $ref: 's_bridge.output.invoiceId' }, amount: 55 },
            dependsOn: ['s_bridge'],
          },
        ],
      },
      runtimePersonal,
    );
    const planText2 = JSON.stringify(boundForRecovery);
    const plan2 = await planRepo.createPlan({
      convId: conv2.id,
      planJson: boundForRecovery,
      planText: planText2,
      planHash: createHash('sha256').update(planText2).digest('hex'),
      expiresAt: new Date(Date.now() + 120_000),
    });
    expect(await planRepo.approvePlan(plan2.id, plan2.plan_hash, ownerId)).toBe(true);
    await planRepo.updatePlanStatus(plan2.id, 'executing');
    const r1 = await stepRepo.createStep({
      planId: plan2.id,
      stepId: 's_bridge',
      tool: 'bridge.list_repos',
      argsJson: boundForRecovery.steps[0]!.args,
      requestedBy: ownerId,
    });
    await stepRepo.updateStepStatus(r1.id, 'succeeded', { invoiceId: 'inv_rec_legacy' });
    await stepRepo.createStep({
      planId: plan2.id,
      stepId: 's_ext',
      tool: 'ext.billing.refund',
      argsJson: boundForRecovery.steps[1]!.args,
      requestedBy: ownerId,
    });

    await reconcileInterruptedExecutions(pool);
    const recoveredService = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      workspaceRepo,
      pool,
      pluginRegistry: registry,
      toolCatalog: [bridgeTool],
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => {
          throw new Error('Must not be called when s_bridge already succeeded');
        },
      },
    });
    const resumed = await recoveredService.continueExecution(plan2.id, ownerId);
    expect(resumed.status).toBe('completed');
    expect(extDispatches).toEqual([
      { bindingKey: KEY_B, tool: 'ext.billing.refund', args: { invoiceId: 'inv_mixed_1', amount: 40 } },
      { bindingKey: KEY_B, tool: 'ext.billing.refund', args: { invoiceId: 'inv_rec_legacy', amount: 55 } },
    ]);
  });
});
