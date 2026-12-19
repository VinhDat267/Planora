import { describe, expect, it } from 'vitest';
import {
  canonicalizeJsonValue,
  normalizeDigestRecurrence,
  validateGenericDigestConfigV1,
  validateGenericDigestInput,
  type DeliveryReceipt,
  type DigestInput,
  type GenericDigestCandidate,
  type GenericDigestConfigV1,
  type ScheduleKind,
  type ScheduleProposalMetadata,
  type ScheduleRunView,
  type ScheduleView,
  type ServicePlugin,
  type SheetsDigestConfigV1,
  type SheetsDigestDelivery,
} from '../src/index.js';

const ORG_WORKSPACE_ID = '11111111-2222-4333-8444-555555555555';

function makePlugin(overrides: Partial<ServicePlugin> & { id: string }): ServicePlugin {
  return {
    displayName: overrides.id,
    description: `${overrides.id} plugin`,
    ui: { category: 'test', iconKey: overrides.id, connectMode: 'oauth2' },
    resolveRuntime: async () => null,
    ...overrides,
  };
}

function makePlugins(): Map<string, ServicePlugin> {
  const trello = makePlugin({
    id: 'trello',
    kind: 'native',
    digestSource: {
      supportedWorkspaceModes: ['personal', 'organization'],
      normalizeParams: (params) => {
        if (typeof params.boardId === 'string') {
          return { ...params, boardId: params.boardId.trim().toUpperCase() };
        }
        return params;
      },
      validateParams: (params) => {
        if (typeof params.boardId !== 'string' || !/^[A-Z0-9_-]+$/.test(params.boardId)) {
          return 'Invalid Trello boardId';
        }
        return null;
      },
      readItems: async () => ({ items: [] }),
    },
  });

  const notion = makePlugin({
    id: 'notion',
    kind: 'native',
    digestSource: {
      supportedWorkspaceModes: ['organization'],
      normalizeParams: (params) => {
        if (typeof params.databaseId === 'string') {
          return { ...params, databaseId: params.databaseId.trim().toLowerCase().replaceAll('-', '') };
        }
        return params;
      },
      validateParams: (params) => {
        if (typeof params.databaseId !== 'string' || !/^[0-9a-f]{8,}$/.test(params.databaseId)) {
          return 'Invalid Notion databaseId';
        }
        return null;
      },
      readItems: async () => ({ items: [] }),
    },
  });

  const slack = makePlugin({
    id: 'slack',
    kind: 'native',
    digestDestination: {
      supportedWorkspaceModes: ['personal', 'organization'],
      normalizeTarget: (target) => {
        if (typeof target.channelId === 'string') {
          return { ...target, channelId: target.channelId.trim().toUpperCase() };
        }
        return target;
      },
      validateTarget: (target) => {
        if (typeof target.channelId !== 'string' || !/^C[A-Z0-9]+$/.test(target.channelId)) {
          return 'Invalid Slack channelId';
        }
        return null;
      },
      deliver: async () => ({ externalId: 'ts-1' }),
    },
  });

  const sourceOnly = makePlugin({
    id: 'sourceonly',
    kind: 'native',
    digestSource: {
      readItems: async () => ({ items: [] }),
    },
  });

  const destOnly = makePlugin({
    id: 'destonly',
    kind: 'native',
    digestDestination: {
      deliver: async () => ({ externalId: 'ext-1' }),
    },
  });

  const noDigest = makePlugin({
    id: 'nodigest',
    kind: 'native',
  });

  const externalPlugin = makePlugin({
    id: 'customcrm',
    kind: 'external',
    digestSource: { readItems: async () => ({ items: [] }) },
    digestDestination: { deliver: async () => ({ externalId: 'ext-9' }) },
  });

  return new Map([
    [trello.id, trello],
    [notion.id, notion],
    [slack.id, slack],
    [sourceOnly.id, sourceOnly],
    [destOnly.id, destOnly],
    [noDigest.id, noDigest],
    [externalPlugin.id, externalPlugin],
  ]);
}

function singleSourceInput(): DigestInput {
  return {
    version: 1,
    workspaceMode: 'personal',
    workspaceId: null,
    sources: [
      {
        pluginId: 'trello',
        binding: {
          pluginId: 'trello',
          bindingKey: 'native:trello',
          credentialId: 'cred-trello-1',
          identityVersion: 1,
          scopeHash: 'scope-a',
        },
        params: { boardId: '  abc123  ', includeDone: false },
      },
    ],
    destination: {
      pluginId: 'slack',
      binding: {
        pluginId: 'slack',
        bindingKey: 'native:slack',
        credentialId: 'cred-slack-1',
        identityVersion: 1,
      },
      target: { channelId: '  c012345  ' },
    },
    includeAiSummary: true,
    focus: '  Overdue cards  ',
  };
}

describe('GenericDigestConfigV1 validation and normalization', () => {
  it('accepts a valid single-source personal config and normalizes resource IDs, focus, and key order', () => {
    const plugins = makePlugins();
    const res = validateGenericDigestInput(singleSourceInput(), { plugins });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.version).toBe(1);
    expect(res.value.workspaceMode).toBe('personal');
    expect(res.value.workspaceId).toBeNull();
    expect(res.value.sources[0]?.params).toEqual({ boardId: 'ABC123', includeDone: false });
    expect(res.value.destination.target).toEqual({ channelId: 'C012345' });
    expect(res.value.focus).toBe('Overdue cards');
    expect(Object.keys(res.value.sources[0]?.params ?? {})).toEqual(['boardId', 'includeDone']);
  });

  it('accepts a valid two-source organization config, lowercases UUID workspaceId, and preserves source order', () => {
    const plugins = makePlugins();
    const input: DigestInput = {
      version: 1,
      workspaceMode: 'organization',
      workspaceId: ORG_WORKSPACE_ID.toUpperCase(),
      sources: [
        {
          pluginId: 'notion',
          binding: {
            pluginId: 'notion',
            bindingKey: 'native:notion:ws-1',
            credentialId: 'cred-notion-1',
            identityVersion: 2,
            scopeHash: 'scope-notion',
          },
          params: { databaseId: '  ABCD-EF12-3456  ' },
        },
        {
          pluginId: 'trello',
          binding: {
            pluginId: 'trello',
            bindingKey: 'native:trello',
            credentialId: 'cred-trello-1',
            identityVersion: 1,
          },
          params: { boardId: 'board_2' },
        },
      ],
      destination: {
        pluginId: 'slack',
        binding: {
          pluginId: 'slack',
          bindingKey: 'native:slack:team-1',
          credentialId: 'cred-slack-1',
          identityVersion: 3,
        },
        target: { channelId: 'C99999' },
      },
      includeAiSummary: false,
      focus: '   ',
    };

    const res = validateGenericDigestInput(input, { plugins });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.workspaceId).toBe(ORG_WORKSPACE_ID);
    expect(res.value.sources.map((s) => s.pluginId)).toEqual(['notion', 'trello']);
    expect(res.value.sources[0]?.params).toEqual({ databaseId: 'abcdef123456' });
    expect(res.value.sources[1]?.params).toEqual({ boardId: 'BOARD_2' });
    expect('focus' in res.value).toBe(false);
  });

  it('rejects empty sources array', () => {
    const plugins = makePlugins();
    const input = { ...singleSourceInput(), sources: [] };
    const res = validateGenericDigestInput(input, { plugins });
    expect(res.ok).toBe(false);
  });

  it.each([2, 0, '1', null, undefined])('rejects unknown version %s', (version) => {
    const plugins = makePlugins();
    const res = validateGenericDigestInput({ ...singleSourceInput(), version }, { plugins });
    expect(res.ok).toBe(false);
  });

  it('rejects invalid workspaceMode and workspaceId combinations', () => {
    const plugins = makePlugins();
    const base = singleSourceInput();

    expect(validateGenericDigestInput({ ...base, workspaceId: ORG_WORKSPACE_ID }, { plugins }).ok).toBe(false);
    expect(validateGenericDigestInput({ ...base, workspaceId: '' }, { plugins }).ok).toBe(false);
    expect(validateGenericDigestInput({ ...base, workspaceMode: 'organization', workspaceId: null }, { plugins }).ok).toBe(false);
    expect(validateGenericDigestInput({ ...base, workspaceMode: 'organization', workspaceId: 'not-a-uuid' }, { plugins }).ok).toBe(false);
    expect(validateGenericDigestInput({ ...base, workspaceMode: 'legacy', workspaceId: null }, { plugins }).ok).toBe(false);
    expect(validateGenericDigestInput({ ...base, workspaceMode: 'team', workspaceId: ORG_WORKSPACE_ID }, { plugins }).ok).toBe(false);
  });

  it('rejects binding pluginId mismatches, invalid bindingKeys, invalid credentials, and invalid identityVersion', () => {
    const plugins = makePlugins();
    const base = singleSourceInput();

    expect(
      validateGenericDigestInput(
        {
          ...base,
          sources: [
            {
              ...base.sources[0]!,
              binding: { ...base.sources[0]!.binding, pluginId: 'slack' },
            },
          ],
        },
        { plugins },
      ).ok,
    ).toBe(false);

    expect(
      validateGenericDigestInput(
        {
          ...base,
          destination: {
            ...base.destination,
            binding: { ...base.destination.binding, bindingKey: 'native:trello' },
          },
        },
        { plugins },
      ).ok,
    ).toBe(false);

    expect(
      validateGenericDigestInput(
        {
          ...base,
          sources: [
            {
              ...base.sources[0]!,
              binding: { ...base.sources[0]!.binding, bindingKey: 'native:trello:' },
            },
          ],
        },
        { plugins },
      ).ok,
    ).toBe(false);

    expect(
      validateGenericDigestInput(
        {
          ...base,
          sources: [
            {
              ...base.sources[0]!,
              binding: { ...base.sources[0]!.binding, credentialId: '   ' },
            },
          ],
        },
        { plugins },
      ).ok,
    ).toBe(false);

    for (const identityVersion of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        validateGenericDigestInput(
          {
            ...base,
            sources: [
              {
                ...base.sources[0]!,
                binding: { ...base.sources[0]!.binding, identityVersion: identityVersion as number },
              },
            ],
          },
          { plugins },
        ).ok,
      ).toBe(false);
    }
  });

  it('rejects extra unknown fields at root, source, destination, binding, and unsafe prototype keys', () => {
    const plugins = makePlugins();
    const base = singleSourceInput();

    expect(validateGenericDigestInput({ ...base, extra: true }, { plugins }).ok).toBe(false);
    expect(validateGenericDigestInput({ ...base, configHash: 'a'.repeat(64) }, { plugins }).ok).toBe(false);
    expect(
      validateGenericDigestInput(
        { ...base, sources: [{ ...base.sources[0]!, extra: 1 }] },
        { plugins },
      ).ok,
    ).toBe(false);
    expect(
      validateGenericDigestInput(
        { ...base, destination: { ...base.destination, extra: 1 } },
        { plugins },
      ).ok,
    ).toBe(false);
    expect(
      validateGenericDigestInput(
        {
          ...base,
          sources: [
            {
              ...base.sources[0]!,
              binding: { ...base.sources[0]!.binding, extra: 1 },
            },
          ],
        },
        { plugins },
      ).ok,
    ).toBe(false);

    const poisonedParams: Record<string, unknown> = { boardId: 'ABC123' };
    Object.defineProperty(poisonedParams, '__proto__', { value: { polluted: true }, enumerable: true });
    expect(
      validateGenericDigestInput(
        { ...base, sources: [{ ...base.sources[0]!, params: poisonedParams }] },
        { plugins },
      ).ok,
    ).toBe(false);
  });

  it('rejects non-JSON values in params/target/metadata and normalizes -0 to 0', () => {
    const plugins = makePlugins();
    const base = singleSourceInput();

    expect(
      validateGenericDigestInput(
        { ...base, sources: [{ ...base.sources[0]!, params: { boardId: 'ABC123', bad: Number.NaN } }] },
        { plugins },
      ).ok,
    ).toBe(false);
    expect(
      validateGenericDigestInput(
        { ...base, sources: [{ ...base.sources[0]!, params: { boardId: 'ABC123', bad: undefined } }] },
        { plugins },
      ).ok,
    ).toBe(false);
    expect(
      validateGenericDigestInput(
        { ...base, destination: { ...base.destination, target: { channelId: 'C123', bad: new Date() } } },
        { plugins },
      ).ok,
    ).toBe(false);

    const circular: Record<string, unknown> = { boardId: 'ABC123' };
    circular.self = circular;
    expect(
      validateGenericDigestInput(
        { ...base, sources: [{ ...base.sources[0]!, params: circular }] },
        { plugins },
      ).ok,
    ).toBe(false);

    expect(canonicalizeJsonValue({ b: -0, a: [2, 1] })).toEqual({ a: [2, 1], b: 0 });
    expect(Object.is((canonicalizeJsonValue({ b: -0 }) as { b: number }).b, 0)).toBe(true);
  });

  it('rejects missing plugins, missing digestSource/digestDestination capabilities, and unsupported workspaceMode', () => {
    const plugins = makePlugins();
    const base = singleSourceInput();

    expect(
      validateGenericDigestInput(
        { ...base, sources: [{ ...base.sources[0]!, pluginId: 'missing', binding: { ...base.sources[0]!.binding, pluginId: 'missing', bindingKey: 'native:missing' } }] },
        { plugins },
      ).ok,
    ).toBe(false);

    expect(
      validateGenericDigestInput(
        { ...base, sources: [{ ...base.sources[0]!, pluginId: 'destonly', binding: { ...base.sources[0]!.binding, pluginId: 'destonly', bindingKey: 'native:destonly' } }] },
        { plugins },
      ).ok,
    ).toBe(false);

    expect(
      validateGenericDigestInput(
        { ...base, destination: { ...base.destination, pluginId: 'sourceonly', binding: { ...base.destination.binding, pluginId: 'sourceonly', bindingKey: 'native:sourceonly' } } },
        { plugins },
      ).ok,
    ).toBe(false);

    expect(
      validateGenericDigestInput(
        { ...base, sources: [{ ...base.sources[0]!, pluginId: 'nodigest', binding: { ...base.sources[0]!.binding, pluginId: 'nodigest', bindingKey: 'native:nodigest' } }] },
        { plugins },
      ).ok,
    ).toBe(false);

    // notion only supports organization
    expect(
      validateGenericDigestInput(
        {
          ...base,
          workspaceMode: 'personal',
          workspaceId: null,
          sources: [
            {
              pluginId: 'notion',
              binding: { pluginId: 'notion', bindingKey: 'native:notion', credentialId: 'c1', identityVersion: 1 },
              params: { databaseId: 'abcdef12' },
            },
          ],
        },
        { plugins },
      ).ok,
    ).toBe(false);
  });

  it('rejects external plugins mixed with native plugins in any form', () => {
    const plugins = makePlugins();
    const base = singleSourceInput();

    // External plugin kind as source
    expect(
      validateGenericDigestInput(
        {
          ...base,
          sources: [
            {
              pluginId: 'customcrm',
              binding: { pluginId: 'customcrm', bindingKey: 'native:customcrm', credentialId: 'c1', identityVersion: 1 },
              params: {},
            },
          ],
        },
        { plugins },
      ).ok,
    ).toBe(false);

    // External plugin kind as destination
    expect(
      validateGenericDigestInput(
        {
          ...base,
          destination: {
            pluginId: 'customcrm',
            binding: { pluginId: 'customcrm', bindingKey: 'native:customcrm', credentialId: 'c1', identityVersion: 1 },
            target: {},
          },
        },
        { plugins },
      ).ok,
    ).toBe(false);

    // pluginId === 'external' or ext: bindingKey
    expect(
      validateGenericDigestInput(
        {
          ...base,
          sources: [
            {
              pluginId: 'external',
              binding: { pluginId: 'external', bindingKey: 'ext:11111111-2222-4333-8444-555555555555', credentialId: 'c1', identityVersion: 1 },
              params: {},
            },
          ],
        },
        { plugins },
      ).ok,
    ).toBe(false);

    // ext: bindingKey on native plugin
    expect(
      validateGenericDigestInput(
        {
          ...base,
          sources: [
            {
              ...base.sources[0]!,
              binding: { ...base.sources[0]!.binding, bindingKey: 'ext:11111111-2222-4333-8444-555555555555' },
            },
          ],
        },
        { plugins },
      ).ok,
    ).toBe(false);

    // connectorId set on native binding
    expect(
      validateGenericDigestInput(
        {
          ...base,
          sources: [
            {
              ...base.sources[0]!,
              binding: { ...base.sources[0]!.binding, connectorId: ORG_WORKSPACE_ID },
            },
          ],
        },
        { plugins },
      ).ok,
    ).toBe(false);

    // credentialBinding set on native binding
    expect(
      validateGenericDigestInput(
        {
          ...base,
          destination: {
            ...base.destination,
            binding: {
              ...base.destination.binding,
              credentialBinding: {
                connectorId: ORG_WORKSPACE_ID,
                credentialId: 'cred-slack-1',
                identityVersion: 1,
                endpointOrigin: 'https://example.com',
                authConfigHash: 'a'.repeat(64),
                authConfigVersion: 1,
              },
            },
          },
        },
        { plugins },
      ).ok,
    ).toBe(false);
  });

  it('calls validateParams/validateTarget and fails closed on invalid params, targets, or thrown callbacks', () => {
    const plugins = makePlugins();
    const base = singleSourceInput();

    const badParams = validateGenericDigestInput(
      { ...base, sources: [{ ...base.sources[0]!, params: { boardId: 'bad id!' } }] },
      { plugins },
    );
    expect(badParams.ok).toBe(false);
    if (!badParams.ok) expect(badParams.error).toContain('Invalid Trello boardId');

    const badTarget = validateGenericDigestInput(
      { ...base, destination: { ...base.destination, target: { channelId: 'D123' } } },
      { plugins },
    );
    expect(badTarget.ok).toBe(false);
    if (!badTarget.ok) expect(badTarget.error).toContain('Invalid Slack channelId');

    const throwingPlugins = new Map(plugins);
    throwingPlugins.set(
      'trello',
      makePlugin({
        id: 'trello',
        digestSource: {
          normalizeParams: () => {
            throw new Error('normalize boom');
          },
          readItems: async () => ({ items: [] }),
        },
      }),
    );
    expect(validateGenericDigestInput(base, { plugins: throwingPlugins }).ok).toBe(false);

    const badNormalizePlugins = new Map(plugins);
    badNormalizePlugins.set(
      'trello',
      makePlugin({
        id: 'trello',
        digestSource: {
          normalizeParams: () => ({ bad: Number.POSITIVE_INFINITY }),
          readItems: async () => ({ items: [] }),
        },
      }),
    );
    expect(validateGenericDigestInput(base, { plugins: badNormalizePlugins }).ok).toBe(false);
  });

  it('validates complete GenericDigestConfigV1 including 64-hex lowercase configHash', () => {
    const plugins = makePlugins();
    const hash = '0123456789abcdef'.repeat(4);
    const valid = { ...singleSourceInput(), configHash: hash };
    expect(validateGenericDigestConfigV1(valid, { plugins }).ok).toBe(true);
    expect(validateGenericDigestConfigV1({ ...valid, configHash: hash.toUpperCase() }, { plugins }).ok).toBe(false);
    expect(validateGenericDigestConfigV1({ ...valid, configHash: 'short' }, { plugins }).ok).toBe(false);
    expect(validateGenericDigestConfigV1({ ...singleSourceInput() }, { plugins }).ok).toBe(false);
  });

  it('normalizes once, daily, and weekly recurrence (ascending unique days) and rejects invalid values', () => {
    expect(normalizeDigestRecurrence({ type: 'once', date: '2028-02-29', time: '09:30' })).toEqual({
      ok: true,
      value: { type: 'once', date: '2028-02-29', time: '09:30' },
    });
    expect(normalizeDigestRecurrence({ type: 'once', date: '2026-02-30', time: '09:30' }).ok).toBe(false);
    expect(normalizeDigestRecurrence({ type: 'daily', time: '23:59' })).toEqual({
      ok: true,
      value: { type: 'daily', time: '23:59' },
    });
    expect(normalizeDigestRecurrence({ type: 'daily', time: '24:00' }).ok).toBe(false);
    expect(normalizeDigestRecurrence({ type: 'daily', time: '8:00' }).ok).toBe(false);
    expect(normalizeDigestRecurrence({ type: 'weekly', time: '08:00', days: [5, 1, 3, 1, 7] })).toEqual({
      ok: true,
      value: { type: 'weekly', time: '08:00', days: [1, 3, 5, 7] },
    });
    expect(normalizeDigestRecurrence({ type: 'weekly', time: '08:00', days: [] }).ok).toBe(false);
    expect(normalizeDigestRecurrence({ type: 'weekly', time: '08:00', days: [0, 1] }).ok).toBe(false);
    expect(normalizeDigestRecurrence({ type: 'weekly', time: '08:00', days: [8] }).ok).toBe(false);
    expect(normalizeDigestRecurrence({ type: 'weekly', time: '08:00', days: [1.5] }).ok).toBe(false);
    // eslint-disable-next-line no-sparse-arrays
    expect(normalizeDigestRecurrence({ type: 'weekly', time: '08:00', days: [1, , 3] }).ok).toBe(false);
    expect(normalizeDigestRecurrence({ type: 'daily', time: '08:00', extra: true }).ok).toBe(false);
    expect(normalizeDigestRecurrence({ type: 'monthly', time: '08:00' }).ok).toBe(false);
  });

  it('wires digest into ScheduleKind, ScheduleView, ScheduleProposalMetadata, and ScheduleRunView while preserving legacy types', () => {
    const kind: ScheduleKind = 'digest';
    const hash = 'a'.repeat(64);
    const config: GenericDigestConfigV1 = {
      ...singleSourceInput(),
      configHash: hash,
    };
    const receipt: DeliveryReceipt = {
      externalId: '1700000000.000100',
      permalink: 'https://slack.example/archives/C1/p1',
    };
    const candidateOn: GenericDigestCandidate = {
      kind: 'digest',
      canAutoDigest: true,
      config,
      configHash: hash,
    };
    const candidateOff: GenericDigestCandidate = {
      kind: 'digest',
      canAutoDigest: false,
      disabledReason: 'Thiếu quyền đọc.',
    };
    const view: ScheduleView = {
      id: 's1',
      convId: 'c1',
      version: 1,
      name: 'Bản tin',
      request: 'Gửi bản tin',
      recurrence: { type: 'daily', time: '08:00' },
      services: ['trello', 'slack'],
      status: 'active',
      pauseReason: null,
      nextRuns: [],
      lastRun: null,
      kind,
      approvalMode: 'auto_digest',
      digestConfig: config,
      digest: { config, approvedAt: '2026-12-19T00:00:00.000Z' },
    };
    const run: ScheduleRunView = {
      id: 'r1',
      scheduleId: 's1',
      trigger: 'scheduled',
      dueAt: '2026-12-19T01:00:00.000Z',
      createdAt: '2026-12-19T01:00:00.000Z',
      state: 'digest_sent',
      missedCount: 0,
      convId: null,
      planId: null,
      planStatus: null,
      error: null,
      delivery: receipt,
      deliveryResolution: 'confirmed_sent',
      deliveryResolvedAt: '2026-12-19T01:05:00.000Z',
    };
    const proposal: ScheduleProposalMetadata = {
      type: 'schedule_proposal',
      proposal: {
        kind: 'schedule',
        action: 'create',
        name: 'Bản tin',
        request: 'Gửi bản tin',
        recurrence: { type: 'daily', time: '08:00' },
        summary: 'Mỗi ngày lúc 08:00',
      },
      scheduleId: null,
      baseVersion: null,
      services: ['trello', 'slack'],
      nextRuns: [],
      previous: null,
      digestCandidate: candidateOn,
    };

    const legacyCfg: SheetsDigestConfigV1 = {
      version: 1,
      source: { service: 'mysheets', spreadsheetId: 's', spreadsheetTitle: 'T', tailRows: 10 },
      destination: { service: 'slack', channelId: 'C1' },
      includeAiSummary: true,
    };
    const legacyDelivery: SheetsDigestDelivery = {
      destination: 'slack',
      targetId: 'C1',
      spreadsheetId: 's',
      spreadsheetTitle: 'T',
      rowCount: 1,
      summaryMode: 'deterministic',
      sentAt: '2026-12-19T01:00:00.000Z',
    };

    expect(view.kind).toBe('digest');
    expect(run.delivery).toEqual(receipt);
    expect(run.deliveryResolution).toBe('confirmed_sent');
    expect(proposal.digestCandidate).toEqual(candidateOn);
    expect(candidateOff.canAutoDigest).toBe(false);
    expect(legacyCfg.version).toBe(1);
    expect(legacyDelivery.destination).toBe('slack');
  });
});
