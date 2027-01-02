import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createGmailToolAdapter, GMAIL_SEARCH_PAGE_TOOL } from '@wap/tool-adapters';
import {
  GMAIL_TOOLS,
  MYJIRA_TOOLS,
  validateSchemaValue,
  type PlanResponse,
  type PlanStep,
  type PluginRuntimeContext,
  type ServicePlugin,
  type ToolDefinition,
} from '@wap/tool-schemas';
import { PluginRegistry } from '../../src/services/plugins/registry.js';
import { ChatService } from '../../src/services/chat-service.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import {
  bindPlanToRuntime,
  bindPlanWithScopedRegistry,
  resolveAndValidateExecutionPlugins,
} from '../../src/services/plugins/plan-binding.js';
import { nativeDefinitionHash } from '../../src/services/plugins/native-definition-hash.js';
import {
  evaluateRuntimeFeatureFlag,
  registeredNativeIds,
} from '../../src/services/plugins/tool-ownership.js';
import { createPluginAwareGatherSearch } from '../../src/services/plugins/gather-dispatch.js';
import { runtimeToolCatalogWithMetadata } from '../../src/config/gmail-tools-runtime.js';
import { createDemoPlugin, DEMO_PLUGIN_TOOLS } from './fixtures/demo-plugin.js';
import { PHASE6_BUILTIN_IDS } from '../helpers/phase6-owners.js';
import {
  PHASE6_FIXTURE_ENCRYPTION_KEY,
  PHASE6_FIXTURE_IDS,
  buildPhase6BaseRegistry,
  captureBehavior,
  compareBehavior,
  compareCatalogs,
  createPhase6BaseFixtures,
  type BehaviorSnapshot,
} from '../helpers/native-parity.js';

function cloneWithSimulatedKind(
  sourceRegistry: PluginRegistry,
  overrideKinds: ReadonlyMap<string, 'native' | 'legacy_bridge'>,
  overrideResolvers?: ReadonlyMap<string, ServicePlugin['resolveRuntime']>,
): PluginRegistry {
  const reg = new PluginRegistry();
  for (const plugin of sourceRegistry.list()) {
    const kind = overrideKinds.get(plugin.id) ?? plugin.kind;
    const resolveRuntime = overrideResolvers?.get(plugin.id) ?? plugin.resolveRuntime;
    reg.register({
      ...plugin,
      kind,
      resolveRuntime,
    });
  }
  return reg;
}

describe('Phase 6A.1b (A2): runtime behavior capture and transition guards', () => {
  describe('P1-01: pre-migration pure-legacy plans vs simulated native kind flip', () => {
    const preMigrationCases: Array<{
      id: string;
      tool: string;
      args: Record<string, unknown>;
      workspaceMode: 'personal' | 'organization' | 'legacy';
      workspaceId: string | null;
    }> = [
      {
        id: 'notion',
        tool: 'notion.create_page',
        args: { databaseId: PHASE6_FIXTURE_IDS.notionDbOrg, title: 'Sprint Note' },
        workspaceMode: 'organization',
        workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
      },
      {
        id: 'sheets',
        tool: 'sheets.append_rows',
        args: { spreadsheetId: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms', sheet: 'Sheet1', rows: [['a', 'b']] },
        workspaceMode: 'organization',
        workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
      },
      {
        id: 'calendar',
        tool: 'calendar.create_event',
        args: { calendarId: 'team@group.calendar.google.com', summary: 'Standup', start: '2027-01-03T09:00:00Z', end: '2027-01-03T09:30:00Z' },
        workspaceMode: 'organization',
        workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
      },
      {
        id: 'slack',
        tool: 'slack.send_message',
        args: { channel: 'C01234567', text: 'Status update' },
        workspaceMode: 'organization',
        workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
      },
    ];

    it('detects MISSING_STEP_POLICY regression on all 4 pure-legacy plans when kind flips without compatibility handling', async () => {
      for (const tc of preMigrationCases) {
        const fixtures = createPhase6BaseFixtures();
        const controlRegistry = buildPhase6BaseRegistry(fixtures);
        const simulatedNativeRegistry = cloneWithSimulatedKind(
          controlRegistry,
          new Map([[tc.id, 'native']]),
        );

        const rawPlan: PlanResponse = {
          kind: 'plan',
          thinking: `Pre-migration ${tc.id} plan`,
          summary: `Execute ${tc.tool}`,
          warnings: [],
          steps: [
            {
              id: 's1',
              tool: tc.tool,
              description: `Run ${tc.tool}`,
              args: tc.args as any,
              dependsOn: [],
            },
          ],
        };

        const planCtx: PluginRuntimeContext = {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: tc.workspaceMode,
          workspaceId: tc.workspaceId,
          phase: 'planning',
          runtimeMode: 'live',
        };
        const execCtx: PluginRuntimeContext = {
          ...planCtx,
          phase: 'execution',
        };

        // Plan created on base (before migration): stays pure-legacy without stepPolicies
        const preMigrationPlan = await bindPlanWithScopedRegistry(
          rawPlan,
          controlRegistry,
          () => planCtx,
        );
        expect(preMigrationPlan.connections?.stepPolicies).toBeUndefined();

        // Control: base evaluates pre-migration plan cleanly
        const controlBehavior = await captureBehavior(
          controlRegistry,
          execCtx,
          `p1-01:${tc.id}:control`,
          { planToValidate: preMigrationPlan },
        );
        expect(controlBehavior.policyCheck.ok).toBe(true);

        // Simulated broken candidate: flipping kind alone causes MISSING_STEP_POLICY on stored plan
        const brokenBehavior = await captureBehavior(
          simulatedNativeRegistry,
          execCtx,
          `p1-01:${tc.id}:simulated`,
          { planToValidate: preMigrationPlan },
        );
        expect(brokenBehavior.policyCheck).toMatchObject({
          ok: false,
          code: 'MISSING_STEP_POLICY',
        });

        // Newly bound plan created AFTER kind flip passes on the simulated registry
        const newlyBoundPlan = await bindPlanWithScopedRegistry(
          rawPlan,
          simulatedNativeRegistry,
          () => planCtx,
        );
        expect(newlyBoundPlan.connections?.stepPolicies?.s1?.pluginId).toBe(tc.id);
        const freshCheck = await resolveAndValidateExecutionPlugins(
          simulatedNativeRegistry,
          newlyBoundPlan,
          () => execCtx,
        );
        expect(freshCheck.ok).toBe(true);

        // Comparator MUST detect the compatibility regression between control and broken candidate
        const diffs = compareBehavior(controlBehavior, brokenBehavior);
        expect(diffs.some((d) => d.includes('policyCheck.ok'))).toBe(true);
        expect(diffs.some((d) => d.includes('MISSING_STEP_POLICY'))).toBe(true);
      }
    });

    it('Phase 6A.2 A4a: ExecutionService.approveAndStart persists superseded on permanent repreview failure and prevents re-approval on rollback', async () => {
      const fixtures = createPhase6BaseFixtures();
      const baseRegistry = buildPhase6BaseRegistry(fixtures);
      const candidateRegistry = cloneWithSimulatedKind(
        baseRegistry,
        new Map([['slack', 'native']]),
      );

      const rawPlan: PlanResponse = {
        kind: 'plan',
        thinking: 'Pre-migration slack plan',
        summary: 'Send Slack message',
        warnings: [],
        steps: [
          {
            id: 's1',
            tool: 'slack.send_message',
            description: 'Send',
            args: { channel: 'C01234567', text: 'hello' },
            dependsOn: [],
          },
        ],
      };
      const planCtx: PluginRuntimeContext = {
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'organization',
        workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
        phase: 'planning',
        runtimeMode: 'live',
      };
      const preMigrationPlan = await bindPlanWithScopedRegistry(rawPlan, baseRegistry, () => planCtx);
      const planText = JSON.stringify(preMigrationPlan);
      const planHash = createHash('sha256').update(planText, 'utf8').digest('hex');

      const stored = {
        id: '50000000-0000-4000-8000-000000000001',
        conv_id: '60000000-0000-4000-8000-000000000001',
        plan_json: preMigrationPlan,
        plan_text: planText,
        plan_hash: planHash,
        status: 'pending',
        expires_at: new Date(Date.now() + 30 * 60_000),
        decided_at: null as Date | null,
        created_at: new Date(),
      };
      const otherPending = {
        ...stored,
        id: '50000000-0000-4000-8000-000000000002',
        status: 'pending',
      };
      const plansById = new Map<string, typeof stored>([
        [stored.id, stored],
        [otherPending.id, otherPending],
      ]);

      const writes: string[] = [];
      const planRepo: any = {
        getPlan: vi.fn(async (id: string) => {
          const row = plansById.get(id);
          return row ? { ...row } : null;
        }),
        approvePlan: vi.fn(async (id: string, expectedHash: string, uid: string) => {
          const row = plansById.get(id);
          if (!row || expectedHash !== row.plan_hash || uid !== PHASE6_FIXTURE_IDS.userA) return false;
          if (row.status !== 'pending') return false;
          row.status = 'approved';
          row.decided_at = new Date();
          return true;
        }),
        supersedePendingForRepreview: vi.fn(async (id: string, expectedHash: string, uid: string) => {
          const row = plansById.get(id);
          if (!row || expectedHash !== row.plan_hash || uid !== PHASE6_FIXTURE_IDS.userA) return false;
          if (row.status !== 'pending') return false;
          row.status = 'superseded';
          return true;
        }),
        updatePlanStatus: vi.fn(async () => {}),
      };
      const convRepo: any = {
        getConversation: vi.fn(async () => ({
          id: stored.conv_id,
          user_id: PHASE6_FIXTURE_IDS.userA,
          workspace_mode: 'organization',
          workspace_id: PHASE6_FIXTURE_IDS.workspaceOrg,
        })),
      };
      const stepRepo: any = {
        listSteps: vi.fn(async () => []),
        createStep: vi.fn(async () => ({ id: 'step-row-1' })),
        updateStepStatus: vi.fn(async () => ({})),
      };
      const adapterFactory: any = {
        getAdapterForService: vi.fn(async () => ({
          execute: async (tool: string) => {
            writes.push(tool);
            return { ok: true };
          },
        })),
      };

      // 1. Wrong hash must NOT supersede the pending plan
      const candidateExec = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        adapterFactory,
        pluginRegistry: candidateRegistry,
        enforceReportGrounding: false,
      });
      const wrongHashRes = await candidateExec.approveAndStart(stored.id, PHASE6_FIXTURE_IDS.userA, {
        planHash: '0'.repeat(64),
      });
      expect(wrongHashRes.status).toBe(409);
      expect(stored.status).toBe('pending');
      expect(planRepo.supersedePendingForRepreview).not.toHaveBeenCalled();

      // 2. Non-owner must NOT supersede owner's pending plan
      const wrongOwnerRes = await candidateExec.approveAndStart(stored.id, PHASE6_FIXTURE_IDS.userB, {
        planHash,
      });
      expect(wrongOwnerRes.status).toBe(403);
      expect(stored.status).toBe('pending');
      expect(planRepo.supersedePendingForRepreview).not.toHaveBeenCalled();

      // 3. Transient plugin error must NOT supersede the pending plan
      const transientRegistry = cloneWithSimulatedKind(
        baseRegistry,
        new Map([['slack', 'native']]),
        new Map([['slack', async () => { throw new Error('TRANSIENT_DB_TIMEOUT'); }]]),
      );
      const transientExec = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        adapterFactory,
        pluginRegistry: transientRegistry,
        enforceReportGrounding: false,
      });
      const transientRes = await transientExec.approveAndStart(stored.id, PHASE6_FIXTURE_IDS.userA, {
        planHash,
      });
      expect(transientRes.status).toBe(409);
      expect(stored.status).toBe('pending');
      expect(planRepo.supersedePendingForRepreview).not.toHaveBeenCalled();

      // 4. Candidate permanent repreview failure supersedes ONLY this plan and emits 0 writes
      const repreviewRes = await candidateExec.approveAndStart(stored.id, PHASE6_FIXTURE_IDS.userA, {
        planHash,
      });
      expect(repreviewRes).toMatchObject({
        success: false,
        status: 409,
        code: 'MISSING_STEP_POLICY',
        repreviewRequired: true,
        superseded: true,
      });
      expect(stored.status).toBe('superseded');
      expect(otherPending.status).toBe('pending');
      expect(writes).toHaveLength(0);

      // 5. Rollback to base registry: re-approving exact same ID + hash fails closed with 0 writes
      const baseExec = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        adapterFactory,
        pluginRegistry: baseRegistry,
        enforceReportGrounding: false,
      });
      const rollbackApproveRes = await baseExec.approveAndStart(stored.id, PHASE6_FIXTURE_IDS.userA, {
        planHash,
      });
      expect(rollbackApproveRes.success).toBe(false);
      expect(rollbackApproveRes.status).toBe(409);
      expect(stored.status).toBe('superseded');
      expect(writes).toHaveLength(0);

      // 6. DB write error during supersede must return 503 REPREVIEW_PERSIST_FAILED and NOT falsely claim superseded
      stored.status = 'pending';
      planRepo.supersedePendingForRepreview.mockRejectedValueOnce(new Error('DB_WRITE_FAILED'));
      const dbErrRes = await candidateExec.approveAndStart(stored.id, PHASE6_FIXTURE_IDS.userA, {
        planHash,
      });
      expect(dbErrRes).toMatchObject({
        success: false,
        status: 503,
        code: 'REPREVIEW_PERSIST_FAILED',
      });
      expect(dbErrRes.superseded).not.toBe(true);
      expect(stored.status).toBe('pending');

      // 7. Concurrent approval winning (0 rows superseded) must re-read status, preserve winning state, and NOT suggest re-preview
      planRepo.supersedePendingForRepreview.mockImplementationOnce(async () => {
        stored.status = 'approved';
        stored.decided_at = new Date();
        return false;
      });
      const concurrentWinRes = await candidateExec.approveAndStart(stored.id, PHASE6_FIXTURE_IDS.userA, {
        planHash,
      });
      expect(concurrentWinRes.status).toBe(409);
      expect(concurrentWinRes.superseded).toBe(false);
      expect(concurrentWinRes.repreviewRequired).not.toBe(true);
      expect(concurrentWinRes.error).toContain('approved');
      expect(stored.status).toBe('approved');

      // 8. Expired plan returns 410 and NEVER calls supersedePendingForRepreview
      stored.status = 'pending';
      stored.decided_at = null;
      stored.expires_at = new Date(Date.now() - 60_000);
      const callsBeforeExpired = planRepo.supersedePendingForRepreview.mock.calls.length;
      const expiredRes = await candidateExec.approveAndStart(stored.id, PHASE6_FIXTURE_IDS.userA, {
        planHash,
      });
      expect(expiredRes.status).toBe(410);
      expect(planRepo.supersedePendingForRepreview.mock.calls.length).toBe(callsBeforeExpired);

      // 9. Already reconciliation_required plan (unknown step) is NEVER superseded or offered re-preview
      stored.status = 'reconciliation_required';
      stored.expires_at = new Date(Date.now() + 30 * 60_000);
      const callsBeforeReconcile = planRepo.supersedePendingForRepreview.mock.calls.length;
      const reconcileRes = await candidateExec.approveAndStart(stored.id, PHASE6_FIXTURE_IDS.userA, {
        planHash,
      });
      expect(reconcileRes.status).toBe(409);
      expect(reconcileRes.repreviewRequired).not.toBe(true);
      expect(reconcileRes.superseded).not.toBe(true);
      expect(stored.status).toBe('reconciliation_required');
      expect(planRepo.supersedePendingForRepreview.mock.calls.length).toBe(callsBeforeReconcile);
      expect(writes).toHaveLength(0);
    });
  });

  describe('P1-02 (Phase 6A.2 A5): single source of authority across catalog, Gather, and execution', () => {
    it('enforces 0 leaked tools, 0 legacy lookups, 0 legacyGather fallbacks when native Notion returns null/throws/empty, 1 lookup when valid, and forwards jiraContext for MyJira Gather', async () => {
      const fixtures = createPhase6BaseFixtures();
      let legacyLookupCount = 0;
      const countingNotionConnection = async (uid: string) => {
        legacyLookupCount += 1;
        return fixtures.notionConnection(uid);
      };
      const baseWithCounter = buildPhase6BaseRegistry({
        ...fixtures,
        notionConnection: countingNotionConnection,
      });

      // registeredNativeIds reflects registration only (excludes legacy_bridge and external)
      const baseNativeIds = registeredNativeIds(baseWithCounter);
      expect([...baseNativeIds].sort()).toEqual(['github', 'trello']);

      const ctx: PluginRuntimeContext = {
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'personal',
        workspaceId: null,
        phase: 'planning',
        runtimeMode: 'live',
      };

      // 1. Simulated native returns null while legacy lookup still reports connected
      const nativeNullReg = cloneWithSimulatedKind(
        baseWithCounter,
        new Map([['notion', 'native']]),
        new Map([['notion', async () => null]]),
      );
      expect(registeredNativeIds(nativeNullReg).has('notion')).toBe(true);

      let legacyGatherCalls = 0;
      const gatherOnNull = createPluginAwareGatherSearch({
        pluginRegistry: nativeNullReg,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        legacyGather: async ({ tool }) => {
          legacyGatherCalls += 1;
          return { legacyTool: tool };
        },
      });

      legacyLookupCount = 0;
      const liveCatalogOnNull = await runtimeToolCatalogWithMetadata(
        'live',
        fixtures.credentialRepo,
        PHASE6_FIXTURE_ENCRYPTION_KEY,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'personal',
          workspaceId: null,
          gmailEnabled: false,
          notionEnabled: true,
          notionConnection: countingNotionConnection,
          pluginRegistry: nativeNullReg,
        },
      );
      expect(liveCatalogOnNull.tools.filter((t) => t.service === 'notion')).toEqual([]);
      expect(legacyLookupCount).toBe(0);

      // Sandbox mode must ALSO exclude denied native Notion tools (no ALL_TOOLS/NOTION_OAUTH_TOOLS leak)
      const sandboxCatalogOnNull = await runtimeToolCatalogWithMetadata(
        'sandbox',
        fixtures.credentialRepo,
        PHASE6_FIXTURE_ENCRYPTION_KEY,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'personal',
          workspaceId: null,
          gmailEnabled: false,
          notionEnabled: true,
          notionConnection: countingNotionConnection,
          pluginRegistry: nativeNullReg,
        },
      );
      expect(sandboxCatalogOnNull.tools.filter((t) => t.service === 'notion')).toEqual([]);
      expect(legacyLookupCount).toBe(0);

      await expect(
        gatherOnNull({
          tool: 'notion.search_databases',
          args: { query: 'sprint' },
          actor: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'personal', workspaceId: null },
        }),
      ).rejects.toThrow(/TOOL_UNAVAILABLE/);
      expect(legacyGatherCalls).toBe(0);

      // Unmigrated legacy_bridge control ID (slack) still delegates cleanly to legacyGather
      const controlLegacyOut = await gatherOnNull({
        tool: 'slack.search_channels',
        args: { query: 'general' },
        actor: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'organization', workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg },
      });
      expect(controlLegacyOut).toEqual({ legacyTool: 'slack.search_channels' });
      expect(legacyGatherCalls).toBe(1);

      const expectedDeniedSnapshot: BehaviorSnapshot = {
        caseId: 'p1-02:notion-denied',
        phase: 'planning',
        workspaceMode: 'personal',
        runtimeMode: 'live',
        visibleTools: [],
        ownersByTool: {},
        resolverStatus: { resolvedPluginIds: ['notion'], errorsByPlugin: {}, toolConflicts: {} },
        branchCalled: 'blocked_denied',
        outputShape: 'error',
        nextPageToken: null,
        policyCheck: { ok: true },
        counts: { legacyLookupCalls: 0, adapterCalls: 0, transportCalls: 0, reads: 0, writes: 0 },
        receiptStatus: 'none',
      };
      const fixedNullSnapshot = await captureBehavior(
        nativeNullReg,
        ctx,
        'p1-02:notion-denied',
        {
          serviceFilter: 'notion',
          catalogProbe: async () => liveCatalogOnNull.tools.filter((t) => t.service === 'notion'),
          gatherProbe: {
            tool: 'notion.search_databases',
            args: { query: 'sprint' },
            legacyGatherResult: { databases: [] },
          },
        },
      );
      expect(compareBehavior(expectedDeniedSnapshot, fixedNullSnapshot)).toEqual([]);

      // 2. Simulated native throws while legacy lookup reports connected -> 0 tools, 0 legacyGather, error surfaced
      const nativeThrowReg = cloneWithSimulatedKind(
        baseWithCounter,
        new Map([['notion', 'native']]),
        new Map([
          [
            'notion',
            async () => {
              throw new Error('NOTION_NATIVE_BACKEND_DOWN');
            },
          ],
        ]),
      );
      legacyLookupCount = 0;
      const liveCatalogOnThrow = await runtimeToolCatalogWithMetadata(
        'live',
        fixtures.credentialRepo,
        PHASE6_FIXTURE_ENCRYPTION_KEY,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'personal',
          workspaceId: null,
          gmailEnabled: false,
          notionEnabled: true,
          notionConnection: countingNotionConnection,
          pluginRegistry: nativeThrowReg,
        },
      );
      expect(liveCatalogOnThrow.tools.filter((t) => t.service === 'notion')).toEqual([]);
      expect(legacyLookupCount).toBe(0);
      const simulatedThrowSnapshot = await captureBehavior(
        nativeThrowReg,
        ctx,
        'p1-02:notion-throw',
        {
          serviceFilter: 'notion',
          gatherProbe: {
            tool: 'notion.search_databases',
            args: { query: 'sprint' },
            legacyGatherResult: { databases: [] },
          },
        },
      );
      expect(simulatedThrowSnapshot.resolverStatus.errorsByPlugin.notion).toContain(
        'NOTION_NATIVE_BACKEND_DOWN',
      );
      expect(simulatedThrowSnapshot.branchCalled).toBe('blocked_error');
      expect(simulatedThrowSnapshot.counts.legacyLookupCalls).toBe(0);

      // 3. Simulated native returns empty tools: [] -> 0 tools, 0 legacyGather
      const nativeEmptyReg = cloneWithSimulatedKind(
        baseWithCounter,
        new Map([['notion', 'native']]),
        new Map([
          [
            'notion',
            async () => ({
              pluginId: 'notion',
              tools: [],
              bindings: {},
              toolBindings: {},
              createAdapter: async () => ({ execute: async () => ({}) }),
            }),
          ],
        ]),
      );
      legacyLookupCount = 0;
      const liveCatalogOnEmpty = await runtimeToolCatalogWithMetadata(
        'live',
        fixtures.credentialRepo,
        PHASE6_FIXTURE_ENCRYPTION_KEY,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'personal',
          workspaceId: null,
          gmailEnabled: false,
          notionEnabled: true,
          notionConnection: countingNotionConnection,
          pluginRegistry: nativeEmptyReg,
        },
      );
      expect(liveCatalogOnEmpty.tools.filter((t) => t.service === 'notion')).toEqual([]);
      expect(legacyLookupCount).toBe(0);
      let emptyLegacyGatherCalls = 0;
      const gatherOnEmpty = createPluginAwareGatherSearch({
        pluginRegistry: nativeEmptyReg,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        legacyGather: async () => {
          emptyLegacyGatherCalls += 1;
          return { databases: [] };
        },
      });
      await expect(
        gatherOnEmpty({
          tool: 'notion.search_databases',
          args: { query: 'sprint' },
          actor: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'personal', workspaceId: null },
        }),
      ).rejects.toThrow(/TOOL_UNAVAILABLE/);
      expect(emptyLegacyGatherCalls).toBe(0);

      // 4. Valid connected simulated native Notion: single lookup call during catalog build (no double lookup!)
      legacyLookupCount = 0;
      const nativeValidReg = cloneWithSimulatedKind(baseWithCounter, new Map([['notion', 'native']]));
      const validCatalog = await runtimeToolCatalogWithMetadata(
        'live',
        fixtures.credentialRepo,
        PHASE6_FIXTURE_ENCRYPTION_KEY,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'personal',
          workspaceId: null,
          gmailEnabled: false,
          notionEnabled: true,
          notionConnection: countingNotionConnection,
          pluginRegistry: nativeValidReg,
        },
      );
      expect(validCatalog.tools.filter((t) => t.service === 'notion').length).toBeGreaterThan(0);
      expect(legacyLookupCount).toBe(1);

      // 5. Conflicting native plugins claiming same tool block contested tool while healthy plugin still works
      const conflictReg = cloneWithSimulatedKind(baseWithCounter, new Map([['notion', 'native']]));
      conflictReg.allowTrustedReplacement('notion_shadow', 'notion');
      conflictReg.register({
        id: 'notion_shadow',
        kind: 'native',
        displayName: 'Notion Shadow',
        description: 'Conflicting Notion claimant',
        ui: { category: 'knowledge_base', iconKey: 'notion', connectMode: 'oauth2' },
        resolveRuntime: async (rCtx) => {
          const orig = await nativeValidReg.get('notion')!.resolveRuntime(rCtx);
          if (!orig) return null;
          return {
            ...orig,
            pluginId: 'notion_shadow',
            bindings: {
              'native:notion_shadow': {
                ...Object.values(orig.bindings)[0]!,
                pluginId: 'notion_shadow',
                bindingKey: 'native:notion_shadow',
              },
            },
            toolBindings: Object.fromEntries(orig.tools.map((t) => [t.name, 'native:notion_shadow'])),
          };
        },
      });
      conflictReg.register(createDemoPlugin());
      const conflictCatalog = await runtimeToolCatalogWithMetadata(
        'live',
        fixtures.credentialRepo,
        PHASE6_FIXTURE_ENCRYPTION_KEY,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'personal',
          workspaceId: null,
          gmailEnabled: false,
          notionEnabled: true,
          notionConnection: countingNotionConnection,
          pluginRegistry: conflictReg,
        },
      );
      expect(conflictCatalog.tools.some((t) => t.name === 'notion.search_databases')).toBe(false);
      expect(conflictCatalog.tools.some((t) => t.name === 'demo.list_items')).toBe(true);

      // 6. Simulated native MyJira in Gather receives verified jiraContext (allowed when true, blocked before HTTP & legacyGather when false/missing)
      const myjiraHttpCalls: Array<{ tool: string; args: unknown }> = [];
      let myjiraLegacyGatherCalls = 0;
      const nativeMyJiraReg = cloneWithSimulatedKind(
        baseWithCounter,
        new Map([['myjira', 'native']]),
        new Map([
          [
            'myjira',
            async (rCtx) => {
              const orig = await baseWithCounter.get('myjira')!.resolveRuntime(rCtx);
              if (!orig) return null;
              return {
                ...orig,
                createAdapter: async () => ({
                  execute: async (t, a) => {
                    myjiraHttpCalls.push({ tool: t, args: a });
                    return { issues: [{ key: 'ATIT-1' }] };
                  },
                }),
              };
            },
          ],
        ]),
      );
      const myjiraGather = createPluginAwareGatherSearch({
        pluginRegistry: nativeMyJiraReg,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        isFeatureEnabled: (flag, a) =>
          evaluateRuntimeFeatureFlag(flag, {
            jiraAvailable: true,
            jiraLlmEgressEnabled: true,
            workspaceMode: a?.workspaceMode,
            workspaceId: a?.workspaceId,
            jiraContext: a?.jiraContext,
          }),
        legacyGather: async () => {
          myjiraLegacyGatherCalls += 1;
          return { issues: [] };
        },
      });

      // Missing / false jiraContext -> blocked before both native adapter & legacyGather
      await expect(
        myjiraGather({
          tool: 'myjira.search_issues',
          args: { jql: 'project = ATIT' },
          actor: {
            userId: PHASE6_FIXTURE_IDS.userA,
            workspaceMode: 'organization',
            workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
            jiraContext: false,
          },
        }),
      ).rejects.toThrow(/TOOL_UNAVAILABLE/);
      expect(myjiraHttpCalls).toHaveLength(0);
      expect(myjiraLegacyGatherCalls).toBe(0);

      // Verified jiraContext: true -> executes through native adapter with 0 legacyGather calls
      const myjiraOut = await myjiraGather({
        tool: 'myjira.search_issues',
        args: { jql: 'project = ATIT' },
        actor: {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'organization',
          workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
          jiraContext: true,
        },
      });
      expect(myjiraOut).toEqual({ issues: [{ key: 'ATIT-1' }] });
      expect(myjiraHttpCalls).toHaveLength(1);
      expect(myjiraLegacyGatherCalls).toBe(0);

      // 7. Sandbox mode preserves native trusted-replacement tools (e.g. slack_v2 replacing slack) while stripping base slack tools
      const replacementReg = new PluginRegistry();
      replacementReg.allowTrustedReplacement('slack_v2', 'slack');
      replacementReg.register({
        id: 'slack_v2',
        kind: 'native',
        displayName: 'Slack v2',
        description: 'Trusted replacement for Slack',
        ui: { category: 'messaging', iconKey: 'slack', connectMode: 'shared_credentials' },
        resolveRuntime: async () => ({
          pluginId: 'slack_v2',
          tools: [
            {
              name: 'slack.send_message',
              service: 'slack',
              description: 'Native replacement Slack send',
              sideEffect: 'write',
              riskLevel: 'high',
              inputSchema: { type: 'object', properties: { channel: { type: 'string' }, text: { type: 'string' } }, required: ['channel', 'text'] },
              outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
            },
          ],
          bindings: {
            'native:slack_v2': {
              pluginId: 'slack_v2',
              bindingKey: 'native:slack_v2',
              credentialId: 'cred-slack-v2',
              identityVersion: 1,
            },
          },
          toolBindings: { 'slack.send_message': 'native:slack_v2' },
          createAdapter: async () => ({ execute: async () => ({ ok: true }) }),
        }),
      });
      const sandboxReplacementCatalog = await runtimeToolCatalogWithMetadata(
        'sandbox',
        fixtures.credentialRepo,
        PHASE6_FIXTURE_ENCRYPTION_KEY,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'organization',
          workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
          gmailEnabled: false,
          pluginRegistry: replacementReg,
        },
      );
      const sandboxSlackTools = sandboxReplacementCatalog.tools.filter((t) => t.service === 'slack');
      expect(sandboxSlackTools.map((t) => t.name)).toEqual(['slack.send_message']);
    });
  });

  describe('P1-03 (Phase 6A.2 A6): Gather paginated search vs execution array contract via server-owned gatherInvocation context', () => {
    it('preserves searchOutputSchema pagination in Gather, array outputSchema + $ref[0] indexing in execution, blocks arg spoofing, and keeps internal page tool hidden', async () => {
      const fetchCalls: string[] = [];
      const fakeFetch: typeof fetch = async (input) => {
        const url = String(input);
        fetchCalls.push(url);
        if (url.includes('/threads?') && !url.includes('pageToken=NEXT')) {
          return new Response(
            JSON.stringify({ threads: [], nextPageToken: 'NEXT' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/threads?') && url.includes('pageToken=NEXT')) {
          return new Response(
            JSON.stringify({ threads: [{ id: 'thread-page-2' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/threads/thread-page-2')) {
          return new Response(
            JSON.stringify({
              id: 'thread-page-2',
              messages: [
                {
                  id: 'msg-2',
                  internalDate: String(Date.parse('2027-01-02T00:00:00Z')),
                  snippet: 'Second page result',
                  payload: {
                    mimeType: 'text/plain',
                    body: { data: Buffer.from('Hello from page 2 body', 'utf8').toString('base64url') },
                    headers: [
                      { name: 'Subject', value: 'Follow-up' },
                      { name: 'From', value: 'bob@example.test' },
                      { name: 'To', value: 'alice@example.test' },
                      { name: 'Date', value: 'Sat, 02 Jan 2027 00:00:00 +0000' },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ error: 'unexpected url' }), { status: 404 });
      };

      const gmailAdapter = createGmailToolAdapter({
        tokens: { getAccessToken: async () => 'fixture-access-token' },
        baseUrl: 'https://gmail.fixture.test',
        fetchFn: fakeFetch,
      });

      const fixtures = createPhase6BaseFixtures();
      const baseRegistry = buildPhase6BaseRegistry(fixtures);
      const observedExecContexts: Array<{ phase?: string; gatherInvocation?: boolean }> = [];
      const nativeGmailRegistry = cloneWithSimulatedKind(
        baseRegistry,
        new Map([['gmail', 'native']]),
        new Map([
          [
            'gmail',
            async (rCtx) => {
              const orig = await baseRegistry.get('gmail')!.resolveRuntime(rCtx);
              if (!orig) return null;
              return {
                ...orig,
                createAdapter: async (_bindingKey, execCtx) => {
                  observedExecContexts.push({
                    phase: execCtx.phase,
                    gatherInvocation: execCtx.gatherInvocation,
                  });
                  const isGather = execCtx.gatherInvocation === true;
                  return {
                    execute: async (tool, args, opts) =>
                      gmailAdapter.execute(
                        isGather && tool === 'gmail.search_threads' ? GMAIL_SEARCH_PAGE_TOOL : tool,
                        args,
                        { signal: opts?.signal ?? execCtx.signal },
                      ),
                  };
                },
              };
            },
          ],
        ]),
      );

      const searchToolDef = GMAIL_TOOLS.find((t) => t.name === 'gmail.search_threads')!;
      expect(searchToolDef.searchOutputSchema).toBeDefined();

      // 1. Internal pagination tool must NEVER be exposed in planner/runtime catalog
      const gmailCatalog = await runtimeToolCatalogWithMetadata(
        'live',
        fixtures.credentialRepo,
        PHASE6_FIXTURE_ENCRYPTION_KEY,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'personal',
          workspaceId: null,
          gmailEnabled: true,
          gmailOAuthClientId: 'gmail-client-fixture',
          pluginRegistry: nativeGmailRegistry,
        },
      );
      expect(gmailCatalog.tools.some((t) => t.name === 'gmail.search_threads')).toBe(true);
      expect(gmailCatalog.tools.some((t) => t.name === GMAIL_SEARCH_PAGE_TOOL)).toBe(false);

      const ctx: PluginRuntimeContext = {
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'personal',
        workspaceId: null,
        phase: 'planning',
        runtimeMode: 'live',
      };

      // 2. Gather Page 1 (empty + nextPageToken='NEXT') matches control snapshot & searchOutputSchema
      const controlSnap = await captureBehavior(baseRegistry, ctx, 'p1-03:gmail-empty-page', {
        serviceFilter: 'gmail',
        gatherProbe: {
          tool: 'gmail.search_threads',
          args: { query: 'from:bob@example.test' },
          legacyGatherImpl: async ({ tool, args, signal }) =>
            gmailAdapter.execute(
              tool === 'gmail.search_threads' ? GMAIL_SEARCH_PAGE_TOOL : tool,
              args,
              { signal },
            ),
        },
      });
      expect(controlSnap.outputShape).toBe('paginated_object');
      expect(controlSnap.nextPageToken).toBe('NEXT');

      const nativeSnap = await captureBehavior(nativeGmailRegistry, ctx, 'p1-03:gmail-empty-page', {
        serviceFilter: 'gmail',
        gatherProbe: {
          tool: 'gmail.search_threads',
          args: { query: 'from:bob@example.test' },
        },
      });
      expect(nativeSnap.outputShape).toBe('paginated_object');
      expect(nativeSnap.nextPageToken).toBe('NEXT');
      expect(nativeSnap.branchCalled).toBe('native_plugin');
      expect(
        compareBehavior(controlSnap, nativeSnap, new Set(['gmail'])).filter(
          (d) => !d.startsWith('branchCalled:') && !d.startsWith('counts.'),
        ),
      ).toEqual([]);

      // 3. Direct Gather page 1 + page 2 contract validation against searchOutputSchema
      const gatherSearch = createPluginAwareGatherSearch({
        pluginRegistry: nativeGmailRegistry,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        legacyGather: async () => {
          throw new Error('legacyGather must NOT run for native Gmail');
        },
      });
      const page1Out = (await gatherSearch({
        tool: 'gmail.search_threads',
        args: { query: 'from:bob@example.test' },
        actor: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'personal', workspaceId: null },
      })) as Record<string, unknown>;
      expect(page1Out).toEqual({ threads: [], nextPageToken: 'NEXT' });
      expect(validateSchemaValue(page1Out, searchToolDef.searchOutputSchema!, 'output', 'resolved')).toBeNull();
      expect(validateSchemaValue(page1Out, searchToolDef.outputSchema, 'output', 'resolved')).not.toBeNull();

      const page2Out = (await gatherSearch({
        tool: 'gmail.search_threads',
        args: { query: 'from:bob@example.test', pageToken: 'NEXT' },
        actor: { userId: PHASE6_FIXTURE_IDS.userA, workspaceMode: 'personal', workspaceId: null },
      })) as { threads: Array<{ id: string }>; nextPageToken?: string };
      expect(page2Out.threads).toHaveLength(1);
      expect(page2Out.threads[0]?.id).toBe('thread-page-2');
      expect(page2Out.nextPageToken).toBeUndefined();
      expect(validateSchemaValue(page2Out, searchToolDef.searchOutputSchema!, 'output', 'resolved')).toBeNull();
      expect(fetchCalls.some((u) => u.includes('pageToken=NEXT'))).toBe(true);

      // 4. Non-Gather planning read does NOT set gatherInvocation and model args cannot spoof it
      const planningRuntime = await nativeGmailRegistry.resolve(ctx);
      const nonGatherPlanningAdapter = await planningRuntime.createAdapter('native:gmail', {
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'personal',
        workspaceId: null,
        phase: 'planning',
        runtimeMode: 'live',
      });
      const nonGatherPlanningResult = await nonGatherPlanningAdapter.execute('gmail.search_threads', {
        query: 'from:bob@example.test',
      });
      expect(Array.isArray(nonGatherPlanningResult)).toBe(true);
      expect(validateSchemaValue(nonGatherPlanningResult, searchToolDef.outputSchema, 'output', 'resolved')).toBeNull();
      await expect(
        nonGatherPlanningAdapter.execute('gmail.search_threads', {
          query: 'from:bob@example.test',
          gatherInvocation: true,
        }),
      ).rejects.toThrow(/unsupported/i);

      // 5. Execution step gmail.search_threads returns an array matching outputSchema and downstream $ref[0] succeeds
      const rawExecPlan: PlanResponse = {
        kind: 'plan',
        thinking: 'Search threads then read first thread by index',
        summary: 'Read first matching Gmail thread',
        warnings: [],
        steps: [
          {
            id: 's1',
            tool: 'gmail.search_threads',
            description: 'Search second page of threads',
            args: { query: 'from:bob@example.test', pageToken: 'NEXT' },
            dependsOn: [],
          },
          {
            id: 's2',
            tool: 'gmail.get_thread',
            description: 'Read first thread from s1 array output',
            args: { threadId: { $ref: 's1.output[0].id' } },
            dependsOn: ['s1'],
          },
        ],
      };
      const boundExecPlan = await bindPlanWithScopedRegistry(rawExecPlan, nativeGmailRegistry, () => ctx);
      const planText = JSON.stringify(boundExecPlan);
      const planHash = createHash('sha256').update(planText, 'utf8').digest('hex');

      const storedPlan = {
        id: '50000000-0000-4000-8000-000000000063',
        conv_id: '60000000-0000-4000-8000-000000000063',
        plan_json: boundExecPlan,
        plan_text: planText,
        plan_hash: planHash,
        status: 'pending',
        expires_at: new Date(Date.now() + 30 * 60_000),
        decided_at: null as Date | null,
      };
      const stepRecords = new Map<string, any>();
      const planRepo: any = {
        getPlan: vi.fn(async () => ({ ...storedPlan })),
        approvePlan: vi.fn(async () => {
          if (storedPlan.status !== 'pending') return false;
          storedPlan.status = 'approved';
          storedPlan.decided_at = new Date();
          return true;
        }),
        updatePlanStatus: vi.fn(async (_id: string, status: string) => {
          storedPlan.status = status;
        }),
      };
      const stepRepo: any = {
        listSteps: vi.fn(async () => [...stepRecords.values()]),
        createStep: vi.fn(async (data: any) => {
          const rec = { id: `row-${data.stepId}`, step_id: data.stepId, status: 'pending', output_json: null };
          stepRecords.set(rec.id, rec);
          return rec;
        }),
        updateStepStatus: vi.fn(async (id: string, status: string, outputJson?: any) => {
          const rec = stepRecords.get(id);
          if (rec) {
            rec.status = status;
            if (outputJson !== undefined) rec.output_json = outputJson;
          }
          return rec;
        }),
      };
      const convRepo: any = {
        getConversation: vi.fn(async () => ({
          id: storedPlan.conv_id,
          user_id: PHASE6_FIXTURE_IDS.userA,
          workspace_mode: 'personal',
          workspace_id: null,
        })),
      };

      const execService = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        adapterFactory: { getAdapterForService: vi.fn() } as any,
        pluginRegistry: nativeGmailRegistry,
        enforceReportGrounding: false,
      });
      const execApprove = await execService.approveAndStart(storedPlan.id, PHASE6_FIXTURE_IDS.userA, {
        planHash,
      });
      expect(execApprove.success).toBe(true);
      await vi.waitFor(() => expect(storedPlan.status).toBe('completed'));

      const s1Row = stepRecords.get('row-s1');
      const s2Row = stepRecords.get('row-s2');
      expect(Array.isArray(s1Row?.output_json)).toBe(true);
      expect(s1Row?.output_json?.[0]?.id).toBe('thread-page-2');
      expect(validateSchemaValue(s1Row?.output_json, searchToolDef.outputSchema, 'output', 'resolved')).toBeNull();
      expect(validateSchemaValue(s1Row?.output_json, searchToolDef.searchOutputSchema!, 'output', 'resolved')).not.toBeNull();
      expect(s2Row?.status).toBe('succeeded');
      expect(s2Row?.output_json).toMatchObject({ id: 'thread-page-2', subject: 'Follow-up' });

      // 6. Legacy server.ts rewrite stays intact until 6B.07 and gather-dispatch.ts has zero Gmail literals
      const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
      const serverSrc = readFileSync(join(repoRoot, 'apps/chat-api/src/server.ts'), 'utf8');
      expect(serverSrc).toContain("tool === 'gmail.search_threads' ? GMAIL_SEARCH_PAGE_TOOL : tool");
      const gatherDispatchSrc = readFileSync(
        join(repoRoot, 'apps/chat-api/src/services/plugins/gather-dispatch.ts'),
        'utf8',
      );
      expect(gatherDispatchSrc).not.toMatch(/gmail/i);
      expect(observedExecContexts.some((c) => c.gatherInvocation === true)).toBe(true);
      expect(observedExecContexts.some((c) => c.phase === 'execution' && c.gatherInvocation !== true)).toBe(true);
    });
  });

  describe('R3-P1-02 (6A.1b measurement): schema mutation detection separated from 6A.2 runtime blocking', () => {
    it('detects title.maxLength drift in compareCatalogs alongside riskLevel, hash, and key-order controls', async () => {
      const baseDispatch = DEMO_PLUGIN_TOOLS.find((t) => t.name === 'demo.dispatch_item')!;
      const baseTool: ToolDefinition = structuredClone(baseDispatch);
      baseTool.inputSchema.properties.title.maxLength = 100;

      const schemaMutatedTool: ToolDefinition = structuredClone(baseTool);
      schemaMutatedTool.inputSchema.properties.title.maxLength = 20; // 'Test' remains valid!

      const riskMutatedTool: ToolDefinition = { ...structuredClone(baseTool), riskLevel: 'low' };

      const reorderedKeysTool: ToolDefinition = {
        outputSchema: { required: ['itemId'], properties: { dispatched: { type: 'boolean' }, itemId: { type: 'string' } }, type: 'object' },
        inputSchema: {
          additionalProperties: false,
          required: ['projectId', 'title'],
          properties: {
            title: { maxLength: 100, minLength: 1, type: 'string' },
            projectId: { minLength: 1, type: 'string' },
          },
          type: 'object',
        },
        riskLevel: baseTool.riskLevel,
        sideEffect: baseTool.sideEffect,
        description: baseTool.description,
        service: baseTool.service,
        name: baseTool.name,
      };

      // 1. Measurement gate (6A.1b): compareCatalogs catches schema drift & risk drift, ignores key reordering
      expect(compareCatalogs([baseTool], [schemaMutatedTool])).toContain(
        'demo.dispatch_item.inputSchema.properties.title.maxLength: 100 -> 20',
      );
      expect(compareCatalogs([baseTool], [riskMutatedTool])).toContain(
        'demo.dispatch_item.riskLevel: "high" -> "low"',
      );
      expect(compareCatalogs([baseTool], [reorderedKeysTool])).toEqual([]);

      // 2. Runtime controls: explicit hash mismatch & riskLevel mismatch block, reordered keys pass,
      // while unhashed schema mutation currently passes on dd2b4512 (proving why 6A.2 A4b is needed)
      const makeDemoReg = (tool: ToolDefinition, approvedHash?: string) => {
        const baseDemo = createDemoPlugin();
        const reg = new PluginRegistry();
        reg.register({
          ...baseDemo,
          resolveRuntime: async (ctx) => {
            const rt = await baseDemo.resolveRuntime(ctx);
            if (!rt) return null;
            return {
              ...rt,
              tools: [DEMO_PLUGIN_TOOLS[0]!, tool],
              ...(approvedHash
                ? { approvedDefinitionHashes: { 'demo.dispatch_item': approvedHash } }
                : {}),
            };
          },
        });
        return reg;
      };

      const ctx: PluginRuntimeContext = {
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'personal',
        workspaceId: null,
        phase: 'planning',
        runtimeMode: 'live',
      };
      const execCtx: PluginRuntimeContext = { ...ctx, phase: 'execution' };
      const plan: PlanResponse = {
        kind: 'plan',
        thinking: 'Dispatch demo item',
        summary: 'Dispatch item',
        warnings: [],
        steps: [
          {
            id: 's1',
            tool: 'demo.dispatch_item',
            description: 'Dispatch',
            args: { projectId: 'proj-alpha', title: 'Test' },
            dependsOn: [],
          },
        ],
      };

      // Unhashed baseline -> schema mutation passes runtime today (measurement caught it; 6A.2 will enforce runtime block)
      const boundUnhashed = await bindPlanWithScopedRegistry(plan, makeDemoReg(baseTool), () => ctx);
      const unhashedSchemaExec = await resolveAndValidateExecutionPlugins(
        makeDemoReg(schemaMutatedTool),
        boundUnhashed,
        () => execCtx,
      );
      expect(unhashedSchemaExec.ok).toBe(true);

      // Risk mutation blocks at runtime
      const riskExec = await resolveAndValidateExecutionPlugins(
        makeDemoReg(riskMutatedTool),
        boundUnhashed,
        () => execCtx,
      );
      expect(riskExec).toMatchObject({ ok: false, code: 'RISK_LEVEL_MISMATCH' });

      // Key reordering passes at runtime
      const reorderedExec = await resolveAndValidateExecutionPlugins(
        makeDemoReg(reorderedKeysTool),
        boundUnhashed,
        () => execCtx,
      );
      expect(reorderedExec.ok).toBe(true);

      // Explicit hash drift blocks with DEFINITION_HASH_MISMATCH
      const boundHashed = await bindPlanWithScopedRegistry(
        plan,
        makeDemoReg(baseTool, 'a'.repeat(64)),
        () => ctx,
      );
      const hashDriftExec = await resolveAndValidateExecutionPlugins(
        makeDemoReg(schemaMutatedTool, 'b'.repeat(64)),
        boundHashed,
        () => execCtx,
      );
      expect(hashDriftExec).toMatchObject({ ok: false, code: 'DEFINITION_HASH_MISMATCH' });

      // 3. Phase 6A.2 A4b runtime gate: simulated native plugin using nativeDefinitionHash blocks schema drift
      // across approve (with A4a supersede), pre-dispatch, and recovery, with 0 writes, while reordered keys run once
      const writes: Array<{ tool: string; args: unknown }> = [];
      const makeHashedDemoReg = (tool: ToolDefinition) => {
        const baseDemo = createDemoPlugin({
          onExecute: async (t, a) => {
            writes.push({ tool: t, args: a });
            return { itemId: 'ok-1', dispatched: true };
          },
        });
        const reg = new PluginRegistry();
        reg.register({
          ...baseDemo,
          resolveRuntime: async (rCtx) => {
            const rt = await baseDemo.resolveRuntime(rCtx);
            if (!rt) return null;
            return {
              ...rt,
              tools: [DEMO_PLUGIN_TOOLS[0]!, tool],
              approvedDefinitionHashes: {
                'demo.list_items': nativeDefinitionHash(DEMO_PLUGIN_TOOLS[0]!),
                'demo.dispatch_item': nativeDefinitionHash(tool),
              },
            };
          },
        });
        return reg;
      };

      const boundNativeHashed = await bindPlanWithScopedRegistry(
        plan,
        makeHashedDemoReg(baseTool),
        () => ctx,
      );
      const serialized = JSON.parse(JSON.stringify(boundNativeHashed)) as PlanResponse;
      expect(serialized.connections?.stepPolicies?.s1?.approvedDefinitionHash).toBe(
        nativeDefinitionHash(baseTool),
      );

      // (a) Pre-dispatch single-step check blocks schema drift even when title='Test' stays valid
      const preDispatchDrift = await resolveAndValidateExecutionPlugins(
        makeHashedDemoReg(schemaMutatedTool),
        serialized,
        () => execCtx,
        serialized.steps[0],
      );
      expect(preDispatchDrift).toMatchObject({
        ok: false,
        code: 'DEFINITION_HASH_MISMATCH',
        requiresRepreview: true,
      });

      // (b) Recovery check (with completedStepIds) blocks schema drift
      const recoveryDrift = await resolveAndValidateExecutionPlugins(
        makeHashedDemoReg(schemaMutatedTool),
        serialized,
        () => execCtx,
        undefined,
        { completedStepIds: new Set<string>() },
      );
      expect(recoveryDrift).toMatchObject({
        ok: false,
        code: 'DEFINITION_HASH_MISMATCH',
        requiresRepreview: true,
      });

      // (c) Approve flow via ExecutionService supersedes pending plan on schema drift with 0 writes
      const planText = JSON.stringify(serialized);
      const planHash = createHash('sha256').update(planText, 'utf8').digest('hex');
      const row = {
        id: '50000000-0000-4000-8000-000000000042',
        conv_id: '60000000-0000-4000-8000-000000000042',
        plan_json: serialized,
        plan_text: planText,
        plan_hash: planHash,
        status: 'pending',
        expires_at: new Date(Date.now() + 30 * 60_000),
        decided_at: null as Date | null,
      };
      const planRepo: any = {
        getPlan: vi.fn(async () => ({ ...row })),
        approvePlan: vi.fn(async () => {
          if (row.status !== 'pending') return false;
          row.status = 'approved';
          row.decided_at = new Date();
          return true;
        }),
        supersedePendingForRepreview: vi.fn(async () => {
          if (row.status !== 'pending') return false;
          row.status = 'superseded';
          return true;
        }),
        updatePlanStatus: vi.fn(async (_id: string, status: string) => {
          row.status = status;
        }),
      };
      const convRepo: any = {
        getConversation: vi.fn(async () => ({
          id: row.conv_id,
          user_id: PHASE6_FIXTURE_IDS.userA,
          workspace_mode: 'personal',
          workspace_id: null,
        })),
      };
      const stepRepo: any = {
        listSteps: vi.fn(async () => []),
        createStep: vi.fn(async () => ({ id: 'step-a4b-1' })),
        updateStepStatus: vi.fn(async () => ({})),
      };

      const driftedExecService = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        adapterFactory: { getAdapterForService: vi.fn() } as any,
        pluginRegistry: makeHashedDemoReg(schemaMutatedTool),
        enforceReportGrounding: false,
      });
      const driftApproveRes = await driftedExecService.approveAndStart(
        row.id,
        PHASE6_FIXTURE_IDS.userA,
        { planHash },
      );
      expect(driftApproveRes).toMatchObject({
        success: false,
        status: 409,
        code: 'DEFINITION_HASH_MISMATCH',
        repreviewRequired: true,
        superseded: true,
      });
      expect(row.status).toBe('superseded');
      expect(writes).toHaveLength(0);

      // (d) Control: key-reordered definition approves and executes exactly once
      row.status = 'pending';
      row.decided_at = null;
      const reorderedExecService = new ExecutionService({
        runtimeMode: 'live',
        planRepo,
        stepRepo,
        convRepo,
        adapterFactory: { getAdapterForService: vi.fn() } as any,
        pluginRegistry: makeHashedDemoReg(reorderedKeysTool),
        enforceReportGrounding: false,
      });
      const okApproveRes = await reorderedExecService.approveAndStart(
        row.id,
        PHASE6_FIXTURE_IDS.userA,
        { planHash },
      );
      expect(okApproveRes.success).toBe(true);
      await vi.waitFor(() => expect(writes).toHaveLength(1));
    });
  });

  describe('5-axis behavior matrix covering all 13 built-in IDs and negative cases', () => {
    it('covers all 13 built-in IDs across supported phases or retired/sandbox proof', async () => {
      const fixtures = createPhase6BaseFixtures();
      const liveRegistry = buildPhase6BaseRegistry(fixtures, { runtimeMode: 'live' });

      const orgPlanningCtx: PluginRuntimeContext = {
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'organization',
        workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
        phase: 'planning',
        runtimeMode: 'live',
        isFeatureEnabled: (f) => f === 'jiraPlanningAllowed' || f === 'jiraContext',
      };
      const personalPlanningCtx: PluginRuntimeContext = {
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'personal',
        workspaceId: null,
        phase: 'planning',
        runtimeMode: 'live',
      };

      const orgSnap = await captureBehavior(liveRegistry, orgPlanningCtx, 'axis:all13:org-planning');
      const personalSnap = await captureBehavior(
        liveRegistry,
        personalPlanningCtx,
        'axis:all13:personal-planning',
      );

      const seenToolsByService = new Map<string, number>();
      for (const snap of [orgSnap, personalSnap]) {
        for (const [, owner] of Object.entries(snap.ownersByTool)) {
          seenToolsByService.set(owner.pluginId, (seenToolsByService.get(owner.pluginId) ?? 0) + 1);
        }
      }

      for (const id of PHASE6_BUILTIN_IDS) {
        if (id === 'jira') {
          // Retired in live (0 tools), available only in canned sandbox scenario
          expect(seenToolsByService.get('jira') ?? 0).toBe(0);
          const prevSandboxScenario = process.env.SANDBOX_SCENARIO;
          process.env.SANDBOX_SCENARIO = 'four_service';
          try {
            const sandboxReg = buildPhase6BaseRegistry(fixtures, { runtimeMode: 'sandbox' });
            const jiraSandboxSnap = await captureBehavior(
              sandboxReg,
              {
                userId: PHASE6_FIXTURE_IDS.userA,
                workspaceMode: 'legacy',
                workspaceId: null,
                phase: 'planning',
                runtimeMode: 'sandbox',
              },
              'axis:jira:sandbox-four-service',
              { serviceFilter: 'jira' },
            );
            expect(jiraSandboxSnap.visibleTools.length).toBeGreaterThan(0);
          } finally {
            if (prevSandboxScenario === undefined) delete process.env.SANDBOX_SCENARIO;
            else process.env.SANDBOX_SCENARIO = prevSandboxScenario;
          }
        } else {
          expect(
            seenToolsByService.get(id) ?? 0,
            `Expected valid planning tools for built-in ID '${id}'`,
          ).toBeGreaterThan(0);
        }
      }
    });

    it('enforces user isolation, workspace normalization, feature flags, phase extended tools, revoke, fault isolation, and mixed-plan guards', async () => {
      const fixtures = createPhase6BaseFixtures();
      const flagsOffRegistry = buildPhase6BaseRegistry(fixtures, {
        runtimeMode: 'live',
        enableMySheetsDriveWriteTools: false,
        myslackWritesEnabled: false,
      });
      const flagsOnRegistry = buildPhase6BaseRegistry(fixtures, {
        runtimeMode: 'live',
        enableMySheetsDriveWriteTools: true,
        myslackWritesEnabled: true,
      });
      const registry = flagsOffRegistry;

      // 1. User B receives 0 personal tools
      const userBSnap = await captureBehavior(
        registry,
        {
          userId: PHASE6_FIXTURE_IDS.userB,
          workspaceMode: 'personal',
          workspaceId: null,
          phase: 'planning',
          runtimeMode: 'live',
        },
        'axis:user:unauthorized-b',
      );
      expect(userBSnap.visibleTools).toEqual([]);

      // 2. Workspace axis: organization without workspaceId blocks org-scoped services (myjira, sheets, calendar, github, trello)
      const missingWsSnap = await captureBehavior(
        registry,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'organization',
          workspaceId: null,
          phase: 'planning',
          runtimeMode: 'live',
        },
        'axis:workspace:missing-org-id',
      );
      expect(missingWsSnap.visibleTools.filter((t) => t.startsWith('myjira.'))).toEqual([]);
      expect(missingWsSnap.visibleTools.filter((t) => t.startsWith('sheets.'))).toEqual([]);
      expect(missingWsSnap.visibleTools.filter((t) => t.startsWith('github.'))).toEqual([]);

      // Normalized legacy (workspaceMode='personal', rawWorkspaceMode='legacy') stays scoped cleanly
      const normalizedLegacySnap = await captureBehavior(
        registry,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'personal',
          rawWorkspaceMode: 'legacy',
          workspaceId: null,
          phase: 'planning',
          runtimeMode: 'live',
        },
        'axis:workspace:normalized-legacy',
      );
      expect(normalizedLegacySnap.visibleTools.some((t) => t.startsWith('trello.'))).toBe(true);
      expect(normalizedLegacySnap.visibleTools.some((t) => t.startsWith('sheets.'))).toBe(false);

      // 3. Runtime flags: ON/OFF control for Drive writes and MySlack writes
      const flagsOffSnap = normalizedLegacySnap;
      const flagsOnSnap = await captureBehavior(
        flagsOnRegistry,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'personal',
          rawWorkspaceMode: 'legacy',
          workspaceId: null,
          phase: 'planning',
          runtimeMode: 'live',
        },
        'axis:flags:writes-on',
      );
      expect(flagsOffSnap.visibleTools).not.toContain('mysheets.create_doc');
      expect(flagsOffSnap.visibleTools).not.toContain('myslack.chat_postMessage');
      expect(flagsOffSnap.visibleTools).toContain('mysheets.list_drive_files');
      expect(flagsOffSnap.visibleTools).toContain('myslack.conversations_history');
      expect(flagsOnSnap.visibleTools).toContain('mysheets.create_doc');
      expect(flagsOnSnap.visibleTools).toContain('myslack.chat_postMessage');

      // 4. Phase axis: extended tools appear in planning/execution, NOT in catalog
      const orgCatalogSnap = await captureBehavior(
        registry,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'organization',
          workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
          phase: 'catalog',
          runtimeMode: 'live',
        },
        'axis:phase:org-catalog',
      );
      const orgPlanningSnap = await captureBehavior(
        registry,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'organization',
          workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
          phase: 'planning',
          runtimeMode: 'live',
        },
        'axis:phase:org-planning',
      );
      expect(orgCatalogSnap.visibleTools).not.toContain('slack.read_messages');
      expect(orgPlanningSnap.visibleTools).toContain('slack.read_messages');
      expect(orgCatalogSnap.visibleTools).not.toContain('sheets.update_rows');
      expect(orgPlanningSnap.visibleTools).toContain('sheets.update_rows');

      // 5. Revoke between preview and dispatch + mixed plan missing policy -> blocked
      let revoked = false;
      const revocableRegistry = buildPhase6BaseRegistry({
        ...fixtures,
        githubConnection: async (uid, scopeId) =>
          revoked ? { status: 'disconnected' } : fixtures.githubConnection(uid, scopeId),
      });
      const mixedPlan: PlanResponse = {
        kind: 'plan',
        thinking: 'Mixed GitHub + Slack',
        summary: 'List issues then notify Slack',
        warnings: [],
        steps: [
          { id: 's1', tool: 'github.list_issues', description: 'List', args: { repo: 'acme/platform' }, dependsOn: [] },
          { id: 's2', tool: 'slack.send_message', description: 'Notify', args: { channel: 'C01234567', text: 'ok' }, dependsOn: ['s1'] },
        ],
      };
      const orgPlanCtx: PluginRuntimeContext = {
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'organization',
        workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
        phase: 'planning',
        runtimeMode: 'live',
      };
      const boundMixed = await bindPlanWithScopedRegistry(mixedPlan, revocableRegistry, () => orgPlanCtx);
      revoked = true;
      const revokedSnap = await captureBehavior(
        revocableRegistry,
        { ...orgPlanCtx, phase: 'execution' },
        'axis:revoke:between-preview-and-dispatch',
        { planToValidate: boundMixed },
      );
      expect(revokedSnap.policyCheck).toMatchObject({ ok: false, code: 'TOOL_UNAVAILABLE' });

      // 6. Fault isolation: throwing plugin error is separated from empty result; healthy plugins survive
      const throwingReg = new PluginRegistry();
      throwingReg.register({
        id: 'failing_svc',
        kind: 'native',
        displayName: 'Failing',
        description: 'Throws',
        ui: { category: 'ops', iconKey: 'failing', connectMode: 'shared_credentials' },
        resolveRuntime: async () => {
          throw new Error('BACKEND_TIMEOUT');
        },
      });
      throwingReg.register({
        id: 'empty_svc',
        kind: 'native',
        displayName: 'Empty',
        description: 'Returns null',
        ui: { category: 'ops', iconKey: 'empty', connectMode: 'shared_credentials' },
        resolveRuntime: async () => null,
      });
      throwingReg.register(createDemoPlugin());

      const isolatedSnap = await captureBehavior(
        throwingReg,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'personal',
          workspaceId: null,
          phase: 'planning',
          runtimeMode: 'live',
        },
        'axis:negative:fault-isolation',
      );
      expect(isolatedSnap.resolverStatus.errorsByPlugin.failing_svc).toContain('BACKEND_TIMEOUT');
      expect(isolatedSnap.resolverStatus.errorsByPlugin.empty_svc).toBeUndefined();
      expect(isolatedSnap.resolverStatus.resolvedPluginIds).toContain('empty_svc');
      expect(isolatedSnap.visibleTools).toContain('demo.list_items');

      // 7. Conflicting owner: duplicate tool detected as toolConflict with 0 adapter calls
      const conflictReg = new PluginRegistry();
      const adapterSpy = vi.fn(async () => ({ items: [] }));
      conflictReg.register(createDemoPlugin({ onExecute: adapterSpy }));
      conflictReg.register({
        id: 'mirror_demo',
        kind: 'native',
        displayName: 'Mirror Demo',
        description: 'Conflicting owner',
        ui: { category: 'ops', iconKey: 'mirror', connectMode: 'shared_credentials' },
        resolveRuntime: async () => ({
          pluginId: 'mirror_demo',
          tools: [DEMO_PLUGIN_TOOLS[0]!],
          bindings: {
            'native:mirror_demo': {
              pluginId: 'mirror_demo',
              bindingKey: 'native:mirror_demo',
              credentialId: 'cred-mirror',
              identityVersion: 1,
            },
          },
          toolBindings: { 'demo.list_items': 'native:mirror_demo' },
          createAdapter: async () => ({ execute: adapterSpy }),
        }),
      });
      const conflictSnap = await captureBehavior(
        conflictReg,
        {
          userId: PHASE6_FIXTURE_IDS.userA,
          workspaceMode: 'personal',
          workspaceId: null,
          phase: 'planning',
          runtimeMode: 'live',
        },
        'axis:negative:duplicate-owner',
        {
          gatherProbe: {
            tool: 'demo.list_items',
            args: { projectId: 'proj-alpha' },
          },
        },
      );
      expect(conflictSnap.resolverStatus.toolConflicts['demo.list_items']).toEqual(
        expect.arrayContaining(['demo', 'mirror_demo']),
      );
      expect(conflictSnap.branchCalled).toBe('blocked_conflict');
      expect(adapterSpy).not.toHaveBeenCalled();
    });
  });

  describe('Task 6: transient DB error handling without false supersede (503 PROVENANCE_LOOKUP_FAILED / STEP_STATE_LOOKUP_FAILED)', () => {
    function makeExtReadFixture() {
      const extReadTool: ToolDefinition = {
        name: 'ext.crm_t6.lookup',
        service: 'external',
        description: 'Read CRM contact',
        sideEffect: 'read',
        riskLevel: 'low',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: { found: { type: 'boolean' } },
        },
      };
      const connectorId = '11111111-1111-4111-8111-111111111111';
      const bindingKey = `ext:${connectorId}`;
      const defHash = 'a'.repeat(64);
      const executeCalls: string[] = [];
      const reg = new PluginRegistry();
      reg.register({
        id: 'external',
        kind: 'external',
        displayName: 'External',
        description: 'External connectors',
        ui: { category: 'ops', iconKey: 'external', connectMode: 'shared_credentials' },
        resolveRuntime: async () => ({
          pluginId: 'external',
          tools: [extReadTool],
          bindings: {
            [bindingKey]: {
              pluginId: 'external',
              bindingKey,
              credentialId: 'cred-t6-ext',
              identityVersion: 1,
              connectorId,
              endpointOrigin: 'https://crm-t6.example.test',
              policyVersion: 1,
              definitionHashes: { 'ext.crm_t6.lookup': defHash },
            },
          },
          toolBindings: { 'ext.crm_t6.lookup': bindingKey },
          approvedDefinitionHashes: { 'ext.crm_t6.lookup': defHash },
          createAdapter: async () => ({
            execute: async (toolName: string) => {
              executeCalls.push(toolName);
              return { found: true };
            },
          }),
        }),
      });
      return { extReadTool, reg, executeCalls };
    }

    it('returns 503 without superseding pending plan on transient msgRepo/stepRepo DB errors and succeeds once DB recovers', async () => {
      const { reg, executeCalls } = makeExtReadFixture();
      const rt = await reg.resolve({
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'personal',
        workspaceId: null,
        phase: 'planning',
      });
      const boundPlan = bindPlanToRuntime(
        {
          kind: 'plan',
          thinking: 'External auto-read',
          summary: 'Lookup CRM contact',
          warnings: [],
          steps: [
            {
              id: 's1',
              tool: 'ext.crm_t6.lookup',
              description: 'Lookup contact',
              args: { id: 'c-1' },
              dependsOn: [],
            },
          ],
        },
        rt,
        { approvalRequiredStepIds: new Set<string>() },
      );
      const planText = JSON.stringify(boundPlan);
      const planHash = createHash('sha256').update(planText, 'utf8').digest('hex');

      const storedPlan: any = {
        id: '50000000-0000-4000-8000-000000000601',
        conv_id: '60000000-0000-4000-8000-000000000601',
        plan_json: boundPlan,
        plan_text: planText,
        plan_hash: planHash,
        status: 'pending',
        expires_at: new Date(Date.now() + 30 * 60_000),
        decided_at: null,
        conversation: {
          id: '60000000-0000-4000-8000-000000000601',
          user_id: PHASE6_FIXTURE_IDS.userA,
          workspace_mode: 'personal',
          workspace_id: null,
        },
      };

      let failListMessages = true;
      let failListSteps = false;
      const supersedeSpy = vi.fn(async () => {
        storedPlan.status = 'superseded';
        return true;
      });
      const execDonePromise = new Promise<any>((resolve) => {
        (storedPlan as any)._resolveDone = resolve;
      });

      const execSvc = new ExecutionService({
        runtimeMode: 'live',
        pluginRegistry: reg,
        isExternalReadAllowed: () => true,
        enforceReportGrounding: false,
        adapterFactory: {
          getAdapterForService: async () => {
            throw new Error('Unexpected legacy adapter');
          },
        },
        msgRepo: {
          listMessages: async () => {
            if (failListMessages) throw new Error('ECONNRESET: transient PG blip');
            return [
              {
                role: 'assistant',
                metadata: {
                  type: 'plan',
                  planId: storedPlan.id,
                  provenance: ['user'],
                },
              },
            ];
          },
        } as any,
        planRepo: {
          getPlan: async () => ({ ...storedPlan }),
          supersedePendingForRepreview: supersedeSpy,
          approvePlan: async () => {
            if (storedPlan.status !== 'pending') return false;
            storedPlan.status = 'approved';
            return true;
          },
          updatePlanStatus: async (_id: string, status: string) => {
            storedPlan.status = status;
          },
        } as any,
        convRepo: {
          getConversation: async () => storedPlan.conversation,
        } as any,
        stepRepo: {
          listSteps: async () => {
            if (failListSteps) throw new Error('ECONNRESET: step table timeout');
            return [];
          },
          createStep: async (s: any) => ({ id: `db-${s.stepId}`, step_id: s.stepId, status: 'pending' }),
          updateStepStatus: async () => {},
        } as any,
        sseManager: {
          emitEvent: (_convId: string, event: string, data: any) => {
            if (event === 'exec_done') storedPlan._resolveDone(data);
          },
        },
      });

      // 1. Transient msgRepo.listMessages failure -> 503 PROVENANCE_LOOKUP_FAILED, plan stays pending, 0 supersede calls
      const provErrRes = await execSvc.approveAndStart(storedPlan.id, PHASE6_FIXTURE_IDS.userA, {
        planHash,
      });
      expect(provErrRes).toMatchObject({
        success: false,
        status: 503,
        code: 'PROVENANCE_LOOKUP_FAILED',
      });
      expect(storedPlan.status).toBe('pending');
      expect(supersedeSpy).not.toHaveBeenCalled();

      // 2. Transient stepRepo.listSteps failure -> 503 STEP_STATE_LOOKUP_FAILED, plan stays pending, 0 supersede calls
      failListMessages = false;
      failListSteps = true;
      const stepErrRes = await execSvc.approveAndStart(storedPlan.id, PHASE6_FIXTURE_IDS.userA, {
        planHash,
      });
      expect(stepErrRes).toMatchObject({
        success: false,
        status: 503,
        code: 'STEP_STATE_LOOKUP_FAILED',
      });
      expect(storedPlan.status).toBe('pending');
      expect(supersedeSpy).not.toHaveBeenCalled();

      // 3. Once DB recovers -> approveAndStart returns 200 and executes cleanly
      failListSteps = false;
      const okRes = await execSvc.approveAndStart(storedPlan.id, PHASE6_FIXTURE_IDS.userA, {
        planHash,
      });
      expect(okRes).toMatchObject({ success: true, status: 200 });
      const done = await execDonePromise;
      expect(done.status).toBe('completed');
      expect(executeCalls).toEqual(['ext.crm_t6.lookup']);
    });

    it('clears cached turn provenance error in buildController so retryStep succeeds after transient msgRepo failure', async () => {
      const { reg, executeCalls } = makeExtReadFixture();
      const rt = await reg.resolve({
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'personal',
        workspaceId: null,
        phase: 'planning',
      });
      const boundPlan = bindPlanToRuntime(
        {
          kind: 'plan',
          thinking: 'Retry after transient provenance error',
          summary: 'Lookup CRM contact',
          warnings: [],
          steps: [
            {
              id: 's1',
              tool: 'ext.crm_t6.lookup',
              description: 'Lookup contact',
              args: { id: 'c-2' },
              dependsOn: [],
            },
          ],
        },
        rt,
        { approvalRequiredStepIds: new Set<string>() },
      );
      const planText = JSON.stringify(boundPlan);
      const planHash = createHash('sha256').update(planText, 'utf8').digest('hex');

      const storedPlan: any = {
        id: '50000000-0000-4000-8000-000000000602',
        conv_id: '60000000-0000-4000-8000-000000000602',
        plan_json: boundPlan,
        plan_text: planText,
        plan_hash: planHash,
        status: 'pending',
        expires_at: new Date(Date.now() + 30 * 60_000),
        decided_at: null,
        conversation: {
          id: '60000000-0000-4000-8000-000000000602',
          user_id: PHASE6_FIXTURE_IDS.userA,
          workspace_mode: 'personal',
          workspace_id: null,
        },
      };

      // Succeed on approveAndStart (call 1), fail on buildController executeStep attempt 1 (call 2), succeed on retryStep (calls 3+)
      let msgListCallCount = 0;
      const stepEvents: any[] = [];
      let resolveFirstDone!: (d: any) => void;
      const firstDone = new Promise<any>((r) => {
        resolveFirstDone = r;
      });
      const stepRows = new Map<string, any>();

      const execSvc = new ExecutionService({
        runtimeMode: 'live',
        pluginRegistry: reg,
        isExternalReadAllowed: () => true,
        enforceReportGrounding: false,
        adapterFactory: {
          getAdapterForService: async () => {
            throw new Error('Unexpected legacy adapter');
          },
        },
        msgRepo: {
          listMessages: async () => {
            msgListCallCount += 1;
            if (msgListCallCount === 2) {
              throw new Error('Transient DB error inside buildController');
            }
            return [
              {
                role: 'assistant',
                metadata: {
                  type: 'plan',
                  planId: storedPlan.id,
                  provenance: ['user'],
                },
              },
            ];
          },
        } as any,
        planRepo: {
          getPlan: async () => ({ ...storedPlan }),
          approvePlan: async () => {
            storedPlan.status = 'approved';
            return true;
          },
          claimRecovery: async () => true,
          updatePlanStatus: async (_id: string, status: string) => {
            storedPlan.status = status;
          },
        } as any,
        convRepo: {
          getConversation: async () => storedPlan.conversation,
        } as any,
        stepRepo: {
          listSteps: async () => [...stepRows.values()],
          createStep: async (s: any) => {
            const row = { id: `db-${s.stepId}`, step_id: s.stepId, tool: s.tool, status: 'pending', output_json: null, error_json: null };
            stepRows.set(s.stepId, row);
            return row;
          },
          updateStepStatus: async (dbId: string, status: string, output?: any, error?: any) => {
            for (const row of stepRows.values()) {
              if (row.id === dbId) {
                row.status = status;
                row.output_json = output ?? null;
                row.error_json = error ?? null;
              }
            }
          },
        } as any,
        sseManager: {
          emitEvent: (_convId: string, event: string, data: any) => {
            if (event === 'exec_step') stepEvents.push(data);
            if (event === 'exec_done' && stepEvents.length > 0) resolveFirstDone(data);
          },
        },
      });

      const startRes = await execSvc.approveAndStart(storedPlan.id, PHASE6_FIXTURE_IDS.userA, {
        planHash,
      });
      expect(startRes).toMatchObject({ success: true, status: 200 });
      await firstDone;

      const failedEvent = stepEvents.find((e) => e.status === 'failed');
      expect(failedEvent?.error?.details).toMatchObject({
        requestSent: false,
        code: 'PROVENANCE_LOOKUP_FAILED',
      });
      expect(executeCalls).toEqual([]);

      // Retry after transient error clears -> must NOT be stuck on cached failed promise
      const retrySummary = await execSvc.retryStep(storedPlan.id, 's1', PHASE6_FIXTURE_IDS.userA);
      expect(retrySummary.status).toBe('completed');
      expect(executeCalls).toEqual(['ext.crm_t6.lookup']);
    });

    it('omits repreviewRequired on concurrent approveAndStart race when latest plan status is stopping or unknown', async () => {
      const { reg } = makeExtReadFixture();
      const rt = await reg.resolve({
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'personal',
        workspaceId: null,
        phase: 'planning',
      });
      const boundPlan = bindPlanToRuntime(
        {
          kind: 'plan',
          thinking: 'Race test',
          summary: 'Lookup CRM contact',
          warnings: [],
          steps: [
            {
              id: 's1',
              tool: 'ext.crm_t6.lookup',
              description: 'Lookup contact',
              args: { id: 'c-3' },
              dependsOn: [],
            },
          ],
        },
        rt,
      );
      // Force permanent drift (credential changed)
      const driftedReg = new PluginRegistry();
      driftedReg.register({
        id: 'external',
        kind: 'external',
        displayName: 'External',
        description: 'External',
        ui: { category: 'ops', iconKey: 'external', connectMode: 'shared_credentials' },
        resolveRuntime: async () => ({
          pluginId: 'external',
          tools: rt.tools,
          toolBindings: rt.toolBindings,
          approvedDefinitionHashes: { 'ext.crm_t6.lookup': 'a'.repeat(64) },
          bindings: {
            ...rt.bindings,
            'ext:11111111-1111-4111-8111-111111111111': {
              ...rt.bindings['ext:11111111-1111-4111-8111-111111111111']!,
              credentialId: 'cred-t6-rotated',
            },
          },
          createAdapter: async () => ({ execute: async () => ({ found: true }) }),
        }),
      });
      const planText = JSON.stringify(boundPlan);
      const planHash = createHash('sha256').update(planText, 'utf8').digest('hex');

      for (const raceStatus of ['stopping', 'unknown'] as const) {
        let getPlanCalls = 0;
        const planId = `50000000-0000-4000-8000-00000000060${raceStatus === 'stopping' ? '3' : '4'}`;
        const conv = {
          id: '60000000-0000-4000-8000-000000000603',
          user_id: PHASE6_FIXTURE_IDS.userA,
          workspace_mode: 'personal',
          workspace_id: null,
        };
        const execSvc = new ExecutionService({
          runtimeMode: 'live',
          pluginRegistry: driftedReg,
          enforceReportGrounding: false,
          adapterFactory: { getAdapterForService: async () => { throw new Error('unexpected'); } },
          planRepo: {
            supersedePendingForRepreview: async () => false,
            getPlan: async () => {
              getPlanCalls += 1;
              return {
                id: planId,
                conv_id: conv.id,
                plan_json: boundPlan,
                plan_text: planText,
                plan_hash: planHash,
                status: getPlanCalls === 1 ? 'pending' : raceStatus,
                expires_at: new Date(Date.now() + 30 * 60_000),
                decided_at: null,
              };
            },
          } as any,
          convRepo: {
            getConversation: async () => conv,
          } as any,
          stepRepo: { listSteps: async () => [] } as any,
        });

        const res = await execSvc.approveAndStart(
          planId,
          PHASE6_FIXTURE_IDS.userA,
          { planHash },
        );
        expect(res.success).toBe(false);
        expect(res.status).toBe(409);
        expect(res.code).toBe('CREDENTIAL_CHANGED');
        expect(res.error).toContain(raceStatus);
        expect(res.repreviewRequired).toBeUndefined();
      }
    });
  });

  describe('Task 7 (G2A jiraPlanningAllowed): enforces fail-closed feature flag across Gather, ChatService, and ExecutionService', () => {
    it('blocks native myjira when jiraContext=true but jiraLlmEgressEnabled=false or workspaceMode=personal across Gather, ChatService, and ExecutionService with 0 adapter and 0 legacyGather calls', async () => {
      const myjiraSearchTool = MYJIRA_TOOLS.find((t) => t.name === 'myjira.search_issues')!;
      const myjiraCommentTool = MYJIRA_TOOLS.find((t) => t.name === 'myjira.add_comment')!;
      const adapterCalls: Array<{ tool: string; args: unknown }> = [];
      let legacyGatherCalls = 0;

      // Simulated native myjira plugin that relies strictly on ctx.isFeatureEnabled('jiraPlanningAllowed') === true
      const strictG2AMyJiraReg = new PluginRegistry();
      strictG2AMyJiraReg.register({
        id: 'myjira',
        kind: 'native',
        displayName: 'MyJira',
        description: 'Simulated native MyJira honoring jiraPlanningAllowed',
        ui: { category: 'work', iconKey: 'myjira', connectMode: 'personal_oauth' },
        resolveRuntime: async (ctx) => {
          if (ctx.isFeatureEnabled?.('jiraPlanningAllowed') !== true) {
            return null;
          }
          return {
            pluginId: 'myjira',
            tools: [myjiraSearchTool, myjiraCommentTool],
            bindings: {
              'native:myjira': {
                pluginId: 'myjira',
                bindingKey: 'native:myjira',
                credentialId: 'cred-myjira-g2a',
                identityVersion: 1,
                metadata: { workspaceId: ctx.workspaceId ?? PHASE6_FIXTURE_IDS.workspaceOrg },
              },
            },
            toolBindings: {
              'myjira.search_issues': 'native:myjira',
              'myjira.add_comment': 'native:myjira',
            },
            createAdapter: async () => ({
              execute: async (tool: string, args: unknown) => {
                adapterCalls.push({ tool, args });
                return { issues: [{ key: 'ATIT-7' }] };
              },
            }),
          };
        },
      });

      // 0. Direct evaluateRuntimeFeatureFlag fail-closed assertions when jiraLlmEgressEnabled or jiraAvailable is omitted
      expect(
        evaluateRuntimeFeatureFlag('jiraPlanningAllowed', {
          workspaceMode: 'organization',
          workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
          jiraContext: true,
        }),
      ).toBe(false);
      expect(
        evaluateRuntimeFeatureFlag('jiraPlanningAllowed', {
          jiraAvailable: true,
          workspaceMode: 'organization',
          workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
          jiraContext: true,
        }),
      ).toBe(false);
      expect(
        evaluateRuntimeFeatureFlag('jiraPlanningAllowed', {
          jiraLlmEgressEnabled: true,
          workspaceMode: 'organization',
          workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
          jiraContext: true,
        }),
      ).toBe(false);

      // 1. Gather with jiraLlmEgressEnabled=false (and default fail-closed) blocks even when jiraContext=true
      const gatherEgressOff = createPluginAwareGatherSearch({
        pluginRegistry: strictG2AMyJiraReg,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        isFeatureEnabled: (flag, a) =>
          evaluateRuntimeFeatureFlag(flag, {
            jiraAvailable: true,
            jiraLlmEgressEnabled: false,
            workspaceMode: a?.workspaceMode,
            workspaceId: a?.workspaceId,
            jiraContext: a?.jiraContext,
          }),
        legacyGather: async () => {
          legacyGatherCalls += 1;
          return { issues: [] };
        },
      });
      await expect(
        gatherEgressOff({
          tool: 'myjira.search_issues',
          args: { jql: 'project = ATIT' },
          actor: {
            userId: PHASE6_FIXTURE_IDS.userA,
            workspaceMode: 'organization',
            workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
            jiraContext: true,
          },
        }),
      ).rejects.toThrow(/TOOL_UNAVAILABLE/);

      // Gather with egress ON but personal workspaceMode also blocks
      const gatherEgressOn = createPluginAwareGatherSearch({
        pluginRegistry: strictG2AMyJiraReg,
        hasWorkspaceRepo: true,
        runtimeMode: 'live',
        isFeatureEnabled: (flag, a) =>
          evaluateRuntimeFeatureFlag(flag, {
            jiraAvailable: true,
            jiraLlmEgressEnabled: true,
            workspaceMode: a?.workspaceMode,
            workspaceId: a?.workspaceId,
            jiraContext: a?.jiraContext,
          }),
        legacyGather: async () => {
          legacyGatherCalls += 1;
          return { issues: [] };
        },
      });
      await expect(
        gatherEgressOn({
          tool: 'myjira.search_issues',
          args: { jql: 'project = ATIT' },
          actor: {
            userId: PHASE6_FIXTURE_IDS.userA,
            workspaceMode: 'personal',
            workspaceId: null,
            jiraContext: true,
          },
        }),
      ).rejects.toThrow(/TOOL_UNAVAILABLE/);
      expect(adapterCalls).toHaveLength(0);
      expect(legacyGatherCalls).toBe(0);

      // 2. ChatService plan-binding with jiraLlmEgressEnabled=false & conv.jira_context=true blocks myjira plan preview
      const createdPlans: any[] = [];
      const chatEvents: Array<{ event: string; payload: any }> = [];
      const chatSvc = new ChatService({
        pluginRegistry: strictG2AMyJiraReg,
        jiraLlmEgressEnabled: false,
        enforceJiraG2AContainment: false,
        convRepo: {
          getConversation: async () => ({
            id: '60000000-0000-4000-8000-000000000701',
            user_id: PHASE6_FIXTURE_IDS.userA,
            workspace_mode: 'organization',
            workspace_id: PHASE6_FIXTURE_IDS.workspaceOrg,
            jira_context: true,
          }),
          updateTitle: async () => {},
          touch: async () => {},
        } as any,
        workspaceRepo: {
          findMember: async () => ({ status: 'active', role: 'admin' }),
          getMembership: async () => ({ status: 'active', role: 'admin' }),
        } as any,
        msgRepo: {
          createMessage: async (_convId: string, role: string, content: string, metadata?: any) => ({
            id: `m-${Date.now()}`,
            role,
            content,
            metadata,
          }),
          listMessages: async () => [],
        } as any,
        planRepo: {
          createPlan: async (p: any) => {
            createdPlans.push(p);
            return { id: 'p-1', ...p };
          },
          getLatestPendingPlan: async () => null,
        } as any,
        planner: {
          processMessage: async () => ({
            kind: 'plan',
            thinking: 'Jira comment',
            summary: 'Comment on Jira issue',
            warnings: [],
            steps: [
              {
                id: 's1',
                tool: 'myjira.add_comment',
                description: 'Comment',
                args: { siteId: 'site-1', issueKey: 'ATIT-7', body: 'hi' },
                dependsOn: [],
              },
            ],
          }),
        } as any,
        eventEmitter: {
          emit: (event, payload) => chatEvents.push({ event, payload }),
        },
      });
      await chatSvc.handleUserMessage({
        conversationId: '60000000-0000-4000-8000-000000000701',
        userId: PHASE6_FIXTURE_IDS.userA,
        content: 'Comment on ATIT-7',
      });
      await vi.waitFor(() =>
        expect(chatEvents.some((e) => e.event === 'refusal' || e.event === 'error' || e.event === 'plan_preview')).toBe(
          true,
        ),
      );
      expect(createdPlans).toHaveLength(0);
      expect(chatEvents.some((e) => e.event === 'refusal')).toBe(true);
      expect(chatEvents.some((e) => e.event === 'plan_preview')).toBe(false);

      // 3. ExecutionService with jiraLlmEgressEnabled=false (or personal workspace) blocks previously bound myjira plan
      const allowedRt = await strictG2AMyJiraReg.resolve({
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'organization',
        workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
        phase: 'planning',
        isFeatureEnabled: (flag) =>
          evaluateRuntimeFeatureFlag(flag, {
            jiraAvailable: true,
            jiraLlmEgressEnabled: true,
            workspaceMode: 'organization',
            workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
            jiraContext: true,
          }),
      });
      const boundMyJiraPlan = bindPlanToRuntime(
        {
          kind: 'plan',
          thinking: 'Jira comment',
          summary: 'Comment on Jira issue',
          warnings: [],
          steps: [
            {
              id: 's1',
              tool: 'myjira.add_comment',
              description: 'Comment',
              args: { siteId: 'site-1', issueKey: 'ATIT-7', body: 'hi' },
              dependsOn: [],
            },
          ],
        },
        allowedRt,
      );
      const planText = JSON.stringify(boundMyJiraPlan);
      const planHash = createHash('sha256').update(planText, 'utf8').digest('hex');

      const execCases: Array<{
        idSuffix: string;
        label: string;
        jiraLlmEgressEnabled?: boolean;
        workspaceMode: 'organization' | 'personal';
        workspaceId: string | null;
      }> = [
        {
          idSuffix: '1',
          label: 'jiraLlmEgressEnabled=false',
          jiraLlmEgressEnabled: false,
          workspaceMode: 'organization',
          workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
        },
        {
          idSuffix: '2',
          label: 'workspaceMode=personal',
          jiraLlmEgressEnabled: true,
          workspaceMode: 'personal',
          workspaceId: null,
        },
        {
          idSuffix: '3',
          label: 'jiraLlmEgressEnabled omitted (default fail-closed)',
          workspaceMode: 'organization',
          workspaceId: PHASE6_FIXTURE_IDS.workspaceOrg,
        },
      ];
      for (const ec of execCases) {
        const planId = `50000000-0000-4000-8000-00000000070${ec.idSuffix}`;
        const conv = {
          id: '60000000-0000-4000-8000-000000000702',
          user_id: PHASE6_FIXTURE_IDS.userA,
          workspace_mode: ec.workspaceMode,
          workspace_id: ec.workspaceId,
          jira_context: true,
        };
        const execSvc = new ExecutionService({
          runtimeMode: 'live',
          pluginRegistry: strictG2AMyJiraReg,
          ...(ec.jiraLlmEgressEnabled !== undefined
            ? { jiraLlmEgressEnabled: ec.jiraLlmEgressEnabled }
            : {}),
          enforceReportGrounding: false,
          enforceJiraG2AContainment: false,
          adapterFactory: { getAdapterForService: async () => { throw new Error('unexpected'); } },
          workspaceRepo: {
            findMember: async () => ({ status: 'active', role: 'admin' }),
            getMembership: async () => ({ status: 'active', role: 'admin' }),
          } as any,
          convRepo: { getConversation: async () => conv } as any,
          planRepo: {
            getPlan: async () => ({
              id: planId,
              conv_id: conv.id,
              plan_json: boundMyJiraPlan,
              plan_text: planText,
              plan_hash: planHash,
              status: 'pending',
              expires_at: new Date(Date.now() + 30 * 60_000),
              decided_at: null,
            }),
            approvePlan: async () => true,
            updatePlanStatus: async () => {},
          } as any,
          stepRepo: { listSteps: async () => [] } as any,
        });
        const approveRes = await execSvc.approveAndStart(planId, PHASE6_FIXTURE_IDS.userA, { planHash });
        expect(approveRes.success, `Expected ExecutionService to block myjira under ${ec.label}`).toBe(false);
        expect(approveRes.status).toBe(409);
      }
      expect(adapterCalls).toHaveLength(0);
      expect(legacyGatherCalls).toBe(0);
    });
  });

  describe('Task 5 (R2-03 read-approval compatibility): separates completedStepIds from skippedStepIds across approveAndStart and retryStep', () => {
    it('allows approveAndStart with pre-completed upstream step, rejects pre-skipped upstream $ref with UNRESOLVED_EXTERNAL_APPROVAL_ARGS on both approveAndStart and retryStep', async () => {
      const extReadTool: ToolDefinition = {
        name: 'ext.crm_r203.lookup',
        service: 'external',
        description: 'Lookup CRM record',
        sideEffect: 'read',
        riskLevel: 'low',
        inputSchema: {
          type: 'object',
          properties: { email: { type: 'string' } },
          required: ['email'],
          additionalProperties: false,
        },
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      };
      const defHash = 'f'.repeat(64);
      const uuid = '55555555-5555-4555-8555-555555555555';
      const key = `ext:${uuid}`;
      let extCalls = 0;

      const reg = new PluginRegistry();
      reg.register({
        id: 'external',
        kind: 'external',
        displayName: 'External',
        description: 'External',
        ui: { category: 'ops', iconKey: 'external', connectMode: 'shared_credentials' },
        resolveRuntime: async () => ({
          pluginId: 'external',
          tools: [extReadTool],
          bindings: {
            [key]: {
              pluginId: 'external',
              bindingKey: key,
              credentialId: 'cred-r203',
              identityVersion: 1,
              connectorId: uuid,
              endpointOrigin: 'https://crm-r203.example.test',
              policyVersion: 1,
              definitionHashes: { 'ext.crm_r203.lookup': defHash },
            },
          },
          toolBindings: { 'ext.crm_r203.lookup': key },
          approvedDefinitionHashes: { 'ext.crm_r203.lookup': defHash },
          createAdapter: async () => ({
            execute: async () => {
              extCalls += 1;
              return { ok: true };
            },
          }),
        }),
      });

      const rt = await reg.resolve({
        userId: PHASE6_FIXTURE_IDS.userA,
        workspaceMode: 'personal',
        workspaceId: null,
        phase: 'planning',
      });
      const steps: PlanStep[] = [
        {
          id: 'step_1',
          tool: 'gmail.search_threads',
          description: 'Search Gmail',
          args: { query: 'renewal' },
          dependsOn: [],
        },
        {
          id: 'step_2',
          tool: 'ext.crm_r203.lookup',
          description: 'Lookup CRM',
          args: { email: { $ref: 'step_1.output.0.from' } },
          dependsOn: ['step_1'],
        },
      ];
      const boundPlan = bindPlanToRuntime(
        {
          kind: 'plan',
          thinking: 'R2-03 pre-completed vs skipped',
          summary: 'Lookup CRM',
          warnings: [],
          steps,
        },
        rt,
        { approvalRequiredStepIds: new Set(['step_2']) },
      );
      const planText = JSON.stringify(boundPlan);
      const planHash = createHash('sha256').update(planText, 'utf8').digest('hex');

      const conv = {
        id: '60000000-0000-4000-8000-000000000599',
        user_id: PHASE6_FIXTURE_IDS.userA,
        workspace_mode: 'personal',
        workspace_id: null,
      };

      const makeSvc = (planStatus: string, rows: any[]) => {
        let currentStatus = planStatus;
        const stepRows = [...rows];
        let resolveDone!: (d: any) => void;
        const donePromise = new Promise<any>((r) => {
          resolveDone = r;
        });
        const svc = new ExecutionService({
          runtimeMode: 'live',
          pluginRegistry: reg,
          enforceReportGrounding: false,
          adapterFactory: { getAdapterForService: async () => ({ execute: async () => [] }) },
          convRepo: { getConversation: async () => conv } as any,
          planRepo: {
            getPlan: async (id: string) => ({
              id,
              conv_id: conv.id,
              plan_json: boundPlan,
              plan_text: planText,
              plan_hash: planHash,
              status: currentStatus,
              expires_at: new Date(Date.now() + 30 * 60_000),
              decided_at: null,
              conversation: conv,
            }),
            approvePlan: async () => {
              currentStatus = 'approved';
              return true;
            },
            claimRecovery: async () => true,
            updatePlanStatus: async (_id: string, status: string) => {
              currentStatus = status;
            },
          } as any,
          stepRepo: {
            listSteps: async () => [...stepRows],
            createStep: async (s: any) => {
              const row = { id: `db-${s.stepId}`, step_id: s.stepId, tool: s.tool, status: 'pending', output_json: null, error_json: null };
              stepRows.push(row);
              return row;
            },
            updateStepStatus: async () => {},
          } as any,
          sseManager: {
            emitEvent: (_cid: string, ev: string, data: any) => {
              if (ev === 'exec_done') resolveDone(data);
            },
          },
        });
        return { svc, donePromise };
      };

      // (1) approveAndStart with pre-completed step_1 succeeds (200) and runs step_2 without re-running step_1
      const preCompleted = makeSvc('pending', [
        {
          id: 'db-step_1',
          step_id: 'step_1',
          tool: 'gmail.search_threads',
          status: 'succeeded',
          output_json: [{ id: 't1', from: 'bob@example.test' }],
          error_json: null,
        },
      ]);
      const okApprove = await preCompleted.svc.approveAndStart(
        '50000000-0000-4000-8000-000000000591',
        PHASE6_FIXTURE_IDS.userA,
        { planHash },
      );
      expect(okApprove).toMatchObject({ success: true, status: 200 });
      const done = await preCompleted.donePromise;
      expect(done.status).toBe('completed');
      expect(extCalls).toBe(1);

      // (2) approveAndStart with pre-skipped step_1 rejects with 409 UNRESOLVED_EXTERNAL_APPROVAL_ARGS
      const preSkipped = makeSvc('pending', [
        {
          id: 'db-step_1',
          step_id: 'step_1',
          tool: 'gmail.search_threads',
          status: 'skipped',
          output_json: null,
          error_json: null,
        },
      ]);
      const skippedApprove = await preSkipped.svc.approveAndStart(
        '50000000-0000-4000-8000-000000000592',
        PHASE6_FIXTURE_IDS.userA,
        { planHash },
      );
      expect(skippedApprove.success).toBe(false);
      expect(skippedApprove.status).toBe(409);
      expect(skippedApprove.error).toMatch(/UNRESOLVED_EXTERNAL_APPROVAL_ARGS/);
      expect(extCalls).toBe(1);

      // (3) retryStep via restoreController when step_1 is 'skipped' & step_2 is 'failed' rejects with UNRESOLVED_EXTERNAL_APPROVAL_ARGS
      const partialSkipped = makeSvc('partial', [
        {
          id: 'db-step_1',
          step_id: 'step_1',
          tool: 'gmail.search_threads',
          status: 'skipped',
          output_json: null,
          error_json: null,
        },
        {
          id: 'db-step_2',
          step_id: 'step_2',
          tool: 'ext.crm_r203.lookup',
          status: 'failed',
          output_json: null,
          error_json: { message: 'prev err' },
        },
      ]);
      await expect(
        partialSkipped.svc.retryStep(
          '50000000-0000-4000-8000-000000000593',
          'step_2',
          PHASE6_FIXTURE_IDS.userA,
        ),
      ).rejects.toThrow(/UNRESOLVED_EXTERNAL_APPROVAL_ARGS/);
      expect(extCalls).toBe(1);
    });
  });
});
