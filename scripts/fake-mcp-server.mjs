import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';

function normalizeHeaderLookup(headers, targetName) {
  const lower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

function defaultTools() {
  return [
    {
      name: 'lookup_contact',
      title: 'Lookup Contact',
      description: 'Reads contact information by email',
      kind: 'read',
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: { email: { type: 'string' } },
        required: ['email'],
      },
      outputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          email: { type: 'string' },
          status: { type: 'string' },
        },
        required: ['id', 'email'],
      },
    },
    {
      name: 'create_contact',
      title: 'Create Contact',
      description: 'Creates a contact record',
      kind: 'write',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: { email: { type: 'string' }, name: { type: 'string' } },
        required: ['email'],
      },
      outputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          created: { type: 'boolean' },
        },
        required: ['id', 'created'],
      },
    },
    {
      name: 'text_only_note',
      title: 'Text Only Note',
      description: 'Posts a text note',
      kind: 'write',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    },
  ];
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 4 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

/**
 * Reusable loopback MCP Streamable HTTP fixture supporting JSON + SSE streaming,
 * interactive server-initiated requests (sampling/createMessage, roots/list),
 * pagination, protocol version switching, and R2-07 fault injection.
 */
export async function startFakeMcpServer(options = {}) {
  let protocolVersion = options.protocolVersion ?? '2025-06-18';
  let capabilities = options.capabilities !== undefined ? options.capabilities : { tools: {} };
  const serverInfo = options.serverInfo ?? { name: 'fake-mcp-server', version: '1.0.0' };
  const issueSessionId = options.issueSessionId ?? true;
  const requireSessionId = options.requireSessionId ?? false;
  const notificationsInitializedStatus = options.notificationsInitializedStatus ?? 202;
  let allowDelete = options.allowDelete ?? true;
  const expectedAuth = options.expectedAuth ?? null;
  let tools = Array.isArray(options.tools) ? [...options.tools] : defaultTools();
  let pageSize = options.pageSize ?? 100;
  const toolHandlers = options.toolHandlers ?? {};
  const sseForToolsList = options.sseForToolsList ?? false;

  const sessions = new Map();
  const faults = new Map();
  const methods = [];
  const requests = [];
  const deleteCalls = [];
  const receivedJsonRpcResponses = [];
  const serverRequestsSent = [];
  const pendingServerRequests = new Map();
  const sockets = new Set();
  const timers = new Set();

  const counters = {
    writeCalls: 0,
    readCalls: 0,
    toolCallsByName: Object.create(null),
  };

  let closed = false;

  const pause = (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(() => {
        timers.delete(t);
        resolve();
      }, ms);
      timers.add(t);
    });

  function checkAuth(req, url) {
    if (!expectedAuth || expectedAuth.type === 'none') return true;
    if (expectedAuth.type === 'bearer') {
      const auth = normalizeHeaderLookup(req.headers, 'authorization');
      if (typeof expectedAuth.validateToken === 'function') {
        if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) {
          return false;
        }
        const token = auth.slice('Bearer '.length);
        return Boolean(token && expectedAuth.validateToken(token));
      }
      return auth === `Bearer ${expectedAuth.token}`;
    }
    if (expectedAuth.type === 'basic') {
      const auth = normalizeHeaderLookup(req.headers, 'authorization');
      const expected =
        'Basic ' + Buffer.from(`${expectedAuth.username}:${expectedAuth.password}`, 'utf8').toString('base64');
      return auth === expected;
    }
    if (expectedAuth.type === 'api_key') {
      if (expectedAuth.queryParam) {
        return url.searchParams.get(expectedAuth.queryParam) === expectedAuth.value;
      }
      const headerVal = normalizeHeaderLookup(req.headers, expectedAuth.headerName ?? 'x-api-key');
      return headerVal === expectedAuth.value;
    }
    return false;
  }

  function sendJson(res, status, payload, extraHeaders = {}, gzip = false) {
    if (res.destroyed || res.writableEnded) return;
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    if (gzip) {
      const compressed = zlib.gzipSync(raw);
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'Content-Length': String(compressed.length),
        ...extraHeaders,
      });
      res.end(compressed);
      return;
    }
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': String(raw.length),
      ...extraHeaders,
    });
    res.end(raw);
  }

  function resolveFault(key, fallbackKey) {
    const entry = faults.get(key) ?? (fallbackKey ? faults.get(fallbackKey) : undefined);
    if (!entry) return null;
    if (entry.once) {
      if (faults.get(key) === entry) faults.delete(key);
      else if (fallbackKey && faults.get(fallbackKey) === entry) faults.delete(fallbackKey);
    }
    return entry;
  }

  async function handleSseRpc(req, res, rpcId, rpcResult, fault, sessionHeaders) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...sessionHeaders,
      ...(fault?.responseHeaders ?? {}),
    });

    const writeSseEvent = (dataObj, eventName = 'message') => {
      if (res.destroyed || res.writableEnded) return;
      const line = `${eventName ? `event: ${eventName}\n` : ''}data: ${JSON.stringify(dataObj)}\n\n`;
      res.write(line);
    };

    if (fault?.oversizedSseBytes) {
      let sent = 0;
      const chunkPayload = {
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: { progress: 1, pad: 'x'.repeat(64 * 1024) },
      };
      const line = `event: message\ndata: ${JSON.stringify(chunkPayload)}\n\n`;
      while (sent < fault.oversizedSseBytes && !res.destroyed && !res.writableEnded) {
        res.write(line);
        sent += Buffer.byteLength(line, 'utf8');
        await pause(1);
      }
      if (!res.destroyed && !res.writableEnded) res.end();
      return;
    }

    if (Array.isArray(fault?.progressNotifications)) {
      for (const note of fault.progressNotifications) {
        writeSseEvent({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: note,
        });
      }
    }

    if (Array.isArray(fault?.serverRequests)) {
      for (const srvReq of fault.serverRequests) {
        const reqId = srvReq.id ?? `srv-${randomUUID()}`;
        const rpcPayload = {
          jsonrpc: '2.0',
          id: reqId,
          method: srvReq.method,
          ...(srvReq.params !== undefined ? { params: srvReq.params } : {}),
        };
        serverRequestsSent.push(rpcPayload);

        const waitForClientReply = new Promise((resolveReply, rejectReply) => {
          const timeoutMs = srvReq.waitTimeoutMs ?? 5000;
          const timer = setTimeout(() => {
            timers.delete(timer);
            pendingServerRequests.delete(String(reqId));
            rejectReply(new Error(`Timed out waiting for client JSON-RPC reply for id=${reqId}`));
          }, timeoutMs);
          timers.add(timer);
          pendingServerRequests.set(String(reqId), {
            resolve: (msg) => {
              clearTimeout(timer);
              timers.delete(timer);
              resolveReply(msg);
            },
            reject: (err) => {
              clearTimeout(timer);
              timers.delete(timer);
              rejectReply(err);
            },
          });
        });

        req.once('close', () => {
          const pending = pendingServerRequests.get(String(reqId));
          if (pending) {
            pendingServerRequests.delete(String(reqId));
            pending.reject(new Error('SSE connection closed before client replied'));
          }
        });

        writeSseEvent(rpcPayload);
        await waitForClientReply;
      }
    }

    if (fault?.delayMs) {
      await pause(fault.delayMs);
    }

    if (res.destroyed || res.writableEnded || closed) return;

    const outgoingId = fault?.wrongId !== undefined ? fault.wrongId : rpcId;
    if (fault?.jsonRpcError) {
      writeSseEvent({
        jsonrpc: '2.0',
        id: outgoingId,
        error: fault.jsonRpcError,
      });
    } else {
      writeSseEvent({
        jsonrpc: '2.0',
        id: outgoingId,
        result: rpcResult,
      });
    }

    if (fault?.keepOpenAfterResultMs && fault.keepOpenAfterResultMs > 0) {
      let clientClosed = false;
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          timers.delete(t);
          resolve();
        }, fault.keepOpenAfterResultMs);
        timers.add(t);
        req.once('close', () => {
          clientClosed = true;
          clearTimeout(t);
          timers.delete(t);
          resolve();
        });
      });
      if (!clientClosed && !res.destroyed && !res.writableEnded) {
        res.end();
      }
      return;
    }

    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (!checkAuth(req, url)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    const reqSessionId = normalizeHeaderLookup(req.headers, 'mcp-session-id') ?? null;
    const reqProtoVersion = normalizeHeaderLookup(req.headers, 'mcp-protocol-version') ?? null;

    if (req.method === 'DELETE') {
      deleteCalls.push({
        sessionId: reqSessionId,
        protocolVersion: reqProtoVersion,
        pathname: url.pathname,
      });
      if (!allowDelete) {
        res.writeHead(405, { Allow: 'GET, POST' });
        res.end();
        return;
      }
      if (reqSessionId) {
        sessions.delete(reqSessionId);
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
      res.end();
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }

    // Handle client reply to server-initiated JSON-RPC request (no `method`, has `id`, has `result` or `error`)
    if (
      body.method === undefined &&
      body.id !== undefined &&
      body.id !== null &&
      (Object.hasOwn(body, 'error') || Object.hasOwn(body, 'result'))
    ) {
      receivedJsonRpcResponses.push(body);
      const replyFault = resolveFault('serverRequestReply');
      const pending = pendingServerRequests.get(String(body.id));
      if (replyFault?.httpStatus) {
        if (pending) {
          pendingServerRequests.delete(String(body.id));
          pending.reject(new Error(`Injected serverRequestReply HTTP ${replyFault.httpStatus}`));
        }
        sendJson(res, replyFault.httpStatus, { error: 'Rejected client JSON-RPC reply' });
        return;
      }
      if (pending) {
        pendingServerRequests.delete(String(body.id));
        pending.resolve(body);
      }
      res.writeHead(202);
      res.end();
      return;
    }

    const rpcMethod = typeof body.method === 'string' ? body.method : '';
    const rpcId = Object.hasOwn(body, 'id') ? body.id : undefined;

    methods.push(rpcMethod);
    requests.push({
      httpMethod: req.method,
      pathname: url.pathname,
      rpcMethod,
      rpcId,
      sessionId: reqSessionId,
      protocolVersion: reqProtoVersion,
    });

    if (rpcMethod === 'initialize') {
      const fault = resolveFault('initialize');
      if (fault?.delayMs) await pause(fault.delayMs);
      if (fault?.httpStatus) {
        sendJson(res, fault.httpStatus, { error: 'Injected init HTTP fault' });
        return;
      }

      const newSessionId = issueSessionId ? randomUUID() : null;
      if (newSessionId) {
        sessions.set(newSessionId, {
          id: newSessionId,
          protocolVersion,
          path: url.pathname,
          createdAt: Date.now(),
        });
      }

      const sessionHeaders = {
        ...(newSessionId ? { 'Mcp-Session-Id': newSessionId } : {}),
        ...(fault?.responseHeaders ?? {}),
      };
      const initResult = {
        protocolVersion,
        capabilities,
        serverInfo,
      };
      const outgoingId = fault?.wrongId !== undefined ? fault.wrongId : rpcId;
      if (fault?.mode === 'sse') {
        await handleSseRpc(req, res, outgoingId, initResult, fault, sessionHeaders);
        return;
      }
      if (fault?.jsonRpcError) {
        sendJson(res, 200, { jsonrpc: '2.0', id: outgoingId, error: fault.jsonRpcError }, sessionHeaders);
        return;
      }
      sendJson(res, 200, { jsonrpc: '2.0', id: outgoingId, result: initResult }, sessionHeaders);
      return;
    }

    // Validate session ID on post-initialize calls when issued/required
    if (issueSessionId) {
      const sessionInvalid = reqSessionId ? !sessions.has(reqSessionId) : requireSessionId;
      if (sessionInvalid) {
        if (rpcMethod === 'tools/call') {
          const toolName = typeof body.params?.name === 'string' ? body.params.name : '';
          const toolDef = tools.find((t) => t.name === toolName);
          counters.toolCallsByName[toolName] = (counters.toolCallsByName[toolName] ?? 0) + 1;
          if (!toolDef || toolDef.kind !== 'read') counters.writeCalls++;
          else counters.readCalls++;
        }
        sendJson(res, 404, { error: 'Session not found or expired' });
        return;
      }
    }

    const sessionHeaders = reqSessionId ? { 'Mcp-Session-Id': reqSessionId } : {};

    if (rpcMethod === 'notifications/initialized') {
      const fault = resolveFault('notifications/initialized');
      if (fault?.httpStatus) {
        sendJson(res, fault.httpStatus, { error: 'Notification failed' }, sessionHeaders);
        return;
      }
      if (notificationsInitializedStatus === 204 || notificationsInitializedStatus === 202) {
        res.writeHead(notificationsInitializedStatus, sessionHeaders);
        res.end();
        return;
      }
      sendJson(res, notificationsInitializedStatus, { ok: true }, sessionHeaders);
      return;
    }

    if (rpcMethod === 'tools/list') {
      const fault = resolveFault('tools/list');
      if (fault?.delayMs) await pause(fault.delayMs);
      if (fault?.httpStatus) {
        sendJson(res, fault.httpStatus, { error: 'tools/list HTTP error' }, sessionHeaders);
        return;
      }
      const cursor = typeof body.params?.cursor === 'string' ? body.params.cursor : '';
      let offset = 0;
      if (cursor) {
        const parsed = Number.parseInt(cursor, 10);
        if (!Number.isFinite(parsed) || parsed < 0) {
          sendJson(res, 200, { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: 'Invalid cursor' } }, sessionHeaders);
          return;
        }
        offset = parsed;
      }
      const slice = tools.slice(offset, offset + pageSize);
      const nextOffset = offset + slice.length;
      const listResult = {
        tools: slice.map((t) => ({
          name: t.name,
          ...(t.title !== undefined ? { title: t.title } : {}),
          description: t.description ?? '',
          inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
          ...(t.outputSchema !== undefined ? { outputSchema: t.outputSchema } : {}),
          ...(t.annotations !== undefined ? { annotations: t.annotations } : {}),
        })),
        ...(nextOffset < tools.length ? { nextCursor: String(nextOffset) } : {}),
      };

      const outgoingId = fault?.wrongId !== undefined ? fault.wrongId : rpcId;
      if (fault?.mode === 'sse' || sseForToolsList) {
        await handleSseRpc(req, res, outgoingId, listResult, fault, sessionHeaders);
        return;
      }
      if (fault?.jsonRpcError) {
        sendJson(res, 200, { jsonrpc: '2.0', id: outgoingId, error: fault.jsonRpcError }, sessionHeaders);
        return;
      }
      sendJson(res, 200, { jsonrpc: '2.0', id: outgoingId, result: listResult }, sessionHeaders);
      return;
    }

    if (rpcMethod === 'tools/call') {
      const toolName = typeof body.params?.name === 'string' ? body.params.name : '';
      const toolArgs = body.params?.arguments && typeof body.params.arguments === 'object' ? body.params.arguments : {};
      const toolDef = tools.find((t) => t.name === toolName);

      counters.toolCallsByName[toolName] = (counters.toolCallsByName[toolName] ?? 0) + 1;
      if (!toolDef || toolDef.kind !== 'read') {
        counters.writeCalls++;
      } else {
        counters.readCalls++;
      }

      const fault = resolveFault(toolName, 'tools/call');
      if (fault?.expireSessionOnCall) {
        if (reqSessionId) sessions.delete(reqSessionId);
        sendJson(res, 404, { error: 'Session expired' });
        return;
      }
      if (fault?.httpStatus) {
        if (fault.httpStatus === 404 && reqSessionId) {
          sessions.delete(reqSessionId);
        }
        sendJson(res, fault.httpStatus, { error: fault.httpMessage ?? 'Tool HTTP error' }, sessionHeaders);
        return;
      }

      if (!toolDef) {
        sendJson(
          res,
          200,
          { jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: `Unknown tool: ${toolName}` } },
          sessionHeaders,
        );
        return;
      }

      if (fault?.jsonRpcError && fault?.mode !== 'sse') {
        if (fault.delayMs) await pause(fault.delayMs);
        const outgoingId = fault?.wrongId !== undefined ? fault.wrongId : rpcId;
        sendJson(res, 200, { jsonrpc: '2.0', id: outgoingId, error: fault.jsonRpcError }, sessionHeaders);
        return;
      }

      let callResult;
      if (fault?.isError) {
        callResult = {
          content: [{ type: 'text', text: fault.errorText ?? 'Remote tool execution error' }],
          isError: true,
        };
      } else if (typeof toolHandlers[toolName] === 'function') {
        callResult = await toolHandlers[toolName](toolArgs, { protocolVersion, sessionId: reqSessionId });
      } else if (typeof toolDef.handler === 'function') {
        callResult = await toolDef.handler(toolArgs, { protocolVersion, sessionId: reqSessionId });
      } else {
        const defaultStructured =
          toolDef.name === 'lookup_contact'
            ? { id: 'c_1', email: String(toolArgs.email ?? 'a@example.com'), status: 'active' }
            : toolDef.name === 'create_contact'
              ? { id: `c_${counters.writeCalls}`, created: true }
              : undefined;
        callResult = {
          content: [{ type: 'text', text: `Executed ${toolName}` }],
          ...(defaultStructured !== undefined && protocolVersion === '2025-06-18'
            ? { structuredContent: defaultStructured }
            : {}),
          isError: false,
        };
      }

      if (fault && Object.hasOwn(fault, 'badStructuredContent')) {
        callResult = {
          ...callResult,
          structuredContent: fault.badStructuredContent,
        };
      }

      if (fault?.mode === 'sse') {
        await handleSseRpc(req, res, rpcId, callResult, fault, sessionHeaders);
        return;
      }

      if (fault?.delayMs) await pause(fault.delayMs);
      const outgoingId = fault?.wrongId !== undefined ? fault.wrongId : rpcId;
      sendJson(
        res,
        200,
        { jsonrpc: '2.0', id: outgoingId, result: callResult },
        { ...sessionHeaders, ...(fault?.responseHeaders ?? {}) },
        Boolean(fault?.gzip),
      );
      return;
    }

    sendJson(
      res,
      200,
      { jsonrpc: '2.0', id: rpcId ?? null, error: { code: -32601, message: `Method not found: ${rpcMethod}` } },
      sessionHeaders,
    );
  }

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: String(err?.message ?? err) });
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    url: (path = '/mcp') => new URL(`http://127.0.0.1:${port}${path}`),
    methods,
    requests,
    deleteCalls,
    receivedJsonRpcResponses,
    serverRequestsSent,
    sessions,
    get writeCalls() {
      return counters.writeCalls;
    },
    get readCalls() {
      return counters.readCalls;
    },
    get toolCallsByName() {
      return counters.toolCallsByName;
    },
    setProtocolVersion(nextVersion) {
      protocolVersion = nextVersion;
    },
    setCapabilities(nextCapabilities) {
      capabilities = nextCapabilities;
    },
    setTools(nextTools) {
      tools = [...nextTools];
    },
    setPageSize(nextPageSize) {
      pageSize = nextPageSize;
    },
    setAllowDelete(allowed) {
      allowDelete = Boolean(allowed);
    },
    setFault(target, fault) {
      faults.set(target, { ...fault });
    },
    clearFault(target) {
      if (target) faults.delete(target);
      else faults.clear();
    },
    expireAllSessions() {
      sessions.clear();
    },
    resetTracking() {
      methods.length = 0;
      requests.length = 0;
      deleteCalls.length = 0;
      receivedJsonRpcResponses.length = 0;
      serverRequestsSent.length = 0;
      counters.writeCalls = 0;
      counters.readCalls = 0;
      for (const key of Object.keys(counters.toolCallsByName)) {
        delete counters.toolCallsByName[key];
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
      for (const pending of pendingServerRequests.values()) {
        pending.reject(new Error('Fake MCP server closed'));
      }
      pendingServerRequests.clear();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}
