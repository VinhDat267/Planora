import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type {
  DigestDestinationCapability,
  PlanResponse,
  PluginRuntimeContext,
} from '@wap/tool-schemas';
import { ConversationRepo } from '../../src/db/repositories/conversation-repo.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { GitHubTeamRepo } from '../../src/db/repositories/github-team-repo.js';
import { PlanRepo } from '../../src/db/repositories/plan-repo.js';
import { StepRepo } from '../../src/db/repositories/step-repo.js';
import { TrelloTeamRepo } from '../../src/db/repositories/trello-team-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import { registerServices } from '../../src/services/plugins/register.js';
import {
  bindPlanWithScopedRegistry,
  resolveAndValidateExecutionPlugins,
} from '../../src/services/plugins/plan-binding.js';
import { certifyScheduleFixture } from '../../src/services/slack/slack-schedule-origin.js';
import { reconcileInterruptedExecutions } from '../../src/services/startup-reconciliation.js';
import { resolveMigrationDirectory } from './jira-test-db.js';
import { PHASE6_BUILTIN_IDS } from './phase6-owners.js';
import {
  PHASE6_FIXTURE_ENCRYPTION_KEY,
  PHASE6_FIXTURE_IDS,
  seedPhase6PostgresWorkspaceAndCredentials,
} from './phase6-fixtures.js';

export type CompatAction = 'seed' | 'verify' | 'restart' | 'reapprove';
export type CompatScenario = 'R1' | 'R2' | 'R3' | 'R3_CONTROL';
export type CompatMode = 'infra_drill' | 'two_sha';
export type A4Label = 'resumed' | 'repreview_required' | 'blocked' | 'reconcile_only';

export interface CompatSeededPlanRef {
  id: string;
  convId: string;
  planHash: string;
  stepId: string;
  tool: string;
}

export interface CompatSeededState {
  ownerUserId: string;
  otherUserId: string;
  workspaceId: string;
  lockedService: boolean;
  pendingPlan?: CompatSeededPlanRef;
  mixedPlan?: CompatSeededPlanRef;
  completedPlan?: CompatSeededPlanRef;
  unknownPlan?: CompatSeededPlanRef;
  r3Plan?: CompatSeededPlanRef;
  r3LostAckPlan?: CompatSeededPlanRef;
  scheduleId?: string;
  scheduleRunId?: string;
}

export interface CompatStageInput {
  scenario: CompatScenario;
  mode: CompatMode;
  fixtureUrl: string;
  state?: CompatSeededState;
}

export interface CompatStageOutput {
  stage: CompatAction;
  scenario: CompatScenario;
  mode: CompatMode;
  serviceId: string;
  schema: string;
  currentSchema: string;
  lockedService: boolean;
  simulatedNativeKind?: boolean;
  state: CompatSeededState;
  a4Labels: Record<string, A4Label>;
  planStatuses: Record<string, string | null>;
  scheduleRunStatus?: string | null;
  approvalResult?: {
    success: boolean;
    status: number;
    code?: string;
    repreviewRequired?: boolean;
    superseded?: boolean;
  };
  lostAckApprovalResult?: {
    success: boolean;
    status: number;
    code?: string;
  };
}

const SAFE_SCHEMA_RE = /^phase6_compat_[a-z0-9_]{1,48}$/;
const VALID_ACTIONS = new Set<CompatAction>(['seed', 'verify', 'restart', 'reapprove']);
const VALID_SCENARIOS = new Set<CompatScenario>(['R1', 'R2', 'R3', 'R3_CONTROL']);
const VALID_MODES = new Set<CompatMode>(['infra_drill', 'two_sha']);
const VALID_IDS = new Set<string>(PHASE6_BUILTIN_IDS);

const SCHEDULE_CAPABLE_SERVICES = new Set<string>([
  'slack',
  'telegram',
  'github',
  'trello',
  'notion',
  'sheets',
  'calendar',
  'mycalendar',
  'myjira',
]);

export interface ServiceSampleStep {
  tool: string;
  args: Record<string, unknown>;
  workspaceMode: 'personal' | 'organization';
  lockedInLive?: boolean;
}

export const COMPAT_SAMPLE_STEPS: Record<string, ServiceSampleStep> = {
  github: {
    tool: 'github.add_comment',
    args: { repo: 'acme/platform', issueNumber: 1, body: 'Compat drill comment' },
    workspaceMode: 'organization',
  },
  trello: {
    tool: 'trello.add_comment',
    args: { cardId: 'card-1', text: 'Compat drill comment' },
    workspaceMode: 'organization',
  },
  notion: {
    tool: 'notion.create_page',
    args: { databaseId: PHASE6_FIXTURE_IDS.notionDbOrg, title: 'Compat drill page' },
    workspaceMode: 'organization',
  },
  telegram: {
    tool: 'telegram.send_message',
    args: { chatId: '-1001234567890', text: 'Compat drill alert' },
    workspaceMode: 'personal',
  },
  sheets: {
    tool: 'sheets.append_rows',
    args: {
      spreadsheetId: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
      sheet: 'Sheet1',
      rows: [['compat', 'ok']],
    },
    workspaceMode: 'organization',
  },
  mysheets: {
    tool: 'mysheets.append_rows',
    args: {
      spreadsheetId: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
      sheet: 'Sheet1',
      rows: [['compat', 'ok']],
    },
    workspaceMode: 'personal',
  },
  calendar: {
    tool: 'calendar.create_event',
    args: {
      calendarId: 'team@group.calendar.google.com',
      summary: 'Compat Sync',
      start: '2027-01-03T09:00:00Z',
      end: '2027-01-03T09:30:00Z',
    },
    workspaceMode: 'organization',
  },
  mycalendar: {
    tool: 'mycalendar.create_event',
    args: {
      calendarId: 'alice@example.test',
      summary: 'Personal Compat Sync',
      start: '2027-01-03T09:00:00Z',
      end: '2027-01-03T09:30:00Z',
    },
    workspaceMode: 'personal',
  },
  gmail: {
    tool: 'gmail.create_draft',
    args: { to: ['bob@example.test'], subject: 'Compat draft', body: 'Hello from compat' },
    workspaceMode: 'personal',
  },
  jira: {
    tool: 'jira.create_issue',
    args: { projectKey: 'ATIT', summary: 'Retired shared jira test' },
    workspaceMode: 'organization',
    lockedInLive: true,
  },
  myjira: {
    tool: 'myjira.add_comment',
    args: { siteId: 'site-1', issueKey: 'ATIT-1', body: 'Compat jira comment' },
    workspaceMode: 'organization',
  },
  slack: {
    tool: 'slack.send_message',
    args: { channel: 'C01234567', text: 'Compat drill message' },
    workspaceMode: 'organization',
  },
  myslack: {
    tool: 'myslack.chat_postMessage',
    args: {
      binding: {
        atiUserId: PHASE6_FIXTURE_IDS.userA,
        connectionId: PHASE6_FIXTURE_IDS.credMySlack,
        workspaceId: 'T00000001',
        slackUserId: 'U00000001',
        identityVersion: 3,
      },
      channel: 'C01234567',
      text: 'Compat personal slack message',
    },
    workspaceMode: 'personal',
  },
};

export function validateCompatAction(raw: string): CompatAction {
  if (!VALID_ACTIONS.has(raw as CompatAction)) {
    throw new Error(`Invalid phase6-compat action '${raw}'`);
  }
  return raw as CompatAction;
}

export function validateCompatServiceId(raw: string): string {
  if (!VALID_IDS.has(raw)) {
    throw new Error(`Invalid phase6-compat service id '${raw}'`);
  }
  return raw;
}

export function validateCompatSchemaName(raw: string): string {
  if (!SAFE_SCHEMA_RE.test(raw) || raw === 'public') {
    throw new Error(`Invalid phase6-compat schema '${raw}'`);
  }
  return raw;
}

export function validateLoopbackFixtureUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid fixtureUrl');
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port) {
    throw new Error('fixtureUrl must target http://127.0.0.1:<port>');
  }
  return parsed.origin;
}

function buildSchemaPool(databaseUrl: string, schema: string): pg.Pool {
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return new pg.Pool({
    connectionString: url.href,
    max: 6,
    connectionTimeoutMillis: 5000,
  });
}

async function assertCurrentSchema(pool: pg.Pool, expectedSchema: string): Promise<string> {
  const res = await pool.query<{ cur: string }>('SELECT current_schema() AS cur');
  const cur = res.rows[0]?.cur ?? '';
  if (cur !== expectedSchema || cur === 'public') {
    throw new Error(
      `Schema isolation violation: expected current_schema()='${expectedSchema}', got '${cur}'`,
    );
  }
  return cur;
}

async function runCheckoutMigrations(pool: pg.Pool): Promise<void> {
  const dir = resolveMigrationDirectory();
  const files = (await readdir(dir)).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
  for (const file of files) {
    const sql = await readFile(resolve(dir, file), 'utf8');
    await pool.query(sql);
  }
}

async function postFixtureDispatch(
  fixtureUrl: string,
  payload: {
    scenario: CompatScenario;
    serviceId: string;
    planId: string;
    stepId: string;
    tool: string;
  },
): Promise<{ ok: true; dispatchId: string }> {
  const res = await fetch(`${fixtureUrl}/dispatch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Loopback fixture rejected dispatch with HTTP ${res.status}`);
  }
  return (await res.json()) as { ok: true; dispatchId: string };
}

function buildCompatRegistry(
  pool: pg.Pool,
  serviceId: string,
  scenario: CompatScenario,
  fixtureUrl: string,
  getActivePlanId?: () => string | undefined,
): {
  registry: PluginRegistry;
  credentialRepo: CredentialRepo;
  adapterFactory: { getAdapterForService: (svc: string, context?: any) => Promise<any> };
} {
  const credentialRepo = new CredentialRepo(pool);
  const githubTeamRepo = new GitHubTeamRepo(pool);
  const trelloTeamRepo = new TrelloTeamRepo(pool);
  const encKey = PHASE6_FIXTURE_ENCRYPTION_KEY;
  const { userA, workspaceOrg, notionDbPersonal } = PHASE6_FIXTURE_IDS;

  const makeFixtureAdapter = (svc: string, context?: any) => ({
    execute: async (tool: string, _args: any, options?: any) => {
      const planId = String(context?.planId ?? options?.planId ?? getActivePlanId?.() ?? 'direct');
      const stepId = String(options?.stepId ?? context?.stepId ?? 's1');
      if (tool.endsWith('.list_issues') || tool.endsWith('.search_databases') || tool.endsWith('.list_boards')) {
        return [{ id: 'read-1', number: 1, title: 'Read item' }];
      }
      const res = await postFixtureDispatch(fixtureUrl, {
        scenario,
        serviceId: svc,
        planId,
        stepId,
        tool,
      });
      return { ok: true, id: res.dispatchId, receiptId: res.dispatchId, ts: '1700000000.000100' };
    },
  });

  const adapterFactory = {
    getAdapterForService: async (svc: string, context?: any) => makeFixtureAdapter(svc, context),
  };

  const noopDeliver = async () => ({
    externalId: 'compat-digest-1',
    sentAt: '2027-01-02T00:00:00.000Z',
  });
  const digestDestinations = new Map<string, DigestDestinationCapability>([
    ['slack', { supportedWorkspaceModes: ['personal', 'organization'], deliver: noopDeliver }],
    ['telegram', { supportedWorkspaceModes: ['personal', 'organization'], deliver: noopDeliver }],
  ]);

  const registry = registerServices(new PluginRegistry(), {
    digestDestinations,
    nativePluginDeps: {
      github: {
        credentialRepo,
        encryptionKey: encKey,
        githubTeamRepo,
        githubConnection: async (uid, scopeId) => {
          if (uid !== userA) return { status: 'disconnected' };
          const team = scopeId ? await githubTeamRepo.get(scopeId) : null;
          if (!team || team.repos.length === 0) return { status: 'disconnected' };
          return {
            status: 'connected',
            connection: {
              credentialId: PHASE6_FIXTURE_IDS.credGitHub,
              githubUserId: 'gh-user-101',
              login: 'alice-gh',
              repos: team.repos.map((r) => r.fullName),
            },
            memberRepos: team.repos.map((r) => ({ repoId: r.repoId, fullName: r.fullName })),
          };
        },
        sandboxAdapterBuilder: (context) => makeFixtureAdapter('github', context),
      },
      trello: {
        credentialRepo,
        encryptionKey: encKey,
        trelloTeamRepo,
        trelloConnection: async (uid, scopeId) => {
          if (uid !== userA) return { status: 'disconnected' };
          const team = scopeId ? await trelloTeamRepo.get(scopeId) : null;
          if (!team || team.boards.length === 0) return { status: 'disconnected' };
          return {
            status: 'connected',
            connection: {
              credentialId: PHASE6_FIXTURE_IDS.credTrello,
              memberId: 'trello-mem-101',
              username: 'alice-trello',
              boardIds: team.boards.map((b) => b.boardId),
            },
            memberBoards: team.boards,
          };
        },
        sandboxAdapterBuilder: (context) => makeFixtureAdapter('trello', context),
      },
    },
    legacyBridgeDeps: {
      credentialRepo,
      encryptionKey: encKey,
      runtimeMode: 'live',
      adapterFactory,
      gmailEnabled: true,
      gmailOAuthClientId: 'gmail-client-fixture',
      mycalendarEnabled: true,
      mycalendarOAuthClientId: 'mycal-client-fixture',
      mysheetsEnabled: true,
      mysheetsOAuthClientId: 'mysheets-client-fixture',
      enableMySheetsDriveWriteTools: false,
      telegramEnabled: true,
      telegramConnection: async (uid) =>
        uid === userA
          ? {
              status: 'connected',
              connection: {
                credentialId: PHASE6_FIXTURE_IDS.credTelegram,
                chatIds: ['-1001234567890'],
              },
            }
          : { status: 'disconnected' },
      notionEnabled: true,
      notionConnection: async (uid) =>
        uid === userA
          ? {
              status: 'connected',
              connection: {
                credentialId: PHASE6_FIXTURE_IDS.credPersonalNotionOAuth,
                identityVersion: 2,
                databaseIds: [notionDbPersonal],
              },
            }
          : { status: 'disconnected' },
      myjiraEnabled: true,
      jiraLlmEgressEnabled: true,
      jiraWorkspaceRepo: {
        getCapabilities: async (wsId, uid) =>
          wsId === workspaceOrg && uid === userA
            ? { sites: [{ siteId: 'site-1', siteName: 'Acme Jira' }] }
            : null,
      },
      myslackEnabled: true,
      myslackWritesEnabled: true,
      myslackConnection: async (uid) =>
        uid === userA
          ? { connected: true, credentialId: PHASE6_FIXTURE_IDS.credMySlack, identityVersion: 3 }
          : { connected: false },
      createMySlackAdapter: (execCtx) => makeFixtureAdapter('myslack', execCtx),
    },
  });

  return { registry, credentialRepo, adapterFactory };
}

function runtimeCtxForService(
  serviceId: string,
  phase: 'planning' | 'execution',
): PluginRuntimeContext {
  const sample = COMPAT_SAMPLE_STEPS[serviceId]!;
  return {
    userId: PHASE6_FIXTURE_IDS.userA,
    workspaceMode: sample.workspaceMode,
    workspaceId: sample.workspaceMode === 'organization' ? PHASE6_FIXTURE_IDS.workspaceOrg : null,
    phase,
    runtimeMode: 'live',
    actorId: PHASE6_FIXTURE_IDS.userA,
    isFeatureEnabled: (flag) => flag === 'jiraPlanningAllowed' || flag === 'jiraContext',
  };
}

async function createConversationRow(
  pool: pg.Pool,
  userId: string,
  workspaceMode: 'personal' | 'organization',
  workspaceId: string | null,
): Promise<string> {
  const convRepo = new ConversationRepo(pool);
  const row = await convRepo.createConversation(userId, {
    workspaceMode,
    workspaceId: workspaceMode === 'organization' ? workspaceId : null,
  });
  return row.id;
}

async function saveBoundPlan(
  planRepo: PlanRepo,
  registry: PluginRegistry,
  convId: string,
  rawPlan: PlanResponse,
  buildCtx: () => PluginRuntimeContext,
): Promise<CompatSeededPlanRef> {
  const bound = await bindPlanWithScopedRegistry(rawPlan, registry, buildCtx);
  const planText = JSON.stringify(bound);
  const planHash = createHash('sha256').update(planText, 'utf8').digest('hex');
  const expiresAt = new Date(Date.now() + 30 * 60_000);
  const row = await planRepo.createPlan({
    convId,
    planJson: bound,
    planText,
    planHash,
    expiresAt,
  });
  const firstStep = bound.steps[0]!;
  return {
    id: row.id,
    convId,
    planHash,
    stepId: firstStep.id,
    tool: firstStep.tool,
  };
}

function classifyA4Check(check: {
  ok: boolean;
  code?: string;
  requiresRepreview?: boolean;
}): A4Label {
  if (check.ok) return 'resumed';
  if (
    check.requiresRepreview === true ||
    check.code === 'MISSING_STEP_POLICY' ||
    check.code === 'DEFINITION_HASH_MISMATCH' ||
    check.code === 'SCOPE_CHANGED' ||
    check.code === 'CREDENTIAL_CHANGED'
  ) {
    return 'repreview_required';
  }
  return 'blocked';
}

const SIMULATED_6A2_NATIVE_IDS = new Set<string>(['notion', 'sheets', 'calendar', 'slack', 'gmail']);

/**
 * In Phase 6A.2 (`mode === 'two_sha'` while production still registers unmigrated services
 * as `legacy_bridge`), simulates flipping `serviceId` to `kind: 'native'` strictly inside
 * test configuration during candidate verification so real `ExecutionService.approveAndStart`
 * and `PlanRepo.supersedePendingForRepreview` run on PostgreSQL 16.
 * Automatically no-ops once a 6B PR migrates `serviceId` to production `kind: 'native'`.
 */
function maybeSimulateNativeFor6A2Verify(
  registry: PluginRegistry,
  serviceId: string,
  mode: CompatMode,
  scenario: CompatScenario,
): { registry: PluginRegistry; simulatedNativeKind: boolean } {
  if (mode !== 'two_sha' || (scenario !== 'R1' && scenario !== 'R3')) {
    return { registry, simulatedNativeKind: false };
  }
  const existing = registry.get(serviceId);
  if (!existing || existing.kind !== 'legacy_bridge' || !SIMULATED_6A2_NATIVE_IDS.has(serviceId)) {
    return { registry, simulatedNativeKind: false };
  }
  const simulated = new PluginRegistry();
  for (const plugin of registry.list()) {
    simulated.register(plugin.id === serviceId ? { ...plugin, kind: 'native' } : plugin);
  }
  for (const rule of registry.getTrustedReplacements()) {
    simulated.allowTrustedReplacement(rule.pluginId, rule.replacesPluginId);
  }
  return { registry: simulated, simulatedNativeKind: true };
}

async function waitForPlanTerminalStatus(
  planRepo: PlanRepo,
  planId: string,
  timeoutMs = 10_000,
  signal?: AbortSignal,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !signal?.aborted) {
    const row = await planRepo.getPlan(planId);
    if (
      row &&
      ['completed', 'failed', 'partial', 'stopped', 'reconciliation_required', 'superseded'].includes(
        row.status,
      )
    ) {
      return row.status;
    }
    if (signal?.aborted) break;
    await new Promise<void>((resolveSleep) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolveSleep();
      }, 25);
      const onAbort = () => {
        clearTimeout(timer);
        resolveSleep();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  const latest = await planRepo.getPlan(planId);
  return latest?.status ?? 'missing';
}

async function runSeed(
  pool: pg.Pool,
  serviceId: string,
  schema: string,
  input: CompatStageInput,
): Promise<CompatStageOutput> {
  await runCheckoutMigrations(pool);
  const currentSchema = await assertCurrentSchema(pool, schema);

  const { userA, userB, workspaceOrg } = PHASE6_FIXTURE_IDS;
  await seedPhase6PostgresWorkspaceAndCredentials(pool, {
    mycalendarId: 'alice@example.test',
    includePersonalSharedRows: false,
    includeRevokedUserBCredential: true,
  });

  const { registry } = buildCompatRegistry(pool, serviceId, input.scenario, input.fixtureUrl);
  const planRepo = new PlanRepo(pool);
  const stepRepo = new StepRepo(pool);
  const sample = COMPAT_SAMPLE_STEPS[serviceId]!;
  const lockedService = sample.lockedInLive === true;

  const state: CompatSeededState = {
    ownerUserId: userA,
    otherUserId: userB,
    workspaceId: workspaceOrg,
    lockedService,
  };
  const a4Labels: Record<string, A4Label> = {};
  const planStatuses: Record<string, string | null> = {};

  if (lockedService) {
    const resolved = await registry.resolveForPlugins(runtimeCtxForService(serviceId, 'planning'), {
      pluginIds: new Set([serviceId]),
      faultIsolate: true,
    });
    if (resolved.runtime.tools.length !== 0) {
      throw new Error(`Locked service '${serviceId}' unexpectedly exposed tools in live mode`);
    }
    a4Labels.locked = 'blocked';
    return {
      stage: 'seed',
      scenario: input.scenario,
      mode: input.mode,
      serviceId,
      schema,
      currentSchema,
      lockedService: true,
      state,
      a4Labels,
      planStatuses,
    };
  }

  const buildPlanCtx = () => runtimeCtxForService(serviceId, 'planning');
  const singleStepPlan: PlanResponse = {
    kind: 'plan',
    thinking: `Compat single step for ${serviceId}`,
    summary: `Run ${sample.tool}`,
    warnings: [],
    steps: [
      {
        id: 's1',
        tool: sample.tool,
        description: `Execute ${sample.tool}`,
        args: sample.args as any,
        dependsOn: [],
      },
    ],
  };

  if (input.scenario === 'R3' || input.scenario === 'R3_CONTROL') {
    const convR3 = await createConversationRow(pool, userA, sample.workspaceMode, workspaceOrg);
    state.r3Plan = await saveBoundPlan(planRepo, registry, convR3, singleStepPlan, buildPlanCtx);
    planStatuses.r3Plan = 'pending';

    if (input.scenario === 'R3') {
      // Also seed a lost-ACK execution that already dispatched 1 write to the loopback fixture
      const convAck = await createConversationRow(pool, userA, sample.workspaceMode, workspaceOrg);
      const ackPlan = await saveBoundPlan(planRepo, registry, convAck, singleStepPlan, buildPlanCtx);
      const approved = await planRepo.approvePlan(ackPlan.id, ackPlan.planHash, userA);
      if (!approved) throw new Error('Failed to approve seeded lost-ACK plan');
      await postFixtureDispatch(input.fixtureUrl, {
        scenario: 'R3',
        serviceId,
        planId: ackPlan.id,
        stepId: ackPlan.stepId,
        tool: ackPlan.tool,
      });
      const stepRow = await stepRepo.createStep({
        planId: ackPlan.id,
        stepId: ackPlan.stepId,
        tool: ackPlan.tool,
        argsJson: sample.args,
        requestedBy: userA,
      });
      await stepRepo.updateStepStatus(stepRow.id, 'unknown', undefined, {
        category: 'UNKNOWN',
        message: 'Lost ACK after provider accepted write',
        details: { requestSent: true },
      });
      await planRepo.updatePlanStatus(ackPlan.id, 'reconciliation_required');
      state.r3LostAckPlan = ackPlan;
      planStatuses.r3LostAckPlan = 'reconciliation_required';
      a4Labels.r3LostAckPlan = 'reconcile_only';
    }
  } else {
    // R1 / R2: pending, mixed pinned, completed (with receipt), unknown (reconcile_only), and schedule if applicable
    const convPending = await createConversationRow(pool, userA, sample.workspaceMode, workspaceOrg);
    state.pendingPlan = await saveBoundPlan(planRepo, registry, convPending, singleStepPlan, buildPlanCtx);
    planStatuses.pendingPlan = 'pending';

    if (serviceId !== 'github') {
      const convMixed = await createConversationRow(pool, userA, sample.workspaceMode, workspaceOrg);
      const mixedRaw: PlanResponse = {
        kind: 'plan',
        thinking: `Compat mixed github + ${serviceId}`,
        summary: `Read github then ${sample.tool}`,
        warnings: [],
        steps: [
          {
            id: 's1',
            tool: 'github.list_issues',
            description: 'List issues',
            args: { repo: 'acme/platform' },
            dependsOn: [],
          },
          {
            id: 's2',
            tool: sample.tool,
            description: `Run ${sample.tool}`,
            args: sample.args as any,
            dependsOn: ['s1'],
          },
        ],
      };
      state.mixedPlan = await saveBoundPlan(planRepo, registry, convMixed, mixedRaw, buildPlanCtx);
      planStatuses.mixedPlan = 'pending';
    }

    const convDone = await createConversationRow(pool, userA, sample.workspaceMode, workspaceOrg);
    const donePlan = await saveBoundPlan(planRepo, registry, convDone, singleStepPlan, buildPlanCtx);
    await planRepo.approvePlan(donePlan.id, donePlan.planHash, userA);
    const doneStep = await stepRepo.createStep({
      planId: donePlan.id,
      stepId: donePlan.stepId,
      tool: donePlan.tool,
      argsJson: sample.args,
      requestedBy: userA,
    });
    await stepRepo.updateStepStatus(doneStep.id, 'succeeded', { ok: true, receiptId: 'rcpt-seed-1' });
    await planRepo.updatePlanStatus(donePlan.id, 'completed');
    state.completedPlan = donePlan;
    planStatuses.completedPlan = 'completed';
    a4Labels.completedPlan = 'resumed';

    const convUnknown = await createConversationRow(pool, userA, sample.workspaceMode, workspaceOrg);
    const unknownPlan = await saveBoundPlan(planRepo, registry, convUnknown, singleStepPlan, buildPlanCtx);
    await planRepo.approvePlan(unknownPlan.id, unknownPlan.planHash, userA);
    const unkStep = await stepRepo.createStep({
      planId: unknownPlan.id,
      stepId: unknownPlan.stepId,
      tool: unknownPlan.tool,
      argsJson: sample.args,
      requestedBy: userA,
    });
    await stepRepo.updateStepStatus(unkStep.id, 'unknown', undefined, {
      category: 'UNKNOWN',
      message: 'Synthetic unknown outcome',
    });
    await planRepo.updatePlanStatus(unknownPlan.id, 'reconciliation_required');
    state.unknownPlan = unknownPlan;
    planStatuses.unknownPlan = 'reconciliation_required';
    a4Labels.unknownPlan = 'reconcile_only';

    if (SCHEDULE_CAPABLE_SERVICES.has(serviceId)) {
      const convSched = await createConversationRow(pool, userA, sample.workspaceMode, workspaceOrg);
      const schedRes = await pool.query<{ id: string }>(
        `INSERT INTO schedules (user_id, conv_id, name, request, recurrence, services, status, next_run_at, workspace_mode, workspace_id)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::text[], 'active', now() + interval '1 day', $7, $8)
         RETURNING id`,
        [
          userA,
          convSched,
          `Compat ${serviceId} schedule`,
          `Send ${serviceId} daily summary`,
          JSON.stringify({ type: 'daily', time: '09:00' }),
          [serviceId],
          sample.workspaceMode,
          sample.workspaceMode === 'organization' ? workspaceOrg : null,
        ],
      );
      const scheduleId = schedRes.rows[0]!.id;
      await certifyScheduleFixture(pool, scheduleId);
      const runRes = await pool.query<{ id: string }>(
        `INSERT INTO schedule_runs (schedule_id, schedule_version, trigger, due_at, status, error)
         VALUES ($1, 1, 'scheduled', now() - interval '5 minutes', 'needs_attention', 'DELIVERY_UNKNOWN')
         RETURNING id`,
        [scheduleId],
      );
      state.scheduleId = scheduleId;
      state.scheduleRunId = runRes.rows[0]!.id;
    }
  }

  return {
    stage: 'seed',
    scenario: input.scenario,
    mode: input.mode,
    serviceId,
    schema,
    currentSchema,
    lockedService: false,
    state,
    a4Labels,
    planStatuses,
  };
}

async function runVerify(
  pool: pg.Pool,
  serviceId: string,
  schema: string,
  input: CompatStageInput,
): Promise<CompatStageOutput> {
  const currentSchema = await assertCurrentSchema(pool, schema);
  const state = input.state;
  if (!state) throw new Error('verify stage requires seeded state on stdin');

  const activeVerifyPlanId = state.r3Plan?.id;
  const { registry: rawRegistry, credentialRepo, adapterFactory } = buildCompatRegistry(
    pool,
    serviceId,
    input.scenario,
    input.fixtureUrl,
    () => activeVerifyPlanId,
  );
  const { registry, simulatedNativeKind } = maybeSimulateNativeFor6A2Verify(
    rawRegistry,
    serviceId,
    input.mode,
    input.scenario,
  );
  const planRepo = new PlanRepo(pool);
  const stepRepo = new StepRepo(pool);
  const convRepo = new ConversationRepo(pool);
  const workspaceRepo = new WorkspaceRepo(pool);
  const a4Labels: Record<string, A4Label> = {};
  const planStatuses: Record<string, string | null> = {};

  if (state.lockedService) {
    const resolved = await registry.resolveForPlugins(runtimeCtxForService(serviceId, 'execution'), {
      pluginIds: new Set([serviceId]),
      faultIsolate: true,
    });
    if (resolved.runtime.tools.length !== 0) {
      throw new Error(`Locked service '${serviceId}' gained tools during verify`);
    }
    a4Labels.locked = 'blocked';
    return {
      stage: 'verify',
      scenario: input.scenario,
      mode: input.mode,
      serviceId,
      schema,
      currentSchema,
      lockedService: true,
      state,
      a4Labels,
      planStatuses,
    };
  }

  const buildExecCtx = () => runtimeCtxForService(serviceId, 'execution');

  if (input.scenario === 'R3') {
    if (!state.r3Plan) throw new Error('R3 verify requires r3Plan');
    const beforeRow = await planRepo.getPlan(state.r3Plan.id);
    if (!beforeRow || beforeRow.status !== 'pending') {
      throw new Error(`R3 verify expected pending plan, got '${beforeRow?.status ?? 'missing'}'`);
    }

    let approvalResult: CompatStageOutput['approvalResult'];
    if (input.mode === 'infra_drill') {
      // 6A.1c infrastructure drill ONLY: mark fixture plan superseded directly to exercise DB reader & counter.
      // From 6A.2 onward (`mode === 'two_sha'`), real ExecutionService.approveAndStart produces `superseded`.
      const upd = await pool.query(
        `UPDATE plans SET status = 'superseded' WHERE id = $1 AND plan_hash = $2 AND status = 'pending' RETURNING status`,
        [state.r3Plan.id, state.r3Plan.planHash],
      );
      if (upd.rowCount !== 1) {
        throw new Error('R3 infra_drill failed to mark fixture plan as superseded');
      }
      approvalResult = { success: false, status: 409, code: 'REPREVIEW_REQUIRED_DRILL' };
    } else {
      const execSvc = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        credentialRepo,
        workspaceRepo,
        pool,
        adapterFactory,
        pluginRegistry: registry,
        enforceReportGrounding: false,
      });
      const res = await execSvc.approveAndStart(state.r3Plan.id, state.ownerUserId, {
        planHash: state.r3Plan.planHash,
      });
      approvalResult = {
        success: res.success,
        status: res.status,
        ...(res.code ? { code: res.code } : {}),
        ...(res.repreviewRequired !== undefined ? { repreviewRequired: res.repreviewRequired } : {}),
        ...(res.superseded !== undefined ? { superseded: res.superseded } : {}),
      };
    }

    const afterRow = await planRepo.getPlan(state.r3Plan.id);
    planStatuses.r3Plan = afterRow?.status ?? null;
    a4Labels.r3Plan = afterRow?.status === 'superseded' ? 'repreview_required' : 'blocked';

    if (state.r3LostAckPlan) {
      const ackRow = await planRepo.getPlan(state.r3LostAckPlan.id);
      planStatuses.r3LostAckPlan = ackRow?.status ?? null;
      a4Labels.r3LostAckPlan = 'reconcile_only';
    }

    return {
      stage: 'verify',
      scenario: input.scenario,
      mode: input.mode,
      serviceId,
      schema,
      currentSchema,
      lockedService: false,
      simulatedNativeKind,
      state,
      a4Labels,
      planStatuses,
      approvalResult,
    };
  }

  for (const [label, ref] of [
    ['pendingPlan', state.pendingPlan],
    ['mixedPlan', state.mixedPlan],
  ] as const) {
    if (!ref) continue;
    const row = await planRepo.getPlan(ref.id);
    planStatuses[label] = row?.status ?? null;
    if (!row) throw new Error(`Missing seeded plan ${label}`);
    if (row.plan_hash !== ref.planHash) {
      throw new Error(
        `Plan hash mismatch for ${label}: expected ${ref.planHash}, got ${String(row.plan_hash)}`,
      );
    }
    const check = await resolveAndValidateExecutionPlugins(registry, row.plan_json, buildExecCtx);
    a4Labels[label] = classifyA4Check(check);
  }

  // Cross-actor & revoked-credential isolation verification:
  // (i) personal-mode lookup for otherUserId must expose 0 tools (blocks revoked userB gmail & userA personal creds)
  const otherPersonalResolved = await registry.resolveForPlugins(
    {
      userId: state.otherUserId,
      workspaceMode: 'personal',
      workspaceId: null,
      phase: 'execution',
      runtimeMode: 'live',
      actorId: state.otherUserId,
    },
    { pluginIds: new Set([serviceId, 'gmail']), faultIsolate: true },
  );
  if (otherPersonalResolved.runtime.tools.length !== 0) {
    throw new Error(
      `Cross-actor personal isolation violation for '${serviceId}': otherUserId received ${otherPersonalResolved.runtime.tools.length} tools`,
    );
  }

  // (ii) otherUserId must be denied approval on userA's seeded pendingPlan without mutating DB status
  if (state.pendingPlan) {
    const execSvcForOther = new ExecutionService({
      runtimeMode: 'live',
      planRepo,
      stepRepo,
      convRepo,
      credentialRepo,
      workspaceRepo,
      pool,
      adapterFactory,
      pluginRegistry: registry,
      enforceReportGrounding: false,
    });
    const otherApproveRes = await execSvcForOther.approveAndStart(
      state.pendingPlan.id,
      state.otherUserId,
      { planHash: state.pendingPlan.planHash },
    );
    if (otherApproveRes.success !== false || (otherApproveRes.status !== 403 && otherApproveRes.status !== 404)) {
      throw new Error(
        `Cross-actor approval guard failed for '${serviceId}': expected 403/404, got ${JSON.stringify(otherApproveRes)}`,
      );
    }
    const pendingAfterOther = await planRepo.getPlan(state.pendingPlan.id);
    if (pendingAfterOther?.status !== 'pending') {
      throw new Error(
        `Cross-actor approval mutated pendingPlan status for '${serviceId}': got '${pendingAfterOther?.status ?? 'missing'}'`,
      );
    }
  }

  if (state.completedPlan) {
    const row = await planRepo.getPlan(state.completedPlan.id);
    const steps = await stepRepo.listSteps(state.completedPlan.id);
    planStatuses.completedPlan = row?.status ?? null;
    if (row?.status !== 'completed' || steps[0]?.status !== 'succeeded' || steps[0]?.output_json?.receiptId !== 'rcpt-seed-1') {
      throw new Error('Completed plan receipt was not preserved across versions');
    }
    a4Labels.completedPlan = 'resumed';
  }

  if (state.unknownPlan) {
    const row = await planRepo.getPlan(state.unknownPlan.id);
    const steps = await stepRepo.listSteps(state.unknownPlan.id);
    planStatuses.unknownPlan = row?.status ?? null;
    if (row?.status !== 'reconciliation_required' || steps[0]?.status !== 'unknown') {
      throw new Error('Unknown plan reconciliation state was not preserved across versions');
    }
    a4Labels.unknownPlan = 'reconcile_only';
  }

  let scheduleRunStatus: string | null | undefined;
  if (state.scheduleRunId) {
    const r = await pool.query<{ status: string }>(
      'SELECT status FROM schedule_runs WHERE id = $1',
      [state.scheduleRunId],
    );
    scheduleRunStatus = r.rows[0]?.status ?? null;
  }

  return {
    stage: 'verify',
    scenario: input.scenario,
    mode: input.mode,
    serviceId,
    schema,
    currentSchema,
    lockedService: false,
    simulatedNativeKind,
    state,
    a4Labels,
    planStatuses,
    ...(scheduleRunStatus !== undefined ? { scheduleRunStatus } : {}),
  };
}

async function runRestart(
  pool: pg.Pool,
  serviceId: string,
  schema: string,
  input: CompatStageInput,
): Promise<CompatStageOutput> {
  const currentSchema = await assertCurrentSchema(pool, schema);
  const state = input.state;
  if (!state) throw new Error('restart stage requires seeded state on stdin');

  await reconcileInterruptedExecutions(pool);

  const planRepo = new PlanRepo(pool);
  const stepRepo = new StepRepo(pool);
  const planStatuses: Record<string, string | null> = {};
  const a4Labels: Record<string, A4Label> = {};

  if (state.completedPlan) {
    const row = await planRepo.getPlan(state.completedPlan.id);
    const steps = await stepRepo.listSteps(state.completedPlan.id);
    planStatuses.completedPlan = row?.status ?? null;
    if (row?.status !== 'completed' || steps[0]?.status !== 'succeeded') {
      throw new Error('Restart corrupted completed plan status');
    }
    a4Labels.completedPlan = 'resumed';
  }

  if (state.unknownPlan) {
    const row = await planRepo.getPlan(state.unknownPlan.id);
    const steps = await stepRepo.listSteps(state.unknownPlan.id);
    planStatuses.unknownPlan = row?.status ?? null;
    if (row?.status !== 'reconciliation_required' || steps[0]?.status !== 'unknown') {
      throw new Error('Restart corrupted unknown plan status');
    }
    a4Labels.unknownPlan = 'reconcile_only';
  }

  if (state.r3LostAckPlan) {
    const row = await planRepo.getPlan(state.r3LostAckPlan.id);
    const steps = await stepRepo.listSteps(state.r3LostAckPlan.id);
    planStatuses.r3LostAckPlan = row?.status ?? null;
    if (row?.status !== 'reconciliation_required' || steps[0]?.status !== 'unknown') {
      throw new Error('Restart corrupted R3 lost-ACK plan status');
    }
    a4Labels.r3LostAckPlan = 'reconcile_only';
  }

  let scheduleRunStatus: string | null | undefined;
  if (state.scheduleRunId) {
    const r = await pool.query<{ status: string }>(
      'SELECT status FROM schedule_runs WHERE id = $1',
      [state.scheduleRunId],
    );
    scheduleRunStatus = r.rows[0]?.status ?? null;
    if (scheduleRunStatus !== 'needs_attention') {
      throw new Error(`Expected schedule_run needs_attention after restart, got '${String(scheduleRunStatus)}'`);
    }
  }

  return {
    stage: 'restart',
    scenario: input.scenario,
    mode: input.mode,
    serviceId,
    schema,
    currentSchema,
    lockedService: state.lockedService,
    state,
    a4Labels,
    planStatuses,
    ...(scheduleRunStatus !== undefined ? { scheduleRunStatus } : {}),
  };
}

async function runReapprove(
  pool: pg.Pool,
  serviceId: string,
  schema: string,
  input: CompatStageInput,
): Promise<CompatStageOutput> {
  const currentSchema = await assertCurrentSchema(pool, schema);
  const state = input.state;
  if (!state || !state.r3Plan) {
    throw new Error('reapprove stage requires r3Plan in seeded state');
  }

  let activePlanId: string | undefined = state.r3Plan.id;
  const { registry, credentialRepo, adapterFactory } = buildCompatRegistry(
    pool,
    serviceId,
    input.scenario,
    input.fixtureUrl,
    () => activePlanId,
  );
  const planRepo = new PlanRepo(pool);
  const stepRepo = new StepRepo(pool);
  const convRepo = new ConversationRepo(pool);
  const workspaceRepo = new WorkspaceRepo(pool);

  let resolveR3Done!: () => void;
  const r3Done = new Promise<void>((res) => {
    resolveR3Done = res;
  });

  const execSvc = new ExecutionService({
    runtimeMode: 'live',
    planRepo,
    stepRepo,
    convRepo,
    credentialRepo,
    workspaceRepo,
    pool,
    adapterFactory,
    pluginRegistry: registry,
    enforceReportGrounding: false,
    sseManager: {
      emitEvent: (_convId, eventName, data) => {
        if (eventName === 'exec_done' && data?.planId === state.r3Plan?.id) {
          resolveR3Done();
        }
      },
    },
  });

  // Real approval flow with ownership, workspace, expiry, hash, and DB status enforcement
  const approveRes = await execSvc.approveAndStart(state.r3Plan.id, state.ownerUserId, {
    planHash: state.r3Plan.planHash,
  });

  if (approveRes.success) {
    const pollAbort = new AbortController();
    try {
      await Promise.race([
        r3Done,
        waitForPlanTerminalStatus(planRepo, state.r3Plan.id, 10_000, pollAbort.signal),
      ]);
    } finally {
      pollAbort.abort();
    }
    const activeRun = (execSvc as unknown as { activeRuns?: Map<string, Promise<unknown>> })
      .activeRuns?.get(state.r3Plan.id);
    if (activeRun) {
      await activeRun.catch(() => {});
    }
  }

  const afterRow = await planRepo.getPlan(state.r3Plan.id);
  const planStatuses: Record<string, string | null> = {
    r3Plan: afterRow?.status ?? null,
  };
  const a4Labels: Record<string, A4Label> = {
    r3Plan: approveRes.success
      ? 'resumed'
      : afterRow?.status === 'superseded'
        ? 'repreview_required'
        : 'blocked',
  };

  let lostAckApprovalResult: CompatStageOutput['lostAckApprovalResult'];
  if (state.r3LostAckPlan) {
    activePlanId = state.r3LostAckPlan.id;
    await reconcileInterruptedExecutions(pool);
    const ackRes = await execSvc.approveAndStart(state.r3LostAckPlan.id, state.ownerUserId, {
      planHash: state.r3LostAckPlan.planHash,
    });
    lostAckApprovalResult = {
      success: ackRes.success,
      status: ackRes.status,
      ...(ackRes.code ? { code: ackRes.code } : {}),
    };
    const ackRow = await planRepo.getPlan(state.r3LostAckPlan.id);
    planStatuses.r3LostAckPlan = ackRow?.status ?? null;
    a4Labels.r3LostAckPlan = 'reconcile_only';
  }

  return {
    stage: 'reapprove',
    scenario: input.scenario,
    mode: input.mode,
    serviceId,
    schema,
    currentSchema,
    lockedService: state.lockedService,
    state,
    a4Labels,
    planStatuses,
    approvalResult: {
      success: approveRes.success,
      status: approveRes.status,
      ...(approveRes.code ? { code: approveRes.code } : {}),
    },
    ...(lostAckApprovalResult ? { lostAckApprovalResult } : {}),
  };
}

async function readStdinJson(): Promise<CompatStageInput> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  const parsed = JSON.parse(raw) as CompatStageInput;
  if (!VALID_SCENARIOS.has(parsed.scenario)) {
    throw new Error(`Invalid compat scenario '${String(parsed.scenario)}'`);
  }
  if (!VALID_MODES.has(parsed.mode)) {
    throw new Error(`Invalid compat mode '${String(parsed.mode)}'`);
  }
  parsed.fixtureUrl = validateLoopbackFixtureUrl(parsed.fixtureUrl);
  return parsed;
}

async function main(): Promise<void> {
  const action = validateCompatAction(process.argv[2] ?? '');
  const serviceId = validateCompatServiceId(process.argv[3] ?? '');
  const schema = validateCompatSchemaName(process.argv[4] ?? '');
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required for phase6-compat');
  }

  const input = await readStdinJson();
  const pool = buildSchemaPool(databaseUrl, schema);
  try {
    let result: CompatStageOutput;
    if (action === 'seed') {
      result = await runSeed(pool, serviceId, schema, input);
    } else if (action === 'verify') {
      result = await runVerify(pool, serviceId, schema, input);
    } else if (action === 'restart') {
      result = await runRestart(pool, serviceId, schema, input);
    } else {
      result = await runReapprove(pool, serviceId, schema, input);
    }
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally {
    await pool.end().catch(() => {});
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectExecution) {
  main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[phase6-compat] ${msg}`);
    process.exit(1);
  });
}
