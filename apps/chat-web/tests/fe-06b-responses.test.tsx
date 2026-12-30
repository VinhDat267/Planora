/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { Cockpit } from '../src/components/Cockpit';
import { useChatStore } from '../src/store/chat-store';
import { handleSSEEvent, resetSSEState } from '../src/hooks/use-sse';
import { loadConversationHistory } from '../src/hooks/use-conversation-history';
import { apiClient } from '../src/services/api-client';
import { refreshExecutionSnapshot } from '../src/services/execution-snapshot';
import type { ExecutionSnapshot, User } from '../src/types';

vi.mock('../src/services/api-client', () => ({ apiClient: {
  getRuntime: async () => ({ runtimeMode: 'sandbox' }),
  getConversations: async () => ({ conversations: [] }),
  getConversation: vi.fn(), getActivePlan: vi.fn().mockResolvedValue(null), getLatestExecutionSnapshot: vi.fn().mockResolvedValue(null),
  startTrelloConnection: vi.fn(),
  startGitHubConnection: vi.fn(),
  startNativeOAuth: vi.fn(),
} }));
const prompt = 'Tạo page Notion và issue Jira rồi báo lên Slack #ati-test';
const services = [
  { id: 'notion', name: 'Notion', configured: false, connected: false, connectionStatus: 'unconfigured' as const },
  { id: 'jira', name: 'Jira', configured: false, connected: false, connectionStatus: 'unconfigured' as const },
  { id: 'slack', name: 'Slack', configured: true, connected: false, connectionStatus: 'unchecked' as const },
];
const user = (role: 'admin' | 'member') => ({ id: role, email: `${role}@example.test`, role } as User);
function view(role: 'admin' | 'member' = 'admin') {
  const navigate = vi.fn(), send = vi.fn();
  const rendered = render(<Cockpit user={user(role)} navigate={navigate} services={services} servicesLoading={false} servicesError={null}
    onSendMessage={send} onNewConversation={() => {}} onSelectConversation={() => {}} onSettings={() => {}}
    onApprove={() => {}} onCancel={() => {}} recovery={null} />);
  return { ...rendered, navigate, send };
}
function refusal(unavailableServices?: Array<{ id: string; name: string }>) {
  const store = useChatStore.getState(); store.setConversationId('A');
  store.addMessage({ id: 'u', role: 'user', content: prompt });
  handleSSEEvent('refusal', JSON.stringify({ reason: 'Chưa được kết nối hoặc chưa có tài nguyên được phép.', suggestion: 'Nhờ quản trị viên kết nối dịch vụ.', unavailableServices }), undefined, 'A');
}
beforeEach(() => {
  useChatStore.getState().reset(); resetSSEState();
  vi.mocked(apiClient.getActivePlan).mockResolvedValue(null);
  vi.mocked(apiClient.getLatestExecutionSnapshot).mockResolvedValue(null);
});
afterEach(() => { cleanup(); useChatStore.getState().reset(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('SSE refusal retains server metadata for service-specific admin navigation', async () => {
  refusal([{ id: 'notion', name: 'Notion' }]); const { navigate } = view();
  const link = await screen.findByRole('link', { name: 'Kết nối Notion' });
  expect(link).toHaveAttribute('href', '/settings#notion'); fireEvent.click(link); expect(navigate).toHaveBeenCalledWith('/settings#notion');
  expect(screen.getByText('Chưa có gì được ghi lên công cụ nào.')).toBeInTheDocument();
  const list = screen.getByLabelText('Trạng thái các dịch vụ trong yêu cầu này');
  expect(within(list).getByText('Slack').parentElement?.parentElement).toHaveTextContent('Chưa kiểm tra');
});
it('multiple unavailable services send the admin to the whole settings page', async () => {
  refusal([{ id: 'notion', name: 'Notion' }, { id: 'jira', name: 'Jira' }]); view();
  // FE-12: scoped to the response; the shared bar has its own Kết nối dịch vụ tab.
  expect(await within(screen.getByRole('main')).findByRole('link', { name: 'Kết nối dịch vụ' })).toHaveAttribute('href', '/settings');
});
it('a member sees the admin instruction and cannot connect services', async () => {
  refusal([{ id: 'notion', name: 'Notion' }]); view('member');
  expect(await screen.findByText(/Chỉ quản trị viên kết nối được dịch vụ mới/)).toBeInTheDocument();
  expect(within(screen.getByRole('main')).queryByRole('link', { name: /Kết nối/ })).toBeNull();
});
it('legacy refusal keeps its reason, edits the original request and sends nothing until submitted', async () => {
  useChatStore.setState({ messages: [{ id: 'u', role: 'user', content: prompt }, { id: 'r', role: 'assistant', content: 'Từ chối yêu cầu: Không hỗ trợ việc này.\nGợi ý: Hãy lưu trữ.', metadata: { type: 'refusal' } }] });
  const { send } = view();
  expect(await screen.findByText('Không hỗ trợ việc này.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Sửa yêu cầu' }));
  expect(screen.getByRole('textbox')).toHaveValue(prompt); await waitFor(() => expect(screen.getByRole('textbox')).toHaveFocus()); expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /Thử:/ })); expect(screen.getByRole('textbox')).toHaveValue('Hãy lưu trữ.');
});
it('durable clarification restores question and choices after reload', async () => {
  useChatStore.getState().setConversationId('A');
  vi.mocked(apiClient.getConversation).mockResolvedValue({ conversation: { id: 'A' }, messages: [
    { id: 'u', role: 'user', content: 'Báo kênh #marketing là bản build mới đã lên' },
    { id: 'q', role: 'assistant', content: 'Tôi không thấy kênh #marketing', metadata: { type: 'clarification', options: ['Gửi vào #ati-test'], context: 'Trong các kênh Slack nhóm cho phép, tôi chỉ thấy #ati-test.' } },
  ] } as never);
  await loadConversationHistory('A', () => true); view('member');
  expect(await screen.findByRole('heading', { name: 'Tôi không thấy kênh #marketing' })).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: 'Gửi vào #ati-test' })).toBeInTheDocument();
  expect(screen.getByText(/Hãy báo quản trị viên thêm vào/)).toBeInTheDocument();
});
const completedSnapshot: ExecutionSnapshot = {
  plan: { id: 'old-plan', convId: 'A', status: 'completed', summary: 'Công việc trước', steps: [{ id: 's1', tool: 'slack.send_message', description: 'Gửi thông báo cũ', args: {} }] },
  execution: { status: 'completed' }, recoveryActions: [],
  steps: [{ stepId: 's1', tool: 'slack.send_message', status: 'succeeded', output: { messageId: 'old-message' } }],
};
const responseCases = [
  ['clarification', 'Tôi không thấy kênh #marketing', '3'],
  ['refusal', 'Dịch vụ chưa được kết nối.', 'refusal'],
  ['planning_error', 'Lỗi: upstream failed', '1'],
] as const;
it('keeps a newer SSE plan preview when delayed history ends in an old refusal', async () => {
  useChatStore.getState().setConversationId('A');
  let finishHistory!: (value: Awaited<ReturnType<typeof apiClient.getConversation>>) => void;
  vi.mocked(apiClient.getConversation).mockImplementationOnce(() => new Promise(resolve => { finishHistory = resolve; }));
  const newPlan = {
    id: 'p-new', summary: 'Kế hoạch mới',
    steps: [{ id: 's-new', tool: 'slack.send_message', description: 'Gửi thông báo mới', args: { channel: '#ati-test', text: 'Thông báo mới' } }],
  };
  const loading = loadConversationHistory('A', () => true);
  handleSSEEvent('plan_preview', JSON.stringify({ planId: newPlan.id, plan: newPlan }), undefined, 'A');
  finishHistory({ conversation: { id: 'A' }, messages: [
    { id: 'old-request', role: 'user', content: 'Yêu cầu cũ' },
    { id: 'old-refusal', role: 'assistant', content: 'Từ chối yêu cầu: Không hỗ trợ yêu cầu cũ.', metadata: { type: 'refusal' } },
  ] });
  await loading;

  expect(useChatStore.getState().messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'old-refusal', metadata: { type: 'refusal' } }),
  ]));
  expect(useChatStore.getState().activePlan).toMatchObject(newPlan);
  expect(useChatStore.getState().planStatus).toBe('preview');
});
it('does not hydrate an old terminal response when only messages changed during the read', async () => {
  useChatStore.getState().setConversationId('A');
  let finish!: (value: Awaited<ReturnType<typeof apiClient.getConversation>>) => void;
  vi.mocked(apiClient.getConversation).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const loading = loadConversationHistory('A', () => true);
  useChatStore.getState().setClarification({ question: 'Câu hỏi mới', options: [] });
  useChatStore.getState().addMessage({ id: 'new-message', role: 'assistant', content: 'Câu hỏi mới' });
  finish({ conversation: { id: 'A' }, messages: [{ id: 'old', role: 'assistant', content: 'Từ chối yêu cầu: cũ', metadata: { type: 'refusal' } }] });
  await loading;
  expect(useChatStore.getState().activeClarification?.question).toBe('Câu hỏi mới');
});
it('does not hydrate an old terminal response when only planRevision changed during the read', async () => {
  useChatStore.getState().setConversationId('A');
  let finish!: (value: Awaited<ReturnType<typeof apiClient.getConversation>>) => void;
  vi.mocked(apiClient.getConversation).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const messages = useChatStore.getState().messages;
  const loading = loadConversationHistory('A', () => true);
  useChatStore.setState(state => ({ activeClarification: { question: 'Câu hỏi mới', options: [] }, planRevision: state.planRevision + 1 }));
  expect(useChatStore.getState().messages).toBe(messages);
  finish({ conversation: { id: 'A' }, messages: [{ id: 'old', role: 'assistant', content: 'Từ chối yêu cầu: cũ', metadata: { type: 'refusal' } }] });
  await loading;
  expect(useChatStore.getState().activeClarification?.question).toBe('Câu hỏi mới');
});
it.each(responseCases.flatMap(([type, content, moment]) => [false, true].map(snapshotFirst => ({ type, content, moment, snapshotFirst }))))('reopening keeps the latest $type above an older receipt (snapshotFirst=$snapshotFirst)', async ({ type, content, moment, snapshotFirst }) => {
  useChatStore.getState().setConversationId('A');
  const history = { conversation: { id: 'A' }, messages: [
    { id: 'old-response', role: 'assistant', content: 'Kế hoạch cũ', metadata: { type: 'plan', planId: 'old-plan' } },
    { id: 'new-request', role: 'user', content: prompt },
    { id: 'new-response', role: type === 'planning_error' ? 'system' : 'assistant', content,
      metadata: { type, options: ['Gửi vào #ati-test'], unavailableServices: [{ id: 'notion', name: 'Notion' }] } },
  ] };
  let finishHistory!: (value: Awaited<ReturnType<typeof apiClient.getConversation>>) => void;
  vi.mocked(apiClient.getConversation).mockImplementation(() => new Promise(resolve => { finishHistory = resolve; }));
  vi.mocked(apiClient.getLatestExecutionSnapshot).mockResolvedValue(completedSnapshot);
  const loading = loadConversationHistory('A', () => true);
  if (snapshotFirst) await refreshExecutionSnapshot('A');
  finishHistory(history as never); await loading; const { container } = view();
  expect(container.querySelector('[data-moment]')).toHaveAttribute('data-moment', moment);
  if (type === 'clarification') expect(await screen.findByRole('radio', { name: 'Gửi vào #ati-test' })).toBeInTheDocument();
  if (type === 'refusal') expect(await screen.findByRole('link', { name: 'Kết nối Notion' })).toBeInTheDocument();
  if (type === 'planning_error') expect(await screen.findByText('Không thể lập kế hoạch lúc này. Hãy thử lại.')).toBeInTheDocument();
  expect(useChatStore.getState().executionSnapshot).toEqual(completedSnapshot);
  expect(useChatStore.getState().activePlan).toBeNull();
});
it.each((['unknown', 'failed'] as const).flatMap(status => [false, true].map(snapshotFirst => ({ status, snapshotFirst }))))('restored clarification cannot hide saved $status evidence (snapshotFirst=$snapshotFirst)', async ({ status, snapshotFirst }) => {
  useChatStore.getState().setConversationId('A');
  const history = { conversation: { id: 'A' }, messages: [
    { id: 'u', role: 'user', content: prompt },
    { id: 'q', role: 'assistant', content: 'Tôi không thấy kênh #marketing', metadata: { type: 'clarification', options: ['Gửi vào #ati-test'] } },
  ] };
  let finishHistory!: (value: Awaited<ReturnType<typeof apiClient.getConversation>>) => void;
  vi.mocked(apiClient.getConversation).mockImplementation(() => new Promise(resolve => { finishHistory = resolve; }));
  vi.mocked(apiClient.getLatestExecutionSnapshot).mockResolvedValue({ ...completedSnapshot,
    steps: [{ stepId: 's1', tool: 'slack.send_message', status }],
  });
  const loading = loadConversationHistory('A', () => true);
  if (snapshotFirst) await refreshExecutionSnapshot('A');
  finishHistory(history as never); await loading; const { container } = view();
  expect(container.querySelector('[data-moment]')).toHaveAttribute('data-moment', status === 'unknown' ? '8' : '7');
  expect(screen.queryByRole('radio', { name: 'Gửi vào #ati-test' })).toBeNull();
});
it.each(['admin', 'member'] as const)('missing destination shows real planner options and scope help for %s', async role => {
  useChatStore.setState({ messages: [{ id: 'u', role: 'user', content: 'Báo kênh #marketing là bản build mới đã lên' }],
    activeClarification: { question: 'Tôi không thấy kênh #marketing', context: 'Trong các kênh Slack nhóm cho phép, tôi chỉ thấy #ati-test.', options: ['Gửi vào #ati-test'] } });
  const { send } = view(role);
  if (role === 'admin') expect(await screen.findByRole('link', { name: /Thêm ở Kết nối dịch vụ/ })).toHaveAttribute('href', '/settings#slack');
  else expect(await screen.findByText(/Hãy báo quản trị viên thêm vào/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('radio', { name: 'Gửi vào #ati-test' })); expect(send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Xác nhận và tiếp tục' })); expect(send).toHaveBeenCalledWith('Gửi vào #ati-test');
});
it('multiple destinations visibly identify the selected answer after focus moves to confirmation', async () => {
  useChatStore.setState({ messages: [{ id: 'u', role: 'user', content: prompt }], activeClarification: {
    question: 'Tôi không thấy nơi cần ghi', options: ['Gửi vào #ati-test', 'Gửi vào #review'],
  } });
  const { send } = view();
  const first = await screen.findByRole('radio', { name: 'Gửi vào #ati-test' });
  const second = screen.getByRole('radio', { name: 'Gửi vào #review' });
  fireEvent.click(first); expect(within(first).getByText('Đã chọn')).toBeVisible();
  fireEvent.click(second); screen.getByRole('button', { name: 'Xác nhận và tiếp tục' }).focus();
  expect(within(first).queryByText('Đã chọn')).toBeNull();
  expect(within(second).getByText('Đã chọn')).toBeVisible();
  expect(second).toHaveAttribute('aria-checked', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Xác nhận và tiếp tục' }));
  expect(send).toHaveBeenCalledWith('Gửi vào #review');
});
it('read-only clarification uses planner choices without inventing destinations or write results', async () => {
  useChatStore.setState({ messages: [{ id: 'u', role: 'user', content: 'Liệt kê các issue đang mở trong ati-test' }],
    activeClarification: { question: 'Bạn muốn làm gì với danh sách issue này?', context: 'Bạn muốn ghi hoặc gửi danh sách này ở đâu?', options: ['Gửi danh sách lên Slack'] } });
  view(); expect(await screen.findByText('Chưa có gì được ghi lên công cụ nào.')).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: 'Gửi danh sách lên Slack' })).toBeInTheDocument();
  expect(screen.queryByText('Tạo một card Trello tổng hợp')).toBeNull();
  expect(screen.getAllByRole('textbox')).toHaveLength(1);
});
it('a Vietnamese read-only request selects the expanded view even with a generic planner question', async () => {
  useChatStore.setState({ messages: [{ id: 'u', role: 'user', content: 'Liệt kê các issue đang mở' }],
    activeClarification: { question: 'Bạn muốn thực hiện hành động nào với kết quả này?', options: ['Gửi lên Slack'] } });
  view(); expect(await screen.findByRole('button', { name: 'Sửa yêu cầu' })).toBeInTheDocument();
});
it('prefers a structured read-only reason over legacy request and question heuristics', async () => {
  useChatStore.setState({ messages: [{ id: 'u', role: 'user', content: 'Hãy giúp tôi xử lý kết quả' }],
    activeClarification: { question: 'Bạn muốn làm gì với dữ liệu này?', options: ['Gửi lên Slack'], reason: 'read_only' } });
  view();
  expect(await screen.findByRole('button', { name: 'Sửa yêu cầu' })).toBeInTheDocument();
});
it('retains a structured clarification reason from SSE and durable history', async () => {
  useChatStore.getState().setConversationId('A');
  act(() => handleSSEEvent('clarification', JSON.stringify({ question: 'Bạn muốn làm gì?', options: [], reason: 'read_only' }), undefined, 'A'));
  expect(useChatStore.getState().activeClarification?.reason).toBe('read_only');
  useChatStore.getState().setClarification(null);
  vi.mocked(apiClient.getConversation).mockResolvedValue({ conversation: { id: 'A' }, messages: [
    { id: 'u2', role: 'user', content: 'Yêu cầu cũ' },
    { id: 'q2', role: 'assistant', content: 'Bạn muốn làm gì?', metadata: { type: 'clarification', reason: 'destination' } },
  ] } as never);
  await loadConversationHistory('A', () => true);
  expect(useChatStore.getState().activeClarification?.reason).toBe('destination');
});
it('server planning failure uses the system copy and retries only the original planning request', async () => {
  useChatStore.setState({ messages: [{ id: 'u', role: 'user', content: prompt }, { id: 'e', role: 'system', content: 'Lỗi: upstream failed', metadata: { type: 'planning_error' } }] });
  const { send } = view();
  expect(await screen.findByText('Không thể lập kế hoạch lúc này. Hãy thử lại.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' })); expect(send).toHaveBeenCalledWith(prompt);
  expect(screen.queryByText(/upstream failed/)).toBeNull();
});
it('after fifteen seconds uses actual gather progress; stopping the wait retains the request lock and a late plan still needs approval', async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-08T10:00:00Z'));
  const store = useChatStore.getState(); store.setConversationId('A'); store.addMessage({ id: 'u', role: 'user', content: prompt }); store.beginPlanning('A', 'r1');
  store.setGatherState({ isGathering: true, summary: '1/2 công cụ đã khảo sát', steps: [{ tool: 'slack.list_channels', status: 'completed', result: '#ati-test' }, { tool: 'jira.search_issues', status: 'running' }] });
  view(); act(() => { vi.advanceTimersByTime(15_000); });
  expect(screen.queryByRole('button', { name: 'Thôi chờ, giữ lại câu yêu cầu' })).toBeNull();
  act(() => { vi.advanceTimersByTime(250); });
  expect(screen.getByRole('button', { name: 'Thôi chờ, giữ lại câu yêu cầu' })).toBeInTheDocument();
  expect(screen.getByText('#ati-test')).toBeInTheDocument(); expect(screen.getByText('Đang chờ phản hồi…')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Thôi chờ, giữ lại câu yêu cầu' }));
  expect(screen.getByRole('textbox')).toHaveValue(prompt); expect(store.beginPlanning('A', 'r2')).toBe(false);
  expect(screen.getByText('Nếu kế hoạch đến sau, nó vẫn nằm trong hội thoại và chưa chạy cho tới khi bạn duyệt.')).toBeInTheDocument();
  act(() => handleSSEEvent('plan_preview', JSON.stringify({ requestId: 'r1', planId: 'p1', plan: { summary: 'Plan muộn', steps: [{ id: 's1', tool: 'slack.send_message', description: 'Gửi thông báo', args: { channel: '#ati-test', text: 'hello' } }] } }), undefined, 'A'));
  expect(screen.getByRole('button', { name: 'Duyệt kế hoạch' })).toBeInTheDocument(); expect(useChatStore.getState().planStatus).toBe('preview');
});
it('old refusal from conversation A cannot add a settings action to conversation B', async () => {
  useChatStore.getState().setConversationId('B'); view('member');
  act(() => handleSSEEvent('refusal', JSON.stringify({ reason: 'Late A', unavailableServices: [{ id: 'notion', name: 'Notion' }] }), undefined, 'A'));
  expect(screen.queryByText('Late A')).toBeNull(); expect(screen.queryByRole('link', { name: 'Kết nối Notion' })).toBeNull();
});

it('PBI-02: refusal when Trello and GitHub have personalStatus scope_required shows scope-required badges and navigates to settings instead of restarting OAuth', async () => {
  refusal([{ id: 'trello', name: 'Trello' }, { id: 'github', name: 'GitHub' }]);
  const navigate = vi.fn();
  const scopedServices = [
    ...services,
    { id: 'trello', name: 'Trello', configured: false, connected: false, connectionStatus: 'unconfigured' as const, personalStatus: 'scope_required' as const, username: 'vinhnguyndt1' },
    { id: 'github', name: 'GitHub', configured: false, connected: false, connectionStatus: 'unconfigured' as const, personalStatus: 'scope_required' as const, login: 'vinhnguyndt1-gh' },
  ];
  render(
    <Cockpit
      user={user('admin')}
      navigate={navigate}
      services={scopedServices}
      servicesLoading={false}
      servicesError={null}
      onSendMessage={vi.fn()}
      onNewConversation={() => {}}
      onSelectConversation={() => {}}
      onSettings={() => {}}
      onApprove={() => {}}
      onCancel={() => {}}
      recovery={null}
    />
  );

  const list = await screen.findByLabelText('Trạng thái các dịch vụ trong yêu cầu này');
  const trelloPill = within(list).getByText('Đã kết nối · Chưa chọn bảng · @vinhnguyndt1');
  const githubPill = within(list).getByText('Đã kết nối · Chưa chọn kho · @vinhnguyndt1-gh');
  expect(trelloPill.parentElement?.className).not.toMatch(/bg-emerald-50/);
  expect(githubPill.parentElement?.className).not.toMatch(/bg-emerald-50/);

  const trelloBtn = screen.getByRole('link', { name: /Chọn bảng Trello/ });
  const githubBtn = screen.getByRole('link', { name: /Chọn kho GitHub/ });
  expect(trelloBtn).toHaveAttribute('id', 'trello-connect');
  expect(githubBtn).toHaveAttribute('id', 'github-connect');

  fireEvent.click(trelloBtn);
  expect(navigate).toHaveBeenCalledWith('/settings#trello');
  expect(apiClient.startTrelloConnection).not.toHaveBeenCalled();

  fireEvent.click(githubBtn);
  expect(navigate).toHaveBeenCalledWith('/settings#github');
  expect(apiClient.startGitHubConnection).not.toHaveBeenCalled();
});

it('P3-03: GitHub temporarily_unavailable refusal shows temporary status, rechecks via onRefreshServices without OAuth/auto-resend, and allows resend only after recovery', async () => {
  const { RefusalMoment } = await import('../src/pages/Responses/ResponseMoment');
  const navigate = vi.fn();
  const onResend = vi.fn();
  const onRefreshServices = vi.fn();
  const githubRequest = 'Liệt kê PR mở trên nhom/ati';
  const refusalMessage = {
    id: 'refusal-gh-temp',
    role: 'assistant' as const,
    content: 'Từ chối yêu cầu: Tạm thời chưa kiểm tra được quyền GitHub.',
    metadata: {
      type: 'refusal',
      reason: 'Tạm thời chưa kiểm tra được quyền GitHub.',
      unavailableServices: [{ id: 'github', name: 'GitHub' }],
    },
  };
  const tempServices = [
    ...services,
    {
      id: 'github',
      name: 'GitHub',
      configured: true,
      connected: false,
      connectionStatus: 'unhealthy' as const,
      personalStatus: 'temporarily_unavailable' as const,
      allowedScope: [],
      login: 'octocat',
    },
  ];

  const { rerender } = render(
    <RefusalMoment
      message={refusalMessage}
      request={githubRequest}
      services={tempServices}
      canConfigure={true}
      navigate={navigate}
      onEdit={vi.fn()}
      connectFromChat={true}
      conversationId="conv-gh-temp"
      onResend={onResend}
      servicesLoading={false}
      onRefreshServices={onRefreshServices}
    />,
  );

  const callsAfterMount = onRefreshServices.mock.calls.length;
  const list = screen.getByLabelText('Trạng thái các dịch vụ trong yêu cầu này');
  const tempBadge = within(list).getByText('Tạm thời chưa kiểm tra được quyền GitHub');
  expect(tempBadge.parentElement?.className).not.toMatch(/bg-emerald-50/);
  expect(within(list).queryByText('Cần kết nối lại')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();

  // Recheck button calls onRefreshServices strictly +1, triggers 0 OAuth calls and 0 resends
  const recheckBtn = screen.getByRole('button', { name: /Kiểm tra lại GitHub/ });
  expect(recheckBtn).not.toBeDisabled();
  fireEvent.click(recheckBtn);
  expect(onRefreshServices).toHaveBeenCalledTimes(callsAfterMount + 1);
  expect(apiClient.startNativeOAuth).not.toHaveBeenCalled();
  expect(apiClient.startGitHubConnection).not.toHaveBeenCalled();
  expect(onResend).not.toHaveBeenCalled();

  // Disabled while servicesLoading=true
  rerender(
    <RefusalMoment
      message={refusalMessage}
      request={githubRequest}
      services={tempServices}
      canConfigure={true}
      navigate={navigate}
      onEdit={vi.fn()}
      connectFromChat={true}
      conversationId="conv-gh-temp"
      onResend={onResend}
      servicesLoading={true}
      onRefreshServices={onRefreshServices}
    />,
  );
  expect(screen.getByRole('button', { name: /Kiểm tra lại GitHub/ })).toBeDisabled();

  // Without onRefreshServices callback, falls back to /settings#github link (no OAuth)
  rerender(
    <RefusalMoment
      message={refusalMessage}
      request={githubRequest}
      services={tempServices}
      canConfigure={true}
      navigate={navigate}
      onEdit={vi.fn()}
      connectFromChat={true}
      conversationId="conv-gh-temp"
      onResend={onResend}
      servicesLoading={false}
    />,
  );
  const settingsLink = screen.getByRole('link', { name: /Kiểm tra lại GitHub|Xem trạng thái GitHub/ });
  expect(settingsLink).toHaveAttribute('href', '/settings#github');
  fireEvent.click(settingsLink);
  expect(navigate).toHaveBeenCalledWith('/settings#github');
  expect(apiClient.startNativeOAuth).not.toHaveBeenCalled();
  expect(apiClient.startGitHubConnection).not.toHaveBeenCalled();

  // After GitHub recovers -> still does NOT auto-resend; user explicitly clicks "Gửi lại yêu cầu"
  const recoveredServices = [
    ...services,
    {
      id: 'github',
      name: 'GitHub',
      configured: true,
      connected: true,
      connectionStatus: 'healthy' as const,
      personalStatus: 'connected' as const,
      allowedScope: ['nhom/ati'],
      login: 'octocat',
    },
  ];
  rerender(
    <RefusalMoment
      message={refusalMessage}
      request={githubRequest}
      services={recoveredServices}
      canConfigure={true}
      navigate={navigate}
      onEdit={vi.fn()}
      connectFromChat={true}
      conversationId="conv-gh-temp"
      onResend={onResend}
      servicesLoading={false}
      onRefreshServices={onRefreshServices}
    />,
  );
  expect(onResend).not.toHaveBeenCalled();
  const resendBtn = screen.getByRole('button', { name: 'Gửi lại yêu cầu' });
  fireEvent.click(resendBtn);
  expect(onResend).toHaveBeenCalledTimes(1);
  expect(onResend).toHaveBeenCalledWith(githubRequest);
});

it('R4-01 & R4-03: GitHub transient refusal over SSE & history preserves retry across refresh failures without OAuth, gates resend on missing Slack, and preserves real reconnect_required', async () => {
  const repoOnlyRequest = 'Liệt kê PR mở trên nhom/ati';
  const navigate = vi.fn();
  const onSendMessage = vi.fn();
  const onRefreshServices = vi.fn();

  const tempGithubSvc = {
    id: 'github',
    name: 'GitHub',
    configured: true,
    connected: false,
    connectionStatus: 'unhealthy' as const,
    personalStatus: 'temporarily_unavailable' as const,
    allowedScope: [],
    login: 'octocat',
  };
  const healthyGithubSvc = {
    id: 'github',
    name: 'GitHub',
    configured: true,
    connected: true,
    connectionStatus: 'healthy' as const,
    personalStatus: 'connected' as const,
    allowedScope: ['nhom/ati'],
    login: 'octocat',
  };

  // 1. SSE refusal carrying server refusalOf payload (without "GitHub" word in user prompt)
  const store = useChatStore.getState();
  store.setConversationId('A');
  store.addMessage({ id: 'u-gh', role: 'user', content: repoOnlyRequest });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'GitHub tạm thời không phản hồi.',
        suggestion: 'Kết nối GitHub của bạn vẫn còn hiệu lực. Hãy thử lại sau ít phút.',
        unavailableServices: [{ id: 'github', name: 'GitHub' }],
      }),
      undefined,
      'A',
    );
  });

  const renderCockpit = (opts: {
    svcs: any[];
    loading: boolean;
    error: string | null;
  }) => (
    <Cockpit
      user={user('admin')}
      navigate={navigate}
      services={opts.svcs}
      servicesLoading={opts.loading}
      servicesError={opts.error}
      onRefreshServices={onRefreshServices}
      onSendMessage={onSendMessage}
      onNewConversation={() => {}}
      onSelectConversation={() => {}}
      onSettings={() => {}}
      onApprove={() => {}}
      onCancel={() => {}}
      recovery={null}
    />
  );

  const { rerender, unmount } = render(
    renderCockpit({ svcs: [...services, tempGithubSvc], loading: false, error: null }),
  );

  const callsAfterMount = onRefreshServices.mock.calls.length;
  const recheckBtn = await screen.findByRole('button', { name: 'Kiểm tra lại GitHub' });
  expect(screen.queryByRole('link', { name: /Kết nối GitHub/ })).toBeNull();
  fireEvent.click(recheckBtn);
  expect(onRefreshServices).toHaveBeenCalledTimes(callsAfterMount + 1);

  // Loading state locks button and does NOT show OAuth link
  rerender(renderCockpit({ svcs: [...services, tempGithubSvc], loading: true, error: null }));
  expect(screen.getByRole('button', { name: 'Kiểm tra lại GitHub' })).toBeDisabled();
  expect(screen.queryByRole('link', { name: /Kết nối GitHub/ })).toBeNull();

  // Refresh failure with services=[] and servicesError MUST keep retry button, NEVER fall back to OAuth link
  rerender(renderCockpit({ svcs: [], loading: false, error: 'Không tải được danh mục dịch vụ.' }));
  const retryAfterErr = screen.getByRole('button', { name: 'Kiểm tra lại GitHub' });
  expect(retryAfterErr).toBeEnabled();
  expect(screen.queryByRole('link', { name: /Kết nối GitHub/ })).toBeNull();
  expect(screen.queryByText('Chưa kết nối')).toBeNull();
  fireEvent.click(retryAfterErr);
  expect(onRefreshServices).toHaveBeenCalledTimes(callsAfterMount + 2);
  expect(apiClient.startNativeOAuth).not.toHaveBeenCalled();
  expect(apiClient.startGitHubConnection).not.toHaveBeenCalled();
  expect(onSendMessage).not.toHaveBeenCalled();

  // Recovery -> no auto-resend; user explicitly clicks "Gửi lại yêu cầu" once
  rerender(renderCockpit({ svcs: [...services, healthyGithubSvc], loading: false, error: null }));
  expect(onSendMessage).not.toHaveBeenCalled();
  const resendBtn = screen.getByRole('button', { name: 'Gửi lại yêu cầu' });
  fireEvent.click(resendBtn);
  expect(onSendMessage).toHaveBeenCalledTimes(1);
  expect(onSendMessage).toHaveBeenCalledWith(repoOnlyRequest);
  expect(apiClient.startNativeOAuth).not.toHaveBeenCalled();
  expect(apiClient.startGitHubConnection).not.toHaveBeenCalled();
  unmount();

  // 2. Reopening from durable conversation history preserves the exact same retry UI
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('H');
  vi.mocked(apiClient.getConversation).mockResolvedValue({
    conversation: { id: 'H' },
    messages: [
      { id: 'u-h', role: 'user', content: repoOnlyRequest },
      {
        id: 'r-h',
        role: 'assistant',
        content: 'Từ chối yêu cầu: GitHub tạm thời không phản hồi.',
        metadata: {
          type: 'refusal',
          reason: 'GitHub tạm thời không phản hồi.',
          unavailableServices: [{ id: 'github', name: 'GitHub' }],
        },
      },
    ],
  } as never);
  await loadConversationHistory('H', () => true);
  const histView = render(
    renderCockpit({ svcs: [...services, tempGithubSvc], loading: false, error: null }),
  );
  expect(await screen.findByRole('button', { name: 'Kiểm tra lại GitHub' })).toBeEnabled();
  expect(screen.queryByRole('link', { name: /Kết nối GitHub/ })).toBeNull();
  histView.unmount();

  // 3. Control: GitHub recovered, but Slack is still unconfigured -> MUST NOT show "Gửi lại yêu cầu", keeps Slack CTA
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('M');
  useChatStore.getState().addMessage({ id: 'u-m', role: 'user', content: 'Đọc PR nhom/ati và gửi Slack' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'Dịch vụ được yêu cầu chưa khả dụng hoặc chưa được cấp quyền trong kết nối này.',
        suggestion: 'Hãy kết nối dịch vụ và cấp phạm vi tài nguyên được phép trước khi lập kế hoạch.',
        unavailableServices: [
          { id: 'github', name: 'GitHub' },
          { id: 'slack', name: 'Slack' },
        ],
      }),
      undefined,
      'M',
    );
  });
  const unconfiguredSlack = {
    id: 'slack',
    name: 'Slack',
    configured: false,
    connected: false,
    connectionStatus: 'unconfigured' as const,
  };
  const mixedView = render(
    renderCockpit({ svcs: [unconfiguredSlack, tempGithubSvc], loading: false, error: null }),
  );
  // While GitHub is temporarily unavailable and Slack is missing: GitHub gets recheck button, Slack gets connect link, no resend, and Slack guidance is preserved
  expect(await screen.findByRole('button', { name: 'Kiểm tra lại GitHub' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /Kết nối Slack/ })).toBeInTheDocument();
  expect(screen.getByText('GitHub tạm thời không phản hồi; Slack chưa được kết nối hoặc chưa có tài nguyên được phép.')).toBeInTheDocument();
  expect(screen.getByText(/kết nối Slack và cấp phạm vi tài nguyên được phép/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  // Once GitHub recovers while Slack is STILL missing: still NO resend!
  mixedView.rerender(
    renderCockpit({ svcs: [unconfiguredSlack, healthyGithubSvc], loading: false, error: null }),
  );
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  expect(screen.getByRole('link', { name: /Kết nối Slack/ })).toBeInTheDocument();
  mixedView.unmount();

  // 4. Generic planner unroutable refusal with ONLY GitHub temporarily unavailable avoids contradictory connect copy
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('U');
  useChatStore.getState().addMessage({ id: 'u-u', role: 'user', content: repoOnlyRequest });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'GitHub chưa được kết nối hoặc chưa có tài nguyên được phép.',
        suggestion: 'Hãy kết nối dịch vụ và cấp phạm vi tài nguyên được phép trước khi lập kế hoạch.',
        unavailableServices: [{ id: 'github', name: 'GitHub' }],
      }),
      undefined,
      'U',
    );
  });
  const unroutableView = render(
    renderCockpit({ svcs: [...services, tempGithubSvc], loading: false, error: null }),
  );
  expect(await screen.findByRole('button', { name: 'Kiểm tra lại GitHub' })).toBeEnabled();
  expect(screen.queryByText(/Hãy kết nối dịch vụ và cấp phạm vi tài nguyên được phép/)).toBeNull();
  expect(screen.queryByText(/GitHub chưa được kết nối hoặc chưa có tài nguyên được phép/)).toBeNull();
  expect(screen.queryByRole('link', { name: /Kết nối GitHub/ })).toBeNull();
  // Switching/reloading with stale disconnected service list while loading=true MUST NOT flash OAuth link
  unroutableView.rerender(
    renderCockpit({
      svcs: [
        ...services,
        {
          id: 'github',
          name: 'GitHub',
          configured: false,
          connected: false,
          connectionStatus: 'unconfigured' as const,
          personalStatus: 'not_connected' as const,
          allowedScope: [],
        },
      ],
      loading: true,
      error: null,
    }),
  );
  expect(screen.getByRole('button', { name: 'Kiểm tra lại GitHub' })).toBeDisabled();
  expect(screen.queryByRole('link', { name: /Kết nối GitHub/ })).toBeNull();
  unroutableView.unmount();

  // 5. Control: Genuine reconnect_required with loaded services (no servicesError) still shows "Kết nối lại GitHub" OAuth link
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('R');
  useChatStore.getState().addMessage({ id: 'u-r', role: 'user', content: repoOnlyRequest });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'Tài khoản của bạn chưa Kết nối GitHub hoặc cần kết nối lại.',
        unavailableServices: [{ id: 'github', name: 'GitHub' }],
      }),
      undefined,
      'R',
    );
  });
  const reauthView = render(
    renderCockpit({
      svcs: [
        ...services,
        {
          id: 'github',
          name: 'GitHub',
          configured: false,
          connected: false,
          connectionStatus: 'unconfigured' as const,
          personalStatus: 'reconnect_required' as const,
          allowedScope: [],
        },
      ],
      loading: false,
      error: null,
    }),
  );
  expect(await screen.findByRole('link', { name: /Kết nối lại GitHub/ })).toBeInTheDocument();
  reauthView.unmount();
});

it('R5-P3: recovered GitHub refusal clears contradictory connect banner and mixed GitHub+Slack recovery enables resend even when Google personal flags are off', async () => {
  const navigate = vi.fn();
  const onSendMessage = vi.fn();
  const onRefreshServices = vi.fn();
  const tempGithubSvc = {
    id: 'github',
    name: 'GitHub',
    configured: true,
    connected: false,
    connectionStatus: 'unhealthy' as const,
    personalStatus: 'temporarily_unavailable' as const,
    allowedScope: [],
    login: 'octocat',
  };
  const healthyGithubSvc = {
    id: 'github',
    name: 'GitHub',
    configured: true,
    connected: true,
    connectionStatus: 'healthy' as const,
    personalStatus: 'connected' as const,
    allowedScope: ['nhom/ati'],
    login: 'octocat',
  };
  const healthySlackSvc = {
    id: 'slack',
    name: 'Slack',
    configured: true,
    connected: true,
    connectionStatus: 'healthy' as const,
  };
  const unconfiguredSlackSvc = {
    id: 'slack',
    name: 'Slack',
    configured: false,
    connected: false,
    connectionStatus: 'unconfigured' as const,
  };

  // 1. P3-1: Generic planner refusal for GitHub -> after recovery, MUST NOT keep contradictory "chưa được kết nối" reason/suggestion
  useChatStore.getState().setConversationId('P3A');
  useChatStore.getState().addMessage({ id: 'u-p3a', role: 'user', content: 'Liệt kê PR mở trên nhom/ati' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'GitHub chưa được kết nối hoặc chưa có tài nguyên được phép.',
        suggestion: 'Hãy kết nối dịch vụ và cấp phạm vi tài nguyên được phép trước khi lập kế hoạch.',
        unavailableServices: [{ id: 'github', name: 'GitHub' }],
      }),
      undefined,
      'P3A',
    );
  });
  const viewA = render(
    <Cockpit
      user={user('admin')}
      navigate={navigate}
      services={[healthySlackSvc, tempGithubSvc]}
      servicesLoading={false}
      servicesError={null}
      onRefreshServices={onRefreshServices}
      onSendMessage={onSendMessage}
      onNewConversation={() => {}}
      onSelectConversation={() => {}}
      onSettings={() => {}}
      onApprove={() => {}}
      onCancel={() => {}}
      recovery={null}
    />,
  );
  expect(await screen.findByRole('button', { name: 'Kiểm tra lại GitHub' })).toBeEnabled();

  viewA.rerender(
    <Cockpit
      user={user('admin')}
      navigate={navigate}
      services={[healthySlackSvc, healthyGithubSvc]}
      servicesLoading={false}
      servicesError={null}
      onRefreshServices={onRefreshServices}
      onSendMessage={onSendMessage}
      onNewConversation={() => {}}
      onSelectConversation={() => {}}
      onSettings={() => {}}
      onApprove={() => {}}
      onCancel={() => {}}
      recovery={null}
    />,
  );
  expect(screen.getByText('GitHub đã được kết nối. Bạn có thể gửi lại yêu cầu.')).toBeInTheDocument();
  expect(screen.queryByText(/GitHub chưa được kết nối hoặc chưa có tài nguyên được phép/)).toBeNull();
  expect(screen.queryByText(/Hãy kết nối dịch vụ và cấp phạm vi tài nguyên được phép/)).toBeNull();
  const resendA = screen.getByRole('button', { name: 'Gửi lại yêu cầu' });
  expect(onSendMessage).not.toHaveBeenCalled();
  fireEvent.click(resendA);
  expect(onSendMessage).toHaveBeenCalledTimes(1);
  expect(onSendMessage).toHaveBeenCalledWith('Liệt kê PR mở trên nhom/ati');
  viewA.unmount();

  // 2. P3-2: With Google personal flags OFF (connectFromChat=false), mixed [GitHub, Slack] refusal stays gated while Slack is unconfigured and enables resend once both GitHub and Slack are healthy
  onSendMessage.mockClear();
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('P3B');
  useChatStore.getState().addMessage({ id: 'u-p3b', role: 'user', content: 'Đọc PR nhom/ati và gửi lên Slack' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'GitHub và Slack chưa được kết nối hoặc chưa có tài nguyên được phép.',
        suggestion: 'Hãy kết nối dịch vụ và cấp phạm vi tài nguyên được phép trước khi lập kế hoạch.',
        unavailableServices: [
          { id: 'github', name: 'GitHub' },
          { id: 'slack', name: 'Slack' },
        ],
      }),
      undefined,
      'P3B',
    );
  });
  const viewB = render(
    <Cockpit
      user={user('admin')}
      navigate={navigate}
      services={[unconfiguredSlackSvc, healthyGithubSvc]}
      servicesLoading={false}
      servicesError={null}
      onRefreshServices={onRefreshServices}
      onSendMessage={onSendMessage}
      onNewConversation={() => {}}
      onSelectConversation={() => {}}
      onSettings={() => {}}
      onApprove={() => {}}
      onCancel={() => {}}
      recovery={null}
    />,
  );
  // Slack still missing -> no resend yet, keeps Slack connect link
  expect(await screen.findByRole('link', { name: /Kết nối Slack/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();

  // Both GitHub and Slack healthy even though getRuntime returns no Google flags (connectFromChat=false)
  viewB.rerender(
    <Cockpit
      user={user('admin')}
      navigate={navigate}
      services={[healthySlackSvc, healthyGithubSvc]}
      servicesLoading={false}
      servicesError={null}
      onRefreshServices={onRefreshServices}
      onSendMessage={onSendMessage}
      onNewConversation={() => {}}
      onSelectConversation={() => {}}
      onSettings={() => {}}
      onApprove={() => {}}
      onCancel={() => {}}
      recovery={null}
    />,
  );
  expect(screen.queryByRole('link', { name: /Kết nối Slack/ })).toBeNull();
  expect(screen.queryByText(/GitHub và Slack chưa được kết nối/)).toBeNull();
  expect(screen.getByText('GitHub và Slack đã được kết nối. Bạn có thể gửi lại yêu cầu.')).toBeInTheDocument();
  const resendB = screen.getByRole('button', { name: 'Gửi lại yêu cầu' });
  fireEvent.click(resendB);
  expect(onSendMessage).toHaveBeenCalledTimes(1);
  expect(onSendMessage).toHaveBeenCalledWith('Đọc PR nhom/ati và gửi lên Slack');
  viewB.unmount();
});

it('R6-01 & R6-02: gates unhealthy shared services while keeping unchecked policy and derives live refusal banners across the full state matrix', async () => {
  const navigate = vi.fn();
  const onSendMessage = vi.fn();
  const onRefreshServices = vi.fn();
  const mixedRequest = 'Đọc PR nhom/ati và gửi lên Slack';

  const ghHealthy = {
    id: 'github',
    name: 'GitHub',
    configured: true,
    connected: true,
    connectionStatus: 'healthy' as const,
    personalStatus: 'connected' as const,
    allowedScope: ['nhom/ati'],
    login: 'octocat',
  };
  const ghTemp = {
    id: 'github',
    name: 'GitHub',
    configured: true,
    connected: false,
    connectionStatus: 'unhealthy' as const,
    personalStatus: 'temporarily_unavailable' as const,
    allowedScope: [],
    login: 'octocat',
  };
  const ghNeedsScope = {
    id: 'github',
    name: 'GitHub',
    configured: false,
    connected: false,
    connectionStatus: 'unconfigured' as const,
    personalStatus: 'needs_scope' as const,
    allowedScope: [],
    login: 'octocat',
  };
  const ghReconnect = {
    id: 'github',
    name: 'GitHub',
    configured: false,
    connected: false,
    connectionStatus: 'unconfigured' as const,
    personalStatus: 'reconnect_required' as const,
    allowedScope: [],
  };
  const slackHealthy = {
    id: 'slack',
    name: 'Slack',
    configured: true,
    connected: true,
    connectionStatus: 'healthy' as const,
  };
  const slackUnchecked = {
    id: 'slack',
    name: 'Slack',
    configured: true,
    connected: false,
    connectionStatus: 'unchecked' as const,
  };
  const slackUnhealthy = {
    id: 'slack',
    name: 'Slack',
    configured: true,
    connected: false,
    connectionStatus: 'unhealthy' as const,
  };
  const slackUnconfigured = {
    id: 'slack',
    name: 'Slack',
    configured: false,
    connected: false,
    connectionStatus: 'unconfigured' as const,
  };

  const renderMixed = (svcs: any[], role: 'admin' | 'member' = 'admin') => (
    <Cockpit
      user={user(role)}
      navigate={navigate}
      services={svcs}
      servicesLoading={false}
      servicesError={null}
      onRefreshServices={onRefreshServices}
      onSendMessage={onSendMessage}
      onNewConversation={() => {}}
      onSelectConversation={() => {}}
      onSettings={() => {}}
      onApprove={() => {}}
      onCancel={() => {}}
      recovery={null}
    />
  );

  // Seed a mixed [GitHub, Slack] refusal with planner's original combined copy
  useChatStore.getState().setConversationId('R6M');
  useChatStore.getState().addMessage({ id: 'u-r6m', role: 'user', content: mixedRequest });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'GitHub và Slack chưa được kết nối hoặc chưa có tài nguyên được phép.',
        suggestion: 'Hãy kết nối dịch vụ và cấp phạm vi tài nguyên được phép trước khi lập kế hoạch.',
        unavailableServices: [
          { id: 'github', name: 'GitHub' },
          { id: 'slack', name: 'Slack' },
        ],
      }),
      undefined,
      'R6M',
    );
  });

  // 1. R6-01 (P2): GitHub connected + Slack unhealthy -> MUST NOT allow resend, keeps 'Không kết nối được' pill and admin check CTA
  const { rerender, unmount } = render(renderMixed([ghHealthy, slackUnhealthy]));
  const list1 = await screen.findByLabelText('Trạng thái các dịch vụ trong yêu cầu này');
  expect(within(list1).getByText('Không kết nối được')).toBeInTheDocument();
  expect(within(list1).getByText('Không kết nối được').parentElement?.className).not.toMatch(/bg-emerald-50/);
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  expect(screen.queryByText(/GitHub và Slack đã sẵn sàng/)).toBeNull();
  expect(screen.queryByText(/GitHub và Slack đã được kết nối/)).toBeNull();
  expect(screen.getByText('Slack hiện không kết nối được.')).toBeInTheDocument();
  expect(screen.getByText(/GitHub đã sẵn sàng\./)).toBeInTheDocument();
  const checkSlackLink = screen.getByRole('link', { name: /Kiểm tra kết nối Slack/ });
  expect(checkSlackLink).toHaveAttribute('href', '/settings#slack');
  fireEvent.click(checkSlackLink);
  expect(navigate).toHaveBeenCalledWith('/settings#slack');

  // 1b. Non-admin member sees admin notice and NO settings link or resend button when Slack is unhealthy
  rerender(renderMixed([ghHealthy, slackUnhealthy], 'member'));
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  expect(screen.queryByRole('link', { name: /Kiểm tra kết nối Slack/ })).toBeNull();
  expect(screen.getByText(/báo quản trị viên kiểm tra lại kết nối Slack/)).toBeInTheDocument();

  // 2. R6-02 (P3): GitHub connected + Slack unconfigured -> banner names ONLY Slack as unconfigured, acknowledges GitHub ready
  rerender(renderMixed([ghHealthy, slackUnconfigured]));
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  expect(screen.queryByText(/GitHub và Slack chưa được kết nối/)).toBeNull();
  expect(screen.getByText('Slack chưa được kết nối hoặc chưa có tài nguyên được phép.')).toBeInTheDocument();
  expect(screen.getByText(/GitHub đã sẵn sàng\./)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /Kết nối Slack/ })).toHaveAttribute('href', '/settings#slack');

  // 3. R6-02 (P3): GitHub temporarily_unavailable + Slack healthy -> banner names ONLY GitHub transient outage, acknowledges Slack ready
  rerender(renderMixed([ghTemp, slackHealthy]));
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  expect(screen.queryByText(/GitHub và Slack chưa được kết nối/)).toBeNull();
  expect(screen.getByText('GitHub tạm thời không phản hồi.')).toBeInTheDocument();
  expect(screen.getByText(/Slack đã sẵn sàng\./)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Kiểm tra lại GitHub' })).toBeEnabled();
  expect(screen.queryByRole('link', { name: /Kết nối Slack/ })).toBeNull();

  // 4. Both missing with distinct live states: GitHub temporarily_unavailable + Slack unhealthy
  rerender(renderMixed([ghTemp, slackUnhealthy]));
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  expect(screen.getByText('GitHub tạm thời không phản hồi; Slack hiện không kết nối được.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Kiểm tra lại GitHub' })).toBeEnabled();
  expect(screen.getByRole('link', { name: /Kiểm tra kết nối Slack/ })).toHaveAttribute('href', '/settings#slack');

  // 5. GitHub needs_scope + Slack healthy -> banner reports scope issue for GitHub only, acknowledges Slack ready
  rerender(renderMixed([ghNeedsScope, slackHealthy]));
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  expect(screen.getByText('GitHub chưa chọn phạm vi tài nguyên hoặc chưa đủ quyền truy cập.')).toBeInTheDocument();
  expect(screen.getByText(/Slack đã sẵn sàng\./)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /Chọn repository GitHub/ })).toHaveAttribute('href', '/settings#github-scope');

  // 6. R6-01 (unchecked policy preserved): GitHub connected + Slack unchecked -> neutral 'Chưa kiểm tra' pill AND resend enabled
  rerender(renderMixed([ghHealthy, slackUnchecked]));
  const listUnchecked = screen.getByLabelText('Trạng thái các dịch vụ trong yêu cầu này');
  expect(within(listUnchecked).getByText('Chưa kiểm tra')).toBeInTheDocument();
  expect(screen.getByText('GitHub và Slack đã sẵn sàng cho yêu cầu này.')).toBeInTheDocument();
  const resendUnchecked = screen.getByRole('button', { name: 'Gửi lại yêu cầu' });
  expect(onSendMessage).not.toHaveBeenCalled();
  fireEvent.click(resendUnchecked);
  expect(onSendMessage).toHaveBeenCalledTimes(1);
  expect(onSendMessage).toHaveBeenCalledWith(mixedRequest);

  // 7. Full recovery: GitHub connected + Slack healthy -> resend enabled
  onSendMessage.mockClear();
  rerender(renderMixed([ghHealthy, slackHealthy]));
  expect(screen.getByText('GitHub và Slack đã sẵn sàng cho yêu cầu này.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Gửi lại yêu cầu' })).toBeEnabled();
  unmount();

  // 8. Shared Notion unhealthy is ALSO gated like Slack (not treated as usable just because configured=true)
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('R6N');
  useChatStore.getState().addMessage({ id: 'u-r6n', role: 'user', content: 'Đọc PR nhom/ati và ghi vào Notion' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'GitHub và Notion chưa được kết nối hoặc chưa có tài nguyên được phép.',
        unavailableServices: [
          { id: 'github', name: 'GitHub' },
          { id: 'notion', name: 'Notion' },
        ],
      }),
      undefined,
      'R6N',
    );
  });
  const sharedUnhealthyNotion = {
    id: 'notion',
    name: 'Notion',
    configured: true,
    connected: false,
    connectionStatus: 'unhealthy' as const,
  };
  const notionView = render(renderMixed([ghHealthy, sharedUnhealthyNotion]));
  expect(await screen.findByText('Notion hiện không kết nối được.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  expect(screen.getByRole('link', { name: /Kiểm tra kết nối Notion/ })).toHaveAttribute('href', '/settings#notion');
  notionView.unmount();

  // 9. Single-service transition: GitHub transient refusal turns into genuine reconnect_required after refresh -> clears stale "vẫn còn hiệu lực" copy
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('R6G');
  useChatStore.getState().addMessage({ id: 'u-r6g', role: 'user', content: 'Liệt kê PR mở trên nhom/ati' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'GitHub tạm thời không phản hồi.',
        suggestion: 'Kết nối GitHub của bạn vẫn còn hiệu lực. Hãy thử lại sau ít phút.',
        unavailableServices: [{ id: 'github', name: 'GitHub' }],
      }),
      undefined,
      'R6G',
    );
  });
  const transitionView = render(renderMixed([ghTemp]));
  expect(await screen.findByText('GitHub tạm thời không phản hồi.')).toBeInTheDocument();
  expect(screen.getByText('Kết nối GitHub của bạn vẫn còn hiệu lực. Hãy thử lại sau ít phút.')).toBeInTheDocument();
  transitionView.rerender(renderMixed([ghReconnect]));
  expect(screen.getByText('GitHub cần kết nối lại.')).toBeInTheDocument();
  expect(screen.queryByText(/vẫn còn hiệu lực/)).toBeNull();
  expect(screen.getByRole('link', { name: /Kết nối lại GitHub/ })).toBeInTheDocument();
  transitionView.unmount();
});

it('R7-01: preserves resource permission and policy refusals on connected Sheets, Calendar, Telegram, Notion, Jira, and legacy history until verified resolved', async () => {
  const navigate = vi.fn();
  const onSendMessage = vi.fn();
  const onRefreshServices = vi.fn();

  const renderWithServices = (svcs: any[]) => (
    <Cockpit
      user={user('admin')}
      navigate={navigate}
      services={svcs}
      servicesLoading={false}
      servicesError={null}
      onRefreshServices={onRefreshServices}
      onSendMessage={onSendMessage}
      onNewConversation={() => {}}
      onSelectConversation={() => {}}
      onSettings={() => {}}
      onApprove={() => {}}
      onCancel={() => {}}
      recovery={null}
    />
  );

  // 1. Google Sheets read-only (exact R7-01 reproduction over SSE) with mysheets connected/healthy
  vi.spyOn(apiClient, 'getRuntime').mockResolvedValue({ runtimeMode: 'sandbox', mysheetsEnabled: true, mycalendarEnabled: true } as any);
  useChatStore.getState().setConversationId('R7S');
  useChatStore.getState().addMessage({ id: 'u-r7s', role: 'user', content: 'Thêm dòng vào Bảng Điểm Danh' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'Bảng tính "Bảng Điểm Danh (Chỉ xem)" chỉ cho xem, Planora không thêm dòng được.',
        suggestion: 'Hãy chọn bảng tính bạn có quyền chỉnh sửa, hoặc cấp quyền chỉnh sửa cho tài khoản Google của bạn rồi chọn lại.',
        unavailableServices: [{ id: 'mysheets', name: 'Google Sheets của bạn' }],
        refusalCause: 'resource_permission',
        blockedResource: { serviceId: 'mysheets', resourceId: 'sheet-ro', issue: 'read_only' },
      }),
      undefined,
      'R7S',
    );
  });

  const sheetsRoSvc = {
    id: 'mysheets',
    name: 'Google Sheets của bạn',
    connection: 'personal' as const,
    configured: true,
    connected: true,
    connectionStatus: 'healthy' as const,
    personalStatus: 'connected' as const,
    email: 'alice@gmail.test',
    allowedScope: ['sheet-ro'],
    selectedSpreadsheets: [{ id: 'sheet-ro', title: 'Bảng Điểm Danh (Chỉ xem)', canEdit: false }],
  };
  const sheetsView = render(renderWithServices([sheetsRoSvc]));
  await waitFor(() => expect(apiClient.getRuntime).toHaveBeenCalled());

  expect(screen.getByText('Bảng tính "Bảng Điểm Danh (Chỉ xem)" chỉ cho xem, Planora không thêm dòng được.')).toBeInTheDocument();
  expect(screen.getByText(/Hãy chọn bảng tính bạn có quyền chỉnh sửa/)).toBeInTheDocument();
  expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/)).toBeNull();
  expect(screen.queryByText(/đã được kết nối\. Bạn có thể gửi lại yêu cầu/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  expect(screen.getByRole('link', { name: /Chọn lại bảng tính/ })).toBeInTheDocument();
  const sheetsList = screen.getByLabelText('Trạng thái các dịch vụ trong yêu cầu này');
  expect(within(sheetsList).getByText(/Đã kết nối · Chỉ có quyền xem/)).toBeInTheDocument();
  expect(within(sheetsList).getByText(/Đã kết nối · Chỉ có quyền xem/).parentElement?.className).not.toMatch(/bg-emerald-50/);

  // Once the user grants edit access and re-picks sheet-ro so selectedSpreadsheets has canEdit: true -> verified resolved, unlocks resend
  sheetsView.rerender(
    renderWithServices([
      {
        ...sheetsRoSvc,
        selectedSpreadsheets: [{ id: 'sheet-ro', title: 'Bảng Điểm Danh (Chỉ xem)', canEdit: true }],
      },
    ]),
  );
  expect(await screen.findByRole('button', { name: 'Gửi lại yêu cầu' })).toBeEnabled();
  expect(screen.getByText('Google Sheets của bạn đã sẵn sàng cho yêu cầu này.')).toBeInTheDocument();
  sheetsView.unmount();

  // 2. Google Calendar out-of-scope when mycalendar is connected/healthy
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('R7C');
  useChatStore.getState().addMessage({ id: 'u-r7c', role: 'user', content: 'Tạo lịch họp trên lịch nhóm' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'Lịch "cal-team" không nằm trong danh sách lịch Google Calendar bạn đã cho phép Planora sử dụng.',
        suggestion: 'Hãy chọn thêm lịch này trong phần Cài đặt hoặc chọn một trong các lịch đã được cấp quyền.',
        unavailableServices: [{ id: 'mycalendar', name: 'Google Calendar của bạn' }],
        refusalCause: 'resource_permission',
        blockedResource: { serviceId: 'mycalendar', resourceId: 'cal-team', issue: 'out_of_scope' },
      }),
      undefined,
      'R7C',
    );
  });
  const calConnectedSvc = {
    id: 'mycalendar',
    name: 'Google Calendar của bạn',
    connection: 'personal' as const,
    configured: true,
    connected: true,
    connectionStatus: 'healthy' as const,
    personalStatus: 'connected' as const,
    email: 'alice@gmail.test',
    allowedScope: ['primary'],
  };
  const calView = render(renderWithServices([calConnectedSvc]));
  expect(await screen.findByText(/Lịch "cal-team" không nằm trong danh sách lịch/)).toBeInTheDocument();
  expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  const reselectCal = screen.getByRole('link', { name: /Chọn lại lịch Google Calendar/ });
  fireEvent.click(reselectCal);
  expect(navigate).toHaveBeenCalledWith(expect.stringContaining('/connections/mycalendar/callback?mode=select'));

  // After adding cal-team to allowedScope -> verified resolved, unlocks resend
  calView.rerender(renderWithServices([{ ...calConnectedSvc, allowedScope: ['primary', 'cal-team'] }]));
  expect(await screen.findByRole('button', { name: 'Gửi lại yêu cầu' })).toBeEnabled();
  calView.unmount();

  // 3. Telegram out-of-scope when telegram is connected/healthy
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('R7T');
  useChatStore.getState().addMessage({ id: 'u-r7t', role: 'user', content: 'Gửi báo cáo lên nhóm Telegram khác' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'Cuộc trò chuyện Telegram (-100999) không nằm trong phạm vi bạn đã chọn.',
        suggestion: 'Hãy chọn thêm cuộc trò chuyện hoặc nhóm này trong trang Kết nối dịch vụ, rồi thử lại.',
        unavailableServices: [{ id: 'telegram', name: 'Telegram' }],
        refusalCause: 'resource_permission',
        blockedResource: { serviceId: 'telegram', resourceId: '-100999', issue: 'out_of_scope' },
      }),
      undefined,
      'R7T',
    );
  });
  const tgConnectedSvc = {
    id: 'telegram',
    name: 'Telegram',
    connection: 'personal' as const,
    configured: true,
    connected: true,
    connectionStatus: 'healthy' as const,
    personalStatus: 'connected' as const,
    username: 'alice_tg',
    allowedScope: ['111'],
  };
  const tgView = render(renderWithServices([tgConnectedSvc]));
  expect(await screen.findByText('Cuộc trò chuyện Telegram (-100999) không nằm trong phạm vi bạn đã chọn.')).toBeInTheDocument();
  expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  const reselectTg = screen.getByRole('link', { name: /Chọn lại chat Telegram/ });
  fireEvent.click(reselectTg);
  expect(navigate).toHaveBeenCalledWith('/settings#telegram');

  // After adding -100999 to allowedScope -> verified resolved, unlocks resend
  tgView.rerender(renderWithServices([{ ...tgConnectedSvc, allowedScope: ['111', '-100999'] }]));
  expect(await screen.findByRole('button', { name: 'Gửi lại yêu cầu' })).toBeEnabled();
  tgView.unmount();

  // 4. Notion out-of-scope when personal Notion is connected/healthy (case-insensitive databaseId match on resolve)
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('R7N');
  useChatStore.getState().addMessage({ id: 'u-r7n', role: 'user', content: 'Ghi vào database Notion bí mật' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'Database Notion (22222222-2222-2222-2222-222222222222) không nằm trong phạm vi bạn đã chọn.',
        suggestion: 'Hãy chọn thêm database này trong trang Kết nối dịch vụ, rồi thử lại.',
        unavailableServices: [{ id: 'notion', name: 'Notion' }],
        refusalCause: 'resource_permission',
        blockedResource: { serviceId: 'notion', resourceId: '22222222-2222-2222-2222-222222222222', issue: 'out_of_scope' },
      }),
      undefined,
      'R7N',
    );
  });
  const notionConnectedSvc = {
    id: 'notion',
    name: 'Notion',
    connection: 'personal' as const,
    configured: true,
    connected: true,
    connectionStatus: 'healthy' as const,
    personalStatus: 'connected' as const,
    workspaceName: 'Alice Notion',
    allowedScope: ['11111111-1111-1111-1111-111111111111'],
  };
  const notionView = render(renderWithServices([notionConnectedSvc]));
  expect(await screen.findByText('Database Notion (22222222-2222-2222-2222-222222222222) không nằm trong phạm vi bạn đã chọn.')).toBeInTheDocument();
  expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  expect(screen.getByRole('link', { name: /Chọn lại database Notion/ })).toBeInTheDocument();

  notionView.rerender(
    renderWithServices([
      { ...notionConnectedSvc, allowedScope: ['11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'.toUpperCase()] },
    ]),
  );
  expect(await screen.findByRole('button', { name: 'Gửi lại yêu cầu' })).toBeEnabled();
  notionView.unmount();

  // 5. Legacy persisted DB message (without refusalCause) for Sheets read-only still fails closed safely
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('R7L');
  vi.mocked(apiClient.getConversation).mockResolvedValue({
    conversation: { id: 'R7L' },
    messages: [
      { id: 'u-l', role: 'user', content: 'Thêm dòng vào bảng cũ' },
      {
        id: 'r-l',
        role: 'assistant',
        content: 'Từ chối yêu cầu: Bảng tính "Legacy RO" chỉ cho xem, Planora không thêm dòng được.',
        metadata: {
          type: 'refusal',
          reason: 'Bảng tính "Legacy RO" chỉ cho xem, Planora không thêm dòng được.',
          suggestion: 'Hãy chọn bảng tính bạn có quyền chỉnh sửa.',
          unavailableServices: [{ id: 'mysheets', name: 'Google Sheets của bạn' }],
        },
      },
    ],
  } as never);
  await loadConversationHistory('R7L', () => true);
  const legacyView = render(renderWithServices([sheetsRoSvc]));
  expect(await screen.findByText('Bảng tính "Legacy RO" chỉ cho xem, Planora không thêm dòng được.')).toBeInTheDocument();
  expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  legacyView.unmount();

  // 6. Policy-restricted refusal (Jira G2A LLM egress off) stays fail-closed even if myjira is connected
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('R7J');
  useChatStore.getState().addMessage({ id: 'u-r7j', role: 'user', content: 'Tìm issue Jira' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'JIRA_LLM_EGRESS_DISABLED_IN_G2A: Trợ lý AI hội thoại cho Jira đang tạm tắt.',
        suggestion: 'Bạn vẫn có thể tra cứu tại Cài đặt.',
        unavailableServices: [{ id: 'myjira', name: 'Jira' }],
        refusalCause: 'policy_restricted',
      }),
      undefined,
      'R7J',
    );
  });
  const jiraConnectedSvc = {
    id: 'myjira',
    name: 'Jira',
    connection: 'personal' as const,
    configured: true,
    connected: true,
    connectionStatus: 'healthy' as const,
    personalStatus: 'connected' as const,
  };
  const jiraView = render(renderWithServices([jiraConnectedSvc]));
  expect(await screen.findByText('JIRA_LLM_EGRESS_DISABLED_IN_G2A: Trợ lý AI hội thoại cho Jira đang tạm tắt.')).toBeInTheDocument();
  expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  jiraView.unmount();

  // 7. MyJira missing_write_scope -> preserves backend copy, badge "Thiếu quyền ghi", CTA to /settings#jira, fails closed (no resend)
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('R7JW');
  useChatStore.getState().addMessage({ id: 'u-r7jw', role: 'user', content: 'Tạo issue Jira mới' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'Kết nối Jira hiện tại chỉ có quyền đọc; chưa có quyền ghi (write:jira-work).',
        suggestion: 'Hãy vào Cài đặt > Kết nối dịch vụ > Jira và bấm Cấp lại quyền ghi Jira để thực hiện thao tác này.',
        unavailableServices: [{ id: 'myjira', name: 'Jira' }],
        refusalCause: 'resource_permission',
        blockedResource: { serviceId: 'myjira', issue: 'missing_write_scope' },
      }),
      undefined,
      'R7JW',
    );
  });
  const jiraWriteView = render(renderWithServices([jiraConnectedSvc]));
  expect(await screen.findByText(/Kết nối Jira hiện tại chỉ có quyền đọc/)).toBeInTheDocument();
  expect(screen.getByText(/Đã kết nối · Thiếu quyền ghi/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  const jiraScopeLink = screen.getByRole('link', { name: /Kiểm tra quyền Atlassian Jira/ });
  fireEvent.click(jiraScopeLink);
  expect(navigate).toHaveBeenCalledWith('/settings#jira');
  jiraWriteView.unmount();

  // 8. Sheets out_of_scope + selectedSpreadsheets undefined fail-closed + disconnecting afterwards shows reconnect link
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('R7SO');
  useChatStore.getState().addMessage({ id: 'u-r7so', role: 'user', content: 'Đọc bảng tính ngoài phạm vi' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'Bảng tính "sheet-foreign" không nằm trong danh sách bảng tính Google Sheets bạn đã cho phép Planora sử dụng.',
        suggestion: 'Hãy chọn thêm bảng tính này bằng Google Picker.',
        unavailableServices: [{ id: 'mysheets', name: 'Google Sheets của bạn' }],
        refusalCause: 'resource_permission',
        blockedResource: { serviceId: 'mysheets', resourceId: 'sheet-foreign', issue: 'out_of_scope', requiredAccess: 'read' },
      }),
      undefined,
      'R7SO',
    );
  });
  const sheetsOosView = render(renderWithServices([{ ...sheetsRoSvc, selectedSpreadsheets: undefined }]));
  expect(await screen.findByText(/Bảng tính "sheet-foreign" không nằm trong danh sách/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  // Disconnect mysheets -> switches cleanly to reconnect link, still no resend
  sheetsOosView.rerender(
    renderWithServices([{ ...sheetsRoSvc, personalStatus: 'not_connected', connected: false, configured: false, connectionStatus: 'unconfigured' }]),
  );
  expect(screen.getByRole('link', { name: /Kết nối Google Sheets/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  // Reconnect with sheet-foreign in allowedScope -> verified resolved, unlocks resend
  sheetsOosView.rerender(
    renderWithServices([{ ...sheetsRoSvc, allowedScope: ['sheet-ro', 'sheet-foreign'] }]),
  );
  expect(await screen.findByRole('button', { name: 'Gửi lại yêu cầu' })).toBeEnabled();
  sheetsOosView.unmount();

  // A write requires edit permission on the target, even after the Picker adds it.
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('R8SW');
  useChatStore.getState().addMessage({ id: 'u-r8sw', role: 'user', content: 'Thêm dòng vào sheet-foreign' });
  const writeBlock = {
    serviceId: 'mysheets', resourceId: 'sheet-foreign', issue: 'out_of_scope', requiredAccess: 'write',
  };
  act(() => handleSSEEvent('refusal', JSON.stringify({
    reason: 'Bảng tính "sheet-foreign" không nằm trong danh sách bảng tính được phép.',
    unavailableServices: [{ id: 'mysheets', name: 'Google Sheets của bạn' }],
    refusalCause: 'resource_permission',
    blockedResource: writeBlock,
  }), undefined, 'R8SW'));
  const writeView = render(renderWithServices([sheetsRoSvc]));
  expect(await screen.findByText(/Bảng tính "sheet-foreign"/)).toBeInTheDocument();
  const picked = {
    ...sheetsRoSvc,
    allowedScope: ['sheet-ro', 'sheet-foreign'],
    selectedSpreadsheets: [
      { id: 'sheet-ro', title: 'Khác', canEdit: true },
      { id: 'sheet-foreign', title: 'Báo cáo', canEdit: false },
    ],
  };
  writeView.rerender(renderWithServices([picked]));
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/)).toBeNull();
  expect(screen.getByText(/Chỉ có quyền xem/)).toBeInTheDocument();
  expect(useChatStore.getState().messages.at(-1)?.metadata?.blockedResource).toEqual(writeBlock);
  writeView.rerender(renderWithServices([{ ...picked, selectedSpreadsheets: undefined }]));
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  writeView.rerender(renderWithServices([{
    ...picked, selectedSpreadsheets: [{ id: 'sheet-foreign', title: 'Báo cáo', canEdit: true }],
  }]));
  expect(screen.getByRole('button', { name: 'Gửi lại yêu cầu' })).toBeEnabled();
  expect(onSendMessage).not.toHaveBeenCalled();
  writeView.unmount();

  // 9. Legacy persisted Jira DB refusals (without refusalCause) fail closed safely when myjira is connected
  for (const legacyCase of [
    {
      id: 'L-PROJ',
      reason: "Project 'ATI' không tồn tại hoặc chưa được chọn trong workspace.",
      expectedBadge: /Ngoài phạm vi đã chọn/,
    },
    {
      id: 'L-SITE',
      reason: "Bạn chưa được cấp quyền truy cập Jira site 'site-1'.",
      expectedBadge: /Ngoài phạm vi đã chọn/,
    },
    {
      id: 'L-WRITE',
      reason: 'Kết nối Jira hiện tại chỉ có quyền đọc; chưa có quyền ghi (write:jira-work).',
      expectedBadge: /Thiếu quyền ghi/,
    },
    {
      id: 'L-CTX',
      reason: 'Hội thoại không ở trong ngữ cảnh Jira hợp lệ của tổ chức.',
      expectedBadge: /Bị giới hạn theo chính sách/,
    },
  ]) {
    useChatStore.getState().reset();
    useChatStore.getState().setConversationId(legacyCase.id);
    vi.mocked(apiClient.getConversation).mockResolvedValue({
      conversation: { id: legacyCase.id },
      messages: [
        { id: `u-${legacyCase.id}`, role: 'user', content: 'Cập nhật Jira' },
        {
          id: `r-${legacyCase.id}`,
          role: 'assistant',
          content: `Từ chối yêu cầu: ${legacyCase.reason}`,
          metadata: {
            type: 'refusal',
            reason: legacyCase.reason,
            unavailableServices: [{ id: 'myjira', name: 'Jira' }],
          },
        },
      ],
    } as never);
    await loadConversationHistory(legacyCase.id, () => true);
    const v = render(renderWithServices([jiraConnectedSvc]));
    expect(await screen.findByText(legacyCase.reason)).toBeInTheDocument();
    expect(screen.getByText(legacyCase.expectedBadge)).toBeInTheDocument();
    expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
    v.unmount();
  }

  // 10. Org-Notion policy_restricted hides BOTH resend and "Chọn lại database Notion" even when personal Notion is connected
  useChatStore.getState().reset();
  useChatStore.getState().setConversationId('R7NP');
  useChatStore.getState().addMessage({ id: 'u-r7np', role: 'user', content: 'Bình luận Notion trong Org' });
  act(() => {
    handleSSEEvent(
      'refusal',
      JSON.stringify({
        reason: 'Công cụ Notion cá nhân chỉ khả dụng ở Không gian cá nhân.',
        suggestion: 'Hãy chuyển sang Không gian cá nhân hoặc dùng kết nối Notion dùng chung của nhóm.',
        unavailableServices: [{ id: 'notion', name: 'Notion' }],
        refusalCause: 'policy_restricted',
      }),
      undefined,
      'R7NP',
    );
  });
  const orgNotionView = render(renderWithServices([notionConnectedSvc]));
  expect(await screen.findByText('Công cụ Notion cá nhân chỉ khả dụng ở Không gian cá nhân.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
  expect(screen.queryByRole('link', { name: /Chọn lại database Notion/ })).toBeNull();
  orgNotionView.unmount();
});

it('checks all sheet permissions on stream and history', async () => {
  const navigate = vi.fn();
  const onSendMessage = vi.fn();
  const onRefreshServices = vi.fn();

  vi.spyOn(apiClient, 'getRuntime').mockResolvedValue({
    runtimeMode: 'sandbox',
    mysheetsEnabled: true,
    mycalendarEnabled: true,
  } as any);

  const renderWithServices = (svcs: any[]) => (
    <Cockpit
      user={user('admin')}
      navigate={navigate}
      services={svcs}
      servicesLoading={false}
      servicesError={null}
      onRefreshServices={onRefreshServices}
      onSendMessage={onSendMessage}
      onNewConversation={() => {}}
      onSelectConversation={() => {}}
      onSettings={() => {}}
      onApprove={() => {}}
      onCancel={() => {}}
      recovery={null}
    />
  );

  const baseSvc = {
    id: 'mysheets',
    name: 'Google Sheets của bạn',
    connection: 'personal' as const,
    configured: true,
    connected: true,
    connectionStatus: 'healthy' as const,
    personalStatus: 'connected' as const,
    email: 'alice@gmail.test',
    allowedScope: ['sheet-ro'],
    selectedSpreadsheets: [{ id: 'sheet-ro', title: 'Bảng B (Chỉ xem)', canEdit: false }],
  };

  const multiRefusalPayload = {
    reason: 'Bảng tính "sheet-foreign" không nằm trong danh sách bảng tính Google Sheets bạn đã cho phép Planora sử dụng.',
    suggestion: 'Hãy chọn thêm bảng tính này bằng Google Picker hoặc chọn một trong các bảng tính đã được cấp quyền.',
    unavailableServices: [{ id: 'mysheets', name: 'Google Sheets của bạn' }],
    refusalCause: 'resource_permission' as const,
    blockedResource: {
      serviceId: 'mysheets',
      resourceId: 'sheet-foreign',
      issue: 'out_of_scope' as const,
      requiredAccess: 'read' as const,
      sheetRequirements: {
        complete: true,
        targets: [
          { resourceId: 'sheet-foreign', requiredAccess: 'read' as const },
          { resourceId: 'sheet-ro', requiredAccess: 'write' as const },
        ],
      },
    },
  };

  // Run the full A+B lifecycle through BOTH SSE stream and loadConversationHistory
  for (const mode of ['sse', 'history'] as const) {
    const convId = `R9-MULTI-${mode}`;
    useChatStore.getState().reset();
    useChatStore.getState().setConversationId(convId);

    if (mode === 'sse') {
      useChatStore.getState().addMessage({ id: `u-${convId}`, role: 'user', content: 'Đọc A rồi ghi B' });
      act(() => {
        handleSSEEvent('refusal', JSON.stringify(multiRefusalPayload), undefined, convId);
      });
    } else {
      vi.mocked(apiClient.getConversation).mockResolvedValue({
        conversation: { id: convId },
        messages: [
          { id: `u-${convId}`, role: 'user', content: 'Đọc A rồi ghi B' },
          {
            id: `r-${convId}`,
            role: 'assistant',
            content: `Từ chối yêu cầu: ${multiRefusalPayload.reason}\nGợi ý: ${multiRefusalPayload.suggestion}`,
            metadata: { type: 'refusal', ...multiRefusalPayload },
          },
        ],
      } as never);
      await loadConversationHistory(convId, () => true);
    }

    const view = render(renderWithServices([baseSvc]));
    expect(await screen.findByText(/Bảng tính "sheet-foreign"/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
    expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/i)).toBeNull();

    // 1. Add ONLY A (B is still read-only) -> no retry, no ready banner, guidance switches to edit permission
    const addedAOnly = {
      ...baseSvc,
      allowedScope: ['sheet-ro', 'sheet-foreign'],
      selectedSpreadsheets: [
        { id: 'sheet-ro', title: 'Bảng B (Chỉ xem)', canEdit: false },
        { id: 'sheet-foreign', title: 'Bảng A', canEdit: false },
      ],
    };
    view.rerender(renderWithServices([addedAOnly]));
    expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
    expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/i)).toBeNull();
    expect(screen.getByText(/quyền chỉnh sửa/i)).toBeInTheDocument();
    expect(screen.queryByText(/chọn thêm bảng tính này/i)).toBeNull();

    // 2. Grant edit to unrelated C -> still blocked
    view.rerender(
      renderWithServices([
        {
          ...addedAOnly,
          allowedScope: ['sheet-ro', 'sheet-foreign', 'sheet-c'],
          selectedSpreadsheets: [
            ...addedAOnly.selectedSpreadsheets,
            { id: 'sheet-c', title: 'Bảng C', canEdit: true },
          ],
        },
      ]),
    );
    expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
    expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/i)).toBeNull();

    // 3. Grant edit to B itself while A remains in scope -> retry button appears exactly once
    const bothSatisfied = {
      ...baseSvc,
      allowedScope: ['sheet-ro', 'sheet-foreign'],
      selectedSpreadsheets: [
        { id: 'sheet-ro', title: 'Bảng B', canEdit: true },
        { id: 'sheet-foreign', title: 'Bảng A', canEdit: false },
      ],
    };
    view.rerender(renderWithServices([bothSatisfied]));
    expect(screen.getAllByRole('button', { name: 'Gửi lại yêu cầu' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Gửi lại yêu cầu' })).toBeEnabled();

    // 4. Remove A from allowedScope while B stays writable -> retry button disappears immediately
    view.rerender(
      renderWithServices([
        {
          ...baseSvc,
          allowedScope: ['sheet-ro'],
          selectedSpreadsheets: [{ id: 'sheet-ro', title: 'Bảng B', canEdit: true }],
        },
      ]),
    );
    expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
    expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/i)).toBeNull();
    view.unmount();
  }

  // Edge case A: two sheets both out_of_scope
  {
    const convId = 'R9-DUAL-OOS';
    useChatStore.getState().reset();
    useChatStore.getState().setConversationId(convId);
    useChatStore.getState().addMessage({ id: 'u1', role: 'user', content: 'Đọc A và B' });
    act(() => {
      handleSSEEvent(
        'refusal',
        JSON.stringify({
          reason: 'Bảng tính "sheet-a" ngoài phạm vi.',
          suggestion: 'Hãy chọn bảng tính bằng Google Picker.',
          unavailableServices: [{ id: 'mysheets', name: 'Google Sheets của bạn' }],
          refusalCause: 'resource_permission',
          blockedResource: {
            serviceId: 'mysheets',
            resourceId: 'sheet-a',
            issue: 'out_of_scope',
            requiredAccess: 'read',
            sheetRequirements: {
              complete: true,
              targets: [
                { resourceId: 'sheet-a', requiredAccess: 'read' },
                { resourceId: 'sheet-b', requiredAccess: 'read' },
              ],
            },
          },
        }),
        undefined,
        convId,
      );
    });
    const v = render(
      renderWithServices([
        {
          ...baseSvc,
          allowedScope: ['sheet-a'],
          selectedSpreadsheets: [{ id: 'sheet-a', title: 'A', canEdit: false }],
        },
      ]),
    );
    expect(await screen.findByText(/Vẫn còn bảng tính trong yêu cầu này/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
    expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/i)).toBeNull();
    v.rerender(
      renderWithServices([
        {
          ...baseSvc,
          allowedScope: ['sheet-a', 'sheet-b'],
          selectedSpreadsheets: [
            { id: 'sheet-a', title: 'A', canEdit: false },
            { id: 'sheet-b', title: 'B', canEdit: false },
          ],
        },
      ]),
    );
    expect(await screen.findAllByRole('button', { name: 'Gửi lại yêu cầu' })).toHaveLength(1);
    v.unmount();
  }

  // Edge case B: two read-only sheets needing write
  {
    const convId = 'R9-DUAL-RO';
    useChatStore.getState().reset();
    useChatStore.getState().setConversationId(convId);
    useChatStore.getState().addMessage({ id: 'u1', role: 'user', content: 'Ghi B1 và B2' });
    act(() => {
      handleSSEEvent(
        'refusal',
        JSON.stringify({
          reason: 'Bảng tính "B1" chỉ cho xem, Planora không thêm dòng được.',
          suggestion: 'Hãy cấp quyền chỉnh sửa.',
          unavailableServices: [{ id: 'mysheets', name: 'Google Sheets của bạn' }],
          refusalCause: 'resource_permission',
          blockedResource: {
            serviceId: 'mysheets',
            resourceId: 'sheet-b1',
            issue: 'read_only',
            requiredAccess: 'write',
            sheetRequirements: {
              complete: true,
              targets: [
                { resourceId: 'sheet-b1', requiredAccess: 'write' },
                { resourceId: 'sheet-b2', requiredAccess: 'write' },
              ],
            },
          },
        }),
        undefined,
        convId,
      );
    });
    const v = render(
      renderWithServices([
        {
          ...baseSvc,
          allowedScope: ['sheet-b1', 'sheet-b2'],
          selectedSpreadsheets: [
            { id: 'sheet-b1', title: 'B1', canEdit: true },
            { id: 'sheet-b2', title: 'B2', canEdit: false },
          ],
        },
      ]),
    );
    expect(await screen.findByText(/Bảng tính cần ghi hiện chỉ có quyền xem/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' })).toBeNull();
    expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/i)).toBeNull();
    v.rerender(
      renderWithServices([
        {
          ...baseSvc,
          allowedScope: ['sheet-b1', 'sheet-b2'],
          selectedSpreadsheets: [
            { id: 'sheet-b1', title: 'B1', canEdit: true },
            { id: 'sheet-b2', title: 'B2', canEdit: true },
          ],
        },
      ]),
    );
    expect(await screen.findAllByRole('button', { name: 'Gửi lại yêu cầu' })).toHaveLength(1);
    v.unmount();
  }

  // Edge case C: read + write on same ID, missing canEdit, malformed/empty sheetRequirements, and legacy history without requiredAccess
  const failClosedCases: Array<{ id: string; via: 'sse' | 'history'; blockedResource: any; svc: any }> = [
    {
      id: 'R9-SAME-ID-RW',
      via: 'sse',
      blockedResource: {
        serviceId: 'mysheets',
        resourceId: 'sheet-a',
        issue: 'out_of_scope',
        requiredAccess: 'write',
      },
      svc: {
        ...baseSvc,
        allowedScope: ['sheet-a'],
        selectedSpreadsheets: [{ id: 'sheet-a', title: 'A', canEdit: false }],
      },
    },
    {
      id: 'R9-MISSING-CANEDIT',
      via: 'sse',
      blockedResource: multiRefusalPayload.blockedResource,
      svc: {
        ...baseSvc,
        allowedScope: ['sheet-ro', 'sheet-foreign'],
        selectedSpreadsheets: [{ id: 'sheet-foreign', title: 'A', canEdit: true }], // sheet-ro missing from selectedSpreadsheets
      },
    },
    {
      id: 'R9-EMPTY-TARGETS-SSE',
      via: 'sse',
      blockedResource: {
        serviceId: 'mysheets',
        resourceId: 'sheet-foreign',
        issue: 'out_of_scope',
        requiredAccess: 'read',
        sheetRequirements: { complete: true, targets: [] },
      },
      svc: {
        ...baseSvc,
        allowedScope: ['sheet-ro', 'sheet-foreign'],
        selectedSpreadsheets: [
          { id: 'sheet-ro', title: 'B', canEdit: true },
          { id: 'sheet-foreign', title: 'A', canEdit: true },
        ],
      },
    },
    {
      id: 'R9-MALFORMED-ITEM-SSE',
      via: 'sse',
      blockedResource: {
        serviceId: 'mysheets',
        resourceId: 'sheet-foreign',
        issue: 'out_of_scope',
        requiredAccess: 'read',
        sheetRequirements: {
          complete: true,
          targets: [
            { resourceId: 'sheet-foreign', requiredAccess: 'read' },
            { resourceId: '', requiredAccess: 'write' },
          ],
        },
      },
      svc: {
        ...baseSvc,
        allowedScope: ['sheet-ro', 'sheet-foreign'],
        selectedSpreadsheets: [
          { id: 'sheet-ro', title: 'B', canEdit: true },
          { id: 'sheet-foreign', title: 'A', canEdit: true },
        ],
      },
    },
    {
      id: 'R9-MALFORMED-HISTORY',
      via: 'history',
      blockedResource: {
        serviceId: 'mysheets',
        resourceId: 'sheet-foreign',
        issue: 'out_of_scope',
        requiredAccess: 'read',
        sheetRequirements: {
          complete: true,
          targets: [
            { resourceId: 'sheet-foreign', requiredAccess: 'read' },
            { resourceId: 'sheet-ro', requiredAccess: 'invalid_mode' },
          ],
        },
      },
      svc: {
        ...baseSvc,
        allowedScope: ['sheet-ro', 'sheet-foreign'],
        selectedSpreadsheets: [
          { id: 'sheet-ro', title: 'B', canEdit: true },
          { id: 'sheet-foreign', title: 'A', canEdit: true },
        ],
      },
    },
    {
      id: 'R9-MISSING-PRIMARY-IN-TARGETS',
      via: 'history',
      blockedResource: {
        serviceId: 'mysheets',
        resourceId: 'sheet-foreign',
        issue: 'out_of_scope',
        requiredAccess: 'write',
        sheetRequirements: {
          complete: true,
          targets: [{ resourceId: 'sheet-foreign', requiredAccess: 'read' }], // weaker than primary write!
        },
      },
      svc: {
        ...baseSvc,
        allowedScope: ['sheet-foreign'],
        selectedSpreadsheets: [{ id: 'sheet-foreign', title: 'A', canEdit: false }],
      },
    },
    {
      id: 'R9-LEGACY-NO-REQ-ACCESS',
      via: 'history',
      blockedResource: {
        serviceId: 'mysheets',
        resourceId: 'sheet-foreign',
        issue: 'out_of_scope',
      },
      svc: {
        ...baseSvc,
        allowedScope: ['sheet-foreign'],
        selectedSpreadsheets: [{ id: 'sheet-foreign', title: 'A', canEdit: false }],
      },
    },
  ];

  for (const tc of failClosedCases) {
    useChatStore.getState().reset();
    useChatStore.getState().setConversationId(tc.id);
    if (tc.via === 'sse') {
      useChatStore.getState().addMessage({ id: `u-${tc.id}`, role: 'user', content: 'Thao tác bảng tính' });
      act(() => {
        handleSSEEvent(
          'refusal',
          JSON.stringify({
            reason: 'Bảng tính ngoài phạm vi.',
            suggestion: 'Hãy chọn bảng tính.',
            unavailableServices: [{ id: 'mysheets', name: 'Google Sheets của bạn' }],
            refusalCause: 'resource_permission',
            blockedResource: tc.blockedResource,
          }),
          undefined,
          tc.id,
        );
      });
    } else {
      vi.mocked(apiClient.getConversation).mockResolvedValue({
        conversation: { id: tc.id },
        messages: [
          { id: `u-${tc.id}`, role: 'user', content: 'Thao tác bảng tính' },
          {
            id: `r-${tc.id}`,
            role: 'assistant',
            content: 'Từ chối yêu cầu: Bảng tính ngoài phạm vi.',
            metadata: {
              type: 'refusal',
              reason: 'Bảng tính ngoài phạm vi.',
              suggestion: 'Hãy chọn bảng tính.',
              unavailableServices: [{ id: 'mysheets', name: 'Google Sheets của bạn' }],
              refusalCause: 'resource_permission',
              blockedResource: tc.blockedResource,
            },
          },
        ],
      } as never);
      await loadConversationHistory(tc.id, () => true);
    }
    const v = render(renderWithServices([tc.svc]));
    expect(await screen.findByText(/Google Sheets của bạn/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Gửi lại yêu cầu' }), tc.id).toBeNull();
    expect(screen.queryByText(/đã sẵn sàng cho yêu cầu này/i), tc.id).toBeNull();
    v.unmount();
  }

  expect(onSendMessage).not.toHaveBeenCalled();
});

