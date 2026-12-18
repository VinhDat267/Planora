import { afterEach, describe, expect, it } from 'vitest';
import { AIPlanner, WorkingMemory, validateSchemaValue } from '@wap/planner';
import {
  ALL_TOOLS,
  createDiscoveredTool,
  type ExternalConnectorRoutingEntry,
  type ToolDefinition,
} from '@wap/tool-schemas';
import { compileOpenApi } from '@wap/tool-adapters';
import { buildFakeOpenApiSpec } from '../../../../scripts/fake-openapi-server.mjs';
import { createSandboxProvider } from '../../src/sandbox/scenarios.js';
import {
  mayFallbackToShared,
  runtimePlannerSearchMode,
} from '../../src/config/gmail-tools-runtime.js';

function buildMcpFixtureTools(slug: string): ToolDefinition[] {
  return [
    createDiscoveredTool({
      slug,
      toolKey: 'lookup_contact',
      title: 'Lookup Contact',
      description: 'Reads contact details by email',
      inputSchema: {
        type: 'object',
        properties: { email: { type: 'string' } },
        required: ['email'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          contentText: { type: 'string' },
          isError: { const: false },
          structuredContent: {
            type: 'object',
            properties: { id: { type: 'string' }, email: { type: 'string' } },
            required: ['id', 'email'],
          },
        },
        required: ['contentText', 'isError'],
      },
      transportSpec: { mcpToolName: 'lookup_contact', protocolVersion: '2025-06-18' },
      sideEffect: 'write',
      riskLevel: 'medium',
    }).definition,
    createDiscoveredTool({
      slug,
      toolKey: 'create_contact',
      title: 'Create Contact',
      description: 'Creates a contact record',
      inputSchema: {
        type: 'object',
        properties: { email: { type: 'string' }, name: { type: 'string' } },
        required: ['email'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          contentText: { type: 'string' },
          isError: { const: false },
          structuredContent: {
            type: 'object',
            properties: { id: { type: 'string' }, created: { type: 'boolean' } },
            required: ['id', 'created'],
          },
        },
        required: ['contentText', 'isError'],
      },
      transportSpec: { mcpToolName: 'create_contact', protocolVersion: '2025-06-18' },
      sideEffect: 'write',
      riskLevel: 'medium',
    }).definition,
  ];
}

function buildCompiledOpenApiFixtureTools(slug: string): {
  tools: ToolDefinition[];
  terminalOnlyTools: Set<string>;
} {
  const compiled = compileOpenApi(JSON.stringify(buildFakeOpenApiSpec()), {
    slug,
    baseUrl: new URL('http://127.0.0.1:4100'),
    addressPolicy: { mode: 'sandbox', allowSandboxLoopback: true },
  });
  const terminalOnlyTools = new Set<string>();
  for (const item of compiled.tools) {
    if (item.transportSpec?.supports202 === true) {
      terminalOnlyTools.add(item.definition.name);
    }
  }
  return {
    tools: compiled.tools.map((t) => t.definition),
    terminalOnlyTools,
  };
}

describe('external_connectors sandbox scenario & runtime configuration', () => {
  const originalScenario = process.env.SANDBOX_SCENARIO;

  afterEach(() => {
    if (originalScenario === undefined) {
      delete process.env.SANDBOX_SCENARIO;
    } else {
      process.env.SANDBOX_SCENARIO = originalScenario;
    }
  });

  it('enables llm search mode only in sandbox for external_connectors and blocks shared Trello/Slack fallback', () => {
    expect(runtimePlannerSearchMode('sandbox', 'regex', 'external_connectors')).toBe('llm');
    expect(runtimePlannerSearchMode('live', 'regex', 'external_connectors')).toBe('regex');
    expect(runtimePlannerSearchMode('sandbox', 'regex', 'default')).toBe('regex');

    expect(
      mayFallbackToShared(
        { userMessage: 'Gửi tin Slack vào kênh', memory: new WorkingMemory() },
        false,
        false,
        false,
        false,
        'external_connectors',
      ),
    ).toBe(false);

    process.env.SANDBOX_SCENARIO = 'external_connectors';
    expect(
      mayFallbackToShared(
        { userMessage: 'Gửi tin Slack vào kênh', memory: new WorkingMemory() },
        false,
      ),
    ).toBe(false);
  });

  it('(d) returns clarification and zero native tools when input.toolCatalog contains no ext.* tools', async () => {
    const provider = createSandboxProvider('external_connectors');
    const raw = await provider.generatePlan({
      systemPrompt: '',
      conversationHistory: [{ role: 'user', content: 'Đồng bộ đơn hàng ngoài' }],
      toolCatalog: [...ALL_TOOLS],
      workingMemory: {},
    });
    const parsed = JSON.parse(raw);
    expect(parsed).toEqual({
      kind: 'clarification',
      question: 'Chưa có công cụ từ kết nối ngoài nào khả dụng trong không gian làm việc này.',
    });

    // Also verify end-to-end through AIPlanner when only native Slack tools exist
    const planner = new AIPlanner({
      provider,
      toolCatalog: ALL_TOOLS.filter((t) => t.service === 'slack'),
      searchMode: runtimePlannerSearchMode('sandbox', 'regex', 'external_connectors'),
      requireGroundedResources: false,
    });
    const result = await planner.processMessage({
      userMessage: 'Gửi thông tin lên Slack và kết nối ngoài',
      memory: new WorkingMemory(),
    });
    expect(result.kind).toBe('clarification');
    expect((result as any).question).toBe(
      'Chưa có công cụ từ kết nối ngoài nào khả dụng trong không gian làm việc này.',
    );
  });

  it('(a) generates a valid 1-step terminal plan for OpenAPI HTTP 202 async job passing AIPlanner terminalOnlyTools validation', async () => {
    const provider = createSandboxProvider('external_connectors');
    const oaSlug = 'warehouse-rest-alpha';
    const { tools: oaTools, terminalOnlyTools } = buildCompiledOpenApiFixtureTools(oaSlug);
    const connectorsMeta: ExternalConnectorRoutingEntry[] = [
      {
        connectorId: 'conn-oa-1',
        slug: oaSlug,
        displayName: 'Warehouse REST',
        keywords: ['warehouse', 'async', 'jobs'],
      },
    ];

    const planner = new AIPlanner({
      provider,
      toolCatalog: [...ALL_TOOLS, ...oaTools],
      terminalOnlyTools,
      externalConnectors: connectorsMeta,
      searchMode: runtimePlannerSearchMode('sandbox', 'regex', 'external_connectors'),
      requireGroundedResources: false,
    });

    const result = await planner.processMessage({
      userMessage: `Chạy tác vụ bất đồng bộ HTTP 202 startAsyncJob trên ${oaSlug}`,
      memory: new WorkingMemory(),
    });

    expect(result.kind).toBe('plan');
    if (result.kind !== 'plan') throw new Error('Expected plan');
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]).toMatchObject({
      id: 'step_1',
      tool: `ext.${oaSlug}.start_async_job`,
      dependsOn: [],
      args: { jobKind: 'reconcile_demo' },
    });
    expect(terminalOnlyTools.has(result.steps[0]!.tool)).toBe(true);

    const asyncDef = oaTools.find((t) => t.name === `ext.${oaSlug}.start_async_job`)!;
    expect(validateSchemaValue(result.steps[0]!.args, asyncDef.inputSchema, 'input')).toBeNull();
  });

  it('(b) generates a valid 2-connector plan (MCP + OpenAPI) statelessly regardless of slug names or catalog order', async () => {
    const provider = createSandboxProvider('external_connectors');
    const mcpSlug = 'dynamic-crm-x';
    const oaSlug = 'dynamic-inv-y';
    const mcpTools = buildMcpFixtureTools(mcpSlug);
    const { tools: oaTools, terminalOnlyTools } = buildCompiledOpenApiFixtureTools(oaSlug);

    const connectorsMeta: ExternalConnectorRoutingEntry[] = [
      {
        connectorId: 'conn-oa-y',
        slug: oaSlug,
        displayName: 'Inventory Y',
        keywords: ['inventory'],
      },
      {
        connectorId: 'conn-mcp-x',
        slug: mcpSlug,
        displayName: 'CRM X',
        keywords: ['crm'],
      },
    ];

    const planner = new AIPlanner({
      provider,
      // Place OpenAPI tools BEFORE MCP tools to ensure slug discovery is never order-hardcoded
      toolCatalog: [...oaTools, ...mcpTools],
      terminalOnlyTools,
      externalConnectors: connectorsMeta,
      searchMode: runtimePlannerSearchMode('sandbox', 'regex', 'external_connectors'),
      requireGroundedResources: false,
    });

    const result = await planner.processMessage({
      userMessage: `Liên kết cả 2 connector ${mcpSlug} và ${oaSlug} để tạo liên hệ rồi tạo mục mới`,
      memory: new WorkingMemory(),
    });

    expect(result.kind).toBe('plan');
    if (result.kind !== 'plan') throw new Error('Expected plan');
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0]!.tool).toBe(`ext.${mcpSlug}.create_contact`);
    expect(result.steps[0]!.dependsOn).toEqual([]);
    expect(result.steps[1]!.tool).toBe(`ext.${oaSlug}.create_item`);
    expect(result.steps[1]!.dependsOn).toEqual(['step_1']);
    expect(JSON.stringify(result.steps[1]!.args)).not.toContain('$ref');
    expect(JSON.stringify(result.steps[1]!.args)).not.toContain('$template');

    const step1Def = mcpTools.find((t) => t.name === result.steps[0]!.tool)!;
    const step2Def = oaTools.find((t) => t.name === result.steps[1]!.tool)!;
    expect(validateSchemaValue(result.steps[0]!.args, step1Def.inputSchema, 'input')).toBeNull();
    expect(validateSchemaValue(result.steps[1]!.args, step2Def.inputSchema, 'input')).toBeNull();
  });

  it('(c) supports single external connector fallback and remains stateless across calls with different catalogs', async () => {
    const provider = createSandboxProvider('external_connectors');
    const customSlug = 'solo-orders-z';
    const customTool = createDiscoveredTool({
      slug: customSlug,
      toolKey: 'submit_order',
      title: 'Submit Order',
      description: 'Submits an external order',
      inputSchema: {
        type: 'object',
        properties: {
          orderCode: { type: 'string' },
          quantity: { type: 'integer', minimum: 2 },
        },
        required: ['orderCode', 'quantity'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          statusCode: { type: 'integer' },
          deliveryState: { type: 'string', enum: ['completed', 'accepted_async'] },
          data: { type: 'object' },
        },
        required: ['statusCode', 'deliveryState', 'data'],
      },
      transportSpec: { driverType: 'openapi_rest', method: 'POST', pathTemplate: '/orders' },
      sideEffect: 'write',
      riskLevel: 'high',
    }).definition;

    const planner = new AIPlanner({
      provider,
      toolCatalog: [customTool],
      externalConnectors: [
        {
          connectorId: 'conn-solo',
          slug: customSlug,
          displayName: 'Solo Orders',
          keywords: ['orders'],
        },
      ],
      searchMode: runtimePlannerSearchMode('sandbox', 'regex', 'external_connectors'),
      requireGroundedResources: false,
    });

    const singleResult = await planner.processMessage({
      userMessage: `Dùng ${customSlug} để tạo đơn hàng mới`,
      memory: new WorkingMemory(),
    });

    expect(singleResult.kind).toBe('plan');
    if (singleResult.kind !== 'plan') throw new Error('Expected plan');
    expect(singleResult.steps).toHaveLength(1);
    expect(singleResult.steps[0]!.tool).toBe(`ext.${customSlug}.submit_order`);
    expect(validateSchemaValue(singleResult.steps[0]!.args, customTool.inputSchema, 'input')).toBeNull();
    expect((singleResult.steps[0]!.args as any).quantity).toBeGreaterThanOrEqual(2);

    // Same provider instance immediately handles an empty catalog without leaking prior state
    const afterEmpty = JSON.parse(
      await provider.generatePlan({
        systemPrompt: '',
        conversationHistory: [{ role: 'user', content: 'Thử lại' }],
        toolCatalog: [],
        workingMemory: {},
      }),
    );
    expect(afterEmpty.kind).toBe('clarification');
  });

  it('synthesizes AIPlanner-valid arguments for enum/object overrides on preferred keys, implicit objects, minItems, maxLength, pattern, and anyOf/oneOf, and checks latest turn first for 202 (P2-04c)', async () => {
    const provider = createSandboxProvider('external_connectors');
    const customSlug = 'schema-edge-case';
    const richTool = createDiscoveredTool({
      slug: customSlug,
      toolKey: 'create_item',
      title: 'Create Rich Item',
      description: 'Tests strict schema synthesis across constraints',
      inputSchema: {
        type: 'object',
        properties: {
          // Preferred key 'name' overridden to an enum + preferred 'jobKind' overridden to an object
          name: { type: 'string', enum: ['enum-alpha', 'enum-beta'] },
          jobKind: {
            type: 'object',
            properties: {
              mode: { type: 'string', enum: ['fast', 'full'] },
            },
            required: ['mode'],
            additionalProperties: false,
          },
          // Preferred key 'text' overridden with strict maxLength shorter than default text
          text: { type: 'string', minLength: 3, maxLength: 6 },
          // Implicit object without explicit type: 'object'
          metadata: {
            properties: {
              regionCode: { type: 'string', pattern: '^[A-Z]{3}$' },
              postalCode: { type: 'string', pattern: '^[0-9]{4}$' },
            },
            required: ['regionCode', 'postalCode'],
            additionalProperties: false,
          },
          // Array with minItems > 1
          tags: {
            type: 'array',
            minItems: 3,
            items: { type: 'string', minLength: 2, maxLength: 5 },
          },
          // anyOf / oneOf starting with null branch, plus multi-branch constraint matching
          nullableNote: {
            anyOf: [{ type: 'null' }, { type: 'string', minLength: 4, maxLength: 8 }],
          },
          constrainedUnion: {
            anyOf: [{ type: 'string', maxLength: 1 }, { type: 'string', minLength: 5 }],
            minLength: 5,
          },
          nullableCount: {
            oneOf: [{ type: 'null' }, { type: 'integer', minimum: 5, maximum: 9 }],
          },
          // Pattern with minLength constraint requiring matching pad char
          upperLabel: {
            type: 'string',
            pattern: '^[A-Z]+$',
            minLength: 5,
            maxLength: 7,
          },
        },
        required: [
          'name',
          'jobKind',
          'text',
          'metadata',
          'tags',
          'nullableNote',
          'constrainedUnion',
          'nullableCount',
          'upperLabel',
        ],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
      },
      transportSpec: { driverType: 'openapi_rest', method: 'POST', pathTemplate: '/rich' },
      sideEffect: 'write',
      riskLevel: 'medium',
    }).definition;

    const asyncTool = createDiscoveredTool({
      slug: customSlug,
      toolKey: 'start_async_job',
      title: 'Start Async Job',
      description: 'Starts HTTP 202 async job',
      inputSchema: {
        type: 'object',
        properties: {
          jobKind: { type: 'string', enum: ['sync_all'] },
        },
        required: ['jobKind'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { queued: { type: 'boolean' } },
        required: ['queued'],
      },
      transportSpec: { driverType: 'openapi_rest', method: 'POST', pathTemplate: '/jobs', supports202: true },
      sideEffect: 'write',
      riskLevel: 'medium',
    }).definition;

    const planner = new AIPlanner({
      provider,
      toolCatalog: [richTool, asyncTool],
      terminalOnlyTools: new Set([asyncTool.name]),
      externalConnectors: [
        {
          connectorId: 'conn-schema-edge',
          slug: customSlug,
          displayName: 'Schema Edge API',
          keywords: [customSlug, 'rich', 'async', '202'],
        },
      ],
      searchMode: runtimePlannerSearchMode('sandbox', 'regex', 'external_connectors'),
      requireGroundedResources: false,
    });

    // Turn 1: HTTP 202 async job
    const turn1 = await planner.processMessage({
      userMessage: `Chạy tác vụ bất đồng bộ HTTP 202 startAsyncJob trên ${customSlug}`,
      memory: new WorkingMemory(),
    });
    expect(turn1.kind).toBe('plan');
    if (turn1.kind !== 'plan') throw new Error('Expected plan on turn 1');
    expect(turn1.steps[0]!.tool).toBe(asyncTool.name);
    expect(turn1.steps[0]!.args).toEqual({ jobKind: 'sync_all' });
    expect(validateSchemaValue(turn1.steps[0]!.args, asyncTool.inputSchema, 'input', 'resolved')).toBeNull();

    // Turn 2 in the SAME conversation without 202: must NOT stay stuck on 202 and must pass strict schema validation
    const turn2 = await planner.processMessage({
      userMessage: `Bây giờ hãy tạo mục mới trên ${customSlug}`,
      history: [
        { role: 'user', content: `Chạy tác vụ bất đồng bộ HTTP 202 startAsyncJob trên ${customSlug}` },
        { role: 'assistant', content: 'Đã lập kế hoạch bất đồng bộ.' },
      ],
      memory: new WorkingMemory(),
    });
    expect(turn2.kind).toBe('plan');
    if (turn2.kind !== 'plan') throw new Error('Expected plan on turn 2');
    expect(turn2.steps[0]!.tool).toBe(richTool.name);

    const args = turn2.steps[0]!.args as Record<string, any>;
    expect(validateSchemaValue(args, richTool.inputSchema, 'input', 'resolved')).toBeNull();
    expect(args.name).toBe('enum-alpha');
    expect(args.jobKind).toEqual({ mode: 'fast' });
    expect(typeof args.text).toBe('string');
    expect(args.text.length).toBeGreaterThanOrEqual(3);
    expect(args.text.length).toBeLessThanOrEqual(6);
    expect(args.metadata.regionCode).toMatch(/^[A-Z]{3}$/);
    expect(args.metadata.postalCode).toMatch(/^[0-9]{4}$/);
    expect(args.tags).toHaveLength(3);
    expect(typeof args.nullableNote).toBe('string');
    expect(typeof args.constrainedUnion).toBe('string');
    expect(args.constrainedUnion.length).toBeGreaterThanOrEqual(5);
    expect(args.nullableCount).toBe(5);
    expect(args.upperLabel).toMatch(/^[A-Z]{5,7}$/);

    // Verify large minItems is capped at 10 in provider synthesis
    const largeArrayTool = createDiscoveredTool({
      slug: customSlug,
      toolKey: 'create_batch',
      title: 'Create Batch',
      description: 'Tests minItems cap at 10',
      inputSchema: {
        type: 'object',
        properties: {
          items: { type: 'array', minItems: 15, items: { type: 'string' } },
        },
        required: ['items'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
      },
      transportSpec: { driverType: 'openapi_rest', method: 'POST', pathTemplate: '/batch' },
      sideEffect: 'write',
      riskLevel: 'medium',
    }).definition;
    const cappedPlan = JSON.parse(
      await provider.generatePlan({
        systemPrompt: '',
        conversationHistory: [{ role: 'user', content: `Tạo batch trên ${customSlug}` }],
        toolCatalog: [largeArrayTool],
        workingMemory: {},
      }),
    );
    expect(cappedPlan.steps[0].args.items).toHaveLength(10);
  });
});
