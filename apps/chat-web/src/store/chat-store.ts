import { create } from 'zustand';
import { subscribeAuthTokens } from '../services/auth-storage';
import type {
  ChatMessage,
  ActivePlan,
  StepState,
  Conversation,
  PlanStatus,
  ClarificationState,
  GatherState,
  ExecutionSnapshot,
} from '../types';

export interface StepErrorDetailsState {
  code?: string;
  details?: Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function extractStepErrorInfo(rawError: unknown): {
  message?: string;
  code?: string;
  details?: Record<string, unknown>;
} {
  if (typeof rawError === 'string') {
    return rawError ? { message: rawError } : {};
  }
  if (!isPlainRecord(rawError)) return {};
  const details = isPlainRecord(rawError.details) ? rawError.details : undefined;
  const code =
    typeof rawError.code === 'string' && rawError.code.trim()
      ? rawError.code.trim()
      : typeof details?.code === 'string' && details.code.trim()
        ? details.code.trim()
        : undefined;
  const message =
    typeof rawError.message === 'string' && rawError.message ? rawError.message : undefined;
  return {
    ...(message !== undefined ? { message } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

export interface ChatStoreState {
  conversationId: string | null;
  conversations: Conversation[];
  conversationListRevision: number;
  lastDeletedConversationId: string | null;
  messages: ChatMessage[];
  streamingText: string;
  isStreaming: boolean;
  isPlanning: boolean;
  planningByConversation: Record<string, { requestId?: string; messageId?: string; startedAt: string }>;
  setIsPlanning: (value: boolean, conversationId?: string | null, requestId?: string) => void;
  beginPlanning: (conversationId: string | null, requestId: string) => boolean;
  transferPlanning: (conversationId: string | null, targetId: string, requestId: string) => void;
  confirmPlanningRequest: (conversationId: string, requestId: string | undefined, messageId: string) => void;
  activePlan: ActivePlan | null;
  planStatus: PlanStatus;
  activeClarification: ClarificationState | null;
  gatherState: GatherState | null;
  stepStatuses: Record<string, StepState>;
  stepErrors: Record<string, string>;
  stepErrorDetails: Record<string, StepErrorDetailsState>;
  executionSnapshot: ExecutionSnapshot | null;
  retiredExecutionPlanId: string | null;
  settledPlanIds: Record<string, true>;
  executionRevision: number;
  planRevision: number;
  executionLoadError: string | null;
  planLoadError: string | null;
  historyHydrating: boolean;
  setExecutionSnapshot: (snapshot: ExecutionSnapshot | null) => void;
  markPlanSettled: (planId: string) => void;
  setExecutionLoadError: (error: string | null) => void;
  setPlanLoadError: (error: string | null) => void;
  setHistoryHydrating: (hydrating: boolean) => void;

  // Actions
  setConversationId: (id: string | null) => void;
  setConversations: (conversations: Conversation[]) => void;
  applyConversationRename: (conversation: Conversation) => void;
  applyConversationDeletion: (id: string) => void;
  addMessage: (message: ChatMessage) => void;
  addOptimisticMessage: (params: { id: string; content: string }) => void;
  confirmMessage: (tempId: string, confirmedId: string) => void;
  markMessageFailed: (tempId: string) => void;
  setStreamingText: (text: string) => void;
  appendStreamingText: (delta: string) => void;
  setIsStreaming: (isStreaming: boolean) => void;
  setActivePlan: (plan: ActivePlan | null) => void;
  setPlanStatus: (status: PlanStatus) => void;
  setClarification: (clarification: ClarificationState | null) => void;
  setGatherState: (
    gather:
      | GatherState
      | null
      | ((prev: GatherState | null) => GatherState | null)
  ) => void;
  updateStepStatus: (
    stepId: string,
    status: StepState,
    error?: string | { message?: string; code?: string; category?: string; details?: Record<string, unknown> } | null,
    meta?: { errorCode?: string; errorDetails?: Record<string, unknown> },
  ) => void;
  reset: (options?: { preservePlanning?: boolean }) => void;
}

const initialState = {
  conversationId: null,
  conversations: [],
  conversationListRevision: 0,
  lastDeletedConversationId: null,
  messages: [],
  streamingText: '',
  isStreaming: false,
  isPlanning: false,
  planningByConversation: {},
  activePlan: null,
  planStatus: 'idle' as PlanStatus,
  activeClarification: null,
  gatherState: null,
  stepStatuses: {},
  stepErrors: {},
  stepErrorDetails: {},
  executionSnapshot: null,
  retiredExecutionPlanId: null,
  settledPlanIds: {},
  executionRevision: 0,
  planRevision: 0,
  executionLoadError: null,
  planLoadError: null,
  historyHydrating: false,
};

const planningKey = (id: string | null) => id ?? '__draft__';
export const useChatStore = create<ChatStoreState>((set, get) => ({
  ...initialState,

  setConversationId: (id) =>
    set((state) => ({
      conversationId: id,
      isPlanning: !!state.planningByConversation[planningKey(id)],
      ...(id !== state.conversationId
        ? { executionSnapshot: null, stepStatuses: {}, stepErrors: {}, stepErrorDetails: {} }
        : {}),
    })),
  setConversations: (conversations) => set({ conversations }),
  applyConversationRename: (conversation) => set(state => ({
    conversations: state.conversations.map(row => row.id === conversation.id ? conversation : row),
    conversationListRevision: state.conversationListRevision + 1,
  })),
  applyConversationDeletion: (id) => {
    const state = get();
    if (state.conversationId === id) state.reset({ preservePlanning: true });
    state.setIsPlanning(false, id);
    set(current => ({
      conversations: current.conversations.filter(row => row.id !== id),
      conversationListRevision: current.conversationListRevision + 1,
      lastDeletedConversationId: id,
    }));
  },

  addMessage: (message) =>
    set((state) => {
      const value = { ...message, timestamp: message.timestamp || message.created_at || new Date().toISOString() };
      return { messages: state.messages.some(row => row.id === message.id) ? state.messages.map(row => row.id === message.id ? value : row) : [...state.messages, value] };
    }),

  addOptimisticMessage: ({ id, content }) =>
    set((state) => ({
      messages: [
        ...state.messages,
        {
          id,
          role: 'user',
          content,
          status: 'sending',
          timestamp: new Date().toISOString(),
        },
      ],
    })),

  confirmMessage: (tempId, confirmedId) =>
    set((state) => ({
      messages: state.messages.map((m) =>
        m.id === tempId ? { ...m, id: confirmedId, status: 'sent' } : m
      ),
    })),

  markMessageFailed: (tempId) =>
    set((state) => ({
      messages: state.messages.map((m) =>
        m.id === tempId ? { ...m, status: 'failed' } : m
      ),
    })),

  setStreamingText: (text) => set({ streamingText: text }),

  appendStreamingText: (delta) =>
    set((state) => ({ streamingText: state.streamingText + delta })),

  setIsStreaming: (isStreaming) => set({ isStreaming }),
  setIsPlanning: (value, conversationId, requestId) => set(state => {
    const id = conversationId === undefined ? state.conversationId : conversationId;
    const key = planningKey(id), previous = state.planningByConversation[key];
    if (requestId && previous?.requestId && previous.requestId !== requestId) return {};
    const records = { ...state.planningByConversation };
    if (value) records[key] = previous ?? { requestId, startedAt: new Date().toISOString() };
    else delete records[key];
    // Settling the selected request is authoritative too: invalidate reads opened during planning.
    const settledOwner = !value && previous && id === state.conversationId;
    return { planningByConversation: records, isPlanning: !!records[planningKey(state.conversationId)],
      ...(settledOwner ? { executionRevision: state.executionRevision + 1, planRevision: state.planRevision + 1 } : {}) };
  }),
  beginPlanning: (id, requestId) => {
    if (get().planningByConversation[planningKey(id)]) return false;
    set(state => {
      if (state.conversationId !== id) return {};
      const unsafe = state.planStatus === 'reconciliation_required' ||
        state.executionSnapshot?.execution.status === 'reconciliation_required' ||
        [...(['stopped','rejected','failed'].includes(state.planStatus) ? [] : Object.values(state.stepStatuses)),
          ...(state.executionSnapshot && !['stopped','rejected','failed'].includes(state.executionSnapshot.execution.status) ? state.executionSnapshot.steps.map(step => step.status) : [])]
          .some(status => status === 'unknown' || status === 'failed');
      if (unsafe || !['idle', 'preview', 'completed', 'stopped', 'rejected', 'failed'].includes(state.planStatus)) return {};
      // The new request owns planning. Keep the saved receipt as history, not its active plan.
      return { activePlan: null, planStatus: 'idle', activeClarification: null, gatherState: null,
        retiredExecutionPlanId: state.executionSnapshot?.plan.id ?? state.activePlan?.id ?? state.retiredExecutionPlanId,
        stepStatuses: {}, stepErrors: {}, stepErrorDetails: {}, planRevision: state.planRevision + 1,
        executionRevision: state.executionRevision + 1 };
    });
    get().setIsPlanning(true, id, requestId); return true;
  },
  transferPlanning: (id, targetId, requestId) => set(state => {
    const record = state.planningByConversation[planningKey(id)];
    if (!record || record.requestId !== requestId) return {};
    const records = { ...state.planningByConversation, [targetId]: record };
    delete records[planningKey(id)];
    return { planningByConversation: records, isPlanning: !!records[planningKey(state.conversationId)] };
  }),
  confirmPlanningRequest: (id, requestId, messageId) => set(state => {
    const record = state.planningByConversation[id];
    if (!record || record.requestId !== requestId) return {};
    return { planningByConversation: { ...state.planningByConversation, [id]: { ...record, messageId } } };
  }),

  // A read-only execution snapshot may hydrate activePlan, but cannot supersede a pending-plan read.
  setActivePlan: (plan) =>
    set((state) => {
      const shouldClearSteps =
        state.executionSnapshot === null &&
        (plan?.id ?? null) !== (state.activePlan?.id ?? null);
      return {
        activePlan: plan,
        ...(plan ? { planLoadError: null } : {}),
        ...(shouldClearSteps ? { stepStatuses: {}, stepErrors: {}, stepErrorDetails: {} } : {}),
        planRevision: state.planRevision + 1,
        executionRevision: state.executionRevision + 1,
      };
    }),

  setPlanStatus: (status) => set(state => ({ planStatus: status, executionRevision: state.executionRevision + 1 })),

  setExecutionLoadError: (error) => set({ executionLoadError: error }),
  setPlanLoadError: (error) => set({ planLoadError: error }),
  setHistoryHydrating: (hydrating) => set({ historyHydrating: hydrating }),
  markPlanSettled: (planId) =>
    set((state) => (planId ? { settledPlanIds: { ...state.settledPlanIds, [planId]: true } } : {})),
  setExecutionSnapshot: (snapshot) => set(state => {
    if (!snapshot) return { executionSnapshot: null, stepStatuses: {}, stepErrors: {}, stepErrorDetails: {}, executionRevision: state.executionRevision + 1 };
    const hasNewPreview = state.activePlan?.id !== snapshot.plan.id && ['preview', 'approving'].includes(state.planStatus);
    const latest = state.messages.filter(message => message.metadata?.type !== 'working_memory').at(-1);
    // On reload there is no in-memory retired owner. A newer planner response still
    // owns the stage; keep safe terminal execution evidence as history.
    const hasNewResponse = ['idle', 'rejected'].includes(state.planStatus) &&
      (state.activeClarification !== null || ['refusal', 'answer', 'planning_error', 'schedule_proposal', 'schedule_state', 'schedule_discarded'].includes(latest?.metadata?.type ?? '') || latest?.content.startsWith('Từ chối yêu cầu:'));
    const hasNewRequest = (state.isPlanning || hasNewResponse || state.retiredExecutionPlanId === snapshot.plan.id) &&
      ['completed', 'stopped', 'failed', 'rejected'].includes(snapshot.execution.status) &&
      (snapshot.execution.status !== 'completed' || !snapshot.steps.some(step => step.status === 'unknown' || step.status === 'failed'));
    const plan: ActivePlan = {
      id: snapshot.plan.id,
      ...(snapshot.plan.planHash ? { planHash: snapshot.plan.planHash } : {}),
      summary: snapshot.plan.summary || 'Quy trình đã lưu',
      steps: snapshot.plan.steps || snapshot.steps.map(row => ({ id: row.stepId, tool: row.tool, description: row.stepId, args: {} })),
      resourceLabels: snapshot.plan.resourceLabels,
      connections: snapshot.plan.connections,
    };
    return {
      executionSnapshot: snapshot,
      executionRevision: state.executionRevision + 1,
      executionLoadError: null,
      ...(hasNewPreview || hasNewRequest ? {} : {
        activePlan: plan, planStatus: snapshot.execution.status,
      }),
      ...(hasNewRequest ? {} : {
        stepStatuses: Object.fromEntries(snapshot.steps.map(row => [row.stepId, row.status])),
        stepErrors: Object.fromEntries(snapshot.steps.flatMap(row => {
          const info = extractStepErrorInfo(row.error);
          return info.message ? [[row.stepId, info.message]] : [];
        })),
        stepErrorDetails: Object.fromEntries(snapshot.steps.flatMap(row => {
          const info = extractStepErrorInfo(row.error);
          return info.code || info.details
            ? [[row.stepId, { ...(info.code ? { code: info.code } : {}), ...(info.details ? { details: info.details } : {}) }]]
            : [];
        })),
      }),
    };
  }),

  setClarification: (clarification) =>
    set({ activeClarification: clarification }),

  setGatherState: (gather) =>
    set((state) => ({
      gatherState:
        typeof gather === 'function' ? gather(state.gatherState) : gather,
    })),

  updateStepStatus: (stepId, status, error, meta) =>
    set((state) => {
      const stepErrors = { ...state.stepErrors };
      const stepErrorDetails = { ...state.stepErrorDetails };
      const parsed = extractStepErrorInfo(error);
      const message = parsed.message;
      const errorCode = meta?.errorCode ?? parsed.code;
      const errorDetails = meta?.errorDetails ?? parsed.details;
      const clearErrorState =
        status === 'running' ||
        status === 'succeeded' ||
        status === 'pending' ||
        status === 'paused' ||
        status === 'skipped' ||
        error === null;
      if (message) stepErrors[stepId] = message;
      else if (
        clearErrorState ||
        ((status === 'failed' || status === 'unknown') && error !== undefined)
      ) {
        delete stepErrors[stepId];
      }
      if (errorCode || errorDetails) {
        stepErrorDetails[stepId] = {
          ...(errorCode ? { code: errorCode } : {}),
          ...(errorDetails ? { details: errorDetails } : {}),
        };
      } else if (
        clearErrorState ||
        ((status === 'failed' || status === 'unknown') && error !== undefined)
      ) {
        delete stepErrorDetails[stepId];
      }
      return {
        stepStatuses: { ...state.stepStatuses, [stepId]: status },
        stepErrors,
        stepErrorDetails,
        executionRevision: state.executionRevision + 1,
      };
    }),

  reset: (options) =>
    set((state) => ({
      conversationId: null,
      messages: [],
      streamingText: '',
      isStreaming: false,
      planningByConversation: options?.preservePlanning ? state.planningByConversation : {},
      isPlanning: options?.preservePlanning ? !!state.planningByConversation[planningKey(null)] : false,
      activePlan: null,
      planStatus: 'idle',
      activeClarification: null,
      gatherState: null,
      stepStatuses: {},
      stepErrors: {},
      stepErrorDetails: {},
      executionSnapshot: null,
      retiredExecutionPlanId: null,
      settledPlanIds: {},
      executionLoadError: null,
      planLoadError: null,
      historyHydrating: false,
      executionRevision: state.executionRevision + 1,
      planRevision: state.planRevision + 1,
      conversations: state.conversations,
    })),
}));

// Session loss must release every request; navigation resets preserve them.
subscribeAuthTokens(tokens => { if (!tokens.accessToken) useChatStore.getState().reset(); });
