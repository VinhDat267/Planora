import {
  canonicalizeJsonValue,
  isPlainObject,
  type GenericConnectionBinding,
  type GenericDigestConfigV1,
  type GenericDigestSourceEntry,
  type ServicePlugin,
} from '@wap/tool-schemas';
import {
  resolveNativePluginBinding,
  type GenericDigestBindingPurpose,
  type GenericDigestBindingResolution,
  type GenericDigestBindingResolver,
  type GenericDigestDestinationBindingContext,
  type GenericDigestSourceBindingContext,
} from './generic-digest-candidate.js';

export type GenericDigestTargetResolution =
  | { ok: true; target: Record<string, unknown> }
  | { ok: false; reason: string; transient?: true };

export interface GenericDigestTargetResolverContext {
  userId: string;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  plugin: ServicePlugin;
  binding: GenericConnectionBinding;
  purpose: GenericDigestBindingPurpose;
  request: string;
  services: readonly string[];
  existingDestination?: GenericDigestConfigV1['destination'];
  signal?: AbortSignal;
}

export type GenericDigestTargetResolver = (
  ctx: GenericDigestTargetResolverContext,
) => Promise<GenericDigestTargetResolution>;

export type GenericDigestSourceParamsResolution =
  | { ok: true; params: Record<string, unknown> }
  | { ok: false; reason: string; transient?: true };

export interface GenericDigestSourceParamsResolverContext {
  userId: string;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  plugin: ServicePlugin;
  binding: GenericConnectionBinding;
  purpose: GenericDigestBindingPurpose;
  request: string;
  services: readonly string[];
  existingEntry?: GenericDigestSourceEntry;
  signal?: AbortSignal;
}

export type GenericDigestSourceParamsResolver = (
  ctx: GenericDigestSourceParamsResolverContext,
) => Promise<GenericDigestSourceParamsResolution>;

export interface CreateGenericDigestBindingResolverDeps {
  destinationTargetResolvers?: ReadonlyMap<string, GenericDigestTargetResolver>;
  sourceParamsResolvers?: ReadonlyMap<string, GenericDigestSourceParamsResolver>;
  requiredSourceResolverPluginIds?: ReadonlySet<string>;
}

function canonicalRecordEquals(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  try {
    return (
      JSON.stringify(canonicalizeJsonValue(a)) ===
      JSON.stringify(canonicalizeJsonValue(b))
    );
  } catch {
    return false;
  }
}

function normalizeAndValidateSourceParams(
  plugin: ServicePlugin,
  rawParams: Record<string, unknown>,
  preserveOriginalOnVerify: boolean,
): { ok: true; params: Record<string, unknown> } | { ok: false; reason: string } {
  const sourceCap = plugin.digestSource;
  if (!sourceCap) {
    return { ok: false, reason: `Nguồn '${plugin.id}' chưa hỗ trợ lịch tổng hợp tự động (digestSource).` };
  }
  let candidate = rawParams;
  if (!preserveOriginalOnVerify && typeof sourceCap.normalizeParams === 'function') {
    try {
      const normalized = sourceCap.normalizeParams(rawParams);
      if (!isPlainObject(normalized)) {
        return { ok: false, reason: `Tham số nguồn '${plugin.id}' sau chuẩn hóa không hợp lệ.` };
      }
      candidate = normalized;
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : `Không thể chuẩn hóa tham số nguồn '${plugin.id}'.`,
      };
    }
  }
  if (typeof sourceCap.validateParams === 'function') {
    let errMsg: string | null | undefined;
    try {
      errMsg = sourceCap.validateParams(candidate);
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    if (errMsg !== null && errMsg !== undefined) {
      return {
        ok: false,
        reason: typeof errMsg === 'string' && errMsg.trim() ? errMsg : `Tham số nguồn '${plugin.id}' không hợp lệ.`,
      };
    }
  }
  return { ok: true, params: candidate };
}

function normalizeAndValidateDestinationTarget(
  plugin: ServicePlugin,
  rawTarget: Record<string, unknown>,
  preserveOriginalOnVerify: boolean,
): { ok: true; target: Record<string, unknown> } | { ok: false; reason: string } {
  const destCap = plugin.digestDestination;
  if (!destCap) {
    return { ok: false, reason: `Dịch vụ đích '${plugin.id}' chưa hỗ trợ nhận lịch tổng hợp tự động (digestDestination).` };
  }
  let candidate = rawTarget;
  if (!preserveOriginalOnVerify && typeof destCap.normalizeTarget === 'function') {
    try {
      const normalized = destCap.normalizeTarget(rawTarget);
      if (!isPlainObject(normalized)) {
        return { ok: false, reason: `Đích nhận '${plugin.id}' sau chuẩn hóa không hợp lệ.` };
      }
      candidate = normalized;
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : `Không thể chuẩn hóa đích nhận '${plugin.id}'.`,
      };
    }
  }
  if (typeof destCap.validateTarget === 'function') {
    let errMsg: string | null | undefined;
    try {
      errMsg = destCap.validateTarget(candidate);
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    if (errMsg !== null && errMsg !== undefined) {
      return {
        ok: false,
        reason: typeof errMsg === 'string' && errMsg.trim() ? errMsg : `Đích nhận '${plugin.id}' không hợp lệ.`,
      };
    }
  }
  return { ok: true, target: candidate };
}

/**
 * Creates the server-owned `GenericDigestBindingResolver` for V1 digests.
 * - Always resolves trusted bindings via `resolveNativePluginBinding`.
 * - Separates creation/edit target selection (`purpose: 'select'`) from
 *   pinned target verification (`purpose: 'verify'`).
 * - Never auto-selects pilot source scopes and never substitutes destinations.
 */
export function createGenericDigestBindingResolver(
  deps: CreateGenericDigestBindingResolverDeps = {},
): GenericDigestBindingResolver {
  const destinationTargetResolvers = deps.destinationTargetResolvers;
  const sourceParamsResolvers = deps.sourceParamsResolvers;
  const requiredSourceResolverPluginIds = deps.requiredSourceResolverPluginIds;

  return {
    async resolveSource(
      ctx: GenericDigestSourceBindingContext,
    ): Promise<GenericDigestBindingResolution> {
      const bindingRes = await resolveNativePluginBinding(
        ctx.plugin,
        {
          userId: ctx.userId,
          workspaceMode: ctx.workspaceMode,
          workspaceId: ctx.workspaceId,
          signal: ctx.signal,
        },
        ctx.existingEntry?.binding,
      );
      if (!bindingRes.ok) return bindingRes;

      const purpose: GenericDigestBindingPurpose =
        ctx.purpose ?? (ctx.existingEntry ? 'verify' : 'select');

      const sourceResolver = sourceParamsResolvers?.get(ctx.plugin.id);
      if (purpose === 'verify') {
        if (!ctx.existingEntry) {
          return {
            ok: false,
            reason: `Thiếu cấu hình nguồn đã duyệt cho '${ctx.plugin.id}'.`,
          };
        }
        if (sourceResolver) {
          const verified = await sourceResolver({
            userId: ctx.userId,
            workspaceMode: ctx.workspaceMode,
            workspaceId: ctx.workspaceId,
            plugin: ctx.plugin,
            binding: bindingRes.binding,
            purpose: 'verify',
            request: ctx.request,
            services: ctx.services,
            existingEntry: ctx.existingEntry,
            signal: ctx.signal,
          });
          if (!verified.ok) return verified;
          if (!canonicalRecordEquals(verified.params, ctx.existingEntry.params)) {
            return {
              ok: false,
              reason: `Tham số nguồn '${ctx.plugin.id}' đã thay đổi so với cấu hình đã duyệt.`,
            };
          }
        } else if (requiredSourceResolverPluginIds?.has(ctx.plugin.id)) {
          return {
            ok: false,
            reason: `Thiếu bộ kiểm tra phạm vi cho nguồn '${ctx.plugin.id}'.`,
          };
        }
        const checked = normalizeAndValidateSourceParams(
          ctx.plugin,
          ctx.existingEntry.params,
          true,
        );
        if (!checked.ok) return checked;
        return {
          ok: true,
          binding: bindingRes.binding,
          params: ctx.existingEntry.params,
        };
      }

      let rawParams: Record<string, unknown>;
      if (sourceResolver) {
        const res = await sourceResolver({
          userId: ctx.userId,
          workspaceMode: ctx.workspaceMode,
          workspaceId: ctx.workspaceId,
          plugin: ctx.plugin,
          binding: bindingRes.binding,
          purpose,
          request: ctx.request,
          services: ctx.services,
          ...(ctx.existingEntry ? { existingEntry: ctx.existingEntry } : {}),
          signal: ctx.signal,
        });
        if (!res.ok) return res;
        rawParams = res.params;
      } else {
        // Never auto-select pilot repos/boards when no explicit source resolver is provided.
        rawParams = ctx.existingEntry?.params ?? {};
      }

      const checked = normalizeAndValidateSourceParams(ctx.plugin, rawParams, false);
      if (!checked.ok) return checked;
      return {
        ok: true,
        binding: bindingRes.binding,
        params: checked.params,
      };
    },

    async resolveDestination(
      ctx: GenericDigestDestinationBindingContext,
    ): Promise<GenericDigestBindingResolution> {
      const bindingRes = await resolveNativePluginBinding(
        ctx.plugin,
        {
          userId: ctx.userId,
          workspaceMode: ctx.workspaceMode,
          workspaceId: ctx.workspaceId,
          signal: ctx.signal,
        },
        ctx.existingDestination?.binding,
      );
      if (!bindingRes.ok) return bindingRes;

      const purpose: GenericDigestBindingPurpose =
        ctx.purpose ?? (ctx.existingDestination ? 'verify' : 'select');

      if (purpose === 'verify' && !ctx.existingDestination) {
        return {
          ok: false,
          reason: `Thiếu cấu hình đích đã duyệt cho '${ctx.plugin.id}'.`,
        };
      }

      const targetResolver = destinationTargetResolvers?.get(ctx.plugin.id);
      let rawTarget: Record<string, unknown>;
      if (targetResolver) {
        const res = await targetResolver({
          userId: ctx.userId,
          workspaceMode: ctx.workspaceMode,
          workspaceId: ctx.workspaceId,
          plugin: ctx.plugin,
          binding: bindingRes.binding,
          purpose,
          request: ctx.request,
          services: ctx.services,
          ...(ctx.existingDestination ? { existingDestination: ctx.existingDestination } : {}),
          signal: ctx.signal,
        });
        if (!res.ok) return res;
        rawTarget = res.target;
      } else if (purpose === 'verify') {
        rawTarget = ctx.existingDestination!.target;
      } else {
        rawTarget = ctx.existingDestination?.target ?? {};
      }

      const checked = normalizeAndValidateDestinationTarget(
        ctx.plugin,
        rawTarget,
        purpose === 'verify',
      );
      if (!checked.ok) return checked;

      if (
        purpose === 'verify' &&
        ctx.existingDestination &&
        !canonicalRecordEquals(checked.target, ctx.existingDestination.target)
      ) {
        return {
          ok: false,
          reason: `Đích nhận '${ctx.plugin.id}' đã thay đổi so với đích đã duyệt.`,
        };
      }

      return {
        ok: true,
        binding: bindingRes.binding,
        target: checked.target,
      };
    },
  };
}
