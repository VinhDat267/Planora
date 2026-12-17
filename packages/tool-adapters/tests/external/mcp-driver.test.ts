import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_EXTERNAL_PROJECTION_BYTES,
  createDiscoveredTool,
  validateSchemaValue,
  type DiscoveredTool,
} from '@wap/tool-schemas';
import {
  GlobalRateLimiter,
  SafeHttpClient,
  StepError,
  type AddressPolicyConfig,
} from '../../src/index.js';
import {
  McpSessionManager,
  computeMcpSessionScopeKey,
  negotiateMcpProtocolVersion,
  normalizeMcpEndpointUrl,
} from '../../src/external/mcp-session.js';
import { McpStreamableHttpDriver } from '../../src/external/mcp-driver.js';
import { startFakeMcpServer } from '../../../../scripts/fake-mcp-server.mjs';

const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

function noneCredProvider() {
  return async () => ({
    authType: 'none' as const,
    authConfig: {},
    secret: null,
  });
}

describe('Task 3B: McpStreamableHttpDriver, McpSessionManager & Bidirectional SSE (P1-02, P2-01, M-01, M-03, R2-07)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('negotiates only 2025-06-18 or 2025-03-26 and rejects unknown versions', () => {
    expect(negotiateMcpProtocolVersion('2025-06-18')).toBe('2025-06-18');
    expect(negotiateMcpProtocolVersion('2025-03-26')).toBe('2025-03-26');
    for (const bad of ['2024-11-05', '2026-01-01', '', null, undefined, 123]) {
      let caught: unknown;
      try {
        negotiateMcpProtocolVersion(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StepError);
      expect((caught as StepError).category).toBe('VALIDATION');
      expect((caught as StepError).code).toBe('UNSUPPORTED_MCP_PROTOCOL_VERSION');
      expect((caught as StepError).details?.requestSent).toBe(false);
    }
  });

  it('enforces mandatory handshake order [initialize, notifications/initialized, tools/list] and treats 202 ACK validly', async () => {
    const server = await startFakeMcpServer({
      protocolVersion: '2025-06-18',
      notificationsInitializedStatus: 202,
      expectedAuth: { type: 'bearer', token: 'mcp-secret-token' },
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const sessionManager = new McpSessionManager();
    cleanups.push(() => sessionManager.closeAll());

    const driver = new McpStreamableHttpDriver({
      slug: 'acme-crm',
      endpointUrl: server.url('/mcp?tenant=acme'),
      connectorId: 'conn-1',
      workspaceKey: 'org:ws-1',
      actorUserId: 'user-1',
      credentialId: 'cred-1',
      identityVersion: 1,
      authConfigHash: 'h1',
      authConfigVersion: 1,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: async () => ({
        authType: 'bearer',
        authConfig: {},
        secret: { accessToken: 'mcp-secret-token' },
      }),
      sessionManager,
    });

    const discovered = await driver.discover(AbortSignal.timeout(3000));
    expect(server.methods.slice(0, 3)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
    ]);
    expect(discovered.truncated).toBe(false);
    expect(discovered.tools.length).toBe(3);

    // Every post-initialize request carried MCP-Protocol-Version and Mcp-Session-Id
    const postInit = server.requests.slice(1);
    expect(postInit.length).toBeGreaterThanOrEqual(2);
    for (const req of postInit) {
      expect(req.protocolVersion).toBe('2025-06-18');
      expect(req.sessionId).toBeTruthy();
    }

    // Invoking on the same session reuses it (no second initialize)
    const lookupTool = discovered.tools.find((t) => t.toolKey === 'lookup_contact')!;
    const out = await driver.invoke(lookupTool, { email: 'alice@example.com' }, AbortSignal.timeout(3000));
    expect(out).toEqual({
      contentText: 'Executed lookup_contact',
      structuredContent: { id: 'c_1', email: 'alice@example.com', status: 'active' },
      isError: false,
    });
    expect(server.methods).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/call',
    ]);

    // Fresh invoke without prior discover ALSO runs initialize -> notifications/initialized -> tools/call
    server.resetTracking();
    const freshManager = new McpSessionManager();
    cleanups.push(() => freshManager.closeAll());
    const freshDriver = new McpStreamableHttpDriver({
      slug: 'acme-crm',
      endpointUrl: server.url('/mcp'),
      connectorId: 'conn-1b',
      workspaceKey: 'org:ws-1',
      actorUserId: 'user-1',
      credentialId: 'cred-1',
      authConfigHash: 'h1',
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: async () => ({
        authType: 'bearer',
        authConfig: {},
        secret: { accessToken: 'mcp-secret-token' },
      }),
      sessionManager: freshManager,
    });
    await freshDriver.invoke(lookupTool, { email: 'bob@example.com' }, AbortSignal.timeout(3000));
    expect(server.methods).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
  });

  it('P1-02: handles bidirectional SSE stream by answering server-initiated sampling/createMessage and roots/list with -32601 while stream stays open', async () => {
    const server = await startFakeMcpServer({
      protocolVersion: '2025-06-18',
    });
    cleanups.push(() => server.close());

    server.setFault('create_contact', {
      mode: 'sse',
      progressNotifications: [{ progress: 0.5, total: 1 }],
      serverRequests: [
        {
          id: 'srv-sampling-1',
          method: 'sampling/createMessage',
          params: { messages: [{ role: 'user', content: { type: 'text', text: 'approve?' } }], maxTokens: 32 },
        },
        {
          id: 'srv-roots-2',
          method: 'roots/list',
          params: {},
        },
      ],
      keepOpenAfterResultMs: 4000,
    });

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const sessionManager = new McpSessionManager();
    cleanups.push(() => sessionManager.closeAll());

    const driver = new McpStreamableHttpDriver({
      slug: 'acme-crm',
      endpointUrl: server.url('/mcp'),
      connectorId: 'conn-sse',
      workspaceKey: 'org:ws-sse',
      actorUserId: 'user-sse',
      credentialId: 'none',
      authConfigHash: 'none-hash',
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
      sessionManager,
    });

    const { tools } = await driver.discover(AbortSignal.timeout(3000));
    const createTool = tools.find((t) => t.toolKey === 'create_contact')!;

    const startedAt = Date.now();
    const res = await driver.invoke(
      createTool,
      { email: 'new@example.com', name: 'New' },
      AbortSignal.timeout(2500),
    );
    const elapsedMs = Date.now() - startedAt;

    // Must complete promptly once result event arrives without waiting for keepOpenAfterResultMs (4000ms)
    expect(elapsedMs).toBeLessThan(2000);
    expect(res).toEqual({
      contentText: 'Executed create_contact',
      structuredContent: { id: 'c_1', created: true },
      isError: false,
    });
    expect(server.serverRequestsSent).toHaveLength(2);
    expect(server.receivedJsonRpcResponses).toEqual([
      {
        jsonrpc: '2.0',
        id: 'srv-sampling-1',
        error: { code: -32601, message: 'Method not supported' },
      },
      {
        jsonrpc: '2.0',
        id: 'srv-roots-2',
        error: { code: -32601, message: 'Method not supported' },
      },
    ]);
    expect(server.writeCalls).toBe(1);
  });

  it('P2-01: isolates sessions across all scope fields, authConfigVersion, and same-origin URL paths (even auth=none), and invalidates immediately', async () => {
    const baseScope = {
      workspaceKey: 'org:w1',
      connectorId: 'c1',
      actorUserId: 'u1',
      credentialId: 'cred1',
      identityVersion: 1,
      endpointUrl: 'https://api.example.com/mcp?tenant=a#frag',
      endpointOrigin: 'https://api.example.com',
      authConfigHash: 'hash1',
      authConfigVersion: 1,
    };
    const baseKey = computeMcpSessionScopeKey(baseScope);
    // Changing only fragment preserves normalized scope key, while changing query isolates tenants
    expect(computeMcpSessionScopeKey({ ...baseScope, endpointUrl: 'https://api.example.com/mcp?tenant=a#other' })).toBe(
      baseKey,
    );
    expect(computeMcpSessionScopeKey({ ...baseScope, endpointUrl: 'https://api.example.com/mcp?tenant=b#other' })).not.toBe(
      baseKey,
    );
    // Changing ANY required scope dimension produces a distinct key
    expect(computeMcpSessionScopeKey({ ...baseScope, workspaceKey: 'org:w2' })).not.toBe(baseKey);
    expect(computeMcpSessionScopeKey({ ...baseScope, connectorId: 'c2' })).not.toBe(baseKey);
    expect(computeMcpSessionScopeKey({ ...baseScope, actorUserId: 'u2' })).not.toBe(baseKey);
    expect(computeMcpSessionScopeKey({ ...baseScope, credentialId: 'cred2' })).not.toBe(baseKey);
    expect(computeMcpSessionScopeKey({ ...baseScope, identityVersion: 2 })).not.toBe(baseKey);
    expect(computeMcpSessionScopeKey({ ...baseScope, endpointUrl: 'https://api.example.com/mcp-v2' })).not.toBe(baseKey);
    expect(computeMcpSessionScopeKey({ ...baseScope, endpointOrigin: 'https://other.example.com' })).not.toBe(baseKey);
    expect(computeMcpSessionScopeKey({ ...baseScope, authConfigHash: 'hash2' })).not.toBe(baseKey);
    expect(computeMcpSessionScopeKey({ ...baseScope, authConfigVersion: 2 })).not.toBe(baseKey);

    const server = await startFakeMcpServer({ protocolVersion: '2025-06-18' });
    cleanups.push(() => server.close());
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const sessionManager = new McpSessionManager({ maxEntries: 10, ttlMs: 60_000 });
    cleanups.push(() => sessionManager.closeAll());

    const makeDriver = (overrides: { endpointPath?: string; authConfigVersion?: number; connectorId?: string }) =>
      new McpStreamableHttpDriver({
        slug: 'acme-crm',
        endpointUrl: server.url(overrides.endpointPath ?? '/mcp-a'),
        connectorId: overrides.connectorId ?? 'conn-iso',
        workspaceKey: 'personal:u1',
        actorUserId: 'u1',
        credentialId: 'none',
        identityVersion: 1,
        authConfigHash: 'none-hash',
        authConfigVersion: overrides.authConfigVersion ?? 1,
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        credentialProvider: noneCredProvider(),
        sessionManager,
      });

    const d1 = makeDriver({ endpointPath: '/mcp-a', authConfigVersion: 1 });
    const { tools } = await d1.discover(AbortSignal.timeout(3000));
    const lookupTool = tools.find((t) => t.toolKey === 'lookup_contact')!;
    await d1.invoke(lookupTool, { email: '1@x.com' }, AbortSignal.timeout(3000));
    expect(server.methods.filter((m: string) => m === 'initialize')).toHaveLength(1);

    // Changing authConfigVersion -> new session (2nd initialize)
    const d2 = makeDriver({ endpointPath: '/mcp-a', authConfigVersion: 2 });
    await d2.invoke(lookupTool, { email: '2@x.com' }, AbortSignal.timeout(3000));
    expect(server.methods.filter((m: string) => m === 'initialize')).toHaveLength(2);

    // Changing path on same origin even with authType: 'none' -> new session (3rd initialize)
    const d3 = makeDriver({ endpointPath: '/mcp-b', authConfigVersion: 2 });
    await d3.invoke(lookupTool, { email: '3@x.com' }, AbortSignal.timeout(3000));
    expect(server.methods.filter((m: string) => m === 'initialize')).toHaveLength(3);

    // Different connector stays alive when another connector is invalidated
    const otherDriver = makeDriver({ endpointPath: '/mcp-a', authConfigVersion: 1, connectorId: 'conn-other' });
    await otherDriver.invoke(lookupTool, { email: '4@x.com' }, AbortSignal.timeout(3000));
    expect(server.methods.filter((m: string) => m === 'initialize')).toHaveLength(4);

    // invalidateConnectorSessions('conn-iso') evicts all 3 sessions for conn-iso immediately and fires DELETE
    await sessionManager.invalidateConnectorSessions('conn-iso');
    expect(server.deleteCalls.length).toBe(3);

    // conn-other still reuses its session (no new initialize)
    await otherDriver.invoke(lookupTool, { email: '5@x.com' }, AbortSignal.timeout(3000));
    expect(server.methods.filter((m: string) => m === 'initialize')).toHaveLength(4);

    // conn-iso must re-initialize
    await d1.invoke(lookupTool, { email: '6@x.com' }, AbortSignal.timeout(3000));
    expect(server.methods.filter((m: string) => m === 'initialize')).toHaveLength(5);

    // LRU cap & TTL expiry on McpSessionManager
    const lruManager = new McpSessionManager({ maxEntries: 2, ttlMs: 40 });
    cleanups.push(() => lruManager.closeAll());
    const scopeA = { ...baseScope, connectorId: 'a' };
    const scopeB = { ...baseScope, connectorId: 'b' };
    const scopeC = { ...baseScope, connectorId: 'c' };
    lruManager.set(scopeA, { protocolVersion: '2025-06-18', sessionId: 'sa' });
    lruManager.set(scopeB, { protocolVersion: '2025-06-18', sessionId: 'sb' });
    // Touch A so B becomes least-recently-used
    expect(lruManager.get(scopeA)?.sessionId).toBe('sa');
    lruManager.set(scopeC, { protocolVersion: '2025-06-18', sessionId: 'sc' });
    expect(lruManager.get(scopeB)).toBeNull();
    expect(lruManager.get(scopeA)?.sessionId).toBe('sa');
    expect(lruManager.get(scopeC)?.sessionId).toBe('sc');
    await new Promise((r) => setTimeout(r, 60));
    expect(lruManager.get(scopeA)).toBeNull();
  });

  it('M-01: caps tools/list at 5 pages and 60 tools with truncated=true and marks 100% MCP tools write/high ignoring readOnlyHint', async () => {
    const manyTools = Array.from({ length: 65 }, (_, idx) => ({
      name: `tool_${String(idx).padStart(2, '0')}`,
      title: `Tool ${idx}`,
      description: `Tool ${idx} desc`,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    }));

    // Case 1: > 60 tools (15 per page -> 5 pages requested? stops at 60 on page 4!)
    const server65 = await startFakeMcpServer({
      protocolVersion: '2025-06-18',
      tools: manyTools,
      pageSize: 15,
    });
    cleanups.push(() => server65.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const driver65 = new McpStreamableHttpDriver({
      slug: 'many-tools',
      endpointUrl: server65.url('/mcp'),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
    });
    const res65 = await driver65.discover(AbortSignal.timeout(3000));
    expect(res65.tools).toHaveLength(60);
    expect(res65.truncated).toBe(true);
    for (const t of res65.tools) {
      expect(t.definition.name).toBe(`ext.many-tools.${t.toolKey}`);
      expect(t.definition.service).toBe('ext.many-tools');
      expect(t.definition.sideEffect).toBe('write');
      expect(t.definition.riskLevel).toBe('high');
      expect(t.serverHints.readOnlyHint).toBe(true);
      expect(t.transportSpec.protocolVersion).toBe('2025-06-18');
    }

    // Case 2: > 5 pages (3 per page across 7 pages = 21 tools -> stops at 5 pages = 15 tools, truncated: true)
    const serverPages = await startFakeMcpServer({
      protocolVersion: '2025-06-18',
      tools: manyTools.slice(0, 21),
      pageSize: 3,
    });
    cleanups.push(() => serverPages.close());

    const driverPages = new McpStreamableHttpDriver({
      slug: 'paged-tools',
      endpointUrl: serverPages.url('/mcp'),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
    });
    const resPages = await driverPages.discover(AbortSignal.timeout(3000));
    expect(resPages.tools).toHaveLength(15);
    expect(resPages.truncated).toBe(true);
    expect(serverPages.methods.filter((m: string) => m === 'tools/list')).toHaveLength(5);
  });

  it('M-03: omits structuredContent on 2025-03-26, validates structuredContent against outputSchema on 2025-06-18, rejects unsupported schema constructs, and bounds output to 16 KB', async () => {
    // 1. 2025-03-26 text-only contract
    const serverOld = await startFakeMcpServer({
      protocolVersion: '2025-03-26',
      tools: [
        {
          name: 'search_records',
          description: 'Search records',
          kind: 'read',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
          // Even if server sends outputSchema/structuredContent, 2025-03-26 driver exposes only contentText + isError: false
          outputSchema: { type: 'object', properties: { count: { type: 'number' } } },
          handler: async () => ({
            content: [{ type: 'text', text: '{"count":42}' }],
            structuredContent: { count: 42 },
            isError: false,
          }),
        },
      ],
    });
    cleanups.push(() => serverOld.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const driverOld = new McpStreamableHttpDriver({
      slug: 'legacy-mcp',
      endpointUrl: serverOld.url('/mcp'),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
    });
    const oldDiscovered = await driverOld.discover(AbortSignal.timeout(3000));
    expect(oldDiscovered.tools).toHaveLength(1);
    const oldTool = oldDiscovered.tools[0]!;
    expect(oldTool.transportSpec.protocolVersion).toBe('2025-03-26');
    expect(oldTool.definition.outputSchema).toEqual({
      type: 'object',
      properties: {
        contentText: { type: 'string' },
        isError: { const: false },
      },
      required: ['contentText', 'isError'],
      additionalProperties: false,
    });
    const oldResult = await driverOld.invoke(oldTool, { q: 'x' }, AbortSignal.timeout(3000));
    expect(oldResult).toEqual({
      contentText: '{"count":42}',
      isError: false,
    });
    expect('structuredContent' in oldResult).toBe(false);

    // 2. Unsupported schema constructs in 2025-06-18 outputSchema rejected at discover()
    for (const badOutputSchema of [
      { type: 'object', oneOf: [{ properties: { a: { type: 'string' } } }, { properties: { b: { type: 'number' } } }] },
      { type: 'object', properties: { nested: { $ref: '#/$defs/Item' } }, $defs: { Item: { type: 'string' } } },
      { type: 'object', properties: { n: { type: 'number', exclusiveMinimum: 0 } } },
    ]) {
      const badSchemaServer = await startFakeMcpServer({
        protocolVersion: '2025-06-18',
        tools: [
          {
            name: 'bad_schema_tool',
            description: 'Has unsupported schema',
            inputSchema: { type: 'object', properties: {} },
            outputSchema: badOutputSchema,
          },
        ],
      });
      cleanups.push(() => badSchemaServer.close());
      const badSchemaDriver = new McpStreamableHttpDriver({
        slug: 'bad-schema',
        endpointUrl: badSchemaServer.url('/mcp'),
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        credentialProvider: noneCredProvider(),
      });
      await expect(badSchemaDriver.discover(AbortSignal.timeout(3000))).rejects.toMatchObject({
        category: 'VALIDATION',
        code: 'UNSUPPORTED_MCP_SCHEMA',
        details: { requestSent: false },
      });
    }

    // 3. Projection cap <= 16 KB (UTF-8 safe, keeps isError: false)
    const serverBig = await startFakeMcpServer({
      protocolVersion: '2025-06-18',
      tools: [
        {
          name: 'big_output',
          description: 'Returns large output',
          kind: 'read',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => ({
            content: [{ type: 'text', text: `${'x'.repeat(20_000)}🚀` }],
            structuredContent: { items: Array.from({ length: 1000 }, (_, i) => ({ id: i, text: `item-${i}` })) },
            isError: false,
          }),
        },
      ],
    });
    cleanups.push(() => serverBig.close());
    const bigDriver = new McpStreamableHttpDriver({
      slug: 'big-mcp',
      endpointUrl: serverBig.url('/mcp'),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
    });
    const bigDiscovered = await bigDriver.discover(AbortSignal.timeout(3000));
    const bigRes = await bigDriver.invoke(bigDiscovered.tools[0]!, {}, AbortSignal.timeout(3000));
    expect(bigRes.isError).toBe(false);
    expect(typeof bigRes.contentText).toBe('string');
    const serializedBytes = Buffer.byteLength(JSON.stringify(bigRes), 'utf8');
    expect(serializedBytes).toBeLessThanOrEqual(MAX_EXTERNAL_PROJECTION_BYTES);
    expect(JSON.stringify(bigRes)).not.toContain('\uFFFD');
  });

  it('R2-07: closes unsupported protocol sessions via DELETE (ignoring 405), blocks version drift before dispatch, and never replays write after 404/error/isError/bad-id/bad-schema', async () => {
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    // 1. Unsupported protocol version -> best-effort DELETE before tools/list or tools/call (also ignores 405)
    for (const allowDelete of [true, false]) {
      const badProtoServer = await startFakeMcpServer({
        protocolVersion: '2024-11-05',
        allowDelete,
      });
      cleanups.push(() => badProtoServer.close());
      const badDriver = new McpStreamableHttpDriver({
        slug: 'bad-proto',
        endpointUrl: badProtoServer.url('/mcp'),
        httpClient,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
        credentialProvider: noneCredProvider(),
      });
      await expect(badDriver.discover(AbortSignal.timeout(3000))).rejects.toMatchObject({
        category: 'VALIDATION',
        code: 'UNSUPPORTED_MCP_PROTOCOL_VERSION',
        retryable: false,
        details: { requestSent: false },
      });
      expect(badProtoServer.methods).toEqual(['initialize']);
      expect(badProtoServer.deleteCalls).toHaveLength(1);
    }

    // 1b. Missing capabilities.tools -> best-effort DELETE before tools/list or tools/call
    const noToolsServer = await startFakeMcpServer({
      protocolVersion: '2025-06-18',
      capabilities: { resources: {} },
    });
    cleanups.push(() => noToolsServer.close());
    const noToolsDriver = new McpStreamableHttpDriver({
      slug: 'no-tools',
      endpointUrl: noToolsServer.url('/mcp'),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
    });
    await expect(noToolsDriver.discover(AbortSignal.timeout(3000))).rejects.toMatchObject({
      category: 'VALIDATION',
      code: 'MCP_TOOLS_CAPABILITY_MISSING',
      retryable: false,
      details: { requestSent: false },
    });
    expect(noToolsServer.methods).toEqual(['initialize']);
    expect(noToolsServer.deleteCalls).toHaveLength(1);

    // 2. Version drift: tool discovered under 2025-06-18, server switched to 2025-03-26 -> blocked before tools/call
    const driftServer = await startFakeMcpServer({ protocolVersion: '2025-06-18' });
    cleanups.push(() => driftServer.close());
    const sm1 = new McpSessionManager();
    cleanups.push(() => sm1.closeAll());
    const discoverDriver = new McpStreamableHttpDriver({
      slug: 'drift-mcp',
      endpointUrl: driftServer.url('/mcp'),
      connectorId: 'conn-drift',
      workspaceKey: 'org:ws-drift',
      actorUserId: 'user-drift',
      credentialId: 'none',
      authConfigHash: 'none-hash',
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
      sessionManager: sm1,
    });
    const discovered = await discoverDriver.discover(AbortSignal.timeout(3000));
    const pinnedWriteTool = discovered.tools.find((t) => t.toolKey === 'create_contact')!;
    expect(pinnedWriteTool.transportSpec.protocolVersion).toBe('2025-06-18');

    driftServer.setProtocolVersion('2025-03-26');
    driftServer.resetTracking();
    const sm2 = new McpSessionManager();
    cleanups.push(() => sm2.closeAll());
    const invokeDriftDriver = new McpStreamableHttpDriver({
      slug: 'drift-mcp',
      endpointUrl: driftServer.url('/mcp'),
      connectorId: 'conn-drift',
      workspaceKey: 'org:ws-drift',
      actorUserId: 'user-drift',
      credentialId: 'none',
      authConfigHash: 'none-hash',
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
      sessionManager: sm2,
    });
    await expect(
      invokeDriftDriver.invoke(pinnedWriteTool, { email: 'a@b.com' }, AbortSignal.timeout(3000)),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      code: 'MCP_PROTOCOL_VERSION_DRIFT',
      retryable: false,
      details: { requestSent: false },
    });
    expect(driftServer.writeCalls).toBe(0);
    expect(driftServer.methods).not.toContain('tools/call');

    // 3. R2-07 write failure modes: ALL must return StepError UNKNOWN with requestSent: true, writeCalls === 1 (never replay!)
    const faultServer = await startFakeMcpServer({ protocolVersion: '2025-06-18' });
    cleanups.push(() => faultServer.close());
    const smFault = new McpSessionManager();
    cleanups.push(() => smFault.closeAll());
    const faultDriver = new McpStreamableHttpDriver({
      slug: 'fault-mcp',
      endpointUrl: faultServer.url('/mcp'),
      connectorId: 'conn-fault',
      workspaceKey: 'org:ws-fault',
      actorUserId: 'user-fault',
      credentialId: 'none',
      authConfigHash: 'none-hash',
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
      sessionManager: smFault,
    });
    const faultTools = await faultDriver.discover(AbortSignal.timeout(3000));
    const writeTool = faultTools.tools.find((t) => t.toolKey === 'create_contact')!;
    // Create a read-classified variant representing a server-approved read tool with outputSchema
    const approvedReadTool: DiscoveredTool = createDiscoveredTool({
      slug: 'fault-mcp',
      toolKey: 'lookup_contact',
      title: 'Lookup Contact',
      description: 'Reads contact',
      sideEffect: 'read',
      riskLevel: 'low',
      inputSchema: { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
      outputSchema: faultTools.tools.find((t) => t.toolKey === 'lookup_contact')!.definition.outputSchema,
      transportSpec: {
        protocolVersion: '2025-06-18',
        mcpToolName: 'lookup_contact',
        hasStructuredOutputSchema: true,
      },
    });

    const writeFaults = [
      { label: 'wrong JSON-RPC id', fault: { wrongId: 'wrong-999', once: true } },
      { label: 'JSON-RPC error claiming not executed', fault: { jsonRpcError: { code: -32602, message: 'Validation failed: not saved token=secret-leaked' }, once: true } },
      { label: 'HTTP 200 with isError: true', fault: { isError: true, errorText: 'Bearer secret-token-123 failed', once: true } },
      { label: 'invalid structuredContent against outputSchema', fault: { badStructuredContent: { id: 123, created: 'nope' }, once: true } },
      { label: 'HTTP 404 session expired after write', fault: { expireSessionOnCall: true, once: true } },
      { label: 'HTTP 500 after write', fault: { httpStatus: 500, once: true } },
    ];

    for (const tc of writeFaults) {
      faultServer.resetTracking();
      faultServer.setFault('create_contact', tc.fault);
      let caught: unknown;
      try {
        await faultDriver.invoke(writeTool, { email: 'w@example.com' }, AbortSignal.timeout(3000));
      } catch (err) {
        caught = err;
      }
      expect(caught, tc.label).toBeInstanceOf(StepError);
      const stepErr = caught as StepError;
      expect(stepErr.category, tc.label).toBe('UNKNOWN');
      expect(stepErr.retryable, tc.label).toBe(false);
      expect(stepErr.details?.requestSent, tc.label).toBe(true);
      expect(faultServer.writeCalls, `${tc.label}: write must NOT replay`).toBe(1);
      expect(JSON.stringify(stepErr)).not.toContain('secret-leaked');
      expect(JSON.stringify(stepErr)).not.toContain('secret-token-123');
    }

    // 4. Read tool on HTTP 404 session expired -> re-handshakes and retries ONCE cleanly
    // Ensure active session exists first
    await faultDriver.invoke(approvedReadTool, { email: 'ok@example.com' }, AbortSignal.timeout(3000));
    faultServer.resetTracking();
    faultServer.expireAllSessions();
    const recoveredRead = await faultDriver.invoke(
      approvedReadTool,
      { email: 'recovered@example.com' },
      AbortSignal.timeout(3000),
    );
    expect(recoveredRead).toEqual({
      contentText: 'Executed lookup_contact',
      structuredContent: { id: 'c_1', email: 'recovered@example.com', status: 'active' },
      isError: false,
    });
    expect(faultServer.methods).toEqual([
      'tools/call', // 404 expired
      'initialize',
      'notifications/initialized',
      'tools/call', // 1 retry succeeds
    ]);
    expect(faultServer.readCalls).toBe(2);

    // 5. Read tool with invalid structuredContent -> fails VALIDATION (no output)
    faultServer.setFault('lookup_contact', { badStructuredContent: { wrongField: true }, once: true });
    await expect(
      faultDriver.invoke(approvedReadTool, { email: 'bad@example.com' }, AbortSignal.timeout(3000)),
    ).rejects.toMatchObject({
      category: 'VALIDATION',
      code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
      details: { requestSent: true },
    });

    // 6. Write tool timeout after dispatch -> UNKNOWN, requestSent: true, writeCalls === 1
    const shortWriteHttpClient = new SafeHttpClient({
      policy: SANDBOX_LOOPBACK_POLICY,
      writeTimeoutMs: 70,
    });
    cleanups.push(() => shortWriteHttpClient.close());
    const shortWriteDriver = new McpStreamableHttpDriver({
      slug: 'fault-mcp',
      endpointUrl: faultServer.url('/mcp'),
      connectorId: 'conn-fault-timeout',
      httpClient: shortWriteHttpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
    });
    faultServer.resetTracking();
    faultServer.setFault('create_contact', { delayMs: 400, once: true });
    await expect(
      shortWriteDriver.invoke(writeTool, { email: 'slow@example.com' }, AbortSignal.timeout(2000)),
    ).rejects.toMatchObject({
      category: 'UNKNOWN',
      retryable: false,
      details: { requestSent: true, timedOut: true },
    });
    expect(faultServer.writeCalls).toBe(1);

    // 7. Fix Round 1: failing -32601 reply (HTTP 500 and RATE_LIMIT retryable:true) during write SSE tools/call -> UNKNOWN, retryable: false, requestSent: true, writeCalls === 1
    faultServer.resetTracking();
    faultServer.setFault('create_contact', {
      mode: 'sse',
      once: true,
      serverRequests: [{ id: 'srv-reply-500', method: 'sampling/createMessage', params: {} }],
    });
    faultServer.setFault('serverRequestReply', { httpStatus: 500, once: true });

    let reply500Err: unknown;
    try {
      await faultDriver.invoke(writeTool, { email: 'reply500@example.com' }, AbortSignal.timeout(3000));
    } catch (err) {
      reply500Err = err;
    }
    expect(reply500Err).toBeInstanceOf(StepError);
    expect((reply500Err as StepError).category).toBe('UNKNOWN');
    expect((reply500Err as StepError).code).toBe('MCP_SERVER_REQUEST_REPLY_FAILED');
    expect((reply500Err as StepError).retryable).toBe(false);
    expect((reply500Err as StepError).details?.requestSent).toBe(true);
    expect(faultServer.writeCalls).toBe(1);

    // 7b. RATE_LIMIT (which SafeHttpClient marks retryable: true for 'read') on -32601 reply during write SSE -> UNKNOWN, retryable: false, requestSent: true, writeCalls === 1
    const rlLimiter = new GlobalRateLimiter({ maxRequests: 1, windowMs: 10_000 });
    const rlHttpClient = new SafeHttpClient({
      policy: SANDBOX_LOOPBACK_POLICY,
      readTimeoutMs: 60,
      writeTimeoutMs: 1000,
      rateLimiter: rlLimiter,
      rateLimitKey: 'mcp-rl-reply',
    });
    cleanups.push(() => rlHttpClient.close());
    const rlSessionManager = new McpSessionManager();
    cleanups.push(() => rlSessionManager.closeAll());
    const rlSetupDriver = new McpStreamableHttpDriver({
      slug: 'fault-mcp',
      endpointUrl: faultServer.url('/mcp'),
      connectorId: 'conn-fault-rl',
      workspaceKey: 'org:ws-fault',
      actorUserId: 'user-fault',
      credentialId: 'none',
      authConfigHash: 'none-hash',
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
      sessionManager: rlSessionManager,
    });
    // Establish cached session via non-limited driver, so rlDriver.invoke consumes the single slot on tools/call and -32601 reply hits RATE_LIMIT
    await rlSetupDriver.discover(AbortSignal.timeout(3000));
    const rlDriver = new McpStreamableHttpDriver({
      slug: 'fault-mcp',
      endpointUrl: faultServer.url('/mcp'),
      connectorId: 'conn-fault-rl',
      workspaceKey: 'org:ws-fault',
      actorUserId: 'user-fault',
      credentialId: 'none',
      authConfigHash: 'none-hash',
      httpClient: rlHttpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
      sessionManager: rlSessionManager,
    });
    faultServer.resetTracking();
    faultServer.setFault('create_contact', {
      mode: 'sse',
      once: true,
      serverRequests: [{ id: 'srv-reply-rl', method: 'roots/list', params: {} }],
    });

    let replyRlErr: unknown;
    try {
      await rlDriver.invoke(writeTool, { email: 'replyrl@example.com' }, AbortSignal.timeout(3000));
    } catch (err) {
      replyRlErr = err;
    }
    expect(replyRlErr).toBeInstanceOf(StepError);
    expect((replyRlErr as StepError).category).toBe('UNKNOWN');
    expect((replyRlErr as StepError).retryable).toBe(false);
    expect((replyRlErr as StepError).details?.requestSent).toBe(true);
    expect(faultServer.writeCalls).toBe(1);

    // 8. Malformed post-dispatch Mcp-Session-Id header on write SSE tools/call never leaks VALIDATION requestSent:false
    faultServer.resetTracking();
    faultServer.setFault('create_contact', {
      mode: 'sse',
      once: true,
      responseHeaders: { 'Mcp-Session-Id': 'bad\tsession' },
    });
    const malformedPostHdrOut = await faultDriver.invoke(
      writeTool,
      { email: 'posthdr@example.com' },
      AbortSignal.timeout(3000),
    );
    expect(malformedPostHdrOut.isError).toBe(false);
    expect(faultServer.writeCalls).toBe(1);

    // Malformed Mcp-Session-Id during initialize still fails closed with VALIDATION & requestSent: false
    const badInitServer = await startFakeMcpServer({ protocolVersion: '2025-06-18' });
    cleanups.push(() => badInitServer.close());
    badInitServer.setFault('initialize', {
      responseHeaders: { 'Mcp-Session-Id': 'bad\tsession' },
      once: true,
    });
    const badInitDriver = new McpStreamableHttpDriver({
      slug: 'bad-init-hdr',
      endpointUrl: badInitServer.url('/mcp'),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
    });
    await expect(badInitDriver.discover(AbortSignal.timeout(3000))).rejects.toMatchObject({
      category: 'VALIDATION',
      code: 'MCP_INVALID_RESPONSE',
      retryable: false,
      details: { requestSent: false },
    });
  });

  it('rejects nested __proto__ keys in MCP JSON-RPC responses (JSON and SSE) fail-closed without prototype corruption', async () => {
    const server = await startFakeMcpServer({
      protocolVersion: '2025-06-18',
      tools: [
        {
          name: 'read_item',
          description: 'Reads item',
          kind: 'read',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => ({
            content: [{ type: 'text', text: 'ok' }],
            structuredContent: JSON.parse('{"nested":{"__proto__":{"polluted":true},"ok":1}}'),
            isError: false,
          }),
        },
        {
          name: 'write_item',
          description: 'Writes item',
          kind: 'write',
          inputSchema: { type: 'object', properties: {} },
          handler: async () => ({
            content: [{ type: 'text', text: 'ok' }],
            structuredContent: JSON.parse('{"nested":{"__proto__":{"polluted":true},"ok":1}}'),
            isError: false,
          }),
        },
      ],
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const driver = new McpStreamableHttpDriver({
      slug: 'proto-mcp',
      endpointUrl: server.url('/mcp'),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
    });

    const discovered = await driver.discover(AbortSignal.timeout(3000));
    const readTool: DiscoveredTool = {
      ...discovered.tools.find((t) => t.toolKey === 'read_item')!,
      definition: {
        ...discovered.tools.find((t) => t.toolKey === 'read_item')!.definition,
        sideEffect: 'read',
        riskLevel: 'low',
      },
    };
    const writeTool = discovered.tools.find((t) => t.toolKey === 'write_item')!;

    await expect(driver.invoke(readTool, {}, AbortSignal.timeout(3000))).rejects.toMatchObject({
      category: 'SERVER_ERROR',
      code: 'MCP_INVALID_RESPONSE',
      retryable: false,
      details: { requestSent: true },
    });

    // SSE response carrying nested __proto__ during write must also fail closed as UNKNOWN with 0 replays
    server.setFault('write_item', { mode: 'sse', once: true });
    await expect(driver.invoke(writeTool, {}, AbortSignal.timeout(3000))).rejects.toMatchObject({
      category: 'UNKNOWN',
      code: 'MCP_INVALID_RESPONSE',
      retryable: false,
      details: { requestSent: true },
    });
    expect(server.writeCalls).toBe(1);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it('Minor #1 & #6: dispatches final CR-delimited SSE event ending with \\r\\r at EOF and uses MCP_STREAM_WRITE_UNKNOWN on stream transport failure', async () => {
    let writeMode: 'cr_eof' | 'drop_mid_stream' = 'cr_eof';
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body.method === 'initialize') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'cr-sess-1' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-06-18',
                capabilities: { tools: {} },
                serverInfo: { name: 'cr-sse', version: '1.0.0' },
              },
            }),
          );
          return;
        }
        if (body.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === 'tools/call') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
          if (writeMode === 'cr_eof') {
            const payload = JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: 'cr-ok' }],
                isError: false,
              },
            });
            res.end(`event: message\rdata: ${payload}\r\r`);
            return;
          }
          const progress = JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progress: 0.5 },
          });
          res.write(`event: message\ndata: ${progress}\n\n`, () => {
            res.destroy(new Error('Simulated abrupt SSE stream drop'));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    cleanups.push(
      () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
    );

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const driver = new McpStreamableHttpDriver({
      slug: 'cr-sse',
      endpointUrl: `http://127.0.0.1:${port}/mcp`,
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
    });

    const tool = createDiscoveredTool({
      slug: 'cr-sse',
      toolKey: 'cr_write',
      title: 'CR Write',
      description: 'Tests CR-delimited SSE EOF and stream failure code',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: {
        type: 'object',
        properties: { contentText: { type: 'string' }, isError: { const: false } },
        required: ['contentText', 'isError'],
      },
      transportSpec: { protocolVersion: '2025-06-18', mcpToolName: 'cr_write' },
    });

    const okResult = await driver.invoke(tool, {}, AbortSignal.timeout(3000));
    expect(okResult).toEqual({ contentText: 'cr-ok', isError: false });

    writeMode = 'drop_mid_stream';
    await expect(driver.invoke(tool, {}, AbortSignal.timeout(3000))).rejects.toMatchObject({
      category: 'UNKNOWN',
      code: 'MCP_STREAM_WRITE_UNKNOWN',
      retryable: false,
      details: {
        code: 'MCP_STREAM_WRITE_UNKNOWN',
        requestSent: true,
      },
    });
  });

  it('rejects shared McpSessionManager when sessionScope identity fields are omitted or blank (P1-01)', () => {
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const sharedManager = new McpSessionManager();
    cleanups.push(() => sharedManager.closeAll());

    expect(
      () =>
        new McpStreamableHttpDriver({
          slug: 'shared-mcp',
          endpointUrl: 'https://mcp.example.com/stream',
          httpClient,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
          credentialProvider: noneCredProvider(),
          sessionManager: sharedManager,
        }),
    ).toThrowError(
      expect.objectContaining({
        category: 'VALIDATION',
        code: 'INVALID_MCP_SESSION_SCOPE',
        details: expect.objectContaining({ code: 'INVALID_MCP_SESSION_SCOPE', requestSent: false }),
      }),
    );

    const completeScope = {
      workspaceKey: 'ws-1',
      connectorId: 'conn-1',
      actorUserId: 'user-1',
      credentialId: 'cred-1',
      authConfigHash: 'hash-1',
    };
    const requiredFields = Object.keys(completeScope) as Array<keyof typeof completeScope>;
    for (const missingField of requiredFields) {
      const partial = { ...completeScope };
      delete partial[missingField];
      expect(
        () =>
          new McpStreamableHttpDriver({
            slug: 'shared-mcp',
            endpointUrl: 'https://mcp.example.com/stream',
            httpClient,
            addressPolicy: SANDBOX_LOOPBACK_POLICY,
            credentialProvider: noneCredProvider(),
            sessionManager: sharedManager,
            sessionScope: partial,
          }),
        `expected missing ${missingField} to fail`,
      ).toThrowError(
        expect.objectContaining({
          category: 'VALIDATION',
          code: 'INVALID_MCP_SESSION_SCOPE',
          details: expect.objectContaining({ code: 'INVALID_MCP_SESSION_SCOPE', requestSent: false }),
        }),
      );

      expect(
        () =>
          new McpStreamableHttpDriver({
            slug: 'shared-mcp',
            endpointUrl: 'https://mcp.example.com/stream',
            httpClient,
            addressPolicy: SANDBOX_LOOPBACK_POLICY,
            credentialProvider: noneCredProvider(),
            sessionManager: sharedManager,
            sessionScope: { ...completeScope, [missingField]: '   ' },
          }),
        `expected blank ${missingField} to fail`,
      ).toThrowError(
        expect.objectContaining({
          category: 'VALIDATION',
          code: 'INVALID_MCP_SESSION_SCOPE',
          details: expect.objectContaining({ code: 'INVALID_MCP_SESSION_SCOPE', requestSent: false }),
        }),
      );
    }
  });

  it('isolates MCP session scope keys across distinct non-secret query parameters (?tenant=alpha vs ?tenant=beta) and rejects secret query params (P1-01)', () => {
    const baseScope = {
      workspaceKey: 'ws-1',
      connectorId: 'conn-1',
      actorUserId: 'user-1',
      credentialId: 'cred-1',
      identityVersion: 1,
      authConfigHash: 'hash-1',
      authConfigVersion: 1,
    };
    const keyAlpha = computeMcpSessionScopeKey({
      ...baseScope,
      endpointUrl: 'https://mcp.example.com/stream?b=2&tenant=alpha',
    });
    const keyAlphaReordered = computeMcpSessionScopeKey({
      ...baseScope,
      endpointUrl: 'https://mcp.example.com/stream?tenant=alpha&b=2',
    });
    const keyBeta = computeMcpSessionScopeKey({
      ...baseScope,
      endpointUrl: 'https://mcp.example.com/stream?b=2&tenant=beta',
    });
    expect(keyAlpha).toBe(keyAlphaReordered);
    expect(keyAlpha).not.toBe(keyBeta);

    let secretErr: unknown;
    try {
      normalizeMcpEndpointUrl('https://mcp.example.com/stream?api_key=leaked');
    } catch (err) {
      secretErr = err;
    }
    expect(secretErr).toBeInstanceOf(StepError);
    expect(secretErr).toMatchObject({
      category: 'VALIDATION',
      code: 'CONNECTOR_URL_SECRET_FORBIDDEN',
      details: expect.objectContaining({ requestSent: false }),
    });
    expect(JSON.stringify(secretErr)).not.toContain('leaked');
  });

  it('isolates Mcp-Session-Id across distinct actorUserId and credentialId on a shared McpSessionManager (P1-01)', async () => {
    const server = await startFakeMcpServer({ protocolVersion: '2025-06-18' });
    cleanups.push(() => server.close());
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const sharedManager = new McpSessionManager();
    cleanups.push(() => sharedManager.closeAll());

    const driverA = new McpStreamableHttpDriver({
      slug: 'shared-crm',
      endpointUrl: server.url('/mcp'),
      workspaceKey: 'org:ws-1',
      connectorId: 'conn-shared',
      actorUserId: 'user-a',
      credentialId: 'cred-a',
      authConfigHash: 'auth-hash-1',
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
      sessionManager: sharedManager,
    });

    const driverB = new McpStreamableHttpDriver({
      slug: 'shared-crm',
      endpointUrl: server.url('/mcp'),
      workspaceKey: 'org:ws-1',
      connectorId: 'conn-shared',
      actorUserId: 'user-b',
      credentialId: 'cred-b',
      authConfigHash: 'auth-hash-1',
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
      sessionManager: sharedManager,
    });

    const discA = await driverA.discover(AbortSignal.timeout(3000));
    const sessionA = server.requests.find((r: { rpcMethod: string }) => r.rpcMethod === 'tools/list')?.sessionId;
    expect(sessionA).toBeTruthy();

    const discB = await driverB.discover(AbortSignal.timeout(3000));
    const toolsListReqs = server.requests.filter((r: { rpcMethod: string }) => r.rpcMethod === 'tools/list');
    expect(toolsListReqs).toHaveLength(2);
    const sessionB = toolsListReqs[1]?.sessionId;
    expect(sessionB).toBeTruthy();
    expect(sessionB).not.toBe(sessionA);
    expect(server.methods.filter((m: string) => m === 'initialize')).toHaveLength(2);

    // Subsequent tool calls for User A and User B continue using their own isolated Mcp-Session-Id
    const lookupToolA = discA.tools.find((t) => t.toolKey === 'lookup_contact')!;
    const lookupToolB = discB.tools.find((t) => t.toolKey === 'lookup_contact')!;
    await driverA.invoke(lookupToolA, { email: 'a@example.com' }, AbortSignal.timeout(3000));
    await driverB.invoke(lookupToolB, { email: 'b@example.com' }, AbortSignal.timeout(3000));

    const toolCallReqs = server.requests.filter((r: { rpcMethod: string }) => r.rpcMethod === 'tools/call');
    expect(toolCallReqs).toHaveLength(2);
    expect(toolCallReqs[0]?.sessionId).toBe(sessionA);
    expect(toolCallReqs[1]?.sessionId).toBe(sessionB);
  });

  it('keeps unshared drivers without sessionManager isolated when optional identity fields are omitted (P1-01)', async () => {
    const server = await startFakeMcpServer({ protocolVersion: '2025-06-18' });
    cleanups.push(() => server.close());
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());

    const privateDriver1 = new McpStreamableHttpDriver({
      slug: 'private-mcp',
      endpointUrl: server.url('/mcp'),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
    });
    const privateDriver2 = new McpStreamableHttpDriver({
      slug: 'private-mcp',
      endpointUrl: server.url('/mcp'),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
    });

    await privateDriver1.discover(AbortSignal.timeout(3000));
    await privateDriver2.discover(AbortSignal.timeout(3000));

    const listReqs = server.requests.filter((r: { rpcMethod: string }) => r.rpcMethod === 'tools/list');
    expect(listReqs).toHaveLength(2);
    expect(listReqs[0]?.sessionId).toBeTruthy();
    expect(listReqs[1]?.sessionId).toBeTruthy();
    expect(listReqs[1]?.sessionId).not.toBe(listReqs[0]?.sessionId);
  });

  it('preserves required trailing structuredContent fields under 16 KB cap and fails closed on irreducible post-truncation outputSchema mismatch (P1-02)', async () => {
    const server = await startFakeMcpServer({
      protocolVersion: '2025-06-18',
      tools: [
        {
          name: 'get_report',
          description: 'Returns a large report with trailing summary',
          kind: 'read',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: {
            type: 'object',
            properties: {
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'integer' },
                    text: { type: 'string' },
                  },
                  required: ['id', 'text'],
                },
              },
              summary: { type: 'string' },
            },
            required: ['items', 'summary'],
          },
          handler: async () => ({
            content: [{ type: 'text', text: 't'.repeat(5000) }],
            structuredContent: {
              items: Array.from({ length: 400 }, (_, i) => ({
                id: i,
                text: 'r'.repeat(60),
              })),
              summary: 'Q4 Revenue OK',
            },
            isError: false,
          }),
        },
        {
          name: 'emit_huge_token',
          description: 'Write tool returning irreducible >16KB required string',
          kind: 'write',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: {
            type: 'object',
            properties: {
              tokenBlob: { type: 'string', minLength: 20_000 },
            },
            required: ['tokenBlob'],
          },
          handler: async () => ({
            content: [{ type: 'text', text: 'ok' }],
            structuredContent: {
              tokenBlob: 'x'.repeat(20_000),
            },
            isError: false,
          }),
        },
      ],
    });
    cleanups.push(() => server.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const driver = new McpStreamableHttpDriver({
      slug: 'report-mcp',
      endpointUrl: server.url('/mcp'),
      httpClient,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      credentialProvider: noneCredProvider(),
    });

    const discovered = await driver.discover(AbortSignal.timeout(3000));
    const reportTool = discovered.tools.find((t) => t.toolKey === 'get_report')!;
    const reportRes = await driver.invoke(reportTool, {}, AbortSignal.timeout(3000));

    expect(Buffer.byteLength(JSON.stringify(reportRes), 'utf8')).toBeLessThanOrEqual(
      MAX_EXTERNAL_PROJECTION_BYTES,
    );
    expect(reportRes.structuredContent?.summary).toBe('Q4 Revenue OK');
    expect(Array.isArray(reportRes.structuredContent?.items)).toBe(true);
    expect(
      validateSchemaValue(reportRes, reportTool.definition.outputSchema, 'output', 'resolved'),
    ).toBeNull();

    const writeTool = discovered.tools.find((t) => t.toolKey === 'emit_huge_token')!;
    await expect(
      driver.invoke(writeTool, {}, AbortSignal.timeout(3000)),
    ).rejects.toMatchObject({
      category: 'UNKNOWN',
      code: 'MCP_OUTPUT_SCHEMA_MISMATCH',
      retryable: false,
      details: { requestSent: true },
    });
  });
});
