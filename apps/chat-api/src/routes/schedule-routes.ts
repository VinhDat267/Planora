import { Router, type Request, type Response } from 'express';
import type pg from 'pg';
import {
  ScheduleBadRequest,
  ScheduleConflict,
  ScheduleNotFound,
  validateDigestPreviewFocus,
  type ScheduleChange,
  type ScheduleService,
} from '../services/schedules/schedule-service.js';
import { HEX_SHA256_RE } from '../services/schedules/generic-digest-candidate.js';
import { assertConversationAccessWithFallback, ConversationAccessDeniedError } from '../services/conversation-access.js';
import type { ConversationRepo } from '../db/repositories/conversation-repo.js';

const FORBIDDEN_CONFIRM_FIELDS = [
  'config',
  'digestConfig',
  'digest_config',
  'sources',
  'destination',
  'configHash',
] as const;

const ALLOWED_REFRESH_PREVIEW_FIELDS = new Set([
  'expectedConfigHash',
  'includeAiSummary',
  'focus',
]);

export interface ScheduleRoutesOptions {
  service: ScheduleService;
  clock?: () => Date;
  /** Sends an SSE event to a conversation; called only after the change committed. */
  emit?: (convId: string, event: string, payload: unknown) => unknown;
  pool?: pg.Pool;
  convRepo?: Pick<ConversationRepo, 'getConversation'>;
}

/** The paths below /api that belong to these routes. */
export function isSchedulePath(path: string): boolean {
  return /^\/(schedules|schedule-runs)(\/|$)/.test(path) || /^\/conversations\/[^/]+\/schedule-proposals\//.test(path);
}

/** Mounted at /api behind the auth middleware, only when SCHEDULES_ENABLED is on and PostgreSQL is available. */
export function createScheduleRoutes(options: ScheduleRoutesOptions): Router {
  const router = Router();
  const { service } = options;
  const now = () => options.clock?.() ?? new Date();
  const pool = options.pool ?? (options.convRepo as any)?.getPool?.() ?? (service as any)?.pool;
  const convRepo = options.convRepo ?? (service as any)?.convRepo;

  const handle = (work: (req: Request, res: Response, userId: string) => Promise<void>) => async (req: Request, res: Response) => {
    const userId = (req as any).user?.id;
    if (!userId) { res.status(401).json({ error: 'Unauthorized' }); return; }
    try {
      await work(req, res, userId);
    } catch (error) {
      if (error instanceof ConversationAccessDeniedError) {
        res.status(error.status).json({ error: { code: error.code, message: error.message }, code: error.code });
      } else if (error instanceof ScheduleBadRequest) {
        res.status(400).json({ error: { code: error.code, message: error.message }, code: error.code });
      } else if (error instanceof ScheduleConflict) {
        res.status(409).json({ error: { code: error.code, message: error.message }, code: error.code });
      } else if (error instanceof ScheduleNotFound) {
        res.status(404).json({ error: { code: 'NOT_FOUND', message: error.message }, code: 'NOT_FOUND' });
      } else {
        console.error('[schedules] request failed:', error instanceof Error ? error.message : error);
        res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Máy chủ gặp lỗi khi xử lý lịch.' }, code: 'SERVER_ERROR' });
      }
    }
  };

  const announce = async (change: ScheduleChange) => {
    if (!change.state) return;
    try {
      await options.emit?.(change.convId, 'schedule_updated', change.sourceBound ? {conversationId:change.convId,reload:true} : { conversationId: change.convId, messageId: change.state.messageId, ...change.state.metadata });
    } catch (error) {
      console.error('[schedules] could not announce a change:', error instanceof Error ? error.message : error);
    }
  };

  router.get('/schedules', handle(async (req, res, userId) => {
    const scope = req.workspace ? { workspaceMode: req.workspace.mode, workspaceId: req.workspace.workspaceId } : undefined;
    res.json({ schedules: await service.list(userId, now(), scope) });
  }));

  router.get('/schedules/pending-count', handle(async (req, res, userId) => {
    const scope = req.workspace ? { workspaceMode: req.workspace.mode, workspaceId: req.workspace.workspaceId } : undefined;
    res.json({ count: await service.pendingCount(userId, now(), scope) });
  }));

  router.get('/schedules/:id/runs', handle(async (req, res, userId) => {
    const scope = req.workspace ? { workspaceMode: req.workspace.mode, workspaceId: req.workspace.workspaceId } : undefined;
    const raw = req.query.limit;
    const limit = typeof raw === 'string' && /^\d+$/.test(raw) ? Math.min(50, Math.max(1, Number(raw))) : 20;
    res.json({ runs: await service.listRuns(userId, String(req.params.id), limit, now(), scope) });
  }));

  router.post('/conversations/:convId/schedule-proposals/:messageId/confirm', handle(async (req, res, userId) => {
    const convId = String(req.params.convId);
    if (pool || convRepo) {
      await assertConversationAccessWithFallback(
        { pool, convRepo: convRepo as any },
        convId,
        userId,
        {
          legacyNonOwnerStatus: 404,
          expectedWorkspaceId: req.workspace?.workspaceId ?? null,
          expectedWorkspaceMode: req.workspace?.mode,
        }
      );
    }
    const rawMode = req.body?.approvalMode;
    if (rawMode !== undefined && rawMode !== 'manual' && rawMode !== 'auto_digest') {
      res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Chế độ xác nhận lịch không hợp lệ.' } });
      return;
    }
    const rawIncludeAiSummary = req.body?.includeAiSummary;
    if (rawIncludeAiSummary !== undefined && typeof rawIncludeAiSummary !== 'boolean') {
      res.status(400).json({
        error: { code: 'BAD_REQUEST', message: 'Tuỳ chọn tóm tắt AI (includeAiSummary) phải là kiểu boolean.' },
        code: 'BAD_REQUEST',
      });
      return;
    }
    if (req.body && typeof req.body === 'object') {
      for (const field of FORBIDDEN_CONFIRM_FIELDS) {
        if (Object.hasOwn(req.body, field)) {
          res.status(400).json({
            error: { code: 'BAD_REQUEST', message: `Không chấp nhận trường '${field}' trong yêu cầu xác nhận lịch.` },
            code: 'BAD_REQUEST',
          });
          return;
        }
      }
    }
    const rawExpectedConfigHash = req.body?.expectedConfigHash;
    if (
      rawExpectedConfigHash !== undefined &&
      (typeof rawExpectedConfigHash !== 'string' || !HEX_SHA256_RE.test(rawExpectedConfigHash))
    ) {
      res.status(400).json({
        error: {
          code: 'INVALID_CONFIG_HASH',
          message: 'Mã băm cấu hình (expectedConfigHash) phải là chuỗi SHA-256 hex 64 ký tự chữ thường.',
        },
        code: 'INVALID_CONFIG_HASH',
      });
      return;
    }
    const scope = req.workspace ? { workspaceMode: req.workspace.mode, workspaceId: req.workspace.workspaceId } : undefined;
    const change = await service.confirmProposal({
      userId,
      convId,
      messageId: String(req.params.messageId),
      now: now(),
      clock: now,
      scope,
      ...(rawMode ? { approvalMode: rawMode } : {}),
      ...(typeof rawIncludeAiSummary === 'boolean' ? { includeAiSummary: rawIncludeAiSummary } : {}),
      ...(typeof rawExpectedConfigHash === 'string' ? { expectedConfigHash: rawExpectedConfigHash } : {}),
    });
    await announce(change);
    res.json({ schedule: change.schedule });
  }));

  router.post('/conversations/:convId/schedule-proposals/:messageId/refresh-preview', handle(async (req, res, userId) => {
    const convId = String(req.params.convId);
    if (pool || convRepo) {
      await assertConversationAccessWithFallback(
        { pool, convRepo: convRepo as any },
        convId,
        userId,
        {
          legacyNonOwnerStatus: 404,
          expectedWorkspaceId: req.workspace?.workspaceId ?? null,
          expectedWorkspaceMode: req.workspace?.mode,
        }
      );
    }
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      res.status(400).json({
        error: { code: 'BAD_REQUEST', message: 'Nội dung yêu cầu làm mới bản xem trước không hợp lệ.' },
        code: 'BAD_REQUEST',
      });
      return;
    }
    for (const key of Object.getOwnPropertyNames(req.body)) {
      if (!ALLOWED_REFRESH_PREVIEW_FIELDS.has(key)) {
        res.status(400).json({
          error: { code: 'BAD_REQUEST', message: `Không chấp nhận trường '${key}' trong yêu cầu làm mới bản xem trước.` },
          code: 'BAD_REQUEST',
        });
        return;
      }
    }
    const rawExpectedConfigHash = req.body.expectedConfigHash;
    if (typeof rawExpectedConfigHash !== 'string' || !HEX_SHA256_RE.test(rawExpectedConfigHash)) {
      res.status(400).json({
        error: {
          code: 'INVALID_CONFIG_HASH',
          message: 'Mã băm cấu hình (expectedConfigHash) phải là chuỗi SHA-256 hex 64 ký tự chữ thường.',
        },
        code: 'INVALID_CONFIG_HASH',
      });
      return;
    }
    const rawIncludeAiSummary = req.body.includeAiSummary;
    if (typeof rawIncludeAiSummary !== 'boolean') {
      res.status(400).json({
        error: { code: 'BAD_REQUEST', message: 'Tuỳ chọn tóm tắt AI (includeAiSummary) phải là kiểu boolean.' },
        code: 'BAD_REQUEST',
      });
      return;
    }
    const hasFocus = Object.hasOwn(req.body, 'focus') && req.body.focus !== undefined;
    const rawFocus = hasFocus ? req.body.focus : undefined;
    if (hasFocus) {
      const focusError = validateDigestPreviewFocus(rawFocus);
      if (focusError) {
        res.status(400).json({
          error: { code: 'BAD_REQUEST', message: focusError },
          code: 'BAD_REQUEST',
        });
        return;
      }
    }
    const scope = req.workspace ? { workspaceMode: req.workspace.mode, workspaceId: req.workspace.workspaceId } : undefined;
    const refreshed = await service.refreshGenericDigestPreview({
      userId,
      convId,
      messageId: String(req.params.messageId),
      expectedConfigHash: rawExpectedConfigHash,
      includeAiSummary: rawIncludeAiSummary,
      ...(typeof rawFocus === 'string' ? { focus: rawFocus } : {}),
      now: now(),
      clock: now,
      scope,
    });
    res.json(refreshed);
  }));

  for (const action of ['pause', 'resume', 'cancel'] as const) {
    router.post(`/schedules/:id/${action}`, handle(async (req, res, userId) => {
      const version = req.body?.version;
      if (!Number.isInteger(version)) {
        res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Thiếu phiên bản của lịch.' }, code: 'BAD_REQUEST' });
        return;
      }
      const scope = req.workspace ? { workspaceMode: req.workspace.mode, workspaceId: req.workspace.workspaceId } : undefined;
      const change = await service.setStatus({ userId, scheduleId: String(req.params.id), action, version, now: now(), scope });
      await announce(change);
      res.json({ schedule: change.schedule });
    }));
  }

  router.post('/schedules/:id/status', handle(async (req, res, userId) => {
    const action = req.body?.action;
    if (action !== 'pause' && action !== 'resume' && action !== 'cancel') {
      res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Hành động cập nhật trạng thái lịch không hợp lệ.' }, code: 'BAD_REQUEST' });
      return;
    }
    const version = req.body?.version;
    if (!Number.isInteger(version)) {
      res.status(400).json({ error: { code: 'BAD_REQUEST', message: 'Thiếu phiên bản của lịch.' }, code: 'BAD_REQUEST' });
      return;
    }
    const scope = req.workspace ? { workspaceMode: req.workspace.mode, workspaceId: req.workspace.workspaceId } : undefined;
    const change = await service.setStatus({ userId, scheduleId: String(req.params.id), action, version, now: now(), scope });
    await announce(change);
    res.json({ schedule: change.schedule });
  }));

  router.post('/schedules/:id/reauthorize-preview', handle(async (req, res, userId) => {
    const rawIncludeAiSummary = req.body?.includeAiSummary;
    if (rawIncludeAiSummary !== undefined && typeof rawIncludeAiSummary !== 'boolean') {
      res.status(400).json({
        error: { code: 'BAD_REQUEST', message: 'Tuỳ chọn tóm tắt AI (includeAiSummary) phải là kiểu boolean.' },
        code: 'BAD_REQUEST',
      });
      return;
    }
    const rawFocus = req.body?.focus;
    if (rawFocus !== undefined && typeof rawFocus !== 'string') {
      res.status(400).json({
        error: { code: 'BAD_REQUEST', message: 'Tuỳ chọn trọng tâm (focus) phải là kiểu chuỗi.' },
        code: 'BAD_REQUEST',
      });
      return;
    }
    const scope = req.workspace ? { workspaceMode: req.workspace.mode, workspaceId: req.workspace.workspaceId } : undefined;
    const preview = await service.createReauthorizePreview({
      userId,
      scheduleId: String(req.params.id),
      now: now(),
      clock: now,
      scope,
      ...(typeof rawIncludeAiSummary === 'boolean' ? { includeAiSummary: rawIncludeAiSummary } : {}),
      ...(typeof rawFocus === 'string' ? { focus: rawFocus } : {}),
    });
    res.json(preview);
  }));

  router.post('/schedules/:id/run-now', handle(async (req, res, userId) => {
    const scope = req.workspace ? { workspaceMode: req.workspace.mode, workspaceId: req.workspace.workspaceId } : undefined;
    res.status(201).json({ run: await service.startRun({ userId, scheduleId: String(req.params.id), trigger: 'manual', now: now(), scope }) });
  }));

  router.post('/schedule-runs/:id/replan', handle(async (req, res, userId) => {
    const scope = req.workspace ? { workspaceMode: req.workspace.mode, workspaceId: req.workspace.workspaceId } : undefined;
    res.status(201).json({ run: await service.startRun({ userId, runId: String(req.params.id), trigger: 'replan', now: now(), scope }) });
  }));

  router.post('/schedule-runs/:id/resolve-delivery', handle(async (req, res, userId) => {
    const scope = req.workspace ? { workspaceMode: req.workspace.mode, workspaceId: req.workspace.workspaceId } : undefined;
    const result = await service.resolveRunDelivery({
      userId,
      runId: String(req.params.id),
      resolution: req.body?.resolution,
      confirmDuplicateRisk: req.body?.confirmDuplicateRisk,
      now: now(),
      scope,
    });
    res.json(result);
  }));

  return router;
}
