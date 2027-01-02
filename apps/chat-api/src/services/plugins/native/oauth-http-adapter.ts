import {
  SafeHttpClient,
  StepError,
  type AddressPolicyConfig,
} from '@wap/tool-adapters';
import { PluginOAuthError } from '../oauth-engine.js';

export interface NativeOAuthFetchAdapterOptions {
  httpClient?: SafeHttpClient;
  addressPolicy?: AddressPolicyConfig;
  fetchFn?: typeof fetch;
  onStepError?: (err: StepError) => void;
}

function normalizeHeaders(input?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (input instanceof Headers) {
    input.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(input)) {
    for (const [key, value] of input) {
      out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string') {
      out[key] = value;
    }
  }
  return out;
}

function toResponse(res: { status: number; headers: Headers; body: Uint8Array }): Response {
  const noBodyStatus = res.status === 204 || res.status === 205 || res.status === 304;
  return new Response(noBodyStatus ? null : Buffer.from(res.body), {
    status: res.status,
    headers: res.headers,
  });
}

/**
 * Adapts SafeHttpClient (SSRF / DNS-rebinding guarded) into a `fetch`-compatible function
 * for native OAuth provider userinfo lookups.
 */
export function createSafeFetchForNativeOAuth(
  options: NativeOAuthFetchAdapterOptions,
): typeof fetch {
  if (options.fetchFn) {
    return options.fetchFn;
  }
  if (!options.httpClient && !options.addressPolicy) {
    return fetch;
  }

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const parsedUrl = new URL(rawUrl);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = normalizeHeaders(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const signal =
      init?.signal ??
      (input instanceof Request ? input.signal : undefined) ??
      AbortSignal.timeout(15_000);

    const ownedClient = options.httpClient
      ? undefined
      : new SafeHttpClient({ policy: options.addressPolicy });
    const client = options.httpClient ?? ownedClient!;
    try {
      const res = await client.request(
        parsedUrl,
        {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          signal,
        },
        method === 'GET' || method === 'HEAD' ? 'read' : 'write',
      );
      return toResponse(res);
    } catch (err) {
      if (err instanceof StepError) {
        options.onStepError?.(err);
      }
      throw err;
    } finally {
      if (ownedClient) {
        await ownedClient.close().catch(() => {});
      }
    }
  }) as typeof fetch;
}

/**
 * Maps provider userinfo failures and captured SafeHttpClient StepErrors into
 * explicit HTTP 4xx/502 PluginOAuthError responses (never leaking 500 INTERNAL_ERROR).
 */
export function mapProviderUserInfoError(
  err: unknown,
  capturedStepError?: StepError,
): PluginOAuthError {
  if (err instanceof PluginOAuthError) {
    return err;
  }
  const stepErr = err instanceof StepError ? err : capturedStepError;
  if (stepErr) {
    const status =
      typeof stepErr.statusCode === 'number' &&
      stepErr.statusCode >= 400 &&
      stepErr.statusCode <= 599
        ? stepErr.statusCode
        : stepErr.category === 'RATE_LIMIT'
          ? 429
          : stepErr.category === 'AUTH_ERROR'
            ? 401
            : stepErr.category === 'VALIDATION'
              ? 403
              : 502;
    return new PluginOAuthError(
      status,
      stepErr.code || 'OAUTH_USERINFO_FAILED',
      stepErr.message || 'OAuth provider userinfo request failed.',
      { requestSent: true },
    );
  }
  if (err && typeof err === 'object' && 'kind' in err) {
    const kind = (err as { kind?: unknown }).kind;
    const status = (err as { status?: unknown }).status;
    if (status === 429) {
      return new PluginOAuthError(
        429,
        'OAUTH_RATE_LIMITED',
        'OAuth provider rate-limited userinfo lookup.',
        { requestSent: true },
      );
    }
    if (kind === 'invalid_grant' || kind === 'rejected') {
      const mappedStatus = status === 403 ? 403 : 401;
      return new PluginOAuthError(
        mappedStatus,
        'OAUTH_PROVIDER_REJECTED',
        'OAuth provider rejected userinfo request.',
        { requestSent: true },
      );
    }
  }
  return new PluginOAuthError(
    502,
    'OAUTH_USERINFO_FAILED',
    'OAuth provider userinfo request failed.',
    { requestSent: true },
  );
}
