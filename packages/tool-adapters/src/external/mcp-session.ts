import crypto from 'node:crypto';
import {
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  isMcpProtocolVersion,
  type McpProtocolVersion,
} from '@wap/tool-schemas';
import { StepError } from '../base-adapter.js';
import { assertNoSecretQueryParams, redactUrlForLog } from '../http/address-policy.js';

export const DEFAULT_MCP_SESSION_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_MCP_SESSION_MAX_ENTRIES = 256;
export const MCP_DELETE_TIMEOUT_MS = 2_000;

export interface McpSessionScope {
  workspaceKey: string;
  connectorId: string;
  actorUserId: string;
  credentialId: string;
  identityVersion: number;
  endpointUrl: URL | string;
  endpointOrigin?: string;
  authConfigHash: string;
  authConfigVersion: number;
}

export interface McpSessionEntry {
  scopeKey: string;
  connectorId: string;
  endpointUrl: string;
  endpointOrigin: string;
  protocolVersion: McpProtocolVersion;
  sessionId: string | null;
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
}

export type McpSessionCloseHandler = (entry: McpSessionEntry) => Promise<void>;

export interface McpSessionManagerOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface StoredSessionRecord {
  entry: McpSessionEntry;
  closeHandler?: McpSessionCloseHandler;
}

/**
 * Deterministic canonical JSON serializer matching connector policy hashing semantics.
 */
function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return 'null';
  }
  if (typeof value === 'bigint') {
    throw new TypeError('Cannot serialize BigInt in canonicalJson');
  }
  if (typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
    return canonicalJson((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined || typeof item === 'function' || typeof item === 'symbol'
        ? 'null'
        : canonicalJson(item),
    );
    return `[${items.join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sortedKeys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const key of sortedKeys) {
      const prop = Object.getOwnPropertyDescriptor(obj, key)?.value;
      if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
        continue;
      }
      parts.push(`${JSON.stringify(key)}:${canonicalJson(prop)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

/**
 * Validates that the server-selected MCP protocolVersion is strictly one of the
 * Phase 3 supported revisions (`2025-06-18` or `2025-03-26`).
 */
export function negotiateMcpProtocolVersion(serverVersion: unknown): McpProtocolVersion {
  if (isMcpProtocolVersion(serverVersion)) {
    return serverVersion;
  }
  const versionLabel = typeof serverVersion === 'string' ? serverVersion : String(serverVersion);
  throw new StepError({
    message: `Unsupported MCP protocolVersion '${versionLabel}'`,
    category: 'VALIDATION',
    code: 'UNSUPPORTED_MCP_PROTOCOL_VERSION',
    retryable: false,
    details: {
      code: 'UNSUPPORTED_MCP_PROTOCOL_VERSION',
      requestSent: false,
      serverVersion: versionLabel,
      supportedVersions: [...SUPPORTED_MCP_PROTOCOL_VERSIONS],
    },
  });
}

/**
 * Normalizes an MCP endpoint URL by validating non-secret query parameters, stripping
 * fragments and userinfo, and canonicalizing query parameter order deterministically.
 */
export function normalizeMcpEndpointUrl(endpointUrl: URL | string): {
  endpointUrl: string;
  endpointOrigin: string;
} {
  let parsed: URL;
  try {
    parsed = endpointUrl instanceof URL ? new URL(endpointUrl.href) : new URL(endpointUrl);
  } catch {
    throw new StepError({
      message: 'Invalid MCP endpoint URL',
      category: 'VALIDATION',
      code: 'INVALID_MCP_ENDPOINT',
      retryable: false,
      details: { code: 'INVALID_MCP_ENDPOINT', requestSent: false },
    });
  }

  if (!parsed.origin || parsed.origin === 'null') {
    throw new StepError({
      message: `Invalid MCP endpoint origin for ${redactUrlForLog(parsed)}`,
      category: 'VALIDATION',
      code: 'INVALID_MCP_ENDPOINT',
      retryable: false,
      details: { code: 'INVALID_MCP_ENDPOINT', requestSent: false },
    });
  }

  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';
  assertNoSecretQueryParams(parsed);

  const sortedEntries = Array.from(parsed.searchParams.entries()).sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0,
  );
  const canonicalParams = new URLSearchParams();
  for (const [key, value] of sortedEntries) {
    canonicalParams.append(key, value);
  }
  const canonicalQuery = canonicalParams.toString();

  return {
    endpointUrl: `${parsed.origin}${parsed.pathname}${canonicalQuery ? `?${canonicalQuery}` : ''}`,
    endpointOrigin: parsed.origin,
  };
}

/**
 * Computes the strict `P2-01` session isolation key across workspace, connector, actor,
 * credential identity, normalized endpoint URL/origin, and authConfig hash/version.
 */
export function computeMcpSessionScopeKey(scope: McpSessionScope): string {
  const normalized = normalizeMcpEndpointUrl(scope.endpointUrl);
  const canonicalPayload = {
    workspaceKey: scope.workspaceKey,
    connectorId: scope.connectorId,
    actorUserId: scope.actorUserId,
    credentialId: scope.credentialId,
    identityVersion: scope.identityVersion,
    endpointUrl: normalized.endpointUrl,
    endpointOrigin: scope.endpointOrigin ?? normalized.endpointOrigin,
    authConfigHash: scope.authConfigHash,
    authConfigVersion: scope.authConfigVersion,
  };
  return crypto.createHash('sha256').update(canonicalJson(canonicalPayload), 'utf8').digest('hex');
}

function clampPositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(1, Math.floor(value));
}

/**
 * Bounded in-memory MCP session cache with TTL expiry, LRU eviction,
 * immediate connector invalidation, and best-effort `DELETE` close dispatch (`P2-01`).
 */
export class McpSessionManager {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, StoredSessionRecord>();
  private readonly pendingCloses = new Set<Promise<void>>();

  constructor(options: McpSessionManagerOptions = {}) {
    this.ttlMs = clampPositiveInt(options.ttlMs, DEFAULT_MCP_SESSION_TTL_MS);
    this.maxEntries = clampPositiveInt(options.maxEntries, DEFAULT_MCP_SESSION_MAX_ENTRIES);
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  get(scope: McpSessionScope): McpSessionEntry | null {
    const scopeKey = computeMcpSessionScopeKey(scope);
    const record = this.entries.get(scopeKey);
    if (!record) {
      return null;
    }

    const currentTime = this.now();
    if (currentTime >= record.entry.expiresAt) {
      this.entries.delete(scopeKey);
      this.scheduleBestEffortClose(record);
      return null;
    }

    // Refresh LRU order
    this.entries.delete(scopeKey);
    record.entry.lastUsedAt = currentTime;
    this.entries.set(scopeKey, record);
    return { ...record.entry };
  }

  set(
    scope: McpSessionScope,
    session: {
      protocolVersion: McpProtocolVersion;
      sessionId: string | null;
      closeHandler?: McpSessionCloseHandler;
    },
  ): McpSessionEntry {
    const scopeKey = computeMcpSessionScopeKey(scope);
    const normalized = normalizeMcpEndpointUrl(scope.endpointUrl);
    const currentTime = this.now();

    const existing = this.entries.get(scopeKey);
    if (existing) {
      this.entries.delete(scopeKey);
      if (existing.entry.sessionId && existing.entry.sessionId !== session.sessionId) {
        this.scheduleBestEffortClose(existing);
      }
    }

    this.pruneExpired(currentTime);

    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.scheduleBestEffortClose(oldest);
      }
    }

    const entry: McpSessionEntry = {
      scopeKey,
      connectorId: scope.connectorId,
      endpointUrl: normalized.endpointUrl,
      endpointOrigin: scope.endpointOrigin ?? normalized.endpointOrigin,
      protocolVersion: session.protocolVersion,
      sessionId: session.sessionId,
      createdAt: currentTime,
      lastUsedAt: currentTime,
      expiresAt: currentTime + this.ttlMs,
    };

    this.entries.set(scopeKey, {
      entry,
      closeHandler: session.closeHandler,
    });
    return { ...entry };
  }

  /**
   * Immediately evicts a session by scope (for example after HTTP 404 expiry) without firing DELETE.
   */
  delete(scope: McpSessionScope): boolean {
    const scopeKey = computeMcpSessionScopeKey(scope);
    return this.entries.delete(scopeKey);
  }

  /**
   * Immediately evicts all cached sessions belonging to `connectorId` and issues
   * best-effort `DELETE` closes (`2s` timeout, ignoring `405` and transport errors).
   */
  async invalidateConnectorSessions(connectorId: string): Promise<number> {
    const evicted: StoredSessionRecord[] = [];
    for (const [key, record] of this.entries.entries()) {
      if (record.entry.connectorId === connectorId) {
        this.entries.delete(key);
        evicted.push(record);
      }
    }

    await Promise.allSettled(evicted.map((record) => this.runBestEffortClose(record)));
    return evicted.length;
  }

  async closeAll(): Promise<void> {
    const allRecords = Array.from(this.entries.values());
    this.entries.clear();
    await Promise.allSettled([
      ...allRecords.map((record) => this.runBestEffortClose(record)),
      ...Array.from(this.pendingCloses),
    ]);
  }

  private pruneExpired(currentTime: number = this.now()): void {
    for (const [key, record] of this.entries.entries()) {
      if (currentTime >= record.entry.expiresAt) {
        this.entries.delete(key);
        this.scheduleBestEffortClose(record);
      }
    }
  }

  private scheduleBestEffortClose(record: StoredSessionRecord): void {
    if (!record.closeHandler) return;
    const task = this.runBestEffortClose(record).finally(() => {
      this.pendingCloses.delete(task);
    });
    this.pendingCloses.add(task);
  }

  private async runBestEffortClose(record: StoredSessionRecord): Promise<void> {
    if (!record.closeHandler) return;
    try {
      await record.closeHandler({ ...record.entry });
    } catch {
      // Best-effort DELETE close must never throw
    }
  }
}
