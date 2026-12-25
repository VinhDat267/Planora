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

export type TelegramGroupIntent =
  | { kind: 'none' }
  | { kind: 'generic' }
  | { kind: 'ambiguous' }
  | { kind: 'named'; title: string };

const TELEGRAM_GROUP_QUOTE_PAIRS: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['«', '»'],
  ['`', '`'],
]);

const TELEGRAM_GROUP_DEST_PREP_PATTERN =
  '(?:(?:doi|chuyen|cap\\s+nhat|sua)(?:\\s+(?:sang|thanh))?(?:\\s+ten)?|(?:gui|day)(?:\\s+(?:vao|den|toi|sang|qua|tren|cho|tai|len|ve))?|(?:vao|den|toi|sang|qua|tren|cho|tai|len|ve)|into|to|in)';
const TELEGRAM_GROUP_NOUN_PATTERN = '(?:nhom|group|kenh|channel)';

const TELEGRAM_GROUP_CUE_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `(?:^|[\\s,.;:!?()[\\]"'“”‘’«»\\\`\\-–—])(${TELEGRAM_GROUP_DEST_PREP_PATTERN}\\s+(?:telegram(?:\\s*[:,\\-–—]\\s*|\\s+))?${TELEGRAM_GROUP_NOUN_PATTERN})(?![a-z0-9_])`,
    'gi',
  ),
  new RegExp(
    `(?:^|[\\s,.;:!?()[\\]"'“”‘’«»\\\`\\-–—])(${TELEGRAM_GROUP_NOUN_PATTERN})(?=\\s+telegram(?![a-z0-9_]))`,
    'gi',
  ),
  new RegExp(`(?:^|[\\s,:;])(${TELEGRAM_GROUP_NOUN_PATTERN}\\s*[:=])`, 'gi'),
  new RegExp(`telegram\\s*[:,\\-–—]\\s*(${TELEGRAM_GROUP_NOUN_PATTERN})(?![a-z0-9_])`, 'gi'),
  new RegExp(`^(${TELEGRAM_GROUP_NOUN_PATTERN})(?=\\s+["'“‘«\\\`])`, 'gi'),
  new RegExp(`(\\(\\s*${TELEGRAM_GROUP_NOUN_PATTERN})(?![a-z0-9_])`, 'gi'),
];

const TELEGRAM_ID_BOUNDARY_CHAR_RE = /[\p{L}\p{M}\p{N}_-]/u;

interface TrailingSuffixToken {
  re: RegExp;
  requireIdStartBoundary?: boolean;
  requireIdEndBoundary?: boolean;
}

// Share the same spelling and separators at either end of a group title.
const TELEGRAM_CHAT_ID_LABEL = /chat(?:_?id|\s+id)/.source;
const TELEGRAM_ID_VALUE = /(?:\s*[:=#]\s*|\s+)(-?\d{5,})/.source;
const TELEGRAM_LABELED_ID = String.raw`(?:(?:có|co)\s+)?(?:${TELEGRAM_CHAT_ID_LABEL}|chat)${TELEGRAM_ID_VALUE}`;
const TELEGRAM_LEADING_ID_RE = new RegExp(
  String.raw`^(?:-\d{5,}|${TELEGRAM_LABELED_ID}|\(\s*-\d{5,}\s*\))(?=$|[\s,.;:!?()[\]])`,
  'iu',
);

const TELEGRAM_TRAILING_SUFFIX_TOKENS: readonly TrailingSuffixToken[] = [
  { re: /^(?:trên|qua|bằng|ở|tren|qua|bang|o)\s+telegram(?![\p{L}\p{N}_])/iu },
  { re: new RegExp(String.raw`^${TELEGRAM_LABELED_ID}(?![\p{L}\p{M}\p{N}_-])`, 'iu') },
  { re: /^\(\s*-\d{5,}\s*\)/ },
  { re: new RegExp(String.raw`^\(\s*${TELEGRAM_LABELED_ID}\s*\)`, 'iu') },
  { re: /^-\d{5,}/u, requireIdStartBoundary: true, requireIdEndBoundary: true },
  { re: /^(?:mỗi|hằng|moi)\s+(?:ngày|tuần|tháng|năm|giờ|sáng|chiều|tối|trưa|đêm|thứ\s+[2-7]|chủ\s+nhật|ngay|tuan|thang|nam|gio|sang|chieu|toi|trua|dem|thu\s+[2-7]|chu\s+nhat)(?![\p{L}\p{N}_])/iu },
  { re: /^(?:hàng|hang)\s+(?:ngày|tuần|tháng|năm|giờ|sáng|chiều|tối|trưa|đêm|thứ\s+[2-7]|chủ\s+nhật|ngay|tuan|thang|nam|gio|sang|chieu|toi|trua|dem|thu\s+[2-7]|chu\s+nhat)(?![\p{L}\p{N}_])/iu },
  { re: /^(?:định\s+kỳ|dinh\s+ky|hôm\s+nay|hom\s+nay|ngày\s+mai|ngay\s+mai)(?![\p{L}\p{N}_])/iu },
  { re: /^(?:(?:vào|vao)\s+)?(?:lúc|luc)\s+(?:[01]?\d|2[0-3])(?:\s*(?:h(?:\d{2})?|giờ|gio|:)\s*\d{0,2})?(?:\s*(?:sáng|chiều|tối|trưa|đêm|sang|chieu|toi|trua|dem|am|pm))?(?![\p{L}\p{N}_])/iu },
  { re: /^(?:[01]?\d|2[0-3])\s*(?:h(?:\d{2})?|giờ|gio)(?:\s*(?:sáng|chiều|tối|trưa|đêm|sang|chieu|toi|trua|dem|am|pm))?(?![\p{L}\p{N}_])/iu },
  { re: /^(?:[01]?\d|2[0-3])\s*:\s*[0-5]\d(?:\s*(?:sáng|chiều|tối|trưa|đêm|sang|chieu|toi|trua|dem|am|pm))?(?![\p{L}\p{N}_])/iu },
  { re: /^(?:sáng|chiều|tối|trưa|đêm|sang|chieu|toi|trua|dem)\s+(?:nay|mai)(?![\p{L}\p{N}_])/iu },
  { re: /^(?:từ|tu)\s+(?:hôm\s+nay|hom\s+nay|ngày\s+mai|ngay\s+mai|thứ\s+[2-7]|thu\s+[2-7]|chủ\s+nhật|chu\s+nhat|(?:[01]?\d|2[0-3])(?::\d{2}|h\d{0,2}))(?![\p{L}\p{N}_])/iu },
  { re: /^(?:every\s+(?:day|morning|afternoon|evening|night|week|month|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|each\s+(?:day|morning|week|month)|daily|weekly|monthly|at\s+(?:[01]?\d|2[0-3])(?::[0-5]\d)?(?:\s*(?:am|pm))?|on\s+(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?))(?![\p{L}\p{N}_])/iu },
];

const TELEGRAM_UNQUOTED_STRICT_CUTOFFS: readonly RegExp[] = [
  new RegExp(String.raw`(?:^|\s)${TELEGRAM_LABELED_ID}(?![\p{L}\p{M}\p{N}_-])`, 'iu'),
  /(?:^|\s)\(\s*-\d{5,}\s*\)/,
  /\s-\d{5,}(?![\p{L}\p{M}\p{N}_-])/u,
  /(?:^|\s)(?:trên|qua|bằng|ở|tren|qua|bang|o)\s+telegram(?![\p{L}\p{N}_])/iu,
  /\.{2,}|\n/,
  /(?:^|\s)(?:mỗi|hằng|moi)\s+(?:ngày|tuần|tháng|năm|giờ|sáng|chiều|tối|trưa|đêm|thứ\s+[2-7]|chủ\s+nhật|ngay|tuan|thang|nam|gio|sang|chieu|toi|trua|dem|thu\s+[2-7]|chu\s+nhat)(?![\p{L}\p{N}_])/u,
  /(?:^|\s)(?:mỗi|hằng)(?![\p{L}\p{N}_])/u,
  /(?:^|\s)(?:hàng|hang)\s+(?:ngày|tuần|tháng|năm|giờ|sáng|chiều|tối|trưa|đêm|thứ\s+[2-7]|chủ\s+nhật|ngay|tuan|thang|nam|gio|sang|chieu|toi|trua|dem|thu\s+[2-7]|chu\s+nhat)(?![\p{L}\p{N}_])/u,
  /(?:^|\s)(?:vào\s+lúc|vao\s+luc|định\s+kỳ|dinh\s+ky|hôm\s+nay|hom\s+nay|ngày\s+mai|ngay\s+mai)(?![\p{L}\p{N}_])/u,
  /(?:^|\s)lúc\s+(?:[01]?\d|2[0-3]|sáng|chiều|tối|trưa|đêm)(?![\p{L}\p{N}_])/u,
  /(?:^|\s)luc\s+(?:[01]?\d|2[0-3])(?![\p{L}\p{N}_])/u,
  /(?:^|\s)(?:sáng|chiều|tối|trưa|đêm)\s+(?:nay|mai|ngày|lúc\s+\d)(?![\p{L}\p{N}_])/u,
  /(?:^|\s)từ\s+(?:\d|hôm|ngày|sáng|chiều|tối|trưa|đêm|nay|tuần|tháng)(?![\p{L}\p{N}_])/u,
  /(?:^|\s)tu\s+(?:\d|hom|ngay|sang|chieu|toi|trua|dem|nay|tuan|thang)(?![\p{L}\p{N}_])/u,
  /(?:^|\s)(?:để|với|gồm|khi|theo)\s+(?:tóm\s+tắt|tổng\s+hợp|báo\s+cáo|xem|theo\s+dõi|gửi|nhận|đọc|cập\s+nhật|lọc|các\s+|những\s+|tất\s+cả|nội\s+dung)(?![\p{L}\p{N}_])/u,
  /(?:^|\s)(?:thứ\s+[2-7]|chủ\s+nhật)\s+(?:hàng\s+tuần|hằng\s+tuần|mỗi\s+tuần|lúc\s+\d)(?![\p{L}\p{N}_])/u,
  /(?:^|\s)(?:gửi\s+(?:vào|lên|đến|tới|qua|sáng)|(?:và|rồi)\s+(?:gửi|tóm|tổng|báo|tạo|cập))(?![\p{L}\p{N}_])/u,
  /(?:^|\s)(?:(?:[01]?\d|2[0-3])\s*(?:h\d{2}|giờ|gio)|(?:[01]?\d|2[0-3]):[0-5]\d|(?:[01]?\d|2[0-3])\s*h\s+(?:sáng|chiều|tối|trưa|đêm))(?![\p{L}\p{N}_])/u,
  /(?:^|\s)(?:every\s+(?:day|morning|afternoon|evening|night|week|month|weekday|mon|tue|wed|thu|fri|sat|sun)|each\s+(?:day|morning|week|month)|daily|weekly|monthly|at\s+(?:[01]?\d|2[0-3])(?::[0-5]\d)?(?:\s*(?:am|pm))?|on\s+(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?))(?![\p{L}\p{N}_])/u,
];

const TELEGRAM_GROUP_PLACEHOLDER_RE =
  /^(?:gi\s+do|nao\s+do|nao|bat\s+ky|bat\s+cu|tuy\s+y|any|whichever|something|tbd|unknown|ten\s+nhom|group\s+name)$/;

function normalizeTelegramGroupTitle(title: string): string {
  return foldVietnamese(title).replace(/\s+/g, ' ').trim();
}

function isUnquotedGroupPlaceholder(title: string): boolean {
  return TELEGRAM_GROUP_PLACEHOLDER_RE.test(normalizeTelegramGroupTitle(title));
}

function hasAdditionalGroupCue(folded: string): boolean {
  if (
    /\b(?:va|hoac|hay|tru|ngoai\s+tru|bo\s+qua|khong\s+gui(?:\s+(?:vao|den|toi|sang|qua|tren|cho|tai|len|ve))?|except|excluding)\s+(?:nhom|group|kenh|channel)\b/i.test(
      folded,
    ) ||
    /\b(?:vao|den|toi|sang|qua|tren|cho|tai|len|ve|into|to)\s+(?:cac|nhieu|hai|ba|all|both|multiple)\s+(?:nhom|group|kenh|channel)s?\b/i.test(
      folded,
    )
  ) {
    return true;
  }
  for (const match of folded.matchAll(/,\s*(?:nhom|group|kenh|channel)\b/gi)) {
    const before = folded.slice(0, match.index ?? 0);
    if (!/(?:^|[\s(])telegram\s*$/i.test(before)) {
      return true;
    }
  }
  return false;
}

function normalizeTelegramRequest(request: string): string {
  return request
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .trim();
}

function codePointBefore(text: string, index: number): string {
  if (index <= 0) return '';
  const lo = text.charCodeAt(index - 1);
  if (index >= 2 && lo >= 0xdc00 && lo <= 0xdfff) {
    const hi = text.charCodeAt(index - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) {
      return text.slice(index - 2, index);
    }
  }
  return text[index - 1]!;
}

function codePointAt(text: string, index: number): string {
  if (index >= text.length) return '';
  return String.fromCodePoint(text.codePointAt(index)!);
}

function hasValidTelegramIdBoundaries(text: string, start: number, end: number): boolean {
  return (
    !TELEGRAM_ID_BOUNDARY_CHAR_RE.test(codePointBefore(text, start)) &&
    !TELEGRAM_ID_BOUNDARY_CHAR_RE.test(codePointAt(text, end))
  );
}

function isPureTrailingScheduleOrPlatformSuffix(raw: string, prevChar = ''): boolean {
  let rem = raw.trimStart();
  let curPrev = rem.length < raw.length ? ' ' : prevChar;
  rem = rem.trimEnd();
  if (!rem) return true;
  let consumedAny = false;
  while (rem.length > 0) {
    let matched = false;
    for (const token of TELEGRAM_TRAILING_SUFFIX_TOKENS) {
      const m = token.re.exec(rem);
      if (m) {
        if (token.requireIdStartBoundary && TELEGRAM_ID_BOUNDARY_CHAR_RE.test(curPrev)) {
          continue;
        }
        if (token.requireIdEndBoundary && TELEGRAM_ID_BOUNDARY_CHAR_RE.test(codePointAt(rem, m[0].length))) {
          continue;
        }
        consumedAny = true;
        matched = true;
        const afterMatch = rem.slice(m[0].length);
        const trimmedAfter = afterMatch.trimStart();
        curPrev = trimmedAfter.length < afterMatch.length ? ' ' : codePointBefore(rem, m[0].length);
        rem = trimmedAfter;
        if (rem.startsWith(',') || rem.startsWith(';')) {
          const afterSep = rem.slice(1);
          const trimmedSep = afterSep.trimStart();
          if (!trimmedSep) return false;
          curPrev = trimmedSep.length < afterSep.length ? ' ' : rem[0]!;
          rem = trimmedSep;
        }
        break;
      }
    }
    if (!matched) break;
  }
  if (!consumedAny) return false;
  return rem === '' || /^[.!?]$/.test(rem);
}

function mapTextWithOffsets(
  normalized: string,
  transform: (ch: string) => string,
): { text: string; origStart: number[] } {
  let text = '';
  const origStart: number[] = [];
  for (let i = 0; i < normalized.length; ) {
    const cp = normalized.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const mapped = transform(ch);
    for (let k = 0; k < mapped.length; k += 1) {
      origStart.push(i);
    }
    text += mapped;
    i += ch.length;
  }
  origStart.push(normalized.length);
  return { text, origStart };
}

function foldWithOffsets(normalized: string): { folded: string; origStart: number[] } {
  const { text, origStart } = mapTextWithOffsets(normalized, (ch) =>
    ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase(),
  );
  return { folded: text, origStart };
}

function foldAndCollapseWithOffsets(input: string): { folded: string; origEnd: number[] } {
  const { folded: rawFolded, origStart: rawOrigStart } = foldWithOffsets(input);
  let folded = '';
  const origEnd: number[] = [];
  let i = 0;
  while (i < rawFolded.length && /\s/.test(rawFolded[i]!)) {
    i += 1;
  }
  while (i < rawFolded.length) {
    if (/\s/.test(rawFolded[i]!)) {
      let wsEnd = i;
      while (wsEnd < rawFolded.length && /\s/.test(rawFolded[wsEnd]!)) {
        wsEnd += 1;
      }
      if (wsEnd < rawFolded.length) {
        folded += ' ';
        origEnd.push(rawOrigStart[wsEnd]!);
      }
      i = wsEnd;
      continue;
    }
    folded += rawFolded[i]!;
    origEnd.push(rawOrigStart[i + 1]!);
    i += 1;
  }
  return { folded, origEnd };
}

function findDestinationGroupCues(
  folded: string,
): Array<{ start: number; end: number; nounPos: number; inParens: boolean }> {
  const rawCues: Array<{ start: number; end: number; nounPos: number; inParens: boolean }> = [];
  const nounRe = /\b(?:nhom|group|kenh|channel)\b/i;

  for (const pattern of TELEGRAM_GROUP_CUE_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    for (const match of folded.matchAll(re)) {
      const captured = match[1];
      if (!captured || match.index === undefined) continue;
      const capOffset = match[0].indexOf(captured);
      if (capOffset < 0) continue;
      const start = match.index + capOffset;
      const end = start + captured.length;
      const nounMatch = nounRe.exec(captured);
      const nounPos = start + (nounMatch ? nounMatch.index : 0);
      rawCues.push({
        start,
        end,
        nounPos,
        inParens: captured.trimStart().startsWith('('),
      });
    }
  }

  rawCues.sort((a, b) => a.nounPos - b.nounPos || a.start - b.start || b.end - a.end);
  const deduped: Array<{ start: number; end: number; nounPos: number; inParens: boolean }> = [];
  for (const cue of rawCues) {
    const prev = deduped[deduped.length - 1];
    if (prev && (cue.nounPos === prev.nounPos || cue.start < prev.end)) {
      continue;
    }
    deduped.push(cue);
  }
  return deduped;
}

function skipLeadingCueModifiers(
  tail: string,
  cueIncludedSeparator: boolean,
): { rest: string; hadConnector: boolean } {
  let rest = tail.trimStart();
  let hadConnector = cueIncludedSeparator;

  if (!TELEGRAM_GROUP_QUOTE_PAIRS.has(rest[0] ?? '')) {
    const { folded: foldedInitial, origStart: initialOrigStart } = foldWithOffsets(rest);
    const tgMatch = /^telegram(?=$|\s*[:=\-–—.,;!?()[\]"'“‘«`]|(?:\s+(?:(?:co\s+)?ten(?:\s+la)?|la|named|called|moi|hang|luc|vao\s+luc|dinh\s+ky|every|daily|weekly|monthly|at\s+\d|(?:co\s+)?chat(?:_?id|\s+id)?(?:\s*[:=#]\s*|\s+)-?\d{5,}|-\d{5,}(?![\p{L}\p{M}\p{N}_-])))(?![a-z0-9_]))/iu.exec(
      foldedInitial,
    );
    if (tgMatch) {
      const origCut = initialOrigStart[tgMatch[0].length] ?? rest.length;
      const afterTg = rest.slice(origCut).trimStart();
      // Only treat `telegram` as a platform modifier when followed by end/punct/separator/quote/ID/schedule/connector, not a title word like `Telegram Ops`.
      if (
        afterTg === '' ||
        /^[:=\-–—.,;!?()[\]"'“‘«`]/.test(afterTg) ||
        TELEGRAM_TRAILING_SUFFIX_TOKENS.some((token) => token.re.test(afterTg)) ||
        /^(?:(?:co\s+)?ten(?:\s+la)?|la|named|called)(?=$|[\s:="'“‘«`\-–—])/i.test(
          foldVietnamese(afterTg),
        )
      ) {
        rest = afterTg;
      }
    }
  }

  while (rest.length > 0) {
    const sepMatch = /^[:=\-–—]+/.exec(rest);
    if (sepMatch) {
      // Do not consume a negative chat ID like -100888999000 as a separator.
      if (sepMatch[0] === '-' && /^-\d{5,}/.test(rest)) break;
      hadConnector = true;
      rest = rest.slice(sepMatch[0].length).trimStart();
      continue;
    }
    const wordMatch =
      /^(?:(?:có\s+)?tên\s+là|(?:có\s+)?tên|là|(?:co\s+)?ten\s+la|(?:co\s+)?ten|la|named|called)(?=$|[\s:="'“‘«`\-–—])/.exec(
        rest,
      ) ??
      /^(?:(?:có\s+)?tên\s+là|(?:có\s+)?tên|là|(?:co\s+)?ten\s+la|(?:co\s+)?ten|la|named|called)(?=\s*[:="'“‘«`])/i.exec(
        rest,
      );
    if (wordMatch) {
      hadConnector = true;
      rest = rest.slice(wordMatch[0].length).trimStart();
      continue;
    }
    break;
  }

  return { rest, hadConnector };
}

function findMatchingQuoteIndex(rest: string, openQuote: string, closeQuote: string): number {
  if (closeQuote !== "'") {
    return rest.indexOf(closeQuote, 1);
  }
  for (let idx = 1; idx < rest.length; idx += 1) {
    if (rest[idx] !== "'") continue;
    const prev = rest[idx - 1] ?? '';
    const next = rest[idx + 1] ?? '';
    if (/[\p{L}\p{N}]/u.test(prev) && /[\p{L}\p{N}]/u.test(next)) {
      continue;
    }
    return idx;
  }
  return -1;
}

function isValidPostQuoteRemainder(afterQuote: string, prevChar = ''): boolean {
  const trimmed = afterQuote.trim();
  if (!trimmed || /^[.!?]$/.test(trimmed)) return true;
  const effPrev = afterQuote.trimStart().length < afterQuote.length ? ' ' : prevChar;
  if (/^[,;]/.test(trimmed)) {
    const afterPunct = trimmed.slice(1);
    const trimmedAfterPunct = afterPunct.trim();
    const punctPrev = afterPunct.trimStart().length < afterPunct.length ? ' ' : trimmed[0]!;
    return trimmedAfterPunct.length > 0 && isPureTrailingScheduleOrPlatformSuffix(afterPunct, punctPrev);
  }
  return isPureTrailingScheduleOrPlatformSuffix(afterQuote, effPrev);
}

function extractQuotedGroupIntent(
  rest: string,
  onQuotedTitle?: (end: number) => void,
): TelegramGroupIntent | null {
  const openQuote = rest[0];
  if (!openQuote) return null;
  const closeQuote = TELEGRAM_GROUP_QUOTE_PAIRS.get(openQuote);
  if (!closeQuote) return null;

  const closeIdx = findMatchingQuoteIndex(rest, openQuote, closeQuote);
  if (closeIdx === -1) {
    return { kind: 'ambiguous' };
  }
  const inner = rest.slice(1, closeIdx).replace(/\s+/g, ' ').trim();
  if (!inner || !/[\p{L}\p{N}]/u.test(inner)) {
    return { kind: 'ambiguous' };
  }
  if (!isValidPostQuoteRemainder(rest.slice(closeIdx + 1), closeQuote)) {
    return { kind: 'ambiguous' };
  }
  onQuotedTitle?.(closeIdx + 1);
  return { kind: 'named', title: inner };
}

function findParenthesizedGroupEnd(tail: string): number {
  let activeQuote: string | null = null;
  for (let i = 0; i < tail.length; i += 1) {
    const ch = tail[i]!;
    if (activeQuote) {
      if (ch === activeQuote) {
        if (activeQuote === "'") {
          const prev = tail[i - 1] ?? '';
          const next = tail[i + 1] ?? '';
          if (/[\p{L}\p{N}]/u.test(prev) && /[\p{L}\p{N}]/u.test(next)) continue;
        }
        activeQuote = null;
      }
      continue;
    }
    const closeQ = TELEGRAM_GROUP_QUOTE_PAIRS.get(ch);
    if (closeQ) {
      activeQuote = closeQ;
      continue;
    }
    if (ch === ')') return i;
  }
  return -1;
}

function findUnquotedCutoff(rest: string): { origCut: number; cutStartedAtZero: boolean } {
  let origCut = rest.length;
  let cutStartedAtZero = false;

  const consider = (idx: number) => {
    if (idx < origCut) {
      origCut = idx;
      cutStartedAtZero = idx === 0;
    }
  };

  for (const cutoffRe of TELEGRAM_UNQUOTED_STRICT_CUTOFFS) {
    const m = cutoffRe.exec(rest);
    if (m) consider(m.index);
  }

  // Punctuation (comma, semicolon, sentence-end period, !, ?) only truncates when followed by empty, schedule/platform/ID, or explicit clause verb.
  for (const m of rest.matchAll(/[,;!?]|\.(?=$|\s)/g)) {
    const idx = m.index ?? 0;
    const after = rest.slice(idx + 1).trim();
    if (
      after === '' ||
      isPureTrailingScheduleOrPlatformSuffix(after) ||
      /^(?:gửi|để|tóm\s+tắt|tổng\s+hợp|báo\s+cáo|lấy|đọc)\b/iu.test(after)
    ) {
      consider(idx);
      break;
    }
  }

  // Parenthesized suffix: only strip standalone numeric chatId or explicit schedule/ID notes, not title qualifiers like (Daily) or (EU).
  for (const m of rest.matchAll(/(?:^|\s)\(([^()]*)\)/g)) {
    const idx = m.index ?? 0;
    const inner = (m[1] ?? '').trim();
    if (
      /^-\d{5,}$/.test(inner) ||
      /^(?:mỗi|hằng|hàng\s+(?:ngày|tuần|tháng)|vào\s+lúc|lúc\s+\d|định\s+kỳ|every\s+|at\s+\d|chat(?:_?id|\s+id)?\b)/iu.test(
        inner,
      )
    ) {
      consider(idx);
      break;
    }
  }

  return { origCut, cutStartedAtZero };
}

function parseUnquotedGroupTail(rest: string, hadConnector: boolean): TelegramGroupIntent {
  const { origCut, cutStartedAtZero } = findUnquotedCutoff(rest);
  if (
    origCut < rest.length &&
    !isValidPostQuoteRemainder(rest.slice(origCut), codePointBefore(rest, origCut))
  ) {
    return { kind: 'ambiguous' };
  }
  const beforeCut = rest.slice(0, origCut);
  const cleaned = beforeCut
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-:–—"'“”‘’«»`]+|[-:–—"'“”‘’«»`]+$/g, '')
    .trim();

  if (!cleaned) {
    if (hadConnector) return { kind: 'ambiguous' };
    if (cutStartedAtZero && isPureTrailingScheduleOrPlatformSuffix(rest)) {
      return { kind: 'generic' };
    }
    return { kind: 'ambiguous' };
  }

  if (!/[\p{L}\p{N}]/u.test(cleaned)) {
    return { kind: 'ambiguous' };
  }

  if (/["“”«»`]/.test(beforeCut) || isUnquotedGroupPlaceholder(cleaned)) {
    return { kind: 'ambiguous' };
  }

  return { kind: 'named', title: cleaned };
}

function resolveUnquotedNamedGroupIntent(
  rest: string,
  hadConnector: boolean,
  allowedTitles: readonly string[],
): TelegramGroupIntent {
  const { folded, origEnd } = foldAndCollapseWithOffsets(rest);
  const matches: string[] = [];

  for (const candidate of allowedTitles) {
    const normTitle = normalizeTelegramGroupTitle(candidate);
    if (!normTitle || !folded.startsWith(normTitle)) continue;

    if (normTitle.length < folded.length) {
      const nextFoldedCp = folded.codePointAt(normTitle.length);
      const nextFoldedChar = nextFoldedCp === undefined ? '' : String.fromCodePoint(nextFoldedCp);
      if (/[\p{L}\p{N}_]/u.test(nextFoldedChar)) {
        continue;
      }
      const afterIdx = origEnd[normTitle.length - 1]!;
      const afterStart = rest.slice(afterIdx);
      if (!isValidPostQuoteRemainder(afterStart, codePointBefore(rest, afterIdx))) {
        continue;
      }
    }
    matches.push(candidate.trim());
  }

  if (matches.length === 1) {
    const matchedTitle = matches[0]!;
    if (isUnquotedGroupPlaceholder(matchedTitle)) {
      return { kind: 'ambiguous' };
    }
    return { kind: 'named', title: matchedTitle };
  }
  if (matches.length > 1) {
    return { kind: 'ambiguous' };
  }

  return parseUnquotedGroupTail(rest, hadConnector);
}

function resolveTailBody(
  rest: string,
  hadConnector: boolean,
  allowedTitles?: readonly string[],
  onQuotedTitle?: (end: number) => void,
): TelegramGroupIntent {
  if (!rest) {
    return hadConnector ? { kind: 'ambiguous' } : { kind: 'generic' };
  }
  if (/^[.,;!?]$/.test(rest.trim())) {
    return hadConnector ? { kind: 'ambiguous' } : { kind: 'generic' };
  }
  if (/^[.,;!?]/.test(rest)) {
    return { kind: 'ambiguous' };
  }

  const quoted = extractQuotedGroupIntent(rest, onQuotedTitle);
  if (quoted) return quoted;

  if (/^(?:\?{2,}|\.{2,}|[*_]{2,}|<[^>]*>|\[[^\]]*\]|\([^)]*\)|["'“”‘’«»`])/.test(rest)) {
    return { kind: 'ambiguous' };
  }

  if (!hadConnector && isPureTrailingScheduleOrPlatformSuffix(rest)) {
    return { kind: 'generic' };
  }

  if (allowedTitles !== undefined) {
    return resolveUnquotedNamedGroupIntent(rest, hadConnector, allowedTitles);
  }

  return parseUnquotedGroupTail(rest, hadConnector);
}

/**
 * Resolves the destination group intent from the intact raw tail after a group cue
 * (before `findUnquotedCutoff`), matching full allowed group titles on word boundaries
 * and requiring any remainder to be empty, terminal punctuation, or a pure trailing
 * schedule/platform/chatId suffix.
 */
export function resolveNamedGroupIntent(
  rawTail: string,
  allowedTitles: readonly string[],
): TelegramGroupIntent {
  const { rest, hadConnector } = skipLeadingCueModifiers(rawTail, false);
  return resolveTailBody(rest, hadConnector, allowedTitles);
}

type QuotedTitleSpan = { start: number; end: number };

function parseGroupTail(
  rawTail: string,
  cueIncludedSeparator: boolean,
  allowLeadingId: boolean,
  allowedTitles?: readonly string[],
  onQuotedTitle?: (span: QuotedTitleSpan) => void,
  offset = 0,
): TelegramGroupIntent {
  const { rest, hadConnector } = skipLeadingCueModifiers(rawTail, cueIncludedSeparator);
  const restOffset = offset + rawTail.length - rest.length;

  if (allowLeadingId && rest) {
    const idMatch = TELEGRAM_LEADING_ID_RE.exec(rest);
    if (idMatch) {
      const afterId = rest.slice(idMatch[0].length);
      const trimmedAfter = afterId.trim();
      const afterOffset = restOffset + idMatch[0].length + afterId.length - afterId.trimStart().length;
      if (!trimmedAfter || /^[.,;!?]$/.test(trimmedAfter)) {
        return { kind: 'generic' };
      }
      if (/^[,;]/.test(trimmedAfter)) {
        const afterPunct = trimmedAfter.slice(1).trim();
        if (afterPunct && isPureTrailingScheduleOrPlatformSuffix(afterPunct, ' ')) {
          return { kind: 'generic' };
        }
        return parseGroupTail(trimmedAfter.slice(1), true, false, allowedTitles, onQuotedTitle, afterOffset + 1);
      }
      if (isPureTrailingScheduleOrPlatformSuffix(trimmedAfter, ' ')) {
        return { kind: 'generic' };
      }
      if (trimmedAfter.startsWith('(')) {
        const closeParen = findParenthesizedGroupEnd(trimmedAfter.slice(1));
        if (closeParen === -1) return { kind: 'ambiguous' };
        const inside = trimmedAfter.slice(1, 1 + closeParen).trim();
        const afterParenRaw = trimmedAfter.slice(2 + closeParen);
        if (!isValidPostQuoteRemainder(afterParenRaw, ')')) {
          return { kind: 'ambiguous' };
        }
        if (!inside || !/[\p{L}\p{N}]/u.test(inside)) return { kind: 'ambiguous' };
        if (isPureTrailingScheduleOrPlatformSuffix(inside, '(')) return { kind: 'generic' };
        return parseGroupTail(trimmedAfter.slice(1, 1 + closeParen), false, false, allowedTitles, onQuotedTitle, afterOffset + 1);
      }
      return parseGroupTail(trimmedAfter, false, false, allowedTitles, onQuotedTitle, afterOffset);
    }
  }

  return resolveTailBody(rest, hadConnector, allowedTitles, (end) =>
    onQuotedTitle?.({ start: restOffset, end: restOffset + end }),
  );
}

function findGroupCueList(folded: string): Array<{ start: number; end: number; nounPos: number; inParens: boolean }> {
  const cues = findDestinationGroupCues(folded);
  if (
    cues.length === 0 &&
    /^(?:nhom|group|kenh|channel)(?![a-z0-9_])/i.test(folded) &&
    !/\b(?:tong\s+hop|tom\s+tat|bao\s+cao|doc|lay|gui|vao|den|toi|sang|qua|len|ve)\b/i.test(folded)
  ) {
    const m = /^(?:nhom|group|kenh|channel)/i.exec(folded)!;
    return [{ start: 0, end: m[0].length, nounPos: 0, inParens: false }];
  }
  return cues;
}

function parseTelegramGroupIntentInternal(
  request: string,
  allowedTitles?: readonly string[],
  onQuotedTitle?: (span: QuotedTitleSpan) => void,
): TelegramGroupIntent {
  const normalized = normalizeTelegramRequest(request);
  if (!normalized) return { kind: 'none' };

  const { folded, origStart } = foldWithOffsets(normalized);
  if (hasAdditionalGroupCue(folded)) {
    return { kind: 'ambiguous' };
  }

  const cues = findGroupCueList(folded);

  if (cues.length === 0) return { kind: 'none' };
  if (cues.length > 1) return { kind: 'ambiguous' };

  const cue = cues[0]!;
  const cueText = folded.slice(cue.start, cue.end);
  const cueIncludedSeparator = /[:=]\s*$/.test(cueText);
  const tailOffset = origStart[cue.end] ?? normalized.length;
  const rawTail = normalized.slice(tailOffset);

  if (cue.inParens) {
    const closeIdx = findParenthesizedGroupEnd(rawTail);
    if (closeIdx === -1) return { kind: 'ambiguous' };
    const afterParenRaw = rawTail.slice(closeIdx + 1);
    if (!isValidPostQuoteRemainder(afterParenRaw, ')')) {
      return { kind: 'ambiguous' };
    }
    return parseGroupTail(rawTail.slice(0, closeIdx), cueIncludedSeparator, true, allowedTitles, onQuotedTitle, tailOffset);
  }

  return parseGroupTail(rawTail, cueIncludedSeparator, true, allowedTitles, onQuotedTitle, tailOffset);
}

/**
 * Extracts explicit destination group intent from a schedule request without
 * falling back to whole-request substring matching.
 */
export function parseTelegramGroupIntent(request: string): TelegramGroupIntent {
  return parseTelegramGroupIntentInternal(request);
}

interface ScannedTelegramChatIdMatch {
  id: string;
  start: number;
  end: number;
  wrapStart: number;
  wrapEnd: number;
}

const TELEGRAM_DEST_PREP_ID_RE = new RegExp(
  `(?:^|[\\s,.;:!?()[\\]"'“”‘’«»\\\`\\-–—])(?:${TELEGRAM_GROUP_DEST_PREP_PATTERN})\\s+(?:telegram(?:\\s*[:=\\-–—]?\\s*|\\s+))?(?:\\(\\s*)?-*(-\\d+)`,
  'gi',
);

const TELEGRAM_LABELED_CHAT_ID_RE = new RegExp(
  String.raw`(?<![\p{L}\p{M}\p{N}_])(?:(?:có|co)\s+)?(?:${TELEGRAM_CHAT_ID_LABEL}(?![\p{L}\p{M}_])|(?<bare>chat)(?![\p{L}\p{M}_]))`,
  'giu',
);
const TELEGRAM_LABELED_ID_VALUE_RE = new RegExp(`^${TELEGRAM_ID_VALUE}`, 'u');
const TELEGRAM_CHAT_DESTINATION_PREFIX_RE = new RegExp(
  String.raw`(?:^|[\s,;:(])(?:${TELEGRAM_GROUP_DEST_PREP_PATTERN}|dich\s+nhan(?:\s+la)?)(?:\s+telegram)?[\s:=(]*$`,
  'i',
);
const TELEGRAM_CHAT_SOURCE_PREFIX_RE =
  /(?:^|[\s,;:(])(?:tu|from)(?:\s+(?:telegram|chat|cuoc\s+tro\s+chuyen|doan\s+chat|nhom|kenh|conversation|group|channel))*[\s:=(]*$/i;
const TELEGRAM_PERSONAL_CHAT_RE =
  /^\s+(?:riêng|rieng|cá\s+nhân|ca\s+nhan)(?:\s+telegram)?(?:\s+(?:của|cua|cho)\s+(?:tôi|toi))?(?![\p{L}\p{M}\p{N}_])/iu;
const TELEGRAM_CHAT_SOURCE_WINDOW_RE =
  /^\s+\d{1,4}\s*(?:h|giờ|gio|phút|phut|ngày|ngay|tuần|tuan|tháng|thang)\s+(?:qua|gần\s+nhất|gan\s+nhat)(?![\p{L}\p{M}\p{N}_])/iu;

const TELEGRAM_NON_DEST_CLAUSE_BOUNDARY_RE =
  /(?:^|[,;\n])\s*(?:tổng\s+hợp|tóm\s+tắt|bao\s+gồm|gồm|lọc|đọc|lấy|gửi\s+kèm|kèm\s+theo|với\s+(?:nội\s+dung|thẻ|issue|ticket)|nội\s+dung|thẻ|issue|ticket)(?![\p{L}\p{M}\p{N}_])/iu;

function expandParenWrapper(normalized: string, start: number, end: number): { wrapStart: number; wrapEnd: number } {
  const before = normalized.slice(0, start);
  const after = normalized.slice(end);
  const openMatch = /\(\s*$/.exec(before);
  const closeMatch = /^\s*\)/.exec(after);
  if (openMatch && closeMatch) {
    return {
      wrapStart: start - openMatch[0].length,
      wrapEnd: end + closeMatch[0].length,
    };
  }
  return { wrapStart: start, wrapEnd: end };
}

function scanTelegramChatIds(request: string, quotedTitle?: QuotedTitleSpan): {
  ids: string[];
  invalidDestinationId: boolean;
  matches: ScannedTelegramChatIdMatch[];
} {
  const normalized = normalizeTelegramRequest(request);
  const ids = new Set<string>();
  const matches: ScannedTelegramChatIdMatch[] = [];
  const seenRanges = new Set<string>();
  let invalidDestinationId = false;
  const inQuotedTitle = (start: number, end: number) =>
    quotedTitle !== undefined && start >= quotedTitle.start && end <= quotedTitle.end;

  const recordValid = (rawId: string, idStart: number, idEnd: number, matchStart: number, matchEnd: number) => {
    const key = `${idStart}:${idEnd}`;
    if (seenRanges.has(key)) return;
    seenRanges.add(key);
    const id = normalizeTelegramChatId(rawId);
    ids.add(id);
    const { wrapStart, wrapEnd } = expandParenWrapper(normalized, matchStart, matchEnd);
    matches.push({ id, start: idStart, end: idEnd, wrapStart, wrapEnd });
  };

  // A label is explicit destination intent even when its value is missing or malformed.
  for (const m of normalized.matchAll(TELEGRAM_LABELED_CHAT_ID_RE)) {
    const matchStart = m.index!;
    const labelEnd = matchStart + m[0].length;
    if (inQuotedTitle(matchStart, labelEnd)) continue;
    const afterLabel = normalized.slice(labelEnd);
    const prefix = foldVietnamese(normalized.slice(0, matchStart));
    if (m.groups?.bare) {
      const isDestination = TELEGRAM_CHAT_DESTINATION_PREFIX_RE.test(prefix);
      if (!isDestination) {
        // Only a recognized source window may bypass validation of a numeric value.
        if (TELEGRAM_CHAT_SOURCE_WINDOW_RE.test(afterLabel)) continue;
        if (!/^\s*(?:[:=#+-]|\p{N})/u.test(afterLabel)) continue;
      } else {
        // Personal chat phrases are handled by the resolver's account and scope checks.
        const personal = TELEGRAM_PERSONAL_CHAT_RE.exec(afterLabel);
        if (personal && isValidPostQuoteRemainder(afterLabel.slice(personal[0].length))) continue;
      }
    }
    // A source chat must never become the recipient of a scheduled digest.
    if (TELEGRAM_CHAT_SOURCE_PREFIX_RE.test(prefix)) {
      invalidDestinationId = true;
      continue;
    }
    const value = TELEGRAM_LABELED_ID_VALUE_RE.exec(afterLabel);
    if (!value) {
      invalidDestinationId = true;
      continue;
    }
    const rawId = value[1]!;
    const idEnd = labelEnd + value[0].length;
    const idStart = idEnd - rawId.length;
    if (!hasValidTelegramIdBoundaries(normalized, idStart, idEnd) || !TELEGRAM_CHAT_ID_PATTERN.test(rawId)) {
      invalidDestinationId = true;
      continue;
    }
    recordValid(rawId, idStart, idEnd, matchStart, idEnd);
  }

  // 2. Standalone negative IDs with valid boundaries anywhere in the request.
  for (const m of normalized.matchAll(/(-\d{5,})/g)) {
    const rawId = m[1];
    if (!rawId || m.index === undefined) continue;
    const idStart = m.index;
    const idEnd = m.index + rawId.length;
    if (inQuotedTitle(idStart, idEnd) || !hasValidTelegramIdBoundaries(normalized, idStart, idEnd)) {
      continue;
    }
    if (!TELEGRAM_CHAT_ID_PATTERN.test(rawId)) {
      continue;
    }
    recordValid(rawId, idStart, idEnd, idStart, idEnd);
  }

  // 3. Flag malformed negative IDs only inside destination prep cues or group destination spans
  //    so ticket keys like OPS-12345 outside destination cues are never rejected.
  const { folded, origStart } = foldWithOffsets(normalized);
  const destPrepRe = new RegExp(TELEGRAM_DEST_PREP_ID_RE.source, TELEGRAM_DEST_PREP_ID_RE.flags);
  for (const m of folded.matchAll(destPrepRe)) {
    const rawId = m[1];
    if (!rawId || m.index === undefined) continue;
    const foldedIdStart = m.index + m[0].length - rawId.length;
    const idStart = origStart[foldedIdStart]!;
    const idEnd = idStart + rawId.length;
    if (inQuotedTitle(idStart, idEnd)) continue;
    if (
      rawId.length < 6 ||
      !hasValidTelegramIdBoundaries(normalized, idStart, idEnd) ||
      !TELEGRAM_CHAT_ID_PATTERN.test(rawId)
    ) {
      invalidDestinationId = true;
    }
  }

  const cues = findGroupCueList(folded);
  for (const cue of cues) {
    const tailStart = origStart[cue.end] ?? normalized.length;
    const tail = normalized.slice(tailStart);
    let tailEnd = tail.length;
    if (cue.inParens) {
      const closeIdx = findParenthesizedGroupEnd(tail);
      if (closeIdx !== -1) tailEnd = closeIdx;
    } else {
      const clauseMatch = TELEGRAM_NON_DEST_CLAUSE_BOUNDARY_RE.exec(tail);
      if (clauseMatch && clauseMatch.index > 0) tailEnd = clauseMatch.index;
    }
    const spanText = normalized.slice(tailStart, tailStart + tailEnd);
    for (const m of spanText.matchAll(/(-\d{5,})/g)) {
      const rawId = m[1];
      if (!rawId || m.index === undefined) continue;
      const idStart = tailStart + m.index;
      const idEnd = idStart + rawId.length;
      if (inQuotedTitle(idStart, idEnd)) continue;
      if (!hasValidTelegramIdBoundaries(normalized, idStart, idEnd) || !TELEGRAM_CHAT_ID_PATTERN.test(rawId)) {
        invalidDestinationId = true;
      }
    }
  }

  return { ids: [...ids], invalidDestinationId, matches };
}

function hasInvalidTrailingAfterExplicitChatId(
  normalized: string,
  explicitId: string,
  matches: readonly ScannedTelegramChatIdMatch[],
): boolean {
  const idMatches = matches.filter((m) => m.id === explicitId);
  if (idMatches.length === 0) return true;
  for (const m of idMatches) {
    if (!isValidPostQuoteRemainder(normalized.slice(m.wrapEnd), codePointBefore(normalized, m.wrapEnd))) {
      return true;
    }
  }
  return false;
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
    const normalizedRequest = normalizeTelegramRequest(requestText);
    const selectedGroups = verifiedChats.filter((c) => c.chatId.startsWith('-'));
    const allowedGroupTitles = selectedGroups.map((c) => c.title).filter((t) => t.length > 0);
    let quotedTitle: QuotedTitleSpan | undefined;
    const groupIntent = parseTelegramGroupIntentInternal(normalizedRequest, allowedGroupTitles, (span) => {
      quotedTitle = span;
    });
    const scannedChatIds = scanTelegramChatIds(normalizedRequest, quotedTitle);
    if (scannedChatIds.invalidDestinationId) {
      return {
        ok: false,
        reason: 'Yêu cầu nêu chatId Telegram không hợp lệ. Hãy chỉ định chính xác chatId.',
      };
    }

    const explicitIds = scannedChatIds.ids;
    const foldedRequest = foldVietnamese(normalizedRequest).replace(/\s+/g, ' ');
    const privateChat = verifiedChats.find((c) => c.chatId === telegramUserId);

    const mentionsPersonal =
      foldedRequest.includes('telegram cua toi') ||
      foldedRequest.includes('ca nhan') ||
      foldedRequest.includes('rieng') ||
      foldedRequest.includes('cho toi');

    const mentionsAdditionalGroup = hasAdditionalGroupCue(foldedRequest);

    if (groupIntent.kind === 'ambiguous') {
      return {
        ok: false,
        reason: 'Yêu cầu nêu tên nhóm Telegram chưa rõ ràng hoặc có nhiều đích nhận. Hãy nêu chính xác tên 1 nhóm được phép hoặc chatId.',
      };
    }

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
      const conflictsWithGroupPhrase =
        (groupIntent.kind === 'generic' && !explicitId.startsWith('-')) || mentionsAdditionalGroup;
      const hasInvalidTrailing =
        groupIntent.kind === 'none' &&
        hasInvalidTrailingAfterExplicitChatId(normalizedRequest, explicitId, scannedChatIds.matches);
      if (conflictsWithPersonal || conflictsWithGroupPhrase || hasInvalidTrailing) {
        return {
          ok: false,
          reason: 'Yêu cầu chứa nhiều đích nhận Telegram mâu thuẫn. Hãy chỉ định duy nhất một chatId.',
        };
      }
      const exactRes = verifyExactChatId(explicitId);
      if (!exactRes.ok) {
        return exactRes;
      }
      if (groupIntent.kind === 'named') {
        const expectedTitle = normalizeTelegramGroupTitle(groupIntent.title);
        const matchedGroup = selectedGroups.find((c) => c.chatId === explicitId);
        const groupTitleMatches = selectedGroups.filter(
          (c) => normalizeTelegramGroupTitle(c.title) === expectedTitle,
        );
        if (
          !explicitId.startsWith('-') ||
          !matchedGroup ||
          normalizeTelegramGroupTitle(matchedGroup.title) !== expectedTitle ||
          groupTitleMatches.length !== 1
        ) {
          return {
            ok: false,
            reason: `Tên nhóm '${groupIntent.title}' và chatId '${explicitId}' không khớp hoặc không duy nhất trong danh sách nhóm được phép.`,
          };
        }
      }
      return exactRes;
    }

    if (mentionsPersonal && groupIntent.kind !== 'none') {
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

    if (groupIntent.kind === 'named') {
      const expectedTitle = normalizeTelegramGroupTitle(groupIntent.title);
      if (!expectedTitle) {
        return {
          ok: false,
          reason: 'Hãy nêu rõ tên nhóm Telegram hoặc chatId hợp lệ nhận bản tin để bật chế độ tự gửi.',
        };
      }
      const matches = selectedGroups.filter(
        (c) => normalizeTelegramGroupTitle(c.title) === expectedTitle,
      );
      if (matches.length === 1) {
        const chosen = matches[0]!;
        const duplicateTitleCount = verifiedChats.filter(
          (c) => normalizeTelegramGroupTitle(c.title) === expectedTitle,
        ).length;
        if (duplicateTitleCount > 1) {
          return {
            ok: false,
            reason: `Tên cuộc trò chuyện Telegram '${chosen.title}' bị trùng. Hãy chỉ định chính xác chatId.`,
          };
        }
        return { ok: true, target: { chatId: chosen.chatId } };
      }
      if (matches.length > 1) {
        return {
          ok: false,
          reason: `Tên nhóm Telegram '${groupIntent.title}' bị trùng trong danh sách được phép. Hãy chỉ định chính xác chatId.`,
        };
      }
      return {
        ok: false,
        reason: `Không tìm thấy nhóm Telegram '${groupIntent.title}' trong danh sách được phép. Hãy nhập đúng tên nhóm được phép hoặc chỉ định chính xác chatId.`,
      };
    }

    if (groupIntent.kind === 'generic') {
      if (mentionsAdditionalGroup) {
        return {
          ok: false,
          reason: 'Yêu cầu nhắc nhiều nhóm Telegram. Hãy chỉ định duy nhất một nhóm hoặc chatId.',
        };
      }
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
