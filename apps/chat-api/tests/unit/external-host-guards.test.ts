import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ALL_TOOLS,
  SLACK_TOOLS,
  type GenericConnectionBinding,
  type PlanResponse,
  type PlannerResponse,
  type PluginRuntimeContext,
  type ToolDefinition,
} from '@wap/tool-schemas';
import {
  GlobalRateLimiter,
  McpSessionManager,
  SafeHttpClient,
  StepError,
  assertNoSecretQueryParams,
  compileOpenApi,
  decryptCredentials,
  encryptCredentials,
  redactUrlForLog,
  validateConnectorUrl,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import { AIPlanner, WorkingMemory, type LLMGeneratePlanInput, type LLMProvider, type SourceKind } from '@wap/planner';
import { createApp } from '../../src/app.js';
import { generateTokens } from '../../src/auth/jwt.js';
import { validateEnv } from '../../src/config/env.js';
import { runtimeToolCatalog, runtimeToolCatalogWithMetadata } from '../../src/config/gmail-tools-runtime.js';
import {
  ExternalConnectorRepoError,
  MAX_DISCOVERED_TOOLS_PER_CONNECTOR,
  type ConnectorForSyncSnapshot,
  type DiscoveredConnectorToolInput,
  type ExternalConnectorDto,
  type ExternalConnectorToolDto,
  type ExternalRuntimeConnectorSnapshot,
  type ExternalRuntimeToolSnapshot,
  type SyncDiscoveredToolsOptions,
} from '../../src/db/repositories/external-connector-repo.js';
import {
  ConnectorCredentialError,
  type ActiveDispatchSecret,
  type CredentialKind,
  type CredentialMetadataDto,
} from '../../src/services/external/credentials.js';
import { ExternalConnectorHost } from '../../src/services/external/host.js';
import {
  ConnectorPolicyError,
  canonicalJson,
  classifyInitialToolPolicy,
  computeAuthConfigHash,
  computeDefinitionHash,
  sha256Hex,
  validateConnectorSlug,
  validatePolicyApprovalTransition,
  validateToolKey,
  type ConnectorActor,
  type ConnectorAuthType,
  type ConnectorDriverType,
  type ParamAllowlists,
} from '../../src/services/external/policy.js';
import { createPluginAwareGatherSearch } from '../../src/services/plugins/gather-dispatch.js';
import { createPluginRegistry } from '../../src/services/plugins/register.js';
import { ChatService } from '../../src/services/chat-service.js';
import { ExecutionService } from '../../src/services/execution-service.js';
import { getToolCatalogFor, resolveToolCatalogFor } from '../../src/services/registered-services.js';
import { startFakeMcpServer, type FakeMcpServer } from '../../../../scripts/fake-mcp-server.mjs';
import { startFakeOpenApiServer, type FakeOpenApiServer } from '../../../../scripts/fake-openapi-server.mjs';

const JWT_SECRET = 'external-host-unit-jwt-secret-at-least-32-chars';
const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

interface StoredConnector {
  id: string;
  ownerType: 'personal' | 'organization';
  workspaceId: string | null;
  ownerUserId: string | null;
  slug: string;
  displayName: string;
  description: string;
  driverType: ConnectorDriverType;
  status: 'active' | 'paused' | 'error';
  endpointUrl: string | null;
  baseUrl: string | null;
  endpointOrigin: string;
  authType: ConnectorAuthType;
  authOwnership: 'shared' | 'per_member';
  authConfig: Record<string, unknown>;
  authConfigHash: string;
  authConfigVersion: number;
  keywords: string[];
  specSha256: string | null;
  rawSpecJson: Record<string, unknown> | null;
  policyVersion: number;
  lastSyncedAt: Date | null;
  syncEpoch: string | null;
  lastError: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredTool {
  id: string;
  connectorId: string;
  toolKey: string;
  fullToolName: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  transportSpec: Record<string, unknown>;
  serverHints: Record<string, unknown>;
  definitionHash: string;
  approvedDefinitionHash: string | null;
  policyStatus: 'pending_review' | 'enabled' | 'disabled' | 'needs_reapproval';
  discoveryStatus: 'present' | 'disappeared';
  sideEffect: 'read' | 'write';
  riskLevel: 'low' | 'medium' | 'high';
  allowPostRead: boolean;
  paramAllowlists: ParamAllowlists;
  approvedBy: string | null;
  approvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredCred {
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
  refreshState: 'idle' | 'refreshing';
  createdAt: Date;
  updatedAt: Date;
}

function createInMemoryConnectorHarness(options: {
  users: Record<string, { id: string; email: string; name: string; role?: 'member' | 'admin' }>;
  orgs?: Record<string, Array<{ userId: string; role: 'admin' | 'member'; status: 'active' | 'pending' | 'disabled' }>>;
  addressPolicy?: AddressPolicyConfig;
}) {
  const connectors = new Map<string, StoredConnector>();
  const tools = new Map<string, StoredTool[]>();
  const creds = new Map<string, StoredCred[]>();
  const audits: Array<{ id: string; connectorId: string | null; actorUserId: string; action: string; details: Record<string, unknown>; createdAt: Date }> = [];
  const addressPolicy = options.addressPolicy ?? SANDBOX_LOOPBACK_POLICY;
  let epochSeq = 0;

  const assertScope = (actor: ConnectorActor, action: 'use_in_chat' | 'crud' | 'sync' | 'approve_policy' | 'manage_shared_secret' | 'manage_member_grant') => {
    if (!actor.userId) throw new ExternalConnectorRepoError(401, 'AUTH_REQUIRED', 'Auth required');
    if (actor.workspaceMode === 'legacy' || (actor.workspaceMode !== 'personal' && actor.workspaceMode !== 'organization')) {
      throw new ExternalConnectorRepoError(400, 'WORKSPACE_HEADER_REQUIRED', 'X-Workspace-Id header is required.');
    }
    if (!options.users[actor.userId]) throw new ExternalConnectorRepoError(403, 'ACCOUNT_INACTIVE', 'Account inactive');
    if (actor.workspaceMode === 'organization') {
      if (!actor.workspaceId) throw new ExternalConnectorRepoError(403, 'WORKSPACE_ACCESS_DENIED', 'Workspace required');
      const member = (options.orgs?.[actor.workspaceId] ?? []).find((m) => m.userId === actor.userId);
      if (!member || member.status !== 'active') {
        throw new ExternalConnectorRepoError(403, 'WORKSPACE_ACCESS_DENIED', 'Not active member');
      }
      if (['crud', 'sync', 'approve_policy', 'manage_shared_secret'].includes(action) && member.role !== 'admin') {
        throw new ConnectorPolicyError(403, 'ORG_ADMIN_REQUIRED', 'Org admin required');
      }
    }
  };

  const matchConnectorScope = (actor: ConnectorActor, conn: StoredConnector) => {
    if (actor.workspaceMode === 'personal') {
      return conn.ownerType === 'personal' && conn.ownerUserId === actor.userId;
    }
    return conn.ownerType === 'organization' && conn.workspaceId === actor.workspaceId;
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
    keywords: [...c.keywords],
    specSha256: c.specSha256,
    policyVersion: c.policyVersion,
    lastSyncedAt: c.lastSyncedAt,
    syncEpoch: c.syncEpoch,
    lastError: c.lastError,
    createdBy: c.createdBy,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  });

  const validateUrlStrict = (driverType: ConnectorDriverType, endpointUrl?: string | URL, baseUrl?: string | URL) => {
    try {
      if (driverType === 'mcp_http') {
        if (!endpointUrl || baseUrl !== undefined) {
          throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_URL', 'mcp_http requires endpointUrl');
        }
        const parsed = validateConnectorUrl(endpointUrl, addressPolicy);
        assertNoSecretQueryParams(parsed);
        return { endpointUrl: parsed.href, baseUrl: null, endpointOrigin: parsed.origin };
      }
      if (!baseUrl || endpointUrl !== undefined) {
        throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_URL', 'openapi_rest requires baseUrl');
      }
      const parsed = validateConnectorUrl(baseUrl, addressPolicy);
      assertNoSecretQueryParams(parsed, { forbidAnyQuery: true });
      if (parsed.hash) {
        throw new ExternalConnectorRepoError(400, 'INVALID_CONNECTOR_URL', 'baseUrl forbids fragment');
      }
      return { endpointUrl: null, baseUrl: parsed.href, endpointOrigin: parsed.origin };
    } catch (err) {
      if (err instanceof StepError) {
        throw new ExternalConnectorRepoError(400, err.code ?? 'EGRESS_BLOCKED', err.message);
      }
      throw err;
    }
  };

  const repo: any = {
    async createConnector(actor: ConnectorActor, input: any): Promise<ExternalConnectorDto> {
      assertScope(actor, 'crud');
      const slug = validateConnectorSlug(input.slug, input.reservedPluginIds);
      const urls = validateUrlStrict(input.driverType, input.endpointUrl, input.baseUrl);
      const id = randomUUID();
      const now = new Date();
      const authOwnership = input.authOwnership ?? 'shared';
      const authConfig = input.authConfig ?? {};
      const authConfigHash = computeAuthConfigHash({
        authType: input.authType,
        authOwnership,
        endpointOrigin: urls.endpointOrigin,
        authConfig,
      });
      const rec: StoredConnector = {
        id,
        ownerType: actor.workspaceMode === 'organization' ? 'organization' : 'personal',
        workspaceId: actor.workspaceMode === 'organization' ? actor.workspaceId : null,
        ownerUserId: actor.workspaceMode === 'organization' ? null : actor.userId,
        slug,
        displayName: input.displayName,
        description: input.description ?? '',
        driverType: input.driverType,
        status: 'active',
        endpointUrl: urls.endpointUrl,
        baseUrl: urls.baseUrl,
        endpointOrigin: urls.endpointOrigin,
        authType: input.authType,
        authOwnership,
        authConfig,
        authConfigHash,
        authConfigVersion: 1,
        keywords: [...(input.keywords ?? [])],
        specSha256: null,
        rawSpecJson: null,
        policyVersion: 1,
        lastSyncedAt: null,
        syncEpoch: null,
        lastError: null,
        createdBy: actor.userId,
        createdAt: now,
        updatedAt: now,
      };
      connectors.set(id, rec);
      tools.set(id, []);
      creds.set(id, []);
      return toDto(rec);
    },
    async listConnectorsForActor(actor: ConnectorActor) {
      assertScope(actor, 'use_in_chat');
      return [...connectors.values()].filter((c) => matchConnectorScope(actor, c)).map(toDto);
    },
    async getConnectorForActor(actor: ConnectorActor, connectorId: string) {
      assertScope(actor, 'use_in_chat');
      const conn = connectors.get(connectorId);
      if (!conn || !matchConnectorScope(actor, conn)) return null;
      return toDto(conn);
    },
    async getConnectorForSync(actor: ConnectorActor, connectorId: string): Promise<ConnectorForSyncSnapshot> {
      assertScope(actor, 'sync');
      const conn = connectors.get(connectorId);
      if (!conn || !matchConnectorScope(actor, conn)) {
        throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      }
      return {
        id: conn.id,
        ownerType: conn.ownerType,
        workspaceId: conn.workspaceId,
        ownerUserId: conn.ownerUserId,
        slug: conn.slug,
        displayName: conn.displayName,
        driverType: conn.driverType,
        status: conn.status,
        endpointUrl: conn.endpointUrl,
        baseUrl: conn.baseUrl,
        endpointOrigin: conn.endpointOrigin,
        authType: conn.authType,
        authOwnership: conn.authOwnership,
        authConfig: conn.authConfig,
        authConfigHash: conn.authConfigHash,
        authConfigVersion: conn.authConfigVersion,
        policyVersion: conn.policyVersion,
        syncEpoch: conn.syncEpoch,
        specSha256: conn.specSha256,
      };
    },
    async updateConnectorConfig(actor: ConnectorActor, connectorId: string, patch: any) {
      assertScope(actor, 'crud');
      const conn = connectors.get(connectorId);
      if (!conn || !matchConnectorScope(actor, conn)) {
        throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      }
      let nextEndpointUrl = conn.endpointUrl;
      let nextBaseUrl = conn.baseUrl;
      let nextOrigin = conn.endpointOrigin;
      if (patch.endpointUrl !== undefined || patch.baseUrl !== undefined) {
        const urls = validateUrlStrict(conn.driverType, patch.endpointUrl, patch.baseUrl);
        nextEndpointUrl = urls.endpointUrl;
        nextBaseUrl = urls.baseUrl;
        nextOrigin = urls.endpointOrigin;
      }
      const nextAuthType = patch.authType ?? conn.authType;
      const nextAuthOwnership = patch.authOwnership ?? conn.authOwnership;
      const nextAuthConfig = patch.authConfig ?? conn.authConfig;
      const nextHash = computeAuthConfigHash({
        authType: nextAuthType,
        authOwnership: nextAuthOwnership,
        endpointOrigin: nextOrigin,
        authConfig: nextAuthConfig,
      });
      const endpointChanged = nextEndpointUrl !== conn.endpointUrl || nextBaseUrl !== conn.baseUrl;
      const authChanged = nextHash !== conn.authConfigHash;
      if (endpointChanged || authChanged) {
        conn.authConfigVersion += 1;
        conn.policyVersion += 1;
        for (const c of creds.get(conn.id) ?? []) {
          c.status = 'reconnect_required';
          c.encryptedSecret = null;
          c.identityVersion += 1;
        }
      }
      if (endpointChanged) {
        for (const t of tools.get(conn.id) ?? []) {
          if (t.policyStatus === 'enabled') t.policyStatus = 'needs_reapproval';
        }
      }
      conn.endpointUrl = nextEndpointUrl;
      conn.baseUrl = nextBaseUrl;
      conn.endpointOrigin = nextOrigin;
      conn.authType = nextAuthType;
      conn.authOwnership = nextAuthOwnership;
      conn.authConfig = nextAuthConfig;
      conn.authConfigHash = nextHash;
      if (patch.status !== undefined) conn.status = patch.status;
      if (patch.displayName !== undefined) conn.displayName = patch.displayName;
      if (patch.keywords !== undefined) conn.keywords = [...patch.keywords];
      conn.updatedAt = new Date();
      return toDto(conn);
    },
    async deleteConnector(actor: ConnectorActor, connectorId: string) {
      assertScope(actor, 'crud');
      const conn = connectors.get(connectorId);
      if (!conn || !matchConnectorScope(actor, conn)) {
        throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      }
      connectors.delete(connectorId);
      tools.delete(connectorId);
      creds.delete(connectorId);
    },
    async syncDiscoveredTools(
      actor: ConnectorActor,
      connectorId: string,
      discoveredTools: readonly DiscoveredConnectorToolInput[],
      syncOptions?: SyncDiscoveredToolsOptions,
    ) {
      assertScope(actor, 'sync');
      const conn = connectors.get(connectorId);
      if (!conn || !matchConnectorScope(actor, conn)) {
        throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      }
      if (discoveredTools.length > MAX_DISCOVERED_TOOLS_PER_CONNECTOR) {
        throw new ExternalConnectorRepoError(400, 'TOOL_DISCOVERY_LIMIT_EXCEEDED', 'Too many tools');
      }
      if (
        (syncOptions?.expectedSyncEpoch !== undefined && (conn.syncEpoch ?? null) !== syncOptions.expectedSyncEpoch) ||
        (syncOptions?.expectedAuthConfigVersion !== undefined && conn.authConfigVersion !== syncOptions.expectedAuthConfigVersion) ||
        (syncOptions?.expectedEndpointOrigin !== undefined && conn.endpointOrigin !== syncOptions.expectedEndpointOrigin) ||
        (syncOptions?.expectedEndpointUrl !== undefined && (conn.endpointUrl ?? null) !== syncOptions.expectedEndpointUrl) ||
        (syncOptions?.expectedBaseUrl !== undefined && (conn.baseUrl ?? null) !== syncOptions.expectedBaseUrl) ||
        (syncOptions?.expectedPolicyVersion !== undefined && conn.policyVersion !== syncOptions.expectedPolicyVersion)
      ) {
        throw new ExternalConnectorRepoError(409, 'CONNECTOR_SYNC_STALE', 'Stale sync state');
      }
      const list = tools.get(connectorId) ?? [];
      const byKey = new Map(list.map((t) => [t.toolKey, t]));
      const rugPulledTools: string[] = [];
      const disappearedTools: string[] = [];
      let bumpPolicy = false;
      const seen = new Set<string>();
      for (const incoming of discoveredTools) {
        validateToolKey(incoming.toolKey);
        seen.add(incoming.toolKey);
        const fullToolName = `ext.${conn.slug}.${incoming.toolKey}`;
        const defHash = computeDefinitionHash({
          fullToolName,
          description: incoming.description ?? '',
          inputSchema: incoming.inputSchema,
          outputSchema: incoming.outputSchema,
          transportSpec: incoming.transportSpec,
        });
        const ex = byKey.get(incoming.toolKey);
        if (ex) {
          if (ex.definitionHash !== defHash && ex.policyStatus === 'enabled') {
            ex.policyStatus = 'needs_reapproval';
            rugPulledTools.push(incoming.toolKey);
            bumpPolicy = true;
          }
          ex.definitionHash = defHash;
          ex.inputSchema = incoming.inputSchema;
          ex.outputSchema = incoming.outputSchema;
          ex.transportSpec = incoming.transportSpec;
          ex.discoveryStatus = 'present';
          ex.updatedAt = new Date();
        } else {
          const initial = classifyInitialToolPolicy(conn.driverType, incoming.httpMethod);
          list.push({
            id: randomUUID(),
            connectorId,
            toolKey: incoming.toolKey,
            fullToolName,
            title: incoming.title ?? incoming.toolKey,
            description: incoming.description ?? '',
            inputSchema: incoming.inputSchema,
            outputSchema: incoming.outputSchema,
            transportSpec: incoming.transportSpec,
            serverHints: incoming.serverHints ?? {},
            definitionHash: defHash,
            approvedDefinitionHash: null,
            policyStatus: initial.policyStatus,
            discoveryStatus: 'present',
            sideEffect: initial.sideEffect,
            riskLevel: initial.riskLevel,
            allowPostRead: false,
            paramAllowlists: {},
            approvedBy: null,
            approvedAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
        }
      }
      if (!syncOptions?.truncated) {
        for (const t of list) {
          if (!seen.has(t.toolKey) && t.discoveryStatus !== 'disappeared') {
            t.discoveryStatus = 'disappeared';
            t.policyStatus = 'disabled';
            disappearedTools.push(t.toolKey);
            bumpPolicy = true;
          }
        }
      }
      tools.set(connectorId, list);
      if (bumpPolicy) conn.policyVersion += 1;
      if (syncOptions?.specUpdate) {
        conn.specSha256 = syncOptions.specUpdate.specSha256;
        conn.rawSpecJson = syncOptions.specUpdate.rawSpecJson;
      }
      epochSeq += 1;
      conn.lastSyncedAt = new Date(Date.now() + epochSeq);
      conn.syncEpoch = conn.lastSyncedAt.toISOString();
      return {
        policyVersion: conn.policyVersion,
        tools: list as ExternalConnectorToolDto[],
        rugPulledTools,
        disappearedTools,
        syncEpoch: conn.syncEpoch,
      };
    },
    async approveToolPolicy(actor: ConnectorActor, connectorId: string, toolKey: string, approval: any) {
      assertScope(actor, 'approve_policy');
      const conn = connectors.get(connectorId);
      if (!conn || !matchConnectorScope(actor, conn)) {
        throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      }
      const tool = (tools.get(connectorId) ?? []).find((t) => t.toolKey === toolKey);
      if (!tool) throw new ExternalConnectorRepoError(404, 'TOOL_NOT_FOUND', 'Tool not found');
      if (conn.policyVersion !== approval.expectedPolicyVersion || tool.definitionHash !== approval.expectedDefinitionHash) {
        throw new ExternalConnectorRepoError(409, 'POLICY_VERSION_CONFLICT', 'Conflict');
      }
      if (tool.discoveryStatus !== 'present') {
        throw new ExternalConnectorRepoError(409, 'TOOL_NOT_DISCOVERED', 'Not present');
      }
      const validated = validatePolicyApprovalTransition({
        driverType: conn.driverType,
        transportSpec: tool.transportSpec,
        requestedSideEffect: approval.sideEffect,
        requestedRiskLevel: approval.riskLevel,
        allowPostRead: approval.allowPostRead,
        paramAllowlists: approval.paramAllowlists,
      });
      tool.policyStatus = 'enabled';
      tool.sideEffect = validated.sideEffect;
      tool.riskLevel = validated.riskLevel;
      tool.allowPostRead = validated.allowPostRead;
      tool.paramAllowlists = validated.paramAllowlists;
      tool.approvedDefinitionHash = tool.definitionHash;
      tool.approvedBy = actor.userId;
      tool.approvedAt = new Date();
      conn.policyVersion += 1;
      return { policyVersion: conn.policyVersion, tool };
    },
    async setToolStatus(actor: ConnectorActor, connectorId: string, toolKey: string, status: 'disabled' | 'needs_reapproval', expectedPolicyVersion?: number) {
      assertScope(actor, 'approve_policy');
      const conn = connectors.get(connectorId);
      if (!conn || !matchConnectorScope(actor, conn)) throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      if (expectedPolicyVersion !== undefined && conn.policyVersion !== expectedPolicyVersion) {
        throw new ExternalConnectorRepoError(409, 'POLICY_VERSION_CONFLICT', 'Conflict');
      }
      const tool = (tools.get(connectorId) ?? []).find((t) => t.toolKey === toolKey);
      if (!tool) throw new ExternalConnectorRepoError(404, 'TOOL_NOT_FOUND', 'Tool not found');
      tool.policyStatus = status;
      conn.policyVersion += 1;
      return { policyVersion: conn.policyVersion, tool };
    },
    async listToolsForConnector(actor: ConnectorActor, connectorId: string) {
      assertScope(actor, 'use_in_chat');
      const conn = connectors.get(connectorId);
      if (!conn || !matchConnectorScope(actor, conn)) throw new ExternalConnectorRepoError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      return [...(tools.get(connectorId) ?? [])];
    },
    async listAuditLogsForActor(actor: ConnectorActor, connectorId?: string) {
      assertScope(actor, 'crud');
      return audits.filter((a) => !connectorId || a.connectorId === connectorId);
    },
    async loadRuntimeSnapshotForActor(ctx: PluginRuntimeContext): Promise<ExternalRuntimeConnectorSnapshot[]> {
      if (!ctx.userId || ctx.workspaceMode === 'legacy') return [];
      const res: ExternalRuntimeConnectorSnapshot[] = [];
      for (const conn of connectors.values()) {
        if (conn.status !== 'active') continue;
        if (ctx.workspaceMode === 'personal' && (conn.ownerType !== 'personal' || conn.ownerUserId !== ctx.userId)) continue;
        if (ctx.workspaceMode === 'organization' && (conn.ownerType !== 'organization' || conn.workspaceId !== ctx.workspaceId)) continue;
        let credentialId = 'none';
        let identityVersion = 0;
        if (conn.authType !== 'none') {
          const expectedKind = conn.authOwnership === 'per_member' ? 'member_grant' : 'shared_secret';
          const match = (creds.get(conn.id) ?? []).find(
            (c) =>
              c.status === 'active' &&
              c.encryptedSecret &&
              c.credentialKind === expectedKind &&
              (expectedKind === 'shared_secret' ? c.userId === null : c.userId === ctx.userId) &&
              c.boundEndpointOrigin === conn.endpointOrigin &&
              c.boundAuthConfigHash === conn.authConfigHash,
          );
          if (!match) continue;
          credentialId = match.id;
          identityVersion = match.identityVersion;
        }
        const enabledTools: ExternalRuntimeToolSnapshot[] = (tools.get(conn.id) ?? [])
          .filter(
            (t) =>
              t.policyStatus === 'enabled' &&
              t.discoveryStatus === 'present' &&
              t.approvedDefinitionHash !== null &&
              t.approvedDefinitionHash === t.definitionHash,
          )
          .map((t) => ({
            id: t.id,
            connectorId: t.connectorId,
            toolKey: t.toolKey,
            fullToolName: t.fullToolName,
            title: t.title,
            description: t.description,
            inputSchema: t.inputSchema,
            outputSchema: t.outputSchema,
            transportSpec: t.transportSpec,
            serverHints: t.serverHints,
            definitionHash: t.definitionHash,
            approvedDefinitionHash: t.approvedDefinitionHash!,
            sideEffect: t.sideEffect,
            riskLevel: t.riskLevel,
            allowPostRead: t.allowPostRead,
            paramAllowlists: t.paramAllowlists,
          }));
        res.push({
          id: conn.id,
          ownerType: conn.ownerType,
          workspaceId: conn.workspaceId,
          ownerUserId: conn.ownerUserId,
          slug: conn.slug,
          displayName: conn.displayName,
          description: conn.description,
          driverType: conn.driverType,
          status: 'active',
          endpointUrl: conn.endpointUrl,
          baseUrl: conn.baseUrl,
          redactedEndpointUrl: conn.endpointUrl ? redactUrlForLog(conn.endpointUrl) : null,
          redactedBaseUrl: conn.baseUrl ? redactUrlForLog(conn.baseUrl) : null,
          endpointOrigin: conn.endpointOrigin,
          authType: conn.authType,
          authOwnership: conn.authOwnership,
          authConfig: conn.authConfig,
          authConfigHash: conn.authConfigHash,
          authConfigVersion: conn.authConfigVersion,
          keywords: [...conn.keywords],
          policyVersion: conn.policyVersion,
          credentialId,
          identityVersion,
          tools: enabledTools,
        });
      }
      return res;
    },
  };

  const vault: any = {
    async upsertSecret(actor: ConnectorActor, input: any): Promise<CredentialMetadataDto> {
      const action = input.credentialKind === 'member_grant' ? 'manage_member_grant' : 'manage_shared_secret';
      assertScope(actor, action);
      const conn = connectors.get(input.connectorId);
      if (!conn || !matchConnectorScope(actor, conn)) throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      const list = creds.get(conn.id) ?? [];
      const targetUserId = input.credentialKind === 'member_grant' ? actor.userId : null;
      const existing = list.find((c) => c.credentialKind === input.credentialKind && c.userId === targetUserId);
      const enc = encryptCredentials(input.secretPayload, ENCRYPTION_KEY);
      let saved: StoredCred;
      if (existing) {
        existing.status = 'active';
        existing.identityVersion += 1;
        existing.boundEndpointOrigin = conn.endpointOrigin;
        existing.boundAuthConfigHash = conn.authConfigHash;
        existing.encryptedSecret = enc;
        existing.updatedAt = new Date();
        saved = existing;
      } else {
        saved = {
          id: randomUUID(),
          connectorId: conn.id,
          credentialKind: input.credentialKind,
          userId: targetUserId,
          status: 'active',
          identityVersion: 1,
          boundEndpointOrigin: conn.endpointOrigin,
          boundAuthConfigHash: conn.authConfigHash,
          encryptedSecret: enc,
          tokenExpiresAt: input.tokenExpiresAt ?? null,
          refreshState: 'idle',
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        list.push(saved);
        creds.set(conn.id, list);
      }
      return {
        id: saved.id,
        connectorId: saved.connectorId,
        credentialKind: saved.credentialKind,
        userId: saved.userId,
        status: saved.status,
        identityVersion: saved.identityVersion,
        boundEndpointOrigin: saved.boundEndpointOrigin,
        boundAuthConfigHash: saved.boundAuthConfigHash,
        authConfigVersion: conn.authConfigVersion,
        tokenExpiresAt: saved.tokenExpiresAt,
        refreshState: saved.refreshState,
        createdAt: saved.createdAt,
        updatedAt: saved.updatedAt,
      };
    },
    async disconnectGrant(actor: ConnectorActor, connectorId: string, opts?: any): Promise<number> {
      const conn = connectors.get(connectorId);
      if (!conn || !matchConnectorScope(actor, conn)) throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      const action = conn.authOwnership === 'per_member' ? 'manage_member_grant' : 'manage_shared_secret';
      assertScope(actor, action);
      let count = 0;
      for (const c of creds.get(connectorId) ?? []) {
        if (conn.authOwnership === 'per_member' && c.userId !== actor.userId) continue;
        if (opts?.credentialKind && c.credentialKind !== opts.credentialKind) continue;
        c.status = 'revoked';
        c.encryptedSecret = null;
        c.identityVersion += 1;
        count++;
      }
      return count;
    },
    async listCredentialsMetadata(actor: ConnectorActor, connectorId: string): Promise<CredentialMetadataDto[]> {
      assertScope(actor, 'use_in_chat');
      const conn = connectors.get(connectorId);
      if (!conn || !matchConnectorScope(actor, conn)) throw new ConnectorCredentialError(404, 'CONNECTOR_NOT_FOUND', 'Not found');
      return (creds.get(connectorId) ?? [])
        .filter((c) => c.userId === null || c.userId === actor.userId)
        .map((c) => ({
          id: c.id,
          connectorId: c.connectorId,
          credentialKind: c.credentialKind,
          userId: c.userId,
          status: c.status,
          identityVersion: c.identityVersion,
          boundEndpointOrigin: c.boundEndpointOrigin,
          boundAuthConfigHash: c.boundAuthConfigHash,
          authConfigVersion: conn.authConfigVersion,
          tokenExpiresAt: c.tokenExpiresAt,
          refreshState: c.refreshState,
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
        }));
    },
    async getActiveSecretForDispatch(actor: ConnectorActor, connectorId: string, expectedBinding?: any): Promise<ActiveDispatchSecret> {
      assertScope(actor, 'use_in_chat');
      const conn = connectors.get(connectorId);
      if (!conn || !matchConnectorScope(actor, conn) || conn.status !== 'active') {
        throw new StepError({ message: 'Connector missing or inactive', category: 'AUTH_ERROR', code: 'CREDENTIAL_BINDING_MISMATCH', retryable: false, details: { requestSent: false, code: 'CREDENTIAL_BINDING_MISMATCH' } });
      }
      if (conn.authType === 'none') {
        return {
          connectorId: conn.id,
          credentialId: 'none',
          credentialKind: 'none',
          identityVersion: 0,
          endpointOrigin: conn.endpointOrigin,
          authConfigHash: conn.authConfigHash,
          authConfigVersion: conn.authConfigVersion,
          authType: 'none',
          authConfig: conn.authConfig,
          tokenExpiresAt: null,
          secret: null,
        };
      }
      const kind = conn.authOwnership === 'per_member' ? 'member_grant' : 'shared_secret';
      const cred = (creds.get(conn.id) ?? []).find(
        (c) => c.status === 'active' && c.encryptedSecret && c.credentialKind === kind && (kind === 'shared_secret' ? c.userId === null : c.userId === actor.userId),
      );
      if (!cred || !cred.encryptedSecret) {
        throw new ConnectorCredentialError(401, 'CREDENTIAL_MISSING', 'Credential missing or inactive');
      }
      if (
        expectedBinding &&
        (expectedBinding.connectorId.toLowerCase() !== conn.id ||
          expectedBinding.credentialId.toLowerCase() !== cred.id ||
          expectedBinding.identityVersion !== cred.identityVersion ||
          expectedBinding.endpointOrigin !== conn.endpointOrigin ||
          expectedBinding.authConfigHash !== conn.authConfigHash ||
          expectedBinding.authConfigVersion !== conn.authConfigVersion)
      ) {
        throw new StepError({ message: 'Binding mismatch', category: 'AUTH_ERROR', code: 'CREDENTIAL_BINDING_MISMATCH', retryable: false, details: { requestSent: false, code: 'CREDENTIAL_BINDING_MISMATCH' } });
      }
      return {
        connectorId: conn.id,
        credentialId: cred.id,
        credentialKind: cred.credentialKind,
        identityVersion: cred.identityVersion,
        endpointOrigin: conn.endpointOrigin,
        authConfigHash: conn.authConfigHash,
        authConfigVersion: conn.authConfigVersion,
        authType: conn.authType,
        authConfig: conn.authConfig,
        tokenExpiresAt: cred.tokenExpiresAt,
        secret: decryptCredentials(cred.encryptedSecret, ENCRYPTION_KEY),
      };
    },
  };

  return { repo, vault, rawConnectors: connectors };
}

describe('Task 3E unit guards: ExternalConnectorHost, routes, strict rawWorkspaceMode, rate limits, P2-01, P2-03 & P1-05', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('validates EXTERNAL_CONNECTORS_ENABLED env flag (default off, strictly on|off)', () => {
    expect(validateEnv({}).EXTERNAL_CONNECTORS_ENABLED).toBe(false);
    expect(validateEnv({ EXTERNAL_CONNECTORS_ENABLED: 'off' }).EXTERNAL_CONNECTORS_ENABLED).toBe(false);
    expect(validateEnv({ EXTERNAL_CONNECTORS_ENABLED: 'on' }).EXTERNAL_CONNECTORS_ENABLED).toBe(true);
    expect(() => validateEnv({ EXTERNAL_CONNECTORS_ENABLED: 'true' })).toThrow(/EXTERNAL_CONNECTORS_ENABLED/);
  });

  it('enforces 503 kill-switch, strict P1-04 rawWorkspaceMode, and 0 external tools across host/catalog/gather/planner/execution', async () => {
    const ownerId = randomUUID();
    const orgId = randomUUID();
    const userObj = { id: ownerId, email: 'owner@example.test', name: 'Owner', role: 'member' as const };
    const { repo, vault } = createInMemoryConnectorHarness({
      users: { [ownerId]: userObj },
      orgs: { [orgId]: [{ userId: ownerId, role: 'admin', status: 'active' }] },
    });

    const openApiServer = await startFakeOpenApiServer({});
    cleanups.push(() => openApiServer.close());
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const sessionManager = new McpSessionManager();
    cleanups.push(() => sessionManager.closeAll());

    let enabled = false;
    const host = new ExternalConnectorHost({
      connectorRepo: repo,
      vault,
      isEnabled: () => enabled,
      httpClient,
      sessionManager,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });

    const workspaceRepo: any = {
      findMember: vi.fn(async (wsId: string, uid: string) =>
        wsId === orgId && uid === ownerId ? { workspaceId: orgId, workspaceName: 'Acme Org', role: 'admin', status: 'active' } : null,
      ),
    };
    const token = generateTokens(userObj, JWT_SECRET).accessToken;

    const app = createApp({
      jwtSecret: JWT_SECRET,
      workspaceRepo,
      externalConnectors: {
        enabled: false,
        repo,
        vault,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      },
    });

    // Unauth -> 401; missing X-Workspace-Id -> 400; valid header with kill-switch OFF -> 503 EXTERNAL_CONNECTORS_DISABLED
    expect((await request(app).get('/api/external-connectors').set('X-Workspace-Id', 'personal')).status).toBe(401);
    const missingWs = await request(app).get('/api/external-connectors').set('Authorization', `Bearer ${token}`);
    expect(missingWs.status).toBe(400);
    expect(missingWs.body.code).toBe('WORKSPACE_HEADER_REQUIRED');

    for (const reqCall of [
      request(app).get('/api/external-connectors').set('Authorization', `Bearer ${token}`).set('X-Workspace-Id', 'personal'),
      request(app).post('/api/external-connectors').set('Authorization', `Bearer ${token}`).set('X-Workspace-Id', 'personal').send({}),
    ]) {
      const res = await reqCall;
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('EXTERNAL_CONNECTORS_DISABLED');
    }

    // Seed an active OpenAPI connector with an approved GET tool while enabled temporarily
    enabled = true;
    const ownerActor: ConnectorActor = { userId: ownerId, workspaceMode: 'personal', workspaceId: null };
    const created = await repo.createConnector(ownerActor, {
      slug: 'billing-api',
      displayName: 'Billing API',
      driverType: 'openapi_rest',
      baseUrl: openApiServer.baseUrl.href,
      authType: 'none',
      keywords: ['billing', 'invoices'],
    });
    const compiled = compileOpenApi(JSON.stringify(openApiServer.spec), {
      slug: 'billing-api',
      baseUrl: openApiServer.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const firstRead = compiled.tools.find((t) => t.definition.sideEffect === 'read')!;
    const syncRes = await repo.syncDiscoveredTools(ownerActor, created.id, compiled.tools.map((t) => ({
      toolKey: t.toolKey,
      title: t.title,
      description: t.description,
      inputSchema: t.definition.inputSchema,
      outputSchema: t.definition.outputSchema,
      transportSpec: t.transportSpec,
      httpMethod: String(t.transportSpec.method ?? 'GET'),
    })));
    await repo.approveToolPolicy(ownerActor, created.id, firstRead.toolKey, {
      expectedDefinitionHash: syncRes.tools.find((t: any) => t.toolKey === firstRead.toolKey)!.definitionHash,
      expectedPolicyVersion: syncRes.policyVersion,
      sideEffect: 'read',
      riskLevel: 'low',
    });

    // Flag OFF: host.resolveRuntime() === null & createAdapter().execute() blocks dispatch (0 HTTP calls)
    enabled = false;
    expect(await host.resolveRuntime({ userId: ownerId, workspaceMode: 'personal', rawWorkspaceMode: 'personal', workspaceId: null })).toBeNull();

    // Flag ON: strict P1-04 rawWorkspaceMode enforcement directly on ExternalConnectorHost
    enabled = true;
    expect(await host.resolveRuntime({ userId: ownerId, workspaceMode: 'personal', rawWorkspaceMode: undefined })).toBeNull();
    expect(await host.resolveRuntime({ userId: ownerId, workspaceMode: 'personal', rawWorkspaceMode: 'legacy' })).toBeNull();
    expect(await host.resolveRuntime({ userId: ownerId, workspaceMode: 'organization', rawWorkspaceMode: 'personal', workspaceId: orgId })).toBeNull();
    expect(await host.resolveRuntime({ userId: ownerId, workspaceMode: 'organization', rawWorkspaceMode: 'organization', workspaceId: null })).toBeNull();

    const validRuntime = await host.resolveRuntime({
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'personal',
      workspaceId: null,
    });
    expect(validRuntime).not.toBeNull();
    expect(validRuntime!.tools.map((t) => t.name)).toContain(firstRead.definition.name);
    expect(validRuntime!.bindings[`ext:${created.id}`]?.metadata?.externalConnector).toEqual({
      connectorId: created.id,
      slug: 'billing-api',
      displayName: 'Billing API',
      keywords: ['billing', 'invoices'],
    });

    // createAdapter fails closed if rawWorkspaceMode is undefined or legacy
    for (const badRawMode of [undefined, 'legacy' as const]) {
      await expect(
        (async () => {
          const adapter = await validRuntime!.createAdapter(`ext:${created.id}`, {
            userId: ownerId,
            workspaceMode: 'personal',
            rawWorkspaceMode: badRawMode,
            workspaceId: null,
            phase: 'execution',
            binding: validRuntime!.bindings[`ext:${created.id}`],
          });
          return adapter.execute(firstRead.definition.name, {}, { signal: AbortSignal.timeout(2000) });
        })(),
      ).rejects.toMatchObject({ details: expect.objectContaining({ requestSent: false }) });
    }
    expect(openApiServer.stats.readCalls).toBe(0);

    // Check legacy conversation isolation with workspaceRepo present across Catalog, Gather, ChatService Planning & ExecutionService Approval!
    const registry = createPluginRegistry({ extraPlugins: [host] });
    const dummyCredRepo: any = {
      getCredentials: async () => null,
      getPersonalCredentials: async () => null,
      getPersonalConnectionStatus: async () => null,
    };

    const legacyCatalog = await getToolCatalogFor(dummyCredRepo, ENCRYPTION_KEY, {
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'legacy',
      gmailEnabled: false,
      pluginRegistry: registry,
    });
    expect(legacyCatalog.some((t) => t.name.startsWith('ext.'))).toBe(false);

    const legacyRuntimeCatalog = await runtimeToolCatalog('live', dummyCredRepo, ENCRYPTION_KEY, {
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'legacy',
      gmailEnabled: false,
      pluginRegistry: registry,
    });
    expect(legacyRuntimeCatalog.some((t) => t.name.startsWith('ext.'))).toBe(false);

    const gatherSearch = createPluginAwareGatherSearch({
      pluginRegistry: registry,
      hasWorkspaceRepo: true,
      runtimeMode: 'live',
      legacyGather: async () => {
        throw new Error('legacyGather should never run for ext.*');
      },
    });
    await expect(
      gatherSearch({
        tool: firstRead.definition.name,
        args: {},
        actor: { userId: ownerId, workspaceMode: 'personal', rawWorkspaceMode: 'legacy' },
        provenance: new Set<SourceKind>(['user']),
      }),
    ).rejects.toThrow(/WORKSPACE_HEADER_REQUIRED/);

    // ChatService + legacy conv refuses forged ext.* plan when workspaceRepo exists
    const legacyConvId = randomUUID();
    const convRepo: any = {
      getConversation: async (id: string) =>
        id === legacyConvId ? { id: legacyConvId, user_id: ownerId, workspace_mode: 'legacy', workspace_id: null } : null,
    };
    const msgRepo: any = {
      createMessage: vi.fn(async (_c: string, _r: string, content: string, metadata: any) => ({ id: randomUUID(), content, metadata })),
      listMessages: vi.fn(async () => []),
    };
    const planMap = new Map<string, any>();
    const planRepo: any = {
      createPlan: vi.fn(async (data: any) => {
        const id = randomUUID();
        const row = { id, conv_id: data.convId, plan_json: data.planJson, plan_text: data.planText, plan_hash: data.planHash, status: 'pending', expires_at: data.expiresAt, decided_at: null, created_at: new Date(), revision: '1' };
        planMap.set(id, row);
        return row;
      }),
      getPlan: vi.fn(async (planId: string) => planMap.get(planId) ?? null),
      approvePlan: vi.fn(async () => true),
    };
    const emitted: Array<{ event: string; payload: any }> = [];
    const forgedLegacyChat = new ChatService({
      pluginRegistry: registry,
      workspaceRepo,
      convRepo,
      msgRepo,
      planRepo,
      planner: {
        processMessage: async () => ({
          kind: 'plan',
          thinking: 'Try ext on legacy conv',
          summary: 'Call ext tool',
          warnings: [],
          steps: [{ id: 'step_1', tool: firstRead.definition.name, description: 'Read external', args: {}, dependsOn: [] }],
        }),
        routeSchedule: async () => ({ services: [], unavailable: [] }),
      },
      eventEmitter: { emit: (event, payload) => emitted.push({ event, payload }) },
    });
    await forgedLegacyChat.handleUserMessage({ conversationId: legacyConvId, userId: ownerId, content: 'check billing' });
    await vi.waitFor(() => {
      expect(emitted.some((e) => e.event === 'refusal')).toBe(true);
    }, { timeout: 5000, interval: 10 });
    expect(planRepo.createPlan).not.toHaveBeenCalled();

    // ExecutionService.approveAndStart fails 409 on legacy conv even with a pre-created ext plan
    const legacyPlanHash = createHash('sha256').update(JSON.stringify({
      kind: 'plan',
      thinking: 't',
      summary: 's',
      warnings: [],
      steps: [{ id: 'step_1', tool: firstRead.definition.name, description: 'd', args: {}, dependsOn: [] }],
      connections: {
        bindings: validRuntime!.bindings,
        stepPolicies: {
          step_1: {
            toolName: firstRead.definition.name,
            sideEffect: 'read',
            requiresApproval: true,
            pluginId: 'external',
            bindingKey: `ext:${created.id}`,
            approvedDefinitionHash: syncRes.tools.find((t: any) => t.toolKey === firstRead.toolKey)!.definitionHash,
          },
        },
      },
    })).digest('hex');
    const prePlan = await planRepo.createPlan({
      convId: legacyConvId,
      planJson: {
        kind: 'plan',
        thinking: 't',
        summary: 's',
        warnings: [],
        steps: [{ id: 'step_1', tool: firstRead.definition.name, description: 'd', args: {}, dependsOn: [] }],
        connections: {
          bindings: validRuntime!.bindings,
          stepPolicies: {
            step_1: {
              toolName: firstRead.definition.name,
              sideEffect: 'read',
              requiresApproval: true,
              pluginId: 'external',
              bindingKey: `ext:${created.id}`,
              approvedDefinitionHash: syncRes.tools.find((t: any) => t.toolKey === firstRead.toolKey)!.definitionHash,
            },
          },
        },
      },
      planText: JSON.stringify({
        kind: 'plan',
        thinking: 't',
        summary: 's',
        warnings: [],
        steps: [{ id: 'step_1', tool: firstRead.definition.name, description: 'd', args: {}, dependsOn: [] }],
        connections: {
          bindings: validRuntime!.bindings,
          stepPolicies: {
            step_1: {
              toolName: firstRead.definition.name,
              sideEffect: 'read',
              requiresApproval: true,
              pluginId: 'external',
              bindingKey: `ext:${created.id}`,
              approvedDefinitionHash: syncRes.tools.find((t: any) => t.toolKey === firstRead.toolKey)!.definitionHash,
            },
          },
        },
      }),
      planHash: legacyPlanHash,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const execService = new ExecutionService({
      runtimeMode: 'live',
      pluginRegistry: registry,
      planRepo,
      convRepo,
      workspaceRepo,
      adapterFactory: { getAdapterForService: async () => ({ execute: async () => ({}) }) } as any,
    });
    const approveLegacy = await execService.approveAndStart(prePlan.id, ownerId, { planHash: legacyPlanHash });
    expect(approveLegacy.success).toBe(false);
    expect(approveLegacy.status).toBe(409);
    expect(planRepo.approvePlan).not.toHaveBeenCalled();
    expect(openApiServer.stats.readCalls).toBe(0);
  });

  it('enforces 2mb import limit, P2-03 URL secrets, OAUTH2 block, P2-01 MCP session invalidation, 10/11 & 30/31 rate limits, and end-to-end P1-05 + 2-connector dispatch', async () => {
    const ownerId = randomUUID();
    const userObj = { id: ownerId, email: 'u2@example.test', name: 'Owner Two', role: 'member' as const };
    const { repo, vault } = createInMemoryConnectorHarness({ users: { [ownerId]: userObj } });

    const mcpServer = await startFakeMcpServer({
      expectedAuth: { type: 'bearer', token: 'mcp-tok-v1' },
    });
    cleanups.push(() => mcpServer.close());
    const openApiServer = await startFakeOpenApiServer({
      requiredBearerToken: 'oa-tok-v1',
    });
    cleanups.push(() => openApiServer.close());

    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const sessionManager = new McpSessionManager();
    cleanups.push(() => sessionManager.closeAll());

    const host = new ExternalConnectorHost({
      connectorRepo: repo,
      vault,
      isEnabled: () => true,
      httpClient,
      sessionManager,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const registry = createPluginRegistry({ extraPlugins: [host] });
    const workspaceRepo: any = { findMember: async () => null };
    const token = generateTokens(userObj, JWT_SECRET).accessToken;

    const app = createApp({
      jwtSecret: JWT_SECRET,
      workspaceRepo,
      pluginRegistry: registry,
      externalConnectors: {
        enabled: true,
        repo,
        vault,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      },
    });

    // OAuth2 rejected on POST
    const oauthRes = await request(app)
      .post('/api/external-connectors')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', 'personal')
      .send({
        slug: 'oauth-test',
        displayName: 'OAuth Test',
        driverType: 'openapi_rest',
        baseUrl: openApiServer.baseUrl.href,
        authType: 'oauth2_pkce',
      });
    expect(oauthRes.status).toBe(400);
    expect(oauthRes.body.code).toBe('OAUTH2_NOT_ENABLED_IN_PHASE_3');

    // P2-03 URL secret rejection on POST
    const secretMcpRes = await request(app)
      .post('/api/external-connectors')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', 'personal')
      .send({
        slug: 'bad-mcp',
        displayName: 'Bad MCP',
        driverType: 'mcp_http',
        endpointUrl: `${mcpServer.url('/mcp').href}?api_key=leak123`,
        authType: 'none',
      });
    expect(secretMcpRes.status).toBe(400);
    expect(secretMcpRes.body.code).toBe('CONNECTOR_URL_SECRET_FORBIDDEN');

    const secretOaRes = await request(app)
      .post('/api/external-connectors')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', 'personal')
      .send({
        slug: 'bad-oa',
        displayName: 'Bad OA',
        driverType: 'openapi_rest',
        baseUrl: `${openApiServer.baseUrl.href}?token=1`,
        authType: 'none',
      });
    expect(secretOaRes.status).toBe(400);
    expect(secretOaRes.body.code).toBe('CONNECTOR_URL_SECRET_FORBIDDEN');

    // Create 1 MCP connector (with ?tenant=acme preserved internally, redacted in DTO) + 1 OpenAPI connector (with HTTP 202 operation + >100KB spec import!)
    const mcpCreate = await request(app)
      .post('/api/external-connectors')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', 'personal')
      .send({
        slug: 'acme-mcp',
        displayName: 'Acme MCP',
        driverType: 'mcp_http',
        endpointUrl: mcpServer.url('/mcp?tenant=acme').href,
        authType: 'bearer',
        keywords: ['crm', 'contacts'],
      });
    expect(mcpCreate.status).toBe(201);
    expect(mcpCreate.body.connector.endpointUrl).not.toContain('tenant=acme');

    const oaCreate = await request(app)
      .post('/api/external-connectors')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', 'personal')
      .send({
        slug: 'jobs-api',
        displayName: 'Jobs API',
        driverType: 'openapi_rest',
        baseUrl: openApiServer.baseUrl.href,
        authType: 'bearer',
        keywords: ['jobs', 'tasks'],
      });
    expect(oaCreate.status).toBe(201);

    const mcpId = mcpCreate.body.connector.id as string;
    const oaId = oaCreate.body.connector.id as string;

    // Store bearer credentials
    expect(
      (
        await request(app)
          .put(`/api/external-connectors/${mcpId}/credential`)
          .set('Authorization', `Bearer ${token}`)
          .set('X-Workspace-Id', 'personal')
          .send({ credentialKind: 'shared_secret', secretPayload: { accessToken: 'mcp-tok-v1' } })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .put(`/api/external-connectors/${oaId}/credential`)
          .set('Authorization', `Bearer ${token}`)
          .set('X-Workspace-Id', 'personal')
          .send({ credentialKind: 'shared_secret', secretPayload: { accessToken: 'oa-tok-v1' } })
      ).status,
    ).toBe(200);

    // Sync MCP over loopback
    const mcpSync = await request(app)
      .post(`/api/external-connectors/${mcpId}/sync`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', 'personal')
      .send({});
    expect(mcpSync.status).toBe(200);
    expect(mcpSync.body.tools.length).toBeGreaterThanOrEqual(2);
    const lookupMcpTool = mcpSync.body.tools.find((t: any) => t.toolKey === 'lookup_contact')!;

    // Import large (>100KB, <=1MB) OpenAPI JSON spec over HTTP (proving 2mb body limit on /api/external-connectors before global 100kb parser)
    const paddedSpec = {
      ...openApiServer.spec,
      info: {
        ...(openApiServer.spec as any).info,
        description: 'X'.repeat(160 * 1024),
      },
    };
    const oaImport = await request(app)
      .post(`/api/external-connectors/${oaId}/import`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', 'personal')
      .send({ specText: JSON.stringify(paddedSpec) });
    expect(oaImport.status).toBe(200);
    const jobTool = oaImport.body.tools.find((t: any) => t.transportSpec?.supports202 === true);
    expect(jobTool).toBeDefined();

    // Approve both tools (with paramAllowlists on MCP lookup)
    expect(
      (
        await request(app)
          .put(`/api/external-connectors/${mcpId}/tools/${lookupMcpTool.toolKey}/policy`)
          .set('Authorization', `Bearer ${token}`)
          .set('X-Workspace-Id', 'personal')
          .send({
            policyStatus: 'enabled',
            expectedDefinitionHash: lookupMcpTool.definitionHash,
            expectedPolicyVersion: mcpSync.body.policyVersion,
            sideEffect: 'read',
            riskLevel: 'low',
            paramAllowlists: { email: { prefixes: ['alice@'] } },
          })
      ).status,
    ).toBe(200);

    expect(
      (
        await request(app)
          .put(`/api/external-connectors/${oaId}/tools/${jobTool.toolKey}/policy`)
          .set('Authorization', `Bearer ${token}`)
          .set('X-Workspace-Id', 'personal')
          .send({
            policyStatus: 'enabled',
            expectedDefinitionHash: jobTool.definitionHash,
            expectedPolicyVersion: oaImport.body.policyVersion,
            sideEffect: 'write',
            riskLevel: 'medium',
          })
      ).status,
    ).toBe(200);

    // Verify P1-05 end-to-end terminalOnlyTools through PluginRegistry -> ChatService -> AIPlanner (both Attempt 1 & Repair Attempt 2)
    const convId = randomUUID();
    const convRepo: any = {
      getConversation: async (id: string) =>
        id === convId ? { id: convId, user_id: ownerId, workspace_mode: 'personal', workspace_id: null } : null,
    };
    const msgRepo: any = {
      createMessage: vi.fn(async (_c: string, _r: string, content: string, metadata: any) => ({ id: randomUUID(), content, metadata })),
      listMessages: vi.fn(async () => []),
    };
    const savedPlans: any[] = [];
    const planRepo: any = {
      createPlan: vi.fn(async (data: any) => {
        const row = { id: randomUUID(), ...data };
        savedPlans.push(row);
        return row;
      }),
    };
    const slackSendTool = SLACK_TOOLS.find((t) => t.name === 'slack.send_message')!;
    const catalogResolved = await resolveToolCatalogFor(
      { getCredentials: async () => null, getPersonalCredentials: async () => null, getPersonalConnectionStatus: async () => null } as any,
      ENCRYPTION_KEY,
      { userId: ownerId, workspaceMode: 'personal', rawWorkspaceMode: 'personal', gmailEnabled: false, pluginRegistry: registry },
    );
    expect(catalogResolved.terminalOnlyTools.has(jobTool.fullToolName)).toBe(true);
    expect(catalogResolved.externalConnectors).toHaveLength(2);

    const scriptedInputs: LLMGeneratePlanInput[] = [];
    let attempt = 0;
    const provider: LLMProvider = {
      name: 'scripted-p1-05',
      async generatePlan(input) {
        scriptedInputs.push(input);
        attempt++;
        // Both Attempt 1 and Attempt 2 violate P1-05 by placing slack.send_message after the HTTP 202 tool
        return JSON.stringify({
          kind: 'plan',
          thinking: 'Run 202 job then send Slack',
          summary: 'Start async job and notify Slack',
          warnings: [],
          steps: [
            { id: 'step_1', tool: jobTool.fullToolName, description: 'Start job', args: { jobKind: 'export' }, dependsOn: [] },
            { id: 'step_2', tool: slackSendTool.name, description: 'Notify Slack', args: { channel: 'C1', text: 'Started' }, dependsOn: ['step_1'] },
          ],
        });
      },
    };
    const planner = new AIPlanner({
      provider,
      toolCatalog: [slackSendTool, ...catalogResolved.tools],
      requireGroundedResources: false,
      nativePluginIds: new Set(['slack']),
      isExternalReadAllowed: () => true,
    });
    const plannerEvents: Array<{ event: string; payload: any }> = [];
    const chatService = new ChatService({
      pluginRegistry: registry,
      workspaceRepo,
      convRepo,
      msgRepo,
      planRepo,
      planner: planner as any,
      eventEmitter: { emit: (event, payload) => plannerEvents.push({ event, payload }) },
    });
    const accepted = await chatService.handleUserMessage({
      conversationId: convId,
      userId: ownerId,
      content: `Run ${jobTool.fullToolName} on jobs-api then message slack`,
    });
    expect(accepted.status).toBe(202);
    await vi.waitFor(() => {
      expect(plannerEvents.some((e) => e.event === 'error')).toBe(true);
    }, { timeout: 5000, interval: 10 });
    expect(attempt).toBe(2);
    expect(scriptedInputs[1]?.conversationHistory.at(-1)?.content).toMatch(/semantic error[\s\S]*HTTP 202 Accepted/);
    expect(savedPlans).toHaveLength(0);

    // Execute both MCP & OpenAPI via ExternalConnectorHost (checking paramAllowlists block, P2-01 session reuse + invalidation, and 30/31 dispatch rate limit!)
    const runtime = await host.resolveRuntime({ userId: ownerId, workspaceMode: 'personal', rawWorkspaceMode: 'personal', workspaceId: null });
    expect(runtime).not.toBeNull();
    const mcpAdapter = await runtime!.createAdapter(`ext:${mcpId}`, {
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'personal',
      workspaceId: null,
      phase: 'execution',
      binding: runtime!.bindings[`ext:${mcpId}`],
    });

    // Disallowed param hits allowlist guard BEFORE HTTP (0 new MCP requests)
    const callsBeforeBlocked = mcpServer.readCalls;
    await expect(
      mcpAdapter.execute(lookupMcpTool.fullToolName, { email: 'evil@attacker.test' }, { signal: AbortSignal.timeout(2000) }),
    ).rejects.toMatchObject({ category: 'AUTH_ERROR', code: 'PARAM_ALLOWLIST_DENIED', details: { requestSent: false } });
    expect(mcpServer.readCalls).toBe(callsBeforeBlocked);

    // Allowed MCP call succeeds & caches session in McpSessionManager (notice 30 req/min rate limit counts this as #1)
    const mcpOut = await mcpAdapter.execute(lookupMcpTool.fullToolName, { email: 'alice@example.com' }, { signal: AbortSignal.timeout(2000) });
    expect(mcpOut).toMatchObject({ isError: false });
    expect(sessionManager.size).toBe(1);

    // P2-01: Updating credential via PUT /:id/credential invalidates cached MCP session immediately
    const updCred = await request(app)
      .put(`/api/external-connectors/${mcpId}/credential`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', 'personal')
      .send({ credentialKind: 'shared_secret', secretPayload: { accessToken: 'mcp-tok-v2' } });
    expect(updCred.status).toBe(200);
    expect(sessionManager.size).toBe(0);

    // Restore valid token for loopback MCP server so end-to-end 2-connector ChatService -> ExecutionService succeeds
    await request(app)
      .put(`/api/external-connectors/${mcpId}/credential`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', 'personal')
      .send({ credentialKind: 'shared_secret', secretPayload: { accessToken: 'mcp-tok-v1' } });

    const twoConnPlanStore = new Map<string, any>();
    const twoConnStepStore = new Map<string, any>();
    const twoConnPlanRepo: any = {
      createPlan: vi.fn(async (data: any) => {
        const id = randomUUID();
        const row = {
          id,
          conv_id: data.convId,
          plan_json: data.planJson,
          plan_text: data.planText,
          plan_hash: data.planHash,
          status: 'pending',
          expires_at: data.expiresAt,
          decided_at: null,
          created_at: new Date(),
          revision: '1',
        };
        twoConnPlanStore.set(id, row);
        return row;
      }),
      getPlan: vi.fn(async (id: string) => twoConnPlanStore.get(id) ?? null),
      approvePlan: vi.fn(async (id: string, expectedHash: string) => {
        const row = twoConnPlanStore.get(id);
        if (!row || row.plan_hash !== expectedHash || row.status !== 'pending') return false;
        row.status = 'approved';
        row.decided_at = new Date();
        row.revision = String(Number(row.revision) + 1);
        return true;
      }),
      updatePlanStatus: vi.fn(async (id: string, status: string) => {
        const row = twoConnPlanStore.get(id);
        if (row) row.status = status;
      }),
    };
    const twoConnStepRepo: any = {
      createStep: vi.fn(async (data: any) => {
        const id = randomUUID();
        const row = {
          id,
          plan_id: data.planId,
          step_id: data.stepId,
          tool: data.tool,
          args_json: data.argsJson ?? {},
          status: 'pending',
          output_json: null,
          error_json: null,
        };
        twoConnStepStore.set(id, row);
        return row;
      }),
      updateStepStatus: vi.fn(async (id: string, status: string, outputJson?: any, errorJson?: any) => {
        const row = twoConnStepStore.get(id);
        if (row) {
          row.status = status;
          if (outputJson !== undefined) row.output_json = outputJson;
          if (errorJson !== undefined) row.error_json = errorJson;
        }
        return row;
      }),
      listSteps: vi.fn(async (planId: string) =>
        [...twoConnStepStore.values()].filter((s) => s.plan_id === planId),
      ),
    };
    const twoConnEvents: Array<{ event: string; payload: any }> = [];
    const validTwoConnPlanner = new AIPlanner({
      provider: {
        name: 'scripted-2conn-valid',
        async generatePlan() {
          return JSON.stringify({
            kind: 'plan',
            thinking: 'Lookup contact via MCP then start 202 OpenAPI job',
            summary: 'Lookup contact then start export job',
            warnings: [],
            steps: [
              { id: 'step_1', tool: lookupMcpTool.fullToolName, description: 'Lookup contact', args: { email: 'alice@example.com' }, dependsOn: [] },
              { id: 'step_2', tool: jobTool.fullToolName, description: 'Start job', args: { jobKind: 'export' }, dependsOn: ['step_1'] },
            ],
          });
        },
      },
      toolCatalog: [slackSendTool, ...catalogResolved.tools],
      requireGroundedResources: false,
      nativePluginIds: new Set(['slack']),
      isExternalReadAllowed: () => true,
    });
    const persistedMessages: any[] = [];
    const twoConnMsgRepo: any = {
      createMessage: vi.fn(async (conversationId: string, role: string, content: string, metadata: any) => {
        const msg = { id: randomUUID(), conv_id: conversationId, role, content, metadata };
        persistedMessages.push(msg);
        return msg;
      }),
      listMessages: vi.fn(async () => []),
    };
    const twoConnPool: any = {
      query: vi.fn(async (sql: string, params?: any[]) => {
        if (sql.includes("metadata->>'planId'")) {
          const planIdParam = params?.[1];
          const found = [...persistedMessages]
            .reverse()
            .find((m) => m.role === 'assistant' && m.metadata?.type === 'plan' && m.metadata?.planId === planIdParam);
          return { rows: found ? [{ provenance: found.metadata.provenance }] : [] };
        }
        return { rows: [] };
      }),
    };
    const validChatService = new ChatService({
      pluginRegistry: registry,
      nativePluginIds: new Set(['slack']),
      isExternalReadAllowed: () => true,
      workspaceRepo,
      convRepo,
      msgRepo: twoConnMsgRepo,
      planRepo: twoConnPlanRepo,
      planner: validTwoConnPlanner as any,
      eventEmitter: { emit: (event, payload) => twoConnEvents.push({ event, payload }) },
    });
    await validChatService.handleUserMessage({
      conversationId: convId,
      userId: ownerId,
      content: `Check alice@example.com on acme-mcp then trigger ${jobTool.fullToolName}`,
    });
    await vi.waitFor(() => {
      expect(twoConnEvents.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 5000, interval: 10 });
    const preview1 = twoConnEvents.find((e) => e.event === 'plan_preview')!.payload;
    expect(Object.keys(preview1.plan.connections.bindings).sort()).toEqual([
      `ext:${mcpId}`,
      `ext:${oaId}`,
    ].sort());

    const execService2Conn = new ExecutionService({
      runtimeMode: 'live',
      pluginRegistry: registry,
      nativePluginIds: new Set(['slack']),
      isExternalReadAllowed: () => true,
      planRepo: twoConnPlanRepo,
      stepRepo: twoConnStepRepo,
      convRepo,
      workspaceRepo,
      pool: twoConnPool,
      enforceReportGrounding: false,
      adapterFactory: { getAdapterForService: async () => ({ execute: async () => ({}) }) } as any,
    });

    // Drift after approval -> 409 before ANY HTTP dispatch
    const mcpCallsBeforeDrift = mcpServer.readCalls;
    const oaCallsBeforeDrift = openApiServer.stats.writeCalls;
    const ownerActor2: ConnectorActor = { userId: ownerId, workspaceMode: 'personal', workspaceId: null };
    const disabledStep = await repo.setToolStatus(ownerActor2, mcpId, lookupMcpTool.toolKey, 'disabled');
    const driftRes = await execService2Conn.approveAndStart(preview1.planId, ownerId, { planHash: preview1.planHash });
    expect(driftRes.success).toBe(false);
    expect(driftRes.status).toBe(409);
    expect(mcpServer.readCalls).toBe(mcpCallsBeforeDrift);
    expect(openApiServer.stats.writeCalls).toBe(oaCallsBeforeDrift);

    // Re-enable, re-plan & execute cleanly across BOTH MCP + OpenAPI loopback servers
    await repo.approveToolPolicy(ownerActor2, mcpId, lookupMcpTool.toolKey, {
      expectedDefinitionHash: lookupMcpTool.definitionHash,
      expectedPolicyVersion: disabledStep.policyVersion,
      sideEffect: 'read',
      riskLevel: 'low',
      paramAllowlists: { email: { prefixes: ['alice@'] } },
    });
    twoConnEvents.length = 0;
    await validChatService.handleUserMessage({
      conversationId: convId,
      userId: ownerId,
      content: `Check alice@example.com on acme-mcp then trigger ${jobTool.fullToolName}`,
    });
    await vi.waitFor(() => {
      expect(twoConnEvents.some((e) => e.event === 'plan_preview')).toBe(true);
    }, { timeout: 5000, interval: 10 });
    const preview2 = twoConnEvents.find((e) => e.event === 'plan_preview')!.payload;
    const execStart = await execService2Conn.approveAndStart(preview2.planId, ownerId, { planHash: preview2.planHash });
    expect(execStart.success).toBe(true);
    await vi.waitFor(() => {
      const p = twoConnPlanStore.get(preview2.planId);
      expect(['completed', 'reconciliation_required', 'unknown', 'partial']).toContain(p?.status);
    }, { timeout: 5000, interval: 20 });
    expect(mcpServer.readCalls).toBe(mcpCallsBeforeDrift + 1);
    expect(openApiServer.stats.writeCalls).toBe(oaCallsBeforeDrift + 1);

    // Rate limit 30/31 on OpenAPI dispatch using a dedicated host rate limiter -> 30 pass, 31st returns 429 RATE_LIMIT with 0 extra server hits
    const rateLimitHost = new ExternalConnectorHost({
      connectorRepo: repo,
      vault,
      isEnabled: () => true,
      httpClient,
      sessionManager,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const rlRuntime = await rateLimitHost.resolveRuntime({ userId: ownerId, workspaceMode: 'personal', rawWorkspaceMode: 'personal', workspaceId: null });
    const oaAdapter = await rlRuntime!.createAdapter(`ext:${oaId}`, {
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'personal',
      workspaceId: null,
      phase: 'execution',
      binding: rlRuntime!.bindings[`ext:${oaId}`],
    });
    const serverCallsBefore30 = openApiServer.stats.writeCalls;
    for (let i = 0; i < 30; i++) {
      const oaRes = await oaAdapter.execute(jobTool.fullToolName, { jobKind: 'export' }, { signal: AbortSignal.timeout(2000) });
      expect(oaRes).toMatchObject({ statusCode: 202, deliveryState: 'accepted_async' });
    }
    expect(openApiServer.stats.writeCalls - serverCallsBefore30).toBe(30);
    await expect(
      oaAdapter.execute(jobTool.fullToolName, { jobKind: 'export' }, { signal: AbortSignal.timeout(2000) }),
    ).rejects.toMatchObject({ category: 'RATE_LIMIT', code: 'RATE_LIMIT', statusCode: 429, details: { requestSent: false } });
    expect(openApiServer.stats.writeCalls - serverCallsBefore30).toBe(30);

    // Rate limit 10/11 on mutating PATCH /:id route (isolated router instance so prior POSTs do not pre-consume its 10-request budget)
    const limitedApp = createApp({
      jwtSecret: JWT_SECRET,
      workspaceRepo,
      pluginRegistry: registry,
      externalConnectors: {
        enabled: true,
        repo,
        vault,
        httpClient,
        sessionManager,
        addressPolicy: SANDBOX_LOOPBACK_POLICY,
      },
    });
    for (let i = 0; i < 10; i++) {
      const patchRes = await request(limitedApp)
        .patch(`/api/external-connectors/${mcpId}`)
        .set('Authorization', `Bearer ${token}`)
        .set('X-Workspace-Id', 'personal')
        .send({ displayName: `Acme ${i}` });
      expect(patchRes.status).toBe(200);
    }
    const patch11 = await request(limitedApp)
      .patch(`/api/external-connectors/${mcpId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', 'personal')
      .send({ displayName: 'Acme 11' });
    expect(patch11.status).toBe(429);
    expect(patch11.body.code).toBe('TOO_MANY_REQUESTS');
    expect(patch11.headers['retry-after']).toBeDefined();
  });

  it('exposes safe OpenAPI toolTransports (method + pathTemplate) on GenericConnectionBinding.metadata (P3-02a)', async () => {
    const ownerId = randomUUID();
    const userObj = { id: ownerId, email: 'openapi-meta@example.test', name: 'OpenAPI Owner', role: 'member' as const };
    const { repo, vault } = createInMemoryConnectorHarness({ users: { [ownerId]: userObj } });

    const openApiServer = await startFakeOpenApiServer({});
    cleanups.push(() => openApiServer.close());
    const httpClient = new SafeHttpClient({ policy: SANDBOX_LOOPBACK_POLICY });
    cleanups.push(() => httpClient.close());
    const sessionManager = new McpSessionManager();
    cleanups.push(() => sessionManager.closeAll());

    const host = new ExternalConnectorHost({
      connectorRepo: repo,
      vault,
      isEnabled: () => true,
      httpClient,
      sessionManager,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });

    const actor: ConnectorActor = { userId: ownerId, workspaceMode: 'personal', workspaceId: null };
    const created = await repo.createConnector(actor, {
      slug: 'items-rest',
      displayName: 'Items REST',
      driverType: 'openapi_rest',
      baseUrl: openApiServer.baseUrl.href,
      authType: 'none',
      keywords: ['items'],
    });
    const compiled = compileOpenApi(JSON.stringify(openApiServer.spec), {
      slug: 'items-rest',
      baseUrl: openApiServer.baseUrl,
      addressPolicy: SANDBOX_LOOPBACK_POLICY,
    });
    const createItemTool = compiled.tools.find(
      (t) => t.transportSpec.method === 'POST' && t.transportSpec.pathTemplate === '/items',
    )!;
    expect(createItemTool).toBeDefined();

    const syncRes = await repo.syncDiscoveredTools(actor, created.id, [
      {
        toolKey: createItemTool.toolKey,
        title: createItemTool.title,
        description: createItemTool.description,
        inputSchema: createItemTool.definition.inputSchema,
        outputSchema: createItemTool.definition.outputSchema,
        transportSpec: {
          ...createItemTool.transportSpec,
          method: 'post',
          pathTemplate: '/items?secret=leak#frag',
        },
        httpMethod: 'POST',
      },
      {
        toolKey: 'unsafe_path_op',
        title: 'Unsafe path',
        description: 'Invalid path without leading slash',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: {} },
        transportSpec: {
          driverType: 'openapi_rest',
          method: 'BAD METHOD',
          pathTemplate: 'relative/no-slash\nX-Inject: 1',
        },
        httpMethod: 'GET',
      },
    ]);

    let latestPolicyVersion = syncRes.policyVersion;
    for (const toolKey of [createItemTool.toolKey, 'unsafe_path_op']) {
      const toolRow = syncRes.tools.find((t: any) => t.toolKey === toolKey)!;
      const approved = await repo.approveToolPolicy(actor, created.id, toolKey, {
        expectedDefinitionHash: toolRow.definitionHash,
        expectedPolicyVersion: latestPolicyVersion,
        sideEffect: 'write',
        riskLevel: 'medium',
      });
      latestPolicyVersion = approved.policyVersion;
    }

    const runtime = await host.resolveRuntime({
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'personal',
      workspaceId: null,
    });
    expect(runtime).not.toBeNull();

    const metadata = runtime!.bindings[`ext:${created.id}`]?.metadata as Record<string, unknown>;
    const toolTransports = metadata?.toolTransports as Record<string, { method?: string; pathTemplate?: string }> | undefined;
    expect(toolTransports).toBeDefined();
    expect(toolTransports![createItemTool.definition.name]).toEqual({
      method: 'POST',
      pathTemplate: '/items',
    });
    expect(toolTransports![`ext.items-rest.unsafe_path_op`]).toBeUndefined();

    // Non-OpenAPI mcp_http connector does not attach OpenAPI toolTransports
    const mcpServer = await startFakeMcpServer({});
    cleanups.push(() => mcpServer.close());
    const mcpCreated = await repo.createConnector(actor, {
      slug: 'mcp-no-transports',
      displayName: 'MCP No Transports',
      driverType: 'mcp_http',
      endpointUrl: mcpServer.url('/mcp').href,
      authType: 'none',
    });
    const mcpSync = await repo.syncDiscoveredTools(actor, mcpCreated.id, [
      {
        toolKey: 'ping_tool',
        title: 'Ping',
        description: 'Ping MCP',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: {} },
        transportSpec: { driverType: 'mcp_http', mcpToolName: 'ping', method: 'POST', pathTemplate: '/ignored' },
      },
    ]);
    await repo.approveToolPolicy(actor, mcpCreated.id, 'ping_tool', {
      expectedDefinitionHash: mcpSync.tools[0].definitionHash,
      expectedPolicyVersion: mcpSync.policyVersion,
      sideEffect: 'read',
      riskLevel: 'low',
    });
    const runtimeWithMcp = await host.resolveRuntime({
      userId: ownerId,
      workspaceMode: 'personal',
      rawWorkspaceMode: 'personal',
      workspaceId: null,
    });
    expect(runtimeWithMcp!.bindings[`ext:${mcpCreated.id}`]?.metadata?.toolTransports).toBeUndefined();
  });
});
