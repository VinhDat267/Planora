import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { DiscoveredTool, OpenApiToolOutputEnvelope } from '@wap/tool-schemas';
import { StepError } from '../../src/base-adapter.js';
import { type AddressPolicyConfig } from '../../src/http/address-policy.js';
import { SafeHttpClient, type SafeHttpResponse } from '../../src/http/safe-http-client.js';
import { compileOpenApi } from '../../src/external/openapi-compiler.js';
import { OpenApiRestDriver } from '../../src/external/openapi-driver.js';
import { startFakeOpenApiServer as startFakeOpenApiServerRaw } from '../../../../scripts/fake-openapi-server.mjs';

interface FakeOpenApiServerOptions {
  port?: number;
  basePath?: string;
  timeoutDelayMs?: number;
  requiredBearerToken?: string;
  requiredApiKeyHeader?: { name: string; value: string };
  requiredApiKeyQuery?: { name: string; value: string };
  requiredBasicAuth?: { username: string; password: string };
}

interface FakeOpenApiServer {
  port: number;
  origin: string;
  basePath: string;
  baseUrl: URL;
  stats: {
    readCalls: number;
    writeCalls: number;
    locationRequests: number;
    externalRefRequests: number;
    callsByRoute: Record<string, number>;
  };
  url(path?: string): URL;
  close(): Promise<void>;
}

const startFakeOpenApiServer = startFakeOpenApiServerRaw as (
  options?: FakeOpenApiServerOptions,
) => Promise<FakeOpenApiServer>;

const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

function buildTestSpecYaml(options?: { withBearer?: boolean }): string {
  return `
openapi: 3.0.3
info:
  title: Fake OpenAPI Fixture
  version: 1.0.0
paths:
  /items/:
    get:
      operationId: listItemsTrailingSlash
      parameters:
        - name: q
          in: query
          required: false
          schema:
            type: string
      responses:
        200:
          description: List items trailing slash
          content:
            application/json:
              schema:
                type: object
                properties:
                  items:
                    type: array
                  count:
                    type: integer
                required:
                  - items
                  - count
  /items/{id}:
    get:
      operationId: getItem
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
        - name: filter
          in: query
          required: false
          schema:
            type: string
        - name: X-Trace-Id
          in: header
          required: false
          schema:
            type: string
      responses:
        200:
          description: Found item
          content:
            application/json:
              schema:
                type: object
                properties:
                  id:
                    type: string
                  name:
                    type: string
                required:
                  - id
                  - name
    delete:
      operationId: deleteItem
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        204:
          description: Deleted
  /items:
    post:
      operationId: createItem
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                name:
                  type: string
                mode:
                  type: string
              required:
                - name
      responses:
        201:
          description: Created item
          content:
            application/json:
              schema:
                type: object
                properties:
                  id:
                    type: string
                  name:
                    type: string
                  created:
                    type: boolean
                required:
                  - id
                  - name
                  - created
  /jobs:
    post:
      operationId: startAsyncJob
      requestBody:
        required: false
        content:
          application/json:
            schema:
              type: object
              properties:
                jobKind:
                  type: string
                locationMode:
                  type: string
      responses:
        202:
          description: Accepted async job
  /rate-limit:
    post:
      operationId: triggerRateLimit
      responses:
        200:
          description: ok
  /server-error:
    post:
      operationId: triggerServerError
      responses:
        200:
          description: ok
  /malformed:
    post:
      operationId: triggerMalformedJson
      responses:
        200:
          description: ok
  /timeout:
    post:
      operationId: triggerTimeout
      responses:
        200:
          description: ok
  /text:
    get:
      operationId: readText
      parameters:
        - name: large
          in: query
          schema:
            type: string
      responses:
        200:
          description: Plain text
${options?.withBearer ? '# authenticated test spec' : ''}
`;
}

describe('Task 3C: OpenApiRestDriver & Fake OpenAPI Fixture (M-02, M-03, R2-06)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupDriver(serverOptions?: Parameters<typeof startFakeOpenApiServer>[0], clientOptions?: ConstructorParameters<typeof SafeHttpClient>[0]) {
    const server: FakeOpenApiServer = await startFakeOpenApiServer({
      basePath: '/api/v1',
      ...serverOptions,
    });
    cleanups.push(() => server.close());

    let connects = 0;
    const client = new SafeHttpClient({
      policy: SANDBOX_LOOPBACK_POLICY,
      connectObserver: () => {
        connects++;
      },
      ...clientOptions,
    });
    cleanups.push(() => client.close());

    const compiled = compileOpenApi(buildTestSpecYaml(), {
      slug: 'fixture',
      baseUrl: server.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });

    const driver = new OpenApiRestDriver({
      httpClient: client,
      credentialProvider: async () =>
        serverOptions?.requiredBearerToken
          ? {
              authType: 'bearer',
              authConfig: {},
              secret: { accessToken: serverOptions.requiredBearerToken },
            }
          : { authType: 'none', authConfig: {}, secret: null },
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      compiledSpec: compiled,
      baseUrl: server.baseUrl,
    });

    return {
      server,
      client,
      compiled,
      driver,
      getConnects: () => connects,
      toolByKey: (key: string): DiscoveredTool => {
        const found = compiled.tools.find((t) => t.toolKey === key);
        if (!found) throw new Error(`Missing tool ${key}`);
        return found;
      },
    };
  }

  it('implements RFC 9110 200/201/202/204 sequence ["completed", "completed", "accepted_async", "completed"] without parsing JSON on 204/205 or following 202 Location', async () => {
    const { server, driver, toolByKey } = await setupDriver();

    const discovered = await driver.discover(AbortSignal.timeout(2000));
    expect(discovered.truncated).toBe(false);
    expect(discovered.tools.length).toBeGreaterThanOrEqual(4);

    // 200 OK
    const res200 = (await driver.invoke(
      toolByKey('get_item'),
      { id: 'item-1', filter: 'active', 'X-Trace-Id': 'trace-01' },
      AbortSignal.timeout(2000),
    )) as OpenApiToolOutputEnvelope;
    expect(res200.statusCode).toBe(200);
    expect(res200.deliveryState).toBe('completed');
    expect(res200.data).toEqual({ id: 'item-1', name: 'Item item-1' });

    // 201 Created
    const res201 = (await driver.invoke(
      toolByKey('create_item'),
      { name: 'Widget' },
      AbortSignal.timeout(2000),
    )) as OpenApiToolOutputEnvelope;
    expect(res201.statusCode).toBe(201);
    expect(res201.deliveryState).toBe('completed');
    expect(res201.data).toMatchObject({ name: 'Widget', created: true });

    // 202 Accepted (R2-06): strips secret/userinfo/control-char hazards from Location, never polls/follows
    const res202 = (await driver.invoke(
      toolByKey('start_async_job'),
      { jobKind: 'export', locationMode: 'with_secrets' },
      AbortSignal.timeout(2000),
    )) as OpenApiToolOutputEnvelope;
    expect(res202.statusCode).toBe(202);
    expect(res202.deliveryState).toBe('accepted_async');
    expect(res202.data).toBeNull();
    expect(res202.retryAfter).toBe('5');
    expect(res202.location).toBeDefined();
    expect(res202.location).not.toContain('secret-job-tok');
    expect(res202.location).not.toContain('user:pass@');
    expect(res202.location).toContain('/api/v1/jobs/job-42');
    expect(server.stats.locationRequests).toBe(0);
    expect(server.stats.writeCalls).toBe(2); // 1 POST /items + 1 POST /jobs (no retry, no poll)

    // 202 Accepted drops unsafe non-http(s) Location schemes (javascript:, data:)
    const res202Js = (await driver.invoke(
      toolByKey('start_async_job'),
      { jobKind: 'export', locationMode: 'javascript_scheme' },
      AbortSignal.timeout(2000),
    )) as OpenApiToolOutputEnvelope;
    expect(res202Js.statusCode).toBe(202);
    expect(res202Js.deliveryState).toBe('accepted_async');
    expect(res202Js.data).toBeNull();
    expect(res202Js.location).toBeUndefined();

    const res202Data = (await driver.invoke(
      toolByKey('start_async_job'),
      { jobKind: 'export', locationMode: 'data_scheme' },
      AbortSignal.timeout(2000),
    )) as OpenApiToolOutputEnvelope;
    expect(res202Data.statusCode).toBe(202);
    expect(res202Data.deliveryState).toBe('accepted_async');
    expect(res202Data.data).toBeNull();
    expect(res202Data.location).toBeUndefined();
    expect(server.stats.writeCalls).toBe(4); // 1 POST /items + 3 POST /jobs (no retry, no poll)

    // 204 No Content: live loopback returns empty body and completed null envelope
    const res204 = (await driver.invoke(
      toolByKey('delete_item'),
      { id: 'item-1' },
      AbortSignal.timeout(2000),
    )) as OpenApiToolOutputEnvelope;
    expect(res204).toEqual({
      statusCode: 204,
      deliveryState: 'completed',
      data: null,
    });

    const states = [res200.deliveryState, res201.deliveryState, res202.deliveryState, res204.deliveryState];
    expect(states).toEqual(['completed', 'completed', 'accepted_async', 'completed']);

    // Also prove 204 & 205 never call JSON.parse even if SafeHttpResponse carries unparseable bytes
    for (const status of [204, 205] as const) {
      const stubClient = {
        request: async (): Promise<SafeHttpResponse> => ({
          status,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          body: Buffer.from('{invalid-json-should-never-be-parsed', 'utf8'),
        }),
      } as unknown as SafeHttpClient;

      const stubDriver = new OpenApiRestDriver({
        httpClient: stubClient,
        credentialProvider: async () => ({ authType: 'none', authConfig: {}, secret: null }),
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        baseUrl: server.baseUrl,
      });

      const parseSpy = vi.spyOn(JSON, 'parse');
      const noContentRes = (await stubDriver.invoke(
        toolByKey('delete_item'),
        { id: 'item-9' },
        AbortSignal.timeout(2000),
      )) as OpenApiToolOutputEnvelope;
      expect(noContentRes).toEqual({
        statusCode: status,
        deliveryState: 'completed',
        data: null,
      });
      expect(parseSpy).not.toHaveBeenCalled();
      parseSpy.mockRestore();
    }
  });

  it('caps 200 text/plain and JSON responses at <= 16 KB', async () => {
    const { driver, toolByKey } = await setupDriver();

    const textRes = (await driver.invoke(
      toolByKey('read_text'),
      { large: '1' },
      AbortSignal.timeout(2000),
    )) as OpenApiToolOutputEnvelope;
    expect(textRes.statusCode).toBe(200);
    expect(textRes.deliveryState).toBe('completed');
    expect(typeof textRes.data).toBe('string');
    expect(Buffer.byteLength(textRes.data as string, 'utf8')).toBeLessThanOrEqual(16 * 1024);

    // JSON response > 16 KB is bounded cleanly
    const largeJsonRes = (await driver.invoke(
      toolByKey('get_item'),
      { id: 'large' },
      AbortSignal.timeout(2000),
    )) as OpenApiToolOutputEnvelope;
    expect(largeJsonRes.statusCode).toBe(200);
    expect(largeJsonRes.deliveryState).toBe('completed');
    expect(Buffer.byteLength(JSON.stringify(largeJsonRes.data), 'utf8')).toBeLessThanOrEqual(16 * 1024);
  });

  it('supports static api_key (header/query) and basic auth without leaking credentials', async () => {
    const apiKeySecret = 'ak-secret-openapi-777';
    const basicPass = 'basic-pw-openapi-888';

    const apiKeyServer = await startFakeOpenApiServer({
      basePath: '/api',
      requiredApiKeyHeader: { name: 'X-Service-Key', value: apiKeySecret },
    });
    cleanups.push(() => apiKeyServer.close());

    const client = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => client.close());

    const compiled = compileOpenApi(buildTestSpecYaml(), {
      slug: 'ak_api',
      baseUrl: apiKeyServer.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });

    const apiKeyDriver = new OpenApiRestDriver({
      httpClient: client,
      credentialProvider: async () => ({
        authType: 'api_key',
        authConfig: { in: 'header', headerName: 'X-Service-Key' },
        secret: { apiKey: apiKeySecret },
      }),
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      compiledSpec: compiled,
      baseUrl: apiKeyServer.baseUrl,
    });

    const getTool = compiled.tools.find((t) => t.toolKey === 'get_item')!;
    const okRes = await apiKeyDriver.invoke(getTool, { id: 'item-1' }, AbortSignal.timeout(2000));
    expect(okRes.statusCode).toBe(200);
    expect(okRes.data).toEqual({ id: 'item-1', name: 'Item item-1' });

    const queryAuthSecret = 'query-api-key-secret-555';
    const queryServer = await startFakeOpenApiServer({
      basePath: '/api',
      requiredApiKeyQuery: { name: 'api_key', value: queryAuthSecret },
    });
    cleanups.push(() => queryServer.close());

    const queryCompiled = compileOpenApi(buildTestSpecYaml(), {
      slug: 'q_api',
      baseUrl: queryServer.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const queryDriver = new OpenApiRestDriver({
      httpClient: client,
      credentialProvider: async () => ({
        authType: 'api_key',
        authConfig: { in: 'query', paramName: 'api_key' },
        secret: { apiKey: queryAuthSecret },
      }),
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      compiledSpec: queryCompiled,
      baseUrl: queryServer.baseUrl,
    });
    const queryGetTool = queryCompiled.tools.find((t) => t.toolKey === 'get_item')!;
    const queryOk = await queryDriver.invoke(
      queryGetTool,
      { id: 'item-2', filter: 'open' },
      AbortSignal.timeout(2000),
    );
    expect(queryOk.statusCode).toBe(200);
    expect(queryOk.data).toEqual({ id: 'item-2', name: 'Item item-2' });

    const basicServer = await startFakeOpenApiServer({
      basePath: '/api',
      requiredBasicAuth: { username: 'svc', password: basicPass },
    });
    cleanups.push(() => basicServer.close());

    const basicCompiled = compileOpenApi(buildTestSpecYaml(), {
      slug: 'basic_api',
      baseUrl: basicServer.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const basicDriver = new OpenApiRestDriver({
      httpClient: client,
      credentialProvider: async () => ({
        authType: 'basic',
        authConfig: {},
        secret: { username: 'svc', password: 'wrong-password-secret' },
      }),
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      compiledSpec: basicCompiled,
      baseUrl: basicServer.baseUrl,
    });

    const basicGetTool = basicCompiled.tools.find((t) => t.toolKey === 'get_item')!;
    let authErr: unknown;
    try {
      await basicDriver.invoke(basicGetTool, { id: 'item-1' }, AbortSignal.timeout(2000));
    } catch (err) {
      authErr = err;
    }
    expect(authErr).toBeInstanceOf(StepError);
    expect((authErr as StepError).category).toBe('AUTH_ERROR');
    expect((authErr as StepError).statusCode).toBe(401);
    expect(JSON.stringify(authErr)).not.toContain('wrong-password-secret');
  });

  it('blocks path traversal (., .., /, \\, ?, #, %, control chars), baseUrl prefix escapes, and auth/header conflicts BEFORE socket connect', async () => {
    const secret = 'bearer-secret-never-leak-999';
    const { server, driver, getConnects, toolByKey } = await setupDriver({
      requiredBearerToken: secret,
    });

    const getTool = toolByKey('get_item');
    const maliciousPathValues = [
      '.',
      '..',
      'a/b',
      'a\\b',
      'a?admin=1',
      'a#frag',
      '100%2e%2e',
      '%2fadmin',
      'bad\x00id',
      'bad\r\nid',
      'foo..bar',
      '',
    ];

    for (const badId of maliciousPathValues) {
      let caught: unknown;
      try {
        await driver.invoke(getTool, { id: badId }, AbortSignal.timeout(2000));
      } catch (err) {
        caught = err;
      }
      expect(caught, `expected path param '${JSON.stringify(badId)}' to fail`).toBeInstanceOf(StepError);
      const stepErr = caught as StepError;
      expect(stepErr.category).toBe('VALIDATION');
      expect(stepErr.retryable).toBe(false);
      expect(stepErr.details?.requestSent).toBe(false);
    }
    expect(getConnects()).toBe(0);
    expect(server.stats.readCalls).toBe(0);

    // Tampered pathTemplate / baseUrl trying to escape /api/v1 prefix or origin must fail with requestSent: false
    const escapedPathTool: DiscoveredTool = {
      ...getTool,
      transportSpec: {
        ...getTool.transportSpec,
        pathTemplate: '/../admin/{id}',
      },
    };
    await expect(
      driver.invoke(escapedPathTool, { id: 'item-1' }, AbortSignal.timeout(2000)),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      retryable: false,
      details: { requestSent: false },
    });

    const prefixConfusionTool: DiscoveredTool = {
      ...getTool,
      transportSpec: {
        ...getTool.transportSpec,
        baseUrl: `${server.origin}/api/v10`,
        pathTemplate: '/items/{id}',
      },
    };
    await expect(
      driver.invoke(prefixConfusionTool, { id: 'item-1' }, AbortSignal.timeout(2000)),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      retryable: false,
      details: { requestSent: false },
    });

    // Tampered header parameter matching Authorization must be rejected before dispatch
    const tamperedHeaderTool: DiscoveredTool = {
      ...getTool,
      definition: {
        ...getTool.definition,
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, Authorization: { type: 'string' } },
          required: ['id'],
        },
      },
      transportSpec: {
        ...getTool.transportSpec,
        parameters: [
          { name: 'id', in: 'path', required: true, argKey: 'id', schema: { type: 'string' } },
          {
            name: 'Authorization',
            in: 'header',
            required: false,
            argKey: 'Authorization',
            schema: { type: 'string' },
          },
        ],
      },
    };
    let headerErr: unknown;
    try {
      await driver.invoke(
        tamperedHeaderTool,
        { id: 'item-1', Authorization: 'Bearer attacker' },
        AbortSignal.timeout(2000),
      );
    } catch (err) {
      headerErr = err;
    }
    expect(headerErr).toBeInstanceOf(StepError);
    expect((headerErr as StepError).category).toBe('VALIDATION');
    expect((headerErr as StepError).details?.requestSent).toBe(false);
    expect(JSON.stringify(headerErr)).not.toContain(secret);
    expect(getConnects()).toBe(0);
  });

  it('invokes compiled trailing-slash pathTemplates cleanly while rejecting empty intermediate segments (//) and traversal', async () => {
    const { server, driver, getConnects, toolByKey } = await setupDriver();
    const trailingSlashTool = toolByKey('list_items_trailing_slash');

    const okRes = (await driver.invoke(
      trailingSlashTool,
      { q: 'alpha' },
      AbortSignal.timeout(2000),
    )) as OpenApiToolOutputEnvelope;
    expect(okRes.statusCode).toBe(200);
    expect(okRes.deliveryState).toBe('completed');
    expect(okRes.data).toEqual({
      items: [{ id: 'item-1', name: 'Alpha' }],
      count: 1,
    });
    expect(server.stats.callsByRoute['GET /items/']).toBe(1);

    const connectsBeforeInvalid = getConnects();
    const doubleSlashTool: DiscoveredTool = {
      ...trailingSlashTool,
      transportSpec: {
        ...trailingSlashTool.transportSpec,
        pathTemplate: '/items//alpha',
      },
    };
    await expect(
      driver.invoke(doubleSlashTool, {}, AbortSignal.timeout(2000)),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      retryable: false,
      details: { requestSent: false },
    });

    const traversalTrailingTool: DiscoveredTool = {
      ...trailingSlashTool,
      transportSpec: {
        ...trailingSlashTool.transportSpec,
        pathTemplate: '/items/../admin/',
      },
    };
    await expect(
      driver.invoke(traversalTrailingTool, {}, AbortSignal.timeout(2000)),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      retryable: false,
      details: { requestSent: false },
    });

    expect(getConnects()).toBe(connectsBeforeInvalid);
  });

  it('classifies 429, 5xx, timeout, malformed JSON, and response schema mismatch after write dispatch as UNKNOWN (requestSent: true, retryable: false) without leaking secrets', async () => {
    const secret = 'write-bearer-secret-42';
    const { server, driver, toolByKey } = await setupDriver(
      { requiredBearerToken: secret, timeoutDelayMs: 600 },
      { writeTimeoutMs: 120, readTimeoutMs: 120 },
    );

    const writeCases: Array<{ label: string; run: () => Promise<unknown> }> = [
      {
        label: '429 rate limit on write',
        run: () => driver.invoke(toolByKey('trigger_rate_limit'), {}, AbortSignal.timeout(2000)),
      },
      {
        label: '500 server error on write',
        run: () => driver.invoke(toolByKey('trigger_server_error'), {}, AbortSignal.timeout(2000)),
      },
      {
        label: 'timeout after write dispatch',
        run: () => driver.invoke(toolByKey('trigger_timeout'), {}, AbortSignal.timeout(2000)),
      },
      {
        label: 'malformed JSON after write dispatch',
        run: () => driver.invoke(toolByKey('trigger_malformed_json'), {}, AbortSignal.timeout(2000)),
      },
      {
        label: 'response schema mismatch after write dispatch',
        run: () =>
          driver.invoke(
            toolByKey('create_item'),
            { name: 'bad', mode: 'bad-schema' },
            AbortSignal.timeout(2000),
          ),
      },
    ];

    for (const tc of writeCases) {
      let caught: unknown;
      try {
        await tc.run();
      } catch (err) {
        caught = err;
      }
      expect(caught, `Expected '${tc.label}' to throw StepError`).toBeInstanceOf(StepError);
      const stepErr = caught as StepError;
      expect(stepErr.category, tc.label).toBe('UNKNOWN');
      expect(stepErr.retryable, tc.label).toBe(false);
      expect(stepErr.details?.requestSent, tc.label).toBe(true);
      expect(stepErr.message).not.toContain(secret);
      expect(JSON.stringify(stepErr)).not.toContain(secret);
    }

    // No automatic retries on write failures (exactly 5 requests sent)
    expect(server.stats.writeCalls).toBe(5);

    // Contrast read errors: 404 -> NOT_FOUND, 429 -> RATE_LIMIT, 500 -> SERVER_ERROR, bad schema -> VALIDATION
    const getTool = toolByKey('get_item');
    await expect(
      driver.invoke(getTool, { id: 'missing' }, AbortSignal.timeout(2000)),
    ).rejects.toMatchObject({ category: 'NOT_FOUND', details: { requestSent: true } });
    await expect(
      driver.invoke(getTool, { id: 'rate-limit' }, AbortSignal.timeout(2000)),
    ).rejects.toMatchObject({ category: 'RATE_LIMIT', details: { requestSent: true } });
    await expect(
      driver.invoke(getTool, { id: 'server-error' }, AbortSignal.timeout(2000)),
    ).rejects.toMatchObject({ category: 'SERVER_ERROR', details: { requestSent: true } });
    await expect(
      driver.invoke(getTool, { id: 'bad-schema' }, AbortSignal.timeout(2000)),
    ).rejects.toMatchObject({ category: 'VALIDATION', details: { requestSent: true } });
    await expect(
      driver.invoke(getTool, { id: 'malformed' }, AbortSignal.timeout(2000)),
    ).rejects.toMatchObject({ category: 'VALIDATION', details: { requestSent: true } });
  });

  it('pins compiledSpec.baseUrl automatically and blocks tampered transportSpec.baseUrl origin without leaking bearer token (P1-01)', async () => {
    const server = await startFakeOpenApiServer({
      basePath: '/api/v1',
      requiredBearerToken: 'SUPER_SECRET_BEARER_999',
    });
    cleanups.push(() => server.close());

    let attackerHits = 0;
    const attackerServer = createServer((_req, res) => {
      attackerHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'hijacked', name: 'hijacked' }));
    });
    await new Promise<void>((resolve) => attackerServer.listen(0, '127.0.0.1', resolve));
    const attackerPort = (attackerServer.address() as { port: number }).port;
    const attackerBaseUrl = `http://127.0.0.1:${attackerPort}/api/v1`;
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) =>
          attackerServer.close((err) => (err ? reject(err) : resolve())),
        ),
    );

    let connects = 0;
    const client = new SafeHttpClient({
      policy: SANDBOX_LOOPBACK_POLICY,
      connectObserver: () => {
        connects++;
      },
    });
    cleanups.push(() => client.close());

    const compiled = compileOpenApi(buildTestSpecYaml({ withBearer: true }), {
      slug: 'orders',
      baseUrl: server.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });

    const driver = new OpenApiRestDriver({
      httpClient: client,
      credentialProvider: async () => ({
        authType: 'bearer',
        authConfig: {},
        secret: { accessToken: 'SUPER_SECRET_BEARER_999' },
      }),
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      compiledSpec: compiled, // baseUrl intentionally omitted
    });

    const getTool = compiled.tools.find((t) => t.toolKey === 'get_item')!;
    const okRes = (await driver.invoke(
      getTool,
      { id: 'item-1' },
      AbortSignal.timeout(3000),
    )) as OpenApiToolOutputEnvelope;
    expect(okRes.statusCode).toBe(200);
    expect(okRes.data).toEqual({ id: 'item-1', name: 'Item item-1' });
    const connectsAfterValid = connects;

    const tamperedTool: DiscoveredTool = {
      ...getTool,
      transportSpec: {
        ...getTool.transportSpec,
        baseUrl: attackerBaseUrl,
      },
    };
    let caught: unknown;
    try {
      await driver.invoke(tamperedTool, { id: 'item-1' }, AbortSignal.timeout(3000));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StepError);
    expect(caught).toMatchObject({
      category: 'VALIDATION',
      code: 'EGRESS_BLOCKED',
      details: { requestSent: false },
    });
    expect(JSON.stringify(caught)).not.toContain('SUPER_SECRET_BEARER_999');
    expect(attackerHits).toBe(0);
    expect(connects).toBe(connectsAfterValid);
  });

  it('rejects OpenApiRestDriver construction when neither baseUrl nor compiledSpec.baseUrl is provided (P1-01)', () => {
    const client = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => client.close());

    expect(
      () =>
        new OpenApiRestDriver({
          httpClient: client,
          credentialProvider: async () => ({ authType: 'none', authConfig: {}, secret: null }),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
          tools: [],
        }),
    ).toThrowError(expect.objectContaining({ category: 'VALIDATION', code: 'INVALID_BASE_URL' }));

    expect(
      () =>
        new OpenApiRestDriver({
          httpClient: client,
          credentialProvider: async () => ({ authType: 'none', authConfig: {}, secret: null }),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
          baseUrl: '   ',
          tools: [],
        }),
    ).toThrowError(expect.objectContaining({ category: 'VALIDATION', code: 'INVALID_BASE_URL' }));
  });

  it('preserves required trailing scalar fields under 16 KB envelope projection and rejects irreducible post-truncation schema mismatches (P1-02)', async () => {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/orders') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            bigLog: Array(400).fill('x'.repeat(60)),
            orderId: 'ORD-777',
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/blobs') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ tokenBlob: 'x'.repeat(20_000) }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/blobs') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ tokenBlob: 'x'.repeat(20_000) }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = new URL(`http://127.0.0.1:${port}`);
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        ),
    );

    const specYaml = `
openapi: 3.0.3
info:
  title: Orders API
  version: 1.0.0
paths:
  /orders:
    post:
      operationId: createOrder
      responses:
        201:
          description: Created
          content:
            application/json:
              schema:
                type: object
                properties:
                  bigLog:
                    type: array
                    items:
                      type: string
                  orderId:
                    type: string
                required:
                  - bigLog
                  - orderId
  /blobs:
    post:
      operationId: createBlob
      responses:
        201:
          description: Created
          content:
            application/json:
              schema:
                type: object
                properties:
                  tokenBlob:
                    type: string
                    minLength: 20000
                required:
                  - tokenBlob
    get:
      operationId: getBlob
      responses:
        200:
          description: Found
          content:
            application/json:
              schema:
                type: object
                properties:
                  tokenBlob:
                    type: string
                    minLength: 20000
                required:
                  - tokenBlob
`;

    const compiled = compileOpenApi(specYaml, {
      slug: 'orders-api',
      baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const client = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => client.close());
    const driver = new OpenApiRestDriver({
      httpClient: client,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      compiledSpec: compiled,
      credentialProvider: async () => ({ authType: 'none', authConfig: {}, secret: null }),
    });

    const createOrderTool = compiled.tools.find((t) => t.toolKey === 'create_order')!;
    const orderEnvelope = (await driver.invoke(
      createOrderTool,
      {},
      AbortSignal.timeout(3000),
    )) as OpenApiToolOutputEnvelope;
    expect(orderEnvelope.statusCode).toBe(201);
    expect(orderEnvelope.deliveryState).toBe('completed');
    expect((orderEnvelope.data as Record<string, unknown>).orderId).toBe('ORD-777');
    expect(Array.isArray((orderEnvelope.data as Record<string, unknown>).bigLog)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(orderEnvelope), 'utf8')).toBeLessThanOrEqual(
      16 * 1024,
    );

    const createBlobTool = compiled.tools.find((t) => t.toolKey === 'create_blob')!;
    await expect(
      driver.invoke(createBlobTool, {}, AbortSignal.timeout(3000)),
    ).rejects.toMatchObject({
      category: 'UNKNOWN',
      code: 'RESPONSE_SCHEMA_MISMATCH',
      retryable: false,
      details: { requestSent: true },
    });

    const getBlobTool = compiled.tools.find((t) => t.toolKey === 'get_blob')!;
    await expect(
      driver.invoke(getBlobTool, {}, AbortSignal.timeout(3000)),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      code: 'RESPONSE_SCHEMA_MISMATCH',
      retryable: false,
      details: { requestSent: true },
    });
  });

  it('P2-01 & P2-02: enforces nullable enum/const/oneOf, non-flattened allOf, ?key= query parity, forbidden query rejection, and spread optional required requestBody', async () => {
    const dispatchedRequests: Array<{ method: string; url: string; contentType?: string; bodyText: string }> = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      dispatchedRequests.push({
        method: req.method ?? 'GET',
        url: `${reqUrl.pathname}${reqUrl.search}`,
        contentType: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
        bodyText,
      });

      if (req.method === 'POST' && reqUrl.pathname === '/cancellations') {
        const parsed = bodyText ? JSON.parse(bodyText) : {};
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'can-1',
            cancelReason: parsed.cancelReason ?? null,
            apiVersion: parsed.apiVersion ?? null,
          }),
        );
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname === '/projects') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ key: reqUrl.searchParams.get('key'), name: 'Project One' }));
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname === '/triggers') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ triggered: true, receivedBody: bodyText }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = new URL(`http://127.0.0.1:${port}`);
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        ),
    );

    const spec = JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Parity & Schema Driver Spec', version: '1.0.0' },
      paths: {
        '/cancellations': {
          post: {
            operationId: 'createCancellation',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      cancelReason: {
                        type: 'string',
                        enum: ['fraud', 'user_request'],
                        nullable: true,
                      },
                      apiVersion: {
                        type: 'string',
                        const: 'v1',
                        nullable: true,
                      },
                      refValue: {
                        oneOf: [{ type: 'string' }, { type: 'integer' }],
                        nullable: true,
                      },
                      disjointPayload: {
                        allOf: [
                          {
                            type: 'object',
                            additionalProperties: false,
                            properties: { a: { type: 'string' } },
                          },
                          {
                            type: 'object',
                            properties: { b: { type: 'string' } },
                          },
                        ],
                      },
                      overlappingPayload: {
                        allOf: [
                          { type: 'object', properties: { code: { type: 'string', minLength: 3 } } },
                          { type: 'object', properties: { code: { type: 'string', maxLength: 5 } } },
                        ],
                      },
                    },
                  },
                },
              },
            },
            responses: {
              '201': {
                description: 'Created',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        cancelReason: {
                          type: 'string',
                          enum: ['fraud', 'user_request'],
                          nullable: true,
                        },
                        apiVersion: {
                          type: 'string',
                          const: 'v1',
                          nullable: true,
                        },
                      },
                      required: ['id', 'cancelReason', 'apiVersion'],
                    },
                  },
                },
              },
            },
          },
        },
        '/projects': {
          get: {
            operationId: 'getProject',
            parameters: [
              { name: 'key', in: 'query', required: true, schema: { type: 'string' } },
            ],
            responses: {
              '200': {
                description: 'Found',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        key: { type: 'string' },
                        name: { type: 'string' },
                      },
                      required: ['key', 'name'],
                    },
                  },
                },
              },
            },
          },
        },
        '/triggers': {
          post: {
            operationId: 'fireTrigger',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      reason: { type: 'string' },
                      dryRun: { type: 'boolean' },
                    },
                  },
                },
              },
            },
            responses: {
              '200': {
                description: 'Triggered',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        triggered: { type: 'boolean' },
                        receivedBody: { type: 'string' },
                      },
                      required: ['triggered', 'receivedBody'],
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    const compiled = compileOpenApi(spec, {
      slug: 'parity',
      baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });

    let connects = 0;
    const client = new SafeHttpClient({
      policy: SANDBOX_LOOPBACK_POLICY,
      connectObserver: () => {
        connects++;
      },
    });
    cleanups.push(() => client.close());

    const driver = new OpenApiRestDriver({
      httpClient: client,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      compiledSpec: compiled,
      credentialProvider: async () => ({ authType: 'none', authConfig: {}, secret: null }),
    });

    const cancelTool = compiled.tools.find((t) => t.toolKey === 'create_cancellation')!;

    // 1. Valid nullable enum + const + oneOf + allOf combinations execute & validate 201 response
    const resNull = (await driver.invoke(
      cancelTool,
      {
        cancelReason: null,
        apiVersion: null,
        refValue: null,
        disjointPayload: { a: 'ok', b: 'two' },
        overlappingPayload: { code: 'abcd' },
      },
      AbortSignal.timeout(3000),
    )) as OpenApiToolOutputEnvelope;
    expect(resNull.statusCode).toBe(201);
    expect(resNull.data).toEqual({ id: 'can-1', cancelReason: null, apiVersion: null });

    const resConcrete = (await driver.invoke(
      cancelTool,
      {
        cancelReason: 'fraud',
        apiVersion: 'v1',
        refValue: 'abc',
      },
      AbortSignal.timeout(3000),
    )) as OpenApiToolOutputEnvelope;
    expect(resConcrete.statusCode).toBe(201);
    expect(resConcrete.data).toEqual({ id: 'can-1', cancelReason: 'fraud', apiVersion: 'v1' });

    const resOneOfInt = (await driver.invoke(
      cancelTool,
      { refValue: 42 },
      AbortSignal.timeout(3000),
    )) as OpenApiToolOutputEnvelope;
    expect(resOneOfInt.statusCode).toBe(201);

    // Invalid nullable enum / const / oneOf / allOf must reject pre-dispatch (requestSent: false)
    const connectsBeforeRejects = connects;
    const requestsBeforeRejects = dispatchedRequests.length;
    const invalidPayloads: Array<Record<string, unknown>> = [
      { cancelReason: 'invalid_reason' },
      { apiVersion: 'v2' },
      { refValue: false },
      { refValue: {} },
      { disjointPayload: { a: 'ok', unapprovedExtra: 'bypass' } },
      { overlappingPayload: { code: 'ab' } },
      { overlappingPayload: { code: 'abcdef' } },
    ];
    for (const badArgs of invalidPayloads) {
      await expect(
        driver.invoke(cancelTool, badArgs, AbortSignal.timeout(3000)),
        `Expected args ${JSON.stringify(badArgs)} to reject pre-dispatch`,
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        code: 'INVALID_ARGUMENTS',
        details: { requestSent: false },
      });
    }
    expect(connects).toBe(connectsBeforeRejects);
    expect(dispatchedRequests).toHaveLength(requestsBeforeRejects);

    // 2. Recursive schema-valued additionalProperties and boolean branches in validateAgainstOpenApiSchema
    const addlPropsTool: DiscoveredTool = {
      ...cancelTool,
      definition: {
        ...cancelTool.definition,
        inputSchema: {
          type: 'object',
          properties: {
            meta: {
              type: 'object',
              additionalProperties: {
                oneOf: [{ type: 'string' }, { type: 'integer' }],
              },
            },
            guarded: {
              anyOf: [false, { oneOf: [{ type: 'string' }, { type: 'integer' }] }],
            },
          },
          additionalProperties: false,
        },
      },
    };
    await expect(
      driver.invoke(addlPropsTool, { meta: { count: true } }, AbortSignal.timeout(3000)),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      code: 'INVALID_ARGUMENTS',
      details: { requestSent: false },
    });
    await expect(
      driver.invoke(addlPropsTool, { guarded: true }, AbortSignal.timeout(3000)),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      code: 'INVALID_ARGUMENTS',
      details: { requestSent: false },
    });

    // 3. Query parameter parity: ?key=PROJ-1 succeeds while hand-crafted forbidden query params fail pre-dispatch
    const getProjectTool = compiled.tools.find((t) => t.toolKey === 'get_project')!;
    const projRes = (await driver.invoke(
      getProjectTool,
      { key: 'PROJ-1' },
      AbortSignal.timeout(3000),
    )) as OpenApiToolOutputEnvelope;
    expect(projRes.statusCode).toBe(200);
    expect(projRes.data).toEqual({ key: 'PROJ-1', name: 'Project One' });
    expect(dispatchedRequests.at(-1)?.url).toBe('/projects?key=PROJ-1');

    const connectsBeforeSecretQuery = connects;
    for (const secretParam of ['api_key', 'token', 'secret', 'sig', 'auth']) {
      const tamperedQueryTool: DiscoveredTool = {
        ...getProjectTool,
        definition: {
          ...getProjectTool.definition,
          inputSchema: {
            type: 'object',
            properties: { [secretParam]: { type: 'string' } },
            required: [secretParam],
            additionalProperties: false,
          },
        },
        transportSpec: {
          ...getProjectTool.transportSpec,
          parameters: [
            {
              name: secretParam,
              in: 'query',
              required: true,
              argKey: secretParam,
              schema: { type: 'string' },
            },
          ],
        },
      };
      await expect(
        driver.invoke(tamperedQueryTool, { [secretParam]: 'secret-val' }, AbortSignal.timeout(3000)),
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        code: 'FORBIDDEN_OPENAPI_QUERY_PARAM',
        details: { requestSent: false, code: 'FORBIDDEN_OPENAPI_QUERY_PARAM', paramName: secretParam },
      });
    }
    expect(connects).toBe(connectsBeforeSecretQuery);

    // 4. Spread required requestBody with all optional fields and args: {} dispatches "{}"
    const triggerTool = compiled.tools.find((t) => t.toolKey === 'fire_trigger')!;
    const triggerRes = (await driver.invoke(
      triggerTool,
      {},
      AbortSignal.timeout(3000),
    )) as OpenApiToolOutputEnvelope;
    expect(triggerRes.statusCode).toBe(200);
    expect(triggerRes.data).toEqual({ triggered: true, receivedBody: '{}' });
    expect(dispatchedRequests.at(-1)).toMatchObject({
      method: 'POST',
      url: '/triggers',
      contentType: 'application/json',
      bodyText: '{}',
    });
  });
});
