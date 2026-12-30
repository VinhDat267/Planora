// Structure and classes from PROTO-01 ResponsesPage; demo controls are omitted.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ServiceLogo } from '../../components/ServiceLogo';
import { NativeOAuthHostConfirm, type NativeOAuthHosts } from '../../components/NativeOAuthHostConfirm';
import { apiClient } from '../../services/api-client';
import { getActiveWorkspaceId, subscribeWorkspace } from '../../services/workspace-storage';
import { conversationReturnPath, gmailSessionOwner, redirectToGmail, mycalendarSessionOwner, redirectToMyCalendar, mysheetsSessionOwner, redirectToMySheets } from '../../services/gmail-connection';
import { trelloSessionOwner, redirectToTrello } from '../../services/trello-connection';
import { githubSessionOwner, redirectToGitHub } from '../../services/github-connection';
import { notionSessionOwner, redirectToNotion } from '../../services/notion-connection';
import { telegramSessionOwner, buildTelegramCallbackPath } from '../../services/telegram-connection';
import { jiraApi } from '../../services/jira-api';
import { jiraSessionOwner, redirectToJira } from '../../services/jira-connection';
import { normalizeRefusalResourceBlock } from '../../services/refusal-resource';
import type { ChatMessage, ClarificationState, RefusalCause, RefusalResourceBlock, ServiceInfo } from '../../types';
import { RequestEcho, useScheduledOrigin } from '../Cockpit/RequestEcho';
import { serviceName as formatCockpitServiceName } from '../Cockpit/presentation';

const JIRA_SETTINGS_PATH = '/settings#ji' + 'ra';

const secondary = 'px-4 py-2 bg-white hover:bg-neutral-50 text-[#1a0e08] border border-[#E6DED3] text-xs sm:text-sm font-medium rounded-xl transition-colors';
const primary = 'px-4 py-2 bg-[#C84300] hover:bg-[#A83800] text-white text-xs sm:text-sm font-semibold rounded-xl shadow-sm transition-colors';
const labels = { healthy: 'Kết nối tốt', unhealthy: 'Không kết nối được', unchecked: 'Chưa kiểm tra', unconfigured: 'Chưa kết nối' };

export function clarificationVariant(clarification: ClarificationState | null, request: string): 'read-only' | 'destination' | null {
  if (!clarification) return null;
  if (clarification.reason === 'read_only') return 'read-only';
  if (clarification.reason === 'destination') return 'destination';
  // Legacy saved messages predate the structured reason. These hints choose
  // presentation only; every displayed answer remains the planner's.
  const text = `${clarification.question} ${clarification.context ?? ''}`;
  if (/không (?:tìm )?thấy|không tìm được|ngoài phạm vi|chưa (?:được )?cấp phép/i.test(text)) return 'destination';
  if (/^(?:liệt kê|xem|đọc|tìm|cho (?:tôi|mình) xem)(?:\s|$)/i.test(request.trim()) || /chỉ (?:để )?(?:xem|đọc)|làm gì với danh sách/i.test(text)) return 'read-only';
  return null;
}
export function NoWritesNotice() {
  return <div className="mt-4 pt-3 border-t border-[#F3F4F6] flex items-center gap-2 text-xs text-[#6A5F56]">
    <svg aria-hidden="true" className="w-4 h-4 text-[#16A34A] flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" /></svg>
    <span>Chưa có gì được ghi lên công cụ nào.</span>
  </div>;
}
export function AnswerMoment({ message, request, services }: { message: ChatMessage; request: string; services: ServiceInfo[] }) {
  const [expanded, setExpanded] = useState(false);
  const lookups = message.metadata?.lookups ?? [];
  const directory = message.metadata?.usedDirectory ?? [];
  const serviceName = (id: string) => formatCockpitServiceName(id, services);
  const names = [...new Set([...lookups.map(lookup => lookup.tool.split('.')[0]), ...directory])].map(serviceName);
  const source = [lookups.length ? `${lookups.length} lần tra cứu` : '', directory.length ? `Danh mục ${directory.map(serviceName).join(', ')}` : ''].filter(Boolean).join(' · ');
  const safeLink = (link: string) => { try { return new URL(link).protocol === 'https:'; } catch { return false; } };
  return <ResponseCard request={request} title="Câu trả lời" moment="answer">
    <p data-answer-text className="text-sm sm:text-base text-[#1a0e08] leading-relaxed whitespace-pre-wrap break-words">{message.content}</p>
    <p className="text-xs sm:text-sm text-[#6A5F56]">{source}{source ? ' · ' : ''}hãy kiểm lại ở {names.join(', ') || 'dịch vụ đã kết nối'}.</p>
    {lookups.length > 0 && <div>
      <button type="button" className={secondary} aria-expanded={expanded} aria-controls="answer-lookups" onClick={() => setExpanded(value => !value)}>Đã tra cứu</button>
      {expanded && <ul id="answer-lookups" className="mt-3 v3-space-y-3 text-xs sm:text-sm break-words">
        {lookups.map((lookup, index) => <li key={index} className="border border-[#E8E0D6] rounded-xl p-3">
          <p className="font-mono">{lookup.tool}</p>{lookup.query !== undefined && <p>{lookup.query}</p>}
          <p>{lookup.resultCount} kết quả</p>
          {lookup.links.filter(safeLink).map(link => <p key={link}><a className="text-[#B43E00] underline break-all" href={link} target="_blank" rel="noopener noreferrer">{link}</a></p>)}
        </li>)}
      </ul>}
    </div>}
  </ResponseCard>;
}
function ResponseCard({ request, title, children, moment }: { request: string; title: string; children: ReactNode; moment: string }) {
  const origin = useScheduledOrigin();
  const badgeLabel = moment === 'answer' ? 'Phản hồi tra cứu' : moment === 'refusal' ? 'Cần bổ sung kết nối / quyền' : 'Cần xác nhận thêm';
  return <section id={`moment-${moment}`} data-moment={moment} aria-label="Cockpit" className="w-full max-w-3xl mx-auto">
    <div className="rounded-2xl border border-[#E6DED3] bg-white shadow-sm overflow-hidden">
      <div className="px-4 sm:px-6 py-2.5 bg-[#F8F4EE] border-b border-[#EAEAE4] flex items-center justify-between text-xs text-[#51463E] gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-[#1a0e08]">Planora</span>
          <span className="text-[#9CA3AF]" aria-hidden="true">·</span>
          <span>{badgeLabel}</span>
        </div>
        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-white border border-[#E6DED3] text-[#51463E]">
          <span className="w-1.5 h-1.5 rounded-full bg-[#9CA3AF]" />
          Chưa lập kế hoạch
        </span>
      </div>
      <div className="p-3.5 sm:p-6 v3-space-y-2.5 sm:v3-space-y-4 min-w-0">
        {origin ? <RequestEcho request={request} /> : <div className="text-xs sm:text-sm text-[#51463E] flex flex-wrap items-baseline gap-1.5">
          <span className="text-[#6A5F56]">Bạn nhờ:</span>
          <span>“<span id="user-request-bubble-text" className="font-medium text-[#1a0e08] leading-relaxed break-words">{request}</span>”</span>
        </div>}
        <h1 id="response-card-title" tabIndex={-1} className="font-sans font-semibold text-base sm:text-2xl text-[#1a0e08] tracking-tight focus:v3-outline-none focus:ring-2 focus:ring-[#C84300]/20 rounded-lg break-words">{title}</h1>
        {children}
        <NoWritesNotice />
      </div>
    </div>
  </section>;
}
/** "A", "A và B", "A, B và C". */
const listOf = (names: string[]) => names.length > 1 ? `${names.slice(0, -1).join(', ')} và ${names[names.length - 1]}` : names[0] ?? '';

export function RefusalMoment({ message, request, services, canConfigure, navigate, onEdit, connectFromChat = false, conversationId, onResend, servicesLoading, servicesError, onRefreshServices }: {
  message: ChatMessage; request: string; services: ServiceInfo[]; canConfigure: boolean;
  navigate: (path: string) => void; onEdit: (text: string) => void;
  /** OAUTH-01, only while GMAIL_ENABLED is on. Off, the screen stays as before: no reading again, no "Gửi lại yêu cầu". */
  connectFromChat?: boolean;
  /** The conversation on screen: connecting Gmail from here comes back to it (OAUTH-01). */
  conversationId?: string | null;
  /** Sends the request again as a new message, once every missing service can be used. */
  onResend?: (text: string) => void;
  servicesLoading?: boolean;
  /** Error message when the latest /api/services refresh failed; prevents treating an empty or stale list as disconnected. */
  servicesError?: string | null;
  /** Reads the services again: the list loaded with the page may be older than this refusal. */
  onRefreshServices?: () => void;
}) {
  const metadata = message.metadata;
  const legacy = message.content.replace(/^Từ chối yêu cầu:\s*/, '').split(/\nGợi ý:\s*/);
  const reason = metadata?.reason || legacy[0];
  const suggestion = metadata?.suggestion || legacy.slice(1).join('\n');
  const unavailable = metadata?.unavailableServices ?? [];
  const hasPersonalRecoveryService = unavailable.some(
    row => row.id === 'trello' || row.id === 'github' || row.id === 'notion' || row.id === 'telegram' || row.id === 'myjira',
  );
  const refresh = useRef(onRefreshServices);
  refresh.current = onRefreshServices;
  useLayoutEffect(() => {
    if (connectFromChat || hasPersonalRecoveryService) {
      refresh.current?.();
    }
  }, [message.id, connectFromChat, hasPersonalRecoveryService]);
  const ids = new Set(unavailable.map(row => row.id));
  const rawRelevant = services.filter(service => ids.has(service.id) || new RegExp(`(^|[^\\p{L}\\p{N}])${service.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\p{L}\\p{N}]|$)`, 'iu').test(request));
  const mergedRows = [...rawRelevant, ...unavailable.filter(row => !rawRelevant.some(service => service.id === row.id)).map(row => ({ ...row, connected: false, configured: false, connectionStatus: 'unconfigured' as const }))];
  const rows = mergedRows.filter((row, idx) => idx === mergedRows.findIndex(other => other.name.trim().toLocaleLowerCase() === row.name.trim().toLocaleLowerCase()));
  // What the refusal named may be usable by now: Gmail/MyCalendar/MySheets once this person connected it, a shared service once configured.
  const current = (id: string) => services.find(service => service.id === id);
  const githubCheckFailed = Boolean(servicesError);
  const githubChecking = Boolean(servicesLoading);
  const canRecoverShared = connectFromChat || hasPersonalRecoveryService;
  const isSharedServiceUsable = (svc: ServiceInfo | undefined): boolean => {
    if (!svc || svc.configured !== true) return false;
    if (svc.connectionStatus === 'unhealthy' || svc.connectionStatus === 'unconfigured') return false;
    if (svc.connectionStatus === 'healthy' || svc.connectionStatus === 'unchecked') return true;
    return svc.connected !== false;
  };
  const usable = (id: string) => {
    if (servicesError) return false;
    if (id === 'github') return !servicesLoading && current('github')?.personalStatus === 'connected';
    return id === 'trello' || id === 'telegram' || id === 'myjira'
      ? current(id)?.personalStatus === 'connected'
      : id === 'notion'
      ? current('notion')?.personalStatus === 'connected' || Boolean(canRecoverShared && isSharedServiceUsable(current('notion')))
      : id === 'gmail' || id === 'mycalendar' || id === 'mysheets'
      ? Boolean(connectFromChat && current(id)?.personalStatus === 'connected')
      : Boolean(canRecoverShared && isSharedServiceUsable(current(id)));
  };
  const reconnect = connectFromChat && current('gmail')?.personalStatus === 'reconnect_required';
  const mycalStatus = current('mycalendar')?.personalStatus;
  const mysheetsStatus = current('mysheets')?.personalStatus;
  const trelloStatus = current('trello')?.personalStatus;
  const githubStatus = current('github')?.personalStatus;
  const githubRetryable =
    githubCheckFailed || githubChecking || githubStatus === 'temporarily_unavailable';
  const notionStatus = current('notion')?.personalStatus;
  const telegramStatus = current('telegram')?.personalStatus;
  const myjiraStatus = current('myjira')?.personalStatus;
  const missing = unavailable.filter(row => !usable(row.id));
  const blockedResource = normalizeRefusalResourceBlock(metadata?.blockedResource);
  const effectiveCause: RefusalCause =
    metadata?.refusalCause === 'service_unavailable' ||
    metadata?.refusalCause === 'resource_permission' ||
    metadata?.refusalCause === 'policy_restricted'
      ? metadata.refusalCause
      : /JIRA_LLM_EGRESS_DISABLED|JIRA_LEGACY_SHARED_DISABLED|chỉ khả dụng (?:ở|trong)|không ở trong ngữ cảnh Jira|không phải chủ sở hữu hội thoại|Workspace tổ chức không hoạt động|không phải thành viên hoạt động của Jira|Tính năng Jira chưa được kích hoạt|Hội thoại không tồn tại|không hợp lệ hoặc không được hỗ trợ/i.test(reason)
      ? 'policy_restricted'
      : /chỉ cho xem|chỉ có quyền (?:xem|đọc)|chưa có quyền ghi|không nằm trong (?:danh sách|phạm vi)|chưa được cấp quyền truy cập Jira site|chưa được chọn trong workspace|không tồn tại trong workspace|đã bị vô hiệu hóa|đã bị chuyển sang project|thiếu siteId hợp lệ/i.test(reason)
      ? 'resource_permission'
      : 'service_unavailable';
  type MySheetsUnmetReason =
    | { kind: 'incomplete' }
    | { kind: 'out_of_scope'; resourceId: string; requiredAccess: 'read' | 'write' }
    | { kind: 'read_only'; resourceId: string }
    | { kind: 'unverified_edit'; resourceId: string };
  const mysheetsSvc = current('mysheets');
  const firstUnmetSheet: MySheetsUnmetReason | null = (() => {
    if (blockedResource?.serviceId !== 'mysheets' || blockedResource.issue === 'missing_write_scope') {
      return null;
    }
    const allowedScope = Array.isArray(mysheetsSvc?.allowedScope) ? mysheetsSvc.allowedScope : [];
    const selectedSheets = Array.isArray(mysheetsSvc?.selectedSpreadsheets)
      ? mysheetsSvc.selectedSpreadsheets
      : undefined;
    const checkTarget = (resourceId: string, requiredAccess: 'read' | 'write'): MySheetsUnmetReason | null => {
      if (!allowedScope.includes(resourceId)) {
        return { kind: 'out_of_scope', resourceId, requiredAccess };
      }
      if (requiredAccess === 'write') {
        const selected = selectedSheets?.find(item => item.id === resourceId);
        if (selected?.canEdit !== true) {
          return selected?.canEdit === false
            ? { kind: 'read_only', resourceId }
            : { kind: 'unverified_edit', resourceId };
        }
      }
      return null;
    };

    if (blockedResource.sheetRequirements !== undefined) {
      const reqs = blockedResource.sheetRequirements;
      if (!reqs.complete || reqs.targets.length === 0) {
        return { kind: 'incomplete' };
      }
      for (const target of reqs.targets) {
        const unmet = checkTarget(target.resourceId, target.requiredAccess);
        if (unmet) return unmet;
      }
      return null;
    }

    if (!blockedResource.resourceId) {
      return { kind: 'incomplete' };
    }
    // Older refusals lack the requested access level. Require edit permission when it is unknown.
    const legacyAccess: 'read' | 'write' =
      blockedResource.issue === 'read_only' || blockedResource.requiredAccess !== 'read'
        ? 'write'
        : 'read';
    return checkTarget(blockedResource.resourceId, legacyAccess);
  })();
  const isRefusalCauseResolved = (): boolean => {
    if (effectiveCause === 'service_unavailable') return true;
    if (effectiveCause === 'policy_restricted') return false;
    if (!blockedResource?.resourceId || !usable(blockedResource.serviceId)) return false;
    const svc = current(blockedResource.serviceId);
    if (!svc) return false;
    if (blockedResource.serviceId === 'mysheets' && blockedResource.issue !== 'missing_write_scope') {
      return firstUnmetSheet === null;
    }
    if (blockedResource.issue === 'out_of_scope') {
      if (!Array.isArray(svc.allowedScope)) return false;
      if (blockedResource.serviceId === 'notion') {
        const target = blockedResource.resourceId.toLowerCase();
        return svc.allowedScope.some(entry => entry.toLowerCase() === target);
      }
      return svc.allowedScope.includes(blockedResource.resourceId);
    }
    return false;
  };
  const causeResolved = isRefusalCauseResolved();
  const isServiceBlockedByCause = (serviceId: string): boolean =>
    !causeResolved &&
    ids.has(serviceId) &&
    usable(serviceId) &&
    (effectiveCause === 'policy_restricted' ||
      (effectiveCause === 'resource_permission' &&
        (!blockedResource || blockedResource.serviceId === serviceId)));
  const recovered = unavailable.filter(row => usable(row.id) && !isServiceBlockedByCause(row.id));
  const allRecovered =
    unavailable.length > 0 &&
    missing.length === 0 &&
    causeResolved &&
    !servicesLoading &&
    !servicesError;
  const resend = allRecovered && onResend;
  const hasGmail = missing.some(row => row.id === 'gmail');
  const hasMyCalendar = missing.some(row => row.id === 'mycalendar');
  const hasMySheets = missing.some(row => row.id === 'mysheets');
  const hasTrello = missing.some(row => row.id === 'trello');
  const hasGitHub = missing.some(row => row.id === 'github');
  const notionSvc = current('notion');
  const isNotionPersonal = notionSvc ? Boolean(notionSvc.personalStatus) : Boolean(conversationId);
  const hasNotion = isNotionPersonal && missing.some(row => row.id === 'notion');
  const hasTelegram = missing.some(row => row.id === 'telegram');
  const hasMyJira = missing.some(row => row.id === 'myjira');
  const shared = missing.filter(row => row.id !== 'gmail' && row.id !== 'mycalendar' && row.id !== 'mysheets' && row.id !== 'trello' && row.id !== 'github' && (!isNotionPersonal || row.id !== 'notion') && row.id !== 'telegram' && row.id !== 'myjira');
  const path = shared.length === 1 ? `/settings#${encodeURIComponent(shared[0].id)}` : '/settings';
  const deriveRefusalBanner = (): { displayReason: string; displaySuggestion: string } => {
    if (unavailable.length === 0 || !canRecoverShared) {
      return { displayReason: reason, displaySuggestion: suggestion };
    }
    if (servicesError) {
      if (unavailable.every(row => row.id === 'github')) {
        return {
          displayReason: 'Tạm thời chưa kiểm tra được trạng thái kết nối GitHub.',
          displaySuggestion: 'Kết nối GitHub của bạn có thể vẫn còn hiệu lực. Hãy thử kiểm tra lại GitHub sau ít phút.',
        };
      }
      return {
        displayReason: 'Tạm thời chưa kiểm tra được trạng thái kết nối dịch vụ.',
        displaySuggestion: 'Hãy kiểm tra lại trạng thái dịch vụ sau ít phút trước khi gửi lại yêu cầu.',
      };
    }
    if (servicesLoading) {
      if (unavailable.every(row => row.id === 'github')) {
        return {
          displayReason: 'Đang kiểm tra trạng thái kết nối GitHub.',
          displaySuggestion: 'Kết nối GitHub của bạn có thể vẫn còn hiệu lực. Hãy thử kiểm tra lại GitHub sau ít phút.',
        };
      }
      if (unavailable.some(row => row.id === 'github')) {
        return {
          displayReason: 'Đang kiểm tra lại trạng thái các dịch vụ trong yêu cầu này.',
          displaySuggestion: '',
        };
      }
      return { displayReason: reason, displaySuggestion: suggestion };
    }
    if (allRecovered) {
      return {
        displayReason: `${listOf(unavailable.map(row => row.name))} đã sẵn sàng cho yêu cầu này.`,
        displaySuggestion: '',
      };
    }
    if (missing.length === 0 && !causeResolved) {
      if (firstUnmetSheet) {
        if (firstUnmetSheet.kind === 'read_only') {
          if (
            blockedResource?.issue === 'read_only' &&
            firstUnmetSheet.resourceId === blockedResource.resourceId
          ) {
            return { displayReason: reason, displaySuggestion: suggestion };
          }
          return {
            displayReason: 'Bảng tính cần ghi hiện chỉ có quyền xem.',
            displaySuggestion: 'Hãy cấp quyền chỉnh sửa cho bảng tính này rồi chọn lại bằng Google Picker.',
          };
        }
        if (firstUnmetSheet.kind === 'unverified_edit') {
          return {
            displayReason: 'Chưa xác minh được quyền chỉnh sửa bảng tính đã chọn.',
            displaySuggestion: 'Hãy kiểm tra quyền chỉnh sửa rồi chọn lại bảng tính.',
          };
        }
        if (firstUnmetSheet.kind === 'incomplete') {
          const primaryInScope = Boolean(
            blockedResource?.resourceId && mysheetsSvc?.allowedScope?.includes(blockedResource.resourceId),
          );
          if (blockedResource?.issue === 'out_of_scope' && primaryInScope) {
            return {
              displayReason: 'Chưa xác minh được quyền truy cập của toàn bộ bảng tính trong yêu cầu này.',
              displaySuggestion: 'Hãy kiểm tra đủ quyền xem và chỉnh sửa các bảng tính liên quan rồi thử lại.',
            };
          }
          return { displayReason: reason, displaySuggestion: suggestion };
        }
        if (
          blockedResource?.issue === 'out_of_scope' &&
          firstUnmetSheet.resourceId === blockedResource.resourceId
        ) {
          return { displayReason: reason, displaySuggestion: suggestion };
        }
        return {
          displayReason: 'Vẫn còn bảng tính trong yêu cầu này chưa nằm trong phạm vi được phép.',
          displaySuggestion: 'Hãy chọn thêm đủ các bảng tính liên quan bằng Google Picker.',
        };
      }
      return { displayReason: reason, displaySuggestion: suggestion };
    }

    type MissingBucket = 'transient' | 'unhealthy' | 'reconnect' | 'needsScope' | 'needsConnect';
    const classifyMissing = (row: { id: string; name: string }): MissingBucket => {
      const svc = current(row.id);
      const pStatus = svc?.personalStatus;
      if ((row.id === 'github' && githubRetryable) || pStatus === 'temporarily_unavailable') {
        return 'transient';
      }
      if (
        !pStatus &&
        svc &&
        (svc.connectionStatus === 'unhealthy' ||
          (svc.configured === true && svc.connected === false && svc.connectionStatus !== 'unchecked'))
      ) {
        return 'unhealthy';
      }
      if (pStatus === 'reconnect_required') {
        return 'reconnect';
      }
      if (
        pStatus === 'scope_required' ||
        pStatus === 'needs_scope' ||
        pStatus === 'needs_membership' ||
        pStatus === 'identity_connected' ||
        pStatus === 'needs_workspace'
      ) {
        return 'needsScope';
      }
      return 'needsConnect';
    };

    const buckets: Record<MissingBucket, Array<{ id: string; name: string }>> = {
      transient: [],
      unhealthy: [],
      reconnect: [],
      needsScope: [],
      needsConnect: [],
    };
    for (const row of missing) {
      buckets[classifyMissing(row)].push(row);
    }

    if (unavailable.length === 1 && missing.length === 1) {
      const soleBucket = classifyMissing(missing[0]);
      const combinedOriginal = `${reason} ${suggestion}`;
      const looksLikeTransientCopy = /tạm thời|vẫn còn hiệu lực|không phản hồi/i.test(combinedOriginal);
      const looksLikeConnectCopy = /chưa được kết nối|chưa Kết nối|Hãy kết nối dịch vụ|cần kết nối/i.test(combinedOriginal);
      if (soleBucket === 'needsConnect' && !looksLikeTransientCopy) {
        return { displayReason: reason, displaySuggestion: suggestion };
      }
      if (soleBucket === 'transient' && looksLikeTransientCopy && !looksLikeConnectCopy) {
        return { displayReason: reason, displaySuggestion: suggestion };
      }
      if (
        soleBucket === 'needsScope' &&
        /phạm vi|chưa chọn|quyền|repository|bảng|lịch|chat|database|site/i.test(combinedOriginal) &&
        !looksLikeTransientCopy
      ) {
        return { displayReason: reason, displaySuggestion: suggestion };
      }
      if (soleBucket === 'reconnect' && !looksLikeTransientCopy && /kết nối lại/i.test(combinedOriginal)) {
        return { displayReason: reason, displaySuggestion: suggestion };
      }
    }

    const reasonClauses: string[] = [];
    const actionClauses: string[] = [];
    const isSharedMissing = (row: { id: string }) => shared.some(s => s.id === row.id);

    if (buckets.transient.length > 0) {
      const names = listOf(buckets.transient.map(r => r.name));
      reasonClauses.push(`${names} tạm thời không phản hồi`);
      actionClauses.push(`kiểm tra lại ${names} sau ít phút`);
    }
    if (buckets.unhealthy.length > 0) {
      const names = listOf(buckets.unhealthy.map(r => r.name));
      reasonClauses.push(`${names} hiện không kết nối được`);
      actionClauses.push(
        canConfigure
          ? `kiểm tra lại kết nối ${names} trong trang Kết nối dịch vụ`
          : `báo quản trị viên kiểm tra lại kết nối ${names}`,
      );
    }
    if (buckets.reconnect.length > 0) {
      const names = listOf(buckets.reconnect.map(r => r.name));
      reasonClauses.push(`${names} cần kết nối lại`);
      actionClauses.push(`kết nối lại ${names}`);
    }
    if (buckets.needsScope.length > 0) {
      const names = listOf(buckets.needsScope.map(r => r.name));
      reasonClauses.push(`${names} chưa chọn phạm vi tài nguyên hoặc chưa đủ quyền truy cập`);
      actionClauses.push(`cập nhật phạm vi tài nguyên cho ${names}`);
    }
    if (buckets.needsConnect.length > 0) {
      const names = listOf(buckets.needsConnect.map(r => r.name));
      reasonClauses.push(`${names} chưa được kết nối hoặc chưa có tài nguyên được phép`);
      const allNeedAdmin = !canConfigure && buckets.needsConnect.every(isSharedMissing);
      actionClauses.push(
        allNeedAdmin
          ? `nhờ quản trị viên kết nối ${names}`
          : `kết nối ${names} và cấp phạm vi tài nguyên được phép`,
      );
    }

    const recoveredPrefix = recovered.length > 0 ? `${listOf(recovered.map(r => r.name))} đã sẵn sàng. ` : '';
    const derivedSuggestion =
      recovered.length === 0 &&
      buckets.transient.length === missing.length &&
      buckets.transient.every(r => r.id === 'github')
        ? 'Kết nối GitHub của bạn có thể vẫn còn hiệu lực. Hãy thử kiểm tra lại GitHub sau ít phút.'
        : `${recoveredPrefix}Hãy ${actionClauses.join(', đồng thời ')} trước khi gửi lại yêu cầu.`;

    return {
      displayReason: `${reasonClauses.join('; ')}.`,
      displaySuggestion: derivedSuggestion,
    };
  };
  const { displayReason, displaySuggestion } = deriveRefusalBanner();
  const back = conversationId ? conversationReturnPath(`/c/${conversationId}`) : null;
  const [starting, setStarting] = useState(false), [startError, setStartError] = useState('');
  const [pendingNativeRedirect, setPendingNativeRedirect] = useState<{
    service: 'trello' | 'github';
    serviceLabel: string;
    authorizationUrl: string;
    hosts: NativeOAuthHosts;
    owns: () => boolean;
    workspaceKey: string;
    workspaceGen: number;
  } | null>(null);
  const pending = useRef(false), mounted = useRef(true), workspaceGenRef = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    setPendingNativeRedirect(null);
    return subscribeWorkspace(() => {
      workspaceGenRef.current += 1;
      if (mounted.current) setPendingNativeRedirect(null);
    });
  }, [conversationId]);
  const connectGmail = async (returnTo: string) => {
    if (pending.current) return;
    const owns = gmailSessionOwner(); pending.current = true; setStarting(true); setStartError('');
    try {
      const { url } = await apiClient.startGmailConnection({ returnTo });
      if (mounted.current && owns()) redirectToGmail(url);
    } catch { if (mounted.current && owns()) setStartError('Không thể bắt đầu kết nối Gmail. Hãy kiểm tra mạng và thử lại.'); }
    finally { pending.current = false; if (mounted.current) setStarting(false); }
  };
  const connectMyCalendar = async (returnTo?: string | null) => {
    if (pending.current) return;
    const owns = mycalendarSessionOwner(); pending.current = true; setStarting(true); setStartError('');
    try {
      const { url } = await apiClient.startMyCalendarConnection(returnTo ? { returnTo } : {});
      if (mounted.current && owns()) redirectToMyCalendar(url);
    } catch { if (mounted.current && owns()) setStartError('Không thể bắt đầu kết nối Google Calendar. Hãy kiểm tra mạng và thử lại.'); }
    finally { pending.current = false; if (mounted.current) setStarting(false); }
  };
  const connectMySheets = async (returnTo?: string | null) => {
    if (pending.current) return;
    const owns = mysheetsSessionOwner(); pending.current = true; setStarting(true); setStartError('');
    try {
      const { url } = await apiClient.startMySheetsConnection(returnTo ? { returnTo } : {});
      if (mounted.current && owns()) redirectToMySheets(url);
    } catch { if (mounted.current && owns()) setStartError('Không thể bắt đầu kết nối Google Sheets. Hãy kiểm tra mạng và thử lại.'); }
    finally { pending.current = false; if (mounted.current) setStarting(false); }
  };
  const connectTrello = async (returnTo?: string | null) => {
    if (pending.current) return;
    const owns = trelloSessionOwner();
    const startWsKey = getActiveWorkspaceId();
    const startWsGen = workspaceGenRef.current;
    pending.current = true; setStarting(true); setStartError('');
    try {
      if (typeof apiClient.startNativeOAuth === 'function') {
        try {
          const native = await apiClient.startNativeOAuth('trello', returnTo ? { returnTo } : {});
          if (mounted.current && owns() && workspaceGenRef.current === startWsGen && getActiveWorkspaceId() === startWsKey) {
            if (native.hosts) {
              setPendingNativeRedirect({
                service: 'trello',
                serviceLabel: 'Trello',
                authorizationUrl: native.authorizationUrl,
                hosts: native.hosts,
                owns,
                workspaceKey: startWsKey,
                workspaceGen: startWsGen,
              });
              return;
            }
            redirectToTrello(native.authorizationUrl);
          }
          return;
        } catch (err: any) {
          if (err?.status !== 404) throw err;
        }
      }
      const { url } = await apiClient.startTrelloConnection(returnTo ? { returnTo } : {});
      if (mounted.current && owns() && workspaceGenRef.current === startWsGen && getActiveWorkspaceId() === startWsKey) redirectToTrello(url);
    } catch { if (mounted.current && owns()) setStartError('Không thể bắt đầu kết nối Trello. Hãy kiểm tra mạng và thử lại.'); }
    finally { pending.current = false; if (mounted.current) setStarting(false); }
  };
  const connectGitHub = async (returnTo?: string | null) => {
    if (pending.current) return;
    const owns = githubSessionOwner();
    const startWsKey = getActiveWorkspaceId();
    const startWsGen = workspaceGenRef.current;
    pending.current = true; setStarting(true); setStartError('');
    try {
      if (typeof apiClient.startNativeOAuth === 'function') {
        try {
          const native = await apiClient.startNativeOAuth('github', returnTo ? { returnTo } : {});
          if (mounted.current && owns() && workspaceGenRef.current === startWsGen && getActiveWorkspaceId() === startWsKey) {
            if (native.hosts) {
              setPendingNativeRedirect({
                service: 'github',
                serviceLabel: 'GitHub',
                authorizationUrl: native.authorizationUrl,
                hosts: native.hosts,
                owns,
                workspaceKey: startWsKey,
                workspaceGen: startWsGen,
              });
              return;
            }
            redirectToGitHub(native.authorizationUrl);
          }
          return;
        } catch (err: any) {
          if (err?.status !== 404) throw err;
        }
      }
      const { url } = await apiClient.startGitHubConnection(returnTo ? { returnTo } : {});
      if (mounted.current && owns() && workspaceGenRef.current === startWsGen && getActiveWorkspaceId() === startWsKey) redirectToGitHub(url);
    } catch { if (mounted.current && owns()) setStartError('Không thể bắt đầu kết nối GitHub. Hãy kiểm tra mạng và thử lại.'); }
    finally { pending.current = false; if (mounted.current) setStarting(false); }
  };
  const connectNotion = async (returnTo?: string | null) => {
    if (pending.current) return;
    const owner = notionSessionOwner(); pending.current = true; setStarting(true); setStartError('');
    try {
      const { url } = await apiClient.startNotionConnection(returnTo ? { returnTo } : {});
      if (mounted.current && notionSessionOwner() === owner) redirectToNotion(url);
    } catch { if (mounted.current && notionSessionOwner() === owner) setStartError('Không thể bắt đầu kết nối Notion. Hãy kiểm tra mạng và thử lại.'); }
    finally { pending.current = false; if (mounted.current) setStarting(false); }
  };
  const connectTelegram = async (returnTo?: string | null) => {
    if (pending.current) return;
    const owns = telegramSessionOwner(); pending.current = true; setStarting(true); setStartError('');
    try {
      const result = await apiClient.startTelegramConnection(returnTo ? { returnTo } : {});
      if (mounted.current && owns()) navigate(buildTelegramCallbackPath(result));
    } catch { if (mounted.current && owns()) setStartError('Không thể bắt đầu kết nối Telegram. Hãy kiểm tra mạng và thử lại.'); }
    finally { pending.current = false; if (mounted.current) setStarting(false); }
  };
  const connectMyJira = async (returnTo?: string | null) => {
    if (pending.current) return;
    const owns = jiraSessionOwner(); pending.current = true; setStarting(true); setStartError('');
    try {
      const { authUrl } = await jiraApi.start('identity', returnTo ?? undefined);
      if (mounted.current && owns()) redirectToJira(authUrl);
    } catch { if (mounted.current && owns()) setStartError('Không thể bắt đầu kết nối Atlassian Jira. Hãy kiểm tra mạng và thử lại.'); }
    finally { pending.current = false; if (mounted.current) setStarting(false); }
  };
  return <ResponseCard request={request} title={unavailable.length ? 'Tôi chưa làm được yêu cầu này' : 'Việc này tôi chưa làm được'} moment="refusal">
    <div id={`scenario-content-${unavailable.length ? 1 : 2}`} className="scenario-panel v3-space-y-2.5 sm:v3-space-y-4">
      <div className="p-2.5 sm:p-4 rounded-xl bg-[#F8F4EE] border border-[#E8E0D6] text-sm text-[#1a0e08] font-medium flex items-start gap-2.5 sm:gap-3">
        <svg aria-hidden="true" className="w-5 h-5 text-[#FF5701] flex-shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" /></svg>
        <div className="v3-space-y-1 min-w-0"><p className="text-xs sm:text-sm font-semibold text-[#1a0e08] whitespace-pre-wrap break-words">{displayReason}</p>{displaySuggestion && <p className="text-xs sm:text-sm text-[#51463E] leading-relaxed whitespace-pre-wrap break-words">{displaySuggestion}</p>}</div>
      </div>
      {unavailable.length > 0 && <div>
        <p className="text-xs font-semibold text-[#6A5F56] uppercase tracking-wider mb-1.5 sm:mb-2">Trạng thái các dịch vụ trong yêu cầu này</p>
        <div id="s1-services-list" aria-label="Trạng thái các dịch vụ trong yêu cầu này" className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 sm:gap-2">
          {rows.map(service => {
            const rawStatus = service.connectionStatus ?? (service.configured ? 'unchecked' : 'unconfigured');
            const status =
              ids.has(service.id) && !usable(service.id)
                ? canRecoverShared && rawStatus === 'unhealthy' && !current(service.id)?.personalStatus
                  ? 'unhealthy'
                  : 'unconfigured'
                : rawStatus;
            const gmailConnected = service.id === 'gmail' && usable('gmail');
            const mycalConnected = service.id === 'mycalendar' && usable('mycalendar');
            const mysheetsConnected = service.id === 'mysheets' && usable('mysheets');
            const trelloConnected = service.id === 'trello' && usable('trello');
            const githubConnected = service.id === 'github' && usable('github');
            const githubHandle = current('github')?.login ?? current('github')?.username;
            const notionConnected = service.id === 'notion' && usable('notion');
            const notionWorkspace = current('notion')?.workspaceName;
            const telegramConnected = service.id === 'telegram' && usable('telegram');
            const myjiraConnected = service.id === 'myjira' && usable('myjira');
            const blockedByCause = isServiceBlockedByCause(service.id);
            const blockedAccountSuffix =
              service.id === 'mysheets' && current('mysheets')?.email
                ? ` · ${current('mysheets')!.email}`
                : service.id === 'mycalendar' && current('mycalendar')?.email
                ? ` · ${current('mycalendar')!.email}`
                : service.id === 'notion' && notionWorkspace
                ? ` · ${notionWorkspace}`
                : service.id === 'telegram' && current('telegram')?.username
                ? ` · @${current('telegram')!.username}`
                : '';
            const blockedLabel =
              effectiveCause === 'policy_restricted'
                ? 'Bị giới hạn theo chính sách'
                : blockedResource?.issue === 'missing_write_scope' ||
                  (!blockedResource && /chưa có quyền ghi|JIRA_WRITE_SCOPE_REQUIRED/i.test(reason))
                ? `Đã kết nối · Thiếu quyền ghi${blockedAccountSuffix}`
                : (service.id === 'mysheets' && firstUnmetSheet?.kind === 'read_only') ||
                  (service.id !== 'mysheets' && blockedResource?.issue === 'read_only') ||
                  (!blockedResource && /chỉ cho xem|chỉ có quyền (?:xem|đọc)/i.test(reason))
                ? `Đã kết nối · Chỉ có quyền xem${blockedAccountSuffix}`
                : service.id === 'mysheets' && firstUnmetSheet?.kind === 'unverified_edit'
                ? `Đã kết nối · Chưa xác minh quyền chỉnh sửa${blockedAccountSuffix}`
                : service.id === 'mysheets' && firstUnmetSheet?.kind === 'incomplete'
                ? `Đã kết nối · Chưa xác minh đủ bảng tính${blockedAccountSuffix}`
                : `Đã kết nối · Ngoài phạm vi đã chọn${blockedAccountSuffix}`;
            const good = !blockedByCause && (gmailConnected || mycalConnected || mysheetsConnected || trelloConnected || githubConnected || notionConnected || telegramConnected || myjiraConnected || status === 'healthy');
            return <div key={service.id} className="flex items-center justify-between px-2.5 py-1.5 sm:p-3 rounded-xl bg-white border border-[#E8E0D6] shadow-sm gap-2 flex-wrap">
              <div className="flex items-center gap-3 min-w-0"><div className="w-8 h-8 rounded-lg bg-neutral-50 border border-neutral-100 flex items-center justify-center flex-shrink-0"><ServiceLogo service={service.id} className="w-5 h-5 flex-shrink-0" /></div><span className="text-xs sm:text-sm font-semibold text-[#1a0e08] break-words">{service.name}</span></div>
              <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium min-w-0 break-all ${good ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-neutral-100 text-neutral-600 border border-neutral-200'}`}><span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${good ? 'bg-emerald-500' : 'bg-neutral-400'}`} /><span>
                {blockedByCause
                  ? blockedLabel
                  : gmailConnected
                  ? `Đã kết nối${current('gmail')?.email ? ` · ${current('gmail')!.email}` : ''}`
                  : service.id === 'gmail' && reconnect
                  ? 'Cần kết nối lại'
                  : mycalConnected
                  ? `Đã kết nối${current('mycalendar')?.email ? ` · ${current('mycalendar')!.email}` : ''}`
                  : service.id === 'mycalendar' && mycalStatus === 'scope_required'
                  ? `Đã cấp quyền · Chưa chọn lịch${current('mycalendar')?.email ? ` · ${current('mycalendar')!.email}` : ''}`
                  : service.id === 'mycalendar' && mycalStatus === 'reconnect_required'
                  ? 'Cần kết nối lại'
                  : mysheetsConnected
                  ? `Đã kết nối${current('mysheets')?.email ? ` · ${current('mysheets')!.email}` : ''}`
                  : service.id === 'mysheets' && mysheetsStatus === 'scope_required'
                  ? `Đã cấp quyền · Chưa chọn bảng tính${current('mysheets')?.email ? ` · ${current('mysheets')!.email}` : ''}`
                  : service.id === 'mysheets' && mysheetsStatus === 'reconnect_required'
                  ? 'Cần kết nối lại'
                  : trelloConnected
                  ? `Đã kết nối${current('trello')?.username ? ` · @${current('trello')!.username}` : ''}`
                  : service.id === 'trello' && (trelloStatus === 'needs_scope' || trelloStatus === 'scope_required')
                  ? `Đã kết nối · Chưa chọn bảng${current('trello')?.username ? ` · @${current('trello')!.username}` : ''}`
                  : service.id === 'trello' && trelloStatus === 'needs_membership'
                  ? `Đã kết nối · Cần cấp quyền bảng${current('trello')?.username ? ` · @${current('trello')!.username}` : ''}`
                  : service.id === 'trello' && trelloStatus === 'reconnect_required'
                  ? 'Cần kết nối lại'
                  : githubConnected
                  ? `Đã kết nối${githubHandle ? ` · @${githubHandle}` : ''}`
                  : service.id === 'github' && githubChecking
                  ? 'Đang kiểm tra trạng thái GitHub…'
                  : service.id === 'github' && (githubCheckFailed || githubStatus === 'temporarily_unavailable')
                  ? 'Tạm thời chưa kiểm tra được quyền GitHub'
                  : service.id === 'github' && githubStatus === 'scope_required'
                  ? `Đã kết nối · Chưa chọn kho${githubHandle ? ` · @${githubHandle}` : ''}`
                  : service.id === 'github' && githubStatus === 'needs_scope'
                  ? `Đã kết nối · Chưa chọn repo${githubHandle ? ` · @${githubHandle}` : ''}`
                  : service.id === 'github' && githubStatus === 'needs_membership'
                  ? `Đã kết nối · Cần cấp quyền repo${githubHandle ? ` · @${githubHandle}` : ''}`
                  : service.id === 'github' && githubStatus === 'reconnect_required'
                  ? 'Cần kết nối lại'
                  : notionConnected
                  ? `Đã kết nối${notionWorkspace ? ` · ${notionWorkspace}` : ''}`
                  : service.id === 'notion' && notionStatus === 'needs_scope'
                  ? `Đã kết nối · Chưa chọn database${notionWorkspace ? ` · ${notionWorkspace}` : ''}`
                  : service.id === 'notion' && notionStatus === 'reconnect_required'
                  ? 'Cần kết nối lại'
                  : telegramConnected
                  ? `Đã kết nối${current('telegram')?.username ? ` · @${current('telegram')!.username}` : ''}`
                  : service.id === 'telegram' && (telegramStatus === 'needs_scope' || telegramStatus === 'scope_required')
                  ? `Đã kết nối · Chưa chọn chat${current('telegram')?.username ? ` · @${current('telegram')!.username}` : ''}`
                  : service.id === 'telegram' && telegramStatus === 'reconnect_required'
                  ? 'Cần kết nối lại'
                  : myjiraConnected
                  ? 'Đã kết nối'
                  : service.id === 'myjira' && (myjiraStatus === 'scope_required' || myjiraStatus === 'identity_connected')
                  ? 'Cần cấp quyền site'
                  : service.id === 'myjira' && (myjiraStatus === 'needs_workspace' || myjiraStatus === 'needs_membership')
                  ? 'Chưa vào Jira Workspace'
                  : service.id === 'myjira' && myjiraStatus === 'reconnect_required'
                  ? 'Cần kết nối lại'
                  : labels[status]}
              </span></span>
            </div>;
          })}
        </div>
      </div>}
      {resend && <p role="status" className="text-sm text-[#1a0e08] break-words">{listOf(unavailable.map(row => row.name))} đã được kết nối. Bạn có thể gửi lại yêu cầu.</p>}
      {startError && <p role="alert" className="text-sm text-danger-text break-words">{startError}</p>}
      {pendingNativeRedirect && (
        <NativeOAuthHostConfirm
          serviceLabel={pendingNativeRedirect.serviceLabel}
          hosts={pendingNativeRedirect.hosts}
          confirmClassName={primary}
          cancelClassName={secondary}
          onConfirm={() => {
            const pendingState = pendingNativeRedirect;
            setPendingNativeRedirect(null);
            if (
              !mounted.current ||
              !pendingState.owns() ||
              workspaceGenRef.current !== pendingState.workspaceGen ||
              getActiveWorkspaceId() !== pendingState.workspaceKey
            ) {
              return;
            }
            if (pendingState.service === 'trello') redirectToTrello(pendingState.authorizationUrl);
            else redirectToGitHub(pendingState.authorizationUrl);
          }}
          onCancel={() => setPendingNativeRedirect(null)}
        />
      )}
      <div className="pt-2 border-t border-[#F3F4F6] dark:border-[#2A231E] flex flex-wrap items-center gap-2.5 sm:gap-3" id="s1-action-area">
        {resend && <button type="button" onClick={() => onResend(request)} className={primary}>Gửi lại yêu cầu</button>}
        {effectiveCause !== 'policy_restricted' && ids.has('mysheets') && mysheetsStatus === 'connected' && usable('mysheets') && (
          <a href="/settings#mysheets" aria-disabled={starting || undefined} onClick={event => {
            if (connectFromChat && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
            event.preventDefault();
            const selectPath = back ? `/connections/mysheets/callback?mode=select&returnTo=${encodeURIComponent(back)}` : '/connections/mysheets/callback?mode=select';
            navigate(selectPath);
          }} className={`${effectiveCause === 'resource_permission' && !causeResolved ? primary : secondary} flex items-center gap-1.5`}>Chọn lại bảng tính<span aria-hidden="true">→</span></a>
        )}
        {effectiveCause === 'resource_permission' && !causeResolved && ids.has('mycalendar') && mycalStatus === 'connected' && usable('mycalendar') && (
          <a href="/settings#mycalendar" aria-disabled={starting || undefined} onClick={event => {
            if (connectFromChat && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
            event.preventDefault();
            const selectPath = back ? `/connections/mycalendar/callback?mode=select&returnTo=${encodeURIComponent(back)}` : '/connections/mycalendar/callback?mode=select';
            navigate(selectPath);
          }} className={`${primary} flex items-center gap-1.5`}>Chọn lại lịch Google Calendar<span aria-hidden="true">→</span></a>
        )}
        {effectiveCause === 'resource_permission' && !causeResolved && ids.has('telegram') && telegramStatus === 'connected' && usable('telegram') && (
          <a href="/settings#telegram" aria-disabled={starting || undefined} onClick={event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
            event.preventDefault();
            navigate('/settings#telegram');
          }} className={`${primary} flex items-center gap-1.5`}>Chọn lại chat Telegram<span aria-hidden="true">→</span></a>
        )}
        {effectiveCause !== 'policy_restricted' && ids.has('notion') && notionStatus === 'connected' && usable('notion') && (
          <a href="/settings#notion" aria-disabled={starting || undefined} onClick={event => {
            if (connectFromChat && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
            event.preventDefault();
            const selectPath = back ? `/settings?returnTo=${encodeURIComponent(back)}#notion-scope` : '/settings#notion-scope';
            navigate(selectPath);
          }} className={`${effectiveCause === 'resource_permission' && !causeResolved ? primary : secondary} flex items-center gap-1.5`}>Chọn lại database Notion<span aria-hidden="true">→</span></a>
        )}
        {effectiveCause === 'resource_permission' && !causeResolved && ids.has('myjira') && myjiraStatus === 'connected' && usable('myjira') && (
          <a href={JIRA_SETTINGS_PATH} aria-disabled={starting || undefined} onClick={event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
            event.preventDefault();
            navigate(JIRA_SETTINGS_PATH);
          }} className={`${primary} flex items-center gap-1.5`}>Kiểm tra quyền Atlassian Jira<span aria-hidden="true">→</span></a>
        )}
        {/* A plain link keeps opening the settings page in a new tab; a normal click goes straight to Google and back here. */}
        {hasGmail && <a href="/settings#gmail" aria-disabled={starting || undefined} onClick={event => {
          if (connectFromChat && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
          event.preventDefault();
          if (connectFromChat && back) void connectGmail(back); else navigate('/settings#gmail');
        }} className={`${primary} flex items-center gap-1.5`}>{reconnect ? 'Kết nối lại Gmail' : 'Kết nối Gmail'}<span aria-hidden="true">→</span></a>}
        {hasMyCalendar && (mycalStatus === 'scope_required' ? (
          <a href="/settings#mycalendar" aria-disabled={starting || undefined} onClick={event => {
            if (connectFromChat && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
            event.preventDefault();
            const selectPath = back ? `/connections/mycalendar/callback?mode=select&returnTo=${encodeURIComponent(back)}` : '/connections/mycalendar/callback?mode=select';
            navigate(selectPath);
          }} className={`${primary} flex items-center gap-1.5`}>Chọn lịch Google Calendar<span aria-hidden="true">→</span></a>
        ) : (
          <a href="/settings#mycalendar" aria-disabled={starting || undefined} onClick={event => {
            if (connectFromChat && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
            event.preventDefault();
            if (connectFromChat && back) void connectMyCalendar(back); else navigate('/settings#mycalendar');
          }} className={`${primary} flex items-center gap-1.5`}>{mycalStatus === 'reconnect_required' ? 'Kết nối lại Google Calendar' : 'Kết nối Google Calendar'}<span aria-hidden="true">→</span></a>
        ))}
        {hasMySheets && (mysheetsStatus === 'scope_required' ? (
          <a href="/settings#mysheets" aria-disabled={starting || undefined} onClick={event => {
            if (connectFromChat && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
            event.preventDefault();
            const selectPath = back ? `/connections/mysheets/callback?mode=select&returnTo=${encodeURIComponent(back)}` : '/connections/mysheets/callback?mode=select';
            navigate(selectPath);
          }} className={`${primary} flex items-center gap-1.5`}>Chọn bảng tính<span aria-hidden="true">→</span></a>
        ) : (
          <a href="/settings#mysheets" aria-disabled={starting || undefined} onClick={event => {
            if (connectFromChat && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
            event.preventDefault();
            if (connectFromChat && back) void connectMySheets(back); else navigate('/settings#mysheets');
          }} className={`${primary} flex items-center gap-1.5`}>{mysheetsStatus === 'reconnect_required' ? 'Kết nối lại Google Sheets' : 'Kết nối Google Sheets'}<span aria-hidden="true">→</span></a>
        ))}
        {hasTrello && (
          <a
            id="trello-connect"
            role="link"
            href={trelloStatus === 'needs_scope' ? '/settings#trello-scope' : '/settings#trello'}
            aria-disabled={starting || undefined}
            onClick={event => {
              if (back && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
              event.preventDefault();
              if (trelloStatus === 'needs_scope') navigate('/settings#trello-scope');
              else if (trelloStatus === 'scope_required' || trelloStatus === 'needs_membership') navigate('/settings#trello');
              else if (back) void connectTrello(back);
              else navigate('/settings#trello');
            }}
            className={`${primary} flex items-center gap-1.5`}
          >
            {trelloStatus === 'needs_scope' || trelloStatus === 'scope_required'
              ? 'Chọn bảng Trello'
              : trelloStatus === 'needs_membership'
              ? 'Kiểm tra quyền Trello'
              : trelloStatus === 'reconnect_required'
              ? 'Kết nối lại Trello'
              : 'Kết nối Trello'}
            <span aria-hidden="true">→</span>
          </a>
        )}
        {hasGitHub && (githubRetryable ? (
          onRefreshServices ? (
            <button
              id="github-connect"
              type="button"
              disabled={Boolean(servicesLoading)}
              onClick={() => onRefreshServices()}
              className={`${primary} flex items-center gap-1.5 disabled:opacity-60`}
            >
              Kiểm tra lại GitHub
            </button>
          ) : (
            <a
              id="github-connect"
              role="link"
              href="/settings#github"
              onClick={event => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                navigate('/settings#github');
              }}
              className={`${primary} flex items-center gap-1.5`}
            >
              Kiểm tra lại GitHub
              <span aria-hidden="true">→</span>
            </a>
          )
        ) : (
          <a
            id="github-connect"
            role="link"
            href={githubStatus === 'needs_scope' ? '/settings#github-scope' : '/settings#github'}
            aria-disabled={starting || undefined}
            onClick={event => {
              if (back && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
              event.preventDefault();
              if (githubStatus === 'needs_scope') navigate('/settings#github-scope');
              else if (githubStatus === 'scope_required' || githubStatus === 'needs_membership') navigate('/settings#github');
              else if (back) void connectGitHub(back);
              else navigate('/settings#github');
            }}
            className={`${primary} flex items-center gap-1.5`}
          >
            {githubStatus === 'needs_scope'
              ? 'Chọn repository GitHub'
              : githubStatus === 'scope_required'
              ? 'Chọn kho GitHub'
              : githubStatus === 'needs_membership'
              ? 'Kiểm tra quyền GitHub'
              : githubStatus === 'reconnect_required'
              ? 'Kết nối lại GitHub'
              : 'Kết nối GitHub'}
            <span aria-hidden="true">→</span>
          </a>
        ))}
        {hasNotion && (
          <a
            id="notion-connect"
            role="link"
            href={notionStatus === 'needs_scope' ? '/settings#notion-scope' : '/settings#notion'}
            aria-disabled={starting || undefined}
            onClick={event => {
              if (back && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
              event.preventDefault();
              if (notionStatus === 'needs_scope') navigate('/settings#notion-scope');
              else if (back) void connectNotion(back);
              else navigate('/settings#notion');
            }}
            className={`${primary} flex items-center gap-1.5`}
          >
            {notionStatus === 'needs_scope'
              ? 'Chọn database Notion'
              : notionStatus === 'reconnect_required'
              ? 'Kết nối lại Notion'
              : 'Kết nối Notion'}
            <span aria-hidden="true">→</span>
          </a>
        )}
        {hasTelegram && (
          <a
            id="telegram-connect"
            role="link"
            href="/settings#telegram"
            aria-disabled={starting || undefined}
            onClick={event => {
              if (back && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
              event.preventDefault();
              if (telegramStatus === 'needs_scope' || telegramStatus === 'scope_required') navigate('/settings#telegram');
              else if (back) void connectTelegram(back);
              else navigate('/settings#telegram');
            }}
            className={`${primary} flex items-center gap-1.5`}
          >
            {telegramStatus === 'needs_scope' || telegramStatus === 'scope_required'
              ? 'Chọn chat Telegram'
              : telegramStatus === 'reconnect_required'
              ? 'Kết nối lại Telegram'
              : 'Kết nối Telegram'}
            <span aria-hidden="true">→</span>
          </a>
        )}
        {hasMyJira && (
          <a
            id="myjira-connect"
            role="link"
            href={JIRA_SETTINGS_PATH}
            aria-disabled={starting || undefined}
            onClick={event => {
              if (back && (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)) return;
              event.preventDefault();
              if (
                myjiraStatus === 'scope_required' ||
                myjiraStatus === 'identity_connected' ||
                myjiraStatus === 'needs_workspace' ||
                myjiraStatus === 'needs_membership'
              ) {
                navigate(JIRA_SETTINGS_PATH);
              } else if (back) {
                void connectMyJira(back);
              } else {
                navigate(JIRA_SETTINGS_PATH);
              }
            }}
            className={`${primary} flex items-center gap-1.5`}
          >
            {myjiraStatus === 'scope_required' || myjiraStatus === 'identity_connected'
              ? 'Cấp quyền site Atlassian Jira'
              : myjiraStatus === 'needs_workspace' || myjiraStatus === 'needs_membership'
              ? 'Tham gia Jira Workspace'
              : myjiraStatus === 'reconnect_required'
              ? 'Kết nối lại Atlassian Jira'
              : 'Kết nối Atlassian Jira'}
            <span aria-hidden="true">→</span>
          </a>
        )}
        {shared.length > 0 && (canConfigure ? <a href={path} onClick={event => { event.preventDefault(); navigate(path); }} className={`${primary} flex items-center gap-1.5`}>{shared.length === 1 ? (current(shared[0].id)?.connectionStatus === 'unhealthy' ? `Kiểm tra kết nối ${shared[0].name}` : `Kết nối ${shared[0].name}`) : 'Kết nối dịch vụ'}<span aria-hidden="true">→</span></a> : <p className="text-xs sm:text-sm text-[#51463E] leading-relaxed">Chỉ quản trị viên kết nối được dịch vụ mới. Bạn hãy báo quản trị viên của nhóm.</p>)}
        {!unavailable.length && suggestion && <button type="button" onClick={() => onEdit(suggestion)} className={primary}>Thử: {suggestion}</button>}
        <button type="button" onClick={() => onEdit(request)} className={secondary}>Sửa yêu cầu</button>
      </div>
    </div>
  </ResponseCard>;
}

export function ResponseMoment(props: {
  request: string;
  conversationId?: string | null;
  unavailableServices?: Array<{ id: string; name: string }>;
  reason?: string;
  refusalCause?: RefusalCause;
  blockedResource?: RefusalResourceBlock;
  services?: ServiceInfo[];
  connectFromChat?: boolean;
  navigate?: (path: string) => void;
  canConfigure?: boolean;
  onEdit?: (text: string) => void;
  onResend?: (text: string) => void;
}) {
  const message: ChatMessage = {
    id: 'refusal',
    role: 'assistant',
    content: props.reason ?? 'Từ chối yêu cầu',
    metadata: {
      type: 'refusal',
      reason: props.reason,
      unavailableServices: props.unavailableServices,
      ...(props.refusalCause ? { refusalCause: props.refusalCause } : {}),
      ...(props.blockedResource ? { blockedResource: props.blockedResource } : {}),
    },
  };
  return (
    <RefusalMoment
      message={message}
      request={props.request}
      services={props.services ?? []}
      canConfigure={props.canConfigure ?? false}
      navigate={props.navigate ?? (() => {})}
      onEdit={props.onEdit ?? (() => {})}
      connectFromChat={props.connectFromChat ?? true}
      conversationId={props.conversationId}
      onResend={props.onResend}
    />
  );
}
export function ExpandedClarificationMoment({ clarification, variant, request, services, canConfigure, selected, onSelect, onSend, onEdit, navigate, planning }: {
  clarification: ClarificationState; variant: 'read-only' | 'destination'; request: string; services: ServiceInfo[];
  canConfigure: boolean; selected: string | null; onSelect: (value: string) => void; onSend: (value: string) => void;
  onEdit: (value: string) => void; navigate: (path: string) => void; planning: boolean;
}) {
  const mentioned = services.filter(service => `${request} ${clarification.context ?? ''} ${clarification.question}`.toLocaleLowerCase().includes(service.name.toLocaleLowerCase()));
  const path = mentioned.length === 1 ? `/settings#${encodeURIComponent(mentioned[0].id)}` : '/settings';
  return <ResponseCard request={request} title={clarification.question} moment="3">
    <div id={`scenario-content-${variant === 'read-only' ? 3 : 4}`} className="scenario-panel v3-space-y-3 sm:v3-space-y-4">
      {clarification.context && <p className="text-xs sm:text-sm text-[#51463E] leading-relaxed whitespace-pre-wrap break-words">{clarification.context}</p>}
      <div className="v3-space-y-2" role="radiogroup" aria-label={clarification.question} onKeyDown={event => {
        if (!['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
        const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
        if (!radios.length) return;
        event.preventDefault(); const index = radios.indexOf(event.target as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? radios.length - 1 : (index + (['ArrowDown', 'ArrowRight'].includes(event.key) ? 1 : -1) + radios.length) % radios.length;
        onSelect(clarification.options[next]); radios[next].focus();
      }}>
        {clarification.options.map((option, index) => <button key={`${index}:${option}`} type="button" role="radio" aria-checked={selected === option} tabIndex={selected === option || (!selected && index === 0) ? 0 : -1} onClick={() => onSelect(option)} className={variant === 'destination' ? 'inline-flex items-center gap-2.5 px-4 py-2 sm:py-2.5 rounded-xl bg-[#C84300] hover:bg-[#A83800] text-white text-xs sm:text-sm font-semibold shadow-sm transition-all' : `w-full text-left p-2.5 sm:p-3.5 rounded-xl border ${selected === option ? 'border-[#C84300] bg-[#FFF6EE]/50' : 'border-[#E6DED3] bg-white'} hover:border-[#C84300] transition-all flex items-center justify-between group gap-3`}>
          <div className="flex items-center gap-3 min-w-0"><div aria-hidden="true" className={variant === 'destination' ? 'w-5 h-5 bg-white rounded p-0.5 flex items-center justify-center flex-shrink-0' : 'w-8 h-8 rounded-lg bg-[#F8F4EE] border border-[#E6DED3] flex items-center justify-center flex-shrink-0'}><svg className="w-4 h-4 text-[#51463E]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path d="M8 10h8m-8 4h5M6 3h9l3 3v15H6z" /></svg></div><span className={variant === 'destination' ? 'break-words' : 'text-xs sm:text-sm font-semibold text-[#1a0e08] group-hover:text-[#B43E00] transition-colors break-words'}>{option}</span></div>
          {variant === 'destination' && selected === option && <span aria-hidden="true" className="text-[11px] font-semibold flex-shrink-0">Đã chọn</span>}
          {variant !== 'destination' && <svg aria-hidden="true" className="w-4 h-4 text-[#9CA3AF] group-hover:text-[#B43E00] transition-colors flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 5l7 7-7 7" /></svg>}
        </button>)}
      </div>
      {variant === 'destination' && <div className="p-3.5 rounded-xl bg-[#F8F4EE] border border-[#E6DED3] text-xs sm:text-sm text-[#51463E]" id="s4-role-subline">
        {canConfigure ? <p>Nơi bạn cần chưa có trong danh sách? <a href={path} onClick={event => { event.preventDefault(); navigate(path); }} className="font-semibold text-[#B43E00] hover:underline underline-offset-2">Thêm ở Kết nối dịch vụ{mentioned.length === 1 ? ` → ${mentioned[0].name}` : ''} →</a></p> : <p>Nơi bạn cần chưa có trong danh sách? Hãy báo quản trị viên thêm vào.</p>}
      </div>}
      <div className="pt-2 border-t border-[#F3F4F6] dark:border-[#2A231E] flex flex-wrap items-center gap-2.5 sm:gap-3">
        {clarification.options.length > 0 && <button type="button" disabled={!selected || planning} onClick={() => selected && onSend(selected)} className={primary}>Xác nhận và tiếp tục</button>}
        <button type="button" onClick={() => onEdit(request)} className={secondary}>Sửa yêu cầu</button>
      </div>
    </div>
  </ResponseCard>;
}
