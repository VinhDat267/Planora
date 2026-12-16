import type { DiscoveredTool } from '@wap/tool-schemas';
import { StepError } from '../base-adapter.js';
import {
  assertNoSecretQueryParams,
  redactUrlForLog,
  validateConnectorUrl,
  type AddressPolicyConfig,
} from '../http/address-policy.js';
import type {
  SafeHttpClient,
  SafeHttpRequestInit,
  SafeHttpResponse,
} from '../http/safe-http-client.js';
import { applyStaticExternalAuth, type ExternalCredentialProvider } from './auth.js';

export interface ExternalDiscoverResult {
  tools: DiscoveredTool[];
  truncated: boolean;
}

export interface ExternalDriver {
  discover(signal: AbortSignal): Promise<ExternalDiscoverResult>;
  invoke(tool: DiscoveredTool, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

export interface ExternalDriverOptions {
  httpClient: SafeHttpClient;
  credentialProvider: ExternalCredentialProvider;
  addressPolicy?: AddressPolicyConfig;
}

export interface AuthorizedExternalRequestOptions {
  url: URL | string;
  method?: string;
  headers?: HeadersInit;
  body?: SafeHttpRequestInit['body'];
  signal: AbortSignal;
  effect: 'read' | 'write';
  forbidAnyQuery?: boolean;
  skipSecretQueryCheck?: boolean;
  timeoutMs?: number;
  rateLimitKey?: string;
}

export interface AuthorizedExternalResponse extends SafeHttpResponse {
  redactedTargetUrl: string;
}

/**
 * Shared fail-closed base driver that binds `SafeHttpClient`, `validateConnectorUrl`,
 * `assertNoSecretQueryParams`, `ExternalCredentialProvider`, and `applyStaticExternalAuth`.
 */
export abstract class BaseExternalDriver implements ExternalDriver {
  protected readonly httpClient: SafeHttpClient;
  protected readonly credentialProvider: ExternalCredentialProvider;
  protected readonly addressPolicy?: AddressPolicyConfig;

  constructor(options: ExternalDriverOptions) {
    if (!options?.httpClient || typeof options.httpClient.request !== 'function') {
      throw new Error('ExternalDriver requires a SafeHttpClient instance');
    }
    if (typeof options.credentialProvider !== 'function') {
      throw new Error('ExternalDriver requires an ExternalCredentialProvider function');
    }
    this.httpClient = options.httpClient;
    this.credentialProvider = options.credentialProvider;
    this.addressPolicy = options.addressPolicy;
  }

  abstract discover(signal: AbortSignal): Promise<ExternalDiscoverResult>;
  abstract invoke(
    tool: DiscoveredTool,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;

  protected async dispatchAuthorizedRequest(
    options: AuthorizedExternalRequestOptions,
  ): Promise<AuthorizedExternalResponse> {
    if (
      !options?.signal ||
      typeof options.signal.aborted !== 'boolean' ||
      typeof options.signal.addEventListener !== 'function'
    ) {
      throw new StepError({
        message: 'ExternalDriver requires an AbortSignal',
        category: 'VALIDATION',
        retryable: false,
        details: { requestSent: false },
      });
    }

    const validatedUrl = validateConnectorUrl(options.url, this.addressPolicy);
    const redactedUrl = redactUrlForLog(validatedUrl);

    if (!options.skipSecretQueryCheck) {
      assertNoSecretQueryParams(validatedUrl, { forbidAnyQuery: options.forbidAnyQuery });
    }

    let baseHeaders: Headers;
    try {
      baseHeaders = new Headers(options.headers);
    } catch {
      throw new StepError({
        message: `Invalid request headers for ${redactedUrl}`,
        category: 'VALIDATION',
        retryable: false,
        details: { requestSent: false, url: redactedUrl },
      });
    }

    if (options.signal.aborted) {
      throw new StepError({
        message: `External request aborted before credential lookup for ${redactedUrl}`,
        category: 'NETWORK',
        retryable: false,
        details: { requestSent: false, aborted: true, url: redactedUrl },
      });
    }

    let credential;
    try {
      credential = await this.credentialProvider(options.signal);
    } catch (err) {
      if (err instanceof StepError) {
        throw err;
      }
      throw new StepError({
        message: `Failed to resolve external connector credential for ${redactedUrl}`,
        category: 'AUTH_ERROR',
        code: 'CREDENTIAL_RESOLUTION_FAILED',
        retryable: false,
        details: { requestSent: false, code: 'CREDENTIAL_RESOLUTION_FAILED', url: redactedUrl },
      });
    }

    const { url: authedUrl, headers: authedHeaders, redactedTargetUrl } = applyStaticExternalAuth(
      validatedUrl,
      baseHeaders,
      credential,
    );

    const response = await this.httpClient.request(
      authedUrl,
      {
        method: options.method,
        headers: authedHeaders,
        body: options.body,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        rateLimitKey: options.rateLimitKey,
      },
      options.effect,
    );

    return {
      ...response,
      redactedTargetUrl,
    };
  }
}
