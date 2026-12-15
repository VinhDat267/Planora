import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useChatStore } from '../store/chat-store';
import { useSSE } from '../hooks/use-sse';
import { apiClient } from '../services/api-client';
import { Cockpit } from './Cockpit';
import { recoveryEditRequest } from '../pages/Cockpit/recovery-request';
import { userErrorMessage } from '../services/user-error';
import type { ServiceInfo, User } from '../types';

import { useExecutionRecovery } from '../hooks/use-execution-recovery';
import { useConversationHistory } from '../hooks/use-conversation-history';
import { conversationPath, type AppRoute } from '../routes';
import { NotFoundView } from '../views/NotFoundView';
import { useNetworkStatus } from '../hooks/use-network-status';
import { OfflineBanner } from '../pages/Errors/PlanningErrors';
import { getActiveWorkspaceId, getActiveWorkspaceSelection, subscribeWorkspace } from '../services/workspace-storage';

interface WorkspaceProps {
  authToken: string; user: User | null; authError: string | null;
  onClearAuthError: () => void; onLogout: () => void;
  route: AppRoute; navigate: (path: string, replace?: boolean) => void;
}
export const Workspace: React.FC<WorkspaceProps> = ({ authToken, user, onLogout, authError, onClearAuthError, route, navigate }) => {
  const {
    conversationId,
    activePlan,
    planStatus,
    executionSnapshot,
    setConversationId,
    addOptimisticMessage,
    setActivePlan,
    setPlanStatus,
    reset,
  } = useChatStore();


  const [actionError, setActionError] = useState<string | null>(null);

  const [services, setServices] = useState<ServiceInfo[]>([]);
  const [servicesError, setServicesError] = useState<string | null>(null);
  const [servicesLoading, setServicesLoading] = useState(false);
  const [canConfigureServices, setCanConfigureServices] = useState(false);
  const lastDeletedConversationId = useChatStore(state => state.lastDeletedConversationId);
  useEffect(() => {
    if (route.kind === 'conversation' && route.conversationId === lastDeletedConversationId) navigate('/', true);
  }, [route, lastDeletedConversationId, navigate]);
  const currentRoute = useRef(route);
  currentRoute.current = route;
  const replaceDraftOnSend = useRef(false);
  useEffect(() => {
    if (route.kind !== 'home') replaceDraftOnSend.current = false;
  }, [route.kind]);
  const workspaceMounted = useRef(true);
  const unsentDraftRequest = useRef<string | null>(null);
  const reloadingPreviewRef = useRef(false);
  useEffect(() => {
    workspaceMounted.current = true;
    return () => {
      workspaceMounted.current = false;
      if (unsentDraftRequest.current) {
        useChatStore.getState().setIsPlanning(false, null, unsentDraftRequest.current);
        unsentDraftRequest.current = null;
      }
    };
  }, []);
  const serviceRequest = useRef(0);
  const loadServices = useCallback(async () => {
    const request = ++serviceRequest.current;
    setServicesLoading(true);
    try {
      const data = await apiClient.getServices();
      if (!Array.isArray(data?.services)) throw new Error('Không tải được danh mục dịch vụ.');
      if (request === serviceRequest.current) { setServices(data.services); setCanConfigureServices(data.canConfigure === true); setServicesError(null); }
    } catch (error) {
      if (request === serviceRequest.current) { setServices([]); setCanConfigureServices(false); setServicesError(userErrorMessage(error)); }
    } finally { if (request === serviceRequest.current) setServicesLoading(false); }
  }, []);

  useEffect(() => {
    if (authToken) void loadServices();
    else { serviceRequest.current++; setServices([]); }
    return () => { serviceRequest.current++; };
  }, [authToken, loadServices]);
  const lastWorkspaceId = useRef(getActiveWorkspaceId());
  const convListRequest = useRef(0);
  useEffect(() => {
    lastWorkspaceId.current = getActiveWorkspaceId();
    return subscribeWorkspace(() => {
      const nextWorkspaceId = getActiveWorkspaceId();
      const switched = nextWorkspaceId !== lastWorkspaceId.current;
      lastWorkspaceId.current = nextWorkspaceId;
      if (switched) {
        reset();
        setConversationId(null);
        if (currentRoute.current.kind === 'conversation') {
          navigate('/', true);
        }
      }
      if (authToken) {
        void loadServices();
        const reqId = ++convListRequest.current;
        apiClient.getConversations().then(data => {
          if (reqId === convListRequest.current && Array.isArray(data?.conversations)) {
            useChatStore.getState().setConversations(data.conversations);
          }
        }).catch(() => {});
        apiClient.getSchedulePendingCount().catch(() => {});
      }
    });
  }, [authToken, loadServices, navigate, reset, setConversationId]);
  const { recover, recoveryBusy, recoveryError } = useExecutionRecovery();
  const history = useConversationHistory(route.kind === 'conversation' ? route.conversationId : null);



  // Activate SSE connection for current conversation
  const { disconnected, reconnect } = useSSE(conversationId, authToken);
  const network = useNetworkStatus();

  const createWorkspaceConversation = async (workspace: ReturnType<typeof getActiveWorkspaceSelection>) => {
    if (workspace.id === 'personal') return apiClient.createConversation();
    let availableServices = services;
    if (availableServices.length === 0) {
      try {
        const data = await apiClient.getServices();
        if (!workspaceMounted.current || getActiveWorkspaceSelection() !== workspace) return;
        if (Array.isArray(data?.services)) {
          availableServices = data.services;
          setServices(availableServices);
          setCanConfigureServices(data.canConfigure === true);
          setServicesError(null);
        }
      } catch {
        // Proceed with standard conversation creation if service discovery fails
      }
    }
    if (!workspaceMounted.current || getActiveWorkspaceSelection() !== workspace) return;
    return availableServices.some((s) => s.id === 'myjira')
      ? apiClient.createConversation(undefined, { jiraContext: true })
      : apiClient.createConversation();
  };
  const handleNewConversation = () => {
    setActionError(null);
    reset({ preservePlanning: true });
    const alreadyHome = route.kind === 'home';
    if (!alreadyHome) replaceDraftOnSend.current = true;
    navigate('/', alreadyHome);
  };

  const handleSendMessage = async (content: string, options?: { slackConnectionId?: string; slackChannel?: string; workflowContext?: { templateId?: string; resourceDefaults?: Record<string, Record<string, string>> } }) => {
    const tempId = `temp-${crypto.randomUUID()}`;
    let currentConvId = route.kind === 'conversation' ? route.conversationId : null;
    if (!useChatStore.getState().beginPlanning(currentConvId, tempId)) return;
    if (!currentConvId) {
      const workspace = getActiveWorkspaceSelection();
      const replaceDraft = replaceDraftOnSend.current;
      unsentDraftRequest.current = tempId;
      try {
        currentConvId = (await createWorkspaceConversation(workspace))?.conversation?.id ?? null;
        if (!workspaceMounted.current || getActiveWorkspaceSelection() !== workspace) return;
        if (currentConvId) {
          useChatStore.getState().transferPlanning(null, currentConvId, tempId);
          if (unsentDraftRequest.current === tempId) unsentDraftRequest.current = null;
          if (currentRoute.current === route && useChatStore.getState().conversationId === null) {
            setConversationId(currentConvId);
            navigate(conversationPath(currentConvId), replaceDraft);
          }
        }
      } catch (err) {
        if (!workspaceMounted.current || getActiveWorkspaceSelection() !== workspace) return;
        console.warn('Could not create conversation via API:', err);
      }
      if (!currentConvId) {
        if (currentRoute.current === route) useChatStore.getState().addMessage({
          id: `err-${Date.now()}`,
          role: 'system',
          content: '[Lỗi]: Không thể tạo phiên hội thoại mới trên máy chủ.',
        });
        useChatStore.getState().setIsPlanning(false, null, tempId);
        if (unsentDraftRequest.current === tempId) unsentDraftRequest.current = null;
        return;
      }
    }

    if (useChatStore.getState().conversationId === currentConvId) addOptimisticMessage({ id: tempId, content });

    try {
      const result = options?.slackChannel && options?.slackConnectionId ? await apiClient.sendSlackWriteMessage(currentConvId,content,tempId,options.slackConnectionId,options.slackChannel) : options?.slackConnectionId ? await apiClient.sendSlackReadMessage(currentConvId, content, tempId, options.slackConnectionId) : await apiClient.sendMessage(
        currentConvId,
        content,
        tempId,
        options?.workflowContext
      );
      const store = useChatStore.getState();
      store.confirmPlanningRequest(currentConvId, tempId, result?.messageId || tempId);
      if (!workspaceMounted.current) return;
      if (store.conversationId === currentConvId) store.confirmMessage(tempId, result?.messageId || tempId);
    } catch (err: any) {
      const store = useChatStore.getState();
      const ownsAttempt = store.planningByConversation[currentConvId]?.requestId === tempId;
      store.setIsPlanning(false, currentConvId, tempId);
      if (!workspaceMounted.current || store.conversationId !== currentConvId || !ownsAttempt) return;
      store.markMessageFailed(tempId);
      store.addMessage({
        id: `err-${Date.now()}`,
        role: 'system',
        metadata: { type: 'planning_error' },
        content: `[Lỗi gửi tin nhắn]: ${userErrorMessage(err, 'Máy chủ từ chối yêu cầu')}`,
      });
    }
  };

  const handleApprovePlan = async () => {
    if (!activePlan?.id || planStatus === 'approving') return;

    setActionError(null);
    const planId = activePlan.id;
    const owner = conversationId;
    const revision = useChatStore.getState().planRevision;
    const planHash =
      typeof activePlan.planHash === 'string' && activePlan.planHash.trim().length > 0
        ? activePlan.planHash
        : undefined;

    if (!planHash) {
      if (reloadingPreviewRef.current) return;
      let refreshedHash: string | undefined;
      if (owner) {
        reloadingPreviewRef.current = true;
        try {
          const refreshed = await apiClient.getActivePlan(owner);
          const current = useChatStore.getState();
          if (
            !workspaceMounted.current ||
            current.conversationId !== owner ||
            current.activePlan?.id !== planId ||
            current.planRevision !== revision
          ) {
            return;
          }
          if (refreshed) {
            setActivePlan(refreshed);
            if (typeof refreshed.planHash === 'string' && refreshed.planHash.trim().length > 0) {
              refreshedHash = refreshed.planHash;
            }
          }
        } catch {
          const current = useChatStore.getState();
          if (
            !workspaceMounted.current ||
            current.conversationId !== owner ||
            current.activePlan?.id !== planId ||
            current.planRevision !== revision
          ) {
            return;
          }
        } finally {
          reloadingPreviewRef.current = false;
        }
      }
      setPlanStatus('preview');
      setActionError(
        refreshedHash
          ? 'Bản xem trước thiếu mã xác thực nên đã được làm mới. Vui lòng xem lại kế hoạch và bấm Duyệt kế hoạch lần nữa.'
          : 'Bản xem trước thiếu mã xác thực hợp lệ. Vui lòng tải lại hội thoại hoặc tạo lại kế hoạch trước khi duyệt.',
      );
      return;
    }

    setPlanStatus('approving');
    try {
      await apiClient.approvePlan(planId, planHash);
    } catch (err: any) {
      const current = useChatStore.getState();
      if (!workspaceMounted.current || current.conversationId !== owner || current.activePlan?.id !== planId || current.planRevision !== revision || current.planStatus !== 'approving') return;
      setPlanStatus('preview');
      const msg = `[Lỗi phê duyệt kế hoạch]: ${userErrorMessage(err, 'Phê duyệt thất bại')}`;
      setActionError(msg);
      useChatStore.getState().addMessage({
        id: `err-${Date.now()}`,
        role: 'system',
        content: msg,
      });
    }
  };

  const handleRejectPlan = async () => {
    if (!activePlan?.id) { setActionError('Kế hoạch thiếu mã định danh hợp lệ. Hãy tải lại hội thoại.'); return; }
    setActionError(null);
    const owner = conversationId;
    const planId = activePlan.id;
    const revision = useChatStore.getState().planRevision;
    try {
      await apiClient.rejectPlan(planId);
      useChatStore.getState().markPlanSettled(planId);
      const current = useChatStore.getState();
      if (!workspaceMounted.current || current.conversationId !== owner || current.activePlan?.id !== planId || current.planRevision !== revision) return;
      setActivePlan(null); setPlanStatus('rejected');
    } catch (error) { const current = useChatStore.getState(); if (workspaceMounted.current && current.conversationId === owner && current.activePlan?.id === planId && current.planRevision === revision) setActionError(userErrorMessage(error)); }
  };

  const handleRetry = (stepId: string) => recover('retry', stepId);
  const handleSkip = (stepId: string) => recover('skip', stepId);
  const handleStop = () => recover('stop');



  const handleEditRecovery = async (stepId: string, args: Record<string, unknown>, prompt?: string) => {
    const owner = useChatStore.getState().conversationId;
    const planId = executionSnapshot?.plan.id;
    if (!owner || !planId || !executionSnapshot?.recoveryActions.includes('retry')) return;
    const stopped = await recover('stop');
    const current = useChatStore.getState();
    if (!stopped || !workspaceMounted.current || current.conversationId !== owner || current.executionSnapshot?.plan.id !== planId || current.executionSnapshot.execution.status !== 'stopped') return;
    handleSendMessage(recoveryEditRequest(executionSnapshot, stepId, args, prompt));
  };

  return (
    <div className="workspace w-full min-w-0">
      <div className="min-w-0">
        {authError && <div role="alert" className="bg-warning-tint px-4 py-2 flex justify-between"><span>{authError}</span><button type="button" onClick={onClearAuthError} aria-label="Đóng thông báo đăng nhập">✕</button></div>}
        {(disconnected || network.offline) && <OfflineBanner busy={network.busy} onRetry={() => { void network.retry(); reconnect?.(); }} />}
        {actionError && <p role="alert" className="px-4 py-2 text-danger-text">{actionError}</p>}
        <div className="contents">
          <Cockpit user={user} canConfigureServices={canConfigureServices} onLogout={onLogout} navigate={navigate} services={services} servicesLoading={servicesLoading} servicesError={servicesError} onRefreshServices={loadServices}
            networkError={disconnected || network.offline}
            contentOverride={history.error || route.kind === 'not-found' ? <NotFoundView message={history.error || undefined} onGoHome={() => navigate('/')} /> : history.loading ? <p role="status" className="p-6">Đang tải hội thoại...</p> : undefined}
            onSendMessage={handleSendMessage} onNewConversation={handleNewConversation}
            onSelectConversation={id => navigate(conversationPath(id))} onSettings={() => navigate('/settings')}
            onApprove={handleApprovePlan} onCancel={handleRejectPlan}
            recovery={{busy:recoveryBusy,error:recoveryError,onRetry:handleRetry,onSkip:handleSkip,onStop:handleStop,onContinue:()=>recover('continue'),onSlackReconcile:(stepId)=>recover('slack-reconcile',stepId),onEdit:handleEditRecovery}} />
        </div>
      </div>
    </div>
  );
};
export default Workspace;
