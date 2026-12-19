export type FakeMcpExpectedAuth =
  | { type: 'none' }
  | { type: 'bearer'; token: string; validateToken?: (token: string) => boolean }
  | { type: 'bearer'; validateToken: (token: string) => boolean; token?: string }
  | { type: 'basic'; username: string; password: string }
  | { type: 'api_key'; value: string; headerName?: string; queryParam?: string };

export interface FakeMcpToolContext {
  protocolVersion: string;
  sessionId: string | null;
}

export interface FakeMcpToolDefinition {
  name: string;
  title?: string;
  description?: string;
  kind?: 'read' | 'write';
  annotations?: Record<string, unknown>;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  handler?: (
    args: Record<string, unknown>,
    ctx: FakeMcpToolContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface FakeMcpServerRequestSpec {
  id?: string | number;
  method: string;
  params?: unknown;
  waitTimeoutMs?: number;
}

export interface FakeMcpFault {
  once?: boolean;
  delayMs?: number;
  httpStatus?: number;
  httpMessage?: string;
  mode?: 'sse';
  wrongId?: string | number;
  jsonRpcError?: { code: number; message: string; data?: unknown };
  responseHeaders?: Record<string, string>;
  oversizedSseBytes?: number;
  progressNotifications?: Array<Record<string, unknown>>;
  serverRequests?: FakeMcpServerRequestSpec[];
  keepOpenAfterResultMs?: number;
  expireSessionOnCall?: boolean;
  isError?: boolean;
  errorText?: string;
  badStructuredContent?: unknown;
  gzip?: boolean;
}

export interface FakeMcpRecordedRequest {
  httpMethod: string;
  pathname: string;
  rpcMethod: string;
  rpcId: string | number | undefined;
  sessionId: string | null;
  protocolVersion: string | null;
}

export interface FakeMcpDeleteCall {
  sessionId: string | null;
  protocolVersion: string | null;
  pathname: string;
}

export interface FakeMcpSessionRecord {
  id: string;
  protocolVersion: string;
  path: string;
  createdAt: number;
}

export interface FakeMcpServerOptions {
  port?: number;
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
  serverInfo?: { name: string; version: string };
  issueSessionId?: boolean;
  requireSessionId?: boolean;
  notificationsInitializedStatus?: number;
  allowDelete?: boolean;
  expectedAuth?: FakeMcpExpectedAuth | null;
  tools?: FakeMcpToolDefinition[];
  pageSize?: number;
  toolHandlers?: Record<
    string,
    (
      args: Record<string, unknown>,
      ctx: FakeMcpToolContext,
    ) => Promise<Record<string, unknown>> | Record<string, unknown>
  >;
  sseForToolsList?: boolean;
}

export interface FakeMcpServer {
  port: number;
  origin: string;
  url(path?: string): URL;
  methods: string[];
  requests: FakeMcpRecordedRequest[];
  deleteCalls: FakeMcpDeleteCall[];
  receivedJsonRpcResponses: Array<Record<string, unknown>>;
  serverRequestsSent: Array<Record<string, unknown>>;
  sessions: Map<string, FakeMcpSessionRecord>;
  readonly writeCalls: number;
  readonly readCalls: number;
  readonly toolCallsByName: Record<string, number>;
  setProtocolVersion(nextVersion: string): void;
  setCapabilities(nextCapabilities: Record<string, unknown>): void;
  setTools(nextTools: FakeMcpToolDefinition[]): void;
  setPageSize(nextPageSize: number): void;
  setAllowDelete(allowed: boolean): void;
  setFault(target: string, fault: FakeMcpFault): void;
  clearFault(target?: string): void;
  expireAllSessions(): void;
  resetTracking(): void;
  close(): Promise<void>;
}

export function startFakeMcpServer(options?: FakeMcpServerOptions): Promise<FakeMcpServer>;
