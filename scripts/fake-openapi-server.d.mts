import type { IncomingMessage, Server, ServerResponse } from 'node:http';

export interface FakeOpenApiSpecOptions {
  title?: string;
  version?: string;
}

export interface FakeOpenApiStats {
  readCalls: number;
  writeCalls: number;
  locationRequests: number;
  externalRefRequests: number;
  callsByRoute: Record<string, number>;
  lastAuthorizationHeader: string | null;
  acceptedBearerTokens: string[];
}

export interface FakeOpenApiRequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  routePath: string;
  url: URL;
  stats: FakeOpenApiStats;
}

export interface FakeOpenApiServerOptions extends FakeOpenApiSpecOptions {
  port?: number;
  basePath?: string;
  timeoutDelayMs?: number;
  spec?: Record<string, unknown>;
  requiredBearerToken?: string;
  validateBearerToken?: (token: string, req: IncomingMessage) => boolean;
  requiredApiKeyHeader?: { name: string; value: string };
  requiredApiKeyQuery?: { name: string; value: string };
  requiredBasicAuth?: { username: string; password: string };
  onRequest?: (ctx: FakeOpenApiRequestContext) => Promise<boolean | void> | boolean | void;
}

export interface FakeOpenApiServer {
  server: Server;
  port: number;
  origin: string;
  basePath: string;
  baseUrl: URL;
  spec: Record<string, unknown>;
  stats: FakeOpenApiStats;
  resetStats(): void;
  url(path?: string): URL;
  close(): Promise<void>;
}

export function buildFakeOpenApiSpec(options?: FakeOpenApiSpecOptions): Record<string, unknown>;
export function startFakeOpenApiServer(options?: FakeOpenApiServerOptions): Promise<FakeOpenApiServer>;
