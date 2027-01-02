import { EXECUTION_PLAN_STATUSES, type PlanRepo, type PlanRow } from '../db/repositories/plan-repo.js';
import type { ExecutionStepRow, StepRepo } from '../db/repositories/step-repo.js';
import type { CredentialRepo } from '../db/repositories/credential-repo.js';
import type { WorkspaceRepo } from '../db/repositories/workspace-repo.js';
import { MessageRepo } from '../db/repositories/message-repo.js';
import { StepRunner, ExecutionController, type AdapterExecutor, type StepState, type StepOutputs, type ExecuteStepOptions } from '@wap/executor';
import {
  computeExternalReportAuthorityHash,
  isMyJiraTool,
  isPlainObject,
  isValidExternalReportAuthorityBinding,
  JIRA_CAPABILITY_DISABLED_IN_G2A,
  JIRA_LEGACY_SHARED_DISABLED,
  type DeferredExternalReportTarget,
  type ExternalReportAuthorityBinding,
  type PlanResponse,
  type PlanStep,
  type PluginExecutionContext,
  type PluginKind,
  type PluginRuntimeContext,
  type ReportEvidence,
  type ToolDefinition,
  type WorkspaceMode,
} from '@wap/tool-schemas';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  findStopOnlyUnknownStep,
  readableRecoveryPlan,
  recoveryConflict,
  restoredProgress,
  validateRecoveryAction,
  verifiedRecoveryPlan,
  verifiedRecoverySteps,
} from './execution-recovery.js';
import { AdapterFactory, type AdapterContext } from './adapter-factory.js';
import { validateJiraApprovalBinding } from './jira/jira-approval-guard.js';
import {
  extractLiveExternalReportAuthority,
  validateReportEvidenceBinding,
} from './report-evidence-guard.js';
import {
  DEFERRED_CALENDAR_RECAP_ERROR,
  hasDeferredCalendarRecap,
  isExternalToolName,
  relevantGroundingUserTexts,
  renderExternalReport,
  requiredApprovals,
  sanitizeMetadataProvenance,
  validatePlan,
  type ReportArtifactStore,
  type ChatMessage,
  type SourceKind,
} from '@wap/planner';
import type { PlanJiraGuard } from '../db/repositories/plan-repo.js';
import { JiraStreamBuffer, JiraStreamBufferRevokedError } from '../sse/jira-stream-guard.js';
import type { JiraLeaseManager } from './jira/jira-lease-manager.js';
import type pg from 'pg';
import { isSlackSourceArtifact } from './slack/slack-plan-lineage.js';
import type {SlackWriteRuntime} from './slack/slack-write-runtime.js';
import {isBoundSlackWritePlan,isBoundSlackExecutableWritePlan} from './slack/slack-write-plan.js';
import type { SlackReadRuntime } from './slack/slack-read-runtime.js';
import type { SlackExecutionSnapshot } from '@wap/executor';
import type { MergedPluginRuntime, PluginRegistry } from './plugins/registry.js';
import {
  bindPlanWithScopedRegistry,
  buildExpectedApprovalMap,
  mergeToolCatalogWithRuntime,
  planHasPluginBindingsOrExternalSteps,
  resolveAndValidateExecutionPlugins,
  resolveNativePluginIds,
  type ResolveExecutionPluginsOptions,
} from './plugins/plan-binding.js';
import {
  evaluateRuntimeFeatureFlag,
  extractExternalConnectorUuid,
} from './plugins/tool-ownership.js';

export interface ApproveResult {
  success: boolean;
  status: number;
  error?: string;
  code?: string;
  planId?: string;
  repreviewRequired?: boolean;
  superseded?: boolean;
}

export interface ExecutionServiceOptions {
  runtimeMode?: 'sandbox' | 'live';
  slackRead?: SlackReadRuntime;
  slackWrite?: SlackWriteRuntime;
  planRepo: PlanRepo;
  stepRepo?: StepRepo;
  convRepo?: {
    getConversation: (id: string) => Promise<any>;
  };
  credentialRepo?: CredentialRepo;
  workspaceRepo?: WorkspaceRepo;
  pool?: pg.Pool;
  msgRepo?: Pick<MessageRepo, 'createMessage' | 'listMessages'>;
  adapterFactory: {
    getAdapterForService: (serviceName: string, context?: AdapterContext) => Promise<any> | any;
  };
  sseManager?: {
    emitEvent: (convId: string, eventName: string, data: any) => void;
    clearPlanEvents?: (convId: string, planId?: string) => void;
  };
  jiraLeaseManager?: JiraLeaseManager;
  jiraNativeVerifier?: any;
  jiraAvailable?: boolean;
  jiraLlmEgressEnabled?: boolean;
  reportEvidenceStore?: ReportArtifactStore;
  enforceReportGrounding?: boolean;
  enforceJiraG2AContainment?: boolean;
  toolCatalog?: ReadonlyMap<string, ToolDefinition> | readonly ToolDefinition[];
  /** Optional PluginRegistry wired from composition root (preserved optional for existing tests). */
  pluginRegistry?: PluginRegistry;
  /** Plugin IDs considered native for provenance classification (merged with non-external registered plugins). */
  nativePluginIds?: ReadonlySet<string>;
  /** Live policy hook checking whether an external read tool may run without approval on clean turns. */
  isExternalReadAllowed?: (
    tool: ToolDefinition,
    context?: { approvedDefinitionHash?: string },
  ) => boolean;
}

export class ExecutionService {
  private planRepo: PlanRepo;
  private stepRepo?: StepRepo;
  private convRepo?: ExecutionServiceOptions['convRepo'];
  private workspaceRepo?: WorkspaceRepo;
  private adapterFactory: ExecutionServiceOptions['adapterFactory'];
  private sseManager?: ExecutionServiceOptions['sseManager'];
  private pool?: pg.Pool;
  private msgRepo?: Pick<MessageRepo, 'createMessage' | 'listMessages'>;
  private jiraLeaseManager?: JiraLeaseManager;
  private jiraNativeVerifier?: any;
  private jiraAvailable: boolean;
  private jiraLlmEgressEnabled: boolean;
  private reportEvidenceStore?: ReportArtifactStore;
  private enforceReportGrounding?: boolean;
  private enforceJiraG2AContainment: boolean;
  private activeControllers = new Map<string, ExecutionController>();
  private activeRuns = new Map<string, Promise<unknown>>();
  private queuedStarts = new Set<string>();
  private stopRequests = new Set<string>();
  private executionOutcomes = new Map<string, { status: string; pausedStepId?: string }>();
  private sourceSnapshots = new Map<string,{hash:string;userId:string}>();
  private slackRead?: SlackReadRuntime;
  private slackWrite?: SlackWriteRuntime;
  private toolCatalog?: ReadonlyMap<string, ToolDefinition>;
  private pluginRegistry?: PluginRegistry;
  private nativePluginIds?: ReadonlySet<string>;
  private isExternalReadAllowed?: (
    tool: ToolDefinition,
    context?: { approvedDefinitionHash?: string },
  ) => boolean;
  private runtimeMode: 'sandbox' | 'live';

  constructor(options: ExecutionServiceOptions) {
    this.runtimeMode = options.runtimeMode ?? 'sandbox';
    this.slackRead=options.slackRead;this.slackWrite=options.slackWrite;
    this.planRepo = options.planRepo;
    this.stepRepo = options.stepRepo;
    this.convRepo = options.convRepo;
    this.workspaceRepo = options.workspaceRepo;
    this.adapterFactory = options.adapterFactory;
    this.sseManager = options.sseManager;
    this.pool = options.pool ?? (options.planRepo as any).pool;
    this.msgRepo = options.msgRepo;
    this.jiraLeaseManager = options.jiraLeaseManager;
    this.jiraNativeVerifier = options.jiraNativeVerifier;
    this.jiraAvailable = options.jiraAvailable ?? true;
    this.jiraLlmEgressEnabled = options.jiraLlmEgressEnabled ?? false;
    this.reportEvidenceStore = options.reportEvidenceStore;
    this.enforceReportGrounding = options.enforceReportGrounding ?? true;
    this.enforceJiraG2AContainment =
      options.enforceJiraG2AContainment ?? (options.adapterFactory instanceof AdapterFactory);
    this.toolCatalog = options.toolCatalog
      ? Array.isArray(options.toolCatalog)
        ? new Map((options.toolCatalog as readonly ToolDefinition[]).map((tool) => [tool.name, tool]))
        : (options.toolCatalog as ReadonlyMap<string, ToolDefinition>)
      : undefined;
    this.pluginRegistry = options.pluginRegistry;
    this.nativePluginIds = options.nativePluginIds;
    this.isExternalReadAllowed = options.isExternalReadAllowed;
  }

  private checkJiraG2APlanContainment(
    planJson: any,
  ): { ok: true } | { ok: false; code: string; message: string } {
    const steps: PlanStep[] = Array.isArray(planJson?.steps) ? planJson.steps : [];
    for (const step of steps) {
      const tool = typeof step?.tool === 'string' ? step.tool : '';
      if (tool.startsWith('myjira.') && !isMyJiraTool(tool)) {
        return {
          ok: false,
          code: JIRA_CAPABILITY_DISABLED_IN_G2A,
          message: `${JIRA_CAPABILITY_DISABLED_IN_G2A}: Unknown Jira tool '${tool}'.`,
        };
      }
      if (this.enforceJiraG2AContainment && tool.startsWith('jira.')) {
        return {
          ok: false,
          code: JIRA_LEGACY_SHARED_DISABLED,
          message: `${JIRA_LEGACY_SHARED_DISABLED}: Legacy shared Jira tool '${tool}' is disabled.`,
        };
      }
    }

    return { ok: true };
  }

  private emitExecution(convId:string,event:string,payload:any):void{
    if(this.sourceSnapshots.has(payload?.planId)){
      this.sseManager?.emitEvent(convId,'source_changed',{planId:payload.planId,reload:true});
      return;
    }
    this.sseManager?.emitEvent(convId,event,payload);
  }

  getPlanRepo(): PlanRepo {
    return this.planRepo;
  }

  clearPlanEvents(convId: string, planId?: string): void {
    this.sseManager?.clearPlanEvents?.(convId, planId);
  }

  /**
   * Steps always run as the owner of the plan's conversation: callers pass the
   * user that getOwnedPlan just matched against conversations.user_id in the
   * database, so no further read is needed (and none can fail after approval).
   * Connections come from the integrity-checked plan.
   */
  private executionContext(ownerId: string, connections: AdapterContext['connections'], conversation?: any): AdapterContext {
    return {
      userId: ownerId,
      phase: 'execution',
      connections,
      workspaceId: conversation?.workspace_id ?? connections?.myjira?.workspaceId ?? null,
      workspaceMode: conversation?.workspace_mode ?? (connections?.myjira ? 'organization' : (this.workspaceRepo ? 'personal' : 'legacy')),
    };
  }

  private pluginRuntimeContext(
    ownerId: string,
    phase: 'planning' | 'execution',
    connections?: AdapterContext['connections'],
    conversation?: any,
    planId?: string,
    signal?: AbortSignal,
  ): PluginRuntimeContext {
    const rawWorkspaceMode: WorkspaceMode | undefined =
      conversation?.workspace_mode === 'personal' ||
      conversation?.workspace_mode === 'organization' ||
      conversation?.workspace_mode === 'legacy'
        ? conversation.workspace_mode
        : undefined;
    let workspaceMode: WorkspaceMode;
    if (conversation?.workspace_mode && conversation.workspace_mode !== 'legacy') {
      workspaceMode = conversation.workspace_mode;
    } else if (connections?.myjira) {
      workspaceMode = 'organization';
    } else {
      workspaceMode = this.workspaceRepo ? 'personal' : 'legacy';
    }
    const workspaceId =
      workspaceMode === 'organization'
        ? (conversation?.workspace_id ?? connections?.myjira?.workspaceId ?? null)
        : null;
    return {
      userId: ownerId,
      workspaceMode,
      ...(rawWorkspaceMode !== undefined ? { rawWorkspaceMode } : {}),
      workspaceId,
      runtimeMode: this.runtimeMode,
      phase,
      actorId: ownerId,
      conversationId: conversation?.id,
      planId,
      signal,
      isFeatureEnabled: (flag: string) =>
        evaluateRuntimeFeatureFlag(flag, {
          jiraAvailable: this.jiraAvailable,
          jiraLlmEgressEnabled: this.jiraLlmEgressEnabled,
          workspaceMode,
          workspaceId,
          jiraContext: Boolean(conversation?.jira_context),
        }),
    };
  }

  private async resolvePlanTurnSources(
    planJson: any,
    planId?: string,
    convId?: string,
  ): Promise<
    | { ok: true; sources: ReadonlySet<SourceKind> }
    | { ok: false; code: 'PROVENANCE_LOOKUP_FAILED'; reason: string }
  > {
    if (this.pool && planId && convId) {
      try {
        const { rows } = await this.pool.query<{ provenance: unknown }>(
          `SELECT metadata->'provenance' AS provenance
           FROM messages
           WHERE conv_id = $1
             AND role = 'assistant'
             AND metadata->>'type' = 'plan'
             AND metadata->>'planId' = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [convId, planId],
        );
        const persisted = sanitizeMetadataProvenance(rows[0]?.provenance);
        if (persisted) {
          return { ok: true, sources: new Set<SourceKind>(persisted) };
        }
      } catch (err: any) {
        return {
          ok: false,
          code: 'PROVENANCE_LOOKUP_FAILED',
          reason: err?.message || 'Failed to load persisted plan turn provenance',
        };
      }
    } else if (this.msgRepo?.listMessages && planId && convId) {
      try {
        const rows = await this.msgRepo.listMessages(convId, 100, 'planning');
        const matched = [...rows]
          .reverse()
          .find((m) => m.role === 'assistant' && m.metadata?.type === 'plan' && m.metadata?.planId === planId);
        const persisted = sanitizeMetadataProvenance(matched?.metadata?.provenance);
        if (persisted) {
          return { ok: true, sources: new Set<SourceKind>(persisted) };
        }
      } catch (err: any) {
        return {
          ok: false,
          code: 'PROVENANCE_LOOKUP_FAILED',
          reason: err?.message || 'Failed to load persisted plan turn provenance',
        };
      }
    }

    // Fail closed when persisted turn provenance is missing ('unknown' triggers approval checks).
    const fallbackSources = new Set<SourceKind>(['user', 'unknown']);
    const planSteps: PlanStep[] = Array.isArray(planJson?.steps) ? planJson.steps : [];
    for (const step of planSteps) {
      if (!step || typeof step.tool !== 'string') continue;
      if (isExternalToolName(step.tool)) {
        fallbackSources.add('external');
      } else {
        fallbackSources.add('native');
      }
    }
    const connections = isPlainObject(planJson?.connections) ? planJson.connections : undefined;
    if (connections) {
      const hasNonPluginConnectionKey = Object.keys(connections).some(
        (k) => k !== 'bindings' && k !== 'stepPolicies',
      );
      const policyEntries = isPlainObject(connections.stepPolicies)
        ? Object.values(connections.stepPolicies)
        : [];
      const bindingEntries = isPlainObject(connections.bindings)
        ? Object.values(connections.bindings)
        : [];
      if (
        hasNonPluginConnectionKey ||
        policyEntries.some((p: any) => isPlainObject(p) && p.pluginId !== 'external') ||
        bindingEntries.some((b: any) => isPlainObject(b) && b.pluginId !== 'external')
      ) {
        fallbackSources.add('native');
      }
      if (
        policyEntries.some((p: any) => isPlainObject(p) && p.pluginId === 'external') ||
        bindingEntries.some((b: any) => isPlainObject(b) && b.pluginId === 'external')
      ) {
        fallbackSources.add('external');
      }
    }
    return { ok: true, sources: fallbackSources };
  }

  private makeApprovalExpectationResolver(
    steps: readonly PlanStep[],
    turnSources: ReadonlySet<SourceKind>,
    completedStepIds?: ReadonlySet<string>,
    stepPolicies?: Record<string, unknown>,
    skippedStepIds?: ReadonlySet<string>,
  ): NonNullable<ResolveExecutionPluginsOptions['computeExpectedRequiresApprovalByStepId']> {
    return (runtime, pluginKindById) =>
      buildExpectedApprovalMap(
        steps,
        mergeToolCatalogWithRuntime(this.toolCatalog, runtime.toolMap),
        turnSources,
        {
          nativePluginIds: resolveNativePluginIds(
            this.nativePluginIds,
            this.pluginRegistry,
            pluginKindById,
          ),
          isExternalReadAllowed: (tool) => {
            if (!this.isExternalReadAllowed) {
              return false;
            }
            const approvedDefinitionHash = runtime.approvedDefinitionHashes.get(tool.name);
            if (isExternalToolName(tool.name, tool.service) && !approvedDefinitionHash) {
              return false;
            }
            return this.isExternalReadAllowed(tool, { approvedDefinitionHash }) === true;
          },
          completedStepIds,
          skippedStepIds,
          stepPolicies,
        },
      );
  }

  private async revalidatePlanPluginsForExecution(
    planJson: unknown,
    userId: string,
    conversation?: any,
    planId?: string,
    convId?: string,
    extraOptions?: Pick<
      ResolveExecutionPluginsOptions,
      'completedStepIds' | 'skippedStepIds' | 'enforceAllStepArgsResolved'
    >,
  ): Promise<
    | { ok: true }
    | { ok: false; status?: number; code?: string; reason: string; requiresRepreview?: boolean }
  > {
    const connections = (planJson as any)?.connections;
    const resolvedConvId = conversation?.id ?? convId ?? (planJson as any)?.convId;
    const turnSourcesRes = await this.resolvePlanTurnSources(planJson, planId, resolvedConvId);
    if (!turnSourcesRes.ok) {
      return {
        ok: false,
        status: 503,
        code: turnSourcesRes.code,
        reason: turnSourcesRes.reason,
      };
    }
    const turnSources = turnSourcesRes.sources;
    const steps: PlanStep[] = Array.isArray((planJson as any)?.steps)
      ? (planJson as any).steps
      : [];
    const result = await resolveAndValidateExecutionPlugins(
      this.pluginRegistry,
      planJson,
      () => this.pluginRuntimeContext(userId, 'execution', connections, conversation, planId),
      undefined,
      {
        ...extraOptions,
        computeExpectedRequiresApprovalByStepId: this.makeApprovalExpectationResolver(
          steps,
          turnSources,
          extraOptions?.completedStepIds,
          connections?.stepPolicies,
          extraOptions?.skippedStepIds,
        ),
      },
    );
    if (!result.ok) {
      return {
        ok: false,
        code: result.code,
        reason: `${result.code}: ${result.reason}`,
        ...(result.requiresRepreview === true ? { requiresRepreview: true } : {}),
      };
    }
    return { ok: true };
  }

  private isExternalReportEvidence(evidence: unknown): evidence is ReportEvidence {
    if (!isPlainObject(evidence)) return false;
    return (
      evidence.kind === 'external_report' ||
      (typeof evidence.sourceTool === 'string' && isExternalToolName(evidence.sourceTool)) ||
      Boolean(evidence.externalAuthority) ||
      Boolean(evidence.externalAuthorityHash)
    );
  }

  private async resolveLiveExternalReportAuthority(
    sourceTool: string,
    expectedConnectorId: string | undefined,
    userId: string,
    connections?: AdapterContext['connections'],
    conversation?: any,
    planId?: string,
    signal?: AbortSignal,
  ): Promise<ExternalReportAuthorityBinding | undefined> {
    if (!this.pluginRegistry || !isExternalToolName(sourceTool)) {
      return undefined;
    }
    const hasExternalPlugin = this.pluginRegistry
      .list()
      .some((plugin) => (plugin.kind ?? (plugin.id === 'external' ? 'external' : 'native')) === 'external');
    if (!hasExternalPlugin) {
      return undefined;
    }
    const resolved = await this.pluginRegistry.resolveForPlugins(
      this.pluginRuntimeContext(userId, 'execution', connections, conversation, planId, signal),
      { kinds: new Set<PluginKind>(['external']), faultIsolate: false },
    );
    return extractLiveExternalReportAuthority(resolved.runtime, sourceTool, expectedConnectorId);
  }

  private async resolveRequestTextsForPlan(
    planId: string | undefined,
    convId: string | undefined,
  ): Promise<string[] | undefined> {
    if (!planId || !convId) {
      return undefined;
    }
    if (this.pool) {
      const { rows: origins } = await this.pool.query<{ id: string }>(
        `SELECT request.id FROM messages response JOIN messages request
         ON request.conv_id=response.conv_id AND request.id::text=response.metadata->>'replyToMessageId'
         WHERE response.conv_id=$1 AND response.role='assistant' AND response.metadata->>'planId'=$2
         AND request.role='user' ORDER BY response.created_at DESC LIMIT 1`,
        [convId, planId],
      );
      const origin = origins[0]?.id;
      const { rows } = await this.pool.query<ChatMessage & { id: string; metadata?: { type?: string } }>(
        `SELECT id, role, content, metadata FROM messages WHERE conv_id=$1
         AND created_at <= COALESCE((SELECT created_at FROM messages WHERE id=$3 AND conv_id=$1),
                                   (SELECT created_at FROM plans WHERE id=$2 AND conv_id=$1))
         AND role IN ('user','assistant') AND (metadata->>'type') IS DISTINCT FROM 'working_memory'
         ORDER BY created_at DESC, id DESC LIMIT 100`,
        [convId, planId, origin ?? null],
      );
      const history = rows.reverse().map((message) => ({
        ...message,
        content:
          message.role === 'assistant' &&
          ['plan', 'answer', 'refusal', 'schedule_proposal'].includes(message.metadata?.type ?? '')
            ? JSON.stringify({ kind: message.metadata!.type })
            : message.content,
      }));
      let current = origin ? history.findIndex((message) => message.id === origin) : history.length - 1;
      while (current >= 0 && history[current]!.role !== 'user') current--;
      return current >= 0
        ? relevantGroundingUserTexts(history.slice(0, current), history[current]!.content)
        : undefined;
    }
    if (this.msgRepo?.listMessages) {
      const rawRows = await this.msgRepo.listMessages(convId, 100, 'planning');
      const planMsg = [...rawRows]
        .reverse()
        .find((m) => m.role === 'assistant' && m.metadata?.type === 'plan' && m.metadata?.planId === planId);
      const origin =
        typeof planMsg?.metadata?.replyToMessageId === 'string'
          ? planMsg.metadata.replyToMessageId
          : undefined;
      const endIndex = planMsg ? rawRows.indexOf(planMsg) : rawRows.length - 1;
      const sliced = (endIndex >= 0 ? rawRows.slice(0, endIndex + 1) : rawRows).filter(
        (m) =>
          (m.role === 'user' || m.role === 'assistant') &&
          m.metadata?.type !== 'working_memory',
      );
      const history = sliced.map((message) => ({
        role: message.role as ChatMessage['role'],
        content:
          message.role === 'assistant' &&
          ['plan', 'answer', 'refusal', 'schedule_proposal'].includes(message.metadata?.type ?? '')
            ? JSON.stringify({ kind: message.metadata!.type })
            : message.content,
      }));
      let current = origin
        ? sliced.findIndex((message) => message.id === origin)
        : history.length - 1;
      while (current >= 0 && history[current]!.role !== 'user') current--;
      return current >= 0
        ? relevantGroundingUserTexts(history.slice(0, current), history[current]!.content)
        : undefined;
    }
    return undefined;
  }

  private async verifyPlanReportEvidence(
    planJson: any,
    options: {
      userId: string;
      workspaceId: string;
      expectedPlanHash?: string;
      planText?: string;
      requestTexts?: string[];
      conversation?: any;
      planId?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ valid: boolean; error?: string }> {
    const art =
      planJson?.reportEvidence && this.reportEvidenceStore
        ? this.reportEvidenceStore.getArtifact(planJson.reportEvidence.artifactId)
        : undefined;
    const isExternal = this.isExternalReportEvidence(planJson?.reportEvidence);
    const liveExternalAuthority = isExternal
      ? await this.resolveLiveExternalReportAuthority(
          String(planJson.reportEvidence.sourceTool ?? ''),
          planJson.reportEvidence.externalAuthority?.connectorId,
          options.userId,
          planJson.connections,
          options.conversation,
          options.planId,
          options.signal,
        )
      : undefined;

    return validateReportEvidenceBinding(planJson, {
      userId: options.userId,
      workspaceId: options.workspaceId,
      expectedPlanHash: options.expectedPlanHash,
      planText: options.planText,
      enforceReportGrounding: this.enforceReportGrounding,
      requestTexts: options.requestTexts,
      toolCatalog: mergeToolCatalogWithRuntime(this.toolCatalog),
      observedArtifact: art
        ? {
            id: art.id,
            kind: art.kind,
            ownerUserId: art.actorUserId,
            workspaceId: art.workspaceId ?? 'default',
            contentHash: art.contentHash,
            externalAuthority: art.externalAuthority,
            externalAuthorityHash: art.externalAuthorityHash,
          }
        : undefined,
      ...(isExternal
        ? {
            liveExternalAuthority,
            requireLiveExternalAuthority: true,
          }
        : {}),
    });
  }

  private wrapWithSourceDispatchGuard(
    adapter: AdapterExecutor,
    planId: string,
    step: PlanStep,
    dispatch: { userId: string; planHash: string } | undefined,
    scope: { workspaceMode?: string; workspaceId?: string | null },
  ): AdapterExecutor {
    const source = this.sourceSnapshots.get(planId);
    if (!source && !(dispatch && typeof this.planRepo.assertSourceDispatchAllowed === 'function')) {
      return adapter;
    }
    return {
      execute: async (tool: string, args: any, options?: Parameters<AdapterExecutor['execute']>[2]) => {
        const detached = structuredClone(args);
        const freeze = (value: any): any => {
          if (value && typeof value === 'object') {
            Object.values(value).forEach(freeze);
            Object.freeze(value);
          }
          return value;
        };
        freeze(detached);
        if (source && (/^(myslack|slack)\./.test(tool) || step.tool !== tool)) {
          throw Object.assign(new Error('SLACK_DISPATCH_BINDING_REQUIRED'), {
            category: 'AUTH_ERROR',
            details: { requestSent: false },
          });
        }
        await this.planRepo.assertSourceDispatchAllowed(
          planId,
          source?.userId ?? dispatch!.userId,
          source?.hash ?? dispatch!.planHash,
          step.id,
          tool,
          options?.signal,
          scope,
        );
        options?.signal?.throwIfAborted();
        return adapter.execute(tool, detached, options);
      },
    };
  }

  private async markExecutionFailed(planId: string, convId: string, err: unknown): Promise<void> {
    this.executionOutcomes.set(planId, { status: 'failed' });
    try {
      if (typeof this.planRepo.updatePlanStatus === 'function') {
        await this.planRepo.updatePlanStatus(planId, 'failed');
      }
    } catch (persistError) {
      console.error('Failed to persist failed plan status:', persistError);
    }
    this.emitExecution(convId, 'exec_done', {
      planId, status: 'failed', error: { message: err instanceof Error ? err.message : 'Execution persistence failed' },
    });
  }

  async getOwnedPlan(planId: string, userId: string): Promise<PlanRow & { conversation?: any }> {
    const plan = await this.planRepo.getPlan(planId, 'planning');
    if (!plan) throw Object.assign(new Error('Plan not found'), { status: 404 });
    if (!userId || !this.convRepo) throw Object.assign(new Error('Ownership verification unavailable'), { status: 403 });
    const conversation = await this.convRepo.getConversation(plan.conv_id);
    if (!conversation || conversation.user_id !== userId) {
      throw Object.assign(new Error('Forbidden: you do not own this plan'), { status: 403 });
    }
    if (conversation.workspace_mode === 'organization') {
      const workspaceId = typeof conversation.workspace_id === 'string' ? conversation.workspace_id.trim() : '';
      if (!workspaceId) {
        throw Object.assign(new Error('WORKSPACE_ACCESS_DENIED'), { status: 403 });
      }
      if (this.workspaceRepo) {
        const member = await this.workspaceRepo.findMember(workspaceId, userId);
        if (!member || member.status !== 'active') {
          throw Object.assign(new Error('WORKSPACE_ACCESS_DENIED'), { status: 403 });
        }
      }
    }
    if (isSlackSourceArtifact(plan) || plan.plan_json?.connections?.myslack) {
      if (!this.stepRepo) throw Object.assign(new Error('SLACK_EXECUTION_STORAGE_REQUIRED'), { status: 409 });
      const old = this.sourceSnapshots.get(planId);
      if (old && old.hash !== plan.plan_hash) throw Object.assign(new Error('SLACK_SOURCE_UNAVAILABLE'), { status: 409 });
      this.sourceSnapshots.set(planId, { hash: plan.plan_hash, userId });
    }
    return { ...plan, conversation };
  }

  async approveAndStart(
    planId: string,
    userId: string,
    options?: { planHash?: string },
  ): Promise<ApproveResult> {
    let planRow;
    try {
      planRow = await this.getOwnedPlan(planId, userId);
    } catch (err: any) {
      return { success: false, status: err.status || 500, error: err.message };
    }

    // Check expiration
    if (planRow.expires_at && new Date(planRow.expires_at).getTime() < Date.now()) {
      return {
        success: false,
        status: 410,
        error: 'Plan has expired',
      };
    }

    let planJson: any;
    try {
      planJson = typeof planRow.plan_json === 'string' ? JSON.parse(planRow.plan_json) : planRow.plan_json;
    } catch {
      return { success: false, status: 409, error: 'Plan integrity check failed' };
    }

    // End-to-end planHash verification (Task 1D) before integrity/guard checks
    const suppliedHash = options?.planHash;
    if (suppliedHash !== undefined) {
      const isValidFormat = typeof suppliedHash === 'string' && /^[0-9a-f]{64}$/.test(suppliedHash);
      const storedHash = typeof planRow.plan_hash === 'string' ? planRow.plan_hash : '';
      const isStoredValid = /^[0-9a-f]{64}$/.test(storedHash);
      const suppliedBuf = isValidFormat ? Buffer.from(suppliedHash, 'utf8') : null;
      const storedBuf = isStoredValid ? Buffer.from(storedHash, 'utf8') : null;
      if (
        !suppliedBuf ||
        !storedBuf ||
        suppliedBuf.length !== storedBuf.length ||
        !timingSafeEqual(suppliedBuf, storedBuf)
      ) {
        return {
          success: false,
          status: 409,
          code: 'PLAN_HASH_MISMATCH',
          error: 'PLAN_HASH_MISMATCH',
        };
      }
    } else {
      const hasApprovalRequiredPolicy =
        isPlainObject(planJson?.connections?.stepPolicies) &&
        Object.values(planJson.connections.stepPolicies).some(
          (policy: any) => isPlainObject(policy) && policy.requiresApproval === true,
        );
      const requiresPlanHash =
        this.runtimeMode === 'live' ||
        planHasPluginBindingsOrExternalSteps(planJson) ||
        hasApprovalRequiredPolicy;
      if (requiresPlanHash) {
        return {
          success: false,
          status: 400,
          code: 'PLAN_HASH_REQUIRED',
          error: 'PLAN_HASH_REQUIRED',
        };
      }
    }

    try {
      const planText = planRow.plan_text || JSON.stringify(planJson);
      const actualHash = createHash('sha256').update(planText).digest('hex');
      if (actualHash !== planRow.plan_hash || !isDeepStrictEqual(JSON.parse(planText), planJson)) {
        return { success: false, status: 409, error: 'Plan integrity check failed' };
      }
    } catch {
      return { success: false, status: 409, error: 'Plan integrity check failed' };
    }

    if (Array.isArray(planJson?.steps) && hasDeferredCalendarRecap(planJson.steps)) {
      return { success: false, status: 409, error: DEFERRED_CALENDAR_RECAP_ERROR };
    }

    const jiraG2ACheck = this.checkJiraG2APlanContainment(planJson);
    if (!jiraG2ACheck.ok) {
      return { success: false, status: 403, error: jiraG2ACheck.message };
    }

    // Everything that can fail is done before the approval CAS commits.
    const context = this.executionContext(userId, planJson?.connections, planRow.conversation);
    if (planJson?.reportEvidence || this.enforceReportGrounding) {
      const requestTexts = await this.resolveRequestTextsForPlan(planRow.id, planRow.conv_id);
      const evidenceCheck = await this.verifyPlanReportEvidence(planJson, {
        userId,
        workspaceId: context.workspaceId ?? 'default',
        expectedPlanHash: planRow.plan_hash,
        planText: planRow.plan_text || undefined,
        requestTexts,
        conversation: planRow.conversation,
        planId: planRow.id,
      });
      if (!evidenceCheck.valid) {
        return {
          success: false,
          status: 409,
          error: evidenceCheck.error || 'Report evidence verification failed',
        };
      }
    }
    const steps: PlanStep[] = planJson?.steps || [];
    const requiredPermissions = {
      browse: true,
      createIssue: steps.some((s) => s.tool === 'myjira.create_issue'),
      addComment: steps.some((s) => s.tool === 'myjira.add_comment'),
      editIssue: steps.some((s) => s.tool === 'myjira.update_issue'),
      transitionIssue: steps.some((s) => s.tool === 'myjira.transition_issue'),
    };

    // Recheck Jira connection authority if present
    let jiraGuard: PlanJiraGuard | undefined;
    if (planJson?.connections?.myjira) {
      const pool = this.pool ?? (this.planRepo as any).pool;
      if (!pool) {
        return { success: false, status: 503, error: 'Database authority unavailable' };
      }
      const jiraCheck = await validateJiraApprovalBinding(pool, planJson.connections.myjira, {
        verifier: this.jiraNativeVerifier,
        requiredPermissions,
      });
      if (!jiraCheck.valid) {
        return {
          success: false,
          status: jiraCheck.status,
          error: jiraCheck.reason,
        };
      }
      const myjira = planJson.connections.myjira;
      jiraGuard = {
        workspaceId: myjira.workspaceId,
        workspaceVersion: myjira.workspaceVersion,
        membershipVersion: myjira.membershipVersion,
        identityVersion: myjira.identityVersion,
        grantId: myjira.grantId,
      };
    }

    if (planJson?.connections?.myslack) {
      const runtime = isBoundSlackExecutableWritePlan(planJson, userId) ? this.slackWrite : this.slackRead;
      if (!runtime || !this.stepRepo) return { success: false, status: 409, error: 'SLACK_READ_UNAVAILABLE' };
      try {
        await runtime.assertApproval({ planId, planHash: planRow.plan_hash, userId, steps: planJson.steps, bindings: planJson.connections.myslack });
      } catch {
        return { success: false, status: 409, error: 'SLACK_READ_POLICY_DENIED' };
      }
    }

    let existingStepRows: ExecutionStepRow[] = [];
    if (typeof this.stepRepo?.listSteps === 'function') {
      try {
        existingStepRows = await this.stepRepo.listSteps(planId, 'planning');
      } catch (err: any) {
        return {
          success: false,
          status: 503,
          code: 'STEP_STATE_LOOKUP_FAILED',
          error: err?.message || 'Failed to read persisted execution steps',
        };
      }
    }
    if (
      planRow.status === 'pending' &&
      existingStepRows.some((r) => r.status === 'running' || r.status === 'unknown')
    ) {
      return {
        success: false,
        status: 409,
        error: 'Pending plan has non-terminal persisted execution steps',
      };
    }
    const preCompletedStepIds = new Set<string>(
      existingStepRows
        .filter((r) => r.status === 'succeeded' || r.status === 'completed')
        .map((r) => r.step_id),
    );
    const verifiedHash = suppliedHash ?? planRow.plan_hash;
    const pluginCheck = await this.revalidatePlanPluginsForExecution(
      planJson,
      userId,
      planRow.conversation,
      planId,
      planRow.conv_id,
      { completedStepIds: preCompletedStepIds },
    );
    if (!pluginCheck.ok) {
      if (pluginCheck.status === 503) {
        return {
          success: false,
          status: 503,
          ...(pluginCheck.code ? { code: pluginCheck.code } : {}),
          error: pluginCheck.reason,
        };
      }
      if (
        pluginCheck.requiresRepreview === true &&
        planRow.status === 'pending' &&
        existingStepRows.length === 0 &&
        typeof this.planRepo.supersedePendingForRepreview === 'function'
      ) {
        let superseded = false;
        try {
          superseded = await this.planRepo.supersedePendingForRepreview(planId, verifiedHash, userId);
        } catch (err: any) {
          return {
            success: false,
            status: 503,
            code: 'REPREVIEW_PERSIST_FAILED',
            error: err?.message || 'Failed to persist superseded state for re-preview',
          };
        }
        if (!superseded) {
          const latest = await this.planRepo.getPlan(planId, 'planning').catch(() => null);
          const alreadyExecutedOrActive = Boolean(
            latest && EXECUTION_PLAN_STATUSES.includes(latest.status),
          );
          return {
            success: false,
            status: 409,
            ...(pluginCheck.code ? { code: pluginCheck.code } : {}),
            error:
              latest && latest.status !== 'pending'
                ? `Plan is already ${latest.status}; ${pluginCheck.reason}`
                : pluginCheck.reason,
            ...(!alreadyExecutedOrActive ? { repreviewRequired: true } : {}),
            superseded: latest?.status === 'superseded',
          };
        }
        return {
          success: false,
          status: 409,
          ...(pluginCheck.code ? { code: pluginCheck.code } : {}),
          error: `${pluginCheck.reason}. Bản xem trước cũ đã hết hiệu lực; vui lòng tạo bản xem trước mới để duyệt lại.`,
          repreviewRequired: true,
          superseded: true,
        };
      }
      return {
        success: false,
        status: 409,
        ...(pluginCheck.code ? { code: pluginCheck.code } : {}),
        error: pluginCheck.reason,
      };
    }

    // 1. Optimistic Locking: only succeeds if current status is 'pending', plan_hash matches, and not expired
    const approved = await this.planRepo.approvePlan(planId, verifiedHash, userId, jiraGuard);
    if (!approved) {
      return {
        success: false,
        status: 409,
        error: 'Plan is already approved, rejected, expired, or Jira authority conflict',
      };
    }

    const convId = planRow.conv_id;

    this.clearPlanEvents(convId, planId);

    // Emit exec_start
    this.emitExecution(convId, 'exec_start', { planId });

    // Launch background execution
    this.queuedStarts.add(planId);
    setImmediate(async () => {
      if (context.connections?.myjira) {
        const pool = this.pool ?? (this.planRepo as any).pool;
        if (pool) {
          const startCheck = await validateJiraApprovalBinding(pool, context.connections.myjira, {
            verifier: this.jiraNativeVerifier,
            requiredPermissions,
          });
          if (!startCheck.valid) {
            this.queuedStarts.delete(planId);
            await this.markExecutionFailed(planId, convId, new Error(`Queued execution aborted: ${startCheck.reason}`));
            return;
          }
        }
      }

      const run = this.executePlan(
        convId,
        planId,
        steps,
        userId,
        context,
        verifiedHash,
        planRow.conversation,
        planJson,
      );
      this.activeRuns.set(planId, run);
      this.queuedStarts.delete(planId);
      run.catch((err) => {
        this.emitExecution(convId, 'error', {
          planId,
          message: err?.message || 'Unexpected execution error',
        });
      }).finally(() => {
        if (this.activeRuns.get(planId) === run) this.activeRuns.delete(planId);
        this.stopRequests.delete(planId);
      });
    });

    return {
      success: true,
      status: 200,
      planId,
    };
  }

  private buildController(convId: string, planId: string, steps: PlanStep[], dbIds: Map<string, string>, context: AdapterContext, initialStates?: Record<string, StepState>, dispatch?: {userId: string; planHash: string}, conversation?: any, planJson?: any) {
    const stepLeaseMap = context.stepLeaseMap ?? new Map<string, string>();
    context.stepLeaseMap = stepLeaseMap;
    let cachedTurnSourcesPromise:
      | Promise<
          | { ok: true; sources: ReadonlySet<SourceKind> }
          | { ok: false; code: 'PROVENANCE_LOOKUP_FAILED'; reason: string }
        >
      | null = null;
    let cachedRequestTextsPromise: Promise<string[] | undefined> | null = null;
    const writePlan=dispatch&&isBoundSlackExecutableWritePlan({kind:'plan',thinking:'',summary:'',warnings:[],steps,connections:context.connections},dispatch.userId);
    const writeSnapshot:SlackExecutionSnapshot|undefined=writePlan&&dispatch?{planId,planHash:dispatch.planHash,userId:dispatch.userId,steps,bindings:context.connections!.myslack!}:undefined;
    const slackSnapshot:SlackExecutionSnapshot|undefined=!writePlan&&context.connections?.myslack&&dispatch?{planId,planHash:dispatch.planHash,userId:dispatch.userId,steps,bindings:context.connections.myslack,
      outputOrigins:Object.fromEntries(Object.entries(initialStates??{}).filter(([,s])=>s.status==='succeeded').map(([id])=>[id,'persisted' as const]))}:undefined;
    const controller = new ExecutionController({
      // The executor keeps its interface; who runs and which connection was previewed travel in this closure.
      runner: {
        executeStep: async (step: PlanStep, outputs: StepOutputs, runOptions?: ExecuteStepOptions) => {
          const stepStartTime = Date.now();
          const stepPolicies = context.connections?.stepPolicies;

          if (planJson && this.isExternalReportEvidence(planJson.reportEvidence)) {
            const requestTexts = await (cachedRequestTextsPromise ??= this.resolveRequestTextsForPlan(planId, convId));
            const liveCheck = await this.verifyPlanReportEvidence(planJson, {
              userId: context.userId ?? dispatch?.userId ?? '',
              workspaceId: context.workspaceId ?? 'default',
              requestTexts,
              conversation,
              planId,
              signal: runOptions?.signal,
            });
            if (!liveCheck.valid) {
              return {
                stepId: step.id,
                status: 'failed',
                output: null,
                error: {
                  category: 'AUTH_ERROR',
                  message: liveCheck.error || 'External report authority drift before dispatch',
                  details: { requestSent: false, code: 'EXTERNAL_REPORT_AUTHORITY_DRIFT' },
                },
                durationMs: Date.now() - stepStartTime,
              };
            }
          }

          let resolvedRuntime: MergedPluginRuntime | undefined;
          let resolvedRuntimeCtx: PluginRuntimeContext | undefined;
          let stepCatalog: ReadonlyMap<string, ToolDefinition> | undefined = this.toolCatalog;

          const turnSourcesRes = await (cachedTurnSourcesPromise ??= this.resolvePlanTurnSources(
            { steps, connections: context.connections },
            planId,
            convId,
          ));
          if (!turnSourcesRes.ok) {
            cachedTurnSourcesPromise = null;
            return {
              stepId: step.id,
              status: 'failed',
              output: null,
              error: {
                category: 'NETWORK',
                message: turnSourcesRes.reason || 'Failed to read plan turn provenance',
                details: { requestSent: false, code: turnSourcesRes.code },
              },
              durationMs: Date.now() - stepStartTime,
            };
          }
          const turnSources = turnSourcesRes.sources;
          const backfillCompletedStepIds = new Set<string>(outputs.keys());
          const backfillSkippedStepIds = new Set<string>();
          for (const state of Object.values(controller.getAllStepStates())) {
            if (state.status === 'succeeded') {
              backfillCompletedStepIds.add(state.stepId);
            } else if (state.status === 'skipped') {
              backfillSkippedStepIds.add(state.stepId);
            }
          }
          const stepPluginCheck = await resolveAndValidateExecutionPlugins(
            this.pluginRegistry,
            { kind: 'plan', steps, connections: context.connections },
            () =>
              this.pluginRuntimeContext(
                context.userId ?? dispatch?.userId ?? '',
                'execution',
                context.connections,
                conversation,
                planId,
                runOptions?.signal,
              ),
            step,
            {
              completedStepIds: new Set(outputs.keys()),
              enforceAllStepArgsResolved: true,
              computeExpectedRequiresApprovalByStepId: this.makeApprovalExpectationResolver(
                steps,
                turnSources,
                backfillCompletedStepIds,
                stepPolicies as Record<string, unknown> | undefined,
                backfillSkippedStepIds,
              ),
            },
          );
          if (!stepPluginCheck.ok) {
            return {
              stepId: step.id,
              status: 'failed',
              output: null,
              error: {
                category: stepPluginCheck.isAbort ? 'NETWORK' : 'AUTH_ERROR',
                message: `${stepPluginCheck.code}: ${stepPluginCheck.reason}`,
                details: { requestSent: false, code: stepPluginCheck.code },
              },
              durationMs: Date.now() - stepStartTime,
            };
          }
          if (!stepPluginCheck.skipped && stepPluginCheck.runtime) {
            resolvedRuntime = stepPluginCheck.runtime;
            resolvedRuntimeCtx = stepPluginCheck.runtimeCtx;
            const merged = new Map<string, ToolDefinition>(this.toolCatalog ?? []);
            for (const [name, def] of resolvedRuntime.toolMap) {
              merged.set(name, def);
            }
            stepCatalog = merged;
          }

          return new StepRunner({
            slackWrite: writeSnapshot && this.slackWrite ? (s, signal) => this.slackWrite!.execute(writeSnapshot, s, signal) : undefined,
            slackSnapshot,
            slackDispatchGuard: slackSnapshot && this.slackRead ? this.slackRead.guard(slackSnapshot) : undefined,
            catalog: stepCatalog,
            stepPolicies,
            getBoundAdapter: resolvedRuntime
              ? async ({ toolName, bindingKey, stepId }) => {
                  if (stepId !== step.id || toolName !== step.tool) {
                    throw Object.assign(new Error('BOUND_ADAPTER_TARGET_MISMATCH'), {
                      category: 'AUTH_ERROR',
                      details: { requestSent: false },
                    });
                  }
                  const pinnedPolicy =
                    stepPolicies && Object.hasOwn(stepPolicies, step.id)
                      ? stepPolicies[step.id]
                      : undefined;
                  if (!pinnedPolicy || pinnedPolicy.bindingKey !== bindingKey) {
                    throw Object.assign(new Error('PINNED_BINDING_KEY_MISMATCH'), {
                      category: 'AUTH_ERROR',
                      details: { requestSent: false },
                    });
                  }
                  const pinnedBinding =
                    context.connections?.bindings &&
                    Object.hasOwn(context.connections.bindings, bindingKey)
                      ? context.connections.bindings[bindingKey]
                      : undefined;
                  const effectiveRawWorkspaceMode: WorkspaceMode | undefined =
                    resolvedRuntimeCtx && Object.hasOwn(resolvedRuntimeCtx, 'rawWorkspaceMode')
                      ? resolvedRuntimeCtx.rawWorkspaceMode
                      : conversation?.workspace_mode === 'personal' ||
                          conversation?.workspace_mode === 'organization' ||
                          conversation?.workspace_mode === 'legacy'
                        ? conversation.workspace_mode
                        : undefined;
                  const execCtx: PluginExecutionContext = {
                    userId: context.userId,
                    workspaceMode: resolvedRuntimeCtx?.workspaceMode ?? context.workspaceMode ?? 'legacy',
                    ...(effectiveRawWorkspaceMode !== undefined
                      ? { rawWorkspaceMode: effectiveRawWorkspaceMode }
                      : {}),
                    workspaceId: resolvedRuntimeCtx?.workspaceId ?? context.workspaceId ?? null,
                    phase: 'execution',
                    actorId: context.userId,
                    conversationId: convId,
                    planId,
                    stepId: step.id,
                    repo: typeof (step as any).repo === 'string' ? (step as any).repo : context.repo,
                    stepLeaseMap: context.stepLeaseMap,
                    binding: pinnedBinding,
                    stepPolicy: pinnedPolicy,
                    connections: context.connections,
                    signal: runOptions?.signal,
                  };
                  const adapter = await resolvedRuntime!.createAdapter(bindingKey, execCtx);
                  return this.wrapWithSourceDispatchGuard(adapter, planId, step, dispatch, {
                    workspaceMode: context.workspaceMode,
                    workspaceId: context.workspaceId ?? null,
                  });
                }
              : undefined,
            getAdapter: async (serviceName) => {
              if (serviceName === 'myslack') {
                if (!this.slackRead || !slackSnapshot) throw new Error('SLACK_READ_UNAVAILABLE');
                return this.slackRead.adapter(slackSnapshot.userId);
              }
              const stepContext = typeof (step as any).repo === 'string' ? { ...context, repo: (step as any).repo } : context;
              if (resolvedRuntime?.pluginKindByTool.get(step.tool) === 'native') {
                const nativeBindingKey = resolvedRuntime.toolBindings[step.tool];
                if (nativeBindingKey) {
                  const pinnedNativeBinding = stepContext.connections?.bindings?.[nativeBindingKey];
                  const effectiveRawWorkspaceMode: WorkspaceMode | undefined =
                    resolvedRuntimeCtx && Object.hasOwn(resolvedRuntimeCtx, 'rawWorkspaceMode')
                      ? resolvedRuntimeCtx.rawWorkspaceMode
                      : conversation?.workspace_mode === 'personal' ||
                          conversation?.workspace_mode === 'organization' ||
                          conversation?.workspace_mode === 'legacy'
                        ? conversation.workspace_mode
                        : undefined;
                  const execCtx: PluginExecutionContext = {
                    userId: stepContext.userId,
                    workspaceMode: resolvedRuntimeCtx?.workspaceMode ?? stepContext.workspaceMode ?? 'legacy',
                    ...(effectiveRawWorkspaceMode !== undefined
                      ? { rawWorkspaceMode: effectiveRawWorkspaceMode }
                      : {}),
                    workspaceId: resolvedRuntimeCtx?.workspaceId ?? stepContext.workspaceId ?? null,
                    runtimeMode: this.runtimeMode,
                    phase: 'execution',
                    actorId: stepContext.userId,
                    conversationId: convId,
                    planId,
                    stepId: step.id,
                    repo: stepContext.repo,
                    stepLeaseMap: stepContext.stepLeaseMap,
                    ...(pinnedNativeBinding ? { binding: pinnedNativeBinding } : {}),
                    connections: stepContext.connections,
                    signal: runOptions?.signal,
                  };
                  const adapter = await resolvedRuntime.createAdapter(nativeBindingKey, execCtx);
                  return this.wrapWithSourceDispatchGuard(adapter, planId, step, dispatch, {
                    workspaceMode: stepContext.workspaceMode,
                    workspaceId: stepContext.workspaceId ?? null,
                  });
                }
              }
              const adapter = await this.adapterFactory.getAdapterForService(serviceName, stepContext);
              return this.wrapWithSourceDispatchGuard(adapter, planId, step, dispatch, {
                workspaceMode: stepContext.workspaceMode,
                workspaceId: stepContext.workspaceId ?? null,
              });
            },
          }).executeStep(step, outputs, runOptions);
        },
      },
      steps, initialStates,
      onStepUpdate: async (stepId, state) => {
        const dbId = dbIds.get(stepId);
        const leaseId =
          stepLeaseMap.get(stepId) ??
          (state.output as any)?._leaseId ??
          (state.output as any)?._receipt?.leaseId;

        const stepDef = steps.find((s) => s.id === stepId);
        const isGuardedJiraStep = Boolean(
          (stepDef?.tool.startsWith('myjira.') && stepDef?.tool !== 'myjira.list_sites') ||
          (context.connections?.myjira && stepDef?.tool.includes('jira.') && !stepDef?.tool.includes('list_sites'))
        );

        if (isGuardedJiraStep && state.status === 'succeeded' && !leaseId) {
          if (dbId && this.stepRepo) {
            await this.stepRepo.updateStepStatus(dbId, 'failed', null, {
              message: 'Không tìm thấy lease ủy quyền Jira cho bước thực thi',
            });
          }
          this.emitExecution(convId, 'exec_step', {
            planId,
            stepId,
            status: 'failed',
            output: null,
            error: { message: 'Không tìm thấy lease ủy quyền Jira cho bước thực thi' },
          });
          throw new Error('Missing authorization lease for Jira execution step');
        }

        if (state.status === 'succeeded' && leaseId && this.jiraLeaseManager) {
          const streamBuffer = new JiraStreamBuffer({
            revalidateLease: (id, opts) => this.jiraLeaseManager!.revalidateLease(id),
            withLockedLease: (id, action, opts) =>
              this.jiraLeaseManager!.withLockedLease(id, (client, val) => action(val), opts),
          });
          streamBuffer.bufferDelta({
            planId,
            stepId,
            status: state.status,
            output: state.output,
            error: state.error,
          });
          try {
            await streamBuffer.flushOnStepComplete(leaseId, async (delta) => {
              if (dbId && this.stepRepo) {
                await this.stepRepo.updateStepStatus(dbId, delta.status, delta.output, delta.error);
              }
              this.emitExecution(convId, 'exec_step', delta);
            });
          } catch (err: any) {
            if (dbId && this.stepRepo) {
              await this.stepRepo.updateStepStatus(dbId, 'failed', null, {
                message: 'Quyền Jira đã bị thu hồi sau khi thực thi',
              });
            }
            this.emitExecution(convId, 'exec_step', {
              planId,
              stepId,
              status: 'failed',
              output: null,
              error: { message: 'Quyền Jira đã bị thu hồi sau khi thực thi' },
            });
            throw err;
          }
          return;
        }

        if (dbId && this.stepRepo) {
          const saved=slackSnapshot&&state.status==='succeeded'&&steps.find(s=>s.id===stepId)?.tool.startsWith('myslack.')
            ? await this.slackRead!.persist(dbId,state.output,slackSnapshot,stepId)
            : await this.stepRepo.updateStepStatus(dbId,state.status,state.output,state.error);
          if(isSlackSourceArtifact(saved)&&saved.status!==state.status)throw new Error('SLACK_SOURCE_UNAVAILABLE');
        }
        this.emitExecution(convId, 'exec_step', {
          planId, stepId, status: state.status, output: state.output, error: state.error,
        });
      },
    });
    return controller;
  }

  private async restoreController(plan: PlanRow, userId: string, stepId: string, action: 'retry' | 'skip' | 'continue') {
    if (!['partial', 'reconciliation_required'].includes(plan.status) || !this.stepRepo?.listSteps || !this.planRepo.claimRecovery) {
      throw recoveryConflict('Reconciliation required: execution controller is unavailable');
    }
    const { steps, connections } = verifiedRecoveryPlan(plan);
    if (hasDeferredCalendarRecap(steps)) {
      throw recoveryConflict(DEFERRED_CALENDAR_RECAP_ERROR);
    }
    const rawPlanJson = typeof plan.plan_json === 'string' ? JSON.parse(plan.plan_json) : plan.plan_json;
    const jiraG2ACheck = this.checkJiraG2APlanContainment({ ...rawPlanJson, steps, connections });
    if (!jiraG2ACheck.ok) {
      throw Object.assign(new Error(jiraG2ACheck.message), { status: 403, code: jiraG2ACheck.code });
    }
    if (connections?.myjira) {
      const pool = this.pool ?? (this.planRepo as any).pool;
      if (pool) {
        const requiredPermissions = {
          browse: true,
          createIssue: steps.some((s) => s.tool === 'myjira.create_issue'),
          addComment: steps.some((s) => s.tool === 'myjira.add_comment'),
          editIssue: steps.some((s) => s.tool === 'myjira.update_issue'),
          transitionIssue: steps.some((s) => s.tool === 'myjira.transition_issue'),
        };
        const recoveryCheck = await validateJiraApprovalBinding(pool, connections.myjira, {
          verifier: this.jiraNativeVerifier,
          requiredPermissions,
        });
        if (!recoveryCheck.valid) {
          throw recoveryConflict(`Recovery denied: ${recoveryCheck.reason}`);
        }
      }
    }
    if (plan.plan_json?.connections?.myslack) {
      const runtime = isBoundSlackExecutableWritePlan(plan.plan_json, userId) ? this.slackWrite : this.slackRead;
      if (!runtime) throw recoveryConflict('SLACK_READ_UNAVAILABLE');
      await runtime.assertApproval({
        planId: plan.id,
        planHash: plan.plan_hash,
        userId,
        steps,
        bindings: plan.plan_json.connections.myslack,
      });
    }
    let existingRecoveryRows: ExecutionStepRow[];
    try {
      existingRecoveryRows = await this.stepRepo.listSteps(plan.id, 'planning');
    } catch (err: any) {
      throw Object.assign(
        new Error(err?.message || 'Failed to read persisted execution steps'),
        { status: 503, code: 'STEP_STATE_LOOKUP_FAILED' },
      );
    }
    // P1-01: enforce stop-only for ACCEPTED_ASYNC and external unknown steps before plugin revalidation or recovery CAS
    const before = restoredProgress(steps, existingRecoveryRows);
    validateRecoveryAction(plan.status, before.states, stepId, action, steps);
    const recoveryCompletedStepIds = new Set<string>(
      existingRecoveryRows
        .filter((row) => row.status === 'succeeded' || row.status === 'completed')
        .map((row) => row.step_id),
    );
    const recoverySkippedStepIds = new Set<string>(
      existingRecoveryRows
        .filter((row) => row.status === 'skipped')
        .map((row) => row.step_id),
    );
    if (action === 'skip' && stepId) {
      recoverySkippedStepIds.add(stepId);
    }
    const fullRecoveryPlan = { ...rawPlanJson, steps, connections };
    if (this.isExternalReportEvidence(fullRecoveryPlan.reportEvidence)) {
      const requestTexts = await this.resolveRequestTextsForPlan(plan.id, plan.conv_id);
      const recoveryEvidence = await this.verifyPlanReportEvidence(fullRecoveryPlan, {
        userId,
        workspaceId:
          (plan as any).conversation?.workspace_id ??
          connections?.myjira?.workspaceId ??
          'default',
        expectedPlanHash: plan.plan_hash,
        planText: plan.plan_text || undefined,
        requestTexts,
        conversation: (plan as any).conversation,
        planId: plan.id,
      });
      if (!recoveryEvidence.valid) {
        throw recoveryConflict(`Recovery denied: ${recoveryEvidence.error || 'Report evidence invalid'}`);
      }
    }
    const pluginRecoveryCheck = await this.revalidatePlanPluginsForExecution(
      fullRecoveryPlan,
      userId,
      (plan as any).conversation,
      plan.id,
      plan.conv_id,
      { completedStepIds: recoveryCompletedStepIds, skippedStepIds: recoverySkippedStepIds },
    );
    if (!pluginRecoveryCheck.ok) {
      if (pluginRecoveryCheck.status === 503) {
        throw Object.assign(new Error(pluginRecoveryCheck.reason), {
          status: 503,
          ...(pluginRecoveryCheck.code ? { code: pluginRecoveryCheck.code } : {}),
        });
      }
      throw recoveryConflict(`Recovery denied: ${pluginRecoveryCheck.reason}`);
    }
    // Callers checked ownership with getOwnedPlan; claimRecovery checks it again in SQL.
    const context = this.executionContext(userId, connections, (plan as any).conversation);
    if (!await this.planRepo.claimRecovery(plan, userId, 'executing')) {
      throw recoveryConflict('Execution changed or recovery is already running');
    }
    try {
      // Read progress after the CAS: a stale request must not replay an earlier snapshot.
      const saved = restoredProgress(steps, await this.stepRepo.listSteps(plan.id,'planning'));
      validateRecoveryAction(plan.status, saved.states, stepId, action, steps);
      const controller = this.buildController(plan.conv_id, plan.id, steps, saved.dbIds, context, saved.states, {userId, planHash: plan.plan_hash}, (plan as any).conversation, fullRecoveryPlan);
      this.activeControllers.set(plan.id, controller);
      return controller;
    } catch (error) {
      await this.markExecutionFailed(plan.id, plan.conv_id, error);
      throw error;
    }
  }

  private async loadStage1DeferredPlanContext(
    convId: string,
    planId: string,
  ): Promise<{
    deferred?: DeferredExternalReportTarget;
    provenance?: SourceKind[];
    replyToMessageId?: string;
  }> {
    let meta: any = null;
    if (this.pool) {
      try {
        const { rows } = await this.pool.query<{ metadata: any }>(
          `SELECT metadata
           FROM messages
           WHERE conv_id = $1
             AND role = 'assistant'
             AND metadata->>'type' = 'plan'
             AND metadata->>'planId' = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [convId, planId],
        );
        meta = rows[0]?.metadata ?? null;
      } catch {
        meta = null;
      }
    }
    if (!meta && this.msgRepo?.listMessages) {
      try {
        const rows = await this.msgRepo.listMessages(convId, 100, 'planning');
        const found = [...rows]
          .reverse()
          .find((m) => m.role === 'assistant' && m.metadata?.type === 'plan' && m.metadata?.planId === planId);
        meta = found?.metadata ?? null;
      } catch {
        meta = null;
      }
    }
    if (typeof meta === 'string') {
      try {
        meta = JSON.parse(meta);
      } catch {
        meta = null;
      }
    }
    if (!meta || typeof meta !== 'object') {
      return {};
    }
    const deferred = isPlainObject(meta.deferredReportTarget)
      ? (meta.deferredReportTarget as DeferredExternalReportTarget)
      : undefined;
    const provenance = sanitizeMetadataProvenance(meta.provenance) ?? undefined;
    const replyToMessageId =
      typeof meta.replyToMessageId === 'string' ? meta.replyToMessageId : undefined;
    return { deferred, provenance, replyToMessageId };
  }

  private async maybeEmitDeferredStage2ReportPlan(
    convId: string,
    planId: string,
    planHash: string | undefined,
    userId: string,
    context: AdapterContext,
    conversation: any,
    stepStates: Record<string, StepState>,
  ): Promise<void> {
    const { deferred, provenance, replyToMessageId } = await this.loadStage1DeferredPlanContext(convId, planId);
    if (!deferred || deferred.version !== 1) {
      return;
    }

    const emitStage2Refusal = async (reason: string) => {
      const msgWriter = this.msgRepo ?? (this.pool ? new MessageRepo(this.pool) : undefined);
      await msgWriter
        ?.createMessage(convId, 'assistant', `Từ chối yêu cầu: ${reason}`, {
          type: 'refusal',
          reason,
          provenance: sanitizeMetadataProvenance([...(provenance ?? ['user']), 'external']) ?? ['unknown'],
          ...(replyToMessageId ? { replyToMessageId } : {}),
        })
        .catch(() => undefined);
      this.sseManager?.emitEvent(convId, 'refusal', {
        conversationId: convId,
        reason,
      });
      this.sseManager?.emitEvent(convId, 'agent_state', {
        conversationId: convId,
        state: 'idle',
      });
    };

    if (
      !deferred.sourceStepId ||
      !deferred.sourceTool ||
      !isExternalToolName(deferred.sourceTool) ||
      !Array.isArray(deferred.stage2Steps) ||
      deferred.stage2Steps.length === 0 ||
      !Array.isArray(deferred.targets) ||
      deferred.targets.length === 0
    ) {
      await emitStage2Refusal('Kế hoạch báo cáo chặng 2 không hợp lệ.');
      return;
    }
    if (planHash && deferred.sourcePlanHash && deferred.sourcePlanHash !== planHash) {
      await emitStage2Refusal('Kế hoạch đọc nguồn chặng 1 không khớp chữ ký bảo mật.');
      return;
    }
    const stage1State = stepStates[deferred.sourceStepId];
    if (!stage1State || stage1State.status !== 'succeeded') {
      await emitStage2Refusal('Bước đọc dữ liệu nguồn chặng 1 chưa hoàn tất thành công.');
      return;
    }
    if (!this.reportEvidenceStore) {
      await emitStage2Refusal('Không có kho lưu bằng chứng báo cáo trên máy chủ.');
      return;
    }

    let rendered: ReturnType<typeof renderExternalReport>;
    try {
      rendered = renderExternalReport(deferred.sourceTool, stage1State.output, {
        sourceLabel: deferred.sourceLabel,
      });
    } catch (err) {
      await emitStage2Refusal(
        err instanceof Error
          ? `Không thể tổng hợp báo cáo từ kết quả chặng 1: ${err.message}`
          : 'Không thể tổng hợp báo cáo từ kết quả chặng 1.',
      );
      return;
    }

    const prefix = typeof deferred.requestedPrefix === 'string' ? deferred.requestedPrefix : '';
    const finalText =
      prefix && !rendered.text.startsWith(prefix) ? `${prefix}\n${rendered.text}` : rendered.text;

    const stage1BindingKey = context.connections?.stepPolicies?.[deferred.sourceStepId]?.bindingKey;
    const stage1Binding = stage1BindingKey
      ? context.connections?.bindings?.[stage1BindingKey]
      : undefined;
    const expectedStage1ConnectorId =
      stage1Binding?.credentialBinding?.connectorId ??
      (typeof stage1Binding?.connectorId === 'string' ? stage1Binding.connectorId : undefined) ??
      (stage1BindingKey ? (extractExternalConnectorUuid(stage1BindingKey) ?? undefined) : undefined);

    const liveAuthority = await this.resolveLiveExternalReportAuthority(
      deferred.sourceTool,
      expectedStage1ConnectorId,
      userId,
      context.connections,
      conversation,
      planId,
    );
    if (!liveAuthority || !isValidExternalReportAuthorityBinding(liveAuthority)) {
      await emitStage2Refusal(
        'Không thể xác minh chứng chỉ hoặc chính sách kết nối ngoài sau khi đọc dữ liệu chặng 1.',
      );
      return;
    }
    const externalAuthorityHash = computeExternalReportAuthorityHash(liveAuthority);

    const artifact = this.reportEvidenceStore.createArtifact({
      kind: 'external_report',
      sourceTool: deferred.sourceTool,
      sourceLabel: deferred.sourceLabel,
      items: rendered.items,
      renderedText: finalText,
      actor: {
        userId,
        workspaceId: context.workspaceId ?? 'default',
      },
      externalAuthority: liveAuthority,
    });

    const stage2Steps: PlanStep[] = structuredClone(deferred.stage2Steps).map((step) => {
      const nextArgs = isPlainObject(step.args) ? { ...step.args } : {};
      for (const target of deferred.targets) {
        if (target.stepId === step.id) {
          nextArgs[target.argument] = artifact.renderedText;
        }
      }
      return {
        ...step,
        args: nextArgs,
        dependsOn: Array.isArray(step.dependsOn)
          ? step.dependsOn.filter((dep) => dep !== deferred.sourceStepId)
          : [],
      };
    });

    const primaryTarget = deferred.targets[deferred.targets.length - 1]!;
    let stage2Plan: PlanResponse = {
      kind: 'plan',
      thinking: deferred.stage2Thinking || 'Send verified external report',
      summary: deferred.stage2Summary || deferred.sourceLabel,
      steps: stage2Steps,
      warnings: [],
      ...(deferred.stage2Connections
        ? { connections: structuredClone(deferred.stage2Connections) }
        : {}),
      reportEvidence: {
        artifactId: artifact.id,
        kind: 'external_report',
        stepId: primaryTarget.stepId,
        argument: primaryTarget.argument,
        sourceTool: deferred.sourceTool,
        sourceLabel: deferred.sourceLabel,
        readAt: artifact.createdAt,
        itemCount: rendered.itemCount,
        coverage: rendered.coverage,
        contentHash: artifact.contentHash,
        ...(deferred.workItemDisposition
          ? { workItemDisposition: deferred.workItemDisposition }
          : {}),
        externalAuthority: liveAuthority,
        externalAuthorityHash,
      },
    };

    const stage2TurnSources = new Set<SourceKind>(
      sanitizeMetadataProvenance([...(provenance ?? ['user']), 'external']) ?? [
        'user',
        'external',
      ],
    );

    let stage2CatalogMap = mergeToolCatalogWithRuntime(this.toolCatalog);
    let stage2TerminalOnlyTools: ReadonlySet<string> | undefined;
    let stage2ApprovedDefinitionHashes: ReadonlyMap<string, string> | undefined;
    if (this.pluginRegistry) {
      try {
        const nativeIds = resolveNativePluginIds(this.nativePluginIds, this.pluginRegistry);
        stage2Plan = await bindPlanWithScopedRegistry(
          stage2Plan,
          this.pluginRegistry,
          () =>
            this.pluginRuntimeContext(
              userId,
              'planning',
              stage2Plan.connections,
              conversation,
            ),
          {
            computeApprovalRequiredStepIds: (_tools, runtimeToolMap, runtime) => {
              const merged = mergeToolCatalogWithRuntime(this.toolCatalog, runtimeToolMap);
              return requiredApprovals(stage2Plan.steps, merged, stage2TurnSources, {
                nativePluginIds: nativeIds,
                isExternalReadAllowed: (tool) => {
                  if (!this.isExternalReadAllowed) return false;
                  const approvedDefinitionHash = runtime?.approvedDefinitionHashes.get(tool.name);
                  if (isExternalToolName(tool.name, tool.service) && !approvedDefinitionHash) {
                    return false;
                  }
                  return (
                    this.isExternalReadAllowed(
                      tool,
                      runtime ? { approvedDefinitionHash } : undefined,
                    ) === true
                  );
                },
              });
            },
          },
        );
        const runtimeRes = await this.pluginRegistry.resolveForPlugins(
          this.pluginRuntimeContext(userId, 'planning', stage2Plan.connections, conversation),
          { kinds: new Set<PluginKind>(['native', 'external', 'legacy_bridge']), faultIsolate: true },
        );
        stage2CatalogMap = mergeToolCatalogWithRuntime(this.toolCatalog, runtimeRes.runtime.toolMap);
        stage2ApprovedDefinitionHashes = runtimeRes.runtime.approvedDefinitionHashes;
        if (runtimeRes.runtime.terminalOnlyTools.size > 0) {
          stage2TerminalOnlyTools = runtimeRes.runtime.terminalOnlyTools;
        }
      } catch (err) {
        await emitStage2Refusal(
          err instanceof Error ? err.message : 'Không thể ràng buộc kết nối cho kế hoạch gửi báo cáo chặng 2.',
        );
        return;
      }
    }

    const stage2ApprovalRequiredIds = requiredApprovals(
      stage2Plan.steps,
      stage2CatalogMap,
      stage2TurnSources,
      {
        nativePluginIds: resolveNativePluginIds(this.nativePluginIds, this.pluginRegistry),
        isExternalReadAllowed: (tool) => {
          if (!this.isExternalReadAllowed) return false;
          const approvedDefinitionHash = stage2ApprovedDefinitionHashes?.get(tool.name);
          if (isExternalToolName(tool.name, tool.service) && !approvedDefinitionHash) {
            return false;
          }
          return (
            this.isExternalReadAllowed(
              tool,
              stage2ApprovedDefinitionHashes ? { approvedDefinitionHash } : undefined,
            ) === true
          );
        },
      },
    );
    const stage2ValidationClone: PlanResponse = {
      ...stage2Plan,
      steps: stage2Plan.steps.map((step) => {
        if (!isPlainObject(step.args) || !Object.hasOwn(step.args, 'approvedSource')) {
          return step;
        }
        const def = stage2CatalogMap.get(step.tool);
        if (def?.inputSchema?.properties && Object.hasOwn(def.inputSchema.properties, 'approvedSource')) {
          return step;
        }
        const { approvedSource: _serverPinned, ...restArgs } = step.args;
        return { ...step, args: restArgs };
      }),
    };
    const stage2PlanValidation = validatePlan(
      JSON.stringify(stage2ValidationClone),
      [...stage2CatalogMap.values()],
      {
        reportEvidenceStore: this.reportEvidenceStore,
        approvalRequiredStepIds: stage2ApprovalRequiredIds,
        ...(deferred.userTexts ? { reportUserTexts: deferred.userTexts } : {}),
        ...(stage2TerminalOnlyTools ? { terminalOnlyTools: stage2TerminalOnlyTools } : {}),
      },
    );
    if (!stage2PlanValidation.valid) {
      await emitStage2Refusal(
        `Kế hoạch báo cáo chặng 2 không hợp lệ (${stage2PlanValidation.layer}): ${stage2PlanValidation.error}`,
      );
      return;
    }

    const stage2Text = JSON.stringify(stage2Plan);
    const stage2Hash = createHash('sha256').update(stage2Text).digest('hex');

    const verifyStage2 = await validateReportEvidenceBinding(stage2Plan, {
      userId,
      workspaceId: context.workspaceId ?? 'default',
      expectedPlanHash: stage2Hash,
      planText: stage2Text,
      enforceReportGrounding: true,
      requestTexts: deferred.userTexts,
      toolCatalog: stage2CatalogMap,
      observedArtifact: {
        id: artifact.id,
        kind: artifact.kind,
        ownerUserId: artifact.actorUserId,
        workspaceId: artifact.workspaceId ?? 'default',
        contentHash: artifact.contentHash,
        externalAuthority: artifact.externalAuthority,
        externalAuthorityHash: artifact.externalAuthorityHash,
      },
      liveExternalAuthority: liveAuthority,
      requireLiveExternalAuthority: true,
    });
    if (!verifyStage2.valid) {
      await emitStage2Refusal(
        verifyStage2.error || 'Bằng chứng báo cáo chặng 2 không hợp lệ.',
      );
      return;
    }

    const stage2Labels = deferred.stage2ResourceLabels ?? {};
    const savedStage2 = await this.planRepo.createPlan({
      convId,
      planJson: stage2Plan,
      planText: stage2Text,
      planHash: stage2Hash,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      resourceLabels: stage2Labels,
    });
    const effectiveHash =
      typeof savedStage2.plan_hash === 'string' && savedStage2.plan_hash.length > 0
        ? savedStage2.plan_hash
        : stage2Hash;

    const msgWriter = this.msgRepo ?? (this.pool ? new MessageRepo(this.pool) : undefined);
    await msgWriter?.createMessage(convId, 'assistant', `Kế hoạch: ${stage2Plan.summary}`, {
      type: 'plan',
      planId: savedStage2.id,
      planHash: effectiveHash,
      plan: stage2Plan,
      resourceLabels: stage2Labels,
      provenance: [...stage2TurnSources],
      ...(replyToMessageId ? { replyToMessageId } : {}),
    });

    this.sseManager?.emitEvent(convId, 'plan_preview', {
      conversationId: convId,
      planId: savedStage2.id,
      planHash: effectiveHash,
      plan: stage2Plan,
      resourceLabels: stage2Labels,
    });
    this.sseManager?.emitEvent(convId, 'agent_state', {
      conversationId: convId,
      state: 'waiting_for_approval',
    });
  }

  private async safelyEmitDeferredStage2ReportPlan(
    convId: string,
    planId: string,
    planHash: string | undefined,
    userId: string,
    context: AdapterContext,
    conversation: any,
    stepStates: Record<string, StepState>,
  ): Promise<void> {
    try {
      await this.maybeEmitDeferredStage2ReportPlan(
        convId,
        planId,
        planHash,
        userId,
        context,
        conversation,
        stepStates,
      );
    } catch (err: any) {
      // Stage 1 is already persisted as 'completed' and exec_done was emitted; never revert Stage 1 or emit a duplicate exec_done.
      this.sseManager?.emitEvent(convId, 'error', {
        conversationId: convId,
        planId,
        message: err?.message || 'Không thể phát hành kế hoạch chặng 2 sau khi hoàn tất chặng 1.',
      });
      this.sseManager?.emitEvent(convId, 'agent_state', {
        conversationId: convId,
        state: 'idle',
      });
    }
  }

  private async executePlan(
    convId: string,
    planId: string,
    steps: PlanStep[],
    userId: string,
    context: AdapterContext,
    planHash?: string,
    conversation?: any,
    planJson?: any,
  ): Promise<void> {
    try {
      if (this.stopRequests.has(planId)) return;
      const stepDbIdMap = new Map<string, string>();
      const initialStates: Record<string, StepState> = Object.create(null);
      if (this.stepRepo) {
        const existingRows =
          typeof this.stepRepo.listSteps === 'function'
            ? await this.stepRepo.listSteps(planId, 'planning')
            : [];
        const existingByStepId = new Map(existingRows.map((row) => [row.step_id, row]));
        for (const step of steps) {
          const existing = existingByStepId.get(step.id);
          if (existing) {
            if (existing.tool !== step.tool) {
              throw new Error(
                `Existing execution step '${step.id}' tool '${existing.tool}' mismatches plan tool '${step.tool}'`,
              );
            }
            stepDbIdMap.set(step.id, existing.id);
            if (
              existing.status === 'succeeded' ||
              existing.status === 'completed' ||
              existing.status === 'skipped'
            ) {
              initialStates[step.id] = {
                stepId: step.id,
                status: existing.status === 'completed' ? 'succeeded' : existing.status,
                output: existing.output_json,
                error: existing.error_json,
              };
            } else if (existing.status === 'unknown' || existing.status === 'running') {
              throw new Error(
                `Cannot execute plan with non-terminal step '${step.id}' in status '${existing.status}'`,
              );
            } else if (existing.status === 'failed') {
              initialStates[step.id] = {
                stepId: step.id,
                status: 'failed',
                output: existing.output_json,
                error: existing.error_json,
              };
            }
          } else {
            const created = await this.stepRepo.createStep({
              planId, stepId: step.id, tool: step.tool, argsJson: step.args || {}, requestedBy: userId,
            });
            stepDbIdMap.set(step.id, created.id);
          }
        }
      }

      if (this.stopRequests.has(planId)) return;

      const controller = this.buildController(
        convId,
        planId,
        steps,
        stepDbIdMap,
        context,
        Object.keys(initialStates).length > 0 ? initialStates : undefined,
        planHash ? { userId, planHash } : undefined,
        conversation,
        planJson,
      );
      this.activeControllers.set(planId, controller);
      const summary = await controller.runUntilPause();
      await this.planRepo.updatePlanStatus(planId, summary.status);
      this.executionOutcomes.set(planId, { status: summary.status, pausedStepId: summary.pausedAtStepId });
      this.emitExecution(convId, 'exec_done', { planId, ...summary });
      if (summary.status === 'completed') {
        await this.safelyEmitDeferredStage2ReportPlan(
          convId,
          planId,
          planHash,
          userId,
          context,
          conversation,
          controller.getAllStepStates(),
        );
      }
    } catch (err: any) {
      await this.markExecutionFailed(planId, convId, err);
    }
  }

  async retryStep(planId: string, stepId: string, userId: string): Promise<any> {
    return this.continueStep(planId, stepId, userId, 'retry');
  }

  async skipStep(planId: string, stepId: string, userId: string): Promise<any> {
    return this.continueStep(planId, stepId, userId, 'skip');
  }

  private async requiresSlackPostReconcile(planRow: PlanRow, userId: string, stepId?: string): Promise<boolean> {
    if (!isBoundSlackExecutableWritePlan(planRow.plan_json, userId)) return false;
    if (isBoundSlackWritePlan(planRow.plan_json, userId)) return true;
    const steps: PlanStep[] = Array.isArray(planRow.plan_json?.steps) ? planRow.plan_json.steps : [];
    if (stepId && steps.find((s) => s.id === stepId)?.tool === 'myslack.chat_postMessage') return true;
    const rows = this.stepRepo ? await this.stepRepo.listSteps(planRow.id, 'planning') : [];
    return rows.some((r) => r.tool === 'myslack.chat_postMessage' && r.status !== 'pending');
  }

  async continueExecution(planId: string, userId: string): Promise<any> {
    const plan = await this.getOwnedPlan(planId, userId);
    const planJsonForCheck = typeof plan.plan_json === 'string' ? JSON.parse(plan.plan_json) : plan.plan_json;
    const jiraG2ACheck = this.checkJiraG2APlanContainment(planJsonForCheck);
    if (!jiraG2ACheck.ok) {
      throw Object.assign(new Error(jiraG2ACheck.message), { status: 403, code: jiraG2ACheck.code });
    }
    if (await this.requiresSlackPostReconcile(plan, userId)) throw recoveryConflict('SLACK_POST_RECONCILE_REQUIRED');
    if (this.activeRuns.has(planId) || this.activeControllers.get(planId)?.isExecuting()) {
      throw recoveryConflict('Execution is already running');
    }
    const controller = await this.restoreController(plan, userId, '', 'continue');
    const recoveryContext = this.executionContext(
      userId,
      planJsonForCheck?.connections,
      (plan as any).conversation,
    );
    this.executionOutcomes.delete(planId);
    this.emitExecution(plan.conv_id, 'exec_start', { planId });
    const run = (async () => {
      try {
        const summary = await controller.runUntilPause();
        await this.planRepo.updatePlanStatus(planId, summary.status);
        this.executionOutcomes.set(planId, { status: summary.status, pausedStepId: summary.pausedAtStepId });
        this.emitExecution(plan.conv_id, 'exec_done', { planId, ...summary });
        if (summary.status === 'completed') {
          await this.safelyEmitDeferredStage2ReportPlan(
            plan.conv_id,
            planId,
            plan.plan_hash,
            userId,
            recoveryContext,
            (plan as any).conversation,
            controller.getAllStepStates(),
          );
        }
        return summary;
      } catch (err) {
        await this.markExecutionFailed(planId, plan.conv_id, err);
        throw err;
      }
    })();
    this.activeRuns.set(planId, run);
    try { return await run; }
    finally { if (this.activeRuns.get(planId) === run) this.activeRuns.delete(planId); }
  }

  private async continueStep(planId: string, stepId: string, userId: string, action: 'retry' | 'skip'): Promise<any> {
    let planRow = await this.getOwnedPlan(planId, userId);
    const planJsonForCheck = typeof planRow.plan_json === 'string' ? JSON.parse(planRow.plan_json) : planRow.plan_json;
    const jiraG2ACheck = this.checkJiraG2APlanContainment(planJsonForCheck);
    if (!jiraG2ACheck.ok) {
      throw Object.assign(new Error(jiraG2ACheck.message), { status: 403, code: jiraG2ACheck.code });
    }
    // Include the preceding run's plan-status write in the serialization boundary.
    const priorRun = this.activeRuns.get(planId);
    if (priorRun) {
      await priorRun.catch(() => undefined);
      planRow = await this.getOwnedPlan(planId, userId);
    }
    if (await this.requiresSlackPostReconcile(planRow, userId, stepId)) {
      throw recoveryConflict('SLACK_POST_RECONCILE_REQUIRED');
    }
    const status = this.executionOutcomes.get(planId)?.status || planRow.status;
    if (['completed', 'stopped', 'failed', 'pending', 'rejected', 'superseded', 'expired'].includes(status)) {
      throw Object.assign(new Error('Cannot continue a terminal execution'), { status: 409 });
    }
    const verifiedSteps = verifiedRecoverySteps(planRow);
    let controller = this.activeControllers.get(planId);
    if (controller?.isStopped()) {
      this.activeControllers.delete(planId);
      controller = undefined;
    }
    const reuseController=Boolean(controller);
    if (!controller) controller = await this.restoreController(planRow, userId, stepId, action);
    if (controller.isExecuting()) {
      throw Object.assign(new Error('Execution is already running'), { status: 409 });
    }
    validateRecoveryAction(status, controller.getAllStepStates(), stepId, action, verifiedSteps);
    if (reuseController) {
      if (this.isExternalReportEvidence(planJsonForCheck?.reportEvidence)) {
        const reuseContext = this.executionContext(
          userId,
          planJsonForCheck?.connections,
          (planRow as any).conversation,
        );
        const requestTexts = await this.resolveRequestTextsForPlan(planRow.id, planRow.conv_id);
        const recoveryEvidence = await this.verifyPlanReportEvidence(planJsonForCheck, {
          userId,
          workspaceId: reuseContext.workspaceId ?? 'default',
          expectedPlanHash: planRow.plan_hash,
          planText: planRow.plan_text || undefined,
          requestTexts,
          conversation: (planRow as any).conversation,
          planId: planRow.id,
        });
        if (!recoveryEvidence.valid) {
          throw recoveryConflict(
            `Recovery denied: ${recoveryEvidence.error || 'Report evidence invalid'}`,
          );
        }
      }
      const states = controller.getAllStepStates();
      const reuseCompletedStepIds = new Set<string>(
        Object.values(states)
          .filter((s) => s.status === 'succeeded')
          .map((s) => s.stepId),
      );
      const reuseSkippedStepIds = new Set<string>(
        Object.values(states)
          .filter((s) => s.status === 'skipped')
          .map((s) => s.stepId),
      );
      if (action === 'skip' && stepId) {
        reuseSkippedStepIds.add(stepId);
      }
      const pluginRecoveryCheck = await this.revalidatePlanPluginsForExecution(
        planJsonForCheck,
        userId,
        (planRow as any).conversation,
        planId,
        planRow.conv_id,
        { completedStepIds: reuseCompletedStepIds, skippedStepIds: reuseSkippedStepIds },
      );
      if (!pluginRecoveryCheck.ok) {
        if (pluginRecoveryCheck.status === 503) {
          throw Object.assign(new Error(pluginRecoveryCheck.reason), {
            status: 503,
            ...(pluginRecoveryCheck.code ? { code: pluginRecoveryCheck.code } : {}),
          });
        }
        throw recoveryConflict(`Recovery denied: ${pluginRecoveryCheck.reason}`);
      }
      if (planRow.plan_json?.connections?.myslack) {
        const runtime = isBoundSlackExecutableWritePlan(planRow.plan_json, userId) ? this.slackWrite : this.slackRead;
        if (!runtime) throw recoveryConflict('SLACK_READ_UNAVAILABLE');
        await runtime.assertApproval({
          planId,
          planHash: planRow.plan_hash,
          userId,
          steps: planRow.plan_json.steps,
          bindings: planRow.plan_json.connections.myslack,
        });
      }
      if (typeof this.planRepo.claimRecovery === 'function') {
        if (!(await this.planRepo.claimRecovery(planRow, userId, 'executing'))) {
          throw recoveryConflict('Execution changed or recovery is already running');
        }
      }
    }
    this.executionOutcomes.delete(planId);
    const convId = planRow?.conv_id || '';
    const run = (async () => {
      let summary;
      try {
        summary = action === 'retry'
          ? await controller.retryStep(stepId)
          : await controller.skipStepAndContinue(stepId);
      } catch (err) {
        if (controller.getStepState(stepId)?.error === err) await this.markExecutionFailed(planId, convId, err);
        throw err;
      }
      try {
        await this.planRepo.updatePlanStatus(planId, summary.status);
      } catch (err) {
        await this.markExecutionFailed(planId, convId, err);
        throw err;
      }
      this.executionOutcomes.set(planId, { status: summary.status, pausedStepId: summary.pausedAtStepId });
      if (convId && this.sseManager) {
        this.emitExecution(convId, 'exec_done', {
          planId,
          status: summary.status,
          pausedAtStepId: summary.pausedAtStepId,
          error: summary.error,
        });
      }
      if (summary.status === 'completed' && convId) {
        const stageContext = this.executionContext(
          userId,
          planJsonForCheck?.connections,
          (planRow as any).conversation,
        );
        await this.safelyEmitDeferredStage2ReportPlan(
          convId,
          planId,
          planRow.plan_hash,
          userId,
          stageContext,
          (planRow as any).conversation,
          controller.getAllStepStates(),
        );
      }
      return summary;
    })();
    this.activeRuns.set(planId, run);
    try {
      return await run;
    } finally {
      if (this.activeRuns.get(planId) === run) this.activeRuns.delete(planId);
    }
  }

  async stop(planId: string, userId: string): Promise<any> {
    const planRow = await this.getOwnedPlan(planId, userId);
    const status = this.executionOutcomes.get(planId)?.status || planRow.status;
    if (['completed', 'stopped', 'failed', 'pending', 'rejected', 'superseded', 'expired'].includes(status)) {
      throw Object.assign(new Error('Cannot stop a terminal execution'), { status: 409 });
    }
    let controller = this.activeControllers.get(planId);
    if (controller?.isStopped()) {
      this.activeControllers.delete(planId);
      controller = undefined;
    }
    // No provider operation is active after restart or once paused at reconciliation_required.
    // Stop only closes the plan; UNKNOWN step rows remain intact, including for missing/corrupt snapshots.
    const isIdleReconciliation = Boolean(
      controller && !controller.isExecuting() && status === 'reconciliation_required' && planRow.status === 'reconciliation_required',
    );
    if (
      (isIdleReconciliation || (!controller && ['partial', 'reconciliation_required'].includes(planRow.status)))
      && (this.planRepo.claimRecovery || controller)
    ) {
      if (this.planRepo.claimRecovery) {
        if (!await this.planRepo.claimRecovery(planRow, userId, 'stopped')) throw recoveryConflict('Execution changed or recovery is already running');
      } else {
        try {
          await this.planRepo.updatePlanStatus(planId, 'stopped');
        } catch (err) {
          await this.markExecutionFailed(planId, planRow.conv_id, err);
          throw err;
        }
      }
      await controller?.stop();
      this.executionOutcomes.set(planId, { status: 'stopped' });
      this.emitExecution(planRow.conv_id, 'exec_done', { planId, status: 'stopped' });
      return { status: 'stopped' };
    }
    if (!controller) {
      if (!this.queuedStarts.has(planId) && !this.activeRuns.has(planId)) {
        throw Object.assign(new Error('Reconciliation required: execution controller is unavailable'), { status: 409 });
      }
      this.stopRequests.add(planId);
      try {
        await this.planRepo.updatePlanStatus(planId, 'stopped');
      } catch (err) {
        await this.markExecutionFailed(planId, planRow.conv_id, err);
        throw err;
      }
      this.executionOutcomes.set(planId, { status: 'stopped' });
      this.emitExecution(planRow.conv_id, 'exec_done', { planId, status: 'stopped' });
      return { status: 'stopped' };
    }
    const run = this.activeRuns.get(planId);
    await controller.stop();
    if (run) await run;
    const settled = this.executionOutcomes.get(planId);
    if (settled && ['completed', 'failed', 'stopped', 'reconciliation_required'].includes(settled.status)) {
      return settled;
    }
    const uncertain = Object.values(controller.getAllStepStates()).find((state) => state.status === 'unknown');
    const summary = uncertain
      ? { status: 'reconciliation_required', pausedStepId: uncertain.stepId }
      : { status: 'stopped' };
    try {
      await this.planRepo.updatePlanStatus(planId, summary.status);
    } catch (err) {
      await this.markExecutionFailed(planId, planRow.conv_id, err);
      throw err;
    }
    this.executionOutcomes.set(planId, summary);
    this.emitExecution(planRow.conv_id, 'exec_done', { planId, ...summary });
    return summary;
  }

  getExecutionStatus(planId: string): { status: string; pausedStepId?: string } | null {
    const outcome = this.executionOutcomes.get(planId);
    if (outcome) return outcome;
    const controller = this.activeControllers.get(planId);
    if (!controller) {
      return null;
    }
    if (controller.isExecuting()) {
      return { status: 'executing' };
    }
    const states = controller.getAllStepStates();
    const allSteps = Object.values(states);
    const uncertain = allSteps.find((s) => s.status === 'unknown');
    if (uncertain) {
      return { status: 'reconciliation_required', pausedStepId: uncertain.stepId };
    }
    const failed = allSteps.find((s) => s.status === 'failed');
    if (failed) {
      return { status: 'partial', pausedStepId: failed.stepId };
    }
    const allDone = allSteps.every((s) => s.status === 'succeeded' || s.status === 'skipped');
    if (allDone) {
      return { status: 'completed' };
    }
    return { status: 'executing' };
  }

  async reconcileSlackPost(planId:string,stepId:string,userId:string){
    const plan=await this.getOwnedPlan(planId,userId);
    if(!this.slackWrite||!this.stepRepo||!isBoundSlackExecutableWritePlan(plan.plan_json,userId)||this.activeRuns.has(planId)||this.activeControllers.get(planId)?.isExecuting())throw recoveryConflict('SLACK_POST_RECONCILE_UNAVAILABLE');
    const rows=await this.stepRepo.listSteps(planId),row=rows.find(r=>r.step_id===stepId);
    const validRows=isBoundSlackWritePlan(plan.plan_json,userId)?rows.length===1:rows.length===plan.plan_json.steps.length&&rows.every(r=>r.step_id===stepId?r.status==='unknown':r.status==='succeeded');
    if(!validRows||!row||row.status!=='unknown'||row.tool!=='myslack.chat_postMessage')throw recoveryConflict('SLACK_POST_RECONCILE_UNAVAILABLE');
    let output;try{output=await this.slackWrite.reconcile({planId,planHash:plan.plan_hash,userId,steps:plan.plan_json.steps,bindings:plan.plan_json.connections.myslack},stepId);}catch{throw recoveryConflict('SLACK_WRITE_UNKNOWN');}
    try{await this.stepRepo.completeSlackPostReconciliation(planId,stepId,userId,plan.plan_hash,output,
      c=>this.slackWrite!.assertCompletion({planId,planHash:plan.plan_hash,userId,steps:plan.plan_json.steps,bindings:plan.plan_json.connections.myslack},stepId,c));}catch{throw recoveryConflict('SLACK_WRITE_UNKNOWN');}
    this.activeControllers.delete(planId);this.executionOutcomes.set(planId,{status:'completed'});
    this.emitExecution(plan.conv_id,'exec_done',{planId,status:'completed'});return {status:'completed',output};
  }

  async getLatestExecutionSnapshot(convId: string, userId: string) {
    const conversation = await this.convRepo?.getConversation(convId);
    if (!conversation) throw Object.assign(new Error('Conversation not found'), { status: 404 });
    if (conversation.user_id !== userId) throw Object.assign(new Error('Forbidden'), { status: 403 });
    if (conversation.workspace_mode === 'organization') {
      const workspaceId = typeof conversation.workspace_id === 'string' ? conversation.workspace_id.trim() : '';
      if (!workspaceId) {
        throw Object.assign(new Error('WORKSPACE_ACCESS_DENIED'), { status: 403 });
      }
      if (this.workspaceRepo) {
        const member = await this.workspaceRepo.findMember(workspaceId, userId);
        if (!member || member.status !== 'active') {
          throw Object.assign(new Error('WORKSPACE_ACCESS_DENIED'), { status: 403 });
        }
      }
    }
    let plan = await this.planRepo.getLatestExecutedPlan(convId);
    if (!plan) throw Object.assign(new Error('No execution found'), { status: 404 });
    const sourceSnapshot=isSlackSourceArtifact(plan)?await this.planRepo.getSourceExecutionSnapshot(plan.id):undefined;
    if(sourceSnapshot)plan=sourceSnapshot.plan;
    const parsed = readableRecoveryPlan(plan);
    const execution = await this.getExecutionStatusDurable(plan.id);
    const rows = sourceSnapshot?.steps ?? (this.stepRepo ? await this.stepRepo.listSteps(plan.id) : []);
    const order = new Map<string, number>((parsed?.steps ?? []).map((step: PlanStep, index: number) => [step.id, index]));
    rows.sort((a, b) => (order.get(a.step_id) ?? Infinity) - (order.get(b.step_id) ?? Infinity));
    let recoveryActions: string[] = [];
    if (execution && !['completed', 'stopped', 'failed'].includes(execution.status)) {
      recoveryActions = ['stop'];
      try {
        const verifiedSteps = verifiedRecoverySteps(plan);
        const progress = restoredProgress(verifiedSteps, rows);
        const stopOnlyUnknown = findStopOnlyUnknownStep(progress.states, verifiedSteps);
        const paused = execution.pausedStepId ? progress.states[execution.pausedStepId] : undefined;
        if (stopOnlyUnknown) recoveryActions = ['stop'];
        else if (paused?.status === 'unknown') recoveryActions = ['skip', 'stop'];
        else if (paused?.status === 'failed' && execution.status === 'partial') recoveryActions = ['retry', 'skip', 'stop'];
        else {
          validateRecoveryAction(plan.status, progress.states, '', 'continue', verifiedSteps);
          recoveryActions = ['continue', 'stop'];
        }
      } catch { /* Invalid or unstarted progress can still be stopped. */ }
    }
    if(isBoundSlackExecutableWritePlan(parsed,userId)&&rows.some(r=>r.status==='unknown'&&r.tool==='myslack.chat_postMessage'))recoveryActions=this.slackWrite?['slack-reconcile','stop']:['stop'];
    return {
      plan: { ...parsed, id: plan.id, convId: plan.conv_id, status: plan.status, resourceLabels: plan.resource_labels ?? {} },
      execution,
      steps: rows.map(row => ({ stepId: row.step_id, tool: row.tool, status: row.status, output: row.output_json,
        error: row.error_json, startedAt: row.started_at, completedAt: row.completed_at, durationMs: row.duration_ms })),
      recoveryActions,
    };
  }

  async getExecutionStatusDurable(planId: string): Promise<{ status: string; pausedStepId?: string } | null> {
    const current = this.getExecutionStatus(planId);
    if (current) return current;
    const plan = await this.planRepo.getPlan(planId);
    if (!plan || ['pending', 'rejected', 'superseded', 'expired'].includes(plan.status)) return null;
    if (['approved', 'executing', 'stopping', 'partial', 'unknown', 'reconciliation_required'].includes(plan.status)) {
      const steps = this.stepRepo ? await this.stepRepo.listSteps(planId) : [];
      const planJson = readableRecoveryPlan(plan);
      // Repository order is lexical (step_10 precedes step_2); recovery follows
      // the approved plan's order and prioritizes uncertain results over failures.
      const order = new Map<string, number>((planJson?.steps ?? []).map((step: PlanStep, index: number) => [step.id, index]));
      steps.sort((a, b) => (order.get(a.step_id) ?? Infinity) - (order.get(b.step_id) ?? Infinity));
      const uncertain = steps.find(step => step.status === 'unknown' || step.status === 'running');
      if (uncertain) return { status: 'reconciliation_required', pausedStepId: uncertain.step_id };
      const failed = steps.find(step => step.status === 'failed');
      if (plan.status === 'partial' && failed) return { status: 'partial', pausedStepId: failed.step_id };
      return { status: 'reconciliation_required' };
    }
    return { status: plan.status };
  }
}
