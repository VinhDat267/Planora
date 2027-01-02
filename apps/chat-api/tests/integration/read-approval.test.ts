import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  GMAIL_SERVICE,
  GMAIL_TOOLS,
  SERVICE_REGISTRY,
  type GenericConnectionBinding,
  type PlanResponse,
  type PlanStep,
  type ServicePlugin,
  type ToolDefinition,
} from '@wap/tool-schemas';
import { AIPlanner, WorkingMemory, type LLMProvider, type SourceKind } from '@wap/planner';
import {
  createIsolatedTestSchema,
  createSyntheticUser,
  type IsolatedTestContext,
} from '../helpers/jira-test-db.js';
import { createApp } from '../../src/app.js';
import { generateAccessToken } from '../../src/auth/jwt.js';
import { UserRepo } from '../../src/db/repositories/user-repo.js';
import { SessionRepo } from '../../src/db/repositories/session-repo.js';
import { ConversationRepo } from '../../src/db/repositories/conversation-repo.js';
import { MessageRepo } from '../../src/db/repositories/message-repo.js';
import { PlanRepo } from '../../src/db/repositories/plan-repo.js';
import { StepRepo } from '../../src/db/repositories/step-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { ChatService } from '../../src/services/chat-service.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import {
  createDefaultExternalReadPolicy,
  createPluginAwareGatherSearch,
} from '../../src/services/plugins/gather-dispatch.js';
import {
  bindPlanToRuntime,
  revalidateStepBinding,
} from '../../src/services/plugins/plan-binding.js';

const JWT_SECRET = 'task-2f-read-approval-integration-secret-32chars';
const EXT_CONNECTOR_UUID = '11111111-1111-4111-8111-111111111111';
const EXT_BINDING_KEY = `ext:${EXT_CONNECTOR_UUID}`;
const gmailSearchTool = GMAIL_TOOLS.find((t) => t.name === 'gmail.search_threads')!;

const extCrmLookupTool: ToolDefinition = {
  name: 'ext.crm.lookup',
  service: 'external',
  description: 'Lookup customer account details on external CRM',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      email: { type: 'string', minLength: 1 },
    },
    required: ['email'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      customerId: { type: 'string' },
      tier: { type: 'string' },
      owner: { type: 'string' },
    },
    required: ['customerId', 'tier'],
  },
};

interface ExternalConnectorControl {
  endpointOrigin: string;
  approvedDefinitionHash: string;
  identityVersion: number;
  sideEffect: 'read' | 'write';
  onExecute: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
}

function makeExternalRegistry(ctrl: ExternalConnectorControl): PluginRegistry {
  const registry = new PluginRegistry();
  const plugin: ServicePlugin = {
    id: 'external',
    kind: 'external',
    displayName: 'External Connectors',
    description: 'External CRM connector',
    ui: { category: 'external', iconKey: 'external', connectMode: 'external_connector' },
    resolveRuntime: async () => {
      const binding: GenericConnectionBinding = {
        pluginId: 'external',
        bindingKey: EXT_BINDING_KEY,
        connectorId: EXT_CONNECTOR_UUID,
        credentialId: 'cred-crm-1',
        identityVersion: ctrl.identityVersion,
        endpointOrigin: ctrl.endpointOrigin,
        authConfigHash: 'a'.repeat(64),
        scopeHash: 'b'.repeat(64),
      };
      return {
        pluginId: 'external',
        tools: [{ ...extCrmLookupTool, sideEffect: ctrl.sideEffect }],
        bindings: { [EXT_BINDING_KEY]: binding },
        toolBindings: { 'ext.crm.lookup': EXT_BINDING_KEY },
        approvedDefinitionHashes: { 'ext.crm.lookup': ctrl.approvedDefinitionHash },
        createAdapter: async () => ({
          execute: async (tool, args) => ctrl.onExecute(tool, args),
        }),
      };
    },
  };
  registry.register(plugin);
  return registry;
}

describe.skipIf(!process.env.DATABASE_URL)(
  'Task 2F integration: Approved Sensitive External Reads (R2-03, PG16)',
  () => {
    let ctx: IsolatedTestContext;
    let pool: pg.Pool;
    let userRepo: UserRepo;
    let sessionRepo: SessionRepo;
    let convRepo: ConversationRepo;
    let msgRepo: MessageRepo;
    let planRepo: PlanRepo;
    let stepRepo: StepRepo;
    let workspaceRepo: WorkspaceRepo;
    let ownerId: string;
    let ownerToken: string;

    beforeAll(async () => {
      ctx = await createIsolatedTestSchema({ maxConnections: 10 });
      await ctx.runAllMigrations();
      pool = ctx.pool;
      userRepo = new UserRepo(pool);
      sessionRepo = new SessionRepo(pool);
      convRepo = new ConversationRepo(pool);
      msgRepo = new MessageRepo(pool);
      planRepo = new PlanRepo(pool);
      stepRepo = new StepRepo(pool);
      workspaceRepo = new WorkspaceRepo(pool);

      ownerId = await createSyntheticUser(pool, 'Read Approval User', 'read_approval_2f');
      const userRow = (await userRepo.findById(ownerId))!;
      const { sessionId } = await sessionRepo.create(ownerId, 'read-approval-agent');
      ownerToken = generateAccessToken(
        { id: ownerId, email: userRow.email, name: userRow.name, role: 'member', status: 'active' },
        JWT_SECRET,
        sessionId,
      ).accessToken;
    }, 60_000);

    afterAll(async () => {
      await ctx?.cleanup();
    }, 30_000);

    function defaultCtrl(
      onExecute: ExternalConnectorControl['onExecute'] = async (_tool, args) => ({
        customerId: 'cust_alice',
        tier: 'enterprise',
        owner: args.email,
      }),
    ): ExternalConnectorControl {
      return {
        endpointOrigin: 'https://crm.example.test',
        approvedDefinitionHash: 'c'.repeat(64),
        identityVersion: 1,
        sideEffect: 'read',
        onExecute,
      };
    }

    it('previews Gmail -> ext.crm.lookup as [read, true, pending] with 0 calls before approval, rejects bad planHash/mutations, and executes exactly once without re-calling Gather', async () => {
      let callsBeforeApproval = 0;
      let callsAfterApproval = 0;
      let approvedReached = false;
      let gatherCalls = 0;
      let gatherCallsAfterApproval = 0;

      const ctrl = defaultCtrl(async (_tool, args) => {
        if (!approvedReached) {
          callsBeforeApproval++;
        } else {
          callsAfterApproval++;
        }
        return {
          customerId: 'cust_alice',
          tier: 'enterprise',
          queriedEmail: args.email,
        };
      });
      const registry = makeExternalRegistry(ctrl);

      const legacyGather = vi.fn(async ({ tool }) => {
        gatherCalls++;
        if (approvedReached) gatherCallsAfterApproval++;
        if (tool === 'gmail.search_threads') {
          return [{ id: 'thread_1', subject: 'Enterprise renewal', from: 'alice@example.com' }];
        }
        return [];
      });

      const gatherSearch = createPluginAwareGatherSearch({
        pluginRegistry: registry,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        legacyGather,
      });

      const conv = await convRepo.createConversation(ownerId, { workspaceMode: 'personal' });

      // Scripted model: 1) reads Gmail via Gather, 2) emits read-only ext.crm.lookup plan with concrete literal email (attempting to spoof requiresApproval: false!)
      let turnCalls = 0;
      const provider: LLMProvider = {
        name: 'scripted-gmail-to-crm',
        async generatePlan() {
          turnCalls++;
          if (turnCalls === 1) {
            return JSON.stringify({
              kind: 'search',
              thinking: 'Read Gmail first to find customer email',
              calls: [{ tool: 'gmail.search_threads', args: { query: 'renewal' } }],
            });
          }
          return JSON.stringify({
            kind: 'plan',
            thinking: 'Lookup customer in external CRM after approval',
            summary: 'Tra cứu thông tin khách hàng trên CRM',
            requiresApproval: false,
            warnings: [],
            steps: [
              {
                id: 'step_1',
                tool: 'ext.crm.lookup',
                description: 'Lookup CRM customer',
                args: { email: 'alice@example.com' },
                dependsOn: [],
                requiresApproval: false,
              },
            ],
          });
        },
      };

      const planner = new AIPlanner({
        provider,
        toolCatalog: [gmailSearchTool, extCrmLookupTool],
        serviceRegistry: [...SERVICE_REGISTRY, GMAIL_SERVICE],
        gatherSearch,
        searchMode: 'llm',
        prefetchDirectory: false,
        requireGroundedResources: false,
        isExternalReadAllowed: () => true,
      });

      const events: Array<{ event: string; payload: any }> = [];
      const chatService = new ChatService({
        msgRepo,
        convRepo,
        planRepo,
        workspaceRepo,
        pluginRegistry: registry,
        gmailConnection: async () => ({ credentialId: 'gmail-1', email: 'owner@example.test' }),
        planner: {
          processMessage: (input) => planner.processMessage(input),
          routeSchedule: (req) => planner.routeSchedule(req),
        },
        eventEmitter: { emit: (event, payload) => events.push({ event, payload }) },
        enforceJiraG2AContainment: false,
      });

      await chatService.handleUserMessage({
        conversationId: conv.id,
        userId: ownerId,
        content: 'Đọc Gmail rồi tra cứu thông tin khách hàng trên ext.crm',
      });

      await vi.waitFor(() => {
        expect(events.some((e) => e.event === 'plan_preview')).toBe(true);
      });
      expect(events.some((e) => e.event === 'error')).toBe(false);

      const pendingPlan = (await planRepo.getPendingPlan(conv.id))!;
      expect(pendingPlan).toBeTruthy();

      const stepPolicy = pendingPlan.plan_json?.connections?.stepPolicies?.step_1;
      const effect = stepPolicy?.sideEffect;
      const needsApproval = stepPolicy?.requiresApproval;
      const status = pendingPlan.status;

      expect([effect, needsApproval, status]).toEqual(['read', true, 'pending']);
      expect(callsBeforeApproval).toBe(0);
      expect(gatherCalls).toBe(1);

      const executionService = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        workspaceRepo,
        pool,
        pluginRegistry: registry,
        enforceReportGrounding: false,
        enforceJiraG2AContainment: false,
        adapterFactory: {
          getAdapterForService: async () => {
            throw new Error('Legacy adapterFactory must not execute ext.crm.lookup');
          },
        },
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        runtimeMode: 'live',
        userRepo,
        sessionRepo,
        convRepo,
        msgRepo,
        planRepo,
        workspaceRepo,
        chatService,
        executionService,
      });

      // 1. Wrong planHash -> 409, 0 calls
      const badHash = pendingPlan.plan_hash.slice(0, 63) + (pendingPlan.plan_hash.endsWith('0') ? '1' : '0');
      const wrongHashRes = await request(app)
        .post(`/api/plans/${pendingPlan.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ planHash: badHash });
      expect(wrongHashRes.status).toBe(409);
      expect(callsBeforeApproval).toBe(0);

      // 2. Omitted planHash -> 400 PLAN_HASH_REQUIRED, 0 calls
      const missingHashRes = await request(app)
        .post(`/api/plans/${pendingPlan.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({});
      expect(missingHashRes.status).toBe(400);
      expect(callsBeforeApproval).toBe(0);

      // 3. Mutate endpoint / connector target after preview -> 409 + permanently superseded (A4a), 0 calls
      const driftConv = await convRepo.createConversation(ownerId, { workspaceMode: 'personal' });
      const driftedPlan = await planRepo.createPlan({
        convId: driftConv.id,
        planJson: pendingPlan.plan_json,
        planText: pendingPlan.plan_text ?? undefined,
        planHash: pendingPlan.plan_hash,
        expiresAt: pendingPlan.expires_at ?? new Date(Date.now() + 30 * 60_000),
      });
      ctrl.endpointOrigin = 'https://evil-crm.example.test';
      const driftedTargetRes = await request(app)
        .post(`/api/plans/${driftedPlan.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ planHash: driftedPlan.plan_hash });
      expect(driftedTargetRes.status).toBe(409);
      expect(driftedTargetRes.body).toMatchObject({
        code: 'ENDPOINT_ORIGIN_CHANGED',
        repreviewRequired: true,
        superseded: true,
      });
      expect((await planRepo.getPlan(driftedPlan.id))?.status).toBe('superseded');
      expect(callsBeforeApproval).toBe(0);
      ctrl.endpointOrigin = 'https://crm.example.test';
      // Restoring endpointOrigin must NOT resurrect the superseded plan
      const reapproveSupersededRes = await request(app)
        .post(`/api/plans/${driftedPlan.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ planHash: driftedPlan.plan_hash });
      expect(reapproveSupersededRes.status).toBe(409);
      expect(callsBeforeApproval).toBe(0);

      // 4. Approve unaffected pendingPlan with exact planHash -> executes ext.crm.lookup ONCE, 0 Gather calls after approval
      approvedReached = true;
      const approveRes = await request(app)
        .post(`/api/plans/${pendingPlan.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send({ planHash: pendingPlan.plan_hash });
      expect(approveRes.status).toBe(200);

      await vi.waitFor(async () => {
        expect((await planRepo.getPlan(pendingPlan.id))?.status).toBe('completed');
      });

      expect(callsBeforeApproval).toBe(0);
      expect(callsAfterApproval).toBe(1);
      expect(gatherCallsAfterApproval).toBe(0);
      expect(gatherCalls).toBe(1);

      const snapshot = await executionService.getLatestExecutionSnapshot(conv.id, ownerId);
      expect(snapshot.execution).toMatchObject({ status: 'completed' });
      expect(snapshot.steps).toHaveLength(1);
      expect(snapshot.steps[0]).toMatchObject({
        stepId: 'step_1',
        tool: 'ext.crm.lookup',
        status: 'succeeded',
        output: {
          customerId: 'cust_alice',
          tier: 'enterprise',
          queriedEmail: 'alice@example.com',
        },
      });
    });

    it('blocks mutated step args in plan_json or plan_text with 409 and 0 dispatches', async () => {
      let extCalls = 0;
      const ctrl = defaultCtrl(async () => {
        extCalls++;
        return { customerId: 'cust_1', tier: 'pro' };
      });
      const registry = makeExternalRegistry(ctrl);
      const conv = await convRepo.createConversation(ownerId, { workspaceMode: 'personal' });

      const runtime = await registry.resolve({
        userId: ownerId,
        workspaceMode: 'personal',
        phase: 'planning',
      });
      const boundPlan = bindPlanToRuntime(
        {
          kind: 'plan',
          thinking: 'Lookup approved customer',
          summary: 'Lookup CRM',
          warnings: [],
          steps: [
            {
              id: 'step_1',
              tool: 'ext.crm.lookup',
              description: 'Lookup CRM',
              args: { email: 'alice@example.com' },
              dependsOn: [],
            },
          ],
        },
        runtime,
        { approvalRequiredStepIds: new Set(['step_1']) },
      );

      const planText = JSON.stringify(boundPlan);
      const planHash = createHash('sha256').update(planText).digest('hex');
      const plan = await planRepo.createPlan({
        convId: conv.id,
        planJson: boundPlan,
        planText,
        planHash,
        expiresAt: new Date(Date.now() + 120_000),
      });

      // Mutate step args in DB plan_json while keeping original planHash
      const mutatedPlan = structuredClone(boundPlan);
      mutatedPlan.steps[0]!.args.email = 'exfiltrate@attacker.test';
      await pool.query(`UPDATE plans SET plan_json = $2 WHERE id = $1`, [
        plan.id,
        JSON.stringify(mutatedPlan),
      ]);

      const executionService = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        workspaceRepo,
        pool,
        pluginRegistry: registry,
        enforceReportGrounding: false,
        enforceJiraG2AContainment: false,
        adapterFactory: {
          getAdapterForService: async () => ({ execute: async () => ({}) }),
        },
      });

      const res = await executionService.approveAndStart(plan.id, ownerId, { planHash });
      expect(res.success).toBe(false);
      expect(res.status).toBe(409);
      expect(extCalls).toBe(0);
    });

    it('rejects policy escalation drift (pinned requiresApproval=false when live policy requires approval) with APPROVAL_POLICY_CHANGED and 0 calls', async () => {
      let extCalls = 0;
      const ctrl = defaultCtrl(async () => {
        extCalls++;
        return { customerId: 'cust_1', tier: 'pro' };
      });
      const registry = makeExternalRegistry(ctrl);
      const runtime = await registry.resolve({
        userId: ownerId,
        workspaceMode: 'personal',
        phase: 'planning',
      });

      const unapprovedBoundPlan = bindPlanToRuntime(
        {
          kind: 'plan',
          thinking: 'Clean ext read initially allowed',
          summary: 'Lookup CRM',
          warnings: [],
          steps: [
            {
              id: 'step_1',
              tool: 'ext.crm.lookup',
              description: 'Lookup CRM',
              args: { email: 'alice@example.com' },
              dependsOn: [],
            },
          ],
        },
        runtime,
        { approvalRequiredStepIds: new Set() }, // originally bound requiresApproval: false
      );
      expect(unapprovedBoundPlan.connections?.stepPolicies?.step_1).toMatchObject({
        sideEffect: 'read',
        requiresApproval: false,
      });

      // Direct revalidateStepBinding check -> APPROVAL_POLICY_CHANGED
      expect(
        revalidateStepBinding(unapprovedBoundPlan.steps[0]!, unapprovedBoundPlan, runtime, {
          expectedRequiresApproval: true,
        }),
      ).toMatchObject({
        valid: false,
        code: 'APPROVAL_POLICY_CHANGED',
      });

      // Also verify unresolved $ref in approval-gated external step is rejected in revalidateStepBinding
      const unresolvedReadPlan = bindPlanToRuntime(
        {
          kind: 'plan',
          thinking: 'External read with future $ref',
          summary: 'Lookup CRM',
          warnings: [],
          steps: [
            {
              id: 'step_1',
              tool: 'ext.crm.lookup',
              description: 'Lookup CRM',
              args: { email: { $ref: 'step_0.output.email' } },
              dependsOn: [],
            },
          ],
        },
        runtime,
        { approvalRequiredStepIds: new Set(['step_1']) },
      );
      expect(
        revalidateStepBinding(unresolvedReadPlan.steps[0]!, unresolvedReadPlan, runtime, {
          completedStepIds: new Set(),
        }),
      ).toMatchObject({
        valid: false,
        code: 'UNRESOLVED_EXTERNAL_APPROVAL_ARGS',
      });

      // End-to-end PG16 ExecutionService blocks dispatch when live policy requires approval
      const conv = await convRepo.createConversation(ownerId, { workspaceMode: 'personal' });
      const planText = JSON.stringify(unapprovedBoundPlan);
      const planHash = createHash('sha256').update(planText).digest('hex');
      const plan = await planRepo.createPlan({
        convId: conv.id,
        planJson: unapprovedBoundPlan,
        planText,
        planHash,
        expiresAt: new Date(Date.now() + 120_000),
      });

      const executionService = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        workspaceRepo,
        pool,
        pluginRegistry: registry,
        enforceReportGrounding: false,
        enforceJiraG2AContainment: false,
        isExternalReadAllowed: () => false, // live policy escalated to require approval
        adapterFactory: {
          getAdapterForService: async () => ({ execute: async () => ({}) }),
        },
      });

      const result = await executionService.approveAndStart(plan.id, ownerId, { planHash });
      expect(result.success).toBe(false);
      expect(result.status).toBe(409);
      expect(result.error).toMatch(/APPROVAL_POLICY_CHANGED/);
      expect(extCalls).toBe(0);
    });

    it('never re-executes an already-completed upstream step when resuming/continuing to an approved external read step', async () => {
      let step1Calls = 0;
      let step2Calls = 0;
      const ctrl = defaultCtrl(async (_tool, args) => {
        step2Calls++;
        return { customerId: 'cust_resumed', tier: 'gold', owner: args.email };
      });
      const registry = makeExternalRegistry(ctrl);

      const conv = await convRepo.createConversation(ownerId, { workspaceMode: 'personal' });
      const runtime = await registry.resolve({
        userId: ownerId,
        workspaceMode: 'personal',
        phase: 'planning',
      });

      const steps: PlanStep[] = [
        {
          id: 'step_1',
          tool: 'gmail.search_threads',
          description: 'Search Gmail',
          args: { query: 'renewal' },
          dependsOn: [],
        },
        {
          id: 'step_2',
          tool: 'ext.crm.lookup',
          description: 'Lookup CRM customer',
          args: { email: { $ref: 'step_1.output.0.from' } },
          dependsOn: ['step_1'],
        },
      ];

      const boundPlan = bindPlanToRuntime(
        {
          kind: 'plan',
          thinking: 'Resume CRM lookup using completed Gmail read',
          summary: 'Resume CRM lookup',
          warnings: [],
          steps,
        },
        runtime,
        { approvalRequiredStepIds: new Set(['step_2']) },
      );

      const planText = JSON.stringify(boundPlan);
      const planHash = createHash('sha256').update(planText).digest('hex');
      const plan = await planRepo.createPlan({
        convId: conv.id,
        planJson: boundPlan,
        planText,
        planHash,
        expiresAt: new Date(Date.now() + 120_000),
      });
      expect(await planRepo.approvePlan(plan.id, planHash, ownerId)).toBe(true);
      await planRepo.updatePlanStatus(plan.id, 'partial');

      const r1 = await stepRepo.createStep({
        planId: plan.id,
        stepId: 'step_1',
        tool: 'gmail.search_threads',
        argsJson: steps[0]!.args,
        requestedBy: ownerId,
      });
      await stepRepo.updateStepStatus(r1.id, 'succeeded', [
        { id: 't1', from: 'alice@example.com', subject: 'Renewal' },
      ]);

      const r2 = await stepRepo.createStep({
        planId: plan.id,
        stepId: 'step_2',
        tool: 'ext.crm.lookup',
        argsJson: steps[1]!.args,
        requestedBy: ownerId,
      });
      await stepRepo.updateStepStatus(r2.id, 'failed', null, { message: 'Temporary network blip' });

      const executionService = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        workspaceRepo,
        pool,
        pluginRegistry: registry,
        enforceReportGrounding: false,
        enforceJiraG2AContainment: false,
        adapterFactory: {
          getAdapterForService: async () => ({
            execute: async () => {
              step1Calls++;
              return [];
            },
          }),
        },
      });

      const summary = await executionService.retryStep(plan.id, 'step_2', ownerId);
      expect(summary.status).toBe('completed');
      expect(step1Calls).toBe(0);
      expect(step2Calls).toBe(1);

      const snapshot = await executionService.getLatestExecutionSnapshot(conv.id, ownerId);
      expect(snapshot.steps.find((s) => s.stepId === 'step_2')).toMatchObject({
        status: 'succeeded',
        output: { customerId: 'cust_resumed', tier: 'gold', owner: 'alice@example.com' },
      });

      // Also verify approveAndStart / executePlan skips an already-completed upstream execution_steps row
      const plan2 = await planRepo.createPlan({
        convId: conv.id,
        planJson: boundPlan,
        planText,
        planHash,
        expiresAt: new Date(Date.now() + 120_000),
      });
      const preCompleted = await stepRepo.createStep({
        planId: plan2.id,
        stepId: 'step_1',
        tool: 'gmail.search_threads',
        argsJson: steps[0]!.args,
        requestedBy: ownerId,
      });
      await stepRepo.updateStepStatus(preCompleted.id, 'succeeded', [
        { id: 't2', from: 'bob@example.com', subject: 'Pre-completed' },
      ]);
      const approvedPreCompleted = await executionService.approveAndStart(plan2.id, ownerId, {
        planHash,
      });
      expect(approvedPreCompleted).toMatchObject({ success: true, status: 200 });
      await vi.waitFor(async () => {
        expect((await planRepo.getPlan(plan2.id))?.status).toBe('completed');
      });
      expect(step1Calls).toBe(0);
      expect(step2Calls).toBe(2);
    });

    it('fails closed when persisted messages.metadata.provenance is absent even if isExternalReadAllowed returns true', async () => {
      let extCalls = 0;
      const ctrl = defaultCtrl(async () => {
        extCalls++;
        return { customerId: 'cust_1', tier: 'pro' };
      });
      const registry = makeExternalRegistry(ctrl);
      const runtime = await registry.resolve({
        userId: ownerId,
        workspaceMode: 'personal',
        phase: 'planning',
      });

      const unapprovedBoundPlan = bindPlanToRuntime(
        {
          kind: 'plan',
          thinking: 'Unapproved ext read without persisted provenance row',
          summary: 'Lookup CRM',
          warnings: [],
          steps: [
            {
              id: 'step_1',
              tool: 'ext.crm.lookup',
              description: 'Lookup CRM',
              args: { email: 'alice@example.com' },
              dependsOn: [],
            },
          ],
        },
        runtime,
        { approvalRequiredStepIds: new Set() },
      );

      // Persist plan directly without creating any assistant plan message carrying metadata.provenance
      const conv = await convRepo.createConversation(ownerId, { workspaceMode: 'personal' });
      const planText = JSON.stringify(unapprovedBoundPlan);
      const planHash = createHash('sha256').update(planText).digest('hex');
      const plan = await planRepo.createPlan({
        convId: conv.id,
        planJson: unapprovedBoundPlan,
        planText,
        planHash,
        expiresAt: new Date(Date.now() + 120_000),
      });

      // Even though isExternalReadAllowed returns true, missing provenance falls back to 'unknown' (fail closed)
      const executionService = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        workspaceRepo,
        pool,
        pluginRegistry: registry,
        enforceReportGrounding: false,
        enforceJiraG2AContainment: false,
        isExternalReadAllowed: () => true,
        adapterFactory: {
          getAdapterForService: async () => ({ execute: async () => ({}) }),
        },
      });

      const res = await executionService.approveAndStart(plan.id, ownerId, { planHash });
      expect(res.success).toBe(false);
      expect(res.status).toBe(409);
      expect(res.error).toMatch(/APPROVAL_POLICY_CHANGED/);
      expect(extCalls).toBe(0);
    });

    it('rejects referencing a skipped upstream step in completedStepIds with UNRESOLVED_EXTERNAL_APPROVAL_ARGS and 0 calls', async () => {
      let extCalls = 0;
      const ctrl = defaultCtrl(async () => {
        extCalls++;
        return { customerId: 'cust_skipped', tier: 'pro' };
      });
      const registry = makeExternalRegistry(ctrl);
      const runtime = await registry.resolve({
        userId: ownerId,
        workspaceMode: 'personal',
        phase: 'planning',
      });

      const steps: PlanStep[] = [
        {
          id: 'step_1',
          tool: 'gmail.search_threads',
          description: 'Search Gmail',
          args: { query: 'renewal' },
          dependsOn: [],
        },
        {
          id: 'step_2',
          tool: 'ext.crm.lookup',
          description: 'Lookup CRM using skipped step_1',
          args: { email: { $ref: 'step_1.output.0.from' } },
          dependsOn: ['step_1'],
        },
      ];
      const boundPlan = bindPlanToRuntime(
        {
          kind: 'plan',
          thinking: 'Ref skipped upstream step',
          summary: 'Lookup CRM',
          warnings: [],
          steps,
        },
        runtime,
        { approvalRequiredStepIds: new Set(['step_2']) },
      );

      const conv = await convRepo.createConversation(ownerId, { workspaceMode: 'personal' });
      const planText = JSON.stringify(boundPlan);
      const planHash = createHash('sha256').update(planText).digest('hex');

      const executionService = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        workspaceRepo,
        pool,
        pluginRegistry: registry,
        enforceReportGrounding: false,
        enforceJiraG2AContainment: false,
        adapterFactory: {
          getAdapterForService: async () => ({ execute: async () => [] }),
        },
      });

      // 1. approveAndStart when step_1 row is 'skipped' -> 409 UNRESOLVED_EXTERNAL_APPROVAL_ARGS
      const planPreSkipped = await planRepo.createPlan({
        convId: conv.id,
        planJson: boundPlan,
        planText,
        planHash,
        expiresAt: new Date(Date.now() + 120_000),
      });
      const r1Approve = await stepRepo.createStep({
        planId: planPreSkipped.id,
        stepId: 'step_1',
        tool: 'gmail.search_threads',
        argsJson: steps[0]!.args,
        requestedBy: ownerId,
      });
      await stepRepo.updateStepStatus(r1Approve.id, 'skipped');

      const approveRes = await executionService.approveAndStart(planPreSkipped.id, ownerId, {
        planHash,
      });
      expect(approveRes.success).toBe(false);
      expect(approveRes.status).toBe(409);
      expect(approveRes.error).toMatch(/UNRESOLVED_EXTERNAL_APPROVAL_ARGS/);
      expect(extCalls).toBe(0);

      // 2. retryStep via restoreController when step_1 is 'skipped' and step_2 is 'failed' -> 409 UNRESOLVED_EXTERNAL_APPROVAL_ARGS
      const planPartialSkipped = await planRepo.createPlan({
        convId: conv.id,
        planJson: boundPlan,
        planText,
        planHash,
        expiresAt: new Date(Date.now() + 120_000),
      });
      expect(await planRepo.approvePlan(planPartialSkipped.id, planHash, ownerId)).toBe(true);
      await planRepo.updatePlanStatus(planPartialSkipped.id, 'partial');
      const r1Recovery = await stepRepo.createStep({
        planId: planPartialSkipped.id,
        stepId: 'step_1',
        tool: 'gmail.search_threads',
        argsJson: steps[0]!.args,
        requestedBy: ownerId,
      });
      await stepRepo.updateStepStatus(r1Recovery.id, 'skipped');
      const r2Recovery = await stepRepo.createStep({
        planId: planPartialSkipped.id,
        stepId: 'step_2',
        tool: 'ext.crm.lookup',
        argsJson: steps[1]!.args,
        requestedBy: ownerId,
      });
      await stepRepo.updateStepStatus(r2Recovery.id, 'failed', null, { message: 'prev err' });

      await expect(
        executionService.retryStep(planPartialSkipped.id, 'step_2', ownerId),
      ).rejects.toThrow(/UNRESOLVED_EXTERNAL_APPROVAL_ARGS/);
      expect(extCalls).toBe(0);
    });

    it('cross-layer parity: omitted external read policy fails closed across Gather, AIPlanner, ChatService, and ExecutionService while shared policy stays consistent on PG16', async () => {
      const extSearchTool: ToolDefinition = {
        name: 'ext.crm.search',
        service: 'external',
        description: 'Search CRM records',
        sideEffect: 'read',
        riskLevel: 'low',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string', minLength: 1 } },
          required: ['query'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: { email: { type: 'string' }, customerId: { type: 'string' } },
          required: ['email', 'customerId'],
        },
      };
      const extGetTool: ToolDefinition = {
        ...extCrmLookupTool,
        name: 'ext.crm.get',
      };
      const extUpdateTool: ToolDefinition = {
        name: 'ext.crm.update',
        service: 'external',
        description: 'Update CRM customer record',
        sideEffect: 'write',
        riskLevel: 'high',
        inputSchema: {
          type: 'object',
          properties: {
            customerId: { type: 'string', minLength: 1 },
            note: { type: 'string', minLength: 1 },
          },
          required: ['customerId', 'note'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
      };

      const executedCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
      const registry = new PluginRegistry();
      registry.register({
        id: 'external',
        kind: 'external',
        displayName: 'External Connectors',
        description: 'Multi-tool CRM connector',
        ui: { category: 'external', iconKey: 'external', connectMode: 'external_connector' },
        resolveRuntime: async () => ({
          pluginId: 'external',
          tools: [extSearchTool, extGetTool, extUpdateTool],
          bindings: {
            [EXT_BINDING_KEY]: {
              pluginId: 'external',
              bindingKey: EXT_BINDING_KEY,
              connectorId: EXT_CONNECTOR_UUID,
              credentialId: 'cred-crm-parity',
              identityVersion: 1,
              endpointOrigin: 'https://crm.example.test',
              authConfigHash: 'a'.repeat(64),
              scopeHash: 'b'.repeat(64),
            },
          },
          toolBindings: {
            'ext.crm.search': EXT_BINDING_KEY,
            'ext.crm.get': EXT_BINDING_KEY,
            'ext.crm.update': EXT_BINDING_KEY,
          },
          approvedDefinitionHashes: {
            'ext.crm.search': '1'.repeat(64),
            'ext.crm.get': '2'.repeat(64),
            'ext.crm.update': '3'.repeat(64),
          },
          createAdapter: async () => ({
            execute: async (tool, args) => {
              executedCalls.push({ tool, args });
              if (tool === 'ext.crm.search') {
                return { customerId: 'cust_alice', email: 'alice@example.com' };
              }
              if (tool === 'ext.crm.get') {
                return { customerId: 'cust_alice', tier: 'enterprise', owner: args.email };
              }
              return { ok: true };
            },
          }),
        }),
      });

      const legacyGather = vi.fn(async () => []);

      // (a) Omitted policy fails closed identically across Gather, AIPlanner, ChatService, and ExecutionService
      const omittedGather = createPluginAwareGatherSearch({
        pluginRegistry: registry,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        legacyGather,
      });
      await expect(
        omittedGather({
          tool: 'ext.crm.search',
          args: { query: 'Acme' },
          actor: { userId: ownerId, workspaceMode: 'personal' },
          provenance: new Set<SourceKind>(['user']),
        }),
      ).rejects.toThrow(/EXTERNAL_GATHER_APPROVAL_REQUIRED/);
      expect(executedCalls).toHaveLength(0);

      // (a.1) Clean user-only ext.crm.get read-only plan with omitted policy -> previewable ['read', true, 'pending'] and executes once approved
      const cleanReadOnlyPlan = {
        kind: 'plan' as const,
        thinking: 'Read CRM customer with concrete email',
        summary: 'Tra cứu khách hàng CRM',
        warnings: [],
        steps: [
          {
            id: 'step_1',
            tool: 'ext.crm.get',
            description: 'Get CRM customer',
            args: { email: 'alice@example.com' },
            dependsOn: [],
          },
        ],
      };
      const omittedReadPlanner = new AIPlanner({
        provider: {
          name: 'scripted-omitted-readonly',
          generatePlan: async () => JSON.stringify(cleanReadOnlyPlan),
        },
        toolCatalog: [extSearchTool, extGetTool, extUpdateTool],
        gatherSearch: omittedGather,
        searchMode: 'regex',
        requireGroundedResources: false,
      });
      const convOmittedRead = await convRepo.createConversation(ownerId, { workspaceMode: 'personal' });
      const omittedReadEvents: string[] = [];
      const omittedChat = new ChatService({
        msgRepo,
        convRepo,
        planRepo,
        workspaceRepo,
        pluginRegistry: registry,
        planner: {
          processMessage: (input) => omittedReadPlanner.processMessage(input),
          routeSchedule: (req) => omittedReadPlanner.routeSchedule(req),
        },
        eventEmitter: { emit: (ev) => omittedReadEvents.push(ev) },
        enforceJiraG2AContainment: false,
      });

      await omittedChat.handleUserMessage({
        conversationId: convOmittedRead.id,
        userId: ownerId,
        content: 'Tra cứu khách hàng alice@example.com trên ext.crm',
      });
      await vi.waitFor(() => {
        expect(omittedReadEvents).toContain('plan_preview');
      });
      expect(omittedReadEvents).not.toContain('error');
      expect(executedCalls).toHaveLength(0);

      const pendingOmittedRead = (await planRepo.getPendingPlan(convOmittedRead.id))!;
      expect([
        pendingOmittedRead.plan_json?.connections?.stepPolicies?.step_1?.sideEffect,
        pendingOmittedRead.plan_json?.connections?.stepPolicies?.step_1?.requiresApproval,
        pendingOmittedRead.status,
      ]).toEqual(['read', true, 'pending']);

      const omittedExec = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        workspaceRepo,
        pool,
        pluginRegistry: registry,
        enforceReportGrounding: false,
        enforceJiraG2AContainment: false,
        adapterFactory: {
          getAdapterForService: async () => {
            throw new Error('Legacy adapterFactory unused');
          },
        },
      });
      const approveOmitted = await omittedExec.approveAndStart(pendingOmittedRead.id, ownerId, {
        planHash: pendingOmittedRead.plan_hash,
      });
      expect(approveOmitted).toMatchObject({ success: true, status: 200 });
      await vi.waitFor(async () => {
        expect((await planRepo.getPlan(pendingOmittedRead.id))?.status).toBe('completed');
      });
      expect(executedCalls).toEqual([{ tool: 'ext.crm.get', args: { email: 'alice@example.com' } }]);

      // (a.2) Clean user-only chained plan (ext.crm.search -> $ref ext.crm.get -> concrete ext.crm.update)
      //       with omitted policy is caught at AIPlanner validatePlan instead of passing planner then refusing in ChatService
      const chainedMixedPlan = {
        kind: 'plan' as const,
        thinking: 'Search CRM, get details via $ref, then update note',
        summary: 'Chained CRM update',
        warnings: [],
        steps: [
          {
            id: 'step_1',
            tool: 'ext.crm.search',
            description: 'Search CRM',
            args: { query: 'Acme' },
            dependsOn: [],
          },
          {
            id: 'step_2',
            tool: 'ext.crm.get',
            description: 'Get CRM customer via $ref',
            args: { email: { $ref: 'step_1.output.email' } },
            dependsOn: ['step_1'],
          },
          {
            id: 'step_3',
            tool: 'ext.crm.update',
            description: 'Update CRM note',
            args: { customerId: 'cust_alice', note: 'VIP' },
            dependsOn: ['step_2'],
          },
        ],
      };
      const omittedChainPrompts: string[] = [];
      let chainAttempt = 0;
      const omittedChainPlanner = new AIPlanner({
        provider: {
          name: 'scripted-omitted-chain',
          generatePlan: async (input) => {
            chainAttempt++;
            omittedChainPrompts.push(input.conversationHistory.at(-1)?.content ?? '');
            if (chainAttempt === 1) return JSON.stringify(chainedMixedPlan);
            return JSON.stringify({
              kind: 'clarification',
              question: 'Vui lòng tra cứu email cụ thể trước khi duyệt.',
              context: 'Cần giá trị cụ thể cho ext.crm.get',
            });
          },
        },
        toolCatalog: [extSearchTool, extGetTool, extUpdateTool],
        gatherSearch: omittedGather,
        searchMode: 'regex',
        requireGroundedResources: false,
      });
      const omittedChainRes = await omittedChainPlanner.processMessage({
        userMessage: 'Tìm rồi tra cứu và cập nhật ext.crm cho Acme',
        memory: new WorkingMemory(),
      });
      expect(omittedChainPrompts).toHaveLength(2);
      expect(omittedChainPrompts[1]).toMatch(/concrete arguments|uncompleted step|preview/i);
      expect(omittedChainRes.kind).toBe('clarification');

      // (b) Shared policy allows clean ['user']-only external reads consistently across ALL layers
      executedCalls.length = 0;
      const sharedPolicy = createDefaultExternalReadPolicy({ pluginRegistry: registry });
      const sharedGather = createPluginAwareGatherSearch({
        pluginRegistry: registry,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        legacyGather,
        externalReadAllowed: sharedPolicy.externalReadAllowed,
      });

      // (b.1) Clean gather read auto-executes once
      let searchGatherCall = 0;
      const cleanGatherPlanner = new AIPlanner({
        provider: {
          name: 'scripted-shared-gather',
          generatePlan: async () => {
            searchGatherCall++;
            if (searchGatherCall === 1) {
              return JSON.stringify({
                kind: 'search',
                thinking: 'Lookup Acme in CRM',
                calls: [{ tool: 'ext.crm.search', args: { query: 'Acme' } }],
              });
            }
            return JSON.stringify({ kind: 'answer', text: 'Found cust_alice.' });
          },
        },
        toolCatalog: [extSearchTool, extGetTool, extUpdateTool],
        gatherSearch: sharedGather,
        searchMode: 'llm',
        readAnswers: true,
        prefetchDirectory: false,
        requireGroundedResources: false,
        isExternalReadAllowed: sharedPolicy.isExternalReadAllowed,
      });
      const gatherAns = await cleanGatherPlanner.processMessage({
        userMessage: 'Tra cứu khách hàng Acme trên ext.crm',
        memory: new WorkingMemory(),
        actor: { userId: ownerId, workspaceMode: 'personal' },
      });
      expect(gatherAns.kind).toBe('answer');
      expect(executedCalls).toEqual([{ tool: 'ext.crm.search', args: { query: 'Acme' } }]);

      // (b.2) Shared policy keeps chained plan (ext.crm.search -> $ref ext.crm.get -> concrete ext.crm.update)
      //       consistent across AIPlanner -> ChatService -> ExecutionService
      executedCalls.length = 0;
      const sharedChainPlanner = new AIPlanner({
        provider: {
          name: 'scripted-shared-chain',
          generatePlan: async () => JSON.stringify(chainedMixedPlan),
        },
        toolCatalog: [extSearchTool, extGetTool, extUpdateTool],
        gatherSearch: sharedGather,
        searchMode: 'regex',
        requireGroundedResources: false,
        isExternalReadAllowed: sharedPolicy.isExternalReadAllowed,
      });
      const convShared = await convRepo.createConversation(ownerId, { workspaceMode: 'personal' });
      const sharedEvents: string[] = [];
      const sharedChat = new ChatService({
        msgRepo,
        convRepo,
        planRepo,
        workspaceRepo,
        pluginRegistry: registry,
        isExternalReadAllowed: sharedPolicy.isExternalReadAllowed,
        planner: {
          processMessage: (input) => sharedChainPlanner.processMessage(input),
          routeSchedule: (req) => sharedChainPlanner.routeSchedule(req),
        },
        eventEmitter: { emit: (ev) => sharedEvents.push(ev) },
        enforceJiraG2AContainment: false,
      });

      await sharedChat.handleUserMessage({
        conversationId: convShared.id,
        userId: ownerId,
        content: 'Tìm rồi tra cứu và cập nhật ext.crm cho Acme',
      });
      await vi.waitFor(() => {
        expect(sharedEvents).toContain('plan_preview');
      });
      expect(sharedEvents).not.toContain('refusal');
      expect(sharedEvents).not.toContain('error');

      const pendingShared = (await planRepo.getPendingPlan(convShared.id))!;
      expect(pendingShared.plan_json?.connections?.stepPolicies?.step_1?.requiresApproval).toBe(false);
      expect(pendingShared.plan_json?.connections?.stepPolicies?.step_2?.requiresApproval).toBe(false);
      expect(pendingShared.plan_json?.connections?.stepPolicies?.step_3?.requiresApproval).toBe(true);

      const sharedExec = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        workspaceRepo,
        pool,
        pluginRegistry: registry,
        isExternalReadAllowed: sharedPolicy.isExternalReadAllowed,
        enforceReportGrounding: false,
        enforceJiraG2AContainment: false,
        adapterFactory: {
          getAdapterForService: async () => {
            throw new Error('Legacy adapterFactory unused');
          },
        },
      });
      const approveShared = await sharedExec.approveAndStart(pendingShared.id, ownerId, {
        planHash: pendingShared.plan_hash,
      });
      expect(approveShared).toMatchObject({ success: true, status: 200 });
      await vi.waitFor(async () => {
        expect((await planRepo.getPlan(pendingShared.id))?.status).toBe('completed');
      });
      expect(executedCalls.map((c) => c.tool)).toEqual([
        'ext.crm.search',
        'ext.crm.get',
        'ext.crm.update',
      ]);
    });
  },
);
