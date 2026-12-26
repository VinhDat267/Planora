import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import request from 'supertest';
import { encryptCredentials } from '@wap/tool-adapters';
import { routeIntent } from '@wap/planner';
import {
  ALL_TOOLS,
  SERVICE_REGISTRY,
  TRELLO_OAUTH_TOOLS,
  TRELLO_SERVICE,
} from '@wap/tool-schemas';
import {
  createIsolatedTestSchema,
  createSyntheticUser,
  type IsolatedTestContext,
} from '../helpers/jira-test-db.js';
import { ConversationRepo } from '../../src/db/repositories/conversation-repo.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { GoogleAuthRepo } from '../../src/db/repositories/google-auth-repo.js';
import { PlanRepo } from '../../src/db/repositories/plan-repo.js';
import { SessionRepo } from '../../src/db/repositories/session-repo.js';
import { StepRepo } from '../../src/db/repositories/step-repo.js';
import { TrelloTeamRepo } from '../../src/db/repositories/trello-team-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { generateAccessToken } from '../../src/auth/jwt.js';
import { createApp } from '../../src/app.js';
import { AdapterFactory } from '../../src/services/adapter-factory.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { createTrelloConnectionLookup } from '../../src/services/trello/connection-reference.js';
import { TrelloOAuthClient } from '../../src/services/trello/oauth-client.js';
import { TrelloTokenManager } from '../../src/services/trello/token-manager.js';
import {
  createPluginRegistry,
  extractPluginRoutingMetadata,
} from '../../src/services/plugins/register.js';
import { bindPlanToRuntime } from '../../src/services/plugins/plan-binding.js';
import { reconcileInterruptedExecutions } from '../../src/services/startup-reconciliation.js';
import { createSandboxAdapter } from '../../src/sandbox/index.js';

const ENCRYPTION_KEY = '01234567890123456789012345678901';
const JWT_SECRET = 'trello_plugin_test_jwt_secret_at_least_32_bytes_long';
const BASELINE = JSON.parse(
  readFileSync(
    resolve(__dirname, 'fixtures/trello-native-parity-baseline.json'),
    'utf8',
  ),
);

interface MockTrelloBoard {
  id: string;
  name: string;
  idOrganization: string;
  closed?: boolean;
  member?: boolean;
}

interface MockTrelloCard {
  id: string;
  name: string;
  idBoard: string;
  idList: string;
  idLabels: string[];
  idMembers: string[];
  url: string;
  shortUrl: string;
}

interface MockTrelloState {
  member: { id: string; username: string };
  organizations: Array<{ id: string; name: string; displayName: string }>;
  boards: MockTrelloBoard[];
  lists: Array<{ id: string; name: string; idBoard: string }>;
  labels: Array<{ id: string; name: string; color: string; idBoard: string }>;
  cards: MockTrelloCard[];
  requests: Array<{ method: string; path: string; body?: any }>;
  tokenStatus?: number;
  boardsStatus?: number;
  stallCardWrite?: boolean;
  stalledSockets: Array<import('node:net').Socket>;
}

async function startMockTrelloServer(
  state: MockTrelloState,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let parsedBody: any;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = Object.fromEntries(new URLSearchParams(rawBody).entries());
      }
    }
    state.requests.push({ method: req.method ?? 'GET', path: url.pathname, body: parsedBody });

    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      if (state.tokenStatus && state.tokenStatus !== 200) {
        return reply(state.tokenStatus, { error: state.tokenStatus === 400 ? 'invalid_grant' : 'server_error' });
      }
      return reply(200, {
        access_token: 'trello_access_fixture_token',
        refresh_token: parsedBody?.refresh_token ?? 'trello_refresh_fixture_token',
        expires_in: 3600,
      });
    }

    if (url.pathname === '/members/me' && req.method === 'GET') {
      return reply(200, state.member);
    }
    if (url.pathname === '/members/me/organizations' && req.method === 'GET') {
      return reply(200, state.organizations);
    }
    if (url.pathname === '/members/me/boards' && req.method === 'GET') {
      if (state.boardsStatus && state.boardsStatus !== 200) {
        return reply(state.boardsStatus, { message: 'Temporary error' });
      }
      return reply(
        200,
        state.boards.filter((b) => b.member !== false),
      );
    }

    const boardListsMatch = /^\/boards\/([^/]+)\/lists$/.exec(url.pathname);
    if (boardListsMatch && req.method === 'GET') {
      return reply(200, state.lists.filter((l) => l.idBoard === boardListsMatch[1]));
    }
    const boardLabelsMatch = /^\/boards\/([^/]+)\/labels$/.exec(url.pathname);
    if (boardLabelsMatch && req.method === 'GET') {
      return reply(200, state.labels.filter((l) => l.idBoard === boardLabelsMatch[1]));
    }
    const boardMembersMatch = /^\/boards\/([^/]+)\/members$/.exec(url.pathname);
    if (boardMembersMatch && req.method === 'GET') {
      return reply(200, [{ id: state.member.id, username: state.member.username, fullName: state.member.username }]);
    }

    const listGetMatch = /^\/lists\/([^/]+)$/.exec(url.pathname);
    if (listGetMatch && req.method === 'GET') {
      const list = state.lists.find((l) => l.id === listGetMatch[1]);
      return list ? reply(200, list) : reply(404, { message: 'List not found' });
    }
    const labelGetMatch = /^\/labels\/([^/]+)$/.exec(url.pathname);
    if (labelGetMatch && req.method === 'GET') {
      const label = state.labels.find((l) => l.id === labelGetMatch[1]);
      return label ? reply(200, label) : reply(404, { message: 'Label not found' });
    }

    const cardGetMatch = /^\/cards\/([^/]+)$/.exec(url.pathname);
    if (cardGetMatch && req.method === 'GET') {
      const card = state.cards.find((c) => c.id === cardGetMatch[1]);
      return card ? reply(200, card) : reply(404, { message: 'Card not found' });
    }
    if (cardGetMatch && req.method === 'PUT') {
      const card = state.cards.find((c) => c.id === cardGetMatch[1]);
      if (!card) return reply(404, { message: 'Card not found' });
      if (state.stallCardWrite && req.socket) {
        state.stalledSockets.push(req.socket);
        return; // Simulate lost ACK after provider receives request
      }
      if (parsedBody?.idList) card.idList = String(parsedBody.idList);
      if (parsedBody?.name) card.name = String(parsedBody.name);
      return reply(200, card);
    }

    if (url.pathname === '/cards' && req.method === 'POST') {
      if (state.stallCardWrite && req.socket) {
        state.stalledSockets.push(req.socket);
        return;
      }
      const listId = String(parsedBody?.idList ?? url.searchParams.get('idList') ?? '');
      const list = state.lists.find((l) => l.id === listId);
      const idBoard = list?.idBoard ?? '';
      const rawLabels = parsedBody?.idLabels ?? url.searchParams.get('idLabels');
      const idLabels = Array.isArray(rawLabels)
        ? rawLabels.map(String)
        : typeof rawLabels === 'string' && rawLabels.trim()
          ? rawLabels.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
      const card: MockTrelloCard = {
        id: `card_${state.cards.length + 1}`,
        name: String(parsedBody?.name ?? url.searchParams.get('name') ?? 'New Card'),
        idBoard,
        idList: listId,
        idLabels,
        idMembers: [],
        url: `https://trello.com/c/card_${state.cards.length + 1}`,
        shortUrl: `https://trello.com/c/card_${state.cards.length + 1}`,
      };
      state.cards.push(card);
      return reply(200, card);
    }

    const cardLabelPostMatch = /^\/cards\/([^/]+)\/idLabels$/.exec(url.pathname);
    if (cardLabelPostMatch && req.method === 'POST') {
      const card = state.cards.find((c) => c.id === cardLabelPostMatch[1]);
      if (!card) return reply(404, { message: 'Card not found' });
      const labelId = String(parsedBody?.value ?? url.searchParams.get('value') ?? '');
      if (labelId && !card.idLabels.includes(labelId)) card.idLabels.push(labelId);
      return reply(200, card.idLabels);
    }

    const cardLabelDelMatch = /^\/cards\/([^/]+)\/idLabels\/([^/]+)$/.exec(url.pathname);
    if (cardLabelDelMatch && req.method === 'DELETE') {
      const card = state.cards.find((c) => c.id === cardLabelDelMatch[1]);
      if (!card) return reply(404, { message: 'Card not found' });
      card.idLabels = card.idLabels.filter((id) => id !== cardLabelDelMatch[2]);
      return reply(200, { _value: null });
    }

    const cardMemberPostMatch = /^\/cards\/([^/]+)\/idMembers$/.exec(url.pathname);
    if (cardMemberPostMatch && req.method === 'POST') {
      const card = state.cards.find((c) => c.id === cardMemberPostMatch[1]);
      if (!card) return reply(404, { message: 'Card not found' });
      const memberId = String(parsedBody?.value ?? url.searchParams.get('value') ?? '');
      if (memberId && !card.idMembers.includes(memberId)) card.idMembers.push(memberId);
      return reply(200, card.idMembers);
    }

    const cardChecklistPostMatch = /^\/cards\/([^/]+)\/checklists$/.exec(url.pathname);
    if (cardChecklistPostMatch && req.method === 'POST') {
      return reply(200, { id: 'cl_1', name: String(parsedBody?.name ?? 'Checklist') });
    }
    const checkItemsPostMatch = /^\/checklists\/([^/]+)\/checkItems$/.exec(url.pathname);
    if (checkItemsPostMatch && req.method === 'POST') {
      return reply(200, { id: 'ci_1', name: String(parsedBody?.name ?? 'Item'), state: 'incomplete' });
    }

    return reply(404, { message: `Unhandled ${req.method} ${url.pathname}` });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      for (const socket of state.stalledSockets) {
        socket.destroy();
      }
      state.stalledSockets.length = 0;
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

describe('Phase 5.4a E1: Trello native runtime plugin', () => {
  let ctx: IsolatedTestContext;
  let pool: pg.Pool;
  let credRepo: CredentialRepo;
  let teamRepo: TrelloTeamRepo;
  let workspaceRepo: WorkspaceRepo;
  let convRepo: ConversationRepo;
  let planRepo: PlanRepo;
  let stepRepo: StepRepo;
  let sessionRepo: SessionRepo;
  let ownerId: string;
  let memberId: string;
  let orgAId: string;
  let orgBId: string;
  let mockServer: { baseUrl: string; close: () => Promise<void> } | null = null;
  let mockState: MockTrelloState;

  beforeAll(async () => {
    ctx = await createIsolatedTestSchema({ maxConnections: 8 });
    await ctx.runAllMigrations();
    pool = ctx.pool;
    credRepo = new CredentialRepo(pool, ENCRYPTION_KEY);
    teamRepo = new TrelloTeamRepo(pool);
    workspaceRepo = new WorkspaceRepo(pool);
    convRepo = new ConversationRepo(pool);
    planRepo = new PlanRepo(pool);
    stepRepo = new StepRepo(pool);
    sessionRepo = new SessionRepo(pool);
    ownerId = await createSyntheticUser(pool, 'Trello Owner', 'tr_e1_owner');
    memberId = await createSyntheticUser(pool, 'Trello Member', 'tr_e1_member');
    orgAId = (await workspaceRepo.create(ownerId, 'Planora Org Alpha')).id;
    orgBId = (await workspaceRepo.create(ownerId, 'Planora Org Beta')).id;
    await pool.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role, status)
       VALUES ($1, $2, 'member', 'active')`,
      [orgAId, memberId],
    );
  });

  afterEach(async () => {
    if (mockServer) {
      await mockServer.close();
      mockServer = null;
    }
    await pool.query('DELETE FROM trello_team_boards');
    await pool.query('DELETE FROM trello_team_scope');
    await pool.query("DELETE FROM service_credentials WHERE service = 'trello'");
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  async function setupTrelloEnv(overrides?: Partial<MockTrelloState>) {
    mockState = {
      member: { id: 'tm-owner-1', username: 'trello_owner' },
      organizations: [
        { id: 'tw-alpha', name: 'alpha', displayName: 'Trello Alpha WS' },
        { id: 'tw-beta', name: 'beta', displayName: 'Trello Beta WS' },
      ],
      boards: [
        { id: 'board-a1', name: 'Sprint Board', idOrganization: 'tw-alpha', member: true },
        { id: 'board-a2', name: 'Ops Board', idOrganization: 'tw-alpha', member: true },
        { id: 'board-b1', name: 'Beta Board', idOrganization: 'tw-beta', member: true },
        { id: 'board-p1', name: 'Personal Board', idOrganization: 'tw-alpha', member: true },
      ],
      lists: [
        { id: 'list-a1-todo', name: 'To Do', idBoard: 'board-a1' },
        { id: 'list-a1-doing', name: 'Doing', idBoard: 'board-a1' },
        { id: 'list-a2-todo', name: 'To Do A2', idBoard: 'board-a2' },
      ],
      labels: [
        { id: 'lbl-a1-bug', name: 'Bug', color: 'red', idBoard: 'board-a1' },
        { id: 'lbl-a1-color', name: '', color: 'green', idBoard: 'board-a1' },
        { id: 'lbl-a2-other', name: 'Other', color: 'blue', idBoard: 'board-a2' },
      ],
      cards: [
        {
          id: 'card-a1-1',
          name: 'Existing card',
          idBoard: 'board-a1',
          idList: 'list-a1-todo',
          idLabels: [],
          idMembers: [],
          url: 'https://trello.com/c/card-a1-1',
          shortUrl: 'https://trello.com/c/card-a1-1',
        },
      ],
      requests: [],
      stalledSockets: [],
      ...overrides,
    };
    mockServer = await startMockTrelloServer(mockState);

    const oauthConfig = {
      clientId: 'trello-client-id',
      clientSecret: 'trello-client-secret',
      redirectUri: 'http://127.0.0.1:5174/connections/trello/callback',
      authorizationUrl: `${mockServer.baseUrl}/authorize`,
      tokenUrl: `${mockServer.baseUrl}/oauth/token`,
      apiBaseUrl: mockServer.baseUrl,
    };
    const oauthClient = new TrelloOAuthClient(oauthConfig);
    const tokens = new TrelloTokenManager({
      client: oauthClient,
      credentials: credRepo,
    });
    const lookup = createTrelloConnectionLookup({
      credentialRepo: credRepo,
      teamRepo,
      encryptionKey: ENCRYPTION_KEY,
      tokens,
      client: oauthClient,
    });

    const saveGrant = async (userId: string, opts?: { memberId?: string; username?: string }) => {
      const encrypted = encryptCredentials(
        {
          refreshToken: 'trello_refresh_fixture_token',
          memberId: opts?.memberId ?? 'tm-owner-1',
          username: opts?.username ?? 'trello_owner',
          connectedAt: new Date().toISOString(),
        },
        ENCRYPTION_KEY,
      );
      return credRepo.saveCredentials('trello', encrypted, userId);
    };

    const registry = createPluginRegistry({
      nativePluginDeps: {
        trello: {
          trelloApiBaseUrl: mockServer.baseUrl,
          oauth: oauthConfig,
        },
      },
      legacyBridgeDeps: {
        credentialRepo: credRepo,
        encryptionKey: ENCRYPTION_KEY,
        trelloTeamRepo: teamRepo,
        trelloOAuthClient: oauthClient,
        trelloTokens: tokens,
        trelloConnection: lookup,
      },
    });

    return { oauthConfig, oauthClient, tokens, lookup, saveGrant, registry };
  }

  it('trello native parity: matches 17-tool baseline, native kind, digestSource attached (E3.1), and single github/trello registration', async () => {
    const env = await setupTrelloEnv();
    await env.saveGrant(ownerId);
    await teamRepo.replace({
      scopeId: `personal:${ownerId}`,
      chosenBy: ownerId,
      workspaceId: 'tw-alpha',
      workspaceName: 'Trello Alpha WS',
      boards: [{ boardId: 'board-p1', boardName: 'Personal Board' }],
    });

    const trelloPlugin = env.registry.get('trello');
    expect(trelloPlugin?.kind).toBe('native');
    expect(trelloPlugin?.digestSource).toBeDefined();

    const allPlugins = env.registry.list();
    const githubCount = allPlugins.filter((p) => p.id === 'github').length;
    const trelloCount = allPlugins.filter((p) => p.id === 'trello').length;
    expect([githubCount, trelloCount]).toEqual([1, 1]);

    const resolved = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'personal', workspaceId: null, phase: 'planning' },
      { pluginIds: new Set(['trello']), faultIsolate: false },
    );
    const afterTools = resolved.runtime.tools
      .map((t) => ({
        name: t.name,
        service: t.service,
        sideEffect: t.sideEffect,
        riskLevel: t.riskLevel,
        description: t.description,
        inputSchema: t.inputSchema,
        outputSchema: t.outputSchema,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    expect(afterTools).toHaveLength(17);
    expect(afterTools).toEqual(BASELINE.tools);

    const binding = resolved.runtime.bindings['native:trello'];
    expect(binding?.pluginId).toBe('trello');
    expect(binding?.metadata?.username).toBe('trello_owner');
    expect(binding?.metadata?.memberId).toBe('tm-owner-1');
    expect(binding?.metadata?.trelloWorkspaceId).toBe('tw-alpha');
    expect(binding?.metadata?.workspaceId).toBeNull();
  });

  it('preserves routing without duplicates and keeps "bảng tính" out of Trello', async () => {
    const env = await setupTrelloEnv();
    const pluginRouting = extractPluginRoutingMetadata(env.registry);
    expect(pluginRouting.filter((p) => p.pluginId === 'trello')).toHaveLength(1);

    const catalog = [...ALL_TOOLS, ...TRELLO_OAUTH_TOOLS];
    const spreadsheetIntent = routeIntent('đọc dữ liệu bảng tính quý 4', catalog, SERVICE_REGISTRY, {
      pluginRouting,
    });
    expect(spreadsheetIntent.services).not.toContain('trello');

    const gatherRules = TRELLO_SERVICE.gatherRules ?? [];
    const boardRule = gatherRules.find((r) => r.entityKey === 'board');
    expect(boardRule?.pattern.test('bảng tính doanh thu')).toBe(false);
    expect(boardRule?.pattern.test('bảng Sprint')).toBe(true);
  });

  it('enforces grant absence, unavailable vs auth loss, workspace isolation (personal + 2 orgs), and sandbox mode', async () => {
    const env = await setupTrelloEnv();

    // No grant
    const none = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'personal', workspaceId: null, phase: 'planning' },
      { pluginIds: new Set(['trello']), faultIsolate: false },
    );
    expect(none.runtime.tools).toHaveLength(0);

    // Grant with Personal + Org A + Org B
    await env.saveGrant(ownerId);
    await teamRepo.replace({
      scopeId: `personal:${ownerId}`,
      chosenBy: ownerId,
      workspaceId: 'tw-alpha',
      workspaceName: 'Trello Alpha WS',
      boards: [{ boardId: 'board-p1', boardName: 'Personal Board' }],
    });
    await teamRepo.replace({
      scopeId: orgAId,
      chosenBy: ownerId,
      workspaceId: 'tw-alpha',
      workspaceName: 'Trello Alpha WS',
      boards: [{ boardId: 'board-a1', boardName: 'Sprint Board' }],
    });
    await teamRepo.replace({
      scopeId: orgBId,
      chosenBy: ownerId,
      workspaceId: 'tw-beta',
      workspaceName: 'Trello Beta WS',
      boards: [{ boardId: 'board-b1', boardName: 'Beta Board' }],
    });

    const pRes = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'personal', workspaceId: null, phase: 'planning' },
      { pluginIds: new Set(['trello']), faultIsolate: false },
    );
    const aRes = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId, phase: 'planning' },
      { pluginIds: new Set(['trello']), faultIsolate: false },
    );
    const bRes = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgBId, phase: 'planning' },
      { pluginIds: new Set(['trello']), faultIsolate: false },
    );
    expect(pRes.runtime.bindings['native:trello']?.scopeHash).not.toBe(
      aRes.runtime.bindings['native:trello']?.scopeHash,
    );
    expect(aRes.runtime.bindings['native:trello']?.metadata?.trelloWorkspaceId).toBe('tw-alpha');
    expect(bRes.runtime.bindings['native:trello']?.metadata?.trelloWorkspaceId).toBe('tw-beta');
    expect(aRes.runtime.bindings['native:trello']?.metadata?.workspaceId).toBe(orgAId);
    expect(bRes.runtime.bindings['native:trello']?.metadata?.workspaceId).toBe(orgBId);

    // Personal scope empty MUST NOT fall back to default
    await pool.query('DELETE FROM trello_team_boards WHERE scope_id = $1', [`personal:${ownerId}`]);
    await pool.query('DELETE FROM trello_team_scope WHERE id = $1', [`personal:${ownerId}`]);
    await teamRepo.replace({
      scopeId: 'default',
      chosenBy: ownerId,
      workspaceId: 'tw-alpha',
      workspaceName: 'Legacy Default WS',
      boards: [{ boardId: 'board-a2', boardName: 'Ops Board' }],
    });
    const emptyPersonal = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'personal', workspaceId: null, phase: 'planning' },
      { pluginIds: new Set(['trello']), faultIsolate: false },
    );
    expect(emptyPersonal.runtime.tools).toHaveLength(0);

    // Transient 503 preserves `unavailable` (distinct from reconnect_required)
    mockState.boardsStatus = 503;
    const transient = await env.lookup(ownerId, orgAId);
    expect(transient.status).toBe('unavailable');
    mockState.boardsStatus = 200;

    // Member has no access to orgB
    const noOrgB = await env.lookup(memberId, orgBId);
    expect(noOrgB.status).toBe('not_connected');

    // Sandbox mode
    const sandboxRegistry = createPluginRegistry({
      nativePluginDeps: {
        trello: {
          sandboxAdapterBuilder: () => createSandboxAdapter('trello'),
        },
      },
      legacyBridgeDeps: {
        credentialRepo: credRepo,
        encryptionKey: ENCRYPTION_KEY,
        trelloConnection: env.lookup,
      },
    });
    const sbPlugin = sandboxRegistry.get('trello')!;
    const sbRuntime = await sbPlugin.resolveRuntime({
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: orgAId,
      phase: 'planning',
    });
    expect(sbRuntime).not.toBeNull();
    const sbAdapter = await sbRuntime!.createAdapter('native:trello', {
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: orgAId,
      phase: 'execution',
      runtimeMode: 'sandbox',
      binding: sbRuntime!.bindings['native:trello'],
    });
    const sbRes = await sbAdapter.execute('trello.search_boards', {});
    expect(Array.isArray(sbRes)).toBe(true);
  });

  it('enforces write hardening (labels, color-only label, member, checklist, move) and blocks drifted writes & lost-ACK replay', async () => {
    const env = await setupTrelloEnv();
    const cred = await env.saveGrant(ownerId);
    await teamRepo.replace({
      scopeId: orgAId,
      chosenBy: ownerId,
      workspaceId: 'tw-alpha',
      workspaceName: 'Trello Alpha WS',
      boards: [{ boardId: 'board-a1', boardName: 'Sprint Board' }],
    });

    const resolved = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId, phase: 'planning' },
      { pluginIds: new Set(['trello']), faultIsolate: false },
    );
    const binding = resolved.runtime.bindings['native:trello']!;
    const adapter = await resolved.runtime.createAdapter('native:trello', {
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: orgAId,
      phase: 'execution',
      binding,
      connections: {
        trello: {
          credentialId: cred.id,
          memberId: 'tm-owner-1',
          username: 'trello_owner',
          boardIds: ['board-a1'],
        },
      },
    });

    // Happy paths: create_card with idLabels, add/remove label, color-only label, member, checklist, move
    const created = await adapter.execute('trello.create_card', {
      boardId: 'board-a1',
      listId: 'list-a1-todo',
      title: 'Hardened Card',
      idLabels: ['lbl-a1-bug', 'lbl-a1-color'],
    });
    expect(created.id).toBeTruthy();
    await adapter.execute('trello.add_label', { cardId: 'card-a1-1', labelId: 'lbl-a1-color' });
    await adapter.execute('trello.remove_label', { cardId: 'card-a1-1', labelId: 'lbl-a1-color' });
    await adapter.execute('trello.add_member', { cardId: 'card-a1-1', memberId: 'tm-owner-1' });
    await adapter.execute('trello.add_checklist', { cardId: 'card-a1-1', title: 'QA', items: ['Check'] });
    await adapter.execute('trello.update_card', { cardId: 'card-a1-1', idList: 'list-a1-doing' });

    // Negative write hardening checks -> 0 writes sent
    const countWrites = () =>
      mockState.requests.filter((r) => ['POST', 'PUT', 'DELETE'].includes(r.method) && !r.path.startsWith('/oauth/')).length;

    // 1. Wrong-board list move
    const w0 = countWrites();
    await expect(
      adapter.execute('trello.update_card', { cardId: 'card-a1-1', idList: 'list-a2-todo' }),
    ).rejects.toThrow();
    expect(countWrites() - w0).toBe(0);

    // 2. Wrong-board label add
    const w1 = countWrites();
    await expect(
      adapter.execute('trello.add_label', { cardId: 'card-a1-1', labelId: 'lbl-a2-other' }),
    ).rejects.toThrow();
    expect(countWrites() - w1).toBe(0);

    // 3. Card moved to disallowed board after preview
    mockState.cards[0]!.idBoard = 'board-a2';
    const w2 = countWrites();
    await expect(
      adapter.execute('trello.update_card', { cardId: 'card-a1-1', idList: 'list-a1-todo' }),
    ).rejects.toThrow();
    expect(countWrites() - w2).toBe(0);
    mockState.cards[0]!.idBoard = 'board-a1';

    // 4. Drifted grant blocks execution before any write
    const newCred = await env.saveGrant(ownerId, { memberId: 'tm-owner-2', username: 'trello_other' });
    expect(newCred.id).not.toBe(cred.id);
    const w3 = countWrites();
    await expect(
      resolved.runtime.createAdapter('native:trello', {
        userId: ownerId,
        workspaceMode: 'organization',
        workspaceId: orgAId,
        phase: 'execution',
        binding,
        connections: {
          trello: {
            credentialId: cred.id,
            memberId: 'tm-owner-1',
            username: 'trello_owner',
            boardIds: ['board-a1'],
          },
        },
      }),
    ).rejects.toThrow();
    expect(countWrites() - w3).toBe(0);

    // 5. Lost-ACK write after restart -> [writeCalls, automaticRetries] === [1, 0]
    mockState.stallCardWrite = true;
    mockState.requests.length = 0;
    const convOrgA = (
      await pool.query(
        "INSERT INTO conversations (user_id, workspace_id, workspace_mode) VALUES ($1, $2, 'organization') RETURNING id",
        [ownerId, orgAId],
      )
    ).rows[0].id as string;
    const freshResolved = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId, phase: 'planning' },
      { pluginIds: new Set(['trello']), faultIsolate: false },
    );
    const boundPlan = bindPlanToRuntime(
      {
        kind: 'plan',
        thinking: 'Lost ACK test',
        summary: 'Move card in board-a1',
        warnings: [],
        steps: [
          {
            id: 'step_1',
            tool: 'trello.update_card',
            description: 'Move card',
            args: { cardId: 'card-a1-1', idList: 'list-a1-doing' },
            dependsOn: [],
          },
        ],
      },
      freshResolved.runtime,
    );
    const planText = JSON.stringify(boundPlan);
    const planHash = createHash('sha256').update(planText).digest('hex');
    const savedPlan = await planRepo.createPlan({
      convId: convOrgA,
      planJson: boundPlan,
      planText,
      planHash,
      expiresAt: new Date(Date.now() + 120_000),
    });
    const execService = new ExecutionService({
      planRepo,
      convRepo,
      stepRepo,
      pool,
      adapterFactory: {
        getAdapterForService: async () => {
          throw new Error('Legacy AdapterFactory must NOT be called for native trello plugin');
        },
      },
      pluginRegistry: env.registry,
      workspaceRepo,
      runtimeMode: 'live',
      enforceReportGrounding: false,
    });
    await execService.approveAndStart(savedPlan.id, ownerId, { planHash });
    await vi.waitFor(
      () => {
        expect(
          mockState.requests.filter((r) => r.method === 'PUT' && r.path === '/cards/card-a1-1'),
        ).toHaveLength(1);
      },
      { timeout: 10_000 },
    );
    await reconcileInterruptedExecutions(pool);
    const writePosts = mockState.requests.filter(
      (r) => r.method === 'PUT' && r.path === '/cards/card-a1-1',
    );
    expect([writePosts.length, Math.max(0, writePosts.length - 1)]).toEqual([1, 0]);

    // Release stalled socket and await background executePlan completion before pool ends
    if (mockServer) {
      await mockServer.close();
      mockServer = null;
    }
    await vi.waitFor(
      () => {
        expect((execService as any).activeRuns?.size ?? 0).toBe(0);
      },
      { timeout: 10_000 },
    );
  });
});
