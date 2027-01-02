import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { toolDefinition } from '../services/tool-definitions';
import presentation from '../assets/cockpit-services.json';
import { extractStepErrorInfo, useChatStore } from '../store/chat-store';
import { selectMoment } from '../services/cockpit-moment';
import type { ActivePlan, PlanStep, RefreshedDigestPreview, ServiceInfo, User } from '../types';
import { RecoveryMoment, type RecoveryControls } from '../pages/Cockpit/RecoveryMoment';
import { apiClient } from '../services/api-client';
import { ScheduleMoment } from '../pages/Cockpit/ScheduleMoment';
import { ScheduleRunRecovery } from '../pages/Cockpit/ScheduleRunRecovery';

import { usePrototypePage } from '../prototype/usePrototypePage';
import { meta } from '../pages/Cockpit/meta';
import { CockpitHeader } from '../pages/Cockpit/CockpitHeader';
import { RequestMoment, DiscoveryMoment } from '../pages/Cockpit/RequestMoments';
import { ClarificationMoment } from '../pages/Cockpit/ClarificationMoment';
import { PlanMoment, sanitizePlanForTechPreview } from '../pages/Cockpit/PlanMoment';
import { ExecutionMoment } from '../pages/Cockpit/ExecutionMoment';
import { ReceiptMoment } from '../pages/Cockpit/ReceiptMoment';
import { ChatComposer } from '../pages/Cockpit/ChatComposer';
import { ConversationDrawer, ConversationLog } from '../pages/Cockpit/ConversationDrawer';
import { useMediaQuery } from '../hooks/use-media-query';
import { SavedConversation, latestSavedRequest } from '../pages/Cockpit/SavedConversation';
import { HistoryDrawer } from '../pages/Cockpit/HistoryDrawer';
import { HomeQueue } from '../pages/Cockpit/HomeQueue';
import { PreviewModal } from '../pages/Cockpit/PreviewModal';
import { DrawerBackdrop } from '../pages/Cockpit/DrawerBackdrop';
import { externalTargetSummary, formatDuration, isExternalTool } from '../pages/Cockpit/presentation';
import { RefusalMoment, ExpandedClarificationMoment, clarificationVariant, AnswerMoment } from '../pages/Responses/ResponseMoment';
import { SlowPlanningMoment, PlanningErrorMoment, latePlanNotice } from '../pages/Errors/PlanningErrors';
import { usePlanningWait } from '../hooks/use-planning-wait';
import { SlackReadControls } from '../pages/Cockpit/SlackReadControls';
import { refreshSlackConversation } from '../services/slack-read-refresh';
import responseCss from '../pages/Responses/page.css?inline';
import errorCss from '../pages/Errors/page.css?inline';
const responseMeta = { ...meta, id: 'responses', css: meta.css + responseCss };
const errorMeta = { ...meta, id: 'errors', css: meta.css + errorCss };
const RUN_THREAD_MOMENTS = new Set<number | string>([4, 5, 6, 7, 8, 9, 'unsuccessful']);

interface Props {
  user?: User | null; onLogout?: () => void; navigate?: (path: string) => void;
  services: ServiceInfo[]; servicesLoading: boolean; servicesError: string | null; onRefreshServices?: () => void;
  onSendMessage: (text: string, options?: { slackConnectionId?: string; slackChannel?: string; workflowContext?: { templateId?: string; resourceDefaults?: Record<string, Record<string, string>> } }) => void; onNewConversation: () => void;
  onSelectConversation: (id: string) => void; onSettings: () => void;
  onApprove: () => void; onCancel: () => void; recovery: RecoveryControls | null;
  networkError?: boolean;
  contentOverride?: ReactNode; canConfigureServices?: boolean;
}
const prompts: Record<string,string> = Object.fromEntries(Object.entries(presentation.services).map(([id, asset]) => [id, asset.prompt]));
export function resourceDestination(step: PlanStep, labels: Record<string, string> = {}, plan?: { connections?: ActivePlan['connections'] } | null): string {
  if (isExternalTool(step.tool)) return externalTargetSummary(step, plan, labels);
  if (step.chatId && Object.hasOwn(labels, String(step.chatId))) return labels[String(step.chatId)];
  if (step.databaseId && Object.hasOwn(labels, String(step.databaseId))) return labels[String(step.databaseId)];
  const definition = toolDefinition(step.tool);
  const resourceNames = presentation.resourceNames as Record<string,string>;
  // A Gmail label is what a step applies to a thread, not where it writes.
  const destinationResource = (key: string) => { const resource = definition?.inputSchema.properties?.[key]?.['x-resource']; return resource && resource !== 'label'; };
  const mergedArgs: Record<string, unknown> = {
    ...(step.repo && !step.args?.repo ? { repo: step.repo } : {}),
    ...(step.boardId && !step.args?.boardId ? { boardId: step.boardId } : {}),
    ...(step.databaseId && !step.args?.databaseId ? { databaseId: step.databaseId } : {}),
    ...step.args,
  };
  const rawBoardId = mergedArgs.boardId;
  const boardLabel =
    (typeof rawBoardId === 'string' || typeof rawBoardId === 'number') &&
    Object.hasOwn(labels, String(rawBoardId))
      ? labels[String(rawBoardId)]
      : null;
  const resolved = Object.entries(mergedArgs).filter(([key]) => destinationResource(key)).map(([key, value]) => {
    const resource = definition?.inputSchema.properties?.[key]?.['x-resource'];
    if ((typeof value === 'string' || typeof value === 'number') && Object.hasOwn(labels, String(value))) return labels[String(value)];
    if ((typeof value === 'string' || typeof value === 'number') && resource && Object.hasOwn(labels, `${String(resource)}:${String(value)}`)) return labels[`${String(resource)}:${String(value)}`];
    if (Array.isArray(value)) {
      const names = value
        .filter((item): item is string | number => typeof item === 'string' || typeof item === 'number')
        .map(item => String(item))
        .filter(id => Object.hasOwn(labels, id))
        .map(id => labels[id]);
      if (names.length > 0) return names.join(', ');
    }
    const reference = value && typeof value === 'object' && !Array.isArray(value) && '$ref' in value ? String((value as Record<string, unknown>).$ref) : typeof value === 'string' && value.startsWith('$step_') ? value : null;
    const number = reference?.match(/step_(\d+)/)?.[1];
    if (number) return `Kết quả của bước ${number}`;
    if (key === 'issueNumber' && (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)))) return `#${value}`;
    if (typeof value === 'string' && (value.startsWith('#') || (key === 'repo' && value.includes('/')) || ((key === 'projectKey' || key === 'issueKey') && value.trim().length > 0))) return value;
    const resourceField = definition?.inputSchema.properties?.[key]?.['x-resource-field'];
    if ((resource === 'sheet' || resource === 'mysheet' || resourceField === 'title') && typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
    return `${resourceNames[String(resource)] ?? 'Nơi được chọn'} · chưa có tên trong dữ liệu`;
  }).join(' · ');
  if (resolved) {
    if ((step.tool === 'mysheets.create_sheet' || step.tool === 'sheets.create_sheet') && typeof mergedArgs?.title === 'string' && mergedArgs.title.trim().length > 0) {
      return `${resolved} · Tab mới: ${mergedArgs.title.trim()}`;
    }
    if (step.tool === 'mysheets.create_doc' && typeof mergedArgs?.title === 'string' && mergedArgs.title.trim().length > 0) {
      return `${resolved} · Tài liệu mới: ${mergedArgs.title.trim()}`;
    }
    if (step.tool === 'mysheets.create_drive_folder' && typeof mergedArgs?.name === 'string' && mergedArgs.name.trim().length > 0) {
      return `${resolved} · Thư mục mới: ${mergedArgs.name.trim()}`;
    }
    if (boardLabel && !resolved.includes(boardLabel)) {
      return `${boardLabel} · ${resolved}`;
    }
    return resolved;
  }
  if (boardLabel) return boardLabel;
  if (step.tool === 'mysheets.create_doc' && typeof mergedArgs?.title === 'string' && mergedArgs.title.trim().length > 0) {
    return `Google Docs · ${mergedArgs.title.trim()}`;
  }
  if (step.tool === 'mysheets.create_drive_folder' && typeof mergedArgs?.name === 'string' && mergedArgs.name.trim().length > 0) {
    return `Google Drive · Thư mục mới: ${mergedArgs.name.trim()}`;
  }
  if (step.tool === 'mysheets.list_drive_files') {
    return 'Google Drive của bạn';
  }
  if (step.tool.startsWith('gmail.') && Array.isArray(mergedArgs?.to)) {
    const recipients = mergedArgs.to.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    if (recipients.length > 0) return recipients.join(', ');
  }
  return 'Trong phạm vi dịch vụ đã thiết lập';
}
function servicePrompt(service: ServiceInfo): string { return (prompts[service.id] ?? 'Mô tả công việc với {service}').replace('{service}',service.name); }
export function Cockpit(props: Props) {
  const state = useChatStore();
  const [runtimeMode, setRuntimeMode] = useState<'sandbox' | 'live' | null>(null);
  const [schedulesEnabled, setSchedulesEnabled] = useState(false);
  const [personalEnabled, setPersonalEnabled] = useState(false);
  const [slackEnabled, setSlackEnabled] = useState(false);
  const [slackWritesEnabled,setSlackWritesEnabled]=useState(false),[slackWriteSelection,setSlackWriteSelection]=useState<string|null>(null),[slackChannel,setSlackChannel]=useState('');
  const [slackSelection, setSlackSelection] = useState<string | null>(null);
  const hasSlackResult = !!state.activePlan?.connections?.myslack || !!state.executionSnapshot?.plan.connections?.myslack;
  useEffect(() => {
    if (!hasSlackResult || !state.conversationId) return;
    const id = state.conversationId;
    const refresh = () => { if (document.visibilityState !== 'hidden') void refreshSlackConversation(id); };
    const timer = window.setInterval(refresh, 5000);
    window.addEventListener('focus', refresh); document.addEventListener('visibilitychange', refresh);
    return () => { clearInterval(timer); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); };
  }, [hasSlackResult, state.conversationId]);
  useEffect(() => { setSlackSelection(null); }, [props.user?.id]);
  useEffect(() => { let current=true; Promise.resolve(apiClient.getRuntime?.()).then(data=>{if(!current)return;setSchedulesEnabled(data?.schedulesEnabled === true);setSlackEnabled(data?.myslackEnabled === true);setSlackWritesEnabled(data?.myslackWritesEnabled===true);if(data?.runtimeMode==='sandbox' || data?.runtimeMode==='live')setRuntimeMode(data.runtimeMode);setPersonalEnabled(data?.gmailEnabled===true || data?.mycalendarEnabled===true || data?.mysheetsEnabled===true);}).catch(()=>{});return()=>{current=false;}; }, []);
  const actualMoment = selectMoment(state, state.executionSnapshot);
  const pending = state.planningByConversation[state.conversationId ?? '__draft__'];
  const waitingKey = pending ? `${state.conversationId}:${pending.requestId ?? pending.startedAt}` : null;
  const [dismissedWait, setDismissedWait] = useState<string | null>(null);
  const [editingResponse, setEditingResponse] = useState<string | null>(null);
  const milliseconds = usePlanningWait(pending?.startedAt, state.isPlanning);
  const moment = actualMoment === 'schedule' && !schedulesEnabled ? 1 : actualMoment === 2 && waitingKey && dismissedWait === waitingKey ? 1 : actualMoment;
  const [drawer, setDrawer] = useState<'history' | 'conversation' | null>(null);
  const [preview, setPreview] = useState<PlanStep | null>(null);
  const [draft, setDraft] = useState('');
  const [requestVersion, setRequestVersion] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const stage = useRef<HTMLElement>(null);
  const previousMoment = useRef(moment);
  const editing = useRef(false);
  useEffect(() => { setSelected(null); }, [state.activeClarification, state.conversationId]);
  useLayoutEffect(() => {
    if (previousMoment.current === moment) return;
    previousMoment.current = moment;
    const scroller = document.scrollingElement ?? document.documentElement;
    scroller.scrollTop = 0; document.body.scrollTop = 0;
    if (drawer || preview || document.activeElement?.closest('[role="dialog"], [role="alertdialog"], dialog[open]')) return;
    if (editing.current && input.current) input.current.focus({ preventScroll: true });
    else stage.current?.querySelector<HTMLHeadingElement>('h1')?.focus({ preventScroll: true });
  }, [moment, drawer, preview]);
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (editOpen && !drawer && input.current) {
      input.current.focus();
      input.current.setSelectionRange(input.current.value.length, input.current.value.length);
    }
  }, [editOpen]);
  useEffect(() => { setEditOpen(false); }, [state.conversationId, state.activePlan?.id]);
  useEffect(() => {
    try {
      const stored = sessionStorage.getItem('ati_prefill_prompt');
      if (stored) {
        sessionStorage.removeItem('ati_prefill_prompt');
        setDraft(current => current || stored);
        input.current?.focus();
      }
    } catch {
      // ignore storage errors
    }
    const prefill = (event: Event) => { const text = (event as CustomEvent<{ text: string }>).detail?.text; if (text) { setDraft(text); input.current?.focus(); } };
    window.addEventListener('chat:prefill', prefill); return () => window.removeEventListener('chat:prefill', prefill);
  }, []);
  useEffect(() => { setPreview(null); }, [state.conversationId, state.activePlan?.id]);
  const startNewConversation = () => {
    setDraft('');
    // Reset the composer template when starting a draft.
    setRequestVersion(version => version + 1);
    props.onNewConversation();
  };
  const send = (text: string, workflowContext?: { templateId?: string; resourceDefaults?: Record<string, Record<string, string>> }) => {
    if (!text.trim() || state.isPlanning || slackSelection === '' || slackWriteSelection==='' || (slackWriteSelection!==null&&!/^[CG][A-Za-z0-9_-]{1,63}$/.test(slackChannel))) return;
    setEditingResponse(null);
    if(slackWriteSelection)props.onSendMessage(text,{slackConnectionId:slackWriteSelection,slackChannel});
    else if (slackSelection) props.onSendMessage(text.trim(), { slackConnectionId: slackSelection });
    else if (workflowContext && (workflowContext.templateId || (workflowContext.resourceDefaults && Object.keys(workflowContext.resourceDefaults).length > 0))) props.onSendMessage(text.trim(), { workflowContext });
    else props.onSendMessage(text.trim());
    setDraft('');
    if (state.activeClarification) state.setClarification(null);
  };
  const onKeyDown = (event: import('react').KeyboardEvent<HTMLTextAreaElement>, text = draft) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(text); } };
  const navigate = props.navigate ?? ((path: string) => { window.location.href = path; });
  const composerProps = {draft,planning:state.isPlanning,input,onDraft:setDraft,onSend:send,onKeyDown};
  const editPlan = (prefillText?: string) => {
    setDraft(current => (typeof prefillText === 'string' && prefillText.trim() ? prefillText : current || 'Điều chỉnh kế hoạch: '));
    setEditOpen(true);
  };
  // Recovery owns its durable execution. Ordinary progress belongs to the current active plan.
  const snapshot = [7, 8, 9].includes(moment as number) || state.activePlan?.id === state.executionSnapshot?.plan.id ||
    (!state.activePlan && !state.isPlanning && state.planStatus === state.executionSnapshot?.execution.status)
    ? state.executionSnapshot : null;
  const plan = snapshot?.plan ?? state.activePlan;
  const stepDestination = (step: PlanStep, labels?: Record<string, string>) => resourceDestination(step, labels, plan);
  const executionSteps = (plan?.steps ?? snapshot?.steps.map(step => ({ id: step.stepId, tool: step.tool, description: step.stepId, args: {} })) ?? []).map(step => {
    const saved = snapshot?.steps.find(row => row.stepId === step.id);
    const elapsed = saved?.durationMs ?? (saved?.startedAt ? Math.max(0, (saved.completedAt ? Date.parse(saved.completedAt) : Date.now()) - Date.parse(saved.startedAt)) : null);
    const liveStatus = state.executionSnapshot && !snapshot ? undefined : state.stepStatuses[step.id];
    const savedError = extractStepErrorInfo(saved?.error);
    const liveErrorDetails = liveStatus ? state.stepErrorDetails[step.id] : undefined;
    const errorCode = savedError.code ?? liveErrorDetails?.code;
    const errorDetails = savedError.details ?? liveErrorDetails?.details;
    return {
      id: step.id,
      tool: step.tool,
      description: step.description,
      status: saved?.status ?? liveStatus ?? 'pending',
      output: saved?.output,
      completedAt: saved?.completedAt,
      error: savedError.message ?? (liveStatus ? state.stepErrors[step.id] : undefined),
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(errorDetails !== undefined ? { errorDetails } : {}),
      duration: elapsed != null && Number.isFinite(elapsed) ? formatDuration(elapsed) : undefined,
    };
  });
  const started = snapshot?.steps.flatMap(row => row.startedAt && Number.isFinite(Date.parse(row.startedAt)) ? [Date.parse(row.startedAt)] : []) ?? [];
  const ended = snapshot?.steps.flatMap(row => row.completedAt && Number.isFinite(Date.parse(row.completedAt)) ? [Date.parse(row.completedAt)] : []) ?? [];
  const total = started.length && ended.length ? Math.max(0, Math.max(...ended) - Math.min(...started)) / 1000 : null;
  const request = [...state.messages].reverse().find(message => message.role === 'user')?.content;
  const latestMessage = state.messages.at(-1);
  const runMessage = [...state.messages].reverse().find(message => message.metadata?.type === 'schedule_run');
  const terminalError = ['planning_error', 'schedule_discarded'].includes(latestMessage?.metadata?.type ?? '') ||
    (latestMessage?.role === 'system' && /^(\[Lỗi|Lỗi:)/.test(latestMessage.content)) ? latestMessage : null;
  const responseKey = `${state.conversationId}:${latestMessage?.id}:${state.activeClarification?.question}`;
  const responseEditing = editingResponse === responseKey;
  const variant = clarificationVariant(state.activeClarification, request ?? '');
  const expanded = moment === 3 && variant !== null;
  const slow = moment === 2 && milliseconds > 15_000;
  const planningError = moment === 1 && terminalError?.metadata?.type === 'planning_error' && !responseEditing;
  const canConfigure = props.canConfigureServices ?? props.user?.role === 'admin';
  // PBI-03: a reopened conversation with nothing pending (expired/cancelled plan, no run) is
  // moment 1 too. Keep its saved request on stage instead of the blank new-conversation screen.
  const savedRequest = moment === 1 && state.conversationId && !state.isPlanning && !state.historyHydrating && !terminalError && !(waitingKey && dismissedWait === waitingKey)
    ? latestSavedRequest(state.messages) : undefined;
  const statusLoadError = state.planLoadError ?? state.executionLoadError;
  // Redesign 11/2026: từ 1280 px, trang lượt chạy hiện sẵn hội thoại ở cột trái thay vì giấu trong ngăn kéo.
  const wide = useMediaQuery('(min-width: 1280px)');
  const isRunMoment = RUN_THREAD_MOMENTS.has(moment);
  const showThread = wide && !props.contentOverride && state.messages.length > 0 && isRunMoment;
  usePrototypePage(planningError || slow ? errorMeta : moment === 'refusal' || moment === 'answer' || expanded ? responseMeta : meta);
  const editRequest = (text: string) => {
    setDraft(text); setSelected(null); setDrawer(null); setEditingResponse(responseKey);
    queueMicrotask(() => { input.current?.focus(); input.current?.setSelectionRange(text.length, text.length); });
  };
  const syncRefreshedDigestPreview = (refreshed: RefreshedDigestPreview, sourceMessageId: string) => {
    const current = useChatStore.getState();
    if (current.conversationId !== refreshed.convId) return;
    const currentLatest = current.messages.at(-1);
    if (currentLatest?.id !== sourceMessageId) return;
    current.addMessage({
      id: refreshed.proposalMessageId,
      role: 'assistant',
      content: refreshed.metadata.proposal?.summary || currentLatest?.content || '',
      timestamp: new Date().toISOString(),
      metadata: {
        ...refreshed.metadata,
        expiresAt: refreshed.metadata.expiresAt ?? refreshed.expiresAt,
      },
    });
  };
  const response = moment === 'schedule' && latestMessage && state.conversationId ? <ScheduleMoment key={state.conversationId} message={latestMessage} convId={state.conversationId} navigate={navigate} onPreviewRefreshed={(refreshed) => syncRefreshedDigestPreview(refreshed, latestMessage.id)} onEdit={() => { const reqText = latestMessage.metadata?.proposal?.request ?? latestMessage.metadata?.schedule?.request ?? ''; if (reqText) setDraft(reqText); input.current?.focus(); }} />
    : moment === 'answer' && latestMessage ? <AnswerMoment key={latestMessage.id} message={latestMessage} request={request ?? ''} services={props.services}/>
    : moment === 'refusal' && latestMessage ? <RefusalMoment message={latestMessage} request={request ?? ''} services={props.services} canConfigure={canConfigure} navigate={navigate} onEdit={editRequest} connectFromChat={personalEnabled} conversationId={state.conversationId} onResend={send} servicesLoading={props.servicesLoading} servicesError={props.servicesError} onRefreshServices={props.onRefreshServices}/>
    : expanded && state.activeClarification && variant ? <ExpandedClarificationMoment clarification={state.activeClarification} variant={variant} request={request ?? ''} services={props.services} canConfigure={canConfigure} selected={selected} onSelect={setSelected} onSend={send} onEdit={editRequest} navigate={navigate} planning={state.isPlanning}/>
    : slow ? <SlowPlanningMoment request={request} seconds={Math.floor(milliseconds / 1000)} gather={state.gatherState} services={props.services} onDismiss={() => { setDraft(request ?? ''); setDismissedWait(waitingKey); }}/>
    : planningError ? <PlanningErrorMoment request={request ?? ''} networkError={props.networkError} onRetry={() => send(request ?? '')} onEdit={() => editRequest(request ?? '')}/>
    : null;
  const title = moment === 1 ? 'Bạn muốn nhờ Planora việc gì?' : moment === 2 ? 'Đang tìm đúng chỗ' : moment === 3 ? 'Planora cần bạn chọn thêm' : moment === 4 ? 'Kiểm tra trước khi làm' : moment === 5 ? 'Planora đang làm' : moment === 6 ? 'Việc đã xong' : moment === 'answer' ? 'Câu trả lời' : moment === 'refusal' ? 'Chưa thể làm yêu cầu này' : moment === 'unsuccessful' ? 'Yêu cầu đã kết thúc' : 'Cần xử lý trước khi tiếp tục';
  return <>
    <div data-cockpit-background className="contents" onFocusCapture={event => { editing.current = (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) && !drawer && !preview; }} onBlurCapture={event => { if (!(event.relatedTarget instanceof HTMLTextAreaElement || event.relatedTarget instanceof HTMLInputElement) && (event.relatedTarget !== null || (event.target as HTMLElement).isConnected)) editing.current = false; }}>
      <CockpitHeader runtimeMode={runtimeMode} historyDialogId="history-drawer" chatDialogId="chat-drawer" moment={moment} messageCount={state.messages.length} user={props.user ?? null} navigate={navigate} onLogout={props.onLogout ?? (() => {})} onSettings={props.onSettings} historyOpen={drawer === 'history'} chatOpen={drawer === 'conversation'} onHistory={() => setDrawer('history')} onConversation={() => setDrawer('conversation')} onNewConversation={startNewConversation} />
      <main ref={stage} id="stage-container" className={`flex-1 w-full ${moment === 6 || moment === 'unsuccessful' ? 'max-w-[1120px]' : 'max-w-4xl'} mx-auto px-4 sm:px-6 ${moment === 'schedule' || moment === 'refusal' || expanded || slow || planningError || moment === 6 || moment === 7 || moment === 8 || moment === 9 ? 'py-4 sm:py-6' : 'py-5 sm:py-8'} flex flex-col min-w-0${showThread ? ' xl:max-w-[1240px] xl:grid xl:grid-cols-[300px_minmax(0,1fr)] xl:gap-x-8 xl:items-start' : ''}`}>
        {showThread && <aside data-run-thread aria-label="Hội thoại của lượt chạy" className="sticky top-24 flex max-h-[calc(100dvh-6rem-var(--cockpit-bottom-space,2rem))] flex-col overflow-hidden rounded-2xl border border-[#E6DED3] bg-white dark:border-[#3a312a] dark:bg-[#1A1613]">
          <h2 className="px-4 py-3 text-sm font-semibold text-[#1a0e08] border-b border-[#F1EBE3] dark:border-[#3a312a]">Hội thoại</h2>
          <ConversationLog id="run-thread-log" asLog={false} label="Hội thoại của lượt chạy" messages={state.messages} streamingText={state.streamingText} isStreaming={state.isStreaming}/>
        </aside>}
        <div data-run-content className={showThread ? 'flex min-w-0 flex-col' : 'contents'}>
        {(moment === 1 || slackSelection !== null || slackWriteSelection !== null) && (slackEnabled || slackWritesEnabled) && (
          slackSelection === null && slackWriteSelection === null ? (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E6DED3] bg-white px-3.5 py-2 shadow-2xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-[#6A5F56] mr-0.5">Slack cá nhân:</span>
                {slackEnabled && <SlackReadControls compact hideInboxLink userId={props.user?.id} busy={state.isPlanning || state.planStatus === 'executing'} value={slackSelection} onChange={value=>{setSlackSelection(value);if(value!==null)setSlackWriteSelection(null);}} onSelectChannel={(channelId)=>setDraft(prev=>prev?`${prev} kênh ${channelId}`:`Đọc 10 tin kênh ${channelId}`)} onSelectUser={(userId)=>setDraft(prev=>prev?`${prev} thành viên ${userId}`:`Xem hồ sơ thành viên ${userId}`)} />}
                {slackWritesEnabled && <SlackReadControls purpose="write" compact hideInboxLink userId={props.user?.id} busy={state.isPlanning||state.planStatus==='executing'} value={slackWriteSelection} onChange={value=>{setSlackWriteSelection(value);if(value!==null)setSlackSelection(null);}} onSelectChannel={(channelId)=>setSlackChannel(channelId)} />}
              </div>
              <a href="/inbox" className="text-xs font-medium text-[#51463E] hover:text-[#1a0e08] underline underline-offset-2">
                Mở hộp thư đề xuất Slack
              </a>
            </div>
          ) : (
            <>
              {slackEnabled && <SlackReadControls userId={props.user?.id} busy={state.isPlanning || state.planStatus === 'executing'} value={slackSelection} onChange={value=>{setSlackSelection(value);if(value!==null)setSlackWriteSelection(null);}} onSelectChannel={(channelId)=>setDraft(prev=>prev?`${prev} kênh ${channelId}`:`Đọc 10 tin kênh ${channelId}`)} onSelectUser={(userId)=>setDraft(prev=>prev?`${prev} thành viên ${userId}`:`Xem hồ sơ thành viên ${userId}`)} />}
              {slackWritesEnabled && <><SlackReadControls purpose="write" userId={props.user?.id} busy={state.isPlanning||state.planStatus==='executing'} value={slackWriteSelection} onChange={value=>{setSlackWriteSelection(value);if(value!==null)setSlackSelection(null);}} onSelectChannel={(channelId)=>setSlackChannel(channelId)} />{slackWriteSelection!==null&&<label className="mb-5 block text-xs font-semibold text-[#1a0e08]">Mã kênh Slack<input aria-label="Mã kênh Slack" value={slackChannel} onChange={event=>setSlackChannel(event.target.value.trim())} disabled={state.isPlanning||state.planStatus==='executing'} placeholder="C… hoặc G…" className="mt-1.5 block w-full rounded-xl border border-[#D4D4CE] bg-white px-3 py-2 text-sm font-normal !outline-none focus-visible:!outline-none focus:border-[#1a0e08]"/></label>}</>}
            </>
          )
        )}

        {moment !== 4 && plan?.connections?.myslack && <aside aria-label="Nguồn kết quả Slack" className="mb-4 text-xs text-brand-muted [overflow-wrap:anywhere]">{Object.values(plan.connections.myslack.bindings).map(binding => <p key={binding.connectionId}>Workspace: {plan.resourceLabels?.[binding.connectionId] ?? `${binding.workspaceId} · ${binding.slackUserId}`}</p>)}</aside>}
        {state.isPlanning && <span role="status" className="sr-only">Đang lập kế hoạch…</span>}
        {schedulesEnabled && runMessage && <ScheduleRunRecovery key={`${state.conversationId}:${runMessage.id}`} message={runMessage} navigate={navigate} />}
        {moment === 6 && <span role="status" className="sr-only">Quy trình đã hoàn thành.</span>}
        {props.contentOverride ?? response ?? (moment === 1 ? <RequestMoment key={requestVersion} feedback={dismissedWait === waitingKey && waitingKey ? <p role="status" className="text-sm text-brand-muted">{latePlanNotice}</p> : terminalError?.metadata?.type !== 'planning_error' && terminalError && <p role="alert" className="text-danger-text mb-4">{terminalError.content}</p>} resume={savedRequest ? <SavedConversation messages={state.messages} request={savedRequest} statusLoadError={statusLoadError} onOpenConversation={() => setDrawer('conversation')} onResend={text => { setDraft(text); queueMicrotask(() => { input.current?.focus(); input.current?.setSelectionRange(text.length, text.length); }); }} /> : undefined} queue={savedRequest ? undefined : <HomeQueue user={props.user ?? null} navigate={navigate} onOpenConversation={id => props.onSelectConversation(id)}/>} services={props.services} loading={props.servicesLoading} error={props.servicesError} draft={draft} planning={state.isPlanning} input={input} inputHidden={drawer === 'conversation'} onDraft={setDraft} onSend={send} onKeyDown={onKeyDown} onSettings={props.onSettings} navigate={navigate} servicePrompt={servicePrompt} /> : moment === 2 ? <DiscoveryMoment request={request ?? ''} gather={state.gatherState} services={props.services} onCancelWait={waitingKey ? () => { setDraft(request ?? ''); setDismissedWait(waitingKey); } : undefined} /> : moment === 3 && state.activeClarification ? <ClarificationMoment request={request} question={state.activeClarification.question} context={state.activeClarification.context} options={state.activeClarification.options} selected={selected} onSelect={setSelected} draft={draft} onDraft={setDraft} planning={state.isPlanning} input={input} inputHidden={drawer === 'conversation'} onSend={send} onKeyDown={event => onKeyDown(event, selected && draft.trim() ? `${selected}\n${draft.trim()}` : (selected ?? draft))} onBack={() => { setDraft(request ?? ''); state.setClarification(null); }} /> : moment === 4 && state.activePlan ? <PlanMoment request={request} runtimeMode={runtimeMode} key={state.activePlan.id} plan={state.activePlan} services={props.services} destination={stepDestination} onPreview={setPreview} onApprove={props.onApprove} onCancel={props.onCancel} onEdit={editPlan} inlineComposer={editOpen && drawer !== 'conversation' ? <ChatComposer variant="inline" {...composerProps} onClose={()=>{setEditOpen(false);document.getElementById('btn-edit-plan')?.focus();}}/> : null}/> : moment === 5 ? <ExecutionMoment request={request} steps={executionSteps} planSteps={plan?.steps ?? []} labels={plan?.resourceLabels} stepPolicies={plan?.connections?.stepPolicies} bindings={plan?.connections?.bindings} destination={stepDestination}/> : moment === 6 || moment === 'unsuccessful' ? <ReceiptMoment request={request} terminalStatus={moment === 'unsuccessful' ? state.planStatus : undefined} steps={executionSteps} planSteps={plan?.steps ?? []} labels={plan?.resourceLabels} bindings={plan?.connections?.bindings} stepPolicies={plan?.connections?.stepPolicies} gmailConnection={plan?.connections?.gmail} mycalendarConnection={plan?.connections?.mycalendar} mysheetsConnection={plan?.connections?.mysheets} trelloConnection={plan?.connections?.trello} githubConnection={plan?.connections?.github} notionConnection={plan?.connections?.notion} telegramConnection={plan?.connections?.telegram} myjiraConnection={plan?.connections?.myjira} services={props.services} destination={stepDestination} totalDuration={total===null ? undefined : formatDuration(total*1000)} onNewConversation={startNewConversation} onFollowup={text=>{setDraft(text);input.current?.focus();}} servicePrompt={servicePrompt} onSettings={props.onSettings} servicesLoading={props.servicesLoading} servicesError={props.servicesError}/> : [7,8,9].includes(moment as number) ? <RecoveryMoment request={request} key={`${state.conversationId}:${plan?.id ?? snapshot?.plan.id}:${moment}`} moment={moment as 7|8|9} snapshot={snapshot} plan={plan} steps={executionSteps} services={props.services} controls={props.recovery}/> : <section id={`moment-${String(moment)}`} aria-label="Cockpit" data-moment={String(moment)} className="max-w-3xl mx-auto min-w-0">
          <p className="text-sm uppercase tracking-widest text-text-secondary mb-3">Planora · Điều phối công việc</p>
          <h1 id={`heading-moment-${String(moment)}`} tabIndex={-1} className="text-3xl sm:text-4xl mb-6">{title}</h1>
          {terminalError && <p role="alert" className="text-danger-text mb-4">{terminalError.content}</p>}
          {moment === 'refusal' && <div role="status" className="rounded-2xl border border-border bg-warning-tint p-5 whitespace-pre-wrap">{state.messages.at(-1)?.content}<button type="button" onClick={props.onSettings} className="block mt-4 underline">Kết nối dịch vụ</button></div>}
          {state.executionSnapshot?.execution.status === 'completed' && state.activePlan?.id !== state.executionSnapshot.plan.id && <details className="mt-5"><summary>Kết quả kế hoạch trước: {state.executionSnapshot.plan.summary}</summary><p role="status">Quy trình đã hoàn thành.</p></details>}
          {state.executionSnapshot?.execution.status === 'stopped' && <p role="status">Quy trình đã dừng.</p>}
          {moment !== 4 && state.activePlan && <details className="mt-5"><summary>Kế hoạch {state.planStatus === 'preview' ? 'đang chờ' : 'đã duyệt'}: <span>{state.activePlan.summary}</span></summary><pre className="whitespace-pre-wrap break-all">{JSON.stringify(sanitizePlanForTechPreview(state.activePlan), null, 2)}</pre></details>}
          {state.executionLoadError && <p role="alert">Không tải được trạng thái thực thi: {state.executionLoadError}. Hãy mở lại hội thoại.</p>}
        </section>)}
        {state.executionSnapshot && state.activePlan && state.activePlan.id !== state.executionSnapshot.plan.id && moment!==6 && <details className="mt-5 text-xs text-brand-muted"><summary>Kế hoạch đang chờ: <span>{state.activePlan?.summary}</span></summary>{state.executionSnapshot.execution.status==='stopped' && <p role="status">Quy trình đã dừng.</p>}{state.executionSnapshot.execution.status==='completed' && <p role="status">Quy trình đã hoàn thành.</p>}</details>}
        {isRunMoment && state.executionLoadError && <p role="alert">Không tải được trạng thái thực thi: {state.executionLoadError}. Hãy mở lại hội thoại.</p>}
        </div>
      </main>
      {!props.contentOverride && (![1,3,4].includes(moment as number) || expanded || planningError) && drawer !== 'conversation' && <ChatComposer variant={moment === 'refusal' || moment === 'answer' || expanded ? 'response' : 'bottom'} {...composerProps}/>}
    </div>
    {drawer && <DrawerBackdrop onClose={()=>setDrawer(null)}/>}
    {drawer === 'history' && <HistoryDrawer conversationId={state.conversationId} onClose={()=>setDrawer(null)} onNewConversation={startNewConversation} onSelectConversation={props.onSelectConversation}/>}
    {drawer === 'conversation' && <ConversationDrawer messages={state.messages} streamingText={state.streamingText} isStreaming={state.isStreaming} onClose={()=>setDrawer(null)} composer={<ChatComposer variant="drawer" {...composerProps}/>}/>}
    {preview && <PreviewModal sender={state.activePlan?.connections?.gmail?.email} step={preview} services={props.services} labels={state.activePlan?.resourceLabels} plan={state.activePlan} destination={(step, labels) => resourceDestination(step, labels, state.activePlan)} onClose={()=>setPreview(null)}/>}

  </>;
}
