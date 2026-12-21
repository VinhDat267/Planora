import express from 'express';
import request from 'supertest';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createScheduleRuntime } from '../../src/config/schedules-runtime.js';
import { createScheduleRoutes } from '../../src/routes/schedule-routes.js';
import {
  ScheduleConflict,
  ScheduleService,
  checkDigestExpiryAtWrite,
} from '../../src/services/schedules/schedule-service.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const CONV_ID = '22222222-2222-4222-8222-222222222222';
const MSG_ID = '33333333-3333-4333-8333-333333333333';
const HASH_64 = 'a'.repeat(64);

describe('checkDigestExpiryAtWrite', () => {
  const expiresAt = '2026-12-20T01:15:00.000Z';
  const expiresMs = Date.parse(expiresAt);

  it.each([
    ['undefined', undefined],
    ['empty string', ''],
    ['whitespace string', '   \t\n  '],
    ['invalid date string', 'not-a-valid-iso-date'],
  ])('rejects %s expiresAt with STALE_PROPOSAL and reads clock once', (_label, badExpiresAt) => {
    const clock = vi.fn(() => new Date(expiresMs - 60_000));
    let caught: unknown;
    try {
      checkDigestExpiryAtWrite(badExpiresAt, clock);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ScheduleConflict);
    expect((caught as ScheduleConflict).code).toBe('STALE_PROPOSAL');
    expect(clock).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid Date returned by clock with STALE_PROPOSAL and reads clock once', () => {
    const clock = vi.fn(() => new Date('invalid-date'));
    let caught: unknown;
    try {
      checkDigestExpiryAtWrite(expiresAt, clock);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ScheduleConflict);
    expect((caught as ScheduleConflict).code).toBe('STALE_PROPOSAL');
    expect(clock).toHaveBeenCalledTimes(1);
  });

  it('accepts 1 ms before expiresAt, returns decisionAt, and reads clock strictly once', () => {
    const tBefore = new Date(expiresMs - 1);
    const clock = vi.fn(() => tBefore);
    const decisionAt = checkDigestExpiryAtWrite(expiresAt, clock);
    expect(decisionAt).toBe(tBefore);
    expect(decisionAt.getTime()).toBe(expiresMs - 1);
    expect(clock).toHaveBeenCalledTimes(1);
  });

  it('rejects exact equality (decisionAt === expiresAt) with STALE_PROPOSAL and reads clock once', () => {
    const tEqual = new Date(expiresMs);
    const clock = vi.fn(() => tEqual);
    let caught: unknown;
    try {
      checkDigestExpiryAtWrite(expiresAt, clock);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ScheduleConflict);
    expect((caught as ScheduleConflict).code).toBe('STALE_PROPOSAL');
    expect(clock).toHaveBeenCalledTimes(1);
  });

  it('rejects 1 ms after expiresAt with STALE_PROPOSAL and reads clock once', () => {
    const tAfter = new Date(expiresMs + 1);
    const clock = vi.fn(() => tAfter);
    let caught: unknown;
    try {
      checkDigestExpiryAtWrite(expiresAt, clock);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ScheduleConflict);
    expect((caught as ScheduleConflict).code).toBe('STALE_PROPOSAL');
    expect(clock).toHaveBeenCalledTimes(1);
  });

  it('propagates customMessage when provided', () => {
    const clock = vi.fn(() => new Date(expiresMs));
    let caught: unknown;
    try {
      checkDigestExpiryAtWrite(expiresAt, clock, 'Custom reauth expired message');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ScheduleConflict);
    expect((caught as ScheduleConflict).code).toBe('STALE_PROPOSAL');
    expect((caught as ScheduleConflict).message).toBe('Custom reauth expired message');
    expect(clock).toHaveBeenCalledTimes(1);
  });
});

describe('createScheduleRoutes /confirm clock forwarding', () => {
  const buildRouteApp = (service: ScheduleService, clock?: () => Date) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { user?: { id: string } }).user = { id: USER_ID };
      next();
    });
    app.use('/api', createScheduleRoutes({ service, ...(clock ? { clock } : {}) }));
    return app;
  };

  it('passes live clock callback alongside entry now to service.confirmProposal', async () => {
    const t0 = new Date('2026-12-20T01:00:00.000Z');
    const t1 = new Date('2026-12-20T01:16:00.000Z');
    let currentNow = new Date(t0);
    let capturedNow: Date | undefined;
    let capturedDecisionAt: Date | undefined;
    let hadClockFn = false;

    const fakeSchedule = {
      id: '44444444-4444-4444-8444-444444444444',
      convId: CONV_ID,
      version: 1,
      name: 'Digest',
      request: 'Send digest',
      recurrence: { type: 'daily' as const, time: '08:00' },
      timeZone: 'UTC',
      services: ['trello', 'slack'],
      status: 'active' as const,
      pauseReason: null,
      nextRuns: [],
      lastRun: null,
      kind: 'digest' as const,
      approvalMode: 'auto_digest' as const,
      digestConfig: null,
    };

    const confirmProposal = vi.fn(
      async (input: { now: Date; clock?: () => Date }) => {
        capturedNow = input.now;
        hadClockFn = typeof input.clock === 'function';
        currentNow = new Date(t1);
        capturedDecisionAt = input.clock?.();
        return {
          schedule: fakeSchedule,
          convId: CONV_ID,
          state: null,
        };
      },
    );

    const stubService = { confirmProposal } as unknown as ScheduleService;
    const app = buildRouteApp(stubService, () => currentNow);

    const res = await request(app)
      .post(`/api/conversations/${CONV_ID}/schedule-proposals/${MSG_ID}/confirm`)
      .send({ approvalMode: 'auto_digest', expectedConfigHash: HASH_64 });

    expect(res.status).toBe(200);
    expect(confirmProposal).toHaveBeenCalledTimes(1);
    expect(capturedNow?.getTime()).toBe(t0.getTime());
    expect(hadClockFn).toBe(true);
    expect(capturedDecisionAt?.getTime()).toBe(t1.getTime());
  });

  it('provides a default live clock callback to service.confirmProposal when options.clock is omitted', async () => {
    let hadClockFn = false;
    let clockResult: Date | undefined;

    const confirmProposal = vi.fn(
      async (input: { now: Date; clock?: () => Date }) => {
        hadClockFn = typeof input.clock === 'function';
        clockResult = input.clock?.();
        return {
          schedule: { id: '44444444-4444-4444-8444-444444444444' },
          convId: CONV_ID,
          state: null,
        };
      },
    );

    const stubService = { confirmProposal } as unknown as ScheduleService;
    const app = buildRouteApp(stubService);

    const res = await request(app)
      .post(`/api/conversations/${CONV_ID}/schedule-proposals/${MSG_ID}/confirm`)
      .send({ approvalMode: 'manual' });

    expect(res.status).toBe(200);
    expect(hadClockFn).toBe(true);
    expect(clockResult).toBeInstanceOf(Date);
    expect(Number.isNaN(clockResult!.getTime())).toBe(false);
  });
});

describe('createScheduleRuntime clock wiring', () => {
  it('forwards options.now as ScheduleService clock when provided and leaves it undefined when omitted', () => {
    const fakePool = {} as pg.Pool;
    const customClock = () => new Date('2026-12-20T01:00:00.000Z');

    const withClock = createScheduleRuntime({
      enabled: true,
      pool: fakePool,
      timeZone: 'UTC',
      now: customClock,
    });
    expect(withClock).toBeDefined();
    expect((withClock!.service as unknown as { clock?: () => Date }).clock).toBe(customClock);

    const withoutClock = createScheduleRuntime({
      enabled: true,
      pool: fakePool,
      timeZone: 'UTC',
    });
    expect(withoutClock).toBeDefined();
    expect((withoutClock!.service as unknown as { clock?: () => Date }).clock).toBeUndefined();
  });
});
