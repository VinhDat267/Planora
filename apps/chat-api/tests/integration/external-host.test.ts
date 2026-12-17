import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SLACK_TOOLS,
  type PlannerResponse,
  type ToolDefinition,
} from '@wap/tool-schemas';
import {
  GlobalRateLimiter,
  McpSessionManager,
  SafeHttpClient,
  compileOpenApi,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import { AIPlanner, type LLMProvider, type SourceKind } from '@wap/planner';
import { runtimeToolCatalogWithMetadata } from '../../src/config/gmail-tools-runtime.js';
import { ConversationRepo } from '../../src/db/repositories/conversation-repo.js';
import { ExternalConnectorRepo } from '../../src/db/repositories/external-connector-repo.js';
import { MessageRepo } from '../../src/db/repositories/message-repo.js';
import { PlanRepo } from '../../src/db/repositories/plan-repo.js';
import { StepRepo } from '../../src/db/repositories/step-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { ChatService } from '../../src/services/chat-service.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { ExternalCredentialVault } from '../../src/services/external/credentials.js';
import { ExternalConnectorHost } from '../../src/services/external/host.js';
import type { ConnectorActor } from '../../src/services/external/policy.js';
import { createDefaultExternalReadPolicy, createPluginAwareGatherSearch } from '../../src/services/plugins/gather-dispatch.js';
import { createPluginRegistry } from '../../src/services/plugins/register.js';
import { getToolCatalogFor } from '../../src/services/registered-services.js';
import { createIsolatedTestSchema, createSyntheticUser, type IsolatedTestContext } from '../helpers/jira-test-db.js';
import { startFakeMcpServer } from '../../../../scripts/fake-mcp-server.mjs';
import { startFakeOpenApiServer } from '../../../../scripts/fake-openapi-server.mjs';

const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

describe.skipIf(!process.env.DATABASE_URL)(
  'Task 3E PG16 integration: ExternalConnectorHost end-to-end (P1-04, P1-05, drift, 2-connector execution)',
  () => {
    let ctx: IsolatedTestContext;
    let db: pg.Pool;
    let convRepo: ConversationRepo;
    let msgRepo: MessageRepo;
    let planRepo: PlanRepo;
    let stepRepo: StepRepo;
    let workspaceRepo: WorkspaceRepo;
    let connectorRepo: ExternalConnectorRepo;
    let vault: ExternalCredentialVault;
    const cleanups: Array<() => Promise<void>> = [];

    beforeAll(async () => {
      ctx = await createIsolatedTestSchema({ maxConnections: 10 });
      await ctx.runAllMigrations();
      db = ctx.pool;
      convRepo = new ConversationRepo(db);
      msgRepo = new MessageRepo(db);
      planRepo = new PlanRepo(db);
      stepRepo = new StepRepo(db);
      workspaceRepo = new WorkspaceRepo(db);
      connectorRepo = new ExternalConnectorRepo(db, {
        encryptionKey: ENCRYPTION_KEY,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      vault = new ExternalCredentialVault(db, ENCRYPTION_KEY);
    }, 60_000);

    afterAll(async () => {
      await ctx?.cleanup();
    }, 30_000);

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()!();
      }
    });

    beforeEach(async () => {
      await db.query(
        'TRUNCATE external_connector_audit_log, external_connector_credentials, external_connector_tools, external_connectors, execution_steps, plans, messages, conversations, workspace_members, workspaces, users CASCADE',
      );
    });

    it('runs end-to-end 2-connector MCP + OpenAPI plan, P1-04 legacy fail-closed, P1-05 terminalOnlyTools, 30/31 rate limit, and drift-after-approval blocking on PG16', async () => {
      const ownerId = await createSyntheticUser(db, 'Ext Host Owner', 'host-owner');
      await db.query(`UPDATE users SET status = 'active' WHERE id = $1`, [ownerId]);
      const actor: ConnectorActor = { userId: ownerId, workspaceMode: 'personal', workspaceId: null };

      const mcpServer = await startFakeMcpServer({
        expectedAuth: { type: 'bearer', token: 'pg-mcp-secret' },
      });
      cleanups.push(() => mcpServer.close());
      const oaServer = await startFakeOpenApiServer({
        requiredBearerToken: 'pg-oa-secret',
      });
      cleanups.push(() => oaServer.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();
      cleanups.push(() => sessionManager.closeAll());

      let connectorsEnabled = true;
      const host = new ExternalConnectorHost({
        connectorRepo,
        vault,
        isEnabled: () => connectorsEnabled,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const registry = createPluginRegistry({ extraPlugins: [host] });

      const mcpConn = await connectorRepo.createConnector(actor, {
        slug: 'crm-mcp',
        displayName: 'CRM MCP',
        driverType: 'mcp_http',
        endpointUrl: mcpServer.url('/mcp?tenant=acme').href,
        authType: 'bearer',
        keywords: ['crm'],
      });
      await vault.upsertSecret(actor, {
        connectorId: mcpConn.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'pg-mcp-secret' },
      });
      const mcpSync = await connectorRepo.syncDiscoveredTools(actor, mcpConn.id, [
        {
          toolKey: 'lookup_contact',
          title: 'Lookup Contact',
          description: 'Lookup contact',
          inputSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
          outputSchema: { type: 'object', properties: { contentText: { type: 'string' }, structuredContent: { type: 'object' }, isError: { const: false } }, required: ['contentText', 'isError'] },
          transportSpec: { mcpToolName: 'lookup_contact', protocolVersion: '2025-06-18' },
        },
      ]);
      const mcpReadTool = mcpSync.tools[0]!;
      await connectorRepo.approveToolPolicy(actor, mcpConn.id, mcpReadTool.toolKey, {
        expectedDefinitionHash: mcpReadTool.definitionHash,
        expectedPolicyVersion: mcpSync.policyVersion,
        sideEffect: 'read',
        riskLevel: 'low',
        paramAllowlists: { email: { prefixes: ['alice@'] } },
      });

      const oaConn = await connectorRepo.createConnector(actor, {
        slug: 'ops-oa',
        displayName: 'Ops API',
        driverType: 'openapi_rest',
        baseUrl: oaServer.baseUrl.href,
        authType: 'bearer',
        keywords: ['ops', 'jobs'],
      });
      await vault.upsertSecret(actor, {
        connectorId: oaConn.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'pg-oa-secret' },
      });
      const compiled = compileOpenApi(JSON.stringify(oaServer.spec), {
        slug: 'ops-oa',
        baseUrl: oaServer.baseUrl,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const oaSync = await connectorRepo.syncDiscoveredTools(actor, oaConn.id, compiled.tools.map((t) => ({
        toolKey: t.toolKey,
        title: t.title,
        description: t.description,
        inputSchema: t.definition.inputSchema,
        outputSchema: t.definition.outputSchema,
        transportSpec: t.transportSpec,
        httpMethod: String(t.transportSpec.method ?? 'GET'),
      })));
      const job202Tool = oaSync.tools.find((t) => t.transportSpec?.supports202 === true)!;
      await connectorRepo.approveToolPolicy(actor, oaConn.id, job202Tool.toolKey, {
        expectedDefinitionHash: job202Tool.definitionHash,
        expectedPolicyVersion: oaSync.policyVersion,
        sideEffect: 'write',
        riskLevel: 'medium',
      });

      // P1-04 strict checks on legacy conv
      const legacyConv = await convRepo.createConversation(ownerId, 'Legacy Conv', { workspaceMode: 'legacy', workspaceId: null });
      const personalConv = await convRepo.createConversation(ownerId, 'Personal Conv', { workspaceMode: 'personal', workspaceId: null });

      expect(await host.resolveRuntime({ userId: ownerId, workspaceMode: 'personal', rawWorkspaceMode: undefined })).toBeNull();
      const stubCredRepo: any = {
        getCredentials: async () => null,
        getPersonalCredentials: async () => null,
        getPersonalConnectionStatus: async () => null,
      };
      const legacyCatalog = await getToolCatalogFor(stubCredRepo, ENCRYPTION_KEY, {
        userId: ownerId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'legacy',
        gmailEnabled: false,
        pluginRegistry: registry,
      });
      expect(legacyCatalog.some((t) => t.name.startsWith('ext.'))).toBe(false);

      const personalCatalog = await runtimeToolCatalogWithMetadata('live', stubCredRepo, ENCRYPTION_KEY, {
        userId: ownerId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        gmailEnabled: false,
        pluginRegistry: registry,
      });
      expect(personalCatalog.tools.map((t) => t.name)).toContain(mcpReadTool.fullToolName);
      expect(personalCatalog.tools.map((t) => t.name)).toContain(job202Tool.fullToolName);
      expect(personalCatalog.terminalOnlyTools.has(job202Tool.fullToolName)).toBe(true);

      // P1-05 end-to-end through ChatService -> AIPlanner (Attempt 1 rejected -> Attempt 2 valid 2-connector plan!)
      const slackSendTool = SLACK_TOOLS.find((t) => t.name === 'slack.send_message')!;
      const readPolicy = createDefaultExternalReadPolicy({ pluginRegistry: registry });
      const gatherSearch = createPluginAwareGatherSearch({
        pluginRegistry: registry,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        legacyGather: async () => {
          throw new Error('legacyGather forbidden');
        },
        externalReadAllowed: readPolicy.externalReadAllowed,
      });

      let pAttempt = 0;
      const twoConnProvider: LLMProvider = {
        name: 'pg16-two-conn',
        async generatePlan() {
          pAttempt++;
          if (pAttempt === 1) {
            return JSON.stringify({
              kind: 'plan',
              thinking: 'Invalid order placing slack after 202',
              summary: 'Invalid async order',
              warnings: [],
              steps: [
                { id: 'step_1', tool: job202Tool.fullToolName, description: 'Start job', args: { jobKind: 'export' }, dependsOn: [] },
                { id: 'step_2', tool: slackSendTool.name, description: 'Notify', args: { channel: 'C1', text: 'ok' }, dependsOn: ['step_1'] },
              ],
            });
          }
          return JSON.stringify({
            kind: 'plan',
            thinking: 'Valid 2-connector plan: MCP lookup then 202 OpenAPI job',
            summary: 'Lookup contact then start export job',
            warnings: [],
            steps: [
              { id: 'step_1', tool: mcpReadTool.fullToolName, description: 'Lookup contact', args: { email: 'alice@example.com' }, dependsOn: [] },
              { id: 'step_2', tool: job202Tool.fullToolName, description: 'Start job', args: { jobKind: 'export' }, dependsOn: ['step_1'] },
            ],
          });
        },
      };

      const planner = new AIPlanner({
        provider: twoConnProvider,
        toolCatalog: [slackSendTool, ...personalCatalog.tools],
        gatherSearch,
        nativePluginIds: new Set(['slack']),
        isExternalReadAllowed: readPolicy.isExternalReadAllowed,
        requireGroundedResources: false,
      });
      const events: Array<{ event: string; payload: any }> = [];
      const chatService = new ChatService({
        pluginRegistry: registry,
        nativePluginIds: new Set(['slack']),
        isExternalReadAllowed: readPolicy.isExternalReadAllowed,
        workspaceRepo,
        convRepo,
        msgRepo,
        planRepo,
        planner: planner as any,
        eventEmitter: { emit: (event, payload) => events.push({ event, payload }) },
      });

      await chatService.handleUserMessage({
        conversationId: personalConv.id,
        userId: ownerId,
        content: `Use crm-mcp and ops-oa to check alice@example.com and start ${job202Tool.fullToolName}`,
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.event === 'plan_preview' || e.event === 'error' || e.event === 'refusal')).toBe(true);
      }, { timeout: 5000, interval: 10 });
      expect(pAttempt).toBe(2);

      const preview = events.find((e) => e.event === 'plan_preview')?.payload;
      expect(preview).toBeDefined();
      expect(Object.keys(preview.plan.connections.bindings).sort()).toEqual([
        `ext:${mcpConn.id}`,
        `ext:${oaConn.id}`,
      ].sort());

      const execService = new ExecutionService({
        runtimeMode: 'live',
        pluginRegistry: registry,
        nativePluginIds: new Set(['slack']),
        isExternalReadAllowed: readPolicy.isExternalReadAllowed,
        planRepo,
        stepRepo,
        convRepo,
        workspaceRepo,
        pool: db,
        adapterFactory: { getAdapterForService: async () => ({ execute: async () => ({}) }) } as any,
      });

      // Drift after approval blocks execution with 0 HTTP dispatches
      const disabledRes = await connectorRepo.setToolStatus(actor, mcpConn.id, mcpReadTool.toolKey, 'disabled', mcpSync.policyVersion + 1);
      const driftApprove = await execService.approveAndStart(preview.planId, ownerId, { planHash: preview.planHash });
      expect(driftApprove.success).toBe(false);
      expect(driftApprove.status).toBe(409);
      expect(mcpServer.readCalls).toBe(0);
      expect(oaServer.stats.writeCalls).toBe(0);

      // Re-enable & re-plan + execute cleanly against both loopback servers
      await connectorRepo.approveToolPolicy(actor, mcpConn.id, mcpReadTool.toolKey, {
        expectedDefinitionHash: mcpReadTool.definitionHash,
        expectedPolicyVersion: disabledRes.policyVersion,
        sideEffect: 'read',
        riskLevel: 'low',
        paramAllowlists: { email: { prefixes: ['alice@'] } },
      });

      pAttempt = 0;
      events.length = 0;
      await chatService.handleUserMessage({
        conversationId: personalConv.id,
        userId: ownerId,
        content: `Use crm-mcp and ops-oa to check alice@example.com and start ${job202Tool.fullToolName}`,
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.event === 'plan_preview')).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const preview2 = events.find((e) => e.event === 'plan_preview')!.payload;
      const started = await execService.approveAndStart(preview2.planId, ownerId, { planHash: preview2.planHash });
      expect(started.success).toBe(true);

      await vi.waitFor(async () => {
        const p = await planRepo.getPlan(preview2.planId);
        expect(['completed', 'reconciliation_required', 'unknown', 'partial']).toContain(p?.status);
      }, { timeout: 10_000, interval: 50 });

      expect(mcpServer.readCalls).toBe(1);
      expect(oaServer.stats.writeCalls).toBe(1);
      // Verify 30/31 rate limit on dedicated host instance backed by PG16
      const rateLimitHost = new ExternalConnectorHost({
        connectorRepo,
        vault,
        isEnabled: () => true,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const rlRuntime = await rateLimitHost.resolveRuntime({
        userId: ownerId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
      });
      const oaAdapter = await rlRuntime!.createAdapter(`ext:${oaConn.id}`, {
        userId: ownerId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        phase: 'execution',
        binding: rlRuntime!.bindings[`ext:${oaConn.id}`],
      });
      const before30 = oaServer.stats.writeCalls;
      for (let i = 0; i < 30; i++) {
        await expect(
          oaAdapter.execute(job202Tool.fullToolName, { jobKind: 'export' }, { signal: AbortSignal.timeout(2000) }),
        ).resolves.toMatchObject({ statusCode: 202, deliveryState: 'accepted_async' });
      }
      expect(oaServer.stats.writeCalls - before30).toBe(30);
      await expect(
        oaAdapter.execute(job202Tool.fullToolName, { jobKind: 'export' }, { signal: AbortSignal.timeout(2000) }),
      ).rejects.toMatchObject({ category: 'RATE_LIMIT', code: 'RATE_LIMIT', statusCode: 429, details: { requestSent: false } });
      expect(oaServer.stats.writeCalls - before30).toBe(30);
      // Verify legacy conv still gets 0 external tools when flag on
      expect(
        await host.resolveRuntime({ userId: ownerId, workspaceMode: 'personal', rawWorkspaceMode: legacyConv.workspace_mode }),
      ).toBeNull();
    }, 30_000);
  },
);
