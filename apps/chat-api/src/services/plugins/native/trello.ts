import { createHash } from 'node:crypto';
import { decryptCredentials, StepError, TrelloAdapter } from '@wap/tool-adapters';
import {
  TRELLO_OAUTH_TOOLS,
  TRELLO_SERVICE,
  TRELLO_TOOLS,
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
import type { TrelloOAuthConfig } from '../../../config/env.js';
import type { CredentialRepo } from '../../../db/repositories/credential-repo.js';
import type { TrelloTeamRepo } from '../../../db/repositories/trello-team-repo.js';
import {
  createTrelloConnectionRoutes,
  type TrelloConnectionsOptions,
} from '../../../routes/connections/trello.js';
import type { AdapterContext, ServiceAdapterDelegate } from '../../adapter-factory.js';
import type { TrelloConnectionLookupResult } from '../../trello/connection-reference.js';
import { isTrelloAuthFailure, toTrelloStepError, trelloSignal } from '../../trello/failure.js';
import { TrelloOAuthError } from '../../trello/oauth-client.js';
import { effectiveTrelloScopeMode, trelloLookupScopeId } from '../../trello/scope-mode.js';
import type { TrelloTokenManager } from '../../trello/token-manager.js';

export { effectiveTrelloScopeMode };
import { createTrelloDigestSource } from '../../schedules/trello-digest-source.js';

const SERVICE_ID = TRELLO_SERVICE.id;
const BINDING_KEY = `native:${SERVICE_ID}`;
const ALL_TRELLO_TOOLS = [...TRELLO_TOOLS, ...TRELLO_OAUTH_TOOLS];

const makeTrelloError = (category: 'AUTH_ERROR' | 'VALIDATION', message: string) =>
  new StepError({
    category,
    message,
    retryable: false,
    details: { requestSent: false },
  });

export function resolveTrelloScopeId(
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

export function computeTrelloScopeHash(
  scopeId: string,
  trelloWorkspaceId: string,
  boardIds: readonly string[],
): string {
  const normalizedBoardIds = [...new Set(boardIds.map((id) => String(id).trim()).filter(Boolean))].sort();
  return createHash('sha256')
    .update(
      JSON.stringify({
        scopeId,
        trelloWorkspaceId: String(trelloWorkspaceId ?? '').trim(),
        boardIds: normalizedBoardIds,
      }),
    )
    .digest('hex');
}

export function computeTrelloIdentityHash(memberId: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ memberId: String(memberId).trim() }))
    .digest('hex');
}

function extractLegacyTrelloConnection(
  connections: AdapterContext['connections'] | undefined,
): { credentialId?: string; memberId?: string; username?: string; boardIds?: string[] } | undefined {
  if (!connections || typeof connections !== 'object') return undefined;
  const conn = (connections as Record<string, any>)[SERVICE_ID];
  return conn && typeof conn === 'object' ? conn : undefined;
}

async function loadTeamScope(
  teamRepo: Pick<TrelloTeamRepo, 'get'> | undefined,
  workspaceMode: WorkspaceMode | undefined,
  userId: string,
  workspaceId?: string | null,
) {
  if (!teamRepo) return null;
  if (workspaceMode === 'organization') {
    if (typeof workspaceId !== 'string' || !workspaceId.trim() || workspaceId.trim().toLowerCase() === 'default') {
      return null;
    }
    return teamRepo.get(workspaceId.trim());
  }
  if (workspaceMode === 'personal') {
    return teamRepo.get(`personal:${userId}`);
  }
  // Legacy mode only: check personal:<userId> first, then 'default' fallback.
  const personalScope = await teamRepo.get(`personal:${userId}`);
  if (personalScope && Array.isArray(personalScope.boards) && personalScope.boards.length > 0) {
    return personalScope;
  }
  return teamRepo.get('default');
}

export interface TrelloPluginDeps {
  credentialRepo?: CredentialRepo;
  encryptionKey?: string;
  trelloTeamRepo?: Pick<TrelloTeamRepo, 'get'>;
  trelloOAuthClient?: {
    boards?: (accessToken: string, workspaceId: string, signal: AbortSignal) => Promise<Array<any>>;
    workspaces?: (accessToken: string, signal: AbortSignal) => Promise<Array<any>>;
    member?: (accessToken: string, signal: AbortSignal) => Promise<{ id: string; username: string }>;
  };
  trelloTokens?: Pick<TrelloTokenManager, 'forConnection'> & {
    clear?: (userId: string) => void;
  };
  trelloConnection?: (userId: string, scopeId?: string) => Promise<TrelloConnectionLookupResult | any>;
  trelloApiBaseUrl?: string;
  createTrelloAdapter?: (input: {
    userId: string;
    accessToken: string;
    allowedBoardIds: string[];
  }) => AdapterExecutor;
  sandboxAdapterBuilder?: (context?: AdapterContext) => AdapterExecutor;
  oauth?: TrelloOAuthConfig;
  routeOptions?: Partial<TrelloConnectionsOptions>;
  createRoutes?: (options: TrelloConnectionsOptions) => PluginRouteHandler;
  digestSource?: DigestSourceCapability;
  enableDigestSource?: boolean;
  getDigestAdapter?: (serviceName: string, context?: any) => Promise<any> | any;
}

export async function buildTrelloRuntimeAdapter(
  deps: TrelloPluginDeps,
  context?: AdapterContext,
): Promise<AdapterExecutor> {
  if (deps.sandboxAdapterBuilder) {
    return deps.sandboxAdapterBuilder(context);
  }

  const userId = context?.userId;
  if (!userId) {
    throw makeTrelloError('AUTH_ERROR', 'Trello cá nhân chỉ dùng được với kết nối của chính người dùng.');
  }
  if (!deps.credentialRepo || deps.encryptionKey === undefined) {
    throw makeTrelloError('VALIDATION', 'Trello chưa sẵn sàng trên máy chủ này.');
  }

  const record = await deps.credentialRepo.getPersonalCredentials(SERVICE_ID, userId);
  if (!record || record.status !== 'active') {
    throw makeTrelloError('AUTH_ERROR', 'Trello chưa được kết nối hoặc cần kết nối lại.');
  }

  const legacyConn = extractLegacyTrelloConnection(context?.connections);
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
    throw makeTrelloError('AUTH_ERROR', 'Kết nối Trello đã thay đổi, hãy lập lại kế hoạch.');
  }

  const expectedCredId = bindingCredId ?? legacyCredId;
  if (context?.phase === 'execution') {
    if (!expectedCredId || record.id !== expectedCredId) {
      throw makeTrelloError('AUTH_ERROR', 'Kết nối Trello đã thay đổi, hãy lập lại kế hoạch.');
    }
  }

  if (context?.workspaceMode === 'organization' && (!context.workspaceId || !String(context.workspaceId).trim())) {
    throw makeTrelloError('AUTH_ERROR', 'Không gian làm việc Tổ chức không hợp lệ.');
  }

  const scope = await loadTeamScope(deps.trelloTeamRepo, context?.workspaceMode, userId, context?.workspaceId);
  if (!scope || !Array.isArray(scope.boards) || scope.boards.length === 0) {
    throw makeTrelloError('AUTH_ERROR', 'Quản trị chưa chọn bảng Trello.');
  }

  const currentTeamBoardIds = new Set<string>(scope.boards.map((b: any) => String(b.boardId)));
  const bindingBoardIds = Array.isArray(pinnedBinding?.metadata?.boardIds)
    ? pinnedBinding!.metadata!.boardIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : undefined;
  const previewedBoardIds = Array.isArray(legacyConn?.boardIds)
    ? legacyConn!.boardIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : bindingBoardIds;

  if (context?.phase === 'execution' && previewedBoardIds) {
    const inTeamScope = previewedBoardIds.filter((id) => currentTeamBoardIds.has(id));
    if (inTeamScope.length === 0) {
      throw makeTrelloError('AUTH_ERROR', 'Bảng Trello trong kế hoạch đã bị bỏ khỏi phạm vi nhóm.');
    }
  }

  let refreshToken: string | undefined;
  let storedMemberId: string | undefined;
  try {
    const config = decryptCredentials(record.config, deps.encryptionKey);
    refreshToken = typeof config.refreshToken === 'string' ? config.refreshToken : undefined;
    storedMemberId =
      typeof config.memberId === 'string' && config.memberId.trim()
        ? config.memberId.trim()
        : undefined;
  } catch {
    throw makeTrelloError('AUTH_ERROR', 'Trello cần được kết nối lại.');
  }

  if (!refreshToken) {
    throw makeTrelloError('AUTH_ERROR', 'Trello cần được kết nối lại.');
  }

  const pinnedMemberId =
    (typeof pinnedBinding?.metadata?.memberId === 'string' && pinnedBinding.metadata.memberId.trim()) ||
    (typeof legacyConn?.memberId === 'string' && legacyConn.memberId.trim()) ||
    undefined;
  const pinnedTrelloWorkspaceId =
    typeof pinnedBinding?.metadata?.trelloWorkspaceId === 'string' && pinnedBinding.metadata.trelloWorkspaceId.trim()
      ? pinnedBinding.metadata.trelloWorkspaceId.trim()
      : undefined;

  if (context?.phase === 'execution') {
    if (pinnedMemberId && storedMemberId && pinnedMemberId !== storedMemberId) {
      throw makeTrelloError('AUTH_ERROR', 'Tài khoản Trello đã thay đổi, hãy lập lại kế hoạch.');
    }
    if (pinnedBinding?.authConfigHash) {
      if (!storedMemberId || computeTrelloIdentityHash(storedMemberId) !== pinnedBinding.authConfigHash) {
        throw makeTrelloError('AUTH_ERROR', 'Tài khoản Trello đã thay đổi, hãy lập lại kế hoạch.');
      }
    }
    if (pinnedTrelloWorkspaceId && String(scope.workspaceId ?? '').trim() !== pinnedTrelloWorkspaceId) {
      throw makeTrelloError('AUTH_ERROR', 'Không gian làm việc Trello đã thay đổi, hãy lập lại kế hoạch.');
    }
  }

  if (!deps.trelloTokens) {
    throw makeTrelloError('VALIDATION', 'Trello chưa sẵn sàng trên máy chủ này.');
  }

  const provider = deps.trelloTokens.forConnection(userId, record.id, refreshToken);
  const accessToken = await provider.getAccessToken({ signal: trelloSignal(10_000, context?.signal) });
  let liveMemberBoardIds = currentTeamBoardIds;
  if (deps.trelloOAuthClient?.boards) {
    const callerBoards = await deps.trelloOAuthClient.boards(
      accessToken,
      scope.workspaceId,
      trelloSignal(10_000, context?.signal),
    );
    liveMemberBoardIds = new Set<string>(
      callerBoards.filter((b: any) => b.member === true).map((b: any) => String(b.id)),
    );
  }

  const scopeId = resolveTrelloScopeId(context?.workspaceMode, userId, context?.workspaceId);
  if (context?.phase === 'execution' && pinnedBinding?.scopeHash && scopeId) {
    const liveBoardIds = [...currentTeamBoardIds].filter((id) => liveMemberBoardIds.has(id));
    const liveScopeHash = computeTrelloScopeHash(scopeId, scope.workspaceId, liveBoardIds);
    if (liveScopeHash !== pinnedBinding.scopeHash) {
      throw makeTrelloError('AUTH_ERROR', 'Phạm vi bảng Trello đã thay đổi, hãy lập lại kế hoạch.');
    }
  }

  const targetBoardIds = previewedBoardIds ?? Array.from(currentTeamBoardIds);
  const allowedBoardIds = targetBoardIds.filter(
    (id) => currentTeamBoardIds.has(id) && liveMemberBoardIds.has(id),
  );

  if (allowedBoardIds.length === 0) {
    if (context?.phase === 'execution') {
      throw makeTrelloError('AUTH_ERROR', 'Bạn không còn là thành viên của bảng Trello trong kế hoạch.');
    }
    throw makeTrelloError('AUTH_ERROR', 'Không có bảng Trello nào hợp lệ để thực thi.');
  }

  if (deps.createTrelloAdapter) {
    return deps.createTrelloAdapter({ userId, accessToken, allowedBoardIds });
  }

  return new TrelloAdapter({
    credentials: { accessToken },
    allowedBoardIds,
    baseUrl: deps.trelloApiBaseUrl ?? deps.oauth?.apiBaseUrl,
  });
}

export function createTrelloServiceAdapterDelegate(deps: TrelloPluginDeps): ServiceAdapterDelegate {
  return {
    getAdapter: (context) =>
      buildTrelloRuntimeAdapter(deps, context).catch((error: unknown) => {
        throw toTrelloStepError(error);
      }),
    clearPersonal: (userId) => deps.trelloTokens?.clear?.(userId),
  };
}

interface ResolvedTrelloIdentity {
  credentialId: string;
  memberId?: string;
  username?: string;
  trelloWorkspaceId: string;
  trelloWorkspaceName?: string;
  boards: Array<{ boardId: string; boardName: string }>;
}

function isClassifiedTransientTrelloError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (isTrelloAuthFailure(err)) return false;
  if (err instanceof TrelloOAuthError) {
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

async function resolveTrelloIdentity(
  deps: TrelloPluginDeps,
  ctx: PluginRuntimeContext,
  scopeId: string,
): Promise<ResolvedTrelloIdentity | null> {
  if (!ctx.userId) return null;
  const scopeMode = effectiveTrelloScopeMode(ctx);

  if (deps.trelloConnection) {
    try {
      const lookupScopeId = trelloLookupScopeId(ctx, ctx.userId);
      if (!lookupScopeId) return null;
      const teamScope = await loadTeamScope(deps.trelloTeamRepo, scopeMode, ctx.userId, ctx.workspaceId);
      const trello = await deps.trelloConnection(ctx.userId, lookupScopeId);
      if (trello?.status === 'unavailable') {
        ctx.onConnectionUnavailable?.();
        return null;
      }
      if (
        trello?.status === 'connected' &&
        Array.isArray(trello.connection?.boardIds) &&
        trello.connection.boardIds.length > 0
      ) {
        const trelloWorkspaceId = String(teamScope?.workspaceId ?? '').trim();
        const trelloWorkspaceName =
          typeof teamScope?.workspaceName === 'string' && teamScope.workspaceName.trim()
            ? teamScope.workspaceName.trim()
            : undefined;
        const memberBoards: Array<{ boardId: string; boardName: string }> =
          Array.isArray(trello.memberBoards) && trello.memberBoards.length > 0
            ? trello.memberBoards.map((b: any) => ({
                boardId: String(b.boardId),
                boardName: String(b.boardName ?? ''),
              }))
            : trello.connection.boardIds.map((boardId: string) => ({
                boardId: String(boardId),
                boardName: '',
              }));
        return {
          credentialId:
            typeof trello.connection?.credentialId === 'string' && trello.connection.credentialId
              ? trello.connection.credentialId
              : SERVICE_ID,
          memberId:
            typeof trello.connection?.memberId === 'string' && trello.connection.memberId.trim()
              ? trello.connection.memberId.trim()
              : undefined,
          username:
            typeof trello.connection?.username === 'string' && trello.connection.username.trim()
              ? trello.connection.username.trim()
              : undefined,
          trelloWorkspaceId,
          trelloWorkspaceName,
          boards: memberBoards,
        };
      }
    } catch (err) {
      if (isClassifiedTransientTrelloError(err, ctx.signal)) {
        ctx.onConnectionUnavailable?.();
      }
    }
    return null;
  }

  if (
    !deps.trelloTeamRepo ||
    !deps.trelloOAuthClient?.boards ||
    !deps.trelloTokens ||
    !deps.credentialRepo ||
    deps.encryptionKey === undefined
  ) {
    return null;
  }

  const cred = await deps.credentialRepo.getPersonalCredentials(SERVICE_ID, ctx.userId);
  if (!cred || cred.status !== 'active') return null;

  let scope: any;
  let dec: Record<string, any>;
  try {
    scope = await loadTeamScope(deps.trelloTeamRepo, scopeMode, ctx.userId, ctx.workspaceId);
    if (!scope || !Array.isArray(scope.boards) || scope.boards.length === 0) return null;

    dec = decryptCredentials(cred.config, deps.encryptionKey);
    if (!dec.refreshToken) return null;
  } catch {
    return null;
  }

  try {
    const provider = deps.trelloTokens.forConnection(ctx.userId, cred.id, dec.refreshToken);
    const accessToken = await provider.getAccessToken({
      signal: trelloSignal(10_000, ctx.signal),
    });
    const callerBoards = await deps.trelloOAuthClient.boards(
      accessToken,
      scope.workspaceId,
      trelloSignal(10_000, ctx.signal),
    );
    const memberBoards = scope.boards
      .filter((b: any) => callerBoards.some((cb: any) => cb.id === b.boardId && cb.member === true))
      .map((b: any) => ({ boardId: String(b.boardId), boardName: String(b.boardName ?? '') }));
    if (memberBoards.length === 0) return null;

    return {
      credentialId: typeof cred.id === 'string' && cred.id ? cred.id : SERVICE_ID,
      memberId: typeof dec.memberId === 'string' && dec.memberId.trim() ? dec.memberId.trim() : undefined,
      username: typeof dec.username === 'string' && dec.username.trim() ? dec.username.trim() : undefined,
      trelloWorkspaceId: String(scope.workspaceId ?? '').trim(),
      trelloWorkspaceName:
        typeof scope.workspaceName === 'string' && scope.workspaceName.trim()
          ? scope.workspaceName.trim()
          : undefined,
      boards: memberBoards,
    };
  } catch (err) {
    if (isClassifiedTransientTrelloError(err, ctx.signal)) {
      ctx.onConnectionUnavailable?.();
    }
    return null;
  }
}

export function createTrelloPlugin(deps: TrelloPluginDeps = {}): ServicePlugin {
  const digestSource =
    deps.enableDigestSource === false
      ? undefined
      : (deps.digestSource ??
        createTrelloDigestSource({
          trelloConnection: deps.trelloConnection,
          getAdapter:
            deps.getDigestAdapter ??
            ((serviceName, context) => {
              if (serviceName !== SERVICE_ID) {
                throw makeTrelloError('VALIDATION', `Unexpected service '${serviceName}' in Trello digest source.`);
              }
              return buildTrelloRuntimeAdapter(deps, context);
            }),
        }));
  return {
    id: SERVICE_ID,
    kind: 'native',
    displayName: TRELLO_SERVICE.name,
    description: TRELLO_SERVICE.description,
    ...(digestSource ? { digestSource } : {}),
    ui: {
      category: 'project_management',
      iconKey: SERVICE_ID,
      connectMode: 'oauth2',
      customSettingsComponentKey: 'TrelloConnection',
      customCallbackComponentKey: 'TrelloCallbackView',
    },
    routing: {
      keywords: [...TRELLO_SERVICE.intentKeywords],
      fallbackKeywords: [...TRELLO_SERVICE.fallbackIntentKeywords],
      intentPatterns: [...TRELLO_SERVICE.intentPatterns],
      scopeKey: TRELLO_SERVICE.scopeKey,
    },
    auth: deps.oauth
      ? {
          mode: 'oauth2_pkce',
          issuerVerificationMode: 'dedicated_redirect_uri',
          expectedIssuer: new URL(deps.oauth.authorizationUrl).origin,
          authorizeUrl: deps.oauth.authorizationUrl,
          tokenUrl: deps.oauth.tokenUrl,
          scopes: [...TRELLO_SERVICE.scopes],
          supportsPersonal: true,
          supportsOrganization: true,
        }
      : {
          mode: 'oauth2',
          scopes: [...TRELLO_SERVICE.scopes],
          supportsPersonal: true,
          supportsOrganization: true,
        },
    resolveRuntime: async (ctx: PluginRuntimeContext): Promise<ResolvedPluginRuntime | null> => {
      if (!ctx.userId) return null;
      const scopeId = resolveTrelloScopeId(ctx.workspaceMode, ctx.userId, ctx.workspaceId);
      if (!scopeId) return null;

      const identity = await resolveTrelloIdentity(deps, ctx, scopeId);
      if (!identity) return null;

      const boardIds = [...new Set(identity.boards.map((b) => String(b.boardId).trim()).filter(Boolean))].sort();
      const boardEntries = [...identity.boards]
        .map((b) => ({ boardId: String(b.boardId).trim(), boardName: String(b.boardName ?? '').trim() }))
        .sort((a, b) => a.boardId.localeCompare(b.boardId));
      const scopeHash = computeTrelloScopeHash(scopeId, identity.trelloWorkspaceId, boardIds);
      const authConfigHash = identity.memberId ? computeTrelloIdentityHash(identity.memberId) : undefined;

      const binding: GenericConnectionBinding = {
        pluginId: SERVICE_ID,
        bindingKey: BINDING_KEY,
        credentialId: identity.credentialId,
        identityVersion: 1,
        scopeHash,
        ...(authConfigHash ? { authConfigHash } : {}),
        metadata: {
          ...(identity.memberId ? { memberId: identity.memberId } : {}),
          ...(identity.username ? { username: identity.username } : {}),
          scopeId,
          workspaceMode: ctx.workspaceMode,
          workspaceId: ctx.workspaceMode === 'organization' ? (ctx.workspaceId ?? null) : null,
          trelloWorkspaceId: identity.trelloWorkspaceId,
          ...(identity.trelloWorkspaceName ? { trelloWorkspaceName: identity.trelloWorkspaceName } : {}),
          boardIds,
          boardEntries,
        },
      };

      const toolBindings: Record<string, string> = {};
      for (const tool of ALL_TRELLO_TOOLS) {
        toolBindings[tool.name] = BINDING_KEY;
      }

      return {
        pluginId: SERVICE_ID,
        tools: [...ALL_TRELLO_TOOLS],
        bindings: { [BINDING_KEY]: binding },
        toolBindings,
        createAdapter: async (requestedKey: string, execCtx: PluginExecutionContext) => {
          if (requestedKey !== BINDING_KEY) {
            throw new Error(`Unknown bindingKey '${requestedKey}' for plugin '${SERVICE_ID}'`);
          }
          const adapterCtx: AdapterContext = {
            userId: execCtx.userId,
            workspaceMode: effectiveTrelloScopeMode(execCtx),
            workspaceId: execCtx.workspaceId ?? null,
            phase: execCtx.phase ?? 'execution',
            actorId: execCtx.actorId,
            conversationId: execCtx.conversationId,
            planId: execCtx.planId,
            ...(execCtx.stepLeaseMap !== undefined ? { stepLeaseMap: execCtx.stepLeaseMap } : {}),
            connections: execCtx.connections,
            signal: execCtx.signal,
            bindingKey: BINDING_KEY,
            binding: execCtx.binding ?? binding,
          };
          const inner = await buildTrelloRuntimeAdapter(deps, adapterCtx).catch((error: unknown) => {
            throw toTrelloStepError(error);
          });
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
          error: 'Bạn cần đăng nhập để tải danh sách bảng Trello.',
        };
      }
      if (!deps.credentialRepo || deps.encryptionKey === undefined) {
        return {
          ok: false,
          status: 503,
          code: 'UNCONFIGURED',
          error: 'Dịch vụ Trello chưa sẵn sàng.',
        };
      }
      if (!deps.trelloOAuthClient?.boards || !deps.trelloTokens) {
        return {
          ok: false,
          status: 503,
          code: 'UNCONFIGURED',
          error: 'Dịch vụ Trello chưa sẵn sàng.',
        };
      }
      const cred = await deps.credentialRepo.getPersonalConnectionStatus(SERVICE_ID, ctx.userId);
      if (!cred || cred.status !== 'active') {
        return {
          ok: false,
          status: 400,
          code: 'NOT_CONNECTED',
          error: 'Bạn cần kết nối tài khoản Trello trước.',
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
          error: 'Không đọc được thông tin xác thực Trello.',
        };
      }
      if (typeof dec.refreshToken !== 'string' || !dec.refreshToken.trim()) {
        return {
          ok: false,
          status: 400,
          code: 'RECONNECT_REQUIRED',
          error: 'Trello cần được kết nối lại.',
        };
      }
      try {
        const provider = deps.trelloTokens.forConnection(ctx.userId, cred.id, dec.refreshToken);
        const accessToken = await provider.getAccessToken({
          signal: trelloSignal(10_000, ctx.signal),
        });
        const scope = await loadTeamScope(deps.trelloTeamRepo, ctx.workspaceMode, ctx.userId, ctx.workspaceId);
        const workspaceId = scope?.workspaceId;
        if (!workspaceId) {
          return { ok: true, items: [], truncated: false };
        }
        const boards = await deps.trelloOAuthClient.boards(
          accessToken,
          workspaceId,
          trelloSignal(10_000, ctx.signal),
        );
        const queryLower = typeof ctx.query === 'string' ? ctx.query.trim().toLowerCase() : '';
        const items = boards
          .filter((b: any) => {
            if (b?.member === false || typeof b?.id !== 'string') return false;
            if (!queryLower) return true;
            return String(b.name ?? '').toLowerCase().includes(queryLower);
          })
          .map((b: any) => ({ id: String(b.id), label: String(b.name ?? b.id) }));
        return { ok: true, items, truncated: false };
      } catch (err) {
        if (isTrelloAuthFailure(err)) {
          return {
            ok: false,
            status: 401,
            code: 'RECONNECT_REQUIRED',
            error: 'Trello cần được kết nối lại.',
          };
        }
        return {
          ok: false,
          status: 502,
          code: 'UPSTREAM_UNAVAILABLE',
          error: 'Không tải được danh sách bảng Trello.',
        };
      }
    },
    testConnection: async (ctx) => {
      if (!ctx.userId || !deps.credentialRepo || deps.encryptionKey === undefined) {
        return { healthy: false, message: 'Trello is not configured' };
      }
      const cred = await deps.credentialRepo.getPersonalConnectionStatus(SERVICE_ID, ctx.userId);
      if (!cred || cred.status !== 'active') {
        return { healthy: false, message: 'Trello is not connected' };
      }
      try {
        const dec = decryptCredentials(cred.config, deps.encryptionKey);
        if (typeof dec.refreshToken !== 'string' || !dec.refreshToken.trim()) {
          return { healthy: false, message: 'Trello requires reconnection' };
        }
        if (deps.trelloTokens && deps.trelloOAuthClient?.member) {
          const provider = deps.trelloTokens.forConnection(ctx.userId, cred.id, dec.refreshToken);
          const accessToken = await provider.getAccessToken({
            signal: trelloSignal(10_000, ctx.signal),
          });
          const member = await deps.trelloOAuthClient.member(
            accessToken,
            trelloSignal(10_000, ctx.signal),
          );
          return {
            healthy: Boolean(member?.id && member?.username),
            message: member?.username ? `Connected as ${member.username}` : 'Trello rejected credentials',
          };
        }
        if (deps.trelloConnection) {
          const scopeId = resolveTrelloScopeId(ctx.workspaceMode, ctx.userId, ctx.workspaceId);
          const status = await deps.trelloConnection(ctx.userId, scopeId ?? undefined);
          return {
            healthy: status?.status === 'connected',
            message: status?.status === 'connected' ? 'Connected to Trello' : 'Trello connection is not active',
          };
        }
        return { healthy: false, message: 'Trello verification client unavailable' };
      } catch {
        return { healthy: false, message: 'Trello connection check failed' };
      }
    },
    routes: (routeDeps: PluginRouteDeps): PluginRouteHandler => {
      const factory = deps.createRoutes ?? createTrelloConnectionRoutes;
      const mergedOptions: TrelloConnectionsOptions = {
        jwtSecret: String(routeDeps.jwtSecret ?? deps.routeOptions?.jwtSecret ?? ''),
        sessionRepo: (routeDeps.sessionRepo ?? deps.routeOptions?.sessionRepo) as TrelloConnectionsOptions['sessionRepo'],
        states: (routeDeps.states ?? deps.routeOptions?.states) as TrelloConnectionsOptions['states'],
        credentialRepo: (deps.credentialRepo ?? routeDeps.credentialRepo ?? deps.routeOptions?.credentialRepo) as TrelloConnectionsOptions['credentialRepo'],
        teamRepo: (deps.trelloTeamRepo ?? deps.routeOptions?.teamRepo) as TrelloConnectionsOptions['teamRepo'],
        oauth: deps.oauth ?? deps.routeOptions?.oauth,
        encryptionKey: (deps.encryptionKey ?? routeDeps.encryptionKey ?? deps.routeOptions?.encryptionKey) as string | undefined,
        fetchFn: (routeDeps.fetchFn ?? deps.routeOptions?.fetchFn) as typeof fetch | undefined,
        clock: (routeDeps.authClock ?? deps.routeOptions?.clock) as (() => number) | undefined,
        onConnectionChanged:
          deps.routeOptions?.onConnectionChanged ??
          ((userId: string) => {
            deps.trelloTokens?.clear?.(userId);
            routeDeps.onCredentialsChanged?.(SERVICE_ID, null, userId);
          }),
        conversationOwner: (routeDeps.conversationOwner ?? deps.routeOptions?.conversationOwner) as TrelloConnectionsOptions['conversationOwner'],
        tokens: deps.trelloTokens ?? deps.routeOptions?.tokens,
        adminUserIds: (routeDeps.serviceAdminUserIds ?? deps.routeOptions?.adminUserIds) as string[] | undefined,
        workspaceRepo: (routeDeps.workspaceRepo ?? deps.routeOptions?.workspaceRepo) as TrelloConnectionsOptions['workspaceRepo'],
      };
      return factory(mergedOptions) as unknown as PluginRouteHandler;
    },
  };
}
