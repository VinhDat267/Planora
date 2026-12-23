import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import type { GenericDigestConfigV1, ScheduleRecurrence } from '@wap/tool-schemas';
import {
  ScheduleRunner,
  reconcileScheduleRuns,
  type PlanRun,
  type PreparedRun,
  type RunToPlan,
  type StartedScheduleRun,
} from '../../../src/services/schedules/schedule-runner.js';
import {
  LEGACY_DIGEST_KINDS,
  resolveScheduleRoute,
} from '../../../src/services/schedules/legacy-digest-bridge.js';
import { digestHash } from '../../../src/services/schedules/generic-digest-candidate.js';
import { ScheduleService } from '../../../src/services/schedules/schedule-service.js';
import { certifyScheduleFixture } from '../../../src/services/slack/slack-schedule-origin.js';
import { createMigratedSchema } from '../../helpers/gmail-test-db.js';

const VN = 'Asia/Ho_Chi_Minh';
const daily: ScheduleRecurrence = { type: 'daily', time: '08:00' };
type Db = Awaited<ReturnType<typeof createMigratedSchema>>;
type Person = Awaited<ReturnType<Db['person']>>;

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('ScheduleRunner on PostgreSQL', () => {
  let db: Db, owner: Person, service: ScheduleService, now: Date, calls: RunToPlan[], committed: string[];
  const runners: ScheduleRunner[] = [];
  const pools: pg.Pool[] = [];

  /** A plan written with the caller's client, so it commits with the run. */
  const planned = (run: RunToPlan, convId: string): PreparedRun => ({
    async persist(client) {
      const planId = (await client.query("INSERT INTO plans(conv_id,plan_json,plan_hash,expires_at) VALUES($1,'{}','h',now()+interval '30 minutes') RETURNING id", [convId])).rows[0].id;
      return { state: 'planned', planId };
    },
    afterCommit() { committed.push(run.runId); },
  });
  const planRunOk: PlanRun = async (run, convId) => { calls.push(run); return planned(run, convId); };
  const runner = (options: Partial<ConstructorParameters<typeof ScheduleRunner>[0]> = {}) => {
    const created = new ScheduleRunner({ pool: db.pool, timeZone: VN, now: () => now, planRun: planRunOk,
      recordState: (client, row, at) => service.recordState(client, row, at), ...options });
    runners.push(created);
    return created;
  };
  const schedule = async (next: string | null, recurrence: ScheduleRecurrence = daily, who: Person = owner) => {
    const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [who.id])).rows[0].id;
    const row = (await db.pool.query(`INSERT INTO schedules(user_id,conv_id,name,request,recurrence,services,status,next_run_at)
      VALUES($1,$2,'Lịch họp','Gửi lịch họp hôm nay lên Slack #ati-test',$3,'{calendar,slack}',$4,$5) RETURNING *`,
      [who.id, convId, JSON.stringify(recurrence), next ? 'active' : 'paused', next])).rows[0];
    await certifyScheduleFixture(db.pool, row.id);
    return row;
  };
  const runs = async (scheduleId: string) => (await db.pool.query('SELECT * FROM schedule_runs WHERE schedule_id=$1 ORDER BY created_at, id', [scheduleId])).rows;
  const scheduleRow = async (id: string) => (await db.pool.query('SELECT * FROM schedules WHERE id=$1', [id])).rows[0];
  const messages = async (convId: string) => (await db.pool.query('SELECT role, content, metadata FROM messages WHERE conv_id=$1 ORDER BY created_at, id', [convId])).rows;
  const secondPool = async () => {
    const schema = (await db.pool.query('SELECT current_schema() AS s')).rows[0].s;
    const url = new URL(process.env.DATABASE_URL || 'postgresql://ati_v3:ati_v3_local_only@127.0.0.1:55533/ati_v3');
    url.searchParams.set('options', `-c search_path=${schema}`);
    const pool = new pg.Pool({ connectionString: url.href });
    pools.push(pool);
    return pool;
  };

  beforeAll(async () => { db = await createMigratedSchema('schedule_runner'); });
  beforeEach(async () => {
    // Each case sees only its own schedules: a leftover due schedule would be ticked too.
    await db.pool.query('DELETE FROM schedule_runs; DELETE FROM schedules;');
    owner = await db.person('Chủ lịch');
    service = new ScheduleService({ pool: db.pool, timeZone: VN });
    now = new Date('2026-10-25T01:00:30.000Z'); // 08:00:30 in Viet Nam, Sunday 25/10/2026
    calls = []; committed = [];
  });
  afterEach(async () => { for (const r of runners.splice(0)) await r.stop(); });
  afterAll(async () => { for (const p of pools) await p.end(); await db?.close(); });

  describe('a tick', () => {
    it('plans a due run in its own conversation and moves the schedule on', async () => {
      const s = await schedule('2026-10-25T01:00:00.000Z');
      await runner().tick();
      const [run] = await runs(s.id);
      expect(run).toMatchObject({ status: 'planned', trigger: 'scheduled', schedule_version: 1, missed_count: 0 });
      expect(run.due_at.toISOString()).toBe('2026-10-25T01:00:00.000Z');
      expect((await scheduleRow(s.id)).next_run_at.toISOString()).toBe('2026-10-26T01:00:00.000Z');
      expect(calls).toEqual([expect.objectContaining({ runId: run.id, scheduleId: s.id, scheduleVersion: 1, userId: owner.id,
        name: 'Lịch họp', request: 'Gửi lịch họp hôm nay lên Slack #ati-test', trigger: 'scheduled' })]);
      const conv = (await db.pool.query('SELECT user_id, title FROM conversations WHERE id=$1', [run.conv_id])).rows[0];
      expect(conv).toEqual({ user_id: owner.id, title: 'Lịch: Lịch họp · 25/10 08:00' });
      expect(await messages(run.conv_id)).toEqual([{ role: 'user',
        content: 'Gửi lịch họp hôm nay lên Slack #ati-test\n\n(Lượt chạy theo lịch "Lịch họp" lúc 25/10 08:00.)',
        metadata: { type: 'schedule_run', scheduleId: s.id, runId: run.id, name: 'Lịch họp', dueAt: '2026-10-25T01:00:00.000Z', trigger: 'scheduled' } }]);
      expect(committed).toEqual([run.id]);
    });

    it('calls afterCommit only after the transaction that wrote the plan committed', async () => {
      const s = await schedule('2026-10-25T01:00:00.000Z');
      // Observe the real clients the runner uses: every COMMIT they send, in order.
      const order: string[] = [];
      const wrapped = new WeakSet<object>();
      const observed = new Proxy(db.pool, { get(target, prop, receiver) {
        if (prop !== 'connect') return Reflect.get(target, prop, receiver);
        return async () => {
          const client = await target.connect();
          if (!wrapped.has(client)) {
            wrapped.add(client);
            const query = client.query.bind(client) as (...args: unknown[]) => unknown;
            (client as any).query = (...args: unknown[]) => { if (args[0] === 'COMMIT') order.push('COMMIT'); return query(...args); };
          }
          return client;
        };
      } });
      await runner({ pool: observed, planRun: async (run, convId) => ({
        persist: async (client) => { order.push('persist'); return planned(run, convId).persist(client); },
        afterCommit: () => { order.push('afterCommit'); } }) }).tick();
      expect(order.slice(-3)).toEqual(['persist', 'COMMIT', 'afterCommit']);
      expect((await runs(s.id))[0].status).toBe('planned');
    });

    it('creates one run per scheduled time when two processes tick together', async () => {
      const s = await schedule('2026-10-25T01:00:00.000Z');
      const other = runner({ pool: await secondPool() });
      await Promise.all([runner().tick(), other.tick()]);
      expect(await runs(s.id)).toHaveLength(1);
      expect(calls).toHaveLength(1);
    });

    it('never waits for a schedule another process holds and still plans the next due schedule', async () => {
      const s1 = await schedule('2026-10-25T01:00:00.000Z');
      const s2 = await schedule('2026-10-25T01:00:05.000Z');
      const holder = await (await secondPool()).connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM schedules WHERE id=$1 FOR UPDATE', [s1.id]);
        let guardTimer: ReturnType<typeof setTimeout> | undefined;
        const outcome = await Promise.race([
          runner().tick().then(() => 'done'),
          new Promise((r) => {
            guardTimer = setTimeout(() => r('blocked'), 2000);
          }),
        ]).finally(() => {
          if (guardTimer) clearTimeout(guardTimer);
        });
        expect(outcome).toBe('done');
        expect(await runs(s1.id)).toHaveLength(0);
        expect((await runs(s2.id)).map((r) => r.status)).toEqual(['planned']);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    });

    it('still plans a run that is late by less than 10 minutes', async () => {
      const s = await schedule('2026-10-25T01:00:00.000Z');
      now = new Date('2026-10-25T01:09:59.000Z');
      await runner().tick();
      expect((await runs(s.id)).map((r) => r.status)).toEqual(['planned']);
    });

    it('records the times missed while the server was off as one run and plans nothing', async () => {
      const s = await schedule('2026-10-22T01:00:00.000Z');
      now = new Date('2026-10-25T01:11:00.000Z');
      await runner().tick();
      const all = await runs(s.id);
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ status: 'missed', missed_count: 4, conv_id: null, plan_id: null });
      expect(all[0].due_at.toISOString()).toBe('2026-10-22T01:00:00.000Z');
      expect((await scheduleRow(s.id)).next_run_at.toISOString()).toBe('2026-10-26T01:00:00.000Z');
      expect(calls).toEqual([]);
    });

    it('completes a one-off schedule once its run is created', async () => {
      const s = await schedule('2026-10-25T01:00:00.000Z', { type: 'once', date: '2026-10-25', time: '08:00' });
      await runner().tick();
      expect(await scheduleRow(s.id)).toMatchObject({ status: 'completed', next_run_at: null, version: 1 });
      expect((await runs(s.id)).map((r) => r.status)).toEqual(['planned']);
      const state = (await messages(s.conv_id)).at(-1);
      expect(state.metadata).toMatchObject({ type: 'schedule_state', schedule: { status: 'completed' } });
    });

    it('leaves a schedule alone while one of its runs is still planning', async () => {
      const s = await schedule('2026-10-25T01:00:00.000Z');
      await db.pool.query("INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status) VALUES($1,1,'manual',$2,'planning')", [s.id, now]);
      await runner().tick();
      expect((await runs(s.id)).map((r) => r.trigger)).toEqual(['manual']);
      expect((await scheduleRow(s.id)).next_run_at.toISOString()).toBe('2026-10-25T01:00:00.000Z');
    });

    it('blocks the run and pauses the schedule when the owner is no longer active', async () => {
      const s = await schedule('2026-10-25T01:00:00.000Z');
      await db.pool.query("UPDATE users SET status='disabled' WHERE id=$1", [owner.id]);
      await runner().tick();
      expect((await runs(s.id))[0]).toMatchObject({ status: 'blocked', error: 'Tài khoản không còn hoạt động.' });
      expect(await scheduleRow(s.id)).toMatchObject({ status: 'paused', pause_reason: 'Tài khoản không còn hoạt động.', next_run_at: null, version: 2 });
      expect(calls).toEqual([]);
    });

    it('pauses after three runs in a row were never approved', async () => {
      const s = await schedule('2026-10-25T01:00:00.000Z');
      for (const day of [22, 23, 24]) {
        const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id;
        const planId = (await db.pool.query("INSERT INTO plans(conv_id,plan_json,plan_hash,expires_at) VALUES($1,'{}','h',$2) RETURNING id",
          [convId, `2026-10-${day}T01:30:00.000Z`])).rows[0].id;
        await db.pool.query(`INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status,conv_id,plan_id,created_at)
          VALUES($1,1,'scheduled',$2,'planned',$3,$4,$2)`, [s.id, `2026-10-${day}T01:00:00.000Z`, convId, planId]);
      }
      const events: string[] = [];
      await runner({ emit: (_conv, event) => { events.push(event); } }).tick();
      expect(await runs(s.id)).toHaveLength(3);
      expect(await scheduleRow(s.id)).toMatchObject({ status: 'paused', pause_reason: '3 lượt liền không được duyệt', version: 2 });
      expect(events).toEqual(['schedule_updated']);
    });

    it('drains committed run A when fetching a subsequent scan page throws', async () => {
      // Seed 6 due schedules: A is valid while the next 4 auto-pause after 3 expired runs,
      // keeping toPlan.length (1) < DUE_PER_TICK (5) so tick() fetches page 2 where the scan query fails.
      const sA = await schedule('2026-10-25T01:00:00.000Z');
      for (let i = 1; i <= 4; i++) {
        const sSkip = await schedule(`2026-10-25T01:00:0${i}.000Z`);
        for (const day of [22, 23, 24]) {
          const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id;
          const planId = (await db.pool.query("INSERT INTO plans(conv_id,plan_json,plan_hash,expires_at) VALUES($1,'{}','h',$2) RETURNING id",
            [convId, `2026-10-${day}T01:30:00.000Z`])).rows[0].id;
          await db.pool.query(`INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status,conv_id,plan_id,created_at)
            VALUES($1,1,'scheduled',$2,'planned',$3,$4,$2)`, [sSkip.id, `2026-10-${day}T01:00:00.000Z`, convId, planId]);
        }
      }
      await schedule('2026-10-25T01:00:05.000Z'); // ensures a 6th due row exists

      let scanCalls = 0;
      const wrappedPool = new Proxy(db.pool, {
        get(target, prop, receiver) {
          if (prop !== 'connect') return Reflect.get(target, prop, receiver);
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(cTarget, cProp, cReceiver) {
                if (cProp !== 'query') {
                  const value = Reflect.get(cTarget, cProp, cReceiver);
                  return typeof value === 'function' ? value.bind(cTarget) : value;
                }
                return (...args: unknown[]) => {
                  const sql = typeof args[0] === 'string' ? args[0] : '';
                  if (sql.includes('cursor_at')) {
                    scanCalls++;
                    if (scanCalls === 2) {
                      return Promise.reject(new Error('page 2 scan query failed'));
                    }
                  }
                  return (cTarget.query as (...a: unknown[]) => unknown)(...args);
                };
              },
            });
          };
        },
      });

      const events: string[] = [];
      await expect(runner({ pool: wrappedPool, emit: (_conv, event) => { events.push(event); } }).tick())
        .rejects.toThrow('page 2 scan query failed');

      // Already-committed run A must still be planned once and paused state changes announced.
      expect(calls.map((c) => c.scheduleId)).toEqual([sA.id]);
      const aRuns = await runs(sA.id);
      expect(aRuns).toHaveLength(1);
      expect(aRuns[0]).toMatchObject({ status: 'planned' });
      expect(aRuns[0].conv_id).not.toBeNull();
      expect(events).toHaveLength(4);
    });

    it('isolates a rejected planNow(A) so committed sibling C still runs once', async () => {
      const sA = await schedule('2026-10-25T01:00:00.000Z');
      const sC = await schedule('2026-10-25T01:00:01.000Z');
      const r = runner();
      const origPlanNow = r.planNow.bind(r);
      const runOrder: string[] = [];
      let callCount = 0;
      r.planNow = async (runId: string) => {
        callCount++;
        runOrder.push(runId);
        if (callCount === 1) {
          throw new Error('planNow exploded for A');
        }
        return origPlanNow(runId);
      };

      await expect(r.tick()).rejects.toThrow('planNow exploded for A');

      const [runA] = await runs(sA.id);
      const [runC] = await runs(sC.id);
      expect(runOrder).toEqual([runA.id, runC.id]);
      expect(runC).toMatchObject({ status: 'planned' });
      expect(calls.map((c) => c.scheduleId)).toEqual([sC.id]);
    });

    it('does not retry a failing candidate inside the same tick when cursor advances across pages', async () => {
      const sA = await schedule('2026-10-25T01:00:00.000Z');
      await schedule('2026-10-25T01:00:01.000Z');
      await schedule('2026-10-25T01:00:02.000Z');
      await schedule('2026-10-25T01:00:03.000Z');
      // Place failing candidate on the exact page boundary (row 5 = DUE_PER_TICK).
      const sFail = await schedule('2026-10-25T01:00:04.000Z', { type: 'once', date: '2026-10-25', time: '08:00' });
      const sPage2 = await schedule('2026-10-25T01:00:05.000Z');

      let failAttempts = 0;
      const r = runner({
        recordState: async (client, row, at) => {
          if (row.id === sFail.id && row.status === 'completed') {
            failAttempts++;
            throw new Error('once B failed');
          }
          return service.recordState(client, row, at);
        },
      });

      await expect(r.tick()).rejects.toThrow('once B failed');

      // sFail was attempted strictly once in this tick (not retried immediately on page 2).
      expect(failAttempts).toBe(1);
      expect(await runs(sFail.id)).toHaveLength(0);
      // sA and the other 4 valid schedules (including sPage2) were all planned once.
      expect(calls.map((c) => c.scheduleId)).toContain(sA.id);
      expect(calls.map((c) => c.scheduleId)).toContain(sPage2.id);
      expect(calls).toHaveLength(5);
    });

    it('preserves scanCursor at SCAN_CAP so healthy row 51 runs on the next tick', async () => {
      const baseMs = Date.parse('2026-10-25T01:00:00.000Z');
      now = new Date(baseMs + 60_000);
      const failingIds = new Set<string>();
      for (let i = 0; i < 50; i++) {
        const s = await schedule(new Date(baseMs + i * 1000).toISOString(), {
          type: 'once',
          date: '2026-10-25',
          time: '08:00',
        });
        failingIds.add(s.id);
      }
      const s51 = await schedule(new Date(baseMs + 50_000).toISOString());

      let failCount = 0;
      const r = runner({
        recordState: async (client, row, at) => {
          if (failingIds.has(row.id) && row.status === 'completed') {
            failCount++;
            throw new Error(`failing row ${failCount}`);
          }
          return service.recordState(client, row, at);
        },
      });

      // Tick #1 inspects rows 1..50 (SCAN_CAP) and preserves scanCursor past row 50.
      await expect(r.tick()).rejects.toBeInstanceOf(AggregateError);
      expect(failCount).toBe(50);
      expect(calls).toHaveLength(0);
      expect((r as unknown as { scanCursor: unknown }).scanCursor).not.toBeNull();

      // Tick #2 resumes strictly after row 50 and runs healthy row 51.
      await expect(r.tick()).resolves.toBeUndefined();
      expect(calls.map((c) => c.scheduleId)).toEqual([s51.id]);
      expect((await runs(s51.id)).map((row) => row.status)).toEqual(['planned']);
      expect((r as unknown as { scanCursor: unknown }).scanCursor).toBeNull();
    });

    it('logs all inner messages when start() catches an AggregateError from tick()', async () => {
      const s1 = await schedule('2026-10-25T01:00:00.000Z', { type: 'once', date: '2026-10-25', time: '08:00' });
      const s2 = await schedule('2026-10-25T01:00:01.000Z', { type: 'once', date: '2026-10-25', time: '08:00' });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const r = runner({
          tickMs: 60_000,
          recordState: async (client, row, at) => {
            if (row.id === s1.id && row.status === 'completed') {
              throw new Error('inner failure alpha');
            }
            if (row.id === s2.id && row.status === 'completed') {
              throw new Error('inner failure beta');
            }
            return service.recordState(client, row, at);
          },
        });
        r.start();
        await expect.poll(() => errSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
        await r.stop();

        const logged = errSpy.mock.calls.map((args) => args.join(' ')).join('\n');
        expect(logged).toContain('Schedule tick encountered multiple errors.');
        expect(logged).toContain('inner failure alpha');
        expect(logged).toContain('inner failure beta');
      } finally {
        errSpy.mockRestore();
      }
    });

    it('does not start new deliveries after stop() even when candidates already committed', async () => {
      const sA = await schedule('2026-10-25T01:00:00.000Z');
      const sB = await schedule('2026-10-25T01:00:01.000Z', { type: 'once', date: '2026-10-25', time: '08:00' });
      const r = runner({
        recordState: async (client, row, at) => {
          if (row.id === sB.id && row.status === 'completed') {
            void r.stop();
            throw new Error('stopped during B');
          }
          return service.recordState(client, row, at);
        },
      });

      await expect(r.tick()).rejects.toThrow('stopped during B');

      // A's planning row stays committed for startup recovery, and NO new delivery starts after stop().
      const [runA] = await runs(sA.id);
      expect(runA).toMatchObject({ status: 'planning', conv_id: null });
      expect(calls).toHaveLength(0);
    });

    function createFlakyVerifyPool(opts: {
      isVerifyFaultActive: () => boolean;
      secretErrToken?: string;
      onAckFault?: () => void;
      onVerifyFailure?: () => void;
    }): pg.Pool {
      let ackFaultTriggered = false;
      const suffix = opts.secretErrToken ? ` (${opts.secretErrToken})` : '';
      return new Proxy(db.pool, {
        get(target, prop, receiver) {
          if (prop !== 'connect') {
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          }
          return async () => {
            const realClient = await target.connect();
            const origQuery = realClient.query.bind(realClient) as (...args: unknown[]) => Promise<any>;
            const origRelease = realClient.release.bind(realClient) as (err?: Error | boolean) => void;
            let sawInsert = false;
            let broken = false;

            return new Proxy(realClient, {
              get(cTarget, cProp, cReceiver) {
                if (cProp === 'query') {
                  return async (...args: unknown[]) => {
                    const sql = typeof args[0] === 'string' ? args[0] : '';
                    if (broken) {
                      throw new Error(`ECONNRESET: broken client${suffix}`);
                    }
                    if (opts.isVerifyFaultActive() && sql.includes("lock_timeout = '5s'")) {
                      opts.onVerifyFailure?.();
                      throw new Error(`ETIMEDOUT: DB unreachable${suffix}`);
                    }
                    if (!ackFaultTriggered && sawInsert && sql.trim().toUpperCase() === 'COMMIT') {
                      ackFaultTriggered = true;
                      await origQuery(...args);
                      broken = true;
                      opts.onAckFault?.();
                      throw new Error(`ECONNRESET: lost COMMIT ACK${suffix}`);
                    }
                    const res = await origQuery(...args);
                    if (
                      sql.includes('INSERT INTO schedule_runs') &&
                      Array.isArray(args[1]) &&
                      args[1][3] === 'planning' &&
                      res?.rowCount === 1
                    ) {
                      sawInsert = true;
                    }
                    return res;
                  };
                }
                if (cProp === 'release') {
                  return (err?: Error | boolean) => origRelease(err);
                }
                const val = Reflect.get(cTarget, cProp, cReceiver);
                return typeof val === 'function' ? val.bind(cTarget) : val;
              },
            });
          };
        },
      });
    }

    it('recovers unverifiable committed scheduled insert on next tick without restart while sibling due schedules continue', async () => {
      const s1 = await schedule('2026-10-25T01:00:00.000Z', { type: 'once', date: '2026-10-25', time: '08:00' });
      const s2 = await schedule('2026-10-25T01:00:01.000Z');

      let ackFaultTriggered = false;
      let failVerify = true;
      let verifyFailures = 0;
      const secretErrToken = 'SECRET_DB_INTERNAL_ERR_TOKEN';
      const poolWithFlakyVerify = createFlakyVerifyPool({
        isVerifyFaultActive: () => failVerify,
        secretErrToken,
        onAckFault: () => {
          ackFaultTriggered = true;
        },
        onVerifyFailure: () => {
          verifyFailures++;
        },
      });

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const events: Array<{ convId: string; event: string; payload: unknown }> = [];
        const r = runner({
          pool: poolWithFlakyVerify,
          emit: (convId, event, payload) => {
            events.push({ convId, event, payload });
          },
        });

        // Tick #1: s1 commits + loses ACK + verification fails (DB unreachable) -> saved in pendingScheduledInserts,
        // s1 state announcement is deferred, and sibling s2 STILL claims & runs cleanly!
        await expect(r.tick()).resolves.toBeUndefined();

        expect(ackFaultTriggered).toBe(true);
        expect(verifyFailures).toBeGreaterThanOrEqual(1);
        const [s1RunTick1] = await runs(s1.id);
        expect(s1RunTick1).toMatchObject({ status: 'planning', conv_id: null });
        expect(calls.map((c) => c.scheduleId)).toEqual([s2.id]);
        expect(events.filter((e) => e.convId === s1.conv_id && e.event === 'schedule_updated')).toEqual([]);

        const pendingMap = (r as unknown as { pendingScheduledInserts: Map<string, unknown> }).pendingScheduledInserts;
        expect(pendingMap.has(s1RunTick1.id)).toBe(true);

        const warnText = warnSpy.mock.calls.map((args) => args.join(' ')).join('\n');
        expect(warnText).toContain(s1RunTick1.id);
        expect(warnText).toContain(s1.id);
        expect(warnText).not.toContain(secretErrToken);

        // DB recovers -> next tick on the SAME runner instance drains & runs s1 cleanly once without restart.
        failVerify = false;
        await expect(r.tick()).resolves.toBeUndefined();

        expect(pendingMap.size).toBe(0);
        expect(calls.map((c) => c.scheduleId)).toEqual([s2.id, s1.id]);
        const [s1RunTick2] = await runs(s1.id);
        expect(s1RunTick2).toMatchObject({ status: 'planned' });
        expect(s1RunTick2.conv_id).not.toBeNull();
        expect(events.filter((e) => e.convId === s1.conv_id && e.event === 'schedule_updated')).toHaveLength(1);

        // Tick #3: no duplicate run.
        await expect(r.tick()).resolves.toBeUndefined();
        expect(calls).toHaveLength(2);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('emits reload instead of stale schedule_state metadata when a pending once schedule was modified before verification recovered', async () => {
      const s1 = await schedule('2026-10-25T01:00:00.000Z', { type: 'once', date: '2026-10-25', time: '08:00' });

      let failVerify = true;
      const poolWithFlakyVerify = createFlakyVerifyPool({
        isVerifyFaultActive: () => failVerify,
      });

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const events: Array<{ convId: string; event: string; payload: unknown }> = [];
        const r = runner({
          pool: poolWithFlakyVerify,
          emit: (convId, event, payload) => {
            events.push({ convId, event, payload });
          },
        });

        await expect(r.tick()).resolves.toBeUndefined();
        expect(events).toEqual([]);

        // Modify the schedule version concurrently before DB verification recovers.
        await db.pool.query('UPDATE schedules SET version = version + 1 WHERE id = $1', [s1.id]);

        failVerify = false;
        await expect(r.tick()).resolves.toBeUndefined();

        const updatedEvents = events.filter((e) => e.convId === s1.conv_id && e.event === 'schedule_updated');
        expect(updatedEvents).toEqual([
          {
            convId: s1.conv_id,
            event: 'schedule_updated',
            payload: { conversationId: s1.conv_id, reload: true },
          },
        ]);
        expect(calls).toHaveLength(0);
        expect((await runs(s1.id))[0]).toMatchObject({ status: 'discarded' });
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('clears pendingScheduledInserts as already_handled when reconciled externally and does not run deliveries when stopping', async () => {
      const s1 = await schedule('2026-10-25T01:00:00.000Z');
      let failVerify = true;
      const poolWithFlakyVerify = createFlakyVerifyPool({
        isVerifyFaultActive: () => failVerify,
      });

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const r = runner({ pool: poolWithFlakyVerify });
        await expect(r.tick()).resolves.toBeUndefined();

        const [pendingRun] = await runs(s1.id);
        expect(pendingRun).toMatchObject({ status: 'planning', conv_id: null });
        const pendingMap = (r as unknown as { pendingScheduledInserts: Map<string, unknown> }).pendingScheduledInserts;
        expect(pendingMap.has(pendingRun.id)).toBe(true);

        // External reconcile handles the run before next tick.
        await reconcileScheduleRuns(db.pool);
        failVerify = false;

        // If runner is stopping, tick() does not start deliveries.
        await r.stop();
        await expect(r.tick()).resolves.toBeUndefined();
        expect(calls).toHaveLength(0);
        expect(pendingMap.has(pendingRun.id)).toBe(true);

        // Simulate a non-stopping runner verifying the externally handled run -> clears entry without running.
        (r as unknown as { stopping: boolean }).stopping = false;
        await expect(r.tick()).resolves.toBeUndefined();
        expect(calls).toHaveLength(0);
        expect(pendingMap.size).toBe(0);
        expect((await runs(s1.id))[0]).toMatchObject({ status: 'interrupted' });
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('verifyScheduledInsert waits for in-flight schedule lock before deciding ready vs absent and rejects already_handled mismatches', async () => {
      const dueAt = new Date('2026-10-25T01:00:00.000Z');
      const s = await schedule(dueAt.toISOString());
      const r = runner();

      // 1. In-flight TX holds schedule lock -> verifyScheduledInsert blocks until ROLLBACK ('absent') or COMMIT ('ready').
      for (const txAction of ['ROLLBACK', 'COMMIT'] as const) {
        const holder = await db.pool.connect();
        const observer = await db.pool.connect();
        let verifyPromise: Promise<string> | undefined;
        try {
          const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM schedules WHERE id = $1 FOR UPDATE', [s.id]);
          const insertedId = (
            await holder.query<{ id: string }>(
              "INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status) VALUES ($1, 1, 'scheduled', $2, 'planning') RETURNING id",
              [s.id, dueAt],
            )
          ).rows[0]!.id;

          verifyPromise = r.verifyScheduledInsert({
            runId: insertedId,
            scheduleId: s.id,
            scheduleVersion: 1,
            dueAt,
          });

          await expect.poll(async () => {
            const blocked = await observer.query<{ count: number }>(
              `SELECT count(*)::int AS count FROM pg_stat_activity WHERE pid <> $1 AND $1 = ANY(pg_blocking_pids(pid))`,
              [holderPid],
            );
            return blocked.rows[0]?.count ?? 0;
          }).toBeGreaterThanOrEqual(1);

          await holder.query(txAction);
          const status = await verifyPromise;
          expect(status).toBe(txAction === 'COMMIT' ? 'ready' : 'absent');
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await verifyPromise?.catch(() => undefined);
          holder.release();
          observer.release();
        }
      }

      // 2. Clean committed planning run -> 'ready'; mismatching metadata or started state -> 'already_handled'.
      const [committedRun] = await runs(s.id);
      expect(await r.verifyScheduledInsert({
        runId: committedRun.id,
        scheduleId: s.id,
        scheduleVersion: 1,
        dueAt,
      })).toBe('ready');

      expect(await r.verifyScheduledInsert({
        runId: committedRun.id,
        scheduleId: s.id,
        scheduleVersion: 2,
        dueAt,
      })).toBe('already_handled');

      expect(await r.verifyScheduledInsert({
        runId: committedRun.id,
        scheduleId: s.id,
        scheduleVersion: 1,
        dueAt: new Date(dueAt.getTime() + 60_000),
      })).toBe('already_handled');

      expect(await r.verifyScheduledInsert({
        runId: committedRun.id,
        scheduleId: randomUUID(),
        scheduleVersion: 1,
        dueAt,
      })).toBe('already_handled');

      // Attach conv_id -> already_handled
      const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id as string;
      await db.pool.query('UPDATE schedule_runs SET conv_id = $2 WHERE id = $1', [committedRun.id, convId]);
      expect(await r.verifyScheduledInsert({
        runId: committedRun.id,
        scheduleId: s.id,
        scheduleVersion: 1,
        dueAt,
      })).toBe('already_handled');

      // Reset conv_id, set delivery_started_at -> already_handled
      await db.pool.query('UPDATE schedule_runs SET conv_id = NULL, delivery_started_at = now() WHERE id = $1', [committedRun.id]);
      expect(await r.verifyScheduledInsert({
        runId: committedRun.id,
        scheduleId: s.id,
        scheduleVersion: 1,
        dueAt,
      })).toBe('already_handled');

      // Status moved out of planning -> already_handled (and frees schedule_runs_one_planning for manual test)
      await db.pool.query("UPDATE schedule_runs SET status = 'interrupted', delivery_started_at = NULL WHERE id = $1", [committedRun.id]);
      expect(await r.verifyScheduledInsert({
        runId: committedRun.id,
        scheduleId: s.id,
        scheduleVersion: 1,
        dueAt,
      })).toBe('already_handled');

      // Manual trigger row -> already_handled
      const manualRunId = (
        await db.pool.query<{ id: string }>(
          "INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status) VALUES ($1, 1, 'manual', $2, 'planning') RETURNING id",
          [s.id, new Date(dueAt.getTime() + 120_000)],
        )
      ).rows[0]!.id;
      expect(await r.verifyScheduledInsert({
        runId: manualRunId,
        scheduleId: s.id,
        scheduleVersion: 1,
        dueAt: new Date(dueAt.getTime() + 120_000),
      })).toBe('already_handled');
    });
  });

  describe('planning a run', () => {
    it('discards the result when the schedule changed while planning', async () => {
      const s = await schedule('2026-10-25T01:00:00.000Z');
      const gate = deferred<void>();
      let persisted = false;
      const tick = runner({ planRun: async (run, convId) => { await gate.promise; return { ...planned(run, convId), persist: async (c) => { persisted = true; return planned(run, convId).persist(c); } }; } }).tick();
      await expect.poll(async () => (await runs(s.id))[0]?.conv_id ?? null).not.toBeNull();
      await service.setStatus({ userId: owner.id, scheduleId: s.id, action: 'pause', version: 1, now });
      gate.resolve();
      await tick;
      const [run] = await runs(s.id);
      expect(run).toMatchObject({ status: 'discarded', plan_id: null });
      expect(persisted).toBe(false);
      expect((await db.pool.query('SELECT count(*)::int AS n FROM plans WHERE conv_id=$1', [run.conv_id])).rows[0].n).toBe(0);
      expect((await messages(run.conv_id)).at(-1)).toMatchObject({ role: 'system', content: 'Lịch đã thay đổi trong lúc lập kế hoạch. Kết quả này bị bỏ.' });
      expect(committed).toEqual([]);
    });

    it('fails a run whose planning takes longer than the limit, through its signal', async () => {
      const s = await schedule('2026-10-25T01:00:00.000Z');
      let signal: AbortSignal | undefined;
      await runner({ planTimeoutMs: 100, planRun: (_run, _conv, sig) => { signal = sig;
        return new Promise((_resolve, reject) => sig.addEventListener('abort', () => reject(new Error('aborted')))); } }).tick();
      expect(signal?.aborted).toBe(true);
      const [run] = await runs(s.id);
      expect(run).toMatchObject({ status: 'planning_failed', error: 'Lập kế hoạch quá thời gian cho phép.' });
      expect((await messages(run.conv_id)).at(-1)).toMatchObject({ role: 'system', metadata: { type: 'planning_error' } });
    });

    it('fails a run when planning throws', async () => {
      const s = await schedule('2026-10-25T01:00:00.000Z');
      await runner({ planRun: async () => { throw new Error('provider exploded with secret details'); } }).tick();
      const [run] = await runs(s.id);
      expect(run).toMatchObject({ status: 'planning_failed', error: 'Không lập được kế hoạch lúc này. Hãy thử lại.' });
      expect(JSON.stringify(await messages(run.conv_id))).not.toContain('secret details');
    });

    it('records a clarification or refusal as needing attention', async () => {
      const s = await schedule('2026-10-25T01:00:00.000Z');
      await runner({ planRun: async (run) => ({ persist: async () => ({ state: 'needs_attention' }), afterCommit: () => { committed.push(run.runId); } }) }).tick();
      expect((await runs(s.id))[0]).toMatchObject({ status: 'needs_attention', plan_id: null });
      expect(committed).toHaveLength(1);
    });

    it('plans one run at a time across schedules', async () => {
      await schedule('2026-10-25T01:00:00.000Z');
      await schedule('2026-10-25T01:00:00.000Z');
      let active = 0, peak = 0;
      await runner({ planRun: async (run, convId) => {
        active++; peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 30));
        active--;
        return planned(run, convId);
      } }).tick();
      expect(peak).toBe(1);
    });

    it('plans a manual run handed over by planNow', async () => {
      const s = await schedule(null);
      const runId = (await db.pool.query("INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status) VALUES($1,1,'manual',$2,'planning') RETURNING id", [s.id, now])).rows[0].id;
      await runner().planNow(runId);
      expect((await runs(s.id))[0]).toMatchObject({ id: runId, status: 'planned' });
    });

    it('discards an unlinked manual run on a completed once schedule and a scheduled run on a paused schedule', async () => {
      const once = await schedule('2026-10-25T01:00:00.000Z', { type: 'once', date: '2026-10-25', time: '08:00' });
      await runner().tick();
      expect((await scheduleRow(once.id)).status).toBe('completed');
      expect(calls).toHaveLength(1);

      const unlinkedManual = (await db.pool.query(
        "INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status) VALUES($1,1,'manual',$2,'planning') RETURNING id",
        [once.id, now],
      )).rows[0].id as string;
      await runner().planNow(unlinkedManual);
      expect((await db.pool.query('SELECT status FROM schedule_runs WHERE id=$1', [unlinkedManual])).rows[0].status).toBe('discarded');
      expect(calls).toHaveLength(1);

      const paused = await schedule(null);
      const strayScheduled = (await db.pool.query(
        "INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status) VALUES($1,1,'scheduled',$2,'planning') RETURNING id",
        [paused.id, now],
      )).rows[0].id as string;
      await runner().planNow(strayScheduled);
      expect((await db.pool.query('SELECT status FROM schedule_runs WHERE id=$1', [strayScheduled])).rows[0].status).toBe('discarded');
      expect(calls).toHaveLength(1);
    });
  });

  describe('restart', () => {
    it('marks runs that were planning as interrupted without planning them again', async () => {
      const s = await schedule('2026-10-26T01:00:00.000Z');
      const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id;
      const runId = (await db.pool.query("INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status,conv_id) VALUES($1,1,'manual',$2,'planning',$3) RETURNING id",
        [s.id, now, convId])).rows[0].id;
      const started = (await db.pool.query("INSERT INTO messages(conv_id,role,content,metadata) VALUES($1,'user','Gửi lịch họp',$2) RETURNING id",
        [convId, JSON.stringify({ type: 'schedule_run', scheduleId: s.id, runId, name: 'Lịch họp', dueAt: now.toISOString(), trigger: 'manual' })])).rows[0].id;
      await reconcileScheduleRuns(db.pool);
      expect((await runs(s.id))[0]).toMatchObject({ status: 'interrupted', error: 'Máy chủ khởi động lại khi đang lập kế hoạch.' });
      // The error answers the run's first message, so reopening the conversation ends its planning state.
      expect((await messages(convId)).at(-1)).toMatchObject({ role: 'system', metadata: { type: 'planning_error', replyToMessageId: started } });
      await runner().tick();
      expect(calls).toEqual([]);
    });
  });

  describe('T9 explicit kind routing and fail-closed boundaries', () => {
    function makeValidGenericConfig(): { config: GenericDigestConfigV1; hash: string } {
      const base: Omit<GenericDigestConfigV1, 'configHash'> = {
        version: 1,
        workspaceMode: 'personal',
        workspaceId: null,
        sources: [
          {
            pluginId: 'github',
            binding: {
              pluginId: 'github',
              bindingKey: 'native:github',
              credentialId: randomUUID(),
              identityVersion: 1,
            },
            params: { repo: 'acme/api' },
          },
        ],
        destination: {
          pluginId: 'slack',
          binding: {
            pluginId: 'slack',
            bindingKey: 'native:slack',
            credentialId: randomUUID(),
            identityVersion: 1,
          },
          target: { channelId: 'C12345' },
        },
        includeAiSummary: false,
      };
      const hash = digestHash(base, daily);
      return { config: { ...base, configHash: hash }, hash };
    }

    it('resolves plan, generic digest, all 8 legacy kinds, and rejects unknown kinds', () => {
      expect(resolveScheduleRoute('plan')).toEqual({ route: 'plan', kind: 'plan' });
      expect(resolveScheduleRoute('digest')).toEqual({ route: 'generic', kind: 'digest' });
      expect(LEGACY_DIGEST_KINDS).toEqual([
        'sheets_digest',
        'calendar_digest',
        'github_digest',
        'trello_digest',
        'notion_digest',
        'myjira_digest',
        'telegram_digest',
        'slack_digest',
      ]);
      for (const legacyKind of LEGACY_DIGEST_KINDS) {
        expect(resolveScheduleRoute(legacyKind)).toEqual({ route: 'legacy', kind: legacyKind });
      }
      expect(resolveScheduleRoute('mystery_digest')).toEqual({ route: 'unknown', kind: 'mystery_digest' });
      expect(resolveScheduleRoute('plan_approval')).toEqual({ route: 'unknown', kind: 'plan_approval' });
      expect(resolveScheduleRoute('')).toEqual({ route: 'unknown', kind: '' });
      expect(resolveScheduleRoute(null)).toEqual({ route: 'unknown', kind: '' });
    });

    it('fails closed at dispatchStartedRun for unknown kind without relaxing DB CHECK constraints', async () => {
      const s = await schedule(null);
      const runConvId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id as string;
      const runId = (
        await db.pool.query(
          "INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status,conv_id) VALUES($1,1,'manual',$2,'planning',$3) RETURNING id",
          [s.id, now, runConvId],
        )
      ).rows[0].id as string;
      const msgId = (
        await db.pool.query(
          "INSERT INTO messages(conv_id,role,content,metadata) VALUES($1,'user','run',$2) RETURNING id",
          [runConvId, JSON.stringify({ type: 'schedule_run', scheduleId: s.id, runId, name: s.name, dueAt: now.toISOString(), trigger: 'manual' })],
        )
      ).rows[0].id as string;

      let genericCalls = 0;
      let legacyCalls = 0;
      const r = runner({
        runGenericDigest: async () => {
          genericCalls += 1;
          return { externalId: 'should-not-run' };
        },
        runGithubDigest: async () => {
          legacyCalls += 1;
          return { state: 'digest_sent', text: 'nope', delivery: {} as any };
        },
      });

      const started: StartedScheduleRun = {
        toPlan: {
          runId,
          scheduleId: s.id,
          scheduleVersion: 1,
          userId: owner.id,
          name: s.name,
          request: s.request,
          dueAt: now,
          trigger: 'manual',
          services: s.services,
          workspaceId: null,
          workspaceMode: 'personal',
          timeZone: VN,
        },
        convId: runConvId,
        messageId: msgId,
        scheduleRow: s,
        kind: 'mystery_digest',
        recurrence: daily,
        digestConfig: null,
        digestConfigHash: null,
      };

      const route = await r.dispatchStartedRun(runId, started);
      expect(route).toBe('unknown');
      expect(calls).toHaveLength(0);
      expect(genericCalls).toBe(0);
      expect(legacyCalls).toBe(0);
      const [runRow] = await runs(s.id);
      expect(runRow).toMatchObject({ status: 'blocked', error: 'Loại lịch không được hỗ trợ.' });
    });

    it('fails closed for digest when runGenericDigest is missing and never falls back to planRun', async () => {
      const { config, hash } = makeValidGenericConfig();
      const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id as string;
      const s = (
        await db.pool.query(
          `INSERT INTO schedules(user_id,conv_id,name,request,recurrence,services,status,next_run_at,kind,digest_config,digest_config_hash,digest_approved_at)
           VALUES($1,$2,'V1 Digest','Báo cáo GitHub lên Slack',$3,'{github,slack}','active',$4,'digest',$5,$6,now()) RETURNING *`,
          [owner.id, convId, JSON.stringify(daily), '2026-10-25T01:00:00.000Z', JSON.stringify(config), hash],
        )
      ).rows[0];
      await certifyScheduleFixture(db.pool, s.id);

      await runner({ runGenericDigest: undefined }).tick();

      expect(calls).toHaveLength(0);
      const [runRow] = await runs(s.id);
      expect(runRow).toMatchObject({
        status: 'digest_failed',
        error: 'Bộ chạy bản tin tổng hợp chưa sẵn sàng trên máy chủ.',
      });
    });

    it('fails closed for unconfigured legacy digest runner and never falls back to planRun', async () => {
      const trelloCredId = (
        await db.pool.query(
          `INSERT INTO service_credentials(id,service,user_id,workspace_id,config,status)
           VALUES($1,'trello',$2,NULL,'{}','active') RETURNING id`,
          [randomUUID(), owner.id],
        )
      ).rows[0].id as string;
      const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id as string;
      const legacyCfg = { credentialId: trelloCredId, trelloMemberId: 'm-1', boards: ['B1'] };
      const s = (
        await db.pool.query(
          `INSERT INTO schedules(user_id,conv_id,name,request,recurrence,services,status,next_run_at,kind,digest_config,digest_config_hash,digest_approved_at)
           VALUES($1,$2,'Trello Legacy','Báo cáo Trello',$3,'{trello,slack}','active',$4,'trello_digest',$5,$6,now()) RETURNING *`,
          [owner.id, convId, JSON.stringify(daily), '2026-10-25T01:00:00.000Z', JSON.stringify(legacyCfg), 'a'.repeat(64)],
        )
      ).rows[0];
      await certifyScheduleFixture(db.pool, s.id);

      await runner({ runTrelloDigest: undefined }).tick();

      expect(calls).toHaveLength(0);
      const [runRow] = await runs(s.id);
      expect(runRow).toMatchObject({
        status: 'digest_failed',
        error: 'Bộ chạy bản tin cho dịch vụ này chưa sẵn sàng trên máy chủ.',
      });
    });

    it('routes plan, legacy github_digest/trello_digest, and V1 digest to their designated runners via tick and planNow', async () => {
      const ghCredId = (
        await db.pool.query(
          `INSERT INTO service_credentials(id,service,user_id,workspace_id,config,status)
           VALUES($1,'github',$2,NULL,'{}','active') RETURNING id`,
          [randomUUID(), owner.id],
        )
      ).rows[0].id as string;
      const trCredId = (
        await db.pool.query(
          `INSERT INTO service_credentials(id,service,user_id,workspace_id,config,status)
           VALUES($1,'trello',$2,NULL,'{}','active') RETURNING id`,
          [randomUUID(), owner.id],
        )
      ).rows[0].id as string;

      const planSched = await schedule('2026-10-25T01:00:00.000Z');
      const ghConv = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id as string;
      const ghSched = (
        await db.pool.query(
          `INSERT INTO schedules(user_id,conv_id,name,request,recurrence,services,status,next_run_at,kind,digest_config,digest_config_hash,digest_approved_at)
           VALUES($1,$2,'GH Legacy','Báo cáo GitHub',$3,'{github,slack}','active',$4,'github_digest',$5,$6,now()) RETURNING *`,
          [owner.id, ghConv, JSON.stringify(daily), '2026-10-25T01:00:01.000Z', JSON.stringify({ credentialId: ghCredId, githubUserId: 'gh-1', repos: ['acme/api'] }), 'b'.repeat(64)],
        )
      ).rows[0];
      await certifyScheduleFixture(db.pool, ghSched.id);

      const trConv = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id as string;
      const trSched = (
        await db.pool.query(
          `INSERT INTO schedules(user_id,conv_id,name,request,recurrence,services,status,next_run_at,kind,digest_config,digest_config_hash,digest_approved_at)
           VALUES($1,$2,'Trello Legacy','Báo cáo Trello',$3,'{trello,slack}','active',$4,'trello_digest',$5,$6,now()) RETURNING *`,
          [owner.id, trConv, JSON.stringify(daily), '2026-10-25T01:00:02.000Z', JSON.stringify({ credentialId: trCredId, trelloMemberId: 'tm-1', boards: ['B1'] }), 'c'.repeat(64)],
        )
      ).rows[0];
      await certifyScheduleFixture(db.pool, trSched.id);

      const { config: v1Cfg, hash: v1Hash } = makeValidGenericConfig();
      const v1Conv = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id as string;
      const v1Sched = (
        await db.pool.query(
          `INSERT INTO schedules(user_id,conv_id,name,request,recurrence,services,status,next_run_at,kind,digest_config,digest_config_hash,digest_approved_at)
           VALUES($1,$2,'V1 Generic','Báo cáo V1',$3,'{github,slack}','active',$4,'digest',$5,$6,now()) RETURNING *`,
          [owner.id, v1Conv, JSON.stringify(daily), '2026-10-25T01:00:03.000Z', JSON.stringify(v1Cfg), v1Hash],
        )
      ).rows[0];
      await certifyScheduleFixture(db.pool, v1Sched.id);

      const routes: string[] = [];
      const r = runner({
        runGithubDigest: async () => {
          routes.push('legacy');
          return { state: 'digest_sent', text: 'gh ok', delivery: { destination: 'slack', channelId: 'C1', ts: '1.1' } as any };
        },
        runTrelloDigest: async () => {
          routes.push('legacy');
          return { state: 'digest_sent', text: 'trello ok', delivery: { destination: 'slack', channelId: 'C1', ts: '1.2' } as any };
        },
        runGenericDigest: async (runId) => {
          routes.push('generic');
          await db.pool.query(
            "UPDATE schedule_runs SET status='digest_sent', delivery=$2::jsonb, updated_at=now() WHERE id=$1",
            [runId, JSON.stringify({ externalId: '1700000000.000999' })],
          );
          return { externalId: '1700000000.000999' };
        },
      });

      await r.tick();

      expect(calls.map((c) => c.scheduleId)).toEqual([planSched.id]);
      expect(routes).toEqual(['legacy', 'legacy', 'generic']);
      expect((await runs(v1Sched.id))[0].status).toBe('digest_sent');

      // Manual planNow on V1 schedule also routes to generic without touching schedule id/version/config
      const manualRunId = (
        await db.pool.query(
          "INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status) VALUES($1,1,'manual',$2,'planning') RETURNING id",
          [v1Sched.id, now],
        )
      ).rows[0].id as string;
      await r.planNow(manualRunId);
      expect(calls).toHaveLength(1);
      expect(routes).toEqual(['legacy', 'legacy', 'generic', 'generic']);
      const v1After = await scheduleRow(v1Sched.id);
      expect(v1After.id).toBe(v1Sched.id);
      expect(v1After.version).toBe(v1Sched.version);
      expect(v1After.digest_config).toEqual(v1Cfg);
    });

    it('resolves getGenericDigestRunner (resolved, undefined, throwing) and never auto-pauses active V1 schedules when runner is unavailable', async () => {
      const { config, hash } = makeValidGenericConfig();
      const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id as string;
      const s = (
        await db.pool.query(
          `INSERT INTO schedules(user_id,conv_id,name,request,recurrence,services,status,next_run_at,kind,digest_config,digest_config_hash,digest_approved_at)
           VALUES($1,$2,'V1 Getter Test','Báo cáo GitHub lên Slack',$3,'{github,slack}','active',$4,'digest',$5,$6,now()) RETURNING *`,
          [owner.id, convId, JSON.stringify(daily), '2026-10-25T01:00:00.000Z', JSON.stringify(config), hash],
        )
      ).rows[0];
      await certifyScheduleFixture(db.pool, s.id);

      // (a) undefined across 3 consecutive scheduled ticks -> digest_failed, 0 planner calls, schedule stays active (no auto-pause)
      const undefinedRunner = runner({ getGenericDigestRunner: () => undefined });
      for (const day of [25, 26, 27]) {
        now = new Date(`2026-10-${day}T01:00:30.000Z`);
        await undefinedRunner.tick();
      }
      expect(calls).toHaveLength(0);
      const runsAfterUndefined = await runs(s.id);
      expect(runsAfterUndefined).toHaveLength(3);
      expect(runsAfterUndefined.every((r) => r.status === 'digest_failed' && r.error === 'Bộ chạy bản tin tổng hợp chưa sẵn sàng trên máy chủ.')).toBe(true);
      expect((await scheduleRow(s.id)).status).toBe('active');

      // (b) throwing getter -> fails closed atomically without rejecting planNow and without auto-pausing
      const throwingRunId = (
        await db.pool.query(
          "INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status) VALUES($1,1,'manual',$2,'planning') RETURNING id",
          [s.id, now],
        )
      ).rows[0].id as string;
      await runner({
        getGenericDigestRunner: () => {
          throw new Error('registry getter boom');
        },
      }).planNow(throwingRunId);
      const throwingRun = (await db.pool.query('SELECT status, error, conv_id FROM schedule_runs WHERE id=$1', [throwingRunId])).rows[0];
      expect(throwingRun).toMatchObject({
        status: 'digest_failed',
        error: 'Bộ chạy bản tin tổng hợp chưa sẵn sàng trên máy chủ.',
      });
      expect((await messages(throwingRun.conv_id)).at(-1)).toMatchObject({ role: 'system', metadata: { type: 'planning_error' } });
      expect((await scheduleRow(s.id)).status).toBe('active');

      // (c) resolved getter -> invokes generic runner and completes cleanly
      let getterHits = 0;
      const resolvedRunId = (
        await db.pool.query(
          "INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status) VALUES($1,1,'manual',$2,'planning') RETURNING id",
          [s.id, now],
        )
      ).rows[0].id as string;
      await runner({
        getGenericDigestRunner: () => async (runId) => {
          getterHits += 1;
          await db.pool.query(
            "UPDATE schedule_runs SET status='digest_sent', delivery=$2::jsonb, updated_at=now() WHERE id=$1",
            [runId, JSON.stringify({ externalId: '1700000000.001001' })],
          );
          return { externalId: '1700000000.001001' };
        },
      }).planNow(resolvedRunId);
      expect(getterHits).toBe(1);
      expect((await db.pool.query('SELECT status FROM schedule_runs WHERE id=$1', [resolvedRunId])).rows[0].status).toBe('digest_sent');
      expect(calls).toHaveLength(0);
    });

    it('fails closed at router boundary on digestConfigHash mismatch or missing digest_approved_at', async () => {
      const { config, hash } = makeValidGenericConfig();

      const seedV1 = async (name: string) => {
        const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id as string;
        const s = (
          await db.pool.query(
            `INSERT INTO schedules(user_id,conv_id,name,request,recurrence,services,status,next_run_at,kind,digest_config,digest_config_hash,digest_approved_at)
             VALUES($1,$2,$3,'Báo cáo GitHub',$4,'{github,slack}','active',$5,'digest',$6,$7,now()) RETURNING *`,
            [owner.id, convId, name, JSON.stringify(daily), '2026-10-25T01:00:00.000Z', JSON.stringify(config), hash],
          )
        ).rows[0];
        await certifyScheduleFixture(db.pool, s.id);
        const runConvId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id as string;
        const runId = (
          await db.pool.query(
            "INSERT INTO schedule_runs(schedule_id,schedule_version,trigger,due_at,status,conv_id) VALUES($1,1,'manual',$2,'planning',$3) RETURNING id",
            [s.id, now, runConvId],
          )
        ).rows[0].id as string;
        const msgId = (
          await db.pool.query(
            "INSERT INTO messages(conv_id,role,content,metadata) VALUES($1,'user','run',$2) RETURNING id",
            [runConvId, JSON.stringify({ type: 'schedule_run', scheduleId: s.id, runId, name, dueAt: now.toISOString(), trigger: 'manual' })],
          )
        ).rows[0].id as string;
        return { s, runConvId, runId, msgId };
      };

      let genericCalls = 0;
      const r = runner({
        runGenericDigest: async () => {
          genericCalls += 1;
          return { externalId: 'should-never-run' };
        },
      });

      // (a) digestConfigHash mismatch
      const badHash = await seedV1('V1 Bad Hash');
      await r.dispatchStartedRun(badHash.runId, {
        toPlan: {
          runId: badHash.runId,
          scheduleId: badHash.s.id,
          scheduleVersion: 1,
          userId: owner.id,
          name: badHash.s.name,
          request: badHash.s.request,
          dueAt: now,
          trigger: 'manual',
          services: badHash.s.services,
          workspaceId: null,
          workspaceMode: 'personal',
          timeZone: VN,
        },
        convId: badHash.runConvId,
        messageId: badHash.msgId,
        scheduleRow: badHash.s,
        kind: 'digest',
        recurrence: daily,
        digestConfig: config as unknown as Record<string, unknown>,
        digestConfigHash: 'f'.repeat(64),
      });
      expect((await db.pool.query('SELECT status FROM schedule_runs WHERE id=$1', [badHash.runId])).rows[0].status).toBe('blocked');
      expect((await scheduleRow(badHash.s.id)).status).toBe('paused');

      // (b) missing digest_approved_at
      const unapproved = await seedV1('V1 Unapproved');
      await r.dispatchStartedRun(unapproved.runId, {
        toPlan: {
          runId: unapproved.runId,
          scheduleId: unapproved.s.id,
          scheduleVersion: 1,
          userId: owner.id,
          name: unapproved.s.name,
          request: unapproved.s.request,
          dueAt: now,
          trigger: 'manual',
          services: unapproved.s.services,
          workspaceId: null,
          workspaceMode: 'personal',
          timeZone: VN,
        },
        convId: unapproved.runConvId,
        messageId: unapproved.msgId,
        scheduleRow: { ...unapproved.s, digest_approved_at: null },
        kind: 'digest',
        recurrence: daily,
        digestConfig: config as unknown as Record<string, unknown>,
        digestConfigHash: hash,
      });
      expect((await db.pool.query('SELECT status FROM schedule_runs WHERE id=$1', [unapproved.runId])).rows[0].status).toBe('blocked');
      expect((await scheduleRow(unapproved.s.id)).status).toBe('paused');
      expect(genericCalls).toBe(0);
      expect(calls).toHaveLength(0);
    });

    it('fails closed for unconfigured calendar_digest runner (LEGACY_DIGEST_UNAVAILABLE) without auto-pausing', async () => {
      const calCredId = (
        await db.pool.query(
          `INSERT INTO service_credentials(id,service,user_id,workspace_id,config,status)
           VALUES($1,'mycalendar',$2,NULL,'{}','active') RETURNING id`,
          [randomUUID(), owner.id],
        )
      ).rows[0].id as string;
      const convId = (await db.pool.query('INSERT INTO conversations(user_id) VALUES($1) RETURNING id', [owner.id])).rows[0].id as string;
      const calCfg = { credentialId: calCredId, source: 'mycalendar', version: 1, calendars: [] };
      const s = (
        await db.pool.query(
          `INSERT INTO schedules(user_id,conv_id,name,request,recurrence,services,status,next_run_at,kind,digest_config,digest_config_hash,digest_approved_at)
           VALUES($1,$2,'Calendar Legacy','Báo cáo lịch',$3,'{calendar,slack}','active',$4,'calendar_digest',$5,$6,now()) RETURNING *`,
          [owner.id, convId, JSON.stringify(daily), '2026-10-25T01:00:00.000Z', JSON.stringify(calCfg), 'd'.repeat(64)],
        )
      ).rows[0];
      await certifyScheduleFixture(db.pool, s.id);

      const unconfigured = runner({ runDigest: undefined });
      for (const day of [25, 26, 27]) {
        now = new Date(`2026-10-${day}T01:00:30.000Z`);
        await unconfigured.tick();
      }

      expect(calls).toHaveLength(0);
      const calRuns = await runs(s.id);
      expect(calRuns).toHaveLength(3);
      expect(calRuns.every((r) => r.status === 'digest_failed' && r.error === 'Bộ chạy bản tin cho dịch vụ này chưa sẵn sàng trên máy chủ.')).toBe(true);
      expect((await scheduleRow(s.id)).status).toBe('active');
    });
  });
});
