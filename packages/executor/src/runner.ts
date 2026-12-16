import type { JSONSchema, PinnedStepPolicy, PlanStep, ToolDefinition } from '@wap/tool-schemas';
import { ALL_TOOLS, GITHUB_OAUTH_TOOLS, TRELLO_OAUTH_TOOLS, TELEGRAM_OAUTH_TOOLS, NOTION_OAUTH_TOOLS, SLACK_EXTENDED_TOOLS, SHEETS_EXTENDED_TOOLS, GMAIL_TOOLS, MYCALENDAR_TOOLS, MYSHEETS_TOOLS, MYJIRA_TOOLS, MYSLACK_DECLARED_TOOLS, SLACK_PROPOSAL_WORKFLOW_TOOLS, isPlainObject, isSlackReadTool, validateSchemaValue } from '@wap/tool-schemas';
import { coerceStringParams, resolveArgs } from './resolver.js';
import { executeSlackRead } from './slack/read-guard.js';
import {
  buildAcceptedAsyncError,
  buildAcceptedAsyncReceiptDetails,
  isAcceptedAsync,
  isAcceptedAsyncEnvelope,
  isStopOnlyUnknownStep,
} from './accepted-async.js';
import type {
  StepOutputs,
  StepRunnerOptions,
  ExecuteStepOptions,
  StepExecutionResult,
  ErrorCategory,
} from './types.js';

export {
  buildAcceptedAsyncError,
  buildAcceptedAsyncReceiptDetails,
  isAcceptedAsync,
  isAcceptedAsyncEnvelope,
  isStopOnlyUnknownStep,
};

// Personal tools (Gmail, MyCalendar, MySheets, MyJira) are opt-in and outside ALL_TOOLS, but their writes must never fall to the name heuristic
// (e.g. reply/forward/trash would read as reads: shorter timeout and no UNKNOWN, so a mail could be resent).
const staticCatalog = new Map<string, ToolDefinition>(
  [...ALL_TOOLS, ...GITHUB_OAUTH_TOOLS, ...TRELLO_OAUTH_TOOLS, ...TELEGRAM_OAUTH_TOOLS, ...NOTION_OAUTH_TOOLS, ...SLACK_EXTENDED_TOOLS, ...SHEETS_EXTENDED_TOOLS, ...GMAIL_TOOLS, ...MYCALENDAR_TOOLS, ...MYSHEETS_TOOLS, ...MYJIRA_TOOLS].map((t) => [t.name, t])
);

export function classifyEffect(
  tool: string,
  catalog: ReadonlyMap<string, ToolDefinition>,
): ToolDefinition['sideEffect'] {
  if (tool.startsWith('myslack.')) {
    return isSlackReadTool(tool) ? 'read' : 'write';
  }
  const def = catalog.get(tool);
  if (def && (def.sideEffect === 'read' || def.sideEffect === 'write')) {
    return def.sideEffect;
  }
  throw preDispatchValidationError(`Tool '${tool}' is missing a registered sideEffect policy`);
}

export function isWriteTool(
  toolName: string,
  catalog: ReadonlyMap<string, ToolDefinition> = staticCatalog,
): boolean {
  return classifyEffect(toolName, catalog) === 'write';
}

function combineSignals(s1: AbortSignal, s2?: AbortSignal): AbortSignal {
  if (!s2) return s1;
  if (typeof (AbortSignal as any).any === 'function') {
    return (AbortSignal as any).any([s1, s2]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  s1.addEventListener('abort', onAbort, { once: true });
  s2.addEventListener('abort', onAbort, { once: true });
  return controller.signal;
}

function classifyErrorCategory(err: any, timeoutAborted: boolean): ErrorCategory {
  if (
    err?.category &&
    ['AUTH_ERROR', 'NOT_FOUND', 'RATE_LIMIT', 'SERVER_ERROR', 'NETWORK', 'VALIDATION', 'UNKNOWN'].includes(
      err.category
    )
  ) {
    return err.category;
  }
  if (timeoutAborted || err?.name === 'TimeoutError' || /timeout/i.test(err?.message || '')) {
    return 'NETWORK';
  }
  const statusCode = err?.status ?? err?.statusCode;
  if (statusCode >= 500) {
    return 'SERVER_ERROR';
  }
  if (statusCode === 401 || statusCode === 403) {
    return 'AUTH_ERROR';
  }
  if (statusCode === 404) {
    return 'NOT_FOUND';
  }
  if (statusCode === 429) {
    return 'RATE_LIMIT';
  }
  return 'NETWORK';
}

function preDispatchValidationError(message: string): Error {
  return Object.assign(new Error(message), {
    category: 'VALIDATION' as ErrorCategory,
    details: { requestSent: false },
  });
}

function canAssignDetailsProperty(err: object): boolean {
  let current: object | null = err;
  while (current !== null) {
    const desc = Object.getOwnPropertyDescriptor(current, 'details');
    if (desc) {
      if ('get' in desc || 'set' in desc) {
        return typeof desc.set === 'function';
      }
      return desc.writable === true;
    }
    current = Object.getPrototypeOf(current);
  }
  return Object.isExtensible(err);
}

function throwIfAbortedPreDispatch(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw Object.assign(new Error('Execution aborted before dispatch'), {
    category: 'NETWORK' as ErrorCategory,
    details: { requestSent: false },
  });
}

// Server-attached snapshot field sealed into plan_hash after planning; not part of model-facing inputSchema.
const GMAIL_SOURCE_BOUND_TOOLS = new Set([
  'gmail.forward',
  'gmail.update_draft',
  'gmail.send_draft',
]);

function stripBindingFromSchema(schema: JSONSchema): JSONSchema {
  const properties = isPlainObject(schema.properties)
    ? Object.fromEntries(Object.entries(schema.properties).filter(([k]) => k !== 'binding'))
    : undefined;
  const required = Array.isArray(schema.required)
    ? schema.required.filter((r: string) => r !== 'binding')
    : undefined;
  return {
    ...schema,
    ...(properties !== undefined ? { properties } : {}),
    ...(required !== undefined ? { required } : {}),
  };
}

function validateResolvedArgs(
  toolName: string,
  resolvedArgs: Record<string, any>,
  schema: JSONSchema | undefined,
): void {
  if (!schema) {
    const fallbackErr = validateSchemaValue(resolvedArgs, {}, 'args', 'resolved');
    if (fallbackErr) throw preDispatchValidationError(fallbackErr);
    return;
  }

  let argsToValidate = resolvedArgs;
  if (GMAIL_SOURCE_BOUND_TOOLS.has(toolName) && Object.hasOwn(resolvedArgs, 'approvedSource')) {
    const { approvedSource, ...rest } = resolvedArgs;
    const sourceErr = validateSchemaValue(approvedSource, {}, 'args.approvedSource', 'resolved');
    if (sourceErr) throw preDispatchValidationError(sourceErr);
    argsToValidate = rest;
  }

  const schemaErr = validateSchemaValue(argsToValidate, schema, 'args', 'resolved');
  if (schemaErr) {
    throw preDispatchValidationError(schemaErr);
  }
}

export class StepRunner {
  private options: StepRunnerOptions;
  private readonly catalog: ReadonlyMap<string, ToolDefinition>;

  constructor(options: StepRunnerOptions) {
    this.options = options;
    if (options.catalog) {
      const merged = new Map<string, ToolDefinition>(staticCatalog);
      for (const [name, def] of options.catalog) {
        merged.set(name, def);
      }
      this.catalog = merged;
    } else {
      this.catalog = staticCatalog;
    }
  }

  async executeStep(
    step: PlanStep,
    stepOutputs: StepOutputs,
    options?: ExecuteStepOptions
  ): Promise<StepExecutionResult> {
    const startTime = Date.now();
    let isWrite = false;
    let timeoutSignal: AbortSignal | undefined;

    try {
      if (options?.timeoutMs !== undefined) {
        if (
          typeof options.timeoutMs !== 'number' ||
          !Number.isFinite(options.timeoutMs) ||
          options.timeoutMs <= 0
        ) {
          throw preDispatchValidationError(
            `Invalid timeoutMs '${String(options.timeoutMs)}': must be a finite positive number`,
          );
        }
      }

      const stepPolicies = this.options.stepPolicies;
      const hasPinnedPolicy = Boolean(stepPolicies && Object.hasOwn(stepPolicies, step.id));
      const isExternalTool = step.tool.startsWith('ext.');
      let pinnedPolicy: PinnedStepPolicy | undefined;

      if (hasPinnedPolicy || isExternalTool) {
        pinnedPolicy =
          stepPolicies && Object.hasOwn(stepPolicies, step.id)
            ? stepPolicies[step.id]
            : undefined;
        if (!pinnedPolicy || typeof pinnedPolicy !== 'object') {
          throw preDispatchValidationError(
            `Step '${step.id}' (${step.tool}) is missing a pinned stepPolicy`,
          );
        }
        if (pinnedPolicy.toolName !== step.tool) {
          throw preDispatchValidationError(
            `Step '${step.id}' tool '${step.tool}' does not match pinned stepPolicy toolName '${String(pinnedPolicy.toolName)}'`,
          );
        }
        if (typeof pinnedPolicy.bindingKey !== 'string' || !pinnedPolicy.bindingKey.trim()) {
          throw preDispatchValidationError(
            `Step '${step.id}' (${step.tool}) is missing a valid pinned bindingKey`,
          );
        }
        if (pinnedPolicy.sideEffect !== 'read' && pinnedPolicy.sideEffect !== 'write') {
          throw preDispatchValidationError(
            `Step '${step.id}' (${step.tool}) has invalid pinned sideEffect '${String(pinnedPolicy.sideEffect)}'`,
          );
        }
        const catalogTool = this.catalog.get(step.tool);
        if (
          !catalogTool ||
          (catalogTool.sideEffect !== 'read' && catalogTool.sideEffect !== 'write')
        ) {
          throw preDispatchValidationError(
            `Tool '${step.tool}' is missing a registered sideEffect policy in runtime catalog`,
          );
        }
        if (catalogTool.sideEffect !== pinnedPolicy.sideEffect) {
          throw preDispatchValidationError(
            `Step '${step.id}' (${step.tool}) pinned sideEffect '${pinnedPolicy.sideEffect}' mismatches runtime catalog sideEffect '${catalogTool.sideEffect}'`,
          );
        }
        if (typeof this.options.getBoundAdapter !== 'function') {
          throw preDispatchValidationError(
            `Step '${step.id}' (${step.tool}) requires getBoundAdapter for bound dispatch`,
          );
        }
        isWrite = pinnedPolicy.sideEffect === 'write';
      } else {
        isWrite = classifyEffect(step.tool, this.catalog) === 'write';
      }

      const defaultTimeoutMs = isWrite ? 30000 : 15000;
      const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;

      timeoutSignal = AbortSignal.timeout(timeoutMs);
      const combinedSignal = combineSignals(timeoutSignal, options?.signal);

      if(step.tool==='myslack.chat_postMessage'&&this.options.slackWrite){
        const rawArgs = step.args || {};
        const postTool = MYSLACK_DECLARED_TOOLS.find((t) => t.name === 'myslack.chat_postMessage');
        const paramsSchema = postTool ? stripBindingFromSchema(postTool.inputSchema) : undefined;
        const resolvedArgs = coerceStringParams(
          rawArgs,
          resolveArgs(rawArgs, stepOutputs),
          paramsSchema as { properties?: Record<string, any> } | undefined,
        );
        validateResolvedArgs(step.tool, resolvedArgs, paramsSchema);
        throwIfAbortedPreDispatch(combinedSignal);
        const resolvedStep={...structuredClone(step),args:resolvedArgs};
        const output=await this.options.slackWrite(resolvedStep,combinedSignal);
        return {stepId:step.id,status:'success',output,error:null,durationMs:Date.now()-startTime};
      }
      if (step.tool.startsWith('myslack.')) {
        if (typeof this.options.getAdapter !== 'function') {
          throw preDispatchValidationError('MySlack adapter provider is unavailable');
        }
        const output = await executeSlackRead({step,outputs:stepOutputs,snapshot:this.options.slackSnapshot,guard:this.options.slackDispatchGuard,getAdapter:this.options.getAdapter,signal:combinedSignal});
        return {stepId:step.id,status:'success',output,error:null,durationMs:Date.now()-startTime};
      }
      // 1. Resolve arguments ($ref, $template) and coerce string/number types, then validate against inputSchema
      const toolSchema = this.catalog.get(step.tool)?.inputSchema;
      const resolvedArgs = coerceStringParams(
        step.args || {},
        resolveArgs(step.args || {}, stepOutputs),
        toolSchema as { properties?: Record<string, any> } | undefined,
      );
      validateResolvedArgs(step.tool, resolvedArgs, toolSchema);

      const isMyJiraCreate = step.tool === 'myjira.create_issue';
      const reuseSource = step.reuseExistingIssueFrom;
      const issueLookups = step.tool === SLACK_PROPOSAL_WORKFLOW_TOOLS.bugCreateTool
        ? step.dependsOn
        : isMyJiraCreate && typeof reuseSource === 'string' && step.dependsOn?.includes(reuseSource)
          ? [reuseSource]
          : [];
      if (Array.isArray(issueLookups) && issueLookups.length > 0 && typeof resolvedArgs.summary === 'string') {
        const wanted = resolvedArgs.summary.trim().toLowerCase();
        const targetProjectKey = typeof resolvedArgs.projectKey === 'string' ? resolvedArgs.projectKey.trim().toUpperCase() : '';
        const targetSiteId = typeof resolvedArgs.siteId === 'string' ? resolvedArgs.siteId.trim() : '';
        for (const depId of issueLookups) {
          const depOut = stepOutputs.get(depId) as any;
          const issues = Array.isArray(depOut?.issues) ? depOut.issues : Array.isArray(depOut?.output?.issues) ? depOut.output.issues : null;
          const match = issues?.find((item: any) => {
            if (typeof item?.title !== 'string' || item.title.trim().toLowerCase() !== wanted) return false;
            if (typeof item.id !== 'string' || typeof item.key !== 'string' || typeof item.url !== 'string') return false;
            if (isMyJiraCreate && (!targetSiteId || item.siteId !== targetSiteId || !targetProjectKey)) return false;
            if (!targetProjectKey) return true;
            const itemProjectKey = typeof item.projectKey === 'string' ? item.projectKey.trim().toUpperCase() : '';
            const keyPrefix = item.key.trim().toUpperCase().split('-')[0] ?? '';
            return itemProjectKey === targetProjectKey || keyPrefix === targetProjectKey;
          });
          if (match) {
            return {
              stepId: step.id,
              status: 'success',
              output: {
                ...(isMyJiraCreate ? { siteId: targetSiteId } : {}),
                id: match.id,
                key: match.key,
                url: match.url,
              },
              error: null,
              durationMs: Date.now() - startTime,
            };
          }
        }
      }

      // 2. Resolve adapter either through pinned stepPolicy bindingKey or legacy prefix routing
      throwIfAbortedPreDispatch(combinedSignal);
      const wrapPreDispatchError = (preDispatchErr: any): never => {
        const details =
          preDispatchErr?.details && typeof preDispatchErr.details === 'object'
            ? { ...preDispatchErr.details, requestSent: false }
            : { requestSent: false };
        if (preDispatchErr && typeof preDispatchErr === 'object') {
          if (canAssignDetailsProperty(preDispatchErr)) {
            preDispatchErr.details = details;
            throw preDispatchErr;
          }
          const message =
            typeof preDispatchErr.message === 'string' && preDispatchErr.message.length > 0
              ? preDispatchErr.message
              : String(preDispatchErr);
          const cloned: any = new Error(message);
          if (preDispatchErr.name !== undefined) cloned.name = preDispatchErr.name;
          if (preDispatchErr.category !== undefined) cloned.category = preDispatchErr.category;
          if (preDispatchErr.code !== undefined) cloned.code = preDispatchErr.code;
          if (preDispatchErr.status !== undefined) cloned.status = preDispatchErr.status;
          if (preDispatchErr.statusCode !== undefined) cloned.statusCode = preDispatchErr.statusCode;
          if (typeof preDispatchErr.stack === 'string') cloned.stack = preDispatchErr.stack;
          cloned.details = details;
          throw cloned;
        }
        const wrapped: any = new Error(String(preDispatchErr));
        wrapped.details = details;
        throw wrapped;
      };

      const adapter = pinnedPolicy
        ? await Promise.resolve()
            .then(() =>
              this.options.getBoundAdapter!({
                toolName: step.tool,
                bindingKey: pinnedPolicy.bindingKey,
                stepId: step.id,
              }),
            )
            .then((resolved) => {
              if (!resolved || typeof (resolved as any).execute !== 'function') {
                throw new Error(
                  `Bound tool adapter for '${step.tool}' (${pinnedPolicy.bindingKey}) is not available or missing execute() method`,
                );
              }
              return resolved;
            })
            .catch(wrapPreDispatchError)
        : await (async () => {
            const dotIndex = step.tool.indexOf('.');
            const serviceName = dotIndex === -1 ? step.tool : step.tool.slice(0, dotIndex);
            if (typeof this.options.getAdapter !== 'function') {
              throw preDispatchValidationError(
                `Tool adapter provider 'getAdapter' is not configured for service '${serviceName}'`,
              );
            }
            return Promise.resolve()
              .then(() => this.options.getAdapter!(serviceName))
              .then((resolved) => {
                if (!resolved || typeof (resolved as any).execute !== 'function') {
                  throw new Error(
                    `Tool adapter for service '${serviceName}' is not available or missing execute() method`,
                  );
                }
                return resolved;
              })
              .catch(wrapPreDispatchError);
          })();

      // 3. Execute adapter tool with combined signal
      throwIfAbortedPreDispatch(combinedSignal);
      const output = await adapter.execute(step.tool, resolvedArgs, {
        signal: combinedSignal,
        stepId: step.id,
        catalog: this.catalog,
        boardId: (step as any).boardId,
        ...((step as any).chatId ? { chatId: (step as any).chatId } : {}),
        ...((step as any).repo ? { repo: (step as any).repo } : {}),
      });

      const durationMs = Date.now() - startTime;
      if (isAcceptedAsyncEnvelope(output)) {
        return {
          stepId: step.id,
          status: 'unknown',
          output: null,
          error: buildAcceptedAsyncError(output),
          durationMs,
        };
      }
      return {
        stepId: step.id,
        status: 'success',
        output,
        error: null,
        durationMs,
      };
    } catch (err: any) {
      const durationMs = Date.now() - startTime;
      if (isAcceptedAsync(err)) {
        return {
          stepId: step.id,
          status: 'unknown',
          output: null,
          error: buildAcceptedAsyncError(
            err,
            typeof err?.message === 'string' ? err.message : undefined,
          ),
          durationMs,
        };
      }
      const category = classifyErrorCategory(err, Boolean(timeoutSignal?.aborted));

      // Write safety: Network/Server failures, partial compound writes, or ambiguous post-dispatch
      // response failures (truncated/oversized stream, blocked redirect) on write tools result in 'unknown'.
      const postDispatchResponseAmbiguous =
        err?.details?.requestSent === true &&
        (err?.details?.streamCancelled === true ||
          err?.details?.redirectBlocked === true ||
          err?.details?.outcomeUnknown === true ||
          err?.code === 'RESPONSE_TOO_LARGE' ||
          err?.details?.code === 'RESPONSE_TOO_LARGE');

      const status =
        isWrite &&
        (err?.details?.partialWrite === true ||
          postDispatchResponseAmbiguous ||
          (err?.details?.requestSent !== false &&
            (category === 'NETWORK' || category === 'SERVER_ERROR' || category === 'UNKNOWN')))
          ? 'unknown'
          : 'failed';

      const effectiveCategory: ErrorCategory =
        status === 'unknown' && postDispatchResponseAmbiguous && category === 'VALIDATION'
          ? 'UNKNOWN'
          : category;

      return {
        stepId: step.id,
        status,
        output: null,
        error: {
          category: effectiveCategory,
          message: err?.message || String(err),
          details: err?.details,
        },
        durationMs,
      };
    }
  }
}
