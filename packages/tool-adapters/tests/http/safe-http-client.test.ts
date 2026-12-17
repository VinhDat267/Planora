import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import zlib from 'node:zlib';
import { Duplex } from 'node:stream';
import { buildConnector } from 'undici';
import {
  GlobalRateLimiter,
  StepError,
  SafeHttpClient,
  createConnectorRateLimiterKey,
  isBlockedIpAddress,
  parseAddressPolicyFromEnv,
  redactUrlForLog,
  validateConnectorUrl,
  type AddressPolicyConfig,
  type ConnectAttemptInfo,
  type DnsLookupFn,
} from '../../src/index.js';

interface TestServer {
  port: number;
  url: (path?: string) => URL;
  close: () => Promise<void>;
}

async function startLoopbackServer(
  handler: http.RequestListener
): Promise<TestServer> {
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
    throw new Error('Expected TCP address from loopback test server');
  }

  return {
    port: addr.port,
    url: (path = '/') => new URL(`http://127.0.0.1:${addr.port}${path}`),
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const s of sockets) s.destroy();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const LIVE_POLICY: AddressPolicyConfig = {
  mode: 'live',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: false,
};

const SANDBOX_DEFAULT_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: false,
};

const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

describe('Task 2C: SafeHttpClient & Address Policy (SSRF / DNS Rebinding)', () => {
  const cleanupServers: Array<() => Promise<void>> = [];
  const cleanupClients: SafeHttpClient[] = [];

  afterEach(async () => {
    while (cleanupClients.length > 0) {
      await cleanupClients.pop()!.close();
    }
    while (cleanupServers.length > 0) {
      await cleanupServers.pop()!();
    }
  });

  describe('createConnectorRateLimiterKey & redactUrlForLog', () => {
    it('builds a deterministic 64-hex sha256 rate limiter key per connector and actorScope', () => {
      const k1 = createConnectorRateLimiterKey('conn-1', 'user:u1');
      const k2 = createConnectorRateLimiterKey('conn-1', 'user:u1');
      const k3 = createConnectorRateLimiterKey('conn-2', 'user:u1');
      const k4 = createConnectorRateLimiterKey('conn-1', 'org:o1');

      expect(k1).toMatch(/^[0-9a-f]{64}$/);
      expect(k1).toBe(k2);
      expect(k1).not.toBe(k3);
      expect(k1).not.toBe(k4);
    });

    it('redacts userinfo, query strings, and fragments from URLs for logging', () => {
      const url = new URL('https://alice:s3cr3t@api.example.com:8443/v1/items?api_key=super-secret-value#frag');
      expect(redactUrlForLog(url)).toBe('https://api.example.com:8443/v1/items');
      expect(redactUrlForLog('https://bob:pw@api.example.com/hook?token=abc')).toBe('https://api.example.com/hook');
      expect(redactUrlForLog('not a valid url ?api_key=leak')).not.toContain('leak');
    });
  });

  describe('parseAddressPolicyFromEnv', () => {
    it('defaults safely to sandbox with loopback disabled and parses live + allowed ports', () => {
      const defaults = parseAddressPolicyFromEnv({});
      expect(defaults.mode).toBe('sandbox');
      expect(defaults.allowSandboxLoopback).toBe(false);
      expect(defaults.allowedPorts.size).toBe(0);

      const liveWithLoopbackFlag = parseAddressPolicyFromEnv({
        RUNTIME_MODE: 'live',
        EXTERNAL_CONNECTOR_ALLOWED_PORTS: '8443, 9443',
        EXTERNAL_CONNECTOR_SANDBOX_ALLOW_LOOPBACK: 'true',
      });
      expect(liveWithLoopbackFlag.mode).toBe('live');
      expect(liveWithLoopbackFlag.allowSandboxLoopback).toBe(false);
      expect(Array.from(liveWithLoopbackFlag.allowedPorts)).toEqual([8443, 9443]);

      const sandboxLoopback = parseAddressPolicyFromEnv({
        RUNTIME_MODE: 'sandbox',
        EXTERNAL_CONNECTOR_SANDBOX_ALLOW_LOOPBACK: 'true',
      });
      expect(sandboxLoopback.mode).toBe('sandbox');
      expect(sandboxLoopback.allowSandboxLoopback).toBe(true);
    });

    it('rejects invalid TCP ports in EXTERNAL_CONNECTOR_ALLOWED_PORTS', () => {
      expect(() =>
        parseAddressPolicyFromEnv({
          RUNTIME_MODE: 'live',
          EXTERNAL_CONNECTOR_ALLOWED_PORTS: '443,notaport',
        })
      ).toThrow(/EXTERNAL_CONNECTOR_ALLOWED_PORTS/);
      expect(() =>
        parseAddressPolicyFromEnv({
          RUNTIME_MODE: 'live',
          EXTERNAL_CONNECTOR_ALLOWED_PORTS: '70000',
        })
      ).toThrow(/EXTERNAL_CONNECTOR_ALLOWED_PORTS/);
    });
  });

  describe('validateConnectorUrl & isBlockedIpAddress', () => {
    it('enforces https, no userinfo, and port rules in live mode', () => {
      expect(validateConnectorUrl('https://api.example.com/v1/data?x=1', LIVE_POLICY).hostname).toBe('api.example.com');

      const disallowedUrls = [
        'http://api.example.com/v1/data',
        'https://user:pass@api.example.com/v1/data',
        'https://user@api.example.com/v1/data',
        'https://api.example.com:8443/v1/data',
        'https://localhost/v1/data',
        'https://sub.localhost/v1/data',
        'https://0x7f000001/v1/data',
        'https://0177.0.0.1/v1/data',
        'https://2130706433/v1/data',
        'https://127.1/v1/data',
        'ftp://api.example.com/file',
        'not-a-url',
      ];

      for (const raw of disallowedUrls) {
        let caught: unknown;
        try {
          validateConnectorUrl(raw, LIVE_POLICY);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(StepError);
        const stepErr = caught as StepError;
        expect(stepErr.category).toBe('VALIDATION');
        expect(stepErr.code).toBe('EGRESS_BLOCKED');
        expect(stepErr.retryable).toBe(false);
        expect(stepErr.details?.requestSent).toBe(false);
      }

      const customPortPolicy: AddressPolicyConfig = {
        mode: 'live',
        allowedPorts: new Set([8443]),
        allowSandboxLoopback: false,
      };
      expect(validateConnectorUrl('https://api.example.com:8443/v1/data', customPortPolicy).port).toBe('8443');
    });

    it('blocks all reserved IPv4, IPv6, NAT64, 6to4, Teredo, and mapped IPv6 ranges while permitting public IPs', () => {
      const blockedIps = [
        '0.0.0.0',
        '0.255.255.255',
        '10.0.0.1',
        '10.255.255.254',
        '100.64.0.1',
        '100.127.255.254',
        '127.0.0.1',
        '127.255.255.254',
        '169.254.0.1',
        '169.254.169.254',
        '172.16.0.1',
        '172.31.255.254',
        '192.0.0.1',
        '192.0.2.1',
        '192.168.0.1',
        '198.18.0.1',
        '198.19.255.254',
        '198.51.100.1',
        '203.0.113.1',
        '224.0.0.1',
        '240.0.0.1',
        '255.255.255.255',
        '::',
        '::1',
        'fc00::1',
        'fd12:3456:789a::1',
        'fe80::1',
        'fe80::1%eth0',
        'ff02::1',
        '2001:db8::1',
        '64:ff9b::127.0.0.1',
        '64:ff9b::a9fe:a9fe',
        '64:ff9b:1::1',
        '::ffff:127.0.0.1',
        '::ffff:7f00:1',
        '::ffff:169.254.169.254',
        '::ffff:a9fe:a9fe',
        '::ffff:10.0.0.1',
        '::127.0.0.1',
        '2002:7f00:1::',
        '2001::1',
        '0177.0.0.1',
        '0x7f000001',
        '',
      ];

      for (const ip of blockedIps) {
        expect(isBlockedIpAddress(ip, LIVE_POLICY), `expected ${ip} to be blocked in live`).toBe(true);
        expect(isBlockedIpAddress(ip, SANDBOX_DEFAULT_POLICY), `expected ${ip} to be blocked in default sandbox`).toBe(true);
      }

      const publicIps = [
        '93.184.216.34',
        '1.1.1.1',
        '100.63.255.255',
        '100.128.0.1',
        '172.15.255.255',
        '172.32.0.1',
        '198.17.255.255',
        '198.20.0.1',
        '2606:4700:4700::1111',
        '2001:4860:4860::8888',
        '::ffff:93.184.216.34',
      ];

      for (const ip of publicIps) {
        expect(isBlockedIpAddress(ip, LIVE_POLICY), `expected ${ip} to be allowed in live`).toBe(false);
      }

      // Even when sandbox loopback is enabled, non-loopback private/metadata, 127.0.0.2, and mapped-IPv6 remain strictly blocked
      expect(isBlockedIpAddress('127.0.0.1', SANDBOX_LOOPBACK_POLICY)).toBe(false);
      expect(isBlockedIpAddress('::1', SANDBOX_LOOPBACK_POLICY)).toBe(false);
      expect(isBlockedIpAddress('127.0.0.2', SANDBOX_LOOPBACK_POLICY)).toBe(true);
      expect(isBlockedIpAddress('10.0.0.1', SANDBOX_LOOPBACK_POLICY)).toBe(true);
      expect(isBlockedIpAddress('169.254.169.254', SANDBOX_LOOPBACK_POLICY)).toBe(true);
      expect(isBlockedIpAddress('::ffff:127.0.0.1', SANDBOX_LOOPBACK_POLICY)).toBe(true);
      expect(isBlockedIpAddress('::ffff:7f00:1', SANDBOX_LOOPBACK_POLICY)).toBe(true);
      expect(isBlockedIpAddress('fe80::1', SANDBOX_LOOPBACK_POLICY)).toBe(true);
    });
  });

  describe('SafeHttpClient egress enforcement & socket pinning', () => {
    it('blocks all forbidden IP literals and mixed DNS results before opening any socket (connects === 0)', async () => {
      let connects = 0;
      const client = new SafeHttpClient({
        policy: LIVE_POLICY,
        connectObserver: () => {
          connects++;
        },
        lookup: async (hostname) => {
          if (hostname === 'mixed-v4.example.test') {
            return [
              { address: '93.184.216.34', family: 4 },
              { address: '10.0.0.1', family: 4 },
            ];
          }
          if (hostname === 'mixed-mapped.example.test') {
            return [
              { address: '93.184.216.34', family: 4 },
              { address: '::ffff:127.0.0.1', family: 6 },
            ];
          }
          if (hostname === 'empty.example.test') {
            return [];
          }
          return [{ address: '169.254.169.254', family: 4 }];
        },
      });
      cleanupClients.push(client);

      const blockedTargets = [
        'https://169.254.169.254/latest/meta-data/',
        'https://100.64.0.1/status',
        'https://[::1]/status',
        'https://[::]/status',
        'https://[fc00::1]/status',
        'https://[fe80::1]/status',
        'https://[ff02::1]/status',
        'https://[64:ff9b::127.0.0.1]/status',
        'https://[::ffff:127.0.0.1]/status',
        'https://[::ffff:7f00:1]/status',
        'https://[::ffff:169.254.169.254]/status',
        'https://mixed-v4.example.test/data',
        'https://mixed-mapped.example.test/data',
        'https://rebind-meta.example.test/data',
      ];

      for (const target of blockedTargets) {
        let blocked: any;
        try {
          await client.request(new URL(target), { signal: AbortSignal.timeout(1000) }, 'read');
        } catch (err) {
          blocked = err;
        }
        expect(blocked).toBeInstanceOf(StepError);
        expect(blocked.code).toBe('EGRESS_BLOCKED');
        expect(blocked.category).toBe('VALIDATION');
        expect(blocked.retryable).toBe(false);
        expect(blocked.details?.requestSent).toBe(false);
        expect(connects).toBe(0);
      }

      // Empty DNS records -> fails before socket creation
      await expect(
        client.request(new URL('https://empty.example.test/data'), { signal: AbortSignal.timeout(1000) }, 'read')
      ).rejects.toMatchObject({
        retryable: false,
        details: { requestSent: false },
      });
      expect(connects).toBe(0);
    });

    it('blocks sandbox loopback by default and permits real local loopback when explicitly enabled', async () => {
      const server = await startLoopbackServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      cleanupServers.push(server.close);

      let blockedConnects = 0;
      const defaultSandboxClient = new SafeHttpClient({
        policy: SANDBOX_DEFAULT_POLICY,
        connectObserver: () => {
          blockedConnects++;
        },
      });
      cleanupClients.push(defaultSandboxClient);

      let blocked: any;
      try {
        await defaultSandboxClient.request(server.url('/ok'), { signal: AbortSignal.timeout(1000) }, 'read');
      } catch (err) {
        blocked = err;
      }
      expect(blocked.code).toBe('EGRESS_BLOCKED');
      expect(blockedConnects).toBe(0);

      let allowedConnects = 0;
      const loopbackClient = new SafeHttpClient({
        policy: SANDBOX_LOOPBACK_POLICY,
        connectObserver: () => {
          allowedConnects++;
        },
      });
      cleanupClients.push(loopbackClient);

      const response = await loopbackClient.request(
        server.url('/ok'),
        { signal: AbortSignal.timeout(2000) },
        'read'
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.body).toBeInstanceOf(Uint8Array);
      expect(JSON.parse(Buffer.from(response.body).toString('utf8'))).toEqual({ ok: true });
      expect(allowedConnects).toBe(1);

      // Private non-loopback, 127.0.0.2, and public HTTP remain strictly blocked even with allowSandboxLoopback
      await expect(
        loopbackClient.request(new URL('http://127.0.0.2:' + server.port + '/ok'), { signal: AbortSignal.timeout(1000) }, 'read')
      ).rejects.toMatchObject({ code: 'EGRESS_BLOCKED', details: { requestSent: false } });
      await expect(
        loopbackClient.request(new URL('https://10.0.0.1/secret'), { signal: AbortSignal.timeout(1000) }, 'read')
      ).rejects.toMatchObject({ code: 'EGRESS_BLOCKED', details: { requestSent: false } });
      await expect(
        loopbackClient.request(new URL('http://93.184.216.34/plain'), { signal: AbortSignal.timeout(1000) }, 'read')
      ).rejects.toMatchObject({ code: 'EGRESS_BLOCKED', details: { requestSent: false } });
    });

    it('detects DNS rebinding across requests and pins verified IP with original TLS SNI servername', async () => {
      const server = await startLoopbackServer((_req, res) => {
        res.writeHead(200);
        res.end('ok');
      });
      cleanupServers.push(server.close);

      let dnsCall = 0;
      const attempts: ConnectAttemptInfo[] = [];
      const lookup: DnsLookupFn = async () => {
        dnsCall++;
        if (dnsCall === 1) {
          return [{ address: '127.0.0.1', family: 4 }];
        }
        return [{ address: '169.254.169.254', family: 4 }];
      };

      const client = new SafeHttpClient({
        policy: SANDBOX_LOOPBACK_POLICY,
        lookup,
        connectObserver: (info) => attempts.push(info),
      });
      cleanupClients.push(client);

      const first = await client.request(
        new URL(`http://localhost:${server.port}/step1`),
        { signal: AbortSignal.timeout(2000) },
        'read'
      );
      expect(first.status).toBe(200);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.pinnedIp).toBe('127.0.0.1');

      let rebindErr: any;
      try {
        await client.request(
          new URL(`http://localhost:${server.port}/step2`),
          { signal: AbortSignal.timeout(2000) },
          'read'
        );
      } catch (err) {
        rebindErr = err;
      }
      expect(rebindErr).toBeInstanceOf(StepError);
      expect(rebindErr.code).toBe('EGRESS_BLOCKED');
      expect(rebindErr.details?.requestSent).toBe(false);
      // Socket connect was NEVER attempted for the rebound address
      expect(attempts).toHaveLength(1);

      // Verify single-lookup IP pinning + TLS SNI servername preservation on https:
      const observedConnectParams: Array<{ hostname: string; servername?: string; protocol: string }> = [];
      let lookupCount = 0;
      const tlsPinnedClient = new SafeHttpClient({
        policy: LIVE_POLICY,
        lookup: async () => {
          lookupCount++;
          // Even if external resolver would return a blocked IP on a 2nd call,
          // SafeHttpClient must only perform 1 lookup and pin this verified IP.
          if (lookupCount === 1) return [{ address: '93.184.216.34', family: 4 }];
          return [{ address: '127.0.0.1', family: 4 }];
        },
        connector: (opts, cb) => {
          observedConnectParams.push({
            hostname: opts.hostname,
            servername: opts.servername,
            protocol: opts.protocol,
          });
          const stream = new Duplex({
            read() {},
            write(_chunk, _enc, done) {
              done();
            },
          });
          queueMicrotask(() => {
            cb(null, stream as any);
            stream.push('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
            stream.push(null);
          });
          return stream as any;
        },
      });
      cleanupClients.push(tlsPinnedClient);

      const httpsRes = await tlsPinnedClient.request(
        new URL('https://api.example.test/v1/ping'),
        { signal: AbortSignal.timeout(2000) },
        'read'
      );
      expect(httpsRes.status).toBe(200);
      expect(Buffer.from(httpsRes.body).toString('utf8')).toBe('ok');
      expect(lookupCount).toBe(1);
      expect(observedConnectParams).toEqual([
        {
          hostname: '93.184.216.34',
          servername: 'api.example.test',
          protocol: 'https:',
        },
      ]);
    });

    it('blocks public hostname DNS-rebinding or socket peer loopback IPs even when allowSandboxLoopback is true', async () => {
      const server = await startLoopbackServer((_req, res) => {
        res.writeHead(200);
        res.end('ok');
      });
      cleanupServers.push(server.close);

      let connects = 0;
      const rebindDnsClient = new SafeHttpClient({
        policy: SANDBOX_LOOPBACK_POLICY,
        lookup: async (hostname) => {
          if (hostname === 'public-rebind-v6.example') {
            return [{ address: '::1', family: 6 }];
          }
          return [{ address: '127.0.0.1', family: 4 }];
        },
        connectObserver: () => {
          connects++;
        },
      });
      cleanupClients.push(rebindDnsClient);

      for (const target of [
        'https://public-rebind.example/mcp',
        'https://public-rebind-v6.example/mcp',
      ]) {
        await expect(
          rebindDnsClient.request(new URL(target), { signal: AbortSignal.timeout(1000) }, 'read'),
        ).rejects.toMatchObject({
          category: 'VALIDATION',
          code: 'EGRESS_BLOCKED',
          retryable: false,
          details: { code: 'EGRESS_BLOCKED', requestSent: false },
        });
      }
      expect(connects).toBe(0);

      // Post-connect peer remoteAddress loopback mismatch on a public hostname is also destroyed and blocked
      let peerSocketDestroyed = false;
      const peerLoopbackClient = new SafeHttpClient({
        policy: SANDBOX_LOOPBACK_POLICY,
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        connector: (_opts, cb) => {
          const fakeSocket = new Duplex({
            read() {},
            write(_c, _e, done) {
              done();
            },
            destroy(err, done) {
              peerSocketDestroyed = true;
              done(err);
            },
          }) as Duplex & { remoteAddress?: string };
          fakeSocket.remoteAddress = '127.0.0.1';
          queueMicrotask(() => cb(null, fakeSocket as any));
          return fakeSocket as any;
        },
      });
      cleanupClients.push(peerLoopbackClient);
      await expect(
        peerLoopbackClient.request(
          new URL('https://public-rebind.example/mcp'),
          { signal: AbortSignal.timeout(1000) },
          'read',
        ),
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        code: 'EGRESS_BLOCKED',
        retryable: false,
        details: { code: 'EGRESS_BLOCKED', requestSent: false },
      });
      expect(peerSocketDestroyed).toBe(true);

      // Explicit loopback targets (http://127.0.0.1:<port> and http://localhost:<port>) still work
      const localClient = new SafeHttpClient({
        policy: SANDBOX_LOOPBACK_POLICY,
        lookup: async (hostname) => {
          if (hostname === 'localhost') {
            return [{ address: '127.0.0.1', family: 4 }];
          }
          return [{ address: hostname, family: 4 }];
        },
      });
      cleanupClients.push(localClient);

      const ipRes = await localClient.request(
        new URL(`http://127.0.0.1:${server.port}/ok`),
        { signal: AbortSignal.timeout(2000) },
        'read',
      );
      expect(ipRes.status).toBe(200);
      expect(Buffer.from(ipRes.body).toString('utf8')).toBe('ok');

      const localhostRes = await localClient.request(
        new URL(`http://localhost:${server.port}/ok`),
        { signal: AbortSignal.timeout(2000) },
        'read',
      );
      expect(localhostRes.status).toBe(200);
      expect(Buffer.from(localhostRes.body).toString('utf8')).toBe('ok');
    });

    it('blocks HTTP redirects (301/302/303/307/308) without ever hitting Location target', async () => {
      let targetHits = 0;
      const server = await startLoopbackServer((req, res) => {
        if (req.url === '/redirect-301') {
          res.writeHead(301, { Location: `http://127.0.0.1:${server.port}/secret-target` });
          res.end();
          return;
        }
        if (req.url === '/redirect-302') {
          res.writeHead(302, { Location: `http://127.0.0.1:${server.port}/secret-target` });
          res.end('redirecting');
          return;
        }
        if (req.url === '/redirect-303') {
          res.writeHead(303, { Location: `http://127.0.0.1:${server.port}/secret-target` });
          res.end();
          return;
        }
        if (req.url === '/redirect-307') {
          res.writeHead(307, { Location: `http://127.0.0.1:${server.port}/secret-target` });
          res.end();
          return;
        }
        if (req.url === '/redirect-308') {
          res.writeHead(308, { Location: `http://127.0.0.1:${server.port}/secret-target` });
          res.end();
          return;
        }
        if (req.url === '/secret-target') {
          targetHits++;
          res.writeHead(200);
          res.end('should-never-run');
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanupServers.push(server.close);

      const client = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanupClients.push(client);

      for (const path of ['/redirect-301', '/redirect-302', '/redirect-303', '/redirect-307', '/redirect-308']) {
        let caught: any;
        try {
          await client.request(server.url(path), { signal: AbortSignal.timeout(2000) }, 'read');
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(StepError);
        expect(caught.code).toBe('EGRESS_BLOCKED');
        expect(caught.category).toBe('VALIDATION');
        expect(caught.retryable).toBe(false);
        expect(caught.details?.requestSent).toBe(true);
        expect(caught.details?.redirectBlocked).toBe(true);
      }
      expect(targetHits).toBe(0);
    });

    it('cancels stream immediately when raw body or decompressed gzip bomb exceeds 2 MB cap', async () => {
      const TWO_MB = 2 * 1024 * 1024;
      let rawChunksSent = 0;
      let rawServerClosedEarly = false;

      const server = await startLoopbackServer((req, res) => {
        if (req.url === '/content-length-too-big') {
          res.writeHead(200, { 'Content-Length': String(TWO_MB + 1) });
          res.end(Buffer.alloc(16));
          return;
        }

        if (req.url === '/stream-over-2mb') {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          let sent = 0;
          let stopped = false;
          const chunk = Buffer.alloc(128 * 1024, 0x61);
          const pump = () => {
            if (stopped || res.destroyed || res.writableEnded) return;
            rawChunksSent++;
            sent += chunk.length;
            res.write(chunk);
            if (sent >= 5 * 1024 * 1024) {
              res.end();
              return;
            }
            setImmediate(pump);
          };
          req.on('close', () => {
            stopped = true;
            if (sent < 5 * 1024 * 1024) {
              rawServerClosedEarly = true;
            }
          });
          setImmediate(pump);
          return;
        }

        if (req.url === '/gzip-bomb') {
          // Small compressed payload (~3 KB) expanding to 3 MB (> 2 MB limit)
          const compressed = zlib.gzipSync(Buffer.alloc(3 * 1024 * 1024, 0x42));
          res.writeHead(200, {
            'Content-Encoding': 'gzip',
            'Content-Length': String(compressed.length),
          });
          res.end(compressed);
          return;
        }

        if (req.url === '/br-bomb') {
          const compressed = zlib.brotliCompressSync(Buffer.alloc(3 * 1024 * 1024, 0x43));
          res.writeHead(200, {
            'Content-Encoding': 'br',
            'Content-Length': String(compressed.length),
          });
          res.end(compressed);
          return;
        }

        if (req.url === '/gzip-ok') {
          const compressed = zlib.gzipSync(Buffer.from('hello-compressed'));
          res.writeHead(200, {
            'Content-Encoding': 'gzip',
            'Content-Length': String(compressed.length),
          });
          res.end(compressed);
          return;
        }

        if (req.url === '/deflate-ok') {
          const compressed = zlib.deflateSync(Buffer.from('hello-deflate'));
          res.writeHead(200, {
            'Content-Encoding': 'deflate',
            'Content-Length': String(compressed.length),
          });
          res.end(compressed);
          return;
        }

        if (req.url === '/br-ok') {
          const compressed = zlib.brotliCompressSync(Buffer.from('hello-brotli'));
          res.writeHead(200, {
            'Content-Encoding': 'br',
            'Content-Length': String(compressed.length),
          });
          res.end(compressed);
          return;
        }

        if (req.url === '/no-content') {
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.url === '/head-large' && req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Length': String(TWO_MB + 1000) });
          res.end();
          return;
        }

        if (req.url === '/chained-encoding') {
          res.writeHead(200, { 'Content-Encoding': 'gzip, gzip' });
          res.end(Buffer.from('bad'));
          return;
        }

        res.writeHead(404);
        res.end();
      });
      cleanupServers.push(server.close);

      const client = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanupClients.push(client);

      // 1. Valid compressed & zero-body responses under 2 MB succeed
      const okRes = await client.request(server.url('/gzip-ok'), { signal: AbortSignal.timeout(2000) }, 'read');
      expect(Buffer.from(okRes.body).toString('utf8')).toBe('hello-compressed');
      const deflateRes = await client.request(server.url('/deflate-ok'), { signal: AbortSignal.timeout(2000) }, 'read');
      expect(Buffer.from(deflateRes.body).toString('utf8')).toBe('hello-deflate');
      const brRes = await client.request(server.url('/br-ok'), { signal: AbortSignal.timeout(2000) }, 'read');
      expect(Buffer.from(brRes.body).toString('utf8')).toBe('hello-brotli');
      const noContentRes = await client.request(server.url('/no-content'), { signal: AbortSignal.timeout(2000) }, 'read');
      expect(noContentRes.status).toBe(204);
      expect(noContentRes.body).toHaveLength(0);
      const headRes = await client.request(server.url('/head-large'), { method: 'HEAD', signal: AbortSignal.timeout(2000) }, 'read');
      expect(headRes.status).toBe(200);
      expect(headRes.body).toHaveLength(0);

      // 2. Content-Length > 2 MB
      await expect(
        client.request(server.url('/content-length-too-big'), { signal: AbortSignal.timeout(2000) }, 'read')
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        code: 'RESPONSE_TOO_LARGE',
        retryable: false,
        details: { requestSent: true, streamCancelled: true },
      });

      // 3. Streaming wire body > 2 MB (no Content-Length) cancels early
      let streamErr: any;
      try {
        await client.request(server.url('/stream-over-2mb'), { signal: AbortSignal.timeout(5000) }, 'read');
      } catch (err) {
        streamErr = err;
      }
      expect(streamErr).toBeInstanceOf(StepError);
      expect(streamErr.code).toBe('RESPONSE_TOO_LARGE');
      expect(streamErr.details?.requestSent).toBe(true);
      const streamCancelled: boolean = Boolean(streamErr.details?.streamCancelled);
      expect(streamCancelled).toBe(true);
      await new Promise((r) => setTimeout(r, 30));
      expect(rawServerClosedEarly).toBe(true);
      expect(rawChunksSent).toBeLessThan(40); // stopped well before 5 MB

      // 4. Small gzip & brotli bombs expanding > 2 MB cancel stream immediately
      let bombErr: any;
      try {
        await client.request(server.url('/gzip-bomb'), { signal: AbortSignal.timeout(5000) }, 'read');
      } catch (err) {
        bombErr = err;
      }
      expect(bombErr).toBeInstanceOf(StepError);
      expect(bombErr.code).toBe('RESPONSE_TOO_LARGE');
      expect(bombErr.details?.requestSent).toBe(true);
      expect(bombErr.details?.streamCancelled).toBe(true);
      expect(bombErr.details?.kind).toBe('decompressed');
      expect(bombErr.details?.observedBytes).toBeGreaterThan(TWO_MB);
      expect(bombErr.details?.observedBytes).toBeLessThanOrEqual(TWO_MB + 32 * 1024);

      await expect(
        client.request(server.url('/br-bomb'), { signal: AbortSignal.timeout(5000) }, 'read')
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        code: 'RESPONSE_TOO_LARGE',
        details: { requestSent: true, streamCancelled: true },
      });

      // 5. Chained content-encoding rejected cleanly
      await expect(
        client.request(server.url('/chained-encoding'), { signal: AbortSignal.timeout(2000) }, 'read')
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        retryable: false,
        details: { requestSent: true, streamCancelled: true },
      });
    });

    it('P1-01: classifies post-dispatch write response cap, encoding, and redirect failures as UNKNOWN (never VALIDATION)', async () => {
      const TWO_MB = 2 * 1024 * 1024;
      let targetHits = 0;
      const server = await startLoopbackServer((req, res) => {
        if (req.url === '/write-cl') {
          res.writeHead(200, { 'Content-Length': String(TWO_MB + 1) });
          res.end(Buffer.alloc(16));
          return;
        }
        if (req.url === '/write-chunked') {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          const chunk = Buffer.alloc(128 * 1024, 0x77);
          let sent = 0;
          const pump = () => {
            if (res.destroyed || res.writableEnded) return;
            sent += chunk.length;
            res.write(chunk);
            if (sent >= 3 * 1024 * 1024) {
              res.end();
              return;
            }
            setImmediate(pump);
          };
          setImmediate(pump);
          return;
        }
        if (req.url === '/write-gzip-bomb') {
          const compressed = zlib.gzipSync(Buffer.alloc(3 * 1024 * 1024, 0x58));
          res.writeHead(200, {
            'Content-Encoding': 'gzip',
            'Content-Length': String(compressed.length),
          });
          res.end(compressed);
          return;
        }
        if (req.url === '/write-stacked-enc') {
          res.writeHead(200, { 'Content-Encoding': 'gzip, gzip' });
          res.end(Buffer.from('ok'));
          return;
        }
        if (req.url === '/write-unsupported-enc') {
          res.writeHead(200, { 'Content-Encoding': 'zstd' });
          res.end(Buffer.from('ok'));
          return;
        }
        if (req.url === '/write-redirect-303') {
          res.writeHead(303, { Location: `http://127.0.0.1:${server.port}/never-hit` });
          res.end();
          return;
        }
        if (req.url === '/never-hit') {
          targetHits++;
          res.writeHead(200);
          res.end('nope');
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanupServers.push(server.close);

      const client = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanupClients.push(client);

      for (const path of ['/write-cl', '/write-chunked', '/write-gzip-bomb']) {
        await expect(
          client.request(
            server.url(path),
            { method: 'POST', body: '{"op":"charge"}', signal: AbortSignal.timeout(5000) },
            'write'
          )
        ).rejects.toMatchObject({
          category: 'UNKNOWN',
          code: 'RESPONSE_TOO_LARGE',
          retryable: false,
          details: { code: 'RESPONSE_TOO_LARGE', requestSent: true, streamCancelled: true },
        });
      }

      for (const path of ['/write-stacked-enc', '/write-unsupported-enc']) {
        await expect(
          client.request(
            server.url(path),
            { method: 'POST', body: '{"op":"charge"}', signal: AbortSignal.timeout(2000) },
            'write'
          )
        ).rejects.toMatchObject({
          category: 'UNKNOWN',
          code: 'UNSUPPORTED_CONTENT_ENCODING',
          retryable: false,
          details: { code: 'UNSUPPORTED_CONTENT_ENCODING', requestSent: true, streamCancelled: true },
        });
      }

      await expect(
        client.request(
          server.url('/write-redirect-303'),
          { method: 'POST', body: '{"op":"charge"}', signal: AbortSignal.timeout(2000) },
          'write'
        )
      ).rejects.toMatchObject({
        category: 'UNKNOWN',
        code: 'EGRESS_BLOCKED',
        statusCode: 303,
        retryable: false,
        details: { code: 'EGRESS_BLOCKED', requestSent: true, redirectBlocked: true, streamCancelled: true },
      });
      expect(targetHits).toBe(0);
    });

    it('enforces required AbortSignal, real mid-flight abort, timeouts, rate limiter, Host guard, and secret redaction', async () => {
      let slowSocketClosed = false;
      const server = await startLoopbackServer((req, res) => {
        if (req.url?.startsWith('/slow')) {
          req.on('close', () => {
            slowSocketClosed = true;
          });
          res.writeHead(200);
          res.write('partial');
          return;
        }
        res.writeHead(200);
        res.end('fast');
      });
      cleanupServers.push(server.close);

      let connects = 0;
      const limiter = new GlobalRateLimiter({ maxRequests: 1, windowMs: 10_000 });
      const client = new SafeHttpClient({
        policy: SANDBOX_LOOPBACK_POLICY,
        readTimeoutMs: 80,
        writeTimeoutMs: 80,
        rateLimiter: limiter,
        rateLimitKey: createConnectorRateLimiterKey('c1', 'u1'),
        connectObserver: () => {
          connects++;
        },
      });
      cleanupClients.push(client);

      // 1. Missing signal rejected before socket
      await expect(
        client.request(server.url('/ok'), {} as any, 'read')
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        retryable: false,
        details: { requestSent: false },
      });
      expect(connects).toBe(0);

      // 2. Pre-aborted signal rejected before socket
      const preAborted = new AbortController();
      preAborted.abort(new Error('already cancelled'));
      await expect(
        client.request(server.url('/ok'), { signal: preAborted.signal }, 'read')
      ).rejects.toMatchObject({
        retryable: false,
        details: { requestSent: false },
      });
      expect(connects).toBe(0);

      // 3. Mismatched Host header rejected before socket
      await expect(
        client.request(
          server.url('/ok'),
          { signal: AbortSignal.timeout(1000), headers: { Host: '169.254.169.254' } },
          'read'
        )
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        code: 'EGRESS_BLOCKED',
        details: { requestSent: false },
      });
      expect(connects).toBe(0);

      // 4. Mid-flight abort on real slow server -> requestSent: true & secret redacted
      const midFlight = new AbortController();
      setTimeout(() => midFlight.abort(new Error('user aborted')), 25);
      let abortErr: any;
      try {
        await client.request(
          server.url('/slow?api_key=super-secret-value#frag'),
          {
            signal: midFlight.signal,
            headers: { Authorization: 'Bearer top-secret' },
          },
          'write'
        );
      } catch (err) {
        abortErr = err;
      }
      expect(abortErr).toBeInstanceOf(StepError);
      expect(abortErr.category).toBe('UNKNOWN');
      expect(abortErr.retryable).toBe(false);
      expect(abortErr.details?.requestSent).toBe(true);
      expect(JSON.stringify(abortErr)).not.toContain('super-secret-value');
      expect(JSON.stringify(abortErr)).not.toContain('top-secret');
      expect(JSON.stringify(abortErr)).not.toContain('api_key');
      expect(abortErr.message).not.toContain('super-secret-value');
      await new Promise((r) => setTimeout(r, 30));
      expect(slowSocketClosed).toBe(true);

      // 5. Second call hits client rate-limit timeout -> fails before socket creation (connects unchanged)
      const prevConnects = connects;
      await expect(
        client.request(server.url('/ok?api_key=super-secret-value'), { signal: AbortSignal.timeout(1000) }, 'read')
      ).rejects.toMatchObject({
        category: 'RATE_LIMIT',
        statusCode: 429,
        details: { requestSent: false },
      });
      expect(connects).toBe(prevConnects);

      // 5b. Blocked URL error redacts userinfo and query secrets
      let blockedUrlErr: any;
      try {
        await client.request(
          new URL('https://alice:top-secret-pw@169.254.169.254/latest?api_key=super-secret-value#frag'),
          { signal: AbortSignal.timeout(1000), headers: { Authorization: 'Bearer top-secret' } },
          'read'
        );
      } catch (err) {
        blockedUrlErr = err;
      }
      expect(blockedUrlErr).toBeInstanceOf(StepError);
      expect(blockedUrlErr.code).toBe('EGRESS_BLOCKED');
      expect(JSON.stringify(blockedUrlErr)).not.toContain('super-secret-value');
      expect(JSON.stringify(blockedUrlErr)).not.toContain('top-secret');
      expect(JSON.stringify(blockedUrlErr)).not.toContain('api_key');

      // 6. Timeout against slow server (fresh client without exhausted limiter)
      const timeoutClient = new SafeHttpClient({
        policy: SANDBOX_LOOPBACK_POLICY,
        readTimeoutMs: 60,
      });
      cleanupClients.push(timeoutClient);
      await expect(
        timeoutClient.request(
          server.url('/slow?api_key=super-secret-value'),
          { signal: AbortSignal.timeout(2000), headers: { Authorization: 'Bearer top-secret' } },
          'read'
        )
      ).rejects.toMatchObject({
        category: 'NETWORK',
        retryable: false,
        details: { requestSent: true },
      });

      // 7. Post-connect peer remoteAddress defense-in-depth check
      let peerSocketDestroyed = false;
      const peerCheckClient = new SafeHttpClient({
        policy: LIVE_POLICY,
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        connector: (_opts, cb) => {
          const fakeSocket = new Duplex({
            read() {},
            write(_c, _e, done) {
              done();
            },
            destroy(err, done) {
              peerSocketDestroyed = true;
              done(err);
            },
          }) as Duplex & { remoteAddress?: string };
          fakeSocket.remoteAddress = '169.254.169.254';
          queueMicrotask(() => cb(null, fakeSocket as any));
          return fakeSocket as any;
        },
      });
      cleanupClients.push(peerCheckClient);
      await expect(
        peerCheckClient.request(new URL('https://api.example.test/v1'), { signal: AbortSignal.timeout(1000) }, 'write')
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        code: 'EGRESS_BLOCKED',
        retryable: false,
        details: { code: 'EGRESS_BLOCKED', requestSent: false },
      });
      expect(peerSocketDestroyed).toBe(true);

      // 8. Pre-HTTP TCP connect refusal (ECONNREFUSED) on write -> NETWORK + requestSent: false
      const closedServer = await startLoopbackServer((_req, res) => res.end());
      const unusedPort = closedServer.port;
      await closedServer.close();
      const refusedClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanupClients.push(refusedClient);
      await expect(
        refusedClient.request(
          new URL(`http://127.0.0.1:${unusedPort}/write-endpoint`),
          { method: 'POST', body: 'x=1', signal: AbortSignal.timeout(2000) },
          'write'
        )
      ).rejects.toMatchObject({
        category: 'NETWORK',
        retryable: false,
        details: { requestSent: false },
      });

      // 9. Simulated TLS/connect failure before socket established on write -> NETWORK + requestSent: false
      let tlsConnectAttempts = 0;
      const tlsFailClient = new SafeHttpClient({
        policy: LIVE_POLICY,
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        connectObserver: () => {
          tlsConnectAttempts++;
        },
        connector: (_opts, cb) => {
          const err = Object.assign(new Error('Hostname/IP does not match certificate altnames'), {
            code: 'ERR_TLS_CERT_ALTNAME_INVALID',
          });
          queueMicrotask(() => cb(err, null));
        },
      });
      cleanupClients.push(tlsFailClient);
      await expect(
        tlsFailClient.request(
          new URL('https://api.example.test/write-endpoint'),
          { method: 'POST', body: 'x=1', signal: AbortSignal.timeout(2000) },
          'write'
        )
      ).rejects.toMatchObject({
        category: 'NETWORK',
        retryable: false,
        details: { requestSent: false },
      });
      expect(tlsConnectAttempts).toBe(1);

      // 10. Malformed headers (CRLF injection) return sanitized StepError without leaking secret header value
      let headerErrConnects = 0;
      const badHeaderClient = new SafeHttpClient({
        policy: LIVE_POLICY,
        connectObserver: () => {
          headerErrConnects++;
        },
      });
      cleanupClients.push(badHeaderClient);
      let badHeaderErr: any;
      try {
        await badHeaderClient.request(
          new URL('https://api.example.test/v1?api_key=query-secret'),
          {
            signal: AbortSignal.timeout(1000),
            headers: { Authorization: 'Bearer top-secret\r\nX-Injected: 1' },
          },
          'read'
        );
      } catch (err) {
        badHeaderErr = err;
      }
      expect(badHeaderErr).toBeInstanceOf(StepError);
      expect(badHeaderErr.category).toBe('VALIDATION');
      expect(badHeaderErr.retryable).toBe(false);
      expect(badHeaderErr.details?.requestSent).toBe(false);
      expect(badHeaderErr.details?.url).toBe('https://api.example.test/v1');
      expect(JSON.stringify(badHeaderErr)).not.toContain('top-secret');
      expect(JSON.stringify(badHeaderErr)).not.toContain('X-Injected');
      expect(JSON.stringify(badHeaderErr)).not.toContain('query-secret');
      expect(headerErrConnects).toBe(0);

      // 11. Effective timeout is forwarded to buildConnector (honors writeTimeoutMs / timeoutMs up to 30s)
      const capturedBuildOpts: Array<buildConnector.BuildOptions | undefined> = [];
      const timeoutForwardClient = new SafeHttpClient({
        policy: SANDBOX_LOOPBACK_POLICY,
        writeTimeoutMs: 25_000,
        buildConnector: (opts) => {
          capturedBuildOpts.push(opts);
          return buildConnector(opts);
        },
      });
      cleanupClients.push(timeoutForwardClient);
      const okWriteRes = await timeoutForwardClient.request(
        server.url('/ok'),
        { method: 'POST', body: 'hi', signal: AbortSignal.timeout(2000) },
        'write'
      );
      expect(okWriteRes.status).toBe(200);
      expect(capturedBuildOpts).toHaveLength(1);
      expect(capturedBuildOpts[0]?.timeout).toBe(25_000);
      expect(capturedBuildOpts[0]?.autoSelectFamily).toBe(false);
    });
  });

  describe('P1-02: SafeHttpClient.requestStream (SSE Streaming)', () => {
    it('delivers SSE chunks incrementally before server closes connection and aborts stream cleanly', async () => {
      let releaseSecondChunk: (() => void) | null = null;
      const secondChunkReady = new Promise<void>((resolve) => {
        releaseSecondChunk = resolve;
      });
      let serverSawClose = false;

      const server = await startLoopbackServer(async (req, res) => {
        if (req.url === '/sse-incremental') {
          req.on('close', () => {
            serverSawClose = true;
          });
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write('event: message\ndata: {"seq":1}\n\n');
          await secondChunkReady;
          if (!res.destroyed && !res.writableEnded) {
            res.write('event: message\ndata: {"seq":2}\n\n');
          }
          // Intentionally keep stream open to verify client abort() closes cleanly without waiting for EOF
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanupServers.push(server.close);

      let connects = 0;
      const client = new SafeHttpClient({
        policy: SANDBOX_LOOPBACK_POLICY,
        connectObserver: () => {
          connects++;
        },
      });
      cleanupClients.push(client);

      const received: string[] = [];
      const result = await client.requestStream(
        server.url('/sse-incremental'),
        { method: 'POST', body: '{"jsonrpc":"2.0"}', signal: AbortSignal.timeout(2000), effect: 'read' },
        async (streamRes) => {
          expect(streamRes.status).toBe(200);
          expect(streamRes.headers.get('content-type')).toBe('text/event-stream');
          const decoder = new TextDecoder();
          for await (const chunk of streamRes.chunks) {
            expect(chunk).toBeInstanceOf(Uint8Array);
            const text = decoder.decode(chunk, { stream: true });
            received.push(text);
            if (received.length === 1) {
              expect(text).toContain('{"seq":1}');
              releaseSecondChunk?.();
            }
            if (received.join('').includes('{"seq":2}')) {
              streamRes.abort();
              break;
            }
          }
          return received.join('');
        },
      );

      expect(result).toContain('{"seq":1}');
      expect(result).toContain('{"seq":2}');
      expect(connects).toBe(1);
      await new Promise((r) => setTimeout(r, 30));
      expect(serverSawClose).toBe(true);
    });

    it('cancels SSE stream mid-flight when raw or gzipped stream exceeds 2 MB and maps write to UNKNOWN', async () => {
      const TWO_MB = 2 * 1024 * 1024;
      let rawChunksSent = 0;
      let rawServerClosedEarly = false;

      const server = await startLoopbackServer((req, res) => {
        if (req.url === '/sse-over-2mb') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('event: message\ndata: {"ok":true}\n\n');
          let sent = 30;
          let stopped = false;
          const chunk = `data: ${'a'.repeat(128 * 1024)}\n\n`;
          const pump = () => {
            if (stopped || res.destroyed || res.writableEnded) return;
            rawChunksSent++;
            sent += Buffer.byteLength(chunk, 'utf8');
            res.write(chunk);
            if (sent >= 5 * 1024 * 1024) {
              res.end();
              return;
            }
            setImmediate(pump);
          };
          req.on('close', () => {
            stopped = true;
            if (sent < 5 * 1024 * 1024) {
              rawServerClosedEarly = true;
            }
          });
          setImmediate(pump);
          return;
        }

        if (req.url === '/sse-gzip-bomb') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Content-Encoding': 'gzip',
          });
          const gzip = zlib.createGzip();
          gzip.pipe(res);
          gzip.write('event: message\ndata: {"init":1}\n\n', () => {
            gzip.flush(zlib.constants.Z_SYNC_FLUSH, () => {
              const bigBlock = `data: ${'b'.repeat(3 * 1024 * 1024)}\n\n`;
              gzip.end(bigBlock);
            });
          });
          return;
        }

        if (req.url === '/sse-stacked-encoding') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Encoding': 'gzip, br' });
          res.end('data: bad\n\n');
          return;
        }

        if (req.url === '/sse-redirect') {
          res.writeHead(302, { Location: `http://127.0.0.1:${server.port}/never` });
          res.end();
          return;
        }

        res.writeHead(404);
        res.end();
      });
      cleanupServers.push(server.close);

      const client = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanupClients.push(client);

      // 1. Read SSE > 2 MB -> VALIDATION, streamCancelled: true, initial chunk received before abort
      let readChunksObserved = 0;
      let rawReadErr: any;
      try {
        await client.requestStream(
          server.url('/sse-over-2mb'),
          { signal: AbortSignal.timeout(5000), effect: 'read' },
          async (streamRes) => {
            for await (const chunk of streamRes.chunks) {
              if (chunk.byteLength > 0) readChunksObserved++;
            }
          },
        );
      } catch (err) {
        rawReadErr = err;
      }
      expect(readChunksObserved).toBeGreaterThanOrEqual(1);
      expect(rawReadErr).toBeInstanceOf(StepError);
      expect(rawReadErr.category).toBe('VALIDATION');
      expect(rawReadErr.code).toBe('RESPONSE_TOO_LARGE');
      expect(rawReadErr.retryable).toBe(false);
      expect(rawReadErr.details?.requestSent).toBe(true);
      expect(rawReadErr.details?.streamCancelled).toBe(true);
      await new Promise((r) => setTimeout(r, 30));
      expect(rawServerClosedEarly).toBe(true);
      expect(rawChunksSent).toBeLessThan(40);

      // 2. Write SSE > 2 MB -> UNKNOWN, streamCancelled: true
      await expect(
        client.requestStream(
          server.url('/sse-over-2mb'),
          { method: 'POST', body: '{"op":"write"}', signal: AbortSignal.timeout(5000), effect: 'write' },
          async (streamRes) => {
            for await (const _chunk of streamRes.chunks) {
              // drain until cap
            }
          },
        ),
      ).rejects.toMatchObject({
        category: 'UNKNOWN',
        code: 'RESPONSE_TOO_LARGE',
        retryable: false,
        details: { code: 'RESPONSE_TOO_LARGE', requestSent: true, streamCancelled: true },
      });

      // 3. Gzip SSE bomb > 2 MB -> decompressed limit enforced incrementally
      let gzipFirstChunk = '';
      let gzipErr: any;
      try {
        await client.requestStream(
          server.url('/sse-gzip-bomb'),
          { method: 'POST', body: '{"op":"write"}', signal: AbortSignal.timeout(5000), effect: 'write' },
          async (streamRes) => {
            const decoder = new TextDecoder();
            for await (const chunk of streamRes.chunks) {
              if (!gzipFirstChunk) {
                gzipFirstChunk = decoder.decode(chunk, { stream: true });
              }
            }
          },
        );
      } catch (err) {
        gzipErr = err;
      }
      expect(gzipFirstChunk).toContain('{"init":1}');
      expect(gzipErr).toBeInstanceOf(StepError);
      expect(gzipErr.category).toBe('UNKNOWN');
      expect(gzipErr.code).toBe('RESPONSE_TOO_LARGE');
      expect(gzipErr.details?.requestSent).toBe(true);
      expect(gzipErr.details?.streamCancelled).toBe(true);
      expect(gzipErr.details?.kind).toBe('decompressed');
      expect(gzipErr.details?.observedBytes).toBeGreaterThan(TWO_MB);

      // 4. Stacked encoding & redirect on write stream -> UNKNOWN
      await expect(
        client.requestStream(
          server.url('/sse-stacked-encoding'),
          { method: 'POST', body: '{}', signal: AbortSignal.timeout(2000), effect: 'write' },
          async () => {},
        ),
      ).rejects.toMatchObject({
        category: 'UNKNOWN',
        code: 'UNSUPPORTED_CONTENT_ENCODING',
        details: { requestSent: true, streamCancelled: true },
      });

      await expect(
        client.requestStream(
          server.url('/sse-redirect'),
          { method: 'POST', body: '{}', signal: AbortSignal.timeout(2000), effect: 'write' },
          async () => {},
        ),
      ).rejects.toMatchObject({
        category: 'UNKNOWN',
        code: 'EGRESS_BLOCKED',
        details: { requestSent: true, redirectBlocked: true, streamCancelled: true },
      });
    });

    it('shares SSRF/rate-limiter/Host guards and mid-stream AbortSignal cleanup with request()', async () => {
      let streamClosed = false;
      const server = await startLoopbackServer((req, res) => {
        if (req.url?.startsWith('/slow-sse')) {
          req.on('close', () => {
            streamClosed = true;
          });
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('event: message\ndata: {"partial":true}\n\n');
          return;
        }
        res.writeHead(200);
        res.end('ok');
      });
      cleanupServers.push(server.close);

      let connects = 0;
      const limiter = new GlobalRateLimiter({ maxRequests: 1, windowMs: 10_000 });
      const client = new SafeHttpClient({
        policy: SANDBOX_LOOPBACK_POLICY,
        rateLimiter: limiter,
        rateLimitKey: createConnectorRateLimiterKey('c-stream', 'u1'),
        connectObserver: () => {
          connects++;
        },
      });
      cleanupClients.push(client);

      // Egress block before socket
      await expect(
        client.requestStream(
          new URL('https://169.254.169.254/latest'),
          { signal: AbortSignal.timeout(1000) },
          async () => {},
        ),
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        code: 'EGRESS_BLOCKED',
        details: { requestSent: false },
      });
      expect(connects).toBe(0);

      // Host mismatch blocked before socket
      await expect(
        client.requestStream(
          server.url('/ok'),
          { signal: AbortSignal.timeout(1000), headers: { Host: '10.0.0.1' } },
          async () => {},
        ),
      ).rejects.toMatchObject({
        category: 'VALIDATION',
        code: 'EGRESS_BLOCKED',
        details: { requestSent: false },
      });
      expect(connects).toBe(0);

      // Mid-stream abort on write -> UNKNOWN + requestSent: true + secret redacted + socket destroyed
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error('cancelled mid stream')), 30);
      let abortErr: any;
      try {
        await client.requestStream(
          server.url('/slow-sse?api_key=super-secret-stream'),
          {
            method: 'POST',
            body: '{}',
            signal: ac.signal,
            headers: { Authorization: 'Bearer stream-secret' },
            effect: 'write',
          },
          async (streamRes) => {
            for await (const _chunk of streamRes.chunks) {
              // wait for abort
            }
          },
        );
      } catch (err) {
        abortErr = err;
      }
      expect(abortErr).toBeInstanceOf(StepError);
      expect(abortErr.category).toBe('UNKNOWN');
      expect(abortErr.retryable).toBe(false);
      expect(abortErr.details?.requestSent).toBe(true);
      expect(JSON.stringify(abortErr)).not.toContain('super-secret-stream');
      expect(JSON.stringify(abortErr)).not.toContain('stream-secret');
      await new Promise((r) => setTimeout(r, 30));
      expect(streamClosed).toBe(true);

      // Second request hits client rate-limit timeout before connect
      const prevConnects = connects;
      await expect(
        client.requestStream(
          server.url('/ok'),
          { signal: AbortSignal.timeout(1000), timeoutMs: 80 },
          async () => {},
        ),
      ).rejects.toMatchObject({
        category: 'RATE_LIMIT',
        statusCode: 429,
        details: { requestSent: false },
      });
      expect(connects).toBe(prevConnects);

      // Slow SSE timeout on write -> UNKNOWN, requestSent: true, socket closed
      streamClosed = false;
      const timeoutClient = new SafeHttpClient({
        policy: SANDBOX_LOOPBACK_POLICY,
        writeTimeoutMs: 70,
      });
      cleanupClients.push(timeoutClient);
      await expect(
        timeoutClient.requestStream(
          server.url('/slow-sse'),
          { method: 'POST', body: '{}', signal: AbortSignal.timeout(2000), effect: 'write' },
          async (streamRes) => {
            for await (const _chunk of streamRes.chunks) {
              // block until timeout
            }
          },
        ),
      ).rejects.toMatchObject({
        category: 'UNKNOWN',
        retryable: false,
        details: { requestSent: true, timedOut: true },
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(streamClosed).toBe(true);

      // Consumer error thrown inside onResponse cleans up socket and propagates original error
      streamClosed = false;
      await expect(
        timeoutClient.requestStream(
          server.url('/slow-sse'),
          { signal: AbortSignal.timeout(2000), effect: 'read' },
          async () => {
            throw new Error('consumer-boom');
          },
        ),
      ).rejects.toThrow('consumer-boom');
      await new Promise((r) => setTimeout(r, 30));
      expect(streamClosed).toBe(true);
    });
  });
});
