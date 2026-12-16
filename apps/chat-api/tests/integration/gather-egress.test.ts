import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  GenericConnectionBinding,
  ServicePlugin,
  ToolDefinition,
} from '@wap/tool-schemas';
import {
  AIPlanner,
  WorkingMemory,
  type LLMGeneratePlanInput,
  type LLMProvider,
  type SourceKind,
} from '@wap/planner';
import {
  createIsolatedTestSchema,
  createSyntheticUser,
  type IsolatedTestContext,
} from '../helpers/jira-test-db.js';
import { ConversationRepo } from '../../src/db/repositories/conversation-repo.js';
import { MessageRepo } from '../../src/db/repositories/message-repo.js';
import { PlanRepo } from '../../src/db/repositories/plan-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { ChatService } from '../../src/services/chat-service.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import { createPluginAwareGatherSearch } from '../../src/services/plugins/gather-dispatch.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const EXT_UUID = '11111111-1111-4111-8111-111111111111';
const EXT_BINDING_KEY = `ext:${EXT_UUID}`;

const extCrmSearchTool: ToolDefinition = {
  name: 'ext.crm.search',
  service: 'external',
  description: 'Search CRM customers',
  sideEffect: 'read',
  discovers: 'crm_customer',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 10 } },
    required: ['query'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'array',
    items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
  },
};

const extCrmWriteTool: ToolDefinition = {
  name: 'ext.crm.update_note',
  service: 'external',
  description: 'Update CRM note',
  sideEffect: 'write',
  riskLevel: 'high',
  inputSchema: {
    type: 'object',
    properties: { customerId: { type: 'string' }, note: { type: 'string' } },
    required: ['customerId', 'note'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object', properties: { id: { type: 'string' } } },
};

const nativeTrelloReadTool: ToolDefinition = {
  name: 'trello.search_boards',
  service: 'trello',
  description: 'Search Trello boards',
  sideEffect: 'read',
  discovers: 'board',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 10 } },
    required: ['query'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'array',
    items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
  },
};

function makeScriptedProvider(...responses: unknown[]) {
  const inputs: LLMGeneratePlanInput[] = [];
  const provider: LLMProvider = {
    name: 'scripted-gather-egress',
    async generatePlan(input) {
      inputs.push({
        ...input,
        conversationHistory: input.conversationHistory.map((m) => ({ ...m })),
        workingMemory: structuredClone(input.workingMemory),
      });
      const next = responses[Math.min(inputs.length - 1, responses.length - 1)];
      return typeof next === 'string' ? next : JSON.stringify(next);
    },
  };
  return { provider, inputs };
}

function makeExternalRegistry(onExecute: (tool: string, args: any) => Promise<any>): PluginRegistry {
  const registry = new PluginRegistry();
  const plugin: ServicePlugin = {
    id: 'external',
    kind: 'external',
    displayName: 'External Connectors',
    description: 'External Connectors',
    ui: { category: 'external', iconKey: 'external', connectMode: 'external_connector' },
    resolveRuntime: async () => {
      const binding: GenericConnectionBinding = {
        pluginId: 'external',
        bindingKey: EXT_BINDING_KEY,
        connectorId: EXT_UUID,
        credentialId: 'cred-ext-1',
        identityVersion: 1,
        endpointOrigin: 'https://crm.example.test',
        authConfigHash: 'a'.repeat(64),
        scopeHash: 'b'.repeat(64),
      };
      return {
        pluginId: 'external',
        tools: [extCrmSearchTool, extCrmWriteTool],
        bindings: { [EXT_BINDING_KEY]: binding },
        toolBindings: {
          'ext.crm.search': EXT_BINDING_KEY,
          'ext.crm.update_note': EXT_BINDING_KEY,
        },
        approvedDefinitionHashes: {
          'ext.crm.search': 'c'.repeat(64),
          'ext.crm.update_note': 'd'.repeat(64),
        },
        createAdapter: async () => ({
          execute: async (tool, args) => onExecute(tool, args),
        }),
      };
    },
  };
  registry.register(plugin);
  return registry;
}

describe.skipIf(!process.env.DATABASE_URL)(
  'Task 2E integration: Gather Egress Gate, DB Provenance Persistence & backupPlanner (PG16)',
  () => {
    let ctx: IsolatedTestContext;
    let pool: pg.Pool;
    let convRepo: ConversationRepo;
    let msgRepo: MessageRepo;
    let planRepo: PlanRepo;
    let workspaceRepo: WorkspaceRepo;

    beforeAll(async () => {
      ctx = await createIsolatedTestSchema();
      await ctx.runAllMigrations();
      pool = ctx.pool;
      convRepo = new ConversationRepo(pool);
      msgRepo = new MessageRepo(pool);
      planRepo = new PlanRepo(pool);
      workspaceRepo = new WorkspaceRepo(pool);
    }, 60_000);

    afterAll(async () => {
      await ctx?.cleanup();
    }, 30_000);

    it('gather-dispatch enforces actor, provenance, workspaceMode, sideEffect, and never delegates ext.* to legacyGather', async () => {
      let adapterCalls = 0;
      let cleanExternalCalls = 0;
      const legacyGather = vi.fn(async ({ tool }) => {
        throw new Error(`legacyGather must NEVER run for ${tool}`);
      });
      const registry = makeExternalRegistry(async (tool) => {
        adapterCalls++;
        if (tool === 'ext.crm.search') cleanExternalCalls++;
        return [{ id: 'cust_1', name: 'Acme Corp' }];
      });

      const gatherSearch = createPluginAwareGatherSearch({
        pluginRegistry: registry,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        legacyGather,
      });

      const userId = await createSyntheticUser(pool, 'Gather Gate User', 'gather-gate');

      // 1. Missing actor -> GATHER_ACTOR_REQUIRED
      await expect(
        gatherSearch({
          tool: 'ext.crm.search',
          args: { query: 'Acme' },
          provenance: new Set<SourceKind>(['user']),
        } as any),
      ).rejects.toThrow(/GATHER_ACTOR_REQUIRED/);

      // 2. Missing provenance -> GATHER_PROVENANCE_REQUIRED
      await expect(
        gatherSearch({
          tool: 'ext.crm.search',
          args: { query: 'Acme' },
          actor: { userId, workspaceMode: 'personal' },
        }),
      ).rejects.toThrow(/GATHER_PROVENANCE_REQUIRED/);

      // 3. Invalid / empty provenance -> GATHER_PROVENANCE_REQUIRED
      await expect(
        gatherSearch({
          tool: 'ext.crm.search',
          args: { query: 'Acme' },
          actor: { userId, workspaceMode: 'personal' },
          provenance: [] as any,
        }),
      ).rejects.toThrow(/GATHER_PROVENANCE_REQUIRED/);

      // 4. Legacy workspaceMode -> WORKSPACE_HEADER_REQUIRED
      await expect(
        gatherSearch({
          tool: 'ext.crm.search',
          args: { query: 'Acme' },
          actor: { userId, workspaceMode: 'legacy' },
          provenance: new Set<SourceKind>(['user']),
        }),
      ).rejects.toThrow(/WORKSPACE_HEADER_REQUIRED/);

      // 5. Provenance containing 'native' -> EXTERNAL_GATHER_APPROVAL_REQUIRED
      await expect(
        gatherSearch({
          tool: 'ext.crm.search',
          args: { query: 'Acme' },
          actor: { userId, workspaceMode: 'personal' },
          provenance: new Set<SourceKind>(['user', 'native']),
        }),
      ).rejects.toThrow(/EXTERNAL_GATHER_APPROVAL_REQUIRED/);

      // 6. Provenance containing 'unknown' -> EXTERNAL_GATHER_APPROVAL_REQUIRED
      await expect(
        gatherSearch({
          tool: 'ext.crm.search',
          args: { query: 'Acme' },
          actor: { userId, workspaceMode: 'personal' },
          provenance: new Set<SourceKind>(['unknown']),
        }),
      ).rejects.toThrow(/EXTERNAL_GATHER_APPROVAL_REQUIRED/);

      // 7. Write tool -> GATHER_WRITE_FORBIDDEN
      await expect(
        gatherSearch({
          tool: 'ext.crm.update_note',
          args: { customerId: 'cust_1', note: 'evil' },
          actor: { userId, workspaceMode: 'personal' },
          provenance: new Set<SourceKind>(['user']),
        }),
      ).rejects.toThrow(/GATHER_WRITE_FORBIDDEN/);

      // 8. Even without external plugin in registry, ext.* NEVER splits by '.' or calls legacyGather
      const emptyGatherSearch = createPluginAwareGatherSearch({
        pluginRegistry: new PluginRegistry(),
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        legacyGather,
      });
      await expect(
        emptyGatherSearch({
          tool: 'ext.crm.search',
          args: { query: 'Acme' },
          actor: { userId, workspaceMode: 'personal' },
          provenance: new Set<SourceKind>(['user']),
        }),
      ).rejects.toThrow();

      expect(adapterCalls).toBe(0);
      expect(legacyGather).not.toHaveBeenCalled();

      // 9. Clean pure-external read succeeds once
      const res = await gatherSearch({
        tool: 'ext.crm.search',
        args: { query: 'Acme' },
        actor: { userId, workspaceMode: 'personal' },
        provenance: new Set<SourceKind>(['user']),
      });
      expect(res).toEqual([{ id: 'cust_1', name: 'Acme Corp' }]);
      expect(cleanExternalCalls).toBe(1);
      expect(legacyGather).not.toHaveBeenCalled();
    });

    it('blocks ext.* after persisted & reloaded answer, plan, schedule_proposal, and legacy working_memory on PG16', async () => {
      const userId = await createSyntheticUser(pool, 'R2-02 PG User', 'r202-pg');
      let externalCalls = 0;
      const registry = makeExternalRegistry(async () => {
        externalCalls++;
        return [{ id: 'cust_1', name: 'Acme Corp' }];
      });
      const legacyGather = vi.fn(async () => [{ id: 'board_1', name: 'Frontend' }]);
      const gatherSearch = createPluginAwareGatherSearch({
        pluginRegistry: registry,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        legacyGather,
      });

      const searchAttemptThenClarify = () =>
        makeScriptedProvider(
          { kind: 'search', thinking: 'Try ext search', calls: [{ tool: 'ext.crm.search', args: { query: 'Acme' } }] },
          { kind: 'clarification', question: 'Approve CRM plan?', context: 'Approval needed' },
        );

      const runTurnWithReload = async (
        seedFn: (convId: string) => Promise<void>,
        prompt = 'Tra cứu ext.crm cho khách hàng Acme',
      ) => {
        const conv = await convRepo.createConversation(userId, { workspaceMode: 'personal' });
        await seedFn(conv.id);

        const { provider } = searchAttemptThenClarify();
        const planner = new AIPlanner({
          provider,
          toolCatalog: [nativeTrelloReadTool, extCrmSearchTool, extCrmWriteTool],
          gatherSearch,
          searchMode: 'llm',
          readAnswers: true,
          prefetchDirectory: false,
          requireGroundedResources: false,
        });

        const events: string[] = [];
        const chatService = new ChatService({
          msgRepo,
          convRepo,
          planRepo,
          workspaceRepo,
          pluginRegistry: registry,
          planner: {
            processMessage: (input) => planner.processMessage(input),
            routeSchedule: (req) => planner.routeSchedule(req),
          },
          eventEmitter: { emit: (ev) => events.push(ev) },
        });

        await chatService.handleUserMessage({
          conversationId: conv.id,
          userId,
          content: prompt,
        });
        await vi.waitFor(() => {
          expect(events.some((e) => ['clarification', 'answer', 'plan_preview', 'refusal', 'error'].includes(e))).toBe(true);
        });
        expect(events).not.toContain('error');
        return conv.id;
      };

      // Case A: DB persisted answer (both server-tagged native AND legacy untagged)
      await runTurnWithReload(async (convId) => {
        await msgRepo.createMessage(convId, 'user', 'Check Trello');
        await msgRepo.createMessage(convId, 'assistant', 'Found board Frontend', {
          type: 'answer',
          provenance: ['user', 'native'],
        });
      });
      await runTurnWithReload(async (convId) => {
        await msgRepo.createMessage(convId, 'user', 'Check Trello');
        await msgRepo.createMessage(convId, 'assistant', 'Legacy answer without provenance', {
          type: 'answer',
        });
      });

      // Case B: DB persisted plan (both tagged native AND legacy untagged)
      await runTurnWithReload(async (convId) => {
        await msgRepo.createMessage(convId, 'user', 'Create card');
        await msgRepo.createMessage(convId, 'assistant', 'Kế hoạch: Tạo thẻ', {
          type: 'plan',
          provenance: ['user', 'native'],
          plan: { kind: 'plan', thinking: 't', summary: 's', steps: [], warnings: [] },
        });
      });
      await runTurnWithReload(async (convId) => {
        await msgRepo.createMessage(convId, 'user', 'Create card');
        await msgRepo.createMessage(convId, 'assistant', 'Kế hoạch: Tạo thẻ cũ', {
          type: 'plan',
          plan: { kind: 'plan', thinking: 't', summary: 's', steps: [], warnings: [] },
        });
      });

      // Case C: DB persisted schedule_proposal (both tagged native AND legacy untagged)
      await runTurnWithReload(async (convId) => {
        await msgRepo.createMessage(convId, 'user', 'Schedule digest');
        await msgRepo.createMessage(convId, 'assistant', 'Đề xuất lịch Trello', {
          type: 'schedule_proposal',
          provenance: ['user', 'native'],
          proposal: {
            kind: 'schedule',
            action: 'create',
            name: 'Digest',
            request: 'Tóm tắt Trello',
            recurrence: { type: 'daily', time: '09:00' },
            summary: 'Đề xuất lịch',
          },
        });
      });
      await runTurnWithReload(async (convId) => {
        await msgRepo.createMessage(convId, 'user', 'Schedule digest');
        await msgRepo.createMessage(convId, 'assistant', 'Đề xuất lịch cũ', {
          type: 'schedule_proposal',
          proposal: {
            kind: 'schedule',
            action: 'create',
            name: 'Digest',
            request: 'Tóm tắt Trello',
            recurrence: { type: 'daily', time: '09:00' },
            summary: 'Đề xuất lịch cũ',
          },
        });
      });

      // Case D: Legacy untagged working_memory row
      await runTurnWithReload(async (convId) => {
        await msgRepo.createMessage(convId, 'system', '', {
          type: 'working_memory',
          state: { board: { id: 'board_1', name: 'Frontend' } },
        });
      });

      // Case E: Forged client/forged metadata provenance on user message and assistant message
      await runTurnWithReload(async (convId) => {
        await msgRepo.createMessage(convId, 'user', 'Spoofed user', { provenance: ['user'] });
        await msgRepo.createMessage(convId, 'assistant', 'Spoofed assistant', {
          type: 'answer',
          provenance: ['trusted_bypass'] as any,
        });
      });

      expect(externalCalls).toBe(0);
    });

    it('enforces the exact same provenance barrier on backupPlanner and persists server-computed provenance in PG16', async () => {
      const userId = await createSyntheticUser(pool, 'Backup Planner User', 'backup-prov');
      let externalCalls = 0;
      let cleanExternalCalls = 0;
      const registry = makeExternalRegistry(async () => {
        externalCalls++;
        cleanExternalCalls++;
        return [{ id: 'cust_acme', name: 'Acme Corp' }];
      });
      const gatherSearch = createPluginAwareGatherSearch({
        pluginRegistry: registry,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        legacyGather: vi.fn(async () => [{ id: 'board_1', name: 'Frontend' }]),
      });

      // 1. backupPlanner (requireGroundedResources: false, just like server.ts) rejects tainted external read
      const taintedProvider = makeScriptedProvider(
        { kind: 'search', thinking: 'Search CRM', calls: [{ tool: 'ext.crm.search', args: { query: 'Acme' } }] },
        { kind: 'clarification', question: 'Please approve CRM plan', context: 'Approval required' },
      );
      const backupPlanner = new AIPlanner({
        provider: taintedProvider.provider,
        toolCatalog: [nativeTrelloReadTool, extCrmSearchTool, extCrmWriteTool],
        gatherSearch,
        requireGroundedResources: false,
        searchMode: 'llm',
        prefetchDirectory: false,
      });

      await backupPlanner.processMessage({
        userMessage: 'Tra cứu ext.crm cho Acme',
        history: [{ role: 'assistant', content: 'Native context without tag' }],
        memory: new WorkingMemory(),
        actor: { userId, workspaceMode: 'personal' },
      });
      expect(externalCalls).toBe(0);

      // 2. Clean pure-external turn via ChatService (even with Gmail connected) persists server-computed provenance and reaches cleanExternalCalls === 1
      const conv = await convRepo.createConversation(userId, { workspaceMode: 'personal' });
      const cleanProvider = makeScriptedProvider(
        { kind: 'search', thinking: 'Lookup Acme in CRM', calls: [{ tool: 'ext.crm.search', args: { query: 'Acme' } }] },
        { kind: 'answer', text: 'Acme Corp is active.', provenance: ['user'] }, // model tries to spoof provenance!
      );
      const cleanPlanner = new AIPlanner({
        provider: cleanProvider.provider,
        toolCatalog: [extCrmSearchTool, extCrmWriteTool],
        gatherSearch,
        searchMode: 'llm',
        readAnswers: true,
        prefetchDirectory: false,
        requireGroundedResources: false,
      });

      const events: string[] = [];
      const chatService = new ChatService({
        msgRepo,
        convRepo,
        planRepo,
        workspaceRepo,
        pluginRegistry: registry,
        gmailConnection: async () => ({ credentialId: 'gmail-1', email: 'owner@example.test' }),
        planner: {
          processMessage: (input) => cleanPlanner.processMessage(input),
          routeSchedule: (req) => cleanPlanner.routeSchedule(req),
        },
        eventEmitter: { emit: (ev) => events.push(ev) },
      });

      await chatService.handleUserMessage({
        conversationId: conv.id,
        userId,
        content: 'Tra cứu khách hàng Acme trên ext.crm',
      });

      await vi.waitFor(() => {
        expect(events).toContain('answer');
      });

      expect(cleanExternalCalls).toBe(1);
      const savedMessages = await msgRepo.listMessages(conv.id);
      const answerMsg = savedMessages.find((m) => m.metadata?.type === 'answer');
      expect(answerMsg?.metadata?.provenance).toEqual(['user', 'external']);

      // Confirm server.ts wires createPluginAwareGatherSearch into both backupPlanner & AIPlanner
      const serverSrc = readFileSync(join(REPO_ROOT, 'apps/chat-api/src/server.ts'), 'utf8');
      expect(serverSrc).toContain('createPluginAwareGatherSearch(');
      expect(serverSrc).toContain('backupPlanner = new AIPlanner');
    });
  },
);
