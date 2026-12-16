/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Workspace } from '../../src/components/Workspace';
import { SlackProposalCard } from '../../src/components/slack/SlackProposalCard';
import { loadConversationHistory } from '../../src/hooks/use-conversation-history';
import { handleSSEEvent, resetSSEState } from '../../src/hooks/use-sse';
import { apiClient } from '../../src/services/api-client';
import { authStorage } from '../../src/services/auth-storage';
import { slackAssistantApi, type SlackProposalViewDto } from '../../src/services/slack-assistant';
import { useChatStore } from '../../src/store/chat-store';
import type { ActivePlan } from '../../src/types';

vi.mock('../../src/hooks/use-sse', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/hooks/use-sse')>();
  return { ...actual, useSSE: vi.fn(() => ({ disconnected: false })) };
});

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

const samplePlan = (overrides: Partial<ActivePlan> = {}): ActivePlan => ({
  id: 'plan-1',
  summary: 'Tạo thẻ theo dõi tiến độ',
  steps: [
    {
      id: 'step_1',
      tool: 'trello.create_card',
      description: 'Tạo thẻ công việc',
      args: { listId: 'list_1', title: 'Task 1' },
    },
  ],
  ...overrides,
});

describe('Task 1D web: planHash preview -> approve end-to-end propagation', () => {
  beforeEach(() => {
    useChatStore.getState().reset();
    resetSSEState();
    authStorage.clearStoredTokens();
    authStorage.setStoredTokens({
      accessToken: 'token-test',
      user: { id: 'u1', email: 'u1@example.test', name: 'Tester' },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    authStorage.clearStoredTokens();
    useChatStore.getState().reset();
    resetSSEState();
  });

  it('hydrates and preserves planHash from SSE plan_preview onto activePlan and persisted plan message metadata', () => {
    useChatStore.getState().setConversationId('conv-sse-1');

    act(() => {
      handleSSEEvent(
        'plan_preview',
        JSON.stringify({
          planId: 'plan-sse-1',
          planHash: HASH_A,
          plan: {
            summary: 'Kế hoạch qua SSE',
            steps: samplePlan().steps,
          },
        }),
        1,
        'conv-sse-1',
      );
    });

    const state = useChatStore.getState();
    expect(state.activePlan?.id).toBe('plan-sse-1');
    expect(state.activePlan?.planHash).toBe(HASH_A);
    const planMsg = state.messages.find((m) => m.metadata?.type === 'plan');
    expect(planMsg?.metadata?.planHash).toBe(HASH_A);
    expect(planMsg?.metadata?.plan?.planHash).toBe(HASH_A);
  });

  it('hydrates planHash from GET /plans/active and falls back to persisted type=plan message metadata when activePlan lacks planHash', async () => {
    const convId = 'conv-hist-1';
    useChatStore.getState().setConversationId(convId);

    vi.spyOn(apiClient, 'getConversation').mockResolvedValue({
      conversation: { id: convId, title: 'History' },
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          content: 'Kế hoạch: Demo',
          metadata: {
            type: 'plan',
            planId: 'plan-hist-1',
            planHash: HASH_A,
            plan: samplePlan({ id: 'plan-hist-1' }),
          },
        },
      ],
    });
    vi.spyOn(apiClient, 'getActivePlan').mockResolvedValue(
      samplePlan({ id: 'plan-hist-1', status: 'pending', planHash: HASH_B }),
    );
    vi.spyOn(apiClient, 'getLatestExecutionSnapshot').mockResolvedValue(null);

    await loadConversationHistory(convId, () => true);

    expect(useChatStore.getState().activePlan?.planHash).toBe(HASH_B);
    expect(useChatStore.getState().messages[0]?.metadata?.planHash).toBe(HASH_A);

    // Fallback: if /plans/active lacks planHash, hydrate from persisted message metadata (never compute client-side)
    useChatStore.getState().reset();
    useChatStore.getState().setConversationId(convId);
    vi.mocked(apiClient.getActivePlan).mockResolvedValue(
      samplePlan({ id: 'plan-hist-1', status: 'pending' }),
    );
    await loadConversationHistory(convId, () => true);
    expect(useChatStore.getState().activePlan?.planHash).toBe(HASH_A);
  });

  it('apiClient.approvePlan sends { planHash } JSON body when provided and omits body when omitted', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ success: true, status: 200, planId: 'plan-1' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    await apiClient.approvePlan('plan-1', HASH_A);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url1, init1] = fetchMock.mock.calls[0]!;
    expect(url1).toBe('/api/plans/plan-1/approve');
    expect(init1?.method).toBe('POST');
    expect(init1?.body).toBe(JSON.stringify({ planHash: HASH_A }));
    expect(new Headers(init1?.headers).get('Content-Type')).toBe('application/json');

    await apiClient.approvePlan('plan-1');
    const [, init2] = fetchMock.mock.calls[1]!;
    expect(init2?.body).toBeUndefined();
  });

  it('Workspace sends activePlan.planHash on Approve and refreshes active preview without guessing hash when planHash is missing', async () => {
    vi.spyOn(apiClient, 'getRuntime').mockResolvedValue({ runtimeMode: 'live' });
    vi.spyOn(apiClient, 'getServices').mockResolvedValue({ services: [], canConfigure: false });
    vi.spyOn(apiClient, 'getConversations').mockResolvedValue({ conversations: [] });
    vi.spyOn(apiClient, 'getConversation').mockResolvedValue({
      conversation: { id: 'conv-ws-1', title: 'Test' },
      messages: [],
    });
    vi.spyOn(apiClient, 'getLatestExecutionSnapshot').mockResolvedValue(null);

    const refreshedPlan = samplePlan({ id: 'plan-ws-1', status: 'pending', planHash: HASH_B });
    const getActivePlanSpy = vi.spyOn(apiClient, 'getActivePlan').mockResolvedValue(refreshedPlan);
    const approvePlanSpy = vi
      .spyOn(apiClient, 'approvePlan')
      .mockResolvedValue({ success: true, status: 200, planId: 'plan-ws-1' });

    // Start with stale cached preview missing planHash
    useChatStore.setState({
      conversationId: 'conv-ws-1',
      activePlan: samplePlan({ id: 'plan-ws-1' }),
      planStatus: 'preview',
    });

    render(
      <Workspace
        authToken="token-test"
        user={{ id: 'u1', email: 'u1@example.test', name: 'Tester' }}
        authError={null}
        onClearAuthError={() => {}}
        onLogout={() => {}}
        route={{ kind: 'conversation', conversationId: 'conv-ws-1' }}
        navigate={() => {}}
      />,
    );

    // 1. Clicking Approve when planHash is missing MUST NOT call approvePlan; it reloads getActivePlan and asks user to confirm again
    fireEvent.click(screen.getByRole('button', { name: 'Duyệt kế hoạch' }));
    await waitFor(() => expect(getActivePlanSpy).toHaveBeenCalledWith('conv-ws-1'));
    expect(approvePlanSpy).not.toHaveBeenCalled();
    expect(useChatStore.getState().planStatus).toBe('preview');
    expect(useChatStore.getState().activePlan?.planHash).toBe(HASH_B);
    expect(screen.getByRole('alert')).toBeInTheDocument();

    // 2. Clicking Approve after preview refresh sends the server-issued planHash
    fireEvent.click(screen.getByRole('button', { name: 'Duyệt kế hoạch' }));
    await waitFor(() => expect(approvePlanSpy).toHaveBeenCalledWith('plan-ws-1', HASH_B));
  });

  it('SlackProposalCard passes planPreview.planHash to approvePlan and blocks approval when planHash is missing', async () => {
    const baseProposal: SlackProposalViewDto = {
      id: 'prop-hash-1',
      connectionId: 'conn-1',
      convId: 'conv-slack-1',
      revision: '1',
      status: 'pending',
      activePlanId: null,
      planHash: null,
      createdAt: '2026-12-15T00:00:00.000Z',
      body: {
        artifactId: 'prop-hash-1',
        configVersion: '1',
        payloadRevision: '1',
        truncated: false,
        decision: {
          kind: 'proposal',
          title: 'Tạo việc',
          rationale: 'Mention',
          sourceIndices: [0],
          relevance: { kind: 'mention', sourceIndex: 0, evidence: '<@U1>' },
          intents: [{ service: 'trello', action: 'task', summary: 'Tạo việc' }],
        },
        context: [],
      },
    };

    const approveSpy = vi
      .spyOn(apiClient, 'approvePlan')
      .mockResolvedValue({ success: true, status: 200, planId: 'plan-slack-1' });
    const prepareSpy = vi.spyOn(slackAssistantApi, 'prepareProposal');

    // 1. Prepare returns a plan WITHOUT planHash -> clicking Approve blocks and asks user to re-preview
    prepareSpy.mockResolvedValueOnce({
      status: 'awaiting_approval',
      planId: 'plan-slack-1',
      planHash: '',
      proposal: { ...baseProposal, status: 'awaiting_approval', revision: '2', activePlanId: 'plan-slack-1', planHash: null },
      plan: {
        id: 'plan-slack-1',
        summary: 'Preview thiếu hash',
        steps: [
          {
            id: 'step_1',
            tool: 'trello.create_card',
            description: 'Bước 1 thiếu hash',
            args: { listId: 'L1', title: 'T1' },
          },
        ],
      },
    });

    const view = render(<SlackProposalCard proposal={baseProposal} navigate={() => {}} onUpdated={() => {}} />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Xem trước kế hoạch' }));
    });
    expect(screen.getByText('Bước 1 thiếu hash')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Phê duyệt và thực thi' }));
    });
    expect(approveSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/Xem trước kế hoạch/);

    // 2. Prepare returns a valid planHash -> clicking Approve passes exact planHash
    prepareSpy.mockResolvedValueOnce({
      status: 'awaiting_approval',
      planId: 'plan-slack-1',
      planHash: HASH_A,
      proposal: { ...baseProposal, status: 'awaiting_approval', revision: '3', activePlanId: 'plan-slack-1', planHash: HASH_A },
      plan: {
        id: 'plan-slack-1',
        planHash: HASH_A,
        summary: 'Preview hợp lệ',
        steps: [
          {
            id: 'step_1',
            tool: 'trello.create_card',
            description: 'Bước 1 có hash',
            args: { listId: 'L1', title: 'T1' },
          },
        ],
      },
    });
    view.rerender(<SlackProposalCard proposal={{ ...baseProposal, revision: '2' }} navigate={() => {}} onUpdated={() => {}} />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Xem trước kế hoạch' }));
    });
    expect(screen.getByText('Bước 1 có hash')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Phê duyệt và thực thi' }));
    });
    await waitFor(() => expect(approveSpy).toHaveBeenCalledWith('plan-slack-1', HASH_A));
  });
});
