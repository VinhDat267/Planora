import { GITHUB_SERVICE, PERSONAL_OPT_IN_SERVICES, SERVICE_REGISTRY, getServiceMetadata } from '@wap/tool-schemas';

const GITHUB_ID = GITHUB_SERVICE.id.toLowerCase();
const SERVICE_IDS = new Set(
  [...SERVICE_REGISTRY, ...PERSONAL_OPT_IN_SERVICES].map((service) => service.id.toLowerCase()),
);

export type RepoSelection =
  | { kind: 'none'; implicitNames: ReadonlySet<string> }
  | { kind: 'explicit'; fullNames: string[]; shortNames: string[] }
  | { kind: 'unclear' };

type TokenKind =
  | 'word'
  | 'quoted'
  | 'unclosed_quote'
  | 'comma'
  | 'colon'
  | 'amp'
  | 'period'
  | 'punct';

interface Token {
  kind: TokenKind;
  raw: string;
  value: string;
  lower: string;
  start: number;
  end: number;
}

const QUOTE_PAIRS: Record<string, string> = {
  '"': '"',
  "'": "'",
  '`': '`',
  '\u201C': '\u201D',
  '\u2018': '\u2019',
};

const WORD_START_RE = /[\p{L}\p{N}_-]/u;
const ASCII_IDENT_RE = /[A-Za-z0-9_-]/;
const WORD_CHAR_RE = /[\p{L}\p{N}_./-]/u;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const LETTER_RE = /\p{L}/u;

const REPO_KEYWORDS = new Set(['repo', 'repos', 'repository', 'repositories']);
const PLURAL_REPO_KEYWORDS = new Set(['repos', 'repositories']);

const UNQUOTED_REPO_TOKEN_RE =
  /^(?:\.(?=[A-Za-z0-9_-])|[A-Za-z0-9_-])[A-Za-z0-9_.-]*(?:\/(?:\.(?=[A-Za-z0-9_-])|[A-Za-z0-9_-])[A-Za-z0-9_.-]*)*$/;
const QUOTED_REPO_TOKEN_RE =
  /^(?:\.(?=[A-Za-z0-9_-])|[A-Za-z0-9_-])[A-Za-z0-9_.-]*(?:\/(?:\.(?=[A-Za-z0-9_-])|[A-Za-z0-9_-])[A-Za-z0-9_.-]*)*$/;
const STANDALONE_FULL_NAME_RE =
  /^(?:\.(?=[A-Za-z0-9_-])|[A-Za-z0-9_-])[A-Za-z0-9_.-]*(?:\/(?:\.(?=[A-Za-z0-9_-])|[A-Za-z0-9_-])[A-Za-z0-9_.-]*)+$/;
const NUMERIC_PATH_RE = /^\d+(?:\/\d+)+$/;
const DIGITS_ONLY_RE = /^\d+$/;
const CLOCK_SUFFIX_RE = /^\d{1,2}(?:am|pm|h)$/i;
const CLOCK_HOUR_RE = /^\d{1,2}$/;
const CLOCK_MINUTE_RE = /^\d{2}(?:am|pm)?$/i;

const GENERIC_REPO_FOLLOWERS = new Set([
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
  'gửi',
  'mỗi',
  'moi',
  'hàng',
  'hang',
  'hằng',
  'trên',
  'tren',
  'trong',
  'vào',
  'vao',
  'đến',
  'den',
  'lúc',
  'luc',
  'của',
  'cua',
  'qua',
  'lên',
  'len',
  'cho',
  'và',
  'va',
  'hoặc',
  'hoac',
  'là',
  'la',
  'này',
  'nay',
  'nào',
  'nao',
  'rồi',
  'từ',
  'với',
]);

const UNCONDITIONAL_DELIVERY_WORDS = new Set(['rồi', 'then', 'gửi']);
const VI_DELIVERY_PREPOSITIONS = new Set([
  'qua', 'vao', 'vào', 'den', 'đến', 'toi', 'tới', 'len', 'lên',
  've', 'về', 'cho', 'sang', 'tren', 'trên', 'tai', 'tại',
]);
const DELIVERY_TARGET_NOUNS = new Set(['nhom', 'nhóm', 'kenh', 'kênh', 'group', 'channel']);
const VERB_DELIVERY_WORDS = new Set(['send', 'notify']);
const POST_PREPOSITIONS = new Set(['to', 'on', 'in', 'into', 'via']);

const VI_ACTION_CLAUSE_WORDS = new Set(['xem', 'lấy', 'đọc', 'thẻ', 'bảng']);
const EN_ACTION_CLAUSE_WORDS = new Set([
  'check',
  'list',
  'fetch',
  'get',
  'read',
  'show',
  'summarize',
]);

const EMAIL_CLAUSE_FOLLOWERS = new Set([
  'chưa',
  'mới',
  'từ',
  'gửi',
  'unread',
  'new',
  'from',
  'received',
]);

const CALENDAR_VI_FOLLOWERS = new Set(['họp', 'hôm', 'tuần', 'ngày', 'trên', 'của', 'làm']);

const CARD_BOARD_FOLLOWERS = new Set([
  'trên',
  'của',
  'đến',
  'gửi',
  'on',
  'in',
  'from',
  'due',
  'send',
  'to',
]);

const SERVICE_CLAUSE_FOLLOWERS = new Set([
  'gửi',
  'send',
  'board',
  'boards',
  'bảng',
  'thẻ',
  'card',
  'cards',
  'issue',
  'issues',
  'channel',
  'kênh',
  'chat',
  'nhóm',
  'lịch',
]);

const STRICT_PR_STALE_FOLLOWERS = new Set([
  'quá',
  'trên',
  'hơn',
  'chờ',
  'older',
  'stale',
  'unreviewed',
  'waiting',
  'overdue',
]);

const PR_CONDITION_FOLLOWERS = new Set([
  ...STRICT_PR_STALE_FOLLOWERS,
  'chưa',
  'đang',
  'mở',
  'cũ',
  'mới',
  'bị',
  'không',
  'cần',
  'đợi',
  'open',
  'pending',
  'without',
  'over',
  'more',
  'aged',
  'created',
]);

const ISSUE_CONDITION_FOLLOWERS = new Set([
  'mới',
  'mở',
  'chưa',
  'không',
  'quá',
  'trên',
  'hơn',
  'cũ',
  'đang',
  'cần',
  'open',
  'new',
  'unassigned',
  'without',
  'older',
  'stale',
  'created',
  'over',
]);

const PR_ISSUE_ADJECTIVES = new Set([
  'stale',
  'open',
  'new',
  'unassigned',
  'draft',
  'pending',
  'overdue',
]);

const PR_ISSUE_NOUNS = new Set(['pr', 'prs', 'pull', 'pull-request', 'pull-requests', 'issue', 'issues']);

const ACCENTED_SCHEDULE_LEADS = new Set(['mỗi', 'hàng', 'hằng', 'lúc']);
const VI_SCHEDULE_UNITS = new Set([
  'ngay',
  'ngày',
  'sang',
  'sáng',
  'chieu',
  'chiều',
  'toi',
  'tối',
  'tuan',
  'tuần',
  'thang',
  'tháng',
  'thu',
  'thứ',
  'gio',
  'giờ',
  'luc',
  'lúc',
]);
const EVERY_SCHEDULE_UNITS = new Set([
  'morning',
  'afternoon',
  'evening',
  'night',
  'day',
  'week',
  'month',
  'hour',
  'weekday',
  'weekend',
  'other',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
  'sun',
]);
const WEEKDAY_WORDS = new Set([
  'monday',
  'mondays',
  'tuesday',
  'tuesdays',
  'wednesday',
  'wednesdays',
  'thursday',
  'thursdays',
  'friday',
  'fridays',
  'saturday',
  'saturdays',
  'sunday',
  'sundays',
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
  'sun',
]);
const STRICT_SCHEDULE_FOLLOWERS = new Set([
  'at',
  'on',
  'in',
  'every',
  'from',
  'lúc',
  'luc',
  'vào',
  'vao',
  'mỗi',
  'moi',
  'morning',
  'afternoon',
  'evening',
  'night',
]);
const TIME_OF_DAY_VI = new Set(['sáng', 'sang', 'chiều', 'chieu', 'tối', 'toi']);

const COUNT_UNITS = new Set([
  'ngày',
  'ngay',
  'giờ',
  'gio',
  'tiếng',
  'tieng',
  'tuần',
  'tuan',
  'tháng',
  'thang',
  'day',
  'days',
  'hour',
  'hours',
  'week',
  'weeks',
  'month',
  'months',
  'issue',
  'issues',
  'pr',
  'prs',
  'card',
  'cards',
]);

const BARE_REPO_TAIL_WORDS = new Set([
  'và',
  'and',
  'gửi',
  'gui',
  'lên',
  'len',
  'vào',
  'vao',
  'qua',
  'sang',
  'tới',
  'toi',
  'đến',
  'den',
  'cho',
  'trên',
  'tren',
  'trong',
  'mỗi',
  'moi',
  'hàng',
  'hang',
  'hằng',
  'lúc',
  'luc',
  'ngày',
  'ngay',
  'quá',
  'hơn',
  'hon',
  'to',
  'in',
  'into',
  'on',
  'via',
  'every',
  'daily',
  'weekly',
  'monthly',
  'at',
  'for',
  'rồi',
  'then',
  'send',
  'notify',
]);

const AMBIGUOUS_BARE_KEYWORDS = new Set([
  'pr',
  'prs',
  'pull',
  'pull-request',
  'pull-requests',
  'issue',
  'issues',
  'daily',
  'weekly',
  'monthly',
  'every',
  'via',
  'then',
  'send',
  'notify',
  'check',
  'list',
  'fetch',
  'get',
  'read',
  'show',
  'summarize',
]);

function tokenize(request: string): Token[] {
  const tokens: Token[] = [];
  const len = request.length;
  let i = 0;

  while (i < len) {
    const ch = request[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    const closingQuote = QUOTE_PAIRS[ch];
    const isContractionApostrophe =
      ch === "'" && i > 0 && LETTER_OR_DIGIT_RE.test(request[i - 1]!);
    if (closingQuote && !isContractionApostrophe) {
      const start = i;
      const closeIdx = request.indexOf(closingQuote, i + 1);
      if (closeIdx === -1) {
        const raw = request.slice(start);
        tokens.push({
          kind: 'unclosed_quote',
          raw,
          value: raw.slice(1),
          lower: raw.slice(1).toLowerCase(),
          start,
          end: len,
        });
        return tokens;
      }
      const value = request.slice(start + 1, closeIdx);
      const raw = request.slice(start, closeIdx + 1);
      tokens.push({
        kind: 'quoted',
        raw,
        value,
        lower: value.toLowerCase(),
        start,
        end: closeIdx + 1,
      });
      i = closeIdx + 1;
      continue;
    }

    const startsWord =
      WORD_START_RE.test(ch) ||
      (ch === '.' && i + 1 < len && ASCII_IDENT_RE.test(request[i + 1]!));
    if (startsWord) {
      const start = i;
      i += 1;
      while (i < len) {
        const cur = request[i]!;
        if (WORD_CHAR_RE.test(cur)) {
          i += 1;
          continue;
        }
        if (
          cur === "'" &&
          i + 1 < len &&
          LETTER_RE.test(request[i - 1]!) &&
          LETTER_RE.test(request[i + 1]!)
        ) {
          i += 1;
          continue;
        }
        break;
      }
      let end = i;
      while (end > start && request[end - 1] === '.') {
        end -= 1;
      }
      const raw = request.slice(start, end);
      tokens.push({
        kind: 'word',
        raw,
        value: raw,
        lower: raw.toLowerCase(),
        start,
        end,
      });
      i = end;
      continue;
    }

    const kind: TokenKind =
      ch === ','
        ? 'comma'
        : ch === ':'
          ? 'colon'
          : ch === '&'
            ? 'amp'
            : ch === '.'
              ? 'period'
              : 'punct';
    tokens.push({
      kind,
      raw: ch,
      value: ch,
      lower: ch,
      start: i,
      end: i + 1,
    });
    i += 1;
  }

  return tokens;
}

function isWord(tok: Token | undefined, lower?: string): tok is Token {
  if (!tok || tok.kind !== 'word') return false;
  return lower === undefined || tok.lower === lower;
}

function isListConjunction(tok: Token | undefined): boolean {
  return tok?.kind === 'amp' || isWord(tok, 'and') || isWord(tok, 'và');
}

function isListSeparator(tok: Token | undefined): boolean {
  return tok?.kind === 'comma' || isListConjunction(tok);
}

function isStandaloneFullName(value: string): boolean {
  return value.includes('/') && STANDALONE_FULL_NAME_RE.test(value) && !NUMERIC_PATH_RE.test(value);
}

function isMessagingService(token: Token | undefined): boolean {
  return isWord(token) && getServiceMetadata(token.lower)?.ui.category === 'messaging';
}

function destinationContext(tokens: readonly Token[], i: number): 'group' | 'unclear' | undefined {
  const end = tokens[i - 1]?.kind === 'colon' ? i - 2 : i - 1;
  const service = isMessagingService(tokens[end]);
  const noun = tokens[service ? end - 1 : end];
  const group = isWord(noun) && DELIVERY_TARGET_NOUNS.has(noun.lower);
  if (group && (service || isMessagingService(tokens[end - 1]))) return 'group';
  if (service || group) return 'unclear';
}

// In a repo list, "gui" can be a name or unaccented "gửi". A partial delivery
// phrase must not turn into a repository just because that name is in scope.
function classifyGui(tokens: readonly Token[], i: number): 'delivery' | 'timed' | 'unclear' | 'repo' {
  let cursor = i + 1;
  let target = tokens[cursor];
  if (isWord(target, 'vào') || isWord(target, 'vao')) {
    const time = tokens[cursor + 1];
    if (isWord(time) && /^(?:lúc|luc|thứ|thu|\d{1,2}(?:h\d{0,2}|am|pm)?)$/.test(time.lower)) {
      return 'timed';
    }
  }
  if ((isWord(target, 'trên') || isWord(target, 'tren')) && isWord(tokens[cursor + 1], GITHUB_ID)) {
    return 'repo';
  }
  if (isWord(target) && VI_DELIVERY_PREPOSITIONS.has(target.lower)) {
    cursor += 1;
    target = tokens[cursor];
  }
  if (isWord(target) && DELIVERY_TARGET_NOUNS.has(target.lower)) {
    cursor += 1;
    target = tokens[cursor];
  }
  if (isMessagingService(target)) return 'delivery';
  return cursor > i + 1 ? 'unclear' : 'repo';
}

function isDeliveryOrTransitionClause(tokens: readonly Token[], i: number): boolean {
  const cur = tokens[i];
  const next = tokens[i + 1];
  if (!isWord(cur)) return false;

  if (UNCONDITIONAL_DELIVERY_WORDS.has(cur.lower)) return !isListSeparator(next);
  if (cur.lower === 'gui') return classifyGui(tokens, i) === 'delivery';
  if (cur.lower === 'sau' && isWord(next, 'đó')) return true;
  if (cur.lower === 'bằng' && isWord(next, 'tiếng')) return true;
  if (cur.lower === 'post' && isWord(next) && POST_PREPOSITIONS.has(next.lower)) return true;
  if (
    (VERB_DELIVERY_WORDS.has(cur.lower) || cur.lower === 'via') &&
    isWord(next) &&
    !isListSeparator(next) &&
    !isWord(next, 'then') &&
    !isWord(next, 'rồi')
  ) {
    return true;
  }
  if (
    (cur.lower === 'chatid' || cur.lower === 'chat_id') &&
    (next?.kind === 'colon' || (isWord(next) && /^-?\d+$/.test(next.value)))
  ) {
    return true;
  }
  if (cur.lower === 'chat' && isWord(next, 'id')) return true;
  return false;
}

function isOtherActionOrSourceClause(tokens: readonly Token[], i: number): boolean {
  const cur = tokens[i];
  const next = tokens[i + 1];
  if (!isWord(cur)) return false;

  if (VI_ACTION_CLAUSE_WORDS.has(cur.lower)) return true;
  if (
    EN_ACTION_CLAUSE_WORDS.has(cur.lower) &&
    isWord(next) &&
    !isListSeparator(next) &&
    !isWord(next, 'then') &&
    !isWord(next, 'rồi')
  ) {
    return true;
  }
  if (cur.lower === 'các' && isWord(next)) return true;
  if (cur.lower === 'tóm' && isWord(next, 'tắt')) return true;
  if (cur.lower === 'tổng' && isWord(next, 'hợp')) return true;
  if (cur.lower === 'kiểm' && isWord(next, 'tra')) return true;
  if ((cur.lower === 'email' || cur.lower === 'mail') && isWord(next) && EMAIL_CLAUSE_FOLLOWERS.has(next.lower)) {
    return true;
  }
  if (cur.lower === 'lịch' && isWord(next) && CALENDAR_VI_FOLLOWERS.has(next.lower)) {
    return true;
  }
  if (
    (cur.lower === 'card' || cur.lower === 'cards' || cur.lower === 'board' || cur.lower === 'boards') &&
    isWord(next) &&
    CARD_BOARD_FOLLOWERS.has(next.lower)
  ) {
    return true;
  }
  return false;
}

function isServiceClause(tokens: readonly Token[], i: number): boolean {
  const cur = tokens[i];
  const next = tokens[i + 1];
  if (!isWord(cur) || cur.lower === GITHUB_ID || !SERVICE_IDS.has(cur.lower)) return false;
  return isWord(next) && SERVICE_CLAUSE_FOLLOWERS.has(next.lower);
}

function isPrOrIssueConditionClause(tokens: readonly Token[], i: number): boolean {
  const cur = tokens[i];
  const next = tokens[i + 1];
  if (!isWord(cur)) return false;

  if (cur.lower === 'pull' && isWord(next) && (next.lower === 'request' || next.lower === 'requests')) {
    return true;
  }
  if (cur.lower === 'pull-request' || cur.lower === 'pull-requests') {
    if (!next || next.kind === 'period') return true;
    if (isWord(next) && PR_CONDITION_FOLLOWERS.has(next.lower)) return true;
    if (isDeliveryOrTransitionClause(tokens, i + 1)) return true;
    return false;
  }
  if ((cur.lower === 'pr' || cur.lower === 'prs') && isWord(next) && PR_CONDITION_FOLLOWERS.has(next.lower)) {
    return true;
  }
  if (cur.lower === 'issue' || cur.lower === 'issues') {
    if (!next || next.kind === 'period') return true;
    if (isWord(next) && ISSUE_CONDITION_FOLLOWERS.has(next.lower)) return true;
    if (isDeliveryOrTransitionClause(tokens, i + 1)) return true;
    return false;
  }
  if (PR_ISSUE_ADJECTIVES.has(cur.lower) && isWord(next) && PR_ISSUE_NOUNS.has(next.lower)) {
    return true;
  }
  return false;
}

function isClockOrWeekdaySchedule(tokens: readonly Token[], i: number): boolean {
  const cur = tokens[i];
  const next = tokens[i + 1];
  const afterNext = tokens[i + 2];
  if (!isWord(cur)) return false;

  // HH:MM (e.g. 09:00, 8:30am)
  if (
    CLOCK_HOUR_RE.test(cur.value) &&
    next?.kind === 'colon' &&
    isWord(afterNext) &&
    CLOCK_MINUTE_RE.test(afterNext.value)
  ) {
    return true;
  }
  // 9am, 10pm, 8h followed by delivery, time-of-day, period, or EOF
  if (CLOCK_SUFFIX_RE.test(cur.value)) {
    if (!next || next.kind === 'period') return true;
    if (isWord(next) && TIME_OF_DAY_VI.has(next.lower)) return true;
    if (isDeliveryOrTransitionClause(tokens, i + 1)) return true;
    return false;
  }
  // Weekday schedule (e.g. Mondays at 9am via Telegram)
  if (WEEKDAY_WORDS.has(cur.lower)) {
    if (!next || next.kind === 'period') return true;
    if (isWord(next) && (next.lower === 'at' || next.lower === 'lúc' || next.lower === 'luc')) {
      return true;
    }
    if (isDeliveryOrTransitionClause(tokens, i + 1)) return true;
    return false;
  }
  return false;
}

function isConfirmedClauseStart(tokens: readonly Token[], i: number): boolean {
  return (
    isDeliveryOrTransitionClause(tokens, i) ||
    isPrOrIssueConditionClause(tokens, i) ||
    isOtherActionOrSourceClause(tokens, i) ||
    isServiceClause(tokens, i) ||
    isClockOrWeekdaySchedule(tokens, i) ||
    isScheduleOrDateClause(tokens, i, false, false)
  );
}

function isScheduleOrDateClause(
  tokens: readonly Token[],
  i: number,
  sepWasComma: boolean,
  allowAfterSeparator = true,
): boolean {
  const cur = tokens[i];
  const next = tokens[i + 1];
  if (!isWord(cur)) return false;

  if (isClockOrWeekdaySchedule(tokens, i)) return true;

  if (ACCENTED_SCHEDULE_LEADS.has(cur.lower) && isWord(next) && !isListSeparator(next)) {
    return true;
  }
  if ((cur.lower === 'moi' || cur.lower === 'hang') && isWord(next) && VI_SCHEDULE_UNITS.has(next.lower)) {
    return true;
  }
  if (
    (cur.lower === 'luc' || cur.lower === 'vao') &&
    isWord(next) &&
    (/^\d/.test(next.value) || VI_SCHEDULE_UNITS.has(next.lower) || next.lower === 'moi' || next.lower === 'mỗi')
  ) {
    return true;
  }
  if (
    cur.lower === 'every' &&
    isWord(next) &&
    (EVERY_SCHEDULE_UNITS.has(next.lower) || DIGITS_ONLY_RE.test(next.value))
  ) {
    return true;
  }
  if (cur.lower === 'daily' || cur.lower === 'weekly' || cur.lower === 'monthly') {
    if (isWord(next) && STRICT_SCHEDULE_FOLLOWERS.has(next.lower)) return true;
    if (sepWasComma) {
      if (!next || next.kind === 'period') return true;
      if (isDeliveryOrTransitionClause(tokens, i + 1)) return true;
      if (allowAfterSeparator && isListSeparator(next) && isConfirmedClauseStart(tokens, i + 2)) {
        return true;
      }
    }
    return false;
  }
  if (
    (cur.lower === 'at' || cur.lower === 'vào') &&
    isWord(next) &&
    (/^\d/.test(next.value) || next.lower === 'lúc' || next.lower === 'luc' || next.lower === 'thứ' || next.lower === 'thu')
  ) {
    return true;
  }
  if (
    (cur.lower === 'ngày' || cur.lower === 'ngay') &&
    isWord(next) &&
    (/^\d/.test(next.value) || next.lower === 'mai')
  ) {
    return true;
  }
  if (DIGITS_ONLY_RE.test(cur.value) && isWord(next) && COUNT_UNITS.has(next.lower)) {
    return true;
  }
  return false;
}

function isValidBareRepoTail(tokens: readonly Token[], nextIdx: number): boolean {
  const next = tokens[nextIdx];
  if (!next) return true;
  if (
    next.kind === 'comma' ||
    next.kind === 'period' ||
    next.kind === 'amp' ||
    (next.kind === 'punct' && /^[;!?)]$/.test(next.raw))
  ) {
    return true;
  }
  if (next.kind !== 'word') return false;
  if (BARE_REPO_TAIL_WORDS.has(next.lower)) return true;
  if (isDeliveryOrTransitionClause(tokens, nextIdx)) return true;
  if (isPrOrIssueConditionClause(tokens, nextIdx)) return true;
  return false;
}

function isGenericKeywordFollower(
  tokens: readonly Token[],
  i: number,
  pluralKeyword: boolean,
): boolean {
  const cur = tokens[i];
  const next = tokens[i + 1];
  if (!isWord(cur)) return false;

  if (GENERIC_REPO_FOLLOWERS.has(cur.lower)) return true;
  if (cur.lower === 'gui') return isDeliveryOrTransitionClause(tokens, i);
  if (cur.lower === 'sau' && isWord(next, 'đó')) return true;
  if (cur.lower === 'bằng' && isWord(next, 'tiếng')) return true;

  if (pluralKeyword) {
    if (
      cur.lower === 'every' &&
      isWord(next) &&
      (EVERY_SCHEDULE_UNITS.has(next.lower) || DIGITS_ONLY_RE.test(next.value))
    ) {
      return true;
    }
    if (
      cur.lower === 'via' &&
      isWord(next) &&
      !isListSeparator(next) &&
      !isWord(next, 'then') &&
      !isWord(next, 'rồi')
    ) {
      return true;
    }
    if (cur.lower === 'then' && isDeliveryOrTransitionClause(tokens, i + 1)) {
      return true;
    }
    if (cur.lower === 'daily' || cur.lower === 'weekly' || cur.lower === 'monthly') {
      if (!next || next.kind === 'period') return true;
      if (isWord(next) && STRICT_SCHEDULE_FOLLOWERS.has(next.lower)) return true;
      if (isDeliveryOrTransitionClause(tokens, i + 1)) return true;
      if (isListSeparator(next) && isConfirmedClauseStart(tokens, i + 2)) return true;
      return false;
    }
    if (isPrOrIssueConditionClause(tokens, i)) return true;
  } else if (
    (cur.lower === 'pr' || cur.lower === 'prs') &&
    isWord(next) &&
    STRICT_PR_STALE_FOLLOWERS.has(next.lower)
  ) {
    return true;
  }

  return false;
}

// A list can precede the service too: "web, api, and acme/mobile on GitHub".
function namesBeforeGitHub(tokens: readonly Token[], github: number): string[] {
  let end = github - 1;
  if (['trên', 'tren', 'on'].includes(tokens[end]?.lower ?? '')) end -= 1;
  const preceding: string[] = [];
  for (let i = end; i >= 0;) {
    const token = tokens[i]!;
    if (!UNQUOTED_REPO_TOKEN_RE.test(token.value) || destinationContext(tokens, i)) break;
    if (token.lower === 'tat' && isWord(tokens[i - 1], 'tom')) break;
    preceding.push(token.value);
    const separator = tokens[i - 1];
    if (!isListSeparator(separator)) break;
    i -= isListConjunction(separator) && tokens[i - 2]?.kind === 'comma' ? 3 : 2;
  }
  return preceding.reverse();
}

function implicitSourceNames(tokens: readonly Token[], github: number, preceding?: string): ReadonlySet<string> {
  const names = new Set<string>();
  if (preceding) names.add(preceding.toLowerCase());
  for (let i = github + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== 'word' && token.kind !== 'quoted') continue;
    if (token.kind === 'word' && (
      isMessagingService(token) ||
      DELIVERY_TARGET_NOUNS.has(token.lower) ||
      isDeliveryOrTransitionClause(tokens, i) ||
      isScheduleOrDateClause(tokens, i, false)
    )) break;
    if (UNQUOTED_REPO_TOKEN_RE.test(token.value)) names.add(token.lower);
  }
  return names;
}

export function parseExplicitRepos(request: string): RepoSelection {
  const tokens = tokenize(request);
  const fullNames = new Set<string>();
  const shortNames = new Set<string>();

  let state: 'outside' | 'expecting' | 'after_item' = 'outside';
  let hasRepoKeyword = false;
  let requiresTarget = false;
  let inContinuation = false;
  let pluralKeyword = false;
  let sepWasComma = false;

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;

    if (state === 'outside') {
      if (tok.kind === 'word' && REPO_KEYWORDS.has(tok.lower)) {
        const hasColon = tokens[i + 1]?.kind === 'colon';
        i += hasColon ? 2 : 1;
        state = 'expecting';
        hasRepoKeyword = true;
        requiresTarget = hasColon;
        inContinuation = false;
        pluralKeyword = PLURAL_REPO_KEYWORDS.has(tok.lower);
        sepWasComma = false;
        continue;
      }

      if ((tok.kind === 'word' || tok.kind === 'quoted') && isStandaloneFullName(tok.value)) {
        const context = destinationContext(tokens, i);
        if (context === 'unclear') return { kind: 'unclear' };
        if (context === 'group') {
          i += 1;
          continue;
        }
        fullNames.add(tok.value);
        i += 1;
        state = 'after_item';
        hasRepoKeyword = false;
        requiresTarget = false;
        inContinuation = false;
        pluralKeyword = false;
        sepWasComma = false;
        continue;
      }

      if (tok.kind === 'unclosed_quote') {
        const firstToken = tok.value.trim().split(/\s+/)[0] ?? '';
        if (isStandaloneFullName(firstToken)) {
          return { kind: 'unclear' };
        }
      }

      i += 1;
      continue;
    }

    if (state === 'after_item') {
      if (tok.kind === 'unclosed_quote') return { kind: 'unclear' };
      if (tok.kind === 'word' && (tok.lower === 'hoặc' || tok.lower === 'or')) {
        return { kind: 'unclear' };
      }

      if (isListSeparator(tok)) {
        i += 1;
        sepWasComma = tok.kind === 'comma';
        if (sepWasComma && isListConjunction(tokens[i])) {
          i += 1;
          sepWasComma = false;
        }

        const nextTok = tokens[i];
        if (nextTok && nextTok.kind === 'word' && REPO_KEYWORDS.has(nextTok.lower)) {
          const hasColon = tokens[i + 1]?.kind === 'colon';
          i += hasColon ? 2 : 1;
          hasRepoKeyword = true;
          requiresTarget = true;
          pluralKeyword = PLURAL_REPO_KEYWORDS.has(nextTok.lower);
        } else {
          hasRepoKeyword = false;
          requiresTarget = false;
          pluralKeyword = false;
        }
        inContinuation = true;
        state = 'expecting';
        continue;
      }

      state = 'outside';
      hasRepoKeyword = false;
      requiresTarget = false;
      inContinuation = false;
      pluralKeyword = false;
      sepWasComma = false;
      continue;
    }

    // state === 'expecting'
    if (tok.kind === 'unclosed_quote') {
      return { kind: 'unclear' };
    }

    if (tok.kind === 'quoted') {
      if (!QUOTED_REPO_TOKEN_RE.test(tok.value)) {
        return { kind: 'unclear' };
      }
      if (tok.value.includes('/')) {
        fullNames.add(tok.value);
      } else {
        shortNames.add(tok.value);
      }
      i += 1;
      state = 'after_item';
      hasRepoKeyword = false;
      requiresTarget = false;
      inContinuation = false;
      pluralKeyword = false;
      sepWasComma = false;
      continue;
    }

    if (tok.kind !== 'word') {
      const prevTok = tokens[i - 1];
      const attachedToKeyword = prevTok !== undefined && tok.start === prevTok.end;
      if (
        !requiresTarget &&
        !inContinuation &&
        hasRepoKeyword &&
        attachedToKeyword &&
        (tok.kind === 'period' || tok.kind === 'comma' || (tok.kind === 'punct' && /^[!?)]$/.test(tok.raw)))
      ) {
        state = 'outside';
        hasRepoKeyword = false;
        pluralKeyword = false;
        continue;
      }
      return { kind: 'unclear' };
    }

    if (tok.lower === GITHUB_ID) {
      const hasColon = tokens[i + 1]?.kind === 'colon';
      i += hasColon ? 2 : 1;
      requiresTarget = requiresTarget || !hasRepoKeyword || hasColon;
      hasRepoKeyword = true;
      continue;
    }

    if (tok.lower === 'gui') {
      const usage = classifyGui(tokens, i);
      if (usage === 'unclear') return { kind: 'unclear' };
      if (usage === 'timed') {
        const keyword = isWord(tokens[i - 1], GITHUB_ID) ? i - 2 : i - 1;
        const prefix = tokens[keyword - 1];
        const separateDelivery = tokens.slice(i + 2).some(t =>
          isWord(t, 'gửi') || isWord(t, 'gui') || isWord(t, 'send'),
        );
        if (hasRepoKeyword && !requiresTarget && !separateDelivery) {
          // "cac repo GitHub gui vao 8h" describes when to send the generic digest.
          if (isWord(prefix, 'cac') || isWord(prefix, 'các')) {
            state = 'outside';
            i += 1;
            continue;
          }
          if (pluralKeyword) return { kind: 'unclear' };
        }
        // "web và GUI vào 8h rồi gửi ..." has a separate delivery verb.
        if (!hasRepoKeyword && (sepWasComma || !separateDelivery)) return { kind: 'unclear' };
      }
    }

    if (hasRepoKeyword) {
      if (isGenericKeywordFollower(tokens, i, pluralKeyword)) {
        if (requiresTarget) return { kind: 'unclear' };
        state = 'outside';
        hasRepoKeyword = false;
        inContinuation = false;
        pluralKeyword = false;
        continue;
      }

      if (!UNQUOTED_REPO_TOKEN_RE.test(tok.value)) {
        return { kind: 'unclear' };
      }

      if (tok.value.includes('/')) {
        fullNames.add(tok.value);
      } else {
        shortNames.add(tok.value);
      }
      i += 1;
      state = 'after_item';
      hasRepoKeyword = false;
      requiresTarget = false;
      inContinuation = false;
      pluralKeyword = false;
      sepWasComma = false;
      continue;
    }

    // Bare continuation after `,` / `và` / `and` / `&` (no repeated `repo` keyword).
    if (tok.value.includes('/')) {
      if (!UNQUOTED_REPO_TOKEN_RE.test(tok.value)) {
        return { kind: 'unclear' };
      }
      fullNames.add(tok.value);
      i += 1;
      state = 'after_item';
      inContinuation = false;
      sepWasComma = false;
      continue;
    }

    if (
      isDeliveryOrTransitionClause(tokens, i) ||
      isPrOrIssueConditionClause(tokens, i) ||
      isScheduleOrDateClause(tokens, i, sepWasComma) ||
      isOtherActionOrSourceClause(tokens, i)
    ) {
      state = 'outside';
      inContinuation = false;
      sepWasComma = false;
      continue;
    }

    if (SERVICE_IDS.has(tok.lower)) {
      if (isServiceClause(tokens, i)) {
        state = 'outside';
        inContinuation = false;
        sepWasComma = false;
        continue;
      }
      return { kind: 'unclear' };
    }

    if (
      AMBIGUOUS_BARE_KEYWORDS.has(tok.lower) ||
      CLOCK_SUFFIX_RE.test(tok.value) ||
      WEEKDAY_WORDS.has(tok.lower) ||
      tok.lower === 'hoặc' ||
      tok.lower === 'or'
    ) {
      return { kind: 'unclear' };
    }

    if (!UNQUOTED_REPO_TOKEN_RE.test(tok.value) || !isValidBareRepoTail(tokens, i + 1)) {
      return { kind: 'unclear' };
    }

    shortNames.add(tok.value);
    i += 1;
    state = 'after_item';
    inContinuation = false;
    sepWasComma = false;
  }

  if (state === 'expecting' && (requiresTarget || inContinuation)) {
    return { kind: 'unclear' };
  }

  if (!tokens.some(token => isWord(token) && REPO_KEYWORDS.has(token.lower))) {
    const github = tokens.findIndex(token => isWord(token, GITHUB_ID));
    const preceding = namesBeforeGitHub(tokens, github);
    // A full name in the middle can start the forward parser after the first
    // short name. Resolve every member of the list, including that prefix.
    if (preceding.length > 1) {
      for (const name of preceding) (name.includes('/') ? fullNames : shortNames).add(name);
    } else if (!fullNames.size && !shortNames.size) {
      return { kind: 'none', implicitNames: implicitSourceNames(tokens, github, preceding[0]) };
    }
  }
  if (!fullNames.size && !shortNames.size) return { kind: 'none', implicitNames: new Set() };
  return { kind: 'explicit', fullNames: [...fullNames], shortNames: [...shortNames] };
}
