import { createHash } from 'node:crypto';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GMAIL_SERVICE,
  GMAIL_TOOLS,
  SERVICE_REGISTRY,
  SLACK_TOOLS,
  computeExternalReportAuthorityHash,
  type ExternalReportAuthorityBinding,
  type PlanResponse,
} from '@wap/tool-schemas';
import {
  McpSessionManager,
  SafeHttpClient,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import {
  AIPlanner,
  ReportArtifactStore,
  type LLMProvider,
} from '@wap/planner';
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
import {
  extractLiveExternalReportAuthority,
  validateReportEvidenceBinding,
} from '../../src/services/report-evidence-guard.js';
import { createIsolatedTestSchema, createSyntheticUser, type IsolatedTestContext } from '../helpers/jira-test-db.js';
import { startFakeMcpServer } from '../../../../scripts/fake-mcp-server.mjs';

const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

describe.skipIf(!process.env.DATABASE_URL)(
  'Task 3F PG16 integration: P1-06 Credential-Pinned ReportEvidence & 2-Stage Approved-Read Report Flow',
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

    it('enforces all 5 P1-06 scenarios on real PostgreSQL 16 (clean flow, forged tampering, cred A->B identityVersion drift, policyVersion drift, and 2-stage Gmail -> CRM -> Slack flow)', async () => {
      const ownerId = await createSyntheticUser(db, 'Ext Evidence Owner', 'ev-owner');
      await db.query(`UPDATE users SET status = 'active' WHERE id = $1`, [ownerId]);
      const actor: ConnectorActor = { userId: ownerId, workspaceMode: 'personal', workspaceId: null };

      const linearServer = await startFakeMcpServer({
        expectedAuth: { type: 'bearer', token: 'linear-token-A' },
        tools: [
          {
            name: 'list_issues',
            title: 'List Linear Issues',
            description: 'List open Linear issues',
            kind: 'read',
            inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
            outputSchema: {
              type: 'object',
              properties: { issues: { type: 'array', items: { type: 'object' } } },
              required: ['issues'],
            },
          },
        ],
        toolHandlers: {
          list_issues: async () => ({
            content: [{ type: 'text', text: 'LIN-1' }],
            structuredContent: {
              issues: [{ key: 'LIN-1', title: 'Fix SSO login', status: 'In Progress' }],
            },
          }),
        },
      });
      cleanups.push(() => linearServer.close());

      const crmServer = await startFakeMcpServer({
        expectedAuth: { type: 'bearer', token: 'crm-token-A' },
        tools: [
          {
            name: 'lookup_customer',
            title: 'Lookup CRM Customer',
            description: 'Lookup CRM customer by email',
            kind: 'read',
            inputSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
            outputSchema: {
              type: 'object',
              properties: { customerId: { type: 'string' }, tier: { type: 'string' } },
              required: ['customerId', 'tier'],
            },
          },
        ],
        toolHandlers: {
          lookup_customer: async (args: any) => ({
            content: [{ type: 'text', text: `CRM Customer ${args.email}` }],
            structuredContent: { customerId: 'cust_pg_01', tier: 'Enterprise' },
          }),
        },
      });
      cleanups.push(() => crmServer.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();
      cleanups.push(() => sessionManager.closeAll());

      const host = new ExternalConnectorHost({
        connectorRepo,
        vault,
        isEnabled: () => true,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const registry = createPluginRegistry({ externalConnectorHost: host });

      const linearConn = await connectorRepo.createConnector(actor, {
        slug: 'linear',
        displayName: 'Linear',
        driverType: 'mcp_http',
        endpointUrl: linearServer.url('/mcp').href,
        authType: 'bearer',
        keywords: ['linear'],
      });
      await vault.upsertSecret(actor, {
        connectorId: linearConn.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'linear-token-A' },
      });
      const linearSync = await connectorRepo.syncDiscoveredTools(actor, linearConn.id, [
        {
          toolKey: 'list_issues',
          title: 'List Linear Issues',
          description: 'List open Linear issues',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
          outputSchema: {
            type: 'object',
            properties: {
              contentText: { type: 'string' },
              structuredContent: {
                type: 'object',
                properties: { issues: { type: 'array', items: { type: 'object' } } },
                required: ['issues'],
              },
              isError: { const: false },
            },
            required: ['contentText', 'structuredContent', 'isError'],
          },
          transportSpec: { mcpToolName: 'list_issues', protocolVersion: '2025-06-18', hasStructuredOutputSchema: true },
        },
      ]);
      await connectorRepo.approveToolPolicy(actor, linearConn.id, 'list_issues', {
        expectedDefinitionHash: linearSync.tools[0]!.definitionHash,
        expectedPolicyVersion: linearSync.policyVersion,
        sideEffect: 'read',
        riskLevel: 'low',
      });

      const crmConn = await connectorRepo.createConnector(actor, {
        slug: 'crm',
        displayName: 'Acme CRM',
        driverType: 'mcp_http',
        endpointUrl: crmServer.url('/mcp').href,
        authType: 'bearer',
        keywords: ['crm'],
      });
      await vault.upsertSecret(actor, {
        connectorId: crmConn.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'crm-token-A' },
      });
      const crmSync = await connectorRepo.syncDiscoveredTools(actor, crmConn.id, [
        {
          toolKey: 'lookup_customer',
          title: 'Lookup CRM Customer',
          description: 'Lookup CRM customer',
          inputSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
          outputSchema: {
            type: 'object',
            properties: {
              contentText: { type: 'string' },
              structuredContent: {
                type: 'object',
                properties: { customerId: { type: 'string' }, tier: { type: 'string' } },
                required: ['customerId', 'tier'],
              },
              isError: { const: false },
            },
            required: ['contentText', 'structuredContent', 'isError'],
          },
          transportSpec: { mcpToolName: 'lookup_customer', protocolVersion: '2025-06-18', hasStructuredOutputSchema: true },
        },
      ]);
      await connectorRepo.approveToolPolicy(actor, crmConn.id, 'lookup_customer', {
        expectedDefinitionHash: crmSync.tools[0]!.definitionHash,
        expectedPolicyVersion: crmSync.policyVersion,
        sideEffect: 'read',
        riskLevel: 'low',
      });

      const stubCredRepo: any = {
        getCredentials: async () => null,
        getPersonalCredentials: async () => null,
        getPersonalConnectionStatus: async () => null,
      };
      const catalog = await runtimeToolCatalogWithMetadata('live', stubCredRepo, ENCRYPTION_KEY, {
        userId: ownerId,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        gmailEnabled: false,
        pluginRegistry: registry,
      });

      const slackSend = SLACK_TOOLS.find((t) => t.name === 'slack.send_message')!;
      const gmailSearch = GMAIL_TOOLS.find((t) => t.name === 'gmail.search_threads')!;
      const readPolicy = createDefaultExternalReadPolicy({ pluginRegistry: registry });
      const reportStore = new ReportArtifactStore();
      const gatherSearch = createPluginAwareGatherSearch({
        pluginRegistry: registry,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        legacyGather: async () => [],
        externalReadAllowed: readPolicy.externalReadAllowed,
      });

      const resolveLiveAuthority = async (toolName: string) => {
        const resolved = await registry.resolveForPlugins(
          {
            userId: ownerId,
            workspaceMode: 'personal',
            rawWorkspaceMode: 'personal',
            workspaceId: null,
            phase: 'planning',
            actorId: ownerId,
          },
          { kinds: new Set(['external'] as const), faultIsolate: false },
        );
        return extractLiveExternalReportAuthority(resolved.runtime, toolName);
      };

      const conv = await convRepo.createConversation(ownerId, 'PG16 Report Evidence', {
        workspaceMode: 'personal',
        workspaceId: null,
      });
      const events: Array<{ event: string; payload: any }> = [];
      const slackDispatches: Array<{ channel: string; text: string }> = [];

      const sseManager = {
        emitEvent: (convId: string, event: string, payload: any) => events.push({ event, payload: { convId, ...payload } }),
      };

      const execService = new ExecutionService({
        runtimeMode: 'live',
        pluginRegistry: registry,
        nativePluginIds: new Set(['gmail', 'slack']),
        isExternalReadAllowed: readPolicy.isExternalReadAllowed,
        planRepo,
        stepRepo,
        convRepo,
        workspaceRepo,
        msgRepo,
        pool: db,
        sseManager,
        reportEvidenceStore: reportStore,
        enforceReportGrounding: true,
        adapterFactory: {
          getAdapterForService: async (svc: string) => ({
            execute: async (tool: string, args: any) => {
              if (svc === 'slack' && tool === 'slack.send_message') {
                slackDispatches.push({ channel: args.channel, text: args.text });
                return { ok: true };
              }
              return { ok: true };
            },
          }),
        },
      });

      const makeLinearService = () => {
        let calls = 0;
        const provider: LLMProvider = {
          name: 'pg-linear-slack',
          generatePlan: async () => {
            calls++;
            if (calls === 1) {
              return JSON.stringify({
                kind: 'search',
                calls: [{ tool: 'ext.linear.list_issues', args: {} }],
              });
            }
            return JSON.stringify({
              kind: 'plan',
              thinking: 'Report linear issues to slack',
              summary: 'Báo cáo issue Linear vào Slack',
              warnings: [],
              steps: [
                {
                  id: 's_slack',
                  tool: 'slack.send_message',
                  description: 'Send to Slack',
                  args: { channel: 'C_DEV', text: 'Placeholder' },
                  dependsOn: [],
                },
              ],
            });
          },
        };
        const planner = new AIPlanner({
          provider,
          toolCatalog: [slackSend, ...catalog.tools],
          externalConnectors: catalog.externalConnectors,
          gatherSearch,
          searchMode: 'llm',
          prefetchDirectory: false,
          reportEvidenceStore: reportStore,
          nativePluginIds: new Set(['gmail', 'slack']),
          isExternalReadAllowed: readPolicy.isExternalReadAllowed,
          requireGroundedResources: false,
          resolveExternalReportAuthority: resolveLiveAuthority,
        });
        return new ChatService({
          pluginRegistry: registry,
          nativePluginIds: new Set(['gmail', 'slack']),
          isExternalReadAllowed: readPolicy.isExternalReadAllowed,
          workspaceRepo,
          convRepo,
          msgRepo,
          planRepo,
          planner: planner as any,
          reportEvidenceStore: reportStore,
          eventEmitter: { emit: (event, payload) => events.push({ event, payload }) },
        });
      };

      // 1. Clean flow ext.linear.list_issues -> slack.send_message
      const chatClean = makeLinearService();
      await chatClean.handleUserMessage({
        conversationId: conv.id,
        userId: ownerId,
        content: 'Liệt kê issue trên ext.linear rồi gửi báo cáo vào Slack #dev',
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.event === 'plan_preview')).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const preview1 = events.find((e) => e.event === 'plan_preview')!.payload;
      const start1 = await execService.approveAndStart(preview1.planId, ownerId, { planHash: preview1.planHash });
      expect(start1.success).toBe(true);
      await vi.waitFor(async () => {
        expect((await planRepo.getPlan(preview1.planId))?.status).toBe('completed');
      }, { timeout: 5000, interval: 20 });
      expect(slackDispatches).toHaveLength(1);
      expect(slackDispatches[0]!.text).toContain('LIN-1');

      // 2. Forged reportEvidence / tampered text -> valid: false
      const forged: PlanResponse = structuredClone(preview1.plan);
      forged.steps[0]!.args.text = 'Tampered report 999';
      const forgedResult = await validateReportEvidenceBinding(forged, {
        userId: ownerId,
        workspaceId: 'default',
        enforceReportGrounding: true,
        observedArtifact: reportStore.getArtifact(forged.reportEvidence!.artifactId)
          ? {
              id: forged.reportEvidence!.artifactId,
              kind: 'external_report',
              ownerUserId: ownerId,
              workspaceId: 'default',
              contentHash: forged.reportEvidence!.contentHash,
              externalAuthority: forged.reportEvidence!.externalAuthority,
              externalAuthorityHash: forged.reportEvidence!.externalAuthorityHash,
            }
          : undefined,
        liveExternalAuthority: await resolveLiveAuthority('ext.linear.list_issues'),
        requireLiveExternalAuthority: true,
      });
      expect(forgedResult.valid).toBe(false);

      // 3. Credential A -> B swap bumping identity_version while policy_version & scopeHash stay unchanged
      events.length = 0;
      const convCredSwap = await convRepo.createConversation(ownerId, 'PG16 Cred Swap', {
        workspaceMode: 'personal',
        workspaceId: null,
      });
      const chatCredSwap = makeLinearService();
      await chatCredSwap.handleUserMessage({
        conversationId: convCredSwap.id,
        userId: ownerId,
        content: 'Liệt kê issue trên ext.linear rồi gửi báo cáo Slack #dev',
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.event === 'plan_preview')).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const previewCredSwap = events.find((e) => e.event === 'plan_preview')!.payload;
      const oldPolicyVer = previewCredSwap.plan.reportEvidence.externalAuthority.policyVersion;
      const oldScopeHash = previewCredSwap.plan.reportEvidence.externalAuthority.scopeHash;

      await vault.upsertSecret(actor, {
        connectorId: linearConn.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'linear-token-B' },
      });
      const liveAfterCredSwap = (await resolveLiveAuthority('ext.linear.list_issues'))!;
      expect(liveAfterCredSwap.identityVersion).toBe(2);
      expect(liveAfterCredSwap.policyVersion).toBe(oldPolicyVer);
      expect(liveAfterCredSwap.scopeHash).toBe(oldScopeHash);

      const credSwapRes = await execService.approveAndStart(previewCredSwap.planId, ownerId, {
        planHash: previewCredSwap.planHash,
      });
      expect(credSwapRes.success).toBe(false);
      expect(credSwapRes.status).toBe(409);
      expect(slackDispatches).toHaveLength(1);

      // 4. policyVersion / tool disable drift after Gather -> blocked before dispatch
      const updatedConv2 = await convRepo.createConversation(ownerId, 'PG16 Drift & 2-Stage', {
        workspaceMode: 'personal',
        workspaceId: null,
      });
      await vault.upsertSecret(actor, {
        connectorId: linearConn.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'linear-token-A' },
      });
      events.length = 0;
      const chatDrift = makeLinearService();
      await chatDrift.handleUserMessage({
        conversationId: updatedConv2.id,
        userId: ownerId,
        content: 'Liệt kê issue trên ext.linear rồi gửi báo cáo Slack #dev',
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.event === 'plan_preview')).toBe(true);
      }, { timeout: 5000, interval: 10 });
      const previewDrift = events.find((e) => e.event === 'plan_preview')!.payload;
      await db.query(`UPDATE external_connectors SET policy_version = policy_version + 1 WHERE id = $1`, [linearConn.id]);
      const policyDriftRes = await execService.approveAndStart(previewDrift.planId, ownerId, {
        planHash: previewDrift.planHash,
      });
      expect(policyDriftRes.success).toBe(false);
      expect(policyDriftRes.status).toBe(409);
      expect(slackDispatches).toHaveLength(1);

      // Reset conversation & clean messages for Scenario 5 (so no earlier policy-drift refusal affects clean 2-stage flow)
      const stage2Conv = await convRepo.createConversation(ownerId, 'PG16 Clean 2-Stage', {
        workspaceMode: 'personal',
        workspaceId: null,
      });
      // 5. 2-Stage Approved-Read Report Flow (Gmail -> CRM read -> Slack report)
      await msgRepo.createMessage(stage2Conv.id, 'user', 'Đọc email từ Gmail', { provenance: ['user'] });
      await msgRepo.createMessage(stage2Conv.id, 'assistant', 'Email từ alice@example.com hỏi về gói Enterprise', {
        type: 'answer',
        provenance: ['native'],
      });

      events.length = 0;
      const twoStagePlanner = new AIPlanner({
        provider: {
          name: 'pg-2stage',
          generatePlan: async () =>
            JSON.stringify({
              kind: 'plan',
              thinking: 'Lookup CRM customer and send report to Slack',
              summary: 'Tra cứu CRM rồi gửi báo cáo Slack',
              warnings: [],
              steps: [
                {
                  id: 's_crm',
                  tool: 'ext.crm.lookup_customer',
                  description: 'Lookup CRM customer',
                  args: { email: 'alice@example.com' },
                  dependsOn: [],
                },
                {
                  id: 's_slack',
                  tool: 'slack.send_message',
                  description: 'Send Slack report',
                  args: { channel: 'C_OPS', text: 'Placeholder' },
                  dependsOn: ['s_crm'],
                },
              ],
            }),
        },
        toolCatalog: [gmailSearch, slackSend, ...catalog.tools],
        serviceRegistry: [...SERVICE_REGISTRY, GMAIL_SERVICE],
        externalConnectors: catalog.externalConnectors,
        gatherSearch,
        searchMode: 'llm',
        prefetchDirectory: false,
        reportEvidenceStore: reportStore,
        nativePluginIds: new Set(['gmail', 'slack']),
        isExternalReadAllowed: readPolicy.isExternalReadAllowed,
        requireGroundedResources: false,
        resolveExternalReportAuthority: resolveLiveAuthority,
      });
      const twoStageChat = new ChatService({
        pluginRegistry: registry,
        nativePluginIds: new Set(['gmail', 'slack']),
        isExternalReadAllowed: readPolicy.isExternalReadAllowed,
        workspaceRepo,
        convRepo,
        msgRepo,
        planRepo,
        planner: twoStageChatPlannerWrapper(twoStagePlanner),
        reportEvidenceStore: reportStore,
        eventEmitter: { emit: (event, payload) => events.push({ event, payload }) },
      });

      await twoStageChat.handleUserMessage({
        conversationId: stage2Conv.id,
        userId: ownerId,
        content: 'Đọc khách hàng alice@example.com trên ext.crm rồi gửi báo cáo vào Slack #ops',
      });
      await vi.waitFor(() => {
        expect(events.some((e) => e.event === 'plan_preview')).toBe(true);
      }, { timeout: 5000, interval: 10 });

      expect(crmServer.readCalls).toBe(0);
      const stage1Preview = events.find((e) => e.event === 'plan_preview')!.payload;
      expect(stage1Preview.plan.steps.map((s: any) => s.tool)).toEqual(['ext.crm.lookup_customer']);

      events.length = 0;
      const approve1 = await execService.approveAndStart(stage1Preview.planId, ownerId, {
        planHash: stage1Preview.planHash,
      });
      expect(approve1.success).toBe(true);

      await vi.waitFor(() => {
        expect(events.some((e) => e.event === 'plan_preview' && e.payload.planId !== stage1Preview.planId)).toBe(true);
      }, { timeout: 5000, interval: 20 });

      expect(crmServer.readCalls).toBe(1);
      expect(slackDispatches).toHaveLength(1);

      const stage2Preview = events.find(
        (e) => e.event === 'plan_preview' && e.payload.planId !== stage1Preview.planId,
      )!.payload;
      expect(stage2Preview.plan.steps[0].args.text).toContain('cust_pg_01');
      expect(stage2Preview.plan.reportEvidence.kind).toBe('external_report');
      expect(stage2Preview.plan.reportEvidence.contentHash).toBe(
        createHash('sha256').update(stage2Preview.plan.steps[0].args.text).digest('hex'),
      );
      expect(stage2Preview.plan.reportEvidence.externalAuthorityHash).toBe(
        computeExternalReportAuthorityHash(stage2Preview.plan.reportEvidence.externalAuthority),
      );

      const approve2 = await execService.approveAndStart(stage2Preview.planId, ownerId, {
        planHash: stage2Preview.planHash,
      });
      expect(approve2.success).toBe(true);
      await vi.waitFor(async () => {
        expect((await planRepo.getPlan(stage2Preview.planId))?.status).toBe('completed');
      }, { timeout: 5000, interval: 20 });
      expect(slackDispatches).toHaveLength(2);
      expect(slackDispatches[1]!.text).toBe(stage2Preview.plan.steps[0].args.text);
    }, 30_000);
  },
);

function twoStageChatPlannerWrapper(planner: AIPlanner): any {
  return planner;
}
