import type { ScheduleRecurrence, ScheduleRunView, ScheduleView } from '@wap/tool-schemas';
export const DEFAULT_SCHEDULE_TIME_ZONE = 'Asia/Ho_Chi_Minh';
const days = ['Chủ nhật', 'thứ Hai', 'thứ Ba', 'thứ Tư', 'thứ Năm', 'thứ Sáu', 'thứ Bảy'];
const capital = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : '');
export function resolveScheduleTimeZone(timeZone?: string): string {
  const trimmed = typeof timeZone === 'string' ? timeZone.trim() : '';
  if (!trimmed) return DEFAULT_SCHEDULE_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: trimmed });
    return trimmed;
  } catch {
    return DEFAULT_SCHEDULE_TIME_ZONE;
  }
}
export function describeRecurrence(r: ScheduleRecurrence, timeZone?: string): string {
  let text: string;
  if (r.type === 'daily') text = 'Hằng ngày';
  else if (r.type === 'once') {
    const date = new Date(`${r.date}T12:00:00Z`);
    text = `Một lần, ${days[date.getUTCDay()]} ${r.date.split('-').reverse().join('/')}`;
  } else {
    const validDays = (Array.isArray(r.days) ? r.days : []).filter(
      day => typeof day === 'number' && Number.isInteger(day),
    );
    const names = validDays
      .map(day => days[((day % 7) + 7) % 7])
      .filter((name): name is string => Boolean(name));
    const consecutive = validDays.length >= 3 && validDays.every((day, index) => !index || day === validDays[index - 1] + 1);
    text = !names.length
      ? 'Hằng tuần'
      : validDays.length === 7
        ? 'Mọi ngày trong tuần'
        : consecutive
          ? `${names[0]} đến ${names.at(-1)}`
          : names.join(', ');
  }
  const tz = resolveScheduleTimeZone(timeZone);
  const tzLabel = tz === DEFAULT_SCHEDULE_TIME_ZONE ? 'giờ Việt Nam' : tz;
  return `${capital(text)}, ${r.time}, ${tzLabel}`;
}
export function formatRunTime(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return 'Chưa có giờ hẹn';
  const tz = resolveScheduleTimeZone(timeZone);
  const values = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date).map(part => [part.type, part.value]));
  const weekday = new Date(`${values.year}-${values.month}-${values.day}T12:00:00Z`).getUTCDay();
  const formatted = `${values.hour}:${values.minute} ${days[weekday]} ${values.day}/${values.month}`;
  return tz === DEFAULT_SCHEDULE_TIME_ZONE ? formatted : `${formatted}, ${tz}`;
}
export function runOrigin(name: string, iso: string, timeZone?: string): string {
  const text = formatRunTime(iso, timeZone).replace(/ (?:thứ [^ ]+|Chủ nhật) /, ' ');
  return `Lịch "${name}" tự gửi lúc ${text}`;
}
export function scheduleLabel(s: ScheduleView): string {
  return s.status === 'active' ? `Đang bật${s.nextRuns[0] ? ` · lần chạy tới ${formatRunTime(s.nextRuns[0], s.timeZone)}` : ''}`
    : s.status === 'paused' ? `Đã tạm dừng${s.pauseReason ? `: ${s.pauseReason}` : ''}` : s.status === 'cancelled' ? 'Đã hủy' : 'Đã chạy xong';
}
export function runLabel(run: ScheduleRunView): string {
  if (run.state === 'needs_attention' && run.error) {
    if (run.error.trim() === 'DIGEST_DELIVERY_UNKNOWN') {
      return 'DIGEST_DELIVERY_UNKNOWN: Đã bắt đầu gửi bản tin nhưng chưa nhận được xác nhận hoàn tất. Hệ thống tạm dừng tự động gửi lại để tránh trùng lặp.';
    }
    return run.error;
  }
  if (run.state === 'approved') return ({ executing: 'Đang chạy', approved: 'Đang chạy', completed: 'Đã xong', partial: 'Xong một phần', failed: 'Có lỗi', stopped: 'Đã dừng', reconciliation_required: 'Cần đối soát' } as Record<string, string>)[run.planStatus ?? ''] ?? 'Đang chạy';
  if (run.state === 'missed') return run.missedCount > 1 ? `Đã lỡ ${run.missedCount} lượt` : 'Đã lỡ';
  if (run.state === 'digest_sent') {
    if (run.delivery && 'totalEvents' in run.delivery) {
      const conflictNote = run.delivery.conflictCount > 0 ? ` (${run.delivery.conflictCount} trùng lịch)` : '';
      return `Đã tự gửi bản tin · ${run.delivery.totalEvents} sự kiện${conflictNote}`;
    }
    if (run.delivery && 'counts' in run.delivery && run.delivery.counts) {
      const counts = run.delivery.counts;
      if ('overdueCards' in counts) {
        // Trello categories overlap (a card can be overdue and unassigned), so never sum them.
        const parts = [
          `${counts.overdueCards} quá hạn`,
          `${counts.dueSoonCards} sắp đến hạn`,
          `${counts.unassignedCards} chưa gán`,
        ];
        const completed = (counts as { completedCards?: unknown }).completedCards;
        if (typeof completed === 'number' && completed > 0) parts.push(`${completed} đã xong`);
        return `Đã gửi · ${parts.join(' · ')}`;
      }
      if ('totalIssues' in counts) {
        const parts = [`${counts.totalIssues} issue`];
        if (typeof counts.overdueIssues === 'number' && counts.overdueIssues > 0) parts.push(`${counts.overdueIssues} quá hạn`);
        if (typeof counts.dueSoonIssues === 'number' && counts.dueSoonIssues > 0) parts.push(`${counts.dueSoonIssues} sắp đến hạn`);
        if (typeof counts.blockerOrHighIssues === 'number' && counts.blockerOrHighIssues > 0) parts.push(`${counts.blockerOrHighIssues} ưu tiên cao`);
        if (typeof counts.unassignedIssues === 'number' && counts.unassignedIssues > 0) parts.push(`${counts.unassignedIssues} chưa gán`);
        return `Đã gửi · ${parts.join(' · ')}`;
      }
      const total =
        'totalPages' in counts
          ? counts.totalPages
          : counts.newIssues + counts.stalePrs + counts.unassignedIssues;
      return `Đã gửi · ${total} mục`;
    }
    if (run.delivery && ('chatId' in run.delivery || 'sources' in run.delivery)) {
      return 'Đã gửi';
    }
    return 'Đã tự gửi báo cáo';
  }
  if (run.state === 'digest_failed') {
    return /telegram/i.test(run.error ?? '') || (run.delivery && 'chatId' in run.delivery)
      ? 'Gửi thất bại'
      : 'Gửi báo cáo thất bại';
  }
  return ({ planning: 'Đang lập kế hoạch', awaiting_approval: 'Chờ bạn duyệt', expired: 'Hết hạn duyệt', rejected: 'Bạn đã hủy kế hoạch', needs_attention: 'Cần bạn xem', planning_failed: 'Không lập được kế hoạch', interrupted: 'Bị gián đoạn', discarded: 'Đã bỏ vì lịch thay đổi', blocked: 'Bị chặn' } as Record<string, string>)[run.state];
}
