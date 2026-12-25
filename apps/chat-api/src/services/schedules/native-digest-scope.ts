import { GITHUB_SERVICE } from '@wap/tool-schemas';
import type { VerifyGenericDigestLocalInTxFn } from './generic-digest-authority.js';

const GITHUB_ID = GITHUB_SERVICE.id;

function deriveScopeId(
  workspaceMode: 'personal' | 'organization',
  userId: string,
  workspaceId: string | null,
): string | null {
  if (workspaceMode === 'organization') {
    return typeof workspaceId === 'string' && workspaceId.trim() ? workspaceId.trim() : null;
  }
  return typeof userId === 'string' && userId.trim() ? `personal:${userId.trim()}` : null;
}

interface PinnedRepoEntry {
  repoId: string;
  fullName: string;
}

function readPinnedGitHubRepos(source: {
  binding?: { metadata?: Record<string, unknown> };
  params?: Record<string, unknown>;
}): { fullNames: string[]; repoIdByFullName: Map<string, string> } | null {
  const rawRepos = source.params?.repos;
  if (!Array.isArray(rawRepos) || rawRepos.length === 0) {
    return null;
  }
  const fullNames: string[] = [];
  for (const r of rawRepos) {
    if (typeof r !== 'string' || !r.trim()) return null;
    fullNames.push(r.trim().toLowerCase());
  }

  const repoIdByFullName = new Map<string, string>();
  const rawEntries = source.binding?.metadata?.repoEntries;
  if (Array.isArray(rawEntries)) {
    for (const entry of rawEntries as PinnedRepoEntry[]) {
      if (
        entry &&
        typeof entry.fullName === 'string' &&
        entry.fullName.trim() &&
        entry.repoId !== undefined &&
        entry.repoId !== null &&
        String(entry.repoId).trim()
      ) {
        repoIdByFullName.set(entry.fullName.trim().toLowerCase(), String(entry.repoId).trim());
      }
    }
  }
  return { fullNames, repoIdByFullName };
}

/**
 * In-TX local scope verification for native digest sources (zero HTTP).
 * Acquires FOR SHARE locks in deterministic (pluginId, scopeId) order, always
 * locking parent scope row BEFORE child resource rows to match writer order.
 */
export function createVerifyNativeDigestScopeInTx(): VerifyGenericDigestLocalInTxFn {
  return async (client, ctx) => {
    const scopeId = deriveScopeId(ctx.workspaceMode, ctx.userId, ctx.workspaceId);
    if (!scopeId) {
      return {
        ok: false,
        code: 'REAUTHORIZATION_REQUIRED',
        reason: 'Không xác định được phạm vi workspace hợp lệ cho nguồn bản tin.',
      };
    }

    const sortedSources = [...ctx.config.sources].sort(
      (a, b) => a.pluginId.localeCompare(b.pluginId) || scopeId.localeCompare(scopeId),
    );

    for (const source of sortedSources) {
      if (source.pluginId === GITHUB_ID) {
        const pinned = readPinnedGitHubRepos(source);
        if (!pinned) {
          return {
            ok: false,
            code: 'REAUTHORIZATION_REQUIRED',
            reason: 'Danh sách repository GitHub đã ghim không hợp lệ.',
          };
        }

        // 1. Lock parent scope row FOR SHARE
        const parentRes = await client.query<{ id: string }>(
          'SELECT id FROM github_team_scope WHERE id = $1 FOR SHARE',
          [scopeId],
        );
        if ((parentRes.rowCount ?? 0) === 0) {
          return {
            ok: false,
            code: 'REAUTHORIZATION_REQUIRED',
            reason: 'Phạm vi repository GitHub đã bị gỡ hoặc thay đổi. Vui lòng duyệt lại lịch.',
          };
        }

        // 2. Lock child repo rows FOR SHARE in deterministic order
        const reposRes = await client.query<{ repo_id: string; full_name: string }>(
          `SELECT repo_id, full_name
           FROM github_team_repos
           WHERE scope_id = $1
           ORDER BY repo_id ASC, full_name ASC
           FOR SHARE`,
          [scopeId],
        );

        const activeByFullName = new Map<string, string>();
        for (const row of reposRes.rows) {
          activeByFullName.set(String(row.full_name).trim().toLowerCase(), String(row.repo_id).trim());
        }

        for (const fullNameLower of pinned.fullNames) {
          const activeRepoId = activeByFullName.get(fullNameLower);
          if (!activeRepoId) {
            return {
              ok: false,
              code: 'REAUTHORIZATION_REQUIRED',
              reason: `Repository GitHub '${fullNameLower}' đã bị rút khỏi phạm vi được phép.`,
            };
          }
          const pinnedRepoId = pinned.repoIdByFullName.get(fullNameLower);
          if (pinnedRepoId && activeRepoId !== pinnedRepoId) {
            return {
              ok: false,
              code: 'REAUTHORIZATION_REQUIRED',
              reason: `Repository GitHub '${fullNameLower}' đã bị thay đổi ID (${pinnedRepoId} -> ${activeRepoId}). Vui lòng duyệt lại lịch.`,
            };
          }
        }
      }
    }

    return { ok: true };
  };
}
