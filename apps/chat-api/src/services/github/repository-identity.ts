import type { GitHubTeamRepoItem } from '../../db/repositories/github-team-repo.js';

export type LiveRepoIdentity = {
  id?: string | number | null;
  fullName?: string | null;
  member?: boolean;
};

/**
 * Matches scoped GitHub repositories against live accessible repositories by requiring
 * both repository ID (stringified) and case-insensitive fullName on the SAME live record
 * with active membership (`member !== false`). Records missing either identifier are excluded.
 */
export function filterGitHubMemberRepos<
  T extends Pick<GitHubTeamRepoItem, 'repoId' | 'fullName'>,
>(
  scope: readonly T[],
  live: readonly LiveRepoIdentity[],
): T[] {
  const verifiedPairs = new Set<string>();
  for (const repo of live) {
    if (!repo || repo.member === false) continue;
    const id = repo.id !== undefined && repo.id !== null ? String(repo.id).trim() : '';
    const fullName = typeof repo.fullName === 'string' ? repo.fullName.trim().toLowerCase() : '';
    if (!id || !fullName) continue;
    verifiedPairs.add(`${id}\0${fullName}`);
  }
  return scope.filter((item) => {
    const id = item?.repoId !== undefined && item?.repoId !== null ? String(item.repoId).trim() : '';
    const fullName = typeof item?.fullName === 'string' ? item.fullName.trim().toLowerCase() : '';
    if (!id || !fullName) return false;
    return verifiedPairs.has(`${id}\0${fullName}`);
  });
}
