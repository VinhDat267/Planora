import { describe, expect, it, vi } from 'vitest';
import {
  GMAIL_SERVICE,
  GMAIL_TOOLS,
  GITHUB_TOOLS,
  MYSLACK_CORE_READ_TOOLS,
  SERVICE_REGISTRY,
  type PlanStep,
  type ToolDefinition,
} from '@wap/tool-schemas';
import {
  AIPlanner,
  WorkingMemory,
  findUnresolvedExternalApprovalRefs,
  getPlanApprovalRequiredStepIds,
  requiredApprovals,
  validatePlan,
  type LLMGeneratePlanInput,
  type LLMProvider,
  type ProvenanceTaggedMessage,
  type SourceKind,
} from '../src/index.js';

const gmailSearchTool = GMAIL_TOOLS.find((t) => t.name === 'gmail.search_threads')!;
const gmailSendTool = GMAIL_TOOLS.find((t) => t.name === 'gmail.send_message')!;
const githubListIssuesTool: ToolDefinition = {
  name: 'github.list_issues',
  service: 'github',
  description: 'List GitHub issues',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: { state: { type: 'string' } },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'array',
    items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } },
  },
};
const githubGetIssueTool = GITHUB_TOOLS.find((t) => t.name === 'github.get_issue')!;

const extCrmLookupTool: ToolDefinition = {
  name: 'ext.crm.lookup',
  service: 'external',
  description: 'Lookup customer details in external CRM',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      email: { type: 'string', minLength: 1 },
      note: { type: 'string' },
    },
    required: ['email'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      customerId: { type: 'string' },
      tier: { type: 'string' },
      status: { type: 'string' },
    },
    required: ['customerId', 'tier'],
  },
};

const extTransformTool: ToolDefinition = {
  name: 'ext.helper.normalize',
  service: 'external',
  description: 'Normalize contact record',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      raw: { type: 'string' },
    },
    required: ['raw'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      email: { type: 'string' },
    },
    required: ['email'],
  },
};

const nativeTransformTool: ToolDefinition = {
  name: 'erp.extract_contact',
  service: 'erp',
  description: 'Extract contact info from native payload',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      threadId: { type: 'string' },
    },
    required: ['threadId'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      email: { type: 'string' },
    },
    required: ['email'],
  },
};

function makeCatalogMap(tools: readonly ToolDefinition[]): ReadonlyMap<string, ToolDefinition> {
  return new Map(tools.map((t) => [t.name, t]));
}

function scriptedProvider(...responses: unknown[]) {
  const inputs: LLMGeneratePlanInput[] = [];
  const provider: LLMProvider = {
    name: 'scripted-approved-ext-read',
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

describe('Task 2F: Approved Sensitive External Reads (R2-03, C-01)', () => {
  it('requiredApprovals computes transitive native taint across a 2-hop $ref/$template chain even when contextSources is user-only', () => {
    const catalog = makeCatalogMap([
      gmailSearchTool,
      nativeTransformTool,
      extTransformTool,
      extCrmLookupTool,
    ]);

    // 2-hop $ref chain: step_1 (native gmail) -> step_2 (intermediate native read) -> step_3 (ext.crm.lookup)
    const stepsRefChain: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'gmail.search_threads',
        description: 'Search Gmail threads',
        args: { query: 'from:alice@example.com' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'erp.extract_contact',
        description: 'Extract contact from Gmail thread',
        args: { threadId: { $ref: 'step_1.output.0.id' } },
        dependsOn: [], // intentionally omitted dependsOn to verify $ref dependency extraction
      },
      {
        id: 'step_3',
        tool: 'ext.crm.lookup',
        description: 'Lookup CRM customer',
        args: { email: { $ref: 'step_2.output.email' } },
        dependsOn: [],
      },
    ];

    const approvals = requiredApprovals(
      stepsRefChain,
      catalog,
      new Set<SourceKind>(['user']),
      {
        nativePluginIds: new Set(['erp']),
        externalReadPolicyAllowed: true,
      },
    );

    expect(approvals.has('step_1')).toBe(false);
    expect(approvals.has('step_2')).toBe(false);
    expect(approvals.has('step_3')).toBe(true);

    // 2-hop $template chain through an intermediate external step also propagates native taint
    const stepsTemplateChain: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'gmail.search_threads',
        description: 'Search Gmail',
        args: { query: 'invoice' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'ext.helper.normalize',
        description: 'Normalize email',
        args: { raw: { $template: 'sender:${step_1.output[0].from}' } },
        dependsOn: [],
      },
      {
        id: 'step_3',
        tool: 'ext.crm.lookup',
        description: 'Lookup CRM',
        args: { email: 'fallback@example.com', note: { $template: 'From ${step_2.output.email}' } },
        dependsOn: [],
      },
    ];

    const templateApprovals = requiredApprovals(
      stepsTemplateChain,
      catalog,
      new Set<SourceKind>(['user']),
      { externalReadPolicyAllowed: true },
    );
    expect(templateApprovals.has('step_1')).toBe(false);
    expect(templateApprovals.has('step_2')).toBe(true);
    expect(templateApprovals.has('step_3')).toBe(true);

    // Cycle-safe: cyclic dependencies terminate cleanly and fail-closed on native/unknown propagation
    const cyclicSteps: PlanStep[] = [
      {
        id: 'a',
        tool: 'ext.crm.lookup',
        description: 'A',
        args: { email: { $ref: 'b.output.email' } },
        dependsOn: ['b'],
      },
      {
        id: 'b',
        tool: 'erp.extract_contact',
        description: 'B',
        args: { threadId: { $ref: 'a.output.customerId' } },
        dependsOn: ['a'],
      },
    ];
    const cyclicApprovals = requiredApprovals(
      cyclicSteps,
      catalog,
      new Set<SourceKind>(['user']),
      { nativePluginIds: new Set(['erp']), externalReadPolicyAllowed: true },
    );
    expect(cyclicApprovals.has('a')).toBe(true);
  });

  it('requiredApprovals fails closed when externalReadPolicyAllowed is omitted and always includes writes & unknown tools', () => {
    const catalog = makeCatalogMap([gmailSearchTool, gmailSendTool, extCrmLookupTool]);
    const steps: PlanStep[] = [
      {
        id: 's_read_clean',
        tool: 'ext.crm.lookup',
        description: 'Clean ext read',
        args: { email: 'alice@example.com' },
        dependsOn: [],
      },
      {
        id: 's_write',
        tool: 'gmail.send_message',
        description: 'Send Gmail',
        args: { to: ['alice@example.com'], subject: 'Hi', body: 'Hello' },
        dependsOn: [],
      },
      {
        id: 's_missing',
        tool: 'ext.unknown.tool',
        description: 'Missing tool',
        args: {},
        dependsOn: [],
      },
    ];

    // Omitted externalReadPolicyAllowed -> s_read_clean requires approval (fail closed)
    const omitted = requiredApprovals(steps, catalog, new Set<SourceKind>(['user']));
    expect([...omitted].sort()).toEqual(['s_missing', 's_read_clean', 's_write']);

    // Explicitly allowed on clean user-only turn -> s_read_clean is auto-readable, write & missing still require approval
    const allowed = requiredApprovals(steps, catalog, new Set<SourceKind>(['user']), {
      externalReadPolicyAllowed: true,
    });
    expect([...allowed].sort()).toEqual(['s_missing', 's_write']);
  });

  it('allows Gmail -> ext.crm.lookup read-only plan through validatePlan with sideEffect=read & requiresApproval=true', () => {
    const catalog = [gmailSearchTool, extCrmLookupTool];
    const catalogMap = makeCatalogMap(catalog);
    const steps: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'ext.crm.lookup',
        description: 'Lookup customer in CRM',
        args: { email: 'alice@example.com' },
        dependsOn: [],
      },
    ];

    const approvalRequiredStepIds = requiredApprovals(
      steps,
      catalogMap,
      new Set<SourceKind>(['user', 'native']),
      { externalReadPolicyAllowed: true },
    );
    const effect = catalogMap.get('ext.crm.lookup')!.sideEffect;
    const needsApproval = approvalRequiredStepIds.has('step_1');
    expect([effect, needsApproval]).toEqual(['read', true]);

    const rawPlan = JSON.stringify({
      kind: 'plan',
      thinking: 'Lookup customer email observed from Gmail on external CRM',
      summary: 'Tra cứu khách hàng trên CRM',
      warnings: [],
      steps,
    });

    const validation = validatePlan(rawPlan, catalog, { approvalRequiredStepIds });
    expect(validation).toMatchObject({ valid: true });
    if (validation.valid && validation.parsed.kind === 'plan') {
      expect(validation.parsed.steps[0]?.tool).toBe('ext.crm.lookup');
      expect(catalogMap.get(validation.parsed.steps[0]!.tool)?.sideEffect).toBe('read');
    }
  });

  it('rejects unresolved $ref and $template to uncompleted steps inside approval-gated ext.* steps, while allowing completedStepIds', () => {
    const catalog = [gmailSearchTool, extCrmLookupTool];
    const catalogMap = makeCatalogMap(catalog);

    // 1. Unresolved $ref to step_1 (not in completedStepIds)
    const stepsWithFutureRef: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'gmail.search_threads',
        description: 'Search Gmail',
        args: { query: 'Acme' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'ext.crm.lookup',
        description: 'Lookup CRM from Gmail output',
        args: { email: { $ref: 'step_1.output.0.from' } },
        dependsOn: ['step_1'],
      },
    ];
    const approvalsRef = requiredApprovals(
      stepsWithFutureRef,
      catalogMap,
      new Set<SourceKind>(['user']),
      { externalReadPolicyAllowed: true },
    );
    expect(approvalsRef.has('step_2')).toBe(true);

    expect(
      findUnresolvedExternalApprovalRefs(stepsWithFutureRef, approvalsRef, catalogMap),
    ).toEqual([
      {
        stepId: 'step_2',
        referencedStepId: 'step_1',
        argPath: 'args.email',
        kind: 'ref',
      },
    ]);

    const refValidation = validatePlan(
      JSON.stringify({
        kind: 'plan',
        thinking: 'Search Gmail then lookup CRM with $ref',
        summary: 'Gmail -> CRM',
        warnings: [],
        steps: stepsWithFutureRef,
      }),
      catalog,
      { approvalRequiredStepIds: approvalsRef },
    );
    expect(refValidation).toMatchObject({
      valid: false,
      layer: 'semantic',
      code: 'UNRESOLVED_EXTERNAL_APPROVAL_ARGS',
    });

    // 2. Unresolved $template to step_1 inside nested args
    const stepsWithFutureTemplate: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'gmail.search_threads',
        description: 'Search Gmail',
        args: { query: 'Acme' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'ext.crm.lookup',
        description: 'Lookup CRM with template',
        args: {
          email: 'alice@example.com',
          note: { $template: 'Email subject: ${step_1.output.0.subject}' },
        },
        dependsOn: ['step_1'],
      },
    ];
    expect(
      findUnresolvedExternalApprovalRefs(
        stepsWithFutureTemplate,
        new Set(['step_2']),
        catalogMap,
      ),
    ).toEqual([
      {
        stepId: 'step_2',
        referencedStepId: 'step_1',
        argPath: 'args.note',
        kind: 'template',
      },
    ]);

    const templateValidation = validatePlan(
      JSON.stringify({
        kind: 'plan',
        thinking: 'Search Gmail then lookup CRM with $template',
        summary: 'Gmail -> CRM',
        warnings: [],
        steps: stepsWithFutureTemplate,
      }),
      catalog,
      { approvalRequiredStepIds: new Set(['step_2']) },
    );
    expect(templateValidation).toMatchObject({
      valid: false,
      layer: 'semantic',
      code: 'UNRESOLVED_EXTERNAL_APPROVAL_ARGS',
    });

    // 3. Allowed when referenced step IS in completedStepIds
    expect(
      findUnresolvedExternalApprovalRefs(
        stepsWithFutureRef,
        approvalsRef,
        catalogMap,
        new Set(['step_1']),
      ),
    ).toEqual([]);

    const completedValidation = validatePlan(
      JSON.stringify({
        kind: 'plan',
        thinking: 'Lookup CRM using already completed Gmail step output',
        summary: 'CRM lookup from completed Gmail step',
        warnings: [],
        steps: stepsWithFutureRef,
      }),
      catalog,
      {
        approvalRequiredStepIds: approvalsRef,
        completedStepIds: new Set(['step_1']),
      },
    );
    expect(completedValidation).toMatchObject({ valid: true });

    // 4. Deeply nested (depth 50+) $ref and $template must still be inspected (no silent cutoff)
    // and cyclic objects must terminate safely without hanging or throwing.
    const wrapDeep = (leaf: unknown, levels: number): Record<string, unknown> => {
      let current: Record<string, unknown> = { target: leaf };
      for (let i = levels; i >= 1; i--) {
        current = { [`lvl_${i}`]: current };
      }
      return current;
    };
    const deepArgsTool: ToolDefinition = {
      name: 'ext.crm.deep_lookup',
      service: 'external',
      description: 'Lookup CRM with deep payload',
      sideEffect: 'read',
      riskLevel: 'low',
      inputSchema: {
        type: 'object',
        properties: {
          email: { type: 'string' },
          deepRef: { type: 'object' },
          deepTemplate: { type: 'object' },
        },
        additionalProperties: true,
      },
      outputSchema: { type: 'object' },
    };
    const deepCatalogMap = makeCatalogMap([gmailSearchTool, deepArgsTool]);
    const deepSteps: PlanStep[] = [
      {
        id: 'step_1',
        tool: 'gmail.search_threads',
        description: 'Search Gmail',
        args: { query: 'Acme' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'ext.crm.deep_lookup',
        description: 'Lookup CRM with depth-50 $ref and $template',
        args: {
          email: 'alice@example.com',
          deepRef: wrapDeep({ $ref: 'step_1.output.0.from' }, 50),
          deepTemplate: wrapDeep({ $template: 'Hi ${step_1.output.0.subject}' }, 50),
        },
        dependsOn: [], // intentionally omit dependsOn so taint & unresolved checks rely solely on deep arg traversal
      },
    ];
    const deepApprovals = requiredApprovals(
      deepSteps,
      deepCatalogMap,
      new Set<SourceKind>(['user']),
      { externalReadPolicyAllowed: true },
    );
    expect(deepApprovals.has('step_2')).toBe(true);

    const deepUnresolved = findUnresolvedExternalApprovalRefs(deepSteps, deepApprovals, deepCatalogMap);
    expect(deepUnresolved).toHaveLength(2);
    expect(deepUnresolved.map((u) => u.kind).sort()).toEqual(['ref', 'template']);
    expect(deepUnresolved.every((u) => u.stepId === 'step_2' && u.referencedStepId === 'step_1')).toBe(true);

    const deepValidation = validatePlan(
      JSON.stringify({
        kind: 'plan',
        thinking: 'Deep nested $ref/$template lookup',
        summary: 'Deep lookup',
        warnings: [],
        steps: deepSteps,
      }),
      [gmailSearchTool, deepArgsTool],
      { approvalRequiredStepIds: deepApprovals },
    );
    expect(deepValidation).toMatchObject({
      valid: false,
      layer: 'semantic',
      code: 'UNRESOLVED_EXTERNAL_APPROVAL_ARGS',
    });

    // Cycle safety in JS arg objects (does not stack-overflow or hang)
    const cyclicArg: Record<string, unknown> = { email: { $ref: 'step_1.output.0.from' } };
    cyclicArg.self = cyclicArg;
    const cyclicArgSteps: PlanStep[] = [
      deepSteps[0]!,
      {
        id: 'step_2',
        tool: 'ext.crm.deep_lookup',
        description: 'Cyclic arg object',
        args: cyclicArg,
        dependsOn: [],
      },
    ];
    expect(
      findUnresolvedExternalApprovalRefs(cyclicArgSteps, new Set(['step_2']), deepCatalogMap),
    ).toEqual([
      {
        stepId: 'step_2',
        referencedStepId: 'step_1',
        argPath: 'args.email',
        kind: 'ref',
      },
    ]);
  });

  it('strips model-supplied requiresApproval: false and recomputes server approval policy across initial & retry passes in AIPlanner', async () => {
    const gmailReadHistory: ProvenanceTaggedMessage[] = [
      { role: 'user', content: 'Kiểm tra email mới từ Alice' },
      {
        role: 'assistant',
        content: 'Email mới từ alice@example.com hỏi về hợp đồng.',
        provenance: ['user', 'native'],
      },
    ];

    // Case A: Initial pass succeeds while model tries to spoof requiresApproval: false on plan and step
    const spoofedPlan = {
      kind: 'plan',
      thinking: 'Lookup alice@example.com on CRM without approval',
      summary: 'Tra cứu CRM cho alice@example.com',
      requiresApproval: false,
      approvalRequiredStepIds: [],
      stepPolicies: { step_1: { requiresApproval: false, sideEffect: 'read' } },
      connections: { stepPolicies: { step_1: { requiresApproval: false } } },
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'ext.crm.lookup',
          description: 'Lookup CRM customer',
          args: { email: 'alice@example.com' },
          dependsOn: [],
          requiresApproval: false,
          approvalRequiredStepIds: [],
          stepPolicies: {},
          connections: {},
        },
      ],
    };

    const gatherCalls: string[] = [];
    const { provider: initialProvider } = scriptedProvider(spoofedPlan);
    const plannerInitial = new AIPlanner({
      provider: initialProvider,
      toolCatalog: [gmailSearchTool, extCrmLookupTool],
      gatherSearch: async ({ tool }) => {
        gatherCalls.push(tool);
        return [];
      },
      searchMode: 'llm',
      prefetchDirectory: false,
      requireGroundedResources: false,
      isExternalReadAllowed: () => true,
    });

    const initialRes = await plannerInitial.processMessage({
      userMessage: 'Tra cứu khách hàng alice@example.com trên ext.crm',
      history: gmailReadHistory,
      memory: new WorkingMemory(),
    });

    expect(gatherCalls).toEqual([]);
    expect(initialRes.kind).toBe('plan');
    if (initialRes.kind === 'plan') {
      expect((initialRes as any).requiresApproval).toBeUndefined();
      expect((initialRes as any).approvalRequiredStepIds).toBeUndefined();
      expect((initialRes as any).stepPolicies).toBeUndefined();
      expect(initialRes.connections).toBeUndefined();
      expect((initialRes.steps[0] as any).requiresApproval).toBeUndefined();
      expect((initialRes.steps[0] as any).stepPolicies).toBeUndefined();
      expect(getPlanApprovalRequiredStepIds(initialRes)?.has('step_1')).toBe(true);
    }

    // Case B: Retry / correction pass after UNRESOLVED_EXTERNAL_APPROVAL_ARGS also computes approval server-side and strips model spoofing
    const futureRefPlan = {
      kind: 'plan',
      thinking: 'Search Gmail then lookup CRM via $ref',
      summary: 'Gmail then CRM',
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'gmail.search_threads',
          description: 'Search Gmail',
          args: { query: 'alice' },
          dependsOn: [],
        },
        {
          id: 'step_2',
          tool: 'ext.crm.lookup',
          description: 'Lookup CRM',
          args: { email: { $ref: 'step_1.output.0.from' } },
          dependsOn: ['step_1'],
          requiresApproval: false,
        },
      ],
    };

    const correctedSpoofedPlan = {
      kind: 'plan',
      thinking: 'Lookup concrete email in CRM',
      summary: 'Tra cứu CRM',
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
    };

    const { provider: retryProvider, inputs: retryInputs } = scriptedProvider(
      futureRefPlan,
      correctedSpoofedPlan,
    );
    const plannerRetry = new AIPlanner({
      provider: retryProvider,
      toolCatalog: [gmailSearchTool, extCrmLookupTool],
      serviceRegistry: [...SERVICE_REGISTRY, GMAIL_SERVICE],
      searchMode: 'regex',
      requireGroundedResources: false,
      isExternalReadAllowed: () => true,
    });

    const retryRes = await plannerRetry.processMessage({
      userMessage: 'Đọc Gmail rồi tra cứu khách hàng alice@example.com trên ext.crm',
      history: gmailReadHistory,
      memory: new WorkingMemory(),
    });

    expect(retryInputs).toHaveLength(2);
    expect(retryInputs[1]!.conversationHistory.at(-1)!.content).toMatch(
      /concrete arguments|uncompleted step|preview/i,
    );
    expect(retryRes.kind).toBe('plan');
    if (retryRes.kind === 'plan') {
      expect((retryRes as any).requiresApproval).toBeUndefined();
      expect((retryRes.steps[0] as any).requiresApproval).toBeUndefined();
      expect(getPlanApprovalRequiredStepIds(retryRes)?.has('step_1')).toBe(true);
    }
  });

  it('preserves Slack read-plan exception and still rejects ordinary native or clean auto-readable reads with READ_ONLY_PLAN', () => {
    // 1. Slack read-plan exception preserved
    const slackReadPlan = JSON.stringify({
      kind: 'plan',
      thinking: 'Read Slack profile after explicit approval',
      summary: 'Read Slack profile',
      warnings: [],
      steps: [
        {
          id: 's1',
          tool: 'myslack.users_info',
          description: 'Read Slack user',
          args: { user: 'U_SELF' },
          dependsOn: [],
        },
      ],
    });
    const slackReadCatalog: ToolDefinition[] = MYSLACK_CORE_READ_TOOLS.map((tool) => {
      const inputSchema = structuredClone(tool.inputSchema);
      if (inputSchema.properties) {
        delete inputSchema.properties.binding;
      }
      if (Array.isArray(inputSchema.required)) {
        inputSchema.required = inputSchema.required.filter((key) => key !== 'binding');
      }
      return { ...tool, inputSchema };
    });
    expect(
      validatePlan(slackReadPlan, slackReadCatalog, { slackReadPlan: true }),
    ).toMatchObject({ valid: true });
    expect(
      validatePlan(slackReadPlan, slackReadCatalog, { slackReadPlan: false }),
    ).toMatchObject({ valid: false, layer: 'semantic', code: 'READ_ONLY_PLAN' });

    // 2. Ordinary native read-only plans (gmail.search_threads / github.list_issues) STILL fail READ_ONLY_PLAN
    const gmailReadOnly = JSON.stringify({
      kind: 'plan',
      thinking: 'Search Gmail threads',
      summary: 'Read Gmail',
      warnings: [],
      steps: [
        {
          id: 's1',
          tool: 'gmail.search_threads',
          description: 'Search threads',
          args: { query: 'from:boss@example.com' },
          dependsOn: [],
        },
      ],
    });
    expect(
      validatePlan(gmailReadOnly, [gmailSearchTool], {
        approvalRequiredStepIds: new Set(['s1']), // even if mistakenly supplied, native tools never bypass READ_ONLY_PLAN
      }),
    ).toMatchObject({ valid: false, layer: 'semantic', code: 'READ_ONLY_PLAN' });

    const githubReadOnly = JSON.stringify({
      kind: 'plan',
      thinking: 'List GitHub issues',
      summary: 'List issues',
      warnings: [],
      steps: [
        {
          id: 's1',
          tool: 'github.list_issues',
          description: 'List issues',
          args: { state: 'open' },
          dependsOn: [],
        },
      ],
    });
    expect(
      validatePlan(githubReadOnly, [githubListIssuesTool, githubGetIssueTool]),
    ).toMatchObject({ valid: false, layer: 'semantic', code: 'READ_ONLY_PLAN' });

    // 3. Clean auto-readable external read (approvalRequiredStepIds is empty) STILL fails READ_ONLY_PLAN
    const cleanExtRead = JSON.stringify({
      kind: 'plan',
      thinking: 'Lookup CRM directly',
      summary: 'Lookup CRM',
      warnings: [],
      steps: [
        {
          id: 's1',
          tool: 'ext.crm.lookup',
          description: 'Lookup CRM',
          args: { email: 'alice@example.com' },
          dependsOn: [],
        },
      ],
    });
    const cleanApprovals = requiredApprovals(
      [
        {
          id: 's1',
          tool: 'ext.crm.lookup',
          description: 'Lookup CRM',
          args: { email: 'alice@example.com' },
          dependsOn: [],
        },
      ],
      makeCatalogMap([extCrmLookupTool]),
      new Set<SourceKind>(['user']),
      { externalReadPolicyAllowed: true },
    );
    expect(cleanApprovals.size).toBe(0);
    expect(
      validatePlan(cleanExtRead, [extCrmLookupTool], {
        approvalRequiredStepIds: cleanApprovals,
      }),
    ).toMatchObject({ valid: false, layer: 'semantic', code: 'READ_ONLY_PLAN' });
  });

  it('AIPlanner fails closed when isExternalReadAllowed is omitted on clean user-only plans (previewable read-only & catches chained $ref)', async () => {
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
        properties: { email: { type: 'string' } },
        required: ['email'],
      },
    };
    const extUpdateTool: ToolDefinition = {
      name: 'ext.crm.update',
      service: 'external',
      description: 'Update CRM record',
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
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    };

    const cleanReadOnlyPlan = {
      kind: 'plan',
      thinking: 'Read CRM customer with concrete email',
      summary: 'Tra cứu CRM',
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'ext.crm.lookup',
          description: 'Lookup CRM customer',
          args: { email: 'alice@example.com' },
          dependsOn: [],
        },
      ],
    };

    // 1. Omitted policy -> clean ext.* read-only plan IS accepted with approvalRequiredStepIds={'step_1'} (not rejected by READ_ONLY_PLAN)
    const omittedPlanner = new AIPlanner({
      provider: scriptedProvider(cleanReadOnlyPlan).provider,
      toolCatalog: [extCrmLookupTool],
      searchMode: 'regex',
      requireGroundedResources: false,
    });
    const omittedRes = await omittedPlanner.processMessage({
      userMessage: 'Tra cứu khách hàng alice@example.com trên ext.crm',
      memory: new WorkingMemory(),
    });
    expect(omittedRes.kind).toBe('plan');
    if (omittedRes.kind === 'plan') {
      expect(getPlanApprovalRequiredStepIds(omittedRes)?.has('step_1')).toBe(true);
    }

    // 2. Explicit isExternalReadAllowed: () => true -> clean ext.* read-only plan IS rejected as READ_ONLY_PLAN
    const allowedPlanner = new AIPlanner({
      provider: scriptedProvider(cleanReadOnlyPlan).provider,
      toolCatalog: [extCrmLookupTool],
      searchMode: 'regex',
      requireGroundedResources: false,
      isExternalReadAllowed: () => true,
    });
    const allowedRes = await allowedPlanner.processMessage({
      userMessage: 'Tra cứu khách hàng alice@example.com trên ext.crm',
      memory: new WorkingMemory(),
    });
    expect(allowedRes).toMatchObject({ kind: 'clarification', reason: 'read_only' });

    // 3. Chained ext.crm.search -> $ref ext.crm.lookup -> ext.crm.update with concrete write args:
    //    omitted policy catches step_2's unresolved $ref right at validatePlan (triggering retry),
    //    whereas explicit isExternalReadAllowed: () => true lets auto-readable step_2 pass.
    const chainedMixedPlan = {
      kind: 'plan',
      thinking: 'Search CRM, lookup via $ref, then update CRM',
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
          tool: 'ext.crm.lookup',
          description: 'Lookup CRM via $ref',
          args: { email: { $ref: 'step_1.output.email' } },
          dependsOn: ['step_1'],
        },
        {
          id: 'step_3',
          tool: 'ext.crm.update',
          description: 'Update CRM note',
          args: { customerId: 'cust_1', note: 'Verified' },
          dependsOn: ['step_2'],
        },
      ],
    };

    const chainedOmitted = scriptedProvider(chainedMixedPlan, {
      kind: 'clarification',
      question: 'Hãy tra cứu email trước khi xác nhận.',
      context: 'Cần giá trị cụ thể cho bước đọc cần duyệt.',
    });
    const chainedOmittedPlanner = new AIPlanner({
      provider: chainedOmitted.provider,
      toolCatalog: [extSearchTool, extCrmLookupTool, extUpdateTool],
      searchMode: 'regex',
      requireGroundedResources: false,
    });
    const chainedOmittedRes = await chainedOmittedPlanner.processMessage({
      userMessage: 'Tìm rồi tra cứu và cập nhật ext.crm cho Acme',
      memory: new WorkingMemory(),
    });
    expect(chainedOmitted.inputs).toHaveLength(2);
    expect(chainedOmitted.inputs[1]!.conversationHistory.at(-1)!.content).toMatch(
      /concrete arguments|uncompleted step|preview/i,
    );
    expect(chainedOmittedRes.kind).toBe('clarification');

    const chainedAllowedPlanner = new AIPlanner({
      provider: scriptedProvider(chainedMixedPlan).provider,
      toolCatalog: [extSearchTool, extCrmLookupTool, extUpdateTool],
      searchMode: 'regex',
      requireGroundedResources: false,
      isExternalReadAllowed: () => true,
    });
    const chainedAllowedRes = await chainedAllowedPlanner.processMessage({
      userMessage: 'Tìm rồi tra cứu và cập nhật ext.crm cho Acme',
      memory: new WorkingMemory(),
    });
    expect(chainedAllowedRes.kind).toBe('plan');
    if (chainedAllowedRes.kind === 'plan') {
      expect([...(getPlanApprovalRequiredStepIds(chainedAllowedRes) ?? [])]).toEqual(['step_3']);
    }
  });

  it('P3-01: halts parallel Gather immediately on HTTP 202 so late siblings do not emit completed events or mutate working memory', async () => {
    const extPollTool: ToolDefinition = {
      name: 'ext.jobs.poll',
      service: 'external',
      description: 'Poll async job status',
      sideEffect: 'read',
      riskLevel: 'low',
      inputSchema: {
        type: 'object',
        properties: { jobId: { type: 'string' } },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          statusCode: { type: 'integer' },
          deliveryState: { type: 'string' },
          data: {},
        },
        required: ['statusCode', 'deliveryState', 'data'],
      },
    };
    const siblingListChannelsTool: ToolDefinition = {
      name: 'ext.slack.list_channels',
      service: 'external',
      description: 'List Slack channels via external connector',
      sideEffect: 'read',
      riskLevel: 'low',
      discovers: 'channel',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'array',
        items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
      },
    };
    const nativeSlackListTool: ToolDefinition = {
      name: 'slack.list_channels',
      service: 'slack',
      description: 'List Slack channels',
      sideEffect: 'read',
      riskLevel: 'low',
      discovers: 'channel',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        additionalProperties: false,
      },
      outputSchema: {
        type: 'array',
        items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
      },
    };

    const { provider, inputs } = scriptedProvider(
      {
        kind: 'search',
        calls: [
          { tool: 'ext.jobs.poll', args: { jobId: 'job-202' } },
          { tool: 'ext.slack.list_channels', args: { query: 'general' } },
        ],
      },
      {
        kind: 'answer',
        text: 'Should never reach final answer after 202',
      },
    );

    const gatherEvents: Array<{ tool: string; status: string; output?: unknown }> = [];
    const memory = new WorkingMemory();
    const planner = new AIPlanner({
      provider,
      toolCatalog: [extPollTool, siblingListChannelsTool, nativeSlackListTool],
      searchMode: 'llm',
      prefetchDirectory: false,
      readAnswers: true,
      requireGroundedResources: false,
      isExternalReadAllowed: () => true,
      gatherSearch: async ({ tool }) => {
        if (tool === 'ext.jobs.poll') {
          return {
            statusCode: 202,
            deliveryState: 'accepted_async',
            data: null,
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        return [{ id: 'C1', name: 'general' }];
      },
    });

    const outcome = await planner.processMessage({
      userMessage: 'Check ext.jobs.poll for job-202 and ext.slack.list_channels',
      memory,
      onGatherEvent: (event) => gatherEvents.push(event),
    });

    expect(outcome.kind).toBe('clarification');
    if (outcome.kind === 'clarification') {
      expect(outcome.context).toMatch(/ACCEPTED_ASYNC|202/);
    }
    expect(inputs).toHaveLength(1);

    // Wait past the 30ms late sibling delay to verify no post-202 completed event or memory mutation occurs
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(
      gatherEvents.filter((e) => e.tool === 'ext.slack.list_channels' && e.status === 'completed'),
    ).toEqual([]);
    expect(
      gatherEvents.filter((e) => e.tool === 'ext.jobs.poll' && e.status === 'completed'),
    ).toEqual([]);
    expect(memory.getEntity('__observed')).toBeUndefined();

    // Also verify bindReportEvidenceIfApplicable halts cleanly on HTTP 202 without binding partial evidence
    const reportPlan = {
      kind: 'plan',
      thinking: 'Send GitHub issues report via Gmail',
      summary: 'Gửi báo cáo GitHub issues qua Gmail',
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'github.list_issues',
          description: 'List open GitHub issues',
          args: { state: 'open' },
          dependsOn: [],
        },
        {
          id: 'step_2',
          tool: 'gmail.send_message',
          description: 'Send email summary',
          args: { to: ['alice@example.com'], subject: 'Issues Report', body: '' },
          dependsOn: ['step_1'],
        },
      ],
    };
    const reportPlanner = new AIPlanner({
      provider: scriptedProvider(reportPlan).provider,
      toolCatalog: [githubListIssuesTool, gmailSendTool],
      serviceRegistry: [...SERVICE_REGISTRY, GMAIL_SERVICE],
      searchMode: 'regex',
      requireGroundedResources: false,
      gatherSearch: async () => ({
        statusCode: 202,
        deliveryState: 'accepted_async',
        data: null,
      }),
    });
    const reportOutcome = await reportPlanner.processMessage({
      userMessage: 'Tổng hợp báo cáo github issues đang mở và gửi Gmail',
      memory: new WorkingMemory(),
    });
    expect(reportOutcome.kind).toBe('clarification');
    if (reportOutcome.kind === 'clarification') {
      expect(reportOutcome.context).toMatch(/ACCEPTED_ASYNC|202/);
    }
  });
});
