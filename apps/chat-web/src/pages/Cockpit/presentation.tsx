import { getServiceDefinition, sanitizeExternalReceiptLocation, type GenericConnectionBinding, type PinnedStepPolicy } from '@wap/tool-schemas';
import { toolDefinition } from '../../services/tool-definitions';
import assets from '../../assets/cockpit-services.json';
import type { ActivePlan, PlanStep, ServiceInfo, StepState } from '../../types';
import type { ExecutionStepInfo } from '../../components/ExecutionProgress';

interface Palette { icon:string; name:string; logo?:string; badge?:string; previewBadge?:string; receiptHover?:string }
interface Operation { action:string; done:string; receipt:string; kind:string; link:string; sideEffect?:'read'|'write'; titleField?:string; titlePrefix?:string; previewStyle?:string }
const palettes:Record<string,Palette>=Object.fromEntries(Object.entries(assets.services).map(([id,value])=>[id,{...value.suggestion,...value}]));
const operations:Record<string,Operation>=assets.operations;
export function serviceRecoveryLink(id:string):{url:string;argument:string;query:string}|undefined {return (assets.services as Record<string,{recoveryLink?:{url:string;argument:string;query:string}}>)[id]?.recoveryLink;}
const FRIENDLY_SERVICE_NAMES: Record<string, string> = (assets as { serviceNames?: Record<string, string> }).serviceNames ?? {};

const FRIENDLY_FIELD_LABELS: Record<string, string> = {
  htmlLink: 'Đường dẫn sự kiện',
  shortUrl: 'Đường dẫn thẻ Trello',
  url: 'Đường dẫn kết quả',
  permalink: 'Đường dẫn tin nhắn Slack',
  webViewLink: 'Đường dẫn xem trực tuyến',
  updatedRange: 'Vùng dữ liệu đã cập nhật',
  spreadsheetUrl: 'Đường dẫn trang tính',
  spreadsheetId: 'Trang tính đích',
  cardId: 'Thẻ Trello',
  id: 'Mã mục vừa tạo',
  issueKey: 'Mã công việc Jira',
  key: 'Mã công việc',
  messageId: 'Mã tin nhắn',
  threadId: 'Chuỗi hội thoại email',
  eventId: 'Sự kiện Lịch',
  subject: 'Tiêu đề email',
  title: 'Tiêu đề',
  name: 'Tên mục',
  summary: 'Tóm tắt nội dung',
  text: 'Nội dung',
  body: 'Nội dung',
  items: 'Danh sách kết quả',
  rows: 'Dữ liệu bảng tính',
  cards: 'Danh sách thẻ',
  messages: 'Danh sách email',
  events: 'Danh sách lịch hẹn',
  issues: 'Danh sách công việc',
  start: 'Thời gian bắt đầu',
  end: 'Thời gian kết thúc',
  due: 'Hạn hoàn thành',
  dueDate: 'Hạn hoàn thành',
  channel: 'Kênh nhận tin',
  to: 'Người nhận',
  from: 'Người gửi',
};

export function friendlyFieldLabel(field: string): string {
  const trimmed = field.trim();
  if (!trimmed) return 'Dữ liệu kết quả';
  const direct = FRIENDLY_FIELD_LABELS[trimmed] ?? FRIENDLY_FIELD_LABELS[trimmed.toLowerCase()];
  if (direct) return direct;
  const lastSegment = trimmed.split('.').pop()?.replace(/\[\d*\]/g, '') ?? trimmed;
  if (FRIENDLY_FIELD_LABELS[lastSegment]) return FRIENDLY_FIELD_LABELS[lastSegment];
  return lastSegment.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
}

export const SECRET_ARG_KEY_RE =
  /(?:secret|token|password|passwd|pwd|api[_-]?key|private[_-]?key|authorization|auth[_-]?header|credential)/i;

const URL_STRING_IN_TEXT_RE = /\b(?:https?|ftp|wss?):\/\/[^\s"'`<>]+/gi;

function sanitizeTechPreviewString(value: string): string {
  const trimmed = value.trim();
  if (/^(?:https?|ftp|wss?):\/\/\S+$/i.test(trimmed)) {
    return sanitizeReceiptLocationUrl(trimmed) ?? '[redacted]';
  }
  return value.replace(
    URL_STRING_IN_TEXT_RE,
    (match) => sanitizeReceiptLocationUrl(match) ?? '[redacted]',
  );
}

/**
 * Recursively redacts secret-named keys and sanitizes URLs before rendering technical JSON previews.
 */
export function sanitizeTechPreviewValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeTechPreviewValue);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_ARG_KEY_RE.test(key)) continue;
      if (
        (key === 'endpointUrl' || key === 'baseUrl' || key === 'endpointOrigin' || key === 'targetUrl') &&
        typeof item === 'string'
      ) {
        out[key] = redactExternalTargetUrl(item) ?? '[redacted]';
        continue;
      }
      if (
        typeof item === 'string' &&
        (key === 'url' || (/(?:Url|Uri|Href|_url|_uri|_href)$/.test(key) && item.trim().length > 0))
      ) {
        out[key] = sanitizeReceiptLocationUrl(item) ?? '[redacted]';
        continue;
      }
      out[key] = sanitizeTechPreviewValue(item);
    }
    return out;
  }
  if (typeof value === 'string') {
    return sanitizeTechPreviewString(value);
  }
  return value;
}

export function isExternalTool(tool: string): boolean {
  return tool.startsWith('ext.');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isAcceptedAsyncStepError(
  error?: unknown,
  errorCode?: string,
  errorDetails?: Record<string, unknown>,
): boolean {
  if (errorCode === 'ACCEPTED_ASYNC') return true;
  if (errorDetails?.code === 'ACCEPTED_ASYNC' || errorDetails?.deliveryState === 'accepted_async') {
    return true;
  }
  if (!isPlainRecord(error)) return false;
  if (error.code === 'ACCEPTED_ASYNC' || error.deliveryState === 'accepted_async') {
    return true;
  }
  if (isPlainRecord(error.details)) {
    return error.details.code === 'ACCEPTED_ASYNC' || error.details.deliveryState === 'accepted_async';
  }
  return false;
}

export function sanitizeReceiptLocationUrl(raw?: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  return sanitizeExternalReceiptLocation(raw);
}

export function extractAcceptedAsyncReceipt(
  error?: unknown,
  errorCode?: string,
  errorDetails?: Record<string, unknown>,
): { isAcceptedAsync: boolean; location?: string; retryAfter?: string } {
  if (!isAcceptedAsyncStepError(error, errorCode, errorDetails)) {
    return { isAcceptedAsync: false };
  }
  const errObj = isPlainRecord(error) ? error : undefined;
  const nestedDetails = errObj && isPlainRecord(errObj.details) ? errObj.details : undefined;
  const mergedDetails: Record<string, unknown> = {
    ...(errObj ?? {}),
    ...(nestedDetails ?? {}),
    ...(errorDetails ?? {}),
  };
  const location = sanitizeReceiptLocationUrl(mergedDetails.location);
  const rawRetryAfter = mergedDetails.retryAfter;
  const rawRetryAfterSec = mergedDetails.retryAfterSec;
  const retryAfter =
    typeof rawRetryAfter === 'string' && rawRetryAfter.trim().length > 0
      ? rawRetryAfter.trim()
      : typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) && rawRetryAfter >= 0
        ? String(rawRetryAfter)
        : typeof rawRetryAfterSec === 'number' && Number.isFinite(rawRetryAfterSec) && rawRetryAfterSec >= 0
          ? `${rawRetryAfterSec} giây`
          : undefined;
  return {
    isAcceptedAsync: true,
    ...(location ? { location } : {}),
    ...(retryAfter ? { retryAfter } : {}),
  };
}

export function redactExternalTargetUrl(raw?: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!parsed.origin || parsed.origin === 'null') return undefined;
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.origin}${pathname}`;
  } catch {
    return undefined;
  }
}

export function findExternalBindingForStep(
  step: PlanStep,
  plan?: { connections?: ActivePlan['connections'] } | null,
): GenericConnectionBinding | undefined {
  const bindings = plan?.connections?.bindings;
  if (!bindings || !isPlainRecord(bindings)) return undefined;
  const stepPolicy = plan?.connections?.stepPolicies?.[step.id];
  if (stepPolicy?.bindingKey && Object.hasOwn(bindings, stepPolicy.bindingKey)) {
    return bindings[stepPolicy.bindingKey];
  }
  const slug = step.tool.startsWith('ext.') ? step.tool.split('.')[1] : undefined;
  for (const binding of Object.values(bindings)) {
    if (!binding || typeof binding !== 'object') continue;
    if (binding.definitionHashes && Object.hasOwn(binding.definitionHashes, step.tool)) {
      return binding;
    }
    if (slug && isPlainRecord(binding.metadata) && binding.metadata.slug === slug) {
      return binding;
    }
  }
  return undefined;
}

export function externalTargetSummary(
  step: PlanStep,
  plan?: { connections?: ActivePlan['connections'] } | null,
  resourceLabels?: Record<string, string>,
): string {
  if (!isExternalTool(step.tool)) return '';
  const parts = step.tool.split('.');
  const slug = parts[1] ?? '';
  const toolKey = parts.slice(2).join('.') || step.tool;
  const binding = findExternalBindingForStep(step, plan);
  const meta = binding && isPlainRecord(binding.metadata) ? binding.metadata : undefined;
  const driverType = typeof meta?.driverType === 'string' ? meta.driverType : undefined;
  const driverLabel =
    driverType === 'mcp_http'
      ? 'MCP'
      : driverType === 'openapi_rest'
        ? 'REST'
        : meta?.endpointUrl
          ? 'MCP'
          : meta?.baseUrl
            ? 'REST'
            : undefined;
  const safeTarget =
    redactExternalTargetUrl(meta?.targetUrl) ??
    redactExternalTargetUrl(meta?.endpointUrl) ??
    redactExternalTargetUrl(meta?.baseUrl) ??
    redactExternalTargetUrl(binding?.endpointOrigin) ??
    redactExternalTargetUrl(meta?.endpointOrigin);
  const displayName =
    typeof meta?.displayName === 'string' && meta.displayName.trim().length > 0
      ? meta.displayName.trim()
      : slug && resourceLabels?.[`ext.${slug}`]
        ? resourceLabels[`ext.${slug}`]
        : undefined;

  if (driverLabel && safeTarget) {
    return `${driverLabel} ${safeTarget} · ${toolKey}`;
  }
  if (safeTarget) {
    return `${safeTarget} · ${toolKey}`;
  }
  if (displayName) {
    return `${displayName} · ${toolKey}`;
  }
  return slug ? `ext.${slug} · ${toolKey}` : step.tool;
}

export const serviceId = (tool: string): string => {
  const defined = toolDefinition(tool)?.service;
  if (defined) return defined;
  if (tool.startsWith('ext.')) {
    const segments = tool.split('.');
    if (segments.length >= 3 && segments[1]) {
      return `${segments[0]}.${segments[1]}`;
    }
  }
  return tool.split('.')[0];
};
export const serviceName = (
  id: string,
  services: ServiceInfo[] = [],
  bindings?: Record<string, GenericConnectionBinding>,
) => {
  const resolved = services.find((service) => service.id === id)?.name;
  if (resolved && resolved !== id && resolved !== 'MyCalendar' && resolved !== 'MySheets') return resolved;
  if (id.startsWith('ext.') && bindings) {
    const slug = id.slice(4);
    for (const binding of Object.values(bindings)) {
      if (
        binding &&
        isPlainRecord(binding.metadata) &&
        binding.metadata.slug === slug &&
        typeof binding.metadata.displayName === 'string' &&
        binding.metadata.displayName.trim().length > 0
      ) {
        return binding.metadata.displayName.trim();
      }
    }
  }
  return FRIENDLY_SERVICE_NAMES[id] ?? getServiceDefinition(id)?.name ?? resolved ?? id;
};
export function servicePalette(id:string) { const palette=palettes[id] ?? {icon:'bg-neutral-100 border-neutral-200',name:'text-neutral-800'}; return {...palette,badge:palette.badge ?? `${palette.icon.split(' ').filter(cls=>cls.startsWith('bg-')).join(' ')} ${palette.name}`,receiptHover:palette.receiptHover ?? 'hover:border-neutral-300'}; }
export function operation(tool: string, stepPolicy?: PinnedStepPolicy): Operation {
  if (tool === 'myslack.chat_postMessage') return { action: 'Gửi tin', done: 'Đã gửi', receipt: 'Đã gửi trên Slack', kind: 'Tin nhắn', link: 'Mở Slack', sideEffect: 'write' };
  if (operations[tool]) return operations[tool];
  if (isExternalTool(tool)) {
    const sideEffect: 'read' | 'write' =
      (stepPolicy?.sideEffect ?? toolDefinition(tool)?.sideEffect) === 'read' ? 'read' : 'write';
    return sideEffect === 'read'
      ? { action: 'Tra cứu dữ liệu', done: 'Đã tra cứu', receipt: 'Đã tra cứu', kind: 'Dữ liệu', link: 'Mở kết quả', sideEffect: 'read' }
      : { action: 'Ghi dữ liệu', done: 'Đã thực thi', receipt: 'Đã hoàn thành', kind: 'Ghi dữ liệu', link: 'Mở kết quả', sideEffect: 'write' };
  }
  const verb = tool.split('.')[1] ?? '';
  const isRead = toolDefinition(tool)?.sideEffect === 'read' || /^(search|find|list|get|read|query|fetch)(_|$)/i.test(verb);
  const action = isRead ? 'Tra cứu dữ liệu' : /^create/.test(verb) ? 'Tạo mới' : /^(send|post)/.test(verb) ? 'Gửi tin' : 'Cập nhật';
  return { action, done: isRead ? 'Đã tra cứu' : action === 'Tạo mới' ? 'Đã tạo' : action === 'Gửi tin' ? 'Đã gửi' : 'Đã cập nhật', receipt: isRead ? 'Đã tra cứu' : 'Đã hoàn thành', kind: isRead ? 'Dữ liệu' : action, link: 'Mở kết quả', sideEffect: isRead ? 'read' : 'write' };
}
export const statusLabel=(status:StepState)=>({pending:'Chờ',running:'Đang chạy',succeeded:'Hoàn thành',failed:'Lỗi đã biết',paused:'Tạm dừng',skipped:'Đã bỏ qua',unknown:'Chưa rõ kết quả'})[status];
export function formatDuration(milliseconds:number):string {
  if(milliseconds<100) return '< 0,1 giây';
  return `${(milliseconds/1000).toLocaleString('vi-VN',{minimumFractionDigits:1,maximumFractionDigits:1})} giây`;
}
export function resultObject(output:unknown):Record<string,unknown>|null {
  if(typeof output==='string') {try {output=JSON.parse(output);}catch {return null;}}
  return output && typeof output==='object' && !Array.isArray(output) ? output as Record<string,unknown> : null;
}
export function outcomeURL(step:ExecutionStepInfo):string|undefined {
  if(step.status!=='succeeded') return;
  const output=resultObject(step.output);
  for(const field of ['url','html_url','webUrl','permalink']) {
    const value=output?.[field]; if(typeof value!=='string') continue;
    try {const url=new URL(value); if(url.protocol==='https:' && !url.username && !url.password) return value;}catch { /* Untrusted output is kept only in technical details. */ }
  }
}
export function outcomeMeetURL(step:ExecutionStepInfo):string|undefined {
  if(step.status!=='succeeded') return;
  const output=resultObject(step.output);
  const value=output?.meetLink;
  if(typeof value!=='string') return;
  try {
    const url=new URL(value);
    if(url.protocol==='https:' && !url.username && !url.password) return value;
  } catch { /* Untrusted output is kept only in technical details. */ }
}
export function resultTitle(step:ExecutionStepInfo, stepPolicy?: PinnedStepPolicy):string {
  if(step.status!=='succeeded') return step.description;
  const op=operation(step.tool, stepPolicy), output=resultObject(step.output), value=op.titleField && output?.[op.titleField];
  return typeof value==='string' || typeof value==='number' ? `${op.titlePrefix ?? ''}${value}` : step.description;
}
export function OutcomeLink({step,className,stepPolicy}:{step:ExecutionStepInfo;className:string;stepPolicy?: PinnedStepPolicy}) {
  const url=outcomeURL(step); return url ? <a href={url} target="_blank" rel="noopener noreferrer" className={className}>{operation(step.tool, stepPolicy).link}</a> : null;
}

export interface MultiServicePlaybook { id:string; title:string; services:string[]; prompt:string }
export const multiServicePlaybooks:MultiServicePlaybook[]=(assets as {playbooks?:MultiServicePlaybook[]}).playbooks ?? [];

export interface ReceiptReference { from:string; to:string; field:string }
/** Only explicit executor reference constructs create a data edge; dependsOn is merely ordering. */
export function receiptReferences(steps:PlanStep[]):ReceiptReference[] {
  const edges:ReceiptReference[]=[];
  for(let index=0;index<steps.length;index++) {
    const step=steps[index], earlier=new Set(steps.slice(0,index).map(row=>row.id));
    const add=(path:string)=>{const match=path.match(/^([^\.]+)\.output\.(.+)$/);if(match && earlier.has(match[1]) && !edges.some(edge=>edge.from===match[1] && edge.to===step.id && edge.field===match[2])) edges.push({from:match[1],to:step.id,field:match[2]});};
    const visit=(value:unknown):void=>{
      if(Array.isArray(value)){value.forEach(visit);return;}
      if(!value || typeof value!=='object')return;
      const record=value as Record<string,unknown>;
      if(typeof record.$ref==='string') add(record.$ref);
      if(typeof record.$template==='string') for(const match of record.$template.matchAll(/\$\{([^}]+)\}/g)) add(match[1].trim());
      Object.entries(record).filter(([key])=>key!=='$ref' && key!=='$template').forEach(([,child])=>visit(child));
    };
    visit(step.args);
  }
  return edges;
}

export interface StepDataFlowBadge { fromStepId:string; fromIndex:number; toStepId:string; toIndex:number; field:string }
export function planStepDataFlows(steps:PlanStep[]):StepDataFlowBadge[] {
  const indexById=new Map(steps.map((s,i)=>[s.id,i+1]));
  const rawEdges=receiptReferences(steps);
  return rawEdges.map(edge=>({
    fromStepId:edge.from,
    fromIndex:indexById.get(edge.from) ?? 1,
    toStepId:edge.to,
    toIndex:indexById.get(edge.to) ?? 2,
    field:edge.field,
  }));
}
