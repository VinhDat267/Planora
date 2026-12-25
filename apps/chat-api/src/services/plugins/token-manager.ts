import {
  SafeHttpClient,
  StepError,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import {
  isPlainObject,
  isTokenEndpointAuthMethod,
  isUnsafeObjectKey,
  type CredentialBinding,
  type TokenEndpointAuthMethod,
} from '@wap/tool-schemas';
import type {
  CredentialRepo,
  NativeCredentialLookup,
  NativeRefreshLeaseSnapshot,
} from '../../db/repositories/credential-repo.js';
import {
  ConnectorCredentialError,
  type ExternalCredentialVault,
  type RefreshLeaseSnapshot,
} from '../external/credentials.js';
import { ConnectorPolicyError, type ConnectorActor } from '../external/policy.js';
import {
  PluginOAuthError,
  TERMINAL_OAUTH_REFRESH_ERRORS,
  computeSha256Hex,
  executeOAuthTokenRequest,
} from './oauth-engine.js';

const DEFAULT_EXPIRY_SKEW_MS = 60_000;
const DEFAULT_LEASE_TTL_MS = 30_000;
const DEFAULT_REFRESH_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_WAIT_MS = 15_000;
const DEFAULT_WAIT_SCHEDULE_MS: readonly number[] = [50, 100, 200, 400];
const MIN_LEASE_DISPATCH_WINDOW_MS = 50;

export type AcquireAccessTokenScope =
  | {
      kind: 'external';
      actor: ConnectorActor;
      connectorId: string;
      expectedBinding?: CredentialBinding;
    }
  | {
      kind: 'native';
      service: string;
      userId: string | null;
      workspaceId: string | null;
      expectedCredentialId?: string;
    };

export interface AcquireAccessTokenRequest {
  scope: AcquireAccessTokenScope;
  signal: AbortSignal;
  forceRefresh?: boolean;
  /** When true, an active token with a refresh token but unknown (null) expiry is refreshed under lease. */
  refreshIfExpiryUnknown?: boolean;
  failedAccessTokenHash?: string;
}

export interface ManagedAccessToken {
  accessToken: string;
  accessTokenHash: string;
  credentialId: string;
  identityVersion: number;
  tokenExpiresAt: Date | null;
}

export interface NativeOAuthRefreshConfig {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string | null;
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  /** Trusted internal config only (default 'form'). */
  tokenRequestEncoding?: 'form' | 'json';
  rotatingRefreshTokens?: boolean;
  /** When true, a 200 refresh response that omits a non-empty replacement refresh_token invalidates only the leased grant instead of reusing the consumed token. */
  requireReplacementRefreshToken?: boolean;
}

export type NativeOAuthRefreshConfigResolver = (scope: {
  service: string;
  userId: string | null;
  workspaceId: string | null;
}) =>
  | Promise<NativeOAuthRefreshConfig | null | undefined>
  | NativeOAuthRefreshConfig
  | null
  | undefined;

export interface CurrentTokenSnapshot {
  credentialId: string;
  identityVersion: number;
  status: 'active' | 'reconnect_required' | 'revoked' | 'missing';
  accessToken: string | null;
  refreshToken: string | null;
  tokenExpiresAt: Date | null;
  refreshState?: 'idle' | 'refreshing';
  leaseExpired?: boolean;
}

export interface AcquiredRefreshLease {
  credentialId: string;
  identityVersion: number;
  refreshAttemptId: string;
  leaseExpiresAt: Date;
  dbClockSkewMs?: number;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string | null;
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  tokenRequestEncoding?: 'form' | 'json';
  rotatingRefreshTokens: boolean;
  requireReplacementRefreshToken?: boolean;
  refreshToken: string;
  existingPayload: Record<string, unknown>;
  /** Authoritative access token read under row lock at lease acquisition (when available). */
  currentAccessToken?: string | null;
  /** Authoritative expiry read under row lock at lease acquisition (when available). */
  currentTokenExpiresAt?: Date | null;
  opaque?: unknown;
}

export interface AcquireLeaseOptions {
  /**
   * Optional predicate evaluated atomically under the store's row lock (`FOR UPDATE`)
   * before transitioning `refresh_state` to `'refreshing'`. Return `false` if a peer
   * already committed a usable token, skipping lease acquisition cleanly.
   */
  shouldAcquireLease?: (lockedSnapshot: CurrentTokenSnapshot) => boolean;
}

export type AcquireLeaseResult =
  | { kind: 'acquired'; lease: AcquiredRefreshLease }
  | { kind: 'already_fresh'; peerUpdated?: boolean }
  | { kind: 'lease_active' }
  | { kind: 'lease_expired'; credentialId?: string }
  | { kind: 'inactive_or_missing' };

export interface TokenLeaseStore {
  readCurrent(scope: AcquireAccessTokenScope): Promise<CurrentTokenSnapshot>;
  acquireLease(
    scope: AcquireAccessTokenScope,
    leaseTtlMs: number,
    options?: AcquireLeaseOptions,
  ): Promise<AcquireLeaseResult>;
  commitRefresh(
    scope: AcquireAccessTokenScope,
    lease: AcquiredRefreshLease,
    nextPayload: Record<string, unknown>,
    tokenExpiresAt: Date | null,
  ): Promise<{ committed: boolean }>;
  invalidateOnAuthError(
    scope: AcquireAccessTokenScope,
    lease: AcquiredRefreshLease,
    reason?: string,
  ): Promise<{ action: 'invalidated' | 'noop' }>;
  releaseOrInvalidateOnFailure(
    scope: AcquireAccessTokenScope,
    lease: AcquiredRefreshLease,
    options: { rotatingRefreshTokens: boolean; reason: string },
  ): Promise<{ action: 'invalidated' | 'released' | 'noop' }>;
  cleanupExpiredLease(
    scope: AcquireAccessTokenScope,
    credentialId?: string,
  ): Promise<{ action: 'invalidated' | 'released' | 'active_lease' | 'noop' }>;
}

export interface LeaseTokenManagerOptions {
  externalVault?: ExternalCredentialVault;
  credentialRepo?: CredentialRepo;
  nativeOAuthConfig?: NativeOAuthRefreshConfigResolver;
  /** Optional custom store injection for deterministic unit tests */
  externalStore?: TokenLeaseStore;
  nativeStore?: TokenLeaseStore;
  httpClient: SafeHttpClient;
  addressPolicy?: AddressPolicyConfig;
  clock?: () => number;
  expirySkewMs?: number;
  leaseTtlMs?: number;
  refreshHttpTimeoutMs?: number;
  maxWaitMs?: number;
  waitScheduleMs?: readonly number[];
}

function readTokenString(
  payload: Record<string, unknown> | null | undefined,
  keys: readonly string[],
): string | null {
  if (!payload || !isPlainObject(payload)) {
    return null;
  }
  for (const key of keys) {
    if (!Object.hasOwn(payload, key)) continue;
    const value = payload[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

function parseOptionalExpiryDate(raw: unknown): Date | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? raw : null;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const d = new Date(raw);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const d = new Date(raw);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  return null;
}

function readNativeExpiry(payload: Record<string, unknown>): Date | null {
  for (const key of ['tokenExpiresAt', 'accessTokenExpiresAt', 'expiresAt'] as const) {
    if (!Object.hasOwn(payload, key)) continue;
    const parsed = parseOptionalExpiryDate(payload[key]);
    if (parsed) return parsed;
  }
  return null;
}

function createAbortedError(): StepError {
  return new StepError({
    message: 'Access token acquisition was aborted.',
    category: 'NETWORK',
    code: 'OAUTH_REQUEST_ABORTED',
    statusCode: 499,
    retryable: false,
    details: { requestSent: false, aborted: true },
  });
}

function createReconnectRequiredError(message: string, oauthError?: string): StepError {
  return new StepError({
    message,
    category: 'AUTH_ERROR',
    code: 'OAUTH_RECONNECT_REQUIRED',
    statusCode: 401,
    retryable: false,
    details: {
      requestSent: false,
      ...(oauthError ? { oauthError } : {}),
    },
  });
}

function createTransientRefreshError(message: string): StepError {
  return new StepError({
    message,
    category: 'NETWORK',
    code: 'OAUTH_REFRESH_TRANSIENT_ERROR',
    statusCode: 502,
    retryable: true,
    details: { requestSent: false },
  });
}

function createWaitTimeoutError(): StepError {
  return new StepError({
    message: 'Timed out waiting for OAuth token refresh lease.',
    category: 'NETWORK',
    code: 'OAUTH_REFRESH_WAIT_TIMEOUT',
    statusCode: 504,
    retryable: true,
    details: { requestSent: false },
  });
}

function createLeaseExpiredBeforeDispatchError(): StepError {
  return new StepError({
    message: 'OAuth refresh lease expired before token request dispatch.',
    category: 'NETWORK',
    code: 'OAUTH_REFRESH_LEASE_EXPIRED',
    statusCode: 503,
    retryable: true,
    details: { requestSent: false, code: 'OAUTH_REFRESH_LEASE_EXPIRED' },
  });
}

function mapStoreErrorToStepError(err: unknown): StepError {
  if (err instanceof StepError) {
    return err;
  }
  if (err instanceof ConnectorPolicyError || err instanceof ConnectorCredentialError) {
    const category = err.status === 400 ? 'VALIDATION' : 'AUTH_ERROR';
    return new StepError({
      message: err.message,
      category,
      code: err.code,
      statusCode: err.status,
      retryable: false,
      details: { code: err.code, requestSent: false },
    });
  }
  return new StepError({
    message: err instanceof Error && err.message ? err.message : 'Token store operation failed.',
    category: 'AUTH_ERROR',
    code: 'CREDENTIAL_RESOLUTION_FAILED',
    statusCode: 500,
    retryable: false,
    details: { requestSent: false },
  });
}

async function withMappedStoreErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw mapStoreErrorToStepError(err);
  }
}

function mapNativeStoreErrorToStepError(err: unknown): StepError {
  if (err instanceof StepError) {
    return err;
  }
  if (err instanceof ConnectorPolicyError || err instanceof ConnectorCredentialError) {
    const category = err.status === 400 ? 'VALIDATION' : 'AUTH_ERROR';
    return new StepError({
      message: err.message,
      category,
      code: err.code,
      statusCode: err.status,
      retryable: false,
      details: { code: err.code, requestSent: false },
    });
  }
  return new StepError({
    message: err instanceof Error && err.message ? err.message : 'Native credential store operation failed.',
    category: 'SERVER_ERROR',
    code: 'CREDENTIAL_RESOLUTION_FAILED',
    statusCode: 503,
    retryable: true,
    details: { requestSent: false },
  });
}

async function withMappedNativeStoreErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw mapNativeStoreErrorToStepError(err);
  }
}

function isTerminalOAuthError(err: unknown): err is PluginOAuthError {
  if (!(err instanceof PluginOAuthError)) {
    return false;
  }
  if (err.code === 'OAUTH_GRANT_REJECTED') {
    return true;
  }
  return (
    typeof err.oauthError === 'string' &&
    TERMINAL_OAUTH_REFRESH_ERRORS.has(err.oauthError.toLowerCase())
  );
}

function isPreDispatchError(err: unknown): boolean {
  if (err instanceof PluginOAuthError) {
    return err.requestSent === false;
  }
  if (err instanceof StepError) {
    return err.details?.requestSent === false;
  }
  return false;
}

function mapPreDispatchStepError(err: unknown): StepError {
  if (err instanceof StepError) {
    if (err.details?.requestSent === false) {
      return err;
    }
    return new StepError({
      message: err.message,
      category: err.category,
      code: err.code,
      statusCode: err.statusCode,
      retryable: false,
      details: { ...(err.details ?? {}), requestSent: false },
    });
  }
  if (err instanceof PluginOAuthError) {
    if (err.code === 'OAUTH_REQUEST_ABORTED') {
      return createAbortedError();
    }
    const isAuth =
      err.code === 'OAUTH_CLIENT_SECRET_REQUIRED' ||
      err.code === 'OAUTH_CLIENT_SECRET_FORBIDDEN' ||
      err.status === 401 ||
      err.status === 403;
    const isValidation =
      err.code === 'EGRESS_BLOCKED' ||
      err.code === 'CONNECTOR_URL_SECRET_FORBIDDEN' ||
      err.status === 400;
    return new StepError({
      message: err.message,
      category: isAuth ? 'AUTH_ERROR' : isValidation ? 'VALIDATION' : 'NETWORK',
      code: err.code,
      statusCode: err.status,
      retryable: false,
      details: { requestSent: false },
    });
  }
  return new StepError({
    message: err instanceof Error && err.message ? err.message : 'OAuth token refresh failed before dispatch.',
    category: 'NETWORK',
    code: 'OAUTH_REFRESH_PRE_DISPATCH_ERROR',
    statusCode: 502,
    retryable: false,
    details: { requestSent: false },
  });
}

function buildNextTokenPayload(
  existingPayload: Record<string, unknown>,
  accessToken: string,
  refreshToken: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  if (isPlainObject(existingPayload)) {
    for (const key of Object.keys(existingPayload)) {
      if (isUnsafeObjectKey(key) || key === 'access_token' || key === 'refresh_token') {
        continue;
      }
      Object.defineProperty(next, key, {
        value: existingPayload[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  next.accessToken = accessToken;
  next.refreshToken = refreshToken;
  return next;
}

function buildNextNativeConfigPayload(
  nextPayload: Record<string, unknown>,
  tokenExpiresAt: Date | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...nextPayload };
  if (tokenExpiresAt) {
    out.tokenExpiresAt = tokenExpiresAt.toISOString();
    out.accessTokenExpiresAt = tokenExpiresAt.getTime();
    if (Object.hasOwn(out, 'expiresAt')) {
      out.expiresAt = tokenExpiresAt.getTime();
    }
  } else {
    delete out.tokenExpiresAt;
    delete out.accessTokenExpiresAt;
    delete out.expiresAt;
  }
  return out;
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(createAbortedError());
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(createAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortedError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function computeScopeKey(scope: AcquireAccessTokenScope): string {
  if (scope.kind === 'external') {
    return `external:${scope.connectorId.toLowerCase()}`;
  }
  return `native:${scope.service}:${scope.userId?.toLowerCase() ?? ''}:${scope.workspaceId?.toLowerCase() ?? ''}`;
}

function toUnpinnedLeaderScope(scope: AcquireAccessTokenScope): AcquireAccessTokenScope {
  if (scope.kind === 'external') {
    const { expectedBinding: _ignored, ...rest } = scope;
    return rest;
  }
  const { expectedCredentialId: _ignored, ...rest } = scope;
  return rest;
}

function isLeaderActorOrBindingError(err: unknown): boolean {
  return (
    err instanceof StepError &&
    (err.code === 'CREDENTIAL_BINDING_MISMATCH' ||
      err.code === 'WORKSPACE_ACCESS_DENIED' ||
      err.code === 'WORKSPACE_MEMBER_DISABLED' ||
      err.code === 'WORKSPACE_MEMBER_PENDING' ||
      err.code === 'ACCOUNT_INACTIVE' ||
      err.code === 'CONNECTOR_FORBIDDEN')
  );
}

function parseExternalOAuthConfig(authConfig: Record<string, unknown>): {
  tokenUrl: string;
  clientId: string;
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  tokenRequestEncoding?: 'form' | 'json';
  rotatingRefreshTokens: boolean;
} {
  const tokenUrl = readTokenString(authConfig, ['tokenUrl']);
  if (!tokenUrl) {
    throw new StepError({
      message: 'External connector OAuth authConfig is missing tokenUrl.',
      category: 'VALIDATION',
      code: 'OAUTH_CONFIG_INVALID',
      statusCode: 400,
      retryable: false,
      details: { requestSent: false },
    });
  }
  const clientId = readTokenString(authConfig, ['clientId']);
  if (!clientId) {
    throw new StepError({
      message: 'External connector OAuth authConfig is missing clientId.',
      category: 'VALIDATION',
      code: 'OAUTH_CONFIG_INVALID',
      statusCode: 400,
      retryable: false,
      details: { requestSent: false },
    });
  }
  const rawMethod = authConfig.tokenEndpointAuthMethod;
  const tokenEndpointAuthMethod: TokenEndpointAuthMethod =
    rawMethod === undefined
      ? 'none'
      : isTokenEndpointAuthMethod(rawMethod)
        ? rawMethod
        : (() => {
            throw new StepError({
              message: 'Unsupported token endpoint authentication method in connector authConfig.',
              category: 'VALIDATION',
              code: 'INVALID_TOKEN_AUTH_METHOD',
              statusCode: 400,
              retryable: false,
              details: { requestSent: false },
            });
          })();
  return {
    tokenUrl,
    clientId,
    tokenEndpointAuthMethod,
    rotatingRefreshTokens: authConfig.rotatingRefreshTokens !== false,
  };
}

/**
 * `TokenLeaseStore` adapter backed by `ExternalCredentialVault` using `refreshIntent: 'runtime_use'`
 * and internal `client_secret` lookup when `tokenEndpointAuthMethod !== 'none'`.
 */
export class ExternalVaultLeaseStore implements TokenLeaseStore {
  constructor(private readonly vault: ExternalCredentialVault) {}

  async readCurrent(scope: AcquireAccessTokenScope): Promise<CurrentTokenSnapshot> {
    if (scope.kind !== 'external') {
      throw new Error('ExternalVaultLeaseStore requires an external scope.');
    }
    try {
      const dispatch = await this.vault.getActiveSecretForDispatch(
        scope.actor,
        scope.connectorId,
        scope.expectedBinding,
      );
      return {
        credentialId: dispatch.credentialId,
        identityVersion: dispatch.identityVersion,
        status: 'active',
        accessToken: readTokenString(dispatch.secret, ['accessToken', 'access_token']),
        refreshToken: readTokenString(dispatch.secret, ['refreshToken', 'refresh_token']),
        tokenExpiresAt: dispatch.tokenExpiresAt,
      };
    } catch (err) {
      if (
        err instanceof StepError &&
        err.code === 'CREDENTIAL_BINDING_MISMATCH' &&
        err.details?.reason === 'credential_missing_or_inactive' &&
        !scope.expectedBinding
      ) {
        return {
          credentialId: '',
          identityVersion: 0,
          status: 'reconnect_required',
          accessToken: null,
          refreshToken: null,
          tokenExpiresAt: null,
        };
      }
      throw mapStoreErrorToStepError(err);
    }
  }

  async acquireLease(
    scope: AcquireAccessTokenScope,
    leaseTtlMs: number,
    options?: AcquireLeaseOptions,
  ): Promise<AcquireLeaseResult> {
    if (scope.kind !== 'external') {
      throw new Error('ExternalVaultLeaseStore requires an external scope.');
    }

    let dispatch;
    try {
      dispatch = await this.vault.getActiveSecretForDispatch(
        scope.actor,
        scope.connectorId,
        scope.expectedBinding,
      );
    } catch (err) {
      if (
        err instanceof StepError &&
        err.code === 'CREDENTIAL_BINDING_MISMATCH' &&
        err.details?.reason === 'credential_missing_or_inactive' &&
        !scope.expectedBinding
      ) {
        return { kind: 'inactive_or_missing' };
      }
      throw mapStoreErrorToStepError(err);
    }

    if (options?.shouldAcquireLease) {
      const dispatchSnapshot: CurrentTokenSnapshot = {
        credentialId: dispatch.credentialId,
        identityVersion: dispatch.identityVersion,
        status: 'active',
        accessToken: readTokenString(dispatch.secret, ['accessToken', 'access_token']),
        refreshToken: readTokenString(dispatch.secret, ['refreshToken', 'refresh_token']),
        tokenExpiresAt: dispatch.tokenExpiresAt,
      };
      if (!options.shouldAcquireLease(dispatchSnapshot)) {
        return { kind: 'already_fresh' };
      }
    }

    if (dispatch.authType !== 'oauth2_pkce') {
      throw new StepError({
        message: 'External connector does not use oauth2_pkce authentication.',
        category: 'VALIDATION',
        code: 'OAUTH_NOT_CONFIGURED',
        statusCode: 400,
        retryable: false,
        details: { requestSent: false },
      });
    }

    const oauthConfig = parseExternalOAuthConfig(dispatch.authConfig);

    let clientSecret: string | undefined;
    if (oauthConfig.tokenEndpointAuthMethod !== 'none') {
      let clientSecretDispatch;
      try {
        clientSecretDispatch = await this.vault.getActiveSecretForDispatch(
          scope.actor,
          scope.connectorId,
          undefined,
          { credentialKindOverride: 'client_secret' },
        );
      } catch (err) {
        if (
          err instanceof StepError &&
          err.code === 'CREDENTIAL_BINDING_MISMATCH' &&
          err.details?.reason === 'credential_missing_or_inactive'
        ) {
          throw new StepError({
            message: 'OAuth client_secret is required for this token endpoint auth method.',
            category: 'AUTH_ERROR',
            code: 'OAUTH_CLIENT_SECRET_REQUIRED',
            statusCode: 400,
            retryable: false,
            details: { requestSent: false },
          });
        }
        throw mapStoreErrorToStepError(err);
      }
      const extracted = readTokenString(clientSecretDispatch.secret, [
        'clientSecret',
        'client_secret',
      ]);
      if (!extracted) {
        throw new StepError({
          message: 'OAuth client_secret payload is empty.',
          category: 'AUTH_ERROR',
          code: 'OAUTH_CLIENT_SECRET_REQUIRED',
          statusCode: 400,
          retryable: false,
          details: { requestSent: false },
        });
      }
      if (
        clientSecretDispatch.authConfigHash !== dispatch.authConfigHash ||
        clientSecretDispatch.authConfigVersion !== dispatch.authConfigVersion
      ) {
        throw new StepError({
          message: 'Connector auth configuration changed while loading client_secret.',
          category: 'AUTH_ERROR',
          code: 'CREDENTIAL_BINDING_MISMATCH',
          statusCode: 401,
          retryable: false,
          details: { code: 'CREDENTIAL_BINDING_MISMATCH', requestSent: false },
        });
      }
      clientSecret = extracted;
    }

    let snapshot: RefreshLeaseSnapshot;
    const acquireOpts = options?.shouldAcquireLease
      ? {
          refreshIntent: 'runtime_use' as const,
          shouldAcquireLease: (current: {
            credentialId: string;
            identityVersion: number;
            decryptedSecret: Record<string, unknown>;
            tokenExpiresAt: Date | null;
          }) =>
            options.shouldAcquireLease!({
              credentialId: current.credentialId,
              identityVersion: current.identityVersion,
              status: 'active',
              accessToken: readTokenString(current.decryptedSecret, ['accessToken', 'access_token']),
              refreshToken: readTokenString(current.decryptedSecret, ['refreshToken', 'refresh_token']),
              tokenExpiresAt: current.tokenExpiresAt,
            }),
        }
      : { refreshIntent: 'runtime_use' as const };
    try {
      snapshot = await this.vault.acquireRefreshLease(
        scope.connectorId,
        dispatch.credentialId,
        leaseTtlMs,
        scope.actor,
        acquireOpts,
      );
    } catch (err) {
      if (err instanceof ConnectorCredentialError) {
        if (err.code === 'REFRESH_NOT_NEEDED') {
          return { kind: 'already_fresh' };
        }
        if (err.code === 'REFRESH_LEASE_ACTIVE') {
          return { kind: 'lease_active' };
        }
        if (err.code === 'REFRESH_LEASE_EXPIRED_CLEANUP_REQUIRED') {
          return { kind: 'lease_expired', credentialId: dispatch.credentialId };
        }
      }
      if (
        err instanceof StepError &&
        err.code === 'CREDENTIAL_BINDING_MISMATCH' &&
        err.details?.reason === 'credential_missing_or_inactive'
      ) {
        return { kind: 'inactive_or_missing' };
      }
      throw mapStoreErrorToStepError(err);
    }

    const configChanged =
      snapshot.boundAuthConfigHash !== dispatch.authConfigHash ||
      snapshot.authConfigVersion !== dispatch.authConfigVersion ||
      snapshot.boundEndpointOrigin !== dispatch.endpointOrigin;
    const identityVersionChanged = snapshot.identityVersion !== dispatch.identityVersion;

    if (configChanged || identityVersionChanged) {
      await this.vault
        .releaseOrInvalidateExpiredRefresh({
          connectorId: snapshot.connectorId,
          credentialId: snapshot.credentialId,
          refreshAttemptId: snapshot.refreshAttemptId,
          identityVersion: snapshot.identityVersion,
          rotatingRefreshTokens: false,
          actorUserId: snapshot.actorUserId,
          reason: configChanged
            ? 'auth_config_changed_during_lease_acquire'
            : 'identity_version_changed_during_lease_acquire',
        })
        .catch(() => {});
      if (!configChanged && !scope.expectedBinding) {
        return { kind: 'inactive_or_missing' };
      }
      throw new StepError({
        message: configChanged
          ? 'Connector configuration changed during refresh lease acquisition.'
          : 'Credential identity changed during refresh lease acquisition.',
        category: 'AUTH_ERROR',
        code: 'CREDENTIAL_BINDING_MISMATCH',
        statusCode: 401,
        retryable: false,
        details: { code: 'CREDENTIAL_BINDING_MISMATCH', requestSent: false },
      });
    }

    const refreshToken = readTokenString(snapshot.decryptedSecret, [
      'refreshToken',
      'refresh_token',
    ]);
    if (!refreshToken) {
      await this.vault
        .releaseOrInvalidateExpiredRefresh({
          connectorId: snapshot.connectorId,
          credentialId: snapshot.credentialId,
          refreshAttemptId: snapshot.refreshAttemptId,
          identityVersion: snapshot.identityVersion,
          rotatingRefreshTokens: false,
          actorUserId: snapshot.actorUserId,
          reason: 'missing_refresh_token',
        })
        .catch(() => {});
      throw createReconnectRequiredError('OAuth refresh token is missing; reconnection required.');
    }

    return {
      kind: 'acquired',
      lease: {
        credentialId: snapshot.credentialId,
        identityVersion: snapshot.identityVersion,
        refreshAttemptId: snapshot.refreshAttemptId,
        leaseExpiresAt: snapshot.leaseExpiresAt,
        ...(snapshot.dbClockSkewMs !== undefined ? { dbClockSkewMs: snapshot.dbClockSkewMs } : {}),
        tokenUrl: oauthConfig.tokenUrl,
        clientId: oauthConfig.clientId,
        ...(clientSecret !== undefined ? { clientSecret } : {}),
        tokenEndpointAuthMethod: oauthConfig.tokenEndpointAuthMethod,
        rotatingRefreshTokens: oauthConfig.rotatingRefreshTokens,
        refreshToken,
        existingPayload: snapshot.decryptedSecret,
        currentAccessToken: readTokenString(snapshot.decryptedSecret, ['accessToken', 'access_token']),
        ...(snapshot.tokenExpiresAt !== undefined
          ? { currentTokenExpiresAt: snapshot.tokenExpiresAt }
          : {}),
        opaque: snapshot,
      },
    };
  }

  async commitRefresh(
    _scope: AcquireAccessTokenScope,
    lease: AcquiredRefreshLease,
    nextPayload: Record<string, unknown>,
    tokenExpiresAt: Date | null,
  ): Promise<{ committed: boolean }> {
    const snapshot = lease.opaque as RefreshLeaseSnapshot;
    return withMappedStoreErrors(() =>
      this.vault.commitConditionalRefresh(snapshot, nextPayload, tokenExpiresAt),
    );
  }

  async invalidateOnAuthError(
    _scope: AcquireAccessTokenScope,
    lease: AcquiredRefreshLease,
    reason?: string,
  ): Promise<{ action: 'invalidated' | 'noop' }> {
    const snapshot = lease.opaque as RefreshLeaseSnapshot;
    return withMappedStoreErrors(() =>
      this.vault.invalidateRefreshAttemptOnAuthError(snapshot, reason),
    );
  }

  async releaseOrInvalidateOnFailure(
    _scope: AcquireAccessTokenScope,
    lease: AcquiredRefreshLease,
    options: { rotatingRefreshTokens: boolean; reason: string },
  ): Promise<{ action: 'invalidated' | 'released' | 'noop' }> {
    const snapshot = lease.opaque as RefreshLeaseSnapshot;
    return withMappedStoreErrors(() =>
      this.vault.releaseOrInvalidateExpiredRefresh({
        connectorId: snapshot.connectorId,
        credentialId: snapshot.credentialId,
        refreshAttemptId: snapshot.refreshAttemptId,
        identityVersion: snapshot.identityVersion,
        rotatingRefreshTokens: options.rotatingRefreshTokens,
        actorUserId: snapshot.actorUserId,
        reason: options.reason,
      }),
    );
  }

  async cleanupExpiredLease(
    scope: AcquireAccessTokenScope,
    credentialId?: string,
  ): Promise<{ action: 'invalidated' | 'released' | 'active_lease' | 'noop' }> {
    if (scope.kind !== 'external') {
      throw new Error('ExternalVaultLeaseStore requires an external scope.');
    }
    return withMappedStoreErrors(async () => {
      let targetCredentialId = credentialId;
      if (!targetCredentialId) {
        const current = await this.readCurrent(scope);
        if (current.status !== 'active' || !current.credentialId) {
          return { action: 'noop' };
        }
        targetCredentialId = current.credentialId;
      }
      return this.vault.cleanupExpiredRefreshLease({
        connectorId: scope.connectorId,
        credentialId: targetCredentialId,
        actorUserId: scope.actor.userId,
        reason: 'refresh_lease_expired',
      });
    });
  }
}

/**
 * `TokenLeaseStore` adapter backed by `CredentialRepo` (`service_credentials` + `credential_refresh_leases`)
 * and a pluggable `NativeOAuthRefreshConfigResolver`.
 */
export class NativeServiceCredentialLeaseStore implements TokenLeaseStore {
  constructor(
    private readonly credentialRepo: CredentialRepo,
    private readonly nativeOAuthConfig?: NativeOAuthRefreshConfigResolver,
  ) {}

  private toLookup(scope: Extract<AcquireAccessTokenScope, { kind: 'native' }>): NativeCredentialLookup {
    return {
      service: scope.service,
      userId: scope.userId,
      workspaceId: scope.workspaceId,
      expectedCredentialId: scope.expectedCredentialId,
    };
  }

  private async resolveOAuthConfig(
    scope: Extract<AcquireAccessTokenScope, { kind: 'native' }>,
  ): Promise<NativeOAuthRefreshConfig> {
    const cfg = await this.nativeOAuthConfig?.({
      service: scope.service,
      userId: scope.userId,
      workspaceId: scope.workspaceId,
    });
    if (!cfg || !cfg.tokenUrl || !cfg.clientId || !isTokenEndpointAuthMethod(cfg.tokenEndpointAuthMethod)) {
      throw new StepError({
        message: `OAuth refresh configuration is missing or invalid for native service '${scope.service}'.`,
        category: 'AUTH_ERROR',
        code: 'OAUTH_CONFIG_MISSING',
        statusCode: 400,
        retryable: false,
        details: { requestSent: false },
      });
    }
    return cfg;
  }

  async readCurrent(scope: AcquireAccessTokenScope): Promise<CurrentTokenSnapshot> {
    if (scope.kind !== 'native') {
      throw new Error('NativeServiceCredentialLeaseStore requires a native scope.');
    }
    return withMappedNativeStoreErrors(async () => {
      const snap = await this.credentialRepo.readNativeCredentialSnapshot(this.toLookup(scope));
      if (!snap) {
        return {
          credentialId: '',
          identityVersion: 1,
          status: 'missing',
          accessToken: null,
          refreshToken: null,
          tokenExpiresAt: null,
        };
      }
      return {
        credentialId: snap.credentialId,
        identityVersion: 1,
        status: snap.status,
        accessToken: readTokenString(snap.decryptedConfig, ['accessToken', 'access_token']),
        refreshToken: readTokenString(snap.decryptedConfig, ['refreshToken', 'refresh_token']),
        tokenExpiresAt: readNativeExpiry(snap.decryptedConfig),
        refreshState: snap.refreshState,
        leaseExpired: snap.leaseExpired,
      };
    });
  }

  async acquireLease(
    scope: AcquireAccessTokenScope,
    leaseTtlMs: number,
    options?: AcquireLeaseOptions,
  ): Promise<AcquireLeaseResult> {
    if (scope.kind !== 'native') {
      throw new Error('NativeServiceCredentialLeaseStore requires a native scope.');
    }
    return withMappedNativeStoreErrors(async () => {
      const cfg = await this.resolveOAuthConfig(scope);
      const res = options?.shouldAcquireLease
        ? await this.credentialRepo.acquireNativeRefreshLease(this.toLookup(scope), leaseTtlMs, {
            shouldAcquireLease: (current) =>
              options.shouldAcquireLease!({
                credentialId: current.credentialId,
                identityVersion: 1,
                status: 'active',
                accessToken: readTokenString(current.decryptedConfig, ['accessToken', 'access_token']),
                refreshToken: readTokenString(current.decryptedConfig, ['refreshToken', 'refresh_token']),
                tokenExpiresAt: readNativeExpiry(current.decryptedConfig),
              }),
          })
        : await this.credentialRepo.acquireNativeRefreshLease(this.toLookup(scope), leaseTtlMs);
      if (res.kind !== 'acquired') {
        if (res.kind === 'lease_expired') {
          const current = await this.credentialRepo.readNativeCredentialSnapshot(this.toLookup(scope));
          return { kind: 'lease_expired', ...(current ? { credentialId: current.credentialId } : {}) };
        }
        return res;
      }

      const refreshToken = readTokenString(res.snapshot.decryptedConfig, [
        'refreshToken',
        'refresh_token',
      ]);
      if (!refreshToken) {
        await this.credentialRepo
          .releaseOrInvalidateNativeRefreshLease({
            credentialId: res.snapshot.credentialId,
            refreshAttemptId: res.snapshot.refreshAttemptId,
            rotatingRefreshTokens: false,
          })
          .catch(() => {});
        throw createReconnectRequiredError('OAuth refresh token is missing; reconnection required.');
      }

      return {
        kind: 'acquired',
        lease: {
          credentialId: res.snapshot.credentialId,
          identityVersion: 1,
          refreshAttemptId: res.snapshot.refreshAttemptId,
          leaseExpiresAt: res.snapshot.leaseExpiresAt,
          ...(res.snapshot.dbClockSkewMs !== undefined
            ? { dbClockSkewMs: res.snapshot.dbClockSkewMs }
            : {}),
          tokenUrl: cfg.tokenUrl,
          clientId: cfg.clientId,
          ...(cfg.clientSecret !== undefined ? { clientSecret: cfg.clientSecret } : {}),
          tokenEndpointAuthMethod: cfg.tokenEndpointAuthMethod,
          ...(cfg.tokenRequestEncoding !== undefined
            ? { tokenRequestEncoding: cfg.tokenRequestEncoding }
            : {}),
          rotatingRefreshTokens: cfg.rotatingRefreshTokens !== false,
          ...(cfg.requireReplacementRefreshToken ? { requireReplacementRefreshToken: true } : {}),
          refreshToken,
          existingPayload: res.snapshot.decryptedConfig,
          currentAccessToken: readTokenString(res.snapshot.decryptedConfig, ['accessToken', 'access_token']),
          currentTokenExpiresAt: readNativeExpiry(res.snapshot.decryptedConfig),
          opaque: res.snapshot,
        },
      };
    });
  }

  async commitRefresh(
    _scope: AcquireAccessTokenScope,
    lease: AcquiredRefreshLease,
    nextPayload: Record<string, unknown>,
    tokenExpiresAt: Date | null,
  ): Promise<{ committed: boolean }> {
    const nativeSnapshot = lease.opaque as NativeRefreshLeaseSnapshot;
    const payloadWithExpiry = buildNextNativeConfigPayload(nextPayload, tokenExpiresAt);
    return withMappedNativeStoreErrors(() =>
      this.credentialRepo.commitNativeConditionalRefresh(nativeSnapshot, payloadWithExpiry),
    );
  }

  async invalidateOnAuthError(
    _scope: AcquireAccessTokenScope,
    lease: AcquiredRefreshLease,
  ): Promise<{ action: 'invalidated' | 'noop' }> {
    return withMappedNativeStoreErrors(async () => {
      const res = await this.credentialRepo.releaseOrInvalidateNativeRefreshLease({
        credentialId: lease.credentialId,
        refreshAttemptId: lease.refreshAttemptId,
        rotatingRefreshTokens: true,
      });
      return { action: res.action === 'invalidated' ? 'invalidated' : 'noop' };
    });
  }

  async releaseOrInvalidateOnFailure(
    _scope: AcquireAccessTokenScope,
    lease: AcquiredRefreshLease,
    options: { rotatingRefreshTokens: boolean; reason: string },
  ): Promise<{ action: 'invalidated' | 'released' | 'noop' }> {
    return withMappedNativeStoreErrors(async () => {
      const res = await this.credentialRepo.releaseOrInvalidateNativeRefreshLease({
        credentialId: lease.credentialId,
        refreshAttemptId: lease.refreshAttemptId,
        rotatingRefreshTokens: options.rotatingRefreshTokens,
      });
      return {
        action: res.action === 'invalidated' || res.action === 'released' ? res.action : 'noop',
      };
    });
  }

  async cleanupExpiredLease(
    scope: AcquireAccessTokenScope,
    credentialId?: string,
  ): Promise<{ action: 'invalidated' | 'released' | 'active_lease' | 'noop' }> {
    if (scope.kind !== 'native') {
      throw new Error('NativeServiceCredentialLeaseStore requires a native scope.');
    }
    return withMappedNativeStoreErrors(async () => {
      const cfg = await this.nativeOAuthConfig?.({
        service: scope.service,
        userId: scope.userId,
        workspaceId: scope.workspaceId,
      });
      const rotatingRefreshTokens = cfg?.rotatingRefreshTokens !== false;

      let targetCredentialId = credentialId;
      if (!targetCredentialId) {
        const snap = await this.credentialRepo.readNativeCredentialSnapshot(this.toLookup(scope));
        if (!snap || snap.status !== 'active') {
          return { action: 'noop' };
        }
        targetCredentialId = snap.credentialId;
      }

      return this.credentialRepo.releaseOrInvalidateNativeRefreshLease({
        credentialId: targetCredentialId,
        onlyIfExpired: true,
        rotatingRefreshTokens,
      });
    });
  }
}

interface LeaderOutcome {
  ranRefresh: boolean;
  committed: boolean;
  peerUpdated: boolean;
}

interface LeaderContext {
  forceRefresh: boolean;
  refreshIfExpiryUnknown: boolean;
  failedAccessTokenHash?: string;
  initialAccessHash: string | null;
  initialCredentialId: string;
  initialIdentityVersion: number;
}

interface SingleflightEntry {
  promise: Promise<LeaderOutcome>;
  waiters: Set<symbol>;
  leaderController: AbortController;
}

/**
 * Deep DB-lease OAuth2 token refresh manager (`R2-04`) enforcing in-process singleflight,
 * cross-process lease coordination, zero DB connections held across HTTP, and fail-closed CAS commits.
 */
export class LeaseTokenManager {
  private readonly externalStore?: TokenLeaseStore;
  private readonly nativeStore?: TokenLeaseStore;
  private readonly httpClient: SafeHttpClient;
  private readonly addressPolicy?: AddressPolicyConfig;
  private readonly usesSystemClock: boolean;
  private readonly clock: () => number;
  private readonly expirySkewMs: number;
  private readonly leaseTtlMs: number;
  private readonly leaseCommitMarginMs: number;
  private readonly refreshHttpTimeoutMs: number;
  private readonly maxWaitMs: number;
  private readonly waitScheduleMs: readonly number[];
  private readonly inflight = new Map<string, SingleflightEntry>();

  constructor(options: LeaseTokenManagerOptions) {
    this.externalStore =
      options.externalStore ??
      (options.externalVault ? new ExternalVaultLeaseStore(options.externalVault) : undefined);
    this.nativeStore =
      options.nativeStore ??
      (options.credentialRepo
        ? new NativeServiceCredentialLeaseStore(options.credentialRepo, options.nativeOAuthConfig)
        : undefined);
    this.httpClient = options.httpClient;
    this.addressPolicy = options.addressPolicy;
    this.usesSystemClock = options.clock === undefined;
    this.clock = options.clock ?? Date.now;
    this.expirySkewMs = options.expirySkewMs ?? DEFAULT_EXPIRY_SKEW_MS;
    this.leaseTtlMs = Math.max(100, options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS);
    this.leaseCommitMarginMs = this.leaseTtlMs > 1_000 ? 1_000 : 50;
    const rawTimeout = options.refreshHttpTimeoutMs ?? DEFAULT_REFRESH_HTTP_TIMEOUT_MS;
    const maxSafeTimeout = Math.max(50, this.leaseTtlMs - this.leaseCommitMarginMs);
    this.refreshHttpTimeoutMs = Math.max(50, Math.min(rawTimeout, maxSafeTimeout));
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.waitScheduleMs =
      options.waitScheduleMs && options.waitScheduleMs.length > 0
        ? options.waitScheduleMs
        : DEFAULT_WAIT_SCHEDULE_MS;
  }

  private getStore(scope: AcquireAccessTokenScope): TokenLeaseStore {
    const store = scope.kind === 'external' ? this.externalStore : this.nativeStore;
    if (!store) {
      throw new StepError({
        message: `No token lease store configured for '${scope.kind}' scope.`,
        category: 'VALIDATION',
        code: 'TOKEN_STORE_NOT_CONFIGURED',
        statusCode: 500,
        retryable: false,
        details: { requestSent: false },
      });
    }
    return store;
  }

  private tryExtractUsableToken(
    snap: CurrentTokenSnapshot,
    req: Pick<AcquireAccessTokenRequest, 'forceRefresh' | 'refreshIfExpiryUnknown' | 'failedAccessTokenHash'>,
    ignoreForceRefresh: boolean,
    strictSkew: boolean,
  ): ManagedAccessToken | null {
    if (snap.status !== 'active' || !snap.accessToken) {
      return null;
    }
    const accessTokenHash = computeSha256Hex(snap.accessToken);
    const skewMs = strictSkew ? this.expirySkewMs : 0;
    const isUnexpired =
      snap.tokenExpiresAt === null || snap.tokenExpiresAt.getTime() > this.clock() + skewMs;
    if (!isUnexpired) {
      return null;
    }

    const needsUnknownExpiryRefresh =
      Boolean(req.refreshIfExpiryUnknown) &&
      snap.tokenExpiresAt === null &&
      Boolean(snap.refreshToken);

    if ((req.forceRefresh || needsUnknownExpiryRefresh) && !ignoreForceRefresh) {
      if (!req.failedAccessTokenHash || accessTokenHash === req.failedAccessTokenHash) {
        return null;
      }
    } else if (req.failedAccessTokenHash && accessTokenHash === req.failedAccessTokenHash) {
      return null;
    }

    return {
      accessToken: snap.accessToken,
      accessTokenHash,
      credentialId: snap.credentialId,
      identityVersion: snap.identityVersion,
      tokenExpiresAt: snap.tokenExpiresAt,
    };
  }

  private computeRotatedFromInitial(
    post: CurrentTokenSnapshot,
    initial: { accessHash: string | null; credentialId: string; identityVersion: number },
  ): boolean {
    const postHash = post.accessToken ? computeSha256Hex(post.accessToken) : null;
    return (
      (postHash !== null && postHash !== initial.accessHash) ||
      post.credentialId !== initial.credentialId ||
      post.identityVersion !== initial.identityVersion
    );
  }

  private tryExtractPeerUpdatedToken(
    current: CurrentTokenSnapshot,
    ctx: LeaderContext,
  ): { usable: ManagedAccessToken | null; tokenChanged: boolean } {
    const currentHash = current.accessToken ? computeSha256Hex(current.accessToken) : null;
    const tokenChanged =
      this.computeRotatedFromInitial(current, {
        accessHash: ctx.initialAccessHash,
        credentialId: ctx.initialCredentialId,
        identityVersion: ctx.initialIdentityVersion,
      }) &&
      (!ctx.failedAccessTokenHash || currentHash !== ctx.failedAccessTokenHash);

    const usable = this.tryExtractUsableToken(
      current,
      {
        forceRefresh: ctx.forceRefresh && !tokenChanged,
        refreshIfExpiryUnknown: ctx.refreshIfExpiryUnknown && !tokenChanged,
        failedAccessTokenHash: ctx.failedAccessTokenHash,
      },
      false,
      !tokenChanged,
    );
    return { usable, tokenChanged };
  }

  private assertActiveSnapshot(snap: CurrentTokenSnapshot): void {
    if (snap.status === 'reconnect_required' || snap.status === 'revoked' || snap.status === 'missing') {
      throw createReconnectRequiredError('OAuth credential requires reconnection.');
    }
  }

  async access(req: AcquireAccessTokenRequest): Promise<ManagedAccessToken> {
    if (!req.signal || typeof req.signal.aborted !== 'boolean') {
      throw new StepError({
        message: 'AbortSignal is required to acquire an access token.',
        category: 'VALIDATION',
        code: 'INVALID_ABORT_SIGNAL',
        statusCode: 400,
        retryable: false,
        details: { requestSent: false },
      });
    }
    if (req.signal.aborted) {
      throw createAbortedError();
    }

    const store = this.getStore(req.scope);
    const initial = await store.readCurrent(req.scope);
    this.assertActiveSnapshot(initial);

    const fastHit = this.tryExtractUsableToken(initial, req, false, true);
    if (fastHit) {
      return fastHit;
    }

    if (!initial.refreshToken) {
      throw createReconnectRequiredError('OAuth refresh token is missing; reconnection required.');
    }

    const initialAccessHash = initial.accessToken ? computeSha256Hex(initial.accessToken) : null;
    const scopeKey = computeScopeKey(req.scope);
    let currentCredentialId = initial.credentialId;
    let currentIdentityVersion = initial.identityVersion;

    for (let pass = 0; pass < 2; pass++) {
      const sfKey = `${scopeKey}:${currentCredentialId}:${currentIdentityVersion}`;
      let entry = this.inflight.get(sfKey);
      if (entry && entry.leaderController.signal.aborted) {
        entry = undefined;
      }
      const joinedExisting = Boolean(entry);
      if (!entry) {
        const leaderController = new AbortController();
        const waiters = new Set<symbol>();
        const promise = this.runLeaderCycle(
          toUnpinnedLeaderScope(req.scope),
          store,
          {
            forceRefresh: Boolean(req.forceRefresh),
            refreshIfExpiryUnknown: Boolean(req.refreshIfExpiryUnknown),
            failedAccessTokenHash: req.failedAccessTokenHash,
            initialAccessHash,
            initialCredentialId: currentCredentialId,
            initialIdentityVersion: currentIdentityVersion,
          },
          leaderController.signal,
        ).finally(() => {
          if (this.inflight.get(sfKey) === entry) {
            this.inflight.delete(sfKey);
          }
        });
        // Prevent unhandled rejection if every caller aborts before the leader cleans up.
        promise.catch(() => {});
        entry = { promise, waiters, leaderController };
        this.inflight.set(sfKey, entry);
      }

      const waiterToken = Symbol('waiter');
      entry.waiters.add(waiterToken);
      let leaderOutcome: LeaderOutcome;
      try {
        leaderOutcome = await raceWithSignal(entry.promise, req.signal);
      } catch (err) {
        entry.waiters.delete(waiterToken);
        if (req.signal.aborted && entry.waiters.size === 0) {
          entry.leaderController.abort();
          if (this.inflight.get(sfKey) === entry) {
            this.inflight.delete(sfKey);
          }
        }
        if (
          joinedExisting &&
          pass === 0 &&
          !req.signal.aborted &&
          isLeaderActorOrBindingError(err)
        ) {
          if (this.inflight.get(sfKey) === entry) {
            this.inflight.delete(sfKey);
          }
          const post = await store.readCurrent(req.scope);
          this.assertActiveSnapshot(post);
          const rotatedFromInitial = this.computeRotatedFromInitial(post, {
            accessHash: initialAccessHash,
            credentialId: initial.credentialId,
            identityVersion: initial.identityVersion,
          });
          const ignoreForceRefresh = !req.failedAccessTokenHash && rotatedFromInitial;
          const verified = this.tryExtractUsableToken(
            post,
            req,
            ignoreForceRefresh,
            !rotatedFromInitial,
          );
          if (verified) {
            return verified;
          }
          if (post.status === 'active' && post.refreshToken) {
            currentCredentialId = post.credentialId;
            currentIdentityVersion = post.identityVersion;
            continue;
          }
          throw createTransientRefreshError(
            'OAuth token refresh did not produce a usable active access token.',
          );
        }
        throw err;
      }
      entry.waiters.delete(waiterToken);

      const post = await store.readCurrent(req.scope);
      this.assertActiveSnapshot(post);

      const rotatedFromInitial = this.computeRotatedFromInitial(post, {
        accessHash: initialAccessHash,
        credentialId: initial.credentialId,
        identityVersion: initial.identityVersion,
      });
      const freshlyMinted =
        (leaderOutcome.ranRefresh && leaderOutcome.committed) ||
        leaderOutcome.peerUpdated ||
        rotatedFromInitial;
      const ignoreForceRefresh = !req.failedAccessTokenHash && freshlyMinted;
      const verified = this.tryExtractUsableToken(
        post,
        req,
        ignoreForceRefresh,
        !freshlyMinted,
      );
      if (verified) {
        return verified;
      }

      if (
        joinedExisting &&
        pass === 0 &&
        !leaderOutcome.committed &&
        post.status === 'active' &&
        post.refreshToken
      ) {
        currentCredentialId = post.credentialId;
        currentIdentityVersion = post.identityVersion;
        continue;
      }

      if (
        !joinedExisting &&
        pass === 0 &&
        !leaderOutcome.committed &&
        post.status === 'active' &&
        post.refreshToken &&
        (post.credentialId !== currentCredentialId ||
          post.identityVersion !== currentIdentityVersion)
      ) {
        currentCredentialId = post.credentialId;
        currentIdentityVersion = post.identityVersion;
        continue;
      }

      if (
        joinedExisting &&
        pass === 0 &&
        req.failedAccessTokenHash &&
        post.accessToken &&
        computeSha256Hex(post.accessToken) === req.failedAccessTokenHash &&
        post.refreshToken
      ) {
        currentCredentialId = post.credentialId;
        currentIdentityVersion = post.identityVersion;
        continue;
      }

      throw createTransientRefreshError(
        'OAuth token refresh did not produce a usable active access token.',
      );
    }

    throw createTransientRefreshError('OAuth token refresh exhausted singleflight retries.');
  }

  private buildAcquireOptions(ctx: LeaderContext): {
    options: AcquireLeaseOptions;
    wasPeerUpdated: () => boolean;
  } {
    let peerUpdated = false;
    return {
      options: {
        shouldAcquireLease: (lockedSnapshot: CurrentTokenSnapshot) => {
          const { usable, tokenChanged } = this.tryExtractPeerUpdatedToken(lockedSnapshot, ctx);
          if (usable) {
            peerUpdated = tokenChanged;
            return false;
          }
          return true;
        },
      },
      wasPeerUpdated: () => peerUpdated,
    };
  }

  private async runLeaderCycle(
    scope: AcquireAccessTokenScope,
    store: TokenLeaseStore,
    ctx: LeaderContext,
    leaderSignal: AbortSignal,
  ): Promise<LeaderOutcome> {
    const initialAcquireOpts = this.buildAcquireOptions(ctx);
    let acquireRes = await store.acquireLease(scope, this.leaseTtlMs, initialAcquireOpts.options);

    if (acquireRes.kind === 'already_fresh') {
      return {
        ranRefresh: false,
        committed: false,
        peerUpdated: acquireRes.peerUpdated ?? initialAcquireOpts.wasPeerUpdated(),
      };
    }

    if (acquireRes.kind === 'lease_expired') {
      const handled = await this.handleExpiredLease(scope, store, ctx, acquireRes.credentialId);
      if (handled.kind === 'done') {
        return { ranRefresh: false, committed: false, peerUpdated: handled.peerUpdated };
      }
      acquireRes = handled.nextAcquire;
    }

    if (acquireRes.kind === 'lease_active') {
      const waited = await this.waitForPeerLease(scope, store, ctx, leaderSignal);
      if (waited.kind === 'done') {
        return { ranRefresh: false, committed: false, peerUpdated: waited.peerUpdated };
      }
      acquireRes = { kind: 'acquired', lease: waited.lease };
    }

    if (acquireRes.kind === 'already_fresh') {
      return {
        ranRefresh: false,
        committed: false,
        peerUpdated: Boolean(acquireRes.peerUpdated),
      };
    }

    if (acquireRes.kind === 'inactive_or_missing') {
      return { ranRefresh: false, committed: false, peerUpdated: false };
    }

    if (acquireRes.kind !== 'acquired') {
      throw createTransientRefreshError('Failed to acquire OAuth refresh lease.');
    }

    // Defense-in-depth for custom/wrapper stores that ignore `options.shouldAcquireLease`:
    // if the locked lease snapshot already carries a usable peer-refreshed token, release
    // the lease without dispatching a duplicate HTTP refresh.
    const leased = acquireRes.lease;
    if (leased.currentTokenExpiresAt !== undefined) {
      const leasedSnapshot: CurrentTokenSnapshot = {
        credentialId: leased.credentialId,
        identityVersion: leased.identityVersion,
        status: 'active',
        accessToken:
          leased.currentAccessToken !== undefined
            ? leased.currentAccessToken
            : readTokenString(leased.existingPayload, ['accessToken', 'access_token']),
        refreshToken: leased.refreshToken,
        tokenExpiresAt: leased.currentTokenExpiresAt,
      };
      const { usable, tokenChanged } = this.tryExtractPeerUpdatedToken(leasedSnapshot, ctx);
      if (usable && (tokenChanged || leased.currentTokenExpiresAt !== null)) {
        await store
          .releaseOrInvalidateOnFailure(scope, leased, {
            rotatingRefreshTokens: false,
            reason: 'peer_already_refreshed',
          })
          .catch(() => {});
        return { ranRefresh: false, committed: false, peerUpdated: tokenChanged };
      }
    }

    return this.executeRefreshWithLease(scope, store, leased, leaderSignal);
  }

  private async handleExpiredLease(
    scope: AcquireAccessTokenScope,
    store: TokenLeaseStore,
    ctx: LeaderContext,
    credentialId?: string,
  ): Promise<{ kind: 'done'; peerUpdated: boolean } | { kind: 'next'; nextAcquire: AcquireLeaseResult }> {
    const cleanup = await store.cleanupExpiredLease(scope, credentialId);
    if (cleanup.action === 'invalidated') {
      throw createReconnectRequiredError(
        'OAuth refresh lease expired for rotating token; reconnection required.',
      );
    }
    if (cleanup.action === 'active_lease') {
      return { kind: 'next', nextAcquire: { kind: 'lease_active' } };
    }
    if (cleanup.action === 'noop') {
      const current = await store.readCurrent(scope);
      if (current.status !== 'active') {
        return { kind: 'done', peerUpdated: false };
      }
      const { usable, tokenChanged } = this.tryExtractPeerUpdatedToken(current, ctx);
      if (usable) {
        return { kind: 'done', peerUpdated: tokenChanged };
      }
    }
    // action === 'released' or recoverable 'noop' -> allow at most 1 retry to acquire a fresh lease
    const retryAcquireOpts = this.buildAcquireOptions(ctx);
    const retried = await store.acquireLease(scope, this.leaseTtlMs, retryAcquireOpts.options);
    if (retried.kind === 'already_fresh') {
      return { kind: 'done', peerUpdated: retried.peerUpdated ?? retryAcquireOpts.wasPeerUpdated() };
    }
    if (retried.kind === 'lease_expired') {
      throw createTransientRefreshError('OAuth refresh lease remained expired after cleanup.');
    }
    return { kind: 'next', nextAcquire: retried };
  }

  private async waitForPeerLease(
    scope: AcquireAccessTokenScope,
    store: TokenLeaseStore,
    ctx: LeaderContext,
    leaderSignal: AbortSignal,
  ): Promise<
    { kind: 'done'; peerUpdated: boolean } | { kind: 'acquired'; lease: AcquiredRefreshLease }
  > {
    const waitStartedAt = this.clock();
    const wallStartedAt = Date.now();
    const elapsedMs = () => Math.max(this.clock() - waitStartedAt, Date.now() - wallStartedAt);
    let attempt = 0;

    while (!leaderSignal.aborted && elapsedMs() < this.maxWaitMs) {
      const remainingMs = this.maxWaitMs - elapsedMs();
      if (remainingMs <= 0) break;

      const baseDelay =
        this.waitScheduleMs[Math.min(attempt, this.waitScheduleMs.length - 1)] ?? 50;
      const jitterBound = Math.min(25, Math.max(1, Math.floor(baseDelay * 0.2)));
      const jitter = Math.floor(Math.random() * jitterBound);
      const delayMs = Math.max(1, Math.min(remainingMs, baseDelay + jitter));
      attempt++;

      await sleepWithSignal(delayMs, leaderSignal);

      const current = await store.readCurrent(scope);
      this.assertActiveSnapshot(current);

      const { usable: isFresh, tokenChanged } = this.tryExtractPeerUpdatedToken(current, ctx);
      if (isFresh) {
        return { kind: 'done', peerUpdated: tokenChanged };
      }
      if (!current.refreshToken) {
        throw createReconnectRequiredError('OAuth refresh token is missing; reconnection required.');
      }

      const pollAcquireOpts = this.buildAcquireOptions(ctx);
      let nextAcquire = await store.acquireLease(scope, this.leaseTtlMs, pollAcquireOpts.options);
      if (nextAcquire.kind === 'already_fresh') {
        return {
          kind: 'done',
          peerUpdated: nextAcquire.peerUpdated ?? pollAcquireOpts.wasPeerUpdated(),
        };
      }
      if (nextAcquire.kind === 'lease_expired') {
        const handled = await this.handleExpiredLease(scope, store, ctx, nextAcquire.credentialId);
        if (handled.kind === 'done') {
          return { kind: 'done', peerUpdated: handled.peerUpdated };
        }
        nextAcquire = handled.nextAcquire;
      }

      if (nextAcquire.kind === 'already_fresh') {
        return { kind: 'done', peerUpdated: Boolean(nextAcquire.peerUpdated) };
      }
      if (nextAcquire.kind === 'acquired') {
        return { kind: 'acquired', lease: nextAcquire.lease };
      }
      if (nextAcquire.kind === 'inactive_or_missing') {
        return { kind: 'done', peerUpdated: false };
      }
    }

    if (leaderSignal.aborted) {
      throw createAbortedError();
    }
    throw createWaitTimeoutError();
  }

  private async executeRefreshWithLease(
    scope: AcquireAccessTokenScope,
    store: TokenLeaseStore,
    lease: AcquiredRefreshLease,
    leaderSignal: AbortSignal,
  ): Promise<LeaderOutcome> {
    const nowMs = this.clock();
    const effectiveNowMs =
      this.usesSystemClock &&
      typeof lease.dbClockSkewMs === 'number' &&
      Number.isFinite(lease.dbClockSkewMs)
        ? nowMs + lease.dbClockSkewMs
        : nowMs;
    const remainingLeaseMs = lease.leaseExpiresAt.getTime() - effectiveNowMs;
    const remainingBudgetMs = remainingLeaseMs - this.leaseCommitMarginMs;
    if (!Number.isFinite(remainingBudgetMs) || remainingBudgetMs < MIN_LEASE_DISPATCH_WINDOW_MS) {
      // Zero HTTP refresh sent -> release our attempt without revoking an unsent rotating token
      await store
        .releaseOrInvalidateOnFailure(scope, lease, {
          rotatingRefreshTokens: false,
          reason: 'refresh_lease_expired_before_dispatch',
        })
        .catch(() => {});
      throw createLeaseExpiredBeforeDispatchError();
    }
    const effectiveTimeoutMs = Math.min(this.refreshHttpTimeoutMs, Math.floor(remainingBudgetMs));

    const refreshController = new AbortController();
    const onAbort = () => refreshController.abort();
    if (leaderSignal.aborted) {
      refreshController.abort();
    } else {
      leaderSignal.addEventListener('abort', onAbort, { once: true });
    }

    let tokenRes;
    try {
      tokenRes = await executeOAuthTokenRequest(
        {
          tokenUrl: lease.tokenUrl,
          grantType: 'refresh_token',
          clientId: lease.clientId,
          clientSecret: lease.clientSecret,
          tokenEndpointAuthMethod: lease.tokenEndpointAuthMethod,
          ...(lease.tokenRequestEncoding !== undefined
            ? { tokenRequestEncoding: lease.tokenRequestEncoding }
            : {}),
          refreshToken: lease.refreshToken,
          httpClient: this.httpClient,
          addressPolicy: this.addressPolicy,
          signal: refreshController.signal,
          timeoutMs: effectiveTimeoutMs,
        },
        nowMs,
      );
    } catch (err) {
      if (isTerminalOAuthError(err)) {
        await store.invalidateOnAuthError(scope, lease, 'oauth_refresh_rejected').catch(() => {});
        throw createReconnectRequiredError(
          'OAuth token refresh rejected; reconnection required.',
          err.oauthError,
        );
      }

      if (err instanceof PluginOAuthError && err.status === 429) {
        await store
          .releaseOrInvalidateOnFailure(scope, lease, {
            rotatingRefreshTokens: false,
            reason: 'refresh_rate_limited',
          })
          .catch(() => {});
        throw new StepError({
          category: 'RATE_LIMIT',
          code: 'OAUTH_RATE_LIMITED',
          statusCode: 429,
          retryable: true,
          message: 'OAuth token refresh was rate-limited.',
          details: { requestSent: false },
        });
      }

      if (isPreDispatchError(err)) {
        await store
          .releaseOrInvalidateOnFailure(scope, lease, {
            rotatingRefreshTokens: false,
            reason: 'refresh_pre_dispatch_error',
          })
          .catch(() => {});
        throw mapPreDispatchStepError(err);
      }

      await store
        .releaseOrInvalidateOnFailure(scope, lease, {
          rotatingRefreshTokens: lease.rotatingRefreshTokens,
          reason: lease.rotatingRefreshTokens
            ? 'refresh_outcome_unknown_rotating_token'
            : 'refresh_transient_error_non_rotating',
        })
        .catch(() => {});

      if (lease.rotatingRefreshTokens) {
        throw createReconnectRequiredError(
          'OAuth refresh outcome unknown for rotating token; reconnection required.',
        );
      }
      throw createTransientRefreshError('OAuth token refresh failed transiently.');
    } finally {
      leaderSignal.removeEventListener('abort', onAbort);
    }

    const replacementRefreshToken =
      typeof tokenRes.refreshToken === 'string' ? tokenRes.refreshToken.trim() : '';
    if (lease.requireReplacementRefreshToken && !replacementRefreshToken) {
      await store
        .invalidateOnAuthError(scope, lease, 'oauth_refresh_missing_replacement_token')
        .catch(() => {});
      throw createReconnectRequiredError(
        'OAuth token refresh response omitted required replacement refresh token; reconnection required.',
      );
    }

    const nextRefreshToken = replacementRefreshToken || lease.refreshToken;
    const nextPayload = buildNextTokenPayload(
      lease.existingPayload,
      tokenRes.accessToken,
      nextRefreshToken,
    );
    const commitRes = await store.commitRefresh(
      scope,
      lease,
      nextPayload,
      tokenRes.tokenExpiresAt,
    );
    if (!commitRes.committed) {
      await store.cleanupExpiredLease(scope, lease.credentialId).catch(() => {});
    }
    return { ranRefresh: true, committed: commitRes.committed, peerUpdated: false };
  }
}
