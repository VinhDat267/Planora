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

const TELEGRAM_GROUP_AMBIGUITY_RE =
  /(?:\b(?:va|hoac|hay)\s+(?:nhom|group|kenh|channel)\b|,\s*(?:nhom|group|kenh|channel)\b|\b(?:vao|den|toi|sang|qua|tren|cho|tai|into|to)\s+(?:cac|nhieu|hai|ba|all|both|multiple)\s+(?:nhom|group|kenh|channel)s?\b)/i;

const TELEGRAM_GROUP_CUE_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s,.;:!?()[\]"'“”‘’«»`\-–—])((?:(?:doi|chuyen)\s+sang|(?:gui|day)(?:\s+(?:vao|den|toi|sang|qua|tren|cho|tai))?|(?:vao|den|toi|sang|qua|tren|cho|tai)|into|to|in)\s+(?:nhom|group|kenh|channel))(?![a-z0-9_])/gi,
  /(?:^|[\s,.;:!?()[\]"'“”‘’«»`\-–—])((?:nhom|group)\s+telegram)(?![a-z0-9_])/gi,
  /(?:^|[\s,:;])((?:nhom|group|kenh|channel)\s*[:=])/gi,
  /(?:telegram\s*[:,\-–—]\s*)((?:nhom|group|kenh|channel))(?![a-z0-9_])/gi,
  /^((?:nhom|group|kenh|channel))(?=\s+["'“‘«`])/gi,
];

const TELEGRAM_UNQUOTED_ACCENTED_CUTOFFS: readonly RegExp[] = [
  /(?:^|\s)(?:mỗi|hằng|vào\s+lúc|lúc|định\s+kỳ|để|với|gồm|khi|theo|tóm\s+tắt|tổng\s+hợp|báo\s+cáo|tự\s+động|hôm\s+nay|ngày\s+mai|thứ\s+[2-7]|chủ\s+nhật)(?![\p{L}\p{N}_])/iu,
  /(?:^|\s)hàng\s+(?:ngày|tuần|tháng|năm|giờ|sáng|chiều|tối|trưa|đêm|thứ|chủ)(?![\p{L}\p{N}_])/iu,
  /(?:^|\s)(?:sáng|chiều|tối|trưa|đêm)\s+(?:nay|mai|ngày|thứ|chủ|lúc|\d)(?![\p{L}\p{N}_])/iu,
  /(?:^|\s)từ\s+(?:\d|hôm|ngày|thứ|chủ|sáng|chiều|tối|trưa|đêm|nay|tuần|tháng)(?![\p{L}\p{N}_])/iu,
];

const TELEGRAM_UNQUOTED_FOLDED_CUTOFFS: readonly RegExp[] = [
  /(?:^|\s)(?:co\s+)?chat\s*(?:id)?\s*[:=#]?\s*-?\d{5,}(?![a-z0-9_])/i,
  /(?:^|\s)\(\s*-?\d{5,}\s*\)/i,
  /\s-\d{5,}(?![a-z0-9_])/i,
  /(?:^|\s)(?:tren|qua|bang|o)\s+telegram(?![a-z0-9_])/i,
  /[,;!\n\[]|\.{2,}|\.(?=$|\s)|\?(?=$|\s)/,
  /(?:^|\s)\(\s*(?:-?\d{5,}|(?:moi|hang|luc|tu|khi|neu|de|every|daily|weekly|monthly|at\s+\d|chat)\b)/i,
  /(?:^|\s)(?:moi|hang)\s+(?:ngay|tuan|thang|nam|gio|sang|chieu|toi|trua|dem|thu|chu)(?![a-z0-9_])/i,
  /(?:^|\s)(?:vao\s+luc|luc|dinh\s+ky|tom\s+tat|tong\s+hop|bao\s+cao|tu\s+dong|hom\s+nay|ngay\s+mai|thu\s+[2-7]|chu\s+nhat|every|daily|weekly|monthly|each|at\s+\d|on\s+(?:mon|tue|wed|thu|fri|sat|sun))(?![a-z0-9_])/i,
  /(?:^|\s)(?:sang|chieu|toi|trua|dem)\s+(?:nay|mai|ngay|thu|chu|luc|\d)(?![a-z0-9_])/i,
  /(?:^|\s)tu\s+(?:\d|hom|ngay|thu|chu|sang|chieu|toi|trua|dem|nay|tuan|thang)(?![a-z0-9_])/i,
  /(?:^|\s)(?:de|voi|gom|khi|theo)\s+(?:tom|tong|bao|xem|theo|gui|nhan|doc|cap|loc|cac|nhung|tat|chi|noi|dung|ngay|gio|lich|the|card|issue)(?![a-z0-9_])/i,
  /(?:^|\s)(?:gui\s+(?:vao|len|den|toi|qua|sang)|(?:va|roi)\s+(?:gui|tom|tong|bao|tao|cap))(?![a-z0-9_])/i,
  /(?:^|\s)(?:\d{1,2}\s*(?:h(?:\d{1,2})?|gio)(?![a-z0-9_])|\d{1,2}:\d{2}(?![a-z0-9_]))/i,
];

const TELEGRAM_GROUP_PLACEHOLDER_RE =
  /^(?:gi\s+do|nao\s+do|nao|bat\s+ky|bat\s+cu|tuy\s+y|any|whichever|something|tbd|unknown|ten\s+nhom|group\s+name)$/;

function normalizeTelegramGroupTitle(title: string): string {
  return foldVietnamese(title).replace(/\s+/g, ' ').trim();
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

function lowerWithOffsets(normalized: string): { lowered: string; origStart: number[] } {
  const { text, origStart } = mapTextWithOffsets(normalized, (ch) => ch.toLowerCase());
  return { lowered: text, origStart };
}

function findDestinationGroupCues(folded: string): Array<{ start: number; end: number; nounPos: number }> {
  const rawCues: Array<{ start: number; end: number; nounPos: number }> = [];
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
      rawCues.push({ start, end, nounPos });
    }
  }

  rawCues.sort((a, b) => a.nounPos - b.nounPos || a.start - b.start || b.end - a.end);
  const deduped: Array<{ start: number; end: number; nounPos: number }> = [];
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
    const tgMatch = /^telegram(?=$|[\s:="'“‘«`\-–—.,;!?()[\]])/i.exec(foldedInitial);
    if (tgMatch) {
      const origCut = initialOrigStart[tgMatch[0].length] ?? rest.length;
      rest = rest.slice(origCut).trimStart();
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
    const { folded, origStart } = foldWithOffsets(rest);
    const wordMatch = /^(?:(?:co\s+)?ten\s+la|(?:co\s+)?ten|la|named|called)(?=$|[\s:="'“‘«`\-–—])/i.exec(folded);
    if (wordMatch) {
      hadConnector = true;
      const origCut = origStart[wordMatch[0].length] ?? rest.length;
      rest = rest.slice(origCut).trimStart();
      continue;
    }
    break;
  }

  return { rest, hadConnector };
}

function extractQuotedGroupIntent(rest: string): TelegramGroupIntent | null {
  const openQuote = rest[0];
  if (!openQuote) return null;
  const closeQuote = TELEGRAM_GROUP_QUOTE_PAIRS.get(openQuote);
  if (!closeQuote) return null;

  const closeIdx = rest.indexOf(closeQuote, 1);
  if (closeIdx === -1) {
    return { kind: 'ambiguous' };
  }
  const inner = rest.slice(1, closeIdx).replace(/\s+/g, ' ').trim();
  if (!inner || !/[\p{L}\p{N}]/u.test(inner)) {
    return { kind: 'ambiguous' };
  }
  const afterFolded = foldVietnamese(rest.slice(closeIdx + 1));
  if (/^(?:va|hoac|hay)\s+["'“‘«`]/.test(afterFolded) || /^,\s*["'“‘«`]/.test(afterFolded)) {
    return { kind: 'ambiguous' };
  }
  return { kind: 'named', title: inner };
}

/**
 * Extracts explicit destination group intent from a schedule request without
 * falling back to whole-request substring matching.
 */
export function parseTelegramGroupIntent(request: string): TelegramGroupIntent {
  const normalized = request
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .trim();
  if (!normalized) return { kind: 'none' };

  const { folded, origStart } = foldWithOffsets(normalized);
  if (TELEGRAM_GROUP_AMBIGUITY_RE.test(folded)) {
    return { kind: 'ambiguous' };
  }

  let cues = findDestinationGroupCues(folded);
  if (
    cues.length === 0 &&
    /^(?:nhom|group|kenh|channel)(?![a-z0-9_])/i.test(folded) &&
    !/\b(?:tong\s+hop|tom\s+tat|bao\s+cao|doc|lay|gui|vao|den|toi|sang|qua)\b/i.test(folded)
  ) {
    const m = /^(?:nhom|group|kenh|channel)/i.exec(folded)!;
    cues = [{ start: 0, end: m[0].length, nounPos: 0 }];
  }

  if (cues.length === 0) return { kind: 'none' };
  if (cues.length > 1) return { kind: 'ambiguous' };

  const cue = cues[0]!;
  const cueText = folded.slice(cue.start, cue.end);
  const cueIncludedSeparator = /[:=]\s*$/.test(cueText);
  const rawTail = normalized.slice(origStart[cue.end] ?? normalized.length);
  const { rest, hadConnector } = skipLeadingCueModifiers(rawTail, cueIncludedSeparator);

  if (!rest) {
    return hadConnector ? { kind: 'ambiguous' } : { kind: 'generic' };
  }

  const quoted = extractQuotedGroupIntent(rest);
  if (quoted) return quoted;

  const { folded: foldedRest, origStart: restOrigStart } = foldWithOffsets(rest);

  if (
    /^(?:-\d{5,}|(?:co\s+)?chat\s*(?:id)?\s*[:=#]?\s*-?\d{5,}|\(\s*-?\d{5,}\s*\))(?=$|[\s,.;:!?()[\]])/i.test(
      foldedRest,
    )
  ) {
    return { kind: 'generic' };
  }

  if (
    /^(?:\?{2,}|\.{2,}|[*_]{2,}|<[^>]*>|\[[^\]]*\]|\([^)]*\)|["'“”‘’«»`])/.test(rest)
  ) {
    return { kind: 'ambiguous' };
  }

  const { lowered: lowerRest, origStart: lowerOrigStart } = lowerWithOffsets(rest);
  let origCut = rest.length;
  let cutStartedAtZero = false;
  for (const cutoffRe of TELEGRAM_UNQUOTED_ACCENTED_CUTOFFS) {
    const m = cutoffRe.exec(lowerRest);
    if (m) {
      const candidateCut = lowerOrigStart[m.index] ?? rest.length;
      if (candidateCut < origCut) {
        origCut = candidateCut;
        if (m.index === 0) cutStartedAtZero = true;
      }
    }
  }
  for (const cutoffRe of TELEGRAM_UNQUOTED_FOLDED_CUTOFFS) {
    const m = cutoffRe.exec(foldedRest);
    if (m) {
      const candidateCut = restOrigStart[m.index] ?? rest.length;
      if (candidateCut < origCut) {
        origCut = candidateCut;
        if (m.index === 0) cutStartedAtZero = true;
      }
    }
  }

  const beforeCut = rest.slice(0, origCut);
  const cleaned = beforeCut
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-:–—"'“”‘’«»`]+|[-:–—"'“”‘’«»`]+$/g, '')
    .trim();

  if (!cleaned) {
    if (hadConnector) return { kind: 'ambiguous' };
    // Pure schedule/platform/chat-id starter or single trailing sentence punctuation -> generic cue.
    if (cutStartedAtZero || /^[,.;!?]$/.test(rest.trim())) {
      return { kind: 'generic' };
    }
    return { kind: 'ambiguous' };
  }

  if (!/[\p{L}\p{N}]/u.test(cleaned)) {
    return { kind: 'ambiguous' };
  }

  if (/["“”«»`]/.test(beforeCut) || TELEGRAM_GROUP_PLACEHOLDER_RE.test(normalizeTelegramGroupTitle(cleaned))) {
    return { kind: 'ambiguous' };
  }

  return { kind: 'named', title: cleaned };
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
    const groupIntent = parseTelegramGroupIntent(requestText);

    const mentionsPersonal =
      foldedRequest.includes('telegram cua toi') ||
      foldedRequest.includes('ca nhan') ||
      foldedRequest.includes('rieng') ||
      foldedRequest.includes('cho toi');

    const mentionsAdditionalGroup =
      /\b(?:va|hoac)\s+(?:nhom|group|kenh|channel)\b/i.test(foldedRequest) ||
      /,\s*(?:nhom|group|kenh|channel)\b/i.test(foldedRequest);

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
      if (conflictsWithPersonal || conflictsWithGroupPhrase) {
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
        const matchedChat = verifiedChats.find((c) => c.chatId === explicitId);
        const titleMatchesInVerified = verifiedChats.filter(
          (c) => normalizeTelegramGroupTitle(c.title) === expectedTitle,
        );
        if (
          !explicitId.startsWith('-') ||
          !matchedChat ||
          normalizeTelegramGroupTitle(matchedChat.title) !== expectedTitle ||
          titleMatchesInVerified.length !== 1
        ) {
          return {
            ok: false,
            reason: `Tên nhóm '${groupIntent.title}' và chatId '${explicitId}' không khớp hoặc không duy nhất trong danh sách được phép.`,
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
