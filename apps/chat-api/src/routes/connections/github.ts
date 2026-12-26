import { Router, type Request, type Response } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { decryptCredentials, encryptCredentials } from '@wap/tool-adapters';
import { createAuthMiddleware, isAdmin, type AuthUser } from '../../auth/jwt.js';
import type { GitHubOAuthConfig } from '../../config/env.js';
import { NativeGrantSchemaError, type CredentialRepo } from '../../db/repositories/credential-repo.js';
import type { GoogleAuthRepo } from '../../db/repositories/google-auth-repo.js';
import type { SessionRepo } from '../../db/repositories/session-repo.js';
import {
  isValidGitHubRepoFullName,
  type GitHubTeamRepo,
  type GitHubTeamRepoItem,
} from '../../db/repositories/github-team-repo.js';
import { WorkspaceRepo } from '../../db/repositories/workspace-repo.js';
import { createWorkspaceContextMiddleware } from '../../middleware/workspace-context.js';
import {
  GitHubOAuthClient,
  GitHubOAuthError,
  type GitHubRepoSummary,
} from '../../services/github/oauth-client.js';
import { filterGitHubMemberRepos } from '../../services/github/repository-identity.js';
import type { GitHubTokenManager } from '../../services/github/token-manager.js';

const COOKIE = 'ati_github_browser';
const COOKIE_PATH = '/api/connections/github';
const random = () => randomBytes(32).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const valid = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

function binding(req: Request): string | undefined {
  return req.headers.cookie
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
}

const CONVERSATION_PATH = /^\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export interface GitHubConnectionsOptions {
  jwtSecret: string;
  cookiePath?: string;
  sessionRepo?: SessionRepo;
  states?: GoogleAuthRepo;
  credentialRepo?: CredentialRepo;
  teamRepo?: GitHubTeamRepo;
  oauth?: GitHubOAuthConfig;
  encryptionKey?: string;
  fetchFn?: typeof fetch;
  clock?: () => number;
  githubTimeoutMs?: number;
  onConnectionChanged?: (userId: string) => void;
  conversationOwner?: (conversationId: string) => Promise<string | null>;
  tokens?: Pick<GitHubTokenManager, 'forConnection'>;
  adminUserIds?: string[];
  workspaceRepo?: WorkspaceRepo;
}

function githubScopeId(req: Request): string | null {
  if (req.workspace?.mode === 'organization' && req.workspace.workspaceId) {
    return req.workspace.workspaceId;
  }
  if (req.workspace?.mode === 'personal' && (req as any).user?.id) {
    return `personal:${(req as any).user.id}`;
  }
  return null;
}

function canSelectRepos(req: Request, adminUserIds?: string[]): boolean {
  if (req.workspace?.mode === 'organization') {
    return req.workspace.role === 'admin';
  }
  if (req.workspace?.mode === 'personal') {
    return isAdmin((req as any).user, adminUserIds) || Boolean((req as any).user?.id);
  }
  return false;
}

export function isGitHubConnectAvailable(
  options: Pick<
    GitHubConnectionsOptions,
    'oauth' | 'states' | 'sessionRepo' | 'credentialRepo' | 'encryptionKey'
  >
): boolean {
  return Boolean(
    options.oauth &&
      options.oauth.clientId &&
      options.oauth.clientSecret &&
      options.oauth.redirectUri &&
      options.states &&
      options.sessionRepo &&
      options.credentialRepo &&
      options.encryptionKey
  );
}

export function createGitHubConnectionRoutes(options: GitHubConnectionsOptions): Router {
  const router = Router();
  const clock = options.clock ?? Date.now;
  const githubTimeoutMs = options.githubTimeoutMs ?? 10_000;
  const client = options.oauth ? new GitHubOAuthClient(options.oauth, options.fetchFn) : undefined;
  const auth = createAuthMiddleware(options.jwtSecret, { sessionRepo: options.sessionRepo, clock });
  const pool =
    (options.teamRepo as any)?.pool ??
    (options.credentialRepo as any)?.pool ??
    (options.sessionRepo as any)?.pool;
  const workspaceRepo = options.workspaceRepo ?? (pool ? new WorkspaceRepo(pool) : undefined);

  router.use((_req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body: any) =>
      json(
        res.statusCode === 401 && body && typeof body === 'object' && !body.code
          ? { ...body, code: 'INVALID_SESSION' }
          : body
      );
    next();
  });

  router.use(auth);
  router.use(createWorkspaceContextMiddleware(workspaceRepo));
  router.use((req, res, next) => {
    if (!isGitHubConnectAvailable(options)) {
      if (req.method === 'GET' && (req.path === '/' || req.path === '')) {
        res.json({ status: 'unconfigured', repos: [] });
        return;
      }
      res.status(503).json({ error: 'GitHub chưa được cấu hình trên máy chủ.' });
      return;
    }
    next();
  });

  router.use((req, res, next) => {
    if (!(req as any).user?.sid) {
      res.status(401).json({ error: 'Phiên đăng nhập không còn hợp lệ.', code: 'INVALID_SESSION' });
      return;
    }
    next();
  });

  const fail = (
    res: Response,
    code: 'GITHUB_STATE_INVALID' | 'GITHUB_CONNECT_FAILED'
  ) => {
    const messages = {
      GITHUB_STATE_INVALID:
        'Yêu cầu kết nối GitHub đã hết hạn hoặc không còn hợp lệ. Hãy bấm "Kết nối GitHub" lại.',
      GITHUB_CONNECT_FAILED: 'Không kết nối được GitHub. Vui lòng thử lại.',
    };
    res.status(400).json({ error: messages[code], code });
  };

  const ownConversation = async (value: unknown, userId: string): Promise<string | null> => {
    const id = typeof value === 'string' ? CONVERSATION_PATH.exec(value)?.[1]?.toLowerCase() : undefined;
    if (!id || !options.conversationOwner) return null;
    return (await options.conversationOwner(id)) === userId ? `/c/${id}` : null;
  };

  const resolveAccessToken = async (
    userId: string,
    credentialId: string,
    decrypted: Record<string, any>
  ): Promise<string> => {
    if (options.tokens) {
      const provider = options.tokens.forConnection(userId, credentialId, {
        accessToken: typeof decrypted.accessToken === 'string' ? decrypted.accessToken : undefined,
        refreshToken: typeof decrypted.refreshToken === 'string' ? decrypted.refreshToken : undefined,
      });
      return provider.getAccessToken({ signal: AbortSignal.timeout(githubTimeoutMs) });
    }
    if (typeof decrypted.accessToken === 'string' && decrypted.accessToken.trim()) {
      return decrypted.accessToken.trim();
    }
    throw new Error('Missing GitHub access token');
  };

  router.post('/start', async (req, res) => {
    const user = (req as any).user as AuthUser;
    try {
      if (typeof options.credentialRepo?.getNativeGrantEpoch === 'function') {
        await options.credentialRepo.getNativeGrantEpoch('github', user.id);
      }
      let returnTo: string | null = null;
      if (req.body?.returnTo !== undefined) {
        returnTo = await ownConversation(req.body.returnTo, user.id);
        if (!returnTo) {
          res.status(400).json({
            error: 'Không mở được kết nối từ hội thoại này.',
            code: 'RETURN_TO_INVALID',
          });
          return;
        }
      }

      const state = random();
      const verifier = random();
      const browser = valid(binding(req)) ? binding(req)! : random();

      await options.states!.createState(
        {
          state_hash: hash(state),
          browser_binding_hash: hash(browser),
          code_verifier: verifier,
          nonce: random(),
          mode: 'connect_github',
          user_id: user.id,
          session_id: user.sid!,
          return_to: returnTo,
        },
        clock()
      );

      const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
      const url = client!.authorizationUrl({ state, codeChallenge });

      res.cookie(COOKIE, browser, {
        httpOnly: true,
        sameSite: 'lax',
        secure: options.oauth?.redirectUri ? new URL(options.oauth.redirectUri).protocol === 'https:' : false,
        maxAge: 600_000,
        path: options.cookiePath ?? (req.baseUrl || COOKIE_PATH),
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ url });
    } catch (err) {
      if (err instanceof NativeGrantSchemaError) {
        res.status(err.status).json({ code: err.code, error: err.code, message: err.message });
        return;
      }
      res.status(500).json({ error: 'Không bắt đầu được kết nối GitHub.' });
    }
  });

  router.post('/callback', async (req, res) => {
    const user = (req as any).user as AuthUser;
    const state = req.body?.state;
    const code = req.body?.code;
    const browser = binding(req);
    res.setHeader('Cache-Control', 'no-store');

    if (!valid(state) || !valid(browser) || typeof code !== 'string' || !code || code.length > 4096) {
      fail(res, 'GITHUB_STATE_INVALID');
      return;
    }

    try {
      const credRepo = options.credentialRepo!;
      const preEpoch =
        typeof credRepo.getNativeGrantEpoch === 'function'
          ? await credRepo.getNativeGrantEpoch('github', user.id)
          : null;

      const consumed = await options.states!.consumeState(
        state,
        browser,
        clock(),
        ['connect_github'],
        user.id,
        user.sid
      );
      if (!consumed?.id) {
        fail(res, 'GITHUB_STATE_INVALID');
        return;
      }

      let tokens;
      try {
        tokens = await client!.exchangeCode(code, consumed.code_verifier, AbortSignal.timeout(githubTimeoutMs));
      } catch {
        fail(res, 'GITHUB_CONNECT_FAILED');
        return;
      }

      let ghUser;
      try {
        ghUser = await client!.user(tokens.accessToken, AbortSignal.timeout(githubTimeoutMs));
      } catch {
        fail(res, 'GITHUB_CONNECT_FAILED');
        return;
      }

      const now = clock();
      const accessTokenExpiresAt =
        typeof tokens.expiresInSeconds === 'number' &&
        Number.isFinite(tokens.expiresInSeconds) &&
        tokens.expiresInSeconds > 0
          ? now + Math.round(tokens.expiresInSeconds * 1000)
          : undefined;
      const config = encryptCredentials(
        {
          accessToken: tokens.accessToken,
          ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
          ...(accessTokenExpiresAt !== undefined
            ? {
                accessTokenExpiresAt,
                tokenExpiresAt: new Date(accessTokenExpiresAt).toISOString(),
              }
            : {}),
          login: ghUser.login,
          githubUserId: ghUser.id,
          connectedAt: new Date(now).toISOString(),
        },
        options.encryptionKey!
      );

      if (
        preEpoch !== null &&
        typeof credRepo.saveNativeOAuthGrantAtomic === 'function' &&
        user.sid
      ) {
        const wsMode = req.workspace?.mode === 'organization' ? 'organization' : 'personal';
        const wsId = wsMode === 'organization' ? (req.workspace?.workspaceId ?? null) : null;
        const saved = await credRepo.saveNativeOAuthGrantAtomic({
          service: 'github',
          userId: user.id,
          sessionId: user.sid,
          workspaceMode: wsMode,
          workspaceId: wsId,
          config,
          expectedEpoch: preEpoch,
          now: new Date(now),
        });
        if (!saved.ok) {
          if (saved.code === 'OAUTH_GRANT_SUPERSEDED') {
            res.status(409).json({
              error: 'Phiên kết nối GitHub đã bị huỷ hoặc thay thế. Vui lòng kết nối lại.',
              code: 'OAUTH_GRANT_SUPERSEDED',
            });
            return;
          }
          if (saved.code === 'INVALID_SESSION') {
            res.status(401).json({ error: 'Phiên đăng nhập không còn hợp lệ.', code: 'INVALID_SESSION' });
            return;
          }
          if (saved.code === 'WORKSPACE_ACCESS_DENIED') {
            res.status(403).json({ error: 'Không có quyền trong không gian làm việc này.', code: 'WORKSPACE_ACCESS_DENIED' });
            return;
          }
          fail(res, 'GITHUB_CONNECT_FAILED');
          return;
        }
      } else {
        await credRepo.saveCredentials('github', config, user.id);
      }

      options.onConnectionChanged?.(user.id);
      res.json({
        login: ghUser.login,
        ...(consumed.return_to ? { returnTo: consumed.return_to } : {}),
      });
    } catch (err) {
      if (err instanceof NativeGrantSchemaError) {
        res.status(err.status).json({ code: err.code, error: err.code, message: err.message });
        return;
      }
      fail(res, 'GITHUB_CONNECT_FAILED');
    }
  });

  router.delete('/', async (req, res) => {
    const user = (req as any).user as AuthUser;
    try {
      if (typeof options.credentialRepo!.deletePersonalCredentials === 'function') {
        await options.credentialRepo!.deletePersonalCredentials('github', user.id);
      } else {
        await options.credentialRepo!.deleteCredentials('github', user.id);
      }
      options.onConnectionChanged?.(user.id);
      res.json({ success: true });
    } catch (err) {
      if (err instanceof NativeGrantSchemaError) {
        res.status(err.status).json({ code: err.code, error: err.code, message: err.message });
        return;
      }
      res.status(500).json({ error: 'Không ngắt được kết nối GitHub. Vui lòng thử lại.' });
    }
  });

  router.get('/candidate-repos', async (req, res) => {
    const user = (req as any).user as AuthUser;
    const scopeId = githubScopeId(req);
    if (!scopeId) {
      res.status(400).json({
        error: 'Vui lòng chọn không gian làm việc trước khi cấu hình phạm vi repository GitHub.',
        code: 'GITHUB_WORKSPACE_SCOPE_REQUIRED',
      });
      return;
    }
    if (!canSelectRepos(req, options.adminUserIds)) {
      res.status(403).json({
        error: 'Chỉ quản trị viên mới có quyền chọn repository GitHub cho nhóm.',
        code: 'GITHUB_WORKSPACE_ADMIN_REQUIRED',
      });
      return;
    }

    try {
      const cred = await options.credentialRepo!.getPersonalConnectionStatus('github', user.id);
      if (!cred || cred.status !== 'active') {
        res.status(400).json({
          error: scopeId.startsWith('personal:')
            ? 'Bạn cần kết nối tài khoản GitHub trước.'
            : 'Quản trị viên cần kết nối tài khoản GitHub trước.',
        });
        return;
      }

      let dec: Record<string, any>;
      try {
        dec = decryptCredentials(cred.config, options.encryptionKey!);
      } catch {
        res.status(400).json({ error: 'Không đọc được thông tin xác thực GitHub.' });
        return;
      }

      if (!client) {
        res.status(503).json({ error: 'Dịch vụ GitHub chưa sẵn sàng.' });
        return;
      }

      const accessToken = await resolveAccessToken(user.id, cred.id, dec);
      const rawRepos = await client.repos(accessToken, AbortSignal.timeout(githubTimeoutMs));
      res.json({
        repos: rawRepos.map((r) => ({
          repoId: r.id,
          fullName: r.fullName,
          name: r.name,
          private: r.private,
        })),
      });
    } catch {
      res.status(500).json({ error: 'Không tải được danh sách repository GitHub.' });
    }
  });

  router.put('/scope', async (req, res) => {
    const user = (req as any).user as AuthUser;
    const scopeId = githubScopeId(req);
    if (!scopeId) {
      res.status(400).json({
        error: 'Vui lòng chọn không gian làm việc trước khi cấu hình phạm vi repository GitHub.',
        code: 'GITHUB_WORKSPACE_SCOPE_REQUIRED',
      });
      return;
    }
    if (!canSelectRepos(req, options.adminUserIds)) {
      res.status(403).json({
        error: 'Chỉ quản trị viên mới có quyền chọn repository GitHub cho nhóm.',
        code: 'GITHUB_WORKSPACE_ADMIN_REQUIRED',
      });
      return;
    }

    const rawRepos = req.body?.repos;
    if (!Array.isArray(rawRepos) || !rawRepos.every((r) => typeof r === 'string' && isValidGitHubRepoFullName(r.trim()))) {
      res.status(400).json({ error: 'Phải chọn từ 1 đến 10 repository hợp lệ.' });
      return;
    }

    const uniqueFullNames = [...new Set(rawRepos.map((r: string) => r.trim()))];
    if (uniqueFullNames.length < 1 || uniqueFullNames.length > 10) {
      res.status(400).json({ error: 'Phải chọn từ 1 đến 10 repository hợp lệ.' });
      return;
    }

    try {
      const cred = await options.credentialRepo!.getPersonalConnectionStatus('github', user.id);
      if (!cred || cred.status !== 'active') {
        res.status(400).json({
          error: scopeId.startsWith('personal:')
            ? 'Bạn cần kết nối tài khoản GitHub trước.'
            : 'Quản trị viên cần kết nối tài khoản GitHub trước.',
        });
        return;
      }

      let dec: Record<string, any>;
      try {
        dec = decryptCredentials(cred.config, options.encryptionKey!);
      } catch {
        res.status(400).json({ error: 'Không đọc được thông tin xác thực GitHub.' });
        return;
      }

      if (!client || !options.teamRepo) {
        res.status(503).json({ error: 'Dịch vụ GitHub chưa sẵn sàng.' });
        return;
      }

      const accessToken = await resolveAccessToken(user.id, cred.id, dec);
      const liveRepos = await client.repos(accessToken, AbortSignal.timeout(githubTimeoutMs));
      const selected: GitHubTeamRepoItem[] = [];
      for (const fullName of uniqueFullNames) {
        const found = liveRepos.find((r) => r.fullName.toLowerCase() === fullName.toLowerCase());
        if (!found) {
          res.status(400).json({ error: `Repository ${fullName} không tồn tại hoặc tài khoản của bạn không có quyền truy cập.` });
          return;
        }
        selected.push({
          repoId: found.id,
          fullName: found.fullName,
          name: found.name,
        });
      }

      const saved = await options.teamRepo.replace({
        scopeId,
        chosenBy: user.id,
        repos: selected,
      });

      options.onConnectionChanged?.(user.id);
      res.json(saved);
    } catch {
      res.status(500).json({ error: 'Không lưu được danh sách repository GitHub.' });
    }
  });

  router.get('/', async (req, res) => {
    const user = (req as any).user as AuthUser;
    try {
      const cred = await options.credentialRepo!.getPersonalConnectionStatus('github', user.id);
      if (!cred) {
        res.json({ status: 'not_connected', repos: [] });
        return;
      }

      if (cred.status === 'reconnect_required') {
        let login: string | undefined;
        try {
          const dec = decryptCredentials(cred.config, options.encryptionKey!);
          login = typeof dec.login === 'string' ? dec.login : undefined;
        } catch {
          // ignore
        }
        res.json({ status: 'reconnect_required', ...(login ? { login } : {}), repos: [] });
        return;
      }

      let dec: Record<string, any>;
      try {
        dec = decryptCredentials(cred.config, options.encryptionKey!);
      } catch {
        res.json({ status: 'reconnect_required', repos: [] });
        return;
      }
      const login = typeof dec.login === 'string' ? dec.login : undefined;

      const scopeId = githubScopeId(req);
      if (!scopeId) {
        res.json({
          status: 'needs_scope',
          code: 'GITHUB_WORKSPACE_SCOPE_REQUIRED',
          ...(login ? { login } : {}),
          repos: [],
        });
        return;
      }

      const scope = options.teamRepo ? await options.teamRepo.get(scopeId) : null;
      if (!scope || !scope.repos || scope.repos.length === 0) {
        res.json({
          status: 'needs_scope',
          ...(login ? { login } : {}),
          repos: [],
        });
        return;
      }

      let callerRepos: GitHubRepoSummary[] = [];
      if (client) {
        try {
          const accessToken = await resolveAccessToken(user.id, cred.id, dec);
          callerRepos = await client.repos(accessToken, AbortSignal.timeout(githubTimeoutMs));
        } catch (err) {
          if (
            (err instanceof GitHubOAuthError && err.kind === 'invalid_grant') ||
            (err as any)?.category === 'AUTH_ERROR'
          ) {
            await options.credentialRepo!.markReconnectRequired('github', user.id, cred.id);
            res.json({ status: 'reconnect_required', ...(login ? { login } : {}), repos: [] });
            return;
          }
          const updated = await options.credentialRepo!.getPersonalConnectionStatus('github', user.id);
          if (updated?.status === 'reconnect_required') {
            res.json({ status: 'reconnect_required', ...(login ? { login } : {}), repos: [] });
            return;
          }
          res.status(502).json({
            error: 'Không kiểm tra được quyền truy cập GitHub lúc này. Vui lòng thử lại.',
            code: 'GITHUB_UPSTREAM_UNAVAILABLE',
          });
          return;
        }
      }

      const accessibleRepos = new Set(filterGitHubMemberRepos(scope.repos, callerRepos));
      const repos = scope.repos.map((r) => ({
        repoId: r.repoId,
        fullName: r.fullName,
        name: r.name,
        accessible: accessibleRepos.has(r),
      }));

      const anyAccessible = repos.some((r) => r.accessible);
      const status = anyAccessible ? 'connected' : 'needs_membership';

      res.json({
        status,
        ...(login ? { login } : {}),
        repos,
      });
    } catch {
      res.status(500).json({ error: 'Không lấy được trạng thái kết nối GitHub.' });
    }
  });

  return router;
}
