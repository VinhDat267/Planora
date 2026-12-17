import { createServer } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { DiscoveredTool, PlanStep, ToolDefinition } from '@wap/tool-schemas';
import {
  OpenApiRestDriver,
  SafeHttpClient,
  compileOpenApi,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import {
  ExecutionController,
  StepRunner,
  buildAcceptedAsyncError,
  isAcceptedAsync,
  isAcceptedAsyncEnvelope,
  isStopOnlyUnknownStep,
} from '../src/index.js';
import { startFakeOpenApiServer as startFakeOpenApiServerRaw } from '../../../scripts/fake-openapi-server.mjs';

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
  options?: {
    onRequest?: (ctx: {
      method: string;
      routePath: string;
      res: {
        writeHead: (status: number, headers: Record<string, string>) => void;
        end: (body?: string) => void;
      };
    }) => Promise<boolean> | boolean;
  },
) => Promise<FakeOpenApiServer>;

const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

const EXT_BINDING_KEY = 'ext:11111111-1111-4111-8111-111111111111';

const slackSendTool: ToolDefinition = {
  name: 'slack.send_message',
  service: 'slack',
  description: 'Send Slack message',
  sideEffect: 'write',
  riskLevel: 'medium',
  inputSchema: {
    type: 'object',
    properties: {
      channel: { type: 'string', minLength: 1 },
      text: { type: 'string', minLength: 1 },
    },
    required: ['channel', 'text'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
  },
};

function makeOpenApiExecutorRuntime(
  server: FakeOpenApiServer,
  compiledTools: DiscoveredTool[],
  clients: SafeHttpClient[],
) {
  const client = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
  clients.push(client);
  const driver = new OpenApiRestDriver({
    httpClient: client,
    addressPolicy: SANDBOX_LOOPBACK_POLICY,
    baseUrl: server.baseUrl,
    tools: compiledTools,
    credentialProvider: async () => ({
      authType: 'none',
      authConfig: {},
      secret: null,
    }),
  });
  const byToolName = new Map<string, DiscoveredTool>(
    compiledTools.map((t) => [t.definition.name, t]),
  );
  const catalog = new Map<string, ToolDefinition>([
    ...compiledTools.map((t) => [t.definition.name, t.definition] as const),
    [slackSendTool.name, slackSendTool],
  ]);

  return {
    catalog,
    getBoundAdapter: () => ({
      execute: async (toolName: string, args: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
        const discovered = byToolName.get(toolName);
        if (!discovered) {
          throw new Error(`Missing discovered tool '${toolName}'`);
        }
        return driver.invoke(discovered, args, opts?.signal ?? new AbortController().signal);
      },
    }),
  };
}

describe('Task 3D: HTTP 202 Accepted handling & stop-only classification (@wap/executor)', () => {
  const servers: FakeOpenApiServer[] = [];
  const clients: SafeHttpClient[] = [];

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()!.close();
    }
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('exports accurate isAcceptedAsyncEnvelope, isAcceptedAsync, and isStopOnlyUnknownStep helpers (P1-01)', () => {
    expect(
      isAcceptedAsyncEnvelope({
        statusCode: 202,
        deliveryState: 'accepted_async',
        data: null,
        location: 'https://api.example.test/jobs/1',
        retryAfter: '5',
      }),
    ).toBe(true);
    expect(isAcceptedAsyncEnvelope({ deliveryState: 'accepted_async' })).toBe(true);
    expect(
      isAcceptedAsyncEnvelope({
        statusCode: 200,
        deliveryState: 'completed',
        data: { ok: true },
      }),
    ).toBe(false);
    expect(
      isAcceptedAsyncEnvelope({
        statusCode: 200,
        deliveryState: 'accepted_async',
        data: null,
      }),
    ).toBe(false);
    expect(isAcceptedAsyncEnvelope(null)).toBe(false);

    expect(
      isAcceptedAsync({
        category: 'UNKNOWN',
        message: 'Accepted async',
        details: { code: 'ACCEPTED_ASYNC', deliveryState: 'accepted_async', statusCode: 202 },
      }),
    ).toBe(true);
    expect(isAcceptedAsync({ category: 'UNKNOWN', message: 'Network timeout' })).toBe(false);

    // P1-01: stop-only applies to ACCEPTED_ASYNC OR any ext.* step in 'unknown' status
    expect(
      isStopOnlyUnknownStep({
        tool: 'ext.jobs.start',
        status: 'unknown',
        error: { category: 'UNKNOWN', message: 'Server restarted while this step was running' },
      }),
    ).toBe(true);
    expect(
      isStopOnlyUnknownStep({
        tool: 'trello.create_card',
        status: 'unknown',
        error: { details: { code: 'ACCEPTED_ASYNC' } },
      }),
    ).toBe(true);

    // Native unknown without ACCEPTED_ASYNC keeps normal skip recovery; pre-dispatch failed ext.* keeps retry/skip
    expect(
      isStopOnlyUnknownStep({
        tool: 'trello.create_card',
        status: 'unknown',
        error: { category: 'UNKNOWN', message: 'Server restarted' },
      }),
    ).toBe(false);
    expect(
      isStopOnlyUnknownStep({
        tool: 'ext.jobs.start',
        status: 'failed',
        error: { category: 'VALIDATION', details: { requestSent: false } },
      }),
    ).toBe(false);
  });

  it('converts end-of-flow HTTP 202 Accepted from OpenApiRestDriver into unknown + reconciliation_required with empty stepOutputs and rejects retry/skip', async () => {
    const server = await startFakeOpenApiServer();
    servers.push(server);

    const specRes = await fetch(server.url('/openapi.json'));
    const specText = await specRes.text();
    const compiled = compileOpenApi(specText, {
      slug: 'jobs',
      baseUrl: server.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const asyncTool = compiled.tools.find((t) => t.definition.name === 'ext.jobs.start_async_job')!;
    expect(asyncTool.transportSpec.supports202).toBe(true);

    const { catalog, getBoundAdapter } = makeOpenApiExecutorRuntime(server, compiled.tools, clients);
    const runner = new StepRunner({
      catalog,
      stepPolicies: {
        step_1: {
          toolName: asyncTool.definition.name,
          sideEffect: 'write',
          requiresApproval: true,
          riskLevel: 'medium',
          pluginId: 'external',
          bindingKey: EXT_BINDING_KEY,
        },
      },
      getBoundAdapter,
    });

    const steps: PlanStep[] = [
      {
        id: 'step_1',
        tool: asyncTool.definition.name,
        description: 'Start async export job',
        args: { jobKind: 'export' },
        dependsOn: [],
      },
    ];

    const controller = new ExecutionController({ runner, steps });
    const summary = await controller.runUntilPause();
    const stepState = controller.getStepState('step_1')!;

    expect(summary.status).toBe('reconciliation_required');
    expect(summary.pausedAtStepId).toBe('step_1');
    expect(controller.getOutputs().size).toBe(0);
    expect(stepState.status).toBe('unknown');
    expect(stepState.output).toBeUndefined();
    expect(stepState.error).toMatchObject({
      category: 'UNKNOWN',
      retryable: false,
      details: {
        code: 'ACCEPTED_ASYNC',
        deliveryState: 'accepted_async',
        requestSent: true,
        statusCode: 202,
        retryAfter: '5',
      },
    });
    expect(stepState.error.details.location).toContain('/jobs/');
    expect(server.stats.locationRequests).toBe(0);
    expect(server.stats.writeCalls).toBe(1);

    await expect(controller.retryStep('step_1')).rejects.toThrow(/Cannot retry/i);
    await expect(controller.skipStepAndContinue('step_1')).rejects.toThrow(/Cannot skip/i);
    expect(server.stats.writeCalls).toBe(1);
  });

  it('halts on unexpected HTTP 202 at step 1 before downstream Slack step 2 without calling step 2', async () => {
    const server = await startFakeOpenApiServer({
      onRequest: ({ method, routePath, res }) => {
        if (method === 'POST' && routePath === '/items') {
          res.writeHead(202, {
            'Content-Type': 'application/json',
            Location: '/jobs/unexpected-202',
            'Retry-After': '10',
          });
          res.end(JSON.stringify({ queued: true }));
          return true;
        }
        return false;
      },
    });
    servers.push(server);

    const specRes = await fetch(server.url('/openapi.json'));
    const specText = await specRes.text();
    const compiled = compileOpenApi(specText, {
      slug: 'acme',
      baseUrl: server.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const createItemTool = compiled.tools.find((t) => t.definition.name === 'ext.acme.create_item')!;
    expect(createItemTool.transportSpec.supports202).toBe(false);

    let downstreamCalls = 0;
    const { catalog, getBoundAdapter } = makeOpenApiExecutorRuntime(server, compiled.tools, clients);
    const runner = new StepRunner({
      catalog,
      stepPolicies: {
        step_1: {
          toolName: createItemTool.definition.name,
          sideEffect: 'write',
          requiresApproval: true,
          riskLevel: 'medium',
          pluginId: 'external',
          bindingKey: EXT_BINDING_KEY,
        },
      },
      getBoundAdapter,
      getAdapter: () => ({
        execute: async () => {
          downstreamCalls++;
          return { ok: true };
        },
      }),
    });

    const steps: PlanStep[] = [
      {
        id: 'step_1',
        tool: createItemTool.definition.name,
        description: 'Create item (unexpected 202)',
        args: { name: 'Widget' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'slack.send_message',
        description: 'Notify Slack after creation',
        args: { channel: 'C123', text: 'Created Widget' },
        dependsOn: ['step_1'],
      },
    ];

    const controller = new ExecutionController({ runner, steps });
    const summary = await controller.runUntilPause();

    expect(summary.status).toBe('reconciliation_required');
    expect(summary.pausedAtStepId).toBe('step_1');
    expect(downstreamCalls).toBe(0);
    expect(controller.getOutputs().size).toBe(0);
    expect(controller.getStepState('step_1')?.status).toBe('unknown');
    expect(controller.getStepState('step_1')?.error).toMatchObject({
      category: 'UNKNOWN',
      retryable: false,
      details: {
        code: 'ACCEPTED_ASYNC',
        deliveryState: 'accepted_async',
        requestSent: true,
        statusCode: 202,
        retryAfter: '10',
      },
    });
    expect(controller.getStepState('step_2')?.status).toBe('pending');

    await expect(controller.retryStep('step_1')).rejects.toThrow(/Cannot retry/i);
    await expect(controller.skipStepAndContinue('step_1')).rejects.toThrow(/Cannot skip/i);
    expect(downstreamCalls).toBe(0);
    expect(server.stats.writeCalls).toBe(1);
    expect(server.stats.locationRequests).toBe(0);
  });

  it('R-3D-1 defense-in-depth: ExecutionController converts accepted_async output BEFORE success branch even if direct runner bypasses StepRunner', async () => {
    let downstreamCalls = 0;
    const directRunner = {
      executeStep: async (step: PlanStep) => {
        if (step.id === 'step_1') {
          return {
            status: 'success',
            output: {
              statusCode: 202,
              deliveryState: 'accepted_async',
              location: 'https://api.example.test/jobs/job-77',
              jobId: 'job-77',
              retryAfterSec: 15,
              requestId: 'req-77',
              preview: { state: 'queued' },
              data: null,
            },
          };
        }
        downstreamCalls++;
        return { status: 'success', output: { ok: true } };
      },
    };

    const controller = new ExecutionController({
      runner: directRunner,
      steps: [
        {
          id: 'step_1',
          tool: 'ext.jobs.start',
          description: 'Async job',
          args: {},
          dependsOn: [],
        },
        {
          id: 'step_2',
          tool: 'slack.send_message',
          description: 'Send notification',
          args: { channel: 'C1', text: 'Done' },
          dependsOn: ['step_1'],
        },
      ],
    });

    const summary = await controller.runUntilPause();
    const s1 = controller.getStepState('step_1')!;

    expect(summary.status).toBe('reconciliation_required');
    expect(summary.pausedAtStepId).toBe('step_1');
    expect(downstreamCalls).toBe(0);
    expect(controller.getOutputs().size).toBe(0);
    expect(s1.status).toBe('unknown');
    expect(s1.output).toBeUndefined();
    expect(s1.error).toMatchObject({
      category: 'UNKNOWN',
      retryable: false,
      details: {
        code: 'ACCEPTED_ASYNC',
        deliveryState: 'accepted_async',
        requestSent: true,
        statusCode: 202,
        location: 'https://api.example.test/jobs/job-77',
        jobId: 'job-77',
        retryAfterSec: 15,
        requestId: 'req-77',
        preview: { state: 'queued' },
      },
    });
    expect(controller.getStepState('step_2')?.status).toBe('pending');
    await expect(controller.retryStep('step_1')).rejects.toThrow(/Cannot retry/i);
    await expect(controller.skipStepAndContinue('step_1')).rejects.toThrow(/Cannot skip/i);
  });

  it('completes HTTP 200, 201, and 204 normally through StepRunner + ExecutionController and keeps native unknown skippable', async () => {
    const server = await startFakeOpenApiServer();
    servers.push(server);

    const specRes = await fetch(server.url('/openapi.json'));
    const compiled = compileOpenApi(await specRes.text(), {
      slug: 'acme',
      baseUrl: server.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const listTool = compiled.tools.find((t) => t.definition.name === 'ext.acme.list_items')!;
    const createTool = compiled.tools.find((t) => t.definition.name === 'ext.acme.create_item')!;
    const deleteTool = compiled.tools.find((t) => t.definition.name === 'ext.acme.delete_item')!;

    const { catalog, getBoundAdapter } = makeOpenApiExecutorRuntime(server, compiled.tools, clients);
    const runner = new StepRunner({
      catalog,
      stepPolicies: {
        s200: {
          toolName: listTool.definition.name,
          sideEffect: 'read',
          requiresApproval: false,
          pluginId: 'external',
          bindingKey: EXT_BINDING_KEY,
        },
        s201: {
          toolName: createTool.definition.name,
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: EXT_BINDING_KEY,
        },
        s204: {
          toolName: deleteTool.definition.name,
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: EXT_BINDING_KEY,
        },
      },
      getBoundAdapter,
    });

    const controller = new ExecutionController({
      runner,
      steps: [
        { id: 's200', tool: listTool.definition.name, description: 'List', args: {}, dependsOn: [] },
        { id: 's201', tool: createTool.definition.name, description: 'Create', args: { name: 'Alpha' }, dependsOn: ['s200'] },
        { id: 's204', tool: deleteTool.definition.name, description: 'Delete', args: { id: { $ref: 's201.output.data.id' } }, dependsOn: ['s201'] },
      ],
    });

    const summary = await controller.runUntilPause();
    expect(summary.status).toBe('completed');
    expect(controller.getOutputs().get('s200')).toMatchObject({ statusCode: 200, deliveryState: 'completed' });
    expect(controller.getOutputs().get('s201')).toMatchObject({ statusCode: 201, deliveryState: 'completed' });
    expect(controller.getOutputs().get('s204')).toEqual({ statusCode: 204, deliveryState: 'completed', data: null });

    // Native unknown step without ACCEPTED_ASYNC retains skip behavior
    const nativeCtrl = new ExecutionController({
      runner: {
        executeStep: async () => ({ status: 'success', output: { ok: true } }),
      },
      steps: [
        { id: 'n1', tool: 'trello.create_card', description: 'Native card', args: { listId: 'l1', title: 'T' }, dependsOn: [] },
        { id: 'n2', tool: 'slack.send_message', description: 'Slack', args: { channel: 'C1', text: 'hi' }, dependsOn: ['n1'] },
      ],
      initialStates: {
        n1: { stepId: 'n1', status: 'unknown', error: { category: 'UNKNOWN', message: 'timeout' } },
        n2: { stepId: 'n2', status: 'pending' },
      },
    });
    const skipped = await nativeCtrl.skipStepAndContinue('n1');
    expect(skipped.status).toBe('completed');
    expect(nativeCtrl.getStepState('n1')?.status).toBe('skipped');
    expect(nativeCtrl.getStepState('n2')?.status).toBe('succeeded');
  });

  it('converts thrown ACCEPTED_ASYNC errors from both read and write adapters into unknown stop-only step with preserved receipt', async () => {
    const readTool: ToolDefinition = {
      name: 'ext.jobs.poll',
      service: 'external',
      description: 'Read external job status',
      sideEffect: 'read',
      riskLevel: 'low',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    };
    const writeTool: ToolDefinition = {
      name: 'ext.jobs.dispatch',
      service: 'external',
      description: 'Dispatch external write job',
      sideEffect: 'write',
      riskLevel: 'high',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    };
    const catalog = new Map<string, ToolDefinition>([
      [readTool.name, readTool],
      [writeTool.name, writeTool],
    ]);

    // 1. Read adapter throws ACCEPTED_ASYNC via top-level fields (no error.details object)
    const readRunner = new StepRunner({
      catalog,
      stepPolicies: {
        r1: {
          toolName: readTool.name,
          sideEffect: 'read',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: EXT_BINDING_KEY,
        },
      },
      getBoundAdapter: async () => ({
        execute: async () => {
          throw Object.assign(new Error('External read returned HTTP 202 Accepted'), {
            code: 'ACCEPTED_ASYNC',
            statusCode: 202,
            location: 'https://api.example.test/jobs/read-202',
            jobId: 'read-202',
            retryAfter: '10',
            retryAfterSec: 10,
            requestId: 'req-read-202',
            preview: { phase: 'queued' },
          });
        },
      }),
    });

    const readCtrl = new ExecutionController({
      runner: readRunner,
      steps: [
        { id: 'r1', tool: readTool.name, description: 'Read job', args: { id: '1' }, dependsOn: [] },
        { id: 'r2', tool: 'slack.send_message', description: 'Slack', args: { channel: 'C1', text: 'hi' }, dependsOn: ['r1'] },
      ],
    });
    const readSummary = await readCtrl.runUntilPause();
    expect(readSummary.status).toBe('reconciliation_required');
    expect(readSummary.pausedAtStepId).toBe('r1');
    expect(readCtrl.getOutputs().size).toBe(0);
    expect(readCtrl.getStepState('r1')).toMatchObject({
      status: 'unknown',
      error: {
        category: 'UNKNOWN',
        retryable: false,
        details: {
          code: 'ACCEPTED_ASYNC',
          deliveryState: 'accepted_async',
          requestSent: true,
          statusCode: 202,
          location: 'https://api.example.test/jobs/read-202',
          jobId: 'read-202',
          retryAfter: '10',
          retryAfterSec: 10,
          requestId: 'req-read-202',
          preview: { phase: 'queued' },
        },
      },
    });
    expect(readCtrl.getStepState('r2')?.status).toBe('pending');
    await expect(readCtrl.retryStep('r1')).rejects.toMatchObject({ status: 409, code: 'ACCEPTED_ASYNC' });
    await expect(readCtrl.skipStepAndContinue('r1')).rejects.toMatchObject({ status: 409, code: 'ACCEPTED_ASYNC' });

    // 2. Write adapter throws with top-level deliveryState + nested details missing code/deliveryState
    const writeRunner = new StepRunner({
      catalog,
      stepPolicies: {
        w1: {
          toolName: writeTool.name,
          sideEffect: 'write',
          requiresApproval: true,
          pluginId: 'external',
          bindingKey: EXT_BINDING_KEY,
        },
      },
      getBoundAdapter: async () => ({
        execute: async () => {
          throw Object.assign(new Error('External write accepted async'), {
            deliveryState: 'accepted_async',
            details: {
              location: 'https://api.example.test/jobs/write-202',
              jobId: 'write-202',
              requestId: 'req-write-202',
            },
          });
        },
      }),
    });

    const writeResult = await writeRunner.executeStep(
      { id: 'w1', tool: writeTool.name, description: 'Dispatch', args: { id: '2' }, dependsOn: [] },
      new Map(),
    );
    expect(writeResult).toMatchObject({
      stepId: 'w1',
      status: 'unknown',
      output: null,
      error: {
        category: 'UNKNOWN',
        retryable: false,
        details: {
          code: 'ACCEPTED_ASYNC',
          deliveryState: 'accepted_async',
          requestSent: true,
          statusCode: 202,
          location: 'https://api.example.test/jobs/write-202',
          jobId: 'write-202',
          requestId: 'req-write-202',
        },
      },
    });
  });

  it('sanitizes receipt location in buildAcceptedAsyncError without leaking credentials or unsafe schemes (P2-03)', () => {
    const sanitizedErr = buildAcceptedAsyncError({
      statusCode: 202,
      deliveryState: 'accepted_async',
      location: 'https://user:pass@jobs.example.com/status/1?api_key=RAW_SECRET_KEY&id=1#frag',
    });
    expect(sanitizedErr.details?.location).toBe('https://jobs.example.com/status/1?id=1');

    const jsErr = buildAcceptedAsyncError({
      statusCode: 202,
      deliveryState: 'accepted_async',
      location: 'javascript:alert(1)',
    });
    expect(jsErr.details?.location).toBeUndefined();

    const relErr = buildAcceptedAsyncError({
      statusCode: 202,
      deliveryState: 'accepted_async',
      location: '/status/1',
    });
    expect(relErr.details?.location).toBeUndefined();
  });

  it('preserves trailing orderId under 16 KB OpenAPI projection for downstream $ref delivery in StepRunner + ExecutionController (P1-02)', async () => {
    const ordersServer = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/orders') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            bigLog: Array(400).fill('x'.repeat(60)),
            orderId: 'ORD-777',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => ordersServer.listen(0, '127.0.0.1', resolve));
    const port = (ordersServer.address() as { port: number }).port;
    const baseUrl = new URL(`http://127.0.0.1:${port}`);
    servers.push({
      port,
      origin: baseUrl.origin,
      basePath: '',
      baseUrl,
      stats: {
        readCalls: 0,
        writeCalls: 0,
        locationRequests: 0,
        externalRefRequests: 0,
        callsByRoute: {},
      },
      url: (path = '/') => new URL(path, baseUrl),
      close: () =>
        new Promise<void>((resolve, reject) =>
          ordersServer.close((err) => (err ? reject(err) : resolve())),
        ),
    });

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
`;
    const compiled = compileOpenApi(specYaml, {
      slug: 'orders',
      baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const createOrderTool = compiled.tools.find((t) => t.toolKey === 'create_order')!;

    const deliveredMessages: Array<Record<string, unknown>> = [];
    const client = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    clients.push(client);
    const driver = new OpenApiRestDriver({
      httpClient: client,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
      baseUrl,
      compiledSpec: compiled,
      credentialProvider: async () => ({ authType: 'none', authConfig: {}, secret: null }),
    });

    const catalog = new Map<string, ToolDefinition>([
      [createOrderTool.definition.name, createOrderTool.definition],
      [slackSendTool.name, slackSendTool],
    ]);

    const runner = new StepRunner({
      catalog,
      stepPolicies: {
        s1: {
          toolName: createOrderTool.definition.name,
          sideEffect: 'write',
          requiresApproval: true,
          riskLevel: 'medium',
          pluginId: 'external',
          bindingKey: EXT_BINDING_KEY,
        },
      },
      getBoundAdapter: () => ({
        execute: async (toolName, args, opts) => {
          if (toolName !== createOrderTool.definition.name) {
            throw new Error(`Unexpected bound tool '${toolName}'`);
          }
          return driver.invoke(createOrderTool, args, opts?.signal ?? new AbortController().signal);
        },
      }),
      getAdapter: () => ({
        execute: async (_toolName, args) => {
          deliveredMessages.push(args);
          return { ok: true };
        },
      }),
    });

    const controller = new ExecutionController({
      runner,
      steps: [
        {
          id: 's1',
          tool: createOrderTool.definition.name,
          description: 'Create order with >16KB log',
          args: {},
          dependsOn: [],
        },
        {
          id: 's2',
          tool: slackSendTool.name,
          description: 'Send orderId to Slack',
          args: {
            channel: 'C123',
            text: { $ref: 's1.output.data.orderId' },
          },
          dependsOn: ['s1'],
        },
      ],
    });

    const summary = await controller.runUntilPause();
    expect(summary.status).toBe('completed');
    expect(controller.getStepState('s1')?.status).toBe('succeeded');
    expect(controller.getStepState('s2')?.status).toBe('succeeded');
    expect(deliveredMessages).toEqual([{ channel: 'C123', text: 'ORD-777' }]);
  });
});
