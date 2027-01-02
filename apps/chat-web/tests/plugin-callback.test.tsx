import { StrictMode } from 'react';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readRoute } from '../src/routes';
import {
  tryRecoverLoopbackConnectionCallback,
  useRoute,
} from '../src/hooks/use-route';
import { PluginCallbackView } from '../src/views/PluginCallbackView';
import { authStorage } from '../src/services/auth-storage';
import { ApiClient } from '../src/services/api-client';
import { pluginOAuthConnectionNotice } from '../src/services/plugin-oauth-connection';

const CONNECTOR_UUID = '11111111-2222-4333-8444-555555555555';
const ISSUER_KEY = '0123456789abcdef';
const CONV_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('Plugin OAuth callback routing, Trap 1 issValues preservation, and PluginCallbackView', () => {
  let server: Server;
  let callbacks: Array<{
    url: string;
    method: string;
    body: Record<string, unknown>;
    hrefAtRequest: string;
    authorization?: string;
  }>;
  let responseStatus: number;
  let responseErrorCode: string;
  let responseExtra: Record<string, unknown>;
  let hold: boolean;
  let release: () => void;
  let responses: Promise<Response>[];

  const nativeFetch = globalThis.fetch;
  const user = { id: 'user-oauth-1', email: 'oauth@example.test', name: 'OAuth Owner' };
  const navigate = vi.fn();

  beforeEach(async () => {
    callbacks = [];
    responses = [];
    responseStatus = 200;
    responseErrorCode = 'OAUTH_STATE_INVALID';
    responseExtra = {};
    hold = false;
    navigate.mockReset();
    sessionStorage.clear();
    localStorage.clear();
    pluginOAuthConnectionNotice.take(user.id);

    authStorage.setStoredTokens({
      accessToken: 'initial-plugin-oauth-token',
      refreshToken: 'initial-plugin-oauth-refresh',
      user,
    });

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      callbacks.push({
        url: req.url || '',
        method: req.method || '',
        body,
        hrefAtRequest: window.location.href,
        authorization: req.headers.authorization,
      });
      if (hold) await gate;
      res.writeHead(responseStatus, { 'Content-Type': 'application/json' });
      if (responseStatus === 200) {
        res.end(
          JSON.stringify({
            ok: true,
            status: 'active',
            connectorId: CONNECTOR_UUID,
            credentialId: 'cred-oauth-1',
            identityVersion: 1,
            returnTo: '/settings#external-connectors',
            ...responseExtra,
          }),
        );
      } else {
        res.end(JSON.stringify({ code: responseErrorCode, error: responseErrorCode }));
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      const response = nativeFetch(new URL(url, origin), init).then(async (result) => {
        await result.clone().arrayBuffer();
        return result;
      });
      responses.push(response);
      return response;
    });
  });

  afterEach(async () => {
    release();
    cleanup();
    authStorage.clearStoredTokens();
    sessionStorage.clear();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function CallbackHarness() {
    const { route } = useRoute();
    return (
      <PluginCallbackView
        input={route.kind === 'plugin-oauth-callback' ? route.pluginOAuthCallback : undefined}
        navigate={navigate}
      />
    );
  }

  const mountCallback = () =>
    render(
      <StrictMode>
        <CallbackHarness />
      </StrictMode>,
    );

  it('parses all 3 generic callback routes with full codeValues/stateValues/issValues arrays without breaking existing native callbacks', () => {
    window.history.replaceState(
      {},
      '',
      '/connections/callback?code=c1&state=s1&iss=https%3A%2F%2Fidp-a.example&iss=https%3A%2F%2Fidp-b.example',
    );
    const shared = readRoute();
    expect(shared.kind).toBe('plugin-oauth-callback');
    if (shared.kind === 'plugin-oauth-callback') {
      expect(shared.pluginOAuthCallback).toMatchObject({
        callbackKind: 'shared',
        callbackPath: '/connections/callback',
        codeValues: ['c1'],
        stateValues: ['s1'],
        issValues: ['https://idp-a.example', 'https://idp-b.example'],
      });
    }

    window.history.replaceState(
      {},
      '',
      `/connections/external/${CONNECTOR_UUID.toUpperCase()}/${ISSUER_KEY.toUpperCase()}/callback?code=ext-c&state=ext-s`,
    );
    const extDedicated = readRoute();
    expect(extDedicated.kind).toBe('plugin-oauth-callback');
    if (extDedicated.kind === 'plugin-oauth-callback') {
      expect(extDedicated.pluginOAuthCallback).toMatchObject({
        callbackKind: 'external_dedicated',
        connectorId: CONNECTOR_UUID,
        issuerKey: ISSUER_KEY,
        codeValues: ['ext-c'],
        stateValues: ['ext-s'],
        issValues: [],
      });
    }

    window.history.replaceState(
      {},
      '',
      `/connections/native/Custom_Plugin/${ISSUER_KEY.toUpperCase()}/callback?code=nat-c&state=nat-s&iss=https%3A%2F%2Fnative.example`,
    );
    const nativeDedicated = readRoute();
    expect(nativeDedicated.kind).toBe('plugin-oauth-callback');
    if (nativeDedicated.kind === 'plugin-oauth-callback') {
      expect(nativeDedicated.pluginOAuthCallback).toMatchObject({
        callbackKind: 'native_dedicated',
        pluginId: 'custom_plugin',
        issuerKey: ISSUER_KEY,
        codeValues: ['nat-c'],
        stateValues: ['nat-s'],
        issValues: ['https://native.example'],
      });
    }

    // Existing native callback routes remain unaffected
    window.history.replaceState({}, '', '/connections/github/callback?code=gh1&state=ghs');
    expect(readRoute().kind).toBe('github-callback');

    window.history.replaceState({}, '', '/connections/gmail/callback?code=gm1&state=gms');
    expect(readRoute().kind).toBe('gmail-callback');
  });

  it('scrubs query string via history.replaceState AFTER capturing issValues in memory and preserves ALL issValues across loopback hop', () => {
    window.history.replaceState(
      {},
      '',
      '/connections/callback?code=CODE_1&state=STATE_1&iss=https%3A%2F%2Fissuer-1.example&iss=https%3A%2F%2Fissuer-2.example',
    );
    let capturedRoute: ReturnType<typeof useRoute>['route'] | undefined;
    function Probe() {
      const { route } = useRoute();
      capturedRoute = route;
      return <div data-testid="kind">{route.kind}</div>;
    }

    render(<Probe />);
    expect(window.location.pathname).toBe('/connections/callback');
    expect(window.location.search).toBe('');
    expect(capturedRoute?.kind).toBe('plugin-oauth-callback');
    if (capturedRoute?.kind === 'plugin-oauth-callback') {
      expect(capturedRoute.pluginOAuthCallback?.issValues).toEqual([
        'https://issuer-1.example',
        'https://issuer-2.example',
      ]);
    }

    // Verify tryRecoverLoopbackConnectionCallback preserves ALL issValues
    const replaceSpy = vi.fn();
    const origLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...origLocation,
        protocol: 'http:',
        hostname: 'localhost',
        port: '5174',
        host: 'localhost:5174',
        origin: 'http://localhost:5174',
        pathname: '/connections/callback',
        search: '',
        hash: '',
        href: 'http://localhost:5174/connections/callback',
        replace: replaceSpy,
      },
    });
    try {
      const hopped = tryRecoverLoopbackConnectionCallback(capturedRoute!);
      expect(hopped).toBe(true);
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      const hoppedUrl = new URL(replaceSpy.mock.calls[0]![0]);
      expect(hoppedUrl.origin).toBe('http://127.0.0.1:5174');
      expect(hoppedUrl.pathname).toBe('/connections/callback');
      expect(hoppedUrl.searchParams.getAll('code')).toEqual(['CODE_1']);
      expect(hoppedUrl.searchParams.getAll('state')).toEqual(['STATE_1']);
      expect(hoppedUrl.searchParams.getAll('iss')).toEqual([
        'https://issuer-1.example',
        'https://issuer-2.example',
      ]);
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: origLocation });
    }
  });

  it('completes shared RFC 9207 callback once (even in StrictMode), sends issValues array, sets one-shot notice, and navigates to safe returnTo', async () => {
    window.history.replaceState(
      {},
      '',
      '/connections/callback?code=SENTINEL_CODE&state=SENTINEL_STATE&iss=https%3A%2F%2Fidp.northwind.example#frag',
    );
    mountCallback();

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/settings#external-connectors', true),
    );
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0]).toMatchObject({
      url: '/api/connections/oauth/callback',
      method: 'POST',
      body: {
        codeValues: ['SENTINEL_CODE'],
        stateValues: ['SENTINEL_STATE'],
        issValues: ['https://idp.northwind.example'],
        code: 'SENTINEL_CODE',
        state: 'SENTINEL_STATE',
      },
      authorization: 'Bearer initial-plugin-oauth-token',
    });
    expect(window.location.search).toBe('');
    expect(document.body.textContent).not.toMatch(/SENTINEL_CODE|SENTINEL_STATE/);
    expect(pluginOAuthConnectionNotice.take(user.id)).toEqual({
      connectorId: CONNECTOR_UUID,
      status: 'active',
    });
    // One-shot: second take returns undefined
    expect(pluginOAuthConnectionNotice.take(user.id)).toBeUndefined();
  });

  it('navigates to valid conversation returnTo (/c/<uuid>) and falls back to /settings#external-connectors for unsafe returnTo values', async () => {
    responseExtra = { returnTo: `/c/${CONV_UUID}` };
    window.history.replaceState(
      {},
      '',
      '/connections/callback?code=C1&state=S1&iss=https%3A%2F%2Fidp.example',
    );
    mountCallback();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(`/c/${CONV_UUID}`, true));
    cleanup();
    navigate.mockReset();

    for (const unsafe of [
      'https://evil.test/steal',
      '//evil.test/steal',
      `/c/${CONV_UUID}?next=evil`,
      '/admin/users',
      'javascript:alert(1)',
    ]) {
      responseExtra = { returnTo: unsafe };
      window.history.replaceState(
        {},
        '',
        '/connections/callback?code=C2&state=S2&iss=https%3A%2F%2Fidp.example',
      );
      mountCallback();
      await waitFor(() =>
        expect(navigate).toHaveBeenCalledWith('/settings#external-connectors', true),
      );
      cleanup();
      navigate.mockReset();
    }
  });

  it('posts dedicated external and native callbacks to their dedicated backend endpoints', async () => {
    window.history.replaceState(
      {},
      '',
      `/connections/external/${CONNECTOR_UUID}/${ISSUER_KEY}/callback?code=DED_CODE&state=DED_STATE`,
    );
    mountCallback();
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/settings#external-connectors', true),
    );
    expect(callbacks[0]).toMatchObject({
      url: `/api/connections/external/${CONNECTOR_UUID}/${ISSUER_KEY}/callback`,
      method: 'POST',
      body: {
        codeValues: ['DED_CODE'],
        stateValues: ['DED_STATE'],
        issValues: [],
        code: 'DED_CODE',
        state: 'DED_STATE',
      },
    });
    cleanup();
    navigate.mockReset();

    window.history.replaceState(
      {},
      '',
      `/connections/native/acme_plugin/${ISSUER_KEY}/callback?code=NAT_CODE&state=NAT_STATE`,
    );
    mountCallback();
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/settings#external-connectors', true),
    );
    expect(callbacks[1]).toMatchObject({
      url: `/api/connections/native/acme_plugin/${ISSUER_KEY}/callback`,
      method: 'POST',
      body: {
        codeValues: ['NAT_CODE'],
        stateValues: ['NAT_STATE'],
        issValues: [],
        code: 'NAT_CODE',
        state: 'NAT_STATE',
      },
    });
    cleanup();
    navigate.mockReset();

    // Native Trello dedicated callback navigates to /settings#trello
    responseExtra = { pluginId: 'trello', username: 'trello-pilot', returnTo: '/settings#trello' };
    window.history.replaceState(
      {},
      '',
      `/connections/native/trello/${ISSUER_KEY}/callback?code=TR_CODE&state=TR_STATE`,
    );
    mountCallback();
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith('/settings#trello', true),
    );
    expect(callbacks[2]).toMatchObject({
      url: `/api/connections/native/trello/${ISSUER_KEY}/callback`,
      method: 'POST',
      body: {
        codeValues: ['TR_CODE'],
        stateValues: ['TR_STATE'],
        issValues: [],
        code: 'TR_CODE',
        state: 'TR_STATE',
      },
    });
  });

  it.each([
    {
      query: 'code=C1&state=S1',
      code: 'OAUTH_ISSUER_MISMATCH',
      expectedIss: [],
      pattern: /issuer|trộn lẫn|không khớp/i,
    },
    {
      query: 'code=C1&state=S1&iss=https%3A%2F%2Fa.example&iss=https%3A%2F%2Fb.example',
      code: 'OAUTH_DUPLICATE_ISSUER_PARAM',
      expectedIss: ['https://a.example', 'https://b.example'],
      pattern: /iss|trùng lặp/i,
    },
    {
      query: 'code=C1&state=S1&iss=https%3A%2F%2Fidp.example',
      code: 'OAUTH_CALLBACK_ROUTE_MISMATCH',
      expectedIss: ['https://idp.example'],
      pattern: /callback|không khớp/i,
    },
    {
      query: 'code=C1&state=S1&iss=https%3A%2F%2Fidp.example',
      code: 'CONNECTOR_CONFIG_CHANGED',
      expectedIss: ['https://idp.example'],
      pattern: /cấu hình.*thay đổi/i,
    },
    {
      query: 'code=C1&state=S1&iss=https%3A%2F%2Fidp.example',
      code: 'OAUTH_GRANT_SUPERSEDED',
      expectedIss: ['https://idp.example'],
      pattern: /bị huỷ|thay thế/i,
    },
  ])(
    'sends callback to server to atomically consume single-use state and renders Vietnamese alert for $code',
    async ({ query, code, expectedIss, pattern }) => {
      responseStatus = 400;
      responseErrorCode = code;
      window.history.replaceState({}, '', `/connections/callback?${query}`);
      mountCallback();

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toMatch(pattern);
      expect(callbacks).toHaveLength(1);
      expect(callbacks[0]!.body.issValues).toEqual(expectedIss);
      expect(navigate).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('link', { name: /Về Kết nối dịch vụ/i }));
      expect(navigate).toHaveBeenCalledWith('/settings#external-connectors', true);
    },
  );

  it('refuses duplicate iss client-side even if a server erroneously returns 200', async () => {
    responseStatus = 200;
    window.history.replaceState(
      {},
      '',
      '/connections/callback?code=C1&state=S1&iss=https%3A%2F%2Fa.example&iss=https%3A%2F%2Fb.example',
    );
    mountCallback();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/iss|trùng lặp/i);
    expect(callbacks).toHaveLength(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('refuses missing iss on shared RFC 9207 callback client-side even if a server erroneously returns 200', async () => {
    responseStatus = 200;
    window.history.replaceState({}, '', '/connections/callback?code=C1&state=S1');
    mountCallback();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/issuer|trộn lẫn|không khớp/i);
    expect(callbacks).toHaveLength(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('rejects upstream error or missing/duplicate code/state locally without POSTing or echoing raw HTML', async () => {
    window.history.replaceState(
      {},
      '',
      '/connections/callback?error=access_denied&error_description=%3Cscript%3Ealert(1)%3C%2Fscript%3E&state=S1',
    );
    mountCallback();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Bạn đã huỷ cấp quyền OAuth2.');
    expect(alert.textContent).not.toContain('<script>');
    expect(callbacks).toHaveLength(0);
    expect(navigate).not.toHaveBeenCalled();
    cleanup();

    window.history.replaceState({}, '', '/connections/callback?code=c1&code=c2&state=s1');
    mountCallback();
    await screen.findByRole('alert');
    expect(callbacks).toHaveLength(0);
    expect(navigate).not.toHaveBeenCalled();
  });

  it.each(['logout', 'switch-user', 'storage-clear', 'unmount'] as const)(
    'invalidates in-flight callback completion on %s so it never navigates or shows success',
    async (change) => {
      hold = true;
      window.history.replaceState(
        {},
        '',
        '/connections/callback?code=INFLIGHT_C&state=INFLIGHT_S&iss=https%3A%2F%2Fidp.example',
      );
      const view = mountCallback();
      await waitFor(() => expect(callbacks).toHaveLength(1));

      act(() => {
        if (change === 'logout') authStorage.clearStoredTokens();
        if (change === 'switch-user') {
          authStorage.setStoredTokens({
            accessToken: 'other-user-token',
            refreshToken: 'other-user-refresh',
            user: { ...user, id: 'user-other' },
          });
        }
        if (change === 'storage-clear') {
          localStorage.removeItem('wap_access_token');
          window.dispatchEvent(
            new StorageEvent('storage', {
              key: 'wap_access_token',
              newValue: null,
              storageArea: localStorage,
            }),
          );
        }
        if (change === 'unmount') view.unmount();
        release();
      });

      await act(async () => {
        await Promise.all(responses);
      });
      expect(navigate).not.toHaveBeenCalled();
      expect(pluginOAuthConnectionNotice.take(user.id)).toBeUndefined();
    },
  );

  it('never refreshes or replays the one-use plugin OAuth callback on 401', async () => {
    responseStatus = 401;
    responseErrorCode = 'INVALID_SESSION';
    const client = new ApiClient();
    await expect(
      client.completePluginOAuthCallback({
        callbackKind: 'shared',
        codeValues: ['C1'],
        stateValues: ['S1'],
        issValues: ['https://idp.example'],
      }),
    ).rejects.toMatchObject({ status: 401 });
    expect(callbacks).toHaveLength(1);
  });

  it('performs bounded loopback hop preserving issValues when server returns OAUTH_STATE_INVALID on localhost', async () => {
    responseStatus = 400;
    responseErrorCode = 'OAUTH_STATE_INVALID';
    const replaceSpy = vi.fn();
    const origLocation = window.location;
    const changeLocation = (_state: unknown, _title: string, url?: string | URL | null) => {
      const next = new URL(String(url ?? window.location.href), window.location.href);
      Object.assign(window.location, {
        href: next.href,
        origin: next.origin,
        pathname: next.pathname,
        search: next.search,
        hash: next.hash,
      });
    };
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...origLocation,
        protocol: 'http:',
        hostname: 'localhost',
        port: '5174',
        host: 'localhost:5174',
        origin: 'http://localhost:5174',
        pathname: '/connections/callback',
        search: '?code=HOP_CODE&state=HOP_STATE&iss=https%3A%2F%2Fidp.hop.example',
        hash: '',
        href: 'http://localhost:5174/connections/callback?code=HOP_CODE&state=HOP_STATE&iss=https%3A%2F%2Fidp.hop.example',
        replace: replaceSpy,
      },
    });
    vi.spyOn(window.history, 'replaceState').mockImplementation(changeLocation);
    try {
      mountCallback();
      await waitFor(() => expect(replaceSpy).toHaveBeenCalledTimes(1));
      const hoppedUrl = new URL(replaceSpy.mock.calls[0]![0]);
      expect(hoppedUrl.origin).toBe('http://127.0.0.1:5174');
      expect(hoppedUrl.pathname).toBe('/connections/callback');
      expect(hoppedUrl.searchParams.getAll('code')).toEqual(['HOP_CODE']);
      expect(hoppedUrl.searchParams.getAll('state')).toEqual(['HOP_STATE']);
      expect(hoppedUrl.searchParams.getAll('iss')).toEqual(['https://idp.hop.example']);
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: origLocation });
    }
  });
});
