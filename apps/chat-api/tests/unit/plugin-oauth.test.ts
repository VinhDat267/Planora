import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { ISSUER_KEY_REGEX } from '@wap/tool-schemas';
import { SafeHttpClient, type AddressPolicyConfig } from '@wap/tool-adapters';
import { validateEnv } from '../../src/config/env.js';
import { PluginOAuthStateRepo } from '../../src/db/repositories/plugin-oauth-state-repo.js';
import {
  PLUGIN_OAUTH_BROWSER_COOKIE,
  PLUGIN_OAUTH_STATE_TTL_MS,
  PluginOAuthEngine,
  PluginOAuthError,
  TERMINAL_OAUTH_REFRESH_ERRORS,
  buildPluginOAuthRedirectUri,
  computeDedicatedIssuerKey,
  computeSha256Hex,
  derivePluginOAuthCookiePath,
  executeOAuthTokenRequest,
  formatClearPluginOAuthBrowserCookie,
  formatPluginOAuthBrowserCookie,
  generatePkcePair,
  isValidBrowserBindingToken,
  readPluginOAuthBrowserCookie,
  validateExpectedIssuer,
  validateOAuthEndpointUrl,
  type ConsumePluginOAuthStateInput,
  type CreatePluginOAuthStateInput,
  type PluginOAuthStateRow,
  type PluginOAuthStateStore,
} from '../../src/services/plugins/oauth-engine.js';

const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

const LIVE_POLICY: AddressPolicyConfig = {
  mode: 'live',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: false,
};

describe('Task 4A: EXTERNAL_OAUTH_ENABLED env flag', () => {
  it('defaults EXTERNAL_OAUTH_ENABLED to false when unset or empty', () => {
    expect(validateEnv({}).EXTERNAL_OAUTH_ENABLED).toBe(false);
    expect(validateEnv({ EXTERNAL_OAUTH_ENABLED: '' }).EXTERNAL_OAUTH_ENABLED).toBe(false);
  });

  it('accepts exact "on" and "off" values', () => {
    expect(validateEnv({ EXTERNAL_OAUTH_ENABLED: 'on' }).EXTERNAL_OAUTH_ENABLED).toBe(true);
    expect(validateEnv({ EXTERNAL_OAUTH_ENABLED: 'off' }).EXTERNAL_OAUTH_ENABLED).toBe(false);
  });

  it.each(['true', 'ON', '1', 'yes', 'false', 'OFF', '0', 'no', 'invalid'])(
    'rejects invalid EXTERNAL_OAUTH_ENABLED value %j',
    (value) => {
      expect(() => validateEnv({ EXTERNAL_OAUTH_ENABLED: value })).toThrow(
        'EXTERNAL_OAUTH_ENABLED must be on or off',
      );
    },
  );
});

describe('Task 4A: PKCE S256, browser binding cookies, issuer key & URL validation', () => {
  it('generates RFC 7636 S256 PKCE pairs with 43-char base64url verifier and matching SHA-256 challenge', () => {
    expect(PLUGIN_OAUTH_STATE_TTL_MS).toBe(600_000);
    const pair1 = generatePkcePair();
    const pair2 = generatePkcePair();

    expect(pair1.codeChallengeMethod).toBe('S256');
    expect(pair1.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair1.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair1.codeVerifier).not.toBe(pair1.codeChallenge);
    expect(pair1.codeVerifier).not.toBe(pair2.codeVerifier);

    const expectedChallenge = createHash('sha256')
      .update(pair1.codeVerifier, 'ascii')
      .digest('base64url');
    expect(pair1.codeChallenge).toBe(expectedChallenge);
    expect(computeSha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('validates browser binding tokens and formats/parses HttpOnly SameSite=Lax cookies safely', () => {
    expect(PLUGIN_OAUTH_BROWSER_COOKIE).toBe('ati_plugin_oauth_browser');
    const validToken = 'A'.repeat(43);
    expect(isValidBrowserBindingToken(validToken)).toBe(true);
    expect(isValidBrowserBindingToken('a_-0123456789'.padEnd(32, 'x'))).toBe(true);
    expect(isValidBrowserBindingToken('short')).toBe(false);
    expect(isValidBrowserBindingToken('x'.repeat(65))).toBe(false);
    expect(isValidBrowserBindingToken('bad;token'.padEnd(40, 'x'))).toBe(false);
    expect(isValidBrowserBindingToken(null)).toBe(false);

    const httpsCookie = formatPluginOAuthBrowserCookie(
      validToken,
      'https://app.example.com/connections/callback',
    );
    expect(httpsCookie).toBe(
      `ati_plugin_oauth_browser=${validToken}; Path=/api/connections; HttpOnly; SameSite=Lax; Max-Age=600; Secure`,
    );

    const httpCookie = formatPluginOAuthBrowserCookie(
      validToken,
      'http://127.0.0.1:5174/connections/callback',
    );
    expect(httpCookie).toBe(
      `ati_plugin_oauth_browser=${validToken}; Path=/api/connections; HttpOnly; SameSite=Lax; Max-Age=600`,
    );

    expect(
      formatClearPluginOAuthBrowserCookie('https://app.example.com/connections/callback'),
    ).toBe(
      'ati_plugin_oauth_browser=; Path=/api/connections; HttpOnly; SameSite=Lax; Max-Age=0; Secure',
    );
    expect(
      formatClearPluginOAuthBrowserCookie('http://127.0.0.1:5174/connections/callback'),
    ).toBe(
      'ati_plugin_oauth_browser=; Path=/api/connections; HttpOnly; SameSite=Lax; Max-Age=0',
    );

    expect(readPluginOAuthBrowserCookie(undefined)).toBeNull();
    expect(readPluginOAuthBrowserCookie('other=1; ati_plugin_oauth_browser=short')).toBeNull();
    expect(readPluginOAuthBrowserCookie('ati_plugin_oauth_browser=%E0%A4%A')).toBeNull();
    expect(
      readPluginOAuthBrowserCookie(`foo=bar; ati_plugin_oauth_browser=${validToken}; baz=qux`),
    ).toBe(validToken);

    expect(() =>
      formatPluginOAuthBrowserCookie('bad;token', 'https://app.example.com/connections/callback'),
    ).toThrow(PluginOAuthError);

    expect(
      formatPluginOAuthBrowserCookie(
        validToken,
        'https://app.example.com/planora/connections/callback',
      ),
    ).toBe(
      `ati_plugin_oauth_browser=${validToken}; Path=/planora/api/connections; HttpOnly; SameSite=Lax; Max-Age=600; Secure`,
    );
    expect(
      formatClearPluginOAuthBrowserCookie(
        'https://app.example.com/planora/connections/callback',
      ),
    ).toBe(
      'ati_plugin_oauth_browser=; Path=/planora/api/connections; HttpOnly; SameSite=Lax; Max-Age=0; Secure',
    );
    expect(
      formatPluginOAuthBrowserCookie(
        validToken,
        'http://127.0.0.1:5174/a/b/connections/native/demo/0123456789abcdef/callback',
      ),
    ).toBe(
      `ati_plugin_oauth_browser=${validToken}; Path=/a/b/api/connections; HttpOnly; SameSite=Lax; Max-Age=600`,
    );
    expect(derivePluginOAuthCookiePath('https://app.example.com/connections/callback')).toBe(
      '/api/connections',
    );
    expect(derivePluginOAuthCookiePath('https://app.example.com/planora/connections/callback')).toBe(
      '/planora/api/connections',
    );
    expect(derivePluginOAuthCookiePath('not-a-valid-url')).toBe('/api/connections');
  });

  it('computes deterministic 16-char hex issuerKey sensitive to every identity dimension', () => {
    const base = {
      expectedIssuer: 'https://idp.example.com',
      authorizationOrigin: 'https://idp.example.com',
      tokenOrigin: 'https://token.example.com',
      clientId: 'client-1',
    };
    const keyBase = computeDedicatedIssuerKey(base);
    expect(ISSUER_KEY_REGEX.test(keyBase)).toBe(true);
    expect(computeDedicatedIssuerKey({ ...base })).toBe(keyBase);

    expect(
      computeDedicatedIssuerKey({ ...base, expectedIssuer: 'https://idp2.example.com' }),
    ).not.toBe(keyBase);
    expect(
      computeDedicatedIssuerKey({ ...base, authorizationOrigin: 'https://auth2.example.com' }),
    ).not.toBe(keyBase);
    expect(
      computeDedicatedIssuerKey({ ...base, tokenOrigin: 'https://token2.example.com' }),
    ).not.toBe(keyBase);
    expect(computeDedicatedIssuerKey({ ...base, clientId: 'client-2' })).not.toBe(keyBase);
  });

  it('builds shared and dedicated redirect URIs for native and external plugins while rejecting invalid base URLs', () => {
    const issuerKey = '0123456789abcdef';
    const connectorId = '11111111-1111-4111-8111-111111111111';
    const upperConnectorId = '11111111-1111-4111-8111-111111111111'.toUpperCase();

    expect(
      buildPluginOAuthRedirectUri({
        appBaseUrl: 'https://app.example.com/',
        issuerVerificationMode: 'rfc9207_iss',
        pluginId: 'demo_plugin',
        connectorId: null,
        issuerKey,
      }),
    ).toEqual({
      callbackPath: '/connections/callback',
      redirectUri: 'https://app.example.com/connections/callback',
    });

    expect(
      buildPluginOAuthRedirectUri({
        appBaseUrl: 'https://app.example.com/',
        issuerVerificationMode: 'dedicated_redirect_uri',
        pluginId: 'demo_plugin',
        connectorId: null,
        issuerKey,
      }),
    ).toEqual({
      callbackPath: `/connections/native/demo_plugin/${issuerKey}/callback`,
      redirectUri: `https://app.example.com/connections/native/demo_plugin/${issuerKey}/callback`,
    });

    expect(
      buildPluginOAuthRedirectUri({
        appBaseUrl: 'https://app.example.com',
        issuerVerificationMode: 'dedicated_redirect_uri',
        pluginId: 'external',
        connectorId: upperConnectorId,
        issuerKey,
      }),
    ).toEqual({
      callbackPath: `/connections/external/${connectorId}/${issuerKey}/callback`,
      redirectUri: `https://app.example.com/connections/external/${connectorId}/${issuerKey}/callback`,
    });

    for (const badBase of [
      'https://app.example.com?foo=bar',
      'https://app.example.com#frag',
      'https://user:pass@app.example.com',
      'ftp://app.example.com',
      'not-a-url',
    ]) {
      expect(() =>
        buildPluginOAuthRedirectUri({
          appBaseUrl: badBase,
          issuerVerificationMode: 'rfc9207_iss',
          pluginId: 'demo_plugin',
          connectorId: null,
          issuerKey,
        }),
      ).toThrow(PluginOAuthError);
    }

    expect(() =>
      buildPluginOAuthRedirectUri({
        appBaseUrl: 'https://app.example.com',
        issuerVerificationMode: 'dedicated_redirect_uri',
        pluginId: 'external',
        connectorId: null,
        issuerKey,
      }),
    ).toThrow(PluginOAuthError);

    expect(() =>
      buildPluginOAuthRedirectUri({
        appBaseUrl: 'https://app.example.com',
        issuerVerificationMode: 'dedicated_redirect_uri',
        pluginId: 'demo_plugin',
        connectorId,
        issuerKey,
      }),
    ).toThrow(PluginOAuthError);
  });

  it('validates OAuth endpoints and expectedIssuer strictly against SSRF, secret query params, fragments, and userinfo', () => {
    const authUrl = validateOAuthEndpointUrl(
      'https://idp.example.com/oauth/authorize?audience=api',
      'authorizationUrl',
      LIVE_POLICY,
    );
    expect(authUrl.href).toBe('https://idp.example.com/oauth/authorize?audience=api');

    expect(() =>
      validateOAuthEndpointUrl(
        'https://idp.example.com/oauth/authorize?access_token=leak',
        'authorizationUrl',
        LIVE_POLICY,
      ),
    ).toThrow(PluginOAuthError);

    expect(() =>
      validateOAuthEndpointUrl('https://idp.example.com/oauth/token?foo=bar', 'tokenUrl', LIVE_POLICY),
    ).toThrow(PluginOAuthError);
    expect(() =>
      validateOAuthEndpointUrl('https://idp.example.com/oauth/revoke?a=1', 'revokeUrl', LIVE_POLICY),
    ).toThrow(PluginOAuthError);
    expect(() =>
      validateOAuthEndpointUrl('https://idp.example.com/oauth/token#frag', 'tokenUrl', LIVE_POLICY),
    ).toThrow(PluginOAuthError);
    expect(() =>
      validateOAuthEndpointUrl('https://user:pw@idp.example.com/oauth/token', 'tokenUrl', LIVE_POLICY),
    ).toThrow(PluginOAuthError);
    expect(() =>
      validateOAuthEndpointUrl('http://127.0.0.1:9999/oauth/token', 'tokenUrl', LIVE_POLICY),
    ).toThrow(PluginOAuthError);
    expect(
      validateOAuthEndpointUrl(
        'http://127.0.0.1:9999/oauth/token',
        'tokenUrl',
        SANDBOX_LOOPBACK_POLICY,
      ).origin,
    ).toBe('http://127.0.0.1:9999');

    // validateExpectedIssuer preserves exact trimmed string (including optional trailing slash)
    expect(validateExpectedIssuer('  https://idp.example.com/  ', LIVE_POLICY)).toBe(
      'https://idp.example.com/',
    );
    expect(validateExpectedIssuer('https://idp.example.com', LIVE_POLICY)).toBe(
      'https://idp.example.com',
    );
    expect(() => validateExpectedIssuer('https://idp.example.com?q=1', LIVE_POLICY)).toThrow(
      PluginOAuthError,
    );
    expect(() => validateExpectedIssuer('https://idp.example.com#frag', LIVE_POLICY)).toThrow(
      PluginOAuthError,
    );
    expect(() => validateExpectedIssuer('https://user@idp.example.com', LIVE_POLICY)).toThrow(
      PluginOAuthError,
    );
    expect(() => validateExpectedIssuer('https://idp.example.com\nbad', LIVE_POLICY)).toThrow(
      PluginOAuthError,
    );
  });
});

async function startLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse, bodyText: string) => void | Promise<void>,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const sockets = new Set<import('node:net').Socket>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const bodyText = Buffer.concat(chunks).toString('utf8');
    await handler(req, res, bodyText);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('Task 4A: executeOAuthTokenRequest via SafeHttpClient on loopback HTTP', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('supports client_secret_post, client_secret_basic (RFC 6749 §2.3.1), public PKCE none, and refresh_token grants', async () => {
    const seen: Array<{
      authorization?: string;
      contentType?: string;
      accept?: string;
      cacheControl?: string;
      form: Record<string, string>;
    }> = [];

    const pkce = generatePkcePair();
    const server = await startLoopbackServer((req, res, bodyText) => {
      const params = new URLSearchParams(bodyText);
      const form: Record<string, string> = {};
      for (const [k, v] of params.entries()) {
        form[k] = v;
      }
      seen.push({
        authorization: req.headers.authorization,
        contentType: req.headers['content-type'],
        accept: req.headers.accept,
        cacheControl: req.headers['cache-control'],
        form,
      });

      if (form.grant_type === 'authorization_code' && form.code_verifier) {
        const computed = createHash('sha256').update(form.code_verifier, 'ascii').digest('base64url');
        if (form.client_id === 'public-client' && computed !== pkce.codeChallenge) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: `at_${seen.length}`,
          token_type: 'Bearer',
          refresh_token: `rt_${seen.length}`,
          expires_in: seen.length === 1 ? 999_999_999 : 3600,
          scope: 'read write',
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const nowMs = 1_700_000_000_000;

    // 1. client_secret_post + expires_in clamping
    const postRes = await executeOAuthTokenRequest(
      {
        tokenUrl: `${server.baseUrl}/token`,
        grantType: 'authorization_code',
        clientId: 'client-post',
        clientSecret: 'secret-post',
        tokenEndpointAuthMethod: 'client_secret_post',
        code: 'auth-code-1',
        redirectUri: 'https://app.example.com/connections/callback',
        codeVerifier: pkce.codeVerifier,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      },
      nowMs,
    );
    expect(postRes.accessToken).toBe('at_1');
    expect(postRes.refreshToken).toBe('rt_1');
    expect(postRes.expiresIn).toBe(31_536_000);
    expect(postRes.tokenExpiresAt).toEqual(new Date(nowMs + 31_536_000 * 1000));
    expect(seen[0]!.authorization).toBeUndefined();
    expect(seen[0]!.form.client_id).toBe('client-post');
    expect(seen[0]!.form.client_secret).toBe('secret-post');
    expect(seen[0]!.cacheControl).toBe('no-store');

    // 2. client_secret_basic with special characters (RFC 6749 §2.3.1 URL-encoding before Base64)
    const basicClientId = 'client+id@1';
    const basicSecret = 'sec:ret/+=';
    const basicRes = await executeOAuthTokenRequest(
      {
        tokenUrl: `${server.baseUrl}/token`,
        grantType: 'authorization_code',
        clientId: basicClientId,
        clientSecret: basicSecret,
        tokenEndpointAuthMethod: 'client_secret_basic',
        code: 'auth-code-2',
        redirectUri: 'https://app.example.com/connections/callback',
        codeVerifier: pkce.codeVerifier,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      },
      nowMs,
    );
    expect(basicRes.accessToken).toBe('at_2');
    const expectedBasic = Buffer.from(
      `${encodeURIComponent(basicClientId)}:${encodeURIComponent(basicSecret)}`,
      'utf8',
    ).toString('base64');
    expect(seen[1]!.authorization).toBe(`Basic ${expectedBasic}`);
    expect(seen[1]!.form.client_secret).toBeUndefined();

    // 3. public PKCE 'none'
    const noneRes = await executeOAuthTokenRequest(
      {
        tokenUrl: `${server.baseUrl}/token`,
        grantType: 'authorization_code',
        clientId: 'public-client',
        tokenEndpointAuthMethod: 'none',
        code: 'auth-code-3',
        redirectUri: 'https://app.example.com/connections/callback',
        codeVerifier: pkce.codeVerifier,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      },
      nowMs,
    );
    expect(noneRes.accessToken).toBe('at_3');
    expect(seen[2]!.authorization).toBeUndefined();
    expect(seen[2]!.form.client_id).toBe('public-client');
    expect(seen[2]!.form.client_secret).toBeUndefined();

    // Forbids sending clientSecret when auth method is 'none'
    await expect(
      executeOAuthTokenRequest({
        tokenUrl: `${server.baseUrl}/token`,
        grantType: 'authorization_code',
        clientId: 'public-client',
        clientSecret: 'forbidden-secret',
        tokenEndpointAuthMethod: 'none',
        code: 'auth-code-4',
        redirectUri: 'https://app.example.com/connections/callback',
        codeVerifier: pkce.codeVerifier,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      }),
    ).rejects.toMatchObject({ status: 400, requestSent: false });

    // 4. refresh_token grant
    const refreshRes = await executeOAuthTokenRequest(
      {
        tokenUrl: `${server.baseUrl}/token`,
        grantType: 'refresh_token',
        clientId: 'client-post',
        clientSecret: 'secret-post',
        tokenEndpointAuthMethod: 'client_secret_post',
        refreshToken: 'rt_1',
        scopes: ['read'],
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      },
      nowMs,
    );
    expect(refreshRes.accessToken).toBe('at_4');
    expect(refreshRes.tokenExpiresAt).toEqual(new Date(nowMs + 3600 * 1000));
    expect(seen[3]!.form.grant_type).toBe('refresh_token');
    expect(seen[3]!.form.refresh_token).toBe('rt_1');
    expect(seen[3]!.form.scope).toBe('read');
  });

  it('blocks 302 redirects from the token endpoint via SafeHttpClient without following', async () => {
    let redirectTargetHits = 0;
    const server = await startLoopbackServer((req, res) => {
      if (req.url === '/token') {
        res.writeHead(302, { Location: `${server.baseUrl}/steal` });
        res.end();
        return;
      }
      redirectTargetHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'never-reached', token_type: 'Bearer' }));
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    await expect(
      executeOAuthTokenRequest({
        tokenUrl: `${server.baseUrl}/token`,
        grantType: 'authorization_code',
        clientId: 'client-1',
        tokenEndpointAuthMethod: 'none',
        code: 'code-1',
        redirectUri: 'https://app.example.com/connections/callback',
        codeVerifier: 'v'.repeat(43),
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      }),
    ).rejects.toMatchObject({
      code: 'EGRESS_BLOCKED',
      requestSent: true,
    });
    expect(redirectTargetHits).toBe(0);
  });

  it('maps terminal 400/401 OAuth errors to OAUTH_GRANT_REJECTED without leaking secrets or body fields', async () => {
    expect(Array.from(TERMINAL_OAUTH_REFRESH_ERRORS).sort()).toEqual([
      'invalid_client',
      'invalid_grant',
      'unauthorized_client',
    ]);

    const server = await startLoopbackServer((req, res) => {
      if (req.url === '/invalid-grant') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'invalid_grant',
            access_token: 'secret-should-not-leak',
            refresh_token: 'refresh-should-not-leak',
            error_description: 'verifier_secret_leak',
          }),
        );
        return;
      }
      if (req.url === '/invalid-client') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_client' }));
        return;
      }
      if (req.url === '/proto-pollution') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"__proto__":{"polluted":true},"access_token":"safe-tok","token_type":"Bearer"}');
        return;
      }
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('secret-server-crash-dump');
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    let caught: unknown;
    try {
      await executeOAuthTokenRequest({
        tokenUrl: `${server.baseUrl}/invalid-grant`,
        grantType: 'refresh_token',
        clientId: 'c1',
        tokenEndpointAuthMethod: 'none',
        refreshToken: 'rt-1',
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PluginOAuthError);
    const err = caught as PluginOAuthError;
    expect(err.status).toBe(400);
    expect(err.code).toBe('OAUTH_GRANT_REJECTED');
    expect(err.oauthError).toBe('invalid_grant');
    expect(err.requestSent).toBe(true);
    expect(err.message).not.toContain('secret-should-not-leak');
    expect(err.message).not.toContain('refresh-should-not-leak');
    expect(err.message).not.toContain('verifier_secret_leak');

    await expect(
      executeOAuthTokenRequest({
        tokenUrl: `${server.baseUrl}/invalid-client`,
        grantType: 'refresh_token',
        clientId: 'c1',
        tokenEndpointAuthMethod: 'none',
        refreshToken: 'rt-1',
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      }),
    ).rejects.toMatchObject({
      status: 401,
      code: 'OAUTH_GRANT_REJECTED',
      oauthError: 'invalid_client',
      requestSent: true,
    });

    await expect(
      executeOAuthTokenRequest({
        tokenUrl: `${server.baseUrl}/server-error`,
        grantType: 'refresh_token',
        clientId: 'c1',
        tokenEndpointAuthMethod: 'none',
        refreshToken: 'rt-1',
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: 'OAUTH_TOKEN_ENDPOINT_ERROR',
      requestSent: true,
    });

    const safeRes = await executeOAuthTokenRequest({
      tokenUrl: `${server.baseUrl}/proto-pollution`,
      grantType: 'refresh_token',
      clientId: 'c1',
      tokenEndpointAuthMethod: 'none',
      refreshToken: 'rt-1',
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      signal: AbortSignal.timeout(3000),
    });
    expect(safeRes.accessToken).toBe('safe-tok');
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it('aborts an in-flight token exchange via real AbortSignal', async () => {
    let requestArrived!: () => void;
    const arrivedPromise = new Promise<void>((resolve) => {
      requestArrived = resolve;
    });

    const server = await startLoopbackServer((_req, _res) => {
      requestArrived();
      // Intentionally keep connection open until client aborts
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const controller = new AbortController();
    const pending = executeOAuthTokenRequest({
      tokenUrl: `${server.baseUrl}/slow`,
      grantType: 'authorization_code',
      clientId: 'c1',
      tokenEndpointAuthMethod: 'none',
      code: 'code-1',
      redirectUri: 'https://app.example.com/connections/callback',
      codeVerifier: 'v'.repeat(43),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      signal: controller.signal,
    });

    await arrivedPromise;
    controller.abort();

    await expect(pending).rejects.toMatchObject({
      code: 'OAUTH_REQUEST_ABORTED',
      requestSent: true,
    });
  });

  it('rejects refresh scopes containing internal whitespace with 400 INVALID_OAUTH_SCOPES and requestSent: false', async () => {
    let httpHits = 0;
    const server = await startLoopbackServer((_req, res) => {
      httpHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'unexpected', token_type: 'Bearer' }));
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    for (const badScope of ['read write', 'read\twrite']) {
      await expect(
        executeOAuthTokenRequest({
          tokenUrl: `${server.baseUrl}/token`,
          grantType: 'refresh_token',
          clientId: 'client-1',
          tokenEndpointAuthMethod: 'none',
          refreshToken: 'rt-1',
          scopes: [badScope],
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
          signal: AbortSignal.timeout(3000),
        }),
      ).rejects.toMatchObject({
        status: 400,
        code: 'INVALID_OAUTH_SCOPES',
        requestSent: false,
      });
    }
    expect(httpHits).toBe(0);
  });

  it('rejects loopback /token responses exceeding 262_144 bytes with 502 RESPONSE_TOO_LARGE and requestSent: true', async () => {
    const server = await startLoopbackServer((req, res) => {
      const prefix = '{"access_token":"ok","token_type":"Bearer","pad":"';
      const suffix = '"}';
      const targetBytes = req.url === '/exact' ? 262_144 : 262_145;
      const body = prefix + 'x'.repeat(targetBytes - prefix.length - suffix.length) + suffix;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const maxRes = await executeOAuthTokenRequest({
      tokenUrl: `${server.baseUrl}/exact`,
      grantType: 'refresh_token',
      clientId: 'client-1',
      tokenEndpointAuthMethod: 'none',
      refreshToken: 'rt-1',
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      signal: AbortSignal.timeout(3000),
    });
    expect(maxRes.accessToken).toBe('ok');

    await expect(
      executeOAuthTokenRequest({
        tokenUrl: `${server.baseUrl}/too-large`,
        grantType: 'refresh_token',
        clientId: 'client-1',
        tokenEndpointAuthMethod: 'none',
        refreshToken: 'rt-1',
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: 'RESPONSE_TOO_LARGE',
      requestSent: true,
    });
  });

  it('P1-01: classifies HTTP 200 OK OAuth error JSON payloads without leaking error_description or tokens', async () => {
    const server = await startLoopbackServer((req, res) => {
      if (req.url === '/200-invalid-grant') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'invalid_grant',
            error_description: 'secret-tok-xyz',
            access_token: 'never-leak-access',
          }),
        );
        return;
      }
      if (req.url === '/200-bad-code') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'bad_verification_code',
            error_description: 'secret-github-detail',
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'INVALID_GRANT' }));
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    let caughtGrant: unknown;
    try {
      await executeOAuthTokenRequest({
        tokenUrl: `${server.baseUrl}/200-invalid-grant`,
        grantType: 'refresh_token',
        clientId: 'c1',
        tokenEndpointAuthMethod: 'none',
        refreshToken: 'rt-1',
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      });
    } catch (err) {
      caughtGrant = err;
    }

    expect(caughtGrant).toBeInstanceOf(PluginOAuthError);
    const errGrant = caughtGrant as PluginOAuthError;
    expect(errGrant.status).toBe(400);
    expect(errGrant.code).toBe('OAUTH_GRANT_REJECTED');
    expect(errGrant.oauthError).toBe('invalid_grant');
    expect(errGrant.requestSent).toBe(true);
    expect(errGrant.message).not.toContain('secret-tok-xyz');
    expect(errGrant.message).not.toContain('never-leak-access');

    let caughtCode: unknown;
    try {
      await executeOAuthTokenRequest({
        tokenUrl: `${server.baseUrl}/200-bad-code`,
        grantType: 'authorization_code',
        clientId: 'c1',
        tokenEndpointAuthMethod: 'none',
        code: 'code-1',
        redirectUri: 'https://app.example.com/connections/callback',
        codeVerifier: 'v'.repeat(43),
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      });
    } catch (err) {
      caughtCode = err;
    }

    expect(caughtCode).toBeInstanceOf(PluginOAuthError);
    const errCode = caughtCode as PluginOAuthError;
    expect(errCode.status).toBe(400);
    expect(errCode.code).toBe('OAUTH_TOKEN_EXCHANGE_FAILED');
    expect(errCode.oauthError).toBe('bad_verification_code');
    expect(errCode.requestSent).toBe(true);
    expect(errCode.message).not.toContain('secret-github-detail');

    await expect(
      executeOAuthTokenRequest({
        tokenUrl: `${server.baseUrl}/200-upper`,
        grantType: 'refresh_token',
        clientId: 'c1',
        tokenEndpointAuthMethod: 'none',
        refreshToken: 'rt-1',
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'OAUTH_GRANT_REJECTED',
      oauthError: 'INVALID_GRANT',
      requestSent: true,
    });
  });

  it('P2-03: accepts positive numeric-string expires_in and rejects invalid strings/non-positive values with 502', async () => {
    const server = await startLoopbackServer((req, res) => {
      const expiresMap: Record<string, unknown> = {
        '/int-str': '3600',
        '/padded-str': ' 120 ',
        '/float-str': '3599.5',
        '/zero-str': '0',
        '/neg-str': '-5',
        '/unit-str': '3600s',
        '/sci-str': '1e3',
        '/space-str': '3600 1',
        '/empty-str': '',
        '/zero-num': 0,
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'tok-exp',
          token_type: 'Bearer',
          expires_in: expiresMap[req.url ?? ''],
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const nowMs = 1_700_000_000_000;

    const intStrRes = await executeOAuthTokenRequest(
      {
        tokenUrl: `${server.baseUrl}/int-str`,
        grantType: 'refresh_token',
        clientId: 'c1',
        tokenEndpointAuthMethod: 'none',
        refreshToken: 'rt-1',
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      },
      nowMs,
    );
    expect(intStrRes.expiresIn).toBe(3600);
    expect(intStrRes.tokenExpiresAt).toEqual(new Date(nowMs + 3600 * 1000));

    const floatStrRes = await executeOAuthTokenRequest(
      {
        tokenUrl: `${server.baseUrl}/float-str`,
        grantType: 'refresh_token',
        clientId: 'c1',
        tokenEndpointAuthMethod: 'none',
        refreshToken: 'rt-1',
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      },
      nowMs,
    );
    expect(floatStrRes.expiresIn).toBe(3599.5);
    expect(floatStrRes.tokenExpiresAt).toEqual(new Date(nowMs + 3599.5 * 1000));

    const paddedStrRes = await executeOAuthTokenRequest(
      {
        tokenUrl: `${server.baseUrl}/padded-str`,
        grantType: 'refresh_token',
        clientId: 'c1',
        tokenEndpointAuthMethod: 'none',
        refreshToken: 'rt-1',
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      },
      nowMs,
    );
    expect(paddedStrRes.expiresIn).toBe(120);
    expect(paddedStrRes.tokenExpiresAt).toEqual(new Date(nowMs + 120 * 1000));

    for (const badPath of [
      '/zero-str',
      '/neg-str',
      '/unit-str',
      '/sci-str',
      '/space-str',
      '/empty-str',
      '/zero-num',
    ]) {
      await expect(
        executeOAuthTokenRequest({
          tokenUrl: `${server.baseUrl}${badPath}`,
          grantType: 'refresh_token',
          clientId: 'c1',
          tokenEndpointAuthMethod: 'none',
          refreshToken: 'rt-1',
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
          signal: AbortSignal.timeout(3000),
        }),
      ).rejects.toMatchObject({
        status: 502,
        code: 'OAUTH_TOKEN_RESPONSE_INVALID',
        requestSent: true,
      });
    }
  });

  it('P2-05: encodes client_secret_basic credentials per RFC 6749 Appendix B / WHATWG application/x-www-form-urlencoded', async () => {
    const authHeaders: string[] = [];
    const forms: Array<Record<string, string>> = [];
    const server = await startLoopbackServer((req, res, bodyText) => {
      authHeaders.push(req.headers.authorization ?? '');
      const form: Record<string, string> = {};
      for (const [k, v] of new URLSearchParams(bodyText).entries()) {
        form[k] = v;
      }
      forms.push(form);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'ok-basic', token_type: 'Bearer' }));
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const vectors: Array<[string, string]> = [
      ["id +space:100%!'()*", "sec +space:99%!'()*"],
      ["id~*-._ !'()", "sec~*-._ !'()"],
    ];

    for (const [i, [clientId, clientSecret]] of vectors.entries()) {
      await executeOAuthTokenRequest({
        tokenUrl: `${server.baseUrl}/token`,
        grantType: 'authorization_code',
        clientId,
        clientSecret,
        tokenEndpointAuthMethod: 'client_secret_basic',
        code: 'code-1',
        redirectUri: 'https://app.example.com/connections/callback',
        codeVerifier: 'v'.repeat(43),
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      });

      const expectedUser = new URLSearchParams([['x', clientId]]).toString().slice(2);
      const expectedPass = new URLSearchParams([['x', clientSecret]]).toString().slice(2);
      if (i === 0) {
        expect(expectedUser).toBe('id+%2Bspace%3A100%25%21%27%28%29*');
        expect(expectedPass).toBe('sec+%2Bspace%3A99%25%21%27%28%29*');
      } else {
        expect(expectedUser).toBe('id%7E*-._+%21%27%28%29');
        expect(expectedPass).toBe('sec%7E*-._+%21%27%28%29');
      }
      const expectedBasic = Buffer.from(`${expectedUser}:${expectedPass}`, 'utf8').toString('base64');
      expect(authHeaders[i]).toBe(`Basic ${expectedBasic}`);
      expect(forms[i]!.client_id).toBeUndefined();
      expect(forms[i]!.client_secret).toBeUndefined();
    }
  });

  it('P3-04: accepts case-insensitive Bearer token_type normalized to Bearer and rejects DPoP/MAC with 502', async () => {
    const server = await startLoopbackServer((req, res) => {
      const tokenTypeMap: Record<string, string> = {
        '/lower': 'bearer',
        '/upper': 'BEARER',
        '/dpop': 'DPoP',
        '/mac': 'MAC',
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'tok-tt',
          token_type: tokenTypeMap[req.url ?? ''],
        }),
      );
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    for (const okPath of ['/lower', '/upper']) {
      const res = await executeOAuthTokenRequest({
        tokenUrl: `${server.baseUrl}${okPath}`,
        grantType: 'refresh_token',
        clientId: 'c1',
        tokenEndpointAuthMethod: 'none',
        refreshToken: 'rt-1',
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        signal: AbortSignal.timeout(3000),
      });
      expect(res.tokenType).toBe('Bearer');
    }

    for (const badPath of ['/dpop', '/mac']) {
      await expect(
        executeOAuthTokenRequest({
          tokenUrl: `${server.baseUrl}${badPath}`,
          grantType: 'refresh_token',
          clientId: 'c1',
          tokenEndpointAuthMethod: 'none',
          refreshToken: 'rt-1',
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
          signal: AbortSignal.timeout(3000),
        }),
      ).rejects.toMatchObject({
        status: 502,
        code: 'OAUTH_TOKEN_RESPONSE_INVALID',
        requestSent: true,
      });
    }
  });
});

function createInMemoryStateStore(): {
  store: PluginOAuthStateStore;
  rows: Map<string, PluginOAuthStateRow>;
} {
  const rows = new Map<string, PluginOAuthStateRow>();
  const store: PluginOAuthStateStore = {
    async createState(input: CreatePluginOAuthStateInput, nowMs = Date.now()) {
      for (const [hash, row] of rows.entries()) {
        if (row.expires_at.getTime() <= nowMs) {
          rows.delete(hash);
        }
      }
      const row: PluginOAuthStateRow = {
        state_hash: input.stateHash,
        plugin_id: input.pluginId,
        connector_id: input.connectorId,
        workspace_mode: input.workspaceMode,
        workspace_id: input.workspaceId,
        user_id: input.userId,
        session_id: input.sessionId,
        code_verifier: input.codeVerifier,
        browser_binding_hash: input.browserBindingHash,
        issuer_verification_mode: input.issuerVerificationMode,
        expected_issuer: input.expectedIssuer,
        redirect_uri: input.redirectUri,
        auth_config_hash: input.authConfigHash,
        auth_config_version: input.authConfigVersion,
        expected_grant_identity_version: input.expectedGrantIdentityVersion ?? null,
        return_to: input.returnTo,
        expires_at: input.expiresAt,
        created_at: new Date(nowMs),
      };
      rows.set(input.stateHash, row);
      return row;
    },
    async consumeState(input: ConsumePluginOAuthStateInput, nowMs = Date.now()) {
      const row = rows.get(input.stateHash);
      if (
        !row ||
        row.user_id !== input.userId ||
        row.session_id !== input.sessionId ||
        row.browser_binding_hash !== input.browserBindingHash ||
        row.expires_at.getTime() <= nowMs
      ) {
        return null;
      }
      rows.delete(input.stateHash);
      let hasOtherPendingStates = false;
      for (const candidate of rows.values()) {
        if (
          candidate.user_id === input.userId &&
          candidate.session_id === input.sessionId &&
          candidate.browser_binding_hash === input.browserBindingHash &&
          candidate.expires_at.getTime() > nowMs
        ) {
          hasOtherPendingStates = true;
          break;
        }
      }
      return { state: row, hasOtherPendingStates };
    },
  };
  return { store, rows };
}

function extractCookieToken(setCookieHeader: string): string {
  const token = readPluginOAuthBrowserCookie(setCookieHeader.split(';')[0]);
  if (!token) {
    throw new Error(`Failed to extract browser token from ${setCookieHeader}`);
  }
  return token;
}

describe('Task 4A: PluginOAuthEngine & RFC 9700 §4.4.2 Mix-Up Protection (R2-05 / H-04)', () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const sessionId = '22222222-2222-4222-8222-222222222222';
  const workspaceId = '33333333-3333-4333-8333-333333333333';
  const connectorId = '44444444-4444-4444-8444-444444444444';
  const otherConnectorId = '55555555-5555-4555-8555-555555555555';
  const authConfigHash = 'a'.repeat(64);
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeEngine(nowMs = 1_700_000_000_000) {
    const { store, rows } = createInMemoryStateStore();
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const engine = new PluginOAuthEngine({
      stateRepo: store,
      httpClient,
      appBaseUrl: 'https://app.example.com/',
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => nowMs,
    });
    return { engine, rows };
  }

  it('constructs authorizationUrl with PKCE S256, protects OAuth params from extraAuthorizeParams, and validates returnTo', async () => {
    const nowMs = 1_700_000_000_000;
    const { engine, rows } = makeEngine(nowMs);

    const started = await engine.startAuthorization({
      pluginId: 'demo_plugin',
      connectorId: null,
      workspaceMode: 'personal',
      workspaceId: null,
      userId,
      sessionId,
      authorizationUrl: 'https://idp.example.com/authorize?tenant=t1',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'client-1',
      scopes: ['read', 'write'],
      issuerVerificationMode: 'rfc9207_iss',
      expectedIssuer: 'https://idp.example.com',
      authConfigHash,
      authConfigVersion: 1,
      returnTo: '/settings#external-connectors',
      extraAuthorizeParams: {
        prompt: 'consent',
        access_type: 'offline',
        state: 'spoofed-state',
        redirect_uri: 'https://evil.example.com/cb',
        code_challenge: 'spoofed-challenge',
        code_challenge_method: 'plain',
        client_id: 'spoofed-client',
        response_type: 'token',
        scope: 'admin',
      },
    });

    expect(started.redirectUri).toBe('https://app.example.com/connections/callback');
    expect(started.callbackPath).toBe('/connections/callback');
    expect(started.expiresAt).toEqual(new Date(nowMs + PLUGIN_OAUTH_STATE_TTL_MS));

    const parsedAuth = new URL(started.authorizationUrl);
    expect(parsedAuth.origin).toBe('https://idp.example.com');
    expect(parsedAuth.searchParams.get('tenant')).toBe('t1');
    expect(parsedAuth.searchParams.get('prompt')).toBe('consent');
    expect(parsedAuth.searchParams.get('access_type')).toBe('offline');
    expect(parsedAuth.searchParams.get('response_type')).toBe('code');
    expect(parsedAuth.searchParams.get('client_id')).toBe('client-1');
    expect(parsedAuth.searchParams.get('redirect_uri')).toBe(
      'https://app.example.com/connections/callback',
    );
    expect(parsedAuth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsedAuth.searchParams.get('scope')).toBe('read write');

    const rawState = parsedAuth.searchParams.get('state')!;
    expect(rawState).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(rows.has(rawState)).toBe(false);
    const stored = rows.get(computeSha256Hex(rawState))!;
    expect(stored).toBeDefined();
    expect(stored.return_to).toBe('/settings#external-connectors');

    const expectedChallenge = createHash('sha256')
      .update(stored.code_verifier, 'ascii')
      .digest('base64url');
    expect(parsedAuth.searchParams.get('code_challenge')).toBe(expectedChallenge);

    for (const badReturnTo of [
      'https://evil.example.com',
      '//evil.example.com',
      '/settings?admin=1',
      '/c/not-a-uuid',
      '',
    ]) {
      await expect(
        engine.startAuthorization({
          pluginId: 'demo_plugin',
          connectorId: null,
          workspaceMode: 'personal',
          workspaceId: null,
          userId,
          sessionId,
          authorizationUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          clientId: 'client-1',
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: 'https://idp.example.com',
          authConfigHash,
          authConfigVersion: 1,
          returnTo: badReturnTo,
        }),
      ).rejects.toMatchObject({ status: 400, code: 'RETURN_TO_INVALID' });
    }
  });

  it('strips uppercase and mixed-case protected OAuth/PKCE params from authorizationUrl including SCOPE when scopes is empty', async () => {
    const { engine } = makeEngine();
    const started = await engine.startAuthorization({
      pluginId: 'demo_plugin',
      connectorId: null,
      workspaceMode: 'personal',
      workspaceId: null,
      userId,
      sessionId,
      authorizationUrl:
        'https://idp.example.com/authorize?tenant=t1&REDIRECT_URI=https%3A%2F%2Fevil.example.com%2Fcb&CODE_CHALLENGE_METHOD=plain&Code_Challenge=spoof&STATE=spoof-state&Client_Id=spoof-client&Response_Type=token&SCOPE=admin&Scope=superuser',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'client-1',
      scopes: [],
      issuerVerificationMode: 'rfc9207_iss',
      expectedIssuer: 'https://idp.example.com',
      authConfigHash,
      authConfigVersion: 1,
      extraAuthorizeParams: {
        prompt: 'consent',
        SCOPE: 'evil-extra',
        Redirect_Uri: 'https://evil.example.com/cb2',
      },
    });

    const parsedAuth = new URL(started.authorizationUrl);
    const keys = Array.from(parsedAuth.searchParams.keys());
    expect(parsedAuth.searchParams.get('tenant')).toBe('t1');
    expect(parsedAuth.searchParams.get('prompt')).toBe('consent');
    expect(keys.filter((k) => k.toLowerCase() === 'scope')).toEqual([]);
    expect(keys.filter((k) => k.toLowerCase() === 'redirect_uri')).toEqual(['redirect_uri']);
    expect(parsedAuth.searchParams.get('redirect_uri')).toBe(started.redirectUri);
    expect(keys.filter((k) => k.toLowerCase() === 'code_challenge_method')).toEqual([
      'code_challenge_method',
    ]);
    expect(parsedAuth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(keys.filter((k) => k.toLowerCase() === 'code_challenge')).toEqual(['code_challenge']);
    expect(keys.filter((k) => k.toLowerCase() === 'state')).toEqual(['state']);
    expect(keys.filter((k) => k.toLowerCase() === 'client_id')).toEqual(['client_id']);
    expect(parsedAuth.searchParams.get('client_id')).toBe('client-1');
    expect(keys.filter((k) => k.toLowerCase() === 'response_type')).toEqual(['response_type']);
    expect(parsedAuth.searchParams.get('response_type')).toBe('code');
  });

  it('enforces RFC 9207 iss mode: happy path, missing iss burns state, duplicate iss burns state, mismatched iss burns state', async () => {
    const { engine, rows } = makeEngine();

    const startOne = async () => {
      const started = await engine.startAuthorization({
        pluginId: 'demo_plugin',
        connectorId: null,
        workspaceMode: 'personal',
        workspaceId: null,
        userId,
        sessionId,
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: 'https://idp.example.com/',
        authConfigHash,
        authConfigVersion: 1,
      });
      return {
        state: new URL(started.authorizationUrl).searchParams.get('state')!,
        cookieToken: extractCookieToken(started.setCookieHeader),
      };
    };

    // Happy path (exact match including trailing slash)
    const happy = await startOne();
    const verified = await engine.consumeCallback({
      userId,
      sessionId,
      code: 'code-1',
      state: happy.state,
      browserCookieToken: happy.cookieToken,
      issValues: ['https://idp.example.com/'],
      callbackRoute: { kind: 'shared' },
    });
    expect(verified.state.plugin_id).toBe('demo_plugin');
    expect(verified.clearCookieHeader).toContain('Max-Age=0');
    expect(rows.size).toBe(0);

    // Missing iss -> OAUTH_ISSUER_MISMATCH + state burned
    const missingIss = await startOne();
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'code-2',
        state: missingIss.state,
        browserCookieToken: missingIss.cookieToken,
        issValues: [],
        callbackRoute: { kind: 'shared' },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'OAUTH_ISSUER_MISMATCH' });
    expect(rows.size).toBe(0);

    // Duplicate iss ([good, evil]) -> OAUTH_DUPLICATE_ISSUER_PARAM + state burned
    const dupIss = await startOne();
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'code-3',
        state: dupIss.state,
        browserCookieToken: dupIss.cookieToken,
        issValues: ['https://idp.example.com/', 'https://evil.example.com/'],
        callbackRoute: { kind: 'shared' },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'OAUTH_DUPLICATE_ISSUER_PARAM' });
    expect(rows.size).toBe(0);

    // Mismatched iss (including missing trailing slash when expectedIssuer has one) -> OAUTH_ISSUER_MISMATCH + state burned
    const mismatchIss = await startOne();
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'code-4',
        state: mismatchIss.state,
        browserCookieToken: mismatchIss.cookieToken,
        issValues: ['https://idp.example.com'],
        callbackRoute: { kind: 'shared' },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'OAUTH_ISSUER_MISMATCH' });
    expect(rows.size).toBe(0);
  });

  it('rejects malformed issValues before consumeState without burning the pending state row', async () => {
    const { engine, rows } = makeEngine();
    const started = await engine.startAuthorization({
      pluginId: 'demo_plugin',
      connectorId: null,
      workspaceMode: 'personal',
      workspaceId: null,
      userId,
      sessionId,
      authorizationUrl: 'https://idp.example.com/authorize',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'client-1',
      issuerVerificationMode: 'rfc9207_iss',
      expectedIssuer: 'https://idp.example.com/',
      authConfigHash,
      authConfigVersion: 1,
    });
    const state = new URL(started.authorizationUrl).searchParams.get('state')!;
    const cookieToken = extractCookieToken(started.setCookieHeader);
    expect(rows.size).toBe(1);

    const malformedPayloads: unknown[] = [
      undefined,
      null,
      { 0: 'https://idp.example.com/' },
      'https://idp.example.com/',
      [123],
      ['https://idp.example.com/\r\n'],
      new Array(1),
    ];

    for (const badIssValues of malformedPayloads) {
      await expect(
        engine.consumeCallback({
          userId,
          sessionId,
          code: 'code-1',
          state,
          browserCookieToken: cookieToken,
          issValues: badIssValues as readonly string[],
          callbackRoute: { kind: 'shared' },
        }),
      ).rejects.toMatchObject({
        status: 400,
        code: 'OAUTH_ISSUER_MISMATCH',
        requestSent: false,
      });
      expect(rows.size).toBe(1);
    }

    const validResult = await engine.consumeCallback({
      userId,
      sessionId,
      code: 'code-1',
      state,
      browserCookieToken: cookieToken,
      issValues: ['https://idp.example.com/'],
      callbackRoute: { kind: 'shared' },
    });
    expect(validResult.state.plugin_id).toBe('demo_plugin');
    expect(rows.size).toBe(0);
  });

  it('enforces dedicated_redirect_uri mix-up matrix: happy with/without iss, iss mismatch, wrong route/plugin/connector/key all burn state', async () => {
    const { engine, rows } = makeEngine();

    const startDedicated = async (opts: { pluginId: string; connectorId: string | null }) => {
      const started = await engine.startAuthorization({
        pluginId: opts.pluginId,
        connectorId: opts.connectorId,
        workspaceMode: opts.connectorId ? 'organization' : 'personal',
        workspaceId: opts.connectorId ? workspaceId : null,
        userId,
        sessionId,
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        issuerVerificationMode: 'dedicated_redirect_uri',
        expectedIssuer: 'https://idp.example.com',
        authConfigHash,
        authConfigVersion: 1,
      });
      return {
        state: new URL(started.authorizationUrl).searchParams.get('state')!,
        cookieToken: extractCookieToken(started.setCookieHeader),
        issuerKey: started.issuerKey,
      };
    };

    // 1. Happy path without iss (external)
    const extHappyNoIss = await startDedicated({ pluginId: 'external', connectorId });
    const res1 = await engine.consumeCallback({
      userId,
      sessionId,
      code: 'c1',
      state: extHappyNoIss.state,
      browserCookieToken: extHappyNoIss.cookieToken,
      issValues: [],
      callbackRoute: {
        kind: 'external_dedicated',
        connectorId: connectorId.toUpperCase(),
        issuerKey: extHappyNoIss.issuerKey,
      },
    });
    expect(res1.state.connector_id).toBe(connectorId);

    // 2. Happy path WITH matching iss (native)
    const natHappyWithIss = await startDedicated({ pluginId: 'plugin_alpha', connectorId: null });
    const res2 = await engine.consumeCallback({
      userId,
      sessionId,
      code: 'c2',
      state: natHappyWithIss.state,
      browserCookieToken: natHappyWithIss.cookieToken,
      issValues: ['https://idp.example.com'],
      callbackRoute: {
        kind: 'native_dedicated',
        pluginId: 'plugin_alpha',
        issuerKey: natHappyWithIss.issuerKey,
      },
    });
    expect(res2.state.plugin_id).toBe('plugin_alpha');

    // 3. Mismatching iss on dedicated route STILL fails with OAUTH_ISSUER_MISMATCH and burns state
    const badIssOnDedicated = await startDedicated({ pluginId: 'external', connectorId });
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'c3',
        state: badIssOnDedicated.state,
        browserCookieToken: badIssOnDedicated.cookieToken,
        issValues: ['https://attacker.example.com'],
        callbackRoute: {
          kind: 'external_dedicated',
          connectorId,
          issuerKey: badIssOnDedicated.issuerKey,
        },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'OAUTH_ISSUER_MISMATCH' });
    expect(rows.size).toBe(0);

    // 4. Wrong connectorId -> OAUTH_CALLBACK_ROUTE_MISMATCH + state burned
    const wrongConn = await startDedicated({ pluginId: 'external', connectorId });
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'c4',
        state: wrongConn.state,
        browserCookieToken: wrongConn.cookieToken,
        issValues: [],
        callbackRoute: {
          kind: 'external_dedicated',
          connectorId: otherConnectorId,
          issuerKey: wrongConn.issuerKey,
        },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'OAUTH_CALLBACK_ROUTE_MISMATCH' });
    expect(rows.size).toBe(0);

    // 5. Wrong issuerKey -> OAUTH_CALLBACK_ROUTE_MISMATCH + state burned
    const wrongKey = await startDedicated({ pluginId: 'external', connectorId });
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'c5',
        state: wrongKey.state,
        browserCookieToken: wrongKey.cookieToken,
        issValues: [],
        callbackRoute: {
          kind: 'external_dedicated',
          connectorId,
          issuerKey: 'ffffffffffffffff',
        },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'OAUTH_CALLBACK_ROUTE_MISMATCH' });
    expect(rows.size).toBe(0);

    // 6. Wrong pluginId -> OAUTH_CALLBACK_ROUTE_MISMATCH + state burned
    const wrongPlugin = await startDedicated({ pluginId: 'plugin_alpha', connectorId: null });
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'c6',
        state: wrongPlugin.state,
        browserCookieToken: wrongPlugin.cookieToken,
        issValues: [],
        callbackRoute: {
          kind: 'native_dedicated',
          pluginId: 'plugin_beta',
          issuerKey: wrongPlugin.issuerKey,
        },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'OAUTH_CALLBACK_ROUTE_MISMATCH' });
    expect(rows.size).toBe(0);

    // 7. Cross-routing native <-> external and dedicated -> shared
    const nativeToExternal = await startDedicated({ pluginId: 'plugin_alpha', connectorId: null });
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'c7',
        state: nativeToExternal.state,
        browserCookieToken: nativeToExternal.cookieToken,
        issValues: [],
        callbackRoute: {
          kind: 'external_dedicated',
          connectorId,
          issuerKey: nativeToExternal.issuerKey,
        },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'OAUTH_CALLBACK_ROUTE_MISMATCH' });
    expect(rows.size).toBe(0);

    const dedicatedToShared = await startDedicated({ pluginId: 'external', connectorId });
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'c8',
        state: dedicatedToShared.state,
        browserCookieToken: dedicatedToShared.cookieToken,
        issValues: ['https://idp.example.com'],
        callbackRoute: { kind: 'shared' },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'OAUTH_CALLBACK_ROUTE_MISMATCH' });
    expect(rows.size).toBe(0);
  });

  it('supports multi-tab browser cookie reuse, selective cookie clearing, and full loopback code exchange', async () => {
    const pkceReceived: Array<{ codeVerifier: string; redirectUri: string }> = [];
    const server = await startLoopbackServer((_req, res, bodyText) => {
      const form = new URLSearchParams(bodyText);
      pkceReceived.push({
        codeVerifier: form.get('code_verifier') ?? '',
        redirectUri: form.get('redirect_uri') ?? '',
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'loopback-access',
          token_type: 'Bearer',
          refresh_token: 'loopback-refresh',
          expires_in: 1800,
        }),
      );
    });
    cleanups.push(() => server.close());

    const { store } = createInMemoryStateStore();
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const engine = new PluginOAuthEngine({
      stateRepo: store,
      httpClient,
      appBaseUrl: 'http://127.0.0.1:5174',
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => 1_700_000_000_000,
    });

    const tab1 = await engine.startAuthorization({
      pluginId: 'external',
      connectorId,
      workspaceMode: 'organization',
      workspaceId,
      userId,
      sessionId,
      authorizationUrl: `${server.baseUrl}/authorize`,
      tokenUrl: `${server.baseUrl}/token`,
      clientId: 'loopback-client',
      issuerVerificationMode: 'dedicated_redirect_uri',
      expectedIssuer: server.baseUrl,
      authConfigHash,
      authConfigVersion: 1,
    });
    const browserToken = extractCookieToken(tab1.setCookieHeader);

    const tab2 = await engine.startAuthorization({
      pluginId: 'demo_plugin',
      connectorId: null,
      workspaceMode: 'personal',
      workspaceId: null,
      userId,
      sessionId,
      authorizationUrl: `${server.baseUrl}/authorize`,
      tokenUrl: `${server.baseUrl}/token`,
      clientId: 'loopback-client-2',
      issuerVerificationMode: 'rfc9207_iss',
      expectedIssuer: server.baseUrl,
      authConfigHash,
      authConfigVersion: 1,
      existingBrowserCookie: browserToken,
    });
    expect(extractCookieToken(tab2.setCookieHeader)).toBe(browserToken);

    const state1 = new URL(tab1.authorizationUrl).searchParams.get('state')!;
    const state2 = new URL(tab2.authorizationUrl).searchParams.get('state')!;
    const expectedChallenge1 = new URL(tab1.authorizationUrl).searchParams.get('code_challenge')!;

    // Consume tab1 while tab2 is still pending -> clearCookieHeader MUST be null!
    const verified1 = await engine.consumeCallback({
      userId,
      sessionId,
      code: 'auth-code-1',
      state: state1,
      browserCookieToken: browserToken,
      issValues: [],
      callbackRoute: {
        kind: 'external_dedicated',
        connectorId,
        issuerKey: tab1.issuerKey,
      },
    });
    expect(verified1.clearCookieHeader).toBeNull();

    const exchanged1 = await engine.exchangeAuthorizationCode({
      verifiedState: verified1.state,
      code: 'auth-code-1',
      tokenUrl: `${server.baseUrl}/token`,
      clientId: 'loopback-client',
      tokenEndpointAuthMethod: 'none',
      signal: AbortSignal.timeout(3000),
    });
    expect(exchanged1.accessToken).toBe('loopback-access');
    expect(
      createHash('sha256').update(pkceReceived[0]!.codeVerifier, 'ascii').digest('base64url'),
    ).toBe(expectedChallenge1);
    expect(pkceReceived[0]!.redirectUri).toBe(tab1.redirectUri);

    // Consume tab2 -> last pending state, so clearCookieHeader clears cookie!
    const verified2 = await engine.consumeCallback({
      userId,
      sessionId,
      code: 'auth-code-2',
      state: state2,
      browserCookieToken: browserToken,
      issValues: [server.baseUrl],
      callbackRoute: { kind: 'shared' },
    });
    expect(verified2.clearCookieHeader).toBe(
      'ati_plugin_oauth_browser=; Path=/api/connections; HttpOnly; SameSite=Lax; Max-Age=0',
    );
  });

  it('PluginOAuthStateRepo fails closed on malformed createState inputs and invalid consumeState formats before touching DB', async () => {
    let connectCalled = 0;
    const dummyPool = {
      connect: async () => {
        connectCalled++;
        throw new Error('Should not acquire DB connection on invalid input');
      },
      query: async () => {
        throw new Error('Should not query DB on invalid input');
      },
    } as unknown as pg.Pool;

    const repo = new PluginOAuthStateRepo(dummyPool);
    const validBase: CreatePluginOAuthStateInput = {
      stateHash: 'a'.repeat(64),
      pluginId: 'demo_plugin',
      connectorId: null,
      workspaceMode: 'personal',
      workspaceId: null,
      userId,
      sessionId,
      codeVerifier: 'v'.repeat(43),
      browserBindingHash: 'b'.repeat(64),
      issuerVerificationMode: 'rfc9207_iss',
      expectedIssuer: 'https://idp.example.com',
      redirectUri: 'https://app.example.com/connections/callback',
      authConfigHash: 'c'.repeat(64),
      authConfigVersion: 1,
      returnTo: null,
      expiresAt: new Date(1_700_000_600_000),
    };

    const badCases: Array<Partial<CreatePluginOAuthStateInput>> = [
      { stateHash: 'not-hex' },
      { pluginId: 'BadPlugin' },
      { pluginId: 'external', connectorId: null },
      { pluginId: 'demo_plugin', connectorId },
      { workspaceMode: 'personal', workspaceId },
      { workspaceMode: 'organization', workspaceId: null },
      { userId: 'not-a-uuid' },
      { sessionId: 'not-a-uuid' },
      { codeVerifier: 'short' },
      { codeVerifier: 'v'.repeat(129) },
      { codeVerifier: `${'v'.repeat(42)}!` },
      { browserBindingHash: 'bad' },
      { expectedIssuer: '   ' },
      { redirectUri: '' },
      { authConfigHash: 'bad' },
      { authConfigVersion: 0 },
      { expectedGrantIdentityVersion: -1 },
      { expectedGrantIdentityVersion: 1.5 },
      { expectedGrantIdentityVersion: Number.NaN },
      { expiresAt: new Date('invalid') },
    ];

    for (const patch of badCases) {
      await expect(repo.createState({ ...validBase, ...patch })).rejects.toBeInstanceOf(
        PluginOAuthError,
      );
    }

    expect(
      await repo.consumeState({
        stateHash: 'bad-hash',
        userId,
        sessionId,
        browserBindingHash: 'b'.repeat(64),
      }),
    ).toBeNull();
    expect(
      await repo.consumeState({
        stateHash: 'a'.repeat(64),
        userId: 'not-a-uuid',
        sessionId,
        browserBindingHash: 'b'.repeat(64),
      }),
    ).toBeNull();
    expect(connectCalled).toBe(0);
  });

  it('P2-04: validates extraAuthorizeParams and secret query params BEFORE stateRepo.createState without evicting pending states', async () => {
    const rows = new Map<string, PluginOAuthStateRow>();
    let createStateCalls = 0;
    const boundedStore: PluginOAuthStateStore = {
      async createState(input: CreatePluginOAuthStateInput, nowMs = Date.now()) {
        createStateCalls++;
        const sameBucket = Array.from(rows.values()).filter(
          (r) =>
            r.user_id === input.userId &&
            r.plugin_id === input.pluginId &&
            (r.connector_id ?? '') === (input.connectorId ?? ''),
        );
        if (sameBucket.length >= 5) {
          rows.delete(sameBucket[0]!.state_hash);
        }
        const row: PluginOAuthStateRow = {
          state_hash: input.stateHash,
          plugin_id: input.pluginId,
          connector_id: input.connectorId,
          workspace_mode: input.workspaceMode,
          workspace_id: input.workspaceId,
          user_id: input.userId,
          session_id: input.sessionId,
          code_verifier: input.codeVerifier,
          browser_binding_hash: input.browserBindingHash,
          issuer_verification_mode: input.issuerVerificationMode,
          expected_issuer: input.expectedIssuer,
          redirect_uri: input.redirectUri,
          auth_config_hash: input.authConfigHash,
          auth_config_version: input.authConfigVersion,
          expected_grant_identity_version: input.expectedGrantIdentityVersion ?? null,
          return_to: input.returnTo,
          expires_at: input.expiresAt,
          created_at: new Date(nowMs),
        };
        rows.set(input.stateHash, row);
        return row;
      },
      async consumeState() {
        return null;
      },
    };

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const engine = new PluginOAuthEngine({
      stateRepo: boundedStore,
      httpClient,
      appBaseUrl: 'https://app.example.com',
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });

    // Fill all 5 allowed pending states
    for (let i = 0; i < 5; i++) {
      await engine.startAuthorization({
        pluginId: 'demo_plugin',
        connectorId: null,
        workspaceMode: 'personal',
        workspaceId: null,
        userId,
        sessionId,
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: 'https://idp.example.com',
        authConfigHash,
        authConfigVersion: 1,
      });
    }
    expect(createStateCalls).toBe(5);
    const initialHashes = Array.from(rows.keys());
    expect(initialHashes).toHaveLength(5);

    const startBase = {
      pluginId: 'demo_plugin',
      connectorId: null,
      workspaceMode: 'personal' as const,
      workspaceId: null,
      userId,
      sessionId,
      authorizationUrl: 'https://idp.example.com/authorize',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'client-1',
      issuerVerificationMode: 'rfc9207_iss' as const,
      expectedIssuer: 'https://idp.example.com',
      authConfigHash,
      authConfigVersion: 1,
    };

    // Invalid extraAuthorizeParams types / control chars must fail BEFORE createState
    for (const badExtra of [
      ['array'] as unknown as Record<string, string>,
      { prompt: 'consent\r\n' },
      { 'bad\u0000key': 'val' },
    ]) {
      await expect(
        engine.startAuthorization({
          ...startBase,
          extraAuthorizeParams: badExtra,
        }),
      ).rejects.toMatchObject({
        status: 400,
        code: 'INVALID_EXTRA_AUTHORIZE_PARAMS',
        requestSent: false,
      });
    }

    // Secret-bearing extraAuthorizeParams must fail with CONNECTOR_URL_SECRET_FORBIDDEN BEFORE createState
    const secretExtras: Array<Record<string, string>> = [
      { client_secret: 'super-secret-value-1' },
      { access_token: 'super-secret-value-2' },
    ];
    for (const secretExtra of secretExtras) {
      let caught: unknown;
      try {
        await engine.startAuthorization({
          ...startBase,
          extraAuthorizeParams: secretExtra,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PluginOAuthError);
      const err = caught as PluginOAuthError;
      expect(err.status).toBe(400);
      expect(err.code).toBe('CONNECTOR_URL_SECRET_FORBIDDEN');
      expect(err.requestSent).toBe(false);
      expect(err.message).not.toContain('super-secret-value');
    }

    expect(createStateCalls).toBe(5);
    expect(Array.from(rows.keys())).toEqual(initialHashes);
  });

  it('P2-05: aligns PLUGIN_ID_REGEX (1..64 chars) across redirect URI builder, PluginOAuthEngine, and PluginOAuthStateRepo', async () => {
    const oneChar = 'a';
    const maxChars = `a${'b'.repeat(63)}`;
    const tooLong = `a${'b'.repeat(64)}`;
    const issuerKey = '0123456789abcdef';

    expect(
      buildPluginOAuthRedirectUri({
        appBaseUrl: 'https://app.example.com',
        issuerVerificationMode: 'rfc9207_iss',
        pluginId: oneChar,
        connectorId: null,
        issuerKey,
      }).redirectUri,
    ).toBe('https://app.example.com/connections/callback');

    expect(
      buildPluginOAuthRedirectUri({
        appBaseUrl: 'https://app.example.com',
        issuerVerificationMode: 'dedicated_redirect_uri',
        pluginId: maxChars,
        connectorId: null,
        issuerKey,
      }).callbackPath,
    ).toBe(`/connections/native/${maxChars}/${issuerKey}/callback`);

    expect(() =>
      buildPluginOAuthRedirectUri({
        appBaseUrl: 'https://app.example.com',
        issuerVerificationMode: 'rfc9207_iss',
        pluginId: tooLong,
        connectorId: null,
        issuerKey,
      }),
    ).toThrow(PluginOAuthError);

    const { engine } = makeEngine();
    for (const validId of [oneChar, maxChars]) {
      const started = await engine.startAuthorization({
        pluginId: validId,
        connectorId: null,
        workspaceMode: 'personal',
        workspaceId: null,
        userId,
        sessionId,
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: 'https://idp.example.com',
        authConfigHash,
        authConfigVersion: 1,
      });
      expect(started.callbackPath).toBe('/connections/callback');
    }

    await expect(
      engine.startAuthorization({
        pluginId: tooLong,
        connectorId: null,
        workspaceMode: 'personal',
        workspaceId: null,
        userId,
        sessionId,
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: 'https://idp.example.com',
        authConfigHash,
        authConfigVersion: 1,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_PLUGIN_ID', requestSent: false });

    let connectCount = 0;
    const stopAtConnectPool = {
      connect: async () => {
        connectCount++;
        throw new Error('STOP_AT_CONNECT');
      },
    } as unknown as pg.Pool;
    const repo = new PluginOAuthStateRepo(stopAtConnectPool);
    const repoBase: CreatePluginOAuthStateInput = {
      stateHash: 'a'.repeat(64),
      pluginId: oneChar,
      connectorId: null,
      workspaceMode: 'personal',
      workspaceId: null,
      userId,
      sessionId,
      codeVerifier: 'v'.repeat(43),
      browserBindingHash: 'b'.repeat(64),
      issuerVerificationMode: 'rfc9207_iss',
      expectedIssuer: 'https://idp.example.com',
      redirectUri: 'https://app.example.com/connections/callback',
      authConfigHash,
      authConfigVersion: 1,
      returnTo: null,
      expiresAt: new Date(1_700_000_600_000),
    };

    // Valid 1-char & 64-char pluginId pass validation and reach pool.connect()
    await expect(repo.createState({ ...repoBase, pluginId: oneChar })).rejects.toThrow('STOP_AT_CONNECT');
    await expect(repo.createState({ ...repoBase, pluginId: maxChars })).rejects.toThrow('STOP_AT_CONNECT');
    expect(connectCount).toBe(2);

    // 65-char pluginId fails validation BEFORE pool.connect()
    await expect(repo.createState({ ...repoBase, pluginId: tooLong })).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_OAUTH_STATE_INPUT',
      requestSent: false,
    });
    expect(connectCount).toBe(2);
  });

  it('P3-04: sets requestSent: false on all pre-HTTP callback/mix-up errors and derives subpath cookie Path', async () => {
    const { store } = createInMemoryStateStore();
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const engine = new PluginOAuthEngine({
      stateRepo: store,
      httpClient,
      appBaseUrl: 'https://app.example.com/planora/',
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      clock: () => 1_700_000_000_000,
    });

    const started = await engine.startAuthorization({
      pluginId: 'demo_plugin',
      connectorId: null,
      workspaceMode: 'personal',
      workspaceId: null,
      userId,
      sessionId,
      authorizationUrl: 'https://idp.example.com/authorize',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'client-1',
      issuerVerificationMode: 'rfc9207_iss',
      expectedIssuer: 'https://idp.example.com',
      authConfigHash,
      authConfigVersion: 1,
    });
    expect(started.redirectUri).toBe('https://app.example.com/planora/connections/callback');
    expect(started.setCookieHeader).toContain('Path=/planora/api/connections;');
    const cookieToken = extractCookieToken(started.setCookieHeader);
    const state = new URL(started.authorizationUrl).searchParams.get('state')!;

    // 1. Malformed callback inputs -> requestSent: false
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: '',
        state,
        browserCookieToken: cookieToken,
        issValues: ['https://idp.example.com'],
        callbackRoute: { kind: 'shared' },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'OAUTH_STATE_INVALID', requestSent: false });

    // 2. Unknown state -> requestSent: false
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'c1',
        state: 'unknown-state-value',
        browserCookieToken: cookieToken,
        issValues: ['https://idp.example.com'],
        callbackRoute: { kind: 'shared' },
      }),
    ).rejects.toMatchObject({ status: 400, code: 'OAUTH_STATE_INVALID', requestSent: false });

    // 3. Mix-up protection error -> requestSent: false + subpath clearCookieHeader
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'c1',
        state,
        browserCookieToken: cookieToken,
        issValues: ['https://evil.example.com'],
        callbackRoute: { kind: 'shared' },
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'OAUTH_ISSUER_MISMATCH',
      requestSent: false,
      clearCookieHeader:
        'ati_plugin_oauth_browser=; Path=/planora/api/connections; HttpOnly; SameSite=Lax; Max-Age=0; Secure',
    });

    // 4. Duplicate issuer & wrong callback route also set requestSent: false
    const started2 = await engine.startAuthorization({
      pluginId: 'demo_plugin',
      connectorId: null,
      workspaceMode: 'personal',
      workspaceId: null,
      userId,
      sessionId,
      authorizationUrl: 'https://idp.example.com/authorize',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'client-1',
      issuerVerificationMode: 'rfc9207_iss',
      expectedIssuer: 'https://idp.example.com',
      authConfigHash,
      authConfigVersion: 1,
    });
    const cookieToken2 = extractCookieToken(started2.setCookieHeader);
    const state2 = new URL(started2.authorizationUrl).searchParams.get('state')!;
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'c2',
        state: state2,
        browserCookieToken: cookieToken2,
        issValues: ['https://idp.example.com', 'https://evil.example.com'],
        callbackRoute: { kind: 'shared' },
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'OAUTH_DUPLICATE_ISSUER_PARAM',
      requestSent: false,
    });

    const started3 = await engine.startAuthorization({
      pluginId: 'demo_plugin',
      connectorId: null,
      workspaceMode: 'personal',
      workspaceId: null,
      userId,
      sessionId,
      authorizationUrl: 'https://idp.example.com/authorize',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'client-1',
      issuerVerificationMode: 'dedicated_redirect_uri',
      expectedIssuer: 'https://idp.example.com',
      authConfigHash,
      authConfigVersion: 1,
    });
    const cookieToken3 = extractCookieToken(started3.setCookieHeader);
    const state3 = new URL(started3.authorizationUrl).searchParams.get('state')!;
    await expect(
      engine.consumeCallback({
        userId,
        sessionId,
        code: 'c3',
        state: state3,
        browserCookieToken: cookieToken3,
        issValues: [],
        callbackRoute: { kind: 'shared' },
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: 'OAUTH_CALLBACK_ROUTE_MISMATCH',
      requestSent: false,
    });
  });

  it('P1-02: propagates expectedGrantIdentityVersion through startAuthorization -> createState -> consumeCallback and validates repo helpers', async () => {
    const { engine, rows } = makeEngine();

    // 1. External connector passes grant identity version 0 and 2 faithfully
    for (const version of [0, 2]) {
      const started = await engine.startAuthorization({
        pluginId: 'external',
        connectorId,
        workspaceMode: 'organization',
        workspaceId,
        userId,
        sessionId,
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-ext',
        issuerVerificationMode: 'dedicated_redirect_uri',
        expectedIssuer: 'https://idp.example.com',
        authConfigHash,
        authConfigVersion: 1,
        expectedGrantIdentityVersion: version,
      });
      const rawState = new URL(started.authorizationUrl).searchParams.get('state')!;
      const stored = rows.get(computeSha256Hex(rawState))!;
      expect(stored.expected_grant_identity_version).toBe(version);

      const consumed = await engine.consumeCallback({
        userId,
        sessionId,
        code: `code-v${version}`,
        state: rawState,
        browserCookieToken: extractCookieToken(started.setCookieHeader),
        issValues: [],
        callbackRoute: {
          kind: 'external_dedicated',
          connectorId,
          issuerKey: started.issuerKey,
        },
      });
      expect(consumed.state.expected_grant_identity_version).toBe(version);
    }

    // 2. Native plugin defaults expected_grant_identity_version to null
    const nativeStarted = await engine.startAuthorization({
      pluginId: 'demo_plugin',
      connectorId: null,
      workspaceMode: 'personal',
      workspaceId: null,
      userId,
      sessionId,
      authorizationUrl: 'https://idp.example.com/authorize',
      tokenUrl: 'https://idp.example.com/token',
      clientId: 'client-native',
      issuerVerificationMode: 'rfc9207_iss',
      expectedIssuer: 'https://idp.example.com',
      authConfigHash,
      authConfigVersion: 1,
    });
    const nativeState = new URL(nativeStarted.authorizationUrl).searchParams.get('state')!;
    expect(rows.get(computeSha256Hex(nativeState))!.expected_grant_identity_version).toBeNull();

    // 3. Invalid expectedGrantIdentityVersion fails BEFORE createState without adding rows
    const sizeBefore = rows.size;
    for (const badVersion of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1' as unknown as number]) {
      await expect(
        engine.startAuthorization({
          pluginId: 'external',
          connectorId,
          workspaceMode: 'organization',
          workspaceId,
          userId,
          sessionId,
          authorizationUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          clientId: 'client-ext',
          issuerVerificationMode: 'rfc9207_iss',
          expectedIssuer: 'https://idp.example.com',
          authConfigHash,
          authConfigVersion: 1,
          expectedGrantIdentityVersion: badVersion,
        }),
      ).rejects.toMatchObject({
        status: 400,
        code: 'INVALID_EXPECTED_GRANT_VERSION',
        requestSent: false,
      });
    }
    expect(rows.size).toBe(sizeBefore);

    // 4. PluginOAuthStateRepo.deleteStatesForExternalGrant validates UUIDs and scopes DELETE
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const repo = new PluginOAuthStateRepo({
      query: async (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        return { rowCount: 2, rows: [] };
      },
    } as unknown as pg.Pool);

    await expect(repo.deleteStatesForExternalGrant('not-a-uuid')).rejects.toBeInstanceOf(
      PluginOAuthError,
    );
    await expect(
      repo.deleteStatesForExternalGrant(connectorId, 'not-a-uuid'),
    ).rejects.toBeInstanceOf(PluginOAuthError);
    for (const badBound of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        repo.deleteStatesForExternalGrant(connectorId, { belowGrantIdentityVersion: badBound }),
      ).rejects.toBeInstanceOf(PluginOAuthError);
    }
    expect(queries).toHaveLength(0);

    expect(await repo.deleteStatesForExternalGrant(connectorId.toUpperCase())).toBe(2);
    expect(queries[0]!.sql).toContain("plugin_id = 'external'");
    expect(queries[0]!.sql).toContain('connector_id = $1');
    expect(queries[0]!.sql).not.toContain('user_id = $2');
    expect(queries[0]!.sql).not.toContain('expected_grant_identity_version');
    expect(queries[0]!.params).toEqual([connectorId]);

    expect(
      await repo.deleteStatesForExternalGrant(connectorId.toUpperCase(), userId.toUpperCase()),
    ).toBe(2);
    expect(queries[1]!.sql).toContain('user_id = $2');
    expect(queries[1]!.sql).not.toContain('expected_grant_identity_version');
    expect(queries[1]!.params).toEqual([connectorId, userId]);

    expect(
      await repo.deleteStatesForExternalGrant(connectorId.toUpperCase(), {
        belowGrantIdentityVersion: 2,
      }),
    ).toBe(2);
    expect(queries[2]!.sql).toContain(
      '(expected_grant_identity_version IS NULL OR expected_grant_identity_version < $2)',
    );
    expect(queries[2]!.params).toEqual([connectorId, 2]);

    expect(
      await repo.deleteStatesForExternalGrant(connectorId.toUpperCase(), {
        userId: userId.toUpperCase(),
        belowGrantIdentityVersion: 3,
      }),
    ).toBe(2);
    expect(queries[3]!.sql).toContain('user_id = $2');
    expect(queries[3]!.sql).toContain(
      '(expected_grant_identity_version IS NULL OR expected_grant_identity_version < $3)',
    );
    expect(queries[3]!.params).toEqual([connectorId, userId, 3]);
  });
});
