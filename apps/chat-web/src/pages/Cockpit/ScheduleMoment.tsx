import { useEffect, useId, useRef, useState } from 'react';
import type { RefreshedDigestPreview, ScheduleApprovalMode, ScheduleView, SheetsDigestPreviewInfo, TelegramDigestSource } from '@wap/tool-schemas';
import type { ChatMessage } from '../../types';
import { apiClient } from '../../services/api-client';
import { DEFAULT_SCHEDULE_TIME_ZONE, describeRecurrence, formatRunTime, resolveScheduleTimeZone, scheduleLabel } from '../../services/schedule-text';
import {
  DIGEST_CONFIG_HASH_RE,
  GENERIC_DIGEST_UNTRUSTED_RELOAD_MESSAGE,
  extractGenericDigestDestinationDisplay,
  extractGenericDigestSourceDisplay,
  formatGenericDigestWorkspace,
  getDigestScheduleFlow,
  getGenericDigestEgressWarnings,
  isGenericDigestCandidateV1,
  isGenericDigestConfigV1,
  resolveTrustedGenericDigestConfig,
  schedulesChanged,
  shortConfigHash,
} from '../../hooks/use-schedules';
import { useChatStore } from '../../store/chat-store';
import { serviceName } from './presentation';
import { ScheduleActions, scheduleButton, primaryScheduleButton } from './ScheduleActions';
import { ServiceLogo } from '../../components/ServiceLogo';
import { WorkflowFlowCanvas } from '../../components/WorkflowFlowCanvas';
import { normalizeConversationMessages } from '../../services/conversation-messages';

function digestSourcePreviewLabel(source: TelegramDigestSource): string {
  const calendar = source.mycalendarBinding;
  const sheets = source.mysheetsBinding;
  const label = source.label || source.service;
  if (calendar && Array.isArray(calendar.calendarIds)) {
    const cap = calendar.truncated ? ` · giới hạn ${calendar.calendarIds.length} lịch` : '';
    return `${label} (${calendar.email} · ${calendar.calendarIds.join(', ')}${cap})`;
  }
  if (sheets && Array.isArray(sheets.spreadsheetIds)) {
    const cap = sheets.truncated ? ` · giới hạn ${sheets.spreadsheetIds.length} bảng tính` : '';
    return `${label} (${sheets.email} · ${sheets.spreadsheetIds.join(', ')}${cap})`;
  }
  return label;
}

export async function reloadScheduleConversation(id: string) {
  const before = useChatStore.getState();
  const { messages } = await apiClient.getConversation(id);
  const current = useChatStore.getState();
  if (current.conversationId === id && current.messages === before.messages && current.planRevision === before.planRevision) useChatStore.setState({ messages: normalizeConversationMessages(messages) });
}
const MAX_GENERIC_DIGEST_FOCUS_LENGTH = 500;
const DISALLOWED_FOCUS_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export function ScheduleMoment(props: {
  message?: ChatMessage;
  convId?: string;
  navigate?: (path: string) => void;
  onEdit?: () => void;
  onPreviewRefreshed?: (refreshed: RefreshedDigestPreview) => void;
  digestCandidate?: any;
}) {
  const baseMessage: ChatMessage = props.message ?? {
    id: 'msg-sched-test',
    role: 'assistant',
    content: '',
    metadata: {
      type: 'schedule_proposal',
      proposal: {
        kind: 'schedule',
        action: 'create',
        name: props.digestCandidate?.summary ?? 'Lịch chạy tự động',
        request: props.digestCandidate?.summary ?? 'Chạy báo cáo định kỳ',
        recurrence: {
          type: 'daily',
          time: '09:00',
        },
        summary: props.digestCandidate?.summary ?? 'Lịch chạy định kỳ',
      },
      digestCandidate: props.digestCandidate,
    },
  };
  const convId = props.convId ?? 'conv-default';
  const navigate = props.navigate ?? (() => {});
  const onEdit = props.onEdit ?? (() => {});
  const [localRefreshed, setLocalRefreshed] = useState<{
    convId: string;
    baseMessageId: string;
    message: ChatMessage;
  } | null>(null);
  const activeLocalRefreshed =
    !props.onPreviewRefreshed &&
    localRefreshed &&
    localRefreshed.convId === convId &&
    localRefreshed.baseMessageId === baseMessage.id
      ? localRefreshed.message
      : null;
  const message = activeLocalRefreshed ?? baseMessage;
  const isReauthorize = Boolean((message.metadata as any)?.reauthorize);
  const calendarAiId = useId();
  const calendarAiDescId = useId();
  const genericFocusId = useId();
  const genericFocusDescId = useId();
  const rawCandidate = (
    activeLocalRefreshed
      ? activeLocalRefreshed.metadata?.digestCandidate
      : (props.digestCandidate ?? message.metadata?.digestCandidate)
  ) as any;
  const rawGenericCandidate = isGenericDigestCandidateV1(rawCandidate) ? rawCandidate : null;
  const rawGenericConfig =
    rawGenericCandidate && rawGenericCandidate.canAutoDigest && isGenericDigestConfigV1(rawGenericCandidate.config)
      ? rawGenericCandidate.config
      : null;
  const rawGenericHash =
    rawGenericCandidate &&
    rawGenericCandidate.canAutoDigest &&
    typeof rawGenericCandidate.configHash === 'string' &&
    DIGEST_CONFIG_HASH_RE.test(rawGenericCandidate.configHash)
      ? rawGenericCandidate.configHash
      : null;
  const initialIncludeAiSummary = rawGenericCandidate
    ? rawGenericConfig?.includeAiSummary === true
    : Boolean(
        rawCandidate?.preview?.includeAiSummary ??
        rawCandidate?.config?.includeAiSummary ??
        rawCandidate?.config?.includeSummary ??
        true
      );
  const [ignored, setIgnored] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [confirmed, setConfirmed] = useState<ScheduleView | null>(null);
  const [selectedApprovalMode, setApprovalMode] = useState<ScheduleApprovalMode>(() => (isReauthorize ? 'auto_digest' : 'manual'));
  const [includeAiSummary, setIncludeAiSummary] = useState<boolean>(initialIncludeAiSummary);
  const [draftIncludeAiSummary, setDraftIncludeAiSummary] = useState<boolean>(() => rawGenericConfig?.includeAiSummary === true);
  const [draftFocus, setDraftFocus] = useState<string>(() => rawGenericConfig?.focus ?? '');
  const [reviewedHash, setReviewedHash] = useState<string | null>(() => rawGenericHash);
  const [conflictLocked, setConflictLocked] = useState(false);
  const locked = useRef(false);
  const refreshLocked = useRef(false);
  const refreshRequestSeq = useRef(0);
  const preserveAutoDigestMessageId = useRef<string | null>(null);
  const preserveConflictErrorConvId = useRef<string | null>(null);
  const isMounted = useRef(true);
  const currentMessage = useRef(message.id); currentMessage.current = message.id;
  const currentConvId = useRef(convId); currentConvId.current = convId;
  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
      refreshRequestSeq.current += 1;
    };
  }, []);
  const resetKey = `${convId}:${message.id}:${isReauthorize ? '1' : '0'}`;
  const lastResetKey = useRef(resetKey);
  useEffect(() => {
    if (lastResetKey.current === resetKey) return;
    lastResetKey.current = resetKey;
    setIgnored(false);
    setConfirmed(null);
    if (preserveConflictErrorConvId.current === convId) {
      preserveConflictErrorConvId.current = null;
    } else {
      preserveConflictErrorConvId.current = null;
      setError('');
    }
    setConflictLocked(false);
    setRefreshing(false);
    refreshLocked.current = false;
    refreshRequestSeq.current += 1;
    const cand = (
      activeLocalRefreshed
        ? activeLocalRefreshed.metadata?.digestCandidate
        : (props.digestCandidate ?? message.metadata?.digestCandidate)
    ) as any;
    const genCand = isGenericDigestCandidateV1(cand) ? cand : null;
    const genCfg = genCand && genCand.canAutoDigest && isGenericDigestConfigV1(genCand.config) ? genCand.config : null;
    const genHash =
      genCand &&
      genCand.canAutoDigest &&
      typeof genCand.configHash === 'string' &&
      DIGEST_CONFIG_HASH_RE.test(genCand.configHash)
        ? genCand.configHash
        : null;
    const preserveAuto =
      preserveAutoDigestMessageId.current === message.id &&
      Boolean(genCand?.canAutoDigest);
    if (preserveAuto) {
      preserveAutoDigestMessageId.current = null;
    }
    setApprovalMode((message.metadata as any)?.reauthorize || preserveAuto ? 'auto_digest' : 'manual');
    setReviewedHash(genHash);
    setDraftIncludeAiSummary(genCfg?.includeAiSummary === true);
    setDraftFocus(genCfg?.focus ?? '');
    setIncludeAiSummary(
      genCand
        ? genCfg?.includeAiSummary === true
        : Boolean(
            cand?.preview?.includeAiSummary ??
            cand?.config?.includeAiSummary ??
            cand?.config?.includeSummary ??
            true
          )
    );
  }, [resetKey]);
  const metadata = message.metadata!;
  const schedule = confirmed ?? metadata.schedule;
  const proposal = metadata.proposal;
  const previous = metadata.previous;
  const proposalTimeZone = metadata.timeZone;
  const resolvedProposalTimeZone = resolveScheduleTimeZone(proposalTimeZone);
  const digestCandidate = (
    activeLocalRefreshed
      ? activeLocalRefreshed.metadata?.digestCandidate
      : (props.digestCandidate ?? metadata.digestCandidate)
  ) as any;
  const genericCandidate = isGenericDigestCandidateV1(digestCandidate) ? digestCandidate : null;
  const isGenericDigestCandidate = Boolean(genericCandidate);
  const genericConfig =
    genericCandidate && genericCandidate.canAutoDigest && isGenericDigestConfigV1(genericCandidate.config)
      ? genericCandidate.config
      : null;
  const genericConfigHash =
    genericCandidate &&
    genericCandidate.canAutoDigest &&
    typeof genericCandidate.configHash === 'string' &&
    DIGEST_CONFIG_HASH_RE.test(genericCandidate.configHash)
      ? genericCandidate.configHash
      : null;
  const genericHashConsistent = Boolean(
    genericConfig && genericConfigHash && genericConfig.configHash === genericConfigHash
  );
  const genericPreviewDrifted = Boolean(
    genericCandidate?.canAutoDigest &&
      genericHashConsistent &&
      genericConfigHash !== reviewedHash
  );
  const reviewedGenericFocus = (genericConfig?.focus ?? '').trim();
  const trimmedDraftFocus = draftFocus.trim();
  const genericAiDiverged = Boolean(
    genericConfig && draftIncludeAiSummary !== genericConfig.includeAiSummary
  );
  const genericFocusDiverged = Boolean(
    genericConfig && trimmedDraftFocus !== reviewedGenericFocus
  );
  const genericDraftChanged = genericAiDiverged || genericFocusDiverged;
  const genericEgressWarnings = genericConfig ? getGenericDigestEgressWarnings(genericConfig) : [];
  const genericWorkspace = genericConfig ? formatGenericDigestWorkspace(genericConfig) : null;
  const genericDestination = genericConfig ? extractGenericDigestDestinationDisplay(genericConfig.destination) : null;
  const genericSources = genericConfig ? genericConfig.sources.map(extractGenericDigestSourceDisplay) : [];
  const confirmedGenericState = resolveTrustedGenericDigestConfig(schedule);
  const confirmedGenericConfig =
    confirmedGenericState.status === 'valid' ? confirmedGenericState.config : null;
  const isUntrustedConfirmedV1 = confirmedGenericState.status === 'untrusted';
  const previewScheduleFlow =
    !schedule && genericHashConsistent && genericConfig ? getDigestScheduleFlow(genericConfig) : null;
  const confirmedScheduleFlow = confirmedGenericConfig
    ? getDigestScheduleFlow(confirmedGenericConfig)
    : null;
  const activeScheduleFlow = schedule ? confirmedScheduleFlow : previewScheduleFlow;
  const isV1ScheduleContext = Boolean(schedule ? schedule.kind === 'digest' : isGenericDigestCandidate);
  const isUntrustedPreviewV1 = Boolean(
    !schedule &&
      isGenericDigestCandidate &&
      genericCandidate?.canAutoDigest &&
      (!genericHashConsistent || !previewScheduleFlow),
  );
  const sheetsPreview = !isGenericDigestCandidate ? (digestCandidate?.preview as SheetsDigestPreviewInfo | undefined) : undefined;
  const isSheetsCandidate = Boolean(
    !isGenericDigestCandidate &&
      (sheetsPreview ||
        digestCandidate?.config?.source?.service === 'mysheets' ||
        digestCandidate?.config?.source?.service === 'sheets')
  );
  const isSlackMultiCandidate = Boolean(
    !isGenericDigestCandidate &&
      digestCandidate &&
      (digestCandidate?.config?.destination === 'slack' ||
        (metadata.services?.includes('slack') &&
          !metadata.services?.includes('telegram') &&
          !('eligible' in digestCandidate) &&
          !('configPreview' in digestCandidate) &&
          !digestCandidate?.config?.source &&
          (metadata.services.filter((s) => s !== 'slack').length >= 2 ||
            metadata.services?.includes('gmail')))) &&
      (!digestCandidate?.config?.sources || Array.isArray(digestCandidate.config.sources)) &&
      !Array.isArray(digestCandidate?.config?.repos) &&
      !Array.isArray(digestCandidate?.config?.boards) &&
      !Array.isArray(digestCandidate?.config?.databases) &&
      !Array.isArray(digestCandidate?.config?.projects) &&
      digestCandidate?.kind !== 'notion_digest' &&
      digestCandidate?.kind !== 'myjira_digest'
  );
  const isTelegramCandidate = Boolean(
    !isGenericDigestCandidate &&
      !isSlackMultiCandidate &&
      digestCandidate &&
      !Array.isArray(digestCandidate?.config?.repos) &&
      !Array.isArray(digestCandidate?.config?.boards) &&
      !Array.isArray(digestCandidate?.config?.databases) &&
      !Array.isArray(digestCandidate?.config?.projects) &&
      digestCandidate?.kind !== 'notion_digest' &&
      digestCandidate?.kind !== 'myjira_digest' &&
      (Array.isArray(digestCandidate?.config?.sources) ||
        typeof digestCandidate?.config?.telegramUserId === 'string' ||
        (metadata.services?.includes('telegram') &&
          metadata.services.length >= 3 &&
          !('eligible' in digestCandidate) &&
          !('configPreview' in digestCandidate) &&
          !digestCandidate?.config?.source) ||
        (metadata.services?.includes('telegram') &&
          !metadata.services?.includes('github') &&
          !metadata.services?.includes('trello') &&
          !metadata.services?.includes('notion') &&
          !metadata.services?.includes('myjira') &&
          !metadata.services?.includes('jira') &&
          !metadata.services?.includes('mycalendar') &&
          !metadata.services?.includes('calendar') &&
          !metadata.services?.includes('mysheets') &&
          !metadata.services?.includes('sheets') &&
          !('eligible' in digestCandidate) &&
          !('configPreview' in digestCandidate) &&
          !digestCandidate?.config?.source))
  );
  const isMultiSourceCandidate = isTelegramCandidate || isSlackMultiCandidate;
  const isGithubCandidate = Boolean(
    !isGenericDigestCandidate &&
      !isMultiSourceCandidate &&
      digestCandidate &&
      (Array.isArray(digestCandidate?.config?.repos) || metadata.services?.includes('github'))
  );
  const isTrelloCandidate = Boolean(
    !isGenericDigestCandidate &&
      !isMultiSourceCandidate &&
      !isGithubCandidate &&
      digestCandidate &&
      (Array.isArray(digestCandidate?.config?.boards) || metadata.services?.includes('trello'))
  );
  const isNotionCandidate = Boolean(
    !isGenericDigestCandidate &&
      !isMultiSourceCandidate &&
      !isGithubCandidate &&
      !isTrelloCandidate &&
      digestCandidate &&
      (digestCandidate?.kind === 'notion_digest' ||
        Array.isArray(digestCandidate?.config?.databases) ||
        metadata.services?.includes('notion'))
  );
  const isJiraCandidate = Boolean(
    !isGenericDigestCandidate &&
      !isMultiSourceCandidate &&
      !isGithubCandidate &&
      !isTrelloCandidate &&
      !isNotionCandidate &&
      digestCandidate &&
      (digestCandidate?.kind === 'myjira_digest' ||
        Array.isArray(digestCandidate?.config?.projects) ||
        metadata.services?.includes('myjira') ||
        metadata.services?.includes('jira'))
  );
  const isCalendarCandidate = Boolean(
    !isGenericDigestCandidate &&
      !isMultiSourceCandidate &&
      !isGithubCandidate &&
      !isTrelloCandidate &&
      !isNotionCandidate &&
      !isJiraCandidate &&
      digestCandidate &&
      ('configPreview' in digestCandidate ||
        'disabledReason' in digestCandidate ||
        'eligible' in digestCandidate ||
        typeof digestCandidate?.config?.source === 'string' ||
        metadata.services?.includes('mycalendar') ||
        metadata.services?.includes('calendar'))
  );
  const canAutoDigest = digestCandidate?.canAutoDigest === true || (isNotionCandidate && digestCandidate?.eligible === true);
  const preserveJiraAiSummary = isJiraCandidate && proposal?.action === 'update' &&
    typeof digestCandidate?.config?.includeAiSummary !== 'boolean';
  const jiraDigestOnly =
    !isGenericDigestCandidate &&
    (proposal?.action === 'create' || proposal?.action === 'update') &&
    Boolean(
      metadata.services?.some((service) => service === 'myjira' || service.startsWith('myjira.')) ||
      proposal.request?.toLowerCase().includes('myjira') ||
      digestCandidate?.kind === 'myjira_digest' ||
      Array.isArray(digestCandidate?.config?.projects) ||
      (Array.isArray(digestCandidate?.config?.sources) &&
        digestCandidate.config.sources.some((source: { service?: string } | null) => source?.service === 'myjira')),
    );
  const canConfirm = !jiraDigestOnly || ((isJiraCandidate || isMultiSourceCandidate) && canAutoDigest);
  const approvalMode = jiraDigestOnly && canConfirm ? 'auto_digest' : selectedApprovalMode;
  const isEligible = Boolean(digestCandidate?.canAutoDigest ?? digestCandidate?.eligible);
  const ineligibleReason = digestCandidate?.disabledReason ?? digestCandidate?.reason;
  const genericAutoInvalidHash = Boolean(
    isGenericDigestCandidate &&
      approvalMode === 'auto_digest' &&
      (!genericCandidate?.canAutoDigest || !genericHashConsistent || !reviewedHash)
  );
  const genericAutoBlocked = Boolean(
    isGenericDigestCandidate &&
      approvalMode === 'auto_digest' &&
      (genericAutoInvalidHash || genericPreviewDrifted || genericDraftChanged)
  );
  const genericConfirmLocked = Boolean((isGenericDigestCandidate && conflictLocked) || genericAutoBlocked);
  const manage = proposal && ['pause', 'resume', 'cancel'].includes(proposal.action);
  const canRefreshGenericPreview = Boolean(
    !schedule &&
      !manage &&
      isGenericDigestCandidate &&
      approvalMode === 'auto_digest' &&
      genericHashConsistent &&
      !genericPreviewDrifted &&
      !conflictLocked &&
      Boolean(reviewedHash) &&
      genericDraftChanged
  );
  const genericBlockNotice =
    schedule || conflictLocked
      ? ''
      : isUntrustedPreviewV1 && !manage
        ? approvalMode === 'auto_digest'
          ? 'Mã băm cấu hình bản xem trước không hợp lệ hoặc không khớp. Sơ đồ luồng đã được ẩn và không thể duyệt tự gửi — vui lòng tải lại để đồng bộ bản xem trước.'
          : 'Mã băm cấu hình bản xem trước (v1) không hợp lệ hoặc không khớp. Sơ đồ luồng đã được ẩn — vui lòng tải lại để đồng bộ bản xem trước.'
        : isGenericDigestCandidate && approvalMode === 'auto_digest'
          ? genericPreviewDrifted
            ? 'Bản xem trước đã thay đổi so với mã băm bạn đang xem. Hãy xem lại thông tin mới trước khi xác nhận.'
            : genericDraftChanged
              ? genericAiDiverged && genericFocusDiverged
                ? 'Tùy chọn tóm tắt AI và trọng tâm bản tin đã thay đổi so với bản xem trước đã khóa mã băm. Hãy bấm "Cập nhật bản xem trước" để xem lại trước khi xác nhận.'
                : genericAiDiverged
                  ? 'Tùy chọn tóm tắt AI đã thay đổi so với bản xem trước đã khóa mã băm. Hãy bấm "Cập nhật bản xem trước" để xem lại trước khi xác nhận.'
                  : 'Trọng tâm bản tin đã thay đổi so với bản xem trước đã khóa mã băm. Hãy bấm "Cập nhật bản xem trước" để xem lại trước khi xác nhận.'
              : genericAutoInvalidHash
                ? 'Mã băm cấu hình bản xem trước không hợp lệ hoặc không khớp. Không thể duyệt tự gửi.'
                : ''
          : '';
  const alertMessage = error || genericBlockNotice;
  const previewEmail = digestCandidate?.configPreview?.email ?? digestCandidate?.config?.email ?? '';
  const previewCalendars: Array<{ id: string; summary: string }> =
    digestCandidate?.configPreview?.calendars ?? digestCandidate?.config?.calendars ?? [];
  const previewDestination = digestCandidate?.configPreview
    ? `${digestCandidate.configPreview.destinationService === 'slack' ? 'Slack' : 'Telegram'} ${digestCandidate.configPreview.destinationLabel}`
    : digestCandidate?.config && isCalendarCandidate
      ? digestCandidate.config.destination.service === 'slack'
        ? `Slack #${digestCandidate.config.destination.channelName ?? digestCandidate.config.destination.channelId}`
        : `Telegram ${digestCandidate.config.destination.chatTitle ?? digestCandidate.config.destination.chatId}`
      : '';
  const previewWindowHours = digestCandidate?.config?.windowHours ?? 24;
  const refreshPreview = async () => {
    if (locked.current || refreshLocked.current || !canRefreshGenericPreview || !reviewedHash) return;
    if (trimmedDraftFocus.length > MAX_GENERIC_DIGEST_FOCUS_LENGTH) {
      setError(`Trọng tâm bản tin tối đa ${MAX_GENERIC_DIGEST_FOCUS_LENGTH} ký tự.`);
      return;
    }
    if (DISALLOWED_FOCUS_CONTROL_RE.test(draftFocus)) {
      setError('Trọng tâm bản tin chứa ký tự điều khiển không hợp lệ.');
      return;
    }
    const requestConvId = convId;
    const requestMessageId = message.id;
    const requestBaseMessageId = baseMessage.id;
    const requestSeq = ++refreshRequestSeq.current;
    refreshLocked.current = true;
    setRefreshing(true);
    setError('');
    try {
      const refreshed = await apiClient.refreshGenericDigestPreview(requestConvId, requestMessageId, {
        expectedConfigHash: reviewedHash,
        includeAiSummary: draftIncludeAiSummary,
        focus: trimmedDraftFocus,
      });
      if (
        !isMounted.current ||
        refreshRequestSeq.current !== requestSeq ||
        currentConvId.current !== requestConvId ||
        currentMessage.current !== requestMessageId
      ) {
        return;
      }
      if (
        !refreshed ||
        refreshed.convId !== requestConvId ||
        typeof refreshed.proposalMessageId !== 'string' ||
        !refreshed.proposalMessageId ||
        refreshed.proposalMessageId === requestMessageId ||
        !refreshed.metadata
      ) {
        setError('Phản hồi làm mới bản xem trước không hợp lệ. Vui lòng thử lại.');
        return;
      }
      preserveAutoDigestMessageId.current = refreshed.proposalMessageId;
      if (props.onPreviewRefreshed) {
        props.onPreviewRefreshed(refreshed);
      } else {
        setLocalRefreshed({
          convId: requestConvId,
          baseMessageId: requestBaseMessageId,
          message: {
            id: refreshed.proposalMessageId,
            role: 'assistant',
            content: refreshed.metadata.proposal?.summary || message.content || '',
            timestamp: new Date().toISOString(),
            metadata: {
              ...refreshed.metadata,
              expiresAt: refreshed.metadata.expiresAt ?? refreshed.expiresAt,
            },
          },
        });
      }
    } catch (reason: any) {
      if (
        !isMounted.current ||
        refreshRequestSeq.current !== requestSeq ||
        currentConvId.current !== requestConvId ||
        currentMessage.current !== requestMessageId
      ) {
        return;
      }
      if (reason?.status === 409) {
        setConflictLocked(true);
        const rawMsg =
          typeof reason?.message === 'string' && reason.message.trim()
            ? reason.message.trim()
            : 'Bản xem trước đã thay đổi hoặc hết hạn.';
        setError(rawMsg);
        await reloadScheduleConversation(requestConvId).catch(() => {});
      } else if (typeof reason?.status === 'number') {
        setError(
          typeof reason?.message === 'string' && reason.message.trim()
            ? reason.message.trim()
            : 'Không thể cập nhật bản xem trước lúc này. Các thay đổi của bạn vẫn được giữ nguyên — hãy thử lại.',
        );
      } else {
        setError(
          'Không thể kết nối máy chủ để cập nhật bản xem trước. Các thay đổi của bạn vẫn được giữ nguyên — hãy thử lại.',
        );
      }
    } finally {
      if (isMounted.current && refreshRequestSeq.current === requestSeq) {
        refreshLocked.current = false;
        setRefreshing(false);
      }
    }
  };
  const confirm = async () => {
    if (locked.current || refreshLocked.current || !canConfirm || genericConfirmLocked) return;
    if (isGenericDigestCandidate && !manage && approvalMode === 'auto_digest') {
      if (!genericHashConsistent || !reviewedHash || reviewedHash !== genericConfigHash || genericDraftChanged) {
        return;
      }
    }
    const requestConvId = convId;
    const requestMessageId = message.id;
    locked.current = true; setBusy(true); setError('');
    try {
      const result = isGenericDigestCandidate
        ? manage
          ? await apiClient.confirmSchedule(requestConvId, requestMessageId)
          : approvalMode === 'auto_digest'
            ? await apiClient.confirmSchedule(requestConvId, requestMessageId, {
                approvalMode: 'auto_digest',
                expectedConfigHash: reviewedHash!,
              })
            : await apiClient.confirmSchedule(requestConvId, requestMessageId, { approvalMode: 'manual' })
        : isGithubCandidate || isTrelloCandidate || isNotionCandidate
        ? await apiClient.confirmSchedule(
            requestConvId,
            requestMessageId,
            !manage && approvalMode === 'auto_digest' ? { approvalMode: 'auto_digest' } : undefined
          )
        : isJiraCandidate
          ? await apiClient.confirmSchedule(
              requestConvId,
              requestMessageId,
              !manage && approvalMode === 'auto_digest'
                ? { approvalMode: 'auto_digest', includeAiSummary: preserveJiraAiSummary ? undefined : includeAiSummary }
                : undefined
            )
        : isCalendarCandidate
          ? isEligible
            ? await apiClient.confirmSchedule(
                requestConvId,
                requestMessageId,
                approvalMode === 'auto_digest' && includeAiSummary !== initialIncludeAiSummary
                  ? { approvalMode: 'auto_digest', includeAiSummary }
                  : approvalMode,
              )
            : await apiClient.confirmSchedule(requestConvId, requestMessageId)
          : approvalMode === 'auto_digest' || isReauthorize
            ? (isSheetsCandidate || isMultiSourceCandidate) && includeAiSummary !== initialIncludeAiSummary
              ? await apiClient.confirmSchedule(requestConvId, requestMessageId, {
                  approvalMode: 'auto_digest',
                  includeAiSummary,
                })
              : await apiClient.confirmSchedule(requestConvId, requestMessageId, 'auto_digest')
            : isMultiSourceCandidate
              ? await apiClient.confirmSchedule(requestConvId, requestMessageId, 'manual')
              : await apiClient.confirmSchedule(requestConvId, requestMessageId);
      if (isMounted.current && currentConvId.current === requestConvId && currentMessage.current === requestMessageId) setConfirmed(result.schedule); schedulesChanged();
    } catch (reason: any) {
      if (!isMounted.current || currentConvId.current !== requestConvId || currentMessage.current !== requestMessageId) return;
      if (reason?.status === 409) {
        if (isGenericDigestCandidate) {
          setConflictLocked(true);
          const rawMsg = reason?.message || 'Bản xem trước đã thay đổi.';
          setError(
            /xem lại|đề xuất mới/i.test(rawMsg)
              ? rawMsg
              : `${rawMsg} Vui lòng xem lại bản xem trước hoặc tạo đề xuất mới trước khi xác nhận lại.`
          );
        } else {
          setError(reason?.message || 'Không thể xác nhận lịch.');
        }
        preserveConflictErrorConvId.current = requestConvId;
        await reloadScheduleConversation(requestConvId).catch(() => {});
      } else {
        setError(reason?.message || 'Không thể xác nhận lịch.');
      }
    } finally {
      if (isMounted.current) {
        locked.current = false;
        setBusy(false);
      }
    }
  };
  if (ignored) return <p role="status" className="text-sm text-[#6A5F56]">Đã bỏ qua đề xuất trong phiên này.</p>;
  const change = (label: string, old: string | undefined, value: string | undefined) => value && <div className="v3-space-y-1"><p className="text-xs font-semibold text-[#6A5F56]">{label}</p>{proposal?.action === 'update' && old !== undefined && old !== value && <del className="block text-sm text-[#6A5F56] [overflow-wrap:anywhere]">{old}</del>}<p className="text-sm font-medium text-[#1a0e08] whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</p></div>;
  const title = schedule?.name ?? (manage ? `${proposal.action === 'pause' ? 'Tạm dừng' : proposal.action === 'resume' ? 'Chạy tiếp' : 'Hủy'} lịch "${previous?.name ?? ''}"?` : proposal?.name);
  const scheduleServices = schedule?.services ?? metadata.services ?? [];
  const isAutoDigestActive = approvalMode === 'auto_digest' || schedule?.kind === 'digest' || schedule?.kind === 'calendar_digest' || schedule?.kind === 'sheets_digest' || schedule?.kind === 'github_digest' || schedule?.kind === 'trello_digest' || schedule?.kind === 'notion_digest' || (schedule?.kind as string) === 'myjira_digest' || schedule?.kind === 'telegram_digest' || schedule?.kind === 'slack_digest';
  return <section data-moment="schedule" className="w-full min-w-0 max-w-3xl mx-auto">
    <div className="bg-white border border-[#E6DED3] rounded-2xl shadow-sm overflow-hidden min-w-0">
      <div className="px-3.5 sm:px-6 py-2 sm:py-2.5 bg-[#F8F4EE] border-b border-[#EAEAE4] flex items-center justify-between gap-2 text-xs">
        <span className="inline-flex items-center gap-1.5 font-semibold text-[#1a0e08]">
          <svg aria-hidden="true" className="w-3.5 h-3.5 text-[#B43E00]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
          <span>Lịch chạy tự động</span>
        </span>
        <span className="text-[#6A5F56] font-medium">{schedule ? 'Đã xác nhận' : 'Đang xem trước đề xuất'}</span>
      </div>
      <div className="p-3.5 sm:p-5 v3-space-y-2.5 sm:v3-space-y-4 min-w-0">
        <h1 tabIndex={-1} className="font-sans text-base sm:text-2xl font-semibold tracking-tight text-[#1a0e08] [overflow-wrap:anywhere]">{title}</h1>
      {!manage && (
        isV1ScheduleContext ? (
          activeScheduleFlow ? (
            <WorkflowFlowCanvas
              services={scheduleServices}
              scheduleFlow={activeScheduleFlow}
              isAutoDigest={isAutoDigestActive}
              mode="schedule"
              compact
            />
          ) : schedule && isUntrustedConfirmedV1 ? (
            <div
              role="alert"
              data-testid="generic-digest-untrusted-notice"
              className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900"
            >
              {GENERIC_DIGEST_UNTRUSTED_RELOAD_MESSAGE}
            </div>
          ) : null
        ) : scheduleServices.length >= 2 ? (
          <WorkflowFlowCanvas services={scheduleServices} isAutoDigest={isAutoDigestActive} mode="schedule" compact />
        ) : null
      )}
      {schedule ? <>
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-sm font-semibold text-[#1a0e08]">{scheduleLabel(schedule)}</p>
          {schedule.kind === 'plan' ? (
            <span data-schedule-kind="plan" data-schedule-mode="manual" className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">
              Mỗi lượt cần bạn duyệt
            </span>
          ) : schedule.kind !== 'telegram_digest' && schedule.kind !== 'slack_digest' ? (
            <span data-schedule-kind={schedule.kind} data-schedule-mode="auto_digest" className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
              Tự gửi
            </span>
          ) : null}
        </div>
        {schedule.kind === 'telegram_digest' && (
          <p data-schedule-kind={schedule.kind} className="text-xs font-semibold text-[#0369A1]">
            Tự gửi Telegram{schedule.digest && 'chatTitle' in schedule.digest && schedule.digest.chatTitle ? ` · ${schedule.digest.chatTitle}` : ''}
          </p>
        )}
        {schedule.kind === 'slack_digest' && (
          <p data-schedule-kind={schedule.kind} className="text-xs font-semibold text-emerald-700">
            Tự gửi Slack{schedule.digest && 'channelName' in schedule.digest && schedule.digest.channelName ? ` · #${schedule.digest.channelName.replace(/^#/, '')}` : ''}
          </p>
        )}
        {schedule.kind === 'digest' && confirmedGenericConfig && (() => {
          const ws = formatGenericDigestWorkspace(confirmedGenericConfig);
          const dest = extractGenericDigestDestinationDisplay(confirmedGenericConfig.destination);
          return (
            <div data-testid="generic-digest-confirmed-summary" className="rounded-xl border border-[#E6DED3] bg-[#F8F4EE] p-3 text-xs text-[#1a0e08] v3-space-y-1.5">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span><span className="font-semibold text-[#6A5F56]">Không gian:</span> {ws.label}{ws.id ? <span className="ml-1 font-mono text-[11px] text-[#51463E] [overflow-wrap:anywhere]">({ws.id})</span> : null}</span>
                <span><span className="font-semibold text-[#6A5F56]">Đích ghim:</span> {serviceName(dest.pluginId, [])} · {dest.label} <span className="font-mono text-[11px] text-[#51463E]">ID: {dest.id}</span></span>
              </div>
              <p className="text-[#51463E] [overflow-wrap:anywhere]">
                <span className="font-semibold text-[#6A5F56]">Nguồn ({confirmedGenericConfig.sources.length}):</span>{' '}
                {confirmedGenericConfig.sources.map((s) => serviceName(s.pluginId, [])).join(' → ')}
              </p>
            </div>
          );
        })()}
        {schedule.kind !== 'plan' && schedule.kind !== 'digest' && schedule.kind !== 'telegram_digest' && schedule.kind !== 'slack_digest' && (
          <p className="text-xs font-semibold text-emerald-700">
            Gửi định kỳ theo phạm vi đã xác nhận
          </p>
        )}
        <p className="text-sm text-[#51463E]">{describeRecurrence(schedule.recurrence, schedule.timeZone)}</p>
        <p className="text-sm text-[#51463E] [overflow-wrap:anywhere]">{schedule.request}</p>
        <ScheduleActions schedule={schedule} navigate={navigate} onChanged={setConfirmed} onConflict={() => reloadScheduleConversation(convId)} /></>
        : proposal && <>{manage ? <p className="text-sm text-[#51463E]">{proposal.action === 'cancel' ? 'Lịch đã hủy không bật lại được.' : proposal.summary}</p> : <>
          {isReauthorize && (
            <div
              data-testid="reauthorize-proposal-banner"
              className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 v3-space-y-1"
            >
              <p className="font-semibold">
                {isGenericDigestCandidate
                  ? 'Đề xuất cấp quyền lại lịch bản tin tổng hợp (v1)'
                  : isSlackMultiCandidate
                    ? 'Đề xuất cấp quyền lại lịch bản tin Slack'
                    : isTelegramCandidate
                      ? 'Đề xuất cấp quyền lại lịch bản tin Telegram'
                      : 'Đề xuất cấp quyền lại lịch Google Sheets (v2)'}
              </p>
              <p>
                {isGenericDigestCandidate
                  ? genericCandidate?.canAutoDigest
                    ? 'Xác nhận lại các nguồn đọc, không gian làm việc và đúng ID đích ghim theo mã băm mới trước khi bật lại lịch.'
                    : 'Chưa thể cấp quyền lại tự gửi cho lịch bản tin tổng hợp (v1). Hãy kiểm tra lý do bị khóa hoặc cập nhật kết nối rồi tạo đề xuất mới.'
                  : isSlackMultiCandidate
                    ? 'Xác nhận lại tài khoản nguồn (như hộp thư Gmail) và kênh Slack nhận bản tin trước khi bật lại lịch.'
                    : isTelegramCandidate
                      ? 'Xác nhận lại tài khoản nguồn (như hộp thư Gmail) và cuộc trò chuyện Telegram nhận bản tin trước khi bật lại lịch.'
                      : 'Xác nhận lại nguồn bảng tính, kênh nhận và phạm vi tài khoản gửi tự động trước khi bật lại lịch.'}
              </p>
            </div>
          )}
          {proposal.action === 'update' && previous?.name !== proposal.name && change('Tên lịch', previous?.name, proposal.name)}
          {change('Thời gian', previous ? describeRecurrence(previous.recurrence, proposalTimeZone) : undefined, proposal.recurrence ? describeRecurrence(proposal.recurrence, proposalTimeZone) : undefined)}
          {change('Việc sẽ làm', previous?.request, proposal.request)}
          <div className="flex flex-wrap gap-2">{metadata.services?.map(id => <span key={id} className="inline-flex items-center gap-2 text-xs text-[#51463E]"><span aria-hidden="true" className="w-6 h-6 rounded-lg border border-[#E6DED3] bg-[#F8F4EE] flex items-center justify-center"><ServiceLogo service={id} className="w-3.5 h-3.5" /></span>{serviceName(id, [])}</span>)}</div>
          {!!metadata.nextRuns?.length && <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#51463E]"><span className="font-semibold text-[#1a0e08]">Lần chạy tới:</span>{metadata.nextRuns.map(time => <span key={time} className="px-2 py-0.5 rounded-md bg-[#F8F4EE] border border-[#EAEAE4] tabular-nums">{formatRunTime(time, proposalTimeZone)}</span>)}</div>}
          {isGenericDigestCandidate && genericCandidate ? (
            <>
              <fieldset className="border border-[#E6DED3] rounded-xl p-3.5 bg-[#F8F4EE] v3-space-y-2">
                <legend className="text-xs font-semibold text-[#6A5F56] px-1">Chế độ khi tới giờ</legend>
                <label className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs sm:text-sm transition-colors ${isReauthorize ? 'text-[#9CA3AF] cursor-not-allowed border-[#E6DED3] bg-neutral-50' : approvalMode === 'manual' ? 'text-[#1a0e08] cursor-pointer border-[#C84300] bg-white' : 'text-[#1a0e08] cursor-pointer border-[#E6DED3] bg-white'}`}>
                  <input
                    id="schedule-mode-manual"
                    type="radio"
                    name={`schedule-mode-${message.id}`}
                    value="manual"
                    disabled={isReauthorize}
                    checked={approvalMode === 'manual'}
                    onChange={() => { if (!isReauthorize) setApprovalMode('manual'); }}
                    className="mt-0.5 text-[#C84300] focus:ring-[#C84300]"
                  />
                  <span className="v3-space-y-0.5 min-w-0">
                    <span className="block font-semibold">Chờ tôi duyệt mỗi lượt</span>
                    <span className="block text-xs text-[#51463E]">Tới giờ, Planora lập kế hoạch mới và chờ bạn duyệt.</span>
                  </span>
                </label>
                <label className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs sm:text-sm transition-colors ${!genericCandidate.canAutoDigest ? 'text-[#6A5F56] opacity-75 cursor-not-allowed border-[#E6DED3] bg-neutral-50' : approvalMode === 'auto_digest' ? 'text-[#1a0e08] cursor-pointer border-[#C84300] bg-white' : 'text-[#1a0e08] cursor-pointer border-[#E6DED3] bg-white'}`}>
                  <input
                    id="schedule-mode-auto-digest"
                    type="radio"
                    name={`schedule-mode-${message.id}`}
                    value="auto_digest"
                    disabled={!genericCandidate.canAutoDigest}
                    checked={approvalMode === 'auto_digest'}
                    onChange={() => { if (genericCandidate.canAutoDigest) setApprovalMode('auto_digest'); }}
                    className="mt-0.5 text-[#C84300] focus:ring-[#C84300]"
                  />
                  <span className="v3-space-y-1 min-w-0">
                    <span className="block font-semibold">Tự gửi bản tin theo phạm vi đã khóa</span>
                    {!genericCandidate.canAutoDigest && (
                      <span className="block text-xs text-[#6A5F56] [overflow-wrap:anywhere]">
                        {genericCandidate.disabledReason}
                      </span>
                    )}
                    {genericCandidate.canAutoDigest && genericHashConsistent && genericDestination && (
                      <span className="block text-xs text-[#51463E] [overflow-wrap:anywhere]">
                        {genericSources.length} nguồn → {serviceName(genericDestination.pluginId, [])} {genericDestination.label} ({genericDestination.id})
                      </span>
                    )}
                  </span>
                </label>
              </fieldset>
              {approvalMode === 'auto_digest' && genericHashConsistent && genericConfig && genericDestination && genericWorkspace && (
                <div
                  data-testid="generic-digest-v1-preview"
                  data-config-hash={genericConfigHash ?? ''}
                  className="rounded-xl border border-[#E3DACE] bg-white divide-y divide-[#EAEAE4] text-xs text-[#1a0e08] overflow-hidden min-w-0"
                >
                  <div className="px-3.5 py-2.5 bg-[#F8F4EE] flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-[#1a0e08]">Bản xem trước tự gửi (v1)</span>
                    <span
                      className="font-mono text-[11px] text-[#6A5F56] tabular-nums"
                      title={genericConfigHash ?? undefined}
                    >
                      SHA-256: {genericConfigHash ? shortConfigHash(genericConfigHash) : 'Không hợp lệ'}
                    </span>
                  </div>
                  <div className="p-3.5 v3-space-y-2 min-w-0">
                    <p className="font-semibold text-[#6A5F56]">Nguồn đọc (theo thứ tự)</p>
                    <ol className="divide-y divide-[#EAEAE4] rounded-lg border border-[#EAEAE4] bg-[#F8F4EE]/50 overflow-hidden">
                      {genericSources.map((src, idx) => (
                        <li
                          key={`${src.pluginId}-${idx}`}
                          data-testid="generic-digest-source-row"
                          className="p-2.5 sm:px-3 v3-space-y-1 min-w-0"
                        >
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                            <span className="inline-flex items-center justify-center w-5 h-5 rounded-full border border-[#E3DACE] bg-white text-[11px] font-semibold text-[#51463E] tabular-nums flex-shrink-0">
                              {idx + 1}
                            </span>
                            <span className="font-semibold text-[#1a0e08]">{serviceName(src.pluginId, [])}</span>
                            <span className="text-[#51463E] [overflow-wrap:anywhere]">
                              Tài khoản: <strong className="font-medium text-[#1a0e08]">{src.account.identity}</strong>
                            </span>
                            <span className="font-mono text-[11px] text-[#6A5F56] tabular-nums [overflow-wrap:anywhere]">
                              ({src.account.credentialLabel} · v{src.account.identityVersion})
                            </span>
                          </div>
                          {src.scopes.length > 0 && (
                            <p className="pl-7 text-[#51463E] [overflow-wrap:anywhere]">
                              {src.scopes.map((s) => `${s.label}: ${s.value}`).join(' · ')}
                            </p>
                          )}
                          {src.filters.length > 0 && (
                            <div className="pl-7 flex flex-wrap gap-1.5">
                              {src.filters.map((f) => (
                                <span
                                  key={f.key}
                                  className="px-1.5 py-0.5 rounded bg-white border border-[#E3DACE] font-mono text-[11px] text-[#51463E] [overflow-wrap:anywhere]"
                                >
                                  {f.key}: {f.value}
                                </span>
                              ))}
                            </div>
                          )}
                        </li>
                      ))}
                    </ol>
                  </div>
                  <div className="p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                    <div data-testid="generic-digest-workspace" className="v3-space-y-1 min-w-0">
                      <p className="font-semibold text-[#6A5F56]">Không gian làm việc</p>
                      <p className="text-[#1a0e08] font-medium [overflow-wrap:anywhere]">
                        {genericWorkspace.label}
                        {genericWorkspace.id ? (
                          <span className="block font-mono text-[11px] font-normal text-[#51463E] tabular-nums [overflow-wrap:anywhere]">
                            {genericWorkspace.id}
                          </span>
                        ) : null}
                      </p>
                    </div>
                    <div data-testid="generic-digest-destination" className="v3-space-y-1 min-w-0">
                      <p className="font-semibold text-[#6A5F56]">Đích ghim</p>
                      <p className="text-[#1a0e08] font-medium [overflow-wrap:anywhere]">
                        {serviceName(genericDestination.pluginId, [])} · {genericDestination.label}
                      </p>
                      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[#51463E]">
                        <span
                          data-destination-id={genericDestination.id}
                          className="px-1.5 py-0.5 rounded bg-[#F8F4EE] border border-[#E3DACE] font-mono text-[#1a0e08] tabular-nums [overflow-wrap:anywhere]"
                        >
                          ID: {genericDestination.id}
                        </span>
                        <span className="[overflow-wrap:anywhere]">
                          {genericDestination.account.identity} ({genericDestination.account.credentialLabel})
                        </span>
                      </p>
                    </div>
                  </div>
                  <div className="p-3.5 v3-space-y-2 min-w-0">
                    <div className="flex flex-col sm:flex-row sm:items-baseline gap-1 sm:gap-2 min-w-0">
                      <span className="font-semibold text-[#6A5F56] flex-shrink-0">Lịch &amp; múi giờ:</span>
                      <span className="text-[#1a0e08] [overflow-wrap:anywhere]">
                        {proposal.recurrence
                          ? resolvedProposalTimeZone === DEFAULT_SCHEDULE_TIME_ZONE
                            ? `${describeRecurrence(proposal.recurrence, proposalTimeZone)} (${resolvedProposalTimeZone})`
                            : describeRecurrence(proposal.recurrence, proposalTimeZone)
                          : '—'}
                      </span>
                    </div>
                    {!!metadata.nextRuns?.length && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[#6A5F56]">Các kỳ tới:</span>
                        {metadata.nextRuns.map((time) => (
                          <span
                            key={time}
                            className="px-2 py-0.5 rounded-md bg-[#F8F4EE] border border-[#EAEAE4] text-[#51463E] tabular-nums"
                          >
                            {formatRunTime(time, proposalTimeZone)}
                          </span>
                        ))}
                      </div>
                    )}
                    {genericConfig.focus && (
                      <p className="[overflow-wrap:anywhere]">
                        <span className="font-semibold text-[#6A5F56]">Trọng tâm:</span>{' '}
                        <span className="text-[#1a0e08]">{genericConfig.focus}</span>
                      </p>
                    )}
                  </div>
                  {genericEgressWarnings.length > 0 && (
                    <div
                      data-testid="generic-digest-egress-warning"
                      role="note"
                      className="p-3.5 bg-amber-50 text-amber-950 v3-space-y-1 min-w-0"
                    >
                      <p className="font-semibold text-amber-900">Cảnh báo dữ liệu rời workspace</p>
                      {genericEgressWarnings.map((warning) => (
                        <p key={warning} className="[overflow-wrap:anywhere]">{warning}</p>
                      ))}
                    </div>
                  )}
                  <div
                    data-testid="generic-digest-ai-warning"
                    className={`p-3.5 v3-space-y-3 min-w-0 ${draftIncludeAiSummary ? 'bg-[#F8F4EE]/70' : 'bg-white'}`}
                  >
                    <label className="flex items-start gap-2.5 cursor-pointer text-xs text-[#1a0e08]">
                      <input
                        data-testid="checkbox-generic-include-ai-summary"
                        type="checkbox"
                        checked={draftIncludeAiSummary}
                        disabled={refreshing || busy || conflictLocked}
                        onChange={(e) => {
                          setDraftIncludeAiSummary(e.target.checked);
                          if (error && !conflictLocked) setError('');
                        }}
                        className="mt-0.5 rounded border-[#D4C8BA] text-[#C84300] focus:ring-[#C84300] disabled:opacity-60"
                      />
                      <span className="v3-space-y-0.5 min-w-0">
                        <span className="block font-semibold">Tóm tắt bằng AI bên thứ ba</span>
                        <span className="block text-[#51463E] [overflow-wrap:anywhere]">
                          {draftIncludeAiSummary
                            ? 'Tiêu đề, trạng thái và đoạn trích ngắn từ các nguồn đã chọn sẽ được chuyển tới nhà cung cấp AI bên thứ ba đã cấu hình để tạo phần tóm tắt.'
                            : 'Tắt AI: không gửi dữ liệu nguồn tới mô hình AI bên thứ ba; máy chủ Planora chỉ tổng hợp dữ liệu trực tiếp.'}
                        </span>
                      </span>
                    </label>
                    <div className="v3-space-y-1.5 min-w-0">
                      <div className="flex items-baseline justify-between gap-2">
                        <label htmlFor={genericFocusId} className="font-semibold text-[#6A5F56]">
                          Trọng tâm bản tin (tùy chọn)
                        </label>
                        <span className="text-[11px] text-[#6A5F56] tabular-nums">
                          {trimmedDraftFocus.length}/{MAX_GENERIC_DIGEST_FOCUS_LENGTH}
                        </span>
                      </div>
                      <input
                        id={genericFocusId}
                        data-testid="input-generic-digest-focus"
                        type="text"
                        maxLength={MAX_GENERIC_DIGEST_FOCUS_LENGTH}
                        value={draftFocus}
                        disabled={refreshing || busy || conflictLocked}
                        aria-describedby={genericFocusDescId}
                        placeholder="Ví dụ: Ưu tiên blocker release và thẻ sắp quá hạn"
                        onChange={(e) => {
                          setDraftFocus(e.target.value);
                          if (error && !conflictLocked) setError('');
                        }}
                        className="w-full min-w-0 rounded-lg border border-[#D4C8BA] bg-white px-2.5 py-1.5 text-xs text-[#1a0e08] placeholder:text-[#8A7D72] focus:border-[#C84300] focus:outline-none disabled:opacity-60 disabled:bg-neutral-50"
                      />
                      <p id={genericFocusDescId} className="text-[11px] text-[#6A5F56] [overflow-wrap:anywhere]">
                        Để trống nếu muốn xóa trọng tâm. Thay đổi AI hoặc trọng tâm cần cập nhật bản xem trước mới trước khi duyệt.
                      </p>
                    </div>
                    {canRefreshGenericPreview && (
                      <div
                        data-testid="generic-digest-refresh-callout"
                        className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-950 min-w-0"
                      >
                        <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                          {draftIncludeAiSummary
                            ? 'Lưu ý: Bật AI sẽ gửi dữ liệu tóm tắt ngắn tới nhà cung cấp AI bên thứ ba. Hãy cập nhật bản xem trước để kiểm tra mã băm mới trước khi duyệt.'
                            : 'Bạn vừa thay đổi tùy chọn so với bản xem trước đã khóa mã băm. Hãy cập nhật bản xem trước để xem lại trước khi duyệt.'}
                        </p>
                        <button
                          type="button"
                          data-testid="btn-refresh-generic-digest-preview"
                          disabled={refreshing || busy || conflictLocked}
                          onClick={() => void refreshPreview()}
                          className={primaryScheduleButton}
                        >
                          {refreshing ? 'Đang cập nhật bản xem trước…' : 'Cập nhật bản xem trước'}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}
              <p className="text-sm text-[#51463E] leading-relaxed">
                {approvalMode === 'auto_digest'
                  ? 'Tới giờ, Planora chỉ đọc đúng các nguồn đã khóa và gửi bản tin vào đúng ID đích đã ghim.'
                  : 'Tới giờ, Planora lập kế hoạch mới và chờ bạn duyệt. Chưa có gì được ghi lên công cụ nào.'}
              </p>
            </>
          ) : isMultiSourceCandidate ? (
            <>
              <fieldset className="border border-[#E8E0D6] rounded-xl p-3.5 bg-[#F8F4EE] v3-space-y-2.5">
                <legend className="text-xs font-semibold text-[#6A5F56] px-1">Chế độ khi tới giờ</legend>
                {!jiraDigestOnly && <label className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs sm:text-sm transition-colors ${isReauthorize ? 'text-[#9CA3AF] cursor-not-allowed border-[#E8E0D6] bg-neutral-50' : approvalMode === 'manual' ? 'text-[#1a0e08] cursor-pointer border-[#FF5701] bg-[#FFF6EE]/40' : 'text-[#1a0e08] cursor-pointer border-[#E8E0D6] bg-white'}`}>
                  <input
                    id="schedule-mode-manual"
                    type="radio"
                    name={`schedule-mode-${message.id}`}
                    value="manual"
                    disabled={isReauthorize}
                    checked={approvalMode === 'manual'}
                    onChange={() => { if (!isReauthorize) setApprovalMode('manual'); }}
                    className="mt-1 text-[#FF5701] focus:ring-[#FF5701]"
                  />
                  <span>
                    <strong className="font-semibold">Chờ tôi duyệt mỗi lượt</strong> (Mặc định) — Tới giờ, Planora lập kế hoạch mới và chờ bạn duyệt.
                  </span>
                </label>}
                <label className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs sm:text-sm transition-colors ${!digestCandidate.canAutoDigest ? 'text-[#6A5F56] opacity-70 cursor-not-allowed border-[#E8E0D6] bg-neutral-50' : approvalMode === 'auto_digest' ? 'text-[#1a0e08] cursor-pointer border-[#FF5701] bg-[#FFF6EE]/40' : 'text-[#1a0e08] cursor-pointer border-[#E8E0D6] bg-white'}`}>
                  <input
                    id="schedule-mode-auto-digest"
                    type="radio"
                    name={`schedule-mode-${message.id}`}
                    value="auto_digest"
                    disabled={!digestCandidate.canAutoDigest}
                    checked={approvalMode === 'auto_digest'}
                    onChange={() => digestCandidate.canAutoDigest && setApprovalMode('auto_digest')}
                    className="mt-1 text-[#FF5701] focus:ring-[#FF5701]"
                  />
                  <span className="v3-space-y-1">
                    <span className="block">
                      <strong className="font-semibold">Tự gửi bản tin, không cần duyệt lại</strong>
                    </span>
                    {digestCandidate.canAutoDigest && digestCandidate.config && (
                      <span className="block text-xs text-[#51463E] [overflow-wrap:anywhere]">
                        {Array.isArray(digestCandidate.config.sources) && digestCandidate.config.sources.length > 0 && (
                          <>Nguồn đọc: {digestCandidate.config.sources.map(digestSourcePreviewLabel).join(', ')} · </>
                        )}
                        {isSlackMultiCandidate ? (
                          <>Gửi về Slack: <strong>#{String(digestCandidate.config.channelName ?? '').replace(/^#/, '')}</strong></>
                        ) : (
                          <>Gửi về Telegram: <strong>{digestCandidate.config.chatTitle}</strong></>
                        )}
                      </span>
                    )}
                    {!digestCandidate.canAutoDigest && digestCandidate.disabledReason && (
                      <span className="block text-xs text-[#6A5F56]">
                        {digestCandidate.disabledReason}
                      </span>
                    )}
                  </span>
                </label>
              </fieldset>
              {approvalMode === 'auto_digest' && digestCandidate.canAutoDigest && digestCandidate.config && (() => {
                const gmailSource = Array.isArray(digestCandidate.config.sources)
                  ? digestCandidate.config.sources.find((s: any) => s?.service === 'gmail')
                  : undefined;
                const gmailQuery =
                  typeof gmailSource?.args?.query === 'string' && gmailSource.args.query.trim()
                    ? gmailSource.args.query.trim()
                    : null;
                return (
                  <div
                    id="schedule-auto-digest-scope"
                    className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-950 v3-space-y-1.5"
                  >
                    <p className="font-semibold">Phạm vi tự gửi đã khóa:</p>
                    {Array.isArray(digestCandidate.config.sources) && digestCandidate.config.sources.length > 0 && (
                      <p className="[overflow-wrap:anywhere]">• Nguồn dữ liệu: {digestCandidate.config.sources.map(digestSourcePreviewLabel).join(', ')}</p>
                    )}
                    {gmailQuery && (
                      <p data-testid="gmail-digest-locked-query">
                        • Bộ lọc Gmail đã khóa:{' '}
                        <code className="px-1.5 py-0.5 rounded bg-white/80 border border-emerald-200">{gmailQuery}</code>
                      </p>
                    )}
                    <p>
                      {isSlackMultiCandidate
                        ? `• Nơi nhận: Slack · #${String(digestCandidate.config.channelName ?? '').replace(/^#/, '')}`
                        : `• Nơi nhận: Telegram · ${digestCandidate.config.chatTitle}`}
                    </p>
                    <p>• {digestCandidate.config.sources?.some((source: { service: string }) => source.service === 'notion')
                      ? 'Lịch chỉ đọc database Notion đã duyệt và gửi bản tin vào cuộc trò chuyện đã chọn.'
                      : isSlackMultiCandidate
                        ? 'Lịch đọc dữ liệu từ nhiều nguồn đã chọn và gửi bản tin vào đúng kênh Slack đã khóa.'
                        : 'Lịch đọc dữ liệu từ nguồn đã chọn và gửi bản tin vào cuộc trò chuyện đã chọn.'}</p>
                    {!digestCandidate.config.sources?.some((source: { service: string }) => source.service === 'notion') && (
                      <div className="pt-1.5 border-t border-emerald-200/80">
                        <label className="flex items-start gap-2 cursor-pointer text-xs text-[#1a0e08]">
                          <input
                            data-testid="checkbox-telegram-include-ai-summary"
                            type="checkbox"
                            checked={includeAiSummary}
                            onChange={(e) => setIncludeAiSummary(e.target.checked)}
                            className="mt-0.5 rounded border-emerald-400 text-[#FF5701] focus:ring-[#FF5701]"
                          />
                          <span>
                            <span className="font-semibold">Tóm tắt bằng AI bên thứ ba:</span>{' '}
                            {includeAiSummary
                              ? 'Gửi tiêu đề và đoạn trích các mục mới tới nhà cung cấp mô hình AI bên thứ ba đã cấu hình để viết đoạn tóm tắt nổi bật.'
                              : 'Chỉ gửi bản tin tổng hợp thuần từ máy chủ Planora — không gửi nội dung tới mô hình AI bên thứ ba.'}
                          </span>
                        </label>
                      </div>
                    )}
                  </div>
                );
              })()}
              <p className="text-sm text-[#51463E] leading-relaxed">
                {approvalMode === 'auto_digest'
                  ? isSlackMultiCandidate
                    ? 'Tới giờ, Planora chỉ đọc dữ liệu từ các dịch vụ nguồn đã chọn và tự động gửi bản tin về đúng kênh Slack đã khóa.'
                    : 'Tới giờ, Planora chỉ đọc dữ liệu từ các dịch vụ nguồn đã chọn và tự động gửi bản tin về đúng cuộc trò chuyện Telegram đã khóa.'
                  : 'Tới giờ, Planora lập kế hoạch mới và chờ bạn duyệt. Chưa có gì được ghi lên công cụ nào.'}
              </p>
            </>
          ) : isGithubCandidate ? (
            <fieldset className="v3-space-y-2 border-t border-[#E8E0D6] pt-3">
              <legend className="text-xs font-semibold text-[#6A5F56] mb-1">Chế độ khi tới giờ</legend>
              <label className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs sm:text-sm cursor-pointer ${approvalMode === 'manual' ? 'border-[#FF5701] bg-[#FFF6EE]/40' : 'border-[#E8E0D6] bg-white'}`}>
                <input
                  id="schedule-mode-manual"
                  type="radio"
                  name={`schedule-mode-${message.id}`}
                  checked={approvalMode === 'manual'}
                  onChange={() => setApprovalMode('manual')}
                  className="mt-0.5 text-[#FF5701] focus:ring-[#FF5701]"
                />
                <div className="v3-space-y-0.5">
                  <p className="font-semibold text-[#1a0e08]">Chờ tôi duyệt mỗi lượt</p>
                  <p className="text-xs text-[#51463E]">Tới giờ, Planora lập kế hoạch mới và chờ bạn duyệt. Chưa có gì được ghi lên công cụ nào.</p>
                </div>
              </label>
              <label className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs sm:text-sm ${!canAutoDigest ? 'opacity-60 cursor-not-allowed border-[#E8E0D6] bg-neutral-50' : approvalMode === 'auto_digest' ? 'cursor-pointer border-[#FF5701] bg-[#FFF6EE]/40' : 'cursor-pointer border-[#E8E0D6] bg-white'}`}>
                <input
                  id="schedule-mode-auto-digest"
                  type="radio"
                  name={`schedule-mode-${message.id}`}
                  checked={approvalMode === 'auto_digest'}
                  disabled={!canAutoDigest}
                  onChange={() => { if (canAutoDigest) setApprovalMode('auto_digest'); }}
                  className="mt-0.5 text-[#FF5701] focus:ring-[#FF5701]"
                />
                <div className="v3-space-y-1 min-w-0">
                  <p className="font-semibold text-[#1a0e08]">Tự gửi bản tin, không cần duyệt lại</p>
                  {canAutoDigest && digestCandidate?.config ? (
                    <p className="text-xs text-[#51463E] break-words">
                      {`Repo: ${digestCandidate.config.repos.join(', ')} · ${
                        digestCandidate.config.telegramChatId || digestCandidate.config.telegramChatTitle
                          ? `Telegram: ${digestCandidate.config.telegramChatTitle || digestCandidate.config.telegramChatId}`
                          : `Kênh Slack: #${String(digestCandidate.config.channelName ?? '').replace(/^#/, '')}`
                      } · Nội dung: Issue mới, PR chờ review quá ${digestCandidate.config.staleDays} ngày, Issue chưa ai nhận (+ tóm tắt AI)`}
                    </p>
                  ) : (
                    <p className="text-xs text-[#6A5F56] break-words">
                      {digestCandidate?.disabledReason || 'Chỉ bật được khi lịch chỉ đọc GitHub và gửi báo cáo vào 1 kênh Slack hoặc nhóm Telegram đã chọn.'}
                    </p>
                  )}
                </div>
              </label>
            </fieldset>
          ) : isTrelloCandidate ? (
            <fieldset className="v3-space-y-2 border-t border-[#E8E0D6] pt-3">
              <legend className="text-xs font-semibold text-[#6A5F56] mb-1">Chế độ khi tới giờ</legend>
              <label className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs sm:text-sm cursor-pointer ${approvalMode === 'manual' ? 'border-[#FF5701] bg-[#FFF6EE]/40' : 'border-[#E8E0D6] bg-white'}`}>
                <input
                  id="schedule-mode-manual"
                  type="radio"
                  name={`schedule-mode-${message.id}`}
                  checked={approvalMode === 'manual'}
                  onChange={() => setApprovalMode('manual')}
                  className="mt-0.5 text-[#FF5701] focus:ring-[#FF5701]"
                />
                <div className="v3-space-y-0.5">
                  <p className="font-semibold text-[#1a0e08]">Chờ tôi duyệt mỗi lượt</p>
                  <p className="text-xs text-[#51463E]">Tới giờ, Planora lập kế hoạch mới và chờ bạn duyệt. Chưa có gì được ghi lên công cụ nào.</p>
                </div>
              </label>
              <label className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs sm:text-sm ${!canAutoDigest ? 'opacity-60 cursor-not-allowed border-[#E8E0D6] bg-neutral-50' : approvalMode === 'auto_digest' ? 'cursor-pointer border-[#FF5701] bg-[#FFF6EE]/40' : 'cursor-pointer border-[#E8E0D6] bg-white'}`}>
                <input
                  id="schedule-mode-auto-digest"
                  type="radio"
                  name={`schedule-mode-${message.id}`}
                  checked={approvalMode === 'auto_digest'}
                  disabled={!canAutoDigest}
                  onChange={() => { if (canAutoDigest) setApprovalMode('auto_digest'); }}
                  className="mt-0.5 text-[#FF5701] focus:ring-[#FF5701]"
                />
                <div className="v3-space-y-1 min-w-0">
                  <p className="font-semibold text-[#1a0e08]">Tự gửi bản tin, không cần duyệt lại</p>
                  {canAutoDigest && digestCandidate?.config ? (
                    <p className="text-xs text-[#51463E] break-words">
                      {`Bảng Trello: ${Array.isArray(digestCandidate.config.boards) ? digestCandidate.config.boards.map((b: any) => typeof b === 'string' ? b : b?.name ?? b?.boardName ?? b?.id ?? b?.boardId).join(', ') : ''} · ${
                        digestCandidate.config.telegramChatId || digestCandidate.config.telegramChatTitle
                          ? `Telegram: ${digestCandidate.config.telegramChatTitle || digestCandidate.config.telegramChatId}`
                          : `Kênh Slack: #${String(digestCandidate.config.channelName ?? '').replace(/^#/, '')}`
                      } · Nội dung: Thẻ quá hạn, sắp đến hạn trong ${digestCandidate.config.dueSoonHours ?? 24} giờ, thẻ chưa gán người (+ tóm tắt AI)`}
                    </p>
                  ) : (
                    <p className="text-xs text-[#6A5F56] break-words">
                      {digestCandidate?.disabledReason || 'Chỉ bật được khi lịch chỉ đọc Trello và gửi báo cáo vào 1 kênh Slack hoặc nhóm Telegram đã chọn.'}
                    </p>
                  )}
                </div>
              </label>
            </fieldset>
          ) : isNotionCandidate ? (
            <fieldset className="v3-space-y-2 border-t border-[#E8E0D6] pt-3">
              <legend className="text-xs font-semibold text-[#6A5F56] mb-1">Chế độ khi tới giờ</legend>
              <label className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs sm:text-sm cursor-pointer ${approvalMode === 'manual' ? 'border-[#FF5701] bg-[#FFF6EE]/40' : 'border-[#E8E0D6] bg-white'}`}>
                <input
                  id="schedule-mode-manual"
                  type="radio"
                  name={`schedule-mode-${message.id}`}
                  checked={approvalMode === 'manual'}
                  onChange={() => setApprovalMode('manual')}
                  className="mt-0.5 text-[#FF5701] focus:ring-[#FF5701]"
                />
                <div className="v3-space-y-0.5">
                  <p className="font-semibold text-[#1a0e08]">Chờ tôi duyệt mỗi lượt</p>
                  <p className="text-xs text-[#51463E]">Tới giờ, Planora lập kế hoạch mới và chờ bạn duyệt. Chưa có gì được ghi lên công cụ nào.</p>
                </div>
              </label>
              <label className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs sm:text-sm ${!canAutoDigest ? 'opacity-60 cursor-not-allowed border-[#E8E0D6] bg-neutral-50' : approvalMode === 'auto_digest' ? 'cursor-pointer border-[#FF5701] bg-[#FFF6EE]/40' : 'cursor-pointer border-[#E8E0D6] bg-white'}`}>
                <input
                  id="schedule-mode-auto-digest"
                  type="radio"
                  name={`schedule-mode-${message.id}`}
                  checked={approvalMode === 'auto_digest'}
                  disabled={!canAutoDigest}
                  onChange={() => { if (canAutoDigest) setApprovalMode('auto_digest'); }}
                  className="mt-0.5 text-[#FF5701] focus:ring-[#FF5701]"
                />
                <div className="v3-space-y-1 min-w-0">
                  <p className="font-semibold text-[#1a0e08]">Tự gửi bản tin, không cần duyệt lại</p>
                  {canAutoDigest && digestCandidate?.config ? (
                    <p className="text-xs text-[#51463E] break-words">
                      {`Notion ${digestCandidate.config.workspaceName ?? ''} · Database: ${Array.isArray(digestCandidate.config.databases) ? digestCandidate.config.databases.map((d: any) => typeof d === 'string' ? d : d?.title ?? d?.id).join(', ') : ''} · ${
                        digestCandidate.config.delivery?.service === 'telegram' || digestCandidate.config.telegramChatId
                          ? `Telegram: ${digestCandidate.config.delivery?.label || digestCandidate.config.telegramChatTitle || digestCandidate.config.delivery?.chatId || digestCandidate.config.telegramChatId}`
                          : `Kênh Slack: #${String(digestCandidate.config.delivery?.label ?? digestCandidate.config.channelName ?? '').replace(/^#/, '')}`
                      } · Nội dung: Trang đọc được, trạng thái và thuộc tính`}
                    </p>
                  ) : (
                    <p className="text-xs text-[#6A5F56] break-words">
                      {digestCandidate?.disabledReason || 'Chỉ bật được khi lịch chỉ đọc Notion và gửi báo cáo vào 1 kênh Slack hoặc nhóm Telegram đã chọn.'}
                    </p>
                  )}
                </div>
              </label>
            </fieldset>
          ) : isJiraCandidate ? (
            <fieldset className="v3-space-y-2 border-t border-[#E8E0D6] pt-3">
              <legend className="text-xs font-semibold text-[#6A5F56] mb-1">Chế độ khi tới giờ</legend>
              <label className={`flex items-start gap-2.5 p-3 rounded-xl border text-xs sm:text-sm ${!canAutoDigest ? 'opacity-60 cursor-not-allowed border-[#E8E0D6] bg-neutral-50' : approvalMode === 'auto_digest' ? 'cursor-pointer border-[#FF5701] bg-[#FFF6EE]/40' : 'cursor-pointer border-[#E8E0D6] bg-white'}`}>
                <input
                  id="schedule-mode-auto-digest"
                  type="radio"
                  name={`schedule-mode-${message.id}`}
                  checked={approvalMode === 'auto_digest'}
                  disabled={!canAutoDigest}
                  onChange={() => { if (canAutoDigest) setApprovalMode('auto_digest'); }}
                  className="mt-0.5 text-[#FF5701] focus:ring-[#FF5701]"
                />
                <div className="v3-space-y-1 min-w-0">
                  <p className="font-semibold text-[#1a0e08]">Tự gửi bản tin Standup &amp; Blocker Jira, không cần duyệt lại</p>
                  {canAutoDigest && digestCandidate?.config ? (
                    <div className="v3-space-y-1.5">
                      <p className="text-xs text-[#51463E] break-words">
                        {`Dự án Jira: ${Array.isArray(digestCandidate.config.projects) ? digestCandidate.config.projects.map((p: any) => typeof p === 'string' ? p : `${p?.siteName ? `${p.siteName} · ` : ''}${p?.projectKey ?? p?.projectName ?? ''}`).join(', ') : ''} · ${
                          digestCandidate.config.telegramChatId || digestCandidate.config.telegramChatTitle
                            ? `Telegram: ${digestCandidate.config.telegramChatTitle || digestCandidate.config.telegramChatId}`
                            : `Kênh Slack: #${String(digestCandidate.config.channelName ?? '').replace(/^#/, '')}`
                        } · Nội dung: Quá hạn, sắp đến hạn (${digestCandidate.config.dueSoonHours ?? 48}h), Ưu tiên cao/Chặn, Chưa gán người phụ trách, Hoàn thành`}
                      </p>
                      {approvalMode === 'auto_digest' && (preserveJiraAiSummary ? (
                        <p className="text-xs text-[#51463E]">Giữ tùy chọn tóm tắt AI của lịch hiện tại.</p>
                      ) : (
                        <label
                          className="flex items-start gap-2 pt-1 cursor-pointer text-xs text-[#1a0e08]"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            data-testid="checkbox-jira-include-ai-summary"
                            type="checkbox"
                            checked={includeAiSummary}
                            onChange={(e) => setIncludeAiSummary(e.target.checked)}
                            className="mt-0.5 rounded border-neutral-300 text-[#FF5701] focus:ring-[#FF5701]"
                          />
                          <span>
                            <span className="font-semibold">Tóm tắt bằng AI bên thứ ba:</span>{' '}
                            {includeAiSummary
                              ? 'Gửi tiêu đề và số liệu issue tới mô hình AI đã cấu hình để viết nhận xét điểm nghẽn (tối đa 2 câu).'
                              : 'Chỉ gửi báo cáo KPI thống kê từ máy chủ Planora — không gửi nội dung issue cho AI bên thứ ba.'}
                          </span>
                        </label>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-[#6A5F56] break-words">
                      {digestCandidate?.disabledReason || 'Chỉ bật được khi lịch chỉ đọc công việc Jira và gửi báo cáo vào 1 kênh Slack hoặc nhóm Telegram đã chọn.'}
                    </p>
                  )}
                </div>
              </label>
            </fieldset>
          ) : isCalendarCandidate ? (
            <>
              {isEligible ? (
                <div className="v3-space-y-3 pt-1" role="radiogroup" aria-label="Chế độ chạy định kỳ">
                  <p className="text-xs font-semibold text-[#6A5F56]">Chế độ chạy mỗi lượt</p>
                  <label className="flex items-start gap-2.5 text-sm text-[#1a0e08] cursor-pointer">
                    <input
                      id="schedule-mode-manual"
                      type="radio"
                      name="schedule-approval-mode"
                      checked={approvalMode === 'manual'}
                      onChange={() => setApprovalMode('manual')}
                      className="mt-1 text-[#FF5701] focus:ring-[#FF5701]"
                    />
                    <span>Lập kế hoạch & chờ duyệt từng lượt (Mặc định)</span>
                  </label>
                  <label className="flex items-start gap-2.5 text-sm text-[#1a0e08] cursor-pointer">
                    <input
                      id="schedule-mode-auto-digest"
                      type="radio"
                      name="schedule-approval-mode"
                      checked={approvalMode === 'auto_digest'}
                      onChange={() => setApprovalMode('auto_digest')}
                      className="mt-1 text-[#FF5701] focus:ring-[#FF5701]"
                    />
                    <span>Tự gửi bản tin Lịch theo phạm vi đã khóa (Không cần duyệt lại mỗi sáng)</span>
                  </label>
                  {approvalMode === 'auto_digest' && (
                    <div
                      id="schedule-auto-digest-scope"
                      className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-950 v3-space-y-1.5"
                    >
                      <p className="font-semibold">Phạm vi tự gửi đã khóa:</p>
                      <p>• Nguồn lịch: {previewCalendars.map((c) => c.summary).join(', ')} ({previewEmail})</p>
                      <p>• Nơi nhận: {previewDestination}</p>
                      <p>• Cam kết an toàn: Chỉ đọc Google Calendar (khung {previewWindowHours} giờ), tự động phát hiện trùng lịch, không tạo/sửa/xoá sự kiện.</p>
                      <div className="pt-1.5 border-t border-emerald-200/80 flex items-start gap-2">
                        <input
                          id={calendarAiId}
                          data-testid="checkbox-calendar-include-ai-summary"
                          type="checkbox"
                          checked={includeAiSummary}
                          onChange={(e) => setIncludeAiSummary(e.target.checked)}
                          aria-describedby={calendarAiDescId}
                          className="mt-0.5 rounded border-emerald-400 text-[#FF5701] focus:ring-[#FF5701]"
                        />
                        <div className="leading-snug">
                          <label htmlFor={calendarAiId} className="font-semibold cursor-pointer text-emerald-950">
                            Tóm tắt bằng AI
                          </label>
                          <span id={calendarAiDescId} className="block text-emerald-900 mt-0.5">
                            {includeAiSummary
                              ? 'Tạo đoạn điểm nhấn ngắn gọn cho lịch họp trong ngày (tối đa 20 sự kiện khi đọc đủ).'
                              : 'Chỉ gửi danh sách sự kiện và cảnh báo trùng giờ thuần túy, không gửi nội dung lịch tới mô hình AI tóm tắt.'}
                          </span>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              ) : ineligibleReason ? (
                <p className="text-xs text-[#6A5F56]">{ineligibleReason}</p>
              ) : null}
              <p className="text-sm text-[#51463E] leading-relaxed">
                {approvalMode === 'auto_digest'
                  ? 'Tới giờ, Planora tự đọc Google Calendar trong phạm vi đã khóa và gửi bản tin tới kênh đích mà không cần duyệt lại.'
                  : 'Tới giờ, Planora lập kế hoạch mới và chờ bạn duyệt. Chưa có gì được ghi lên công cụ nào.'}
              </p>
            </>
          ) : (
            <>
              {digestCandidate && (
                <fieldset className="p-3.5 rounded-xl bg-[#F8F4EE] border border-[#E8E0D6] v3-space-y-2.5">
                  <legend className="text-xs font-semibold text-[#1a0e08] px-1">Chế độ khi tới giờ</legend>
                  <label className={`flex items-start gap-2.5 text-xs sm:text-sm ${isReauthorize ? 'text-[#9CA3AF] cursor-not-allowed' : 'text-[#1a0e08] cursor-pointer'}`}>
                    <input
                      type="radio"
                      name={`schedule-mode-${message.id}`}
                      disabled={isReauthorize}
                      checked={approvalMode === 'manual'}
                      onChange={() => { if (!isReauthorize) setApprovalMode('manual'); }}
                      className="mt-0.5"
                    />
                    <span>Chờ tôi duyệt mỗi lượt (mặc định)</span>
                  </label>
                  <label className={`flex items-start gap-2.5 text-xs sm:text-sm ${digestCandidate.canAutoDigest ? 'text-[#1a0e08] cursor-pointer' : 'text-[#9CA3AF] cursor-not-allowed'}`}>
                    <input
                      type="radio"
                      name={`schedule-mode-${message.id}`}
                      disabled={!digestCandidate.canAutoDigest}
                      checked={approvalMode === 'auto_digest'}
                      onChange={() => setApprovalMode('auto_digest')}
                      className="mt-0.5"
                    />
                    <span>
                      Tự gửi báo cáo, không cần duyệt lại
                      {digestCandidate.canAutoDigest && digestCandidate.config?.source && digestCandidate.config?.destination && (
                        <span className="block text-xs text-[#51463E] mt-0.5">
                          Nguồn: {digestCandidate.config.source.spreadsheetTitle}
                          {digestCandidate.config.source.sheetName ? ` (${digestCandidate.config.source.sheetName})` : ''} · Đích:{' '}
                          {digestCandidate.config.destination.service === 'slack'
                            ? digestCandidate.config.destination.channelLabel ?? digestCandidate.config.destination.channelId
                            : digestCandidate.config.destination.service === 'gmail'
                              ? `Gmail (${digestCandidate.config.destination.recipientEmail})`
                              : digestCandidate.config.destination.chatLabel ?? digestCandidate.config.destination.chatId}
                        </span>
                      )}
                      {!digestCandidate.canAutoDigest && (digestCandidate.reason || digestCandidate.disabledReason) && (
                        <span className="block text-xs text-[#6A5F56] mt-0.5">{digestCandidate.reason ?? digestCandidate.disabledReason}</span>
                      )}
                    </span>
                  </label>
                </fieldset>
              )}
              {sheetsPreview && (
                <div
                  data-testid="sheets-digest-v2-preview"
                  className="p-3.5 rounded-xl bg-emerald-50/70 border border-emerald-200 text-xs text-[#1a0e08] v3-space-y-1.5"
                >
                  <p className="font-semibold text-emerald-950">Chi tiết phạm vi tự gửi Google Sheets:</p>
                  <p>
                    <span className="font-semibold">Nguồn dữ liệu:</span> {sheetsPreview.sourceConnectionLabel} · Chủ sở hữu/Tài khoản: {sheetsPreview.sourceOwnerLabel}
                  </p>
                  <p>
                    <span className="font-semibold">Bảng tính &amp; vùng đọc:</span> {sheetsPreview.spreadsheetTitle} ({sheetsPreview.sheetName ? `${sheetsPreview.sheetName} · ` : ''}{sheetsPreview.requestedRangeLabel})
                  </p>
                  <p>
                    <span className="font-semibold">Kênh nhận &amp; tài khoản gửi:</span> {sheetsPreview.destinationConnectionLabel} → {sheetsPreview.destinationTargetLabel}
                  </p>
                  {sheetsPreview.crossBoundaryWarning && (
                    <div
                      data-testid="sheets-digest-cross-boundary-warning"
                      role="note"
                      className="mt-2 p-2.5 rounded-lg bg-amber-50 border border-amber-300 text-amber-900 font-medium"
                    >
                      {sheetsPreview.crossBoundaryWarning}
                    </div>
                  )}
                  <div className="pt-1.5 border-t border-emerald-200/80 v3-space-y-1">
                    <label className="flex items-start gap-2 cursor-pointer text-xs text-[#1a0e08]">
                      <input
                        data-testid="checkbox-sheets-include-ai-summary"
                        type="checkbox"
                        checked={includeAiSummary}
                        onChange={(e) => setIncludeAiSummary(e.target.checked)}
                        className="mt-0.5 rounded border-emerald-400 text-[#FF5701] focus:ring-[#FF5701]"
                      />
                      <span>
                        <span className="font-semibold">Tóm tắt bằng AI bên thứ ba:</span>{' '}
                        {includeAiSummary
                          ? 'Gửi tiêu đề cột và tối đa 20 dòng cuối mỗi lượt chạy qua hệ thống AI lập kế hoạch để viết đoạn nhận xét.'
                          : 'Chỉ thống kê số liệu thuần — tính KPI hoàn toàn trên máy chủ Planora, không gửi dữ liệu ô bảng tính tới mô hình AI bên thứ ba.'}
                      </span>
                    </label>
                  </div>
                </div>
              )}
              {!sheetsPreview && isSheetsCandidate && (approvalMode === 'auto_digest' || isReauthorize) && (
                <div className="p-3 rounded-xl bg-emerald-50/70 border border-emerald-200 text-xs text-[#1a0e08]">
                  <label className="flex items-start gap-2 cursor-pointer text-xs text-[#1a0e08]">
                    <input
                      data-testid="checkbox-sheets-include-ai-summary"
                      type="checkbox"
                      checked={includeAiSummary}
                      onChange={(e) => setIncludeAiSummary(e.target.checked)}
                      className="mt-0.5 rounded border-emerald-400 text-[#FF5701] focus:ring-[#FF5701]"
                    />
                    <span>
                      <span className="font-semibold">Tóm tắt bằng AI bên thứ ba:</span>{' '}
                      {includeAiSummary
                        ? 'Gửi tiêu đề cột và tối đa 20 dòng cuối mỗi lượt chạy qua hệ thống AI lập kế hoạch để viết đoạn nhận xét.'
                        : 'Chỉ thống kê số liệu thuần — tính KPI hoàn toàn trên máy chủ Planora, không gửi dữ liệu ô bảng tính tới mô hình AI bên thứ ba.'}
                    </span>
                  </label>
                </div>
              )}
              <p className="text-sm text-[#51463E] leading-relaxed">
                {approvalMode === 'auto_digest'
                  ? 'Tới giờ, Planora tự đọc bảng tính đã khóa và gửi báo cáo tới kênh đích đã khóa mà không ghi thêm dữ liệu.'
                  : 'Tới giờ, Planora lập kế hoạch mới và chờ bạn duyệt. Chưa có gì được ghi lên công cụ nào.'}
              </p>
            </>
          )}
        </>}
        {!canConfirm && !ineligibleReason && <p role="status" className="text-sm text-[#51463E]">Lịch Jira cần một bản tin tự gửi tới Slack hoặc Telegram.</p>}
        <div className="flex flex-wrap gap-2"><button type="button" disabled={busy || refreshing || !canConfirm || genericConfirmLocked} className={primaryScheduleButton} onClick={() => void confirm()}>{(isGenericDigestCandidate || isGithubCandidate || isTrelloCandidate || jiraDigestOnly) && !manage && approvalMode === 'auto_digest' ? 'Xác nhận và bật tự gửi' : 'Xác nhận'}</button>{isGenericDigestCandidate && genericPreviewDrifted && !conflictLocked && genericHashConsistent && genericConfig && (<button type="button" className={scheduleButton} onClick={() => { setReviewedHash(genericConfigHash); setDraftIncludeAiSummary(genericConfig.includeAiSummary); setDraftFocus(genericConfig.focus ?? ''); setIncludeAiSummary(genericConfig.includeAiSummary); setError(''); }}>Tôi đã xem bản xem trước mới</button>)}<button type="button" disabled={busy || refreshing} className={scheduleButton} onClick={() => { try { if (proposal?.request) sessionStorage.setItem('ati_prefill_prompt', proposal.request); } catch { /* ignore */ } onEdit(); }}>Sửa</button><button type="button" disabled={busy || refreshing} className={scheduleButton} onClick={() => setIgnored(true)}>Bỏ qua</button></div>
      </>}
      {alertMessage && <p role="alert" className="text-sm text-red-700 [overflow-wrap:anywhere]">{alertMessage}</p>}
      </div>
    </div>
  </section>;
}
