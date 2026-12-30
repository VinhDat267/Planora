import { createHash } from 'node:crypto';
import { decryptCredentials, GitHubAdapter, StepError } from '@wap/tool-adapters';
import {
  GITHUB_OAUTH_TOOLS,
  GITHUB_SERVICE,
  GITHUB_TOOLS,
  type AdapterExecutor,
  type DigestSourceCapability,
  type GenericConnectionBinding,
  type PluginExecutionContext,
  type PluginRouteDeps,
  type PluginRouteHandler,
  type PluginRuntimeContext,
  type PluginScopeContext,
  type ResolvedPluginRuntime,
  type ScopeCandidateResult,
  type ServicePlugin,
  type WorkspaceMode,
} from '@wap/tool-schemas';
import type { GitHubOAuthConfig } from '../../../config/env.js';
import type { CredentialRepo } from '../../../db/repositories/credential-repo.js';
import type { GitHubTeamRepo, GitHubTeamRepoItem } from '../../../db/repositories/github-team-repo.js';
import {
  createGitHubConnectionRoutes,
  type GitHubConnectionsOptions,
} from '../../../routes/connections/github.js';
import type { AdapterContext, ServiceAdapterDelegate } from '../../adapter-factory.js';
import type { GitHubConnectionLookupResult } from '../../github/connection-reference.js';
import { GitHubOAuthError } from '../../github/oauth-client.js';
import { filterGitHubMemberRepos } from '../../github/repository-identity.js';
import type { GitHubTokenManager } from '../../github/token-manager.js';
import { createGitHubDigestSource } from '../../schedules/github-digest-source.js';

const SERVICE_ID = GITHUB_SERVICE.id;
const BINDING_KEY = `native:${SERVICE_ID}`;
const ALL_GITHUB_TOOLS = [...GITHUB_TOOLS, ...GITHUB_OAUTH_TOOLS];

const makeGitHubError = (category: 'AUTH_ERROR' | 'VALIDATION', message: string) =>
  new StepError({
    category,
    message,
    retryable: false,
    details: { requestSent: false },
  });

export function resolveGitHubScopeId(
  workspaceMode: WorkspaceMode | undefined,
  userId: string | undefined,
  workspaceId?: string | null,
): string | null {
  if (workspaceMode === 'organization') {
    if (typeof workspaceId !== 'string') return null;
    const trimmed = workspaceId.trim();
    if (!trimmed || trimmed.toLowerCase() === 'default') return null;
    return trimmed;
  }
  if (typeof userId !== 'string' || !userId.trim()) return null;
  return `personal:${userId.trim()}`;
}

export function computeGitHubScopeHash(
  scopeId: string,
  repos: ReadonlyArray<{ repoId?: string; fullName: string }>,
): string {
  const byFullName = new Map<string, { repoId: string; fullName: string }>();
  for (const repo of repos) {
    if (!repo || typeof repo.fullName !== 'string') continue;
    const fullName = repo.fullName.trim().toLowerCase();
    if (!fullName) continue;
    const repoId = repo.repoId !== undefined && repo.repoId !== null ? String(repo.repoId).trim() : '';
    const existing = byFullName.get(fullName);
    if (!existing || (!existing.repoId && repoId)) {
      byFullName.set(fullName, { repoId, fullName });
    }
  }
  const normalized = [...byFullName.values()].sort(
    (a, b) => a.fullName.localeCompare(b.fullName) || a.repoId.localeCompare(b.repoId),
  );
  return createHash('sha256')
    .update(JSON.stringify({ scopeId, repos: normalized }))
    .digest('hex');
}

export function computeGitHubIdentityHash(githubUserId: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ githubUserId: String(githubUserId).trim() }))
    .digest('hex');
}

function timeoutSignal(ms: number, parent?: AbortSignal): AbortSignal {
  const timer = AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, timer]) : timer;
}

function getRepoListFn(client: GitHubPluginDeps['githubOAuthClient']) {
  if (!client) return undefined;
  return typeof client.repos === 'function' ? client.repos : client.repositories;
}

function extractLegacyGitHubConnection(
  connections: AdapterContext['connections'] | undefined,
): { credentialId?: string; githubUserId?: string; login?: string; repos?: string[] } | undefined {
  if (!connections || typeof connections !== 'object') return undefined;
  const conn = (connections as Record<string, any>)[SERVICE_ID];
  return conn && typeof conn === 'object' ? conn : undefined;
}

export interface GitHubPluginDeps {
  credentialRepo?: CredentialRepo;
  encryptionKey?: string;
  githubTeamRepo?: Pick<GitHubTeamRepo, 'get'> & {
    repos?: () => Promise<GitHubTeamRepoItem[]>;
  };
  githubOAuthClient?: {
    repos?: (accessToken: string, signal?: AbortSignal) => Promise<Array<any>>;
    repositories?: (accessToken: string, signal?: AbortSignal) => Promise<Array<any>>;
    user?: (accessToken: string, signal?: AbortSignal) => Promise<{ id: string; login: string }>;
  };
  githubTokens?: Pick<GitHubTokenManager, 'forConnection'> & {
    clear?: (userId: string) => void;
  };
  githubConnection?: (userId: string, scopeId?: string) => Promise<GitHubConnectionLookupResult | any>;
  githubApiBaseUrl?: string;
  createGitHubAdapter?: (input: {
    userId: string;
    accessToken: string;
    allowedRepos: string[];
  }) => AdapterExecutor;
  sandboxAdapterBuilder?: (context?: AdapterContext) => AdapterExecutor;
  oauth?: GitHubOAuthConfig;
  routeOptions?: Partial<GitHubConnectionsOptions>;
  createRoutes?: (options: GitHubConnectionsOptions) => PluginRouteHandler;
  digestSource?: DigestSourceCapability;
  enableDigestSource?: boolean;
  getDigestAdapter?: (serviceName: string, context?: any) => Promise<any> | any;
}

export async function buildGitHubRuntimeAdapter(
  deps: GitHubPluginDeps,
  context?: AdapterContext,
): Promise<AdapterExecutor> {
  if (deps.sandboxAdapterBuilder) {
    return deps.sandboxAdapterBuilder(context);
  }

  const userId = context?.userId;
  if (!userId) {
    throw makeGitHubError('AUTH_ERROR', 'GitHub cá nhân chỉ dùng được với kết nối của chính người dùng.');
  }

  if (!deps.credentialRepo || deps.encryptionKey === undefined) {
    throw makeGitHubError('VALIDATION', 'GitHub chưa sẵn sàng trên máy chủ này.');
  }

  const record = await deps.credentialRepo.getPersonalCredentials(SERVICE_ID, userId);
  if (!record || record.status !== 'active') {
    throw makeGitHubError('AUTH_ERROR', 'GitHub chưa được kết nối hoặc cần kết nối lại.');
  }

  const legacyConn = extractLegacyGitHubConnection(context?.connections);
  const pinnedBinding = context?.binding;
  const legacyCredId =
    typeof legacyConn?.credentialId === 'string' && legacyConn.credentialId.trim()
      ? legacyConn.credentialId.trim()
      : undefined;
  const bindingCredId =
    typeof pinnedBinding?.credentialId === 'string' && pinnedBinding.credentialId.trim()
      ? pinnedBinding.credentialId.trim()
      : undefined;

  if (legacyCredId && bindingCredId && legacyCredId !== bindingCredId) {
    throw makeGitHubError('AUTH_ERROR', 'Kết nối GitHub đã thay đổi, hãy lập lại kế hoạch.');
  }

  const expectedCredId = bindingCredId ?? legacyCredId;
  if (context?.phase === 'execution') {
    if (!expectedCredId || record.id !== expectedCredId) {
      throw makeGitHubError('AUTH_ERROR', 'Kết nối GitHub đã thay đổi, hãy lập lại kế hoạch.');
    }
  }

  const scopeId = resolveGitHubScopeId(context?.workspaceMode, userId, context?.workspaceId);
  const scope = deps.githubTeamRepo && scopeId ? await deps.githubTeamRepo.get(scopeId) : null;
  if (!scope || !Array.isArray(scope.repos) || scope.repos.length === 0) {
    throw makeGitHubError('AUTH_ERROR', 'Quản trị chưa chọn repository GitHub.');
  }

  const currentTeamRepos = new Set<string>(scope.repos.map((r) => String(r.fullName).toLowerCase()));
  const canonicalTeamRepo = new Map<string, string>(
    scope.repos.map((r) => [String(r.fullName).toLowerCase(), String(r.fullName)]),
  );

  const bindingRepos = Array.isArray(pinnedBinding?.metadata?.repos)
    ? pinnedBinding!.metadata!.repos.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
    : undefined;
  const previewedRepos =
    Array.isArray(legacyConn?.repos)
      ? legacyConn!.repos.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : bindingRepos;

  if (context?.phase === 'execution' && previewedRepos) {
    const inTeamScope = previewedRepos.filter((r) => currentTeamRepos.has(r.toLowerCase()));
    if (
      inTeamScope.length === 0 ||
      (typeof context.repo === 'string' && !currentTeamRepos.has(context.repo.toLowerCase()))
    ) {
      throw makeGitHubError('AUTH_ERROR', 'Repository GitHub trong kế hoạch đã bị bỏ khỏi phạm vi nhóm.');
    }
  }

  let accessTokenStored: string | undefined;
  let refreshToken: string | undefined;
  let storedGitHubUserId: string | undefined;
  try {
    const config = decryptCredentials(record.config, deps.encryptionKey);
    accessTokenStored = config.accessToken;
    refreshToken = typeof config.refreshToken === 'string' ? config.refreshToken : undefined;
    storedGitHubUserId =
      typeof config.githubUserId === 'string' && config.githubUserId.trim()
        ? config.githubUserId.trim()
        : undefined;
  } catch {
    throw makeGitHubError('AUTH_ERROR', 'GitHub cần được kết nối lại.');
  }

  if (!accessTokenStored) {
    throw makeGitHubError('AUTH_ERROR', 'GitHub cần được kết nối lại.');
  }

  const pinnedGitHubUserId =
    (typeof pinnedBinding?.metadata?.githubUserId === 'string' && pinnedBinding.metadata.githubUserId.trim()) ||
    (typeof legacyConn?.githubUserId === 'string' && legacyConn.githubUserId.trim()) ||
    undefined;

  if (context?.phase === 'execution') {
    if (pinnedGitHubUserId && storedGitHubUserId && pinnedGitHubUserId !== storedGitHubUserId) {
      throw makeGitHubError('AUTH_ERROR', 'Tài khoản GitHub đã thay đổi, hãy lập lại kế hoạch.');
    }
    if (pinnedBinding?.authConfigHash) {
      if (!storedGitHubUserId || computeGitHubIdentityHash(storedGitHubUserId) !== pinnedBinding.authConfigHash) {
        throw makeGitHubError('AUTH_ERROR', 'Tài khoản GitHub đã thay đổi, hãy lập lại kế hoạch.');
      }
    }
  }

  if (!deps.githubTokens) {
    throw makeGitHubError('VALIDATION', 'GitHub chưa sẵn sàng trên máy chủ này.');
  }

  const provider = deps.githubTokens.forConnection(userId, record.id, {
    accessToken: accessTokenStored,
    refreshToken,
  });
  const accessToken = await provider.getAccessToken({
    signal: timeoutSignal(10_000, context?.signal),
  });

  let liveMemberRepos: Set<string> = currentTeamRepos;
  let liveTeamMemberRepos: GitHubTeamRepoItem[] = scope.repos;
  const fetchRepos = getRepoListFn(deps.githubOAuthClient);
  if (fetchRepos && deps.githubOAuthClient) {
    const callerRepos: any[] = await fetchRepos.call(
      deps.githubOAuthClient,
      accessToken,
      timeoutSignal(10_000, context?.signal),
    );
    liveTeamMemberRepos = filterGitHubMemberRepos(scope.repos, callerRepos);
    liveMemberRepos = new Set<string>(liveTeamMemberRepos.map((r) => String(r.fullName).toLowerCase()));
  }

  if (context?.phase === 'execution' && pinnedBinding?.scopeHash && scopeId) {
    const liveScopeHash = computeGitHubScopeHash(scopeId, liveTeamMemberRepos);
    if (liveScopeHash !== pinnedBinding.scopeHash) {
      throw makeGitHubError('AUTH_ERROR', 'Phạm vi repository GitHub đã thay đổi, hãy lập lại kế hoạch.');
    }
  }

  const targetList = previewedRepos ?? scope.repos.map((r) => String(r.fullName));
  const allowedRepos: string[] = targetList
    .filter((r) => currentTeamRepos.has(r.toLowerCase()) && liveMemberRepos.has(r.toLowerCase()))
    .map((r) => canonicalTeamRepo.get(r.toLowerCase()) ?? r);

  if (
    allowedRepos.length === 0 ||
    (context?.phase === 'execution' &&
      typeof context.repo === 'string' &&
      !liveMemberRepos.has(context.repo.toLowerCase()))
  ) {
    if (context?.phase === 'execution') {
      throw makeGitHubError('AUTH_ERROR', 'Bạn không còn quyền truy cập repository GitHub trong kế hoạch.');
    }
    throw makeGitHubError('AUTH_ERROR', 'Không có repository GitHub nào hợp lệ để thực thi.');
  }

  if (deps.createGitHubAdapter) {
    return deps.createGitHubAdapter({ userId, accessToken, allowedRepos });
  }

  return new GitHubAdapter({
    credentials: { token: accessToken },
    allowedScope: { repos: allowedRepos },
    baseUrl: deps.githubApiBaseUrl,
  });
}

export function createGitHubServiceAdapterDelegate(deps: GitHubPluginDeps): ServiceAdapterDelegate {
  return {
    getAdapter: (context) => buildGitHubRuntimeAdapter(deps, context),
    clearPersonal: (userId) => deps.githubTokens?.clear?.(userId),
  };
}

interface ResolvedGitHubIdentity {
  credentialId: string;
  githubUserId?: string;
  login?: string;
  repos: Array<{ repoId?: string; fullName: string }>;
}

function isClassifiedTransientGitHubError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (err instanceof GitHubOAuthError) {
    if (err.kind === 'network' || err.kind === 'server') return true;
    if (err.kind === 'rejected') {
      return err.status === 429 || (typeof err.status === 'number' && err.status >= 500);
    }
    return false;
  }
  if (err instanceof StepError) {
    return (
      err.category === 'NETWORK' ||
      err.category === 'SERVER_ERROR' ||
      err.category === 'RATE_LIMIT'
    );
  }
  return err instanceof DOMException && err.name === 'TimeoutError';
}

async function resolveGitHubIdentity(
  deps: GitHubPluginDeps,
  ctx: PluginRuntimeContext,
  scopeId: string,
): Promise<ResolvedGitHubIdentity | null> {
  if (!ctx.userId) return null;

  if (deps.githubConnection) {
    try {
      const gh = await deps.githubConnection(ctx.userId, scopeId);
      if (gh?.status === 'unavailable') {
        ctx.onConnectionUnavailable?.();
        return null;
      }
      if (gh?.status === 'connected' && Array.isArray(gh.connection?.repos) && gh.connection.repos.length > 0) {
        const memberRepos: Array<{ repoId?: string; fullName: string }> =
          Array.isArray(gh.memberRepos) && gh.memberRepos.length > 0
            ? gh.memberRepos.map((r: any) => ({
                repoId: r.repoId ?? r.id,
                fullName: String(r.fullName),
              }))
            : gh.connection.repos.map((fullName: string) => ({ fullName: String(fullName) }));
        const credentialId =
          typeof gh.connection?.credentialId === 'string' && gh.connection.credentialId
            ? gh.connection.credentialId
            : SERVICE_ID;
        const githubUserId =
          typeof gh.connection?.githubUserId === 'string' && gh.connection.githubUserId.trim()
            ? gh.connection.githubUserId.trim()
            : undefined;
        const login =
          typeof gh.connection?.login === 'string' && gh.connection.login.trim()
            ? gh.connection.login.trim()
            : undefined;
        return { credentialId, githubUserId, login, repos: memberRepos };
      }
    } catch (err) {
      if (isClassifiedTransientGitHubError(err, ctx.signal)) {
        ctx.onConnectionUnavailable?.();
      }
    }
    return null;
  }

  const fetchRepos = getRepoListFn(deps.githubOAuthClient);
  if (
    !deps.githubTeamRepo ||
    !fetchRepos ||
    !deps.githubOAuthClient ||
    !deps.githubTokens ||
    !deps.credentialRepo ||
    deps.encryptionKey === undefined
  ) {
    return null;
  }

  const cred = await deps.credentialRepo.getPersonalCredentials(SERVICE_ID, ctx.userId);
  if (!cred || cred.status !== 'active') return null;

  let teamRepos: GitHubTeamRepoItem[];
  let dec: Record<string, any>;
  try {
    teamRepos =
      typeof deps.githubTeamRepo.repos === 'function'
        ? await deps.githubTeamRepo.repos()
        : (await deps.githubTeamRepo.get(scopeId))?.repos ?? [];
    if (!Array.isArray(teamRepos) || teamRepos.length === 0) return null;

    dec = decryptCredentials(cred.config, deps.encryptionKey);
    if (!dec.accessToken) return null;
  } catch {
    return null;
  }

  try {
    const provider = deps.githubTokens.forConnection(ctx.userId, cred.id, {
      accessToken: dec.accessToken,
      refreshToken: typeof dec.refreshToken === 'string' ? dec.refreshToken : undefined,
    });
    const accessToken = await provider.getAccessToken({
      signal: timeoutSignal(10_000, ctx.signal),
    });
    const callerRepos: any[] = await fetchRepos.call(
      deps.githubOAuthClient,
      accessToken,
      timeoutSignal(10_000, ctx.signal),
    );
    const memberRepos = filterGitHubMemberRepos(teamRepos, callerRepos);
    if (memberRepos.length === 0) return null;

    return {
      credentialId: typeof cred.id === 'string' && cred.id ? cred.id : SERVICE_ID,
      githubUserId:
        typeof dec.githubUserId === 'string' && dec.githubUserId.trim()
          ? dec.githubUserId.trim()
          : undefined,
      login:
        typeof dec.login === 'string' && dec.login.trim()
          ? dec.login.trim()
          : undefined,
      repos: memberRepos.map((r) => ({ repoId: r.repoId, fullName: r.fullName })),
    };
  } catch (err) {
    if (isClassifiedTransientGitHubError(err, ctx.signal)) {
      ctx.onConnectionUnavailable?.();
    }
    return null;
  }
}

export function createGitHubPlugin(deps: GitHubPluginDeps = {}): ServicePlugin {
  const digestSource =
    deps.enableDigestSource === false
      ? undefined
      : (deps.digestSource ??
        createGitHubDigestSource({
          githubConnection: deps.githubConnection,
          getAdapter:
            deps.getDigestAdapter ??
            (async (_serviceName, context) => buildGitHubRuntimeAdapter(deps, context)),
        }));
  return {
    id: SERVICE_ID,
    kind: 'native',
    displayName: GITHUB_SERVICE.name,
    description: GITHUB_SERVICE.description,
    ...(digestSource ? { digestSource } : {}),
    ui: {
      category: 'developer_tools',
      iconKey: SERVICE_ID,
      connectMode: 'oauth2',
      customSettingsComponentKey: 'GitHubConnection',
      customCallbackComponentKey: 'GitHubCallbackView',
    },
    routing: {
      keywords: [...GITHUB_SERVICE.intentKeywords],
      scopeKey: GITHUB_SERVICE.scopeKey,
    },
    auth: deps.oauth
      ? {
          mode: 'oauth2_pkce',
          issuerVerificationMode: 'dedicated_redirect_uri',
          expectedIssuer: new URL(deps.oauth.authorizationUrl).origin,
          authorizeUrl: deps.oauth.authorizationUrl,
          tokenUrl: deps.oauth.tokenUrl,
          scopes: [...GITHUB_SERVICE.scopes],
          supportsPersonal: true,
          supportsOrganization: true,
        }
      : {
          mode: 'oauth2',
          scopes: [...GITHUB_SERVICE.scopes],
          supportsPersonal: true,
          supportsOrganization: true,
        },
    resolveRuntime: async (ctx: PluginRuntimeContext): Promise<ResolvedPluginRuntime | null> => {
      if (!ctx.userId) return null;
      const scopeId = resolveGitHubScopeId(ctx.workspaceMode, ctx.userId, ctx.workspaceId);
      if (!scopeId) return null;

      const identity = await resolveGitHubIdentity(deps, ctx, scopeId);
      if (!identity) return null;

      const sortedCanonicalRepos = [...new Set(identity.repos.map((r) => r.fullName))].sort((a, b) =>
        a.toLowerCase().localeCompare(b.toLowerCase()),
      );
      const scopeHash = computeGitHubScopeHash(scopeId, identity.repos);
      const authConfigHash = identity.githubUserId
        ? computeGitHubIdentityHash(identity.githubUserId)
        : undefined;

      const sortedRepoEntries = [...identity.repos]
        .map((r) => ({
          repoId: r.repoId !== undefined && r.repoId !== null ? String(r.repoId).trim() : '',
          fullName: r.fullName.trim(),
        }))
        .sort(
          (a, b) =>
            a.fullName.toLowerCase().localeCompare(b.fullName.toLowerCase()) ||
            a.repoId.localeCompare(b.repoId),
        );
      const binding: GenericConnectionBinding = {
        pluginId: SERVICE_ID,
        bindingKey: BINDING_KEY,
        credentialId: identity.credentialId,
        identityVersion: 1,
        scopeHash,
        ...(authConfigHash ? { authConfigHash } : {}),
        metadata: {
          ...(identity.githubUserId ? { githubUserId: identity.githubUserId } : {}),
          ...(identity.login ? { login: identity.login } : {}),
          scopeId,
          workspaceMode: ctx.workspaceMode,
          workspaceId: ctx.workspaceMode === 'organization' ? (ctx.workspaceId ?? null) : null,
          repos: sortedCanonicalRepos,
          repoEntries: sortedRepoEntries,
        },
      };

      const toolBindings: Record<string, string> = {};
      for (const tool of ALL_GITHUB_TOOLS) {
        toolBindings[tool.name] = BINDING_KEY;
      }

      return {
        pluginId: SERVICE_ID,
        tools: [...ALL_GITHUB_TOOLS],
        bindings: { [BINDING_KEY]: binding },
        toolBindings,
        createAdapter: async (requestedKey: string, execCtx: PluginExecutionContext) => {
          if (requestedKey !== BINDING_KEY) {
            throw new Error(`Unknown bindingKey '${requestedKey}' for plugin '${SERVICE_ID}'`);
          }
          const adapterCtx: AdapterContext = {
            userId: execCtx.userId,
            workspaceMode: execCtx.workspaceMode,
            workspaceId: execCtx.workspaceId ?? null,
            phase: execCtx.phase ?? 'execution',
            actorId: execCtx.actorId,
            conversationId: execCtx.conversationId,
            planId: execCtx.planId,
            ...(execCtx.repo !== undefined ? { repo: execCtx.repo } : {}),
            ...(execCtx.stepLeaseMap !== undefined ? { stepLeaseMap: execCtx.stepLeaseMap } : {}),
            connections: execCtx.connections,
            signal: execCtx.signal,
            bindingKey: BINDING_KEY,
            binding: execCtx.binding ?? binding,
          };
          const inner = await buildGitHubRuntimeAdapter(deps, adapterCtx);
          if (!execCtx.beforeDispatch) {
            return inner;
          }
          return {
            execute: async (tool, args, options) => {
              await execCtx.beforeDispatch!({
                toolName: tool,
                bindingKey: BINDING_KEY,
                stepId: options?.stepId ?? execCtx.stepId,
              });
              return inner.execute(tool, args, options);
            },
          };
        },
      };
    },
    listScopeCandidates: async (ctx: PluginScopeContext): Promise<ScopeCandidateResult> => {
      if (!ctx.userId) {
        return {
          ok: false,
          status: 401,
          code: 'UNAUTHORIZED',
          error: 'Bạn cần đăng nhập để tải danh sách repository.',
        };
      }
      if (!deps.credentialRepo || deps.encryptionKey === undefined) {
        return {
          ok: false,
          status: 503,
          code: 'UNCONFIGURED',
          error: 'Dịch vụ GitHub chưa sẵn sàng.',
        };
      }
      const fetchRepos = getRepoListFn(deps.githubOAuthClient);
      if (!fetchRepos || !deps.githubOAuthClient || !deps.githubTokens) {
        return {
          ok: false,
          status: 503,
          code: 'UNCONFIGURED',
          error: 'Dịch vụ GitHub chưa sẵn sàng.',
        };
      }
      const cred = await deps.credentialRepo.getPersonalConnectionStatus(SERVICE_ID, ctx.userId);
      if (!cred || cred.status !== 'active') {
        return {
          ok: false,
          status: 400,
          code: 'NOT_CONNECTED',
          error: 'Bạn cần kết nối tài khoản GitHub trước.',
        };
      }
      let dec: Record<string, any>;
      try {
        dec = decryptCredentials(cred.config, deps.encryptionKey);
      } catch {
        return {
          ok: false,
          status: 400,
          code: 'RECONNECT_REQUIRED',
          error: 'Không đọc được thông tin xác thực GitHub.',
        };
      }
      if (typeof dec.accessToken !== 'string' || !dec.accessToken.trim()) {
        return {
          ok: false,
          status: 400,
          code: 'RECONNECT_REQUIRED',
          error: 'GitHub cần được kết nối lại.',
        };
      }
      try {
        const provider = deps.githubTokens.forConnection(ctx.userId, cred.id, {
          accessToken: dec.accessToken,
          refreshToken: typeof dec.refreshToken === 'string' ? dec.refreshToken : undefined,
        });
        const accessToken = await provider.getAccessToken({
          signal: timeoutSignal(10_000, ctx.signal),
        });
        const rawRepos: any[] = await fetchRepos.call(
          deps.githubOAuthClient,
          accessToken,
          timeoutSignal(10_000, ctx.signal),
        );
        const queryLower = typeof ctx.query === 'string' ? ctx.query.trim().toLowerCase() : '';
        const items = rawRepos
          .filter((r: any) => {
            if (r?.member === false || typeof r?.fullName !== 'string') return false;
            if (!queryLower) return true;
            return (
              r.fullName.toLowerCase().includes(queryLower) ||
              (typeof r.name === 'string' && r.name.toLowerCase().includes(queryLower))
            );
          })
          .map((r: any) => ({ id: r.fullName, label: r.fullName }));
        return { ok: true, items, truncated: false };
      } catch (err) {
        if (
          (err instanceof GitHubOAuthError && err.kind === 'invalid_grant') ||
          (err as any)?.category === 'AUTH_ERROR'
        ) {
          return {
            ok: false,
            status: 401,
            code: 'RECONNECT_REQUIRED',
            error: 'GitHub cần được kết nối lại.',
          };
        }
        return {
          ok: false,
          status: 502,
          code: 'UPSTREAM_UNAVAILABLE',
          error: 'Không tải được danh sách repository GitHub.',
        };
      }
    },
    testConnection: async (ctx) => {
      const fetchFn = ctx.fetchFn ?? fetch;
      const directToken =
        typeof ctx.credentials?.token === 'string' && ctx.credentials.token.trim()
          ? ctx.credentials.token.trim()
          : undefined;
      if (directToken) {
        try {
          const base = (deps.githubApiBaseUrl ?? deps.oauth?.apiBaseUrl ?? 'https://api.github.com').replace(
            /\/+$/,
            '',
          );
          const response = await fetchFn(`${base}/user`, {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${directToken}`,
              Accept: 'application/vnd.github+json',
              'X-GitHub-Api-Version': '2022-11-28',
              'User-Agent': 'Planora',
            },
            signal: timeoutSignal(10_000, ctx.signal),
          });
          const body = (await response.json().catch(() => ({}))) as { id?: unknown; login?: unknown };
          const healthy =
            response.ok &&
            (typeof body.id === 'number' || typeof body.id === 'string') &&
            typeof body.login === 'string';
          return {
            healthy,
            message: healthy ? 'Connected to GitHub' : 'Provider rejected GitHub credentials',
          };
        } catch {
          return { healthy: false, message: 'Failed to reach GitHub' };
        }
      }

      if (!ctx.userId || !deps.credentialRepo || deps.encryptionKey === undefined) {
        return { healthy: false, message: 'GitHub is not configured' };
      }
      const cred = await deps.credentialRepo.getPersonalConnectionStatus(SERVICE_ID, ctx.userId);
      if (!cred || cred.status !== 'active') {
        return { healthy: false, message: 'GitHub is not connected' };
      }
      try {
        const dec = decryptCredentials(cred.config, deps.encryptionKey);
        if (typeof dec.accessToken !== 'string' || !dec.accessToken.trim()) {
          return { healthy: false, message: 'GitHub requires reconnection' };
        }
        if (deps.githubTokens && deps.githubOAuthClient?.user) {
          const provider = deps.githubTokens.forConnection(ctx.userId, cred.id, {
            accessToken: dec.accessToken,
            refreshToken: typeof dec.refreshToken === 'string' ? dec.refreshToken : undefined,
          });
          const accessToken = await provider.getAccessToken({
            signal: timeoutSignal(10_000, ctx.signal),
          });
          const user = await deps.githubOAuthClient.user(
            accessToken,
            timeoutSignal(10_000, ctx.signal),
          );
          return {
            healthy: Boolean(user?.id && user?.login),
            message: user?.login ? `Connected as ${user.login}` : 'GitHub rejected credentials',
          };
        }
        if (deps.githubConnection) {
          const scopeId = resolveGitHubScopeId(ctx.workspaceMode, ctx.userId, ctx.workspaceId);
          const status = await deps.githubConnection(ctx.userId, scopeId ?? undefined);
          const healthy = status?.status === 'connected';
          return {
            healthy,
            message: healthy ? 'Connected to GitHub' : 'GitHub connection is not active',
          };
        }
        return { healthy: false, message: 'GitHub verification client unavailable' };
      } catch {
        return { healthy: false, message: 'GitHub connection check failed' };
      }
    },
    routes: (routeDeps: PluginRouteDeps): PluginRouteHandler => {
      const factory = deps.createRoutes ?? createGitHubConnectionRoutes;
      const mergedOptions: GitHubConnectionsOptions = {
        jwtSecret: String(routeDeps.jwtSecret ?? deps.routeOptions?.jwtSecret ?? ''),
        sessionRepo: (routeDeps.sessionRepo ?? deps.routeOptions?.sessionRepo) as GitHubConnectionsOptions['sessionRepo'],
        states: (routeDeps.states ?? deps.routeOptions?.states) as GitHubConnectionsOptions['states'],
        credentialRepo: (deps.credentialRepo ?? routeDeps.credentialRepo ?? deps.routeOptions?.credentialRepo) as GitHubConnectionsOptions['credentialRepo'],
        teamRepo: (deps.githubTeamRepo ?? deps.routeOptions?.teamRepo) as GitHubConnectionsOptions['teamRepo'],
        oauth: deps.oauth ?? deps.routeOptions?.oauth,
        encryptionKey: (deps.encryptionKey ?? routeDeps.encryptionKey ?? deps.routeOptions?.encryptionKey) as string | undefined,
        fetchFn: (routeDeps.fetchFn ?? deps.routeOptions?.fetchFn) as typeof fetch | undefined,
        clock: (routeDeps.authClock ?? deps.routeOptions?.clock) as (() => number) | undefined,
        onConnectionChanged:
          deps.routeOptions?.onConnectionChanged ??
          ((userId: string) => {
            deps.githubTokens?.clear?.(userId);
            routeDeps.onCredentialsChanged?.(SERVICE_ID, null, userId);
          }),
        conversationOwner: (routeDeps.conversationOwner ?? deps.routeOptions?.conversationOwner) as GitHubConnectionsOptions['conversationOwner'],
        tokens: deps.githubTokens ?? deps.routeOptions?.tokens,
        adminUserIds: (routeDeps.serviceAdminUserIds ?? deps.routeOptions?.adminUserIds) as string[] | undefined,
        workspaceRepo: (routeDeps.workspaceRepo ?? deps.routeOptions?.workspaceRepo) as GitHubConnectionsOptions['workspaceRepo'],
      };
      return factory(mergedOptions) as unknown as PluginRouteHandler;
    },
  };
}
