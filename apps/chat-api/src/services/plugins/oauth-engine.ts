import { createHash, randomBytes } from 'node:crypto';
import {
  SafeHttpClient,
  StepError,
  assertNoSecretQueryParams,
  redactUrlForLog,
  validateConnectorUrl,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import {
  ISSUER_KEY_REGEX,
  isIssuerVerificationMode,
  isPlainObject,
  isTokenEndpointAuthMethod,
  isUnsafeObjectKey,
  type IssuerVerificationMode,
  type TokenEndpointAuthMethod,
} from '@wap/tool-schemas';
import { canonicalJson } from '../external/policy.js';
import type {
  ConsumePluginOAuthStateInput,
  CreatePluginOAuthStateInput,
  PluginOAuthStateRow,
} from '../../db/repositories/plugin-oauth-state-repo.js';

export type {
  ConsumePluginOAuthStateInput,
  CreatePluginOAuthStateInput,
  PluginOAuthStateRow,
};

export const PLUGIN_OAUTH_BROWSER_COOKIE = 'ati_plugin_oauth_browser';
export const PLUGIN_OAUTH_STATE_TTL_MS = 10 * 60_000;
export const TERMINAL_OAUTH_REFRESH_ERRORS: ReadonlySet<string> = new Set([
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
]);

const DEFAULT_TOKEN_TIMEOUT_MS = 15_000;
const MAX_TOKEN_RESPONSE_BYTES = 262_144;
const MAX_TOKEN_EXPIRES_IN_SECONDS = 31_536_000;
const OAUTH_ERROR_CODE_REGEX = /^[a-z0-9_.-]{1,64}$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const PLUGIN_ID_REGEX = /^[a-z][a-z0-9_-]{0,63}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const BROWSER_TOKEN_REGEX = /^[A-Za-z0-9_-]{32,64}$/;
const CONVERSATION_RETURN_TO_REGEX =
  /^\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const PROTECTED_AUTHORIZE_PARAMS = new Set([
  'response_type',
  'client_id',
  'redirect_uri',
  'state',
  'code_challenge',
  'code_challenge_method',
  'scope',
]);

export interface PluginOAuthErrorOptions {
  oauthError?: string;
  requestSent?: boolean;
  clearCookieHeader?: string | null;
}

/** Error raised by generic plugin & external connector OAuth2 operations. */
export class PluginOAuthError extends Error {
  readonly status: number;
  readonly code: string;
  readonly oauthError?: string;
  readonly requestSent?: boolean;
  readonly clearCookieHeader?: string | null;

  constructor(
    status: number,
    code: string,
    message: string,
    options?: PluginOAuthErrorOptions,
  ) {
    super(message);
    this.name = 'PluginOAuthError';
    this.status = status;
    this.code = code;
    if (options?.oauthError !== undefined) {
      this.oauthError = options.oauthError;
    }
    if (options?.requestSent !== undefined) {
      this.requestSent = options.requestSent;
    }
    if (options?.clearCookieHeader !== undefined) {
      this.clearCookieHeader = options.clearCookieHeader;
    }
  }
}

export function computeSha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
} {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
  };
}

export function isValidBrowserBindingToken(value: unknown): value is string {
  return typeof value === 'string' && BROWSER_TOKEN_REGEX.test(value);
}

export function readPluginOAuthBrowserCookie(cookieHeader: string | undefined): string | null {
  if (typeof cookieHeader !== 'string' || !cookieHeader) {
    return null;
  }
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    if (part.slice(0, eqIndex).trim() !== PLUGIN_OAUTH_BROWSER_COOKIE) {
      continue;
    }
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!rawValue) {
      return null;
    }
    try {
      const decoded = decodeURIComponent(rawValue);
      return isValidBrowserBindingToken(decoded) ? decoded : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function derivePluginOAuthCookiePath(redirectUri: string): string {
  try {
    const { pathname } = new URL(redirectUri);
    const idx = pathname.lastIndexOf('/connections/');
    if (idx > 0) {
      const prefix = pathname.slice(0, idx).replace(/\/+$/, '');
      if (prefix && !CONTROL_CHAR_RE.test(prefix) && !prefix.includes(';') && !/\s/.test(prefix)) {
        return `${prefix}/api/connections`;
      }
    }
  } catch {
    // Fall back to root connections API path when redirectUri is not a valid URL.
  }
  return '/api/connections';
}

export function formatPluginOAuthBrowserCookie(token: string, redirectUri: string): string {
  if (!isValidBrowserBindingToken(token)) {
    throw new PluginOAuthError(400, 'INVALID_BROWSER_TOKEN', 'Invalid OAuth browser binding token.', {
      requestSent: false,
    });
  }
  const secure = redirectUri.startsWith('https://') ? '; Secure' : '';
  const cookiePath = derivePluginOAuthCookiePath(redirectUri);
  return `${PLUGIN_OAUTH_BROWSER_COOKIE}=${encodeURIComponent(token)}; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=600${secure}`;
}

export function formatClearPluginOAuthBrowserCookie(redirectUri: string): string {
  const secure = redirectUri.startsWith('https://') ? '; Secure' : '';
  const cookiePath = derivePluginOAuthCookiePath(redirectUri);
  return `${PLUGIN_OAUTH_BROWSER_COOKIE}=; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

export function computeDedicatedIssuerKey(input: {
  expectedIssuer: string;
  authorizationOrigin: string;
  tokenOrigin: string;
  clientId: string;
}): string {
  return computeSha256Hex(
    canonicalJson({
      expectedIssuer: input.expectedIssuer,
      authorizationOrigin: input.authorizationOrigin,
      tokenOrigin: input.tokenOrigin,
      clientId: input.clientId,
    }),
  ).slice(0, 16);
}

function hasAuthorityAtSign(raw: string): boolean {
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd === -1) return false;
  const afterScheme = raw.slice(schemeEnd + 3);
  const authEnd = afterScheme.search(/[/?#]/);
  const authority = authEnd === -1 ? afterScheme : afterScheme.slice(0, authEnd);
  return authority.includes('@');
}

function normalizeAppBaseUrl(appBaseUrl: string): string {
  if (typeof appBaseUrl !== 'string' || !appBaseUrl.trim() || CONTROL_CHAR_RE.test(appBaseUrl)) {
    throw new PluginOAuthError(400, 'INVALID_APP_BASE_URL', 'appBaseUrl must be a valid HTTP(S) URL.', {
      requestSent: false,
    });
  }
  const trimmed = appBaseUrl.trim();
  if (trimmed.includes('?') || trimmed.includes('#') || hasAuthorityAtSign(trimmed)) {
    throw new PluginOAuthError(
      400,
      'INVALID_APP_BASE_URL',
      'appBaseUrl must not contain query parameters, fragments, or userinfo.',
      { requestSent: false },
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PluginOAuthError(400, 'INVALID_APP_BASE_URL', 'appBaseUrl must be a valid HTTP(S) URL.', {
      requestSent: false,
    });
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new PluginOAuthError(
      400,
      'INVALID_APP_BASE_URL',
      'appBaseUrl must be an HTTP(S) URL without query parameters, fragments, or userinfo.',
      { requestSent: false },
    );
  }
  return parsed.href.replace(/\/+$/, '');
}

export function buildPluginOAuthRedirectUri(params: {
  appBaseUrl: string;
  issuerVerificationMode: IssuerVerificationMode;
  pluginId: string;
  connectorId: string | null;
  issuerKey: string;
}): { callbackPath: string; redirectUri: string } {
  const base = normalizeAppBaseUrl(params.appBaseUrl);
  if (!isIssuerVerificationMode(params.issuerVerificationMode)) {
    throw new PluginOAuthError(400, 'INVALID_ISSUER_MODE', 'Invalid issuer verification mode.', {
      requestSent: false,
    });
  }
  if (typeof params.pluginId !== 'string' || !PLUGIN_ID_REGEX.test(params.pluginId)) {
    throw new PluginOAuthError(400, 'INVALID_PLUGIN_ID', 'Invalid pluginId for OAuth redirect URI.', {
      requestSent: false,
    });
  }

  const isExternal = params.pluginId === 'external';
  if (isExternal) {
    if (typeof params.connectorId !== 'string' || !UUID_REGEX.test(params.connectorId)) {
      throw new PluginOAuthError(
        400,
        'INVALID_CONNECTOR_ID',
        'External plugin OAuth requires a valid connectorId.',
        { requestSent: false },
      );
    }
  } else if (params.connectorId !== null) {
    throw new PluginOAuthError(
      400,
      'INVALID_CONNECTOR_ID',
      'Native plugin OAuth must not specify a connectorId.',
      { requestSent: false },
    );
  }

  let callbackPath: string;
  if (params.issuerVerificationMode === 'rfc9207_iss') {
    callbackPath = '/connections/callback';
  } else {
    if (typeof params.issuerKey !== 'string' || !ISSUER_KEY_REGEX.test(params.issuerKey)) {
      throw new PluginOAuthError(400, 'INVALID_ISSUER_KEY', 'Invalid dedicated issuerKey.', {
        requestSent: false,
      });
    }
    callbackPath = isExternal
      ? `/connections/external/${params.connectorId!.toLowerCase()}/${params.issuerKey}/callback`
      : `/connections/native/${params.pluginId}/${params.issuerKey}/callback`;
  }

  return {
    callbackPath,
    redirectUri: `${base}${callbackPath}`,
  };
}

export function validateOAuthEndpointUrl(
  rawUrl: string,
  label: 'authorizationUrl' | 'tokenUrl' | 'revokeUrl',
  policy?: AddressPolicyConfig,
): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || CONTROL_CHAR_RE.test(rawUrl)) {
    throw new PluginOAuthError(400, 'INVALID_OAUTH_ENDPOINT', `${label} must be a valid URL.`, {
      requestSent: false,
    });
  }
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = validateConnectorUrl(trimmed, policy);
    assertNoSecretQueryParams(parsed, { forbidAnyQuery: label !== 'authorizationUrl' });
  } catch (err) {
    if (err instanceof StepError) {
      throw new PluginOAuthError(400, err.code || 'EGRESS_BLOCKED', err.message, {
        requestSent: false,
      });
    }
    throw err;
  }

  const redacted = redactUrlForLog(parsed);
  if (parsed.username !== '' || parsed.password !== '' || hasAuthorityAtSign(trimmed)) {
    throw new PluginOAuthError(400, 'EGRESS_BLOCKED', `${label} must not contain userinfo (${redacted}).`, {
      requestSent: false,
    });
  }
  if (parsed.hash !== '' || trimmed.includes('#')) {
    throw new PluginOAuthError(
      400,
      'INVALID_OAUTH_ENDPOINT',
      `${label} must not contain a URL fragment (${redacted}).`,
      { requestSent: false },
    );
  }
  if (label !== 'authorizationUrl' && (parsed.search !== '' || trimmed.includes('?'))) {
    throw new PluginOAuthError(
      400,
      'CONNECTOR_URL_SECRET_FORBIDDEN',
      `${label} must not contain query parameters (${redacted}).`,
      { requestSent: false },
    );
  }
  return parsed;
}

export function validateExpectedIssuer(rawIssuer: string, policy?: AddressPolicyConfig): string {
  if (typeof rawIssuer !== 'string') {
    throw new PluginOAuthError(400, 'INVALID_EXPECTED_ISSUER', 'expectedIssuer must be a string.', {
      requestSent: false,
    });
  }
  const trimmed = rawIssuer.trim();
  if (!trimmed || /[\u0000-\u001F\u007F\s]/.test(trimmed)) {
    throw new PluginOAuthError(
      400,
      'INVALID_EXPECTED_ISSUER',
      'expectedIssuer must be a non-empty URL without whitespace or control characters.',
      { requestSent: false },
    );
  }
  let parsed: URL;
  try {
    parsed = validateConnectorUrl(trimmed, policy);
  } catch (err) {
    if (err instanceof StepError) {
      throw new PluginOAuthError(400, err.code || 'EGRESS_BLOCKED', err.message, {
        requestSent: false,
      });
    }
    throw err;
  }
  if (
    parsed.search !== '' ||
    parsed.hash !== '' ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    hasAuthorityAtSign(trimmed)
  ) {
    throw new PluginOAuthError(
      400,
      'INVALID_EXPECTED_ISSUER',
      'expectedIssuer must not contain query parameters, fragments, or userinfo.',
      { requestSent: false },
    );
  }
  return trimmed;
}

export interface OAuthTokenRequestParams {
  tokenUrl: string;
  grantType: 'authorization_code' | 'refresh_token';
  clientId: string;
  clientSecret?: string | null;
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  /** Trusted internal config only (default 'form'); never read from HTTP requests or retried across encodings. */
  tokenRequestEncoding?: 'form' | 'json';
  code?: string;
  redirectUri?: string;
  codeVerifier?: string;
  refreshToken?: string;
  scopes?: readonly string[];
  httpClient: SafeHttpClient;
  addressPolicy?: AddressPolicyConfig;
  signal: AbortSignal;
  timeoutMs?: number;
}

export interface OAuthTokenResponse {
  accessToken: string;
  tokenType: string;
  refreshToken?: string;
  expiresIn?: number;
  tokenExpiresAt: Date | null;
  scope?: string;
}

function parseJsonRecordSafe(rawText: string): Record<string, unknown> | null {
  if (!rawText.trim()) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(rawText, (key, value) => {
      if (key && isUnsafeObjectKey(key)) {
        return undefined;
      }
      return value;
    });
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readOwnPresentField(
  record: Record<string, unknown>,
  key: string,
): { present: boolean; value: unknown } {
  if (!Object.hasOwn(record, key)) {
    return { present: false, value: undefined };
  }
  const value = record[key];
  if (value === undefined || value === null) {
    return { present: false, value: undefined };
  }
  return { present: true, value };
}

function assertCleanNonEmptyString(
  value: unknown,
  label: string,
  code = 'INVALID_OAUTH_TOKEN_PARAMS',
): string {
  if (typeof value !== 'string' || !value.trim() || CONTROL_CHAR_RE.test(value)) {
    throw new PluginOAuthError(400, code, `${label} must be a non-empty string without control characters.`, {
      requestSent: false,
    });
  }
  return value;
}

function mapTokenHttpStepError(err: StepError): PluginOAuthError {
  const requestSent = err.details?.requestSent === true;
  if (err.code === 'EGRESS_BLOCKED') {
    const status = err.details?.redirectBlocked ? 502 : 400;
    return new PluginOAuthError(
      status,
      'EGRESS_BLOCKED',
      err.details?.redirectBlocked ? 'OAuth token endpoint redirect blocked.' : err.message,
      { requestSent },
    );
  }
  if (err.code === 'RESPONSE_TOO_LARGE' || err.code === 'UNSUPPORTED_CONTENT_ENCODING') {
    return new PluginOAuthError(502, err.code, err.message, { requestSent });
  }
  if (err.details?.aborted) {
    return new PluginOAuthError(499, 'OAUTH_REQUEST_ABORTED', 'OAuth token request was aborted.', {
      requestSent,
    });
  }
  if (err.details?.timedOut) {
    return new PluginOAuthError(504, 'OAUTH_TOKEN_TIMEOUT', 'OAuth token request timed out.', {
      requestSent,
    });
  }
  if (err.category === 'RATE_LIMIT') {
    return new PluginOAuthError(429, 'OAUTH_RATE_LIMITED', 'OAuth token request rate limited.', {
      requestSent,
    });
  }
  return new PluginOAuthError(
    502,
    err.code || 'OAUTH_TOKEN_ENDPOINT_ERROR',
    'OAuth token endpoint request failed.',
    { requestSent },
  );
}

function parsePositiveExpiresInSeconds(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function encodeRfc6749FormComponent(value: string): string {
  // Matches RFC 6749 Appendix B / WHATWG application/x-www-form-urlencoded (`URLSearchParams`).
  return encodeURIComponent(value)
    .replace(/%20/g, '+')
    .replace(/[!'()~]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function parseTokenSuccessResponse(
  data: Record<string, unknown> | null,
  nowMs: number,
): OAuthTokenResponse {
  if (!data) {
    throw new PluginOAuthError(
      502,
      'OAUTH_TOKEN_RESPONSE_INVALID',
      'OAuth token endpoint returned an invalid JSON response.',
      { requestSent: true },
    );
  }

  const rawAccess = readOwnPresentField(data, 'access_token');
  if (
    !rawAccess.present ||
    typeof rawAccess.value !== 'string' ||
    !rawAccess.value.trim() ||
    CONTROL_CHAR_RE.test(rawAccess.value)
  ) {
    throw new PluginOAuthError(
      502,
      'OAUTH_TOKEN_RESPONSE_INVALID',
      'OAuth token response is missing a valid access_token.',
      { requestSent: true },
    );
  }

  const rawTokenType = readOwnPresentField(data, 'token_type');
  const tokenType = 'Bearer';
  if (rawTokenType.present) {
    if (
      typeof rawTokenType.value !== 'string' ||
      CONTROL_CHAR_RE.test(rawTokenType.value) ||
      rawTokenType.value.trim().toLowerCase() !== 'bearer'
    ) {
      throw new PluginOAuthError(
        502,
        'OAUTH_TOKEN_RESPONSE_INVALID',
        'OAuth token response contained an invalid token_type.',
        { requestSent: true },
      );
    }
  }

  const rawRefresh = readOwnPresentField(data, 'refresh_token');
  let refreshToken: string | undefined;
  if (rawRefresh.present) {
    if (
      typeof rawRefresh.value !== 'string' ||
      !rawRefresh.value.trim() ||
      CONTROL_CHAR_RE.test(rawRefresh.value)
    ) {
      throw new PluginOAuthError(
        502,
        'OAUTH_TOKEN_RESPONSE_INVALID',
        'OAuth token response contained an invalid refresh_token.',
        { requestSent: true },
      );
    }
    refreshToken = rawRefresh.value;
  }

  const rawExpiresIn = readOwnPresentField(data, 'expires_in');
  let expiresIn: number | undefined;
  let tokenExpiresAt: Date | null = null;
  if (rawExpiresIn.present) {
    const parsedExpiresIn = parsePositiveExpiresInSeconds(rawExpiresIn.value);
    if (parsedExpiresIn === null) {
      throw new PluginOAuthError(
        502,
        'OAUTH_TOKEN_RESPONSE_INVALID',
        'OAuth token response contained an invalid expires_in.',
        { requestSent: true },
      );
    }
    expiresIn = Math.min(parsedExpiresIn, MAX_TOKEN_EXPIRES_IN_SECONDS);
    tokenExpiresAt = new Date(nowMs + expiresIn * 1000);
  }

  const rawScope = readOwnPresentField(data, 'scope');
  let scope: string | undefined;
  if (rawScope.present) {
    if (typeof rawScope.value !== 'string' || CONTROL_CHAR_RE.test(rawScope.value)) {
      throw new PluginOAuthError(
        502,
        'OAUTH_TOKEN_RESPONSE_INVALID',
        'OAuth token response contained an invalid scope.',
        { requestSent: true },
      );
    }
    const trimmedScope = rawScope.value.trim();
    if (trimmedScope) {
      scope = trimmedScope;
    }
  }

  return {
    accessToken: rawAccess.value,
    tokenType,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(expiresIn !== undefined ? { expiresIn } : {}),
    tokenExpiresAt,
    ...(scope !== undefined ? { scope } : {}),
  };
}

/**
 * Executes an OAuth2 token endpoint POST (`authorization_code` or `refresh_token`)
 * via `SafeHttpClient`, enforcing SSRF/redirect guards and secret-free errors.
 */
export async function executeOAuthTokenRequest(
  params: OAuthTokenRequestParams,
  nowMs: number = Date.now(),
): Promise<OAuthTokenResponse> {
  if (!params.signal || typeof params.signal.aborted !== 'boolean') {
    throw new PluginOAuthError(400, 'INVALID_OAUTH_TOKEN_PARAMS', 'AbortSignal is required.', {
      requestSent: false,
    });
  }
  if (params.signal.aborted) {
    throw new PluginOAuthError(499, 'OAUTH_REQUEST_ABORTED', 'OAuth token request was aborted.', {
      requestSent: false,
    });
  }

  const parsedTokenUrl = validateOAuthEndpointUrl(params.tokenUrl, 'tokenUrl', params.addressPolicy);

  if (!isTokenEndpointAuthMethod(params.tokenEndpointAuthMethod)) {
    throw new PluginOAuthError(
      400,
      'INVALID_TOKEN_AUTH_METHOD',
      'Unsupported token endpoint authentication method.',
      { requestSent: false },
    );
  }

  const clientId = assertCleanNonEmptyString(params.clientId, 'clientId').trim();
  const form = new URLSearchParams();
  form.set('grant_type', params.grantType);

  if (params.grantType === 'authorization_code') {
    form.set('code', assertCleanNonEmptyString(params.code, 'code'));
    form.set('redirect_uri', assertCleanNonEmptyString(params.redirectUri, 'redirectUri'));
    form.set('code_verifier', assertCleanNonEmptyString(params.codeVerifier, 'codeVerifier'));
  } else if (params.grantType === 'refresh_token') {
    form.set('refresh_token', assertCleanNonEmptyString(params.refreshToken, 'refreshToken'));
    if (params.scopes !== undefined) {
      if (!Array.isArray(params.scopes)) {
        throw new PluginOAuthError(400, 'INVALID_OAUTH_SCOPES', 'OAuth scopes must be an array.', {
          requestSent: false,
        });
      }
      if (params.scopes.length > 0) {
        const cleanedScopes = params.scopes.map((s) => {
          const trimmed = assertCleanNonEmptyString(s, 'scope', 'INVALID_OAUTH_SCOPES').trim();
          if (/\s/.test(trimmed)) {
            throw new PluginOAuthError(
              400,
              'INVALID_OAUTH_SCOPES',
              'Each OAuth scope must be a non-empty token without whitespace.',
              { requestSent: false },
            );
          }
          return trimmed;
        });
        form.set('scope', cleanedScopes.join(' '));
      }
    }
  } else {
    throw new PluginOAuthError(400, 'UNSUPPORTED_GRANT_TYPE', 'Unsupported OAuth grant type.', {
      requestSent: false,
    });
  }

  const encoding = params.tokenRequestEncoding === 'json' ? 'json' : 'form';
  const headers: Record<string, string> = {
    'Content-Type':
      encoding === 'json' ? 'application/json' : 'application/x-www-form-urlencoded',
    Accept: 'application/json',
    'Cache-Control': 'no-store',
  };

  if (params.tokenEndpointAuthMethod === 'client_secret_post') {
    const clientSecret = assertCleanNonEmptyString(
      params.clientSecret,
      'clientSecret',
      'OAUTH_CLIENT_SECRET_REQUIRED',
    );
    form.set('client_id', clientId);
    form.set('client_secret', clientSecret);
  } else if (params.tokenEndpointAuthMethod === 'client_secret_basic') {
    const clientSecret = assertCleanNonEmptyString(
      params.clientSecret,
      'clientSecret',
      'OAUTH_CLIENT_SECRET_REQUIRED',
    );
    const basicCredentials = Buffer.from(
      `${encodeRfc6749FormComponent(clientId)}:${encodeRfc6749FormComponent(clientSecret)}`,
      'utf8',
    ).toString('base64');
    headers.Authorization = `Basic ${basicCredentials}`;
  } else {
    if (typeof params.clientSecret === 'string' && params.clientSecret.length > 0) {
      throw new PluginOAuthError(
        400,
        'OAUTH_CLIENT_SECRET_FORBIDDEN',
        'clientSecret must not be supplied when tokenEndpointAuthMethod is none.',
        { requestSent: false },
      );
    }
    form.set('client_id', clientId);
  }

  const body =
    encoding === 'json'
      ? JSON.stringify(Object.fromEntries(form.entries()))
      : form.toString();

  let response;
  try {
    response = await params.httpClient.request(
      parsedTokenUrl,
      {
        method: 'POST',
        headers,
        body,
        signal: params.signal,
        timeoutMs: params.timeoutMs ?? DEFAULT_TOKEN_TIMEOUT_MS,
      },
      'write',
    );
  } catch (err) {
    if (err instanceof PluginOAuthError) {
      throw err;
    }
    if (err instanceof StepError) {
      throw mapTokenHttpStepError(err);
    }
    throw new PluginOAuthError(
      502,
      'OAUTH_TOKEN_ENDPOINT_ERROR',
      'OAuth token endpoint request failed.',
      { requestSent: true },
    );
  }

  if (response.body.byteLength > MAX_TOKEN_RESPONSE_BYTES) {
    throw new PluginOAuthError(
      502,
      'RESPONSE_TOO_LARGE',
      `OAuth token response exceeded ${MAX_TOKEN_RESPONSE_BYTES} bytes.`,
      { requestSent: true },
    );
  }

  const rawBody = Buffer.from(response.body).toString('utf8');
  const parsedBody = parseJsonRecordSafe(rawBody);

  if (
    parsedBody &&
    (response.status === 200 ||
      response.status === 400 ||
      response.status === 401 ||
      response.status === 403)
  ) {
    const rawErr = readOwnPresentField(parsedBody, 'error');
    if (
      rawErr.present &&
      typeof rawErr.value === 'string' &&
      OAUTH_ERROR_CODE_REGEX.test(rawErr.value)
    ) {
      const oauthErr = rawErr.value;
      const isTerminal = TERMINAL_OAUTH_REFRESH_ERRORS.has(oauthErr.toLowerCase());
      throw new PluginOAuthError(
        response.status === 401 || response.status === 403 ? response.status : 400,
        isTerminal ? 'OAUTH_GRANT_REJECTED' : 'OAUTH_TOKEN_EXCHANGE_FAILED',
        `OAuth token endpoint rejected request (${oauthErr}).`,
        { oauthError: oauthErr, requestSent: true },
      );
    }
  }

  if (response.status === 429) {
    throw new PluginOAuthError(
      429,
      'OAUTH_RATE_LIMITED',
      'OAuth token endpoint rate-limited the request.',
      { requestSent: true },
    );
  }

  if (response.status < 200 || response.status >= 300) {
    throw new PluginOAuthError(
      502,
      'OAUTH_TOKEN_ENDPOINT_ERROR',
      'OAuth token endpoint returned an error.',
      { requestSent: true },
    );
  }

  return parseTokenSuccessResponse(parsedBody, nowMs);
}

export interface PluginOAuthStateStore {
  createState(input: CreatePluginOAuthStateInput, nowMs?: number): Promise<PluginOAuthStateRow>;
  consumeState(
    input: ConsumePluginOAuthStateInput,
    nowMs?: number,
  ): Promise<{ state: PluginOAuthStateRow; hasOtherPendingStates: boolean } | null>;
}

export interface PluginOAuthEngineOptions {
  stateRepo: PluginOAuthStateStore;
  httpClient: SafeHttpClient;
  appBaseUrl: string;
  addressPolicy?: AddressPolicyConfig;
  clock?: () => number;
}

export interface StartPluginOAuthInput {
  pluginId: string;
  connectorId: string | null;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  userId: string;
  sessionId: string;
  authorizationUrl: string;
  tokenUrl: string;
  revokeUrl?: string;
  clientId: string;
  scopes?: readonly string[];
  issuerVerificationMode: IssuerVerificationMode;
  expectedIssuer: string;
  authConfigHash: string;
  authConfigVersion: number;
  expectedGrantIdentityVersion?: number | null;
  existingBrowserCookie?: string | null;
  returnTo?: string | null;
  extraAuthorizeParams?: Record<string, string>;
}

export interface StartPluginOAuthResult {
  authorizationUrl: string;
  redirectUri: string;
  callbackPath: string;
  issuerKey: string;
  setCookieHeader: string;
  expiresAt: Date;
}

export type PluginOAuthCallbackRoute =
  | { kind: 'shared' }
  | { kind: 'native_dedicated'; pluginId: string; issuerKey: string }
  | { kind: 'external_dedicated'; connectorId: string; issuerKey: string };

export interface ConsumePluginOAuthCallbackInput {
  userId: string;
  sessionId: string;
  code: string;
  state: string;
  browserCookieToken: string | null;
  issValues: readonly string[];
  callbackRoute: PluginOAuthCallbackRoute;
}

export interface VerifiedOAuthCallbackState {
  state: PluginOAuthStateRow;
  clearCookieHeader: string | null;
}

export interface ExchangeAuthorizationCodeInput {
  verifiedState: PluginOAuthStateRow;
  code: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string | null;
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  /** Trusted internal config only (default 'form'). */
  tokenRequestEncoding?: 'form' | 'json';
  signal: AbortSignal;
  timeoutMs?: number;
}

function validateOptionalReturnTo(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) {
    throw new PluginOAuthError(400, 'RETURN_TO_INVALID', 'Invalid returnTo target.', {
      requestSent: false,
    });
  }
  const trimmed = raw.trim();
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
    return `/c/${convMatch[1]!.toLowerCase()}`;
  }
  throw new PluginOAuthError(400, 'RETURN_TO_INVALID', 'Invalid returnTo target.', {
    requestSent: false,
  });
}

function normalizeStartScopes(rawScopes: readonly string[] | undefined): string[] {
  if (rawScopes === undefined) {
    return [];
  }
  if (!Array.isArray(rawScopes)) {
    throw new PluginOAuthError(400, 'INVALID_OAUTH_SCOPES', 'OAuth scopes must be an array.', {
      requestSent: false,
    });
  }
  const normalized: string[] = [];
  for (const scope of rawScopes) {
    if (
      typeof scope !== 'string' ||
      !scope ||
      /\s/.test(scope) ||
      CONTROL_CHAR_RE.test(scope)
    ) {
      throw new PluginOAuthError(
        400,
        'INVALID_OAUTH_SCOPES',
        'Each OAuth scope must be a non-empty token without whitespace.',
        { requestSent: false },
      );
    }
    normalized.push(scope);
  }
  return normalized;
}

function assertLowercaseUuid(value: unknown, code: string, label: string): string {
  if (typeof value !== 'string' || !UUID_REGEX.test(value)) {
    throw new PluginOAuthError(400, code, `${label} must be a valid UUID.`, {
      requestSent: false,
    });
  }
  return value.toLowerCase();
}

function isValidIssValues(issValues: unknown): issValues is readonly string[] {
  if (!Array.isArray(issValues)) {
    return false;
  }
  for (let i = 0; i < issValues.length; i++) {
    const value = issValues[i];
    if (typeof value !== 'string' || CONTROL_CHAR_RE.test(value)) {
      return false;
    }
  }
  return true;
}

function verifyMixUpProtection(
  state: PluginOAuthStateRow,
  callbackRoute: PluginOAuthCallbackRoute,
  issValues: readonly string[],
  normalizedAppBaseUrl: string,
  clearCookieHeader: string | null,
): void {
  if (!isValidIssValues(issValues)) {
    throw new PluginOAuthError(
      400,
      'OAUTH_ISSUER_MISMATCH',
      'OAuth callback iss parameter format is invalid.',
      { clearCookieHeader, requestSent: false },
    );
  }
  if (callbackRoute.kind === 'shared') {
    const expectedRedirect = `${normalizedAppBaseUrl}/connections/callback`;
    if (
      state.issuer_verification_mode !== 'rfc9207_iss' ||
      state.redirect_uri !== expectedRedirect
    ) {
      throw new PluginOAuthError(
        400,
        'OAUTH_CALLBACK_ROUTE_MISMATCH',
        'OAuth callback route does not match initiated verification mode or redirect URI.',
        { clearCookieHeader, requestSent: false },
      );
    }
  } else if (callbackRoute.kind === 'native_dedicated') {
    const expectedRedirect = `${normalizedAppBaseUrl}/connections/native/${callbackRoute.pluginId}/${callbackRoute.issuerKey}/callback`;
    if (
      state.issuer_verification_mode !== 'dedicated_redirect_uri' ||
      state.plugin_id === 'external' ||
      state.plugin_id !== callbackRoute.pluginId ||
      state.connector_id !== null ||
      !ISSUER_KEY_REGEX.test(callbackRoute.issuerKey) ||
      state.redirect_uri !== expectedRedirect
    ) {
      throw new PluginOAuthError(
        400,
        'OAUTH_CALLBACK_ROUTE_MISMATCH',
        'OAuth callback route does not match initiated native plugin or issuer key.',
        { clearCookieHeader, requestSent: false },
      );
    }
  } else if (callbackRoute.kind === 'external_dedicated') {
    const normalizedConnectorId = UUID_REGEX.test(callbackRoute.connectorId)
      ? callbackRoute.connectorId.toLowerCase()
      : '';
    const expectedRedirect = `${normalizedAppBaseUrl}/connections/external/${normalizedConnectorId}/${callbackRoute.issuerKey}/callback`;
    if (
      state.issuer_verification_mode !== 'dedicated_redirect_uri' ||
      state.plugin_id !== 'external' ||
      !normalizedConnectorId ||
      state.connector_id !== normalizedConnectorId ||
      !ISSUER_KEY_REGEX.test(callbackRoute.issuerKey) ||
      state.redirect_uri !== expectedRedirect
    ) {
      throw new PluginOAuthError(
        400,
        'OAUTH_CALLBACK_ROUTE_MISMATCH',
        'OAuth callback route does not match initiated external connector or issuer key.',
        { clearCookieHeader, requestSent: false },
      );
    }
  } else {
    throw new PluginOAuthError(
      400,
      'OAUTH_CALLBACK_ROUTE_MISMATCH',
      'Unsupported OAuth callback route.',
      { clearCookieHeader, requestSent: false },
    );
  }

  if (issValues.length > 1) {
    throw new PluginOAuthError(
      400,
      'OAUTH_DUPLICATE_ISSUER_PARAM',
      'Multiple OAuth iss parameters were received.',
      { clearCookieHeader, requestSent: false },
    );
  }

  if (state.issuer_verification_mode === 'rfc9207_iss') {
    if (issValues.length !== 1 || issValues[0] !== state.expected_issuer) {
      throw new PluginOAuthError(
        400,
        'OAUTH_ISSUER_MISMATCH',
        'OAuth callback iss parameter is missing or does not match expected issuer.',
        { clearCookieHeader, requestSent: false },
      );
    }
  } else if (issValues.length === 1 && issValues[0] !== state.expected_issuer) {
    throw new PluginOAuthError(
      400,
      'OAUTH_ISSUER_MISMATCH',
      'OAuth callback iss parameter does not match expected issuer.',
      { clearCookieHeader, requestSent: false },
    );
  }
}

/**
 * Deep OAuth2 + PKCE engine enforcing RFC 9700 §4.4.2 Mix-Up Protection (R2-05 / H-04),
 * atomic single-use browser-bound state consumption, and SSRF-safe token exchange.
 */
export class PluginOAuthEngine {
  private readonly stateRepo: PluginOAuthStateStore;
  private readonly httpClient: SafeHttpClient;
  private readonly normalizedAppBaseUrl: string;
  private readonly addressPolicy?: AddressPolicyConfig;
  private readonly clock: () => number;

  constructor(options: PluginOAuthEngineOptions) {
    this.stateRepo = options.stateRepo;
    this.httpClient = options.httpClient;
    this.normalizedAppBaseUrl = normalizeAppBaseUrl(options.appBaseUrl);
    this.addressPolicy = options.addressPolicy;
    this.clock = options.clock ?? Date.now;
  }

  async startAuthorization(input: StartPluginOAuthInput): Promise<StartPluginOAuthResult> {
    if (typeof input.pluginId !== 'string' || !PLUGIN_ID_REGEX.test(input.pluginId)) {
      throw new PluginOAuthError(400, 'INVALID_PLUGIN_ID', 'Invalid pluginId.', {
        requestSent: false,
      });
    }
    const isExternal = input.pluginId === 'external';
    let normalizedConnectorId: string | null = null;
    if (isExternal) {
      normalizedConnectorId = assertLowercaseUuid(
        input.connectorId,
        'INVALID_CONNECTOR_ID',
        'connectorId',
      );
    } else if (input.connectorId !== null) {
      throw new PluginOAuthError(
        400,
        'INVALID_CONNECTOR_ID',
        'Native plugin OAuth must not specify connectorId.',
        { requestSent: false },
      );
    }

    if (input.workspaceMode !== 'personal' && input.workspaceMode !== 'organization') {
      throw new PluginOAuthError(400, 'INVALID_WORKSPACE_MODE', 'Invalid workspaceMode.', {
        requestSent: false,
      });
    }
    let normalizedWorkspaceId: string | null = null;
    if (input.workspaceMode === 'organization') {
      normalizedWorkspaceId = assertLowercaseUuid(
        input.workspaceId,
        'INVALID_WORKSPACE_ID',
        'workspaceId',
      );
    } else if (input.workspaceId !== null) {
      throw new PluginOAuthError(
        400,
        'INVALID_WORKSPACE_ID',
        'Personal workspace OAuth must not specify workspaceId.',
        { requestSent: false },
      );
    }

    const userId = assertLowercaseUuid(input.userId, 'INVALID_USER_ID', 'userId');
    const sessionId = assertLowercaseUuid(input.sessionId, 'INVALID_SESSION', 'sessionId');

    const parsedAuthUrl = validateOAuthEndpointUrl(
      input.authorizationUrl,
      'authorizationUrl',
      this.addressPolicy,
    );
    const parsedTokenUrl = validateOAuthEndpointUrl(
      input.tokenUrl,
      'tokenUrl',
      this.addressPolicy,
    );
    if (input.revokeUrl !== undefined) {
      validateOAuthEndpointUrl(input.revokeUrl, 'revokeUrl', this.addressPolicy);
    }

    const expectedIssuer = validateExpectedIssuer(input.expectedIssuer, this.addressPolicy);
    const clientId = assertCleanNonEmptyString(input.clientId, 'clientId', 'INVALID_CLIENT_ID').trim();
    if (!isIssuerVerificationMode(input.issuerVerificationMode)) {
      throw new PluginOAuthError(400, 'INVALID_ISSUER_MODE', 'Invalid issuer verification mode.', {
        requestSent: false,
      });
    }
    if (typeof input.authConfigHash !== 'string' || !SHA256_HEX_REGEX.test(input.authConfigHash)) {
      throw new PluginOAuthError(400, 'INVALID_AUTH_CONFIG_HASH', 'Invalid authConfigHash.', {
        requestSent: false,
      });
    }
    if (!Number.isSafeInteger(input.authConfigVersion) || input.authConfigVersion < 1) {
      throw new PluginOAuthError(400, 'INVALID_AUTH_CONFIG_VERSION', 'Invalid authConfigVersion.', {
        requestSent: false,
      });
    }
    if (
      input.expectedGrantIdentityVersion !== undefined &&
      input.expectedGrantIdentityVersion !== null &&
      (!Number.isSafeInteger(input.expectedGrantIdentityVersion) ||
        input.expectedGrantIdentityVersion < 0)
    ) {
      throw new PluginOAuthError(
        400,
        'INVALID_EXPECTED_GRANT_VERSION',
        'expectedGrantIdentityVersion must be null or a non-negative safe integer.',
        { requestSent: false },
      );
    }

    const scopes = normalizeStartScopes(input.scopes);
    const returnTo = validateOptionalReturnTo(input.returnTo);

    const issuerKey = computeDedicatedIssuerKey({
      expectedIssuer,
      authorizationOrigin: parsedAuthUrl.origin,
      tokenOrigin: parsedTokenUrl.origin,
      clientId,
    });

    const { callbackPath, redirectUri } = buildPluginOAuthRedirectUri({
      appBaseUrl: this.normalizedAppBaseUrl,
      issuerVerificationMode: input.issuerVerificationMode,
      pluginId: input.pluginId,
      connectorId: normalizedConnectorId,
      issuerKey,
    });

    const authUrl = new URL(parsedAuthUrl.href);
    for (const key of new Set(authUrl.searchParams.keys())) {
      if (PROTECTED_AUTHORIZE_PARAMS.has(key.toLowerCase())) {
        authUrl.searchParams.delete(key);
      }
    }
    if (input.extraAuthorizeParams !== undefined) {
      if (!isPlainObject(input.extraAuthorizeParams)) {
        throw new PluginOAuthError(
          400,
          'INVALID_EXTRA_AUTHORIZE_PARAMS',
          'extraAuthorizeParams must be a plain object.',
          { requestSent: false },
        );
      }
      for (const key of Object.keys(input.extraAuthorizeParams)) {
        if (isUnsafeObjectKey(key) || PROTECTED_AUTHORIZE_PARAMS.has(key.toLowerCase())) {
          continue;
        }
        const val = input.extraAuthorizeParams[key];
        if (typeof val !== 'string' || CONTROL_CHAR_RE.test(key) || CONTROL_CHAR_RE.test(val)) {
          throw new PluginOAuthError(
            400,
            'INVALID_EXTRA_AUTHORIZE_PARAMS',
            'extraAuthorizeParams entries must be clean strings.',
            { requestSent: false },
          );
        }
        authUrl.searchParams.set(key, val);
      }
    }

    try {
      assertNoSecretQueryParams(authUrl);
    } catch (err) {
      if (err instanceof StepError) {
        throw new PluginOAuthError(
          400,
          err.code || 'CONNECTOR_URL_SECRET_FORBIDDEN',
          err.message,
          { requestSent: false },
        );
      }
      throw err;
    }

    const pkce = generatePkcePair();
    const state = randomBytes(32).toString('base64url');
    const browserToken = isValidBrowserBindingToken(input.existingBrowserCookie)
      ? input.existingBrowserCookie
      : randomBytes(32).toString('base64url');
    const nowMs = this.clock();
    const expiresAt = new Date(nowMs + PLUGIN_OAUTH_STATE_TTL_MS);

    await this.stateRepo.createState(
      {
        stateHash: computeSha256Hex(state),
        pluginId: input.pluginId,
        connectorId: normalizedConnectorId,
        workspaceMode: input.workspaceMode,
        workspaceId: normalizedWorkspaceId,
        userId,
        sessionId,
        codeVerifier: pkce.codeVerifier,
        browserBindingHash: computeSha256Hex(browserToken),
        issuerVerificationMode: input.issuerVerificationMode,
        expectedIssuer,
        redirectUri,
        authConfigHash: input.authConfigHash,
        authConfigVersion: input.authConfigVersion,
        expectedGrantIdentityVersion: input.expectedGrantIdentityVersion ?? null,
        returnTo,
        expiresAt,
      },
      nowMs,
    );

    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', pkce.codeChallenge);
    authUrl.searchParams.set('code_challenge_method', pkce.codeChallengeMethod);
    if (scopes.length > 0) {
      authUrl.searchParams.set('scope', scopes.join(' '));
    } else {
      authUrl.searchParams.delete('scope');
    }

    return {
      authorizationUrl: authUrl.toString(),
      redirectUri,
      callbackPath,
      issuerKey,
      setCookieHeader: formatPluginOAuthBrowserCookie(browserToken, redirectUri),
      expiresAt,
    };
  }

  async consumeCallback(
    input: ConsumePluginOAuthCallbackInput,
  ): Promise<VerifiedOAuthCallbackState> {
    if (
      typeof input.code !== 'string' ||
      !input.code.trim() ||
      CONTROL_CHAR_RE.test(input.code) ||
      typeof input.state !== 'string' ||
      !input.state.trim() ||
      CONTROL_CHAR_RE.test(input.state) ||
      !isValidBrowserBindingToken(input.browserCookieToken) ||
      !UUID_REGEX.test(input.userId) ||
      !UUID_REGEX.test(input.sessionId)
    ) {
      throw new PluginOAuthError(
        400,
        'OAUTH_STATE_INVALID',
        'OAuth callback state, code, or browser binding is missing or invalid.',
        { requestSent: false },
      );
    }

    if (!isValidIssValues(input.issValues)) {
      throw new PluginOAuthError(
        400,
        'OAUTH_ISSUER_MISMATCH',
        'OAuth callback iss parameter format is invalid.',
        { requestSent: false },
      );
    }

    const nowMs = this.clock();
    const consumed = await this.stateRepo.consumeState(
      {
        stateHash: computeSha256Hex(input.state),
        userId: input.userId.toLowerCase(),
        sessionId: input.sessionId.toLowerCase(),
        browserBindingHash: computeSha256Hex(input.browserCookieToken),
      },
      nowMs,
    );

    if (!consumed) {
      throw new PluginOAuthError(
        400,
        'OAUTH_STATE_INVALID',
        'OAuth state is invalid, expired, or already consumed.',
        { requestSent: false },
      );
    }

    const clearCookieHeader = consumed.hasOtherPendingStates
      ? null
      : formatClearPluginOAuthBrowserCookie(consumed.state.redirect_uri);

    verifyMixUpProtection(
      consumed.state,
      input.callbackRoute,
      input.issValues,
      this.normalizedAppBaseUrl,
      clearCookieHeader,
    );

    return {
      state: consumed.state,
      clearCookieHeader,
    };
  }

  async exchangeAuthorizationCode(
    input: ExchangeAuthorizationCodeInput,
  ): Promise<OAuthTokenResponse> {
    return executeOAuthTokenRequest(
      {
        tokenUrl: input.tokenUrl,
        grantType: 'authorization_code',
        clientId: input.clientId,
        clientSecret: input.clientSecret,
        tokenEndpointAuthMethod: input.tokenEndpointAuthMethod,
        ...(input.tokenRequestEncoding !== undefined
          ? { tokenRequestEncoding: input.tokenRequestEncoding }
          : {}),
        code: input.code,
        redirectUri: input.verifiedState.redirect_uri,
        codeVerifier: input.verifiedState.code_verifier,
        httpClient: this.httpClient,
        addressPolicy: this.addressPolicy,
        signal: input.signal,
        timeoutMs: input.timeoutMs,
      },
      this.clock(),
    );
  }
}
