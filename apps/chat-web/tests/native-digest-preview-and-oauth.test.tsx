/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react';
import { extractGenericDigestSourceDisplay } from '../src/hooks/use-schedules';
import { TrelloConnection } from '../src/pages/Settings/TrelloConnection';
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
});
