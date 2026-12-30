import type pg from 'pg';
import type {
  DeliveryReceipt,
  DigestPluginLookup,
  DigestSourceReadResult,
  GenericDigestConfigV1,
  GenericDigestSourceEntry,
  ScheduleRecurrence,
  ServicePlugin,
} from '@wap/tool-schemas';
import { isUuid } from '../../db/repositories/uuid.js';
import {
  isScheduleRunStatusEligible,
  DigestLockLinkageChangedError,
  lockDigestRunWithContext,
  withDigestLockRetry,
} from './digest-locks.js';
import {
  claimGenericDigestDispatch,
  completeGenericDigestDelivery,
  failGenericDigestRunBeforeDispatch,
  getInternalClaimCommitEvidence,
  markGenericDigestNeedsAttention,
  validateDeliveryReceipt,
  type ClaimGenericDigestDispatchResult,
  type GenericDigestUnknownReasonCode,
  type PreDispatchFailureStatus,
} from './delivery-recovery.js';
import {
  assertGenericDigestLocalAuthorityInTx,
  extractGenericDigestCredentialIds,
  snapshotCredentialVersions,
  verifyApprovedGenericDigestLive,
  verifyApprovedGenericDigestScheduleRecord,
  verifyGenericDigestSourceLive,
  type GenericDigestAuthorityErrorCode,
  type GenericDigestAuthorityScheduleRecord,
  type GenericDigestWorkspaceContextRecord,
  type VerifyGenericDigestLocalInTxFn,
} from './generic-digest-authority.js';
import {
  lookupPluginEntry,
  type GenericDigestBindingResolver,
} from './generic-digest-candidate.js';

const DEFAULT_MAX_RENDERED_CHARS = 3_500;
const MAX_ITEMS_PER_SOURCE = 20;
const MAX_ITEM_TITLE_CHARS = 240;
const MAX_SOURCE_SUMMARY_CHARS = 2_000;
const MAX_AI_SUMMARY_CHARS = 1_500;

const SAFE_UNCERTAIN_MESSAGES: Readonly<Record<GenericDigestUnknownReasonCode, string>> = {
  timeout: 'Delivery timed out after dispatch marker was committed.',
  aborted_after_dispatch: 'Delivery was aborted after dispatch marker was committed.',
  invalid_receipt: 'Delivery returned an invalid receipt after dispatch marker was committed.',
  provider_uncertain: 'Delivery outcome from destination provider is uncertain after dispatch marker was committed.',
  commit_uncertain: 'Database commit acknowledgement was lost for digest delivery state.',
  unknown: 'Delivery outcome is uncertain after dispatch marker was committed.',
};

function safeUncertainReason(reasonCode: GenericDigestUnknownReasonCode): string {
  return SAFE_UNCERTAIN_MESSAGES[reasonCode] ?? SAFE_UNCERTAIN_MESSAGES.unknown;
}

function preDispatchStatus(
  code: GenericDigestAuthorityErrorCode,
  signal: AbortSignal,
): 'interrupted' | 'digest_failed' | 'blocked' {
  if (code === 'ABORTED' || signal.aborted) return 'interrupted';
  if (code === 'CONNECTION_UNAVAILABLE') return 'digest_failed';
  return 'blocked';
}

export type GenericDigestPluginSource =
  | DigestPluginLookup
  | {
      list(): readonly ServicePlugin[];
      get?(pluginId: string): ServicePlugin | undefined;
    };

export interface GenericDigestAiSummaryInput {
  renderedText: string;
  focus?: string;
  signal: AbortSignal;
}

export interface GenericDigestAiPolicyContext {
  userId: string;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  scheduleId: string;
  runId: string;
  config: GenericDigestConfigV1;
  signal: AbortSignal;
}

export type GenericDigestAiPolicyResult =
  | boolean
  | { allowed: boolean; reason?: string }
  | Promise<boolean | { allowed: boolean; reason?: string }>;

export interface GenericDigestRunnerDeps {
  pool: pg.Pool;
  pluginRegistry: GenericDigestPluginSource;
  bindingResolver?: GenericDigestBindingResolver;
  summarizeWithAi?: (input: GenericDigestAiSummaryInput) => Promise<string>;
  isAiSummaryAllowed?: (ctx: GenericDigestAiPolicyContext) => GenericDigestAiPolicyResult;
  verifyLocalInTx?: VerifyGenericDigestLocalInTxFn;
  now?: Date | (() => Date);
  maxRenderedChars?: number;
}

export class GenericDigestLostClaimError extends Error {
  readonly code = 'GENERIC_DIGEST_LOST_CLAIM';

  constructor(
    readonly runId: string,
    readonly reason: string,
  ) {
    super(reason);
    this.name = 'GenericDigestLostClaimError';
  }
}

export class GenericDigestPreDispatchError extends Error {
  readonly code = 'GENERIC_DIGEST_PRE_DISPATCH_STOPPED';

  constructor(
    readonly runId: string,
    readonly terminalStatus: PreDispatchFailureStatus,
    readonly reason: string,
    readonly cause?: unknown,
  ) {
    super(reason);
    this.name = 'GenericDigestPreDispatchError';
  }
}

export type GenericDigestCommitUncertaintyContext =
  | {
      stage: 'claim';
      claimResult: Extract<ClaimGenericDigestDispatchResult, { status: 'commit_uncertain' }>;
      expectedScheduleId: string;
      expectedScheduleVersion: number;
      expectedConfigHash: string;
      expectedDeliveryStartedAt?: string;
    }
  | {
      stage: 'complete_delivery' | 'needs_attention';
      committedState: 'committed' | 'rolled_back' | 'unverifiable';
    };

export class GenericDigestUncertainDeliveryError extends Error {
  readonly code = 'GENERIC_DIGEST_DELIVERY_UNCERTAIN';

  constructor(
    readonly runId: string,
    readonly reasonCode: GenericDigestUnknownReasonCode,
    readonly reason: string,
    readonly cause?: unknown,
    readonly commitContext?: GenericDigestCommitUncertaintyContext,
  ) {
    super(reason);
    this.name = 'GenericDigestUncertainDeliveryError';
  }
}

interface UnlockedRunScheduleRow {
  run_id: string;
  schedule_id: string;
  schedule_version: number;
  trigger: 'scheduled' | 'manual' | 'replan';
  due_at: string | Date;
  run_status: string;
  delivery_started_at: string | null;
  delivery_resolution: string | null;
  user_id: string;
  conv_id: string;
  schedule_name: string;
  request: string;
  recurrence: ScheduleRecurrence;
  services: string[] | null;
  schedule_status: 'active' | 'paused' | 'completed' | 'cancelled';
  schedule_current_version: number;
  workspace_mode: string | null;
  workspace_id: string | null;
  kind: string | null;
  digest_config: unknown;
  digest_config_hash: string | null;
  digest_approved_at: string | Date | null;
  conv_user_id: string;
  conv_workspace_id: string | null;
  conv_workspace_mode: string | null;
}

interface UnlockedScheduleConvRow {
  user_id: string;
  conv_id: string;
  schedule_name: string;
  request: string;
  recurrence: ScheduleRecurrence;
  services: string[] | null;
  schedule_status: 'active' | 'paused' | 'completed' | 'cancelled';
  schedule_current_version: number;
  workspace_mode: string | null;
  workspace_id: string | null;
  kind: string | null;
  digest_config: unknown;
  digest_config_hash: string | null;
  digest_approved_at: string | Date | null;
  conv_user_id: string;
  conv_workspace_id: string | null;
  conv_workspace_mode: string | null;
}

function capText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

async function reloadScheduleAndConversation(
  pool: pg.Pool,
  scheduleId: string,
): Promise<UnlockedScheduleConvRow | null> {
  const res = await pool.query<UnlockedScheduleConvRow>(
    `SELECT s.user_id,
            s.conv_id,
            s.name AS schedule_name,
            s.request,
            s.recurrence,
            s.services,
            s.status AS schedule_status,
            s.version AS schedule_current_version,
            s.workspace_mode,
            s.workspace_id,
            s.kind,
            s.digest_config,
            s.digest_config_hash,
            s.digest_approved_at,
            c.user_id AS conv_user_id,
            c.workspace_id AS conv_workspace_id,
            c.workspace_mode AS conv_workspace_mode
       FROM schedules s
       JOIN conversations c ON c.id = s.conv_id
      WHERE s.id = $1`,
    [scheduleId],
  );
  return res.rows[0] ?? null;
}

function toAuthorityRecords(row: UnlockedScheduleConvRow): {
  scheduleRecord: GenericDigestAuthorityScheduleRecord;
  scheduleConv: GenericDigestWorkspaceContextRecord;
} {
  return {
    scheduleRecord: {
      kind: row.kind,
      version: Number(row.schedule_current_version),
      workspace_mode: row.workspace_mode,
      workspace_id: row.workspace_id,
      recurrence: row.recurrence,
      request: row.request,
      services: row.services ?? [],
      digest_config: row.digest_config,
      digest_config_hash: row.digest_config_hash,
      digest_approved_at: row.digest_approved_at,
    },
    scheduleConv: {
      workspace_mode: row.conv_workspace_mode,
      workspace_id: row.conv_workspace_id,
    },
  };
}
export interface RenderedGenericDigestSourceSection {
  entry: GenericDigestSourceEntry;
  displayName: string;
  result: DigestSourceReadResult;
}

function toPluginLookup(source: GenericDigestPluginSource): DigestPluginLookup {
  if (source instanceof Map || Array.isArray(source)) {
    return source;
  }
  if (typeof (source as { list?: unknown }).list === 'function') {
    return (source as { list(): readonly ServicePlugin[] }).list();
  }
  return source as Record<string, ServicePlugin>;
}

function sanitizeSingleLine(value: string, maxLen = MAX_ITEM_TITLE_CHARS): string {
  const cleaned = value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 3))}...`;
}

function sanitizeMultiLine(value: string): string {
  return value
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, '')
    .trim();
}

function formatDigestItemLine(item: Record<string, unknown>, idx: number): string {
  const rawTitle =
    item.title ??
    item.summary ??
    item.name ??
    item.subject ??
    item.key ??
    item.id ??
    `Mục #${idx + 1}`;
  const title = sanitizeSingleLine(String(rawTitle));
  const keyPrefix =
    typeof item.key === 'string' && item.key.trim() && item.key !== rawTitle
      ? `[${sanitizeSingleLine(item.key, 64)}] `
      : typeof item.number === 'number' && Number.isFinite(item.number)
        ? `#${item.number} `
        : '';
  const statusTag =
    typeof item.status === 'string' && item.status.trim()
      ? ` [${sanitizeSingleLine(item.status, 48)}]`
      : typeof item.state === 'string' && item.state.trim()
        ? ` [${sanitizeSingleLine(item.state, 48)}]`
        : '';
  return `  - ${keyPrefix}${title}${statusTag}`;
}

function applyMaxRenderedChars(text: string, maxChars: number): string {
  const codepoints = Array.from(text);
  if (!Number.isFinite(maxChars) || maxChars <= 0 || codepoints.length <= maxChars) {
    return text;
  }
  const suffix = '\n... (Báo cáo đã được rút gọn do vượt quá giới hạn độ dài)';
  const suffixLen = Array.from(suffix).length;
  if (maxChars <= suffixLen) {
    return codepoints.slice(0, maxChars).join('');
  }
  return `${codepoints.slice(0, maxChars - suffixLen).join('').trimEnd()}${suffix}`;
}

export function renderGenericDigestReport(input: {
  scheduleName: string;
  focus?: string;
  sections: readonly RenderedGenericDigestSourceSection[];
  maxRenderedChars?: number;
}): string {
  const headerName = sanitizeSingleLine(input.scheduleName || 'Bản tin tổng hợp', 160);
  const blocks: string[] = [`Báo cáo tổng hợp: ${headerName}`];

  const focus = typeof input.focus === 'string' ? sanitizeSingleLine(input.focus, 300) : '';
  if (focus) {
    blocks.push(`Trọng tâm: ${focus}`);
  }

  for (const section of input.sections) {
    const label = sanitizeSingleLine(section.displayName || section.entry.pluginId, 120);
    const items = Array.isArray(section.result.items) ? section.result.items : [];
    const summaryText =
      typeof section.result.summaryText === 'string'
        ? capText(sanitizeMultiLine(section.result.summaryText), MAX_SOURCE_SUMMARY_CHARS)
        : '';
    const isTruncated = section.result.truncated === true;

    const heading = isTruncated
      ? `• ${label} (dữ liệu đã bị giới hạn):`
      : items.length > 0
        ? `• ${label} (${items.length}):`
        : `• ${label}:`;

    const lines: string[] = [];
    if (items.length === 0 && !summaryText) {
      lines.push('  (Không có dữ liệu mới)');
    } else {
      if (summaryText) {
        for (const line of summaryText.split('\n')) {
          const trimmed = line.trim();
          if (trimmed) lines.push(`  ${trimmed}`);
        }
      }
      if (items.length > 0) {
        const displayed = items.slice(0, MAX_ITEMS_PER_SOURCE);
        for (let i = 0; i < displayed.length; i++) {
          lines.push(formatDigestItemLine(displayed[i]!, i));
        }
        if (items.length > MAX_ITEMS_PER_SOURCE) {
          lines.push(`  ... và ${items.length - MAX_ITEMS_PER_SOURCE} mục khác được rút gọn`);
        }
      }
    }

    if (isTruncated) {
      lines.push('  ⚠️ (Dữ liệu nguồn này bị giới hạn — kết quả có thể chưa đầy đủ)');
    }

    blocks.push(`${heading}\n${lines.join('\n')}`);
  }

  const maxChars = input.maxRenderedChars ?? DEFAULT_MAX_RENDERED_CHARS;
  return applyMaxRenderedChars(blocks.join('\n\n'), maxChars);
}

async function checkActorAndMembershipActive(
  pool: pg.Pool,
  userId: string,
  workspaceMode: 'personal' | 'organization',
  workspaceId: string | null,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const userRes = await pool.query<{ status: string }>(
    'SELECT status FROM users WHERE id = $1',
    [userId],
  );
  if (userRes.rows[0]?.status !== 'active') {
    return {
      ok: false,
      reason: 'Tài khoản người dùng không còn hoạt động.',
    };
  }
  if (workspaceMode === 'organization') {
    if (!workspaceId || !isUuid(workspaceId)) {
      return {
        ok: false,
        reason: 'Lịch Tổ chức thiếu định danh không gian làm việc hợp lệ.',
      };
    }
    const memberRes = await pool.query<{ status: string }>(
      'SELECT status FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
      [workspaceId, userId],
    );
    if (memberRes.rows[0]?.status !== 'active') {
      return {
        ok: false,
        reason: 'Quyền thành viên trong Tổ chức không còn hiệu lực.',
      };
    }
  }
  return { ok: true };
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { name?: unknown; code?: unknown; message?: unknown };
  if (
    candidate.name === 'TimeoutError' ||
    candidate.code === 'ETIMEDOUT' ||
    candidate.code === 'UND_ERR_HEADERS_TIMEOUT' ||
    candidate.code === 'UND_ERR_BODY_TIMEOUT'
  ) {
    return true;
  }
  if (typeof candidate.message === 'string' && /\b(timed?\s*out|timeout)\b/i.test(candidate.message)) {
    return true;
  }
  return false;
}

function unionInto(target: Set<string>, source: Iterable<string>): void {
  for (const id of source) {
    target.add(id);
  }
}

async function stopBeforeDispatch(input: {
  pool: pg.Pool;
  runId: string;
  expectedScheduleId?: string;
  expectedScheduleVersion?: number;
  terminalStatus: PreDispatchFailureStatus;
  reason: string;
  now?: Date | (() => Date);
  cause?: unknown;
}): Promise<never> {
  const failed = await failGenericDigestRunBeforeDispatch({
    pool: input.pool,
    runId: input.runId,
    status: input.terminalStatus,
    error: input.reason,
    expectedScheduleId: input.expectedScheduleId,
    expectedScheduleVersion: input.expectedScheduleVersion,
    now: input.now,
  });
  if (!failed.updated) {
    throw new GenericDigestLostClaimError(
      input.runId,
      `Run '${input.runId}' was already claimed or finalized before '${input.terminalStatus}' could be recorded.`,
    );
  }
  throw new GenericDigestPreDispatchError(
    input.runId,
    input.terminalStatus,
    input.reason,
    input.cause,
  );
}

/**
 * Executes an approved V1 generic digest run end-to-end:
 * 1. Unlocked pre-read + eligibility + live authority verification (0 DB TX held)
 * 2. Sequential source reads in exact `config.sources` order with per-source rechecks
 * 3. Unified report rendering + optional policy-checked AI summary (with full recheck before AI)
 * 4. Pre-delivery live recheck + durable T3 dispatch claim
 * 5. Single outbound `deliver()` call + T4 receipt completion or `needs_attention` handoff
 */
export async function runGenericDigest(
  runId: string,
  signal: AbortSignal,
  deps: GenericDigestRunnerDeps,
): Promise<DeliveryReceipt> {
  if (!isUuid(runId)) {
    throw new GenericDigestLostClaimError(runId, `Invalid schedule run ID '${String(runId)}'.`);
  }

  const { pool, bindingResolver, now } = deps;
  const maxRenderedChars = deps.maxRenderedChars ?? DEFAULT_MAX_RENDERED_CHARS;

  // Step 1: Unlocked pre-read of run + schedule + conversation (zero TX open).
  const preRes = await pool.query<UnlockedRunScheduleRow>(
    `SELECT r.id AS run_id,
            r.schedule_id,
            r.schedule_version,
            r.trigger,
            r.due_at,
            r.status AS run_status,
            r.delivery_started_at::text AS delivery_started_at,
            r.delivery_resolution,
            s.user_id,
            s.conv_id,
            s.name AS schedule_name,
            s.request,
            s.recurrence,
            s.services,
            s.status AS schedule_status,
            s.version AS schedule_current_version,
            s.workspace_mode,
            s.workspace_id,
            s.kind,
            s.digest_config,
            s.digest_config_hash,
            s.digest_approved_at,
            c.user_id AS conv_user_id,
            c.workspace_id AS conv_workspace_id,
            c.workspace_mode AS conv_workspace_mode
       FROM schedule_runs r
       JOIN schedules s ON s.id = r.schedule_id
       JOIN conversations c ON c.id = s.conv_id
      WHERE r.id = $1`,
    [runId],
  );

  const row = preRes.rows[0];
  if (
    !row ||
    row.run_status !== 'planning' ||
    row.delivery_started_at != null ||
    row.delivery_resolution != null
  ) {
    throw new GenericDigestLostClaimError(
      runId,
      row
        ? `Run '${runId}' is no longer an unclaimed planning run (status=${row.run_status}).`
        : `Schedule run '${runId}' not found.`,
    );
  }

  const scheduleId = row.schedule_id;
  const runScheduleVersion = Number(row.schedule_version);
  const userId = row.user_id;

  const stop = (
    terminalStatus: PreDispatchFailureStatus,
    reason: string,
    cause?: unknown,
  ): Promise<never> =>
    stopBeforeDispatch({
      pool,
      runId,
      expectedScheduleId: scheduleId,
      expectedScheduleVersion: runScheduleVersion,
      terminalStatus,
      reason,
      now,
      cause,
    });

  if (signal.aborted) {
    await stop('interrupted', 'Lượt chạy tổng hợp đã bị hủy trước khi bắt đầu.');
  }

  const eligible = await isScheduleRunStatusEligible(
    pool,
    {
      id: scheduleId,
      status: row.schedule_status,
      version: Number(row.schedule_current_version),
      recurrence: row.recurrence,
      kind: (row.kind as 'plan' | 'digest' | null) ?? undefined,
    },
    {
      id: row.run_id,
      schedule_version: runScheduleVersion,
      trigger: row.trigger,
    },
  );
  if (!eligible) {
    await stop(
      'discarded',
      `Lịch ở trạng thái '${row.schedule_status}' hoặc phiên bản không còn hợp lệ cho lượt chạy '${row.trigger}'.`,
    );
  }

  if (row.conv_user_id !== userId) {
    await stop('blocked', 'Ngữ cảnh hội thoại của lịch không khớp chủ sở hữu.');
  }

  const scheduleRecord: GenericDigestAuthorityScheduleRecord = {
    kind: row.kind,
    version: Number(row.schedule_current_version),
    workspace_mode: row.workspace_mode,
    workspace_id: row.workspace_id,
    recurrence: row.recurrence,
    request: row.request,
    services: row.services ?? [],
    digest_config: row.digest_config,
    digest_config_hash: row.digest_config_hash,
    digest_approved_at: row.digest_approved_at,
  };
  const scheduleConv: GenericDigestWorkspaceContextRecord = {
    workspace_mode: row.conv_workspace_mode,
    workspace_id: row.conv_workspace_id,
  };

  const preWorkspaceMode: 'personal' | 'organization' =
    row.workspace_mode === 'organization' ? 'organization' : 'personal';
  const preWorkspaceId = preWorkspaceMode === 'organization' ? row.workspace_id : null;
  const initialActorCheck = await checkActorAndMembershipActive(
    pool,
    userId,
    preWorkspaceMode,
    preWorkspaceId,
  );
  if (!initialActorCheck.ok) {
    await stop('blocked', initialActorCheck.reason);
  }

  const pluginLookup = toPluginLookup(deps.pluginRegistry);
  const initialLive = await verifyApprovedGenericDigestLive({
    db: pool,
    userId,
    schedule: scheduleRecord,
    scheduleConv,
    plugins: pluginLookup,
    bindingResolver,
    expectedScheduleVersion: runScheduleVersion,
    signal,
  });
  if (!initialLive.ok) {
    await stop(preDispatchStatus(initialLive.code, signal), initialLive.reason);
  }
  const approved = initialLive as Extract<typeof initialLive, { ok: true }>;
  const approvedConfig = approved.config;
  const approvedConfigHash = approved.configHash;
  const workspaceMode = approved.workspaceMode;
  const workspaceId = approved.workspaceId;
  const expectedCredentialIds = new Set<string>(approved.expectedCredentialIds);
  const preCapturedCredentialVersions: ReadonlyMap<string, string> | null =
    approvedConfig.includeAiSummary
      ? await snapshotCredentialVersions(
          pool,
          extractGenericDigestCredentialIds(approvedConfig, expectedCredentialIds),
        )
      : null;

  // Resolve the deterministic read window ONCE from scheduled due_at (never worker clock).
  const currentDueAt = row.due_at instanceof Date ? row.due_at : new Date(row.due_at);
  const prevScheduledRes = await pool.query<{ prev_due_at: string | Date | null }>(
    `SELECT MAX(due_at) AS prev_due_at
       FROM schedule_runs
      WHERE schedule_id = $1
        AND trigger = 'scheduled'
        AND status = 'digest_sent'
        AND due_at < $2`,
    [scheduleId, currentDueAt],
  );
  const rawPrevDueAt = prevScheduledRes.rows[0]?.prev_due_at;
  const previousScheduledDueAt = rawPrevDueAt
    ? rawPrevDueAt instanceof Date
      ? rawPrevDueAt
      : new Date(rawPrevDueAt)
    : null;
  const readWindow = {
    dueAt: currentDueAt,
    recurrence: row.recurrence,
    previousScheduledDueAt,
  };

  // Step 2: Read sources strictly in `config.sources` order (zero TX open).
  const sourceResults: DigestSourceReadResult[] = [];
  const renderedSections: RenderedGenericDigestSourceSection[] = [];

  for (const entry of approvedConfig.sources) {
    if (signal.aborted) {
      await stop('interrupted', 'Lượt chạy tổng hợp đã bị hủy trong lúc đọc nguồn dữ liệu.');
    }

    const actorCheck = await checkActorAndMembershipActive(pool, userId, workspaceMode, workspaceId);
    if (!actorCheck.ok) {
      await stop('blocked', actorCheck.reason);
    }

    const srcPluginLookup = toPluginLookup(deps.pluginRegistry);
    const srcLive = await verifyGenericDigestSourceLive({
      userId,
      workspaceMode,
      workspaceId,
      entry,
      request: row.request,
      services: row.services ?? [],
      plugins: srcPluginLookup,
      bindingResolver,
      signal,
    });
    if (!srcLive.ok) {
      await stop(preDispatchStatus(srcLive.code, signal), srcLive.reason);
    }

    const sourcePlugin = lookupPluginEntry(srcPluginLookup, entry.pluginId);
    if (!sourcePlugin || !sourcePlugin.digestSource || typeof sourcePlugin.digestSource.readItems !== 'function') {
      await stop('blocked', `Nguồn '${entry.pluginId}' không còn hỗ trợ đọc dữ liệu tổng hợp.`);
    }
    const activeSourcePlugin = sourcePlugin!;

    let rawResult: DigestSourceReadResult;
    try {
      rawResult = await activeSourcePlugin.digestSource!.readItems({
        userId,
        workspaceMode,
        workspaceId,
        entry,
        window: readWindow,
        signal,
      });
    } catch (err) {
      if (signal.aborted) {
        await stop('interrupted', 'Lượt chạy tổng hợp đã bị hủy trong lúc đọc nguồn dữ liệu.', err);
      }
      await stop(
        'digest_failed',
        `Không thể đọc dữ liệu từ nguồn '${activeSourcePlugin.displayName || entry.pluginId}'.`,
        err,
      );
      throw err; // unreachable
    }

    if (signal.aborted) {
      await stop('interrupted', 'Lượt chạy tổng hợp đã bị hủy ngay sau khi đọc nguồn dữ liệu.');
    }

    const normalizedResult: DigestSourceReadResult = {
      items: Array.isArray(rawResult?.items) ? rawResult.items : [],
      ...(rawResult?.truncated === true ? { truncated: true } : {}),
      ...(typeof rawResult?.summaryText === 'string' ? { summaryText: rawResult.summaryText } : {}),
      ...(rawResult?.metadata && typeof rawResult.metadata === 'object'
        ? { metadata: rawResult.metadata }
        : {}),
    };

    sourceResults.push(normalizedResult);
    renderedSections.push({
      entry,
      displayName: activeSourcePlugin.displayName || entry.pluginId,
      result: normalizedResult,
    });
  }

  // Step 3: Render single unified report in exact `config.sources` order.
  const baseReport = renderGenericDigestReport({
    scheduleName: row.schedule_name,
    focus: approvedConfig.focus,
    sections: renderedSections,
    maxRenderedChars,
  });

  // Step 4: Optional AI summary (strictly when approved `includeAiSummary === true`).
  let renderedText = baseReport;
  if (approvedConfig.includeAiSummary) {
    if (signal.aborted) {
      await stop('interrupted', 'Lượt chạy tổng hợp đã bị hủy trước khi tóm tắt AI.');
    }

    if (deps.isAiSummaryAllowed) {
      let policyRes: boolean | { allowed: boolean; reason?: string };
      try {
        policyRes = await deps.isAiSummaryAllowed({
          userId,
          workspaceMode,
          workspaceId,
          scheduleId,
          runId,
          config: approvedConfig,
          signal,
        });
      } catch (err) {
        if (signal.aborted) {
          await stop('interrupted', 'Lượt chạy tổng hợp đã bị hủy khi kiểm tra chính sách AI.', err);
        }
        await stop('blocked', 'Không thể xác minh chính sách tóm tắt AI hiện tại.', err);
        throw err; // unreachable
      }

      if (signal.aborted) {
        await stop('interrupted', 'Lượt chạy tổng hợp đã bị hủy sau khi kiểm tra chính sách AI.');
      }

      const allowed = typeof policyRes === 'boolean' ? policyRes : policyRes?.allowed === true;
      if (!allowed) {
        const denyReason =
          typeof policyRes === 'object' && policyRes?.reason
            ? policyRes.reason
            : 'Chính sách hiện tại không cho phép tóm tắt AI cho lịch tổng hợp này.';
        await stop('blocked', denyReason);
      }
    }

    if (typeof deps.summarizeWithAi !== 'function') {
      await stop('blocked', 'Tính năng tóm tắt AI đã duyệt hiện không khả dụng trên máy chủ.');
    }

    // Lightweight unlocked re-read of schedule/conversation + actor/membership + live authority BEFORE calling AI.
    const freshBeforeAi = await reloadScheduleAndConversation(pool, scheduleId);
    if (!freshBeforeAi) {
      await stop('discarded', 'Lịch tổng hợp không còn tồn tại.');
    }
    const aiScheduleRow = freshBeforeAi!;
    const aiEligible = await isScheduleRunStatusEligible(
      pool,
      {
        id: scheduleId,
        status: aiScheduleRow.schedule_status,
        version: Number(aiScheduleRow.schedule_current_version),
        recurrence: aiScheduleRow.recurrence,
        kind: (aiScheduleRow.kind as 'plan' | 'digest' | null) ?? undefined,
      },
      {
        id: row.run_id,
        schedule_version: runScheduleVersion,
        trigger: row.trigger,
      },
    );
    if (!aiEligible) {
      await stop(
        'discarded',
        `Lịch đã đổi trạng thái ('${aiScheduleRow.schedule_status}') hoặc phiên bản trước khi tóm tắt AI.`,
      );
    }
    if (aiScheduleRow.user_id !== userId || aiScheduleRow.conv_user_id !== userId) {
      await stop('blocked', 'Chủ sở hữu lịch hoặc hội thoại đã thay đổi trước khi tóm tắt AI.');
    }

    const actorBeforeAi = await checkActorAndMembershipActive(
      pool,
      userId,
      workspaceMode,
      workspaceId,
    );
    if (!actorBeforeAi.ok) {
      await stop('blocked', actorBeforeAi.reason);
    }

    const aiRecords = toAuthorityRecords(aiScheduleRow);
    const aiPluginLookup = toPluginLookup(deps.pluginRegistry);
    const liveBeforeAi = await verifyApprovedGenericDigestLive({
      db: pool,
      userId,
      schedule: aiRecords.scheduleRecord,
      scheduleConv: aiRecords.scheduleConv,
      plugins: aiPluginLookup,
      bindingResolver,
      expectedScheduleVersion: runScheduleVersion,
      expectedConfigHash: approvedConfigHash,
      expectedCredentialIds,
      signal,
    });
    if (!liveBeforeAi.ok) {
      await stop(preDispatchStatus(liveBeforeAi.code, signal), liveBeforeAi.reason);
    }
    unionInto(
      expectedCredentialIds,
      (liveBeforeAi as Extract<typeof liveBeforeAi, { ok: true }>).expectedCredentialIds,
    );

    // Final short H-13 + 5A locked revalidation after all pre-AI network calls finish.
    // Exits TX and releases DB client completely before calling stop(...) or summarizeWithAi.
    type BeforeAiOutcome = 'ok' | 'blocked' | 'discarded' | 'interrupted' | 'lost_claim';
    class BeforeAiStopError extends Error {
      constructor(
        readonly outcome: Exclude<BeforeAiOutcome, 'ok'>,
        reason: string,
      ) {
        super(reason);
        this.name = 'BeforeAiStopError';
      }
    }

    let beforeAiStopReason = '';
    const checkBeforeAi = async (): Promise<BeforeAiOutcome> => {
      if (signal.aborted) {
        beforeAiStopReason = 'Lượt chạy tổng hợp đã bị hủy trước khi xác minh cuối trước AI.';
        return 'interrupted';
      }
      try {
        await withDigestLockRetry(pool, async (client) => {
          await client.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';");
          const locked = await lockDigestRunWithContext(client, runId, {
            lockRunConv: false,
            afterScheduleLock: async ({ scheduleConv, schedule }) => {
              if (signal.aborted) {
                throw new BeforeAiStopError(
                  'interrupted',
                  'Lượt chạy tổng hợp đã bị hủy trong lúc chờ khóa trước AI.',
                );
              }
              if (schedule.id !== scheduleId) {
                throw new BeforeAiStopError(
                  'discarded',
                  'Lịch tổng hợp của lượt chạy đã thay đổi trước khi tóm tắt AI.',
                );
              }
              if (schedule.user_id !== userId || scheduleConv.user_id !== userId) {
                throw new BeforeAiStopError(
                  'blocked',
                  'Chủ sở hữu lịch hoặc hội thoại đã thay đổi trước khi tóm tắt AI.',
                );
              }
              const recordCheck = verifyApprovedGenericDigestScheduleRecord({
                schedule,
                scheduleConv,
                plugins: aiPluginLookup,
                expectedScheduleVersion: runScheduleVersion,
                expectedConfigHash: approvedConfigHash,
              });
              if (!recordCheck.ok) {
                throw new BeforeAiStopError(
                  recordCheck.code === 'VERSION_MISMATCH' ? 'discarded' : 'blocked',
                  recordCheck.reason,
                );
              }
              const localAuth = await assertGenericDigestLocalAuthorityInTx(client, {
                userId,
                workspaceMode: recordCheck.workspaceMode,
                workspaceId: recordCheck.workspaceId,
                config: recordCheck.config,
                expectedCredentialIds,
                expectedCredentialVersions: preCapturedCredentialVersions!,
                verifyLocalInTx: deps.verifyLocalInTx,
              });
              if (!localAuth.ok) {
                throw new BeforeAiStopError('blocked', localAuth.reason);
              }
              if (signal.aborted) {
                throw new BeforeAiStopError(
                  'interrupted',
                  'Lượt chạy tổng hợp đã bị hủy sau khi xác minh quyền trước AI.',
                );
              }
            },
          });
          if (!locked) {
            throw new BeforeAiStopError(
              'discarded',
              'Lượt chạy tổng hợp không còn tồn tại trước khi tóm tắt AI.',
            );
          }
          if (
            locked.run.status !== 'planning' ||
            locked.run.delivery_started_at != null ||
            locked.run.delivery != null ||
            locked.run.delivery_resolution != null
          ) {
            throw new BeforeAiStopError(
              'lost_claim',
              `Run '${runId}' was already claimed or finalized before AI summarization (status=${locked.run.status}).`,
            );
          }
          if (
            locked.run.schedule_id !== scheduleId ||
            Number(locked.run.schedule_version) !== runScheduleVersion
          ) {
            throw new BeforeAiStopError(
              'discarded',
              'Lịch hoặc phiên bản của lượt chạy đã thay đổi trước khi tóm tắt AI.',
            );
          }
          const lockedEligible = await isScheduleRunStatusEligible(
            client,
            locked.schedule,
            locked.run,
          );
          if (!lockedEligible) {
            throw new BeforeAiStopError(
              'discarded',
              `Lịch không còn đủ điều kiện thực thi ('${locked.schedule.status}') trước khi tóm tắt AI.`,
            );
          }
          if (signal.aborted) {
            throw new BeforeAiStopError(
              'interrupted',
              'Lượt chạy tổng hợp đã bị hủy ngay trước khi hoàn tất xác minh trước AI.',
            );
          }
        });
        return 'ok';
      } catch (err) {
        if (err instanceof BeforeAiStopError) {
          beforeAiStopReason = err.message;
          return err.outcome;
        }
        if (signal.aborted) {
          beforeAiStopReason = 'Lượt chạy tổng hợp đã bị hủy trong lúc xác minh quyền trước AI.';
          return 'interrupted';
        }
        throw err;
      }
    };

    const beforeAiOutcome = await checkBeforeAi();
    if (beforeAiOutcome === 'lost_claim') {
      throw new GenericDigestLostClaimError(runId, beforeAiStopReason);
    }
    if (beforeAiOutcome !== 'ok') {
      await stop(beforeAiOutcome, beforeAiStopReason);
    }
    if (signal.aborted) {
      await stop('interrupted', 'Lượt chạy tổng hợp đã bị hủy ngay trước khi tóm tắt AI.');
    }

    let aiSummary: string;
    try {
      aiSummary = await deps.summarizeWithAi!({
        renderedText: baseReport,
        ...(approvedConfig.focus !== undefined ? { focus: approvedConfig.focus } : {}),
        signal,
      });
    } catch (err) {
      if (signal.aborted) {
        await stop('interrupted', 'Lượt chạy tổng hợp đã bị hủy trong lúc tạo tóm tắt AI.', err);
      }
      await stop('digest_failed', 'Không thể tạo phần tóm tắt AI cho bản tin tổng hợp.', err);
      throw err; // unreachable
    }

    if (signal.aborted) {
      await stop('interrupted', 'Lượt chạy tổng hợp đã bị hủy ngay sau khi tạo tóm tắt AI.');
    }

    const sanitizedSummary =
      typeof aiSummary === 'string' ? capText(sanitizeMultiLine(aiSummary), MAX_AI_SUMMARY_CHARS) : '';
    if (!sanitizedSummary) {
      await stop('digest_failed', 'Phần tóm tắt AI trả về nội dung rỗng.');
    }

    renderedText = applyMaxRenderedChars(
      `Tóm tắt AI:\n${sanitizedSummary}\n\n${baseReport}`,
      maxRenderedChars,
    );
  }

  // Step 5: Pre-delivery recheck + Durable T3 Claim + Single deliver() + T4 Finalize.
  if (signal.aborted) {
    await stop('interrupted', 'Lượt chạy tổng hợp đã bị hủy trước khi xác nhận gửi.');
  }

  const freshBeforeClaim = await reloadScheduleAndConversation(pool, scheduleId);
  if (!freshBeforeClaim) {
    await stop('discarded', 'Lịch tổng hợp không còn tồn tại trước khi gửi.');
  }
  const claimScheduleRow = freshBeforeClaim!;
  const claimEligible = await isScheduleRunStatusEligible(
    pool,
    {
      id: scheduleId,
      status: claimScheduleRow.schedule_status,
      version: Number(claimScheduleRow.schedule_current_version),
      recurrence: claimScheduleRow.recurrence,
      kind: (claimScheduleRow.kind as 'plan' | 'digest' | null) ?? undefined,
    },
    {
      id: row.run_id,
      schedule_version: runScheduleVersion,
      trigger: row.trigger,
    },
  );
  if (!claimEligible) {
    await stop(
      'discarded',
      `Lịch đã đổi trạng thái ('${claimScheduleRow.schedule_status}') hoặc phiên bản trước khi gửi.`,
    );
  }
  if (claimScheduleRow.user_id !== userId || claimScheduleRow.conv_user_id !== userId) {
    await stop('blocked', 'Chủ sở hữu lịch hoặc hội thoại đã thay đổi trước khi gửi.');
  }

  const actorBeforeClaim = await checkActorAndMembershipActive(
    pool,
    userId,
    workspaceMode,
    workspaceId,
  );
  if (!actorBeforeClaim.ok) {
    await stop('blocked', actorBeforeClaim.reason);
  }

  const pinnedCredentialVersions =
    preCapturedCredentialVersions ??
    new Map(
      await snapshotCredentialVersions(
        pool,
        extractGenericDigestCredentialIds(approvedConfig, expectedCredentialIds),
      ),
    );

  const claimRecords = toAuthorityRecords(claimScheduleRow);
  const claimPluginLookup = toPluginLookup(deps.pluginRegistry);
  const liveBeforeClaim = await verifyApprovedGenericDigestLive({
    db: pool,
    userId,
    schedule: claimRecords.scheduleRecord,
    scheduleConv: claimRecords.scheduleConv,
    plugins: claimPluginLookup,
    bindingResolver,
    expectedScheduleVersion: runScheduleVersion,
    expectedConfigHash: approvedConfigHash,
    signal,
  });
  if (!liveBeforeClaim.ok) {
    await stop(preDispatchStatus(liveBeforeClaim.code, signal), liveBeforeClaim.reason);
  }
  unionInto(
    expectedCredentialIds,
    (liveBeforeClaim as Extract<typeof liveBeforeClaim, { ok: true }>).expectedCredentialIds,
  );

  const destPlugin = lookupPluginEntry(claimPluginLookup, approvedConfig.destination.pluginId);
  if (
    !destPlugin ||
    !destPlugin.digestDestination ||
    typeof destPlugin.digestDestination.deliver !== 'function'
  ) {
    await stop(
      'blocked',
      `Dịch vụ đích '${approvedConfig.destination.pluginId}' không còn hỗ trợ gửi bản tin tổng hợp.`,
    );
  }
  const activeDestPlugin = destPlugin!;

  const claim = await claimGenericDigestDispatch({
    pool,
    runId,
    expectedScheduleId: scheduleId,
    expectedScheduleVersion: runScheduleVersion,
    expectedConfigHash: approvedConfigHash,
    plugins: claimPluginLookup,
    expectedCredentialIds,
    expectedCredentialVersions: pinnedCredentialVersions,
    verifyLocalInTx: deps.verifyLocalInTx,
    now,
    signal,
  });

  if (claim.status === 'lost_claim') {
    throw new GenericDigestLostClaimError(runId, claim.reason);
  }
  if (claim.status === 'commit_uncertain') {
    const evidence = getInternalClaimCommitEvidence(claim);
    throw new GenericDigestUncertainDeliveryError(
      runId,
      'commit_uncertain',
      safeUncertainReason('commit_uncertain'),
      undefined,
      {
        stage: 'claim',
        claimResult: claim,
        expectedScheduleId: scheduleId,
        expectedScheduleVersion: runScheduleVersion,
        expectedConfigHash: approvedConfigHash,
        ...(evidence?.expectedDeliveryStartedAt
          ? { expectedDeliveryStartedAt: evidence.expectedDeliveryStartedAt }
          : {}),
      },
    );
  }
  if (claim.status === 'aborted') {
    await stop('interrupted', claim.reason);
  }
  if (claim.status === 'not_eligible') {
    await stop('discarded', claim.reason);
  }
  if (claim.status === 'authority_revoked') {
    await stop('blocked', claim.reason);
  }

  const claimed = claim as Extract<typeof claim, { status: 'claimed' }>;
  const claimedScheduleId = claimed.scheduleId;
  const claimedScheduleVersion = claimed.scheduleVersion;
  const claimedConfigHash = claimed.dispatchedConfigHash;
  const claimedDeliveryStartedAt = claimed.deliveryStartedAt;
  const claimedSnapshot = structuredClone(claimed.dispatchedConfig);
  const initialExpectedCredentialIds = new Set(expectedCredentialIds);

  // Per-run dispatch authority guard invoked by destination adapters immediately
  // before the outbound HTTP write (never serialized, never shared across runs,
  // never calls claimGenericDigestDispatch again, and always releases DB locks before HTTP).
  const assertDispatchAuthority = async (): Promise<void> => {
    signal.throwIfAborted();

    const freshBeforeDispatch = await reloadScheduleAndConversation(pool, claimedScheduleId);
    if (!freshBeforeDispatch) {
      throw new Error('Lịch tổng hợp không còn tồn tại ngay trước khi gửi.');
    }

    const dispatchEligible = await isScheduleRunStatusEligible(
      pool,
      {
        id: claimedScheduleId,
        status: freshBeforeDispatch.schedule_status,
        version: Number(freshBeforeDispatch.schedule_current_version),
        recurrence: freshBeforeDispatch.recurrence,
        kind: (freshBeforeDispatch.kind as 'plan' | 'digest' | null) ?? undefined,
      },
      {
        id: runId,
        schedule_version: claimedScheduleVersion,
        trigger: row.trigger,
      },
    );
    if (!dispatchEligible) {
      throw new Error(
        `Lịch đã đổi trạng thái ('${freshBeforeDispatch.schedule_status}') hoặc phiên bản ngay trước khi gửi.`,
      );
    }

    if (freshBeforeDispatch.user_id !== userId || freshBeforeDispatch.conv_user_id !== userId) {
      throw new Error('Chủ sở hữu lịch hoặc hội thoại đã thay đổi ngay trước khi gửi.');
    }

    const actorBeforeDispatch = await checkActorAndMembershipActive(
      pool,
      userId,
      workspaceMode,
      workspaceId,
    );
    if (!actorBeforeDispatch.ok) {
      throw new Error(actorBeforeDispatch.reason);
    }

    const dispatchRecords = toAuthorityRecords(freshBeforeDispatch);
    const liveBeforeDispatch = await verifyApprovedGenericDigestLive({
      db: pool,
      userId,
      schedule: dispatchRecords.scheduleRecord,
      scheduleConv: dispatchRecords.scheduleConv,
      plugins: claimPluginLookup,
      bindingResolver,
      expectedScheduleVersion: claimedScheduleVersion,
      expectedConfigHash: claimedConfigHash,
      expectedCredentialIds: initialExpectedCredentialIds,
      dispatchedSnapshot: {
        config: claimedSnapshot,
        configHash: claimedConfigHash,
      },
      signal,
    });
    if (!liveBeforeDispatch.ok) {
      throw new Error(liveBeforeDispatch.reason);
    }

    const dispatchCredIds = new Set(initialExpectedCredentialIds);
    unionInto(
      dispatchCredIds,
      (liveBeforeDispatch as Extract<typeof liveBeforeDispatch, { ok: true }>).expectedCredentialIds,
    );

    signal.throwIfAborted();

    const maxAttempts = 3;
    let verifiedInTx = false;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      signal.throwIfAborted();
      const client = await pool.connect();
      let connectionErr: Error | undefined;
      const onError = (err: unknown) => {
        connectionErr = err instanceof Error ? err : new Error(String(err));
      };
      (client as { on?: (ev: string, fn: (err: unknown) => void) => void }).on?.('error', onError);

      let released = false;
      const releaseClient = (err?: Error) => {
        if (released) return;
        released = true;
        (
          client as { removeListener?: (ev: string, fn: (err: unknown) => void) => void }
        ).removeListener?.('error', onError);
        client.release(err);
      };

      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';");

        const locked = await lockDigestRunWithContext(client, runId, {
          lockRunConv: false,
          afterScheduleLock: async ({ scheduleConv, schedule }) => {
            signal.throwIfAborted();
            if (
              schedule.id !== claimedScheduleId ||
              schedule.user_id !== userId ||
              scheduleConv.user_id !== userId
            ) {
              throw new Error('Chủ sở hữu hoặc lịch tổng hợp đã thay đổi ngay trước khi gửi.');
            }
            const recordCheck = verifyApprovedGenericDigestScheduleRecord({
              schedule,
              scheduleConv,
              plugins: claimPluginLookup,
              expectedScheduleVersion: claimedScheduleVersion,
              expectedConfigHash: claimedConfigHash,
              dispatchedSnapshot: {
                config: claimedSnapshot,
                configHash: claimedConfigHash,
              },
            });
            if (!recordCheck.ok) {
              throw new Error(recordCheck.reason);
            }
            const localAuth = await assertGenericDigestLocalAuthorityInTx(client, {
              userId,
              workspaceMode: recordCheck.workspaceMode,
              workspaceId: recordCheck.workspaceId,
              config: recordCheck.config,
              expectedCredentialIds: dispatchCredIds,
              expectedCredentialVersions: pinnedCredentialVersions,
              verifyLocalInTx: deps.verifyLocalInTx,
            });
            if (!localAuth.ok) {
              throw new Error(localAuth.reason);
            }
          },
        });

        if (!locked) {
          throw new Error('Lượt chạy tổng hợp không còn tồn tại ngay trước khi gửi.');
        }
        if (
          locked.run.status !== 'planning' ||
          locked.run.delivery_resolution != null ||
          locked.run.schedule_id !== claimedScheduleId ||
          Number(locked.run.schedule_version) !== claimedScheduleVersion
        ) {
          throw new Error('Trạng thái lượt chạy tổng hợp đã thay đổi ngay trước khi gửi.');
        }

        const snapRes = await client.query<{
          marker_matches: boolean;
          dispatched_config: unknown;
          dispatched_config_hash: string | null;
        }>(
          `SELECT (delivery_started_at = $2::timestamptz) AS marker_matches,
                  dispatched_config,
                  dispatched_config_hash
             FROM schedule_runs
            WHERE id = $1`,
          [runId, claimedDeliveryStartedAt],
        );
        const snapRow = snapRes.rows[0];
        if (!snapRow || !snapRow.marker_matches || snapRow.dispatched_config_hash !== claimedConfigHash) {
          throw new Error('Mốc claim hoặc bản chụp cấu hình đã thay đổi ngay trước khi gửi.');
        }

        const snapRecordCheck = verifyApprovedGenericDigestScheduleRecord({
          schedule: locked.schedule,
          scheduleConv: locked.scheduleConv,
          plugins: claimPluginLookup,
          expectedScheduleVersion: claimedScheduleVersion,
          expectedConfigHash: claimedConfigHash,
          dispatchedSnapshot: {
            config: snapRow.dispatched_config,
            configHash: snapRow.dispatched_config_hash,
          },
        });
        if (!snapRecordCheck.ok) {
          throw new Error(snapRecordCheck.reason);
        }

        const lockedEligible = await isScheduleRunStatusEligible(client, locked.schedule, locked.run);
        if (!lockedEligible) {
          throw new Error('Lịch không còn đủ điều kiện thực thi ngay trước khi gửi.');
        }

        await client.query('COMMIT');
        releaseClient(connectionErr);
        verifiedInTx = true;
        break;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch (rbErr) {
          if (!connectionErr) {
            connectionErr = rbErr instanceof Error ? rbErr : new Error(String(rbErr));
          }
        }
        releaseClient(connectionErr);
        if (err instanceof DigestLockLinkageChangedError && attempt < maxAttempts) {
          continue;
        }
        throw err;
      } finally {
        releaseClient(connectionErr);
      }
    }

    if (!verifiedInTx) {
      throw new Error('Không thể xác minh trạng thái lượt chạy tổng hợp ngay trước khi gửi.');
    }

    signal.throwIfAborted();
  };

  // Durable dispatch marker is committed and DB TX is closed.
  // If signal aborted concurrently with claim commit, NEVER clear the marker and NEVER call deliver().
  if (signal.aborted) {
    const markRes = await markGenericDigestNeedsAttention({
      pool,
      runId,
      expectedScheduleId: claimed.scheduleId,
      expectedScheduleVersion: claimed.scheduleVersion,
      expectedDispatchedConfigHash: claimed.dispatchedConfigHash,
      expectedDeliveryStartedAt: claimed.deliveryStartedAt,
      reason: 'aborted_after_dispatch',
      now,
    });
    const finalReasonCode: GenericDigestUnknownReasonCode =
      markRes.status === 'commit_uncertain' ? 'commit_uncertain' : 'aborted_after_dispatch';
    throw new GenericDigestUncertainDeliveryError(
      runId,
      finalReasonCode,
      safeUncertainReason(finalReasonCode),
      undefined,
      markRes.status === 'commit_uncertain'
        ? { stage: 'needs_attention', committedState: markRes.committedState }
        : undefined,
    );
  }

  // Call deliver() strictly ONCE. Pass a separate clone so a destination
  // cannot mutate the closure's snapshot reference.
  let rawReceipt: DeliveryReceipt;
  try {
    rawReceipt = await activeDestPlugin.digestDestination!.deliver({
      userId,
      workspaceMode,
      workspaceId,
      config: structuredClone(claimedSnapshot),
      renderedText,
      sourceResults,
      signal,
      assertDispatchAuthority,
    });
  } catch (err) {
    const reasonCode: GenericDigestUnknownReasonCode = signal.aborted
      ? isTimeoutError(signal.reason)
        ? 'timeout'
        : 'aborted_after_dispatch'
      : isTimeoutError(err)
        ? 'timeout'
        : 'provider_uncertain';
    const markRes = await markGenericDigestNeedsAttention({
      pool,
      runId,
      expectedScheduleId: claimed.scheduleId,
      expectedScheduleVersion: claimed.scheduleVersion,
      expectedDispatchedConfigHash: claimed.dispatchedConfigHash,
      expectedDeliveryStartedAt: claimed.deliveryStartedAt,
      reason: reasonCode,
      now,
    });
    const finalReasonCode = markRes.status === 'commit_uncertain' ? 'commit_uncertain' : reasonCode;
    throw new GenericDigestUncertainDeliveryError(
      runId,
      finalReasonCode,
      safeUncertainReason(finalReasonCode),
      err,
      markRes.status === 'commit_uncertain'
        ? { stage: 'needs_attention', committedState: markRes.committedState }
        : undefined,
    );
  }

  // Validate receipt FIRST: if provider already returned a valid receipt even as signal aborted,
  // persist digest_sent rather than falsely marking needs_attention.
  const validated = validateDeliveryReceipt(rawReceipt);
  if (!validated.ok) {
    const invalidReasonCode: GenericDigestUnknownReasonCode = signal.aborted
      ? 'aborted_after_dispatch'
      : 'invalid_receipt';
    const markRes = await markGenericDigestNeedsAttention({
      pool,
      runId,
      expectedScheduleId: claimed.scheduleId,
      expectedScheduleVersion: claimed.scheduleVersion,
      expectedDispatchedConfigHash: claimed.dispatchedConfigHash,
      expectedDeliveryStartedAt: claimed.deliveryStartedAt,
      reason: invalidReasonCode,
      now,
    });
    const finalReasonCode: GenericDigestUnknownReasonCode =
      markRes.status === 'commit_uncertain' ? 'commit_uncertain' : invalidReasonCode;
    throw new GenericDigestUncertainDeliveryError(
      runId,
      finalReasonCode,
      safeUncertainReason(finalReasonCode),
      undefined,
      markRes.status === 'commit_uncertain'
        ? { stage: 'needs_attention', committedState: markRes.committedState }
        : undefined,
    );
  }

  const completion = await completeGenericDigestDelivery({
    pool,
    runId,
    expectedScheduleId: claimed.scheduleId,
    expectedScheduleVersion: claimed.scheduleVersion,
    expectedDispatchedConfigHash: claimed.dispatchedConfigHash,
    expectedDeliveryStartedAt: claimed.deliveryStartedAt,
    receipt: {
      externalId: validated.externalId,
      ...(validated.permalink ? { permalink: validated.permalink } : {}),
    },
    now,
  });

  if (completion.status === 'completed') {
    return {
      externalId: validated.externalId,
      ...(validated.permalink ? { permalink: validated.permalink } : {}),
    };
  }
  if (completion.status === 'commit_uncertain') {
    throw new GenericDigestUncertainDeliveryError(
      runId,
      'commit_uncertain',
      safeUncertainReason('commit_uncertain'),
      undefined,
      { stage: 'complete_delivery', committedState: completion.committedState },
    );
  }
  if (completion.status === 'stale_run') {
    throw new GenericDigestLostClaimError(runId, completion.reason);
  }

  // completion.status === 'invalid_receipt'
  const markRes = await markGenericDigestNeedsAttention({
    pool,
    runId,
    expectedScheduleId: claimed.scheduleId,
    expectedScheduleVersion: claimed.scheduleVersion,
    expectedDispatchedConfigHash: claimed.dispatchedConfigHash,
    expectedDeliveryStartedAt: claimed.deliveryStartedAt,
    reason: 'invalid_receipt',
    now,
  });
  const finalReasonCode: GenericDigestUnknownReasonCode =
    markRes.status === 'commit_uncertain' ? 'commit_uncertain' : 'invalid_receipt';
  throw new GenericDigestUncertainDeliveryError(
    runId,
    finalReasonCode,
    safeUncertainReason(finalReasonCode),
    undefined,
    markRes.status === 'commit_uncertain'
      ? { stage: 'needs_attention', committedState: markRes.committedState }
      : undefined,
  );
}

export function createGenericDigestRunner(deps: GenericDigestRunnerDeps): {
  runGenericDigest(runId: string, signal: AbortSignal): Promise<DeliveryReceipt>;
} {
  return {
    runGenericDigest(runId: string, signal: AbortSignal): Promise<DeliveryReceipt> {
      return runGenericDigest(runId, signal, deps);
    },
  };
}
