/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react';
import { extractGenericDigestSourceDisplay } from '../src/hooks/use-schedules';
import { TrelloConnection } from '../src/pages/Settings/TrelloConnection';
import { GitHubConnection } from '../src/pages/Settings/GitHubConnection';
import { ResponseMoment } from '../src/pages/Responses/ResponseMoment';
import { apiClient } from '../src/services/api-client';
import { setActiveWorkspaceId } from '../src/services/workspace-storage';
import type { GenericDigestSourceEntry } from '@wap/tool-schemas';
import type { User } from '../src/types';

describe('Task 4: Safe Trello board preview & native OAuth redirect state isolation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('resolves selected boardIds to safe board names from metadata.boardEntries and omits unselected boards', () => {
    const source: GenericDigestSourceEntry = {
      pluginId: 'trello',
      binding: {
        pluginId: 'trello',
        bindingKey: 'native:trello',
        credentialId: '11111111-1111-4111-8111-111111111111',
        identityVersion: 1,
        metadata: {
          username: 'alice_trello',
          boardEntries: [
            { boardId: 'b1', boardName: 'Sprint Board' },
            { boardId: 'b2', boardName: 'Unselected Secret' },
          ],
        },
      },
      params: { boardIds: ['b1'], dueSoonHours: 24 },
    };

    const display = extractGenericDigestSourceDisplay(source);
    const boardScope = display.scopes.find((s) => s.label === 'Bảng');
    expect(boardScope).toEqual({ label: 'Bảng', value: 'Sprint Board' });
    expect(boardScope?.value).not.toContain('b1');
    expect(boardScope?.value).not.toContain('Unselected Secret');
  });

  it('redacts secret-like board names and falls back to safe ID when board name is blank', () => {
    const source: GenericDigestSourceEntry = {
      pluginId: 'trello',
      binding: {
        pluginId: 'trello',
        bindingKey: 'native:trello',
        credentialId: '11111111-1111-4111-8111-111111111111',
        identityVersion: 1,
        metadata: {
          boardEntries: [
            { boardId: 'b1', boardName: 'ghp_1234567890abcdefghijklmnop' },
            { boardId: 'b2', boardName: '   ' },
          ],
        },
      },
      params: { boardIds: ['b1', 'b2'] },
    };

    const display = extractGenericDigestSourceDisplay(source);
    const boardScope = display.scopes.find((s) => s.label === 'Bảng');
    expect(boardScope?.value).not.toContain('ghp_1234567890abcdefghijklmnop');
    expect(boardScope?.value).toContain('b1');
    expect(boardScope?.value).toContain('b2');
  });

  it('clears pendingNativeRedirect in TrelloConnection when workspace switches', async () => {
    const user: User = { id: 'u1', email: 'u1@example.com', name: 'U1', role: 'admin' };
    localStorage.setItem('wap_access_token', 'test-token-u1');
    setActiveWorkspaceId('personal');
    vi.spyOn(apiClient, 'getTrelloConnection').mockResolvedValue({
      status: 'not_connected',
      boards: [],
    });
    vi.spyOn(apiClient, 'startNativeOAuth').mockResolvedValue({
      authorizationUrl: 'https://auth.atlassian.com/authorize?state=s1',
      state: 's1',
      issuerVerificationMode: 'dedicated_redirect_uri',
      redirectUri: 'http://127.0.0.1:5174/connections/native/trello/0123456789abcdef/callback',
      hosts: {
        authorizeHost: 'auth.atlassian.com',
        tokenHost: 'auth.atlassian.com',
        apiHost: 'api.trello.com',
      },
    } as any);

    render(<TrelloConnection user={user} refresh={vi.fn()} />);

    const btn = await screen.findByRole('button', { name: 'Kết nối Trello' });
    fireEvent.click(btn);
    expect(await screen.findByRole('region', { name: 'Xác nhận máy chủ Trello' })).toBeInTheDocument();

    // Switch workspace -> stale host confirmation banner MUST disappear
    act(() => {
      setActiveWorkspaceId('22222222-2222-4222-8222-222222222222');
    });

    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Xác nhận máy chủ Trello' })).not.toBeInTheDocument();
    });
  });

  it('requires explicit 3-host confirmation on ResponseMoment before redirecting for native GitHub and Trello OAuth', async () => {
    const assignMock = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign: assignMock, protocol: 'http:', hostname: 'localhost' });
    localStorage.setItem('wap_access_token', 'test-token-u1');
    setActiveWorkspaceId('personal');

    vi.spyOn(apiClient, 'startNativeOAuth').mockImplementation(async (pluginId) => ({
      authorizationUrl: `https://oauth.example.test/${pluginId}?state=s1`,
      stateExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      issuerVerificationMode: 'dedicated_redirect_uri',
      redirectUri: `http://127.0.0.1:5174/connections/native/${pluginId}/0123456789abcdef/callback`,
      hosts: {
        authorizeHost: `${pluginId}-auth.example.test`,
        tokenHost: `${pluginId}-token.example.test`,
        apiHost: `${pluginId}-api.example.test`,
      },
    }));

    const { unmount } = render(
      <ResponseMoment
        request="Tạo issue GitHub"
        conversationId="11111111-2222-3333-4444-555555555555"
        unavailableServices={[{ id: 'github', name: 'GitHub' }]}
        reason="GitHub chưa được kết nối."
      />,
    );

    fireEvent.click(await screen.findByRole('link', { name: /Kết nối GitHub/i }));
    const ghBanner = await screen.findByRole('region', { name: 'Xác nhận máy chủ GitHub' });
    expect(ghBanner).toHaveTextContent('github-auth.example.test');
    expect(ghBanner).toHaveTextContent('github-token.example.test');
    expect(ghBanner).toHaveTextContent('github-api.example.test');
    expect(assignMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Tiếp tục tới GitHub' }));
    expect(assignMock).toHaveBeenCalledWith('https://oauth.example.test/github?state=s1');

    unmount();
    assignMock.mockClear();

    render(
      <ResponseMoment
        request="Tạo thẻ Trello"
        conversationId="11111111-2222-3333-4444-555555555555"
        unavailableServices={[{ id: 'trello', name: 'Trello' }]}
        reason="Trello chưa được kết nối."
      />,
    );

    fireEvent.click(await screen.findByRole('link', { name: /Kết nối Trello/i }));
    const trBanner = await screen.findByRole('region', { name: 'Xác nhận máy chủ Trello' });
    expect(trBanner).toHaveTextContent('trello-auth.example.test');
    expect(trBanner).toHaveTextContent('trello-token.example.test');
    expect(trBanner).toHaveTextContent('trello-api.example.test');
    expect(assignMock).not.toHaveBeenCalled();

    // Session swap before confirming MUST abort redirect
    localStorage.setItem('wap_access_token', 'test-token-u2');
    fireEvent.click(screen.getByRole('button', { name: 'Tiếp tục tới Trello' }));
    expect(assignMock).not.toHaveBeenCalled();
  });

  it('suppresses stale Trello startNativeOAuth response after in-flight workspace switch and guards session swap on confirm in Trello & GitHub settings', async () => {
    const assignMock = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign: assignMock, protocol: 'http:', hostname: 'localhost' });
    const user: User = { id: 'u1', email: 'u1@example.com', name: 'U1', role: 'admin' };
    localStorage.setItem('wap_access_token', 'test-token-u1');
    setActiveWorkspaceId('personal');

    let resolveTrelloStart!: (value: any) => void;
    vi.spyOn(apiClient, 'getTrelloConnection').mockResolvedValue({ status: 'not_connected', boards: [] });
    vi.spyOn(apiClient, 'startNativeOAuth').mockImplementation((pluginId) => {
      if (pluginId === 'trello') {
        return new Promise((resolve) => {
          resolveTrelloStart = resolve;
        });
      }
      return Promise.resolve({
        authorizationUrl: 'https://github.com/login/oauth/authorize?state=gh1',
        stateExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        issuerVerificationMode: 'dedicated_redirect_uri',
        redirectUri: 'http://127.0.0.1:5174/connections/native/github/0123456789abcdef/callback',
        hosts: {
          authorizeHost: 'github.com',
          tokenHost: 'github.com',
          apiHost: 'api.github.com',
        },
      });
    });

    const { unmount } = render(<TrelloConnection user={user} refresh={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Kết nối Trello' }));

    // Switch workspace while Trello startNativeOAuth is still in-flight
    act(() => {
      setActiveWorkspaceId('33333333-3333-4333-8333-333333333333');
    });
    await act(async () => {
      resolveTrelloStart({
        authorizationUrl: 'https://auth.atlassian.com/authorize?state=stale',
        stateExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        issuerVerificationMode: 'dedicated_redirect_uri',
        redirectUri: 'http://127.0.0.1:5174/connections/native/trello/0123456789abcdef/callback',
        hosts: {
          authorizeHost: 'auth.atlassian.com',
          tokenHost: 'auth.atlassian.com',
          apiHost: 'api.trello.com',
        },
      });
    });
    expect(screen.queryByRole('region', { name: 'Xác nhận máy chủ Trello' })).not.toBeInTheDocument();

    unmount();

    // GitHub: session swap after banner appears must block redirect
    setActiveWorkspaceId('personal');
    vi.spyOn(apiClient, 'getGitHubConnection').mockResolvedValue({ status: 'not_connected', repos: [] });
    render(<GitHubConnection user={user} refresh={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Kết nối GitHub' }));
    expect(await screen.findByRole('region', { name: 'Xác nhận máy chủ GitHub' })).toBeInTheDocument();
    localStorage.setItem('wap_access_token', 'test-token-u2');
    fireEvent.click(screen.getByRole('button', { name: 'Tiếp tục tới GitHub' }));
    expect(assignMock).not.toHaveBeenCalled();
  });
});
