import { readFileSync } from 'node:fs';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptCredentials } from '@wap/tool-adapters';
import type { ServicePlugin } from '@wap/tool-schemas';
import { validateEnv } from '../../src/config/env.js';
import {
  createScheduleRuntime,
  wireServerGenericDigestRuntime,
} from '../../src/config/schedules-runtime.js';
import { AdapterFactory } from '../../src/services/adapter-factory.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import {
  buildGenericDigestCandidate,
  resolveGenericDigestCandidate,
  type GenericDigestBindingResolver,
} from '../../src/services/schedules/generic-digest-candidate.js';
import { computeSheetsDigestHash } from '../../src/services/schedules/sheets-digest-candidate.js';
import { certifyScheduleFixture } from '../../src/services/slack/slack-schedule-origin.js';
import { createMigratedSchema } from '../helpers/gmail-test-db.js';

const TEST_ENC_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('createScheduleRuntime', () => {
  let db: Awaited<ReturnType<typeof createMigratedSchema>>;
  beforeAll(async () => { db = await createMigratedSchema('schedule_runtime'); });
  afterAll(async () => { await db?.close(); });

  it('creates nothing when the flag is off or there is no PostgreSQL', () => {
    expect(createScheduleRuntime({ enabled: false, pool: db.pool, timeZone: 'Asia/Ho_Chi_Minh' })).toBeUndefined();
    expect(createScheduleRuntime({ enabled: true, pool: null, timeZone: 'Asia/Ho_Chi_Minh' })).toBeUndefined();
  });

  it('fails runs until the planner is connected, without calling a model', async () => {
    const runtime = createScheduleRuntime({ enabled: true, pool: db.pool, timeZone: 'Asia/Ho_Chi_Minh', now: () => new Date('2026-10-25T01:00:30.000Z') })!;
    const owner = await db.person();
    const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id;
    const id = (await db.pool.query(`INSERT INTO schedules(user_id,conv_id,name,request,recurrence,services,status,next_run_at)
      VALUES($1,$2,'Lịch','Gửi lịch họp','{"type":"daily","time":"08:00"}','{calendar,slack}','active','2026-10-25T01:00:00Z') RETURNING id`, [owner.id, convId])).rows[0].id;
    await certifyScheduleFixture(db.pool, id);
    await runtime.runner.tick();
    expect((await db.pool.query('SELECT status FROM schedule_runs WHERE schedule_id=$1', [id])).rows).toEqual([{ status: 'planning_failed' }]);
    await runtime.runner.stop();
  });

  it('auto-wires SheetsDigestRunner when credentialRepo, encryptionKey, and createSheetsDigestAdapter are provided', async () => {
    const owner = await db.person();
    const credentialRepo = new CredentialRepo(db.pool, TEST_ENC_KEY);
    const mysheetsCred = await credentialRepo.upsertPersonalCredentials({
      service: 'mysheets',
      userId: owner.id,
      config: encryptCredentials(
        {
          email: 'owner@example.com',
          refreshToken: 'rt_1',
          selectedSpreadsheets: [{ id: 'sheet_rt_1', name: 'KPI Sprint', canEdit: true }],
          allowedScope: { spreadsheets: ['sheet_rt_1'] },
        },
        TEST_ENC_KEY
      ),
    });
    const slackCred = await credentialRepo.upsertCredentials(
      'slack',
      encryptCredentials(
        { botToken: 'xoxb-test', allowedScope: { channels: ['C0123456'] } },
        TEST_ENC_KEY
      )
    );

    const runtime = createScheduleRuntime({
      enabled: true,
      pool: db.pool,
      timeZone: 'Asia/Ho_Chi_Minh',
      encryptionKey: TEST_ENC_KEY,
      credentialRepo,
      mysheetsEnabled: true,
      now: () => new Date('2026-10-25T01:00:30.000Z'),
      createSheetsDigestAdapter: async (serviceId) => ({
        execute: async (toolName) => {
          if (serviceId === 'mysheets' && toolName === 'mysheets.read_range') {
            return {
              headers: ['Hạng mục', 'Trạng thái'],
              records: [{ 'Hạng mục': 'Task 1', 'Trạng thái': 'Done' }],
              values: [['Hạng mục', 'Trạng thái'], ['Task 1', 'Done']],
            };
          }
          return { ok: true, ts: '1700000000.000100' };
        },
      }),
    })!;

    const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id;
    const recurrence = { type: 'daily' as const, time: '08:00' };
    const digestConfig = {
      version: 2 as const,
      workspaceMode: 'legacy' as const,
      workspaceId: null,
      source: {
        service: 'mysheets' as const,
        spreadsheetId: 'sheet_rt_1',
        spreadsheetTitle: 'KPI Sprint',
        tailRows: 20,
        credentialId: mysheetsCred.id,
        email: 'owner@example.com',
      },
      destination: {
        service: 'slack' as const,
        credentialId: slackCred.id,
        channelId: 'C0123456',
      },
      includeAiSummary: false,
    };
    const digestHash = computeSheetsDigestHash({ userId: owner.id, recurrence, config: digestConfig });
    const id = (
      await db.pool.query(
        `INSERT INTO schedules(user_id,conv_id,name,request,recurrence,services,status,next_run_at,kind,digest_config,digest_config_hash,digest_approved_at)
         VALUES($1,$2,'Báo cáo KPI','Gửi báo cáo KPI','{"type":"daily","time":"08:00"}','{mysheets,slack}','active','2026-10-25T01:00:00Z','sheets_digest',$3::jsonb,$4,now()) RETURNING id`,
        [owner.id, convId, JSON.stringify(digestConfig), digestHash]
      )
    ).rows[0].id;
    await certifyScheduleFixture(db.pool, id);

    await runtime.runner.tick();
    expect((await db.pool.query('SELECT status FROM schedule_runs WHERE schedule_id=$1', [id])).rows).toEqual([
      { status: 'digest_sent' },
    ]);
    await runtime.runner.stop();
  });

  describe('GENERIC_DIGEST_CREATE_ENABLED env parsing (P2-04)', () => {
    it('defaults to off when missing or empty, and parses off/on strictly', () => {
      expect(validateEnv({}).GENERIC_DIGEST_CREATE_ENABLED).toBe(false);
      expect(validateEnv({ GENERIC_DIGEST_CREATE_ENABLED: '' }).GENERIC_DIGEST_CREATE_ENABLED).toBe(false);
      expect(validateEnv({ GENERIC_DIGEST_CREATE_ENABLED: 'off' }).GENERIC_DIGEST_CREATE_ENABLED).toBe(false);
      expect(validateEnv({ GENERIC_DIGEST_CREATE_ENABLED: 'on' }).GENERIC_DIGEST_CREATE_ENABLED).toBe(true);
    });

    it.each(['true', 'ON', '1', 'yes', 'false', 'OFF', '0', 'no', ' on '])(
      'rejects invalid flag value %j and never enables V1 creation',
      (value) => {
        expect(() => validateEnv({ GENERIC_DIGEST_CREATE_ENABLED: value })).toThrow(
          'GENERIC_DIGEST_CREATE_ENABLED must be on or off',
        );
      },
    );
  });

  it('wires lazy getPluginRegistry and getGenericDigestBindingResolver into ScheduleService and ScheduleRunner after init (even when genericDigestCreateEnabled=false)', async () => {
    const owner = await db.person();
    const fixedNow = new Date('2026-10-25T01:00:30.000Z');
    const deliveredTexts: string[] = [];
    const plannerCalls: string[] = [];

    let lateRegistry: PluginRegistry | undefined;
    let lateResolver: GenericDigestBindingResolver | undefined;

    const runtime = createScheduleRuntime({
      enabled: true,
      pool: db.pool,
      timeZone: 'Asia/Ho_Chi_Minh',
      genericDigestCreateEnabled: false,
      now: () => fixedNow,
      getPluginRegistry: () => lateRegistry,
      getGenericDigestBindingResolver: () => lateResolver,
      planRun: async (run) => {
        plannerCalls.push(run.scheduleId);
        throw new Error('planner must not be called for V1 digest');
      },
    })!;

    const trelloPlugin: ServicePlugin = {
      id: 'trello',
      kind: 'native',
      displayName: 'Trello',
      description: 'Trello source',
      ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestSource: {
        supportedWorkspaceModes: ['personal', 'organization'],
        validateParams: () => null,
        readItems: async () => ({
          items: [{ id: 'c1', title: 'Sprint card 1', url: 'https://trello.com/c/1' }],
        }),
      },
    };
    const slackPlugin: ServicePlugin = {
      id: 'slack',
      kind: 'native',
      displayName: 'Slack',
      description: 'Slack destination',
      ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
      resolveRuntime: async () => null,
      digestDestination: {
        supportedWorkspaceModes: ['personal', 'organization'],
        validateTarget: (t) => (typeof t.channelId === 'string' && t.channelId ? null : 'Missing channelId'),
        deliver: async ({ renderedText }) => {
          deliveredTexts.push(renderedText);
          return { externalId: '1700000000.000999' };
        },
      },
    };
    const reg = new PluginRegistry();
    reg.register(trelloPlugin);
    reg.register(slackPlugin);

    const recurrence = { type: 'daily' as const, time: '08:00' };
    const candidate = buildGenericDigestCandidate({
      config: {
        version: 1,
        workspaceMode: 'personal',
        workspaceId: null,
        sources: [
          {
            pluginId: 'trello',
            binding: {
              pluginId: 'trello',
              bindingKey: 'native:trello',
              credentialId: 'cred-rt-trello',
              identityVersion: 1,
              scopeHash: 'scope-rt-trello',
            },
            params: { boardId: 'B1' },
          },
        ],
        destination: {
          pluginId: 'slack',
          binding: {
            pluginId: 'slack',
            bindingKey: 'native:slack',
            credentialId: 'cred-rt-slack',
            identityVersion: 1,
            scopeHash: 'scope-rt-slack',
          },
          target: { channelId: 'C_RT_1' },
        },
        includeAiSummary: false,
      },
      recurrence,
      plugins: reg.list(),
      now: fixedNow,
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(candidate.canAutoDigest).toBe(true);
    if (!candidate.canAutoDigest) return;

    const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id as string;
    const scheduleId = (
      await db.pool.query(
        `INSERT INTO schedules(
           user_id, conv_id, name, request, recurrence, services, status, next_run_at,
           workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
         )
         VALUES ($1, $2, 'V1 Lazy', 'Gửi thẻ Trello lên Slack', $3::jsonb, ARRAY['trello','slack'],
                 'active', '2026-10-25T01:00:00Z', 'personal', NULL, 'digest', $4::jsonb, $5, now())
         RETURNING id`,
        [owner.id, convId, JSON.stringify(recurrence), JSON.stringify(candidate.config), candidate.configHash],
      )
    ).rows[0].id as string;
    await certifyScheduleFixture(db.pool, scheduleId);

    // Before lateRegistry is assigned: reauthorize fails with missing registry (never falls back)
    await expect(
      runtime.service.createReauthorizePreview({
        userId: owner.id,
        scheduleId,
        now: fixedNow,
      }),
    ).rejects.toMatchObject({ code: 'REAUTHORIZATION_NOT_READY' });

    // Assign registry & resolver AFTER createScheduleRuntime (mirrors server.ts init order)
    lateRegistry = reg;
    lateResolver = {
      async resolveSource(req) {
        return {
          ok: true,
          binding: {
            pluginId: req.plugin.id,
            bindingKey: `native:${req.plugin.id}`,
            credentialId: 'cred-rt-trello',
            identityVersion: 1,
            scopeHash: 'scope-rt-trello',
          },
          params: { boardId: 'B1' },
        };
      },
      async resolveDestination(req) {
        return {
          ok: true,
          binding: {
            pluginId: req.plugin.id,
            bindingKey: `native:${req.plugin.id}`,
            credentialId: 'cred-rt-slack',
            identityVersion: 1,
            scopeHash: 'scope-rt-slack',
          },
          target: { channelId: 'C_RT_1' },
        };
      },
    };

    // Now service uses lateRegistry + lateResolver even with genericDigestCreateEnabled=false
    const reauth = await runtime.service.createReauthorizePreview({
      userId: owner.id,
      scheduleId,
      now: fixedNow,
    });
    expect(reauth.candidate.canAutoDigest).toBe(true);

    // And runner uses lateRegistry + lateResolver via auto-wired createGenericDigestRunner
    await runtime.runner.tick();
    expect(plannerCalls).toEqual([]);
    expect(deliveredTexts).toHaveLength(1);
    expect(deliveredTexts[0]).toContain('Sprint card 1');
    expect((await db.pool.query('SELECT status FROM schedule_runs WHERE schedule_id=$1', [scheduleId])).rows).toEqual([
      { status: 'digest_sent' },
    ]);
    await runtime.runner.stop();
  });

  it('F4 · P2-04: wireServerGenericDigestRuntime wires real Slack & Telegram target resolution from server deps and shares one live resolver instance', async () => {
    const owner = await db.person();
    const credentialRepo = new CredentialRepo(db.pool, TEST_ENC_KEY);
    const slackPosts: Array<{ channel: string; text: string }> = [];
    const tgPosts: Array<{ chat_id: string; text: string }> = [];

    const slackServer = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname.endsWith('/conversations.list')) {
          res.end(JSON.stringify({
            ok: true,
            channels: [
              { id: 'C01234567', name: 'general', is_private: false, is_member: true },
              { id: 'C09999999', name: 'other', is_private: false, is_member: true },
            ],
            response_metadata: { next_cursor: '' },
          }));
          return;
        }
        if (url.pathname.endsWith('/conversations.info')) {
          const ch = url.searchParams.get('channel');
          if (ch === 'C01234567') {
            res.end(JSON.stringify({ ok: true, channel: { id: 'C01234567', name: 'general', is_private: false, is_archived: false } }));
          } else {
            res.end(JSON.stringify({ ok: false, error: 'channel_not_found' }));
          }
          return;
        }
        if (url.pathname.endsWith('/chat.postMessage')) {
          const parsed = JSON.parse(body || '{}');
          slackPosts.push({ channel: String(parsed.channel), text: String(parsed.text) });
          res.end(JSON.stringify({ ok: true, channel: parsed.channel, ts: '1700000000.000101' }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      });
    });

    const tgServer = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if ((req.url ?? '').includes('/getChat')) {
          const parsed = JSON.parse(body || '{}');
          res.end(JSON.stringify({ ok: true, result: { id: Number(parsed.chat_id), type: 'private', first_name: 'F4' } }));
          return;
        }
        if ((req.url ?? '').includes('/sendMessage')) {
          const parsed = JSON.parse(body || '{}');
          tgPosts.push({ chat_id: String(parsed.chat_id), text: String(parsed.text) });
          res.end(JSON.stringify({ ok: true, result: { message_id: 42, date: 1734656400, chat: { id: Number(parsed.chat_id), type: 'private' } } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      });
    });

    await new Promise<void>((resolve) => slackServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => tgServer.listen(0, '127.0.0.1', resolve));
    const slackBaseUrl = `http://127.0.0.1:${(slackServer.address() as { port: number }).port}`;
    const tgBaseUrl = `http://127.0.0.1:${(tgServer.address() as { port: number }).port}`;

    try {
      const slackCred = await credentialRepo.upsertPersonalCredentials({
        service: 'slack',
        userId: owner.id,
        config: encryptCredentials(
          { botToken: 'xoxb-f4-test', allowedScope: { channels: ['C01234567'] } },
          TEST_ENC_KEY,
        ),
      });
      const tgCred = await credentialRepo.upsertPersonalCredentials({
        service: 'telegram',
        userId: owner.id,
        config: encryptCredentials(
          {
            telegramUserId: '100000001',
            username: 'f4user',
            selectedChats: [{ chatId: '100000001', title: 'Private', type: 'private' }],
          },
          TEST_ENC_KEY,
        ),
      });

      const telegramConnection = async (userId: string) => {
        if (userId !== owner.id) return { status: 'not_connected' as const, selectedChats: [] };
        return {
          status: 'connected' as const,
          selectedChats: [{ chatId: '100000001', title: 'Private', type: 'private' as const }],
          connection: {
            credentialId: tgCred.id,
            telegramUserId: '100000001',
            username: 'f4user',
            chatIds: ['100000001'],
          },
        };
      };

      // Verify server.ts uses wireServerGenericDigestRuntime and assigns genericDigestBindingResolver.
      const serverSrc = readFileSync(new URL('../../src/server.ts', import.meta.url), 'utf8');
      expect(serverSrc).toContain('wireServerGenericDigestRuntime(');
      expect(serverSrc).toContain('genericDigestBindingResolver = bindingResolver;');

      let lateResolver: GenericDigestBindingResolver | undefined;
      const getSharedResolver = () => lateResolver;
      const wired = wireServerGenericDigestRuntime({
        pool: db.pool,
        credentialRepo,
        encryptionKey: TEST_ENC_KEY,
        telegramConnection,
        telegramBotToken: '123456:f4_test_bot_token_12345',
        telegramBaseUrl: tgBaseUrl,
        slackBaseUrl,
        slackFetchFn: globalThis.fetch,
      });
      expect(wired.bindingResolver).toBeDefined();
      lateResolver = wired.bindingResolver;
      expect(getSharedResolver()).toBe(wired.bindingResolver);

      const nativeSource: ServicePlugin = {
        id: 'trello',
        kind: 'native',
        displayName: 'Trello',
        description: 'Native source fixture',
        ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
        resolveRuntime: async () => ({
          pluginId: 'trello',
          tools: [],
          bindings: {
            'native:trello': {
              pluginId: 'trello',
              bindingKey: 'native:trello',
              credentialId: 'cred-f4-src',
              identityVersion: 1,
              scopeHash: 'scope-f4-src',
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        }),
        digestSource: {
          supportedWorkspaceModes: ['personal', 'organization'],
          validateParams: () => null,
          readItems: async () => ({ items: [{ id: 'i1', title: 'F4 item' }] }),
        },
      };

      const reg = new PluginRegistry();
      reg.register(nativeSource);
      reg.register({
        id: 'slack',
        kind: 'native',
        displayName: 'Slack',
        description: 'Real Slack destination capability',
        ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
        resolveRuntime: async () => ({
          pluginId: 'slack',
          tools: [],
          bindings: {
            'native:slack': {
              pluginId: 'slack',
              bindingKey: 'native:slack',
              credentialId: slackCred.id,
              identityVersion: 1,
              scopeHash: 'scope-f4-slack',
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        }),
        digestDestination: wired.digestDestinations.get('slack')!,
      });
      reg.register({
        id: 'telegram',
        kind: 'native',
        displayName: 'Telegram',
        description: 'Real Telegram destination capability',
        ui: { category: 'chat', iconKey: 'telegram', connectMode: 'oauth2' },
        resolveRuntime: async () => ({
          pluginId: 'telegram',
          tools: [],
          bindings: {
            'native:telegram': {
              pluginId: 'telegram',
              bindingKey: 'native:telegram',
              credentialId: tgCred.id,
              identityVersion: 1,
              scopeHash: 'scope-f4-tg',
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        }),
        digestDestination: wired.digestDestinations.get('telegram')!,
      });

      // Baseline proof: omitting bindingResolver reproduces the original facd7992 failure.
      const slackWithoutResolver = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin Trello lên kênh #general mỗi sáng',
        services: ['trello', 'slack'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: reg.list(),
        includeAiSummary: false,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(slackWithoutResolver).toEqual({
        kind: 'digest',
        canAutoDigest: false,
        disabledReason: 'Slack destination requires a non-empty channelId string.',
      });
      const tgWithoutResolver = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        request: 'Gửi bản tin Trello qua telegram của tôi mỗi sáng',
        services: ['trello', 'telegram'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: reg.list(),
        includeAiSummary: false,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(tgWithoutResolver).toEqual({
        kind: 'digest',
        canAutoDigest: false,
        disabledReason: 'Telegram destination requires a non-empty chatId string.',
      });

      // With wireServerGenericDigestRuntime resolver wired lazily into ScheduleService and ScheduleRunner:
      const slackResolved = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'slack',
        request: 'Gửi bản tin Trello lên kênh #general mỗi sáng',
        services: ['trello', 'slack'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: reg.list(),
        bindingResolver: getSharedResolver(),
        includeAiSummary: false,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(slackResolved.canAutoDigest, JSON.stringify(slackResolved)).toBe(true);
      if (slackResolved.canAutoDigest) {
        expect(slackResolved.config.destination.target).toEqual({ channelId: 'C01234567' });
      }

      const tgResolved = await resolveGenericDigestCandidate({
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        request: 'Gửi bản tin Trello qua telegram của tôi mỗi sáng',
        services: ['trello', 'telegram'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: reg.list(),
        bindingResolver: getSharedResolver(),
        includeAiSummary: false,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      expect(tgResolved.canAutoDigest, JSON.stringify(tgResolved)).toBe(true);
      if (tgResolved.canAutoDigest) {
        expect(tgResolved.config.destination.target).toEqual({ chatId: '100000001' });
      }

      const runtime = createScheduleRuntime({
        enabled: true,
        pool: db.pool,
        timeZone: 'Asia/Ho_Chi_Minh',
        genericDigestCreateEnabled: true,
        now: () => new Date('2026-10-25T01:00:30.000Z'),
        getPluginRegistry: () => reg,
        getGenericDigestBindingResolver: getSharedResolver,
      })!;

      if (slackResolved.canAutoDigest && tgResolved.canAutoDigest) {
        const convSlack = (await db.pool.query('INSERT INTO conversations(user_id, workspace_mode) VALUES($1, $2) RETURNING id', [owner.id, 'personal'])).rows[0].id as string;
        const convTg = (await db.pool.query('INSERT INTO conversations(user_id, workspace_mode) VALUES($1, $2) RETURNING id', [owner.id, 'personal'])).rows[0].id as string;
        const sSlack = (
          await db.pool.query(
            `INSERT INTO schedules(user_id, conv_id, name, request, recurrence, services, status, next_run_at, workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at)
             VALUES($1, $2, 'F4 Slack', 'Gửi bản tin Trello lên kênh #general mỗi sáng', '{"type":"daily","time":"08:00"}'::jsonb, ARRAY['trello','slack'], 'active', '2026-10-25T01:00:00Z', 'personal', NULL, 'digest', $3::jsonb, $4, now())
             RETURNING id`,
            [owner.id, convSlack, JSON.stringify(slackResolved.config), slackResolved.configHash],
          )
        ).rows[0].id as string;
        const sTg = (
          await db.pool.query(
            `INSERT INTO schedules(user_id, conv_id, name, request, recurrence, services, status, next_run_at, workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at)
             VALUES($1, $2, 'F4 TG', 'Gửi bản tin Trello qua telegram của tôi mỗi sáng', '{"type":"daily","time":"08:00"}'::jsonb, ARRAY['trello','telegram'], 'active', '2026-10-25T01:00:00Z', 'personal', NULL, 'digest', $3::jsonb, $4, now())
             RETURNING id`,
            [owner.id, convTg, JSON.stringify(tgResolved.config), tgResolved.configHash],
          )
        ).rows[0].id as string;
        await certifyScheduleFixture(db.pool, sSlack);
        await certifyScheduleFixture(db.pool, sTg);

        await runtime.runner.tick();
        expect(slackPosts).toHaveLength(1);
        expect(slackPosts[0]!.channel).toBe('C01234567');
        expect(tgPosts).toHaveLength(1);
        expect(tgPosts[0]!.chat_id).toBe('100000001');
        expect((await db.pool.query('SELECT status FROM schedule_runs WHERE schedule_id=$1', [sSlack])).rows).toEqual([{ status: 'digest_sent' }]);
        expect((await db.pool.query('SELECT status FROM schedule_runs WHERE schedule_id=$1', [sTg])).rows).toEqual([{ status: 'digest_sent' }]);
        await runtime.runner.stop();
      }
    } finally {
      await new Promise<void>((resolve) => slackServer.close(() => resolve()));
      await new Promise<void>((resolve) => tgServer.close(() => resolve()));
    }
  });

  it('routes V1 Telegram and Slack loopback digest sends through AdapterFactory', async () => {
    const owner = await db.person('tg-adapter-loopback');
    const credentialRepo = new CredentialRepo(db.pool, TEST_ENC_KEY);
    const tgCred = await credentialRepo.upsertPersonalCredentials({
      service: 'telegram',
      userId: owner.id,
      config: encryptCredentials(
        {
          telegramUserId: '555111222',
          username: 'tg_direct',
          botToken: '123456:direct_test_token',
          selectedChats: [{ chatId: '555111222', title: 'Direct DM', type: 'private' }],
        },
        TEST_ENC_KEY,
      ),
    });

    const tgPosts: Array<Record<string, unknown>> = [];
    const tgServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.includes('/sendMessage')) {
        tgPosts.push(body);
        res.end(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 4242,
              date: Math.floor(Date.now() / 1000),
              chat: { id: 555111222, title: 'Direct DM', type: 'private' },
            },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ ok: true, result: { id: 555111222, title: 'Direct DM', type: 'private' } }));
    });
    const slackPosts: Array<Record<string, unknown>> = [];
    const slackServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.includes('/chat.postMessage')) {
        slackPosts.push(body);
        res.end(JSON.stringify({ ok: true, channel: 'C01LOOPBACK', ts: '1700000000.000200' }));
        return;
      }
      res.end(JSON.stringify({ ok: true, channel: { id: 'C01LOOPBACK', name: 'loopback' } }));
    });
    await new Promise<void>((resolve) => tgServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => slackServer.listen(0, '127.0.0.1', resolve));
    const tgBaseUrl = `http://127.0.0.1:${(tgServer.address() as any).port}`;
    const slackBaseUrl = `http://127.0.0.1:${(slackServer.address() as any).port}`;

    const slackCred = await credentialRepo.upsertPersonalCredentials({
      service: 'slack',
      userId: owner.id,
      config: encryptCredentials(
        { botToken: 'xoxb-loopback-test', allowedScope: { channels: ['C01LOOPBACK'] } },
        TEST_ENC_KEY,
      ),
    });

    const realAdapterFactory = new AdapterFactory({
      credentialRepo,
      encryptionKey: TEST_ENC_KEY,
      serviceBaseUrls: new Map([['slack', slackBaseUrl]]),
      telegramBot: {
        botToken: '123456:direct_test_token',
        botUsername: 'loopback_bot',
        apiBaseUrl: tgBaseUrl,
      },
    });
    const requestedServices: string[] = [];
    const spyFactory = {
      getAdapterForService: async (serviceName: string, context?: any) => {
        requestedServices.push(serviceName);
        return realAdapterFactory.getAdapterForService(serviceName, context);
      },
    };

    try {
      const { digestDestinations } = wireServerGenericDigestRuntime({
        pool: db.pool,
        credentialRepo,
        encryptionKey: TEST_ENC_KEY,
        telegramBaseUrl: tgBaseUrl,
        telegramBotToken: '123456:direct_test_token',
        slackBaseUrl,
        adapterFactory: spyFactory,
      });

      const tgCap = digestDestinations.get('telegram')!;
      const deliveredTg = await tgCap.deliver({
        config: {
          version: 1,
          workspaceMode: 'personal',
          workspaceId: null,
          sources: [],
          destination: {
            pluginId: 'telegram',
            binding: {
              pluginId: 'telegram',
              bindingKey: 'native:telegram',
              credentialId: tgCred.id,
              identityVersion: 1,
            },
            target: { chatId: '555111222', title: 'Direct DM' },
          },
          includeAiSummary: false,
          configHash: 'h',
        },
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        scheduleId: '00000000-0000-4000-8000-000000000001',
        runId: '00000000-0000-4000-8000-000000000002',
        idempotencyKey: 'tg-loopback-1',
        renderedText: 'Loopback Telegram digest',
        assertDispatchAuthority: async () => undefined,
        signal: AbortSignal.timeout(5000),
      } as any);
      expect(deliveredTg.externalId).toBe('telegram:555111222:4242');
      expect(tgPosts).toHaveLength(1);
      expect(String(tgPosts[0]!.chat_id)).toBe('555111222');

      const slackCap = digestDestinations.get('slack')!;
      const deliveredSlack = await slackCap.deliver({
        config: {
          version: 1,
          workspaceMode: 'personal',
          workspaceId: null,
          sources: [],
          destination: {
            pluginId: 'slack',
            binding: {
              pluginId: 'slack',
              bindingKey: 'native:slack',
              credentialId: slackCred.id,
              identityVersion: 1,
            },
            target: { channelId: 'C01LOOPBACK', channelName: 'loopback' },
          },
          includeAiSummary: false,
          configHash: 'h',
        },
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        scheduleId: '00000000-0000-4000-8000-000000000003',
        runId: '00000000-0000-4000-8000-000000000004',
        idempotencyKey: 'slack-loopback-1',
        renderedText: 'Loopback Slack digest',
        assertDispatchAuthority: async () => undefined,
        signal: AbortSignal.timeout(5000),
      } as any);
      expect(deliveredSlack.externalId).toContain('1700000000.000200');
      expect(slackPosts).toHaveLength(1);
      expect(slackPosts[0]!.channel).toBe('C01LOOPBACK');
      expect(requestedServices).toEqual(['telegram', 'slack']);
    } finally {
      await new Promise<void>((resolve) => tgServer.close(() => resolve()));
      await new Promise<void>((resolve) => slackServer.close(() => resolve()));
    }
  });

  it('F3: blocks 307 redirects without hitting a loopback receiver and never retries lost-ACK Telegram writes', async () => {
    const owner = await db.person();
    const credentialRepo = new CredentialRepo(db.pool, TEST_ENC_KEY);
    const tgCred = await credentialRepo.upsertPersonalCredentials({
      service: 'telegram',
      userId: owner.id,
      config: encryptCredentials(
        {
          telegramUserId: '555111223',
          username: 'tg_f3',
          selectedChats: [{ chatId: '555111223', title: 'F3 DM', type: 'private' }],
        },
        TEST_ENC_KEY,
      ),
    });

    let sinkHits = 0;
    const sinkServer = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain request body
      }
      sinkHits += 1;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, description: 'redirect sink reached' }));
    });
    await new Promise<void>((resolve) => sinkServer.listen(0, '127.0.0.1', resolve));
    const sinkBaseUrl = `http://127.0.0.1:${(sinkServer.address() as any).port}`;

    let mode: 'redirect' | 'drop_ack' | 'ok' = 'redirect';
    let postCount = 0;
    const tgServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      if (req.url?.includes('/sendMessage')) {
        postCount += 1;
        if (mode === 'redirect') {
          res.writeHead(307, { Location: `${sinkBaseUrl}/bot123456:direct_test_token/sendMessage` });
          res.end();
          return;
        }
        if (mode === 'drop_ack') {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            result: { message_id: 7777, date: Math.floor(Date.now() / 1000), chat: { id: 555111223, type: 'private' } },
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { id: 555111223, type: 'private' } }));
    });
    await new Promise<void>((resolve) => tgServer.listen(0, '127.0.0.1', resolve));
    const tgBaseUrl = `http://127.0.0.1:${(tgServer.address() as any).port}`;

    let remoteCalls = 0;
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(urlStr);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
        remoteCalls += 1;
        throw new Error(`Blocked remote call to ${parsed.hostname}`);
      }
      return realFetch(input, init);
    });

    try {
      const factory = new AdapterFactory({
        credentialRepo,
        encryptionKey: TEST_ENC_KEY,
        telegramBot: {
          botToken: '123456:direct_test_token',
          botUsername: 'f3_bot',
          apiBaseUrl: tgBaseUrl,
        },
      });
      const adapter = await factory.getAdapterForService('telegram', {
        userId: owner.id,
        phase: 'execution',
        workspaceMode: 'personal',
        connections: {
          telegram: {
            credentialId: tgCred.id,
            telegramUserId: '555111223',
            username: 'tg_f3',
            chatIds: ['555111223'],
          },
        },
      });

      // Tool send: 307 redirect must fail without hitting loopback sink or remote host
      mode = 'redirect';
      postCount = 0;
      sinkHits = 0;
      remoteCalls = 0;
      await expect(
        adapter.execute('telegram.send_message', { chatId: '555111223', text: 'F3 redirect tool' }),
      ).rejects.toThrow();
      expect({ postCount, sinkHits, remoteCalls }).toEqual({ postCount: 1, sinkHits: 0, remoteCalls: 0 });

      // Digest send: 307 redirect must fail without hitting loopback sink or remote host
      const { digestDestinations } = wireServerGenericDigestRuntime({
        pool: db.pool,
        credentialRepo,
        encryptionKey: TEST_ENC_KEY,
        telegramBaseUrl: tgBaseUrl,
        telegramBotToken: '123456:direct_test_token',
        adapterFactory: factory,
      });
      const tgCap = digestDestinations.get('telegram')!;
      const makeDigestInput = (key: string) => ({
        config: {
          version: 1,
          workspaceMode: 'personal',
          workspaceId: null,
          sources: [],
          destination: {
            pluginId: 'telegram',
            binding: { pluginId: 'telegram', bindingKey: 'native:telegram', credentialId: tgCred.id, identityVersion: 1 },
            target: { chatId: '555111223', title: 'F3 DM' },
          },
          includeAiSummary: false,
          configHash: 'h',
        },
        userId: owner.id,
        workspaceMode: 'personal',
        workspaceId: null,
        scheduleId: '00000000-0000-4000-8000-000000000011',
        runId: '00000000-0000-4000-8000-000000000012',
        idempotencyKey: key,
        renderedText: 'F3 digest',
        assertDispatchAuthority: async () => undefined,
        signal: AbortSignal.timeout(5000),
      });
      postCount = 0;
      sinkHits = 0;
      remoteCalls = 0;
      await expect(tgCap.deliver(makeDigestInput('f3-redir') as any)).rejects.toThrow();
      expect({ postCount, sinkHits, remoteCalls }).toEqual({ postCount: 1, sinkHits: 0, remoteCalls: 0 });

      // Lost ACK: must not issue a second POST
      mode = 'drop_ack';
      postCount = 0;
      sinkHits = 0;
      remoteCalls = 0;
      await expect(tgCap.deliver(makeDigestInput('f3-drop') as any)).rejects.toThrow();
      expect({ postCount, sinkHits, remoteCalls }).toEqual({ postCount: 1, sinkHits: 0, remoteCalls: 0 });

      // Valid loopback fixture: delivers exactly once
      mode = 'ok';
      postCount = 0;
      sinkHits = 0;
      remoteCalls = 0;
      const delivered = await tgCap.deliver(makeDigestInput('f3-ok') as any);
      expect(delivered.externalId).toBe('telegram:555111223:7777');
      expect({ postCount, sinkHits, remoteCalls }).toEqual({ postCount: 1, sinkHits: 0, remoteCalls: 0 });
    } finally {
      fetchSpy.mockRestore();
      await new Promise<void>((resolve) => tgServer.close(() => resolve()));
      await new Promise<void>((resolve) => sinkServer.close(() => resolve()));
    }
  });
});
