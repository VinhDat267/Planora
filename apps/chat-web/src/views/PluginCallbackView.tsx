import { useEffect, useRef, useState } from 'react';
import type { PluginOAuthCallbackInput } from '../routes';
import type { CompletePluginOAuthCallbackResponse } from '../types';
import { tryLoopbackCallbackHop } from '../hooks/use-route';
import { apiClient } from '../services/api-client';
import { subscribeAuthTokens } from '../services/auth-storage';
import {
  pluginOAuthCallbackError,
  pluginOAuthConnectionNotice,
  pluginOAuthSessionOwner,
  pluginOAuthUpstreamError,
  safePluginOAuthReturnPath,
} from '../services/plugin-oauth-connection';
import { usePrototypePage } from '../prototype/usePrototypePage';

const meta = {
  id: 'plugin-oauth-callback',
  title: 'Kết nối OAuth 2.0 — Planora',
  htmlClass: '',
  bodyClass: 'min-h-screen bg-[#F8F4EE] text-[#1a0e08] antialiased',
  css: '',
};

export function PluginCallbackView({
  navigate,
  input,
}: {
  navigate: (path: string, replace?: boolean) => void;
  input?: PluginOAuthCallbackInput;
}) {
  usePrototypePage(meta);
  const [error, setError] = useState('');
  const callback = useRef(input);
  const owns = useRef(pluginOAuthSessionOwner());
  const invalidated = useRef(false);
  const completion = useRef<Promise<CompletePluginOAuthCallbackResponse> | null>(null);

  useEffect(() => {
    let mounted = true;
    const unsubscribe = subscribeAuthTokens((tokens) => {
      if (!tokens.accessToken || !owns.current()) {
        invalidated.current = true;
      }
    });
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== localStorage) return;
      if (
        event.key === null ||
        (['wap_access_token', 'wap_refresh_token', 'wap_user'].includes(event.key) &&
          (!owns.current() || event.newValue === null))
      ) {
        invalidated.current = true;
      }
    };
    window.addEventListener('storage', onStorage);
    const live = () => mounted && !invalidated.current && owns.current();

    const data = callback.current;
    if (data?.error) {
      setError(pluginOAuthUpstreamError(data.error));
    } else if (
      !data ||
      data.codeValues.length !== 1 ||
      !data.codeValues[0]?.trim() ||
      data.stateValues.length !== 1 ||
      !data.stateValues[0]?.trim()
    ) {
      setError(pluginOAuthCallbackError('OAUTH_STATE_INVALID'));
    } else if (live()) {
      completion.current ??= apiClient.completePluginOAuthCallback({
        callbackKind: data.callbackKind,
        connectorId: data.connectorId,
        pluginId: data.pluginId,
        issuerKey: data.issuerKey,
        codeValues: data.codeValues,
        stateValues: data.stateValues,
        issValues: data.issValues,
      });

      completion.current
        .then((result) => {
          if (!live()) return;
          if (data.issValues.length > 1) {
            setError(pluginOAuthCallbackError('OAUTH_DUPLICATE_ISSUER_PARAM'));
            return;
          }
          if (
            data.callbackKind === 'shared' &&
            (data.issValues.length !== 1 || !data.issValues[0]?.trim())
          ) {
            setError(pluginOAuthCallbackError('OAUTH_ISSUER_MISMATCH'));
            return;
          }
          pluginOAuthConnectionNotice.set({
            connectorId: result.connectorId ?? data.connectorId,
            status: 'active',
          });
          navigate(safePluginOAuthReturnPath(result.returnTo), true);
        })
        .catch((reason) => {
          if (!live()) return;
          const code = reason?.data?.code ?? reason?.code;
          if (
            code === 'OAUTH_STATE_INVALID' &&
            data.codeValues.length === 1 &&
            data.stateValues.length === 1
          ) {
            const params = new URLSearchParams();
            for (const v of data.codeValues) params.append('code', v);
            for (const v of data.stateValues) params.append('state', v);
            for (const v of data.issValues) params.append('iss', v);
            if (
              tryLoopbackCallbackHop(
                data.callbackPath || window.location.pathname,
                `?${params.toString()}`,
                '',
              )
            ) {
              return;
            }
          }
          setError(pluginOAuthCallbackError(code));
        });
    }

    return () => {
      mounted = false;
      unsubscribe();
      window.removeEventListener('storage', onStorage);
    };
  }, [navigate]);

  return (
    <main className="max-w-xl mx-auto px-4 py-16 text-[#1a0e08] v3-space-y-5">
      <h1 className="font-sans text-2xl font-semibold tracking-tight text-[#1a0e08] dark:text-white">
        Kết nối OAuth 2.0
      </h1>
      {error ? (
        <p role="alert">{error}</p>
      ) : (
        <p role="status">Đang hoàn tất kết nối OAuth 2.0…</p>
      )}
      <a
        href="/settings#external-connectors"
        onClick={(event) => {
          event.preventDefault();
          navigate('/settings#external-connectors', true);
        }}
        className="text-[#FF5701] underline"
      >
        Về Kết nối dịch vụ
      </a>
    </main>
  );
}
