import {
  EXTERNAL_OAUTH_ENABLED_IN_PHASE_3,
  isExternalAuthType,
  isExternalStaticAuthType,
  isIssuerVerificationMode,
  isPlainObject,
  isTokenEndpointAuthMethod,
  isUnsafeObjectKey,
  type ExternalAuthType,
  type ExternalOAuth2AuthConfig,
  type ExternalOAuthPublicMeta,
  type ExternalStaticAuthType,
  type IssuerVerificationMode,
  type TokenEndpointAuthMethod,
} from '@wap/tool-schemas';
import { StepError } from '../base-adapter.js';
import {
  assertNoSecretQueryParams,
  redactUrlForLog,
  validateConnectorUrl,
  type AddressPolicyConfig,
} from '../http/address-policy.js';

export { EXTERNAL_OAUTH_ENABLED_IN_PHASE_3 };

export interface VerifiedStaticCredential {
  authType: ExternalStaticAuthType;
  authConfig: Record<string, unknown>;
  secret: Record<string, unknown> | null;
}

export type ExternalCredentialProvider = (signal: AbortSignal) => Promise<VerifiedStaticCredential>;

export interface AppliedStaticExternalAuth {
  url: URL;
  headers: Headers;
  redactedTargetUrl: string;
}

export interface PublicExternalAuthSummary {
  authType: string;
  authConfig: Record<string, unknown>;
  oauthEnabled: boolean;
  targetUrl?: string;
  oauthMeta?: ExternalOAuthPublicMeta;
}

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const INVALID_HEADER_VALUE_RE = /[^\t\x20-\xFF]/;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const QUERY_PARAM_NAME_RE = /^[^\s\r\n\u0000=&#?]+$/;
const FORBIDDEN_CUSTOM_AUTH_HEADERS = new Set([
  'host',
  'cookie',
  'set-cookie',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
]);

const FORBIDDEN_PUBLIC_CONFIG_KEYS = new Set([
  'apikey',
  'clientsecret',
  'accesstoken',
  'refreshtoken',
  'bearertoken',
  'idtoken',
  'password',
  'passwd',
  'passphrase',
  'secret',
  'secretkey',
  'privatekey',
  'token',
  'authorization',
  'cookie',
  'setcookie',
  'encryptedsecret',
  'sessiontoken',
  'authtoken',
  'oauthtoken',
  'credentials',
  'signingkey',
  'signingsecret',
  'webhooksecret',
  'basicauth',
  'tokenvalue',
  'keyvalue',
  'secretvalue',
]);

const SECRET_CONFIG_KEY_SUFFIX_RE =
  /(?:secret|password|passwd|passphrase|privatekey|apikey|accesstoken|refreshtoken|bearertoken|idtoken|encryptedsecret|authtoken|sessiontoken|signingkey|cookie)$/;

function isSecretConfigKey(key: string): boolean {
  const normalized = key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  if (!normalized) return false;
  return (
    FORBIDDEN_PUBLIC_CONFIG_KEYS.has(normalized) ||
    SECRET_CONFIG_KEY_SUFFIX_RE.test(normalized)
  );
}

function scrubAuthConfigValue(value: unknown, depth = 0): unknown {
  if (depth > 16) return '[redacted]';
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubAuthConfigValue(item, depth + 1));
  }
  if (!isPlainObject(value)) {
    return null;
  }
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (isUnsafeObjectKey(key) || isSecretConfigKey(key)) {
      continue;
    }
    const prop = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (prop !== undefined && typeof prop !== 'function' && typeof prop !== 'symbol') {
      clean[key] = scrubAuthConfigValue(prop, depth + 1);
    }
  }
  return clean;
}

/**
 * Builds a secret-free public auth metadata summary for UI/DTOs.
 * Defaults `oauthEnabled` to `false` (Phase 3 compatibility) unless explicitly passed.
 */
export function toPublicExternalAuthSummary(input: {
  authType: string;
  authConfig?: Record<string, unknown>;
  redactedTargetUrl?: string;
  oauthEnabled?: boolean;
  oauthMeta?: ExternalOAuthPublicMeta;
}): PublicExternalAuthSummary {
  const scrubbed = isPlainObject(input.authConfig)
    ? (scrubAuthConfigValue(input.authConfig) as Record<string, unknown>)
    : {};
  return {
    authType: input.authType,
    authConfig: scrubbed,
    oauthEnabled: input.oauthEnabled ?? EXTERNAL_OAUTH_ENABLED_IN_PHASE_3,
    ...(input.redactedTargetUrl ? { targetUrl: redactUrlForLog(input.redactedTargetUrl) } : {}),
    ...(input.oauthMeta ? { oauthMeta: input.oauthMeta } : {}),
  };
}

/**
 * Enforces that an external connector uses only supported Phase 3 static auth modes.
 * Rejects `oauth2_pkce` fail-closed with `OAUTH2_NOT_ENABLED_IN_PHASE_3`.
 */
export function assertSupportedPhase3AuthType(
  authType: unknown,
): asserts authType is ExternalStaticAuthType {
  const normalizedAuthType = typeof authType === 'string' ? authType.trim().toLowerCase() : '';
  if (normalizedAuthType === 'oauth2_pkce' || normalizedAuthType === 'oauth2') {
    throw new StepError({
      message: 'OAuth2 authentication is not enabled in Phase 3',
      category: 'VALIDATION',
      code: 'OAUTH2_NOT_ENABLED_IN_PHASE_3',
      statusCode: 400,
      retryable: false,
      details: {
        requestSent: false,
        code: 'OAUTH2_NOT_ENABLED_IN_PHASE_3',
        oauthEnabled: EXTERNAL_OAUTH_ENABLED_IN_PHASE_3,
      },
    });
  }
  if (!isExternalStaticAuthType(authType)) {
    throw new StepError({
      message: 'Unsupported external connector authType',
      category: 'VALIDATION',
      code: 'UNSUPPORTED_AUTH_TYPE',
      statusCode: 400,
      retryable: false,
      details: {
        requestSent: false,
        code: 'UNSUPPORTED_AUTH_TYPE',
        oauthEnabled: EXTERNAL_OAUTH_ENABLED_IN_PHASE_3,
      },
    });
  }
}

/**
 * Enforces supported external connector auth types gated by the `oauthEnabled` kill-switch.
 * When `oauthEnabled` is not explicitly `true`, delegates to `assertSupportedPhase3AuthType`.
 */
export function assertSupportedExternalAuthType(
  authType: unknown,
  options?: { oauthEnabled?: boolean },
): asserts authType is ExternalAuthType {
  if (options?.oauthEnabled !== true) {
    assertSupportedPhase3AuthType(authType);
    return;
  }
  if (!isExternalAuthType(authType)) {
    throw new StepError({
      message: 'Unsupported external connector authType',
      category: 'VALIDATION',
      code: 'UNSUPPORTED_AUTH_TYPE',
      statusCode: 400,
      retryable: false,
      details: {
        requestSent: false,
        code: 'UNSUPPORTED_AUTH_TYPE',
        oauthEnabled: true,
      },
    });
  }
}

const MAX_OAUTH_CLIENT_ID_LENGTH = 256;
const MAX_OAUTH_SCOPES_COUNT = 50;
const MAX_OAUTH_SCOPE_LENGTH = 256;
const MAX_OAUTH_CONFIG_DEPTH = 16;

function createOAuthConfigValidationError(code: string, message: string): StepError {
  return new StepError({
    message,
    category: 'VALIDATION',
    code,
    statusCode: 400,
    retryable: false,
    details: {
      requestSent: false,
      code,
    },
  });
}

function assertNoUnsafeOrSecretKeysInOAuthConfig(value: unknown, depth = 0): void {
  if (depth > MAX_OAUTH_CONFIG_DEPTH) {
    throw createOAuthConfigValidationError(
      'INVALID_OAUTH_CONFIG',
      `OAuth2 authConfig exceeds maximum nesting depth (${MAX_OAUTH_CONFIG_DEPTH}).`,
    );
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoUnsafeOrSecretKeysInOAuthConfig(item, depth + 1);
    }
    return;
  }
  if (!isPlainObject(value)) {
    throw createOAuthConfigValidationError(
      'INVALID_OAUTH_CONFIG',
      'OAuth2 authConfig must contain only JSON-serializable plain objects, arrays, and primitives.',
    );
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (isUnsafeObjectKey(key)) {
      throw createOAuthConfigValidationError(
        'INVALID_OAUTH_CONFIG',
        `Unsafe key '${key}' in OAuth2 authConfig.`,
      );
    }
    if (isSecretConfigKey(key)) {
      throw createOAuthConfigValidationError(
        'CONNECTOR_AUTH_SECRET_FORBIDDEN',
        `Secret-bearing field '${key}' is forbidden in OAuth2 authConfig; store secrets via ExternalCredentialVault.`,
      );
    }
    const prop = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (prop !== undefined) {
      assertNoUnsafeOrSecretKeysInOAuthConfig(prop, depth + 1);
    }
  }
}

function hasAuthorityAtSign(raw: string): boolean {
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd === -1) return false;
  const afterScheme = raw.slice(schemeEnd + 3);
  const authEnd = afterScheme.search(/[/?#]/);
  const authority = authEnd === -1 ? afterScheme : afterScheme.slice(0, authEnd);
  return authority.includes('@');
}

function normalizeUrlValidationStepError(err: unknown, fallbackCode: string): never {
  if (err instanceof StepError) {
    if (err.statusCode === 400 && err.details?.requestSent === false) {
      throw err;
    }
    throw new StepError({
      message: err.message,
      category: 'VALIDATION',
      code: err.code || fallbackCode,
      statusCode: 400,
      retryable: false,
      details: {
        ...(err.details ?? {}),
        requestSent: false,
        code: err.code || fallbackCode,
      },
    });
  }
  throw err;
}

function validateOAuthConfigUrl(
  rawUrl: unknown,
  label: 'authorizationUrl' | 'tokenUrl' | 'revokeUrl',
  policy?: AddressPolicyConfig,
): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || CONTROL_CHAR_RE.test(rawUrl)) {
    throw createOAuthConfigValidationError(
      'INVALID_OAUTH_CONFIG',
      `${label} must be a valid HTTP(S) URL.`,
    );
  }
  const trimmed = rawUrl.trim();
  const forbidAnyQuery = label !== 'authorizationUrl';
  let parsed: URL;
  try {
    parsed = validateConnectorUrl(trimmed, policy);
    assertNoSecretQueryParams(parsed, { forbidAnyQuery });
  } catch (err) {
    normalizeUrlValidationStepError(err, 'EGRESS_BLOCKED');
  }
  const redacted = redactUrlForLog(parsed);
  if (parsed.username !== '' || parsed.password !== '' || hasAuthorityAtSign(trimmed)) {
    throw createOAuthConfigValidationError(
      'EGRESS_BLOCKED',
      `${label} must not contain userinfo (${redacted}).`,
    );
  }
  if (parsed.hash !== '' || trimmed.includes('#')) {
    throw createOAuthConfigValidationError(
      'INVALID_OAUTH_CONFIG',
      `${label} must not contain a URL fragment (${redacted}).`,
    );
  }
  if (forbidAnyQuery && (parsed.search !== '' || trimmed.includes('?'))) {
    throw createOAuthConfigValidationError(
      'CONNECTOR_URL_SECRET_FORBIDDEN',
      `${label} must not contain query parameters (${redacted}).`,
    );
  }
  return parsed;
}

/**
 * Validates and normalizes `ExternalOAuth2AuthConfig` for `oauth2_pkce` external connectors.
 * Rejects secret keys, unsafe prototype keys, SSRF/egress violations, query params on
 * `tokenUrl`/`revokeUrl`/`expectedIssuer`, and invalid scopes/modes.
 */
export function validateExternalOAuth2AuthConfig(
  rawAuthConfig: unknown,
  policy?: AddressPolicyConfig,
): ExternalOAuth2AuthConfig {
  if (!isPlainObject(rawAuthConfig)) {
    throw createOAuthConfigValidationError(
      'INVALID_OAUTH_CONFIG',
      'OAuth2 authConfig must be a plain object.',
    );
  }
  assertNoUnsafeOrSecretKeysInOAuthConfig(rawAuthConfig);

  const parsedAuthUrl = validateOAuthConfigUrl(
    rawAuthConfig.authorizationUrl,
    'authorizationUrl',
    policy,
  );
  const parsedTokenUrl = validateOAuthConfigUrl(
    rawAuthConfig.tokenUrl,
    'tokenUrl',
    policy,
  );

  let revokeUrl: string | undefined;
  const rawRevokeUrl = rawAuthConfig.revokeUrl;
  if (rawRevokeUrl !== undefined && rawRevokeUrl !== null) {
    if (typeof rawRevokeUrl !== 'string') {
      throw createOAuthConfigValidationError(
        'INVALID_OAUTH_CONFIG',
        'revokeUrl must be a string when provided.',
      );
    }
    if (rawRevokeUrl.trim().length > 0) {
      revokeUrl = validateOAuthConfigUrl(rawRevokeUrl, 'revokeUrl', policy).href;
    }
  }

  const rawClientId = rawAuthConfig.clientId;
  if (typeof rawClientId !== 'string' || CONTROL_CHAR_RE.test(rawClientId)) {
    throw createOAuthConfigValidationError(
      'INVALID_OAUTH_CONFIG',
      'clientId must be a non-empty string without control characters.',
    );
  }
  const clientId = rawClientId.trim();
  if (clientId.length === 0 || clientId.length > MAX_OAUTH_CLIENT_ID_LENGTH) {
    throw createOAuthConfigValidationError(
      'INVALID_OAUTH_CONFIG',
      `clientId must be between 1 and ${MAX_OAUTH_CLIENT_ID_LENGTH} characters.`,
    );
  }

  const scopes: string[] = [];
  if (rawAuthConfig.scopes !== undefined) {
    if (!Array.isArray(rawAuthConfig.scopes)) {
      throw createOAuthConfigValidationError(
        'INVALID_OAUTH_CONFIG',
        'scopes must be an array of non-empty strings.',
      );
    }
    if (rawAuthConfig.scopes.length > MAX_OAUTH_SCOPES_COUNT) {
      throw createOAuthConfigValidationError(
        'INVALID_OAUTH_CONFIG',
        `scopes must contain at most ${MAX_OAUTH_SCOPES_COUNT} entries.`,
      );
    }
    const seen = new Set<string>();
    for (const rawScope of rawAuthConfig.scopes) {
      if (typeof rawScope !== 'string' || CONTROL_CHAR_RE.test(rawScope)) {
        throw createOAuthConfigValidationError(
          'INVALID_OAUTH_CONFIG',
          'Each OAuth scope must be a non-empty string without control characters.',
        );
      }
      const trimmed = rawScope.trim();
      if (
        trimmed.length === 0 ||
        trimmed.length > MAX_OAUTH_SCOPE_LENGTH ||
        /\s/.test(trimmed)
      ) {
        throw createOAuthConfigValidationError(
          'INVALID_OAUTH_CONFIG',
          'Each OAuth scope must be a non-empty token without whitespace.',
        );
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        scopes.push(trimmed);
      }
    }
  }

  let issuerVerificationMode: IssuerVerificationMode = 'rfc9207_iss';
  if (rawAuthConfig.issuerVerificationMode !== undefined) {
    if (!isIssuerVerificationMode(rawAuthConfig.issuerVerificationMode)) {
      throw createOAuthConfigValidationError(
        'INVALID_OAUTH_CONFIG',
        'issuerVerificationMode must be rfc9207_iss or dedicated_redirect_uri.',
      );
    }
    issuerVerificationMode = rawAuthConfig.issuerVerificationMode;
  }

  const rawIssuer = rawAuthConfig.expectedIssuer;
  if (typeof rawIssuer !== 'string') {
    throw createOAuthConfigValidationError(
      'INVALID_OAUTH_CONFIG',
      'expectedIssuer must be a valid HTTP(S) URL string.',
    );
  }
  const expectedIssuer = rawIssuer.trim();
  if (!expectedIssuer || /[\u0000-\u001F\u007F\s]/.test(expectedIssuer)) {
    throw createOAuthConfigValidationError(
      'INVALID_OAUTH_CONFIG',
      'expectedIssuer must be a non-empty URL without whitespace or control characters.',
    );
  }
  let parsedIssuer: URL;
  try {
    parsedIssuer = validateConnectorUrl(expectedIssuer, policy);
  } catch (err) {
    normalizeUrlValidationStepError(err, 'EGRESS_BLOCKED');
  }
  if (
    parsedIssuer.search !== '' ||
    parsedIssuer.hash !== '' ||
    expectedIssuer.includes('?') ||
    expectedIssuer.includes('#') ||
    parsedIssuer.username !== '' ||
    parsedIssuer.password !== '' ||
    hasAuthorityAtSign(expectedIssuer)
  ) {
    throw createOAuthConfigValidationError(
      'INVALID_OAUTH_CONFIG',
      'expectedIssuer must not contain query parameters, fragments, or userinfo.',
    );
  }

  let tokenEndpointAuthMethod: TokenEndpointAuthMethod = 'client_secret_post';
  if (rawAuthConfig.tokenEndpointAuthMethod !== undefined) {
    if (!isTokenEndpointAuthMethod(rawAuthConfig.tokenEndpointAuthMethod)) {
      throw createOAuthConfigValidationError(
        'INVALID_OAUTH_CONFIG',
        'tokenEndpointAuthMethod must be client_secret_post, client_secret_basic, or none.',
      );
    }
    tokenEndpointAuthMethod = rawAuthConfig.tokenEndpointAuthMethod;
  }

  let rotatingRefreshTokens = true;
  if (rawAuthConfig.rotatingRefreshTokens !== undefined) {
    if (typeof rawAuthConfig.rotatingRefreshTokens !== 'boolean') {
      throw createOAuthConfigValidationError(
        'INVALID_OAUTH_CONFIG',
        'rotatingRefreshTokens must be a boolean.',
      );
    }
    rotatingRefreshTokens = rawAuthConfig.rotatingRefreshTokens;
  }

  return {
    authorizationUrl: parsedAuthUrl.href,
    tokenUrl: parsedTokenUrl.href,
    ...(revokeUrl !== undefined ? { revokeUrl } : {}),
    clientId,
    scopes,
    issuerVerificationMode,
    expectedIssuer,
    tokenEndpointAuthMethod,
    rotatingRefreshTokens,
  };
}

function createAuthValidationError(
  message: string,
  code: string,
  redactedUrl: string,
  extraDetails?: Record<string, unknown>,
): StepError {
  return new StepError({
    message,
    category: 'VALIDATION',
    code,
    statusCode: 400,
    retryable: false,
    details: {
      requestSent: false,
      code,
      url: redactedUrl,
      ...extraDetails,
    },
  });
}

function validateAuthHeaderName(rawHeaderName: unknown, redactedUrl: string): string {
  if (
    typeof rawHeaderName !== 'string' ||
    CONTROL_CHAR_RE.test(rawHeaderName) ||
    INVALID_HEADER_VALUE_RE.test(rawHeaderName)
  ) {
    throw createAuthValidationError(
      `Invalid auth headerName for ${redactedUrl}`,
      'INVALID_AUTH_CONFIG',
      redactedUrl,
    );
  }
  const trimmed = rawHeaderName.trim();
  if (!trimmed || !HTTP_HEADER_NAME_RE.test(trimmed)) {
    throw createAuthValidationError(
      `Invalid auth headerName for ${redactedUrl}`,
      'INVALID_AUTH_CONFIG',
      redactedUrl,
    );
  }
  const lower = trimmed.toLowerCase();
  if (
    FORBIDDEN_CUSTOM_AUTH_HEADERS.has(lower) ||
    lower.startsWith('x-forwarded-') ||
    lower.startsWith('proxy-')
  ) {
    throw createAuthValidationError(
      `Auth header '${trimmed}' is forbidden for ${redactedUrl}`,
      'FORBIDDEN_AUTH_HEADER',
      redactedUrl,
      { headerName: trimmed },
    );
  }
  return trimmed;
}

function validateOptionalAuthPrefix(rawPrefix: unknown, redactedUrl: string): string | null {
  if (rawPrefix === undefined || rawPrefix === null) {
    return null;
  }
  if (
    typeof rawPrefix !== 'string' ||
    CONTROL_CHAR_RE.test(rawPrefix) ||
    INVALID_HEADER_VALUE_RE.test(rawPrefix)
  ) {
    throw createAuthValidationError(
      `Invalid auth prefix for ${redactedUrl}`,
      'INVALID_AUTH_CONFIG',
      redactedUrl,
    );
  }
  const trimmed = rawPrefix.trim();
  if (!trimmed) {
    return null;
  }
  if (/\s/.test(trimmed)) {
    throw createAuthValidationError(
      `Invalid auth prefix for ${redactedUrl}`,
      'INVALID_AUTH_CONFIG',
      redactedUrl,
    );
  }
  return trimmed;
}

function setValidatedAuthHeader(
  headers: Headers,
  headerName: string,
  headerValue: string,
  redactedUrl: string,
): void {
  if (INVALID_HEADER_VALUE_RE.test(headerValue)) {
    throw createAuthValidationError(
      `Invalid characters in auth header value for ${redactedUrl}`,
      'INVALID_EXTERNAL_CREDENTIAL',
      redactedUrl,
    );
  }
  try {
    headers.set(headerName, headerValue);
  } catch {
    throw createAuthValidationError(
      `Invalid auth header value for ${redactedUrl}`,
      'INVALID_EXTERNAL_CREDENTIAL',
      redactedUrl,
    );
  }
}

function extractRequiredSecretString(
  secret: Record<string, unknown> | null,
  candidateKeys: readonly string[],
  fieldLabel: string,
  redactedUrl: string,
  targetPlacement: 'header' | 'query',
): string {
  if (!isPlainObject(secret)) {
    throw new StepError({
      message: `Missing external connector secret for ${redactedUrl}`,
      category: 'AUTH_ERROR',
      code: 'MISSING_EXTERNAL_CREDENTIAL',
      retryable: false,
      details: {
        requestSent: false,
        code: 'MISSING_EXTERNAL_CREDENTIAL',
        url: redactedUrl,
      },
    });
  }

  for (const key of candidateKeys) {
    if (!Object.hasOwn(secret, key)) continue;
    const raw = secret[key];
    if (typeof raw !== 'string') {
      throw createAuthValidationError(
        `Invalid ${fieldLabel} credential value for ${redactedUrl}`,
        'INVALID_EXTERNAL_CREDENTIAL',
        redactedUrl,
      );
    }
    if (
      CONTROL_CHAR_RE.test(raw) ||
      (targetPlacement === 'header' && INVALID_HEADER_VALUE_RE.test(raw))
    ) {
      throw createAuthValidationError(
        `Invalid control or non-ByteString characters in ${fieldLabel} credential for ${redactedUrl}`,
        'INVALID_EXTERNAL_CREDENTIAL',
        redactedUrl,
      );
    }
    if (raw.trim().length === 0) {
      throw createAuthValidationError(
        `Empty ${fieldLabel} credential for ${redactedUrl}`,
        'INVALID_EXTERNAL_CREDENTIAL',
        redactedUrl,
      );
    }
    return raw;
  }

  throw new StepError({
    message: `Missing ${fieldLabel} in external connector credential for ${redactedUrl}`,
    category: 'AUTH_ERROR',
    code: 'MISSING_EXTERNAL_CREDENTIAL',
    retryable: false,
    details: {
      requestSent: false,
      code: 'MISSING_EXTERNAL_CREDENTIAL',
      url: redactedUrl,
    },
  });
}

function assertNoHeaderConflict(headers: Headers, headerName: string, redactedUrl: string): void {
  if (headers.has(headerName)) {
    throw createAuthValidationError(
      `Conflicting '${headerName}' header already present on request to ${redactedUrl}`,
      'AUTH_HEADER_CONFLICT',
      redactedUrl,
      { headerName },
    );
  }
}

function resolveApiKeyPlacement(
  authConfig: Record<string, unknown>,
  redactedUrl: string,
): { placement: 'header'; headerName: string; prefix: string | null } | { placement: 'query'; paramName: string } {
  const rawLocation = authConfig.in ?? authConfig.location ?? authConfig.placement;
  const hasQueryName = authConfig.paramName !== undefined || authConfig.queryParam !== undefined;
  const hasHeaderName = authConfig.headerName !== undefined;

  if (rawLocation !== undefined && rawLocation !== 'header' && rawLocation !== 'query') {
    throw createAuthValidationError(
      `Unsupported api_key placement for ${redactedUrl}`,
      'INVALID_AUTH_CONFIG',
      redactedUrl,
    );
  }

  if (hasQueryName && hasHeaderName) {
    throw createAuthValidationError(
      `Conflicting api_key headerName and query paramName for ${redactedUrl}`,
      'INVALID_AUTH_CONFIG',
      redactedUrl,
    );
  }

  const placement: 'header' | 'query' =
    rawLocation === 'query' || (rawLocation === undefined && hasQueryName) ? 'query' : 'header';

  if (placement === 'query') {
    const rawParamName = authConfig.paramName ?? authConfig.queryParam ?? authConfig.name;
    if (typeof rawParamName !== 'string' || CONTROL_CHAR_RE.test(rawParamName)) {
      throw createAuthValidationError(
        `api_key query auth requires valid paramName for ${redactedUrl}`,
        'INVALID_AUTH_CONFIG',
        redactedUrl,
      );
    }
    const paramName = rawParamName.trim();
    if (!paramName || !QUERY_PARAM_NAME_RE.test(paramName)) {
      throw createAuthValidationError(
        `Invalid api_key query paramName for ${redactedUrl}`,
        'INVALID_AUTH_CONFIG',
        redactedUrl,
      );
    }
    return { placement: 'query', paramName };
  }

  const headerName = validateAuthHeaderName(
    authConfig.headerName ?? authConfig.name ?? 'X-API-Key',
    redactedUrl,
  );
  const prefix = validateOptionalAuthPrefix(authConfig.prefix, redactedUrl);
  return { placement: 'header', headerName, prefix };
}

function extractBasicCredentials(
  credential: VerifiedStaticCredential,
  redactedUrl: string,
): { username: string; password: string } {
  if (!isPlainObject(credential.secret)) {
    throw new StepError({
      message: `Missing basic credential secret for ${redactedUrl}`,
      category: 'AUTH_ERROR',
      code: 'MISSING_EXTERNAL_CREDENTIAL',
      retryable: false,
      details: {
        requestSent: false,
        code: 'MISSING_EXTERNAL_CREDENTIAL',
        url: redactedUrl,
      },
    });
  }

  const secret = credential.secret;
  const rawUsername = secret.username ?? secret.user ?? credential.authConfig.username;
  if (typeof rawUsername !== 'string' || rawUsername.length === 0) {
    throw createAuthValidationError(
      `Basic auth requires a non-empty username for ${redactedUrl}`,
      'INVALID_EXTERNAL_CREDENTIAL',
      redactedUrl,
    );
  }
  if (rawUsername.includes(':')) {
    throw createAuthValidationError(
      `Basic auth username must not contain ':' per RFC 7617 for ${redactedUrl}`,
      'INVALID_BASIC_USERNAME',
      redactedUrl,
    );
  }
  if (CONTROL_CHAR_RE.test(rawUsername)) {
    throw createAuthValidationError(
      `Invalid control characters in basic auth username for ${redactedUrl}`,
      'INVALID_EXTERNAL_CREDENTIAL',
      redactedUrl,
    );
  }

  const rawPassword = secret.password ?? secret.pass ?? secret.passwd;
  if (typeof rawPassword !== 'string') {
    throw createAuthValidationError(
      `Basic auth requires a string password for ${redactedUrl}`,
      'INVALID_EXTERNAL_CREDENTIAL',
      redactedUrl,
    );
  }
  if (CONTROL_CHAR_RE.test(rawPassword)) {
    throw createAuthValidationError(
      `Invalid control characters in basic auth password for ${redactedUrl}`,
      'INVALID_EXTERNAL_CREDENTIAL',
      redactedUrl,
    );
  }

  return { username: rawUsername, password: rawPassword };
}

/**
 * Applies Phase 3 static external connector authentication (`none`, `api_key`, `bearer`, `basic`)
 * onto cloned `URL` and `Headers` objects while rejecting case-insensitive header/query conflicts,
 * RFC 7617 violations, CRLF injection, and `oauth2_pkce`.
 */
export function applyStaticExternalAuth(
  url: URL,
  headers: Headers,
  credential: VerifiedStaticCredential,
): AppliedStaticExternalAuth {
  let targetUrl: URL;
  try {
    targetUrl = new URL(url.href);
  } catch {
    throw createAuthValidationError('Invalid target URL', 'INVALID_TARGET_URL', '[invalid-url]');
  }
  const redactedTargetUrl = redactUrlForLog(targetUrl);

  let targetHeaders: Headers;
  try {
    targetHeaders = new Headers(headers);
  } catch {
    throw createAuthValidationError(
      `Invalid request headers for ${redactedTargetUrl}`,
      'INVALID_HEADERS',
      redactedTargetUrl,
    );
  }

  if (!isPlainObject(credential)) {
    throw createAuthValidationError(
      `Invalid external credential object for ${redactedTargetUrl}`,
      'INVALID_EXTERNAL_CREDENTIAL',
      redactedTargetUrl,
    );
  }

  assertSupportedPhase3AuthType(credential.authType);
  const authConfig = isPlainObject(credential.authConfig) ? credential.authConfig : {};

  if (credential.authType === 'none') {
    return { url: targetUrl, headers: targetHeaders, redactedTargetUrl };
  }

  if (credential.authType === 'api_key') {
    const resolved = resolveApiKeyPlacement(authConfig, redactedTargetUrl);
    if (resolved.placement === 'query') {
      const targetLower = resolved.paramName.toLowerCase();
      for (const existingKey of targetUrl.searchParams.keys()) {
        if (existingKey.toLowerCase() === targetLower) {
          throw createAuthValidationError(
            `Conflicting '${existingKey}' query parameter already present on request to ${redactedTargetUrl}`,
            'AUTH_QUERY_CONFLICT',
            redactedTargetUrl,
            { param: existingKey },
          );
        }
      }
      const apiKey = extractRequiredSecretString(
        credential.secret,
        ['apiKey', 'api_key', 'key', 'value', 'token'],
        'api_key',
        redactedTargetUrl,
        'query',
      );
      targetUrl.searchParams.set(resolved.paramName, apiKey);
      return { url: targetUrl, headers: targetHeaders, redactedTargetUrl };
    }

    assertNoHeaderConflict(targetHeaders, resolved.headerName, redactedTargetUrl);
    const apiKey = extractRequiredSecretString(
      credential.secret,
      ['apiKey', 'api_key', 'key', 'value', 'token'],
      'api_key',
      redactedTargetUrl,
      'header',
    );
    setValidatedAuthHeader(
      targetHeaders,
      resolved.headerName,
      resolved.prefix ? `${resolved.prefix} ${apiKey}` : apiKey,
      redactedTargetUrl,
    );
    return { url: targetUrl, headers: targetHeaders, redactedTargetUrl };
  }

  if (credential.authType === 'bearer') {
    const headerName = validateAuthHeaderName(
      authConfig.headerName ?? 'Authorization',
      redactedTargetUrl,
    );
    assertNoHeaderConflict(targetHeaders, headerName, redactedTargetUrl);
    const prefix = validateOptionalAuthPrefix(authConfig.prefix ?? 'Bearer', redactedTargetUrl) ?? 'Bearer';
    const token = extractRequiredSecretString(
      credential.secret,
      ['accessToken', 'access_token', 'bearerToken', 'bearer_token', 'token'],
      'bearer token',
      redactedTargetUrl,
      'header',
    );
    setValidatedAuthHeader(targetHeaders, headerName, `${prefix} ${token}`, redactedTargetUrl);
    return { url: targetUrl, headers: targetHeaders, redactedTargetUrl };
  }

  // basic (RFC 7617)
  const headerName = validateAuthHeaderName(
    authConfig.headerName ?? 'Authorization',
    redactedTargetUrl,
  );
  assertNoHeaderConflict(targetHeaders, headerName, redactedTargetUrl);
  const { username, password } = extractBasicCredentials(
    { ...credential, authConfig },
    redactedTargetUrl,
  );
  const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  setValidatedAuthHeader(targetHeaders, headerName, `Basic ${encoded}`, redactedTargetUrl);
  return { url: targetUrl, headers: targetHeaders, redactedTargetUrl };
}
