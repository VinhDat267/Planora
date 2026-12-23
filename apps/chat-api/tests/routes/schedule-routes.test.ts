import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import request from 'supertest';
import type { ScheduleProposalMetadata, ScheduleResponse, ServicePlugin } from '@wap/tool-schemas';
import { createApp } from '../../src/app.js';
import { generateAccessToken } from '../../src/auth/jwt.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import {
  buildGenericDigestCandidate,
  resolveGenericDigestCandidate,
  type GenericDigestBindingResolver,
} from '../../src/services/schedules/generic-digest-candidate.js';
import { wireServerGenericDigestRuntime } from '../../src/config/schedules-runtime.js';
import { encryptCredentials } from '@wap/tool-adapters';
import { ScheduleService } from '../../src/services/schedules/schedule-service.js';
import { createMigratedSchema } from '../helpers/gmail-test-db.js';
import {MessageRepo} from '../../src/db/repositories/message-repo.js';

const secret = 'schedule_routes_test_secret_at_least_32_characters';
const VN = 'Asia/Ho_Chi_Minh';
// Sunday 25/10/2026, 09:00 in Viet Nam.
const NOW = new Date('2026-10-25T02:00:00.000Z');
type Db = Awaited<ReturnType<typeof createMigratedSchema>>;
type Person = Awaited<ReturnType<Db['person']>>;

const create = (over: Partial<ScheduleResponse> = {}): ScheduleResponse => ({ kind: 'schedule', action: 'create', name: 'Lịch họp hằng ngày',
  request: 'Gửi lịch họp hôm nay lên Slack #ati-test', recurrence: { type: 'daily', time: '08:00' }, summary: 'Mỗi sáng 8 giờ gửi lịch họp.', ...over });

describe('schedule routes over HTTP and PostgreSQL', () => {
  let db: Db, alice: Person, bob: Person, now: Date, events: Array<{ convId: string; event: string; payload: any; committed: boolean }>;
  let planned: string[], app: ReturnType<typeof createApp>;
  const bearer = (who: Person) => `Bearer ${generateAccessToken(who, secret, who.sid).accessToken}`;
  const api = (who: Person) => ({
    get: (path: string) => request(app).get(path).set('Authorization', bearer(who)),
    post: (path: string, body: object = {}) => request(app).post(path).set('Authorization', bearer(who)).send(body),
  });
  const conversation = async (who: Person) => (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [who.id])).rows[0].id as string;
  const propose = async (convId: string, proposal: ScheduleResponse, scheduleId: string | null = null, baseVersion: number | null = null) =>
    (await new MessageRepo(db.pool).createMessage(convId,'assistant',proposal.summary,
      {type:'schedule_proposal',proposal,scheduleId,baseVersion,services:['calendar','slack'],nextRuns:[],previous:null})).id;
  const confirm = (who: Person, convId: string, messageId: string) => api(who).post(`/api/conversations/${convId}/schedule-proposals/${messageId}/confirm`);
  /** A confirmed daily schedule owned by `who`. */
  const scheduled = async (who: Person, proposal = create()) => {
    const convId = await conversation(who);
    const r = await confirm(who, convId, await propose(convId, proposal));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { convId, schedule: r.body.schedule };
  };
  const stateMessages = async (convId: string) => (await db.pool.query(
    "SELECT metadata FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_state' ORDER BY created_at, id", [convId])).rows.map((r) => r.metadata);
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
  const run = async (scheduleId: string, status: string, plan?: { status: string; expiresAt: Date }) => {
    const owner = (await db.pool.query('SELECT user_id FROM schedules WHERE id=$1', [scheduleId])).rows[0].user_id;
    const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner])).rows[0].id;
    const planId = plan ? (await db.pool.query('INSERT INTO plans(conv_id,plan_json,plan_hash,expires_at,status) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [convId, '{}', 'hash', plan.expiresAt, plan.status])).rows[0].id : null;
    return (await db.pool.query(`INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status,conv_id,plan_id)
      VALUES($1,1,'manual',$2,$3,$4,$5) RETURNING id`, [scheduleId, new Date(NOW.getTime() - 3_600_000), status, convId, planId])).rows[0].id as string;
  };

  beforeAll(async () => {
    db = await createMigratedSchema('schedule_routes');
  });
  beforeEach(async () => {
    now = NOW; events = []; planned = [];
    alice = await db.person('Alice'); bob = await db.person('Bob');
    const service = new ScheduleService({ pool: db.pool, timeZone: VN, runner: { planNow: async (id: string) => { planned.push(id); } } });
    app = createApp({ jwtSecret: secret, userRepo: db.users, schedules: { service, clock: () => now,
      emit: async (convId: string, event: string, payload: any) => {
        // Listeners must only hear about committed changes.
        const committed = (await db.pool.query('SELECT 1 FROM messages WHERE id=$1', [payload.messageId])).rowCount === 1;
        events.push({ convId, event, payload, committed });
      } } } as any);
  });
  afterAll(async () => { await db?.close(); });

  describe('flag', () => {
    it('reports schedules in health only when mounted', async () => {
      expect((await request(app).get('/api/health')).body.schedulesEnabled).toBe(true);
      const off = createApp({ jwtSecret: secret, userRepo: db.users } as any);
      expect((await request(off).get('/api/health')).body).not.toHaveProperty('schedulesEnabled');
      expect((await request(off).get('/api/schedules').set('Authorization', bearer(alice))).status).toBe(404);
      expect((await request(off).get('/api/schedules/pending-count').set('Authorization', bearer(alice))).status).toBe(404);
    });
  });

  describe('confirming proposals', () => {
    it('creates a schedule, records its state and announces it after commit', async () => {
      const convId = await conversation(alice);
      const r = await confirm(alice, convId, await propose(convId, create()));
      expect(r.status).toBe(200);
      expect(r.body.schedule).toMatchObject({ convId, version: 1, name: 'Lịch họp hằng ngày', request: 'Gửi lịch họp hôm nay lên Slack #ati-test',
        recurrence: { type: 'daily', time: '08:00' }, services: ['calendar', 'slack'], status: 'active', pauseReason: null, lastRun: null,
        nextRuns: ['2026-10-26T01:00:00.000Z', '2026-10-27T01:00:00.000Z', '2026-10-28T01:00:00.000Z'] });
      const states = await stateMessages(convId);
      expect(states).toHaveLength(1);
      expect(states[0].schedule).toMatchObject({ id: r.body.schedule.id, version: 1, status: 'active' });
      expect(events).toEqual([expect.objectContaining({ convId, event: 'schedule_updated', committed: true,
        payload: expect.objectContaining({ conversationId: convId, type: 'schedule_state', schedule: expect.objectContaining({ version: 1 }) }) })]);
    });

    it('applies update, pause, resume and cancel in order of version', async () => {
      const { convId, schedule } = await scheduled(alice);
      const weekly = create({ action: 'update', recurrence: { type: 'weekly', time: '08:30', days: [1, 2, 3, 4, 5] } });
      let r = await confirm(alice, convId, await propose(convId, weekly, schedule.id, 1));
      expect(r.body.schedule).toMatchObject({ version: 2, recurrence: { type: 'weekly', time: '08:30', days: [1, 2, 3, 4, 5] },
        nextRuns: ['2026-10-26T01:30:00.000Z', '2026-10-27T01:30:00.000Z', '2026-10-28T01:30:00.000Z'] });
      r = await confirm(alice, convId, await propose(convId, { kind: 'schedule', action: 'pause', summary: 'Tạm dừng.' }, schedule.id, 2));
      expect(r.body.schedule).toMatchObject({ version: 3, status: 'paused', nextRuns: [] });
      // Three days later: resuming starts from now and records nothing for the paused days.
      now = new Date('2026-10-28T05:00:00.000Z');
      r = await confirm(alice, convId, await propose(convId, { kind: 'schedule', action: 'resume', summary: 'Chạy tiếp.' }, schedule.id, 3));
      expect(r.body.schedule).toMatchObject({ version: 4, status: 'active', nextRuns: expect.arrayContaining(['2026-10-29T01:30:00.000Z']) });
      expect(r.body.schedule.nextRuns[0]).toBe('2026-10-29T01:30:00.000Z');
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedule_runs WHERE schedule_id=$1', [schedule.id])).rows[0].n).toBe(0);
      r = await confirm(alice, convId, await propose(convId, { kind: 'schedule', action: 'cancel', summary: 'Hủy.' }, schedule.id, 4));
      expect(r.body.schedule).toMatchObject({ version: 5, status: 'cancelled', nextRuns: [] });
      r = await confirm(alice, convId, await propose(convId, create({ action: 'update' }), schedule.id, 5));
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('SCHEDULE_CLOSED');
      expect((await stateMessages(convId)).map((m) => m.schedule.version)).toEqual([1, 2, 3, 4, 5]);
    });

    it('refuses an older proposal and changes nothing', async () => {
      const { convId, schedule } = await scheduled(alice);
      const older = await propose(convId, create({ action: 'update', name: 'Cũ' }), schedule.id, 1);
      const newer = await propose(convId, create({ action: 'update', name: 'Mới' }), schedule.id, 1);
      const r = await confirm(alice, convId, older);
      expect(r.status).toBe(409);
      expect(r.body.error).toEqual({ code: 'STALE_PROPOSAL', message: 'Đề xuất này đã cũ. Hãy xem đề xuất mới nhất.' });
      expect((await db.pool.query('SELECT name, version FROM schedules WHERE id=$1', [schedule.id])).rows[0]).toEqual({ name: 'Lịch họp hằng ngày', version: 1 });
      expect((await confirm(alice, convId, newer)).body.schedule).toMatchObject({ name: 'Mới', version: 2 });
    });

    it('refuses a proposal written against an older version', async () => {
      const { convId, schedule } = await scheduled(alice);
      await db.pool.query('UPDATE schedules SET version=2 WHERE id=$1', [schedule.id]);
      const r = await confirm(alice, convId, await propose(convId, create({ action: 'update' }), schedule.id, 1));
      expect(r.body.error?.code).toBe('STALE_PROPOSAL');
    });

    it('applies the same proposal once when it is confirmed twice at the same time', async () => {
      const convId = await conversation(alice);
      const messageId = await propose(convId, create());
      const [a, b] = await Promise.all([confirm(alice, convId, messageId), confirm(alice, convId, messageId)]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(a.body.schedule.id).toBe(b.body.schedule.id);
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(1);
      expect(await stateMessages(convId)).toHaveLength(1);
      expect(events).toHaveLength(1);
    });

    it('refuses a second schedule in one conversation', async () => {
      const { convId } = await scheduled(alice);
      const r = await confirm(alice, convId, await propose(convId, create({ name: 'Lịch thứ hai' })));
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('CONVERSATION_HAS_SCHEDULE');
    });

    it('refuses an eleventh schedule', async () => {
      for (let i = 0; i < 10; i++) await scheduled(alice, create({ name: `Lịch ${i}` }));
      const convId = await conversation(alice);
      const r = await confirm(alice, convId, await propose(convId, create()));
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('LIMIT_REACHED');
      // Bob has his own limit.
      await scheduled(bob);
    });

    it('refuses a one-off time that has already passed when confirmed', async () => {
      const convId = await conversation(alice);
      const messageId = await propose(convId, create({ recurrence: { type: 'once', date: '2026-10-25', time: '10:00' } }));
      now = new Date('2026-10-25T03:00:00.000Z');
      const r = await confirm(alice, convId, messageId);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('SCHEDULE_IN_PAST');
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(0);
    });

    it('turns a finished one-off schedule back on when it is updated', async () => {
      const { convId, schedule } = await scheduled(alice, create({ recurrence: { type: 'once', date: '2026-10-25', time: '10:00' } }));
      await db.pool.query("UPDATE schedules SET status='completed', next_run_at=NULL WHERE id=$1", [schedule.id]);
      const r = await confirm(alice, convId, await propose(convId, create({ action: 'update', recurrence: { type: 'once', date: '2026-10-25', time: '17:00' } }), schedule.id, 1));
      expect(r.body.schedule).toMatchObject({ status: 'active', version: 2, nextRuns: ['2026-10-25T10:00:00.000Z'] });
    });

    it('refuses to turn a finished schedule back on when ten others are open', async () => {
      const { convId, schedule } = await scheduled(alice, create({ recurrence: { type: 'once', date: '2026-10-25', time: '10:00' } }));
      await db.pool.query("UPDATE schedules SET status='completed', next_run_at=NULL WHERE id=$1", [schedule.id]);
      const others = [];
      for (let i = 0; i < 10; i++) others.push((await scheduled(alice, create({ name: `Lịch ${i}` }))).schedule);
      const later = create({ action: 'update', recurrence: { type: 'once', date: '2026-10-25', time: '17:00' } });
      let r = await confirm(alice, convId, await propose(convId, later, schedule.id, 1));
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('LIMIT_REACHED');
      expect((await db.pool.query('SELECT status, version FROM schedules WHERE id=$1', [schedule.id])).rows[0]).toEqual({ status: 'completed', version: 1 });
      expect(await stateMessages(convId)).toHaveLength(1);
      // An open schedule already has its place.
      const open = (await db.pool.query('SELECT conv_id FROM schedules WHERE id=$1', [others[1].id])).rows[0].conv_id;
      expect((await confirm(alice, open, await propose(open, create({ action: 'update', name: 'Đổi tên' }), others[1].id, 1))).status).toBe(200);
      // A cancelled schedule frees its place.
      await api(alice).post(`/api/schedules/${others[0].id}/cancel`, { version: 1 });
      r = await confirm(alice, convId, await propose(convId, later, schedule.id, 1));
      expect(r.body.schedule).toMatchObject({ status: 'active', version: 2 });
    });

    it('expiresWhileWaitingForConversationLock (confirm): forwards live route clock to confirmProposal and rejects 409 STALE_PROPOSAL', async () => {
      const convId = await conversation(alice);
      const proposal = create();
      const expiresMs = NOW.getTime() + 1_500;
      const msg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', proposal.summary, {
        type: 'schedule_proposal',
        proposal,
        scheduleId: null,
        baseVersion: null,
        services: ['trello', 'slack'],
        nextRuns: [],
        timeZone: VN,
        previous: null,
        expiresAt: new Date(expiresMs).toISOString(),
        digestCandidate: {
          kind: 'digest',
          canAutoDigest: false,
          disabledReason: 'Chọn chế độ duyệt thủ công.',
        },
      } as ScheduleProposalMetadata);

      const blocker = await db.pool.connect();
      const observer = await db.pool.connect();
      let confirmPromise: Promise<request.Response> | undefined;
      try {
        await blocker.query('BEGIN');
        const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await blocker.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [convId]);

        events.length = 0;
        confirmPromise = api(alice)
          .post(`/api/conversations/${convId}/schedule-proposals/${msg.id}/confirm`, {
            approvalMode: 'manual',
          })
          .then((res) => res);

        await waitForBlockedByPid(observer, blockerPid);

        now = new Date(expiresMs);
        await blocker.query('COMMIT');

        const res = await confirmPromise;
        expect(res.status).toBe(409);
        expect(res.body.error?.code).toBe('STALE_PROPOSAL');
        expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [convId])).rows[0].n).toBe(0);
        expect(await stateMessages(convId)).toHaveLength(0);
        expect(events).toHaveLength(0);
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        if (confirmPromise) await confirmPromise.catch(() => undefined);
        blocker.release();
        observer.release();
      }
    }, 15_000);
  });

  describe('buttons', () => {
    it('pause, resume and cancel need the version the page shows', async () => {
      const { convId, schedule } = await scheduled(alice);
      let r = await api(alice).post(`/api/schedules/${schedule.id}/pause`, { version: 0 });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('STALE_VERSION');
      r = await api(alice).post(`/api/schedules/${schedule.id}/pause`, { version: 1 });
      expect(r.body.schedule).toMatchObject({ status: 'paused', version: 2 });
      r = await api(alice).post(`/api/schedules/${schedule.id}/resume`, { version: 2 });
      expect(r.body.schedule).toMatchObject({ status: 'active', version: 3 });
      r = await api(alice).post(`/api/schedules/${schedule.id}/cancel`, { version: 3 });
      expect(r.body.schedule).toMatchObject({ status: 'cancelled', version: 4 });
      expect((await stateMessages(convId)).map((m) => m.schedule.status)).toEqual(['active', 'paused', 'active', 'cancelled']);
    });

    it('runs now once at a time and hands the run to the scheduler', async () => {
      const { schedule } = await scheduled(alice);
      const r = await api(alice).post(`/api/schedules/${schedule.id}/run-now`);
      expect(r.status).toBe(201);
      expect(r.body.run).toMatchObject({ scheduleId: schedule.id, trigger: 'manual', state: 'planning', dueAt: NOW.toISOString() });
      expect(planned).toEqual([r.body.run.id]);
      const again = await api(alice).post(`/api/schedules/${schedule.id}/run-now`);
      expect(again.status).toBe(409);
      expect(again.body.error.code).toBe('RUN_IN_PROGRESS');
      expect((await db.pool.query('SELECT next_run_at FROM schedules WHERE id=$1', [schedule.id])).rows[0].next_run_at.toISOString()).toBe('2026-10-26T01:00:00.000Z');
    });

    it('does not run a cancelled schedule', async () => {
      const { schedule } = await scheduled(alice);
      await api(alice).post(`/api/schedules/${schedule.id}/cancel`, { version: 1 });
      const r = await api(alice).post(`/api/schedules/${schedule.id}/run-now`);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('SCHEDULE_CLOSED');
    });

    it('plans again only for a run that needs it', async () => {
      const { schedule } = await scheduled(alice);
      const waiting = await run(schedule.id, 'planned', { status: 'pending', expiresAt: new Date(NOW.getTime() + 600_000) });
      let r = await api(alice).post(`/api/schedule-runs/${waiting}/replan`);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('RUN_NOT_REPLANNABLE');
      const expired = await run(schedule.id, 'planned', { status: 'pending', expiresAt: new Date(NOW.getTime() - 600_000) });
      r = await api(alice).post(`/api/schedule-runs/${expired}/replan`);
      expect(r.status).toBe(201);
      expect(r.body.run).toMatchObject({ trigger: 'replan', state: 'planning' });
      expect(planned).toEqual([r.body.run.id]);
    });
  });

  describe('reading', () => {
    it('lists schedules with the last run and counts runs waiting for approval', async () => {
      const { schedule } = await scheduled(alice);
      await run(schedule.id, 'planned', { status: 'pending', expiresAt: new Date(NOW.getTime() - 600_000) });
      expect((await api(alice).get('/api/schedules/pending-count')).body).toEqual({ count: 0 });
      const waiting = await run(schedule.id, 'planned', { status: 'pending', expiresAt: new Date(NOW.getTime() + 600_000) });
      expect((await api(alice).get('/api/schedules/pending-count')).body).toEqual({ count: 1 });
      expect((await api(bob).get('/api/schedules/pending-count')).body).toEqual({ count: 0 });
      const list = (await api(alice).get('/api/schedules')).body.schedules;
      expect(list).toHaveLength(1);
      expect(list[0].lastRun).toMatchObject({ id: waiting, state: 'awaiting_approval', planStatus: 'pending' });
      const runs = (await api(alice).get(`/api/schedules/${schedule.id}/runs?limit=20`)).body.runs;
      expect(runs.map((r: any) => r.state)).toEqual(['awaiting_approval', 'expired']);
    });

    it('derives the state of a run from the latest plan of its conversation', async () => {
      const { schedule } = await scheduled(alice);
      const id = await run(schedule.id, 'planned', { status: 'superseded', expiresAt: new Date(NOW.getTime() + 600_000) });
      const convId = (await db.pool.query('SELECT conv_id FROM schedule_runs WHERE id=$1', [id])).rows[0].conv_id;
      await db.pool.query("INSERT INTO plans(conv_id,plan_json,plan_hash,expires_at,status) VALUES($1,'{}','h2',$2,'completed')", [convId, new Date(NOW.getTime() + 600_000)]);
      const runs = (await api(alice).get(`/api/schedules/${schedule.id}/runs`)).body.runs;
      expect(runs[0]).toMatchObject({ id, state: 'approved', planStatus: 'completed' });
    });
  });

  describe('ownership', () => {
    it('answers 404 to another member and to malformed ids, and changes nothing', async () => {
      const { convId, schedule } = await scheduled(alice);
      const messageId = await propose(convId, create({ action: 'update', name: 'Của Bob' }), schedule.id, 1);
      const runId = await run(schedule.id, 'missed');
      const calls = [
        api(bob).post(`/api/conversations/${convId}/schedule-proposals/${messageId}/confirm`),
        api(bob).post(`/api/schedules/${schedule.id}/pause`, { version: 1 }),
        api(bob).post(`/api/schedules/${schedule.id}/cancel`, { version: 1 }),
        api(bob).post(`/api/schedules/${schedule.id}/run-now`),
        api(bob).post(`/api/schedule-runs/${runId}/replan`),
        api(bob).get(`/api/schedules/${schedule.id}/runs`),
        api(alice).post('/api/schedules/not-a-uuid/pause', { version: 1 }),
        api(alice).get('/api/schedules/not-a-uuid/runs'),
        api(alice).post('/api/schedule-runs/not-a-uuid/replan'),
      ];
      const statuses = (await Promise.all(calls)).map((r) => r.status);
      expect(statuses).toEqual(calls.map(() => 404));
      expect((await api(bob).get('/api/schedules')).body.schedules).toEqual([]);
      expect((await db.pool.query('SELECT name, version, status FROM schedules WHERE id=$1', [schedule.id])).rows[0]).toEqual({ name: 'Lịch họp hằng ngày', version: 1, status: 'active' });
      expect(planned).toEqual([]);
    });

    it('requires a signed-in member', async () => {
      expect((await request(app).get('/api/schedules')).status).toBe(401);
    });

    it('checks the session only for schedule paths, not again for other /api requests', async () => {
      let checks = 0;
      const sessions = db.users.sessions;
      const counted = createApp({ jwtSecret: secret, userRepo: db.users, schedules: { service: new ScheduleService({ pool: db.pool, timeZone: VN }) },
        sessionRepo: { findActiveUser: (...args: Parameters<typeof sessions.findActiveUser>) => { checks++; return sessions.findActiveUser(...args); } } } as any);
      await request(counted).get('/api/not-a-schedule-path').set('Authorization', bearer(alice));
      expect(checks).toBe(0);
      expect((await request(counted).get('/api/schedules').set('Authorization', bearer(alice))).status).toBe(200);
      expect(checks).toBe(1);
    });
  });

  describe('generic digest confirm request validation', () => {
    it.each([
      ['uppercase hex', 'A'.repeat(64)],
      ['too short', 'a'.repeat(63)],
      ['too long', 'a'.repeat(65)],
      ['non-hex', 'z'.repeat(64)],
      ['empty string', ''],
      ['number', 12345],
    ])('returns 400 INVALID_CONFIG_HASH when expectedConfigHash is %s', async (_label, expectedConfigHash) => {
      const convId = await conversation(alice);
      const messageId = await propose(convId, create());
      const r = await api(alice).post(`/api/conversations/${convId}/schedule-proposals/${messageId}/confirm`, {
        approvalMode: 'auto_digest',
        expectedConfigHash,
      });
      expect(r.status).toBe(400);
      expect(r.body.error?.code).toBe('INVALID_CONFIG_HASH');
    });

    it.each([
      ['config', { config: { version: 1 } }],
      ['digestConfig', { digestConfig: { version: 1 } }],
      ['digest_config', { digest_config: { version: 1 } }],
      ['sources', { sources: [] }],
      ['destination', { destination: { pluginId: 'slack' } }],
      ['configHash', { configHash: 'a'.repeat(64) }],
    ])('returns 400 BAD_REQUEST when client injects %s into confirm body', async (_label, body) => {
      const convId = await conversation(alice);
      const messageId = await propose(convId, create());
      const r = await api(alice).post(`/api/conversations/${convId}/schedule-proposals/${messageId}/confirm`, body);
      expect(r.status).toBe(400);
      expect(r.body.error?.code).toBe('BAD_REQUEST');
    });

    it('returns 400 BAD_REQUEST when reauthorize-preview focus is not a string', async () => {
      const { schedule } = await scheduled(alice);
      const r = await api(alice).post(`/api/schedules/${schedule.id}/reauthorize-preview`, { focus: 42 });
      expect(r.status).toBe(400);
      expect(r.body.error?.code).toBe('BAD_REQUEST');
    });
  });

  describe('generic digest refresh-preview request validation', () => {
    const validHash = 'a'.repeat(64);

    it.each([
      ['missing', { includeAiSummary: true }],
      ['uppercase hex', { expectedConfigHash: 'A'.repeat(64), includeAiSummary: true }],
      ['too short', { expectedConfigHash: 'a'.repeat(63), includeAiSummary: true }],
      ['too long', { expectedConfigHash: 'a'.repeat(65), includeAiSummary: true }],
      ['non-hex', { expectedConfigHash: 'z'.repeat(64), includeAiSummary: true }],
      ['empty string', { expectedConfigHash: '', includeAiSummary: true }],
      ['number', { expectedConfigHash: 12345, includeAiSummary: true }],
      ['null', { expectedConfigHash: null, includeAiSummary: true }],
    ])('returns 400 INVALID_CONFIG_HASH when expectedConfigHash is %s', async (_label, body) => {
      const convId = await conversation(alice);
      const messageId = await propose(convId, create());
      const r = await api(alice).post(
        `/api/conversations/${convId}/schedule-proposals/${messageId}/refresh-preview`,
        body,
      );
      expect(r.status).toBe(400);
      expect(r.body.error?.code).toBe('INVALID_CONFIG_HASH');
    });

    it.each([
      ['missing', { expectedConfigHash: validHash }],
      ['string', { expectedConfigHash: validHash, includeAiSummary: 'true' }],
      ['number', { expectedConfigHash: validHash, includeAiSummary: 1 }],
      ['null', { expectedConfigHash: validHash, includeAiSummary: null }],
      ['object', { expectedConfigHash: validHash, includeAiSummary: {} }],
    ])('returns 400 BAD_REQUEST when includeAiSummary is %s', async (_label, body) => {
      const convId = await conversation(alice);
      const messageId = await propose(convId, create());
      const r = await api(alice).post(
        `/api/conversations/${convId}/schedule-proposals/${messageId}/refresh-preview`,
        body,
      );
      expect(r.status).toBe(400);
      expect(r.body.error?.code).toBe('BAD_REQUEST');
    });

    it.each([
      ['number', 42],
      ['null', null],
      ['boolean', true],
      ['object', { text: 'focus' }],
      ['array', ['focus']],
      ['NUL byte', 'blockers\u0000test'],
      ['C0 BEL control char', 'alert\u0007bell'],
      ['C0 ESC control char', 'esc\u001bseq'],
      ['DEL control char', 'del\u007fchar'],
      ['over 500 trimmed chars', 'a'.repeat(501)],
      ['over 2000 raw whitespace chars', ' '.repeat(2001)],
    ])('returns 400 BAD_REQUEST when focus is %s', async (_label, focus) => {
      const convId = await conversation(alice);
      const messageId = await propose(convId, create());
      const r = await api(alice).post(
        `/api/conversations/${convId}/schedule-proposals/${messageId}/refresh-preview`,
        { expectedConfigHash: validHash, includeAiSummary: true, focus },
      );
      expect(r.status).toBe(400);
      expect(r.body.error?.code).toBe('BAD_REQUEST');
    });

    it.each([
      ['config', { config: { version: 1 } }],
      ['digestConfig', { digestConfig: { version: 1 } }],
      ['digest_config', { digest_config: { version: 1 } }],
      ['recurrence', { recurrence: { type: 'daily', time: '09:00' } }],
      ['sources', { sources: [] }],
      ['destination', { destination: { pluginId: 'slack' } }],
      ['scheduleId', { scheduleId: '00000000-0000-4000-8000-000000000001' }],
      ['baseVersion', { baseVersion: 1 }],
      ['reauthorize', { reauthorize: true }],
      ['timeZone', { timeZone: 'UTC' }],
      ['approvalMode', { approvalMode: 'auto_digest' }],
      ['configHash', { configHash: validHash }],
      ['unknown extra key', { extraField: 'nope' }],
    ])('returns 400 BAD_REQUEST when client sends disallowed key %s', async (_label, extra) => {
      const convId = await conversation(alice);
      const messageId = await propose(convId, create());
      const r = await api(alice).post(
        `/api/conversations/${convId}/schedule-proposals/${messageId}/refresh-preview`,
        { expectedConfigHash: validHash, includeAiSummary: true, ...extra },
      );
      expect(r.status).toBe(400);
      expect(r.body.error?.code).toBe('BAD_REQUEST');
    });

    it('returns 404 for non-owner and malformed ids on refresh-preview', async () => {
      const convId = await conversation(alice);
      const messageId = await propose(convId, create());
      const body = { expectedConfigHash: validHash, includeAiSummary: true };
      const [otherUser, badConv, badMsg] = await Promise.all([
        api(bob).post(`/api/conversations/${convId}/schedule-proposals/${messageId}/refresh-preview`, body),
        api(alice).post(`/api/conversations/not-a-uuid/schedule-proposals/${messageId}/refresh-preview`, body),
        api(alice).post(`/api/conversations/${convId}/schedule-proposals/not-a-uuid/refresh-preview`, body),
      ]);
      expect(otherUser.status).toBe(404);
      expect(badConv.status).toBe(404);
      expect(badMsg.status).toBe(404);
    });

    it('expiresWhileWaitingForConversationLock (refresh): forwards live route clock to refreshGenericDigestPreview and rejects 409 STALE_PROPOSAL without writing proposal B', async () => {
      const registry = new PluginRegistry();
      const trelloPlugin: ServicePlugin = {
        id: 'trello',
        kind: 'native',
        displayName: 'Trello',
        description: 'Trello source',
        ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
        resolveRuntime: async () => null,
        digestSource: {
          supportedWorkspaceModes: ['personal'],
          readItems: async () => ({ items: [] }),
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
          supportedWorkspaceModes: ['personal'],
          deliver: async () => ({ externalId: 'ts-123' }),
        },
      };
      registry.register(trelloPlugin);
      registry.register(slackPlugin);

      const bindingResolver: GenericDigestBindingResolver = {
        resolveSource: async () => ({
          ok: true,
          binding: {
            pluginId: 'trello',
            bindingKey: 'native:trello',
            credentialId: 'cred-trello-1',
            identityVersion: 1,
            scopeHash: 'scope-trello-1',
          },
          params: {},
        }),
        resolveDestination: async () => ({
          ok: true,
          binding: {
            pluginId: 'slack',
            bindingKey: 'native:slack',
            credentialId: 'cred-slack-1',
            identityVersion: 1,
            scopeHash: 'scope-slack-1',
          },
          target: { channelId: 'C12345' },
        }),
      };

      const v1Service = new ScheduleService({
        pool: db.pool,
        timeZone: VN,
        pluginRegistry: registry,
        genericDigestCreateEnabled: true,
        genericDigestBindingResolver: bindingResolver,
      });
      const v1App = createApp({
        jwtSecret: secret,
        userRepo: db.users,
        pool: db.pool,
        schedules: {
          service: v1Service,
          pool: db.pool,
          clock: () => now,
          emit: async (convId: string, event: string, payload: any) => {
            events.push({ convId, event, payload, committed: true });
          },
        },
      } as any);

      const convId = await conversation(alice);
      const proposal = create();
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
                credentialId: 'cred-trello-1',
                identityVersion: 1,
                scopeHash: 'scope-trello-1',
              },
              params: {},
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
            target: { channelId: 'C12345' },
          },
          includeAiSummary: false,
        },
        recurrence: proposal.recurrence!,
        plugins: registry.list(),
        now: new Date(NOW),
        timeZone: VN,
      });
      expect(candidate.canAutoDigest).toBe(true);
      if (!candidate.canAutoDigest) return;

      const expiresMs = NOW.getTime() + 1_500;
      const msg = await new MessageRepo(db.pool).createMessage(convId, 'assistant', proposal.summary, {
        type: 'schedule_proposal',
        proposal,
        scheduleId: null,
        baseVersion: null,
        services: ['trello', 'slack'],
        nextRuns: [],
        timeZone: VN,
        previous: null,
        expiresAt: new Date(expiresMs).toISOString(),
        digestCandidate: candidate,
      } as ScheduleProposalMetadata);

      const blocker = await db.pool.connect();
      const observer = await db.pool.connect();
      let refreshPromise: Promise<request.Response> | undefined;
      try {
        await blocker.query('BEGIN');
        const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await blocker.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [convId]);

        events.length = 0;
        refreshPromise = request(v1App)
          .post(`/api/conversations/${convId}/schedule-proposals/${msg.id}/refresh-preview`)
          .set('Authorization', bearer(alice))
          .send({
            expectedConfigHash: candidate.configHash,
            includeAiSummary: true,
            focus: `Focus-${randomUUID().slice(0, 6)}`,
          })
          .then((res) => res);

        await waitForBlockedByPid(observer, blockerPid);
        now = new Date(expiresMs);
        await blocker.query('COMMIT');

        const res = await refreshPromise;
        expect(res.status).toBe(409);
        expect(res.body.error?.code).toBe('STALE_PROPOSAL');
        expect(
          (
            await db.pool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_proposal'`,
              [convId],
            )
          ).rows[0]!.n,
        ).toBe(1);
        expect(events).toHaveLength(0);
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        if (refreshPromise) await refreshPromise.catch(() => undefined);
        blocker.release();
        observer.release();
      }
    }, 15_000);

    it('reauthorize-preview forwards live route clock across conversation lock wait and direct service call falls back to live system clock when clock is omitted', async () => {
      const registry = new PluginRegistry();
      const trelloPlugin: ServicePlugin = {
        id: 'trello',
        kind: 'native',
        displayName: 'Trello',
        description: 'Trello source',
        ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
        resolveRuntime: async () => null,
        digestSource: {
          supportedWorkspaceModes: ['personal'],
          readItems: async () => ({ items: [] }),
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
          supportedWorkspaceModes: ['personal'],
          deliver: async () => ({ externalId: 'ts-123' }),
        },
      };
      registry.register(trelloPlugin);
      registry.register(slackPlugin);

      const bindingResolver: GenericDigestBindingResolver = {
        resolveSource: async () => ({
          ok: true,
          binding: {
            pluginId: 'trello',
            bindingKey: 'native:trello',
            credentialId: 'cred-trello-1',
            identityVersion: 1,
            scopeHash: 'scope-trello-1',
          },
          params: {},
        }),
        resolveDestination: async () => ({
          ok: true,
          binding: {
            pluginId: 'slack',
            bindingKey: 'native:slack',
            credentialId: 'cred-slack-1',
            identityVersion: 1,
            scopeHash: 'scope-slack-1',
          },
          target: { channelId: 'C12345' },
        }),
      };

      // Service constructed WITHOUT a fixed clock so route forwarding vs live fallback are both tested genuinely.
      const v1Service = new ScheduleService({
        pool: db.pool,
        timeZone: VN,
        pluginRegistry: registry,
        genericDigestCreateEnabled: true,
        genericDigestBindingResolver: bindingResolver,
      });
      const v1App = createApp({
        jwtSecret: secret,
        userRepo: db.users,
        pool: db.pool,
        schedules: {
          service: v1Service,
          pool: db.pool,
          clock: () => now,
        },
      } as any);

      const convId = await conversation(alice);
      const proposal = create();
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
                credentialId: 'cred-trello-1',
                identityVersion: 1,
                scopeHash: 'scope-trello-1',
              },
              params: {},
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
            target: { channelId: 'C12345' },
          },
          includeAiSummary: false,
        },
        recurrence: proposal.recurrence!,
        plugins: registry.list(),
        now: new Date(NOW),
        timeZone: VN,
      });
      expect(candidate.canAutoDigest).toBe(true);
      if (!candidate.canAutoDigest) return;

      const scheduleId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedules(
             user_id, conv_id, name, request, recurrence, services, status, pause_reason, next_run_at,
             workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
           )
           VALUES (
             $1, $2, 'Lịch họp V1', 'Gửi lịch họp', $3::jsonb, ARRAY['trello','slack'],
             'paused', 'REAUTH_REQUIRED', NULL, 'personal', NULL, 'digest', $4::jsonb, $5, now()
           )
           RETURNING id`,
          [alice.id, convId, JSON.stringify(proposal.recurrence), JSON.stringify(candidate.config), candidate.configHash],
        )
      ).rows[0]!.id;

      // 1. Route forwards live `clock` so advancing `now` while waiting behind conversation lock shifts `expiresAt` to post-lock `decisionAt`.
      const preLockNow = new Date(NOW);
      const postLockNow = new Date(NOW.getTime() + 10 * 60_000);
      now = preLockNow;

      const blocker = await db.pool.connect();
      const observer = await db.pool.connect();
      let reauthPromise: Promise<request.Response> | undefined;
      try {
        await blocker.query('BEGIN');
        const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
        await blocker.query('SELECT id FROM conversations WHERE id = $1 FOR UPDATE', [convId]);

        reauthPromise = request(v1App)
          .post(`/api/schedules/${scheduleId}/reauthorize-preview`)
          .set('Authorization', bearer(alice))
          .send({})
          .then((res) => res);

        await waitForBlockedByPid(observer, blockerPid);
        now = postLockNow;
        await blocker.query('COMMIT');

        const res = await reauthPromise;
        expect(res.status).toBe(200);
        // Proposal TTL is 15 minutes from post-lock decisionAt, NOT from preLockNow.
        expect(Date.parse(res.body.expiresAt)).toBe(postLockNow.getTime() + 15 * 60_000);
      } finally {
        await blocker.query('ROLLBACK').catch(() => undefined);
        if (reauthPromise) await reauthPromise.catch(() => undefined);
        blocker.release();
        observer.release();
      }

      // 2. Direct service call omitting `clock` (and service has no `this.clock`) evaluates decisionAt from live Date, NOT stale pre-lock `now`.
      const stalePast = new Date('2020-01-01T00:00:00.000Z');
      const beforeLiveMs = Date.now();
      const directPreview = await v1Service.createReauthorizePreview({
        userId: alice.id,
        scheduleId,
        now: stalePast,
      });
      const afterLiveMs = Date.now();
      const directExpiresMs = Date.parse(directPreview.expiresAt);
      expect(directExpiresMs).toBeGreaterThanOrEqual(beforeLiveMs + 15 * 60_000 - 1_000);
      expect(directExpiresMs).toBeLessThanOrEqual(afterLiveMs + 15 * 60_000 + 1_000);
    }, 15_000);

    it('resolves V1 generic digest needs_attention via mark_sent and blocks regular replan over HTTP routes', async () => {
      const registry = new PluginRegistry();
      const trelloPlugin: ServicePlugin = {
        id: 'trello',
        kind: 'native',
        displayName: 'Trello',
        description: 'Trello source',
        ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
        resolveRuntime: async () => null,
        digestSource: {
          supportedWorkspaceModes: ['personal', 'organization'],
          normalizeParams: (p) => p,
          validateParams: () => null,
          readItems: async () => ({ items: [] }),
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
          normalizeTarget: (t) => t,
          validateTarget: () => null,
          deliver: async () => ({ externalId: 'should-not-be-called' }),
        },
      };
      registry.register(trelloPlugin);
      registry.register(slackPlugin);

      const v1Service = new ScheduleService({
        pool: db.pool,
        timeZone: VN,
        pluginRegistry: registry,
        genericDigestCreateEnabled: true,
        runner: { planNow: async (id: string) => { planned.push(id); } },
      });
      const v1App = createApp({
        jwtSecret: secret,
        userRepo: db.users,
        pool: db.pool,
        schedules: {
          service: v1Service,
          pool: db.pool,
          clock: () => now,
        },
      } as any);

      const convId = await conversation(alice);
      const proposal = create();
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
                credentialId: 'cred-trello-1',
                identityVersion: 1,
                scopeHash: 'scope-trello-1',
              },
              params: {},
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
            target: { channelId: 'C_ROUTE_1' },
          },
          includeAiSummary: false,
        },
        recurrence: proposal.recurrence!,
        plugins: registry.list(),
        now: new Date(NOW),
        timeZone: VN,
      });
      expect(candidate.canAutoDigest).toBe(true);
      if (!candidate.canAutoDigest) return;

      const scheduleId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedules(
             user_id, conv_id, name, request, recurrence, services, status, next_run_at,
             workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
           )
           VALUES (
             $1, $2, 'Lịch V1 Route', 'Gửi báo cáo V1', $3::jsonb, ARRAY['trello','slack'],
             'active', $4, 'personal', NULL, 'digest', $5::jsonb, $6, now()
           )
           RETURNING id`,
          [alice.id, convId, JSON.stringify(proposal.recurrence), new Date(NOW.getTime() + 86_400_000), JSON.stringify(candidate.config), candidate.configHash],
        )
      ).rows[0]!.id;

      const runConvId = await conversation(alice);
      const runId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedule_runs(
             schedule_id, schedule_version, trigger, due_at, status, conv_id,
             delivery_started_at, dispatched_config, dispatched_config_hash, error
           )
           VALUES ($1, 1, 'scheduled', $2, 'needs_attention', $3, $2, $4::jsonb, $5, 'DIGEST_DELIVERY_UNKNOWN: uncertain')
           RETURNING id`,
          [scheduleId, NOW, runConvId, JSON.stringify(candidate.config), candidate.configHash],
        )
      ).rows[0]!.id;

      // Regular replan MUST be blocked with 409 RUN_NOT_REPLANNABLE
      const replanRes = await request(v1App)
        .post(`/api/schedule-runs/${runId}/replan`)
        .set('Authorization', bearer(alice))
        .send({});
      expect(replanRes.status).toBe(409);
      expect(replanRes.body.error.code).toBe('RUN_NOT_REPLANNABLE');

      // mark_sent succeeds over HTTP route
      const markRes = await request(v1App)
        .post(`/api/schedule-runs/${runId}/resolve-delivery`)
        .set('Authorization', bearer(alice))
        .send({ resolution: 'mark_sent' });
      expect(markRes.status, JSON.stringify(markRes.body)).toBe(200);
      expect(markRes.body.run).toMatchObject({
        id: runId,
        state: 'digest_sent',
        deliveryResolution: 'confirmed_sent',
        deliveryResolvedBy: alice.id,
        delivery: {
          kind: 'digest',
          destinationPluginId: 'slack',
          target: { channelId: 'C_ROUTE_1' },
        },
      });
      expect('externalId' in markRes.body.run.delivery).toBe(false);
      expect(planned).toEqual([]);
    }, 15_000);

    it('P2-04: when genericDigestCreateEnabled=false, HTTP routes still allow reauthorize, refresh-preview, confirm, and retry_new_run for existing V1 while blocking new V1 confirm', async () => {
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
          readItems: async () => ({ items: [] }),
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
          deliver: async () => ({ externalId: '1700000000.000100' }),
        },
      };
      const registry = new PluginRegistry();
      registry.register(trelloPlugin);
      registry.register(slackPlugin);

      const bindingResolver: GenericDigestBindingResolver = {
        async resolveSource(req) {
          return {
            ok: true,
            binding: {
              pluginId: req.plugin.id,
              bindingKey: `native:${req.plugin.id}`,
              credentialId: 'cred-trello-off',
              identityVersion: 1,
              scopeHash: 'scope-trello-off',
            },
            params: {},
          };
        },
        async resolveDestination(req) {
          return {
            ok: true,
            binding: {
              pluginId: req.plugin.id,
              bindingKey: `native:${req.plugin.id}`,
              credentialId: 'cred-slack-off',
              identityVersion: 1,
              scopeHash: 'scope-slack-off',
            },
            target: { channelId: 'C_OFF_1' },
          };
        },
      };

      const offService = new ScheduleService({
        pool: db.pool,
        timeZone: VN,
        runner: { planNow: async (id) => { planned.push(id); } },
        genericDigestCreateEnabled: false,
        pluginRegistry: registry,
        genericDigestBindingResolver: bindingResolver,
        clock: () => now,
      });
      const offApp = createApp({
        jwtSecret: secret,
        userRepo: db.users,
        pool: db.pool,
        schedules: {
          service: offService,
          pool: db.pool,
          clock: () => now,
        },
      } as any);

      const proposal = create();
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
                credentialId: 'cred-trello-off',
                identityVersion: 1,
                scopeHash: 'scope-trello-off',
              },
              params: {},
            },
          ],
          destination: {
            pluginId: 'slack',
            binding: {
              pluginId: 'slack',
              bindingKey: 'native:slack',
              credentialId: 'cred-slack-off',
              identityVersion: 1,
              scopeHash: 'scope-slack-off',
            },
            target: { channelId: 'C_OFF_1' },
          },
          includeAiSummary: false,
        },
        recurrence: proposal.recurrence!,
        plugins: registry.list(),
        now: new Date(NOW),
        timeZone: VN,
      });
      expect(candidate.canAutoDigest).toBe(true);
      if (!candidate.canAutoDigest) return;

      // 1. Direct HTTP confirm of a NEW V1 proposal -> 409 DIGEST_NOT_ELIGIBLE, 0 schedules created
      const newConvId = await conversation(alice);
      const newMsgId = (
        await new MessageRepo(db.pool).createMessage(newConvId, 'assistant', proposal.summary, {
          type: 'schedule_proposal',
          proposal,
          scheduleId: null,
          baseVersion: null,
          services: ['trello', 'slack'],
          nextRuns: [],
          timeZone: VN,
          previous: null,
          digestCandidate: candidate,
          expiresAt: new Date(NOW.getTime() + 15 * 60_000).toISOString(),
        } satisfies ScheduleProposalMetadata)
      ).id;
      const blockedCreate = await request(offApp)
        .post(`/api/conversations/${newConvId}/schedule-proposals/${newMsgId}/confirm`)
        .set('Authorization', bearer(alice))
        .send({ approvalMode: 'auto_digest', expectedConfigHash: candidate.configHash });
      expect(blockedCreate.status).toBe(409);
      expect(blockedCreate.body.error.code).toBe('DIGEST_NOT_ELIGIBLE');
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [newConvId])).rows[0].n).toBe(0);

      // 2. Existing V1 schedule: reauthorize -> refresh-preview -> confirm succeeds over HTTP
      const existingConvId = await conversation(alice);
      const scheduleId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedules(
             user_id, conv_id, name, request, recurrence, services, status, next_run_at,
             workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
           )
           VALUES (
             $1, $2, 'Lịch V1 Off', 'Gửi báo cáo V1', $3::jsonb, ARRAY['trello','slack'],
             'active', $4, 'personal', NULL, 'digest', $5::jsonb, $6, now()
           )
           RETURNING id`,
          [alice.id, existingConvId, JSON.stringify(proposal.recurrence), new Date(NOW.getTime() + 86_400_000), JSON.stringify(candidate.config), candidate.configHash],
        )
      ).rows[0]!.id;

      const reauthRes = await request(offApp)
        .post(`/api/schedules/${scheduleId}/reauthorize-preview`)
        .set('Authorization', bearer(alice))
        .send({});
      expect(reauthRes.status, JSON.stringify(reauthRes.body)).toBe(200);

      const refreshRes = await request(offApp)
        .post(`/api/conversations/${existingConvId}/schedule-proposals/${reauthRes.body.proposalMessageId}/refresh-preview`)
        .set('Authorization', bearer(alice))
        .send({
          expectedConfigHash: reauthRes.body.candidate.configHash,
          includeAiSummary: true,
          focus: 'Chỉ mục quan trọng',
        });
      expect(refreshRes.status, JSON.stringify(refreshRes.body)).toBe(200);
      const refreshedHash = refreshRes.body.metadata?.digestCandidate?.configHash;
      expect(refreshedHash).toBeTruthy();
      expect(refreshedHash).not.toBe(candidate.configHash);

      const confirmRes = await request(offApp)
        .post(`/api/conversations/${existingConvId}/schedule-proposals/${refreshRes.body.proposalMessageId}/confirm`)
        .set('Authorization', bearer(alice))
        .send({
          approvalMode: 'auto_digest',
          expectedConfigHash: refreshedHash,
        });
      expect(confirmRes.status, JSON.stringify(confirmRes.body)).toBe(200);
      expect(confirmRes.body.schedule.id).toBe(scheduleId);
      expect(confirmRes.body.schedule.digest?.config?.configHash).toBe(refreshedHash);
      expect((await db.pool.query('SELECT count(*)::int AS n FROM schedules WHERE conv_id=$1', [existingConvId])).rows[0].n).toBe(1);

      // 3. Uncertain V1 delivery: retry_new_run succeeds over HTTP even when flag is OFF
      const runConvId = await conversation(alice);
      const updatedRow = (
        await db.pool.query('SELECT version, digest_config, digest_config_hash FROM schedules WHERE id=$1', [scheduleId])
      ).rows[0];
      const runId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedule_runs(
             schedule_id, schedule_version, trigger, due_at, status, conv_id,
             delivery_started_at, dispatched_config, dispatched_config_hash, error
           )
           VALUES ($1, $2, 'scheduled', $3, 'needs_attention', $4, $3, $5::jsonb, $6, 'DIGEST_DELIVERY_UNKNOWN: uncertain')
           RETURNING id`,
          [scheduleId, updatedRow.version, NOW, runConvId, JSON.stringify(updatedRow.digest_config), updatedRow.digest_config_hash],
        )
      ).rows[0]!.id;

      const retryRes = await request(offApp)
        .post(`/api/schedule-runs/${runId}/resolve-delivery`)
        .set('Authorization', bearer(alice))
        .send({ resolution: 'retry_new_run', confirmDuplicateRisk: true });
      expect(retryRes.status, JSON.stringify(retryRes.body)).toBe(200);
      expect(retryRes.body.followUpRun?.id).toBeTruthy();
      expect(planned).toContain(retryRes.body.followUpRun.id);
    }, 15_000);

    it('exposes strictly filtered dispatchedTarget on needs_attention and retried_new_run V1 runs without leaking config, bindings, or secrets', async () => {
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
          readItems: async () => ({ items: [] }),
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
          deliver: async () => ({ externalId: '1700000000.000200' }),
        },
      };
      const registry = new PluginRegistry();
      registry.register(trelloPlugin);
      registry.register(slackPlugin);

      const bindingResolver: GenericDigestBindingResolver = {
        async resolveSource(req) {
          return {
            ok: true,
            binding: {
              pluginId: req.plugin.id,
              bindingKey: `native:${req.plugin.id}`,
              credentialId: 'cred-trello-snap',
              identityVersion: 1,
              scopeHash: 'scope-trello-snap',
            },
            params: {},
          };
        },
        async resolveDestination(req) {
          return {
            ok: true,
            binding: {
              pluginId: req.plugin.id,
              bindingKey: `native:${req.plugin.id}`,
              credentialId: 'cred-slack-snap',
              identityVersion: 1,
              scopeHash: 'scope-slack-snap',
            },
            target: { channelId: 'C_SNAP_ORIG', channelName: 'kenh-goc' },
          };
        },
      };

      const snapService = new ScheduleService({
        pool: db.pool,
        timeZone: VN,
        runner: { planNow: async (id) => { planned.push(id); } },
        genericDigestCreateEnabled: true,
        pluginRegistry: registry,
        genericDigestBindingResolver: bindingResolver,
        clock: () => now,
      });
      const snapApp = createApp({
        jwtSecret: secret,
        userRepo: db.users,
        pool: db.pool,
        schedules: {
          service: snapService,
          pool: db.pool,
          clock: () => now,
        },
      } as any);

      const proposal = create();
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
                credentialId: 'cred-trello-snap',
                identityVersion: 1,
                scopeHash: 'scope-trello-snap',
              },
              params: {},
            },
          ],
          destination: {
            pluginId: 'slack',
            binding: {
              pluginId: 'slack',
              bindingKey: 'native:slack',
              credentialId: 'cred-slack-snap',
              identityVersion: 1,
              scopeHash: 'scope-slack-snap',
            },
            target: { channelId: 'C_SNAP_ORIG', channelName: 'kenh-goc' },
          },
          includeAiSummary: false,
        },
        recurrence: proposal.recurrence!,
        plugins: registry.list(),
        now: new Date(NOW),
        timeZone: VN,
      });
      expect(candidate.canAutoDigest).toBe(true);
      if (!candidate.canAutoDigest) return;

      const convId = await conversation(alice);
      const scheduleId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedules(
             user_id, conv_id, name, request, recurrence, services, status, next_run_at,
             workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
           )
           VALUES (
             $1, $2, 'Lịch V1 Snapshot', 'Gửi báo cáo V1', $3::jsonb, ARRAY['trello','slack'],
             'active', $4, 'personal', NULL, 'digest', $5::jsonb, $6, now()
           )
           RETURNING id`,
          [alice.id, convId, JSON.stringify(proposal.recurrence), new Date(NOW.getTime() + 86_400_000), JSON.stringify(candidate.config), candidate.configHash],
        )
      ).rows[0]!.id;

      // Insert a needs_attention run whose dispatched_config has extra secret fields in target & binding
      const runConvId = await conversation(alice);
      const noisySnapshot = {
        ...candidate.config,
        destination: {
          ...candidate.config.destination,
          target: {
            channelId: 'C_SNAP_ORIG',
            channelName: 'kenh-goc',
            token: 'xoxb-secret-never-leak',
            binding: { credentialId: 'cred-secret-leak' },
            displayName: 'Bearer super_secret_token_value',
          },
        },
      };
      const runIdNoisy = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedule_runs(
             schedule_id, schedule_version, trigger, due_at, status, conv_id,
             delivery_started_at, dispatched_config, dispatched_config_hash, error
           )
           VALUES ($1, 1, 'scheduled', $2, 'needs_attention', $3, $2, $4::jsonb, $5, 'DIGEST_DELIVERY_UNKNOWN: uncertain')
           RETURNING id`,
          [scheduleId, NOW, runConvId, JSON.stringify(noisySnapshot), candidate.configHash],
        )
      ).rows[0]!.id;

      // 1. GET /api/schedules/:id/runs returns filtered dispatchedTarget even while delivery is null
      const runsRes = await request(snapApp)
        .get(`/api/schedules/${scheduleId}/runs`)
        .set('Authorization', bearer(alice));
      expect(runsRes.status).toBe(200);
      const noisyView = runsRes.body.runs.find((r: any) => r.id === runIdNoisy);
      expect(noisyView).toBeTruthy();
      expect(noisyView.delivery).toBeNull();
      expect(noisyView.dispatchedTarget).toEqual({
        destinationPluginId: 'slack',
        target: {
          channelName: 'kenh-goc',
          channelId: 'C_SNAP_ORIG',
        },
      });
      const serialized = JSON.stringify(noisyView);
      expect(serialized).not.toContain('xoxb-secret-never-leak');
      expect(serialized).not.toContain('cred-secret-leak');
      expect(serialized).not.toContain('super_secret_token_value');
      expect(serialized).not.toContain('cred-trello-snap');

      // 2. Clean snapshot run resolved via retry_new_run keeps dispatchedTarget while delivery remains null
      const cleanRunId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedule_runs(
             schedule_id, schedule_version, trigger, due_at, status, conv_id,
             delivery_started_at, dispatched_config, dispatched_config_hash, error
           )
           VALUES ($1, 1, 'scheduled', $2, 'needs_attention', $3, $2, $4::jsonb, $5, 'DIGEST_DELIVERY_UNKNOWN: uncertain')
           RETURNING id`,
          [scheduleId, new Date(NOW.getTime() + 60_000), runConvId, JSON.stringify(candidate.config), candidate.configHash],
        )
      ).rows[0]!.id;

      const retryRes = await request(snapApp)
        .post(`/api/schedule-runs/${cleanRunId}/resolve-delivery`)
        .set('Authorization', bearer(alice))
        .send({ resolution: 'retry_new_run', confirmDuplicateRisk: true });
      expect(retryRes.status, JSON.stringify(retryRes.body)).toBe(200);
      expect(retryRes.body.run.delivery).toBeNull();
      expect(retryRes.body.run.deliveryResolution).toBe('retried_new_run');
      expect(retryRes.body.run.dispatchedTarget).toEqual({
        destinationPluginId: 'slack',
        target: {
          channelName: 'kenh-goc',
          channelId: 'C_SNAP_ORIG',
        },
      });
    }, 15_000);

    it('F4 · P2-04: real wireServerGenericDigestRuntime resolver enforces pinned target verification on HTTP reauthorize while flag is off', async () => {
      const encKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const alice = await db.person('F4 Route Alice');
      const credId = randomUUID();
      await db.pool.query(
        `INSERT INTO service_credentials(id, service, user_id, workspace_id, config, status)
         VALUES ($1, 'telegram', $2, NULL, $3, 'active')`,
        [
          credId,
          alice.id,
          encryptCredentials(
            {
              telegramUserId: '500001',
              username: 'route_alice',
              selectedChats: [
                { chatId: '500001', title: 'Private', type: 'private' },
                { chatId: '-100555666777', title: 'Ops Team', type: 'supergroup' },
              ],
            },
            encKey,
          ),
        ],
      );

      let allowGroup = true;
      const wired = wireServerGenericDigestRuntime({
        pool: db.pool,
        encryptionKey: encKey,
        telegramConnection: async () => ({
          status: 'connected',
          selectedChats: allowGroup
            ? [
                { chatId: '500001', title: 'Private', type: 'private' },
                { chatId: '-100555666777', title: 'Ops Team', type: 'supergroup' },
              ]
            : [{ chatId: '500001', title: 'Private', type: 'private' }],
          connection: {
            credentialId: credId,
            telegramUserId: '500001',
            username: 'route_alice',
            chatIds: allowGroup ? ['-100555666777', '500001'] : ['500001'],
          },
        }),
      });

      const registry = new PluginRegistry();
      registry.register({
        id: 'trello',
        kind: 'native',
        displayName: 'Trello',
        description: 'Trello source',
        ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
        resolveRuntime: async () => ({
          pluginId: 'trello',
          tools: [],
          bindings: {
            'native:trello': {
              pluginId: 'trello',
              bindingKey: 'native:trello',
              credentialId: 'cred-trello-f4-route',
              identityVersion: 1,
              scopeHash: 'scope-trello-f4-route',
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        }),
        digestSource: {
          supportedWorkspaceModes: ['personal'],
          validateParams: () => null,
          readItems: async () => ({ items: [] }),
        },
      });
      registry.register({
        id: 'telegram',
        kind: 'native',
        displayName: 'Telegram',
        description: 'Telegram destination',
        ui: { category: 'chat', iconKey: 'telegram', connectMode: 'oauth2' },
        resolveRuntime: async () => ({
          pluginId: 'telegram',
          tools: [],
          bindings: {
            'native:telegram': {
              pluginId: 'telegram',
              bindingKey: 'native:telegram',
              credentialId: credId,
              identityVersion: 1,
              scopeHash: 'scope-tg-f4-route',
            },
          },
          toolBindings: {},
          createAdapter: async () => {
            throw new Error('not used');
          },
        }),
        digestDestination: wired.digestDestinations.get('telegram')!,
      });

      const resolved = await resolveGenericDigestCandidate({
        userId: alice.id,
        workspaceMode: 'personal',
        workspaceId: null,
        sourcePluginIds: ['trello'],
        destinationPluginId: 'telegram',
        request: 'Gửi bản tin Trello vào nhóm Ops Team',
        services: ['trello', 'telegram'],
        recurrence: { type: 'daily', time: '08:00' },
        plugins: registry.list(),
        bindingResolver: wired.bindingResolver,
        includeAiSummary: false,
        timeZone: VN,
      });
      expect(resolved.canAutoDigest).toBe(true);
      if (!resolved.canAutoDigest) return;
      expect(resolved.config.destination.target).toEqual({ chatId: '-100555666777' });

      const convId = await conversation(alice);
      const scheduleId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO schedules(
             user_id, conv_id, name, request, recurrence, services, status, next_run_at,
             workspace_mode, workspace_id, kind, digest_config, digest_config_hash, digest_approved_at
           )
           VALUES (
             $1, $2, 'Lịch TG F4', 'Gửi bản tin Trello vào nhóm Ops Team',
             '{"type":"daily","time":"08:00"}'::jsonb, ARRAY['trello','telegram'],
             'paused', NULL, 'personal', NULL, 'digest', $3::jsonb, $4, now()
           )
           RETURNING id`,
          [alice.id, convId, JSON.stringify(resolved.config), resolved.configHash],
        )
      ).rows[0]!.id;

      const svc = new ScheduleService({
        pool: db.pool,
        timeZone: VN,
        pluginRegistry: registry,
        genericDigestCreateEnabled: false,
        genericDigestBindingResolver: wired.bindingResolver,
        clock: () => new Date(NOW),
      });
      const routeApp = createApp({
        jwtSecret: secret,
        userRepo: db.users,
        schedules: { service: svc, clock: () => new Date(NOW), emit: () => {} },
      } as any);

      // With pinned group still allowed -> reauthorize-preview succeeds even with create flag OFF.
      const okRes = await request(routeApp)
        .post(`/api/schedules/${scheduleId}/reauthorize-preview`)
        .set('Authorization', bearer(alice))
        .send({});
      expect(okRes.status, JSON.stringify(okRes.body)).toBe(200);
      expect(okRes.body.candidate.config.destination.target).toEqual({ chatId: '-100555666777' });

      // Remove pinned group -> verify MUST fail closed (never falls back to private chat 500001).
      allowGroup = false;
      const deniedRes = await request(routeApp)
        .post(`/api/schedules/${scheduleId}/reauthorize-preview`)
        .set('Authorization', bearer(alice))
        .send({});
      expect(deniedRes.status).toBe(409);
      expect(deniedRes.body.code).toBe('REAUTHORIZATION_NOT_READY');
    }, 15_000);
  });
});
