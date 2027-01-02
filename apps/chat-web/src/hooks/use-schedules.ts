import { createContext, createElement, useContext, useEffect, useState, type ReactNode } from 'react';
import {
  validateGenericDigestConfigV1,
  type GenericConnectionBinding,
  type GenericDigestCandidate,
  type GenericDigestConfigV1,
  type GenericDigestSourceEntry,
  type ScheduleView,
} from '@wap/tool-schemas';
import { apiClient } from '../services/api-client';
import { subscribeAuthTokens } from '../services/auth-storage';
import { subscribeWorkspace } from '../services/workspace-storage';
import type { User } from '../types';

export const DIGEST_CONFIG_HASH_RE = /^[0-9a-f]{64}$/;

const DIGEST_SECRET_KEY_RE =
  /(?:secret|token|password|passwd|pwd|api[_-]?key|private[_-]?key|authorization|auth[_-]?header|credential|cookie|bearer|webhook[_-]?url|signing[_-]?key)/i;
const DIGEST_SECRET_VALUE_RE =
  /(?<![A-Za-z0-9])(?:bearer\s+[A-Za-z0-9._~+/-]{8,}=*|sk[-_][A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_-]{12,}|xox[bpasr]-[A-Za-z0-9_-]{10,}|xapp-\d+-[A-Za-z0-9_-]+|AIza[0-9A-Za-z_-]{16,}|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,})/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACCOUNT_IDENTITY_KEYS = [
  'email',
  'ownerEmail',
  'login',
  'githubLogin',
  'username',
  'accountLabel',
  'accountName',
  'displayName',
  'workspaceName',
  'ownerName',
  'label',
] as const;

const SCOPE_FIELD_LABELS: ReadonlyArray<[string, string]> = [
  ['repos', 'Repo'],
  ['repo', 'Repo'],
  ['boards', 'Bảng'],
  ['boardIds', 'Bảng'],
  ['board', 'Bảng'],
  ['databases', 'Database'],
  ['databaseIds', 'Database'],
  ['database', 'Database'],
  ['projects', 'Dự án'],
  ['projectKeys', 'Dự án'],
  ['project', 'Dự án'],
  ['calendars', 'Lịch'],
  ['calendarIds', 'Lịch'],
  ['calendarId', 'Lịch'],
  ['spreadsheets', 'Bảng tính'],
  ['spreadsheetIds', 'Bảng tính'],
  ['spreadsheet', 'Bảng tính'],
  ['spreadsheetTitle', 'Bảng tính'],
  ['sheetName', 'Trang tính'],
  ['channels', 'Kênh'],
  ['channelIds', 'Kênh'],
  ['channelId', 'Kênh'],
  ['chatIds', 'Cuộc trò chuyện'],
  ['chatId', 'Cuộc trò chuyện'],
  ['resources', 'Phạm vi'],
  ['resource', 'Phạm vi'],
  ['scope', 'Phạm vi'],
];

const DEST_LABEL_KEYS = [
  'channelName',
  'channelLabel',
  'chatTitle',
  'chatLabel',
  'recipientName',
  'recipientEmail',
  'displayName',
  'label',
  'name',
  'title',
] as const;

const DEST_ID_KEYS = [
  'channelId',
  'chatId',
  'targetId',
  'recipientId',
  'conversationId',
  'destinationId',
  'id',
  'recipientEmail',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return DIGEST_SECRET_VALUE_RE.test(trimmed) ? '[đã ẩn]' : trimmed;
}

function cleanDestinationId(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : null;
  }
  return cleanText(value);
}

export interface DigestScheduleFlow {
  sources: string[];
  destination: string;
}

export type TrustedGenericDigestConfigResult =
  | { status: 'not_v1' }
  | { status: 'valid'; config: GenericDigestConfigV1 }
  | { status: 'untrusted'; reason: 'missing' | 'invalid' | 'hash_mismatch' };

export const GENERIC_DIGEST_UNTRUSTED_RELOAD_MESSAGE =
  'Cấu hình bản tin (v1) không khớp mã băm hoặc không hợp lệ, nên sơ đồ luồng đã được ẩn. Vui lòng tải lại để đồng bộ cấu hình mới nhất.';

export function isGenericDigestCandidateV1(candidate: unknown): candidate is GenericDigestCandidate {
  return Boolean(
    isRecord(candidate) && candidate.kind === 'digest' && typeof candidate.canAutoDigest === 'boolean',
  );
}

export function isGenericDigestConfigV1(config: unknown): config is GenericDigestConfigV1 {
  const result = validateGenericDigestConfigV1(config);
  return result.ok && DIGEST_CONFIG_HASH_RE.test(result.value.configHash);
}

export function getDigestScheduleFlow(config: GenericDigestConfigV1): DigestScheduleFlow | null {
  const result = validateGenericDigestConfigV1(config);
  if (!result.ok || !DIGEST_CONFIG_HASH_RE.test(result.value.configHash)) return null;
  const sources = result.value.sources
    .map((source) => source.pluginId.trim())
    .filter((pluginId) => pluginId.length > 0);
  const destination = result.value.destination.pluginId.trim();
  if (sources.length === 0 || !destination) return null;
  return { sources, destination };
}

export function resolveTrustedGenericDigestConfig(
  schedule: Pick<ScheduleView, 'kind' | 'digest' | 'digestConfig'> | null | undefined,
): TrustedGenericDigestConfigResult {
  if (schedule?.kind !== 'digest') {
    return { status: 'not_v1' };
  }

  const hasDigestConfig = Boolean(
    schedule.digest &&
      isRecord(schedule.digest) &&
      'config' in schedule.digest &&
      Object.hasOwn(schedule.digest, 'config') &&
      schedule.digest.config !== undefined,
  );
  const rawDigestConfig =
    hasDigestConfig && schedule.digest && 'config' in schedule.digest
      ? schedule.digest.config
      : undefined;
  const hasTopConfig = schedule.digestConfig !== undefined && schedule.digestConfig !== null;
  const rawTopConfig = hasTopConfig ? schedule.digestConfig : undefined;

  if (!hasDigestConfig && !hasTopConfig) {
    return { status: 'untrusted', reason: 'missing' };
  }

  const digestValidation = hasDigestConfig ? validateGenericDigestConfigV1(rawDigestConfig) : null;
  const topValidation = hasTopConfig ? validateGenericDigestConfigV1(rawTopConfig) : null;

  const validDigest =
    digestValidation?.ok && DIGEST_CONFIG_HASH_RE.test(digestValidation.value.configHash)
      ? digestValidation.value
      : null;
  const validTop =
    topValidation?.ok && DIGEST_CONFIG_HASH_RE.test(topValidation.value.configHash)
      ? topValidation.value
      : null;

  if (hasDigestConfig && !validDigest) {
    return { status: 'untrusted', reason: 'invalid' };
  }
  if (hasTopConfig && !validTop) {
    return { status: 'untrusted', reason: 'invalid' };
  }

  if (validDigest && validTop) {
    if (
      validDigest.configHash !== validTop.configHash ||
      JSON.stringify(validDigest) !== JSON.stringify(validTop)
    ) {
      return { status: 'untrusted', reason: 'hash_mismatch' };
    }
    return { status: 'valid', config: validDigest };
  }

  const resolved = validDigest ?? validTop;
  return resolved
    ? { status: 'valid', config: resolved }
    : { status: 'untrusted', reason: 'invalid' };
}

export function shortConfigHash(hash: string): string {
  if (!DIGEST_CONFIG_HASH_RE.test(hash)) return 'Không hợp lệ';
  return `${hash.slice(0, 8)}…${hash.slice(-8)}`;
}

export function maskCredentialId(credentialId: string): string {
  const trimmed = credentialId.trim();
  if (!trimmed) return '—';
  if (DIGEST_SECRET_VALUE_RE.test(trimmed)) return '[đã ẩn]';
  if (UUID_RE.test(trimmed)) return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
  if (trimmed.length > 16) return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
  return trimmed;
}

export function sanitizeDigestPermalink(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\u0000-\u001F\u007F-\u009F]/.test(trimmed)) return undefined;
  if (/^https:\/\/[^/?#]*@/i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return undefined;
    if (parsed.username || parsed.password) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

export interface DigestSnapshotTargetDisplay {
  pluginId: string;
  label: string;
  id: string | null;
}

function extractTargetDisplayFields(
  pluginIdRaw: unknown,
  targetRaw: unknown,
): DigestSnapshotTargetDisplay | null {
  const pluginId = cleanText(pluginIdRaw);
  if (!pluginId || pluginId === '[đã ẩn]' || pluginId === 'unknown') return null;
  const target = isRecord(targetRaw) ? targetRaw : null;
  if (!target) return null;

  let rawLabel: string | null = null;
  for (const key of DEST_LABEL_KEYS) {
    const candidate = cleanText(target[key]);
    if (candidate && candidate !== '[đã ẩn]') {
      rawLabel = key === 'channelName' ? `#${candidate.replace(/^#/, '')}` : candidate;
      break;
    }
  }

  let rawId: string | null = null;
  for (const key of DEST_ID_KEYS) {
    const candidate = cleanDestinationId(target[key]);
    if (candidate && candidate !== '[đã ẩn]') {
      rawId = candidate;
      break;
    }
  }

  if (!rawLabel && !rawId) return null;
  return {
    pluginId,
    label: rawLabel ?? rawId!,
    id: rawId && rawId !== rawLabel ? rawId : null,
  };
}

/**
 * Extracts a strictly whitelisted, secret-free display target from an immutable
 * V1 run snapshot (`run.dispatchedTarget`, falling back to `run.delivery` when
 * `delivery.kind === 'digest'`). Never reads from the mutable schedule row and
 * never exposes raw config, bindings, tokens, or unwhitelisted keys.
 */
export function extractGenericDigestSnapshotTargetDisplay(
  runOrDelivery: unknown,
): DigestSnapshotTargetDisplay | null {
  if (!isRecord(runOrDelivery)) return null;

  if ('dispatchedTarget' in runOrDelivery && isRecord(runOrDelivery.dispatchedTarget)) {
    const fromDispatched = extractTargetDisplayFields(
      runOrDelivery.dispatchedTarget.destinationPluginId,
      runOrDelivery.dispatchedTarget.target,
    );
    if (fromDispatched) return fromDispatched;
  }

  const delivery = 'delivery' in runOrDelivery ? runOrDelivery.delivery : runOrDelivery;
  if (isRecord(delivery) && delivery.kind === 'digest') {
    return extractTargetDisplayFields(delivery.destinationPluginId, delivery.target);
  }

  return null;
}

export function formatGenericDigestWorkspace(config: Pick<GenericDigestConfigV1, 'workspaceMode' | 'workspaceId'>): {
  label: string;
  id: string | null;
} {
  if (config.workspaceMode === 'organization') {
    return { label: 'Tổ chức', id: config.workspaceId ?? null };
  }
  return { label: 'Cá nhân', id: null };
}

function redactValueForDisplay(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[…]';
  if (typeof value === 'string') {
    return DIGEST_SECRET_VALUE_RE.test(value.trim()) ? '[đã ẩn]' : value;
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (Array.isArray(value)) return value.map((item) => redactValueForDisplay(item, depth + 1));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (DIGEST_SECRET_KEY_RE.test(k)) continue;
      out[k] = redactValueForDisplay(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function formatScopeItem(item: unknown): string | null {
  if (typeof item === 'string') return cleanText(item);
  if (typeof item === 'number' || typeof item === 'boolean') return String(item);
  if (!isRecord(item)) return null;
  const label =
    cleanText(item.fullName) ??
    cleanText(item.title) ??
    cleanText(item.summary) ??
    cleanText(item.name) ??
    cleanText(item.projectName) ??
    cleanText(item.boardName) ??
    cleanText(item.label) ??
    cleanText(item.projectKey);
  const id = cleanText(item.id) ?? cleanText(item.boardId) ?? cleanText(item.databaseId) ?? cleanText(item.projectKey);
  if (label && id && label !== id) return `${label} (${id})`;
  return label ?? id;
}

function formatDisplayValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value ? 'Có' : 'Không';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'string') return cleanText(value);
  if (Array.isArray(value)) {
    const items = value
      .map((entry) => (isRecord(entry) ? formatScopeItem(entry) : formatDisplayValue(entry)))
      .filter((entry): entry is string => Boolean(entry));
    return items.length > 0 ? items.join(', ') : null;
  }
  if (isRecord(value)) {
    const item = formatScopeItem(value);
    if (item && Object.keys(value).some((k) => ['fullName', 'title', 'name', 'boardName', 'projectKey', 'label'].includes(k))) {
      return item;
    }
    const redacted = redactValueForDisplay(value);
    if (isRecord(redacted) && Object.keys(redacted).length === 0) return null;
    try {
      return JSON.stringify(redacted);
    } catch {
      return null;
    }
  }
  return null;
}

export function extractGenericDigestAccount(binding: GenericConnectionBinding): {
  identity: string;
  credentialLabel: string;
  identityVersion: number;
} {
  if (!isRecord(binding)) {
    return { identity: '—', credentialLabel: '—', identityVersion: 0 };
  }
  const meta = isRecord(binding.metadata) ? binding.metadata : undefined;
  let identity: string | null = null;
  if (meta) {
    for (const key of ACCOUNT_IDENTITY_KEYS) {
      const value = cleanText(meta[key]);
      if (value && value !== '[đã ẩn]') {
        identity = value;
        break;
      }
    }
  }
  const credentialLabel =
    typeof binding.credentialId === 'string' ? maskCredentialId(binding.credentialId) : '—';
  const bindingKey = typeof binding.bindingKey === 'string' && binding.bindingKey.trim()
    ? binding.bindingKey
    : '—';
  const identityVersion =
    typeof binding.identityVersion === 'number' && Number.isFinite(binding.identityVersion)
      ? binding.identityVersion
      : 0;
  return {
    identity: identity ?? bindingKey,
    credentialLabel,
    identityVersion,
  };
}

export function extractGenericDigestSourceDisplay(source: GenericDigestSourceEntry): {
  pluginId: string;
  account: ReturnType<typeof extractGenericDigestAccount>;
  scopes: Array<{ label: string; value: string }>;
  filters: Array<{ key: string; value: string }>;
} {
  if (!isRecord(source) || !isRecord(source.binding)) {
    return {
      pluginId: isRecord(source) && typeof source.pluginId === 'string' ? source.pluginId : '—',
      account: { identity: '—', credentialLabel: '—', identityVersion: 0 },
      scopes: [],
      filters: [],
    };
  }
  const params = isRecord(source.params) ? source.params : {};
  const meta = isRecord(source.binding.metadata) ? source.binding.metadata : {};
  const usedParamKeys = new Set<string>();
  const scopes: Array<{ label: string; value: string }> = [];

  for (const [key, label] of SCOPE_FIELD_LABELS) {
    if (DIGEST_SECRET_KEY_RE.test(key)) continue;
    if (Object.hasOwn(params, key) && params[key] !== undefined && params[key] !== null) {
      let formatted: string | null = null;
      if (key === 'boardIds' && Array.isArray(params.boardIds)) {
        const boardNameById = new Map<string, string>();
        const rawEntries = meta.boardEntries;
        if (Array.isArray(rawEntries)) {
          for (const entry of rawEntries) {
            if (!isRecord(entry)) continue;
            const entryId = cleanText(entry.boardId ?? entry.id);
            const entryName = cleanText(entry.boardName ?? entry.name);
            if (entryId && entryName && entryName !== '[đã ẩn]') {
              boardNameById.set(entryId, entryName);
            }
          }
        }
        const resolved = params.boardIds
          .map((rawId) => {
            const safeId = cleanText(rawId);
            if (!safeId) return null;
            return boardNameById.get(safeId) ?? safeId;
          })
          .filter((v): v is string => Boolean(v));
        formatted = resolved.length > 0 ? resolved.join(', ') : null;
      } else {
        formatted = formatDisplayValue(params[key]);
      }
      if (formatted) {
        scopes.push({ label, value: formatted });
        usedParamKeys.add(key);
      }
    } else if (Object.hasOwn(meta, key) && meta[key] !== undefined && meta[key] !== null) {
      const formatted = formatDisplayValue(meta[key]);
      if (formatted && !scopes.some((s) => s.label === label)) {
        scopes.push({ label, value: formatted });
      }
    }
  }

  const filters: Array<{ key: string; value: string }> = [];
  for (const key of Object.keys(params).sort()) {
    if (usedParamKeys.has(key) || DIGEST_SECRET_KEY_RE.test(key)) continue;
    const formatted = formatDisplayValue(params[key]);
    if (formatted !== null) {
      filters.push({ key, value: formatted });
    }
  }

  return {
    pluginId: source.pluginId,
    account: extractGenericDigestAccount(source.binding),
    scopes,
    filters,
  };
}

export function extractGenericDigestDestinationDisplay(destination: GenericDigestConfigV1['destination']): {
  pluginId: string;
  account: ReturnType<typeof extractGenericDigestAccount>;
  label: string;
  id: string;
  extra: Array<{ key: string; value: string }>;
} {
  if (!isRecord(destination) || !isRecord(destination.binding)) {
    return {
      pluginId: isRecord(destination) && typeof destination.pluginId === 'string' ? destination.pluginId : '—',
      account: { identity: '—', credentialLabel: '—', identityVersion: 0 },
      label: '—',
      id: '—',
      extra: [],
    };
  }
  const target = isRecord(destination.target) ? destination.target : {};
  let rawLabel: string | null = null;
  let usedLabelKey: string | null = null;
  for (const key of DEST_LABEL_KEYS) {
    const candidate = cleanText(target[key]);
    if (candidate) {
      rawLabel = key === 'channelName' ? `#${candidate.replace(/^#/, '')}` : candidate;
      usedLabelKey = key;
      break;
    }
  }

  let rawId: string | null = null;
  let usedIdKey: string | null = null;
  for (const key of DEST_ID_KEYS) {
    const candidate = cleanDestinationId(target[key]);
    if (candidate) {
      rawId = candidate;
      usedIdKey = key;
      break;
    }
  }

  const extra: Array<{ key: string; value: string }> = [];
  for (const key of Object.keys(target).sort()) {
    if (key === usedLabelKey || key === usedIdKey || DIGEST_SECRET_KEY_RE.test(key)) continue;
    const formatted = formatDisplayValue(target[key]);
    if (formatted !== null) {
      extra.push({ key, value: formatted });
    }
  }

  return {
    pluginId: destination.pluginId,
    account: extractGenericDigestAccount(destination.binding),
    label: rawLabel ?? rawId ?? destination.pluginId,
    id: rawId ?? '—',
    extra,
  };
}

function readBindingBoundary(binding: GenericConnectionBinding): {
  mode: 'personal' | 'organization' | null;
  workspaceId: string | null;
  external: boolean;
} {
  const meta = isRecord(binding) && isRecord(binding.metadata) ? binding.metadata : {};
  const rawMode = meta.workspaceMode ?? meta.ownerType ?? meta.scope;
  const mode =
    rawMode === 'personal' || meta.isPersonal === true
      ? 'personal'
      : rawMode === 'organization'
        ? 'organization'
        : null;
  const rawWsId = cleanText(meta.workspaceId) ?? cleanText(meta.orgId);
  const workspaceId = rawWsId && rawWsId !== '[đã ẩn]' ? rawWsId.toLowerCase() : null;
  const external =
    meta.externalChannel === true || meta.isExternal === true || meta.sharedOutsideWorkspace === true;
  return { mode, workspaceId, external };
}

export function getGenericDigestEgressWarnings(config: GenericDigestConfigV1): string[] {
  if (!isRecord(config)) return [];
  const warnings: string[] = [];
  const add = (text: string) => {
    const trimmed = text.trim();
    if (trimmed && !warnings.includes(trimmed)) warnings.push(trimmed);
  };

  const validSourceBindings = Array.isArray(config.sources)
    ? config.sources
        .filter((s) => isRecord(s) && isRecord(s.binding))
        .map((s) => s.binding)
    : [];
  const validDestBinding =
    isRecord(config.destination) && isRecord(config.destination.binding)
      ? config.destination.binding
      : null;

  const allBindings: Array<{ role: 'source' | 'destination'; binding: GenericConnectionBinding }> = [
    ...validSourceBindings.map((binding) => ({ role: 'source' as const, binding })),
    ...(validDestBinding ? [{ role: 'destination' as const, binding: validDestBinding }] : []),
  ];

  for (const { binding } of allBindings) {
    const meta = isRecord(binding.metadata) ? binding.metadata : {};
    for (const key of ['crossBoundaryWarning', 'crossWorkspaceWarning', 'externalEgressWarning'] as const) {
      const value = meta[key];
      if (typeof value === 'string' && value.trim()) {
        add(value);
      } else if (value === true) {
        add('Cảnh báo rời workspace: Dữ liệu có thể rời khỏi ranh giới workspace đã chọn.');
      }
    }
  }

  const configWsId = typeof config.workspaceId === 'string' ? config.workspaceId.toLowerCase() : null;
  const sourceBoundaries = validSourceBindings.map((binding) => readBindingBoundary(binding));
  const destBoundary = validDestBinding ? readBindingBoundary(validDestBinding) : null;
  let hasStructuralMismatch = false;

  for (const boundary of [...sourceBoundaries, ...(destBoundary ? [destBoundary] : [])]) {
    if (config.workspaceMode === 'organization') {
      if (boundary.mode === 'personal') {
        add('Cảnh báo rời workspace: Dữ liệu thuộc không gian Tổ chức đi qua hoặc gửi tới kết nối Cá nhân.');
        hasStructuralMismatch = true;
      } else if (boundary.workspaceId && configWsId && boundary.workspaceId !== configWsId) {
        add('Cảnh báo rời workspace: Một kết nối nguồn hoặc đích thuộc workspace khác với workspace hiện tại.');
        hasStructuralMismatch = true;
      }
    } else if (config.workspaceMode === 'personal') {
      if (boundary.mode === 'organization' || boundary.workspaceId) {
        add('Cảnh báo rời workspace: Kết nối nguồn hoặc đích thuộc không gian Tổ chức, khác với không gian Cá nhân.');
        hasStructuralMismatch = true;
      }
    }
    if (boundary.external) {
      add('Cảnh báo rời workspace: Đích nhận hoặc kết nối nằm ngoài phạm vi workspace nội bộ.');
      hasStructuralMismatch = true;
    }
  }

  if (!hasStructuralMismatch && destBoundary) {
    for (const sb of sourceBoundaries) {
      if (
        (sb.mode && destBoundary.mode && sb.mode !== destBoundary.mode) ||
        (sb.workspaceId && destBoundary.workspaceId && sb.workspaceId !== destBoundary.workspaceId)
      ) {
        add('Cảnh báo rời workspace: Nguồn đọc và kênh nhận không cùng một không gian làm việc.');
        break;
      }
    }
  }

  return warnings;
}

/** Only the server capability enables schedule requests. Missing health fields mean off. */
export const SchedulesCapabilityContext = createContext(false);
export function SchedulesCapabilityProvider({ children }: { children: ReactNode }) {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let current = true;
    Promise.resolve(apiClient.getRuntime?.()).then(data => { if (current) setEnabled(data?.schedulesEnabled === true); }).catch(() => {});
    return () => { current = false; };
  }, []);
  return createElement(SchedulesCapabilityContext.Provider, { value: enabled }, children);
}
export const useSchedulesEnabled = () => useContext(SchedulesCapabilityContext);
export const schedulesChanged = () => window.dispatchEvent(new Event('schedules:changed'));
export function useSchedulePendingCount(user: User | null) {
  const enabled = useSchedulesEnabled();
  const [count, setCount] = useState(0);
  useEffect(() => {
    setCount(0);
    if (!enabled || !user) return;
    let current = true, sequence = 0;
    const refresh = () => {
      if (!current) return;
      const request = ++sequence;
      void apiClient.getSchedulePendingCount().then(data => { if (current && request === sequence) setCount(data.count); }).catch(() => {});
    };
    refresh();
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener('focus', refresh); window.addEventListener('schedules:changed', refresh);
    const unsubscribe = subscribeAuthTokens(tokens => { if (!tokens.accessToken || tokens.user?.id !== user.id) { current = false; setCount(0); window.clearInterval(timer); } });
    const unsubscribeWorkspace = subscribeWorkspace(refresh);
    return () => { current = false; window.clearInterval(timer); unsubscribe(); unsubscribeWorkspace(); window.removeEventListener('focus', refresh); window.removeEventListener('schedules:changed', refresh); };
  }, [enabled, user?.id]);
  return enabled && user ? count : 0;
}
