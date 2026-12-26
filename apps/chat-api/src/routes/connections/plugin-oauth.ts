import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  ISSUER_KEY_REGEX,
  isIssuerVerificationMode,
  isPlainObject,
  isTokenEndpointAuthMethod,
  isUnsafeObjectKey,
  type ExternalOAuthPublicMeta,
  type IssuerVerificationMode,
} from '@wap/tool-schemas';
import {
  StepError,
  validateExternalOAuth2AuthConfig,
  type AddressPolicyConfig,
  type McpSessionManager,
} from '@wap/tool-adapters';
import { createAuthMiddleware } from '../../auth/jwt.js';
import { NativeGrantSchemaError } from '../../db/repositories/credential-repo.js';
import {
  ExternalConnectorRepoError,
  type ExternalConnectorRepo,
} from '../../db/repositories/external-connector-repo.js';
import type { PluginOAuthStateRow } from '../../db/repositories/plugin-oauth-state-repo.js';
import type { SessionRepo } from '../../db/repositories/session-repo.js';
import type { WorkspaceRepo } from '../../db/repositories/workspace-repo.js';
import {
  ExternalConnectorWorkspaceError,
  createWorkspaceContextMiddleware,
  requireExternalConnectorWorkspace,
} from '../../middleware/workspace-context.js';
import {
  ConnectorCredentialError,
  type ExternalCredentialVault,
} from '../../services/external/credentials.js';
import {
  ConnectorPolicyError,
  assertConnectorPermission,
  type ConnectorActor,
} from '../../services/external/policy.js';
import {
  PluginOAuthEngine,
  PluginOAuthError,
  buildPluginOAuthRedirectUri,
  computeDedicatedIssuerKey,
  readPluginOAuthBrowserCookie,
  type PluginOAuthCallbackRoute,
} from '../../services/plugins/oauth-engine.js';
import { WorkspaceRateLimiter, type WorkspaceRateLimitConfig } from '../workspace-rate-limiter.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLUGIN_ID_REGEX = /^[a-z][a-z0-9_-]{0,63}$/;
const CONVERSATION_RETURN_TO_REGEX =
  /^\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const DEFAULT_OAUTH_RATE_LIMIT = 20;
const DEFAULT_OAUTH_RATE_WINDOW_MS = 10 * 60_000;
const DEFAULT_CALLBACK_TIMEOUT_MS = 20_000;

export interface ExternalOAuthConnectorLike {
  id: string;
  endpointUrl?: string | null;
  baseUrl?: string | null;
  endpointOrigin: string;
  authType: string;
  authConfig: Record<string, unknown>;
}

/**
 * Single source of truth computing public RFC 9700 OAuth2 metadata (hosts, issuerKey,
 * callbackPath, redirectUri, client_secret requirements) for an `oauth2_pkce` connector.
 * Includes `hasClientSecret` ONLY when `options.includeHasClientSecret === true`
 * (never for non-admin organization members per Spec r3 §5.7).
 */
export function buildExternalOAuthPublicMeta(
  connector: ExternalOAuthConnectorLike,
  appBaseUrl: string,
  options?: { includeHasClientSecret?: boolean; hasClientSecret?: boolean },
): ExternalOAuthPublicMeta | undefined {
  if (connector.authType !== 'oauth2_pkce' || !isPlainObject(connector.authConfig)) {
    return undefined;
  }

  const rawAuthUrl = connector.authConfig.authorizationUrl;
  const rawTokenUrl = connector.authConfig.tokenUrl;
  const rawClientId = connector.authConfig.clientId;
  const rawExpectedIssuer = connector.authConfig.expectedIssuer;
  if (
    typeof rawAuthUrl !== 'string' ||
    typeof rawTokenUrl !== 'string' ||
    typeof rawClientId !== 'string' ||
    typeof rawExpectedIssuer !== 'string'
  ) {
    return undefined;
  }

  const clientId = rawClientId.trim();
  const expectedIssuer = rawExpectedIssuer.trim();
  if (!clientId || !expectedIssuer) {
    return undefined;
  }

  const issuerVerificationMode: IssuerVerificationMode = isIssuerVerificationMode(
    connector.authConfig.issuerVerificationMode,
  )
    ? connector.authConfig.issuerVerificationMode
    : 'rfc9207_iss';
  const tokenEndpointAuthMethod = isTokenEndpointAuthMethod(
    connector.authConfig.tokenEndpointAuthMethod,
  )
    ? connector.authConfig.tokenEndpointAuthMethod
    : 'client_secret_post';
  const rotatingRefreshTokens = connector.authConfig.rotatingRefreshTokens !== false;

  try {
    const parsedAuth = new URL(rawAuthUrl.trim());
    const parsedToken = new URL(rawTokenUrl.trim());
    const rawResource = connector.endpointUrl ?? connector.baseUrl ?? connector.endpointOrigin;
    const parsedResource = new URL(rawResource);

    const issuerKey = computeDedicatedIssuerKey({
      expectedIssuer,
      authorizationOrigin: parsedAuth.origin,
      tokenOrigin: parsedToken.origin,
      clientId,
    });

    const { callbackPath, redirectUri } = buildPluginOAuthRedirectUri({
      appBaseUrl,
      issuerVerificationMode,
      pluginId: 'external',
      connectorId: connector.id,
      issuerKey,
    });

    const meta: ExternalOAuthPublicMeta = {
      issuerKey,
      issuerVerificationMode,
      callbackPath,
      redirectUri,
      authorizeHost: parsedAuth.host.toLowerCase(),
      tokenHost: parsedToken.host.toLowerCase(),
      resourceHost: parsedResource.host.toLowerCase(),
      expectedIssuer,
      tokenEndpointAuthMethod,
      rotatingRefreshTokens,
      requiresClientSecret: tokenEndpointAuthMethod !== 'none',
      ...(options?.includeHasClientSecret === true
        ? { hasClientSecret: Boolean(options.hasClientSecret) }
        : {}),
    };
    return meta;
  } catch {
    return undefined;
  }
}

export interface NativePluginOAuthStartContext {
  pluginId: string;
  userId: string;
  sessionId: string;
  workspaceMode: 'personal' | 'organization' | 'legacy';
  workspaceId: string | null;
  existingBrowserCookie: string | null;
  body: Record<string, unknown>;
  oauthEngine: PluginOAuthEngine;
}

export interface NativePluginOAuthCallbackContext {
  pluginId: string;
  verifiedState: PluginOAuthStateRow;
  code: string;
  userId: string;
  sessionId: string;
  signal: AbortSignal;
  oauthEngine: PluginOAuthEngine;
}

export interface NativePluginOAuthHandler {
  start?(ctx: NativePluginOAuthStartContext): Promise<{
    authorizationUrl: string;
    stateExpiresAt: string;
    issuerVerificationMode: IssuerVerificationMode;
    redirectUri: string;
    setCookieHeader: string;
    hosts?: { authorizeHost: string; tokenHost: string; apiHost: string };
  }>;
  handleCallback(ctx: NativePluginOAuthCallbackContext): Promise<Record<string, unknown>>;
}

export interface PluginOAuthRouterOptions {
  jwtSecret: string;
  sessionRepo?: SessionRepo;
  workspaceRepo?: WorkspaceRepo;
  clock?: () => number;
  appBaseUrl?: string;
  isExternalOAuthEnabled: () => boolean;
  oauthEngine?: PluginOAuthEngine;
  nativeOAuthEngine?: PluginOAuthEngine;
  connectorRepo?: Pick<ExternalConnectorRepo, 'getConnectorForOAuth'>;
  vault?: Pick<
    ExternalCredentialVault,
    | 'getActiveSecretForDispatch'
    | 'upsertOAuthGrantFromCallback'
    | 'hasActiveClientSecret'
    | 'getOAuthStartSnapshot'
    | 'getCurrentGrantIdentityVersion'
  >;
  sessionManager?: Pick<McpSessionManager, 'invalidateConnectorSessions'>;
  addressPolicy?: AddressPolicyConfig;
  rateLimit?: WorkspaceRateLimitConfig;
  conversationOwner?: (conversationId: string) => Promise<string | null>;
  nativeHandlers?: ReadonlyMap<string, NativePluginOAuthHandler>;
}

function getScalarParam(param: unknown): string {
  return typeof param === 'string' ? param.trim() : '';
}

function assertBodyObject(rawBody: unknown): Record<string, unknown> {
  if (!isPlainObject(rawBody)) {
    throw new PluginOAuthError(400, 'INVALID_REQUEST_BODY', 'Request body must be a JSON object.', {
      requestSent: false,
    });
  }
  for (const key of Object.getOwnPropertyNames(rawBody)) {
    if (isUnsafeObjectKey(key)) {
      throw new PluginOAuthError(
        400,
        'INVALID_REQUEST_BODY',
        `Unsafe key '${key}' in request body.`,
        { requestSent: false },
      );
    }
  }
  return rawBody;
}

function actorFromReq(req: Request): ConnectorActor {
  const extWs = req.externalWorkspace;
  const userId = req.user?.id ?? extWs?.userId ?? '';
  if (!extWs || !userId) {
    throw new PluginOAuthError(401, 'INVALID_SESSION', 'Authentication required.', {
      requestSent: false,
    });
  }
  if (extWs.mode === 'personal') {
    return {
      userId,
      workspaceMode: 'personal',
      workspaceId: null,
      globalRole: req.user?.role === 'admin' ? 'admin' : 'member',
    };
  }
  return {
    userId,
    workspaceMode: 'organization',
    workspaceId: extWs.workspaceId,
    orgRole: extWs.role,
    membershipStatus: 'active',
    globalRole: req.user?.role === 'admin' ? 'admin' : 'member',
  };
}

function createAbortLinkedToResponse(
  res: Response,
  timeoutMs = DEFAULT_CALLBACK_TIMEOUT_MS,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  res.on('close', onClose);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
  return {
    signal,
    cleanup: () => {
      res.off('close', onClose);
    },
  };
}

function parseCallbackParams(body: Record<string, unknown>): {
  code: string;
  state: string;
  issValues: string[];
} {
  let code = '';
  if (body.codeValues !== undefined) {
    if (
      !Array.isArray(body.codeValues) ||
      body.codeValues.length !== 1 ||
      typeof body.codeValues[0] !== 'string' ||
      !body.codeValues[0].trim() ||
      CONTROL_CHAR_RE.test(body.codeValues[0])
    ) {
      throw new PluginOAuthError(
        400,
        'OAUTH_CALLBACK_INVALID',
        'OAuth callback code parameter is missing, duplicate, or invalid.',
        { requestSent: false },
      );
    }
    code = body.codeValues[0];
    if (body.code !== undefined && body.code !== code) {
      throw new PluginOAuthError(
        400,
        'OAUTH_CALLBACK_INVALID',
        'OAuth callback code parameter is inconsistent.',
        { requestSent: false },
      );
    }
  } else if (typeof body.code === 'string' && body.code.trim() && !CONTROL_CHAR_RE.test(body.code)) {
    code = body.code;
  } else {
    throw new PluginOAuthError(
      400,
      'OAUTH_CALLBACK_INVALID',
      'OAuth callback code parameter is missing or invalid.',
      { requestSent: false },
    );
  }

  let state = '';
  if (body.stateValues !== undefined) {
    if (
      !Array.isArray(body.stateValues) ||
      body.stateValues.length !== 1 ||
      typeof body.stateValues[0] !== 'string' ||
      !body.stateValues[0].trim() ||
      CONTROL_CHAR_RE.test(body.stateValues[0])
    ) {
      throw new PluginOAuthError(
        400,
        'OAUTH_CALLBACK_INVALID',
        'OAuth callback state parameter is missing, duplicate, or invalid.',
        { requestSent: false },
      );
    }
    state = body.stateValues[0];
    if (body.state !== undefined && body.state !== state) {
      throw new PluginOAuthError(
        400,
        'OAUTH_CALLBACK_INVALID',
        'OAuth callback state parameter is inconsistent.',
        { requestSent: false },
      );
    }
  } else if (
    typeof body.state === 'string' &&
    body.state.trim() &&
    !CONTROL_CHAR_RE.test(body.state)
  ) {
    state = body.state;
  } else {
    throw new PluginOAuthError(
      400,
      'OAUTH_CALLBACK_INVALID',
      'OAuth callback state parameter is missing or invalid.',
      { requestSent: false },
    );
  }

  let issValues: string[] = [];
  if (body.issValues !== undefined) {
    if (!Array.isArray(body.issValues)) {
      throw new PluginOAuthError(
        400,
        'OAUTH_CALLBACK_INVALID',
        'OAuth callback issValues must be an array of strings.',
        { requestSent: false },
      );
    }
    for (const item of body.issValues) {
      if (typeof item !== 'string' || CONTROL_CHAR_RE.test(item)) {
        throw new PluginOAuthError(
          400,
          'OAUTH_CALLBACK_INVALID',
          'OAuth callback issValues entries must be clean strings.',
          { requestSent: false },
        );
      }
    }
    issValues = [...body.issValues];

    if (body.iss !== undefined) {
      if (typeof body.iss === 'string') {
        if (
          CONTROL_CHAR_RE.test(body.iss) ||
          issValues.length !== 1 ||
          issValues[0] !== body.iss
        ) {
          throw new PluginOAuthError(
            400,
            'OAUTH_CALLBACK_INVALID',
            'OAuth callback iss parameter is inconsistent with issValues.',
            { requestSent: false },
          );
        }
      } else if (Array.isArray(body.iss)) {
        const matches =
          body.iss.length === issValues.length &&
          body.iss.every(
            (item, idx) =>
              typeof item === 'string' &&
              !CONTROL_CHAR_RE.test(item) &&
              item === issValues[idx],
          );
        if (!matches) {
          throw new PluginOAuthError(
            400,
            'OAUTH_CALLBACK_INVALID',
            'OAuth callback iss parameter is inconsistent with issValues.',
            { requestSent: false },
          );
        }
      } else {
        throw new PluginOAuthError(
          400,
          'OAUTH_CALLBACK_INVALID',
          'OAuth callback iss parameter is invalid.',
          { requestSent: false },
        );
      }
    }
  } else if (body.iss !== undefined) {
    if (typeof body.iss === 'string' && !CONTROL_CHAR_RE.test(body.iss)) {
      issValues = [body.iss];
    } else if (Array.isArray(body.iss)) {
      for (const item of body.iss) {
        if (typeof item !== 'string' || CONTROL_CHAR_RE.test(item)) {
          throw new PluginOAuthError(
            400,
            'OAUTH_CALLBACK_INVALID',
            'OAuth callback iss parameter is invalid.',
            { requestSent: false },
          );
        }
      }
      issValues = [...body.iss];
    } else {
      throw new PluginOAuthError(
        400,
        'OAUTH_CALLBACK_INVALID',
        'OAuth callback iss parameter is invalid.',
        { requestSent: false },
      );
    }
  }

  return { code, state, issValues };
}

function parseConfirmedHosts(raw: unknown): {
  authorizeHost: string;
  tokenHost: string;
  resourceHost: string;
} {
  if (!isPlainObject(raw)) {
    throw new PluginOAuthError(
      400,
      'OAUTH_HOSTS_NOT_CONFIRMED',
      'confirmedHosts with authorizeHost, tokenHost, and resourceHost is required.',
      { requestSent: false },
    );
  }
  const authorizeHost =
    typeof raw.authorizeHost === 'string' ? raw.authorizeHost.trim().toLowerCase() : '';
  const tokenHost = typeof raw.tokenHost === 'string' ? raw.tokenHost.trim().toLowerCase() : '';
  const resourceHost =
    typeof raw.resourceHost === 'string' ? raw.resourceHost.trim().toLowerCase() : '';
  if (!authorizeHost || !tokenHost || !resourceHost) {
    throw new PluginOAuthError(
      400,
      'OAUTH_HOSTS_NOT_CONFIRMED',
      'confirmedHosts must confirm authorizeHost, tokenHost, and resourceHost.',
      { requestSent: false },
    );
  }
  return { authorizeHost, tokenHost, resourceHost };
}

function sendPluginOAuthError(res: Response, err: unknown): void {
  if (err instanceof PluginOAuthError) {
    if (err.clearCookieHeader) {
      res.setHeader('Set-Cookie', err.clearCookieHeader);
    }
    res.status(err.status).json({
      code: err.code,
      error: err.code,
      message: err.message,
      ...(err.oauthError ? { oauthError: err.oauthError } : {}),
    });
    return;
  }

  if (
    err instanceof NativeGrantSchemaError ||
    err instanceof ExternalConnectorWorkspaceError ||
    err instanceof ExternalConnectorRepoError ||
    err instanceof ConnectorPolicyError ||
    err instanceof ConnectorCredentialError
  ) {
    res.status(err.status).json({
      code: err.code,
      error: err.code,
      message: err.message,
    });
    return;
  }

  if (err instanceof StepError) {
    const status =
      typeof err.statusCode === 'number'
        ? err.statusCode
        : err.category === 'RATE_LIMIT'
          ? 429
          : err.category === 'AUTH_ERROR'
            ? 403
            : err.category === 'NETWORK'
              ? 502
              : 400;
    const code = err.code || 'OAUTH_ERROR';
    res.status(status).json({
      code,
      error: code,
      message: err.message,
    });
    return;
  }

  res.status(500).json({
    code: 'INTERNAL_ERROR',
    error: 'INTERNAL_ERROR',
    message: 'Internal server error',
  });
}

export function createPluginOAuthRouter(options: PluginOAuthRouterOptions): Router {
  const router = Router();
  const limiter = new WorkspaceRateLimiter({
    limit: DEFAULT_OAUTH_RATE_LIMIT,
    windowMs: DEFAULT_OAUTH_RATE_WINDOW_MS,
    ...options.rateLimit,
  });

  const authMiddleware = createAuthMiddleware(options.jwtSecret, {
    sessionRepo: options.sessionRepo,
    clock: options.clock,
  });
  const workspaceContextMiddleware = createWorkspaceContextMiddleware(options.workspaceRepo);
  const externalWorkspaceMiddleware = requireExternalConnectorWorkspace(options.workspaceRepo);

  const noStore = (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    next();
  };

  const ensureUnauthorizedCode = (_req: Request, res: Response, next: NextFunction): void => {
    const origJson = res.json.bind(res);
    res.json = (body: any) =>
      origJson(
        res.statusCode === 401 && body && typeof body === 'object' && !body.code
          ? { ...body, code: 'INVALID_SESSION' }
          : body,
      );
    next();
  };

  const requireLiveSession = (req: Request, res: Response, next: NextFunction): void => {
    const sid = req.user?.sid;
    if (!req.user?.id || !sid || !UUID_REGEX.test(sid)) {
      res.status(401).json({
        code: 'INVALID_SESSION',
        error: 'INVALID_SESSION',
        message: 'Active authentication session is required.',
      });
      return;
    }
    next();
  };

  const rateLimit =
    (action: string) =>
    (req: Request, res: Response, next: NextFunction): void => {
      const actorId = req.user?.id;
      if (!actorId) {
        res.status(401).json({
          code: 'INVALID_SESSION',
          error: 'INVALID_SESSION',
          message: 'Authentication required.',
        });
        return;
      }
      const check = limiter.check(actorId, action);
      if (!check.allowed) {
        res.setHeader('Retry-After', String(check.retryAfter ?? 60));
        res.status(429).json({
          code: 'TOO_MANY_REQUESTS',
          error: 'TOO_MANY_REQUESTS',
          message: 'TOO_MANY_REQUESTS',
        });
        return;
      }
      next();
    };

  const resolveSafeReturnTo = async (
    rawReturnTo: unknown,
    userId: string,
  ): Promise<string | null> => {
    if (rawReturnTo === undefined || rawReturnTo === null) {
      return null;
    }
    if (typeof rawReturnTo !== 'string' || CONTROL_CHAR_RE.test(rawReturnTo)) {
      throw new PluginOAuthError(400, 'RETURN_TO_INVALID', 'Invalid returnTo target.', {
        requestSent: false,
      });
    }
    const trimmed = rawReturnTo.trim();
    if (
      trimmed === '/settings' ||
      trimmed === '/settings#external-connectors' ||
      trimmed === '/settings#github' ||
      trimmed === '/settings#trello'
    ) {
      return trimmed;
    }
    const convMatch = CONVERSATION_RETURN_TO_REGEX.exec(trimmed);
    if (convMatch) {
      const convId = convMatch[1]!.toLowerCase();
      if (!options.conversationOwner) {
        throw new PluginOAuthError(400, 'RETURN_TO_INVALID', 'Invalid returnTo target.', {
          requestSent: false,
        });
      }
      const ownerId = await options.conversationOwner(convId);
      if (!ownerId || ownerId.toLowerCase() !== userId.toLowerCase()) {
        throw new PluginOAuthError(400, 'RETURN_TO_INVALID', 'Invalid returnTo target.', {
          requestSent: false,
        });
      }
      return `/c/${convId}`;
    }
    throw new PluginOAuthError(400, 'RETURN_TO_INVALID', 'Invalid returnTo target.', {
      requestSent: false,
    });
  };

  const handleCallback = async (
    req: Request,
    res: Response,
    callbackRoute: PluginOAuthCallbackRoute,
  ): Promise<void> => {
    const abortHandle = createAbortLinkedToResponse(res);
    try {
      const isExternalRoute = callbackRoute.kind === 'external_dedicated';
      const isNativeRoute = callbackRoute.kind === 'native_dedicated';
      const activeOAuthEngine = isNativeRoute
        ? (options.nativeOAuthEngine ?? options.oauthEngine)
        : options.oauthEngine;
      const hasNativeHandlers = Boolean(options.nativeHandlers && options.nativeHandlers.size > 0);
      if (isExternalRoute && (!options.isExternalOAuthEnabled() || !options.oauthEngine)) {
        res.status(503).json({
          code: 'EXTERNAL_OAUTH_DISABLED',
          error: 'EXTERNAL_OAUTH_DISABLED',
          message: 'External OAuth2 is disabled.',
        });
        return;
      }
      if (!activeOAuthEngine || (!isNativeRoute && !options.isExternalOAuthEnabled() && !hasNativeHandlers)) {
        res.status(503).json({
          code: 'EXTERNAL_OAUTH_DISABLED',
          error: 'EXTERNAL_OAUTH_DISABLED',
          message: 'External OAuth2 is disabled.',
        });
        return;
      }

      const body = assertBodyObject(req.body);
      const { code, state, issValues } = parseCallbackParams(body);
      const browserCookieToken = readPluginOAuthBrowserCookie(req.headers.cookie);

      const verified = await activeOAuthEngine.consumeCallback({
        userId: req.user!.id,
        sessionId: req.user!.sid!,
        code,
        state,
        browserCookieToken,
        issValues,
        callbackRoute,
      });

      if (verified.clearCookieHeader) {
        res.setHeader('Set-Cookie', verified.clearCookieHeader);
      }

      const stateRow = verified.state;
      if (stateRow.plugin_id === 'external') {
        if (
          !options.isExternalOAuthEnabled() ||
          !options.connectorRepo ||
          !options.vault ||
          !stateRow.connector_id
        ) {
          res.status(503).json({
            code: 'EXTERNAL_OAUTH_DISABLED',
            error: 'EXTERNAL_OAUTH_DISABLED',
            message: 'External OAuth2 is disabled.',
          });
          return;
        }

        if (
          typeof stateRow.expected_grant_identity_version !== 'number' ||
          !Number.isSafeInteger(stateRow.expected_grant_identity_version) ||
          stateRow.expected_grant_identity_version < 0
        ) {
          res.status(409).json({
            code: 'OAUTH_GRANT_SUPERSEDED',
            error: 'OAUTH_GRANT_SUPERSEDED',
            message: 'OAuth state is missing a valid grant identity version binding.',
          });
          return;
        }
        const expectedGrantIdentityVersion = stateRow.expected_grant_identity_version;

        const actor: ConnectorActor = {
          userId: req.user!.id,
          workspaceMode: stateRow.workspace_mode,
          workspaceId: stateRow.workspace_mode === 'organization' ? stateRow.workspace_id : null,
        };

        const connector = await options.connectorRepo.getConnectorForOAuth(
          actor,
          stateRow.connector_id,
          { requireOAuthConnectPermission: true },
        );
        if (!connector) {
          res.status(404).json({
            code: 'CONNECTOR_NOT_FOUND',
            error: 'CONNECTOR_NOT_FOUND',
            message: 'External connector not found.',
          });
          return;
        }

        if (
          connector.status !== 'active' ||
          connector.authType !== 'oauth2_pkce' ||
          connector.authConfigVersion !== stateRow.auth_config_version ||
          connector.authConfigHash !== stateRow.auth_config_hash
        ) {
          res.status(409).json({
            code: 'CONNECTOR_CONFIG_CHANGED',
            error: 'CONNECTOR_CONFIG_CHANGED',
            message: 'Connector OAuth configuration changed before token exchange.',
          });
          return;
        }

        const oauthConfig = validateExternalOAuth2AuthConfig(
          connector.authConfig,
          options.addressPolicy,
        );

        const currentGrantVersion = await options.vault.getCurrentGrantIdentityVersion(
          actor,
          connector.id,
        );
        if (currentGrantVersion !== expectedGrantIdentityVersion) {
          res.status(409).json({
            code: 'OAUTH_GRANT_SUPERSEDED',
            error: 'OAUTH_GRANT_SUPERSEDED',
            message: 'Connector grant was disconnected or superseded before token exchange.',
          });
          return;
        }

        let clientSecret: string | undefined;
        if (oauthConfig.tokenEndpointAuthMethod !== 'none') {
          let clientSecretDispatch;
          try {
            clientSecretDispatch = await options.vault.getActiveSecretForDispatch(
              actor,
              connector.id,
              undefined,
              { credentialKindOverride: 'client_secret' },
            );
          } catch (err) {
            if (
              err instanceof StepError &&
              err.code === 'CREDENTIAL_BINDING_MISMATCH' &&
              err.details?.reason === 'credential_missing_or_inactive'
            ) {
              res.status(400).json({
                code: 'CLIENT_SECRET_REQUIRED',
                error: 'CLIENT_SECRET_REQUIRED',
                message: 'Connector client_secret is required for this OAuth flow.',
              });
              return;
            }
            throw err;
          }

          if (
            clientSecretDispatch.authConfigVersion !== stateRow.auth_config_version ||
            clientSecretDispatch.authConfigHash !== stateRow.auth_config_hash
          ) {
            res.status(409).json({
              code: 'CONNECTOR_CONFIG_CHANGED',
              error: 'CONNECTOR_CONFIG_CHANGED',
              message: 'Connector OAuth configuration changed while loading client_secret.',
            });
            return;
          }

          const rawSecret =
            clientSecretDispatch.secret?.clientSecret ??
            clientSecretDispatch.secret?.client_secret;
          if (typeof rawSecret !== 'string' || rawSecret.trim().length === 0) {
            res.status(400).json({
              code: 'CLIENT_SECRET_REQUIRED',
              error: 'CLIENT_SECRET_REQUIRED',
              message: 'Connector client_secret is empty or invalid.',
            });
            return;
          }
          clientSecret = rawSecret;
        }

        const tokenRes = await options.oauthEngine!.exchangeAuthorizationCode({
          verifiedState: stateRow,
          code,
          tokenUrl: oauthConfig.tokenUrl,
          clientId: oauthConfig.clientId,
          clientSecret,
          tokenEndpointAuthMethod: oauthConfig.tokenEndpointAuthMethod,
          signal: abortHandle.signal,
        });

        const saved = await options.vault.upsertOAuthGrantFromCallback({
          actor,
          connectorId: connector.id,
          secretPayload: {
            accessToken: tokenRes.accessToken,
            ...(tokenRes.refreshToken ? { refreshToken: tokenRes.refreshToken } : {}),
            tokenType: tokenRes.tokenType,
            ...(tokenRes.scope ? { scope: tokenRes.scope } : {}),
          },
          tokenExpiresAt: tokenRes.tokenExpiresAt,
          expectedAuthConfigVersion: stateRow.auth_config_version,
          expectedAuthConfigHash: stateRow.auth_config_hash,
          expectedEndpointOrigin: connector.endpointOrigin,
          expectedGrantIdentityVersion,
        });

        await options.sessionManager?.invalidateConnectorSessions(connector.id);

        res.status(200).json({
          ok: true,
          status: 'active',
          connectorId: connector.id,
          credentialId: saved.id,
          identityVersion: saved.identityVersion,
          returnTo: stateRow.return_to ?? '/settings#external-connectors',
        });
        return;
      }

      const nativeHandler = options.nativeHandlers?.get(stateRow.plugin_id);
      if (!nativeHandler) {
        res.status(404).json({
          code: 'PLUGIN_OAUTH_NOT_SUPPORTED',
          error: 'PLUGIN_OAUTH_NOT_SUPPORTED',
          message: 'Plugin OAuth is not supported.',
        });
        return;
      }

      const nativeResult = await nativeHandler.handleCallback({
        pluginId: stateRow.plugin_id,
        verifiedState: stateRow,
        code,
        userId: req.user!.id,
        sessionId: req.user!.sid!,
        signal: abortHandle.signal,
        oauthEngine: activeOAuthEngine,
      });
      res.status(200).json(nativeResult);
    } catch (err) {
      sendPluginOAuthError(res, err);
    } finally {
      abortHandle.cleanup();
    }
  };

  // 1. POST /api/connections/external/:connectorId/oauth/start
  router.post(
    '/external/:connectorId/oauth/start',
    noStore,
    ensureUnauthorizedCode,
    authMiddleware,
    requireLiveSession,
    workspaceContextMiddleware,
    externalWorkspaceMiddleware,
    rateLimit('oauth_start'),
    async (req: Request, res: Response): Promise<void> => {
      try {
        if (
          !options.isExternalOAuthEnabled() ||
          !options.oauthEngine ||
          !options.connectorRepo ||
          !options.vault
        ) {
          res.status(503).json({
            code: 'EXTERNAL_OAUTH_DISABLED',
            error: 'EXTERNAL_OAUTH_DISABLED',
            message: 'External OAuth2 is disabled.',
          });
          return;
        }

        const connectorId = getScalarParam(req.params.connectorId);
        if (!UUID_REGEX.test(connectorId)) {
          throw new PluginOAuthError(400, 'INVALID_CONNECTOR_ID', 'Invalid connectorId.', {
            requestSent: false,
          });
        }

        const body = assertBodyObject(req.body);
        const confirmedHosts = parseConfirmedHosts(body.confirmedHosts);
        const actor = actorFromReq(req);
        const returnTo = await resolveSafeReturnTo(body.returnTo, actor.userId);

        const connector = await options.connectorRepo.getConnectorForOAuth(actor, connectorId, {
          requireOAuthConnectPermission: true,
        });
        if (!connector) {
          res.status(404).json({
            code: 'CONNECTOR_NOT_FOUND',
            error: 'CONNECTOR_NOT_FOUND',
            message: 'External connector not found.',
          });
          return;
        }

        const connectAction =
          connector.authOwnership === 'per_member'
            ? 'manage_member_grant'
            : 'manage_shared_secret';
        assertConnectorPermission(
          actor,
          {
            id: connector.id,
            ownerType: connector.ownerType,
            workspaceId: connector.workspaceId,
            ownerUserId: connector.ownerUserId,
            authOwnership: connector.authOwnership,
            status: connector.status,
          },
          connectAction,
          connectAction === 'manage_member_grant' ? actor.userId : undefined,
        );

        if (connector.status !== 'active') {
          res.status(409).json({
            code: 'CONNECTOR_NOT_ACTIVE',
            error: 'CONNECTOR_NOT_ACTIVE',
            message: 'Cannot start OAuth while connector is not active.',
          });
          return;
        }
        if (connector.authType !== 'oauth2_pkce') {
          res.status(400).json({
            code: 'OAUTH_NOT_CONFIGURED',
            error: 'OAUTH_NOT_CONFIGURED',
            message: 'Connector is not configured for oauth2_pkce authentication.',
          });
          return;
        }

        const oauthConfig = validateExternalOAuth2AuthConfig(
          connector.authConfig,
          options.addressPolicy,
        );
        const expectedAuthorizeHost = new URL(oauthConfig.authorizationUrl).host.toLowerCase();
        const expectedTokenHost = new URL(oauthConfig.tokenUrl).host.toLowerCase();
        const expectedResourceHost = new URL(
          connector.endpointUrl ?? connector.baseUrl ?? connector.endpointOrigin,
        ).host.toLowerCase();

        if (
          confirmedHosts.authorizeHost !== expectedAuthorizeHost ||
          confirmedHosts.tokenHost !== expectedTokenHost ||
          confirmedHosts.resourceHost !== expectedResourceHost
        ) {
          res.status(400).json({
            code: 'OAUTH_HOSTS_NOT_CONFIRMED',
            error: 'OAUTH_HOSTS_NOT_CONFIRMED',
            message: 'Confirmed OAuth hostnames do not match the live connector configuration.',
          });
          return;
        }

        const startSnapshot = await options.vault.getOAuthStartSnapshot(actor, connector.id);
        if (
          startSnapshot.authConfigVersion !== connector.authConfigVersion ||
          startSnapshot.authConfigHash !== connector.authConfigHash ||
          startSnapshot.endpointOrigin !== connector.endpointOrigin
        ) {
          res.status(409).json({
            code: 'CONNECTOR_CONFIG_CHANGED',
            error: 'CONNECTOR_CONFIG_CHANGED',
            message: 'Connector configuration changed before OAuth flow started.',
          });
          return;
        }

        if (oauthConfig.tokenEndpointAuthMethod !== 'none' && !startSnapshot.hasActiveClientSecret) {
          res.status(400).json({
            code: 'CLIENT_SECRET_REQUIRED',
            error: 'CLIENT_SECRET_REQUIRED',
            message: 'Connector client_secret must be configured before starting OAuth.',
          });
          return;
        }

        const started = await options.oauthEngine.startAuthorization({
          pluginId: 'external',
          connectorId: connector.id,
          workspaceMode: actor.workspaceMode as 'personal' | 'organization',
          workspaceId: actor.workspaceMode === 'organization' ? actor.workspaceId : null,
          userId: actor.userId,
          sessionId: req.user!.sid!,
          authorizationUrl: oauthConfig.authorizationUrl,
          tokenUrl: oauthConfig.tokenUrl,
          ...(oauthConfig.revokeUrl ? { revokeUrl: oauthConfig.revokeUrl } : {}),
          clientId: oauthConfig.clientId,
          scopes: oauthConfig.scopes,
          issuerVerificationMode: oauthConfig.issuerVerificationMode,
          expectedIssuer: oauthConfig.expectedIssuer,
          authConfigHash: startSnapshot.authConfigHash,
          authConfigVersion: startSnapshot.authConfigVersion,
          expectedGrantIdentityVersion: startSnapshot.grantIdentityVersion,
          existingBrowserCookie: readPluginOAuthBrowserCookie(req.headers.cookie),
          returnTo,
        });

        res.setHeader('Set-Cookie', started.setCookieHeader);
        res.status(200).json({
          authorizationUrl: started.authorizationUrl,
          stateExpiresAt: started.expiresAt.toISOString(),
          issuerVerificationMode: oauthConfig.issuerVerificationMode,
          redirectUri: started.redirectUri,
          confirmedHosts: {
            authorizeHost: expectedAuthorizeHost,
            tokenHost: expectedTokenHost,
            resourceHost: expectedResourceHost,
          },
        });
      } catch (err) {
        sendPluginOAuthError(res, err);
      }
    },
  );

  // 2. POST /api/connections/oauth/callback (shared RFC 9207 iss callback)
  router.post(
    '/oauth/callback',
    noStore,
    ensureUnauthorizedCode,
    authMiddleware,
    requireLiveSession,
    rateLimit('oauth_callback'),
    async (req: Request, res: Response): Promise<void> => {
      await handleCallback(req, res, { kind: 'shared' });
    },
  );

  // 3. POST /api/connections/external/:connectorId/:issuerKey/callback (dedicated external callback)
  router.post(
    '/external/:connectorId/:issuerKey/callback',
    noStore,
    ensureUnauthorizedCode,
    authMiddleware,
    requireLiveSession,
    rateLimit('oauth_callback'),
    async (req: Request, res: Response): Promise<void> => {
      const connectorId = getScalarParam(req.params.connectorId);
      const issuerKey = getScalarParam(req.params.issuerKey);
      if (!UUID_REGEX.test(connectorId) || !ISSUER_KEY_REGEX.test(issuerKey)) {
        res.status(400).json({
          code: 'OAUTH_CALLBACK_ROUTE_MISMATCH',
          error: 'OAUTH_CALLBACK_ROUTE_MISMATCH',
          message: 'Invalid dedicated OAuth callback connectorId or issuerKey.',
        });
        return;
      }
      await handleCallback(req, res, {
        kind: 'external_dedicated',
        connectorId: connectorId.toLowerCase(),
        issuerKey,
      });
    },
  );

  // 4. POST /api/connections/native/:pluginId/oauth/start (Phase 5 generic hook)
  router.post(
    '/native/:pluginId/oauth/start',
    noStore,
    ensureUnauthorizedCode,
    authMiddleware,
    requireLiveSession,
    workspaceContextMiddleware,
    rateLimit('oauth_start'),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const pluginId = getScalarParam(req.params.pluginId);
        if (!PLUGIN_ID_REGEX.test(pluginId) || pluginId === 'external') {
          throw new PluginOAuthError(400, 'INVALID_PLUGIN_ID', 'Invalid pluginId.', {
            requestSent: false,
          });
        }
        const handler = options.nativeHandlers?.get(pluginId);
        const nativeEngine = options.nativeOAuthEngine ?? options.oauthEngine;
        if (!handler || typeof handler.start !== 'function' || !nativeEngine) {
          res.status(404).json({
            code: 'PLUGIN_OAUTH_NOT_SUPPORTED',
            error: 'PLUGIN_OAUTH_NOT_SUPPORTED',
            message: 'Plugin OAuth is not supported.',
          });
          return;
        }
        const body = req.body === undefined ? {} : assertBodyObject(req.body);
        const started = await handler.start({
          pluginId,
          userId: req.user!.id,
          sessionId: req.user!.sid!,
          workspaceMode: req.workspace?.mode ?? 'legacy',
          workspaceId: req.workspace?.workspaceId ?? null,
          existingBrowserCookie: readPluginOAuthBrowserCookie(req.headers.cookie),
          body,
          oauthEngine: nativeEngine,
        });
        res.setHeader('Set-Cookie', started.setCookieHeader);
        res.status(200).json({
          authorizationUrl: started.authorizationUrl,
          stateExpiresAt: started.stateExpiresAt,
          issuerVerificationMode: started.issuerVerificationMode,
          redirectUri: started.redirectUri,
          ...(started.hosts ? { hosts: started.hosts } : {}),
        });
      } catch (err) {
        sendPluginOAuthError(res, err);
      }
    },
  );

  // 5. POST /api/connections/native/:pluginId/:issuerKey/callback (Phase 5 generic hook)
  router.post(
    '/native/:pluginId/:issuerKey/callback',
    noStore,
    ensureUnauthorizedCode,
    authMiddleware,
    requireLiveSession,
    rateLimit('oauth_callback'),
    async (req: Request, res: Response): Promise<void> => {
      const pluginId = getScalarParam(req.params.pluginId);
      const issuerKey = getScalarParam(req.params.issuerKey);
      if (!PLUGIN_ID_REGEX.test(pluginId) || pluginId === 'external' || !ISSUER_KEY_REGEX.test(issuerKey)) {
        res.status(400).json({
          code: 'OAUTH_CALLBACK_ROUTE_MISMATCH',
          error: 'OAUTH_CALLBACK_ROUTE_MISMATCH',
          message: 'Invalid native OAuth callback pluginId or issuerKey.',
        });
        return;
      }
      if (!options.nativeHandlers?.has(pluginId)) {
        res.status(404).json({
          code: 'PLUGIN_OAUTH_NOT_SUPPORTED',
          error: 'PLUGIN_OAUTH_NOT_SUPPORTED',
          message: 'Plugin OAuth is not supported.',
        });
        return;
      }
      await handleCallback(req, res, {
        kind: 'native_dedicated',
        pluginId,
        issuerKey,
      });
    },
  );

  return router;
}
