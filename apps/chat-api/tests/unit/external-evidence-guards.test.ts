import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ALL_TOOLS,
  GMAIL_SERVICE,
  GMAIL_TOOLS,
  SERVICE_REGISTRY,
  SLACK_TOOLS,
  computeExternalReportAuthorityHash,
  type ExternalReportAuthorityBinding,
  type PlanResponse,
  type PluginRuntimeContext,
  type ToolDefinition,
} from '@wap/tool-schemas';
import {
  McpSessionManager,
  SafeHttpClient,
  compileOpenApi,
  encryptCredentials,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import {
  AIPlanner,
  ReportArtifactStore,
  WorkingMemory,
  type LLMGeneratePlanInput,
  type LLMProvider,
  type ProvenanceTaggedMessage,
} from '@wap/planner';
import { ChatService } from '../../src/services/chat-service.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { JiraGuardedProvider } from '../../src/services/jira/jira-provider-guard.js';
import { ExternalConnectorHost } from '../../src/services/external/host.js';
import {
  computeAuthConfigHash,
  computeDefinitionHash,
  validatePolicyApprovalTransition,
  type ConnectorActor,
  type ConnectorDriverType,
  type ParamAllowlists,
} from '../../src/services/external/policy.js';
import { createPluginRegistry } from '../../src/services/plugins/register.js';
import { createDefaultExternalReadPolicy, createPluginAwareGatherSearch } from '../../src/services/plugins/gather-dispatch.js';
import { resolveToolCatalogFor } from '../../src/services/registered-services.js';
import {
  extractLiveExternalReportAuthority,
  validateReportEvidenceBinding,
} from '../../src/services/report-evidence-guard.js';
import { startFakeMcpServer } from '../../../../scripts/fake-mcp-server.mjs';
import { startFakeOpenApiServer } from '../../../../scripts/fake-openapi-server.mjs';

const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

function createInMemoryExternalStore() {
  const connectors = new Map<string, any>();
  const toolsByConn = new Map<string, any[]>();
  const credsByConn = new Map<string, any[]>();

  const repo: any = {
    async createConnector(actor: ConnectorActor, input: any) {
      const id = randomUUID();
      const targetUrl = input.driverType === 'mcp_http' ? new URL(input.endpointUrl) : new URL(input.baseUrl);
      const authConfig = input.authConfig ?? {};
      const authOwnership = input.authOwnership ?? 'shared';
      const authConfigHash = computeAuthConfigHash({
        authType: input.authType,
        authOwnership,
        endpointOrigin: targetUrl.origin,
        authConfig,
      });
      const rec = {
        id,
        ownerType: actor.workspaceMode === 'organization' ? 'organization' : 'personal',
        workspaceId: actor.workspaceMode === 'organization' ? actor.workspaceId : null,
        ownerUserId: actor.workspaceMode === 'organization' ? null : actor.userId,
        slug: input.slug,
        displayName: input.displayName,
        description: input.description ?? '',
        driverType: input.driverType as ConnectorDriverType,
        status: 'active' as const,
        endpointUrl: input.driverType === 'mcp_http' ? targetUrl.href : null,
        baseUrl: input.driverType === 'openapi_rest' ? targetUrl.href : null,
        endpointOrigin: targetUrl.origin,
        authType: input.authType,
        authOwnership,
        authConfig,
        authConfigHash,
        authConfigVersion: 1,
        keywords: [...(input.keywords ?? [])],
        policyVersion: 1,
      };
      connectors.set(id, rec);
      toolsByConn.set(id, []);
      credsByConn.set(id, []);
      return rec;
    },
    async syncDiscoveredTools(_actor: ConnectorActor, connectorId: string, incomingTools: any[]) {
      const conn = connectors.get(connectorId)!;
      const list = toolsByConn.get(connectorId) ?? [];
      for (const t of incomingTools) {
        const fullToolName = `ext.${conn.slug}.${t.toolKey}`;
        const definitionHash = computeDefinitionHash({
          fullToolName,
          description: t.description ?? '',
          inputSchema: t.inputSchema,
          outputSchema: t.outputSchema,
          transportSpec: t.transportSpec,
        });
        const existing = list.find((e) => e.toolKey === t.toolKey);
        if (existing) {
          existing.definitionHash = definitionHash;
          if (existing.approvedDefinitionHash !== definitionHash && existing.policyStatus === 'enabled') {
            existing.policyStatus = 'needs_reapproval';
            conn.policyVersion += 1;
          }
          existing.inputSchema = t.inputSchema;
          existing.outputSchema = t.outputSchema;
          existing.transportSpec = t.transportSpec;
        } else {
          list.push({
            id: randomUUID(),
            connectorId,
            toolKey: t.toolKey,
            fullToolName,
            title: t.title ?? t.toolKey,
            description: t.description ?? '',
            inputSchema: t.inputSchema,
            outputSchema: t.outputSchema,
            transportSpec: t.transportSpec,
            serverHints: t.serverHints ?? {},
            definitionHash,
            approvedDefinitionHash: null,
            policyStatus: 'pending_review',
            discoveryStatus: 'present',
            sideEffect: 'write',
            riskLevel: 'high',
            allowPostRead: false,
            paramAllowlists: {} as ParamAllowlists,
          });
        }
      }
      toolsByConn.set(connectorId, list);
      return { policyVersion: conn.policyVersion, tools: list };
    },
    async approveToolPolicy(_actor: ConnectorActor, connectorId: string, toolKey: string, approval: any) {
      const conn = connectors.get(connectorId)!;
      const tool = (toolsByConn.get(connectorId) ?? []).find((t) => t.toolKey === toolKey)!;
      const validated = validatePolicyApprovalTransition({
        driverType: conn.driverType,
        transportSpec: tool.transportSpec,
        requestedSideEffect: approval.sideEffect,
        requestedRiskLevel: approval.riskLevel,
        allowPostRead: approval.allowPostRead,
        paramAllowlists: approval.paramAllowlists,
      });
      tool.policyStatus = 'enabled';
      tool.sideEffect = validated.sideEffect;
      tool.riskLevel = validated.riskLevel;
      tool.allowPostRead = validated.allowPostRead;
      tool.paramAllowlists = validated.paramAllowlists;
      tool.approvedDefinitionHash = tool.definitionHash;
      conn.policyVersion += 1;
      return { policyVersion: conn.policyVersion, tool };
    },
    async setToolStatus(_actor: ConnectorActor, connectorId: string, toolKey: string, status: 'disabled' | 'needs_reapproval') {
      const conn = connectors.get(connectorId)!;
      const tool = (toolsByConn.get(connectorId) ?? []).find((t) => t.toolKey === toolKey)!;
      tool.policyStatus = status;
      conn.policyVersion += 1;
      return { policyVersion: conn.policyVersion, tool };
    },
    async bumpPolicyVersion(connectorId: string) {
      const conn = connectors.get(connectorId)!;
      conn.policyVersion += 1;
      return conn.policyVersion;
    },
    async loadRuntimeSnapshotForActor(ctx: PluginRuntimeContext) {
      if (!ctx.userId || ctx.workspaceMode === 'legacy') return [];
      const res: any[] = [];
      for (const conn of connectors.values()) {
        if (conn.status !== 'active') continue;
        if (ctx.workspaceMode === 'personal' && (conn.ownerType !== 'personal' || conn.ownerUserId !== ctx.userId)) continue;
        if (ctx.workspaceMode === 'organization' && (conn.ownerType !== 'organization' || conn.workspaceId !== ctx.workspaceId)) continue;
        let credentialId = 'none';
        let identityVersion = 0;
        if (conn.authType !== 'none') {
          const cred = (credsByConn.get(conn.id) ?? []).find(
            (c) => c.status === 'active' && c.encryptedSecret && c.boundAuthConfigHash === conn.authConfigHash && c.boundEndpointOrigin === conn.endpointOrigin,
          );
          if (!cred) continue;
          credentialId = cred.id;
          identityVersion = cred.identityVersion;
        }
        const enabledTools = (toolsByConn.get(conn.id) ?? []).filter(
          (t) =>
            t.policyStatus === 'enabled' &&
            t.discoveryStatus === 'present' &&
            t.approvedDefinitionHash &&
            t.approvedDefinitionHash === t.definitionHash,
        );
        res.push({
          ...conn,
          redactedEndpointUrl: conn.endpointUrl,
          redactedBaseUrl: conn.baseUrl,
          credentialId,
          identityVersion,
          tools: enabledTools,
        });
      }
      return res;
    },
  };

  const vault: any = {
    async upsertSecret(actor: ConnectorActor, input: any) {
      const conn = connectors.get(input.connectorId)!;
      const list = credsByConn.get(conn.id) ?? [];
      const targetUserId = input.credentialKind === 'member_grant' ? actor.userId : null;
      const existing = list.find((c) => c.credentialKind === input.credentialKind && c.userId === targetUserId);
      const enc = encryptCredentials(input.secretPayload, ENCRYPTION_KEY);
      if (existing) {
        existing.status = 'active';
        existing.identityVersion += 1;
        existing.boundEndpointOrigin = conn.endpointOrigin;
        existing.boundAuthConfigHash = conn.authConfigHash;
        existing.encryptedSecret = enc;
        return existing;
      }
      const created = {
        id: randomUUID(),
        connectorId: conn.id,
        credentialKind: input.credentialKind,
        userId: targetUserId,
        status: 'active',
        identityVersion: 1,
        boundEndpointOrigin: conn.endpointOrigin,
        boundAuthConfigHash: conn.authConfigHash,
        encryptedSecret: enc,
      };
      list.push(created);
      credsByConn.set(conn.id, list);
      return created;
    },
    async getActiveSecretForDispatch(actor: ConnectorActor, connectorId: string, expectedBinding?: any) {
      const snap = await this.resolveActiveSecret(actor, connectorId);
      if (expectedBinding) {
        if (
          expectedBinding.credentialId !== snap.credentialId ||
          expectedBinding.identityVersion !== snap.identityVersion ||
          expectedBinding.authConfigHash !== snap.authConfigHash ||
          expectedBinding.authConfigVersion !== snap.authConfigVersion ||
          expectedBinding.endpointOrigin !== snap.endpointOrigin
        ) {
          throw new Error('Credential binding mismatch at dispatch');
        }
      }
      return snap;
    },
    async resolveActiveSecret(actor: ConnectorActor, connectorId: string) {
      const conn = connectors.get(connectorId);
      if (!conn || conn.status !== 'active') throw new Error('Connector unavailable');
      if (conn.authType === 'none') {
        return {
          connectorId,
          credentialId: 'none',
          credentialKind: 'none',
          identityVersion: 0,
          endpointOrigin: conn.endpointOrigin,
          authConfigHash: conn.authConfigHash,
          authConfigVersion: conn.authConfigVersion,
          authType: 'none',
          authConfig: conn.authConfig,
          tokenExpiresAt: null,
          secret: null,
        };
      }
      const cred = (credsByConn.get(connectorId) ?? []).find(
        (c) => c.status === 'active' && c.encryptedSecret && c.boundAuthConfigHash === conn.authConfigHash,
      );
      if (!cred) throw new Error('Credential missing');
      const { decryptCredentials } = await import('@wap/tool-adapters');
      return {
        connectorId,
        credentialId: cred.id,
        credentialKind: cred.credentialKind,
        identityVersion: cred.identityVersion,
        endpointOrigin: conn.endpointOrigin,
        authConfigHash: conn.authConfigHash,
        authConfigVersion: conn.authConfigVersion,
        authType: conn.authType,
        authConfig: conn.authConfig,
        tokenExpiresAt: null,
        secret: decryptCredentials(cred.encryptedSecret, ENCRYPTION_KEY),
      };
    },
  };

  return { repo, vault };
}

function createInMemoryAppState(ownerId: string) {
  const convId = randomUUID();
  const convIds = new Set<string>([convId]);
  const newConv = () => {
    const id = randomUUID();
    convIds.add(id);
    return id;
  };
  const plans = new Map<string, any>();
  const steps = new Map<string, any>();
  const messages: any[] = [];
  const events: Array<{ event: string; payload: any }> = [];

  const convRepo: any = {
    getConversation: async (id: string) =>
      convIds.has(id) ? { id, user_id: ownerId, workspace_mode: 'personal', workspace_id: null } : null,
  };
  const workspaceRepo: any = {
    findMember: async () => null,
  };
  const msgRepo: any = {
    createMessage: vi.fn(async (conversationId: string, role: string, content: string, metadata?: any) => {
      const msg = {
        id: randomUUID(),
        conv_id: conversationId,
        role,
        content,
        metadata: structuredClone(metadata ?? {}),
        created_at: new Date(Date.now() + messages.length),
      };
      messages.push(msg);
      return msg;
    }),
    listMessages: vi.fn(async (conversationId: string) =>
      messages.filter((m) => m.conv_id === conversationId),
    ),
  };
  const planRepo: any = {
    createPlan: vi.fn(async (data: any) => {
      for (const existing of plans.values()) {
        if (existing.conv_id === data.convId && existing.status === 'pending') {
          existing.status = 'superseded';
        }
      }
      const id = randomUUID();
      const row = {
        id,
        conv_id: data.convId,
        plan_json: structuredClone(data.planJson),
        plan_text: data.planText ?? JSON.stringify(data.planJson),
        plan_hash: data.planHash,
        status: 'pending',
        expires_at: data.expiresAt,
        decided_at: null,
        created_at: new Date(),
        revision: '1',
        resource_labels: data.resourceLabels ?? {},
      };
      plans.set(id, row);
      return row;
    }),
    getPlan: vi.fn(async (id: string) => plans.get(id) ?? null),
    approvePlan: vi.fn(async (id: string, expectedHash: string) => {
      const row = plans.get(id);
      if (!row || row.plan_hash !== expectedHash || row.status !== 'pending') return false;
      row.status = 'approved';
      row.decided_at = new Date();
      row.revision = String(Number(row.revision) + 1);
      return true;
    }),
    updatePlanStatus: vi.fn(async (id: string, status: string) => {
      const row = plans.get(id);
      if (row) row.status = status;
    }),
    claimRecovery: vi.fn(async (plan: any, _userId: string, nextStatus: string) => {
      const row = plans.get(plan.id);
      if (!row || row.revision !== plan.revision) return false;
      row.status = nextStatus;
      row.revision = String(Number(row.revision) + 1);
      return true;
    }),
  };
  const stepRepo: any = {
    createStep: vi.fn(async (data: any) => {
      const id = randomUUID();
      const row = {
        id,
        plan_id: data.planId,
        step_id: data.stepId,
        tool: data.tool,
        args_json: data.argsJson ?? {},
        status: 'pending',
        output_json: null,
        error_json: null,
      };
      steps.set(id, row);
      return row;
    }),
    updateStepStatus: vi.fn(async (id: string, status: string, outputJson?: any, errorJson?: any) => {
      const row = steps.get(id);
      if (row) {
        row.status = status;
        if (outputJson !== undefined) row.output_json = outputJson;
        if (errorJson !== undefined) row.error_json = errorJson;
      }
      return row;
    }),
    listSteps: vi.fn(async (planId: string) =>
      [...steps.values()].filter((s) => s.plan_id === planId),
    ),
  };

  return { convId, newConv, plans, steps, messages, events, convRepo, workspaceRepo, msgRepo, planRepo, stepRepo };
}

describe('Task 3F Unit Guards: JiraGuardedProvider.generateText & P1-06 Credential-Pinned Evidence', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('JiraGuardedProvider conditionally forwards generateText only when baseProvider defines it', async () => {
    const withoutGenText = new JiraGuardedProvider(
      { name: 'no-text', generatePlan: async () => '{}' },
      {},
    );
    expect(withoutGenText.generateText).toBeUndefined();

    const calls: Array<{ sys: string; user: string; aborted?: boolean }> = [];
    const baseWithGenText: LLMProvider = {
      name: 'with-text',
      generatePlan: async () => '{}',
      generateText: async (sys, user, sig) => {
        calls.push({ sys, user, aborted: sig?.aborted });
        return '["ext.linear.list_issues"]';
      },
    };
    const withGenText = new JiraGuardedProvider(baseWithGenText, {});
    expect(typeof withGenText.generateText).toBe('function');
    const ctrl = new AbortController();
    await expect(withGenText.generateText!('sys prompt', 'user prompt', ctrl.signal)).resolves.toBe(
      '["ext.linear.list_issues"]',
    );
    expect(calls).toEqual([{ sys: 'sys prompt', user: 'user prompt', aborted: false }]);
  });

  it('P1-06 Scenarios 1–4: binds external_report authority, blocks forged evidence, blocks credential A -> B swap (at approve AND pre-dispatch), and blocks policy drift', async () => {
    const ownerId = randomUUID();
    const actor: ConnectorActor = { userId: ownerId, workspaceMode: 'personal', workspaceId: null };
    const { repo, vault } = createInMemoryExternalStore();
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const sessionManager = new McpSessionManager();
    cleanups.push(() => sessionManager.closeAll());

    const linearServer = await startFakeMcpServer({
      expectedAuth: { type: 'bearer', token: 'token-A' },
      tools: [
        {
          name: 'list_issues',
          title: 'List Linear Issues',
          description: 'List open issues on Linear',
          kind: 'read',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
          outputSchema: {
            type: 'object',
            properties: {
              issues: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { key: { type: 'string' }, title: { type: 'string' }, status: { type: 'string' } },
                },
              },
            },
            required: ['issues'],
          },
        },
      ],
      toolHandlers: {
        list_issues: async () => ({
          content: [{ type: 'text', text: 'Linear issues LIN-101' }],
          structuredContent: {
            issues: [{ key: 'LIN-101', title: 'Fix billing webhook', status: 'In Progress' }],
          },
        }),
      },
    });
    cleanups.push(() => linearServer.close());

    const host = new ExternalConnectorHost({
      connectorRepo: repo,
      vault,
      isEnabled: () => true,
      httpClient,
      sessionManager,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const registry = createPluginRegistry({ externalConnectorHost: host });

    const conn = await repo.createConnector(actor, {
      slug: 'linear',
      displayName: 'Linear',
      driverType: 'mcp_http',
      endpointUrl: linearServer.url('/mcp').href,
      authType: 'bearer',
      keywords: ['linear', 'issues'],
    });
    await vault.upsertSecret(actor, {
      connectorId: conn.id,
      credentialKind: 'shared_secret',
      secretPayload: { accessToken: 'token-A' },
    });
    const synced = await repo.syncDiscoveredTools(actor, conn.id, [
      {
        toolKey: 'list_issues',
        title: 'List Linear Issues',
        description: 'List open issues on Linear',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        outputSchema: {
          type: 'object',
          properties: {
            contentText: { type: 'string' },
            structuredContent: {
              type: 'object',
              properties: {
                issues: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { key: { type: 'string' }, title: { type: 'string' }, status: { type: 'string' } },
                  },
                },
              },
              required: ['issues'],
            },
            isError: { const: false },
          },
          required: ['contentText', 'structuredContent', 'isError'],
        },
        transportSpec: { mcpToolName: 'list_issues', protocolVersion: '2025-06-18', hasStructuredOutputSchema: true },
      },
    ]);
    const listIssuesTool = synced.tools[0]!;
    await repo.approveToolPolicy(actor, conn.id, 'list_issues', {
      expectedDefinitionHash: listIssuesTool.definitionHash,
      expectedPolicyVersion: synced.policyVersion,
      sideEffect: 'read',
      riskLevel: 'low',
    });

    const credRepoStub: any = {
      getCredentials: async () => null,
      getPersonalCredentials: async () => null,
      getPersonalConnectionStatus: async () => null,
    };
    const slackSend = SLACK_TOOLS.find((t) => t.name === 'slack.send_message')!;
    const reportStore = new ReportArtifactStore();
    const readPolicy = createDefaultExternalReadPolicy({ pluginRegistry: registry });
    const gatherSearch = createPluginAwareGatherSearch({
      pluginRegistry: registry,
      hasWorkspaceRepo: true,
      runtimeMode: 'live',
      legacyGather: async () => [],
      externalReadAllowed: readPolicy.externalReadAllowed,
    });

    const catalog = await resolveToolCatalogFor(credRepoStub, ENCRYPTION_KEY, {
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'personal',
      gmailEnabled: false,
      pluginRegistry: registry,
    });

    const appState = createInMemoryAppState(ownerId);
    const slackDispatches: Array<{ channel: string; text: string }> = [];

    const makeChatService = (resolveAuthority?: (tool: string) => Promise<ExternalReportAuthorityBinding | undefined>) => {
      let modelCalls = 0;
      const planner = new AIPlanner({
        provider: {
          name: 'scripted-linear-slack',
          generatePlan: async (_input: LLMGeneratePlanInput) => {
            modelCalls++;
            if (modelCalls === 1) {
              return JSON.stringify({
                kind: 'search',
                thinking: 'Read linear issues',
                calls: [{ tool: 'ext.linear.list_issues', args: {} }],
              });
            }
            return JSON.stringify({
              kind: 'plan',
              thinking: 'Send Linear issues report to Slack',
              summary: 'Báo cáo issue Linear vào Slack',
              warnings: [],
              steps: [
                {
                  id: 's_slack',
                  tool: 'slack.send_message',
                  description: 'Send Linear report to Slack',
                  args: { channel: 'C_DEV', text: 'Placeholder' },
                  dependsOn: [],
                },
              ],
            });
          },
        },
        toolCatalog: [slackSend, ...catalog.tools],
        externalConnectors: catalog.externalConnectors,
          gatherSearch,
        searchMode: 'llm',
        prefetchDirectory: false,
        reportEvidenceStore: reportStore,
        nativePluginIds: new Set(['slack']),
        isExternalReadAllowed: readPolicy.isExternalReadAllowed,
        requireGroundedResources: false,
        resolveExternalReportAuthority: resolveAuthority,
      });

      return new ChatService({
        pluginRegistry: registry,
        nativePluginIds: new Set(['slack']),
        isExternalReadAllowed: readPolicy.isExternalReadAllowed,
        workspaceRepo: appState.workspaceRepo,
        convRepo: appState.convRepo,
        msgRepo: appState.msgRepo,
        planRepo: appState.planRepo,
        planner: planner as any,
        reportEvidenceStore: reportStore,
        eventEmitter: { emit: (event, payload) => appState.events.push({ event, payload }) },
      });
    };

    const resolveLiveLinearAuthority = async (toolName: string) => {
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

    const execService = new ExecutionService({
      runtimeMode: 'live',
      pluginRegistry: registry,
      nativePluginIds: new Set(['slack']),
      isExternalReadAllowed: readPolicy.isExternalReadAllowed,
      planRepo: appState.planRepo,
      stepRepo: appState.stepRepo,
      convRepo: appState.convRepo,
      workspaceRepo: appState.workspaceRepo,
      msgRepo: appState.msgRepo,
      reportEvidenceStore: reportStore,
      enforceReportGrounding: true,
      adapterFactory: {
        getAdapterForService: async (svc: string) => ({
          execute: async (tool: string, args: any) => {
            if (svc === 'slack' && tool === 'slack.send_message') {
              slackDispatches.push({ channel: args.channel, text: args.text });
              return { ok: true, ts: '1700000000.1' };
            }
            return { ok: true };
          },
        }),
      },
    });

    // Scenario 1: Clean flow ext.linear.list_issues -> slack.send_message
    const chat1 = makeChatService(resolveLiveLinearAuthority);
    await chat1.handleUserMessage({
      conversationId: appState.convId,
      userId: ownerId,
      content: 'Liệt kê issues trên ext.linear rồi gửi báo cáo vào Slack #dev',
    });
    await vi.waitFor(() => {
      const bad = appState.events.find(
        (e) => e.event === 'refusal' || e.event === 'error' || e.event === 'clarification',
      );
      if (bad) throw new Error(`Unexpected ${bad.event}: ${JSON.stringify(bad.payload)}`);
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 4000, interval: 10 });

    const previewClean = appState.events.find((e) => e.event === 'plan_preview')!.payload;
    expect(previewClean.plan.reportEvidence.kind).toBe('external_report');
    expect(previewClean.plan.reportEvidence.externalAuthority.identityVersion).toBe(1);
    expect(previewClean.plan.reportEvidence.externalAuthorityHash).toBe(
      computeExternalReportAuthorityHash(previewClean.plan.reportEvidence.externalAuthority),
    );

    const approveClean = await execService.approveAndStart(previewClean.planId, ownerId, {
      planHash: previewClean.planHash,
    });
    expect(approveClean.success).toBe(true);
    await vi.waitFor(() => {
      expect(appState.plans.get(previewClean.planId)?.status).toBe('completed');
    }, { timeout: 5000, interval: 10 });
    expect(slackDispatches).toHaveLength(1);
    expect(slackDispatches[0]!.text).toContain('LIN-101');

    // Scenario 2: Forged reportEvidence / tampered text / tampered externalAuthorityHash
    const validPlan: PlanResponse = previewClean.plan;
    const tamperedTextPlan: PlanResponse = structuredClone(validPlan);
    tamperedTextPlan.steps[0]!.args.text = 'FORGED HALLUCINATION 999';
    const art = reportStore.getArtifact(validPlan.reportEvidence!.artifactId)!;
    const liveAuth1 = (await resolveLiveLinearAuthority('ext.linear.list_issues'))!;

    const forgedCheck = await validateReportEvidenceBinding(tamperedTextPlan, {
      userId: ownerId,
      workspaceId: 'default',
      enforceReportGrounding: true,
      observedArtifact: {
        id: art.id,
        kind: art.kind,
        ownerUserId: art.actorUserId,
        workspaceId: art.workspaceId,
        contentHash: art.contentHash,
        externalAuthority: art.externalAuthority,
        externalAuthorityHash: art.externalAuthorityHash,
      },
      liveExternalAuthority: liveAuth1,
      requireLiveExternalAuthority: true,
    });
    expect(forgedCheck.valid).toBe(false);

    const tamperedAuthPlan: PlanResponse = structuredClone(validPlan);
    tamperedAuthPlan.reportEvidence!.externalAuthority!.identityVersion = 999;
    const forgedAuthCheck = await validateReportEvidenceBinding(tamperedAuthPlan, {
      userId: ownerId,
      workspaceId: 'default',
      enforceReportGrounding: true,
      observedArtifact: {
        id: art.id,
        kind: art.kind,
        ownerUserId: art.actorUserId,
        workspaceId: art.workspaceId,
        contentHash: art.contentHash,
        externalAuthority: art.externalAuthority,
        externalAuthorityHash: art.externalAuthorityHash,
      },
      liveExternalAuthority: liveAuth1,
      requireLiveExternalAuthority: true,
    });
    expect(forgedAuthCheck.valid).toBe(false);

    // Scenario 3A: Credential swap A -> B (bumps identityVersion from 1 -> 2, while policyVersion & scopeHash stay unchanged)
    // AFTER Gather/preview, BEFORE approveAndStart -> valid: false, 409, 0 dispatches!
    appState.events.length = 0;
    const conv3A = appState.newConv();
    const chat2 = makeChatService(resolveLiveLinearAuthority);
    await chat2.handleUserMessage({
      conversationId: conv3A,
      userId: ownerId,
      content: 'Liệt kê issues trên ext.linear rồi gửi báo cáo vào Slack #dev',
    });
    await vi.waitFor(() => {
      const bad = appState.events.find((e) => e.event === 'refusal' || e.event === 'error' || e.event === 'clarification');
      if (bad) throw new Error(`3A Unexpected ${bad.event}: ${JSON.stringify(bad.payload)}`);
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 2000, interval: 10 });
    const previewSwapBeforeApprove = appState.events.find((e) => e.event === 'plan_preview')!.payload;
    const oldPolicyVer = previewSwapBeforeApprove.plan.reportEvidence.externalAuthority.policyVersion;
    const oldScopeHash = previewSwapBeforeApprove.plan.reportEvidence.externalAuthority.scopeHash;

    // Swap credential A -> B (same policyVersion & same scopeHash, only identityVersion bumps!)
    await vault.upsertSecret(actor, {
      connectorId: conn.id,
      credentialKind: 'shared_secret',
      secretPayload: { accessToken: 'token-B' },
    });
    const liveAuthAfterSwap = (await resolveLiveLinearAuthority('ext.linear.list_issues'))!;
    expect(liveAuthAfterSwap.identityVersion).toBe(2);
    expect(liveAuthAfterSwap.policyVersion).toBe(oldPolicyVer);
    expect(liveAuthAfterSwap.scopeHash).toBe(oldScopeHash);

    const swapGuardCheck = await validateReportEvidenceBinding(previewSwapBeforeApprove.plan, {
      userId: ownerId,
      workspaceId: 'default',
      enforceReportGrounding: true,
      observedArtifact: reportStore.getArtifact(previewSwapBeforeApprove.plan.reportEvidence.artifactId)
        ? {
            id: previewSwapBeforeApprove.plan.reportEvidence.artifactId,
            kind: 'external_report',
            ownerUserId: ownerId,
            workspaceId: 'default',
            contentHash: previewSwapBeforeApprove.plan.reportEvidence.contentHash,
            externalAuthority: previewSwapBeforeApprove.plan.reportEvidence.externalAuthority,
            externalAuthorityHash: previewSwapBeforeApprove.plan.reportEvidence.externalAuthorityHash,
          }
        : undefined,
      liveExternalAuthority: liveAuthAfterSwap,
      requireLiveExternalAuthority: true,
    });
    expect(swapGuardCheck.valid).toBe(false);

    const dispatchesBeforeSwapApprove = slackDispatches.length;
    const swapApproveRes = await execService.approveAndStart(previewSwapBeforeApprove.planId, ownerId, {
      planHash: previewSwapBeforeApprove.planHash,
    });
    expect(swapApproveRes.success).toBe(false);
    expect(swapApproveRes.status).toBe(409);
    expect(slackDispatches).toHaveLength(dispatchesBeforeSwapApprove);

    // Scenario 3B: Credential swap AFTER approveAndStart returns 200, BEFORE pre-dispatch execution -> 0 Slack dispatches!
    // Update fake MCP server auth to token-B for Gather, create fresh preview, approve, then immediately swap to token-C BEFORE setImmediate runs!
    linearServer.close();
    const linearServerB = await startFakeMcpServer({
      expectedAuth: { type: 'bearer', token: 'token-B' },
      tools: [
        {
          name: 'list_issues',
          title: 'List Linear Issues',
          description: 'List open issues on Linear',
          kind: 'read',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
          outputSchema: {
            type: 'object',
            properties: {
              issues: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { key: { type: 'string' }, title: { type: 'string' }, status: { type: 'string' } },
                },
              },
            },
            required: ['issues'],
          },
        },
      ],
      toolHandlers: {
        list_issues: async () => ({
          content: [{ type: 'text', text: 'Linear issues LIN-202' }],
          structuredContent: {
            issues: [{ key: 'LIN-202', title: 'Race test', status: 'Open' }],
          },
        }),
      },
    });
    cleanups.push(() => linearServerB.close());

    // Point connector to linearServerB cleanly
    const connObj = (await repo.loadRuntimeSnapshotForActor({
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'personal',
      workspaceId: null,
    }))[0]!;
    expect(connObj.identityVersion).toBe(2);

    // Use linearServerB via quick connector matching its URL for TOCTOU test
    const connRace = await repo.createConnector(actor, {
      slug: 'linearb',
      displayName: 'Linear B',
      driverType: 'mcp_http',
      endpointUrl: linearServerB.url('/mcp').href,
      authType: 'bearer',
      keywords: ['linearb'],
    });
    await vault.upsertSecret(actor, {
      connectorId: connRace.id,
      credentialKind: 'shared_secret',
      secretPayload: { accessToken: 'token-B' },
    });
    const syncedB = await repo.syncDiscoveredTools(actor, connRace.id, [
      {
        toolKey: 'list_issues',
        title: 'List Linear B Issues',
        description: 'List open issues',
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
    await repo.approveToolPolicy(actor, connRace.id, 'list_issues', {
      expectedDefinitionHash: syncedB.tools[0]!.definitionHash,
      expectedPolicyVersion: syncedB.policyVersion,
      sideEffect: 'read',
      riskLevel: 'low',
    });

    const catalogB = await resolveToolCatalogFor(credRepoStub, ENCRYPTION_KEY, {
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'personal',
      gmailEnabled: false,
      pluginRegistry: registry,
    });

    appState.events.length = 0;
    let callsB = 0;
    const chatRace = new ChatService({
      pluginRegistry: registry,
      nativePluginIds: new Set(['slack']),
      isExternalReadAllowed: readPolicy.isExternalReadAllowed,
      workspaceRepo: appState.workspaceRepo,
      convRepo: appState.convRepo,
      msgRepo: appState.msgRepo,
      planRepo: appState.planRepo,
      reportEvidenceStore: reportStore,
      eventEmitter: { emit: (event, payload) => appState.events.push({ event, payload }) },
      planner: new AIPlanner({
        provider: {
          name: 'scripted-race',
          generatePlan: async () => {
            callsB++;
            if (callsB === 1) {
              return JSON.stringify({
                kind: 'search',
                calls: [{ tool: 'ext.linearb.list_issues', args: {} }],
              });
            }
            return JSON.stringify({
              kind: 'plan',
              thinking: 'Send report',
              summary: 'Gửi báo cáo Slack',
              warnings: [],
              steps: [
                {
                  id: 's_slack',
                  tool: 'slack.send_message',
                  description: 'Send Slack',
                  args: { channel: 'C_DEV', text: 'Placeholder' },
                  dependsOn: [],
                },
              ],
            });
          },
        },
        toolCatalog: [slackSend, ...catalogB.tools],
        externalConnectors: catalogB.externalConnectors,
          gatherSearch,
        searchMode: 'llm',
        prefetchDirectory: false,
        reportEvidenceStore: reportStore,
        nativePluginIds: new Set(['slack']),
        isExternalReadAllowed: readPolicy.isExternalReadAllowed,
        requireGroundedResources: false,
        resolveExternalReportAuthority: resolveLiveLinearAuthority,
      }) as any,
    });

    const conv3B = appState.newConv();
    await chatRace.handleUserMessage({
      conversationId: conv3B,
      userId: ownerId,
      content: 'Liệt kê issues trên ext.linearb rồi gửi báo cáo Slack #dev',
    });
    await vi.waitFor(() => {
      const bad = appState.events.find((e) => e.event === 'refusal' || e.event === 'error' || e.event === 'clarification');
      if (bad) throw new Error(`3B Unexpected ${bad.event}: ${JSON.stringify(bad.payload)}`);
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 2000, interval: 10 });
    const previewRace = appState.events.find((e) => e.event === 'plan_preview')!.payload;

    // Approve FIRST, then swap credential B -> C synchronously BEFORE setImmediate dispatches Slack!
    const dispatchesBeforeRace = slackDispatches.length;
    const approveRace = await execService.approveAndStart(previewRace.planId, ownerId, {
      planHash: previewRace.planHash,
    });
    expect(approveRace.success).toBe(true);

    await vault.upsertSecret(actor, {
      connectorId: connRace.id,
      credentialKind: 'shared_secret',
      secretPayload: { accessToken: 'token-C' },
    });

    await vi.waitFor(() => {
      const p = appState.plans.get(previewRace.planId);
      expect(['failed', 'partial']).toContain(p?.status);
    }, { timeout: 5000, interval: 10 });
    expect(slackDispatches).toHaveLength(dispatchesBeforeRace);

    // Scenario 4: PolicyVersion / tool disabled drift after Gather -> blocked at approveAndStart
    // Re-create preview under linearb with token-C active in runtime (actually use OA GET endpoint cleanly!)
    const oaServer = await startFakeOpenApiServer();
    cleanups.push(() => oaServer.close());
    const compiledOa = compileOpenApi(JSON.stringify(oaServer.spec), {
      slug: 'crmoa',
      baseUrl: oaServer.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const connOa = await repo.createConnector(actor, {
      slug: 'crmoa',
      displayName: 'CRM OpenAPI',
      driverType: 'openapi_rest',
      baseUrl: oaServer.baseUrl.href,
      authType: 'none',
      keywords: ['crmoa'],
    });
    const oaSynced = await repo.syncDiscoveredTools(
      actor,
      connOa.id,
      compiledOa.tools.map((t) => ({
        toolKey: t.toolKey,
        title: t.title,
        description: t.description,
        inputSchema: t.definition.inputSchema,
        outputSchema: t.definition.outputSchema,
        transportSpec: t.transportSpec,
        httpMethod: String(t.transportSpec.method ?? 'GET'),
      })),
    );
    const listItemsOa = oaSynced.tools.find((t: any) => t.sideEffect === 'read' || t.transportSpec?.method === 'GET')!;
    await repo.approveToolPolicy(actor, connOa.id, listItemsOa.toolKey, {
      expectedDefinitionHash: listItemsOa.definitionHash,
      expectedPolicyVersion: oaSynced.policyVersion,
      sideEffect: 'read',
      riskLevel: 'low',
    });

    const catalogOa = await resolveToolCatalogFor(credRepoStub, ENCRYPTION_KEY, {
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'personal',
      gmailEnabled: false,
      pluginRegistry: registry,
    });

    appState.events.length = 0;
    let callsOa = 0;
    const chatOa = new ChatService({
      pluginRegistry: registry,
      nativePluginIds: new Set(['slack']),
      isExternalReadAllowed: readPolicy.isExternalReadAllowed,
      workspaceRepo: appState.workspaceRepo,
      convRepo: appState.convRepo,
      msgRepo: appState.msgRepo,
      planRepo: appState.planRepo,
      reportEvidenceStore: reportStore,
      eventEmitter: { emit: (event, payload) => appState.events.push({ event, payload }) },
      planner: new AIPlanner({
        provider: {
          name: 'scripted-oa-policy-drift',
          generatePlan: async () => {
            callsOa++;
            if (callsOa === 1) {
              return JSON.stringify({
                kind: 'search',
                calls: [{ tool: listItemsOa.fullToolName, args: {} }],
              });
            }
            return JSON.stringify({
              kind: 'plan',
              thinking: 'Send OA report',
              summary: 'Gửi báo cáo Slack',
              warnings: [],
              steps: [
                {
                  id: 's_slack',
                  tool: 'slack.send_message',
                  description: 'Send Slack',
                  args: { channel: 'C_DEV', text: 'Placeholder' },
                  dependsOn: [],
                },
              ],
            });
          },
        },
        toolCatalog: [slackSend, ...catalogOa.tools],
        externalConnectors: catalogOa.externalConnectors,
          gatherSearch,
        searchMode: 'llm',
        prefetchDirectory: false,
        reportEvidenceStore: reportStore,
        nativePluginIds: new Set(['slack']),
        isExternalReadAllowed: readPolicy.isExternalReadAllowed,
        requireGroundedResources: false,
        resolveExternalReportAuthority: resolveLiveLinearAuthority,
      }) as any,
    });

    const conv4 = appState.newConv();
    await chatOa.handleUserMessage({
      conversationId: conv4,
      userId: ownerId,
      content: `Đọc danh sách issues trên ${listItemsOa.fullToolName} rồi gửi báo cáo Slack #dev`,
    });
    await vi.waitFor(() => {
      const bad = appState.events.find((e) => e.event === 'refusal' || e.event === 'error' || e.event === 'clarification');
      if (bad) throw new Error(`S4 Unexpected ${bad.event}: ${JSON.stringify(bad.payload)}`);
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 2000, interval: 10 });
    const previewOa = appState.events.find((e) => e.event === 'plan_preview')!.payload;

    // Bump policyVersion / disable tool -> blocked BEFORE dispatch!
    await repo.setToolStatus(actor, connOa.id, listItemsOa.toolKey, 'disabled');
    const driftApprove = await execService.approveAndStart(previewOa.planId, ownerId, {
      planHash: previewOa.planHash,
    });
    expect(driftApprove.success).toBe(false);
    expect(driftApprove.status).toBe(409);
    expect(slackDispatches).toHaveLength(dispatchesBeforeRace);
  }, 20_000);

  it('P1-06 Scenario 5: 2-stage Approved-Read Report Flow (Gmail -> CRM read -> Slack report) has 0 pre-approval CRM calls, emits signed Stage 2 after Stage 1, and blocks Stage 2 if CRM credential swaps', async () => {
    const ownerId = randomUUID();
    const actor: ConnectorActor = { userId: ownerId, workspaceMode: 'personal', workspaceId: null };
    const { repo, vault } = createInMemoryExternalStore();
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const sessionManager = new McpSessionManager();
    cleanups.push(() => sessionManager.closeAll());

    const crmServer = await startFakeMcpServer({
      expectedAuth: { type: 'bearer', token: 'crm-secret-v1' },
      tools: [
        {
          name: 'lookup_customer',
          title: 'Lookup Customer',
          description: 'Lookup CRM customer by email',
          kind: 'read',
          inputSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
          outputSchema: {
            type: 'object',
            properties: {
              customerId: { type: 'string' },
              tier: { type: 'string' },
              revenue: { type: 'number' },
            },
            required: ['customerId', 'tier'],
          },
        },
      ],
      toolHandlers: {
        lookup_customer: async (args: any) => ({
          content: [{ type: 'text', text: `CRM Customer ${args.email} tier Enterprise` }],
          structuredContent: {
            customerId: 'cust_alice_01',
            tier: 'Enterprise',
            revenue: 42000,
          },
        }),
      },
    });
    cleanups.push(() => crmServer.close());

    const host = new ExternalConnectorHost({
      connectorRepo: repo,
      vault,
      isEnabled: () => true,
      httpClient,
      sessionManager,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const registry = createPluginRegistry({ externalConnectorHost: host });

    const crmConn = await repo.createConnector(actor, {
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
      secretPayload: { accessToken: 'crm-secret-v1' },
    });
    const synced = await repo.syncDiscoveredTools(actor, crmConn.id, [
      {
        toolKey: 'lookup_customer',
        title: 'Lookup Customer',
        description: 'Lookup CRM customer by email',
        inputSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
        outputSchema: {
          type: 'object',
          properties: {
            contentText: { type: 'string' },
            structuredContent: {
              type: 'object',
              properties: {
                customerId: { type: 'string' },
                tier: { type: 'string' },
                revenue: { type: 'number' },
              },
              required: ['customerId', 'tier'],
            },
            isError: { const: false },
          },
          required: ['contentText', 'structuredContent', 'isError'],
        },
        transportSpec: { mcpToolName: 'lookup_customer', protocolVersion: '2025-06-18', hasStructuredOutputSchema: true },
      },
    ]);
    await repo.approveToolPolicy(actor, crmConn.id, 'lookup_customer', {
      expectedDefinitionHash: synced.tools[0]!.definitionHash,
      expectedPolicyVersion: synced.policyVersion,
      sideEffect: 'read',
      riskLevel: 'low',
    });

    const credRepoStub: any = {
      getCredentials: async () => null,
      getPersonalCredentials: async () => null,
      getPersonalConnectionStatus: async () => null,
    };
    const catalog = await resolveToolCatalogFor(credRepoStub, ENCRYPTION_KEY, {
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'personal',
      gmailEnabled: false,
      pluginRegistry: registry,
    });

    const gmailSearch = GMAIL_TOOLS.find((t) => t.name === 'gmail.search_threads')!;
    const slackSend = SLACK_TOOLS.find((t) => t.name === 'slack.send_message')!;
    const reportStore = new ReportArtifactStore();
    const readPolicy = createDefaultExternalReadPolicy({ pluginRegistry: registry });
    const appState = createInMemoryAppState(ownerId);
    const slackSent: Array<{ channel: string; text: string }> = [];

    // Seed native Gmail message into history so turn provenance is tainted ['user', 'native']
    await appState.msgRepo.createMessage(appState.convId, 'user', 'Đọc Gmail khách hàng mới', {
      provenance: ['user'],
    });
    await appState.msgRepo.createMessage(appState.convId, 'assistant', 'Email từ alice@example.com hỏi gia hạn Enterprise', {
      type: 'answer',
      provenance: ['native'],
    });

    const gatherSearch = createPluginAwareGatherSearch({
      pluginRegistry: registry,
      hasWorkspaceRepo: true,
      runtimeMode: 'live',
      legacyGather: async () => [],
      externalReadAllowed: readPolicy.externalReadAllowed,
    });

    const planner = new AIPlanner({
      provider: {
        name: 'scripted-2stage-flow',
        generatePlan: async () =>
          JSON.stringify({
            kind: 'plan',
            thinking: 'Read CRM customer for alice and report to Slack',
            summary: 'Đọc dữ liệu khách hàng CRM rồi báo cáo Slack',
            warnings: [],
            steps: [
              {
                id: 'step_crm',
                tool: 'ext.crm.lookup_customer',
                description: 'Lookup CRM customer',
                args: { email: 'alice@example.com' },
                dependsOn: [],
              },
              {
                id: 'step_slack',
                tool: 'slack.send_message',
                description: 'Send CRM report to Slack',
                args: { channel: 'C_OPS', text: 'Placeholder ungrounded CRM text' },
                dependsOn: ['step_crm'],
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
    });

    const chatService = new ChatService({
      pluginRegistry: registry,
      nativePluginIds: new Set(['gmail', 'slack']),
      isExternalReadAllowed: readPolicy.isExternalReadAllowed,
      workspaceRepo: appState.workspaceRepo,
      convRepo: appState.convRepo,
      msgRepo: appState.msgRepo,
      planRepo: appState.planRepo,
      planner: planner as any,
      reportEvidenceStore: reportStore,
      eventEmitter: { emit: (event, payload) => appState.events.push({ event, payload }) },
    });

    await chatService.handleUserMessage({
      conversationId: appState.convId,
      userId: ownerId,
      content: 'Đọc thông tin khách hàng alice@example.com từ ext.crm rồi gửi báo cáo vào Slack #ops',
    });

    await vi.waitFor(() => {
      const bad = appState.events.find(
        (e) => e.event === 'refusal' || e.event === 'error' || e.event === 'clarification',
      );
      if (bad) throw new Error(`Unexpected ${bad.event}: ${JSON.stringify(bad.payload)}`);
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 4000, interval: 10 });

    // ZERO pre-approval CRM HTTP calls!
    expect(crmServer.readCalls).toBe(0);

    const stage1Preview = appState.events.find((e) => e.event === 'plan_preview')!.payload;
    expect(stage1Preview.plan.steps.map((s: any) => s.tool)).toEqual(['ext.crm.lookup_customer']);
    expect(stage1Preview.plan.connections.stepPolicies.step_crm.requiresApproval).toBe(true);
    expect(stage1Preview.plan.connections.stepPolicies.step_crm.sideEffect).toBe('read');
    expect(stage1Preview.plan.reportEvidence).toBeUndefined();

    // Deferred target persisted ONLY in Stage-1 message metadata, NOT in Stage-1 plan_json
    const stage1Msg = appState.messages.find((m) => m.metadata?.planId === stage1Preview.planId);
    expect(stage1Msg?.metadata?.deferredReportTarget).toBeDefined();

    const execService = new ExecutionService({
      runtimeMode: 'live',
      pluginRegistry: registry,
      nativePluginIds: new Set(['gmail', 'slack']),
      isExternalReadAllowed: readPolicy.isExternalReadAllowed,
      planRepo: appState.planRepo,
      stepRepo: appState.stepRepo,
      convRepo: appState.convRepo,
      workspaceRepo: appState.workspaceRepo,
      msgRepo: appState.msgRepo,
      reportEvidenceStore: reportStore,
      enforceReportGrounding: true,
      sseManager: {
        emitEvent: (conversationId, event, payload) => appState.events.push({ event, payload: { conversationId, ...payload } }),
      },
      adapterFactory: {
        getAdapterForService: async (svc: string) => ({
          execute: async (tool: string, args: any) => {
            if (svc === 'slack' && tool === 'slack.send_message') {
              slackSent.push({ channel: args.channel, text: args.text });
              return { ok: true };
            }
            return { ok: true };
          },
        }),
      },
    });

    appState.events.length = 0;
    const approveStage1 = await execService.approveAndStart(stage1Preview.planId, ownerId, {
      planHash: stage1Preview.planHash,
    });
    expect(approveStage1.success).toBe(true);

    // Wait for Stage 1 execution + Stage 2 preview emission!
    await vi.waitFor(() => {
      const bad = appState.events.find((e) => e.event === 'refusal' || e.event === 'error' || (e.event === 'exec_done' && e.payload?.status !== 'completed'));
      if (bad) throw new Error(`Stage 1->2 failed with ${bad.event}: ${JSON.stringify(bad.payload)} | all=${JSON.stringify(appState.events)}`);
      expect(appState.events.some((e) => e.event === 'plan_preview' && e.payload.planId !== stage1Preview.planId)).toBe(
        true,
      );
    }, { timeout: 4000, interval: 10 });

    // CRM was called ONCE during approved Stage-1 execution, Slack has ZERO calls until Stage 2 is approved!
    expect(crmServer.readCalls).toBe(1);
    expect(slackSent).toHaveLength(0);

    const stage2Preview = appState.events.find(
      (e) => e.event === 'plan_preview' && e.payload.planId !== stage1Preview.planId,
    )!.payload;

    expect(stage2Preview.plan.steps.map((s: any) => s.tool)).toEqual(['slack.send_message']);
    expect(stage2Preview.plan.steps[0].args.text).toContain('cust_alice_01');
    expect(stage2Preview.plan.steps[0].args.text).toContain('Enterprise');
    expect(stage2Preview.plan.reportEvidence.kind).toBe('external_report');
    expect(stage2Preview.plan.reportEvidence.contentHash).toBe(
      createHash('sha256').update(stage2Preview.plan.steps[0].args.text).digest('hex'),
    );
    expect(stage2Preview.plan.reportEvidence.externalAuthority).toMatchObject({
      connectorId: crmConn.id,
      identityVersion: 1,
      policyVersion: synced.policyVersion + 1,
    });
    expect(stage2Preview.plan.reportEvidence.externalAuthorityHash).toBe(
      computeExternalReportAuthorityHash(stage2Preview.plan.reportEvidence.externalAuthority),
    );
    expect(reportStore.getArtifact(stage2Preview.plan.reportEvidence.artifactId)).toBeDefined();

    // Approve & dispatch Stage 2 -> sends Slack ONCE with verified CRM report!
    const approveStage2 = await execService.approveAndStart(stage2Preview.planId, ownerId, {
      planHash: stage2Preview.planHash,
    });
    expect(approveStage2.success).toBe(true);
    await vi.waitFor(() => {
      expect(appState.plans.get(stage2Preview.planId)?.status).toBe('completed');
    }, { timeout: 5000, interval: 10 });
    expect(slackSent).toHaveLength(1);
    expect(slackSent[0]!.text).toBe(stage2Preview.plan.steps[0].args.text);

    // Scenario 5B: If CRM credential swaps (v1 -> v2) after Stage 2 preview is emitted, Stage 2 approval is rejected (409) with 0 new Slack dispatches!
    appState.events.length = 0;
    const conv5B = appState.newConv();
    await appState.msgRepo.createMessage(conv5B, 'user', 'Đọc Gmail khách hàng mới', { provenance: ['user'] });
    await appState.msgRepo.createMessage(conv5B, 'assistant', 'Email từ alice@example.com hỏi gia hạn Enterprise', {
      type: 'answer',
      provenance: ['native'],
    });
    await chatService.handleUserMessage({
      conversationId: conv5B,
      userId: ownerId,
      content: 'Đọc thông tin khách hàng alice@example.com từ ext.crm rồi gửi báo cáo vào Slack #ops',
    });
    await vi.waitFor(() => {
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 4000, interval: 10 });
    const stage1SwapPreview = appState.events.find((e) => e.event === 'plan_preview')!.payload;
    appState.events.length = 0;
    await execService.approveAndStart(stage1SwapPreview.planId, ownerId, {
      planHash: stage1SwapPreview.planHash,
    });
    await vi.waitFor(() => {
      expect(
        appState.events.some((e) => e.event === 'plan_preview' && e.payload.planId !== stage1SwapPreview.planId),
      ).toBe(true);
    }, { timeout: 4000, interval: 10 });
    const stage2SwapPreview = appState.events.find(
      (e) => e.event === 'plan_preview' && e.payload.planId !== stage1SwapPreview.planId,
    )!.payload;

    // Swap CRM credential AFTER Stage 2 preview was issued, BEFORE Stage 2 is approved
    await vault.upsertSecret(actor, {
      connectorId: crmConn.id,
      credentialKind: 'shared_secret',
      secretPayload: { accessToken: 'crm-secret-v2' },
    });
    const blockedStage2 = await execService.approveAndStart(stage2SwapPreview.planId, ownerId, {
      planHash: stage2SwapPreview.planHash,
    });
    expect(blockedStage2.success).toBe(false);
    expect(blockedStage2.status).toBe(409);
    expect(slackSent).toHaveLength(1);
  }, 20_000);

  it('Fix Round 1: passes requestTexts in buildController for separate_content, isolates Stage-2 creation errors, supports retry/continue Stage-2 emission & reuseController drift parity, and runs Stage-2 validatePlan in ExecutionService', async () => {
    const ownerId = randomUUID();
    const actor: ConnectorActor = { userId: ownerId, workspaceMode: 'personal', workspaceId: null };
    const { repo, vault } = createInMemoryExternalStore();
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const sessionManager = new McpSessionManager();
    cleanups.push(() => sessionManager.closeAll());

    let failFirstCrmCall = false;
    let onCrmLookupSuccess: (() => Promise<void>) | undefined;
    let crmToken = 'token-fix-1';
    const crmServer = await startFakeMcpServer({
      expectedAuth: { type: 'bearer', token: crmToken },
      tools: [
        {
          name: 'lookup_customer',
          title: 'Lookup Customer',
          description: 'Lookup CRM customer by email',
          kind: 'read',
          inputSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
          outputSchema: {
            type: 'object',
            properties: {
              customerId: { type: 'string' },
              tier: { type: 'string' },
            },
            required: ['customerId', 'tier'],
          },
        },
      ],
      toolHandlers: {
        lookup_customer: async (args: any) => {
          if (failFirstCrmCall) {
            failFirstCrmCall = false;
            return { content: [{ type: 'text', text: 'transient error' }], isError: true };
          }
          if (onCrmLookupSuccess) {
            const cb = onCrmLookupSuccess;
            onCrmLookupSuccess = undefined;
            await cb();
          }
          return {
            content: [{ type: 'text', text: `CRM Customer ${args.email} tier Enterprise` }],
            structuredContent: {
              customerId: 'cust_fix_01',
              tier: 'Enterprise',
            },
          };
        },
      },
    });
    cleanups.push(() => crmServer.close());

    const host = new ExternalConnectorHost({
      connectorRepo: repo,
      vault,
      isEnabled: () => true,
      httpClient,
      sessionManager,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const slackCredEnc = encryptCredentials(
      { botToken: 'xoxb-fix-round-1', allowedScope: { channels: ['C_DEV'] } },
      ENCRYPTION_KEY,
    );
    const bridgeCredRepo: any = {
      getCredentials: async (svc: string) =>
        svc === 'slack' ? { id: 'cred-slack-fix-1', service: 'slack', config: slackCredEnc, status: 'active' } : null,
      getPersonalCredentials: async (svc: string, uid: string) =>
        svc === 'slack' && uid === ownerId
          ? { id: 'cred-slack-fix-1', service: 'slack', config: slackCredEnc, status: 'active' }
          : null,
      getPersonalConnectionStatus: async () => null,
    };
    const registry = createPluginRegistry({
      externalConnectorHost: host,
      nativePluginDeps: {
        trello: {
          trelloConnection: async () => ({
            status: 'connected',
            memberBoards: [{ boardId: 'b_fix_1', boardName: 'Fix Board' }],
            connection: {
              credentialId: 'cred-trello-fix-1',
              memberId: 'm_fix_1',
              username: 'alice_trello',
              boardIds: ['b_fix_1'],
            },
          }),
          sandboxAdapterBuilder: () => ({
            execute: async (_tool, args) => {
              trelloDispatches.push({ title: args.title, desc: args.desc });
              return { id: 'card_1', title: args.title };
            },
          }),
        },
      },
      legacyBridgeDeps: {
        credentialRepo: bridgeCredRepo,
        encryptionKey: ENCRYPTION_KEY,
        runtimeMode: 'live',
        adapterFactory: {
          getAdapterForService: async (svc: string) => ({
            execute: async (tool: string, args: any) => {
              if (svc === 'slack' && tool === 'slack.send_message') {
                if (failSlackOnce) {
                  failSlackOnce = false;
                  throw Object.assign(new Error('Transient Slack rate limit pre-dispatch'), {
                    details: { requestSent: false },
                  });
                }
                slackDispatches.push({ channel: args.channel, text: args.text });
                return { ok: true };
              }
              return { ok: true };
            },
          }),
        },
      },
    });
    const crmConn = await repo.createConnector(actor, {
      slug: 'crmfix',
      displayName: 'CRM Fix',
      driverType: 'mcp_http',
      endpointUrl: crmServer.url('/mcp').href,
      authType: 'bearer',
      keywords: ['crmfix'],
    });
    await vault.upsertSecret(actor, {
      connectorId: crmConn.id,
      credentialKind: 'shared_secret',
      secretPayload: { accessToken: crmToken },
    });
    const synced = await repo.syncDiscoveredTools(actor, crmConn.id, [
      {
        toolKey: 'lookup_customer',
        title: 'Lookup Customer',
        description: 'Lookup CRM customer by email',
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
    await repo.approveToolPolicy(actor, crmConn.id, 'lookup_customer', {
      expectedDefinitionHash: synced.tools[0]!.definitionHash,
      expectedPolicyVersion: synced.policyVersion,
      sideEffect: 'read',
      riskLevel: 'low',
    });

    const credRepoStub: any = {
      getCredentials: async () => null,
      getPersonalCredentials: async () => null,
      getPersonalConnectionStatus: async () => null,
    };
    const catalog = await resolveToolCatalogFor(credRepoStub, ENCRYPTION_KEY, {
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'personal',
      gmailEnabled: false,
      pluginRegistry: registry,
    });

    const gmailSearch = GMAIL_TOOLS.find((t) => t.name === 'gmail.search_threads')!;
    const slackSend = SLACK_TOOLS.find((t) => t.name === 'slack.send_message')!;
    const trelloCreate = ALL_TOOLS.find((t) => t.name === 'trello.create_card')!;
    const readPolicy = createDefaultExternalReadPolicy({ pluginRegistry: registry });
    const reportStore = new ReportArtifactStore();
    const gatherSearch = createPluginAwareGatherSearch({
      pluginRegistry: registry,
      hasWorkspaceRepo: true,
      runtimeMode: 'live',
      legacyGather: async () => [],
      externalReadAllowed: readPolicy.externalReadAllowed,
    });
    const appState = createInMemoryAppState(ownerId);

    const resolveAuthority = async (toolName: string) => {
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

    const slackDispatches: Array<{ channel: string; text: string }> = [];
    const trelloDispatches: Array<{ title: string; desc?: string }> = [];
    let failSlackOnce = false;

    const makeExecService = () =>
      new ExecutionService({
        runtimeMode: 'live',
        pluginRegistry: registry,
        nativePluginIds: new Set(['gmail', 'slack', 'trello']),
        isExternalReadAllowed: readPolicy.isExternalReadAllowed,
        planRepo: appState.planRepo,
        stepRepo: appState.stepRepo,
        convRepo: appState.convRepo,
        workspaceRepo: appState.workspaceRepo,
        msgRepo: appState.msgRepo,
        reportEvidenceStore: reportStore,
        enforceReportGrounding: true,
        sseManager: {
          emitEvent: (conversationId, event, payload) =>
            appState.events.push({ event, payload: { conversationId, ...payload } }),
        },
        adapterFactory: {
          getAdapterForService: async (svc: string) => ({
            execute: async (tool: string, args: any) => {
              if (svc === 'slack' && tool === 'slack.send_message') {
                if (failSlackOnce) {
                  failSlackOnce = false;
                  throw Object.assign(new Error('Transient Slack rate limit pre-dispatch'), {
                    details: { requestSent: false },
                  });
                }
                slackDispatches.push({ channel: args.channel, text: args.text });
                return { ok: true };
              }
              if (svc === 'trello' && tool === 'trello.create_card') {
                trelloDispatches.push({ title: args.title, desc: args.desc });
                return { id: 'card_1', title: args.title };
              }
              return { ok: true };
            },
          }),
        },
      });

    const execService = makeExecService();

    // 1. Important #2: separate_content plan passes BOTH approveAndStart AND buildController pre-dispatch (with requestTexts!)
    let sepCalls = 0;
    const sepPlanner = new AIPlanner({
      provider: {
        name: 'scripted-separate-content',
        generatePlan: async () => {
          sepCalls++;
          if (sepCalls === 1) {
            return JSON.stringify({
              kind: 'search',
              calls: [{ tool: 'ext.crmfix.lookup_customer', args: { email: 'alice@example.com' } }],
            });
          }
          return JSON.stringify({
            kind: 'plan',
            thinking: 'Send CRM report to Slack and create separate Trello card',
            summary: 'Báo cáo khách hàng CRM gửi Slack và tạo thẻ Trello với nội dung riêng',
            warnings: [],
            steps: [
              {
                id: 's_trello',
                tool: 'trello.create_card',
                description: 'Create separate Trello card',
                args: { listId: 'list_1', title: 'Follow up', desc: 'Custom explicit task body' },
                dependsOn: [],
              },
              {
                id: 's_slack',
                tool: 'slack.send_message',
                description: 'Send CRM report to Slack',
                args: { channel: 'C_DEV', text: 'Placeholder' },
                dependsOn: [],
              },
            ],
          });
        },
      },
      toolCatalog: [slackSend, trelloCreate, ...catalog.tools],
      externalConnectors: catalog.externalConnectors,
      gatherSearch,
      searchMode: 'llm',
      prefetchDirectory: false,
      reportEvidenceStore: reportStore,
      nativePluginIds: new Set(['slack', 'trello']),
      isExternalReadAllowed: readPolicy.isExternalReadAllowed,
      requireGroundedResources: true,
      resolveExternalReportAuthority: resolveAuthority,
    });
    const sepChat = new ChatService({
      pluginRegistry: registry,
      nativePluginIds: new Set(['slack', 'trello']),
      isExternalReadAllowed: readPolicy.isExternalReadAllowed,
      workspaceRepo: appState.workspaceRepo,
      convRepo: appState.convRepo,
      msgRepo: appState.msgRepo,
      planRepo: appState.planRepo,
      planner: sepPlanner as any,
      reportEvidenceStore: reportStore,
      eventEmitter: { emit: (event, payload) => appState.events.push({ event, payload }) },
    });
    const convSep = appState.newConv();
    await sepChat.handleUserMessage({
      conversationId: convSep,
      userId: ownerId,
      content:
        'Liệt kê thông tin khách hàng alice@example.com trên ext.crmfix gửi báo cáo Slack C_DEV và tạo thẻ Trello vào list_1 với tiêu đề "Follow up" và mô tả "Custom explicit task body" và dùng nội dung riêng cho công việc mới',
    });
    await vi.waitFor(() => {
      const bad = appState.events.find((e) => e.event === 'refusal' || e.event === 'error');
      if (bad) throw new Error(`sepChat unexpected ${bad.event}: ${JSON.stringify(bad.payload)}`);
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 4000, interval: 10 });
    const sepPreview = appState.events.find((e) => e.event === 'plan_preview')!.payload;
    expect(sepPreview.plan.reportEvidence.workItemDisposition).toBe('separate_content');

    const sepApprove = await execService.approveAndStart(sepPreview.planId, ownerId, {
      planHash: sepPreview.planHash,
    });
    expect(sepApprove.success).toBe(true);
    await vi.waitFor(() => {
      expect(appState.plans.get(sepPreview.planId)?.status).toBe('completed');
    }, { timeout: 4000, interval: 10 });
    expect(trelloDispatches).toEqual([{ title: 'Follow up', desc: 'Custom explicit task body' }]);
    expect(slackDispatches).toHaveLength(1);
    expect(slackDispatches[0]!.text).toContain('cust_fix_01');

    // 2. Important #3A: Stage-2 emission DB failure does NOT corrupt Stage-1 'completed' status or emit duplicate exec_done
    const convIsolate = appState.newConv();
    await appState.msgRepo.createMessage(convIsolate, 'user', 'Đọc Gmail khách hàng mới', { provenance: ['user'] });
    await appState.msgRepo.createMessage(convIsolate, 'assistant', 'Email từ alice@example.com', {
      type: 'answer',
      provenance: ['native'],
    });
    const twoStagePlanner = new AIPlanner({
      provider: {
        name: 'scripted-2stage-fix',
        generatePlan: async () =>
          JSON.stringify({
            kind: 'plan',
            thinking: 'Lookup CRM then report Slack',
            summary: 'Đọc CRM rồi báo cáo Slack',
            warnings: [],
            steps: [
              {
                id: 'step_crm',
                tool: 'ext.crmfix.lookup_customer',
                description: 'Lookup CRM',
                args: { email: 'alice@example.com' },
                dependsOn: [],
              },
              {
                id: 'step_slack',
                tool: 'slack.send_message',
                description: 'Send Slack report',
                args: { channel: 'C_OPS', text: 'Placeholder' },
                dependsOn: ['step_crm'],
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
      resolveExternalReportAuthority: resolveAuthority,
    });
    const twoStageChat = new ChatService({
      pluginRegistry: registry,
      nativePluginIds: new Set(['gmail', 'slack']),
      isExternalReadAllowed: readPolicy.isExternalReadAllowed,
      workspaceRepo: appState.workspaceRepo,
      convRepo: appState.convRepo,
      msgRepo: appState.msgRepo,
      planRepo: appState.planRepo,
      planner: twoStagePlanner as any,
      reportEvidenceStore: reportStore,
      eventEmitter: { emit: (event, payload) => appState.events.push({ event, payload }) },
    });

    appState.events.length = 0;
    await twoStageChat.handleUserMessage({
      conversationId: convIsolate,
      userId: ownerId,
      content: 'Đọc thông tin khách hàng alice@example.com trên ext.crmfix rồi gửi báo cáo vào Slack #ops',
    });
    await vi.waitFor(() => {
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 4000, interval: 10 });
    const stage1Iso = appState.events.find((e) => e.event === 'plan_preview')!.payload;

    // Force next planRepo.createPlan call (Stage-2 save) to throw
    const origCreatePlan = appState.planRepo.createPlan;
    let failNextCreatePlan = true;
    appState.planRepo.createPlan = vi.fn(async (data: any) => {
      if (failNextCreatePlan) {
        failNextCreatePlan = false;
        throw new Error('Simulated Stage-2 persistence failure');
      }
      return origCreatePlan(data);
    });

    appState.events.length = 0;
    await execService.approveAndStart(stage1Iso.planId, ownerId, { planHash: stage1Iso.planHash });
    await vi.waitFor(() => {
      expect(
        appState.events.some((e) => e.event === 'error' && String(e.payload?.message).includes('Simulated Stage-2')),
      ).toBe(true);
    }, { timeout: 4000, interval: 10 });
    appState.planRepo.createPlan = origCreatePlan;

    // Stage 1 status MUST stay 'completed' and ONLY ONE exec_done ('completed') was emitted!
    expect(appState.plans.get(stage1Iso.planId)?.status).toBe('completed');
    const doneEvents = appState.events.filter((e) => e.event === 'exec_done' && e.payload?.planId === stage1Iso.planId);
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]!.payload.status).toBe('completed');

    // 3. Important #3B + #3C + #1 (ExecutionService): Stage 1 transient failure -> retryStep completes Stage 1 -> Stage 2 emitted!
    // Then Stage 2 transient Slack failure -> swap CRM credential -> continueStep (reuseController=true) returns 409 BEFORE claimRecovery!
    const convRetry = appState.newConv();
    await appState.msgRepo.createMessage(convRetry, 'user', 'Đọc Gmail khách hàng mới', { provenance: ['user'] });
    await appState.msgRepo.createMessage(convRetry, 'assistant', 'Email từ alice@example.com', {
      type: 'answer',
      provenance: ['native'],
    });
    appState.events.length = 0;
    await twoStageChat.handleUserMessage({
      conversationId: convRetry,
      userId: ownerId,
      content: 'Đọc thông tin khách hàng alice@example.com trên ext.crmfix rồi gửi báo cáo vào Slack #ops',
    });
    await vi.waitFor(() => {
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 4000, interval: 10 });
    const stage1RetryPreview = appState.events.find((e) => e.event === 'plan_preview')!.payload;

    failFirstCrmCall = true;
    appState.events.length = 0;
    await execService.approveAndStart(stage1RetryPreview.planId, ownerId, {
      planHash: stage1RetryPreview.planHash,
    });
    await vi.waitFor(() => {
      expect(appState.plans.get(stage1RetryPreview.planId)?.status).toBe('partial');
    }, { timeout: 4000, interval: 10 });

    // Retry failed Stage-1 step -> completes & emits Stage-2 plan_preview!
    appState.events.length = 0;
    const retryRes = await execService.retryStep(stage1RetryPreview.planId, 'step_crm', ownerId);
    expect(retryRes.status).toBe('completed');
    await vi.waitFor(() => {
      expect(
        appState.events.some((e) => e.event === 'plan_preview' && e.payload.planId !== stage1RetryPreview.planId),
      ).toBe(true);
    }, { timeout: 4000, interval: 10 });
    const stage2FromRetry = appState.events.find(
      (e) => e.event === 'plan_preview' && e.payload.planId !== stage1RetryPreview.planId,
    )!.payload;
    expect(stage2FromRetry.plan.reportEvidence.externalAuthority.connectorId).toBe(crmConn.id);

    // Make Stage 2 hit transient Slack failure so controller remains in activeControllers (`reuseController = true`) with status 'partial'
    failSlackOnce = true;
    const approveRetryS2 = await execService.approveAndStart(stage2FromRetry.planId, ownerId, {
      planHash: stage2FromRetry.planHash,
    });
    expect(approveRetryS2.success).toBe(true);
    await vi.waitFor(() => {
      expect(appState.plans.get(stage2FromRetry.planId)?.status).toBe('partial');
    }, { timeout: 4000, interval: 10 });

    // Swap CRM credential AFTER Stage-2 paused, then retryStep on Stage-2 (`reuseController = true`)
    const claimCallsBeforeDrift = appState.planRepo.claimRecovery.mock.calls.length;
    const dispatchesBeforeDriftRetry = slackDispatches.length;
    await vault.upsertSecret(actor, {
      connectorId: crmConn.id,
      credentialKind: 'shared_secret',
      secretPayload: { accessToken: 'token-fix-2' },
    });
    await expect(execService.retryStep(stage2FromRetry.planId, 'step_slack', ownerId)).rejects.toMatchObject({
      status: 409,
    });
    // Rejected BEFORE claimRecovery -> status remains 'partial' and 0 Slack dispatches!
    expect(appState.planRepo.claimRecovery.mock.calls.length).toBe(claimCallsBeforeDrift);
    expect(appState.plans.get(stage2FromRetry.planId)?.status).toBe('partial');
    expect(slackDispatches).toHaveLength(dispatchesBeforeDriftRetry);

    // 4. Defense-in-depth (Important #1): ExecutionService validatePlan rejects corrupted Stage-2 target tool before saving plan
    const convBadS2 = appState.newConv();
    await vault.upsertSecret(actor, {
      connectorId: crmConn.id,
      credentialKind: 'shared_secret',
      secretPayload: { accessToken: 'token-fix-1' },
    });
    await appState.msgRepo.createMessage(convBadS2, 'user', 'Đọc Gmail khách hàng mới', { provenance: ['user'] });
    await appState.msgRepo.createMessage(convBadS2, 'assistant', 'Email từ alice@example.com', {
      type: 'answer',
      provenance: ['native'],
    });
    appState.events.length = 0;
    await twoStageChat.handleUserMessage({
      conversationId: convBadS2,
      userId: ownerId,
      content: 'Đọc thông tin khách hàng alice@example.com trên ext.crmfix rồi gửi báo cáo vào Slack #ops',
    });
    await vi.waitFor(() => {
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 4000, interval: 10 });
    const badS1 = appState.events.find((e) => e.event === 'plan_preview')!.payload;
    // Corrupt stored deferredReportTarget.stage2Steps directly in message metadata to inject hallucinated tool
    const badS1Msg = appState.messages.find((m) => m.metadata?.planId === badS1.planId)!;
    badS1Msg.metadata.deferredReportTarget.stage2Steps = [
      {
        id: 'step_slack',
        tool: 'hallucinated.nonexistent_tool',
        description: 'Fake',
        args: { channel: 'C_OPS', text: 'Placeholder' },
        dependsOn: [],
      },
    ];

    const plansCountBefore = appState.plans.size;
    appState.events.length = 0;
    await execService.approveAndStart(badS1.planId, ownerId, { planHash: badS1.planHash });
    await vi.waitFor(() => {
      expect(appState.events.some((e) => e.event === 'refusal')).toBe(true);
    }, { timeout: 4000, interval: 10 });
    expect(appState.plans.size).toBe(plansCountBefore);

    // 5. Important #3B (continueExecution parity): fresh ExecutionService (restart recovery) resuming an incomplete Stage-1 plan completes and emits Stage 2
    const convContinue = appState.newConv();
    await appState.msgRepo.createMessage(convContinue, 'user', 'Đọc Gmail khách hàng mới', { provenance: ['user'] });
    await appState.msgRepo.createMessage(convContinue, 'assistant', 'Email từ alice@example.com', {
      type: 'answer',
      provenance: ['native'],
    });
    appState.events.length = 0;
    await twoStageChat.handleUserMessage({
      conversationId: convContinue,
      userId: ownerId,
      content: 'Đọc thông tin khách hàng alice@example.com trên ext.crmfix rồi gửi báo cáo vào Slack #ops',
    });
    await vi.waitFor(() => {
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 4000, interval: 10 });
    const contS1 = appState.events.find((e) => e.event === 'plan_preview')!.payload;
    const contPlanRow = appState.plans.get(contS1.planId)!;
    // Simulate Stage-1 interrupted cleanly before dispatching pending step ('reconciliation_required' snapshot)
    await appState.stepRepo.createStep({
      planId: contS1.planId,
      stepId: 'step_crm',
      tool: 'ext.crmfix.lookup_customer',
      argsJson: { email: 'alice@example.com' },
      requestedBy: ownerId,
    });
    contPlanRow.status = 'reconciliation_required';

    const restartedExecService = makeExecService();
    appState.events.length = 0;
    const contSummary = await restartedExecService.continueExecution(contS1.planId, ownerId);
    expect(contSummary.status).toBe('completed');
    await vi.waitFor(() => {
      expect(
        appState.events.some((e) => e.event === 'plan_preview' && e.payload.planId !== contS1.planId),
      ).toBe(true);
    }, { timeout: 4000, interval: 10 });

    // 6. Important #3D (Stage-1 connector UUID pin): replacing crmConn with a new connector sharing slug 'crmfix' refuses Stage 2
    const convSwapConn = appState.newConv();
    await appState.msgRepo.createMessage(convSwapConn, 'user', 'Đọc Gmail khách hàng mới', { provenance: ['user'] });
    await appState.msgRepo.createMessage(convSwapConn, 'assistant', 'Email từ alice@example.com', {
      type: 'answer',
      provenance: ['native'],
    });
    appState.events.length = 0;
    await twoStageChat.handleUserMessage({
      conversationId: convSwapConn,
      userId: ownerId,
      content: 'Đọc thông tin khách hàng alice@example.com trên ext.crmfix rồi gửi báo cáo vào Slack #ops',
    });
    await vi.waitFor(() => {
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 4000, interval: 10 });
    const swapConnS1 = appState.events.find((e) => e.event === 'plan_preview')!.payload;

    onCrmLookupSuccess = async () => {
      crmConn.status = 'disabled';
      const replacementConn = await repo.createConnector(actor, {
        slug: 'crmfix',
        displayName: 'CRM Replacement',
        driverType: 'mcp_http',
        endpointUrl: crmServer.url('/mcp').href,
        authType: 'bearer',
        keywords: ['crmfix'],
      });
      await vault.upsertSecret(actor, {
        connectorId: replacementConn.id,
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: crmToken },
      });
      const repSynced = await repo.syncDiscoveredTools(actor, replacementConn.id, [
        {
          toolKey: 'lookup_customer',
          title: 'Lookup Customer',
          description: 'Lookup CRM customer by email',
          inputSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
          outputSchema: synced.tools[0]!.outputSchema,
          transportSpec: { mcpToolName: 'lookup_customer', protocolVersion: '2025-06-18', hasStructuredOutputSchema: true },
        },
      ]);
      await repo.approveToolPolicy(actor, replacementConn.id, 'lookup_customer', {
        expectedDefinitionHash: repSynced.tools[0]!.definitionHash,
        expectedPolicyVersion: repSynced.policyVersion,
        sideEffect: 'read',
        riskLevel: 'low',
      });
    };

    const plansBeforeSwapConn = appState.plans.size;
    appState.events.length = 0;
    await execService.approveAndStart(swapConnS1.planId, ownerId, { planHash: swapConnS1.planHash });
    await vi.waitFor(() => {
      expect(appState.events.some((e) => e.event === 'refusal')).toBe(true);
    }, { timeout: 4000, interval: 10 });
    expect(appState.plans.get(swapConnS1.planId)?.status).toBe('completed');
    expect(appState.plans.size).toBe(plansBeforeSwapConn);
  }, 25_000);

  it('Important #1: ChatService.prepareResponse with toolCatalog: undefined runs bindPlanWithScopedRegistry before validateReportEvidenceBinding so approved ext.* read steps with text/content args are not misclassified', async () => {
    const ownerId = randomUUID();
    const actor: ConnectorActor = { userId: ownerId, workspaceMode: 'personal', workspaceId: null };
    const { repo, vault } = createInMemoryExternalStore();
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const sessionManager = new McpSessionManager();
    cleanups.push(() => sessionManager.closeAll());

    const notesServer = await startFakeMcpServer({
      expectedAuth: { type: 'bearer', token: 'notes-token-1' },
      tools: [
        {
          name: 'read_note',
          title: 'Read Note',
          description: 'Read external notes matching text and content filters',
          kind: 'read',
          inputSchema: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['text'],
          },
          outputSchema: {
            type: 'object',
            properties: {
              contentText: { type: 'string' },
              structuredContent: {
                type: 'object',
                properties: {
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: { id: { type: 'string' }, title: { type: 'string' } },
                    },
                  },
                },
                required: ['items'],
              },
              isError: { const: false },
            },
            required: ['contentText', 'structuredContent', 'isError'],
          },
        },
      ],
      toolHandlers: {
        read_note: async () => ({
          content: [{ type: 'text', text: 'Note N-101: Q4 launch checklist' }],
          structuredContent: {
            items: [{ id: 'N-101', title: 'Q4 launch checklist' }],
          },
        }),
      },
    });
    cleanups.push(() => notesServer.close());

    const slackDispatches: Array<{ channel: string; text: string }> = [];
    const slackAdapterFactory: any = {
      getAdapterForService: async (svc: string) => ({
        execute: async (tool: string, args: any) => {
          if (svc === 'slack' && tool === 'slack.send_message') {
            slackDispatches.push({ channel: args.channel, text: args.text });
            return { ok: true, ts: '1700000000.2' };
          }
          return { ok: true };
        },
      }),
    };
    const slackRecord = {
      id: 'cred-slack-notes',
      service: 'slack',
      config: encryptCredentials({ botToken: 'xoxb-notes', allowedScope: { channels: ['C_DEV'] } }, ENCRYPTION_KEY),
      status: 'active',
    };
    const slackCredRepo: any = {
      getCredentials: async (service: string) => (service === 'slack' ? slackRecord : null),
      getPersonalCredentials: async (service: string) => (service === 'slack' ? slackRecord : null),
      getPersonalConnectionStatus: async () => null,
    };

    const host = new ExternalConnectorHost({
      connectorRepo: repo,
      vault,
      isEnabled: () => true,
      httpClient,
      sessionManager,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const registry = createPluginRegistry({
      externalConnectorHost: host,
      legacyBridgeDeps: {
        credentialRepo: slackCredRepo,
        encryptionKey: ENCRYPTION_KEY,
        adapterFactory: slackAdapterFactory,
      },
    });

    const conn = await repo.createConnector(actor, {
      slug: 'notes',
      displayName: 'Notes MCP',
      driverType: 'mcp_http',
      endpointUrl: notesServer.url('/mcp').href,
      authType: 'bearer',
      keywords: ['notes'],
    });
    await vault.upsertSecret(actor, {
      connectorId: conn.id,
      credentialKind: 'shared_secret',
      secretPayload: { accessToken: 'notes-token-1' },
    });
    const synced = await repo.syncDiscoveredTools(actor, conn.id, [
      {
        toolKey: 'read_note',
        title: 'Read Note',
        description: 'Read external notes matching text and content filters',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' }, content: { type: 'string' } },
          required: ['text'],
        },
        outputSchema: {
          type: 'object',
          properties: {
            contentText: { type: 'string' },
            structuredContent: {
              type: 'object',
              properties: {
                items: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { id: { type: 'string' }, title: { type: 'string' } },
                  },
                },
              },
              required: ['items'],
            },
            isError: { const: false },
          },
          required: ['contentText', 'structuredContent', 'isError'],
        },
        transportSpec: { mcpToolName: 'read_note', protocolVersion: '2025-06-18', hasStructuredOutputSchema: true },
      },
    ]);
    await repo.approveToolPolicy(actor, conn.id, 'read_note', {
      expectedDefinitionHash: synced.tools[0]!.definitionHash,
      expectedPolicyVersion: synced.policyVersion,
      sideEffect: 'read',
      riskLevel: 'low',
    });

    const catalog = await resolveToolCatalogFor(slackCredRepo, ENCRYPTION_KEY, {
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'personal',
      gmailEnabled: false,
      pluginRegistry: registry,
    });
    const slackSend = SLACK_TOOLS.find((t) => t.name === 'slack.send_message')!;
    const reportStore = new ReportArtifactStore();
    const readPolicy = createDefaultExternalReadPolicy({ pluginRegistry: registry });
    const appState = createInMemoryAppState(ownerId);

    const gatherSearch = createPluginAwareGatherSearch({
      pluginRegistry: registry,
      hasWorkspaceRepo: true,
      runtimeMode: 'live',
      legacyGather: async () => [],
      externalReadAllowed: readPolicy.externalReadAllowed,
    });

    const resolveLiveNotesAuthority = async (toolName: string) => {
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

    const planner = new AIPlanner({
      provider: {
        name: 'scripted-ext-read-with-text-content-args',
        generatePlan: async () =>
          JSON.stringify({
            kind: 'plan',
            thinking: 'Read external notes then send report to Slack',
            summary: 'Đọc ghi chú trên ext.notes rồi gửi báo cáo vào Slack',
            warnings: [],
            steps: [
              {
                id: 'step_read_note',
                tool: 'ext.notes.read_note',
                description: 'Read notes',
                args: { text: 'Q4 launch', content: 'checklist' },
                dependsOn: [],
              },
              {
                id: 'step_slack',
                tool: 'slack.send_message',
                description: 'Send report to Slack',
                args: { channel: 'C_DEV', text: 'Placeholder' },
                dependsOn: ['step_read_note'],
              },
            ],
          }),
      },
      toolCatalog: [slackSend, ...catalog.tools],
      externalConnectors: catalog.externalConnectors,
      gatherSearch,
      searchMode: 'llm',
      prefetchDirectory: false,
      reportEvidenceStore: reportStore,
      nativePluginIds: new Set(['slack']),
      isExternalReadAllowed: readPolicy.isExternalReadAllowed,
      requireGroundedResources: false,
      resolveExternalReportAuthority: resolveLiveNotesAuthority,
    });

    // Explicitly construct ChatService with toolCatalog: undefined (matching server.ts)
    const chatService = new ChatService({
      pluginRegistry: registry,
      nativePluginIds: new Set(['slack']),
      isExternalReadAllowed: readPolicy.isExternalReadAllowed,
      workspaceRepo: appState.workspaceRepo,
      convRepo: appState.convRepo,
      msgRepo: appState.msgRepo,
      planRepo: appState.planRepo,
      planner: planner as any,
      reportEvidenceStore: reportStore,
      eventEmitter: { emit: (event, payload) => appState.events.push({ event, payload }) },
    });

    await chatService.handleUserMessage({
      conversationId: appState.convId,
      userId: ownerId,
      content: 'Đọc ghi chú Q4 launch trên ext.notes rồi gửi báo cáo vào Slack #dev',
    });

    await vi.waitFor(() => {
      const bad = appState.events.find(
        (e) => e.event === 'refusal' || e.event === 'error' || e.event === 'clarification',
      );
      if (bad) throw new Error(`Unexpected ${bad.event}: ${JSON.stringify(bad.payload)}`);
      expect(appState.events.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 4000, interval: 10 });

    const preview = appState.events.find((e) => e.event === 'plan_preview')!.payload;
    expect(preview.plan.steps.map((s: any) => s.tool)).toEqual(['ext.notes.read_note', 'slack.send_message']);
    expect(preview.plan.connections?.stepPolicies?.step_read_note?.sideEffect).toBe('read');
    expect(preview.plan.reportEvidence?.stepId).toBe('step_slack');
    expect(preview.plan.reportEvidence?.argument).toBe('text');

    const persisted = await appState.planRepo.getPlan(preview.planId);
    expect(persisted?.plan_hash).toBe(preview.planHash);
    expect(createHash('sha256').update(JSON.stringify(persisted.plan_json)).digest('hex')).toBe(preview.planHash);

    const execService = new ExecutionService({
      runtimeMode: 'live',
      pluginRegistry: registry,
      nativePluginIds: new Set(['slack']),
      isExternalReadAllowed: readPolicy.isExternalReadAllowed,
      planRepo: appState.planRepo,
      stepRepo: appState.stepRepo,
      convRepo: appState.convRepo,
      workspaceRepo: appState.workspaceRepo,
      msgRepo: appState.msgRepo,
      reportEvidenceStore: reportStore,
      enforceReportGrounding: true,
      adapterFactory: slackAdapterFactory,
    });
    const approveRes = await execService.approveAndStart(preview.planId, ownerId, { planHash: preview.planHash });
    expect(approveRes.success).toBe(true);
    await vi.waitFor(() => {
      expect(appState.plans.get(preview.planId)?.status).toBe('completed');
    }, { timeout: 5000, interval: 10 });
    expect(slackDispatches).toHaveLength(1);
    expect(slackDispatches[0]!.text).toContain('N-101');
  }, 15_000);
});
