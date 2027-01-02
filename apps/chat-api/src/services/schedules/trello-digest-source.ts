import {
  TRELLO_SERVICE,
  isPlainObject,
  type DigestSourceCapability,
  type DigestSourceReadContext,
  type DigestSourceReadResult,
  type ScheduleRecurrence,
} from '@wap/tool-schemas';
import { trelloSignal } from '../trello/failure.js';
import type { GenericDigestSourceParamsResolver } from './generic-digest-binding-resolver.js';

const TRELLO_ID = TRELLO_SERVICE.id;
export const TRELLO_DIGEST_PER_BOARD_FETCH_LIMIT = 50;
export const TRELLO_DIGEST_PER_CATEGORY_DISPLAY_LIMIT = 15;
export const TRELLO_DIGEST_DONE_LIST_LOOKUP_LIMIT = 10;
const TRELLO_READ_TIMEOUT_MS = 10_000;

/**
 * Accept a clear completion label with cosmetic prefixes or a sprint qualifier.
 * Strip prefixes in separate passes so punctuation and bracketed tags are unambiguous.
 */
const DONE_LIST_NAME_REGEX =
  /^(?:done|completed?|xong|hoàn\s+thành|đã\s+xong)(?:[\s\p{P}\p{S}\p{M}]+(?:(?:this|last)\s+sprint|sprint\s+\d+))?[\s\p{P}\p{S}\p{M}]*$/iu;
const BRACKETED_LIST_PREFIX_REGEX = /^(?:[\s\p{S}\p{M}]*\[[^\]\r\n]*\])+/u;
/** Negated names ("Not done", "Chưa xong", "Không hoàn thành", "Not yet done") are open work. */
const NEGATED_DONE_LIST_NAME_REGEX =
  /(?:^|[^\p{L}\p{N}])(?:not|un|in|chưa|không|ko|never)(?:[\s\-_]+(?:yet|được|có|đã))?[\s\-_]*(?:done|completed?|xong|hoàn\s*thành)(?:$|[^\p{L}\p{N}])/iu;

export function isTrelloDoneListName(name: unknown): boolean {
  const normalized = String(name ?? '').normalize('NFC');
  if (NEGATED_DONE_LIST_NAME_REGEX.test(normalized)) return false;
  const matchesStatus = (label: string) =>
    DONE_LIST_NAME_REGEX.test(
      label.replace(/^[\s\p{P}\p{S}\p{M}]+/u, '').replace(/^\p{N}+[\s\p{P}\p{S}\p{M}]+/u, ''),
    );
  return matchesStatus(normalized) || matchesStatus(normalized.replace(BRACKETED_LIST_PREFIX_REGEX, ''));
}

/** Window for the "completed recently" section: weekly schedules look back 7 days, others 24h. */
export function trelloCompletedWindowHours(recurrence: ScheduleRecurrence | null | undefined): number {
  return recurrence?.type === 'weekly' ? 168 : 24;
}

function isRetryableTrelloReadError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'TimeoutError') return true;
  if (!error || typeof error !== 'object' || !('category' in error)) return false;
  return error.category === 'NETWORK' || error.category === 'SERVER_ERROR' || error.category === 'RATE_LIMIT';
}

function isTrelloReadAuthError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('category' in error)) return false;
  return error.category === 'AUTH_ERROR' || error.category === 'PERMISSION_DENIED';
}

export interface SharedTrelloCardDigestItem {
  boardId?: string;
  boardName: string;
  id: string;
  name: string;
  url: string;
  due?: string | null;
  assigneeIds?: string[];
}

export interface TrelloDigestSnapshot {
  overdueCards: SharedTrelloCardDigestItem[];
  dueSoonCards: SharedTrelloCardDigestItem[];
  unassignedCards: SharedTrelloCardDigestItem[];
  completedCards: SharedTrelloCardDigestItem[];
  scannedCount: number;
  uniqueScannedCount: number;
  duplicateCountDropped: number;
  truncatedByFetchLimit: boolean;
  scanComplete: boolean;
  matchedOverdueCount: number;
  matchedDueSoonCount: number;
  matchedUnassignedCount: number;
  matchedNoDueCount: number;
  matchedCompletedCount: number;
  completedUnknownTimeCount: number;
  doneListLookupFailedBoards: number;
  doneListLookupCappedBoards: number;
  completedWindowHours: number;
  dueSoonHours: number;
}

/**
 * Shared pure reader & classifier used by BOTH legacy `trello-digest-runner.ts`
 * and V1 `createTrelloDigestSource`. Strictly anchored at `dueAt` and
 * `trelloCompletedWindowHours(recurrence)` (never worker clock).
 */
export async function readTrelloDigestSnapshot(input: {
  adapter: { execute: (tool: string, args: any, options?: any) => Promise<any> };
  boards: ReadonlyArray<{ id: string; name: string }>;
  dueAt: Date;
  recurrence: ScheduleRecurrence;
  dueSoonHours: number;
  signal: AbortSignal;
}): Promise<TrelloDigestSnapshot | { invalidCardsResponse: true }> {
  const nowMs = input.dueAt.getTime();
  const dueSoonHours = Math.min(168, Math.max(1, input.dueSoonHours || 24));
  const dueSoonLimitMs = nowMs + dueSoonHours * 3600_000;
  const completedWindowHours = trelloCompletedWindowHours(input.recurrence);
  const completedSinceMs = nowMs - completedWindowHours * 3600_000;

  const overdueCards: SharedTrelloCardDigestItem[] = [];
  const dueSoonCards: SharedTrelloCardDigestItem[] = [];
  const unassignedCards: SharedTrelloCardDigestItem[] = [];
  const completedCards: SharedTrelloCardDigestItem[] = [];

  const seenCardIds = new Set<string>();
  let scannedCount = 0;
  let uniqueScannedCount = 0;
  let duplicateCountDropped = 0;
  let truncatedByFetchLimit = false;
  let matchedOverdueCount = 0;
  let matchedDueSoonCount = 0;
  let matchedUnassignedCount = 0;
  let matchedNoDueCount = 0;
  let matchedCompletedCount = 0;
  let completedUnknownTimeCount = 0;
  let doneListLookupFailedBoards = 0;
  let doneListLookupCappedBoards = 0;
  let everyBoardFullyListed = true;

  for (const board of input.boards) {
    input.signal.throwIfAborted();
    const cards = await input.adapter.execute(
      `${TRELLO_ID}.search_cards`,
      { query: '', boardId: board.id, limit: TRELLO_DIGEST_PER_BOARD_FETCH_LIMIT },
      { signal: trelloSignal(TRELLO_READ_TIMEOUT_MS, input.signal), boardId: board.id },
    );
    if (!Array.isArray(cards)) {
      return { invalidCardsResponse: true };
    }

    const doneListIds = new Set<string>();
    try {
      const lists = await input.adapter.execute(
        `${TRELLO_ID}.search_lists`,
        { boardId: board.id, query: '', limit: TRELLO_DIGEST_DONE_LIST_LOOKUP_LIMIT },
        { signal: trelloSignal(TRELLO_READ_TIMEOUT_MS, input.signal), boardId: board.id },
      );
      if (Array.isArray(lists)) {
        if (lists.length >= TRELLO_DIGEST_DONE_LIST_LOOKUP_LIMIT) doneListLookupCappedBoards++;
        for (const l of lists) {
          if (l && typeof l === 'object' && l.id && isTrelloDoneListName(l.name)) {
            doneListIds.add(String(l.id));
          }
        }
      } else {
        doneListLookupFailedBoards++;
      }
    } catch (listErr) {
      if (input.signal.aborted || isRetryableTrelloReadError(listErr) || isTrelloReadAuthError(listErr)) {
        throw listErr;
      }
      doneListLookupFailedBoards++;
    }

    const scanMeta = (cards as any)?.scanMetadata;
    const hasScanMeta = Boolean(scanMeta && typeof scanMeta === 'object');
    if (scanMeta?.prefixCapReached !== false || scanMeta?.truncatedByLimit !== false) {
      everyBoardFullyListed = false;
    }
    if (hasScanMeta) {
      scannedCount +=
        typeof scanMeta.scannedCount === 'number' ? scanMeta.scannedCount : cards.length;
      if (typeof scanMeta.duplicateCountDropped === 'number') {
        duplicateCountDropped += scanMeta.duplicateCountDropped;
      }
      if (scanMeta.prefixCapReached === true || scanMeta.truncatedByLimit === true) {
        truncatedByFetchLimit = true;
      }
    } else {
      scannedCount += cards.length;
      if (cards.length >= TRELLO_DIGEST_PER_BOARD_FETCH_LIMIT) {
        truncatedByFetchLimit = true;
      }
    }

    for (const c of cards) {
      const cardId = String(c?.id ?? '');
      if (!cardId) continue;
      if (seenCardIds.has(cardId)) {
        if (!hasScanMeta) {
          duplicateCountDropped++;
        }
        continue;
      }
      seenCardIds.add(cardId);
      uniqueScannedCount++;

      const assigneeIds = Array.isArray(c.idMembers)
        ? c.idMembers.map((id: any) => String(id ?? '').trim()).filter(Boolean)
        : [];
      const item: SharedTrelloCardDigestItem = {
        boardId: board.id,
        boardName: board.name,
        id: cardId,
        name: String(c.name ?? ''),
        url: String(c.url ?? ''),
        due: typeof c.due === 'string' ? c.due : null,
        ...(assigneeIds.length > 0 ? { assigneeIds } : {}),
      };

      const inDoneList = doneListIds.has(String(c?.listId ?? c?.idList ?? ''));
      if (c?.dueComplete === true || inDoneList) {
        const activityMs =
          typeof c.dateLastActivity === 'string' ? Date.parse(c.dateLastActivity) : Number.NaN;
        if (Number.isNaN(activityMs)) {
          completedUnknownTimeCount++;
        } else if (activityMs >= completedSinceMs && activityMs <= nowMs) {
          matchedCompletedCount++;
          if (completedCards.length < TRELLO_DIGEST_PER_CATEGORY_DISPLAY_LIMIT) {
            completedCards.push({ ...item, due: null });
          }
        }
        continue;
      }

      let hasValidDue = false;
      if (typeof c.due === 'string' && c.due) {
        const dueMs = Date.parse(c.due);
        if (!Number.isNaN(dueMs)) {
          hasValidDue = true;
          if (dueMs < nowMs) {
            matchedOverdueCount++;
            if (overdueCards.length < TRELLO_DIGEST_PER_CATEGORY_DISPLAY_LIMIT) {
              overdueCards.push(item);
            }
          } else if (dueMs <= dueSoonLimitMs) {
            matchedDueSoonCount++;
            if (dueSoonCards.length < TRELLO_DIGEST_PER_CATEGORY_DISPLAY_LIMIT) {
              dueSoonCards.push(item);
            }
          }
        }
      }
      if (!hasValidDue) {
        matchedNoDueCount++;
      }

      const members = Array.isArray(c.idMembers) ? c.idMembers : [];
      if (members.length === 0) {
        matchedUnassignedCount++;
        if (unassignedCards.length < TRELLO_DIGEST_PER_CATEGORY_DISPLAY_LIMIT) {
          unassignedCards.push(item);
        }
      }
    }
  }

  return {
    overdueCards,
    dueSoonCards,
    unassignedCards,
    completedCards,
    scannedCount,
    uniqueScannedCount,
    duplicateCountDropped,
    truncatedByFetchLimit,
    scanComplete: everyBoardFullyListed && !truncatedByFetchLimit,
    matchedOverdueCount,
    matchedDueSoonCount,
    matchedUnassignedCount,
    matchedNoDueCount,
    matchedCompletedCount,
    completedUnknownTimeCount,
    doneListLookupFailedBoards,
    doneListLookupCappedBoards,
    completedWindowHours,
    dueSoonHours,
  };
}

const WRITE_INTENT_REGEX =
  /(?:^|\s)(tạo\s+thẻ|tạo\s+card|thêm\s+thẻ|thêm\s+card|sửa\s+thẻ|cập\s+nhật\s+thẻ|đóng\s+thẻ|lưu\s+trữ\s+thẻ|di\s+chuyển\s+thẻ|gán\s+thành\s+viên|create\s+card|update\s+card|archive\s+card|move\s+card|add\s+checklist)(?=$|\s|[.,;!?])/i;

const GENERIC_BOARD_PHRASE_REGEX =
  /^(?:trello|các\s+bảng|tất\s+cả(?:\s+các)?\s+bảng|mọi\s+bảng|của\s+tôi|nhóm|tổ\s+chức|tin|báo\s+cáo|dự\s+án|công\s+việc|hiện\s+tại|đang\s+có)(?:\b|\s|$)/i;

function extractExplicitBoardTarget(request: string): string | null {
  const quotedMatch = request.match(/(?:bảng|board)\s*(?:trello\s*)?["'“”‘’]([^"'“”‘’]{1,80})["'“”‘’]/i);
  if (quotedMatch?.[1]?.trim()) {
    return quotedMatch[1].trim();
  }
  const unquotedMatch = request.match(
    /(?:trên|từ|của|cho|ở|về|tóm\s+tắt|báo\s+cáo|kiểm\s+tra|quét)?\s*(?:bảng|board)\s+([^\n.;!?#]{1,100}?)(?=\s+(?:gửi|vào|qua|sang|tới|đến|lên|kênh|slack|telegram|mỗi|hàng|lúc|vào\s+lúc|trong\s+\d|sắp\s+đến\s+hạn|quá\s+hạn|chưa\s+gán)|[.;!?]|$)/i,
  );
  const candidate = unquotedMatch?.[1]?.trim();
  if (!candidate) return null;
  if (GENERIC_BOARD_PHRASE_REGEX.test(candidate)) return null;
  return candidate;
}

function parseDueSoonHours(
  request: string,
): { ok: true; hours: number } | { ok: false; reason: string } {
  const prefixHorizon = request.match(
    /(?:trong(?:\s+vòng)?|sắp\s+đến\s+hạn(?:\s+trong)?|đến\s+hạn(?:\s+trong)?|hạn\s+trong|vòng)\s*(-?\d{1,3})\s*(?:giờ|tiếng|h)(?=$|[^\p{L}\p{N}_])/iu,
  );
  if (prefixHorizon?.[1]) {
    const parsed = Number.parseInt(prefixHorizon[1], 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 168) {
      return {
        ok: false,
        reason: 'Khoảng thời gian sắp đến hạn (dueSoonHours) phải từ 1 đến 168 giờ.',
      };
    }
    return { ok: true, hours: parsed };
  }
  const suffixHorizon = request.match(
    /(?<!lúc\s)(?<!vào\s)\b(-?\d{1,3})\s*(?:giờ|tiếng|h)\s*(?:tới|tiếp\s+theo|nữa|sắp\s+tới)(?=$|[^\p{L}\p{N}_])/iu,
  );
  if (suffixHorizon?.[1]) {
    const parsed = Number.parseInt(suffixHorizon[1], 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 168) {
      return {
        ok: false,
        reason: 'Khoảng thời gian sắp đến hạn (dueSoonHours) phải từ 1 đến 168 giờ.',
      };
    }
    return { ok: true, hours: parsed };
  }
  return { ok: true, hours: 24 };
}

function isTimeOnlyScheduleUpdate(request: string): boolean {
  const lower = request.toLowerCase();
  return (
    /(?:đổi|sửa|chỉnh|cập nhật)\s*(?:lại\s*)?(?:giờ|thời gian|lịch chạy|tần suất)/.test(lower) &&
    !extractExplicitBoardTarget(request) &&
    !/(?:trong(?:\s+vòng)?|hạn\s+trong)\s*-?\d{1,3}\s*(?:giờ|tiếng|h)\b/i.test(lower)
  );
}

export interface TrelloDigestDeps {
  trelloConnection?: (userId: string, scopeId?: string) => Promise<any>;
  getAdapter?: (serviceName: string, context?: any) => Promise<any> | any;
}

export function normalizeTrelloDigestParams(
  params: Record<string, unknown>,
): Record<string, unknown> {
  const rawBoardIds = Array.isArray(params.boardIds) ? params.boardIds : [];
  const seen = new Set<string>();
  const boardIds: string[] = [];
  for (const id of rawBoardIds) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    boardIds.push(trimmed);
  }
  boardIds.sort((a, b) => a.localeCompare(b));
  const dueSoonHours = params.dueSoonHours === undefined ? 24 : params.dueSoonHours;
  return { boardIds, dueSoonHours };
}

export function validateTrelloDigestParams(params: Record<string, unknown>): string | null {
  if (!isPlainObject(params)) {
    return 'Tham số nguồn Trello không hợp lệ.';
  }
  const { boardIds, dueSoonHours } = params;
  if (!Array.isArray(boardIds) || boardIds.length < 1 || boardIds.length > 5) {
    return 'Cần chọn từ 1 đến 5 bảng Trello hợp lệ.';
  }
  const seen = new Set<string>();
  for (const id of boardIds) {
    if (typeof id !== 'string' || !id.trim()) {
      return `ID bảng Trello '${String(id)}' không hợp lệ.`;
    }
    const trimmed = id.trim();
    if (seen.has(trimmed)) {
      return `ID bảng Trello '${trimmed}' bị trùng lặp.`;
    }
    seen.add(trimmed);
  }
  if (
    typeof dueSoonHours !== 'number' ||
    !Number.isInteger(dueSoonHours) ||
    dueSoonHours < 1 ||
    dueSoonHours > 168
  ) {
    return 'Giá trị dueSoonHours phải là số nguyên từ 1 đến 168 giờ.';
  }
  return null;
}

function resolveScopeId(
  workspaceMode: 'personal' | 'organization',
  userId: string,
  workspaceId: string | null,
): string | null {
  if (workspaceMode === 'organization') {
    return workspaceId && workspaceId.trim() ? workspaceId.trim() : null;
  }
  return userId && userId.trim() ? `personal:${userId.trim()}` : null;
}

function normalizeMemberBoards(trello: any): Array<{ boardId: string; boardName: string }> {
  const raw: any[] =
    Array.isArray(trello?.memberBoards) && trello.memberBoards.length > 0
      ? trello.memberBoards
      : Array.isArray(trello?.connection?.boardIds)
        ? (trello.connection.boardIds as string[]).map((boardId) => ({ boardId, boardName: boardId }))
        : [];
  return raw
    .filter((item) => item && typeof item.boardId === 'string' && item.boardId.trim())
    .map((item) => ({
      boardId: item.boardId.trim(),
      boardName: (String(item.boardName ?? item.boardId).trim() || item.boardId.trim()).normalize('NFC'),
    }));
}

export function createTrelloSourceParamsResolver(
  deps: TrelloDigestDeps,
): GenericDigestSourceParamsResolver {
  return async (ctx) => {
    const scopeId = resolveScopeId(ctx.workspaceMode, ctx.userId, ctx.workspaceId);
    if (!scopeId) {
      return { ok: false, reason: 'Thiếu phạm vi workspace hợp lệ cho Trello.' };
    }

    let trello: any;
    try {
      trello = await deps.trelloConnection?.(ctx.userId, scopeId);
    } catch {
      return { ok: false, reason: 'Không kiểm tra được kết nối Trello lúc này.' };
    }

    if (trello?.status === 'unavailable') {
      return {
        ok: false,
        transient: true,
        reason: 'Trello tạm thời không phản hồi. Lịch sẽ thử lại ở kỳ tiếp theo.',
      };
    }

    if (!trello || trello.status !== 'connected' || !trello.connection) {
      return {
        ok: false,
        reason: 'Cần kết nối Trello cá nhân và có quyền truy cập ít nhất 1 bảng trong phạm vi.',
      };
    }

    const memberBoards = normalizeMemberBoards(trello);
    if (memberBoards.length === 0) {
      return { ok: false, reason: 'Không có bảng Trello nào còn trong phạm vi truy cập.' };
    }

    const byId = new Map(memberBoards.map((b) => [b.boardId, b]));

    if (ctx.purpose === 'verify') {
      if (!ctx.existingEntry) {
        return { ok: false, reason: 'Thiếu cấu hình nguồn Trello đã duyệt.' };
      }
      const err = validateTrelloDigestParams(ctx.existingEntry.params);
      if (err) return { ok: false, reason: err };

      const pinnedBoardIds = ctx.existingEntry.params.boardIds as string[];
      for (const boardId of pinnedBoardIds) {
        if (!byId.has(boardId)) {
          return {
            ok: false,
            reason: `Bảng Trello '${boardId}' không còn trong phạm vi truy cập đã duyệt.`,
          };
        }
      }
      return { ok: true, params: ctx.existingEntry.params };
    }

    // purpose === 'select'
    const normalizedRequest = ctx.request.normalize('NFC');
    if (WRITE_INTENT_REGEX.test(normalizedRequest)) {
      return {
        ok: false,
        reason: 'Chỉ bật tự động cho lịch đọc Trello và gửi bản tin. Lịch có thao tác ghi cần duyệt từng lượt.',
      };
    }

    if (ctx.existingEntry && isTimeOnlyScheduleUpdate(normalizedRequest)) {
      const existingErr = validateTrelloDigestParams(ctx.existingEntry.params);
      if (existingErr) return { ok: false, reason: existingErr };
      return { ok: true, params: ctx.existingEntry.params };
    }

    const lowerReq = normalizedRequest.toLowerCase();
    const matchedBoards = new Map<string, string>();
    const matchedByNameCount = new Map<string, number>();

    const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const buildBoundaryRegex = (value: string) =>
      new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(value)}(?![\\p{L}\\p{N}_-])`, 'giu');

    // Match distinct board names longest-first on a masked copy so "Sprint 2" does not
    // double-match substring "Sprint", while duplicate identical names still trigger ambiguity.
    const boardsByNameLower = new Map<string, typeof memberBoards>();
    for (const item of memberBoards) {
      const bNameLower = item.boardName.toLowerCase();
      if (bNameLower) {
        const group = boardsByNameLower.get(bNameLower) ?? [];
        group.push(item);
        boardsByNameLower.set(bNameLower, group);
      }
    }
    const sortedNames = [...boardsByNameLower.keys()].sort((a, b) => b.length - a.length);
    let maskedReq = lowerReq;
    const matchedIdsByName = new Set<string>();

    for (const nameLower of sortedNames) {
      const re = buildBoundaryRegex(nameLower);
      const matches = [...maskedReq.matchAll(re)];
      if (matches.length === 0) continue;
      for (const item of boardsByNameLower.get(nameLower)!) {
        matchedBoards.set(item.boardId, item.boardName);
        matchedIdsByName.add(item.boardId);
        matchedByNameCount.set(nameLower, (matchedByNameCount.get(nameLower) ?? 0) + 1);
      }
      for (const m of matches) {
        const start = m.index ?? 0;
        maskedReq =
          maskedReq.slice(0, start) +
          '\u0000'.repeat(m[0].length) +
          maskedReq.slice(start + m[0].length);
      }
    }

    const explicitIdsByName = new Map<string, Set<string>>();
    for (const item of memberBoards) {
      const bIdLower = item.boardId.toLowerCase();
      if (!bIdLower) continue;
      const idExplicitlyInReq = new RegExp(
        `(?<![\\p{L}\\p{N}_-])${escapeRegExp(bIdLower)}(?![\\p{L}\\p{N}_-])`,
        'iu',
      ).test(lowerReq);
      if (idExplicitlyInReq) {
        matchedBoards.set(item.boardId, item.boardName);
        if (matchedIdsByName.has(item.boardId) && item.boardName) {
          const nameLower = item.boardName.toLowerCase();
          let set = explicitIdsByName.get(nameLower);
          if (!set) {
            set = new Set<string>();
            explicitIdsByName.set(nameLower, set);
          }
          set.add(item.boardId);
        }
      }
    }

    // When a duplicate-name group is disambiguated by explicit boardId(s), drop unreferenced siblings.
    for (const [nameLower, explicitIds] of explicitIdsByName) {
      const group = boardsByNameLower.get(nameLower) ?? [];
      if (group.length > 1) {
        for (const item of group) {
          if (!explicitIds.has(item.boardId)) {
            matchedBoards.delete(item.boardId);
          }
        }
        matchedByNameCount.set(nameLower, explicitIds.size > 1 ? 1 : 0);
      }
    }

    for (const [, count] of matchedByNameCount) {
      if (count > 1) {
        return {
          ok: false,
          reason: 'Có nhiều bảng Trello trùng tên trong phạm vi được phép. Vui lòng chỉ rõ ID bảng hoặc tên phân biệt.',
        };
      }
    }

    const explicitBoardTarget = extractExplicitBoardTarget(normalizedRequest);
    if (explicitBoardTarget) {
      const targetLower = explicitBoardTarget.toLowerCase();
      const exactFullMatch = memberBoards.some(
        (b) =>
          (b.boardName && b.boardName.toLowerCase() === targetLower) ||
          (b.boardId && b.boardId.toLowerCase() === targetLower),
      );
      if (!exactFullMatch) {
        // Mask known board names and IDs longest-first before splitting on ','/'và'/'and'
        // so multi-board requests like "Sales and Marketing và Sprint 2" do not false-split.
        let remainingTarget = explicitBoardTarget;
        const knownTerms = Array.from(
          new Set(
            memberBoards.flatMap((b) => [b.boardName, b.boardId]).filter((s): s is string => Boolean(s)),
          ),
        ).sort((a, b) => b.length - a.length);
        for (const term of knownTerms) {
          remainingTarget = remainingTarget.replace(buildBoundaryRegex(term), ' ');
        }
        const andParts = remainingTarget
          .split(/\s*(?:,|(?:\s+(?:và|and)\s+))\s*/i)
          .map((s) =>
            s
              .replace(/^(?:bảng|board|và|and)\s+/i, '')
              .replace(/\s+(?:và|and)$/i, '')
              .replace(/^[()[\]\s]+|[()[\]\s]+$/g, '')
              .trim(),
          )
          .filter((s) => Boolean(s) && !/^(?:và|and)$/i.test(s));
        for (const part of andParts) {
          const partLower = part.toLowerCase();
          const partMatched = memberBoards.some(
            (b) =>
              (b.boardName && b.boardName.toLowerCase() === partLower) ||
              (b.boardId && b.boardId.toLowerCase() === partLower),
          );
          if (!partMatched) {
            return {
              ok: false,
              reason: `Bảng Trello '${part}' không nằm trong phạm vi được phép.`,
            };
          }
        }
      }
    }
    if (matchedBoards.size === 0) {
      if (memberBoards.length > 5) {
        return {
          ok: false,
          reason: 'Bạn có hơn 5 bảng Trello trong phạm vi. Vui lòng chỉ rõ từ 1 đến 5 bảng cụ thể.',
        };
      }
      for (const item of memberBoards) {
        matchedBoards.set(item.boardId, item.boardName);
      }
    }

    if (matchedBoards.size === 0 || matchedBoards.size > 5) {
      return {
        ok: false,
        reason: 'Cần chỉ rõ từ 1 đến 5 bảng Trello thuộc phạm vi nhóm trong yêu cầu đặt lịch.',
      };
    }

    const dueSoonParsed = parseDueSoonHours(normalizedRequest);
    if (!dueSoonParsed.ok) {
      return { ok: false, reason: dueSoonParsed.reason };
    }

    return {
      ok: true,
      params: normalizeTrelloDigestParams({
        boardIds: [...matchedBoards.keys()],
        dueSoonHours: dueSoonParsed.hours,
      }),
    };
  };
}

function buildBoardListForRead(entry: DigestSourceReadContext['entry']): Array<{ id: string; name: string }> {
  const boardIds = entry.params.boardIds as string[];
  const nameById = new Map<string, string>();
  const rawMetaBoards = Array.isArray(entry.binding.metadata?.boardEntries)
    ? entry.binding.metadata!.boardEntries
    : entry.binding.metadata?.boards;
  if (Array.isArray(rawMetaBoards)) {
    for (const b of rawMetaBoards as Array<{ id?: unknown; boardId?: unknown; name?: unknown; boardName?: unknown }>) {
      const id = String(b?.id ?? b?.boardId ?? '').trim();
      const name = String(b?.name ?? b?.boardName ?? id).trim();
      if (id && name) nameById.set(id, name);
    }
  }
  return boardIds.map((id) => ({ id, name: nameById.get(id) ?? id }));
}

export function createTrelloDigestSource(deps: TrelloDigestDeps): DigestSourceCapability {
  return {
    supportedWorkspaceModes: ['personal', 'organization'],
    normalizeParams: normalizeTrelloDigestParams,
    validateParams: validateTrelloDigestParams,
    async readItems(ctx: DigestSourceReadContext): Promise<DigestSourceReadResult> {
      const err = validateTrelloDigestParams(ctx.entry.params);
      if (err) {
        throw new Error(err);
      }
      if (!ctx.userId) {
        throw new Error('Trello digest source requires userId.');
      }
      if (!deps.getAdapter) {
        throw new Error('Trello digest source adapter builder is not configured.');
      }

      const boards = buildBoardListForRead(ctx.entry);
      const boardIds = boards.map((b) => b.id);
      const dueSoonHours = ctx.entry.params.dueSoonHours as number;
      const memberId =
        typeof ctx.entry.binding.metadata?.memberId === 'string'
          ? ctx.entry.binding.metadata.memberId
          : '';
      const username =
        typeof ctx.entry.binding.metadata?.username === 'string'
          ? ctx.entry.binding.metadata.username
          : '';

      const adapter = await deps.getAdapter(TRELLO_ID, {
        userId: ctx.userId,
        workspaceMode: ctx.workspaceMode,
        workspaceId: ctx.workspaceId,
        phase: 'execution',
        bindingKey: ctx.entry.binding.bindingKey,
        binding: ctx.entry.binding,
        connections: {
          [TRELLO_ID]: {
            credentialId: ctx.entry.binding.credentialId,
            memberId,
            username,
            boardIds,
          },
        },
        signal: ctx.signal,
      });

      const snap = await readTrelloDigestSnapshot({
        adapter,
        boards,
        dueAt: ctx.window.dueAt,
        recurrence: ctx.window.recurrence,
        dueSoonHours,
        signal: ctx.signal,
      });

      if ('invalidCardsResponse' in snap) {
        throw new Error('Trello trả về danh sách thẻ không hợp lệ.');
      }

      const items: Array<Record<string, unknown>> = [
        ...snap.overdueCards.map((c) => ({
          id: c.id,
          boardId: c.boardId,
          boardName: c.boardName,
          title: c.name,
          url: c.url,
          due: c.due ?? null,
          section: 'overdue',
        })),
        ...snap.dueSoonCards.map((c) => ({
          id: c.id,
          boardId: c.boardId,
          boardName: c.boardName,
          title: c.name,
          url: c.url,
          due: c.due ?? null,
          section: 'due_soon',
        })),
        ...snap.unassignedCards.map((c) => ({
          id: c.id,
          boardId: c.boardId,
          boardName: c.boardName,
          title: c.name,
          url: c.url,
          due: c.due ?? null,
          section: 'unassigned',
        })),
        ...snap.completedCards.map((c) => ({
          id: c.id,
          boardId: c.boardId,
          boardName: c.boardName,
          title: c.name,
          url: c.url,
          due: null,
          section: 'completed',
        })),
      ];

      const summaryParts = [
        `Quá hạn: ${snap.matchedOverdueCount}`,
        `Sắp đến hạn (${snap.dueSoonHours}h): ${snap.matchedDueSoonCount}`,
        `Chưa giao: ${snap.matchedUnassignedCount}`,
        `Chưa có hạn: ${snap.matchedNoDueCount}`,
        `Đã xong (${snap.completedWindowHours === 168 ? '7 ngày qua' : `${snap.completedWindowHours}h qua`}): ${snap.matchedCompletedCount}`,
        snap.scanComplete
          ? `(đã quét ${snap.uniqueScannedCount} thẻ duy nhất)`
          : `(chỉ là mẫu quét tối đa ${TRELLO_DIGEST_PER_BOARD_FETCH_LIMIT} thẻ/bảng; đã quét ${snap.uniqueScannedCount} thẻ duy nhất, tổng thực tế chưa xác định)`,
      ];

      return {
        items,
        ...(snap.truncatedByFetchLimit ? { truncated: true } : {}),
        summaryText: summaryParts.join(' · '),
        metadata: {
          username,
          boards,
          dueSoonHours: snap.dueSoonHours,
          counts: {
            overdue: snap.matchedOverdueCount,
            dueSoon: snap.matchedDueSoonCount,
            unassigned: snap.matchedUnassignedCount,
            noDue: snap.matchedNoDueCount,
            completed: snap.matchedCompletedCount,
          },
          coverage: {
            scannedCount: snap.scannedCount,
            uniqueScannedCount: snap.uniqueScannedCount,
            duplicateCountDropped: snap.duplicateCountDropped,
            truncatedByFetchLimit: snap.truncatedByFetchLimit,
            scanComplete: snap.scanComplete,
            completedWindowHours: snap.completedWindowHours,
            completedUnknownTimeCount: snap.completedUnknownTimeCount,
            doneListLookupFailedBoards: snap.doneListLookupFailedBoards,
            doneListLookupCappedBoards: snap.doneListLookupCappedBoards,
          },
        },
      };
    },
  };
}
