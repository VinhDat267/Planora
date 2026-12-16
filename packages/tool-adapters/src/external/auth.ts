import {
  EXTERNAL_OAUTH_ENABLED_IN_PHASE_3,
  isExternalStaticAuthType,
  isPlainObject,
  isUnsafeObjectKey,
  type ExternalStaticAuthType,
} from '@wap/tool-schemas';
import { StepError } from '../base-adapter.js';
import { redactUrlForLog } from '../http/address-policy.js';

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
  oauthEnabled: false;
  targetUrl?: string;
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
 * Builds a secret-free public auth metadata summary for UI/DTOs with Phase 3 OAuth disabled.
 */
export function toPublicExternalAuthSummary(input: {
  authType: string;
  authConfig?: Record<string, unknown>;
  redactedTargetUrl?: string;
}): PublicExternalAuthSummary {
  const scrubbed = isPlainObject(input.authConfig)
    ? (scrubAuthConfigValue(input.authConfig) as Record<string, unknown>)
    : {};
  return {
    authType: input.authType,
    authConfig: scrubbed,
    oauthEnabled: EXTERNAL_OAUTH_ENABLED_IN_PHASE_3,
    ...(input.redactedTargetUrl ? { targetUrl: redactUrlForLog(input.redactedTargetUrl) } : {}),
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
      category: 'AUTH_ERROR',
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
      category: 'AUTH_ERROR',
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
