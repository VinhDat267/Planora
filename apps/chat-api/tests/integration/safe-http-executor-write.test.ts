import http from 'node:http';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { SafeHttpClient, type AddressPolicyConfig } from '@wap/tool-adapters';
import { ExecutionController, StepRunner } from '@wap/executor';
import type { PinnedStepPolicy, PlanStep, ToolDefinition } from '@wap/tool-schemas';

const TWO_MB = 2 * 1024 * 1024;
const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowSandboxLoopback: true,
};

const billingRefundTool: ToolDefinition = {
  name: 'ext.billing.refund',
  service: 'external',
  description: 'Issue external refund',
  sideEffect: 'write',
  riskLevel: 'high',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1 },
      invoiceId: { type: 'string', minLength: 1 },
    },
    required: ['path', 'invoiceId'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      status: { type: 'number' },
      body: { type: 'string' },
    },
    required: ['status', 'body'],
  },
};

const billingLookupTool: ToolDefinition = {
  name: 'ext.billing.lookup',
  service: 'external',
  description: 'Lookup external billing record',
  sideEffect: 'read',
  riskLevel: 'low',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', minLength: 1 },
    },
    required: ['path'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      status: { type: 'number' },
      body: { type: 'string' },
    },
    required: ['status', 'body'],
  },
};

const runtimeCatalog = new Map<string, ToolDefinition>([
  [billingRefundTool.name, billingRefundTool],
  [billingLookupTool.name, billingLookupTool],
]);

interface LoopbackServer {
  port: number;
  url: (path: string) => URL;
  close: () => Promise<void>;
}

async function startLoopbackServer(handler: http.RequestListener): Promise<LoopbackServer> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind loopback server');
  }
  return {
    port: addr.port,
    url: (path: string) => new URL(`http://127.0.0.1:${addr.port}${path}`),
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('P1-01 integration: SafeHttpClient -> StepRunner -> ExecutionController write safety', () => {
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

  it('prevents duplicate POST writes by transitioning post-dispatch oversized/redirect/encoding/reset responses to unknown -> reconciliation_required', async () => {
    const postCounts = new Map<string, number>();
    let redirectTargetHits = 0;

    const server = await startLoopbackServer((req, res) => {
      const reqPath = req.url ?? '/';
      if (req.method === 'POST') {
        postCounts.set(reqPath, (postCounts.get(reqPath) ?? 0) + 1);
      }

      if (reqPath === '/normal-ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ refunded: true }));
        return;
      }

      if (reqPath === '/content-length-over-2mb') {
        res.writeHead(200, { 'Content-Length': String(TWO_MB + 1) });
        res.end(Buffer.alloc(32));
        return;
      }

      if (reqPath === '/chunked-over-2mb') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        const chunk = Buffer.alloc(128 * 1024, 0x61);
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

      if (reqPath === '/gzip-over-2mb') {
        const compressed = zlib.gzipSync(Buffer.alloc(3 * 1024 * 1024, 0x42));
        res.writeHead(200, {
          'Content-Encoding': 'gzip',
          'Content-Length': String(compressed.length),
        });
        res.end(compressed);
        return;
      }

      if (reqPath === '/redirect-303') {
        res.writeHead(303, { Location: `http://127.0.0.1:${server.port}/redirect-target` });
        res.end();
        return;
      }

      if (reqPath === '/redirect-target') {
        redirectTargetHits++;
        res.writeHead(200);
        res.end('should-never-run');
        return;
      }

      if (reqPath === '/stacked-encoding') {
        res.writeHead(200, { 'Content-Encoding': 'gzip, gzip' });
        res.end(Buffer.from('ignored'));
        return;
      }

      if (reqPath === '/disconnect-reset') {
        res.writeHead(200, { 'Content-Length': '1024' });
        res.write('partial');
        setTimeout(() => req.socket.destroy(), 10);
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });
    cleanupServers.push(server.close);

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanupClients.push(httpClient);

    const runScenario = async (
      stepId: string,
      tool: 'ext.billing.refund' | 'ext.billing.lookup',
      args: Record<string, unknown>,
      overrideUrl?: URL,
    ) => {
      const sideEffect = tool === 'ext.billing.refund' ? 'write' : 'read';
      const stepPolicies: Record<string, PinnedStepPolicy> = {
        [stepId]: {
          toolName: tool,
          sideEffect,
          requiresApproval: true,
          riskLevel: sideEffect === 'write' ? 'high' : 'low',
          pluginId: 'external',
          bindingKey: 'ext:11111111-1111-4111-8111-111111111111',
          approvedDefinitionHash: 'a'.repeat(64),
        },
      };

      const runner = new StepRunner({
        catalog: runtimeCatalog,
        stepPolicies,
        getBoundAdapter: async () => ({
          execute: async (_toolName, resolvedArgs: any, opts?: { signal?: AbortSignal }) => {
            const targetUrl = overrideUrl ?? server.url(resolvedArgs.path);
            const resp = await httpClient.request(
              targetUrl,
              {
                method: sideEffect === 'write' ? 'POST' : 'GET',
                ...(sideEffect === 'write' ? { body: JSON.stringify({ invoiceId: resolvedArgs.invoiceId }) } : {}),
                signal: opts?.signal ?? AbortSignal.timeout(5000),
              },
              sideEffect,
            );
            return {
              status: resp.status,
              body: Buffer.from(resp.body).toString('utf8'),
            };
          },
        }),
      });

      const steps: PlanStep[] = [
        {
          id: stepId,
          tool,
          description: `Scenario ${stepId}`,
          args,
          dependsOn: [],
        },
      ];

      const controller = new ExecutionController({ runner, steps });
      const summary = await controller.runUntilPause();
      return { controller, summary, stepState: controller.getStepState(stepId)! };
    };

    // 1. Normal 200 POST -> completed, 1 POST
    const okRun = await runScenario('s_ok', 'ext.billing.refund', { path: '/normal-ok', invoiceId: 'inv_ok' });
    expect(okRun.summary.status).toBe('completed');
    expect(okRun.stepState.status).toBe('succeeded');
    expect(postCounts.get('/normal-ok')).toBe(1);

    // 2. Every ambiguous post-dispatch write failure -> unknown + reconciliation_required + retry blocked + exactly 1 POST
    for (const [label, path, expectedCode] of [
      ['cl', '/content-length-over-2mb', 'RESPONSE_TOO_LARGE'],
      ['chunked', '/chunked-over-2mb', 'RESPONSE_TOO_LARGE'],
      ['gzip', '/gzip-over-2mb', 'RESPONSE_TOO_LARGE'],
      ['redirect', '/redirect-303', 'EGRESS_BLOCKED'],
      ['encoding', '/stacked-encoding', 'UNSUPPORTED_CONTENT_ENCODING'],
      ['reset', '/disconnect-reset', undefined],
    ] as const) {
      const res = await runScenario(`s_${label}`, 'ext.billing.refund', { path, invoiceId: `inv_${label}` });
      expect(res.summary.status, label).toBe('reconciliation_required');
      expect(res.stepState.status, label).toBe('unknown');
      expect(res.stepState.error?.category, label).toBe('UNKNOWN');
      expect(res.stepState.error?.details?.requestSent, label).toBe(true);
      if (expectedCode) {
        expect(res.stepState.error?.details?.code, label).toBe(expectedCode);
      }
      await expect(res.controller.retryStep(`s_${label}`), `${label} retry blocked`).rejects.toThrow(
        /outcome is known/i,
      );
      expect(postCounts.get(path), `${label} total POST`).toBe(1);
    }
    expect(redirectTargetHits).toBe(0);

    // 3. Contrast control: read tool exceeding 2 MB stays failed + partial + VALIDATION (retry allowed)
    const readRes = await runScenario('s_read_big', 'ext.billing.lookup', { path: '/content-length-over-2mb' });
    expect(readRes.summary.status).toBe('partial');
    expect(readRes.stepState.status).toBe('failed');
    expect(readRes.stepState.error?.category).toBe('VALIDATION');
    expect(readRes.stepState.error?.details?.code).toBe('RESPONSE_TOO_LARGE');

    // 4. Contrast control: pre-dispatch SSRF block on write stays failed + partial + requestSent: false (0 POST)
    const blockedRes = await runScenario(
      's_ssrf_write',
      'ext.billing.refund',
      { path: '/never', invoiceId: 'inv_ssrf' },
      new URL('https://169.254.169.254/latest/meta-data'),
    );
    expect(blockedRes.summary.status).toBe('partial');
    expect(blockedRes.stepState.status).toBe('failed');
    expect(blockedRes.stepState.error?.category).toBe('VALIDATION');
    expect(blockedRes.stepState.error?.details?.requestSent).toBe(false);
    expect(postCounts.get('/never') ?? 0).toBe(0);
  });
});
