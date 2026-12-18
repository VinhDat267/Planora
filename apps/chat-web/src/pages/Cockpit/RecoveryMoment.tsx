// Source: AppStagePage.tsx moments 7–9. Demo data/actions replaced by durable execution state.
import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { ActivePlan, ExecutionSnapshot, PlanStep, ServiceInfo } from '../../types';
import type { ExecutionStepInfo } from '../../components/ExecutionProgress';
import { CockpitDialog } from '../../components/CockpitDialog';
import {
  OutcomeLink,
  externalTargetSummary,
  extractAcceptedAsyncReceipt,
  isAcceptedAsyncStepError,
  isExternalTool,
  sanitizeTechPreviewValue,
  serviceId,
  serviceName,
  serviceRecoveryLink,
  statusLabel,
} from './presentation';
import { RecoveryEditor } from './RecoveryEditor';
import { RequestEcho } from './RequestEcho';

export interface RecoveryControls {
  busy: boolean; error: string | null;
  onRetry: (stepId: string) => void; onSkip: (stepId: string) => void;
  onSlackReconcile?:(stepId:string)=>void;onStop: () => void; onContinue: () => void;
  onEdit: (stepId: string, args: Record<string, unknown>, prompt?: string) => void;
}
const primary='px-4 py-2.5 bg-[#C84300] hover:bg-[#A83800] text-white text-xs sm:text-sm font-semibold rounded-xl shadow-sm transition-colors disabled:opacity-50';
const secondary='px-4 py-2.5 bg-white hover:bg-neutral-50 border border-[#E6DED3] text-[#1a0e08] text-xs sm:text-sm font-medium rounded-xl transition-colors disabled:opacity-50';
const card='bg-[#F8F4EE] rounded-xl border border-[#EAEAE4] p-3.5 sm:p-5 v3-space-y-3 sm:v3-space-y-4';

/** Reference values shown for manual inspection come only from saved successful outputs. */
export function savedArguments(value: unknown, snapshot: ExecutionSnapshot): unknown {
  const resolve = (path: string): unknown => {
    const [id, ...keys] = path.split('.');
    const row=snapshot.steps.find(step=>step.stepId===id && step.status==='succeeded');
    if(!row || row.output==null) return undefined;
    let result:unknown=typeof row.output==='object' && Object.hasOwn(row.output,'output') ? row.output : {output:row.output};
    for(const key of keys) { if(!result || typeof result!=='object' || !Object.hasOwn(result,key)) return undefined; result=(result as Record<string,unknown>)[key]; }
    return keys.length ? result : row.output;
  };
  if(Array.isArray(value)) return value.map(item=>savedArguments(item,snapshot));
  if(value && typeof value==='object') {
    const record=value as Record<string,unknown>;
    if(typeof record.$ref==='string') {const result=resolve(record.$ref);return result===undefined?value:result;}
    if(typeof record.$template==='string') return record.$template.replace(/\$\{([^}]+)\}/g,(token,path:string)=>{const result=resolve(path.trim());return result===undefined ? token : result===null ? '' : String(result);});
    return Object.fromEntries(Object.entries(record).map(([key,item])=>[key,savedArguments(item,snapshot)]));
  }
  return value;
}
/** Links are grounded in saved arguments; no guessed resource id or success output. */
export function recoveryDestination(step?:PlanStep):string|undefined {
  if(!step) return;
  const safe=(value:unknown)=>{if(typeof value!=='string')return;try{const url=new URL(value);if(url.protocol==='https:' && !url.username && !url.password)return url.href;}catch{/* Opaque ids are not URLs. */}};
  for(const field of ['url','siteUrl','site_url','webUrl']) {const url=safe(step.args[field]);if(url)return url;}
  const target=serviceRecoveryLink(serviceId(step.tool));
  if(target && typeof step.args[target.argument]==='string' && safe(target.url)) {const url=new URL(target.url);url.searchParams.set(target.query,step.args[target.argument] as string);return url.href;}
  return;
}

const CAUSE_LABELS: Record<string, string> = {
  AUTH_ERROR: 'Lỗi xác thực (AUTH_ERROR)',
  RATE_LIMIT: 'Giới hạn tần suất (RATE_LIMIT)',
  NOT_FOUND: 'Không tìm thấy luồng thư (NOT_FOUND)',
  VALIDATION: 'Dữ liệu không hợp lệ (VALIDATION)',
  SERVER_ERROR: 'Lỗi máy chủ (SERVER_ERROR)',
  NETWORK: 'Gián đoạn kết nối (NETWORK)',
  UNKNOWN: 'Chưa rõ trạng thái (UNKNOWN)',
};

function extractBatchUnknownDetails(snapshot: ExecutionSnapshot | null, pausedStepId?: string, pausedTool?: string) {
  const savedStep = pausedStepId ? snapshot?.steps.find(step => step.stepId === pausedStepId) : undefined;
  const rawError = (savedStep as { error?: unknown } | undefined)?.error;
  const rawDetails = rawError && typeof rawError === 'object' && !Array.isArray(rawError)
    ? (rawError as Record<string, unknown>).details
    : undefined;
  const detailsObj = rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
    ? (rawDetails as Record<string, unknown>)
    : null;
  const hasCompletedList = Array.isArray(detailsObj?.completedThreadIds);
  const completedThreadIds = hasCompletedList
    ? Array.from(new Set(
        (detailsObj!.completedThreadIds as unknown[])
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map(item => item.trim())
      ))
    : [];
  const failedThreadId = typeof detailsObj?.failedThreadId === 'string' && detailsObj.failedThreadId.trim().length > 0
    ? detailsObj.failedThreadId.trim()
    : null;
  const rawCause = typeof detailsObj?.causeCategory === 'string' ? detailsObj.causeCategory.trim() : '';
  const causeCategory = /^[A-Z0-9_:-]{1,64}$/i.test(rawCause) ? rawCause : null;
  const isBatchUnknown = pausedTool === 'gmail.batch_modify_threads' || hasCompletedList || failedThreadId !== null;
  return { isBatchUnknown, hasCompletedList, completedThreadIds, failedThreadId, causeCategory };
}

function formatThreadIdWithLabel(id: string, labels?: Record<string, string>): string {
  const title = typeof labels?.[id] === 'string' ? labels[id]!.trim() : '';
  return title && title !== id ? `${title} (${id})` : id;
}
function SavedWork({
  steps,
  snapshot,
  plan,
}: {
  steps: ExecutionStepInfo[];
  snapshot: ExecutionSnapshot | null;
  plan?: { connections?: ActivePlan['connections'] } | null;
}) { return <div className="v3-space-y-2 pt-2">{steps.map((step,index)=>{
  const savedRow=snapshot?.steps.find(row=>row.stepId===step.id);
  const isAsync=isAcceptedAsyncStepError(savedRow?.error,step.errorCode,step.errorDetails);
  const stepPolicy=(snapshot?.plan ?? plan)?.connections?.stepPolicies?.[step.id];
  return <div key={step.id} className={step.status==='succeeded' ? 'p-3 rounded-xl bg-white border border-[#E6DED3] flex items-center justify-between text-xs sm:text-sm gap-3' : 'p-3 rounded-xl bg-white/80 border border-dashed border-[#D6D6D0] flex items-center justify-between text-xs sm:text-sm text-[#6A5F56] gap-3'}>
    <div className="flex items-center gap-2.5 min-w-0"><span className={`w-5 h-5 rounded-full ${step.status==='succeeded'?'bg-emerald-100 text-emerald-800':'bg-neutral-200 text-[#51463E]'} flex items-center justify-center font-bold text-xs flex-shrink-0`}>{step.status==='succeeded'?<svg aria-hidden="true" className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M5 13l4 4L19 7"/></svg>:index+1}</span><span className={step.status==='succeeded'?'font-medium text-[#1a0e08] break-words min-w-0':'break-words min-w-0'}>Việc {index+1}: {step.description}</span></div>
    <div className="flex-shrink-0">{step.status==='succeeded' && step.duration && <span className="text-xs text-[#6A5F56] mr-2">{step.duration}</span>}<OutcomeLink step={step} stepPolicy={stepPolicy} className="text-[#B43E00] hover:underline font-medium inline-flex items-center gap-1"/>{step.status!=='succeeded' && <span className={isAsync ? 'text-[#7A4100] font-medium' : 'text-[#6A5F56] italic'}>{isAsync ? 'Đã tiếp nhận, chờ đối chiếu' : step.status==='pending'?'Chưa làm':statusLabel(step.status)}</span>}</div>
  </div>;
})}</div>; }
export function RecoveryMoment({
  request,
  moment,
  snapshot,
  plan,
  steps,
  services,
  controls,
}: {
  request?: string;
  moment: 7 | 8 | 9;
  snapshot: ExecutionSnapshot | null;
  plan?: { steps?: PlanStep[]; resourceLabels?: Record<string, string>; connections?: ActivePlan['connections'] } | null;
  steps: ExecutionStepInfo[];
  services: ServiceInfo[];
  controls: RecoveryControls | null;
}) {
  const [dialog,setDialog]=useState<'stop'|'edit'|null>(null);
  const effectivePlan = snapshot?.plan ?? plan;
  const unknown=steps.filter(step=>step.status==='unknown');
  const paused=steps.find(step=>step.id===snapshot?.execution.pausedStepId && (step.status==='unknown'||step.status==='failed')) ?? unknown[0] ?? steps.find(step=>step.status==='failed');
  const planStep=effectivePlan?.steps?.find(step=>step.id===paused?.id);
  const actions=snapshot?.recoveryActions ?? [];
  const busy=controls?.busy ?? false;
  const bindings=effectivePlan?.connections?.bindings;
  const stepPolicies=effectivePlan?.connections?.stepPolicies;
  const service=serviceName(serviceId(paused?.tool ?? ''),services,bindings);
  const destination=recoveryDestination(planStep && snapshot ? {...planStep,args:savedArguments(planStep.args,snapshot) as Record<string,unknown>}:planStep);
  const hasUnknown=unknown.length>0;
  const pausedSnapshotStep=paused ? snapshot?.steps.find(step=>step.stepId===paused.id) : undefined;
  const asyncReceipt=paused
    ? extractAcceptedAsyncReceipt(pausedSnapshotStep?.error, paused.errorCode, paused.errorDetails)
    : { isAcceptedAsync: false };
  const hasAcceptedAsync=steps.some(step=>{
    const savedRow=snapshot?.steps.find(row=>row.stepId===step.id);
    return isAcceptedAsyncStepError(savedRow?.error, step.errorCode, step.errorDetails);
  });
  const hasExternalUnknown=steps.some(step=>step.status==='unknown' && isExternalTool(step.tool));
  const stopOnlyUnknown=hasAcceptedAsync || hasExternalUnknown || (hasUnknown && !actions.includes('skip'));
  const externalStepTarget=paused && isExternalTool(paused.tool)
    ? externalTargetSummary(planStep ?? { id: paused.id, tool: paused.tool, description: paused.description, args: {} }, effectivePlan, effectivePlan?.resourceLabels)
    : undefined;
  const gmailSender = effectivePlan?.connections?.gmail?.email;
  const sentFolder = paused?.status === 'unknown' && ['gmail.send_message', 'gmail.reply', 'gmail.forward'].includes(planStep?.tool ?? '') && gmailSender
    ? `https://mail.google.com/mail/?authuser=${encodeURIComponent(gmailSender)}#sent` : undefined;
  const mycalendarEmail = effectivePlan?.connections?.mycalendar?.email;
  const calendarCheckUrl = paused?.status === 'unknown' && planStep?.tool === 'mycalendar.create_event' && mycalendarEmail
    ? `https://calendar.google.com/calendar/r?authuser=${encodeURIComponent(mycalendarEmail)}` : undefined;
  const mysheetsEmail = effectivePlan?.connections?.mysheets?.email;
  const spreadsheetCheckUrl = paused?.status === 'unknown' && ['mysheets.append_rows', 'mysheets.update_rows', 'mysheets.create_sheet', 'sheets.append_rows', 'sheets.update_rows', 'sheets.create_sheet'].includes(planStep?.tool ?? '')
    ? (typeof planStep?.args.spreadsheetId === 'string' && planStep.args.spreadsheetId ? `https://docs.google.com/spreadsheets/d/${encodeURIComponent(planStep.args.spreadsheetId)}/edit` : 'https://docs.google.com/spreadsheets') : undefined;
  const notionWorkspace = effectivePlan?.connections?.notion?.workspaceName;
  const notionCheckUrl = paused?.status === 'unknown' && ['notion.create_page', 'notion.update_page', 'notion.append_text', 'notion.append_blocks', 'notion.add_comment'].includes(planStep?.tool ?? '')
    ? 'https://www.notion.so' : undefined;
  const trelloUsername = effectivePlan?.connections?.trello?.username;
  const trelloCheckUrl = moment === 8 && paused?.status === 'unknown' && Boolean(trelloUsername) && ['trello.create_card', 'trello.update_card', 'trello.add_member', 'trello.remove_member', 'trello.add_checklist', 'trello.update_checklist_item', 'trello.add_comment', 'trello.create_list', 'trello.set_card_due_complete', 'trello.add_label', 'trello.remove_label'].includes(planStep?.tool ?? '')
    ? (typeof planStep?.args.boardId === 'string' && planStep.args.boardId ? `https://trello.com/b/${encodeURIComponent(planStep.args.boardId)}` : 'https://trello.com') : undefined;
  const myjiraAccount = effectivePlan?.connections?.myjira?.atlassianAccountId;
  const myjiraCheckUrl = moment === 8 && paused?.status === 'unknown' && ['myjira.create_issue', 'myjira.update_issue', 'myjira.transition_issue', 'myjira.add_comment'].includes(planStep?.tool ?? '')
    ? 'https://www.atlassian.com/software/jira' : undefined;
  const canRetry=moment===7 && !hasUnknown && !hasAcceptedAsync && paused?.status==='failed' && actions.includes('retry');
  const canContinue=moment===9 && !hasUnknown && !hasAcceptedAsync && !steps.some(step=>['failed','running'].includes(step.status)) && actions.includes('continue');
  const canSkip=Boolean(paused) && !hasAcceptedAsync && !hasExternalUnknown && actions.includes('skip');
  const canSlackReconcile=Boolean(paused) && !hasAcceptedAsync && !hasExternalUnknown && actions.includes('slack-reconcile');
  const error=paused?.error ?? 'Dịch vụ không thể hoàn thành việc này.';
  const batchUnknown = paused?.status === 'unknown'
    ? extractBatchUnknownDetails(snapshot, paused.id, paused.tool)
    : { isBatchUnknown: false, hasCompletedList: false, completedThreadIds: [] as string[], failedThreadId: null as string | null, causeCategory: null as string | null };
  const resourceLabels = effectivePlan?.resourceLabels;
  const hasPriorSucceededSteps = steps.some(step => step.status === 'succeeded');
  const unknownInstructions=<>
    {asyncReceipt.isAcceptedAsync ? (
      <div data-testid="accepted-async-recovery-card" className="v3-space-y-2 p-4 rounded-xl bg-[#FEF8EC] border border-[#F2DFB6] text-xs sm:text-sm text-[#6E3B00]">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="px-2 py-0.5 rounded-[6px] bg-white border border-[#F2DFB6] text-[#7A4100] text-xs font-semibold">
            Đã tiếp nhận, chờ đối chiếu
          </span>
          {externalStepTarget && (
            <span className="text-xs text-[#6E3B00] font-mono break-all">{externalStepTarget}</span>
          )}
        </div>
        <p className="leading-relaxed text-[#1a0e08]">
          Dịch vụ ngoài đã tiếp nhận yêu cầu xử lý bất đồng bộ (HTTP 202 Accepted) và chưa có kết quả cuối cùng.
        </p>
        {asyncReceipt.location && (
          <p className="text-xs break-all">
            Theo dõi trạng thái tại:{' '}
            <a
              href={asyncReceipt.location}
              target="_blank"
              rel="noopener noreferrer"
              className="font-mono underline text-[#B43E00]"
            >
              {asyncReceipt.location}
            </a>
          </p>
        )}
        {asyncReceipt.retryAfter && (
          <p className="text-xs">
            Thời gian kiểm tra lại: <span className="font-semibold">{asyncReceipt.retryAfter}</span>
          </p>
        )}
      </div>
    ) : (
      <p className="text-base text-brand-text leading-relaxed">
        Tôi không chắc lệnh đã tới {service || 'dịch vụ'} hay chưa. Hãy kiểm tra trên {service || 'dịch vụ'} trước khi quyết định.
        {externalStepTarget ? ` (${externalStepTarget})` : ''}
      </p>
    )}
    {batchUnknown.isBatchUnknown && (
      <div data-testid="batch-unknown-details" className="v3-space-y-2.5 p-4 rounded-xl bg-amber-50/70 border border-amber-200 text-xs sm:text-sm text-[#1a0e08]">
        <div className="font-semibold text-amber-900">Trạng thái xử lý từng phần của lô luồng thư:</div>
        <div className="v3-space-y-1">
          <div className="font-medium text-[#4a4038]">Luồng thư đã xác nhận cập nhật:</div>
          {batchUnknown.completedThreadIds.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {batchUnknown.completedThreadIds.map(id => (
                <span key={id} className="px-2.5 py-1 rounded-lg bg-white border border-amber-200 text-[#1a0e08] font-medium max-w-full break-words [overflow-wrap:anywhere]">
                  {formatThreadIdWithLabel(id, resourceLabels)}
                </span>
              ))}
            </div>
          ) : batchUnknown.hasCompletedList ? (
            <p className="text-[#51463E]">Chưa có luồng thư nào được xác nhận hoàn tất trước khi gián đoạn.</p>
          ) : (
            <p className="text-[#51463E]">Chưa nhận được danh sách mã luồng thư đã xác nhận từ máy chủ; hãy đối chiếu trực tiếp trên Gmail.</p>
          )}
        </div>
        <div className="v3-space-y-1">
          <div className="font-medium text-[#4a4038]">Luồng thư gián đoạn / chưa rõ kết quả:</div>
          <p className="text-[#1a0e08] break-words [overflow-wrap:anywhere]">
            {batchUnknown.failedThreadId
              ? `${formatThreadIdWithLabel(batchUnknown.failedThreadId, resourceLabels)} (các luồng thư tiếp theo trong lô chưa được xử lý tiếp)`
              : 'Chưa xác định được luồng thư dừng cụ thể; một phần lô có thể đã được cập nhật.'}
          </p>
        </div>
        {batchUnknown.causeCategory && (
          <div className="text-xs text-amber-900">
            <span className="font-semibold">Nguyên nhân ghi nhận:</span>{' '}
            <span>{CAUSE_LABELS[batchUnknown.causeCategory] ?? batchUnknown.causeCategory}</span>
          </div>
        )}
      </div>
    )}
    <div className="v3-space-y-2 p-4 rounded-xl bg-neutral-50 border border-neutral-200 text-xs sm:text-sm"><div className="font-semibold text-neutral-800">Hướng dẫn xử lý:</div>{stopOnlyUnknown ? (
      <p className="text-neutral-700 leading-relaxed">
        Hệ thống đã gửi yêu cầu nhưng chưa có xác nhận hoàn tất cuối cùng nên không thể thử lại hoặc bỏ qua tự động. Hãy kiểm tra trên dịch vụ ngoài rồi dừng kế hoạch.
      </p>
    ) : (
      <ul className="v3-space-y-1.5 text-neutral-700">
        <li className="flex items-start gap-2"><span className="text-emerald-600 font-bold">•</span><span>{batchUnknown.isBatchUnknown ? 'Nếu đã kiểm tra trên Gmail và thấy toàn bộ lô đã cập nhật đúng → bỏ qua bước này và làm tiếp.' : 'Nếu đã thấy kết quả → bỏ qua bước này và làm tiếp.'}</span></li>
        <li className="flex items-start gap-2"><span className="text-red-600 font-bold">•</span><span>{batchUnknown.isBatchUnknown ? 'Nếu chưa có đủ trên Gmail: dừng kế hoạch, kiểm tra nhãn trực tiếp trên Gmail và chỉ tạo yêu cầu mới cho các luồng thư chưa được cập nhật — không chạy lại toàn bộ lô và không lặp lại các bước hay luồng thư đã hoàn tất.' : hasPriorSucceededSteps ? 'Nếu chưa có: dừng kế hoạch và chỉ tạo yêu cầu mới cho phần việc chưa thực hiện (không chạy lại các bước đã hoàn tất).' : 'Nếu chưa có: dừng kế hoạch rồi tạo yêu cầu mới cho bước chưa thực hiện.'}</span></li>
      </ul>
    )}</div><div className="text-xs text-neutral-500 italic">* Lưu ý an toàn: Để tránh ghi lặp, hệ thống không thử lại ở bước chưa rõ kết quả.</div>
  </>;
  return <section id={`moment-${moment}`} className="stage-section is-active w-full max-w-3xl mx-auto" aria-label="Cockpit" data-moment={moment} aria-labelledby={`heading-moment-${moment}`} aria-busy={busy}>
    <div className="rounded-2xl border border-[#E6DED3] bg-white shadow-sm overflow-hidden">
      <div className="px-5 sm:px-6 py-3 bg-[#F8F4EE] border-b border-[#EAEAE4] flex items-center justify-between gap-2 text-xs">
        <div className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 ${moment===7?'bg-red-50 text-red-800 border-red-200':moment===8?'bg-amber-50 text-amber-800 border-amber-200':'bg-white text-[#1a0e08] border-[#D6D6D0]'} text-xs font-semibold rounded-full border`}>
          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d={moment===7?'M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z':moment===8?'M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z':'M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15'}/></svg>
          <span>{moment===7?'Cần bạn xử lý · Lỗi đã biết':moment===8?'Cần bạn xử lý · Chưa chắc kết quả':'Khôi phục phiên làm việc'}</span>
        </div>
      </div>
      <div className="p-5 sm:p-6 v3-space-y-5">
        <div className="v3-space-y-1">
          <RequestEcho request={request} />
          <h1 id={`heading-moment-${moment}`} className="font-sans text-xl sm:text-2xl text-[#1a0e08] font-semibold tracking-tight leading-snug" tabIndex={-1}>{moment===7?`${service} chưa hoàn thành việc này`:moment===8?`Chưa rõ kết quả trên ${service}`:'Hệ thống vừa khởi động lại'}</h1>
          {moment===7 && <p className="text-sm text-[#51463E]">{paused?.description}</p>}
        </div>
        <div className={card}>
          {moment===7 ? <>
            <div className="v3-space-y-1"><div className="text-xs font-semibold text-[#6A5F56]">Chuyện gì đã xảy ra</div><p className="text-sm text-[#1a0e08] leading-relaxed">{error}</p></div>
            <div className="v3-space-y-1.5 pt-3 border-t border-[#EAEAE4]"><div className="text-xs font-semibold text-[#6A5F56]">Ảnh hưởng hiện tại</div><div className="text-sm text-[#1a0e08] v3-space-y-1.5">{steps.filter(step=>step.status==='succeeded' || step.status==='pending').map(step=><div key={step.id} className={`flex items-start gap-2 ${step.status==='succeeded'?'text-emerald-800':'text-amber-800'}`}>{step.status==='succeeded'?<svg aria-hidden="true" className="w-4 h-4 text-emerald-700 mt-0.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M5 13l4 4L19 7"/></svg>:<svg aria-hidden="true" className="w-4 h-4 text-amber-700 mt-0.5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>}<span>Việc {steps.indexOf(step)+1} ({serviceName(serviceId(step.tool),services,bindings)}): {step.status==='succeeded'?'đã xong và được giữ nguyên.':'tạm thời chưa làm.'} <OutcomeLink step={step} stepPolicy={stepPolicies?.[step.id]} className="text-[#B43E00] hover:underline font-medium inline-flex items-center gap-1"/></span></div>)}</div></div>
            <div className="p-3.5 rounded-xl bg-white border border-[#E6DED3] text-xs sm:text-sm text-[#1a0e08] v3-space-y-1"><span className="font-semibold text-[#B43E00]">Cần làm gì:</span>{' '}<p className="text-[#51463E]">Kiểm tra quyền truy cập và nội dung của việc chưa làm, rồi chọn cách xử lý dưới đây.</p></div>
          </> : moment===8 ? unknownInstructions : <>
            <p className="text-sm sm:text-base text-[#1a0e08] leading-relaxed">Hệ thống vừa khởi động lại trong lúc đang làm việc của bạn. Các kết quả đã lưu được giữ nguyên; các việc còn chờ chưa từng được gửi tới dịch vụ.</p>
            <SavedWork steps={steps} snapshot={snapshot} plan={effectivePlan}/>
            {hasUnknown ? unknownInstructions : !canContinue && <p className="text-xs text-[#6A5F56]">Chưa đủ dữ liệu để làm tiếp an toàn. Bạn chỉ có thể dừng kế hoạch này.</p>}
          </>}
          {paused && <details className="text-xs text-[#6A5F56]"><summary className="cursor-pointer hover:text-[#1a0e08]">Chi tiết để đối chiếu</summary><div className="mt-1.5 p-2.5 rounded-lg bg-white border border-[#E6DED3] v3-space-y-1"><code className="text-[11px] text-[#1a0e08]">{paused.tool}</code><p>{paused.description}</p>{planStep && snapshot && <pre className="whitespace-pre-wrap break-all text-[11px]">{JSON.stringify(sanitizeTechPreviewValue(savedArguments(planStep.args,snapshot)),null,2)}</pre>}{paused.duration && <p>{paused.duration}</p>}</div></details>}
        </div>
        {sentFolder && <p className="text-sm text-[#1a0e08]">Hãy tự kiểm tra thư đã gửi rồi chọn Bỏ qua hoặc Dừng. <a href={sentFolder} target="_blank" rel="noopener noreferrer" className="text-[#B43E00] font-medium underline">Mở thư mục Đã gửi</a></p>}
        {calendarCheckUrl && <p className="text-sm text-[#1a0e08]">Hãy tự kiểm tra trên Google Calendar của {mycalendarEmail} rồi chọn Bỏ qua hoặc Dừng. <a href={calendarCheckUrl} target="_blank" rel="noopener noreferrer" className="text-[#B43E00] font-medium underline">Mở Google Calendar</a></p>}
        {spreadsheetCheckUrl && <p className="text-sm text-[#1a0e08]">Hãy tự kiểm tra trên Google Sheets{mysheetsEmail ? ` của ${mysheetsEmail}` : ''} rồi chọn Bỏ qua hoặc Dừng. <a href={spreadsheetCheckUrl} target="_blank" rel="noopener noreferrer" className="text-[#B43E00] font-medium underline">Mở Google Sheets</a></p>}
        {notionCheckUrl && <p className="text-sm text-[#1a0e08]">Hãy tự kiểm tra trên Notion{notionWorkspace ? ` (${notionWorkspace})` : ''} rồi chọn Bỏ qua hoặc Dừng. <a href={notionCheckUrl} target="_blank" rel="noopener noreferrer" className="text-[#B43E00] font-medium underline">Mở Notion kiểm tra</a></p>}
        {trelloCheckUrl && <p className="text-sm text-[#1a0e08]">Hãy tự kiểm tra trên Trello{trelloUsername ? ` (@${trelloUsername})` : ''} rồi chọn Bỏ qua hoặc Dừng. <a href={trelloCheckUrl} target="_blank" rel="noopener noreferrer" className="text-[#B43E00] font-medium underline">Mở Trello kiểm tra</a></p>}
        {myjiraCheckUrl && <p className="text-sm text-[#1a0e08]">Hãy tự kiểm tra trên Jira{myjiraAccount ? ` (${myjiraAccount})` : ''} rồi chọn Bỏ qua hoặc Dừng. <a href={myjiraCheckUrl} target="_blank" rel="noopener noreferrer" className="text-[#B43E00] font-medium underline">Mở Jira kiểm tra</a></p>}
        {controls?.error && <p role="alert" className="text-sm text-brand-danger">{controls.error}</p>}
      </div>
      <div className="px-4 sm:px-6 py-3 sm:py-4 bg-[#F8F4EE] border-t border-[#EAEAE4] flex flex-wrap items-center gap-2.5">
        {canSlackReconcile&&<button type="button" disabled={busy} onClick={()=>paused&&controls?.onSlackReconcile?.(paused.id)} className={primary}>Đối soát Slack</button>}
        {canRetry && <><button type="button" disabled={busy} onClick={()=>paused && controls?.onRetry(paused.id)} className={primary}>Thử lại việc {steps.findIndex(step=>step.id===paused?.id)+1}</button><button id="btn-recovery-edit" type="button" disabled={busy || !actions.includes('stop')} onClick={()=>setDialog('edit')} className={secondary}>Sửa rồi thử lại</button></>}
        {canContinue && <button type="button" disabled={busy} onClick={()=>controls?.onContinue()} className={primary}>Làm tiếp các việc còn lại</button>}
        {canSkip && <button type="button" disabled={busy} onClick={()=>paused && controls?.onSkip(paused.id)} className={hasUnknown?primary:secondary}>{hasUnknown?'Đã thấy kết quả → Bỏ qua bước này và làm tiếp':'Bỏ qua việc này'}</button>}
        {(actions.includes('stop') || ((hasAcceptedAsync || hasExternalUnknown) && Boolean(controls))) && <button id="btn-recovery-stop" type="button" disabled={busy} onClick={()=>setDialog('stop')} className={moment===7?'px-3.5 py-2 text-xs sm:text-sm font-medium text-[#51463E] hover:text-red-700 transition-colors disabled:opacity-50':secondary}>Dừng kế hoạch</button>}
        {hasUnknown && destination && <a href={destination} target="_blank" rel="noopener noreferrer" className="px-3.5 py-2 text-xs sm:text-sm font-medium text-[#51463E] hover:text-[#1a0e08] inline-flex items-center gap-1.5 transition-colors">Kiểm tra trên {service}<svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/></svg></a>}
        {busy && <p role="status" className="text-xs text-[#6A5F56]">Đang gửi yêu cầu và tải lại trạng thái…</p>}
      </div>
    </div>
    {dialog==='stop' && createPortal(<CockpitDialog title="Dừng kế hoạch?" returnFocusId="btn-recovery-stop" onClose={()=>{if(!busy)setDialog(null);}}><div className="p-5 v3-space-y-4"><p className="text-sm text-[#51463E] leading-relaxed">Không thể chạy tiếp sau khi dừng. Các kết quả đã có và bằng chứng chưa rõ kết quả được giữ nguyên.</p><div className="flex flex-wrap justify-end gap-2.5"><button type="button" disabled={busy} className={secondary} onClick={()=>setDialog(null)}>Tiếp tục xem</button><button type="button" disabled={busy} className={primary} onClick={()=>{setDialog(null);controls?.onStop();}}>Dừng hẳn quy trình</button></div></div></CockpitDialog>,document.body)}
    {dialog==='edit' && paused && createPortal(<RecoveryEditor tool={paused.tool} stepArgs={snapshot && planStep ? savedArguments(planStep.args,snapshot) as Record<string,unknown> : planStep?.args} busy={busy} onClose={()=>setDialog(null)} onSubmit={(args,prompt)=>{setDialog(null);controls?.onEdit(paused.id,args,prompt);}}/>,document.body)}
  </section>;
}
