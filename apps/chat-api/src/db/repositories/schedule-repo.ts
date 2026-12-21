import {PlanRepo} from './plan-repo.js';
import type pg from 'pg';
import type { CalendarDigestConfig, GenericDigestConfigV1, GithubDigestConfig, NotionDigestConfig, ScheduleKind, ScheduleRecurrence, ScheduleStatus, ScheduleView, SheetsDigestConfig, SlackDigestConfig, TelegramDigestConfig, TrelloDigestConfig } from '@wap/tool-schemas';
import { RUN_SELECT, runView, type RunRow } from '../../services/schedules/run-state.js';
import { lockDigestSchedule } from '../../services/schedules/digest-locks.js';
import { localLabel, nextRuns } from '../../services/schedules/next-occurrence.js';
import { readScheduleArtifact,scheduleSourceContext,tagScheduleContext,maskScheduleArtifact } from '../../services/slack/slack-schedule-lineage.js';
import { isUuid } from './uuid.js';

export type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>;

export interface ScheduleScope {
  workspaceMode?: 'legacy' | 'personal' | 'organization';
  workspaceId?: string | null;
}

export interface ScheduleRow {
  id: string;
  user_id: string;
  conv_id: string;
  name: string;
  request: string;
  recurrence: ScheduleRecurrence;
  services: string[];
  status: ScheduleStatus;
  pause_reason: string | null;
  version: number;
  next_run_at: Date | null;
  last_proposal_id: string | null;
  workspace_id?: string | null;
  workspace_mode?: 'legacy' | 'personal' | 'organization';
  kind?: ScheduleKind;
  digest_config?: GenericDigestConfigV1 | SheetsDigestConfig | CalendarDigestConfig | GithubDigestConfig | TelegramDigestConfig | SlackDigestConfig | TrelloDigestConfig | NotionDigestConfig | null;
  digest_config_hash?: string | null;
  digest_approved_at?: Date | string | null;
  created_at: Date;
  updated_at: Date;
}

/** The latest run of the schedule in the outer query, as JSON. */
const LAST_RUN = `(SELECT to_jsonb(x) FROM (${RUN_SELECT} WHERE r.schedule_id = s.id ORDER BY r.created_at DESC, r.id DESC LIMIT 1) x) AS last_run`;

export class ScheduleRepo {
  constructor(private pool: pg.Pool, private timeZone: string) {}

  view(row: ScheduleRow, lastRun: RunRow | null, now: Date): ScheduleView {
    const first = row.status === 'active' && row.next_run_at ? new Date(row.next_run_at) : null;
    const upcoming = first ? [first, ...nextRuns(row.recurrence, first, this.timeZone, 2)] : [];
    const kind: ScheduleKind =
      row.kind === 'digest'
        ? 'digest'
        : row.kind === 'sheets_digest'
          ? 'sheets_digest'
          : row.kind === 'calendar_digest'
            ? 'calendar_digest'
            : row.kind === 'github_digest'
              ? 'github_digest'
              : row.kind === 'telegram_digest'
                ? 'telegram_digest'
                : row.kind === 'slack_digest'
                  ? 'slack_digest'
                  : row.kind === 'trello_digest'
                    ? 'trello_digest'
                    : row.kind === 'notion_digest'
                      ? 'notion_digest'
                      : row.kind === 'myjira_digest'
                        ? 'myjira_digest'
                        : 'plan';
    const base: ScheduleView = {
      id: row.id,
      convId: row.conv_id,
      version: row.version,
      name: row.name,
      request: row.request,
      recurrence: row.recurrence,
      timeZone: this.timeZone,
      services: row.services,
      status: row.status,
      pauseReason: row.pause_reason,
      nextRuns: upcoming.map((d) => d.toISOString()),
      lastRun: lastRun ? runView(lastRun, now, row) : null,
      kind,
      approvalMode: kind === 'plan' ? 'manual' : 'auto_digest',
      digestConfig: row.digest_config ?? null,
    };
    if (row.kind === 'digest' && row.digest_config && row.digest_approved_at) {
      base.digest = {
        config: row.digest_config as GenericDigestConfigV1,
        approvedAt: new Date(row.digest_approved_at).toISOString(),
      };
    } else if (row.kind === 'github_digest' && row.digest_config && row.digest_approved_at) {
      base.digest = {
        config: row.digest_config as GithubDigestConfig,
        approvedAt: new Date(row.digest_approved_at).toISOString(),
      };
    } else if (row.kind === 'trello_digest' && row.digest_config && row.digest_approved_at) {
      base.digest = {
        config: row.digest_config as TrelloDigestConfig,
        approvedAt: new Date(row.digest_approved_at).toISOString(),
      };
    } else if (row.kind === 'notion_digest' && row.digest_config && row.digest_approved_at) {
      base.digest = {
        config: row.digest_config as NotionDigestConfig,
        approvedAt: new Date(row.digest_approved_at).toISOString(),
      };
    } else if (row.kind === 'myjira_digest' && row.digest_config && row.digest_approved_at) {
      base.digest = {
        config: row.digest_config as unknown as Record<string, unknown>,
        approvedAt: new Date(row.digest_approved_at).toISOString(),
      };
    } else if (row.kind === 'telegram_digest' && row.digest_config) {
      const cfg = row.digest_config as TelegramDigestConfig;
      base.digest = {
        chatId: cfg.chatId,
        chatTitle: cfg.chatTitle,
        sources: (cfg.sources ?? []).map((s) => {
          const q = (s.args as Record<string, unknown> | undefined)?.query;
          return {
            service: s.service,
            label: s.label,
            ...(typeof q === 'string' && q.trim() ? { query: q.trim() } : {}),
          };
        }),
        ...(typeof cfg.includeAiSummary === 'boolean' ? { includeAiSummary: cfg.includeAiSummary } : {}),
        approvedAt: row.digest_approved_at ? new Date(row.digest_approved_at).toISOString() : null,
      };
    } else if (row.kind === 'slack_digest' && row.digest_config) {
      const cfg = row.digest_config as SlackDigestConfig;
      base.digest = {
        destinationService: 'slack',
        channelId: cfg.channelId,
        channelName: cfg.channelName,
        sources: (cfg.sources ?? []).map((s) => {
          const q = (s.args as Record<string, unknown> | undefined)?.query;
          return {
            service: s.service,
            label: s.label,
            ...(typeof q === 'string' && q.trim() ? { query: q.trim() } : {}),
          };
        }),
        ...(typeof cfg.includeAiSummary === 'boolean' ? { includeAiSummary: cfg.includeAiSummary } : {}),
        approvedAt: row.digest_approved_at ? new Date(row.digest_approved_at).toISOString() : null,
      };
    }
    return tagScheduleContext(base, scheduleSourceContext(row)?.segments ?? []);
  }

  /** Vietnamese text of the state message written after each change. */
  stateText(view: ScheduleView): string {
    const name = `Lịch "${view.name}"`;
    switch (view.status) {
      case 'active':
        return `${name} đang bật, phiên bản ${view.version}. Lần chạy tới: ${localLabel(new Date(view.nextRuns[0]!), this.timeZone)}.`;
      case 'paused':
        return `${name} đã tạm dừng${view.pauseReason ? `: ${view.pauseReason}` : ''}.`;
      case 'cancelled':
        return `${name} đã hủy.`;
      case 'completed':
        return `${name} đã chạy xong.`;
    }
  }

  async lastRun(scheduleId: string, db: Queryable = this.pool): Promise<RunRow | null> {
    const res = await db.query(
      `${RUN_SELECT} WHERE r.schedule_id = $1 ORDER BY r.created_at DESC, r.id DESC LIMIT 1`,
      [scheduleId]
    );
    const row = res.rows[0];
    if (!row) return null;
    if (db === this.pool) return this.safeRun(row);
    // A caller holding schedule parents must never discover new source keys late.
    const registered = (
      await db.query(
        "SELECT 1 FROM slack_derived_copies WHERE target_kind='scheduled_workflow_arg' AND target_id=$1 AND target_sub_id='error' LIMIT 1",
        [row.id]
      )
    ).rowCount;
    if (row.slack_lineage_manifest != null || registered) {
      row.error = row.error == null ? null : 'Slack content is unavailable.';
    }
    return row;
  }

  async getByConversation(convId: string, now = new Date(), purpose: 'manual_lookup'|'planning' = 'manual_lookup'): Promise<ScheduleView | null> {
    if (!isUuid(convId)) return null;
    const res = await this.pool.query(`SELECT s.*, ${LAST_RUN} FROM schedules s WHERE s.conv_id = $1`, [convId]);
    const row = res.rows[0];
    const safe=row?await readScheduleArtifact(this.pool,'schedules',row.id,purpose):null;
    return safe ? this.view(safe, await this.lastRun(safe.id), now) : null;
  }

  /** Open schedules, and closed ones changed in the last 30 days. */
  async listForUser(userId: string, now: Date, scope?: ScheduleScope): Promise<ScheduleView[]> {
    let scopeClause = '';
    const args: any[] = [userId, now];
    if (scope) {
      if (scope.workspaceMode === 'personal') {
        scopeClause = " AND s.workspace_mode IN ('personal', 'legacy') AND s.workspace_id IS NULL";
      } else if (scope.workspaceMode === 'organization' && scope.workspaceId) {
        args.push(scope.workspaceId);
        scopeClause = ` AND s.workspace_mode = 'organization' AND s.workspace_id = $${args.length}`;
      } else if (scope.workspaceMode === 'legacy') {
        scopeClause = " AND s.workspace_id IS NULL";
      }
    }
    const res = await this.pool.query(
      `SELECT s.*, ${LAST_RUN} FROM schedules s
       WHERE s.user_id = $1 AND (s.status IN ('active', 'paused') OR s.updated_at > $2::timestamptz - interval '30 days')${scopeClause}
       ORDER BY s.created_at DESC, s.id DESC`,
      args
    );
    return Promise.all(res.rows.map(async row=>{const safe=await readScheduleArtifact(this.pool,'schedules',row.id);return this.view(safe,await this.lastRun(row.id),now);}));
  }

  /**
   * With `lock`, locks the schedule's conversation first. Every path takes row
   * locks in one order and never goes back up: the schedule's conversation, the
   * schedule, its owner, its runs, then a run's conversation. Writing a message
   * locks its conversation, so locking the schedule and then writing its state
   * message would deadlock with a confirmation.
   */
  async ownedSchedule(
    id: string,
    userId: string,
    db: Queryable = this.pool,
    lock = false,
    scope?: ScheduleScope
  ): Promise<ScheduleRow | null> {
    if (!isUuid(id)) return null;
    if (db === this.pool && !lock) {
      const row = await readScheduleArtifact(this.pool, 'schedules', id);
      if (!row || row.user_id !== userId) return null;
      if (scope) {
        if (scope.workspaceMode === 'personal' && (row.workspace_id != null || !['personal', 'legacy', undefined].includes(row.workspace_mode))) {
          return null;
        }
        if (scope.workspaceMode === 'organization' && scope.workspaceId && (row.workspace_mode !== 'organization' || row.workspace_id !== scope.workspaceId)) {
          return null;
        }
        if (scope.workspaceMode === 'legacy' && row.workspace_id != null) {
          return null;
        }
      }
      return row;
    }
    if (lock) {
      const locked = await lockDigestSchedule(db as pg.PoolClient, id, { userId, scope });
      return locked?.schedule ?? null;
    }
    let scopeClause = '';
    const args: any[] = [id, userId];
    if (scope) {
      if (scope.workspaceMode === 'personal') {
        scopeClause = " AND workspace_mode IN ('personal', 'legacy') AND workspace_id IS NULL";
      } else if (scope.workspaceMode === 'organization' && scope.workspaceId) {
        args.push(scope.workspaceId);
        scopeClause = ` AND workspace_mode = 'organization' AND workspace_id = $${args.length}`;
      } else if (scope.workspaceMode === 'legacy') {
        scopeClause = " AND workspace_id IS NULL";
      }
    }
    const res = await db.query(
      `SELECT * FROM schedules WHERE id = $1 AND user_id = $2${scopeClause}`,
      args
    );
    return res.rows[0] ?? null;
  }

  async listRuns(schedule: ScheduleRow, limit: number, now: Date) {
    const res = await this.pool.query(
      `${RUN_SELECT} WHERE r.schedule_id = $1 ORDER BY r.created_at DESC, r.id DESC LIMIT $2`,
      [schedule.id, limit]
    );
    return Promise.all(res.rows.map(async (row: RunRow) => runView(await this.safeRun(row), now, schedule)));
  }

  async run(runId: string, db: Queryable = this.pool): Promise<RunRow | null> {
    if (!isUuid(runId)) return null;
    const res = await db.query(`${RUN_SELECT} WHERE r.id = $1`, [runId]);
    return res.rows[0] ? (db===this.pool?this.safeRun(res.rows[0]):res.rows[0]) : null;
  }

  async findDueCandidateIds(
    now: Date,
    limit: number,
    cursor?: { at: string; id: string } | null,
    db: Queryable = this.pool,
  ): Promise<Array<{ id: string; cursor_at: string }>> {
    const res = await db.query<{ id: string; cursor_at: string }>(
      `SELECT id, next_run_at::text AS cursor_at
         FROM schedules
        WHERE status = 'active'
          AND next_run_at IS NOT NULL
          AND next_run_at <= $1
          AND ($2::timestamptz IS NULL OR (next_run_at, id) > ($2::timestamptz, $3::uuid))
        ORDER BY next_run_at ASC, id ASC
        LIMIT $4`,
      [now, cursor?.at ?? null, cursor?.id ?? null, limit],
    );
    return res.rows;
  }

  async findPlanningRunIdsForReconcile(
    limit: number,
    cursor?: { scheduleId: string; id: string } | null,
    db: Queryable = this.pool,
  ): Promise<Array<{ id: string; schedule_id: string }>> {
    const res = await db.query<{ id: string; schedule_id: string }>(
      `SELECT id, schedule_id
         FROM schedule_runs
        WHERE status = 'planning'
          AND ($1::uuid IS NULL OR (schedule_id, id) > ($1::uuid, $2::uuid))
        ORDER BY schedule_id ASC, id ASC
        LIMIT $3`,
      [cursor?.scheduleId ?? null, cursor?.id ?? null, limit],
    );
    return res.rows;
  }

  async runForUpdate(runId: string, client: pg.PoolClient): Promise<RunRow | null> {
    if (!isUuid(runId)) return null;
    const res = await client.query<RunRow>(
      `SELECT r.*,
              r.dispatched_config,
              r.dispatched_config_hash,
              r.delivery_started_at,
              r.delivery_resolution,
              r.delivery_resolved_at,
              r.delivery_resolved_by,
              r.delivery_followup_run_id
       FROM schedule_runs r
       WHERE r.id = $1
       FOR UPDATE`,
      [runId]
    );
    return res.rows[0] ?? null;
  }

  private async safeRun(row:any):Promise<any>{
    const schedule=await readScheduleArtifact(this.pool,'schedules',row.schedule_id);
    const safe=await readScheduleArtifact(this.pool,'schedule_runs',row.id);
    return schedule?.pause_reason==='slack_source_invalidated'?maskScheduleArtifact({...row,...safe},'schedule_runs'):{...row,...safe};
  }

  /** Runs of the member's schedules whose latest plan still waits for approval. */
  async pendingCount(userId: string, now: Date, scope?: ScheduleScope): Promise<number> {
    let scopeClause = '';
    const args: any[] = [userId, now];
    if (scope) {
      if (scope.workspaceMode === 'personal') {
        scopeClause = " AND s.workspace_mode IN ('personal', 'legacy') AND s.workspace_id IS NULL";
      } else if (scope.workspaceMode === 'organization' && scope.workspaceId) {
        args.push(scope.workspaceId);
        scopeClause = ` AND s.workspace_mode = 'organization' AND s.workspace_id = $${args.length}`;
      } else if (scope.workspaceMode === 'legacy') {
        scopeClause = " AND s.workspace_id IS NULL";
      }
    }
    const res = await this.pool.query(
      `SELECT runs.* FROM (${RUN_SELECT}) runs JOIN schedules s ON s.id = runs.schedule_id
       WHERE s.user_id = $1 AND runs.status = 'planned' AND runs.plan_status = 'pending' AND runs.plan_expires_at > $2${scopeClause}`,
      args
    );
    let count=0;const plans=new PlanRepo(this.pool);
    for(const row of res.rows){const safe=await this.safeRun(row);if(safe.status!=='planned')continue;const plan=await plans.getPlan(safe.latest_plan_id??safe.plan_id);if(plan?.status==='pending'&&new Date(plan.expires_at)>now)count++;}
    return count;
  }
}
