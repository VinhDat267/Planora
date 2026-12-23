import { createHash } from 'node:crypto';
import type pg from 'pg';
import {
  normalizeTelegramChatId,
  TELEGRAM_CHAT_ID_PATTERN,
  type GmailDigestBinding,
  type NotionDigestSourceBinding,
  type ScheduleResponse,
  type TelegramDigestCandidate,
  type TelegramDigestConfig,
} from '@wap/tool-schemas';
import { isUuid } from '../../db/repositories/uuid.js';
import type { TelegramConnectionLookupResult } from '../telegram/connection-reference.js';
import type { GitHubConnectionLookupResult } from '../github/connection-reference.js';
import type { JiraConnectionLookupResult } from './jira-digest-candidate.js';
import type { MyCalendarDigestConnection } from './mycalendar-digest-source.js';
import type { MySheetsDigestConnection } from './mysheets-digest-source.js';
import type { GenericDigestTargetResolver } from './generic-digest-binding-resolver.js';
import { isNotionDigestSourceBinding, NOTION_DIGEST_REAPPROVAL } from '../notion/digest-source-authority.js';
import { validateTelegramDigestGmailConfig } from './gmail-digest-binding.js';
import {
  READ_DIGEST_SOURCE_MAP,
  getDigestSourceDisabledReason,
  isJiraDigestSourceBinding,
  foldVietnamese,
  canonicalizeDigestValue,
  buildTelegramDigestSourceArgs,
  resolveGmailDigestQueryAndLabel,
  validateMultiDigestSourcePreconditions,
  buildMultiDigestSources,
  telegramNotionSource,
  type GmailDigestQuery,
} from './multi-source-digest-candidate.js';
import type { TelegramDigestSource } from '@wap/tool-schemas';

export {
  READ_DIGEST_SOURCE_MAP,
  getDigestSourceDisabledReason,
  isJiraDigestSourceBinding,
  buildTelegramDigestSourceArgs,
  resolveGmailDigestQueryAndLabel,
  telegramNotionSource,
};
export type { TelegramConnectionLookupResult };

export function approvedTelegramNotionBinding(config: TelegramDigestConfig): NotionDigestSourceBinding | undefined {
  const source = telegramNotionSource(config);
  if (config.sources.length === 1 && source?.tool === 'notion.query_database' &&
      source.args === undefined && isNotionDigestSourceBinding(source.notionBinding)) {
    return source.notionBinding;
  }
}

export function computeTelegramDigestConfigHash(config: TelegramDigestConfig): string {
  const gmailValidation = validateTelegramDigestGmailConfig(config);
  if (gmailValidation.kind === 'invalid') {
    throw new Error(gmailValidation.reason);
  }
  const canonical: TelegramDigestConfig = {
    credentialId: config.credentialId,
    telegramUserId: config.telegramUserId,
    username: config.username,
    chatId: config.chatId,
    chatTitle: config.chatTitle,
    ...(gmailValidation.kind === 'gmail_bound' ? { sourceBindingVersion: 1 as const } : {}),
    ...(typeof config.includeAiSummary === 'boolean' ? { includeAiSummary: config.includeAiSummary } : {}),
    sources: config.sources.map((s) => ({
      service: s.service,
      tool: s.tool,
      ...(s.args !== undefined ? { args: s.args } : {}),
      label: s.label,
      ...(gmailValidation.kind === 'gmail_bound' && s.service === 'gmail' && s.binding
        ? {
            binding: {
              kind: s.binding.kind,
              credentialId: s.binding.credentialId,
              email: s.binding.email,
              oauthClientId: s.binding.oauthClientId,
            },
          }
        : {}),
      ...(s.notionBinding !== undefined ? { notionBinding: s.notionBinding } : {}),
      ...(s.jiraBinding !== undefined ? { jiraBinding: s.jiraBinding } : {}),
      ...(s.mycalendarBinding !== undefined ? { mycalendarBinding: s.mycalendarBinding } : {}),
      ...(s.mysheetsBinding !== undefined ? { mysheetsBinding: s.mysheetsBinding } : {}),
    })),
    recurrence: config.recurrence,
    timeZone: config.timeZone,
  };
  return createHash('sha256').update(JSON.stringify(canonicalizeDigestValue(canonical))).digest('hex');
}

export interface EvaluateTelegramDigestInput {
  proposal: ScheduleResponse;
  services: string[];
  timeZone: string;
  telegramLookup?: TelegramConnectionLookupResult | null;
  githubLookup?: Pick<GitHubConnectionLookupResult, 'status' | 'connection'> | null;
  jiraLookup?: JiraConnectionLookupResult | null;
  mycalendarLookup?: MyCalendarDigestConnection | null;
  reauthorizeMyCalendar?: boolean;
  mysheetsLookup?: MySheetsDigestConnection | null;
  reauthorizeMySheets?: boolean;
  workspaceMode?: 'legacy' | 'personal' | 'organization';
  workspaceId?: string | null;
  gmailBinding?: GmailDigestBinding | null;
  existingDigest?: TelegramDigestConfig | null;
  gmailUserTexts?: readonly string[];
  reauthorizeGmailQuery?: GmailDigestQuery;
  notionBinding?: NotionDigestSourceBinding;
  includeAiSummary?: boolean;
}

export function evaluateTelegramDigestCandidate(
  input: EvaluateTelegramDigestInput,
): TelegramDigestCandidate {
  const { proposal, services, timeZone, telegramLookup, existingDigest } = input;

  if (proposal.action !== 'create' && proposal.action !== 'update') {
    return { canAutoDigest: false };
  }

  if (!services.includes('telegram')) {
    return { canAutoDigest: false };
  }

  const nonTelegramServices = services.filter((s) => s !== 'telegram');
  if (nonTelegramServices.length === 0) {
    return {
      canAutoDigest: false,
      disabledReason: 'Cần ít nhất một dịch vụ nguồn dữ liệu (GitHub, Calendar, Trello, Sheets...) để tổng hợp báo cáo tự động.',
    };
  }

  const requestText = proposal.request ?? '';
  const foldedRequest = foldVietnamese(requestText);
  const precheck = validateMultiDigestSourcePreconditions({
    sourceServices: nonTelegramServices,
    destinationLabel: 'Telegram',
    requestText,
    notionBinding: input.notionBinding,
    workspaceMode: input.workspaceMode,
    workspaceId: input.workspaceId,
  });
  if (!precheck.ok) {
    return {
      canAutoDigest: false,
      disabledReason: precheck.disabledReason,
    };
  }

  if (
    !telegramLookup ||
    telegramLookup.status !== 'connected' ||
    !telegramLookup.connection ||
    telegramLookup.selectedChats.length === 0
  ) {
    return {
      canAutoDigest: false,
      disabledReason: 'Hãy Kết nối Telegram và chọn cuộc trò chuyện nhận báo cáo trước khi bật Tự gửi.',
    };
  }

  const { selectedChats, connection } = telegramLookup;
  const privateChat = selectedChats.find(
    (c) => c.type === 'private' || c.chatId === connection.telegramUserId,
  );
  const selectedGroups = selectedChats.filter(
    (c) => c.type !== 'private' && c.chatId !== connection.telegramUserId,
  );

  const mentionsPersonal =
    foldedRequest.includes('telegram cua toi') ||
    foldedRequest.includes('ca nhan') ||
    foldedRequest.includes('rieng') ||
    foldedRequest.includes('cho toi');

  const mentionsGroupDestination =
    /\b(?:vao|qua|tren|den|cho|tai)\s+(?:nhom|group|kenh|channel)\b/i.test(foldedRequest) ||
    /\b(?:nhom|group)\s+telegram\b/i.test(foldedRequest);

  let targetChat = selectedChats[0]!;

  if (mentionsPersonal) {
    if (privateChat) {
      targetChat = privateChat;
    } else if (selectedChats.length === 1) {
      targetChat = selectedChats[0]!;
    } else {
      return {
        canAutoDigest: false,
        disabledReason: 'Hãy chọn cuộc trò chuyện Telegram của tôi trong trang Kết nối dịch vụ để bật chế độ tự gửi.',
      };
    }
  } else {
    const matchedGroups = selectedGroups.filter((c) => {
      const foldedTitle = foldVietnamese(c.title);
      return foldedTitle.length > 0 && foldedRequest.includes(foldedTitle);
    });
    if (matchedGroups.length === 1) {
      targetChat = matchedGroups[0]!;
    } else if (matchedGroups.length > 1) {
      return {
        canAutoDigest: false,
        disabledReason: 'Hãy nêu rõ tên nhóm Telegram nhận bản tin để bật chế độ tự gửi.',
      };
    } else if (existingDigest) {
      const existingMatch = selectedChats.find((c) => c.chatId === existingDigest.chatId);
      if (existingMatch) {
        targetChat = existingMatch;
      } else {
        return {
          canAutoDigest: false,
          disabledReason: 'Hãy nêu rõ tên nhóm Telegram nhận bản tin để bật chế độ tự gửi.',
        };
      }
    } else if (mentionsGroupDestination) {
      if (selectedGroups.length === 1) {
        targetChat = selectedGroups[0]!;
      } else {
        return {
          canAutoDigest: false,
          disabledReason: 'Hãy nêu rõ tên nhóm Telegram nhận bản tin để bật chế độ tự gửi.',
        };
      }
    } else if (selectedChats.length === 1) {
      targetChat = selectedChats[0]!;
    } else if (privateChat) {
      targetChat = privateChat;
    } else {
      return {
        canAutoDigest: false,
        disabledReason: 'Hãy nêu rõ tên nhóm Telegram nhận bản tin để bật chế độ tự gửi.',
      };
    }
  }

  const sourceResult = buildMultiDigestSources({
    sourceServices: nonTelegramServices,
    destinationLabel: 'Telegram',
    requestText,
    githubLookup: input.githubLookup,
    jiraLookup: input.jiraLookup,
    mycalendarLookup: input.mycalendarLookup,
    existingMyCalendarSources: Array.isArray(existingDigest?.sources) ? existingDigest.sources : undefined,
    reauthorizeMyCalendar: input.reauthorizeMyCalendar,
    mysheetsLookup: input.mysheetsLookup,
    existingMySheetsSources: Array.isArray(existingDigest?.sources) ? existingDigest.sources : undefined,
    reauthorizeMySheets: input.reauthorizeMySheets,
    workspaceMode: input.workspaceMode,
    workspaceId: input.workspaceId,
    gmailBinding: input.gmailBinding,
    gmailUserTexts: input.gmailUserTexts,
    reauthorizeGmailQuery: input.reauthorizeGmailQuery,
    notionBinding: input.notionBinding,
  });
  if (!sourceResult.ok) {
    return {
      canAutoDigest: false,
      disabledReason: sourceResult.disabledReason,
    };
  }
  const sources = sourceResult.sources;

  const hasGmailSource = sources.some((s) => s.service === 'gmail');
  const resolvedIncludeAiSummary =
    typeof input.includeAiSummary === 'boolean'
      ? input.includeAiSummary
      : typeof input.existingDigest?.includeAiSummary === 'boolean'
        ? input.existingDigest.includeAiSummary
        : undefined;
  const config: TelegramDigestConfig = {
    credentialId: connection.credentialId,
    telegramUserId: connection.telegramUserId,
    username: connection.username,
    chatId: targetChat.chatId,
    chatTitle: targetChat.title,
    ...(hasGmailSource ? { sourceBindingVersion: 1 as const } : {}),
    ...(typeof resolvedIncludeAiSummary === 'boolean' ? { includeAiSummary: resolvedIncludeAiSummary } : {}),
    sources,
    recurrence: proposal.recurrence!,
    timeZone,
  };

  return {
    canAutoDigest: true,
    config,
    configHash: computeTelegramDigestConfigHash(config),
  };
}

function extractExplicitTelegramChatIds(request: string): string[] {
  const ids = new Set<string>();
  const negativeMatches = request.matchAll(/(?<![\w-])(-\d{5,})(?![\w-])/g);
  for (const m of negativeMatches) {
    const raw = m[1];
    if (raw && TELEGRAM_CHAT_ID_PATTERN.test(raw)) {
      ids.add(normalizeTelegramChatId(raw));
    }
  }
  const labeledMatches = request.matchAll(/(?:chat(?:\s*id)?)\s*[:=#]?\s*(-?\d{5,})/gi);
  for (const m of labeledMatches) {
    const raw = m[1];
    if (raw && TELEGRAM_CHAT_ID_PATTERN.test(raw)) {
      ids.add(normalizeTelegramChatId(raw));
    }
  }
  return [...ids];
}

export interface TelegramDigestTargetResolverDeps {
  pool?: Pick<pg.Pool, 'query'> | null;
  telegramConnection?: (userId: string) => Promise<TelegramConnectionLookupResult>;
}

/**
 * Creates the V1 `GenericDigestTargetResolver` for Telegram.
 * - Enforces personal workspace scope (`workspaceMode === 'personal'`, `workspace_id IS NULL`),
 *   active pinned credential ownership, private `chatId === telegramUserId`, and verified
 *   group membership from `telegramConnection`.
 * - `purpose: 'verify'`: checks only the exact pinned `chatId`. Never falls back to name
 *   search or other chats.
 * - `purpose: 'select'`: selects a target only when uniquely determined; rejects out-of-scope
 *   IDs, duplicate chat titles, and ambiguous requests.
 */
export function createTelegramDigestTargetResolver(
  deps: TelegramDigestTargetResolverDeps,
): GenericDigestTargetResolver {
  return async (ctx) => {
    if (ctx.workspaceMode !== 'personal' || ctx.workspaceId !== null) {
      return {
        ok: false,
        reason: 'Telegram digest destination only supports personal workspace mode.',
      };
    }

    if (!deps.telegramConnection) {
      return {
        ok: false,
        reason: 'Kết nối Telegram chưa sẵn sàng trên máy chủ.',
      };
    }

    const credentialId = ctx.binding.credentialId;
    if (deps.pool) {
      if (!isUuid(credentialId)) {
        return {
          ok: false,
          reason: 'Telegram credential binding không hợp lệ để xác minh cuộc trò chuyện nhận báo cáo.',
        };
      }
      const res = await deps.pool.query<{ id: string; status: string }>(
        `SELECT id, status
           FROM service_credentials
          WHERE id = $1
            AND user_id = $2
            AND service = 'telegram'
            AND workspace_id IS NULL`,
        [credentialId, ctx.userId],
      );
      if (res.rows[0]?.status !== 'active') {
        return {
          ok: false,
          reason: 'Kết nối Telegram đã thay đổi, không thuộc phạm vi cá nhân hoặc bị ngắt.',
        };
      }
    }

    let lookup: TelegramConnectionLookupResult;
    try {
      lookup = await deps.telegramConnection(ctx.userId);
    } catch (err) {
      return {
        ok: false,
        reason: `Không thể xác minh kết nối Telegram: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (
      !lookup ||
      lookup.status !== 'connected' ||
      !lookup.connection ||
      lookup.connection.credentialId !== credentialId ||
      !Array.isArray(lookup.selectedChats) ||
      lookup.selectedChats.length === 0
    ) {
      return {
        ok: false,
        reason: 'Hãy Kết nối Telegram và chọn cuộc trò chuyện nhận báo cáo trước khi bật Tự gửi.',
      };
    }

    const telegramUserId = normalizeTelegramChatId(lookup.connection.telegramUserId);
    const unavailableIds = new Set(
      (lookup.unavailableChatIds ?? [])
        .filter((id) => typeof id === 'string' && TELEGRAM_CHAT_ID_PATTERN.test(id.trim()))
        .map((id) => normalizeTelegramChatId(id)),
    );

    const verifiedChats = lookup.selectedChats
      .filter((c) => typeof c?.chatId === 'string' && TELEGRAM_CHAT_ID_PATTERN.test(c.chatId.trim()))
      .map((c) => ({
        chatId: normalizeTelegramChatId(c.chatId),
        title: typeof c.title === 'string' ? c.title.trim() : '',
        type: c.type,
      }))
      .filter((c) => !unavailableIds.has(c.chatId))
      .filter((c) => {
        const isPrivate = c.type === 'private' || !c.chatId.startsWith('-');
        return isPrivate ? c.chatId === telegramUserId : true;
      });

    if (verifiedChats.length === 0) {
      return {
        ok: false,
        reason: 'Không có cuộc trò chuyện Telegram hợp lệ trong phạm vi cho phép.',
      };
    }

    const verifyExactChatId = (
      rawChatId: string,
    ): { ok: true; target: Record<string, unknown> } | { ok: false; reason: string } => {
      const trimmed = rawChatId.trim();
      if (!TELEGRAM_CHAT_ID_PATTERN.test(trimmed)) {
        return { ok: false, reason: `Invalid Telegram chatId '${trimmed}'.` };
      }
      const normalized = normalizeTelegramChatId(trimmed);
      if (!normalized.startsWith('-') && normalized !== telegramUserId) {
        return {
          ok: false,
          reason: 'Cuộc trò chuyện cá nhân không khớp tài khoản Telegram đã liên kết.',
        };
      }
      const match = verifiedChats.find((c) => c.chatId === normalized);
      if (!match) {
        return {
          ok: false,
          reason: `Cuộc trò chuyện Telegram '${normalized}' không nằm trong phạm vi cho phép hoặc mất quyền thành viên.`,
        };
      }
      return { ok: true, target: { chatId: normalized } };
    };

    if (ctx.purpose === 'verify') {
      const rawPinned = ctx.existingDestination?.target?.chatId;
      if (typeof rawPinned !== 'string' || !rawPinned.trim()) {
        return {
          ok: false,
          reason: 'Telegram destination requires a non-empty chatId string.',
        };
      }
      return verifyExactChatId(rawPinned);
    }

    const requestText = ctx.request ?? '';
    const explicitIds = extractExplicitTelegramChatIds(requestText);
    const foldedRequest = foldVietnamese(requestText);
    const privateChat = verifiedChats.find((c) => c.chatId === telegramUserId);
    const selectedGroups = verifiedChats.filter((c) => c.chatId.startsWith('-'));

    const mentionsPersonal =
      foldedRequest.includes('telegram cua toi') ||
      foldedRequest.includes('ca nhan') ||
      foldedRequest.includes('rieng') ||
      foldedRequest.includes('cho toi');

    const mentionsGroupDestination =
      /\b(?:vao|qua|tren|den|cho|tai)\s+(?:nhom|group|kenh|channel)\b/i.test(foldedRequest) ||
      /\b(?:nhom|group)\s+telegram\b/i.test(foldedRequest);

    const mentionsAdditionalGroup =
      /\b(?:va|hoac)\s+(?:nhom|group|kenh|channel)\b/i.test(foldedRequest) ||
      /,\s*(?:nhom|group|kenh|channel)\b/i.test(foldedRequest);

    const matchedGroups = selectedGroups.filter((c) => {
      const foldedTitle = foldVietnamese(c.title);
      return foldedTitle.length > 0 && foldedRequest.includes(foldedTitle);
    });

    if (explicitIds.length > 1) {
      return {
        ok: false,
        reason: 'Yêu cầu nêu nhiều cuộc trò chuyện Telegram khác nhau. Hãy chọn duy nhất một đích.',
      };
    }

    if (explicitIds.length === 1) {
      const explicitId = explicitIds[0]!;
      const conflictsWithPersonal =
        mentionsPersonal && (!privateChat || explicitId !== privateChat.chatId);
      const conflictsWithGroupName = matchedGroups.some((g) => g.chatId !== explicitId);
      const conflictsWithGroupPhrase =
        (mentionsGroupDestination && !explicitId.startsWith('-')) || mentionsAdditionalGroup;
      if (conflictsWithPersonal || conflictsWithGroupName || conflictsWithGroupPhrase) {
        return {
          ok: false,
          reason: 'Yêu cầu chứa nhiều đích nhận Telegram mâu thuẫn. Hãy chỉ định duy nhất một chatId.',
        };
      }
      return verifyExactChatId(explicitId);
    }

    if (mentionsPersonal && (matchedGroups.length > 0 || mentionsGroupDestination)) {
      return {
        ok: false,
        reason: 'Yêu cầu vừa nhắc Telegram cá nhân vừa nhắc nhóm. Hãy chọn duy nhất một cuộc trò chuyện.',
      };
    }

    if (mentionsPersonal) {
      if (privateChat) {
        return { ok: true, target: { chatId: privateChat.chatId } };
      }
      return {
        ok: false,
        reason: 'Hãy chọn cuộc trò chuyện Telegram cá nhân trong trang Kết nối dịch vụ để bật chế độ tự gửi.',
      };
    }

    if (matchedGroups.length === 1) {
      const chosen = matchedGroups[0]!;
      const chosenTitle = foldVietnamese(chosen.title);
      const duplicateTitleCount = verifiedChats.filter(
        (c) => foldVietnamese(c.title) === chosenTitle,
      ).length;
      if (duplicateTitleCount > 1) {
        return {
          ok: false,
          reason: `Tên cuộc trò chuyện Telegram '${chosen.title}' bị trùng. Hãy chỉ định chính xác chatId.`,
        };
      }
      return { ok: true, target: { chatId: chosen.chatId } };
    }

    if (matchedGroups.length > 1) {
      return {
        ok: false,
        reason: 'Tên nhóm Telegram bị trùng hoặc yêu cầu khớp nhiều nhóm. Hãy chỉ định chính xác chatId.',
      };
    }

    if (mentionsGroupDestination) {
      if (selectedGroups.length === 1) {
        return { ok: true, target: { chatId: selectedGroups[0]!.chatId } };
      }
      return {
        ok: false,
        reason: 'Hãy nêu rõ tên hoặc ID nhóm Telegram nhận bản tin để bật chế độ tự gửi.',
      };
    }

    const existingChatId = ctx.existingDestination?.target?.chatId;
    if (typeof existingChatId === 'string' && existingChatId.trim()) {
      return verifyExactChatId(existingChatId);
    }

    if (verifiedChats.length === 1) {
      return { ok: true, target: { chatId: verifiedChats[0]!.chatId } };
    }

    return {
      ok: false,
      reason: 'Có nhiều cuộc trò chuyện Telegram được phép. Hãy nêu rõ cuộc trò chuyện hoặc chatId nhận bản tin.',
    };
  };
}
