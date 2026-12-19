import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  DigestInput,
  GenericDigestConfigV1,
  ScheduleRecurrence,
  ServicePlugin,
} from '@wap/tool-schemas';
import {
  buildGenericDigestCandidate,
  digestHash,
} from '../../../src/services/schedules/generic-digest-candidate.js';
import { nextOccurrence } from '../../../src/services/schedules/next-occurrence.js';
import { validateGenericDigestConfigV1 } from '@wap/tool-schemas';
import { createMigratedSchema } from '../../helpers/gmail-test-db.js';

const APP_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const WORKSPACE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WORKSPACE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makePlugins(): Map<string, ServicePlugin> {
  const trello: ServicePlugin = {
    id: 'trello',
    kind: 'native',
    displayName: 'Trello',
    description: 'Trello source',
    ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
    resolveRuntime: async () => null,
    digestSource: {
      supportedWorkspaceModes: ['personal', 'organization'],
      normalizeParams: (params) =>
        typeof params.boardId === 'string'
          ? { ...params, boardId: params.boardId.trim().toUpperCase() }
          : params,
      validateParams: (params) =>
        typeof params.boardId === 'string' && /^[A-Z0-9_-]+$/.test(params.boardId)
          ? null
          : 'Invalid boardId',
      readItems: async () => ({ items: [] }),
    },
  };

  const github: ServicePlugin = {
    id: 'github',
    kind: 'native',
    displayName: 'GitHub',
    description: 'GitHub source',
    ui: { category: 'dev', iconKey: 'github', connectMode: 'oauth2' },
    resolveRuntime: async () => null,
    digestSource: {
      supportedWorkspaceModes: ['personal', 'organization'],
      normalizeParams: (params) =>
        typeof params.repo === 'string'
          ? { ...params, repo: params.repo.trim().toLowerCase() }
          : params,
      validateParams: (params) =>
        typeof params.repo === 'string' && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(params.repo)
          ? null
          : 'Invalid repo',
      readItems: async () => ({ items: [] }),
    },
  };

  const slack: ServicePlugin = {
    id: 'slack',
    kind: 'native',
    displayName: 'Slack',
    description: 'Slack destination',
    ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
    resolveRuntime: async () => null,
    digestDestination: {
      supportedWorkspaceModes: ['personal', 'organization'],
      normalizeTarget: (target) =>
        typeof target.channelId === 'string'
          ? { ...target, channelId: target.channelId.trim().toUpperCase() }
          : target,
      validateTarget: (target) =>
        typeof target.channelId === 'string' && /^C[A-Z0-9]+$/.test(target.channelId)
          ? null
          : 'Invalid channelId',
      deliver: async () => ({ externalId: 'ts-123' }),
    },
  };

  return new Map([
    [trello.id, trello],
    [github.id, github],
    [slack.id, slack],
  ]);
}

function baseInput(): DigestInput {
  return {
    version: 1,
    workspaceMode: 'organization',
    workspaceId: WORKSPACE_A,
    sources: [
      {
        pluginId: 'trello',
        binding: {
          pluginId: 'trello',
          bindingKey: 'native:trello',
          credentialId: 'cred-trello-1',
          identityVersion: 1,
          scopeHash: 'scope-trello-1',
          policyVersion: 1,
        },
        params: { boardId: 'BOARD1', includeOverdue: true, limit: 10 },
      },
      {
        pluginId: 'github',
        binding: {
          pluginId: 'github',
          bindingKey: 'native:github',
          credentialId: 'cred-github-1',
          identityVersion: 1,
          scopeHash: 'scope-github-1',
        },
        params: { repo: 'acme/api', state: 'open' },
      },
    ],
    destination: {
      pluginId: 'slack',
      binding: {
        pluginId: 'slack',
        bindingKey: 'native:slack',
        credentialId: 'cred-slack-1',
        identityVersion: 1,
        scopeHash: 'scope-slack-1',
      },
      target: { channelId: 'C12345', threadMode: 'none' },
    },
    includeAiSummary: true,
    focus: 'Prioritize blockers',
  };
}

const baseRecurrence: ScheduleRecurrence = {
  type: 'weekly',
  time: '08:00',
  days: [1, 3, 5],
};

describe('generic digest canonical hashing and PG JSONB roundtrip', () => {
  let db: Awaited<ReturnType<typeof createMigratedSchema>>;

  beforeAll(async () => {
    db = await createMigratedSchema('generic_digest_v1');
  });

  afterAll(async () => {
    await db.close();
  });

  it('produces identical 64-hex SHA-256 hash across key reorderings, equivalent weekly day sets, and stripped root configHash', () => {
    const original = digestHash(baseInput(), baseRecurrence);
    expect(original).toMatch(/^[0-9a-f]{64}$/);

    const reordered: DigestInput = {
      focus: '  Prioritize blockers  ',
      includeAiSummary: true,
      destination: {
        target: { threadMode: 'none', channelId: 'C12345' },
        binding: {
          scopeHash: 'scope-slack-1',
          identityVersion: 1,
          credentialId: 'cred-slack-1',
          bindingKey: 'native:slack',
          pluginId: 'slack',
        },
        pluginId: 'slack',
      },
      sources: [
        {
          params: { limit: 10, includeOverdue: true, boardId: 'BOARD1' },
          binding: {
            policyVersion: 1,
            scopeHash: 'scope-trello-1',
            identityVersion: 1,
            credentialId: 'cred-trello-1',
            bindingKey: 'native:trello',
            pluginId: 'trello',
          },
          pluginId: 'trello',
        },
        {
          params: { state: 'open', repo: 'acme/api' },
          binding: {
            scopeHash: 'scope-github-1',
            identityVersion: 1,
            credentialId: 'cred-github-1',
            bindingKey: 'native:github',
            pluginId: 'github',
          },
          pluginId: 'github',
        },
      ],
      workspaceId: WORKSPACE_A.toUpperCase(),
      workspaceMode: 'organization',
      version: 1,
    };

    const reorderedRecurrence = {
      days: [5, 1, 3, 1],
      time: '08:00',
      type: 'weekly',
    } as unknown as ScheduleRecurrence;

    expect(digestHash(reordered, reorderedRecurrence)).toBe(original);

    const withHashA: GenericDigestConfigV1 = { ...baseInput(), configHash: 'a'.repeat(64) };
    const withHashB: GenericDigestConfigV1 = { ...baseInput(), configHash: 'b'.repeat(64) };
    expect(digestHash(withHashA, baseRecurrence)).toBe(original);
    expect(digestHash(withHashB, baseRecurrence)).toBe(original);
  });

  it('changes hash on every semantic field mutation including time in fixed APP_TIME_ZONE', () => {
    const input = baseInput();
    const original = digestHash(input, baseRecurrence);

    const anchor = new Date('2026-12-19T00:00:00.000Z');
    const at0800 = nextOccurrence(baseRecurrence, anchor, APP_TIME_ZONE);
    const shiftedRecurrence: ScheduleRecurrence = { ...baseRecurrence, time: '09:30' };
    const at0930 = nextOccurrence(shiftedRecurrence, anchor, APP_TIME_ZONE);
    expect(at0800?.toISOString()).not.toBe(at0930?.toISOString());

    const mutations: Array<[string, DigestInput, ScheduleRecurrence]> = [
      [
        'swap source order',
        { ...input, sources: [input.sources[1]!, input.sources[0]!] },
        baseRecurrence,
      ],
      [
        'change source params',
        {
          ...input,
          sources: [
            { ...input.sources[0]!, params: { ...input.sources[0]!.params, limit: 20 } },
            input.sources[1]!,
          ],
        },
        baseRecurrence,
      ],
      [
        'change source credentialId',
        {
          ...input,
          sources: [
            {
              ...input.sources[0]!,
              binding: { ...input.sources[0]!.binding, credentialId: 'cred-trello-2' },
            },
            input.sources[1]!,
          ],
        },
        baseRecurrence,
      ],
      [
        'change source identityVersion',
        {
          ...input,
          sources: [
            {
              ...input.sources[0]!,
              binding: { ...input.sources[0]!.binding, identityVersion: 2 },
            },
            input.sources[1]!,
          ],
        },
        baseRecurrence,
      ],
      [
        'change source scopeHash',
        {
          ...input,
          sources: [
            {
              ...input.sources[0]!,
              binding: { ...input.sources[0]!.binding, scopeHash: 'scope-trello-2' },
            },
            input.sources[1]!,
          ],
        },
        baseRecurrence,
      ],
      [
        'change destination credentialId',
        {
          ...input,
          destination: {
            ...input.destination,
            binding: { ...input.destination.binding, credentialId: 'cred-slack-2' },
          },
        },
        baseRecurrence,
      ],
      [
        'change destination identityVersion',
        {
          ...input,
          destination: {
            ...input.destination,
            binding: { ...input.destination.binding, identityVersion: 2 },
          },
        },
        baseRecurrence,
      ],
      [
        'change destination target',
        {
          ...input,
          destination: {
            ...input.destination,
            target: { ...input.destination.target, channelId: 'C99999' },
          },
        },
        baseRecurrence,
      ],
      [
        'change focus',
        { ...input, focus: 'Include completed items' },
        baseRecurrence,
      ],
      [
        'omit focus',
        (({ focus: _drop, ...rest }) => rest)(input),
        baseRecurrence,
      ],
      [
        'change includeAiSummary',
        { ...input, includeAiSummary: false },
        baseRecurrence,
      ],
      [
        'change workspaceId',
        { ...input, workspaceId: WORKSPACE_B },
        baseRecurrence,
      ],
      [
        'change workspaceMode',
        { ...input, workspaceMode: 'personal', workspaceId: null },
        baseRecurrence,
      ],
      [
        'change recurrence time in APP_TIME_ZONE',
        input,
        shiftedRecurrence,
      ],
      [
        'change recurrence days',
        input,
        { type: 'weekly', time: '08:00', days: [1, 3, 6] },
      ],
      [
        'change recurrence type to daily',
        input,
        { type: 'daily', time: '08:00' },
      ],
      [
        'change recurrence type to once',
        input,
        { type: 'once', date: '2026-12-20', time: '08:00' },
      ],
      [
        'change once date',
        input,
        { type: 'once', date: '2026-12-21', time: '08:00' },
      ],
    ];

    const changedHashes: string[] = [];
    for (const [label, mutatedInput, mutatedRecurrence] of mutations) {
      const h = digestHash(mutatedInput, mutatedRecurrence);
      expect(h, label).toMatch(/^[0-9a-f]{64}$/);
      expect(h, label).not.toBe(original);
      changedHashes.push(h);
    }

    expect(new Set(changedHashes).has(original)).toBe(false);
    expect(changedHashes.length).toBe(mutations.length);
  });

  it('builds GenericDigestCandidate with matching configHash and fails closed on invalid inputs', () => {
    const plugins = makePlugins();
    const candidate = buildGenericDigestCandidate({
      config: {
        ...baseInput(),
        sources: [
          {
            ...baseInput().sources[0]!,
            params: { boardId: '  board1  ', includeOverdue: true, limit: 10 },
          },
          {
            ...baseInput().sources[1]!,
            params: { repo: '  Acme/API  ', state: 'open' },
          },
        ],
        destination: {
          ...baseInput().destination,
          target: { channelId: '  c12345  ', threadMode: 'none' },
        },
      },
      recurrence: { type: 'weekly', time: '08:00', days: [5, 1, 3, 3] as never },
      plugins,
      now: new Date('2026-12-19T00:00:00.000Z'),
      timeZone: APP_TIME_ZONE,
    });

    expect(candidate.kind).toBe('digest');
    expect(candidate.canAutoDigest).toBe(true);
    if (!candidate.canAutoDigest) return;

    expect(candidate.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(candidate.config.configHash).toBe(candidate.configHash);
    expect(candidate.configHash).toBe(digestHash(baseInput(), baseRecurrence));

    // Past once recurrence in APP_TIME_ZONE fails closed
    const past = buildGenericDigestCandidate({
      config: baseInput(),
      recurrence: { type: 'once', date: '2026-12-19', time: '06:00' },
      plugins,
      now: new Date('2026-12-19T00:00:00.000Z'), // 07:00 in Asia/Ho_Chi_Minh
      timeZone: APP_TIME_ZONE,
    });
    expect(past.kind).toBe('digest');
    expect(past.canAutoDigest).toBe(false);

    // once recurrence more than 365 days ahead fails closed
    const tooFar = buildGenericDigestCandidate({
      config: baseInput(),
      recurrence: { type: 'once', date: '2028-01-01', time: '08:00' },
      plugins,
      now: new Date('2026-12-19T00:00:00.000Z'),
      timeZone: APP_TIME_ZONE,
    });
    expect(tooFar.kind).toBe('digest');
    expect(tooFar.canAutoDigest).toBe(false);

    // Missing/blank timeZone fails closed instead of skipping once validation
    const missingTz = buildGenericDigestCandidate({
      config: baseInput(),
      recurrence: { type: 'once', date: '2026-12-20', time: '08:00' },
      plugins,
      now: new Date('2026-12-19T00:00:00.000Z'),
      timeZone: undefined as unknown as string,
    });
    expect(missingTz.kind).toBe('digest');
    expect(missingTz.canAutoDigest).toBe(false);

    const blankTz = buildGenericDigestCandidate({
      config: baseInput(),
      recurrence: { type: 'once', date: '2026-12-20', time: '08:00' },
      plugins,
      now: new Date('2026-12-19T00:00:00.000Z'),
      timeZone: '   ',
    });
    expect(blankTz.kind).toBe('digest');
    expect(blankTz.canAutoDigest).toBe(false);

    // Invalid IANA timeZone fails closed instead of throwing RangeError
    const invalidTz = buildGenericDigestCandidate({
      config: baseInput(),
      recurrence: { type: 'once', date: '2026-12-20', time: '08:00' },
      plugins,
      now: new Date('2026-12-19T00:00:00.000Z'),
      timeZone: 'Not/A_Real_Zone',
    });
    expect(invalidTz.kind).toBe('digest');
    expect(invalidTz.canAutoDigest).toBe(false);

    // Invalid params rejected
    const bad = buildGenericDigestCandidate({
      config: {
        ...baseInput(),
        sources: [{ ...baseInput().sources[0]!, params: { boardId: 'bad board!' } }],
      },
      recurrence: baseRecurrence,
      plugins,
      timeZone: APP_TIME_ZONE,
    });
    expect(bad.kind).toBe('digest');
    expect(bad.canAutoDigest).toBe(false);
  });

  it('throws on invalid input passed directly to digestHash', () => {
    expect(() => digestHash({ ...baseInput(), sources: [] }, baseRecurrence)).toThrow();
    expect(() =>
      digestHash(
        {
          ...baseInput(),
          sources: [
            {
              ...baseInput().sources[0]!,
              binding: { ...baseInput().sources[0]!.binding, connectorId: WORKSPACE_A },
            },
          ],
        },
        baseRecurrence,
      ),
    ).toThrow();
    expect(() =>
      digestHash(baseInput(), { type: 'weekly', time: '25:00', days: [1] }),
    ).toThrow();
  });

  it('preserves identical configHash after PostgreSQL JSONB write/read roundtrip and satisfies schedules_kind_digest_check', async () => {
    const plugins = makePlugins();
    const user = await db.person('Digest Tester');
    const convId = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, 'Generic digest test')`,
      [convId, user.id],
    );

    const candidate = buildGenericDigestCandidate({
      config: baseInput(),
      recurrence: { type: 'weekly', time: '08:00', days: [5, 1, 3] },
      plugins,
      now: new Date('2026-12-19T00:00:00.000Z'),
      timeZone: APP_TIME_ZONE,
    });
    expect(candidate.canAutoDigest).toBe(true);
    if (!candidate.canAutoDigest) return;

    const normalizedRecurrence: ScheduleRecurrence = { type: 'weekly', time: '08:00', days: [1, 3, 5] };
    const inserted = await db.pool.query<{
      id: string;
      digest_config: GenericDigestConfigV1;
      digest_config_hash: string;
      recurrence: ScheduleRecurrence;
    }>(
      `INSERT INTO schedules (
         user_id, conv_id, name, request, recurrence, services, status, kind,
         digest_config, digest_config_hash, digest_approved_at
       )
       VALUES ($1, $2, 'Bản tin tổng hợp', 'Gửi bản tin', $3::jsonb, '{trello,github,slack}', 'paused', 'digest',
               $4::jsonb, $5, now())
       RETURNING id, digest_config, digest_config_hash, recurrence`,
      [
        user.id,
        convId,
        JSON.stringify(normalizedRecurrence),
        JSON.stringify(candidate.config),
        candidate.configHash,
      ],
    );

    const row = inserted.rows[0]!;
    expect(row.digest_config_hash).toBe(candidate.configHash);
    expect(row.digest_config.configHash).toBe(candidate.configHash);

    const validated = validateGenericDigestConfigV1(row.digest_config, { plugins });
    expect(validated.ok).toBe(true);

    const rehashed = digestHash(row.digest_config, row.recurrence);
    expect(rehashed).toBe(candidate.configHash);
    expect(rehashed).toBe(row.digest_config_hash);

    // Invalid hash rejected by schedules_kind_digest_check
    const convId2 = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, 'Invalid hash test')`,
      [convId2, user.id],
    );
    await expect(
      db.pool.query(
        `INSERT INTO schedules (
           user_id, conv_id, name, request, recurrence, services, status, kind,
           digest_config, digest_config_hash, digest_approved_at
         )
         VALUES ($1, $2, 'Bad', 'Bad', $3::jsonb, '{trello,slack}', 'paused', 'digest',
                 $4::jsonb, 'not-a-64-hex-hash', now())`,
        [
          user.id,
          convId2,
          JSON.stringify(normalizedRecurrence),
          JSON.stringify(candidate.config),
        ],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'schedules_kind_digest_check' });
  });
});
