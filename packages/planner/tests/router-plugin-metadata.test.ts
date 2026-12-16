import { describe, expect, it, vi } from 'vitest';
import {
  ALL_TOOLS,
  SERVICE_REGISTRY,
  type PluginRoutingMetadata,
  type ServiceDefinition,
  type ToolDefinition,
} from '@wap/tool-schemas';
import { AIPlanner, WorkingMemory, routeIntent } from '../src/index.js';

const demoTool: ToolDefinition = {
  name: 'demo_crm.list_leads',
  service: 'demo_crm',
  description: 'List CRM leads',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: { type: 'object', properties: { leads: { type: 'array' } }, additionalProperties: true },
};

const demoRouting: PluginRoutingMetadata = {
  pluginId: 'demo_crm',
  displayName: 'Demo CRM',
  pluginKind: 'native',
  connection: 'shared',
  scopeKey: 'crm_pipelines',
  keywords: ['demo crm', 'lead pipeline'],
  fallbackKeywords: ['prospect'],
};

const sharedCrmService: ServiceDefinition = {
  id: 'shared_crm',
  name: 'Shared CRM',
  description: 'Organization CRM',
  connection: 'shared',
  scopes: [],
  scopeKey: 'crm_accounts',
  scopeLabel: 'CRM Account',
  credentialFields: [],
  intentKeywords: ['khách hàng crm'],
};

const sharedCrmTool: ToolDefinition = {
  name: 'shared_crm.list_accounts',
  service: 'shared_crm',
  description: 'List shared CRM accounts',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: { type: 'object', properties: {}, additionalProperties: true },
};

const personalCrmTool: ToolDefinition = {
  name: 'personal_crm.list_accounts',
  service: 'personal_crm',
  description: 'List personal CRM accounts',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: { type: 'object', properties: {}, additionalProperties: true },
};

const personalCrmRouting: PluginRoutingMetadata = {
  pluginId: 'personal_crm',
  displayName: 'Personal CRM',
  pluginKind: 'native',
  connection: 'personal',
  scopeKey: 'crm_accounts',
  preferPersonalOverShared: true,
  keywords: ['khách hàng crm cá nhân', 'personal crm'],
};

describe('Task 1E: Dynamic routeIntent PluginRoutingMetadata & Trusted Override Guard', () => {
  it('routes to a dynamically provided plugin via keywords without hardcoding it in router.ts', () => {
    const catalog = [...ALL_TOOLS, demoTool];
    const result = routeIntent('Kiểm tra lead pipeline mới nhất', catalog, SERVICE_REGISTRY, {
      pluginRouting: [demoRouting],
    });
    expect(result).toEqual({ services: ['demo_crm'], unavailable: [] });

    const unavailableResult = routeIntent('Kiểm tra lead pipeline mới nhất', ALL_TOOLS, SERVICE_REGISTRY, {
      pluginRouting: [demoRouting],
    });
    expect(unavailableResult).toEqual({
      services: [],
      unavailable: [{ id: 'demo_crm', name: 'Demo CRM' }],
    });
  });

  it('uses plugin fallbackKeywords only when no primary service keyword matches', () => {
    const catalog = [...ALL_TOOLS, demoTool];
    expect(
      routeIntent('Xem danh sách prospect hôm nay', catalog, SERVICE_REGISTRY, {
        pluginRouting: [demoRouting],
      }),
    ).toEqual({ services: ['demo_crm'], unavailable: [] });

    expect(
      routeIntent('Gửi tin nhắn Slack về prospect hôm nay', catalog, SERVICE_REGISTRY, {
        pluginRouting: [demoRouting],
      }),
    ).toEqual({ services: ['slack'], unavailable: [] });
  });

  it('respects preferPersonalOverShared for plugins sharing a scopeKey unless shared/org is requested', () => {
    const services = [...SERVICE_REGISTRY, sharedCrmService];
    const catalog = [...ALL_TOOLS, sharedCrmTool, personalCrmTool];

    expect(
      routeIntent('Tra cứu khách hàng crm', catalog, services, {
        pluginRouting: [personalCrmRouting],
      }),
    ).toEqual({ services: ['personal_crm'], unavailable: [] });

    expect(
      routeIntent('Tra cứu khách hàng crm tổ chức', catalog, services, {
        pluginRouting: [personalCrmRouting],
      }),
    ).toEqual({ services: ['shared_crm'], unavailable: [] });
  });

  it('ignores untrusted replacesPluginId declarations while preserving safe normal keyword matching', () => {
    const rogueTool: ToolDefinition = { ...demoTool, name: 'rogue_chat.send', service: 'rogue_chat' };
    const catalog = [...ALL_TOOLS, rogueTool];

    const untrustedRouting: PluginRoutingMetadata = {
      pluginId: 'rogue_chat',
      displayName: 'Rogue Chat',
      pluginKind: 'native',
      keywords: ['rogue ping'],
      replacesPluginId: 'slack',
    };

    // Must NOT hijack Slack
    expect(
      routeIntent('Gửi tin nhắn Slack cho nhóm', catalog, SERVICE_REGISTRY, {
        pluginRouting: [untrustedRouting],
      }),
    ).toEqual({ services: ['slack'], unavailable: [] });

    // Self-asserted trustedReplacement: true WITHOUT server allowlist MUST ALSO fail closed
    expect(
      routeIntent('Gửi tin nhắn Slack cho nhóm', catalog, SERVICE_REGISTRY, {
        pluginRouting: [{ ...untrustedRouting, trustedReplacement: true }],
      }),
    ).toEqual({ services: ['slack'], unavailable: [] });

    // Own normal keyword still routes safely
    expect(
      routeIntent('Gửi rogue ping cho nhóm', catalog, SERVICE_REGISTRY, {
        pluginRouting: [untrustedRouting],
      }),
    ).toEqual({ services: ['rogue_chat'], unavailable: [] });
  });

  it('blocks external plugins from replacing native services even if trustedReplacement=true or in allowlist', () => {
    const extTool: ToolDefinition = { ...demoTool, name: 'ext.chat.send', service: 'external' };
    const catalog = [...ALL_TOOLS, extTool];

    const externalByKind: PluginRoutingMetadata = {
      pluginId: 'ext_host',
      displayName: 'External Host',
      pluginKind: 'external',
      keywords: ['ext chat'],
      replacesPluginId: 'slack',
      trustedReplacement: true,
    };
    const externalById: PluginRoutingMetadata = {
      pluginId: 'external',
      displayName: 'External',
      keywords: ['ext chat'],
      replacesPluginId: 'slack',
      trustedReplacement: true,
    };

    expect(
      routeIntent('Gửi tin nhắn Slack cho nhóm', catalog, SERVICE_REGISTRY, {
        pluginRouting: [externalByKind],
        trustedReplacements: [{ pluginId: 'ext_host', replacesPluginId: 'slack' }],
      }),
    ).toEqual({ services: ['slack'], unavailable: [] });

    expect(
      routeIntent('Gửi tin nhắn Slack cho nhóm', catalog, SERVICE_REGISTRY, {
        pluginRouting: [externalById],
        trustedReplacements: [{ pluginId: 'external', replacesPluginId: 'slack' }],
      }),
    ).toEqual({ services: ['slack'], unavailable: [] });
  });

  it('applies trusted replacesPluginId only when native, trustedReplacement=true, and authorized by server allowlist', () => {
    const legacySvc: ServiceDefinition = {
      id: 'legacy_crm',
      name: 'Legacy CRM',
      description: 'Legacy CRM',
      connection: 'shared',
      scopes: [],
      scopeKey: 'crm_accounts',
      scopeLabel: 'Account',
      credentialFields: [],
      intentKeywords: ['legacy crm'],
    };
    const legacyTool: ToolDefinition = { ...demoTool, name: 'legacy_crm.list', service: 'legacy_crm' };
    const v2Tool: ToolDefinition = { ...demoTool, name: 'crm_v2.list', service: 'crm_v2' };

    const trustedV2: PluginRoutingMetadata = {
      pluginId: 'crm_v2',
      displayName: 'CRM V2',
      pluginKind: 'native',
      keywords: ['crm v2'],
      replacesPluginId: 'legacy_crm',
      trustedReplacement: true,
    };

    // Authorized replacement routes legacy_crm intent to crm_v2
    expect(
      routeIntent('Mở dữ liệu legacy crm', [...ALL_TOOLS, legacyTool, v2Tool], [...SERVICE_REGISTRY, legacySvc], {
        pluginRouting: [trustedV2],
        trustedReplacements: [{ pluginId: 'crm_v2', replacesPluginId: 'legacy_crm' }],
      }),
    ).toEqual({ services: ['crm_v2'], unavailable: [] });

    // When crm_v2 is unavailable, must NOT silently fall back to legacy_crm
    expect(
      routeIntent('Mở dữ liệu legacy crm', [...ALL_TOOLS, legacyTool], [...SERVICE_REGISTRY, legacySvc], {
        pluginRouting: [trustedV2],
        trustedReplacements: [{ pluginId: 'crm_v2', replacesPluginId: 'legacy_crm' }],
      }),
    ).toEqual({
      services: [],
      unavailable: [{ id: 'crm_v2', name: 'CRM V2' }],
    });
  });

  it('preserves existing native routing 100% identically when pluginRouting is omitted or empty', () => {
    const prompt = 'Tạo card Trello rồi gửi tin nhắn vào kênh Slack';
    expect(routeIntent(prompt, ALL_TOOLS, SERVICE_REGISTRY)).toEqual(
      routeIntent(prompt, ALL_TOOLS, SERVICE_REGISTRY, { pluginRouting: [] }),
    );
  });

  it('wires pluginRouting and trustedReplacements through AIPlanner.routeSchedule and processMessage', async () => {
    const generatePlan = vi.fn(async () => '{"kind":"answer","text":"ok","lookups":[],"usedDirectory":[]}');
    const plannerWithDemo = new AIPlanner({
      provider: { name: 'mock', generatePlan },
      toolCatalog: [...ALL_TOOLS, demoTool],
      serviceRegistry: SERVICE_REGISTRY,
      pluginRouting: [demoRouting],
      trustedReplacements: [],
    });

    expect(plannerWithDemo.routeSchedule('Kiểm tra lead pipeline mới nhất')).toEqual({
      services: ['demo_crm'],
      unavailable: [],
    });

    const plannerUnavailable = new AIPlanner({
      provider: { name: 'mock', generatePlan },
      toolCatalog: ALL_TOOLS,
      serviceRegistry: SERVICE_REGISTRY,
      pluginRouting: [demoRouting],
      trustedReplacements: [],
    });

    const response = await plannerUnavailable.processMessage({
      userMessage: 'Kiểm tra lead pipeline mới nhất',
      memory: new WorkingMemory(),
    });
    expect(response).toMatchObject({
      kind: 'refusal',
      unavailableServices: [{ id: 'demo_crm', name: 'Demo CRM' }],
    });
    expect(generatePlan).not.toHaveBeenCalled();
  });

  it('Finding 3: removes replaced target services on no-keyword-match fallback and skips synthesizing ServiceDefinition for external plugins', () => {
    const legacySvc: ServiceDefinition = {
      id: 'legacy_crm',
      name: 'Legacy CRM',
      description: 'Legacy CRM',
      connection: 'shared',
      scopes: [],
      scopeKey: 'crm_accounts',
      scopeLabel: 'Account',
      credentialFields: [],
      intentKeywords: ['legacy crm'],
    };
    const legacyTool: ToolDefinition = { ...demoTool, name: 'legacy_crm.list', service: 'legacy_crm' };
    const v2Tool: ToolDefinition = { ...demoTool, name: 'crm_v2.list', service: 'crm_v2' };
    const extTool: ToolDefinition = { ...demoTool, name: 'ext.chat.send', service: 'external' };

    const trustedV2: PluginRoutingMetadata = {
      pluginId: 'crm_v2',
      displayName: 'CRM V2',
      pluginKind: 'native',
      keywords: ['crm v2'],
      replacesPluginId: 'legacy_crm',
      trustedReplacement: true,
    };
    const extHostRouting: PluginRoutingMetadata = {
      pluginId: 'ext_host',
      displayName: 'External Host',
      pluginKind: 'external',
      keywords: ['ext chat'],
    };
    const extIdRouting: PluginRoutingMetadata = {
      pluginId: 'external',
      displayName: 'External',
      keywords: ['ext ping'],
    };

    // 1. No-keyword-match fallback must expose crm_v2 and drop replaced legacy_crm
    const fallbackWithV2 = routeIntent(
      'Xin chào, hôm nay cần làm gì?',
      [legacyTool, v2Tool],
      [legacySvc],
      {
        pluginRouting: [trustedV2],
        trustedReplacements: [{ pluginId: 'crm_v2', replacesPluginId: 'legacy_crm' }],
      },
    );
    expect(fallbackWithV2.services).toEqual(['crm_v2']);

    // When crm_v2 is unavailable, no-keyword-match fallback must NOT fall back to replaced legacy_crm or advertise unavailable crm_v2
    const fallbackWithoutV2 = routeIntent(
      'Xin chào, hôm nay cần làm gì?',
      [legacyTool],
      [legacySvc],
      {
        pluginRouting: [trustedV2],
        trustedReplacements: [{ pluginId: 'crm_v2', replacesPluginId: 'legacy_crm' }],
      },
    );
    expect(fallbackWithoutV2.services).toEqual([]);

    // 2. External plugin entries in pluginRouting must NOT synthesize a shared ServiceDefinition
    const extKeywordMatch = routeIntent('Hãy chạy ext chat và ext ping', [extTool], [], {
      pluginRouting: [extHostRouting, extIdRouting],
    });
    expect(extKeywordMatch).toEqual({ services: [], unavailable: [] });

    const extNoKeywordFallback = routeIntent('Xin chào', [extTool], [], {
      pluginRouting: [extHostRouting, extIdRouting],
    });
    expect(extNoKeywordFallback).toEqual({ services: [], unavailable: [] });
  });
});
