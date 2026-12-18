import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { apiClient } from '../../src/services/api-client';
import { authStorage } from '../../src/services/auth-storage';
import { ExternalConnectors, mapExternalError } from '../../src/pages/Settings/ExternalConnectors';
import { SettingsPage } from '../../src/pages/Settings/SettingsPage';
import type {
  ConnectorSummary,
  ExternalConnectorAuditLogDto,
  ExternalConnectorToolDto,
  ExternalCredentialMetadataDto,
  User,
} from '../../src/types';

function makeConnector(overrides: Partial<ConnectorSummary> = {}): ConnectorSummary {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    ownerType: 'personal',
    workspaceId: null,
    ownerUserId: 'user-1',
    slug: 'crm-mcp',
    displayName: 'Northwind MCP',
    description: 'Customer records over MCP',
    driverType: 'mcp_http',
    status: 'active',
    endpointUrl: 'https://mcp.northwind.example/stream',
    baseUrl: null,
    endpointOrigin: 'https://mcp.northwind.example',
    authType: 'bearer',
    authOwnership: 'shared',
    authConfig: { headerName: 'Authorization', prefix: 'Bearer' },
    authConfigHash: 'a'.repeat(64),
    authConfigVersion: 1,
    keywords: ['crm', 'contacts'],
    specSha256: null,
    policyVersion: 1,
    lastSyncedAt: '2026-12-18T05:00:00.000Z',
    syncEpoch: '2026-12-18T05:00:00.000Z',
    lastError: null,
    createdAt: '2026-12-18T04:00:00.000Z',
    updatedAt: '2026-12-18T05:00:00.000Z',
    authSummary: {
      authType: 'bearer',
      authConfig: { headerName: 'Authorization', prefix: 'Bearer' },
      oauthEnabled: false,
      targetUrl: 'https://mcp.northwind.example/stream',
    },
    ...overrides,
  };
}

function makeTool(overrides: Partial<ExternalConnectorToolDto> = {}): ExternalConnectorToolDto {
  return {
    id: 'tool-1',
    connectorId: '11111111-1111-4111-8111-111111111111',
    toolKey: 'list_accounts',
    fullToolName: 'ext.crm-mcp.list_accounts',
    title: 'List accounts',
    description: 'Fetch accounts from Northwind',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { contentText: { type: 'string' }, isError: { const: false } } },
    transportSpec: { mcpToolName: 'list_accounts', protocolVersion: '2025-06-18' },
    serverHints: {},
    definitionHash: 'b'.repeat(64),
    approvedDefinitionHash: null,
    approvedBy: null,
    approvedAt: null,
    policyStatus: 'pending_review',
    discoveryStatus: 'present',
    sideEffect: 'write',
    riskLevel: 'high',
    allowPostRead: false,
    paramAllowlists: {},
    updatedAt: '2026-12-18T05:00:00.000Z',
    ...overrides,
  };
}

function makeCredential(overrides: Partial<ExternalCredentialMetadataDto> = {}): ExternalCredentialMetadataDto {
  return {
    id: 'cred-1',
    connectorId: '11111111-1111-4111-8111-111111111111',
    userId: null,
    credentialKind: 'shared_secret',
    status: 'active',
    identityVersion: 1,
    boundEndpointOrigin: 'https://mcp.northwind.example',
    boundAuthConfigHash: 'a'.repeat(64),
    authConfigVersion: 1,
    tokenExpiresAt: null,
    updatedAt: '2026-12-18T05:00:00.000Z',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('ExternalConnectors API client, 3-step wizard, accessibility & isolation', () => {
  beforeEach(() => {
    localStorage.clear();
    authStorage.setStoredTokens({
      accessToken: 'jwt-ext-test',
      refreshToken: 'refresh-ext-test',
      user: { id: 'user-1', email: 'owner@northwind.example', name: 'Owner', role: 'admin' },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('sends explicit X-Workspace-Id (defaulting personal) and AbortSignal on all 11 external-connector API calls and exposes externalConnectorsEnabled on getRuntime', async () => {
    const calls: Array<{ url: string; method: string; workspaceHeader: string | null; signal?: AbortSignal; body?: any }> = [];
    const controller = new AbortController();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({
        url,
        method: init?.method ?? 'GET',
        workspaceHeader: headers.get('X-Workspace-Id'),
        signal: init?.signal ?? undefined,
        body: parsedBody,
      });
      if (url === '/api/health') {
        return jsonResponse({ status: 'ok', runtimeMode: 'sandbox', externalConnectorsEnabled: true });
      }
      if (url.endsWith('/audit')) return jsonResponse({ auditLogs: [] });
      if (url.endsWith('/sync')) return jsonResponse({ policyVersion: 2, tools: [], rugPulledTools: [], disappearedTools: [], syncEpoch: 'e2' });
      if (url.endsWith('/import')) return jsonResponse({ policyVersion: 2, tools: [], rugPulledTools: [], disappearedTools: [], syncEpoch: 'e2', specSha256: 'c'.repeat(64) });
      if (url.endsWith('/policy')) return jsonResponse({ policyVersion: 3, tool: makeTool({ policyStatus: 'enabled' }) });
      if (url.endsWith('/credential') && init?.method === 'PUT') return jsonResponse({ credential: makeCredential() });
      if (url.endsWith('/credential') && init?.method === 'DELETE') return jsonResponse({ ok: true, revokedCount: 1 });
      if (url === '/api/external-connectors' && init?.method === 'POST') return jsonResponse({ connector: makeConnector() }, 201);
      if (url === '/api/external-connectors/c1' && init?.method === 'PATCH') return jsonResponse({ connector: makeConnector() });
      if (url === '/api/external-connectors/c1' && init?.method === 'DELETE') return jsonResponse({ ok: true, deletedConnectorId: 'c1' });
      if (url === '/api/external-connectors/c1') return jsonResponse({ connector: makeConnector(), tools: [], credentials: [], oauthEnabled: false });
      return jsonResponse({ connectors: [], oauthEnabled: false });
    });
    vi.stubGlobal('fetch', fetchMock);

    const runtime = await apiClient.getRuntime();
    expect(runtime.externalConnectorsEnabled).toBe(true);

    // Note: localStorage has NO explicit workspace ID set (fresh login simulation)
    await apiClient.listExternalConnectors('', controller.signal);
    await apiClient.getExternalConnector('c1', 'ws-org-1', controller.signal);
    await apiClient.createExternalConnector(
      { slug: 'crm-mcp', displayName: 'Northwind MCP', driverType: 'mcp_http', endpointUrl: 'https://mcp.northwind.example/stream', authType: 'none' },
      'personal',
      controller.signal,
    );
    await apiClient.updateExternalConnector('c1', { status: 'paused' }, 'ws-org-1', controller.signal);
    await apiClient.syncExternalConnector('c1', { expectedPolicyVersion: 1 }, 'ws-org-1', controller.signal);
    await apiClient.importExternalConnectorSpec('c1', { specText: '{}', expectedPolicyVersion: 1 }, 'ws-org-1', controller.signal);
    await apiClient.updateExternalToolPolicy(
      'c1',
      'list_accounts',
      { policyStatus: 'enabled', expectedDefinitionHash: 'b'.repeat(64), expectedPolicyVersion: 1, sideEffect: 'read', riskLevel: 'low' },
      'ws-org-1',
      controller.signal,
    );
    await apiClient.saveExternalConnectorCredential(
      'c1',
      { credentialKind: 'member_grant', secretPayload: { accessToken: 'tok-1' } },
      'ws-org-1',
      controller.signal,
    );
    await apiClient.deleteExternalConnectorCredential('c1', { credentialKind: 'member_grant' }, 'ws-org-1', controller.signal);
    await apiClient.listExternalConnectorAudit('c1', 'ws-org-1', controller.signal);
    await apiClient.deleteExternalConnector('c1', 'ws-org-1', controller.signal);

    const extCalls = calls.filter((c) => c.url.startsWith('/api/external-connectors'));
    expect(extCalls).toHaveLength(11);
    expect(extCalls[0].workspaceHeader).toBe('personal');
    for (const call of extCalls.slice(1)) {
      expect(call.workspaceHeader).toBe(call.method === 'POST' && call.url === '/api/external-connectors' ? 'personal' : 'ws-org-1');
      expect(call.signal).toBe(controller.signal);
    }
  });

  it('runs the 3-step MCP wizard: create + credential save + sync + readOnlyHint warning + approve policy + Step 3 activation', async () => {
    const connector = makeConnector();
    const readHintTool = makeTool({
      toolKey: 'search_records',
      fullToolName: 'ext.crm-mcp.search_records',
      title: 'Search records',
      serverHints: { readOnlyHint: true },
      sideEffect: 'write',
      riskLevel: 'high',
      policyStatus: 'pending_review',
    });
    const enabledTool = makeTool({
      ...readHintTool,
      policyStatus: 'enabled',
      sideEffect: 'read',
      riskLevel: 'low',
      approvedDefinitionHash: readHintTool.definitionHash,
    });
    const cred = makeCredential();
    const auditLogs: ExternalConnectorAuditLogDto[] = [
      { id: 'aud-1', connectorId: connector.id, actorUserId: 'user-1', action: 'created', details: { slug: 'crm-mcp' }, createdAt: '2026-12-18T05:00:00.000Z' },
    ];

    let connectorsList: ConnectorSummary[] = [];
    let currentConnector = { ...connector };
    let currentTools: ExternalConnectorToolDto[] = [];
    let currentCreds: ExternalCredentialMetadataDto[] = [];

    const listSpy = vi.spyOn(apiClient, 'listExternalConnectors').mockImplementation(async () => ({
      connectors: connectorsList,
      oauthEnabled: false,
    }));
    const getSpy = vi.spyOn(apiClient, 'getExternalConnector').mockImplementation(async () => ({
      connector: currentConnector,
      tools: currentTools,
      credentials: currentCreds,
      oauthEnabled: false,
    }));
    const auditSpy = vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs });
    const createSpy = vi.spyOn(apiClient, 'createExternalConnector').mockImplementation(async () => {
      connectorsList = [currentConnector];
      return { connector: currentConnector };
    });
    const saveCredSpy = vi.spyOn(apiClient, 'saveExternalConnectorCredential').mockImplementation(async () => {
      currentCreds = [cred];
      return { credential: cred };
    });
    const syncSpy = vi.spyOn(apiClient, 'syncExternalConnector').mockImplementation(async () => {
      currentTools = [readHintTool];
      currentConnector = { ...currentConnector, policyVersion: 1, syncEpoch: 'epoch-2' };
      return {
        policyVersion: 1,
        tools: currentTools,
        rugPulledTools: [],
        disappearedTools: [],
        syncEpoch: 'epoch-2',
      };
    });
    const policySpy = vi.spyOn(apiClient, 'updateExternalToolPolicy').mockImplementation(async () => {
      currentTools = [enabledTool];
      currentConnector = { ...currentConnector, policyVersion: 2 };
      return { policyVersion: 2, tool: enabledTool };
    });
    const updateSpy = vi.spyOn(apiClient, 'updateExternalConnector').mockImplementation(async (_id, patch) => {
      currentConnector = { ...currentConnector, ...patch };
      connectorsList = [currentConnector];
      return { connector: currentConnector };
    });

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    await waitFor(() => expect(listSpy).toHaveBeenCalledWith('personal', expect.any(AbortSignal)));

    // Open 3-step Wizard dialog (native <dialog> without manual role/aria-modal)
    fireEvent.click(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.tagName).toBe('DIALOG');
    expect(dialog).not.toHaveAttribute('role');
    expect(dialog).not.toHaveAttribute('aria-modal');

    // Step 1: OAuth2 PKCE is disabled/not selectable
    expect(within(dialog).getByText(/OAuth 2\.0.*Giai đoạn 4/i)).toBeInTheDocument();

    fireEvent.change(within(dialog).getByLabelText(/Mã định danh \(slug\)/i), { target: { value: 'crm-mcp' } });
    fireEvent.change(within(dialog).getByLabelText(/Tên hiển thị/i), { target: { value: 'Northwind MCP' } });
    fireEvent.change(within(dialog).getByLabelText(/Loại kết nối/i), { target: { value: 'mcp_http' } });
    fireEvent.change(within(dialog).getByLabelText(/Endpoint URL/i), { target: { value: 'https://mcp.northwind.example/stream' } });
    fireEvent.change(within(dialog).getByLabelText(/Kiểu xác thực/i), { target: { value: 'bearer' } });
    fireEvent.change(within(dialog).getByLabelText(/Từ khoá định tuyến/i), { target: { value: 'crm, contacts' } });
    fireEvent.change(within(dialog).getByLabelText(/Bearer Token/i), { target: { value: 'secret-token-123' } });

    fireEvent.click(within(dialog).getByRole('button', { name: /Lưu & Tiếp tục/i }));

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(saveCredSpy).toHaveBeenCalledWith(
        connector.id,
        expect.objectContaining({
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'secret-token-123' },
          expectedAuthConfigHash: connector.authConfigHash,
          expectedAuthConfigVersion: connector.authConfigVersion,
          expectedEndpointOrigin: connector.endpointOrigin,
        }),
        'personal',
        expect.any(AbortSignal),
      ),
    );

    // Step 2: Sync MCP tools and verify readOnlyHint warning + fail-closed default write/high
    const syncBtn = await within(dialog).findByRole('button', { name: /Đồng bộ công cụ MCP/i });
    fireEvent.click(syncBtn);
    await waitFor(() => expect(syncSpy).toHaveBeenCalledTimes(1));

    const tableRegion = await within(dialog).findByRole('region', { name: /Danh sách công cụ/i });
    expect(tableRegion).toHaveAttribute('tabindex', '0');
    expect(within(tableRegion).getByRole('table')).toBeInTheDocument();
    expect(within(tableRegion).getByText(/readOnlyHint/i)).toBeInTheDocument();

    const sideEffectSelect = within(tableRegion).getByLabelText(/Loại tác động.*search_records/i) as HTMLSelectElement;
    const riskSelect = within(tableRegion).getByLabelText(/Mức rủi ro.*search_records/i) as HTMLSelectElement;
    expect(sideEffectSelect.value).toBe('write');
    expect(riskSelect.value).toBe('high');

    fireEvent.change(sideEffectSelect, { target: { value: 'read' } });
    fireEvent.change(riskSelect, { target: { value: 'low' } });
    fireEvent.click(within(tableRegion).getByRole('button', { name: /Duyệt & Bật/i }));

    await waitFor(() =>
      expect(policySpy).toHaveBeenCalledWith(
        connector.id,
        'search_records',
        expect.objectContaining({
          policyStatus: 'enabled',
          expectedDefinitionHash: readHintTool.definitionHash,
          expectedPolicyVersion: 1,
          sideEffect: 'read',
          riskLevel: 'low',
        }),
        'personal',
        expect.any(AbortSignal),
      ),
    );

    // Step 3: Activate / pause toggle and finish
    fireEvent.click(within(dialog).getByRole('button', { name: /Tiếp tục sang Bước 3/i }));
    expect(await within(dialog).findByText(/1 công cụ đang bật/i)).toBeInTheDocument();

    const pauseBtn = within(dialog).getByRole('button', { name: /Tạm dừng/i });
    fireEvent.click(pauseBtn);
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith(connector.id, { status: 'paused' }, 'personal', expect.any(AbortSignal)),
    );

    fireEvent.click(within(dialog).getByRole('button', { name: /Hoàn tất/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(getSpy).toHaveBeenCalled());
    expect(auditSpy).toHaveBeenCalled();
  });

  it('handles OpenAPI import, blocks PUT/PATCH/DELETE read downgrade, and submits allowPostRead + paramAllowlists', async () => {
    const oaConnector = makeConnector({
      id: '22222222-2222-4222-8222-222222222222',
      slug: 'orders-api',
      displayName: 'Orders REST API',
      driverType: 'openapi_rest',
      endpointUrl: null,
      baseUrl: 'https://api.northwind.example/v1',
      endpointOrigin: 'https://api.northwind.example',
      authType: 'api_key',
      authConfig: { in: 'header', headerName: 'X-API-Key' },
    });
    const postSearchTool = makeTool({
      id: 't-post',
      connectorId: oaConnector.id,
      toolKey: 'query_orders',
      fullToolName: 'ext.orders-api.query_orders',
      title: 'Query orders',
      transportSpec: { method: 'POST', path: '/orders/query' },
      sideEffect: 'write',
      riskLevel: 'medium',
      policyStatus: 'pending_review',
    });
    const deleteTool = makeTool({
      id: 't-del',
      connectorId: oaConnector.id,
      toolKey: 'delete_order',
      fullToolName: 'ext.orders-api.delete_order',
      title: 'Delete order',
      transportSpec: { method: 'DELETE', path: '/orders/{id}' },
      sideEffect: 'write',
      riskLevel: 'high',
      policyStatus: 'pending_review',
    });

    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({ connectors: [], oauthEnabled: false });
    vi.spyOn(apiClient, 'getExternalConnector').mockResolvedValue({
      connector: oaConnector,
      tools: [postSearchTool, deleteTool],
      credentials: [],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });
    vi.spyOn(apiClient, 'createExternalConnector').mockResolvedValue({ connector: oaConnector });
    vi.spyOn(apiClient, 'saveExternalConnectorCredential').mockResolvedValue({ credential: makeCredential({ connectorId: oaConnector.id }) });
    const importSpy = vi.spyOn(apiClient, 'importExternalConnectorSpec').mockResolvedValue({
      policyVersion: 1,
      tools: [postSearchTool, deleteTool],
      rugPulledTools: [],
      disappearedTools: [],
      syncEpoch: 'oa-epoch-1',
      specSha256: 'd'.repeat(64),
    });
    const policySpy = vi.spyOn(apiClient, 'updateExternalToolPolicy').mockResolvedValue({
      policyVersion: 2,
      tool: { ...postSearchTool, policyStatus: 'enabled', sideEffect: 'read', allowPostRead: true, paramAllowlists: { project_code: { prefixes: ['NW-'] } } },
    });

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i }));
    const dialog = screen.getByRole('dialog');

    fireEvent.change(within(dialog).getByLabelText(/Loại kết nối/i), { target: { value: 'openapi_rest' } });
    fireEvent.change(within(dialog).getByLabelText(/Mã định danh \(slug\)/i), { target: { value: 'orders-api' } });
    fireEvent.change(within(dialog).getByLabelText(/Tên hiển thị/i), { target: { value: 'Orders REST API' } });
    fireEvent.change(within(dialog).getByLabelText(/Base URL/i), { target: { value: 'https://api.northwind.example/v1' } });
    fireEvent.change(within(dialog).getByLabelText(/Kiểu xác thực/i), { target: { value: 'api_key' } });
    fireEvent.change(within(dialog).getByLabelText(/API Key/i), { target: { value: 'oa-secret-key' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Lưu & Tiếp tục/i }));

    const specBox = await within(dialog).findByLabelText(/Đặc tả OpenAPI/i);
    fireEvent.change(specBox, { target: { value: '{"openapi":"3.0.3","paths":{}}' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Nhập đặc tả OpenAPI/i }));

    await waitFor(() =>
      expect(importSpy).toHaveBeenCalledWith(
        oaConnector.id,
        expect.objectContaining({ specText: '{"openapi":"3.0.3","paths":{}}' }),
        'personal',
        expect.any(AbortSignal),
      ),
    );

    // DELETE method cannot be downgraded to read
    const deleteSideEffect = within(dialog).getByLabelText(/Loại tác động.*delete_order/i) as HTMLSelectElement;
    const deleteReadOption = within(deleteSideEffect).getByRole('option', { name: /Đọc/i }) as HTMLOptionElement;
    expect(deleteReadOption.disabled).toBe(true);

    // POST tool switched to read shows explicit allowPostRead checkbox + paramAllowlists JSON editor
    const postSideEffect = within(dialog).getByLabelText(/Loại tác động.*query_orders/i);
    fireEvent.change(postSideEffect, { target: { value: 'read' } });

    const allowPostReadCheckbox = within(dialog).getByLabelText(/Cho phép coi POST là thao tác Đọc/i);
    fireEvent.click(allowPostReadCheckbox);

    const allowlistInput = within(dialog).getByLabelText(/Giới hạn tham số.*query_orders/i);
    fireEvent.change(allowlistInput, { target: { value: '{"project_code":{"prefixes":["NW-"]}}' } });

    const approveButtons = within(dialog).getAllByRole('button', { name: /Duyệt & Bật/i });
    fireEvent.click(approveButtons[0]);

    await waitFor(() =>
      expect(policySpy).toHaveBeenCalledWith(
        oaConnector.id,
        'query_orders',
        expect.objectContaining({
          policyStatus: 'enabled',
          sideEffect: 'read',
          allowPostRead: true,
          paramAllowlists: { project_code: { prefixes: ['NW-'] } },
        }),
        'personal',
        expect.any(AbortSignal),
      ),
    );
  });

  it('enforces accessible form validation (aria-invalid="false" -> "true", aria-describedby, focus-to-first-invalid, polite announcement) and closes on Escape', async () => {
    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({ connectors: [], oauthEnabled: false });

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i }));
    const dialog = screen.getByRole('dialog');

    const slugInput = within(dialog).getByLabelText(/Mã định danh \(slug\)/i);
    const nameInput = within(dialog).getByLabelText(/Tên hiển thị/i);
    const urlInput = within(dialog).getByLabelText(/Endpoint URL/i);

    // Before interaction: aria-invalid="false" and no aria-describedby error link
    expect(slugInput).toHaveAttribute('aria-invalid', 'false');
    expect(nameInput).toHaveAttribute('aria-invalid', 'false');
    expect(urlInput).toHaveAttribute('aria-invalid', 'false');
    expect(slugInput).not.toHaveAttribute('aria-describedby');

    // Submit empty form -> marks invalid, links aria-describedby, focuses first invalid field, updates polite announcer
    fireEvent.click(within(dialog).getByRole('button', { name: /Lưu & Tiếp tục/i }));

    await waitFor(() => expect(slugInput).toHaveAttribute('aria-invalid', 'true'));
    expect(slugInput).toHaveAttribute('aria-describedby');
    expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    expect(urlInput).toHaveAttribute('aria-invalid', 'true');
    expect(slugInput).toHaveFocus();

    const errorId = slugInput.getAttribute('aria-describedby')!;
    const errorEl = document.getElementById(errorId);
    expect(errorEl).toBeTruthy();
    expect(errorEl).toBeVisible();

    const liveRegion = document.querySelector('[aria-live="polite"]');
    expect(liveRegion).toBeTruthy();
    expect(liveRegion?.textContent).toMatch(/slug|định danh/i);

    // Fixing slug clears its aria-invalid back to "false"
    fireEvent.change(slugInput, { target: { value: 'valid-slug' } });
    expect(slugInput).toHaveAttribute('aria-invalid', 'false');

    // Escape closes dialog
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('shows needs_reapproval banner, blocks approve on disappeared tools, and renders reconnect_required banner with 1-click reconnect', async () => {
    const connector = makeConnector();
    const reapprovalTool = makeTool({
      toolKey: 'create_ticket',
      fullToolName: 'ext.crm-mcp.create_ticket',
      policyStatus: 'needs_reapproval',
      discoveryStatus: 'present',
      approvedDefinitionHash: 'e'.repeat(64),
    });
    const disappearedTool = makeTool({
      id: 'tool-2',
      toolKey: 'legacy_export',
      fullToolName: 'ext.crm-mcp.legacy_export',
      policyStatus: 'disabled',
      discoveryStatus: 'disappeared',
    });
    const reconnectCred = makeCredential({ status: 'reconnect_required' });
    const activeCred = makeCredential({ status: 'active', identityVersion: 2 });

    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({ connectors: [connector], oauthEnabled: false });
    let creds = [reconnectCred];
    vi.spyOn(apiClient, 'getExternalConnector').mockImplementation(async () => ({
      connector,
      tools: [reapprovalTool, disappearedTool],
      credentials: creds,
      oauthEnabled: false,
    }));
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });
    const saveCredSpy = vi.spyOn(apiClient, 'saveExternalConnectorCredential').mockImplementation(async () => {
      creds = [activeCred];
      return { credential: activeCred };
    });

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);

    // Needs reapproval banner + table badge + reconnect_required banner visible
    expect(await screen.findByText(/Có 1 công cụ thay đổi định nghĩa/i)).toBeInTheDocument();
    expect(await screen.findByText(/Cần duyệt lại \(thay đổi định nghĩa\)/i)).toBeInTheDocument();
    expect(await screen.findByText(/Cần kết nối lại thông tin xác thực/i)).toBeInTheDocument();

    // Disappeared tool approve button is disabled
    const disappearedRow = screen.getByText('legacy_export').closest('tr')!;
    expect(within(disappearedRow).getByText(/Không còn trên máy chủ/i)).toBeInTheDocument();
    expect(within(disappearedRow).getByRole('button', { name: /Duyệt & Bật/i })).toBeDisabled();

    // 1-click reconnect flow from banner
    fireEvent.click(screen.getByRole('button', { name: /Kết nối lại ngay/i }));
    const secretInput = await screen.findByLabelText(/Bearer Token mới/i);
    fireEvent.change(secretInput, { target: { value: 'reconnected-token-99' } });
    fireEvent.click(screen.getByRole('button', { name: /Lưu khoá kết nối lại/i }));

    await waitFor(() =>
      expect(saveCredSpy).toHaveBeenCalledWith(
        connector.id,
        expect.objectContaining({
          credentialKind: 'shared_secret',
          secretPayload: { accessToken: 'reconnected-token-99' },
          expectedAuthConfigHash: connector.authConfigHash,
          expectedAuthConfigVersion: connector.authConfigVersion,
          expectedEndpointOrigin: connector.endpointOrigin,
        }),
        'personal',
        expect.any(AbortSignal),
      ),
    );
  });

  it('aborts in-flight requests and resets stale state immediately when workspaceId changes', async () => {
    let signalWsA: AbortSignal | undefined;
    let resolveWsA!: (v: { connectors: ConnectorSummary[]; oauthEnabled: boolean }) => void;
    const pendingWsA = new Promise<{ connectors: ConnectorSummary[]; oauthEnabled: boolean }>((resolve) => {
      resolveWsA = resolve;
    });

    const connWsA = makeConnector({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', slug: 'ws-a-mcp', displayName: 'Workspace A Connector' });
    const connWsB = makeConnector({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      ownerType: 'organization',
      workspaceId: 'ws-b',
      ownerUserId: null,
      slug: 'ws-b-mcp',
      displayName: 'Workspace B Connector',
    });

    const listSpy = vi.spyOn(apiClient, 'listExternalConnectors').mockImplementation(async (wsId, signal) => {
      if (wsId === 'ws-a') {
        signalWsA = signal;
        return pendingWsA;
      }
      return { connectors: [connWsB], oauthEnabled: false };
    });
    vi.spyOn(apiClient, 'getExternalConnector').mockResolvedValue({
      connector: connWsB,
      tools: [],
      credentials: [],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });

    const { rerender } = render(<ExternalConnectors workspaceId="ws-a" canManageShared={true} />);
    await waitFor(() => expect(listSpy).toHaveBeenCalledWith('ws-a', expect.any(AbortSignal)));
    expect(signalWsA?.aborted).toBe(false);

    rerender(<ExternalConnectors workspaceId="ws-b" canManageShared={true} />);
    expect(signalWsA?.aborted).toBe(true);
    const list = await screen.findByRole('list', { name: /Danh sách kết nối mở rộng/i });
    expect(within(list).getByText('Workspace B Connector')).toBeInTheDocument();

    // Late resolution from ws-a must be ignored
    await act(async () => {
      resolveWsA({ connectors: [connWsA], oauthEnabled: false });
      await pendingWsA;
    });
    expect(screen.queryByText('Workspace A Connector')).not.toBeInTheDocument();
    expect(within(list).getByText('Workspace B Connector')).toBeInTheDocument();
  });

  it('renders graceful disabled notice on 503 EXTERNAL_CONNECTORS_DISABLED and lets Org Member manage member_grant without fetching audit logs', async () => {
    const disabledErr = Object.assign(new Error('EXTERNAL_CONNECTORS_DISABLED'), {
      status: 503,
      code: 'EXTERNAL_CONNECTORS_DISABLED',
      data: { code: 'EXTERNAL_CONNECTORS_DISABLED' },
    });
    const listSpy = vi.spyOn(apiClient, 'listExternalConnectors').mockRejectedValueOnce(disabledErr);

    const { rerender } = render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    expect(await screen.findByText(/hiện đang tắt trên máy chủ/i)).toBeInTheDocument();
    expect(screen.queryByText(/Không thể kết nối máy chủ/i)).not.toBeInTheDocument();

    // Switch to org workspace as regular Org Member (canManageShared={false})
    const orgConn = makeConnector({
      id: '33333333-3333-4333-8333-333333333333',
      ownerType: 'organization',
      workspaceId: 'ws-org-member',
      ownerUserId: null,
      authOwnership: 'per_member',
      authType: 'bearer',
      displayName: 'Team CRM Connector',
    });
    listSpy.mockResolvedValueOnce({ connectors: [orgConn], oauthEnabled: false });
    let currentCreds: ExternalCredentialMetadataDto[] = [];
    vi.spyOn(apiClient, 'getExternalConnector').mockImplementation(async () => ({
      connector: orgConn,
      tools: [makeTool({ connectorId: orgConn.id, policyStatus: 'enabled', sideEffect: 'read', riskLevel: 'low' })],
      credentials: currentCreds,
      oauthEnabled: false,
    }));
    const auditSpy = vi.spyOn(apiClient, 'listExternalConnectorAudit');
    const saveCredSpy = vi.spyOn(apiClient, 'saveExternalConnectorCredential').mockImplementation(async () => {
      const saved = makeCredential({ connectorId: orgConn.id, credentialKind: 'member_grant', userId: 'user-member' });
      currentCreds = [saved];
      return { credential: saved };
    });
    const deleteCredSpy = vi.spyOn(apiClient, 'deleteExternalConnectorCredential').mockImplementation(async () => {
      currentCreds = [];
      return { ok: true, revokedCount: 1 };
    });

    rerender(<ExternalConnectors workspaceId="ws-org-member" canManageShared={false} />);
    const detail = await screen.findByTestId('external-connector-detail');
    expect(within(detail).getByText('Team CRM Connector')).toBeInTheDocument();
    expect(auditSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Thêm kết nối mở rộng/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Xoá kết nối/i })).not.toBeInTheDocument();

    const memberTokenInput = await within(detail).findByLabelText(/Khoá cá nhân/i);
    fireEvent.change(memberTokenInput, { target: { value: 'member-personal-tok' } });
    fireEvent.click(within(detail).getByRole('button', { name: /Lưu khoá cá nhân/i }));

    await waitFor(() =>
      expect(saveCredSpy).toHaveBeenCalledWith(
        orgConn.id,
        expect.objectContaining({
          credentialKind: 'member_grant',
          secretPayload: { accessToken: 'member-personal-tok' },
        }),
        'ws-org-member',
        expect.any(AbortSignal),
      ),
    );

    const disconnectBtn = await within(detail).findByRole('button', { name: /Ngắt kết nối khoá/i });
    fireEvent.click(disconnectBtn);
    await waitFor(() =>
      expect(deleteCredSpy).toHaveBeenCalledWith(
        orgConn.id,
        { credentialKind: 'member_grant' },
        'ws-org-member',
        expect.any(AbortSignal),
      ),
    );
  });

  it('opens delete confirmation dialog naming the connector, focuses safe Cancel button, and deletes on confirm', async () => {
    const connector = makeConnector({ displayName: 'Northwind Billing MCP' });
    let deleted = false;
    vi.spyOn(apiClient, 'listExternalConnectors').mockImplementation(async () => ({
      connectors: deleted ? [] : [connector],
      oauthEnabled: false,
    }));
    vi.spyOn(apiClient, 'getExternalConnector').mockResolvedValue({
      connector,
      tools: [],
      credentials: [],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });
    const deleteSpy = vi.spyOn(apiClient, 'deleteExternalConnector').mockImplementation(async () => {
      deleted = true;
      return { ok: true, deletedConnectorId: connector.id };
    });

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    const detail = await screen.findByTestId('external-connector-detail');
    expect(within(detail).getByText('Northwind Billing MCP')).toBeInTheDocument();

    fireEvent.click(within(detail).getByRole('button', { name: /Xoá kết nối/i }));
    const confirmDialog = screen.getByRole('dialog');
    expect(within(confirmDialog).getByRole('heading', { name: /Northwind Billing MCP/i })).toBeInTheDocument();

    const cancelBtn = within(confirmDialog).getByRole('button', { name: /Giữ lại|Hủy/i });
    expect(cancelBtn).toHaveFocus();

    fireEvent.click(within(confirmDialog).getByRole('button', { name: /Xác nhận xoá/i }));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith(connector.id, 'personal', expect.any(AbortSignal)));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('mounts ExternalConnectors inside SettingsPage after Shared Services', async () => {
    const adminUser: User = { id: 'u1', email: 'admin@northwind.example', name: 'Admin', role: 'admin' };
    vi.spyOn(apiClient, 'getServices').mockResolvedValue({
      services: [
        {
          id: 'acme-service',
          name: 'Acme Tool',
          description: 'Sample service',
          connected: false,
          configured: false,
          connectionStatus: 'unconfigured',
          scopeLabel: 'tài nguyên',
        },
      ],
      canConfigure: true,
    });
    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({ connectors: [makeConnector()], oauthEnabled: false });
    vi.spyOn(apiClient, 'getExternalConnector').mockResolvedValue({
      connector: makeConnector(),
      tools: [],
      credentials: [],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ status: 'not_connected', boards: [], repos: [], chats: [], connections: [], sites: [], workspaces: [] })),
    );

    render(<SettingsPage user={adminUser} navigate={vi.fn()} onLogout={vi.fn()} />);
    const sharedHeading = await screen.findByRole('heading', { name: /Khoá dịch vụ/i });
    const extSection = await screen.findByTestId('external-connectors-section');
    expect(within(extSection).getByRole('heading', { name: /Kết nối mở rộng/i })).toBeInTheDocument();
    const detail = await within(extSection).findByTestId('external-connector-detail');
    expect(within(detail).getByText('Northwind MCP')).toBeInTheDocument();
    expect(
      Boolean(sharedHeading.compareDocumentPosition(extSection) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  it('renders the single polite live region inside <dialog> while wizard is open so modal inertness does not suppress announcements', async () => {
    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({ connectors: [], oauthEnabled: false });

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i })).toBeInTheDocument());

    const liveBefore = document.querySelectorAll('[aria-live="polite"]');
    expect(liveBefore).toHaveLength(1);
    expect(screen.getByTestId('external-connectors-section').contains(liveBefore[0])).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i }));
    const dialog = screen.getByRole('dialog');

    fireEvent.click(within(dialog).getByRole('button', { name: /Lưu & Tiếp tục/i }));

    await waitFor(() => {
      const liveWhileOpen = document.querySelectorAll('[aria-live="polite"]');
      expect(liveWhileOpen).toHaveLength(1);
      expect(dialog.contains(liveWhileOpen[0])).toBe(true);
      expect(liveWhileOpen[0]?.textContent).toMatch(/slug|định danh/i);
    });

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(document.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
  });

  it('recovers from partial Step 1 failure (createExternalConnector succeeds, saveExternalConnectorCredential fails) without triggering duplicate create on retry', async () => {
    const created = makeConnector({
      id: '44444444-4444-4444-8444-444444444444',
      slug: 'partial-crm',
      displayName: 'Partial CRM',
      authType: 'bearer',
    });
    const cred = makeCredential({ connectorId: created.id });

    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({ connectors: [], oauthEnabled: false });
    vi.spyOn(apiClient, 'getExternalConnector').mockResolvedValue({
      connector: created,
      tools: [],
      credentials: [cred],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });

    const createSpy = vi.spyOn(apiClient, 'createExternalConnector').mockResolvedValue({ connector: created });
    const updateSpy = vi.spyOn(apiClient, 'updateExternalConnector').mockResolvedValue({ connector: created });
    const saveCredSpy = vi
      .spyOn(apiClient, 'saveExternalConnectorCredential')
      .mockRejectedValueOnce(Object.assign(new Error('INVALID_SECRET_PAYLOAD'), { status: 400, code: 'INVALID_SECRET_PAYLOAD' }))
      .mockResolvedValueOnce({ credential: cred });

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i }));
    const dialog = screen.getByRole('dialog');

    fireEvent.change(within(dialog).getByLabelText(/Mã định danh \(slug\)/i), { target: { value: 'partial-crm' } });
    fireEvent.change(within(dialog).getByLabelText(/Tên hiển thị/i), { target: { value: 'Partial CRM' } });
    fireEvent.change(within(dialog).getByLabelText(/Endpoint URL/i), { target: { value: 'https://mcp.northwind.example/stream' } });
    fireEvent.change(within(dialog).getByLabelText(/Kiểu xác thực/i), { target: { value: 'bearer' } });
    fireEvent.change(within(dialog).getByLabelText(/Bearer Token/i), { target: { value: 'bad-secret' } });

    fireEvent.click(within(dialog).getByRole('button', { name: /Lưu & Tiếp tục/i }));

    await waitFor(() => expect(within(dialog).getByRole('alert')).toBeInTheDocument());
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(saveCredSpy).toHaveBeenCalledTimes(1);
    // Connector already created -> slug field locks into edit mode so retry will not recreate
    expect(within(dialog).getByLabelText(/Mã định danh \(slug\)/i)).toBeDisabled();

    fireEvent.change(within(dialog).getByLabelText(/Bearer Token/i), { target: { value: 'valid-secret-999' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Lưu & Tiếp tục/i }));

    await waitFor(() => expect(saveCredSpy).toHaveBeenCalledTimes(2));
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).not.toHaveBeenCalled();
    expect(saveCredSpy).toHaveBeenLastCalledWith(
      created.id,
      expect.objectContaining({
        credentialKind: 'shared_secret',
        secretPayload: { accessToken: 'valid-secret-999' },
      }),
      'personal',
      expect.any(AbortSignal),
    );
    expect(await within(dialog).findByRole('button', { name: /Đồng bộ công cụ MCP/i })).toBeInTheDocument();
  });

  it('omits unchanged URL and auth fields from PATCH when editing only Step 1 displayName/keywords', async () => {
    const connector = makeConnector({
      id: '55555555-5555-4555-8555-555555555555',
      slug: 'orders-mcp',
      displayName: 'Orders MCP',
      driverType: 'mcp_http',
      endpointUrl: 'https://mcp.northwind.example/stream',
      authType: 'api_key',
      authConfig: { headerName: 'X-Custom-Key' },
      keywords: ['orders'],
    });
    const updated = { ...connector, displayName: 'Orders MCP v2', keywords: ['orders', 'billing'] };

    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({ connectors: [connector], oauthEnabled: false });
    vi.spyOn(apiClient, 'getExternalConnector').mockResolvedValue({
      connector,
      tools: [],
      credentials: [],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });
    const updateSpy = vi.spyOn(apiClient, 'updateExternalConnector').mockResolvedValue({ connector: updated });

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    const detail = await screen.findByTestId('external-connector-detail');

    fireEvent.click(within(detail).getByRole('button', { name: /Chỉnh sửa cấu hình/i }));
    const dialog = screen.getByRole('dialog');

    fireEvent.change(within(dialog).getByLabelText(/Tên hiển thị/i), { target: { value: 'Orders MCP v2' } });
    fireEvent.change(within(dialog).getByLabelText(/Từ khoá định tuyến/i), { target: { value: 'orders, billing' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Lưu & Tiếp tục/i }));

    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    const patchArg = updateSpy.mock.calls[0][1] as Record<string, unknown>;
    expect(patchArg).toEqual({
      displayName: 'Orders MCP v2',
      keywords: ['orders', 'billing'],
    });
    expect('endpointUrl' in patchArg).toBe(false);
    expect('baseUrl' in patchArg).toBe(false);
    expect('authType' in patchArg).toBe(false);
    expect('authOwnership' in patchArg).toBe(false);
    expect('authConfig' in patchArg).toBe(false);
  });

  it('aborts previous loadDetail on same-workspace connector switch, discards late A response, and clears unsaved secret & policy drafts', async () => {
    const connA = makeConnector({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      slug: 'conn-a',
      displayName: 'Connector Alpha',
    });
    const connB = makeConnector({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      slug: 'conn-b',
      displayName: 'Connector Beta',
    });
    const toolA = makeTool({
      id: 'tool-a',
      connectorId: connA.id,
      toolKey: 'get_items',
      fullToolName: 'ext.conn-a.get_items',
      sideEffect: 'write',
      riskLevel: 'high',
      paramAllowlists: {},
    });
    const toolB = makeTool({
      id: 'tool-b',
      connectorId: connB.id,
      toolKey: 'get_items',
      fullToolName: 'ext.conn-b.get_items',
      sideEffect: 'write',
      riskLevel: 'medium',
      paramAllowlists: {},
    });

    let resolveSlowRefreshA!: (v: {
      connector: ConnectorSummary;
      tools: ExternalConnectorToolDto[];
      credentials: ExternalCredentialMetadataDto[];
      oauthEnabled: boolean;
    }) => void;
    const pendingRefreshA = new Promise<{
      connector: ConnectorSummary;
      tools: ExternalConnectorToolDto[];
      credentials: ExternalCredentialMetadataDto[];
      oauthEnabled: boolean;
    }>((resolve) => {
      resolveSlowRefreshA = resolve;
    });

    let aCalls = 0;
    let signalRefreshA: AbortSignal | undefined;
    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({ connectors: [connA, connB], oauthEnabled: false });
    vi.spyOn(apiClient, 'getExternalConnector').mockImplementation(async (connectorId, _ws, signal) => {
      if (connectorId === connA.id) {
        aCalls += 1;
        if (aCalls === 1) {
          return { connector: connA, tools: [toolA], credentials: [], oauthEnabled: false };
        }
        signalRefreshA = signal;
        return pendingRefreshA;
      }
      return { connector: connB, tools: [toolB], credentials: [], oauthEnabled: false };
    });
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    const detail = await screen.findByTestId('external-connector-detail');
    await within(detail).findByText('ext.conn-a.get_items');

    // Type unsaved secret + unsaved policy draft on Connector A
    const secretInputA = within(detail).getByLabelText(/Bearer Token/i) as HTMLInputElement;
    fireEvent.change(secretInputA, { target: { value: 'unsaved-secret-alpha' } });
    const sideSelectA = within(detail).getByLabelText(/Loại tác động.*get_items/i) as HTMLSelectElement;
    fireEvent.change(sideSelectA, { target: { value: 'read' } });
    const allowInputA = within(detail).getByLabelText(/Giới hạn tham số.*get_items/i) as HTMLTextAreaElement;
    fireEvent.change(allowInputA, { target: { value: '{"tenant":{"exact":["alpha"]}}' } });

    // Trigger an in-flight reload for A, then immediately switch to Connector B
    const list = screen.getByRole('list', { name: /Danh sách kết nối mở rộng/i });
    const cardButtons = within(list).getAllByRole('button');
    fireEvent.click(cardButtons[0]); // reload A (stays pending)
    await waitFor(() => expect(signalRefreshA).toBeDefined());
    expect(signalRefreshA?.aborted).toBe(false);

    fireEvent.click(cardButtons[1]); // switch to B
    expect(signalRefreshA?.aborted).toBe(true);

    const detailAfterSwitch = await screen.findByTestId('external-connector-detail');
    expect(within(detailAfterSwitch).getByText('Connector Beta')).toBeInTheDocument();
    await within(detailAfterSwitch).findByText('ext.conn-b.get_items');

    // Secret & policy drafts from A must NOT leak into B
    expect((within(detailAfterSwitch).getByLabelText(/Bearer Token/i) as HTMLInputElement).value).toBe('');
    expect((within(detailAfterSwitch).getByLabelText(/Loại tác động.*get_items/i) as HTMLSelectElement).value).toBe('write');
    expect((within(detailAfterSwitch).getByLabelText(/Giới hạn tham số.*get_items/i) as HTMLTextAreaElement).value).toBe('');

    // Late A response must be ignored
    await act(async () => {
      resolveSlowRefreshA({
        connector: { ...connA, displayName: 'Connector Alpha Stale' },
        tools: [toolA],
        credentials: [],
        oauthEnabled: false,
      });
      await pendingRefreshA;
    });
    expect(within(screen.getByTestId('external-connector-detail')).getByText('Connector Beta')).toBeInTheDocument();
    expect(screen.queryByText('Connector Alpha Stale')).not.toBeInTheDocument();
  });

  it('validates Basic Auth username (non-empty and no ":") in handleSaveCredential across Detail, Reconnect, and Step 3, and in Step 1 even with empty initialSecret', async () => {
    const basicConnector = makeConnector({
      id: '66666666-6666-4666-8666-666666666666',
      slug: 'basic-crm',
      displayName: 'Basic CRM',
      authType: 'basic',
      authOwnership: 'shared',
      authConfig: { headerName: 'Authorization' },
      authSummary: {
        authType: 'basic',
        authConfig: { headerName: 'Authorization' },
        oauthEnabled: false,
        targetUrl: 'https://mcp.northwind.example/stream',
      },
    });
    const reconnectCred = makeCredential({ connectorId: basicConnector.id, status: 'reconnect_required' });
    const activeCred = makeCredential({ connectorId: basicConnector.id, status: 'active', identityVersion: 2 });

    let connectorsList: ConnectorSummary[] = [basicConnector];
    let currentCreds: ExternalCredentialMetadataDto[] = [reconnectCred];

    vi.spyOn(apiClient, 'listExternalConnectors').mockImplementation(async () => ({
      connectors: connectorsList,
      oauthEnabled: false,
    }));
    vi.spyOn(apiClient, 'getExternalConnector').mockImplementation(async () => ({
      connector: basicConnector,
      tools: [],
      credentials: currentCreds,
      oauthEnabled: false,
    }));
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });
    const createSpy = vi.spyOn(apiClient, 'createExternalConnector').mockImplementation(async () => {
      connectorsList = [basicConnector];
      return { connector: basicConnector };
    });
    const saveCredSpy = vi.spyOn(apiClient, 'saveExternalConnectorCredential').mockImplementation(async () => {
      currentCreds = [activeCred];
      return { credential: activeCred };
    });

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    const detail = await screen.findByTestId('external-connector-detail');

    // 1. Detail form blocks empty username & username containing ":"
    const detailUserInput = within(detail).getByLabelText(/Tên đăng nhập Basic Auth/i);
    const detailPassInput = within(detail).getByLabelText(/Mật khẩu Basic Auth/i);
    fireEvent.change(detailPassInput, { target: { value: 'secret-pass' } });
    fireEvent.click(within(detail).getByRole('button', { name: /^Lưu khoá$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Tên đăng nhập Basic Auth là bắt buộc.');
    expect(saveCredSpy).not.toHaveBeenCalled();

    fireEvent.change(detailUserInput, { target: { value: 'user:bad' } });
    fireEvent.click(within(detail).getByRole('button', { name: /^Lưu khoá$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Tên đăng nhập Basic Auth không được chứa dấu hai chấm (:).',
    );
    expect(saveCredSpy).not.toHaveBeenCalled();

    // 2. Reconnect form blocks empty username & username containing ":", allows valid username + password
    fireEvent.click(within(detail).getByRole('button', { name: /Kết nối lại ngay/i }));
    const reconnectUserInput = within(detail).getByLabelText(/Tên đăng nhập Basic Auth mới/i);
    const reconnectPassInput = within(detail).getByLabelText(/Mật khẩu Basic Auth mới/i);
    fireEvent.change(reconnectPassInput, { target: { value: 'reconn-pass' } });
    fireEvent.click(within(detail).getByRole('button', { name: /Lưu khoá kết nối lại/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Tên đăng nhập Basic Auth là bắt buộc.');
    expect(saveCredSpy).not.toHaveBeenCalled();

    fireEvent.change(reconnectUserInput, { target: { value: 'bad:reconn' } });
    fireEvent.click(within(detail).getByRole('button', { name: /Lưu khoá kết nối lại/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Tên đăng nhập Basic Auth không được chứa dấu hai chấm (:).',
    );
    expect(saveCredSpy).not.toHaveBeenCalled();

    fireEvent.change(reconnectUserInput, { target: { value: 'alice.valid' } });
    fireEvent.change(reconnectPassInput, { target: { value: 'pass:allowed-colon' } });
    fireEvent.click(within(detail).getByRole('button', { name: /Lưu khoá kết nối lại/i }));
    await waitFor(() =>
      expect(saveCredSpy).toHaveBeenCalledWith(
        basicConnector.id,
        expect.objectContaining({
          credentialKind: 'shared_secret',
          secretPayload: { username: 'alice.valid', password: 'pass:allowed-colon' },
        }),
        'personal',
        expect.any(AbortSignal),
      ),
    );
    saveCredSpy.mockClear();

    // 3. Step 1 rejects ":" even when initialSecret is empty, and Step 3 blocks empty/":" username
    fireEvent.click(screen.getByRole('button', { name: /\+ Thêm kết nối mở rộng/i }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Mã định danh \(slug\)/i), { target: { value: 'basic-wizard' } });
    fireEvent.change(within(dialog).getByLabelText(/Tên hiển thị/i), { target: { value: 'Basic Wizard' } });
    fireEvent.change(within(dialog).getByLabelText(/Endpoint URL/i), { target: { value: 'https://mcp.northwind.example/stream' } });
    fireEvent.change(within(dialog).getByLabelText(/Kiểu xác thực/i), { target: { value: 'basic' } });
    fireEvent.change(within(dialog).getByLabelText(/Tên đăng nhập Basic Auth/i), { target: { value: 'user:bad' } });
    // Note: initialSecret stays empty
    fireEvent.click(within(dialog).getByRole('button', { name: /Lưu & Tiếp tục/i }));
    expect(
      await within(dialog).findByText('Tên đăng nhập Basic Auth không được chứa dấu hai chấm (:).'),
    ).toBeInTheDocument();
    expect(createSpy).not.toHaveBeenCalled();

    // Clear username (allowed in Step 1 when initialSecret is empty) and advance to Step 3
    fireEvent.change(within(dialog).getByLabelText(/Tên đăng nhập Basic Auth/i), { target: { value: '' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Lưu & Tiếp tục/i }));
    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    const step3Btn = await within(dialog).findByRole('button', { name: /Tiếp tục sang Bước 3/i });
    fireEvent.click(step3Btn);

    const step3UserInput = await within(dialog).findByLabelText(/Tên đăng nhập Basic Auth/i);
    const step3PassInput = within(dialog).getByLabelText(/Mật khẩu Basic Auth/i);
    fireEvent.change(step3PassInput, { target: { value: 'step3-secret' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Lưu khoá$/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Tên đăng nhập Basic Auth là bắt buộc.',
    );
    expect(saveCredSpy).not.toHaveBeenCalled();

    fireEvent.change(step3UserInput, { target: { value: 'step3:bad' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Lưu khoá$/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Tên đăng nhập Basic Auth không được chứa dấu hai chấm (:).',
    );
    expect(saveCredSpy).not.toHaveBeenCalled();

    fireEvent.change(step3UserInput, { target: { value: 'bob.step3' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Lưu khoá$/i }));
    await waitFor(() =>
      expect(saveCredSpy).toHaveBeenCalledWith(
        basicConnector.id,
        expect.objectContaining({
          credentialKind: 'shared_secret',
          secretPayload: { username: 'bob.step3', password: 'step3-secret' },
        }),
        'personal',
        expect.any(AbortSignal),
      ),
    );
  });

  it('localizes all 25 OpenAPI/MCP compiler & driver error codes in Vietnamese and surfaces them in Wizard alerts', async () => {
    const newCodes = [
      'INVALID_OPENAPI_VALUE',
      'YAML_CIRCULAR_ALIAS',
      'EXTERNAL_OPENAPI_REF_FORBIDDEN',
      'INVALID_OPENAPI_REF',
      'UNRESOLVED_OPENAPI_REF',
      'CIRCULAR_OPENAPI_REF',
      'OPENAPI_REF_LIMIT_EXCEEDED',
      'INVALID_OPENAPI_PATH',
      'INVALID_OPENAPI_PARAMETER',
      'FORBIDDEN_OPENAPI_QUERY_PARAM',
      'OPENAPI_SPEC_TOO_LARGE',
      'INVALID_EXTERNAL_SLUG',
      'INVALID_BASE_URL',
      'UNSUPPORTED_OPENAPI_VERSION',
      'INVALID_OPENAPI_PATHS',
      'INVALID_OPENAPI_PATH_ITEM',
      'INVALID_OPENAPI_OPERATION',
      'UNSUPPORTED_MCP_SCHEMA',
      'INVALID_MCP_TOOL_DEFINITION',
      'INVALID_MCP_SESSION_SCOPE',
      'MCP_TOOL_ERROR',
      'MCP_OUTPUT_SCHEMA_MISMATCH',
      'MCP_PROTOCOL_VERSION_DRIFT',
      'MCP_SESSION_EXPIRED',
      'MCP_SERVER_REQUEST_REPLY_FAILED',
    ];
    for (const code of newCodes) {
      const msg = mapExternalError({ code, data: { code } });
      expect(msg).not.toBe('Có lỗi xảy ra. Vui lòng thử lại.');
      expect(msg.length).toBeGreaterThan(10);
    }

    const oaConn = makeConnector({
      id: '77777777-7777-4777-8777-777777777777',
      slug: 'oa-err-test',
      displayName: 'OpenAPI Error Test',
      driverType: 'openapi_rest',
      endpointUrl: null,
      baseUrl: 'https://api.northwind.example/v1',
      authType: 'none',
      authConfig: {},
    });
    const mcpConn = makeConnector({
      id: '88888888-8888-4888-8888-888888888888',
      slug: 'mcp-err-test',
      displayName: 'MCP Error Test',
      driverType: 'mcp_http',
      authType: 'none',
      authConfig: {},
    });

    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({
      connectors: [oaConn, mcpConn],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'getExternalConnector').mockImplementation(async (id) => ({
      connector: id === oaConn.id ? oaConn : mcpConn,
      tools: [],
      credentials: [],
      oauthEnabled: false,
    }));
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });
    vi.spyOn(apiClient, 'importExternalConnectorSpec').mockRejectedValueOnce(
      Object.assign(new Error('Ref forbidden'), {
        status: 400,
        code: 'EXTERNAL_OPENAPI_REF_FORBIDDEN',
        data: { code: 'EXTERNAL_OPENAPI_REF_FORBIDDEN' },
      }),
    );
    vi.spyOn(apiClient, 'syncExternalConnector').mockRejectedValueOnce(
      Object.assign(new Error('Session expired'), {
        status: 404,
        code: 'MCP_SESSION_EXPIRED',
        data: { code: 'MCP_SESSION_EXPIRED' },
      }),
    );

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    const detail = await screen.findByTestId('external-connector-detail');
    expect(within(detail).getByText('OpenAPI Error Test')).toBeInTheDocument();

    fireEvent.click(within(detail).getByRole('button', { name: /Đồng bộ & Duyệt Policy/i }));
    let dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Đặc tả OpenAPI/i), {
      target: { value: '{"openapi":"3.0.3","paths":{}}' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Nhập đặc tả OpenAPI/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /tham chiếu \$ref trỏ ra bên ngoài/i,
    );
    fireEvent.click(within(dialog).getByRole('button', { name: /Đóng trình hướng dẫn/i }));

    // Switch to MCP connector and verify MCP_SESSION_EXPIRED alert
    const list = screen.getByRole('list', { name: /Danh sách kết nối mở rộng/i });
    const buttons = within(list).getAllByRole('button');
    fireEvent.click(buttons[1]);
    await waitFor(() =>
      expect(within(screen.getByTestId('external-connector-detail')).getByText('MCP Error Test')).toBeInTheDocument(),
    );
    fireEvent.click(within(screen.getByTestId('external-connector-detail')).getByRole('button', { name: /Đồng bộ & Duyệt Policy/i }));
    dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Đồng bộ công cụ MCP/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/Phiên làm việc với máy chủ MCP đã hết hạn/i);
  });

  it('keeps Step 1 edit wizard open with error banner and preserves edited form values when PATCH fails', async () => {
    const connector = makeConnector({
      id: '99999999-9999-4999-8999-999999999999',
      slug: 'edit-recover',
      displayName: 'Original Name',
      endpointUrl: 'https://mcp.northwind.example/stream',
      keywords: ['orig'],
    });
    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({
      connectors: [connector],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'getExternalConnector').mockResolvedValue({
      connector,
      tools: [],
      credentials: [],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });
    const updateSpy = vi
      .spyOn(apiClient, 'updateExternalConnector')
      .mockRejectedValueOnce(
        Object.assign(new Error('Invalid URL'), {
          status: 400,
          code: 'INVALID_CONNECTOR_URL',
          data: { code: 'INVALID_CONNECTOR_URL' },
        }),
      );

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    const detail = await screen.findByTestId('external-connector-detail');

    fireEvent.click(within(detail).getByRole('button', { name: /Chỉnh sửa cấu hình/i }));
    const dialog = screen.getByRole('dialog');

    const nameInput = within(dialog).getByLabelText(/Tên hiển thị/i) as HTMLInputElement;
    const urlInput = within(dialog).getByLabelText(/Endpoint URL/i) as HTMLInputElement;
    const kwInput = within(dialog).getByLabelText(/Từ khoá định tuyến/i) as HTMLInputElement;

    fireEvent.change(nameInput, { target: { value: 'Unsaved Edited Name' } });
    fireEvent.change(urlInput, { target: { value: 'https://edited.northwind.example/mcp' } });
    fireEvent.change(kwInput, { target: { value: 'edited, preserved' } });

    fireEvent.click(within(dialog).getByRole('button', { name: /Lưu & Tiếp tục/i }));

    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'URL đích không hợp lệ với loại kết nối đã chọn.',
    );

    // Wizard remains open on Step 1 and retains edited form values
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /Lưu & Tiếp tục/i })).toBeInTheDocument();
    expect(nameInput.value).toBe('Unsaved Edited Name');
    expect(urlInput.value).toBe('https://edited.northwind.example/mcp');
    expect(kwInput.value).toBe('edited, preserved');
  });

  it('resets wizardBusy and loadingDetail when workspaceId changes while Step 1 create request or getExternalConnector is in flight (P1-01)', async () => {
    let resolvePendingCreate!: (v: { connector: ConnectorSummary }) => void;
    const pendingCreate = new Promise<{ connector: ConnectorSummary }>((resolve) => {
      resolvePendingCreate = resolve;
    });
    const createdOrg1 = makeConnector({
      id: 'c1111111-1111-4111-8111-111111111111',
      ownerType: 'organization',
      workspaceId: 'org-1',
      ownerUserId: null,
      slug: 'org1-mcp',
      displayName: 'Org 1 MCP',
      authType: 'none',
      authConfig: {},
    });

    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({
      connectors: [],
      oauthEnabled: false,
    });
    const createSpy = vi
      .spyOn(apiClient, 'createExternalConnector')
      .mockImplementationOnce(() => pendingCreate);
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });

    const { rerender } = render(<ExternalConnectors workspaceId="org-1" canManageShared={true} />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i })).toBeInTheDocument(),
    );

    // 1. Submit Step 1 while createExternalConnector stays pending -> submit button is disabled / "Đang lưu..."
    fireEvent.click(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i }));
    const dialog1 = screen.getByRole('dialog');
    fireEvent.change(within(dialog1).getByLabelText(/Mã định danh \(slug\)/i), {
      target: { value: 'org1-mcp' },
    });
    fireEvent.change(within(dialog1).getByLabelText(/Tên hiển thị/i), {
      target: { value: 'Org 1 MCP' },
    });
    fireEvent.change(within(dialog1).getByLabelText(/Endpoint URL/i), {
      target: { value: 'https://mcp.org1.example/stream' },
    });
    fireEvent.click(within(dialog1).getByRole('button', { name: /Lưu & Tiếp tục sang Bước 2/i }));

    await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(within(dialog1).getByRole('button', { name: /Đang lưu.../i })).toBeDisabled(),
    );

    // 2. Switch workspaceId to org-2 while request is still in flight, then resolve old promise
    rerender(<ExternalConnectors workspaceId="org-2" canManageShared={true} />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i })).toBeInTheDocument(),
    );

    await act(async () => {
      resolvePendingCreate({ connector: createdOrg1 });
      await pendingCreate;
    });

    // Open Create Wizard in org-2 -> submit button must NOT be stuck disabled ("Đang lưu...")
    fireEvent.click(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i }));
    const dialog2 = screen.getByRole('dialog');
    const submitBtn = within(dialog2).getByRole('button', {
      name: /Lưu & Tiếp tục sang Bước 2/i,
    });
    expect(submitBtn).toHaveTextContent('Lưu & Tiếp tục sang Bước 2');
    expect(submitBtn).toBeEnabled();
    fireEvent.click(within(dialog2).getByRole('button', { name: /Đóng trình hướng dẫn/i }));

    // 3. Also verify loadingDetail resets when workspaceId switches mid-getExternalConnector
    const connWs3 = makeConnector({
      id: 'c3333333-3333-4333-8333-333333333333',
      ownerType: 'organization',
      workspaceId: 'org-3',
      ownerUserId: null,
      slug: 'org3-mcp',
      displayName: 'Org 3 MCP',
    });
    const connWs4 = makeConnector({
      id: 'c4444444-4444-4444-8444-444444444444',
      ownerType: 'organization',
      workspaceId: 'org-4',
      ownerUserId: null,
      slug: 'org4-mcp',
      displayName: 'Org 4 MCP',
      authType: 'bearer',
    });

    let resolvePendingDetail!: (v: {
      connector: ConnectorSummary;
      tools: ExternalConnectorToolDto[];
      credentials: ExternalCredentialMetadataDto[];
      oauthEnabled: boolean;
    }) => void;
    const pendingDetail = new Promise<{
      connector: ConnectorSummary;
      tools: ExternalConnectorToolDto[];
      credentials: ExternalCredentialMetadataDto[];
      oauthEnabled: boolean;
    }>((resolve) => {
      resolvePendingDetail = resolve;
    });

    vi.spyOn(apiClient, 'listExternalConnectors').mockImplementation(async (wsId) => ({
      connectors: wsId === 'org-3' ? [connWs3] : [],
      oauthEnabled: false,
    }));
    const getDetailSpy = vi
      .spyOn(apiClient, 'getExternalConnector')
      .mockImplementationOnce(() => pendingDetail);
    createSpy.mockResolvedValueOnce({ connector: connWs4 });
    vi.spyOn(apiClient, 'saveExternalConnectorCredential').mockRejectedValueOnce(
      Object.assign(new Error('INVALID_SECRET_PAYLOAD'), {
        status: 400,
        code: 'INVALID_SECRET_PAYLOAD',
      }),
    );

    rerender(<ExternalConnectors workspaceId="org-3" canManageShared={true} />);
    const detailWs3 = await screen.findByTestId('external-connector-detail');
    await waitFor(() => expect(getDetailSpy).toHaveBeenCalledTimes(1));
    expect(within(detailWs3).getByText(/Đang tải chi tiết kết nối/i)).toBeInTheDocument();

    // Switch to org-4 while getExternalConnector for org-3 is still pending
    rerender(<ExternalConnectors workspaceId="org-4" canManageShared={true} />);
    await waitFor(() =>
      expect(screen.queryByTestId('external-connector-detail')).not.toBeInTheDocument(),
    );

    // Create connector in org-4 where credential fails before loadDetail runs -> detail must NOT inherit stale loadingDetail=true
    fireEvent.click(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i }));
    const dialog4 = screen.getByRole('dialog');
    fireEvent.change(within(dialog4).getByLabelText(/Mã định danh \(slug\)/i), {
      target: { value: 'org4-mcp' },
    });
    fireEvent.change(within(dialog4).getByLabelText(/Tên hiển thị/i), {
      target: { value: 'Org 4 MCP' },
    });
    fireEvent.change(within(dialog4).getByLabelText(/Endpoint URL/i), {
      target: { value: 'https://mcp.org4.example/stream' },
    });
    fireEvent.change(within(dialog4).getByLabelText(/Kiểu xác thực/i), {
      target: { value: 'bearer' },
    });
    fireEvent.change(within(dialog4).getByLabelText(/Bearer Token/i), {
      target: { value: 'bad-tok' },
    });
    fireEvent.click(within(dialog4).getByRole('button', { name: /Lưu & Tiếp tục sang Bước 2/i }));
    await waitFor(() => expect(within(dialog4).getByRole('alert')).toBeInTheDocument());

    fireEvent.click(within(dialog4).getByRole('button', { name: /Đóng trình hướng dẫn/i }));
    const detailWs4 = await screen.findByTestId('external-connector-detail');
    expect(within(detailWs4).queryByText(/Đang tải chi tiết kết nối/i)).not.toBeInTheDocument();

    await act(async () => {
      resolvePendingDetail({
        connector: connWs3,
        tools: [],
        credentials: [],
        oauthEnabled: false,
      });
      await pendingDetail;
    });
    expect(within(detailWs4).queryByText(/Đang tải chi tiết kết nối/i)).not.toBeInTheDocument();
  });

  it('isolates policyDrafts across connectors with identical toolKey and clears credential inputs on closeWizard (P2-01, P3-01b)', async () => {
    const connA = makeConnector({
      id: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
      slug: 'conn-alpha',
      displayName: 'Connector Alpha',
      authType: 'basic',
      authConfig: { headerName: 'Authorization' },
    });
    const connB = makeConnector({
      id: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb',
      slug: 'conn-beta',
      displayName: 'Connector Beta',
      authType: 'basic',
      authConfig: { headerName: 'Authorization' },
    });
    const searchToolA = makeTool({
      id: 'tool-search-a',
      connectorId: connA.id,
      toolKey: 'search',
      fullToolName: 'ext.conn-alpha.search',
      sideEffect: 'read',
      riskLevel: 'low',
      paramAllowlists: { tenant: ['ONLY_CONNECTOR_A'] },
    });
    const searchToolB = makeTool({
      id: 'tool-search-b',
      connectorId: connB.id,
      toolKey: 'search',
      fullToolName: 'ext.conn-beta.search',
      sideEffect: 'write',
      riskLevel: 'high',
      paramAllowlists: {},
    });

    let connectorsList = [connA];

    vi.spyOn(apiClient, 'listExternalConnectors').mockImplementation(async () => ({
      connectors: connectorsList,
      oauthEnabled: false,
    }));
    vi.spyOn(apiClient, 'getExternalConnector').mockImplementation(async (id) => {
      if (id === connA.id) {
        return { connector: connA, tools: [searchToolA], credentials: [], oauthEnabled: false };
      }
      return {
        connector: connB,
        tools: [searchToolB],
        credentials: [],
        oauthEnabled: false,
      };
    });
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });
    vi.spyOn(apiClient, 'createExternalConnector').mockImplementation(async () => {
      connectorsList = [connA, connB];
      return { connector: connB };
    });
    vi.spyOn(apiClient, 'syncExternalConnector').mockImplementation(async () => {
      return {
        policyVersion: 1,
        tools: [searchToolB],
        rugPulledTools: [],
        disappearedTools: [],
        syncEpoch: 'epoch-b',
      };
    });

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    const detailA = await screen.findByTestId('external-connector-detail');
    await within(detailA).findByText('ext.conn-alpha.search');
    expect(
      (within(detailA).getByLabelText(/Giới hạn tham số.*search/i) as HTMLTextAreaElement).value,
    ).toContain('ONLY_CONNECTOR_A');

    // Type secret & username into Connector A's Detail credential inputs
    const detailUserInput = within(detailA).getByLabelText(/Tên đăng nhập Basic Auth/i) as HTMLInputElement;
    const detailSecretInput = within(detailA).getByLabelText(/Mật khẩu Basic Auth/i) as HTMLInputElement;
    fireEvent.change(detailUserInput, { target: { value: 'detail-user-a' } });
    fireEvent.change(detailSecretInput, { target: { value: 'detail-secret-a' } });

    // Open Create Wizard and create Connector B (also has toolKey 'search' with paramAllowlists: {})
    fireEvent.click(screen.getByRole('button', { name: /Thêm kết nối mở rộng/i }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Mã định danh \(slug\)/i), {
      target: { value: 'conn-beta' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Tên hiển thị/i), {
      target: { value: 'Connector Beta' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Endpoint URL/i), {
      target: { value: 'https://mcp.beta.example/stream' },
    });
    fireEvent.change(within(dialog).getByLabelText(/Kiểu xác thực/i), {
      target: { value: 'basic' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Lưu & Tiếp tục sang Bước 2/i }));

    const syncBtn = await within(dialog).findByRole('button', { name: /Đồng bộ công cụ MCP/i });
    fireEvent.click(syncBtn);
    await within(dialog).findByText('ext.conn-beta.search');

    // Connector B's Step 2 allowlist & policy fields must NOT inherit Connector A's 'search' draft
    const step2Allowlist = within(dialog).getByLabelText(/Giới hạn tham số.*search/i) as HTMLTextAreaElement;
    const step2SideEffect = within(dialog).getByLabelText(/Loại tác động.*search/i) as HTMLSelectElement;
    const step2Risk = within(dialog).getByLabelText(/Mức rủi ro.*search/i) as HTMLSelectElement;
    expect(step2Allowlist.value).toBe('');
    expect(step2SideEffect.value).toBe('write');
    expect(step2Risk.value).toBe('high');

    // Advance to Step 3: Detail's memberSecret/memberUsername must NOT bleed into Step 3
    fireEvent.click(within(dialog).getByRole('button', { name: /Tiếp tục sang Bước 3/i }));
    const step3User = await within(dialog).findByLabelText(/Tên đăng nhập Basic Auth/i) as HTMLInputElement;
    const step3Secret = within(dialog).getByLabelText(/Mật khẩu Basic Auth/i) as HTMLInputElement;
    expect(step3User.value).toBe('');
    expect(step3Secret.value).toBe('');

    // Type into Step 3 inputs, then closeWizard -> Detail must NOT inherit Step 3 unsaved credential inputs
    fireEvent.change(step3User, { target: { value: 'unsaved-step3-user' } });
    fireEvent.change(step3Secret, { target: { value: 'unsaved-step3-secret' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Đóng trình hướng dẫn/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const detailB = await screen.findByTestId('external-connector-detail');
    expect(
      (within(detailB).getByLabelText(/Tên đăng nhập Basic Auth/i) as HTMLInputElement).value,
    ).toBe('');
    expect(
      (within(detailB).getByLabelText(/Mật khẩu Basic Auth/i) as HTMLInputElement).value,
    ).toBe('');
  });

  it('renders red ext-banner-danger for needs_reapproval in both Wizard Step 2 and Detail panel, and cycles focus across interactive controls inside modal dialog on Tab (P2-04a)', async () => {
    const connector = makeConnector();
    const reapprovalTool = makeTool({
      toolKey: 'create_ticket',
      fullToolName: 'ext.crm-mcp.create_ticket',
      policyStatus: 'needs_reapproval',
      discoveryStatus: 'present',
      approvedDefinitionHash: 'e'.repeat(64),
    });
    const disappearedTool = makeTool({
      id: 'tool-disappeared',
      toolKey: 'legacy_export',
      fullToolName: 'ext.crm-mcp.legacy_export',
      policyStatus: 'disabled',
      discoveryStatus: 'disappeared',
    });

    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({
      connectors: [connector],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'getExternalConnector').mockResolvedValue({
      connector,
      tools: [reapprovalTool, disappearedTool],
      credentials: [],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });

    render(
      <>
        <button type="button">Outside trigger</button>
        <ExternalConnectors workspaceId="personal" canManageShared={true} />
      </>,
    );

    const detail = await screen.findByTestId('external-connector-detail');
    const detailAlert = within(detail).getByRole('alert');
    expect(detailAlert).toHaveTextContent(/Có 1 công cụ thay đổi định nghĩa/i);
    expect(detailAlert).toHaveClass('ext-banner', 'ext-banner-danger');
    expect(detailAlert).not.toHaveClass('ext-banner-warning');

    // Open Wizard Step 2 -> red needs_reapproval banner & disappeared warning banner both appear inside Step 2
    fireEvent.click(within(detail).getByRole('button', { name: /Đồng bộ & Duyệt Policy/i }));
    const dialog = screen.getByRole('dialog');
    const step2Alert = within(dialog).getByRole('alert');
    expect(step2Alert).toHaveTextContent(/Có 1 công cụ thay đổi định nghĩa/i);
    expect(step2Alert).toHaveClass('ext-banner', 'ext-banner-danger');
    expect(
      within(dialog).getByText(/không còn xuất hiện trên máy chủ/i).closest('.ext-banner'),
    ).toHaveClass('ext-banner-warning');

    // Verify Tab & Shift+Tab focus cycling + modal containment inside Wizard <dialog>
    const first = within(dialog).getByRole('button', { name: /Đóng trình hướng dẫn/i });
    const last = within(dialog).getByRole('button', { name: /Tiếp tục sang Bước 3/i });
    first.focus();
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(last, { key: 'Tab' });
    expect(first).toHaveFocus();
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Focus escaping to background page is pulled back into the open modal dialog
    screen.getByRole('button', { name: 'Outside trigger' }).focus();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('hydrates api_key query placement from legacy authConfig.queryParam in step1FromConnector (P3-01a)', async () => {
    const legacyConnector = makeConnector({
      id: 'd1111111-1111-4111-8111-111111111111',
      slug: 'legacy-qparam',
      displayName: 'Legacy QueryParam Connector',
      authType: 'api_key',
      authConfig: { queryParam: 'legacy_qparam' },
      authSummary: {
        authType: 'api_key',
        authConfig: { queryParam: 'legacy_qparam' },
        oauthEnabled: false,
        targetUrl: 'https://mcp.northwind.example/stream',
      },
    });

    vi.spyOn(apiClient, 'listExternalConnectors').mockResolvedValue({
      connectors: [legacyConnector],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'getExternalConnector').mockResolvedValue({
      connector: legacyConnector,
      tools: [],
      credentials: [],
      oauthEnabled: false,
    });
    vi.spyOn(apiClient, 'listExternalConnectorAudit').mockResolvedValue({ auditLogs: [] });

    render(<ExternalConnectors workspaceId="personal" canManageShared={true} />);
    const detail = await screen.findByTestId('external-connector-detail');

    fireEvent.click(within(detail).getByRole('button', { name: /Chỉnh sửa cấu hình/i }));
    const dialog = screen.getByRole('dialog');

    expect((within(dialog).getByLabelText(/Vị trí gửi/i) as HTMLSelectElement).value).toBe('query');
    expect((within(dialog).getByLabelText(/Tên tham số query/i) as HTMLInputElement).value).toBe(
      'legacy_qparam',
    );
  });
});
