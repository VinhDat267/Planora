import type {
  AdapterExecuteOptions,
  AdapterExecutor,
  PinnedStepPolicy,
  PlanStep,
  ToolDefinition,
} from '@wap/tool-schemas';

export type { AdapterExecuteOptions, AdapterExecutor, PinnedStepPolicy };

export interface BoundAdapterTarget {
  toolName: string;
  bindingKey: string;
  stepId: string;
}

export type StepOutputs = Map<string, any>;

export interface ResolveOptions {
  strict?: boolean;
}

export type ErrorCategory =
  | 'AUTH_ERROR'
  | 'NOT_FOUND'
  | 'RATE_LIMIT'
  | 'SERVER_ERROR'
  | 'NETWORK'
  | 'VALIDATION'
  | 'UNKNOWN';

export interface StepErrorDetail {
  category: ErrorCategory;
  message: string;
  retryable?: boolean;
  details?: any;
}

export type StepExecutionStatus = 'success' | 'failed' | 'unknown' | 'succeeded';

export interface StepExecutionResult {
  stepId: string;
  status: StepExecutionStatus;
  output: any | null;
  error: StepErrorDetail | null;
  durationMs: number;
}

export interface StepRunnerOptions {
  slackWrite?: (step:PlanStep,signal:AbortSignal)=>Promise<unknown>;
  slackSnapshot?: import('./slack/read-guard.js').SlackExecutionSnapshot;
  slackDispatchGuard?: import('./slack/read-guard.js').SlackDispatchGuard;
  catalog?: ReadonlyMap<string, ToolDefinition>;
  stepPolicies?: Readonly<Record<string, PinnedStepPolicy>>;
  getBoundAdapter?: (target: BoundAdapterTarget) => AdapterExecutor | Promise<AdapterExecutor>;
  getAdapter?: (serviceName: string) => AdapterExecutor | Promise<AdapterExecutor>;
}

export interface ExecuteStepOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type StepStateStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'unknown'
  | 'skipped';

export interface StepState {
  stepId: string;
  status: StepStateStatus;
  output?: any;
  error?: any;
}

export type ExecutionStatus = 'completed' | 'partial' | 'stopped' | 'failed' | 'reconciliation_required';

export interface ExecutionSummary {
  status: ExecutionStatus;
  pausedAtStepId?: string;
  error?: any;
}

export interface ExecutionControllerOptions {
  runner: {
    executeStep: (
      step: PlanStep,
      stepOutputs: StepOutputs,
      options?: ExecuteStepOptions
    ) => Promise<{ status: string; output?: any; error?: any; durationMs?: number }>;
  };
  steps: PlanStep[];
  initialStates?: Readonly<Record<string, StepState>>;
  onStepUpdate?: (stepId: string, state: StepState) => void | Promise<void>;
}
