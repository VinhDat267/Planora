import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import {
  BaseExternalDriver,
  EXTERNAL_OAUTH_ENABLED_IN_PHASE_3,
  SafeHttpClient,
  StepError,
  applyStaticExternalAuth,
  assertNoSecretQueryParams,
  assertSupportedExternalAuthType,
  isForbiddenOpenApiQueryParamName,
  toPublicExternalAuthSummary,
  validateExternalOAuth2AuthConfig,
  type AddressPolicyConfig,
  type ExternalCredentialProvider,
  type ExternalDriver,
  type VerifiedStaticCredential,
} from '../../src/index.js';
import type { DiscoveredTool, ExternalOAuthPublicMeta } from '@wap/tool-schemas';

const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

async function startLoopbackServer(
  handler: http.RequestListener,
): Promise<{ url: (path?: string) => URL; close: () => Promise<void> }> {
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Expected TCP address from loopback server');
  }

  return {
    url: (path = '/') => new URL(`http://127.0.0.1:${addr.port}${path}`),
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const s of sockets) s.destroy();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function createEchoDriver(
  endpointUrl: URL,
  httpClient: SafeHttpClient,
  credentialProvider: ExternalCredentialProvider,
  addressPolicy?: AddressPolicyConfig,
): ExternalDriver {
  class TestEchoDriver extends BaseExternalDriver implements ExternalDriver {
    constructor() {
      super({ httpClient, credentialProvider, addressPolicy });
    }

    async discover(signal: AbortSignal): Promise<{ tools: DiscoveredTool[]; truncated: boolean }> {
      const res = await this.dispatchAuthorizedRequest({
        url: endpointUrl,
        method: 'GET',
        signal,
        effect: 'read',
      });
      return JSON.parse(Buffer.from(res.body).toString('utf8')) as {
        tools: DiscoveredTool[];
        truncated: boolean;
      };
    }

    async invoke(
      tool: DiscoveredTool,
      args: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<unknown> {
      const headers = new Headers(
        (args._headers as Record<string, string> | undefined) ?? undefined,
      );
      const res = await this.dispatchAuthorizedRequest({
        url: endpointUrl,
        method: 'POST',
        headers,
        body: JSON.stringify({ tool: tool.toolKey, args }),
        signal,
        effect: tool.definition.sideEffect,
      });
      return {
        status: res.status,
        redactedTargetUrl: res.redactedTargetUrl,
        payload: JSON.parse(Buffer.from(res.body).toString('utf8')),
      };
    }
  }

  return new TestEchoDriver();
}

describe('Task 3A: ExternalDriver, Static Auth & P2-03 URL Secret Guard', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  describe('P2-03: assertNoSecretQueryParams', () => {
    it('rejects secret-bearing query parameter names without leaking secret values or raw query strings', () => {
      const secretUrls = [
        { raw: 'https://api.example.com/mcp?api_key=abc-secret-val', expectedParam: 'api_key', secret: 'abc-secret-val' },
        { raw: 'https://api.example.com/v1?token=xyz-secret-val', expectedParam: 'token', secret: 'xyz-secret-val' },
        { raw: 'https://api.example.com/mcp?API_KEY=upper-secret', expectedParam: 'API_KEY', secret: 'upper-secret' },
        { raw: 'https://api.example.com/mcp?tenant=ok&Access_Token=mixed-secret', expectedParam: 'Access_Token', secret: 'mixed-secret' },
        { raw: 'https://api.example.com/mcp?%61pi_key=encoded-secret', expectedParam: 'api_key', secret: 'encoded-secret' },
      ];

      for (const entry of secretUrls) {
        let caught: unknown;
        try {
          assertNoSecretQueryParams(new URL(entry.raw));
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(StepError);
        const stepErr = caught as StepError;
        expect(stepErr.category).toBe('VALIDATION');
        expect(stepErr.code).toBe('CONNECTOR_URL_SECRET_FORBIDDEN');
        expect(stepErr.statusCode).toBe(400);
        expect(stepErr.retryable).toBe(false);
        expect(stepErr.details).toMatchObject({
          requestSent: false,
          code: 'CONNECTOR_URL_SECRET_FORBIDDEN',
          param: entry.expectedParam,
        });
        expect(stepErr.message).not.toContain(entry.secret);
        expect(JSON.stringify(stepErr)).not.toContain(entry.secret);
        expect(JSON.stringify(stepErr)).not.toContain('?');
      }
    });

    it('rejects every required secret parameter name case-insensitively', () => {
      const forbiddenNames = [
        'key',
        'apikey',
        'api_key',
        'api-key',
        'token',
        'access_token',
        'auth',
        'secret',
        'password',
        'passwd',
        'pwd',
        'signature',
        'sig',
        'bearer',
        'client_secret',
        'access-token',
        'client-secret',
        'x-api-key',
        'x_api_key',
        'refresh_token',
        'id_token',
        'auth_token',
        'private_key',
        'authorization',
      ];
      for (const name of forbiddenNames) {
        const variant = name.toUpperCase();
        let caught: unknown;
        try {
          assertNoSecretQueryParams(new URL(`https://api.example.com/mcp?${variant}=s3cr3t`));
        } catch (err) {
          caught = err;
        }
        expect(caught, `expected ${variant} to fail`).toBeInstanceOf(StepError);
        const stepErr = caught as StepError;
        expect(stepErr.code).toBe('CONNECTOR_URL_SECRET_FORBIDDEN');
        expect(stepErr.statusCode).toBe(400);
        expect(stepErr.details?.requestSent).toBe(false);
        expect(JSON.stringify(stepErr)).not.toContain('s3cr3t');
      }
    });

    it('allows non-secret MCP query params by default, and forbids ANY query param on OpenAPI baseUrl (forbidAnyQuery: true)', () => {
      expect(() =>
        assertNoSecretQueryParams(new URL('https://api.example.com/mcp?tenant=acme&v=2&page_token=p1&sort_key=name')),
      ).not.toThrow();

      let caught: unknown;
      try {
        assertNoSecretQueryParams(new URL('https://api.example.com/v1?tenant=acme-secret-q'), {
          forbidAnyQuery: true,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StepError);
      const stepErr = caught as StepError;
      expect(stepErr.category).toBe('VALIDATION');
      expect(stepErr.code).toBe('CONNECTOR_URL_SECRET_FORBIDDEN');
      expect(stepErr.statusCode).toBe(400);
      expect(stepErr.retryable).toBe(false);
      expect(stepErr.details).toMatchObject({
        requestSent: false,
        code: 'CONNECTOR_URL_SECRET_FORBIDDEN',
        param: 'tenant',
      });
      expect(JSON.stringify(stepErr)).not.toContain('acme-secret-q');

      expect(() =>
        assertNoSecretQueryParams(new URL('https://api.example.com/v1'), { forbidAnyQuery: true }),
      ).not.toThrow();
    });

    it('exports isForbiddenOpenApiQueryParamName and allows operation ?key= only when allowOperationKeyQueryParam is true (P1-01)', () => {
      expect(isForbiddenOpenApiQueryParamName('key')).toBe(false);
      expect(isForbiddenOpenApiQueryParamName('KEY')).toBe(false);
      expect(isForbiddenOpenApiQueryParamName('api_key')).toBe(true);
      expect(isForbiddenOpenApiQueryParamName('Access-Token')).toBe(true);
      expect(isForbiddenOpenApiQueryParamName('tenant')).toBe(false);

      // Static connector URLs still reject ?key=
      expect(() =>
        assertNoSecretQueryParams(new URL('https://api.example.com/v1/items?key=project-123')),
      ).toThrowError(expect.objectContaining({ category: 'VALIDATION', code: 'CONNECTOR_URL_SECRET_FORBIDDEN' }));

      // Operation URLs with allowOperationKeyQueryParam: true allow ?key= while still rejecting other secret params
      expect(() =>
        assertNoSecretQueryParams(new URL('https://api.example.com/v1/items?key=project-123'), {
          allowOperationKeyQueryParam: true,
        }),
      ).not.toThrow();

      expect(() =>
        assertNoSecretQueryParams(new URL('https://api.example.com/v1/items?key=project-123&api_key=leaked'), {
          allowOperationKeyQueryParam: true,
        }),
      ).toThrowError(expect.objectContaining({ category: 'VALIDATION', code: 'CONNECTOR_URL_SECRET_FORBIDDEN' }));

      // forbidAnyQuery still blocks ?key= even if allowOperationKeyQueryParam is true
      expect(() =>
        assertNoSecretQueryParams(new URL('https://api.example.com/v1/items?key=project-123'), {
          forbidAnyQuery: true,
          allowOperationKeyQueryParam: true,
        }),
      ).toThrowError(expect.objectContaining({ category: 'VALIDATION', code: 'CONNECTOR_URL_SECRET_FORBIDDEN' }));
    });
  });

  describe('Phase 3 OAuth2 fail-closed & public DTO redaction', () => {
    it('disables oauth2_pkce in Phase 3 and fails closed without sending any request', () => {
      const oauthEnabled = EXTERNAL_OAUTH_ENABLED_IN_PHASE_3;
      expect(oauthEnabled).toBe(false);

      const secret = 'oauth-super-secret-value';
      const publicDto = toPublicExternalAuthSummary({
        authType: 'bearer',
        authConfig: { headerName: 'Authorization', accessToken: secret, clientSecret: secret },
        redactedTargetUrl: 'https://api.example.com/mcp',
      });
      expect(publicDto.oauthEnabled).toBe(false);
      expect(JSON.stringify(publicDto)).not.toContain(secret);

      for (const rawAuthType of ['oauth2_pkce', 'OAUTH2_PKCE', 'oauth2', 'OAuth2']) {
        let caught: unknown;
        try {
          applyStaticExternalAuth(
            new URL('https://api.example.com/mcp'),
            new Headers(),
            {
              authType: rawAuthType,
              authConfig: { issuer: 'https://idp.example.com' },
              secret: { accessToken: secret },
            } as unknown as VerifiedStaticCredential,
          );
        } catch (err) {
          caught = err;
        }
        expect(caught, `expected ${rawAuthType} to throw StepError`).toBeInstanceOf(StepError);
        const stepErr = caught as StepError;
        expect(stepErr.category).toBe('VALIDATION');
        expect(stepErr.code).toBe('OAUTH2_NOT_ENABLED_IN_PHASE_3');
        expect(stepErr.statusCode).toBe(400);
        expect(stepErr.retryable).toBe(false);
        expect(stepErr.details).toMatchObject({
          requestSent: false,
          code: 'OAUTH2_NOT_ENABLED_IN_PHASE_3',
          oauthEnabled: false,
        });
        expect(JSON.stringify(stepErr)).not.toContain(secret);
      }

      let unsupportedErr: unknown;
      try {
        applyStaticExternalAuth(
          new URL('https://api.example.com/mcp'),
          new Headers(),
          {
            authType: 'digest',
            authConfig: {},
            secret: { token: secret },
          } as unknown as VerifiedStaticCredential,
        );
      } catch (err) {
        unsupportedErr = err;
      }
      expect(unsupportedErr).toBeInstanceOf(StepError);
      const unsupportedStepErr = unsupportedErr as StepError;
      expect(unsupportedStepErr.category).toBe('VALIDATION');
      expect(unsupportedStepErr.code).toBe('UNSUPPORTED_AUTH_TYPE');
      expect(unsupportedStepErr.statusCode).toBe(400);
      expect(unsupportedStepErr.retryable).toBe(false);
      expect(unsupportedStepErr.details).toMatchObject({
        requestSent: false,
        code: 'UNSUPPORTED_AUTH_TYPE',
        oauthEnabled: false,
      });
      expect(JSON.stringify(unsupportedStepErr)).not.toContain(secret);
    });
  });

  describe('applyStaticExternalAuth modes & conflict guards', () => {
    it('applies none auth without headers or query params', () => {
      const url = new URL('https://api.example.com/mcp');
      const headers = new Headers({ 'Content-Type': 'application/json' });
      const res = applyStaticExternalAuth(url, headers, {
        authType: 'none',
        authConfig: {},
        secret: null,
      });

      expect(res.url.href).toBe('https://api.example.com/mcp');
      expect(res.headers.has('authorization')).toBe(false);
      expect(res.redactedTargetUrl).toBe('https://api.example.com/mcp');
    });

    it('applies api_key in header and in query without exposing secret in redactedTargetUrl or publicDto', () => {
      const secret = 'ak-live-987654321';

      const headerRes = applyStaticExternalAuth(new URL('https://api.example.com/v1/items'), new Headers(), {
        authType: 'api_key',
        authConfig: { in: 'header', headerName: 'X-API-Key' },
        secret: { apiKey: secret },
      });
      const authHeaders = [...headerRes.headers.entries()].filter(
        ([k]) => k.toLowerCase() === 'x-api-key',
      );
      expect(authHeaders).toHaveLength(1);
      expect(authHeaders[0]![1]).toBe(secret);
      expect(headerRes.redactedTargetUrl).toBe('https://api.example.com/v1/items');

      const queryRes = applyStaticExternalAuth(
        new URL('https://api.example.com/v1/items?limit=10'),
        new Headers(),
        {
          authType: 'api_key',
          authConfig: { in: 'query', paramName: 'api_key' },
          secret: { apiKey: secret },
        },
      );
      expect(queryRes.url.searchParams.get('api_key')).toBe(secret);
      expect(queryRes.url.searchParams.get('limit')).toBe('10');
      expect(queryRes.redactedTargetUrl).toBe('https://api.example.com/v1/items');
      expect(queryRes.redactedTargetUrl).not.toContain(secret);

      const publicDto = toPublicExternalAuthSummary({
        authType: 'api_key',
        authConfig: { in: 'query', paramName: 'api_key' },
        redactedTargetUrl: queryRes.redactedTargetUrl,
      });
      expect(JSON.stringify(publicDto)).not.toContain(secret);
      expect(publicDto.oauthEnabled).toBe(false);
    });

    it('applies bearer auth and sets exactly one Authorization header', () => {
      const secret = 'bearer-tok-xyz-123';
      const res = applyStaticExternalAuth(new URL('https://api.example.com/mcp'), new Headers(), {
        authType: 'bearer',
        authConfig: {},
        secret: { accessToken: secret },
      });

      const authHeaders = [...res.headers.entries()].filter(
        ([k]) => k.toLowerCase() === 'authorization',
      );
      expect(authHeaders).toHaveLength(1);
      expect(authHeaders[0]![1]).toBe(`Bearer ${secret}`);
      expect(res.redactedTargetUrl).toBe('https://api.example.com/mcp');
    });

    it('applies RFC 7617 basic auth and rejects colon in username and CRLF in secrets', () => {
      const user = 'alice';
      const pass = 'p@ss:word!';
      const res = applyStaticExternalAuth(new URL('https://api.example.com/v1'), new Headers(), {
        authType: 'basic',
        authConfig: {},
        secret: { username: user, password: pass },
      });
      const expectedB64 = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
      const authHeaders = [...res.headers.entries()].filter(
        ([k]) => k.toLowerCase() === 'authorization',
      );
      expect(authHeaders).toHaveLength(1);
      expect(authHeaders[0]![1]).toBe(`Basic ${expectedB64}`);

      // Colon in username is forbidden by RFC 7617
      let colonErr: unknown;
      try {
        applyStaticExternalAuth(new URL('https://api.example.com/v1'), new Headers(), {
          authType: 'basic',
          authConfig: {},
          secret: { username: 'bad:user', password: 'secret-password-999' },
        });
      } catch (err) {
        colonErr = err;
      }
      expect(colonErr).toBeInstanceOf(StepError);
      expect((colonErr as StepError).category).toBe('VALIDATION');
      expect((colonErr as StepError).details?.requestSent).toBe(false);
      expect(JSON.stringify(colonErr)).not.toContain('secret-password-999');

      // CRLF in username or password or bearer/api_key must be rejected without leaking secrets
      const crlfCases: VerifiedStaticCredential[] = [
        { authType: 'basic', authConfig: {}, secret: { username: 'alice\r\n', password: 'secret-pw-1' } },
        { authType: 'basic', authConfig: {}, secret: { username: 'alice', password: 'secret-pw-2\nX-Evil: 1' } },
        { authType: 'bearer', authConfig: {}, secret: { accessToken: 'secret-tok\r\nX-Evil: 1' } },
        { authType: 'api_key', authConfig: { headerName: 'X-API-Key' }, secret: { apiKey: 'secret-key\nEvil' } },
      ];
      for (const cred of crlfCases) {
        let crlfErr: unknown;
        try {
          applyStaticExternalAuth(new URL('https://api.example.com/v1'), new Headers(), cred);
        } catch (err) {
          crlfErr = err;
        }
        expect(crlfErr).toBeInstanceOf(StepError);
        expect((crlfErr as StepError).category).toBe('VALIDATION');
        expect((crlfErr as StepError).details?.requestSent).toBe(false);
        expect(JSON.stringify(crlfErr)).not.toContain('secret-');
      }

      // Non-ByteString (>0xFF) and ASCII CTL characters in header secrets/prefix must throw StepError VALIDATION without leaking secrets
      const invalidHeaderCreds: VerifiedStaticCredential[] = [
        { authType: 'bearer', authConfig: {}, secret: { accessToken: 'secret-zwsp\u200Btok' } },
        { authType: 'bearer', authConfig: {}, secret: { accessToken: 'secret-emdash\u2014tok' } },
        { authType: 'bearer', authConfig: {}, secret: { accessToken: 'secret-ctl\x01tok' } },
        { authType: 'bearer', authConfig: {}, secret: { accessToken: 'secret-vt\x0btok' } },
        { authType: 'bearer', authConfig: {}, secret: { accessToken: 'secret-ff\x0ctok' } },
        { authType: 'bearer', authConfig: {}, secret: { accessToken: 'secret-us\x1ftok' } },
        { authType: 'bearer', authConfig: {}, secret: { accessToken: 'secret-del\x7ftok' } },
        { authType: 'api_key', authConfig: { in: 'header', headerName: 'X-API-Key' }, secret: { apiKey: 'secret-zwsp\u200Bkey' } },
        { authType: 'api_key', authConfig: { in: 'header', headerName: 'X-API-Key' }, secret: { apiKey: 'secret-del\x7fkey' } },
        { authType: 'bearer', authConfig: { prefix: 'Bearer\u200B' }, secret: { accessToken: 'secret-valid-tok' } },
        { authType: 'bearer', authConfig: { prefix: 'Bearer\x0b' }, secret: { accessToken: 'secret-valid-tok' } },
      ];
      for (const cred of invalidHeaderCreds) {
        let invalidHeaderErr: unknown;
        try {
          applyStaticExternalAuth(new URL('https://api.example.com/v1'), new Headers(), cred);
        } catch (err) {
          invalidHeaderErr = err;
        }
        expect(invalidHeaderErr).toBeInstanceOf(StepError);
        const stepErr = invalidHeaderErr as StepError;
        expect(stepErr.category).toBe('VALIDATION');
        expect(stepErr.statusCode).toBe(400);
        expect(stepErr.retryable).toBe(false);
        expect(stepErr.details?.requestSent).toBe(false);
        expect(JSON.stringify(stepErr)).not.toContain('secret-');
      }
    });

    it('rejects case-insensitive header and query auth conflicts with StepError VALIDATION and requestSent: false', () => {
      const secret = 'secret-cred-value';

      // Existing lowercase authorization header conflicts with bearer/basic
      for (const authType of ['bearer', 'basic'] as const) {
        const headers = new Headers({ authorization: 'Bearer attacker-from-args' });
        let caught: unknown;
        try {
          applyStaticExternalAuth(new URL('https://api.example.com/v1'), headers, {
            authType,
            authConfig: {},
            secret: authType === 'bearer' ? { accessToken: secret } : { username: 'u', password: secret },
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(StepError);
        expect((caught as StepError).category).toBe('VALIDATION');
        expect((caught as StepError).retryable).toBe(false);
        expect((caught as StepError).details?.requestSent).toBe(false);
        expect(JSON.stringify(caught)).not.toContain(secret);
        expect(JSON.stringify(caught)).not.toContain('attacker-from-args');
      }

      // Existing mixed-case x-api-key header conflicts with X-API-Key
      let headerConflictErr: unknown;
      try {
        applyStaticExternalAuth(
          new URL('https://api.example.com/v1'),
          new Headers({ 'x-api-key': 'arg-key' }),
          {
            authType: 'api_key',
            authConfig: { in: 'header', headerName: 'X-API-Key' },
            secret: { apiKey: secret },
          },
        );
      } catch (err) {
        headerConflictErr = err;
      }
      expect(headerConflictErr).toBeInstanceOf(StepError);
      expect((headerConflictErr as StepError).category).toBe('VALIDATION');
      expect((headerConflictErr as StepError).details?.requestSent).toBe(false);
      expect(JSON.stringify(headerConflictErr)).not.toContain(secret);

      // Existing uppercase query param ?API_KEY=... conflicts with paramName: 'api_key'
      let queryConflictErr: unknown;
      try {
        applyStaticExternalAuth(
          new URL('https://api.example.com/v1?API_KEY=from-args'),
          new Headers(),
          {
            authType: 'api_key',
            authConfig: { in: 'query', paramName: 'api_key' },
            secret: { apiKey: secret },
          },
        );
      } catch (err) {
        queryConflictErr = err;
      }
      expect(queryConflictErr).toBeInstanceOf(StepError);
      expect((queryConflictErr as StepError).category).toBe('VALIDATION');
      expect((queryConflictErr as StepError).details?.requestSent).toBe(false);
      expect(JSON.stringify(queryConflictErr)).not.toContain(secret);
      expect(JSON.stringify(queryConflictErr)).not.toContain('from-args');

      // Forbidden transport headers must never be accepted as api_key headerName
      for (const forbiddenHeader of ['Host', 'Cookie', 'X-Forwarded-For', 'Content-Length']) {
        expect(() =>
          applyStaticExternalAuth(new URL('https://api.example.com/v1'), new Headers(), {
            authType: 'api_key',
            authConfig: { in: 'header', headerName: forbiddenHeader },
            secret: { apiKey: secret },
          }),
        ).toThrowError(StepError);
      }
    });
  });

  describe('ExternalDriver & SafeHttpClient integration on loopback', () => {
    it('dispatches authenticated discover and invoke calls with 1 auth header and blocks conflicts before opening sockets', async () => {
      const observedRequests: Array<{ method?: string; authHeaders: string[] }> = [];
      const server = await startLoopbackServer((req, res) => {
        const rawAuthHeaders = req.rawHeaders
          .filter((_, idx) => idx % 2 === 0)
          .map((name, idx) => ({ name, val: req.rawHeaders[idx * 2 + 1] }))
          .filter((h) => h.name.toLowerCase() === 'authorization')
          .map((h) => h.val ?? '');
        observedRequests.push({ method: req.method, authHeaders: rawAuthHeaders });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.method === 'GET') {
          res.end(JSON.stringify({ tools: [], truncated: false }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
      cleanups.push(() => server.close());

      let connects = 0;
      const client = new SafeHttpClient({
        policy: SANDBOX_LOOPBACK_POLICY,
        connectObserver: () => {
          connects++;
        },
      });
      cleanups.push(() => client.close());

      const secret = 'driver-bearer-secret-42';
      const driver = createEchoDriver(
        server.url('/mcp'),
        client,
        async () => ({
          authType: 'bearer',
          authConfig: {},
          secret: { accessToken: secret },
        }),
        SANDBOX_LOOPBACK_POLICY,
      );

      const discovered = await driver.discover(AbortSignal.timeout(2000));
      expect(discovered).toEqual({ tools: [], truncated: false });
      expect(connects).toBe(1);
      expect(observedRequests).toHaveLength(1);
      expect(observedRequests[0]!.authHeaders).toHaveLength(1);
      expect(observedRequests[0]!.authHeaders[0]).toBe(`Bearer ${secret}`);

      const sampleTool: DiscoveredTool = {
        toolKey: 'create_note',
        title: 'Create Note',
        description: 'Creates a note',
        definition: {
          name: 'ext.notes.create_note',
          service: 'ext.notes',
          description: 'Creates a note',
          sideEffect: 'write',
          riskLevel: 'medium',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: {} },
        },
        transportSpec: { method: 'POST', path: '/notes' },
        serverHints: {},
      };

      // Conflicting Authorization header from args must fail before socket creation
      const preConflictConnects = connects;
      await expect(
        driver.invoke(
          sampleTool,
          { _headers: { authorization: 'Bearer injected' } },
          AbortSignal.timeout(2000),
        ),
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        retryable: false,
        details: { requestSent: false },
      });
      expect(connects).toBe(preConflictConnects);
      expect(observedRequests).toHaveLength(1);

      // Real invoke works and hides secret in redactedTargetUrl
      const invokeRes = (await driver.invoke(
        sampleTool,
        { title: 'hello' },
        AbortSignal.timeout(2000),
      )) as { status: number; redactedTargetUrl: string };
      expect(invokeRes.status).toBe(200);
      expect(invokeRes.redactedTargetUrl).not.toContain(secret);
      expect(observedRequests).toHaveLength(2);
      expect(observedRequests[1]!.authHeaders).toHaveLength(1);
    });

    it('exposes BaseExternalDriver.prepareAuthorizedRequest with allowOperationKeyQueryParam and abort mapping after credential lookup (P1-01)', async () => {
      const client = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => client.close());

      class ProbeDriver extends BaseExternalDriver {
        async discover(): Promise<{ tools: DiscoveredTool[]; truncated: boolean }> {
          return { tools: [], truncated: false };
        }
        async invoke(): Promise<unknown> {
          return null;
        }
        async probePrepare(
          url: URL | string,
          signal: AbortSignal,
          opts?: { allowOperationKeyQueryParam?: boolean },
        ) {
          return this.prepareAuthorizedRequest({
            url,
            signal,
            allowOperationKeyQueryParam: opts?.allowOperationKeyQueryParam,
          });
        }
      }

      const driver = new ProbeDriver({
        httpClient: client,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        credentialProvider: async () => ({
          authType: 'bearer',
          authConfig: {},
          secret: { accessToken: 'probe-secret-123' },
        }),
      });

      const allowed = await driver.probePrepare(
        'https://api.example.com/v1/issues?key=PROJ-1',
        AbortSignal.timeout(2000),
        { allowOperationKeyQueryParam: true },
      );
      expect(allowed.url.href).toBe('https://api.example.com/v1/issues?key=PROJ-1');
      expect(allowed.headers.get('authorization')).toBe('Bearer probe-secret-123');

      await expect(
        driver.probePrepare(
          'https://api.example.com/v1/issues?api_key=leaked',
          AbortSignal.timeout(2000),
          { allowOperationKeyQueryParam: true },
        ),
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        code: 'CONNECTOR_URL_SECRET_FORBIDDEN',
        details: { requestSent: false },
      });

      const abortDriver = new ProbeDriver({
        httpClient: client,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        credentialProvider: async (sig) => {
          await new Promise((_, reject) => {
            sig.addEventListener('abort', () => reject(new Error('aborted during lookup')), {
              once: true,
            });
          });
          return { authType: 'none', authConfig: {}, secret: null };
        },
      });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 15);
      await expect(
        abortDriver.probePrepare('https://api.example.com/v1/issues', ac.signal),
      ).rejects.toMatchObject({
        category: 'NETWORK',
        retryable: false,
        details: { requestSent: false, aborted: true },
      });
    });
  });

  describe('Task 4C-1: External OAuth2 config validation, authType gating & oauthMeta summary', () => {
    const LIVE_POLICY: AddressPolicyConfig = {
      mode: 'live',
      allowedPorts: new Set<number>(),
      allowSandboxLoopback: false,
    };

    it('assertSupportedExternalAuthType gates oauth2_pkce by oauthEnabled flag', () => {
      // Default (false) blocks oauth2_pkce identically to Phase 3
      expect(() => assertSupportedExternalAuthType('oauth2_pkce')).toThrowError(
        expect.objectContaining({
          category: 'VALIDATION',
          code: 'OAUTH2_NOT_ENABLED_IN_PHASE_3',
          statusCode: 400,
          details: expect.objectContaining({ requestSent: false, oauthEnabled: false }),
        }),
      );
      expect(() =>
        assertSupportedExternalAuthType('oauth2_pkce', { oauthEnabled: false }),
      ).toThrowError(
        expect.objectContaining({
          category: 'VALIDATION',
          code: 'OAUTH2_NOT_ENABLED_IN_PHASE_3',
          statusCode: 400,
        }),
      );

      // Enabled accepts oauth2_pkce and static auth types, rejects unknown
      for (const validType of ['none', 'api_key', 'bearer', 'basic', 'oauth2_pkce'] as const) {
        expect(() =>
          assertSupportedExternalAuthType(validType, { oauthEnabled: true }),
        ).not.toThrow();
      }
      for (const badType of ['oauth2', 'digest', '', null, 123]) {
        expect(() =>
          assertSupportedExternalAuthType(badType, { oauthEnabled: true }),
        ).toThrowError(
          expect.objectContaining({
            category: 'VALIDATION',
            code: 'UNSUPPORTED_AUTH_TYPE',
            statusCode: 400,
            details: expect.objectContaining({ requestSent: false, oauthEnabled: true }),
          }),
        );
      }
    });

    it('toPublicExternalAuthSummary defaults oauthEnabled to false and attaches oauthMeta only when provided', () => {
      const phase3 = toPublicExternalAuthSummary({
        authType: 'bearer',
        authConfig: { headerName: 'Authorization' },
      });
      expect(phase3.oauthEnabled).toBe(false);
      expect('oauthMeta' in phase3).toBe(false);

      const oauthMeta: ExternalOAuthPublicMeta = {
        issuerKey: '0123456789abcdef',
        issuerVerificationMode: 'rfc9207_iss',
        callbackPath: '/connections/callback',
        redirectUri: 'https://app.example.com/connections/callback',
        authorizeHost: 'idp.example.com',
        tokenHost: 'idp.example.com',
        resourceHost: 'api.example.com',
        expectedIssuer: 'https://idp.example.com',
        tokenEndpointAuthMethod: 'client_secret_post',
        rotatingRefreshTokens: true,
        requiresClientSecret: true,
      };
      const phase4 = toPublicExternalAuthSummary({
        authType: 'oauth2_pkce',
        authConfig: {
          clientId: 'pub-client',
          clientSecret: 'never-leak-this',
        },
        oauthEnabled: true,
        oauthMeta,
      });
      expect(phase4.oauthEnabled).toBe(true);
      expect(phase4.oauthMeta).toEqual(oauthMeta);
      expect(JSON.stringify(phase4)).not.toContain('never-leak-this');
    });

    it('validateExternalOAuth2AuthConfig normalizes valid config, defaults optional fields, and preserves expectedIssuer verbatim', () => {
      const normalized = validateExternalOAuth2AuthConfig(
        {
          authorizationUrl: '  https://idp.example.com/oauth/authorize?audience=crm  ',
          tokenUrl: 'https://idp.example.com/oauth/token',
          revokeUrl: 'https://idp.example.com/oauth/revoke',
          clientId: '  client-123  ',
          scopes: ['read:items', 'write:items', 'read:items'],
          issuerVerificationMode: 'dedicated_redirect_uri',
          expectedIssuer: 'https://idp.example.com',
          tokenEndpointAuthMethod: 'client_secret_basic',
          rotatingRefreshTokens: false,
        },
        LIVE_POLICY,
      );

      expect(normalized).toEqual({
        authorizationUrl: 'https://idp.example.com/oauth/authorize?audience=crm',
        tokenUrl: 'https://idp.example.com/oauth/token',
        revokeUrl: 'https://idp.example.com/oauth/revoke',
        clientId: 'client-123',
        scopes: ['read:items', 'write:items'],
        issuerVerificationMode: 'dedicated_redirect_uri',
        expectedIssuer: 'https://idp.example.com',
        tokenEndpointAuthMethod: 'client_secret_basic',
        rotatingRefreshTokens: false,
      });

      // Trailing slash in expectedIssuer preserved verbatim; optional defaults applied
      const withDefaults = validateExternalOAuth2AuthConfig(
        {
          authorizationUrl: 'https://idp.example.com/authorize',
          tokenUrl: 'https://idp.example.com/token',
          revokeUrl: '',
          clientId: 'pub-1',
          expectedIssuer: 'https://idp.example.com/',
        },
        LIVE_POLICY,
      );
      expect(withDefaults).toEqual({
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'pub-1',
        scopes: [],
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: 'https://idp.example.com/',
        tokenEndpointAuthMethod: 'client_secret_post',
        rotatingRefreshTokens: true,
      });
      expect('revokeUrl' in withDefaults).toBe(false);
    });

    it('validateExternalOAuth2AuthConfig rejects secrets, unsafe prototype keys, query/fragment violations, and SSRF under live policy while allowing sandbox loopback', () => {
      const base = {
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        scopes: ['read'],
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: 'https://idp.example.com',
        tokenEndpointAuthMethod: 'client_secret_post',
        rotatingRefreshTokens: true,
      };

      // Secret keys inside authConfig -> CONNECTOR_AUTH_SECRET_FORBIDDEN
      for (const secretPatch of [
        { clientSecret: 'cs-1' },
        { client_secret: 'cs-2' },
        { accessToken: 'at-1' },
        { refreshToken: 'rt-1' },
        { nested: { password: 'pw-1' } },
      ]) {
        expect(() =>
          validateExternalOAuth2AuthConfig({ ...base, ...secretPatch }, LIVE_POLICY),
        ).toThrowError(
          expect.objectContaining({
            category: 'VALIDATION',
            code: 'CONNECTOR_AUTH_SECRET_FORBIDDEN',
            statusCode: 400,
            details: expect.objectContaining({ requestSent: false }),
          }),
        );
      }

      // Unsafe prototype key
      const polluted = JSON.parse(
        JSON.stringify(base).replace('{', '{"__proto__":{"polluted":true},'),
      );
      expect(() => validateExternalOAuth2AuthConfig(polluted, LIVE_POLICY)).toThrowError(
        expect.objectContaining({ category: 'VALIDATION', code: 'INVALID_OAUTH_CONFIG', statusCode: 400 }),
      );

      // Query params forbidden on tokenUrl & revokeUrl; secret query params forbidden on authorizationUrl
      expect(() =>
        validateExternalOAuth2AuthConfig(
          { ...base, tokenUrl: 'https://idp.example.com/token?foo=bar' },
          LIVE_POLICY,
        ),
      ).toThrowError(
        expect.objectContaining({ category: 'VALIDATION', code: 'CONNECTOR_URL_SECRET_FORBIDDEN', statusCode: 400 }),
      );
      expect(() =>
        validateExternalOAuth2AuthConfig(
          { ...base, revokeUrl: 'https://idp.example.com/revoke?x=1' },
          LIVE_POLICY,
        ),
      ).toThrowError(
        expect.objectContaining({ category: 'VALIDATION', code: 'CONNECTOR_URL_SECRET_FORBIDDEN', statusCode: 400 }),
      );
      expect(() =>
        validateExternalOAuth2AuthConfig(
          { ...base, authorizationUrl: 'https://idp.example.com/authorize?client_secret=leaked' },
          LIVE_POLICY,
        ),
      ).toThrowError(
        expect.objectContaining({ category: 'VALIDATION', code: 'CONNECTOR_URL_SECRET_FORBIDDEN', statusCode: 400 }),
      );

      // expectedIssuer rejects query, fragment, userinfo
      for (const badIssuer of [
        'https://idp.example.com?foo=1',
        'https://idp.example.com#frag',
        'https://user:pass@idp.example.com',
        'not-a-url',
      ]) {
        expect(() =>
          validateExternalOAuth2AuthConfig({ ...base, expectedIssuer: badIssuer }, LIVE_POLICY),
        ).toThrowError(StepError);
      }

      // Invalid scopes (non-array, whitespace inside token, >50)
      expect(() =>
        validateExternalOAuth2AuthConfig({ ...base, scopes: 'read write' }, LIVE_POLICY),
      ).toThrowError(expect.objectContaining({ code: 'INVALID_OAUTH_CONFIG' }));
      expect(() =>
        validateExternalOAuth2AuthConfig({ ...base, scopes: ['read write'] }, LIVE_POLICY),
      ).toThrowError(expect.objectContaining({ code: 'INVALID_OAUTH_CONFIG' }));
      expect(() =>
        validateExternalOAuth2AuthConfig(
          { ...base, scopes: Array.from({ length: 51 }, (_, i) => `s${i}`) },
          LIVE_POLICY,
        ),
      ).toThrowError(expect.objectContaining({ code: 'INVALID_OAUTH_CONFIG' }));

      // Private IP / loopback blocked under live policy
      expect(() =>
        validateExternalOAuth2AuthConfig(
          { ...base, tokenUrl: 'https://169.254.169.254/token' },
          LIVE_POLICY,
        ),
      ).toThrowError(expect.objectContaining({ code: 'EGRESS_BLOCKED' }));
      expect(() =>
        validateExternalOAuth2AuthConfig(
          {
            ...base,
            authorizationUrl: 'http://127.0.0.1:4123/authorize',
            tokenUrl: 'http://127.0.0.1:4123/token',
            expectedIssuer: 'http://127.0.0.1:4123',
          },
          LIVE_POLICY,
        ),
      ).toThrowError(expect.objectContaining({ code: 'EGRESS_BLOCKED' }));

      // Loopback accepted under sandbox loopback policy
      const sandboxCfg = validateExternalOAuth2AuthConfig(
        {
          ...base,
          authorizationUrl: 'http://127.0.0.1:4123/authorize',
          tokenUrl: 'http://127.0.0.1:4123/token',
          expectedIssuer: 'http://127.0.0.1:4123',
        },
        SANDBOX_LOOPBACK_POLICY,
      );
      expect(sandboxCfg.tokenUrl).toBe('http://127.0.0.1:4123/token');
      expect(sandboxCfg.expectedIssuer).toBe('http://127.0.0.1:4123');
    });
  });
});
