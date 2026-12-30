import {captureScheduleArtifact,guardScheduleArtifact,prelockScheduleArtifacts,registerScheduleFields,scheduleRegistry,scheduleSourceContext,tagScheduleContext} from '../slack/slack-schedule-lineage.js';
import type pg from 'pg';
import {
  JIRA_LLM_EGRESS_DISABLED_IN_G2A,
  validateGenericDigestConfigV1,
  type CalendarDigestConfig,
  type DeliveryReceipt,
  type GithubDigestConfig,
  type MyJiraDigestConfig,
  type NotionDigestConfig,
  type ScheduleKind,
  type ScheduleRecurrence,
  type ScheduleRunMessageMetadata,
  type SlackDigestConfig,
  type TelegramDigestConfig,
  type TrelloDigestConfig,
} from '@wap/tool-schemas';
import { MessageRepo } from '../../db/repositories/message-repo.js';
import { ScheduleRepo, type Queryable, type ScheduleRow } from '../../db/repositories/schedule-repo.js';
import { isUuid } from '../../db/repositories/uuid.js';
import {
  DigestLockLinkageChangedError,
  isScheduleRunStatusEligible,
  lockDigestRunWithContext,
  lockDigestSchedule,
  withDigestLockRetry,
  type LockedDigestRunContext,
} from './digest-locks.js';
import type { DigestRunOutcome as CalendarDigestRunOutcome, RunCalendarDigest } from './calendar-digest-runner.js';
import { CALENDAR_DELIVERY_UNKNOWN } from './calendar-digest-runner.js';
import {
  DIGEST_DELIVERY_UNKNOWN_MESSAGE,
  isGenericDigestDispatchedSnapshot,
  RUN_SELECT,
  runState,
  type RunRow,
} from './run-state.js';
import { localLabel, nextOccurrence } from './next-occurrence.js';
import type { ScheduleChange } from './schedule-service.js';
import { SHEETS_DELIVERY_UNKNOWN, type SheetsDigestRunner } from './sheets-digest-runner.js';
import type { DigestRunOutcome as GithubDigestRunOutcome, RunGithubDigest } from './github-digest-runner.js';
import { GITHUB_DELIVERY_UNKNOWN } from './github-digest-runner.js';
import {
  JIRA_READ_UNAVAILABLE,
  JIRA_READ_UNAVAILABLE_PREFIX,
  MYJIRA_DELIVERY_UNKNOWN,
  type MyJiraDigestRunOutcome,
  type RunJiraDigestExecutorFn,
} from './jira-digest-runner.js';
import {
  TRELLO_DELIVERY_UNKNOWN,
  TRELLO_READ_UNAVAILABLE,
  TRELLO_READ_UNAVAILABLE_PREFIX,
  type TrelloDigestRunOutcome,
  type RunTrelloDigest,
} from './trello-digest-runner.js';
import { NOTION_DELIVERY_UNKNOWN, type NotionDigestRunOutcome, type RunNotionDigest } from './notion-digest-runner.js';
import { TELEGRAM_DELIVERY_UNKNOWN, type DigestRunInput, type DigestRunOutcome } from './telegram-digest-runner.js';
import { SLACK_DIGEST_DELIVERY_UNKNOWN, type SlackDigestRunInput, type SlackDigestRunOutcome } from './slack-digest-runner.js';
import { assertDigestScheduleLiveScopeAndAuth } from './digest-scope-guard.js';
import {
  failGenericDigestRunBeforeDispatch,
  getInternalClaimCommitEvidence,
  markGenericDigestNeedsAttention,
  verifyAmbiguousClaimCommit,
} from './delivery-recovery.js';
import {
  GenericDigestLostClaimError,
  GenericDigestPreDispatchError,
  GenericDigestUncertainDeliveryError,
} from './generic-digest-runner.js';
import {
  dispatchLegacyDigest,
  isLegacyJiraEgressBlocked,
  resolveScheduleRoute,
  usesPreRunThreeFailurePausePolicy,
  usesUnapprovedPlanPausePolicy,
  type LegacyDigestKind,
} from './legacy-digest-bridge.js';

export interface RunToPlan {
  runId: string; scheduleId: string; scheduleVersion: number; userId: string;
  name: string; request: string; dueAt: Date; trigger: 'scheduled' | 'manual' | 'replan';
  services?: string[];
  workspaceId?: string | null;
  workspaceMode?: 'legacy' | 'personal' | 'organization';
  timeZone?: string;
}
export interface PreparedRun {
  /** Writes the result with the client of the transaction that holds the schedule row. */
  persist(client: pg.PoolClient): Promise<{ state: 'planned'; planId: string } | { state: 'needs_attention' }>;
  /** Emits SSE after COMMIT. */
  afterCommit(): void;
}
export type PlanRun = (run: RunToPlan, convId: string, signal: AbortSignal) => Promise<PreparedRun>;
/**
 * Executes a V1 generic digest run end-to-end.
 * Implementations MUST honor `signal` across all I/O (source reads, AI summary, and delivery)
 * so `ScheduleRunner.stop()` and timeouts terminate promptly without stranding shutdown.
 */
export type RunGenericDigest = (runId: string, signal: AbortSignal) => Promise<DeliveryReceipt>;
export type ExecuteDigestRun = (run: DigestRunInput, signal: AbortSignal) => Promise<DigestRunOutcome>;
export type ExecuteSlackDigestRun = (run: SlackDigestRunInput, signal: AbortSignal) => Promise<SlackDigestRunOutcome>;

export interface StartedScheduleRun {
  toPlan: RunToPlan;
  convId: string;
  messageId: string;
  scheduleRow: ScheduleRow;
  kind: ScheduleKind | string;
  recurrence: ScheduleRecurrence;
  digestConfig:
    | CalendarDigestConfig
    | GithubDigestConfig
    | TelegramDigestConfig
    | SlackDigestConfig
    | TrelloDigestConfig
    | NotionDigestConfig
    | MyJiraDigestConfig
    | Record<string, unknown>
    | null;
  digestConfigHash: string | null;
}

/** The message a run is planned from (design 5.5), saved first in the run's conversation. */
export function runMessage(run: Pick<RunToPlan, 'name' | 'request' | 'dueAt'>, timeZone: string): string {
  return `${run.request}\n\n(Lượt chạy theo lịch "${run.name}" lúc ${localLabel(run.dueAt, timeZone)}.)`;
}

export interface ScheduleRunnerOptions {
  pool: pg.Pool;
  planRun: PlanRun;
  runGenericDigest?: RunGenericDigest;
  getGenericDigestRunner?: () => RunGenericDigest | undefined;
  runDigest?: RunCalendarDigest | RunGithubDigest;
  runGithubDigest?: RunGithubDigest;
  runTrelloDigest?: RunTrelloDigest;
  runNotionDigest?: RunNotionDigest;
  runJiraDigest?: RunJiraDigestExecutorFn;
  jiraLlmEgressEnabled?: boolean;
  executeDigestRun?: ExecuteDigestRun;
  executeSlackDigestRun?: ExecuteSlackDigestRun;
  timeZone: string;
  encryptionKey?: string;
  gmailOAuthClientId?: string;
  mycalendarOAuthClientId?: string;
  mysheetsOAuthClientId?: string;
  /** Writes the state message of a schedule the runner paused or completed (ScheduleService.recordState). */
  recordState: (client: Queryable, row: ScheduleRow, now: Date) => Promise<ScheduleChange>;
  emit?: (convId: string, event: string, payload: unknown) => unknown;
  now?: () => Date;
  tickMs?: number;
  planTimeoutMs?: number;
  sheetsDigestRunner?: SheetsDigestRunner;
}

const LATE_MS = 10 * 60_000;
const DUE_PER_TICK = 5;
/** Uncertified rows stay due. A tick walks past them instead of rereading the same five. */
const SCAN_CAP = 50;
const MAX_MISSED = 1000;
const BLOCKED = 'Tài khoản không còn hoạt động.';
const UNAPPROVED = '3 lượt liền không được duyệt';
const DIGEST_FAILED_3X = '3 lượt gửi bản tin liên tiếp thất bại';
const GITHUB_DIGEST_FAILED_3X = '3 lượt liền gửi thất bại';
const DIGEST_FAILED = 'Không gửi được bản tin lịch lúc này.';
const DISCARDED = 'Lịch đã thay đổi trong lúc lập kế hoạch. Kết quả này bị bỏ.';
const FAILED = 'Không lập được kế hoạch lúc này. Hãy thử lại.';
const TIMED_OUT = 'Lập kế hoạch quá thời gian cho phép.';
const STOPPED = 'Máy chủ dừng khi đang lập kế hoạch.';
const INTERRUPTED = 'Máy chủ khởi động lại khi đang lập kế hoạch.';
const UNKNOWN_SCHEDULE_KIND = 'Loại lịch không được hỗ trợ.';
const GENERIC_DIGEST_UNAVAILABLE = 'Bộ chạy bản tin tổng hợp chưa sẵn sàng trên máy chủ.';
const GENERIC_DIGEST_CONFIG_INVALID = 'Cấu hình bản tin tổng hợp không hợp lệ hoặc chưa được duyệt.';
const LEGACY_DIGEST_UNAVAILABLE = 'Bộ chạy bản tin cho dịch vụ này chưa sẵn sàng trên máy chủ.';

async function inTransaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let connectionErr: Error | undefined;
  const onError = (err: unknown) => {
    connectionErr = err instanceof Error ? err : new Error(String(err));
  };
  (client as any).on?.('error', onError);
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rbErr) {
      if (!connectionErr) {
        connectionErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
      }
    }
    throw error;
  } finally {
    (client as any).removeListener?.('error', onError);
    client.release(connectionErr);
  }
}

const RECONCILE_BATCH_SIZE = 100;
const CLAIM_COMMIT_VERIFY_MAX_RETRIES = 3;
const CLAIM_COMMIT_VERIFY_BACKOFF_MS = 25;
const SCHEDULED_INSERT_VERIFY_MAX_RETRIES = 2;
const SCHEDULED_INSERT_VERIFY_BACKOFF_MS = 25;

type ScheduledInsertVerificationStatus = 'ready' | 'absent' | 'already_handled' | 'unverifiable';

interface PendingScheduledInsert {
  runId: string;
  scheduleId: string;
  scheduleVersion: number;
  dueAt: Date;
  pendingChanges: ScheduleChange[];
  hadScheduleStateChange: boolean;
}

interface ScheduledInsertVerificationResult {
  status: ScheduledInsertVerificationStatus;
  scheduleModified?: boolean;
  scheduleConvId?: string;
}

function classifyReconcileUnknownDeliveryError(run: RunRow, schedule: ScheduleRow): string {
  const hash = typeof run.dispatched_config_hash === 'string' ? run.dispatched_config_hash : '';
  const cfg =
    run.dispatched_config && typeof run.dispatched_config === 'object' && !Array.isArray(run.dispatched_config)
      ? (run.dispatched_config as Record<string, unknown>)
      : null;

  if (hash !== '' && cfg) {
    if (cfg.source === 'mycalendar' && cfg.version === 1 && Array.isArray(cfg.calendars)) {
      return CALENDAR_DELIVERY_UNKNOWN;
    }
    if (typeof cfg.githubUserId === 'string' && Array.isArray(cfg.repos)) {
      return GITHUB_DELIVERY_UNKNOWN;
    }
    if (
      typeof cfg.workspaceId === 'string' &&
      typeof cfg.grantId === 'string' &&
      typeof cfg.atlassianAccountId === 'string' &&
      Array.isArray(cfg.projects)
    ) {
      return MYJIRA_DELIVERY_UNKNOWN;
    }
    if (
      cfg.destination === 'slack' &&
      typeof cfg.slackCredentialId === 'string' &&
      typeof cfg.channelId === 'string' &&
      Array.isArray(cfg.sources)
    ) {
      return SLACK_DIGEST_DELIVERY_UNKNOWN;
    }
    if (
      typeof cfg.credentialId === 'string' &&
      typeof cfg.telegramUserId === 'string' &&
      typeof cfg.chatId === 'string' &&
      Array.isArray(cfg.sources)
    ) {
      return TELEGRAM_DELIVERY_UNKNOWN;
    }
    if (typeof cfg.trelloMemberId === 'string' && Array.isArray(cfg.boards)) {
      return TRELLO_DELIVERY_UNKNOWN;
    }
  }

  if (isGenericDigestDispatchedSnapshot(run.dispatched_config)) {
    return DIGEST_DELIVERY_UNKNOWN_MESSAGE;
  }

  switch (schedule.kind) {
    case 'digest':
      return DIGEST_DELIVERY_UNKNOWN_MESSAGE;
    case 'sheets_digest':
      return SHEETS_DELIVERY_UNKNOWN;
    case 'trello_digest':
      return TRELLO_DELIVERY_UNKNOWN;
    case 'telegram_digest':
      return TELEGRAM_DELIVERY_UNKNOWN;
    case 'github_digest':
      return GITHUB_DELIVERY_UNKNOWN;
    case 'notion_digest':
      return NOTION_DELIVERY_UNKNOWN;
    case 'myjira_digest':
      return MYJIRA_DELIVERY_UNKNOWN;
    case 'slack_digest':
      return SLACK_DIGEST_DELIVERY_UNKNOWN;
    default:
      return CALENDAR_DELIVERY_UNKNOWN;
  }
}

/** Startup: a run that was planning when the server stopped is interrupted, never planned again on its own. */
export async function reconcileScheduleRuns(pool: pg.Pool): Promise<void> {
  const messages = new MessageRepo(pool);
  const repo = new ScheduleRepo(pool, 'UTC');
  let cursor: { scheduleId: string; id: string } | null = null;

  for (;;) {
    const candidates = await repo.findPlanningRunIdsForReconcile(RECONCILE_BATCH_SIZE, cursor);
    if (candidates.length === 0) break;

    for (const candidate of candidates) {
      await withDigestLockRetry(pool, async (client) => {
        const locked = await lockDigestRunWithContext(client, candidate.id, { lockRunConv: true });
        if (!locked || locked.run.status !== 'planning') return;

        const hasDeliveryMarker = locked.run.delivery_started_at != null;
        const nextStatus = hasDeliveryMarker ? 'needs_attention' : 'interrupted';
        const nextError = hasDeliveryMarker
          ? classifyReconcileUnknownDeliveryError(locked.run, locked.schedule)
          : INTERRUPTED;

        const updated = await client.query<{ conv_id: string | null; error: string }>(
          `UPDATE schedule_runs
              SET status = $2,
                  delivery = NULL,
                  error = $3,
                  updated_at = now()
            WHERE id = $1
              AND status = 'planning'
           RETURNING conv_id, error`,
          [locked.run.id, nextStatus, nextError],
        );

        const row = updated.rows[0];
        if (updated.rowCount !== 1 || !row?.conv_id) return;

        // Answer the run's first message, so reopening the conversation ends its planning state.
        const first = (
          await client.query<{ id: string }>(
            "SELECT id FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_run' ORDER BY created_at, id LIMIT 1",
            [row.conv_id],
          )
        ).rows[0];
        await messages.createMessage(
          row.conv_id,
          'system',
          `Lỗi: ${row.error}`,
          { type: 'planning_error', ...(first ? { replyToMessageId: first.id } : {}) },
          client,
        );
      });
    }

    const last = candidates[candidates.length - 1]!;
    cursor = { scheduleId: last.schedule_id, id: last.id };
    if (candidates.length < RECONCILE_BATCH_SIZE) break;
  }
}

function formatTickError(error: unknown): string {
  if (error instanceof AggregateError) {
    const causes = error.errors
      .map((err) => (err instanceof Error ? err.message : String(err)))
      .join('; ');
    return `${error.message} [${causes}]`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Picks up due schedules every tick and plans their runs one at a time. One API
 * instance: schedule rows are claimed with SKIP LOCKED and each scheduled time
 * is unique, but there is no lease (as for W2-01 recovery).
 */
export class ScheduleRunner {
  private messages: MessageRepo;
  private schedules: ScheduleRepo;
  private registry;
  private now: () => Date;
  private planTimeoutMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private current: AbortController | null = null;
  private activeLockWaitCancels = new Set<() => void>();
  private stopping = false;
  private scanCursor: { at: string; id: string } | null = null;
  private pendingScheduledInserts = new Map<string, PendingScheduledInsert>();
  private verifyingPendingRunIds = new Set<string>();

  constructor(private options: ScheduleRunnerOptions) {
    this.messages = new MessageRepo(options.pool);
    this.schedules = new ScheduleRepo(options.pool, options.timeZone);
    this.registry = scheduleRegistry(options.pool);
    this.now = options.now ?? (() => new Date());
    this.planTimeoutMs = options.planTimeoutMs ?? 180_000;
  }

  start(): void {
    const beat = () => {
      if (this.ticking || this.stopping) return;
      this.ticking = this.tick()
        .catch((error) => console.error('[schedules] tick failed:', formatTickError(error)))
        .finally(() => { this.ticking = null; });
    };
    this.timer = setInterval(beat, this.options.tickMs ?? 30_000);
    this.timer.unref?.();
    beat();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.current?.abort();
    for (const cancel of this.activeLockWaitCancels) cancel();
    await this.ticking;
    await this.queue;
  }

  /** Called after COMMIT only. */
  private send(convId: string, event: string, payload: unknown) {
    try {
      void Promise.resolve(this.options.emit?.(convId, event, payload)).catch(() => undefined);
    } catch { /* A listener cannot undo a committed change. */ }
  }

  private announce(changes: ScheduleChange[]) {
    for (const change of changes) {
      if (change.state) this.send(change.convId, 'schedule_updated', change.sourceBound ? {conversationId:change.convId,reload:true} : { conversationId: change.convId, messageId: change.state.messageId, ...change.state.metadata });
    }
  }

  private async lastThreeExpired(client: pg.PoolClient, scheduleId: string, now: Date): Promise<boolean> {
    const res = await client.query(`${RUN_SELECT} WHERE r.schedule_id=$1 AND r.trigger='scheduled' ORDER BY r.created_at DESC, r.id DESC LIMIT 3`, [scheduleId]);
    return res.rows.length === 3 && res.rows.every((row: RunRow) => runState(row, now) === 'expired');
  }

  private async lastThreeDigestFailed(client: pg.PoolClient, scheduleId: string): Promise<boolean> {
    const res = await client.query(
      `SELECT status FROM schedule_runs WHERE schedule_id=$1 AND trigger='scheduled' ORDER BY created_at DESC, id DESC LIMIT 3`,
      [scheduleId],
    );
    return res.rows.length === 3 && res.rows.every((row: { status: string }) => row.status === 'digest_failed');
  }

  private async pause(client: pg.PoolClient, id: string, reason: string): Promise<ScheduleRow> {
    return (await client.query(
      "UPDATE schedules SET status='paused', pause_reason=$2, next_run_at=NULL, version=version+1, updated_at=now() WHERE id=$1 RETURNING *", [id, reason])).rows[0];
  }

  private async advance(client: pg.PoolClient, id: string, next: Date | null): Promise<ScheduleRow> {
    return (await client.query(
      `UPDATE schedules SET next_run_at=$2, status=CASE WHEN $2::timestamptz IS NULL THEN 'completed' ELSE status END, updated_at=now()
       WHERE id=$1 RETURNING *`, [id, next])).rows[0];
  }

  private insertRun(client: pg.PoolClient, row: ScheduleRow, dueAt: Date, status: string, extra: { missedCount?: number; error?: string } = {}) {
    return client.query(
      `INSERT INTO schedule_runs(schedule_id, schedule_version, trigger, due_at, status, missed_count, error)
       VALUES($1, $2, 'scheduled', $3, $4, $5, $6)
       ON CONFLICT (schedule_id, due_at) WHERE trigger = 'scheduled' DO NOTHING RETURNING id`,
      [row.id, row.version, dueAt, status, extra.missedCount ?? 0, extra.error ?? null]);
  }

  private async withLockWaitCancel<T>(
    client: pg.PoolClient,
    work: () => Promise<T>,
  ): Promise<{ canceled: boolean; value: T }> {
    const backendPid = (client as { processID?: number | null }).processID;
    let cancelTimer: ReturnType<typeof setInterval> | null = null;
    let closed = false;
    let lockWaitCanceled = false;
    const pendingCancels = new Set<Promise<unknown>>();
    const cancelWait = () => {
      if (closed) return;
      lockWaitCanceled = true;
      const sendCancel = () => {
        if (closed || typeof backendPid !== 'number' || backendPid <= 0) return;
        const req = this.options.pool
          .query(
            `SELECT pg_cancel_backend(pid)
               FROM pg_stat_activity
              WHERE pid = $1
                AND state = 'active'
                AND wait_event_type = 'Lock'`,
            [backendPid],
          )
          .catch(() => undefined);
        pendingCancels.add(req);
        void req.finally(() => {
          pendingCancels.delete(req);
        });
      };
      sendCancel();
      if (!cancelTimer && !closed) {
        cancelTimer = setInterval(sendCancel, 50);
        cancelTimer.unref?.();
      }
    };
    this.activeLockWaitCancels.add(cancelWait);
    try {
      const value = await work();
      return { canceled: lockWaitCanceled, value };
    } finally {
      closed = true;
      if (cancelTimer) clearInterval(cancelTimer);
      this.activeLockWaitCancels.delete(cancelWait);
      if (pendingCancels.size > 0) {
        await Promise.allSettled(pendingCancels);
      }
    }
  }

  /**
   * Verifies on a fresh PostgreSQL connection (strictly in H-13 schedule -> run order)
   * whether an ambiguous scheduled-run `INSERT ... COMMIT` durably committed.
   */
  async verifyScheduledInsert(input: {
    runId: string;
    scheduleId: string;
    scheduleVersion: number;
    dueAt: Date;
    pendingChanges?: ScheduleChange[];
    hadScheduleStateChange?: boolean;
  }): Promise<ScheduledInsertVerificationStatus> {
    const result = await this.verifyScheduledInsertInternal(input);
    return result.status;
  }

  private async verifyScheduledInsertInternal(input: {
    runId: string;
    scheduleId: string;
    scheduleVersion: number;
    dueAt: Date;
  }): Promise<ScheduledInsertVerificationResult> {
    if (!isUuid(input.scheduleId) || !isUuid(input.runId)) {
      return { status: 'already_handled' };
    }
    const inputDueMs = input.dueAt.getTime();
    if (!Number.isFinite(inputDueMs) || !Number.isSafeInteger(input.scheduleVersion)) {
      return { status: 'already_handled' };
    }

    const maxLinkageAttempts = 2;
    for (let attempt = 1; attempt <= maxLinkageAttempts; attempt++) {
      if (this.stopping) {
        return { status: 'unverifiable' };
      }

      let client: pg.PoolClient | undefined;
      let connectionErr: Error | undefined;
      let released = false;
      const onError = (err: unknown) => {
        connectionErr = err instanceof Error ? err : new Error(String(err));
      };
      const releaseClient = (err?: Error) => {
        if (released || !client) return;
        released = true;
        (client as any).removeListener?.('error', onError);
        client.release(err);
      };

      try {
        client = await this.options.pool.connect();
        (client as any).on?.('error', onError);
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '10s';");

        const { canceled: lockWaitCanceled, value: lockedSchedule } = await this.withLockWaitCancel(
          client,
          () => lockDigestSchedule(client!, input.scheduleId),
        );

        if (lockWaitCanceled) {
          await client.query('ROLLBACK');
          releaseClient(connectionErr);
          return { status: 'unverifiable' };
        }
        if (!lockedSchedule) {
          await client.query('ROLLBACK');
          releaseClient(connectionErr);
          return { status: 'already_handled' };
        }

        const runRes = await client.query<{
          id: string;
          schedule_id: string;
          schedule_version: number;
          trigger: string;
          due_at: Date | string;
          status: string;
          conv_id: string | null;
          delivery_started_at: Date | string | null;
          delivery: unknown;
          delivery_resolution: string | null;
        }>(
          `SELECT id,
                  schedule_id,
                  schedule_version,
                  trigger,
                  due_at,
                  status,
                  conv_id,
                  delivery_started_at,
                  delivery,
                  delivery_resolution
             FROM schedule_runs
            WHERE id = $1
            FOR UPDATE`,
          [input.runId],
        );

        const row = runRes.rows[0];
        if (!row) {
          await client.query('ROLLBACK');
          releaseClient(connectionErr);
          return { status: 'absent' };
        }

        const rowDueMs = new Date(row.due_at).getTime();
        const isCleanUnstartedMatch =
          row.schedule_id === input.scheduleId &&
          Number(row.schedule_version) === input.scheduleVersion &&
          row.trigger === 'scheduled' &&
          Number.isFinite(rowDueMs) &&
          rowDueMs === inputDueMs &&
          row.status === 'planning' &&
          row.conv_id == null &&
          row.delivery_started_at == null &&
          row.delivery == null &&
          row.delivery_resolution == null;

        if (!isCleanUnstartedMatch) {
          await client.query('ROLLBACK');
          releaseClient(connectionErr);
          return { status: 'already_handled' };
        }

        const scheduleModified = Number(lockedSchedule.schedule.version) !== input.scheduleVersion;
        const scheduleConvId = lockedSchedule.scheduleConv.id;
        await client.query('ROLLBACK');
        releaseClient(connectionErr);
        return {
          status: 'ready',
          scheduleModified,
          scheduleConvId,
        };
      } catch (verifyErr) {
        if (client) {
          try {
            await client.query('ROLLBACK');
          } catch (rbErr) {
            if (!connectionErr) {
              connectionErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
            }
          }
          const errToRelease =
            connectionErr ??
            (verifyErr instanceof DigestLockLinkageChangedError
              ? undefined
              : verifyErr instanceof Error
                ? verifyErr
                : new Error(String(verifyErr)));
          releaseClient(errToRelease);
        }
        if (verifyErr instanceof DigestLockLinkageChangedError && attempt < maxLinkageAttempts && !this.stopping) {
          continue;
        }
        return { status: 'unverifiable' };
      } finally {
        releaseClient(connectionErr);
      }
    }

    return { status: 'unverifiable' };
  }

  private applyVerifiedScheduledInsert(
    pending: PendingScheduledInsert,
    verified: ScheduledInsertVerificationResult,
  ): {
    enqueuedRunId?: string;
    changes: ScheduleChange[];
    reloadConvId?: string;
    outcome: 'ready' | 'resolved_without_run' | 'unverifiable';
  } {
    if (verified.status === 'ready') {
      this.pendingScheduledInserts.delete(pending.runId);
      const hasStateChanges =
        pending.hadScheduleStateChange && pending.pendingChanges.some((c) => Boolean(c.state));
      if (pending.pendingChanges.length > 0 && hasStateChanges) {
        if (!verified.scheduleModified) {
          return {
            enqueuedRunId: pending.runId,
            changes: pending.pendingChanges,
            outcome: 'ready',
          };
        }
        return {
          enqueuedRunId: pending.runId,
          changes: [],
          ...(verified.scheduleConvId ? { reloadConvId: verified.scheduleConvId } : {}),
          outcome: 'ready',
        };
      }
      return { enqueuedRunId: pending.runId, changes: [], outcome: 'ready' };
    }

    if (verified.status === 'absent' || verified.status === 'already_handled') {
      this.pendingScheduledInserts.delete(pending.runId);
      return { changes: [], outcome: 'resolved_without_run' };
    }

    // Rotate unverifiable entries to the back of the Map so later entries are not starved.
    this.pendingScheduledInserts.delete(pending.runId);
    this.pendingScheduledInserts.set(pending.runId, pending);
    return { changes: [], outcome: 'unverifiable' };
  }

  private async handleLostScheduledInsertAck(
    pendingInsert: PendingScheduledInsert,
  ): Promise<{ changes: ScheduleChange[]; runId?: string }> {
    let verified = await this.verifyScheduledInsertInternal(pendingInsert);
    for (
      let attempt = 1;
      attempt <= SCHEDULED_INSERT_VERIFY_MAX_RETRIES && verified.status === 'unverifiable' && !this.stopping;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, SCHEDULED_INSERT_VERIFY_BACKOFF_MS * attempt));
      if (this.stopping) break;
      verified = await this.verifyScheduledInsertInternal(pendingInsert);
    }

    const resolved = this.applyVerifiedScheduledInsert(pendingInsert, verified);
    if (resolved.outcome === 'ready') {
      if (resolved.reloadConvId) {
        this.send(resolved.reloadConvId, 'schedule_updated', {
          conversationId: resolved.reloadConvId,
          reload: true,
        });
      }
      return {
        changes: resolved.changes,
        ...(resolved.enqueuedRunId ? { runId: resolved.enqueuedRunId } : {}),
      };
    }

    if (resolved.outcome === 'unverifiable') {
      console.warn(
        `[schedules] scheduled insert commit outcome remains unverifiable (runId=${pendingInsert.runId}, scheduleId=${pendingInsert.scheduleId}); deferring verification to next tick`,
      );
    }
    return { changes: [] };
  }

  /** One tick: claim due schedules, record their runs, then plan the new runs one at a time. */
  async tick(): Promise<void> {
    const now = this.now();
    const { timeZone } = this.options;
    const toPlan: string[] = [];
    const queuedRunIds = new Set<string>();
    const enqueueRun = (runId: string) => {
      if (!queuedRunIds.has(runId)) {
        queuedRunIds.add(runId);
        toPlan.push(runId);
      }
    };
    const changes: ScheduleChange[] = [];
    const reloadConvIds = new Set<string>();
    const errors: unknown[] = [];
    // Read only bounded candidate IDs first. Each candidate runs in its own TX,
    // acquires Slack source prelocks, then acquires H-13 locks via
    // lockDigestSchedule(skipLocked: true). Busy/changed/failing rows roll back
    // cleanly so later due candidates in the queue are never blocked or starved.
    try {
      if (!this.stopping && this.pendingScheduledInserts.size > 0) {
        const pendingBatch = Array.from(this.pendingScheduledInserts.values()).slice(0, DUE_PER_TICK);
        for (const pending of pendingBatch) {
          if (this.stopping || toPlan.length >= DUE_PER_TICK) break;
          if (this.verifyingPendingRunIds.has(pending.runId)) continue;
          this.verifyingPendingRunIds.add(pending.runId);
          try {
            const verified = await this.verifyScheduledInsertInternal(pending);
            const resolved = this.applyVerifiedScheduledInsert(pending, verified);
            changes.push(...resolved.changes);
            if (resolved.reloadConvId) reloadConvIds.add(resolved.reloadConvId);
            if (resolved.enqueuedRunId) enqueueRun(resolved.enqueuedRunId);
          } catch (error) {
            errors.push(error);
          } finally {
            this.verifyingPendingRunIds.delete(pending.runId);
          }
        }
      }

      let inspected = 0;
      while (!this.stopping && toPlan.length < DUE_PER_TICK && inspected < SCAN_CAP) {
        const scan = await this.options.pool.connect();
        let candidates: Array<{ id: string; cursor_at: string }>;
        try {
          candidates = await this.schedules.findDueCandidateIds(now, DUE_PER_TICK, this.scanCursor, scan);
        } finally {
          scan.release();
        }
        if (!candidates.length) {
          this.scanCursor = null;
          break;
        }
        let last: { id: string; cursor_at: string } | null = null;
        for (const candidate of candidates) {
          if (this.stopping || toPlan.length >= DUE_PER_TICK || inspected >= SCAN_CAP) break;
          inspected++;
          last = candidate;
          try {
            const committed = await this.claimDueScheduleCandidate(candidate.id, now, timeZone);
            changes.push(...committed.changes);
            if (committed.runId) enqueueRun(committed.runId);
          } catch (error) {
            errors.push(error);
          }
        }
        this.scanCursor =
          last && candidates.length === DUE_PER_TICK && toPlan.length < DUE_PER_TICK
            ? { at: last.cursor_at, id: last.id }
            : null;
        if (this.scanCursor === null) break;
      }
    } catch (error) {
      errors.push(error);
    } finally {
      this.announce(changes);
      for (const convId of reloadConvIds) {
        this.send(convId, 'schedule_updated', { conversationId: convId, reload: true });
      }
      for (const runId of toPlan) {
        if (this.stopping) break;
        try {
          await this.planNow(runId);
        } catch (error) {
          errors.push(error);
        }
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Schedule tick encountered multiple errors.');
  }

  private async claimDueScheduleCandidate(
    candidateId: string,
    now: Date,
    timeZone: string,
  ): Promise<{ changes: ScheduleChange[]; runId?: string }> {
    const client = await this.options.pool.connect();
    let connectionErr: Error | undefined;
    const onError = (err: unknown) => {
      connectionErr = err instanceof Error ? err : new Error(String(err));
    };
    (client as any).on?.('error', onError);
    let released = false;
    const releaseClient = (err?: Error) => {
      if (released) return;
      released = true;
      (client as any).removeListener?.('error', onError);
      client.release(err);
    };
    let pendingInsert: PendingScheduledInsert | undefined;
    let commitAttempted = false;
    let committedSuccessfully = false;
    try {
      await client.query('BEGIN');
      const candidateChanges: ScheduleChange[] = [];
      const state = await captureScheduleArtifact(client, this.registry, 'schedules', candidateId);
      if (!state) {
        await client.query('ROLLBACK');
        return { changes: [] };
      }
      await prelockScheduleArtifacts(client, this.registry, [state]);
      const locked = await lockDigestSchedule(client, candidateId, { skipLocked: true });
      if (!locked) {
        await client.query('ROLLBACK');
        return { changes: [] };
      }
      const row = locked.schedule;
      if (
        locked.scheduleConv.id !== state.convId ||
        row.user_id !== state.owner ||
        row.status !== 'active' ||
        !row.next_run_at ||
        new Date(row.next_run_at).getTime() > now.getTime()
      ) {
        await client.query('ROLLBACK');
        return { changes: [] };
      }
      const checked = await guardScheduleArtifact(client, this.registry, state, 'planning', 'UPDATE');
      if (!checked.allowed) {
        if (checked.source) await this.pause(client, row.id, 'slack_source_invalidated');
        await client.query('COMMIT');
        return { changes: candidateChanges };
      }
      const segments = checked.segments;
      tagScheduleContext(row, segments);
      // A run started by hand is still planning; look again next tick.
      if ((await client.query("SELECT 1 FROM schedule_runs WHERE schedule_id=$1 AND status='planning'", [row.id])).rowCount) {
        await client.query('ROLLBACK');
        return { changes: [] };
      }
      const ownerStatus = (
        await client.query<{ status: string }>('SELECT status FROM users WHERE id = $1', [row.user_id])
      ).rows[0]?.status;
      const memberStatus =
        row.workspace_mode === 'organization' && row.workspace_id
          ? (
              await client.query<{ status: string }>(
                'SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
                [row.workspace_id, row.user_id],
              )
            ).rows[0]?.status
          : undefined;
      const dueAt = new Date(row.next_run_at);
      if (ownerStatus !== 'active' || (row.workspace_mode === 'organization' && memberStatus !== 'active')) {
        await this.insertRun(client, row, dueAt, 'blocked', { error: BLOCKED });
        candidateChanges.push(
          await this.options.recordState(client, tagScheduleContext(await this.pause(client, row.id, BLOCKED), segments), now),
        );
        await client.query('COMMIT');
        return { changes: candidateChanges };
      }
      if (now.getTime() - dueAt.getTime() > LATE_MS) {
        // Missed while the server was off: one row for all of them, no write is ever replayed.
        let missed = 0;
        let next: Date | null = dueAt;
        while (next && next.getTime() <= now.getTime() && missed < MAX_MISSED) {
          missed++;
          next = nextOccurrence(row.recurrence, next, timeZone);
        }
        await this.insertRun(client, row, dueAt, 'missed', { missedCount: missed });
        const moved = await this.advance(client, row.id, next);
        if (moved.status === 'completed') {
          candidateChanges.push(await this.options.recordState(client, tagScheduleContext(moved, segments), now));
        }
        await client.query('COMMIT');
        return { changes: candidateChanges };
      }
      if (
        usesUnapprovedPlanPausePolicy(row.kind) &&
        (await this.lastThreeExpired(client, row.id, now))
      ) {
        candidateChanges.push(
          await this.options.recordState(client, tagScheduleContext(await this.pause(client, row.id, UNAPPROVED), segments), now),
        );
        await client.query('COMMIT');
        return { changes: candidateChanges };
      }
      if (usesPreRunThreeFailurePausePolicy(row.kind) && (await this.lastThreeDigestFailed(client, row.id))) {
        candidateChanges.push(
          await this.options.recordState(client, tagScheduleContext(await this.pause(client, row.id, DIGEST_FAILED_3X), segments), now),
        );
        await client.query('COMMIT');
        return { changes: candidateChanges };
      }
      const inserted = await this.insertRun(client, row, dueAt, 'planning');
      const runId =
        inserted.rowCount === 1 && typeof inserted.rows[0]?.id === 'string'
          ? (inserted.rows[0].id as string)
          : undefined;
      const moved = await this.advance(
        client,
        row.id,
        nextOccurrence(row.recurrence, new Date(Math.max(now.getTime(), dueAt.getTime())), timeZone),
      );
      if (moved.status === 'completed') {
        candidateChanges.push(await this.options.recordState(client, tagScheduleContext(moved, segments), now));
      }
      if (runId) {
        pendingInsert = {
          runId,
          scheduleId: row.id,
          scheduleVersion: Number(row.version),
          dueAt,
          pendingChanges: candidateChanges,
          hadScheduleStateChange: candidateChanges.some((c) => Boolean(c.state)),
        };
      }
      commitAttempted = true;
      await client.query('COMMIT');
      committedSuccessfully = true;
      return { changes: candidateChanges, ...(runId ? { runId } : {}) };
    } catch (error) {
      if (commitAttempted && !committedSuccessfully && pendingInsert) {
        const evictionErr =
          connectionErr ?? (error instanceof Error ? error : new Error(String(error)));
        releaseClient(evictionErr);
        return this.handleLostScheduledInsertAck(pendingInsert);
      }
      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        if (!connectionErr) {
          connectionErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
        }
      }
      if (
        error instanceof DigestLockLinkageChangedError ||
        (error instanceof Error && error.message === 'SLACK_SCHEDULE_CHANGED')
      ) {
        return { changes: [] };
      }
      throw error;
    } finally {
      releaseClient(connectionErr);
    }
  }

  /** Queues a planning run; runs are planned one at a time in this process. */
  planNow(runId: string): Promise<void> {
    const job = this.queue.then(() => this.planOne(runId));
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async planOne(runId: string): Promise<void> {
    const { pool, timeZone } = this.options;
    let started: StartedScheduleRun | null;
    try {
      started = await withDigestLockRetry(pool, async (client) => {
        const found = (await client.query('SELECT schedule_id FROM schedule_runs WHERE id=$1', [runId])).rows[0];
        if (!found) return null;
        const state = await captureScheduleArtifact(client, this.registry, 'schedules', found.schedule_id);
        const runState = await captureScheduleArtifact(client, this.registry, 'schedule_runs', runId);
        if (!state || !runState) return null;
        await prelockScheduleArtifacts(client, this.registry, [state, runState]);

        const { canceled: lockWaitCanceled, value: locked } = await this.withLockWaitCancel(
          client,
          () => lockDigestRunWithContext(client, runId, { nowait: this.stopping }),
        );
        if (lockWaitCanceled || !locked) return null;
        if (
          locked.schedule.id !== state.id ||
          locked.scheduleConv.id !== state.convId ||
          locked.run.id !== runState.id ||
          locked.scheduleConv.id !== runState.convId
        ) {
          throw new DigestLockLinkageChangedError('schedule_conversation_changed');
        }
        let checked;
        let runChecked;
        try {
          checked = await guardScheduleArtifact(client, this.registry, state, 'planning', 'UPDATE');
          runChecked = await guardScheduleArtifact(client, this.registry, runState, 'planning', 'UPDATE');
        } catch (error) {
          if (error instanceof Error && error.message === 'SLACK_SCHEDULE_CHANGED') {
            throw new DigestLockLinkageChangedError('schedule_conversation_changed');
          }
          throw error;
        }
        const scheduleRowLocked = locked.schedule;
        const runRowLocked = locked.run;
        const run = {
          ...checked.row,
          ...runChecked.row,
          user_id: scheduleRowLocked.user_id,
          name: checked.row.name,
          request: checked.row.request,
          schedule_conv_id: scheduleRowLocked.conv_id,
          schedule_status: scheduleRowLocked.status,
          current_schedule_version: scheduleRowLocked.version,
          schedule_created_at: scheduleRowLocked.created_at,
          schedule_updated_at: scheduleRowLocked.updated_at,
        };
        if (runRowLocked.status !== 'planning' || runRowLocked.delivery_started_at != null || runRowLocked.delivery_resolution != null) return null;
        const eligible = await isScheduleRunStatusEligible(client, scheduleRowLocked, runRowLocked);
        if (!checked.allowed || !runChecked.allowed || !eligible) {
          await client.query(
            "UPDATE schedule_runs SET status='discarded', plan_id=NULL, error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",
            [runId, DISCARDED],
          );
          return null;
        }
        const segments = checked.segments;
        const dueAt = new Date(runRowLocked.due_at);
        const label = localLabel(dueAt, timeZone);
        const metadata: ScheduleRunMessageMetadata = {
          type: 'schedule_run',
          scheduleId: scheduleRowLocked.id,
          runId: runRowLocked.id,
          name: run.name,
          dueAt: dueAt.toISOString(),
          trigger: runRowLocked.trigger,
        };
        let convId: string;
        let firstMessageId: string;
        const existingConvId =
          typeof runRowLocked.conv_id === 'string' && runRowLocked.conv_id.trim()
            ? runRowLocked.conv_id
            : null;
        if (existingConvId) {
          convId = existingConvId;
          const existingFirst = (
            await client.query(
              "SELECT id FROM messages WHERE conv_id=$1 AND metadata->>'type'='schedule_run' ORDER BY created_at, id LIMIT 1",
              [convId],
            )
          ).rows[0];
          if (existingFirst?.id) {
            firstMessageId = existingFirst.id as string;
          } else {
            const content = runMessage({ name: run.name, request: run.request, dueAt }, timeZone);
            const first = segments.length
              ? await this.messages.createSlackRunMessage(convId, content, metadata, { segments, selectors: ['content', 'metadata.name'] }, client)
              : await this.messages.createMessage(convId, 'user', content, metadata, client);
            firstMessageId = first.id;
          }
        } else {
          convId = (await client.query(
            "INSERT INTO conversations(user_id, status, title, workspace_id, workspace_mode) VALUES($1, 'chatting', $2, $3, $4) RETURNING id",
            [scheduleRowLocked.user_id, `Lịch: ${run.name} · ${label}`, scheduleRowLocked.workspace_id ?? null, scheduleRowLocked.workspace_mode ?? 'legacy'],
          )).rows[0].id as string;
          const attached = await client.query(
            `UPDATE schedule_runs
                SET conv_id = $2, updated_at = now()
              WHERE id = $1
                AND schedule_id = $3
                AND status = 'planning'
                AND delivery_started_at IS NULL
                AND delivery_resolution IS NULL
                AND conv_id IS NULL
             RETURNING id`,
            [runId, convId, scheduleRowLocked.id],
          );
          if (attached.rowCount !== 1) return null;
          await registerScheduleFields(client, this.registry, 'conversations', convId, scheduleRowLocked.user_id, segments, ['title']);
          const content = runMessage({ name: run.name, request: run.request, dueAt }, timeZone);
          const first = segments.length
            ? await this.messages.createSlackRunMessage(convId, content, metadata, { segments, selectors: ['content', 'metadata.name'] }, client)
            : await this.messages.createMessage(convId, 'user', content, metadata, client);
          firstMessageId = first.id;
        }
        const toPlan: RunToPlan = {
          runId: runRowLocked.id,
          scheduleId: scheduleRowLocked.id,
          scheduleVersion: runRowLocked.schedule_version,
          userId: scheduleRowLocked.user_id,
          name: run.name,
          request: run.request,
          dueAt,
          trigger: runRowLocked.trigger,
          services: Array.isArray(scheduleRowLocked.services) ? scheduleRowLocked.services : [],
          workspaceId: scheduleRowLocked.workspace_id ?? null,
          workspaceMode: scheduleRowLocked.workspace_mode ?? 'legacy',
          timeZone,
        };
        const scheduleRow: ScheduleRow = {
          ...scheduleRowLocked,
          name: run.name,
          request: run.request,
          workspace_id: scheduleRowLocked.workspace_id ?? null,
          workspace_mode: scheduleRowLocked.workspace_mode ?? 'legacy',
        };
        return {
          toPlan: tagScheduleContext(toPlan, segments),
          convId,
          messageId: firstMessageId,
          scheduleRow,
          kind: scheduleRowLocked.kind as ScheduleKind,
          recurrence: scheduleRowLocked.recurrence as ScheduleRecurrence,
          digestConfig: (scheduleRowLocked.digest_config ?? null) as StartedScheduleRun['digestConfig'],
          digestConfigHash: (scheduleRowLocked.digest_config_hash ?? null) as string | null,
        };
      });
    } catch (error) {
      const pgCode = (error as { code?: string } | null)?.code;
      if (this.stopping && (pgCode === '57014' || pgCode === '55P03')) {
        return;
      }
      throw error;
    }
    if (!started) return;

    await this.dispatchStartedRun(runId, started);
  }

  /**
   * Explicit routing boundary for a claimed schedule run.
   * Only `'plan'` may invoke `planRun`; `'digest'` runs through T7 `runGenericDigest`;
   * the 8 legacy `*_digest` kinds route through `legacy-digest-bridge.ts`;
   * any unknown kind fails closed without invoking the planner or any digest runner.
   */
  async dispatchStartedRun(
    runId: string,
    started: StartedScheduleRun,
  ): Promise<'plan' | 'generic' | 'legacy' | 'unknown'> {
    const decision = resolveScheduleRoute(started.kind);

    if (decision.route === 'plan') {
      await this.executePlanOne(runId, started);
      return 'plan';
    }

    if (decision.route === 'generic') {
      await this.executeGenericDigestOne(runId, started);
      return 'generic';
    }

    if (decision.route === 'legacy') {
      await this.executeLegacyDigestViaBridge(runId, started, decision.kind);
      return 'legacy';
    }

    await this.failUnknownScheduleKind(runId, started);
    return 'unknown';
  }

  private async executeLegacyDigestViaBridge(
    runId: string,
    started: StartedScheduleRun,
    kind: LegacyDigestKind,
  ): Promise<void> {
    const { pool } = this.options;
    const jiraEgressBlocked = isLegacyJiraEgressBlocked({
      kind,
      services: started.toPlan.services,
      digestConfig: started.digestConfig,
      jiraLlmEgressEnabled: this.options.jiraLlmEgressEnabled,
    });
    const liveGuard = jiraEgressBlocked
      ? undefined
      : await assertDigestScheduleLiveScopeAndAuth({
          pool,
          scheduleId: started.toPlan.scheduleId,
          claimedWorkspaceId: started.toPlan.workspaceId,
          encryptionKey: this.options.encryptionKey,
          gmailOAuthClientId: this.options.gmailOAuthClientId,
          mycalendarOAuthClientId: this.options.mycalendarOAuthClientId,
          mysheetsOAuthClientId: this.options.mysheetsOAuthClientId,
        });
    if (liveGuard) {
      started.toPlan.workspaceId = liveGuard.trustedWorkspaceId;
      started.toPlan.workspaceMode = liveGuard.trustedWorkspaceMode as RunToPlan['workspaceMode'];
    }
    if (jiraEgressBlocked || liveGuard?.allowed === false) {
      const blockReason = jiraEgressBlocked
        ? JIRA_LLM_EGRESS_DISABLED_IN_G2A + ': Bản tin Jira đang bị tắt bởi cấu hình máy chủ.'
        : liveGuard?.pauseReason ?? BLOCKED;
      const now = this.now();
      const blockedChanges = await withDigestLockRetry(pool, async (client) => {
        const changes: ScheduleChange[] = [];
        const locked = await lockDigestRunWithContext(client, runId);
        if (!locked || locked.run.status !== 'planning' || locked.run.delivery_started_at != null || locked.run.delivery_resolution != null) return changes;
        const schedule = locked.schedule;
        const targetConvId = locked.run.conv_id ?? started.convId;
        await this.messages.createMessage(
          targetConvId,
          'system',
          `Lỗi: ${blockReason}`,
          { type: 'planning_error', replyToMessageId: started.messageId },
          client,
        );
        await client.query(
          "UPDATE schedule_runs SET status='blocked', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",
          [runId, blockReason],
        );
        if (schedule.status === 'active' && schedule.version === started.toPlan.scheduleVersion) {
          const paused = await this.pause(client, schedule.id, blockReason);
          changes.push(await this.options.recordState(client, paused, now));
        }
        return changes;
      });
      this.announce(blockedChanges);
      this.send(started.convId, 'error', {
        conversationId: started.convId,
        message: blockReason,
        replyToMessageId: started.messageId,
      });
      return;
    }

    await dispatchLegacyDigest(kind, {
      sheets_digest: async () => {
        if (!this.options.sheetsDigestRunner) {
          await this.failUnconfiguredLegacyDigest(runId, started);
          return;
        }
        await this.executeDigestRun(runId, started);
      },
      calendar_digest: async () => {
        if (!this.options.runDigest) {
          await this.failUnconfiguredLegacyDigest(runId, started);
          return;
        }
        await this.runDigestOne({
          ...started,
          digestConfig: started.digestConfig as CalendarDigestConfig | null,
        });
      },
      github_digest: async () => {
        if (!this.options.runGithubDigest && !this.options.runDigest) {
          await this.failUnconfiguredLegacyDigest(runId, started);
          return;
        }
        await this.executeGithubDigestOne(runId, {
          ...started,
          kind,
          digestConfig: started.digestConfig as GithubDigestConfig | null,
        });
      },
      trello_digest: async () => {
        if (!this.options.runTrelloDigest) {
          await this.failUnconfiguredLegacyDigest(runId, started);
          return;
        }
        await this.executeGithubDigestOne(
          runId,
          {
            ...started,
            kind,
            digestConfig: started.digestConfig as any,
          },
          this.options.runTrelloDigest as any,
        );
      },
      notion_digest: async () => {
        if (!this.options.runNotionDigest) {
          await this.failUnconfiguredLegacyDigest(runId, started);
          return;
        }
        await this.executeGithubDigestOne(
          runId,
          {
            ...started,
            kind,
            digestConfig: started.digestConfig as any,
          },
          this.options.runNotionDigest as any,
        );
      },
      myjira_digest: async () => {
        if (!this.options.runJiraDigest) {
          await this.failUnconfiguredLegacyDigest(runId, started);
          return;
        }
        await this.executeGithubDigestOne(
          runId,
          {
            ...started,
            kind,
            digestConfig: started.digestConfig as any,
          },
          this.options.runJiraDigest as any,
        );
      },
      telegram_digest: async () => {
        if (!this.options.executeDigestRun) {
          await this.failUnconfiguredLegacyDigest(runId, started);
          return;
        }
        await this.executeMultiSourceDigestOne(
          runId,
          {
            ...started,
            digestConfig: started.digestConfig as TelegramDigestConfig | null,
          },
          'telegram_digest',
        );
      },
      slack_digest: async () => {
        if (!this.options.executeSlackDigestRun) {
          await this.failUnconfiguredLegacyDigest(runId, started);
          return;
        }
        await this.executeMultiSourceDigestOne(
          runId,
          {
            ...started,
            digestConfig: started.digestConfig as SlackDigestConfig | null,
          },
          'slack_digest',
        );
      },
    });
  }

  private async failUnconfiguredLegacyDigest(runId: string, started: StartedScheduleRun): Promise<void> {
    const { pool } = this.options;
    const ended = await withDigestLockRetry(pool, async (client) => {
      const locked = await lockDigestRunWithContext(client, runId);
      if (!locked || locked.run.status !== 'planning' || locked.run.delivery_started_at != null || locked.run.delivery_resolution != null) {
        return false;
      }
      const targetConvId = locked.run.conv_id ?? started.convId;
      await this.messages.createMessage(
        targetConvId,
        'system',
        `Lỗi: ${LEGACY_DIGEST_UNAVAILABLE}`,
        { type: 'planning_error', replyToMessageId: started.messageId },
        client,
      );
      const updated = await client.query(
        "UPDATE schedule_runs SET status='digest_failed', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",
        [runId, LEGACY_DIGEST_UNAVAILABLE],
      );
      return updated.rowCount === 1;
    });
    if (ended) {
      this.send(started.convId, 'error', {
        conversationId: started.convId,
        message: LEGACY_DIGEST_UNAVAILABLE,
        replyToMessageId: started.messageId,
      });
    }
  }

  private async failUnknownScheduleKind(runId: string, started: StartedScheduleRun): Promise<void> {
    const { pool } = this.options;
    const ended = await withDigestLockRetry(pool, async (client) => {
      const locked = await lockDigestRunWithContext(client, runId);
      if (!locked || locked.run.status !== 'planning' || locked.run.delivery_started_at != null || locked.run.delivery_resolution != null) {
        return false;
      }
      const targetConvId = locked.run.conv_id ?? started.convId;
      await this.messages.createMessage(
        targetConvId,
        'system',
        `Lỗi: ${UNKNOWN_SCHEDULE_KIND}`,
        { type: 'planning_error', replyToMessageId: started.messageId },
        client,
      );
      const updated = await client.query(
        "UPDATE schedule_runs SET status='blocked', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",
        [runId, UNKNOWN_SCHEDULE_KIND],
      );
      return updated.rowCount === 1;
    });
    if (ended) {
      this.send(started.convId, 'error', {
        conversationId: started.convId,
        message: UNKNOWN_SCHEDULE_KIND,
        replyToMessageId: started.messageId,
      });
    }
  }

  private async failGenericDigestPreDispatchAtomic(
    runId: string,
    started: StartedScheduleRun,
    status: 'digest_failed' | 'blocked' | 'interrupted',
    reason: string,
    options: { pauseOnBlocked: boolean },
  ): Promise<void> {
    const { pool } = this.options;
    const now = this.now();
    const outcome = await withDigestLockRetry(pool, async (client) => {
      const changes: ScheduleChange[] = [];
      const locked = await lockDigestRunWithContext(client, runId);
      if (
        !locked ||
        locked.run.schedule_id !== started.toPlan.scheduleId ||
        locked.run.schedule_version !== started.toPlan.scheduleVersion ||
        locked.run.status !== 'planning' ||
        locked.run.delivery_started_at != null ||
        locked.run.delivery_resolution != null
      ) {
        return { updated: false, changes };
      }
      const updated = await client.query(
        `UPDATE schedule_runs
            SET status = $2,
                error = $3,
                delivery = NULL,
                updated_at = $4
          WHERE id = $1
            AND status = 'planning'
            AND delivery_started_at IS NULL
            AND delivery_resolution IS NULL`,
        [runId, status, reason, now],
      );
      if (updated.rowCount !== 1) {
        return { updated: false, changes };
      }
      const targetConvId = locked.run.conv_id ?? started.convId;
      await this.messages.createMessage(
        targetConvId,
        'system',
        `Lỗi: ${reason}`,
        { type: 'planning_error', replyToMessageId: started.messageId },
        client,
      );
      if (
        options.pauseOnBlocked &&
        status === 'blocked' &&
        locked.schedule.status === 'active' &&
        locked.schedule.version === started.toPlan.scheduleVersion
      ) {
        const paused = await this.pause(client, locked.schedule.id, reason);
        changes.push(await this.options.recordState(client, paused, now));
      }
      return { updated: true, changes };
    });
    if (!outcome.updated) return;
    this.announce(outcome.changes);
    this.send(started.convId, 'error', {
      conversationId: started.convId,
      message: reason,
      replyToMessageId: started.messageId,
    });
  }

  private async reconcileUncertainClaimCommit(
    runId: string,
    started: StartedScheduleRun,
    error: GenericDigestUncertainDeliveryError,
  ): Promise<void> {
    const commitContext = error.commitContext;
    if (!commitContext || commitContext.stage !== 'claim') return;

    const { pool } = this.options;
    let outcome = commitContext.claimResult;

    if (outcome.committedState === 'unverifiable') {
      const evidence = getInternalClaimCommitEvidence(outcome);
      for (let attempt = 1; attempt <= CLAIM_COMMIT_VERIFY_MAX_RETRIES; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, CLAIM_COMMIT_VERIFY_BACKOFF_MS * attempt));
        outcome = await verifyAmbiguousClaimCommit(pool, runId, evidence);
        if (outcome.committedState !== 'unverifiable') {
          break;
        }
      }
    }

    if (outcome.committedState === 'unverifiable' || outcome.claimOwnership === 'unknown') {
      console.warn(
        `[schedules] claim commit outcome remains unverifiable for run ${runId}; leaving for startup reconciliation`,
      );
      return;
    }

    if (outcome.claimOwnership === 'mismatch') {
      // Another worker won, receipt already persisted, or run already resolved. Never overwrite or emit.
      return;
    }

    if (outcome.committedState === 'rolled_back' && outcome.claimOwnership === 'none') {
      try {
        const failRes = await failGenericDigestRunBeforeDispatch({
          pool,
          runId,
          status: 'interrupted',
          error: INTERRUPTED,
          expectedScheduleId: commitContext.expectedScheduleId,
          expectedScheduleVersion: commitContext.expectedScheduleVersion,
          now: this.now(),
          lockRunConv: true,
          afterUpdate: async (client, locked) => {
            const targetConvId = locked.run.conv_id ?? started.convId;
            await this.messages.createMessage(
              targetConvId,
              'system',
              `Lỗi: ${INTERRUPTED}`,
              { type: 'planning_error', replyToMessageId: started.messageId },
              client,
            );
          },
        });
        if (failRes.updated) {
          this.send(started.convId, 'error', {
            conversationId: started.convId,
            message: INTERRUPTED,
            replyToMessageId: started.messageId,
          });
        }
      } catch {
        console.warn(
          `[schedules] failed to finalize rolled-back claim for run ${runId}; leaving for startup reconciliation`,
        );
      }
      return;
    }

    if (outcome.committedState === 'committed' && outcome.claimOwnership === 'matched') {
      const expectedDeliveryStartedAt =
        commitContext.expectedDeliveryStartedAt ?? outcome.deliveryStartedAt;
      if (!expectedDeliveryStartedAt) {
        console.warn(
          `[schedules] missing claim marker timestamp for run ${runId}; leaving for startup reconciliation`,
        );
        return;
      }
      try {
        const markRes = await markGenericDigestNeedsAttention({
          pool,
          runId,
          expectedScheduleId: commitContext.expectedScheduleId,
          expectedScheduleVersion: commitContext.expectedScheduleVersion,
          expectedDispatchedConfigHash: commitContext.expectedConfigHash,
          expectedDeliveryStartedAt,
          reason: 'commit_uncertain',
          now: this.now(),
        });
        if (markRes.status === 'marked') {
          this.send(started.convId, 'error', {
            conversationId: started.convId,
            message: markRes.error,
            replyToMessageId: started.messageId,
          });
          return;
        }
        if (markRes.status === 'commit_uncertain') {
          console.warn(
            `[schedules] needs_attention commit uncertain for run ${runId}; leaving for startup reconciliation`,
          );
        }
      } catch {
        console.warn(
          `[schedules] failed to mark committed uncertain claim as needs_attention for run ${runId}; leaving for startup reconciliation`,
        );
      }
    }
  }

  private async executeGenericDigestOne(runId: string, started: StartedScheduleRun): Promise<void> {
    const { pool } = this.options;
    let genericRunner: RunGenericDigest | undefined;
    try {
      genericRunner = this.options.runGenericDigest ?? this.options.getGenericDigestRunner?.();
    } catch (error) {
      console.error(
        '[schedules] resolving generic digest runner failed:',
        error instanceof Error ? error.message : error,
      );
      genericRunner = undefined;
    }

    // Fail closed atomically before any read or delivery when runner/registry is missing (never auto-pause user schedules).
    if (!genericRunner) {
      await this.failGenericDigestPreDispatchAtomic(runId, started, 'digest_failed', GENERIC_DIGEST_UNAVAILABLE, {
        pauseOnBlocked: false,
      });
      return;
    }

    // Fail closed atomically before any read or delivery when persisted V1 config, hash, or approval metadata is invalid.
    const configValidation = validateGenericDigestConfigV1(started.digestConfig);
    if (
      !configValidation.ok ||
      !started.digestConfigHash ||
      configValidation.value.configHash !== started.digestConfigHash ||
      started.scheduleRow.digest_approved_at == null
    ) {
      await this.failGenericDigestPreDispatchAtomic(runId, started, 'blocked', GENERIC_DIGEST_CONFIG_INVALID, {
        pauseOnBlocked: true,
      });
      return;
    }

    const controller = new AbortController();
    this.current = controller;
    if (this.stopping) {
      this.current = null;
      await this.failGenericDigestPreDispatchAtomic(runId, started, 'interrupted', STOPPED, {
        pauseOnBlocked: false,
      });
      return;
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('timeout'));
    }, this.planTimeoutMs);

    try {
      await genericRunner(runId, controller.signal);
      this.send(started.convId, 'agent_state', {
        conversationId: started.convId,
        state: 'idle',
        replyToMessageId: started.messageId,
      });
    } catch (error) {
      if (error instanceof GenericDigestLostClaimError) {
        return;
      }
      if (error instanceof GenericDigestUncertainDeliveryError) {
        if (error.reasonCode === 'commit_uncertain' && error.commitContext?.stage === 'claim') {
          await this.reconcileUncertainClaimCommit(runId, started, error);
          return;
        }
        if (error.reasonCode === 'commit_uncertain') {
          if (
            error.commitContext?.stage === 'complete_delivery' &&
            error.commitContext.committedState === 'committed'
          ) {
            // Receipt was durably committed as digest_sent; never emit a false error.
            this.send(started.convId, 'agent_state', {
              conversationId: started.convId,
              state: 'idle',
              replyToMessageId: started.messageId,
            });
            return;
          }
          // Post-HTTP commit acknowledgement was lost; best-effort reconcile under H-13 lock without
          // ever clearing `delivery_started_at`. If DB is still unreachable, startup reconciliation handles it.
          let observedStatus: string | null = null;
          try {
            observedStatus = await withDigestLockRetry(pool, async (client) => {
              const locked = await lockDigestRunWithContext(client, runId);
              if (!locked) return null;
              const status = locked.run.status;
              if (
                status !== 'planning' ||
                locked.run.delivery_started_at == null ||
                locked.run.delivery_resolution != null
              ) {
                return status;
              }
              const targetConvId = locked.run.conv_id ?? started.convId;
              const updated = await client.query(
                "UPDATE schedule_runs SET status='needs_attention', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NOT NULL AND delivery_resolution IS NULL",
                [runId, DIGEST_DELIVERY_UNKNOWN_MESSAGE],
              );
              if (updated.rowCount === 1) {
                await this.messages.createMessage(
                  targetConvId,
                  'system',
                  `Lỗi: ${DIGEST_DELIVERY_UNKNOWN_MESSAGE}`,
                  { type: 'planning_error', replyToMessageId: started.messageId },
                  client,
                );
                return 'needs_attention';
              }
              return status;
            });
          } catch (reconcileError) {
            console.warn(
              `[schedules] best-effort post-delivery commit_uncertain reconcile failed for run ${runId}; leaving for startup reconciliation`,
            );
            void reconcileError;
          }
          if (
            error.commitContext?.stage === 'complete_delivery' &&
            observedStatus === 'digest_sent'
          ) {
            // Locked recheck confirmed receipt was durably committed as digest_sent; never emit a false error.
            this.send(started.convId, 'agent_state', {
              conversationId: started.convId,
              state: 'idle',
              replyToMessageId: started.messageId,
            });
            return;
          }
        }
        // For non-`commit_uncertain` reasons, T7 already persisted `needs_attention` and recorded the system error message.
        this.send(started.convId, 'error', {
          conversationId: started.convId,
          message: error.reason,
          replyToMessageId: started.messageId,
        });
        return;
      }
      if (error instanceof GenericDigestPreDispatchError) {
        // T7 already persisted the terminal pre-dispatch status in `schedule_runs`.
        await this.recordGenericDigestPostFailure(runId, started, error.terminalStatus, error.reason);
        return;
      }

      // Unexpected exception outside T7's typed outcomes: never clobber an already-finalized run
      // and never treat a run with a committed dispatch marker as a safe failure.
      const now = this.now();
      const fallback = await withDigestLockRetry(pool, async (client) => {
        const changes: ScheduleChange[] = [];
        const locked = await lockDigestRunWithContext(client, runId);
        if (!locked || locked.run.status !== 'planning' || locked.run.delivery_resolution != null) {
          return { message: null as string | null, changes };
        }
        const targetConvId = locked.run.conv_id ?? started.convId;
        const replyTo = { replyToMessageId: started.messageId };
        if (locked.run.delivery_started_at != null) {
          await this.messages.createMessage(
            targetConvId,
            'system',
            `Lỗi: ${DIGEST_DELIVERY_UNKNOWN_MESSAGE}`,
            { type: 'planning_error', ...replyTo },
            client,
          );
          await client.query(
            "UPDATE schedule_runs SET status='needs_attention', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_resolution IS NULL",
            [runId, DIGEST_DELIVERY_UNKNOWN_MESSAGE],
          );
          return { message: DIGEST_DELIVERY_UNKNOWN_MESSAGE, changes };
        }
        const nextStatus = this.stopping && !timedOut ? 'interrupted' : 'digest_failed';
        const nextErr = timedOut ? TIMED_OUT : this.stopping ? STOPPED : DIGEST_FAILED;
        const updated = await client.query(
          "UPDATE schedule_runs SET status=$2, error=$3, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",
          [runId, nextStatus, nextErr],
        );
        if (updated.rowCount !== 1) {
          return { message: null as string | null, changes };
        }
        await this.messages.createMessage(
          targetConvId,
          'system',
          `Lỗi: ${nextErr}`,
          { type: 'planning_error', ...replyTo },
          client,
        );
        if (
          nextStatus === 'digest_failed' &&
          started.toPlan.trigger === 'scheduled' &&
          locked.schedule.status === 'active' &&
          locked.schedule.version === started.toPlan.scheduleVersion &&
          (await this.lastThreeDigestFailed(client, locked.schedule.id))
        ) {
          const paused = await this.pause(client, locked.schedule.id, DIGEST_FAILED_3X);
          changes.push(await this.options.recordState(client, paused, now));
        }
        return { message: nextErr, changes };
      });
      this.announce(fallback.changes);
      if (fallback.message) {
        this.send(started.convId, 'error', {
          conversationId: started.convId,
          message: fallback.message,
          replyToMessageId: started.messageId,
        });
      }
    } finally {
      clearTimeout(timer);
      if (this.current === controller) {
        this.current = null;
      }
    }
  }

  private async recordGenericDigestPostFailure(
    runId: string,
    started: StartedScheduleRun,
    terminalStatus: 'digest_failed' | 'blocked' | 'discarded' | 'interrupted',
    reason: string,
  ): Promise<void> {
    const { pool } = this.options;
    const now = this.now();
    const changes = await withDigestLockRetry(pool, async (client) => {
      const localChanges: ScheduleChange[] = [];
      const locked = await lockDigestRunWithContext(client, runId);
      if (!locked) return localChanges;
      const targetConvId = locked.run.conv_id ?? started.convId;
      const replyTo = { replyToMessageId: started.messageId };
      if (terminalStatus === 'discarded') {
        await this.messages.createMessage(
          targetConvId,
          'system',
          DISCARDED,
          { type: 'schedule_discarded', ...replyTo },
          client,
        );
      } else {
        await this.messages.createMessage(
          targetConvId,
          'system',
          `Lỗi: ${reason}`,
          { type: 'planning_error', ...replyTo },
          client,
        );
      }

      const schedule = locked.schedule;
      const canPause =
        schedule.status === 'active' && schedule.version === started.toPlan.scheduleVersion;
      if (canPause && terminalStatus === 'blocked') {
        const paused = await this.pause(client, schedule.id, reason);
        localChanges.push(await this.options.recordState(client, paused, now));
      } else if (
        canPause &&
        terminalStatus === 'digest_failed' &&
        started.toPlan.trigger === 'scheduled' &&
        (await this.lastThreeDigestFailed(client, schedule.id))
      ) {
        const paused = await this.pause(client, schedule.id, DIGEST_FAILED_3X);
        localChanges.push(await this.options.recordState(client, paused, now));
      }
      return localChanges;
    });
    this.announce(changes);
    this.send(started.convId, 'error', {
      conversationId: started.convId,
      message: terminalStatus === 'discarded' ? DISCARDED : reason,
      replyToMessageId: started.messageId,
    });
  }

  private waitForAbort(controller: AbortController): Promise<never> {
    return new Promise<never>((_, reject) => {
      if (controller.signal.aborted) {
        reject(new Error('aborted'));
        return;
      }
      controller.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  }

  private async executePlanOne(runId: string, started: StartedScheduleRun): Promise<void> {
    const { pool } = this.options;

    const controller = new AbortController();
    this.current = controller;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.planTimeoutMs);
    let prepared: PreparedRun | null = null;
    let failure: string | null = null;
    try {
      if (this.stopping) {
        controller.abort();
        throw new Error('stopped');
      }
      // Do not wait past the limit even if planning ignores its signal.
      prepared = await Promise.race([
        this.options.planRun(started.toPlan, started.convId, controller.signal),
        this.waitForAbort(controller),
      ]);
    } catch (error) {
      failure = timedOut ? TIMED_OUT : this.stopping ? STOPPED : FAILED;
      if (!timedOut && !this.stopping) console.error('[schedules] planning a run failed:', scheduleSourceContext(started.toPlan)?'SLACK_SCHEDULE_UNAVAILABLE':error instanceof Error ? error.message : error);
    } finally {
      clearTimeout(timer);
      this.current = null;
    }

    // 'planned', the text a run ended with when it has no result to announce, or null when another process ended it.
    const ended = await withDigestLockRetry(pool, async (client): Promise<string | null> => {
      const snapshot=await captureScheduleArtifact(client,this.registry,'schedules',started.toPlan.scheduleId);
      if(!snapshot)return null;
      // Include the ORIGINAL run sources even if a replacement schedule now uses
      // a different source set. Prepared plan/message writers only reacquire keys
      // from this prelocked union.
      const original=scheduleSourceContext(started.toPlan)?.segments??[];
      await prelockScheduleArtifacts(client,this.registry,[{...snapshot,segments:[...snapshot.segments,...original]}]);
      const locked = await lockDigestRunWithContext(client, runId);
      if (!locked) return null;
      if (locked.schedule.id !== snapshot.id || locked.scheduleConv.id !== snapshot.convId) {
        throw new DigestLockLinkageChangedError('schedule_conversation_changed');
      }
      let originalAllowed=true;
      if(original.length)try{await this.registry.prepareConversationWriteInTransaction(client,snapshot.convId,snapshot.owner,original,'planning');}catch(error){if(error&&typeof error==='object'&&'code' in error)throw error;originalAllowed=false;}
      let checked;
      try {
        checked = await guardScheduleArtifact(client, this.registry, snapshot, 'planning', 'UPDATE');
      } catch (error) {
        if (error instanceof Error && error.message === 'SLACK_SCHEDULE_CHANGED') {
          throw new DigestLockLinkageChangedError('schedule_conversation_changed');
        }
        throw error;
      }
      const schedule = locked.schedule;
      const run = locked.run;
      if (run.status !== 'planning' || run.delivery_started_at != null || run.delivery_resolution != null) return null;
      const targetConvId = run.conv_id ?? started.convId;
      // Both endings answer the run's first message, as the error of a chat turn answers its request.
      const replyTo = { replyToMessageId: started.messageId };
      if(!checked.allowed||!originalAllowed){
        await this.messages.createMessage(targetConvId,'system',DISCARDED,{type:'schedule_discarded',...replyTo},client);
        await client.query("UPDATE schedule_runs SET status='discarded',plan_id=NULL,error=$2,updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",[runId,DISCARDED]);return DISCARDED;
      }
      if (failure || !prepared) {
        const text = failure ?? FAILED;
        await this.messages.createMessage(targetConvId, 'system', `Lỗi: ${text}`, { type: 'planning_error', ...replyTo }, client);
        await client.query("UPDATE schedule_runs SET status = $2, error=$3, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",
          [runId, failure === STOPPED ? 'interrupted' : 'planning_failed', text]);
        return text;
      }
      // Every change by the member bumps the version: a result planned for an older version is dropped.
      const eligible = await isScheduleRunStatusEligible(client, schedule, run);
      if (!checked.allowed || !eligible) {
        await this.messages.createMessage(targetConvId, 'system', DISCARDED, { type: 'schedule_discarded', ...replyTo }, client);
        await client.query("UPDATE schedule_runs SET status='discarded', updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL", [runId]);
        return DISCARDED;
      }
      const outcome = await prepared.persist(client);
      await client.query('UPDATE schedule_runs SET status=$2, plan_id=$3, updated_at=now() WHERE id=$1',
        [runId, outcome.state, outcome.state === 'planned' ? outcome.planId : null]);
      return 'planned';
    });
    if (ended === 'planned') prepared!.afterCommit();
    // The page that showed "planning" for this run hears that it ended, once the ending is saved.
    else if (ended) this.send(started.convId, 'error', { conversationId: started.convId, message: ended, replyToMessageId: started.messageId });
  }

  private async executeDigestRun(
    runId: string,
    started: { toPlan: RunToPlan; convId: string; messageId: string; scheduleRow: ScheduleRow }
  ): Promise<void> {
    const { pool } = this.options;
    const controller = new AbortController();
    this.current = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.planTimeoutMs);

    let outcome: Awaited<ReturnType<SheetsDigestRunner['executeDigest']>>;
    let caughtException = false;
    try {
      if (this.stopping) {
        controller.abort();
        throw new Error('stopped');
      }
      outcome = await Promise.race([
        this.options.sheetsDigestRunner!.executeDigest(
          started.scheduleRow,
          started.toPlan.scheduleVersion,
          runId,
          controller.signal
        ),
        this.waitForAbort(controller),
      ]);
    } catch {
      caughtException = true;
      outcome = {
        status: 'digest_failed',
        error: timedOut ? TIMED_OUT : this.stopping ? STOPPED : 'Không gửi được báo cáo tự động lúc này.',
      };
    } finally {
      clearTimeout(timer);
      this.current = null;
    }

    const stoppedError = this.stopping && !timedOut && outcome.status === 'digest_failed';
    const now = this.now();
    const result = await withDigestLockRetry(pool, async (client) => {
      const changes: ScheduleChange[] = [];
      const locked = await lockDigestRunWithContext(client, runId);
      if (!locked || locked.run.status !== 'planning' || locked.run.delivery_resolution != null) {
        return { ended: null as string | null, changes, assistantMessageId: undefined as string | undefined, text: undefined as string | undefined };
      }
      const schedule = locked.schedule;
      const run = locked.run;
      const targetConvId = run.conv_id ?? started.convId;

      const replyTo = { replyToMessageId: started.messageId };

      if (outcome.status === 'delivery_unknown' || (caughtException && Boolean(run.delivery_started_at))) {
        const unknownErr = outcome.status === 'delivery_unknown' ? outcome.error : SHEETS_DELIVERY_UNKNOWN;
        await this.messages.createMessage(
          targetConvId,
          'system',
          `Lỗi: ${unknownErr}`,
          { type: 'planning_error', ...replyTo },
          client
        );
        await client.query(
          "UPDATE schedule_runs SET status='needs_attention', error=$2, updated_at=now() WHERE id=$1",
          [runId, unknownErr]
        );
        return { ended: unknownErr, changes, assistantMessageId: undefined, text: undefined };
      }

      // GAS-04: Preserve admitted run's confirmed send and receipt even if schedule was paused/cancelled/edited after claim.
      if (outcome.status === 'digest_sent') {
        const msg = await this.messages.createMessage(
          targetConvId,
          'assistant',
          outcome.text,
          { type: 'sheets_digest_sent', delivery: outcome.delivery, ...replyTo },
          client
        );
        await client.query(
          "UPDATE schedule_runs SET status='digest_sent', delivery=$2::jsonb, updated_at=now() WHERE id=$1",
          [runId, JSON.stringify(outcome.delivery)]
        );
        return { ended: 'digest_sent', changes, assistantMessageId: msg.id, text: outcome.text };
      }

      if (stoppedError) {
        if (run.delivery_started_at != null) {
          return { ended: null as string | null, changes, assistantMessageId: undefined, text: undefined };
        }
        await this.messages.createMessage(
          targetConvId,
          'system',
          `Lỗi: ${STOPPED}`,
          { type: 'planning_error', ...replyTo },
          client
        );
        await client.query(
          "UPDATE schedule_runs SET status='interrupted', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",
          [runId, STOPPED]
        );
        return { ended: STOPPED, changes, assistantMessageId: undefined, text: undefined };
      }

      if (
        outcome.status === 'discarded' ||
        schedule.version !== started.toPlan.scheduleVersion ||
        schedule.status === 'cancelled'
      ) {
        if (run.delivery_started_at != null) {
          return { ended: null as string | null, changes, assistantMessageId: undefined, text: undefined };
        }
        await this.messages.createMessage(
          targetConvId,
          'system',
          DISCARDED,
          { type: 'schedule_discarded', ...replyTo },
          client
        );
        await client.query("UPDATE schedule_runs SET status='discarded', updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL", [runId]);
        return { ended: DISCARDED, changes, assistantMessageId: undefined, text: undefined };
      }

      if (outcome.status === 'blocked') {
        if (run.delivery_started_at != null) {
          return { ended: null as string | null, changes, assistantMessageId: undefined, text: undefined };
        }
        await this.messages.createMessage(
          targetConvId,
          'system',
          `Lỗi: ${outcome.pauseReason}`,
          { type: 'planning_error', ...replyTo },
          client
        );
        await client.query(
          "UPDATE schedule_runs SET status='blocked', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",
          [runId, outcome.pauseReason]
        );
        const paused = await this.pause(client, schedule.id, outcome.pauseReason);
        changes.push(await this.options.recordState(client, paused, now));
        return { ended: outcome.pauseReason, changes, assistantMessageId: undefined, text: undefined };
      }

      const claimedAt = outcome.claimedDeliveryStartedAt;
      if (claimedAt == null) {
        if (run.delivery_started_at != null) {
          return { ended: null as string | null, changes, assistantMessageId: undefined, text: undefined };
        }
        const updated = await client.query(
          "UPDATE schedule_runs SET status='digest_failed', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",
          [runId, outcome.error]
        );
        if (updated.rowCount !== 1) {
          return { ended: null as string | null, changes, assistantMessageId: undefined, text: undefined };
        }
      } else {
        if (run.delivery_started_at == null) {
          return { ended: null as string | null, changes, assistantMessageId: undefined, text: undefined };
        }
        const updated = await client.query(
          "UPDATE schedule_runs SET status='digest_failed', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at = $3::timestamptz AND delivery_resolution IS NULL",
          [runId, outcome.error, claimedAt]
        );
        if (updated.rowCount !== 1) {
          return { ended: null as string | null, changes, assistantMessageId: undefined, text: undefined };
        }
      }
      await this.messages.createMessage(
        targetConvId,
        'system',
        `Lỗi: ${outcome.error}`,
        { type: 'planning_error', ...replyTo },
        client
      );
      const recent = await client.query(
        'SELECT status FROM schedule_runs WHERE schedule_id=$1 ORDER BY created_at DESC, id DESC LIMIT 3',
        [schedule.id]
      );
      if (
        schedule.status === 'active' &&
        recent.rows.length === 3 &&
        recent.rows.every((r) => r.status === 'digest_failed')
      ) {
        const paused = await this.pause(
          client,
          schedule.id,
          'Tự dừng sau 3 lần gửi báo cáo tự động liên tiếp thất bại.'
        );
        changes.push(await this.options.recordState(client, paused, now));
      }
      return { ended: outcome.error, changes, assistantMessageId: undefined, text: undefined };
    });

    this.announce(result.changes);
    if (result.ended === 'digest_sent') {
      this.send(started.convId, 'message_complete', {
        conversationId: started.convId,
        messageId: result.assistantMessageId,
        content: result.text,
        replyToMessageId: started.messageId,
      });
    } else if (result.ended) {
      this.send(started.convId, 'error', {
        conversationId: started.convId,
        message: result.ended,
        replyToMessageId: started.messageId,
      });
    }
  }

  private async runDigestOne(started: {
    toPlan: RunToPlan;
    convId: string;
    messageId: string;
    digestConfig: CalendarDigestConfig | null;
    digestConfigHash: string | null;
  }): Promise<void> {
    const { pool } = this.options;
    const runId = started.toPlan.runId;
    const controller = new AbortController();
    this.current = controller;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.planTimeoutMs);
    let outcome: CalendarDigestRunOutcome;
    let stoppedError = false;
    try {
      if (this.stopping) {
        controller.abort();
        throw new Error('stopped');
      }
      const calendarRunner = this.options.runDigest as RunCalendarDigest | undefined;
      if (!calendarRunner) throw new Error('Chưa nối digest runner');
      outcome = await Promise.race([
        calendarRunner(
          {
            ...started.toPlan,
            digestConfig: started.digestConfig,
            digestConfigHash: started.digestConfigHash,
          },
          controller.signal,
        ),
        this.waitForAbort(controller),
      ]);
    } catch {
      if (this.stopping && !timedOut) {
        stoppedError = true;
        outcome = { state: 'digest_failed', error: STOPPED };
      } else {
        outcome = { state: 'digest_failed', error: timedOut ? TIMED_OUT : DIGEST_FAILED };
      }
    } finally {
      clearTimeout(timer);
      this.current = null;
    }

    const result = await withDigestLockRetry(pool, async (client) => {
      const locked = await lockDigestRunWithContext(client, runId);
      if (!locked || locked.run.status !== 'planning' || locked.run.delivery_resolution != null) {
        return { ended: null as string | null, changes: [] as ScheduleChange[], assistantMessageId: undefined as string | undefined };
      }
      const schedule = locked.schedule;
      const run = locked.run;
      const targetConvId = run.conv_id ?? started.convId;
      const replyTo = { replyToMessageId: started.messageId };

      if (outcome.state === 'discarded' && run.delivery_started_at != null) {
        return { ended: null as string | null, changes: [] as ScheduleChange[], assistantMessageId: undefined as string | undefined };
      }

      if (outcome.state === 'delivery_unknown' || (run.delivery_started_at && outcome.state !== 'digest_sent')) {
        await this.messages.createMessage(targetConvId, 'system', CALENDAR_DELIVERY_UNKNOWN, { type: 'planning_error', ...replyTo }, client);
        await client.query("UPDATE schedule_runs SET status='needs_attention', error=$2, updated_at=now() WHERE id=$1", [runId, CALENDAR_DELIVERY_UNKNOWN]);
        return { ended: CALENDAR_DELIVERY_UNKNOWN, changes: [] as ScheduleChange[], assistantMessageId: undefined };
      }

      if (stoppedError && outcome.state !== 'digest_sent') {
        await this.messages.createMessage(targetConvId, 'system', `Lỗi: ${STOPPED}`, { type: 'planning_error', ...replyTo }, client);
        await client.query("UPDATE schedule_runs SET status='interrupted', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL", [runId, STOPPED]);
        return { ended: STOPPED, changes: [] as ScheduleChange[], assistantMessageId: undefined };
      }

      if (outcome.state === 'discarded' || (outcome.state !== 'digest_sent' && (schedule.version !== started.toPlan.scheduleVersion || schedule.status === 'cancelled'))) {
        await this.messages.createMessage(targetConvId, 'system', DISCARDED, { type: 'schedule_discarded', ...replyTo }, client);
        await client.query("UPDATE schedule_runs SET status='discarded', updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL", [runId]);
        return { ended: DISCARDED, changes: [] as ScheduleChange[], assistantMessageId: undefined };
      }

      if (outcome.state === 'blocked') {
        await this.messages.createMessage(targetConvId, 'system', `Lỗi: ${outcome.pauseReason}`, { type: 'planning_error', ...replyTo }, client);
        await client.query("UPDATE schedule_runs SET status='blocked', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL", [runId, outcome.pauseReason]);
        const changes: ScheduleChange[] = [];
        if (schedule.status === 'active') {
          const paused = await this.pause(client, schedule.id, outcome.pauseReason);
          changes.push(await this.options.recordState(client, paused, this.now()));
        }
        return { ended: outcome.pauseReason, changes, assistantMessageId: undefined };
      }

      if (outcome.state === 'digest_failed') {
        await this.messages.createMessage(targetConvId, 'system', `Lỗi: ${outcome.error}`, { type: 'planning_error', ...replyTo }, client);
        await client.query("UPDATE schedule_runs SET status='digest_failed', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL", [runId, outcome.error]);
        const changes: ScheduleChange[] = [];
        if (schedule.status === 'active' && await this.lastThreeDigestFailed(client, schedule.id)) {
          const paused = await this.pause(client, schedule.id, DIGEST_FAILED_3X);
          changes.push(await this.options.recordState(client, paused, this.now()));
        }
        return { ended: outcome.error, changes, assistantMessageId: undefined };
      }

      const msg = await this.messages.createMessage(
        targetConvId,
        'assistant',
        outcome.messageText,
        { type: 'calendar_digest_sent', delivery: outcome.delivery, ...replyTo },
        client,
      );
      await client.query("UPDATE schedule_runs SET status='digest_sent', delivery=$2::jsonb, error=NULL, updated_at=now() WHERE id=$1", [
        runId,
        JSON.stringify(outcome.delivery),
      ]);
      return { ended: 'digest_sent', changes: [] as ScheduleChange[], assistantMessageId: msg.id, messageText: outcome.messageText };
    });

    this.announce(result.changes);
    if (result.ended === 'digest_sent') {
      this.send(started.convId, 'message_complete', {
        conversationId: started.convId,
        messageId: result.assistantMessageId,
        content: result.messageText,
        replyToMessageId: started.messageId,
      });
    } else if (result.ended) {
      this.send(started.convId, 'error', {
        conversationId: started.convId,
        message: result.ended,
        replyToMessageId: started.messageId,
      });
    }
  }

  private async executeGithubDigestOne(
    runId: string,
    started: {
      toPlan: RunToPlan;
      convId: string;
      messageId: string;
      kind: ScheduleKind;
      recurrence: ScheduleRecurrence;
      digestConfig: GithubDigestConfig | MyJiraDigestConfig | null;
      digestConfigHash: string | null;
    },
    overrideRunner?: RunGithubDigest | RunTrelloDigest | RunNotionDigest | RunJiraDigestExecutorFn,
  ): Promise<void> {
    const { pool } = this.options;
    const controller = new AbortController();
    this.current = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.planTimeoutMs);

    let outcome: GithubDigestRunOutcome | TrelloDigestRunOutcome | NotionDigestRunOutcome | MyJiraDigestRunOutcome | null = null;
    let failure: string | null = null;
    try {
      if (this.stopping) {
        controller.abort();
        throw new Error('stopped');
      }
      const githubRunner = (overrideRunner ?? this.options.runGithubDigest ?? this.options.runDigest) as
        | ((run: any, convId: string, signal: AbortSignal) => Promise<any>)
        | undefined;
      if (!githubRunner) throw new Error('Chưa nối digest runner');
      outcome = await Promise.race([
        githubRunner(
          {
            ...started.toPlan,
            recurrence: started.recurrence,
            digestConfig: started.digestConfig,
            digestConfigHash: started.digestConfigHash,
          },
          started.convId,
          controller.signal,
        ),
        this.waitForAbort(controller),
      ]);
    } catch (error) {
      failure = timedOut ? TIMED_OUT : this.stopping ? STOPPED : 'Không gửi được bản tin lúc này. Hãy thử lại.';
      if (!timedOut && !this.stopping) {
        console.error('[schedules] running digest failed:', error instanceof Error ? error.message : error);
      }
    } finally {
      clearTimeout(timer);
      this.current = null;
    }

    const now = this.now();
    const committed = await withDigestLockRetry(pool, async (client) => {
      const locked = await lockDigestRunWithContext(client, runId);
      if (!locked || locked.run.status !== 'planning' || locked.run.delivery_resolution != null) return null;
      const schedule = locked.schedule;
      const run = locked.run;
      const targetConvId = run.conv_id ?? started.convId;

      const replyTo = { replyToMessageId: started.messageId };
      const changes: ScheduleChange[] = [];
      const canPauseSchedule = schedule.status === 'active' &&
        (started.kind !== 'myjira_digest' || schedule.version === started.toPlan.scheduleVersion);

      if (outcome?.state === 'discarded') {
        if (run.delivery_started_at != null) {
          return null;
        }
        await this.messages.createMessage(targetConvId, 'system', DISCARDED, { type: 'schedule_discarded', ...replyTo }, client);
        await client.query("UPDATE schedule_runs SET status='discarded', updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL", [runId]);
        return { kind: 'error' as const, error: DISCARDED, changes };
      }

      if (outcome?.state === 'delivery_unknown' || (run.delivery_started_at && outcome?.state !== 'digest_sent')) {
        const defaultUnknownErr =
          started.kind === 'trello_digest'
            ? TRELLO_DELIVERY_UNKNOWN
            : started.kind === 'notion_digest'
              ? NOTION_DELIVERY_UNKNOWN
              : started.kind === 'myjira_digest'
                ? MYJIRA_DELIVERY_UNKNOWN
                : GITHUB_DELIVERY_UNKNOWN;
        const unknownErr = outcome?.state === 'delivery_unknown' ? outcome.error : defaultUnknownErr;
        await this.messages.createMessage(targetConvId, 'system', `Lỗi: ${unknownErr}`, { type: 'planning_error', ...replyTo }, client);
        await client.query("UPDATE schedule_runs SET status='needs_attention', error=$2, updated_at=now() WHERE id=$1", [runId, unknownErr]);
        return { kind: 'error' as const, error: unknownErr, changes };
      }

      if (failure && this.stopping) {
        await this.messages.createMessage(targetConvId, 'system', `Lỗi: ${STOPPED}`, { type: 'planning_error', ...replyTo }, client);
        await client.query("UPDATE schedule_runs SET status='interrupted', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL", [runId, STOPPED]);
        return { kind: 'error' as const, error: STOPPED, changes };
      }

      if (outcome?.state === 'blocked') {
        await this.messages.createMessage(targetConvId, 'system', `Lỗi: ${outcome.error}`, { type: 'planning_error', ...replyTo }, client);
        await client.query("UPDATE schedule_runs SET status='blocked', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL", [runId, outcome.error]);
        if (canPauseSchedule) {
          const paused = await this.pause(client, schedule.id, outcome.pauseReason);
          changes.push(await this.options.recordState(client, paused, now));
        }
        return { kind: 'error' as const, error: outcome.error, changes };
      }

      if (outcome?.state === 'digest_sent') {
        await this.messages.createMessage(
          targetConvId,
          'assistant',
          outcome.text,
          { type: 'answer', lookups: [], usedDirectory: [], ...replyTo },
          client,
        );
        await client.query(
          "UPDATE schedule_runs SET status='digest_sent', delivery=$2, updated_at=now() WHERE id=$1",
          [runId, JSON.stringify(outcome.delivery)],
        );
        return { kind: 'sent' as const, text: outcome.text, changes };
      }

      const errText = outcome?.state === 'digest_failed' ? outcome.error : failure ?? 'Không gửi được bản tin lúc này. Hãy thử lại.';
      const retryableTrelloOutage = started.kind === 'trello_digest' && outcome?.state === 'digest_failed' &&
        'failureCode' in outcome && outcome.failureCode === TRELLO_READ_UNAVAILABLE;
      const retryableJiraOutage = started.kind === 'myjira_digest' && outcome?.state === 'digest_failed' &&
        'failureCode' in outcome && outcome.failureCode === JIRA_READ_UNAVAILABLE;
      const retryableTransientOutage = retryableTrelloOutage || retryableJiraOutage;
      const storedError = retryableJiraOutage
        ? JIRA_READ_UNAVAILABLE_PREFIX + errText
        : retryableTrelloOutage
          ? TRELLO_READ_UNAVAILABLE_PREFIX + errText
          : errText;
      await this.messages.createMessage(targetConvId, 'system', `Lỗi: ${errText}`, { type: 'planning_error', ...replyTo }, client);
      await client.query("UPDATE schedule_runs SET status='digest_failed', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL", [runId, storedError]);

      if (retryableTransientOutage) {
        return { kind: 'error' as const, error: errText, changes };
      }

      const recentRuns = await client.query<{ status: string; error: string | null }>(
        "SELECT status, error FROM schedule_runs WHERE schedule_id = $1 AND trigger = 'scheduled' ORDER BY created_at DESC, id DESC LIMIT 3",
        [schedule.id],
      );
      if (
        canPauseSchedule &&
        started.toPlan.trigger === 'scheduled' &&
        recentRuns.rows.length === 3 &&
        recentRuns.rows.every((r) => r.status === 'digest_failed' &&
          !(started.kind === 'trello_digest' && r.error?.startsWith(TRELLO_READ_UNAVAILABLE_PREFIX)) &&
          !(started.kind === 'myjira_digest' && r.error?.startsWith(JIRA_READ_UNAVAILABLE_PREFIX)))
      ) {
        const paused = await this.pause(client, schedule.id, GITHUB_DIGEST_FAILED_3X);
        changes.push(await this.options.recordState(client, paused, now));
      }
      return { kind: 'error' as const, error: errText, changes };
    });

    if (!committed) return;
    this.announce(committed.changes);
    if (committed.kind === 'sent') {
      this.send(started.convId, 'answer', {
        conversationId: started.convId,
        text: committed.text,
        lookups: [],
        usedDirectory: [],
        replyToMessageId: started.messageId,
      });
      this.send(started.convId, 'agent_state', {
        conversationId: started.convId,
        state: 'idle',
        replyToMessageId: started.messageId,
      });
    } else {
      this.send(started.convId, 'error', {
        conversationId: started.convId,
        message: committed.error,
        replyToMessageId: started.messageId,
      });
    }
  }

  private async executeMultiSourceDigestOne(
    runId: string,
    started: {
      toPlan: RunToPlan;
      convId: string;
      messageId: string;
      digestConfig: TelegramDigestConfig | SlackDigestConfig | null;
      digestConfigHash: string | null;
    },
    kind: 'telegram_digest' | 'slack_digest',
  ): Promise<void> {
    const { pool } = this.options;
    const now = this.now();
    const controller = new AbortController();
    this.current = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.planTimeoutMs);

    let outcome: DigestRunOutcome | SlackDigestRunOutcome;
    let stoppedError = false;
    let threwOrTimedOut = false;
    try {
      if (this.stopping) {
        controller.abort();
        throw new Error('stopped');
      }
      const beforeSendCheck = async () => {
        const checkRes = await pool.query<Pick<ScheduleRow, 'id' | 'kind' | 'version' | 'status' | 'recurrence'>>(
          'SELECT id, kind, version, status, recurrence FROM schedules WHERE id = $1',
          [started.toPlan.scheduleId],
        );
        const current = checkRes.rows[0];
        if (!current) return false;
        return isScheduleRunStatusEligible(pool, current, {
          id: runId,
          schedule_version: started.toPlan.scheduleVersion,
          trigger: started.toPlan.trigger,
        });
      };
      const execPromise =
        kind === 'slack_digest'
          ? this.options.executeSlackDigestRun!(
              {
                ...started.toPlan,
                digestConfig: started.digestConfig as SlackDigestConfig | null,
                digestConfigHash: started.digestConfigHash,
                beforeSendCheck,
              },
              controller.signal,
            )
          : this.options.executeDigestRun!(
              {
                ...started.toPlan,
                digestConfig: started.digestConfig as TelegramDigestConfig | null,
                digestConfigHash: started.digestConfigHash,
                beforeSendCheck,
              },
              controller.signal,
            );
      outcome = await Promise.race([execPromise, this.waitForAbort(controller)]);
    } catch {
      threwOrTimedOut = true;
      if (this.stopping && !timedOut) {
        stoppedError = true;
        outcome = { status: 'digest_failed', error: STOPPED };
      } else {
        outcome = {
          status: 'digest_failed',
          error: timedOut ? TIMED_OUT : 'Không gửi được báo cáo tự động lúc này.',
        };
      }
    } finally {
      clearTimeout(timer);
      this.current = null;
    }

    const unknownFallback = kind === 'slack_digest' ? SLACK_DIGEST_DELIVERY_UNKNOWN : TELEGRAM_DELIVERY_UNKNOWN;
    const pauseChanges: ScheduleChange[] = [];
    const replyTo = { replyToMessageId: started.messageId };
    let sseResult:
      | { kind: 'sent'; text: string }
      | { kind: 'error'; error: string }
      | null = null;

    await withDigestLockRetry(pool, async (client) => {
      const locked = await lockDigestRunWithContext(client, runId);
      if (!locked || locked.run.status !== 'planning' || locked.run.delivery_resolution != null) return;
      const schedule = locked.schedule;
      const run = locked.run;
      const targetConvId = run.conv_id ?? started.convId;

      if (outcome.status === 'discarded') {
        if (run.delivery_started_at != null) {
          return;
        }
        await this.messages.createMessage(
          targetConvId,
          'system',
          DISCARDED,
          { type: 'schedule_discarded', ...replyTo },
          client,
        );
        await client.query("UPDATE schedule_runs SET status='discarded', updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL", [runId]);
        return;
      }

      if (outcome.status === 'delivery_unknown' || (threwOrTimedOut && run.delivery_started_at != null)) {
        const unknownErr = outcome.status === 'delivery_unknown' ? outcome.error : unknownFallback;
        await this.messages.createMessage(
          targetConvId,
          'system',
          `Lỗi: ${unknownErr}`,
          { type: 'planning_error', ...replyTo },
          client,
        );
        await client.query(
          "UPDATE schedule_runs SET status='needs_attention', error=$2, updated_at=now() WHERE id=$1",
          [runId, unknownErr],
        );
        sseResult = { kind: 'error', error: unknownErr };
        return;
      }

      // A non-throwing pre-dispatch failure/block from a losing worker (e.g., 55P03 NOWAIT
      // contention while another worker claims delivery_started_at) must not overwrite
      // the winning worker's live in-flight planning row with needs_attention.
      if (outcome.status !== 'digest_sent' && run.delivery_started_at != null) {
        return;
      }

      if (stoppedError && outcome.status !== 'digest_sent') {
        await this.messages.createMessage(
          targetConvId,
          'system',
          `Lỗi: ${STOPPED}`,
          { type: 'planning_error', ...replyTo },
          client,
        );
        await client.query(
          "UPDATE schedule_runs SET status='interrupted', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",
          [runId, STOPPED],
        );
        sseResult = { kind: 'error', error: STOPPED };
        return;
      }

      // A confirmed send or unknown delivery remains preserved even if the member changes the schedule
      // after dispatch. Only results that did not claim delivery_started_at may be discarded.
      if (
        outcome.status !== 'digest_sent' &&
        (schedule.version !== started.toPlan.scheduleVersion ||
          schedule.status === 'cancelled' ||
          schedule.status === 'paused')
      ) {
        await this.messages.createMessage(
          targetConvId,
          'system',
          DISCARDED,
          { type: 'schedule_discarded', ...replyTo },
          client,
        );
        await client.query("UPDATE schedule_runs SET status='discarded', updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL", [runId]);
        return;
      }

      if (outcome.status === 'digest_sent') {
        await this.messages.createMessage(
          targetConvId,
          'assistant',
          outcome.digestText,
          { type: 'schedule_digest_sent', delivery: outcome.delivery, ...replyTo },
          client,
        );
        await client.query(
          "UPDATE schedule_runs SET status='digest_sent', delivery=$2, updated_at=now() WHERE id=$1",
          [runId, JSON.stringify(outcome.delivery)],
        );
        sseResult = { kind: 'sent', text: outcome.digestText };
        return;
      }

      if (outcome.status === 'blocked') {
        await this.messages.createMessage(
          targetConvId,
          'system',
          `Lỗi: ${outcome.error}`,
          { type: 'planning_error', ...replyTo },
          client,
        );
        await client.query(
          "UPDATE schedule_runs SET status='blocked', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",
          [runId, outcome.error],
        );
        if (schedule.status === 'active') {
          const pausedRow = await this.pause(client, schedule.id, outcome.error);
          pauseChanges.push(await this.options.recordState(client, pausedRow, now));
        }
        sseResult = { kind: 'error', error: outcome.error };
        return;
      }

      await this.messages.createMessage(
        targetConvId,
        'system',
        `Lỗi: ${outcome.error}`,
        { type: 'planning_error', ...replyTo },
        client,
      );
      await client.query(
        "UPDATE schedule_runs SET status='digest_failed', error=$2, updated_at=now() WHERE id=$1 AND status='planning' AND delivery_started_at IS NULL AND delivery_resolution IS NULL",
        [runId, outcome.error],
      );
      const shouldPause =
        outcome.pauseSchedule === true ||
        (started.toPlan.trigger === 'scheduled' &&
          (await this.lastThreeDigestFailed(client, started.toPlan.scheduleId)));
      if (shouldPause && schedule.status === 'active') {
        const reason = outcome.pauseSchedule
          ? outcome.error
          : '3 lượt gửi báo cáo tự động liên tiếp thất bại';
        const pausedRow = await this.pause(client, schedule.id, reason);
        pauseChanges.push(await this.options.recordState(client, pausedRow, now));
      }
      sseResult = { kind: 'error', error: outcome.error };
    });

    this.announce(pauseChanges);
    if (sseResult && (sseResult as { kind: string }).kind === 'sent') {
      const sent = sseResult as { kind: 'sent'; text: string };
      this.send(started.convId, 'answer', {
        conversationId: started.convId,
        text: sent.text,
        lookups: [],
        usedDirectory: [],
        replyToMessageId: started.messageId,
      });
      this.send(started.convId, 'agent_state', {
        conversationId: started.convId,
        state: 'idle',
        replyToMessageId: started.messageId,
      });
    } else if (sseResult && (sseResult as { kind: string }).kind === 'error') {
      const failed = sseResult as { kind: 'error'; error: string };
      this.send(started.convId, 'error', {
        conversationId: started.convId,
        message: failed.error,
        replyToMessageId: started.messageId,
      });
    }
  }
}
