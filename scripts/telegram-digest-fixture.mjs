import { createServer } from 'node:http';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

/** Loopback Telegram Bot API fixture for sandbox browser E2E. */
export async function startTelegramDigestFixture() {
  const worker = new Worker(new URL(import.meta.url));
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error('Telegram digest fixture readiness timeout'));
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

async function serveTelegramDigestFixture() {
  let nextMessageId = 1001;
  const sends = [];
  const chats = new Map([
    ['-100999888', { id: -100999888, title: 'Nhóm Kỹ Thuật ATI', type: 'supergroup' }],
    ['555111222', { id: 555111222, title: 'Personal DM', type: 'private' }],
  ]);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture');
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('Content-Type', 'application/json');
    const reply = (status, value) => {
      res.writeHead(status);
      res.end(JSON.stringify(value));
    };

    if (url.pathname === '/_fixture/state' && req.method === 'GET') {
      return reply(200, { sendCalls: sends.length, sends });
    }
    if (url.pathname === '/_fixture/reset' && req.method === 'POST') {
      sends.length = 0;
      nextMessageId = 1001;
      return reply(200, { ok: true });
    }

    const match = /^\/bot[^/]+\/([A-Za-z]+)$/.exec(url.pathname);
    if (!match) return reply(404, { ok: false, description: 'Not Found' });
    const method = match[1];
    let payload = {};
    if (body) {
      try {
        payload = JSON.parse(body);
      } catch {
        payload = Object.fromEntries(new URLSearchParams(body).entries());
      }
    }

    if (method === 'getMe') {
      return reply(200, {
        ok: true,
        result: { id: 777000, is_bot: true, first_name: 'Planora Fixture Bot', username: 'planora_fixture_bot' },
      });
    }
    if (method === 'getChat') {
      const chatId = String(payload.chat_id ?? url.searchParams.get('chat_id') ?? '');
      const chat = chats.get(chatId);
      if (!chat) return reply(400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' });
      return reply(200, { ok: true, result: chat });
    }
    if (method === 'getChatMember') {
      return reply(200, { ok: true, result: { status: 'member', user: { id: Number(payload.user_id ?? 1), is_bot: false } } });
    }
    if (method === 'sendMessage') {
      const chatId = String(payload.chat_id ?? '');
      const chat = chats.get(chatId) ?? { id: Number(chatId) || chatId, title: 'Fixture Chat', type: 'private' };
      const messageId = nextMessageId++;
      const entry = {
        messageId,
        externalId: String(messageId),
        chatId,
        text: String(payload.text ?? ''),
      };
      sends.push(entry);
      return reply(200, {
        ok: true,
        result: {
          message_id: messageId,
          chat,
          date: Math.floor(Date.now() / 1000),
          text: entry.text,
        },
      });
    }
    return reply(404, { ok: false, description: `Unsupported method ${method}` });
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
  const srv = await serveTelegramDigestFixture();
  parentPort.postMessage({ origin: srv.origin });
}
