import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encryptCredentials } from '@wap/tool-adapters';
import type { ServicePlugin } from '@wap/tool-schemas';
import { validateEnv } from '../../src/config/env.js';
import { createScheduleRuntime } from '../../src/config/schedules-runtime.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import {
  buildGenericDigestCandidate,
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
});
