import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { encryptCredentials } from '@wap/tool-adapters';
import {
  ALL_TOOLS,
  GITHUB_SERVICE,
  SERVICE_REGISTRY,
  type PlanResponse,
  type ToolDefinition,
} from '@wap/tool-schemas';
import { AIPlanner, WorkingMemory, routeIntent } from '@wap/planner';
import {
  createIsolatedTestSchema,
  createSyntheticUser,
  type IsolatedTestContext,
} from '../helpers/jira-test-db.js';
import { ConversationRepo } from '../../src/db/repositories/conversation-repo.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { GitHubTeamRepo } from '../../src/db/repositories/github-team-repo.js';
import { GoogleAuthRepo } from '../../src/db/repositories/google-auth-repo.js';
import { MessageRepo } from '../../src/db/repositories/message-repo.js';
import { PlanRepo } from '../../src/db/repositories/plan-repo.js';
import { SessionRepo } from '../../src/db/repositories/session-repo.js';
import { StepRepo } from '../../src/db/repositories/step-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { generateAccessToken } from '../../src/auth/jwt.js';
import { createApp } from '../../src/app.js';
import { serviceRegistryForRuntime } from '../../src/config/gmail-tools-runtime.js';
import { AdapterFactory } from '../../src/services/adapter-factory.js';
import { ChatService } from '../../src/services/chat-service.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { createGitHubConnectionLookup } from '../../src/services/github/connection-reference.js';
import { GitHubOAuthClient } from '../../src/services/github/oauth-client.js';
import { GitHubTokenManager } from '../../src/services/github/token-manager.js';
import { createPluginAwareGatherSearch } from '../../src/services/plugins/gather-dispatch.js';
import { bindPlanToRuntime } from '../../src/services/plugins/plan-binding.js';
import {
  createPluginRegistry,
  extractPluginRoutingMetadata,
} from '../../src/services/plugins/register.js';
import { createGitHubServiceAdapterDelegate } from '../../src/services/plugins/native/github.js';
import { getToolCatalogFor } from '../../src/services/registered-services.js';
import { createSandboxAdapter } from '../../src/sandbox/index.js';
import { createGithubDigestRunner } from '../../src/services/schedules/github-digest-runner.js';
import { reconcileInterruptedExecutions } from '../../src/services/startup-reconciliation.js';

const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const JWT_SECRET = 'github-d1-test-jwt-secret-at-least-32-chars-long';

const BASELINE_PATH = fileURLToPath(
  new URL('./fixtures/github-native-parity-baseline.json', import.meta.url),
);
const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as {
  serviceId: string;
  serviceName: string;
  scopeKey: string;
  routing: {
    keywords: string[];
    gatherRule: { entityKey: string; tool: string; nameField: string };
  };
  tools: ToolDefinition[];
  expectedAdapterOutputs: Record<string, { requiredKeys: string[]; sample: Record<string, unknown> }>;
};

interface MockGitHubRequest {
  method: string;
  path: string;
  query: string;
  body: any;
}

interface MockGitHubState {
  user: { id: number; login: string };
  repos: Array<{ id?: number | string; name: string; full_name: string; private: boolean; permissions?: { push?: boolean }; member?: boolean }>;
  requests: MockGitHubRequest[];
  reviewerRejectLogins: Set<string>;
  stallCommentWrite: boolean;
  stalledSockets: Array<() => void>;
  onGetIssue?: (repoName: string, issueNumber: number) => Promise<void> | void;
}

async function startMockGitHubServer(state: MockGitHubState): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body: any = null;
      if (rawBody) {
        try {
          body = JSON.parse(rawBody);
        } catch {
          body = rawBody;
        }
      }
      state.requests.push({
        method: req.method ?? 'GET',
        path: parsedUrl.pathname,
        query: parsedUrl.search,
        body,
      });

      const sendJson = (status: number, payload: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (parsedUrl.pathname === '/user') {
        sendJson(200, state.user);
        return;
      }
      if (parsedUrl.pathname === '/user/repos') {
        sendJson(200, state.repos);
        return;
      }
      const repoMatch = /^\/repos\/([^/]+\/[^/]+)$/.exec(parsedUrl.pathname);
      if (repoMatch && req.method === 'GET') {
        const found = state.repos.find(
          (r) => r.full_name.toLowerCase() === repoMatch[1]!.toLowerCase(),
        );
        if (!found) {
          sendJson(404, { message: 'Not Found' });
          return;
        }
        sendJson(200, {
          id: found.id,
          name: found.name,
          full_name: found.full_name,
          html_url: `https://github.com/${found.full_name}`,
        });
        return;
      }
      if (parsedUrl.pathname === '/search/issues' && req.method === 'GET') {
        const q = parsedUrl.searchParams.get('q') ?? '';
        const repoToken = /repo:([^\s]+)/.exec(q)?.[1] ?? 'org-a/api';
        sendJson(200, {
          items: [
            {
              id: 501,
              number: 7,
              title: 'Fix auth race',
              html_url: `https://github.com/${repoToken}/issues/7`,
              repository_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/repos/${repoToken}`,
              state: 'open',
              user: { login: state.user.login },
              assignees: [],
              comments: 1,
            },
          ],
        });
        return;
      }
      const issueMatch = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(parsedUrl.pathname);
      if (issueMatch && req.method === 'GET') {
        const [, repoName, numStr] = issueMatch;
        const num = Number(numStr);
        const respond = () => {
          sendJson(200, {
            id: 500 + num,
            number: num,
            title: 'Fix auth race',
            body: 'Detailed reproduction steps',
            state: 'open',
            labels: [{ name: 'bug' }],
            html_url: `https://github.com/${repoName}/issues/${num}`,
            user: { login: state.user.login },
            assignees: [],
            comments: 1,
          });
        };
        if (state.onGetIssue) {
          Promise.resolve(state.onGetIssue(repoName!, num)).then(respond, () => respond());
          return;
        }
        respond();
        return;
      }
      const issueCreateMatch = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(parsedUrl.pathname);
      if (issueCreateMatch && req.method === 'POST') {
        const [, repoName] = issueCreateMatch;
        sendJson(201, {
          id: 901,
          number: 8,
          title: body?.title ?? 'Untitled',
          html_url: `https://github.com/${repoName}/issues/8`,
          state: 'open',
          user: { login: state.user.login },
        });
        return;
      }
      const commentMatch = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(parsedUrl.pathname);
      if (commentMatch && req.method === 'GET') {
        const [, repoName, numStr] = commentMatch;
        const num = Number(numStr);
        sendJson(200, [
          {
            id: 701,
            user: { login: 'octo-test' },
            body: 'First comment',
            html_url: `https://github.com/${repoName}/issues/${num}#issuecomment-701`,
            created_at: '2026-12-20T10:00:00Z',
          },
        ]);
        return;
      }
      if (commentMatch && req.method === 'POST') {
        const [, repoName, numStr] = commentMatch;
        const num = Number(numStr);
        if (state.stallCommentWrite) {
          // Hold connection open with zero response bytes so AbortSignal timeout triggers UNKNOWN
          const timer = setTimeout(() => {
            if (!res.writableEnded) res.destroy();
          }, 15_000);
          timer.unref?.();
          state.stalledSockets.push(() => {
            clearTimeout(timer);
            if (!res.writableEnded) res.destroy();
          });
          req.on('close', () => clearTimeout(timer));
          return;
        }
        sendJson(201, {
          id: 702,
          body: body?.body ?? '',
          html_url: `https://github.com/${repoName}/issues/${num}#issuecomment-702`,
        });
        return;
      }
      const prMatch = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(parsedUrl.pathname);
      if (prMatch && req.method === 'GET') {
        const [, repoName, numStr] = prMatch;
        const num = Number(numStr);
        sendJson(200, {
          id: 600 + num,
          number: num,
          title: 'Add native runtime',
          body: 'PR body',
          state: 'open',
          draft: false,
          merged: false,
          labels: [{ name: 'enhancement' }],
          head: { ref: 'feat/github-native-runtime' },
          base: { ref: 'main' },
          requested_reviewers: [],
          html_url: `https://github.com/${repoName}/pull/${num}`,
          user: { login: state.user.login },
        });
        return;
      }
      const reviewerMatch = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/requested_reviewers$/.exec(
        parsedUrl.pathname,
      );
      if (reviewerMatch && req.method === 'POST') {
        const [, repoName, numStr] = reviewerMatch;
        const num = Number(numStr);
        const requested: string[] = Array.isArray(body?.reviewers) ? body.reviewers : [];
        if (requested.some((login) => state.reviewerRejectLogins.has(login.toLowerCase()))) {
          sendJson(422, { message: 'Reviews may only be requested from collaborators.' });
          return;
        }
        sendJson(201, {
          html_url: `https://github.com/${repoName}/pull/${num}`,
          requested_reviewers: requested.map((login) => ({ login })),
        });
        return;
      }
      sendJson(404, { message: `Unhandled mock route: ${req.method} ${parsedUrl.pathname}` });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      for (const killSocket of state.stalledSockets) killSocket();
      state.stalledSockets.length = 0;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function sortToolsByName(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return [...tools].sort((a, b) => a.name.localeCompare(b.name));
}

describe('Phase 5.3a D1: GitHub native runtime plugin', () => {
  let ctx: IsolatedTestContext;
  let pool: pg.Pool;
  let credRepo: CredentialRepo;
  let teamRepo: GitHubTeamRepo;
  let convRepo: ConversationRepo;
  let msgRepo: MessageRepo;
  let planRepo: PlanRepo;
  let stepRepo: StepRepo;
  let sessionRepo: SessionRepo;
  let workspaceRepo: WorkspaceRepo;
  let ownerId: string;
  let memberId: string;
  let orgAId: string;
  let orgBId: string;
  let mockServer: { baseUrl: string; close: () => Promise<void> } | null = null;
  let mockState: MockGitHubState;

  beforeAll(async () => {
    ctx = await createIsolatedTestSchema({ maxConnections: 8 });
    await ctx.runAllMigrations();
    pool = ctx.pool;
    credRepo = new CredentialRepo(pool, ENCRYPTION_KEY);
    teamRepo = new GitHubTeamRepo(pool);
    convRepo = new ConversationRepo(pool);
    msgRepo = new MessageRepo(pool);
    planRepo = new PlanRepo(pool);
    stepRepo = new StepRepo(pool);
    sessionRepo = new SessionRepo(pool);
    workspaceRepo = new WorkspaceRepo(pool);

    ownerId = await createSyntheticUser(pool, 'GitHub Owner', 'gh_d1_owner');
    memberId = await createSyntheticUser(pool, 'GitHub Member', 'gh_d1_member');
    const orgA = await workspaceRepo.create(ownerId, 'Org Alpha');
    const orgB = await workspaceRepo.create(ownerId, 'Org Beta');
    orgAId = orgA.id;
    orgBId = orgB.id;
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
    await pool.query('DELETE FROM github_team_repos');
    await pool.query('DELETE FROM github_team_scope');
    await pool.query("DELETE FROM service_credentials WHERE service = 'github'");
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  async function setupGitHubEnv(overrides?: Partial<MockGitHubState>) {
    mockState = {
      user: { id: 42001, login: 'octo-test' },
      repos: [
        { id: 101, name: 'api', full_name: 'org-a/api', private: true, permissions: { push: true } },
        { id: 102, name: 'web', full_name: 'org-b/web', private: true, permissions: { push: true } },
        { id: 103, name: 'solo', full_name: 'octo-test/solo', private: false, permissions: { push: true } },
      ],
      requests: [],
      reviewerRejectLogins: new Set(['non-collaborator']),
      stallCommentWrite: false,
      stalledSockets: [],
      ...overrides,
    };
    mockServer = await startMockGitHubServer(mockState);

    const oauthConfig = {
      clientId: 'synthetic-client-id',
      clientSecret: 'synthetic-client-secret',
      redirectUri: 'http://127.0.0.1:5173/github/callback',
      authorizationUrl: `${mockServer.baseUrl}/login/oauth/authorize`,
      tokenUrl: `${mockServer.baseUrl}/login/oauth/access_token`,
      apiBaseUrl: mockServer.baseUrl,
      scope: 'repo',
    };

    const oauthClient = new GitHubOAuthClient(oauthConfig);
    const tokens = new GitHubTokenManager({
      client: oauthClient,
      credentials: credRepo,
    });
    const lookup = createGitHubConnectionLookup({
      credentialRepo: credRepo,
      teamRepo,
      encryptionKey: ENCRYPTION_KEY,
      tokens,
      client: oauthClient,
    });

    const saveGrant = async (userId: string, opts?: { githubUserId?: string; login?: string; accessToken?: string }) => {
      const encrypted = encryptCredentials(
        {
          accessToken: opts?.accessToken ?? 'gho_synthetic_fixture_token',
          githubUserId: opts?.githubUserId ?? '42001',
          login: opts?.login ?? 'octo-test',
          connectedAt: new Date().toISOString(),
        },
        ENCRYPTION_KEY,
      );
      return credRepo.saveCredentials('github', encrypted, userId);
    };

    const registry = createPluginRegistry({
      nativePluginDeps: {
        github: {
          githubApiBaseUrl: mockServer.baseUrl,
          oauth: oauthConfig,
        },
      },
      legacyBridgeDeps: {
        credentialRepo: credRepo,
        encryptionKey: ENCRYPTION_KEY,
        githubTeamRepo: teamRepo,
        githubOAuthClient: oauthClient,
        githubTokens: tokens,
        githubConnection: lookup,
      },
    });

    return { oauthConfig, oauthClient, tokens, lookup, saveGrant, registry, baseUrl: mockServer.baseUrl };
  }

  it('github native parity: registers github as native with digestSource and matches baseline 13 tools and binding invariants', async () => {
    const env = await setupGitHubEnv();
    const ghPlugin = env.registry.get('github');
    expect(ghPlugin).toBeDefined();
    expect(ghPlugin?.kind).toBe('native');
    expect(ghPlugin?.digestSource).toBeDefined();

    const cred = await env.saveGrant(ownerId, { githubUserId: '42001', login: 'octo-before' });
    await teamRepo.replace({
      scopeId: orgAId,
      chosenBy: ownerId,
      repos: [{ repoId: '101', fullName: 'org-a/api', name: 'api' }],
    });

    const runtime1 = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId, phase: 'planning' },
      { pluginIds: new Set(['github']), faultIsolate: false },
    );

    const afterTools = sortToolsByName(runtime1.runtime.tools);
    const beforeTools = sortToolsByName(baseline.tools);
    expect(afterTools).toHaveLength(13);
    expect(afterTools).toEqual(beforeTools);

    for (const tool of afterTools) {
      expect(runtime1.runtime.toolBindings[tool.name]).toBe('native:github');
    }

    const binding1 = runtime1.runtime.bindings['native:github']!;
    expect(binding1).toBeDefined();
    expect(binding1.credentialId).toBe(cred.id);
    expect(binding1.scopeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(binding1.authConfigHash).toMatch(/^[0-9a-f]{64}$/);
    expect(binding1.metadata).toMatchObject({
      githubUserId: '42001',
      login: 'octo-before',
    });
    expect(JSON.stringify(binding1)).not.toContain('gho_synthetic_fixture_token');

    // Changing login while keeping githubUserId & repos unchanged MUST keep authConfigHash and scopeHash identical
    await pool.query("UPDATE service_credentials SET config = $2 WHERE id = $1", [
      cred.id,
      encryptCredentials(
        {
          accessToken: 'gho_synthetic_fixture_token',
          githubUserId: '42001',
          login: 'octo-renamed',
          connectedAt: new Date().toISOString(),
        },
        ENCRYPTION_KEY,
      ),
    ]);
    const runtime2 = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId, phase: 'planning' },
      { pluginIds: new Set(['github']), faultIsolate: false },
    );
    const binding2 = runtime2.runtime.bindings['native:github']!;
    expect(binding2.metadata?.login).toBe('octo-renamed');
    expect(binding2.authConfigHash).toBe(binding1.authConfigHash);
    expect(binding2.scopeHash).toBe(binding1.scopeHash);

    // Changing githubUserId MUST change authConfigHash
    await pool.query("UPDATE service_credentials SET config = $2 WHERE id = $1", [
      cred.id,
      encryptCredentials(
        {
          accessToken: 'gho_synthetic_fixture_token',
          githubUserId: '99999',
          login: 'octo-renamed',
          connectedAt: new Date().toISOString(),
        },
        ENCRYPTION_KEY,
      ),
    ]);
    const runtime3 = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId, phase: 'planning' },
      { pluginIds: new Set(['github']), faultIsolate: false },
    );
    expect(runtime3.runtime.bindings['native:github']!.authConfigHash).not.toBe(
      binding1.authConfigHash,
    );
  });

  it('enforces grant absence, empty scope, lost membership, workspace isolation (personal + 2 orgs), sandbox mode, and binding tampering', async () => {
    const env = await setupGitHubEnv();
    const ghPlugin = env.registry.get('github')!;
    expect(ghPlugin.kind).toBe('native');

    // 1. No grant -> null
    expect(
      await ghPlugin.resolveRuntime({ userId: ownerId, workspaceMode: 'personal', workspaceId: null }),
    ).toBeNull();

    // 2. Grant active, no scope -> null
    const cred = await env.saveGrant(ownerId);
    expect(
      await ghPlugin.resolveRuntime({ userId: ownerId, workspaceMode: 'personal', workspaceId: null }),
    ).toBeNull();

    // 3. Scope points to repo user is not a member of -> null
    await teamRepo.replace({
      scopeId: `personal:${ownerId}`,
      chosenBy: ownerId,
      repos: [{ repoId: '999', fullName: 'secret/unreachable', name: 'unreachable' }],
    });
    expect(
      await ghPlugin.resolveRuntime({ userId: ownerId, workspaceMode: 'personal', workspaceId: null }),
    ).toBeNull();

    // 4. Same user across Personal + Org A + Org B -> strictly isolated scopes and distinct scopeHash
    await teamRepo.replace({
      scopeId: `personal:${ownerId}`,
      chosenBy: ownerId,
      repos: [{ repoId: '103', fullName: 'octo-test/solo', name: 'solo' }],
    });
    await teamRepo.replace({
      scopeId: orgAId,
      chosenBy: ownerId,
      repos: [{ repoId: '101', fullName: 'org-a/api', name: 'api' }],
    });
    await teamRepo.replace({
      scopeId: orgBId,
      chosenBy: ownerId,
      repos: [{ repoId: '102', fullName: 'org-b/web', name: 'web' }],
    });

    const rtPersonal = (await ghPlugin.resolveRuntime({
      userId: ownerId,
      workspaceMode: 'personal',
      workspaceId: null,
    }))!;
    const rtOrgA = (await ghPlugin.resolveRuntime({
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: orgAId,
    }))!;
    const rtOrgB = (await ghPlugin.resolveRuntime({
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: orgBId,
    }))!;
    const rtOrgMissing = await ghPlugin.resolveRuntime({
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: null,
    });
    expect(rtOrgMissing).toBeNull();

    expect(rtPersonal.bindings['native:github']!.metadata?.repos).toEqual(['octo-test/solo']);
    expect(rtOrgA.bindings['native:github']!.metadata?.repos).toEqual(['org-a/api']);
    expect(rtOrgB.bindings['native:github']!.metadata?.repos).toEqual(['org-b/web']);
    expect(new Set([
      rtPersonal.bindings['native:github']!.scopeHash,
      rtOrgA.bindings['native:github']!.scopeHash,
      rtOrgB.bindings['native:github']!.scopeHash,
    ]).size).toBe(3);

    // 5. Tampered binding fails pre-dispatch with requestSent: false and 0 upstream calls
    mockState.requests.length = 0;
    const tamperedBinding = {
      ...rtOrgA.bindings['native:github']!,
      scopeHash: '0'.repeat(64),
    };
    await expect(
      rtOrgA.createAdapter('native:github', {
        userId: ownerId,
        workspaceMode: 'organization',
        workspaceId: orgAId,
        phase: 'execution',
        binding: tamperedBinding,
      }),
    ).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      details: expect.objectContaining({ requestSent: false }),
    });
    await expect(
      rtOrgA.createAdapter('native:github', {
        userId: ownerId,
        workspaceMode: 'organization',
        workspaceId: orgAId,
        phase: 'execution',
        binding: { ...rtOrgA.bindings['native:github']!, credentialId: randomUUID() },
      }),
    ).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      details: expect.objectContaining({ requestSent: false }),
    });
    await expect(
      rtOrgA.createAdapter('native:other', {
        userId: ownerId,
        workspaceMode: 'organization',
        workspaceId: orgAId,
        phase: 'execution',
      }),
    ).rejects.toThrow(/bindingKey/i);
    // Replace repo_id under same full_name -> scopeHash mismatch
    await teamRepo.replace({
      scopeId: orgAId,
      chosenBy: ownerId,
      repos: [{ repoId: '888', fullName: 'org-a/api', name: 'api' }],
    });
    await expect(
      rtOrgA.createAdapter('native:github', {
        userId: ownerId,
        workspaceMode: 'organization',
        workspaceId: orgAId,
        phase: 'execution',
        binding: rtOrgA.bindings['native:github']!,
      }),
    ).rejects.toMatchObject({
      category: 'AUTH_ERROR',
      details: expect.objectContaining({ requestSent: false }),
    });
    expect(cred.id).toBeTruthy();

    // 6. Sandbox mode exposes 13 tools and enforces allowedRepos without hitting api.github.com
    const sandboxRegistry = createPluginRegistry({
      legacyBridgeDeps: {
        credentialRepo: credRepo,
        encryptionKey: ENCRYPTION_KEY,
        githubConnection: async () => ({
          status: 'connected',
          connection: {
            credentialId: 'sandbox-github',
            githubUserId: 'sandbox-gh',
            login: 'sandbox-octo',
            repos: ['org-a/api'],
          },
          teamRepos: [{ repoId: '101', fullName: 'org-a/api', name: 'api' }],
          memberRepos: [{ repoId: '101', fullName: 'org-a/api', name: 'api' }],
        }),
      },
      nativePluginDeps: {
        github: {
          githubConnection: async () => ({
            status: 'connected',
            connection: {
              credentialId: 'sandbox-github',
              githubUserId: 'sandbox-gh',
              login: 'sandbox-octo',
              repos: ['org-a/api'],
            },
            teamRepos: [{ repoId: '101', fullName: 'org-a/api', name: 'api' }],
            memberRepos: [{ repoId: '101', fullName: 'org-a/api', name: 'api' }],
          }),
          sandboxAdapterBuilder: () => {
            const inner = createSandboxAdapter('github');
            return {
              execute: async (tool, args, opts) => {
                const target = opts?.repo ?? args?.repo;
                if (target && String(target).toLowerCase() !== 'org-a/api') {
                  throw Object.assign(new Error('Repository không nằm trong phạm vi được phép.'), {
                    category: 'AUTH_ERROR',
                    details: { requestSent: false },
                  });
                }
                return inner.execute(tool, args, opts);
              },
            };
          },
        },
      },
    });
    const sbPlugin = sandboxRegistry.get('github')!;
    const sbRuntime = (await sbPlugin.resolveRuntime({
      userId: ownerId,
      workspaceMode: 'personal',
      runtimeMode: 'sandbox',
    }))!;
    expect(sbRuntime.tools).toHaveLength(13);
    const sbAdapter = await sbRuntime.createAdapter('native:github', {
      userId: ownerId,
      workspaceMode: 'personal',
      runtimeMode: 'sandbox',
      phase: 'execution',
    });
    const created = await sbAdapter.execute('github.create_issue', {
      repo: 'org-a/api',
      title: 'Sandbox issue',
    });
    expect(created).toMatchObject({ repo: 'org-a/api', title: 'Sandbox issue' });
    await expect(
      sbAdapter.execute('github.create_issue', { repo: 'evil/repo', title: 'Blocked' }),
    ).rejects.toMatchObject({ category: 'AUTH_ERROR' });
  });

  it('preserves routing (no duplicates), gatherRules, listScopeCandidates, testConnection, shared routes, and zero circular AdapterFactory calls', async () => {
    const env = await setupGitHubEnv();
    const cred = await env.saveGrant(ownerId);
    await teamRepo.replace({
      scopeId: orgAId,
      chosenBy: ownerId,
      repos: [{ repoId: '101', fullName: 'org-a/api', name: 'api' }],
    });

    const ghPlugin = env.registry.get('github')!;
    expect(ghPlugin.kind).toBe('native');

    // Routing produces unique ['github'] without duplicating static registry + plugin routing
    const pluginRouting = extractPluginRoutingMetadata(env.registry);
    const routed = routeIntent('Tạo issue trên GitHub repo org-a/api', baseline.tools, SERVICE_REGISTRY, {
      pluginRouting,
      trustedReplacements: env.registry.getTrustedReplacements(),
    });
    expect(routed.services).toEqual(['github']);

    // Gather uses GITHUB_SERVICE.gatherRules and dispatches via native plugin (never legacyGather)
    const legacyGather = vi.fn(async () => {
      throw new Error('legacyGather must NOT be called for native github plugin');
    });
    const gatherSearch = createPluginAwareGatherSearch({
      pluginRegistry: env.registry,
      hasWorkspaceRepo: true,
      runtimeMode: 'live',
      legacyGather,
    });
    mockState.requests.length = 0;
    const planner = new AIPlanner({
      provider: {
        name: 'mock',
        generatePlan: vi.fn(async () => JSON.stringify({
          kind: 'clarification',
          question: 'Bạn muốn xem issue nào trong repo org-a/api?',
          missingFields: ['query'],
        })),
      },
      toolCatalog: baseline.tools,
      serviceRegistry: serviceRegistryForRuntime(false, false, false, false, env.registry),
      pluginRouting,
      trustedReplacements: env.registry.getTrustedReplacements(),
      gatherSearch,
      searchMode: 'regex',
    });
    await planner.processMessage({
      userMessage: 'Tìm issue trong repo org-a/api',
      memory: new WorkingMemory(),
      actor: { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId },
    });
    expect(legacyGather).not.toHaveBeenCalled();
    expect(mockState.requests.some((r) => r.method === 'GET' && r.path === '/repos/org-a/api')).toBe(true);

    // listScopeCandidates & testConnection
    const candidates = await ghPlugin.listScopeCandidates!({
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: orgAId,
      query: 'api',
    });
    expect(candidates).toMatchObject({
      ok: true,
      items: [{ id: 'org-a/api', label: 'org-a/api' }],
    });
    const noUserCandidates = await ghPlugin.listScopeCandidates!({
      workspaceMode: 'personal',
    });
    expect(noUserCandidates.ok).toBe(false);

    const healthy = await ghPlugin.testConnection!({
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: orgAId,
    });
    expect(healthy.healthy).toBe(true);

    // Catalog uses native plugin
    const catalog = await getToolCatalogFor(credRepo, ENCRYPTION_KEY, {
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: orgAId,
      gmailEnabled: false,
      pluginRegistry: env.registry,
    });
    expect(catalog.filter((t) => t.service === 'github')).toHaveLength(13);

    // Shared Express routes mounted on both /api/connections/github and /api/plugins/github
    const ownerSession = await sessionRepo.create(ownerId, undefined);
    const memberSession = await sessionRepo.create(memberId, undefined);
    const ownerToken = generateAccessToken(
      { id: ownerId, email: 'owner@example.test', name: 'Owner' },
      JWT_SECRET,
      ownerSession.sessionId,
    ).accessToken;
    const memberToken = generateAccessToken(
      { id: memberId, email: 'member@example.test', name: 'Member' },
      JWT_SECRET,
      memberSession.sessionId,
    ).accessToken;

    const app = createApp({
      jwtSecret: JWT_SECRET,
      runtimeMode: 'live',
      sessionRepo,
      states: new GoogleAuthRepo(pool),
      credentialRepo: credRepo,
      workspaceRepo,
      encryptionKey: ENCRYPTION_KEY,
      github: {
        oauth: env.oauthConfig,
        tokens: env.tokens,
        teamRepo,
      },
      pluginRegistry: env.registry,
    });

    for (const prefix of ['/api/connections/github', '/api/plugins/github']) {
      const unauth = await request(app).get(prefix);
      expect(unauth.status).toBe(401);

      const memberPut = await request(app)
        .put(`${prefix}/scope`)
        .set('Authorization', `Bearer ${memberToken}`)
        .set('X-Workspace-Id', orgAId)
        .send({ repos: ['org-a/api'] });
      expect(memberPut.status).toBe(403);

      const ownerGet = await request(app)
        .get(prefix)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Workspace-Id', orgAId);
      expect(ownerGet.status).toBe(200);
      expect(ownerGet.body.status).toBe('connected');
    }

    // AdapterFactory delegate serves legacy digest runner without circular calls back into AdapterFactory
    mockState.requests.length = 0;
    const delegateFactory = new AdapterFactory({
      credentialRepo: credRepo,
      encryptionKey: ENCRYPTION_KEY,
      serviceAdapters: new Map([
        [
          GITHUB_SERVICE.id,
          createGitHubServiceAdapterDelegate({
            credentialRepo: credRepo,
            encryptionKey: ENCRYPTION_KEY,
            githubTeamRepo: teamRepo,
            githubOAuthClient: env.oauthClient,
            githubTokens: env.tokens,
            githubApiBaseUrl: env.baseUrl,
          }),
        ],
      ]),
    });
    const delegatedAdapter = await delegateFactory.getAdapterForService('github', {
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: orgAId,
      phase: 'execution',
      connections: {
        github: {
          credentialId: cred.id,
          githubUserId: '42001',
          login: 'octo-test',
          repos: ['org-a/api'],
        },
      },
    });
    const delegatedIssues = await delegatedAdapter.execute('github.list_issues', {
      repo: 'org-a/api',
    });
    expect(Array.isArray(delegatedIssues)).toBe(true);
    expect(
      mockState.requests.some(
        (r) =>
          r.method === 'GET' &&
          (r.path === '/repos/org-a/api/issues' || r.path === '/search/issues'),
      ),
    ).toBe(true);

    const legacyDigestRunner = createGithubDigestRunner({
      pool,
      githubConnection: env.lookup,
      getAdapter: async (serviceName, context) => {
        if (serviceName === 'slack') {
          return {
            execute: async (tool: string) =>
              tool === 'slack.search_channels'
                ? [{ id: 'C1', name: 'dev' }]
                : { ts: '1700000000.000100' },
          };
        }
        return delegateFactory.getAdapterForService(serviceName, context);
      },
    });
    expect(typeof legacyDigestRunner).toBe('function');
  });

  it('executes Issue/PR/Comment/Review, blocks invalid reviewer/repo drift/mid-plan revocation, replays old pending plans safely, and never replays ambiguous comment writes after restart', async () => {
    const env = await setupGitHubEnv();
    const cred = await env.saveGrant(ownerId);
    await teamRepo.replace({
      scopeId: orgAId,
      chosenBy: ownerId,
      repos: [{ repoId: '101', fullName: 'org-a/api', name: 'api' }],
    });
    await teamRepo.replace({
      scopeId: orgBId,
      chosenBy: ownerId,
      repos: [{ repoId: '102', fullName: 'org-b/web', name: 'web' }],
    });

    const ghPlugin = env.registry.get('github')!;
    expect(ghPlugin.kind).toBe('native');

    const rt = (await ghPlugin.resolveRuntime({
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: orgAId,
      phase: 'execution',
    }))!;
    const adapter = await rt.createAdapter('native:github', {
      userId: ownerId,
      workspaceMode: 'organization',
      workspaceId: orgAId,
      phase: 'execution',
      binding: rt.bindings['native:github'],
    });

    // Read Issue / PR / Comments + valid request_reviewers + rejected reviewer (422)
    expect(await adapter.execute('github.get_issue', { repo: 'org-a/api', issueNumber: 7 })).toMatchObject({
      number: 7,
      repo: 'org-a/api',
    });
    expect(await adapter.execute('github.get_pull_request', { repo: 'org-a/api', issueNumber: 12 })).toMatchObject({
      number: 12,
      isPullRequest: true,
    });
    expect(await adapter.execute('github.list_comments', { repo: 'org-a/api', issueNumber: 7 })).toHaveLength(1);
    expect(
      await adapter.execute('github.request_reviewers', {
        repo: 'org-a/api',
        issueNumber: 12,
        reviewers: ['valid-collab'],
      }),
    ).toMatchObject({ number: 12, reviewers: ['valid-collab'], repo: 'org-a/api' });
    await expect(
      adapter.execute('github.request_reviewers', {
        repo: 'org-a/api',
        issueNumber: 12,
        reviewers: ['non-collaborator'],
      }),
    ).rejects.toMatchObject({ category: 'VALIDATION', statusCode: 422 });

    // Create conversation in orgA
    const createConv = async (wsId: string | null, mode: 'organization' | 'personal' = 'organization') => {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO conversations (id, user_id, status, workspace_id, workspace_mode)
         VALUES ($1, $2, 'chatting', $3, $4)`,
        [id, ownerId, wsId, mode],
      );
      return id;
    };

    const execService = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      msgRepo,
      workspaceRepo,
      pool,
      pluginRegistry: env.registry,
      enforceReportGrounding: false,
      adapterFactory: {
        getAdapterForService: async () => {
          throw new Error('Legacy AdapterFactory must NOT be called for native github plugin');
        },
      },
    });

    // Helper to persist a plan
    const savePlan = async (convId: string, planJson: PlanResponse) => {
      const planText = JSON.stringify(planJson);
      const planHash = createHash('sha256').update(planText).digest('hex');
      return planRepo.createPlan({
        convId,
        planJson,
        planText,
        planHash,
        expiresAt: new Date(Date.now() + 120_000),
      });
    };

    // 1. Old pending plan with ONLY connections.github (no bindings/stepPolicies)
    const convOrgA = await createConv(orgAId);
    const oldPlan = await savePlan(convOrgA, {
      kind: 'plan',
      thinking: 'Pre-D1 legacy pending plan',
      summary: 'Create issue',
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'github.create_issue',
          description: 'Create issue on org-a/api',
          args: { repo: 'org-a/api', title: 'Legacy replay' },
          dependsOn: [],
        },
      ],
      connections: {
        github: {
          credentialId: cred.id,
          githubUserId: '42001',
          login: 'octo-test',
          repos: ['org-a/api'],
        },
      },
    });
    const oldApprove = await execService.approveAndStart(oldPlan.id, ownerId, {
      planHash: oldPlan.plan_hash,
    });
    expect(oldApprove.success).toBe(true);
    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(oldPlan.id))?.status).toBe('completed');
    });

    // 2. Old pending plan with NO connections.github and NO stepPolicies -> 409, 0 write calls
    mockState.requests.length = 0;
    const unpinnedPlan = await savePlan(convOrgA, {
      kind: 'plan',
      thinking: 'Unpinned github write',
      summary: 'Should be blocked',
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'github.create_issue',
          description: 'Unpinned write',
          args: { repo: 'org-a/api', title: 'Blocked' },
          dependsOn: [],
        },
      ],
    });
    const unpinnedApprove = await execService.approveAndStart(unpinnedPlan.id, ownerId, {
      planHash: unpinnedPlan.plan_hash,
    });
    expect(unpinnedApprove.status).toBe(409);
    expect(mockState.requests.filter((r) => r.method === 'POST')).toHaveLength(0);

    // 3. Old pending plan targeting org-a/api, executed in org-b (workspace mismatch) -> blocked, 0 writes
    const convOrgB = await createConv(orgBId);
    const wrongWsPlan = await savePlan(convOrgB, {
      kind: 'plan',
      thinking: 'Cross-workspace stale plan',
      summary: 'Should not auto-fill orgB grant/scope',
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: 'github.create_issue',
          description: 'Cross-workspace write',
          args: { repo: 'org-a/api', title: 'Wrong ws' },
          dependsOn: [],
        },
      ],
      connections: {
        github: {
          credentialId: cred.id,
          githubUserId: '42001',
          login: 'octo-test',
          repos: ['org-a/api'],
        },
      },
    });
    const wrongWsApprove = await execService.approveAndStart(wrongWsPlan.id, ownerId, {
      planHash: wrongWsPlan.plan_hash,
    });
    expect(wrongWsApprove.status).toBe(409);
    expect(mockState.requests.filter((r) => r.method === 'POST')).toHaveLength(0);

    // 4. Repo ID swapped after preview (same full_name) -> 409, 0 writes
    const freshRuntime = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId, phase: 'planning' },
      { pluginIds: new Set(['github']), faultIsolate: false },
    );
    const boundDriftPlan = bindPlanToRuntime(
      {
        kind: 'plan',
        thinking: 'Bound plan before repo swap',
        summary: 'Add comment',
        warnings: [],
        steps: [
          {
            id: 'step_1',
            tool: 'github.add_comment',
            description: 'Comment issue 7',
            args: { repo: 'org-a/api', issueNumber: 7, body: 'Hello' },
            dependsOn: [],
          },
        ],
      },
      freshRuntime.runtime,
    );
    const savedDriftPlan = await savePlan(convOrgA, boundDriftPlan);
    await teamRepo.replace({
      scopeId: orgAId,
      chosenBy: ownerId,
      repos: [{ repoId: '999', fullName: 'org-a/api', name: 'api' }],
    });
    const driftApprove = await execService.approveAndStart(savedDriftPlan.id, ownerId, {
      planHash: savedDriftPlan.plan_hash,
    });
    expect(driftApprove.status).toBe(409);
    expect(mockState.requests.filter((r) => r.method === 'POST')).toHaveLength(0);

    // Restore original repo_id
    await teamRepo.replace({
      scopeId: orgAId,
      chosenBy: ownerId,
      repos: [{ repoId: '101', fullName: 'org-a/api', name: 'api' }],
    });

    // 5. Ambiguous write (add_comment) losing ACK + restart reconciliation -> [1, 0]
    mockState.requests.length = 0;
    mockState.stallCommentWrite = true;
    const commentRuntime = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId, phase: 'planning' },
      { pluginIds: new Set(['github']), faultIsolate: false },
    );
    const boundCommentPlan = bindPlanToRuntime(
      {
        kind: 'plan',
        thinking: 'Ambiguous write test',
        summary: 'Comment on issue 7',
        warnings: [],
        steps: [
          {
            id: 'step_1',
            tool: 'github.add_comment',
            description: 'Comment on issue 7',
            args: { repo: 'org-a/api', issueNumber: 7, body: 'ACK lost' },
            dependsOn: [],
          },
        ],
      },
      commentRuntime.runtime,
    );
    const savedCommentPlan = await savePlan(convOrgA, boundCommentPlan);
    const commentApprove = await execService.approveAndStart(savedCommentPlan.id, ownerId, {
      planHash: savedCommentPlan.plan_hash,
    });
    expect(commentApprove.success).toBe(true);

    // Wait until server receives the POST write request, then simulate abrupt restart via reconciliation
    await vi.waitFor(
      () => {
        expect(
          mockState.requests.filter(
            (r) => r.method === 'POST' && r.path === '/repos/org-a/api/issues/7/comments',
          ),
        ).toHaveLength(1);
      },
      { timeout: 5000 },
    );
    // Kill stalled socket and run startup reconciliation (simulating process restart)
    for (const killSocket of mockState.stalledSockets) killSocket();
    mockState.stalledSockets.length = 0;

    await vi.waitFor(
      async () => {
        const status = (await planRepo.getPlan(savedCommentPlan.id))?.status;
        expect(['unknown', 'reconciliation_required']).toContain(status);
      },
      { timeout: 5000 },
    );

    await reconcileInterruptedExecutions(pool);
    const afterRestartPlan = await planRepo.getPlan(savedCommentPlan.id);
    const afterRestartSteps = await stepRepo.listSteps(savedCommentPlan.id);
    expect(afterRestartPlan?.status).toBe('reconciliation_required');
    expect(afterRestartSteps.find((s) => s.step_id === 'step_1')?.status).toBe('unknown');

    // Retry / continue must be blocked
    await expect(execService.retryStep(savedCommentPlan.id, 'step_1', ownerId)).rejects.toMatchObject({
      status: 409,
    });
    await expect(execService.continueExecution(savedCommentPlan.id, ownerId)).rejects.toMatchObject({
      status: 409,
    });

    const writeCalls = mockState.requests.filter(
      (r) => r.method === 'POST' && r.path === '/repos/org-a/api/issues/7/comments',
    ).length;
    const automaticRetries = Math.max(0, writeCalls - 1);
    expect([writeCalls, automaticRetries]).toEqual([1, 0]);

    // 6. Mid-plan permission revocation between step_1 (read) and step_2 (write)
    mockState.stallCommentWrite = false;
    mockState.requests.length = 0;
    const midPlanRuntime = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId, phase: 'planning' },
      { pluginIds: new Set(['github']), faultIsolate: false },
    );
    const boundMidPlan = bindPlanToRuntime(
      {
        kind: 'plan',
        thinking: 'Mid-plan revocation test',
        summary: 'Read issue then add comment',
        warnings: [],
        steps: [
          {
            id: 'step_1',
            tool: 'github.get_issue',
            description: 'Read issue 7',
            args: { repo: 'org-a/api', issueNumber: 7 },
            dependsOn: [],
          },
          {
            id: 'step_2',
            tool: 'github.add_comment',
            description: 'Comment on issue 7 after revoke',
            args: { repo: 'org-a/api', issueNumber: 7, body: 'Should never send' },
            dependsOn: ['step_1'],
          },
        ],
      },
      midPlanRuntime.runtime,
    );
    const savedMidPlan = await savePlan(convOrgA, boundMidPlan);
    mockState.onGetIssue = async () => {
      mockState.onGetIssue = undefined;
      await teamRepo.replace({
        scopeId: orgAId,
        chosenBy: ownerId,
        repos: [{ repoId: '102', fullName: 'org-b/web', name: 'web' }],
      });
    };
    try {
      const midApprove = await execService.approveAndStart(savedMidPlan.id, ownerId, {
        planHash: savedMidPlan.plan_hash,
      });
      expect(midApprove.success).toBe(true);
      await vi.waitFor(
        async () => {
          const status = (await planRepo.getPlan(savedMidPlan.id))?.status;
          expect(['failed', 'partial', 'stopped']).toContain(status);
        },
        { timeout: 5000 },
      );
      const midSteps = await stepRepo.listSteps(savedMidPlan.id);
      const midStep1 = midSteps.find((s) => s.step_id === 'step_1');
      const midStep2 = midSteps.find((s) => s.step_id === 'step_2');
      expect(midStep1?.status).toBe('succeeded');
      expect(midStep2?.status).toBe('failed');
      const midStep2Err =
        typeof midStep2?.error_json === 'string'
          ? JSON.parse(midStep2.error_json)
          : midStep2?.error_json;
      expect(midStep2Err?.category).toBe('AUTH_ERROR');
      expect(midStep2Err?.details?.requestSent).toBe(false);
      expect(
        mockState.requests.filter(
          (r) => r.method === 'POST' && r.path === '/repos/org-a/api/issues/7/comments',
        ),
      ).toHaveLength(0);
    } finally {
      mockState.onGetIssue = undefined;
      await teamRepo.replace({
        scopeId: orgAId,
        chosenBy: ownerId,
        repos: [{ repoId: '101', fullName: 'org-a/api', name: 'api' }],
      });
    }

    // 7. HTTP workspace switch on POST /api/plans/:id/approve -> rejected with 0 writes
    mockState.requests.length = 0;
    const ownerSession = await sessionRepo.create(ownerId, undefined);
    const ownerToken = generateAccessToken(
      { id: ownerId, email: 'owner@example.test', name: 'Owner' },
      JWT_SECRET,
      ownerSession.sessionId,
    ).accessToken;
    const execApp = createApp({
      jwtSecret: JWT_SECRET,
      runtimeMode: 'live',
      sessionRepo,
      states: new GoogleAuthRepo(pool),
      credentialRepo: credRepo,
      workspaceRepo,
      convRepo,
      planRepo,
      pool,
      encryptionKey: ENCRYPTION_KEY,
      executionService: execService,
      pluginRegistry: env.registry,
    });
    const wsRuntime = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId, phase: 'planning' },
      { pluginIds: new Set(['github']), faultIsolate: false },
    );
    const boundWsPlan = bindPlanToRuntime(
      {
        kind: 'plan',
        thinking: 'Workspace switch approval test',
        summary: 'Add comment in orgA',
        warnings: [],
        steps: [
          {
            id: 'step_1',
            tool: 'github.add_comment',
            description: 'Comment on org-a/api issue 7',
            args: { repo: 'org-a/api', issueNumber: 7, body: 'Wrong workspace header' },
            dependsOn: [],
          },
        ],
      },
      wsRuntime.runtime,
    );
    const savedWsPlan = await savePlan(convOrgA, boundWsPlan);
    const switchRes = await request(execApp)
      .post(`/api/plans/${savedWsPlan.id}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', orgBId)
      .send({ planHash: savedWsPlan.plan_hash });
    expect([403, 404, 409]).toContain(switchRes.status);
    expect(mockState.requests.filter((r) => r.method === 'POST')).toHaveLength(0);

    // 8. Legacy workspace_mode conversation passes assertSourceDispatchAllowed for native GitHub plans
    mockState.requests.length = 0;
    await teamRepo.replace({
      scopeId: `personal:${ownerId}`,
      chosenBy: ownerId,
      repos: [{ repoId: '103', fullName: 'octo-test/solo', name: 'solo' }],
    });
    const convLegacy = (
      await pool.query(
        `INSERT INTO conversations (user_id, workspace_id, workspace_mode)
         VALUES ($1, NULL, 'legacy') RETURNING id`,
        [ownerId],
      )
    ).rows[0].id as string;
    const legacyRuntime = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'legacy', workspaceId: null, phase: 'planning' },
      { pluginIds: new Set(['github']), faultIsolate: false },
    );
    const boundLegacyPlan = bindPlanToRuntime(
      {
        kind: 'plan',
        thinking: 'Legacy workspace mode regression test',
        summary: 'Add comment in legacy conversation',
        warnings: [],
        steps: [
          {
            id: 'step_1',
            tool: 'github.add_comment',
            description: 'Comment on octo-test/solo issue 5',
            args: { repo: 'octo-test/solo', issueNumber: 5, body: 'Legacy mode comment' },
            dependsOn: [],
          },
        ],
      },
      legacyRuntime.runtime,
    );
    const savedLegacyPlan = await savePlan(convLegacy, boundLegacyPlan);
    await execService.approveAndStart(savedLegacyPlan.id, ownerId, {
      planHash: savedLegacyPlan.plan_hash,
    });
    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(savedLegacyPlan.id))?.status).toBe('completed');
    });
    const legacyPosts = mockState.requests.filter(
      (r) => r.method === 'POST' && r.path.includes('/octo-test/solo/issues/5/comments'),
    );
    expect(legacyPosts).toHaveLength(1);
  });

  it('F1: requires matching live GitHub repository id and fullName on the same record across preview, approval, adapter, and legacy plans', async () => {
    const env = await setupGitHubEnv();
    await env.saveGrant(ownerId);
    await teamRepo.replace({
      scopeId: orgAId,
      chosenBy: ownerId,
      repos: [
        { repoId: '101', fullName: 'org-a/api', name: 'api' },
        { repoId: '102', fullName: 'org-b/web', name: 'web' },
      ],
    });

    const convOrgA = (
      await pool.query(
        `INSERT INTO conversations (user_id, workspace_id, workspace_mode)
         VALUES ($1, $2, 'organization') RETURNING id`,
        [ownerId, orgAId],
      )
    ).rows[0].id as string;

    const savePlan = async (planObj: Record<string, unknown>) => {
      const planText = JSON.stringify(planObj);
      const planHash = createHash('sha256').update(planText).digest('hex');
      return planRepo.createPlan({
        convId: convOrgA,
        planJson: planObj as unknown as PlanResponse,
        planText,
        planHash,
        expiresAt: new Date(Date.now() + 120_000),
      });
    };

    const delegate = createGitHubServiceAdapterDelegate({
      credentialRepo: credRepo,
      encryptionKey: ENCRYPTION_KEY,
      githubTeamRepo: teamRepo,
      githubOAuthClient: env.oauthClient,
      githubTokens: env.tokens,
      githubApiBaseUrl: env.baseUrl,
    });
    const factory = new AdapterFactory({
      credentialRepo: credRepo,
      encryptionKey: ENCRYPTION_KEY,
      serviceAdapters: new Map([['github', delegate]]),
    });
    const execService = new ExecutionService({
      planRepo,
      stepRepo,
      convRepo,
      msgRepo,
      workspaceRepo,
      pool,
      pluginRegistry: env.registry,
      enforceReportGrounding: false,
      adapterFactory: factory,
    });

    const ownerSession = await sessionRepo.create(ownerId, undefined);
    const ownerToken = generateAccessToken(
      { id: ownerId, email: 'owner@example.test', name: 'Owner' },
      JWT_SECRET,
      ownerSession.sessionId,
    ).accessToken;
    const execApp = createApp({
      jwtSecret: JWT_SECRET,
      runtimeMode: 'live',
      sessionRepo,
      states: new GoogleAuthRepo(pool),
      credentialRepo: credRepo,
      workspaceRepo,
      convRepo,
      planRepo,
      pool,
      encryptionKey: ENCRYPTION_KEY,
      executionService: execService,
      pluginRegistry: env.registry,
    });

    const previewRuntime = await env.registry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId, phase: 'planning' },
      { pluginIds: new Set(['github']), faultIsolate: false },
    );
    const makeBoundCommentPlan = (body: string) =>
      bindPlanToRuntime(
        {
          kind: 'plan',
          thinking: 'F1 repo identity test',
          summary: 'Comment on org-a/api',
          warnings: [],
          steps: [
            {
              id: 'step_1',
              tool: 'github.add_comment',
              description: 'Comment on org-a/api issue 7',
              args: { repo: 'org-a/api', issueNumber: 7, body },
              dependsOn: [],
            },
          ],
        },
        previewRuntime.runtime,
      );

    // 1. Drift scenarios after preview (DB unchanged, only live GitHub repos change)
    const driftCases: Array<{
      name: string;
      repos: MockGitHubState['repos'];
    }> = [
      {
        name: 'renamed repo (same id, different fullName)',
        repos: [
          { id: 101, name: 'renamed', full_name: 'org-a/renamed', private: true },
          { id: 102, name: 'web', full_name: 'org-b/web', private: true },
        ],
      },
      {
        name: 'replaced id (different id, same fullName)',
        repos: [
          { id: 999, name: 'api', full_name: 'org-a/api', private: true },
          { id: 102, name: 'web', full_name: 'org-b/web', private: true },
        ],
      },
      {
        name: 'split across two separate records',
        repos: [
          { id: 101, name: 'renamed', full_name: 'org-a/renamed', private: true },
          { id: 999, name: 'api', full_name: 'org-a/api', private: true },
          { id: 102, name: 'web', full_name: 'org-b/web', private: true },
        ],
      },
      {
        name: 'missing id on live repo',
        repos: [
          { id: '', name: 'api', full_name: 'org-a/api', private: true },
          { id: 102, name: 'web', full_name: 'org-b/web', private: true },
        ],
      },
    ];

    for (const drift of driftCases) {
      mockState.requests.length = 0;
      mockState.repos = drift.repos;
      const saved = await savePlan(makeBoundCommentPlan(`drift: ${drift.name}`) as unknown as Record<string, unknown>);
      const driftApprove = await request(execApp)
        .post(`/api/plans/${saved.id}/approve`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .set('X-Workspace-Id', orgAId)
        .send({ planHash: saved.plan_hash });
      expect(driftApprove.status, drift.name).toBe(409);
      const posts = mockState.requests.filter((r) => r.method === 'POST');
      expect(posts, drift.name).toHaveLength(0);

      // Post-approval adapter execution must also fail closed with AUTH_ERROR + requestSent: false
      await expect(
        delegate.getAdapter({
          userId: ownerId,
          workspaceMode: 'organization',
          workspaceId: orgAId,
          phase: 'execution',
          repo: 'org-a/api',
          binding: previewRuntime.runtime.bindings['native:github'],
        }),
      ).rejects.toMatchObject({
        category: 'AUTH_ERROR',
        details: { requestSent: false },
      });

      // Second valid repo (102 / org-b/web) remains available in lookup
      const liveLookup = await env.lookup(ownerId, orgAId);
      expect(liveLookup.status, drift.name).toBe('connected');
      expect(liveLookup.memberRepos.map((r) => r.fullName), drift.name).toEqual(['org-b/web']);
    }

    // 2. member: false on live repo record is rejected via direct lookup & non-lookup resolveRuntime
    const fakeMemberFalseClient = {
      repos: async () => [
        { id: '101', name: 'api', fullName: 'org-a/api', private: true, member: false },
      ],
    } as any;
    const memberFalseLookup = createGitHubConnectionLookup({
      credentialRepo: credRepo,
      teamRepo,
      encryptionKey: ENCRYPTION_KEY,
      tokens: env.tokens,
      client: fakeMemberFalseClient,
    });
    expect((await memberFalseLookup(ownerId, orgAId)).status).toBe('needs_membership');

    const directNoLookupRegistry = createPluginRegistry({
      nativePluginDeps: {
        github: {
          credentialRepo: credRepo,
          encryptionKey: ENCRYPTION_KEY,
          githubTeamRepo: teamRepo,
          githubOAuthClient: fakeMemberFalseClient,
          githubTokens: env.tokens,
          githubApiBaseUrl: env.baseUrl,
        },
      },
    });
    const directRes = await directNoLookupRegistry.resolveForPlugins(
      { userId: ownerId, workspaceMode: 'organization', workspaceId: orgAId, phase: 'planning' },
      { pluginIds: new Set(['github']), faultIsolate: false },
    );
    expect(directRes.runtime.tools).toHaveLength(0);

    // 3. Case-only change (ORG-A/API with same id 101) succeeds
    mockState.requests.length = 0;
    mockState.repos = [
      { id: 101, name: 'API', full_name: 'ORG-A/API', private: true },
      { id: 102, name: 'web', full_name: 'org-b/web', private: true },
    ];
    const savedCase = await savePlan(makeBoundCommentPlan('case-only change') as unknown as Record<string, unknown>);
    const caseApprove = await request(execApp)
      .post(`/api/plans/${savedCase.id}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', orgAId)
      .send({ planHash: savedCase.plan_hash });
    expect(caseApprove.status).toBe(200);
    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(savedCase.id))?.status).toBe('completed');
    });
    expect(mockState.requests.filter((r) => r.method === 'POST')).toHaveLength(1);

    // 4. Legacy connections.github-only plan still replays on matching pair and blocks on swapped pair
    const liveCred = await credRepo.getPersonalCredentials('github', ownerId);
    const makeLegacyPlan = (body: string) => ({
      kind: 'plan',
      thinking: 'Legacy GitHub plan',
      summary: 'Legacy comment',
      warnings: [],
      connections: {
        github: {
          credentialId: liveCred!.id,
          githubUserId: '42001',
          login: 'octo-test',
          repos: ['org-a/api'],
        },
      },
      steps: [
        {
          id: 'step_1',
          tool: 'github.add_comment',
          description: 'Comment on org-a/api issue 7',
          args: { repo: 'org-a/api', issueNumber: 7, body },
          dependsOn: [],
        },
      ],
    });
    mockState.requests.length = 0;
    mockState.repos = [
      { id: 101, name: 'renamed', full_name: 'org-a/renamed', private: true },
      { id: 999, name: 'api', full_name: 'org-a/api', private: true },
    ];
    const savedLegacyDrift = await savePlan(makeLegacyPlan('legacy split drift'));
    const legacyDriftApprove = await request(execApp)
      .post(`/api/plans/${savedLegacyDrift.id}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', orgAId)
      .send({ planHash: savedLegacyDrift.plan_hash });
    expect(legacyDriftApprove.status).toBe(409);
    expect(mockState.requests.filter((r) => r.method === 'POST')).toHaveLength(0);

    mockState.requests.length = 0;
    mockState.repos = [
      { id: 101, name: 'api', full_name: 'org-a/api', private: true },
    ];
    const savedLegacyValid = await savePlan(makeLegacyPlan('legacy valid'));
    const legacyValidApprove = await request(execApp)
      .post(`/api/plans/${savedLegacyValid.id}/approve`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('X-Workspace-Id', orgAId)
      .send({ planHash: savedLegacyValid.plan_hash });
    expect(legacyValidApprove.status).toBe(200);
    await vi.waitFor(async () => {
      expect((await planRepo.getPlan(savedLegacyValid.id))?.status).toBe('completed');
    });
    expect(mockState.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });
});
