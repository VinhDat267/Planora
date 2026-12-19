import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginRuntimeContext } from '@wap/tool-schemas';
import {
  McpSessionManager,
  SafeHttpClient,
  StepError,
  decryptCredentials,
  encryptCredentials,
  redactUrlForLog,
  validateExternalOAuth2AuthConfig,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import { createApp } from '../../src/app.js';
import { generateAccessToken, type AuthUser } from '../../src/auth/jwt.js';
import {
  ExternalConnectorRepo,
  ExternalConnectorRepoError,
  type ConnectorForOAuthSnapshot,
  type ConnectorForSyncSnapshot,
  type ExternalConnectorDto,
  type ExternalRuntimeConnectorSnapshot,
} from '../../src/db/repositories/external-connector-repo.js';
import type {
  ConsumePluginOAuthStateInput,
  CreatePluginOAuthStateInput,
  PluginOAuthStateRow,
} from '../../src/db/repositories/plugin-oauth-state-repo.js';
import type { SessionRepo } from '../../src/db/repositories/session-repo.js';
import type { WorkspaceRepo } from '../../src/db/repositories/workspace-repo.js';
import {
  ConnectorCredentialError,
  ExternalCredentialVault,
  type ActiveDispatchSecret,
  type CredentialKind,
  type CredentialMetadataDto,
  type UpsertOAuthGrantFromCallbackInput,
} from '../../src/services/external/credentials.js';
import { ExternalConnectorHost } from '../../src/services/external/host.js';
import {
  assertConnectorPermission,
  computeAuthConfigHash,
  type ConnectorActor,
} from '../../src/services/external/policy.js';
import {
  PLUGIN_OAUTH_BROWSER_COOKIE,
  PluginOAuthEngine,
  computeSha256Hex,
  type PluginOAuthStateStore,
} from '../../src/services/plugins/oauth-engine.js';
import type {
  AcquireAccessTokenRequest,
  LeaseTokenManager,
  ManagedAccessToken,
} from '../../src/services/plugins/token-manager.js';

const JWT_SECRET = 'test-jwt-secret-external-oauth-runtime';
const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const APP_BASE_URL = 'http://127.0.0.1:5174';
const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

async function startLoopbackServer(
  handler: (req: IncomingMessage, res: ServerResponse, bodyText: string) => void | Promise<void>,
): Promise<{ baseUrl: string; host: string; close: () => Promise<void> }> {
  const sockets = new Set<import('node:net').Socket>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    await handler(req, res, Buffer.concat(chunks).toString('utf8'));
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    host: `127.0.0.1:${port}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createMemoryStateStore(): PluginOAuthStateStore & { rows: Map<string, PluginOAuthStateRow> } {
  const rows = new Map<string, PluginOAuthStateRow>();
  return {
    rows,
    async createState(input: CreatePluginOAuthStateInput, nowMs = Date.now()): Promise<PluginOAuthStateRow> {
      const row: PluginOAuthStateRow = {
        state_hash: input.stateHash,
        plugin_id: input.pluginId,
        connector_id: input.connectorId,
        workspace_mode: input.workspaceMode,
        workspace_id: input.workspaceId,
        user_id: input.userId.toLowerCase(),
        session_id: input.sessionId.toLowerCase(),
        code_verifier: input.codeVerifier,
        browser_binding_hash: input.browserBindingHash,
        issuer_verification_mode: input.issuerVerificationMode,
        expected_issuer: input.expectedIssuer,
        redirect_uri: input.redirectUri,
        auth_config_hash: input.authConfigHash,
        auth_config_version: input.authConfigVersion,
        expected_grant_identity_version: input.expectedGrantIdentityVersion ?? null,
        return_to: input.returnTo,
        expires_at: input.expiresAt,
        created_at: new Date(nowMs),
      };
      rows.set(row.state_hash, row);
      return row;
    },
    async consumeState(input: ConsumePluginOAuthStateInput, nowMs = Date.now()) {
      const row = rows.get(input.stateHash);
      if (
        !row ||
        row.user_id !== input.userId.toLowerCase() ||
        row.session_id !== input.sessionId.toLowerCase() ||
        row.browser_binding_hash !== input.browserBindingHash ||
        row.expires_at.getTime() <= nowMs
      ) {
        return null;
      }
      rows.delete(input.stateHash);
      const hasOtherPendingStates = Array.from(rows.values()).some(
        (other) =>
          other.user_id === row.user_id &&
          other.session_id === row.session_id &&
          other.browser_binding_hash === row.browser_binding_hash &&
          other.expires_at.getTime() > nowMs,
      );
      return { state: row, hasOtherPendingStates };
    },
  };
}

function createInMemoryExternalHarness() {
  interface StoredConnector {
    id: string;
    ownerType: 'personal' | 'organization';
    workspaceId: string | null;
    ownerUserId: string | null;
    slug: string;
    displayName: string;
    description: string;
    driverType: 'mcp_http' | 'openapi_rest';
    status: 'active' | 'paused' | 'error';
    endpointUrl: string | null;
    baseUrl: string | null;
    endpointOrigin: string;
    authType: 'none' | 'api_key' | 'bearer' | 'basic' | 'oauth2_pkce';
    authOwnership: 'shared' | 'per_member';
    authConfig: Record<string, unknown>;
    authConfigHash: string;
    authConfigVersion: number;
    keywords: string[];
    policyVersion: number;
    createdBy: string;
  }

  interface StoredCredential {
    id: string;
    connectorId: string;
    credentialKind: CredentialKind;
    userId: string | null;
    status: 'active' | 'revoked' | 'reconnect_required';
    identityVersion: number;
    boundEndpointOrigin: string;
    boundAuthConfigHash: string;
    encryptedSecret: string | null;
    tokenExpiresAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }

  const connectors = new Map<string, StoredConnector>();
  const creds = new Map<string, StoredCredential[]>();
  const members = new Map<string, { workspaceId: string; workspaceName: string; role: 'admin' | 'member'; status: 'active' | 'pending' | 'disabled' }>();
  const sessions = new Map<string, AuthUser>();

  const registerUser = (
    userId: string,
    email: string,
    org?: { workspaceId: string; role: 'admin' | 'member'; status?: 'active' | 'pending' | 'disabled' },
  ) => {
    const sid = randomUUID();
    const user: AuthUser = { id: userId, email, name: email, sid, role: 'member', status: 'active' };
    sessions.set(`${sid}:${userId}`, user);
    if (org) {
      members.set(`${org.workspaceId.toLowerCase()}:${userId.toLowerCase()}`, {
        workspaceId: org.workspaceId.toLowerCase(),
        workspaceName: 'Test Org',
        role: org.role,
        status: org.status ?? 'active',
      });
    }
    const token = generateAccessToken(user, JWT_SECRET, sid).accessToken;
    return { userId, sid, token };
  };

  const sessionRepo = {
    async findActiveUser(sid: string, userId: string): Promise<AuthUser | null> {
      return sessions.get(`${sid}:${userId}`) ?? null;
    },
  } as unknown as SessionRepo;

  const workspaceRepo = {
    async findMember(workspaceId: string, userId: string) {
      return members.get(`${workspaceId.toLowerCase()}:${userId.toLowerCase()}`) ?? null;
    },
  } as unknown as WorkspaceRepo;

  const enrichActor = (actor: ConnectorActor): ConnectorActor => {
    if (actor.workspaceMode === 'organization' && actor.workspaceId) {
      const m = members.get(`${actor.workspaceId.toLowerCase()}:${actor.userId.toLowerCase()}`);
      return {
        ...actor,
        userId: actor.userId.toLowerCase(),
        workspaceId: actor.workspaceId.toLowerCase(),
        orgRole: m?.role ?? null,
        membershipStatus: m?.status ?? null,
      };
    }
    return { ...actor, userId: actor.userId.toLowerCase(), workspaceId: null };
  };

  const toDto = (c: StoredConnector): ExternalConnectorDto => ({
    id: c.id,
    ownerType: c.ownerType,
    workspaceId: c.workspaceId,
    ownerUserId: c.ownerUserId,
    slug: c.slug,
    displayName: c.displayName,
    description: c.description,
    driverType: c.driverType,
    status: c.status,
    endpointUrl: c.endpointUrl ? redactUrlForLog(c.endpointUrl) : null,
    baseUrl: c.baseUrl ? redactUrlForLog(c.baseUrl) : null,
    endpointOrigin: c.endpointOrigin,
    authType: c.authType,
    authOwnership: c.authOwnership,
    authConfig: c.authConfig,
    authConfigHash: c.authConfigHash,
    authConfigVersion: c.authConfigVersion,
    keywords: c.keywords,
    specSha256: null,
    policyVersion: c.policyVersion,
    lastSyncedAt: null,
    syncEpoch: null,
    lastError: null,
    createdBy: c.createdBy,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const connectorRepo = {
    _connectors: connectors,
    async listConnectorsForActor(actor: ConnectorActor): Promise<ExternalConnectorDto[]> {
      const verified = enrichActor(actor);
      return Array.from(connectors.values())
        .filter((c) =>
          verified.workspaceMode === 'personal'
            ? c.ownerType === 'personal' && c.ownerUserId === verified.userId
            : c.ownerType === 'organization' && c.workspaceId === verified.workspaceId,
        )
        .map(toDto);
    },
    async getConnectorForActor(actor: ConnectorActor, connectorId: string): Promise<ExternalConnectorDto | null> {
      const verified = enrichActor(actor);
      const c = connectors.get(connectorId.toLowerCase());
      if (!c) return null;
      assertConnectorPermission(verified, c, 'use_in_chat');
      return toDto(c);
    },
    async getConnectorForOAuth(
      actor: ConnectorActor,
      connectorId: string,
      opts?: { requireOAuthConnectPermission?: boolean },
    ): Promise<ConnectorForOAuthSnapshot | null> {
      const verified = enrichActor(actor);
      const c = connectors.get(connectorId.toLowerCase());
      if (!c) return null;
      assertConnectorPermission(verified, c, 'use_in_chat');
      if (opts?.requireOAuthConnectPermission) {
        const action = c.authOwnership === 'per_member' ? 'manage_member_grant' : 'manage_shared_secret';
        assertConnectorPermission(
          verified,
          c,
          action,
          action === 'manage_member_grant' ? verified.userId : undefined,
        );
      }
      return {
        id: c.id,
        ownerType: c.ownerType,
        workspaceId: c.workspaceId,
        ownerUserId: c.ownerUserId,
        slug: c.slug,
        displayName: c.displayName,
        driverType: c.driverType,
        status: c.status,
        endpointUrl: c.endpointUrl,
        baseUrl: c.baseUrl,
        endpointOrigin: c.endpointOrigin,
        authType: c.authType,
        authOwnership: c.authOwnership,
        authConfig: c.authConfig,
        authConfigHash: c.authConfigHash,
        authConfigVersion: c.authConfigVersion,
      };
    },
    async getConnectorForSync(actor: ConnectorActor, connectorId: string): Promise<ConnectorForSyncSnapshot> {
      const verified = enrichActor(actor);
      const c = connectors.get(connectorId.toLowerCase());
      if (!c) throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      assertConnectorPermission(verified, c, 'sync');
      return {
        id: c.id,
        ownerType: c.ownerType,
        workspaceId: c.workspaceId,
        ownerUserId: c.ownerUserId,
        slug: c.slug,
        displayName: c.displayName,
        driverType: c.driverType,
        status: c.status,
        endpointUrl: c.endpointUrl,
        baseUrl: c.baseUrl,
        endpointOrigin: c.endpointOrigin,
        authType: c.authType,
        authOwnership: c.authOwnership,
        authConfig: c.authConfig,
        authConfigHash: c.authConfigHash,
        authConfigVersion: c.authConfigVersion,
        policyVersion: c.policyVersion,
        syncEpoch: null,
        specSha256: null,
      };
    },
    async createConnector(actor: ConnectorActor, input: any): Promise<ExternalConnectorDto> {
      const verified = enrichActor(actor);
      const ownerScope =
        verified.workspaceMode === 'personal'
          ? { ownerType: 'personal' as const, workspaceId: null, ownerUserId: verified.userId }
          : { ownerType: 'organization' as const, workspaceId: verified.workspaceId!, ownerUserId: null };
      assertConnectorPermission(verified, ownerScope, 'crud');
      const authOwnership = input.authOwnership ?? 'shared';
      const targetUrl = input.driverType === 'mcp_http' ? new URL(input.endpointUrl) : new URL(input.baseUrl);
      const authConfig =
        input.authType === 'oauth2_pkce'
          ? (validateExternalOAuth2AuthConfig(input.authConfig, input.addressPolicy) as unknown as Record<string, unknown>)
          : (input.authConfig ?? {});
      const id = randomUUID().toLowerCase();
      const authConfigHash = computeAuthConfigHash({
        authType: input.authType,
        authOwnership,
        endpointOrigin: targetUrl.origin,
        authConfig,
      });
      const stored: StoredConnector = {
        id,
        ...ownerScope,
        slug: input.slug,
        displayName: input.displayName,
        description: input.description ?? '',
        driverType: input.driverType,
        status: 'active',
        endpointUrl: input.driverType === 'mcp_http' ? targetUrl.href : null,
        baseUrl: input.driverType === 'openapi_rest' ? targetUrl.href : null,
        endpointOrigin: targetUrl.origin,
        authType: input.authType,
        authOwnership,
        authConfig,
        authConfigHash,
        authConfigVersion: 1,
        keywords: input.keywords ?? [],
        policyVersion: 1,
        createdBy: verified.userId,
      };
      connectors.set(id, stored);
      return toDto(stored);
    },
    async updateConnectorConfig(actor: ConnectorActor, connectorId: string, patch: any): Promise<ExternalConnectorDto> {
      const verified = enrichActor(actor);
      const c = connectors.get(connectorId.toLowerCase());
      if (!c) throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      assertConnectorPermission(verified, c, 'crud');
      if (patch.status) {
        c.status = patch.status;
      }
      if (patch.endpointUrl) {
        const parsed = new URL(patch.endpointUrl);
        c.endpointUrl = parsed.href;
        c.endpointOrigin = parsed.origin;
      }
      if (patch.baseUrl) {
        const parsed = new URL(patch.baseUrl);
        c.baseUrl = parsed.href;
        c.endpointOrigin = parsed.origin;
      }
      if (patch.authConfig) {
        c.authConfig =
          c.authType === 'oauth2_pkce'
            ? (validateExternalOAuth2AuthConfig(patch.authConfig, patch.addressPolicy) as unknown as Record<string, unknown>)
            : patch.authConfig;
      }
      c.authConfigHash = computeAuthConfigHash({
        authType: c.authType,
        authOwnership: c.authOwnership,
        endpointOrigin: c.endpointOrigin,
        authConfig: c.authConfig,
      });
      c.authConfigVersion += 1;
      c.policyVersion += 1;
      return toDto(c);
    },
    async listToolsForConnector() {
      return [];
    },
    async syncDiscoveredTools(_actor: ConnectorActor, _id: string, tools: any[]) {
      return {
        policyVersion: 2,
        tools,
        rugPulledTools: [],
        disappearedTools: [],
        syncEpoch: new Date().toISOString(),
      };
    },
  } as unknown as ExternalConnectorRepo & { _connectors: Map<string, StoredConnector> };

  const vault = {
    _creds: creds,
    async upsertSecret(actor: ConnectorActor, input: any): Promise<CredentialMetadataDto> {
      const verified = enrichActor(actor);
      const c = connectors.get(input.connectorId.toLowerCase());
      if (!c) throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      const action =
        input.credentialKind === 'client_secret'
          ? 'manage_client_secret'
          : input.credentialKind === 'member_grant'
            ? 'manage_member_grant'
            : 'manage_shared_secret';
      assertConnectorPermission(verified, c, action, input.credentialKind === 'member_grant' ? verified.userId : undefined);
      const list = creds.get(c.id) ?? [];
      const userId = input.credentialKind === 'member_grant' ? verified.userId : null;
      const existing = list.find((item) => item.credentialKind === input.credentialKind && item.userId === userId);
      const encrypted = encryptCredentials(input.secretPayload, ENCRYPTION_KEY);
      if (existing) {
        existing.status = 'active';
        existing.identityVersion += 1;
        existing.boundEndpointOrigin = c.endpointOrigin;
        existing.boundAuthConfigHash = c.authConfigHash;
        existing.encryptedSecret = encrypted;
        existing.tokenExpiresAt = input.tokenExpiresAt ?? null;
        existing.updatedAt = new Date();
        return {
          id: existing.id,
          connectorId: c.id,
          credentialKind: existing.credentialKind,
          userId: existing.userId,
          status: existing.status,
          identityVersion: existing.identityVersion,
          boundEndpointOrigin: existing.boundEndpointOrigin,
          boundAuthConfigHash: existing.boundAuthConfigHash,
          authConfigVersion: c.authConfigVersion,
          tokenExpiresAt: existing.tokenExpiresAt,
          refreshState: 'idle',
          createdAt: existing.createdAt,
          updatedAt: existing.updatedAt,
        };
      }
      const created: StoredCredential = {
        id: randomUUID(),
        connectorId: c.id,
        credentialKind: input.credentialKind,
        userId,
        status: 'active',
        identityVersion: 1,
        boundEndpointOrigin: c.endpointOrigin,
        boundAuthConfigHash: c.authConfigHash,
        encryptedSecret: encrypted,
        tokenExpiresAt: input.tokenExpiresAt ?? null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      list.push(created);
      creds.set(c.id, list);
      return {
        id: created.id,
        connectorId: c.id,
        credentialKind: created.credentialKind,
        userId: created.userId,
        status: created.status,
        identityVersion: created.identityVersion,
        boundEndpointOrigin: created.boundEndpointOrigin,
        boundAuthConfigHash: created.boundAuthConfigHash,
        authConfigVersion: c.authConfigVersion,
        tokenExpiresAt: created.tokenExpiresAt,
        refreshState: 'idle',
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      };
    },
    async upsertOAuthGrantFromCallback(input: UpsertOAuthGrantFromCallbackInput): Promise<CredentialMetadataDto> {
      const verified = enrichActor(input.actor);
      const c = connectors.get(input.connectorId.toLowerCase());
      if (!c) throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      const kind: CredentialKind = c.authOwnership === 'per_member' ? 'member_grant' : 'shared_secret';
      const action = kind === 'member_grant' ? 'manage_member_grant' : 'manage_shared_secret';
      assertConnectorPermission(verified, c, action, kind === 'member_grant' ? verified.userId : undefined);
      if (
        c.status !== 'active' ||
        c.authType !== 'oauth2_pkce' ||
        c.authConfigVersion !== input.expectedAuthConfigVersion ||
        c.authConfigHash !== input.expectedAuthConfigHash ||
        (input.expectedEndpointOrigin !== undefined && c.endpointOrigin !== input.expectedEndpointOrigin)
      ) {
        throw new ConnectorCredentialError(409, 'CONNECTOR_CONFIG_CHANGED', 'Connector config drifted.');
      }
      if (
        !Number.isSafeInteger(input.expectedGrantIdentityVersion) ||
        input.expectedGrantIdentityVersion < 0
      ) {
        throw new ConnectorCredentialError(
          409,
          'OAUTH_GRANT_SUPERSEDED',
          'Expected grant identity version is missing or invalid.',
        );
      }
      const list = creds.get(c.id) ?? [];
      const targetUserId = kind === 'member_grant' ? verified.userId : null;
      const existing = list.find(
        (item) => item.credentialKind === kind && item.userId === targetUserId,
      );
      const currentVersion = existing ? existing.identityVersion : 0;
      if (currentVersion !== input.expectedGrantIdentityVersion) {
        throw new ConnectorCredentialError(
          409,
          'OAUTH_GRANT_SUPERSEDED',
          'Connector grant was disconnected or superseded before OAuth callback completed.',
        );
      }
      return vault.upsertSecret(verified, {
        connectorId: c.id,
        credentialKind: kind,
        secretPayload: input.secretPayload,
        tokenExpiresAt: input.tokenExpiresAt,
      });
    },
    async getOAuthStartSnapshot(actor: ConnectorActor, connectorId: string) {
      const verified = enrichActor(actor);
      const c = connectors.get(connectorId.toLowerCase());
      if (!c) throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      const kind: CredentialKind = c.authOwnership === 'per_member' ? 'member_grant' : 'shared_secret';
      const action = kind === 'member_grant' ? 'manage_member_grant' : 'manage_shared_secret';
      assertConnectorPermission(verified, c, action, kind === 'member_grant' ? verified.userId : undefined);
      if (c.status !== 'active') {
        throw new ConnectorCredentialError(409, 'CONNECTOR_NOT_ACTIVE', 'Connector is not active.');
      }
      if (c.authType !== 'oauth2_pkce') {
        throw new ConnectorCredentialError(400, 'OAUTH_NOT_CONFIGURED', 'Connector is not oauth2_pkce.');
      }
      const list = creds.get(c.id) ?? [];
      const targetUserId = kind === 'member_grant' ? verified.userId : null;
      const existing = list.find(
        (item) => item.credentialKind === kind && item.userId === targetUserId,
      );
      const hasActiveClientSecret = list.some(
        (cred) =>
          cred.credentialKind === 'client_secret' &&
          cred.userId === null &&
          cred.status === 'active' &&
          cred.encryptedSecret !== null &&
          cred.boundEndpointOrigin === c.endpointOrigin &&
          cred.boundAuthConfigHash === c.authConfigHash,
      );
      return {
        connectorId: c.id,
        authConfigVersion: c.authConfigVersion,
        authConfigHash: c.authConfigHash,
        endpointOrigin: c.endpointOrigin,
        grantIdentityVersion: existing ? existing.identityVersion : 0,
        hasActiveClientSecret,
      };
    },
    async getCurrentGrantIdentityVersion(actor: ConnectorActor, connectorId: string): Promise<number> {
      const verified = enrichActor(actor);
      const c = connectors.get(connectorId.toLowerCase());
      if (!c) throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      const kind: CredentialKind = c.authOwnership === 'per_member' ? 'member_grant' : 'shared_secret';
      const action = kind === 'member_grant' ? 'manage_member_grant' : 'manage_shared_secret';
      assertConnectorPermission(verified, c, action, kind === 'member_grant' ? verified.userId : undefined);
      const list = creds.get(c.id) ?? [];
      const targetUserId = kind === 'member_grant' ? verified.userId : null;
      const existing = list.find(
        (item) => item.credentialKind === kind && item.userId === targetUserId,
      );
      return existing ? existing.identityVersion : 0;
    },
    async hasActiveClientSecret(actor: ConnectorActor, connectorId: string): Promise<boolean> {
      const ids = await vault.hasActiveClientSecrets(actor, [connectorId]);
      return ids.has(connectorId.toLowerCase());
    },
    async hasActiveClientSecrets(
      actor: ConnectorActor,
      connectorIds: readonly string[],
    ): Promise<Set<string>> {
      const verified = enrichActor(actor);
      const found = new Set<string>();
      for (const rawId of connectorIds) {
        const c = connectors.get(rawId.toLowerCase());
        if (!c || c.status !== 'active' || c.authType !== 'oauth2_pkce') continue;
        assertConnectorPermission(verified, c, 'use_in_chat');
        const list = creds.get(c.id) ?? [];
        const hasSecret = list.some(
          (cred) =>
            cred.credentialKind === 'client_secret' &&
            cred.userId === null &&
            cred.status === 'active' &&
            cred.encryptedSecret !== null &&
            cred.boundEndpointOrigin === c.endpointOrigin &&
            cred.boundAuthConfigHash === c.authConfigHash,
        );
        if (hasSecret) {
          found.add(c.id.toLowerCase());
        }
      }
      return found;
    },
    async listCredentialsMetadata(actor: ConnectorActor, connectorId: string): Promise<CredentialMetadataDto[]> {
      const verified = enrichActor(actor);
      const c = connectors.get(connectorId.toLowerCase());
      if (!c) throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      assertConnectorPermission(verified, c, 'use_in_chat');
      const hideClientSecret = c.ownerType === 'organization' && verified.orgRole !== 'admin';
      return (creds.get(c.id) ?? [])
        .filter((cred) => (cred.userId === null || cred.userId === verified.userId) && !(hideClientSecret && cred.credentialKind === 'client_secret'))
        .map((cred) => ({
          id: cred.id,
          connectorId: cred.connectorId,
          credentialKind: cred.credentialKind,
          userId: cred.userId,
          status: cred.status,
          identityVersion: cred.identityVersion,
          boundEndpointOrigin: cred.boundEndpointOrigin,
          boundAuthConfigHash: cred.boundAuthConfigHash,
          authConfigVersion: c.authConfigVersion,
          tokenExpiresAt: cred.tokenExpiresAt,
          refreshState: 'idle',
          createdAt: cred.createdAt,
          updatedAt: cred.updatedAt,
        }));
    },
    async getActiveSecretForDispatch(
      actor: ConnectorActor,
      connectorId: string,
      expectedBinding?: {
        connectorId: string;
        credentialId: string;
        identityVersion: number;
        endpointOrigin: string;
        authConfigHash: string;
        authConfigVersion: number;
      },
      opts?: { credentialKindOverride?: 'client_secret' },
    ): Promise<ActiveDispatchSecret> {
      const verified = enrichActor(actor);
      const c = connectors.get(connectorId.toLowerCase());
      if (!c || c.status !== 'active') {
        throw new StepError({
          message: 'Connector inactive',
          category: 'AUTH_ERROR',
          code: 'CREDENTIAL_BINDING_MISMATCH',
          statusCode: 401,
          retryable: false,
          details: { requestSent: false, reason: 'connector_missing_or_inactive' },
        });
      }
      assertConnectorPermission(verified, c, 'use_in_chat');
      const kind: CredentialKind =
        opts?.credentialKindOverride ?? (c.authOwnership === 'per_member' ? 'member_grant' : 'shared_secret');
      const list = creds.get(c.id) ?? [];
      const found = list.find(
        (cred) =>
          cred.credentialKind === kind &&
          (kind === 'member_grant' ? cred.userId === verified.userId : cred.userId === null) &&
          cred.status === 'active' &&
          cred.encryptedSecret !== null &&
          cred.boundEndpointOrigin === c.endpointOrigin &&
          cred.boundAuthConfigHash === c.authConfigHash,
      );
      if (!found) {
        throw new StepError({
          message: 'Missing credential',
          category: 'AUTH_ERROR',
          code: 'CREDENTIAL_BINDING_MISMATCH',
          statusCode: 401,
          retryable: false,
          details: { requestSent: false, reason: 'credential_missing_or_inactive' },
        });
      }
      if (
        expectedBinding &&
        (expectedBinding.connectorId.toLowerCase() !== c.id ||
          expectedBinding.credentialId.toLowerCase() !== found.id.toLowerCase() ||
          expectedBinding.identityVersion !== found.identityVersion ||
          expectedBinding.endpointOrigin !== c.endpointOrigin ||
          expectedBinding.authConfigHash !== c.authConfigHash ||
          expectedBinding.authConfigVersion !== c.authConfigVersion)
      ) {
        throw new StepError({
          message: 'Binding mismatch',
          category: 'AUTH_ERROR',
          code: 'CREDENTIAL_BINDING_MISMATCH',
          statusCode: 401,
          retryable: false,
          details: { requestSent: false, reason: 'pinned_binding_mismatch' },
        });
      }
      return {
        connectorId: c.id,
        credentialId: found.id,
        credentialKind: found.credentialKind,
        identityVersion: found.identityVersion,
        endpointOrigin: c.endpointOrigin,
        authConfigHash: c.authConfigHash,
        authConfigVersion: c.authConfigVersion,
        authType: c.authType,
        authConfig: c.authConfig,
        tokenExpiresAt: found.tokenExpiresAt,
        secret: decryptCredentials<Record<string, unknown>>(found.encryptedSecret!, ENCRYPTION_KEY),
      };
    },
    async disconnectGrant(
      actor: ConnectorActor,
      connectorId: string,
      opts?: { userId?: string; credentialKind?: CredentialKind; reason?: string },
    ): Promise<number> {
      const verified = enrichActor(actor);
      const c = connectors.get(connectorId.toLowerCase());
      if (!c) throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      const action =
        opts?.credentialKind === 'client_secret'
          ? 'manage_client_secret'
          : c.authOwnership === 'per_member'
            ? 'manage_member_grant'
            : 'manage_shared_secret';
      assertConnectorPermission(verified, c, action, action === 'manage_member_grant' ? verified.userId : undefined);
      const list = creds.get(c.id) ?? [];
      let revoked = 0;
      for (const cred of list) {
        if (opts?.credentialKind && cred.credentialKind !== opts.credentialKind) continue;
        if (!opts?.credentialKind && c.authType === 'oauth2_pkce' && cred.credentialKind === 'client_secret') continue;
        if (c.authOwnership === 'per_member' && opts?.credentialKind !== 'client_secret' && cred.userId !== verified.userId) continue;
        if (cred.status === 'active') {
          cred.status = 'revoked';
          cred.encryptedSecret = null;
          cred.identityVersion += 1;
          revoked++;
        }
      }
      return revoked;
    },
  } as unknown as ExternalCredentialVault & { _creds: Map<string, StoredCredential[]> };

  return { registerUser, sessionRepo, workspaceRepo, connectorRepo, vault };
}

describe('Task 4C-1: ExternalConnectorHost OAuth2 runtime, reactive 401 zero-write-replay & /api/connections routes', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  describe('ExternalConnectorHost OAuth2 dual kill-switch & Trap 5 zero-write-replay', () => {
    function makeOAuthSnapshot(
      baseUrlOrEndpoint: string,
      driverType: 'openapi_rest' | 'mcp_http',
      tools: ExternalRuntimeConnectorSnapshot['tools'],
    ): ExternalRuntimeConnectorSnapshot {
      const parsed = new URL(baseUrlOrEndpoint);
      const authConfig = {
        authorizationUrl: `${parsed.origin}/authorize`,
        tokenUrl: `${parsed.origin}/token`,
        clientId: 'client-host-1',
        scopes: ['read', 'write'],
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: parsed.origin,
        tokenEndpointAuthMethod: 'client_secret_post',
        rotatingRefreshTokens: true,
      };
      const authConfigHash = computeAuthConfigHash({
        authType: 'oauth2_pkce',
        authOwnership: 'shared',
        endpointOrigin: parsed.origin,
        authConfig,
      });
      return {
        id: randomUUID().toLowerCase(),
        ownerType: 'personal',
        workspaceId: null,
        ownerUserId: randomUUID().toLowerCase(),
        slug: driverType === 'mcp_http' ? 'oauth_mcp' : 'oauth_api',
        displayName: 'OAuth Test',
        description: 'OAuth test connector',
        driverType,
        status: 'active',
        endpointUrl: driverType === 'mcp_http' ? parsed.href : null,
        baseUrl: driverType === 'openapi_rest' ? parsed.href : null,
        redactedEndpointUrl: driverType === 'mcp_http' ? redactUrlForLog(parsed) : null,
        redactedBaseUrl: driverType === 'openapi_rest' ? redactUrlForLog(parsed) : null,
        endpointOrigin: parsed.origin,
        authType: 'oauth2_pkce',
        authOwnership: 'shared',
        authConfig,
        authConfigHash,
        authConfigVersion: 1,
        keywords: ['oauth'],
        policyVersion: 1,
        credentialId: randomUUID(),
        identityVersion: 1,
        tools,
      };
    }

    it('enforces dual kill-switch: excludes oauth2_pkce when isOAuthEnabled is false, includes it when true', async () => {
      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();
      const snap = makeOAuthSnapshot('http://127.0.0.1:4999/v1', 'openapi_rest', [
        {
          id: randomUUID(),
          connectorId: 'ignored',
          toolKey: 'list_items',
          fullToolName: 'ext.oauth_api.list_items',
          title: 'List Items',
          description: 'Lists items',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { statusCode: { type: 'number' }, deliveryState: { type: 'string' }, data: {} } },
          transportSpec: { driverType: 'openapi_rest', baseUrl: 'http://127.0.0.1:4999/v1', method: 'GET', pathTemplate: '/items', parameters: [] },
          serverHints: {},
          definitionHash: 'a'.repeat(64),
          approvedDefinitionHash: 'a'.repeat(64),
          sideEffect: 'read',
          riskLevel: 'low',
          allowPostRead: false,
          paramAllowlists: {},
        },
      ]);

      const loadCalls: Array<{ includeOauth2Pkce?: boolean }> = [];
      const connectorRepo = {
        async loadRuntimeSnapshotForActor(_ctx: PluginRuntimeContext, opts?: { includeOauth2Pkce?: boolean }) {
          loadCalls.push(opts ?? {});
          return opts?.includeOauth2Pkce ? [snap] : [];
        },
      };
      const vault = { async getActiveSecretForDispatch() { throw new Error('should not call static vault for oauth2_pkce'); } };
      const tokenManager = {
        access: vi.fn<(_req: AcquireAccessTokenRequest) => Promise<ManagedAccessToken>>(),
      };

      let oauthFlag = false;
      const host = new ExternalConnectorHost({
        connectorRepo: connectorRepo as any,
        vault: vault as any,
        isEnabled: () => true,
        isOAuthEnabled: () => oauthFlag,
        tokenManager,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const ctx: PluginRuntimeContext = {
        userId: snap.ownerUserId!,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        phase: 'planning',
      };

      expect(await host.resolveRuntime(ctx)).toBeNull();
      expect(loadCalls[0]?.includeOauth2Pkce).toBe(false);

      oauthFlag = true;
      const resolved = await host.resolveRuntime(ctx);
      expect(resolved).not.toBeNull();
      expect(loadCalls[1]?.includeOauth2Pkce).toBe(true);
      expect(resolved!.tools.map((t) => t.name)).toEqual(['ext.oauth_api.list_items']);
      expect(resolved!.bindings[`ext:${snap.id}`]?.metadata?.oauthEnabled).toBe(true);
    });

    it('passes ONLY bearer accessToken to driver and retries GET read ONCE on reactive 401 with forceRefresh + failedAccessTokenHash', async () => {
      const seenAuthHeaders: string[] = [];
      const server = await startLoopbackServer((req, res) => {
        const auth = req.headers.authorization ?? '';
        seenAuthHeaders.push(auth);
        if (auth === 'Bearer expired-access-token') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'token_expired' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items: ['alpha'] }));
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();

      const snap = makeOAuthSnapshot(`${server.baseUrl}/v1`, 'openapi_rest', [
        {
          id: randomUUID(),
          connectorId: 'ignored',
          toolKey: 'list_items',
          fullToolName: 'ext.oauth_api.list_items',
          title: 'List Items',
          description: 'Lists items',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { statusCode: { type: 'number' }, deliveryState: { type: 'string' }, data: {} } },
          transportSpec: { driverType: 'openapi_rest', baseUrl: `${server.baseUrl}/v1`, method: 'GET', pathTemplate: '/items', parameters: [] },
          serverHints: {},
          definitionHash: 'b'.repeat(64),
          approvedDefinitionHash: 'b'.repeat(64),
          sideEffect: 'read',
          riskLevel: 'low',
          allowPostRead: false,
          paramAllowlists: {},
        },
      ]);

      const accessCalls: AcquireAccessTokenRequest[] = [];
      const tokenManager = {
        async access(req: AcquireAccessTokenRequest): Promise<ManagedAccessToken> {
          accessCalls.push(req);
          const tok = req.forceRefresh ? 'fresh-access-token' : 'expired-access-token';
          return {
            accessToken: tok,
            accessTokenHash: computeSha256Hex(tok),
            credentialId: snap.credentialId,
            identityVersion: snap.identityVersion,
            tokenExpiresAt: new Date(Date.now() + 3600_000),
          };
        },
      };

      const host = new ExternalConnectorHost({
        connectorRepo: { async loadRuntimeSnapshotForActor() { return [snap]; } } as any,
        vault: { async getActiveSecretForDispatch() { throw new Error('unexpected static vault call'); } } as any,
        isEnabled: () => true,
        isOAuthEnabled: () => true,
        tokenManager,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const resolved = await host.resolveRuntime({
        userId: snap.ownerUserId!,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        phase: 'execution',
      });
      const bindingKey = `ext:${snap.id}`;
      const adapter = await resolved!.createAdapter(bindingKey, {
        userId: snap.ownerUserId!,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        binding: resolved!.bindings[bindingKey],
        stepPolicy: {
          pluginId: 'external',
          toolName: 'ext.oauth_api.list_items',
          bindingKey,
          approvedDefinitionHash: 'b'.repeat(64),
          sideEffect: 'read',
          riskLevel: 'low',
          requiresApproval: false,
        },
      });

      const out = (await adapter.execute('ext.oauth_api.list_items', {}, { signal: AbortSignal.timeout(5000) })) as any;
      expect(out.statusCode).toBe(200);
      expect(out.data).toEqual({ items: ['alpha'] });
      expect(seenAuthHeaders).toEqual(['Bearer expired-access-token', 'Bearer fresh-access-token']);
      expect(accessCalls).toHaveLength(2);
      expect(accessCalls[0]!.forceRefresh).toBeUndefined();
      expect(accessCalls[1]!.forceRefresh).toBe(true);
      expect(accessCalls[1]!.failedAccessTokenHash).toBe(computeSha256Hex('expired-access-token'));
    });

    it('Trap 5: reactive 401 on OpenAPI POST write AND allowPostRead POST triggers ZERO forceRefresh and strictly 1 outbound HTTP request', async () => {
      let outboundHits = 0;
      const server = await startLoopbackServer((_req, res) => {
        outboundHits++;
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();

      const snap = makeOAuthSnapshot(`${server.baseUrl}/v1`, 'openapi_rest', [
        {
          id: randomUUID(),
          connectorId: 'ignored',
          toolKey: 'create_order',
          fullToolName: 'ext.oauth_api.create_order',
          title: 'Create Order',
          description: 'Creates an order',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { statusCode: { type: 'number' }, deliveryState: { type: 'string' }, data: {} } },
          transportSpec: { driverType: 'openapi_rest', baseUrl: `${server.baseUrl}/v1`, method: 'POST', pathTemplate: '/orders', parameters: [] },
          serverHints: {},
          definitionHash: 'c'.repeat(64),
          approvedDefinitionHash: 'c'.repeat(64),
          sideEffect: 'write',
          riskLevel: 'medium',
          allowPostRead: false,
          paramAllowlists: {},
        },
        {
          id: randomUUID(),
          connectorId: 'ignored',
          toolKey: 'search_orders_post',
          fullToolName: 'ext.oauth_api.search_orders_post',
          title: 'Search Orders POST',
          description: 'POST search approved as read',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { statusCode: { type: 'number' }, deliveryState: { type: 'string' }, data: {} } },
          transportSpec: { driverType: 'openapi_rest', baseUrl: `${server.baseUrl}/v1`, method: 'POST', pathTemplate: '/orders/search', parameters: [] },
          serverHints: {},
          definitionHash: 'd'.repeat(64),
          approvedDefinitionHash: 'd'.repeat(64),
          sideEffect: 'read',
          riskLevel: 'low',
          allowPostRead: true,
          paramAllowlists: {},
        },
      ]);

      const forceRefreshCalls: AcquireAccessTokenRequest[] = [];
      const tokenManager = {
        async access(req: AcquireAccessTokenRequest): Promise<ManagedAccessToken> {
          if (req.forceRefresh) forceRefreshCalls.push(req);
          return {
            accessToken: 'stale-write-token',
            accessTokenHash: computeSha256Hex('stale-write-token'),
            credentialId: snap.credentialId,
            identityVersion: snap.identityVersion,
            tokenExpiresAt: new Date(Date.now() + 3600_000),
          };
        },
      };

      const host = new ExternalConnectorHost({
        connectorRepo: { async loadRuntimeSnapshotForActor() { return [snap]; } } as any,
        vault: { async getActiveSecretForDispatch() { throw new Error('unexpected'); } } as any,
        isEnabled: () => true,
        isOAuthEnabled: () => true,
        tokenManager,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const resolved = await host.resolveRuntime({
        userId: snap.ownerUserId!,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        phase: 'execution',
      });
      const bindingKey = `ext:${snap.id}`;

      // 1. Write POST -> strictly 1 outbound HTTP hit, 0 forceRefresh
      const writeAdapter = await resolved!.createAdapter(bindingKey, {
        userId: snap.ownerUserId!,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        binding: resolved!.bindings[bindingKey],
        stepPolicy: {
          pluginId: 'external',
          toolName: 'ext.oauth_api.create_order',
          bindingKey,
          approvedDefinitionHash: 'c'.repeat(64),
          sideEffect: 'write',
          riskLevel: 'medium',
          requiresApproval: true,
        },
      });
      await expect(
        writeAdapter.execute('ext.oauth_api.create_order', {}, { signal: AbortSignal.timeout(5000) }),
      ).rejects.toMatchObject({ statusCode: 401 });
      expect(outboundHits).toBe(1);
      expect(forceRefreshCalls).toHaveLength(0);

      // 2. POST approved as read (allowPostRead) -> ALSO 0 forceRefresh (only GET/HEAD may retry!)
      outboundHits = 0;
      const postReadAdapter = await resolved!.createAdapter(bindingKey, {
        userId: snap.ownerUserId!,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        binding: resolved!.bindings[bindingKey],
        stepPolicy: {
          pluginId: 'external',
          toolName: 'ext.oauth_api.search_orders_post',
          bindingKey,
          approvedDefinitionHash: 'd'.repeat(64),
          sideEffect: 'read',
          riskLevel: 'low',
          requiresApproval: false,
        },
      });
      await expect(
        postReadAdapter.execute('ext.oauth_api.search_orders_post', {}, { signal: AbortSignal.timeout(5000) }),
      ).rejects.toMatchObject({ statusCode: 401 });
      expect(outboundHits).toBe(1);
      expect(forceRefreshCalls).toHaveLength(0);
    });

    it('Trap 5: MCP read retries ONCE after 401 + session invalidation, while MCP write triggers ZERO forceRefresh and ZERO replay', async () => {
      let writeToolCalls = 0;
      let readToolCalls = 0;
      const server = await startLoopbackServer((req, res, bodyText) => {
        const auth = req.headers.authorization ?? '';
        const parsed = bodyText ? JSON.parse(bodyText) : {};
        if (parsed.method === 'initialize') {
          if (auth === 'Bearer old-mcp-read-tok') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'expired' }));
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': `sess-${randomUUID().slice(0, 6)}`,
          });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                protocolVersion: '2025-06-18',
                capabilities: { tools: {} },
                serverInfo: { name: 'test-mcp', version: '1.0.0' },
              },
            }),
          );
          return;
        }
        if (parsed.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        if (parsed.method === 'tools/call' && parsed.params?.name === 'read_doc') {
          readToolCalls++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: { content: [{ type: 'text', text: 'doc-ok' }], isError: false },
            }),
          );
          return;
        }
        if (parsed.method === 'tools/call' && parsed.params?.name === 'mutate_doc') {
          writeToolCalls++;
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized_on_write' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: {} }));
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();
      const invalidateSpy = vi.spyOn(sessionManager, 'invalidateConnectorSessions');

      const snap = makeOAuthSnapshot(`${server.baseUrl}/mcp`, 'mcp_http', [
        {
          id: randomUUID(),
          connectorId: 'ignored',
          toolKey: 'read_doc',
          fullToolName: 'ext.oauth_mcp.read_doc',
          title: 'Read Doc',
          description: 'Reads a doc',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { contentText: { type: 'string' }, isError: { type: 'boolean' } } },
          transportSpec: { driverType: 'mcp_http', mcpToolName: 'read_doc', protocolVersion: '2025-06-18' },
          serverHints: {},
          definitionHash: 'e'.repeat(64),
          approvedDefinitionHash: 'e'.repeat(64),
          sideEffect: 'read',
          riskLevel: 'low',
          allowPostRead: false,
          paramAllowlists: {},
        },
        {
          id: randomUUID(),
          connectorId: 'ignored',
          toolKey: 'mutate_doc',
          fullToolName: 'ext.oauth_mcp.mutate_doc',
          title: 'Mutate Doc',
          description: 'Mutates a doc',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { contentText: { type: 'string' }, isError: { type: 'boolean' } } },
          transportSpec: { driverType: 'mcp_http', mcpToolName: 'mutate_doc', protocolVersion: '2025-06-18' },
          serverHints: {},
          definitionHash: 'f'.repeat(64),
          approvedDefinitionHash: 'f'.repeat(64),
          sideEffect: 'write',
          riskLevel: 'high',
          allowPostRead: false,
          paramAllowlists: {},
        },
      ]);

      let mode: 'read' | 'write' = 'read';
      let forceRefreshCount = 0;
      const tokenManager = {
        async access(req: AcquireAccessTokenRequest): Promise<ManagedAccessToken> {
          if (req.forceRefresh) forceRefreshCount++;
          const tok =
            mode === 'read'
              ? req.forceRefresh
                ? 'fresh-mcp-read-tok'
                : 'old-mcp-read-tok'
              : 'write-mcp-tok';
          return {
            accessToken: tok,
            accessTokenHash: computeSha256Hex(tok),
            credentialId: snap.credentialId,
            identityVersion: snap.identityVersion,
            tokenExpiresAt: new Date(Date.now() + 3600_000),
          };
        },
      };

      const host = new ExternalConnectorHost({
        connectorRepo: { async loadRuntimeSnapshotForActor() { return [snap]; } } as any,
        vault: { async getActiveSecretForDispatch() { throw new Error('unexpected'); } } as any,
        isEnabled: () => true,
        isOAuthEnabled: () => true,
        tokenManager,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const resolved = await host.resolveRuntime({
        userId: snap.ownerUserId!,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        phase: 'execution',
      });
      const bindingKey = `ext:${snap.id}`;

      // MCP read -> 401 triggers 1 forceRefresh + invalidateConnectorSessions + succeeds
      const readAdapter = await resolved!.createAdapter(bindingKey, {
        userId: snap.ownerUserId!,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        binding: resolved!.bindings[bindingKey],
        stepPolicy: {
          pluginId: 'external',
          toolName: 'ext.oauth_mcp.read_doc',
          bindingKey,
          approvedDefinitionHash: 'e'.repeat(64),
          sideEffect: 'read',
          riskLevel: 'low',
          requiresApproval: false,
        },
      });
      const readOut = (await readAdapter.execute('ext.oauth_mcp.read_doc', {}, { signal: AbortSignal.timeout(5000) })) as any;
      expect(readOut.contentText).toBe('doc-ok');
      expect(readToolCalls).toBe(1);
      expect(forceRefreshCount).toBe(1);
      expect(invalidateSpy).toHaveBeenCalledWith(snap.id);

      // MCP write -> 401 triggers 0 forceRefresh and strictly 1 tools/call
      mode = 'write';
      forceRefreshCount = 0;
      const writeAdapter = await resolved!.createAdapter(bindingKey, {
        userId: snap.ownerUserId!,
        workspaceMode: 'personal',
        rawWorkspaceMode: 'personal',
        workspaceId: null,
        binding: resolved!.bindings[bindingKey],
        stepPolicy: {
          pluginId: 'external',
          toolName: 'ext.oauth_mcp.mutate_doc',
          bindingKey,
          approvedDefinitionHash: 'f'.repeat(64),
          sideEffect: 'write',
          riskLevel: 'high',
          requiresApproval: true,
        },
      });
      await expect(
        writeAdapter.execute('ext.oauth_mcp.mutate_doc', {}, { signal: AbortSignal.timeout(5000) }),
      ).rejects.toMatchObject({ statusCode: 401 });
      expect(writeToolCalls).toBe(1);
      expect(forceRefreshCount).toBe(0);
    });

    it('P1-01: revalidates live policy post-refresh, pre-401-retry, and before MCP tools/call', async () => {
      let writeHits = 0;
      let readHits = 0;
      let mcpToolsCalls = 0;
      let disableMcpBeforeToolsCall: (() => void) | null = null;

      const server = await startLoopbackServer((req, res, bodyText) => {
        if (req.url?.startsWith('/v1/orders') && req.method === 'POST') {
          writeHits++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === '/v1/items' && req.method === 'GET') {
          readHits++;
          if (req.headers.authorization === 'Bearer stale-read-tok') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'expired' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ items: [] }));
          return;
        }
        if (req.url === '/mcp' && req.method === 'POST') {
          const parsed = JSON.parse(bodyText);
          if (parsed.method === 'initialize') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'p101-sess' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mcp', version: '1' } },
              }),
            );
            return;
          }
          if (parsed.method === 'notifications/initialized') {
            disableMcpBeforeToolsCall?.();
            res.writeHead(202);
            res.end();
            return;
          }
          if (parsed.method === 'tools/call') {
            mcpToolsCalls++;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                result: { content: [{ type: 'text', text: 'should-not-run' }], isError: false },
              }),
            );
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();

      const makeWriteTool = (hashChar: string) => ({
        id: randomUUID(),
        connectorId: 'ignored',
        toolKey: 'create_order',
        fullToolName: 'ext.oauth_api.create_order',
        title: 'Create Order',
        description: 'Creates an order',
        inputSchema: { type: 'object', properties: { env: { type: 'string' } } },
        outputSchema: { type: 'object', properties: { statusCode: { type: 'number' }, deliveryState: { type: 'string' }, data: {} } },
        transportSpec: {
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          method: 'POST',
          pathTemplate: '/orders',
          parameters: [{ name: 'env', in: 'query', required: false, schema: { type: 'string' } }],
        },
        serverHints: {},
        definitionHash: hashChar.repeat(64),
        approvedDefinitionHash: hashChar.repeat(64),
        sideEffect: 'write' as const,
        riskLevel: 'medium' as const,
        allowPostRead: false,
        paramAllowlists: {} as ExternalRuntimeConnectorSnapshot['tools'][number]['paramAllowlists'],
      });

      // (a) Tool disabled during tokenManager.access() -> 0 write HTTP requests, CONNECTOR_DRIFT_DETECTED
      {
        const snap = makeOAuthSnapshot(`${server.baseUrl}/v1`, 'openapi_rest', [makeWriteTool('a')]);
        let currentTools = [...snap.tools];
        const tokenManager = {
          async access(): Promise<ManagedAccessToken> {
            currentTools = [];
            return {
              accessToken: 'refreshed-tok',
              accessTokenHash: computeSha256Hex('refreshed-tok'),
              credentialId: snap.credentialId,
              identityVersion: snap.identityVersion,
              tokenExpiresAt: new Date(Date.now() + 3600_000),
            };
          },
        };
        const host = new ExternalConnectorHost({
          connectorRepo: {
            async loadRuntimeSnapshotForActor() {
              return [{ ...snap, tools: currentTools }];
            },
          } as any,
          vault: { async getActiveSecretForDispatch() { throw new Error('unexpected'); } } as any,
          isEnabled: () => true,
          isOAuthEnabled: () => true,
          tokenManager,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        const resolved = await host.resolveRuntime({
          userId: snap.ownerUserId!,
          workspaceMode: 'personal',
          rawWorkspaceMode: 'personal',
          workspaceId: null,
          phase: 'execution',
        });
        const bindingKey = `ext:${snap.id}`;
        const adapter = await resolved!.createAdapter(bindingKey, {
          userId: snap.ownerUserId!,
          workspaceMode: 'personal',
          rawWorkspaceMode: 'personal',
          workspaceId: null,
          binding: resolved!.bindings[bindingKey],
        });
        await expect(
          adapter.execute('ext.oauth_api.create_order', { env: 'prod' }, { signal: AbortSignal.timeout(5000) }),
        ).rejects.toMatchObject({
          code: 'CONNECTOR_DRIFT_DETECTED',
          statusCode: 409,
          details: expect.objectContaining({ requestSent: false }),
        });
        expect(writeHits).toBe(0);
      }

      // (b) paramAllowlists narrowed during tokenManager.access() -> 0 write HTTP requests, PARAM_ALLOWLIST_DENIED
      {
        const tool = makeWriteTool('b');
        const snap = makeOAuthSnapshot(`${server.baseUrl}/v1`, 'openapi_rest', [tool]);
        const tokenManager = {
          async access(): Promise<ManagedAccessToken> {
            tool.paramAllowlists = { env: ['staging'] };
            return {
              accessToken: 'refreshed-tok',
              accessTokenHash: computeSha256Hex('refreshed-tok'),
              credentialId: snap.credentialId,
              identityVersion: snap.identityVersion,
              tokenExpiresAt: new Date(Date.now() + 3600_000),
            };
          },
        };
        const host = new ExternalConnectorHost({
          connectorRepo: {
            async loadRuntimeSnapshotForActor() {
              return [snap];
            },
          } as any,
          vault: { async getActiveSecretForDispatch() { throw new Error('unexpected'); } } as any,
          isEnabled: () => true,
          isOAuthEnabled: () => true,
          tokenManager,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        const resolved = await host.resolveRuntime({
          userId: snap.ownerUserId!,
          workspaceMode: 'personal',
          rawWorkspaceMode: 'personal',
          workspaceId: null,
          phase: 'execution',
        });
        const bindingKey = `ext:${snap.id}`;
        const adapter = await resolved!.createAdapter(bindingKey, {
          userId: snap.ownerUserId!,
          workspaceMode: 'personal',
          rawWorkspaceMode: 'personal',
          workspaceId: null,
          binding: resolved!.bindings[bindingKey],
        });
        await expect(
          adapter.execute('ext.oauth_api.create_order', { env: 'prod' }, { signal: AbortSignal.timeout(5000) }),
        ).rejects.toMatchObject({
          code: 'PARAM_ALLOWLIST_DENIED',
          details: expect.objectContaining({ requestSent: false }),
        });
        expect(writeHits).toBe(0);
      }

      // (c) Reactive 401 on read tool: disabled during forceRefresh AND changed read -> write during forceRefresh
      for (const mutation of ['disable', 'flip_to_write'] as const) {
        readHits = 0;
        const tool = {
          id: randomUUID(),
          connectorId: 'ignored',
          toolKey: 'list_items',
          fullToolName: 'ext.oauth_api.list_items',
          title: 'List Items',
          description: 'Lists items',
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'object', properties: { statusCode: { type: 'number' }, deliveryState: { type: 'string' }, data: {} } },
          transportSpec: { driverType: 'openapi_rest', baseUrl: `${server.baseUrl}/v1`, method: 'GET', pathTemplate: '/items', parameters: [] },
          serverHints: {},
          definitionHash: 'c'.repeat(64),
          approvedDefinitionHash: 'c'.repeat(64),
          sideEffect: 'read' as 'read' | 'write',
          riskLevel: 'low' as const,
          allowPostRead: false,
          paramAllowlists: {},
        };
        const snap = makeOAuthSnapshot(`${server.baseUrl}/v1`, 'openapi_rest', [tool]);
        let currentTools = [tool];
        const tokenManager = {
          async access(req: AcquireAccessTokenRequest): Promise<ManagedAccessToken> {
            if (req.forceRefresh) {
              if (mutation === 'disable') {
                currentTools = [];
              } else {
                tool.sideEffect = 'write';
              }
            }
            const tok = req.forceRefresh ? 'fresh-read-tok' : 'stale-read-tok';
            return {
              accessToken: tok,
              accessTokenHash: computeSha256Hex(tok),
              credentialId: snap.credentialId,
              identityVersion: snap.identityVersion,
              tokenExpiresAt: new Date(Date.now() + 3600_000),
            };
          },
        };
        const host = new ExternalConnectorHost({
          connectorRepo: {
            async loadRuntimeSnapshotForActor() {
              return [{ ...snap, tools: currentTools }];
            },
          } as any,
          vault: { async getActiveSecretForDispatch() { throw new Error('unexpected'); } } as any,
          isEnabled: () => true,
          isOAuthEnabled: () => true,
          tokenManager,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        const resolved = await host.resolveRuntime({
          userId: snap.ownerUserId!,
          workspaceMode: 'personal',
          rawWorkspaceMode: 'personal',
          workspaceId: null,
          phase: 'execution',
        });
        const bindingKey = `ext:${snap.id}`;
        const adapter = await resolved!.createAdapter(bindingKey, {
          userId: snap.ownerUserId!,
          workspaceMode: 'personal',
          rawWorkspaceMode: 'personal',
          workspaceId: null,
          binding: resolved!.bindings[bindingKey],
        });
        await expect(
          adapter.execute('ext.oauth_api.list_items', {}, { signal: AbortSignal.timeout(5000) }),
        ).rejects.toMatchObject({
          code: 'CONNECTOR_DRIFT_DETECTED',
          statusCode: 409,
          details: expect.objectContaining({ requestSent: false }),
        });
        expect(readHits).toBe(1);
      }

      // (d) MCP tool disabled between initialize/notifications/initialized and tools/call -> 0 tools/call
      {
        const snap = makeOAuthSnapshot(`${server.baseUrl}/mcp`, 'mcp_http', [
          {
            id: randomUUID(),
            connectorId: 'ignored',
            toolKey: 'write_doc',
            fullToolName: 'ext.oauth_mcp.write_doc',
            title: 'Write Doc',
            description: 'Writes a doc',
            inputSchema: { type: 'object', properties: {} },
            outputSchema: { type: 'object', properties: { contentText: { type: 'string' }, isError: { type: 'boolean' } } },
            transportSpec: { driverType: 'mcp_http', mcpToolName: 'write_doc', protocolVersion: '2025-06-18' },
            serverHints: {},
            definitionHash: 'd'.repeat(64),
            approvedDefinitionHash: 'd'.repeat(64),
            sideEffect: 'write',
            riskLevel: 'high',
            allowPostRead: false,
            paramAllowlists: {},
          },
        ]);
        let currentTools = [...snap.tools];
        disableMcpBeforeToolsCall = () => {
          currentTools = [];
        };
        const tokenManager = {
          async access(): Promise<ManagedAccessToken> {
            return {
              accessToken: 'mcp-live-tok',
              accessTokenHash: computeSha256Hex('mcp-live-tok'),
              credentialId: snap.credentialId,
              identityVersion: snap.identityVersion,
              tokenExpiresAt: new Date(Date.now() + 3600_000),
            };
          },
        };
        const host = new ExternalConnectorHost({
          connectorRepo: {
            async loadRuntimeSnapshotForActor() {
              return [{ ...snap, tools: currentTools }];
            },
          } as any,
          vault: { async getActiveSecretForDispatch() { throw new Error('unexpected'); } } as any,
          isEnabled: () => true,
          isOAuthEnabled: () => true,
          tokenManager,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        });
        const resolved = await host.resolveRuntime({
          userId: snap.ownerUserId!,
          workspaceMode: 'personal',
          rawWorkspaceMode: 'personal',
          workspaceId: null,
          phase: 'execution',
        });
        const bindingKey = `ext:${snap.id}`;
        const adapter = await resolved!.createAdapter(bindingKey, {
          userId: snap.ownerUserId!,
          workspaceMode: 'personal',
          rawWorkspaceMode: 'personal',
          workspaceId: null,
          binding: resolved!.bindings[bindingKey],
        });
        await expect(
          adapter.execute('ext.oauth_mcp.write_doc', {}, { signal: AbortSignal.timeout(5000) }),
        ).rejects.toMatchObject({
          code: 'CONNECTOR_DRIFT_DETECTED',
          statusCode: 409,
          details: expect.objectContaining({ requestSent: false }),
        });
        expect(mcpToolsCalls).toBe(0);
      }
    });
  });

  describe('Express HTTP routes: /api/connections/*, /api/external-connectors/*, CORS & /api/health', () => {
    it('enforces dual kill-switch, confirmedHosts, CLIENT_SECRET_REQUIRED, org member privacy, manual grant block, client_secret preservation on DELETE, CORS & full PKCE flow', async () => {
      const harness = createInMemoryExternalHarness();
      const stateStore = createMemoryStateStore();
      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();

      let idpTokenHits = 0;
      const tokenForms: URLSearchParams[] = [];
      const idpServer = await startLoopbackServer((req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          idpTokenHits++;
          tokenForms.push(new URLSearchParams(bodyText));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: 'idp-access-token-secret-xyz',
              token_type: 'Bearer',
              refresh_token: 'idp-refresh-token-secret-xyz',
              expires_in: 3600,
              scope: 'read:items',
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => idpServer.close());

      const oauthEngine = new PluginOAuthEngine({
        stateRepo: stateStore,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const orgId = randomUUID().toLowerCase();
      const admin = harness.registerUser(randomUUID().toLowerCase(), 'admin@example.test', {
        workspaceId: orgId,
        role: 'admin',
      });
      const member = harness.registerUser(randomUUID().toLowerCase(), 'member@example.test', {
        workspaceId: orgId,
        role: 'member',
      });

      // 1. Verify /api/health omits externalOAuthEnabled when oauthEnabled=false
      const appOff = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo: harness.sessionRepo,
        workspaceRepo: harness.workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: false,
          repo: harness.connectorRepo,
          vault: harness.vault,
          oauthEngine,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });
      const healthOff = await request(appOff).get('/api/health');
      expect(healthOff.status).toBe(200);
      expect(healthOff.body.externalConnectorsEnabled).toBe(true);
      expect('externalOAuthEnabled' in healthOff.body).toBe(false);

      // Start route fails closed 503 when EXTERNAL_OAUTH_ENABLED=off
      const startOff = await request(appOff)
        .post(`/api/connections/external/${randomUUID()}/oauth/start`)
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', orgId)
        .send({ confirmedHosts: { authorizeHost: idpServer.host, tokenHost: idpServer.host, resourceHost: idpServer.host } });
      expect(startOff.status).toBe(503);
      expect(startOff.body.code).toBe('EXTERNAL_OAUTH_DISABLED');
      expect(startOff.headers['cache-control']).toBe('no-store');

      // 2. Enabled app
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo: harness.sessionRepo,
        workspaceRepo: harness.workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: harness.connectorRepo,
          vault: harness.vault,
          oauthEngine,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const healthOn = await request(app).get('/api/health');
      expect(healthOn.status).toBe(200);
      expect(healthOn.body.externalOAuthEnabled).toBe(true);

      // CORS credentialed check on /api/connections/external/... & /api/connections/oauth/callback
      const corsTrusted = await request(app)
        .options('/api/connections/oauth/callback')
        .set('Origin', APP_BASE_URL);
      expect(corsTrusted.status).toBe(204);
      expect(corsTrusted.headers['access-control-allow-origin']).toBe(APP_BASE_URL);
      expect(corsTrusted.headers['access-control-allow-credentials']).toBe('true');

      const corsUntrusted = await request(app)
        .options(`/api/connections/external/${randomUUID()}/oauth/start`)
        .set('Origin', 'https://evil.example.test');
      expect(corsUntrusted.headers['access-control-allow-origin']).toBeUndefined();
      expect(corsUntrusted.headers['access-control-allow-credentials']).toBeUndefined();

      // Create per_member confidential OAuth2 connector (rfc9207_iss)
      const createRes = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', orgId)
        .send({
          slug: 'crm_oauth',
          displayName: 'CRM OAuth',
          driverType: 'openapi_rest',
          baseUrl: `${idpServer.baseUrl}/api`,
          authType: 'oauth2_pkce',
          authOwnership: 'per_member',
          authConfig: {
            authorizationUrl: `${idpServer.baseUrl}/authorize`,
            tokenUrl: `${idpServer.baseUrl}/token`,
            clientId: 'crm-client-1',
            scopes: ['read:items'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: idpServer.baseUrl,
            tokenEndpointAuthMethod: 'client_secret_post',
            rotatingRefreshTokens: true,
          },
        });
      expect(createRes.status).toBe(201);
      const connectorId = createRes.body.connector.id as string;
      expect(createRes.body.connector.authSummary.oauthEnabled).toBe(true);
      expect(createRes.body.connector.authSummary.oauthMeta).toMatchObject({
        issuerVerificationMode: 'rfc9207_iss',
        callbackPath: '/connections/callback',
        redirectUri: `${APP_BASE_URL}/connections/callback`,
        authorizeHost: idpServer.host,
        tokenHost: idpServer.host,
        resourceHost: idpServer.host,
        requiresClientSecret: true,
        hasClientSecret: false,
      });

      // Manual PUT /:id/credential with shared_secret / member_grant / omitted is FORBIDDEN on oauth2_pkce
      const manualGrantRes = await request(app)
        .put(`/api/external-connectors/${connectorId}/credential`)
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', orgId)
        .send({ credentialKind: 'member_grant', secretPayload: { accessToken: 'forged-token' } });
      expect(manualGrantRes.status).toBe(400);
      expect(manualGrantRes.body.code).toBe('OAUTH_MANUAL_GRANT_FORBIDDEN');

      // Start BEFORE client_secret uploaded -> 400 CLIENT_SECRET_REQUIRED
      const startNoSecret = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', orgId)
        .send({
          confirmedHosts: {
            authorizeHost: idpServer.host,
            tokenHost: idpServer.host,
            resourceHost: idpServer.host,
          },
        });
      expect(startNoSecret.status).toBe(400);
      expect(startNoSecret.body.code).toBe('CLIENT_SECRET_REQUIRED');
      expect(startNoSecret.headers['cache-control']).toBe('no-store');

      // Org Member CANNOT upload client_secret (403); Org Admin CAN upload client_secret
      const memberSecretAttempt = await request(app)
        .put(`/api/external-connectors/${connectorId}/credential`)
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', orgId)
        .send({ credentialKind: 'client_secret', secretPayload: { clientSecret: 'super-client-secret' } });
      expect(memberSecretAttempt.status).toBe(403);

      const adminSecretUpload = await request(app)
        .put(`/api/external-connectors/${connectorId}/credential`)
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', orgId)
        .send({ credentialKind: 'client_secret', secretPayload: { clientSecret: 'super-client-secret' } });
      expect(adminSecretUpload.status).toBe(200);
      expect(JSON.stringify(adminSecretUpload.body)).not.toContain('super-client-secret');

      // Spec r3 §5.7 Org Member privacy: NEVER sees client_secret row or hasClientSecret in oauthMeta
      const memberDetail = await request(app)
        .get(`/api/external-connectors/${connectorId}`)
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', orgId);
      expect(memberDetail.status).toBe(200);
      expect(memberDetail.body.credentials.some((c: any) => c.credentialKind === 'client_secret')).toBe(false);
      expect('hasClientSecret' in memberDetail.body.connector.authSummary.oauthMeta).toBe(false);

      const memberList = await request(app)
        .get('/api/external-connectors')
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', orgId);
      expect(memberList.status).toBe(200);
      expect('hasClientSecret' in memberList.body.connectors[0].authSummary.oauthMeta).toBe(false);

      // Org Admin DOES see client_secret metadata + hasClientSecret: true (still zero plaintext!)
      const adminDetail = await request(app)
        .get(`/api/external-connectors/${connectorId}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', orgId);
      expect(adminDetail.status).toBe(200);
      expect(adminDetail.body.credentials.some((c: any) => c.credentialKind === 'client_secret')).toBe(true);
      expect(adminDetail.body.connector.authSummary.oauthMeta.hasClientSecret).toBe(true);
      expect(JSON.stringify(adminDetail.body)).not.toContain('super-client-secret');

      // confirmedHosts mismatch -> 400 OAUTH_HOSTS_NOT_CONFIRMED
      const badHosts = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', orgId)
        .send({
          confirmedHosts: {
            authorizeHost: 'evil.example.test',
            tokenHost: idpServer.host,
            resourceHost: idpServer.host,
          },
        });
      expect(badHosts.status).toBe(400);
      expect(badHosts.body.code).toBe('OAUTH_HOSTS_NOT_CONFIRMED');

      // Valid start -> returns authorizationUrl, sets browser cookie, no-store
      const startOk = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', orgId)
        .send({
          confirmedHosts: {
            authorizeHost: idpServer.host.toUpperCase(),
            tokenHost: idpServer.host,
            resourceHost: idpServer.host,
          },
          returnTo: '/settings#external-connectors',
        });
      expect(startOk.status).toBe(200);
      expect(startOk.headers['cache-control']).toBe('no-store');
      expect(startOk.headers['pragma']).toBe('no-cache');
      const setCookies = startOk.headers['set-cookie'] as unknown as string[];
      expect(setCookies?.some((c) => c.startsWith(`${PLUGIN_OAUTH_BROWSER_COOKIE}=`) && c.includes('HttpOnly') && c.includes('SameSite=Lax'))).toBe(true);
      const browserCookiePair = setCookies[0]!.split(';')[0]!;

      const authUrl = new URL(startOk.body.authorizationUrl);
      const state = authUrl.searchParams.get('state')!;
      const codeChallenge = authUrl.searchParams.get('code_challenge')!;
      expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');

      // Duplicate codeValues -> 400 OAUTH_CALLBACK_INVALID
      const dupCode = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${member.token}`)
        .set('Cookie', browserCookiePair)
        .send({ code: 'c1', codeValues: ['c1', 'c2'], state, issValues: [idpServer.baseUrl] });
      expect(dupCode.status).toBe(400);
      expect(dupCode.body.code).toBe('OAUTH_CALLBACK_INVALID');

      // Complete shared rfc9207_iss callback -> exchanges code with PKCE S256 + client_secret, stores member_grant, clears cookie
      const cbOk = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${member.token}`)
        .set('Cookie', browserCookiePair)
        .send({
          code: 'auth-code-123',
          state,
          issValues: [idpServer.baseUrl],
        });
      expect(cbOk.status).toBe(200);
      expect(cbOk.headers['cache-control']).toBe('no-store');
      expect(cbOk.body).toMatchObject({
        ok: true,
        status: 'active',
        connectorId,
        identityVersion: 1,
        returnTo: '/settings#external-connectors',
      });
      expect(JSON.stringify(cbOk.body)).not.toContain('idp-access-token-secret-xyz');
      expect(JSON.stringify(cbOk.body)).not.toContain('idp-refresh-token-secret-xyz');
      expect(idpTokenHits).toBe(1);
      const lastTokenForm = tokenForms[0]!;
      expect(lastTokenForm.get('client_secret')).toBe('super-client-secret');
      const sentVerifier = lastTokenForm.get('code_verifier')!;
      const expectedChallenge = createHash('sha256').update(sentVerifier, 'ascii').digest('base64url');
      expect(expectedChallenge).toBe(codeChallenge);
      const cbClearCookies = cbOk.headers['set-cookie'] as unknown as string[];
      expect(cbClearCookies?.some((c) => c.includes('Max-Age=0'))).toBe(true);

      // DELETE /:id/credential WITHOUT credentialKind on oauth2_pkce revokes member_grant ONLY, preserving client_secret!
      const delMember = await request(app)
        .delete(`/api/external-connectors/${connectorId}/credential`)
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', orgId);
      expect(delMember.status).toBe(200);
      expect(delMember.body.revokedCount).toBe(1);

      // Admin still sees active client_secret!
      const adminAfterDel = await request(app)
        .get(`/api/external-connectors/${connectorId}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', orgId);
      expect(adminAfterDel.body.connector.authSummary.oauthMeta.hasClientSecret).toBe(true);

      // Native hook returns 404 PLUGIN_OAUTH_NOT_SUPPORTED when no native handler is registered
      const nativeRes = await request(app)
        .post('/api/connections/native/acme_pilot/oauth/start')
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', orgId)
        .send({});
      expect(nativeRes.status).toBe(404);
      expect(nativeRes.body.code).toBe('PLUGIN_OAUTH_NOT_SUPPORTED');
    });

    it('supports dedicated_redirect_uri callback, C-03 config drift 409, and MCP sync reactive 401 refresh', async () => {
      const harness = createInMemoryExternalHarness();
      const stateStore = createMemoryStateStore();
      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();

      let idpHits = 0;
      let mcpSyncAuths: string[] = [];
      const server = await startLoopbackServer((req, res, bodyText) => {
        if (req.url === '/token' && req.method === 'POST') {
          idpHits++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'ded-at-1', token_type: 'Bearer', refresh_token: 'ded-rt-1', expires_in: 3600 }));
          return;
        }
        if (req.url === '/mcp' && req.method === 'POST') {
          const auth = req.headers.authorization ?? '';
          mcpSyncAuths.push(auth);
          if (auth === 'Bearer stale-sync-tok') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'expired' }));
            return;
          }
          const parsed = JSON.parse(bodyText);
          if (parsed.method === 'initialize') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sync-sess-1' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mcp', version: '1' } },
            }));
            return;
          }
          if (parsed.method === 'notifications/initialized') {
            res.writeHead(202);
            res.end();
            return;
          }
          if (parsed.method === 'tools/list') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }],
              },
            }));
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const oauthEngine = new PluginOAuthEngine({
        stateRepo: stateStore,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const tokenManager = {
        async access(req: AcquireAccessTokenRequest): Promise<ManagedAccessToken> {
          if (req.scope.kind !== 'external') {
            throw new Error('Unexpected native scope');
          }
          const list = harness.vault._creds.get(req.scope.connectorId) ?? [];
          const active = list.find(
            (c) =>
              c.credentialKind === 'shared_secret' &&
              c.status === 'active' &&
              c.encryptedSecret !== null,
          );
          if (!active) {
            throw new StepError({
              message: 'Missing credential',
              category: 'AUTH_ERROR',
              code: 'CREDENTIAL_BINDING_MISMATCH',
              statusCode: 401,
              retryable: false,
              details: { requestSent: false, code: 'CREDENTIAL_BINDING_MISMATCH' },
            });
          }
          const expected = req.scope.expectedBinding;
          if (
            expected &&
            (expected.credentialId.toLowerCase() !== active.id.toLowerCase() ||
              expected.identityVersion !== active.identityVersion)
          ) {
            throw new StepError({
              message: 'Binding mismatch',
              category: 'AUTH_ERROR',
              code: 'CREDENTIAL_BINDING_MISMATCH',
              statusCode: 401,
              retryable: false,
              details: { requestSent: false, code: 'CREDENTIAL_BINDING_MISMATCH' },
            });
          }
          const tok = req.forceRefresh ? 'fresh-sync-tok' : 'stale-sync-tok';
          active.encryptedSecret = encryptCredentials(
            { accessToken: tok, refreshToken: 'ded-rt-1', tokenType: 'Bearer' },
            ENCRYPTION_KEY,
          );
          return {
            accessToken: tok,
            accessTokenHash: computeSha256Hex(tok),
            credentialId: active.id,
            identityVersion: active.identityVersion,
            tokenExpiresAt: new Date(Date.now() + 3600_000),
          };
        },
      } as unknown as LeaseTokenManager;

      const owner = harness.registerUser(randomUUID().toLowerCase(), 'owner@example.test');
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo: harness.sessionRepo,
        workspaceRepo: harness.workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: harness.connectorRepo,
          vault: harness.vault,
          oauthEngine,
          tokenManager,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      // Create dedicated_redirect_uri public PKCE MCP connector
      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'mcp_ded',
          displayName: 'MCP Dedicated',
          driverType: 'mcp_http',
          endpointUrl: `${server.baseUrl}/mcp`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'pub-mcp-client',
            scopes: ['tools:read'],
            issuerVerificationMode: 'dedicated_redirect_uri',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        });
      expect(created.status).toBe(201);
      const connectorId = created.body.connector.id as string;
      const issuerKey = created.body.connector.authSummary.oauthMeta.issuerKey as string;
      expect(created.body.connector.authSummary.oauthMeta.callbackPath).toBe(
        `/connections/external/${connectorId}/${issuerKey}/callback`,
      );

      // Start flow
      const started = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: {
            authorizeHost: server.host,
            tokenHost: server.host,
            resourceHost: server.host,
          },
        });
      expect(started.status).toBe(200);
      const cookie = (started.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      const state1 = new URL(started.body.authorizationUrl).searchParams.get('state')!;

      // Dedicated callback succeeds without iss
      const cb1 = await request(app)
        .post(`/api/connections/external/${connectorId}/${issuerKey}/callback`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', cookie)
        .send({ code: 'ded-code-1', state: state1, issValues: [] });
      expect(cb1.status).toBe(200);
      expect(cb1.body.ok).toBe(true);
      expect(idpHits).toBe(1);

      // C-03 config drift BEFORE callback -> 409 CONNECTOR_CONFIG_CHANGED and ZERO extra IdP hits!
      const started2 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: {
            authorizeHost: server.host,
            tokenHost: server.host,
            resourceHost: server.host,
          },
        });
      const cookie2 = (started2.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      const state2 = new URL(started2.body.authorizationUrl).searchParams.get('state')!;

      await request(app)
        .patch(`/api/external-connectors/${connectorId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ endpointUrl: `${server.baseUrl}/mcp-v2` });

      const cbDrift = await request(app)
        .post(`/api/connections/external/${connectorId}/${issuerKey}/callback`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', cookie2)
        .send({ code: 'ded-code-2', state: state2, issValues: [] });
      expect(cbDrift.status).toBe(409);
      expect(cbDrift.body.code).toBe('CONNECTOR_CONFIG_CHANGED');
      expect(idpHits).toBe(1);

      // Reset endpointUrl to /mcp and test MCP sync with reactive 401 refresh!
      await request(app)
        .patch(`/api/external-connectors/${connectorId}`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ endpointUrl: `${server.baseUrl}/mcp` });

      const syncRes = await request(app)
        .post(`/api/external-connectors/${connectorId}/sync`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({});
      expect(syncRes.status).toBe(200);
      expect(syncRes.body.tools).toHaveLength(1);
      expect(mcpSyncAuths[0]).toBe('Bearer stale-sync-tok');
      expect(mcpSyncAuths.includes('Bearer fresh-sync-tok')).toBe(true);
    });

    it('rejects mid-exchange C-03 config drift during callback with 409 without storing grant, clears cookie on iss mismatch, and enforces Admin-only DELETE client_secret', async () => {
      const harness = createInMemoryExternalHarness();
      const stateStore = createMemoryStateStore();
      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();

      let onTokenExchange: (() => Promise<void>) | null = null;
      const idpServer = await startLoopbackServer(async (req, res) => {
        if (req.url === '/token' && req.method === 'POST') {
          if (onTokenExchange) {
            await onTokenExchange();
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: 'late-token-must-not-save',
              token_type: 'Bearer',
              refresh_token: 'late-refresh',
              expires_in: 3600,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => idpServer.close());

      const oauthEngine = new PluginOAuthEngine({
        stateRepo: stateStore,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const orgId = randomUUID().toLowerCase();
      const admin = harness.registerUser(randomUUID().toLowerCase(), 'admin-toctou@example.test', {
        workspaceId: orgId,
        role: 'admin',
      });
      const member = harness.registerUser(randomUUID().toLowerCase(), 'member-toctou@example.test', {
        workspaceId: orgId,
        role: 'member',
      });

      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo: harness.sessionRepo,
        workspaceRepo: harness.workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: harness.connectorRepo,
          vault: harness.vault,
          oauthEngine,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', orgId)
        .send({
          slug: 'toctou_crm',
          displayName: 'TOCTOU CRM',
          driverType: 'openapi_rest',
          baseUrl: `${idpServer.baseUrl}/api`,
          authType: 'oauth2_pkce',
          authOwnership: 'per_member',
          authConfig: {
            authorizationUrl: `${idpServer.baseUrl}/authorize`,
            tokenUrl: `${idpServer.baseUrl}/token`,
            clientId: 'toctou-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: idpServer.baseUrl,
            tokenEndpointAuthMethod: 'client_secret_post',
            rotatingRefreshTokens: true,
          },
        });
      expect(created.status).toBe(201);
      const connectorId = created.body.connector.id as string;

      await request(app)
        .put(`/api/external-connectors/${connectorId}/credential`)
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', orgId)
        .send({ credentialKind: 'client_secret', secretPayload: { clientSecret: 'cs-toctou' } })
        .expect(200);

      // 1. Wrong iss on rfc9207_iss -> 400 OAUTH_ISSUER_MISMATCH + Set-Cookie clear header
      const startBadIss = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', orgId)
        .send({
          confirmedHosts: {
            authorizeHost: idpServer.host,
            tokenHost: idpServer.host,
            resourceHost: idpServer.host,
          },
        });
      expect(startBadIss.status).toBe(200);
      const badIssCookie = (startBadIss.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      const badIssState = new URL(startBadIss.body.authorizationUrl).searchParams.get('state')!;

      const cbWrongIss = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${member.token}`)
        .set('Cookie', badIssCookie)
        .send({ code: 'code-x', state: badIssState, issValues: ['https://wrong-issuer.example.test'] });
      expect(cbWrongIss.status).toBe(400);
      expect(cbWrongIss.body.code).toBe('OAUTH_ISSUER_MISMATCH');
      expect((cbWrongIss.headers['set-cookie'] as unknown as string[])?.some((c) => c.includes('Max-Age=0'))).toBe(true);

      // 2. Mid-exchange C-03 config drift -> admin updates baseUrl WHILE token exchange HTTP call is in flight
      const startToctou = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', orgId)
        .send({
          confirmedHosts: {
            authorizeHost: idpServer.host,
            tokenHost: idpServer.host,
            resourceHost: idpServer.host,
          },
        });
      expect(startToctou.status).toBe(200);
      const toctouCookie = (startToctou.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      const toctouState = new URL(startToctou.body.authorizationUrl).searchParams.get('state')!;

      onTokenExchange = async () => {
        await harness.connectorRepo.updateConnectorConfig(
          { userId: admin.userId, workspaceMode: 'organization', workspaceId: orgId, orgRole: 'admin', membershipStatus: 'active' },
          connectorId,
          { baseUrl: `${idpServer.baseUrl}/api-drifted` },
        );
      };

      const cbToctou = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${member.token}`)
        .set('Cookie', toctouCookie)
        .send({ code: 'code-toctou', state: toctouState, issValues: [idpServer.baseUrl] });
      expect(cbToctou.status).toBe(409);
      expect(cbToctou.body.code).toBe('CONNECTOR_CONFIG_CHANGED');
      expect((harness.vault._creds.get(connectorId) ?? []).some((c) => c.credentialKind === 'member_grant')).toBe(false);

      // 3. DELETE ?credentialKind=client_secret is forbidden for Member (403) and allowed for Admin (200)
      const memberDelSecret = await request(app)
        .delete(`/api/external-connectors/${connectorId}/credential?credentialKind=client_secret`)
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', orgId);
      expect(memberDelSecret.status).toBe(403);

      const adminDelSecret = await request(app)
        .delete(`/api/external-connectors/${connectorId}/credential?credentialKind=client_secret`)
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', orgId);
      expect(adminDelSecret.status).toBe(200);
      expect(adminDelSecret.body.revokedCount).toBe(1);
    });

    it('enforces exact equivalence between scalar/array iss and issValues on OAuth callback', async () => {
      const harness = createInMemoryExternalHarness();
      const stateStore = createMemoryStateStore();
      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();

      let idpTokenHits = 0;
      const idpServer = await startLoopbackServer((req, res) => {
        if (req.url === '/token' && req.method === 'POST') {
          idpTokenHits++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: `iss-eq-at-${idpTokenHits}`,
              token_type: 'Bearer',
              refresh_token: `iss-eq-rt-${idpTokenHits}`,
              expires_in: 3600,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => idpServer.close());

      const oauthEngine = new PluginOAuthEngine({
        stateRepo: stateStore,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });

      const owner = harness.registerUser(randomUUID().toLowerCase(), 'iss-owner@example.test');
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo: harness.sessionRepo,
        workspaceRepo: harness.workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: harness.connectorRepo,
          vault: harness.vault,
          oauthEngine,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'iss_eq_api',
          displayName: 'Issuer Equivalence API',
          driverType: 'openapi_rest',
          baseUrl: `${idpServer.baseUrl}/api`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${idpServer.baseUrl}/authorize`,
            tokenUrl: `${idpServer.baseUrl}/token`,
            clientId: 'iss-eq-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: idpServer.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        });
      expect(created.status).toBe(201);
      const connectorId = created.body.connector.id as string;

      const startFlow = async () => {
        const res = await request(app)
          .post(`/api/connections/external/${connectorId}/oauth/start`)
          .set('Authorization', `Bearer ${owner.token}`)
          .set('X-Workspace-Id', 'personal')
          .send({
            confirmedHosts: {
              authorizeHost: idpServer.host,
              tokenHost: idpServer.host,
              resourceHost: idpServer.host,
            },
          });
        expect(res.status).toBe(200);
        const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
        const state = new URL(res.body.authorizationUrl).searchParams.get('state')!;
        return { cookie, state };
      };

      const flow1 = await startFlow();

      // Conflicting scalar/array iss + issValues payloads -> all rejected 400 OAUTH_CALLBACK_INVALID before consuming state
      const conflictingBodies: Array<Record<string, unknown>> = [
        {
          code: 'code-1',
          state: flow1.state,
          iss: 'https://evil.example.test',
          issValues: [idpServer.baseUrl],
        },
        {
          code: 'code-1',
          state: flow1.state,
          iss: idpServer.baseUrl,
          issValues: [],
        },
        {
          code: 'code-1',
          state: flow1.state,
          iss: idpServer.baseUrl,
          issValues: [idpServer.baseUrl, 'https://extra.example.test'],
        },
        {
          code: 'code-1',
          state: flow1.state,
          iss: [idpServer.baseUrl, 'https://extra.example.test'],
          issValues: [idpServer.baseUrl],
        },
        {
          code: 'code-1',
          state: flow1.state,
          iss: ['https://wrong.example.test'],
          issValues: [idpServer.baseUrl],
        },
        {
          code: 'code-1',
          state: flow1.state,
          iss: 12345,
          issValues: [idpServer.baseUrl],
        },
      ];

      for (const body of conflictingBodies) {
        const badRes = await request(app)
          .post('/api/connections/oauth/callback')
          .set('Authorization', `Bearer ${owner.token}`)
          .set('Cookie', flow1.cookie)
          .send(body);
        expect(badRes.status).toBe(400);
        expect(badRes.body.code).toBe('OAUTH_CALLBACK_INVALID');
      }
      expect(idpTokenHits).toBe(0);

      // Matching scalar iss + single-element issValues succeeds (state still intact!)
      const matchScalarRes = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', flow1.cookie)
        .send({
          code: 'code-scalar-match',
          state: flow1.state,
          iss: idpServer.baseUrl,
          issValues: [idpServer.baseUrl],
        });
      expect(matchScalarRes.status).toBe(200);
      expect(matchScalarRes.body.ok).toBe(true);
      expect(idpTokenHits).toBe(1);

      // Matching array iss + issValues also succeeds
      const flow2 = await startFlow();
      const matchArrayRes = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', flow2.cookie)
        .send({
          code: 'code-array-match',
          state: flow2.state,
          iss: [idpServer.baseUrl],
          issValues: [idpServer.baseUrl],
        });
      expect(matchArrayRes.status).toBe(200);
      expect(matchArrayRes.body.ok).toBe(true);
      expect(idpTokenHits).toBe(2);
    });

    it('reports consistent hasClientSecret=false on paused/error connectors across GET / and GET /:id, batches GET / in <= 1 call, and preserves Org Member privacy', async () => {
      const harness = createInMemoryExternalHarness();
      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();

      const orgId = randomUUID().toLowerCase();
      const admin = harness.registerUser(randomUUID().toLowerCase(), 'batch-admin@example.test', {
        workspaceId: orgId,
        role: 'admin',
      });
      const member = harness.registerUser(randomUUID().toLowerCase(), 'batch-member@example.test', {
        workspaceId: orgId,
        role: 'member',
      });

      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo: harness.sessionRepo,
        workspaceRepo: harness.workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: harness.connectorRepo,
          vault: harness.vault,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const createOAuthConnector = async (slug: string): Promise<string> => {
        const res = await request(app)
          .post('/api/external-connectors')
          .set('Authorization', `Bearer ${admin.token}`)
          .set('X-Workspace-Id', orgId)
          .send({
            slug,
            displayName: `Connector ${slug}`,
            driverType: 'openapi_rest',
            baseUrl: 'https://api.example.com/v1',
            authType: 'oauth2_pkce',
            authOwnership: 'per_member',
            authConfig: {
              authorizationUrl: 'https://idp.example.com/authorize',
              tokenUrl: 'https://idp.example.com/token',
              clientId: `cid-${slug}`,
              scopes: ['read'],
              issuerVerificationMode: 'rfc9207_iss',
              expectedIssuer: 'https://idp.example.com',
              tokenEndpointAuthMethod: 'client_secret_post',
              rotatingRefreshTokens: true,
            },
          });
        expect(res.status).toBe(201);
        return res.body.connector.id as string;
      };

      const activeWithSecretId = await createOAuthConnector('oauth_active_secret');
      const activeNoSecretId = await createOAuthConnector('oauth_active_nosecret');
      const pausedWithSecretId = await createOAuthConnector('oauth_paused_secret');
      const errorWithSecretId = await createOAuthConnector('oauth_error_secret');

      for (const id of [activeWithSecretId, pausedWithSecretId, errorWithSecretId]) {
        await request(app)
          .put(`/api/external-connectors/${id}/credential`)
          .set('Authorization', `Bearer ${admin.token}`)
          .set('X-Workspace-Id', orgId)
          .send({ credentialKind: 'client_secret', secretPayload: { clientSecret: `cs-${id}` } })
          .expect(200);
      }

      await request(app)
        .patch(`/api/external-connectors/${pausedWithSecretId}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', orgId)
        .send({ status: 'paused' })
        .expect(200);
      await request(app)
        .patch(`/api/external-connectors/${errorWithSecretId}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', orgId)
        .send({ status: 'error' })
        .expect(200);

      const batchSpy = vi.spyOn(harness.vault, 'hasActiveClientSecrets');
      const singleSpy = vi.spyOn(harness.vault, 'hasActiveClientSecret');

      // 1. Admin GET / uses <= 1 batched lookup (zero per-connector calls) and marks paused/error as false
      const adminList = await request(app)
        .get('/api/external-connectors')
        .set('Authorization', `Bearer ${admin.token}`)
        .set('X-Workspace-Id', orgId);
      expect(adminList.status).toBe(200);
      expect(batchSpy.mock.calls.length).toBe(1);
      expect(singleSpy.mock.calls.length).toBe(0);

      const byId = new Map<string, any>(
        adminList.body.connectors.map((c: any) => [c.id, c]),
      );
      expect(byId.get(activeWithSecretId)?.authSummary?.oauthMeta?.hasClientSecret).toBe(true);
      expect(byId.get(activeNoSecretId)?.authSummary?.oauthMeta?.hasClientSecret).toBe(false);
      expect(byId.get(pausedWithSecretId)?.authSummary?.oauthMeta?.hasClientSecret).toBe(false);
      expect(byId.get(errorWithSecretId)?.authSummary?.oauthMeta?.hasClientSecret).toBe(false);

      // 2. Admin GET /:id matches GET / semantics for every status (including paused and error!)
      for (const [id, expected] of [
        [activeWithSecretId, true],
        [activeNoSecretId, false],
        [pausedWithSecretId, false],
        [errorWithSecretId, false],
      ] as const) {
        const detail = await request(app)
          .get(`/api/external-connectors/${id}`)
          .set('Authorization', `Bearer ${admin.token}`)
          .set('X-Workspace-Id', orgId);
        expect(detail.status).toBe(200);
        expect(detail.body.connector.authSummary.oauthMeta.hasClientSecret).toBe(expected);
      }

      // 3. Non-admin Org Member NEVER triggers client_secret lookup and NEVER sees hasClientSecret on GET / or GET /:id
      batchSpy.mockClear();
      singleSpy.mockClear();

      const memberList = await request(app)
        .get('/api/external-connectors')
        .set('Authorization', `Bearer ${member.token}`)
        .set('X-Workspace-Id', orgId);
      expect(memberList.status).toBe(200);
      expect(batchSpy).not.toHaveBeenCalled();
      expect(singleSpy).not.toHaveBeenCalled();
      for (const c of memberList.body.connectors) {
        expect('hasClientSecret' in c.authSummary.oauthMeta).toBe(false);
      }

      for (const id of [activeWithSecretId, pausedWithSecretId]) {
        const memberDetail = await request(app)
          .get(`/api/external-connectors/${id}`)
          .set('Authorization', `Bearer ${member.token}`)
          .set('X-Workspace-Id', orgId);
        expect(memberDetail.status).toBe(200);
        expect('hasClientSecret' in memberDetail.body.connector.authSummary.oauthMeta).toBe(false);
        expect(
          memberDetail.body.credentials.some((cred: any) => cred.credentialKind === 'client_secret'),
        ).toBe(false);
      }
    });
  });

  describe('Real ExternalConnectorRepo & ExternalCredentialVault SQL behavior (pool-stubbed)', () => {
    it('ExternalConnectorRepo.loadRuntimeSnapshotForActor excludes oauth2_pkce by default and includes it only when includeOauth2Pkce=true', async () => {
      const seenQueries: string[] = [];
      const userId = randomUUID().toLowerCase();
      const stubClient = {
        async query(sql: string) {
          seenQueries.push(sql);
          if (sql.includes('FROM users')) {
            return { rows: [{ status: 'active' }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
      const repo = new ExternalConnectorRepo({ connect: async () => stubClient } as any);

      await repo.loadRuntimeSnapshotForActor({
        userId,
        workspaceMode: 'personal',
        workspaceId: null,
        phase: 'planning',
      });
      const defaultSelect = seenQueries.find((q) => q.includes('FROM external_connectors'))!;
      expect(defaultSelect).toContain("auth_type <> 'oauth2_pkce'");

      seenQueries.length = 0;
      await repo.loadRuntimeSnapshotForActor(
        {
          userId,
          workspaceMode: 'personal',
          workspaceId: null,
          phase: 'planning',
        },
        { includeOauth2Pkce: true },
      );
      const oauthSelect = seenQueries.find((q) => q.includes('FROM external_connectors'))!;
      expect(oauthSelect).not.toContain("auth_type <> 'oauth2_pkce'");
    });

    it('ExternalConnectorRepo.updateConnectorConfig performs Spec §5.2.3 scopes-only selective invalidation (preserving & rebinding client_secret) vs full invalidation on clientId change', async () => {
      const userId = randomUUID().toLowerCase();
      const connectorId = randomUUID().toLowerCase();
      const initialAuthConfig = {
        authorizationUrl: 'https://idp.example.com/authorize',
        tokenUrl: 'https://idp.example.com/token',
        clientId: 'client-1',
        scopes: ['read'],
        issuerVerificationMode: 'rfc9207_iss',
        expectedIssuer: 'https://idp.example.com',
        tokenEndpointAuthMethod: 'client_secret_post',
        rotatingRefreshTokens: true,
      };
      const initialHash = computeAuthConfigHash({
        authType: 'oauth2_pkce',
        authOwnership: 'shared',
        endpointOrigin: 'https://api.example.com',
        authConfig: initialAuthConfig,
      });

      const makeExistingRow = () => ({
        id: connectorId,
        owner_type: 'personal',
        workspace_id: null,
        owner_user_id: userId,
        slug: 'scope_test',
        display_name: 'Scope Test',
        description: '',
        driver_type: 'openapi_rest',
        status: 'active',
        endpoint_url: null,
        base_url: 'https://api.example.com/v1',
        endpoint_origin: 'https://api.example.com',
        auth_type: 'oauth2_pkce',
        auth_ownership: 'shared',
        auth_config: initialAuthConfig,
        auth_config_hash: initialHash,
        auth_config_version: 1,
        keywords: [],
        spec_sha256: null,
        raw_spec_json: null,
        policy_version: 1,
        last_synced_at: null,
        sync_epoch: null,
        last_error: null,
        created_by: userId,
        created_at: new Date(),
        updated_at: new Date(),
      });

      const runPatch = async (nextAuthConfig: Record<string, unknown>) => {
        const executed: Array<{ sql: string; params?: any[] }> = [];
        const existingRow = makeExistingRow();
        const stubClient = {
          async query(sql: string, params?: any[]) {
            executed.push({ sql, params });
            if (sql.includes('FROM users')) return { rows: [{ status: 'active' }], rowCount: 1 };
            if (sql.includes('FROM external_connectors') && sql.includes('FOR UPDATE')) {
              return { rows: [existingRow], rowCount: 1 };
            }
            if (sql.includes('UPDATE external_connectors')) {
              return {
                rows: [{
                  ...existingRow,
                  auth_config: JSON.parse(params![9]),
                  auth_config_hash: params![10],
                  auth_config_version: params![11],
                  policy_version: params![15],
                }],
                rowCount: 1,
              };
            }
            if (sql.includes('FROM external_connector_credentials') && sql.includes('FOR UPDATE')) {
              return { rows: [{ id: randomUUID(), credential_kind: 'shared_secret' }], rowCount: 1 };
            }
            return { rows: [], rowCount: 1 };
          },
          release() {},
        };
        const pool = {
          query: stubClient.query.bind(stubClient),
          connect: async () => stubClient,
        };
        const repo = new ExternalConnectorRepo(pool as any, { encryptionKey: ENCRYPTION_KEY });
        await repo.updateConnectorConfig(
          { userId, workspaceMode: 'personal', workspaceId: null },
          connectorId,
          { authConfig: nextAuthConfig },
        );
        return executed;
      };

      // Case 1: scopes-only change -> invalidates ONLY shared_secret & member_grant, and rebinds active client_secret hash
      const scopesSql = await runPatch({ ...initialAuthConfig, scopes: ['read', 'write'] });
      const invalidateKindsQuery = scopesSql.find(
        (q) => q.sql.includes('FROM external_connector_credentials') && q.sql.includes('credential_kind = ANY'),
      );
      expect(invalidateKindsQuery?.params?.[1]).toEqual(['shared_secret', 'member_grant']);
      const rebindQuery = scopesSql.find(
        (q) => q.sql.includes('UPDATE external_connector_credentials') && q.sql.includes("credential_kind = 'client_secret'"),
      );
      expect(rebindQuery).toBeDefined();

      // Case 2: clientId change -> invalidates ALL credential kinds including client_secret (no rebind)
      const clientIdSql = await runPatch({ ...initialAuthConfig, clientId: 'client-2' });
      const fullInvalidateQuery = clientIdSql.find(
        (q) => q.sql.includes('FROM external_connector_credentials') && q.sql.includes('credential_kind = ANY'),
      );
      expect(fullInvalidateQuery?.params?.[1]).toEqual(['client_secret', 'shared_secret', 'member_grant']);
      const noRebind = clientIdSql.find(
        (q) => q.sql.includes('UPDATE external_connector_credentials') && q.sql.includes("credential_kind = 'client_secret'"),
      );
      expect(noRebind).toBeUndefined();
    });

    it('ExternalCredentialVault.listCredentialsMetadata hides client_secret from non-admin Org Member, and upsertOAuthGrantFromCallback rolls back with 409 on drift', async () => {
      const workspaceId = randomUUID().toLowerCase();
      const memberId = randomUUID().toLowerCase();
      const adminId = randomUUID().toLowerCase();
      const connectorId = randomUUID().toLowerCase();
      const validHash = 'a'.repeat(64);

      const listSqlByRole = async (role: 'member' | 'admin') => {
        const queries: string[] = [];
        const stubClient = {
          async query(sql: string) {
            queries.push(sql);
            if (sql.includes('FROM workspace_members')) {
              return { rows: [{ role, status: 'active' }], rowCount: 1 };
            }
            if (sql.includes('FROM users')) {
              return { rows: [{ status: 'active' }], rowCount: 1 };
            }
            if (sql.includes('FROM external_connectors')) {
              return {
                rows: [{
                  id: connectorId,
                  owner_type: 'organization',
                  workspace_id: workspaceId,
                  owner_user_id: null,
                  slug: 'org_c',
                  status: 'active',
                  endpoint_origin: 'https://api.example.com',
                  auth_type: 'oauth2_pkce',
                  auth_ownership: 'per_member',
                  auth_config: {},
                  auth_config_hash: validHash,
                  auth_config_version: 1,
                  created_by: adminId,
                }],
                rowCount: 1,
              };
            }
            return { rows: [], rowCount: 0 };
          },
          release() {},
        };
        const vault = new ExternalCredentialVault(
          { query: stubClient.query.bind(stubClient), connect: async () => stubClient } as any,
          ENCRYPTION_KEY,
        );
        await vault.listCredentialsMetadata(
          { userId: role === 'admin' ? adminId : memberId, workspaceMode: 'organization', workspaceId },
          connectorId,
        );
        return queries.find((q) => q.includes('FROM external_connector_credentials'))!;
      };

      expect(await listSqlByRole('member')).toContain("credential_kind <> 'client_secret'");
      expect(await listSqlByRole('admin')).not.toContain("credential_kind <> 'client_secret'");

      // upsertOAuthGrantFromCallback rejects 409 CONNECTOR_CONFIG_CHANGED & rolls back when version/hash drifted
      const txEvents: string[] = [];
      const driftClient = {
        async query(sql: string) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            txEvents.push(sql);
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes('FROM workspace_members')) {
            return { rows: [{ role: 'member', status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM users')) {
            return { rows: [{ status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM external_connectors')) {
            return {
              rows: [{
                id: connectorId,
                owner_type: 'organization',
                workspace_id: workspaceId,
                owner_user_id: null,
                slug: 'org_c',
                status: 'active',
                endpoint_origin: 'https://api.example.com',
                auth_type: 'oauth2_pkce',
                auth_ownership: 'per_member',
                auth_config: {},
                auth_config_hash: 'b'.repeat(64), // drifted!
                auth_config_version: 2, // drifted!
                created_by: adminId,
              }],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
      const driftVault = new ExternalCredentialVault(
        { query: driftClient.query.bind(driftClient), connect: async () => driftClient } as any,
        ENCRYPTION_KEY,
      );
      await expect(
        driftVault.upsertOAuthGrantFromCallback({
          actor: { userId: memberId, workspaceMode: 'organization', workspaceId },
          connectorId,
          secretPayload: { accessToken: 'at-1', refreshToken: 'rt-1', tokenType: 'Bearer' },
          tokenExpiresAt: new Date(Date.now() + 3600_000),
          expectedAuthConfigVersion: 1,
          expectedAuthConfigHash: validHash,
          expectedEndpointOrigin: 'https://api.example.com',
          expectedGrantIdentityVersion: 0,
        }),
      ).rejects.toMatchObject({ status: 409, code: 'CONNECTOR_CONFIG_CHANGED' });
      expect(txEvents).toEqual(['BEGIN', 'ROLLBACK']);
    });

    it('ExternalCredentialVault.hasActiveClientSecrets batches lookup in one REPEATABLE READ READ ONLY ANY($1::uuid[]) query', async () => {
      const userId = randomUUID().toLowerCase();
      const workspaceId = randomUUID().toLowerCase();
      const id1 = randomUUID().toLowerCase();
      const id2 = randomUUID().toLowerCase();

      let connectCalls = 0;
      const executed: Array<{ sql: string; params?: any[] }> = [];
      const stubClient = {
        async query(sql: string, params?: any[]) {
          executed.push({ sql, params });
          if (sql.includes('FROM workspace_members')) {
            return { rows: [{ role: 'admin', status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM users')) {
            return { rows: [{ status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM external_connectors')) {
            return { rows: [{ connector_id: id1 }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
      const vault = new ExternalCredentialVault(
        {
          connect: async () => {
            connectCalls++;
            return stubClient;
          },
        } as any,
        ENCRYPTION_KEY,
      );

      // Empty array short-circuits without opening a DB transaction
      const empty = await vault.hasActiveClientSecrets(
        { userId, workspaceMode: 'personal', workspaceId: null },
        [],
      );
      expect(empty.size).toBe(0);
      expect(connectCalls).toBe(0);

      // Invalid UUID fails fast with 400 INVALID_CONNECTOR_ID
      await expect(
        vault.hasActiveClientSecrets(
          { userId, workspaceMode: 'personal', workspaceId: null },
          ['not-a-uuid'],
        ),
      ).rejects.toMatchObject({ status: 400, code: 'INVALID_CONNECTOR_ID' });
      expect(connectCalls).toBe(0);

      // Batched organization query deduplicates/normalizes IDs and executes ONE REPEATABLE READ READ ONLY JOIN
      const orgResult = await vault.hasActiveClientSecrets(
        { userId, workspaceMode: 'organization', workspaceId },
        [id1.toUpperCase(), id2, id1],
      );
      expect(connectCalls).toBe(1);
      expect(Array.from(orgResult)).toEqual([id1]);
      expect(executed[0]?.sql).toContain('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      expect(executed[executed.length - 1]?.sql).toBe('COMMIT');
      const joinQuery = executed.find((q) => q.sql.includes('FROM external_connectors'))!;
      expect(joinQuery.sql).toContain('ANY($1::uuid[])');
      expect(joinQuery.sql).toContain("c.status = 'active'");
      expect(joinQuery.sql).toContain("c.auth_type = 'oauth2_pkce'");
      expect(joinQuery.sql).toContain("cred.credential_kind = 'client_secret'");
      expect(joinQuery.sql).toContain('cred.bound_endpoint_origin = c.endpoint_origin');
      expect(joinQuery.sql).toContain('cred.bound_auth_config_hash = c.auth_config_hash');
      expect(joinQuery.sql).toContain("c.owner_type = 'organization'");
      expect(joinQuery.sql).toContain('c.workspace_id = $2');
      expect(joinQuery.params).toEqual([[id1, id2], workspaceId]);

      // Personal mode uses owner_user_id scope and singular hasActiveClientSecret delegates cleanly
      executed.length = 0;
      const single = await vault.hasActiveClientSecret(
        { userId, workspaceMode: 'personal', workspaceId: null },
        id1,
      );
      expect(single).toBe(true);
      const personalJoin = executed.find((q) => q.sql.includes('FROM external_connectors'))!;
      expect(personalJoin.sql).toContain("c.owner_type = 'personal'");
      expect(personalJoin.sql).toContain('c.owner_user_id = $2');
      expect(personalJoin.params).toEqual([[id1], userId]);
    });

    it('P1-02: getOAuthStartSnapshot & getCurrentGrantIdentityVersion use REPEATABLE READ READ ONLY, upsertOAuthGrantFromCallback fences identity_version and checks client_secret FOR SHARE, and disconnectGrant cleans states post-commit', async () => {
      const workspaceId = randomUUID().toLowerCase();
      const adminId = randomUUID().toLowerCase();
      const memberId = randomUUID().toLowerCase();
      const connectorId = randomUUID().toLowerCase();
      const validHash = 'a'.repeat(64);
      const actor: ConnectorActor = { userId: adminId, workspaceMode: 'organization', workspaceId };

      const makeConnectorRow = (overrides: Record<string, unknown> = {}) => ({
        id: connectorId,
        owner_type: 'organization',
        workspace_id: workspaceId,
        owner_user_id: null,
        slug: 'org_oauth',
        status: 'active',
        endpoint_origin: 'https://api.example.com',
        auth_type: 'oauth2_pkce',
        auth_ownership: 'shared',
        auth_config: { tokenEndpointAuthMethod: 'client_secret_post' },
        auth_config_hash: validHash,
        auth_config_version: 2,
        created_by: adminId,
        ...overrides,
      });

      // 1. getOAuthStartSnapshot returns consistent snapshot (grant 0 + hasActiveClientSecret true)
      const snapSql: string[] = [];
      const snapClient = {
        async query(sql: string) {
          snapSql.push(sql);
          if (sql.includes('FROM workspace_members')) {
            return { rows: [{ role: 'admin', status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM users')) {
            return { rows: [{ status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM external_connectors')) {
            return { rows: [makeConnectorRow()], rowCount: 1 };
          }
          if (sql.includes("credential_kind = 'client_secret'")) {
            return { rows: [{ ok: 1 }], rowCount: 1 };
          }
          if (sql.includes("credential_kind = 'shared_secret'")) {
            return { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
      const snapVault = new ExternalCredentialVault(
        { connect: async () => snapClient } as any,
        ENCRYPTION_KEY,
      );
      const snap = await snapVault.getOAuthStartSnapshot(actor, connectorId);
      expect(snap).toEqual({
        connectorId,
        authConfigVersion: 2,
        authConfigHash: validHash,
        endpointOrigin: 'https://api.example.com',
        grantIdentityVersion: 0,
        hasActiveClientSecret: true,
      });
      expect(snapSql[0]).toContain('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      expect(snapSql[snapSql.length - 1]).toBe('COMMIT');

      // 2. getCurrentGrantIdentityVersion returns existing.identity_version (e.g. 2) in REPEATABLE READ READ ONLY
      const verSql: string[] = [];
      const verClient = {
        async query(sql: string) {
          verSql.push(sql);
          if (sql.includes('FROM workspace_members')) {
            return { rows: [{ role: 'admin', status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM users')) {
            return { rows: [{ status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM external_connectors')) {
            return { rows: [makeConnectorRow()], rowCount: 1 };
          }
          if (sql.includes('FROM external_connector_credentials')) {
            return { rows: [{ identity_version: 2 }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
      const verVault = new ExternalCredentialVault(
        { connect: async () => verClient } as any,
        ENCRYPTION_KEY,
      );
      expect(await verVault.getCurrentGrantIdentityVersion(actor, connectorId)).toBe(2);
      expect(verSql[0]).toContain('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');

      // 3. upsertOAuthGrantFromCallback rejects missing/negative expectedGrantIdentityVersion before connect
      let connectCalls = 0;
      const noConnectVault = new ExternalCredentialVault(
        { connect: async () => { connectCalls++; throw new Error('unexpected connect'); } } as any,
        ENCRYPTION_KEY,
      );
      for (const badVersion of [undefined, null, -1, 1.5] as any[]) {
        await expect(
          noConnectVault.upsertOAuthGrantFromCallback({
            actor,
            connectorId,
            secretPayload: { accessToken: 'at-1', tokenType: 'Bearer' },
            tokenExpiresAt: null,
            expectedAuthConfigVersion: 2,
            expectedAuthConfigHash: validHash,
            expectedGrantIdentityVersion: badVersion,
          }),
        ).rejects.toMatchObject({ status: 409, code: 'OAUTH_GRANT_SUPERSEDED' });
      }
      expect(connectCalls).toBe(0);

      // 4. upsertOAuthGrantFromCallback rejects 409 OAUTH_GRANT_SUPERSEDED when existing.identity_version !== expectedGrantIdentityVersion
      const supersededTx: string[] = [];
      const supersededClient = {
        async query(sql: string) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            supersededTx.push(sql);
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes('FROM workspace_members')) {
            return { rows: [{ role: 'admin', status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM users')) {
            return { rows: [{ status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM external_connectors')) {
            return { rows: [makeConnectorRow()], rowCount: 1 };
          }
          if (sql.includes('FROM external_connector_credentials') && sql.includes("credential_kind = 'shared_secret'")) {
            return { rows: [{ id: randomUUID(), identity_version: 2, status: 'revoked' }], rowCount: 1 };
          }
          throw new Error(`Unexpected SQL: ${sql}`);
        },
        release() {},
      };
      const supersededVault = new ExternalCredentialVault(
        { query: supersededClient.query.bind(supersededClient), connect: async () => supersededClient } as any,
        ENCRYPTION_KEY,
      );
      await expect(
        supersededVault.upsertOAuthGrantFromCallback({
          actor,
          connectorId,
          secretPayload: { accessToken: 'late-at', tokenType: 'Bearer' },
          tokenExpiresAt: null,
          expectedAuthConfigVersion: 2,
          expectedAuthConfigHash: validHash,
          expectedEndpointOrigin: 'https://api.example.com',
          expectedGrantIdentityVersion: 1,
        }),
      ).rejects.toMatchObject({ status: 409, code: 'OAUTH_GRANT_SUPERSEDED' });
      expect(supersededTx).toEqual(['BEGIN', 'ROLLBACK']);

      // 5. upsertOAuthGrantFromCallback checks client_secret FOR SHARE and rejects 409 CLIENT_SECRET_REQUIRED if removed mid-exchange
      const missingCsTx: string[] = [];
      const missingCsQueries: string[] = [];
      const missingCsClient = {
        async query(sql: string) {
          missingCsQueries.push(sql);
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            missingCsTx.push(sql);
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes('FROM workspace_members')) {
            return { rows: [{ role: 'admin', status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM users')) {
            return { rows: [{ status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM external_connectors')) {
            return { rows: [makeConnectorRow()], rowCount: 1 };
          }
          if (sql.includes("credential_kind = 'shared_secret'")) {
            return { rows: [{ id: randomUUID(), identity_version: 1, status: 'active' }], rowCount: 1 };
          }
          if (sql.includes("credential_kind = 'client_secret'")) {
            return { rows: [], rowCount: 0 };
          }
          throw new Error(`Unexpected SQL: ${sql}`);
        },
        release() {},
      };
      const missingCsVault = new ExternalCredentialVault(
        { query: missingCsClient.query.bind(missingCsClient), connect: async () => missingCsClient } as any,
        ENCRYPTION_KEY,
      );
      await expect(
        missingCsVault.upsertOAuthGrantFromCallback({
          actor,
          connectorId,
          secretPayload: { accessToken: 'late-at', tokenType: 'Bearer' },
          tokenExpiresAt: null,
          expectedAuthConfigVersion: 2,
          expectedAuthConfigHash: validHash,
          expectedEndpointOrigin: 'https://api.example.com',
          expectedGrantIdentityVersion: 1,
        }),
      ).rejects.toMatchObject({ status: 409, code: 'CLIENT_SECRET_REQUIRED' });
      expect(missingCsTx).toEqual(['BEGIN', 'ROLLBACK']);
      expect(
        missingCsQueries.some((q) => q.includes("credential_kind = 'client_secret'") && q.includes('FOR SHARE')),
      ).toBe(true);

      // 6. disconnectGrant deletes pending plugin_oauth_states AFTER COMMIT and OUTSIDE the transaction
      const events: string[] = [];
      let released = false;
      const memberActor: ConnectorActor = { userId: memberId, workspaceMode: 'organization', workspaceId };
      const discClient = {
        async query(sql: string) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            events.push(`tx:${sql}`);
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes('DELETE FROM plugin_oauth_states')) {
            throw new Error('Must NOT delete plugin_oauth_states inside transaction');
          }
          if (sql.includes('FROM workspace_members')) {
            return { rows: [{ role: 'member', status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM users')) {
            return { rows: [{ status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM external_connectors')) {
            return { rows: [makeConnectorRow({ auth_ownership: 'per_member' })], rowCount: 1 };
          }
          if (sql.includes('SELECT identity_version')) {
            return { rows: [{ identity_version: 2 }], rowCount: 1 };
          }
          if (sql.includes('FROM external_connector_credentials')) {
            return { rows: [{ id: randomUUID(), credential_kind: 'member_grant' }], rowCount: 1 };
          }
          if (sql.includes('UPDATE external_connector_credentials')) {
            events.push('tx:update_revoked');
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes('INSERT INTO external_connector_audit_log')) {
            events.push('tx:audit');
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release() {
          released = true;
          events.push('tx:release');
        },
      };
      const discPool = {
        connect: async () => discClient,
        query: async (sql: string, params?: unknown[]) => {
          if (sql.includes('DELETE FROM plugin_oauth_states')) {
            expect(released).toBe(true);
            events.push(`pool:${sql.replace(/\s+/g, ' ').trim()}:${JSON.stringify(params)}`);
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes('FROM workspace_members')) {
            return { rows: [{ role: 'member', status: 'active' }], rowCount: 1 };
          }
          if (sql.includes('FROM users')) {
            return { rows: [{ status: 'active' }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
      };
      const discVault = new ExternalCredentialVault(discPool as any, ENCRYPTION_KEY);
      expect(await discVault.disconnectGrant(memberActor, connectorId)).toBe(1);
      expect(events.slice(0, 5)).toEqual([
        'tx:BEGIN',
        'tx:update_revoked',
        'tx:audit',
        'tx:COMMIT',
        'tx:release',
      ]);
      expect(events[5]).toContain('DELETE FROM plugin_oauth_states');
      expect(events[5]).toContain(
        '(expected_grant_identity_version IS NULL OR expected_grant_identity_version < $3)',
      );
      expect(events[5]).toContain(JSON.stringify([connectorId, memberId, 2]));

      // 6b. shared_secret disconnect with 0 existing rows persists revoked v1 + audit and passes belowGrantIdentityVersion = 1 (cleans v0/NULL, preserves v1+)
      const runSharedDisconnect = async (opts: {
        credentialKind?: 'shared_secret' | 'client_secret';
        existingRows: boolean;
        bumpedVersion?: number;
      }) => {
        const deletes: Array<{ sql: string; params?: unknown[] }> = [];
        const inserts: Array<{ sql: string; params?: unknown[] }> = [];
        const audits: Array<{ sql: string; params?: unknown[] }> = [];
        const scClient = {
          async query(sql: string, params?: unknown[]) {
            if (sql.includes('DELETE FROM plugin_oauth_states')) {
              throw new Error('Must NOT delete plugin_oauth_states inside transaction');
            }
            if (sql.includes('FROM workspace_members')) {
              return { rows: [{ role: 'admin', status: 'active' }], rowCount: 1 };
            }
            if (sql.includes('FROM users')) {
              return { rows: [{ status: 'active' }], rowCount: 1 };
            }
            if (sql.includes('FROM external_connectors')) {
              return { rows: [makeConnectorRow({ auth_ownership: 'shared' })], rowCount: 1 };
            }
            if (sql.includes('SELECT identity_version')) {
              return { rows: [{ identity_version: opts.bumpedVersion ?? 2 }], rowCount: 1 };
            }
            if (sql.includes('FROM external_connector_credentials')) {
              return opts.existingRows
                ? {
                    rows: [
                      {
                        id: randomUUID(),
                        credential_kind: opts.credentialKind ?? 'shared_secret',
                      },
                    ],
                    rowCount: 1,
                  }
                : { rows: [], rowCount: 0 };
            }
            if (sql.includes('INSERT INTO external_connector_credentials')) {
              inserts.push({ sql, params });
              return { rows: [{ identity_version: 1 }], rowCount: 1 };
            }
            if (sql.includes('INSERT INTO external_connector_audit_log')) {
              audits.push({ sql, params });
              return { rows: [], rowCount: 1 };
            }
            if (sql.includes('UPDATE external_connector_credentials')) {
              return { rows: [], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
          },
          release() {},
        };
        const scPool = {
          connect: async () => scClient,
          query: async (sql: string, params?: unknown[]) => {
            if (sql.includes('DELETE FROM plugin_oauth_states')) {
              deletes.push({ sql, params });
              return { rows: [], rowCount: 1 };
            }
            if (sql.includes('FROM workspace_members')) {
              return { rows: [{ role: 'admin', status: 'active' }], rowCount: 1 };
            }
            if (sql.includes('FROM users')) {
              return { rows: [{ status: 'active' }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
          },
        };
        const scVault = new ExternalCredentialVault(scPool as any, ENCRYPTION_KEY);
        await scVault.disconnectGrant(
          actor,
          connectorId,
          opts.credentialKind ? { credentialKind: opts.credentialKind } : undefined,
        );
        return { deletes, inserts, audits };
      };

      const noGrant = await runSharedDisconnect({ existingRows: false });
      expect(noGrant.deletes).toHaveLength(1);
      expect(noGrant.deletes[0]!.sql).toContain(
        '(expected_grant_identity_version IS NULL OR expected_grant_identity_version < $2)',
      );
      expect(noGrant.deletes[0]!.params).toEqual([connectorId, 1]);
      expect(noGrant.inserts).toHaveLength(1);
      expect(noGrant.inserts[0]!.sql.replace(/\s+/g, ' ').trim()).toContain(
        "VALUES ($1, $2, $3, 'revoked', 1, $4, $5, NULL, NULL, 'idle', NULL, NULL) RETURNING identity_version",
      );
      expect(noGrant.inserts[0]!.params).toEqual([
        connectorId,
        'shared_secret',
        null,
        'https://api.example.com',
        validHash,
      ]);
      expect(noGrant.audits).toHaveLength(1);
      expect(noGrant.audits[0]!.sql).toContain("'credentials_revoked'");
      expect(noGrant.audits[0]!.params!.slice(0, 2)).toEqual([connectorId, actor.userId]);
      expect(JSON.parse(noGrant.audits[0]!.params![2] as string)).toEqual({
        connectorId,
        slug: 'org_oauth',
        ownerType: 'organization',
        workspaceId,
        ownerUserId: null,
        reason: 'admin_revoked',
        nextStatus: 'revoked',
        affectedCount: 0,
        createdRevokedRecord: true,
        credentialKinds: ['shared_secret'],
      });

      const bumpedShared = await runSharedDisconnect({
        existingRows: true,
        bumpedVersion: 4,
      });
      expect(bumpedShared.deletes).toHaveLength(1);
      expect(bumpedShared.deletes[0]!.params).toEqual([connectorId, 4]);
      expect(bumpedShared.inserts).toHaveLength(0);

      // client_secret disconnect: skips cleanup and does NOT insert a revoked grant when 0 rows revoked; unbounded connector cleanup when >0 rows revoked
      const csNoGrant = await runSharedDisconnect({
        credentialKind: 'client_secret',
        existingRows: false,
      });
      expect(csNoGrant.deletes).toHaveLength(0);
      expect(csNoGrant.inserts).toHaveLength(0);
      expect(csNoGrant.audits).toHaveLength(0);
      const csRevoked = await runSharedDisconnect({
        credentialKind: 'client_secret',
        existingRows: true,
      });
      expect(csRevoked.deletes).toHaveLength(1);
      expect(csRevoked.deletes[0]!.sql).not.toContain('expected_grant_identity_version');
      expect(csRevoked.deletes[0]!.params).toEqual([connectorId]);
      expect(csRevoked.inserts).toHaveLength(0);
    });

    it('P1-02: /oauth/start verifies startSnapshot drift and /callback rejects missing or stale expected_grant_identity_version with 0 /oauth/token hits', async () => {
      let tokenHits = 0;
      const server = await startLoopbackServer((req, res) => {
        if (req.url === '/token' && req.method === 'POST') {
          tokenHits++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'late-at', token_type: 'Bearer', expires_in: 3600 }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const stateStore = createMemoryStateStore();
      const oauthEngine = new PluginOAuthEngine({
        stateRepo: stateStore,
        httpClient,
        appBaseUrl: APP_BASE_URL,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      });
      const harness = createInMemoryExternalHarness();
      const owner = harness.registerUser(randomUUID(), 'p102-owner@example.test');
      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo: harness.sessionRepo,
        workspaceRepo: harness.workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: harness.connectorRepo,
          vault: harness.vault,
          oauthEngine,
          httpClient,
          sessionManager: new McpSessionManager(),
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'p102_api',
          displayName: 'P102 API',
          driverType: 'openapi_rest',
          baseUrl: `${server.baseUrl}/v1`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p102-client',
            scopes: ['read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;

      // 1. startSnapshot drift between getConnectorForOAuth and getOAuthStartSnapshot -> 409 CONNECTOR_CONFIG_CHANGED
      const origSnap = harness.vault.getOAuthStartSnapshot.bind(harness.vault);
      vi.spyOn(harness.vault, 'getOAuthStartSnapshot').mockImplementationOnce(async (a, id) => {
        const s = await origSnap(a, id);
        return { ...s, authConfigVersion: s.authConfigVersion + 1 };
      });
      const driftedStart = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host },
        });
      expect(driftedStart.status).toBe(409);
      expect(driftedStart.body.code).toBe('CONNECTOR_CONFIG_CHANGED');

      // 2. Callback with NULL expected_grant_identity_version -> 409 OAUTH_GRANT_SUPERSEDED, 0 /token hits
      const sNull = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host },
        })
        .expect(200);
      const stNull = new URL(sNull.body.authorizationUrl).searchParams.get('state')!;
      const ckNull = (sNull.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      stateStore.rows.get(computeSha256Hex(stNull))!.expected_grant_identity_version = null;

      const cbNull = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', ckNull)
        .send({ code: 'c-null', state: stNull, issValues: [server.baseUrl] });
      expect(cbNull.status).toBe(409);
      expect(cbNull.body.code).toBe('OAUTH_GRANT_SUPERSEDED');
      expect(tokenHits).toBe(0);

      // 3. Initial grant connects at expected v0 -> becomes active v1; start reconnect at v1 -> disconnect to revoked v2 -> callback returns 409 with 0 /token hits
      const s0 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host },
        })
        .expect(200);
      const st0 = new URL(s0.body.authorizationUrl).searchParams.get('state')!;
      const ck0 = (s0.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      expect(stateStore.rows.get(computeSha256Hex(st0))!.expected_grant_identity_version).toBe(0);

      await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', ck0)
        .send({ code: 'c-0', state: st0, issValues: [server.baseUrl] })
        .expect(200);
      expect(tokenHits).toBe(1);

      const s1 = await request(app)
        .post(`/api/connections/external/${connectorId}/oauth/start`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          confirmedHosts: { authorizeHost: server.host, tokenHost: server.host, resourceHost: server.host },
        })
        .expect(200);
      const st1 = new URL(s1.body.authorizationUrl).searchParams.get('state')!;
      const ck1 = (s1.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      expect(stateStore.rows.get(computeSha256Hex(st1))!.expected_grant_identity_version).toBe(1);

      await request(app)
        .delete(`/api/external-connectors/${connectorId}/credential`)
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .expect(200);

      const cbLate = await request(app)
        .post('/api/connections/oauth/callback')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('Cookie', ck1)
        .send({ code: 'c-late', state: st1, issValues: [server.baseUrl] });
      expect(cbLate.status).toBe(409);
      expect(cbLate.body.code).toBe('OAUTH_GRANT_SUPERSEDED');
      expect(tokenHits).toBe(1);
    });

    it('P1-03 unit: revoking credential between paginated MCP tools/list pages stops before page 2 and never calls syncDiscoveredTools', async () => {
      const harness = createInMemoryExternalHarness();
      const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
      cleanups.push(() => httpClient.close());
      const sessionManager = new McpSessionManager();
      const syncSpy = vi.spyOn(harness.connectorRepo, 'syncDiscoveredTools');

      let page1Entered!: () => void;
      const page1EnteredPromise = new Promise<void>((resolve) => {
        page1Entered = resolve;
      });
      let releasePage1!: () => void;
      const page1Gate = new Promise<void>((resolve) => {
        releasePage1 = resolve;
      });
      let disconnected = false;
      let requestsAfterDisconnect = 0;
      let page2Hits = 0;

      const server = await startLoopbackServer(async (req, res, bodyText) => {
        if (disconnected) {
          requestsAfterDisconnect++;
        }
        if (req.url === '/mcp' && req.method === 'POST') {
          const parsed = JSON.parse(bodyText);
          if (parsed.method === 'initialize') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'p103-sess' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mcp', version: '1' } },
              }),
            );
            return;
          }
          if (parsed.method === 'notifications/initialized') {
            res.writeHead(202);
            res.end();
            return;
          }
          if (parsed.method === 'tools/list') {
            if (!parsed.params?.cursor) {
              page1Entered();
              await page1Gate;
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: parsed.id,
                  result: {
                    tools: [{ name: 'tool_page_1', description: 'Page 1', inputSchema: { type: 'object', properties: {} } }],
                    nextCursor: 'page-2',
                  },
                }),
              );
              return;
            }
            page2Hits++;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                result: {
                  tools: [{ name: 'tool_page_2', description: 'Page 2', inputSchema: { type: 'object', properties: {} } }],
                },
              }),
            );
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
      cleanups.push(() => server.close());

      const owner = harness.registerUser(randomUUID().toLowerCase(), 'p103-owner@example.test');
      const ownerActor: ConnectorActor = {
        userId: owner.userId,
        workspaceMode: 'personal',
        workspaceId: null,
      };
      const tokenManager = {
        async access(req: AcquireAccessTokenRequest): Promise<ManagedAccessToken> {
          const list = harness.vault._creds.get(req.scope.kind === 'external' ? req.scope.connectorId : '') ?? [];
          const active = list.find((c) => c.credentialKind === 'shared_secret' && c.status === 'active' && c.encryptedSecret);
          if (!active) {
            throw new StepError({
              message: 'Missing credential',
              category: 'AUTH_ERROR',
              code: 'CREDENTIAL_BINDING_MISMATCH',
              statusCode: 401,
              retryable: false,
              details: { requestSent: false, code: 'CREDENTIAL_BINDING_MISMATCH' },
            });
          }
          const secret = decryptCredentials<{ accessToken: string }>(active.encryptedSecret!, ENCRYPTION_KEY);
          return {
            accessToken: secret.accessToken,
            accessTokenHash: computeSha256Hex(secret.accessToken),
            credentialId: active.id,
            identityVersion: active.identityVersion,
            tokenExpiresAt: active.tokenExpiresAt,
          };
        },
      } as unknown as LeaseTokenManager;

      const app = createApp({
        jwtSecret: JWT_SECRET,
        appBaseUrl: APP_BASE_URL,
        sessionRepo: harness.sessionRepo,
        workspaceRepo: harness.workspaceRepo,
        externalConnectors: {
          enabled: true,
          oauthEnabled: true,
          repo: harness.connectorRepo,
          vault: harness.vault,
          tokenManager,
          httpClient,
          sessionManager,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        },
      });

      const created = await request(app)
        .post('/api/external-connectors')
        .set('Authorization', `Bearer ${owner.token}`)
        .set('X-Workspace-Id', 'personal')
        .send({
          slug: 'p103_mcp',
          displayName: 'P103 MCP',
          driverType: 'mcp_http',
          endpointUrl: `${server.baseUrl}/mcp`,
          authType: 'oauth2_pkce',
          authConfig: {
            authorizationUrl: `${server.baseUrl}/authorize`,
            tokenUrl: `${server.baseUrl}/token`,
            clientId: 'p103-client',
            scopes: ['tools:read'],
            issuerVerificationMode: 'rfc9207_iss',
            expectedIssuer: server.baseUrl,
            tokenEndpointAuthMethod: 'none',
            rotatingRefreshTokens: true,
          },
        })
        .expect(201);
      const connectorId = created.body.connector.id as string;
      const conn = harness.connectorRepo._connectors.get(connectorId)!;

      await harness.vault.upsertOAuthGrantFromCallback({
        actor: ownerActor,
        connectorId,
        secretPayload: { accessToken: 'p103-live-at', refreshToken: 'p103-rt', tokenType: 'Bearer' },
        tokenExpiresAt: new Date(Date.now() + 3600_000),
        expectedAuthConfigVersion: conn.authConfigVersion,
        expectedAuthConfigHash: conn.authConfigHash,
        expectedEndpointOrigin: conn.endpointOrigin,
        expectedGrantIdentityVersion: 0,
      });

      const syncPromise = new Promise<request.Response>((resolve, reject) => {
        request(app)
          .post(`/api/external-connectors/${connectorId}/sync`)
          .set('Authorization', `Bearer ${owner.token}`)
          .set('X-Workspace-Id', 'personal')
          .send({})
          .end((err, res) => (err ? reject(err) : resolve(res)));
      });

      try {
        await page1EnteredPromise;
        await request(app)
          .delete(`/api/external-connectors/${connectorId}/credential`)
          .set('Authorization', `Bearer ${owner.token}`)
          .set('X-Workspace-Id', 'personal')
          .expect(200);
        disconnected = true;
      } finally {
        releasePage1();
      }

      const syncRes = await syncPromise;
      expect(syncRes.status).toBe(401);
      expect(syncRes.body.code).toBe('CREDENTIAL_BINDING_MISMATCH');
      expect(page2Hits).toBe(0);
      expect(requestsAfterDisconnect).toBe(0);
      expect(syncSpy).not.toHaveBeenCalled();
    });
  });
});
