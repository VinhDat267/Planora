import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const VALID_ISSUER_MODES = new Set(['valid', 'omit', 'wrong', 'duplicate']);
const VALID_AUTH_METHODS = new Set(['client_secret_post', 'client_secret_basic', 'none']);
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

async function readTextBody(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      throw new Error('Body too large');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Decodes an RFC 6749 Appendix B / application/x-www-form-urlencoded component
 * (inverse of encodeRfc6749FormComponent used by PluginOAuthEngine for Basic auth).
 */
function decodeRfc6749FormComponent(raw) {
  return decodeURIComponent(raw.replace(/\+/g, '%20'));
}

function isAllowedLoopbackRedirectUri(rawUri, allowedRedirectUris) {
  if (typeof rawUri !== 'string' || !rawUri.trim()) return false;
  if (Array.isArray(allowedRedirectUris) && allowedRedirectUris.length > 0) {
    return allowedRedirectUris.includes(rawUri);
  }
  try {
    const parsed = new URL(rawUri);
    if (parsed.protocol !== 'http:') return false;
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false;
    if (parsed.username || parsed.password || parsed.hash) return false;
    return true;
  } catch {
    return false;
  }
}

function normalizeClients(options) {
  const map = new Map();
  if (Array.isArray(options.allowedClients) && options.allowedClients.length > 0) {
    for (const entry of options.allowedClients) {
      if (!entry || typeof entry.clientId !== 'string' || !entry.clientId.trim()) {
        throw new Error('Each allowedClients entry must specify a non-empty clientId');
      }
      const method = entry.tokenEndpointAuthMethod ?? 'client_secret_post';
      if (!VALID_AUTH_METHODS.has(method)) {
        throw new Error(`Unsupported tokenEndpointAuthMethod: ${method}`);
      }
      map.set(entry.clientId, {
        clientId: entry.clientId,
        clientSecret: method === 'none' ? undefined : (entry.clientSecret ?? 'fake-oauth-secret'),
        tokenEndpointAuthMethod: method,
        allowedRedirectUris: entry.allowedRedirectUris ?? options.allowedRedirectUris,
      });
    }
    return map;
  }

  const clientId = options.clientId ?? 'fake-oauth-client';
  const method = options.tokenEndpointAuthMethod ?? 'client_secret_post';
  if (!VALID_AUTH_METHODS.has(method)) {
    throw new Error(`Unsupported tokenEndpointAuthMethod: ${method}`);
  }
  map.set(clientId, {
    clientId,
    clientSecret: method === 'none' ? undefined : (options.clientSecret ?? 'fake-oauth-secret'),
    tokenEndpointAuthMethod: method,
    allowedRedirectUris: options.allowedRedirectUris,
  });
  return map;
}

/**
 * Reusable loopback OAuth 2.0 + PKCE (S256) Authorization Server fixture
 * supporting RFC 9207 `iss` modes (`valid`, `omit`, `wrong`, `duplicate`),
 * all 3 RFC 6749 client authentication methods (`client_secret_post`,
 * `client_secret_basic` with RFC 6749 percent-decoding, and `none`),
 * one-time authorization codes, and rotating refresh tokens.
 */
export async function startFakePluginOAuthServer(options = {}) {
  const port = options.port ?? 0;
  const rotatingRefreshTokens = options.rotatingRefreshTokens !== false;
  const clientsById = normalizeClients(options);

  let issuerMode = options.issuerMode ?? 'valid';
  if (!VALID_ISSUER_MODES.has(issuerMode)) {
    throw new Error(`Unsupported issuerMode: ${issuerMode}`);
  }
  let wrongIssuer = options.wrongIssuer ?? 'http://127.0.0.1:9999/wrong-issuer';
  let accessTokenTtlSeconds =
    typeof options.accessTokenTtlSeconds === 'number' && options.accessTokenTtlSeconds > 0
      ? options.accessTokenTtlSeconds
      : 3600;

  const authCodes = new Map();
  const accessTokens = new Map();
  const refreshTokens = new Map();

  const stats = {
    authorizeHits: 0,
    authCodeTokenHits: 0,
    refreshTokenHits: 0,
    invalidGrantHits: 0,
    lastAuthorizeRedirectUrl: null,
    issuedAccessTokens: [],
    issuedRefreshTokens: [],
  };

  function resetStats() {
    stats.authorizeHits = 0;
    stats.authCodeTokenHits = 0;
    stats.refreshTokenHits = 0;
    stats.invalidGrantHits = 0;
    stats.lastAuthorizeRedirectUrl = null;
    stats.issuedAccessTokens.length = 0;
    stats.issuedRefreshTokens.length = 0;
  }

  let origin = '';
  let issuer = '';

  function authenticateClient(req, form) {
    const rawAuth = req.headers.authorization;
    const hasBasicHeader = typeof rawAuth === 'string' && /^Basic\s+/i.test(rawAuth);
    const formClientId = form.get('client_id');
    const formClientSecret = form.get('client_secret');

    if (hasBasicHeader) {
      if (formClientSecret !== null) {
        return { ok: false, wwwAuthenticate: true };
      }
      const b64 = rawAuth.replace(/^Basic\s+/i, '').trim();
      let decoded;
      try {
        decoded = Buffer.from(b64, 'base64').toString('utf8');
      } catch {
        return { ok: false, wwwAuthenticate: true };
      }
      const colonIdx = decoded.indexOf(':');
      if (colonIdx <= 0 || decoded.indexOf(':', colonIdx + 1) !== -1) {
        return { ok: false, wwwAuthenticate: true };
      }
      let basicClientId;
      let basicClientSecret;
      try {
        basicClientId = decodeRfc6749FormComponent(decoded.slice(0, colonIdx));
        basicClientSecret = decodeRfc6749FormComponent(decoded.slice(colonIdx + 1));
      } catch {
        return { ok: false, wwwAuthenticate: true };
      }
      if (formClientId !== null && formClientId !== basicClientId) {
        return { ok: false, wwwAuthenticate: true };
      }
      const client = clientsById.get(basicClientId);
      if (!client || client.tokenEndpointAuthMethod !== 'client_secret_basic') {
        return { ok: false, wwwAuthenticate: true };
      }
      if (!constantTimeEqual(basicClientSecret, client.clientSecret)) {
        return { ok: false, wwwAuthenticate: true };
      }
      return { ok: true, client };
    }

    if (typeof rawAuth === 'string' && rawAuth.trim().length > 0) {
      return { ok: false, wwwAuthenticate: false };
    }

    if (!formClientId) {
      return { ok: false, wwwAuthenticate: false };
    }
    const client = clientsById.get(formClientId);
    if (!client) {
      return { ok: false, wwwAuthenticate: false };
    }

    if (client.tokenEndpointAuthMethod === 'client_secret_basic') {
      return { ok: false, wwwAuthenticate: true };
    }

    if (client.tokenEndpointAuthMethod === 'client_secret_post') {
      if (
        typeof formClientSecret !== 'string' ||
        !formClientSecret ||
        !constantTimeEqual(formClientSecret, client.clientSecret)
      ) {
        return { ok: false, wwwAuthenticate: false };
      }
      return { ok: true, client };
    }

    // tokenEndpointAuthMethod === 'none' (public PKCE client)
    if (formClientSecret !== null && formClientSecret !== '') {
      return { ok: false, wwwAuthenticate: false };
    }
    return { ok: true, client };
  }

  function mintAccessToken(clientId, scope) {
    const token = `fake_at_${randomBytes(24).toString('base64url')}`;
    const expiresIn = accessTokenTtlSeconds;
    const expiresAt = Date.now() + expiresIn * 1000;
    accessTokens.set(token, {
      token,
      clientId,
      scope,
      expiresAt,
      expired: false,
    });
    stats.issuedAccessTokens.push(token);
    return { token, expiresIn };
  }

  function mintRefreshToken(clientId, scope) {
    const token = `fake_rt_${randomBytes(24).toString('base64url')}`;
    refreshTokens.set(token, {
      token,
      clientId,
      scope,
      consumed: false,
    });
    stats.issuedRefreshTokens.push(token);
    return token;
  }

  const sockets = new Set();

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const fullUrl = new URL(req.url ?? '/', origin || 'http://127.0.0.1');

      if (method === 'GET' && fullUrl.pathname === '/health') {
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'GET' && fullUrl.pathname === '/oauth/authorize') {
        const responseType = fullUrl.searchParams.get('response_type');
        const clientId = fullUrl.searchParams.get('client_id') ?? '';
        const redirectUri = fullUrl.searchParams.get('redirect_uri') ?? '';
        const state = fullUrl.searchParams.get('state') ?? '';
        const codeChallenge = fullUrl.searchParams.get('code_challenge') ?? '';
        const codeChallengeMethod = fullUrl.searchParams.get('code_challenge_method') ?? '';
        const scope = fullUrl.searchParams.get('scope') ?? options.defaultScope ?? '';

        if (responseType !== 'code') {
          return sendJson(res, 400, {
            error: 'unsupported_response_type',
            error_description: 'response_type must be code',
          });
        }
        const client = clientsById.get(clientId);
        if (!client) {
          return sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'Unknown client_id',
          });
        }
        if (!isAllowedLoopbackRedirectUri(redirectUri, client.allowedRedirectUris)) {
          return sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'Invalid or disallowed redirect_uri',
          });
        }
        if (!state.trim()) {
          return sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'Missing state parameter',
          });
        }
        if (codeChallengeMethod !== 'S256' || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
          return sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'PKCE S256 code_challenge is required',
          });
        }

        stats.authorizeHits++;
        const code = `fake_code_${randomBytes(24).toString('base64url')}`;
        authCodes.set(code, {
          code,
          codeChallenge,
          redirectUri,
          clientId,
          scope,
          state,
          createdAt: Date.now(),
        });

        const redirectTarget = new URL(redirectUri);
        redirectTarget.searchParams.append('code', code);
        redirectTarget.searchParams.append('state', state);
        if (issuerMode === 'valid') {
          redirectTarget.searchParams.append('iss', issuer);
        } else if (issuerMode === 'wrong') {
          redirectTarget.searchParams.append('iss', wrongIssuer);
        } else if (issuerMode === 'duplicate') {
          redirectTarget.searchParams.append('iss', issuer);
          redirectTarget.searchParams.append('iss', wrongIssuer);
        }

        const location = redirectTarget.toString();
        stats.lastAuthorizeRedirectUrl = location;
        res.writeHead(302, {
          Location: location,
          'Cache-Control': 'no-store',
          Pragma: 'no-cache',
        });
        return res.end();
      }

      if (method === 'POST' && fullUrl.pathname === '/oauth/token') {
        const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
        if (!contentType.startsWith('application/x-www-form-urlencoded')) {
          return sendJson(res, 400, {
            error: 'invalid_request',
            error_description: 'Content-Type must be application/x-www-form-urlencoded',
          });
        }

        const rawBody = await readTextBody(req);
        const form = new URLSearchParams(rawBody);

        const auth = authenticateClient(req, form);
        if (!auth.ok) {
          return sendJson(
            res,
            401,
            { error: 'invalid_client', error_description: 'Client authentication failed' },
            auth.wwwAuthenticate ? { 'WWW-Authenticate': 'Basic realm="fake-plugin-oauth"' } : {},
          );
        }
        const { client } = auth;

        const grantType = form.get('grant_type');
        if (grantType === 'authorization_code') {
          stats.authCodeTokenHits++;
          const code = form.get('code') ?? '';
          const redirectUri = form.get('redirect_uri') ?? '';
          const codeVerifier = form.get('code_verifier') ?? '';

          const stored = authCodes.get(code);
          // Burn code immediately on first use so replay always returns invalid_grant.
          authCodes.delete(code);

          if (!stored) {
            stats.invalidGrantHits++;
            return sendJson(res, 400, {
              error: 'invalid_grant',
              error_description: 'Authorization code is unknown or already consumed',
            });
          }

          if (
            stored.clientId !== client.clientId ||
            stored.redirectUri !== redirectUri ||
            !PKCE_VERIFIER_RE.test(codeVerifier)
          ) {
            stats.invalidGrantHits++;
            return sendJson(res, 400, {
              error: 'invalid_grant',
              error_description: 'Authorization code binding or code_verifier format invalid',
            });
          }

          const computedChallenge = createHash('sha256')
            .update(codeVerifier, 'ascii')
            .digest('base64url');
          if (!constantTimeEqual(computedChallenge, stored.codeChallenge)) {
            stats.invalidGrantHits++;
            return sendJson(res, 400, {
              error: 'invalid_grant',
              error_description: 'PKCE S256 verification failed',
            });
          }

          const { token: accessToken, expiresIn } = mintAccessToken(client.clientId, stored.scope);
          const refreshToken = mintRefreshToken(client.clientId, stored.scope);
          return sendJson(res, 200, {
            access_token: accessToken,
            token_type: 'Bearer',
            refresh_token: refreshToken,
            expires_in: expiresIn,
            ...(stored.scope ? { scope: stored.scope } : {}),
          });
        }

        if (grantType === 'refresh_token') {
          stats.refreshTokenHits++;
          const refreshToken = form.get('refresh_token') ?? '';
          const record = refreshTokens.get(refreshToken);

          if (
            !record ||
            record.clientId !== client.clientId ||
            (rotatingRefreshTokens && record.consumed)
          ) {
            stats.invalidGrantHits++;
            return sendJson(res, 400, {
              error: 'invalid_grant',
              error_description: 'Refresh token is unknown, mismatched, or already rotated',
            });
          }

          const requestedScope = form.get('scope') ?? record.scope ?? '';
          let nextRefreshToken = refreshToken;
          if (rotatingRefreshTokens) {
            record.consumed = true;
            nextRefreshToken = mintRefreshToken(client.clientId, requestedScope);
          }

          const { token: accessToken, expiresIn } = mintAccessToken(client.clientId, requestedScope);
          return sendJson(res, 200, {
            access_token: accessToken,
            token_type: 'Bearer',
            refresh_token: nextRefreshToken,
            expires_in: expiresIn,
            ...(requestedScope ? { scope: requestedScope } : {}),
          });
        }

        return sendJson(res, 400, {
          error: 'unsupported_grant_type',
          error_description: 'Only authorization_code and refresh_token grants are supported',
        });
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 400, { error: 'invalid_request' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Expected TCP address for fake plugin OAuth server');
  }
  origin = `http://127.0.0.1:${addr.port}`;
  issuer = options.issuer ?? origin;

  let closed = false;

  return {
    server,
    origin,
    port: addr.port,
    issuer,
    authorizeUrl: `${origin}/oauth/authorize`,
    tokenUrl: `${origin}/oauth/token`,
    stats,
    setIssuerMode(mode, customWrongIssuer) {
      if (!VALID_ISSUER_MODES.has(mode)) {
        throw new Error(`Unsupported issuerMode: ${mode}`);
      }
      issuerMode = mode;
      if (typeof customWrongIssuer === 'string' && customWrongIssuer.trim()) {
        wrongIssuer = customWrongIssuer.trim();
      }
    },
    setAccessTokenTtlSeconds(seconds) {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
        throw new Error('accessTokenTtlSeconds must be a positive finite number');
      }
      accessTokenTtlSeconds = seconds;
    },
    expireAccessToken(token) {
      const entry = accessTokens.get(token);
      if (entry) {
        entry.expired = true;
      }
    },
    expireAllAccessTokens() {
      for (const entry of accessTokens.values()) {
        entry.expired = true;
      }
    },
    validateBearerToken(token) {
      if (typeof token !== 'string' || !token) return false;
      const entry = accessTokens.get(token);
      if (!entry || entry.expired) return false;
      return Date.now() < entry.expiresAt;
    },
    resetStats,
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) {
        socket.destroy();
      }
      server.closeAllConnections?.();
      await new Promise((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.FAKE_PLUGIN_OAUTH_PORT ?? 0);
  const fixture = await startFakePluginOAuthServer({ port });
  process.stdout.write(
    `${JSON.stringify({
      status: 'ready',
      port: fixture.port,
      origin: fixture.origin,
      issuer: fixture.issuer,
      authorizeUrl: fixture.authorizeUrl,
      tokenUrl: fixture.tokenUrl,
    })}\n`,
  );
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await fixture.close();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
