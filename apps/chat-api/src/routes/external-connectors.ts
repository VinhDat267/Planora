import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  EXTERNAL_OAUTH_ENABLED_IN_PHASE_3,
  isPlainObject,
  isUnsafeObjectKey,
  type ExternalStaticAuthType,
} from '@wap/tool-schemas';
import {
  McpSessionManager,
  McpStreamableHttpDriver,
  SafeHttpClient,
  StepError,
  assertSupportedPhase3AuthType,
  compileOpenApi,
  toPublicExternalAuthSummary,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import {
  ExternalConnectorRepoError,
  type DiscoveredConnectorToolInput,
  type ExternalConnectorRepo,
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
import { WorkspaceRateLimiter, type WorkspaceRateLimitConfig } from './workspace-rate-limiter.js';

export interface ExternalConnectorsRouterOptions {
  isEnabled: () => boolean;
  connectorRepo?: ExternalConnectorRepo;
  vault?: ExternalCredentialVault;
  httpClient?: SafeHttpClient;
  sessionManager?: McpSessionManager;
  addressPolicy?: AddressPolicyConfig;
  rateLimit?: WorkspaceRateLimitConfig;
  extraReservedSlugs?: Iterable<string>;
}

const DEFAULT_ROUTE_LIMIT = 10;
const DEFAULT_ROUTE_WINDOW_MS = 10 * 60_000;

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
      const connectors = await options.connectorRepo!.listConnectorsForActor(actor);
      res.status(200).json({
        connectors: connectors.map((c) => ({
          ...c,
          authSummary: toPublicExternalAuthSummary({
            authType: c.authType,
            authConfig: c.authConfig,
            redactedTargetUrl: c.endpointUrl ?? c.baseUrl ?? undefined,
          }),
        })),
        oauthEnabled: EXTERNAL_OAUTH_ENABLED_IN_PHASE_3,
      });
    } catch (err) {
      sendConnectorError(res, err);
    }
  });

  // GET /api/external-connectors/:id
  router.get('/:id', async (req: Request, res: Response): Promise<void> => {
    try {
      const actor = actorFromReq(req);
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
      res.status(200).json({
        connector: {
          ...connector,
          authSummary: toPublicExternalAuthSummary({
            authType: connector.authType,
            authConfig: connector.authConfig,
            redactedTargetUrl: connector.endpointUrl ?? connector.baseUrl ?? undefined,
          }),
        },
        tools,
        credentials,
        oauthEnabled: EXTERNAL_OAUTH_ENABLED_IN_PHASE_3,
      });
    } catch (err) {
      sendConnectorError(res, err);
    }
  });

  // POST /api/external-connectors
  router.post('/', rateLimit('crud'), async (req: Request, res: Response): Promise<void> => {
    try {
      const actor = actorFromReq(req);
      const body = assertBodyObject(req.body);
      assertSupportedPhase3AuthType(body.authType);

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
      res.status(201).json({ connector: created });
    } catch (err) {
      sendConnectorError(res, err);
    }
  });

  // PATCH /api/external-connectors/:id
  router.patch('/:id', rateLimit('crud'), async (req: Request, res: Response): Promise<void> => {
    try {
      const actor = actorFromReq(req);
      const connectorId = getScalarParam(req.params.id);
      const body = assertBodyObject(req.body);

      if (body.authType !== undefined) {
        assertSupportedPhase3AuthType(body.authType);
      }

      const patch: UpdateConnectorConfigPatch = {
        ...(body.displayName !== undefined ? { displayName: body.displayName as string } : {}),
        ...(body.description !== undefined ? { description: body.description as string } : {}),
        ...(body.status !== undefined ? { status: body.status as 'active' | 'paused' | 'error' } : {}),
        ...(body.endpointUrl !== undefined ? { endpointUrl: body.endpointUrl as string } : {}),
        ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl as string } : {}),
        ...(body.authType !== undefined ? { authType: body.authType as ExternalStaticAuthType } : {}),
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
      res.status(200).json({ connector: updated });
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
      assertSupportedPhase3AuthType(snapshot.authType);

      let credentialId = 'none';
      let identityVersion = 0;
      let authConfigHash = snapshot.authConfigHash;
      let authConfigVersion = snapshot.authConfigVersion;
      let authConfig = snapshot.authConfig;
      let secret: Record<string, unknown> | null = null;

      if (snapshot.authType !== 'none') {
        const dispatchSecret = await options.vault!.getActiveSecretForDispatch(actor, snapshot.id);
        assertSupportedPhase3AuthType(dispatchSecret.authType);
        credentialId = dispatchSecret.credentialId;
        identityVersion = dispatchSecret.identityVersion;
        authConfigHash = dispatchSecret.authConfigHash;
        authConfigVersion = dispatchSecret.authConfigVersion;
        authConfig = dispatchSecret.authConfig;
        secret = dispatchSecret.secret;
      }

      const httpClient =
        options.httpClient ?? (ephemeralHttpClient = new SafeHttpClient({ policy: options.addressPolicy }));
      const workspaceKey =
        actor.workspaceMode === 'organization'
          ? `org:${actor.workspaceId!.toLowerCase()}`
          : `personal:${actor.userId.toLowerCase()}`;

      const driver = new McpStreamableHttpDriver({
        slug: snapshot.slug,
        endpointUrl: snapshot.endpointUrl,
        connectorId: snapshot.id,
        workspaceKey,
        actorUserId: actor.userId.toLowerCase(),
        credentialId,
        identityVersion,
        authConfigHash,
        authConfigVersion,
        sessionScope: {
          endpointUrl: snapshot.endpointUrl,
          endpointOrigin: snapshot.endpointOrigin,
        },
        httpClient,
        sessionManager: options.sessionManager,
        addressPolicy: options.addressPolicy,
        extraReservedSlugs: options.extraReservedSlugs,
        credentialProvider: async () => ({
          authType: snapshot.authType as ExternalStaticAuthType,
          authConfig,
          secret,
        }),
      });

      const discovered = await driver.discover(abortHandle.signal);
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
      assertSupportedPhase3AuthType(snapshot.authType);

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
        const connectorId = getScalarParam(req.params.id);
        const body = assertBodyObject(req.body);

        if (body.credentialKind === 'client_secret') {
          assertSupportedPhase3AuthType('oauth2_pkce');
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
        assertSupportedPhase3AuthType(connector.authType);

        const credentialKind: CredentialKind =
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

        const saved = await options.vault!.upsertSecret(actor, {
          connectorId,
          credentialKind,
          secretPayload: body.secretPayload as Record<string, unknown>,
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
        const connectorId = getScalarParam(req.params.id);
        const body = req.body === undefined ? {} : assertBodyObject(req.body);
        const rawKind = req.query?.credentialKind ?? body.credentialKind;

        if (rawKind === 'client_secret') {
          assertSupportedPhase3AuthType('oauth2_pkce');
        }
        if (
          rawKind !== undefined &&
          rawKind !== 'shared_secret' &&
          rawKind !== 'member_grant'
        ) {
          throw new ConnectorCredentialError(
            400,
            'CREDENTIAL_KIND_MISMATCH',
            `Unsupported credentialKind '${String(rawKind)}'.`,
          );
        }

        const rawTargetUser =
          typeof req.query?.userId === 'string'
            ? req.query.userId
            : typeof body.userId === 'string'
              ? body.userId
              : undefined;

        const revokedCount = await options.vault!.disconnectGrant(actor, connectorId, {
          ...(rawKind ? { credentialKind: rawKind as CredentialKind } : {}),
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
