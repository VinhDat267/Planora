import type { RefusalResourceBlock } from '../types';

type SheetRequirements = NonNullable<RefusalResourceBlock['sheetRequirements']>;
type SheetRequirementTarget = SheetRequirements['targets'][number];

function normalizeSheetRequirements(
  rawReqs: unknown,
  primaryResourceId: string | undefined,
  primaryMinAccess: 'read' | 'write',
): SheetRequirements {
  const incomplete: SheetRequirements = { complete: false, targets: [] };
  if (!rawReqs || typeof rawReqs !== 'object' || Array.isArray(rawReqs)) {
    return incomplete;
  }
  const obj = rawReqs as Record<string, unknown>;
  if (typeof obj.complete !== 'boolean' || !Array.isArray(obj.targets) || obj.targets.length === 0) {
    return incomplete;
  }

  const merged = new Map<string, 'read' | 'write'>();
  for (const entry of obj.targets) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return incomplete;
    }
    const item = entry as Record<string, unknown>;
    if (typeof item.resourceId !== 'string') return incomplete;
    const resourceId = item.resourceId.trim();
    if (!resourceId) return incomplete;
    if (item.requiredAccess !== 'read' && item.requiredAccess !== 'write') {
      return incomplete;
    }
    const prev = merged.get(resourceId);
    if (!prev || item.requiredAccess === 'write') {
      merged.set(resourceId, prev === 'write' ? 'write' : item.requiredAccess);
    }
  }

  const targets: SheetRequirementTarget[] = [...merged.entries()].map(
    ([resourceId, requiredAccess]) => ({ resourceId, requiredAccess }),
  );

  if (obj.complete) {
    if (!primaryResourceId) return incomplete;
    const primaryAccess = merged.get(primaryResourceId);
    if (!primaryAccess) return incomplete;
    if (primaryMinAccess === 'write' && primaryAccess !== 'write') {
      return incomplete;
    }
  }

  return { complete: obj.complete, targets };
}

/**
 * Shared validator for refusal `blockedResource` metadata across SSE streams,
 * persisted conversation history, and UI evaluation.
 * - Absent `sheetRequirements` preserves legacy/single-target semantics.
 * - Malformed `sheetRequirements` fails closed as `{ complete: false, targets: [] }`
 *   instead of dropping bad entries and accepting the rest.
 */
export function normalizeRefusalResourceBlock(rawBlock: unknown): RefusalResourceBlock | undefined {
  if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) {
    return undefined;
  }
  const raw = rawBlock as Record<string, unknown>;
  const serviceId = typeof raw.serviceId === 'string' ? raw.serviceId.trim() : '';
  if (!serviceId) return undefined;
  if (
    raw.issue !== 'out_of_scope' &&
    raw.issue !== 'read_only' &&
    raw.issue !== 'missing_write_scope'
  ) {
    return undefined;
  }
  const resourceId =
    typeof raw.resourceId === 'string' && raw.resourceId.trim()
      ? raw.resourceId.trim()
      : undefined;
  const requiredAccess =
    raw.requiredAccess === 'read' || raw.requiredAccess === 'write'
      ? raw.requiredAccess
      : undefined;

  const hasSheetRequirements =
    serviceId === 'mysheets' &&
    Object.hasOwn(raw, 'sheetRequirements') &&
    raw.sheetRequirements !== undefined;

  const primaryMinAccess: 'read' | 'write' =
    raw.issue === 'read_only' || requiredAccess !== 'read' ? 'write' : 'read';

  const sheetRequirements = hasSheetRequirements
    ? normalizeSheetRequirements(raw.sheetRequirements, resourceId, primaryMinAccess)
    : undefined;

  return {
    serviceId,
    ...(resourceId ? { resourceId } : {}),
    ...(requiredAccess ? { requiredAccess } : {}),
    ...(sheetRequirements ? { sheetRequirements } : {}),
    issue: raw.issue,
  };
}
