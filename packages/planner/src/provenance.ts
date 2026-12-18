import {
  INTERNAL_PROVENANCE_KEYS,
  VALID_SOURCE_KINDS,
  canAutoRead,
  classifyToolSourceKind,
  isExternalToolName,
  normalizeProvenanceSet,
  sanitizeMetadataProvenance,
  type CanAutoReadOptions,
  type SourceKind,
} from '@wap/tool-schemas';
import type { PlanStep, PlannerResponse, ToolDefinition } from '@wap/tool-schemas';
import type { ChatMessage } from './types.js';

export {
  INTERNAL_PROVENANCE_KEYS,
  VALID_SOURCE_KINDS,
  canAutoRead,
  classifyToolSourceKind,
  isExternalToolName,
  normalizeProvenanceSet,
  sanitizeMetadataProvenance,
  type CanAutoReadOptions,
  type SourceKind,
};

export const TURN_PROVENANCE_SYMBOL = Symbol('wap.turnProvenance');
export const PLAN_APPROVAL_REQUIRED_STEP_IDS_SYMBOL = Symbol('wap.planApprovalRequiredStepIds');
export const DEFERRED_EXTERNAL_REPORT_SYMBOL = Symbol('wap.deferredExternalReportTarget');

export interface ProvenanceTaggedMessage extends ChatMessage {
  provenance?: SourceKind[] | null;
}

export interface ClassifyGatherBatchOptions extends CanAutoReadOptions {
  nativePluginIds?: ReadonlySet<string>;
  isExternalReadAllowed?: (tool: ToolDefinition) => boolean;
}

export interface RequiredApprovalsOptions {
  nativePluginIds?: ReadonlySet<string>;
  externalReadPolicyAllowed?: boolean;
  isExternalReadAllowed?: (tool: ToolDefinition) => boolean;
}

export interface UnresolvedExternalRef {
  stepId: string;
  referencedStepId: string;
  argPath: string;
  kind: 'ref' | 'template';
}

interface ExtractedStepReference {
  referencedStepId: string;
  argPath: string;
  kind: 'ref' | 'template';
}

function resolveExternalReadPolicyAllowed(
  toolDef: ToolDefinition,
  options?: RequiredApprovalsOptions | ClassifyGatherBatchOptions,
): boolean | undefined {
  if (!isExternalToolName(toolDef.name, toolDef.service)) {
    return options?.externalReadPolicyAllowed;
  }
  if (options?.externalReadPolicyAllowed === false) {
    return false;
  }
  if (options?.isExternalReadAllowed) {
    return options.isExternalReadAllowed(toolDef) === true;
  }
  return options?.externalReadPolicyAllowed === true;
}

function parseReferencedStepId(expr: string): string {
  const trimmed = expr.trim();
  if (!trimmed) return '';
  const dotIndex = trimmed.indexOf('.');
  const head = dotIndex === -1 ? trimmed : trimmed.slice(0, dotIndex);
  return head.replace(/\[.*$/, '').trim();
}

function collectStepReferences(
  rootValue: unknown,
  rootPath: string,
  out: ExtractedStepReference[],
): void {
  const stack: Array<{ value: unknown; path: string }> = [{ value: rootValue, path: rootPath }];
  const visited = new WeakSet<object>();

  while (stack.length > 0) {
    const { value, path } = stack.pop()!;
    if (value === null || typeof value !== 'object') {
      continue;
    }
    if (visited.has(value)) {
      continue;
    }
    visited.add(value);

    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) {
        stack.push({ value: value[i], path: `${path}[${i}]` });
      }
      continue;
    }
    if (!isPlainRecord(value)) {
      continue;
    }
    if (Object.hasOwn(value, '$ref') && typeof value.$ref === 'string') {
      const referencedStepId = parseReferencedStepId(value.$ref);
      if (referencedStepId) {
        out.push({ referencedStepId, argPath: path, kind: 'ref' });
      }
    }
    if (Object.hasOwn(value, '$template') && typeof value.$template === 'string') {
      for (const match of value.$template.matchAll(/\$\{([^}]+)\}/g)) {
        const referencedStepId = parseReferencedStepId(match[1] ?? '');
        if (referencedStepId) {
          out.push({ referencedStepId, argPath: path, kind: 'template' });
        }
      }
    }
    const entries = Object.entries(value);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [key, child] = entries[i]!;
      if (key === '$ref' || key === '$template') continue;
      stack.push({ value: child, path: `${path}.${key}` });
    }
  }
}

function toCatalogMap(
  catalog: ReadonlyMap<string, ToolDefinition> | readonly ToolDefinition[],
): ReadonlyMap<string, ToolDefinition> {
  return Array.isArray(catalog)
    ? new Map<string, ToolDefinition>(catalog.map((t) => [t.name, t]))
    : (catalog as ReadonlyMap<string, ToolDefinition>);
}

/**
 * Computes which step IDs require explicit user approval (`sideEffect` remains unchanged),
 * propagating source provenance transitively across both `dependsOn` and `$ref`/`$template`
 * edges in cycle-safe fixed-point order and failing closed on missing tools or disallowed policies.
 */
export function requiredApprovals(
  steps: readonly PlanStep[],
  catalog: ReadonlyMap<string, ToolDefinition> | readonly ToolDefinition[],
  contextSources: ReadonlySet<SourceKind> | Iterable<SourceKind>,
  options?: RequiredApprovalsOptions,
): ReadonlySet<string> {
  if (!Array.isArray(steps) || steps.length === 0) {
    return new Set<string>();
  }
  const catalogMap = toCatalogMap(catalog);
  const baseSources = new Set<SourceKind>();
  for (const kind of contextSources) {
    if (VALID_SOURCE_KINDS.has(kind)) {
      baseSources.add(kind);
    }
  }

  const validSteps = steps.filter(
    (step): step is PlanStep =>
      Boolean(step && typeof step === 'object' && typeof step.id === 'string' && step.id.length > 0),
  );
  const stepMap = new Map<string, PlanStep>();
  const depsByStep = new Map<string, Set<string>>();
  const inputSourcesByStep = new Map<string, Set<SourceKind>>();
  const ownSourceByStep = new Map<string, SourceKind>();

  for (const step of validSteps) {
    stepMap.set(step.id, step);
    const deps = new Set<string>();
    if (Array.isArray(step.dependsOn)) {
      for (const dep of step.dependsOn) {
        if (typeof dep === 'string' && dep.trim().length > 0) {
          deps.add(dep.trim());
        }
      }
    }
    const refs: ExtractedStepReference[] = [];
    collectStepReferences(step.args, 'args', refs);
    for (const ref of refs) {
      deps.add(ref.referencedStepId);
    }
    depsByStep.set(step.id, deps);
    inputSourcesByStep.set(step.id, new Set<SourceKind>(baseSources));

    const toolDef = typeof step.tool === 'string' ? catalogMap.get(step.tool) : undefined;
    ownSourceByStep.set(
      step.id,
      toolDef ? classifyToolSourceKind(toolDef, options?.nativePluginIds) : 'unknown',
    );
  }

  // Missing upstream step IDs fail closed with 'unknown' provenance.
  for (const step of validSteps) {
    const stepInputs = inputSourcesByStep.get(step.id)!;
    for (const depId of depsByStep.get(step.id)!) {
      if (!stepMap.has(depId)) {
        stepInputs.add('unknown');
      }
    }
  }

  // Fixed-point propagation guarantees termination on cyclic dependencies and arbitrary step ordering.
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of validSteps) {
      const targetInputs = inputSourcesByStep.get(step.id)!;
      for (const depId of depsByStep.get(step.id)!) {
        if (!stepMap.has(depId)) continue;
        const depOwn = ownSourceByStep.get(depId)!;
        if (!targetInputs.has(depOwn)) {
          targetInputs.add(depOwn);
          changed = true;
        }
        for (const depSource of inputSourcesByStep.get(depId)!) {
          if (!targetInputs.has(depSource)) {
            targetInputs.add(depSource);
            changed = true;
          }
        }
      }
    }
  }

  const approvals = new Set<string>();
  for (const step of validSteps) {
    const toolDef = typeof step.tool === 'string' ? catalogMap.get(step.tool) : undefined;
    if (!toolDef || toolDef.sideEffect !== 'read') {
      approvals.add(step.id);
      continue;
    }
    const externalReadPolicyAllowed = resolveExternalReadPolicyAllowed(toolDef, options);
    const effectiveInputSources = inputSourcesByStep.get(step.id) ?? baseSources;
    if (
      !canAutoRead(toolDef, effectiveInputSources, {
        nativePluginIds: options?.nativePluginIds,
        externalReadPolicyAllowed,
      })
    ) {
      approvals.add(step.id);
    }
  }
  return approvals;
}

/**
 * Finds `$ref` / `$template` references inside approval-required external steps
 * that point to uncompleted or unknown step outputs so users only approve concrete args.
 */
export function findUnresolvedExternalApprovalRefs(
  steps: readonly PlanStep[],
  approvalRequiredStepIds: ReadonlySet<string>,
  catalog?: ReadonlyMap<string, ToolDefinition> | readonly ToolDefinition[],
  completedStepIds?: ReadonlySet<string>,
): UnresolvedExternalRef[] {
  if (!Array.isArray(steps) || steps.length === 0 || approvalRequiredStepIds.size === 0) {
    return [];
  }
  const catalogMap = catalog ? toCatalogMap(catalog) : undefined;
  const completed = completedStepIds ?? new Set<string>();
  const unresolved: UnresolvedExternalRef[] = [];

  for (const step of steps) {
    if (!step || typeof step !== 'object' || typeof step.id !== 'string') continue;
    if (!approvalRequiredStepIds.has(step.id)) continue;
    const service = typeof step.tool === 'string' ? catalogMap?.get(step.tool)?.service : undefined;
    if (typeof step.tool !== 'string' || !isExternalToolName(step.tool, service)) continue;

    const refs: ExtractedStepReference[] = [];
    collectStepReferences(step.args, 'args', refs);
    for (const ref of refs) {
      if (!completed.has(ref.referencedStepId)) {
        unresolved.push({
          stepId: step.id,
          referencedStepId: ref.referencedStepId,
          argPath: ref.argPath,
          kind: ref.kind,
        });
      }
    }
  }
  return unresolved;
}

export interface ClassifiedGatherCall {
  tool: string;
  allowed: boolean;
  sourceKind: 'native' | 'external';
  effectiveSources: ReadonlySet<SourceKind>;
}

export interface ProvenanceAwareMemoryLike {
  getObservedSources?: () => ReadonlySet<SourceKind>;
  toCleanJSON?: () => Record<string, any>;
  getAll?: () => Record<string, any>;
}

export interface InitialTurnSourcesInput {
  userMessage?: string;
  userTexts?: readonly string[];
  history?: ReadonlyArray<ProvenanceTaggedMessage>;
  historyProvenance?: ReadonlyArray<ReadonlyArray<SourceKind> | ReadonlySet<SourceKind> | undefined | null>;
  memory?: ProvenanceAwareMemoryLike | Record<string, any> | null;
  userAccount?: unknown;
  workflowDefaults?: Record<string, unknown> | null;
  reportEvidence?: unknown;
  initialSources?: Iterable<SourceKind>;
}

export function classifyGatherBatch(
  calls: ReadonlyArray<{ tool: string }>,
  catalog: ReadonlyArray<ToolDefinition>,
  currentSources?: Iterable<SourceKind>,
  options?: ClassifyGatherBatchOptions,
): ClassifiedGatherCall[] {
  const toolMap = new Map<string, ToolDefinition>(catalog.map((t) => [t.name, t]));
  const effectiveSources = new Set<SourceKind>();
  if (currentSources) {
    for (const kind of currentSources) {
      if (VALID_SOURCE_KINDS.has(kind)) {
        effectiveSources.add(kind);
      }
    }
  }

  for (const call of calls) {
    const toolDef = toolMap.get(call.tool);
    if (toolDef) {
      effectiveSources.add(classifyToolSourceKind(toolDef, options?.nativePluginIds));
    } else {
      effectiveSources.add(isExternalToolName(call.tool) ? 'external' : 'unknown');
    }
  }

  return calls.map((call) => {
    const toolDef = toolMap.get(call.tool);
    const sourceKind = toolDef
      ? classifyToolSourceKind(toolDef, options?.nativePluginIds)
      : isExternalToolName(call.tool)
        ? 'external'
        : 'native';
    const externalReadPolicyAllowed = toolDef
      ? resolveExternalReadPolicyAllowed(toolDef, options)
      : false;
    const allowed = toolDef
      ? canAutoRead(toolDef, effectiveSources, {
          nativePluginIds: options?.nativePluginIds,
          externalReadPolicyAllowed,
        })
      : false;
    return {
      tool: call.tool,
      allowed,
      sourceKind,
      effectiveSources: new Set(effectiveSources),
    };
  });
}

export class TurnProvenanceTracker {
  private readonly _sources = new Set<SourceKind>();

  constructor(initial?: Iterable<SourceKind>) {
    if (initial) {
      this.observeAll(initial);
    }
  }

  get sources(): ReadonlySet<SourceKind> {
    return new Set(this._sources);
  }

  observe(kind: SourceKind): void {
    if (VALID_SOURCE_KINDS.has(kind)) {
      this._sources.add(kind);
    }
  }

  markObserved(kind: SourceKind): void {
    this.observe(kind);
  }

  observeAll(kinds: Iterable<SourceKind>): void {
    for (const kind of kinds) {
      this.observe(kind);
    }
  }

  markBeforeRead(
    tool: Pick<ToolDefinition, 'name' | 'service'>,
    nativePluginIds?: ReadonlySet<string>,
  ): 'native' | 'external' {
    const kind = classifyToolSourceKind(tool, nativePluginIds);
    this.observe(kind);
    return kind;
  }

  classifyGatherBatch(
    calls: ReadonlyArray<{ tool: string }>,
    catalog: ReadonlyArray<ToolDefinition>,
    options?: ClassifyGatherBatchOptions,
  ): ClassifiedGatherCall[] {
    return classifyGatherBatch(calls, catalog, this._sources, options);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isNonEmptyHelperValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.some((item) => isNonEmptyHelperValue(item));
  if (isPlainRecord(value)) {
    return Object.values(value).some((child) => isNonEmptyHelperValue(child));
  }
  return false;
}

function collectRawMemoryObjectSources(
  memoryObj: Record<string, any>,
  sources: Set<SourceKind>,
): void {
  const rawProvMap = isPlainRecord(memoryObj.__provenance) ? memoryObj.__provenance : null;
  for (const [key, val] of Object.entries(memoryObj)) {
    if (INTERNAL_PROVENANCE_KEYS.has(key)) continue;
    if (val === undefined) continue;
    if (key === 'members' && Array.isArray(val) && val.length === 0) continue;
    if (key === 'gmail_account' || key === 'workflow_resource_defaults' || key === 'reportEvidence') {
      if (isNonEmptyHelperValue(val)) {
        sources.add('native');
      }
      continue;
    }
    if (rawProvMap && Object.hasOwn(rawProvMap, key)) {
      const sanitized = sanitizeMetadataProvenance(rawProvMap[key]);
      if (!sanitized) {
        sources.add('unknown');
      } else {
        for (const kind of sanitized) sources.add(kind);
      }
    } else {
      sources.add('unknown');
    }
  }
}

export function collectInitialTurnSources(input: InitialTurnSourcesInput): Set<SourceKind> {
  const sources = new Set<SourceKind>();

  if (input.initialSources) {
    for (const kind of input.initialSources) {
      if (VALID_SOURCE_KINDS.has(kind)) {
        sources.add(kind);
      }
    }
  }

  if (typeof input.userMessage === 'string' && input.userMessage.trim().length > 0) {
    sources.add('user');
  }
  if (Array.isArray(input.userTexts) && input.userTexts.some((t) => typeof t === 'string' && t.trim().length > 0)) {
    sources.add('user');
  }

  const history = input.history ?? [];
  const hasParallelProvenance = Array.isArray(input.historyProvenance);

  for (let i = 0; i < history.length; i++) {
    const msg = history[i];
    if (!msg) continue;

    const rawProv = hasParallelProvenance && i < input.historyProvenance!.length
      ? input.historyProvenance![i]
      : msg.provenance;
    const rawArray = rawProv instanceof Set ? [...rawProv] : rawProv;
    const sanitized = sanitizeMetadataProvenance(rawArray);

    if (msg.role === 'user') {
      const looksInjectedWrapper =
        typeof msg.content === 'string' &&
        (msg.content.includes('<search_results>') || msg.content.includes('<working_memory>'));
      if (looksInjectedWrapper) {
        if (!sanitized) {
          sources.add('unknown');
        } else {
          for (const kind of sanitized) sources.add(kind);
        }
      } else if (rawArray !== undefined && rawArray !== null) {
        if (!sanitized) {
          sources.add('unknown');
        } else {
          for (const kind of sanitized) sources.add(kind);
        }
      } else {
        sources.add('user');
      }
      continue;
    }

    // Non-user messages (assistant, system, summary, answer, plan, schedule_proposal, etc.) MUST fail closed if untagged.
    if (!sanitized) {
      sources.add('unknown');
    } else {
      for (const kind of sanitized) {
        sources.add(kind);
      }
    }
  }

  if (input.memory) {
    const maybeAware = input.memory as ProvenanceAwareMemoryLike;
    if (typeof maybeAware.getObservedSources === 'function') {
      for (const kind of maybeAware.getObservedSources()) {
        if (VALID_SOURCE_KINDS.has(kind)) {
          sources.add(kind);
        }
      }
    } else if (isPlainRecord(input.memory)) {
      collectRawMemoryObjectSources(input.memory, sources);
    }
  }

  if (isNonEmptyHelperValue(input.userAccount)) {
    sources.add('native');
  }
  if (isNonEmptyHelperValue(input.workflowDefaults)) {
    sources.add('native');
  }
  if (isNonEmptyHelperValue(input.reportEvidence)) {
    sources.add('native');
  }

  return sources;
}

export function stripInternalProvenanceFields<T>(value: T, depth = 0): T {
  if (depth > 40 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripInternalProvenanceFields(item, depth + 1)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (INTERNAL_PROVENANCE_KEYS.has(k)) {
      continue;
    }
    out[k] = stripInternalProvenanceFields(v, depth + 1);
  }
  return out as T;
}

export function attachTurnProvenance<T extends PlannerResponse>(
  response: T,
  sources: ReadonlySet<SourceKind> | ReadonlyArray<SourceKind>,
): T {
  const list = [...new Set(sources)].filter((k): k is SourceKind => VALID_SOURCE_KINDS.has(k));
  if (response && typeof response === 'object') {
    Object.defineProperty(response, TURN_PROVENANCE_SYMBOL, {
      value: list,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return response;
}

export function getTurnProvenance(response: unknown): SourceKind[] | undefined {
  if (!response || typeof response !== 'object') return undefined;
  const raw = (response as Record<PropertyKey, unknown>)[TURN_PROVENANCE_SYMBOL];
  return sanitizeMetadataProvenance(raw) ?? undefined;
}

export function attachPlanApprovalRequiredStepIds<T extends PlannerResponse>(
  response: T,
  stepIds: Iterable<string>,
): T {
  const normalized = [...new Set(stepIds)].filter(
    (id): id is string => typeof id === 'string' && id.trim().length > 0,
  );
  if (response && typeof response === 'object') {
    Object.defineProperty(response, PLAN_APPROVAL_REQUIRED_STEP_IDS_SYMBOL, {
      value: new Set<string>(normalized),
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return response;
}

export function getPlanApprovalRequiredStepIds(response: unknown): ReadonlySet<string> | undefined {
  if (!response || typeof response !== 'object') return undefined;
  const raw = (response as Record<PropertyKey, unknown>)[PLAN_APPROVAL_REQUIRED_STEP_IDS_SYMBOL];
  if (raw instanceof Set) {
    return new Set<string>([...raw].filter((v): v is string => typeof v === 'string'));
  }
  if (Array.isArray(raw)) {
    return new Set<string>(raw.filter((v): v is string => typeof v === 'string'));
  }
  return undefined;
}

export function attachDeferredExternalReportTarget<T extends PlannerResponse>(
  response: T,
  target: import('@wap/tool-schemas').DeferredExternalReportTarget,
): T {
  if (response && typeof response === 'object') {
    Object.defineProperty(response, DEFERRED_EXTERNAL_REPORT_SYMBOL, {
      value: structuredClone(target),
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return response;
}

export function getDeferredExternalReportTarget(
  response: unknown,
): import('@wap/tool-schemas').DeferredExternalReportTarget | undefined {
  if (!response || typeof response !== 'object') return undefined;
  const raw = (response as Record<PropertyKey, unknown>)[DEFERRED_EXTERNAL_REPORT_SYMBOL];
  return raw && typeof raw === 'object' ? (structuredClone(raw) as any) : undefined;
}
