import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  GMAIL_MODIFY_SCOPE,
  validateGenericDigestConfigV1,
  type DigestInput,
  type GenericConnectionBinding,
  type GenericDigestCandidate,
  type GenericDigestConfigV1,
  type ScheduleProposalMetadata,
  type ScheduleRecurrence,
  type ScheduleResponse,
  type ScheduleView,
  type ServicePlugin,
} from '@wap/tool-schemas';
import { encryptCredentials } from '@wap/tool-adapters';
import {
  buildGenericDigestCandidate,
  canCreateOrMaintainV1,
  digestHash,
  GENERIC_DIGEST_DISABLED_ON_SERVER,
  GENERIC_DIGEST_REGISTRY_UNAVAILABLE,
  resolveGenericDigestCandidate,
  verifyGenericDigestLiveAuthority,
  type GenericDigestBindingPurpose,
  type GenericDigestBindingResolver,
} from '../../../src/services/schedules/generic-digest-candidate.js';
import { createGenericDigestBindingResolver } from '../../../src/services/schedules/generic-digest-binding-resolver.js';
import { LEGACY_DIGEST_KINDS } from '../../../src/services/schedules/legacy-digest-bridge.js';
import { selectScheduleDigestCandidate } from '../../../src/services/schedules/multi-source-digest-candidate.js';
import {
  createTelegramDigestTargetResolver,
  parseTelegramGroupIntent,
  resolveNamedGroupIntent,
} from '../../../src/services/schedules/telegram-digest-candidate.js';
import { ScheduleService } from '../../../src/services/schedules/schedule-service.js';
import { PluginRegistry } from '../../../src/services/plugins/registry.js';
import { MessageRepo } from '../../../src/db/repositories/message-repo.js';
import { WorkspaceRepo } from '../../../src/db/repositories/workspace-repo.js';
import { ChatService } from '../../../src/services/chat-service.js';
import { createApp } from '../../../src/app.js';
import { generateAccessToken } from '../../../src/auth/jwt.js';
import { nextOccurrence } from '../../../src/services/schedules/next-occurrence.js';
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
      timeZone?: string | null;
    } = {},
  ) => {
    const action = options.action ?? 'create';
    const services = options.services ?? ['trello', 'github', 'slack'];
    const recurrence = options.recurrence ?? baseRecurrence;
    const requestText = options.requestText ?? 'Tổng hợp Trello và GitHub gửi lên Slack #eng';
    const proposalTimeZone = options.timeZone === undefined ? APP_TIME_ZONE : options.timeZone;
    const candidateTimeZone = proposalTimeZone ?? APP_TIME_ZONE;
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
      timeZone: candidateTimeZone,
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
      ...(proposalTimeZone !== null ? { timeZone: proposalTimeZone } : {}),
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

    // All unmigrated plugins -> calls legacyFallback untouched (1 call)
    let legacyCalls = 0;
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
        legacyCalls += 1;
        return { services: ['calendar', 'slack'], digestCandidate: { canAutoDigest: false, disabledReason: 'legacy' } };
      },
    });
    expect(legacyCalls).toBe(1);
    expect(legacy.digestCandidate).toEqual({ canAutoDigest: false, disabledReason: 'legacy' });

    // Disabled flag with unmigrated source (only destination migrated) -> preserves legacyFallback (1 call)
    let unmigratedOffCalls = 0;
    const unmigratedOff = await selectScheduleDigestCandidate({
      genericDigestCreateEnabled: false,
      pluginRegistry: registry,
      genericDigestBindingResolver: bindingResolver,
      proposal: { ...proposal, request: 'Tổng hợp Gmail gửi Slack' },
      services: ['gmail', 'slack'],
      uniqueServices: ['gmail', 'slack'],
      recurrence: baseRecurrence,
      actor: { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      trustedScope: { workspaceMode: 'personal', workspaceId: null },
      current: null,
      timeZone: APP_TIME_ZONE,
      now,
      legacyFallback: async () => {
        unmigratedOffCalls += 1;
        return { services: ['gmail', 'slack'], digestCandidate: { canAutoDigest: false, disabledReason: 'legacy_gmail_slack' } };
      },
    });
    expect(unmigratedOffCalls).toBe(1);
    expect(unmigratedOff.digestCandidate).toEqual({ canAutoDigest: false, disabledReason: 'legacy_gmail_slack' });

    // Disabled flag with migrated sources creating new schedule -> blocks auto (0 legacyFallback calls) and explains manual option
    let migratedOffCalls = 0;
    const migratedOff = await selectScheduleDigestCandidate({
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
        migratedOffCalls += 1;
        return { services: ['trello', 'github', 'slack'] };
      },
    });
    expect(migratedOffCalls).toBe(0);
    expect(migratedOff.digestCandidate).toMatchObject({ kind: 'digest', canAutoDigest: false });
    expect((migratedOff.digestCandidate as { disabledReason?: string }).disabledReason).toContain(
      GENERIC_DIGEST_DISABLED_ON_SERVER,
    );
    expect((migratedOff.digestCandidate as { disabledReason?: string }).disabledReason).toMatch(/thủ công/i);
  });

  it('enforces the 7-row role-based source/destination decision matrix for selectScheduleDigestCandidate', async () => {
    const baseProposal: ScheduleResponse = {
      kind: 'schedule',
      action: 'create',
      name: 'Bản tin ma trận',
      request: 'Tổng hợp báo cáo gửi kênh',
      recurrence: baseRecurrence,
      summary: 'Mỗi sáng gửi báo cáo.',
    };
    const makeCurrent = (kind: ScheduleView['kind']): ScheduleView => ({
      id: randomUUID(),
      convId: randomUUID(),
      version: 1,
      name: 'Existing',
      request: 'Tổng hợp báo cáo cũ',
      services: ['trello', 'slack'],
      recurrence: baseRecurrence,
      timeZone: APP_TIME_ZONE,
      status: 'active',
      pauseReason: null,
      nextRuns: [NOW.toISOString()],
      lastRun: null,
      kind,
      approvalMode: kind === 'plan' ? 'manual' : 'auto_digest',
    });

    const telegramDestPlugin: ServicePlugin = {
      id: 'telegram',
      kind: 'native',
      displayName: 'Telegram',
      description: 'Telegram destination',
      ui: { category: 'chat', iconKey: 'telegram', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestDestination: {
        supportedWorkspaceModes: ['personal', 'organization'],
        deliver: async () => ({ externalId: 'tg-1' }),
      },
    };
    const dualSlackPlugin: ServicePlugin = {
      ...registry.get('slack')!,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        readItems: async () => ({ items: [] }),
      },
    };
    const dualTelegramPlugin: ServicePlugin = {
      ...telegramDestPlugin,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        readItems: async () => ({ items: [] }),
      },
    };
    const externalPlugin: ServicePlugin = {
      id: 'ext_crm',
      kind: 'external',
      displayName: 'External CRM',
      description: 'External connector',
      ui: { category: 'crm', iconKey: 'crm', connectMode: 'external_connector' },
      resolveRuntime: async () => null,
      digestSource: { readItems: async () => ({ items: [] }) },
    };

    const makeReg = (...plugins: ServicePlugin[]): PluginRegistry => {
      const reg = new PluginRegistry();
      for (const p of plugins) reg.register(p);
      return reg;
    };

    const destOnlyReg = makeReg(registry.get('trello')!, registry.get('github')!, registry.get('slack')!, telegramDestPlugin);
    const dualDestReg = makeReg(registry.get('trello')!, registry.get('github')!, dualSlackPlugin, dualTelegramPlugin);
    const extReg = makeReg(registry.get('trello')!, registry.get('slack')!, externalPlugin);
    const lostSourceReg = makeReg(registry.get('slack')!);
    const lostDestReg = makeReg(registry.get('trello')!);

    type MatrixCase = {
      label: string;
      flags: readonly boolean[];
      pluginRegistry?: PluginRegistry;
      services: string[];
      current: ScheduleView | null;
      action?: 'create' | 'update';
      expectedFallbackCalls: 0 | 1;
      expectCanAutoDigest?: boolean;
      expectKind?: 'digest' | 'legacy_sentinel';
      expectReasonPattern?: RegExp;
    };

    const cases: MatrixCase[] = [
      // Row 1: Persisted valid legacy *_digest (all 8 kinds) -> keep legacy by kind (1 fallback)
      ...LEGACY_DIGEST_KINDS.map(
        (legacyKind): MatrixCase => ({
          label: `Row 1: persisted legacy ${legacyKind}`,
          flags: [true, false],
          pluginRegistry: destOnlyReg,
          services: ['trello', 'slack'],
          current: makeCurrent(legacyKind),
          action: 'update',
          expectedFallbackCalls: 1,
          expectKind: 'legacy_sentinel',
        }),
      ),

      // Row 2: Only destination has digestDestination (or BOTH digestSource + digestDestination),
      // tested in BOTH services orders -> evaluate legacy (1 fallback)
      {
        label: 'Row 2: Gmail -> Slack (dest-only plugin, [gmail, slack])',
        flags: [true, false],
        pluginRegistry: destOnlyReg,
        services: ['gmail', 'slack'],
        current: null,
        expectedFallbackCalls: 1,
        expectKind: 'legacy_sentinel',
      },
      {
        label: 'Row 2: Gmail -> Slack (dest-only plugin, [slack, gmail])',
        flags: [true, false],
        pluginRegistry: destOnlyReg,
        services: ['slack', 'gmail'],
        current: null,
        expectedFallbackCalls: 1,
        expectKind: 'legacy_sentinel',
      },
      {
        label: 'Row 2: Gmail -> Slack (dual-capability dest, [gmail, slack])',
        flags: [true, false],
        pluginRegistry: dualDestReg,
        services: ['gmail', 'slack'],
        current: null,
        expectedFallbackCalls: 1,
        expectKind: 'legacy_sentinel',
      },
      {
        label: 'Row 2: Gmail -> Slack (dual-capability dest, [slack, gmail])',
        flags: [true, false],
        pluginRegistry: dualDestReg,
        services: ['slack', 'gmail'],
        current: null,
        expectedFallbackCalls: 1,
        expectKind: 'legacy_sentinel',
      },
      {
        label: 'Row 2: Notion -> Telegram (dest-only plugin, [notion, telegram])',
        flags: [true, false],
        pluginRegistry: destOnlyReg,
        services: ['notion', 'telegram'],
        current: null,
        expectedFallbackCalls: 1,
        expectKind: 'legacy_sentinel',
      },
      {
        label: 'Row 2: Notion -> Telegram (dest-only plugin, [telegram, notion])',
        flags: [true, false],
        pluginRegistry: destOnlyReg,
        services: ['telegram', 'notion'],
        current: null,
        expectedFallbackCalls: 1,
        expectKind: 'legacy_sentinel',
      },
      {
        label: 'Row 2: Notion -> Telegram (dual-capability dest, [notion, telegram])',
        flags: [true, false],
        pluginRegistry: dualDestReg,
        services: ['notion', 'telegram'],
        current: null,
        expectedFallbackCalls: 1,
        expectKind: 'legacy_sentinel',
      },
      {
        label: 'Row 2: Notion -> Telegram (dual-capability dest, [telegram, notion])',
        flags: [true, false],
        pluginRegistry: dualDestReg,
        services: ['telegram', 'notion'],
        current: null,
        expectedFallbackCalls: 1,
        expectKind: 'legacy_sentinel',
      },

      // Row 3: Migrated sources + destination, flag ON (both orders & dual-capability dest) -> V1 (0 fallback)
      {
        label: 'Row 3: Trello -> Slack (flag on, [trello, slack])',
        flags: [true],
        pluginRegistry: destOnlyReg,
        services: ['trello', 'slack'],
        current: null,
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: true,
      },
      {
        label: 'Row 3: Trello -> Slack (flag on, [slack, trello])',
        flags: [true],
        pluginRegistry: destOnlyReg,
        services: ['slack', 'trello'],
        current: null,
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: true,
      },
      {
        label: 'Row 3: Trello -> Slack dual dest (flag on, [slack, trello])',
        flags: [true],
        pluginRegistry: dualDestReg,
        services: ['slack', 'trello'],
        current: null,
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: true,
      },

      // Row 4: Migrated source, creating new schedule (or plan -> V1), flag OFF -> block auto (0 fallback)
      {
        label: 'Row 4: Trello -> Slack new schedule (flag off)',
        flags: [false],
        pluginRegistry: destOnlyReg,
        services: ['trello', 'slack'],
        current: null,
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: /chưa được bật|thủ công/i,
      },
      {
        label: 'Row 4: Trello -> Slack dual dest new schedule (flag off, [slack, trello])',
        flags: [false],
        pluginRegistry: dualDestReg,
        services: ['slack', 'trello'],
        current: null,
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: /chưa được bật|thủ công/i,
      },
      {
        label: 'Row 4: Trello -> Slack converting plan schedule (flag off)',
        flags: [false],
        pluginRegistry: destOnlyReg,
        services: ['trello', 'slack'],
        current: makeCurrent('plan'),
        action: 'update',
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: /chưa được bật|thủ công/i,
      },

      // Row 5: Persisted V1 (existingKind === 'digest'), both on & off, even if capability or registry lost -> 0 fallback
      {
        label: 'Row 5: persisted V1 healthy capabilities',
        flags: [true, false],
        pluginRegistry: destOnlyReg,
        services: ['trello', 'slack'],
        current: makeCurrent('digest'),
        action: 'update',
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: true,
      },
      {
        label: 'Row 5: persisted V1 lost source capability',
        flags: [true, false],
        pluginRegistry: lostSourceReg,
        services: ['trello', 'slack'],
        current: makeCurrent('digest'),
        action: 'update',
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: /trello.*digestSource/i,
      },
      {
        label: 'Row 5: persisted V1 lost destination capability',
        flags: [true, false],
        pluginRegistry: lostDestReg,
        services: ['trello', 'slack'],
        current: makeCurrent('digest'),
        action: 'update',
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: /slack.*digestDestination/i,
      },
      {
        label: 'Row 5: persisted V1 missing pluginRegistry',
        flags: [true, false],
        pluginRegistry: undefined,
        services: ['trello', 'slack'],
        current: makeCurrent('digest'),
        action: 'update',
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: new RegExp(GENERIC_DIGEST_REGISTRY_UNAVAILABLE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      },

      // Row 6: Mixed sources, ambiguous destination, or missing V1 capability -> block auto (0 fallback)
      {
        label: 'Row 6: mixed sources [trello, gmail, slack]',
        flags: [true, false],
        pluginRegistry: destOnlyReg,
        services: ['trello', 'gmail', 'slack'],
        current: null,
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: /gmail.*digestSource/i,
      },
      {
        label: 'Row 6: ambiguous destination [trello, slack, telegram]',
        flags: [true, false],
        pluginRegistry: destOnlyReg,
        services: ['trello', 'slack', 'telegram'],
        current: null,
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: /1 dịch vụ đích/i,
      },
      {
        label: 'Row 6: ambiguous destination with unmigrated source [gmail, slack, telegram]',
        flags: [true, false],
        pluginRegistry: destOnlyReg,
        services: ['gmail', 'slack', 'telegram'],
        current: null,
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: /1 dịch vụ đích/i,
      },
      {
        label: 'Row 6: missing destination capability [trello, legacy_chat]',
        flags: [true, false],
        pluginRegistry: lostDestReg,
        services: ['trello', 'legacy_chat'],
        current: null,
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: /legacy_chat.*digestDestination/i,
      },

      // Row 7: External connector in auto request -> block auto BEFORE fallback (0 fallback)
      {
        label: 'Row 7: external connector on new schedule [gmail, ext_crm, slack]',
        flags: [true, false],
        pluginRegistry: extReg,
        services: ['gmail', 'ext_crm', 'slack'],
        current: null,
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: /Dịch vụ ngoài.*ext_crm/i,
      },
      {
        label: 'Row 7: external connector on persisted legacy slack_digest',
        flags: [true, false],
        pluginRegistry: extReg,
        services: ['gmail', 'ext_crm', 'slack'],
        current: makeCurrent('slack_digest'),
        action: 'update',
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: /Dịch vụ ngoài.*ext_crm/i,
      },
      {
        label: 'Row 7: external connector on persisted V1 digest',
        flags: [true, false],
        pluginRegistry: extReg,
        services: ['trello', 'ext_crm', 'slack'],
        current: makeCurrent('digest'),
        action: 'update',
        expectedFallbackCalls: 0,
        expectKind: 'digest',
        expectCanAutoDigest: false,
        expectReasonPattern: /Dịch vụ ngoài.*ext_crm/i,
      },
    ];

    for (const testCase of cases) {
      for (const flag of testCase.flags) {
        let fallbackCalls = 0;
        const result = await selectScheduleDigestCandidate({
          genericDigestCreateEnabled: flag,
          pluginRegistry: testCase.pluginRegistry,
          genericDigestBindingResolver: bindingResolver,
          proposal: { ...baseProposal, action: testCase.action ?? 'create' },
          services: testCase.services,
          uniqueServices: [...new Set(testCase.services)],
          recurrence: baseRecurrence,
          actor: { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
          trustedScope: { workspaceMode: 'personal', workspaceId: null },
          current: testCase.current,
          timeZone: APP_TIME_ZONE,
          now,
          legacyFallback: async () => {
            fallbackCalls += 1;
            return {
              services: testCase.services,
              digestCandidate: { canAutoDigest: false, disabledReason: 'legacy_sentinel' },
            };
          },
        });

        expect(fallbackCalls, `${testCase.label} [flag=${flag}] fallbackCalls`).toBe(testCase.expectedFallbackCalls);
        if (testCase.expectKind === 'legacy_sentinel') {
          expect(result.digestCandidate, `${testCase.label} [flag=${flag}]`).toEqual({
            canAutoDigest: false,
            disabledReason: 'legacy_sentinel',
          });
        } else {
          expect(result.digestCandidate, `${testCase.label} [flag=${flag}]`).toMatchObject({
            kind: 'digest',
            canAutoDigest: testCase.expectCanAutoDigest,
          });
          if (testCase.expectReasonPattern) {
            expect(
              (result.digestCandidate as { disabledReason?: string }).disabledReason,
              `${testCase.label} [flag=${flag}] disabledReason`,
            ).toMatch(testCase.expectReasonPattern);
          }
        }
      }
    }
  });

  it('preserves legacy Gmail->Slack and Notion->Telegram proposals in ChatService.prepareProposal when only destinations migrate, and keeps manual plan path for blocked auto', async () => {
    const encryptionKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const gmailClientId = 'test-gmail-client-id';
    const gmailCredId = randomUUID();
    const slackCredId = randomUUID();

    await db.pool.query(
      `INSERT INTO service_credentials (id, service, user_id, workspace_id, config, status)
       VALUES ($1, 'gmail', $2, NULL, $3, 'active'),
              ($4, 'slack', $2, NULL, $5, 'active')`,
      [
        gmailCredId,
        alice.id,
        encryptCredentials(
          {
            email: alice.email,
            oauthClientId: gmailClientId,
            refreshToken: 'refresh-token-1',
            scopes: [GMAIL_MODIFY_SCOPE],
          },
          encryptionKey,
        ),
        slackCredId,
        encryptCredentials({ token: 'xoxb-test' }, encryptionKey),
      ],
    );

    // Destination plugins that declare BOTH digestSource and digestDestination
    const destOnlyAndDualRegistry = new PluginRegistry();
    destOnlyAndDualRegistry.register(registry.get('trello')!);
    destOnlyAndDualRegistry.register({
      ...registry.get('slack')!,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        readItems: async () => ({ items: [] }),
      },
    });
    destOnlyAndDualRegistry.register({
      id: 'telegram',
      kind: 'native',
      displayName: 'Telegram',
      description: 'Telegram destination',
      ui: { category: 'chat', iconKey: 'telegram', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        readItems: async () => ({ items: [] }),
      },
      digestDestination: {
        supportedWorkspaceModes: ['personal', 'organization'],
        deliver: async () => ({ externalId: 'tg-2' }),
      },
    });

    const svc = makeService({ pluginRegistry: destOnlyAndDualRegistry });
    const buildChat = (genericDigestCreateEnabled: boolean, routedServices: string[]) =>
      new ChatService({
        msgRepo: new MessageRepo(db.pool),
        convRepo: {} as any,
        planRepo: {} as any,
        planner: {
          routeSchedule: async () => ({ services: routedServices, unavailable: [] }),
        } as any,
        eventEmitter: { emit: () => undefined },
        pluginRegistry: destOnlyAndDualRegistry,
        getAdapter: async (serviceName: string) => {
          if (serviceName === 'slack') {
            return {
              execute: async (tool: string) => {
                if (tool === 'slack.search_channels') {
                  return [{ id: 'C12345', name: 'eng' }];
                }
                return {};
              },
            };
          }
          return null;
        },
        telegramConnection: async () => ({
          status: 'connected' as const,
          connection: {
            telegramUserId: '998877',
            chatId: '998877',
            chatTitle: 'Alice DM',
            botToken: 'bot-token',
          } as any,
          selectedChats: [{ chatId: '998877', title: 'Alice DM', type: 'private' as const }],
        }),
        notionDigestSources: {
          prepare: async () => ({
            version: 1 as const,
            ownerId: alice.id,
            credentialId: randomUUID(),
            appId: 'notion-app-1',
            workspaceId: 'notion-ws-1',
            workspaceName: 'Alice Notion',
            actorId: 'notion-actor-1',
            botId: 'notion-bot-1',
            identityVersion: 1,
            databases: [
              {
                databaseId: '11111111-1111-4111-8111-111111111111',
                dataSourceId: '22222222-2222-4222-8222-222222222222',
                title: 'Tasks DB',
              },
            ],
          }),
        } as any,
        schedules: {
          repo: svc.repo,
          pool: db.pool,
          timeZone: APP_TIME_ZONE,
          now: () => now,
          encryptionKey,
          gmailOAuthClientId: gmailClientId,
          genericDigestCreateEnabled,
          genericDigestBindingResolver: bindingResolver,
        },
      });

    for (const flag of [false, true]) {
      // 1. Gmail -> Slack preserves legacy Slack digest candidate (params + destination)
      const gmailSlackChat = buildChat(flag, ['gmail', 'slack']);
      const gmailSlackMeta = await (gmailSlackChat as any).prepareProposal(
        {
          kind: 'schedule',
          action: 'create',
          name: 'Bản tin Gmail Slack',
          request: 'Tổng hợp email chưa đọc từ Gmail gửi vào kênh #eng trên Slack',
          recurrence: baseRecurrence,
          summary: 'Mỗi sáng gửi email chưa đọc lên #eng.',
        },
        { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
        null,
        ['Tổng hợp email chưa đọc từ Gmail gửi vào kênh #eng trên Slack'],
        { workspace_mode: 'personal', workspace_id: null },
      );
      expect(gmailSlackMeta.type).toBe('schedule_proposal');
      expect(gmailSlackMeta.digestCandidate?.canAutoDigest).toBe(true);
      expect(gmailSlackMeta.digestCandidate?.kind).toBeUndefined();
      expect(gmailSlackMeta.digestCandidate?.config?.destination).toBe('slack');
      expect(gmailSlackMeta.digestCandidate?.config?.channelId).toBe('C12345');
      expect(gmailSlackMeta.digestCandidate?.config?.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            service: 'gmail',
            args: expect.objectContaining({ query: expect.stringContaining('in:inbox') }),
            binding: expect.objectContaining({ credentialId: gmailCredId, email: alice.email }),
          }),
        ]),
      );

      // 2. Notion -> Telegram preserves legacy Telegram digest candidate (params + destination)
      const notionTgChat = buildChat(flag, ['notion', 'telegram']);
      const notionTgMeta = await (notionTgChat as any).prepareProposal(
        {
          kind: 'schedule',
          action: 'create',
          name: 'Bản tin Notion Telegram',
          request: 'Tổng hợp bảng Tasks DB trên Notion gửi Telegram',
          recurrence: baseRecurrence,
          summary: 'Mỗi sáng gửi Notion qua Telegram.',
        },
        { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
        null,
        ['Tổng hợp bảng Tasks DB trên Notion gửi Telegram'],
        { workspace_mode: 'personal', workspace_id: null },
      );
      expect(notionTgMeta.type).toBe('schedule_proposal');
      expect(notionTgMeta.digestCandidate?.canAutoDigest).toBe(true);
      expect(notionTgMeta.digestCandidate?.kind).toBeUndefined();
      expect(notionTgMeta.digestCandidate?.config?.chatId).toBe('998877');
      expect(notionTgMeta.digestCandidate?.config?.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            service: 'notion',
            notionBinding: expect.objectContaining({
              version: 1,
              databases: expect.arrayContaining([
                expect.objectContaining({ databaseId: '11111111-1111-4111-8111-111111111111', title: 'Tasks DB' }),
              ]),
            }),
          }),
        ]),
      );
    }

    // 3. Blocked auto request (migrated source with flag OFF) is NEVER silently converted to another auto schedule,
    //    and manual plan path still works when explicitly chosen.
    const blockedChat = buildChat(false, ['trello', 'slack']);
    const blockedMeta = await (blockedChat as any).prepareProposal(
      {
        kind: 'schedule',
        action: 'create',
        name: 'Bản tin Trello Slack',
        request: 'Tổng hợp Trello gửi Slack',
        recurrence: baseRecurrence,
        summary: 'Mỗi sáng gửi Trello lên Slack.',
      },
      { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      null,
      ['Tổng hợp Trello gửi Slack'],
      { workspace_mode: 'personal', workspace_id: null },
    );
    expect(blockedMeta.type).toBe('schedule_proposal');
    expect(blockedMeta.digestCandidate).toMatchObject({ kind: 'digest', canAutoDigest: false });
    expect(blockedMeta.digestCandidate.disabledReason).toContain(GENERIC_DIGEST_DISABLED_ON_SERVER);

    const convId = await makeConversation(alice);
    const propMsg = await new MessageRepo(db.pool).createMessage(
      convId,
      'assistant',
      blockedMeta.proposal.summary,
      blockedMeta,
    );
    const app = buildApp(makeService({ genericDigestCreateEnabled: false, pluginRegistry: destOnlyAndDualRegistry }));

    // Attempting auto_digest on blocked proposal fails closed (409) and creates 0 schedules
    const autoRes = await apiFor(app, alice).post(
      `/api/conversations/${convId}/schedule-proposals/${propMsg.id}/confirm`,
      { approvalMode: 'auto_digest' },
    );
    expect(autoRes.status).toBe(409);
    expect(autoRes.body.error?.code).toBe('DIGEST_NOT_ELIGIBLE');
    expect(
      (await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n,
    ).toBe(0);

    // Explicitly choosing manual creates a 'plan' schedule
    const manualRes = await apiFor(app, alice).post(
      `/api/conversations/${convId}/schedule-proposals/${propMsg.id}/confirm`,
      { approvalMode: 'manual' },
    );
    expect(manualRes.status).toBe(200);
    expect(manualRes.body.schedule.kind).toBe('plan');
    expect(manualRes.body.schedule.approvalMode).toBe('manual');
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

  it('locks users FOR SHARE and locks service_credentials once in ascending UUID order', async () => {
    const idA = randomUUID();
    const idB = randomUUID();
    const [idLow, idHigh] = [idA, idB].sort();
    await db.pool.query(
      `INSERT INTO service_credentials (id, service, user_id, config, status)
       VALUES ($1, 'trello', $3, 'v1:enc', 'active'), ($2, 'github', $3, 'v1:enc', 'active')`,
      [idHigh, idLow, alice.id],
    );
    // Deliberately put idHigh first (source 0) and idLow second (source 1)
    liveState.bindings.trello = { ...liveState.bindings.trello!, credentialId: idHigh! };
    liveState.bindings.github = { ...liveState.bindings.github!, credentialId: idLow! };

    const convId = await makeConversation(alice);
    const prop = await proposeV1(convId);
    const capturedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const wrappedClients = new WeakSet<object>();
    const origConnect = db.pool.connect.bind(db.pool);
    const spy = vi.spyOn(db.pool, 'connect').mockImplementation(((...args: any[]) => {
      if (typeof args[0] === 'function') return (origConnect as any)(...args);
      return origConnect().then((client) => {
        if (!wrappedClients.has(client)) {
          wrappedClients.add(client);
          const origQuery = client.query.bind(client);
          client.query = ((...qArgs: any[]) => {
            const sql = typeof qArgs[0] === 'string' ? qArgs[0] : qArgs[0]?.text ?? '';
            const params = Array.isArray(qArgs[1]) ? qArgs[1] : [];
            capturedQueries.push({ sql, params });
            return (origQuery as any)(...qArgs);
          }) as typeof client.query;
        }
        return client;
      });
    }) as any);

    const svc = makeService();
    let schedId: string;
    try {
      const confirmed = await svc.confirmProposal({
        userId: alice.id,
        convId,
        messageId: prop.messageId,
        now,
        clock: () => now,
        approvalMode: 'auto_digest',
        expectedConfigHash: prop.candidate.configHash,
      });
      schedId = confirmed.schedule.id;

      const credLocksConfirm = capturedQueries.filter((q) =>
        /FROM\s+service_credentials\b[\s\S]*FOR\s+SHARE/i.test(q.sql),
      );
      expect(credLocksConfirm).toHaveLength(1);
      expect(credLocksConfirm[0]!.sql).toMatch(/ORDER\s+BY\s+id\s+ASC\s+FOR\s+SHARE/i);
      expect(credLocksConfirm[0]!.params[0]).toEqual([idLow, idHigh]);
      expect(
        capturedQueries.some((q) => /SELECT\s+status\s+FROM\s+users\s+WHERE\s+id\s*=\s*\$1\s+FOR\s+SHARE/i.test(q.sql)),
      ).toBe(true);

      // Pause then resume and confirm resume also locks users FOR SHARE and sorted credentials FOR SHARE once
      await svc.setStatus({ userId: alice.id, scheduleId: schedId, action: 'pause', version: 1, now });
      capturedQueries.length = 0;
      await svc.setStatus({ userId: alice.id, scheduleId: schedId, action: 'resume', version: 2, now });
      const credLocksResume = capturedQueries.filter((q) =>
        /FROM\s+service_credentials\b[\s\S]*FOR\s+SHARE/i.test(q.sql),
      );
      expect(credLocksResume).toHaveLength(1);
      expect(credLocksResume[0]!.sql).toMatch(/ORDER\s+BY\s+id\s+ASC\s+FOR\s+SHARE/i);
      expect(credLocksResume[0]!.params[0]).toEqual([idLow, idHigh]);
      expect(
        capturedQueries.some((q) => /SELECT\s+status\s+FROM\s+users\s+WHERE\s+id\s*=\s*\$1\s+FOR\s+SHARE/i.test(q.sql)),
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects confirm when a UUID credential is deleted during live check (TOCTOU gap closed)', async () => {
    const credId = randomUUID();
    await db.pool.query(
      `INSERT INTO service_credentials (id, service, user_id, config, status)
       VALUES ($1, 'trello', $2, 'v1:enc', 'active')`,
      [credId, alice.id],
    );
    liveState.bindings.trello = { ...liveState.bindings.trello!, credentialId: credId };

    const convId = await makeConversation(alice);
    const prop = await proposeV1(convId);

    // Delete the credential DURING the live check (after pre-TX snapshot, before TX executes)
    let deleted = false;
    liveState.onLiveCheck = (phase, pluginId) => {
      if (phase === 'source' && pluginId === 'trello' && !deleted) {
        deleted = true;
      }
    };
    const origResolveSource = bindingResolver.resolveSource;
    bindingResolver.resolveSource = async (ctx) => {
      const res = await origResolveSource(ctx);
      if (ctx.plugin.id === 'trello') {
        await db.pool.query('DELETE FROM service_credentials WHERE id = $1', [credId]);
      }
      return res;
    };

    const app = buildApp(makeService());
    const r = await apiFor(app, alice).post(
      `/api/conversations/${convId}/schedule-proposals/${prop.messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: prop.candidate.configHash },
    );
    expect(deleted).toBe(true);
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('REAUTHORIZATION_REQUIRED');
  });

  it('allows scope edits on update while keeping params and target pinned on reauthorize-preview', async () => {
    const convId = await makeConversation(alice);
    const app = buildApp(makeService());
    const aliceApi = apiFor(app, alice);

    const p1 = await proposeV1(convId);
    let r = await aliceApi.post(
      `/api/conversations/${convId}/schedule-proposals/${p1.messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: p1.candidate.configHash },
    );
    expect(r.status).toBe(200);
    const currentSchedule = r.body.schedule;

    // Resolver now returns new board/limit/channel
    liveState.paramsByPlugin.trello = { boardId: 'BOARD2', limit: 25 };
    liveState.targetByPlugin.slack = { channelId: 'C67890' };

    // Chat update selection picks up updated resolver params and target
    const updateProposal: ScheduleResponse = {
      kind: 'schedule',
      action: 'update',
      name: 'Bản tin đổi phạm vi',
      request: 'Tổng hợp Trello BOARD2 gửi Slack #ops',
      recurrence: baseRecurrence,
      summary: 'Đổi phạm vi sang BOARD2 và #ops.',
    };
    const updateSelection = await selectScheduleDigestCandidate({
      genericDigestCreateEnabled: true,
      pluginRegistry: registry,
      genericDigestBindingResolver: bindingResolver,
      proposal: updateProposal,
      services: ['trello', 'github', 'slack'],
      uniqueServices: ['trello', 'github', 'slack'],
      recurrence: baseRecurrence,
      actor: { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      trustedScope: { workspaceMode: 'personal', workspaceId: null },
      current: currentSchedule,
      timeZone: APP_TIME_ZONE,
      now,
      legacyFallback: async () => ({ services: ['trello', 'github', 'slack'] }),
    });
    expect(updateSelection.digestCandidate).toMatchObject({ kind: 'digest', canAutoDigest: true });
    const updateCand = updateSelection.digestCandidate as Extract<GenericDigestCandidate, { canAutoDigest: true }>;
    expect(updateCand.config.sources[0]!.params).toEqual({ boardId: 'BOARD2', limit: 25 });
    expect(updateCand.config.destination.target).toEqual({ channelId: 'C67890' });
    expect(updateCand.configHash).not.toBe(p1.candidate.configHash);

    // Reauthorize preview keeps pinned BOARD1 (limit 10) and C12345 unchanged
    r = await aliceApi.post(`/api/schedules/${currentSchedule.id}/reauthorize-preview`, {});
    expect(r.status).toBe(200);
    expect(r.body.candidate.config.sources[0].params).toEqual({ boardId: 'BOARD1', limit: 10 });
    expect(r.body.candidate.config.destination.target).toEqual({ channelId: 'C12345' });
  });

  it('fails closed with 409 STALE_PROPOSAL when non-reauthorize V1 proposal has missing or invalid expiresAt', async () => {
    const app = buildApp(makeService());
    const aliceApi = apiFor(app, alice);

    for (const badExpiry of [undefined, 'not-a-valid-date']) {
      const convId = await makeConversation(alice);
      const { candidate, metadata } = await proposeV1(convId);
      const nextMeta: Record<string, unknown> = { ...metadata };
      if (badExpiry === undefined) {
        delete nextMeta.expiresAt;
      } else {
        nextMeta.expiresAt = badExpiry;
      }
      const badMsg = await new MessageRepo(db.pool).createMessage(
        convId,
        'assistant',
        metadata.proposal.summary,
        nextMeta as unknown as ScheduleProposalMetadata,
      );

      const r = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${badMsg.id}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: candidate.configHash },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('STALE_PROPOSAL');
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(0);
    }
  });

  it('never lets an existing kind=digest schedule fall through into legacy branches on a legacy candidateConfig', async () => {
    const convId = await makeConversation(alice);
    const app = buildApp(makeService());
    const aliceApi = apiFor(app, alice);

    const p1 = await proposeV1(convId);
    let r = await aliceApi.post(
      `/api/conversations/${convId}/schedule-proposals/${p1.messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: p1.candidate.configHash },
    );
    expect(r.status).toBe(200);
    const schedId = r.body.schedule.id as string;

    // Insert an update proposal carrying a legacy telegram-like candidateConfig (no kind='digest')
    const legacyProposal: ScheduleResponse = {
      kind: 'schedule',
      action: 'update',
      name: 'Bản tin cũ',
      request: 'Tổng hợp Trello và GitHub gửi Telegram',
      recurrence: baseRecurrence,
      summary: 'Cập nhật thử qua legacy candidate.',
    };
    const legacyMsg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', legacyProposal.summary, {
      type: 'schedule_proposal',
      proposal: legacyProposal,
      scheduleId: schedId,
      baseVersion: 1,
      services: ['trello', 'github', 'telegram'],
      nextRuns: [],
      previous: null,
      digestCandidate: {
        canAutoDigest: true,
        configHash: 'c'.repeat(64),
        config: {
          credentialId: randomUUID(),
          telegramUserId: '12345',
          username: 'alice',
          chatId: '12345',
          chatTitle: 'Alice',
          sources: [{ service: 'github', tool: 'github.search_issues', label: 'GitHub' }],
          recurrence: baseRecurrence,
          timeZone: APP_TIME_ZONE,
        },
      },
    } as ScheduleProposalMetadata);

    // auto_digest must fail closed inside V1 branch, never falling into telegram_digest
    r = await aliceApi.post(
      `/api/conversations/${convId}/schedule-proposals/${legacyMsg.id}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: 'c'.repeat(64) },
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('AUTO_DIGEST_NOT_ALLOWED');
    expect((await db.pool.query('SELECT kind, version FROM schedules WHERE id=$1', [schedId])).rows[0]).toEqual({
      kind: 'digest',
      version: 1,
    });

    // Omitting approvalMode also demands reauthorization instead of falling through
    r = await aliceApi.post(
      `/api/conversations/${convId}/schedule-proposals/${legacyMsg.id}/confirm`,
      {},
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('REAUTHORIZATION_REQUIRED');

    // Explicit manual downgrade still works
    r = await aliceApi.post(
      `/api/conversations/${convId}/schedule-proposals/${legacyMsg.id}/confirm`,
      { approvalMode: 'manual' },
    );
    expect(r.status).toBe(200);
    expect(r.body.schedule).toMatchObject({ kind: 'plan', approvalMode: 'manual', digestConfig: null, version: 2 });
  });

  it('rejects replaying a manual-confirmed V1 proposal as auto_digest with 409 DIGEST_PREVIEW_CHANGED while keeping manual replay idempotent', async () => {
    const convId = await makeConversation(alice);
    const app = buildApp(makeService());
    const aliceApi = apiFor(app, alice);

    const { messageId, candidate } = await proposeV1(convId);
    const confirmPath = `/api/conversations/${convId}/schedule-proposals/${messageId}/confirm`;

    const manualRes = await aliceApi.post(confirmPath, { approvalMode: 'manual' });
    expect(manualRes.status).toBe(200);
    expect(manualRes.body.schedule).toMatchObject({ kind: 'plan', approvalMode: 'manual', version: 1 });
    const schedId = manualRes.body.schedule.id as string;

    const mismatchedReplay = await aliceApi.post(confirmPath, {
      approvalMode: 'auto_digest',
      expectedConfigHash: candidate.configHash,
    });
    expect(mismatchedReplay.status).toBe(409);
    expect(mismatchedReplay.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');

    const row = (await db.pool.query('SELECT kind, digest_config_hash, version FROM schedules WHERE id=$1', [schedId])).rows[0];
    expect(row).toEqual({ kind: 'plan', digest_config_hash: null, version: 1 });

    const manualReplay = await aliceApi.post(confirmPath, { approvalMode: 'manual' });
    expect(manualReplay.status).toBe(200);
    expect(manualReplay.body.schedule).toMatchObject({ id: schedId, kind: 'plan', approvalMode: 'manual', version: 1 });
  });

  it('usesSchedulerTimeZoneAcrossPreviewAndHistory', async () => {
    const daily0800: ScheduleRecurrence = { type: 'daily', time: '08:00' };
    const makeChat = (svc: ScheduleService, timeZone: string, clock: () => Date) =>
      new ChatService({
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
          timeZone,
          now: clock,
          genericDigestCreateEnabled: true,
          genericDigestBindingResolver: bindingResolver,
        },
      });

    // 1. UTC scheduler: daily 08:00 produces 2026-12-25T08:00:00.000Z and carries timeZone: 'UTC' across preview, confirm, history, and reauthorize-preview
    now = new Date('2026-12-25T07:00:00.000Z');
    const utcSvc = makeService({ timeZone: 'UTC' });
    const utcChat = makeChat(utcSvc, 'UTC', () => now);
    const utcPreview = await (utcChat as any).prepareProposal(
      {
        kind: 'schedule',
        action: 'create',
        name: 'UTC Morning Digest',
        request: 'Tổng hợp Trello và GitHub gửi Slack',
        recurrence: daily0800,
        summary: 'Mỗi sáng 08:00 UTC.',
      },
      { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      null,
      ['Tổng hợp Trello và GitHub gửi Slack'],
      { workspace_mode: 'personal', workspace_id: null },
    );
    expect(utcPreview.type).toBe('schedule_proposal');
    expect(utcPreview.timeZone).toBe('UTC');
    expect(utcPreview.nextRuns[0]).toBe('2026-12-25T08:00:00.000Z');

    const utcConvId = await makeConversation(alice);
    const utcMsg = await new MessageRepo(db.pool).createMessage(
      utcConvId,
      'assistant',
      utcPreview.proposal.summary,
      utcPreview,
    );
    const utcApp = buildApp(utcSvc);
    const utcApi = apiFor(utcApp, alice);
    const confirmRes = await utcApi.post(
      `/api/conversations/${utcConvId}/schedule-proposals/${utcMsg.id}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: utcPreview.digestCandidate.configHash },
    );
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.schedule.timeZone).toBe('UTC');
    expect(confirmRes.body.schedule.nextRuns[0]).toBe('2026-12-25T08:00:00.000Z');

    const historyRes = await utcApi.get('/api/schedules');
    expect(historyRes.status).toBe(200);
    const listedUtc = historyRes.body.schedules.find((s: any) => s.id === confirmRes.body.schedule.id);
    expect(listedUtc?.timeZone).toBe('UTC');
    expect(listedUtc?.nextRuns[0]).toBe('2026-12-25T08:00:00.000Z');

    const byConv = await utcSvc.repo.getByConversation(utcConvId, now);
    expect(byConv?.timeZone).toBe('UTC');
    expect(byConv?.nextRuns[0]).toBe('2026-12-25T08:00:00.000Z');

    const reauthRes = await utcApi.post(`/api/schedules/${confirmRes.body.schedule.id}/reauthorize-preview`, {});
    expect(reauthRes.status).toBe(200);
    expect(reauthRes.body.metadata.timeZone).toBe('UTC');
    expect(reauthRes.body.metadata.nextRuns[0]).toBe('2026-12-25T08:00:00.000Z');

    // 2. Default Vietnam scheduler: daily 08:00 produces 2026-12-25T01:00:00.000Z (01:00Z -> 08:00 ICT)
    const vnNow = new Date('2026-12-25T00:00:00.000Z');
    const vnSvc = makeService({ timeZone: APP_TIME_ZONE });
    const vnChat = makeChat(vnSvc, APP_TIME_ZONE, () => vnNow);
    const vnPreview = await (vnChat as any).prepareProposal(
      {
        kind: 'schedule',
        action: 'create',
        name: 'VN Morning Digest',
        request: 'Tổng hợp Trello và GitHub gửi Slack',
        recurrence: daily0800,
        summary: 'Mỗi sáng 08:00 giờ Việt Nam.',
      },
      { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      null,
      ['Tổng hợp Trello và GitHub gửi Slack'],
      { workspace_mode: 'personal', workspace_id: null },
    );
    expect(vnPreview.timeZone).toBe(APP_TIME_ZONE);
    expect(vnPreview.nextRuns[0]).toBe('2026-12-25T01:00:00.000Z');

    // Hash formula must remain unchanged (no timeZone in digestHash)
    expect(vnPreview.digestCandidate.configHash).toBe(utcPreview.digestCandidate.configHash);

    // 3. America/New_York across DST spring-forward (2026-03-07 EST UTC-5 -> 2026-03-08 EDT UTC-4) + once & weekly
    const dstNow = new Date('2026-03-07T00:00:00.000Z');
    const nySvc = makeService({ timeZone: 'America/New_York' });
    const nyChat = makeChat(nySvc, 'America/New_York', () => dstNow);
    const nyDaily = await (nyChat as any).prepareProposal(
      {
        kind: 'schedule',
        action: 'create',
        name: 'NY DST Digest',
        request: 'Tổng hợp Trello và GitHub gửi Slack',
        recurrence: daily0800,
        summary: 'Daily 08:00 New York.',
      },
      { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      null,
      ['Tổng hợp Trello và GitHub gửi Slack'],
      { workspace_mode: 'personal', workspace_id: null },
    );
    expect(nyDaily.timeZone).toBe('America/New_York');
    expect(nyDaily.nextRuns).toEqual([
      '2026-03-07T13:00:00.000Z',
      '2026-03-08T12:00:00.000Z',
      '2026-03-09T12:00:00.000Z',
    ]);

    const nyOnce = await (nyChat as any).prepareProposal(
      {
        kind: 'schedule',
        action: 'create',
        name: 'NY Once Digest',
        request: 'Tổng hợp Trello và GitHub gửi Slack',
        recurrence: { type: 'once', date: '2026-03-08', time: '08:00' },
        summary: 'Once 08:00 New York.',
      },
      { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      null,
      ['Tổng hợp Trello và GitHub gửi Slack'],
      { workspace_mode: 'personal', workspace_id: null },
    );
    expect(nyOnce.timeZone).toBe('America/New_York');
    expect(nyOnce.nextRuns).toEqual(['2026-03-08T12:00:00.000Z']);

    const nyWeekly = await (nyChat as any).prepareProposal(
      {
        kind: 'schedule',
        action: 'create',
        name: 'NY Weekly Digest',
        request: 'Tổng hợp Trello và GitHub gửi Slack',
        recurrence: { type: 'weekly', days: [6, 7], time: '08:00' },
        summary: 'Weekly Sat/Sun 08:00 New York.',
      },
      { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
      null,
      ['Tổng hợp Trello và GitHub gửi Slack'],
      { workspace_mode: 'personal', workspace_id: null },
    );
    expect(nyWeekly.timeZone).toBe('America/New_York');
    expect(nyWeekly.nextRuns.slice(0, 2)).toEqual([
      '2026-03-07T13:00:00.000Z',
      '2026-03-08T12:00:00.000Z',
    ]);
  });

  it('rejects V1 proposal confirmation without writing a schedule when timeZone is missing, invalid, or changed since preview', async () => {
    const vnApp = buildApp(makeService({ timeZone: APP_TIME_ZONE }));
    const aliceApi = apiFor(vnApp, alice);

    // Case 1: Previewed in UTC, then scheduler timeZone changed to Asia/Ho_Chi_Minh before confirm
    const convChanged = await makeConversation(alice);
    const utcProp = await proposeV1(convChanged, { timeZone: 'UTC' });
    let r = await aliceApi.post(
      `/api/conversations/${convChanged}/schedule-proposals/${utcProp.messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: utcProp.candidate.configHash },
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');
    expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convChanged])).rows[0].n).toBe(0);

    // Also reject manual confirm when timeZone changed after V1 preview
    r = await aliceApi.post(
      `/api/conversations/${convChanged}/schedule-proposals/${utcProp.messageId}/confirm`,
      { approvalMode: 'manual' },
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');
    expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convChanged])).rows[0].n).toBe(0);

    // Case 2: Missing timeZone on V1 preview
    const convMissing = await makeConversation(alice);
    const missingProp = await proposeV1(convMissing, { timeZone: null });
    r = await aliceApi.post(
      `/api/conversations/${convMissing}/schedule-proposals/${missingProp.messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: missingProp.candidate.configHash },
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');
    expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convMissing])).rows[0].n).toBe(0);

    // Case 3: Invalid IANA timeZone on V1 preview
    const convInvalid = await makeConversation(alice);
    const { candidate: validCand, metadata: validMeta } = await proposeV1(convInvalid);
    const invalidMsg = await new MessageRepo(db.pool).createMessage(
      convInvalid,
      'assistant',
      validMeta.proposal.summary,
      { ...validMeta, timeZone: 'Not/A_Real_Zone' } as ScheduleProposalMetadata,
    );
    r = await aliceApi.post(
      `/api/conversations/${convInvalid}/schedule-proposals/${invalidMsg.id}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: validCand.configHash },
    );
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');
    expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convInvalid])).rows[0].n).toBe(0);

    // Case 4: Reauthorize preview generated in UTC cannot be confirmed after scheduler switches to Asia/Ho_Chi_Minh
    const convReauth = await makeConversation(alice);
    const utcSvc = makeService({ timeZone: 'UTC' });
    const utcApp = buildApp(utcSvc);
    const utcApi = apiFor(utcApp, alice);
    const initialProp = await proposeV1(convReauth, { timeZone: 'UTC' });
    const created = await utcApi.post(
      `/api/conversations/${convReauth}/schedule-proposals/${initialProp.messageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: initialProp.candidate.configHash },
    );
    expect(created.status).toBe(200);
    const schedId = created.body.schedule.id as string;

    const reauthPreview = await utcApi.post(`/api/schedules/${schedId}/reauthorize-preview`, {});
    expect(reauthPreview.status).toBe(200);
    const reauthRes = await aliceApi.post(
      `/api/conversations/${convReauth}/schedule-proposals/${reauthPreview.body.proposalMessageId}/confirm`,
      { approvalMode: 'auto_digest', expectedConfigHash: reauthPreview.body.candidate.configHash },
    );
    expect(reauthRes.status).toBe(409);
    expect(reauthRes.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');
    expect((await db.pool.query('SELECT version FROM schedules WHERE id=$1', [schedId])).rows[0].version).toBe(1);
  });

  const waitForBlockedByPid = async (observer: pg.PoolClient, blockerPid: number) => {
    await vi.waitFor(
      async () => {
        const blocked = await observer.query<{ blocked: boolean }>(
          `SELECT EXISTS (
             SELECT 1
               FROM pg_stat_activity
              WHERE pid <> $1
                AND $1 = ANY(pg_blocking_pids(pid))
           ) AS blocked`,
          [blockerPid],
        );
        expect(blocked.rows[0]?.blocked).toBe(true);
      },
      { timeout: 3_000, interval: 10 },
    );
  };

  const snapshotSchedule = async (scheduleId: string) =>
    (
      await db.pool.query<{
        kind: string;
        version: number;
        status: string;
        pause_reason: string | null;
        next_run_at: Date | null;
        last_proposal_id: string | null;
        digest_config_hash: string | null;
        digest_approved_at: Date | null;
        digest_config: unknown;
      }>(
        `SELECT kind, version, status, pause_reason, next_run_at, last_proposal_id,
                digest_config_hash, digest_approved_at, digest_config
           FROM schedules
          WHERE id = $1`,
        [scheduleId],
      )
    ).rows[0]!;

  const countProposalMessages = async (convId: string) =>
    (
      await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_proposal'`,
        [convId],
      )
    ).rows[0]!.n;

  const runWithDestinationResolve = async <T>(
    onResolve: () => void,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const orig = bindingResolver.resolveDestination;
    let fired = false;
    bindingResolver.resolveDestination = async (ctx) => {
      bindingResolver.resolveDestination = orig;
      fired = true;
      onResolve();
      return orig(ctx);
    };
    try {
      const result = await fn();
      expect(fired).toBe(true);
      return result;
    } finally {
      bindingResolver.resolveDestination = orig;
    }
  };

  describe('confirm decision-time expiry after locks (Task 4A/4B P2-06)', () => {
    it('expiresDuringAuthorityCheck (confirm): rejects 409 STALE_PROPOSAL when clock hits or passes expiresAt during authority check, while accepting 1ms before and checking once timing', async () => {
      const app = buildApp(makeService());
      const aliceApi = apiFor(app, alice);

      // 1. Expires 200ms after deadline while destination resolver runs -> 409 STALE_PROPOSAL, 0 rows
      const t0 = new Date(NOW);
      now = new Date(t0);
      const convExpired = await makeConversation(alice);
      const expMs1 = t0.getTime() + 1_500;
      const prop1 = await proposeV1(convExpired, { expiresAt: new Date(expMs1).toISOString() });

      events.length = 0;
      const resAfter = await runWithDestinationResolve(
        () => {
          now = new Date(expMs1 + 200);
        },
        () =>
          aliceApi.post(
            `/api/conversations/${convExpired}/schedule-proposals/${prop1.messageId}/confirm`,
            { approvalMode: 'auto_digest', expectedConfigHash: prop1.candidate.configHash },
          ),
      );
      expect(resAfter.status).toBe(409);
      expect(resAfter.body.error?.code).toBe('STALE_PROPOSAL');
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convExpired])).rows[0].n).toBe(0);
      expect(
        (await db.pool.query("SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'", [convExpired])).rows[0].n,
      ).toBe(0);
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedule_runs')).rows[0].n).toBe(0);
      expect(events).toHaveLength(0);

      // 2. Exact equality boundary (decisionAt === expiresAt) -> 409 STALE_PROPOSAL, 0 rows
      now = new Date(t0);
      const convExact = await makeConversation(alice);
      const expMs2 = t0.getTime() + 1_500;
      const prop2 = await proposeV1(convExact, { expiresAt: new Date(expMs2).toISOString() });
      events.length = 0;
      const resExact = await runWithDestinationResolve(
        () => {
          now = new Date(expMs2);
        },
        () =>
          aliceApi.post(
            `/api/conversations/${convExact}/schedule-proposals/${prop2.messageId}/confirm`,
            { approvalMode: 'auto_digest', expectedConfigHash: prop2.candidate.configHash },
          ),
      );
      expect(resExact.status).toBe(409);
      expect(resExact.body.error?.code).toBe('STALE_PROPOSAL');
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convExact])).rows[0].n).toBe(0);
      expect(events).toHaveLength(0);

      // 3. 1ms before expiresAt -> 200 and digest_approved_at uses decisionAt (not stale t0)
      now = new Date(t0);
      const convValid = await makeConversation(alice);
      const expMs3 = t0.getTime() + 1_500;
      const prop3 = await proposeV1(convValid, { expiresAt: new Date(expMs3).toISOString() });
      const resValid = await runWithDestinationResolve(
        () => {
          now = new Date(expMs3 - 1);
        },
        () =>
          aliceApi.post(
            `/api/conversations/${convValid}/schedule-proposals/${prop3.messageId}/confirm`,
            { approvalMode: 'auto_digest', expectedConfigHash: prop3.candidate.configHash },
          ),
      );
      expect(resValid.status, JSON.stringify(resValid.body)).toBe(200);
      expect(resValid.body.schedule.digest.approvedAt).toBe(new Date(expMs3 - 1).toISOString());
      const savedValid = await snapshotSchedule(resValid.body.schedule.id);
      expect(savedValid.digest_approved_at?.toISOString()).toBe(new Date(expMs3 - 1).toISOString());

      // 4. One-off (once) due time passes during authority check:
      //    - still within proposal TTL -> 409 SCHEDULE_IN_PAST
      //    - past proposal TTL as well -> 409 STALE_PROPOSAL
      now = new Date(t0);
      const convOncePast = await makeConversation(alice);
      // NOW is 08:00 Asia/Ho_Chi_Minh; 08:02 has 120s lead time (>= 60s)
      const propOnce1 = await proposeV1(convOncePast, {
        recurrence: { type: 'once', date: '2026-12-20', time: '08:02' },
        expiresAt: new Date(t0.getTime() + 15 * 60_000).toISOString(),
      });
      const resOncePast = await runWithDestinationResolve(
        () => {
          now = new Date(t0.getTime() + 3 * 60_000); // 08:03 (> 08:02 once, < 08:15 expiry)
        },
        () =>
          aliceApi.post(
            `/api/conversations/${convOncePast}/schedule-proposals/${propOnce1.messageId}/confirm`,
            { approvalMode: 'auto_digest', expectedConfigHash: propOnce1.candidate.configHash },
          ),
      );
      expect(resOncePast.status).toBe(409);
      expect(resOncePast.body.error?.code).toBe('SCHEDULE_IN_PAST');
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convOncePast])).rows[0].n).toBe(0);

      now = new Date(t0);
      const convOnceExpired = await makeConversation(alice);
      const propOnce2 = await proposeV1(convOnceExpired, {
        recurrence: { type: 'once', date: '2026-12-20', time: '08:02' },
        expiresAt: new Date(t0.getTime() + 15 * 60_000).toISOString(),
      });
      const resOnceExpired = await runWithDestinationResolve(
        () => {
          now = new Date(t0.getTime() + 15 * 60_000); // 08:15 (both once & expiry elapsed)
        },
        () =>
          aliceApi.post(
            `/api/conversations/${convOnceExpired}/schedule-proposals/${propOnce2.messageId}/confirm`,
            { approvalMode: 'auto_digest', expectedConfigHash: propOnce2.candidate.configHash },
          ),
      );
      expect(resOnceExpired.status).toBe(409);
      expect(resOnceExpired.body.error?.code).toBe('STALE_PROPOSAL');
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convOnceExpired])).rows[0].n).toBe(0);
    }, 15_000);

    it('expiresWhileWaitingForConversationLock (confirm): rejects 409 STALE_PROPOSAL after conversation lock and service_credentials lock waits cross expiry', async () => {
      const app = buildApp(makeService());
      const aliceApi = apiFor(app, alice);

      // Part A: Wait on conversations FOR UPDATE lock until clock crosses expiry
      const t0 = new Date(NOW);
      now = new Date(t0);
      const convId = await makeConversation(alice);
      const convExpMs = t0.getTime() + 1_500;
      const prop = await proposeV1(convId, { expiresAt: new Date(convExpMs).toISOString() });

      const blocker = await db.pool.connect();
      const observer = await db.pool.connect();
      let convReqPromise: Promise<request.Response> | undefined;
      try {
        await blocker.query('BEGIN');
        const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await blocker.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [convId]);

        events.length = 0;
        convReqPromise = aliceApi
          .post(`/api/conversations/${convId}/schedule-proposals/${prop.messageId}/confirm`, {
            approvalMode: 'auto_digest',
            expectedConfigHash: prop.candidate.configHash,
          })
          .then((res) => res);

        await waitForBlockedByPid(observer, blockerPid);
        now = new Date(convExpMs + 200);
        await blocker.query('COMMIT');

        const res = await convReqPromise;
        expect(res.status).toBe(409);
        expect(res.body.error?.code).toBe('STALE_PROPOSAL');
        expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(0);
        expect(
          (await db.pool.query("SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'", [convId])).rows[0].n,
        ).toBe(0);
        expect(events).toHaveLength(0);
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        if (convReqPromise) await convReqPromise.catch(() => undefined);
        blocker.release();
        observer.release();
      }

      // Part B: Wait specifically on service_credentials FOR SHARE inside assertGenericDigestLocalInTx
      // (after conversations FOR UPDATE has already been acquired!)
      now = new Date(t0);
      const credId = randomUUID();
      await db.pool.query(
        `INSERT INTO service_credentials (id, service, user_id, config, status)
         VALUES ($1, 'trello', $2, 'v1:enc', 'active')`,
        [credId, alice.id],
      );
      liveState.bindings.trello = { ...liveState.bindings.trello!, credentialId: credId };

      const convCred = await makeConversation(alice);
      const credExpMs = t0.getTime() + 1_500;
      const propCred = await proposeV1(convCred, { expiresAt: new Date(credExpMs).toISOString() });

      const credBlocker = await db.pool.connect();
      const credObserver = await db.pool.connect();
      let credReqPromise: Promise<request.Response> | undefined;
      try {
        await credBlocker.query('BEGIN');
        const credBlockerPid = (await credBlocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await credBlocker.query('SELECT id FROM service_credentials WHERE id = $1 FOR UPDATE', [credId]);

        events.length = 0;
        credReqPromise = aliceApi
          .post(`/api/conversations/${convCred}/schedule-proposals/${propCred.messageId}/confirm`, {
            approvalMode: 'auto_digest',
            expectedConfigHash: propCred.candidate.configHash,
          })
          .then((res) => res);

        await waitForBlockedByPid(credObserver, credBlockerPid);
        // Exact equality boundary after passing conversation lock and waiting on credential lock
        now = new Date(credExpMs);
        await credBlocker.query('COMMIT');

        const credRes = await credReqPromise;
        expect(credRes.status).toBe(409);
        expect(credRes.body.error?.code).toBe('STALE_PROPOSAL');
        expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convCred])).rows[0].n).toBe(0);
        expect(
          (await db.pool.query("SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'", [convCred])).rows[0].n,
        ).toBe(0);
        expect(events).toHaveLength(0);
      } finally {
        await credBlocker.query('ROLLBACK').catch(() => undefined);
        if (credReqPromise) await credReqPromise.catch(() => undefined);
        credBlocker.release();
        credObserver.release();
      }
    }, 15_000);

    it('expiredUpdateDoesNotMutateSchedule: preserves version, status, next_run_at, last_proposal_id, digest_config_hash, and digest_approved_at across active, paused, and manual-downgrade confirm updates', async () => {
      const readTrelloSpy = vi.fn(async () => ({ items: [] }));
      const readGithubSpy = vi.fn(async () => ({ items: [] }));
      const deliverSlackSpy = vi.fn(async () => ({ externalId: 'ts-never' }));
      const planNowSpy = vi.fn(async () => undefined);

      const spyPlugins = makePlugins();
      spyPlugins.get('trello')!.digestSource!.readItems = readTrelloSpy;
      spyPlugins.get('github')!.digestSource!.readItems = readGithubSpy;
      spyPlugins.get('slack')!.digestDestination!.deliver = deliverSlackSpy;
      registry = new PluginRegistry();
      for (const plugin of spyPlugins.values()) registry.register(plugin);

      const app = buildApp(makeService({ runner: { planNow: planNowSpy } }));
      const aliceApi = apiFor(app, alice);
      const origResolveDestination = bindingResolver.resolveDestination;

      try {
        const t0 = new Date(NOW);
        now = new Date(t0);
        const convId = await makeConversation(alice);
        const pCreate = await proposeV1(convId, { focus: 'Initial focus' });
        const createRes = await aliceApi.post(
          `/api/conversations/${convId}/schedule-proposals/${pCreate.messageId}/confirm`,
          { approvalMode: 'auto_digest', expectedConfigHash: pCreate.candidate.configHash },
        );
        expect(createRes.status).toBe(200);
        const scheduleId = createRes.body.schedule.id as string;

        // 1. Active schedule update expiring during destination authority check -> 409, zero mutations
        const activeExpMs = t0.getTime() + 1_500;
        const pActiveUpdate = await proposeV1(convId, {
          action: 'update',
          scheduleId,
          baseVersion: 1,
          focus: 'Should not apply',
          recurrence: { type: 'daily', time: '09:30' },
          expiresAt: new Date(activeExpMs).toISOString(),
        });
        const beforeActive = await snapshotSchedule(scheduleId);
        const stateCountBeforeActive = (
          await db.pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
            [convId],
          )
        ).rows[0]!.n;

        events.length = 0;
        const resActive = await runWithDestinationResolve(
          () => {
            now = new Date(activeExpMs + 200);
          },
          () =>
            aliceApi.post(
              `/api/conversations/${convId}/schedule-proposals/${pActiveUpdate.messageId}/confirm`,
              { approvalMode: 'auto_digest', expectedConfigHash: pActiveUpdate.candidate.configHash },
            ),
        );
        expect(resActive.status).toBe(409);
        expect(resActive.body.error?.code).toBe('STALE_PROPOSAL');
        expect(await snapshotSchedule(scheduleId)).toEqual(beforeActive);
        expect(
          (
            await db.pool.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
              [convId],
            )
          ).rows[0]!.n,
        ).toBe(stateCountBeforeActive);
        expect(events).toHaveLength(0);

        // 2. Paused schedule update (non-reauthorize):
        //    - valid update preserves paused + next_run_at = NULL (never reactivates)
        //    - expired update mutates nothing
        bindingResolver.resolveDestination = origResolveDestination;
        now = new Date(t0);
        const pauseRes = await aliceApi.post(`/api/schedules/${scheduleId}/pause`, { version: 1 });
        expect(pauseRes.status).toBe(200);

        const tPausedValid = new Date(t0.getTime() + 2_000);
        const pPausedValid = await proposeV1(convId, {
          action: 'update',
          scheduleId,
          baseVersion: 2,
          focus: 'Paused valid focus',
          expiresAt: new Date(t0.getTime() + 5_000).toISOString(),
        });
        now = new Date(tPausedValid);
        const resPausedValid = await aliceApi.post(
          `/api/conversations/${convId}/schedule-proposals/${pPausedValid.messageId}/confirm`,
          { approvalMode: 'auto_digest', expectedConfigHash: pPausedValid.candidate.configHash },
        );
        expect(resPausedValid.status, JSON.stringify(resPausedValid.body)).toBe(200);
        expect(resPausedValid.body.schedule).toMatchObject({
          version: 3,
          status: 'paused',
          nextRuns: [],
        });
        const snapPausedValid = await snapshotSchedule(scheduleId);
        expect(snapPausedValid.status).toBe('paused');
        expect(snapPausedValid.next_run_at).toBeNull();
        expect(snapPausedValid.digest_approved_at?.toISOString()).toBe(tPausedValid.toISOString());

        const pausedExpMs = tPausedValid.getTime() + 1_500;
        const pPausedExpired = await proposeV1(convId, {
          action: 'update',
          scheduleId,
          baseVersion: 3,
          focus: 'Paused expired focus',
          expiresAt: new Date(pausedExpMs).toISOString(),
        });
        const beforePausedExpired = await snapshotSchedule(scheduleId);
        const stateCountBeforePaused = (
          await db.pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
            [convId],
          )
        ).rows[0]!.n;

        events.length = 0;
        const resPausedExpired = await runWithDestinationResolve(
          () => {
            now = new Date(pausedExpMs + 200);
          },
          () =>
            aliceApi.post(
              `/api/conversations/${convId}/schedule-proposals/${pPausedExpired.messageId}/confirm`,
              { approvalMode: 'auto_digest', expectedConfigHash: pPausedExpired.candidate.configHash },
            ),
        );
        expect(resPausedExpired.status).toBe(409);
        expect(resPausedExpired.body.error?.code).toBe('STALE_PROPOSAL');
        expect(await snapshotSchedule(scheduleId)).toEqual(beforePausedExpired);
        expect(
          (
            await db.pool.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
              [convId],
            )
          ).rows[0]!.n,
        ).toBe(stateCountBeforePaused);
        expect(events).toHaveLength(0);

        // 3. V1-to-manual downgrade expiring on conversation lock -> 409 STALE_PROPOSAL, keeps kind='digest'
        //    followed by valid manual downgrade -> 200 kind='plan'
        bindingResolver.resolveDestination = origResolveDestination;
        now = new Date(tPausedValid);
        const resumeRes = await aliceApi.post(`/api/schedules/${scheduleId}/resume`, { version: 3 });
        expect(resumeRes.status).toBe(200);

        const manualExpMs = tPausedValid.getTime() + 1_500;
        const pManualExpired = await proposeV1(convId, {
          action: 'update',
          scheduleId,
          baseVersion: 4,
          focus: 'Manual downgrade attempt',
          expiresAt: new Date(manualExpMs).toISOString(),
        });
        const beforeManual = await snapshotSchedule(scheduleId);
        const stateCountBeforeManual = (
          await db.pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
            [convId],
          )
        ).rows[0]!.n;

        const blocker = await db.pool.connect();
        const observer = await db.pool.connect();
        let manualReqPromise: Promise<request.Response> | undefined;
        try {
          await blocker.query('BEGIN');
          const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
          await blocker.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [convId]);

          events.length = 0;
          manualReqPromise = aliceApi
            .post(`/api/conversations/${convId}/schedule-proposals/${pManualExpired.messageId}/confirm`, {
              approvalMode: 'manual',
            })
            .then((res) => res);

          await waitForBlockedByPid(observer, blockerPid);
          now = new Date(manualExpMs);
          await blocker.query('COMMIT');

          const resManualExpired = await manualReqPromise;
          expect(resManualExpired.status).toBe(409);
          expect(resManualExpired.body.error?.code).toBe('STALE_PROPOSAL');
          expect(await snapshotSchedule(scheduleId)).toEqual(beforeManual);
          expect(
            (
              await db.pool.query<{ n: number }>(
                "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
                [convId],
              )
            ).rows[0]!.n,
          ).toBe(stateCountBeforeManual);
          expect(events).toHaveLength(0);
        } finally {
          await blocker.query('ROLLBACK').catch(() => undefined);
          if (manualReqPromise) await manualReqPromise.catch(() => undefined);
          blocker.release();
          observer.release();
        }

        // Valid non-expired V1-to-manual downgrade still succeeds
        now = new Date(tPausedValid);
        const pManualValid = await proposeV1(convId, {
          action: 'update',
          scheduleId,
          baseVersion: 4,
          focus: 'Intentional manual downgrade',
          expiresAt: new Date(tPausedValid.getTime() + 10_000).toISOString(),
        });
        const resManualValid = await aliceApi.post(
          `/api/conversations/${convId}/schedule-proposals/${pManualValid.messageId}/confirm`,
          { approvalMode: 'manual' },
        );
        expect(resManualValid.status, JSON.stringify(resManualValid.body)).toBe(200);
        expect(resManualValid.body.schedule).toMatchObject({
          kind: 'plan',
          approvalMode: 'manual',
          digestConfig: null,
          version: 5,
        });
        expect(await snapshotSchedule(scheduleId)).toMatchObject({
          kind: 'plan',
          version: 5,
          digest_config: null,
          digest_config_hash: null,
          digest_approved_at: null,
        });

        expect((await db.pool.query('SELECT count(*)::int AS n FROM schedule_runs')).rows[0].n).toBe(0);
        expect(readTrelloSpy).not.toHaveBeenCalled();
        expect(readGithubSpy).not.toHaveBeenCalled();
        expect(deliverSlackSpy).not.toHaveBeenCalled();
        expect(planNowSpy).not.toHaveBeenCalled();
      } finally {
        bindingResolver.resolveDestination = origResolveDestination;
      }
    }, 15_000);

    it('expiredReauthDoesNotResume: keeps paused schedule paused with unchanged columns and zero runs/AI/deliveries when reauthorize confirm expires after locks', async () => {
      const readTrelloSpy = vi.fn(async () => ({ items: [] }));
      const readGithubSpy = vi.fn(async () => ({ items: [] }));
      const deliverSlackSpy = vi.fn(async () => ({ externalId: 'ts-never' }));
      const planNowSpy = vi.fn(async () => undefined);

      const spyPlugins = makePlugins();
      spyPlugins.get('trello')!.digestSource!.readItems = readTrelloSpy;
      spyPlugins.get('github')!.digestSource!.readItems = readGithubSpy;
      spyPlugins.get('slack')!.digestDestination!.deliver = deliverSlackSpy;
      registry = new PluginRegistry();
      for (const plugin of spyPlugins.values()) registry.register(plugin);

      const app = buildApp(makeService({ runner: { planNow: planNowSpy } }));
      const aliceApi = apiFor(app, alice);
      const origResolveDestination = bindingResolver.resolveDestination;

      try {
        const t0 = new Date(NOW);
        now = new Date(t0);
        const convId = await makeConversation(alice);
        const pCreate = await proposeV1(convId);
        const created = await aliceApi.post(
          `/api/conversations/${convId}/schedule-proposals/${pCreate.messageId}/confirm`,
          { approvalMode: 'auto_digest', expectedConfigHash: pCreate.candidate.configHash },
        );
        expect(created.status).toBe(200);
        const scheduleId = created.body.schedule.id as string;

        const paused = await aliceApi.post(`/api/schedules/${scheduleId}/pause`, { version: 1 });
        expect(paused.status).toBe(200);

        liveState.bindings.trello = {
          ...liveState.bindings.trello!,
          scopeHash: 'scope-trello-reauth-expired',
          identityVersion: 2,
        };
        const reauthPreview = await aliceApi.post(`/api/schedules/${scheduleId}/reauthorize-preview`, {
          includeAiSummary: true,
          focus: 'Reauth focus',
        });
        expect(reauthPreview.status, JSON.stringify(reauthPreview.body)).toBe(200);
        const reauthMsgId = reauthPreview.body.proposalMessageId as string;
        const reauthHash = reauthPreview.body.candidate.configHash as string;
        const reauthExpMs = Date.parse(reauthPreview.body.expiresAt as string);

        const beforeReauth = await snapshotSchedule(scheduleId);
        const stateCountBefore = (
          await db.pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
            [convId],
          )
        ).rows[0]!.n;

        // 1. Reauthorize confirm expires while waiting on conversations FOR UPDATE lock (exact boundary)
        const blocker = await db.pool.connect();
        const observer = await db.pool.connect();
        let reauthReqPromise: Promise<request.Response> | undefined;
        try {
          await blocker.query('BEGIN');
          const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
          await blocker.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [convId]);

          events.length = 0;
          reauthReqPromise = aliceApi
            .post(`/api/conversations/${convId}/schedule-proposals/${reauthMsgId}/confirm`, {
              approvalMode: 'auto_digest',
              expectedConfigHash: reauthHash,
            })
            .then((res) => res);

          await waitForBlockedByPid(observer, blockerPid);
          now = new Date(reauthExpMs);
          await blocker.query('COMMIT');

          const resLockExpired = await reauthReqPromise;
          expect(resLockExpired.status).toBe(409);
          expect(resLockExpired.body.error?.code).toBe('STALE_PROPOSAL');
          expect(await snapshotSchedule(scheduleId)).toEqual(beforeReauth);
          expect(
            (
              await db.pool.query<{ n: number }>(
                "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
                [convId],
              )
            ).rows[0]!.n,
          ).toBe(stateCountBefore);
          expect(events).toHaveLength(0);
        } finally {
          await blocker.query('ROLLBACK').catch(() => undefined);
          if (reauthReqPromise) await reauthReqPromise.catch(() => undefined);
          blocker.release();
          observer.release();
        }

        // 2. Reauthorize confirm expires during authority check -> 409 STALE_PROPOSAL, still paused & unchanged
        now = new Date(t0);
        events.length = 0;
        const resAuthExpired = await runWithDestinationResolve(
          () => {
            now = new Date(reauthExpMs + 200);
          },
          () =>
            aliceApi.post(
              `/api/conversations/${convId}/schedule-proposals/${reauthMsgId}/confirm`,
              { approvalMode: 'auto_digest', expectedConfigHash: reauthHash },
            ),
        );
        expect(resAuthExpired.status).toBe(409);
        expect(resAuthExpired.body.error?.code).toBe('STALE_PROPOSAL');
        expect(await snapshotSchedule(scheduleId)).toEqual(beforeReauth);
        expect(
          (
            await db.pool.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
              [convId],
            )
          ).rows[0]!.n,
        ).toBe(stateCountBefore);
        expect(events).toHaveLength(0);

        // Zero runs, zero reads, zero deliveries, zero runner calls
        expect((await db.pool.query('SELECT count(*)::int AS n FROM schedule_runs')).rows[0].n).toBe(0);
        expect(readTrelloSpy).not.toHaveBeenCalled();
        expect(readGithubSpy).not.toHaveBeenCalled();
        expect(deliverSlackSpy).not.toHaveBeenCalled();
        expect(planNowSpy).not.toHaveBeenCalled();

        // 3. Reauthorize confirm while still valid -> resumes and stamps digest.approvedAt from decisionAt
        bindingResolver.resolveDestination = origResolveDestination;
        const tValidConfirm = new Date(t0.getTime() + 1_000);
        now = new Date(tValidConfirm);
        const resValid = await aliceApi.post(
          `/api/conversations/${convId}/schedule-proposals/${reauthMsgId}/confirm`,
          { approvalMode: 'auto_digest', expectedConfigHash: reauthHash },
        );
        expect(resValid.status, JSON.stringify(resValid.body)).toBe(200);
        expect(resValid.body.schedule).toMatchObject({
          kind: 'digest',
          version: 3,
          status: 'active',
        });
        expect(resValid.body.schedule.digest.approvedAt).toBe(tValidConfirm.toISOString());
      } finally {
        bindingResolver.resolveDestination = origResolveDestination;
      }
    }, 15_000);

    it('replaying an already-applied non-reauthorize V1 proposal at or after expiry stays idempotent while rejecting mismatched hash or mode', async () => {
      const app = buildApp(makeService());
      const aliceApi = apiFor(app, alice);
      const t0 = new Date(NOW);
      now = new Date(t0);

      // 1. Auto-digest create + update proposals replayed at === expiresAt and > expiresAt
      const convId = await makeConversation(alice);
      const expMs1 = t0.getTime() + 1_500;
      const pCreate = await proposeV1(convId, { expiresAt: new Date(expMs1).toISOString() });
      const created = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${pCreate.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: pCreate.candidate.configHash },
      );
      expect(created.status).toBe(200);
      const scheduleId = created.body.schedule.id as string;
      const stateCountAfterCreate = (
        await db.pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
          [convId],
        )
      ).rows[0]!.n;

      // Exact boundary replay
      now = new Date(expMs1);
      events.length = 0;
      const replayAtEq = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${pCreate.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: pCreate.candidate.configHash },
      );
      expect(replayAtEq.status).toBe(200);
      expect(replayAtEq.body.schedule).toMatchObject({ id: scheduleId, kind: 'digest', version: 1 });
      expect(events).toHaveLength(0);

      // Past expiry replay (valid hash -> 200 idempotent; wrong hash -> 409 DIGEST_PREVIEW_CHANGED)
      now = new Date(expMs1 + 60_000);
      const replayAfter = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${pCreate.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: pCreate.candidate.configHash },
      );
      expect(replayAfter.status).toBe(200);
      expect(replayAfter.body.schedule).toMatchObject({ id: scheduleId, kind: 'digest', version: 1 });
      expect(
        (
          await db.pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
            [convId],
          )
        ).rows[0]!.n,
      ).toBe(stateCountAfterCreate);

      const replayWrongHash = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${pCreate.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: '0'.repeat(64) },
      );
      expect(replayWrongHash.status).toBe(409);
      expect(replayWrongHash.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');

      // Update proposal replayed past expiry
      const tUpdate = new Date(expMs1 + 60_000);
      const expMs2 = tUpdate.getTime() + 1_500;
      now = new Date(tUpdate);
      const pUpdate = await proposeV1(convId, {
        action: 'update',
        scheduleId,
        baseVersion: 1,
        focus: 'Applied update',
        expiresAt: new Date(expMs2).toISOString(),
      });
      const updated = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${pUpdate.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: pUpdate.candidate.configHash },
      );
      expect(updated.status).toBe(200);
      expect(updated.body.schedule.version).toBe(2);

      now = new Date(expMs2 + 60_000);
      const replayUpdate = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${pUpdate.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: pUpdate.candidate.configHash },
      );
      expect(replayUpdate.status).toBe(200);
      expect(replayUpdate.body.schedule).toMatchObject({ id: scheduleId, kind: 'digest', version: 2 });

      const replayUpdateWrongHash = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${pUpdate.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: pCreate.candidate.configHash },
      );
      expect(replayUpdateWrongHash.status).toBe(409);
      expect(replayUpdateWrongHash.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');

      // 2. Manual-confirmed V1 proposal replayed past expiry (manual -> 200 idempotent; auto_digest -> 409 DIGEST_PREVIEW_CHANGED)
      now = new Date(t0);
      const manualConv = await makeConversation(alice);
      const expManualMs = t0.getTime() + 1_500;
      const pManual = await proposeV1(manualConv, { expiresAt: new Date(expManualMs).toISOString() });
      const manualCreated = await aliceApi.post(
        `/api/conversations/${manualConv}/schedule-proposals/${pManual.messageId}/confirm`,
        { approvalMode: 'manual' },
      );
      expect(manualCreated.status).toBe(200);
      const manualSchedId = manualCreated.body.schedule.id as string;

      now = new Date(expManualMs + 60_000);
      const replayManual = await aliceApi.post(
        `/api/conversations/${manualConv}/schedule-proposals/${pManual.messageId}/confirm`,
        { approvalMode: 'manual' },
      );
      expect(replayManual.status).toBe(200);
      expect(replayManual.body.schedule).toMatchObject({ id: manualSchedId, kind: 'plan', version: 1 });

      const replayManualAsAuto = await aliceApi.post(
        `/api/conversations/${manualConv}/schedule-proposals/${pManual.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: pManual.candidate.configHash },
      );
      expect(replayManualAsAuto.status).toBe(409);
      expect(replayManualAsAuto.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');
      expect((await snapshotSchedule(manualSchedId)).version).toBe(1);
    }, 15_000);
  });

  describe('refresh-preview before explicit confirm (P2-03)', () => {
    it('refreshThenExplicitConfirm: creates a new reviewed proposal B without side effects and only allows confirming B with hashB', async () => {
      const readTrelloSpy = vi.fn(async () => ({ items: [] }));
      const readGithubSpy = vi.fn(async () => ({ items: [] }));
      const deliverSlackSpy = vi.fn(async () => ({ externalId: 'ts-never' }));
      const planNowSpy = vi.fn(async () => undefined);

      const spyPlugins = makePlugins();
      spyPlugins.get('trello')!.digestSource!.readItems = readTrelloSpy;
      spyPlugins.get('github')!.digestSource!.readItems = readGithubSpy;
      spyPlugins.get('slack')!.digestDestination!.deliver = deliverSlackSpy;
      registry = new PluginRegistry();
      for (const plugin of spyPlugins.values()) registry.register(plugin);

      const convId = await makeConversation(alice);
      const propA = await proposeV1(convId, {
        includeAiSummary: false,
      });
      const hashA = propA.candidate.configHash;
      expect(propA.candidate.config.includeAiSummary).toBe(false);
      expect(propA.candidate.config.focus).toBeUndefined();

      const originalMsgBefore = (
        await db.pool.query('SELECT content, metadata FROM messages WHERE id=$1', [propA.messageId])
      ).rows[0];

      const app = buildApp(makeService({ runner: { planNow: planNowSpy } }));
      const aliceApi = apiFor(app, alice);

      // Advance clock by 2 minutes (still well within A's 15-min TTL)
      now = new Date(NOW.getTime() + 2 * 60_000);
      const refreshRes = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${propA.messageId}/refresh-preview`,
        {
          expectedConfigHash: hashA,
          includeAiSummary: true,
          focus: '  Focus on urgent blockers  ',
        },
      );
      expect(refreshRes.status, JSON.stringify(refreshRes.body)).toBe(200);
      expect(refreshRes.body).toMatchObject({
        convId,
        expiresAt: new Date(now.getTime() + 15 * 60_000).toISOString(),
        metadata: {
          type: 'schedule_proposal',
          scheduleId: null,
          baseVersion: null,
          timeZone: APP_TIME_ZONE,
          expiresAt: new Date(now.getTime() + 15 * 60_000).toISOString(),
          digestCandidate: {
            kind: 'digest',
            canAutoDigest: true,
            config: {
              includeAiSummary: true,
              focus: 'Focus on urgent blockers',
            },
          },
        },
      });
      const propBId = refreshRes.body.proposalMessageId as string;
      const hashB = refreshRes.body.metadata.digestCandidate.configHash as string;
      expect(propBId).not.toBe(propA.messageId);
      expect(hashB).toMatch(/^[0-9a-f]{64}$/);
      expect(hashB).not.toBe(hashA);
      expect(refreshRes.body.metadata.digestCandidate.config.configHash).toBe(hashB);
      expect(refreshRes.body.metadata.nextRuns).toHaveLength(3);

      // Proposal A must NOT be edited in place
      const originalMsgAfter = (
        await db.pool.query('SELECT content, metadata FROM messages WHERE id=$1', [propA.messageId])
      ).rows[0];
      expect(originalMsgAfter).toEqual(originalMsgBefore);

      // Zero schedules, zero runs, zero deliveries, zero reads, zero runner calls, zero SSE schedule events
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(0);
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedule_runs')).rows[0].n).toBe(0);
      expect(readTrelloSpy).not.toHaveBeenCalled();
      expect(readGithubSpy).not.toHaveBeenCalled();
      expect(deliverSlackSpy).not.toHaveBeenCalled();
      expect(planNowSpy).not.toHaveBeenCalled();
      expect(events).toHaveLength(0);

      // Proposal A is now stale -> 409 STALE_PROPOSAL
      const confirmA = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${propA.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: hashA },
      );
      expect(confirmA.status).toBe(409);
      expect(confirmA.body.error?.code).toBe('STALE_PROPOSAL');

      // Proposal B with old hashA -> 409 DIGEST_PREVIEW_CHANGED
      const confirmBWithHashA = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${propBId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: hashA },
      );
      expect(confirmBWithHashA.status).toBe(409);
      expect(confirmBWithHashA.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(0);

      // Only Proposal B + hashB creates strictly 1 schedule with updated AI + focus
      const confirmB = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${propBId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: hashB },
      );
      expect(confirmB.status, JSON.stringify(confirmB.body)).toBe(200);
      expect(confirmB.body.schedule).toMatchObject({
        kind: 'digest',
        approvalMode: 'auto_digest',
        version: 1,
        status: 'active',
      });
      expect(confirmB.body.schedule.digestConfig).toMatchObject({
        includeAiSummary: true,
        focus: 'Focus on urgent blockers',
        configHash: hashB,
      });
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(1);
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedule_runs')).rows[0].n).toBe(0);
      expect(deliverSlackSpy).not.toHaveBeenCalled();
      expect(readTrelloSpy).not.toHaveBeenCalled();
      expect(readGithubSpy).not.toHaveBeenCalled();
    });

    it('preserves scheduleId, baseVersion, reauthorize flag, source order, params, target, and recurrence on update and reauthorize proposals even when resolver returns a different default destination', async () => {
      const convId = await makeConversation(alice);
      const app = buildApp(makeService());
      const aliceApi = apiFor(app, alice);

      // Create initial schedule with explicit source order ['github', 'trello'], pinned target C12345
      const createProp = await proposeV1(convId, {
        services: ['github', 'trello', 'slack'],
        recurrence: { type: 'weekly', time: '08:00', days: [1, 3, 5] },
        includeAiSummary: false,
        focus: 'Initial focus',
      });
      expect(createProp.candidate.config.sources.map((s) => s.pluginId)).toEqual(['github', 'trello']);
      const created = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${createProp.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: createProp.candidate.configHash },
      );
      expect(created.status).toBe(200);
      const schedId = created.body.schedule.id as string;

      // Update proposal with custom previous metadata and source order ['github', 'trello']
      const updateProp = await proposeV1(convId, {
        action: 'update',
        name: 'Bản tin cập nhật',
        scheduleId: schedId,
        baseVersion: 1,
        services: ['github', 'trello', 'slack'],
        recurrence: { type: 'weekly', time: '09:15', days: [2, 4] },
        includeAiSummary: false,
        focus: 'Keep this focus',
      });

      // Resolver now returns DIFFERENT default destination & params! Refresh MUST keep pinned config!
      liveState.targetByPlugin.slack = { channelId: 'C99999' };
      liveState.paramsByPlugin.trello = { boardId: 'BOARD99', limit: 99 };
      liveState.paramsByPlugin.github = { repo: 'other/repo', state: 'closed' };

      // 1. Omitting focus keeps original preview's focus
      const rKeepFocus = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${updateProp.messageId}/refresh-preview`,
        {
          expectedConfigHash: updateProp.candidate.configHash,
          includeAiSummary: true,
        },
      );
      expect(rKeepFocus.status, JSON.stringify(rKeepFocus.body)).toBe(200);
      const keepMeta = rKeepFocus.body.metadata as ScheduleProposalMetadata;
      expect(keepMeta.scheduleId).toBe(schedId);
      expect(keepMeta.baseVersion).toBe(1);
      expect(keepMeta.reauthorize).toBeUndefined();
      expect(keepMeta.proposal.recurrence).toEqual({ type: 'weekly', time: '09:15', days: [2, 4] });
      const keepCand = keepMeta.digestCandidate as Extract<GenericDigestCandidate, { canAutoDigest: true }>;
      expect(keepCand.config.includeAiSummary).toBe(true);
      expect(keepCand.config.focus).toBe('Keep this focus');
      expect(keepCand.config.sources.map((s) => s.pluginId)).toEqual(['github', 'trello']);
      expect(keepCand.config.sources[0]!.params).toEqual({ repo: 'acme/api', state: 'open' });
      expect(keepCand.config.sources[1]!.params).toEqual({ boardId: 'BOARD1', limit: 10 });
      expect(keepCand.config.destination.target).toEqual({ channelId: 'C12345' });

      // 2. Sending whitespace focus clears focus
      const rClearFocus = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${rKeepFocus.body.proposalMessageId}/refresh-preview`,
        {
          expectedConfigHash: keepCand.configHash,
          includeAiSummary: true,
          focus: '   \t  ',
        },
      );
      expect(rClearFocus.status, JSON.stringify(rClearFocus.body)).toBe(200);
      const clearMeta = rClearFocus.body.metadata as ScheduleProposalMetadata;
      const clearCand = clearMeta.digestCandidate as Extract<GenericDigestCandidate, { canAutoDigest: true }>;
      expect(clearCand.config.includeAiSummary).toBe(true);
      expect(clearCand.config.focus).toBeUndefined();
      expect(clearCand.configHash).not.toBe(keepCand.configHash);
      expect(clearCand.config.destination.target).toEqual({ channelId: 'C12345' });
      expect(clearCand.config.sources.map((s) => s.pluginId)).toEqual(['github', 'trello']);

      // Confirm refreshed update proposal
      const updated = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${rClearFocus.body.proposalMessageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: clearCand.configHash },
      );
      expect(updated.status, JSON.stringify(updated.body)).toBe(200);
      expect(updated.body.schedule).toMatchObject({ version: 2, status: 'active' });
      expect(updated.body.schedule.digestConfig.focus).toBeUndefined();
      expect(updated.body.schedule.digestConfig.includeAiSummary).toBe(true);
      expect(updated.body.schedule.digestConfig.destination.target).toEqual({ channelId: 'C12345' });

      // 3. Reauthorize proposal flow: pause -> mutate binding -> reauthorize-preview -> refresh-preview -> confirm
      const paused = await aliceApi.post(`/api/schedules/${schedId}/pause`, { version: 2 });
      expect(paused.status).toBe(200);
      liveState.bindings.trello = { ...liveState.bindings.trello!, scopeHash: 'scope-trello-v2', identityVersion: 2 };

      const reauthPreview = await aliceApi.post(`/api/schedules/${schedId}/reauthorize-preview`, {
        includeAiSummary: true,
        focus: 'Reauth focus',
      });
      expect(reauthPreview.status, JSON.stringify(reauthPreview.body)).toBe(200);
      expect(reauthPreview.body.metadata.reauthorize).toBe(true);
      expect(reauthPreview.body.metadata.baseVersion).toBe(3);

      // Resolver still points elsewhere -> refresh on reauth proposal keeps C12345, source order, params, reauthorize: true
      liveState.targetByPlugin.slack = { channelId: 'C77777' };
      const rReauth = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${reauthPreview.body.proposalMessageId}/refresh-preview`,
        {
          expectedConfigHash: reauthPreview.body.candidate.configHash,
          includeAiSummary: false,
        },
      );
      expect(rReauth.status, JSON.stringify(rReauth.body)).toBe(200);
      const reauthRefreshedMeta = rReauth.body.metadata as ScheduleProposalMetadata;
      const reauthRefreshedCand = reauthRefreshedMeta.digestCandidate as Extract<
        GenericDigestCandidate,
        { canAutoDigest: true }
      >;
      expect(reauthRefreshedMeta.reauthorize).toBe(true);
      expect(reauthRefreshedMeta.scheduleId).toBe(schedId);
      expect(reauthRefreshedMeta.baseVersion).toBe(3);
      expect(reauthRefreshedMeta.previous).toEqual(reauthPreview.body.metadata.previous);
      expect(reauthRefreshedMeta.proposal.recurrence).toEqual({ type: 'weekly', time: '09:15', days: [2, 4] });
      expect(reauthRefreshedCand.config.includeAiSummary).toBe(false);
      expect(reauthRefreshedCand.config.focus).toBe('Reauth focus');
      expect(reauthRefreshedCand.config.sources.map((s) => s.pluginId)).toEqual(['github', 'trello']);
      expect(reauthRefreshedCand.config.sources[0]!.params).toEqual({ repo: 'acme/api', state: 'open' });
      expect(reauthRefreshedCand.config.sources[1]!.params).toEqual({ boardId: 'BOARD1', limit: 10 });
      expect(reauthRefreshedCand.config.destination.target).toEqual({ channelId: 'C12345' });

      // Confirm refreshed reauthorize proposal reactivates schedule
      const reauthed = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${rReauth.body.proposalMessageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: reauthRefreshedCand.configHash },
      );
      expect(reauthed.status, JSON.stringify(reauthed.body)).toBe(200);
      expect(reauthed.body.schedule).toMatchObject({ kind: 'digest', version: 4, status: 'active' });
      expect(reauthed.body.schedule.digestConfig.includeAiSummary).toBe(false);
      expect(reauthed.body.schedule.digestConfig.focus).toBe('Reauth focus');
      expect(reauthed.body.schedule.digestConfig.destination.target).toEqual({ channelId: 'C12345' });
    });

    it('serializes two concurrent refreshes against the same proposal A so strictly one succeeds and only one new proposal is valid', async () => {
      const convId = await makeConversation(alice);
      const propA = await proposeV1(convId, { includeAiSummary: false });
      const app = buildApp(makeService());
      const aliceApi = apiFor(app, alice);
      const refreshPath = `/api/conversations/${convId}/schedule-proposals/${propA.messageId}/refresh-preview`;

      const [res1, res2] = await Promise.all([
        aliceApi.post(refreshPath, {
          expectedConfigHash: propA.candidate.configHash,
          includeAiSummary: true,
          focus: 'Branch one',
        }),
        aliceApi.post(refreshPath, {
          expectedConfigHash: propA.candidate.configHash,
          includeAiSummary: true,
          focus: 'Branch two',
        }),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);

      const winner = res1.status === 200 ? res1 : res2;
      const loser = res1.status === 409 ? res1 : res2;
      expect(loser.body.error?.code).toBe('STALE_PROPOSAL');

      // Only 2 proposal messages exist in DB: original A and the single winning B
      const proposalRows = (
        await db.pool.query<{ id: string }>(
          `SELECT id FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_proposal' ORDER BY created_at ASC, id ASC`,
          [convId],
        )
      ).rows;
      expect(proposalRows.map((r) => r.id)).toEqual([propA.messageId, winner.body.proposalMessageId]);

      // Confirming A fails with 409 STALE_PROPOSAL
      const confirmA = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${propA.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: propA.candidate.configHash },
      );
      expect(confirmA.status).toBe(409);
      expect(confirmA.body.error?.code).toBe('STALE_PROPOSAL');

      // Confirming the winning B succeeds and creates strictly 1 schedule
      const winnerHash = winner.body.metadata.digestCandidate.configHash as string;
      const confirmWinner = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${winner.body.proposalMessageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: winnerHash },
      );
      expect(confirmWinner.status, JSON.stringify(confirmWinner.body)).toBe(200);
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(1);
    });

    it('runs live checks strictly outside PostgreSQL TX, enforces canonical lock ordering, and blocks TOCTOU credential deletion', async () => {
      const wsId = await makeOrgWorkspace(alice);
      const idA = randomUUID();
      const idB = randomUUID();
      const [idLow, idHigh] = [idA, idB].sort();
      await db.pool.query(
        `INSERT INTO service_credentials (id, service, user_id, workspace_id, config, status)
         VALUES ($1, 'trello', $3, $4, 'v1:enc', 'active'), ($2, 'github', $3, $4, 'v1:enc', 'active')`,
        [idHigh, idLow, alice.id, wsId],
      );
      liveState.bindings.trello = { ...liveState.bindings.trello!, credentialId: idHigh! };
      liveState.bindings.github = { ...liveState.bindings.github!, credentialId: idLow! };

      const convId = await makeConversation(alice, wsId);
      const app = buildApp(makeService());
      const aliceApi = apiFor(app, alice, wsId);

      // Create schedule first, then create an update proposal so schedules FOR UPDATE is also exercised
      const p1 = await proposeV1(convId, { workspaceMode: 'organization', workspaceId: wsId });
      const created = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${p1.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: p1.candidate.configHash },
      );
      expect(created.status).toBe(200);
      const schedId = created.body.schedule.id as string;
      const pUpdate = await proposeV1(convId, {
        action: 'update',
        scheduleId: schedId,
        baseVersion: 1,
        workspaceMode: 'organization',
        workspaceId: wsId,
        includeAiSummary: false,
      });

      let openTxCount = 0;
      const liveChecks: string[] = [];
      const lockEvents: string[] = [];
      const credParams: unknown[] = [];
      const origConnect = db.pool.connect.bind(db.pool);
      const spy = vi.spyOn(db.pool, 'connect').mockImplementation(((...args: any[]) => {
        if (typeof args[0] === 'function') return (origConnect as any)(...args);
        return origConnect().then((client) => {
          const origQuery = client.query.bind(client);
          let inTx = false;
          client.query = ((...qArgs: any[]) => {
            const sql = typeof qArgs[0] === 'string' ? qArgs[0] : qArgs[0]?.text ?? '';
            const params = Array.isArray(qArgs[1]) ? qArgs[1] : [];
            if (/^\s*BEGIN\b/i.test(sql)) {
              inTx = true;
              openTxCount++;
            } else if (/^\s*(COMMIT|ROLLBACK)\b/i.test(sql) && inTx) {
              inTx = false;
              openTxCount--;
            }
            if (/FROM\s+conversations\b[\s\S]*FOR\s+UPDATE/i.test(sql)) lockEvents.push('conversations');
            if (/FROM\s+schedules\b[\s\S]*FOR\s+UPDATE/i.test(sql)) lockEvents.push('schedules');
            if (/FROM\s+users\b[\s\S]*FOR\s+SHARE/i.test(sql)) lockEvents.push('users');
            if (/FROM\s+workspace_members\b[\s\S]*FOR\s+SHARE/i.test(sql)) lockEvents.push('workspace_members');
            if (/FROM\s+service_credentials\b[\s\S]*ORDER\s+BY\s+id\s+ASC\s+FOR\s+SHARE/i.test(sql)) {
              lockEvents.push('service_credentials');
              credParams.push(params[0]);
            }
            return (origQuery as any)(...qArgs);
          }) as typeof client.query;
          return client;
        });
      }) as any);

      liveState.onLiveCheck = (phase, pluginId) => {
        liveChecks.push(`${phase}:${pluginId}:openTx=${openTxCount}`);
      };

      try {
        const res = await aliceApi.post(
          `/api/conversations/${convId}/schedule-proposals/${pUpdate.messageId}/refresh-preview`,
          { expectedConfigHash: pUpdate.candidate.configHash, includeAiSummary: true, focus: 'Ops' },
        );
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(liveChecks).toHaveLength(3);
        expect(liveChecks.every((entry) => entry.endsWith(':openTx=0'))).toBe(true);

        const convIdx = lockEvents.indexOf('conversations');
        const schedIdx = lockEvents.indexOf('schedules');
        const userIdx = lockEvents.indexOf('users');
        const memberIdx = lockEvents.indexOf('workspace_members');
        const credIdx = lockEvents.indexOf('service_credentials');
        expect(convIdx).toBeGreaterThanOrEqual(0);
        expect(schedIdx).toBeGreaterThan(convIdx);
        expect(userIdx).toBeGreaterThan(schedIdx);
        expect(memberIdx).toBeGreaterThan(userIdx);
        expect(credIdx).toBeGreaterThan(memberIdx);
        expect(credParams).toEqual([[idLow, idHigh]]);

        // TOCTOU deletion during live check must reject with 409 REAUTHORIZATION_REQUIRED
        const nextPropId = res.body.proposalMessageId as string;
        const nextHash = res.body.metadata.digestCandidate.configHash as string;
        const origResolveSource = bindingResolver.resolveSource;
        bindingResolver.resolveSource = async (ctx) => {
          const out = await origResolveSource(ctx);
          if (ctx.plugin.id === 'trello') {
            await db.pool.query('DELETE FROM service_credentials WHERE id = $1', [idHigh]);
          }
          return out;
        };
        const toctouRes = await aliceApi.post(
          `/api/conversations/${convId}/schedule-proposals/${nextPropId}/refresh-preview`,
          { expectedConfigHash: nextHash, includeAiSummary: false },
        );
        expect(toctouRes.status).toBe(409);
        expect(toctouRes.body.error?.code).toBe('REAUTHORIZATION_REQUIRED');
      } finally {
        spy.mockRestore();
      }
    });

    it('rejects missing/changed timeZone, past-due once, revoked permission, changed binding, wrong owner/workspace, cancelled schedule, and disabled flag', async () => {
      const app = buildApp(makeService());
      const aliceApi = apiFor(app, alice);
      const countProposals = async (convId: string) =>
        (
          await db.pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_proposal'`,
            [convId],
          )
        ).rows[0]!.n;

      // 1. Disabled server flag -> 409 DIGEST_NOT_ELIGIBLE
      const convDisabled = await makeConversation(alice);
      const propDisabled = await proposeV1(convDisabled);
      const disabledApp = buildApp(new ScheduleService({ pool: db.pool, timeZone: APP_TIME_ZONE }));
      let r = await apiFor(disabledApp, alice).post(
        `/api/conversations/${convDisabled}/schedule-proposals/${propDisabled.messageId}/refresh-preview`,
        { expectedConfigHash: propDisabled.candidate.configHash, includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('DIGEST_NOT_ELIGIBLE');
      expect(await countProposals(convDisabled)).toBe(1);

      // 2. Missing, invalid, and changed timeZone -> 409 DIGEST_PREVIEW_CHANGED
      const convMissingTz = await makeConversation(alice);
      const propMissingTz = await proposeV1(convMissingTz, { timeZone: null });
      r = await aliceApi.post(
        `/api/conversations/${convMissingTz}/schedule-proposals/${propMissingTz.messageId}/refresh-preview`,
        { expectedConfigHash: propMissingTz.candidate.configHash, includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');
      expect(await countProposals(convMissingTz)).toBe(1);

      const convChangedTz = await makeConversation(alice);
      const propUtcTz = await proposeV1(convChangedTz, { timeZone: 'UTC' });
      r = await aliceApi.post(
        `/api/conversations/${convChangedTz}/schedule-proposals/${propUtcTz.messageId}/refresh-preview`,
        { expectedConfigHash: propUtcTz.candidate.configHash, includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');
      expect(await countProposals(convChangedTz)).toBe(1);

      const convInvalidTz = await makeConversation(alice);
      const propValidForInvalid = await proposeV1(convInvalidTz);
      const invalidTzMsg = await new MessageRepo(db.pool).createMessage(
        convInvalidTz,
        'assistant',
        propValidForInvalid.metadata.proposal.summary,
        { ...propValidForInvalid.metadata, timeZone: 'Not/A_Real_Zone' },
      );
      r = await aliceApi.post(
        `/api/conversations/${convInvalidTz}/schedule-proposals/${invalidTzMsg.id}/refresh-preview`,
        { expectedConfigHash: propValidForInvalid.candidate.configHash, includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');
      expect(await countProposals(convInvalidTz)).toBe(2);

      // 3. Past-due once (still within 15-min proposal expiresAt!) and < 60s lead time -> 409 SCHEDULE_IN_PAST
      const convOnce = await makeConversation(alice);
      // NOW is 2026-12-20T01:00:00.000Z = 08:00 Asia/Ho_Chi_Minh; set once for 08:05
      const propOnce = await proposeV1(convOnce, {
        recurrence: { type: 'once', date: '2026-12-20', time: '08:05' },
      });
      // Advance clock to 08:04:30 (< 60s lead time, expiresAt is 08:15)
      now = new Date('2026-12-20T01:04:30.000Z');
      r = await aliceApi.post(
        `/api/conversations/${convOnce}/schedule-proposals/${propOnce.messageId}/refresh-preview`,
        { expectedConfigHash: propOnce.candidate.configHash, includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('SCHEDULE_IN_PAST');
      expect(await countProposals(convOnce)).toBe(1);

      // Advance clock to 08:06:00 (strictly past due, expiresAt is still 08:15)
      now = new Date('2026-12-20T01:06:00.000Z');
      r = await aliceApi.post(
        `/api/conversations/${convOnce}/schedule-proposals/${propOnce.messageId}/refresh-preview`,
        { expectedConfigHash: propOnce.candidate.configHash, includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('SCHEDULE_IN_PAST');
      expect(await countProposals(convOnce)).toBe(1);
      now = NOW;

      // 4. Revoked permission and changed live binding -> 409 REAUTHORIZATION_REQUIRED
      const convPerm = await makeConversation(alice);
      const propPerm = await proposeV1(convPerm);
      liveState.revokedPlugins.add('github');
      r = await aliceApi.post(
        `/api/conversations/${convPerm}/schedule-proposals/${propPerm.messageId}/refresh-preview`,
        { expectedConfigHash: propPerm.candidate.configHash, includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('REAUTHORIZATION_REQUIRED');
      liveState.revokedPlugins.delete('github');

      const origTrelloBinding = { ...liveState.bindings.trello! };
      liveState.bindings.trello = { ...origTrelloBinding, scopeHash: 'scope-changed' };
      r = await aliceApi.post(
        `/api/conversations/${convPerm}/schedule-proposals/${propPerm.messageId}/refresh-preview`,
        { expectedConfigHash: propPerm.candidate.configHash, includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('REAUTHORIZATION_REQUIRED');
      liveState.bindings.trello = origTrelloBinding;
      expect(await countProposals(convPerm)).toBe(1);

      // 5. Wrong owner and wrong workspace -> 404
      const wsA = await makeOrgWorkspace(alice);
      const wsB = await makeOrgWorkspace(alice);
      const convOrg = await makeConversation(alice, wsA);
      const propOrg = await proposeV1(convOrg, { workspaceMode: 'organization', workspaceId: wsA });
      const bodyOrg = { expectedConfigHash: propOrg.candidate.configHash, includeAiSummary: false };
      const wrongOwner = await apiFor(app, bob, wsA).post(
        `/api/conversations/${convOrg}/schedule-proposals/${propOrg.messageId}/refresh-preview`,
        bodyOrg,
      );
      expect([403, 404]).toContain(wrongOwner.status);
      const wrongWs = await apiFor(app, alice, wsB).post(
        `/api/conversations/${convOrg}/schedule-proposals/${propOrg.messageId}/refresh-preview`,
        bodyOrg,
      );
      expect(wrongWs.status).toBe(404);
      const personalForOrg = await apiFor(app, alice).post(
        `/api/conversations/${convOrg}/schedule-proposals/${propOrg.messageId}/refresh-preview`,
        bodyOrg,
      );
      expect(personalForOrg.status).toBe(404);
      expect(await countProposals(convOrg)).toBe(1);

      // 6. Cancelled and completed schedules -> 409 SCHEDULE_CLOSED
      const convCancel = await makeConversation(alice);
      const propCancelCreate = await proposeV1(convCancel);
      const createdCancel = await aliceApi.post(
        `/api/conversations/${convCancel}/schedule-proposals/${propCancelCreate.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: propCancelCreate.candidate.configHash },
      );
      expect(createdCancel.status).toBe(200);
      const cancelSchedId = createdCancel.body.schedule.id as string;
      const propCancelUpdate = await proposeV1(convCancel, {
        action: 'update',
        scheduleId: cancelSchedId,
        baseVersion: 1,
      });
      const cancelled = await aliceApi.post(`/api/schedules/${cancelSchedId}/cancel`, { version: 1 });
      expect(cancelled.status).toBe(200);
      r = await aliceApi.post(
        `/api/conversations/${convCancel}/schedule-proposals/${propCancelUpdate.messageId}/refresh-preview`,
        { expectedConfigHash: propCancelUpdate.candidate.configHash, includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('SCHEDULE_CLOSED');
      expect(await countProposals(convCancel)).toBe(2);

      const convCompleted = await makeConversation(alice);
      const propCompCreate = await proposeV1(convCompleted, {
        recurrence: { type: 'once', date: '2026-12-20', time: '10:00' },
      });
      const createdComp = await aliceApi.post(
        `/api/conversations/${convCompleted}/schedule-proposals/${propCompCreate.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: propCompCreate.candidate.configHash },
      );
      expect(createdComp.status).toBe(200);
      const compSchedId = createdComp.body.schedule.id as string;
      const propCompUpdate = await proposeV1(convCompleted, {
        action: 'update',
        scheduleId: compSchedId,
        baseVersion: 1,
        recurrence: { type: 'once', date: '2026-12-20', time: '12:00' },
      });
      await db.pool.query("UPDATE schedules SET status='completed', next_run_at=NULL WHERE id=$1", [compSchedId]);
      r = await aliceApi.post(
        `/api/conversations/${convCompleted}/schedule-proposals/${propCompUpdate.messageId}/refresh-preview`,
        { expectedConfigHash: propCompUpdate.candidate.configHash, includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('SCHEDULE_CLOSED');
      expect(await countProposals(convCompleted)).toBe(2);

      // 7. Expired proposal & already-applied proposal & wrong expectedConfigHash
      const convExp = await makeConversation(alice);
      const propExp = await proposeV1(convExp, { expiresAt: new Date(NOW.getTime() - 1000).toISOString() });
      r = await aliceApi.post(
        `/api/conversations/${convExp}/schedule-proposals/${propExp.messageId}/refresh-preview`,
        { expectedConfigHash: propExp.candidate.configHash, includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('STALE_PROPOSAL');

      const convApplied = await makeConversation(alice);
      const propApplied = await proposeV1(convApplied);
      const appliedRes = await aliceApi.post(
        `/api/conversations/${convApplied}/schedule-proposals/${propApplied.messageId}/confirm`,
        { approvalMode: 'auto_digest', expectedConfigHash: propApplied.candidate.configHash },
      );
      expect(appliedRes.status).toBe(200);
      r = await aliceApi.post(
        `/api/conversations/${convApplied}/schedule-proposals/${propApplied.messageId}/refresh-preview`,
        { expectedConfigHash: propApplied.candidate.configHash, includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('STALE_PROPOSAL');

      r = await aliceApi.post(
        `/api/conversations/${convPerm}/schedule-proposals/${propPerm.messageId}/refresh-preview`,
        { expectedConfigHash: '0'.repeat(64), includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('DIGEST_PREVIEW_CHANGED');

      // 8. Non-V1 / ineligible proposal -> 409 AUTO_DIGEST_NOT_ALLOWED
      const convIneligible = await makeConversation(alice);
      const ineligibleMsg = await new MessageRepo(db.pool).createMessage(convIneligible, 'assistant', 'Ineligible', {
        type: 'schedule_proposal',
        proposal: {
          kind: 'schedule',
          action: 'create',
          name: 'Ineligible',
          request: 'Test',
          recurrence: baseRecurrence,
          summary: 'Ineligible',
        },
        scheduleId: null,
        baseVersion: null,
        services: ['trello', 'slack'],
        nextRuns: [],
        timeZone: APP_TIME_ZONE,
        previous: null,
        expiresAt: new Date(NOW.getTime() + 15 * 60_000).toISOString(),
        digestCandidate: { kind: 'digest', canAutoDigest: false, disabledReason: 'Not ready' },
      } as ScheduleProposalMetadata);
      r = await aliceApi.post(
        `/api/conversations/${convIneligible}/schedule-proposals/${ineligibleMsg.id}/refresh-preview`,
        { expectedConfigHash: 'a'.repeat(64), includeAiSummary: false },
      );
      expect(r.status).toBe(409);
      expect(r.body.error?.code).toBe('AUTO_DIGEST_NOT_ALLOWED');
    });

    it('rejects NUL/control characters and over-length focus with 400 BAD_REQUEST while allowing 500-char focus and whitespace clearing', async () => {
      const convId = await makeConversation(alice);
      const propA = await proposeV1(convId, { includeAiSummary: false, focus: 'Initial' });
      const svc = makeService();
      const app = buildApp(svc);
      const aliceApi = apiFor(app, alice);
      const refreshPath = `/api/conversations/${convId}/schedule-proposals/${propA.messageId}/refresh-preview`;

      const invalidFocusValues = [
        'blockers\u0000test',
        'bell\u0007char',
        'del\u007fchar',
        'x'.repeat(501),
        ' '.repeat(2001),
      ];

      for (const badFocus of invalidFocusValues) {
        const res = await aliceApi.post(refreshPath, {
          expectedConfigHash: propA.candidate.configHash,
          includeAiSummary: true,
          focus: badFocus,
        });
        expect(res.status, JSON.stringify(res.body)).toBe(400);
        expect(res.body.error?.code).toBe('BAD_REQUEST');

        await expect(
          svc.refreshGenericDigestPreview({
            userId: alice.id,
            convId,
            messageId: propA.messageId,
            expectedConfigHash: propA.candidate.configHash,
            includeAiSummary: true,
            focus: badFocus,
            now,
          }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }

      expect(
        (
          await db.pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_proposal'`,
            [convId],
          )
        ).rows[0]!.n,
      ).toBe(1);

      // Exactly 500 trimmed chars (with surrounding whitespace & allowed newline) succeeds
      const valid500 = `${'a'.repeat(249)}\n${'b'.repeat(250)}`;
      expect(valid500.length).toBe(500);
      const res500 = await aliceApi.post(refreshPath, {
        expectedConfigHash: propA.candidate.configHash,
        includeAiSummary: true,
        focus: `  ${valid500}  `,
      });
      expect(res500.status, JSON.stringify(res500.body)).toBe(200);
      expect(res500.body.metadata.digestCandidate.config.focus).toBe(valid500);

      // Whitespace-only with tab still clears focus cleanly
      const nextId = res500.body.proposalMessageId as string;
      const nextHash = res500.body.metadata.digestCandidate.configHash as string;
      const resClear = await aliceApi.post(
        `/api/conversations/${convId}/schedule-proposals/${nextId}/refresh-preview`,
        {
          expectedConfigHash: nextHash,
          includeAiSummary: true,
          focus: '   \t  ',
        },
      );
      expect(resClear.status, JSON.stringify(resClear.body)).toBe(200);
      expect(resClear.body.metadata.digestCandidate.config.focus).toBeUndefined();
    });
  });

  describe('refresh decision-time expiry and timing after locks (Task 4C P2-06)', () => {
    it('expiresDuringAuthorityCheck (refresh): rejects 409 STALE_PROPOSAL when clock hits or passes expiresAt during authority check, while refreshing 1ms before from decisionAt', async () => {
      const app = buildApp(makeService());
      const aliceApi = apiFor(app, alice);

      // 1. Expires 200ms after deadline while destination resolver runs -> 409 STALE_PROPOSAL, zero proposal B
      const t0 = new Date(NOW);
      now = new Date(t0);
      const convExpired = await makeConversation(alice);
      const expMs1 = t0.getTime() + 1_500;
      const prop1 = await proposeV1(convExpired, { expiresAt: new Date(expMs1).toISOString() });

      events.length = 0;
      const resAfter = await runWithDestinationResolve(
        () => {
          now = new Date(expMs1 + 200);
        },
        () =>
          aliceApi.post(
            `/api/conversations/${convExpired}/schedule-proposals/${prop1.messageId}/refresh-preview`,
            { expectedConfigHash: prop1.candidate.configHash, includeAiSummary: false },
          ),
      );
      expect(resAfter.status).toBe(409);
      expect(resAfter.body.error?.code).toBe('STALE_PROPOSAL');
      expect(await countProposalMessages(convExpired)).toBe(1);
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convExpired])).rows[0].n).toBe(0);
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedule_runs')).rows[0].n).toBe(0);
      expect(events).toHaveLength(0);

      // 2. Exact equality boundary (decisionAt === expiresAt) -> 409 STALE_PROPOSAL, zero proposal B
      now = new Date(t0);
      const convExact = await makeConversation(alice);
      const expMs2 = t0.getTime() + 1_500;
      const prop2 = await proposeV1(convExact, { expiresAt: new Date(expMs2).toISOString() });

      events.length = 0;
      const resExact = await runWithDestinationResolve(
        () => {
          now = new Date(expMs2);
        },
        () =>
          aliceApi.post(
            `/api/conversations/${convExact}/schedule-proposals/${prop2.messageId}/refresh-preview`,
            { expectedConfigHash: prop2.candidate.configHash, includeAiSummary: false },
          ),
      );
      expect(resExact.status).toBe(409);
      expect(resExact.body.error?.code).toBe('STALE_PROPOSAL');
      expect(await countProposalMessages(convExact)).toBe(1);
      expect(events).toHaveLength(0);

      // 3. 1ms before expiresAt -> 200 and new expiresAt uses decisionAt + 15m (not stale t0 + 15m)
      now = new Date(t0);
      const convValid = await makeConversation(alice);
      const expMs3 = t0.getTime() + 1_500;
      const prop3 = await proposeV1(convValid, { expiresAt: new Date(expMs3).toISOString() });
      const expectedBExpiry = new Date(expMs3 - 1 + 15 * 60_000).toISOString();

      const resValid = await runWithDestinationResolve(
        () => {
          now = new Date(expMs3 - 1);
        },
        () =>
          aliceApi.post(
            `/api/conversations/${convValid}/schedule-proposals/${prop3.messageId}/refresh-preview`,
            { expectedConfigHash: prop3.candidate.configHash, includeAiSummary: false },
          ),
      );
      expect(resValid.status, JSON.stringify(resValid.body)).toBe(200);
      expect(resValid.body.expiresAt).toBe(expectedBExpiry);
      expect(resValid.body.metadata.expiresAt).toBe(expectedBExpiry);
      expect(await countProposalMessages(convValid)).toBe(2);
    }, 15_000);

    it('expiresWhileWaitingForConversationLock (refresh): rejects 409 STALE_PROPOSAL after conversation lock and service_credentials lock waits cross expiry', async () => {
      const app = buildApp(makeService());
      const aliceApi = apiFor(app, alice);

      // Part A: Wait on conversations FOR UPDATE lock until clock crosses expiry
      const t0 = new Date(NOW);
      now = new Date(t0);
      const convId = await makeConversation(alice);
      const convExpMs = t0.getTime() + 1_500;
      const prop = await proposeV1(convId, { expiresAt: new Date(convExpMs).toISOString() });

      const blocker = await db.pool.connect();
      const observer = await db.pool.connect();
      let refreshReqPromise: Promise<request.Response> | undefined;
      try {
        await blocker.query('BEGIN');
        const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await blocker.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [convId]);

        events.length = 0;
        refreshReqPromise = aliceApi
          .post(`/api/conversations/${convId}/schedule-proposals/${prop.messageId}/refresh-preview`, {
            expectedConfigHash: prop.candidate.configHash,
            includeAiSummary: false,
          })
          .then((res) => res);

        await waitForBlockedByPid(observer, blockerPid);
        now = new Date(convExpMs + 200);
        await blocker.query('COMMIT');

        const res = await refreshReqPromise;
        expect(res.status).toBe(409);
        expect(res.body.error?.code).toBe('STALE_PROPOSAL');
        expect(await countProposalMessages(convId)).toBe(1);
        expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(0);
        expect(events).toHaveLength(0);
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        if (refreshReqPromise) await refreshReqPromise.catch(() => undefined);
        blocker.release();
        observer.release();
      }

      // Part B: Wait specifically on service_credentials FOR SHARE inside assertGenericDigestLocalInTx
      // (after conversations FOR UPDATE has already been acquired!)
      now = new Date(t0);
      const credId = randomUUID();
      await db.pool.query(
        `INSERT INTO service_credentials (id, service, user_id, config, status)
         VALUES ($1, 'trello', $2, 'v1:enc', 'active')`,
        [credId, alice.id],
      );
      liveState.bindings.trello = { ...liveState.bindings.trello!, credentialId: credId };

      const convCred = await makeConversation(alice);
      const credExpMs = t0.getTime() + 1_500;
      const propCred = await proposeV1(convCred, { expiresAt: new Date(credExpMs).toISOString() });

      const credBlocker = await db.pool.connect();
      const credObserver = await db.pool.connect();
      let credReqPromise: Promise<request.Response> | undefined;
      try {
        await credBlocker.query('BEGIN');
        const credBlockerPid = (await credBlocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await credBlocker.query('SELECT id FROM service_credentials WHERE id = $1 FOR UPDATE', [credId]);

        events.length = 0;
        credReqPromise = aliceApi
          .post(`/api/conversations/${convCred}/schedule-proposals/${propCred.messageId}/refresh-preview`, {
            expectedConfigHash: propCred.candidate.configHash,
            includeAiSummary: false,
          })
          .then((res) => res);

        await waitForBlockedByPid(credObserver, credBlockerPid);
        // Exact equality boundary after passing conversation lock and waiting on credential lock
        now = new Date(credExpMs);
        await credBlocker.query('COMMIT');

        const credRes = await credReqPromise;
        expect(credRes.status).toBe(409);
        expect(credRes.body.error?.code).toBe('STALE_PROPOSAL');
        expect(await countProposalMessages(convCred)).toBe(1);
        expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convCred])).rows[0].n).toBe(0);
        expect(events).toHaveLength(0);
      } finally {
        await credBlocker.query('ROLLBACK').catch(() => undefined);
        if (credReqPromise) await credReqPromise.catch(() => undefined);
        credBlocker.release();
        credObserver.release();
      }
    }, 15_000);

    it('refreshUsesDecisionTime: recomputes UTC nextRuns & expiresAt after crossing 08:00:00Z, rejects 59s once lead, and prefers STALE_PROPOSAL when both expire', async () => {
      const utcApp = buildApp(makeService({ timeZone: 'UTC' }));
      const utcApi = apiFor(utcApp, alice);
      const origResolveDestination = bindingResolver.resolveDestination;

      try {
        // 1. UTC daily 08:00 crossing 08:00:00Z during live authority check:
        //    A expires 08:10, starts at 07:59:59, finishes live check at 08:00:01 ->
        //    nextRuns flips to 2026-12-21..23T08:00:00.000Z and B expires at 08:15:01.
        const tStart = new Date('2026-12-20T07:59:59.000Z');
        const tFinish = new Date('2026-12-20T08:00:01.000Z');
        const expA = new Date('2026-12-20T08:10:00.000Z');
        now = new Date(tStart);
        const convUtcLive = await makeConversation(alice);
        const propUtcLive = await proposeV1(convUtcLive, {
          timeZone: 'UTC',
          recurrence: { type: 'daily', time: '08:00' },
          expiresAt: expA.toISOString(),
          includeAiSummary: false,
        });

        const resUtcLive = await runWithDestinationResolve(
          () => {
            now = new Date(tFinish);
          },
          () =>
            utcApi.post(
              `/api/conversations/${convUtcLive}/schedule-proposals/${propUtcLive.messageId}/refresh-preview`,
              { expectedConfigHash: propUtcLive.candidate.configHash, includeAiSummary: true, focus: 'UTC live rollover' },
            ),
        );
        expect(resUtcLive.status, JSON.stringify(resUtcLive.body)).toBe(200);
        expect(resUtcLive.body.expiresAt).toBe('2026-12-20T08:15:01.000Z');
        expect(resUtcLive.body.metadata).toMatchObject({
          timeZone: 'UTC',
          expiresAt: '2026-12-20T08:15:01.000Z',
          nextRuns: [
            '2026-12-21T08:00:00.000Z',
            '2026-12-22T08:00:00.000Z',
            '2026-12-23T08:00:00.000Z',
          ],
        });
        const persistedLive = (
          await db.pool.query<{ metadata: ScheduleProposalMetadata }>(
            'SELECT metadata FROM messages WHERE id = $1',
            [resUtcLive.body.proposalMessageId],
          )
        ).rows[0]!.metadata;
        expect(persistedLive.expiresAt).toBe('2026-12-20T08:15:01.000Z');
        expect(persistedLive.nextRuns).toEqual([
          '2026-12-21T08:00:00.000Z',
          '2026-12-22T08:00:00.000Z',
          '2026-12-23T08:00:00.000Z',
        ]);
        const liveCand = persistedLive.digestCandidate as Extract<GenericDigestCandidate, { canAutoDigest: true }>;
        expect(liveCand.config.sources.map((s) => s.pluginId)).toEqual(['trello', 'github']);
        expect(liveCand.config.destination.target).toEqual({ channelId: 'C12345' });

        // 2. UTC daily 08:00 crossing 08:00:00Z while waiting on conversations FOR UPDATE lock
        bindingResolver.resolveDestination = origResolveDestination;
        now = new Date(tStart);
        const convUtcLock = await makeConversation(alice);
        const propUtcLock = await proposeV1(convUtcLock, {
          timeZone: 'UTC',
          recurrence: { type: 'daily', time: '08:00' },
          expiresAt: expA.toISOString(),
          includeAiSummary: false,
        });

        const lockBlocker = await db.pool.connect();
        const lockObserver = await db.pool.connect();
        let lockReqPromise: Promise<request.Response> | undefined;
        try {
          await lockBlocker.query('BEGIN');
          const blockerPid = (await lockBlocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
          await lockBlocker.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [convUtcLock]);

          lockReqPromise = utcApi
            .post(`/api/conversations/${convUtcLock}/schedule-proposals/${propUtcLock.messageId}/refresh-preview`, {
              expectedConfigHash: propUtcLock.candidate.configHash,
              includeAiSummary: true,
            })
            .then((res) => res);

          await waitForBlockedByPid(lockObserver, blockerPid);
          now = new Date(tFinish);
          await lockBlocker.query('COMMIT');

          const resUtcLock = await lockReqPromise;
          expect(resUtcLock.status, JSON.stringify(resUtcLock.body)).toBe(200);
          expect(resUtcLock.body.expiresAt).toBe('2026-12-20T08:15:01.000Z');
          expect(resUtcLock.body.metadata.expiresAt).toBe('2026-12-20T08:15:01.000Z');
          expect(resUtcLock.body.metadata.nextRuns).toEqual([
            '2026-12-21T08:00:00.000Z',
            '2026-12-22T08:00:00.000Z',
            '2026-12-23T08:00:00.000Z',
          ]);
        } finally {
          await lockBlocker.query('ROLLBACK').catch(() => undefined);
          if (lockReqPromise) await lockReqPromise.catch(() => undefined);
          lockBlocker.release();
          lockObserver.release();
        }

        // 3. Unexpired once proposal with 65s lead at t0 dropping to 59s lead during lock -> 409 SCHEDULE_IN_PAST, zero B
        const tOnce0 = new Date('2026-12-20T07:59:55.000Z');
        const tOnce59s = new Date('2026-12-20T08:00:01.000Z'); // 59s before 08:01:00Z
        now = new Date(tOnce0);
        const convOnce59 = await makeConversation(alice);
        const propOnce59 = await proposeV1(convOnce59, {
          timeZone: 'UTC',
          recurrence: { type: 'once', date: '2026-12-20', time: '08:01' },
          expiresAt: new Date('2026-12-20T08:10:00.000Z').toISOString(),
        });

        const onceBlocker = await db.pool.connect();
        const onceObserver = await db.pool.connect();
        let onceReqPromise: Promise<request.Response> | undefined;
        try {
          await onceBlocker.query('BEGIN');
          const blockerPid = (await onceBlocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
          await onceBlocker.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [convOnce59]);

          onceReqPromise = utcApi
            .post(`/api/conversations/${convOnce59}/schedule-proposals/${propOnce59.messageId}/refresh-preview`, {
              expectedConfigHash: propOnce59.candidate.configHash,
              includeAiSummary: true,
            })
            .then((res) => res);

          await waitForBlockedByPid(onceObserver, blockerPid);
          now = new Date(tOnce59s);
          await onceBlocker.query('COMMIT');

          const resOnce59 = await onceReqPromise;
          expect(resOnce59.status).toBe(409);
          expect(resOnce59.body.error?.code).toBe('SCHEDULE_IN_PAST');
          expect(await countProposalMessages(convOnce59)).toBe(1);
        } finally {
          await onceBlocker.query('ROLLBACK').catch(() => undefined);
          if (onceReqPromise) await onceReqPromise.catch(() => undefined);
          onceBlocker.release();
          onceObserver.release();
        }

        // 4. Proposal that BOTH expires (decisionAt === expiresAt) AND has once lead < 60s -> 409 STALE_PROPOSAL (not SCHEDULE_IN_PAST)
        now = new Date(tOnce0);
        const convBoth = await makeConversation(alice);
        const propBoth = await proposeV1(convBoth, {
          timeZone: 'UTC',
          recurrence: { type: 'once', date: '2026-12-20', time: '08:01' },
          expiresAt: tOnce59s.toISOString(),
        });

        const resBoth = await runWithDestinationResolve(
          () => {
            now = new Date(tOnce59s);
          },
          () =>
            utcApi.post(
              `/api/conversations/${convBoth}/schedule-proposals/${propBoth.messageId}/refresh-preview`,
              { expectedConfigHash: propBoth.candidate.configHash, includeAiSummary: true },
            ),
        );
        expect(resBoth.status).toBe(409);
        expect(resBoth.body.error?.code).toBe('STALE_PROPOSAL');
        expect(await countProposalMessages(convBoth)).toBe(1);

        // 5. Two concurrent refreshes that both expire while blocked on conversation lock -> both 409 STALE_PROPOSAL, zero B
        bindingResolver.resolveDestination = origResolveDestination;
        now = new Date(tStart);
        const convConcExp = await makeConversation(alice);
        const expConcMs = tStart.getTime() + 1_500;
        const propConcExp = await proposeV1(convConcExp, {
          timeZone: 'UTC',
          recurrence: { type: 'daily', time: '08:00' },
          expiresAt: new Date(expConcMs).toISOString(),
        });
        const concBlocker = await db.pool.connect();
        const concObserver = await db.pool.connect();
        let concPromises: Promise<[request.Response, request.Response]> | undefined;
        try {
          await concBlocker.query('BEGIN');
          const blockerPid = (await concBlocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
          await concBlocker.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [convConcExp]);

          const refreshUrl = `/api/conversations/${convConcExp}/schedule-proposals/${propConcExp.messageId}/refresh-preview`;
          concPromises = Promise.all([
            utcApi.post(refreshUrl, { expectedConfigHash: propConcExp.candidate.configHash, includeAiSummary: true, focus: 'One' }),
            utcApi.post(refreshUrl, { expectedConfigHash: propConcExp.candidate.configHash, includeAiSummary: true, focus: 'Two' }),
          ]);

          await waitForBlockedByPid(concObserver, blockerPid);
          now = new Date(expConcMs + 100);
          await concBlocker.query('COMMIT');

          const [r1, r2] = await concPromises;
          expect(r1.status).toBe(409);
          expect(r2.status).toBe(409);
          expect(r1.body.error?.code).toBe('STALE_PROPOSAL');
          expect(r2.body.error?.code).toBe('STALE_PROPOSAL');
          expect(await countProposalMessages(convConcExp)).toBe(1);
        } finally {
          await concBlocker.query('ROLLBACK').catch(() => undefined);
          if (concPromises) await concPromises.catch(() => undefined);
          concBlocker.release();
          concObserver.release();
        }
      } finally {
        bindingResolver.resolveDestination = origResolveDestination;
      }
    }, 20_000);
  });

  describe('direct service fallback clock and precedence (Task 4D P2-06.1)', () => {
    it('decisionClockFallback confirm: reads live system Date at write time when both clocks are omitted, enforcing strict < boundary', async () => {
      const svc = makeService();
      const t0 = new Date(NOW);
      now = new Date(t0);

      // Seed all PG fixtures before enabling fake Date timers
      const convExpired = await makeConversation(alice);
      const expMs1 = t0.getTime() + 1_500;
      const prop1 = await proposeV1(convExpired, { expiresAt: new Date(expMs1).toISOString() });

      const convExact = await makeConversation(alice);
      const expMs2 = t0.getTime() + 1_500;
      const prop2 = await proposeV1(convExact, { expiresAt: new Date(expMs2).toISOString() });

      const convValid = await makeConversation(alice);
      const expMs3 = t0.getTime() + 1_500;
      const prop3 = await proposeV1(convValid, { expiresAt: new Date(expMs3).toISOString() });

      const schedulesBefore1 = (await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convExpired])).rows[0]!.n;
      const statesBefore1 = (
        await db.pool.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
          [convExpired],
        )
      ).rows[0]!.n;
      const runsBefore = (await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schedule_runs')).rows[0]!.n;

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // 1. Live Date crosses expiresAt + 200ms during authority check while input.now stays at t0 -> STALE_PROPOSAL
        vi.setSystemTime(t0);
        await runWithDestinationResolve(
          () => {
            vi.setSystemTime(new Date(expMs1 + 200));
          },
          async () => {
            await expect(
              svc.confirmProposal({
                userId: alice.id,
                convId: convExpired,
                messageId: prop1.messageId,
                now: new Date(t0),
                approvalMode: 'auto_digest',
                expectedConfigHash: prop1.candidate.configHash,
              }),
            ).rejects.toMatchObject({ code: 'STALE_PROPOSAL' });
          },
        );
        expect((await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convExpired])).rows[0]!.n).toBe(schedulesBefore1);
        expect(
          (
            await db.pool.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
              [convExpired],
            )
          ).rows[0]!.n,
        ).toBe(statesBefore1);
        expect((await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schedule_runs')).rows[0]!.n).toBe(runsBefore);

        // 2. Exact equality boundary (live Date === expiresAt) -> STALE_PROPOSAL, 0 writes
        vi.setSystemTime(t0);
        await runWithDestinationResolve(
          () => {
            vi.setSystemTime(new Date(expMs2));
          },
          async () => {
            await expect(
              svc.confirmProposal({
                userId: alice.id,
                convId: convExact,
                messageId: prop2.messageId,
                now: new Date(t0),
                approvalMode: 'auto_digest',
                expectedConfigHash: prop2.candidate.configHash,
              }),
            ).rejects.toMatchObject({ code: 'STALE_PROPOSAL' });
          },
        );
        expect((await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convExact])).rows[0]!.n).toBe(0);
        expect(
          (
            await db.pool.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state'",
              [convExact],
            )
          ).rows[0]!.n,
        ).toBe(0);

        // 3. 1ms before expiry (live Date === expiresAt - 1) -> succeeds and stamps digest_approved_at from live Date
        vi.setSystemTime(t0);
        const confirmed = await runWithDestinationResolve(
          () => {
            vi.setSystemTime(new Date(expMs3 - 1));
          },
          () =>
            svc.confirmProposal({
              userId: alice.id,
              convId: convValid,
              messageId: prop3.messageId,
              now: new Date(t0),
              approvalMode: 'auto_digest',
              expectedConfigHash: prop3.candidate.configHash,
            }),
        );
        expect(confirmed.schedule.digest?.approvedAt).toBe(new Date(expMs3 - 1).toISOString());
        const saved = await snapshotSchedule(confirmed.schedule.id);
        expect(saved.digest_approved_at?.toISOString()).toBe(new Date(expMs3 - 1).toISOString());
      } finally {
        vi.useRealTimers();
      }
    }, 15_000);

    it('decisionClockFallback refresh: reads live system Date at write time when both clocks are omitted, enforcing strict < boundary', async () => {
      const svc = makeService();
      const t0 = new Date(NOW);
      now = new Date(t0);

      // Seed all PG fixtures before enabling fake Date timers
      const convExpired = await makeConversation(alice);
      const expMs1 = t0.getTime() + 1_500;
      const prop1 = await proposeV1(convExpired, { expiresAt: new Date(expMs1).toISOString() });

      const convExact = await makeConversation(alice);
      const expMs2 = t0.getTime() + 1_500;
      const prop2 = await proposeV1(convExact, { expiresAt: new Date(expMs2).toISOString() });

      const convValid = await makeConversation(alice);
      const expMs3 = t0.getTime() + 1_500;
      const prop3 = await proposeV1(convValid, { expiresAt: new Date(expMs3).toISOString() });

      const proposalsBefore1 = await countProposalMessages(convExpired);
      const proposalsBefore2 = await countProposalMessages(convExact);

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // 1. Live Date crosses expiresAt + 200ms during authority check while input.now stays at t0 -> STALE_PROPOSAL
        vi.setSystemTime(t0);
        await runWithDestinationResolve(
          () => {
            vi.setSystemTime(new Date(expMs1 + 200));
          },
          async () => {
            await expect(
              svc.refreshGenericDigestPreview({
                userId: alice.id,
                convId: convExpired,
                messageId: prop1.messageId,
                expectedConfigHash: prop1.candidate.configHash,
                includeAiSummary: false,
                now: new Date(t0),
              }),
            ).rejects.toMatchObject({ code: 'STALE_PROPOSAL' });
          },
        );
        expect(await countProposalMessages(convExpired)).toBe(proposalsBefore1);
        expect((await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convExpired])).rows[0]!.n).toBe(0);

        // 2. Exact equality boundary (live Date === expiresAt) -> STALE_PROPOSAL, only A remains
        vi.setSystemTime(t0);
        await runWithDestinationResolve(
          () => {
            vi.setSystemTime(new Date(expMs2));
          },
          async () => {
            await expect(
              svc.refreshGenericDigestPreview({
                userId: alice.id,
                convId: convExact,
                messageId: prop2.messageId,
                expectedConfigHash: prop2.candidate.configHash,
                includeAiSummary: false,
                now: new Date(t0),
              }),
            ).rejects.toMatchObject({ code: 'STALE_PROPOSAL' });
          },
        );
        expect(await countProposalMessages(convExact)).toBe(proposalsBefore2);

        // 3. 1ms before expiry (live Date === expiresAt - 1) -> succeeds and stamps B expiresAt from live Date
        vi.setSystemTime(t0);
        const expectedBExpiry = new Date(expMs3 - 1 + 15 * 60_000).toISOString();
        const refreshed = await runWithDestinationResolve(
          () => {
            vi.setSystemTime(new Date(expMs3 - 1));
          },
          () =>
            svc.refreshGenericDigestPreview({
              userId: alice.id,
              convId: convValid,
              messageId: prop3.messageId,
              expectedConfigHash: prop3.candidate.configHash,
              includeAiSummary: false,
              now: new Date(t0),
            }),
        );
        expect(refreshed.expiresAt).toBe(expectedBExpiry);
        expect(refreshed.metadata.expiresAt).toBe(expectedBExpiry);
        expect(await countProposalMessages(convValid)).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    }, 15_000);

    it('decisionClockFallback precedence: prefers input.clock over this.clock, and this.clock over system Date for both confirm and refresh', async () => {
      const t0 = new Date(NOW);
      now = new Date(t0);
      const expMs = t0.getTime() + 1_500;
      const expIso = new Date(expMs).toISOString();

      // Seed fixtures before fake Date timers
      const convConfirmInputWinsAllow = await makeConversation(alice);
      const propConfirmInputWinsAllow = await proposeV1(convConfirmInputWinsAllow, { expiresAt: expIso });
      const convConfirmInputWinsDeny = await makeConversation(alice);
      const propConfirmInputWinsDeny = await proposeV1(convConfirmInputWinsDeny, { expiresAt: expIso });
      const convConfirmSvcClockWins = await makeConversation(alice);
      const propConfirmSvcClockWins = await proposeV1(convConfirmSvcClockWins, { expiresAt: expIso });

      const convRefreshInputWinsAllow = await makeConversation(alice);
      const propRefreshInputWinsAllow = await proposeV1(convRefreshInputWinsAllow, { expiresAt: expIso });
      const convRefreshInputWinsDeny = await makeConversation(alice);
      const propRefreshInputWinsDeny = await proposeV1(convRefreshInputWinsDeny, { expiresAt: expIso });
      const convRefreshSvcClockWins = await makeConversation(alice);
      const propRefreshSvcClockWins = await proposeV1(convRefreshSvcClockWins, { expiresAt: expIso });

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // System Date far past expiry; service clock expired; input.clock valid -> input.clock wins
        vi.setSystemTime(new Date(expMs + 5_000));
        const svcExpiredClock = makeService({ clock: () => new Date(expMs + 500) });

        const confirmedAllow = await svcExpiredClock.confirmProposal({
          userId: alice.id,
          convId: convConfirmInputWinsAllow,
          messageId: propConfirmInputWinsAllow.messageId,
          now: new Date(t0),
          clock: () => new Date(expMs - 1),
          approvalMode: 'auto_digest',
          expectedConfigHash: propConfirmInputWinsAllow.candidate.configHash,
        });
        expect(confirmedAllow.schedule.digest?.approvedAt).toBe(new Date(expMs - 1).toISOString());

        const refreshedAllow = await svcExpiredClock.refreshGenericDigestPreview({
          userId: alice.id,
          convId: convRefreshInputWinsAllow,
          messageId: propRefreshInputWinsAllow.messageId,
          expectedConfigHash: propRefreshInputWinsAllow.candidate.configHash,
          includeAiSummary: false,
          now: new Date(t0),
          clock: () => new Date(expMs - 1),
        });
        expect(refreshedAllow.expiresAt).toBe(new Date(expMs - 1 + 15 * 60_000).toISOString());

        // Service clock valid; input.clock at exact expiry -> input.clock wins and rejects STALE_PROPOSAL
        const svcValidClock = makeService({ clock: () => new Date(expMs - 500) });
        await expect(
          svcValidClock.confirmProposal({
            userId: alice.id,
            convId: convConfirmInputWinsDeny,
            messageId: propConfirmInputWinsDeny.messageId,
            now: new Date(t0),
            clock: () => new Date(expMs),
            approvalMode: 'auto_digest',
            expectedConfigHash: propConfirmInputWinsDeny.candidate.configHash,
          }),
        ).rejects.toMatchObject({ code: 'STALE_PROPOSAL' });
        expect((await db.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convConfirmInputWinsDeny])).rows[0]!.n).toBe(0);

        await expect(
          svcValidClock.refreshGenericDigestPreview({
            userId: alice.id,
            convId: convRefreshInputWinsDeny,
            messageId: propRefreshInputWinsDeny.messageId,
            expectedConfigHash: propRefreshInputWinsDeny.candidate.configHash,
            includeAiSummary: false,
            now: new Date(t0),
            clock: () => new Date(expMs),
          }),
        ).rejects.toMatchObject({ code: 'STALE_PROPOSAL' });
        expect(await countProposalMessages(convRefreshInputWinsDeny)).toBe(1);

        // input.clock omitted; this.clock valid while system Date is past expiry -> this.clock wins over system Date
        const confirmedSvcWins = await svcValidClock.confirmProposal({
          userId: alice.id,
          convId: convConfirmSvcClockWins,
          messageId: propConfirmSvcClockWins.messageId,
          now: new Date(t0),
          approvalMode: 'auto_digest',
          expectedConfigHash: propConfirmSvcClockWins.candidate.configHash,
        });
        expect(confirmedSvcWins.schedule.digest?.approvedAt).toBe(new Date(expMs - 500).toISOString());

        const refreshedSvcWins = await svcValidClock.refreshGenericDigestPreview({
          userId: alice.id,
          convId: convRefreshSvcClockWins,
          messageId: propRefreshSvcClockWins.messageId,
          expectedConfigHash: propRefreshSvcClockWins.candidate.configHash,
          includeAiSummary: false,
          now: new Date(t0),
        });
        expect(refreshedSvcWins.expiresAt).toBe(new Date(expMs - 500 + 15 * 60_000).toISOString());
      } finally {
        vi.useRealTimers();
      }
    }, 15_000);
  });

  describe('P2-04: GENERIC_DIGEST_CREATE_ENABLED=off blocks only new V1 creation, keeps existing V1 manageable', () => {
    it('canCreateOrMaintainV1 allows existing digest schedules when createEnabled=false and blocks non-digest/null', () => {
      expect(canCreateOrMaintainV1(false, null)).toBe(false);
      expect(canCreateOrMaintainV1(false, 'plan')).toBe(false);
      expect(canCreateOrMaintainV1(false, 'slack_digest')).toBe(false);
      expect(canCreateOrMaintainV1(false, 'digest')).toBe(true);
      expect(canCreateOrMaintainV1(true, null)).toBe(true);
      expect(canCreateOrMaintainV1(true, 'plan')).toBe(true);
      expect(canCreateOrMaintainV1(true, 'digest')).toBe(true);
    });

    it('selectScheduleDigestCandidate allows editing existing V1 when flag is off, and fails closed without fallback when pluginRegistry is missing', async () => {
      const proposal: ScheduleResponse = {
        kind: 'schedule',
        action: 'update',
        name: 'Daily digest',
        request: 'Tóm tắt Trello và GitHub gửi lên Slack',
        recurrence: baseRecurrence,
        summary: 'Cập nhật lịch',
      };
      const existingDigestView = {
        id: randomUUID(),
        convId: randomUUID(),
        name: 'Daily digest',
        request: proposal.request!,
        recurrence: baseRecurrence,
        services: ['trello', 'github', 'slack'],
        status: 'active' as const,
        pauseReason: null,
        nextRunAt: new Date(now.getTime() + 3_600_000).toISOString(),
        nextRuns: [],
        lastRun: null,
        version: 1,
        kind: 'digest' as const,
        digestConfig: null,
      };

      let fallbackCalls = 0;
      const maintained = await selectScheduleDigestCandidate({
        genericDigestCreateEnabled: false,
        pluginRegistry: registry,
        genericDigestBindingResolver: bindingResolver,
        proposal,
        services: ['trello', 'github', 'slack'],
        uniqueServices: ['trello', 'github', 'slack'],
        recurrence: baseRecurrence,
        actor: { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
        trustedScope: { workspaceMode: 'personal', workspaceId: null },
        current: existingDigestView,
        timeZone: APP_TIME_ZONE,
        now,
        legacyFallback: async () => {
          fallbackCalls += 1;
          return { services: ['trello', 'github', 'slack'] };
        },
      });
      expect(fallbackCalls).toBe(0);
      expect(maintained.digestCandidate).toMatchObject({ kind: 'digest', canAutoDigest: true });

      // Missing pluginRegistry for existing V1 -> clear error, NEVER falls back to legacy
      const missingReg = await selectScheduleDigestCandidate({
        genericDigestCreateEnabled: false,
        pluginRegistry: undefined,
        genericDigestBindingResolver: bindingResolver,
        proposal,
        services: ['trello', 'github', 'slack'],
        uniqueServices: ['trello', 'github', 'slack'],
        recurrence: baseRecurrence,
        actor: { userId: alice.id, workspaceMode: 'personal', workspaceId: null },
        trustedScope: { workspaceMode: 'personal', workspaceId: null },
        current: existingDigestView,
        timeZone: APP_TIME_ZONE,
        now,
        legacyFallback: async () => {
          fallbackCalls += 1;
          return { services: ['trello', 'github', 'slack'] };
        },
      });
      expect(fallbackCalls).toBe(0);
      expect(missingReg.digestCandidate).toEqual({
        kind: 'digest',
        canAutoDigest: false,
        disabledReason: GENERIC_DIGEST_REGISTRY_UNAVAILABLE,
      });
    });

    it('allows edit -> refresh-preview -> confirm and pause -> reauthorize-preview -> confirm -> resume on existing V1 when flag is off, with same ID and 0 extra schedules', async () => {
      const convId = await makeConversation(alice);
      const { messageId: createMsgId, candidate: createCand } = await proposeV1(convId, {
        includeAiSummary: false,
      });

      // 1. Create while flag is ON
      const onSvc = makeService({ genericDigestCreateEnabled: true, clock: () => now });
      const created = await onSvc.confirmProposal({
        userId: alice.id,
        convId,
        messageId: createMsgId,
        now,
        approvalMode: 'auto_digest',
        expectedConfigHash: createCand.configHash,
      });
      const scheduleId = created.schedule.id;
      const originalHash = (created.schedule.digest as { config?: GenericDigestConfigV1 } | undefined)?.config?.configHash;
      expect(created.schedule.kind).toBe('digest');
      expect(originalHash).toBe(createCand.configHash);

      // 2. Re-instantiate service on the SAME PostgreSQL DB with flag OFF
      const offSvc = makeService({ genericDigestCreateEnabled: false, clock: () => now });

      // 3. Edit -> refresh-preview -> confirm (toggle AI summary & focus)
      const { messageId: editMsgId, candidate: editCand } = await proposeV1(convId, {
        action: 'update',
        scheduleId,
        baseVersion: created.schedule.version,
        includeAiSummary: false,
      });
      const refreshed = await offSvc.refreshGenericDigestPreview({
        userId: alice.id,
        convId,
        messageId: editMsgId,
        expectedConfigHash: editCand.configHash,
        includeAiSummary: true,
        focus: 'Ưu tiên thẻ quá hạn',
        now,
      });
      const refreshedCand = refreshed.metadata.digestCandidate as Extract<GenericDigestCandidate, { canAutoDigest: true }>;
      expect(refreshedCand.configHash).not.toBe(originalHash);

      const edited = await offSvc.confirmProposal({
        userId: alice.id,
        convId,
        messageId: refreshed.proposalMessageId,
        now,
        approvalMode: 'auto_digest',
        expectedConfigHash: refreshedCand.configHash,
      });
      expect(edited.schedule.id).toBe(scheduleId);
      expect(edited.schedule.kind).toBe('digest');
      expect((edited.schedule.digest as { config?: GenericDigestConfigV1 } | undefined)?.config?.configHash).toBe(refreshedCand.configHash);
      expect((edited.schedule.digest as { config?: GenericDigestConfigV1 } | undefined)?.config?.configHash).not.toBe(originalHash);
      expect(edited.schedule.version).toBe(created.schedule.version + 1);
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(1);

      // 4. Pause -> reauthorize-preview -> confirm -> resume
      const paused = await offSvc.setStatus({
        userId: alice.id,
        scheduleId,
        action: 'pause',
        version: edited.schedule.version,
        now,
      });
      expect(paused.schedule.status).toBe('paused');

      const reauth = await offSvc.createReauthorizePreview({
        userId: alice.id,
        scheduleId,
        now,
      });
      expect(reauth.candidate.canAutoDigest).toBe(true);
      const reauthHash = (reauth.candidate as Extract<GenericDigestCandidate, { canAutoDigest: true }>).configHash;

      const reauthed = await offSvc.confirmProposal({
        userId: alice.id,
        convId,
        messageId: reauth.proposalMessageId,
        now,
        approvalMode: 'auto_digest',
        expectedConfigHash: reauthHash,
      });
      expect(reauthed.schedule.id).toBe(scheduleId);
      expect(reauthed.schedule.kind).toBe('digest');

      const pausedAgain = await offSvc.setStatus({
        userId: alice.id,
        scheduleId,
        action: 'pause',
        version: reauthed.schedule.version,
        now,
      });
      expect(pausedAgain.schedule.status).toBe('paused');
      const resumed = await offSvc.setStatus({
        userId: alice.id,
        scheduleId,
        action: 'resume',
        version: pausedAgain.schedule.version,
        now,
      });
      expect(resumed.schedule.id).toBe(scheduleId);
      expect(resumed.schedule.status).toBe('active');
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(1);
    }, 15_000);

    it('rejects new V1 proposal created while ON, create disguised as update, plan->V1 upgrade, and missing pluginRegistry when flag is OFF', async () => {
      const offSvc = makeService({ genericDigestCreateEnabled: false, clock: () => now });

      // (a) Proposal created while flag was ON -> confirm rejected when OFF, 0 schedules created
      const convOn = await makeConversation(alice);
      const propOn = await proposeV1(convOn);
      await expect(
        offSvc.confirmProposal({
          userId: alice.id,
          convId: convOn,
          messageId: propOn.messageId,
          now,
          approvalMode: 'auto_digest',
          expectedConfigHash: propOn.candidate.configHash,
        }),
      ).rejects.toMatchObject({ code: 'DIGEST_NOT_ELIGIBLE' });
      await expect(
        offSvc.refreshGenericDigestPreview({
          userId: alice.id,
          convId: convOn,
          messageId: propOn.messageId,
          expectedConfigHash: propOn.candidate.configHash,
          includeAiSummary: true,
          now,
        }),
      ).rejects.toMatchObject({ code: 'DIGEST_NOT_ELIGIBLE' });
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convOn])).rows[0].n).toBe(0);

      // (b) Create disguised as update (action: 'update' with non-existent scheduleId) -> rejected, 0 schedules created
      const convDisguised = await makeConversation(alice);
      const propDisguised = await proposeV1(convDisguised, {
        action: 'update',
        scheduleId: randomUUID(),
        baseVersion: 1,
      });
      await expect(
        offSvc.confirmProposal({
          userId: alice.id,
          convId: convDisguised,
          messageId: propDisguised.messageId,
          now,
          approvalMode: 'auto_digest',
          expectedConfigHash: propDisguised.candidate.configHash,
        }),
      ).rejects.toMatchObject({ code: 'DIGEST_NOT_ELIGIBLE' });
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convDisguised])).rows[0].n).toBe(0);

      // (c) Upgrading an existing 'plan' schedule to V1 'digest' -> rejected, schedule stays 'plan'
      const convPlan = await makeConversation(alice);
      const planMsgId = (
        await new MessageRepo(db.pool).createMessage(convPlan, 'assistant', 'Lịch plan', {
          type: 'schedule_proposal',
          proposal: {
            kind: 'schedule',
            action: 'create',
            name: 'Plan schedule',
            request: 'Gửi báo cáo hàng ngày',
            recurrence: baseRecurrence,
            summary: 'Lịch plan',
          },
          scheduleId: null,
          baseVersion: null,
          services: ['trello', 'slack'],
          nextRuns: [],
          previous: null,
        } satisfies ScheduleProposalMetadata)
      ).id;
      const createdPlan = await offSvc.confirmProposal({
        userId: alice.id,
        convId: convPlan,
        messageId: planMsgId,
        now,
      });
      expect(createdPlan.schedule.kind).toBe('plan');

      const propUpgrade = await proposeV1(convPlan, {
        action: 'update',
        scheduleId: createdPlan.schedule.id,
        baseVersion: createdPlan.schedule.version,
      });
      await expect(
        offSvc.confirmProposal({
          userId: alice.id,
          convId: convPlan,
          messageId: propUpgrade.messageId,
          now,
          approvalMode: 'auto_digest',
          expectedConfigHash: propUpgrade.candidate.configHash,
        }),
      ).rejects.toMatchObject({ code: 'DIGEST_NOT_ELIGIBLE' });
      const planRowAfter = (
        await db.pool.query('SELECT kind, version FROM schedules WHERE id=$1', [createdPlan.schedule.id])
      ).rows[0];
      expect(planRowAfter).toEqual({ kind: 'plan', version: 1 });

      // (d) Missing pluginRegistry on an existing V1 schedule -> rejected cleanly with registry-unavailable reason
      const convV1 = await makeConversation(alice);
      const propV1 = await proposeV1(convV1);
      const onSvc = makeService({ genericDigestCreateEnabled: true, clock: () => now });
      const existingV1 = await onSvc.confirmProposal({
        userId: alice.id,
        convId: convV1,
        messageId: propV1.messageId,
        now,
        approvalMode: 'auto_digest',
        expectedConfigHash: propV1.candidate.configHash,
      });
      const editV1 = await proposeV1(convV1, {
        action: 'update',
        scheduleId: existingV1.schedule.id,
        baseVersion: existingV1.schedule.version,
      });
      const noRegistrySvc = new ScheduleService({
        pool: db.pool,
        timeZone: APP_TIME_ZONE,
        genericDigestCreateEnabled: false,
        clock: () => now,
      });
      await expect(
        noRegistrySvc.refreshGenericDigestPreview({
          userId: alice.id,
          convId: convV1,
          messageId: editV1.messageId,
          expectedConfigHash: editV1.candidate.configHash,
          includeAiSummary: true,
          now,
        }),
      ).rejects.toMatchObject({
        code: 'DIGEST_NOT_ELIGIBLE',
        message: GENERIC_DIGEST_REGISTRY_UNAVAILABLE,
      });
      await expect(
        noRegistrySvc.confirmProposal({
          userId: alice.id,
          convId: convV1,
          messageId: editV1.messageId,
          now,
          approvalMode: 'auto_digest',
          expectedConfigHash: editV1.candidate.configHash,
        }),
      ).rejects.toMatchObject({
        code: 'DIGEST_NOT_ELIGIBLE',
        message: GENERIC_DIGEST_REGISTRY_UNAVAILABLE,
      });
      await expect(
        noRegistrySvc.createReauthorizePreview({
          userId: alice.id,
          scheduleId: existingV1.schedule.id,
          now,
        }),
      ).rejects.toMatchObject({
        code: 'REAUTHORIZATION_NOT_READY',
        message: GENERIC_DIGEST_REGISTRY_UNAVAILABLE,
      });
    }, 15_000);

    it('F4 · P2-04: passes explicit purpose select vs verify, preserves pinned source params, and blocks target swaps on verify', async () => {
      const seenPurposes: Array<{ role: 'source' | 'destination'; purpose?: GenericDigestBindingPurpose }> = [];
      const srcPlugin: ServicePlugin = {
        id: 'github',
        kind: 'native',
        displayName: 'GitHub',
        description: 'GitHub source',
        ui: { category: 'dev', iconKey: 'github', connectMode: 'oauth2' },
        resolveRuntime: async () => ({
          pluginId: 'github',
          tools: [],
          bindings: {
            'native:github': {
              pluginId: 'github',
              bindingKey: 'native:github',
              credentialId: 'cred-gh-f4',
              identityVersion: 1,
              scopeHash: 'scope-gh-f4',
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        }),
        digestSource: {
          supportedWorkspaceModes: ['personal'],
          validateParams: (params) =>
            typeof params.repo === 'string' && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(params.repo)
              ? null
              : 'GitHub source requires explicit repo',
          readItems: async () => ({ items: [] }),
        },
      };
      const destPlugin: ServicePlugin = {
        id: 'slack',
        kind: 'native',
        displayName: 'Slack',
        description: 'Slack destination',
        ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
        resolveRuntime: async () => ({
          pluginId: 'slack',
          tools: [],
          bindings: {
            'native:slack': {
              pluginId: 'slack',
              bindingKey: 'native:slack',
              credentialId: 'cred-sl-f4',
              identityVersion: 1,
              scopeHash: 'scope-sl-f4',
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        }),
        digestDestination: {
          supportedWorkspaceModes: ['personal'],
          validateTarget: (target) =>
            typeof target.channelId === 'string' && /^C[A-Z0-9]+$/.test(target.channelId)
              ? null
              : 'Slack destination requires a non-empty channelId string.',
          deliver: async () => ({ externalId: 'ts-1' }),
        },
      };

      const plugins = [srcPlugin, destPlugin];

      // 1. Default createGenericDigestBindingResolver never auto-selects pilot repos/boards.
      const defaultResolver = createGenericDigestBindingResolver({
        destinationTargetResolvers: new Map([
          [
            'slack',
            async (ctx) => {
              seenPurposes.push({ role: 'destination', purpose: ctx.purpose });
              return { ok: true, target: { channelId: ctx.purpose === 'verify' ? 'C_OTHER' : 'C01234567' } };
            },
          ],
        ]),
      });

      const noAutoRepo = await resolveGenericDigestCandidate({
        userId: 'user-1',
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['github'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin GitHub vào #general',
        services: ['github', 'slack'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins,
        bindingResolver: defaultResolver,
        includeAiSummary: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(noAutoRepo).toEqual({
        kind: 'digest',
        canAutoDigest: false,
        disabledReason: 'GitHub source requires explicit repo',
      });

      // 2. When verify returns a different target than pinned, createGenericDigestBindingResolver fails closed.
      const approved = buildGenericDigestCandidate({
        config: {
          version: 1,
          workspaceMode: 'personal',
          workspaceId: null,
          sources: [
            {
              pluginId: 'github',
              binding: {
                pluginId: 'github',
                bindingKey: 'native:github',
                credentialId: 'cred-gh-f4',
                identityVersion: 1,
                scopeHash: 'scope-gh-f4',
              },
              params: { repo: 'acme/api' },
            },
          ],
          destination: {
            pluginId: 'slack',
            binding: {
              pluginId: 'slack',
              bindingKey: 'native:slack',
              credentialId: 'cred-sl-f4',
              identityVersion: 1,
              scopeHash: 'scope-sl-f4',
            },
            target: { channelId: 'C01234567' },
          },
          includeAiSummary: false,
        },
        recurrence: { type: 'daily', time: '08:00' },
        plugins,
        timeZone: APP_TIME_ZONE,
      });
      expect(approved.canAutoDigest).toBe(true);
      if (!approved.canAutoDigest) return;

      seenPurposes.length = 0;
      const swappedVerify = await verifyGenericDigestLiveAuthority({
        userId: 'user-1',
        workspaceMode: 'personal',
        workspaceId: null,
        config: approved.config,
        recurrence: { type: 'daily', time: '08:00' },
        request: 'Gửi bản tin GitHub vào #general',
        services: ['github', 'slack'],
        plugins,
        bindingResolver: defaultResolver,
      });
      expect(swappedVerify.ok).toBe(false);
      expect(seenPurposes).toEqual([{ role: 'destination', purpose: 'verify' }]);

      // 3. Verify explicit purpose propagation for select vs preserveParamsAndTarget=true (verify).
      const spyCalls: Array<{ role: 'source' | 'destination'; purpose?: GenericDigestBindingPurpose }> = [];
      const spyResolver: GenericDigestBindingResolver = {
        async resolveSource(ctx) {
          spyCalls.push({ role: 'source', purpose: ctx.purpose });
          return {
            ok: true,
            binding: approved.config.sources[0]!.binding,
            params: ctx.existingEntry?.params ?? { repo: 'acme/api' },
          };
        },
        async resolveDestination(ctx) {
          spyCalls.push({ role: 'destination', purpose: ctx.purpose });
          return {
            ok: true,
            binding: approved.config.destination.binding,
            target: ctx.existingDestination?.target ?? { channelId: 'C01234567' },
          };
        },
      };

      await resolveGenericDigestCandidate({
        userId: 'user-1',
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['github'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin GitHub vào #general',
        services: ['github', 'slack'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins,
        bindingResolver: spyResolver,
        includeAiSummary: false,
        preserveParamsAndTarget: false,
        timeZone: APP_TIME_ZONE,
      });
      expect(spyCalls).toEqual([
        { role: 'source', purpose: 'select' },
        { role: 'destination', purpose: 'select' },
      ]);

      spyCalls.length = 0;
      await resolveGenericDigestCandidate({
        userId: 'user-1',
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['github'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin GitHub vào #other',
        services: ['github', 'slack'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins,
        bindingResolver: spyResolver,
        existingConfig: approved.config,
        includeAiSummary: false,
        preserveParamsAndTarget: true,
        timeZone: APP_TIME_ZONE,
      });
      expect(spyCalls).toEqual([
        { role: 'source', purpose: 'verify' },
        { role: 'destination', purpose: 'verify' },
      ]);
    });
  });

  describe('F7 · P2-01: Telegram target resolver rejects unmatched explicit group names', () => {
    const tgPlugin: ServicePlugin = {
      id: 'telegram',
      kind: 'native',
      displayName: 'Telegram',
      description: 'Telegram destination',
      ui: { category: 'chat', iconKey: 'telegram', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestDestination: {
        supportedWorkspaceModes: ['personal'],
        validateTarget: (target) =>
          typeof target.chatId === 'string' && /^-?\d+$/.test(target.chatId)
            ? null
            : 'Invalid chatId',
        deliver: async () => ({ externalId: 'tg-1' }),
      },
    };
    const tgBinding: GenericConnectionBinding = {
      pluginId: 'telegram',
      bindingKey: 'native:telegram',
      credentialId: '00000000-0000-4000-8000-000000000707',
      identityVersion: 1,
      scopeHash: 'scope-tg-f7',
    };
    const makeResolver = (
      selectedChats: Array<{ chatId: string; title: string; type: 'private' | 'group' | 'supergroup' }> = [
        { chatId: '700001', title: 'Private', type: 'private' },
        { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' },
      ],
    ) =>
      createTelegramDigestTargetResolver({
        telegramConnection: async () => ({
          status: 'connected',
          selectedChats,
          connection: {
            credentialId: '00000000-0000-4000-8000-000000000707',
            telegramUserId: '700001',
            username: 'f7_unit',
            chatIds: selectedChats.map((c) => c.chatId),
          },
        }),
      });

    it('rejects unmatched explicit group names on select and edit, partial matches, source-name collisions, and conflicting ID+name', async () => {
      const resolver = makeResolver();
      const baseCtx = {
        userId: 'user-f7',
        workspaceMode: 'personal' as const,
        workspaceId: null,
        plugin: tgPlugin,
        binding: tgBinding,
        purpose: 'select' as const,
        services: ['trello', 'telegram'],
      };

      const rejectCases = [
        { label: 'unmatched group name', request: 'Gửi bản tin Trello vào nhóm Beta Finance mỗi sáng' },
        { label: 'partial substring match', request: 'Gửi bản tin Trello vào nhóm Alpha Ops EU mỗi sáng' },
        { label: 'source project name collision', request: 'Tổng hợp dự án Alpha Ops gửi vào nhóm Beta Finance' },
        { label: 'conflicting ID and name', request: 'Gửi bản tin Trello vào nhóm Beta Finance (-100888999000)' },
        {
          label: 'edit pinned Alpha Ops to unmatched Beta Finance',
          request: 'Đổi sang nhóm Beta Finance',
          existingDestination: { pluginId: 'telegram', binding: tgBinding, target: { chatId: '-100888999000' } },
        },
      ];

      for (const tc of rejectCases) {
        const res = await resolver({
          ...baseCtx,
          request: tc.request,
          ...(tc.existingDestination ? { existingDestination: tc.existingDestination } : {}),
        });
        expect(res.ok, `${tc.label}: ${JSON.stringify(res)}`).toBe(false);
      }

      // Valid quoted, matching ID+name, generic single-group cue, and edit time-only preserve pinned target
      const quoted = await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm “Alpha Ops” mỗi sáng' });
      expect(quoted).toEqual({ ok: true, target: { chatId: '-100888999000' } });

      const matchIdName = await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm Alpha Ops (-100888999000)' });
      expect(matchIdName).toEqual({ ok: true, target: { chatId: '-100888999000' } });

      const genericCue = await resolver({ ...baseCtx, request: 'Gửi bản tin Trello gửi vào nhóm Telegram' });
      expect(genericCue).toEqual({ ok: true, target: { chatId: '-100888999000' } });

      const editTimeOnly = await resolver({
        ...baseCtx,
        request: 'Đổi giờ gửi lúc 9h sáng',
        existingDestination: { pluginId: 'telegram', binding: tgBinding, target: { chatId: '-100888999000' } },
      });
      expect(editTimeOnly).toEqual({ ok: true, target: { chatId: '-100888999000' } });

      // purpose: 'verify' only checks exact pinned chatId regardless of request text
      const verifyOk = await resolver({
        ...baseCtx,
        purpose: 'verify',
        request: 'Gửi bản tin Trello vào nhóm Beta Finance mỗi sáng',
        existingDestination: { pluginId: 'telegram', binding: tgBinding, target: { chatId: '-100888999000' } },
      });
      expect(verifyOk).toEqual({ ok: true, target: { chatId: '-100888999000' } });
    });

    it('parses Telegram group intents accurately across quotes, connectors, Vietnamese names, numeric IDs, and ambiguity cues', () => {
      expect(parseTelegramGroupIntent('Đổi giờ gửi lúc 9h sáng')).toEqual({ kind: 'none' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello qua telegram của tôi mỗi sáng')).toEqual({ kind: 'none' });
      expect(parseTelegramGroupIntent('Gửi lịch nhóm hôm nay qua Telegram')).toEqual({ kind: 'none' });

      expect(parseTelegramGroupIntent('Gửi bản tin Trello gửi vào nhóm Telegram')).toEqual({ kind: 'generic' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm mỗi sáng')).toEqual({ kind: 'generic' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm -100888999000 mỗi sáng')).toEqual({ kind: 'generic' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm có chatId -100888999000')).toEqual({ kind: 'generic' });

      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Beta Finance mỗi sáng')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Đổi sang nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Tổng hợp dự án Alpha Ops gửi vào nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Alpha Ops EU mỗi sáng')).toEqual({ kind: 'named', title: 'Alpha Ops EU' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Alpha Ops (EU) mỗi sáng')).toEqual({ kind: 'named', title: 'Alpha Ops (EU)' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Ánh Sáng mỗi sáng')).toEqual({ kind: 'named', title: 'Ánh Sáng' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Đầu Tư mỗi sáng')).toEqual({ kind: 'named', title: 'Đầu Tư' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Ngân Hàng mỗi sáng')).toEqual({ kind: 'named', title: 'Ngân Hàng' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Tin Tức Mới mỗi sáng')).toEqual({ kind: 'named', title: 'Tin Tức Mới' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm có tên là Đội Sản Phẩm trên Telegram')).toEqual({ kind: 'named', title: 'Đội Sản Phẩm' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Telegram: "Alpha Ops" lúc 8h')).toEqual({ kind: 'named', title: 'Alpha Ops' });
      expect(parseTelegramGroupIntent('Gửi bản tin vào nhóm “Alpha Ops” mỗi sáng')).toEqual({ kind: 'named', title: 'Alpha Ops' });
      expect(parseTelegramGroupIntent("Gửi bản tin vào nhóm 'Alpha Ops' mỗi sáng")).toEqual({ kind: 'named', title: 'Alpha Ops' });
      expect(parseTelegramGroupIntent('Gửi bản tin vào nhóm ‘Alpha Ops’ mỗi sáng')).toEqual({ kind: 'named', title: 'Alpha Ops' });
      expect(parseTelegramGroupIntent('Gửi bản tin vào nhóm «Alpha Ops» mỗi sáng')).toEqual({ kind: 'named', title: 'Alpha Ops' });
      expect(parseTelegramGroupIntent('Gửi bản tin vào nhóm `Alpha Ops` mỗi sáng')).toEqual({ kind: 'named', title: 'Alpha Ops' });
      expect(parseTelegramGroupIntent('Gửi bản tin vào nhóm Alpha Ops (-100888999000)')).toEqual({ kind: 'named', title: 'Alpha Ops' });

      expect(parseTelegramGroupIntent('Gửi vào nhóm “Alpha Ops')).toEqual({ kind: 'ambiguous' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm ""')).toEqual({ kind: 'ambiguous' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm ???')).toEqual({ kind: 'ambiguous' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm tên gì đó...')).toEqual({ kind: 'ambiguous' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm Alpha và nhóm Beta')).toEqual({ kind: 'ambiguous' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm Alpha và sang nhóm Beta')).toEqual({ kind: 'ambiguous' });
      expect(parseTelegramGroupIntent('Gửi vào chat -100777888999 và nhóm Alpha Ops')).toEqual({ kind: 'ambiguous' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm [tên nhóm]')).toEqual({ kind: 'ambiguous' });

      // Review round 2 regression cases: leading ID + conflicting name, missing cues, punctuation/schedule bypasses, cutoff/quote hardening
      expect(parseTelegramGroupIntent('Gửi vào nhóm -100888999000 (Beta Finance)')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm -100888999000 tên Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm chatId -100888999000 (Beta Finance)')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm -100888999000 (Alpha Ops)')).toEqual({ kind: 'named', title: 'Alpha Ops' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm -100888999000 (mỗi sáng)')).toEqual({ kind: 'generic' });

      expect(parseTelegramGroupIntent('Gửi lên nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Gửi về nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Đổi nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Chuyển nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Đổi thành nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Gửi vào Telegram nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Gửi qua Telegram nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Đổi sang Telegram nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Gửi qua Telegram, nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello (nhóm Beta Finance)')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello (2026)')).toEqual({ kind: 'none' });

      expect(parseTelegramGroupIntent('Gửi vào nhóm; Beta Finance')).toEqual({ kind: 'ambiguous' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm, Beta Finance')).toEqual({ kind: 'ambiguous' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm. Beta Finance')).toEqual({ kind: 'ambiguous' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm mỗi sáng tên Beta Finance')).toEqual({ kind: 'ambiguous' });

      expect(parseTelegramGroupIntent('Gửi vào nhóm Alpha Ops Báo Cáo')).toEqual({ kind: 'named', title: 'Alpha Ops Báo Cáo' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm Alpha Ops (Daily)')).toEqual({ kind: 'named', title: 'Alpha Ops (Daily)' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm Alpha Ops 24h')).toEqual({ kind: 'named', title: 'Alpha Ops 24h' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm Alpha Ops, EU')).toEqual({ kind: 'named', title: 'Alpha Ops, EU' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm Alpha Ops. Finance')).toEqual({ kind: 'named', title: 'Alpha Ops. Finance' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm Alpha Ops Thứ 2')).toEqual({ kind: 'named', title: 'Alpha Ops Thứ 2' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm Báo Cáo Hàng Tuần')).toEqual({ kind: 'named', title: 'Báo Cáo Hàng Tuần' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm Alpha Lực Lượng')).toEqual({ kind: 'named', title: 'Alpha Lực Lượng' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm Telegram Ops')).toEqual({ kind: 'named', title: 'Telegram Ops' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm La Liga')).toEqual({ kind: 'named', title: 'La Liga' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm Tên Lửa')).toEqual({ kind: 'named', title: 'Tên Lửa' });
      expect(parseTelegramGroupIntent('Gửi vào nhóm "Alpha Ops" EU')).toEqual({ kind: 'ambiguous' });
      expect(parseTelegramGroupIntent('Gửi bản tin vào nhóm "Alpha Ops" (700001)')).toEqual({ kind: 'ambiguous' });
      expect(parseTelegramGroupIntent('Gửi bản tin vào nhóm Alpha Ops (700001)')).toEqual({ kind: 'named', title: 'Alpha Ops (700001)' });
      expect(parseTelegramGroupIntent('Gửi bản tin vào nhóm Alpha Ops (20260)')).toEqual({ kind: 'named', title: 'Alpha Ops (20260)' });
      expect(parseTelegramGroupIntent('Đổi sang tên nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Chuyển sang tên nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Cập nhật nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Sửa nhóm Beta Finance')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello(nhóm Beta Finance)')).toEqual({ kind: 'named', title: 'Beta Finance' });
      expect(parseTelegramGroupIntent("Gửi vào nhóm 'O'Reilly Ops' mỗi sáng")).toEqual({ kind: 'named', title: "O'Reilly Ops" });
      expect(parseTelegramGroupIntent('Gửi vào nhóm Anh Sang mỗi sáng')).toEqual({ kind: 'named', title: 'Anh Sang' });
    });

    it('rejects ambiguous, duplicate-title, private/group title collision, and Vietnamese diacritic-sensitive edge cases cleanly', async () => {
      const resolver = makeResolver([
        { chatId: '700001', title: 'Private', type: 'private' },
        { chatId: '-100888999000', title: 'Ánh Sáng', type: 'supergroup' },
        { chatId: '-100888999001', title: 'Đầu Tư', type: 'supergroup' },
      ]);
      const baseCtx = {
        userId: 'user-f7',
        workspaceMode: 'personal' as const,
        workspaceId: null,
        plugin: tgPlugin,
        binding: tgBinding,
        purpose: 'select' as const,
        services: ['trello', 'telegram'],
      };

      expect(await resolver({ ...baseCtx, request: 'Gửi bản tin vào nhóm Ánh Sáng mỗi sáng' })).toEqual({
        ok: true,
        target: { chatId: '-100888999000' },
      });
      expect(await resolver({ ...baseCtx, request: 'Gửi bản tin vào nhóm Anh Sang mỗi sáng' })).toEqual({
        ok: true,
        target: { chatId: '-100888999000' },
      });
      expect(await resolver({ ...baseCtx, request: 'Gửi bản tin vào nhóm Đầu Tư mỗi sáng' })).toEqual({
        ok: true,
        target: { chatId: '-100888999001' },
      });
      expect((await resolver({ ...baseCtx, request: 'Gửi bản tin vào nhóm “Ánh Sáng' })).ok).toBe(false);
      expect((await resolver({ ...baseCtx, request: 'Gửi bản tin vào nhóm ???' })).ok).toBe(false);
      expect((await resolver({ ...baseCtx, request: 'Gửi bản tin vào nhóm 700001' })).ok).toBe(false);

      const alphaResolver = makeResolver();
      expect((await alphaResolver({ ...baseCtx, request: 'Gửi bản tin vào nhóm Alpha Ops (700001)' })).ok).toBe(false);
      expect((await alphaResolver({ ...baseCtx, request: 'Gửi bản tin vào nhóm "Alpha Ops" (700001)' })).ok).toBe(false);
      expect((await alphaResolver({ ...baseCtx, request: 'Gửi bản tin vào nhóm Alpha Ops (20260)' })).ok).toBe(false);

      // Ambiguity when both Ánh Sáng and Anh Sang exist under folded comparison -> requires exact chatId
      const diacriticDupResolver = makeResolver([
        { chatId: '700001', title: 'Private', type: 'private' },
        { chatId: '-100888999000', title: 'Ánh Sáng', type: 'supergroup' },
        { chatId: '-100888999002', title: 'Anh Sang', type: 'supergroup' },
      ]);
      expect((await diacriticDupResolver({ ...baseCtx, request: 'Gửi bản tin vào nhóm Ánh Sáng mỗi sáng' })).ok).toBe(false);
      expect(await diacriticDupResolver({ ...baseCtx, request: 'Gửi bản tin vào chat -100888999000' })).toEqual({
        ok: true,
        target: { chatId: '-100888999000' },
      });

      // Explicit group ID + unique group title in selectedGroups succeeds even if private chat shares that title,
      // while name-only without ID still rejects due to verifiedChats collision.
      const privateCollisionResolver = makeResolver([
        { chatId: '700001', title: 'Alpha Ops', type: 'private' },
        { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' },
      ]);
      expect((await privateCollisionResolver({ ...baseCtx, request: 'Gửi bản tin vào nhóm Alpha Ops' })).ok).toBe(false);
      expect(
        await privateCollisionResolver({ ...baseCtx, request: 'Gửi bản tin vào nhóm Alpha Ops (-100888999000)' }),
      ).toEqual({
        ok: true,
        target: { chatId: '-100888999000' },
      });
    });
  });

  describe('F9 · P2: preserve full Telegram group names when parsing schedule suffixes', () => {
    const tgPlugin: ServicePlugin = {
      id: 'telegram',
      kind: 'native',
      displayName: 'Telegram',
      description: 'Telegram destination',
      ui: { category: 'chat', iconKey: 'telegram', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestDestination: {
        supportedWorkspaceModes: ['personal'],
        validateTarget: (target) =>
          typeof target.chatId === 'string' && /^-?\d+$/.test(target.chatId)
            ? null
            : 'Invalid chatId',
        deliver: async () => ({ externalId: 'tg-f9' }),
      },
    };
    const tgBinding: GenericConnectionBinding = {
      pluginId: 'telegram',
      bindingKey: 'native:telegram',
      credentialId: '00000000-0000-4000-8000-000000000909',
      identityVersion: 1,
      scopeHash: 'scope-tg-f9',
    };
    const makeResolver = (
      selectedChats: Array<{ chatId: string; title: string; type: 'private' | 'group' | 'supergroup' }>,
    ) =>
      createTelegramDigestTargetResolver({
        telegramConnection: async () => ({
          status: 'connected',
          selectedChats,
          connection: {
            credentialId: '00000000-0000-4000-8000-000000000909',
            telegramUserId: '700001',
            username: 'f9_unit',
            chatIds: selectedChats.map((c) => c.chatId),
          },
        }),
      });

    it('matches full titles with offset-safe normalization, validates full trailing suffixes, and flags ambiguous splits', () => {
      const bothTitles = ['Alpha Ops', 'Alpha Ops daily report'];
      expect(resolveNamedGroupIntent('Alpha Ops daily report mỗi sáng', bothTitles)).toEqual({
        kind: 'named',
        title: 'Alpha Ops daily report',
      });
      expect(resolveNamedGroupIntent('Alpha Ops daily report mỗi sáng', [...bothTitles].reverse())).toEqual({
        kind: 'named',
        title: 'Alpha Ops daily report',
      });
      expect(resolveNamedGroupIntent('“Alpha Ops daily report” lúc 8h', bothTitles)).toEqual({
        kind: 'named',
        title: 'Alpha Ops daily report',
      });
      expect(resolveNamedGroupIntent('Alpha Ops mỗi sáng', bothTitles)).toEqual({
        kind: 'named',
        title: 'Alpha Ops',
      });
      expect(resolveNamedGroupIntent('Alpha Ops daily report mỗi sáng', ['Alpha Ops'])).toEqual({
        kind: 'ambiguous',
      });
      expect(resolveNamedGroupIntent('Alpha Ops daily report (-100888999000)', bothTitles)).toEqual({
        kind: 'named',
        title: 'Alpha Ops daily report',
      });
      expect(resolveNamedGroupIntent('Alpha Ops mỗi sáng và Beta Finance mỗi tối', bothTitles)).toEqual({
        kind: 'ambiguous',
      });
      expect(resolveNamedGroupIntent('Alpha Ops mỗi sáng, trừ nhóm Alpha Ops', bothTitles)).toEqual({
        kind: 'ambiguous',
      });
      expect(resolveNamedGroupIntent('Alpha Ops daily', ['Alpha Ops', 'Alpha Ops daily'])).toEqual({
        kind: 'ambiguous',
      });
      expect(resolveNamedGroupIntent('Alpha Ops daily mỗi sáng', ['Alpha Ops', 'Alpha Ops daily'])).toEqual({
        kind: 'ambiguous',
      });
      expect(resolveNamedGroupIntent('Alpha Ops mỗi sáng', ['Alpha Ops', 'Alpha Ops mỗi sáng'])).toEqual({
        kind: 'ambiguous',
      });
      expect(resolveNamedGroupIntent('A\u0301nh   Sa\u0301ng   daily   report   mỗi sáng', ['Ánh Sáng', 'Ánh Sáng daily report'])).toEqual({
        kind: 'named',
        title: 'Ánh Sáng daily report',
      });
      expect(resolveNamedGroupIntent('Ánh Sáng mỗi sáng', ['Ánh Sáng', 'Anh Sang'])).toEqual({
        kind: 'ambiguous',
      });
      expect(resolveNamedGroupIntent('🚀 Alpha   Ops\u0301   mỗi sáng', ['🚀 Alpha Ops'])).toEqual({
        kind: 'named',
        title: '🚀 Alpha Ops',
      });
      expect(resolveNamedGroupIntent('Beta Finance mỗi sáng', ['Alpha Ops'])).toEqual({
        kind: 'named',
        title: 'Beta Finance',
      });

      // Public parseTelegramGroupIntent must not silently truncate unconsumed suffixes or exclusions
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Alpha Ops daily report mỗi sáng')).toEqual({
        kind: 'ambiguous',
      });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm “Alpha Ops daily report” lúc 8h')).toEqual({
        kind: 'named',
        title: 'Alpha Ops daily report',
      });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng')).toEqual({
        kind: 'named',
        title: 'Alpha Ops',
      });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng và Beta Finance mỗi tối')).toEqual({
        kind: 'ambiguous',
      });
      expect(parseTelegramGroupIntent('đến nhóm Alpha Ops mỗi sáng, trừ nhóm Alpha Ops')).toEqual({
        kind: 'ambiguous',
      });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Alpha Ops (-100888999000) mỗi sáng và Beta Finance mỗi tối')).toEqual({
        kind: 'ambiguous',
      });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm -100888999000 mỗi sáng, trừ Alpha Ops')).toEqual({
        kind: 'ambiguous',
      });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm -100888999000 (Alpha Ops) mỗi sáng, trừ Alpha Ops')).toEqual({
        kind: 'ambiguous',
      });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello (nhóm Alpha Ops),,')).toEqual({
        kind: 'ambiguous',
      });
      expect(parseTelegramGroupIntent('Gửi bản tin Trello vào nhóm Alpha Ops,,')).toEqual({
        kind: 'ambiguous',
      });
    });

    it('enforces full F9 matrix in resolver across both orders, create/edit, chatId trailing clauses, and verify', async () => {
      const baseCtx = {
        userId: 'user-f9',
        workspaceMode: 'personal' as const,
        workspaceId: null,
        plugin: tgPlugin,
        binding: tgBinding,
        purpose: 'select' as const,
        services: ['trello', 'telegram'],
      };
      const existingShort = { pluginId: 'telegram', binding: tgBinding, target: { chatId: '-100888999000' } };

      const shortFirst = [
        { chatId: '700001', title: 'Private', type: 'private' as const },
        { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
        { chatId: '-100997711222', title: 'Alpha Ops daily report', type: 'supergroup' as const },
      ];
      const longFirst = [shortFirst[0]!, shortFirst[2]!, shortFirst[1]!];

      for (const chats of [shortFirst, longFirst]) {
        const resolver = makeResolver(chats);
        expect(await resolver({ ...baseCtx, request: 'vào nhóm Alpha Ops daily report mỗi sáng' })).toEqual({
          ok: true,
          target: { chatId: '-100997711222' },
        });
        expect(await resolver({ ...baseCtx, request: 'vào nhóm Alpha Ops daily report mỗi sáng', existingDestination: existingShort })).toEqual({
          ok: true,
          target: { chatId: '-100997711222' },
        });
        expect(await resolver({ ...baseCtx, request: 'vào nhóm “Alpha Ops daily report” lúc 8h' })).toEqual({
          ok: true,
          target: { chatId: '-100997711222' },
        });
        expect(await resolver({ ...baseCtx, request: 'vào nhóm Alpha Ops mỗi sáng' })).toEqual({
          ok: true,
          target: { chatId: '-100888999000' },
        });
        expect(await resolver({ ...baseCtx, request: 'vào nhóm Alpha Ops daily report (-100997711222)' })).toEqual({
          ok: true,
          target: { chatId: '-100997711222' },
        });
        expect((await resolver({ ...baseCtx, request: 'vào nhóm Alpha Ops daily report (-100888999000)' })).ok).toBe(false);
        expect((await resolver({ ...baseCtx, request: 'vào nhóm Alpha Ops mỗi sáng và Beta Finance mỗi tối' })).ok).toBe(false);
        expect((await resolver({ ...baseCtx, request: 'đến nhóm Alpha Ops mỗi sáng, trừ nhóm Alpha Ops' })).ok).toBe(false);
        expect((await resolver({ ...baseCtx, request: 'vào chat -100888999000 mỗi sáng và Beta Finance mỗi tối' })).ok).toBe(false);
        expect((await resolver({ ...baseCtx, request: 'vào chat -100888999000 mỗi sáng, trừ Alpha Ops' })).ok).toBe(false);
        expect((await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào chat -100888999000abc mỗi sáng và Beta Finance mỗi tối' })).ok).toBe(false);
        expect((await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào chat id 700001abc mỗi sáng và Beta Finance mỗi tối' })).ok).toBe(false);
        expect((await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào chatId-100888999000' })).ok).toBe(false);
        expect(await resolver({ ...baseCtx, request: 'vào chat -100888999000 mỗi sáng' })).toEqual({
          ok: true,
          target: { chatId: '-100888999000' },
        });
        expect(await resolver({ ...baseCtx, request: 'Đổi giờ gửi lúc 9h sáng', existingDestination: existingShort })).toEqual({
          ok: true,
          target: { chatId: '-100888999000' },
        });
        expect(
          await resolver({
            ...baseCtx,
            purpose: 'verify',
            request: 'vào nhóm Alpha Ops daily report mỗi sáng',
            existingDestination: existingShort,
          }),
        ).toEqual({ ok: true, target: { chatId: '-100888999000' } });
      }

      const onlyShort = makeResolver([
        { chatId: '700001', title: 'Private', type: 'private' },
        { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' },
      ]);
      expect((await onlyShort({ ...baseCtx, request: 'vào nhóm Alpha Ops daily report mỗi sáng' })).ok).toBe(false);
      expect((await onlyShort({ ...baseCtx, request: 'vào nhóm Alpha Ops daily report mỗi sáng', existingDestination: existingShort })).ok).toBe(false);
      expect((await onlyShort({ ...baseCtx, request: 'vào nhóm Alpha Ops daily report (-100888999000)' })).ok).toBe(false);

      const prefixAmbig = makeResolver([
        { chatId: '700001', title: 'Private', type: 'private' },
        { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' },
        { chatId: '-100997722333', title: 'Alpha Ops daily', type: 'supergroup' },
      ]);
      expect((await prefixAmbig({ ...baseCtx, request: 'vào nhóm Alpha Ops daily' })).ok).toBe(false);
      expect((await prefixAmbig({ ...baseCtx, request: 'vào nhóm Alpha Ops daily mỗi sáng' })).ok).toBe(false);
      expect(await prefixAmbig({ ...baseCtx, request: 'vào nhóm “Alpha Ops daily”' })).toEqual({
        ok: true,
        target: { chatId: '-100997722333' },
      });

      const nfdResolver = makeResolver([
        { chatId: '700001', title: 'Private', type: 'private' },
        { chatId: '-100888999000', title: 'Ánh Sáng', type: 'supergroup' },
        { chatId: '-100997733444', title: 'Ánh Sáng daily report', type: 'supergroup' },
      ]);
      expect(await nfdResolver({ ...baseCtx, request: 'vào nhóm A\u0301nh   Sa\u0301ng   daily   report   mỗi sáng' })).toEqual({
        ok: true,
        target: { chatId: '-100997733444' },
      });
    });

    it('F10 · P2: rejects glued, malformed, and conflicting Telegram chatIds before any fallback while keeping valid controls', async () => {
      const baseCtx = {
        userId: 'user-f10',
        workspaceMode: 'personal' as const,
        workspaceId: null,
        plugin: tgPlugin,
        binding: tgBinding,
        purpose: 'select' as const,
        services: ['trello', 'telegram'],
      };
      const existingA = { pluginId: 'telegram', binding: tgBinding, target: { chatId: '-100888999000' } };
      const existingB = { pluginId: 'telegram', binding: tgBinding, target: { chatId: '-100997711222' } };

      const shortFirst = [
        { chatId: '700001', title: 'Private', type: 'private' as const },
        { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
        { chatId: '-100997711222', title: 'Alpha Ops daily report', type: 'supergroup' as const },
      ];
      const longFirst = [shortFirst[0]!, shortFirst[2]!, shortFirst[1]!];

      // Valid controls pass before and after the fix
      for (const [label, chats] of [
        ['A-B', shortFirst],
        ['B-A', longFirst],
      ] as const) {
        const resolver = makeResolver(chats);

        expect(await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm Alpha Ops (-100888999000)' }), `${label} A suffix id`).toEqual({
          ok: true,
          target: { chatId: '-100888999000' },
        });
        expect(await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm -100888999000 (Alpha Ops)' }), `${label} A leading id`).toEqual({
          ok: true,
          target: { chatId: '-100888999000' },
        });
        expect(await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report mỗi sáng' }), `${label} B name`).toEqual({
          ok: true,
          target: { chatId: '-100997711222' },
        });
        expect(await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm Alpha Ops daily report (-100997711222)' }), `${label} B suffix id`).toEqual({
          ok: true,
          target: { chatId: '-100997711222' },
        });
        expect(await resolver({ ...baseCtx, request: 'Tổng hợp thẻ OPS-12345 vào nhóm Alpha Ops mỗi sáng' }), `${label} ticket code outside cue`).toEqual({
          ok: true,
          target: { chatId: '-100888999000' },
        });
        expect(await resolver({ ...baseCtx, request: 'Đổi giờ gửi lúc 9h sáng', existingDestination: existingB }), `${label} edit time keeps B`).toEqual({
          ok: true,
          target: { chatId: '-100997711222' },
        });
        expect(
          await resolver({
            ...baseCtx,
            purpose: 'verify',
            request: 'Gửi bản tin Trello vào nhóm Alpha Ops-100997711222 mỗi sáng',
            existingDestination: existingA,
          }),
          `${label} verify ignores request text`,
        ).toEqual({ ok: true, target: { chatId: '-100888999000' } });
      }

      // Malformed / glued / conflicting requests must fail with ok === false
      const blockedRequests = [
        'Gửi bản tin Trello vào nhóm Alpha Ops-100997711222',
        'Gửi bản tin Trello vào nhóm Alpha Ops-100997711222 mỗi sáng',
        'Gửi bản tin Trello vào nhóm Alpha Ops-100888999000 mỗi sáng',
        'Gửi bản tin Trello vào nhóm Alpha Ops daily report-100888999000',
        'Gửi bản tin Trello vào nhóm Alpha Ops daily report-100888999000 mỗi sáng',
        'Gửi bản tin Trello vào nhóm Alpha Ops -100997711222',
        'Gửi bản tin Trello vào nhóm Alpha Ops (-100997711222)',
        'Gửi bản tin Trello vào -100997711222abc mỗi sáng',
        'Gửi bản tin Trello vào chatId-100888999000',
        'Gửi bản tin Trello vào chat -100888999000abc',
        'Gửi bản tin Trello vào nhóm Alpha Ops (-100997711222abc)',
        'Gửi bản tin Trello vào nhóm -100888999000abc (Alpha Ops)',
        'Gửi bản tin Trello vào nhóm Alpha Ops--100888999000',
        'Gửi bản tin Trello vào nhóm Alpha Ops-100888999000-extra',
        'Gửi bản tin Trello vào -100997711222é mỗi sáng',
      ];

      for (const [label, chats] of [
        ['A-B', shortFirst],
        ['B-A', longFirst],
      ] as const) {
        const resolver = makeResolver(chats);
        for (const reqText of blockedRequests) {
          const createRes = await resolver({ ...baseCtx, request: reqText });
          expect(createRes, `${label} create: ${reqText}`).toMatchObject({ ok: false });
          const editRes = await resolver({ ...baseCtx, request: reqText, existingDestination: existingA });
          expect(editRes, `${label} edit pinned A: ${reqText}`).toMatchObject({ ok: false });
        }
      }

      // Single-group fallback check: malformed IDs must NOT fall back to the sole allowed group A or existing A
      const onlyA = makeResolver([{ chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' }]);
      for (const reqText of [
        'Gửi bản tin Trello vào -100997711222abc mỗi sáng',
        'Gửi bản tin Trello vào chatId-100888999000',
        'Gửi bản tin Trello vào chat -100888999000abc',
        'Gửi bản tin Trello vào nhóm Alpha Ops-100997711222 mỗi sáng',
        'Gửi bản tin Trello vào nhóm Alpha Ops-100997711222',
        'Gửi bản tin Trello vào nhóm Alpha Ops-100888999000 mỗi sáng',
      ]) {
        const createRes = await onlyA({ ...baseCtx, request: reqText });
        expect(createRes, `onlyA create: ${reqText}`).toMatchObject({ ok: false });
        const editRes = await onlyA({ ...baseCtx, request: reqText, existingDestination: existingA });
        expect(editRes, `onlyA edit pinned A: ${reqText}`).toMatchObject({ ok: false });
      }
      expect(await onlyA({ ...baseCtx, request: 'Tổng hợp thẻ OPS-12345 vào nhóm Alpha Ops mỗi sáng' })).toEqual({
        ok: true,
        target: { chatId: '-100888999000' },
      });
      expect(await onlyA({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng' })).toEqual({
        ok: true,
        target: { chatId: '-100888999000' },
      });
      expect(await onlyA({ ...baseCtx, request: 'Gửi bản tin Trello vào chatId: -100888999000' })).toEqual({
        ok: true,
        target: { chatId: '-100888999000' },
      });
      expect(await onlyA({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm "Alpha Ops" (-100888999000)' })).toEqual({
        ok: true,
        target: { chatId: '-100888999000' },
      });

      // Valid labeled positive private ID still works; malformed positive labeled ID fails
      const privateAndA = makeResolver([
        { chatId: '700001', title: 'Private', type: 'private' },
        { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' },
      ]);
      expect(await privateAndA({ ...baseCtx, request: 'Gửi bản tin Trello vào chatId: 700001' })).toEqual({
        ok: true,
        target: { chatId: '700001' },
      });
      expect(await privateAndA({ ...baseCtx, request: 'Gửi bản tin Trello vào chatId 700001abc' })).toMatchObject({
        ok: false,
      });
      expect(await onlyA({ ...baseCtx, request: 'Gửi bản tin Trello vào --100888999000' })).toMatchObject({
        ok: false,
      });

      // Fix Round 1 (I1): multi-hyphen labeled IDs must fail closed before fallback
      for (const reqText of [
        'Gửi bản tin Trello vào chatId: --100888999000',
        'Gửi bản tin Trello vào chatId--100888999000',
        'Gửi bản tin Trello vào chat --100888999000',
        'Gửi bản tin Trello vào chatId: --700001',
      ]) {
        expect(await onlyA({ ...baseCtx, request: reqText }), `onlyA create: ${reqText}`).toMatchObject({
          ok: false,
        });
        expect(
          await onlyA({ ...baseCtx, request: reqText, existingDestination: existingA }),
          `onlyA edit pinned A: ${reqText}`,
        ).toMatchObject({ ok: false });
      }

      // Fix Round 1 (I2): trailing non-NFC-composable combining mark after digit must fail closed
      for (const reqText of [
        'Gửi bản tin Trello vào -100997711222\u0301',
        'Gửi bản tin Trello vào -100997711222\u0301 mỗi sáng',
      ]) {
        expect(await onlyA({ ...baseCtx, request: reqText }), `onlyA create combining: ${reqText}`).toMatchObject({
          ok: false,
        });
        expect(
          await onlyA({ ...baseCtx, request: reqText, existingDestination: existingA }),
          `onlyA edit combining: ${reqText}`,
        ).toMatchObject({ ok: false });
      }

      // Trailing source clause containing OPS-12345 stays outside the F10 invalid-chatId scan
      // and is rejected by F9's strict trailing-suffix ambiguity rule instead (I3: Unicode `thẻ`).
      for (const reqText of [
        'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng, tổng hợp thẻ OPS-12345',
        'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng, thẻ OPS-12345',
        'Gửi bản tin Trello vào nhóm Alpha Ops mỗi sáng, với thẻ OPS-12345',
      ]) {
        const trailingSourceClause = await onlyA({ ...baseCtx, request: reqText });
        expect(trailingSourceClause.ok, reqText).toBe(false);
        if (!trailingSourceClause.ok) {
          expect(trailingSourceClause.reason, reqText).not.toContain('chatId Telegram không hợp lệ');
          expect(trailingSourceClause.reason, reqText).toContain('chưa rõ ràng');
        }
      }
      expect(
        resolveNamedGroupIntent('Alpha Ops-100997711222 mỗi sáng', ['Alpha Ops', 'Alpha Ops daily report']),
      ).not.toEqual({ kind: 'named', title: 'Alpha Ops' });
    });

    describe('Telegram destination parsing', () => {
      const alpha = { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const };
      const beta = { chatId: '-100997711222', title: 'Alpha Ops daily report', type: 'supergroup' as const };
      const coded = { chatId: '-100222333444', title: 'OPS-12345', type: 'supergroup' as const };
      const ctx = {
        userId: 'user-f12-f13', workspaceMode: 'personal' as const, workspaceId: null,
        plugin: tgPlugin, binding: tgBinding, purpose: 'select' as const, services: ['trello', 'telegram'],
      };
      const existingDestination = { pluginId: 'telegram', binding: tgBinding, target: { chatId: alpha.chatId } };

      const privateChat = { chatId: '700001', title: 'Private', type: 'private' as const };

      it.each(['chatId', 'chat id', 'chat_id', 'CHAT_ID'])('F14 resolves %s consistently on create and edit', async (label) => {
        const resolve = makeResolver([alpha, privateChat, coded]);
        const onlyAlpha = makeResolver([alpha]);
        for (const existing of [undefined, existingDestination]) {
          const input = { ...ctx, existingDestination: existing };
          for (const [tail, chatId] of [
            [label + ': 700001', privateChat.chatId],
            [label + ' -100222333444', coded.chatId],
            ['nhóm ' + label + ': -100222333444 (“OPS-12345”)', coded.chatId],
            ['nhóm “OPS-12345” (' + label + ': -100222333444)', coded.chatId],
            ['nhóm Alpha Ops ' + label + ': -100888999000', alpha.chatId],
          ] as const) {
            expect(await resolve({ ...input, request: 'Gửi bản tin vào ' + tail + ' mỗi sáng' }), tail)
              .toEqual({ ok: true, target: { chatId } });
          }
          for (const value of ['700001', 'abc', '-100 222 333 444', '', '-1234', '700001abc']) {
            const request = 'Gửi bản tin vào ' + label + ': ' + value;
            expect(await onlyAlpha({ ...input, request }), request).toMatchObject({ ok: false });
          }
          for (const tail of [
            'nhóm “OPS-12345” (' + label + ': -100888999000)',
            label + ': 700001 và chatId: -100888999000',
            label + ': abc, chatId: -100888999000',
          ]) {
            expect(await resolve({ ...input, request: 'Gửi vào ' + tail }), tail).toMatchObject({ ok: false });
          }
        }
      });

      it.each(['lượt chat 24h qua', 'chat 7 ngày qua', 'chat 30 phút gần nhất'])(
        'F15 keeps the source window in “%s” separate from the destination',
        async (source) => {
          const resolve = makeResolver([alpha, privateChat]);
          const request = 'Tổng hợp ' + source + ' vào nhóm Alpha Ops mỗi sáng';
          expect(await resolve({ ...ctx, request })).toEqual({ ok: true, target: { chatId: alpha.chatId } });
          const edit = 'Tổng hợp ' + source + ' vào chat_id: 700001 mỗi sáng';
          expect(await resolve({ ...ctx, request: edit, existingDestination }))
            .toEqual({ ok: true, target: { chatId: privateChat.chatId } });
        },
      );

      it.each([
        'chat 1234', 'Telegram chat 1234', 'chat １２３４５', 'chat 7000 01',
        'Gửi bản tin vào Telegram: chat 1234 mỗi sáng', 'Gửi bản tin vào (chat 1234) mỗi sáng',
        'Đích nhận là chat 700 001',
      ])(
        'F15 refuses incomplete standalone requests like %s instead of using the pinned group',
        async (request) => {
          const onlyAlpha = makeResolver([alpha]);
          expect(await onlyAlpha({ ...ctx, request, existingDestination })).toMatchObject({ ok: false });
        },
      );

      it.each(['chat_id', 'chatId', 'chat id', 'chat'])('F15 does not use a source %s as a destination', async (label) => {
        const resolve = makeResolver([alpha, privateChat]);
        const request = 'Tổng hợp tin nhắn từ ' + label + ': 700001 mỗi sáng';
        expect(await resolve({ ...ctx, request, existingDestination })).toMatchObject({ ok: false });
      });

      it('F15 keeps personal chat requests and rejects ambiguous or incomplete destinations', async () => {
        const resolve = makeResolver([alpha, privateChat]);
        const onlyAlpha = makeResolver([alpha]);
        for (const request of [
          'Gửi vào chat riêng mỗi sáng', 'Gửi vào chat cá nhân lúc 8h',
          'Gửi vào chat riêng của tôi mỗi sáng', 'Gửi vào chat cá nhân Telegram mỗi sáng',
          'Gửi vào chat riêng cho tôi', 'Tổng hợp chat 7 ngày qua vào chat cá  nhân mỗi sáng',
        ]) {
          expect(await resolve({ ...ctx, request, existingDestination })).toEqual({
            ok: true, target: { chatId: privateChat.chatId },
          });
          expect(await onlyAlpha({ ...ctx, request, existingDestination }), request).toMatchObject({ ok: false });
        }
        for (const request of [
          'Tổng hợp tin nhắn từ cuộc trò chuyện có chat_id: 700001 mỗi sáng',
          'Tổng hợp tin nhắn từ chat Telegram có chat_id: 700001 mỗi sáng',
          'Gửi vào Telegram: chat 24h qua', 'Gửi vào (chat 7 ngày qua)',
          'Tổng hợp từ chat_id: -100888999000 mỗi sáng', 'Tổng hợp từ Telegram chatId: 700001 mỗi sáng',
        ]) {
          expect(await resolve({ ...ctx, request, existingDestination }), request).toMatchObject({ ok: false });
        }
      });

      it('F15 validates bare chat in destination position and keeps quoted labels literal', async () => {
        const onlyAlpha = makeResolver([alpha]);
        for (const label of ['chat abc', 'chat 24h', 'chat 7 ngày', 'chat -1234', 'chat_id: abc']) {
          expect(await onlyAlpha({ ...ctx, request: 'Gửi bản tin vào ' + label }), label).toMatchObject({ ok: false });
        }
        const resolve = makeResolver([alpha, privateChat, { ...coded, title: 'chat_id: 700001' }]);
        expect(await resolve({ ...ctx, request: 'Gửi vào nhóm “chat_id: 700001”' }))
          .toEqual({ ok: true, target: { chatId: coded.chatId } });
        expect(await resolve({ ...ctx, request: 'Gửi vào chat 700001' }))
          .toEqual({ ok: true, target: { chatId: privateChat.chatId } });
      });

      it.each([
        'chatId: -100 997 711 222 mỗi sáng', 'chatId: -1234', 'chatId: abc', 'chat ID:',
        'chatId: -100997711222abc', 'chatId-100888999000', 'chatId: --700001',
        'chatId12345', 'chat ID12345', 'chatId１２３４５',
        'chat -', 'chat -abc', 'chat +700001', 'chat １２３４５',
        'chatId: abc, chatId: -100888999000', 'chatId: -100888999000, chatId: abc',
        'chatId: -100888999000 222 mỗi sáng', '-1234 mỗi sáng', 'chat -1234 mỗi sáng',
      ])('F12 rejects %s before fallback', async (tail) => {
        for (const chats of [[alpha], [alpha, beta]]) {
          const resolve = makeResolver(chats);
          for (const existing of [undefined, existingDestination]) {
            expect(await resolve({
              ...ctx, request: 'Gửi bản tin Trello vào ' + tail, existingDestination: existing,
            })).toMatchObject({ ok: false });
          }
        }
      });

      it.each([
        'nhóm “OPS-12345” mỗi sáng',
        'nhóm "OPS-12345" (-100222333444) mỗi sáng',
        'nhóm -100222333444 (“OPS-12345”) mỗi sáng',
        'nhóm “OPS-12345” chatId: -100222333444',
      ])('F13 selects verified quoted title %s', async (tail) => {
        for (const chats of [[alpha, coded], [coded, alpha]]) {
          const resolve = makeResolver(chats);
          for (const existing of [undefined, existingDestination]) {
            expect(await resolve({
              ...ctx, request: 'Gửi bản tin Trello vào ' + tail, existingDestination: existing,
            })).toEqual({ ok: true, target: { chatId: coded.chatId } });
          }
        }
      });

      it('F13 rejects invalid IDs outside quotes and unverified or ambiguous names', async () => {
        const resolve = makeResolver([alpha, coded]);
        for (const tail of [
          'nhóm “OPS-12345” (-100888999000)', 'nhóm “OPS-12345” chatId: abc',
          'nhóm “OPS-12345', 'nhóm “OPS-12345” mỗi sáng và Beta Finance mỗi tối',
          'nhóm Alpha Ops-100997711222',
        ]) {
          expect(await resolve({ ...ctx, request: 'vào ' + tail, existingDestination })).toMatchObject({ ok: false });
        }
        for (const chats of [[alpha], [alpha, coded, { ...coded, chatId: '-100333444555' }]]) {
          expect(await makeResolver(chats)({ ...ctx, request: 'vào nhóm “OPS-12345”' })).toMatchObject({ ok: false });
        }
      });

      it('F13 treats an ID-like quoted name as a name and checks the external ID', async () => {
        const numbered = { ...coded, title: 'chatId: -100888999000' };
        const resolve = makeResolver([alpha, numbered]);
        expect(await resolve({ ...ctx, request: 'vào nhóm “chatId: -100888999000”' })).toEqual({
          ok: true, target: { chatId: numbered.chatId },
        });
        expect(await resolve({ ...ctx, request: 'vào nhóm “chatId: -100888999000” (-100888999000)' }))
          .toMatchObject({ ok: false });
      });
    });

    describe('F11 · P2: require explicit Telegram group names for ambiguous placeholders', () => {
      const placeholderCases: ReadonlyArray<{
        groupTitle: string;
        chatId: string;
        unquotedInput: string;
        quotedInput: string;
      }> = [
        { groupTitle: 'Bất kỳ', chatId: '-100111111111', unquotedInput: 'bất kỳ', quotedInput: '“Bất kỳ”' },
        { groupTitle: 'Bất kỳ', chatId: '-100111111111', unquotedInput: 'BAT   KY', quotedInput: '“Bất kỳ”' },
        { groupTitle: 'Nào đó', chatId: '-100111111112', unquotedInput: 'Nào đó', quotedInput: '“Nào đó”' },
        { groupTitle: 'Nào đó', chatId: '-100111111112', unquotedInput: 'nao   do', quotedInput: '“Nào đó”' },
        { groupTitle: 'TBD', chatId: '-100111111113', unquotedInput: 'TBD', quotedInput: '“TBD”' },
        { groupTitle: 'Any', chatId: '-100111111114', unquotedInput: 'Any', quotedInput: '“Any”' },
        { groupTitle: 'Unknown', chatId: '-100111111115', unquotedInput: 'Unknown', quotedInput: '“Unknown”' },
      ];

      const makeF11Resolver = (
        selectedChats: Array<{ chatId: string; title: string; type: 'private' | 'group' | 'supergroup' }>,
        unavailableChatIds: string[] = [],
      ) =>
        createTelegramDigestTargetResolver({
          telegramConnection: async () => ({
            status: 'connected',
            selectedChats,
            ...(unavailableChatIds.length > 0 ? { unavailableChatIds } : {}),
            connection: {
              credentialId: '00000000-0000-4000-8000-000000000909',
              telegramUserId: '700001',
              username: 'f11_unit',
              chatIds: selectedChats.map((c) => c.chatId),
            },
          }),
        });

      const baseCtx = {
        userId: 'user-f11',
        workspaceMode: 'personal' as const,
        workspaceId: null,
        plugin: tgPlugin,
        binding: tgBinding,
        purpose: 'select' as const,
        services: ['trello', 'telegram'],
      };
      const existingA = { pluginId: 'telegram', binding: tgBinding, target: { chatId: '-100888999000' } };

      it.each(placeholderCases)(
        'treats unquoted "$unquotedInput" matching real group "$groupTitle" as ambiguous while allowing quoted "$quotedInput"',
        async ({ groupTitle, chatId, unquotedInput, quotedInput }) => {
          // Single-group intent and resolver checks
          expect(resolveNamedGroupIntent(`${unquotedInput} mỗi sáng`, [groupTitle])).toEqual({
            kind: 'ambiguous',
          });
          expect(resolveNamedGroupIntent(`${quotedInput} mỗi sáng`, [groupTitle])).toEqual({
            kind: 'named',
            title: groupTitle,
          });

          const onlyPlaceholder = makeF11Resolver([
            { chatId, title: groupTitle, type: 'supergroup' },
          ]);
          expect(
            await onlyPlaceholder({
              ...baseCtx,
              request: `Gửi bản tin Trello vào nhóm ${unquotedInput} mỗi sáng`,
            }),
          ).toMatchObject({ ok: false });
          expect(
            await onlyPlaceholder({
              ...baseCtx,
              request: `Gửi bản tin Trello vào nhóm ${unquotedInput}`,
            }),
          ).toMatchObject({ ok: false });
          expect(
            await onlyPlaceholder({
              ...baseCtx,
              request: `Gửi bản tin Trello vào nhóm ${quotedInput} mỗi sáng`,
            }),
          ).toEqual({ ok: true, target: { chatId } });
          expect(
            await onlyPlaceholder({
              ...baseCtx,
              request: `Gửi bản tin Trello vào nhóm ${chatId}`,
            }),
          ).toEqual({ ok: true, target: { chatId } });

          // Multi-group alongside A and B (both list orders)
          const chats = [
            { chatId: '700001', title: 'Private', type: 'private' as const },
            { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
            { chatId: '-100997711222', title: 'Alpha Ops daily report', type: 'supergroup' as const },
            { chatId, title: groupTitle, type: 'supergroup' as const },
          ];
          const reversedChats = [chats[0]!, chats[3]!, chats[2]!, chats[1]!];

          for (const ordered of [chats, reversedChats]) {
            const resolver = makeF11Resolver(ordered);
            expect(
              resolveNamedGroupIntent(
                `${unquotedInput} mỗi sáng`,
                ordered.filter((c) => c.chatId.startsWith('-')).map((c) => c.title),
              ),
            ).toEqual({ kind: 'ambiguous' });
            expect(
              await resolver({
                ...baseCtx,
                request: `Gửi bản tin Trello vào nhóm ${unquotedInput} mỗi sáng`,
              }),
            ).toMatchObject({ ok: false });
            expect(
              await resolver({
                ...baseCtx,
                request: `Gửi bản tin Trello vào nhóm ${unquotedInput} mỗi sáng`,
                existingDestination: existingA,
              }),
            ).toMatchObject({ ok: false });
            expect(
              await resolver({
                ...baseCtx,
                request: `Gửi bản tin Trello vào nhóm ${unquotedInput} (${chatId})`,
              }),
            ).toMatchObject({ ok: false });
            expect(
              await resolver({
                ...baseCtx,
                request: `Gửi bản tin Trello vào nhóm ${quotedInput} mỗi sáng`,
              }),
            ).toEqual({ ok: true, target: { chatId } });
          }
        },
      );

      it('enforces full F11 matrix: Any Team, quoted ID/duplicate/remainder checks, edit A -> quoted placeholder, and verify', async () => {
        const chats = [
          { chatId: '700001', title: 'Private', type: 'private' as const },
          { chatId: '-100888999000', title: 'Alpha Ops', type: 'supergroup' as const },
          { chatId: '-100997711222', title: 'Alpha Ops daily report', type: 'supergroup' as const },
          { chatId: '-100111111111', title: 'Bất kỳ', type: 'supergroup' as const },
          { chatId: '-100111111114', title: 'Any', type: 'supergroup' as const },
          { chatId: '-100111111116', title: 'Any Team', type: 'supergroup' as const },
        ];
        const resolver = makeF11Resolver(chats);

        // Full-title matching keeps "Any Team" valid while unquoted "Any" is ambiguous
        expect(resolveNamedGroupIntent('Any Team mỗi sáng', ['Any', 'Any Team'])).toEqual({
          kind: 'named',
          title: 'Any Team',
        });
        expect(resolveNamedGroupIntent('Any mỗi sáng', ['Any', 'Any Team'])).toEqual({
          kind: 'ambiguous',
        });
        expect(
          await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm Any Team mỗi sáng' }),
        ).toEqual({ ok: true, target: { chatId: '-100111111116' } });
        expect(
          await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm Any mỗi sáng' }),
        ).toMatchObject({ ok: false });

        // Quoted group checks: matching ID succeeds, mismatched ID / second destination / unclosed quote fail
        expect(
          await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm “Bất kỳ” (-100111111111)' }),
        ).toEqual({ ok: true, target: { chatId: '-100111111111' } });
        expect(
          await resolver({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm “Bất kỳ” (-100888999000)' }),
        ).toMatchObject({ ok: false });
        expect(
          await resolver({
            ...baseCtx,
            request: 'Gửi bản tin Trello vào nhóm “Bất kỳ” mỗi sáng và Beta Finance mỗi tối',
          }),
        ).toMatchObject({ ok: false });
        expect(
          await resolver({
            ...baseCtx,
            request: 'Gửi bản tin Trello vào nhóm “Bất kỳ mỗi sáng',
          }),
        ).toMatchObject({ ok: false });

        // Duplicate normalized placeholder titles must fail even when quoted or accompanied by chatId
        const dupResolver = makeF11Resolver([
          { chatId: '700001', title: 'Private', type: 'private' },
          { chatId: '-100111111111', title: 'Bất kỳ', type: 'supergroup' },
          { chatId: '-100222222222', title: 'Bat Ky', type: 'supergroup' },
        ]);
        expect(
          await dupResolver({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm “Bất kỳ” mỗi sáng' }),
        ).toMatchObject({ ok: false });
        expect(
          await dupResolver({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm “Bất kỳ” (-100111111111)' }),
        ).toMatchObject({ ok: false });

        // Revoked / unavailable placeholder group fails even when quoted
        const revokedPlaceholder = makeF11Resolver(chats, ['-100111111111']);
        expect(
          await revokedPlaceholder({ ...baseCtx, request: 'Gửi bản tin Trello vào nhóm “Bất kỳ” mỗi sáng' }),
        ).toMatchObject({ ok: false });

        // Edit pinned A -> quoted “Bất kỳ” selects new target; edit time only keeps A
        expect(
          await resolver({
            ...baseCtx,
            request: 'Gửi bản tin Trello vào nhóm “Bất kỳ” mỗi sáng',
            existingDestination: existingA,
          }),
        ).toEqual({ ok: true, target: { chatId: '-100111111111' } });
        expect(
          await resolver({
            ...baseCtx,
            request: 'Đổi giờ gửi lúc 9h sáng',
            existingDestination: existingA,
          }),
        ).toEqual({ ok: true, target: { chatId: '-100888999000' } });

        // Verify pinned A with ambiguous text keeps A when authorized and blocks when A loses access
        expect(
          await resolver({
            ...baseCtx,
            purpose: 'verify',
            request: 'Gửi bản tin Trello vào nhóm bất kỳ mỗi sáng',
            existingDestination: existingA,
          }),
        ).toEqual({ ok: true, target: { chatId: '-100888999000' } });

        const revokedA = makeF11Resolver(chats, ['-100888999000']);
        expect(
          await revokedA({
            ...baseCtx,
            purpose: 'verify',
            request: 'Gửi bản tin Trello vào nhóm bất kỳ mỗi sáng',
            existingDestination: existingA,
          }),
        ).toMatchObject({ ok: false });
      });
    });
  });
});
