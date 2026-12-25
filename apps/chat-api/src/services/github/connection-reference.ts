import { decryptCredentials } from '@wap/tool-adapters';
import type { PlanConnections } from '@wap/tool-schemas';
import type { CredentialRepo } from '../../db/repositories/credential-repo.js';
import type { GitHubTeamRepo, GitHubTeamRepoItem } from '../../db/repositories/github-team-repo.js';
import type { GitHubTokenManager } from './token-manager.js';
import { GitHubOAuthError, type GitHubOAuthClient } from './oauth-client.js';
import { filterGitHubMemberRepos } from './repository-identity.js';

export type GitHubLookupStatus =
  | 'not_connected'
  | 'reconnect_required'
  | 'needs_scope'
  | 'needs_membership'
  | 'unavailable'
  | 'connected';

export interface GitHubConnectionLookupResult {
  status: GitHubLookupStatus;
  connection?: NonNullable<PlanConnections['github']>;
  teamRepos: GitHubTeamRepoItem[];
  memberRepos: GitHubTeamRepoItem[];
}

export function createGitHubConnectionLookup(deps: {
  credentialRepo: CredentialRepo;
  teamRepo: GitHubTeamRepo;
  encryptionKey: string;
  tokens: GitHubTokenManager;
  client: GitHubOAuthClient;
}) {
  return async (userId: string, scopeId?: string): Promise<GitHubConnectionLookupResult> => {
    const resolvedScopeId =
      scopeId === undefined
        ? userId
          ? `personal:${userId}`
          : undefined
        : typeof scopeId === 'string' && scopeId.trim() && scopeId.trim().toLowerCase() !== 'default'
          ? scopeId.trim()
          : undefined;
    const scope = resolvedScopeId ? await deps.teamRepo.get(resolvedScopeId) : null;
    const teamRepos = scope?.repos ?? [];

    const record = await deps.credentialRepo.getPersonalConnectionStatus('github', userId);
    if (!record) {
      return { status: 'not_connected', teamRepos, memberRepos: [] };
    }
    if (record.status !== 'active') {
      return { status: 'reconnect_required', teamRepos, memberRepos: [] };
    }

    let accessToken: string | undefined;
    let refreshToken: string | undefined;
    let githubUserId: string | undefined;
    let login: string | undefined;
    try {
      const config = decryptCredentials(record.config, deps.encryptionKey);
      accessToken = config.accessToken;
      refreshToken = typeof config.refreshToken === 'string' ? config.refreshToken : undefined;
      githubUserId = config.githubUserId;
      login = config.login;
    } catch {
      return { status: 'reconnect_required', teamRepos, memberRepos: [] };
    }

    if (!accessToken || !githubUserId || !login) {
      return { status: 'reconnect_required', teamRepos, memberRepos: [] };
    }

    if (!scope || scope.repos.length === 0) {
      return { status: 'needs_scope', teamRepos: [], memberRepos: [] };
    }

    try {
      const provider = deps.tokens.forConnection(userId, record.id, { accessToken, refreshToken });
      const liveAccessToken = await provider.getAccessToken({ signal: AbortSignal.timeout(10_000) });
      const fetchRepos = (deps.client as any).repos ?? (deps.client as any).repositories;
      const callerRepos: any[] = await fetchRepos.call(
        deps.client,
        liveAccessToken,
        AbortSignal.timeout(10_000),
      );
      const memberRepos = filterGitHubMemberRepos(scope.repos, callerRepos);

      if (memberRepos.length === 0) {
        return { status: 'needs_membership', teamRepos, memberRepos: [] };
      }

      return {
        status: 'connected',
        connection: {
          credentialId: record.id,
          githubUserId,
          login,
          repos: memberRepos.map((r) => r.fullName),
        },
        teamRepos,
        memberRepos,
      };
    } catch (err) {
      if (
        (err instanceof GitHubOAuthError && err.kind === 'invalid_grant') ||
        (err as any)?.category === 'AUTH_ERROR'
      ) {
        await deps.credentialRepo.markReconnectRequired('github', userId, record.id).catch(() => {});
        return { status: 'reconnect_required', teamRepos, memberRepos: [] };
      }
      return { status: 'unavailable', teamRepos, memberRepos: [] };
    }
  };
}
