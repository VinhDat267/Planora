import { GITHUB_SERVICE, TRELLO_SERVICE } from '@wap/tool-schemas';
import type { VerifyGenericDigestLocalInTxFn } from './generic-digest-authority.js';

const GITHUB_ID = GITHUB_SERVICE.id;
const TRELLO_ID = TRELLO_SERVICE.id;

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

    const sortedSources = [...ctx.config.sources].sort((a, b) =>
      a.pluginId.localeCompare(b.pluginId),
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
          if (!pinnedRepoId) {
            return {
              ok: false,
              code: 'REAUTHORIZATION_REQUIRED',
              reason: `Thiếu định danh repository GitHub đã ghim cho '${fullNameLower}'. Vui lòng duyệt lại lịch.`,
            };
          }
          if (activeRepoId !== pinnedRepoId) {
            return {
              ok: false,
              code: 'REAUTHORIZATION_REQUIRED',
              reason: `Repository GitHub '${fullNameLower}' đã bị thay đổi ID (${pinnedRepoId} -> ${activeRepoId}). Vui lòng duyệt lại lịch.`,
            };
          }
        }
      } else if (source.pluginId === TRELLO_ID) {
        const rawBoardIds = source.params?.boardIds;
        if (!Array.isArray(rawBoardIds) || rawBoardIds.length === 0) {
          return {
            ok: false,
            code: 'REAUTHORIZATION_REQUIRED',
            reason: 'Danh sách bảng Trello đã ghim không hợp lệ.',
          };
        }
        const pinnedBoardIds: string[] = [];
        for (const id of rawBoardIds) {
          if (typeof id !== 'string' || !id.trim()) {
            return {
              ok: false,
              code: 'REAUTHORIZATION_REQUIRED',
              reason: 'Danh sách bảng Trello đã ghim không hợp lệ.',
            };
          }
          pinnedBoardIds.push(id.trim());
        }

        const pinnedTrelloWorkspaceId =
          typeof source.binding?.metadata?.trelloWorkspaceId === 'string' &&
          source.binding.metadata.trelloWorkspaceId.trim()
            ? source.binding.metadata.trelloWorkspaceId.trim()
            : undefined;
        if (!pinnedTrelloWorkspaceId) {
          return {
            ok: false,
            code: 'REAUTHORIZATION_REQUIRED',
            reason: 'Thiếu định danh không gian làm việc Trello đã ghim. Vui lòng duyệt lại lịch.',
          };
        }

        // 1. Lock parent scope row FOR SHARE (matches TrelloTeamRepo.replace lock order)
        const parentRes = await client.query<{ id: string; workspace_id: string }>(
          'SELECT id, workspace_id FROM trello_team_scope WHERE id = $1 FOR SHARE',
          [scopeId],
        );
        if ((parentRes.rowCount ?? 0) === 0) {
          return {
            ok: false,
            code: 'REAUTHORIZATION_REQUIRED',
            reason: 'Phạm vi bảng Trello đã bị gỡ hoặc thay đổi. Vui lòng duyệt lại lịch.',
          };
        }
        const activeWorkspaceId = String(parentRes.rows[0]!.workspace_id ?? '').trim();
        if (activeWorkspaceId !== pinnedTrelloWorkspaceId) {
          return {
            ok: false,
            code: 'REAUTHORIZATION_REQUIRED',
            reason: 'Không gian làm việc Trello đã thay đổi. Vui lòng duyệt lại lịch.',
          };
        }

        // 2. Lock child board rows FOR SHARE in deterministic order
        const boardsRes = await client.query<{ board_id: string; board_name: string }>(
          `SELECT board_id, board_name
           FROM trello_team_boards
           WHERE scope_id = $1
           ORDER BY board_id ASC, board_name ASC
           FOR SHARE`,
          [scopeId],
        );
        const activeBoardIds = new Set(boardsRes.rows.map((r) => String(r.board_id).trim()));
        for (const boardId of pinnedBoardIds) {
          if (!activeBoardIds.has(boardId)) {
            return {
              ok: false,
              code: 'REAUTHORIZATION_REQUIRED',
              reason: `Bảng Trello '${boardId}' đã bị rút khỏi phạm vi được phép.`,
            };
          }
        }
      }
    }

    return { ok: true };
  };
}
