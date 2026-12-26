import {
  SERVICE_REGISTRY,
  computeExternalReportAuthorityHash,
  isPlainObject,
  isValidExternalReportAuthorityBinding,
  requiresReportEvidence,
  requestsOpenJiraIssues,
  reportLiteralBodies,
  reportOutputTargets,
  isWorkItemWriteStep,
  workItemContentArgument,
  workItemTitleArgument,
  resolveWorkItemReportClarification,
  WORK_ITEM_REPORT_CLARIFICATION_QUESTION,
  WORK_ITEM_REPORT_CLARIFICATION_OPTIONS,
  WORK_ITEM_REPORT_MEMORY_KEY,
  REPORT_SOURCE_TOOLS,
  type DeferredExternalReportTarget,
  type ExternalConnectorRoutingEntry,
  type ExternalReportAuthorityBinding,
  type WorkItemReportClarificationState,
  type WorkItemReportChoice,
  type ToolDefinition,
  type PlannerResponse,
  type PlanStep,
  type PluginRoutingMetadata,
  type ServiceDefinition,
  type GatherRule,
  type AnswerLookup,
  type ReportKind,
} from '@wap/tool-schemas';
import type { LLMProvider, ChatMessage, PlanningPhaseMetrics } from './types.js';
import { WorkingMemory } from './working-memory.js';
import {
  routeIntent,
  routeIntentDetailed,
  unavailableServiceReason,
  type DetailedRoutedIntent,
  type RouteIntentOptions,
  type RoutedIntent,
} from './router.js';
import {
  findUngrounded,
  validatePlan,
  validateAnswer,
  type ValidationFailure,
  type ValidationResult,
} from './validator.js';
import { selectToolGroups } from './tool-group-selector.js';
import { validateSchedule } from './schedule-validator.js';
import { buildSystemPrompt } from './prompts/system-prompt.js';
import {
  TurnProvenanceTracker,
  attachDeferredExternalReportTarget,
  attachPlanApprovalRequiredStepIds,
  attachTurnProvenance,
  canAutoRead,
  collectInitialTurnSources,
  findUnresolvedExternalApprovalRefs,
  isExternalToolName,
  requiredApprovals,
  type ProvenanceTaggedMessage,
  type SourceKind,
} from './provenance.js';
import {
  MAX_DIRECTORY_CALLS, MAX_DIRECTORY_PARENTS, MAX_RESULTS_PER_CALL, formatSearchResults, groundingMemory, parseSearchRequest, prepareSearchCall, recordObserved, recordThreadLabels, providerMemory, sanitizeEntities, searchEntities,
  type SearchOutcome,
} from './search.js';
import { extractWorkspaceRecipients } from './recipients.js';
import { ReportArtifactStore } from './reports/artifacts.js';
import {
  githubIssueAgingDays,
  renderExternalReport,
  renderGithubPrsReport,
  renderGithubIssueAgingReport,
  renderGithubIssueListReport,
  renderJiraProgressReport,
  renderSheetSummaryReport,
  requestedReportPrefix,
  type SheetSummaryData,
  type RenderedReport,
} from './reports/renderers.js';

export interface AIPlannerOptions {
  provider: LLMProvider;
  toolCatalog: ToolDefinition[];
  gatherSearch?: (request: GatherSearchRequest) => Promise<unknown>;
  serviceRegistry?: ServiceDefinition[];
  reportEvidenceStore?: ReportArtifactStore;
  /**
   * Reject plans whose resource IDs were not looked up, typed by the user or
   * produced by an earlier step. Only canned providers that never read
   * working memory (sandbox fixtures) should disable this.
   */
  requireGroundedResources?: boolean;
  readAnswers?: boolean;
  /** Clock used to resolve relative dates such as "thứ 6"; defaults to the system clock. */
  now?: () => Date;
  /** IANA time zone users plan in; defaults to Asia/Ho_Chi_Minh. */
  timeZone?: string;
  /**
   * How names become IDs. 'regex' (default) resolves names with the registry's
   * gather rules before the model runs. 'llm' lets the model call the read-only
   * search tools itself through `gatherSearch`, in a bounded loop.
   */
  searchMode?: 'regex' | 'llm';
  /** Model-driven search rounds allowed per turn (default 4). */
  maxSearchRounds?: number;
  /** In 'llm' mode, list the workspace before the first model call (default true). */
  prefetchDirectory?: boolean;
  /** Time allowed for that listing before planning continues without the rest (default 2500 ms). */
  directoryBudgetMs?: number;
  /** Scheduled workflows (SCHEDULES_ENABLED): off, the prompt is unchanged and a schedule is never accepted. */
  schedules?: boolean;
  /** Dynamic routing metadata from registered plugins. */
  pluginRouting?: readonly PluginRoutingMetadata[];
  /** Server-configured trusted replacement allowlist for routeIntent RF-5 guard. */
  trustedReplacements?: RouteIntentOptions['trustedReplacements'];
  /** Registered non-external plugin IDs used to classify plugin tool provenance generically. */
  nativePluginIds?: ReadonlySet<string>;
  /** Optional policy callback governing whether an external read tool may run during automatic Gather. */
  isExternalReadAllowed?: (tool: ToolDefinition) => boolean;
  /** Tools that may return HTTP 202 Accepted and must only appear as the final step in any plan. */
  terminalOnlyTools?: ReadonlySet<string> | readonly string[];
  /** Metadata-only routing entries for approved external connectors. */
  externalConnectors?: readonly ExternalConnectorRoutingEntry[];
  /** Resolves live credential-pinned authority metadata for an external report source tool. */
  resolveExternalReportAuthority?: (
    tool: string,
    actor?: ProcessMessageInput['actor'],
  ) => Promise<ExternalReportAuthorityBinding | undefined>;
}

export interface GatherSearchRequest {
  tool: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  /** Who is planning; forwarded untouched so personal/workspace connections use the caller's own adapter. */
  actor?: {
    userId: string;
    workspaceId?: string | null;
    workspaceMode?: 'legacy' | 'personal' | 'organization';
    rawWorkspaceMode?: 'legacy' | 'personal' | 'organization';
  };
  /** Server-computed turn provenance passed to egress checks. */
  provenance?: ReadonlySet<SourceKind> | ReadonlyArray<SourceKind>;
}

export interface GatherEvent {
  tool: string;
  status: 'started' | 'completed';
  output?: unknown;
}

export interface ProcessMessageInput {
  userMessage: string;
  history?: ProvenanceTaggedMessage[];
  /** Server-persisted provenance aligned by index with `history`. */
  historyProvenance?: ReadonlyArray<ReadonlyArray<SourceKind> | ReadonlySet<SourceKind> | undefined | null>;
  /** Extra server-known initial sources for this turn. */
  initialSources?: Iterable<SourceKind>;
  /** Receives the final monotonic server-computed provenance set for this turn. */
  onTurnProvenance?: (sources: ReadonlySet<SourceKind>) => void;
  /** Optional per-turn policy callback governing whether an external read tool may run during automatic Gather. */
  isExternalReadAllowed?: (tool: ToolDefinition) => boolean;
  /** Tools that may return HTTP 202 Accepted and must only appear as the final step in any plan. */
  terminalOnlyTools?: ReadonlySet<string> | readonly string[];
  /** Metadata-only routing entries for approved external connectors for this turn. */
  externalConnectors?: readonly ExternalConnectorRoutingEntry[];
  /** Resolves live credential-pinned authority metadata for an external report source tool. */
  resolveExternalReportAuthority?: (
    tool: string,
    actor?: ProcessMessageInput['actor'],
  ) => Promise<ExternalReportAuthorityBinding | undefined>;
  memory: WorkingMemory;
  signal?: AbortSignal;
  onGatherEvent?: (event: GatherEvent) => void;
  /** Optional diagnostics, independent of product/SSE events. */
  onTiming?: (metrics: PlanningPhaseMetrics) => void;
  /** Internal turn clock forwarded through all phases. */
  timingStarted?: number;
  /** The signed-in caller. The planner never reads it; it only passes it to `gatherSearch`. */
  actor?: {
    userId: string;
    workspaceId?: string | null;
    workspaceMode?: 'legacy' | 'personal' | 'organization';
    rawWorkspaceMode?: 'legacy' | 'personal' | 'organization';
  };
  /** The conversation's schedule: its services join the routed ones, and only update, pause, resume or cancel are accepted. */
  schedule?: { services: string[] };
  /** Planning a run of a schedule: the prompt is the one of schedules off and a schedule is refused. */
  scheduledRun?: boolean;
}

interface GatherCandidate { id: string; name: string; [key: string]: unknown }
interface PendingGather { key: string; query: string; candidates: GatherCandidate[] }
interface GatherRequest { key: string; query: string; rule: GatherRule }

/**
 * The first message naming a resource wins, so a clarification reply can name resources the original request left out.
 * A registered service's id or name is never a resource name: "kênh Slack" or "bảng Trello" names where the
 * resource lives, so that match is skipped and the next one in the message is tried.
 */
function entityNames(messages: string[], rules: GatherRule[], serviceNames: Set<string>): Array<GatherRequest & { fromMessage: number }> {
  return rules.flatMap((rule) => {
    const pattern = new RegExp(rule.pattern.source, rule.pattern.flags.replace(/[gy]/g, '') + 'g');
    for (const [fromMessage, message] of messages.entries()) {
      for (const match of message.matchAll(pattern)) {
        const query = match[1]?.trim();
        if (query && !serviceNames.has(query.toLocaleLowerCase())) return [{ key: rule.entityKey, query, rule, fromMessage }];
      }
    }
    return [];
  });
}

function asCandidates(value: unknown, nameField?: string): GatherCandidate[] {
  if (!Array.isArray(value)) throw new Error('Gather search must return an array');
  return value.map((item) => {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') {
      throw new Error('Gather search returned an item without an ID');
    }
    const name = (nameField ? item[nameField] : undefined) ?? item.name ?? item.fullName;
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error('Gather search returned an item without a name');
    }
    return { ...item, name } as GatherCandidate;
  });
}

// A request that names an unconfigured service is refused, never rerouted to another service.
export function unroutable(unavailable: RoutedIntent['unavailable']): PlannerResponse {
  return { kind: 'refusal',
    reason: unavailable.length > 0 ? unavailableServiceReason(unavailable) : 'Dịch vụ được yêu cầu chưa khả dụng hoặc chưa được cấp quyền trong kết nối này.',
    suggestion: 'Hãy kết nối dịch vụ và cấp phạm vi tài nguyên được phép trước khi lập kế hoạch.',
    ...(unavailable.length > 0 ? { unavailableServices: unavailable, refusalCause: 'service_unavailable' as const } : {}) };
}

function answerLookup(outcome: SearchOutcome): AnswerLookup {
  const links = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (key === 'url' && typeof child === 'string' && child.startsWith('https://') && links.size < 5) links.add(child);
        else if (typeof child === 'object') visit(child);
      }
    }
  };
  visit(outcome.result);
  return { tool: outcome.tool, ...(typeof outcome.args.query === 'string' ? { query: outcome.args.query } : {}),
    resultCount: Array.isArray(outcome.result) ? outcome.result.length : 1, links: [...links] };
}

function asksForPullRequests(texts: string[]): boolean {
  return /pull request|\bprs?\b/iu.test(texts.join('\n'));
}

function asksForCalendarEvents(texts: string[]): boolean {
  return /sự kiện|su kien/iu.test(texts.join('\n'));
}

function readOnlyQuestion(): PlannerResponse {
  return { kind: 'clarification', question: 'Bạn muốn làm gì với dữ liệu này, chẳng hạn gửi thông báo, ghi vào bảng tính hoặc tạo công việc?',
    context: 'Kế hoạch cần ít nhất một hành động ghi. Hãy chọn hành động trên dịch vụ đã kết nối.', reason: 'read_only' };
}

function calendarRecapQuestion(): PlannerResponse {
  return {
    kind: 'clarification',
    question: 'Bạn muốn gửi nội dung tóm tắt nào?',
    context: 'Cần có nội dung tin nhắn cụ thể để hiển thị trong bản xem trước.',
  };
}

function isClarificationAssistantMessage(content: unknown): boolean {
  if (!content) return false;
  if (typeof content === 'object') {
    const obj = content as Record<string, unknown>;
    if (obj.kind === 'clarification') return true;
    if (obj.kind === 'plan' || Array.isArray(obj.steps) || obj.kind === 'answer' || obj.kind === 'refusal' || obj.kind === 'schedule_proposal') {
      return false;
    }
  }
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          if (parsed.kind === 'clarification') return true;
          if (parsed.kind === 'plan' || Array.isArray(parsed.steps) || parsed.kind === 'answer' || parsed.kind === 'refusal' || parsed.kind === 'schedule_proposal') {
            return false;
          }
        }
      } catch {
        // Not valid JSON
      }
    }
    if (trimmed.startsWith('Previous answer.') || trimmed.includes('<previous_answer>')) {
      return false;
    }
  }
  return true;
}

export function relevantGroundingUserTexts(history: ChatMessage[] = [], currentMessage: string): string[] {
  const texts: string[] = [currentMessage];
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (!msg) continue;
    if (msg.role === 'assistant') {
      if (!isClarificationAssistantMessage(msg.content)) {
        break;
      }
      continue;
    }
    if (msg.role === 'user') {
      texts.unshift(msg.content);
    }
  }
  return texts;
}

function withJiraOpenFilter(tool: string, args: Record<string, unknown>, openJiraIssues: boolean) {
  const projectList = args.query === undefined || (typeof args.query === 'string' && !args.query.trim());
  if (openJiraIssues && tool === 'myjira.search_issues' && projectList &&
      args.openOnly === undefined && args.status === undefined) {
    return { ...args, openOnly: true };
  }
  return args;
}

function sanitizeHistoryMessageForProvider(message: ProvenanceTaggedMessage): ChatMessage {
  const {
    provenance: _p,
    __provenance: _ip,
    sourceKinds: _sk,
    memoryProvenance: _mp,
    ...rest
  } = message as ProvenanceTaggedMessage & Record<string, unknown>;
  return rest as ChatMessage;
}

function mentionsRoutingToken(text: string, token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu').test(text);
}

function externalToolSlug(tool: Pick<ToolDefinition, 'name' | 'service'>): string | undefined {
  if (tool.name.startsWith('ext.')) {
    const slug = tool.name.split('.')[1]?.trim().toLowerCase();
    if (slug) return slug;
  }
  if (tool.service.startsWith('ext.')) {
    const slug = tool.service.slice('ext.'.length).trim().toLowerCase();
    if (slug) return slug;
  }
  return undefined;
}

function matchExternalToolsForTurn(
  texts: readonly string[],
  externalTools: readonly ToolDefinition[],
  externalConnectors?: readonly ExternalConnectorRoutingEntry[],
): ToolDefinition[] {
  if (externalTools.length === 0) return [];
  const combined = texts.join('\n');
  if (!combined.trim()) return [];

  const matchedSlugs = new Set<string>();

  for (const match of combined.matchAll(/(?<![\p{L}\p{N}_])ext\.([a-z0-9_-]+)/giu)) {
    const slug = match[1]?.trim().toLowerCase();
    if (slug) matchedSlugs.add(slug);
  }

  if (externalConnectors) {
    for (const entry of externalConnectors) {
      if (!entry || typeof entry.slug !== 'string' || !entry.slug.trim()) continue;
      const slug = entry.slug.trim().toLowerCase();
      if (matchedSlugs.has(slug)) continue;
      const candidates = [
        slug,
        ...(typeof entry.displayName === 'string' && entry.displayName.trim() ? [entry.displayName] : []),
        ...(Array.isArray(entry.keywords) ? entry.keywords : []),
      ];
      if (candidates.some((kw) => typeof kw === 'string' && kw.trim().length >= 2 && mentionsRoutingToken(combined, kw))) {
        matchedSlugs.add(slug);
      }
    }
  } else {
    // Fallback for tests that register ext.<slug>.<toolKey> without passing externalConnectors:
    // match explicit slug tokens in user texts only (never tool descriptions or WorkingMemory keys).
    for (const tool of externalTools) {
      const slug = externalToolSlug(tool);
      if (slug && slug.length >= 2 && !matchedSlugs.has(slug) && mentionsRoutingToken(combined, slug)) {
        matchedSlugs.add(slug);
      }
    }
  }

  if (matchedSlugs.size === 0) {
    return [];
  }

  return externalTools.filter((tool) => {
    const slug = externalToolSlug(tool);
    return Boolean(slug && matchedSlugs.has(slug));
  });
}

function filterHelperSnapshot(rawState: Record<string, any>, activeServices: ReadonlySet<string>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(rawState)) {
    if (k.endsWith('_account')) {
      const svc = k.slice(0, -'_account'.length);
      if (!activeServices.has(svc)) continue;
    }
    if (k === 'workflow_resource_defaults' && v && typeof v === 'object' && !Array.isArray(v)) {
      const filteredDefaults: Record<string, unknown> = {};
      for (const [svcKey, svcVal] of Object.entries(v as Record<string, unknown>)) {
        if (activeServices.has(svcKey)) {
          filteredDefaults[svcKey] = svcVal;
        }
      }
      if (Object.keys(filteredDefaults).length === 0) continue;
      out[k] = filteredDefaults;
      continue;
    }
    out[k] = v;
  }
  return out;
}

function scopeWorkingMemoryForTurn(memory: WorkingMemory, activeServices: ReadonlySet<string>): WorkingMemory {
  const scoped = new WorkingMemory();
  const cleanState = filterHelperSnapshot(memory.toCleanJSON(), activeServices);
  scoped.fromJSON(structuredClone(cleanState), { memoryProvenance: memory.getProvenanceByKey() });
  return scoped;
}

const EXTERNAL_GATHER_BLOCKED_NOTICE =
  'EXTERNAL_GATHER_APPROVAL_REQUIRED: External connector auto-read is blocked when native or unknown sources are present in the turn. Return a plan preview (kind: "plan") for explicit user approval or ask a clarification instead of searching directly.';

class AcceptedAsyncGatherHaltError extends Error {
  constructor(message = 'External Gather operation returned HTTP 202 Accepted') {
    super(message);
    this.name = 'AcceptedAsyncGatherHaltError';
  }
}

function toTerminalToolSet(
  tools?: ReadonlySet<string> | readonly string[],
): ReadonlySet<string> | undefined {
  if (!tools) return undefined;
  const set = tools instanceof Set ? new Set<string>(tools) : new Set<string>(tools as readonly string[]);
  return set.size > 0 ? set : undefined;
}

function isAcceptedAsyncGatherOutput(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (obj.deliveryState !== 'accepted_async') {
    return false;
  }
  return obj.statusCode === undefined || obj.statusCode === 202;
}

function isAcceptedAsyncGatherError(err: unknown): boolean {
  if (err instanceof AcceptedAsyncGatherHaltError) {
    return true;
  }
  if (err === null || typeof err !== 'object' || Array.isArray(err)) {
    return false;
  }
  const obj = err as Record<string, unknown>;
  if (obj.code === 'ACCEPTED_ASYNC' || obj.deliveryState === 'accepted_async') {
    return true;
  }
  if (obj.details !== null && typeof obj.details === 'object' && !Array.isArray(obj.details)) {
    const details = obj.details as Record<string, unknown>;
    return details.code === 'ACCEPTED_ASYNC' || details.deliveryState === 'accepted_async';
  }
  return false;
}

function acceptedAsyncGatherClarification(): PlannerResponse {
  return {
    kind: 'clarification',
    question:
      'Yêu cầu tra cứu đã được dịch vụ ngoài tiếp nhận xử lý bất đồng bộ (HTTP 202 Accepted) và chưa có kết quả ngay. Hãy kiểm tra trạng thái trên dịch vụ ngoài rồi thử lại sau.',
    context:
      'ACCEPTED_ASYNC: External REST operation returned HTTP 202 Accepted; search halted without releasing partial evidence or retrying.',
  };
}

export class AIPlanner {
  private async measure<T>(phase: PlanningPhaseMetrics['phase'], input: ProcessMessageInput, work: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try { return await work(); }
    finally {
      try { input.onTiming?.({ phase, startedAtMs: started - (input.timingStarted ?? started), durationMs: performance.now() - started }); }
      catch { /* Diagnostics cannot change the planning result. */ }
    }
  }
  private provider: LLMProvider;
  private toolCatalog: ToolDefinition[];
  private gatherSearch?: (request: GatherSearchRequest) => Promise<unknown>;
  private serviceRegistry: ServiceDefinition[];
  private requireGroundedResources: boolean;
  private readAnswers: boolean;
  private now: () => Date;
  private timeZone: string;
  private searchMode: 'regex' | 'llm';
  private maxSearchRounds: number;
  private prefetchDirectory: boolean;
  private directoryBudgetMs: number;
  private schedules: boolean;
  private reportEvidenceStore: ReportArtifactStore;
  private routeOptions?: RouteIntentOptions;
  private nativePluginIds?: ReadonlySet<string>;
  private isExternalReadAllowed?: (tool: ToolDefinition) => boolean;
  private terminalOnlyTools?: ReadonlySet<string>;
  private externalConnectors?: readonly ExternalConnectorRoutingEntry[];
  private resolveExternalReportAuthority?: AIPlannerOptions['resolveExternalReportAuthority'];

  constructor(options: AIPlannerOptions) {
    this.schedules = options.schedules ?? false;
    this.searchMode = options.searchMode ?? 'regex';
    this.maxSearchRounds = options.maxSearchRounds ?? 4;
    this.prefetchDirectory = options.prefetchDirectory ?? true;
    this.directoryBudgetMs = options.directoryBudgetMs ?? 2500;
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone ?? 'Asia/Ho_Chi_Minh';
    this.provider = options.provider;
    this.toolCatalog = options.toolCatalog;
    this.gatherSearch = options.gatherSearch;
    this.serviceRegistry = options.serviceRegistry ?? SERVICE_REGISTRY;
    this.requireGroundedResources = options.requireGroundedResources ?? true;
    this.readAnswers = options.readAnswers ?? false;
    this.reportEvidenceStore = options.reportEvidenceStore ?? new ReportArtifactStore();
    this.nativePluginIds = options.nativePluginIds;
    this.isExternalReadAllowed = options.isExternalReadAllowed;
    this.terminalOnlyTools = toTerminalToolSet(options.terminalOnlyTools);
    this.externalConnectors = options.externalConnectors;
    this.resolveExternalReportAuthority = options.resolveExternalReportAuthority;
    this.routeOptions =
      options.pluginRouting || options.trustedReplacements
        ? {
            ...(options.pluginRouting ? { pluginRouting: options.pluginRouting } : {}),
            ...(options.trustedReplacements ? { trustedReplacements: options.trustedReplacements } : {}),
          }
        : undefined;
  }

  private resolveTerminalOnlyTools(input: ProcessMessageInput): ReadonlySet<string> | undefined {
    const inputSet = toTerminalToolSet(input.terminalOnlyTools);
    if (!this.terminalOnlyTools && !inputSet) {
      return undefined;
    }
    const merged = new Set<string>();
    if (this.terminalOnlyTools) {
      for (const tool of this.terminalOnlyTools) merged.add(tool);
    }
    if (inputSet) {
      for (const tool of inputSet) merged.add(tool);
    }
    return merged.size > 0 ? merged : undefined;
  }

  private async invokeGatherSearch(
    request: GatherSearchRequest,
    acceptedAsyncState?: { tripped: boolean },
  ): Promise<unknown> {
    if (acceptedAsyncState?.tripped) {
      throw new AcceptedAsyncGatherHaltError();
    }
    if (!this.gatherSearch) {
      throw new Error('Search is unavailable in this session');
    }
    try {
      const raw = await this.gatherSearch(request);
      if (isAcceptedAsyncGatherOutput(raw)) {
        if (acceptedAsyncState) acceptedAsyncState.tripped = true;
        throw new AcceptedAsyncGatherHaltError();
      }
      return raw;
    } catch (err) {
      if (isAcceptedAsyncGatherError(err)) {
        if (acceptedAsyncState) acceptedAsyncState.tripped = true;
        throw err instanceof AcceptedAsyncGatherHaltError
          ? err
          : new AcceptedAsyncGatherHaltError(err instanceof Error ? err.message : undefined);
      }
      throw err;
    }
  }

  private isExternalToolAllowedForAutoRead(
    tool: Pick<ToolDefinition, 'name' | 'service' | 'sideEffect'>,
    input?: ProcessMessageInput,
  ): boolean {
    if (!isExternalToolName(tool.name, tool.service)) {
      return false;
    }
    const catalogTool = this.toolCatalog.find(
      (candidate) => candidate.name === tool.name && candidate.sideEffect === 'read',
    );
    if (!catalogTool || catalogTool.sideEffect !== 'read') {
      return false;
    }
    const policy = input?.isExternalReadAllowed ?? this.isExternalReadAllowed;
    if (!policy) {
      return false;
    }
    return Boolean(policy(catalogTool));
  }

  private computeApprovalRequiredStepIds(
    rawOutput: string,
    activeTools: readonly ToolDefinition[],
    trackerSources: ReadonlySet<SourceKind>,
    input: ProcessMessageInput,
  ): ReadonlySet<string> | undefined {
    let parsed: any;
    try {
      parsed = JSON.parse(rawOutput);
    } catch {
      return undefined;
    }
    if (!parsed || parsed.kind !== 'plan' || !Array.isArray(parsed.steps)) {
      return undefined;
    }
    const validSteps = parsed.steps.filter(
      (s: any): s is PlanStep =>
        Boolean(
          s &&
            typeof s === 'object' &&
            !Array.isArray(s) &&
            typeof s.id === 'string' &&
            typeof s.tool === 'string',
        ),
    );
    const catalogMap = new Map<string, ToolDefinition>(activeTools.map((t) => [t.name, t]));
    return requiredApprovals(validSteps, catalogMap, trackerSources, {
      nativePluginIds: this.nativePluginIds,
      isExternalReadAllowed: (tool) => this.isExternalToolAllowedForAutoRead(tool, input),
    });
  }

  getReportEvidenceStore(): ReportArtifactStore {
    return this.reportEvidenceStore;
  }

  private resolveExternalConnectors(
    input?: ProcessMessageInput,
  ): readonly ExternalConnectorRoutingEntry[] | undefined {
    return input?.externalConnectors ?? this.externalConnectors;
  }

  private resolveExternalSourceLabel(
    toolName: string,
    input?: ProcessMessageInput,
  ): string {
    const slug = externalToolSlug({ name: toolName, service: '' });
    if (slug) {
      const connectors = this.resolveExternalConnectors(input);
      const entry = connectors?.find((c) => c.slug.trim().toLowerCase() === slug);
      if (entry?.displayName?.trim()) {
        return entry.displayName.trim();
      }
    }
    return toolName;
  }

  private async bindReportEvidenceIfApplicable(
    rawOutput: string,
    input: ProcessMessageInput,
    successfulReads: SearchOutcome[],
    groundingUserTexts: string[],
    activeTools: ToolDefinition[],
    tracker: TurnProvenanceTracker,
    acceptedAsyncState?: { tripped: boolean },
    deferredReportOut?: {
      target?: DeferredExternalReportTarget;
      stage2ValidationError?: ValidationFailure;
    },
  ): Promise<string> {
    let parsed: any;
    try {
      parsed = JSON.parse(rawOutput);
    } catch {
      return rawOutput;
    }
    if (!parsed || parsed.kind !== 'plan' || !Array.isArray(parsed.steps)) {
      return rawOutput;
    }
    delete parsed.reportEvidence;

    if (!requiresReportEvidence(groundingUserTexts.length ? groundingUserTexts : [parsed.summary || '', parsed.thinking || ''])) return rawOutput;
    if (parsed.steps.some((s: any) => !s || typeof s.id !== 'string' || typeof s.tool !== 'string' || !s.args || typeof s.args !== 'object')) return rawOutput;
    if (reportLiteralBodies(groundingUserTexts).length > 0) {
      return JSON.stringify({ kind: 'clarification', question: 'Bạn muốn gửi báo cáo có nguồn và một tin nhắn nguyên văn riêng. Hãy tách hai yêu cầu để tôi giữ đúng nội dung và người nhận của từng phần.', context: 'Chưa gửi nội dung nào; tránh đưa báo cáo vào đích chỉ nhận tin nhắn nguyên văn.' });
    }
    const readToolLookup = (toolName: string): Pick<ToolDefinition, 'name' | 'service' | 'sideEffect'> | undefined =>
      activeTools.find((t) => t.name === toolName) ?? this.toolCatalog.find((t) => t.name === toolName);
    const readStepIds = new Set<string>(
      parsed.steps
        .filter((s: any) => {
          if (REPORT_SOURCE_TOOLS.has(s.tool)) return true;
          const def = readToolLookup(s.tool);
          return Boolean(def?.sideEffect === 'read' && isExternalToolName(s.tool, def.service));
        })
        .map((s: any) => s.id as string),
    );
    const initialTargets = reportOutputTargets(parsed.steps, {
      readStepIds,
      toolCatalog: activeTools,
      stepPolicies: parsed.connections?.stepPolicies,
    });
    const hasWorkItemStep = parsed.steps.some((s: any) => isWorkItemWriteStep(s));
    if (!hasWorkItemStep && initialTargets.length === 0) return rawOutput;

    let workItemChoice: WorkItemReportChoice | undefined;
    if (hasWorkItemStep) {
      const hasDedicatedNotificationTarget = parsed.steps.some(
        (s: any) =>
          s &&
          typeof s.tool === 'string' &&
          !REPORT_SOURCE_TOOLS.has(s.tool) &&
          !readStepIds.has(s.id) &&
          !isWorkItemWriteStep(s) &&
          (['text', 'body', 'content'] as const).some((arg) => Object.hasOwn(s.args ?? {}, arg)),
      );
      const pendingState =
        input.memory.getEntity<WorkItemReportClarificationState>(WORK_ITEM_REPORT_MEMORY_KEY) ?? null;
      const resolution = resolveWorkItemReportClarification({
        userMessage: input.userMessage,
        groundingUserTexts,
        history: input.history ?? [],
        pendingState,
        hasDedicatedNotificationTarget,
      });

      if (resolution.status === 'unclarified' || resolution.status === 'invalid_reply') {
        const state: WorkItemReportClarificationState = {
          kind: 'work_item_report_disposition',
          status: 'pending',
          question: WORK_ITEM_REPORT_CLARIFICATION_QUESTION,
          options: WORK_ITEM_REPORT_CLARIFICATION_OPTIONS,
          originalRequest: groundingUserTexts[0] ?? input.userMessage,
        };
        input.memory.setEntity(WORK_ITEM_REPORT_MEMORY_KEY, state, ['user']);
        return JSON.stringify({
          kind: 'clarification',
          question: WORK_ITEM_REPORT_CLARIFICATION_QUESTION,
          options: [...WORK_ITEM_REPORT_CLARIFICATION_OPTIONS],
          context:
            resolution.status === 'invalid_reply'
              ? 'Câu trả lời chưa xác định rõ lựa chọn; vui lòng chọn dùng báo cáo dữ liệu hoặc dùng nội dung riêng cho công việc mới.'
              : 'Yêu cầu kết hợp báo cáo với nội dung tạo/cập nhật công việc; chưa gửi hoặc thay đổi dữ liệu.',
        });
      }

      input.memory.deleteEntity(WORK_ITEM_REPORT_MEMORY_KEY);
      workItemChoice = resolution.choice;

      if (workItemChoice === 'separate_content') {
        if (!hasDedicatedNotificationTarget) {
          return JSON.stringify({
            kind: 'clarification',
            question:
              'Bạn chọn dùng nội dung riêng cho công việc mới. Bạn muốn gửi báo cáo dữ liệu vào kênh/đích nhận nào?',
            context: 'Chưa có đích nhận riêng cho báo cáo dữ liệu ngoài bước tạo/cập nhật công việc.',
          });
        }
        for (const step of parsed.steps) {
          if (!isWorkItemWriteStep(step)) continue;
          const titleArg = workItemTitleArgument(step.tool);
          const contentArg = workItemContentArgument(step.tool);
          if (resolution.explicitTitle) {
            step.args[titleArg] = resolution.explicitTitle;
          }
          if (resolution.explicitBody !== undefined) {
            step.args[contentArg] = resolution.explicitBody;
          } else {
            // Requirement 5 (R1-EXT-B1-01): when body is not approved by the user, do not keep model-fabricated body
            delete step.args.body;
            delete step.args.desc;
            delete step.args.description;
            delete step.args.text;
            delete step.args.content;
          }
        }
      } else if (workItemChoice === 'report_content') {
        for (const step of parsed.steps) {
          if (!isWorkItemWriteStep(step)) continue;
          const titleArg = workItemTitleArgument(step.tool);
          const contentArg = workItemContentArgument(step.tool);
          if (resolution.explicitTitle) {
            step.args[titleArg] = resolution.explicitTitle;
          }
          // Ensure content argument exists on the work-item step so reportOutputTargets binds the verified report
          if (!Object.hasOwn(step.args, contentArg)) {
            step.args[contentArg] = '';
          }
        }
      }
    }

    const targets = reportOutputTargets(parsed.steps, {
      userTexts: groundingUserTexts,
      workItemChoice,
      readStepIds,
      toolCatalog: activeTools,
      stepPolicies: parsed.connections?.stepPolicies,
    });
    const primary = targets.at(-1);
    if (!primary) return rawOutput;

    // Find observation from successfulReads or execute plan's read step via gatherSearch
    let readTool: string | undefined;
    let readArgs: Record<string, unknown> = {};
    let rawResult: unknown;

    const targetStepIds = new Set(targets.map((t) => t.stepId));
    const isEligibleReportReadOutcome = (outcome: SearchOutcome): boolean => {
      if (outcome.result === undefined || outcome.error !== undefined) return false;
      if (REPORT_SOURCE_TOOLS.has(outcome.tool)) return true;
      const def = readToolLookup(outcome.tool);
      return Boolean(isExternalToolName(outcome.tool, def?.service) && (def?.sideEffect ?? 'read') === 'read');
    };
    const nativeReadStep = parsed.steps.find(
      (s: any) => s && typeof s.tool === 'string' && REPORT_SOURCE_TOOLS.has(s.tool),
    );
    const externalReadStep = parsed.steps.find((s: any) => {
      if (!s || typeof s.tool !== 'string' || targetStepIds.has(s.id)) return false;
      const def = readToolLookup(s.tool);
      if (!isExternalToolName(s.tool, def?.service)) return false;
      return (def?.sideEffect ?? 'read') === 'read';
    });
    const readStep = nativeReadStep ?? externalReadStep;

    const priorRead =
      (readStep
        ? [...successfulReads]
            .reverse()
            .find((r) => r.tool === readStep.tool && isEligibleReportReadOutcome(r))
        : undefined) ??
      [...successfulReads].reverse().find(isEligibleReportReadOutcome);

    if (priorRead) {
      readTool = priorRead.tool;
      readArgs = priorRead.args ?? {};
      rawResult = priorRead.result;
    } else if (readStep) {
      const readToolDef =
        readToolLookup(readStep.tool) ??
        ({
          name: readStep.tool,
          service: isExternalToolName(readStep.tool) ? 'external' : readStep.tool.split('.')[0] ?? '',
          sideEffect: 'read',
        } as Pick<ToolDefinition, 'name' | 'service' | 'sideEffect'>);
      const externalPolicyAllowed = this.isExternalToolAllowedForAutoRead(readToolDef, input);
      const autoReadAllowed = canAutoRead(readToolDef, tracker.sources, {
        nativePluginIds: this.nativePluginIds,
        externalReadPolicyAllowed: externalPolicyAllowed,
      });
      if (!autoReadAllowed) {
        const shouldDeferTwoStageExternalReport =
          isExternalToolName(readToolDef.name, readToolDef.service) &&
          (externalPolicyAllowed ||
            tracker.sources.has('native') ||
            tracker.sources.has('unknown'));
        if (shouldDeferTwoStageExternalReport) {
          const catalogMap = new Map(activeTools.map((t) => [t.name, t]));
          const unresolved = findUnresolvedExternalApprovalRefs(
            parsed.steps,
            new Set([readStep.id]),
            catalogMap,
          );
          if (unresolved.length > 0) {
            return rawOutput;
          }
          const stage2Steps: PlanStep[] = parsed.steps
            .filter((s: any) => s.id !== readStep.id && (readToolLookup(s.tool)?.sideEffect ?? 'write') !== 'read')
            .map((s: any) => ({
              ...s,
              dependsOn: Array.isArray(s.dependsOn)
                ? s.dependsOn.filter((dep: string) => dep !== readStep.id)
                : [],
            }));
          if (stage2Steps.length > 0) {
            const prefix = requestedReportPrefix(
              groundingUserTexts.length ? groundingUserTexts : [input.userMessage],
            );
            const stage2Targets = targets.filter((t) =>
              stage2Steps.some((step) => step.id === t.stepId),
            );
            if (stage2Targets.length === 0) {
              return rawOutput;
            }
            const sourceLabel = this.resolveExternalSourceLabel(readStep.tool, input);
            const placeholderText = 'Stage-2 deferred external report placeholder';
            const hydratedStage2Steps: PlanStep[] = stage2Steps.map((step) => {
              const nextArgs = isPlainObject(step.args) ? { ...step.args } : {};
              for (const target of stage2Targets) {
                if (target.stepId === step.id) {
                  nextArgs[target.argument] = placeholderText;
                }
              }
              return { ...step, args: nextArgs };
            });
            const primaryStage2Target = stage2Targets.at(-1)!;
            const tempStore = new ReportArtifactStore();
            const tempArtifact = tempStore.createArtifact({
              kind: 'external_report',
              sourceTool: readStep.tool,
              sourceLabel,
              items: [],
              renderedText: placeholderText,
              actor: {
                userId: input.actor?.userId ?? 'anonymous',
                workspaceId: input.actor?.workspaceId ?? 'default',
              },
            });
            const hydratedStage2Plan = {
              kind: 'plan' as const,
              thinking:
                typeof parsed.thinking === 'string'
                  ? parsed.thinking
                  : 'Send verified external report',
              summary:
                typeof parsed.summary === 'string'
                  ? parsed.summary
                  : readStep.description || readStep.tool,
              steps: hydratedStage2Steps,
              warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
              reportEvidence: {
                artifactId: tempArtifact.id,
                kind: 'external_report' as const,
                stepId: primaryStage2Target.stepId,
                argument: primaryStage2Target.argument,
                sourceTool: readStep.tool,
                sourceLabel,
                readAt: tempArtifact.createdAt,
                itemCount: 0,
                coverage: 'complete' as const,
                contentHash: tempArtifact.contentHash,
                ...(workItemChoice ? { workItemDisposition: workItemChoice } : {}),
              },
            };
            const activeServiceSet = new Set(activeTools.map((t) => t.service));
            const scopedGroundingState = filterHelperSnapshot(input.memory.getAll(), activeServiceSet);
            const stage2Sources = new Set<SourceKind>([...tracker.sources, 'external']);
            const stage2ApprovalRequiredStepIds = requiredApprovals(
              hydratedStage2Steps,
              catalogMap,
              stage2Sources,
              {
                nativePluginIds: this.nativePluginIds,
                isExternalReadAllowed: (tool) => this.isExternalToolAllowedForAutoRead(tool, input),
              },
            );
            const terminalOnlyTools = this.resolveTerminalOnlyTools(input);
            const stage2Validation = validatePlan(
              JSON.stringify(hydratedStage2Plan),
              activeTools,
              {
                ...(this.requireGroundedResources
                  ? {
                      grounding: {
                        memory: groundingMemory(
                          scopedGroundingState,
                          scopedGroundingState.__observed,
                        ),
                        userTexts: groundingUserTexts,
                      },
                    }
                  : {}),
                reportUserTexts: groundingUserTexts,
                reportEvidenceStore: tempStore,
                approvalRequiredStepIds: stage2ApprovalRequiredStepIds,
                ...(terminalOnlyTools ? { terminalOnlyTools } : {}),
              },
            );
            if (!stage2Validation.valid) {
              if (deferredReportOut) {
                deferredReportOut.stage2ValidationError = stage2Validation;
              }
              return rawOutput;
            }
            if (deferredReportOut) {
              deferredReportOut.target = {
                version: 1,
                sourceStepId: readStep.id,
                sourceTool: readStep.tool,
                sourceLabel,
                stage2Summary: typeof parsed.summary === 'string' ? parsed.summary : '',
                stage2Thinking: typeof parsed.thinking === 'string' ? parsed.thinking : '',
                stage2Steps,
                targets: stage2Targets,
                ...(prefix ? { requestedPrefix: prefix } : {}),
                ...(workItemChoice ? { workItemDisposition: workItemChoice } : {}),
                userTexts: [...groundingUserTexts],
              };
            }
            return JSON.stringify({
              kind: 'plan',
              thinking: typeof parsed.thinking === 'string' ? parsed.thinking : 'Read external source first',
              summary: typeof parsed.summary === 'string' ? parsed.summary : readStep.description || readStep.tool,
              steps: [{ ...readStep, dependsOn: [] }],
              warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
            });
          }
        }
        return JSON.stringify({
          kind: 'clarification',
          question:
            'Yêu cầu cần đọc dữ liệu từ kết nối ngoài để tổng hợp báo cáo. Bạn muốn duyệt kế hoạch đọc dữ liệu trước khi thực thi không?',
          context: EXTERNAL_GATHER_BLOCKED_NOTICE,
        });
      }
      if (this.gatherSearch) {
        readTool = readStep.tool;
        readArgs = withJiraOpenFilter(readStep.tool, readStep.args, requestsOpenJiraIssues(groundingUserTexts));
        readStep.args = readArgs;
        tracker.markBeforeRead(readToolDef, this.nativePluginIds);
        try {
          rawResult = await this.invokeGatherSearch(
            {
              tool: readStep.tool,
              args: readArgs,
              signal: input.signal,
              actor: input.actor,
              provenance: tracker.sources,
            },
            acceptedAsyncState,
          );
          if (acceptedAsyncState?.tripped) {
            return JSON.stringify(acceptedAsyncGatherClarification());
          }
        } catch (err) {
          if (err instanceof AcceptedAsyncGatherHaltError || isAcceptedAsyncGatherError(err)) {
            return JSON.stringify(acceptedAsyncGatherClarification());
          }
          throw err;
        }
      }
    }

    if (!readTool || rawResult === undefined || rawResult === null) {
      return rawOutput;
    }
    if (
      Array.isArray(rawResult) &&
      rawResult.length === 1 &&
      rawResult[0] &&
      typeof rawResult[0] === 'object' &&
      !Array.isArray(rawResult[0]) &&
      ('values' in rawResult[0] || 'records' in rawResult[0] || 'groups' in rawResult[0] || 'headers' in rawResult[0] || 'matches' in rawResult[0])
    ) {
      rawResult = rawResult[0];
    }

    if (readTool.endsWith('.read_range') && Array.isArray((rawResult as any)?.values) &&
        (rawResult as any).values.length > 0 && !Array.isArray((rawResult as any).headers) &&
        !Array.isArray((rawResult as any).records)) {
      return JSON.stringify({ kind: 'clarification', question: 'Dòng đầu của vùng dữ liệu này có phải tiêu đề cột không? Hãy xác nhận hàng tiêu đề hoặc chọn vùng có tiêu đề để tôi tổng hợp chính xác.', context: 'Chưa xác định tiêu đề cột; dữ liệu đọc có dòng và chưa được gửi.' });
    }

    let kind: ReportKind;
    let rendered: RenderedReport;
    let sourceLabel: string;
    let artifactItems: unknown[];
    let externalAuthority: ExternalReportAuthorityBinding | undefined;
    let externalAuthorityHash: string | undefined;

    const rawObj =
      rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)
        ? (rawResult as Record<string, unknown>)
        : null;
    const rawCoverage =
      rawObj?.coverage && typeof rawObj.coverage === 'object' && !Array.isArray(rawObj.coverage)
        ? (rawObj.coverage as Record<string, unknown>)
        : null;
    const rawPartial = priorRead?.truncated === true || Boolean(
      rawObj &&
      (rawObj.truncated === true ||
        rawObj.hasMore === true ||
        rawObj.has_more === true ||
        rawObj.wasSliced === true ||
        rawCoverage?.complete === false ||
        (typeof rawCoverage?.completeness === 'string' && rawCoverage.completeness !== 'COMPLETE')),
    );

    const readDefForRender = readToolLookup(readTool);
    if (isExternalToolName(readTool, readDefForRender?.service)) {
      sourceLabel = this.resolveExternalSourceLabel(readTool, input);
      let extRendered: RenderedReport & { items: unknown[] };
      try {
        extRendered = renderExternalReport(readTool, rawResult, { sourceLabel });
      } catch (err) {
        if (
          err instanceof AcceptedAsyncGatherHaltError ||
          isAcceptedAsyncGatherError(err) ||
          (err instanceof Error && err.message.includes('ACCEPTED_ASYNC'))
        ) {
          return JSON.stringify(acceptedAsyncGatherClarification());
        }
        return JSON.stringify({
          kind: 'clarification',
          question: 'Không thể tổng hợp báo cáo từ dữ liệu kết nối ngoài vì kết quả đọc không hợp lệ hoặc đang lỗi.',
          context: err instanceof Error ? err.message : 'External read output invalid for reporting',
        });
      }
      const authorityResolver = input.resolveExternalReportAuthority ?? this.resolveExternalReportAuthority;
      if (authorityResolver) {
        externalAuthority = await authorityResolver(readTool, input.actor);
        if (!externalAuthority || !isValidExternalReportAuthorityBinding(externalAuthority)) {
          return JSON.stringify({
            kind: 'refusal',
            reason: 'Không thể xác minh thông tin xác thực hoặc chính sách kết nối ngoài tại thời điểm lập báo cáo.',
          });
        }
        externalAuthorityHash = computeExternalReportAuthorityHash(externalAuthority);
      }
      kind = 'external_report';
      rendered = extRendered;
      artifactItems = extRendered.items;
    } else if (readTool === 'github.list_pull_requests') {
      const items = Array.isArray(rawResult)
        ? rawResult
        : Array.isArray((rawResult as any)?.pullRequests)
          ? (rawResult as any).pullRequests
          : Array.isArray((rawResult as any)?.items)
            ? (rawResult as any).items
            : null;
      if (!Array.isArray(items)) return rawOutput;
      kind = 'github_prs';
      const repo = typeof readArgs.repo === 'string' ? readArgs.repo : undefined;
      rendered = renderGithubPrsReport(items as any, { repo });
      sourceLabel = repo || 'GitHub Pull Requests';
      artifactItems = items;
    } else if (readTool === 'myjira.search_issues' || readTool === 'jira.search_issues') {
      const items = Array.isArray(rawResult)
        ? rawResult
        : Array.isArray((rawResult as any)?.issues)
          ? (rawResult as any).issues
          : Array.isArray((rawResult as any)?.items)
            ? (rawResult as any).items
            : null;
      if (!Array.isArray(items)) return rawOutput;
      kind = 'jira_progress';
      const projectKey = typeof readArgs.projectKey === 'string' ? readArgs.projectKey : undefined;
      rendered = renderJiraProgressReport(items as any, {
        projectKey,
        sourcePartial: rawPartial,
        filters: {
          openOnly: readArgs.openOnly === true,
          overdueOnly: readArgs.overdueOnly === true,
          unassignedOnly: readArgs.unassignedOnly === true,
          ...(Number.isInteger(readArgs.dueWithinDays) ? { dueWithinDays: readArgs.dueWithinDays as number } : {}),
        },
      });
      sourceLabel = projectKey ? `Jira ${projectKey}` : 'Jira Issues';
      artifactItems = items;
    } else if (readTool === 'github.list_issues' || readTool.endsWith('.search_issues')) {
      const items = Array.isArray(rawResult)
        ? rawResult
        : Array.isArray((rawResult as any)?.issues)
          ? (rawResult as any).issues
          : Array.isArray((rawResult as any)?.items)
            ? (rawResult as any).items
            : null;
      if (!Array.isArray(items)) return rawOutput;
      kind = 'github_issues';
      const repo = typeof readArgs.repo === 'string' ? readArgs.repo : undefined;
      // Only an aging question filters by age; "liệt kê issue đang mở" lists every matching issue.
      const agingDays = githubIssueAgingDays(groundingUserTexts.length ? groundingUserTexts : [input.userMessage]);
      if (agingDays !== undefined) {
        rendered = renderGithubIssueAgingReport(items as any, { repo, agingDays, clock: this.now() });
        sourceLabel = repo ? `${repo} (>${agingDays}d)` : 'GitHub Issues';
      } else {
        rendered = renderGithubIssueListReport(items as any, {
          repo,
          clock: this.now(),
          filters: {
            ...(typeof readArgs.state === 'string' ? { state: readArgs.state } : {}),
            ...(typeof readArgs.query === 'string' ? { query: readArgs.query } : {}),
          },
        });
        sourceLabel = repo || 'GitHub Issues';
      }
      artifactItems = items;
    } else {
      let sheetData: SheetSummaryData | null = null;
      if (Array.isArray(rawResult)) {
        sheetData = { values: rawResult as any };
      } else if (rawResult && typeof rawResult === 'object') {
        sheetData = rawResult as SheetSummaryData;
      }
      if (!sheetData) return rawOutput;
      kind = 'sheets_summary';
      const sheetTitle =
        typeof readArgs.range === 'string'
          ? readArgs.range.split('!')[0]?.replace(/^'|'$/g, '') || 'Sheet1'
          : typeof readArgs.sheet === 'string'
            ? readArgs.sheet
            : 'Sheet1';
      rendered = renderSheetSummaryReport(sheetData, { sheetName: sheetTitle });
      sourceLabel = `${typeof readArgs.spreadsheetId === 'string' ? readArgs.spreadsheetId : 'Spreadsheet'} (${sheetTitle})`;
      artifactItems = Array.isArray(rawResult) ? rawResult : [rawResult];
    }

    if (rawPartial && rendered.coverage === 'complete') {
      rendered = { ...rendered, coverage: 'partial' };
    }

    // The user's own opening words stay in front of the grounded report and inside its content hash.
    const prefix = requestedReportPrefix(groundingUserTexts.length ? groundingUserTexts : [input.userMessage]);
    if (prefix && !rendered.text.startsWith(prefix)) rendered = { ...rendered, text: `${prefix}\n${rendered.text}` };

    const artifact = this.reportEvidenceStore.createArtifact({
      kind,
      sourceTool: readTool,
      sourceLabel,
      items: artifactItems,
      renderedText: rendered.text,
      actor: {
        userId: input.actor?.userId ?? 'anonymous',
        workspaceId: input.actor?.workspaceId ?? 'default',
      },
      ...(externalAuthority ? { externalAuthority } : {}),
    });

    for (const target of targets) {
      const step = parsed.steps.find((s: any) => s.id === target.stepId);
      step.args[target.argument] = artifact.renderedText;
    }
    parsed.reportEvidence = {
      artifactId: artifact.id,
      kind,
      stepId: primary.stepId,
      argument: primary.argument,
      sourceTool: readTool,
      sourceLabel,
      readAt: artifact.createdAt,
      itemCount: rendered.itemCount,
      coverage: rendered.coverage,
      contentHash: artifact.contentHash,
      ...(workItemChoice ? { workItemDisposition: workItemChoice } : {}),
      ...(externalAuthority ? { externalAuthority } : {}),
      ...(externalAuthorityHash ? { externalAuthorityHash } : {}),
    };
    return JSON.stringify(parsed);
  }

  /** The services a schedule's request needs, by the same router as planning; the model never names them. */
  routeSchedule(request: string): RoutedIntent {
    return routeIntent(request, this.toolCatalog, this.serviceRegistry, this.routeOptions);
  }

  /**
   * Routes the turn. In a conversation with a schedule, the schedule's services
   * join the routed ones, and only a service this message names can refuse the
   * turn: managing the schedule needs none of its services, which the request
   * that created it may have named before one was unconfigured.
   */
  private routeDetailed(text: string, input: ProcessMessageInput): DetailedRoutedIntent {
    const route = routeIntentDetailed(text, this.toolCatalog, this.serviceRegistry, this.routeOptions);
    if (!input.schedule) return route;
    const current =
      text === input.userMessage
        ? route
        : routeIntentDetailed(input.userMessage, this.toolCatalog, this.serviceRegistry, this.routeOptions);
    if (current.unavailable.length > 0) return current;
    const routed = route.unavailable.length > 0 ? current.services : route.services;
    return {
      services: [...new Set([...routed, ...input.schedule.services])],
      unavailable: [],
      matchedPrimary: route.unavailable.length > 0 ? current.matchedPrimary : route.matchedPrimary,
      matchedFallbackKeywords:
        route.unavailable.length > 0 ? current.matchedFallbackKeywords : route.matchedFallbackKeywords,
    };
  }

  private resolveTurnTools(
    routingTextInput: string,
    userTexts: string[],
    input: ProcessMessageInput,
  ): { route: RoutedIntent; activeTools: ToolDefinition[] } {
    const detailed = this.routeDetailed(routingTextInput, input);
    const externalTools = this.toolCatalog.filter((tool) => isExternalToolName(tool.name, tool.service));
    const matchedExternalTools = matchExternalToolsForTurn(
      userTexts,
      externalTools,
      this.resolveExternalConnectors(input),
    );
    const matchesExternal = matchedExternalTools.length > 0;

    if (detailed.unavailable.length > 0) {
      if (!detailed.matchedPrimary && detailed.matchedFallbackKeywords && matchesExternal) {
        return {
          route: { services: [], unavailable: [] },
          activeTools: matchedExternalTools,
        };
      }
      const route = { services: detailed.services, unavailable: detailed.unavailable };
      return {
        route,
        activeTools: this.toolCatalog.filter((tool) => route.services.includes(tool.service)),
      };
    }

    if (matchedExternalTools.length === 0) {
      const nativeActive = this.toolCatalog.filter(
        (tool) => !isExternalToolName(tool.name, tool.service) && detailed.services.includes(tool.service),
      );
      return {
        route: { services: detailed.services, unavailable: [] },
        activeTools: nativeActive,
      };
    }

    if (!detailed.matchedPrimary && matchesExternal) {
      return {
        route: { services: [], unavailable: [] },
        activeTools: matchedExternalTools,
      };
    }

    const nativeActive = this.toolCatalog.filter(
      (tool) => !isExternalToolName(tool.name, tool.service) && detailed.services.includes(tool.service),
    );
    return {
      route: { services: detailed.services, unavailable: [] },
      activeTools: [...nativeActive, ...matchedExternalTools],
    };
  }

  private finalizeTurnResponse<T extends PlannerResponse>(
    response: T,
    tracker: TurnProvenanceTracker,
    input: ProcessMessageInput,
  ): T {
    const finalSources = tracker.sources;
    input.onTurnProvenance?.(finalSources);
    return attachTurnProvenance(response, finalSources);
  }

  /**
   * A turn with no service tool is refused before the model, except in a
   * conversation with a schedule when the message names no unconfigured
   * service: pausing, resuming or cancelling the schedule needs no tool.
   */
  private refusedWithoutTools(activeTools: ToolDefinition[], route: RoutedIntent, input: ProcessMessageInput): boolean {
    if (activeTools.length > 0) return false;
    return !(input.schedule && this.scheduling(input) && route.unavailable.length === 0);
  }

  /** A scheduled run plans with the prompt of schedules off. */
  private scheduling(input: ProcessMessageInput): boolean {
    return this.schedules && !input.scheduledRun;
  }

  /** With schedules on, a schedule goes through validateSchedule; any other output keeps the plan path. */
  private scheduleValidation(output: string, input: ProcessMessageInput): ValidationResult | null {
    if (!this.schedules) return null;
    let kind: unknown;
    try { kind = JSON.parse(output)?.kind; } catch { return null; }
    if (kind !== 'schedule') return null;
    return validateSchedule(output, { enabled: !input.scheduledRun, now: this.now(), timeZone: this.timeZone, hasSchedule: Boolean(input.schedule) });
  }

  private async gather(
    input: ProcessMessageInput,
    tracker: TurnProvenanceTracker,
    acceptedAsyncState?: { tripped: boolean },
  ): Promise<PlannerResponse | undefined> {
    const { memory, userMessage, signal, onGatherEvent } = input;
    const bindings = memory.getEntity<Record<string, string>>('__gatherBindings') ?? {};
    const pending = memory.getEntity<PendingGather & { sourceKind?: SourceKind }>('__gatherPending');
    if (pending) {
      const choice = userMessage.trim();
      const selected = pending.candidates.find((c) =>
        c.id === choice || c.name.toLocaleLowerCase() === choice.toLocaleLowerCase()
      ) ?? (Number.isInteger(Number(choice)) ? pending.candidates[Number(choice) - 1] : undefined);
      if (!selected) {
        return { kind: 'clarification', question: `Bạn muốn chọn ${pending.key} nào?`,
          options: pending.candidates.map((c) => c.name), context: `Chọn một kết quả cho ${pending.query}` };
      }
      const pendingSource: SourceKind = pending.sourceKind ?? 'unknown';
      memory.setEntity(pending.key, selected, [pendingSource]);
      bindings[pending.key] = pending.query;
      memory.setEntity('__gatherBindings', bindings, [pendingSource]);
      memory.deleteEntity('__gatherPending');
    }

    const intent = memory.getEntity<string>('__gatherIntent') || userMessage;
    const missing = memory.getEntity<{ key: string }>('__gatherMissing');
    const rules = this.serviceRegistry.flatMap((service) => service.gatherRules ?? [])
      .filter((rule) => this.toolCatalog.some((tool) => tool.name === rule.tool && tool.sideEffect === 'read'));
    const serviceNames = new Set(this.serviceRegistry.flatMap((service) => [service.id, service.name].map((name) => name.toLocaleLowerCase())));
    // A reply that names the missing resource itself ("kênh general") is searched by that name, not as a whole.
    const requests: GatherRequest[] = entityNames(intent === userMessage ? [intent] : [userMessage, intent], rules, serviceNames)
      .map(({ fromMessage, ...request }) => missing?.key === request.key && fromMessage > 0 ? { ...request, query: userMessage.trim() } : request);
    if (missing && !requests.some((request) => request.key === missing.key)) {
      const rule = rules.find((candidate) => candidate.entityKey === missing.key);
      if (rule) requests.unshift({ key: missing.key, query: userMessage.trim(), rule });
    }
    if (missing) memory.deleteEntity('__gatherMissing');
    if (requests.length === 0) return;
    if (!this.gatherSearch) {
      return { kind: 'clarification', question: 'Vui lòng cung cấp ID đã xác minh của các tài nguyên được nêu.',
        context: 'Công cụ tra cứu chưa khả dụng nên chưa thể xác định tài nguyên an toàn.' };
    }

    const batchChecks = tracker.classifyGatherBatch(
      requests.map((r) => ({ tool: r.rule.tool })),
      this.toolCatalog,
      {
        nativePluginIds: this.nativePluginIds,
        isExternalReadAllowed: (t) => this.isExternalToolAllowedForAutoRead(t, input),
      },
    );

    for (const [reqIndex, request] of requests.entries()) {
      const resolved = memory.getEntity<GatherCandidate>(request.key);
      if (resolved && (bindings[request.key]?.toLocaleLowerCase() === request.query.toLocaleLowerCase() ||
        (!bindings[request.key] && resolved.name?.toLocaleLowerCase() === request.query.toLocaleLowerCase()))) continue;
      if (resolved) for (const dependent of request.rule.invalidates ?? []) memory.deleteEntity(dependent);
      const tool = this.toolCatalog.find((candidate) => candidate.name === request.rule.tool);
      const batchEntry = batchChecks[reqIndex];
      if (
        tool &&
        tool.sideEffect === 'read' &&
        (!batchEntry?.allowed ||
          !canAutoRead(tool, tracker.sources, {
            nativePluginIds: this.nativePluginIds,
            externalReadPolicyAllowed: this.isExternalToolAllowedForAutoRead(tool, input),
          }))
      ) {
        return {
          kind: 'clarification',
          question: 'Yêu cầu cần đọc dữ liệu từ kết nối ngoài sau ngữ cảnh nội bộ. Bạn có muốn lập kế hoạch để duyệt trước khi truy vấn không?',
          context: EXTERNAL_GATHER_BLOCKED_NOTICE,
        };
      }
      if (
        !tool ||
        tool.sideEffect !== 'read' ||
        (!isExternalToolName(tool.name, tool.service) && !tool.name.includes('.search_'))
      ) {
        throw new Error(`Gather tool ${request.rule.tool} is unavailable or not read-only`);
      }
      const args: Record<string, unknown> = { query: request.query, limit: 5 };
      if (request.rule.requires) {
        const required = request.rule.requires;
        const parent = memory.getEntity<GatherCandidate>(required.entityKey);
        if (!parent?.id) {
          memory.setEntity('__gatherIntent', intent, ['user']);
          memory.setEntity('__gatherMissing', { key: required.entityKey }, ['user']);
          return { kind: 'clarification', question: required.question, context: required.context };
        }
        args[required.argument] = parent.id;
      }
      const sourceKind = tracker.markBeforeRead(tool, this.nativePluginIds);
      onGatherEvent?.({ tool: request.rule.tool, status: 'started' });
      let rawCandidates: unknown;
      try {
        rawCandidates = await this.invokeGatherSearch(
          { tool: request.rule.tool, args, signal, actor: input.actor, provenance: tracker.sources },
          acceptedAsyncState,
        );
        if (acceptedAsyncState?.tripped) {
          return acceptedAsyncGatherClarification();
        }
      } catch (err) {
        if (err instanceof AcceptedAsyncGatherHaltError || isAcceptedAsyncGatherError(err)) {
          return acceptedAsyncGatherClarification();
        }
        throw err;
      }
      const candidates = asCandidates(
        rawCandidates,
        request.rule.nameField,
      );
      onGatherEvent?.({ tool: request.rule.tool, status: 'completed', output: candidates });
      if (candidates.length === 0) {
        memory.setEntity('__gatherIntent', intent, ['user']);
        memory.setEntity('__gatherMissing', { key: request.key }, ['user']);
        return { kind: 'clarification', question: `Không tìm thấy ${request.query}. Vui lòng cung cấp tên ${request.key} khác.`,
          context: `Không có ${request.key} phù hợp với kết quả tra cứu.` };
      }
      const exact = candidates.filter((c) => c.name.toLocaleLowerCase() === request.query.toLocaleLowerCase());
      if (exact.length === 1 || candidates.length === 1) {
        memory.setEntity(request.key, exact[0] ?? candidates[0], [sourceKind]);
        bindings[request.key] = request.query;
        memory.setEntity('__gatherBindings', bindings, [sourceKind]);
      } else {
        memory.setEntity('__gatherPending', { key: request.key, query: request.query, candidates, sourceKind }, [sourceKind]);
        memory.setEntity('__gatherIntent', intent, ['user']);
        return { kind: 'clarification', question: `Bạn muốn chọn ${request.key} nào?`,
          options: candidates.map((c) => c.name), context: `Có nhiều kết quả phù hợp với ${request.query}.` };
      }
    }
    memory.deleteEntity('__gatherIntent');
    return;
  }

  /** Runs the model's search calls; only read tools that pass schema and provenance checks reach the service. */
  private async runSearches(
    calls: Array<{ tool: string; args: Record<string, unknown> }>,
    activeTools: ToolDefinition[],
    input: ProcessMessageInput,
    openJiraIssues: boolean,
    tracker: TurnProvenanceTracker,
    acceptedAsyncState?: { tripped: boolean },
  ): Promise<SearchOutcome[]> {
    const { signal } = input;
    const classifications = tracker.classifyGatherBatch(calls, activeTools, {
      nativePluginIds: this.nativePluginIds,
      isExternalReadAllowed: (t) => this.isExternalToolAllowedForAutoRead(t, input),
    });
    // The calls of one request are independent, so they run in parallel.
    return Promise.all(calls.map(async (call, index): Promise<SearchOutcome> => {
      const prepared = prepareSearchCall({
        tool: call.tool,
        args: withJiraOpenFilter(call.tool, call.args, openJiraIssues),
      }, activeTools);
      if ('error' in prepared) return { tool: call.tool, args: call.args, error: prepared.error };
      const tool = activeTools.find((candidate) => candidate.name === call.tool)!;
      const classification = classifications[index];
      if (
        !classification?.allowed ||
        !canAutoRead(tool, classification.effectiveSources, {
          nativePluginIds: this.nativePluginIds,
          externalReadPolicyAllowed: this.isExternalToolAllowedForAutoRead(tool, input),
        })
      ) {
        return {
          tool: call.tool,
          args: call.args,
          error: EXTERNAL_GATHER_BLOCKED_NOTICE,
        };
      }
      // Remember the parent a scoped search ran under, e.g. the board of a member.
      const stamp = Object.fromEntries(Object.entries(tool.inputSchema.properties ?? {})
        .filter(([name, schema]) => typeof (schema as any)['x-resource'] === 'string' && typeof prepared.args[name] === 'string')
        .map(([name]) => [name, prepared.args[name]]));
      tracker.markBeforeRead(tool, this.nativePluginIds);
      const outcome = await this.lookup(tool, prepared.args, signal, input, stamp, tracker, acceptedAsyncState);
      if (outcome.error !== undefined && signal?.aborted) throw signal.reason ?? new Error('Planning was aborted');
      return outcome;
    }));
  }

  /** One read-only call to a service; results are remembered under the resource the tool discovers. */
  private async lookup(
    tool: ToolDefinition,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    input: ProcessMessageInput,
    stamp: Record<string, unknown>,
    tracker: TurnProvenanceTracker,
    acceptedAsyncState?: { tripped: boolean },
  ): Promise<SearchOutcome> {
    const { memory, onGatherEvent } = input;
    if (
      !canAutoRead(tool, tracker.sources, {
        nativePluginIds: this.nativePluginIds,
        externalReadPolicyAllowed: this.isExternalToolAllowedForAutoRead(tool, input),
      })
    ) {
      return {
        tool: tool.name,
        args,
        error: EXTERNAL_GATHER_BLOCKED_NOTICE,
      };
    }
    if (!this.gatherSearch) return { tool: tool.name, args, error: 'Search is unavailable in this session' };
    if (acceptedAsyncState?.tripped) {
      throw new AcceptedAsyncGatherHaltError();
    }
    const sourceKind = tracker.markBeforeRead(tool, this.nativePluginIds);
    onGatherEvent?.({ tool: tool.name, status: 'started' });
    try {
      const raw = await this.invokeGatherSearch(
        {
          tool: tool.name,
          args,
          signal,
          actor: input.actor,
          provenance: tracker.sources,
        },
        acceptedAsyncState,
      );
      if (acceptedAsyncState?.tripped) {
        throw new AcceptedAsyncGatherHaltError();
      }
      const outputSchema = tool.searchOutputSchema ?? tool.outputSchema;
      const list = searchEntities(raw, outputSchema);
      if (signal?.aborted) throw signal.reason ?? new Error('Lookup was aborted');
      const sanitized = (sanitizeEntities(list) as unknown[]) ?? [];
      const result = sanitized.slice(0, MAX_RESULTS_PER_CALL);
      if (tool.discovers) {
        const enrichedStamp: Record<string, unknown> = { ...stamp };
        if (input.actor?.workspaceId && !enrichedStamp.workspaceId) {
          enrichedStamp.workspaceId = input.actor.workspaceId;
        }
        if (tool.service === 'myjira') {
          const siteId = typeof args.siteId === 'string'
            ? args.siteId
            : (typeof enrichedStamp.siteId === 'string' ? (enrichedStamp.siteId as string) : undefined);
          if (siteId) {
            const observedMap = memory.getEntity<Record<string, Array<Record<string, unknown>>>>('__observed');
            const observedSites = observedMap?.jira_site ?? [];
            const explicitSites = memory.getEntity<Array<Record<string, unknown>>>('jira_site') ?? [];
            const allSites = [...observedSites, ...explicitSites];
            const matchedSite = allSites.find((s) => s.siteId === siteId || s.id === siteId);
            if (matchedSite?.cloudId && !enrichedStamp.cloudId) {
              enrichedStamp.cloudId = matchedSite.cloudId;
            }
            if (matchedSite?.workspaceId && !enrichedStamp.workspaceId) {
              enrichedStamp.workspaceId = matchedSite.workspaceId;
            }
          }
        }
        // `stamp` records the parent a result was found under, e.g. the board of a member.
        const stamped = result.map((entity) => (entity && typeof entity === 'object' ? { ...enrichedStamp, ...entity } : entity));
        memory.setEntity('__observed', recordObserved(memory.getEntity('__observed'), tool.discovers, stamped, tool.observedFields), [sourceKind]);
        if (tool.service === 'gmail' && (tool.discovers === 'thread' || tool.discovers === 'draft')) {
          const labels = memory.getEntity('__labels') ?? {};
          const labelKey = tool.discovers === 'draft' ? 'draft' : 'thread';
          memory.setEntity('__labels', { ...labels, [labelKey]: recordThreadLabels(labels[labelKey], stamped) }, [sourceKind]);
        }
      }
      const workspaceRecipients = extractWorkspaceRecipients(tool.service, raw);
      if (workspaceRecipients.length > 0) {
        memory.setEntity('__observed', recordObserved(memory.getEntity('__observed'), 'recipient', workspaceRecipients, ['id', 'service']), [sourceKind]);
      }
      onGatherEvent?.({ tool: tool.name, status: 'completed', output: result });
      const cursorSchema = outputSchema.properties?.nextPageToken;
      const cursor = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>).nextPageToken : undefined;
      const nextPageToken = typeof cursor === 'string' && cursorSchema?.type === 'string' &&
          cursor.length >= (cursorSchema.minLength ?? 1) && cursor.length <= (cursorSchema.maxLength ?? 2048) && !/[\r\n\x00]/.test(cursor)
        ? cursor : undefined;
      const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
      const rawCov =
        rawObj?.coverage && typeof rawObj.coverage === 'object' && !Array.isArray(rawObj.coverage)
          ? (rawObj.coverage as Record<string, unknown>)
          : null;
      const truncated = Boolean(
        rawObj &&
        (rawObj.truncated === true ||
          rawObj.hasMore === true ||
          rawObj.has_more === true ||
          rawObj.wasSliced === true ||
          rawCov?.complete === false ||
          (typeof rawCov?.completeness === 'string' && rawCov.completeness !== 'COMPLETE')),
      )
        ? true
        : undefined;
      return {
        tool: tool.name,
        args,
        result,
        ...(nextPageToken ? { nextPageToken } : {}),
        ...(truncated ? { truncated: true } : {}),
      };
    } catch (err: any) {
      if (err instanceof AcceptedAsyncGatherHaltError || isAcceptedAsyncGatherError(err)) {
        if (!acceptedAsyncState?.tripped) {
          onGatherEvent?.({ tool: tool.name, status: 'completed', output: [] });
        }
        throw err instanceof AcceptedAsyncGatherHaltError
          ? err
          : new AcceptedAsyncGatherHaltError(err instanceof Error ? err.message : undefined);
      }
      if (acceptedAsyncState?.tripped) {
        throw new AcceptedAsyncGatherHaltError();
      }
      onGatherEvent?.({ tool: tool.name, status: 'completed', output: [] });
      return { tool: tool.name, args, error: String(err?.message ?? err).slice(0, 300) };
    }
  }

  /**
   * Lists the workspace (boards, channels, repositories, then lists and members
   * of a few boards) before the first model call, so most requests can be planned
   * without search rounds. Bounded by a call cap and a time budget; whatever is
   * missing the model can still search for.
   */
  private async listDirectory(
    activeTools: ToolDefinition[],
    input: ProcessMessageInput,
    tracker: TurnProvenanceTracker,
    acceptedAsyncState?: { tripped: boolean },
  ): Promise<string[]> {
    const { memory } = input;
    const successful = new Set<string>();
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(new Error('Directory lookup budget exceeded')), this.directoryBudgetMs);
    const signal = input.signal ? AbortSignal.any([input.signal, budget.signal]) : budget.signal;
    const expired = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    const observed = () => memory.getEntity<Record<string, Array<Record<string, unknown>>>>('__observed') ?? {};
    const parentsOf = (tool: ToolDefinition) => Object.entries<Record<string, any>>(tool.inputSchema.properties ?? {})
      .filter(([name, property]) => (tool.inputSchema.required ?? []).includes(name) && property['x-resource'])
      .map(([argument, property]) => ({ argument, resource: property['x-resource'] as string }));
    const known = observed();
    const listable = activeTools.filter((tool) => tool.listable && tool.discovers && tool.sideEffect === 'read' && !known[tool.discovers]);
    const run = (calls: Array<{ tool: ToolDefinition; args: Record<string, unknown>; stamp?: Record<string, unknown> }>) => {
      if (calls.length === 0) return Promise.resolve();
      const batchClassifications = tracker.classifyGatherBatch(
        calls.map((c) => ({ tool: c.tool.name })),
        activeTools,
        {
          nativePluginIds: this.nativePluginIds,
          isExternalReadAllowed: (t) => this.isExternalToolAllowedForAutoRead(t, input),
        },
      );
      const allowedCalls = calls.filter((c, i) => {
        const entry = batchClassifications[i];
        return Boolean(
          entry?.allowed &&
            canAutoRead(c.tool, entry.effectiveSources, {
              nativePluginIds: this.nativePluginIds,
              externalReadPolicyAllowed: this.isExternalToolAllowedForAutoRead(c.tool, input),
            }),
        );
      });
      if (allowedCalls.length === 0) return Promise.resolve();
      for (const call of allowedCalls) {
        tracker.markBeforeRead(call.tool, this.nativePluginIds);
      }
      const batch = Promise.all(allowedCalls.map(async (call) => {
        const outcome = await this.lookup(call.tool, call.args, signal, input, call.stamp ?? {}, tracker, acceptedAsyncState);
        if (!signal.aborted && outcome.result !== undefined && outcome.error === undefined) successful.add(call.tool.service);
        return outcome;
      }));
      // Prevent unhandled rejections if expired wins Promise.race before batch settles
      batch.catch((err) => {
        if ((err instanceof AcceptedAsyncGatherHaltError || isAcceptedAsyncGatherError(err)) && acceptedAsyncState) {
          acceptedAsyncState.tripped = true;
        }
      });
      return Promise.race([batch, expired]).then(async () => {
        // Yield microtasks so an already-resolved 202 gatherSearch continuation can mark tripped
        // even when AbortController.abort() settled `expired` earlier in the same turn.
        if (signal.aborted && acceptedAsyncState && !acceptedAsyncState.tripped) {
          await Promise.resolve();
          await Promise.resolve();
        }
      });
    };

    try {
      await run(listable.filter((tool) => parentsOf(tool).length === 0)
        .map((tool) => ({ tool, args: { query: '', limit: MAX_RESULTS_PER_CALL } })));
      if (acceptedAsyncState?.tripped) {
        throw new AcceptedAsyncGatherHaltError();
      }
      if (signal.aborted) return [...successful];
      const children = listable.flatMap((tool) => {
        const parents = parentsOf(tool);
        if (parents.length !== 1) return [];
        const { argument, resource } = parents[0]!;
        const entities = observed()[resource] ?? [];
        if (entities.length === 0 || entities.length > MAX_DIRECTORY_PARENTS) return [];
        return entities.map((entity) => ({
          tool, args: { query: '', limit: MAX_RESULTS_PER_CALL, [argument]: entity.id }, stamp: { [argument]: entity.id },
        }));
      });
      await run(children.slice(0, MAX_DIRECTORY_CALLS));
      if (acceptedAsyncState?.tripped) {
        throw new AcceptedAsyncGatherHaltError();
      }
    } finally {
      clearTimeout(timer);
      budget.abort();
    }
    return [...successful];
  }

  /**
   * Model-driven planning: the model may answer with a search request, the
   * results come back as data, and the loop ends with a plan, clarification or
   * refusal. Every step is bounded, and plans must still be grounded in IDs the
   * model actually saw, typed by the user, or took from earlier steps.
   */
  private async planWithSearch(input: ProcessMessageInput): Promise<PlannerResponse> {
    const { userMessage, history = [], memory, signal } = input;
    const sanitizedHistory = history.map(sanitizeHistoryMessageForProvider);
    const conversation: ChatMessage[] = [...sanitizedHistory, { role: 'user', content: userMessage }];
    const userTexts = conversation.filter((message) => message.role === 'user').map((message) => message.content);
    const groundingUserTexts = relevantGroundingUserTexts(sanitizedHistory, userMessage);
    const openJiraIssues = requestsOpenJiraIssues(groundingUserTexts);

    // Route on the whole conversation: a short answer such as "Minh Anh" names no service.
    const { route, activeTools: routedTools } = this.resolveTurnTools(userTexts.join('\n'), userTexts, input);
    const activeTools = await selectToolGroups(routedTools, userMessage, {
      maxTools: 40,
      generateText: this.provider.generateText?.bind(this.provider),
      externalConnectors: this.resolveExternalConnectors(input),
      signal,
    });
    const activeServices = new Set(activeTools.map((tool) => tool.service));
    const scopedInitialMemory = scopeWorkingMemoryForTurn(memory, activeServices);
    const tracker = new TurnProvenanceTracker(
      collectInitialTurnSources({
        userMessage,
        userTexts,
        history,
        historyProvenance: input.historyProvenance,
        memory: scopedInitialMemory,
        initialSources: input.initialSources,
      }),
    );

    if (this.refusedWithoutTools(activeTools, route, input)) {
      return this.finalizeTurnResponse(unroutable(route.unavailable), tracker, input);
    }

    if (signal?.aborted) throw signal.reason ?? new Error('Planning was aborted');

    const systemPrompt = buildSystemPrompt(activeTools, { now: this.now(), timeZone: this.timeZone },
      { search: Boolean(this.gatherSearch), readAnswers: this.readAnswers, schedules: this.scheduling(input) });
    const terminalOnlyTools = this.resolveTerminalOnlyTools(input);
    const acceptedAsyncState = { tripped: false };
    let searchRounds = 0;
    let rejectedPlans = 0;
    const successfulReads: SearchOutcome[] = [];
    let usedDirectory: string[] = [];
    // Changing a schedule needs no resources: they are looked up when each run is planned.
    if (this.prefetchDirectory && this.gatherSearch && !input.schedule) {
      try {
        usedDirectory = await this.measure('prefetch', input, () =>
          this.listDirectory(activeTools, input, tracker, acceptedAsyncState),
        );
      } catch (err) {
        if (err instanceof AcceptedAsyncGatherHaltError || isAcceptedAsyncGatherError(err) || acceptedAsyncState.tripped) {
          return this.finalizeTurnResponse(acceptedAsyncGatherClarification(), tracker, input);
        }
        throw err;
      }
      if (acceptedAsyncState.tripped) {
        return this.finalizeTurnResponse(acceptedAsyncGatherClarification(), tracker, input);
      }
      if (signal?.aborted) throw signal.reason ?? new Error('Planning was aborted');
    }
    // Search rounds, one final answer, and one correction of a rejected plan.
    for (let call = 0; call < this.maxSearchRounds + 2; call++) {
      const scopedState = filterHelperSnapshot(memory.getAll(), activeServices);
      const output = await this.provider.generatePlan({
        systemPrompt,
        conversationHistory: conversation,
        toolCatalog: activeTools,
        workingMemory: providerMemory(scopedState),
        signal,
      });

      const request = parseSearchRequest(output);
      if (request) {
        conversation.push({ role: 'assistant', content: output });
        if ('error' in request) {
          conversation.push({ role: 'user', content: `Your search request was invalid: ${request.error}` });
        } else if (searchRounds >= this.maxSearchRounds) {
          conversation.push({ role: 'user', content: 'The search limit was reached, so no more searches are allowed. Answer now with a plan, or ask the user for what is still missing.' });
        } else {
          searchRounds++;
          let outcomes: SearchOutcome[];
          try {
            outcomes = await this.measure('search', input, () =>
              this.runSearches(request.calls, activeTools, input, openJiraIssues, tracker, acceptedAsyncState),
            );
          } catch (err) {
            if (err instanceof AcceptedAsyncGatherHaltError || isAcceptedAsyncGatherError(err) || acceptedAsyncState.tripped) {
              return this.finalizeTurnResponse(acceptedAsyncGatherClarification(), tracker, input);
            }
            throw err;
          }
          if (acceptedAsyncState.tripped) {
            return this.finalizeTurnResponse(acceptedAsyncGatherClarification(), tracker, input);
          }
          successfulReads.push(...outcomes.filter(outcome => outcome.result !== undefined && outcome.error === undefined));
          conversation.push({ role: 'user', content: formatSearchResults(outcomes, { readAnswers: this.readAnswers }) });
        }
        continue;
      }

      let answerOutput = false;
      try { answerOutput = this.readAnswers && JSON.parse(output)?.kind === 'answer'; } catch { /* Normal JSON validation reports this. */ }
      const deferredReportOut: {
        target?: DeferredExternalReportTarget;
        stage2ValidationError?: ValidationFailure;
      } = {};
      const boundOutput = answerOutput
        ? output
        : await this.bindReportEvidenceIfApplicable(
            output,
            input,
            successfulReads,
            groundingUserTexts,
            activeTools,
            tracker,
            acceptedAsyncState,
            deferredReportOut,
          );
      const scopedGroundingState = filterHelperSnapshot(memory.getAll(), activeServices);
      const approvalRequiredStepIds = answerOutput
        ? undefined
        : this.computeApprovalRequiredStepIds(boundOutput, activeTools, tracker.sources, input);
      const validation = answerOutput ? validateAnswer(output, { readAnswers: this.readAnswers,
        hasReadData: asksForPullRequests(userTexts)
          ? successfulReads.some((read) => read.tool === 'github.list_pull_requests' && read.error === undefined && read.result !== undefined)
          : asksForCalendarEvents(userTexts)
            ? successfulReads.some((read) => read.tool.endsWith('.list_events') && read.error === undefined && read.result !== undefined)
            : successfulReads.length > 0 || usedDirectory.length > 0 })
        : deferredReportOut.stage2ValidationError
          ?? this.scheduleValidation(boundOutput, input)
          ?? validatePlan(boundOutput, activeTools,
        {
          ...(this.requireGroundedResources ? { grounding: { memory: groundingMemory(scopedGroundingState, scopedGroundingState.__observed), userTexts: groundingUserTexts } } : {}),
          reportEvidenceStore: this.reportEvidenceStore,
          ...(approvalRequiredStepIds ? { approvalRequiredStepIds } : {}),
          ...(terminalOnlyTools ? { terminalOnlyTools } : {}),
        });
      if (validation.valid) {
        if (validation.parsed.kind === 'answer') {
          return this.finalizeTurnResponse(
            { ...validation.parsed, lookups: successfulReads.map(answerLookup), usedDirectory },
            tracker,
            input,
          );
        }
        let finalResponse: PlannerResponse =
          validation.parsed.kind === 'plan' && approvalRequiredStepIds
            ? attachPlanApprovalRequiredStepIds(validation.parsed, approvalRequiredStepIds)
            : validation.parsed;
        if (finalResponse.kind === 'plan' && deferredReportOut.target) {
          finalResponse = attachDeferredExternalReportTarget(finalResponse, deferredReportOut.target);
        }
        return this.finalizeTurnResponse(finalResponse, tracker, input);
      }
      if (validation.code === 'READ_ONLY_PLAN') return this.finalizeTurnResponse(readOnlyQuestion(), tracker, input);

      if (++rejectedPlans > 1) {
        // A turn let through without tools for its schedule ends as it would have without one.
        if (activeTools.length === 0) return this.finalizeTurnResponse(unroutable(route.unavailable), tracker, input);
        if (answerOutput) return this.finalizeTurnResponse(readOnlyQuestion(), tracker, input);
        if (validation.code === 'DEFERRED_CALENDAR_RECAP') return this.finalizeTurnResponse(calendarRecapQuestion(), tracker, input);
        if (validation.layer === 'grounding' && validation.ungrounded) {
          const resources = [...new Set(validation.ungrounded.map((u) => u.resource))];
          return this.finalizeTurnResponse({
            kind: 'clarification',
            question: resources.includes('recipient') ? 'Bạn muốn gửi tới địa chỉ email nào?' : `Bạn muốn dùng tài nguyên ${resources.join(', ')} nào?`,
            context: `Chưa xác minh được các giá trị này qua dịch vụ đã kết nối: ${validation.ungrounded
              .map((u) => `${u.argument}=${JSON.stringify(u.value)}`).join(', ')}. Vui lòng nêu tên tài nguyên hoặc ID chính xác.`,
          }, tracker, input);
        }
        throw new Error(`Validation failed after retry: [${validation.layer}] ${validation.error}`);
      }
      conversation.push({ role: 'assistant', content: output });
      conversation.push({
        role: 'user',
        content: `Your previous response failed validation (${validation.layer} error):\n${validation.error}\nPlease fix the plan and return only the corrected valid JSON response.`,
      });
    }

    return this.finalizeTurnResponse({
      kind: 'clarification',
      question: 'Chưa hoàn tất việc tra cứu tài nguyên. Bạn muốn dùng board, list hoặc channel nào?',
      context: 'Đã đạt giới hạn tra cứu trước khi có thể lập kế hoạch.',
    }, tracker, input);
  }

  async processMessage(input: ProcessMessageInput): Promise<PlannerResponse> {
    input = { ...input, timingStarted: performance.now() };
    if (this.searchMode === 'llm') return this.planWithSearch(input);
    const { userMessage, history = [], memory, signal } = input;
    const sanitizedHistory = history.map(sanitizeHistoryMessageForProvider);

    // Gather may clear this key after resolving the answer; keep the original
    // workflow for both service routing and the final provider turn.
    const originalIntent = memory.getEntity<string>('__gatherIntent');
    const preliminaryTexts = [
      ...sanitizedHistory.filter((m) => m.role === 'user').map((m) => m.content),
      userMessage,
      ...(originalIntent ? [originalIntent] : []),
    ];
    const { route, activeTools: routedTools } = this.resolveTurnTools(originalIntent ?? userMessage, preliminaryTexts, input);
    const activeTools = await selectToolGroups(routedTools, userMessage, {
      maxTools: 40,
      generateText: this.provider.generateText?.bind(this.provider),
      externalConnectors: this.resolveExternalConnectors(input),
      signal,
    });
    const activeServices = new Set(activeTools.map((tool) => tool.service));
    const scopedInitialMemory = scopeWorkingMemoryForTurn(memory, activeServices);
    const tracker = new TurnProvenanceTracker(
      collectInitialTurnSources({
        userMessage,
        userTexts: preliminaryTexts,
        history,
        historyProvenance: input.historyProvenance,
        memory: scopedInitialMemory,
        initialSources: input.initialSources,
      }),
    );

    const acceptedAsyncState = { tripped: false };
    const gathered = await this.measure('gather', input, () => this.gather(input, tracker, acceptedAsyncState));
    if (gathered) return this.finalizeTurnResponse(gathered, tracker, input);
    // This planning turn consumes a pending intent even when gather had nothing to resolve.
    memory.deleteEntity('__gatherIntent');
    const planningMessage = originalIntent
      ? `Original request: ${originalIntent}\nClarification answer: ${userMessage}`
      : userMessage;

    // 1. Hierarchical Routing check
    if (this.refusedWithoutTools(activeTools, route, input)) {
      return this.finalizeTurnResponse(unroutable(route.unavailable), tracker, input);
    }

    // 2. Prepare System Prompt & Conversation
    const systemPrompt = buildSystemPrompt(activeTools, { now: this.now(), timeZone: this.timeZone }, { schedules: this.scheduling(input) });
    const conversationHistory: ChatMessage[] = [
      ...sanitizedHistory,
      { role: 'user', content: planningMessage },
    ];

    const groundingUserTexts = relevantGroundingUserTexts(sanitizedHistory, planningMessage);
    const terminalOnlyTools = this.resolveTerminalOnlyTools(input);
    const validationOptions = {
      ...(this.requireGroundedResources ? { grounding: {
        memory: groundingMemory(filterHelperSnapshot(memory.getAll(), activeServices), memory.getEntity('__observed')),
        userTexts: groundingUserTexts,
      } } : {}),
      reportEvidenceStore: this.reportEvidenceStore,
      ...(terminalOnlyTools ? { terminalOnlyTools } : {}),
    };

    // 3. Attempt 1: Call LLM provider
    const firstRawOutput = await this.provider.generatePlan({
      systemPrompt,
      conversationHistory,
      toolCatalog: activeTools,
      workingMemory: providerMemory(filterHelperSnapshot(memory.getAll(), activeServices)),
      signal,
    });
    const deferredReportOut1: {
      target?: DeferredExternalReportTarget;
      stage2ValidationError?: ValidationFailure;
    } = {};
    const firstOutput = await this.bindReportEvidenceIfApplicable(
      firstRawOutput,
      input,
      [],
      groundingUserTexts,
      activeTools,
      tracker,
      acceptedAsyncState,
      deferredReportOut1,
    );

    const firstApprovalRequiredStepIds = this.computeApprovalRequiredStepIds(
      firstOutput,
      activeTools,
      tracker.sources,
      input,
    );
    const firstValidation =
      deferredReportOut1.stage2ValidationError ??
      this.scheduleValidation(firstOutput, input) ??
      validatePlan(firstOutput, activeTools, {
        ...validationOptions,
        ...(firstApprovalRequiredStepIds
          ? { approvalRequiredStepIds: firstApprovalRequiredStepIds }
          : {}),
      });
    if (firstValidation.valid) {
      let finalFirstResponse: PlannerResponse =
        firstValidation.parsed.kind === 'plan' && firstApprovalRequiredStepIds
          ? attachPlanApprovalRequiredStepIds(firstValidation.parsed, firstApprovalRequiredStepIds)
          : firstValidation.parsed;
      if (finalFirstResponse.kind === 'plan' && deferredReportOut1.target) {
        finalFirstResponse = attachDeferredExternalReportTarget(finalFirstResponse, deferredReportOut1.target);
      }
      return this.finalizeTurnResponse(finalFirstResponse, tracker, input);
    }
    if (firstValidation.code === 'READ_ONLY_PLAN') return this.finalizeTurnResponse(readOnlyQuestion(), tracker, input);
    if (firstValidation.code === 'DEFERRED_CALENDAR_RECAP') return this.finalizeTurnResponse(calendarRecapQuestion(), tracker, input);

    // 4. Attempt 2: Retry exactly 1x with feedback
    const feedbackTurn: ChatMessage[] = [
      ...conversationHistory,
      { role: 'assistant', content: firstRawOutput },
      {
        role: 'user',
        content: `Your previous response failed validation (${firstValidation.layer} error):\n${firstValidation.error}\nPlease fix the plan and return only the corrected valid JSON response.`,
      },
    ];

    const retryRawOutput = await this.provider.generatePlan({
      systemPrompt,
      conversationHistory: feedbackTurn,
      toolCatalog: activeTools,
      workingMemory: providerMemory(filterHelperSnapshot(memory.getAll(), activeServices)),
      signal,
    });
    const deferredReportOut2: {
      target?: DeferredExternalReportTarget;
      stage2ValidationError?: ValidationFailure;
    } = {};
    const retryOutput = await this.bindReportEvidenceIfApplicable(
      retryRawOutput,
      input,
      [],
      groundingUserTexts,
      activeTools,
      tracker,
      acceptedAsyncState,
      deferredReportOut2,
    );

    const retryApprovalRequiredStepIds = this.computeApprovalRequiredStepIds(
      retryOutput,
      activeTools,
      tracker.sources,
      input,
    );
    const retryValidation =
      deferredReportOut2.stage2ValidationError ??
      this.scheduleValidation(retryOutput, input) ??
      validatePlan(retryOutput, activeTools, {
        ...validationOptions,
        ...(retryApprovalRequiredStepIds
          ? { approvalRequiredStepIds: retryApprovalRequiredStepIds }
          : {}),
      });
    if (retryValidation.valid) {
      let finalRetryResponse: PlannerResponse =
        retryValidation.parsed.kind === 'plan' && retryApprovalRequiredStepIds
          ? attachPlanApprovalRequiredStepIds(retryValidation.parsed, retryApprovalRequiredStepIds)
          : retryValidation.parsed;
      if (finalRetryResponse.kind === 'plan' && deferredReportOut2.target) {
        finalRetryResponse = attachDeferredExternalReportTarget(finalRetryResponse, deferredReportOut2.target);
      }
      return this.finalizeTurnResponse(finalRetryResponse, tracker, input);
    }
    if (retryValidation.code === 'READ_ONLY_PLAN') return this.finalizeTurnResponse(readOnlyQuestion(), tracker, input);
    if (retryValidation.code === 'DEFERRED_CALENDAR_RECAP') return this.finalizeTurnResponse(calendarRecapQuestion(), tracker, input);
    // A turn let through without tools for its schedule ends as it would have without one.
    if (activeTools.length === 0) return this.finalizeTurnResponse(unroutable(route.unavailable), tracker, input);

    // Never preview a plan built on invented IDs; ask for the resources and
    // keep the original request so the answer resumes the same workflow.
    if (retryValidation.layer === 'grounding' && retryValidation.ungrounded) {
      memory.setEntity('__gatherIntent', originalIntent ?? userMessage, ['user']);
      const resources = [...new Set(retryValidation.ungrounded.map((u) => u.resource))];
      return this.finalizeTurnResponse({
        kind: 'clarification',
        question: resources.includes('recipient') ? 'Bạn muốn gửi tới địa chỉ email nào?' : `Bạn muốn dùng tài nguyên ${resources.join(', ')} nào?`,
        context: `Chưa xác minh được các giá trị này qua dịch vụ đã kết nối: ${retryValidation.ungrounded
          .map((u) => `${u.argument}=${JSON.stringify(u.value)}`).join(', ')}. Vui lòng nêu tên tài nguyên (ví dụ "board Frontend list To Do") hoặc ID chính xác.`,
      }, tracker, input);
    }

    // If both failed, throw error
    throw new Error(
      `Validation failed after retry: [${retryValidation.layer}] ${retryValidation.error}`
    );
  }
}
