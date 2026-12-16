import { describe, expect, it } from 'vitest';
import {
  SLACK_TOOLS,
  type PlanStep,
  type ServiceDefinition,
  type ToolDefinition,
} from '@wap/tool-schemas';
import {
  AIPlanner,
  ReportArtifactStore,
  WorkingMemory,
  validateAsyncOrder,
  validatePlan,
  type LLMGeneratePlanInput,
  type LLMProvider,
} from '../src/index.js';

const slackSendTool = SLACK_TOOLS.find((t) => t.name === 'slack.send_message')!;

const extStartJobTool: ToolDefinition = {
  name: 'ext.jobs.start',
  service: 'external',
  description: 'Start async job (supports HTTP 202 Accepted)',
  sideEffect: 'write',
  riskLevel: 'medium',
  inputSchema: {
    type: 'object',
    properties: {
      jobKind: { type: 'string' },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      statusCode: { type: 'integer' },
      deliveryState: { type: 'string' },
      location: { type: 'string' },
      data: {
        type: 'object',
        properties: { id: { type: 'string' } },
      },
    },
    required: ['statusCode', 'deliveryState', 'data'],
  },
};

const extReadStatusTool: ToolDefinition = {
  name: 'ext.jobs.read_status',
  service: 'external',
  description: 'Read external job status',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      status: { type: 'string' },
    },
  },
};

const extMcpReadTool: ToolDefinition = {
  name: 'ext.crm.lookup_contact',
  service: 'external',
  description: 'Lookup CRM contact via MCP',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      email: { type: 'string' },
    },
    required: ['email'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      contentText: { type: 'string' },
      isError: { const: false },
    },
    required: ['contentText', 'isError'],
  },
};

const extAsyncReadService: ServiceDefinition = {
  id: 'ext.jobs',
  name: 'External Jobs',
  description: 'External job runner',
  scopes: [],
  scopeKey: 'connector',
  scopeLabel: 'Connector',
  credentialFields: [],
  intentKeywords: ['jobs', 'ext.jobs'],
  gatherRules: [
    {
      entityKey: 'job',
      tool: 'ext.jobs.read_status',
      pattern: /job\s+([a-z0-9_-]+)/iu,
    },
  ],
};

function scriptedProvider(...responses: unknown[]) {
  const inputs: LLMGeneratePlanInput[] = [];
  const provider: LLMProvider = {
    name: 'scripted-async-deps',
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

describe('Task 3D: terminalOnlyTools & async dependency validation (P1-05, R2-06)', () => {
  const catalog = [extStartJobTool, extReadStatusTool, extMcpReadTool, slackSendTool];
  const terminalOnlyTools = new Set<string>(['ext.jobs.start']);

  it('validateAsyncOrder and validatePlan reject any step after terminalOnlyTools (dependsOn, $ref, $template, or later order)', () => {
    const viaDependsOn: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'ext.jobs.start',
        description: 'Start export job',
        args: { jobKind: 'export' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'slack.send_message',
        description: 'Notify Slack after export',
        args: { channel: 'C123', text: 'Done' },
        dependsOn: ['step_1'],
      },
    ];
    expect(validateAsyncOrder(viaDependsOn, terminalOnlyTools)).toMatch(/step_1|ext\.jobs\.start|202|terminal/i);
    const resDependsOn = validatePlan(
      JSON.stringify({
        kind: 'plan',
        thinking: 'Run export then notify Slack',
        summary: 'Export and notify',
        warnings: [],
        steps: viaDependsOn,
      }),
      catalog,
      { terminalOnlyTools },
    );
    expect(resDependsOn.valid).toBe(false);
    if (!resDependsOn.valid) expect(resDependsOn.layer).toBe('semantic');

    const viaRef: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'ext.jobs.start',
        description: 'Start export job',
        args: { jobKind: 'export' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'slack.send_message',
        description: 'Send location ref to Slack',
        args: { channel: 'C123', text: { $ref: 'step_1.output.location' } },
        dependsOn: [],
      },
    ];
    expect(validateAsyncOrder(viaRef, terminalOnlyTools)).toBeTruthy();
    expect(
      validatePlan(
        JSON.stringify({
          kind: 'plan',
          thinking: 'Pass $ref to Slack',
          summary: 'Export and notify',
          warnings: [],
          steps: viaRef,
        }),
        catalog,
        { terminalOnlyTools },
      ).valid,
    ).toBe(false);

    const viaTemplate: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'ext.jobs.start',
        description: 'Start export job',
        args: { jobKind: 'export' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'slack.send_message',
        description: 'Send template to Slack',
        args: { channel: 'C123', text: { $template: 'Job ${step_1.output.data.id} started' } },
        dependsOn: [],
      },
    ];
    expect(validateAsyncOrder(viaTemplate, terminalOnlyTools)).toBeTruthy();
    expect(
      validatePlan(
        JSON.stringify({
          kind: 'plan',
          thinking: 'Pass $template to Slack',
          summary: 'Export and notify',
          warnings: [],
          steps: viaTemplate,
        }),
        catalog,
        { terminalOnlyTools },
      ).valid,
    ).toBe(false);

    const viaOrderOnly: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'ext.jobs.start',
        description: 'Start export job',
        args: { jobKind: 'export' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'slack.send_message',
        description: 'Independent later Slack message',
        args: { channel: 'C123', text: 'Triggered' },
        dependsOn: [],
      },
    ];
    expect(validateAsyncOrder(viaOrderOnly, terminalOnlyTools)).toBeTruthy();
    expect(
      validatePlan(
        JSON.stringify({
          kind: 'plan',
          thinking: 'Run Slack after async job in sequential order',
          summary: 'Export and notify',
          warnings: [],
          steps: viaOrderOnly,
        }),
        catalog,
        { terminalOnlyTools },
      ).valid,
    ).toBe(false);
  });

  it('validateAsyncOrder and validatePlan allow terminalOnlyTools at the final step', () => {
    const singleFinal: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'ext.jobs.start',
        description: 'Start async job',
        args: { jobKind: 'export' },
        dependsOn: [],
      },
    ];
    expect(validateAsyncOrder(singleFinal, terminalOnlyTools)).toBeNull();
    expect(
      validatePlan(
        JSON.stringify({
          kind: 'plan',
          thinking: 'Only start async job',
          summary: 'Start async job',
          warnings: [],
          steps: singleFinal,
        }),
        catalog,
        { terminalOnlyTools },
      ).valid,
    ).toBe(true);

    const readThenFinalAsync: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'ext.jobs.read_status',
        description: 'Read status first',
        args: { query: 'latest' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'ext.jobs.start',
        description: 'Start async job at end',
        args: { jobKind: 'export' },
        dependsOn: ['step_1'],
      },
    ];
    expect(validateAsyncOrder(readThenFinalAsync, terminalOnlyTools)).toBeNull();
    expect(
      validatePlan(
        JSON.stringify({
          kind: 'plan',
          thinking: 'Read then start async job as final step',
          summary: 'Read then start async job',
          warnings: [],
          steps: readThenFinalAsync,
        }),
        catalog,
        { terminalOnlyTools },
      ).valid,
    ).toBe(true);
  });

  it('AIPlanner threads terminalOnlyTools into BOTH initial validation AND retry/repair turns (processMessage + planWithSearch, P1-05)', async () => {
    const invalidPlan1 = {
      kind: 'plan',
      thinking: 'Start async job then notify Slack',
      summary: 'Start and notify',
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'ext.jobs.start',
          description: 'Start job',
          args: { jobKind: 'export' },
          dependsOn: [],
        },
        {
          id: 'step_2',
          tool: 'slack.send_message',
          description: 'Send Slack',
          args: { channel: 'C123', text: 'Started' },
          dependsOn: ['step_1'],
        },
      ],
    };
    const invalidPlan2 = {
      kind: 'plan',
      thinking: 'Still put Slack after async job via $template',
      summary: 'Start and notify',
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'ext.jobs.start',
          description: 'Start job',
          args: { jobKind: 'export' },
          dependsOn: [],
        },
        {
          id: 'step_2',
          tool: 'slack.send_message',
          description: 'Send Slack template',
          args: { channel: 'C123', text: { $template: 'Job ${step_1.output.location}' } },
          dependsOn: [],
        },
      ],
    };
    const repairedPlan = {
      kind: 'plan',
      thinking: 'Only run the terminal async job step',
      summary: 'Start async job',
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'ext.jobs.start',
          description: 'Start job',
          args: { jobKind: 'export' },
          dependsOn: [],
        },
      ],
    };

    // 1. Regex mode: invalid on both attempt 1 and repair attempt 2 -> rejects after retry
    const bothInvalidRegex = scriptedProvider(invalidPlan1, invalidPlan2);
    const plannerOpts = new AIPlanner({
      provider: bothInvalidRegex.provider,
      toolCatalog: catalog,
      requireGroundedResources: false,
      terminalOnlyTools,
    });
    await expect(
      plannerOpts.processMessage({
        userMessage: 'Run ext.jobs.start export and send slack message',
        memory: new WorkingMemory(),
      }),
    ).rejects.toThrow(/Validation failed after retry: \[semantic\]/);
    expect(bothInvalidRegex.inputs).toHaveLength(2);
    expect(bothInvalidRegex.inputs[1]!.conversationHistory.at(-1)?.content).toMatch(
      /failed validation \(semantic error\)/i,
    );

    // 2. Regex mode with per-turn ProcessMessageInput.terminalOnlyTools: attempt 1 rejected, attempt 2 repaired -> succeeds
    const repairedRegex = scriptedProvider(invalidPlan1, repairedPlan);
    const plannerTurnInput = new AIPlanner({
      provider: repairedRegex.provider,
      toolCatalog: catalog,
      requireGroundedResources: false,
    });
    const resTurn = await plannerTurnInput.processMessage({
      userMessage: 'Run ext.jobs.start export and send slack message',
      memory: new WorkingMemory(),
      terminalOnlyTools,
    });
    expect(resTurn.kind).toBe('plan');
    if (resTurn.kind === 'plan') {
      expect(resTurn.steps).toHaveLength(1);
      expect(resTurn.steps[0]!.tool).toBe('ext.jobs.start');
    }
    expect(repairedRegex.inputs).toHaveLength(2);

    // 3. Multi-round planWithSearch (LLM search mode): rejects BOTH attempt 1 and repair attempt 2 when post-202 step remains
    const bothInvalidLlm = scriptedProvider(invalidPlan1, invalidPlan2);
    const plannerLlm = new AIPlanner({
      provider: bothInvalidLlm.provider,
      toolCatalog: catalog,
      searchMode: 'llm',
      prefetchDirectory: false,
      requireGroundedResources: false,
      isExternalReadAllowed: () => true,
    });
    await expect(
      plannerLlm.processMessage({
        userMessage: 'Run ext.jobs.start export and send slack message',
        memory: new WorkingMemory(),
        terminalOnlyTools,
      }),
    ).rejects.toThrow(/Validation failed after retry: \[semantic\]/);
    expect(bothInvalidLlm.inputs).toHaveLength(2);

    // 4. Multi-round planWithSearch repairs cleanly when attempt 2 places async step at the end
    const repairedLlm = scriptedProvider(invalidPlan1, repairedPlan);
    const plannerLlmRepaired = new AIPlanner({
      provider: repairedLlm.provider,
      toolCatalog: catalog,
      searchMode: 'llm',
      prefetchDirectory: false,
      requireGroundedResources: false,
      isExternalReadAllowed: () => true,
    });
    const llmSuccess = await plannerLlmRepaired.processMessage({
      userMessage: 'Run ext.jobs.start export and send slack message',
      memory: new WorkingMemory(),
      terminalOnlyTools,
    });
    expect(llmSuccess.kind).toBe('plan');
    expect(repairedLlm.inputs).toHaveLength(2);
  });

  it('halts Gather immediately on REST HTTP 202 without returning evidence or re-calling, distinct from MCP notification 202', async () => {
    // 1. searchMode: 'llm' where gatherSearch returns REST 202 envelope
    let restLlmGatherCalls = 0;
    const llmSearchFirst = scriptedProvider(
      {
        kind: 'search',
        calls: [{ tool: 'ext.jobs.read_status', args: { query: 'job-42' } }],
      },
      {
        kind: 'answer',
        text: 'Should never reach answer after 202',
      },
    );
    const llmEvidenceStore = new ReportArtifactStore();
    const llmPlanner = new AIPlanner({
      provider: llmSearchFirst.provider,
      toolCatalog: catalog,
      searchMode: 'llm',
      prefetchDirectory: false,
      readAnswers: true,
      requireGroundedResources: false,
      reportEvidenceStore: llmEvidenceStore,
      isExternalReadAllowed: () => true,
      gatherSearch: async () => {
        restLlmGatherCalls++;
        return {
          statusCode: 202,
          deliveryState: 'accepted_async',
          location: 'https://api.example.test/jobs/job-42',
          retryAfter: '5',
          data: null,
        };
      },
    });
    const llmMemory = new WorkingMemory();
    const llmOutcome = await llmPlanner.processMessage({
      userMessage: 'Check ext.jobs.read_status for job-42',
      memory: llmMemory,
    });
    expect(llmOutcome.kind).toBe('clarification');
    if (llmOutcome.kind === 'clarification') {
      expect(llmOutcome.context).toMatch(/ACCEPTED_ASYNC|202/);
    }
    expect(restLlmGatherCalls).toBe(1);
    expect(llmSearchFirst.inputs).toHaveLength(1);
    expect(llmMemory.getEntity('__observed')).toBeUndefined();

    // 2. searchMode: 'regex' gather() where gatherSearch throws ACCEPTED_ASYNC error (like gather-dispatch.ts)
    let restRegexGatherCalls = 0;
    const regexProvider = scriptedProvider({
      kind: 'plan',
      thinking: 'Never called',
      summary: 'Never called',
      warnings: [],
      steps: [],
    });
    const regexPlanner = new AIPlanner({
      provider: regexProvider.provider,
      toolCatalog: catalog,
      serviceRegistry: [extAsyncReadService],
      searchMode: 'regex',
      requireGroundedResources: false,
      isExternalReadAllowed: () => true,
      gatherSearch: async () => {
        restRegexGatherCalls++;
        throw Object.assign(new Error('ACCEPTED_ASYNC: HTTP 202 Accepted'), {
          code: 'ACCEPTED_ASYNC',
          category: 'UNKNOWN',
          details: {
            code: 'ACCEPTED_ASYNC',
            deliveryState: 'accepted_async',
            requestSent: true,
            statusCode: 202,
            location: 'https://api.example.test/jobs/job-99',
          },
        });
      },
    });
    const regexMemory = new WorkingMemory();
    const regexOutcome = await regexPlanner.processMessage({
      userMessage: 'Check ext.jobs job job-99',
      memory: regexMemory,
    });
    expect(regexOutcome.kind).toBe('clarification');
    expect(restRegexGatherCalls).toBe(1);
    expect(regexProvider.inputs).toHaveLength(0);
    expect(regexMemory.getEntity('job')).toBeUndefined();

    // 3. Contrast: MCP notifications/initialized returns HTTP 202 ACK internally, then tools/call returns McpToolOutputEnvelope -> succeeds normally!
    let mcpGatherCalls = 0;
    const mcpProvider = scriptedProvider(
      {
        kind: 'search',
        calls: [{ tool: 'ext.crm.lookup_contact', args: { email: 'alice@example.test' } }],
      },
      {
        kind: 'answer',
        text: 'Contact Alice is active.',
      },
    );
    const mcpPlanner = new AIPlanner({
      provider: mcpProvider.provider,
      toolCatalog: catalog,
      searchMode: 'llm',
      prefetchDirectory: false,
      readAnswers: true,
      requireGroundedResources: false,
      isExternalReadAllowed: () => true,
      gatherSearch: async () => {
        mcpGatherCalls++;
        return {
          contentText: '{"id":"c1","email":"alice@example.test","status":"active"}',
          isError: false,
        };
      },
    });
    const mcpOutcome = await mcpPlanner.processMessage({
      userMessage: 'Lookup ext.crm.lookup_contact for alice@example.test',
      memory: new WorkingMemory(),
    });
    expect(mcpOutcome.kind).toBe('answer');
    expect(mcpGatherCalls).toBe(1);
    expect(mcpProvider.inputs).toHaveLength(2);
  });

  it('halts planWithSearch cleanly on listDirectory REST 202 even when directory timeout / abort expires concurrently', async () => {
    const listableExtTool: ToolDefinition = {
      name: 'ext.jobs.list_jobs',
      service: 'external',
      description: 'List external jobs',
      sideEffect: 'read',
      riskLevel: 'low',
      listable: true,
      discovers: 'job',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer' } },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { items: { type: 'array', items: { type: 'object' } } },
      },
    };
    const slowExternalListTool: ToolDefinition = {
      name: 'ext.jobs.list_queues',
      service: 'external',
      description: 'List external queues',
      sideEffect: 'read',
      riskLevel: 'low',
      listable: true,
      discovers: 'queue',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer' } },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { items: { type: 'array', items: { type: 'object' } } },
      },
    };

    // Scenario A: first listable tool returns 202 while second hangs until directory budget expires (expired wins Promise.race)
    const providerA = scriptedProvider({
      kind: 'plan',
      thinking: 'Should never invoke LLM after listDirectory 202',
      summary: 'Unreachable',
      warnings: [],
      steps: [],
    });

    const plannerA = new AIPlanner({
      provider: providerA.provider,
      toolCatalog: [listableExtTool, slowExternalListTool, extStartJobTool],
      searchMode: 'llm',
      prefetchDirectory: true,
      directoryBudgetMs: 15,
      requireGroundedResources: false,
      isExternalReadAllowed: () => true,
      gatherSearch: async (req) => {
        if (req.tool === 'ext.jobs.list_jobs') {
          return {
            statusCode: 202,
            deliveryState: 'accepted_async',
            location: 'https://api.example.test/jobs/dir-202',
            data: null,
          };
        }
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) resolve();
          else req.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { items: [] };
      },
    });

    const memoryA = new WorkingMemory();
    const resA = await plannerA.processMessage({
      userMessage: 'Fetch ext.jobs items and trigger ext.jobs export',
      memory: memoryA,
    });
    expect(resA.kind).toBe('clarification');
    if (resA.kind === 'clarification') {
      expect(resA.context).toMatch(/ACCEPTED_ASYNC|202/);
    }
    expect(providerA.inputs).toHaveLength(0);
    expect(memoryA.getEntity('__observed')).toBeUndefined();

    // Scenario B: caller AbortController aborts synchronously right as gatherSearch returns HTTP 202
    const abortCtrl = new AbortController();
    const providerB = scriptedProvider({
      kind: 'plan',
      thinking: 'Unreachable',
      summary: 'Unreachable',
      warnings: [],
      steps: [],
    });
    const plannerB = new AIPlanner({
      provider: providerB.provider,
      toolCatalog: [listableExtTool, extStartJobTool],
      searchMode: 'llm',
      prefetchDirectory: true,
      directoryBudgetMs: 500,
      requireGroundedResources: false,
      isExternalReadAllowed: () => true,
      gatherSearch: async () => {
        abortCtrl.abort(new Error('Caller aborted mid-directory prefetch'));
        return {
          statusCode: 202,
          deliveryState: 'accepted_async',
          location: 'https://api.example.test/jobs/dir-abort-202',
          data: null,
        };
      },
    });

    const memoryB = new WorkingMemory();
    const resB = await plannerB.processMessage({
      userMessage: 'Fetch ext.jobs items and trigger ext.jobs export',
      memory: memoryB,
      signal: abortCtrl.signal,
    });
    expect(resB.kind).toBe('clarification');
    if (resB.kind === 'clarification') {
      expect(resB.context).toMatch(/ACCEPTED_ASYNC|202/);
    }
    expect(providerB.inputs).toHaveLength(0);
    expect(memoryB.getEntity('__observed')).toBeUndefined();
  });
});
