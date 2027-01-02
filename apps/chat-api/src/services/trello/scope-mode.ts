import type { PluginRuntimeContext, WorkspaceMode } from '@wap/tool-schemas';

export type TrelloActor = Pick<
  PluginRuntimeContext,
  'workspaceMode' | 'rawWorkspaceMode' | 'workspaceId'
>;

export function effectiveTrelloScopeMode(
  ctx: Pick<PluginRuntimeContext, 'workspaceMode' | 'rawWorkspaceMode'>,
): WorkspaceMode {
  if (ctx.workspaceMode === 'organization') {
    return 'organization';
  }
  if (ctx.workspaceMode === 'legacy') {
    return 'legacy';
  }
  if (ctx.workspaceMode === 'personal' && ctx.rawWorkspaceMode === 'legacy') {
    return 'legacy';
  }
  return 'personal';
}

export function trelloLookupScopeId(actor: TrelloActor, userId: string): string | null {
  const mode = effectiveTrelloScopeMode(actor);
  if (mode === 'organization') {
    if (typeof actor.workspaceId !== 'string') return null;
    const trimmed = actor.workspaceId.trim();
    if (!trimmed || trimmed.toLowerCase() === 'default') return null;
    return trimmed;
  }
  if (mode === 'legacy') {
    return 'default';
  }
  const trimmedUser = typeof userId === 'string' ? userId.trim() : '';
  return trimmedUser ? `personal:${trimmedUser}` : null;
}
