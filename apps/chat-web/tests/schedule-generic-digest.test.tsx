/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import type { GenericDigestConfigV1, ScheduleView } from '@wap/tool-schemas';
import { ScheduleMoment } from '../src/pages/Cockpit/ScheduleMoment';
import { ScheduleSection } from '../src/pages/History/ScheduleSection';
import { apiClient } from '../src/services/api-client';
import * as useSchedulesHook from '../src/hooks/use-schedules';
import type { ChatMessage, User } from '../src/types';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const ORG_WS_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_WS_ID = '22222222-2222-4222-8222-222222222222';
const NEXT_RUN_1 = '2026-12-20T01:00:00.000Z';
const NEXT_RUN_2 = '2026-12-21T01:00:00.000Z';

function makeGenericConfig(overrides: Partial<GenericDigestConfigV1> = {}): GenericDigestConfigV1 {
  return {
    version: 1,
    workspaceMode: 'organization',
    workspaceId: ORG_WS_ID,
    sources: [
      {
        pluginId: 'github',
        binding: {
          pluginId: 'github',
          bindingKey: 'native:github',
          credentialId: 'cred-github-1234567890abcdef',
          identityVersion: 2,
          metadata: {
            login: 'octocat',
            workspaceMode: 'organization',
            workspaceId: ORG_WS_ID,
            apiToken: 'super-secret-gh-token',
          },
        },
        params: {
          repos: ['acme/ati-core'],
          staleDays: 3,
          labels: ['bug', 'urgent'],
          secretKey: 'should-never-render',
        },
      },
      {
        pluginId: 'trello',
        binding: {
          pluginId: 'trello',
          bindingKey: 'native:trello',
          credentialId: 'cred-trello-9876543210fedcba',
          identityVersion: 1,
          metadata: {
            username: 'minh.nguyen',
            workspaceMode: 'organization',
            workspaceId: ORG_WS_ID,
          },
        },
        params: {
          boards: [{ id: 'board-fe', name: 'Frontend Sprint' }],
          dueSoonHours: 24,
        },
      },
    ],
    destination: {
      pluginId: 'slack',
      binding: {
        pluginId: 'slack',
        bindingKey: 'native:slack',
        credentialId: 'cred-slack-aaaa1111bbbb2222',
        identityVersion: 3,
        metadata: {
          workspaceName: 'Cá nhân Slack',
          workspaceMode: 'personal',
          crossBoundaryWarning: 'Dữ liệu từ tổ chức sẽ được gửi sang không gian Slack cá nhân.',
        },
      },
      target: {
        channelId: 'C_111',
        channelName: 'bao-cao',
      },
    },
    includeAiSummary: true,
    focus: 'Ưu tiên blocker release và thẻ sắp quá hạn',
    configHash: HASH_A,
    ...overrides,
  };
}

function makeProposalMessage(
  config: GenericDigestConfigV1,
  overrides: { id?: string; canAutoDigest?: boolean; disabledReason?: string; services?: string[] } = {},
): ChatMessage {
  const canAutoDigest = overrides.canAutoDigest ?? true;
  return {
    id: overrides.id ?? 'msg-digest-1',
    role: 'assistant',
    content: 'Đề xuất lịch bản tin tổng hợp',
    metadata: {
      type: 'schedule_proposal',
      proposal: {
        kind: 'schedule',
        action: 'create',
        name: 'Bản tin kỹ thuật buổi sáng',
        request: 'Mỗi sáng 08:00 tổng hợp GitHub và Trello gửi vào Slack #bao-cao',
        recurrence: { type: 'daily', time: '08:00' },
        summary: 'Tổng hợp GitHub và Trello lúc 08:00 hằng ngày',
      },
      services: overrides.services ?? ['github', 'trello', 'slack'],
      nextRuns: [NEXT_RUN_1, NEXT_RUN_2],
      digestCandidate: canAutoDigest
        ? {
            kind: 'digest',
            canAutoDigest: true,
            config,
            configHash: config.configHash,
          }
        : {
            kind: 'digest',
            canAutoDigest: false,
            disabledReason:
              overrides.disabledReason ?? 'Cần kết nối lại nguồn dữ liệu trước khi bật tự gửi.',
          },
    },
  };
}

describe('Task 5A.3: Generic digest v1 preview & history UI', () => {
  const user: User = { id: 'u-1', email: 'user@example.com', name: 'User', role: 'member' };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('displays two sources in order with account, scope, params, workspace, destination ID, time/tz, nextRuns, focus, egress & AI warnings, while hiding secrets', () => {
    const config = makeGenericConfig();
    const message = makeProposalMessage(config);

    render(<ScheduleMoment message={message} convId="conv-1" navigate={vi.fn()} onEdit={vi.fn()} />);

    const autoRadio = document.getElementById('schedule-mode-auto-digest') as HTMLInputElement;
    expect(autoRadio).toBeTruthy();
    fireEvent.click(autoRadio);

    const preview = screen.getByTestId('generic-digest-v1-preview');
    expect(preview).toBeInTheDocument();

    // Two sources strictly in declared order
    const sourceRows = within(preview).getAllByTestId('generic-digest-source-row');
    expect(sourceRows).toHaveLength(2);
    expect(sourceRows[0]).toHaveTextContent(/GitHub/i);
    expect(sourceRows[0]).toHaveTextContent('octocat');
    expect(sourceRows[0]).toHaveTextContent('acme/ati-core');
    expect(sourceRows[0]).toHaveTextContent(/staleDays/i);
    expect(sourceRows[0]).toHaveTextContent('3');
    expect(sourceRows[0]).toHaveTextContent(/bug, urgent/);

    expect(sourceRows[1]).toHaveTextContent(/Trello/i);
    expect(sourceRows[1]).toHaveTextContent('minh.nguyen');
    expect(sourceRows[1]).toHaveTextContent('Frontend Sprint');
    expect(sourceRows[1]).toHaveTextContent(/dueSoonHours/i);
    expect(sourceRows[1]).toHaveTextContent('24');

    // Secret-shaped values must NEVER appear anywhere
    expect(document.body.textContent).not.toContain('super-secret-gh-token');
    expect(document.body.textContent).not.toContain('should-never-render');

    // Workspace (organization + workspaceId)
    const workspaceBlock = within(preview).getByTestId('generic-digest-workspace');
    expect(workspaceBlock).toHaveTextContent(/Tổ chức/);
    expect(workspaceBlock).toHaveTextContent(ORG_WS_ID);

    // Pinned destination label AND explicit destination ID
    const dest = within(preview).getByTestId('generic-digest-destination');
    expect(dest).toHaveTextContent('#bao-cao');
    expect(dest).toHaveTextContent('C_111');

    // Time, timezone, upcoming runs, focus
    expect(within(preview).getByText(/Hằng ngày, 08:00, giờ Việt Nam/)).toBeInTheDocument();
    expect(within(preview).getByText(/Asia\/Ho_Chi_Minh/)).toBeInTheDocument();
    expect(within(preview).getByText(/20\/12/)).toBeInTheDocument();
    expect(within(preview).getByText(/21\/12/)).toBeInTheDocument();
    expect(within(preview).getByText(/Ưu tiên blocker release và thẻ sắp quá hạn/)).toBeInTheDocument();

    // Cross-workspace egress warning + AI egress warning
    const egressWarning = within(preview).getByTestId('generic-digest-egress-warning');
    expect(egressWarning).toHaveTextContent(
      'Dữ liệu từ tổ chức sẽ được gửi sang không gian Slack cá nhân.',
    );
    expect(within(preview).getByTestId('generic-digest-ai-warning')).toHaveTextContent(/AI bên thứ ba/);

    // Short hash fingerprint visible, full hash stored as data attribute
    expect(preview).toHaveAttribute('data-config-hash', HASH_A);
  });

  it('keeps two destinations with the exact same display name unmistakably distinct by explicit ID', () => {
    const configOne = makeGenericConfig({
      configHash: HASH_A,
      destination: {
        pluginId: 'slack',
        binding: {
          pluginId: 'slack',
          bindingKey: 'native:slack',
          credentialId: 'cred-slack-1',
          identityVersion: 1,
          metadata: { workspaceMode: 'organization', workspaceId: ORG_WS_ID },
        },
        target: { channelId: 'C_111', channelName: 'bao-cao' },
      },
    });
    const configTwo = makeGenericConfig({
      configHash: HASH_B,
      destination: {
        pluginId: 'slack',
        binding: {
          pluginId: 'slack',
          bindingKey: 'native:slack',
          credentialId: 'cred-slack-2',
          identityVersion: 1,
          metadata: { workspaceMode: 'organization', workspaceId: ORG_WS_ID },
        },
        target: { channelId: 'C_222', channelName: 'bao-cao' },
      },
    });

    const { rerender } = render(
      <ScheduleMoment message={makeProposalMessage(configOne, { id: 'msg-d1' })} convId="conv-1" />,
    );
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
    const destOne = screen.getByTestId('generic-digest-destination');
    expect(destOne).toHaveTextContent('#bao-cao');
    expect(destOne).toHaveTextContent('C_111');
    expect(destOne).not.toHaveTextContent('C_222');

    rerender(
      <ScheduleMoment message={makeProposalMessage(configTwo, { id: 'msg-d2' })} convId="conv-1" />,
    );
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
    const destTwo = screen.getByTestId('generic-digest-destination');
    expect(destTwo).toHaveTextContent('#bao-cao');
    expect(destTwo).toHaveTextContent('C_222');
    expect(destTwo).not.toHaveTextContent('C_111');
  });

  it('supports manual mode when canAutoDigest is true and forces manual fallback with disabledReason when false (including myjira)', async () => {
    const confirmSpy = vi.spyOn(apiClient, 'confirmSchedule').mockResolvedValue({
      schedule: {
        id: 'sched-manual-1',
        convId: 'conv-1',
        version: 1,
        name: 'Bản tin Jira',
        request: 'Tổng hợp Jira',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['myjira', 'slack'],
        status: 'active',
        pauseReason: null,
        nextRuns: [NEXT_RUN_1],
        lastRun: null,
        kind: 'plan',
        approvalMode: 'manual',
      },
    });

    // Case A: canAutoDigest === true, default is manual
    const { unmount } = render(
      <ScheduleMoment message={makeProposalMessage(makeGenericConfig())} convId="conv-1" />,
    );
    const manualRadio = document.getElementById('schedule-mode-manual') as HTMLInputElement;
    expect(manualRadio).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith('conv-1', 'msg-digest-1', { approvalMode: 'manual' });
    });
    unmount();

    confirmSpy.mockClear();

    // Case B: canAutoDigest === false with myjira source
    const disabledMessage = makeProposalMessage(makeGenericConfig(), {
      id: 'msg-digest-disabled',
      canAutoDigest: false,
      disabledReason: 'Jira chưa chọn dự án hợp lệ để tự gửi bản tin.',
      services: ['myjira', 'slack'],
    });
    render(<ScheduleMoment message={disabledMessage} convId="conv-1" />);

    const autoRadio = document.getElementById('schedule-mode-auto-digest') as HTMLInputElement;
    expect(autoRadio).toBeDisabled();
    expect(
      screen.getByText('Jira chưa chọn dự án hợp lệ để tự gửi bản tin.'),
    ).toBeInTheDocument();

    const manualFallback = document.getElementById('schedule-mode-manual') as HTMLInputElement;
    expect(manualFallback).not.toBeDisabled();
    expect(manualFallback).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));

    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith('conv-1', 'msg-digest-disabled', {
        approvalMode: 'manual',
      });
    });
  });

  it('locks the approve button when AI summary toggle diverges from reviewed preview hash instead of silently flipping', async () => {
    const confirmSpy = vi.spyOn(apiClient, 'confirmSchedule').mockResolvedValue({
      schedule: {} as ScheduleView,
    });

    const config = makeGenericConfig({ includeAiSummary: true, configHash: HASH_A });
    render(<ScheduleMoment message={makeProposalMessage(config)} convId="conv-1" />);

    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
    const aiCheckbox = screen.getByTestId('checkbox-generic-include-ai-summary') as HTMLInputElement;
    const approveBtn = screen.getByRole('button', { name: 'Xác nhận và bật tự gửi' });

    expect(aiCheckbox).toBeChecked();
    expect(approveBtn).not.toBeDisabled();

    // Flip AI toggle off — diverges from hashed config
    fireEvent.click(aiCheckbox);
    expect(aiCheckbox).not.toBeChecked();
    expect(approveBtn).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/tóm tắt AI|bản xem trước/i);
    expect(screen.getByTestId('generic-digest-ai-warning')).toHaveTextContent(/không gửi dữ liệu/i);

    // Attempting to click disabled button sends nothing
    fireEvent.click(approveBtn);
    expect(confirmSpy).not.toHaveBeenCalled();

    // Flipping back to match the reviewed preview restores approval eligibility
    fireEvent.click(aiCheckbox);
    expect(aiCheckbox).toBeChecked();
    expect(approveBtn).not.toBeDisabled();
  });

  it('locks the approve button in flight so double-click sends strictly one request', async () => {
    let resolveConfirm!: (value: { schedule: ScheduleView }) => void;
    const confirmSpy = vi.spyOn(apiClient, 'confirmSchedule').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveConfirm = resolve;
        }),
    );

    const config = makeGenericConfig({ configHash: HASH_A });
    render(<ScheduleMoment message={makeProposalMessage(config)} convId="conv-1" />);
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);

    const approveBtn = screen.getByRole('button', { name: 'Xác nhận và bật tự gửi' });
    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);

    expect(approveBtn).toBeDisabled();
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy).toHaveBeenCalledWith('conv-1', 'msg-digest-1', {
      approvalMode: 'auto_digest',
      expectedConfigHash: HASH_A,
    });

    resolveConfirm({
      schedule: {
        id: 'sched-v1',
        convId: 'conv-1',
        version: 1,
        name: 'Bản tin kỹ thuật buổi sáng',
        request: 'Tổng hợp GitHub và Trello',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['github', 'trello', 'slack'],
        status: 'active',
        pauseReason: null,
        nextRuns: [NEXT_RUN_1],
        lastRun: null,
        kind: 'digest',
        approvalMode: 'auto_digest',
        digestConfig: config,
        digest: { config, approvedAt: NEXT_RUN_1 },
      },
    });

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(/Đang bật/);
    });
  });

  it('locks approval and demands re-review after a 409 conflict without re-submitting the stale hash', async () => {
    const conflictErr = Object.assign(new Error('Kết nối, phạm vi lịch hoặc kênh nhận khác bản xem trước.'), {
      status: 409,
      code: 'DIGEST_PREVIEW_CHANGED',
    });
    const confirmSpy = vi.spyOn(apiClient, 'confirmSchedule').mockRejectedValue(conflictErr);
    vi.spyOn(apiClient, 'getConversation').mockResolvedValue({
      conversation: { id: 'conv-1' },
      messages: [],
    });

    const config = makeGenericConfig({ configHash: HASH_A });
    render(<ScheduleMoment message={makeProposalMessage(config)} convId="conv-1" />);
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);

    const approveBtn = screen.getByRole('button', { name: 'Xác nhận và bật tự gửi' });
    fireEvent.click(approveBtn);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/xem lại|đề xuất mới/i);
    });
    expect(approveBtn).toBeDisabled();

    // Even retrying clicks must never re-send stale hash
    fireEvent.click(approveBtn);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
  });

  it('locks approval when the preview configHash drifts on the same message until user explicitly reviews the updated preview', async () => {
    const confirmSpy = vi.spyOn(apiClient, 'confirmSchedule').mockResolvedValue({
      schedule: {
        id: 'sched-v1',
        convId: 'conv-1',
        version: 1,
        name: 'Bản tin kỹ thuật buổi sáng',
        request: 'Tổng hợp',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['github', 'trello', 'slack'],
        status: 'active',
        pauseReason: null,
        nextRuns: [NEXT_RUN_1],
        lastRun: null,
        kind: 'digest',
        approvalMode: 'auto_digest',
      },
    });

    const configA = makeGenericConfig({ configHash: HASH_A });
    const configB = makeGenericConfig({ configHash: HASH_B, focus: 'Phạm vi cập nhật mới' });
    const { rerender } = render(
      <ScheduleMoment message={makeProposalMessage(configA)} convId="conv-1" />,
    );
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);

    // Same message ID updates with a new configHash
    rerender(<ScheduleMoment message={makeProposalMessage(configB)} convId="conv-1" />);

    const approveBtn = screen.getByRole('button', { name: 'Xác nhận và bật tự gửi' });
    expect(approveBtn).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/thay đổi|xem lại/i);

    fireEvent.click(approveBtn);
    expect(confirmSpy).not.toHaveBeenCalled();

    // User explicitly reviews the updated preview
    fireEvent.click(screen.getByRole('button', { name: /Tôi đã xem bản xem trước mới/i }));
    expect(approveBtn).not.toBeDisabled();

    fireEvent.click(approveBtn);
    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith('conv-1', 'msg-digest-1', {
        approvalMode: 'auto_digest',
        expectedConfigHash: HASH_B,
      });
    });
  });

  it('sends strictly whitelisted confirm payload with no tokens, client config, or stale hash', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          schedule: {
            id: 'sched-v1',
            convId: 'conv-1',
            version: 1,
            name: 'Bản tin',
            request: 'Tổng hợp',
            recurrence: { type: 'daily', time: '08:00' },
            services: ['github', 'trello', 'slack'],
            status: 'active',
            pauseReason: null,
            nextRuns: [NEXT_RUN_1],
            lastRun: null,
            kind: 'digest',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<ScheduleMoment message={makeProposalMessage(makeGenericConfig({ configHash: HASH_A }))} convId="conv-1" />);
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận và bật tự gửi' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/conversations/conv-1/schedule-proposals/msg-digest-1/confirm');
    const body = JSON.parse(String(init?.body ?? '{}'));
    expect(Object.keys(body).sort()).toEqual(['approvalMode', 'expectedConfigHash']);
    expect(body).toEqual({
      approvalMode: 'auto_digest',
      expectedConfigHash: HASH_A,
    });
    for (const forbidden of [
      'token',
      'accessToken',
      'config',
      'digestConfig',
      'digest_config',
      'sources',
      'destination',
      'configHash',
    ]) {
      expect(body).not.toHaveProperty(forbidden);
    }

    // Direct apiClient hygiene check: strips forbidden keys & rejects malformed hash
    await expect(
      apiClient.confirmSchedule('conv-1', 'msg-digest-1', {
        approvalMode: 'auto_digest',
        expectedConfigHash: 'not-a-sha256-hash',
      }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_CONFIG_HASH' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await apiClient.confirmSchedule(
      'conv-1',
      'msg-digest-1',
      {
        approvalMode: 'auto_digest',
        expectedConfigHash: HASH_B,
        token: 'leak',
        config: { hacked: true },
        digestConfig: { hacked: true },
        digest_config: { hacked: true },
        sources: [],
        destination: {},
        configHash: HASH_A,
      } as any,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body2 = JSON.parse(String(fetchMock.mock.calls[1][1]?.body ?? '{}'));
    expect(Object.keys(body2).sort()).toEqual(['approvalMode', 'expectedConfigHash']);
    expect(body2.expectedConfigHash).toBe(HASH_B);
  });

  it('renders saved kind: "digest" schedules in History with receipt vs manual resolution separation, safe permalink guard, and preserves all 8 legacy digest kinds', async () => {
    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    const genericCfg = makeGenericConfig({
      workspaceMode: 'organization',
      workspaceId: OTHER_WS_ID,
      configHash: HASH_B,
    });
    const schedules: ScheduleView[] = [
      {
        id: 'sched-generic-1',
        convId: 'conv-g1',
        version: 2,
        name: 'Bản tin V1 tổ chức',
        request: 'Tổng hợp GitHub và Trello mỗi sáng',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['github', 'trello', 'slack'],
        status: 'active',
        pauseReason: null,
        nextRuns: [NEXT_RUN_1],
        kind: 'digest',
        approvalMode: 'auto_digest',
        digestConfig: genericCfg,
        digest: { config: genericCfg, approvedAt: '2026-12-19T01:00:00.000Z' },
        lastRun: {
          id: 'run-g1',
          scheduleId: 'sched-generic-1',
          trigger: 'scheduled',
          dueAt: '2026-12-19T01:00:00.000Z',
          createdAt: '2026-12-19T01:00:05.000Z',
          state: 'digest_sent',
          missedCount: 1,
          convId: null,
          planId: null,
          planStatus: null,
          error: null,
          delivery: {
            externalId: '1700000001.200',
            permalink: 'https://slack.com/archives/C_111/p1700000001200',
          },
        },
      },
      {
        id: 'sched-sheets',
        convId: 'conv-sheets',
        version: 1,
        name: 'Legacy Sheets',
        request: 'Sheets',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['mysheets', 'slack'],
        status: 'active',
        pauseReason: null,
        nextRuns: [],
        lastRun: null,
        kind: 'sheets_digest',
      },
      {
        id: 'sched-cal',
        convId: 'conv-cal',
        version: 1,
        name: 'Legacy Calendar',
        request: 'Calendar',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['mycalendar', 'slack'],
        status: 'active',
        pauseReason: null,
        nextRuns: [],
        lastRun: null,
        kind: 'calendar_digest',
      },
      {
        id: 'sched-gh',
        convId: 'conv-gh',
        version: 1,
        name: 'Legacy GitHub',
        request: 'GitHub',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['github', 'slack'],
        status: 'active',
        pauseReason: null,
        nextRuns: [],
        lastRun: null,
        kind: 'github_digest',
      },
      {
        id: 'sched-tg',
        convId: 'conv-tg',
        version: 1,
        name: 'Legacy Telegram',
        request: 'Telegram',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['gmail', 'telegram'],
        status: 'active',
        pauseReason: null,
        nextRuns: [],
        lastRun: null,
        kind: 'telegram_digest',
        digest: {
          chatId: '-1001',
          chatTitle: 'Ops TG',
          sources: [{ service: 'gmail', label: 'Gmail' }],
          approvedAt: '2026-12-19T00:00:00.000Z',
        },
      },
      {
        id: 'sched-sl',
        convId: 'conv-sl',
        version: 1,
        name: 'Legacy Slack',
        request: 'Slack',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['gmail', 'slack'],
        status: 'active',
        pauseReason: null,
        nextRuns: [],
        lastRun: null,
        kind: 'slack_digest',
        digest: {
          destinationService: 'slack',
          channelId: 'C_SL',
          channelName: 'ops-slack',
          sources: [{ service: 'gmail', label: 'Gmail' }],
          approvedAt: '2026-12-19T00:00:00.000Z',
        },
      },
      {
        id: 'sched-tr',
        convId: 'conv-tr',
        version: 1,
        name: 'Legacy Trello',
        request: 'Trello',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['trello', 'slack'],
        status: 'active',
        pauseReason: null,
        nextRuns: [],
        lastRun: null,
        kind: 'trello_digest',
      },
      {
        id: 'sched-nt',
        convId: 'conv-nt',
        version: 1,
        name: 'Legacy Notion',
        request: 'Notion',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['notion', 'slack'],
        status: 'active',
        pauseReason: null,
        nextRuns: [],
        lastRun: null,
        kind: 'notion_digest',
      },
      {
        id: 'sched-jr',
        convId: 'conv-jr',
        version: 1,
        name: 'Legacy Jira',
        request: 'Jira',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['myjira', 'slack'],
        status: 'active',
        pauseReason: null,
        nextRuns: [],
        lastRun: null,
        kind: 'myjira_digest',
      },
    ];

    vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({ schedules });
    vi.spyOn(apiClient, 'getScheduleRuns').mockResolvedValue({
      runs: [
        {
          id: 'run-g2-xss',
          scheduleId: 'sched-generic-1',
          trigger: 'scheduled',
          dueAt: '2026-12-18T01:00:00.000Z',
          createdAt: '2026-12-18T01:00:05.000Z',
          state: 'needs_attention',
          missedCount: 1,
          convId: null,
          planId: null,
          planStatus: null,
          error: 'Chưa xác định biên nhận từ đích gửi.',
          delivery: {
            externalId: 'unsafe-ext-9',
            permalink: 'javascript:alert(1)',
          },
          deliveryResolution: 'confirmed_sent',
          deliveryResolvedAt: '2026-12-18T02:00:00.000Z',
        },
      ],
    });

    render(<ScheduleSection user={user} navigate={vi.fn()} />);

    const v1Title = await screen.findByText('Bản tin V1 tổ chức');
    const v1Card = v1Title.closest('article')!;
    const v1Badge = within(v1Card).getByText('Tự gửi');
    expect(v1Badge).toHaveAttribute('data-schedule-kind', 'digest');
    expect(v1Badge).not.toHaveAttribute('data-schedule-kind', 'plan');

    // Saved V1 details visible
    expect(within(v1Card).getByText(new RegExp(OTHER_WS_ID))).toBeInTheDocument();
    expect(within(v1Card).getByText(/acme\/ati-core/)).toBeInTheDocument();
    expect(within(v1Card).getByText(/Frontend Sprint/)).toBeInTheDocument();
    expect(within(v1Card).getByText(/C_111/)).toBeInTheDocument();
    expect(within(v1Card).getByText(/Ưu tiên blocker release/)).toBeInTheDocument();
    expect(within(v1Card).getByText(/1700000001\.200/)).toBeInTheDocument();
    const safeLink = within(v1Card).getByRole('link', { name: /Xem bản tin/i });
    expect(safeLink).toHaveAttribute('href', 'https://slack.com/archives/C_111/p1700000001200');

    // Expand runs to verify dangerous permalink stripped & manual resolution distinguished from receipt
    fireEvent.click(within(v1Card).getByRole('button', { name: 'Xem 10 lượt gần nhất' }));
    await waitFor(() => {
      expect(within(v1Card).getByText(/unsafe-ext-9/)).toBeInTheDocument();
    });
    const allLinks = v1Card.querySelectorAll('a');
    for (const anchor of allLinks) {
      expect(anchor.getAttribute('href') ?? '').not.toMatch(/^javascript:/i);
    }
    expect(within(v1Card).getByTestId('delivery-manual-resolution')).toHaveTextContent(
      /Xác nhận thủ công: đã gửi/,
    );
    expect(within(v1Card).getAllByTestId('delivery-receipt').some((el) => el.textContent?.includes('unsafe-ext-9'))).toBe(true);

    // All 8 legacy digest kinds preserved cleanly
    for (const legacyKind of [
      'sheets_digest',
      'calendar_digest',
      'github_digest',
      'trello_digest',
      'notion_digest',
      'myjira_digest',
      'telegram_digest',
      'slack_digest',
    ]) {
      expect(document.querySelector(`[data-schedule-kind="${legacyKind}"]`)).toBeTruthy();
    }
    expect(screen.getByText(/Tự gửi Telegram · Ops TG/)).toBeInTheDocument();
    expect(screen.getByText(/Tự gửi Slack · #ops-slack/)).toBeInTheDocument();
  });

  it('fails closed on malformed V1 bindings without throwing in ScheduleMoment or ScheduleSection', async () => {
    const malformedSourceConfig = {
      ...makeGenericConfig(),
      sources: [{ pluginId: 'github', params: { repos: ['acme/ati'] } }],
    };
    const malformedDestConfig = {
      ...makeGenericConfig(),
      destination: { pluginId: 'slack', target: { channelId: 'C_111', channelName: 'bao-cao' } },
    };

    expect(useSchedulesHook.isGenericDigestConfigV1(malformedSourceConfig)).toBe(false);
    expect(useSchedulesHook.isGenericDigestConfigV1(malformedDestConfig)).toBe(false);
    expect(
      useSchedulesHook.extractGenericDigestSourceDisplay({ pluginId: 'github' } as any).account.identity,
    ).toBe('—');
    expect(
      useSchedulesHook.extractGenericDigestDestinationDisplay({ pluginId: 'slack' } as any).id,
    ).toBe('—');
    expect(
      useSchedulesHook.getGenericDigestEgressWarnings(malformedDestConfig as any),
    ).toEqual([]);

    const malformedMessage = makeProposalMessage(malformedDestConfig as any, { id: 'msg-malformed' });
    const { unmount } = render(<ScheduleMoment message={malformedMessage} convId="conv-1" />);
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
    expect(screen.getByRole('button', { name: 'Xác nhận và bật tự gửi' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/Mã băm cấu hình bản xem trước không hợp lệ/i);
    unmount();

    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({
      schedules: [
        {
          id: 'sched-malformed',
          convId: 'conv-m',
          version: 1,
          name: 'Lịch V1 lỗi cấu trúc',
          request: 'Tổng hợp',
          recurrence: { type: 'daily', time: '08:00' },
          services: ['github', 'slack'],
          status: 'active',
          pauseReason: null,
          nextRuns: [],
          lastRun: null,
          kind: 'digest',
          approvalMode: 'auto_digest',
          digestConfig: malformedSourceConfig as any,
          digest: { config: malformedSourceConfig as any, approvedAt: NEXT_RUN_1 },
        },
      ],
    });
    render(<ScheduleSection user={user} navigate={vi.fn()} />);
    expect(await screen.findByText('Lịch V1 lỗi cấu trúc')).toBeInTheDocument();
  });

  it('renders finite numeric destination IDs and rejects NaN/Infinity', () => {
    const configNum1 = makeGenericConfig({
      configHash: HASH_A,
      destination: {
        pluginId: 'telegram',
        binding: {
          pluginId: 'telegram',
          bindingKey: 'native:telegram',
          credentialId: 'cred-tg-1',
          identityVersion: 1,
          metadata: { workspaceMode: 'organization', workspaceId: ORG_WS_ID },
        },
        target: { chatTitle: 'Ops Team', chatId: -1001234567890 },
      },
    });
    const configNum2 = makeGenericConfig({
      configHash: HASH_B,
      destination: {
        pluginId: 'telegram',
        binding: {
          pluginId: 'telegram',
          bindingKey: 'native:telegram',
          credentialId: 'cred-tg-2',
          identityVersion: 1,
          metadata: { workspaceMode: 'organization', workspaceId: ORG_WS_ID },
        },
        target: { chatTitle: 'Ops Team', chatId: -1009876543210 },
      },
    });

    const { rerender } = render(
      <ScheduleMoment message={makeProposalMessage(configNum1, { id: 'msg-tg-1' })} convId="conv-1" />,
    );
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
    expect(screen.getByTestId('generic-digest-destination')).toHaveTextContent('ID: -1001234567890');

    rerender(
      <ScheduleMoment message={makeProposalMessage(configNum2, { id: 'msg-tg-2' })} convId="conv-1" />,
    );
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
    expect(screen.getByTestId('generic-digest-destination')).toHaveTextContent('ID: -1009876543210');

    const badNum = useSchedulesHook.extractGenericDigestDestinationDisplay({
      pluginId: 'telegram',
      binding: {
        pluginId: 'telegram',
        bindingKey: 'native:telegram',
        credentialId: 'cred-tg-3',
        identityVersion: 1,
      },
      target: { chatTitle: 'Bad', chatId: Number.NaN, targetId: Number.POSITIVE_INFINITY },
    });
    expect(badNum.id).toBe('—');
  });

  it('preserves benign sk-prefixed words while redacting embedded ghp_, sk-, and Bearer secret substrings', () => {
    const config = makeGenericConfig({
      sources: [
        {
          pluginId: 'trello',
          binding: {
            pluginId: 'trello',
            bindingKey: 'native:trello',
            credentialId: 'cred-trello-1',
            identityVersion: 1,
            metadata: { username: 'dev', workspaceMode: 'organization', workspaceId: ORG_WS_ID },
          },
          params: {
            boards: ['skeleton-backlog', 'skill-tracker', 'sketch-board'],
            noteWithGh: 'https://api.github.com?auth=ghp_1234567890abcdef',
            noteWithSk: 'prefix sk-proj_1234567890abcdef suffix',
            noteWithUpperSk: 'SK-1234567890abcdef',
            noteWithSkUnderscore: 'sk_live_1234567890abcdef',
            noteWithUpperGh: 'GHP_1234567890abcdef',
            noteWithGhUnderscore: 'ghp_abc_1234567890',
            noteWithSlackUnderscore: 'xoxb-123_abc456789',
            noteWithPrefixedSk: 'token_sk-1234567890abcdef',
            noteWithPrefixedGh: 'auth_ghp_1234567890abcdef',
            headerSample: 'Authorization: Bearer secret-xyz-12345',
            jwtHeaderSample: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9',
            benignTaskWord: 'task-1234567890abcdef',
          },
        },
      ],
    });

    render(<ScheduleMoment message={makeProposalMessage(config, { id: 'msg-redact' })} convId="conv-1" />);
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);

    const preview = screen.getByTestId('generic-digest-v1-preview');
    expect(preview).toHaveTextContent('skeleton-backlog');
    expect(preview).toHaveTextContent('skill-tracker');
    expect(preview).toHaveTextContent('sketch-board');
    expect(preview).toHaveTextContent('task-1234567890abcdef');
    expect(preview).toHaveTextContent('noteWithPrefixedSk: [đã ẩn]');
    expect(preview).toHaveTextContent('noteWithPrefixedGh: [đã ẩn]');
    expect(preview).toHaveTextContent('headerSample: [đã ẩn]');
    expect(preview).toHaveTextContent('jwtHeaderSample: [đã ẩn]');
    expect(preview).toHaveTextContent('noteWithUpperSk: [đã ẩn]');
    expect(preview).toHaveTextContent('noteWithSkUnderscore: [đã ẩn]');
    expect(preview).toHaveTextContent('noteWithUpperGh: [đã ẩn]');
    expect(preview).toHaveTextContent('noteWithGhUnderscore: [đã ẩn]');
    expect(preview).toHaveTextContent('noteWithSlackUnderscore: [đã ẩn]');
    for (const secret of [
      'ghp_1234567890abcdef',
      'sk-proj_1234567890abcdef',
      'SK-1234567890abcdef',
      'sk_live_1234567890abcdef',
      'GHP_1234567890abcdef',
      'ghp_abc_1234567890',
      'xoxb-123_abc456789',
      'token_sk-1234567890abcdef',
      'auth_ghp_1234567890abcdef',
      'secret-xyz-12345',
      'eyJhbGciOiJIUzI1NiJ9',
    ]) {
      expect(preview.textContent).not.toContain(secret);
    }
  });

  it('renders V1 generic digest reauthorize banner copy (never Google Sheets v2) and fails closed when disabled', () => {
    const reauthEnabled = makeProposalMessage(makeGenericConfig(), { id: 'msg-reauth-1' });
    (reauthEnabled.metadata as any).reauthorize = true;

    const { rerender } = render(<ScheduleMoment message={reauthEnabled} convId="conv-1" />);
    const banner = screen.getByTestId('reauthorize-proposal-banner');
    expect(banner).toHaveTextContent(/lịch bản tin tổng hợp \(v1\)/i);
    expect(banner).not.toHaveTextContent(/Google Sheets \(v2\)/i);
    expect(banner).toHaveTextContent(/nguồn đọc.*ID đích ghim/i);

    const reauthDisabled = makeProposalMessage(makeGenericConfig(), {
      id: 'msg-reauth-2',
      canAutoDigest: false,
      disabledReason: 'Kết nối nguồn đã hết hạn.',
    });
    (reauthDisabled.metadata as any).reauthorize = true;

    rerender(<ScheduleMoment message={reauthDisabled} convId="conv-1" />);
    const disabledBanner = screen.getByTestId('reauthorize-proposal-banner');
    expect(disabledBanner).toHaveTextContent(/lịch bản tin tổng hợp \(v1\)/i);
    expect(disabledBanner).not.toHaveTextContent(/Google Sheets \(v2\)/i);
    expect(disabledBanner).toHaveTextContent(/Chưa thể cấp quyền lại tự gửi/i);
    expect(screen.getByRole('button', { name: 'Xác nhận và bật tự gửi' })).toBeDisabled();
  });

  it('recovers from reviewedHash === null on the same message.id only after explicit user review', async () => {
    const confirmSpy = vi.spyOn(apiClient, 'confirmSchedule').mockResolvedValue({
      schedule: {
        id: 'sched-v1-recovered',
        convId: 'conv-1',
        version: 1,
        name: 'Bản tin',
        request: 'Tổng hợp',
        recurrence: { type: 'daily', time: '08:00' },
        services: ['github', 'trello', 'slack'],
        status: 'active',
        pauseReason: null,
        nextRuns: [NEXT_RUN_1],
        lastRun: null,
        kind: 'digest',
        approvalMode: 'auto_digest',
      },
    });

    const initialDisabled = makeProposalMessage(makeGenericConfig(), {
      id: 'msg-same-id',
      canAutoDigest: false,
      disabledReason: 'Đang chờ làm mới phạm vi.',
    });
    const { rerender } = render(<ScheduleMoment message={initialDisabled} convId="conv-1" />);
    expect(document.getElementById('schedule-mode-auto-digest')).toBeDisabled();

    // Same message.id later receives a valid HASH_A candidate
    const updatedValid = makeProposalMessage(makeGenericConfig({ configHash: HASH_A }), {
      id: 'msg-same-id',
      canAutoDigest: true,
    });
    rerender(<ScheduleMoment message={updatedValid} convId="conv-1" />);
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);

    const approveBtn = screen.getByRole('button', { name: 'Xác nhận và bật tự gửi' });
    expect(approveBtn).toBeDisabled();
    const reviewBtn = screen.getByRole('button', { name: /Tôi đã xem bản xem trước mới/i });
    expect(reviewBtn).toBeInTheDocument();

    fireEvent.click(approveBtn);
    expect(confirmSpy).not.toHaveBeenCalled();

    fireEvent.click(reviewBtn);
    expect(approveBtn).not.toBeDisabled();

    fireEvent.click(approveBtn);
    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith('conv-1', 'msg-same-id', {
        approvalMode: 'auto_digest',
        expectedConfigHash: HASH_A,
      });
    });
  });

  it('aligns isGenericDigestConfigV1 with tool-schemas and fails closed in ScheduleMoment and ScheduleSection', async () => {
    const base = makeGenericConfig();
    expect(useSchedulesHook.isGenericDigestConfigV1(base)).toBe(true);

    const badCases: Array<[string, Record<string, unknown>]> = [
      ['organization with null workspaceId', { ...base, workspaceMode: 'organization', workspaceId: null }],
      ['organization with non-UUID workspaceId', { ...base, workspaceMode: 'organization', workspaceId: 'not-a-uuid' }],
      ['personal with non-null workspaceId', { ...base, workspaceMode: 'personal', workspaceId: ORG_WS_ID }],
      ['empty sources array', { ...base, sources: [] }],
      ['non-string focus', { ...base, focus: { nested: 'boom' } }],
      ['short bad configHash', { ...base, configHash: 'not-a-hash' }],
      ['uppercase configHash', { ...base, configHash: 'A'.repeat(64) }],
      [
        'binding pluginId mismatch',
        {
          ...base,
          sources: [
            {
              ...base.sources[0],
              binding: { ...base.sources[0].binding, pluginId: 'trello' },
            },
          ],
        },
      ],
      [
        'ext: bindingKey',
        {
          ...base,
          sources: [
            {
              ...base.sources[0],
              binding: { ...base.sources[0].binding, bindingKey: 'ext:github' },
            },
          ],
        },
      ],
      [
        'connectorId present on binding',
        {
          ...base,
          sources: [
            {
              ...base.sources[0],
              binding: { ...base.sources[0].binding, connectorId: 'conn-1' },
            },
          ],
        },
      ],
      [
        'identityVersion 0',
        {
          ...base,
          sources: [
            {
              ...base.sources[0],
              binding: { ...base.sources[0].binding, identityVersion: 0 },
            },
          ],
        },
      ],
      [
        'missing credentialId',
        {
          ...base,
          sources: [
            {
              ...base.sources[0],
              binding: (() => {
                const { credentialId: _omit, ...rest } = base.sources[0].binding;
                return rest;
              })(),
            },
          ],
        },
      ],
      [
        'external pluginId',
        {
          ...base,
          sources: [
            {
              ...base.sources[0],
              pluginId: 'ext:custom',
              binding: { ...base.sources[0].binding, pluginId: 'ext:custom', bindingKey: 'native:ext:custom' },
            },
          ],
        },
      ],
    ];

    for (const [label, invalidConfig] of badCases) {
      expect(useSchedulesHook.isGenericDigestConfigV1(invalidConfig), label).toBe(false);
    }

    const nonStringFocusConfig = { ...base, focus: { nested: 'boom' } } as any;
    const { unmount } = render(
      <ScheduleMoment message={makeProposalMessage(nonStringFocusConfig, { id: 'msg-bad-focus' })} convId="conv-1" />,
    );
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
    expect(screen.queryByTestId('generic-digest-v1-preview')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Xác nhận và bật tự gửi' })).toBeDisabled();
    unmount();

    const badHashConfig = { ...base, configHash: 'A'.repeat(64) } as any;
    const mismatchedTopConfig = makeGenericConfig({ configHash: HASH_B });
    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({
      schedules: [
        {
          id: 'sched-bad-hash',
          convId: 'conv-bh',
          version: 1,
          name: 'Lịch hash viết hoa',
          request: 'Tổng hợp',
          recurrence: { type: 'daily', time: '08:00' },
          services: ['github', 'slack'],
          status: 'active',
          pauseReason: null,
          nextRuns: [],
          lastRun: null,
          kind: 'digest',
          approvalMode: 'auto_digest',
          digestConfig: base,
          digest: { config: badHashConfig, approvedAt: NEXT_RUN_1 },
        },
        {
          id: 'sched-mismatch-hash',
          convId: 'conv-mm',
          version: 1,
          name: 'Lịch lệch hash',
          request: 'Tổng hợp',
          recurrence: { type: 'daily', time: '08:00' },
          services: ['github', 'slack'],
          status: 'active',
          pauseReason: null,
          nextRuns: [],
          lastRun: null,
          kind: 'digest',
          approvalMode: 'auto_digest',
          digestConfig: mismatchedTopConfig,
          digest: { config: base, approvedAt: NEXT_RUN_1 },
        },
        {
          id: 'sched-bad-focus',
          convId: 'conv-bf',
          version: 1,
          name: 'Lịch focus sai kiểu',
          request: 'Tổng hợp',
          recurrence: { type: 'daily', time: '08:00' },
          services: ['github', 'slack'],
          status: 'active',
          pauseReason: null,
          nextRuns: [],
          lastRun: null,
          kind: 'digest',
          approvalMode: 'auto_digest',
          digestConfig: nonStringFocusConfig,
          digest: { config: nonStringFocusConfig, approvedAt: NEXT_RUN_1 },
        },
      ],
    });

    render(<ScheduleSection user={user} navigate={vi.fn()} />);
    for (const title of ['Lịch hash viết hoa', 'Lịch lệch hash', 'Lịch focus sai kiểu']) {
      const card = (await screen.findByText(title)).closest('article')!;
      expect(within(card).queryByTestId('generic-digest-history-summary')).not.toBeInTheDocument();
      expect(within(card).getByText('Gửi định kỳ theo phạm vi đã xác nhận')).toBeInTheDocument();
    }
  });

  it('usesSchedulerTimeZoneAcrossPreviewAndHistory', async () => {
    const config = makeGenericConfig();

    // 1. UTC preview: daily 08:00 + 2026-12-25T08:00:00Z renders 08:00 UTC in BOTH general recap and V1 detail block without Vietnam or double labels
    const utcMessage = makeProposalMessage(config, { id: 'msg-tz-utc' });
    utcMessage.metadata!.timeZone = 'UTC';
    utcMessage.metadata!.nextRuns = ['2026-12-25T08:00:00Z'];
    const { unmount: unmountUtc } = render(
      <ScheduleMoment message={utcMessage} convId="conv-utc" navigate={vi.fn()} onEdit={vi.fn()} />,
    );
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);

    const utcPreview = screen.getByTestId('generic-digest-v1-preview');
    expect(screen.getAllByText('Hằng ngày, 08:00, UTC')).toHaveLength(2);
    expect(screen.getAllByText('08:00 thứ Sáu 25/12, UTC')).toHaveLength(2);
    expect(utcPreview).toHaveTextContent('Hằng ngày, 08:00, UTC');
    expect(utcPreview).toHaveTextContent('08:00 thứ Sáu 25/12, UTC');
    expect(document.body.textContent).not.toContain('giờ Việt Nam');
    expect(document.body.textContent).not.toContain('Asia/Ho_Chi_Minh');
    expect(document.body.textContent).not.toContain('15:00');
    expect(document.body.textContent).not.toContain('UTC (UTC)');
    unmountUtc();

    // 2. Default Vietnam (legacy omitted timeZone): 2026-12-25T01:00:00Z -> 08:00 thứ Sáu 25/12 + giờ Việt Nam
    const legacyVnMessage = makeProposalMessage(config, { id: 'msg-tz-legacy-vn' });
    legacyVnMessage.metadata!.nextRuns = ['2026-12-25T01:00:00Z'];
    const { unmount: unmountVn } = render(
      <ScheduleMoment message={legacyVnMessage} convId="conv-vn" navigate={vi.fn()} onEdit={vi.fn()} />,
    );
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
    expect(screen.getByText('Hằng ngày, 08:00, giờ Việt Nam')).toBeInTheDocument();
    expect(screen.getByText('Hằng ngày, 08:00, giờ Việt Nam (Asia/Ho_Chi_Minh)')).toBeInTheDocument();
    expect(screen.getAllByText('08:00 thứ Sáu 25/12')).toHaveLength(2);
    unmountVn();

    // 3. once + weekly + DST transition in America/New_York (spring-forward: 13:00Z EST & 12:00Z EDT both -> 08:00)
    const nyOnceMessage = makeProposalMessage(config, { id: 'msg-tz-ny-once' });
    nyOnceMessage.metadata!.timeZone = 'America/New_York';
    nyOnceMessage.metadata!.proposal!.recurrence = { type: 'once', date: '2026-03-08', time: '08:00' };
    nyOnceMessage.metadata!.nextRuns = ['2026-03-08T12:00:00Z'];
    const { unmount: unmountNyOnce } = render(
      <ScheduleMoment message={nyOnceMessage} convId="conv-ny-1" navigate={vi.fn()} onEdit={vi.fn()} />,
    );
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
    expect(screen.getAllByText('Một lần, Chủ nhật 08/03/2026, 08:00, America/New_York')).toHaveLength(2);
    expect(screen.getAllByText('08:00 Chủ nhật 08/03, America/New_York')).toHaveLength(2);
    expect(document.body.textContent).not.toContain('giờ Việt Nam');
    expect(document.body.textContent).not.toContain('America/New_York (America/New_York)');
    unmountNyOnce();

    const nyDstWeeklyMessage = makeProposalMessage(config, { id: 'msg-tz-ny-dst' });
    nyDstWeeklyMessage.metadata!.timeZone = 'America/New_York';
    nyDstWeeklyMessage.metadata!.proposal!.recurrence = { type: 'weekly', days: [6, 7], time: '08:00' };
    nyDstWeeklyMessage.metadata!.nextRuns = ['2026-03-07T13:00:00Z', '2026-03-08T12:00:00Z'];
    const { unmount: unmountNyDst } = render(
      <ScheduleMoment message={nyDstWeeklyMessage} convId="conv-ny-2" navigate={vi.fn()} onEdit={vi.fn()} />,
    );
    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
    expect(screen.getAllByText('Thứ Bảy, Chủ nhật, 08:00, America/New_York')).toHaveLength(2);
    expect(screen.getAllByText('08:00 thứ Bảy 07/03, America/New_York')).toHaveLength(2);
    expect(screen.getAllByText('08:00 Chủ nhật 08/03, America/New_York')).toHaveLength(2);
    expect(document.body.textContent).not.toContain('07:00');
    expect(document.body.textContent).not.toContain('09:00');
    unmountNyDst();

    // 4. Confirmed ScheduleMoment and History ScheduleSection + RunLink render UTC schedule consistently
    const utcSchedule: ScheduleView = {
      id: 'sched-utc-1',
      convId: 'conv-utc-1',
      version: 1,
      name: 'Bản tin UTC',
      request: 'Tổng hợp GitHub và Trello lúc 08:00 UTC',
      recurrence: { type: 'daily', time: '08:00' },
      timeZone: 'UTC',
      services: ['github', 'trello', 'slack'],
      status: 'active',
      pauseReason: null,
      nextRuns: ['2026-12-25T08:00:00Z'],
      kind: 'digest',
      approvalMode: 'auto_digest',
      digestConfig: config,
      digest: { config, approvedAt: '2026-12-24T08:00:00Z' },
      lastRun: {
        id: 'run-utc-last',
        scheduleId: 'sched-utc-1',
        trigger: 'scheduled',
        dueAt: '2026-12-24T08:00:00Z',
        createdAt: '2026-12-24T08:00:05Z',
        state: 'digest_sent',
        missedCount: 1,
        convId: null,
        planId: null,
        planStatus: null,
        error: null,
        delivery: { externalId: 'ts-utc-1' },
      },
    };

    const confirmedStateMessage: ChatMessage = {
      id: 'msg-confirmed-utc',
      role: 'assistant',
      content: '',
      metadata: { type: 'schedule_state', schedule: utcSchedule },
    };
    const { unmount: unmountConfirmed } = render(
      <ScheduleMoment message={confirmedStateMessage} convId="conv-utc-1" navigate={vi.fn()} onEdit={vi.fn()} />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Đang bật · lần chạy tới 08:00 thứ Sáu 25/12, UTC');
    expect(screen.getByText('Hằng ngày, 08:00, UTC')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('giờ Việt Nam');
    unmountConfirmed();

    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({ schedules: [utcSchedule] });
    vi.spyOn(apiClient, 'getScheduleRuns').mockResolvedValue({
      runs: [
        {
          id: 'run-utc-resolved',
          scheduleId: 'sched-utc-1',
          trigger: 'scheduled',
          dueAt: '2026-12-23T08:00:00Z',
          createdAt: '2026-12-23T08:00:05Z',
          state: 'needs_attention',
          missedCount: 1,
          convId: null,
          planId: null,
          planStatus: null,
          error: 'Chưa xác định biên nhận.',
          deliveryResolution: 'confirmed_sent',
          deliveryResolvedAt: '2026-12-23T09:15:00Z',
        },
      ],
    });

    render(<ScheduleSection user={user} navigate={vi.fn()} />);
    const card = (await screen.findByText('Bản tin UTC')).closest('article')!;
    expect(within(card).getByText('Hằng ngày, 08:00, UTC')).toBeInTheDocument();
    expect(within(card).getByText('Đang bật · lần chạy tới 08:00 thứ Sáu 25/12, UTC')).toBeInTheDocument();
    expect(within(card).getByText(/08:00 thứ Năm 24\/12, UTC/)).toBeInTheDocument();

    fireEvent.click(within(card).getByRole('button', { name: 'Xem 10 lượt gần nhất' }));
    await waitFor(() => {
      expect(within(card).getByText(/08:00 thứ Tư 23\/12, UTC/)).toBeInTheDocument();
    });
    const manualResolution = within(card).getByTestId('delivery-manual-resolution');
    expect(manualResolution).toHaveTextContent('Xác nhận thủ công: đã gửi (09:15 thứ Tư 23/12, UTC)');
    expect(manualResolution.textContent).not.toContain('16:15');
    expect(card.textContent).not.toContain('giờ Việt Nam');
    expect(card.textContent).not.toContain('15:00');
  });

  it('rendersTwoReadsAndOneDelivery', async () => {
    const assertTwoReadsAndOneDelivery = (
      container: HTMLElement,
      expectedDestinationLabel: 'Slack' | 'Telegram',
    ) => {
      const canvas = within(container).getByTestId('workflow-flow-canvas');

      const githubBtn = within(canvas).getByRole('button', { name: /GitHub/i });
      const trelloBtn = within(canvas).getByRole('button', { name: /Trello/i });
      const destBtn = within(canvas).getByRole('button', {
        name: new RegExp(expectedDestinationLabel, 'i'),
      });

      expect(githubBtn).toHaveTextContent('Đọc nguồn định kỳ');
      expect(githubBtn).not.toHaveTextContent('Gửi báo cáo');

      expect(trelloBtn).toHaveTextContent('Đọc nguồn định kỳ');
      expect(trelloBtn).not.toHaveTextContent('Gửi báo cáo');

      expect(destBtn).toHaveTextContent('Gửi báo cáo');
      expect(destBtn).not.toHaveTextContent('Đọc nguồn định kỳ');

      expect(githubBtn).toHaveAccessibleName(/GitHub.*Đọc nguồn định kỳ/i);
      expect(trelloBtn).toHaveAccessibleName(/Trello.*Đọc nguồn định kỳ/i);
      expect(destBtn).toHaveAccessibleName(new RegExp(`${expectedDestinationLabel}.*Gửi báo cáo`, 'i'));

      expect(canvas).not.toHaveAttribute('data-router-node', 'true');
      expect(within(canvas).queryByTestId('workflow-router-node')).toBeNull();

      const buttons = within(canvas).getAllByRole('button');
      expect(buttons.filter((b) => b.textContent?.includes('Đọc nguồn định kỳ'))).toHaveLength(2);
      expect(buttons.filter((b) => b.textContent?.includes('Gửi báo cáo'))).toHaveLength(1);
    };

    const slackConfig = makeGenericConfig({ configHash: HASH_A });
    const telegramConfig = makeGenericConfig({
      configHash: HASH_B,
      destination: {
        pluginId: 'telegram',
        binding: {
          pluginId: 'telegram',
          bindingKey: 'native:telegram',
          credentialId: 'cred-tg-11112222',
          identityVersion: 1,
          metadata: { workspaceMode: 'organization', workspaceId: ORG_WS_ID },
        },
        target: { chatId: -1001234567890, chatTitle: 'Ops Team' },
      },
    });

    const scenarios: Array<{
      label: string;
      config: GenericDigestConfigV1;
      services: string[];
      destinationLabel: 'Slack' | 'Telegram';
    }> = [
      {
        label: 'GitHub + Trello -> Slack (default services order)',
        config: slackConfig,
        services: ['github', 'trello', 'slack'],
        destinationLabel: 'Slack',
      },
      {
        label: 'GitHub + Trello -> Slack (reversed services order)',
        config: slackConfig,
        services: ['slack', 'trello', 'github'],
        destinationLabel: 'Slack',
      },
      {
        label: 'GitHub + Trello -> Telegram (reversed services order)',
        config: telegramConfig,
        services: ['telegram', 'trello', 'github'],
        destinationLabel: 'Telegram',
      },
    ];

    for (let idx = 0; idx < scenarios.length; idx++) {
      vi.restoreAllMocks();
      const scenario = scenarios[idx];
      const savedSchedule: ScheduleView = {
        id: `sched-roles-${idx}`,
        convId: `conv-roles-${idx}`,
        version: 1,
        name: `Bản tin vai trò ${idx}`,
        request: 'Tổng hợp GitHub và Trello',
        recurrence: { type: 'daily', time: '08:00' },
        timeZone: 'Asia/Ho_Chi_Minh',
        services: scenario.services,
        status: 'active',
        pauseReason: null,
        nextRuns: [NEXT_RUN_1],
        lastRun: null,
        kind: 'digest',
        approvalMode: 'auto_digest',
        digestConfig: scenario.config,
        digest: { config: scenario.config, approvedAt: NEXT_RUN_1 },
      };

      const confirmSpy = vi.spyOn(apiClient, 'confirmSchedule').mockResolvedValue({
        schedule: savedSchedule,
      });

      // 1. Preview in ScheduleMoment
      const proposalMsg = makeProposalMessage(scenario.config, {
        id: `msg-roles-${idx}`,
        services: scenario.services,
      });
      const { container: previewContainer, unmount: unmountPreview } = render(
        <ScheduleMoment message={proposalMsg} convId={`conv-roles-${idx}`} navigate={vi.fn()} onEdit={vi.fn()} />,
      );
      assertTwoReadsAndOneDelivery(previewContainer, scenario.destinationLabel);

      // Switch to auto_digest and confirm
      fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
      assertTwoReadsAndOneDelivery(previewContainer, scenario.destinationLabel);

      fireEvent.click(screen.getByRole('button', { name: 'Xác nhận và bật tự gửi' }));
      await waitFor(() => {
        expect(confirmSpy).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('status')).toHaveTextContent(/Đang bật/);
      });

      // 2. Confirmed view in ScheduleMoment
      assertTwoReadsAndOneDelivery(previewContainer, scenario.destinationLabel);
      unmountPreview();

      // 3. History view in ScheduleSection
      vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
      vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({ schedules: [savedSchedule] });
      const { unmount: unmountHistory } = render(<ScheduleSection user={user} navigate={vi.fn()} />);
      const historyCard = (await screen.findByText(savedSchedule.name)).closest('article') as HTMLElement;
      assertTwoReadsAndOneDelivery(historyCard, scenario.destinationLabel);
      unmountHistory();
    }

    // Direct helper check
    expect(useSchedulesHook.getDigestScheduleFlow(slackConfig)).toEqual({
      sources: ['github', 'trello'],
      destination: 'slack',
    });
    expect(useSchedulesHook.getDigestScheduleFlow(telegramConfig)).toEqual({
      sources: ['github', 'trello'],
      destination: 'telegram',
    });
    expect(useSchedulesHook.getDigestScheduleFlow({ invalid: true } as any)).toBeNull();
  });

  it('hides untrusted V1 WorkflowFlowCanvas and asks user to reload when config hashes mismatch in preview, confirmed Cockpit, and History', async () => {
    const configA = makeGenericConfig({ configHash: HASH_A });
    const configB = makeGenericConfig({ configHash: HASH_B });
    const tamperedSameHash = makeGenericConfig({
      configHash: HASH_A,
      focus: 'Khác nội dung dù cùng hash',
    });

    // Helper coverage: consistent, single-copy, mismatched hash, tampered same-hash, invalid, missing, non-v1
    expect(
      useSchedulesHook.resolveTrustedGenericDigestConfig({
        kind: 'digest',
        digestConfig: configA,
        digest: { config: configA, approvedAt: NEXT_RUN_1 },
      }),
    ).toMatchObject({ status: 'valid', config: { configHash: HASH_A } });
    expect(
      useSchedulesHook.resolveTrustedGenericDigestConfig({
        kind: 'digest',
        digestConfig: configA,
        digest: null,
      }),
    ).toMatchObject({ status: 'valid', config: { configHash: HASH_A } });
    expect(
      useSchedulesHook.resolveTrustedGenericDigestConfig({
        kind: 'digest',
        digestConfig: configB,
        digest: { config: configA, approvedAt: NEXT_RUN_1 },
      }),
    ).toEqual({ status: 'untrusted', reason: 'hash_mismatch' });
    expect(
      useSchedulesHook.resolveTrustedGenericDigestConfig({
        kind: 'digest',
        digestConfig: tamperedSameHash,
        digest: { config: configA, approvedAt: NEXT_RUN_1 },
      }),
    ).toEqual({ status: 'untrusted', reason: 'hash_mismatch' });
    expect(
      useSchedulesHook.resolveTrustedGenericDigestConfig({
        kind: 'digest',
        digestConfig: configA,
        digest: { config: { ...configA, configHash: 'A'.repeat(64) } as any, approvedAt: NEXT_RUN_1 },
      }),
    ).toEqual({ status: 'untrusted', reason: 'invalid' });
    expect(
      useSchedulesHook.resolveTrustedGenericDigestConfig({
        kind: 'plan',
        digestConfig: null,
        digest: null,
      }),
    ).toEqual({ status: 'not_v1' });

    // 1. Preview: candidate.configHash !== candidate.config.configHash
    const mismatchedPreviewMsg = makeProposalMessage(configA, {
      id: 'msg-preview-mismatch',
      services: ['slack', 'trello', 'github'],
    });
    (mismatchedPreviewMsg.metadata!.digestCandidate as any).configHash = HASH_B;

    const { unmount: unmountPreview } = render(
      <ScheduleMoment message={mismatchedPreviewMsg} convId="conv-mm-preview" navigate={vi.fn()} onEdit={vi.fn()} />,
    );
    expect(screen.queryByTestId('workflow-flow-canvas')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(/tải lại/i);
    const autoDigestRadioLabel = document
      .getElementById('schedule-mode-auto-digest')!
      .closest('label') as HTMLElement;
    expect(autoDigestRadioLabel).not.toHaveTextContent('#bao-cao');
    expect(autoDigestRadioLabel).not.toHaveTextContent('C_111');
    expect(autoDigestRadioLabel).not.toHaveTextContent(/2 nguồn\s*→/);

    fireEvent.click(document.getElementById('schedule-mode-auto-digest') as HTMLInputElement);
    expect(screen.queryByTestId('workflow-flow-canvas')).toBeNull();
    expect(screen.queryByTestId('generic-digest-v1-preview')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(/tải lại/i);
    expect(screen.getByRole('button', { name: 'Xác nhận và bật tự gửi' })).toBeDisabled();
    unmountPreview();

    // 2. Confirmed Cockpit (schedule_state): schedule.digest.config hash !== schedule.digestConfig hash
    const mismatchedSavedSchedule: ScheduleView = {
      id: 'sched-mm-cockpit',
      convId: 'conv-mm-cockpit',
      version: 1,
      name: 'Lịch V1 lệch hash Cockpit',
      request: 'Tổng hợp',
      recurrence: { type: 'daily', time: '08:00' },
      services: ['slack', 'trello', 'github'],
      status: 'active',
      pauseReason: null,
      nextRuns: [NEXT_RUN_1],
      lastRun: null,
      kind: 'digest',
      approvalMode: 'auto_digest',
      digestConfig: configB,
      digest: { config: configA, approvedAt: NEXT_RUN_1 },
    };
    const confirmedMismatchMsg: ChatMessage = {
      id: 'msg-confirmed-mm',
      role: 'assistant',
      content: '',
      metadata: { type: 'schedule_state', schedule: mismatchedSavedSchedule },
    };
    const { unmount: unmountConfirmed } = render(
      <ScheduleMoment message={confirmedMismatchMsg} convId="conv-mm-cockpit" navigate={vi.fn()} onEdit={vi.fn()} />,
    );
    expect(screen.queryByTestId('workflow-flow-canvas')).toBeNull();
    expect(screen.queryByTestId('generic-digest-confirmed-summary')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(/tải lại/i);
    unmountConfirmed();

    // 3. History (ScheduleSection): schedule.digest.config hash !== schedule.digestConfig hash
    vi.spyOn(useSchedulesHook, 'useSchedulesEnabled').mockReturnValue(true);
    vi.spyOn(apiClient, 'getSchedules').mockResolvedValue({
      schedules: [{ ...mismatchedSavedSchedule, id: 'sched-mm-history', name: 'Lịch V1 lệch hash History' }],
    });
    render(<ScheduleSection user={user} navigate={vi.fn()} />);
    const historyCard = (await screen.findByText('Lịch V1 lệch hash History')).closest('article') as HTMLElement;
    expect(within(historyCard).queryByTestId('workflow-flow-canvas')).toBeNull();
    expect(within(historyCard).queryByTestId('generic-digest-history-summary')).toBeNull();
    expect(within(historyCard).getByRole('alert')).toHaveTextContent(/tải lại/i);
  });
});
