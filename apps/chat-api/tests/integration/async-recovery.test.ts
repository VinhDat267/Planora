import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import request from 'supertest';
import {
  ALL_TOOLS,
  type DiscoveredTool,
  type GenericConnectionBinding,
  type PlanResponse,
  type PlanStep,
  type ServicePlugin,
  type ToolDefinition,
} from '@wap/tool-schemas';
import {
  McpStreamableHttpDriver,
  OpenApiRestDriver,
  SafeHttpClient,
  compileOpenApi,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import { createApp } from '../../src/app.js';
import { generateTokens } from '../../src/auth/jwt.js';
import { ConversationRepo } from '../../src/db/repositories/conversation-repo.js';
import { PlanRepo } from '../../src/db/repositories/plan-repo.js';
import { StepRepo } from '../../src/db/repositories/step-repo.js';
import { UserRepo } from '../../src/db/repositories/user-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { createPluginAwareGatherSearch } from '../../src/services/plugins/gather-dispatch.js';
import {
  PlanBindingError,
  bindPlanToRuntime,
  mergeDisjointRuntimes,
  revalidatePlanBindings,
} from '../../src/services/plugins/plan-binding.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import { reconcileInterruptedExecutions } from '../../src/services/startup-reconciliation.js';
import { createIsolatedTestSchema, type IsolatedTestContext } from '../helpers/jira-test-db.js';
import { startFakeOpenApiServer as startFakeOpenApiServerRaw } from '../../../../scripts/fake-openapi-server.mjs';
import { startFakeMcpServer as startFakeMcpServerRaw } from '../../../../scripts/fake-mcp-server.mjs';

interface FakeOpenApiServer {
  port: number;
  origin: string;
  basePath: string;
  baseUrl: URL;
  stats: {
    readCalls: number;
    writeCalls: number;
    locationRequests: number;
    externalRefRequests: number;
    callsByRoute: Record<string, number>;
  };
  url(path?: string): URL;
  close(): Promise<void>;
}

interface FakeMcpServer {
  port: number;
  origin: string;
  url(path?: string): URL;
  methods: string[];
  readCalls: number;
  writeCalls: number;
  close(): Promise<void>;
}

const startFakeOpenApiServer = startFakeOpenApiServerRaw as (
  options?: Record<string, unknown>,
) => Promise<FakeOpenApiServer>;
const startFakeMcpServer = startFakeMcpServerRaw as (
  options?: Record<string, unknown>,
) => Promise<FakeMcpServer>;

const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

const JWT_SECRET = 'async-recovery-pg16-test-secret-32-bytes';
const CONNECTOR_UUID = '11111111-1111-4111-8111-111111111111';
const BINDING_KEY = `ext:${CONNECTOR_UUID}`;
const MCP_CONNECTOR_UUID = '22222222-2222-4222-8222-222222222222';
const MCP_BINDING_KEY = `ext:${MCP_CONNECTOR_UUID}`;

describe('Task 3D integration: HTTP 202 Accepted, crash recovery & terminalOnlyTools on real PG16 (P1-01, P1-05, R2-06)', () => {
  let ctx: IsolatedTestContext;
  let pool: pg.Pool;
  let userRepo: UserRepo;
  let convRepo: ConversationRepo;
  let planRepo: PlanRepo;
  let stepRepo: StepRepo;
  let workspaceRepo: WorkspaceRepo;
  let ownerId: string;
  let ownerToken: string;
  let workspaceId: string;
  const openApiServers: FakeOpenApiServer[] = [];
  const mcpServers: FakeMcpServer[] = [];
  const httpClients: SafeHttpClient[] = [];

  beforeAll(async () => {
    ctx = await createIsolatedTestSchema({ maxConnections: 8 });
    await ctx.runAllMigrations();
    pool = ctx.pool;
    userRepo = new UserRepo(pool);
    convRepo = new ConversationRepo(pool);
    planRepo = new PlanRepo(pool);
    stepRepo = new StepRepo(pool);
    workspaceRepo = new WorkspaceRepo(pool);

    const owner = await userRepo.createUser({
      email: `async_owner_${randomUUID().slice(0, 8)}@example.test`,
      name: 'Async Owner',
      password: 'Fixture-password',
    });
    await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [owner.id]);
    ownerId = owner.id;
    ownerToken = generateTokens({ ...owner, status: 'active' }, JWT_SECRET).accessToken;
    const ws = await workspaceRepo.create(ownerId, 'Async Recovery Org');
    workspaceId = ws.id;
  });

  afterEach(async () => {
    while (httpClients.length > 0) {
      await httpClients.pop()!.close();
    }
    while (openApiServers.length > 0) {
      await openApiServers.pop()!.close();
    }
    while (mcpServers.length > 0) {
      await mcpServers.pop()!.close();
    }
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  async function buildOpenApiPluginFixture(server: FakeOpenApiServer) {
    const specText = await (await fetch(server.url('/openapi.json'))).text();
    const compiled = compileOpenApi(specText, {
      slug: 'jobs',
      baseUrl: server.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const client = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    httpClients.push(client);
    const driver = new OpenApiRestDriver({
      httpClient: client,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      baseUrl: server.baseUrl,
      tools: compiled.tools,
      credentialProvider: async () => ({
        authType: 'none',
        authConfig: {},
        secret: null,
      }),
    });

    const byName = new Map<string, DiscoveredTool>(
      compiled.tools.map((t) => [t.definition.name, t]),
    );
    const terminalOnly = new Set<string>(
      compiled.tools
        .filter((t) => t.transportSpec.supports202 === true)
        .map((t) => t.definition.name),
    );
    const approvedDefinitionHashes: Record<string, string> = {};
    const toolBindings: Record<string, string> = {};
    for (const tool of compiled.tools) {
      const hash = createHash('sha256').update(tool.definition.name).digest('hex');
      approvedDefinitionHashes[tool.definition.name] = hash;
      toolBindings[tool.definition.name] = BINDING_KEY;
    }

    const registry = new PluginRegistry();
    registry.register({
      id: 'external',
      kind: 'external',
      displayName: 'External Connectors',
      description: 'OpenAPI fixture connector',
      ui: { category: 'external', iconKey: 'external', connectMode: 'external_connector' },
      resolveRuntime: async () => ({
        pluginId: 'external',
        tools: compiled.tools.map((t) => t.definition),
        bindings: {
          [BINDING_KEY]: {
            pluginId: 'external',
            bindingKey: BINDING_KEY,
            connectorId: CONNECTOR_UUID,
            credentialId: 'cred-jobs-none',
            identityVersion: 1,
            endpointOrigin: server.origin,
            authConfigHash: 'a'.repeat(64),
            scopeHash: 'b'.repeat(64),
            definitionHashes: approvedDefinitionHashes,
          },
        },
        toolBindings,
        approvedDefinitionHashes,
        terminalOnlyTools: terminalOnly,
        createAdapter: async () => ({
          execute: async (toolName, args, opts) => {
            const discovered = byName.get(toolName);
            if (!discovered) throw new Error(`Unknown tool ${toolName}`);
            return driver.invoke(discovered, args, opts?.signal ?? new AbortController().signal);
          },
        }),
      }),
    });

    return { registry, compiled, terminalOnly, approvedDefinitionHashes };
  }

  function makeAppForService(service: ExecutionService) {
    return createApp({
      jwtSecret: JWT_SECRET,
      executionService: service,
      workspaceRepo,
      convRepo,
      planRepo,
    });
  }

  async function seedBoundOrgPlan(
    registry: PluginRegistry,
    steps: PlanStep[],
  ) {
    const convId = randomUUID();
    await pool.query(
      `INSERT INTO conversations (id, user_id, status, workspace_id, workspace_mode)
       VALUES ($1, $2, 'chatting', $3, 'organization')`,
      [convId, ownerId, workspaceId],
    );
    const runtime = await registry.resolve({
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId,
      phase: 'planning',
    });
    const bound = bindPlanToRuntime(
      {
        kind: 'plan',
        thinking: 'Execute OpenAPI step',
        summary: 'Run job',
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
    return { convId, plan, runtime };
  }

  it('persists HTTP 202 receipt as unknown + reconciliation_required, preserves stop-only after restart, and returns 409 on retry/skip/continue while stop returns 200', async () => {
    const server = await startFakeOpenApiServer();
    openApiServers.push(server);
    const { registry } = await buildOpenApiPluginFixture(server);

    const { convId, plan } = await seedBoundOrgPlan(registry, [
      {
        id: 'step_1',
        tool: 'ext.jobs.start_async_job',
        description: 'Trigger async job',
        args: { jobKind: 'export' },
        dependsOn: [],
      },
    ]);

    const service1 = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      workspaceRepo,
      pool,
      pluginRegistry: registry,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => {
          throw new Error('Legacy adapterFactory must not be called for external tools');
        },
      },
    });
    const app1 = makeAppForService(service1);

    const approved = await service1.approveAndStart(plan.id, ownerId, {
      planHash: plan.plan_hash,
    });
    expect(approved.success).toBe(true);

    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(plan.id))?.status).toBe('reconciliation_required');
    });

    expect(server.stats.writeCalls).toBe(1);
    expect(server.stats.locationRequests).toBe(0);

    const savedRows = await stepRepo.listSteps(plan.id);
    expect(savedRows).toHaveLength(1);
    expect(savedRows[0]!.status).toBe('unknown');
    expect(savedRows[0]!.output_json).toBeNull();
    expect(savedRows[0]!.error_json).toMatchObject({
      category: 'UNKNOWN',
      retryable: false,
      details: {
        code: 'ACCEPTED_ASYNC',
        deliveryState: 'accepted_async',
        requestSent: true,
        statusCode: 202,
        retryAfter: '5',
      },
    });

    const latestBeforeRestart = await request(app1)
      .get(`/api/conversations/${convId}/executions/latest`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', workspaceId);
    expect(latestBeforeRestart.status).toBe(200);
    expect(latestBeforeRestart.body.recoveryActions).toEqual(['stop']);

    // Simulate process restart + startup reconciliation
    await reconcileInterruptedExecutions(pool);
    const service2 = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      workspaceRepo,
      pool,
      pluginRegistry: registry,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => {
          throw new Error('Legacy adapterFactory must not be called');
        },
      },
    });
    const app2 = makeAppForService(service2);

    const latestAfterRestart = await request(app2)
      .get(`/api/conversations/${convId}/executions/latest`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', workspaceId);
    expect(latestAfterRestart.status).toBe(200);
    expect(latestAfterRestart.body.execution).toEqual({
      status: 'reconciliation_required',
      pausedStepId: 'step_1',
    });
    expect(latestAfterRestart.body.recoveryActions).toEqual(['stop']);

    const retryRes = await request(app2)
      .post(`/api/executions/${plan.id}/steps/step_1/retry`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', workspaceId);
    expect(retryRes.status).toBe(409);
    expect(retryRes.body.code).toBe('ACCEPTED_ASYNC');

    const skipRes = await request(app2)
      .post(`/api/executions/${plan.id}/steps/step_1/skip`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', workspaceId);
    expect(skipRes.status).toBe(409);
    expect(skipRes.body.code).toBe('ACCEPTED_ASYNC');

    const continueRes = await request(app2)
      .post(`/api/executions/${plan.id}/continue`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', workspaceId);
    expect(continueRes.status).toBe(409);
    expect(continueRes.body.code).toBe('ACCEPTED_ASYNC');
    expect(server.stats.writeCalls).toBe(1);

    const stopRes = await request(app2)
      .post(`/api/executions/${plan.id}/stop`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', workspaceId);
    expect(stopRes.status).toBe(200);
    expect(stopRes.body).toEqual({ status: 'stopped' });
    expect((await planRepo.getPlan(plan.id))?.status).toBe('stopped');
    expect((await stepRepo.listSteps(plan.id))[0]!.status).toBe('unknown');
    expect(server.stats.writeCalls).toBe(1);
  });

  it('P1-01 crash before receipt persistence: running ext.jobs.start step reconciled to unknown enforces stop-only (409 on retry/skip/continue, 200 on stop)', async () => {
    const server = await startFakeOpenApiServer();
    openApiServers.push(server);
    const { registry } = await buildOpenApiPluginFixture(server);

    const { convId, plan } = await seedBoundOrgPlan(registry, [
      {
        id: 'step_1',
        tool: 'ext.jobs.start_async_job',
        description: 'Interrupted before receipt',
        args: { jobKind: 'export' },
        dependsOn: [],
      },
    ]);

    expect(await planRepo.approvePlan(plan.id, plan.plan_hash, ownerId)).toBe(true);
    await planRepo.updatePlanStatus(plan.id, 'executing');

    const row = await stepRepo.createStep({
      planId: plan.id,
      stepId: 'step_1',
      tool: 'ext.jobs.start_async_job',
      argsJson: { jobKind: 'export' },
      requestedBy: ownerId,
    });
    await stepRepo.updateStepStatus(row.id, 'running');

    // Crash before HTTP 202 receipt was saved -> reconcileInterruptedExecutions writes generic UNKNOWN error (no ACCEPTED_ASYNC)
    await reconcileInterruptedExecutions(pool);

    const afterReconcile = await stepRepo.listSteps(plan.id);
    expect(afterReconcile[0]!.status).toBe('unknown');
    expect(afterReconcile[0]!.error_json?.details?.code).toBeUndefined();
    expect((await planRepo.getPlan(plan.id))?.status).toBe('reconciliation_required');

    // Note: pluginRegistry IS active and healthy, yet P1-01 still enforces stop-only!
    const recoveredService = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      workspaceRepo,
      pool,
      pluginRegistry: registry,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => {
          throw new Error('Legacy adapterFactory must not be called');
        },
      },
    });
    const app = makeAppForService(recoveredService);

    const snapshot = await recoveredService.getLatestExecutionSnapshot(convId, ownerId);
    expect(snapshot.recoveryActions).toEqual(['stop']);

    const latestRes = await request(app)
      .get(`/api/conversations/${convId}/executions/latest`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', workspaceId);
    expect(latestRes.status).toBe(200);
    expect(latestRes.body.recoveryActions).toEqual(['stop']);

    const retryRes = await request(app)
      .post(`/api/executions/${plan.id}/steps/step_1/retry`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', workspaceId);
    expect(retryRes.status).toBe(409);
    expect(retryRes.body.code).toBe('EXTERNAL_UNKNOWN_STOP_ONLY');

    const skipRes = await request(app)
      .post(`/api/executions/${plan.id}/steps/step_1/skip`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', workspaceId);
    expect(skipRes.status).toBe(409);
    expect(skipRes.body.code).toBe('EXTERNAL_UNKNOWN_STOP_ONLY');

    const continueRes = await request(app)
      .post(`/api/executions/${plan.id}/continue`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', workspaceId);
    expect(continueRes.status).toBe(409);
    expect(continueRes.body.code).toBe('EXTERNAL_UNKNOWN_STOP_ONLY');
    expect(server.stats.writeCalls).toBe(0);
    expect(server.stats.readCalls).toBe(0);

    const stopRes = await request(app)
      .post(`/api/executions/${plan.id}/stop`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', workspaceId);
    expect(stopRes.status).toBe(200);
    expect(stopRes.body).toEqual({ status: 'stopped' });
    expect((await planRepo.getPlan(plan.id))?.status).toBe('stopped');
  });

  it('preserves native unknown recoveryActions === [skip, stop] and allows skip (0 regression)', async () => {
    const conv = await convRepo.createConversation(ownerId);
    const nativeSteps: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'trello.create_card',
        description: 'Native step that went unknown',
        args: { listId: 'l1', title: 'Test card' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'slack.send_message',
        description: 'Follow-up Slack message',
        args: { channel: 'C1', text: 'Continued' },
        dependsOn: ['step_1'],
      },
    ];
    const planJson = { kind: 'plan', steps: nativeSteps, warnings: [] };
    const planText = JSON.stringify(planJson);
    const plan = await planRepo.createPlan({
      convId: conv.id,
      planJson,
      planText,
      planHash: createHash('sha256').update(planText).digest('hex'),
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await planRepo.approvePlan(plan.id, plan.plan_hash, ownerId)).toBe(true);
    await planRepo.updatePlanStatus(plan.id, 'executing');

    const r1 = await stepRepo.createStep({
      planId: plan.id,
      stepId: 'step_1',
      tool: 'trello.create_card',
      argsJson: nativeSteps[0]!.args,
      requestedBy: ownerId,
    });
    await stepRepo.updateStepStatus(r1.id, 'running');
    await stepRepo.createStep({
      planId: plan.id,
      stepId: 'step_2',
      tool: 'slack.send_message',
      argsJson: nativeSteps[1]!.args,
      requestedBy: ownerId,
    });

    await reconcileInterruptedExecutions(pool);

    const dispatched: Array<{ tool: string; args: unknown }> = [];
    const nativeService = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      pool,
      adapterFactory: {
        getAdapterForService: () => ({
          execute: async (tool: string, args: unknown) => {
            dispatched.push({ tool, args });
            return { ok: true };
          },
        }),
      },
    });
    const app = makeAppForService(nativeService);

    const latest = await request(app)
      .get(`/api/conversations/${conv.id}/executions/latest`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(latest.status).toBe(200);
    expect(latest.body.recoveryActions).toEqual(['skip', 'stop']);

    const skipRes = await request(app)
      .post(`/api/executions/${plan.id}/steps/step_1/skip`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(skipRes.status).toBe(200);
    expect(skipRes.body.status).toBe('completed');
    expect(dispatched).toEqual([
      { tool: 'slack.send_message', args: { channel: 'C1', text: 'Continued' } },
    ]);
  });

  it('completes 200, 201, and 204 OpenAPI steps end-to-end on real PostgreSQL 16', async () => {
    const server = await startFakeOpenApiServer();
    openApiServers.push(server);
    const { registry } = await buildOpenApiPluginFixture(server);

    const { plan } = await seedBoundOrgPlan(registry, [
      {
        id: 'step_200',
        tool: 'ext.jobs.list_items',
        description: 'List items (200)',
        args: {},
        dependsOn: [],
      },
      {
        id: 'step_201',
        tool: 'ext.jobs.create_item',
        description: 'Create item (201)',
        args: { name: 'Item A' },
        dependsOn: ['step_200'],
      },
      {
        id: 'step_204',
        tool: 'ext.jobs.delete_item',
        description: 'Delete item (204)',
        args: { id: { $ref: 'step_201.output.data.id' } },
        dependsOn: ['step_201'],
      },
    ]);

    const service = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      workspaceRepo,
      pool,
      pluginRegistry: registry,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => {
          throw new Error('Legacy adapterFactory must not be called');
        },
      },
    });
    const approved = await service.approveAndStart(plan.id, ownerId, { planHash: plan.plan_hash });
    expect(approved.success).toBe(true);

    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(plan.id))?.status).toBe('completed');
    });

    const rows = await stepRepo.listSteps(plan.id);
    expect(rows.map((r) => r.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    expect(rows.find((r) => r.step_id === 'step_204')?.output_json).toEqual({
      statusCode: 204,
      deliveryState: 'completed',
      data: null,
    });
  });

  it('preserves terminalOnlyTools through PluginRegistry + mergeDisjointRuntimes, enforces validateAsyncOrder in plan-binding, and halts REST 202 in gather-dispatch (distinct from MCP 202 ACK)', async () => {
    const openApiServer = await startFakeOpenApiServer();
    openApiServers.push(openApiServer);
    const { registry, compiled } = await buildOpenApiPluginFixture(openApiServer);

    const slackTool = ALL_TOOLS.find((t) => t.name === 'slack.send_message')!;
    const slackLegacyAsyncTool: ToolDefinition = {
      ...slackTool,
      name: 'slack.legacy_never_used',
      description: 'Legacy async fixture tool',
    };
    const legacySlackPlugin: ServicePlugin = {
      id: 'slack',
      kind: 'legacy_bridge',
      displayName: 'Slack',
      description: 'Legacy bridge slack',
      ui: { category: 'messaging', iconKey: 'slack', connectMode: 'oauth2' },
      resolveRuntime: async () => ({
        pluginId: 'slack',
        tools: [slackTool, slackLegacyAsyncTool],
        bindings: {
          'native:slack': {
            pluginId: 'slack',
            bindingKey: 'native:slack',
            credentialId: 'cred-slack-1',
            identityVersion: 1,
          },
        },
        toolBindings: {
          'slack.send_message': 'native:slack',
          'slack.legacy_never_used': 'native:slack',
        },
        terminalOnlyTools: ['slack.legacy_never_used'],
        createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
      }),
    };
    registry.register(legacySlackPlugin);

    const extResolution = await registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId, phase: 'planning' },
      { kinds: new Set(['external']) },
    );
    const legacyResolution = await registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId, phase: 'planning' },
      { kinds: new Set(['legacy_bridge']) },
    );

    expect(extResolution.runtime.terminalOnlyTools.has('ext.jobs.start_async_job')).toBe(true);
    expect(legacyResolution.runtime.terminalOnlyTools.has('slack.legacy_never_used')).toBe(true);

    const merged = mergeDisjointRuntimes(extResolution.runtime, legacyResolution.runtime);
    expect(merged.terminalOnlyTools.has('ext.jobs.start_async_job')).toBe(true);
    expect(merged.terminalOnlyTools.has('slack.legacy_never_used')).toBe(true);

    // bindPlanToRuntime rejects post-202 step
    const invalidPostAsyncPlan: PlanResponse = {
      kind: 'plan',
      thinking: 'Invalid post-202 Slack',
      summary: 'Invalid plan',
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'ext.jobs.start_async_job',
          description: 'Async job',
          args: { jobKind: 'export' },
          dependsOn: [],
        },
        {
          id: 'step_2',
          tool: 'slack.send_message',
          description: 'Follow-up notification',
          args: { channel: 'C1', text: 'Done' },
          dependsOn: ['step_1'],
        },
      ],
    };
    expect(() => bindPlanToRuntime(invalidPostAsyncPlan, merged)).toThrow(PlanBindingError);

    // revalidatePlanBindings (approve defense-in-depth) also rejects if a plan has post-202 step
    const withoutAsyncRuntime = {
      ...merged,
      terminalOnlyTools: new Set<string>(),
    };
    const forgedWithoutCheck = bindPlanToRuntime(invalidPostAsyncPlan, withoutAsyncRuntime);
    const approvalRevalidation = revalidatePlanBindings(forgedWithoutCheck, merged);
    expect(approvalRevalidation.valid).toBe(false);

    // HTTP POST /api/plans/:id/approve must return 409 + ASYNC_TERMINAL_ORDER_VIOLATION with 0 dispatches
    const convIdForApprove = randomUUID();
    await pool.query(
      `INSERT INTO conversations (id, user_id, status, workspace_id, workspace_mode)
       VALUES ($1, $2, 'chatting', $3, 'organization')`,
      [convIdForApprove, ownerId, workspaceId],
    );
    const forgedPlanText = JSON.stringify(forgedWithoutCheck);
    const forgedPlanHash = createHash('sha256').update(forgedPlanText).digest('hex');
    const forgedPlan = await planRepo.createPlan({
      convId: convIdForApprove,
      planJson: forgedWithoutCheck,
      planText: forgedPlanText,
      planHash: forgedPlanHash,
      expiresAt: new Date(Date.now() + 120_000),
    });
    const approveService = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      workspaceRepo,
      pool,
      pluginRegistry: registry,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => {
          throw new Error('Legacy adapterFactory must not be called');
        },
      },
    });
    const approveApp = makeAppForService(approveService);
    const approveRes = await request(approveApp)
      .post(`/api/plans/${forgedPlan.id}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', workspaceId)
      .send({ planHash: forgedPlanHash });
    expect(approveRes.status).toBe(409);
    expect(approveRes.body).toMatchObject({
      success: false,
      status: 409,
      code: 'ASYNC_TERMINAL_ORDER_VIOLATION',
    });
    expect(openApiServer.stats.writeCalls).toBe(0);
    expect(openApiServer.stats.readCalls).toBe(0);
    expect((await planRepo.getPlan(forgedPlan.id))?.status).toBe('pending');

    // gather-dispatch halts cleanly on REST 202 when an external read operation returns HTTP 202
    const rest202ReadServer = await startFakeOpenApiServer({
      spec: {
        openapi: '3.0.3',
        info: { title: 'Async Read Fixture', version: '1.0.0' },
        paths: {
          '/reports/export': {
            get: {
              operationId: 'readAsyncExport',
              responses: { 202: { description: 'Accepted' }, 200: { description: 'OK' } },
            },
          },
        },
      },
      onRequest: ({
        method,
        routePath,
        res,
      }: {
        method: string;
        routePath: string;
        res: {
          writeHead: (status: number, headers: Record<string, string>) => void;
          end: (body?: string) => void;
        };
      }) => {
        if (method === 'GET' && routePath === '/reports/export') {
          res.writeHead(202, {
            'Content-Type': 'application/json',
            Location: '/jobs/read-202',
            'Retry-After': '3',
          });
          res.end(JSON.stringify({ accepted: true }));
          return true;
        }
        return false;
      },
    });
    openApiServers.push(rest202ReadServer);

    const readSpecText = await (await fetch(rest202ReadServer.url('/openapi.json'))).text();
    const compiledRead = compileOpenApi(readSpecText, {
      slug: 'reports',
      baseUrl: rest202ReadServer.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const readTool = compiledRead.tools[0]!;
    expect(readTool.definition.sideEffect).toBe('read');

    const restClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    httpClients.push(restClient);
    const restDriver = new OpenApiRestDriver({
      httpClient: restClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      baseUrl: rest202ReadServer.baseUrl,
      tools: compiledRead.tools,
      credentialProvider: async () => ({ authType: 'none', authConfig: {}, secret: null }),
    });

    const mcpServer = await startFakeMcpServer({ notificationsInitializedStatus: 202 });
    mcpServers.push(mcpServer);
    const mcpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    httpClients.push(mcpClient);
    const mcpDriver = new McpStreamableHttpDriver({
      slug: 'crm',
      httpClient: mcpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      endpointUrl: mcpServer.url('/mcp'),
      connectorId: MCP_CONNECTOR_UUID,
      actorUserId: ownerId,
      workspaceKey: `org:${workspaceId}`,
      credentialId: 'cred-mcp-none',
      identityVersion: 1,
      authConfigHash: 'c'.repeat(64),
      authConfigVersion: 1,
      credentialProvider: async () => ({ authType: 'none', authConfig: {}, secret: null }),
    });
    const mcpDiscovery = await mcpDriver.discover(new AbortController().signal);
    const mcpLookupRaw = mcpDiscovery.tools.find((t) => t.toolKey === 'lookup_contact')!;
    const mcpLookupTool: DiscoveredTool = {
      ...mcpLookupRaw,
      definition: {
        ...mcpLookupRaw.definition,
        name: 'ext.crm.lookup_contact',
        service: 'ext.crm',
        sideEffect: 'read',
        riskLevel: 'low',
      },
    };

    const gatherRegistry = new PluginRegistry();
    gatherRegistry.register({
      id: 'external',
      kind: 'external',
      displayName: 'External Connectors',
      description: 'Gather REST 202 vs MCP 202 ACK fixture',
      ui: { category: 'external', iconKey: 'external', connectMode: 'external_connector' },
      resolveRuntime: async () => {
        const readHash = createHash('sha256').update(readTool.definition.name).digest('hex');
        const mcpHash = createHash('sha256').update(mcpLookupTool.definition.name).digest('hex');
        return {
          pluginId: 'external',
          tools: [readTool.definition, mcpLookupTool.definition],
          bindings: {
            [BINDING_KEY]: {
              pluginId: 'external',
              bindingKey: BINDING_KEY,
              connectorId: CONNECTOR_UUID,
              credentialId: 'cred-reports',
              identityVersion: 1,
              endpointOrigin: rest202ReadServer.origin,
              authConfigHash: 'a'.repeat(64),
              scopeHash: 'b'.repeat(64),
              definitionHashes: { [readTool.definition.name]: readHash },
            },
            [MCP_BINDING_KEY]: {
              pluginId: 'external',
              bindingKey: MCP_BINDING_KEY,
              connectorId: MCP_CONNECTOR_UUID,
              credentialId: 'cred-mcp',
              identityVersion: 1,
              endpointOrigin: mcpServer.origin,
              authConfigHash: 'c'.repeat(64),
              scopeHash: 'd'.repeat(64),
              definitionHashes: { [mcpLookupTool.definition.name]: mcpHash },
            },
          },
          toolBindings: {
            [readTool.definition.name]: BINDING_KEY,
            [mcpLookupTool.definition.name]: MCP_BINDING_KEY,
          },
          approvedDefinitionHashes: {
            [readTool.definition.name]: readHash,
            [mcpLookupTool.definition.name]: mcpHash,
          },
          createAdapter: async (bKey) => ({
            execute: async (_toolName, args, opts) => {
              const sig = opts?.signal ?? new AbortController().signal;
              if (bKey === BINDING_KEY) {
                return restDriver.invoke(readTool, args, sig);
              }
              return mcpDriver.invoke(mcpLookupTool, args, sig);
            },
          }),
        };
      },
    });

    const gatherSearch = createPluginAwareGatherSearch({
      pluginRegistry: gatherRegistry,
      runtimeMode: 'sandbox',
      externalReadAllowed: () => true,
      legacyGather: async () => {
        throw new Error('legacyGather must not be called for ext.*');
      },
    });

    await expect(
      gatherSearch({
        tool: readTool.definition.name,
        args: {},
        actor: { userId: ownerId, workspaceId, workspaceMode: 'organization' },
        provenance: new Set(['user']),
      }),
    ).rejects.toMatchObject({ code: 'ACCEPTED_ASYNC' });
    expect(rest202ReadServer.stats.locationRequests).toBe(0);

    // MCP notifications/initialized HTTP 202 ACK does NOT trip ACCEPTED_ASYNC; tools/call succeeds
    const mcpResult = await gatherSearch({
      tool: mcpLookupTool.definition.name,
      args: { email: 'alice@example.test' },
      actor: { userId: ownerId, workspaceId, workspaceMode: 'organization' },
      provenance: new Set(['user']),
    });
    expect(mcpServer.methods).toContain('notifications/initialized');
    expect(mcpServer.readCalls).toBe(1);
    expect(mcpResult).toMatchObject({ isError: false });
  });

  it('Minor #7: startup reconciliation flags plans with top-level error_json.deliveryState === accepted_async as reconciliation_required', async () => {
    const conv = await convRepo.createConversation(ownerId);
    const planJson = {
      kind: 'plan',
      thinking: 'Top-level deliveryState test',
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'ext.jobs.start_async_job',
          description: 'Async job',
          args: {},
          dependsOn: [],
        },
      ],
    };
    const planText = JSON.stringify(planJson);
    const plan = await planRepo.createPlan({
      convId: conv.id,
      planJson,
      planText,
      planHash: createHash('sha256').update(planText).digest('hex'),
      expiresAt: new Date(Date.now() + 60_000),
    });
    await planRepo.updatePlanStatus(plan.id, 'partial');
    const row = await stepRepo.createStep({
      planId: plan.id,
      stepId: 'step_1',
      tool: 'ext.jobs.start_async_job',
      argsJson: {},
      requestedBy: ownerId,
    });
    await stepRepo.updateStepStatus(row.id, 'failed', undefined, {
      category: 'UNKNOWN',
      deliveryState: 'accepted_async',
      message: 'Accepted async top-level receipt',
    });

    await reconcileInterruptedExecutions(pool);
    expect((await planRepo.getPlan(plan.id))?.status).toBe('reconciliation_required');
  });
});
