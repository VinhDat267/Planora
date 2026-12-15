/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import {
  CUSTOM_SETTINGS_COMPONENTS,
  PluginConnection,
  resolveCustomSettingsComponent,
} from '../../src/pages/Settings/PluginConnection';
import { SettingsPage } from '../../src/pages/Settings/SettingsPage';
import { useSettings } from '../../src/pages/Settings/useSettings';
import { apiClient } from '../../src/services/api-client';
import type { ServiceInfo, User } from '../../src/types';

const adminUser: User = {
  id: 'u-admin',
  email: 'admin@example.test',
  name: 'Admin User',
  role: 'admin',
};

const demoService = (overrides: Partial<ServiceInfo> = {}): ServiceInfo => ({
  id: 'demo',
  pluginId: 'demo',
  name: 'Demo Tracker',
  description: 'Manage demo items and workflows',
  connected: false,
  configured: false,
  connectionStatus: 'unconfigured',
  lastCheckedAt: null,
  tools: ['demo.list_items', 'demo.dispatch_item'],
  allowedScope: [],
  scopeCandidates: true,
  scopeKey: 'projects',
  scopeLabel: 'Project ID',
  credentialFields: [
    { key: 'apiKey', label: 'API Key', type: 'password' },
    { key: 'endpoint', label: 'Endpoint URL', type: 'text', pattern: '^https://' },
  ],
  ui: {
    category: 'work',
    iconKey: 'demo',
    connectMode: 'shared_credentials',
    previewHints: { note: 'Verified writes require approval' },
  },
  ...overrides,
});

const demoOAuthService = (overrides: Partial<ServiceInfo> = {}): ServiceInfo => ({
  id: 'demo_oauth',
  pluginId: 'demo_oauth',
  name: 'Demo Chat OAuth',
  description: 'Personal messaging plugin',
  connection: 'personal',
  personalStatus: 'not_connected',
  connected: false,
  configured: false,
  connectionStatus: 'unconfigured',
  lastCheckedAt: null,
  tools: ['demo_oauth.send'],
  allowedScope: [],
  credentialFields: [],
  scopeKey: 'rooms',
  scopeLabel: 'Room ID',
  ui: {
    category: 'messaging',
    iconKey: 'demo_oauth',
    connectMode: 'oauth2',
  },
  ...overrides,
});

describe('Task 1E: Generic PluginConnection.tsx & Settings manifest integration', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/settings');
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders manifest-driven fields, ScopeCandidatePicker, validation, save, test, and disconnect actions', async () => {
    const getCandidatesSpy = vi.spyOn(apiClient, 'getScopeCandidates').mockResolvedValue({
      items: [
        { id: 'proj-alpha', label: 'Project Alpha' },
        { id: 'proj-beta', label: 'Project Beta', warning: 'Read-only' },
      ],
      truncated: false,
    });
    const saveCredsSpy = vi.spyOn(apiClient, 'saveCredentials').mockResolvedValue({
      success: true,
      message: 'Credentials saved for demo',
    });
    const testSpy = vi.spyOn(apiClient, 'testConnection').mockResolvedValue({
      success: true,
      status: 'healthy',
      message: 'Successfully connected to demo',
      latencyMs: 18,
    });
    const disconnectSpy = vi.spyOn(apiClient, 'disconnectService').mockResolvedValue({
      success: true,
      message: 'Credentials deleted for demo',
    });
    const refreshSpy = vi.fn().mockResolvedValue(undefined);

    // 1. Unconfigured state: renders dynamic credentialFields & ScopeCandidatePicker, validates pattern, saves
    const { rerender } = render(
      <PluginConnection
        service={demoService()}
        manifest={demoService().ui!}
        refresh={refreshSpy}
      />,
    );

    expect(screen.getByTestId('plugin-connection-panel')).toBeInTheDocument();
    expect(screen.getByText('Chưa kết nối')).toBeInTheDocument();

    const apiKeyInput = screen.getByLabelText(/API Key/);
    const endpointInput = screen.getByLabelText(/Endpoint URL/);
    expect(apiKeyInput).toHaveAttribute('type', 'password');
    expect(endpointInput).toHaveAttribute('type', 'text');

    // Pattern validation marks invalid input aria-invalid=true
    fireEvent.change(endpointInput, { target: { value: 'http://insecure.test' } });
    expect(endpointInput).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(endpointInput, { target: { value: 'https://demo.example.test' } });
    expect(endpointInput).not.toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(apiKeyInput, { target: { value: 'secret-demo-key' } });

    // Load scope candidates via ScopeCandidatePicker and select proj-alpha
    fireEvent.click(screen.getByRole('button', { name: 'Tải danh sách' }));
    await waitFor(() => expect(getCandidatesSpy).toHaveBeenCalledWith('demo', {
      apiKey: 'secret-demo-key',
      endpoint: 'https://demo.example.test',
    }));
    const checkbox = await screen.findByLabelText('Project Alpha');
    fireEvent.click(checkbox);

    // Save credentials + selected scope
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() =>
      expect(saveCredsSpy).toHaveBeenCalledWith(
        'demo',
        { apiKey: 'secret-demo-key', endpoint: 'https://demo.example.test' },
        ['proj-alpha'],
      ),
    );
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // 2. Configured/connected state: enables test and disconnect actions
    const configured = demoService({
      configured: true,
      connected: true,
      connectionStatus: 'healthy',
      allowedScope: ['proj-alpha'],
    });
    rerender(
      <PluginConnection
        service={configured}
        manifest={configured.ui!}
        refresh={refreshSpy}
      />,
    );

    expect(screen.getByText('Kết nối tốt')).toBeInTheDocument();
    const testBtn = screen.getByRole('button', { name: 'Kiểm tra kết nối' });
    expect(testBtn).toBeEnabled();
    fireEvent.click(testBtn);
    await waitFor(() => expect(testSpy).toHaveBeenCalledWith('demo', expect.any(AbortSignal)));
    expect(await screen.findByText(/Kết nối tốt \(18 ms\)/)).toBeInTheDocument();

    const disconnectBtn = screen.getByRole('button', { name: 'Ngắt kết nối' });
    expect(disconnectBtn).toBeEnabled();
    fireEvent.click(disconnectBtn);
    await waitFor(() => expect(disconnectSpy).toHaveBeenCalledWith('demo'));
    expect(refreshSpy).toHaveBeenCalledTimes(3);
  });

  it('merges plugin services with ui manifest into SettingsPage, filters by category, and opens PluginConnection in drawer without modifying SettingsPage for new plugins', async () => {
    const legacySlack: ServiceInfo = {
      id: 'slack',
      name: 'Slack',
      connected: false,
      configured: true,
      connectionStatus: 'unchecked',
      lastCheckedAt: null,
      tools: ['slack.send_message'],
      allowedScope: ['C1'],
      scopeKey: 'channels',
      scopeLabel: 'Channel ID',
      credentialFields: [{ key: 'botToken', label: 'Bot Token', type: 'password' }],
    };

    vi.spyOn(apiClient, 'getServices').mockResolvedValue({
      services: [legacySlack, demoService(), demoOAuthService()],
      canConfigure: true,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ status: 'not_connected', boards: [], repos: [], chats: [], connections: [], sites: [], workspaces: [] }))),
    );

    render(<SettingsPage user={adminUser} navigate={vi.fn()} onLogout={vi.fn()} />);

    // Both plugin services (including personal OAuth plugin with empty credentialFields) appear in Settings list
    const demoRow = await screen.findByRole('button', { name: /Demo Tracker —/ });
    const oauthRow = await screen.findByRole('button', { name: /Demo Chat OAuth —/ });
    const slackRow = await screen.findByRole('button', { name: /Slack —/ });
    expect(demoRow).toBeInTheDocument();
    expect(oauthRow).toBeInTheDocument();
    expect(slackRow).toBeInTheDocument();

    // Category filter: 'Dự án & Mã nguồn' (work) shows 'demo' (work) and hides 'demo_oauth' (messaging)
    fireEvent.click(screen.getByRole('button', { name: 'Dự án & Mã nguồn' }));
    expect(screen.getByRole('button', { name: /Demo Tracker —/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Demo Chat OAuth —/ })).not.toBeInTheDocument();

    // Category filter: 'Tin nhắn & Thông báo' (messaging) shows 'demo_oauth' and hides 'demo'
    fireEvent.click(screen.getByRole('button', { name: 'Tin nhắn & Thông báo' }));
    expect(screen.getByRole('button', { name: /Demo Chat OAuth —/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Demo Tracker —/ })).not.toBeInTheDocument();

    // Back to 'Tất cả': both appear again
    fireEvent.click(screen.getByRole('button', { name: 'Tất cả' }));
    expect(screen.getByRole('button', { name: /Demo Tracker —/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Demo Chat OAuth —/ })).toBeInTheDocument();

    // Opening 'demo' renders PluginConnection inside the drawer
    fireEvent.click(screen.getByRole('button', { name: /Demo Tracker —/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Demo Tracker' });
    expect(within(dialog).getByTestId('plugin-connection-panel')).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/API Key/)).toBeInTheDocument();
    expect(within(dialog).getByTestId('scope-candidate-picker')).toBeInTheDocument();

    // Closing and opening legacy 'slack' (no ui) preserves legacy drawer identically
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: /Slack —/ }));
    const slackDialog = await screen.findByRole('dialog', { name: 'Slack' });
    expect(within(slackDialog).queryByTestId('plugin-connection-panel')).not.toBeInTheDocument();
    expect(within(slackDialog).getByLabelText('Bot Token')).toBeInTheDocument();
  });

  it.each([
    '__proto__',
    'constructor',
    'toString',
    'valueOf',
    'EvilWidget',
    '<script>alert(1)</script>',
  ])(
    'safely ignores untrusted or prototype customSettingsComponentKey=%j and falls back to generic manifest UI',
    (maliciousKey) => {
      expect(Object.hasOwn(CUSTOM_SETTINGS_COMPONENTS, maliciousKey)).toBe(false);
      expect(resolveCustomSettingsComponent(maliciousKey)).toBeNull();

      const svc = demoService({
        description: '<script>alert("xss")</script>',
        ui: {
          category: 'work',
          iconKey: 'demo',
          connectMode: 'shared_credentials',
          customSettingsComponentKey: maliciousKey,
        },
      });

      const { container } = render(
        <PluginConnection service={svc} manifest={svc.ui!} />,
      );

      expect(screen.getByTestId('plugin-connection-panel')).toBeInTheDocument();
      expect(screen.getByLabelText(/API Key/)).toBeInTheDocument();
      // XSS string is rendered safely as text, never injected as DOM script elements
      expect(container.querySelector('script')).toBeNull();
      expect(screen.getByText('<script>alert("xss")</script>')).toBeInTheDocument();
    },
  );

  it('prevents calling saveCredentials for unconfigured zero-field plugins and saves scope via saveServiceScope once configured', async () => {
    const saveCredsSpy = vi.spyOn(apiClient, 'saveCredentials').mockResolvedValue({
      success: true,
      message: 'should not happen',
    });
    const saveScopeSpy = vi.spyOn(apiClient, 'saveServiceScope').mockResolvedValue({
      success: true,
      message: 'Allowed scope saved for demo_oauth',
    });
    const refreshSpy = vi.fn().mockResolvedValue(undefined);

    // 1. Standalone PluginConnection: unconfigured zero-field plugin must not allow saving via POST /credentials
    const unconfiguredOAuth = demoOAuthService({ configured: false, connected: false });
    const { rerender, container } = render(
      <PluginConnection
        service={unconfiguredOAuth}
        manifest={unconfiguredOAuth.ui!}
        refresh={refreshSpy}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Lưu thay đổi' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Thêm Room ID'), { target: { value: 'room-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Thêm' }));
    const formEl = container.querySelector('form');
    expect(formEl).not.toBeNull();
    fireEvent.submit(formEl!);
    expect(saveCredsSpy).not.toHaveBeenCalled();
    expect(saveScopeSpy).not.toHaveBeenCalled();

    // 2. Standalone PluginConnection: configured zero-field plugin saves scope via saveServiceScope
    const configuredOAuth = demoOAuthService({
      configured: true,
      connected: true,
      connectionStatus: 'healthy',
      allowedScope: ['room-1'],
    });
    rerender(
      <PluginConnection
        service={configuredOAuth}
        manifest={configuredOAuth.ui!}
        refresh={refreshSpy}
      />,
    );
    fireEvent.change(screen.getByLabelText('Thêm Room ID'), { target: { value: 'room-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Thêm' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() =>
      expect(saveScopeSpy).toHaveBeenCalledWith('demo_oauth', ['room-1', 'room-2']),
    );
    expect(saveCredsSpy).not.toHaveBeenCalled();

    // 3. SettingsPage + useSettings: configured zero-field plugin also routes through saveServiceScope, never saveCredentials
    saveScopeSpy.mockClear();
    vi.spyOn(apiClient, 'getServices').mockResolvedValue({
      services: [configuredOAuth],
      canConfigure: true,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ status: 'not_connected', boards: [], repos: [], chats: [], connections: [], sites: [], workspaces: [] }))),
    );
    render(<SettingsPage user={adminUser} navigate={vi.fn()} onLogout={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /Demo Chat OAuth —/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Demo Chat OAuth' });
    fireEvent.change(within(dialog).getByLabelText('Thêm Room ID'), { target: { value: 'room-3' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Thêm' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() =>
      expect(saveScopeSpy).toHaveBeenCalledWith('demo_oauth', ['room-1', 'room-3']),
    );
    expect(saveCredsSpy).not.toHaveBeenCalled();

    // 4. Direct useSettings.saveServiceChanges guard on unconfigured zero-field plugin refuses without calling saveCredentials
    saveScopeSpy.mockClear();
    vi.spyOn(apiClient, 'getServices').mockResolvedValue({
      services: [unconfiguredOAuth],
      canConfigure: true,
    });
    const { result } = renderHook(() => useSettings(adminUser));
    await waitFor(() => expect(result.current.list.length).toBe(1));
    act(() => {
      result.current.actions.openServiceDrawer('demo_oauth');
    });
    await act(async () => {
      await result.current.actions.saveServiceChanges();
    });
    expect(result.current.errors['demo_oauth']).toMatch(/kết nối/i);
    expect(saveCredsSpy).not.toHaveBeenCalled();
    expect(saveScopeSpy).not.toHaveBeenCalled();
  });
});
