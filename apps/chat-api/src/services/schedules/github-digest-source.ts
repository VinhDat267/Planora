import type pg from 'pg';
import { decryptCredentials } from '@wap/tool-adapters';
import {
  GITHUB_SERVICE,
  SERVICE_REGISTRY,
  isPlainObject,
  type DigestSourceCapability,
  type DigestSourceReadContext,
  type DigestSourceReadResult,
} from '@wap/tool-schemas';
import { isValidGitHubRepoFullName } from '../../db/repositories/github-team-repo.js';
import { isUuid } from '../../db/repositories/uuid.js';
import type { GenericDigestSourceParamsResolver } from './generic-digest-binding-resolver.js';

const GITHUB_ID = GITHUB_SERVICE.id;

export async function loadLiveGithubLookupForLegacyDigest(
  db: Pick<pg.Pool, 'query'>,
  userId: string,
  encryptionKey: string,
) {
  if (!encryptionKey || !isUuid(userId)) {
    return { status: 'not_connected' as const };
  }
  const res = await db.query<{ id: string; config: string; status: string }>(
    `SELECT id, config, status
       FROM service_credentials
      WHERE service = $2 AND user_id = $1 AND workspace_id IS NULL
      ORDER BY created_at DESC LIMIT 1`,
    [userId, GITHUB_ID],
  );
  const row = res.rows[0];
  if (!row || row.status !== 'active') {
    return { status: 'not_connected' as const };
  }
  try {
    const decrypted = decryptCredentials(row.config, encryptionKey) as Record<string, any>;
    const repos = Array.isArray(decrypted.repos)
      ? decrypted.repos.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : [];
    return {
      status: 'connected' as const,
      connection: {
        credentialId: row.id,
        githubUserId: String(decrypted.githubUserId ?? ''),
        login: String(decrypted.login ?? ''),
        repos,
      },
    };
  } catch {
    return { status: 'not_connected' as const };
  }
}

const WRITE_INTENT_PATTERNS = [
  /\b(?:create|close|reopen|update|edit|assign|unassign|merge)\s+(?:(?:a|an|the|new|draft|old|open|stale|existing|all)\s+){0,4}(?:issues?|prs?|pull[\s-]+requests?)\b/i,
  /\bopen\s+(?:(?:a|an|the)(?:\s+(?:new|draft))?|new|draft)\s+(?:issues?|prs?|pull[\s-]+requests?)\b/i,
  /\bopen\s+(?:issue|pr|pull[\s-]+request)\s+#[1-9]\d*\b/i,
  /\bdraft\s+(?:a|the)\s+(?:pr|pull[\s-]+request)\b/i,
  /\b(?:request|ask\s+for)\s+(?:(?:a|an|the|code|pull[\s-]+request|pr)\s+){0,4}review(?:s|ers?)?\b/i,
  /\bassign\s+@?[a-z0-9][a-z0-9-]*\s+to\s+(?:the\s+)?issues?\b/i,
  /\bask\s+@?[a-z0-9][a-z0-9-]*\s+to\s+review\s+(?:the\s+)?(?:prs?|pull[\s-]+requests?)\b/i,
  /\b(?:add|remove|apply|set|change)\s+(?:(?:a|an|the|new|bug|existing)\s+){0,4}labels?\b/i,
  /\b(?:add|leave|post|write|submit|send)\s+(?:(?:a|an|the|new)\s+){0,4}comments?\b/i,
  /(?:^|[,;:.!?]|\b(?:and|then|also|please|và|rồi))\s*comment\s+on\b/i,
  /(?:^|[^\p{L}\p{N}_])(?:tạo|mở|đóng|mở\s+lại|sửa|cập\s+nhật|gán|giao|hợp\s+nhất|merge)\s+(?:(?:một|các|những|mấy|tất\s+cả|lại)\s+){0,4}(?:issues?|prs?|pull[\s-]+requests?|thẻ)(?![\p{L}\p{N}_])/iu,
  /(?:^|[^\p{L}\p{N}_])(?:(?:gắn|thêm|gỡ|đổi)\s+(?:một\s+)?nhãn|(?:gán|thêm)\s+(?:một\s+)?reviewers?|(?:yêu\s+cầu|nhờ|xin)\s+(?:một\s+)?(?:review|đánh\s+giá)|(?:thêm|đăng|gửi|viết|để\s+lại)\s+(?:một\s+)?(?:bình\s+luận|comments?)|bình\s+luận\s+(?:vào|trên|cho))(?![\p{L}\p{N}_])/iu,
  /\bcreate\s+(?:a\s+)?card\b/i,
];

const EXPLICIT_REPO_TOKEN_RE =
  /(?<![\p{L}\p{N}_./-])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+?)+)(?=(?:\.(?=\s|$|[,;!?)])|[^\p{L}\p{N}_/.-]|$))/gu;

export interface GitHubDigestDeps {
  githubConnection?: (userId: string, scopeId?: string) => Promise<any>;
  getAdapter?: (serviceName: string, context?: any) => Promise<any> | any;
}

export interface NormalizedGitHubDigestParams {
  repos: string[];
  staleDays: number;
}

export function normalizeGitHubDigestParams(
  params: Record<string, unknown>,
): Record<string, unknown> {
  const rawRepos = Array.isArray(params.repos) ? params.repos : [];
  const seen = new Set<string>();
  const repos: string[] = [];
  for (const r of rawRepos) {
    if (typeof r !== 'string') continue;
    const trimmed = r.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    repos.push(trimmed);
  }
  repos.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

  const staleDays = params.staleDays === undefined ? 2 : params.staleDays;
  return { repos, staleDays };
}

export function validateGitHubDigestParams(params: Record<string, unknown>): string | null {
  if (!isPlainObject(params)) {
    return 'Tham số nguồn GitHub không hợp lệ.';
  }
  const { repos, staleDays } = params;
  if (!Array.isArray(repos) || repos.length < 1 || repos.length > 5) {
    return 'Cần chọn từ 1 đến 5 repository GitHub hợp lệ.';
  }
  const seen = new Set<string>();
  for (const r of repos) {
    if (typeof r !== 'string' || !isValidGitHubRepoFullName(r.trim())) {
      return `Repository GitHub '${String(r)}' không hợp lệ.`;
    }
    const lower = r.trim().toLowerCase();
    if (seen.has(lower)) {
      return `Repository GitHub '${r}' bị trùng lặp.`;
    }
    seen.add(lower);
  }
  if (
    typeof staleDays !== 'number' ||
    !Number.isInteger(staleDays) ||
    staleDays < 1 ||
    staleDays > 14
  ) {
    return 'Giá trị staleDays phải là số nguyên từ 1 đến 14.';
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

const SERVICE_IDS = new Set(SERVICE_REGISTRY.map((service) => service.id.toLowerCase()));
const EXPLICIT_SHORT_NAME_STOPWORDS = new Set([
  ...SERVICE_IDS,
  'gmail',
  'mycalendar',
  'mysheets',
  'gui',
  'va',
  'and',
  'or',
  'hoac',
  'qua',
  'len',
  'vao',
  'cho',
  'cua',
  'nay',
  'nao',
  'moi',
  'tren',
  'trong',
  'tu',
  'den',
  'ngay',
  'sang',
  'chieu',
  'toi',
  'xem',
  'lay',
  'tim',
  'theo',
  'sau',
  'con',
  'roi',
  'lich',
  'bang',
  'bao',
  'tin',
  'nhom',
  'kenh',
  'cac',
  'pr',
  'prs',
  'pull',
  'issue',
  'issues',
  'card',
  'cards',
  'board',
  'boards',
  'the',
  'email',
  'mail',
  'task',
  'tasks',
  'ticket',
  'tickets',
  'channel',
  'chat',
  'group',
  'message',
  'messages',
  'event',
  'events',
  'send',
  'post',
  'notify',
  'check',
  'get',
  'list',
  'read',
  'show',
  'fetch',
  'then',
  'also',
  'please',
  'to',
  'in',
  'on',
  'from',
  'for',
  'of',
  'with',
  'every',
  'daily',
  'weekly',
  'summarize',
  'summary',
  'digest',
  'report',
  'stale',
  'open',
  'new',
  'unassigned',
  'draft',
  'review',
  'comment',
  'comments',
  'all',
  'my',
  'our',
  'team',
]);

const KEYWORD_GENERIC_FOLLOWERS = new Set([
  'in',
  'on',
  'of',
  'from',
  'to',
  'for',
  'with',
  'by',
  'at',
  'and',
  'or',
  'va',
  'hoac',
  'la',
  'cua',
  'nay',
  'nao',
  'trong',
  'tren',
  'gui',
  'qua',
  'len',
  'vao',
  'cho',
  'moi',
  'hang',
]);

const GENERIC_SCHEDULE_RE = /^(?:every|daily|weekly|via)(?![\p{L}\p{N}_-])/iu;
const GENERIC_REPO_SUFFIX_RE = /^(?:gửi|mỗi|hàng|hằng|trên|vào|đến|lúc|của|qua|và|rồi|sau đó)(?![\p{L}\p{N}_-])/iu;
const NEXT_CLAUSE_RE =
  /^(?:rồi|sau\s+đó|then|gửi|send|xem|lấy|đọc|thẻ|bảng|các\s+thẻ|pull\s+requests?|email\s+chưa\s+đọc|post\s+to)(?![\p{L}\p{N}_-])/iu;
const DELIVERY_TAIL_RE = /^\s+(?:rồi|sau\s+đó|then|bằng\s+tiếng)(?![\p{L}\p{N}_-])/iu;
const ALTERNATIVE_RE = /^\s+(?:hoặc|or)(?![\p{L}\p{N}_-])/iu;
const SERVICE_CLAUSE_RE = /^\s+(?:gửi|send|board|bảng|thẻ|cards?|issues?)(?![\p{L}\p{N}_-])/iu;

const REPO_KEYWORD_RE =
  /(?:^|[^\p{L}\p{N}_/-])(repos?|repository|repositories)(?:\s*:\s*|\s+)/giu;

const REPO_LIST_SEP_RE =
  /^(?:,\s*(?:(?:và|and|&)\s+)?|\s+(?:và|and|&)\s+)((?:repos?|repository|repositories)(?:\s*:\s*|\s+))?/iu;

const REPO_ITEM_RE =
  /^(?:(['"`])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)\1|\u201C([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)\u201D|\u2018([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)\u2019|((?:\.(?=[A-Za-z0-9_-])|[A-Za-z0-9_-])(?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?(?:\/(?:\.(?=[A-Za-z0-9_-])|[A-Za-z0-9_-])(?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?)*))(?=$|[^\p{L}\p{N}_/.-]|\.(?:$|\s|[,;!?)]))/u;

const BARE_COUNT_UNIT_RE =
  /^\s+(?:ngày|ngay|giờ|gio|tiếng|tieng|tuần|tuan|tháng|thang|days?|hours?|weeks?|months?|issues?|prs?|cards?)(?=$|[^\p{L}\p{N}_-])/iu;

const BARE_REPO_ITEM_TAIL_RE =
  /^(?:\s*$|\s*[,;:.!?)]|\s+(?:và|and|&|gửi|gui|lên|len|vào|vao|qua|sang|tới|toi|đến|den|cho|trên|tren|trong|mỗi|moi|hàng|hang|hằng|lúc|luc|ngày|ngay|quá|hơn|hon|to|in|into|on|via|every|daily|weekly|at|for)(?=$|[^\p{L}\p{N}_-]))/iu;

type RepoSelection =
  | { kind: 'none' }
  | { kind: 'explicit'; fullNames: string[]; shortNames: string[] }
  | { kind: 'unclear' };

function parseExplicitRepos(request: string): RepoSelection {
  const fullNames = new Set<string>();
  const shortNames = new Set<string>();

  // Outside a repo list, a numeric path can be a date. Inside a list it is a target.
  for (const match of request.matchAll(EXPLICIT_REPO_TOKEN_RE)) {
    const token = match[1]!;
    if (!/^\d+(?:\/\d+)+$/.test(token)) fullNames.add(token);
  }

  let consumedUntil = 0;
  for (const match of request.matchAll(REPO_KEYWORD_RE)) {
    let cursor = match.index + match[0].length;
    if (cursor <= consumedUntil) continue;
    let hasRepoKeyword = true;
    let requiresTarget = match[0].includes(':');
    const plural = /^(?:repos|repositories)$/i.test(match[1]!);

    while (cursor < request.length) {
      const slice = request.slice(cursor);
      if (!hasRepoKeyword && NEXT_CLAUSE_RE.test(slice)) break;
      if (!requiresTarget && plural && hasRepoKeyword && GENERIC_SCHEDULE_RE.test(slice)) break;
      if (hasRepoKeyword && GENERIC_REPO_SUFFIX_RE.test(slice)) {
        if (requiresTarget) return { kind: 'unclear' };
        break;
      }
      const item = REPO_ITEM_RE.exec(slice);
      if (!item) return { kind: 'unclear' };
      const quoted = item[2] ?? item[3] ?? item[4];
      const token = quoted ?? item[5]!;
      const lower = token.toLowerCase();
      const afterItem = slice.slice(item[0].length);
      cursor += item[0].length;

      if (!quoted && lower === GITHUB_ID) {
        // Treat the service name as an optional prefix, then parse the target normally.
        const separator = /^(?:\s*:\s*|\s+)/.exec(afterItem);
        if (!separator) {
          if (requiresTarget) return { kind: 'unclear' };
          break;
        }
        requiresTarget ||= !hasRepoKeyword || separator[0].includes(':');
        hasRepoKeyword = true;
        cursor += separator[0].length;
        continue;
      }

      if (ALTERNATIVE_RE.test(afterItem)) return { kind: 'unclear' };
      if (token.includes('/')) {
        fullNames.add(token);
      } else {
        if (!quoted && hasRepoKeyword && KEYWORD_GENERIC_FOLLOWERS.has(lower)) {
          if (requiresTarget) return { kind: 'unclear' };
          break;
        }
        if (!quoted && !hasRepoKeyword) {
          if (SERVICE_IDS.has(lower)) {
            if (SERVICE_CLAUSE_RE.test(afterItem)) break;
            return { kind: 'unclear' };
          }
          if (/^\d+$/.test(lower) && BARE_COUNT_UNIT_RE.test(afterItem)) break;
          if (!BARE_REPO_ITEM_TAIL_RE.test(afterItem) && !DELIVERY_TAIL_RE.test(afterItem)) {
            return { kind: 'unclear' };
          }
        }
        shortNames.add(token);
      }

      requiresTarget = false;
      const sep = REPO_LIST_SEP_RE.exec(afterItem);
      if (!sep) break;
      cursor += sep[0].length;
      hasRepoKeyword = Boolean(sep[1]);
      requiresTarget = true;
    }
    if (requiresTarget && cursor === request.length) return { kind: 'unclear' };
    consumedUntil = cursor;
  }

  if (!fullNames.size && !shortNames.size) return { kind: 'none' };
  return { kind: 'explicit', fullNames: [...fullNames], shortNames: [...shortNames] };
}

function parseStaleDaysFromRequest(request: string, fallback = 2): number | { error: string } {
  const staleMatch = request.match(/(?:quá|trên|hơn)\s*(-?\d+)\s*ngày/i);
  if (!staleMatch?.[1]) return fallback;
  const parsed = Number.parseInt(staleMatch[1], 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 14) {
    return { error: 'Số ngày PR chờ review phải nằm trong khoảng từ 1 đến 14 ngày.' };
  }
  return parsed;
}

function isTimeOnlyScheduleUpdate(request: string): boolean {
  const lower = request.toLowerCase();
  return (
    /(?:đổi|sửa|chỉnh|cập nhật)\s*(?:lại\s*)?(?:giờ|thời gian|lịch chạy|tần suất)/.test(lower) &&
    !/(?:quá|trên|hơn)\s*-?\d+\s*ngày/.test(lower) &&
    !/\brepos?\b|\brepository\b|\brepositories\b/.test(lower)
  );
}

function toUtcIsoSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export interface GitHubDigestRepoSnapshot {
  newIssues: Array<{ repo: string; number: number; title: string }>;
  stalePrs: Array<{ repo: string; number: number; title: string }>;
  unassignedIssues: Array<{ repo: string; number: number; title: string }>;
  newHitCap: boolean;
  staleHitCap: boolean;
  unassignedHitCap: boolean;
}

export async function readGitHubDigestSections(input: {
  adapter: { execute: (tool: string, args: any, options?: any) => Promise<any> };
  repos: readonly string[];
  staleDays: number;
  sinceDate: Date;
  dueAt: Date;
  signal: AbortSignal;
}): Promise<GitHubDigestRepoSnapshot> {
  const startSecMs = Math.ceil(input.sinceDate.getTime() / 1000) * 1000;
  const endSecMs = Math.ceil(input.dueAt.getTime() / 1000) * 1000 - 1000;
  const hasNewIssueWindow = startSecMs <= endSecMs;
  const startIso = hasNewIssueWindow ? toUtcIsoSeconds(new Date(startSecMs)) : '';
  const endIso = hasNewIssueWindow ? toUtcIsoSeconds(new Date(endSecMs)) : '';
  const staleDays = Math.min(14, Math.max(1, input.staleDays || 2));
  const staleIso = toUtcIsoSeconds(new Date(input.dueAt.getTime() - staleDays * 24 * 3600_000));

  const newIssues: Array<{ repo: string; number: number; title: string }> = [];
  const stalePrs: Array<{ repo: string; number: number; title: string }> = [];
  const unassignedIssues: Array<{ repo: string; number: number; title: string }> = [];
  let newHitCap = false;
  let staleHitCap = false;
  let unassignedHitCap = false;

  for (const repo of input.repos) {
    input.signal.throwIfAborted();
    const [newRes, prRes, unassignedRes] = await Promise.all([
      hasNewIssueWindow
        ? input.adapter.execute(
            `${GITHUB_ID}.search_issues`,
            { repo, query: `is:issue created:${startIso}..${endIso}`, limit: 20 },
            { signal: input.signal, repo },
          )
        : Promise.resolve([]),
      input.adapter.execute(
        `${GITHUB_ID}.search_issues`,
        { repo, query: `is:pr is:open draft:false review:none created:<=${staleIso}`, limit: 20 },
        { signal: input.signal, repo },
      ),
      input.adapter.execute(
        `${GITHUB_ID}.search_issues`,
        { repo, query: 'is:issue is:open no:assignee', limit: 20 },
        { signal: input.signal, repo },
      ),
    ]);

    if (Array.isArray(newRes)) {
      if (newRes.length >= 20) newHitCap = true;
      for (const item of newRes.slice(0, 20)) {
        newIssues.push({ repo, number: Number(item.number), title: String(item.title ?? '') });
      }
    }
    if (Array.isArray(prRes)) {
      if (prRes.length >= 20) staleHitCap = true;
      for (const item of prRes.slice(0, 20)) {
        stalePrs.push({ repo, number: Number(item.number), title: String(item.title ?? '') });
      }
    }
    if (Array.isArray(unassignedRes)) {
      if (unassignedRes.length >= 20) unassignedHitCap = true;
      for (const item of unassignedRes.slice(0, 20)) {
        unassignedIssues.push({ repo, number: Number(item.number), title: String(item.title ?? '') });
      }
    }
  }

  return { newIssues, stalePrs, unassignedIssues, newHitCap, staleHitCap, unassignedHitCap };
}

function normalizeMemberRepos(gh: any): Array<{ repoId: string; fullName: string; name: string }> {
  const raw: any[] =
    Array.isArray(gh?.memberRepos) && gh.memberRepos.length > 0
      ? gh.memberRepos
      : Array.isArray(gh?.connection?.repos)
        ? gh.connection.repos.map((fullName: string) => ({
            repoId: '',
            fullName,
            name: fullName.split('/')[1] ?? fullName,
          }))
        : [];
  return raw.map((item) => ({
    repoId: item.repoId !== undefined && item.repoId !== null ? String(item.repoId).trim() : String(item.id ?? '').trim(),
    fullName: String(item.fullName ?? '').trim(),
    name: String(item.name ?? String(item.fullName ?? '').split('/')[1] ?? '').trim(),
  }));
}

export function createGitHubSourceParamsResolver(
  deps: GitHubDigestDeps,
): GenericDigestSourceParamsResolver {
  return async (ctx) => {
    const scopeId = resolveScopeId(ctx.workspaceMode, ctx.userId, ctx.workspaceId);
    if (!scopeId) {
      return { ok: false, reason: 'Thiếu phạm vi workspace hợp lệ cho GitHub.' };
    }

    let gh: any;
    try {
      gh = await deps.githubConnection?.(ctx.userId, scopeId);
    } catch {
      return { ok: false, reason: 'Không kiểm tra được kết nối GitHub lúc này.' };
    }

    if (gh?.status === 'unavailable') {
      return {
        ok: false,
        transient: true,
        reason: 'GitHub tạm thời không phản hồi. Lịch sẽ thử lại ở kỳ tiếp theo.',
      };
    }

    if (!gh || gh.status !== 'connected' || !gh.connection) {
      return {
        ok: false,
        reason: 'Cần kết nối GitHub cá nhân và có quyền truy cập ít nhất 1 repository trong phạm vi.',
      };
    }

    const memberRepos = normalizeMemberRepos(gh);
    if (memberRepos.length === 0) {
      return { ok: false, reason: 'Không có repository GitHub nào còn trong phạm vi truy cập.' };
    }

    const byFullName = new Map(memberRepos.map((r) => [r.fullName.toLowerCase(), r]));

    if (ctx.purpose === 'verify') {
      if (!ctx.existingEntry) {
        return { ok: false, reason: 'Thiếu cấu hình nguồn GitHub đã duyệt.' };
      }
      const err = validateGitHubDigestParams(ctx.existingEntry.params);
      if (err) return { ok: false, reason: err };

      const pinnedRepos = ctx.existingEntry.params.repos as string[];
      const pinnedEntries = Array.isArray(ctx.existingEntry.binding.metadata?.repoEntries)
        ? (ctx.existingEntry.binding.metadata!.repoEntries as Array<{ repoId?: string; fullName?: string }>)
        : [];
      const pinnedIdByFullName = new Map<string, string>();
      for (const pe of pinnedEntries) {
        if (pe && typeof pe.fullName === 'string' && pe.repoId) {
          pinnedIdByFullName.set(pe.fullName.trim().toLowerCase(), String(pe.repoId).trim());
        }
      }

      for (const repo of pinnedRepos) {
        const key = repo.trim().toLowerCase();
        const live = byFullName.get(key);
        if (!live) {
          return {
            ok: false,
            reason: `Repository GitHub '${repo}' không còn trong phạm vi truy cập đã duyệt.`,
          };
        }
        const pinnedId = pinnedIdByFullName.get(key);
        if (pinnedId && live.repoId !== pinnedId) {
          return {
            ok: false,
            reason: `Repository GitHub '${repo}' đã thay đổi định danh (${pinnedId} -> ${live.repoId || 'unknown'}). Vui lòng duyệt lại.`,
          };
        }
      }

      return { ok: true, params: ctx.existingEntry.params };
    }

    // purpose === 'select'
    const normalizedRequest = ctx.request.normalize('NFC');
    if (WRITE_INTENT_PATTERNS.some((re) => re.test(normalizedRequest))) {
      return {
        ok: false,
        reason: 'Chỉ bật tự động cho lịch đọc GitHub và gửi bản tin. Lịch có thao tác ghi cần duyệt từng lượt.',
      };
    }

    const selection = parseExplicitRepos(normalizedRequest);
    if (selection.kind === 'unclear') {
      return { ok: false, reason: 'Hãy ghi rõ từng repository theo dạng owner/repo.' };
    }
    if (selection.kind === 'none' && ctx.existingEntry && isTimeOnlyScheduleUpdate(normalizedRequest)) {
      const existingErr = validateGitHubDigestParams(ctx.existingEntry.params);
      if (existingErr) return { ok: false, reason: existingErr };
      return { ok: true, params: ctx.existingEntry.params };
    }

    const byShortName = new Map<string, Array<{ repoId: string; fullName: string; name: string }>>();
    for (const item of memberRepos) {
      const key = item.name.toLowerCase();
      const bucket = byShortName.get(key) ?? [];
      bucket.push(item);
      byShortName.set(key, bucket);
    }

    const matchedRepos = new Set<string>();
    const outOfScopeExplicit: string[] = [];
    const ambiguousExplicit: string[] = [];

    for (const full of selection.kind === 'explicit' ? selection.fullNames : []) {
      if (!isValidGitHubRepoFullName(full)) {
        outOfScopeExplicit.push(full);
        continue;
      }
      const found = byFullName.get(full.toLowerCase());
      if (found) {
        matchedRepos.add(found.fullName);
      } else {
        outOfScopeExplicit.push(full);
      }
    }

    for (const shortName of selection.kind === 'explicit' ? selection.shortNames : []) {
      const matches = byShortName.get(shortName.toLowerCase()) ?? [];
      if (matches.length === 1) {
        matchedRepos.add(matches[0]!.fullName);
      } else if (matches.length > 1) {
        ambiguousExplicit.push(shortName);
      } else {
        outOfScopeExplicit.push(shortName);
      }
    }

    if (outOfScopeExplicit.length > 0) {
      return {
        ok: false,
        reason: `Repository '${outOfScopeExplicit.join(', ')}' không nằm trong phạm vi GitHub được phép.`,
      };
    }

    if (ambiguousExplicit.length > 0) {
      return {
        ok: false,
        reason: `Tên repository '${ambiguousExplicit.join(', ')}' khớp nhiều kho lưu trữ GitHub. Hãy nêu rõ dạng owner/repo.`,
      };
    }

    if (selection.kind === 'none') {
      for (const item of memberRepos) {
        const nameLower = item.name.toLowerCase();
        if (EXPLICIT_SHORT_NAME_STOPWORDS.has(nameLower)) continue;
        if ((byShortName.get(nameLower)?.length ?? 0) > 1) continue;
        const escaped = nameLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?:^|[^a-z0-9_./-])${escaped}(?:$|[^a-z0-9_./-])`, 'i').test(normalizedRequest)) {
          matchedRepos.add(item.fullName);
        }
      }

      // Only auto-select the sole repo when the user did not name a specific repository at all.
      if (matchedRepos.size === 0 && memberRepos.length === 1) {
        matchedRepos.add(memberRepos[0]!.fullName);
      }
    }

    if (matchedRepos.size === 0 || matchedRepos.size > 5) {
      return {
        ok: false,
        reason: 'Cần chỉ rõ từ 1 đến 5 repository GitHub thuộc phạm vi nhóm trong yêu cầu đặt lịch.',
      };
    }

    const staleParsed = parseStaleDaysFromRequest(normalizedRequest, 2);
    if (typeof staleParsed === 'object') {
      return { ok: false, reason: staleParsed.error };
    }

    return {
      ok: true,
      params: normalizeGitHubDigestParams({
        repos: [...matchedRepos],
        staleDays: staleParsed,
      }),
    };
  };
}

export function createGitHubDigestSource(deps: GitHubDigestDeps): DigestSourceCapability {
  return {
    supportedWorkspaceModes: ['personal', 'organization'],
    normalizeParams: normalizeGitHubDigestParams,
    validateParams: validateGitHubDigestParams,
    async readItems(ctx: DigestSourceReadContext): Promise<DigestSourceReadResult> {
      const err = validateGitHubDigestParams(ctx.entry.params);
      if (err) {
        throw new Error(err);
      }
      if (!ctx.userId) {
        throw new Error('GitHub digest source requires userId.');
      }
      if (!deps.getAdapter) {
        throw new Error('GitHub digest source adapter builder is not configured.');
      }
      const repos = ctx.entry.params.repos as string[];
      const staleDays = ctx.entry.params.staleDays as number;
      const login =
        typeof ctx.entry.binding.metadata?.login === 'string'
          ? ctx.entry.binding.metadata.login
          : '';
      const githubUserId =
        typeof ctx.entry.binding.metadata?.githubUserId === 'string'
          ? ctx.entry.binding.metadata.githubUserId
          : '';

      const adapter = await deps.getAdapter(GITHUB_ID, {
        userId: ctx.userId,
        workspaceMode: ctx.workspaceMode,
        workspaceId: ctx.workspaceId,
        phase: 'execution',
        bindingKey: ctx.entry.binding.bindingKey,
        binding: ctx.entry.binding,
        connections: {
          [GITHUB_ID]: {
            credentialId: ctx.entry.binding.credentialId,
            githubUserId,
            login,
            repos,
          },
        },
        signal: ctx.signal,
      });

      const dueAt = ctx.window.dueAt;
      const fallbackWindowMs =
        ctx.window.recurrence.type === 'weekly' ? 7 * 24 * 3600_000 : 24 * 3600_000;
      const sinceDate =
        ctx.window.previousScheduledDueAt ?? new Date(dueAt.getTime() - fallbackWindowMs);
      const snap = await readGitHubDigestSections({
        adapter,
        repos,
        staleDays,
        sinceDate,
        dueAt,
        signal: ctx.signal,
      });

      const items: Array<Record<string, unknown>> = [
        ...snap.newIssues.map((i) => ({
          id: `${i.repo}#${i.number}:new`,
          repo: i.repo,
          number: i.number,
          title: i.title,
          section: 'new_issue',
          url: `https://github.com/${i.repo}/issues/${i.number}`,
        })),
        ...snap.stalePrs.map((i) => ({
          id: `${i.repo}#${i.number}:stale_pr`,
          repo: i.repo,
          number: i.number,
          title: i.title,
          section: 'stale_pr',
          url: `https://github.com/${i.repo}/pull/${i.number}`,
        })),
        ...snap.unassignedIssues.map((i) => ({
          id: `${i.repo}#${i.number}:unassigned`,
          repo: i.repo,
          number: i.number,
          title: i.title,
          section: 'unassigned_issue',
          url: `https://github.com/${i.repo}/issues/${i.number}`,
        })),
      ];

      const truncated = snap.newHitCap || snap.staleHitCap || snap.unassignedHitCap;
      const summaryParts = [
        `Issue mới: ${snap.newIssues.length}${snap.newHitCap ? '+' : ''}`,
        `PR chờ review quá ${staleDays} ngày: ${snap.stalePrs.length}${snap.staleHitCap ? '+' : ''}`,
        `Issue mở chưa ai nhận: ${snap.unassignedIssues.length}${snap.unassignedHitCap ? '+' : ''}`,
      ];

      return {
        items,
        ...(truncated ? { truncated: true } : {}),
        summaryText: summaryParts.join(' · '),
        metadata: {
          login,
          repos,
          staleDays,
          counts: {
            newIssues: snap.newIssues.length,
            stalePrs: snap.stalePrs.length,
            unassignedIssues: snap.unassignedIssues.length,
          },
          hitCaps: {
            newIssues: snap.newHitCap,
            stalePrs: snap.staleHitCap,
            unassignedIssues: snap.unassignedHitCap,
          },
        },
      };
    },
  };
}
