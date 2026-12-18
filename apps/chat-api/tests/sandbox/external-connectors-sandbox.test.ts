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
});
