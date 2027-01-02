import { createHash } from 'node:crypto';
import {
  encryptCredentials,
  type AddressPolicyConfig,
  type SafeHttpClient,
  type StepError,
} from '@wap/tool-adapters';
import { GITHUB_SERVICE } from '@wap/tool-schemas';
import type { GitHubOAuthConfig } from '../../../config/env.js';
import type { CredentialRepo } from '../../../db/repositories/credential-repo.js';
import type { WorkspaceRepo } from '../../../db/repositories/workspace-repo.js';
import type {
  NativePluginOAuthCallbackContext,
  NativePluginOAuthHandler,
  NativePluginOAuthStartContext,
} from '../../../routes/connections/plugin-oauth.js';
import { canonicalJson } from '../../external/policy.js';
import { GitHubOAuthClient } from '../../github/oauth-client.js';
import type { GitHubTokenManager } from '../../github/token-manager.js';
import { PluginOAuthError } from '../oauth-engine.js';
import {
  createSafeFetchForNativeOAuth,
  mapProviderUserInfoError,
} from './oauth-http-adapter.js';

const SERVICE_ID = GITHUB_SERVICE.id;
const CONVERSATION_RETURN_RE =
  /^\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export interface GitHubOAuthDeps {
  oauth: GitHubOAuthConfig;
  credentialRepo: CredentialRepo;
  workspaceRepo?: Pick<WorkspaceRepo, 'findMember'>;
  encryptionKey: string;
  githubTokens?: Pick<GitHubTokenManager, 'clear'>;
  onConnectionChanged?: (userId: string) => void;
  conversationOwner?: (conversationId: string) => Promise<string | null>;
  httpClient?: SafeHttpClient;
  addressPolicy?: AddressPolicyConfig;
  fetchFn?: typeof fetch;
  clock?: () => number;
}

export function computeGitHubOAuthConfigHash(oauth: GitHubOAuthConfig): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        authorizationUrl: oauth.authorizationUrl,
        tokenUrl: oauth.tokenUrl,
        apiBaseUrl: oauth.apiBaseUrl,
        clientId: oauth.clientId,
        scope: oauth.scope,
      }),
    )
    .digest('hex');
}

function parseScopes(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return [...new Set(raw.trim().split(/\s+/).filter(Boolean))];
}

function extractSafeHosts(oauth: GitHubOAuthConfig) {
  return {
    authorizeHost: new URL(oauth.authorizationUrl).host.toLowerCase(),
    tokenHost: new URL(oauth.tokenUrl).host.toLowerCase(),
    apiHost: new URL(oauth.apiBaseUrl).host.toLowerCase(),
  };
}

export function createGitHubOAuthHandler(deps: GitHubOAuthDeps): NativePluginOAuthHandler {
  const clock = deps.clock ?? Date.now;
  const expectedIssuer = new URL(deps.oauth.authorizationUrl).origin;
  const authConfigHash = computeGitHubOAuthConfigHash(deps.oauth);
  const scopes = parseScopes(deps.oauth.scope);
  const hosts = extractSafeHosts(deps.oauth);

  const resolveReturnTo = async (rawReturnTo: unknown, userId: string): Promise<string | null> => {
    if (rawReturnTo === undefined || rawReturnTo === null) return null;
    if (typeof rawReturnTo !== 'string') {
      throw new PluginOAuthError(400, 'RETURN_TO_INVALID', 'Invalid returnTo target.', {
        requestSent: false,
      });
    }
    const trimmed = rawReturnTo.trim();
    if (trimmed === '/settings' || trimmed === '/settings#github') {
      return trimmed;
    }
    const convMatch = CONVERSATION_RETURN_RE.exec(trimmed);
    if (convMatch && deps.conversationOwner) {
      const convId = convMatch[1]!.toLowerCase();
      const ownerId = await deps.conversationOwner(convId);
      if (ownerId && ownerId.toLowerCase() === userId.toLowerCase()) {
        return `/c/${convId}`;
      }
    }
    throw new PluginOAuthError(400, 'RETURN_TO_INVALID', 'Invalid returnTo target.', {
      requestSent: false,
    });
  };

  return {
    async start(ctx: NativePluginOAuthStartContext) {
      const returnTo = await resolveReturnTo(ctx.body.returnTo, ctx.userId);
      const workspaceMode: 'personal' | 'organization' =
        ctx.workspaceMode === 'organization' ? 'organization' : 'personal';
      const workspaceId = workspaceMode === 'organization' ? ctx.workspaceId : null;

      if (workspaceMode === 'organization') {
        if (!workspaceId) {
          throw new PluginOAuthError(400, 'INVALID_WORKSPACE_ID', 'Organization workspace ID is required.', {
            requestSent: false,
          });
        }
        if (deps.workspaceRepo) {
          const member = await deps.workspaceRepo.findMember(workspaceId, ctx.userId);
          if (!member || member.status !== 'active') {
            throw new PluginOAuthError(403, 'WORKSPACE_ACCESS_DENIED', 'Active workspace membership is required.', {
              requestSent: false,
            });
          }
        }
      }

      const expectedEpoch = await deps.credentialRepo.getNativeGrantEpoch(SERVICE_ID, ctx.userId);
      const started = await ctx.oauthEngine.startAuthorization({
        pluginId: SERVICE_ID,
        connectorId: null,
        workspaceMode,
        workspaceId,
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        authorizationUrl: deps.oauth.authorizationUrl,
        tokenUrl: deps.oauth.tokenUrl,
        clientId: deps.oauth.clientId,
        scopes,
        issuerVerificationMode: 'dedicated_redirect_uri',
        expectedIssuer,
        authConfigHash,
        authConfigVersion: 1,
        expectedGrantIdentityVersion: expectedEpoch,
        existingBrowserCookie: ctx.existingBrowserCookie,
        returnTo,
      });

      return {
        authorizationUrl: started.authorizationUrl,
        stateExpiresAt: started.expiresAt.toISOString(),
        issuerVerificationMode: 'dedicated_redirect_uri' as const,
        redirectUri: started.redirectUri,
        setCookieHeader: started.setCookieHeader,
        hosts,
      };
    },

    async handleCallback(ctx: NativePluginOAuthCallbackContext) {
      const { verifiedState } = ctx;
      if (verifiedState.plugin_id !== SERVICE_ID || verifiedState.connector_id !== null) {
        throw new PluginOAuthError(
          400,
          'OAUTH_CALLBACK_ROUTE_MISMATCH',
          'OAuth callback state does not match native GitHub plugin.',
          { requestSent: false },
        );
      }

      if (verifiedState.auth_config_hash !== authConfigHash) {
        throw new PluginOAuthError(
          409,
          'CONNECTOR_CONFIG_CHANGED',
          'GitHub OAuth configuration changed before token exchange.',
          { requestSent: false },
        );
      }

      if (
        typeof verifiedState.expected_grant_identity_version !== 'number' ||
        !Number.isSafeInteger(verifiedState.expected_grant_identity_version) ||
        verifiedState.expected_grant_identity_version < 0
      ) {
        throw new PluginOAuthError(
          409,
          'OAUTH_GRANT_SUPERSEDED',
          'GitHub OAuth state is missing a valid grant epoch binding.',
          { requestSent: false },
        );
      }

      if (verifiedState.workspace_mode === 'organization' && deps.workspaceRepo) {
        if (!verifiedState.workspace_id) {
          throw new PluginOAuthError(403, 'WORKSPACE_ACCESS_DENIED', 'Organization workspace missing.', {
            requestSent: false,
          });
        }
        const member = await deps.workspaceRepo.findMember(verifiedState.workspace_id, ctx.userId);
        if (!member || member.status !== 'active') {
          throw new PluginOAuthError(403, 'WORKSPACE_ACCESS_DENIED', 'Active workspace membership is required.', {
            requestSent: false,
          });
        }
      }

      // Check epoch BEFORE spending an authorization code exchange against GitHub.
      const preEpoch = await deps.credentialRepo.getNativeGrantEpoch(SERVICE_ID, ctx.userId);
      if (preEpoch !== verifiedState.expected_grant_identity_version) {
        throw new PluginOAuthError(
          409,
          'OAUTH_GRANT_SUPERSEDED',
          'GitHub grant was disconnected or superseded before token exchange.',
          { requestSent: false },
        );
      }

      const tokenRes = await ctx.oauthEngine.exchangeAuthorizationCode({
        verifiedState,
        code: ctx.code,
        tokenUrl: deps.oauth.tokenUrl,
        clientId: deps.oauth.clientId,
        clientSecret: deps.oauth.clientSecret,
        tokenEndpointAuthMethod: 'client_secret_post',
        signal: ctx.signal,
      });

      let capturedStepError: StepError | undefined;
      const safeFetch = createSafeFetchForNativeOAuth({
        httpClient: deps.httpClient,
        addressPolicy: deps.addressPolicy,
        fetchFn: deps.fetchFn,
        onStepError: (err) => {
          capturedStepError = err;
        },
      });
      const userClient = new GitHubOAuthClient(deps.oauth, safeFetch);
      let ghUser;
      try {
        ghUser = await userClient.user(tokenRes.accessToken, ctx.signal);
      } catch (err) {
        throw mapProviderUserInfoError(err, capturedStepError);
      }
      const nowMs = clock();
      const encrypted = encryptCredentials(
        {
          accessToken: tokenRes.accessToken,
          ...(tokenRes.refreshToken ? { refreshToken: tokenRes.refreshToken } : {}),
          ...(tokenRes.tokenExpiresAt
            ? {
                tokenExpiresAt: tokenRes.tokenExpiresAt.toISOString(),
                accessTokenExpiresAt: tokenRes.tokenExpiresAt.getTime(),
              }
            : {}),
          githubUserId: ghUser.id,
          login: ghUser.login,
          connectedAt: new Date(nowMs).toISOString(),
        },
        deps.encryptionKey,
      );

      const saved = await deps.credentialRepo.saveNativeOAuthGrantAtomic({
        service: SERVICE_ID,
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        workspaceMode: verifiedState.workspace_mode,
        workspaceId:
          verifiedState.workspace_mode === 'organization' ? verifiedState.workspace_id : null,
        config: encrypted,
        expectedEpoch: verifiedState.expected_grant_identity_version,
        now: new Date(nowMs),
      });

      if (!saved.ok) {
        if (saved.code === 'INVALID_SESSION') {
          throw new PluginOAuthError(401, 'INVALID_SESSION', 'Authentication session is no longer active.', {
            requestSent: true,
          });
        }
        if (saved.code === 'WORKSPACE_ACCESS_DENIED') {
          throw new PluginOAuthError(403, 'WORKSPACE_ACCESS_DENIED', 'Active workspace membership is required.', {
            requestSent: true,
          });
        }
        throw new PluginOAuthError(
          409,
          'OAUTH_GRANT_SUPERSEDED',
          'GitHub grant was disconnected or superseded before callback commit.',
          { requestSent: true },
        );
      }

      deps.githubTokens?.clear?.(ctx.userId);
      deps.onConnectionChanged?.(ctx.userId);

      return {
        ok: true,
        status: 'active',
        pluginId: SERVICE_ID,
        credentialId: saved.row.id,
        login: ghUser.login,
        returnTo: verifiedState.return_to ?? '/settings#github',
      };
    },
  };
}
