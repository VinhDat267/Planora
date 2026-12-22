import { useEffect, useRef, useState } from 'react';
import type { ScheduleRunView, ScheduleView } from '@wap/tool-schemas';
import type { ChatMessage } from '../../types';
import { apiClient } from '../../services/api-client';
import { primaryScheduleButton, scheduleButton } from './ScheduleActions';
import {
  extractGenericDigestSnapshotTargetDisplay,
  schedulesChanged,
} from '../../hooks/use-schedules';
import { formatRunTime, runLabel } from '../../services/schedule-text';
import {
  getDeliveryReceipt,
  getDeliveryResolvedAt,
  getDeliveryResolvedBy,
  getEffectiveDeliveryResolution,
  isDigestDeliveryUnknownError,
  isUncertainDigestDeliveryRun,
  runConversation,
} from '../../services/schedule-run';
import { serviceName } from './presentation';
import { useChatStore } from '../../store/chat-store';
import { loadConversationHistory } from '../../hooks/use-conversation-history';

export { getEffectiveDeliveryResolution };
export const isUncertainSheetsDeliveryRun = isUncertainDigestDeliveryRun;

export function FollowUpRunLink({
  runId,
  convId,
  navigate,
  inline = false,
}: {
  runId: string;
  convId?: string | null;
  navigate?: (path: string) => void;
  inline?: boolean;
}) {
  const safeConvId = typeof convId === 'string' && convId.trim() ? convId.trim() : null;
  const href = safeConvId ? `/c/${encodeURIComponent(safeConvId)}` : null;
  const content = href ? (
    <a
      className="underline text-[#B43E00] font-mono tabular-nums [overflow-wrap:anywhere]"
      href={href}
      onClick={event => {
        if (!navigate || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigate(href);
      }}
    >
      {runId}
    </a>
  ) : (
    <span className="font-mono tabular-nums [overflow-wrap:anywhere]">{runId}</span>
  );

  if (inline) {
    return (
      <span
        data-testid="delivery-followup-run"
        data-followup-run-id={runId}
        className="text-xs text-[#51463E]"
      >
        {' · '}Lượt gửi bù: {content}
      </span>
    );
  }

  return (
    <p
      data-testid="delivery-followup-run"
      data-followup-run-id={runId}
      className="text-xs text-emerald-950"
    >
      Mã lượt chạy bù: {content}
    </p>
  );
}

export function SheetsDeliveryRecoveryControl({
  run,
  scheduleStatus,
  timeZone,
  followUpConvId,
  navigate,
  onResolved,
  onReload,
}: {
  run: ScheduleRunView;
  isSheetsSchedule?: boolean;
  scheduleStatus?: ScheduleView['status'] | 'unknown';
  timeZone?: string;
  followUpConvId?: string | null;
  navigate?: (path: string) => void;
  onResolved: (res: {
    run: ScheduleRunView;
    followUpRun: ScheduleRunView | null;
    schedule: ScheduleView;
  }) => void;
  onReload?: () => Promise<void> | void;
}) {
  const runIdentity = `${run.id}::${run.deliveryResolution ?? ''}`;
  const [trackedRunIdentity, setTrackedRunIdentity] = useState(runIdentity);
  const [confirmDuplicateRisk, setConfirmDuplicateRisk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resolveError, setResolveError] = useState('');
  const locked = useRef(false);
  const isRetryUnavailable = run.canRetryDelivery === false || Boolean(
    scheduleStatus &&
      scheduleStatus !== 'active' &&
      !(scheduleStatus === 'completed' && run.canRetryDelivery),
  );

  if (trackedRunIdentity !== runIdentity) {
    setTrackedRunIdentity(runIdentity);
    setConfirmDuplicateRisk(false);
    setResolveError('');
  } else if (isRetryUnavailable && confirmDuplicateRisk) {
    setConfirmDuplicateRisk(false);
  }

  const resolution = getEffectiveDeliveryResolution(run);
  if (resolution) {
    const resolvedAtRaw = getDeliveryResolvedAt(run);
    const resolvedBy = getDeliveryResolvedBy(run);
    return (
      <div
        data-testid="delivery-resolution-badge"
        data-resolution={resolution}
        data-followup-run-id={run.deliveryFollowupRunId ?? undefined}
        data-resolved-at={resolvedAtRaw ?? undefined}
        data-resolved-by={resolvedBy ?? undefined}
        className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-950 v3-space-y-1"
      >
        <p className="font-semibold">
          {resolution === 'confirmed_sent'
            ? 'Đã xác nhận thủ công là đã gửi'
            : 'Đã tạo lượt gửi bù mới'}
        </p>
        {resolvedBy && (
          <p className="text-emerald-900 [overflow-wrap:anywhere]">
            Xác nhận bởi: <span className="font-mono tabular-nums">{resolvedBy}</span>
          </p>
        )}
        {resolution === 'retried_new_run' && run.deliveryFollowupRunId && (
          <FollowUpRunLink
            runId={run.deliveryFollowupRunId}
            convId={followUpConvId}
            navigate={navigate}
          />
        )}
        {resolvedAtRaw && <p className="text-emerald-800 tabular-nums">Lúc: {formatRunTime(resolvedAtRaw, timeZone)}</p>}
      </div>
    );
  }

  if (!isUncertainSheetsDeliveryRun(run)) return null;

  const handleResolve = async (mode: 'mark_sent' | 'retry_new_run') => {
    if (locked.current) return;
    if (mode === 'retry_new_run' && (!confirmDuplicateRisk || isRetryUnavailable)) return;
    locked.current = true;
    setBusy(true);
    setResolveError('');
    try {
      const res = await apiClient.resolveScheduleRunDelivery(
        run.id,
        mode === 'retry_new_run'
          ? { resolution: 'retry_new_run', confirmDuplicateRisk: true }
          : { resolution: 'mark_sent' }
      );
      onResolved(res);
    } catch (err: any) {
      setResolveError(err?.message || 'Không thể xử lý trạng thái gửi của lượt chạy.');
      setConfirmDuplicateRisk(false);
      if (onReload) {
        await Promise.resolve(onReload()).catch(() => {});
      } else {
        schedulesChanged();
      }
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="sheets-delivery-recovery-panel"
      className="p-3.5 rounded-xl bg-amber-50/70 border border-amber-200 text-xs text-[#1a0e08] v3-space-y-3"
    >
      <p className="text-amber-950 font-medium">
        Trạng thái gửi báo cáo chưa xác định. Hệ thống đã khóa tự động thử lại để tránh gửi trùng báo cáo tới kênh đích.
      </p>
      <div
        data-testid="recovery-option-mark-sent"
        className="p-3 rounded-xl bg-white border border-[#E6DED3] v3-space-y-1.5"
      >
        <p className="font-semibold text-[#1a0e08]">1. Xác nhận đã nhận</p>
        <p className="text-[#51463E]">Xác nhận báo cáo đã tới kênh đích (không gửi lại).</p>
        <button
          type="button"
          data-testid="btn-resolve-mark-sent"
          disabled={busy}
          className={scheduleButton}
          onClick={() => void handleResolve('mark_sent')}
        >
          Xác nhận đã nhận báo cáo
        </button>
      </div>
      <div
        data-testid="recovery-option-retry-new-run"
        className="p-3 rounded-xl bg-white border border-amber-300 v3-space-y-2"
      >
        <p className="font-semibold text-[#1a0e08]">2. Gửi lại bằng lượt mới</p>
        {isRetryUnavailable && (
          <p
            data-testid="paused-schedule-retry-warning"
            role="note"
            className="p-2 rounded-lg bg-amber-100/80 border border-amber-300 text-amber-950 font-medium"
          >
            {scheduleStatus === 'unknown'
              ? 'Chưa xác minh được trạng thái hoạt động hiện tại của lịch. Vui lòng tải lại để kiểm tra lịch đang bật trước khi tạo lượt gửi bù mới.'
              : scheduleStatus === 'cancelled'
                ? 'Lịch đã hủy. Lượt chạy này không thể tạo lượt gửi bù.'
                : scheduleStatus === 'completed'
                  ? 'Lịch đã chạy xong. Lượt chạy này không thể tạo lượt gửi bù.'
                  : scheduleStatus === 'active'
                    ? 'Cấu hình lịch đã thay đổi. Lượt chạy này không thể tạo lượt gửi bù.'
                    : 'Lịch đang tạm dừng. Vui lòng tiếp tục (Chạy tiếp) hoặc cấp quyền lại lịch trước khi tạo lượt gửi bù mới để lượt chạy bù không bị hủy.'}
          </p>
        )}
        <label className="flex items-start gap-2 cursor-pointer text-[#1a0e08]">
          <input
            type="checkbox"
            data-testid="checkbox-confirm-duplicate-risk"
            checked={confirmDuplicateRisk}
            disabled={busy || isRetryUnavailable}
            onChange={e => setConfirmDuplicateRisk(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            Tôi đã kiểm tra kênh đích và chấp nhận rủi ro gửi trùng nếu báo cáo trước đó thực tế đã tới đích.
          </span>
        </label>
        <div className="v3-space-y-1">
          <button
            type="button"
            data-testid="btn-resolve-retry-new-run"
            disabled={busy || !confirmDuplicateRisk || isRetryUnavailable}
            className={primaryScheduleButton}
            onClick={() => void handleResolve('retry_new_run')}
          >
            Tạo lượt gửi bù mới
          </button>
          <p className="text-[#51463E]">Tạo một lượt chạy mới độc lập để gửi bù báo cáo.</p>
        </div>
      </div>
      {resolveError && (
        <p role="alert" className="text-sm text-red-700">
          {resolveError}
        </p>
      )}
    </div>
  );
}

export function ScheduleRunRecovery({ message, navigate }: { message: ChatMessage; navigate: (path: string) => void }) {
  const [run, setRun] = useState<ScheduleRunView | null>(null);
  const [followUpConvId, setFollowUpConvId] = useState<string | null>(null);
  const [scheduleStatus, setScheduleStatus] = useState<ScheduleView['status'] | 'unknown'>('unknown');
  const [scheduleTimeZone, setScheduleTimeZone] = useState<string | undefined>(undefined);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const resolvedRunRef = useRef<ScheduleRunView | null>(null);
  const resolvedFollowUpRef = useRef<ScheduleRunView | null>(null);
  const refreshRef = useRef<(() => Promise<void>) | null>(null);
  const locked = useRef(false);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  useEffect(() => {
    resolvedRunRef.current = null;
    resolvedFollowUpRef.current = null;
    setFollowUpConvId(null);
    setScheduleStatus('unknown');
    let current = true;
    const convId = useChatStore.getState().conversationId;
    const owns = () => current && useChatStore.getState().conversationId === convId;
    const store = useChatStore.getState();
    if (store.messages.at(-1)?.id === message.id) { store.setIsPlanning(true, convId); if (convId) store.confirmPlanningRequest(convId, undefined, message.id); }
    let inFlight = false, lastRead = 0, lastState: string | undefined;
    const refresh = async () => {
      const scheduleId = message.metadata?.scheduleId;
      if (!scheduleId || inFlight || !owns()) return;
      inFlight = true;
      try {
        const [data, schedulesData] = await Promise.all([
          apiClient.getScheduleRuns(scheduleId, 50),
          typeof apiClient.getSchedules === 'function'
            ? Promise.resolve(apiClient.getSchedules()).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (!owns()) return;
        const matchedSchedule = schedulesData?.schedules?.find(item => item.id === scheduleId);
        setScheduleStatus(matchedSchedule ? matchedSchedule.status : 'unknown');
        setScheduleTimeZone(matchedSchedule?.timeZone);
        const fetched = data.runs.find(row => row.id === message.metadata?.runId) ?? null;
        const value =
          fetched &&
          resolvedRunRef.current?.id === fetched.id &&
          !getEffectiveDeliveryResolution(fetched)
            ? resolvedRunRef.current
            : fetched;
        const followId = value?.deliveryFollowupRunId ?? null;
        const matchedFollowUp = followId
          ? data.runs.find(row => row.id === followId) ??
            (resolvedFollowUpRef.current?.id === followId ? resolvedFollowUpRef.current : null)
          : null;
        setFollowUpConvId(matchedFollowUp?.convId ?? null);
        const changed = value?.state !== lastState; lastState = value?.state; lastRead = Date.now();
        setRun(value); setError('');
        const state = useChatStore.getState();
        if (value && value.state !== 'planning' && convId && (state.messages.at(-1)?.id === message.id || state.planningByConversation[convId]?.messageId === message.id)) {
          state.setIsPlanning(false, convId);
          await loadConversationHistory(convId, owns, useChatStore.getState());
        }
        if (owns() && changed) schedulesChanged();
      } catch { if (owns()) setError('Không tải được trạng thái lượt chạy.'); }
      finally { inFlight = false; }
    };
    refreshRef.current = refresh;
    void refresh(); const heartbeat = () => { if (!lastState || lastState === 'planning' || Date.now() - lastRead >= 30_000) void refresh(); };
    const timer = window.setInterval(heartbeat, 1000); window.addEventListener('focus', refresh); window.addEventListener('schedules:changed', refresh);
    return () => { current = false; refreshRef.current = null; window.clearInterval(timer); window.removeEventListener('focus', refresh); window.removeEventListener('schedules:changed', refresh); };
  }, [message.id, message.metadata?.scheduleId, message.metadata?.runId]);
  const replan = async () => {
    if (!run || locked.current) return;
    locked.current = true; setBusy(true); setError('');
    const controller = new AbortController(); operation.current = controller;
    try { const result = await apiClient.replanScheduleRun(run.id); const convId = await runConversation(result.run, controller.signal); schedulesChanged(); navigate(`/c/${encodeURIComponent(convId)}`); }
    catch (reason: any) { if (!controller.signal.aborted) setError(reason.message || 'Không thể lập lại kế hoạch.'); }
    finally { locked.current = false; setBusy(false); }
  };
  const canReplan = Boolean(
    run &&
      scheduleStatus !== 'unknown' &&
      scheduleStatus !== 'cancelled' &&
      ['expired', 'planning_failed', 'interrupted', 'digest_failed'].includes(run.state) &&
      !(run.deliveryStartedAt && run.state !== 'digest_failed') &&
      !getEffectiveDeliveryResolution(run) &&
      !isDigestDeliveryUnknownError(run.error) &&
      !(typeof run.error === 'string' && run.error.includes('SHEETS_APPEND_UNKNOWN_OUTCOME'))
  );
  const snapshotTarget = extractGenericDigestSnapshotTargetDisplay(run);
  const receipt = getDeliveryReceipt(run);
  return <div className="mb-5 v3-space-y-2">
    {run && ['digest_sent', 'needs_attention'].includes(run.state) && <p role="status" className="text-sm font-medium text-[#1a0e08]">{runLabel(run)}</p>}
    {run && (snapshotTarget || receipt) && (
      <div className="p-3 rounded-xl bg-[#F8F4EE] border border-[#E6DED3] text-xs text-[#51463E] v3-space-y-1">
        {snapshotTarget && (
          <p data-testid="delivery-snapshot-target" className="[overflow-wrap:anywhere]">
            <span className="font-semibold text-[#1a0e08]">Đích gửi (bản chụp):</span>{' '}
            {serviceName(snapshotTarget.pluginId, [])} · {snapshotTarget.label}
            {snapshotTarget.id && <span className="ml-1 font-mono text-[11px] tabular-nums">(ID: {snapshotTarget.id})</span>}
          </p>
        )}
        {receipt && (
          <p data-testid="delivery-receipt" className="[overflow-wrap:anywhere]">
            <span className="font-semibold text-[#1a0e08]">Biên nhận:</span>{' '}
            <span className="font-mono tabular-nums">{receipt.externalId}</span>
            {receipt.permalink && (
              <>
                {' · '}
                <a className="underline text-[#B43E00]" href={receipt.permalink} target="_blank" rel="noopener noreferrer">
                  Xem bản tin
                </a>
              </>
            )}
          </p>
        )}
      </div>
    )}
    {run && (
      <SheetsDeliveryRecoveryControl
        run={run}
        scheduleStatus={scheduleStatus}
        timeZone={scheduleTimeZone}
        followUpConvId={followUpConvId}
        navigate={navigate}
        onReload={() => refreshRef.current?.()}
        onResolved={res => {
          resolvedRunRef.current = res.run;
          resolvedFollowUpRef.current = res.followUpRun;
          setRun(res.run);
          setFollowUpConvId(res.followUpRun?.convId ?? null);
          setScheduleStatus(res.schedule.status);
          setScheduleTimeZone(res.schedule.timeZone);
          schedulesChanged();
        }}
      />
    )}
    {canReplan && run && <><p className="text-sm text-[#6A5F56]">{runLabel(run)}</p><button type="button" className={primaryScheduleButton} disabled={busy} onClick={() => void replan()}>Lập lại kế hoạch</button></>}
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
  </div>;
}
