import { createHash } from 'node:crypto';
import type pg from 'pg';
import { decryptCredentials } from '@wap/tool-adapters';
import type {
  GmailDigestBinding,
  NotionDigestSourceBinding,
  ScheduleResponse,
  SlackDigestCandidate,
  SlackDigestConfig,
} from '@wap/tool-schemas';
import { isUuid } from '../../db/repositories/uuid.js';
import type { AdapterContext } from '../adapter-factory.js';
import type { GitHubConnectionLookupResult } from '../github/connection-reference.js';
import { listSlackCandidateChannels } from '../slack/slack-candidate-channels.js';
import type { JiraConnectionLookupResult } from './jira-digest-candidate.js';
import type { MyCalendarDigestConnection } from './mycalendar-digest-source.js';
import type { MySheetsDigestConnection } from './mysheets-digest-source.js';
import type { GenericDigestTargetResolver } from './generic-digest-binding-resolver.js';
import { validateTelegramDigestGmailConfig } from './gmail-digest-binding.js';
import { extractSlackDigestChannelHint } from './slack-digest-channel.js';
import {
  buildMultiDigestSources,
  canonicalizeDigestValue,
  findSlackDigestCredential,
  foldVietnamese,
  validateMultiDigestSourcePreconditions,
  type GmailDigestQuery,
} from './multi-source-digest-candidate.js';

import { bindOrgSheetsDigestSource, isOrgSheetsDigestSource } from './org-sheets-digest-source.js';

export function computeSlackDigestConfigHash(config: SlackDigestConfig): string {
  const gmailValidation = validateTelegramDigestGmailConfig(config);
  if (gmailValidation.kind === 'invalid') {
    throw new Error(gmailValidation.reason);
  }
  const canonical: SlackDigestConfig = {
    destination: 'slack',
    workspaceMode: config.workspaceMode,
    workspaceId: config.workspaceId ?? null,
    slackCredentialId: config.slackCredentialId,
    channelId: config.channelId,
    channelName: config.channelName,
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

export interface EvaluateSlackDigestInput {
  proposal: ScheduleResponse;
  services: string[];
  timeZone: string;
  userId: string;
  pool?: pg.Pool | Pick<pg.Pool, 'query'> | null;
  slackCredentialId?: string;
  getAdapter?: (serviceName: string, context?: any) => Promise<any> | any;
  githubLookup?: Pick<GitHubConnectionLookupResult, 'status' | 'connection'> | null;
  jiraLookup?: JiraConnectionLookupResult | null;
  mycalendarLookup?: MyCalendarDigestConnection | null;
  reauthorizeMyCalendar?: boolean;
  mysheetsLookup?: MySheetsDigestConnection | null;
  reauthorizeMySheets?: boolean;
  workspaceMode?: 'legacy' | 'personal' | 'organization';
  workspaceId?: string | null;
  gmailBinding?: GmailDigestBinding | null;
  existingDigest?: SlackDigestConfig | null;
  gmailUserTexts?: readonly string[];
  sheetsRequestText?: string;
  reauthorizeOrgSheets?: boolean;
  reauthorizeGmailQuery?: GmailDigestQuery;
  notionBinding?: NotionDigestSourceBinding;
  includeAiSummary?: boolean;
}

export async function evaluateSlackDigestCandidate(
  input: EvaluateSlackDigestInput,
): Promise<SlackDigestCandidate> {
  const { proposal, services, timeZone, userId, existingDigest } = input;

  if (proposal.action !== 'create' && proposal.action !== 'update') {
    return { canAutoDigest: false };
  }

  if (!services.includes('slack') || services.includes('telegram')) {
    return { canAutoDigest: false };
  }

  const workspaceMode = input.workspaceMode ?? 'personal';
  const workspaceId = workspaceMode === 'organization' ? (input.workspaceId ?? null) : null;
  if (workspaceMode === 'organization' && (!workspaceId || !String(workspaceId).trim())) {
    return {
      canAutoDigest: false,
      disabledReason: 'Không gian làm việc Tổ chức không hợp lệ để lập lịch bản tin Slack.',
    };
  }

  const requestText = proposal.request ?? '';
  const sourceServices = services.filter((s) => s !== 'slack');
  const precheck = validateMultiDigestSourcePreconditions({
    sourceServices,
    destinationLabel: 'Slack',
    requestText,
    notionBinding: input.notionBinding,
    workspaceMode,
    workspaceId,
  });
  if (!precheck.ok) {
    return {
      canAutoDigest: false,
      disabledReason: precheck.disabledReason,
    };
  }

  // Verify workspace-scoped active Slack credential
  let slackCredentialId = input.slackCredentialId?.trim() || '';
  if (input.pool) {
    const cred = await findSlackDigestCredential(input.pool, {
      userId,
      workspaceMode,
      workspaceId,
    });
    slackCredentialId = cred?.id ?? '';
  }

  if (!slackCredentialId) {
    return {
      canAutoDigest: false,
      disabledReason: 'Hãy kết nối Slack và chọn kênh được phép nhận báo cáo trước khi bật Tự gửi.',
    };
  }

  // Resolve target Slack channel from explicit request, existing digest, or single allowed channel
  const rawChannelHint = extractSlackDigestChannelHint(requestText);
  const channelHint =
    rawChannelHint && !['slack', 'nay', 'này', 'moi', 'mới', 'do', 'đó'].includes(foldVietnamese(rawChannelHint))
      ? rawChannelHint
      : '';

  let matchedChannel: { id: string; name: string } | null = null;
  try {
    const slackAdapter = await input.getAdapter?.('slack', {
      userId,
      phase: 'planning' as const,
      workspaceMode,
      workspaceId,
    });
    if (slackAdapter && typeof slackAdapter.execute === 'function') {
      const channels = await slackAdapter.execute('slack.search_channels', { query: channelHint, limit: 200 });
      if (Array.isArray(channels) && channels.length > 0) {
        if (channelHint) {
          const hintLower = channelHint.toLowerCase();
          const exact = channels.find(
            (c: any) =>
              String(c.name ?? '').replace(/^#/, '').toLowerCase() === hintLower ||
              String(c.id ?? '').toLowerCase() === hintLower,
          );
          matchedChannel = exact
            ? { id: String(exact.id), name: String(exact.name).replace(/^#/, '') }
            : channels.length === 1
              ? { id: String(channels[0].id), name: String(channels[0].name).replace(/^#/, '') }
              : null;
        } else if (existingDigest) {
          const existingMatch = channels.find((c: any) => String(c.id) === existingDigest.channelId);
          if (existingMatch) {
            matchedChannel = {
              id: String(existingMatch.id),
              name: String(existingMatch.name).replace(/^#/, ''),
            };
          }
        } else if (channels.length === 1) {
          matchedChannel = {
            id: String(channels[0].id),
            name: String(channels[0].name).replace(/^#/, ''),
          };
        }
      }
    }
  } catch {
    matchedChannel = null;
  }

  if (!matchedChannel) {
    return {
      canAutoDigest: false,
      disabledReason:
        'Hãy nêu rõ tên kênh Slack (ví dụ #general) và chọn kênh được phép trong Kết nối dịch vụ để bật Tự gửi.',
    };
  }

  const sourceResult = buildMultiDigestSources({
    sourceServices,
    destinationLabel: 'Slack',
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
  const orgSheetsIndex = sources.findIndex(isOrgSheetsDigestSource);
  if (orgSheetsIndex !== -1) {
    const bound = await bindOrgSheetsDigestSource(
      sources[orgSheetsIndex]!,
      input.sheetsRequestText?.trim() || requestText,
      existingDigest?.sources?.find(isOrgSheetsDigestSource),
      { userId, workspaceMode, workspaceId },
      input.getAdapter,
      input.reauthorizeOrgSheets,
    );
    if ('disabledReason' in bound) return { canAutoDigest: false, disabledReason: bound.disabledReason };
    sources[orgSheetsIndex] = bound;
  }

  const hasGmailSource = sources.some((s) => s.service === 'gmail');
  const resolvedIncludeAiSummary =
    typeof input.includeAiSummary === 'boolean'
      ? input.includeAiSummary
      : typeof existingDigest?.includeAiSummary === 'boolean'
        ? existingDigest.includeAiSummary
        : undefined;

  const config: SlackDigestConfig = {
    destination: 'slack',
    workspaceMode,
    workspaceId,
    slackCredentialId,
    channelId: matchedChannel.id,
    channelName: matchedChannel.name,
    ...(hasGmailSource ? { sourceBindingVersion: 1 as const } : {}),
    ...(typeof resolvedIncludeAiSummary === 'boolean' ? { includeAiSummary: resolvedIncludeAiSummary } : {}),
    sources,
    recurrence: proposal.recurrence!,
    timeZone,
  };

  return {
    canAutoDigest: true,
    config,
    configHash: computeSlackDigestConfigHash(config),
  };
}

const SLACK_V1_CHANNEL_ID_PATTERN = /^[CGD][A-Z0-9]{2,64}$/;
const SLACK_GENERIC_HINT_STOPWORDS = new Set([
  'slack', 'nay', 'moi', 'do', 'kenh', 'channel', 'nhom', 'group',
  'cho', 'vao', 'len', 'qua', 'den', 'tai', 'cua', 'duoc', 'la', 'va', 'hoac', 'de',
]);

function normalizeSlackChannelName(name: string): string {
  return name.trim().replace(/^#/, '').toLowerCase();
}

interface ExtractedSlackHint {
  value: string;
  isHashed: boolean;
}

function extractAllSlackChannelHints(request: string): ExtractedSlackHint[] {
  const byKey = new Map<string, ExtractedSlackHint>();
  const addHint = (raw: string | undefined, isHashed: boolean) => {
    if (!raw) return;
    const cleaned = raw.replace(/\.+$/, '').trim();
    if (!cleaned) return;
    const folded = foldVietnamese(cleaned);
    if (SLACK_GENERIC_HINT_STOPWORDS.has(folded)) return;
    const key = cleaned.toLowerCase();
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { value: cleaned, isHashed });
    } else if (isHashed && !existing.isHashed) {
      byKey.set(key, { value: cleaned, isHashed: true });
    }
  };

  for (const match of request.matchAll(/#([a-z0-9._-]+)(?![\p{L}\p{N}_-])/giu)) {
    addHint(match[1], true);
  }
  for (const match of request.matchAll(/(?<![\p{L}\p{N}_-])(?:kênh|kenh|channel|slack)\s+(#?)([a-z0-9._-]+)(?![\p{L}\p{N}_-])/giu)) {
    addHint(match[2], match[1] === '#');
  }
  for (const match of request.matchAll(/(?<![\p{L}\p{N}_#.-])([CGD][A-Z0-9]{7,64})(?![\p{L}\p{N}_.-])/gu)) {
    addHint(match[1], false);
  }
  const fallback = extractSlackDigestChannelHint(request);
  if (fallback) {
    const isHashed = new RegExp(`#${fallback.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_-])`, 'iu').test(request);
    addHint(fallback, isHashed);
  }
  return [...byKey.values()];
}

export interface SlackDigestTargetResolverDeps {
  pool: Pick<pg.Pool, 'query'>;
  encryptionKey: string;
  adapterFactory?: {
    getAdapterForService(serviceName: string, context?: AdapterContext): Promise<any> | any;
  };
  fetchFn?: typeof fetch;
  baseUrl?: string;
  maxPages?: number;
}

/**
 * Creates the V1 `GenericDigestTargetResolver` for Slack.
 * - `purpose: 'verify'`: checks only the exact pinned `channelId` against the
 *   active owner-matched credential allowlist and live channel existence. Never
 *   falls back to name search or default channels.
 * - `purpose: 'select'`: resolves explicit channel hints (ID or unique name)
 *   with pagination-completeness and duplicate-name checks, or preserves an
 *   existing pinned `channelId` when editing without a new hint.
 */
export function createSlackDigestTargetResolver(
  deps: SlackDigestTargetResolverDeps,
): GenericDigestTargetResolver {
  const baseUrl = (deps.baseUrl ?? 'https://slack.com/api').replace(/\/$/, '');
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const preferDirectHttp = deps.baseUrl !== undefined || deps.fetchFn !== undefined || !deps.adapterFactory;

  return async (ctx) => {
    const credentialId = ctx.binding.credentialId;
    if (!isUuid(credentialId)) {
      return {
        ok: false,
        reason: 'Slack credential binding không hợp lệ để xác minh kênh nhận báo cáo.',
      };
    }

    const expectedWorkspaceId = ctx.workspaceMode === 'organization' ? ctx.workspaceId : null;
    const credRes = await deps.pool.query<{
      id: string;
      service: string;
      user_id: string | null;
      workspace_id: string | null;
      status: string;
      config: string;
    }>(
      `SELECT id, service, user_id, workspace_id, status, config
         FROM service_credentials
        WHERE id = $1`,
      [credentialId],
    );
    const credRow = credRes.rows[0];
    const ownerAuthorized =
      credRow !== undefined &&
      credRow.status === 'active' &&
      credRow.service === 'slack' &&
      (ctx.workspaceMode === 'organization'
        ? Boolean(expectedWorkspaceId) &&
          credRow.user_id === null &&
          credRow.workspace_id === expectedWorkspaceId
        : credRow.workspace_id === null && credRow.user_id === ctx.userId);
    if (!ownerAuthorized) {
      return {
        ok: false,
        reason: 'Kết nối Slack đã thay đổi, mất quyền hoặc bị ngắt. Hãy kết nối lại.',
      };
    }

    let decrypted: Record<string, any>;
    try {
      decrypted = decryptCredentials(credRow.config, deps.encryptionKey);
    } catch {
      return {
        ok: false,
        reason: 'Không đọc được thông tin kết nối Slack. Hãy kết nối lại.',
      };
    }

    const rawAllowed = decrypted?.allowedScope?.channels;
    if (!Array.isArray(rawAllowed) || rawAllowed.length === 0) {
      return {
        ok: false,
        reason: 'Hãy chọn kênh Slack được phép nhận báo cáo trước khi bật Tự gửi.',
      };
    }

    const allowedIds = new Set<string>();
    for (const entry of rawAllowed) {
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      if (SLACK_V1_CHANNEL_ID_PATTERN.test(trimmed)) {
        allowedIds.add(trimmed);
      }
    }

    const botToken =
      typeof decrypted?.botToken === 'string' && decrypted.botToken.trim()
        ? decrypted.botToken.trim()
        : undefined;

    const getSlackAdapter = async () => {
      if (!deps.adapterFactory) return null;
      return deps.adapterFactory.getAdapterForService('slack', {
        userId: ctx.userId,
        phase: 'planning',
        workspaceMode: ctx.workspaceMode,
        workspaceId: expectedWorkspaceId,
        expectedCredential: { id: credRow.id, config: credRow.config },
        binding: ctx.binding,
        signal: ctx.signal,
      });
    };

    const verifyExactChannelId = async (
      rawId: string,
    ): Promise<{ ok: true; target: Record<string, unknown> } | { ok: false; reason: string }> => {
      const normalizedId = rawId.trim();
      if (!SLACK_V1_CHANNEL_ID_PATTERN.test(normalizedId)) {
        return {
          ok: false,
          reason: `Invalid Slack channelId '${normalizedId}'.`,
        };
      }
      if (!allowedIds.has(normalizedId)) {
        return {
          ok: false,
          reason: `Kênh Slack '${normalizedId}' không nằm trong phạm vi cho phép.`,
        };
      }

      try {
        if (!preferDirectHttp && deps.adapterFactory) {
          const adapter = await getSlackAdapter();
          if (!adapter || typeof adapter.execute !== 'function') {
            return { ok: false, reason: 'Không khởi tạo được bộ kết nối Slack.' };
          }
          const channels = await adapter.execute(
            'slack.search_channels',
            { query: '', channelId: normalizedId },
            { signal: ctx.signal },
          );
          if (
            !Array.isArray(channels) ||
            !channels.some((c: any) => String(c?.id ?? '').trim() === normalizedId)
          ) {
            return {
              ok: false,
              reason: `Kênh Slack '${normalizedId}' không tồn tại, đã lưu trữ hoặc mất quyền truy cập.`,
            };
          }
          return { ok: true, target: { channelId: normalizedId } };
        }

        if (!botToken) {
          return { ok: false, reason: 'Kết nối Slack thiếu botToken hợp lệ.' };
        }
        const signal = ctx.signal ?? AbortSignal.timeout(10_000);
        const res = await fetchFn(
          `${baseUrl}/conversations.info?channel=${encodeURIComponent(normalizedId)}`,
          { headers: { Authorization: `Bearer ${botToken}` }, signal },
        );
        const body: any = await res.json().catch(() => ({}));
        const ch = body?.channel;
        if (
          !res.ok ||
          body?.ok !== true ||
          typeof ch?.id !== 'string' ||
          ch.id.trim() !== normalizedId ||
          ch.is_archived === true ||
          typeof ch.name !== 'string'
        ) {
          return {
            ok: false,
            reason: `Kênh Slack '${normalizedId}' không tồn tại, đã lưu trữ hoặc mất quyền truy cập.`,
          };
        }
        return { ok: true, target: { channelId: normalizedId } };
      } catch (err) {
        return {
          ok: false,
          reason: `Không thể xác minh kênh Slack '${normalizedId}': ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    };

    if (ctx.purpose === 'verify') {
      const pinnedId = ctx.existingDestination?.target?.channelId;
      if (typeof pinnedId !== 'string' || !pinnedId.trim()) {
        return {
          ok: false,
          reason: 'Slack destination requires a non-empty channelId string.',
        };
      }
      return verifyExactChannelId(pinnedId);
    }

    const requestText = ctx.request ?? '';
    const hints = extractAllSlackChannelHints(requestText);
    if (hints.length > 1) {
      return {
        ok: false,
        reason: 'Yêu cầu nêu nhiều kênh Slack khác nhau. Hãy chọn duy nhất một kênh để bật Tự gửi.',
      };
    }

    const hint = hints[0];
    if (!hint) {
      const existingChannelId = ctx.existingDestination?.target?.channelId;
      if (typeof existingChannelId === 'string' && existingChannelId.trim()) {
        return verifyExactChannelId(existingChannelId);
      }
      if (allowedIds.size === 1) {
        return verifyExactChannelId([...allowedIds][0]!);
      }
      return {
        ok: false,
        reason:
          'Hãy nêu rõ tên hoặc ID kênh Slack (ví dụ #general) và chọn kênh được phép trong Kết nối dịch vụ để bật Tự gửi.',
      };
    }

    const channelHint = hint.value;
    if (allowedIds.has(channelHint)) {
      return verifyExactChannelId(channelHint);
    }
    if (!hint.isHashed && SLACK_V1_CHANNEL_ID_PATTERN.test(channelHint)) {
      return verifyExactChannelId(channelHint);
    }

    if (!preferDirectHttp) {
      return {
        ok: false,
        reason: `Không thể tra cứu kênh Slack '#${channelHint}' theo tên qua adapter. Hãy chỉ định chính xác ID kênh.`,
      };
    }

    if (!botToken) {
      return { ok: false, reason: 'Kết nối Slack thiếu thông tin để tra cứu kênh.' };
    }

    let allChannels: Array<{ id: string; name: string }> = [];
    let truncated = false;
    try {
      const listRes = await listSlackCandidateChannels(
        botToken,
        fetchFn,
        baseUrl,
        ctx.signal ?? AbortSignal.timeout(10_000),
        deps.maxPages,
      );
      if (!listRes.ok) {
        return { ok: false, reason: listRes.error };
      }
      allChannels = listRes.channels;
      truncated = listRes.truncated;
    } catch (err) {
      return {
        ok: false,
        reason: `Không thể tra cứu danh sách kênh Slack: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const hintLower = normalizeSlackChannelName(channelHint);
    const exactAll = allChannels.filter((c) => normalizeSlackChannelName(c.name) === hintLower);
    const exactAllowlisted = exactAll.filter((c) => allowedIds.has(c.id.trim()));

    if (exactAll.length > 1 || exactAllowlisted.length > 1) {
      return {
        ok: false,
        reason: `Tên kênh Slack '#${channelHint}' bị trùng hoặc không duy nhất. Hãy chỉ định chính xác ID kênh.`,
      };
    }

    if (truncated) {
      return {
        ok: false,
        reason: `Danh sách kênh Slack bị cắt ngắn chưa tải hết nên không thể xác nhận '#${channelHint}' là duy nhất. Hãy chỉ định chính xác ID kênh.`,
      };
    }

    if (exactAllowlisted.length === 0) {
      if (exactAll.length === 1) {
        return {
          ok: false,
          reason: `Kênh Slack '#${channelHint}' không nằm trong phạm vi cho phép.`,
        };
      }
      return {
        ok: false,
        reason: `Không tìm thấy kênh Slack '#${channelHint}' trong phạm vi cho phép.`,
      };
    }

    return verifyExactChannelId(exactAllowlisted[0]!.id);
  };
}
