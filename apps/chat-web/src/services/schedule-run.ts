import type { ScheduleRunView } from '@wap/tool-schemas';
import { apiClient } from './api-client';
import { sanitizeDigestPermalink } from '../hooks/use-schedules';

export const DIGEST_DELIVERY_UNKNOWN_CODE = 'DIGEST_DELIVERY_UNKNOWN';

const UNKNOWN_DELIVERY_ERROR_MARKERS = [
  DIGEST_DELIVERY_UNKNOWN_CODE,
  'SHEETS_DELIVERY_UNKNOWN',
  'TRELLO_DELIVERY_UNKNOWN',
  'TELEGRAM_DELIVERY_UNKNOWN',
  'SLACK_DELIVERY_UNKNOWN',
  'NOTION_DELIVERY_UNKNOWN',
  'Không rõ bản tin Jira đã gửi hay chưa',
  'Chưa xác định bản tin Notion đã gửi hay chưa',
  'Chưa xác định bản tin lịch đã gửi hay chưa',
  'Chưa xác định bản tin GitHub đã gửi hay chưa',
] as const;

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

export function isDigestDeliveryUnknownError(error: string | null | undefined): boolean {
  if (typeof error !== 'string' || !error.trim()) return false;
  return UNKNOWN_DELIVERY_ERROR_MARKERS.some(marker => error.includes(marker));
}

export function getEffectiveDeliveryResolution(
  run: ScheduleRunView | null | undefined,
): 'confirmed_sent' | 'retried_new_run' | null {
  if (!run) return null;
  const raw = run.deliveryResolution as string | null | undefined;
  if (raw === 'confirmed_sent' || raw === 'marked_sent') {
    return 'confirmed_sent';
  }
  if (raw === 'retried_new_run') {
    return 'retried_new_run';
  }
  if (
    run.delivery &&
    typeof run.delivery === 'object' &&
    'manualResolution' in run.delivery &&
    (run.delivery.manualResolution?.status === 'confirmed_sent' ||
      (run.delivery.manualResolution?.status as string | undefined) === 'marked_sent')
  ) {
    return 'confirmed_sent';
  }
  return null;
}

export function getDeliveryResolvedAt(run: ScheduleRunView | null | undefined): string | null {
  if (!run) return null;
  if (typeof run.deliveryResolvedAt === 'string' && run.deliveryResolvedAt.trim()) {
    return run.deliveryResolvedAt;
  }
  if (
    run.delivery &&
    typeof run.delivery === 'object' &&
    'manualResolution' in run.delivery &&
    typeof run.delivery.manualResolution?.resolvedAt === 'string' &&
    run.delivery.manualResolution.resolvedAt.trim()
  ) {
    return run.delivery.manualResolution.resolvedAt;
  }
  return null;
}

export function getDeliveryResolvedBy(run: ScheduleRunView | null | undefined): string | null {
  if (!run) return null;
  const direct =
    typeof run.deliveryResolvedBy === 'string' ? run.deliveryResolvedBy.trim() : '';
  if (direct && !CONTROL_CHAR_RE.test(direct)) return direct;
  if (
    run.delivery &&
    typeof run.delivery === 'object' &&
    'manualResolution' in run.delivery &&
    typeof run.delivery.manualResolution?.resolvedBy === 'string'
  ) {
    const nested = run.delivery.manualResolution.resolvedBy.trim();
    if (nested && !CONTROL_CHAR_RE.test(nested)) return nested;
  }
  return null;
}

export function getDeliveryReceipt(
  run: ScheduleRunView | null | undefined,
): { externalId: string; permalink?: string } | null {
  if (!run?.delivery || typeof run.delivery !== 'object' || !('externalId' in run.delivery)) {
    return null;
  }
  const rawId = run.delivery.externalId;
  if (typeof rawId !== 'string') return null;
  const externalId = rawId.trim();
  if (!externalId || CONTROL_CHAR_RE.test(externalId)) return null;
  const rawPermalink = 'permalink' in run.delivery ? run.delivery.permalink : undefined;
  const permalink = sanitizeDigestPermalink(rawPermalink);
  return permalink ? { externalId, permalink } : { externalId };
}

export function isUncertainDigestDeliveryRun(
  run: ScheduleRunView | null | undefined,
): boolean {
  if (!run) return false;
  return (
    run.state === 'needs_attention' &&
    getEffectiveDeliveryResolution(run) == null &&
    Boolean(run.deliveryStartedAt) &&
    isDigestDeliveryUnknownError(run.error)
  );
}

/** Creating a run returns before the runner has assigned its conversation. */
export async function runConversation(run: ScheduleRunView, signal: AbortSignal): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (!run.convId) {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('Lượt đã tạo. Hãy mở lại từ Nhật ký sau ít giây.');
    const data = await apiClient.getScheduleRuns(run.scheduleId, 50);
    run = data.runs.find(row => row.id === run.id) ?? run;
    if (!run.convId) await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 200);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  signal.throwIfAborted();
  return run.convId;
}
