import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import pg from 'pg';
import {
  SafeHttpClient,
  decryptCredentials,
  encryptCredentials,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import {
  createIsolatedTestSchema,
  createSyntheticUser,
  type IsolatedTestContext,
} from '../helpers/jira-test-db.js';
import { generateAccessToken } from '../../src/auth/jwt.js';
import { createApp } from '../../src/app.js';
import { validateEnv } from '../../src/config/env.js';
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { GitHubTeamRepo } from '../../src/db/repositories/github-team-repo.js';
import { TrelloTeamRepo } from '../../src/db/repositories/trello-team-repo.js';
import { GoogleAuthRepo } from '../../src/db/repositories/google-auth-repo.js';
import { PluginOAuthStateRepo } from '../../src/db/repositories/plugin-oauth-state-repo.js';
import { SessionRepo } from '../../src/db/repositories/session-repo.js';
import { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import { createPluginRegistry } from '../../src/services/plugins/register.js';
import {
  PluginOAuthEngine,
  computeDedicatedIssuerKey,
  computeSha256Hex,
} from '../../src/services/plugins/oauth-engine.js';
import { LeaseTokenManager } from '../../src/services/plugins/token-manager.js';
import { GitHubTokenManager } from '../../src/services/github/token-manager.js';
import { createGitHubConnectionLookup } from '../../src/services/github/connection-reference.js';
import { GitHubOAuthClient } from '../../src/services/github/oauth-client.js';
import {
  createGitHubOAuthHandler,
  type GitHubOAuthDeps,
} from '../../src/services/plugins/native/github-oauth.js';
import { TrelloTokenManager } from '../../src/services/trello/token-manager.js';
import { TrelloOAuthClient } from '../../src/services/trello/oauth-client.js';
import { createTrelloConnectionLookup } from '../../src/services/trello/connection-reference.js';
import { createTrelloServiceAdapterDelegate } from '../../src/services/plugins/native/trello.js';
import {
  createTrelloOAuthHandler,
  type TrelloOAuthDeps,
} from '../../src/services/plugins/native/trello-oauth.js';

const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const JWT_SECRET = 'native-grant-lifecycle-jwt-secret-min-32-chars';
const APP_BASE_URL = 'http://127.0.0.1:5174';

const NATIVE_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

function createDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${label} after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

async function createSession(db: pg.Pool, userId: string): Promise<{ sid: string; token: string }> {
  const tokenHash = `${randomUUID()}${randomUUID()}`.replaceAll('-', '');
  const res = await db.query<{ id: string }>(
    `INSERT INTO auth_sessions (user_id, refresh_token_hash, expires_at)
     VALUES ($1, $2, now() + interval '1 day')
     RETURNING id`,
    [userId, tokenHash],
  );
  const sid = res.rows[0]!.id;
  return {
    sid,
    token: generateAccessToken(
      { id: userId, email: 'test@example.test', name: 'Test User', sid },
      JWT_SECRET,
      sid,
    ).accessToken,
  };
}

function firstSetCookie(res: request.Response): string {
  const raw = res.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return String(first ?? '').split(';')[0]!;
}

async function createWorkspace(db: pg.Pool, ownerId: string, name: string): Promise<string> {
  const wsRepo = new WorkspaceRepo(db);
  const ws = await wsRepo.create(ownerId, name);
  return ws.id;
}

describe.skipIf(!process.env.DATABASE_URL)(
  'Phase 5.3b D2: native GitHub OAuth & grant lifecycle (PG16)',
  () => {
    let ctx: IsolatedTestContext;
    let poolA: pg.Pool;
    let poolB: pg.Pool;
    let providerServer: ReturnType<typeof createServer>;
    let providerOrigin: string;
    let httpClient: SafeHttpClient;

    let tokenExchanges: Array<{ body: string; contentType: string }>;
    let refreshCalls: number;
    let nextTokenPayload: () => Record<string, unknown>;
    let nextUserPayload: () => { id: number; login: string };
    let requireUserAgent = false;
    let lastUserAgent: string | undefined;
    let nextUserStatus: () => number;
    let onTokenRequest: ((req: IncomingMessage, body: string) => Promise<void> | void) | undefined;

    beforeAll(async () => {
      ctx = await createIsolatedTestSchema({ maxConnections: 6 });
      await ctx.runAllMigrations();
      poolA = ctx.createWorkerPool({ max: 4, applicationName: 'd2-worker-a' });
      poolB = ctx.createWorkerPool({ max: 4, applicationName: 'd2-worker-b' });
      httpClient = new SafeHttpClient({ policy: NATIVE_LOOPBACK_POLICY });

      tokenExchanges = [];
      refreshCalls = 0;
      nextTokenPayload = () => ({
        access_token: 'ghu_new_access_token',
        refresh_token: 'ghr_new_refresh_token',
        expires_in: 3600,
        token_type: 'bearer',
      });
      nextUserPayload = () => ({ id: 4242, login: 'octo-pilot' });
      requireUserAgent = false;
      lastUserAgent = undefined;
      nextUserStatus = () => 200;

      providerServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString('utf8');
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');

        if (url.pathname === '/login/oauth/access_token' && req.method === 'POST') {
          tokenExchanges.push({ body, contentType: String(req.headers['content-type'] ?? '') });
          const isRefresh = body.includes('grant_type=refresh_token') || body.includes('"refresh_token"');
          if (isRefresh) refreshCalls += 1;
          if (onTokenRequest) await onTokenRequest(req, body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(nextTokenPayload()));
          return;
        }
        if (url.pathname === '/user' && req.method === 'GET') {
          lastUserAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined;
          if (requireUserAgent && (!lastUserAgent || !lastUserAgent.trim())) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'Request forbidden by administrative rules. Please make sure your request has a User-Agent header.' }));
            return;
          }
          const st = nextUserStatus();
          if (st >= 300 && st < 400) {
            res.writeHead(st, { Location: `${providerOrigin}/user-redirect` });
            res.end();
            return;
          }
          res.writeHead(st, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(nextUserPayload()));
          return;
        }
        if (url.pathname === '/user/repos' && req.method === 'GET') {
          lastUserAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined;
          if (requireUserAgent && (!lastUserAgent || !lastUserAgent.trim())) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'Missing User-Agent' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([{ id: 1001, name: 'api', full_name: 'org/api', private: false }]));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => providerServer.listen(0, '127.0.0.1', resolve));
      providerOrigin = `http://127.0.0.1:${(providerServer.address() as AddressInfo).port}`;
    });

    afterEach(() => {
      tokenExchanges = [];
      refreshCalls = 0;
      onTokenRequest = undefined;
      requireUserAgent = false;
      lastUserAgent = undefined;
      nextUserStatus = () => 200;
      nextTokenPayload = () => ({
        access_token: 'ghu_new_access_token',
        refresh_token: 'ghr_new_refresh_token',
        expires_in: 3600,
        token_type: 'bearer',
      });
      nextUserPayload = () => ({ id: 4242, login: 'octo-pilot' });
    });

    afterAll(async () => {
      await httpClient?.close().catch(() => {});
      providerServer?.closeAllConnections?.();
      await new Promise<void>((resolve) => providerServer?.close(() => resolve()) ?? resolve());
      await ctx?.cleanup();
    });

    function buildOAuthStack(pool: pg.Pool, overrideConfig?: Partial<GitHubOAuthDeps['oauth']>) {
      const oauth = {
        clientId: 'gh-native-client',
        clientSecret: 'gh-native-secret',
        redirectUri: `${APP_BASE_URL}/connections/github/callback`,
        authorizationUrl: `${providerOrigin}/login/oauth/authorize`,
        tokenUrl: `${providerOrigin}/login/oauth/access_token`,
        apiBaseUrl: providerOrigin,
        scope: 'repo read:user',
        ...overrideConfig,
      };
      const credRepo = new CredentialRepo(pool, ENCRYPTION_KEY);
      const stateRepo = new PluginOAuthStateRepo(pool);
      const legacyStates = new GoogleAuthRepo(pool);
      const sessionRepo = new SessionRepo(pool);
      const workspaceRepo = new WorkspaceRepo(pool);
      const teamRepo = new GitHubTeamRepo(pool);
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: NATIVE_LOOPBACK_POLICY,
      });
      const leaseTokenManager = new LeaseTokenManager({
        credentialRepo: credRepo,
        httpClient,
        addressPolicy: NATIVE_LOOPBACK_POLICY,
        nativeOAuthConfig: async ({ service }) => {
          if (service !== 'github') return null;
          return {
            tokenUrl: oauth.tokenUrl,
            clientId: oauth.clientId,
            clientSecret: oauth.clientSecret,
            tokenEndpointAuthMethod: 'client_secret_post',
            rotatingRefreshTokens: true,
            requireReplacementRefreshToken: true,
          };
        },
      });
      const githubTokens = new GitHubTokenManager({
        client: new GitHubOAuthClient(oauth),
        credentials: credRepo,
        leaseTokenManager,
      });
      const githubOAuthHandler = createGitHubOAuthHandler({
        oauth,
        credentialRepo: credRepo,
        workspaceRepo,
        encryptionKey: ENCRYPTION_KEY,
        githubTokens,
        httpClient,
        addressPolicy: NATIVE_LOOPBACK_POLICY,
      });
      const pluginRegistry = createPluginRegistry({
        nativePluginDeps: {
          github: {
            credentialRepo: credRepo,
            encryptionKey: ENCRYPTION_KEY,
            githubTeamRepo: teamRepo,
            githubTokens,
            oauth,
          },
        },
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        states: legacyStates,
        credentialRepo: credRepo,
        workspaceRepo,
        encryptionKey: ENCRYPTION_KEY,
        pluginRegistry,
        github: {
          oauth,
          teamRepo,
          tokens: githubTokens,
        },
        externalConnectors: {
          enabled: false,
          oauthEnabled: false,
          oauthEngine,
          nativeOAuthHandlers: new Map([['github', githubOAuthHandler]]),
          addressPolicy: NATIVE_LOOPBACK_POLICY,
        },
      });
      const issuerKey = computeDedicatedIssuerKey({
        expectedIssuer: new URL(oauth.authorizationUrl).origin,
        authorizationOrigin: new URL(oauth.authorizationUrl).origin,
        tokenOrigin: new URL(oauth.tokenUrl).origin,
        clientId: oauth.clientId,
      });
      return { app, credRepo, stateRepo, legacyStates, sessionRepo, workspaceRepo, teamRepo, oauthEngine, leaseTokenManager, githubTokens, oauth, issuerKey };
    }

    it('native callback once and only for original session with both external flags off', async () => {
      const stack = buildOAuthStack(poolA);
      const userA = await createSyntheticUser(ctx.pool, 'User A', 'gha');
      const userB = await createSyntheticUser(ctx.pool, 'User B', 'ghb');
      const sessA1 = await createSession(ctx.pool, userA);
      const sessA2 = await createSession(ctx.pool, userA);
      const sessB = await createSession(ctx.pool, userB);
      const ws1 = await createWorkspace(ctx.pool, userA, 'Org 1');

      let validExchanges = 0;
      let replayExchanges = 0;
      let wrongIssuerExchanges = 0;

      // Start browser 1
      const start1 = await request(stack.app)
        .post('/api/connections/native/github/oauth/start')
        .set('Authorization', `Bearer ${sessA1.token}`)
        .set('X-Workspace-Id', ws1)
        .send({ returnTo: '/settings#github' });
      expect(start1.status).toBe(200);
      expect(start1.body.issuerVerificationMode).toBe('dedicated_redirect_uri');
      expect(start1.body.redirectUri).toBe(
        `${APP_BASE_URL}/connections/native/github/${stack.issuerKey}/callback`,
      );
      expect(start1.body.hosts).toEqual({
        authorizeHost: new URL(stack.oauth.authorizationUrl).host.toLowerCase(),
        tokenHost: new URL(stack.oauth.tokenUrl).host.toLowerCase(),
        apiHost: new URL(stack.oauth.apiBaseUrl).host.toLowerCase(),
      });
      const authUrl1 = new URL(start1.body.authorizationUrl);
      expect(authUrl1.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authUrl1.searchParams.get('code_challenge')).toBeTruthy();
      expect(start1.body.authorizationUrl).not.toContain(stack.oauth.clientSecret);
      const state1 = authUrl1.searchParams.get('state')!;
      const cookie1 = firstSetCookie(start1);

      // Start browser 2 (different cookie)
      const start2 = await request(stack.app)
        .post('/api/connections/native/github/oauth/start')
        .set('Authorization', `Bearer ${sessA2.token}`)
        .send({});
      expect(start2.status).toBe(200);
      const cookie2 = firstSetCookie(start2);

      const callbackPath = `/api/connections/native/github/${stack.issuerKey}/callback`;
      const beforeExchanges = tokenExchanges.length;

      // Swap cookie
      const swapCookie = await request(stack.app)
        .post(callbackPath)
        .set('Authorization', `Bearer ${sessA1.token}`)
        .set('Cookie', cookie2)
        .send({ code: 'code-1', state: state1 });
      expect(swapCookie.status).toBe(400);

      // Swap user
      const swapUser = await request(stack.app)
        .post(callbackPath)
        .set('Authorization', `Bearer ${sessB.token}`)
        .set('Cookie', cookie1)
        .send({ code: 'code-1', state: state1 });
      expect(swapUser.status).toBe(400);

      // Swap session
      const swapSession = await request(stack.app)
        .post(callbackPath)
        .set('Authorization', `Bearer ${sessA2.token}`)
        .set('Cookie', cookie1)
        .send({ code: 'code-1', state: state1 });
      expect(swapSession.status).toBe(400);

      // Swap issuerKey URI
      const wrongIssuerRes = await request(stack.app)
        .post('/api/connections/native/github/0000000000000000/callback')
        .set('Authorization', `Bearer ${sessA1.token}`)
        .set('Cookie', cookie1)
        .send({ code: 'code-1', state: state1 });
      expect(wrongIssuerRes.status).toBe(400);
      if (tokenExchanges.length > beforeExchanges) wrongIssuerExchanges += 1;

      // Wrong `iss` param
      const badIssRes = await request(stack.app)
        .post(callbackPath)
        .set('Authorization', `Bearer ${sessA1.token}`)
        .set('Cookie', cookie1)
        .send({ code: 'code-1', state: state1, iss: 'https://evil.example.test' });
      expect(badIssRes.status).toBe(400);
      if (tokenExchanges.length > beforeExchanges) wrongIssuerExchanges += 1;

      // Access-token-only GitHub grant (no refresh_token returned)
      nextTokenPayload = () => ({ access_token: 'gho_access_only_token', token_type: 'bearer' });
      const startOk = await request(stack.app)
        .post('/api/connections/native/github/oauth/start')
        .set('Authorization', `Bearer ${sessA1.token}`)
        .set('X-Workspace-Id', ws1)
        .send({ returnTo: '/settings#github' });
      expect(startOk.status).toBe(200);
      const stateOk = new URL(startOk.body.authorizationUrl).searchParams.get('state')!;
      const cookieOk = firstSetCookie(startOk);

      const validRes = await request(stack.app)
        .post(callbackPath)
        .set('Authorization', `Bearer ${sessA1.token}`)
        .set('Cookie', cookieOk)
        .send({ code: 'code-ok', state: stateOk });
      expect(validRes.status).toBe(200);
      expect(validRes.body.login).toBe('octo-pilot');
      expect(validRes.body.returnTo).toBe('/settings#github');
      validExchanges = tokenExchanges.length - beforeExchanges;

      // Verify saved access-token-only grant works without fake refresh
      const saved = await stack.credRepo.getPersonalCredentials('github', userA);
      expect(saved).toBeTruthy();
      const dec = decryptCredentials(saved!.config, ENCRYPTION_KEY);
      expect(dec.accessToken).toBe('gho_access_only_token');
      expect(dec.refreshToken).toBeUndefined();
      expect(dec.githubUserId).toBe('4242');
      expect(dec.login).toBe('octo-pilot');

      const tokenHandle = stack.githubTokens.forConnection(userA, saved!.id, {
        accessToken: dec.accessToken,
      });
      expect(await tokenHandle.getAccessToken()).toBe('gho_access_only_token');
      expect(refreshCalls).toBe(0);

      // Replay attempt
      const replayRes = await request(stack.app)
        .post(callbackPath)
        .set('Authorization', `Bearer ${sessA1.token}`)
        .set('Cookie', cookieOk)
        .send({ code: 'code-ok', state: stateOk });
      expect(replayRes.status).toBe(400);
      replayExchanges = tokenExchanges.length - beforeExchanges - validExchanges;

      // Config change between start and callback rejected before token exchange
      const changedStack = buildOAuthStack(poolB, { clientId: 'gh-other-client' });
      const changedStart = await request(changedStack.app)
        .post('/api/connections/native/github/oauth/start')
        .set('Authorization', `Bearer ${sessA1.token}`)
        .send({});
      expect(changedStart.status).toBe(200);
      const changedState = new URL(changedStart.body.authorizationUrl).searchParams.get('state')!;
      const changedCookie = firstSetCookie(changedStart);
      const beforeCfgMismatch = tokenExchanges.length;
      const cfgMismatchRes = await request(stack.app)
        .post(callbackPath)
        .set('Authorization', `Bearer ${sessA1.token}`)
        .set('Cookie', changedCookie)
        .send({ code: 'code-cfg', state: changedState });
      expect([400, 409]).toContain(cfgMismatchRes.status);
      expect(tokenExchanges.length).toBe(beforeCfgMismatch);

      // Pending legacy callback coexistence on /api/connections/github/callback
      const legacyStart = await request(stack.app)
        .post('/api/connections/github/start')
        .set('Authorization', `Bearer ${sessA2.token}`)
        .send({});
      expect(legacyStart.status).toBe(200);
      const legacyState = new URL(legacyStart.body.url).searchParams.get('state')!;
      const legacyCookie = firstSetCookie(legacyStart);
      // Legacy state must be rejected by native callback
      const crossHandler = await request(stack.app)
        .post(callbackPath)
        .set('Authorization', `Bearer ${sessA2.token}`)
        .set('Cookie', legacyCookie)
        .send({ code: 'code-leg', state: legacyState });
      expect(crossHandler.status).toBe(400);

      expect([validExchanges, replayExchanges, wrongIssuerExchanges]).toEqual([1, 0, 0]);
    });

    it('late grant cannot undo disconnect across first connect, consumed state, and in-flight refresh', async () => {
      const stackA = buildOAuthStack(poolA);
      const stackB = buildOAuthStack(poolB);
      const userId = await createSyntheticUser(ctx.pool, 'Race User', 'ghrace');
      const sess = await createSession(ctx.pool, userId);
      const callbackPath = `/api/connections/native/github/${stackA.issuerKey}/callback`;

      let staleCommits = 0;

      // Case 1: First-ever connect (no prior credential row) -> disconnect BEFORE consume -> callback rejected
      expect(await stackA.credRepo.getPersonalCredentials('github', userId)).toBeNull();
      const s1 = await request(stackA.app)
        .post('/api/connections/native/github/oauth/start')
        .set('Authorization', `Bearer ${sess.token}`)
        .send({});
      const st1 = new URL(s1.body.authorizationUrl).searchParams.get('state')!;
      const ck1 = firstSetCookie(s1);

      // Disconnect on worker B even when credential row doesn't exist
      const disc1 = await request(stackB.app)
        .delete('/api/connections/github')
        .set('Authorization', `Bearer ${sess.token}`);
      expect(disc1.status).toBe(200);

      const cb1 = await request(stackA.app)
        .post(callbackPath)
        .set('Authorization', `Bearer ${sess.token}`)
        .set('Cookie', ck1)
        .send({ code: 'code-before-consume', state: st1 });
      expect([400, 409]).toContain(cb1.status);
      if (await stackA.credRepo.getPersonalCredentials('github', userId)) staleCommits += 1;
      expect(tokenExchanges).toHaveLength(0);

      // Case 2: State already consumed -> disconnect on worker B while token exchange in flight -> callback MUST NOT commit
      const s2 = await request(stackA.app)
        .post('/api/connections/native/github/oauth/start')
        .set('Authorization', `Bearer ${sess.token}`)
        .send({});
      const st2 = new URL(s2.body.authorizationUrl).searchParams.get('state')!;
      const ck2 = firstSetCookie(s2);

      const inExchange = createDeferred();
      const allowExchangeFinish = createDeferred();
      onTokenRequest = async () => {
        inExchange.resolve();
        await withTimeout(allowExchangeFinish.promise, 5000, 'allowExchangeFinish');
      };

      const cb2Promise = new Promise<request.Response>((resolve, reject) => {
        request(stackA.app)
          .post(callbackPath)
          .set('Authorization', `Bearer ${sess.token}`)
          .set('Cookie', ck2)
          .send({ code: 'code-mid-exchange', state: st2 })
          .end((err, res) => (err ? reject(err) : resolve(res)));
      });

      await withTimeout(inExchange.promise, 5000, 'inExchange');
      const disc2 = await request(stackB.app)
        .delete('/api/connections/github')
        .set('Authorization', `Bearer ${sess.token}`);
      expect(disc2.status).toBe(200);
      allowExchangeFinish.resolve();

      const cb2 = await cb2Promise;
      expect(cb2.status).toBe(409);
      expect(cb2.body.code).toBe('OAUTH_GRANT_SUPERSEDED');
      if (await stackA.credRepo.getPersonalCredentials('github', userId)) staleCommits += 1;

      // Case 3: Connect A -> reconnect B -> disconnect -> in-flight refresh on A cannot overwrite B or undo disconnect
      onTokenRequest = undefined;
      const savedA = await stackA.credRepo.saveCredentials(
        'github',
        encryptCredentials(
          {
            accessToken: 'ghu_old_a',
            refreshToken: 'ghr_old_a',
            accessTokenExpiresAt: Date.now() - 10_000,
            githubUserId: '100',
            login: 'acct-a',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userId,
      );

      refreshCalls = 0;
      const inRefresh = createDeferred();
      const allowRefreshFinish = createDeferred();
      nextTokenPayload = () => ({
        access_token: 'ghu_late_a',
        refresh_token: 'ghr_late_a',
        expires_in: 3600,
        token_type: 'bearer',
      });
      onTokenRequest = async () => {
        inRefresh.resolve();
        await withTimeout(allowRefreshFinish.promise, 5000, 'allowRefreshFinish');
      };

      const refreshPromise = stackA.githubTokens
        .forConnection(userId, savedA.id, {
          accessToken: 'ghu_old_a',
          refreshToken: 'ghr_old_a',
        })
        .getAccessToken({ signal: AbortSignal.timeout(5000) })
        .then(
          () => 'ok',
          () => 'err',
        );

      await withTimeout(inRefresh.promise, 5000, 'inRefresh');

      // Reconnect B then disconnect on worker B while refresh A is in flight
      const savedB = await stackB.credRepo.saveCredentials(
        'github',
        encryptCredentials(
          {
            accessToken: 'ghu_acct_b',
            refreshToken: 'ghr_acct_b',
            githubUserId: '200',
            login: 'acct-b',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userId,
      );
      expect(savedB.id).not.toBe(savedA.id);

      const disc3 = await request(stackB.app)
        .delete('/api/connections/github')
        .set('Authorization', `Bearer ${sess.token}`);
      expect(disc3.status).toBe(200);

      allowRefreshFinish.resolve();
      const refreshOutcome = await refreshPromise;
      expect(refreshOutcome).toBe('err');

      if (await stackA.credRepo.getPersonalCredentials('github', userId)) staleCommits += 1;

      const activeLeasesRes = await ctx.pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM credential_refresh_leases WHERE refresh_state = 'refreshing'`,
      );
      const activeLeases = Number(activeLeasesRes.rows[0]?.count ?? '0');

      expect([refreshCalls, staleCommits, activeLeases]).toEqual([1, 0, 0]);
    }, 15_000);

    it('F2: GitHub userinfo and repos requests send User-Agent: Planora and still map 403/302/429 accurately', async () => {
      const stack = buildOAuthStack(poolA);
      const userId = await createSyntheticUser(ctx.pool, 'GitHub UA User', 'ghua');
      const sess = await createSession(ctx.pool, userId);
      const callbackPath = `/api/connections/native/github/${stack.issuerKey}/callback`;
      requireUserAgent = true;

      const start = await request(stack.app)
        .post('/api/connections/native/github/oauth/start')
        .set('Authorization', `Bearer ${sess.token}`)
        .send({});
      expect(start.status).toBe(200);
      const state = new URL(start.body.authorizationUrl).searchParams.get('state')!;
      const cookie = firstSetCookie(start);

      const validRes = await request(stack.app)
        .post(callbackPath)
        .set('Authorization', `Bearer ${sess.token}`)
        .set('Cookie', cookie)
        .send({ code: 'f2-ua-ok', state });
      expect(validRes.status).toBe(200);
      expect(lastUserAgent).toBe('Planora');

      const rows = await ctx.pool.query(
        "SELECT id FROM service_credentials WHERE service = 'github' AND user_id = $1 AND workspace_id IS NULL",
        [userId],
      );
      expect(rows.rowCount).toBe(1);

      // Direct repos() lookup also sends User-Agent: Planora
      lastUserAgent = undefined;
      const client = new GitHubOAuthClient(stack.oauth);
      const repos = await client.repos('ghu_new_access_token');
      expect(repos).toHaveLength(1);
      expect(lastUserAgent).toBe('Planora');

      // Real 403, 302, and 429 from /user remain properly mapped
      for (const [providerCode, expectedHttp, expectedCode] of [
        [403, 403, 'OAUTH_PROVIDER_REJECTED'],
        [302, 403, 'EGRESS_BLOCKED'],
        [429, 429, 'OAUTH_RATE_LIMITED'],
      ] as const) {
        nextUserStatus = () => providerCode;
        const s = await request(stack.app)
          .post('/api/connections/native/github/oauth/start')
          .set('Authorization', `Bearer ${sess.token}`)
          .send({});
        const st = new URL(s.body.authorizationUrl).searchParams.get('state')!;
        const ck = firstSetCookie(s);
        const cb = await request(stack.app)
          .post(callbackPath)
          .set('Authorization', `Bearer ${sess.token}`)
          .set('Cookie', ck)
          .send({ code: `f2-err-${providerCode}`, state: st });
        expect(cb.status, `provider ${providerCode}`).toBe(expectedHttp);
        expect(cb.body.code, `provider ${providerCode}`).toBe(expectedCode);
      }
    });

    it('F9: native callback follows configured web origin without SMTP and sends matching redirect_uri at start and token exchange', async () => {
      const liveDerived = validateEnv({
        RUNTIME_MODE: 'live',
        DATABASE_URL: 'postgresql://local',
        JWT_SECRET: 'private-secret-at-least-32-characters',
        ENCRYPTION_KEY: 'a'.repeat(32),
        GEMINI_API_KEY: 'fake-for-validation',
        GITHUB_OAUTH_CLIENT_ID: 'gh-native-client',
        GITHUB_OAUTH_CLIENT_SECRET: 'gh-native-secret',
        GITHUB_OAUTH_REDIRECT_URI: 'https://ati.example/connections/github/callback',
      });
      const derivedOrigin = liveDerived.NATIVE_OAUTH_BASE_URL;
      const oauth = {
        clientId: 'gh-native-client',
        clientSecret: 'gh-native-secret',
        redirectUri: 'https://ati.example/connections/github/callback',
        authorizationUrl: `${providerOrigin}/login/oauth/authorize`,
        tokenUrl: `${providerOrigin}/login/oauth/access_token`,
        apiBaseUrl: providerOrigin,
        scope: 'repo read:user',
      };
      const credRepo = new CredentialRepo(poolA, ENCRYPTION_KEY);
      const stateRepo = new PluginOAuthStateRepo(poolA);
      const legacyStates = new GoogleAuthRepo(poolA);
      const sessionRepo = new SessionRepo(poolA);
      const workspaceRepo = new WorkspaceRepo(poolA);
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: derivedOrigin,
        addressPolicy: NATIVE_LOOPBACK_POLICY,
      });
      const githubOAuthHandler = createGitHubOAuthHandler({
        oauth,
        credentialRepo: credRepo,
        workspaceRepo,
        encryptionKey: ENCRYPTION_KEY,
        httpClient,
        addressPolicy: NATIVE_LOOPBACK_POLICY,
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        sessionRepo,
        states: legacyStates,
        credentialRepo: credRepo,
        workspaceRepo,
        encryptionKey: ENCRYPTION_KEY,
        externalConnectors: {
          enabled: false,
          oauthEnabled: false,
          oauthEngine,
          nativeOAuthHandlers: new Map([['github', githubOAuthHandler]]),
          addressPolicy: NATIVE_LOOPBACK_POLICY,
        },
      });
      const issuerKey = computeDedicatedIssuerKey({
        expectedIssuer: new URL(oauth.authorizationUrl).origin,
        authorizationOrigin: new URL(oauth.authorizationUrl).origin,
        tokenOrigin: new URL(oauth.tokenUrl).origin,
        clientId: oauth.clientId,
      });

      const userId = await createSyntheticUser(ctx.pool, 'F9 Origin User', 'f9gh');
      const sess = await createSession(ctx.pool, userId);

      const start = await request(app)
        .post('/api/connections/native/github/oauth/start')
        .set('Authorization', `Bearer ${sess.token}`)
        .send({});
      expect(start.status).toBe(200);
      const authUrl = new URL(start.body.authorizationUrl);
      const redirect = new URL(authUrl.searchParams.get('redirect_uri')!);
      expect(redirect.origin).toBe('https://ati.example');
      expect(redirect.pathname).toBe(`/connections/native/github/${issuerKey}/callback`);

      const state = authUrl.searchParams.get('state')!;
      const cookie = firstSetCookie(start);
      const cb = await request(app)
        .post(`/api/connections/native/github/${issuerKey}/callback`)
        .set('Authorization', `Bearer ${sess.token}`)
        .set('Cookie', cookie)
        .send({ code: 'f9-origin-code', state });
      expect(cb.status).toBe(200);
      expect(tokenExchanges).toHaveLength(1);
      const exchangedParams = new URLSearchParams(tokenExchanges[0]!.body);
      expect(exchangedParams.get('redirect_uri')).toBe(redirect.href);
    });

    it('F7: snapshot read failure leaves active grant available for next lookup and preserves concurrent rotation', async () => {
      const stackA = buildOAuthStack(poolA);
      const stackB = buildOAuthStack(poolB);
      const userId = await createSyntheticUser(ctx.pool, 'F7 Transient DB', 'f7gh');
      const scopeId = `personal:${userId}`;

      const futureExpiry = new Date(Date.now() + 3600_000);
      const saved = await stackA.credRepo.saveCredentials(
        'github',
        encryptCredentials(
          {
            accessToken: 'ghu_f7_initial',
            refreshToken: 'ghr_f7_initial',
            tokenExpiresAt: futureExpiry.toISOString(),
            accessTokenExpiresAt: futureExpiry.getTime(),
            githubUserId: '4242',
            login: 'octo-pilot',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userId,
      );
      await stackA.teamRepo.replace({
        scopeId,
        chosenBy: userId,
        repos: [{ repoId: '1001', fullName: 'org/api', name: 'api' }],
      });

      const ghClient = new GitHubOAuthClient(stackA.oauth);
      const lookupA = createGitHubConnectionLookup({
        credentialRepo: stackA.credRepo,
        teamRepo: stackA.teamRepo,
        encryptionKey: ENCRYPTION_KEY,
        tokens: stackA.githubTokens,
        client: ghClient,
      });

      const readSpy = vi
        .spyOn(stackA.credRepo, 'readNativeCredentialSnapshot')
        .mockRejectedValueOnce(new Error('ECONNRESET: transient PG I/O hiccup'));

      try {
        const first = await lookupA(userId, scopeId);
        const rowAfterFirst = await stackA.credRepo.getPersonalConnectionStatus('github', userId);
        expect([first.status, rowAfterFirst?.status, refreshCalls]).toEqual(['unavailable', 'active', 0]);

        // Second lookup in the same process succeeds immediately
        const second = await lookupA(userId, scopeId);
        expect(second.status).toBe('connected');
        expect(second.connection?.credentialId).toBe(saved.id);

        // Concurrent rotation on worker B + transient read error on worker A must preserve B's new token & UUID
        const rotatedExpiry = new Date(Date.now() + 7200_000);
        await poolB.query(
          `UPDATE service_credentials SET config = $1 WHERE id = $2`,
          [
            encryptCredentials(
              {
                accessToken: 'ghu_f7_rotated_by_b',
                refreshToken: 'ghr_f7_rotated_by_b',
                tokenExpiresAt: rotatedExpiry.toISOString(),
                accessTokenExpiresAt: rotatedExpiry.getTime(),
                githubUserId: '4242',
                login: 'octo-pilot',
                connectedAt: new Date().toISOString(),
              },
              ENCRYPTION_KEY,
            ),
            saved.id,
          ],
        );
        readSpy.mockRejectedValueOnce(new Error('57P01: admin shutdown transient'));
        const third = await lookupA(userId, scopeId);
        expect(third.status).toBe('unavailable');

        const rowAfterThird = await stackA.credRepo.getPersonalConnectionStatus('github', userId);
        expect(rowAfterThird?.id).toBe(saved.id);
        expect(rowAfterThird?.status).toBe('active');
        expect(decryptCredentials(rowAfterThird!.config, ENCRYPTION_KEY).accessToken).toBe('ghu_f7_rotated_by_b');

        const fourth = await lookupA(userId, scopeId);
        expect(fourth.status).toBe('connected');
      } finally {
        readSpy.mockRestore();
      }
    });

    it('F5: two workers refresh one legacy GitHub grant without expiry and leave gho_ access-only untouched', async () => {
      const stackA = buildOAuthStack(poolA);
      const stackB = buildOAuthStack(poolB);
      const userId = await createSyntheticUser(ctx.pool, 'F5 Legacy GitHub', 'f5gh');
      const oldToken = 'ghu_legacy_no_expiry_token';
      const oldRefresh = 'ghr_legacy_no_expiry_refresh';

      const saved = await stackA.credRepo.saveCredentials(
        'github',
        encryptCredentials(
          {
            accessToken: oldToken,
            refreshToken: oldRefresh,
            githubUserId: '5501',
            login: 'legacy-octo',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userId,
      );

      let releaseRefresh!: () => void;
      const refreshGate = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      let refreshEntered!: () => void;
      const refreshEnteredPromise = new Promise<void>((resolve) => {
        refreshEntered = resolve;
      });

      nextTokenPayload = () => ({
        access_token: 'ghu_f5_rotated_token',
        refresh_token: 'ghr_f5_rotated_refresh',
        expires_in: 3600,
        token_type: 'bearer',
      });
      onTokenRequest = async () => {
        refreshEntered();
        await refreshGate;
      };

      // Synchronize both workers reading the exact same initial legacy snapshot before refresh resolves
      let initialReads = 0;
      let releaseInitialReads!: () => void;
      const bothRead = new Promise<void>((resolve) => {
        releaseInitialReads = resolve;
      });
      const origReadA = stackA.credRepo.readNativeCredentialSnapshot.bind(stackA.credRepo);
      const origReadB = stackB.credRepo.readNativeCredentialSnapshot.bind(stackB.credRepo);
      let firstA = true;
      let firstB = true;
      const spyA = vi
        .spyOn(stackA.credRepo, 'readNativeCredentialSnapshot')
        .mockImplementation(async (...args) => {
          const snap = await origReadA(...args);
          if (firstA) {
            firstA = false;
            initialReads += 1;
            if (initialReads >= 2) releaseInitialReads();
            await withTimeout(bothRead, 5_000, 'both workers initial read');
          }
          return snap;
        });
      const spyB = vi
        .spyOn(stackB.credRepo, 'readNativeCredentialSnapshot')
        .mockImplementation(async (...args) => {
          const snap = await origReadB(...args);
          if (firstB) {
            firstB = false;
            initialReads += 1;
            if (initialReads >= 2) releaseInitialReads();
            await withTimeout(bothRead, 5_000, 'both workers initial read');
          }
          return snap;
        });

      try {
        const providerA = stackA.githubTokens.forConnection(userId, saved.id, {
          accessToken: oldToken,
          refreshToken: oldRefresh,
        });
        const providerB = stackB.githubTokens.forConnection(userId, saved.id, {
          accessToken: oldToken,
          refreshToken: oldRefresh,
        });

        const pA = providerA.getAccessToken({ signal: AbortSignal.timeout(10_000) });
        const pB = providerB.getAccessToken({ signal: AbortSignal.timeout(10_000) });

        // Wait until the leader actually enters the HTTP token refresh endpoint, then release
        await withTimeout(refreshEnteredPromise, 5_000, 'leader entering refresh endpoint');
        releaseRefresh();

        const results = await Promise.all([pA, pB]);
        expect(refreshCalls).toBe(1);
        expect(new Set(results).size).toBe(1);
        expect(results[0]).toBe('ghu_f5_rotated_token');
        expect(results[0]).not.toBe(oldToken);

        // Third call on a fresh worker uses the freshly persisted token + expiry with 0 extra refreshes
        const stackC = buildOAuthStack(poolA);
        const providerC = stackC.githubTokens.forConnection(userId, saved.id, {
          accessToken: oldToken,
          refreshToken: oldRefresh,
        });
        const third = await providerC.getAccessToken({ signal: AbortSignal.timeout(10_000) });
        expect(third).toBe('ghu_f5_rotated_token');
        expect(refreshCalls).toBe(1);

        // Verify persisted expiry in DB
        const persisted = await stackA.credRepo.getPersonalConnectionStatus('github', userId);
        const dec = decryptCredentials(persisted!.config, ENCRYPTION_KEY);
        expect(dec.accessToken).toBe('ghu_f5_rotated_token');
        expect(dec.refreshToken).toBe('ghr_f5_rotated_refresh');
        expect(typeof dec.tokenExpiresAt).toBe('string');

        // Access-only gho_ token (no refreshToken, no expiry) must not trigger refresh
        refreshCalls = 0;
        const ghoUser = await createSyntheticUser(ctx.pool, 'F5 Permanent GHO', 'f5gho');
        const ghoSaved = await stackA.credRepo.saveCredentials(
          'github',
          encryptCredentials(
            {
              accessToken: 'gho_permanent_access_only',
              githubUserId: '5502',
              login: 'perm-octo',
              connectedAt: new Date().toISOString(),
            },
            ENCRYPTION_KEY,
          ),
          ghoUser,
        );
        const ghoProvider = stackA.githubTokens.forConnection(ghoUser, ghoSaved.id, {
          accessToken: 'gho_permanent_access_only',
        });
        const ghoToken = await ghoProvider.getAccessToken({ signal: AbortSignal.timeout(10_000) });
        expect(ghoToken).toBe('gho_permanent_access_only');
        expect(refreshCalls).toBe(0);
      } finally {
        releaseRefresh();
        releaseInitialReads();
        spyA.mockRestore();
        spyB.mockRestore();
      }
    });

    it('P2-01: github rotating grant rejects a missing replacement across workers', async () => {
      const stackA = buildOAuthStack(poolA);
      const stackB = buildOAuthStack(poolB);

      // 1. Missing refresh_token in 200 response across worker A then worker B
      const userMissing = await createSyntheticUser(ctx.pool, 'P2-01 GitHub Missing RT', 'p201miss');
      const savedMissing = await stackA.credRepo.saveCredentials(
        'github',
        encryptCredentials(
          {
            accessToken: 'ghu_old_missing',
            refreshToken: 'ghr_old_missing',
            githubUserId: '6101',
            login: 'p201-miss',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userMissing,
      );

      nextTokenPayload = () => ({
        access_token: 'ghu_new',
        token_type: 'bearer',
        expires_in: 3600,
      });

      const results: Array<PromiseSettledResult<string>> = [];
      const [resA] = await Promise.allSettled([
        stackA.githubTokens
          .forConnection(userMissing, savedMissing.id, {
            accessToken: 'ghu_old_missing',
            refreshToken: 'ghr_old_missing',
          })
          .getAccessToken({ signal: AbortSignal.timeout(5_000) }),
      ]);
      results.push(resA!);

      const rowForB = await stackB.credRepo.getPersonalConnectionStatus('github', userMissing);
      const decForB = rowForB ? decryptCredentials(rowForB.config, ENCRYPTION_KEY) : {};
      const [resB] = await Promise.allSettled([
        stackB.githubTokens
          .forConnection(userMissing, rowForB?.id ?? savedMissing.id, {
            accessToken: typeof decForB.accessToken === 'string' ? decForB.accessToken : 'ghu_old_missing',
            refreshToken: typeof decForB.refreshToken === 'string' ? decForB.refreshToken : 'ghr_old_missing',
          })
          .getAccessToken({ forceRefresh: true, signal: AbortSignal.timeout(5_000) }),
      ]);
      results.push(resB!);

      const row = await stackA.credRepo.getPersonalConnectionStatus('github', userMissing);
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
      expect(refreshCalls).toBe(1);
      expect(row?.status).toBe('reconnect_required');
      expect(decryptCredentials(row!.config, ENCRYPTION_KEY).accessToken).not.toBe('ghu_new');

      // 2. Whitespace-only refresh_token is also rejected without committing new access token
      refreshCalls = 0;
      const userBlank = await createSyntheticUser(ctx.pool, 'P2-01 GitHub Blank RT', 'p201blank');
      const savedBlank = await stackA.credRepo.saveCredentials(
        'github',
        encryptCredentials(
          {
            accessToken: 'ghu_old_blank',
            refreshToken: 'ghr_old_blank',
            githubUserId: '6102',
            login: 'p201-blank',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userBlank,
      );
      nextTokenPayload = () => ({
        access_token: 'ghu_new_blank',
        refresh_token: '   ',
        token_type: 'bearer',
        expires_in: 3600,
      });
      await expect(
        stackA.githubTokens
          .forConnection(userBlank, savedBlank.id, {
            accessToken: 'ghu_old_blank',
            refreshToken: 'ghr_old_blank',
          })
          .getAccessToken({ signal: AbortSignal.timeout(5_000) }),
      ).rejects.toMatchObject({ category: 'AUTH_ERROR' });
      expect(refreshCalls).toBe(1);
      const blankRow = await stackA.credRepo.getPersonalConnectionStatus('github', userBlank);
      expect(blankRow?.status).toBe('reconnect_required');
      expect(decryptCredentials(blankRow!.config, ENCRYPTION_KEY).accessToken).not.toBe('ghu_new_blank');

      // 3. Reconnect mid-HTTP race: late incomplete response must NOT revoke the new credential
      refreshCalls = 0;
      const userRace = await createSyntheticUser(ctx.pool, 'P2-01 GitHub Race', 'p201race');
      const oldRace = await stackA.credRepo.saveCredentials(
        'github',
        encryptCredentials(
          {
            accessToken: 'ghu_old_race',
            refreshToken: 'ghr_old_race',
            githubUserId: '6103',
            login: 'p201-race',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userRace,
      );
      let releaseRace!: () => void;
      const raceHold = new Promise<void>((resolve) => {
        releaseRace = resolve;
      });
      let enteredRace!: () => void;
      const enteredRacePromise = new Promise<void>((resolve) => {
        enteredRace = resolve;
      });
      nextTokenPayload = () => ({
        access_token: 'ghu_stale_race',
        token_type: 'bearer',
        expires_in: 3600,
      });
      onTokenRequest = async () => {
        enteredRace();
        await raceHold;
      };
      try {
        const stalePromise = stackA.githubTokens
          .forConnection(userRace, oldRace.id, {
            accessToken: 'ghu_old_race',
            refreshToken: 'ghr_old_race',
          })
          .getAccessToken({ signal: AbortSignal.timeout(5_000) });

        await withTimeout(enteredRacePromise, 5_000, 'P2-01 GitHub stale refresh entering HTTP');

        const newCredential = await stackB.credRepo.saveCredentials(
          'github',
          encryptCredentials(
            {
              accessToken: 'ghu_reconnected_fresh',
              refreshToken: 'ghr_reconnected_fresh',
              tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
              githubUserId: '6103',
              login: 'p201-race',
              connectedAt: new Date().toISOString(),
            },
            ENCRYPTION_KEY,
          ),
          userRace,
        );

        releaseRace();
        await expect(stalePromise).rejects.toMatchObject({ category: 'AUTH_ERROR' });
        expect(refreshCalls).toBe(1);

        const after = await stackB.credRepo.getPersonalConnectionStatus('github', userRace);
        expect(after?.id).toBe(newCredential.id);
        expect(after?.status).toBe('active');
        const decAfter = decryptCredentials(after!.config, ENCRYPTION_KEY);
        expect(decAfter.accessToken).toBe('ghu_reconnected_fresh');
        expect(decAfter.refreshToken).toBe('ghr_reconnected_fresh');
      } finally {
        onTokenRequest = undefined;
        releaseRace();
      }

      // 4. Valid rotation with replacement refresh_token still commits cleanly
      refreshCalls = 0;
      const userOk = await createSyntheticUser(ctx.pool, 'P2-01 GitHub Valid', 'p201ok');
      const savedOk = await stackA.credRepo.saveCredentials(
        'github',
        encryptCredentials(
          {
            accessToken: 'ghu_old_ok',
            refreshToken: 'ghr_old_ok',
            githubUserId: '6104',
            login: 'p201-ok',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userOk,
      );
      nextTokenPayload = () => ({
        access_token: 'ghu_rotated_ok',
        refresh_token: 'ghr_rotated_ok',
        token_type: 'bearer',
        expires_in: 3600,
      });
      const okToken = await stackA.githubTokens
        .forConnection(userOk, savedOk.id, {
          accessToken: 'ghu_old_ok',
          refreshToken: 'ghr_old_ok',
        })
        .getAccessToken({ signal: AbortSignal.timeout(5_000) });
      expect(okToken).toBe('ghu_rotated_ok');
      expect(refreshCalls).toBe(1);
      const okRow = await stackA.credRepo.getPersonalConnectionStatus('github', userOk);
      expect(okRow?.status).toBe('active');
      expect(decryptCredentials(okRow!.config, ENCRYPTION_KEY).refreshToken).toBe('ghr_rotated_ok');

      // 5. Access-only gho_ grant triggers 0 refreshes
      refreshCalls = 0;
      const userGho = await createSyntheticUser(ctx.pool, 'P2-01 GitHub GHO', 'p201gho');
      const savedGho = await stackA.credRepo.saveCredentials(
        'github',
        encryptCredentials(
          {
            accessToken: 'gho_permanent_p201',
            githubUserId: '6105',
            login: 'p201-gho',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userGho,
      );
      const ghoToken = await stackA.githubTokens
        .forConnection(userGho, savedGho.id, { accessToken: 'gho_permanent_p201' })
        .getAccessToken({ signal: AbortSignal.timeout(5_000) });
      expect(ghoToken).toBe('gho_permanent_p201');
      expect(refreshCalls).toBe(0);
    });
  },
);

describe.skipIf(!process.env.DATABASE_URL)(
  'Phase 5.4b E2: native Trello OAuth & grant lifecycle (PG16)',
  () => {
    let ctx: IsolatedTestContext;
    let poolA: pg.Pool;
    let poolB: pg.Pool;
    let providerServer: ReturnType<typeof createServer>;
    let providerOrigin: string;
    let httpClient: SafeHttpClient;

    let tokenExchanges: Array<{ body: string; contentType: string; path: string }>;
    let refreshCalls: number;
    let apiAuthHeaders: string[];
    let nextTokenStatus: () => number;
    let nextTokenPayload: () => Record<string, unknown>;
    let nextMemberStatus: () => number;
    let nextMemberPayload: () => { id: string; username: string };
    let onTokenRequest: ((req: IncomingMessage, body: string) => Promise<void> | void) | undefined;

    beforeAll(async () => {
      ctx = await createIsolatedTestSchema({ maxConnections: 8 });
      await ctx.runAllMigrations();
      poolA = ctx.createWorkerPool({ max: 4, applicationName: 'e2-trello-worker-a' });
      poolB = ctx.createWorkerPool({ max: 4, applicationName: 'e2-trello-worker-b' });
      httpClient = new SafeHttpClient({ policy: NATIVE_LOOPBACK_POLICY });

      tokenExchanges = [];
      refreshCalls = 0;
      apiAuthHeaders = [];
      nextTokenStatus = () => 200;
      nextTokenPayload = () => ({
        access_token: 'tr_new_access_token',
        refresh_token: 'tr_new_refresh_token',
        expires_in: 3600,
        token_type: 'Bearer',
      });
      nextMemberStatus = () => 200;
      nextMemberPayload = () => ({ id: 'mem-trello-1', username: 'trello-pilot' });

      providerServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString('utf8');
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');

        if ((url.pathname === '/oauth/token' || url.pathname === '/form/token') && req.method === 'POST') {
          tokenExchanges.push({
            body,
            contentType: String(req.headers['content-type'] ?? ''),
            path: url.pathname,
          });
          const isRefresh = body.includes('refresh_token');
          if (isRefresh) refreshCalls += 1;
          if (onTokenRequest) await onTokenRequest(req, body);
          res.writeHead(nextTokenStatus(), { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(nextTokenPayload()));
          return;
        }
        if (url.pathname === '/members/me' && req.method === 'GET') {
          apiAuthHeaders.push(String(req.headers.authorization ?? ''));
          const status = nextMemberStatus();
          if (status >= 300 && status < 400) {
            res.writeHead(status, { Location: `${providerOrigin}/members/redirected` });
            res.end();
            return;
          }
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(nextMemberPayload()));
          return;
        }
        if (url.pathname === '/members/me/boards' && req.method === 'GET') {
          apiAuthHeaders.push(String(req.headers.authorization ?? ''));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify([
              { id: 'board-1', name: 'Sprint Board', idOrganization: 'org-1', closed: false, member: true },
            ]),
          );
          return;
        }
        if (url.pathname === '/boards/board-1/cards' && req.method === 'GET') {
          apiAuthHeaders.push(String(req.headers.authorization ?? ''));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([{ id: 'card-1', name: 'Task 1', idList: 'list-1', closed: false }]));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => providerServer.listen(0, '127.0.0.1', resolve));
      providerOrigin = `http://127.0.0.1:${(providerServer.address() as AddressInfo).port}`;
    });

    afterEach(() => {
      tokenExchanges = [];
      refreshCalls = 0;
      apiAuthHeaders = [];
      onTokenRequest = undefined;
      nextTokenStatus = () => 200;
      nextTokenPayload = () => ({
        access_token: 'tr_new_access_token',
        refresh_token: 'tr_new_refresh_token',
        expires_in: 3600,
        token_type: 'Bearer',
      });
      nextMemberStatus = () => 200;
      nextMemberPayload = () => ({ id: 'mem-trello-1', username: 'trello-pilot' });
    });

    afterAll(async () => {
      await httpClient?.close().catch(() => {});
      providerServer?.closeAllConnections?.();
      await new Promise<void>((resolve) => providerServer?.close(() => resolve()) ?? resolve());
      await ctx?.cleanup();
    });

    function buildTrelloStack(pool: pg.Pool, overrideConfig?: Partial<TrelloOAuthDeps['oauth']>) {
      const oauth = {
        clientId: 'tr-native-client',
        clientSecret: 'tr-native-secret',
        redirectUri: `${APP_BASE_URL}/connections/trello/callback`,
        authorizationUrl: `${providerOrigin}/authorize`,
        tokenUrl: `${providerOrigin}/oauth/token`,
        apiBaseUrl: providerOrigin,
        ...overrideConfig,
      };
      const credRepo = new CredentialRepo(pool, ENCRYPTION_KEY);
      const stateRepo = new PluginOAuthStateRepo(pool);
      const legacyStates = new GoogleAuthRepo(pool);
      const sessionRepo = new SessionRepo(pool);
      const workspaceRepo = new WorkspaceRepo(pool);
      const teamRepo = new TrelloTeamRepo(pool);
      const oauthEngine = new PluginOAuthEngine({
        stateRepo,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: NATIVE_LOOPBACK_POLICY,
      });
      const leaseTokenManager = new LeaseTokenManager({
        credentialRepo: credRepo,
        httpClient,
        addressPolicy: NATIVE_LOOPBACK_POLICY,
        nativeOAuthConfig: async ({ service }) => {
          if (service === 'trello') {
            return {
              tokenUrl: oauth.tokenUrl,
              clientId: oauth.clientId,
              clientSecret: oauth.clientSecret,
              tokenEndpointAuthMethod: 'client_secret_post',
              tokenRequestEncoding: 'json',
              rotatingRefreshTokens: true,
              requireReplacementRefreshToken: true,
            };
          }
          if (service === 'github') {
            return {
              tokenUrl: `${providerOrigin}/form/token`,
              clientId: 'gh-form-client',
              clientSecret: 'gh-form-secret',
              tokenEndpointAuthMethod: 'client_secret_post',
              rotatingRefreshTokens: true,
              requireReplacementRefreshToken: true,
            };
          }
          return null;
        },
      });
      const trelloOAuthClient = new TrelloOAuthClient(oauth);
      const trelloTokens = new TrelloTokenManager({
        client: trelloOAuthClient,
        credentials: credRepo,
        leaseTokenManager,
      });
      const trelloOAuthHandler = createTrelloOAuthHandler({
        oauth,
        credentialRepo: credRepo,
        workspaceRepo,
        encryptionKey: ENCRYPTION_KEY,
        trelloTokens,
        httpClient,
        addressPolicy: NATIVE_LOOPBACK_POLICY,
      });
      const pluginRegistry = createPluginRegistry({
        nativePluginDeps: {
          trello: {
            credentialRepo: credRepo,
            encryptionKey: ENCRYPTION_KEY,
            trelloTeamRepo: teamRepo,
            trelloTokens,
            oauth,
            trelloApiBaseUrl: providerOrigin,
          },
        },
      });
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo,
        states: legacyStates,
        credentialRepo: credRepo,
        workspaceRepo,
        encryptionKey: ENCRYPTION_KEY,
        pluginRegistry,
        trello: {
          oauth,
          teamRepo,
          tokens: trelloTokens,
        },
        externalConnectors: {
          enabled: false,
          oauthEnabled: false,
          oauthEngine,
          nativeOAuthHandlers: new Map([['trello', trelloOAuthHandler]]),
          addressPolicy: NATIVE_LOOPBACK_POLICY,
        },
      });
      const issuerKey = computeDedicatedIssuerKey({
        expectedIssuer: new URL(oauth.authorizationUrl).origin,
        authorizationOrigin: new URL(oauth.authorizationUrl).origin,
        tokenOrigin: new URL(oauth.tokenUrl).origin,
        clientId: oauth.clientId,
      });
      return {
        app,
        credRepo,
        stateRepo,
        legacyStates,
        sessionRepo,
        workspaceRepo,
        teamRepo,
        oauthEngine,
        leaseTokenManager,
        trelloOAuthClient,
        trelloTokens,
        oauth,
        issuerKey,
      };
    }

    it('native Trello callback once and only for original session using JSON encoding with external flags off', async () => {
      const stack = buildTrelloStack(poolA);
      const userA = await createSyntheticUser(ctx.pool, 'Trello A', 'tra');
      const userB = await createSyntheticUser(ctx.pool, 'Trello B', 'trb');
      const sessA1 = await createSession(ctx.pool, userA);
      const sessA2 = await createSession(ctx.pool, userA);
      const sessB = await createSession(ctx.pool, userB);
      const ws1 = await createWorkspace(ctx.pool, userA, 'Trello Org 1');

      const start1 = await request(stack.app)
        .post('/api/connections/native/trello/oauth/start')
        .set('Authorization', `Bearer ${sessA1.token}`)
        .set('X-Workspace-Id', ws1)
        .send({ returnTo: '/settings#trello' });
      expect(start1.status).toBe(200);
      expect(start1.body.issuerVerificationMode).toBe('dedicated_redirect_uri');
      expect(start1.body.redirectUri).toBe(
        `${APP_BASE_URL}/connections/native/trello/${stack.issuerKey}/callback`,
      );
      expect(start1.body.hosts).toEqual({
        authorizeHost: new URL(stack.oauth.authorizationUrl).host.toLowerCase(),
        tokenHost: new URL(stack.oauth.tokenUrl).host.toLowerCase(),
        apiHost: new URL(stack.oauth.apiBaseUrl).host.toLowerCase(),
      });
      const authUrl1 = new URL(start1.body.authorizationUrl);
      expect(authUrl1.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authUrl1.searchParams.get('prompt')).toBe('consent');
      expect(start1.body.authorizationUrl).not.toContain(stack.oauth.clientSecret);
      const state1 = authUrl1.searchParams.get('state')!;
      const cookie1 = firstSetCookie(start1);

      const start2 = await request(stack.app)
        .post('/api/connections/native/trello/oauth/start')
        .set('Authorization', `Bearer ${sessA2.token}`)
        .send({});
      expect(start2.status).toBe(200);
      const cookie2 = firstSetCookie(start2);

      const callbackPath = `/api/connections/native/trello/${stack.issuerKey}/callback`;
      const beforeExchanges = tokenExchanges.length;

      // Wrong cookie / user / session / issuerKey / iss
      expect(
        (
          await request(stack.app)
            .post(callbackPath)
            .set('Authorization', `Bearer ${sessA1.token}`)
            .set('Cookie', cookie2)
            .send({ code: 'c1', state: state1 })
        ).status,
      ).toBe(400);
      expect(
        (
          await request(stack.app)
            .post(callbackPath)
            .set('Authorization', `Bearer ${sessB.token}`)
            .set('Cookie', cookie1)
            .send({ code: 'c1', state: state1 })
        ).status,
      ).toBe(400);
      expect(
        (
          await request(stack.app)
            .post(callbackPath)
            .set('Authorization', `Bearer ${sessA2.token}`)
            .set('Cookie', cookie1)
            .send({ code: 'c1', state: state1 })
        ).status,
      ).toBe(400);
      expect(
        (
          await request(stack.app)
            .post('/api/connections/native/trello/0000000000000000/callback')
            .set('Authorization', `Bearer ${sessA1.token}`)
            .set('Cookie', cookie1)
            .send({ code: 'c1', state: state1 })
        ).status,
      ).toBe(400);
      expect(
        (
          await request(stack.app)
            .post(callbackPath)
            .set('Authorization', `Bearer ${sessA1.token}`)
            .set('Cookie', cookie1)
            .send({ code: 'c1', state: state1, iss: 'https://evil.example.test' })
        ).status,
      ).toBe(400);
      expect(tokenExchanges.length).toBe(beforeExchanges);

      // Start fresh state (previous wrong issuer/iss probes intentionally burned state1)
      const startOk = await request(stack.app)
        .post('/api/connections/native/trello/oauth/start')
        .set('Authorization', `Bearer ${sessA1.token}`)
        .set('X-Workspace-Id', ws1)
        .send({ returnTo: '/settings#trello' });
      expect(startOk.status).toBe(200);
      const stateOk = new URL(startOk.body.authorizationUrl).searchParams.get('state')!;
      const cookieOk = firstSetCookie(startOk);

      // Valid exchange uses application/json
      const validRes = await request(stack.app)
        .post(callbackPath)
        .set('Authorization', `Bearer ${sessA1.token}`)
        .set('Cookie', cookieOk)
        .send({ code: 'tr-code-ok', state: stateOk });
      expect(validRes.status).toBe(200);
      expect(validRes.body.username).toBe('trello-pilot');
      expect(validRes.body.returnTo).toBe('/settings#trello');
      expect(tokenExchanges).toHaveLength(1);
      expect(tokenExchanges[0]!.contentType).toContain('application/json');
      expect(JSON.parse(tokenExchanges[0]!.body)).toMatchObject({
        grant_type: 'authorization_code',
        client_id: stack.oauth.clientId,
        code: 'tr-code-ok',
      });

      const saved = await stack.credRepo.getPersonalCredentials('trello', userA);
      expect(saved).toBeTruthy();
      const dec = decryptCredentials(saved!.config, ENCRYPTION_KEY);
      expect(dec).toMatchObject({
        accessToken: 'tr_new_access_token',
        refreshToken: 'tr_new_refresh_token',
        memberId: 'mem-trello-1',
        username: 'trello-pilot',
      });
      expect(dec.tokenExpiresAt).toBeTruthy();
      expect(typeof dec.accessTokenExpiresAt).toBe('number');

      // Replay rejected with 0 extra exchanges
      expect(
        (
          await request(stack.app)
            .post(callbackPath)
            .set('Authorization', `Bearer ${sessA1.token}`)
            .set('Cookie', cookieOk)
            .send({ code: 'tr-code-ok', state: stateOk })
        ).status,
      ).toBe(400);
      expect(tokenExchanges).toHaveLength(1);

      // Legacy state rejected by native callback
      const legacyStart = await request(stack.app)
        .post('/api/connections/trello/start')
        .set('Authorization', `Bearer ${sessA2.token}`)
        .send({});
      expect(legacyStart.status).toBe(200);
      const legacyState = new URL(legacyStart.body.url).searchParams.get('state')!;
      const legacyCookie = firstSetCookie(legacyStart);
      expect(
        (
          await request(stack.app)
            .post(callbackPath)
            .set('Authorization', `Bearer ${sessA2.token}`)
            .set('Cookie', legacyCookie)
            .send({ code: 'tr-leg', state: legacyState })
        ).status,
      ).toBe(400);

      // Config change between start and callback rejected before exchange
      const changedStack = buildTrelloStack(poolB, { clientId: 'tr-other-client' });
      const changedStart = await request(changedStack.app)
        .post('/api/connections/native/trello/oauth/start')
        .set('Authorization', `Bearer ${sessA1.token}`)
        .send({});
      const changedState = new URL(changedStart.body.authorizationUrl).searchParams.get('state')!;
      const changedCookie = firstSetCookie(changedStart);
      const cfgMismatchRes = await request(stack.app)
        .post(callbackPath)
        .set('Authorization', `Bearer ${sessA1.token}`)
        .set('Cookie', changedCookie)
        .send({ code: 'tr-cfg', state: changedState });
      expect([400, 409]).toContain(cfgMismatchRes.status);
      expect(tokenExchanges).toHaveLength(1);
    });

    it('refresh-only legacy Trello grant shares one JSON lease across scope picker, adapter, and runner without advisory locks', async () => {
      const stackA = buildTrelloStack(poolA);
      const stackB = buildTrelloStack(poolB);
      const userId = await createSyntheticUser(ctx.pool, 'Legacy Trello', 'trlegacy');
      const connectedAt = '2026-11-01T00:00:00.000Z';
      const saved = await stackA.credRepo.saveCredentials(
        'trello',
        encryptCredentials(
          {
            refreshToken: 'legacy_rt_only',
            memberId: 'mem-legacy-1',
            username: 'trello-legacy',
            connectedAt,
          },
          ENCRYPTION_KEY,
        ),
        userId,
      );
      await stackA.teamRepo.replace({
        scopeId: `personal:${userId}`,
        chosenBy: userId,
        workspaceId: 'org-1',
        workspaceName: 'Trello Org',
        boards: [{ boardId: 'board-1', boardName: 'Sprint Board' }],
      });

      let oldLockCalls = 0;
      const patchPoolQuery = (pool: pg.Pool) => {
        const rawQuery = (pool as any).query;
        const origQuery = pool.query.bind(pool) as (...args: unknown[]) => unknown;
        const rawConnect = (pool as any).connect;
        const origConnect = pool.connect.bind(pool) as (...args: unknown[]) => Promise<any>;
        const checkSql = (first: unknown) => {
          const sql = typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text ?? '';
          if (/pg_advisory_lock/i.test(sql)) oldLockCalls += 1;
        };
        (pool as any).query = function patchedQuery(...args: unknown[]) {
          checkSql(args[0]);
          return origQuery(...args);
        };
        (pool as any).connect = async function patchedConnect(...args: unknown[]) {
          const client = await origConnect(...args);
          if (client && typeof client.query === 'function' && !(client as any).__advisoryPatched) {
            const clientOrigQuery = client.query.bind(client) as (...cArgs: unknown[]) => unknown;
            (client as any).__advisoryPatched = true;
            client.query = function patchedClientQuery(...cArgs: unknown[]) {
              checkSql(cArgs[0]);
              return clientOrigQuery(...cArgs);
            };
          }
          return client;
        };
        return () => {
          (pool as any).query = rawQuery;
          (pool as any).connect = rawConnect;
        };
      };
      const restorePoolA = patchPoolQuery(poolA);
      const restorePoolB = patchPoolQuery(poolB);

      const inRefresh = createDeferred();
      const allowFinish = createDeferred();
      let freePoolQueries = 0;
      onTokenRequest = async () => {
        inRefresh.resolve();
        await withTimeout(allowFinish.promise, 5000, 'allowFinish');
      };

      const lookup = createTrelloConnectionLookup({
        credentialRepo: stackA.credRepo,
        teamRepo: stackA.teamRepo,
        encryptionKey: ENCRYPTION_KEY,
        tokens: stackA.trelloTokens,
        client: stackA.trelloOAuthClient,
      });
      const trelloDelegate = createTrelloServiceAdapterDelegate({
        credentialRepo: stackB.credRepo,
        encryptionKey: ENCRYPTION_KEY,
        trelloTeamRepo: stackB.teamRepo,
        trelloTokens: stackB.trelloTokens,
        trelloOAuthClient: stackB.trelloOAuthClient,
        trelloApiBaseUrl: providerOrigin,
      });

      try {
        const scopePickerPromise = lookup(userId, `personal:${userId}`);
        const adapterPromise = trelloDelegate
          .getAdapter({
            userId,
            workspaceMode: 'personal',
            phase: 'planning',
            signal: AbortSignal.timeout(5000),
          })
          .then((adapter: any) =>
            adapter.execute(
              'trello.search_cards',
              { boardId: 'board-1', query: '' },
              { signal: AbortSignal.timeout(5000) },
            ),
          );
        const runnerPromise = stackB.trelloTokens
          .forConnection(userId, saved.id, 'legacy_rt_only')
          .getAccessToken({ signal: AbortSignal.timeout(5000) });

        await withTimeout(inRefresh.promise, 5000, 'inRefresh');

        // Confirm zero advisory locks held by our test pools AND a separate pool connection executes immediately.
        const advisoryRes = await ctx.pool.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM pg_locks l
           JOIN pg_stat_activity a ON a.pid = l.pid
           WHERE l.locktype = 'advisory'
             AND a.application_name = ANY($1::text[])`,
          [['e2-trello-worker-a', 'e2-trello-worker-b']],
        );
        oldLockCalls += Number(advisoryRes.rows[0]?.count ?? '0');

        const ping = await ctx.pool.query<{ ok: number }>('SELECT 1 AS ok');
        if (ping.rows[0]?.ok === 1) freePoolQueries += 1;

        allowFinish.resolve();

        const [scopeRes, adapterRes, runnerToken] = await Promise.all([
          scopePickerPromise,
          adapterPromise,
          runnerPromise,
        ]);

        expect(scopeRes.status).toBe('connected');
        expect(adapterRes).toBeTruthy();
        expect(runnerToken).toBe('tr_new_access_token');
        expect(apiAuthHeaders.every((h) => h === 'Bearer tr_new_access_token')).toBe(true);
        expect([refreshCalls, oldLockCalls, freePoolQueries]).toEqual([1, 0, 1]);

        const afterRow = await stackA.credRepo.getPersonalCredentials('trello', userId);
        const afterDec = decryptCredentials(afterRow!.config, ENCRYPTION_KEY);
        expect(afterDec).toMatchObject({
          accessToken: 'tr_new_access_token',
          refreshToken: 'tr_new_refresh_token',
          memberId: 'mem-legacy-1',
          username: 'trello-legacy',
          connectedAt,
        });
        expect(afterDec.tokenExpiresAt).toBeTruthy();
        expect(typeof afterDec.accessTokenExpiresAt).toBe('number');
      } finally {
        restorePoolA();
        restorePoolB();
      }
    }, 15_000);

    it('sends JSON for Trello and form-urlencoded for non-JSON native services with no cross-encoding retry', async () => {
      const stack = buildTrelloStack(poolA);
      const userId = await createSyntheticUser(ctx.pool, 'Encoding Check', 'trenc');
      await stack.credRepo.saveCredentials(
        'trello',
        encryptCredentials(
          {
            refreshToken: 'rt-json',
            memberId: 'm1',
            username: 'u1',
            connectedAt: '2026-11-01T00:00:00.000Z',
          },
          ENCRYPTION_KEY,
        ),
        userId,
      );
      await stack.credRepo.saveCredentials(
        'github',
        encryptCredentials(
          {
            accessToken: 'ghu_old',
            refreshToken: 'rt-form',
            accessTokenExpiresAt: Date.now() - 1000,
            githubUserId: '1',
            login: 'u1',
            connectedAt: '2026-11-01T00:00:00.000Z',
          },
          ENCRYPTION_KEY,
        ),
        userId,
      );

      // Force server rejection on Trello refresh and verify NO cross-encoding retry happens.
      nextTokenStatus = () => 400;
      nextTokenPayload = () => ({ error: 'unsupported_media_type' });
      await expect(
        stack.leaseTokenManager.access({
          scope: { kind: 'native', service: 'trello', userId, workspaceId: null },
          signal: AbortSignal.timeout(5000),
          forceRefresh: true,
        }),
      ).rejects.toThrow();

      expect(tokenExchanges).toHaveLength(1);
      expect(tokenExchanges[0]!.path).toBe('/oauth/token');
      expect(tokenExchanges[0]!.contentType).toContain('application/json');

      // GitHub stays application/x-www-form-urlencoded.
      nextTokenStatus = () => 200;
      nextTokenPayload = () => ({
        access_token: 'ghu_fresh',
        refresh_token: 'ghr_fresh',
        expires_in: 3600,
      });
      await stack.leaseTokenManager.access({
        scope: { kind: 'native', service: 'github', userId, workspaceId: null },
        signal: AbortSignal.timeout(5000),
        forceRefresh: true,
      });
      expect(tokenExchanges).toHaveLength(2);
      expect(tokenExchanges[1]!.path).toBe('/form/token');
      expect(tokenExchanges[1]!.contentType).toContain('application/x-www-form-urlencoded');
    });

    it('late Trello grant cannot undo disconnect across first connect, consumed state, and in-flight refresh', async () => {
      const stackA = buildTrelloStack(poolA);
      const stackB = buildTrelloStack(poolB);
      const userId = await createSyntheticUser(ctx.pool, 'Trello Race', 'trrace');
      const sess = await createSession(ctx.pool, userId);
      const callbackPath = `/api/connections/native/trello/${stackA.issuerKey}/callback`;
      let staleCommits = 0;

      // Case 1: Disconnect before consume on first-ever connect
      const s1 = await request(stackA.app)
        .post('/api/connections/native/trello/oauth/start')
        .set('Authorization', `Bearer ${sess.token}`)
        .send({});
      const st1 = new URL(s1.body.authorizationUrl).searchParams.get('state')!;
      const ck1 = firstSetCookie(s1);
      expect(
        (await request(stackB.app).delete('/api/connections/trello').set('Authorization', `Bearer ${sess.token}`)).status,
      ).toBe(200);
      expect(
        [400, 409].includes(
          (
            await request(stackA.app)
              .post(callbackPath)
              .set('Authorization', `Bearer ${sess.token}`)
              .set('Cookie', ck1)
              .send({ code: 'tr-1', state: st1 })
          ).status,
        ),
      ).toBe(true);
      if (await stackA.credRepo.getPersonalCredentials('trello', userId)) staleCommits += 1;
      expect(tokenExchanges).toHaveLength(0);

      // Case 2: Disconnect while token exchange is in flight
      const s2 = await request(stackA.app)
        .post('/api/connections/native/trello/oauth/start')
        .set('Authorization', `Bearer ${sess.token}`)
        .send({});
      const st2 = new URL(s2.body.authorizationUrl).searchParams.get('state')!;
      const ck2 = firstSetCookie(s2);
      const inExchange = createDeferred();
      const allowFinish = createDeferred();
      onTokenRequest = async () => {
        inExchange.resolve();
        await withTimeout(allowFinish.promise, 5000, 'allowFinish');
      };
      const cb2Promise = new Promise<request.Response>((resolve, reject) => {
        request(stackA.app)
          .post(callbackPath)
          .set('Authorization', `Bearer ${sess.token}`)
          .set('Cookie', ck2)
          .send({ code: 'tr-2', state: st2 })
          .end((err, res) => (err ? reject(err) : resolve(res)));
      });
      await withTimeout(inExchange.promise, 5000, 'inExchange');
      expect(
        (await request(stackB.app).delete('/api/connections/trello').set('Authorization', `Bearer ${sess.token}`)).status,
      ).toBe(200);
      allowFinish.resolve();
      const cb2 = await cb2Promise;
      expect(cb2.status).toBe(409);
      expect(cb2.body.code).toBe('OAUTH_GRANT_SUPERSEDED');
      if (await stackA.credRepo.getPersonalCredentials('trello', userId)) staleCommits += 1;

      // Case 3: In-flight refresh cannot overwrite reconnect B or undo disconnect
      onTokenRequest = undefined;
      const savedA = await stackA.credRepo.saveCredentials(
        'trello',
        encryptCredentials(
          {
            refreshToken: 'tr_rt_a',
            memberId: 'mA',
            username: 'acct-a',
            connectedAt: '2026-11-01T00:00:00.000Z',
          },
          ENCRYPTION_KEY,
        ),
        userId,
      );
      refreshCalls = 0;
      const inRefresh = createDeferred();
      const allowRefresh = createDeferred();
      onTokenRequest = async () => {
        inRefresh.resolve();
        await withTimeout(allowRefresh.promise, 5000, 'allowRefresh');
      };
      const refreshPromise = stackA.trelloTokens
        .forConnection(userId, savedA.id, 'tr_rt_a')
        .getAccessToken({ signal: AbortSignal.timeout(5000) })
        .then(
          () => 'ok',
          () => 'err',
        );
      await withTimeout(inRefresh.promise, 5000, 'inRefresh');
      await stackB.credRepo.saveCredentials(
        'trello',
        encryptCredentials(
          {
            refreshToken: 'tr_rt_b',
            memberId: 'mB',
            username: 'acct-b',
            connectedAt: '2026-11-02T00:00:00.000Z',
          },
          ENCRYPTION_KEY,
        ),
        userId,
      );
      expect(
        (await request(stackB.app).delete('/api/connections/trello').set('Authorization', `Bearer ${sess.token}`)).status,
      ).toBe(200);
      allowRefresh.resolve();
      expect(await refreshPromise).toBe('err');
      if (await stackA.credRepo.getPersonalCredentials('trello', userId)) staleCommits += 1;

      const activeLeasesRes = await ctx.pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM credential_refresh_leases WHERE refresh_state = 'refreshing'`,
      );
      expect([refreshCalls, staleCommits, Number(activeLeasesRes.rows[0]?.count ?? '0')]).toEqual([1, 0, 0]);
    }, 15_000);

    it('routes native OAuth userinfo through SafeHttpClient and maps provider errors to 401/502 (never 500)', async () => {
      const stack = buildTrelloStack(poolA);
      const userId = await createSyntheticUser(ctx.pool, 'SafeHttp UserInfo', 'safeui');
      const sess = await createSession(ctx.pool, userId);
      const callbackPath = `/api/connections/native/trello/${stack.issuerKey}/callback`;
      const reqSpy = vi.spyOn(httpClient, 'request');

      try {
        const s1 = await request(stack.app)
          .post('/api/connections/native/trello/oauth/start')
          .set('Authorization', `Bearer ${sess.token}`)
          .send({});
        expect(s1.status).toBe(200);
        const st1 = new URL(s1.body.authorizationUrl).searchParams.get('state')!;
        const ck1 = firstSetCookie(s1);
        const cb1 = await request(stack.app)
          .post(callbackPath)
          .set('Authorization', `Bearer ${sess.token}`)
          .set('Cookie', ck1)
          .send({ code: 'ok-safe-http', state: st1 });
        expect(cb1.status).toBe(200);
        const requestedPaths = reqSpy.mock.calls.map(([u]) => u.pathname);
        expect(requestedPaths).toContain('/oauth/token');
        expect(requestedPaths).toContain('/members/me');

        nextMemberStatus = () => 503;
        const s2 = await request(stack.app)
          .post('/api/connections/native/trello/oauth/start')
          .set('Authorization', `Bearer ${sess.token}`)
          .send({});
        const st2 = new URL(s2.body.authorizationUrl).searchParams.get('state')!;
        const ck2 = firstSetCookie(s2);
        const cb2 = await request(stack.app)
          .post(callbackPath)
          .set('Authorization', `Bearer ${sess.token}`)
          .set('Cookie', ck2)
          .send({ code: 'err-503', state: st2 });
        expect(cb2.status).toBe(502);
        expect(cb2.body.code).toBe('OAUTH_USERINFO_FAILED');

        nextMemberStatus = () => 401;
        const s3 = await request(stack.app)
          .post('/api/connections/native/trello/oauth/start')
          .set('Authorization', `Bearer ${sess.token}`)
          .send({});
        const st3 = new URL(s3.body.authorizationUrl).searchParams.get('state')!;
        const ck3 = firstSetCookie(s3);
        const cb3 = await request(stack.app)
          .post(callbackPath)
          .set('Authorization', `Bearer ${sess.token}`)
          .set('Cookie', ck3)
          .send({ code: 'err-401', state: st3 });
        expect(cb3.status).toBe(401);
        expect(cb3.body.code).toBe('OAUTH_PROVIDER_REJECTED');

        nextMemberStatus = () => 302;
        const s4 = await request(stack.app)
          .post('/api/connections/native/trello/oauth/start')
          .set('Authorization', `Bearer ${sess.token}`)
          .send({});
        const st4 = new URL(s4.body.authorizationUrl).searchParams.get('state')!;
        const ck4 = firstSetCookie(s4);
        const cb4 = await request(stack.app)
          .post(callbackPath)
          .set('Authorization', `Bearer ${sess.token}`)
          .set('Cookie', ck4)
          .send({ code: 'err-302', state: st4 });
        expect(cb4.status).toBe(403);
        expect(cb4.body.code).toBe('EGRESS_BLOCKED');

        nextMemberStatus = () => 403;
        const s5 = await request(stack.app)
          .post('/api/connections/native/trello/oauth/start')
          .set('Authorization', `Bearer ${sess.token}`)
          .send({});
        const st5 = new URL(s5.body.authorizationUrl).searchParams.get('state')!;
        const ck5 = firstSetCookie(s5);
        const cb5 = await request(stack.app)
          .post(callbackPath)
          .set('Authorization', `Bearer ${sess.token}`)
          .set('Cookie', ck5)
          .send({ code: 'err-403', state: st5 });
        expect(cb5.status).toBe(403);
        expect(cb5.body.code).toBe('OAUTH_PROVIDER_REJECTED');
      } finally {
        reqSpy.mockRestore();
      }
    });

    it('F4: missing 0045 cannot resurrect a disconnected grant (blocks start, pre-exchange callback, and post-exchange-pre-commit callback with 503)', async () => {
      const stack = buildTrelloStack(poolA);
      const userId = await createSyntheticUser(ctx.pool, 'Missing 0045 Trello', 'f4tr');
      const sess = await createSession(ctx.pool, userId);
      const callbackPath = `/api/connections/native/trello/${stack.issuerKey}/callback`;
      const credRepo = new CredentialRepo(poolA, ENCRYPTION_KEY);

      // 1. Issue two states while 0045 exists (for pre-exchange and post-exchange-pre-commit checks)
      const sPre = await request(stack.app)
        .post('/api/connections/native/trello/oauth/start')
        .set('Authorization', `Bearer ${sess.token}`)
        .send({});
      expect(sPre.status).toBe(200);
      const stPre = new URL(sPre.body.authorizationUrl).searchParams.get('state')!;
      const ckPre = firstSetCookie(sPre);

      const sMid = await request(stack.app)
        .post('/api/connections/native/trello/oauth/start')
        .set('Authorization', `Bearer ${sess.token}`)
        .send({});
      expect(sMid.status).toBe(200);
      const stMid = new URL(sMid.body.authorizationUrl).searchParams.get('state')!;
      const ckMid = firstSetCookie(sMid);

      let renamed = false;
      const hideEpochTable = async () => {
        if (!renamed) {
          await ctx.pool.query('ALTER TABLE native_grant_epochs RENAME TO native_grant_epochs_f4_hidden');
          renamed = true;
        }
      };
      const restoreEpochTable = async () => {
        if (renamed) {
          await ctx.pool.query('ALTER TABLE native_grant_epochs_f4_hidden RENAME TO native_grant_epochs');
          renamed = false;
        }
      };

      try {
        // Case A: Table missing before start & before pre-exchange callback -> 503, 0 token exchanges, 0 saved grants
        await hideEpochTable();
        const startBlocked = await request(stack.app)
          .post('/api/connections/native/trello/oauth/start')
          .set('Authorization', `Bearer ${sess.token}`)
          .send({});
        expect(startBlocked.status).toBe(503);
        expect(startBlocked.body.code).toBe('NATIVE_GRANT_SCHEMA_UNAVAILABLE');
        expect(tokenExchanges).toHaveLength(0);

        const cbPreBlocked = await request(stack.app)
          .post(callbackPath)
          .set('Authorization', `Bearer ${sess.token}`)
          .set('Cookie', ckPre)
          .send({ code: 'f4-pre-exchange', state: stPre });
        expect(cbPreBlocked.status).toBe(503);
        expect(cbPreBlocked.body.code).toBe('NATIVE_GRANT_SCHEMA_UNAVAILABLE');
        expect(tokenExchanges).toHaveLength(0);
        expect(await credRepo.getPersonalConnectionStatus('trello', userId)).toBeNull();

        // Case B: Table disappears AFTER token exchange, BEFORE commit -> 503, grant NOT saved
        await restoreEpochTable();
        onTokenRequest = async () => {
          await hideEpochTable();
        };
        const cbMidBlocked = await request(stack.app)
          .post(callbackPath)
          .set('Authorization', `Bearer ${sess.token}`)
          .set('Cookie', ckMid)
          .send({ code: 'f4-post-exchange', state: stMid });
        expect(cbMidBlocked.status).toBe(503);
        expect(cbMidBlocked.body.code).toBe('NATIVE_GRANT_SCHEMA_UNAVAILABLE');
        expect(await credRepo.getPersonalConnectionStatus('trello', userId)).toBeNull();
      } finally {
        onTokenRequest = undefined;
        await restoreEpochTable();
      }
    });

    it('F6: Trello missing replacement invalidates only the leased grant (omitted, blank, reconnect race, and valid rotation)', async () => {
      const stackA = buildTrelloStack(poolA);
      const stackB = buildTrelloStack(poolB);

      // 1. Omitted refresh_token in 200 JSON response -> 1 token exchange, reconnect_required, no uncommitted accessToken
      const userMissing = await createSyntheticUser(ctx.pool, 'F6 Missing RT', 'f6miss');
      const savedMissing = await stackA.credRepo.saveCredentials(
        'trello',
        encryptCredentials(
          {
            refreshToken: 'tr_old_rt_missing',
            memberId: 'mem-f6-1',
            username: 'f6-miss',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userMissing,
      );
      nextTokenPayload = () => ({
        access_token: 'tr_uncommitted_at_missing',
        expires_in: 3600,
        token_type: 'Bearer',
      });
      await expect(
        stackA.trelloTokens
          .forConnection(userMissing, savedMissing.id, 'tr_old_rt_missing')
          .getAccessToken({ signal: AbortSignal.timeout(5_000) }),
      ).rejects.toMatchObject({ category: 'AUTH_ERROR' });

      // Second call from worker B must NOT replay the old refresh token
      await expect(
        stackB.trelloTokens
          .forConnection(userMissing, savedMissing.id, 'tr_old_rt_missing')
          .getAccessToken({ signal: AbortSignal.timeout(5_000) }),
      ).rejects.toMatchObject({ category: 'AUTH_ERROR' });

      expect(tokenExchanges).toHaveLength(1);
      const rowMissing = await stackA.credRepo.getPersonalConnectionStatus('trello', userMissing);
      expect(rowMissing?.status).toBe('reconnect_required');
      const decMissing = decryptCredentials(rowMissing!.config, ENCRYPTION_KEY);
      expect(decMissing.accessToken).not.toBe('tr_uncommitted_at_missing');

      // 2. Whitespace-only refresh_token in 200 JSON response -> also rejected & invalidated
      tokenExchanges = [];
      const userBlank = await createSyntheticUser(ctx.pool, 'F6 Blank RT', 'f6blank');
      const savedBlank = await stackA.credRepo.saveCredentials(
        'trello',
        encryptCredentials(
          {
            refreshToken: 'tr_old_rt_blank',
            memberId: 'mem-f6-2',
            username: 'f6-blank',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userBlank,
      );
      nextTokenPayload = () => ({
        access_token: 'tr_uncommitted_at_blank',
        refresh_token: '   ',
        expires_in: 3600,
        token_type: 'Bearer',
      });
      await expect(
        stackA.trelloTokens
          .forConnection(userBlank, savedBlank.id, 'tr_old_rt_blank')
          .getAccessToken({ signal: AbortSignal.timeout(5_000) }),
      ).rejects.toMatchObject({ category: 'AUTH_ERROR' });
      expect(tokenExchanges).toHaveLength(1);
      const rowBlank = await stackA.credRepo.getPersonalConnectionStatus('trello', userBlank);
      expect(rowBlank?.status).toBe('reconnect_required');
      expect(decryptCredentials(rowBlank!.config, ENCRYPTION_KEY).accessToken).not.toBe(
        'tr_uncommitted_at_blank',
      );

      // 3. Reconnect while worker A is mid-HTTP -> worker A's incomplete response MUST NOT mark the new grant reconnect_required
      tokenExchanges = [];
      const userRace = await createSyntheticUser(ctx.pool, 'F6 Race Reconnect', 'f6race');
      const oldSaved = await stackA.credRepo.saveCredentials(
        'trello',
        encryptCredentials(
          {
            refreshToken: 'tr_old_rt_race',
            memberId: 'mem-f6-3',
            username: 'f6-race',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userRace,
      );
      let releaseRace!: () => void;
      const raceHold = new Promise<void>((resolve) => {
        releaseRace = resolve;
      });
      let enteredRace!: () => void;
      const enteredRacePromise = new Promise<void>((resolve) => {
        enteredRace = resolve;
      });
      nextTokenPayload = () => ({
        access_token: 'tr_stale_uncommitted_race',
        expires_in: 3600,
        token_type: 'Bearer',
      });
      onTokenRequest = async () => {
        enteredRace();
        await raceHold;
      };
      try {
        const stalePromise = stackA.trelloTokens
          .forConnection(userRace, oldSaved.id, 'tr_old_rt_race')
          .getAccessToken({ signal: AbortSignal.timeout(5_000) });

        await withTimeout(enteredRacePromise, 5_000, 'F6 stale refresh entering HTTP');

        // User reconnects with a brand-new grant while stale HTTP is in flight
        const reconnected = await stackB.credRepo.saveCredentials(
          'trello',
          encryptCredentials(
            {
              accessToken: 'tr_reconnected_at',
              refreshToken: 'tr_reconnected_rt',
              tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
              memberId: 'mem-f6-3',
              username: 'f6-race',
              connectedAt: new Date().toISOString(),
            },
            ENCRYPTION_KEY,
          ),
          userRace,
        );

        releaseRace();
        await expect(stalePromise).rejects.toMatchObject({ category: 'AUTH_ERROR' });

        const postRaceRow = await stackB.credRepo.getPersonalConnectionStatus('trello', userRace);
        expect(postRaceRow?.id).toBe(reconnected.id);
        expect(postRaceRow?.status).toBe('active');
        const decRace = decryptCredentials(postRaceRow!.config, ENCRYPTION_KEY);
        expect(decRace.accessToken).toBe('tr_reconnected_at');
        expect(decRace.refreshToken).toBe('tr_reconnected_rt');
      } finally {
        onTokenRequest = undefined;
        releaseRace();
      }

      // 4. Valid rotation with replacement refresh_token still commits cleanly
      tokenExchanges = [];
      const userValid = await createSyntheticUser(ctx.pool, 'F6 Valid Rotation', 'f6ok');
      const savedValid = await stackA.credRepo.saveCredentials(
        'trello',
        encryptCredentials(
          {
            refreshToken: 'tr_old_rt_ok',
            memberId: 'mem-f6-4',
            username: 'f6-ok',
            connectedAt: new Date().toISOString(),
          },
          ENCRYPTION_KEY,
        ),
        userValid,
      );
      nextTokenPayload = () => ({
        access_token: 'tr_new_at_ok',
        refresh_token: 'tr_new_rt_ok',
        expires_in: 3600,
        token_type: 'Bearer',
      });
      const validAccess = await stackA.trelloTokens
        .forConnection(userValid, savedValid.id, 'tr_old_rt_ok')
        .getAccessToken({ signal: AbortSignal.timeout(5_000) });
      expect(validAccess).toBe('tr_new_at_ok');
      const rowValid = await stackA.credRepo.getPersonalConnectionStatus('trello', userValid);
      expect(rowValid?.status).toBe('active');
      const decValid = decryptCredentials(rowValid!.config, ENCRYPTION_KEY);
      expect(decValid.accessToken).toBe('tr_new_at_ok');
      expect(decValid.refreshToken).toBe('tr_new_rt_ok');
    });
  },
);
