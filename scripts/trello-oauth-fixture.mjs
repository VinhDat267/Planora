import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

/** Trello OAuth + REST setup fixture only; never calls real Trello/Atlassian. */
export async function startTrelloOAuthFixture({ redirectUri }) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { redirectUri } });
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error('Trello fixture readiness timeout'));
    }, 10_000);
    worker.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    worker.once('message', (value) => {
      clearTimeout(timer);
      resolve(value.origin);
    });
  });
  return { origin, stop: () => worker.terminate() };
}

async function serveTrelloOAuthFixture({ redirectUri }) {
  const codes = new Set();
  const refreshTokens = new Map();
  const accessTokens = new Map();
  const workspaces = [
    { id: 'ws-1', name: 'Engineering Workspace', displayName: 'Engineering Workspace' },
  ];
  const boards = [
    { id: 'b1', name: 'Sprint Board', idOrganization: 'ws-1', closed: false, member: true },
    { id: 'b2', name: 'Bug Tracker', idOrganization: 'ws-1', closed: false, member: true },
    { id: 'board_frontend', name: 'Frontend', idOrganization: 'ws-1', closed: false, member: true },
  ];
  const state = { tokenExchanges: 0, refreshCalls: 0, apiCalls: 0 };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    if (url.pathname === '/authorize' && req.method === 'GET') {
      const requestedRedirect = url.searchParams.get('redirect_uri') ?? '';
      const isNativeDedicated =
        /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/connections\/native\/trello\/[0-9a-f]{16}\/callback$/i.test(
          requestedRedirect,
        );
      const allowedRedirect = requestedRedirect === redirectUri || isNativeDedicated;
      if (
        url.searchParams.get('client_id') !== 'trello-fixture-client' ||
        !allowedRedirect ||
        url.searchParams.get('code_challenge_method') !== 'S256' ||
        url.searchParams.get('prompt') !== 'consent'
      ) {
        res.writeHead(400);
        res.end('invalid_authorize_request');
        return;
      }
      const code = 'tr-fixture-code-' + randomBytes(12).toString('hex');
      codes.add(code);
      const back = new URL(requestedRedirect);
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      res.writeHead(302, { Location: back.href });
      res.end();
      return;
    }

    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('Content-Type', 'application/json');
    const reply = (status, value) => {
      res.writeHead(status);
      res.end(JSON.stringify(value));
    };

    if (url.pathname === '/_fixture/state' && req.method === 'GET') {
      return reply(200, state);
    }
    if (url.pathname === '/_fixture/reset' && req.method === 'POST') {
      state.tokenExchanges = 0;
      state.refreshCalls = 0;
      state.apiCalls = 0;
      return reply(200, { ok: true });
    }

    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      let parsed = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        return reply(400, { error: 'invalid_request' });
      }
      if (
        parsed.client_id !== 'trello-fixture-client' ||
        parsed.client_secret !== 'trello-fixture-secret'
      ) {
        return reply(401, { error: 'invalid_client' });
      }
      if (parsed.grant_type === 'authorization_code') {
        if (!codes.has(parsed.code)) {
          return reply(400, { error: 'invalid_grant' });
        }
        codes.delete(parsed.code);
        state.tokenExchanges += 1;
        const access = 'tr_access_' + randomBytes(12).toString('hex');
        const refresh = 'tr_refresh_' + randomBytes(12).toString('hex');
        accessTokens.set(access, { id: 'tr-member-1', username: 'trello_pilot' });
        refreshTokens.set(refresh, { id: 'tr-member-1', username: 'trello_pilot' });
        return reply(200, {
          access_token: access,
          refresh_token: refresh,
          expires_in: 3600,
          token_type: 'Bearer',
        });
      }
      if (parsed.grant_type === 'refresh_token') {
        const user =
          parsed.refresh_token === 'tr_admin_fixture_refresh'
            ? { id: 'tr-admin-1', username: 'admin_trello' }
            : refreshTokens.get(parsed.refresh_token);
        if (!user) {
          return reply(400, { error: 'invalid_grant' });
        }
        if (parsed.refresh_token !== 'tr_admin_fixture_refresh') {
          refreshTokens.delete(parsed.refresh_token);
        }
        state.refreshCalls += 1;
        const access = 'tr_access_' + randomBytes(12).toString('hex');
        const refresh = 'tr_refresh_' + randomBytes(12).toString('hex');
        accessTokens.set(access, user);
        refreshTokens.set(refresh, user);
        return reply(200, {
          access_token: access,
          refresh_token: refresh,
          expires_in: 3600,
          token_type: 'Bearer',
        });
      }
      return reply(400, { error: 'unsupported_grant_type' });
    }

    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '';
    const member =
      token === 'tr_admin_fixture_access'
        ? { id: 'tr-admin-1', username: 'admin_trello' }
        : accessTokens.get(token);
    if (!member) {
      return reply(401, { error: 'unauthorized' });
    }

    state.apiCalls += 1;
    if (url.pathname === '/members/me' && req.method === 'GET') {
      return reply(200, member);
    }
    if (url.pathname === '/members/me/organizations' && req.method === 'GET') {
      return reply(200, workspaces);
    }
    if (url.pathname === '/members/me/boards' && req.method === 'GET') {
      return reply(200, boards);
    }
    return reply(404, { error: 'not_found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    stop: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

if (!isMainThread) {
  const srv = await serveTrelloOAuthFixture(workerData);
  parentPort.postMessage({ origin: srv.origin });
}
