import type pg from 'pg';
import type { CredentialRepo } from '../db/repositories/credential-repo.js';
import type { RunCalendarDigest } from '../services/schedules/calendar-digest-runner.js';
import { ScheduleService, type ScheduleServiceOptions } from '../services/schedules/schedule-service.js';
import type { FetchOrgSheetsMetadataFn } from '../services/schedules/sheets-digest-candidate.js';
import { ScheduleRunner, reconcileScheduleRuns, type ExecuteDigestRun, type ExecuteSlackDigestRun, type PlanRun, type RunGenericDigest } from '../services/schedules/schedule-runner.js';
import { createGenericDigestRunner, type GenericDigestRunnerDeps } from '../services/schedules/generic-digest-runner.js';
import type { GenericDigestBindingResolver } from '../services/schedules/generic-digest-candidate.js';
import type { PluginRegistry } from '../services/plugins/registry.js';
import {
  SheetsDigestRunner,
  type SheetsDigestRunnerOptions,
  type SheetsDigestV1CompatPolicy,
  type SheetsDigestV2Mode,
} from '../services/schedules/sheets-digest-runner.js';
import type { RunGithubDigest } from '../services/schedules/github-digest-runner.js';
import type { RunTrelloDigest } from '../services/schedules/trello-digest-runner.js';
import type { RunNotionDigest } from '../services/schedules/notion-digest-runner.js';
import type { RunJiraDigestExecutorFn } from '../services/schedules/jira-digest-runner.js';

export function isSheetsDigestEmitV2Enabled(options?: { emitV2?: boolean }): boolean {
  if (typeof options?.emitV2 === 'boolean') return options.emitV2;
  const raw = process.env.SHEETS_DIGEST_EMIT_V2?.trim().toLowerCase();
  if (raw === 'true' || raw === '1' || raw === 'on') return true;
  if (raw === 'false' || raw === '0' || raw === 'off') return false;
  return false;
}

export interface ScheduleRuntimeOptions {
  enabled: boolean;
  /** Null when running on memory storage: schedules need PostgreSQL. */
  pool: pg.Pool | null;
  timeZone: string;
  encryptionKey?: string;
  gmailOAuthClientId?: string;
  mycalendarOAuthClientId?: string;
  mysheetsOAuthClientId?: string;
  /** Plans one run. Until SCHED-02 connects the planner, every run fails without calling a model. */
  planRun?: PlanRun;
  runDigest?: RunCalendarDigest | RunGithubDigest;
  runGithubDigest?: RunGithubDigest;
  runTrelloDigest?: RunTrelloDigest;
  runNotionDigest?: RunNotionDigest;
  runJiraDigest?: RunJiraDigestExecutorFn;
  jiraLlmEgressEnabled?: boolean;
  verifyNotionSource?: ScheduleServiceOptions['verifyNotionSource'];
  jiraConnection?: ScheduleServiceOptions['jiraConnection'];
  getAdapter?: ScheduleServiceOptions['getAdapter'];
  executeDigestRun?: ExecuteDigestRun;
  executeSlackDigestRun?: ExecuteSlackDigestRun;
  emit?: (convId: string, event: string, payload: unknown) => unknown;
  now?: () => Date;
  credentialRepo?: CredentialRepo;
  mysheetsEnabled?: boolean;
  emitV2?: boolean;
  /** Feature gate for creating new V1 generic digest schedules (existing V1 schedules remain manageable when false). */
  genericDigestCreateEnabled?: boolean;
  pluginRegistry?: Pick<PluginRegistry, 'get' | 'list'>;
  getPluginRegistry?: () => Pick<PluginRegistry, 'get' | 'list'> | undefined;
  genericDigestBindingResolver?: GenericDigestBindingResolver;
  getGenericDigestBindingResolver?: () => GenericDigestBindingResolver | undefined;
  runGenericDigest?: RunGenericDigest;
  getGenericDigestRunner?: () => RunGenericDigest | undefined;
  summarizeGenericDigestWithAi?: GenericDigestRunnerDeps['summarizeWithAi'];
  isGenericDigestAiSummaryAllowed?: GenericDigestRunnerDeps['isAiSummaryAllowed'];
  fetchOrgSheetsMetadata?: FetchOrgSheetsMetadataFn;
  sheetsDigestV2Mode?: SheetsDigestV2Mode;
  sheetsDigestV1CompatPolicy?: SheetsDigestV1CompatPolicy;
  sheetsDigestRunner?: SheetsDigestRunner;
  createSheetsDigestAdapter?: SheetsDigestRunnerOptions['createAdapter'];
  summarizeSheetsDigestWithAi?: SheetsDigestRunnerOptions['summarizeWithAi'];
}

const notConnected: PlanRun = async () => { throw new Error('Chưa nối planner'); };

/** The scheduler and its service, or nothing when SCHEDULES_ENABLED is off or PostgreSQL is missing. */
export function createScheduleRuntime(options: ScheduleRuntimeOptions) {
  if (!options.enabled || !options.pool) return undefined;
  const { pool, timeZone } = options;
  const getPluginRegistry = () => options.pluginRegistry ?? options.getPluginRegistry?.();
  const getGenericDigestBindingResolver = () =>
    options.genericDigestBindingResolver ?? options.getGenericDigestBindingResolver?.();
  const getGenericDigestRunner = (): RunGenericDigest | undefined => {
    const explicit = options.runGenericDigest ?? options.getGenericDigestRunner?.();
    if (explicit) return explicit;
    const registry = getPluginRegistry();
    if (!registry) return undefined;
    const bindingResolver = getGenericDigestBindingResolver();
    return createGenericDigestRunner({
      pool,
      pluginRegistry: registry,
      ...(bindingResolver ? { bindingResolver } : {}),
      ...(options.summarizeGenericDigestWithAi ? { summarizeWithAi: options.summarizeGenericDigestWithAi } : {}),
      ...(options.isGenericDigestAiSummaryAllowed ? { isAiSummaryAllowed: options.isGenericDigestAiSummaryAllowed } : {}),
      ...(options.now ? { now: options.now } : {}),
    }).runGenericDigest;
  };
  // Each needs the other; the arrows resolve after both exist.
  const service: ScheduleService = new ScheduleService({
    pool,
    timeZone,
    runner: { planNow: (runId) => runner.planNow(runId) },
    credentialRepo: options.credentialRepo,
    verifyNotionSource: options.verifyNotionSource,
    jiraConnection: options.jiraConnection,
    encryptionKey: options.encryptionKey,
    gmailOAuthClientId: options.gmailOAuthClientId,
    mycalendarOAuthClientId: options.mycalendarOAuthClientId,
    mysheetsOAuthClientId: options.mysheetsOAuthClientId,
    mysheetsEnabled: options.mysheetsEnabled,
    emitV2: options.emitV2,
    genericDigestCreateEnabled: options.genericDigestCreateEnabled ?? false,
    getPluginRegistry,
    getGenericDigestBindingResolver,
    ...(options.now ? { clock: options.now } : {}),
    fetchOrgSheetsMetadata: options.fetchOrgSheetsMetadata,
    getAdapter: options.getAdapter,
  });
  const sheetsDigestRunner =
    options.sheetsDigestRunner ??
    (options.credentialRepo && options.encryptionKey && options.createSheetsDigestAdapter
      ? new SheetsDigestRunner({
          pool,
          repo: service.repo,
          credentialRepo: options.credentialRepo,
          encryptionKey: options.encryptionKey,
          gmailOAuthClientId: options.gmailOAuthClientId,
          mysheetsOAuthClientId: options.mysheetsOAuthClientId,
          mysheetsEnabled: options.mysheetsEnabled,
          v2Mode: options.sheetsDigestV2Mode,
          v1CompatPolicy: options.sheetsDigestV1CompatPolicy,
          createAdapter: options.createSheetsDigestAdapter,
          summarizeWithAi: options.summarizeSheetsDigestWithAi,
        })
      : undefined);
  const runner: ScheduleRunner = new ScheduleRunner({
    pool,
    timeZone,
    encryptionKey: options.encryptionKey,
    gmailOAuthClientId: options.gmailOAuthClientId,
    mycalendarOAuthClientId: options.mycalendarOAuthClientId,
    mysheetsOAuthClientId: options.mysheetsOAuthClientId,
    planRun: options.planRun ?? notConnected,
    runDigest: options.runDigest,
    runGithubDigest: options.runGithubDigest,
    runTrelloDigest: options.runTrelloDigest,
    runNotionDigest: options.runNotionDigest,
    runJiraDigest: options.runJiraDigest,
    getGenericDigestRunner,
    jiraLlmEgressEnabled: options.jiraLlmEgressEnabled ?? false,
    executeDigestRun: options.executeDigestRun,
    executeSlackDigestRun: options.executeSlackDigestRun,
    emit: options.emit,
    now: options.now,
    recordState: (client, row, now) => service.recordState(client, row, now),
    sheetsDigestRunner,
  });
  return { service, runner, reconcile: () => reconcileScheduleRuns(pool) };
}
