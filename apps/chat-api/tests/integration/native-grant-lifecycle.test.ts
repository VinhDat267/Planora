import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
import { CredentialRepo } from '../../src/db/repositories/credential-repo.js';
import { GitHubTeamRepo } from '../../src/db/repositories/github-team-repo.js';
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
import { GitHubOAuthClient } from '../../src/services/github/oauth-client.js';
import {
  createGitHubOAuthHandler,
  type GitHubOAuthDeps,
} from '../../src/services/plugins/native/github-oauth.js';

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
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(nextUserPayload()));
          return;
        }
        if (url.pathname === '/user/repos' && req.method === 'GET') {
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
        sessionRepo,
        workspaceRepo,
        stateRepo,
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
  },
);
