import { describe, expect, it, vi } from 'vitest';
import type { ServiceDefinition, ToolDefinition } from '@wap/tool-schemas';
import {
  AIPlanner,
  WorkingMemory,
  canAutoRead,
  classifyGatherBatch,
  classifyToolSourceKind,
  collectInitialTurnSources,
  composeCompletionMessages,
  composeGeminiContents,
  isExternalToolName,
  providerMemory,
  sanitizeMetadataProvenance,
  TurnProvenanceTracker,
  type LLMGeneratePlanInput,
  type LLMProvider,
  type ProvenanceTaggedMessage,
  type SourceKind,
} from '../src/index.js';

const nativeBoardSearchTool: ToolDefinition = {
  name: 'trello.search_boards',
  service: 'trello',
  description: 'Search Trello boards',
  sideEffect: 'read',
  discovers: 'board',
  listable: true,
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

const nativeBoardCreateTool: ToolDefinition = {
  name: 'trello.create_card',
  service: 'trello',
  description: 'Create Trello card',
  sideEffect: 'write',
  riskLevel: 'medium',
  inputSchema: {
    type: 'object',
    properties: {
      listId: { type: 'string', minLength: 1 },
      title: { type: 'string', minLength: 1 },
    },
    required: ['listId', 'title'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object', properties: { id: { type: 'string' }, url: { type: 'string' } } },
};

const nativeGithubPrsTool: ToolDefinition = {
  name: 'github.list_pull_requests',
  service: 'github',
  description: 'List GitHub pull requests',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: { repo: { type: 'string' }, state: { type: 'string' } },
    required: ['repo'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'array',
    items: { type: 'object', properties: { number: { type: 'number' }, title: { type: 'string' } } },
  },
};

const extCrmSearchTool: ToolDefinition = {
  name: 'ext.crm.search',
  service: 'external',
  description: 'Search CRM customer records',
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

const extCrmListableTool: ToolDefinition = {
  ...extCrmSearchTool,
  name: 'ext.crm.list_accounts',
  listable: true,
};

const extCrmWriteTool: ToolDefinition = {
  name: 'ext.crm.update_note',
  service: 'external',
  description: 'Update CRM customer note',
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
  outputSchema: { type: 'object', properties: { id: { type: 'string' } } },
};

const futureNativePluginTool: ToolDefinition = {
  name: 'erp.list_invoices',
  service: 'erp',
  description: 'Read ERP invoices from native plugin',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string' } },
    additionalProperties: false,
  },
  outputSchema: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } },
};

function scriptedProvider(...responses: unknown[]) {
  const inputs: LLMGeneratePlanInput[] = [];
  const provider: LLMProvider = {
    name: 'scripted-provenance-test',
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

const search = (...calls: Array<{ tool: string; args: Record<string, unknown> }>) => ({
  kind: 'search',
  thinking: 'Lookup required entity',
  calls,
});

const ask = (question: string) => ({
  kind: 'clarification',
  question,
  context: 'Need approval or confirmation',
});

const extWritePlan = (customerId = 'cust_1', note = 'hello') => ({
  kind: 'plan',
  thinking: 'Update CRM note after user approval',
  summary: 'Update CRM customer note',
  warnings: [],
  steps: [
    {
      id: 'step_1',
      tool: 'ext.crm.update_note',
      description: 'Update CRM note',
      args: { customerId, note },
      dependsOn: [],
    },
  ],
});

describe('Task 2E: Provenance Tracking & Pre-Gather Gate (C-01, R2-02)', () => {
  describe('provenance primitives & WorkingMemory', () => {
    it('classifies native tools, extensible nativePluginIds, and external ext.* tools generically', () => {
      expect(isExternalToolName('ext.crm.search', 'external')).toBe(true);
      expect(isExternalToolName('ext.crm.search')).toBe(true);
      expect(isExternalToolName('crm.search', 'external')).toBe(true);
      expect(isExternalToolName('trello.search_boards', 'trello')).toBe(false);

      const nativePluginIds = new Set(['erp']);
      expect(classifyToolSourceKind(nativeBoardSearchTool, nativePluginIds)).toBe('native');
      expect(classifyToolSourceKind(futureNativePluginTool, nativePluginIds)).toBe('native');
      expect(classifyToolSourceKind(extCrmSearchTool, nativePluginIds)).toBe('external');
    });

    it('enforces canAutoRead fail-closed across sideEffect, externalReadPolicyAllowed, native, and unknown', () => {
      expect(canAutoRead(nativeBoardCreateTool, new Set(['user']))).toBe(false);
      expect(canAutoRead(extCrmWriteTool, new Set(['user']))).toBe(false);
      expect(canAutoRead(nativeBoardSearchTool, new Set(['user', 'native', 'unknown']))).toBe(true);

      expect(canAutoRead(extCrmSearchTool, new Set(['user']))).toBe(true);
      expect(canAutoRead(extCrmSearchTool, new Set(['user', 'external']))).toBe(true);
      expect(
        canAutoRead(extCrmSearchTool, new Set(['user']), { externalReadPolicyAllowed: false }),
      ).toBe(false);
      expect(canAutoRead(extCrmSearchTool, new Set(['user', 'native']))).toBe(false);
      expect(canAutoRead(extCrmSearchTool, new Set(['user', 'unknown']))).toBe(false);
      expect(canAutoRead(extCrmSearchTool, new Set(['native']))).toBe(false);
    });

    it('keeps TurnProvenanceTracker monotonic and rejects mixed batch in both permutations', () => {
      const tracker = new TurnProvenanceTracker(['user']);
      expect([...tracker.sources]).toEqual(['user']);

      const catalog = [nativeBoardSearchTool, extCrmSearchTool];
      const orderA = tracker.classifyGatherBatch(
        [{ tool: 'trello.search_boards' }, { tool: 'ext.crm.search' }],
        catalog,
      );
      const orderB = classifyGatherBatch(
        [{ tool: 'ext.crm.search' }, { tool: 'trello.search_boards' }],
        catalog,
        new Set<SourceKind>(['user']),
      );

      const permutations = [
        orderA.find((c) => c.tool === 'ext.crm.search')?.allowed ?? true,
        orderB.find((c) => c.tool === 'ext.crm.search')?.allowed ?? true,
      ];
      expect(permutations).toEqual([false, false]);
      expect(orderA.find((c) => c.tool === 'trello.search_boards')?.allowed).toBe(true);
      expect(orderB.find((c) => c.tool === 'trello.search_boards')?.allowed).toBe(true);

      tracker.markBeforeRead(nativeBoardSearchTool);
      expect(tracker.sources.has('native')).toBe(true);
      expect(canAutoRead(extCrmSearchTool, tracker.sources)).toBe(false);
    });

    it('sanitizes metadata provenance strictly and fails closed on untrusted or legacy values', () => {
      expect(sanitizeMetadataProvenance(['user', 'external', 'user'])).toEqual(['user', 'external']);
      expect(sanitizeMetadataProvenance(['native'])).toEqual(['native']);
      expect(sanitizeMetadataProvenance([])).toBeNull();
      expect(sanitizeMetadataProvenance(undefined)).toBeNull();
      expect(sanitizeMetadataProvenance('native')).toBeNull();
      expect(sanitizeMetadataProvenance(['user', 'trusted_bypass'])).toBeNull();
    });

    it('collectInitialTurnSources computes provenance on prompt-visible context only and strips empty helpers', () => {
      const emptyMemory = new WorkingMemory();
      const cleanSources = collectInitialTurnSources({
        userMessage: 'Search Acme in CRM',
        history: [],
        memory: emptyMemory,
        userAccount: undefined,
        workflowDefaults: {},
        reportEvidence: null,
      });
      expect([...cleanSources].sort()).toEqual(['user']);

      const withAccount = collectInitialTurnSources({
        userMessage: 'Search Acme in CRM',
        history: [],
        memory: emptyMemory,
        userAccount: { email: 'alice@example.com' },
      });
      expect(withAccount.has('native')).toBe(true);

      const withWorkflowDefaults = collectInitialTurnSources({
        userMessage: 'Search Acme in CRM',
        history: [],
        memory: emptyMemory,
        workflowDefaults: { github: { repo: 'acme/api' } },
      });
      expect(withWorkflowDefaults.has('native')).toBe(true);
    });

    it('persists WorkingMemory provenance across JSON roundtrip, marks legacy entries unknown, and strips internal labels from prompts', () => {
      const mem = new WorkingMemory();
      expect(mem.toJSON()).toEqual({});
      expect([...mem.getObservedSources()]).toEqual([]);

      mem.setEntity('crm_customer', { id: 'c_1', name: 'Acme' }, ['external']);
      expect([...mem.getObservedSources()]).toEqual(['external']);

      const serialized = JSON.parse(JSON.stringify(mem.toJSON()));
      const restored = new WorkingMemory();
      restored.fromJSON(serialized);
      expect([...restored.getObservedSources()]).toEqual(['external']);

      // Prompt surfaces MUST NEVER leak internal provenance fields
      expect(mem.toPromptString()).not.toContain('__provenance');
      expect(mem.toPromptString()).not.toContain('sourceKinds');
      expect(JSON.stringify(providerMemory(mem.toJSON()))).not.toContain('__provenance');
      expect(JSON.stringify(providerMemory(mem.toJSON()))).not.toContain('sourceKinds');

      // Legacy memory without provenance loads fail-closed as 'unknown'
      const legacy = new WorkingMemory();
      legacy.fromJSON({ board: { id: 'b1', name: 'Frontend' } });
      expect(legacy.getObservedSources().has('unknown')).toBe(true);
    });
  });

  describe('R2-02 isolated AIPlanner barriers', () => {
    it('blocks ext.* gather when history contains ONLY an answer (native OR legacy missing provenance)', async () => {
      let externalCalls = 0;
      const gatherSearch = vi.fn(async ({ tool }) => {
        if (isExternalToolName(tool)) externalCalls++;
        return [{ id: 'cust_1', name: 'Acme' }];
      });

      const histories: ProvenanceTaggedMessage[][] = [
        [{ role: 'assistant', content: 'Your Trello board has 3 cards.', provenance: ['native'] }],
        [{ role: 'assistant', content: 'Previous answer.\n<previous_answer>\nSecret summary\n</previous_answer>' }],
      ];

      for (const history of histories) {
        const { provider, inputs } = scriptedProvider(
          search({ tool: 'ext.crm.search', args: { query: 'Acme' } }),
          extWritePlan(),
        );
        const planner = new AIPlanner({
          provider,
          toolCatalog: [extCrmSearchTool, extCrmWriteTool],
          gatherSearch,
          searchMode: 'llm',
          prefetchDirectory: false,
          requireGroundedResources: false,
        });

        await planner.processMessage({
          userMessage: 'Tra cứu khách hàng Acme trên ext.crm rồi ghi chú',
          history,
          memory: new WorkingMemory(),
        });

        expect(inputs.length).toBeGreaterThanOrEqual(2);
        expect(inputs[1]!.conversationHistory.at(-1)!.content).toMatch(/plan|approval|EXTERNAL_GATHER_APPROVAL_REQUIRED/i);
      }

      expect(externalCalls).toBe(0);
      expect(gatherSearch).not.toHaveBeenCalled();
    });

    it('blocks ext.* gather when history contains ONLY a plan (native OR legacy missing provenance)', async () => {
      let externalCalls = 0;
      const gatherSearch = vi.fn(async ({ tool }) => {
        if (isExternalToolName(tool)) externalCalls++;
        return [{ id: 'cust_1', name: 'Acme' }];
      });

      const planJson = JSON.stringify({
        kind: 'plan',
        thinking: 'Prior native plan',
        summary: 'Create Trello card',
        steps: [{ id: 's1', tool: 'trello.create_card', description: 'Create', args: { listId: 'l1', title: 'Hi' }, dependsOn: [] }],
        warnings: [],
      });

      const histories: ProvenanceTaggedMessage[][] = [
        [{ role: 'assistant', content: planJson, provenance: ['native'] }],
        [{ role: 'assistant', content: planJson }],
      ];

      for (const history of histories) {
        const { provider, inputs } = scriptedProvider(
          search({ tool: 'ext.crm.search', args: { query: 'Acme' } }),
          ask('Please approve plan first'),
        );
        const planner = new AIPlanner({
          provider,
          toolCatalog: [extCrmSearchTool, extCrmWriteTool],
          gatherSearch,
          searchMode: 'llm',
          prefetchDirectory: false,
          requireGroundedResources: false,
        });

        await planner.processMessage({
          userMessage: 'Tra cứu ext.crm cho khách hàng Acme',
          history,
          memory: new WorkingMemory(),
        });

        expect(inputs.length).toBeGreaterThanOrEqual(2);
        expect(inputs[1]!.conversationHistory.at(-1)!.content).toMatch(/EXTERNAL_GATHER_APPROVAL_REQUIRED/i);
      }

      expect(externalCalls).toBe(0);
    });

    it('blocks ext.* gather when history contains ONLY a schedule_proposal (native OR legacy missing provenance)', async () => {
      let externalCalls = 0;
      const gatherSearch = vi.fn(async ({ tool }) => {
        if (isExternalToolName(tool)) externalCalls++;
        return [{ id: 'cust_1', name: 'Acme' }];
      });

      const proposalJson = JSON.stringify({
        kind: 'schedule',
        action: 'create',
        name: 'Daily digest',
        request: 'Tóm tắt bảng Trello mỗi sáng',
        recurrence: { type: 'daily', time: '09:00' },
        summary: 'Tạo lịch tổng hợp Trello',
      });

      const histories: ProvenanceTaggedMessage[][] = [
        [{ role: 'assistant', content: proposalJson, provenance: ['native'] }],
        [{ role: 'assistant', content: proposalJson }],
      ];

      for (const history of histories) {
        const { provider, inputs } = scriptedProvider(
          search({ tool: 'ext.crm.search', args: { query: 'Acme' } }),
          ask('Please approve plan first'),
        );
        const planner = new AIPlanner({
          provider,
          toolCatalog: [extCrmSearchTool, extCrmWriteTool],
          gatherSearch,
          searchMode: 'llm',
          prefetchDirectory: false,
          requireGroundedResources: false,
        });

        await planner.processMessage({
          userMessage: 'Tra cứu ext.crm cho khách hàng Acme',
          history,
          memory: new WorkingMemory(),
        });

        expect(inputs.length).toBeGreaterThanOrEqual(2);
        expect(inputs[1]!.conversationHistory.at(-1)!.content).toMatch(/EXTERNAL_GATHER_APPROVAL_REQUIRED/i);
      }

      expect(externalCalls).toBe(0);
    });

    it('blocks ext.* gather when WorkingMemory is loaded from legacy JSON without provenance', async () => {
      let externalCalls = 0;
      const gatherSearch = vi.fn(async ({ tool }) => {
        if (isExternalToolName(tool)) externalCalls++;
        return [{ id: 'cust_1', name: 'Acme' }];
      });

      const legacyMemory = new WorkingMemory();
      legacyMemory.fromJSON({ board: { id: 'board_1', name: 'Frontend' } });

      const { provider, inputs } = scriptedProvider(
        search({ tool: 'ext.crm.search', args: { query: 'Acme' } }),
        ask('Plan preview required'),
      );
      const planner = new AIPlanner({
        provider,
        toolCatalog: [extCrmSearchTool, extCrmWriteTool],
        gatherSearch,
        searchMode: 'llm',
        prefetchDirectory: false,
        requireGroundedResources: false,
      });

      await planner.processMessage({
        userMessage: 'Tra cứu ext.crm cho khách hàng Acme',
        memory: legacyMemory,
      });

      expect(inputs.length).toBeGreaterThanOrEqual(2);
      expect(inputs[1]!.conversationHistory.at(-1)!.content).toMatch(/EXTERNAL_GATHER_APPROVAL_REQUIRED/i);
      expect(externalCalls).toBe(0);
    });

    it('blocks ext.* gather after prefetch listDirectory executes a native read', async () => {
      let nativeCalls = 0;
      let externalCalls = 0;
      const gatherSearch = vi.fn(async ({ tool }) => {
        if (isExternalToolName(tool)) {
          externalCalls++;
          return [{ id: 'cust_1', name: 'Acme' }];
        }
        nativeCalls++;
        return [{ id: 'board_1', name: 'Frontend' }];
      });

      const { provider } = scriptedProvider(
        search({ tool: 'ext.crm.search', args: { query: 'Acme' } }),
        ask('Plan preview required'),
      );
      const planner = new AIPlanner({
        provider,
        toolCatalog: [nativeBoardSearchTool, extCrmListableTool, extCrmWriteTool],
        gatherSearch,
        searchMode: 'llm',
        prefetchDirectory: true,
        requireGroundedResources: false,
      });

      await planner.processMessage({
        userMessage: 'Kiểm tra Trello và tra cứu ext.crm cho Acme',
        memory: new WorkingMemory(),
      });

      expect(nativeCalls).toBeGreaterThanOrEqual(1);
      expect(externalCalls).toBe(0);
    });

    it('blocks ext.* in rule-based gather() when turn is tainted by native context or native gatherRule', async () => {
      let nativeCalls = 0;
      let externalCalls = 0;
      const gatherSearch = vi.fn(async ({ tool }) => {
        if (isExternalToolName(tool)) {
          externalCalls++;
          return [{ id: 'cust_1', name: 'Acme' }];
        }
        nativeCalls++;
        return [{ id: 'board_1', name: 'Frontend' }];
      });

      const customRegistry: ServiceDefinition[] = [
        {
          id: 'trello',
          name: 'Trello',
          description: 'Trello',
          scopes: [],
          scopeKey: 'boards',
          scopeLabel: 'Board',
          credentialFields: [],
          intentKeywords: ['board', 'trello'],
          gatherRules: [
            {
              entityKey: 'board',
              tool: 'trello.search_boards',
              pattern: /board\s+([A-Za-z0-9_-]+)/i,
            },
          ],
        },
        {
          id: 'external',
          name: 'External CRM',
          description: 'CRM',
          scopes: [],
          scopeKey: 'customers',
          scopeLabel: 'Customer',
          credentialFields: [],
          intentKeywords: ['crm', 'khách hàng'],
          gatherRules: [
            {
              entityKey: 'crm_customer',
              tool: 'ext.crm.search',
              pattern: /customer\s+([A-Za-z0-9_-]+)/i,
            },
          ],
        },
      ];

      const { provider } = scriptedProvider(extWritePlan());
      const planner = new AIPlanner({
        provider,
        toolCatalog: [nativeBoardSearchTool, extCrmSearchTool, extCrmWriteTool],
        serviceRegistry: customRegistry,
        gatherSearch,
        searchMode: 'regex',
        requireGroundedResources: false,
      });

      const response = await planner.processMessage({
        userMessage: 'Kiểm tra board Frontend và customer Acme trên crm',
        memory: new WorkingMemory(),
      });

      expect(nativeCalls).toBe(1);
      expect(externalCalls).toBe(0);
      expect(response.kind).toBe('clarification');
    });

    it('blocks ext.* in mixed runSearches batches regardless of call ordering ([native, ext] vs [ext, native])', async () => {
      const permutations: boolean[] = [];
      let externalCalls = 0;
      let nativeCalls = 0;

      for (const calls of [
        [
          { tool: 'trello.search_boards', args: { query: 'Frontend' } },
          { tool: 'ext.crm.search', args: { query: 'Acme' } },
        ],
        [
          { tool: 'ext.crm.search', args: { query: 'Acme' } },
          { tool: 'trello.search_boards', args: { query: 'Frontend' } },
        ],
      ]) {
        let extRanThisOrder = false;
        const gatherSearch = vi.fn(async ({ tool }) => {
          if (isExternalToolName(tool)) {
            externalCalls++;
            extRanThisOrder = true;
            return [{ id: 'cust_1', name: 'Acme' }];
          }
          nativeCalls++;
          return [{ id: 'board_1', name: 'Frontend' }];
        });

        const { provider } = scriptedProvider(search(...calls), ask('Plan approval needed for CRM'));
        const planner = new AIPlanner({
          provider,
          toolCatalog: [nativeBoardSearchTool, extCrmSearchTool, extCrmWriteTool],
          gatherSearch,
          searchMode: 'llm',
          prefetchDirectory: false,
          requireGroundedResources: false,
        });

        await planner.processMessage({
          userMessage: 'Tìm board Trello Frontend và khách hàng Acme trên ext.crm',
          memory: new WorkingMemory(),
        });

        permutations.push(extRanThisOrder);
      }

      expect(permutations).toEqual([false, false]);
      expect(externalCalls).toBe(0);
      expect(nativeCalls).toBe(2);
    });

    it('blocks ext.* during retry / correction pass after a native read in the same turn', async () => {
      let externalCalls = 0;
      let nativeCalls = 0;
      const gatherSearch = vi.fn(async ({ tool }) => {
        if (isExternalToolName(tool)) {
          externalCalls++;
          return [{ id: 'cust_1', name: 'Acme' }];
        }
        nativeCalls++;
        return [{ id: 'board_1', name: 'Frontend' }];
      });

      const invalidPlanMissingSteps = {
        kind: 'plan',
        thinking: 'Invalid plan triggering validation retry',
        summary: 'Broken',
        steps: [],
        warnings: [],
      };

      const { provider } = scriptedProvider(
        search({ tool: 'trello.search_boards', args: { query: 'Frontend' } }),
        invalidPlanMissingSteps,
        search({ tool: 'ext.crm.search', args: { query: 'Acme' } }),
        ask('Plan preview needed'),
      );

      const planner = new AIPlanner({
        provider,
        toolCatalog: [nativeBoardSearchTool, extCrmSearchTool, extCrmWriteTool],
        gatherSearch,
        searchMode: 'llm',
        prefetchDirectory: false,
        requireGroundedResources: false,
      });

      await planner.processMessage({
        userMessage: 'Tìm board Trello Frontend rồi tra cứu ext.crm Acme',
        memory: new WorkingMemory(),
      });

      expect(nativeCalls).toBe(1);
      expect(externalCalls).toBe(0);
    });

    it('never calls external gatherSearch inside bindReportEvidenceIfApplicable on a tainted turn', async () => {
      let externalCalls = 0;
      const gatherSearch = vi.fn(async ({ tool }) => {
        if (isExternalToolName(tool)) {
          externalCalls++;
          return [{ id: 'cust_1', name: 'Acme' }];
        }
        return [{ number: 1, title: 'Fix auth' }];
      });

      const reportWithExtPlan = {
        kind: 'plan',
        thinking: 'Report PRs and CRM details',
        summary: 'Báo cáo issue và CRM',
        warnings: [],
        steps: [
          {
            id: 'read_crm',
            tool: 'ext.crm.search',
            description: 'Read CRM',
            args: { query: 'Acme' },
            dependsOn: [],
          },
          {
            id: 'notify',
            tool: 'trello.create_card',
            description: 'Create card',
            args: { listId: 'list_1', title: 'Report', desc: 'Pending report' },
            dependsOn: ['read_crm'],
          },
        ],
      };

      const { provider } = scriptedProvider(reportWithExtPlan, ask('Approve plan first'));
      const planner = new AIPlanner({
        provider,
        toolCatalog: [nativeGithubPrsTool, nativeBoardCreateTool, extCrmSearchTool],
        gatherSearch,
        searchMode: 'regex',
        requireGroundedResources: false,
      });

      const taintedHistory: ProvenanceTaggedMessage[] = [
        { role: 'assistant', content: 'Previous native answer', provenance: ['native'] },
      ];

      await planner.processMessage({
        userMessage: 'Lập báo cáo tổng hợp issues và CRM rồi tạo card Trello',
        history: taintedHistory,
        memory: new WorkingMemory(),
      });

      expect(externalCalls).toBe(0);
    });

    it('never leaks internal provenance labels, secrets, or createAdapter into LLM prompts or transport messages', async () => {
      const mem = new WorkingMemory();
      mem.setEntity('crm_customer', { id: 'c_1', name: 'Acme' }, ['external']);

      const history: ProvenanceTaggedMessage[] = [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'CRM customer c_1 found.', provenance: ['user', 'external'] },
      ];

      const { provider, inputs } = scriptedProvider(ask('What next?'));
      const planner = new AIPlanner({
        provider,
        toolCatalog: [extCrmSearchTool, extCrmWriteTool],
        gatherSearch: async () => [],
        searchMode: 'llm',
        prefetchDirectory: false,
        requireGroundedResources: false,
      });

      await planner.processMessage({
        userMessage: 'Update note for Acme on ext.crm',
        history,
        memory: mem,
      });

      expect(inputs).toHaveLength(1);
      const llmInput = inputs[0]!;
      const completionMsgs = composeCompletionMessages(llmInput);
      const geminiMsgs = composeGeminiContents(llmInput);
      const combined = JSON.stringify({ llmInput, completionMsgs, geminiMsgs });

      expect(combined).not.toContain('__provenance');
      expect(combined).not.toContain('sourceKinds');
      expect(combined).not.toContain('memoryProvenance');
      expect(combined).not.toContain('createAdapter');
      expect(combined).not.toContain('ResolvedPluginRuntime');
      expect(combined).not.toMatch(/"provenance"\s*:/);
    });

    it('allows clean pure-external control read when turn has only user/external provenance (cleanExternalCalls === 1)', async () => {
      let cleanExternalCalls = 0;
      const seenProvenances: Array<ReadonlySet<SourceKind> | undefined> = [];
      const gatherSearch = vi.fn(async ({ tool, provenance }) => {
        seenProvenances.push(provenance);
        if (isExternalToolName(tool)) {
          cleanExternalCalls++;
          return [{ id: 'cust_acme', name: 'Acme Corp' }];
        }
        return [];
      });

      const mem = new WorkingMemory();
      // Unnecessary native helper context not active in this external-only turn must be stripped before LLM & provenance check
      mem.setEntity('gmail_account', { email: 'alice@example.com' }, ['native']);

      const { provider, inputs } = scriptedProvider(
        search({ tool: 'ext.crm.search', args: { query: 'Acme' } }),
        {
          kind: 'answer',
          text: 'Found Acme Corp (cust_acme) in CRM.',
        },
      );

      const planner = new AIPlanner({
        provider,
        toolCatalog: [extCrmSearchTool, extCrmWriteTool],
        gatherSearch,
        searchMode: 'llm',
        readAnswers: true,
        prefetchDirectory: false,
        requireGroundedResources: false,
      });

      const result = await planner.processMessage({
        userMessage: 'Tra cứu khách hàng Acme trên ext.crm',
        memory: mem,
      });

      expect(result.kind).toBe('answer');
      expect(cleanExternalCalls).toBe(1);
      expect(seenProvenances[0]?.has('user')).toBe(true);
      expect(seenProvenances[0]?.has('native')).toBe(false);
      expect(seenProvenances[0]?.has('unknown')).toBe(false);
      expect(JSON.stringify(inputs[0]!.workingMemory)).not.toContain('alice@example.com');
    });
  });
});
