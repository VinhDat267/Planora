import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  isPlainObject,
  isUnsafeObjectKey,
  type CredentialBinding,
  type ExternalAuthType,
  type ExternalStaticAuthType,
} from '@wap/tool-schemas';
import {
  McpSessionManager,
  McpStreamableHttpDriver,
  SafeHttpClient,
  StepError,
  assertSupportedExternalAuthType,
  compileOpenApi,
  toPublicExternalAuthSummary,
  type AddressPolicyConfig,
  type VerifiedStaticCredential,
} from '@wap/tool-adapters';
import {
  ExternalConnectorRepoError,
  type DiscoveredConnectorToolInput,
  type ExternalConnectorDto,
  type ExternalConnectorRepo,
  type SyncExpectedCredential,
  type UpdateConnectorConfigPatch,
} from '../db/repositories/external-connector-repo.js';
import { ExternalConnectorWorkspaceError } from '../middleware/workspace-context.js';
import {
  ConnectorCredentialError,
  type CredentialKind,
  type ExternalCredentialVault,
} from '../services/external/credentials.js';
import {
  ConnectorPolicyError,
  type ConnectorActor,
  type ConnectorDriverType,
  type ConnectorRiskLevel,
  type ConnectorSideEffect,
} from '../services/external/policy.js';
import type {
  LeaseTokenManager,
  ManagedAccessToken,
} from '../services/plugins/token-manager.js';
import { buildExternalOAuthPublicMeta } from './connections/plugin-oauth.js';
import { WorkspaceRateLimiter, type WorkspaceRateLimitConfig } from './workspace-rate-limiter.js';

export interface ExternalConnectorsRouterOptions {
  isEnabled: () => boolean;
  isOAuthEnabled?: () => boolean;
  appBaseUrl?: string;
  connectorRepo?: ExternalConnectorRepo;
  vault?: ExternalCredentialVault;
  tokenManager?: Pick<LeaseTokenManager, 'access'>;
  httpClient?: SafeHttpClient;
  sessionManager?: McpSessionManager;
  addressPolicy?: AddressPolicyConfig;
  rateLimit?: WorkspaceRateLimitConfig;
  extraReservedSlugs?: Iterable<string>;
}

const DEFAULT_ROUTE_LIMIT = 10;
const DEFAULT_ROUTE_WINDOW_MS = 10 * 60_000;
const DEFAULT_APP_BASE_URL = 'http://127.0.0.1:5174';
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

function canSeeClientSecret(actor: ConnectorActor): boolean {
  return actor.workspaceMode === 'personal' || actor.orgRole === 'admin';
}

function validateClientSecretPayload(rawPayload: unknown): { clientSecret: string } {
  if (!isPlainObject(rawPayload)) {
    throw new ConnectorCredentialError(
      400,
      'INVALID_SECRET_PAYLOAD',
      'client_secret payload must be a JSON object with a non-empty clientSecret string.',
    );
  }
  for (const key of Object.getOwnPropertyNames(rawPayload)) {
    if (isUnsafeObjectKey(key)) {
      throw new ConnectorCredentialError(
        400,
        'INVALID_SECRET_PAYLOAD',
        `Unsafe key '${key}' in secret payload.`,
      );
    }
  }
  const rawSecret = rawPayload.clientSecret;
  if (typeof rawSecret !== 'string' || CONTROL_CHAR_RE.test(rawSecret)) {
    throw new ConnectorCredentialError(
      400,
      'INVALID_SECRET_PAYLOAD',
      'clientSecret must be a non-empty string without control characters.',
    );
  }
  const trimmed = rawSecret.trim();
  if (!trimmed) {
    throw new ConnectorCredentialError(
      400,
      'INVALID_SECRET_PAYLOAD',
      'clientSecret must be a non-empty string.',
    );
  }
  return { clientSecret: trimmed };
}

function getScalarParam(param: unknown): string {
  if (typeof param === 'string') return param.trim();
  return '';
}

function actorFromReq(req: Request): ConnectorActor {
  const extWs = req.externalWorkspace;
  const userId = req.user?.id ?? extWs?.userId ?? '';
  if (!extWs || !userId) {
    throw new ExternalConnectorWorkspaceError(401 as any, 'AUTH_REQUIRED', 'Authentication required.');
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

function sendConnectorError(res: Response, err: unknown): void {
  if (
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
    const code = err.code || 'EXTERNAL_CONNECTOR_ERROR';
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

function assertBodyObject(rawBody: unknown): Record<string, unknown> {
  if (!isPlainObject(rawBody)) {
    throw new ExternalConnectorRepoError(400, 'INVALID_REQUEST_BODY', 'Request body must be a JSON object.');
  }
  for (const key of Object.getOwnPropertyNames(rawBody)) {
    if (isUnsafeObjectKey(key)) {
      throw new ExternalConnectorRepoError(400, 'INVALID_REQUEST_BODY', `Unsafe key '${key}' in request body.`);
    }
  }
  return rawBody;
}

function parseOptionalTokenExpiry(raw: unknown): Date | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (raw instanceof Date) return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  throw new ConnectorCredentialError(400, 'INVALID_TOKEN_EXPIRY', 'tokenExpiresAt must be an ISO date string or null.');
}

function createAbortLinkedToResponse(res: Response, timeoutMs = 30_000): {
  signal: AbortSignal;
  cleanup: () => void;
} {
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

export function createExternalConnectorsRouter(options: ExternalConnectorsRouterOptions): Router {
  const router = Router();
  const limiter = new WorkspaceRateLimiter({
    limit: DEFAULT_ROUTE_LIMIT,
    windowMs: DEFAULT_ROUTE_WINDOW_MS,
    ...options.rateLimit,
  });
  const isOAuthEnabled = (): boolean => Boolean(options.isEnabled() && options.isOAuthEnabled?.());
  const effectiveAppBaseUrl = options.appBaseUrl || DEFAULT_APP_BASE_URL;

  const resolveHasClientSecret = async (
    actor: ConnectorActor,
    connectorId: string,
  ): Promise<boolean> => {
    if (typeof options.vault?.hasActiveClientSecret === 'function') {
      return options.vault.hasActiveClientSecret(actor, connectorId);
    }
    return false;
  };

  const resolveHasClientSecrets = async (
    actor: ConnectorActor,
    connectorIds: readonly string[],
  ): Promise<Set<string>> => {
    if (connectorIds.length === 0) {
      return new Set<string>();
    }
    if (typeof options.vault?.hasActiveClientSecrets === 'function') {
      return options.vault.hasActiveClientSecrets(actor, connectorIds);
    }
    if (typeof options.vault?.hasActiveClientSecret === 'function') {
      const results = await Promise.all(
        connectorIds.map(async (id) => ({
          id: id.toLowerCase(),
          present: await options.vault!.hasActiveClientSecret(actor, id),
        })),
      );
      return new Set(results.filter((r) => r.present).map((r) => r.id));
    }
    return new Set<string>();
  };

  const buildSummary = (
    connector: ExternalConnectorDto,
    oauthEnabled: boolean,
    includeHasClientSecret: boolean,
    hasClientSecret?: boolean,
  ) => {
    const oauthMeta =
      connector.authType === 'oauth2_pkce'
        ? buildExternalOAuthPublicMeta(
            connector,
            effectiveAppBaseUrl,
            includeHasClientSecret
              ? { includeHasClientSecret: true, hasClientSecret: Boolean(hasClientSecret) }
              : undefined,
          )
        : undefined;
    return toPublicExternalAuthSummary({
      authType: connector.authType,
      authConfig: connector.authConfig,
      redactedTargetUrl: connector.endpointUrl ?? connector.baseUrl ?? undefined,
      oauthEnabled,
      ...(oauthMeta ? { oauthMeta } : {}),
    });
  };

  router.use((_req: Request, res: Response, next: NextFunction) => {
    if (!options.isEnabled() || !options.connectorRepo || !options.vault) {
      res.status(503).json({
        code: 'EXTERNAL_CONNECTORS_DISABLED',
        error: 'EXTERNAL_CONNECTORS_DISABLED',
        message: 'EXTERNAL_CONNECTORS_DISABLED',
      });
      return;
    }
    next();
  });

  const rateLimit = (action: string) => (req: Request, res: Response, next: NextFunction): void => {
    const actorId = req.user?.id;
    if (!actorId) {
      res.status(401).json({
        code: 'AUTH_REQUIRED',
        error: 'AUTH_REQUIRED',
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

  // GET /api/external-connectors
  router.get('/', async (req: Request, res: Response): Promise<void> => {
    try {
      const actor = actorFromReq(req);
      const oauthEnabled = isOAuthEnabled();
      const includeHasClientSecret = canSeeClientSecret(actor);
      const connectors = await options.connectorRepo!.listConnectorsForActor(actor);
      const activeOauthIds = includeHasClientSecret
        ? connectors
            .filter((c) => c.authType === 'oauth2_pkce' && c.status === 'active')
            .map((c) => c.id)
        : [];
      const activeClientSecretIds =
        activeOauthIds.length > 0
          ? await resolveHasClientSecrets(actor, activeOauthIds)
          : new Set<string>();
      const enriched = connectors.map((c) => {
        const hasClientSecret =
          c.authType === 'oauth2_pkce' && includeHasClientSecret
            ? c.status === 'active' && activeClientSecretIds.has(c.id.toLowerCase())
            : undefined;
        return {
          ...c,
          authSummary: buildSummary(c, oauthEnabled, includeHasClientSecret, hasClientSecret),
        };
      });
      res.status(200).json({
        connectors: enriched,
        oauthEnabled,
      });
    } catch (err) {
      sendConnectorError(res, err);
    }
  });

  // GET /api/external-connectors/:id
  router.get('/:id', async (req: Request, res: Response): Promise<void> => {
    try {
      const actor = actorFromReq(req);
      const oauthEnabled = isOAuthEnabled();
      const includeHasClientSecret = canSeeClientSecret(actor);
      const connectorId = getScalarParam(req.params.id);
      const connector = await options.connectorRepo!.getConnectorForActor(actor, connectorId);
      if (!connector) {
        res.status(404).json({
          code: 'CONNECTOR_NOT_FOUND',
          error: 'CONNECTOR_NOT_FOUND',
          message: 'External connector not found.',
        });
        return;
      }
      const [tools, credentials] = await Promise.all([
        options.connectorRepo!.listToolsForConnector(actor, connectorId),
        options.vault!.listCredentialsMetadata(actor, connectorId),
      ]);
      const hasClientSecret =
        connector.authType === 'oauth2_pkce' && includeHasClientSecret
          ? connector.status === 'active' &&
            credentials.some(
              (cred) =>
                cred.credentialKind === 'client_secret' &&
                cred.status === 'active' &&
                cred.boundEndpointOrigin === connector.endpointOrigin &&
                cred.boundAuthConfigHash === connector.authConfigHash,
            )
          : undefined;
      res.status(200).json({
        connector: {
          ...connector,
          authSummary: buildSummary(
            connector,
            oauthEnabled,
            includeHasClientSecret,
            hasClientSecret,
          ),
        },
        tools,
        credentials,
        oauthEnabled,
      });
    } catch (err) {
      sendConnectorError(res, err);
    }
  });

  // POST /api/external-connectors
  router.post('/', rateLimit('crud'), async (req: Request, res: Response): Promise<void> => {
    try {
      const actor = actorFromReq(req);
      const oauthEnabled = isOAuthEnabled();
      const body = assertBodyObject(req.body);
      assertSupportedExternalAuthType(body.authType, { oauthEnabled });

      const created = await options.connectorRepo!.createConnector(actor, {
        slug: body.slug as string,
        displayName: body.displayName as string,
        description: typeof body.description === 'string' ? body.description : undefined,
        driverType: body.driverType as ConnectorDriverType,
        endpointUrl: body.endpointUrl as string | undefined,
        baseUrl: body.baseUrl as string | undefined,
        authType: body.authType,
        authOwnership: body.authOwnership as 'shared' | 'per_member' | undefined,
        authConfig: body.authConfig as Record<string, unknown> | undefined,
        keywords: Array.isArray(body.keywords) ? (body.keywords as string[]) : undefined,
        reservedPluginIds: options.extraReservedSlugs,
        addressPolicy: options.addressPolicy,
      });
      const includeHasClientSecret = canSeeClientSecret(actor);
      res.status(201).json({
        connector: {
          ...created,
          authSummary: buildSummary(created, oauthEnabled, includeHasClientSecret, false),
        },
      });
    } catch (err) {
      sendConnectorError(res, err);
    }
  });

  // PATCH /api/external-connectors/:id
  router.patch('/:id', rateLimit('crud'), async (req: Request, res: Response): Promise<void> => {
    try {
      const actor = actorFromReq(req);
      const oauthEnabled = isOAuthEnabled();
      const connectorId = getScalarParam(req.params.id);
      const body = assertBodyObject(req.body);

      if (body.authType !== undefined) {
        assertSupportedExternalAuthType(body.authType, { oauthEnabled });
      } else if (!oauthEnabled) {
        const existing = await options.connectorRepo!.getConnectorForActor(actor, connectorId);
        if (existing) {
          assertSupportedExternalAuthType(existing.authType, { oauthEnabled });
        }
      }

      const patch: UpdateConnectorConfigPatch = {
        ...(body.displayName !== undefined ? { displayName: body.displayName as string } : {}),
        ...(body.description !== undefined ? { description: body.description as string } : {}),
        ...(body.status !== undefined ? { status: body.status as 'active' | 'paused' | 'error' } : {}),
        ...(body.endpointUrl !== undefined ? { endpointUrl: body.endpointUrl as string } : {}),
        ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl as string } : {}),
        ...(body.authType !== undefined ? { authType: body.authType as ExternalAuthType } : {}),
        ...(body.authOwnership !== undefined
          ? { authOwnership: body.authOwnership as 'shared' | 'per_member' }
          : {}),
        ...(body.authConfig !== undefined
          ? { authConfig: body.authConfig as Record<string, unknown> }
          : {}),
        ...(body.keywords !== undefined ? { keywords: body.keywords as string[] } : {}),
        addressPolicy: options.addressPolicy,
      };

      const updated = await options.connectorRepo!.updateConnectorConfig(actor, connectorId, patch);
      await options.sessionManager?.invalidateConnectorSessions(updated.id);
      const includeHasClientSecret = canSeeClientSecret(actor);
      const hasClientSecret =
        updated.authType === 'oauth2_pkce' && includeHasClientSecret
          ? updated.status === 'active'
            ? await resolveHasClientSecret(actor, updated.id)
            : false
          : undefined;
      res.status(200).json({
        connector: {
          ...updated,
          authSummary: buildSummary(updated, oauthEnabled, includeHasClientSecret, hasClientSecret),
        },
      });
    } catch (err) {
      sendConnectorError(res, err);
    }
  });

  // DELETE /api/external-connectors/:id
  router.delete('/:id', rateLimit('crud'), async (req: Request, res: Response): Promise<void> => {
    try {
      const actor = actorFromReq(req);
      const connectorId = getScalarParam(req.params.id);
      await options.connectorRepo!.deleteConnector(actor, connectorId);
      await options.sessionManager?.invalidateConnectorSessions(connectorId.toLowerCase());
      res.status(200).json({ ok: true, deletedConnectorId: connectorId.toLowerCase() });
    } catch (err) {
      sendConnectorError(res, err);
    }
  });

  // POST /api/external-connectors/:id/sync
  router.post('/:id/sync', rateLimit('sync'), async (req: Request, res: Response): Promise<void> => {
    const abortHandle = createAbortLinkedToResponse(res);
    let ephemeralHttpClient: SafeHttpClient | undefined;
    try {
      const actor = actorFromReq(req);
      const connectorId = getScalarParam(req.params.id);
      const body = req.body === undefined ? {} : assertBodyObject(req.body);

      const snapshot = await options.connectorRepo!.getConnectorForSync(actor, connectorId);
      if (snapshot.driverType !== 'mcp_http' || !snapshot.endpointUrl) {
        throw new ExternalConnectorRepoError(
          400,
          'INVALID_DRIVER_TYPE',
          'MCP sync requires a connector with driverType=mcp_http.',
        );
      }
      if (snapshot.status !== 'active') {
        throw new ExternalConnectorRepoError(
          409,
          'CONNECTOR_SYNC_STALE',
          'External connector must be active to run MCP sync.',
        );
      }
      const oauthEnabled = isOAuthEnabled();
      assertSupportedExternalAuthType(snapshot.authType, { oauthEnabled });

      const httpClient =
        options.httpClient ?? (ephemeralHttpClient = new SafeHttpClient({ policy: options.addressPolicy }));
      const workspaceKey =
        actor.workspaceMode === 'organization'
          ? `org:${actor.workspaceId!.toLowerCase()}`
          : `personal:${actor.userId.toLowerCase()}`;

      const createSyncBindingError = (reason: string): StepError =>
        new StepError({
          message: `External connector sync credential check failed (${reason})`,
          category: 'AUTH_ERROR',
          code: 'CREDENTIAL_BINDING_MISMATCH',
          statusCode: 401,
          retryable: false,
          details: {
            code: 'CREDENTIAL_BINDING_MISMATCH',
            reason,
            requestSent: false,
          },
        });

      const readLiveAccessToken = (secret: Record<string, unknown> | null): string | null => {
        if (!secret || !isPlainObject(secret)) return null;
        for (const key of ['accessToken', 'access_token'] as const) {
          const val = Object.hasOwn(secret, key) ? secret[key] : undefined;
          if (typeof val === 'string' && val.trim().length > 0) {
            return val;
          }
        }
        return null;
      };

      const verifyLiveSyncCredential = async (
        reqSignal: AbortSignal,
        pinnedBinding: CredentialBinding | undefined,
      ): Promise<VerifiedStaticCredential> => {
        if (reqSignal.aborted) {
          throw new StepError({
            message: 'External connector sync aborted before request',
            category: 'NETWORK',
            code: 'ABORTED',
            statusCode: 499,
            retryable: false,
            details: { requestSent: false, aborted: true, code: 'ABORTED' },
          });
        }
        if (!options.isEnabled()) {
          throw new StepError({
            message: 'External connectors are disabled',
            category: 'AUTH_ERROR',
            code: 'EXTERNAL_CONNECTORS_DISABLED',
            statusCode: 503,
            retryable: false,
            details: { requestSent: false, code: 'EXTERNAL_CONNECTORS_DISABLED' },
          });
        }
        if (snapshot.authType === 'oauth2_pkce' && !isOAuthEnabled()) {
          throw new StepError({
            message: 'External OAuth2 is disabled',
            category: 'AUTH_ERROR',
            code: 'EXTERNAL_OAUTH_DISABLED',
            statusCode: 503,
            retryable: false,
            details: { requestSent: false, code: 'EXTERNAL_OAUTH_DISABLED' },
          });
        }

        let liveSnapshot: Awaited<ReturnType<ExternalConnectorRepo['getConnectorForSync']>>;
        try {
          liveSnapshot = await options.connectorRepo!.getConnectorForSync(actor, snapshot.id);
        } catch (err) {
          if (err instanceof ExternalConnectorRepoError || err instanceof ConnectorPolicyError) {
            throw new StepError({
              message: err.message,
              category: 'AUTH_ERROR',
              code: err.code,
              statusCode: err.status,
              retryable: false,
              details: { requestSent: false, code: err.code },
            });
          }
          throw err;
        }

        if (
          liveSnapshot.status !== 'active' ||
          liveSnapshot.driverType !== 'mcp_http' ||
          liveSnapshot.authType !== snapshot.authType ||
          liveSnapshot.endpointUrl !== snapshot.endpointUrl ||
          liveSnapshot.endpointOrigin !== snapshot.endpointOrigin ||
          liveSnapshot.authConfigVersion !== snapshot.authConfigVersion ||
          liveSnapshot.authConfigHash !== snapshot.authConfigHash
        ) {
          throw new StepError({
            message: 'Connector configuration or status changed while discovery sync was running.',
            category: 'AUTH_ERROR',
            code: 'CONNECTOR_SYNC_STALE',
            statusCode: 409,
            retryable: false,
            details: { requestSent: false, code: 'CONNECTOR_SYNC_STALE' },
          });
        }

        if (snapshot.authType === 'none') {
          return {
            authType: 'none',
            authConfig: liveSnapshot.authConfig,
            secret: null,
          };
        }

        if (!pinnedBinding) {
          throw createSyncBindingError('missing_pinned_sync_binding');
        }

        let liveSecret: Awaited<ReturnType<ExternalCredentialVault['getActiveSecretForDispatch']>>;
        try {
          liveSecret = await options.vault!.getActiveSecretForDispatch(
            actor,
            snapshot.id,
            pinnedBinding,
          );
        } catch (err) {
          if (err instanceof StepError) {
            throw err;
          }
          if (
            err instanceof ConnectorCredentialError ||
            err instanceof ConnectorPolicyError ||
            err instanceof ExternalConnectorRepoError
          ) {
            throw new StepError({
              message: err.message,
              category: 'AUTH_ERROR',
              code: err.code,
              statusCode: err.status,
              retryable: false,
              details: { requestSent: false, code: err.code },
            });
          }
          throw err;
        }

        if (snapshot.authType === 'oauth2_pkce') {
          const liveAccessToken = readLiveAccessToken(liveSecret.secret);
          if (!liveAccessToken) {
            throw createSyncBindingError('missing_oauth_access_token');
          }
          return {
            authType: 'bearer',
            authConfig: { headerName: 'Authorization', prefix: 'Bearer' },
            secret: { token: liveAccessToken },
          };
        }

        assertSupportedExternalAuthType(liveSecret.authType, { oauthEnabled: false });
        return {
          authType: liveSecret.authType as ExternalStaticAuthType,
          authConfig: liveSecret.authConfig,
          secret: liveSecret.secret,
        };
      };

      const buildMcpSyncDriver = (params: {
        credentialId: string;
        identityVersion: number;
        authConfigHash: string;
        authConfigVersion: number;
        pinnedBinding?: CredentialBinding;
      }) =>
        new McpStreamableHttpDriver({
          slug: snapshot.slug,
          endpointUrl: snapshot.endpointUrl!,
          connectorId: snapshot.id,
          workspaceKey,
          actorUserId: actor.userId.toLowerCase(),
          credentialId: params.credentialId,
          identityVersion: params.identityVersion,
          authConfigHash: params.authConfigHash,
          authConfigVersion: params.authConfigVersion,
          sessionScope: {
            endpointUrl: snapshot.endpointUrl!,
            endpointOrigin: snapshot.endpointOrigin,
          },
          httpClient,
          sessionManager: options.sessionManager,
          addressPolicy: options.addressPolicy,
          extraReservedSlugs: options.extraReservedSlugs,
          credentialProvider: (reqSignal) =>
            verifyLiveSyncCredential(reqSignal, params.pinnedBinding),
        });

      const expectedCredentialKind: 'shared_secret' | 'member_grant' =
        snapshot.authOwnership === 'per_member' ? 'member_grant' : 'shared_secret';
      let expectedCredential: SyncExpectedCredential | undefined;
      let discovered: Awaited<ReturnType<McpStreamableHttpDriver['discover']>>;

      if (snapshot.authType === 'oauth2_pkce') {
        if (!oauthEnabled || !options.tokenManager) {
          throw new ExternalConnectorRepoError(
            503,
            'EXTERNAL_OAUTH_DISABLED',
            'External OAuth2 is disabled.',
          );
        }
        const tokenScope = {
          kind: 'external' as const,
          actor,
          connectorId: snapshot.id,
        };
        let managed: ManagedAccessToken = await options.tokenManager.access({
          scope: tokenScope,
          signal: abortHandle.signal,
        });
        const pinnedSyncCredentialBinding: CredentialBinding = {
          connectorId: snapshot.id,
          credentialId: managed.credentialId,
          identityVersion: managed.identityVersion,
          endpointOrigin: snapshot.endpointOrigin,
          authConfigHash: snapshot.authConfigHash,
          authConfigVersion: snapshot.authConfigVersion,
        };
        expectedCredential = {
          credentialId: managed.credentialId,
          identityVersion: managed.identityVersion,
          credentialKind: expectedCredentialKind,
          userId: expectedCredentialKind === 'member_grant' ? actor.userId.toLowerCase() : null,
        };
        const driver = buildMcpSyncDriver({
          credentialId: managed.credentialId,
          identityVersion: managed.identityVersion,
          authConfigHash: snapshot.authConfigHash,
          authConfigVersion: snapshot.authConfigVersion,
          pinnedBinding: pinnedSyncCredentialBinding,
        });
        try {
          discovered = await driver.discover(abortHandle.signal);
        } catch (err) {
          if (
            err instanceof StepError &&
            err.category === 'AUTH_ERROR' &&
            err.statusCode === 401 &&
            err.code !== 'CREDENTIAL_BINDING_MISMATCH'
          ) {
            managed = await options.tokenManager.access({
              scope: {
                ...tokenScope,
                expectedBinding: pinnedSyncCredentialBinding,
              },
              signal: abortHandle.signal,
              forceRefresh: true,
              failedAccessTokenHash: managed.accessTokenHash,
            });
            if (
              managed.credentialId.toLowerCase() !==
                pinnedSyncCredentialBinding.credentialId.toLowerCase() ||
              managed.identityVersion !== pinnedSyncCredentialBinding.identityVersion
            ) {
              throw createSyncBindingError('credential_changed_during_sync_refresh');
            }
            await options.sessionManager?.invalidateConnectorSessions(snapshot.id);
            const retryDriver = buildMcpSyncDriver({
              credentialId: managed.credentialId,
              identityVersion: managed.identityVersion,
              authConfigHash: snapshot.authConfigHash,
              authConfigVersion: snapshot.authConfigVersion,
              pinnedBinding: pinnedSyncCredentialBinding,
            });
            discovered = await retryDriver.discover(abortHandle.signal);
          } else {
            throw err;
          }
        }
      } else {
        let credentialId = 'none';
        let identityVersion = 0;
        let authConfigHash = snapshot.authConfigHash;
        let authConfigVersion = snapshot.authConfigVersion;
        let pinnedSyncCredentialBinding: CredentialBinding | undefined;

        if (snapshot.authType !== 'none') {
          const dispatchSecret = await options.vault!.getActiveSecretForDispatch(actor, snapshot.id);
          assertSupportedExternalAuthType(dispatchSecret.authType, { oauthEnabled: false });
          if (dispatchSecret.credentialKind !== expectedCredentialKind) {
            throw createSyncBindingError('credential_kind_mismatch');
          }
          credentialId = dispatchSecret.credentialId;
          identityVersion = dispatchSecret.identityVersion;
          authConfigHash = dispatchSecret.authConfigHash;
          authConfigVersion = dispatchSecret.authConfigVersion;
          pinnedSyncCredentialBinding = {
            connectorId: snapshot.id,
            credentialId: dispatchSecret.credentialId,
            identityVersion: dispatchSecret.identityVersion,
            endpointOrigin: dispatchSecret.endpointOrigin,
            authConfigHash: dispatchSecret.authConfigHash,
            authConfigVersion: dispatchSecret.authConfigVersion,
          };
          expectedCredential = {
            credentialId: dispatchSecret.credentialId,
            identityVersion: dispatchSecret.identityVersion,
            credentialKind: expectedCredentialKind,
            userId: expectedCredentialKind === 'member_grant' ? actor.userId.toLowerCase() : null,
          };
        }

        const driver = buildMcpSyncDriver({
          credentialId,
          identityVersion,
          authConfigHash,
          authConfigVersion,
          pinnedBinding: pinnedSyncCredentialBinding,
        });
        discovered = await driver.discover(abortHandle.signal);
      }
      const discoveredInputs: DiscoveredConnectorToolInput[] = discovered.tools.map((tool) => ({
        toolKey: tool.toolKey,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.definition.inputSchema,
        outputSchema: tool.definition.outputSchema,
        transportSpec: tool.transportSpec,
        serverHints: tool.serverHints,
      }));

      const syncResult = await options.connectorRepo!.syncDiscoveredTools(
        actor,
        snapshot.id,
        discoveredInputs,
        {
          truncated: discovered.truncated,
          requireActiveConnector: true,
          ...(expectedCredential ? { expectedCredential } : {}),
          expectedSyncEpoch:
            body.expectedSyncEpoch !== undefined
              ? (body.expectedSyncEpoch as string | null)
              : snapshot.syncEpoch,
          expectedAuthConfigVersion:
            typeof body.expectedAuthConfigVersion === 'number'
              ? body.expectedAuthConfigVersion
              : snapshot.authConfigVersion,
          expectedEndpointOrigin:
            typeof body.expectedEndpointOrigin === 'string'
              ? body.expectedEndpointOrigin
              : snapshot.endpointOrigin,
          expectedEndpointUrl:
            body.expectedEndpointUrl !== undefined
              ? (body.expectedEndpointUrl as string | null)
              : snapshot.endpointUrl,
          expectedPolicyVersion:
            typeof body.expectedPolicyVersion === 'number'
              ? body.expectedPolicyVersion
              : snapshot.policyVersion,
        },
      );

      res.status(200).json({
        ...syncResult,
        truncated: discovered.truncated,
      });
    } catch (err) {
      sendConnectorError(res, err);
    } finally {
      abortHandle.cleanup();
      await ephemeralHttpClient?.close().catch(() => {});
    }
  });

  // POST /api/external-connectors/:id/import
  router.post('/:id/import', rateLimit('import'), async (req: Request, res: Response): Promise<void> => {
    try {
      const actor = actorFromReq(req);
      const connectorId = getScalarParam(req.params.id);
      const body = assertBodyObject(req.body);
      const specText =
        typeof body.specText === 'string'
          ? body.specText
          : typeof body.spec === 'string'
            ? body.spec
            : '';

      const snapshot = await options.connectorRepo!.getConnectorForSync(actor, connectorId);
      if (snapshot.driverType !== 'openapi_rest' || !snapshot.baseUrl) {
        throw new ExternalConnectorRepoError(
          400,
          'INVALID_DRIVER_TYPE',
          'OpenAPI import requires a connector with driverType=openapi_rest.',
        );
      }
      assertSupportedExternalAuthType(snapshot.authType, { oauthEnabled: isOAuthEnabled() });

      const compiled = compileOpenApi(specText, {
        slug: snapshot.slug,
        baseUrl: new URL(snapshot.baseUrl),
        addressPolicy: options.addressPolicy,
      });

      const discoveredInputs: DiscoveredConnectorToolInput[] = compiled.tools.map((tool) => ({
        toolKey: tool.toolKey,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.definition.inputSchema,
        outputSchema: tool.definition.outputSchema,
        transportSpec: tool.transportSpec,
        serverHints: tool.serverHints,
        httpMethod:
          typeof tool.transportSpec?.method === 'string'
            ? tool.transportSpec.method
            : undefined,
      }));

      const syncResult = await options.connectorRepo!.syncDiscoveredTools(
        actor,
        snapshot.id,
        discoveredInputs,
        {
          truncated: compiled.truncated,
          expectedSyncEpoch:
            body.expectedSyncEpoch !== undefined
              ? (body.expectedSyncEpoch as string | null)
              : snapshot.syncEpoch,
          expectedAuthConfigVersion:
            typeof body.expectedAuthConfigVersion === 'number'
              ? body.expectedAuthConfigVersion
              : snapshot.authConfigVersion,
          expectedEndpointOrigin:
            typeof body.expectedEndpointOrigin === 'string'
              ? body.expectedEndpointOrigin
              : snapshot.endpointOrigin,
          expectedBaseUrl:
            body.expectedBaseUrl !== undefined
              ? (body.expectedBaseUrl as string | null)
              : snapshot.baseUrl,
          expectedPolicyVersion:
            typeof body.expectedPolicyVersion === 'number'
              ? body.expectedPolicyVersion
              : snapshot.policyVersion,
          specUpdate: {
            specSha256: compiled.specSha256,
            rawSpecJson: compiled.sanitizedSpecJson,
          },
        },
      );

      res.status(200).json({
        ...syncResult,
        truncated: compiled.truncated,
        skippedOperations: compiled.skippedOperations,
        specSha256: compiled.specSha256,
      });
    } catch (err) {
      sendConnectorError(res, err);
    }
  });

  // PUT /api/external-connectors/:id/tools/:toolKey/policy
  router.put(
    '/:id/tools/:toolKey/policy',
    rateLimit('policy'),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const actor = actorFromReq(req);
        const connectorId = getScalarParam(req.params.id);
        const toolKey = getScalarParam(req.params.toolKey);
        const body = assertBodyObject(req.body);

        const requestedStatus = body.policyStatus;
        if (requestedStatus === 'disabled' || requestedStatus === 'needs_reapproval') {
          if (
            body.expectedPolicyVersion !== undefined &&
            !Number.isSafeInteger(body.expectedPolicyVersion)
          ) {
            throw new ConnectorPolicyError(
              400,
              'INVALID_POLICY_APPROVAL',
              'expectedPolicyVersion must be a safe integer.',
            );
          }
          const updated = await options.connectorRepo!.setToolStatus(
            actor,
            connectorId,
            toolKey,
            requestedStatus,
            body.expectedPolicyVersion as number | undefined,
          );
          res.status(200).json(updated);
          return;
        }

        if (requestedStatus !== undefined && requestedStatus !== 'enabled') {
          throw new ConnectorPolicyError(
            400,
            'INVALID_POLICY_STATUS',
            `Unsupported policyStatus '${String(requestedStatus)}'.`,
          );
        }

        if (
          typeof body.expectedDefinitionHash !== 'string' ||
          body.expectedDefinitionHash.trim().length === 0 ||
          !Number.isSafeInteger(body.expectedPolicyVersion)
        ) {
          throw new ConnectorPolicyError(
            400,
            'INVALID_POLICY_APPROVAL',
            'expectedDefinitionHash and expectedPolicyVersion are required.',
          );
        }

        const approved = await options.connectorRepo!.approveToolPolicy(
          actor,
          connectorId,
          toolKey,
          {
            expectedDefinitionHash: body.expectedDefinitionHash,
            expectedPolicyVersion: body.expectedPolicyVersion as number,
            sideEffect: body.sideEffect as ConnectorSideEffect,
            riskLevel: body.riskLevel as ConnectorRiskLevel,
            allowPostRead: body.allowPostRead as boolean | undefined,
            paramAllowlists: body.paramAllowlists as Record<string, any> | undefined,
          },
        );
        res.status(200).json(approved);
      } catch (err) {
        sendConnectorError(res, err);
      }
    },
  );

  // PUT /api/external-connectors/:id/credential
  router.put(
    '/:id/credential',
    rateLimit('credential'),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const actor = actorFromReq(req);
        const oauthEnabled = isOAuthEnabled();
        const connectorId = getScalarParam(req.params.id);
        const body = assertBodyObject(req.body);

        if (body.credentialKind === 'client_secret' && !oauthEnabled) {
          assertSupportedExternalAuthType('oauth2_pkce', { oauthEnabled: false });
        }

        const connector = await options.connectorRepo!.getConnectorForActor(actor, connectorId);
        if (!connector) {
          res.status(404).json({
            code: 'CONNECTOR_NOT_FOUND',
            error: 'CONNECTOR_NOT_FOUND',
            message: 'External connector not found.',
          });
          return;
        }
        assertSupportedExternalAuthType(connector.authType, { oauthEnabled });

        let credentialKind: CredentialKind;
        let secretPayload: Record<string, unknown>;
        if (connector.authType === 'oauth2_pkce') {
          if (body.credentialKind !== 'client_secret') {
            throw new ConnectorCredentialError(
              400,
              'OAUTH_MANUAL_GRANT_FORBIDDEN',
              'OAuth2 connectors only accept client_secret via PUT /credential; user grants must be connected via OAuth2 PKCE.',
            );
          }
          credentialKind = 'client_secret';
          secretPayload = validateClientSecretPayload(body.secretPayload);
        } else {
          if (body.credentialKind === 'client_secret') {
            throw new ConnectorCredentialError(
              400,
              'CREDENTIAL_KIND_MISMATCH',
              'client_secret is only valid for oauth2_pkce connectors.',
            );
          }
          credentialKind =
            typeof body.credentialKind === 'string'
              ? (body.credentialKind as CredentialKind)
              : connector.authOwnership === 'per_member'
                ? 'member_grant'
                : 'shared_secret';

          if (credentialKind !== 'shared_secret' && credentialKind !== 'member_grant') {
            throw new ConnectorCredentialError(
              400,
              'CREDENTIAL_KIND_MISMATCH',
              `Unsupported credentialKind '${String(credentialKind)}'.`,
            );
          }
          secretPayload = body.secretPayload as Record<string, unknown>;
        }

        const saved = await options.vault!.upsertSecret(actor, {
          connectorId,
          credentialKind,
          secretPayload,
          tokenExpiresAt: parseOptionalTokenExpiry(body.tokenExpiresAt),
          expectedAuthConfigHash:
            typeof body.expectedAuthConfigHash === 'string'
              ? body.expectedAuthConfigHash
              : undefined,
          expectedAuthConfigVersion:
            typeof body.expectedAuthConfigVersion === 'number'
              ? body.expectedAuthConfigVersion
              : undefined,
          expectedEndpointOrigin:
            typeof body.expectedEndpointOrigin === 'string'
              ? body.expectedEndpointOrigin
              : undefined,
        });

        await options.sessionManager?.invalidateConnectorSessions(saved.connectorId);
        res.status(200).json({ credential: saved });
      } catch (err) {
        sendConnectorError(res, err);
      }
    },
  );

  // DELETE /api/external-connectors/:id/credential
  router.delete(
    '/:id/credential',
    rateLimit('credential'),
    async (req: Request, res: Response): Promise<void> => {
      try {
        const actor = actorFromReq(req);
        const oauthEnabled = isOAuthEnabled();
        const connectorId = getScalarParam(req.params.id);
        const body = req.body === undefined ? {} : assertBodyObject(req.body);
        const rawKind = req.query?.credentialKind ?? body.credentialKind;

        if (rawKind === 'client_secret' && !oauthEnabled) {
          assertSupportedExternalAuthType('oauth2_pkce', { oauthEnabled: false });
        }
        if (
          rawKind !== undefined &&
          rawKind !== 'shared_secret' &&
          rawKind !== 'member_grant' &&
          rawKind !== 'client_secret'
        ) {
          throw new ConnectorCredentialError(
            400,
            'CREDENTIAL_KIND_MISMATCH',
            `Unsupported credentialKind '${String(rawKind)}'.`,
          );
        }

        const connector = await options.connectorRepo!.getConnectorForActor(actor, connectorId);
        if (!connector) {
          res.status(404).json({
            code: 'CONNECTOR_NOT_FOUND',
            error: 'CONNECTOR_NOT_FOUND',
            message: 'External connector not found.',
          });
          return;
        }

        let effectiveKind: CredentialKind | undefined;
        if (connector.authType === 'oauth2_pkce') {
          assertSupportedExternalAuthType(connector.authType, { oauthEnabled });
          effectiveKind =
            rawKind === 'client_secret' ||
            rawKind === 'shared_secret' ||
            rawKind === 'member_grant'
              ? rawKind
              : connector.authOwnership === 'per_member'
                ? 'member_grant'
                : 'shared_secret';
        } else {
          if (rawKind === 'client_secret') {
            throw new ConnectorCredentialError(
              400,
              'CREDENTIAL_KIND_MISMATCH',
              'client_secret is only valid for oauth2_pkce connectors.',
            );
          }
          effectiveKind = rawKind as CredentialKind | undefined;
        }

        const rawTargetUser =
          typeof req.query?.userId === 'string'
            ? req.query.userId
            : typeof body.userId === 'string'
              ? body.userId
              : undefined;

        const revokedCount = await options.vault!.disconnectGrant(actor, connectorId, {
          ...(effectiveKind ? { credentialKind: effectiveKind } : {}),
          ...(rawTargetUser ? { userId: rawTargetUser } : {}),
          reason: 'api_credential_revoked',
        });

        await options.sessionManager?.invalidateConnectorSessions(connectorId.toLowerCase());
        res.status(200).json({ ok: true, revokedCount });
      } catch (err) {
        sendConnectorError(res, err);
      }
    },
  );

  // GET /api/external-connectors/:id/audit
  router.get('/:id/audit', async (req: Request, res: Response): Promise<void> => {
    try {
      const actor = actorFromReq(req);
      const connectorId = getScalarParam(req.params.id);
      const auditLogs = await options.connectorRepo!.listAuditLogsForActor(actor, connectorId);
      res.status(200).json({ auditLogs });
    } catch (err) {
      sendConnectorError(res, err);
    }
  });

  return router;
}
