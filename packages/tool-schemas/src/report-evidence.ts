/**
 * Report Evidence contract and types (FLOW-01, F1 Grounding)
 * Under v3 specification & design authority.
 */

import type { PlanConnections, PlanStep, ToolDefinition } from './types.js';

export type ReportKind =
  | 'github_prs'
  | 'github_issue_aging'
  | 'github_issues'
  | 'jira_progress'
  | 'sheet_summary'
  | 'sheets_summary'
  | 'external_report';

export interface ExternalReportAuthorityBinding {
  connectorId: string;
  approvedDefinitionHash: string;
  policyVersion: number;
  scopeHash: string;
  credentialId: string;
  identityVersion: number;
  authConfigHash: string;
  authConfigVersion: number;
  endpointOrigin: string;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Browser- and Node-safe RFC 6234 SHA-256 hex digest over UTF-8 text. */
function sha256HexUtf8(text: string): string {
  const utf8 = new TextEncoder().encode(text);
  const bitLen = utf8.length * 8;
  const paddedLen = Math.ceil((utf8.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(utf8);
  padded[utf8.length] = 0x80;
  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, hh] = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }

  return Array.from(h, (word) => word.toString(16).padStart(8, '0')).join('');
}

export function isValidExternalReportAuthorityBinding(
  value: unknown,
): value is ExternalReportAuthorityBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const nonEmptyStr = (x: unknown): x is string => typeof x === 'string' && x.trim().length > 0;
  const nonNegInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
  return (
    nonEmptyStr(v.connectorId) &&
    nonEmptyStr(v.approvedDefinitionHash) &&
    nonNegInt(v.policyVersion) &&
    nonEmptyStr(v.scopeHash) &&
    nonEmptyStr(v.credentialId) &&
    nonNegInt(v.identityVersion) &&
    nonEmptyStr(v.authConfigHash) &&
    nonNegInt(v.authConfigVersion) &&
    nonEmptyStr(v.endpointOrigin)
  );
}

export function computeExternalReportAuthorityHash(
  binding: ExternalReportAuthorityBinding,
): string {
  const canonical = {
    approvedDefinitionHash: binding.approvedDefinitionHash,
    authConfigHash: binding.authConfigHash,
    authConfigVersion: binding.authConfigVersion,
    connectorId: binding.connectorId,
    credentialId: binding.credentialId,
    endpointOrigin: binding.endpointOrigin,
    identityVersion: binding.identityVersion,
    policyVersion: binding.policyVersion,
    scopeHash: binding.scopeHash,
  };
  return sha256HexUtf8(JSON.stringify(canonical));
}

export type ReportContentArgument = 'text' | 'body' | 'content' | 'desc' | 'description';

export type WorkItemReportChoice = 'report_content' | 'separate_content';

export interface WorkItemReportClarificationState {
  kind: 'work_item_report_disposition';
  status: 'pending';
  question: string;
  options: readonly [string, string];
  originalRequest: string;
}

export interface WorkItemReportResolution {
  status: 'unclarified' | 'resolved' | 'invalid_reply';
  choice?: WorkItemReportChoice;
  explicitTitle?: string;
  explicitBody?: string;
}

export const WORK_ITEM_REPORT_CLARIFICATION_QUESTION =
  'Bạn muốn nội dung công việc mới là báo cáo dữ liệu hay một nội dung riêng? Hãy tách hoặc xác nhận nội dung để tôi giữ đúng từng phần.';

export const WORK_ITEM_REPORT_CLARIFICATION_OPTIONS = [
  'Dùng báo cáo dữ liệu làm nội dung công việc mới',
  'Dùng nội dung riêng cho công việc mới',
] as const;

export const WORK_ITEM_REPORT_MEMORY_KEY = '__workItemReportClarification';

export interface ReportEvidence {
  artifactId: string;
  kind: ReportKind;
  stepId: string;
  argument: ReportContentArgument;
  sourceTool: string;
  sourceLabel: string;
  readAt: string;
  itemCount: number;
  coverage: 'complete' | 'partial';
  contentHash: string;
  workItemDisposition?: WorkItemReportChoice;
  externalAuthority?: ExternalReportAuthorityBinding;
  externalAuthorityHash?: string;
}

export interface DeferredExternalReportTarget {
  version: 1;
  sourceStepId: string;
  sourceTool: string;
  sourceLabel: string;
  stage2Summary: string;
  stage2Thinking: string;
  stage2Steps: PlanStep[];
  targets: Array<{ stepId: string; argument: ReportContentArgument }>;
  requestedPrefix?: string;
  workItemDisposition?: WorkItemReportChoice;
  userTexts: string[];
  sourcePlanHash?: string;
  stage2Connections?: PlanConnections;
  stage2ResourceLabels?: Record<string, string>;
}

export interface ReportObservationRecord {
  id: string;
  kind: ReportKind;
  sourceTool: string;
  sourceLabel: string;
  actorUserId: string;
  workspaceId: string;
  items: unknown[];
  renderedText: string;
  contentHash: string;
  createdAt: string;
}

function foldVietnamese(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

const REPORT_PREFIX_PATTERN =
  /(?:(?:giữ\s+)?(?:nguyên\s+văn\s+)?(?:mở\s+đầu|bắt\s+đầu)(?:\s+(?:nguyên\s+văn|tin(?:\s+nhắn)?|bản\s+tin|báo\s+cáo|danh\s+sách|nội\s+dung))*|(?:ở\s+)?đầu\s+tin(?:\s+nhắn)?|(?:với\s+|thêm\s+|dùng\s+|giữ\s+(?:nguyên\s+văn\s+)?)?tiền\s+tố|(?:with\s+|use\s+|keep\s+(?:literal\s+|verbatim\s+)?)?prefix(?:ed)?|start(?:ing)?(?:\s+(?:the\s+|this\s+)?(?:message|report|post|digest|summary|list|text))?\s+with|begin(?:ning)?(?:\s+(?:the\s+|this\s+)?(?:message|report|post|digest|summary|list|text))?\s+with)\s*(?:nguyên\s+văn\s+|verbatim\s+|literal\s+)?(?:bằng|là|với|by|with|is)?\s*[:：=]?\s*(?:"([^"\r\n]{1,200})"|“([^”\r\n]{1,200})”|'([^'\r\n]{1,200})'|(\[[^\]\r\n]{1,198}\]))/giu;

const SOURCE_FILTER_SUBJECT =
  /\b(?:issues?|tickets?|prs?|pull\s+requests?|cards?|thẻ|dòng|rows?|cột|columns?|ô|cells?|pages?|trang|tasks?|công\s+việc|mục|items?|tiêu\s+đề|titles?|tên|names?|mã|keys?|codes?|nhãn|labels?|subjects?)(?:\s+(?:jira|github|trello|notion|google\s+sheets?|sheets?|đang\s+mở|đã\s+đóng|quá\s+hạn|open|closed|nào|mà|whose|which|that|where|có|with|in|trong|trên|của))*\s*$/iu;

function isSourceFilterPrefixMatch(text: string, matchIndex: number): boolean {
  const clauseHead =
    text
      .slice(0, matchIndex)
      .split(/[,;.\n!?]|\b(?:rồi|sau\s+đó|và\s+gửi|rồi\s+gửi|then|and\s+(?:send|post|notify))\b/iu)
      .at(-1) ?? '';
  return SOURCE_FILTER_SUBJECT.test(clauseHead);
}

/** Strips explicit message-prefix instructions without touching source-filter clauses. */
export function stripRequestedReportPrefixes(text: string): string {
  return text.replace(REPORT_PREFIX_PATTERN, (full, _g1, _g2, _g3, _g4, offset) =>
    isSourceFilterPrefixMatch(text, offset as number) ? full : ' ',
  );
}

/** Keep explicit open-issue requests scoped to their Jira clause. */
export function requestsOpenJiraIssues(userTexts: readonly string[]): boolean {
  const subject = '(?:issues?|tickets?|tasks?|cong viec)';
  const open = new RegExp(`\\b(?:open (?:jira )?${subject}|${subject}(?: jira)? (?:dang mo|chua dong|chua hoan thanh|chua xong|(?:that are )?open))\\b`);
  const request = foldVietnamese(userTexts.map(stripRequestedReportPrefixes).join('\n'))
    .replace(/"[^"\n]*"|“[^”\n]*”|'[^'\n]*'/g, ' ');
  // Let the planner set filters explicitly for mixed, qualified and comparative requests.
  if ((request.match(/\bjira\b/g)?.length ?? 0) !== 1 ||
      /\b(?:closed|done|resolved|da dong|da xong|da hoan thanh)\b/.test(request)) return false;
  return request.split(/[.\n;!?]/)
    .some((clause) => /\bjira\b/.test(clause) &&
      !/\b(?:github|do not|don['’]t|exclude|khong|bo qua|loai tru)\b/.test(clause) && open.test(clause));
}

/**
 * The opening text the user asked the message to start with ("mở đầu bằng [X]"), taken verbatim
 * from the user's own words so it can be prepended to a grounded report without model-written content.
 */
export function requestedReportPrefix(userTexts: readonly string[]): string | undefined {
  for (const text of [...userTexts].reverse()) {
    let candidate: string | undefined;
    for (const match of text.matchAll(REPORT_PREFIX_PATTERN)) {
      if (isSourceFilterPrefixMatch(text, match.index ?? 0)) continue;
      const raw = (match[1] ?? match[2] ?? match[3] ?? match[4])?.replace(/[\r\n\t]+/g, ' ').trim();
      if (raw) candidate = raw;
    }
    if (candidate) return candidate;
  }
  return undefined;
}

/**
 * Detects whether the user asked for an aging GitHub issue report and extracts the day threshold
 * (default 7 when an aging phrase has no explicit number).
 */
export function githubIssueAgingDays(userTexts: readonly string[]): number | undefined {
  const cleaned = userTexts.map(stripRequestedReportPrefixes).join(' ');
  const folded = foldVietnamese(cleaned);
  const ageMatch =
    /(?:\b(?:qua|tren|hon|older\s+than|more\s+than|over|at\s+least)\s*(\d+)\s*(?:ngay|days?)\b|\btu\s*(\d+)\s*ngay\s+tro\s+len\b|\b(\d+)\+\s*(?:ngay|days?)\b)/i.exec(
      folded,
    );
  const rawDays = ageMatch?.[1] ?? ageMatch?.[2] ?? ageMatch?.[3];
  if (rawDays !== undefined) {
    return Number.parseInt(rawDays, 10);
  }
  if (/\b(?:ton\s+dong|ton\s+lau|qua\s+lau|lau\s+ngay|lau\s+roi|aging|ageing|stale|overdue)\b/i.test(folded)) {
    return 7;
  }
  return undefined;
}

/** Original user context is authoritative; model-written summaries are only a fallback. */
export function requiresReportEvidence(userTexts: readonly string[]): boolean {
  const fold = foldVietnamese;
  const topic = /\b(?:prs?|pull requests?|issues?|jira|sprints?|sheets?|spreadsheets?|bang tinh|so lieu|ban phat hanh|cac thay doi)\b/;
  const externalTopic =
    /(?:(?<![\p{L}\p{N}_])ext\.[a-z0-9_-]+(?![\p{L}\p{N}_])|\b(?:khach hang|du lieu|ho so|don hang|hoa don|doanh thu|customers?|contacts?|deals?|leads?|records?|analytics|crm|erp)\b)/iu;
  const report = /\b(?:bao cao|tong hop|thong ke|tom tat|reports?|digest|summary|summari[sz]e|progress|aging)\b/;
  const read = /\b(?:danh sach|liet ke|doc|xem|kiem tra|lay|dem|bao nhieu|may|hien co|co nhung|tim|tra cuu|list|read|show|find|fetch|lookup|which|how many|what)\b/;
  const send = /(?<![\p{L}\p{N}_])(?:gửi|nhắn|gui|send|post|notify)(?![\p{L}\p{N}_])/iu;
  const sourceMutation = /\b(?:tao|them|ghi|cap nhat|sua|dong|gan|mo|create|add|append|update|close|assign|delete)\s+(?:(?:moi|mot|cac|a|an|the|new|github|google|nhan|bug|cho)\s+)*(?:prs?|pull requests?|issues?|tickets?|jira|sprints?|sheets?|spreadsheets?|bang tinh|dong|rows?|cells?|the|cards?|trello)\b/;
  const rawLatest = userTexts.at(-1) ?? '';
  const latest = fold(stripRequestedReportPrefixes(rawLatest));
  const outsideQuotes = latest.replace(/"[^"\n]*"|“[^”\n]*”|'[^'\n]*'/g, '');
  // A user may send their own literal words, including numbers or the word "report".
  if (send.test(rawLatest) && (outsideQuotes !== latest || /\b(?:nguyen van|verbatim|literal)\b/.test(latest)) &&
      !(report.test(outsideQuotes) || read.test(outsideQuotes))) return false;
  return userTexts.some((text) => {
    let value = fold(stripRequestedReportPrefixes(text));
    const hasNativeTopic = topic.test(value);
    const hasExternalTopic = externalTopic.test(value);
    if (!hasNativeTopic && !hasExternalTopic) return false;
    // A title/body is authored payload, not a second requested action. Keep any
    // subsequent action clause so "create issue; summarize PRs" still needs evidence.
    const payload = /\b(?:with\s+)?(?:title|body|description|tieu de|noi dung|mo ta)\s*[:=]?\s*/.exec(value);
    if (payload) {
      const tail = value.slice(payload.index + payload[0].length);
      const nextAction = /(?:[.;!?]\s*|\b(?:and|then|va|roi)\s+)(?=(?:gui|send|post|notify|bao cao|tong hop|thong ke|tom tat|report|summari[sz]e|dem|count|list|find|read)\b)/.exec(tail);
      value = value.slice(0, payload.index) + (nextAction ? tail.slice(nextAction.index) : '');
    }
    const mutation = sourceMutation.exec(value);
    if (mutation) {
      const before = value.slice(0, mutation.index);
      const after = value.slice(mutation.index + mutation[0].length);
      const separateReport = /(?:^|[.;!?]\s*|\b(?:va|roi|and|then|de)\s+)(?:(?:gui|send|post)\s+(?:a\s+)?)?(?:bao cao|tong hop|thong ke|tom tat|reports?|digest|summary|summari[sz]e|dem|count|danh sach|list)\b/;
      return (
        ((topic.test(before) || externalTopic.test(before)) && report.test(before)) ||
        separateReport.test(before) ||
        separateReport.test(after)
      );
    }
    // Reading a contact table solely to address an ordinary email is not a data report.
    if (!report.test(value) && !/\b(?:dem|bao nhieu|tong so|ket qua|count|results?|how many)\b/.test(value) && /\b(?:khach hang|dia chi|nguoi nhan|recipients?|contacts?)\b/.test(value) &&
        /\b(?:gui email|send (?:an? )?email)\b/.test(value)) return false;
    if (!hasNativeTopic && hasExternalTopic) {
      return report.test(value) || (read.test(value) && send.test(text));
    }
    return report.test(value) || read.test(value) || send.test(text);
  });
}

/** Detect literal instructions so a mixed report request can clarify before any write. */
export function reportLiteralBodies(userTexts: readonly string[]): string[] {
  return userTexts
    .map(stripRequestedReportPrefixes)
    .flatMap(text => [...text.matchAll(/(?:nguyên văn|verbatim|literal|exact(?:ly)?(?: this)?(?: message| text)?)[^"'“”\n]{0,48}(?:"([^"\n]*)"|“([^”\n]*)”|'([^'\n]*)')/giu)]
      .map(match => match[1] ?? match[2] ?? match[3] ?? ''));
}

export const REPORT_SOURCE_TOOL_KINDS: Readonly<Record<string, ReportKind>> = {
  'github.list_pull_requests': 'github_prs',
  'github.list_issues': 'github_issues',
  'github.search_issues': 'github_issues',
  'myjira.search_issues': 'jira_progress',
  'jira.search_issues': 'jira_progress',
  'mysheets.read_range': 'sheets_summary',
  'mysheets.search_rows': 'sheets_summary',
  'mysheets.aggregate_rows': 'sheets_summary',
  'sheets.read_range': 'sheets_summary',
  'sheets.search_rows': 'sheets_summary',
  'sheets.aggregate_rows': 'sheets_summary',
};

export const REPORT_SOURCE_TOOLS: ReadonlySet<string> = new Set(
  Object.keys(REPORT_SOURCE_TOOL_KINDS),
);

const WORK_ITEM_TOOL_PATTERN = /^(?:github|myjira|jira|trello)\./;

export function isWorkItemWriteStep(step: { tool?: unknown } | null | undefined): boolean {
  return Boolean(
    step &&
      typeof step.tool === 'string' &&
      !REPORT_SOURCE_TOOLS.has(step.tool) &&
      WORK_ITEM_TOOL_PATTERN.test(step.tool),
  );
}

export function workItemContentArgument(tool: string): ReportContentArgument {
  if (tool.startsWith('trello.')) return 'desc';
  if (tool === 'jira.create_issue' || tool === 'myjira.create_issue') return 'description';
  return 'body';
}

export function workItemTitleArgument(tool: string): 'title' | 'summary' {
  if (tool === 'jira.create_issue' || tool === 'myjira.create_issue') return 'summary';
  return 'title';
}

/**
 * Extracts explicit user-authored title and body/description for a work item from user messages.
 */
export function extractExplicitWorkItemPayload(userTexts: readonly string[]): {
  explicitTitle?: string;
  explicitBody?: string;
} {
  let explicitTitle: string | undefined;
  let explicitBody: string | undefined;

  const titleRegex =
    /(?:với\s+|with\s+)?(?:tiêu\s+đề|tieu\s+de|title|summary|tên\s+thẻ|ten\s+the)\s*(?:là|la|is|:|=)?\s*(?:"([^"\n]+)"|“([^”\n]+)”|'([^'\n]+)')/giu;
  const bodyRegex =
    /(?:với\s+|with\s+|và\s+|and\s+|dùng\s+|use\s+)?(?:nội\s+dung(?:\s+riêng)?|noi\s+dung(?:\s+rieng)?|mô\s+tả|mo\s+ta|body|description|desc)\s*(?:cho\s+[^:"'“”\n]{1,40}\s*)?(?:là|la|is|:|=)?\s*(?:"([^"\n]+)"|“([^”\n]+)”|'([^'\n]+)')/giu;

  for (const text of userTexts) {
    for (const m of text.matchAll(titleRegex)) {
      const val = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (val) explicitTitle = val;
    }
    for (const m of text.matchAll(bodyRegex)) {
      const val = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (val) explicitBody = val;
    }
  }

  return { explicitTitle, explicitBody };
}

/**
 * Classifies a user's clarification reply into 'report_content' | 'separate_content' | null.
 */
export function classifyWorkItemClarificationReply(replyText: string): WorkItemReportChoice | null {
  const raw = replyText.replace(/^Original request:[\s\S]*?\nClarification answer:\s*/i, '').trim();
  if (!raw) return null;

  const folded = foldVietnamese(raw);
  const opt1Folded = foldVietnamese(WORK_ITEM_REPORT_CLARIFICATION_OPTIONS[0]);
  const opt2Folded = foldVietnamese(WORK_ITEM_REPORT_CLARIFICATION_OPTIONS[1]);

  if (raw === '1' || folded === opt1Folded) return 'report_content';
  if (raw === '2' || folded === opt2Folded) return 'separate_content';

  const wantsReport =
    /\b(?:dung\s+bao\s+cao|lay\s+bao\s+cao|bao\s+cao\s+du\s+lieu|noi\s+dung\s+(?:cong\s+viec\s+moi\s+)?la\s+bao\s+cao|gan\s+bao\s+cao|use\s+(?:the\s+)?(?:data\s+)?report|report\s+(?:data\s+)?as\s+(?:the\s+)?(?:content|body|description|issue|card))\b/i.test(
      folded,
    );
  const wantsSeparate =
    /\b(?:noi\s+dung\s+rieng|mot\s+noi\s+dung\s+rieng|dung\s+rieng|mo\s+ta\s+rieng|separate\s+(?:content|body|description)|custom\s+(?:content|body|description)|own\s+(?:content|body|description))\b/i.test(
      folded,
    );

  if (wantsReport && !wantsSeparate) return 'report_content';
  if (wantsSeparate && !wantsReport) return 'separate_content';
  return null;
}

/**
 * Resolves the work-item vs report disposition contract across Turn 1 and Turn 2+.
 */
export function resolveWorkItemReportClarification(params: {
  userMessage: string;
  groundingUserTexts: readonly string[];
  history?: ReadonlyArray<{ role: string; content: string }>;
  pendingState?: WorkItemReportClarificationState | null;
  hasDedicatedNotificationTarget: boolean;
}): WorkItemReportResolution {
  const { userMessage, groundingUserTexts, history = [], pendingState, hasDedicatedNotificationTarget } = params;
  const allTexts = groundingUserTexts.length > 0 ? groundingUserTexts : [userMessage];
  const { explicitTitle, explicitBody } = extractExplicitWorkItemPayload(allTexts);

  const historyHadClarification = history.some(
    (msg) =>
      msg.role === 'assistant' &&
      typeof msg.content === 'string' &&
      msg.content.includes('Bạn muốn nội dung công việc mới là báo cáo dữ liệu hay một nội dung riêng?'),
  );

  const isClarificationTurn = Boolean(pendingState && pendingState.status === 'pending') || historyHadClarification;

  if (isClarificationTurn) {
    const choice = classifyWorkItemClarificationReply(userMessage);
    if (!choice) {
      // Also allow a Turn 2 reply that directly supplies both explicit title and explicit body for the separate work item
      const replyPayload = extractExplicitWorkItemPayload([userMessage]);
      if (replyPayload.explicitTitle && replyPayload.explicitBody) {
        return {
          status: 'resolved',
          choice: 'separate_content',
          explicitTitle: replyPayload.explicitTitle,
          explicitBody: replyPayload.explicitBody,
        };
      }
      return { status: 'invalid_reply', explicitTitle, explicitBody };
    }
    return {
      status: 'resolved',
      choice,
      explicitTitle,
      explicitBody,
    };
  }

  // Turn 1: only auto-resolve as separate_content when there is a dedicated notification target
  // AND the user explicitly authored both a separate title and separate body for the work item.
  if (hasDedicatedNotificationTarget && explicitTitle && explicitBody) {
    return {
      status: 'resolved',
      choice: 'separate_content',
      explicitTitle,
      explicitBody,
    };
  }

  return {
    status: 'unclarified',
    explicitTitle,
    explicitBody,
  };
}

/** Every content field in a report must be bound, including references and earlier writes. */
export function reportOutputTargets(
  steps: readonly { id: string; tool: string; args: Record<string, unknown> }[],
  options?: {
    userTexts?: readonly string[];
    workItemChoice?: WorkItemReportChoice;
    readStepIds?: ReadonlySet<string>;
    toolCatalog?: ReadonlyMap<string, Pick<ToolDefinition, 'sideEffect'>> | readonly Pick<ToolDefinition, 'name' | 'sideEffect'>[];
    stepPolicies?: Record<string, { sideEffect?: string } | undefined>;
  },
): Array<{ stepId: string; argument: ReportContentArgument }> {
  const catalogSideEffect = (toolName: string): string | undefined => {
    if (!options?.toolCatalog) return undefined;
    if (options.toolCatalog instanceof Map) {
      return (options.toolCatalog as ReadonlyMap<string, Pick<ToolDefinition, 'sideEffect'>>).get(toolName)?.sideEffect;
    }
    if (Array.isArray(options.toolCatalog)) {
      return options.toolCatalog.find((t) => t.name === toolName)?.sideEffect;
    }
    return undefined;
  };
  const isReadSourceStep = (step: { id: string; tool: string }): boolean => {
    if (REPORT_SOURCE_TOOLS.has(step.tool)) return true;
    if (options?.readStepIds?.has(step.id)) return true;
    if (options?.stepPolicies?.[step.id]?.sideEffect === 'read') return true;
    if (catalogSideEffect(step.tool) === 'read') return true;
    return false;
  };
  const candidateArgs: readonly ReportContentArgument[] = ['text', 'body', 'content', 'desc', 'description'];
  const allTargets = steps.flatMap((step) =>
    !step || typeof step.tool !== 'string' || isReadSourceStep(step)
      ? []
      : candidateArgs
          .filter((argument) => Object.hasOwn(step.args ?? {}, argument))
          .map((argument) => ({ stepId: step.id, argument, tool: step.tool, value: step.args?.[argument] })),
  );

  const nonWorkItemTargets = allTargets.filter((target) => !WORK_ITEM_TOOL_PATTERN.test(target.tool));
  if (nonWorkItemTargets.length === 0) {
    return allTargets.map(({ stepId, argument }) => ({ stepId, argument }));
  }

  // Determined choice from options or from the latest user text in userTexts
  const inferredChoice =
    options?.workItemChoice ??
    (options?.userTexts && options.userTexts.length > 0
      ? classifyWorkItemClarificationReply(options.userTexts.at(-1) ?? '') ?? undefined
      : undefined);

  if (inferredChoice === 'report_content') {
    return allTargets.map(({ stepId, argument }) => ({ stepId, argument }));
  }

  const { explicitBody } = extractExplicitWorkItemPayload(options?.userTexts ?? []);

  return allTargets
    .filter((target) => {
      if (!WORK_ITEM_TOOL_PATTERN.test(target.tool)) {
        return true;
      }
      // A work-item step's content field is only exempt from reportEvidence hash binding when
      // the user explicitly authored that exact separate body in userTexts.
      if (
        explicitBody !== undefined &&
        typeof target.value === 'string' &&
        target.value.trim() === explicitBody.trim()
      ) {
        return false;
      }
      return true;
    })
    .map(({ stepId, argument }) => ({ stepId, argument }));
}
