import express from 'express';
import request from 'supertest';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { DigestInput, ServicePlugin } from '@wap/tool-schemas';
import { createScheduleRuntime } from '../../src/config/schedules-runtime.js';
import { createScheduleRoutes } from '../../src/routes/schedule-routes.js';
import {
  ScheduleConflict,
  ScheduleService,
  checkDigestExpiryAtWrite,
} from '../../src/services/schedules/schedule-service.js';
import {
  buildGenericDigestCandidate,
  validateGenericDigestOnceTiming,
} from '../../src/services/schedules/generic-digest-candidate.js';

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

describe('validateGenericDigestOnceTiming', () => {
  const DAY_MS = 24 * 3_600_000;

  it('allows daily and weekly recurrences for a valid IANA time zone', () => {
    expect(
      validateGenericDigestOnceTiming({
        recurrence: { type: 'daily', time: '08:00' },
        timeZone: 'UTC',
        now: new Date('2026-12-20T08:05:00.000Z'),
      }),
    ).toEqual({ ok: true });
    expect(
      validateGenericDigestOnceTiming({
        recurrence: { type: 'weekly', time: '08:00', days: [1, 3, 5] },
        timeZone: 'Asia/Ho_Chi_Minh',
        now: new Date('2026-12-20T08:05:00.000Z'),
      }),
    ).toEqual({ ok: true });
  });

  it.each([
    ['empty string', ''],
    ['whitespace string', '   '],
    ['invalid IANA zone', 'Not/A_Real_Zone'],
  ])('rejects %s timeZone without throwing', (_label, timeZone) => {
    const res = validateGenericDigestOnceTiming({
      recurrence: { type: 'daily', time: '08:00' },
      timeZone,
      now: new Date('2026-12-20T07:00:00.000Z'),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason.length).toBeGreaterThan(0);
  });

  it('accepts exact 60,000 ms lead time and rejects 59,999 ms lead time', () => {
    const onceUtc = { type: 'once' as const, date: '2026-12-20', time: '08:01' };
    const dueUtcMs = Date.parse('2026-12-20T08:01:00.000Z');

    expect(
      validateGenericDigestOnceTiming({
        recurrence: onceUtc,
        timeZone: 'UTC',
        now: new Date(dueUtcMs - 60_000),
      }),
    ).toEqual({ ok: true });

    expect(
      validateGenericDigestOnceTiming({
        recurrence: onceUtc,
        timeZone: 'UTC',
        now: new Date(dueUtcMs - 59_999),
      }),
    ).toEqual({
      ok: false,
      reason: 'A one-off time must be at least one minute in the future.',
    });

    // Exact 60s vs 59s in Asia/Ho_Chi_Minh (08:01 ICT = 01:01Z)
    const dueVnMs = Date.parse('2026-12-20T01:01:00.000Z');
    expect(
      validateGenericDigestOnceTiming({
        recurrence: onceUtc,
        timeZone: 'Asia/Ho_Chi_Minh',
        now: new Date(dueVnMs - 60_000),
      }),
    ).toEqual({ ok: true });
    expect(
      validateGenericDigestOnceTiming({
        recurrence: onceUtc,
        timeZone: 'Asia/Ho_Chi_Minh',
        now: new Date(dueVnMs - 59_000),
      }),
    ).toEqual({
      ok: false,
      reason: 'A one-off time must be at least one minute in the future.',
    });
  });

  it('rejects due-now and past-due once schedules', () => {
    const onceUtc = { type: 'once' as const, date: '2026-12-20', time: '08:01' };
    const dueUtcMs = Date.parse('2026-12-20T08:01:00.000Z');

    expect(
      validateGenericDigestOnceTiming({
        recurrence: onceUtc,
        timeZone: 'UTC',
        now: new Date(dueUtcMs),
      }),
    ).toEqual({
      ok: false,
      reason: 'A one-off time must be at least one minute in the future.',
    });

    expect(
      validateGenericDigestOnceTiming({
        recurrence: onceUtc,
        timeZone: 'UTC',
        now: new Date(dueUtcMs + 60_000),
      }),
    ).toEqual({
      ok: false,
      reason: 'A one-off time must be at least one minute in the future.',
    });
  });

  it('accepts exact 365-day lead time and rejects 365 days + 1 ms', () => {
    const onceTarget = { type: 'once' as const, date: '2027-12-20', time: '08:00' };
    const dueMs = Date.parse('2027-12-20T08:00:00.000Z');
    const maxLeadMs = 365 * DAY_MS;

    expect(
      validateGenericDigestOnceTiming({
        recurrence: onceTarget,
        timeZone: 'UTC',
        now: new Date(dueMs - maxLeadMs),
      }),
    ).toEqual({ ok: true });

    expect(
      validateGenericDigestOnceTiming({
        recurrence: onceTarget,
        timeZone: 'UTC',
        now: new Date(dueMs - maxLeadMs - 1),
      }),
    ).toEqual({
      ok: false,
      reason: 'A one-off time must be within 365 days.',
    });
  });

  it('fails closed on invalid now Date or invalid calendar date without throwing', () => {
    const badNow = validateGenericDigestOnceTiming({
      recurrence: { type: 'once', date: '2026-12-20', time: '08:00' },
      timeZone: 'UTC',
      now: new Date('invalid-date'),
    });
    expect(badNow.ok).toBe(false);

    const badDate = validateGenericDigestOnceTiming({
      recurrence: { type: 'once', date: '2026-02-30', time: '08:00' },
      timeZone: 'UTC',
      now: new Date('2026-02-01T00:00:00.000Z'),
    });
    expect(badDate.ok).toBe(false);
  });

  it('keeps buildGenericDigestCandidate once timing and timeZone failures identical', () => {
    const plugins: ServicePlugin[] = [
      {
        id: 'trello',
        kind: 'native',
        displayName: 'Trello',
        description: 'Trello',
        ui: { category: 'pm', iconKey: 'trello', connectMode: 'oauth2' },
        resolveRuntime: async () => null,
        digestSource: { readItems: async () => ({ items: [] }) },
      },
      {
        id: 'slack',
        kind: 'native',
        displayName: 'Slack',
        description: 'Slack',
        ui: { category: 'chat', iconKey: 'slack', connectMode: 'oauth2' },
        resolveRuntime: async () => null,
        digestDestination: { deliver: async () => ({ externalId: 'ts-1' }) },
      },
    ];
    const config: DigestInput = {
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
        },
        target: { channelId: 'C12345' },
      },
      includeAiSummary: false,
    };

    const onceUtc = { type: 'once' as const, date: '2026-12-20', time: '08:01' };
    const dueUtcMs = Date.parse('2026-12-20T08:01:00.000Z');

    const okAt60s = buildGenericDigestCandidate({
      config,
      recurrence: onceUtc,
      plugins,
      now: new Date(dueUtcMs - 60_000),
      timeZone: 'UTC',
    });
    expect(okAt60s.canAutoDigest).toBe(true);

    const badAt59s = buildGenericDigestCandidate({
      config,
      recurrence: onceUtc,
      plugins,
      now: new Date(dueUtcMs - 59_999),
      timeZone: 'UTC',
    });
    expect(badAt59s).toEqual({
      kind: 'digest',
      canAutoDigest: false,
      disabledReason: 'A one-off time must be at least one minute in the future.',
    });

    const badMax = buildGenericDigestCandidate({
      config,
      recurrence: { type: 'once', date: '2027-12-20', time: '08:00' },
      plugins,
      now: new Date(Date.parse('2027-12-20T08:00:00.000Z') - 365 * DAY_MS - 1),
      timeZone: 'UTC',
    });
    expect(badMax).toEqual({
      kind: 'digest',
      canAutoDigest: false,
      disabledReason: 'A one-off time must be within 365 days.',
    });

    const badTz = buildGenericDigestCandidate({
      config,
      recurrence: { type: 'daily', time: '08:00' },
      plugins,
      now: new Date(dueUtcMs),
      timeZone: 'Not/A_Real_Zone',
    });
    expect(badTz).toEqual({
      kind: 'digest',
      canAutoDigest: false,
      disabledReason: 'Invalid IANA time zone: Not/A_Real_Zone',
    });
  });
});

describe('createScheduleRoutes /confirm clock forwarding', () => {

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

describe('createScheduleRoutes /refresh-preview clock forwarding', () => {
  it('passes live clock callback alongside entry now to service.refreshGenericDigestPreview', async () => {
    const t0 = new Date('2026-12-20T07:59:59.000Z');
    const t1 = new Date('2026-12-20T08:00:01.000Z');
    let currentNow = new Date(t0);
    let capturedNow: Date | undefined;
    let capturedDecisionAt: Date | undefined;
    let hadClockFn = false;

    const refreshGenericDigestPreview = vi.fn(
      async (input: { now?: Date; clock?: () => Date }) => {
        capturedNow = input.now;
        hadClockFn = typeof input.clock === 'function';
        currentNow = new Date(t1);
        capturedDecisionAt = input.clock?.();
        return {
          convId: CONV_ID,
          proposalMessageId: '55555555-5555-4555-8555-555555555555',
          expiresAt: new Date(t1.getTime() + 15 * 60_000).toISOString(),
          metadata: { type: 'schedule_proposal' },
        };
      },
    );

    const stubService = { refreshGenericDigestPreview } as unknown as ScheduleService;
    const app = buildRouteApp(stubService, () => currentNow);

    const res = await request(app)
      .post(`/api/conversations/${CONV_ID}/schedule-proposals/${MSG_ID}/refresh-preview`)
      .send({ expectedConfigHash: HASH_64, includeAiSummary: true });

    expect(res.status).toBe(200);
    expect(refreshGenericDigestPreview).toHaveBeenCalledTimes(1);
    expect(capturedNow?.getTime()).toBe(t0.getTime());
    expect(hadClockFn).toBe(true);
    expect(capturedDecisionAt?.getTime()).toBe(t1.getTime());
  });

  it('provides a default live clock callback to service.refreshGenericDigestPreview when options.clock is omitted', async () => {
    let hadClockFn = false;
    let clockResult: Date | undefined;

    const refreshGenericDigestPreview = vi.fn(
      async (input: { now?: Date; clock?: () => Date }) => {
        hadClockFn = typeof input.clock === 'function';
        clockResult = input.clock?.();
        return {
          convId: CONV_ID,
          proposalMessageId: '55555555-5555-4555-8555-555555555555',
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          metadata: { type: 'schedule_proposal' },
        };
      },
    );

    const stubService = { refreshGenericDigestPreview } as unknown as ScheduleService;
    const app = buildRouteApp(stubService);

    const res = await request(app)
      .post(`/api/conversations/${CONV_ID}/schedule-proposals/${MSG_ID}/refresh-preview`)
      .send({ expectedConfigHash: HASH_64, includeAiSummary: false });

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

  it('rejects decisionAt === expiresAt through checkDigestExpiryAtWrite for both default and custom reauthorization messages', () => {
    const expiresAt = '2026-12-20T01:15:00.000Z';
    const exactClock = vi.fn(() => new Date(expiresAt));
    expect(() => checkDigestExpiryAtWrite(expiresAt, exactClock)).toThrowError(ScheduleConflict);
    try {
      checkDigestExpiryAtWrite(expiresAt, exactClock, 'Reauth expired');
      expect.unreachable('expected STALE_PROPOSAL');
    } catch (err) {
      expect(err).toBeInstanceOf(ScheduleConflict);
      expect((err as ScheduleConflict).code).toBe('STALE_PROPOSAL');
      expect((err as ScheduleConflict).message).toBe('Reauth expired');
    }
  });
});
