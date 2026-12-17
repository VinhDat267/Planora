import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { Readable, Transform } from 'node:stream';
import zlib from 'node:zlib';
import { Agent, buildConnector as undiciBuildConnector, request as undiciRequest, type buildConnector } from 'undici';
import { StepError } from '../base-adapter.js';
import type { GlobalRateLimiter } from '../rate-limiter.js';
import {
  type AddressPolicyConfig,
  type ResolvedAddressPolicyConfig,
  isBlockedIpAddress,
  isIpLiteralHost,
  isLoopbackHostname,
  isLoopbackIpAddress,
  redactUrlForLog,
  resolveAddressPolicy,
  unbracketIpv6,
  validateConnectorUrl,
} from './address-policy.js';

export const DEFAULT_READ_TIMEOUT_MS = 15_000;
export const DEFAULT_WRITE_TIMEOUT_MS = 20_000;
export const MAX_REQUEST_TIMEOUT_MS = 30_000;
export const MAX_RESPONSE_BODY_BYTES = 2 * 1024 * 1024;

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const NO_BODY_STATUS_CODES = new Set([204, 205, 304]);

export interface DnsAddressRecord {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<DnsAddressRecord[]>;

export interface ConnectAttemptInfo {
  url: string;
  hostname: string;
  pinnedIp: string;
  family: 4 | 6;
  port: number;
  protocol: 'http:' | 'https:';
  servername?: string;
}

export type ConnectObserver = (info: ConnectAttemptInfo) => void;

export interface SafeHttpClientOptions {
  policy?: AddressPolicyConfig;
  lookup?: DnsLookupFn;
  connectObserver?: ConnectObserver;
  connector?: buildConnector.connector;
  buildConnector?: typeof undiciBuildConnector;
  tls?: buildConnector.BuildOptions;
  rateLimiter?: GlobalRateLimiter;
  rateLimitKey?: string;
  readTimeoutMs?: number;
  writeTimeoutMs?: number;
  maxTimeoutMs?: number;
  maxResponseBytes?: number;
}

export interface SafeHttpRequestInit {
  method?: string;
  headers?: HeadersInit;
  body?: string | Uint8Array | ArrayBuffer | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  rateLimitKey?: string;
}

export interface SafeHttpResponse {
  status: number;
  headers: Headers;
  body: Uint8Array;
}

export interface SafeHttpStreamRequestInit extends SafeHttpRequestInit {
  signal: AbortSignal;
  effect?: 'read' | 'write';
}

export interface SafeHttpStreamResponse {
  status: number;
  headers: Headers;
  chunks: AsyncIterable<Uint8Array>;
  abort: () => void;
}

/**
 * Computes the hashed rate-limiter key per §5.2: `sha256('ext:' + connectorId + ':' + actorScope)`.
 */
export function createConnectorRateLimiterKey(connectorId: string, actorScope: string): string {
  return crypto.createHash('sha256').update(`ext:${connectorId}:${actorScope}`).digest('hex');
}

function defaultLookup(hostname: string, options: { all: true; verbatim: true }): Promise<DnsAddressRecord[]> {
  return dns.lookup(hostname, options) as Promise<DnsAddressRecord[]>;
}

function clampPositiveInt(value: number | undefined, fallback: number, ceiling: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(1, Math.min(ceiling, Math.floor(value)));
}

function normalizeHeaders(headersInit?: HeadersInit): { headers: Headers; flat: string[] } {
  const headers = new Headers(headersInit);
  const flat: string[] = [];
  for (const [k, v] of headers) {
    flat.push(k, v);
  }
  return { headers, flat };
}

function normalizeBody(body: SafeHttpRequestInit['body']): string | Buffer | null {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  throw new StepError({
    message: 'Unsupported request body type',
    category: 'VALIDATION',
    retryable: false,
    details: { requestSent: false },
  });
}

function toWebHeaders(raw: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

type SupportedContentEncoding = 'none' | 'gzip' | 'deflate' | 'br';

function parseContentEncoding(
  rawHeader: string | null,
  redactedUrl: string,
  effect: 'read' | 'write',
): SupportedContentEncoding {
  if (!rawHeader || !rawHeader.trim()) {
    return 'none';
  }
  const tokens = rawHeader
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);

  if (tokens.length === 0) return 'none';
  const category = effect === 'write' ? 'UNKNOWN' : 'VALIDATION';
  if (tokens.length > 1) {
    throw new StepError({
      message: `Stacked Content-Encoding is rejected for ${redactedUrl}`,
      category,
      code: 'UNSUPPORTED_CONTENT_ENCODING',
      retryable: false,
      details: {
        code: 'UNSUPPORTED_CONTENT_ENCODING',
        requestSent: true,
        streamCancelled: true,
        url: redactedUrl,
      },
    });
  }

  const enc = tokens[0]!;
  if (enc === 'identity') return 'none';
  if (enc === 'gzip' || enc === 'x-gzip') return 'gzip';
  if (enc === 'deflate') return 'deflate';
  if (enc === 'br') return 'br';

  throw new StepError({
    message: `Unsupported Content-Encoding '${enc}' for ${redactedUrl}`,
    category,
    code: 'UNSUPPORTED_CONTENT_ENCODING',
    retryable: false,
    details: {
      code: 'UNSUPPORTED_CONTENT_ENCODING',
      requestSent: true,
      streamCancelled: true,
      url: redactedUrl,
    },
  });
}

function toUint8Array(chunks: readonly Buffer[], totalLength: number): Uint8Array {
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function destroyStreamSafely(stream: { destroyed?: boolean; destroy: () => void; on?: (ev: string, fn: () => void) => void } | null | undefined): void {
  if (!stream) return;
  try {
    stream.on?.('error', () => {});
    if (!stream.destroyed) {
      stream.destroy();
    }
  } catch {
    // Ignore teardown errors during stream cancellation
  }
}

async function destroyAgentSafely(agent: Agent): Promise<void> {
  try {
    await agent.destroy();
  } catch {
    // Ignore errors when tearing down per-request dispatcher
  }
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw signal.reason ?? new Error('Aborted');
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function createTooLargeResponseError(
  kind: 'wire' | 'decompressed',
  maxBytes: number,
  observedBytes: number,
  redactedUrl: string,
  effect: 'read' | 'write',
): StepError {
  return new StepError({
    message: `Response body exceeded ${maxBytes} byte limit (${kind}) for ${redactedUrl}`,
    category: effect === 'write' ? 'UNKNOWN' : 'VALIDATION',
    code: 'RESPONSE_TOO_LARGE',
    retryable: false,
    details: {
      code: 'RESPONSE_TOO_LARGE',
      requestSent: true,
      streamCancelled: true,
      maxBytes,
      observedBytes,
      kind,
      url: redactedUrl,
    },
  });
}

function createDecompressor(encoding: Exclude<SupportedContentEncoding, 'none'>, maxBytes: number): Transform {
  const zlibChunkSize = Math.min(16 * 1024, Math.max(256, maxBytes));
  return encoding === 'gzip'
    ? zlib.createGunzip({ chunkSize: zlibChunkSize })
    : encoding === 'deflate'
      ? zlib.createInflate({ chunkSize: zlibChunkSize })
      : zlib.createBrotliDecompress({ chunkSize: zlibChunkSize });
}

interface BoundedChunkStream {
  chunks: AsyncIterable<Uint8Array>;
  abort: () => void;
  cleanup: () => void;
  didStreamFail: () => boolean;
}

function createBoundedChunkStream(
  body: Readable,
  encoding: SupportedContentEncoding,
  maxBytes: number,
  combinedSignal: AbortSignal,
  redactedUrl: string,
  effect: 'read' | 'write',
  isTimedOut: () => boolean,
  userSignal: AbortSignal,
): BoundedChunkStream {
  const queue: Uint8Array[] = [];
  let ended = false;
  let closed = false;
  let manuallyAborted = false;
  let streamFailed = false;
  let terminalError: StepError | null = null;
  let wireBytes = 0;
  let decompressedBytes = 0;
  let decompressor: Transform | null = null;
  let paused = false;
  let waiter: {
    resolve: (res: IteratorResult<Uint8Array>) => void;
    reject: (err: unknown) => void;
  } | null = null;

  const createAbortOrTimeoutError = (): StepError =>
    new StepError({
      message: isTimedOut()
        ? `HTTP request timed out for ${redactedUrl}`
        : userSignal.aborted
          ? `HTTP request aborted after dispatch for ${redactedUrl}`
          : `HTTP stream aborted for ${redactedUrl}`,
      category: effect === 'write' ? 'UNKNOWN' : 'NETWORK',
      retryable: false,
      details: {
        requestSent: true,
        timedOut: isTimedOut(),
        aborted: userSignal.aborted,
        url: redactedUrl,
      },
    });

  const mapStreamError = (err: unknown): StepError => {
    if (err instanceof StepError) {
      return err;
    }
    const errCode = (err as { code?: unknown } | null)?.code;
    if (errCode === 'UND_ERR_RES_EXCEEDED_MAX_SIZE') {
      return createTooLargeResponseError('wire', maxBytes, wireBytes || maxBytes, redactedUrl, effect);
    }
    if (combinedSignal.aborted) {
      return createAbortOrTimeoutError();
    }
    return new StepError({
      message: `HTTP stream transport error for ${redactedUrl}`,
      category: effect === 'write' ? 'UNKNOWN' : 'NETWORK',
      retryable: false,
      details: {
        requestSent: true,
        timedOut: false,
        aborted: false,
        url: redactedUrl,
      },
    });
  };

  const detachSignal = () => {
    combinedSignal.removeEventListener('abort', onSignalAbort);
  };

  const destroyStreams = () => {
    destroyStreamSafely(decompressor);
    destroyStreamSafely(body);
  };

  const finishCleanly = () => {
    if (ended || terminalError) return;
    ended = true;
    detachSignal();
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.resolve({ value: undefined, done: true });
    }
  };

  const fail = (err: unknown) => {
    if (ended || terminalError) return;
    streamFailed = true;
    const mapped = mapStreamError(err);
    terminalError = mapped;
    ended = true;
    detachSignal();
    destroyStreams();
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.reject(mapped);
    }
  };

  const closeStream = (asManualAbort: boolean) => {
    if (closed) return;
    closed = true;
    if (asManualAbort) {
      manuallyAborted = true;
    }
    ended = true;
    detachSignal();
    destroyStreams();
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.resolve({ value: undefined, done: true });
    }
  };

  const onSignalAbort = () => {
    if (!manuallyAborted && !closed) {
      fail(createAbortOrTimeoutError());
    }
  };

  const pushOutputChunk = (buf: Buffer, sourceStream: Readable | Transform) => {
    if (ended || terminalError) return;
    const chunk = new Uint8Array(buf.length);
    chunk.set(buf);
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.resolve({ value: chunk, done: false });
      return;
    }
    queue.push(chunk);
    if (queue.length >= 16 && !paused && !sourceStream.destroyed) {
      paused = true;
      sourceStream.pause();
    }
  };

  if (combinedSignal.aborted) {
    onSignalAbort();
  } else {
    combinedSignal.addEventListener('abort', onSignalAbort, { once: true });
  }

  if (!ended && !terminalError) {
    if (encoding === 'none') {
      body.on('data', (chunk: Buffer | Uint8Array) => {
        if (ended || terminalError) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        wireBytes += buf.length;
        if (wireBytes > maxBytes) {
          fail(createTooLargeResponseError('wire', maxBytes, wireBytes, redactedUrl, effect));
          return;
        }
        pushOutputChunk(buf, body);
      });
      body.once('end', finishCleanly);
      body.once('error', fail);
      body.once('close', () => {
        if (!ended && !terminalError && !manuallyAborted && !body.readableEnded) {
          fail(new Error('Response stream closed prematurely'));
        }
      });
    } else {
      const transform = createDecompressor(encoding, maxBytes);
      decompressor = transform;

      transform.on('data', (outChunk: Buffer | Uint8Array) => {
        if (ended || terminalError) return;
        const buf = Buffer.isBuffer(outChunk) ? outChunk : Buffer.from(outChunk);
        decompressedBytes += buf.length;
        if (decompressedBytes > maxBytes) {
          fail(createTooLargeResponseError('decompressed', maxBytes, decompressedBytes, redactedUrl, effect));
          return;
        }
        pushOutputChunk(buf, transform);
      });

      transform.once('end', finishCleanly);
      transform.once('error', fail);
      transform.once('close', () => {
        if (!ended && !terminalError && !manuallyAborted && !transform.readableEnded) {
          fail(new Error('Decompression stream closed prematurely'));
        }
      });
      transform.on('drain', () => {
        if (!ended && !terminalError && !body.destroyed) {
          body.resume();
        }
      });

      body.on('data', (wireChunk: Buffer | Uint8Array) => {
        if (ended || terminalError) return;
        const buf = Buffer.isBuffer(wireChunk) ? wireChunk : Buffer.from(wireChunk);
        wireBytes += buf.length;
        if (wireBytes > maxBytes) {
          fail(createTooLargeResponseError('wire', maxBytes, wireBytes, redactedUrl, effect));
          return;
        }
        if (!transform.write(buf) && !ended && !terminalError && !body.destroyed) {
          body.pause();
        }
      });

      body.once('end', () => {
        if (!ended && !terminalError && !transform.destroyed) {
          transform.end();
        }
      });
      body.once('error', fail);
      body.once('close', () => {
        if (!ended && !terminalError && !manuallyAborted && !body.readableEnded) {
          fail(new Error('Response stream closed prematurely'));
        }
      });
    }
  }

  const chunks: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          if (queue.length > 0) {
            const value = queue.shift()!;
            const outputStream = decompressor ?? body;
            if (paused && queue.length < 8 && !ended && !terminalError && !outputStream.destroyed) {
              paused = false;
              outputStream.resume();
            }
            return { value, done: false };
          }
          if (terminalError !== null) {
            const err = terminalError;
            terminalError = null;
            throw err;
          }
          if (ended) {
            return { value: undefined, done: true };
          }
          return await new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
            waiter = { resolve, reject };
          });
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          closeStream(true);
          return { value: undefined, done: true };
        },
      };
    },
  };

  return {
    chunks,
    abort: () => closeStream(true),
    cleanup: () => closeStream(false),
    didStreamFail: () => streamFailed,
  };
}

function createEmptyAsyncIterable(): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          return { value: undefined, done: true };
        },
      };
    },
  };
}

function readBoundedResponseBody(
  body: Readable,
  encoding: SupportedContentEncoding,
  maxBytes: number,
  signal: AbortSignal,
  redactedUrl: string,
  effect: 'read' | 'write',
): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;
    let wireBytes = 0;
    let decompressedBytes = 0;
    const chunks: Buffer[] = [];
    let decompressor: Transform | null = null;

    const cleanupAndReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      destroyStreamSafely(decompressor);
      destroyStreamSafely(body);
      reject(err);
    };

    const onAbort = () => {
      cleanupAndReject(signal.reason ?? new Error('Aborted'));
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    const createTooLargeError = (kind: 'wire' | 'decompressed', observedBytes: number) =>
      createTooLargeResponseError(kind, maxBytes, observedBytes, redactedUrl, effect);

    if (encoding === 'none') {
      body.on('data', (chunk: Buffer | Uint8Array) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        wireBytes += buf.length;
        if (wireBytes > maxBytes) {
          cleanupAndReject(createTooLargeError('wire', wireBytes));
          return;
        }
        chunks.push(buf);
      });

      body.once('end', () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(toUint8Array(chunks, wireBytes));
      });

      body.once('error', cleanupAndReject);
      body.once('close', () => {
        if (!settled && !body.readableEnded) {
          cleanupAndReject(new Error('Response stream closed prematurely'));
        }
      });
      return;
    }

    decompressor = createDecompressor(encoding, maxBytes);

    decompressor.on('data', (outChunk: Buffer | Uint8Array) => {
      if (settled) return;
      const buf = Buffer.isBuffer(outChunk) ? outChunk : Buffer.from(outChunk);
      decompressedBytes += buf.length;
      if (decompressedBytes > maxBytes) {
        cleanupAndReject(createTooLargeError('decompressed', decompressedBytes));
        return;
      }
      chunks.push(buf);
    });

    decompressor.once('end', () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(toUint8Array(chunks, decompressedBytes));
    });

    decompressor.once('error', cleanupAndReject);
    decompressor.on('drain', () => {
      if (!settled && !body.destroyed) {
        body.resume();
      }
    });

    body.on('data', (wireChunk: Buffer | Uint8Array) => {
      if (settled) return;
      const buf = Buffer.isBuffer(wireChunk) ? wireChunk : Buffer.from(wireChunk);
      wireBytes += buf.length;
      if (wireBytes > maxBytes) {
        cleanupAndReject(createTooLargeError('wire', wireBytes));
        return;
      }
      if (!decompressor!.write(buf) && !settled && !body.destroyed) {
        body.pause();
      }
    });

    body.once('end', () => {
      if (!settled && decompressor && !decompressor.destroyed) {
        decompressor.end();
      }
    });

    body.once('error', cleanupAndReject);
    body.once('close', () => {
      if (!settled && !body.readableEnded) {
        cleanupAndReject(new Error('Response stream closed prematurely'));
      }
    });
  });
}

/**
 * Single SSRF- and DNS-rebinding-hardened HTTP client for all external connectors (§5.3).
 */
export class SafeHttpClient {
  private readonly policy: ResolvedAddressPolicyConfig;
  private readonly lookup: DnsLookupFn;
  private readonly connectObserver?: ConnectObserver;
  private readonly customConnector?: buildConnector.connector;
  private readonly connectorFactory: typeof undiciBuildConnector;
  private readonly tlsOptions?: buildConnector.BuildOptions;
  private readonly rateLimiter?: GlobalRateLimiter;
  private readonly rateLimitKey?: string;
  private readonly maxTimeoutMs: number;
  private readonly readTimeoutMs: number;
  private readonly writeTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly activeAgents = new Set<Agent>();

  constructor(options: SafeHttpClientOptions = {}) {
    this.policy = resolveAddressPolicy(options.policy);
    this.lookup = options.lookup ?? defaultLookup;
    this.connectObserver = options.connectObserver;
    this.customConnector = options.connector;
    this.connectorFactory = options.buildConnector ?? undiciBuildConnector;
    this.tlsOptions = options.tls;
    this.rateLimiter = options.rateLimiter;
    this.rateLimitKey = options.rateLimitKey;
    this.maxTimeoutMs = clampPositiveInt(options.maxTimeoutMs, MAX_REQUEST_TIMEOUT_MS, MAX_REQUEST_TIMEOUT_MS);
    this.readTimeoutMs = clampPositiveInt(options.readTimeoutMs, DEFAULT_READ_TIMEOUT_MS, this.maxTimeoutMs);
    this.writeTimeoutMs = clampPositiveInt(options.writeTimeoutMs, DEFAULT_WRITE_TIMEOUT_MS, this.maxTimeoutMs);
    this.maxResponseBytes = clampPositiveInt(
      options.maxResponseBytes,
      MAX_RESPONSE_BODY_BYTES,
      MAX_RESPONSE_BODY_BYTES
    );
  }

  async close(): Promise<void> {
    const agents = Array.from(this.activeAgents);
    this.activeAgents.clear();
    await Promise.all(agents.map((agent) => destroyAgentSafely(agent)));
  }

  async request(
    url: URL,
    init: SafeHttpRequestInit & { signal: AbortSignal },
    effect: 'read' | 'write'
  ): Promise<SafeHttpResponse> {
    return await this.executeDispatchedRequest(url, init, effect, async (ctx) => {
      if (!ctx.bodyStream) {
        return {
          status: ctx.status,
          headers: ctx.headers,
          body: new Uint8Array(0),
        };
      }

      const bodyBytes = await readBoundedResponseBody(
        ctx.bodyStream,
        ctx.encoding,
        this.maxResponseBytes,
        ctx.combinedSignal,
        ctx.redactedUrl,
        effect,
      );

      return {
        status: ctx.status,
        headers: ctx.headers,
        body: bodyBytes,
      };
    });
  }

  /**
   * Dispatches a streaming HTTP request sharing all SSRF/IP-pinning/SNI/redirect/rate-limit/encoding
   * guards with `request()` while delivering decompressed `Uint8Array` chunks incrementally (`P1-02`).
   */
  async requestStream<T>(
    url: URL,
    init: SafeHttpStreamRequestInit,
    onResponse: (response: SafeHttpStreamResponse) => Promise<T> | T,
    effect?: 'read' | 'write',
  ): Promise<T> {
    if (typeof onResponse !== 'function') {
      throw new StepError({
        message: 'SafeHttpClient.requestStream requires an onResponse callback',
        category: 'VALIDATION',
        retryable: false,
        details: { requestSent: false },
      });
    }
    const rawEffect = effect ?? init?.effect;
    if (rawEffect !== undefined && rawEffect !== 'read' && rawEffect !== 'write') {
      throw new StepError({
        message: 'SafeHttpClient.requestStream effect must be read or write',
        category: 'VALIDATION',
        retryable: false,
        details: { requestSent: false },
      });
    }
    const resolvedEffect: 'read' | 'write' = rawEffect ?? 'read';

    return await this.executeDispatchedRequest(url, init, resolvedEffect, async (ctx) => {
      if (!ctx.bodyStream) {
        return await onResponse({
          status: ctx.status,
          headers: ctx.headers,
          chunks: createEmptyAsyncIterable(),
          abort: () => {},
        });
      }

      const stream = createBoundedChunkStream(
        ctx.bodyStream,
        ctx.encoding,
        this.maxResponseBytes,
        ctx.combinedSignal,
        ctx.redactedUrl,
        resolvedEffect,
        ctx.isTimedOut,
        init.signal,
      );

      try {
        return await onResponse({
          status: ctx.status,
          headers: ctx.headers,
          chunks: stream.chunks,
          abort: stream.abort,
        });
      } catch (err) {
        if (err instanceof StepError) {
          throw err;
        }
        const errCode = (err as { code?: unknown } | null)?.code;
        if (errCode === 'UND_ERR_RES_EXCEEDED_MAX_SIZE' || ctx.combinedSignal.aborted || stream.didStreamFail()) {
          throw err;
        }
        throw new SafeHttpConsumerError(err);
      } finally {
        stream.cleanup();
      }
    });
  }

  private async executeDispatchedRequest<T>(
    url: URL,
    init: SafeHttpRequestInit & { signal: AbortSignal },
    effect: 'read' | 'write',
    consumeResponse: (ctx: {
      status: number;
      headers: Headers;
      bodyStream: Readable | null;
      encoding: SupportedContentEncoding;
      combinedSignal: AbortSignal;
      redactedUrl: string;
      isTimedOut: () => boolean;
    }) => Promise<T>,
  ): Promise<T> {
    if (
      !init ||
      !init.signal ||
      typeof init.signal.aborted !== 'boolean' ||
      typeof init.signal.addEventListener !== 'function'
    ) {
      throw new StepError({
        message: 'SafeHttpClient requires an AbortSignal',
        category: 'VALIDATION',
        retryable: false,
        details: { requestSent: false },
      });
    }

    const validatedUrl = validateConnectorUrl(url, this.policy);
    const redactedUrl = redactUrlForLog(validatedUrl);

    let reqHeaders: Headers;
    let flatHeaders: string[];
    try {
      ({ headers: reqHeaders, flat: flatHeaders } = normalizeHeaders(init.headers));
    } catch {
      throw new StepError({
        message: `Invalid request headers for ${redactedUrl}`,
        category: 'VALIDATION',
        retryable: false,
        details: { requestSent: false, url: redactedUrl },
      });
    }
    const hostOverride = reqHeaders.get('host');
    if (hostOverride !== null && hostOverride.trim().toLowerCase() !== validatedUrl.host.toLowerCase()) {
      throw new StepError({
        message: `Host header override blocked for ${redactedUrl}`,
        category: 'VALIDATION',
        code: 'EGRESS_BLOCKED',
        retryable: false,
        details: {
          code: 'EGRESS_BLOCKED',
          requestSent: false,
          reason: 'host_header_mismatch',
          url: redactedUrl,
        },
      });
    }

    const method = (init.method ?? (init.body != null ? 'POST' : 'GET')).toUpperCase();
    const requestBody = normalizeBody(init.body);

    if (init.signal.aborted) {
      throw new StepError({
        message: `HTTP request aborted before dispatch for ${redactedUrl}`,
        category: 'NETWORK',
        retryable: false,
        details: { requestSent: false, aborted: true, url: redactedUrl },
      });
    }

    const defaultTimeout = effect === 'read' ? this.readTimeoutMs : this.writeTimeoutMs;
    const effectiveTimeoutMs = clampPositiveInt(init.timeoutMs, defaultTimeout, this.maxTimeoutMs);

    let timedOut = false;
    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(new Error(`Request timed out after ${effectiveTimeoutMs}ms`));
    }, effectiveTimeoutMs);
    timer.unref?.();

    const combinedSignal = AbortSignal.any([init.signal, timeoutController.signal]);
    let requestDispatched = false;
    let agent: Agent | null = null;

    try {
      const limiterKey = init.rateLimitKey ?? this.rateLimitKey;
      if (this.rateLimiter && limiterKey) {
        let acquired = false;
        try {
          acquired = await this.rateLimiter.waitForSlot(limiterKey, effectiveTimeoutMs, 50, combinedSignal);
        } catch {
          throw new StepError({
            message: timedOut
              ? `Rate limiter timed out before dispatch for ${redactedUrl}`
              : `Request aborted while waiting for rate limit slot for ${redactedUrl}`,
            category: timedOut ? 'RATE_LIMIT' : 'NETWORK',
            ...(timedOut ? { statusCode: 429 } : {}),
            retryable: timedOut && effect === 'read',
            details: { requestSent: false, url: redactedUrl },
          });
        }
        if (!acquired) {
          throw new StepError({
            message: `Rate limit exceeded before dispatch for ${redactedUrl}`,
            category: 'RATE_LIMIT',
            statusCode: 429,
            retryable: effect === 'read',
            details: { requestSent: false, url: redactedUrl },
          });
        }
      }

      if (combinedSignal.aborted) {
        throw new StepError({
          message: timedOut
            ? `Request timed out before DNS resolution for ${redactedUrl}`
            : `Request aborted before DNS resolution for ${redactedUrl}`,
          category: 'NETWORK',
          retryable: false,
          details: { requestSent: false, aborted: !timedOut, timedOut, url: redactedUrl },
        });
      }

      const rawHost = unbracketIpv6(validatedUrl.hostname);
      const isLiteral = isIpLiteralHost(rawHost);

      let resolvedRecords: DnsAddressRecord[];
      if (isLiteral) {
        const family: 4 | 6 = rawHost.includes(':') || net.isIPv6(rawHost) ? 6 : 4;
        resolvedRecords = [{ address: rawHost, family }];
      } else {
        try {
          resolvedRecords = await raceWithAbort(
            this.lookup(rawHost, { all: true, verbatim: true }),
            combinedSignal
          );
        } catch {
          throw new StepError({
            message: timedOut
              ? `DNS lookup timed out for ${redactedUrl}`
              : init.signal.aborted
                ? `DNS lookup aborted for ${redactedUrl}`
                : `DNS lookup failed for ${redactedUrl}`,
            category: 'NETWORK',
            retryable: false,
            details: { requestSent: false, timedOut, aborted: init.signal.aborted, url: redactedUrl },
          });
        }

        if (!Array.isArray(resolvedRecords) || resolvedRecords.length === 0) {
          throw new StepError({
            message: `DNS lookup returned no addresses for ${redactedUrl}`,
            category: 'NETWORK',
            retryable: false,
            details: { requestSent: false, url: redactedUrl },
          });
        }
      }

      const effectivePort = validatedUrl.port
        ? Number(validatedUrl.port)
        : validatedUrl.protocol === 'https:'
          ? 443
          : 80;
      const normalizedHost = rawHost.toLowerCase().replace(/\.+$/, '');
      const isLocalhostName = normalizedHost === 'localhost' || normalizedHost.endsWith('.localhost');
      const loopbackHost = isLoopbackHostname(rawHost);
      const requiresLoopbackOnly =
        validatedUrl.protocol === 'http:' ||
        isLocalhostName ||
        (effectivePort !== 443 && !this.policy.allowedPorts.has(effectivePort));

      const isDisallowedIp = (ip: string): boolean =>
        isBlockedIpAddress(ip, this.policy) ||
        (requiresLoopbackOnly && !isLoopbackIpAddress(ip)) ||
        (!loopbackHost && isLoopbackIpAddress(ip));

      for (const rec of resolvedRecords) {
        if (!rec || typeof rec.address !== 'string' || isDisallowedIp(rec.address)) {
          throw new StepError({
            message: `Egress blocked for ${redactedUrl}`,
            category: 'VALIDATION',
            code: 'EGRESS_BLOCKED',
            retryable: false,
            details: {
              code: 'EGRESS_BLOCKED',
              requestSent: false,
              url: redactedUrl,
            },
          });
        }
      }

      const pinned = resolvedRecords[0]!;
      const pinnedFamily: 4 | 6 = pinned.family === 6 || pinned.address.includes(':') ? 6 : 4;
      const tlsServername = isLiteral ? undefined : rawHost;

      const pinnedLookup = (
        _hostname: string,
        optsOrCb: unknown,
        maybeCb?: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void
      ) => {
        const cb = typeof optsOrCb === 'function' ? (optsOrCb as typeof maybeCb) : maybeCb;
        const opts = typeof optsOrCb === 'function' ? {} : ((optsOrCb as { all?: boolean } | undefined) ?? {});
        if (!cb) return;
        if (opts.all) {
          cb(null, [{ address: pinned.address, family: pinnedFamily }]);
        } else {
          cb(null, pinned.address, pinnedFamily);
        }
      };

      const baseConnector =
        this.customConnector ??
        this.connectorFactory({
          ...this.tlsOptions,
          timeout: effectiveTimeoutMs,
          lookup: pinnedLookup,
          autoSelectFamily: false,
        } as buildConnector.BuildOptions);

      agent = new Agent({
        connections: 1,
        pipelining: 0,
        connectTimeout: effectiveTimeoutMs,
        headersTimeout: effectiveTimeoutMs,
        bodyTimeout: effectiveTimeoutMs,
        maxResponseSize: method === 'HEAD' ? -1 : this.maxResponseBytes,
        connect: (connectOpts, callback) => {
          if (combinedSignal.aborted) {
            callback(
              new StepError({
                message: `Request aborted before socket creation for ${redactedUrl}`,
                category: 'NETWORK',
                retryable: false,
                details: { requestSent: false, url: redactedUrl },
              }),
              null
            );
            return;
          }

          this.connectObserver?.({
            url: redactedUrl,
            hostname: rawHost,
            pinnedIp: pinned.address,
            family: pinnedFamily,
            port: effectivePort,
            protocol: validatedUrl.protocol as 'http:' | 'https:',
            servername: tlsServername,
          });

          return baseConnector(
            {
              ...connectOpts,
              hostname: pinned.address,
              servername: tlsServername,
            },
            (err, socket) => {
              if (err || !socket) {
                callback(err ?? new Error('Socket connection failed'), null);
                return;
              }
              const remoteAddress = (socket as { remoteAddress?: string }).remoteAddress;
              if (
                typeof remoteAddress === 'string' &&
                remoteAddress.length > 0 &&
                isDisallowedIp(remoteAddress)
              ) {
                destroyStreamSafely(socket);
                callback(
                  new StepError({
                    message: `Egress blocked at socket peer for ${redactedUrl}`,
                    category: 'VALIDATION',
                    code: 'EGRESS_BLOCKED',
                    retryable: false,
                    details: {
                      code: 'EGRESS_BLOCKED',
                      requestSent: false,
                      url: redactedUrl,
                    },
                  }),
                  null
                );
                return;
              }
              requestDispatched = true;
              callback(null, socket);
            }
          );
        },
      });
      this.activeAgents.add(agent);

      const requestOptions = {
        dispatcher: agent,
        method,
        headers: flatHeaders,
        body: requestBody,
        maxRedirections: 0,
        signal: combinedSignal,
      } as Parameters<typeof undiciRequest>[1];

      const response = await undiciRequest(validatedUrl, requestOptions);

      const responseHeaders = toWebHeaders(response.headers);
      const status = response.statusCode;

      const postDispatchFailureCategory = effect === 'write' ? 'UNKNOWN' : 'VALIDATION';

      if (
        REDIRECT_STATUS_CODES.has(status) ||
        (status >= 300 && status < 400 && responseHeaders.has('location'))
      ) {
        destroyStreamSafely(response.body);
        throw new StepError({
          message: `HTTP redirect (${status}) blocked for ${redactedUrl}`,
          category: postDispatchFailureCategory,
          code: 'EGRESS_BLOCKED',
          statusCode: status,
          retryable: false,
          details: {
            code: 'EGRESS_BLOCKED',
            requestSent: true,
            redirectBlocked: true,
            streamCancelled: true,
            url: redactedUrl,
          },
        });
      }

      if (NO_BODY_STATUS_CODES.has(status) || method === 'HEAD') {
        destroyStreamSafely(response.body);
        return await consumeResponse({
          status,
          headers: responseHeaders,
          bodyStream: null,
          encoding: 'none',
          combinedSignal,
          redactedUrl,
          isTimedOut: () => timedOut,
        });
      }

      const rawContentLength = responseHeaders.get('content-length')?.trim();
      if (rawContentLength && /^\d+$/.test(rawContentLength)) {
        const declaredLength = Number(rawContentLength);
        if (declaredLength > this.maxResponseBytes) {
          destroyStreamSafely(response.body);
          throw new StepError({
            message: `Declared Content-Length ${declaredLength} exceeds ${this.maxResponseBytes} bytes for ${redactedUrl}`,
            category: postDispatchFailureCategory,
            code: 'RESPONSE_TOO_LARGE',
            statusCode: status,
            retryable: false,
            details: {
              code: 'RESPONSE_TOO_LARGE',
              requestSent: true,
              streamCancelled: true,
              maxBytes: this.maxResponseBytes,
              observedBytes: declaredLength,
              url: redactedUrl,
            },
          });
        }
      }

      let encoding: SupportedContentEncoding;
      try {
        encoding = parseContentEncoding(responseHeaders.get('content-encoding'), redactedUrl, effect);
      } catch (err) {
        destroyStreamSafely(response.body);
        throw err;
      }

      return await consumeResponse({
        status,
        headers: responseHeaders,
        bodyStream: response.body as unknown as Readable,
        encoding,
        combinedSignal,
        redactedUrl,
        isTimedOut: () => timedOut,
      });
    } catch (err) {
      if (err instanceof SafeHttpConsumerError) {
        throw err.cause;
      }
      if (err instanceof StepError) {
        throw err;
      }

      const errCode = (err as { code?: unknown } | null)?.code;
      if (errCode === 'UND_ERR_RES_EXCEEDED_MAX_SIZE') {
        throw createTooLargeResponseError('wire', this.maxResponseBytes, this.maxResponseBytes, redactedUrl, effect);
      }

      if (!requestDispatched) {
        throw new StepError({
          message: `HTTP request failed before dispatch for ${redactedUrl}`,
          category: 'NETWORK',
          retryable: false,
          details: {
            requestSent: false,
            timedOut,
            aborted: init.signal.aborted,
            url: redactedUrl,
          },
        });
      }

      throw new StepError({
        message: timedOut
          ? `HTTP request timed out for ${redactedUrl}`
          : init.signal.aborted
            ? `HTTP request aborted after dispatch for ${redactedUrl}`
            : `HTTP transport error for ${redactedUrl}`,
        category: effect === 'write' ? 'UNKNOWN' : 'NETWORK',
        retryable: false,
        details: {
          requestSent: true,
          timedOut,
          aborted: init.signal.aborted,
          url: redactedUrl,
        },
      });
    } finally {
      clearTimeout(timer);
      if (agent) {
        this.activeAgents.delete(agent);
        await destroyAgentSafely(agent);
      }
    }
  }
}

class SafeHttpConsumerError extends Error {
  constructor(public readonly cause: unknown) {
    super('SafeHttpStream consumer error');
  }
}
