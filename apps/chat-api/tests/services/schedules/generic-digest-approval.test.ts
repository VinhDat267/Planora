import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type {
  DigestInput,
  GenericConnectionBinding,
  GenericDigestCandidate,
  GenericDigestConfigV1,
  ScheduleProposalMetadata,
  ScheduleRecurrence,
  ScheduleResponse,
  ServicePlugin,
} from '@wap/tool-schemas';
import {
  buildGenericDigestCandidate,
  digestHash,
  type GenericDigestBindingResolver,
} from '../../../src/services/schedules/generic-digest-candidate.js';
import { selectScheduleDigestCandidate } from '../../../src/services/schedules/multi-source-digest-candidate.js';
import { ScheduleService } from '../../../src/services/schedules/schedule-service.js';
import { PluginRegistry } from '../../../src/services/plugins/registry.js';
import { MessageRepo } from '../../../src/db/repositories/message-repo.js';
import { WorkspaceRepo } from '../../../src/db/repositories/workspace-repo.js';
import { ChatService } from '../../../src/services/chat-service.js';
import { createApp } from '../../../src/app.js';
import { generateAccessToken } from '../../../src/auth/jwt.js';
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

describe('generic digest approval binding and lifecycle (Task 5A.2)', () => {
  const secret = 'generic_digest_approval_test_secret_32_chars_min';
  const NOW = new Date('2026-12-20T01:00:00.000Z'); // 08:00 Asia/Ho_Chi_Minh

  type Db = Awaited<ReturnType<typeof createMigratedSchema>>;
  type Person = Awaited<ReturnType<Db['person']>>;

  let db: Db;
  let alice: Person;
  let bob: Person;
  let now: Date;
  let events: Array<{ convId: string; event: string; payload: any }>;

  interface LiveState {
    revokedPlugins: Set<string>;
    bindings: Record<string, GenericConnectionBinding>;
    paramsByPlugin: Record<string, Record<string, unknown>>;
    targetByPlugin: Record<string, Record<string, unknown>>;
    onLiveCheck?: (phase: 'source' | 'destination', pluginId: string) => void;
  }

  let liveState: LiveState;
  let registry: PluginRegistry;
  let bindingResolver: GenericDigestBindingResolver;

  const bearer = (who: Person) => `Bearer ${generateAccessToken(who, secret, who.sid).accessToken}`;
  const buildApp = (service: ScheduleService) =>
    createApp({
      jwtSecret: secret,
      userRepo: db.users,
      workspaceRepo: new WorkspaceRepo(db.pool),
      pool: db.pool,
      schedules: {
        service,
        pool: db.pool,
        clock: () => now,
        emit: async (convId: string, event: string, payload: any) => {
          events.push({ convId, event, payload });
        },
      },
    } as any);

  const apiFor = (app: ReturnType<typeof createApp>, who: Person, workspaceId?: string) => ({
    get: (path: string) => {
      const req = request(app).get(path).set('Authorization', bearer(who));
      return workspaceId ? req.set('x-workspace-id', workspaceId) : req;
    },
    post: (path: string, body: object = {}) => {
      const req = request(app).post(path).set('Authorization', bearer(who));
      return (workspaceId ? req.set('x-workspace-id', workspaceId) : req).send(body);
    },
  });

  const makeOrgWorkspace = async (owner: Person) => {
    const wsId = randomUUID();
    await db.pool.query(
      `INSERT INTO workspaces (id, name, invite_code, created_by) VALUES ($1, 'Acme Org', $2, $3)`,
      [wsId, `acme-${wsId.slice(0, 8)}`, owner.id],
    );
    await db.pool.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role, status) VALUES ($1, $2, 'admin', 'active')`,
      [wsId, owner.id],
    );
    return wsId;
  };

  const makeConversation = async (who: Person, workspaceId: string | null = null) => {
    const convId = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations (id, user_id, workspace_mode, workspace_id, title)
       VALUES ($1, $2, $3, $4, 'Digest approval conv')`,
      [convId, who.id, workspaceId ? 'organization' : 'personal', workspaceId],
    );
    return convId;
  };

  const makeService = (over: Partial<ConstructorParameters<typeof ScheduleService>[0]> = {}) =>
    new ScheduleService({
      pool: db.pool,
      timeZone: APP_TIME_ZONE,
      pluginRegistry: registry,
      genericDigestCreateEnabled: true,
      genericDigestBindingResolver: bindingResolver,
      ...over,
    });

  const proposeV1 = async (
    convId: string,
    options: {
      action?: 'create' | 'update';
      name?: string;
      requestText?: string;
      recurrence?: ScheduleRecurrence;
      services?: string[];
      scheduleId?: string | null;
      baseVersion?: number | null;
      workspaceMode?: 'personal' | 'organization';
      workspaceId?: string | null;
      includeAiSummary?: boolean;
      focus?: string;
      expiresAt?: string;
      reauthorize?: boolean;
    } = {},
  ) => {
    const action = options.action ?? 'create';
    const services = options.services ?? ['trello', 'github', 'slack'];
    const recurrence = options.recurrence ?? baseRecurrence;
    const requestText = options.requestText ?? 'Tổng hợp Trello và GitHub gửi lên Slack #eng';
    const proposal: ScheduleResponse = {
      kind: 'schedule',
      action,
      name: options.name ?? 'Bản tin sáng',
      request: requestText,
      recurrence,
      summary: 'Mỗi sáng gửi bản tin tổng hợp.',
    };
    const selection = await selectScheduleDigestCandidate({
      genericDigestCreateEnabled: true,
      pluginRegistry: registry,
      genericDigestBindingResolver: bindingResolver,
      includeAiSummary: options.includeAiSummary ?? true,
      ...(options.focus !== undefined ? { focus: options.focus } : {}),
      proposal,
      services,
      uniqueServices: [...new Set(services)],
      recurrence,
      actor: {
        userId: alice.id,
        workspaceMode: options.workspaceMode ?? 'personal',
        workspaceId: options.workspaceId ?? null,
      },
      trustedScope: {
        workspaceMode: options.workspaceMode ?? 'personal',
        workspaceId: options.workspaceId ?? null,
      },
      current: null,
      timeZone: APP_TIME_ZONE,
      now,
      legacyFallback: async () => ({ services }),
    });
    const expiresAt = options.expiresAt ?? new Date(now.getTime() + 15 * 60_000).toISOString();
    const metadata: ScheduleProposalMetadata = {
      type: 'schedule_proposal',
      proposal,
      scheduleId: options.scheduleId ?? null,
      baseVersion: options.baseVersion ?? null,
      services: selection.services,
      nextRuns: [],
      previous: null,
      digestCandidate: selection.digestCandidate,
      expiresAt,
      ...(options.reauthorize ? { reauthorize: true } : {}),
    };
    const msg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', proposal.summary, metadata);
    return {
      messageId: msg.id,
      candidate: selection.digestCandidate as Extract<GenericDigestCandidate, { canAutoDigest: true }>,
      metadata,
    };
  };

  beforeAll(async () => {
    db = await createMigratedSchema('generic_digest_approval');
  });

  beforeEach(async () => {
    now = NOW;
    events = [];
    alice = await db.person('Alice');
    bob = await db.person('Bob');

    liveState = {
      revokedPlugins: new Set(),
      bindings: {
        trello: {
          pluginId: 'trello',
          bindingKey: 'native:trello',
          credentialId: 'cred-trello-1',
          identityVersion: 1,
          scopeHash: 'scope-trello-1',
        },
        github: {
          pluginId: 'github',
          bindingKey: 'native:github',
          credentialId: 'cred-github-1',
          identityVersion: 1,
          scopeHash: 'scope-github-1',
        },
        slack: {
          pluginId: 'slack',
          bindingKey: 'native:slack',
          credentialId: 'cred-slack-1',
          identityVersion: 1,
          scopeHash: 'scope-slack-1',
        },
      },
      paramsByPlugin: {
        trello: { boardId: 'BOARD1', limit: 10 },
        github: { repo: 'acme/api', state: 'open' },
      },
      targetByPlugin: {
        slack: { channelId: 'C12345' },
      },
    };

    registry = new PluginRegistry();
    for (const plugin of makePlugins().values()) {
      registry.register(plugin);
    }

    bindingResolver = {
      async resolveSource(ctx) {
        liveState.onLiveCheck?.('source', ctx.plugin.id);
        if (liveState.revokedPlugins.has(ctx.plugin.id)) {
          return { ok: false, reason: `Quyền truy cập nguồn '${ctx.plugin.id}' đã bị thu hồi.` };
        }
        const binding = liveState.bindings[ctx.plugin.id];
        if (!binding) return { ok: false, reason: `Chưa kết nối nguồn '${ctx.plugin.id}'.` };
        return { ok: true, binding, params: liveState.paramsByPlugin[ctx.plugin.id] ?? {} };
      },
      async resolveDestination(ctx) {
        liveState.onLiveCheck?.('destination', ctx.plugin.id);
        if (liveState.revokedPlugins.has(ctx.plugin.id)) {
          return { ok: false, reason: `Quyền gửi tới đích '${ctx.plugin.id}' đã bị thu hồi.` };
        }
        const binding = liveState.bindings[ctx.plugin.id];
        if (!binding) return { ok: false, reason: `Chưa kết nối đích '${ctx.plugin.id}'.` };
        return { ok: true, binding, target: liveState.targetByPlugin[ctx.plugin.id] ?? {} };
      },
    };
  });

  afterAll(async () => {
    await db.close();
  });

  it('selects V1 candidate for two migrated sources, explains ineligible sources, and falls back to legacy when unmigrated or disabled', async () => {
    const proposal: ScheduleResponse = {
      kind: 'schedule',
      action: 'create',
      name: 'Bản tin',
      request: 'Tổng hợp Trello và GitHub gửi Slack',
      recurrence: baseRecurrence,
      summary: 'Mỗi sáng gửi bản tin.',
    };

    // Two migrated sources + migrated destination -> V1 candidate
    const okSelection = await selectScheduleDigestCandidate({
      genericDigestCreateEnabled: true,
      pluginRegistry: registry,
      genericDigestBindingResolver: bindingResolver,
      includeAiSummary: true,
      focus: 'Prioritize blockers',
      proposal,
      services: ['trello', 'github', 'slack'],
      uniqueServices: ['trello', 'github', 'slack'],
      recurrence: baseRecurrence,
      actor: { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      trustedScope: { workspaceMode: 'personal', workspaceId: null },
      current: null,
      timeZone: APP_TIME_ZONE,
      now,
      legacyFallback: async () => {
        throw new Error('legacyFallback should not run when all plugins are migrated');
      },
    });
    expect(okSelection.digestCandidate).toMatchObject({ kind: 'digest', canAutoDigest: true });
    if (okSelection.digestCandidate && 'kind' in okSelection.digestCandidate && okSelection.digestCandidate.canAutoDigest) {
      expect(okSelection.digestCandidate.config.sources).toHaveLength(2);
    }

    // Ineligible / unmigrated source mixed with migrated plugins -> disabledReason + manual allowed
    const mixed = await selectScheduleDigestCandidate({
      genericDigestCreateEnabled: true,
      pluginRegistry: registry,
      genericDigestBindingResolver: bindingResolver,
      proposal,
      services: ['trello', 'unmigrated_src', 'slack'],
      uniqueServices: ['trello', 'unmigrated_src', 'slack'],
      recurrence: baseRecurrence,
      actor: { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      trustedScope: { workspaceMode: 'personal', workspaceId: null },
      current: null,
      timeZone: APP_TIME_ZONE,
      now,
      legacyFallback: async () => ({ services: ['trello', 'unmigrated_src', 'slack'] }),
    });
    expect(mixed.digestCandidate).toMatchObject({ kind: 'digest', canAutoDigest: false });
    expect((mixed.digestCandidate as { disabledReason?: string }).disabledReason).toMatch(/unmigrated_src/);

    // External plugin mixed with migrated plugins -> disabledReason
    const extRegistry = new PluginRegistry();
    for (const plugin of makePlugins().values()) extRegistry.register(plugin);
    extRegistry.register({
      id: 'ext_crm',
      kind: 'external',
      displayName: 'External CRM',
      description: 'External',
      ui: { category: 'crm', iconKey: 'crm', connectMode: 'external_connector' },
      resolveRuntime: async () => null,
      digestSource: { readItems: async () => ({ items: [] }) },
    });
    const withExternal = await selectScheduleDigestCandidate({
      genericDigestCreateEnabled: true,
      pluginRegistry: extRegistry,
      genericDigestBindingResolver: bindingResolver,
      proposal,
      services: ['trello', 'ext_crm', 'slack'],
      uniqueServices: ['trello', 'ext_crm', 'slack'],
      recurrence: baseRecurrence,
      actor: { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      trustedScope: { workspaceMode: 'personal', workspaceId: null },
      current: null,
      timeZone: APP_TIME_ZONE,
      now,
      legacyFallback: async () => ({ services: ['trello', 'ext_crm', 'slack'] }),
    });
    expect(withExternal.digestCandidate).toMatchObject({ kind: 'digest', canAutoDigest: false });
    expect((withExternal.digestCandidate as { disabledReason?: string }).disabledReason).toMatch(/ext_crm/);

    // Destination lacking digestDestination -> disabledReason
    const noDestRegistry = new PluginRegistry();
    noDestRegistry.register(registry.get('trello')!);
    noDestRegistry.register({
      id: 'legacy_chat',
      kind: 'native',
      displayName: 'Legacy Chat',
      description: 'No digestDestination',
      ui: { category: 'chat', iconKey: 'chat', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
    });
    const noDest = await selectScheduleDigestCandidate({
      genericDigestCreateEnabled: true,
      pluginRegistry: noDestRegistry,
      genericDigestBindingResolver: bindingResolver,
      proposal,
      services: ['trello', 'legacy_chat'],
      uniqueServices: ['trello', 'legacy_chat'],
      recurrence: baseRecurrence,
      actor: { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      trustedScope: { workspaceMode: 'personal', workspaceId: null },
      current: null,
      timeZone: APP_TIME_ZONE,
      now,
      legacyFallback: async () => ({ services: ['trello', 'legacy_chat'] }),
    });
    expect(noDest.digestCandidate).toMatchObject({ kind: 'digest', canAutoDigest: false });
    expect((noDest.digestCandidate as { disabledReason?: string }).disabledReason).toMatch(/legacy_chat/);

    // All unmigrated plugins -> calls legacyFallback untouched
    let legacyCalled = false;
    const legacy = await selectScheduleDigestCandidate({
      genericDigestCreateEnabled: true,
      pluginRegistry: new PluginRegistry(),
      proposal,
      services: ['calendar', 'slack'],
      uniqueServices: ['calendar', 'slack'],
      recurrence: baseRecurrence,
      actor: { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      trustedScope: { workspaceMode: 'personal', workspaceId: null },
      current: null,
      timeZone: APP_TIME_ZONE,
      now,
      legacyFallback: async () => {
        legacyCalled = true;
        return { services: ['calendar', 'slack'], digestCandidate: { canAutoDigest: false, disabledReason: 'legacy' } };
      },
    });
    expect(legacyCalled).toBe(true);
    expect(legacy.digestCandidate).toEqual({ canAutoDigest: false, disabledReason: 'legacy' });

    // Disabled flag (real server default) -> calls legacyFallback and never builds V1
    let disabledFallback = false;
    const disabled = await selectScheduleDigestCandidate({
      genericDigestCreateEnabled: false,
      pluginRegistry: registry,
      genericDigestBindingResolver: bindingResolver,
      proposal,
      services: ['trello', 'github', 'slack'],
      uniqueServices: ['trello', 'github', 'slack'],
      recurrence: baseRecurrence,
      actor: { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      trustedScope: { workspaceMode: 'personal', workspaceId: null },
      current: null,
      timeZone: APP_TIME_ZONE,
      now,
      legacyFallback: async () => {
        disabledFallback = true;
        return { services: ['trello', 'github', 'slack'] };
      },
    });
    expect(disabledFallback).toBe(true);
    expect(disabled.digestCandidate).toBeUndefined();
  });

  it('refuses creating kind=digest when genericDigestCreateEnabled is disabled (real server default)', async () => {
    const convId = await makeConversation(alice);
    const { messageId, candidate } = await proposeV1(convId);
    const defaultService = new ScheduleService({ pool: db.pool, timeZone: APP_TIME_ZONE });
    const app = buildApp(defaultService);

    const r = await apiFor(app, alice).post(
      `/api/conversations/${convId}/schedule-proposals/${messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: candidate.configHash },
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('DIGEST_NOT_ELIGIBLE');
    expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(0);
  });

  it('enforces hash validation, ownership, expiry, stale baseVersion, revocation, outside-TX live check, and idempotency', async () => {
    const wsId = await makeOrgWorkspace(alice);
    const convId = await makeConversation(alice, wsId);
    const { messageId, candidate } = await proposeV1(convId, {
      workspaceMode: 'organization',
      workspaceId: wsId,
      includeAiSummary: true,
      focus: 'Focus A',
    });
    expect(candidate.config.sources).toHaveLength(2);

    let openTxCount = 0;
    const origConnect = db.pool.connect.bind(db.pool);
    const connectSpy = vi.spyOn(db.pool, 'connect').mockImplementation(((...args: any[]) => {
      if (typeof args[0] === 'function') {
        return (origConnect as any)(...args);
      }
      return origConnect().then((client) => {
        const origQuery = client.query.bind(client);
        let inTx = false;
        client.query = ((...qArgs: any[]) => {
          const sql = typeof qArgs[0] === 'string' ? qArgs[0] : qArgs[0]?.text ?? '';
          if (/^\s*BEGIN\b/i.test(sql)) {
            inTx = true;
            openTxCount++;
          } else if (/^\s*(COMMIT|ROLLBACK)\b/i.test(sql) && inTx) {
            inTx = false;
            openTxCount--;
          }
          return (origQuery as any)(...qArgs);
        }) as typeof client.query;
        return client;
      });
    }) as any);
    const checkOrder: string[] = [];
    liveState.onLiveCheck = (phase, pluginId) => {
      checkOrder.push(`live:${phase}:${pluginId}:openTx=${openTxCount}`);
    };

    try {
      const app = buildApp(makeService());
      const aliceApi = apiFor(app, alice, wsId);
      const bobApi = apiFor(app, bob, wsId);
      const confirmPath = `/api/conversations/${convId}/schedule-proposals/${messageId}/confirm`;

      // 400 when missing expectedConfigHash on V1 auto_digest
      let r = await aliceApi.post(confirmPath, { approvalMode: 'auto_digest' });
      expect(r.status).toBe(400);
      expect(r.body.error?.code).toBe('INVALID_CONFIG_HASH');

      // 400 when malformed expectedConfigHash
      r = await aliceApi.post(confirmPath, { approvalMode: 'auto_digest', expectedConfigHash: 'NOT-HEX' });
      expect(r.status).toBe(400);
      expect(r.body.error?.code).toBe('INVALID_CONFIG_HASH');

      // 400 when injecting config
      r = await aliceApi.post(confirmPath, {
        approvalMode: 'auto_digest',
        expectedConfigHash: candidate.configHash,
        config: candidate.config,
      });
      expect(r.status).toBe(400);
      expect(r.body.error?.code).toBe('BAD_REQUEST');

      // 409 when expectedConfigHash is stale / different
      r = await aliceApi.post(confirmPath, {
        approvalMode: 'auto_digest',
        expectedConfigHash: 'f'.repeat(64),
      });
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');

      // 409 when confirm attempts to silently flip includeAiSummary
      r = await aliceApi.post(confirmPath, {
        approvalMode: 'auto_digest',
        expectedConfigHash: candidate.configHash,
        includeAiSummary: false,
      });
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');

      // 403/404 when Bob tries to confirm Alice's proposal in Alice's org workspace
      r = await bobApi.post(confirmPath, {
        approvalMode: 'auto_digest',
        expectedConfigHash: candidate.configHash,
      });
      expect([403, 404]).toContain(r.status);
      // Also 404 when Bob calls in personal scope without org header
      r = await apiFor(app, bob).post(confirmPath, {
        approvalMode: 'auto_digest',
        expectedConfigHash: candidate.configHash,
      });
      expect(r.status).toBe(404);

      // 409 when live permission revoked before confirm
      liveState.revokedPlugins.add('github');
      r = await aliceApi.post(confirmPath, {
        approvalMode: 'auto_digest',
        expectedConfigHash: candidate.configHash,
      });
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('REAUTHORIZATION_REQUIRED');
      liveState.revokedPlugins.delete('github');

      // Single confirm executes all live checks strictly outside any DB transaction!
      const singleConvId = await makeConversation(alice, wsId);
      const singleProp = await proposeV1(singleConvId, {
        workspaceMode: 'organization',
        workspaceId: wsId,
      });
      checkOrder.length = 0;
      const singleRes = await aliceApi.post(
        `/api/conversations/${singleConvId}/schedule-proposals/${singleProp.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: singleProp.candidate.configHash },
      );
      expect(singleRes.status).toBe(200);
      expect(checkOrder.length).toBe(3);
      expect(checkOrder.every((entry) => entry.endsWith(':openTx=0'))).toBe(true);

      // Confirm concurrently twice with valid hash -> strictly 1 schedule, 1 state message, 1 event
      events.length = 0;
      const [resA, resB] = await Promise.all([
        aliceApi.post(confirmPath, { approvalMode: 'auto_digest', expectedConfigHash: candidate.configHash }),
        aliceApi.post(confirmPath, { approvalMode: 'auto_digest', expectedConfigHash: candidate.configHash }),
      ]);
      expect([resA.status, resB.status]).toEqual([200, 200]);
      expect(resA.body.schedule.id).toBe(resB.body.schedule.id);

      const approvedSources = resA.body.schedule.digest.config.sources;
      expect(approvedSources).toHaveLength(2);
      expect(resA.body.schedule.kind).toBe('digest');
      expect(resA.body.schedule.approvalMode).toBe('auto_digest');
      expect(resA.body.schedule.digestConfig.configHash).toBe(candidate.configHash);
      expect(resA.body.schedule.digest.approvedAt).toBe(NOW.toISOString());

      const rowCount = (await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n;
      expect(rowCount).toBe(1);
      expect(events).toHaveLength(1);

      // Repeating confirm with wrong hash returns 409, not silent 200
      r = await aliceApi.post(confirmPath, {
        approvalMode: 'auto_digest',
        expectedConfigHash: '0'.repeat(64),
      });
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');

      // Repo mapper (list and detail) returns kind='digest', never falls back to 'plan'
      const svc = makeService();
      const listed = await svc.list(alice.id, now, { workspaceMode: 'organization', workspaceId: wsId });
      expect(listed).toHaveLength(2);
      for (const item of listed) {
        expect(item).toMatchObject({ kind: 'digest', approvalMode: 'auto_digest' });
        expect(item.digest && 'config' in item.digest && 'sources' in item.digest.config ? item.digest.config.sources : []).toHaveLength(2);
      }

      const detail = await svc.repo.getByConversation(convId, now);
      expect(detail).toMatchObject({ kind: 'digest', approvalMode: 'auto_digest' });

      // Bob cannot see Alice's schedule
      expect((await apiFor(app, bob).get('/api/schedules')).body.schedules).toEqual([]);
    } finally {
      connectSpy.mockRestore();
    }
  });

  it('rejects expired proposals, stale baseVersion, and revoked service_credentials UUIDs', async () => {
    const convExpired = await makeConversation(alice);
    const expired = await proposeV1(convExpired, {
      expiresAt: new Date(NOW.getTime() - 1000).toISOString(),
    });
    const app = buildApp(makeService());
    const aliceApi = apiFor(app, alice);
    let r = await aliceApi.post(
      `/api/conversations/${convExpired}/schedule-proposals/${expired.messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: expired.candidate.configHash },
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('STALE_PROPOSAL');

    // Create schedule then propose update with stale baseVersion
    const convId = await makeConversation(alice);
    const createdProp = await proposeV1(convId);
    r = await aliceApi.post(
      `/api/conversations/${convId}/schedule-proposals/${createdProp.messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: createdProp.candidate.configHash },
    );
    expect(r.status).toBe(200);
    const scheduleId = r.body.schedule.id as string;

    const staleEdit = await proposeV1(convId, {
      action: 'update',
      name: 'Stale edit',
      scheduleId,
      baseVersion: 99,
      focus: 'New focus',
    });
    r = await aliceApi.post(
      `/api/conversations/${convId}/schedule-proposals/${staleEdit.messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: staleEdit.candidate.configHash },
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('STALE_PROPOSAL');

    // Real UUID credential in service_credentials marked reconnect_required
    const credId = randomUUID();
    await db.pool.query(
      `INSERT INTO service_credentials (id, service, user_id, config, status)
       VALUES ($1, 'trello', $2, 'v1:enc', 'reconnect_required')`,
      [credId, alice.id],
    );
    liveState.bindings.trello = { ...liveState.bindings.trello!, credentialId: credId };
    const convCred = await makeConversation(alice);
    const credProp = await proposeV1(convCred);
    r = await aliceApi.post(
      `/api/conversations/${convCred}/schedule-proposals/${credProp.messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: credProp.candidate.configHash },
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('REAUTHORIZATION_REQUIRED');
  });

  it('supports create -> edit -> pause -> resume -> reauthorize lifecycle and keeps destination pinned', async () => {
    const convId = await makeConversation(alice);
    const app = buildApp(makeService());
    const aliceApi = apiFor(app, alice);

    // 1. Create
    const p1 = await proposeV1(convId, { includeAiSummary: true, focus: 'Blockers' });
    let r = await aliceApi.post(
      `/api/conversations/${convId}/schedule-proposals/${p1.messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: p1.candidate.configHash },
    );
    expect(r.status).toBe(200);
    const sched = r.body.schedule;
    expect(sched).toMatchObject({ kind: 'digest', version: 1, status: 'active' });

    // 2. Edit with changed focus/AI -> different hash required; old hash rejected
    const p2 = await proposeV1(convId, {
      action: 'update',
      scheduleId: sched.id,
      baseVersion: 1,
      includeAiSummary: false,
      focus: 'Releases only',
      recurrence: { type: 'daily', time: '09:30' },
    });
    expect(p2.candidate.configHash).not.toBe(p1.candidate.configHash);

    r = await aliceApi.post(
      `/api/conversations/${convId}/schedule-proposals/${p2.messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: p1.candidate.configHash },
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');

    // Editing scope without approvalMode demands reauthorization
    r = await aliceApi.post(
      `/api/conversations/${convId}/schedule-proposals/${p2.messageId}/confirm`,
      {},
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('REAUTHORIZATION_REQUIRED');

    // Editing with new reviewed hash succeeds and locks conversations BEFORE schedules (H-13 order)
    const lockOrder: string[] = [];
    const origConnect = db.pool.connect.bind(db.pool);
    const lockSpy = vi.spyOn(db.pool, 'connect').mockImplementation(((...args: any[]) => {
      if (typeof args[0] === 'function') return (origConnect as any)(...args);
      return origConnect().then((client) => {
        const origQuery = client.query.bind(client);
        client.query = ((...qArgs: any[]) => {
          const sql = typeof qArgs[0] === 'string' ? qArgs[0] : qArgs[0]?.text ?? '';
          if (/FROM\s+conversations\b[\s\S]*FOR\s+UPDATE/i.test(sql)) lockOrder.push('conversations');
          if (/FROM\s+schedules\b[\s\S]*FOR\s+UPDATE/i.test(sql)) lockOrder.push('schedules');
          return (origQuery as any)(...qArgs);
        }) as typeof client.query;
        return client;
      });
    }) as any);
    try {
      r = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${p2.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: p2.candidate.configHash },
      );
    } finally {
      lockSpy.mockRestore();
    }
    expect(r.status).toBe(200);
    expect(lockOrder.indexOf('conversations')).toBeGreaterThanOrEqual(0);
    expect(lockOrder.indexOf('schedules')).toBeGreaterThan(lockOrder.indexOf('conversations'));
    expect(r.body.schedule).toMatchObject({ kind: 'digest', version: 2, status: 'active' });
    expect(r.body.schedule.digest.config.includeAiSummary).toBe(false);
    expect(r.body.schedule.digest.config.focus).toBe('Releases only');

    // 3. Pause
    r = await aliceApi.post(`/api/schedules/${sched.id}/pause`, { version: 2 });
    expect(r.status).toBe(200);
    expect(r.body.schedule).toMatchObject({ kind: 'digest', version: 3, status: 'paused' });

    // 4. Resume with unchanged config keeps pinned destination unchanged
    r = await aliceApi.post(`/api/schedules/${sched.id}/resume`, { version: 3 });
    expect(r.status).toBe(200);
    expect(r.body.schedule).toMatchObject({ kind: 'digest', version: 4, status: 'active' });
    expect(r.body.schedule.digest.config.destination).toEqual(p2.candidate.config.destination);

    // 5. Pause, mutate binding scopeHash -> resume blocked until reauthorize-preview confirmed with NEW hash
    r = await aliceApi.post(`/api/schedules/${sched.id}/pause`, { version: 4 });
    expect(r.status).toBe(200);
    liveState.bindings.trello = { ...liveState.bindings.trello!, scopeHash: 'scope-trello-2', identityVersion: 2 };

    r = await aliceApi.post(`/api/schedules/${sched.id}/resume`, { version: 5 });
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('REAUTHORIZATION_REQUIRED');

    // Reauthorize preview generates fresh hash (also testing AI/focus update produces new hash)
    r = await aliceApi.post(`/api/schedules/${sched.id}/reauthorize-preview`, {
      includeAiSummary: true,
      focus: 'Post-reauth focus',
    });
    expect(r.status).toBe(200);
    const reauthMsgId = r.body.proposalMessageId as string;
    const reauthHash = r.body.candidate.configHash as string;
    expect(reauthHash).toMatch(/^[0-9a-f]{64}$/);
    expect(reauthHash).not.toBe(p2.candidate.configHash);

    // Old hash rejected
    r = await aliceApi.post(
      `/api/conversations/${convId}/schedule-proposals/${reauthMsgId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: p2.candidate.configHash },
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');

    // New hash accepted -> active with updated config, hash, approvedAt, pinned destination unchanged
    r = await aliceApi.post(
      `/api/conversations/${convId}/schedule-proposals/${reauthMsgId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: reauthHash },
    );
    expect(r.status).toBe(200);
    expect(r.body.schedule).toMatchObject({ kind: 'digest', version: 6, status: 'active' });
    expect(r.body.schedule.digestConfig.configHash).toBe(reauthHash);
    expect(r.body.schedule.digest.config.includeAiSummary).toBe(true);
    expect(r.body.schedule.digest.config.focus).toBe('Post-reauth focus');
    expect(r.body.schedule.digest.config.destination.target).toEqual(p2.candidate.config.destination.target);

    // 6. Manual mode still allowed for a V1 candidate (creates plan schedule with null digest cols)
    const manualConv = await makeConversation(alice);
    const pManual = await proposeV1(manualConv);
    r = await aliceApi.post(
      `/api/conversations/${manualConv}/schedule-proposals/${pManual.messageId}/confirm`,
      { approvalMode: 'manual' },
    );
    expect(r.status).toBe(200);
    expect(r.body.schedule).toMatchObject({ kind: 'plan', approvalMode: 'manual', digestConfig: null });
  });

  it('strips model-injected config from ChatService.prepareProposal and sets expiresAt on V1 previews', async () => {
    const svc = makeService();
    const chat = new ChatService({
      msgRepo: new MessageRepo(db.pool),
      convRepo: {} as any,
      planRepo: {} as any,
      planner: {
        routeSchedule: async () => ({ services: ['trello', 'github', 'slack'], unavailable: [] }),
      } as any,
      eventEmitter: { emit: () => undefined },
      pluginRegistry: registry,
      schedules: {
        repo: svc.repo,
        pool: db.pool,
        timeZone: APP_TIME_ZONE,
        now: () => now,
        genericDigestCreateEnabled: true,
        genericDigestBindingResolver: bindingResolver,
      },
    });
    const metadata = await (chat as any).prepareProposal(
      {
        kind: 'schedule',
        action: 'create',
        name: 'Bản tin V1',
        request: 'Tổng hợp Trello và GitHub gửi Slack',
        recurrence: baseRecurrence,
        summary: 'Mỗi sáng gửi bản tin.',
        config: { version: 1, destination: { target: { channelId: 'CEVIL' } } },
        digestConfig: { version: 1 },
        configHash: 'a'.repeat(64),
      },
      { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      null,
      ['Tổng hợp Trello và GitHub gửi Slack'],
      { workspace_mode: 'personal', workspace_id: null },
    );
    expect(metadata.type).toBe('schedule_proposal');
    expect(metadata.expiresAt).toBe(new Date(NOW.getTime() + 15 * 60_000).toISOString());
    expect(metadata.proposal).not.toHaveProperty('config');
    expect(metadata.proposal).not.toHaveProperty('digestConfig');
    expect(metadata.proposal).not.toHaveProperty('configHash');
    expect(metadata.digestCandidate).toMatchObject({ kind: 'digest', canAutoDigest: true });
    expect(metadata.digestCandidate.config.destination.target.channelId).toBe('C12345');
  });
});
