import { TELEGRAM_CHAT_ID_PATTERN, TELEGRAM_MESSAGE_RETENTION_MS, normalizeTelegramChatId } from '@wap/tool-schemas';
import { BaseAdapter, StepError, type BaseAdapterConfig, type ErrorCategory } from '../base-adapter.js';
import { GlobalRateLimiter, waitWithSignal } from '../rate-limiter.js';

export interface TelegramKnownChat {
  id: string;
  title: string;
  type: string;
}

export interface TelegramChatMessage {
  chatId: string;
  messageId: number;
  senderName: string;
  text: string;
  date: number;
}

export type TelegramMessageFilter = (message: TelegramChatMessage) => boolean;

export interface TelegramAdapterConfig extends BaseAdapterConfig {
  credentials: { botToken: string };
  baseUrl?: string;
  telegramUserId?: string;
  knownChats?: TelegramKnownChat[];
  messageSource?: (chatId: string, limit: number, signal?: AbortSignal, matches?: TelegramMessageFilter) => Promise<TelegramChatMessage[]>;
  fetchFn?: typeof fetch;
  chatRateLimiter?: GlobalRateLimiter;
  groupRateLimiter?: GlobalRateLimiter;
}
// Shared across factory instances in this process. Keys remain internal: never
// use BaseAdapter's key-bearing timeout message for a token-bearing key.
const requestLimiter = new GlobalRateLimiter({ maxRequests: 30, windowMs: 1000 });
const chatLimiter = new GlobalRateLimiter({ maxRequests: 1, windowMs: 1000 });
const groupLimiter = new GlobalRateLimiter({ maxRequests: 1, windowMs: 3000 });
const chatTypes = new Set(['private', 'group', 'supergroup', 'channel']);
const fail = (category: ErrorCategory, statusCode?: number, details?: Record<string, unknown>) => new StepError({
  category, statusCode, retryable: false,
  message: category === 'UNKNOWN' ? 'Telegram write outcome is unknown; verify before sending again.' : 'Telegram request failed: ' + category,
  ...(details ? { details } : {}),
});
const record = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value);
const integer = (value: unknown, minimum = 0): value is number => Number.isSafeInteger(value) && Number(value) >= minimum;

function foldVietnamese(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .trim();
}

const PERSONAL_CHAT_KEYWORDS = [
  'telegram cua toi',
  'ca nhan',
  'rieng',
  'cho toi',
  'tin nhan rieng',
  'chat rieng',
  'my telegram',
  'personal',
  'private',
];

function stripGroupPrefix(folded: string): string {
  return folded.replace(/^(?:nhom|group|kenh|channel|chat|telegram)\s+/i, '').trim();
}

export class TelegramAdapter extends BaseAdapter {
  readonly service = 'telegram';
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly telegramUserId?: string;
  private readonly knownChatMap: Map<string, TelegramKnownChat>;
  private readonly messageSource?: TelegramAdapterConfig['messageSource'];
  private readonly fetchFn: typeof fetch;
  private readonly chatRate: GlobalRateLimiter;
  private readonly groupRate: GlobalRateLimiter;

  constructor(config: TelegramAdapterConfig) {
    super(config);
    this.token = config.credentials.botToken;
    this.baseUrl = (config.baseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
    this.telegramUserId = config.telegramUserId ? normalizeTelegramChatId(config.telegramUserId) : undefined;
    this.knownChatMap = new Map(
      (config.knownChats ?? [])
        .filter(c => c && typeof c.id === 'string' && TELEGRAM_CHAT_ID_PATTERN.test(c.id.trim()))
        .map(c => {
          const normalized = normalizeTelegramChatId(c.id);
          return [normalized, { id: normalized, title: c.title, type: c.type }];
        }),
    );
    this.messageSource = config.messageSource;
    this.fetchFn = config.fetchFn ?? fetch;
    this.rateLimiter = config.rateLimiter ?? requestLimiter;
    this.chatRate = config.chatRateLimiter ?? chatLimiter;
    this.groupRate = config.groupRateLimiter ?? groupLimiter;
  }

  async checkConnection(signal?: AbortSignal): Promise<boolean> {
    const result = await this.request('getMe', {}, false, signal);
    if (!record(result) || !integer(result.id, 1) || result.is_bot !== true) throw fail('SERVER_ERROR');
    return true;
  }

  async execute(toolName: string, args: Record<string, any>, context?: {
    signal?: AbortSignal;
    chatId?: string;
    beforeDispatch?: () => Promise<void>;
    disableWriteRetry?: boolean;
  }): Promise<any> {
    if (!record(args)) throw fail('VALIDATION');
    const signal = context?.signal;
    if (toolName === 'telegram.list_chats') {
      if (typeof args.query !== 'string' || Array.from(args.query).length > 2000 ||
          Object.keys(args).some(key => !['query', 'limit'].includes(key)) ||
          (args.limit !== undefined && (!integer(args.limit, 1) || args.limit > 10))) throw fail('VALIDATION');
      const ids = this.scope(); const results: Array<{ id: string; title: string; type: string }> = [];
      const query = args.query.trim();
      for (const id of ids) {
        const chat = this.chat(await this.request('getChat', { chat_id: id }, false, signal), id);
        if (this.matchesQuery(chat, query)) results.push(chat);
        if (results.length >= (args.limit ?? 10)) break;
      }
      return results;
    }
    if (toolName === 'telegram.read_messages') {
      if (
        typeof args.chatId !== 'string' ||
        !TELEGRAM_CHAT_ID_PATTERN.test(args.chatId) ||
        (args.query !== undefined && (typeof args.query !== 'string' || Array.from(args.query).length > 500)) ||
        (args.limit !== undefined && (!integer(args.limit, 1) || args.limit > 20)) ||
        Object.keys(args).some(key => !['chatId', 'query', 'limit'].includes(key))
      ) {
        throw fail('VALIDATION');
      }
      const id = normalizeTelegramChatId(args.chatId);
      if (!this.scope().includes(id)) throw fail('AUTH_ERROR', 403);
      if (context?.chatId !== undefined) {
        if (typeof context.chatId !== 'string' || !TELEGRAM_CHAT_ID_PATTERN.test(context.chatId.trim()) || normalizeTelegramChatId(context.chatId) !== id) {
          throw fail('AUTH_ERROR', 403);
        }
      }
      const rawChat = await this.request('getChat', { chat_id: id }, false, signal);
      this.chat(rawChat, id);
      const byId = new Map<number, { id: string; messageId: number; chatId: string; senderName: string; text: string; date: number }>();

      const addSanitized = (messageId: number, rawChatId: string, senderName: string, rawText: string, date: number) => {
        if (!TELEGRAM_CHAT_ID_PATTERN.test(rawChatId.trim()) || normalizeTelegramChatId(rawChatId) !== id) return;
        const text = rawText.trim();
        if (!text || /^\/start(?:@[A-Za-z0-9_]+)?\s+ati_/i.test(text)) return;
        if (text.includes(this.token) || /api\.telegram\.org\/bot/i.test(text)) return;
        byId.set(messageId, {
          id: String(messageId),
          messageId,
          chatId: id,
          senderName: senderName.trim() || 'Thành viên',
          text: Array.from(text).slice(0, 1000).join(''),
          date,
        });
      };

      const addMessage = (msg: any) => {
        if (!record(msg) || !integer(msg.message_id, 1) || !integer(msg.date)) return;
        if (!record(msg.chat) || !Number.isSafeInteger(msg.chat.id)) return;
        const text = typeof msg.text === 'string' ? msg.text : typeof msg.caption === 'string' ? msg.caption : '';
        const from = record(msg.from) ? msg.from : record(msg.sender_chat) ? msg.sender_chat : undefined;
        const senderName =
          (from && [from.first_name, from.last_name].filter(p => typeof p === 'string' && p.trim()).join(' ').trim()) ||
          (from && typeof from.username === 'string' && from.username.trim() ? from.username.trim() : '') ||
          (from && typeof from.title === 'string' && from.title.trim() ? from.title.trim() : '') ||
          'Thành viên';
        addSanitized(msg.message_id, String(msg.chat.id), senderName, text, msg.date);
      };

      const rawQuery = typeof args.query === 'string' ? args.query.trim() : '';
      const foldedQuery = foldVietnamese(rawQuery);
      const lowerQuery = rawQuery.toLocaleLowerCase();
      const matches: TelegramMessageFilter | undefined = rawQuery
        ? ({ text, senderName }) => [text, senderName].some(value =>
          value.toLocaleLowerCase().includes(lowerQuery) || foldVietnamese(value).includes(foldedQuery))
        : undefined;
      const limit = args.limit ?? 10;

      if (record(rawChat) && record(rawChat.pinned_message)) {
        addMessage(rawChat.pinned_message);
      }
      if (this.messageSource) {
        const stored = await this.messageSource(id, limit, signal, matches);
        for (const item of Array.isArray(stored) ? stored : []) {
          if (!item || !integer(item.messageId, 1) || !integer(item.date) || typeof item.chatId !== 'string' || typeof item.text !== 'string') {
            continue;
          }
          addSanitized(
            item.messageId,
            item.chatId,
            typeof item.senderName === 'string' ? item.senderName : 'Thành viên',
            item.text,
            item.date,
          );
        }
      }

      const cutoff = Date.now() - TELEGRAM_MESSAGE_RETENTION_MS;
      const messages = [...byId.values()]
        .filter(item => item.date * 1000 > cutoff && (!matches || matches(item)))
        .sort((a, b) => b.date - a.date || b.messageId - a.messageId)
        .slice(0, limit);

      return { messages };
    }
    if (toolName === 'telegram.send_message') {
      if (typeof args.chatId !== 'string' || !TELEGRAM_CHAT_ID_PATTERN.test(args.chatId) ||
          typeof args.text !== 'string' || Array.from(args.text).length < 1 || Array.from(args.text).length > 4096 ||
          Object.keys(args).some(key => !['chatId', 'text'].includes(key))) throw fail('VALIDATION', undefined, { requestSent: false });
      const id = normalizeTelegramChatId(args.chatId);
      if (!this.scope().includes(id)) throw fail('AUTH_ERROR', 403, { requestSent: false });
      if (context?.chatId !== undefined) {
        if (typeof context.chatId !== 'string' || !TELEGRAM_CHAT_ID_PATTERN.test(context.chatId.trim()) || normalizeTelegramChatId(context.chatId) !== id) {
          throw fail('AUTH_ERROR', 403, { requestSent: false });
        }
      }
      // A fresh read establishes chat identity and group type before any write.
      let chat: { id: string; title: string; type: string };
      try {
        chat = this.chat(await this.request('getChat', { chat_id: id }, false, signal), id);
      } catch (err) {
        if (err instanceof StepError) {
          throw new StepError({
            category: err.category,
            statusCode: err.statusCode,
            retryable: err.retryable,
            message: err.message,
            details: { ...(err.details ?? {}), requestSent: false },
          });
        }
        throw fail('NETWORK', undefined, { requestSent: false });
      }
      const limiter = chat.type === 'group' || chat.type === 'supergroup' ? this.groupRate : this.chatRate;
      const result = await this.request('sendMessage', {
        chat_id: id, text: args.text, link_preview_options: { is_disabled: true }, allow_paid_broadcast: false,
      }, true, signal, {
        limiter,
        key: this.token + ':' + id,
        beforeDispatch: context?.beforeDispatch,
        disableWriteRetry: context?.disableWriteRetry,
      });
      if (!record(result) || !integer(result.message_id, 1) || !integer(result.date) ||
          !record(result.chat) || !Number.isSafeInteger(result.chat.id) || String(result.chat.id) !== id) throw fail('UNKNOWN');
      return { messageId: result.message_id, chatId: id, date: result.date };
    }
    throw fail('VALIDATION');
  }

  private matchesQuery(chat: { id: string; title: string; type: string }, rawQuery: string): boolean {
    if (!rawQuery) return true;
    const lowerQuery = rawQuery.toLocaleLowerCase();
    if (chat.title.toLocaleLowerCase().includes(lowerQuery)) return true;

    const foldedQuery = foldVietnamese(rawQuery);
    const isPersonalQuery = PERSONAL_CHAT_KEYWORDS.some(
      kw => foldedQuery === kw || foldedQuery.includes(kw),
    );
    if (isPersonalQuery) {
      return chat.type === 'private' || (this.telegramUserId !== undefined && chat.id === this.telegramUserId);
    }

    const foldedTitle = foldVietnamese(chat.title);
    if (foldedTitle.includes(foldedQuery)) return true;

    const strippedQuery = stripGroupPrefix(foldedQuery);
    if (strippedQuery && foldedTitle.includes(strippedQuery)) return true;

    return false;
  }

  private scope(): string[] {
    const values = this.allowedScope?.chats;
    if (!Array.isArray(values) || !values.length || !values.every(id => typeof id === 'string' && TELEGRAM_CHAT_ID_PATTERN.test(id.trim()))) throw fail('AUTH_ERROR', 403);
    return [...new Set(values.map(normalizeTelegramChatId))];
  }

  private chat(value: unknown, requested: string) {
    if (!record(value) || !Number.isSafeInteger(value.id) || String(value.id) !== requested || !chatTypes.has(value.type)) throw fail('SERVER_ERROR');
    let title = typeof value.title === 'string' && value.title.trim() ? value.title
      : [value.first_name, value.last_name].filter(part => typeof part === 'string' && part.trim()).join(' ') ||
        (typeof value.username === 'string' && value.username.trim() ? value.username : requested);
    const known = this.knownChatMap.get(requested);
    if (known && typeof known.title === 'string' && known.title.trim()) {
      title = known.title.trim();
    } else if (this.telegramUserId && requested === this.telegramUserId && value.type === 'private' && !foldVietnamese(title).startsWith('telegram cua toi')) {
      title = `Telegram của tôi (${title})`;
    }
    if (title.includes(this.token) || /api\.telegram\.org\/bot/i.test(title)) throw fail('SERVER_ERROR');
    return { id: requested, title, type: String(value.type) };
  }

  private async slot(limiter: GlobalRateLimiter, key: string, signal?: AbortSignal) {
    try {
      if (!await limiter.waitForSlot(key, 30_000, 50, signal)) throw fail('RATE_LIMIT', 429, { requestSent: false });
    } catch {
      throw signal?.aborted ? fail('NETWORK', undefined, { requestSent: false }) : fail('RATE_LIMIT', 429, { requestSent: false });
    }
  }

  private retryDelay(body: unknown, header: string | null): number | null {
    if (record(body) && record(body.parameters) && 'retry_after' in body.parameters) {
      const seconds = body.parameters.retry_after;
      return integer(seconds) ? seconds * 1000 : null;
    }
    if (header === null) return null;
    const trimmed = header.trim();
    const delay = /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed) - Date.now();
    return Number.isFinite(delay) && delay >= 0 ? delay : null;
  }

  private async request(method: 'getMe' | 'getChat' | 'sendMessage', body: object, write: boolean, signal?: AbortSignal,
    pacing?: { limiter: GlobalRateLimiter; key: string; beforeDispatch?: () => Promise<void>; disableWriteRetry?: boolean }): Promise<any> {
    if (typeof this.token !== 'string' || !/^\d{1,20}:[A-Za-z0-9_-]{10,200}$/.test(this.token)) throw fail('AUTH_ERROR', 401, { requestSent: false });
    let networkRetries = 0; let serverRetries = 0; let rateRetries = 0;
    for (;;) {
      if (signal?.aborted) throw fail('NETWORK', undefined, { requestSent: false });
      await this.slot(this.rateLimiter!, this.token, signal);
      // Last reservation before dispatch: transport contention cannot collapse
      // the per-chat send interval. A provider retry takes a fresh message slot.
      if (pacing) await this.slot(pacing.limiter, pacing.key, signal);
      if (signal?.aborted) throw fail('NETWORK', undefined, { requestSent: false });
      try {
        await pacing?.beforeDispatch?.();
      } catch (err) {
        if (err instanceof StepError) {
          throw new StepError({
            message: err.message,
            category: err.category,
            statusCode: err.statusCode,
            retryable: err.retryable,
            cause: err.cause ?? err,
            details: { ...(err.details ?? {}), requestSent: false },
          });
        }
        throw fail('NETWORK', undefined, { requestSent: false });
      }
      if (signal?.aborted) throw fail('NETWORK', undefined, { requestSent: false });
      let response: Response;
      try {
        response = await this.fetchFn(this.baseUrl + '/bot' + this.token + '/' + method, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal,
        });
      } catch {
        if (write) throw fail('UNKNOWN');
        if (!signal?.aborted && networkRetries++ < 2) continue;
        throw fail('NETWORK');
      }
      let envelope: unknown;
      try { envelope = await response.json(); } catch { envelope = null; }
      // A success envelope contradicting HTTP failure is not definite rejection:
      // the provider may already have sent the message. Never recover/replay it.
      if (write && (response.status < 200 || response.status >= 300) && record(envelope) && envelope.ok === true) {
        throw fail('UNKNOWN', response.status);
      }
      const code = response.status >= 400 ? response.status
        : record(envelope) && envelope.ok === false && integer(envelope.error_code, 400) ? envelope.error_code : undefined;
      if (code === 429) {
        if (write && pacing?.disableWriteRetry) {
          throw fail('RATE_LIMIT', 429, { requestSent: false });
        }
        const delay = this.retryDelay(envelope, response.headers?.get('Retry-After') ?? null);
        if (rateRetries++ >= 1 || delay === null || delay > 30_000) throw fail('RATE_LIMIT', 429, write ? { requestSent: false } : undefined);
        try { await waitWithSignal(delay, signal); } catch { throw fail('NETWORK', undefined, write ? { requestSent: false } : undefined); }
        continue;
      }
      if (code !== undefined) {
        if (code >= 500) {
          if (write) throw fail('UNKNOWN', code);
          if (!signal?.aborted && serverRetries++ < 1) continue;
          throw fail('SERVER_ERROR', code);
        }
        throw fail(code === 401 || code === 403 ? 'AUTH_ERROR' : code === 404 ? 'NOT_FOUND' : 'VALIDATION', code, write ? { requestSent: false } : undefined);
      }
      if (response.status < 200 || response.status >= 300 || !record(envelope) || envelope.ok !== true || !('result' in envelope)) {
        throw fail(write ? 'UNKNOWN' : 'SERVER_ERROR');
      }
      return envelope.result;
    }
  }
}
