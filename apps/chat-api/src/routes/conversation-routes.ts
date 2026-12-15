import { Router, type Request, type Response } from 'express';
import type pg from 'pg';
import {
  ConversationRepo,
  ConversationAccessError,
  type ConversationScope,
} from '../db/repositories/conversation-repo.js';
import type { MessageRepo } from '../db/repositories/message-repo.js';
import type { PlanRepo } from '../db/repositories/plan-repo.js';
import type { ChatService } from '../services/chat-service.js';
import type { JiraHistorySanitizer } from '../services/jira/jira-history-sanitizer.js';
import type { SSEManager } from '../sse/sse-manager.js';
import { validateJiraApprovalBinding } from '../services/jira/jira-approval-guard.js';
import { ConversationDeleteConflictError, HistoryValidationError, validateConversationTitle } from '../db/repositories/conversation-history.js';
import {
  assertConversationAccessWithFallback,
  ConversationAccessDeniedError,
} from '../services/conversation-access.js';

export interface ConversationRoutesOptions {
  convRepo: ConversationRepo;
  msgRepo: MessageRepo;
  chatService: ChatService;
  planRepo?: PlanRepo;
  pool?: pg.Pool;
  enableWorkspaceConversations?: boolean;
  jiraHistorySanitizer?: JiraHistorySanitizer;
  sseManager?: SSEManager;
}

export function createConversationRoutes(options: ConversationRoutesOptions): Router {
  const router = Router();
  const { convRepo, msgRepo, chatService, planRepo, enableWorkspaceConversations } = options;
  const pool = options.pool ?? convRepo.getPool?.();
  if (chatService.hasSlackReads?.()) {
    router.post('/:id/slack-read-plans', async (req: Request, res: Response) => {
      try {
        const userId = (req as any).user?.id;
        const conversationId = req.params.id as string;
        if (!userId) {
          res.status(401).json({ error: 'Unauthorized' });
          return;
        }
        try {
          await assertConversationAccessWithFallback(
            { pool, convRepo },
            conversationId,
            userId,
            {
              legacyNonOwnerStatus: 404,
              expectedWorkspaceId: req.workspace?.workspaceId ?? null,
              expectedWorkspaceMode: req.workspace?.mode,
            },
          );
        } catch (err: any) {
          if (err instanceof ConversationAccessDeniedError) {
            res.status(err.status).json({ error: err.message });
            return;
          }
          throw err;
        }
        const body = req.body;
        if (
          !body ||
          Object.keys(body).some((k) => !['content', 'connectionId', 'tempId'].includes(k)) ||
          typeof body.content !== 'string' ||
          !body.content.trim() ||
          body.content.length > 4000 ||
          typeof body.connectionId !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.connectionId) ||
          (body.tempId !== undefined && (typeof body.tempId !== 'string' || body.tempId.length > 128))
        ) {
          res.status(400).json({ error: 'Yêu cầu đọc Slack không hợp lệ.' });
          return;
        }
        const result = await chatService.handleSlackReadProposal({
          conversationId,
          userId,
          content: body.content.trim(),
          connectionId: body.connectionId,
          ...(body.tempId ? { requestId: body.tempId } : {}),
        });
        res.status(202).json(result);
      } catch {
        res.status(503).json({ error: 'Không lập được yêu cầu đọc Slack. Hãy thử lại.' });
      }
    });
  }
  if (chatService.hasSlackWrites?.()) {
    router.post('/:id/slack-write-plans', async (req: Request, res: Response) => {
      try {
        const userId = (req as any).user?.id;
        const conversationId = req.params.id as string;
        if (!userId) {
          res.status(401).json({ error: 'Unauthorized' });
          return;
        }
        try {
          await assertConversationAccessWithFallback(
            { pool, convRepo },
            conversationId,
            userId,
            {
              legacyNonOwnerStatus: 404,
              expectedWorkspaceId: req.workspace?.workspaceId ?? null,
              expectedWorkspaceMode: req.workspace?.mode,
            },
          );
        } catch (err: any) {
          if (err instanceof ConversationAccessDeniedError) {
            res.status(err.status).json({ error: err.message });
            return;
          }
          throw err;
        }
        const body = req.body;
        if (
          !body ||
          Object.keys(body).some((k) => !['content', 'connectionId', 'channel', 'tempId'].includes(k)) ||
          typeof body.content !== 'string' ||
          !body.content.trim() ||
          body.content.length > 4000 ||
          typeof body.channel !== 'string' ||
          !/^([CG][A-Za-z0-9_-]{1,63})$/.test(body.channel) ||
          typeof body.connectionId !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.connectionId) ||
          (body.tempId !== undefined && (typeof body.tempId !== 'string' || body.tempId.length > 128))
        ) {
          res.status(400).json({ error: 'Yêu cầu đọc Slack không hợp lệ.' });
          return;
        }
        const result = await chatService.handleSlackWriteProposal({
          conversationId,
          userId,
          content: body.content,
          channel: body.channel,
          connectionId: body.connectionId,
          ...(body.tempId ? { requestId: body.tempId } : {}),
        });
        res.status(202).json(result);
      } catch {
        res.status(503).json({ error: 'Không lập được yêu cầu gửi Slack. Hãy thử lại.' });
      }
    });
  }

  // POST /api/conversations
  router.post('/', async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const headerMode = req.workspace?.mode ?? 'legacy';
      const headerWsId = req.workspace?.workspaceId ?? null;

      // Validate optional title: permit string or omitted/null-as-untitled; reject all other types with 400
      const rawTitle = req.body?.title;
      if (rawTitle !== undefined && rawTitle !== null && typeof rawTitle !== 'string') {
        res.status(400).json({ error: 'Invalid title: must be a string' });
        return;
      }
      const title: string | undefined = typeof rawTitle === 'string' ? rawTitle : undefined;

      // Validate body jiraContext
      const rawJiraContext = req.body?.jiraContext;
      if (rawJiraContext !== undefined && typeof rawJiraContext !== 'boolean') {
        res.status(400).json({ error: 'Invalid jiraContext: must be a boolean' });
        return;
      }
      const jiraContext = Boolean(rawJiraContext);

      // Validate body workspaceId: old body workspace cannot invent scope or override header
      const bodyWsId = req.body?.workspaceId;
      if (bodyWsId !== undefined && bodyWsId !== null) {
        if (headerMode !== 'organization' || bodyWsId !== headerWsId) {
          res.status(400).json({ error: 'workspaceId in body cannot mismatch or override workspace header' });
          return;
        }
      }

      // Jira opt-in requires organization mode
      if (jiraContext) {
        if (headerMode !== 'organization' || !headerWsId) {
          res.status(400).json({ error: 'jiraContext is only supported in an organization workspace' });
          return;
        }

        if (!enableWorkspaceConversations) {
          res.status(503).json({
            code: 'WORKSPACE_CONVERSATIONS_UNAVAILABLE',
            error: 'Workspace conversation creation is disabled until model and execution isolation guards are active.',
          });
          return;
        }

        if (!pool && !convRepo.getPool?.()) {
          res.status(503).json({
            code: 'WORKSPACE_CONVERSATIONS_UNAVAILABLE',
            error: 'Workspace conversation authority is unavailable.',
          });
          return;
        }
      }

      const scope: ConversationScope = {
        workspaceMode: headerMode,
        workspaceId: headerWsId,
        jiraContext,
      };

      try {
        const conversation = await convRepo.createConversation(userId, title, scope);
        res.status(201).json({ conversation });
      } catch (err: any) {
        if (
          err instanceof ConversationAccessError ||
          err?.code === 'WORKSPACE_NOT_FOUND' ||
          err?.code === 'WORKSPACE_MEMBERSHIP_REQUIRED' ||
          err?.code === 'INVALID_WORKSPACE_SCOPE' ||
          err?.status === 404
        ) {
          res.status(404).json({ error: err.message || 'Workspace not found or membership revoked' });
          return;
        }
        throw err;
      }
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to create conversation' });
    }
  });

  // GET /api/conversations
  router.get('/', async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const { limit, cursor, search } = req.query;
      if ([limit, cursor, search].some((value) => value !== undefined && typeof value !== 'string')) {
        throw new HistoryValidationError('Tham số lịch sử không hợp lệ.');
      }
      const scope: ConversationScope = {
        workspaceMode: req.workspace?.mode,
        workspaceId: req.workspace?.workspaceId,
      };
      const page = await convRepo.listConversationPage(
        userId,
        {
          ...(limit !== undefined ? { limit: Number(limit) } : {}),
          ...(cursor !== undefined ? { cursor: cursor as string } : {}),
          ...(search !== undefined ? { search: search as string } : {}),
        },
        scope
      );
      res.status(200).json(page);
    } catch (err: any) {
      res
        .status(err instanceof HistoryValidationError ? 400 : 500)
        .json({ error: err instanceof HistoryValidationError ? err.message : 'Không tải được lịch sử hội thoại.' });
    }
  });

  // Việc đang chờ người dùng trong không gian hiện tại (trang chủ). Chỉ đọc; đặt trước '/:id'.
  router.get('/attention', async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const { limit } = req.query;
      if (limit !== undefined && (typeof limit !== 'string' || !/^\d{1,2}$/.test(limit))) {
        res.status(400).json({ error: 'Tham số không hợp lệ.' });
        return;
      }
      const scope: ConversationScope = {
        workspaceMode: req.workspace?.mode,
        workspaceId: req.workspace?.workspaceId,
      };
      res.status(200).json(await convRepo.listAttention(userId, scope, limit === undefined ? undefined : Number(limit)));
    } catch {
      res.status(500).json({ error: 'Không tải được việc đang chờ.' });
    }
  });

  // GET /api/conversations/:id/plans/active
  router.get('/:id/plans/active', async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const conversationId = req.params.id as string;
      try {
        await assertConversationAccessWithFallback(
          { pool, convRepo },
          conversationId,
          userId,
          {
            legacyNonOwnerStatus: 403,
            expectedWorkspaceId: req.workspace?.workspaceId ?? null,
            expectedWorkspaceMode: req.workspace?.mode,
          }
        );
      } catch (err: any) {
        if (err instanceof ConversationAccessDeniedError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        throw err;
      }

      if (!planRepo) {
        res.status(500).json({ error: 'Plan repository not configured' });
        return;
      }
      const planRow = await planRepo.getPendingPlan(conversationId);
      if (!planRow) {
        res.status(404).json({ error: 'No active pending plan found' });
        return;
      }
      const parsed =
        typeof planRow.plan_json === 'string'
          ? JSON.parse(planRow.plan_json)
          : planRow.plan_json;
      if (parsed?.connections?.myjira && pool) {
        const jiraCheck = await validateJiraApprovalBinding(pool, parsed.connections.myjira);
        if (!jiraCheck.valid) {
          res.status(404).json({ error: 'No active pending plan found' });
          return;
        }
      }
      res.status(200).json({
        id: planRow.id,
        convId: planRow.conv_id,
        status: planRow.status,
        ...parsed,
        planHash: planRow.plan_hash,
        resourceLabels: planRow.resource_labels ?? {},
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to fetch active plan' });
    }
  });

  // GET /api/conversations/:id/messages/latest
  router.get('/:id/messages/latest', async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const conversationId = req.params.id as string;
      let conversation: any;
      try {
        conversation = await assertConversationAccessWithFallback(
          { pool, convRepo },
          conversationId,
          userId,
          {
            legacyNonOwnerStatus: 403,
            expectedWorkspaceId: req.workspace?.workspaceId ?? null,
            expectedWorkspaceMode: req.workspace?.mode,
          }
        );
      } catch (err: any) {
        if (err instanceof ConversationAccessDeniedError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        throw err;
      }

      const messages = await msgRepo.listMessages(conversationId);
      if (!messages || messages.length === 0) {
        res.status(404).json({ error: 'No messages found in conversation' });
        return;
      }
      const rawLatest = messages[messages.length - 1];
      const latest = conversation?.jira_context && rawLatest
        ? options.jiraHistorySanitizer
          ? await options.jiraHistorySanitizer.sanitizeMessage(userId, rawLatest, conversation.workspace_id ?? undefined)
          : rawLatest.role === 'user' ? rawLatest : {
              ...rawLatest,
              content: '[Nội dung Jira đã bị ẩn do quyền truy cập không khả dụng]',
              metadata: { masked: true, maskReason: 'provider_unavailable' },
            }
        : rawLatest;
      res.status(200).json(latest);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to fetch latest message' });
    }
  });

  // GET /api/conversations/:id
  router.get('/:id', async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const conversationId = req.params.id as string;
      let conversation: any;
      try {
        conversation = await assertConversationAccessWithFallback(
          { pool, convRepo },
          conversationId,
          userId,
          {
            legacyNonOwnerStatus: 404,
            expectedWorkspaceId: req.workspace?.workspaceId ?? null,
            expectedWorkspaceMode: req.workspace?.mode,
          }
        );
      } catch (err: any) {
        if (err instanceof ConversationAccessDeniedError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        throw err;
      }

      const safeConversation = (await convRepo.getConversation(conversationId)) ?? conversation;
      const rawMessages = await msgRepo.listMessages(conversationId);
      const messages = conversation?.jira_context
        ? options.jiraHistorySanitizer
          ? await options.jiraHistorySanitizer.sanitizeMessages(userId, rawMessages, conversation.workspace_id ?? undefined)
          : rawMessages.map((message) => message.role === 'user' ? message : {
              ...message,
              content: '[Nội dung Jira đã bị ẩn do quyền truy cập không khả dụng]',
              metadata: { masked: true, maskReason: 'provider_unavailable' },
            })
        : rawMessages;
      res.status(200).json({ conversation: safeConversation, messages });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to fetch conversation' });
    }
  });

  // PATCH /api/conversations/:id
  router.patch('/:id', async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const conversationId = req.params.id as string;
      try {
        await assertConversationAccessWithFallback(
          { pool, convRepo },
          conversationId,
          userId,
          {
            legacyNonOwnerStatus: 404,
            expectedWorkspaceId: req.workspace?.workspaceId ?? null,
            expectedWorkspaceMode: req.workspace?.mode,
          }
        );
      } catch (err: any) {
        if (err instanceof ConversationAccessDeniedError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        throw err;
      }

      const title = validateConversationTitle(req.body?.title);
      const conversation = await convRepo.renameConversation(conversationId, userId, title);
      if (!conversation) {
        res.status(404).json({ error: 'Conversation not found' });
        return;
      }
      res.status(200).json({ conversation });
    } catch (error) {
      res
        .status(error instanceof HistoryValidationError ? 400 : 500)
        .json({ error: error instanceof HistoryValidationError ? error.message : 'Không đổi được tên hội thoại.' });
    }
  });

  router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
    const userId = (req as any).user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const conversationId = req.params.id as string;
    try {
      const removed = await convRepo.deleteConversation(conversationId, userId, {
        workspaceMode: req.workspace?.mode ?? 'legacy',
        workspaceId: req.workspace?.workspaceId ?? null,
      });
      if (!removed) {
        res.status(404).json({ error: 'Không tìm thấy hội thoại.' });
        return;
      }
      options.sseManager?.closeConversation(conversationId);
      res.status(204).end();
    } catch (error) {
      if (error instanceof ConversationDeleteConflictError) {
        res.status(409).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Không thể xoá hội thoại.' });
    }
  });

  // POST /api/conversations/:id/messages
  router.post('/:id/messages', async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const conversationId = req.params.id as string;
      try {
        await assertConversationAccessWithFallback(
          { pool, convRepo },
          conversationId,
          userId,
          {
            legacyNonOwnerStatus: 403,
            expectedWorkspaceId: req.workspace?.workspaceId ?? null,
            expectedWorkspaceMode: req.workspace?.mode,
          }
        );
      } catch (err: any) {
        if (err instanceof ConversationAccessDeniedError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        throw err;
      }

      const { content, tempId, workflowContext } = req.body || {};

      if (!content || typeof content !== 'string') {
        res.status(400).json({ error: 'content string is required' });
        return;
      }

      const result = await chatService.handleUserMessage({
        conversationId,
        userId,
        content,
        ...(typeof tempId === 'string' && tempId.length <= 128 ? { requestId: tempId } : {}),
        workflowContext,
      });

      res.status(202).json(result);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to ingest message' });
    }
  });

  return router;
}
