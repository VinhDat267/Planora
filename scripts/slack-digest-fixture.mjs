import { createServer } from 'node:http';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

const DEFAULT_CHANNELS = [
  { id: 'C01GENERAL', name: 'general', is_private: false, is_member: true, is_archived: false },
  { id: 'C01ATITEST', name: 'ati-test', is_private: false, is_member: true, is_archived: false },
];

/** Loopback Slack Web API fixture for V1 generic digest browser E2E tests. Never calls real Slack. */
export async function startSlackDigestFixture() {
  const worker = new Worker(new URL(import.meta.url));
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error('Slack digest fixture readiness timeout'));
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

async function serveSlackDigestFixture() {
  let sendCalls = 0;
  let posts = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    res.setHeader('Content-Type', 'application/json');
    const reply = (status, value) => {
      res.writeHead(status);
      res.end(JSON.stringify(value));
    };

    if (url.pathname === '/_fixture/state' && req.method === 'GET') {
      return reply(200, { sendCalls, posts });
    }
    if (url.pathname === '/_fixture/reset' && req.method === 'POST') {
      sendCalls = 0;
      posts = [];
      return reply(200, { ok: true });
    }

    if (url.pathname === '/conversations.list' && req.method === 'GET') {
      return reply(200, {
        ok: true,
        channels: DEFAULT_CHANNELS,
        response_metadata: { next_cursor: '' },
      });
    }

    if (url.pathname === '/conversations.info' && req.method === 'GET') {
      const channelId = url.searchParams.get('channel') ?? '';
      const ch = DEFAULT_CHANNELS.find((c) => c.id === channelId);
      if (!ch) {
        return reply(200, { ok: false, error: 'channel_not_found' });
      }
      return reply(200, { ok: true, channel: ch });
    }

    if (url.pathname === '/chat.getPermalink' && req.method === 'GET') {
      const channel = url.searchParams.get('channel') ?? '';
      const messageTs = url.searchParams.get('message_ts') ?? '';
      return reply(200, {
        ok: true,
        permalink: `https://sandbox.slack.com/archives/${encodeURIComponent(channel)}/p${messageTs.replace('.', '')}`,
      });
    }

    if (url.pathname === '/chat.postMessage' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      let parsed = {};
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      if (contentType.includes('application/x-www-form-urlencoded')) {
        parsed = Object.fromEntries(new URLSearchParams(body).entries());
      } else {
        try {
          parsed = JSON.parse(body);
        } catch {
          return reply(400, { ok: false, error: 'invalid_json' });
        }
      }
      const channel = String(parsed.channel ?? '').trim();
      if (!DEFAULT_CHANNELS.some((c) => c.id === channel)) {
        return reply(200, { ok: false, error: 'channel_not_found' });
      }
      sendCalls += 1;
      const ts = `${Math.floor(Date.now() / 1000)}.${String(sendCalls).padStart(6, '0')}`;
      const externalId = `slack:${channel}:${ts}`;
      posts.push({
        channel,
        ts,
        externalId,
        text: String(parsed.text ?? ''),
        blocks: parsed.blocks ?? null,
      });
      return reply(200, { ok: true, channel, ts });
    }

    return reply(404, { ok: false, error: 'unknown_method' });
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
  const fixture = await serveSlackDigestFixture();
  parentPort.postMessage({ origin: fixture.origin });
}
