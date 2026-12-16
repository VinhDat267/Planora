import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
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
import { bindPlanToRuntime } from '../../src/services/plugins/plan-binding.js';

const JWT_SECRET = 'plan-hash-approval-integration-secret-32chars';
const CONNECTOR_UUID = '11111111-1111-4111-8111-111111111111';
const BINDING_KEY = `ext:${CONNECTOR_UUID}`;

const billingRefundTool: ToolDefinition = {
  name: 'ext.billing.refund',
  service: 'external',
  description: 'Issue refund via external billing connector',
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

function makeExternalRegistry(onExecute: (tool: string, args: any) => Promise<any>): PluginRegistry {
  const registry = new PluginRegistry();
  const plugin: ServicePlugin = {
    id: 'external',
    kind: 'external',
    displayName: 'External Connectors',
    description: 'External billing connector',
    ui: { category: 'external', iconKey: 'external', connectMode: 'external_connector' },
    resolveRuntime: async () => ({
      pluginId: 'external',
      tools: [billingRefundTool],
      bindings: {
        [BINDING_KEY]: {
          pluginId: 'external',
          bindingKey: BINDING_KEY,
          connectorId: CONNECTOR_UUID,
          credentialId: 'cred-ext-1',
          identityVersion: 1,
          endpointOrigin: 'https://billing.example.test',
          authConfigHash: 'a'.repeat(64),
          scopeHash: 'b'.repeat(64),
        } satisfies GenericConnectionBinding,
      },
      toolBindings: { 'ext.billing.refund': BINDING_KEY },
      approvedDefinitionHashes: { 'ext.billing.refund': 'c'.repeat(64) },
      createAdapter: async () => ({
        execute: async (tool, args) => onExecute(tool, args),
      }),
    }),
  };
  registry.register(plugin);
  return registry;
}

describe('Task 1D integration: end-to-end planHash preview -> approve -> PG16 DB CAS', () => {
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

    ownerId = await createSyntheticUser(pool, 'PlanHash Owner', 'planhash_1d');
    const userRow = (await userRepo.findById(ownerId))!;
    const { sessionId } = await sessionRepo.create(ownerId, 'planhash-test-agent');
    ownerToken = generateAccessToken(
      { id: ownerId, email: userRow.email, name: userRow.name, role: 'member', status: 'active' },
      JWT_SECRET,
      sessionId,
    ).accessToken;
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  function buildLegacyPlan(summary = 'Send status update'): PlanResponse {
    return {
      kind: 'plan',
      thinking: 'Legacy workflow',
      summary,
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'trello.create_card',
          description: 'Create card',
          args: { listId: 'list_1', title: summary },
          dependsOn: [],
        },
      ],
    };
  }

  async function seedConversation(mode: 'personal' | 'organization' = 'personal', workspaceId?: string) {
    const convId = randomUUID();
    await pool.query(
      `INSERT INTO conversations (id, user_id, status, workspace_id, workspace_mode)
       VALUES ($1, $2, 'chatting', $3, $4)`,
      [convId, ownerId, workspaceId ?? null, mode],
    );
    return convId;
  }

  async function seedPlan(options: {
    convId: string;
    planJson: PlanResponse;
    expiresAt?: Date;
  }) {
    const planText = JSON.stringify(options.planJson);
    const planHash = createHash('sha256').update(planText).digest('hex');
    const plan = await planRepo.createPlan({
      convId: options.convId,
      planJson: options.planJson,
      planText,
      planHash,
      expiresAt: options.expiresAt ?? new Date(Date.now() + 120_000),
    });
    return { plan, planHash, planText };
  }

  function buildAppForMode(
    runtimeMode: 'sandbox' | 'live',
    options?: {
      pluginRegistry?: PluginRegistry;
      onAdapterExecute?: (tool: string, args: any) => Promise<any>;
      chatService?: ChatService;
    },
  ) {
    const executionService = new ExecutionService({
      runtimeMode,
      planRepo,
      stepRepo,
      convRepo,
      workspaceRepo,
      pool,
      pluginRegistry: options?.pluginRegistry,
      enforceReportGrounding: false,
      enforceJiraG2AContainment: false,
      adapterFactory: {
        getAdapterForService: async () => ({
          execute: async (tool: string, args: any) =>
            options?.onAdapterExecute ? options.onAdapterExecute(tool, args) : { ok: true },
        }),
      },
    });
    const chatService =
      options?.chatService ??
      ({
        handleUserMessage: vi.fn(),
      } as unknown as ChatService);

    return {
      executionService,
      app: createApp({
        jwtSecret: JWT_SECRET,
        runtimeMode,
        userRepo,
        sessionRepo,
        convRepo,
        msgRepo,
        planRepo,
        workspaceRepo,
        chatService,
        executionService,
      }),
    };
  }

  it('propagates planHash from ChatService preview -> SSE plan_preview, message metadata, and GET /plans/active', async () => {
    const convId = await seedConversation('personal');
    const emitted: Array<{ event: string; payload: any }> = [];
    const expectedPlan = buildLegacyPlan('Propagate planHash');

    const chatService = new ChatService({
      msgRepo,
      convRepo,
      planRepo,
      workspaceRepo,
      planner: {
        processMessage: async () => expectedPlan,
      } as any,
      eventEmitter: {
        emit: (event, payload) => {
          emitted.push({ event, payload });
        },
      },
      enforceJiraG2AContainment: false,
    });

    await chatService.handleUserMessage({
      conversationId: convId,
      userId: ownerId,
      content: 'Create card',
    });

    await vi.waitFor(() => {
      expect(emitted.some((e) => e.event === 'plan_preview')).toBe(true);
    });

    const previewEvent = emitted.find((e) => e.event === 'plan_preview')!;
    const dbPlan = (await planRepo.getPendingPlan(convId))!;
    expect(dbPlan).toBeTruthy();
    expect(dbPlan.plan_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(previewEvent.payload.planId).toBe(dbPlan.id);
    expect(previewEvent.payload.planHash).toBe(dbPlan.plan_hash);

    const savedMessages = await msgRepo.listMessages(convId);
    const planMessage = savedMessages.find((m) => m.metadata?.type === 'plan');
    expect(planMessage?.metadata?.planId).toBe(dbPlan.id);
    expect(planMessage?.metadata?.planHash).toBe(dbPlan.plan_hash);

    const { app } = buildAppForMode('live', { chatService });
    const activeRes = await request(app)
      .get(`/api/conversations/${convId}/plans/active`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(activeRes.status).toBe(200);
    expect(activeRes.body.id).toBe(dbPlan.id);
    expect(activeRes.body.planHash).toBe(dbPlan.plan_hash);
  });

  it('rejects non-string or blank/whitespace planHash with 400 PLAN_HASH_INVALID before execution', async () => {
    const convId = await seedConversation('personal');
    const { plan } = await seedPlan({ convId, planJson: buildLegacyPlan('Invalid body hash') });
    const executeSpy = vi.fn().mockResolvedValue({ id: 'card_1' });
    const { app } = buildAppForMode('live', { onAdapterExecute: executeSpy });

    for (const invalidBody of [
      { planHash: 12345 },
      { planHash: true },
      { planHash: null },
      { planHash: ['abc'] },
      { planHash: { value: 'abc' } },
      { planHash: '' },
      { planHash: '   \t\n  ' },
    ]) {
      const res = await request(app)
        .post(`/api/plans/${plan.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .send(invalidBody);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('PLAN_HASH_INVALID');
    }

    expect((await planRepo.getPlan(plan.id))?.status).toBe('pending');
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('rejects omitted planHash with 400 PLAN_HASH_REQUIRED in live mode AND on plugin-bound sandbox plans, while allowing omitted planHash on legacy sandbox plans', async () => {
    // 1. Live mode legacy plan without planHash -> 400 PLAN_HASH_REQUIRED
    const liveConvId = await seedConversation('personal');
    const { plan: livePlan } = await seedPlan({ convId: liveConvId, planJson: buildLegacyPlan('Live legacy') });
    const liveExecSpy = vi.fn().mockResolvedValue({ ok: true });
    const { app: liveApp } = buildAppForMode('live', { onAdapterExecute: liveExecSpy });

    const liveRes = await request(liveApp)
      .post(`/api/plans/${livePlan.id}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    expect(liveRes.status).toBe(400);
    expect(liveRes.body.code).toBe('PLAN_HASH_REQUIRED');
    expect((await planRepo.getPlan(livePlan.id))?.status).toBe('pending');
    expect(liveExecSpy).not.toHaveBeenCalled();

    // 2. Sandbox mode plugin-bound plan without planHash -> 400 PLAN_HASH_REQUIRED
    const ws = await workspaceRepo.create(ownerId, 'PlanHash Org');
    const boundConvId = await seedConversation('organization', ws.id);
    const extExecSpy = vi.fn().mockResolvedValue({ refundId: 'ref_1' });
    const registry = makeExternalRegistry(extExecSpy);
    const runtime = await registry.resolve({
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: ws.id,
      phase: 'planning',
    });
    const boundSteps: PlanStep[] = [
      {
        id: 'step_refund',
        tool: 'ext.billing.refund',
        description: 'Refund invoice',
        args: { invoiceId: 'inv_1', amount: 10 },
        dependsOn: [],
      },
    ];
    const boundPlanJson = bindPlanToRuntime(
      {
        kind: 'plan',
        thinking: 'Ext workflow',
        summary: 'Refund invoice',
        warnings: [],
        steps: boundSteps,
      },
      runtime,
    );
    const { plan: boundPlan } = await seedPlan({ convId: boundConvId, planJson: boundPlanJson });
    const { app: sandboxPluginApp } = buildAppForMode('sandbox', { pluginRegistry: registry });

    const boundMissingRes = await request(sandboxPluginApp)
      .post(`/api/plans/${boundPlan.id}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', ws.id)
      .send({});
    expect(boundMissingRes.status).toBe(400);
    expect(boundMissingRes.body.code).toBe('PLAN_HASH_REQUIRED');
    expect((await planRepo.getPlan(boundPlan.id))?.status).toBe('pending');
    expect(extExecSpy).not.toHaveBeenCalled();

    // 3. Sandbox mode legacy plan (no bindings/ext) without planHash -> 200 backward compatibility
    const legacySandboxConv = await seedConversation('personal');
    const { plan: legacySandboxPlan } = await seedPlan({
      convId: legacySandboxConv,
      planJson: buildLegacyPlan('Legacy sandbox ok'),
    });
    const sandboxExecSpy = vi.fn().mockResolvedValue({ id: 'card_legacy' });
    const { app: sandboxLegacyApp } = buildAppForMode('sandbox', { onAdapterExecute: sandboxExecSpy });

    const legacyRes = await request(sandboxLegacyApp)
      .post(`/api/plans/${legacySandboxPlan.id}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({});
    expect(legacyRes.status).toBe(200);
    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(legacySandboxPlan.id))?.status).toBe('completed');
    });
    expect(sandboxExecSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects wrong or non-hex planHash with 409 PLAN_HASH_MISMATCH in BOTH sandbox and live modes', async () => {
    const convSandbox = await seedConversation('personal');
    const { plan: sandboxPlan, planHash: sandboxHash } = await seedPlan({
      convId: convSandbox,
      planJson: buildLegacyPlan('Mismatch sandbox'),
    });
    const convLive = await seedConversation('personal');
    const { plan: livePlan, planHash: liveHash } = await seedPlan({
      convId: convLive,
      planJson: buildLegacyPlan('Mismatch live'),
    });

    const executeSpy = vi.fn().mockResolvedValue({ ok: true });
    const { app: sandboxApp } = buildAppForMode('sandbox', { onAdapterExecute: executeSpy });
    const { app: liveApp } = buildAppForMode('live', { onAdapterExecute: executeSpy });

    const flipLastChar = (h: string) => h.slice(0, 63) + (h.endsWith('0') ? '1' : '0');

    for (const [label, app, planId, badHashes] of [
      ['sandbox', sandboxApp, sandboxPlan.id, [flipLastChar(sandboxHash), 'not-a-sha256', sandboxHash.toUpperCase(), 'a'.repeat(63)]],
      ['live', liveApp, livePlan.id, [flipLastChar(liveHash), 'not-a-sha256', liveHash.toUpperCase(), 'b'.repeat(65)]],
    ] as const) {
      for (const badHash of badHashes) {
        const res = await request(app)
          .post(`/api/plans/${planId}/approve`)
          .set('Authorization', `Bearer ${ownerToken}`)
          .send({ planHash: badHash });
        expect(res.status, `${label} bad hash ${badHash}`).toBe(409);
        expect(res.body.code).toBe('PLAN_HASH_MISMATCH');
      }
      expect((await planRepo.getPlan(planId))?.status).toBe('pending');
    }

    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('rejects tampered plan_text with 409 even when matching planHash is supplied, and rejects expired plans with 410 first', async () => {
    const convId = await seedConversation('personal');
    const { plan, planHash } = await seedPlan({
      convId,
      planJson: buildLegacyPlan('Tamper test'),
    });
    await pool.query(`UPDATE plans SET plan_text = $2 WHERE id = $1`, [
      plan.id,
      JSON.stringify(buildLegacyPlan('Tampered summary!')),
    ]);

    const executeSpy = vi.fn().mockResolvedValue({ ok: true });
    const { app } = buildAppForMode('live', { onAdapterExecute: executeSpy });

    const tamperedRes = await request(app)
      .post(`/api/plans/${plan.id}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ planHash });
    expect(tamperedRes.status).toBe(409);
    expect((await planRepo.getPlan(plan.id))?.status).toBe('pending');

    // Expired plan check (410) runs before planHash check
    const expConvId = await seedConversation('personal');
    const { plan: expPlan } = await seedPlan({
      convId: expConvId,
      planJson: buildLegacyPlan('Expired test'),
      expiresAt: new Date(Date.now() - 60_000),
    });
    const expRes = await request(app)
      .post(`/api/plans/${expPlan.id}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ planHash: '0'.repeat(64) });
    expect(expRes.status).toBe(410);
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('approves with 200 on valid planHash and enforces atomic PG16 DB CAS under concurrent approval race', async () => {
    const ws = await workspaceRepo.create(ownerId, 'Race Org');
    const convId = await seedConversation('organization', ws.id);
    let dispatches = 0;
    const registry = makeExternalRegistry(async () => {
      dispatches++;
      return { refundId: 'ref_race_1' };
    });
    const runtime = await registry.resolve({
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: ws.id,
      phase: 'planning',
    });
    const boundPlanJson = bindPlanToRuntime(
      {
        kind: 'plan',
        thinking: 'Concurrent approval race',
        summary: 'Refund once',
        warnings: [],
        steps: [
          {
            id: 'step_refund',
            tool: 'ext.billing.refund',
            description: 'Refund invoice',
            args: { invoiceId: 'inv_race', amount: 50 },
            dependsOn: [],
          },
        ],
      },
      runtime,
    );
    const { plan, planHash } = await seedPlan({ convId, planJson: boundPlanJson });
    const { app } = buildAppForMode('live', { pluginRegistry: registry });

    // Confirm preview endpoint exposes exact planHash
    const previewRes = await request(app)
      .get(`/api/conversations/${convId}/plans/active`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', ws.id);
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.planHash).toBe(planHash);

    // Concurrent approvals with valid planHash -> exactly 1 wins (200), others lose CAS (409)
    const responses = await Promise.all([
      request(app)
        .post(`/api/plans/${plan.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Workspace-Id', ws.id)
        .send({ planHash: previewRes.body.planHash }),
      request(app)
        .post(`/api/plans/${plan.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Workspace-Id', ws.id)
        .send({ planHash: previewRes.body.planHash }),
      request(app)
        .post(`/api/plans/${plan.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Workspace-Id', ws.id)
        .send({ planHash: previewRes.body.planHash }),
    ]);

    expect(responses.map((r) => r.status).sort()).toEqual([200, 409, 409]);

    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(plan.id))?.status).toBe('completed');
    });
    expect(dispatches).toBe(1);

    // Direct PlanRepo.approvePlan CAS rejects wrong expectedHash
    const conv2 = await seedConversation('personal');
    const { plan: plan2, planHash: hash2 } = await seedPlan({
      convId: conv2,
      planJson: buildLegacyPlan('Direct CAS'),
    });
    expect(await planRepo.approvePlan(plan2.id, '0'.repeat(64), ownerId)).toBe(false);
    expect((await planRepo.getPlan(plan2.id))?.status).toBe('pending');
    const casRace = await Promise.all([
      planRepo.approvePlan(plan2.id, hash2, ownerId),
      planRepo.approvePlan(plan2.id, hash2, ownerId),
    ]);
    expect(casRace.filter(Boolean)).toHaveLength(1);
    expect((await planRepo.getPlan(plan2.id))?.status).toBe('approved');
  });
});
