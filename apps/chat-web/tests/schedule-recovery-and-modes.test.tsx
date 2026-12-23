/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { ScheduleSection } from '../src/pages/History/ScheduleSection';
import { ScheduleRunRecovery } from '../src/pages/Cockpit/ScheduleRunRecovery';
import { apiClient } from '../src/services/api-client';
import { describeRecurrence, formatRunTime, scheduleLabel } from '../src/services/schedule-text';
import * as useSchedulesHook from '../src/hooks/use-schedules';
import type { ScheduleRunView, ScheduleView } from '@wap/tool-schemas';
import type { ChatMessage, User } from '../src/types';

describe('FLOW-06 Web: Schedule approval modes, timezone, next run, and recovery', () => {
  const user: User = { id: 'u-1', email: 'user@example.test', name: 'Tester', role: 'member' };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders "Mỗi lượt cần bạn duyệt" badge on confirmed plan schedule in ScheduleMoment and ScheduleSection', async () => {
    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({
      schedules: [
        {
          id: 'sched-plan-1',
          convId: 'conv-plan-1',
          name: 'Tạo ticket từ email và nhắc việc',
          request: 'Mỗi sáng kiểm tra email và tạo ticket Trello',
          recurrence: { type: 'daily', time: '08:30' },
          services: ['trello', 'slack'],
          status: 'active',
          pauseReason: null,
          version: 1,
          nextRuns: ['2026-11-05T01:30:00.000Z'],
          kind: 'plan',
          lastRun: null,
        },
      ],
    });

    render(<ScheduleSection user={user} navigate={vi.fn()} />);

    expect(await screen.findByText('Tạo ticket từ email và nhắc việc')).toBeInTheDocument();
    expect(screen.getByText('Mỗi lượt cần bạn duyệt')).toBeInTheDocument();
    expect(screen.getByText(/giờ Việt Nam/)).toBeInTheDocument();
    expect(screen.getByText(/lần chạy tới/)).toBeInTheDocument();
  });

  it('renders "Tự gửi" badge and "Gửi định kỳ theo phạm vi đã xác nhận" on auto-digest schedules in ScheduleSection', async () => {
    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({
      schedules: [
        {
          id: 'sched-digest-1',
          convId: 'conv-digest-1',
          name: 'Bản tin GitHub mỗi sáng',
          request: 'Gửi bản tin GitHub repo acme/ati vào Slack',
          recurrence: { type: 'daily', time: '08:00' },
          services: ['github', 'slack'],
          status: 'active',
          pauseReason: null,
          version: 1,
          nextRuns: ['2026-11-05T01:00:00.000Z'],
          kind: 'github_digest',
          lastRun: null,
        },
      ],
    });

    render(<ScheduleSection user={user} navigate={vi.fn()} />);

    expect(await screen.findByText('Bản tin GitHub mỗi sáng')).toBeInTheDocument();
    expect(screen.getByText('Tự gửi')).toBeInTheDocument();
    expect(screen.getByText(/Gửi định kỳ theo phạm vi đã xác nhận/)).toBeInTheDocument();
  });

  it('displays alert for needs_attention run and prevents replan in ScheduleRunRecovery', async () => {
    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({
      schedules: [
        {
          id: 'sched-attn-1',
          convId: 'conv-attn-1',
          name: 'Lịch họp hàng tuần',
          request: 'Gửi lịch họp hàng tuần lên Slack',
          recurrence: { type: 'daily', time: '09:00' },
          services: ['calendar', 'slack'],
          status: 'active',
          pauseReason: null,
          version: 1,
          nextRuns: ['2026-11-05T02:00:00.000Z'],
          kind: 'plan',
          lastRun: {
            id: 'run-attn-1',
            scheduleId: 'sched-attn-1',
            dueAt: '2026-11-04T02:00:00.000Z',
            createdAt: '2026-11-04T02:00:05.000Z',
            trigger: 'scheduled',
            state: 'needs_attention',
            convId: 'conv-attn-run',
            planId: null,
            planStatus: null,
            missedCount: 0,
            error: 'Chưa xác định bản tin lịch đã gửi hay chưa. Hãy kiểm tra kênh nhận trước khi gửi thêm; lượt này không tự gửi lại.',
          },
        },
      ],
    });

    vi.spyOn(apiClient, 'getScheduleRuns').mockResolvedValue({
      runs: [
        {
          id: 'run-attn-1',
          scheduleId: 'sched-attn-1',
          dueAt: '2026-11-04T02:00:00.000Z',
          createdAt: '2026-11-04T02:00:05.000Z',
          trigger: 'scheduled',
          state: 'needs_attention',
          convId: 'conv-attn-run',
          planId: null,
          planStatus: null,
          missedCount: 0,
          error: 'Chưa xác định bản tin lịch đã gửi hay chưa. Hãy kiểm tra kênh nhận trước khi gửi thêm; lượt này không tự gửi lại.',
        },
      ],
    });

    render(<ScheduleSection user={user} navigate={vi.fn()} />);

    expect(await screen.findByText('Lịch họp hàng tuần')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/Lượt chạy cần bạn xem:/);
    expect(screen.getByRole('alert')).toHaveTextContent(/Chưa xác định bản tin lịch đã gửi hay chưa/);

    // Now test ScheduleRunRecovery: should NOT show replan button
    const runMsg: ChatMessage = {
      id: 'msg-run-attn',
      role: 'system',
      content: 'Lượt chạy cần bạn xem',
      metadata: {
        type: 'schedule_run',
        scheduleId: 'sched-attn-1',
        runId: 'run-attn-1',
      },
    };

    render(<ScheduleRunRecovery message={runMsg} navigate={vi.fn()} />);
    expect(await screen.findByRole('status')).toHaveTextContent(/Chưa xác định bản tin lịch đã gửi hay chưa/);
    expect(screen.queryByRole('button', { name: 'Lập lại kế hoạch' })).toBeNull();
  });

  it.each([
    ['completed', 'calendar_digest', true, 'Chưa xác định bản tin lịch đã gửi hay chưa'],
    ['completed', 'github_digest', true, 'Chưa xác định bản tin GitHub đã gửi hay chưa'],
    ['completed', 'github_digest', false, 'Chưa xác định bản tin GitHub đã gửi hay chưa'],
    ['active', 'plan', false, 'Chưa xác định bản tin lịch đã gửi hay chưa'],
  ] as const)('sets recovery availability for %s %s with eligibility %s', async (status, kind, eligible, error) => {
    const run: ScheduleRunView = {
      id: 'run-1', scheduleId: 'schedule-1', dueAt: '2026-11-04T02:00:00.000Z',
      createdAt: '2026-11-04T02:00:00.000Z', trigger: 'scheduled', state: 'needs_attention',
      convId: 'conv-run-1', planId: null, planStatus: null, missedCount: 0, error,
      deliveryStartedAt: '2026-11-04T02:00:01.000Z', canRetryDelivery: eligible,
    };
    const schedule: ScheduleView = {
      id: run.scheduleId, convId: 'conv-schedule-1', name: 'Bản tin một lần', request: 'Gửi bản tin',
      recurrence: { type: 'once', date: '2026-11-04', time: '09:00' },
      services: [kind === 'calendar_digest' ? 'mycalendar' : 'github', 'slack'],
      status, pauseReason: null, version: 1, nextRuns: [], kind, lastRun: run,
    };
    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({ schedules: [schedule] });
    vi.spyOn(apiClient, 'getScheduleRuns').mockResolvedValue({ runs: [run] });
    const resolve = vi.spyOn(apiClient, 'resolveScheduleRunDelivery').mockResolvedValue({
      run: { ...run, deliveryResolution: 'retried_new_run', deliveryFollowupRunId: 'follow-up-1' },
      followUpRun: { ...run, id: 'follow-up-1', trigger: 'manual', state: 'planning' },
      schedule,
    });
    const message: ChatMessage = {
      id: 'msg-run-1', role: 'system', content: 'Lượt chạy cần bạn xem',
      metadata: { type: 'schedule_run', scheduleId: run.scheduleId, runId: run.id },
    };

    for (const page of [
      <ScheduleSection user={user} navigate={vi.fn()} />,
      <ScheduleRunRecovery message={message} navigate={vi.fn()} />,
    ]) {
      const mounted = render(page);
      const confirm = await screen.findByTestId('checkbox-confirm-duplicate-risk');
      const retry = screen.getByTestId('btn-resolve-retry-new-run');
      expect(retry).toBeDisabled();
      if (eligible) {
        expect(confirm).toBeEnabled();
        fireEvent.click(confirm);
        fireEvent.click(retry);
        expect(await screen.findByTestId('delivery-resolution-badge')).toBeInTheDocument();
        expect(resolve).toHaveBeenLastCalledWith(run.id, { resolution: 'retry_new_run', confirmDuplicateRisk: true });
      } else {
        expect(confirm).toBeDisabled();
        expect(screen.getByTestId('btn-resolve-mark-sent')).toBeEnabled();
        expect(resolve).not.toHaveBeenCalled();
      }
      mounted.unmount();
    }
  });

  it('displays notice for awaiting_approval run in ScheduleSection', async () => {
    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({
      schedules: [
        {
          id: 'sched-wait-1',
          convId: 'conv-wait-1',
          name: 'Báo cáo Sprint Jira',
          request: 'Tổng hợp tiến độ Sprint Jira',
          recurrence: { type: 'daily', time: '17:00' },
          services: ['jira', 'slack'],
          status: 'active',
          pauseReason: null,
          version: 1,
          nextRuns: ['2026-11-05T10:00:00.000Z'],
          kind: 'plan',
          lastRun: {
            id: 'run-wait-1',
            scheduleId: 'sched-wait-1',
            dueAt: '2026-11-04T10:00:00.000Z',
            createdAt: '2026-11-04T10:00:05.000Z',
            trigger: 'scheduled',
            state: 'awaiting_approval',
            convId: 'conv-wait-run',
            planId: 'plan-123',
            planStatus: 'awaiting_approval',
            missedCount: 0,
            error: null,
          },
        },
      ],
    });

    render(<ScheduleSection user={user} navigate={vi.fn()} />);

    expect(await screen.findByText('Báo cáo Sprint Jira')).toBeInTheDocument();
    expect(screen.getByText('Lượt chạy chờ duyệt:')).toBeInTheDocument();
    expect(screen.getByText(/Kế hoạch đã sẵn sàng, cần bạn xem và xác nhận trước khi gửi/)).toBeInTheDocument();
  });

  it('recognizes NOTION_DELIVERY_UNKNOWN in ScheduleRunRecovery and hides replan button', async () => {
    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    vi.spyOn(apiClient, 'getScheduleRuns').mockResolvedValue({
      runs: [
        {
          id: 'run-notion-unknown-1',
          scheduleId: 'sched-notion-1',
          dueAt: '2026-11-04T02:00:00.000Z',
          createdAt: '2026-11-04T02:00:05.000Z',
          trigger: 'scheduled',
          state: 'needs_attention',
          convId: 'conv-notion-run',
          planId: null,
          planStatus: null,
          missedCount: 0,
          deliveryStartedAt: '2026-11-04T02:00:08.000Z',
          error:
            'NOTION_DELIVERY_UNKNOWN: Chưa xác định bản tin Notion đã gửi hay chưa. Hãy kiểm tra kênh nhận trước khi gửi thêm; lượt này không tự gửi lại.',
        },
      ],
    });

    const runMsg: ChatMessage = {
      id: 'msg-run-notion-attn',
      role: 'system',
      content: 'Lượt chạy cần bạn xem',
      metadata: {
        type: 'schedule_run',
        scheduleId: 'sched-notion-1',
        runId: 'run-notion-unknown-1',
      },
    };

    render(<ScheduleRunRecovery message={runMsg} navigate={vi.fn()} />);
    expect(await screen.findByRole('status')).toHaveTextContent(/Chưa xác định bản tin Notion đã gửi hay chưa/);
    expect(screen.queryByRole('button', { name: 'Lập lại kế hoạch' })).toBeNull();
    expect(screen.getByTestId('sheets-delivery-recovery-panel')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Xác nhận đã nhận báo cáo' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tạo lượt gửi bù mới' })).toBeInTheDocument();
  });

  it('usesSchedulerTimeZoneAcrossPreviewAndHistory', async () => {
    // UTC daily 08:00 and 2026-12-25T08:00:00Z
    expect(describeRecurrence({ type: 'daily', time: '08:00' }, 'UTC')).toBe('Hằng ngày, 08:00, UTC');
    expect(formatRunTime('2026-12-25T08:00:00Z', 'UTC')).toBe('08:00 thứ Sáu 25/12, UTC');

    // Default Vietnam with 01:00Z -> 08:00
    expect(describeRecurrence({ type: 'daily', time: '08:00' })).toBe('Hằng ngày, 08:00, giờ Việt Nam');
    expect(formatRunTime('2026-12-25T01:00:00Z')).toBe('08:00 thứ Sáu 25/12');
    expect(formatRunTime('2026-12-25T01:00:00Z', 'Asia/Ho_Chi_Minh')).toBe('08:00 thứ Sáu 25/12');

    // once, weekly, and two runs across DST transitions in America/New_York (spring-forward & fall-back)
    expect(describeRecurrence({ type: 'once', date: '2026-03-08', time: '08:00' }, 'America/New_York')).toBe(
      'Một lần, Chủ nhật 08/03/2026, 08:00, America/New_York',
    );
    expect(describeRecurrence({ type: 'weekly', days: [1, 3, 5], time: '08:00' }, 'America/New_York')).toBe(
      'Thứ Hai, thứ Tư, thứ Sáu, 08:00, America/New_York',
    );
    expect(formatRunTime('2026-03-07T13:00:00Z', 'America/New_York')).toBe('08:00 thứ Bảy 07/03, America/New_York');
    expect(formatRunTime('2026-03-08T12:00:00Z', 'America/New_York')).toBe('08:00 Chủ nhật 08/03, America/New_York');
    expect(formatRunTime('2026-10-31T12:00:00Z', 'America/New_York')).toBe('08:00 thứ Bảy 31/10, America/New_York');
    expect(formatRunTime('2026-11-01T13:00:00Z', 'America/New_York')).toBe('08:00 Chủ nhật 01/11, America/New_York');

    // Invalid timezone degrades gracefully without throwing
    expect(() => describeRecurrence({ type: 'daily', time: '08:00' }, 'Not/A_Zone')).not.toThrow();
    expect(() => formatRunTime('2026-12-25T01:00:00Z', 'Not/A_Zone')).not.toThrow();
    expect(describeRecurrence({ type: 'daily', time: '08:00' }, 'Not/A_Zone')).toBe('Hằng ngày, 08:00, giờ Việt Nam');
    expect(formatRunTime('2026-12-25T01:00:00Z', 'Not/A_Zone')).toBe('08:00 thứ Sáu 25/12');

    const utcSchedule: ScheduleView = {
      id: 'sched-utc-mode-1',
      convId: 'conv-utc-mode-1',
      name: 'Lịch chạy UTC',
      request: 'Gửi lịch họp 08:00 UTC',
      recurrence: { type: 'daily', time: '08:00' },
      timeZone: 'UTC',
      services: ['calendar', 'slack'],
      status: 'active',
      pauseReason: null,
      version: 1,
      nextRuns: ['2026-12-25T08:00:00Z'],
      kind: 'plan',
      lastRun: {
        id: 'run-utc-mode-1',
        scheduleId: 'sched-utc-mode-1',
        dueAt: '2026-12-24T08:00:00Z',
        createdAt: '2026-12-24T08:00:05Z',
        trigger: 'scheduled',
        state: 'awaiting_approval',
        convId: 'conv-run-utc',
        planId: 'plan-utc',
        planStatus: 'awaiting_approval',
        missedCount: 0,
        error: null,
      },
    };

    expect(scheduleLabel(utcSchedule)).toBe('Đang bật · lần chạy tới 08:00 thứ Sáu 25/12, UTC');

    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({ schedules: [utcSchedule] });
    render(<ScheduleSection user={user} navigate={vi.fn()} />);

    const card = (await screen.findByText('Lịch chạy UTC')).closest('article')!;
    expect(within(card).getByText('Hằng ngày, 08:00, UTC')).toBeInTheDocument();
    expect(within(card).getByText('Đang bật · lần chạy tới 08:00 thứ Sáu 25/12, UTC')).toBeInTheDocument();
    expect(within(card).getByText(/08:00 thứ Năm 24\/12, UTC/)).toBeInTheDocument();
    expect(card.textContent).not.toContain('giờ Việt Nam');
    expect(card.textContent).not.toContain('15:00');
  });

  it('handles DIGEST_DELIVERY_UNKNOWN with separated mark_sent vs retry_new_run, in-flight locking, 409/network reload without auto-retry, and consistent Cockpit/History rendering', async () => {
    const unknownRun: ScheduleRunView = {
      id: 'run-v1-unknown-1',
      scheduleId: 'sched-v1-rec',
      dueAt: '2026-12-20T01:00:00.000Z',
      createdAt: '2026-12-20T01:00:05.000Z',
      trigger: 'scheduled',
      state: 'needs_attention',
      convId: 'conv-v1-run-1',
      planId: null,
      planStatus: null,
      missedCount: 0,
      deliveryStartedAt: '2026-12-20T01:00:08.000Z',
      delivery: null,
      dispatchedTarget: {
        destinationPluginId: 'slack',
        target: { channelId: 'C_SNAP_1', channelName: 'bao-cao-goc' },
      },
      error: 'DIGEST_DELIVERY_UNKNOWN: Đã bắt đầu gửi bản tin nhưng chưa nhận được xác nhận hoàn tất.',
      canRetryDelivery: true,
    };
    const schedule: ScheduleView = {
      id: 'sched-v1-rec',
      convId: 'conv-v1-sched',
      name: 'Bản tin V1 phục hồi',
      request: 'Tổng hợp GitHub gửi Slack',
      recurrence: { type: 'daily', time: '08:00' },
      services: ['github', 'slack'],
      status: 'active',
      pauseReason: null,
      version: 2,
      nextRuns: ['2026-12-21T01:00:00.000Z'],
      kind: 'digest',
      lastRun: unknownRun,
    };
    const message: ChatMessage = {
      id: 'msg-v1-unknown',
      role: 'system',
      content: 'Lượt chạy cần bạn xem',
      metadata: { type: 'schedule_run', scheduleId: schedule.id, runId: unknownRun.id },
    };

    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    const getSchedulesSpy = vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({ schedules: [schedule] });
    const getRunsSpy = vi.spyOn(apiClient, 'getScheduleRuns').mockResolvedValue({ runs: [unknownRun] });

    // Subcase 1: In-flight pending disables controls + double-click sends strictly 1 POST; 409 reloads state without auto-retry
    let rejectResolve!: (err: unknown) => void;
    const resolveSpy = vi.spyOn(apiClient, 'resolveScheduleRunDelivery').mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectResolve = reject;
        }),
    );

    const cockpitMount = render(<ScheduleRunRecovery message={message} navigate={vi.fn()} />);
    expect(await screen.findByTestId('sheets-delivery-recovery-panel')).toBeInTheDocument();
    expect(screen.getByTestId('delivery-snapshot-target')).toHaveTextContent('#bao-cao-goc');
    expect(screen.getByTestId('delivery-snapshot-target')).toHaveTextContent('C_SNAP_1');
    expect(screen.queryByRole('button', { name: 'Lập lại kế hoạch' })).toBeNull();
    expect(screen.getByTestId('recovery-option-mark-sent')).toBeInTheDocument();
    expect(screen.getByTestId('recovery-option-retry-new-run')).toBeInTheDocument();

    const confirmBox = screen.getByTestId('checkbox-confirm-duplicate-risk');
    const retryBtn = screen.getByTestId('btn-resolve-retry-new-run');
    const markSentBtn = screen.getByTestId('btn-resolve-mark-sent');

    expect(retryBtn).toBeDisabled();
    fireEvent.click(confirmBox);
    expect(retryBtn).toBeEnabled();

    const runsCallsBefore = getRunsSpy.mock.calls.length;
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(resolveSpy).toHaveBeenCalledWith('run-v1-unknown-1', {
      resolution: 'retry_new_run',
      confirmDuplicateRisk: true,
    });
    expect(retryBtn).toBeDisabled();
    expect(markSentBtn).toBeDisabled();
    expect(confirmBox).toBeDisabled();

    rejectResolve(
      Object.assign(new Error('Lượt chạy này đã được xử lý trạng thái gửi trước đó.'), {
        status: 409,
        code: 'DELIVERY_ALREADY_RESOLVED',
      }),
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(/đã được xử lý/);
    // Reloaded from server on 409, and strictly 1 POST (0 auto-retries)
    expect(getRunsSpy.mock.calls.length).toBeGreaterThan(runsCallsBefore);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(confirmBox).not.toBeChecked();

    // Subcase 2: Network failure also reloads cleanly, resets duplicate-risk confirmation, and sends 0 auto-retries
    fireEvent.click(confirmBox);
    expect(confirmBox).toBeChecked();
    resolveSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const runsCallsBeforeNet = getRunsSpy.mock.calls.length;
    fireEvent.click(retryBtn);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Failed to fetch/);
    expect(getRunsSpy.mock.calls.length).toBeGreaterThan(runsCallsBeforeNet);
    expect(resolveSpy).toHaveBeenCalledTimes(2);
    expect(confirmBox).not.toBeChecked();
    cockpitMount.unmount();

    // Subcase 2b: Cancelled schedule shows accurate warning (never tells user to resume a cancelled schedule)
    getSchedulesSpy.mockResolvedValueOnce({ schedules: [{ ...schedule, status: 'cancelled' }] });
    getRunsSpy.mockResolvedValueOnce({ runs: [{ ...unknownRun, canRetryDelivery: false }] });
    const cancelledCockpit = render(<ScheduleRunRecovery message={message} navigate={vi.fn()} />);
    const cancelledNote = await screen.findByTestId('paused-schedule-retry-warning');
    expect(cancelledNote).toHaveTextContent(/Lịch đã hủy/);
    expect(cancelledNote).not.toHaveTextContent(/Chạy tiếp/);
    cancelledCockpit.unmount();

    // Subcase 3: apiClient.resolveScheduleRunDelivery never auto-replays POST on 401
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    resolveSpy.mockRestore();
    await expect(
      apiClient.resolveScheduleRunDelivery('run-v1-unknown-1', {
        resolution: 'retry_new_run',
        confirmDuplicateRisk: true,
      }),
    ).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();

    // Subcase 4: Consistent Cockpit & History rendering for real receipt, manual confirmation (deliveryResolvedBy), and follow-up run link
    const confirmedManualRun: ScheduleRunView = {
      ...unknownRun,
      id: 'run-v1-manual',
      state: 'digest_sent',
      error: null,
      deliveryResolution: 'confirmed_sent',
      deliveryResolvedAt: '2026-12-20T01:15:00.000Z',
      deliveryResolvedBy: 'user-auditor-42',
      delivery: {
        kind: 'digest',
        destinationPluginId: 'slack',
        target: { channelId: 'C_SNAP_1', channelName: 'bao-cao-goc' },
        scheduleVersion: 2,
        configHash: 'a'.repeat(64),
        manualConfirmedAt: '2026-12-20T01:15:00.000Z',
        manualResolution: {
          status: 'confirmed_sent',
          resolvedAt: '2026-12-20T01:15:00.000Z',
          resolvedBy: 'user-auditor-42',
        },
      },
    };
    const retriedRun: ScheduleRunView = {
      ...unknownRun,
      id: 'run-v1-retried',
      deliveryResolution: 'retried_new_run',
      deliveryResolvedAt: '2026-12-20T01:20:00.000Z',
      deliveryResolvedBy: 'user-operator-7',
      deliveryFollowupRunId: 'run-v1-followup-99',
    };
    const followUpRun: ScheduleRunView = {
      ...unknownRun,
      id: 'run-v1-followup-99',
      trigger: 'manual',
      state: 'digest_sent',
      error: null,
      convId: 'conv-followup-99',
      delivery: {
        kind: 'digest',
        externalId: '1700001234.567',
        permalink: 'https://slack.com/archives/C_SNAP_1/p1700001234567',
        destinationPluginId: 'slack',
        target: { channelId: 'C_SNAP_1', channelName: 'bao-cao-goc' },
        scheduleVersion: 2,
        configHash: 'a'.repeat(64),
        sentAt: '2026-12-20T01:21:00.000Z',
      },
    };

    // Cockpit manual confirmation view: shows snapshot target + manual badge with deliveryResolvedBy, NO fabricated delivery-receipt
    getRunsSpy.mockResolvedValue({ runs: [confirmedManualRun] });
    getSchedulesSpy.mockResolvedValue({ schedules: [{ ...schedule, lastRun: confirmedManualRun }] });
    const manualCockpit = render(
      <ScheduleRunRecovery
        message={{ ...message, id: 'msg-manual', metadata: { ...message.metadata, runId: confirmedManualRun.id } }}
        navigate={vi.fn()}
      />,
    );
    expect(await screen.findByTestId('delivery-resolution-badge')).toHaveTextContent('user-auditor-42');
    expect(screen.getByTestId('delivery-snapshot-target')).toHaveTextContent('#bao-cao-goc');
    expect(screen.queryByTestId('delivery-receipt')).toBeNull();
    manualCockpit.unmount();

    // Cockpit follow-up run link + real receipt view
    const navigateCockpit = vi.fn();
    getRunsSpy.mockResolvedValue({ runs: [retriedRun, followUpRun] });
    getSchedulesSpy.mockResolvedValue({ schedules: [{ ...schedule, lastRun: retriedRun }] });
    const retriedCockpit = render(
      <ScheduleRunRecovery
        message={{ ...message, id: 'msg-retried', metadata: { ...message.metadata, runId: retriedRun.id } }}
        navigate={navigateCockpit}
      />,
    );
    const cockpitFollowup = await screen.findByTestId('delivery-followup-run');
    expect(screen.getByTestId('delivery-snapshot-target')).toHaveTextContent('#bao-cao-goc');
    expect(cockpitFollowup).toHaveAttribute('data-followup-run-id', 'run-v1-followup-99');
    const cockpitFollowupLink = within(cockpitFollowup).getByRole('link', { name: 'run-v1-followup-99' });
    expect(cockpitFollowupLink).toHaveAttribute('href', '/c/conv-followup-99');
    fireEvent.click(cockpitFollowupLink);
    expect(navigateCockpit).toHaveBeenCalledWith('/c/conv-followup-99');
    retriedCockpit.unmount();

    // History view: shows manual deliveryResolvedBy, follow-up run link, and real receipt with https: permalink
    const navigateHistory = vi.fn();
    getSchedulesSpy.mockResolvedValue({ schedules: [{ ...schedule, lastRun: confirmedManualRun }] });
    getRunsSpy.mockResolvedValue({ runs: [confirmedManualRun, retriedRun, followUpRun] });
    render(<ScheduleSection user={user} navigate={navigateHistory} />);
    const historyCard = (await screen.findByText('Bản tin V1 phục hồi')).closest('article')!;
    expect(within(historyCard).getByTestId('delivery-manual-resolution')).toHaveTextContent('user-auditor-42');
    expect(within(historyCard).getByTestId('delivery-snapshot-target')).toHaveTextContent('#bao-cao-goc');

    fireEvent.click(within(historyCard).getByRole('button', { name: 'Xem 10 lượt gần nhất' }));
    const historyFollowups = await within(historyCard).findAllByTestId('delivery-followup-run');
    expect(historyFollowups.length).toBeGreaterThanOrEqual(1);
    for (const el of historyFollowups) {
      expect(el).toHaveAttribute('data-followup-run-id', 'run-v1-followup-99');
    }
    const historyFollowupLink = within(historyFollowups[0]).getByRole('link', { name: 'run-v1-followup-99' });
    expect(historyFollowupLink).toHaveAttribute('href', '/c/conv-followup-99');
    fireEvent.click(historyFollowupLink);
    expect(navigateHistory).toHaveBeenCalledWith('/c/conv-followup-99');

    const historyReceipt = within(historyCard).getByTestId('delivery-receipt');
    expect(historyReceipt).toHaveTextContent('1700001234.567');
    expect(within(historyReceipt).getByRole('link', { name: /Xem bản tin/i })).toHaveAttribute(
      'href',
      'https://slack.com/archives/C_SNAP_1/p1700001234567',
    );
  });
});
