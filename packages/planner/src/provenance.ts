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
import type { PlannerResponse, ToolDefinition } from '@wap/tool-schemas';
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

export interface ProvenanceTaggedMessage extends ChatMessage {
  provenance?: SourceKind[] | null;
}

export interface ClassifyGatherBatchOptions extends CanAutoReadOptions {
  nativePluginIds?: ReadonlySet<string>;
  isExternalReadAllowed?: (tool: ToolDefinition) => boolean;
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
      ? isExternalToolName(toolDef.name, toolDef.service)
        ? options?.externalReadPolicyAllowed === false
          ? false
          : options?.isExternalReadAllowed
            ? options.isExternalReadAllowed(toolDef) === true
            : options?.externalReadPolicyAllowed === true
        : options?.externalReadPolicyAllowed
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
