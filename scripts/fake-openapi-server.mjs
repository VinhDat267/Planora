import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function sendText(res, status, text, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

async function readJsonBody(req, maxBytes = 256 * 1024) {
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
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

function normalizeBasePath(raw) {
  if (!raw || raw === '/') return '';
  const withLeading = raw.startsWith('/') ? raw : `/${raw}`;
  return withLeading.replace(/\/+$/, '');
}

export function buildFakeOpenApiSpec(options = {}) {
  const title = options.title ?? 'Fake OpenAPI Fixture';
  const version = options.version ?? '1.0.0';
  return {
    openapi: '3.0.3',
    info: { title, version },
    paths: {
      '/items': {
        get: {
          operationId: 'listItems',
          parameters: [
            { name: 'q', in: 'query', required: false, schema: { type: 'string' } },
          ],
          responses: {
            200: {
              description: 'List items',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      items: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            id: { type: 'string' },
                            name: { type: 'string' },
                          },
                          required: ['id', 'name'],
                        },
                      },
                      count: { type: 'integer' },
                    },
                    required: ['items', 'count'],
                  },
                },
              },
            },
          },
        },
        post: {
          operationId: 'createItem',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    mode: { type: 'string' },
                  },
                  required: ['name'],
                },
              },
            },
          },
          responses: {
            201: {
              description: 'Created item',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      name: { type: 'string' },
                      created: { type: 'boolean' },
                    },
                    required: ['id', 'name', 'created'],
                  },
                },
              },
            },
          },
        },
      },
      '/items/{id}': {
        get: {
          operationId: 'getItem',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'filter', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'X-Trace-Id', in: 'header', required: false, schema: { type: 'string' } },
          ],
          responses: {
            200: {
              description: 'Get item',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      name: { type: 'string' },
                    },
                    required: ['id', 'name'],
                  },
                },
              },
            },
          },
        },
        delete: {
          operationId: 'deleteItem',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            204: { description: 'Deleted' },
          },
        },
      },
      '/jobs': {
        post: {
          operationId: 'startAsyncJob',
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    jobKind: { type: 'string' },
                    locationMode: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            202: { description: 'Accepted async job' },
          },
        },
      },
      '/rate-limit': {
        post: {
          operationId: 'triggerRateLimit',
          responses: { 200: { description: 'OK' } },
        },
      },
      '/server-error': {
        post: {
          operationId: 'triggerServerError',
          responses: { 200: { description: 'OK' } },
        },
      },
      '/malformed': {
        post: {
          operationId: 'triggerMalformedJson',
          responses: { 200: { description: 'OK' } },
        },
      },
      '/timeout': {
        post: {
          operationId: 'triggerTimeout',
          responses: { 200: { description: 'OK' } },
        },
      },
      '/text': {
        get: {
          operationId: 'readText',
          parameters: [
            { name: 'large', in: 'query', required: false, schema: { type: 'string' } },
          ],
          responses: { 200: { description: 'Plain text' } },
        },
      },
    },
  };
}

function checkAuth(req, url, options, stats) {
  if (typeof options.validateBearerToken === 'function') {
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return false;
    }
    const token = authHeader.slice('Bearer '.length);
    if (!token || !options.validateBearerToken(token, req)) {
      return false;
    }
    stats.acceptedBearerTokens.push(token);
  }
  if (options.requiredBearerToken) {
    const authHeader = req.headers.authorization;
    if (authHeader !== `Bearer ${options.requiredBearerToken}`) {
      return false;
    }
    stats.acceptedBearerTokens.push(options.requiredBearerToken);
  }
  if (options.requiredApiKeyHeader) {
    const { name, value } = options.requiredApiKeyHeader;
    const actual = req.headers[String(name).toLowerCase()];
    if (actual !== value) {
      return false;
    }
  }
  if (options.requiredApiKeyQuery) {
    const { name, value } = options.requiredApiKeyQuery;
    if (url.searchParams.get(name) !== value) {
      return false;
    }
  }
  if (options.requiredBasicAuth) {
    const expected = Buffer.from(
      `${options.requiredBasicAuth.username}:${options.requiredBasicAuth.password}`,
      'utf8',
    ).toString('base64');
    if (req.headers.authorization !== `Basic ${expected}`) {
      return false;
    }
  }
  return true;
}

/**
 * Local loopback OpenAPI REST fixture server for unit & E2E tests (Phase 3C/3E/3G).
 * Never makes outbound network calls and tracks write/read/Location-follow counts.
 */
export async function startFakeOpenApiServer(options = {}) {
  const port = options.port ?? 0;
  const basePath = normalizeBasePath(options.basePath ?? '');
  const timeoutDelayMs = options.timeoutDelayMs ?? 1500;
  const spec = options.spec ?? buildFakeOpenApiSpec(options);

  const stats = {
    readCalls: 0,
    writeCalls: 0,
    locationRequests: 0,
    externalRefRequests: 0,
    callsByRoute: Object.create(null),
    lastAuthorizationHeader: null,
    acceptedBearerTokens: [],
  };

  function resetStats() {
    stats.readCalls = 0;
    stats.writeCalls = 0;
    stats.locationRequests = 0;
    stats.externalRefRequests = 0;
    stats.lastAuthorizationHeader = null;
    stats.acceptedBearerTokens.length = 0;
    for (const key of Object.keys(stats.callsByRoute)) {
      delete stats.callsByRoute[key];
    }
  }

  const sockets = new Set();
  const pendingTimers = new Set();

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const fullUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (basePath && fullUrl.pathname !== basePath && !fullUrl.pathname.startsWith(`${basePath}/`)) {
        return sendJson(res, 404, { error: 'not_found' });
      }

      const routePath = basePath
        ? fullUrl.pathname.slice(basePath.length) || '/'
        : fullUrl.pathname;

      if (method === 'GET' && routePath === '/health') {
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'GET' && routePath === '/openapi.json') {
        return sendJson(res, 200, spec);
      }
      if (method === 'GET' && routePath === '/external-ref-trap.json') {
        stats.externalRefRequests++;
        return sendJson(res, 200, { type: 'string' });
      }

      if (!checkAuth(req, fullUrl, options, stats)) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      stats.lastAuthorizationHeader =
        typeof req.headers.authorization === 'string' ? req.headers.authorization : null;

      const routeKey = `${method} ${routePath}`;
      stats.callsByRoute[routeKey] = (stats.callsByRoute[routeKey] ?? 0) + 1;
      if (method === 'GET' || method === 'HEAD') {
        stats.readCalls++;
      } else {
        stats.writeCalls++;
      }

      if (typeof options.onRequest === 'function') {
        const customHandled = await options.onRequest({
          req,
          res,
          method,
          routePath,
          url: fullUrl,
          stats,
        });
        if (customHandled === true || res.writableEnded) {
          return;
        }
      }

      if (method === 'GET' && routePath.startsWith('/jobs/')) {
        stats.locationRequests++;
        const jobId = decodeURIComponent(routePath.slice('/jobs/'.length));
        return sendJson(res, 200, { jobId, state: 'completed' });
      }

      if (method === 'GET' && (routePath === '/items' || routePath === '/items/')) {
        const q = fullUrl.searchParams.get('q')?.toLowerCase() ?? '';
        const allItems = [
          { id: 'item-1', name: 'Alpha' },
          { id: 'item-2', name: 'Beta' },
        ];
        const items = q
          ? allItems.filter((item) => item.name.toLowerCase().includes(q))
          : allItems;
        return sendJson(res, 200, { items, count: items.length });
      }

      if (method === 'POST' && (routePath === '/items' || routePath === '/items/')) {
        const body = await readJsonBody(req);
        if (body.mode === 'bad-schema') {
          return sendJson(res, 201, { unexpected: true });
        }
        if (body.mode === 'malformed') {
          res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          return res.end('{not-valid-json');
        }
        if (body.mode === 'rate-limit') {
          return sendJson(res, 429, { error: 'rate_limited' }, { 'Retry-After': '2' });
        }
        if (body.mode === 'server-error') {
          return sendJson(res, 500, { error: 'server_error' });
        }
        const name = typeof body.name === 'string' ? body.name : 'Unnamed';
        return sendJson(res, 201, {
          id: 'item-new-1',
          name,
          created: true,
        });
      }

      if (routePath.startsWith('/items/')) {
        const itemId = decodeURIComponent(routePath.slice('/items/'.length));
        if (method === 'GET') {
          if (itemId === 'missing') return sendJson(res, 404, { error: 'not_found' });
          if (itemId === 'forbidden') return sendJson(res, 403, { error: 'forbidden' });
          if (itemId === 'bad-schema') return sendJson(res, 200, { wrongField: 123 });
          if (itemId === 'malformed') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            return res.end('{broken-json');
          }
          if (itemId === 'rate-limit') return sendJson(res, 429, { error: 'rate_limited' });
          if (itemId === 'server-error') return sendJson(res, 500, { error: 'server_error' });
          if (itemId === 'large') {
            return sendJson(res, 200, {
              id: itemId,
              name: 'x'.repeat(20_000),
            });
          }
          if (itemId === 'slow') {
            await new Promise((resolve) => {
              const t = setTimeout(() => {
                pendingTimers.delete(t);
                resolve();
              }, timeoutDelayMs);
              pendingTimers.add(t);
            });
            if (res.writableEnded || res.destroyed) return;
          }
          return sendJson(res, 200, {
            id: itemId,
            name: `Item ${itemId}`,
          });
        }

        if (method === 'DELETE') {
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          return res.end();
        }
      }

      if (method === 'POST' && routePath === '/jobs') {
        const body = await readJsonBody(req);
        const addr = server.address();
        const origin = `http://127.0.0.1:${addr.port}`;
        let locationUrl = `${origin}${basePath}/jobs/job-42`;
        if (body.locationMode === 'with_secrets') {
          locationUrl = `http://user:pass@127.0.0.1:${addr.port}${basePath}/jobs/job-42?token=secret-job-tok&api_key=leak&step=1#frag`;
        } else if (body.locationMode === 'javascript_scheme') {
          locationUrl = 'javascript:alert(1)';
        } else if (body.locationMode === 'data_scheme') {
          locationUrl = 'data:text/html,<script>alert(1)</script>';
        }
        res.writeHead(202, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          Location: locationUrl,
          'Retry-After': '5',
        });
        return res.end(JSON.stringify({ queued: true }));
      }

      if (method === 'POST' && routePath === '/rate-limit') {
        return sendJson(res, 429, { error: 'too_many_requests' }, { 'Retry-After': '3' });
      }
      if (method === 'POST' && routePath === '/server-error') {
        return sendJson(res, 500, { error: 'upstream_failure' });
      }
      if (method === 'POST' && routePath === '/malformed') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end('{broken-json-response');
      }
      if (method === 'POST' && routePath === '/timeout') {
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            pendingTimers.delete(t);
            resolve();
          }, timeoutDelayMs);
          pendingTimers.add(t);
        });
        if (res.writableEnded || res.destroyed) return;
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'GET' && routePath === '/text') {
        const isLarge = fullUrl.searchParams.get('large') === '1';
        const text = isLarge ? 'a'.repeat(20_000) : 'hello plain text';
        return sendText(res, 200, text);
      }

      if (method === 'GET' && routePath === '/redirect') {
        const addr = server.address();
        res.writeHead(302, {
          Location: `http://127.0.0.1:${addr.port}${basePath}/items`,
          'Cache-Control': 'no-store',
        });
        return res.end();
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 400, { error: 'bad_request' });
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
    throw new Error('Expected TCP address for fake OpenAPI server');
  }
  const origin = `http://127.0.0.1:${addr.port}`;
  const baseUrlString = `${origin}${basePath}`;

  return {
    server,
    port: addr.port,
    origin,
    basePath,
    baseUrl: new URL(baseUrlString),
    spec,
    stats,
    resetStats,
    url: (path = '/') => {
      const normalizedPath = path.startsWith('/') ? path : `/${path}`;
      return new URL(`${baseUrlString}${normalizedPath}`);
    },
    close: () =>
      new Promise((resolve, reject) => {
        for (const t of pendingTimers) {
          clearTimeout(t);
        }
        pendingTimers.clear();
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.FAKE_OPENAPI_PORT ?? 0);
  const basePath = process.env.FAKE_OPENAPI_BASE_PATH ?? '';
  const fixture = await startFakeOpenApiServer({ port, basePath });
  process.stdout.write(
    `${JSON.stringify({ status: 'ready', port: fixture.port, origin: fixture.origin, basePath: fixture.basePath })}\n`,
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
